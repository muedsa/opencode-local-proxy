import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import {
	addTool,
	applyEnvOverrides,
	ConfigError,
	createToolIndex,
	defaultConfig,
	generateToolKey,
	hashToolKey,
	loadConfig,
	maskKey,
	normalizeConfig,
	PACKAGE_NAME,
	parseConfigText,
	removeTool,
	saveConfig,
	VERSION,
} from "../src/config.ts";

async function tempDir(t: TestContext): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "ocproxy-config-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

test("parseConfigText 支持注释、尾逗号和含特殊字符的字符串", () => {
	const text = `\uFEFF{
    // 行注释
    "url": "http://example.com//a?b=1",
    /* 块注释
       跨行 */
    "note": "a/*b*/c,}",
    "list": [1, 2,],
  }`;
	assert.deepEqual(parseConfigText(text, "test.json"), {
		url: "http://example.com//a?b=1",
		note: "a/*b*/c,}",
		list: [1, 2],
	});
});

test("parseConfigText 对非法 JSON 抛出 ConfigError", () => {
	assert.throws(
		() => parseConfigText('{ "a": }', "bad.json"),
		(err) => {
			assert.ok(err instanceof ConfigError);
			assert.match(err.message, /bad\.json/);
			return true;
		},
	);
});

test("defaultConfig 提供可用默认值", () => {
	const config = defaultConfig();
	assert.equal(config.listen.host, "127.0.0.1");
	assert.equal(config.listen.port, 8787);
	assert.equal(config.upstream.baseUrl, "https://opencode.ai/inference/go");
	assert.equal(config.upstream.apiKey, "");
	assert.deepEqual(config.tools, []);
	assert.deepEqual(config.cors.origins, ["*"]);
	assert.deepEqual(config.stats, {
		enabled: true,
		file: "data/usage.jsonl",
		injectStreamUsage: true,
	});
});

test("normalizeConfig 支持并校验 stats 配置", () => {
	const config = normalizeConfig({
		stats: {
			enabled: false,
			file: "tmp/usage.jsonl",
			injectStreamUsage: false,
		},
	});
	assert.deepEqual(config.stats, {
		enabled: false,
		file: "tmp/usage.jsonl",
		injectStreamUsage: false,
	});
	assert.throws(
		() => normalizeConfig({ stats: { enabled: "yes" } }),
		/stats\.enabled/,
	);
	assert.throws(
		() => normalizeConfig({ stats: { injectStreamUsage: "yes" } }),
		/injectStreamUsage/,
	);
	assert.throws(() => normalizeConfig({ stats: { file: "" } }), /stats\.file/);
});

test("normalizeConfig 校验并规范化字段", () => {
	const config = normalizeConfig({
		listen: { host: "0.0.0.0", port: 9000 },
		upstream: {
			baseUrl: "https://opencode.ai/inference/go/",
			apiKey: " key ",
			timeoutMs: 1000,
		},
		session: { hintHeaders: ["X-Thread-Id"], bodyKeys: ["metadata.user_id"] },
		cors: { origins: ["https://tool.example/"] },
		tools: [{ name: "demo", key: "sk-demo-123456" }],
		unknown: true,
	});
	assert.equal(config.listen.port, 9000);
	assert.equal(config.upstream.baseUrl, "https://opencode.ai/inference/go");
	assert.equal(config.upstream.apiKey, "key");
	assert.deepEqual(config.session.hintHeaders, ["x-thread-id"]);
	assert.deepEqual(config.cors.origins, ["https://tool.example"]);
	assert.deepEqual(config.tools, [
		{ name: "demo", key: "sk-demo-123456", enabled: true },
	]);
	assert.equal(
		(config as unknown as Record<string, unknown>).unknown,
		undefined,
	);
});

test("normalizeConfig 拒绝非法配置", () => {
	assert.throws(
		() => normalizeConfig({ upstream: { baseUrl: "ftp://x" } }),
		ConfigError,
	);
	assert.throws(
		() => normalizeConfig({ upstream: { baseUrl: "https://x/?a=1" } }),
		ConfigError,
	);
	assert.throws(
		() => normalizeConfig({ listen: { port: 70000 } }),
		ConfigError,
	);
	assert.throws(
		() =>
			normalizeConfig({
				tools: [
					{ name: "a", key: "sk-aaaaaaaa" },
					{ name: "A", key: "sk-bbbbbbbb" },
				],
			}),
		/工具名重复/,
	);
	assert.throws(
		() =>
			normalizeConfig({
				tools: [
					{ name: "a", key: "sk-aaaaaaaa" },
					{ name: "b", key: "sk-aaaaaaaa" },
				],
			}),
		/工具 key 重复/,
	);
	assert.throws(
		() =>
			normalizeConfig({
				tools: [{ name: "a", key: "sk-aaaaaaaa", enabled: "yes" }],
			}),
		/enabled/,
	);
	assert.throws(
		() => normalizeConfig({ cors: { origins: ["https://x/y"] } }),
		/只写来源/,
	);
	assert.throws(
		() => normalizeConfig({ session: { hintHeaders: ["authorization"] } }),
		/不能使用/,
	);
});

test("applyEnvOverrides 支持 OpenCode 常用环境变量", () => {
	const next = normalizeConfig(
		applyEnvOverrides(
			{},
			{
				OPENCODE_GO_API_KEY: "env-key",
				OPENCODE_PROXY_PORT: "9999",
				OPENCODE_PROXY_BASE_URL: "https://example.com/go",
				OPENCODE_PROXY_TIMEOUT_MS: "1234",
				OPENCODE_PROXY_MAX_BODY_BYTES: "2048",
			},
		),
	);
	assert.equal(next.upstream.apiKey, "env-key");
	assert.equal(next.upstream.baseUrl, "https://example.com/go");
	assert.equal(next.upstream.timeoutMs, 1234);
	assert.equal(next.listen.port, 9999);
	assert.equal(next.limits.maxBodyBytes, 2048);
});

test("loadConfig 读取 JSONC 并让环境变量覆盖文件值", async (t: TestContext) => {
	const dir = await tempDir(t);
	const filePath = join(dir, "config.json");
	await writeFile(
		filePath,
		`{
      // 注释
      "upstream": { "apiKey": "file-key" },
      "tools": [{ "name": "demo", "key": "sk-demo-123456" }],
    }`,
		"utf8",
	);

	const fromFile = await loadConfig({ filePath, env: {} });
	assert.equal(fromFile.upstream.apiKey, "file-key");
	assert.equal(fromFile.tools.length, 1);

	const fromEnv = await loadConfig({
		filePath,
		env: { OPENCODE_API_KEY: "env-key" },
	});
	assert.equal(fromEnv.upstream.apiKey, "env-key");
});

test("loadConfig 在文件缺失时给出可操作错误", async (t: TestContext) => {
	const dir = await tempDir(t);
	await assert.rejects(
		loadConfig({ filePath: join(dir, "missing.json"), env: {} }),
		/node dist\/cli\.js init/,
	);
	const config = await loadConfig({
		filePath: join(dir, "missing.json"),
		env: {},
		allowMissing: true,
	});
	assert.deepEqual(config.tools, []);
});

test("loadConfig 的 applyEnv=false 不把环境变量写回配置", async (t: TestContext) => {
	const dir = await tempDir(t);
	const filePath = join(dir, "config.json");
	await writeFile(filePath, '{ "tools": [] }', "utf8");
	const config = await loadConfig({
		filePath,
		env: { OPENCODE_API_KEY: "env-key" },
		applyEnv: false,
	});
	assert.equal(config.upstream.apiKey, "");
});

test("saveConfig / loadConfig 往返保持工具与字段", async (t: TestContext) => {
	const dir = await tempDir(t);
	const filePath = join(dir, "config.json");
	const config = normalizeConfig({
		upstream: { apiKey: "secret", baseUrl: "https://opencode.ai/inference/go" },
		tools: [
			{ name: "web", key: "sk-web-12345678" },
			{ name: "cli", key: "sk-cli-12345678", enabled: false },
		],
	});
	await saveConfig(filePath, config);
	const text = await readFile(filePath, "utf8");
	assert.ok(!text.includes("\uFEFF"));
	assert.ok(text.endsWith("\n"));
	const reloaded = await loadConfig({ filePath, env: {} });
	assert.deepEqual(reloaded.tools, config.tools);
	assert.equal(reloaded.upstream.apiKey, "secret");
});

test("generateToolKey 生成前缀固定且足够随机的 key", () => {
	const first = generateToolKey();
	const second = generateToolKey();
	assert.match(first, /^sk-ocproxy-[0-9a-f]{40}$/);
	assert.notEqual(first, second);
});

test("addTool / removeTool 维护工具列表", () => {
	const base = defaultConfig();
	const { config: one, tool } = addTool(base, "web");
	assert.equal(one.tools.length, 1);
	assert.equal(tool.name, "web");
	assert.ok(tool.key.startsWith("sk-ocproxy-"));
	assert.throws(() => addTool(one, "WEB"), /工具名重复/);

	const { config: two } = addTool(one, "cli", {
		key: "sk-cli-custom-key-1234",
	});
	assert.equal(two.tools.length, 2);

	const { config: after, removed } = removeTool(two, tool.key);
	assert.equal(after.tools.length, 1);
	assert.equal(removed?.name, "web");

	const { removed: byName } = removeTool(after, "cli");
	assert.equal(byName?.name, "cli");
});

test("createToolIndex 跳过停用工具并用 key 哈希索引", () => {
	const config = normalizeConfig({
		tools: [
			{ name: "on", key: "sk-on-12345678" },
			{ name: "off", key: "sk-off-12345678", enabled: false },
		],
	});
	const index = createToolIndex(config);
	assert.equal(index.size, 1);
	assert.equal(index.get(hashToolKey("sk-on-12345678"))?.name, "on");
	assert.equal(index.get(hashToolKey("sk-off-12345678")), undefined);
});

test("maskKey 不暴露 key 中段", () => {
	const key = generateToolKey();
	const masked = maskKey(key);
	assert.ok(masked.includes("…"));
	assert.ok(!masked.includes(key.slice(12, -4)));
	assert.ok(masked.endsWith(key.slice(-4)));
});

test("VERSION 与 package.json 保持一致", async () => {
	const pkg = JSON.parse(
		await readFile(new URL("../package.json", import.meta.url), "utf8"),
	);
	assert.equal(VERSION, pkg.version);
	assert.equal(PACKAGE_NAME, pkg.name);
});
