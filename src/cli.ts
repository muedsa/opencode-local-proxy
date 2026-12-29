#!/usr/bin/env node
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
	addTool,
	ConfigError,
	defaultConfig,
	findTool,
	loadConfig,
	maskKey,
	normalizeConfig,
	PACKAGE_NAME,
	type ProxyConfig,
	removeTool,
	resolveConfigPath,
	saveConfig,
	VERSION,
} from "./config.ts";
import { StatusDashboard } from "./dashboard.ts";
import { type EnvInfo, loadEnvFile } from "./env.ts";
import { type ProxyLogger, startProxy } from "./server.ts";
import { readUsageRecords, summarizeUsage, type UsageTotals } from "./stats.ts";

type FlagValue = string | boolean;
type Flags = Record<string, FlagValue | undefined>;

export interface CliIO {
	stdout: {
		write(chunk: string): unknown;
		isTTY?: boolean;
		columns?: number;
		rows?: number;
	};
	stderr: { write(chunk: string): unknown };
}

class CliError extends Error {
	exitCode: number;

	constructor(message: string, exitCode = 1) {
		super(message);
		this.name = "CliError";
		this.exitCode = exitCode;
	}
}

function parseArgs(argv: string[]): { positional: string[]; flags: Flags } {
	const positional: string[] = [];
	const flags: Flags = {};

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--") {
			positional.push(...argv.slice(i + 1));
			break;
		}
		if (arg.startsWith("--")) {
			const body = arg.slice(2);
			const eq = body.indexOf("=");
			if (eq >= 0) {
				flags[body.slice(0, eq)] = body.slice(eq + 1);
				continue;
			}
			const next = argv[i + 1];
			if (next !== undefined && !next.startsWith("--")) {
				flags[body] = next;
				i += 1;
			} else {
				flags[body] = true;
			}
			continue;
		}
		positional.push(arg);
	}

	return { positional, flags };
}

function flagString(flags: Flags, name: string): string | undefined {
	const value = flags[name];
	return typeof value === "string" ? value : undefined;
}

function write(stream: { write(chunk: string): unknown }, text: unknown): void {
	const value = String(text);
	stream.write(value.endsWith("\n") ? value : `${value}\n`);
}

function truncate(text: unknown, max: number): string {
	const value = String(text ?? "")
		.replace(/\s+/g, " ")
		.trim();
	return value.length > max ? `${value.slice(0, max)}…` : value;
}

function displayHost(host: string): string {
	if (!host || host === "0.0.0.0" || host === "::") return "127.0.0.1";
	return host.includes(":") ? `[${host}]` : host;
}

function baseUrlFor(config: ProxyConfig): string {
	return `http://${displayHost(config.listen.host)}:${config.listen.port}`;
}

function envLabel(envInfo: EnvInfo | null | undefined): string {
	if (envInfo?.skipped) return "已跳过（--no-env）";
	if (envInfo?.loaded) return `${envInfo.path}（已加载）`;
	return "未加载 .env";
}

function parsePort(value: FlagValue | undefined): number {
	const port = typeof value === "string" ? Number(value) : Number.NaN;
	if (!Number.isInteger(port) || port < 0 || port > 65535) {
		throw new CliError(`端口无效：${String(value)}`, 2);
	}
	return port;
}

function formatTable(
	headers: string[],
	rows: ReadonlyArray<readonly string[]>,
): string {
	const widths = headers.map((header, index) =>
		Math.max(
			header.length,
			...rows.map((row) => String(row[index] ?? "").length),
		),
	);
	const formatRow = (row: readonly string[]): string =>
		row
			.map((cell, index) => String(cell ?? "").padEnd(widths[index]))
			.join("  ");
	return [
		formatRow(headers),
		widths.map((width) => "-".repeat(width)).join("  "),
		...rows.map(formatRow),
	].join("\n");
}

function formatCount(value: number): string {
	return Math.round(value).toLocaleString("en-US");
}

function formatRate(rate: number | null): string {
	return rate === null ? "—" : `${(rate * 100).toFixed(1)}%`;
}

function formatCost(value: number | null): string {
	if (value === null) return "—";
	if (value === 0) return "$0";
	const digits = Math.abs(value) < 0.001 ? 8 : 6;
	return `$${value.toFixed(digits).replace(/0+$/, "").replace(/\.$/, "")}`;
}

const USAGE_NUMERIC_HEADERS = [
	"REQ",
	"OK",
	"FAIL",
	"ABORT",
	"UNCACHED",
	"CACHE_READ",
	"CACHE_WRITE",
	"OUTPUT",
	"REASON",
	"TOTAL",
	"HIT%",
	"COST",
];

function usageRow(group: UsageTotals): string[] {
	return [
		String(group.requests),
		String(group.ok),
		String(group.failed),
		String(group.aborted),
		formatCount(group.uncachedInput),
		formatCount(group.cacheRead),
		formatCount(group.cacheWrite),
		formatCount(group.output),
		formatCount(group.reasoning),
		formatCount(group.total),
		formatRate(group.cacheHitRate),
		group.costKnownRequests > 0 ? formatCost(group.cost) : "—",
	];
}

function parseDaysFlag(flags: Flags): number | undefined {
	const raw = flags.days;
	if (raw === undefined) return undefined;
	if (typeof raw !== "string" || !/^\d+$/.test(raw)) {
		throw new CliError("--days 必须是正整数", 2);
	}
	const days = Number(raw);
	if (!Number.isInteger(days) || days < 1 || days > 36_500) {
		throw new CliError("--days 必须是 1 到 36500 之间的整数", 2);
	}
	return days;
}

function usageText(): string {
	return [
		`${PACKAGE_NAME} ${VERSION}`,
		"",
		"用法：node dist/cli.js <命令> [选项]",
		"",
		"命令：",
		"  serve                 启动代理",
		"  init                  创建 config.json",
		"  key add <名称>         生成并保存工具 key",
		"  key list              列出工具 key（脱敏）",
		"  key show <名称>        显示完整 key",
		"  key remove <名称>      删除工具 key",
		"  check                 检查配置（--online 同时探测上游）",
		"  stats                 查看 token 用量统计",
		"  version               显示版本",
		"  help                  显示帮助",
		"",
		"通用选项：",
		"  --config <路径>        配置文件（默认 config.json，可用 OPENCODE_PROXY_CONFIG 指定）",
		"  --env-file <路径>      .env 路径（默认 .env，可用 OPENCODE_PROXY_ENV_FILE 指定）",
		"  --no-env              不加载 .env",
		"  --json                以 JSON 输出",
		"",
		"serve 选项：",
		"  --host <地址>         监听地址（默认来自配置）",
		"  --port <端口>         监听端口（默认来自配置）",
		"  --quiet               不打印请求日志",
		"  --no-dashboard        不显示状态面板，改为打印请求日志",
		"",
		"stats 选项：",
		"  --days <天数>          只统计最近 N 天（含今天）",
		"  --tool <名称或脱敏key>  只统计某个工具",
		"  --json                输出完整 JSON",
		"",
		"上游 key 可通过环境变量 OPENCODE_API_KEY / OPENCODE_GO_API_KEY 提供；",
		"serve、check、key、stats 命令会自动读取工作目录的 .env。",
	].join("\n");
}

async function commandServe(
	flags: Flags,
	io: CliIO,
	envInfo: EnvInfo | null,
): Promise<number> {
	const configPath = resolveConfigPath(flagString(flags, "config"));
	let config = await loadConfig({ filePath: configPath });
	if (flags.port !== undefined) config.listen.port = parsePort(flags.port);
	if (typeof flags.host === "string") config.listen.host = flags.host;
	config = normalizeConfig(config);

	if (!config.upstream.apiKey) {
		throw new CliError(
			`上游 OpenCode API key 未配置。\n` +
				`设置环境变量 OPENCODE_API_KEY（或 OPENCODE_GO_API_KEY），` +
				`或写入 ${configPath} 的 upstream.apiKey。`,
		);
	}

	const isLoopbackBind =
		config.listen.host === "localhost" ||
		config.listen.host === "::1" ||
		config.listen.host === "127.0.0.1" ||
		config.listen.host.startsWith("127.");
	let dashboard: StatusDashboard | null = null;
	const useDashboard =
		io.stdout.isTTY === true && !flags.quiet && !flags["no-dashboard"];
	const logger: ProxyLogger = useDashboard
		? {
				request() {},
				error: (line) => {
					if (dashboard) dashboard.addError(line);
					else io.stderr.write(`${line}\n`);
				},
			}
		: flags.quiet
			? { request() {}, error: (line) => io.stderr.write(`${line}\n`) }
			: {
					request: (line) => io.stdout.write(`${line}\n`),
					error: (line) => io.stderr.write(`${line}\n`),
				};

	const proxy = await startProxy(config, { logger }).catch((err: unknown) => {
		const code =
			err instanceof Error ? (err as NodeJS.ErrnoException).code : undefined;
		if (code === "EADDRINUSE") {
			throw new CliError(
				`端口 ${config.listen.port} 已被占用，换一个端口（--port）或先停掉旧进程。`,
			);
		}
		throw err;
	});

	const baseUrl = proxy.url;
	const enabled = config.tools.filter((tool) => tool.enabled).length;
	const notice = !isLoopbackBind
		? "代理监听在非回环地址，任何拿到工具 key 的客户端（以及配置为 * 的网页）都能使用你的 OpenCode 额度。"
		: config.tools.length === 0
			? `还没有工具 key，运行：node dist/cli.js key add <名称> --config "${configPath}"`
			: null;

	if (useDashboard) {
		dashboard = new StatusDashboard(io.stdout, {
			title: `${PACKAGE_NAME} ${VERSION}`,
			url: baseUrl,
			upstream: config.upstream.baseUrl,
			configPath,
			envLabel: envInfo?.loaded ? envLabel(envInfo) : null,
			toolsTotal: config.tools.length,
			toolsEnabled: enabled,
			statsEnabled: config.stats.enabled,
			statsFile: resolve(config.stats.file),
			notice,
			refreshMs: 1000,
		});
		dashboard.start();
	} else {
		write(io.stdout, `${PACKAGE_NAME} ${VERSION}`);
		write(io.stdout, `  配置   ${configPath}`);
		if (envInfo?.loaded) {
			write(io.stdout, `  环境   ${envLabel(envInfo)}`);
		}
		write(io.stdout, `  监听   ${baseUrl}`);
		write(
			io.stdout,
			`  上游   ${config.upstream.baseUrl}（key ${maskKey(config.upstream.apiKey)}）`,
		);
		write(io.stdout, `  工具   ${config.tools.length} 个（${enabled} 启用）`);
		write(
			io.stdout,
			`  统计   ${config.stats.enabled ? `${resolve(config.stats.file)}（GET /stats）` : "已禁用"}`,
		);
		write(io.stdout, `  接入   OpenAI 兼容   ${baseUrl}/v1`);
		write(io.stdout, `         Anthropic      ${baseUrl}`);
		write(io.stdout, `         Gemini         ${baseUrl}`);
		if (!isLoopbackBind) {
			write(
				io.stdout,
				"注意：代理监听在非回环地址，任何拿到工具 key 的客户端（以及配置为 * 的网页）都能使用你的 OpenCode 额度。",
			);
		}
		if (config.tools.length === 0) {
			write(
				io.stdout,
				`还没有工具 key，运行：node dist/cli.js key add <名称> --config "${configPath}"`,
			);
		}
		write(io.stdout, "按 Ctrl+C 停止");
	}

	await new Promise<void>((resolvePromise) => {
		const stop = (): void => resolvePromise();
		process.once("SIGINT", stop);
		process.once("SIGTERM", stop);
		if (process.platform === "win32") process.once("SIGBREAK", stop);
	});

	dashboard?.stop();
	await proxy.close();
	write(io.stdout, "已停止");
	return 0;
}

async function commandInit(flags: Flags, io: CliIO): Promise<number> {
	const configPath = resolveConfigPath(flagString(flags, "config"));
	if (existsSync(configPath) && !flags.force) {
		throw new CliError(`配置文件已存在：${configPath}\n如需覆盖，加 --force。`);
	}
	const config = defaultConfig();
	const baseUrl = flagString(flags, "base-url");
	const apiKey = flagString(flags, "api-key");
	if (baseUrl !== undefined) config.upstream.baseUrl = baseUrl;
	if (apiKey !== undefined) config.upstream.apiKey = apiKey;
	await saveConfig(configPath, config);

	write(io.stdout, `已创建 ${configPath}`);
	write(io.stdout, "下一步：");
	write(
		io.stdout,
		"  1. 设置上游 key：export OPENCODE_API_KEY=...（或编辑 upstream.apiKey）",
	);
	write(
		io.stdout,
		`  2. 创建工具 key：node dist/cli.js key add <工具名> --config "${configPath}"`,
	);
	write(
		io.stdout,
		`  3. 启动：node dist/cli.js serve --config "${configPath}"`,
	);
	return 0;
}

async function commandKey(
	positional: string[],
	flags: Flags,
	io: CliIO,
): Promise<number> {
	const sub: string | undefined = positional[0];
	const configPath = resolveConfigPath(flagString(flags, "config"));

	if (sub === "add") {
		const name: string | undefined = positional[1];
		if (!name) {
			throw new CliError("用法：key add <工具名> [--key <自定义 key>]", 2);
		}
		const config = await loadConfig({
			filePath: configPath,
			allowMissing: true,
			applyEnv: false,
		});
		const keyValue = flagString(flags, "key");
		const { config: next, tool } = addTool(config, name, { key: keyValue });
		await saveConfig(configPath, next);

		if (flags.json) {
			write(
				io.stdout,
				JSON.stringify(
					{
						name: tool.name,
						key: tool.key,
						config: configPath,
						baseUrl: baseUrlFor(next),
					},
					null,
					2,
				),
			);
			return 0;
		}

		write(io.stdout, `已创建工具 key：${tool.name}`);
		write(io.stdout, `  ${tool.key}`);
		write(io.stdout, "请立即保存到工具配置里；之后可用 key show 查看。");
		write(io.stdout, `  配置   ${configPath}`);
		write(io.stdout, `  OpenAI 兼容 base URL   ${baseUrlFor(next)}/v1`);
		write(io.stdout, `  Anthropic base URL     ${baseUrlFor(next)}`);
		const envKey =
			process.env.OPENCODE_API_KEY || process.env.OPENCODE_GO_API_KEY;
		if (!next.upstream.apiKey && !envKey) {
			write(
				io.stdout,
				"提醒：上游 API key 仍未配置，启动前设置 OPENCODE_API_KEY 或 config.upstream.apiKey。",
			);
		}
		return 0;
	}

	if (sub === "list" || sub === undefined) {
		const config = await loadConfig({
			filePath: configPath,
			allowMissing: true,
			applyEnv: false,
		});
		if (flags.json) {
			write(
				io.stdout,
				JSON.stringify(
					config.tools.map((tool) => ({
						name: tool.name,
						enabled: tool.enabled,
						key: maskKey(tool.key),
					})),
					null,
					2,
				),
			);
			return 0;
		}
		if (config.tools.length === 0) {
			write(io.stdout, "还没有工具 key，运行：node dist/cli.js key add <名称>");
			return 0;
		}
		write(
			io.stdout,
			formatTable(
				["NAME", "ENABLED", "KEY"],
				config.tools.map((tool) => [
					tool.name,
					tool.enabled ? "yes" : "no",
					maskKey(tool.key),
				]),
			),
		);
		return 0;
	}

	if (sub === "show") {
		const name: string | undefined = positional[1];
		if (!name) throw new CliError("用法：key show <工具名>", 2);
		const config = await loadConfig({ filePath: configPath, applyEnv: false });
		const tool = findTool(config, name);
		if (!tool) throw new CliError(`找不到工具：${name}`);
		if (flags.json) {
			write(io.stdout, JSON.stringify(tool, null, 2));
			return 0;
		}
		write(io.stdout, `工具：${tool.name}`);
		write(io.stdout, `Key：${tool.key}`);
		write(io.stdout, `状态：${tool.enabled ? "启用" : "停用"}`);
		return 0;
	}

	if (sub === "remove" || sub === "rm") {
		const selector: string | undefined = positional[1];
		if (!selector) throw new CliError("用法：key remove <工具名或 key>", 2);
		const config = await loadConfig({ filePath: configPath, applyEnv: false });
		const { config: next, removed } = removeTool(config, selector);
		if (!removed) throw new CliError(`找不到工具：${selector}`);
		await saveConfig(configPath, next);
		write(
			io.stdout,
			`已删除工具 key：${removed.name}（${maskKey(removed.key)}）`,
		);
		return 0;
	}

	throw new CliError("用法：key add|list|show|remove", 2);
}

async function commandStats(flags: Flags, io: CliIO): Promise<number> {
	const configPath = resolveConfigPath(flagString(flags, "config"));
	const config = await loadConfig({ filePath: configPath, allowMissing: true });
	const days = parseDaysFlag(flags);
	const tool = flagString(flags, "tool") ?? flagString(flags, "key");
	const filePath = resolve(config.stats.file);
	const records = await readUsageRecords(filePath);
	const summary = summarizeUsage(records, { days, tool });
	const scope = [
		days === undefined ? "全部" : `最近 ${days} 天`,
		...(tool === undefined ? [] : [`工具 ${tool}`]),
	].join(" · ");

	if (flags.json) {
		write(
			io.stdout,
			JSON.stringify(
				{ enabled: config.stats.enabled, file: filePath, ...summary },
				null,
				2,
			),
		);
		return 0;
	}

	write(io.stdout, `${PACKAGE_NAME} ${VERSION} 用量统计`);
	write(io.stdout, `  文件   ${filePath}`);
	write(io.stdout, `  范围   ${scope}`);
	write(io.stdout, `  生成   ${summary.generatedAt}`);
	write(io.stdout, "");
	const totals = summary.totals;
	write(
		io.stdout,
		`请求次数  ${formatCount(totals.requests)}（成功 ${formatCount(totals.ok)} · 失败 ${formatCount(totals.failed)} · 中止 ${formatCount(totals.aborted)} · 有 usage ${formatCount(totals.usageRequests)} · 命中缓存 ${formatCount(totals.cacheHitRequests)}）`,
	);
	write(io.stdout, `未缓存输入  ${formatCount(totals.uncachedInput)}`);
	write(io.stdout, `缓存读取  ${formatCount(totals.cacheRead)}`);
	write(
		io.stdout,
		`缓存写入  ${formatCount(totals.cacheWrite)}（5m ${formatCount(totals.cacheWrite5m)} · 1h ${formatCount(totals.cacheWrite1h)}）`,
	);
	write(
		io.stdout,
		`输出  ${formatCount(totals.output)}（其中推理 ${formatCount(totals.reasoning)}）`,
	);
	write(io.stdout, `Token 合计  ${formatCount(totals.total)}`);
	write(
		io.stdout,
		`缓存命中率  ${formatRate(totals.cacheHitRate)}（缓存读取 ÷ 输入侧 tokens）`,
	);
	write(
		io.stdout,
		`费用  ${totals.costKnownRequests > 0 ? formatCost(totals.cost) : "—"}（${formatCount(totals.costKnownRequests)} 条有费用数据）｜ list ${formatCost(totals.listCost)} ｜ Go 额度 ${formatCost(totals.allowance)}`,
	);

	if (summary.totals.requests === 0) {
		write(io.stdout, "");
		write(io.stdout, "没有符合条件的用量记录。");
		return 0;
	}

	write(io.stdout, "");
	write(io.stdout, "按工具 key");
	write(
		io.stdout,
		formatTable(
			["TOOL", "KEY", ...USAGE_NUMERIC_HEADERS],
			summary.byKey.map((group) => [
				group.tool,
				group.keyMask || "—",
				...usageRow(group),
			]),
		),
	);
	write(io.stdout, "");
	write(io.stdout, "按模型");
	write(
		io.stdout,
		formatTable(
			["MODEL", ...USAGE_NUMERIC_HEADERS],
			summary.byModel.map((group) => [group.key, ...usageRow(group)]),
		),
	);
	write(io.stdout, "");
	write(io.stdout, "按天");
	const dayGroups = summary.byDay.slice(-14);
	write(
		io.stdout,
		formatTable(
			["DAY", ...USAGE_NUMERIC_HEADERS],
			dayGroups.map((group) => [group.key, ...usageRow(group)]),
		),
	);
	if (summary.byDay.length > 14) {
		write(io.stdout, "（仅显示最近 14 天，完整数据用 --json）");
	}
	return 0;
}

async function commandCheck(
	flags: Flags,
	io: CliIO,
	envInfo: EnvInfo | null,
): Promise<number> {
	const configPath = resolveConfigPath(flagString(flags, "config"));
	const config = await loadConfig({ filePath: configPath });
	let failed = false;

	write(io.stdout, `配置    ${configPath}`);
	write(io.stdout, `环境    ${envLabel(envInfo)}`);
	write(io.stdout, `监听    ${config.listen.host}:${config.listen.port}`);
	write(io.stdout, `上游    ${config.upstream.baseUrl}`);
	if (config.upstream.apiKey) {
		write(io.stdout, `上游 key 已配置（${maskKey(config.upstream.apiKey)}）`);
	} else {
		write(io.stdout, "上游 key 未配置（OPENCODE_API_KEY 或 upstream.apiKey）");
		failed = true;
	}
	const enabled = config.tools.filter((tool) => tool.enabled).length;
	write(io.stdout, `工具    ${config.tools.length} 个（${enabled} 启用）`);
	write(
		io.stdout,
		`统计    ${config.stats.enabled ? resolve(config.stats.file) : "已禁用"}`,
	);

	if (flags.online && config.upstream.apiKey) {
		try {
			const response = await fetch(`${config.upstream.baseUrl}/v1/models`, {
				headers: {
					authorization: `Bearer ${config.upstream.apiKey}`,
					"user-agent": `${PACKAGE_NAME}/${VERSION}`,
				},
				signal: AbortSignal.timeout(15_000),
			});
			const text = await response.text();
			if (!response.ok) {
				failed = true;
				write(
					io.stdout,
					`上游连通失败：HTTP ${response.status} ${truncate(text, 300)}`,
				);
			} else {
				let count: number | null = null;
				try {
					const payload = JSON.parse(text) as { data?: unknown };
					count = Array.isArray(payload?.data) ? payload.data.length : null;
				} catch {
					// 忽略解析失败，只报告连通
				}
				write(
					io.stdout,
					`上游连通：HTTP ${response.status}${count === null ? "" : `，模型 ${count} 个`}`,
				);
			}
		} catch (err) {
			failed = true;
			const message = err instanceof Error ? err.message : String(err);
			write(io.stdout, `上游连接失败：${message}`);
		}
	}

	return failed ? 1 : 0;
}

export async function main(
	argv: string[] = process.argv.slice(2),
	io?: CliIO,
): Promise<number> {
	const streams: CliIO = io ?? {
		stdout: process.stdout,
		stderr: process.stderr,
	};
	const { positional, flags } = parseArgs(argv);
	const command = positional[0] ?? "help";

	try {
		let envInfo: EnvInfo | null = null;
		if (["serve", "check", "key", "stats"].includes(command)) {
			if (flags["env-file"] && flags["no-env"]) {
				throw new CliError("--env-file 与 --no-env 不能同时使用", 2);
			}
			envInfo = loadEnvFile({
				filePath: flags["env-file"],
				enabled: !flags["no-env"],
			});
			if (flags["env-file"] && !flags["no-env"] && envInfo.missing) {
				throw new CliError(`.env 文件不存在：${envInfo.path}`, 2);
			}
		}

		switch (command) {
			case "serve":
				return await commandServe(flags, streams, envInfo);
			case "init":
				return await commandInit(flags, streams);
			case "key":
				return await commandKey(positional.slice(1), flags, streams);
			case "check":
				return await commandCheck(flags, streams, envInfo);
			case "stats":
				return await commandStats(flags, streams);
			case "version":
			case "--version":
				write(streams.stdout, `${PACKAGE_NAME} ${VERSION}`);
				return 0;
			case "help":
			case "--help":
			case "-h":
				write(streams.stdout, usageText());
				return 0;
			default:
				throw new CliError(`未知命令：${command}\n\n${usageText()}`, 2);
		}
	} catch (err) {
		if (err instanceof CliError) {
			write(streams.stderr, err.message);
			return err.exitCode;
		}
		if (err instanceof ConfigError) {
			write(streams.stderr, `配置错误：${err.message}`);
			return 2;
		}
		const message =
			err instanceof Error ? (err.stack ?? err.message) : String(err);
		write(streams.stderr, message);
		return 1;
	}
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : null;
const selfPath = fileURLToPath(import.meta.url);
const invokedDirectly =
	invokedPath !== null &&
	(process.platform === "win32"
		? invokedPath.toLowerCase() === selfPath.toLowerCase()
		: invokedPath === selfPath);

if (invokedDirectly) {
	main().then(
		(code) => {
			process.exitCode = code;
		},
		(err: unknown) => {
			const message =
				err instanceof Error ? (err.stack ?? err.message) : String(err);
			process.stderr.write(`${message}\n`);
			process.exitCode = 1;
		},
	);
}
