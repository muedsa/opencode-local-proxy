import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { type CliIO, main } from "../src/cli.ts";
import { TOOL_KEY_PREFIX } from "../src/config.ts";

interface MemoryIO extends CliIO {
	output(): string;
	errors(): string;
}

function memoryIO(): MemoryIO {
	const out: string[] = [];
	const err: string[] = [];
	return {
		stdout: { write: (chunk) => out.push(String(chunk)) },
		stderr: { write: (chunk) => err.push(String(chunk)) },
		output: () => out.join(""),
		errors: () => err.join(""),
	};
}

async function tempDir(t: TestContext): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "ocproxy-cli-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

test("init 创建配置，key add/list/remove 走完整流程", async (t: TestContext) => {
	const dir = await tempDir(t);
	const configPath = join(dir, "config.json");
	const io = memoryIO();

	assert.equal(await main(["init", "--config", configPath], io), 0);
	assert.match(io.output(), /已创建/);
	const created = JSON.parse(await readFile(configPath, "utf8"));
	assert.deepEqual(created.tools, []);

	const addIo = memoryIO();
	assert.equal(
		await main(
			["key", "add", "web-tool", "--config", configPath, "--json"],
			addIo,
		),
		0,
	);
	const added = JSON.parse(addIo.output());
	assert.equal(added.name, "web-tool");
	assert.ok(added.key.startsWith(TOOL_KEY_PREFIX));
	assert.equal(added.baseUrl, "http://127.0.0.1:8787");

	const listIo = memoryIO();
	assert.equal(
		await main(["key", "list", "--config", configPath, "--json"], listIo),
		0,
	);
	const listed = JSON.parse(listIo.output());
	assert.equal(listed[0].name, "web-tool");
	assert.ok(!listed[0].key.startsWith(added.key));

	const removeIo = memoryIO();
	assert.equal(
		await main(["key", "remove", "web-tool", "--config", configPath], removeIo),
		0,
	);
	assert.match(removeIo.output(), /已删除/);
	const afterRemove = JSON.parse(await readFile(configPath, "utf8"));
	assert.deepEqual(afterRemove.tools, []);
});

test("key add 会自动创建缺失的配置文件", async (t: TestContext) => {
	const dir = await tempDir(t);
	const configPath = join(dir, "nested", "config.json");
	const io = memoryIO();
	assert.equal(
		await main(["key", "add", "demo", "--config", configPath], io),
		0,
	);
	const config = JSON.parse(await readFile(configPath, "utf8"));
	assert.equal(config.tools.length, 1);
	assert.equal(config.tools[0].name, "demo");
});

test("key add 不会把环境变量里的上游 key 写进配置文件", async (t: TestContext) => {
	const dir = await tempDir(t);
	const configPath = join(dir, "config.json");
	const previous = {
		OPENCODE_API_KEY: process.env.OPENCODE_API_KEY,
		OPENCODE_GO_API_KEY: process.env.OPENCODE_GO_API_KEY,
	};
	process.env.OPENCODE_API_KEY = "env-only-key";
	delete process.env.OPENCODE_GO_API_KEY;
	t.after(() => {
		if (previous.OPENCODE_API_KEY === undefined)
			delete process.env.OPENCODE_API_KEY;
		else process.env.OPENCODE_API_KEY = previous.OPENCODE_API_KEY;
		if (previous.OPENCODE_GO_API_KEY === undefined)
			delete process.env.OPENCODE_GO_API_KEY;
		else process.env.OPENCODE_GO_API_KEY = previous.OPENCODE_GO_API_KEY;
	});

	assert.equal(
		await main(["key", "add", "demo", "--config", configPath], memoryIO()),
		0,
	);
	const config = JSON.parse(await readFile(configPath, "utf8"));
	assert.equal(config.upstream.apiKey, "");
});

test("key add 不会把 .env 里的上游 key 写进配置文件", async (t: TestContext) => {
	const dir = await tempDir(t);
	const configPath = join(dir, "config.json");
	const envPath = join(dir, ".env");
	await writeFile(envPath, "OPENCODE_API_KEY=dotenv-only-key\n", "utf8");

	const saved = process.env.OPENCODE_API_KEY;
	delete process.env.OPENCODE_API_KEY;
	t.after(() => {
		if (saved === undefined) delete process.env.OPENCODE_API_KEY;
		else process.env.OPENCODE_API_KEY = saved;
	});

	assert.equal(
		await main(
			["key", "add", "demo", "--config", configPath, "--env-file", envPath],
			memoryIO(),
		),
		0,
	);
	const config = JSON.parse(await readFile(configPath, "utf8"));
	assert.equal(config.upstream.apiKey, "");
});

test("init 不覆盖已有配置", async (t: TestContext) => {
	const dir = await tempDir(t);
	const configPath = join(dir, "config.json");
	assert.equal(await main(["init", "--config", configPath], memoryIO()), 0);
	const io = memoryIO();
	assert.equal(await main(["init", "--config", configPath], io), 1);
	assert.match(io.errors(), /已存在/);
});

test("check 在缺少上游 key 时返回失败", async (t: TestContext) => {
	const dir = await tempDir(t);
	const configPath = join(dir, "config.json");
	assert.equal(await main(["init", "--config", configPath], memoryIO()), 0);
	const io = memoryIO();
	assert.equal(
		await main(["check", "--config", configPath, "--no-env"], io),
		1,
	);
	assert.match(io.output(), /上游 key 未配置/);
});

test("check 通过 --env-file 读取 .env 里的上游 key 与端口", async (t: TestContext) => {
	const dir = await tempDir(t);
	const configPath = join(dir, "config.json");
	const envPath = join(dir, ".env");
	assert.equal(await main(["init", "--config", configPath], memoryIO()), 0);
	await writeFile(
		envPath,
		"OPENCODE_API_KEY=dotenv-upstream-key\nOPENCODE_PROXY_PORT=9999\n",
		"utf8",
	);

	const saved = {
		OPENCODE_API_KEY: process.env.OPENCODE_API_KEY,
		OPENCODE_PROXY_PORT: process.env.OPENCODE_PROXY_PORT,
	};
	delete process.env.OPENCODE_API_KEY;
	delete process.env.OPENCODE_PROXY_PORT;
	t.after(() => {
		for (const [name, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	});

	const io = memoryIO();
	assert.equal(
		await main(["check", "--config", configPath, "--env-file", envPath], io),
		0,
	);
	assert.match(io.output(), /上游 key 已配置/);
	assert.match(io.output(), /9999/);
	assert.match(io.output(), /\.env（已加载）/);
});

test("显式 --env-file 不存在或与 --no-env 冲突时报错", async (t: TestContext) => {
	const dir = await tempDir(t);
	const configPath = join(dir, "config.json");
	const envPath = join(dir, ".env");
	assert.equal(await main(["init", "--config", configPath], memoryIO()), 0);
	await writeFile(envPath, "OPENCODE_API_KEY=x\n", "utf8");

	const missing = memoryIO();
	assert.equal(
		await main(
			["check", "--config", configPath, "--env-file", join(dir, "missing.env")],
			missing,
		),
		2,
	);
	assert.match(missing.errors(), /\.env 文件不存在/);

	const conflict = memoryIO();
	assert.equal(
		await main(
			["check", "--config", configPath, "--env-file", envPath, "--no-env"],
			conflict,
		),
		2,
	);
	assert.match(conflict.errors(), /不能同时使用/);
});

test("未知命令与 version", async () => {
	const io = memoryIO();
	assert.equal(await main(["version"], io), 0);
	assert.match(io.output(), /opencode-local-proxy 0\.1\.0/);

	const bad = memoryIO();
	assert.equal(await main(["nope"], bad), 2);
	assert.match(bad.errors(), /未知命令/);
});

function statsRecord(
	overrides: Record<string, unknown> = {},
): Record<string, unknown> {
	return {
		ts: "2026-12-29T10:00:00.000Z",
		day: "2026-12-29",
		tool: "web-tool",
		keyMask: "sk-ocproxy-…abcd",
		model: "glm-5.3",
		api: "openai",
		stream: false,
		status: 200,
		ok: true,
		aborted: false,
		durationMs: 123,
		usage: {
			uncachedInput: 100,
			output: 50,
			reasoning: 10,
			cacheRead: 200,
			cacheWrite: 20,
			cacheWrite5m: 5,
			cacheWrite1h: 15,
			total: 370,
			cost: 0.5,
			listCost: 1,
			allowance: 0.2,
			estimated: false,
			billingSource: "go",
			source: "opencode",
		},
		...overrides,
	};
}

test("stats 命令输出按 key 汇总的 JSON 报告", async (t) => {
	const dir = await tempDir(t);
	const configPath = join(dir, "config.json");
	const usageFile = join(dir, "usage.jsonl");
	await writeFile(
		configPath,
		JSON.stringify({ stats: { enabled: true, file: usageFile } }),
		"utf8",
	);
	await writeFile(
		usageFile,
		`${JSON.stringify(statsRecord())}\n${JSON.stringify(
			statsRecord({
				tool: "other-tool",
				keyMask: "sk-ocproxy-…ef01",
				model: "kimi-k3",
			}),
		)}\n`,
		"utf8",
	);

	const io = memoryIO();
	assert.equal(await main(["stats", "--config", configPath, "--json"], io), 0);
	const report = JSON.parse(io.output());
	assert.equal(report.enabled, true);
	assert.equal(report.file, usageFile);
	assert.equal(report.totals.requests, 2);
	assert.equal(report.totals.total, 740);
	assert.equal(report.totals.cacheRead, 400);
	assert.equal(report.totals.cacheWrite, 40);
	assert.equal(report.totals.cost, 1);
	assert.equal(report.byKey.length, 2);
	const web = report.byKey.find(
		(group: { tool: string }) => group.tool === "web-tool",
	);
	assert.ok(web);
	assert.equal(web.keyMask, "sk-ocproxy-…abcd");
	assert.equal(web.requests, 1);
	assert.equal(web.total, 370);
});

test("stats 命令输出可读表格并支持按工具筛选与非法 --days", async (t) => {
	const dir = await tempDir(t);
	const configPath = join(dir, "config.json");
	const usageFile = join(dir, "usage.jsonl");
	await writeFile(
		configPath,
		JSON.stringify({ stats: { enabled: true, file: usageFile } }),
		"utf8",
	);
	await writeFile(
		usageFile,
		`${JSON.stringify(statsRecord())}\n${JSON.stringify(
			statsRecord({
				tool: "other-tool",
				keyMask: "sk-ocproxy-…ef01",
				model: "kimi-k3",
			}),
		)}\n`,
		"utf8",
	);

	const textIo = memoryIO();
	assert.equal(await main(["stats", "--config", configPath], textIo), 0);
	assert.match(textIo.output(), /用量统计/);
	assert.match(textIo.output(), /请求次数/);
	assert.match(textIo.output(), /未缓存输入/);
	assert.match(textIo.output(), /缓存读取/);
	assert.match(textIo.output(), /按工具 key/);
	assert.match(textIo.output(), /web-tool/);

	const filterIo = memoryIO();
	assert.equal(
		await main(
			["stats", "--config", configPath, "--tool", "other-tool", "--json"],
			filterIo,
		),
		0,
	);
	const filtered = JSON.parse(filterIo.output());
	assert.equal(filtered.totals.requests, 1);
	assert.equal(filtered.byKey.length, 1);
	assert.equal(filtered.byKey[0].tool, "other-tool");

	const keyFilterIo = memoryIO();
	assert.equal(
		await main(
			["stats", "--config", configPath, "--key", "web-tool", "--json"],
			keyFilterIo,
		),
		0,
	);
	assert.equal(JSON.parse(keyFilterIo.output()).byKey[0].tool, "web-tool");

	const badDays = memoryIO();
	assert.equal(
		await main(["stats", "--config", configPath, "--days", "0"], badDays),
		2,
	);
	assert.match(badDays.errors(), /--days/);
});
