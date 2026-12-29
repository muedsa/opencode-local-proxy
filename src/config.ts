import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";

const require = createRequire(import.meta.url);
const pkg = require("../package.json") as { name: string; version: string };

export const PACKAGE_NAME = pkg.name;
export const VERSION = pkg.version;

export const TOOL_KEY_PREFIX = "sk-ocproxy-";
export const DEFAULT_CONFIG_FILE = "config.json";
export const DEFAULT_UPSTREAM_BASE_URL = "https://opencode.ai/inference/go";
export const DEFAULT_TIMEOUT_MS = 600_000;
export const DEFAULT_MAX_BODY_BYTES = 32 * 1024 * 1024;

export const DEFAULT_HINT_HEADERS: readonly string[] = Object.freeze([
	"x-session-id",
	"x-conversation-id",
	"x-chat-id",
	"x-thread-id",
]);

export const DEFAULT_BODY_KEYS: readonly string[] = Object.freeze([
	"metadata.session_id",
	"metadata.user_id",
	"session_id",
	"conversation_id",
	"user",
]);

export interface ListenConfig {
	host: string;
	port: number;
}

export interface UpstreamConfig {
	baseUrl: string;
	apiKey: string;
	timeoutMs: number;
	userAgent: string;
}

export interface SessionConfig {
	hintHeaders: string[];
	bodyKeys: string[];
}

export interface CorsConfig {
	origins: string[];
}

export interface LimitsConfig {
	maxBodyBytes: number;
}

export interface StatsConfig {
	enabled: boolean;
	file: string;
	injectStreamUsage: boolean;
}

export interface ToolConfig {
	name: string;
	key: string;
	enabled: boolean;
}

export interface ProxyConfig {
	listen: ListenConfig;
	upstream: UpstreamConfig;
	session: SessionConfig;
	cors: CorsConfig;
	limits: LimitsConfig;
	stats: StatsConfig;
	tools: ToolConfig[];
}

export interface LoadConfigOptions {
	filePath?: string;
	env?: NodeJS.ProcessEnv;
	allowMissing?: boolean;
	applyEnv?: boolean;
}

export class ConfigError extends Error {
	exitCode: number;

	constructor(message: string) {
		super(message);
		this.name = "ConfigError";
		this.exitCode = 2;
	}
}

export function defaultConfig(): ProxyConfig {
	return {
		listen: { host: "127.0.0.1", port: 8787 },
		upstream: {
			baseUrl: DEFAULT_UPSTREAM_BASE_URL,
			apiKey: "",
			timeoutMs: DEFAULT_TIMEOUT_MS,
			userAgent: `${PACKAGE_NAME}/${VERSION}`,
		},
		session: {
			hintHeaders: [...DEFAULT_HINT_HEADERS],
			bodyKeys: [...DEFAULT_BODY_KEYS],
		},
		cors: { origins: ["*"] },
		limits: { maxBodyBytes: DEFAULT_MAX_BODY_BYTES },
		stats: {
			enabled: true,
			file: "data/usage.jsonl",
			injectStreamUsage: true,
		},
		tools: [],
	};
}

export function resolveConfigPath(
	cliValue: string | undefined,
	env: NodeJS.ProcessEnv = process.env,
): string {
	return resolve(cliValue || env.OPENCODE_PROXY_CONFIG || DEFAULT_CONFIG_FILE);
}

/**
 * 去掉 JSONC 里的行注释与块注释，字符串内的内容保持原样。
 * 返回值只用于 JSON.parse，不保证格式美观。
 */
export function stripJsonComments(text: string): string {
	const source = String(text);
	let out = "";
	let inString = false;
	let escaped = false;
	let inLineComment = false;
	let inBlockComment = false;

	for (let i = 0; i < source.length; i += 1) {
		const ch = source[i];
		const next = source[i + 1];

		if (inLineComment) {
			if (ch === "\n" || ch === "\r") {
				inLineComment = false;
				out += ch;
			}
			continue;
		}

		if (inBlockComment) {
			if (ch === "*" && next === "/") {
				inBlockComment = false;
				i += 1;
			} else if (ch === "\n" || ch === "\r") {
				out += ch;
			}
			continue;
		}

		if (inString) {
			out += ch;
			if (escaped) {
				escaped = false;
			} else if (ch === "\\") {
				escaped = true;
			} else if (ch === '"') {
				inString = false;
			}
			continue;
		}

		if (ch === '"') {
			inString = true;
			out += ch;
			continue;
		}
		if (ch === "/" && next === "/") {
			inLineComment = true;
			i += 1;
			continue;
		}
		if (ch === "/" && next === "*") {
			inBlockComment = true;
			i += 1;
			continue;
		}
		out += ch;
	}

	return out;
}

/** 去掉对象/数组末尾多余逗号，字符串内的逗号不动。 */
export function stripTrailingCommas(text: string): string {
	const source = String(text);
	let out = "";
	let inString = false;
	let escaped = false;

	for (let i = 0; i < source.length; i += 1) {
		const ch = source[i];
		if (inString) {
			out += ch;
			if (escaped) {
				escaped = false;
			} else if (ch === "\\") {
				escaped = true;
			} else if (ch === '"') {
				inString = false;
			}
			continue;
		}
		if (ch === '"') {
			inString = true;
			out += ch;
			continue;
		}
		if (ch === ",") {
			let j = i + 1;
			while (j < source.length && /\s/.test(source[j])) j += 1;
			if (source[j] === "}" || source[j] === "]") continue;
		}
		out += ch;
	}

	return out;
}

export function parseConfigText(text: string, source = "config"): unknown {
	const withoutBom = String(text).replace(/^\uFEFF/, "");
	const cleaned = stripTrailingCommas(stripJsonComments(withoutBom));
	try {
		return JSON.parse(cleaned) as unknown;
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		throw new ConfigError(`${source} 不是有效的 JSON/JSONC：${message}`);
	}
}

function asObject(value: unknown, label: string): Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		throw new ConfigError(`${label} 必须是 JSON 对象`);
	}
	return value as Record<string, unknown>;
}

interface StringOptions {
	allowEmpty?: boolean;
	maxLength?: number;
}

function asString(
	value: unknown,
	label: string,
	options: StringOptions = {},
): string {
	const { allowEmpty = false, maxLength = 4096 } = options;
	if (typeof value !== "string") {
		throw new ConfigError(`${label} 必须是字符串`);
	}
	const trimmed = value.trim();
	if (!allowEmpty && trimmed === "") {
		throw new ConfigError(`${label} 不能为空`);
	}
	if (trimmed.length > maxLength) {
		throw new ConfigError(`${label} 过长（最多 ${maxLength} 字符）`);
	}
	if (
		trimmed.includes("\u0000") ||
		trimmed.includes("\r") ||
		trimmed.includes("\n")
	) {
		throw new ConfigError(`${label} 不能包含换行或 NUL 字符`);
	}
	return trimmed;
}

function asInteger(
	value: unknown,
	label: string,
	{ min, max }: { min: number; max: number },
): number {
	if (typeof value !== "number" || !Number.isInteger(value)) {
		throw new ConfigError(`${label} 必须是整数`);
	}
	if (value < min || value > max) {
		throw new ConfigError(`${label} 必须在 ${min} 到 ${max} 之间`);
	}
	return value;
}

function asStringArray(value: unknown, label: string): string[] {
	if (!Array.isArray(value)) {
		throw new ConfigError(`${label} 必须是数组`);
	}
	return value.map((item, index) => asString(item, `${label}[${index}]`));
}

function normalizeBaseUrl(value: unknown): string {
	const raw = asString(value, "upstream.baseUrl");
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new ConfigError(`upstream.baseUrl 不是合法 URL：${raw}`);
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new ConfigError("upstream.baseUrl 只支持 http/https");
	}
	if (url.username || url.password) {
		throw new ConfigError("upstream.baseUrl 不能包含用户名或密码");
	}
	if (url.search || url.hash) {
		throw new ConfigError("upstream.baseUrl 不能包含查询参数或 hash");
	}
	const pathname = url.pathname.replace(/\/+$/, "");
	return `${url.origin}${pathname}`;
}

const HEADER_NAME_PATTERN = /^[a-z0-9!#$%&'*+.^_`|~-]+$/;
const RESERVED_HINT_HEADERS = new Set([
	"authorization",
	"cookie",
	"host",
	"content-length",
	"content-type",
	"x-opencode-session",
	"x-api-key",
	"api-key",
	"x-goog-api-key",
]);

function normalizeHintHeaders(value: unknown): string[] {
	const raw = asStringArray(value, "session.hintHeaders");
	const out: string[] = [];
	for (const item of raw) {
		const name = item.toLowerCase();
		if (!HEADER_NAME_PATTERN.test(name)) {
			throw new ConfigError(`session.hintHeaders 中的请求头名称无效：${item}`);
		}
		if (RESERVED_HINT_HEADERS.has(name)) {
			throw new ConfigError(`session.hintHeaders 不能使用请求头：${name}`);
		}
		if (!out.includes(name)) out.push(name);
	}
	return out;
}

const BODY_KEY_PATTERN = /^[A-Za-z0-9_$-]+(?:\.[A-Za-z0-9_$-]+)*$/;

function normalizeBodyKeys(value: unknown): string[] {
	const raw = asStringArray(value, "session.bodyKeys");
	const out: string[] = [];
	for (const item of raw) {
		if (!BODY_KEY_PATTERN.test(item)) {
			throw new ConfigError(`session.bodyKeys 中的路径无效：${item}`);
		}
		if (!out.includes(item)) out.push(item);
	}
	return out;
}

function normalizeOrigins(value: unknown): string[] {
	const raw = asStringArray(value, "cors.origins");
	const out: string[] = [];
	for (const item of raw) {
		if (item === "*") {
			if (!out.includes("*")) out.push("*");
			continue;
		}
		let url: URL;
		try {
			url = new URL(item);
		} catch {
			throw new ConfigError(`cors.origins 中的来源无效：${item}`);
		}
		if (url.protocol !== "http:" && url.protocol !== "https:") {
			throw new ConfigError(`cors.origins 只支持 http/https 来源：${item}`);
		}
		if (url.pathname !== "/" || url.search || url.hash) {
			throw new ConfigError(
				`cors.origins 只写来源（协议 + 域名 + 端口），不要带路径：${item}`,
			);
		}
		if (!out.includes(url.origin)) out.push(url.origin);
	}
	return out;
}

const TOOL_NAME_PATTERN = /^[\p{L}\p{N} ._-]+$/u;

function normalizeTools(value: unknown): ToolConfig[] {
	if (!Array.isArray(value)) {
		throw new ConfigError("tools 必须是数组");
	}
	const names = new Set<string>();
	const keys = new Set<string>();
	return value.map((entry, index) => {
		const obj = asObject(entry, `tools[${index}]`);
		const name = asString(obj.name, `tools[${index}].name`, { maxLength: 64 });
		if (!TOOL_NAME_PATTERN.test(name)) {
			throw new ConfigError(
				`tools[${index}].name 只能包含字母、数字、空格、点、下划线、短横线：${name}`,
			);
		}
		if (names.has(name.toLowerCase())) {
			throw new ConfigError(`工具名重复：${name}`);
		}
		const key = asString(obj.key, `tools[${index}].key`, { maxLength: 512 });
		if (/\s/.test(key)) {
			throw new ConfigError(`tools[${index}].key 不能包含空白字符`);
		}
		if (key.length < 8) {
			throw new ConfigError(`tools[${index}].key 至少 8 个字符`);
		}
		if (keys.has(key)) {
			throw new ConfigError(`工具 key 重复：${maskKey(key)}`);
		}
		names.add(name.toLowerCase());
		keys.add(key);

		if (obj.enabled !== undefined && typeof obj.enabled !== "boolean") {
			throw new ConfigError(`tools[${index}].enabled 必须是布尔值`);
		}

		return {
			name,
			key,
			enabled: obj.enabled === undefined ? true : obj.enabled,
		};
	});
}

export function normalizeConfig(
	raw: unknown,
	{ source = "config" }: { source?: string } = {},
): ProxyConfig {
	const root = asObject(raw, `${source} 顶层`);
	const config = defaultConfig();

	if (root.listen !== undefined) {
		const listen = asObject(root.listen, "listen");
		if (listen.host !== undefined) {
			config.listen.host = asString(listen.host, "listen.host", {
				maxLength: 255,
			});
		}
		if (listen.port !== undefined) {
			config.listen.port = asInteger(listen.port, "listen.port", {
				min: 0,
				max: 65535,
			});
		}
	}

	if (root.upstream !== undefined) {
		const upstream = asObject(root.upstream, "upstream");
		if (upstream.baseUrl !== undefined) {
			config.upstream.baseUrl = normalizeBaseUrl(upstream.baseUrl);
		}
		if (upstream.apiKey !== undefined) {
			config.upstream.apiKey = asString(upstream.apiKey, "upstream.apiKey", {
				allowEmpty: true,
				maxLength: 512,
			});
		}
		if (upstream.timeoutMs !== undefined) {
			config.upstream.timeoutMs = asInteger(
				upstream.timeoutMs,
				"upstream.timeoutMs",
				{
					min: 0,
					max: 86_400_000,
				},
			);
		}
		if (upstream.userAgent !== undefined) {
			config.upstream.userAgent = asString(
				upstream.userAgent,
				"upstream.userAgent",
				{
					maxLength: 255,
				},
			);
		}
	}

	if (root.session !== undefined) {
		const session = asObject(root.session, "session");
		if (session.hintHeaders !== undefined) {
			config.session.hintHeaders = normalizeHintHeaders(session.hintHeaders);
		}
		if (session.bodyKeys !== undefined) {
			config.session.bodyKeys = normalizeBodyKeys(session.bodyKeys);
		}
	}

	if (root.cors !== undefined) {
		const cors = asObject(root.cors, "cors");
		if (cors.origins !== undefined) {
			config.cors.origins = normalizeOrigins(cors.origins);
		}
	}

	if (root.limits !== undefined) {
		const limits = asObject(root.limits, "limits");
		if (limits.maxBodyBytes !== undefined) {
			config.limits.maxBodyBytes = asInteger(
				limits.maxBodyBytes,
				"limits.maxBodyBytes",
				{
					min: 1024,
					max: 1024 * 1024 * 1024,
				},
			);
		}
	}

	if (root.stats !== undefined) {
		const stats = asObject(root.stats, "stats");
		if (stats.enabled !== undefined) {
			if (typeof stats.enabled !== "boolean") {
				throw new ConfigError("stats.enabled 必须是布尔值");
			}
			config.stats.enabled = stats.enabled;
		}
		if (stats.file !== undefined) {
			config.stats.file = asString(stats.file, "stats.file", {
				maxLength: 4096,
			});
		}
		if (stats.injectStreamUsage !== undefined) {
			if (typeof stats.injectStreamUsage !== "boolean") {
				throw new ConfigError("stats.injectStreamUsage 必须是布尔值");
			}
			config.stats.injectStreamUsage = stats.injectStreamUsage;
		}
	}

	if (root.tools !== undefined) {
		config.tools = normalizeTools(root.tools);
	}

	return config;
}

function setPath(
	target: Record<string, unknown>,
	keys: readonly string[],
	value: unknown,
): void {
	let cursor = target;
	for (let i = 0; i < keys.length - 1; i += 1) {
		const key = keys[i];
		let child = cursor[key];
		if (child === null || typeof child !== "object" || Array.isArray(child)) {
			child = {};
			cursor[key] = child;
		}
		cursor = child as Record<string, unknown>;
	}
	cursor[keys[keys.length - 1]] = value;
}

export function applyEnvOverrides(
	raw: unknown,
	env: NodeJS.ProcessEnv = process.env,
): Record<string, unknown> {
	const base =
		raw !== null && typeof raw === "object" && !Array.isArray(raw)
			? (raw as Record<string, unknown>)
			: {};
	const next = structuredClone(base) as Record<string, unknown>;

	const apiKey = env.OPENCODE_API_KEY || env.OPENCODE_GO_API_KEY;
	if (apiKey) setPath(next, ["upstream", "apiKey"], apiKey);

	const baseUrl = env.OPENCODE_PROXY_BASE_URL || env.OPENCODE_PROXY_UPSTREAM;
	if (baseUrl) setPath(next, ["upstream", "baseUrl"], baseUrl);

	if (env.OPENCODE_PROXY_HOST)
		setPath(next, ["listen", "host"], env.OPENCODE_PROXY_HOST);

	if (env.OPENCODE_PROXY_PORT !== undefined && env.OPENCODE_PROXY_PORT !== "") {
		const port = Number(env.OPENCODE_PROXY_PORT);
		if (!Number.isInteger(port)) {
			throw new ConfigError("OPENCODE_PROXY_PORT 必须是整数");
		}
		setPath(next, ["listen", "port"], port);
	}

	if (
		env.OPENCODE_PROXY_TIMEOUT_MS !== undefined &&
		env.OPENCODE_PROXY_TIMEOUT_MS !== ""
	) {
		const timeoutMs = Number(env.OPENCODE_PROXY_TIMEOUT_MS);
		if (!Number.isInteger(timeoutMs)) {
			throw new ConfigError("OPENCODE_PROXY_TIMEOUT_MS 必须是整数");
		}
		setPath(next, ["upstream", "timeoutMs"], timeoutMs);
	}

	if (
		env.OPENCODE_PROXY_MAX_BODY_BYTES !== undefined &&
		env.OPENCODE_PROXY_MAX_BODY_BYTES !== ""
	) {
		const maxBodyBytes = Number(env.OPENCODE_PROXY_MAX_BODY_BYTES);
		if (!Number.isInteger(maxBodyBytes)) {
			throw new ConfigError("OPENCODE_PROXY_MAX_BODY_BYTES 必须是整数");
		}
		setPath(next, ["limits", "maxBodyBytes"], maxBodyBytes);
	}

	return next;
}

export async function loadConfig({
	filePath = DEFAULT_CONFIG_FILE,
	env = process.env,
	allowMissing = false,
	applyEnv = true,
}: LoadConfigOptions = {}): Promise<ProxyConfig> {
	const absolutePath = resolve(filePath);
	let text: string | null = null;
	try {
		text = await readFile(absolutePath, "utf8");
	} catch (err) {
		const error = err as NodeJS.ErrnoException;
		if (error.code !== "ENOENT") {
			throw new ConfigError(
				`读取配置失败：${absolutePath}（${error.message}）`,
			);
		}
		if (!allowMissing) {
			throw new ConfigError(
				`配置文件不存在：${absolutePath}\n先运行：node dist/cli.js init`,
			);
		}
	}

	const raw = text === null ? {} : parseConfigText(text, absolutePath);
	return normalizeConfig(applyEnv ? applyEnvOverrides(raw, env) : raw, {
		source: absolutePath,
	});
}

export async function saveConfig(
	filePath: string,
	config: ProxyConfig,
): Promise<ProxyConfig> {
	const absolutePath = resolve(filePath);
	const normalized = normalizeConfig(config, { source: absolutePath });
	const text = `${JSON.stringify(normalized, null, 2)}\n`;
	await mkdir(dirname(absolutePath), { recursive: true });
	await writeFile(absolutePath, text, { encoding: "utf8", mode: 0o600 });
	if (process.platform !== "win32") {
		try {
			await chmod(absolutePath, 0o600);
		} catch {
			// 权限设置失败不影响使用
		}
	}
	return normalized;
}

export function generateToolKey(): string {
	return `${TOOL_KEY_PREFIX}${randomBytes(20).toString("hex")}`;
}

export function hashToolKey(key: string): string {
	return createHash("sha256").update(String(key)).digest("hex");
}

export function createToolIndex(config: ProxyConfig): Map<string, ToolConfig> {
	const index = new Map<string, ToolConfig>();
	for (const tool of config.tools) {
		if (tool.enabled) index.set(hashToolKey(tool.key), tool);
	}
	return index;
}

export function findTool(
	config: ProxyConfig,
	selector: string,
): ToolConfig | null {
	const needle = String(selector ?? "").trim();
	if (!needle) return null;
	return (
		config.tools.find((tool) => tool.name === needle || tool.key === needle) ??
		null
	);
}

export function addTool(
	config: ProxyConfig,
	name: string,
	{ key }: { key?: string } = {},
): { config: ProxyConfig; tool: ToolConfig } {
	const normalizedName = String(name ?? "").trim();
	if (!normalizedName) {
		throw new ConfigError("缺少工具名");
	}
	const newKey = key === undefined ? generateToolKey() : String(key).trim();
	const next = normalizeConfig({
		...config,
		tools: [
			...config.tools,
			{ name: normalizedName, key: newKey, enabled: true },
		],
	});
	return { config: next, tool: next.tools[next.tools.length - 1] };
}

export function removeTool(
	config: ProxyConfig,
	selector: string,
): { config: ProxyConfig; removed: ToolConfig | null } {
	const target = findTool(config, selector);
	if (!target) {
		return { config, removed: null };
	}
	const tools = config.tools.filter((tool) => tool !== target);
	return { config: normalizeConfig({ ...config, tools }), removed: target };
}

export function maskKey(key: unknown): string {
	const value = String(key ?? "");
	if (value.length <= 12) {
		return value.length <= 4 ? "…" : `${value.slice(0, 2)}…${value.slice(-2)}`;
	}
	return `${value.slice(0, 12)}…${value.slice(-4)}`;
}
