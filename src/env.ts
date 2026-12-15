import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { ConfigError } from "./config.ts";

export const DEFAULT_ENV_FILE = ".env";

export interface EnvInfo {
	loaded: boolean;
	skipped?: boolean;
	missing?: boolean;
	path: string;
}

export interface LoadEnvFileOptions {
	filePath?: string | boolean | null;
	env?: NodeJS.ProcessEnv;
	enabled?: boolean;
}

export function resolveEnvFilePath(
	cliValue: string | boolean | null | undefined,
	env: NodeJS.ProcessEnv = process.env,
): string {
	const value = cliValue || env.OPENCODE_PROXY_ENV_FILE || DEFAULT_ENV_FILE;
	return resolve(String(value));
}

/**
 * 把 .env 加载进 process.env。
 *
 * 已存在的进程环境变量优先，不会被 .env 覆盖（Node 的 loadEnvFile 行为）。
 * 文件不存在时返回 missing，由调用方决定是否算错误。
 */
export function loadEnvFile({
	filePath,
	env = process.env,
	enabled = true,
}: LoadEnvFileOptions = {}): EnvInfo {
	if (filePath === true) {
		throw new ConfigError("--env-file 需要指定路径");
	}
	const absolutePath = resolveEnvFilePath(filePath, env);

	if (!enabled) {
		return { loaded: false, skipped: true, path: absolutePath };
	}
	if (!existsSync(absolutePath)) {
		return { loaded: false, missing: true, path: absolutePath };
	}
	if (typeof process.loadEnvFile !== "function") {
		throw new ConfigError(
			"当前 Node.js 不支持 .env（需要 20.12+，本项目要求 24+）",
		);
	}

	try {
		process.loadEnvFile(absolutePath);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		throw new ConfigError(`加载 .env 失败：${absolutePath}（${message}）`);
	}
	return { loaded: true, path: absolutePath };
}
