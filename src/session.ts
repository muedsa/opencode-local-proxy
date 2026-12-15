import { createHash } from "node:crypto";

const SESSION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const MAX_HINT_LENGTH = 200;

export const SESSION_HEADER = "x-opencode-session";
export const SESSION_SOURCE_HEADER = "x-opencode-proxy-session-source";

/** 可来自 Node 的 req.headers，也可来自测试里的普通对象。 */
export type HeaderSource = Record<string, unknown> | null | undefined;

export interface SessionResult {
	id: string;
	source: string;
}

export interface DeriveSessionInput {
	toolName: string;
	headers?: HeaderSource;
	body?: unknown;
	hintHeaders?: readonly string[];
	bodyKeys?: readonly string[];
}

/** 把 Node 的 req.headers（键已是小写）或任意大小写对象统一成小写键。 */
export function normalizeHeaders(
	headers: HeaderSource = {},
): Record<string, string> {
	const out: Record<string, string> = Object.create(null);
	for (const [name, value] of Object.entries(headers ?? {})) {
		if (value === undefined || value === null) continue;
		out[name.toLowerCase()] = Array.isArray(value)
			? String(value[0])
			: String(value);
	}
	return out;
}

export function headerValue(
	headers: HeaderSource,
	name: string,
): string | undefined {
	const direct = headers?.[name.toLowerCase()];
	if (Array.isArray(direct)) {
		return direct.length > 0 ? String(direct[0]) : undefined;
	}
	if (direct === undefined || direct === null) return undefined;
	return String(direct);
}

/** OpenCode 不解析值的含义，但要求可安全放进 HTTP 头。 */
export function sanitizeSessionId(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	if (!SESSION_ID_PATTERN.test(trimmed)) return null;
	return trimmed;
}

export function hashSession(toolName: string, hint = ""): string {
	const digest = createHash("sha256")
		.update("opencode-local-proxy/session/v1\0")
		.update(String(toolName))
		.update("\0")
		.update(String(hint))
		.digest("hex")
		.slice(0, 32);
	return `ses_${digest}`;
}

function normalizeHint(value: unknown): string | null {
	let text: string;
	if (typeof value === "number" && Number.isFinite(value)) {
		text = String(value);
	} else if (typeof value === "string") {
		text = value;
	} else {
		return null;
	}
	const trimmed = text.trim();
	if (!trimmed || trimmed.length > MAX_HINT_LENGTH) return null;
	if (hasControlCharacter(trimmed)) return null;
	return trimmed;
}

function hasControlCharacter(value: string): boolean {
	for (const character of value) {
		const code = character.codePointAt(0) ?? 0;
		if (code < 0x20 || code === 0x7f) return true;
	}
	return false;
}

export function getPathValue(value: unknown, dottedPath: string): unknown {
	if (value === null || typeof value !== "object") return undefined;
	let cursor: unknown = value;
	for (const segment of dottedPath.split(".")) {
		if (cursor === null || typeof cursor !== "object") return undefined;
		if (!Object.hasOwn(cursor, segment)) return undefined;
		cursor = (cursor as Record<string, unknown>)[segment];
	}
	return cursor;
}

/**
 * 计算要发给上游的 x-opencode-session。
 *
 * 优先级：
 *   1. 客户端自己发的合法 x-opencode-session（原样透传，避免拆分会话）
 *   2. session.hintHeaders 里的会话提示头
 *   3. 请求体 session.bodyKeys 里的会话提示字段
 *   4. 回退到工具名（同一个工具 key 一个稳定会话）
 */
export function deriveSession({
	toolName,
	headers,
	body = null,
	hintHeaders = [],
	bodyKeys = [],
}: DeriveSessionInput): SessionResult {
	const normalized = normalizeHeaders(headers);

	const explicit = sanitizeSessionId(headerValue(normalized, SESSION_HEADER));
	if (explicit) {
		return { id: explicit, source: "client" };
	}

	for (const name of hintHeaders) {
		const hint = normalizeHint(headerValue(normalized, name));
		if (hint) {
			return { id: hashSession(toolName, hint), source: `header:${name}` };
		}
	}

	for (const path of bodyKeys) {
		const hint = normalizeHint(getPathValue(body, path));
		if (hint) {
			return { id: hashSession(toolName, hint), source: `body:${path}` };
		}
	}

	return { id: hashSession(toolName), source: "tool" };
}
