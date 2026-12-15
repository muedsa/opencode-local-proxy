import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";

import { ConfigError } from "../src/config.ts";
import { loadEnvFile, resolveEnvFilePath } from "../src/env.ts";

async function tempDir(t: TestContext): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "ocproxy-env-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

function saveEnv(names: string[]): () => void {
	const saved: Record<string, string | undefined> = {};
	for (const name of names) {
		saved[name] = process.env[name];
		delete process.env[name];
	}
	return () => {
		for (const [name, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	};
}

test("resolveEnvFilePath 支持命令行、环境变量与默认值", () => {
	assert.equal(resolveEnvFilePath(undefined, {}), resolve(".env"));
	assert.equal(
		resolveEnvFilePath(undefined, { OPENCODE_PROXY_ENV_FILE: "custom.env" }),
		resolve("custom.env"),
	);
	assert.equal(
		resolveEnvFilePath("cli.env", { OPENCODE_PROXY_ENV_FILE: "custom.env" }),
		resolve("cli.env"),
	);
});

test("loadEnvFile 解析 .env，已存在的环境变量优先", async (t: TestContext) => {
	const dir = await tempDir(t);
	const file = join(dir, ".env");
	await writeFile(
		file,
		[
			"OCPROXY_ENV_TEST_A=from_file",
			'OCPROXY_ENV_TEST_B="with space"',
			"export OCPROXY_ENV_TEST_C=exported",
			"# 注释",
			"",
		].join("\n"),
		"utf8",
	);

	const restore = saveEnv([
		"OCPROXY_ENV_TEST_A",
		"OCPROXY_ENV_TEST_B",
		"OCPROXY_ENV_TEST_C",
	]);
	process.env.OCPROXY_ENV_TEST_A = "from_env";
	t.after(restore);

	const result = loadEnvFile({ filePath: file, env: {} });
	assert.deepEqual(result, { loaded: true, path: resolve(file) });
	assert.equal(process.env.OCPROXY_ENV_TEST_A, "from_env");
	assert.equal(process.env.OCPROXY_ENV_TEST_B, "with space");
	assert.equal(process.env.OCPROXY_ENV_TEST_C, "exported");
});

test("loadEnvFile 对缺失文件和 --no-env 返回状态而不抛错", async (t: TestContext) => {
	const dir = await tempDir(t);

	const missing = loadEnvFile({ filePath: join(dir, "missing.env"), env: {} });
	assert.equal(missing.loaded, false);
	assert.equal(missing.missing, true);

	const skipped = loadEnvFile({
		filePath: join(dir, ".env"),
		env: {},
		enabled: false,
	});
	assert.equal(skipped.loaded, false);
	assert.equal(skipped.skipped, true);

	assert.throws(() => loadEnvFile({ filePath: true, env: {} }), ConfigError);
});

test("loadEnvFile 读取 OPENCODE_PROXY_ENV_FILE 指定的文件", async (t: TestContext) => {
	const dir = await tempDir(t);
	const file = join(dir, "custom.env");
	await writeFile(file, "OCPROXY_ENV_TEST_D=from_custom\n", "utf8");
	const restore = saveEnv(["OCPROXY_ENV_TEST_D"]);
	t.after(restore);

	const result = loadEnvFile({ env: { OPENCODE_PROXY_ENV_FILE: file } });
	assert.equal(result.loaded, true);
	assert.equal(process.env.OCPROXY_ENV_TEST_D, "from_custom");
});

test("loadEnvFile 不会读取不存在的默认文件", async (t: TestContext) => {
	const dir = await tempDir(t);
	const previousCwd = process.cwd();
	process.chdir(dir);
	try {
		const result = loadEnvFile({ env: {} });
		assert.equal(result.loaded, false);
		assert.equal(result.missing, true);
	} finally {
		process.chdir(previousCwd);
	}
});
