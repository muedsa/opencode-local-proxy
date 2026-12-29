import type {
	IncomingHttpHeaders,
	IncomingMessage,
	OutgoingHttpHeaders,
	Server,
	ServerResponse,
} from "node:http";
import http from "node:http";
import https from "node:https";
import type { Socket } from "node:net";
import { performance } from "node:perf_hooks";
import { pipeline } from "node:stream/promises";

import {
	createToolIndex,
	hashToolKey,
	maskKey,
	PACKAGE_NAME,
	type ProxyConfig,
	TOOL_KEY_PREFIX,
	type ToolConfig,
	VERSION,
} from "./config.ts";
import { errorBody, HttpError } from "./errors.ts";
import {
	type ApiFamily,
	detectFamily,
	PROXY_ENDPOINTS,
	routeRequest,
} from "./router.ts";
import {
	deriveSession,
	headerValue,
	SESSION_HEADER,
	SESSION_SOURCE_HEADER,
	type SessionResult,
} from "./session.ts";
import {
	localDay,
	readUsageRecords,
	StatsRecorder,
	summarizeUsage,
} from "./stats.ts";
import {
	createUsageCapture,
	ensureChatStreamUsage,
	isRecord,
	type NormalizedUsage,
} from "./usage.ts";

const HOP_BY_HOP = new Set([
	"connection",
	"keep-alive",
	"proxy-authenticate",
	"proxy-authorization",
	"proxy-connection",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
]);

const DROP_REQUEST_HEADERS = new Set([
	...HOP_BY_HOP,
	"host",
	"content-length",
	"accept-encoding",
	"expect",
	"authorization",
	"x-api-key",
	"api-key",
	"x-goog-api-key",
	"cookie",
	"origin",
	"referer",
	"forwarded",
	"x-forwarded-for",
	"x-forwarded-host",
	"x-forwarded-proto",
	"x-real-ip",
	SESSION_HEADER,
]);

const DROP_RESPONSE_HEADERS = new Set([...HOP_BY_HOP, "content-length"]);

const DEFAULT_ALLOW_HEADERS = [
	"authorization",
	"content-type",
	"x-api-key",
	"api-key",
	"x-goog-api-key",
	"anthropic-version",
	"anthropic-beta",
	"anthropic-dangerous-direct-browser-access",
	"openai-beta",
	"openai-organization",
	"openai-project",
	"x-opencode-session",
	"x-session-id",
	"x-conversation-id",
	"x-chat-id",
	"x-thread-id",
	"x-stainless-os",
	"x-stainless-lang",
	"x-stainless-package-version",
	"x-stainless-runtime",
	"x-stainless-runtime-version",
	"x-stainless-arch",
	"x-stainless-retry-count",
	"x-stainless-timeout",
	"x-stainless-helper-telemetry",
	"x-request-id",
	"x-client-request-id",
].join(", ");

export interface ProxyLogger {
	request(line: string): void;
	error(line: string): void;
}

export interface ProxyHandlerOptions {
	toolIndex?: Map<string, ToolConfig>;
	logger?: ProxyLogger;
	publicUrl?: string | (() => string);
	statsRecorder?: StatsRecorder | null;
}

export interface ProxyHandle {
	server: Server;
	port: number;
	host: string;
	url: string;
	close(): Promise<void>;
}

const defaultLogger: ProxyLogger = {
	request(line) {
		process.stdout.write(`${line}\n`);
	},
	error(line) {
		process.stderr.write(`${line}\n`);
	},
};

const EMPTY_BODY: Buffer = Buffer.alloc(0);

function isLoopback(address: string | undefined): boolean {
	if (!address) return false;
	const value = String(address);
	return (
		value === "127.0.0.1" ||
		value === "::1" ||
		value === "::ffff:127.0.0.1" ||
		value.startsWith("127.")
	);
}

function displayHost(host: string): string {
	if (host === "0.0.0.0" || host === "::" || host === "") return "127.0.0.1";
	return host.includes(":") ? `[${host}]` : host;
}

function defaultPublicUrl(config: ProxyConfig): string {
	return `http://${displayHost(config.listen.host)}:${config.listen.port}`;
}

function corsHeaders(
	config: ProxyConfig,
	origin: string | undefined,
): Record<string, string> {
	const allowed = config.cors.origins;
	let allowOrigin: string | null = null;
	if (allowed.includes("*")) {
		allowOrigin = "*";
	} else if (origin && allowed.includes(origin)) {
		allowOrigin = origin;
	}
	if (!allowOrigin) return {};
	const headers: Record<string, string> = {
		"access-control-allow-origin": allowOrigin,
		"access-control-expose-headers": "*",
	};
	if (allowOrigin !== "*") {
		headers.vary = "Origin";
	}
	return headers;
}

function preflightHeaders(req: IncomingMessage): Record<string, string> {
	const requested = req.headers["access-control-request-headers"];
	const allowHeaders =
		typeof requested === "string" &&
		requested.length > 0 &&
		requested.length <= 4096
			? requested
			: DEFAULT_ALLOW_HEADERS;
	return {
		"access-control-allow-methods": "GET, HEAD, POST, OPTIONS",
		"access-control-allow-headers": allowHeaders,
		"access-control-max-age": "86400",
	};
}

function looksLikeJson(contentType: string | string[] | undefined): boolean {
	return (
		typeof contentType === "string" &&
		/^application\/(?:[A-Za-z0-9!#$&^_.+-]+\+)?json\b/i.test(contentType.trim())
	);
}

function parseJsonBody(
	body: Buffer,
	contentType: string | string[] | undefined,
): unknown {
	if (!body || body.length === 0 || !looksLikeJson(contentType)) return null;
	try {
		return JSON.parse(body.toString("utf8")) as unknown;
	} catch {
		return null;
	}
}

function readRequestBody(
	req: IncomingMessage,
	maxBytes: number,
): Promise<Buffer> {
	return new Promise<Buffer>((resolve, reject) => {
		const chunks: Buffer[] = [];
		let total = 0;
		let settled = false;

		const settle = (fn: () => void): void => {
			if (settled) return;
			settled = true;
			fn();
		};

		req.on("data", (chunk: Buffer) => {
			if (settled) return;
			total += chunk.length;
			if (total > maxBytes) {
				settle(() =>
					reject(new HttpError(413, `请求体超过上限 ${maxBytes} 字节`)),
				);
				req.resume();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => settle(() => resolve(Buffer.concat(chunks))));
		req.on("error", (err) => settle(() => reject(err)));
	});
}

interface Credential {
	value: string;
	source: string;
}

function extractCredential(req: IncomingMessage, url: URL): Credential | null {
	const authorization = headerValue(req.headers, "authorization");
	if (typeof authorization === "string" && authorization.trim()) {
		const value = authorization.trim();
		const bearer = /^bearer\s+(.+)$/i.exec(value);
		if (bearer) {
			return { value: bearer[1].trim(), source: "authorization" };
		}
		// 兼容把 key 直接塞进 Authorization、不带 Bearer 前缀的工具
		if (!/\s/.test(value) || value.startsWith(TOOL_KEY_PREFIX)) {
			return { value, source: "authorization" };
		}
		return null;
	}

	for (const name of ["x-api-key", "api-key", "x-goog-api-key"]) {
		const value = headerValue(req.headers, name);
		if (typeof value === "string" && value.trim()) {
			return { value: value.trim(), source: name };
		}
	}

	const queryKey =
		url.searchParams.get("key") || url.searchParams.get("api_key");
	if (typeof queryKey === "string" && queryKey.trim()) {
		return { value: queryKey.trim(), source: "query" };
	}
	return null;
}

function buildUpstreamHeaders({
	config,
	req,
	method,
	body,
	session,
}: {
	config: ProxyConfig;
	req: IncomingMessage;
	method: string;
	body: Buffer;
	session: SessionResult;
}): OutgoingHttpHeaders {
	const headers: OutgoingHttpHeaders = {};
	const hintHeaders = new Set(config.session.hintHeaders);
	for (const [name, value] of Object.entries(req.headers)) {
		if (value === undefined) continue;
		if (DROP_REQUEST_HEADERS.has(name)) continue;
		// 会话提示头由代理消费，不把工具侧的会话标识透给上游
		if (hintHeaders.has(name)) continue;
		headers[name] = value;
	}

	headers.authorization = `Bearer ${config.upstream.apiKey}`;
	headers[SESSION_HEADER] = session.id;
	headers["user-agent"] = config.upstream.userAgent;
	headers["accept-encoding"] = "identity";
	if (method !== "GET" && method !== "HEAD") {
		headers["content-length"] = String(body.length);
	}
	return headers;
}

function buildUpstreamUrl(
	baseUrl: string,
	upstreamPath: string,
	incomingSearch: URLSearchParams,
): URL {
	const base = new URL(baseUrl);
	const basePath = base.pathname.replace(/\/+$/, "");
	const target = new URL(`${basePath}${upstreamPath}`, base.origin);

	const params = new URLSearchParams(incomingSearch);
	// 工具 key 可能出现在 Gemini 风格的 ?key= 里，绝不能透传给上游
	params.delete("key");
	params.delete("api_key");
	target.search = params.toString();
	return target;
}

function extractRequestModel(
	parsedBody: unknown,
	pathname: string,
): string | null {
	if (
		isRecord(parsedBody) &&
		typeof parsedBody.model === "string" &&
		parsedBody.model.trim() !== ""
	) {
		return parsedBody.model;
	}
	const match = /\/models\/([^/:]+)/.exec(pathname);
	if (match) {
		try {
			return decodeURIComponent(match[1]);
		} catch {
			return match[1];
		}
	}
	return null;
}

function isStreamingRequest(parsedBody: unknown, pathname: string): boolean {
	return (
		(isRecord(parsedBody) && parsedBody.stream === true) ||
		pathname.includes(":streamGenerateContent")
	);
}

function mergeResponseHeaders(
	upstreamHeaders: IncomingHttpHeaders,
	extraHeaders: Record<string, string>,
): OutgoingHttpHeaders {
	const headers: OutgoingHttpHeaders = {};
	for (const [name, value] of Object.entries(upstreamHeaders)) {
		if (value === undefined) continue;
		if (DROP_RESPONSE_HEADERS.has(name)) continue;
		headers[name] = value;
	}
	for (const [name, value] of Object.entries(extraHeaders)) {
		if (name === "vary" && headers.vary) {
			headers.vary = `${String(headers.vary)}, ${value}`;
		} else {
			headers[name] = value;
		}
	}
	return headers;
}

function describeError(err: unknown): string {
	if (err instanceof Error) {
		const code = (err as NodeJS.ErrnoException).code;
		return `${code ? `${code}: ` : ""}${err.message}`;
	}
	return String(err);
}

interface ForwardOutcome {
	status: number | null;
	usage: NormalizedUsage | null;
	aborted: boolean;
	completed: boolean;
}

interface ForwardArgs {
	res: ServerResponse;
	target: URL;
	method: string;
	headers: OutgoingHttpHeaders;
	body: Buffer;
	timeoutMs: number;
	family: ApiFamily;
	extraResponseHeaders: Record<string, string>;
	logger: ProxyLogger;
	observeUsage: boolean;
}

function forward({
	res,
	target,
	method,
	headers,
	body,
	timeoutMs,
	family,
	extraResponseHeaders,
	logger,
	observeUsage,
}: ForwardArgs): Promise<ForwardOutcome> {
	return new Promise<ForwardOutcome>((resolve) => {
		const outcome: ForwardOutcome = {
			status: null,
			usage: null,
			aborted: false,
			completed: false,
		};
		let settled = false;
		let gotResponse = false;
		let clientClosed = false;
		let timedOut = false;

		const finish = (): void => {
			if (settled) return;
			settled = true;
			if (clientClosed) outcome.aborted = true;
			resolve(outcome);
		};

		const fail = (status: number, message: string, code: string): void => {
			outcome.status = status;
			if (res.headersSent) {
				res.destroy();
				finish();
				return;
			}
			outcome.completed = true;
			const payload = Buffer.from(
				JSON.stringify(errorBody(family, status, message, { code })),
			);
			try {
				res.writeHead(status, {
					"content-type": "application/json; charset=utf-8",
					"content-length": String(payload.length),
					...extraResponseHeaders,
				});
				res.end(payload);
			} catch {
				res.destroy();
			}
			finish();
		};

		const onUpstreamResponse = (upstreamRes: IncomingMessage): void => {
			gotResponse = true;
			if (clientClosed || res.destroyed) {
				upstreamRes.resume();
				outcome.aborted = true;
				finish();
				return;
			}

			const status = upstreamRes.statusCode ?? 502;
			outcome.status = status;
			const responseHeaders = mergeResponseHeaders(
				upstreamRes.headers,
				extraResponseHeaders,
			);

			try {
				res.writeHead(status, responseHeaders);
			} catch (err) {
				logger.error(`[proxy] 写响应头失败：${describeError(err)}`);
				res.destroy();
				finish();
				return;
			}

			if (
				method === "HEAD" ||
				status === 204 ||
				status === 304 ||
				(status >= 100 && status < 200)
			) {
				upstreamRes.resume();
				res.end();
				outcome.completed = true;
				finish();
				return;
			}

			res.flushHeaders();
			const capture = observeUsage
				? createUsageCapture(
						headerValue(upstreamRes.headers, "content-type"),
						headerValue(upstreamRes.headers, "content-encoding"),
					)
				: null;
			const upload = capture
				? pipeline(upstreamRes, capture.stream, res)
				: pipeline(upstreamRes, res);
			upload.then(
				() => {
					outcome.usage = capture?.finish() ?? null;
					outcome.completed = true;
					finish();
				},
				(err: unknown) => {
					capture?.finish();
					const code =
						err instanceof Error
							? (err as NodeJS.ErrnoException).code
							: undefined;
					if (!clientClosed && code !== "ERR_STREAM_PREMATURE_CLOSE") {
						logger.error(`[proxy] 流式转发中断：${describeError(err)}`);
					}
					finish();
				},
			);
		};

		const upstreamReq =
			target.protocol === "https:"
				? https.request(target, { method, headers }, onUpstreamResponse)
				: http.request(target, { method, headers }, onUpstreamResponse);

		upstreamReq.on("error", (err) => {
			if (clientClosed) {
				finish();
				return;
			}
			if (gotResponse) {
				res.destroy();
				finish();
				return;
			}
			if (timedOut) {
				fail(504, `上游 ${timeoutMs}ms 无响应，已超时`, "upstream_timeout");
				return;
			}
			fail(
				502,
				`无法连接 OpenCode 上游：${describeError(err)}`,
				"upstream_error",
			);
		});

		if (timeoutMs > 0) {
			upstreamReq.setTimeout(timeoutMs, () => {
				timedOut = true;
				upstreamReq.destroy(new Error("upstream timeout"));
			});
		}

		res.on("close", () => {
			if (res.writableFinished) return;
			clientClosed = true;
			upstreamReq.destroy();
		});

		const sendBody = method !== "GET" && method !== "HEAD" && body.length > 0;
		upstreamReq.end(sendBody ? body : undefined);
	});
}

interface SendErrorOptions {
	code?: string;
	type?: string;
	headers?: Record<string, string>;
}

export function createRequestHandler(
	config: ProxyConfig,
	options: ProxyHandlerOptions = {},
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
	const toolIndex = options.toolIndex ?? createToolIndex(config);
	const logger = options.logger ?? defaultLogger;
	const statsRecorder =
		options.statsRecorder !== undefined
			? options.statsRecorder
			: config.stats.enabled
				? new StatsRecorder(config.stats.file, logger)
				: null;
	const configuredPublicUrl = options.publicUrl;
	const getPublicUrl: () => string =
		typeof configuredPublicUrl === "function"
			? configuredPublicUrl
			: () =>
					typeof configuredPublicUrl === "string"
						? configuredPublicUrl
						: defaultPublicUrl(config);

	return async function handler(
		req: IncomingMessage,
		res: ServerResponse,
	): Promise<void> {
		const started = performance.now();
		let url: URL;
		try {
			url = new URL(req.url ?? "/", "http://proxy.local");
		} catch {
			url = new URL("http://proxy.local/");
		}
		const method = req.method ?? "GET";

		const origin = req.headers.origin;
		const cors = corsHeaders(config, origin);
		const family = detectFamily(url.pathname);
		const state: {
			tool: string | null;
			session: string | null;
			upstream: string | null;
		} = {
			tool: null,
			session: null,
			upstream: null,
		};

		const sendJson = (
			status: number,
			payload: unknown,
			extraHeaders: Record<string, string> = {},
			includeCors = true,
		): void => {
			const payloadBuffer = Buffer.from(JSON.stringify(payload));
			res.writeHead(status, {
				"content-type": "application/json; charset=utf-8",
				"content-length": String(payloadBuffer.length),
				...(includeCors ? cors : {}),
				...extraHeaders,
			});
			res.end(payloadBuffer);
		};

		const sendError = (
			status: number,
			message: string,
			opts: SendErrorOptions = {},
		): void => {
			sendJson(
				status,
				errorBody(family, status, message, {
					code: opts.code,
					type: opts.type,
				}),
				opts.headers,
			);
		};

		const logLine = (suffix = ""): void => {
			const ms = Math.max(0, Math.round(performance.now() - started));
			logger.request(
				`${new Date().toISOString()} ${res.statusCode} ${ms}ms ${method} ${url.pathname}` +
					` tool=${state.tool ?? "-"} session=${state.session ?? "-"}` +
					(state.upstream ? ` upstream=${state.upstream}` : "") +
					suffix,
			);
		};
		res.on("finish", () => logLine());
		res.on("close", () => {
			if (!res.writableFinished) logLine(" aborted");
		});

		try {
			if (method === "OPTIONS") {
				res.writeHead(204, { ...cors, ...preflightHeaders(req) });
				res.end();
				return;
			}

			const route = routeRequest(method, url.pathname);

			if (route.kind === "health") {
				sendJson(200, {
					status: "ok",
					name: PACKAGE_NAME,
					version: VERSION,
					uptimeSeconds: Math.round(process.uptime()),
					upstream: {
						baseUrl: config.upstream.baseUrl,
						keyConfigured: Boolean(config.upstream.apiKey),
					},
					tools: { total: config.tools.length, enabled: toolIndex.size },
				});
				return;
			}

			if (route.kind === "info") {
				const isLocal = isLoopback(req.socket.remoteAddress);
				const publicUrl = getPublicUrl();
				sendJson(200, {
					name: PACKAGE_NAME,
					version: VERSION,
					baseUrls: {
						openai: `${publicUrl}/v1`,
						anthropic: publicUrl,
						gemini: publicUrl,
					},
					endpoints: PROXY_ENDPOINTS,
					stats: {
						enabled: config.stats.enabled,
						endpoint: `${publicUrl}/stats`,
					},
					session: {
						header: SESSION_HEADER,
						hintHeaders: config.session.hintHeaders,
						bodyKeys: config.session.bodyKeys,
						fallback: "每个工具 key 一个稳定 session",
					},
					tools: isLocal
						? config.tools.map((tool) => ({
								name: tool.name,
								enabled: tool.enabled,
								key: maskKey(tool.key),
							}))
						: { total: config.tools.length, enabled: toolIndex.size },
				});
				return;
			}

			if (route.kind === "stats") {
				if (!isLoopback(req.socket.remoteAddress)) {
					sendError(403, "用量统计只允许从本机访问", { code: "forbidden" });
					return;
				}
				const daysValue = url.searchParams.get("days");
				let days: number | undefined;
				if (daysValue !== null && daysValue !== "") {
					const parsedDays = Number(daysValue);
					if (
						!Number.isInteger(parsedDays) ||
						parsedDays < 1 ||
						parsedDays > 36_500
					) {
						sendError(400, "days 参数必须是 1 到 36500 之间的整数", {
							code: "invalid_days",
						});
						return;
					}
					days = parsedDays;
				}
				const toolFilter = url.searchParams.get("tool") || undefined;
				if (statsRecorder) await statsRecorder.flush();
				const records = await readUsageRecords(config.stats.file);
				const summary = summarizeUsage(records, { days, tool: toolFilter });
				sendJson(
					200,
					{ enabled: config.stats.enabled, ...summary },
					{ "cache-control": "no-store" },
					false,
				);
				return;
			}

			if (route.kind === "not-found") {
				sendError(
					404,
					`未知路径：${url.pathname}。访问 GET / 查看支持的路径。`,
					{
						code: "unknown_path",
					},
				);
				return;
			}

			if (route.kind === "method-not-allowed") {
				sendError(405, `${url.pathname} 不支持 ${method}`, {
					code: "method_not_allowed",
					headers: { allow: route.allow.join(", ") },
				});
				return;
			}

			const credential = extractCredential(req, url);
			if (!credential) {
				sendError(
					401,
					"缺少工具 key：请用 Authorization: Bearer <工具 key> 或 x-api-key: <工具 key>",
					{
						code: "missing_api_key",
						headers: { "www-authenticate": "Bearer" },
					},
				);
				return;
			}

			const tool = toolIndex.get(hashToolKey(credential.value));
			if (!tool) {
				sendError(401, "工具 key 无效", {
					code: "invalid_api_key",
					headers: { "www-authenticate": "Bearer" },
				});
				return;
			}
			state.tool = tool.name;
			const trackUsage = method === "POST" && statsRecorder !== null;

			const declaredLength = Number(req.headers["content-length"]);
			if (
				Number.isFinite(declaredLength) &&
				declaredLength > config.limits.maxBodyBytes
			) {
				req.resume();
				sendError(413, `请求体超过上限 ${config.limits.maxBodyBytes} 字节`, {
					code: "request_too_large",
				});
				return;
			}

			let body: Buffer = EMPTY_BODY;
			try {
				body = await readRequestBody(req, config.limits.maxBodyBytes);
			} catch (err) {
				if (err instanceof HttpError) {
					sendError(err.status, err.message, { code: "request_too_large" });
					return;
				}
				throw err;
			}

			if (!config.upstream.apiKey) {
				sendError(
					503,
					"上游 OpenCode API key 未配置：设置 OPENCODE_API_KEY 或 config.upstream.apiKey",
					{
						code: "upstream_not_configured",
					},
				);
				return;
			}

			let parsedBody = parseJsonBody(body, req.headers["content-type"]);
			let upstreamBody = body;
			if (
				trackUsage &&
				config.stats.injectStreamUsage &&
				route.family === "openai" &&
				route.upstreamPath.endsWith("/chat/completions")
			) {
				const patched = ensureChatStreamUsage(parsedBody);
				if (patched !== parsedBody) {
					parsedBody = patched;
					const serialized = JSON.stringify(parsedBody);
					if (serialized !== undefined) {
						upstreamBody = Buffer.from(serialized, "utf8");
					}
				}
			}
			const session = deriveSession({
				toolName: tool.name,
				headers: req.headers,
				body: parsedBody,
				hintHeaders: config.session.hintHeaders,
				bodyKeys: config.session.bodyKeys,
			});
			state.session = session.source;

			const upstreamHeaders = buildUpstreamHeaders({
				config,
				req,
				method,
				body: upstreamBody,
				session,
			});
			const target = buildUpstreamUrl(
				config.upstream.baseUrl,
				route.upstreamPath,
				url.searchParams,
			);
			state.upstream = target.pathname;

			const outcome = await forward({
				res,
				target,
				method,
				headers: upstreamHeaders,
				body: upstreamBody,
				timeoutMs: config.upstream.timeoutMs,
				family: route.family,
				extraResponseHeaders: {
					...cors,
					[SESSION_HEADER]: session.id,
					[SESSION_SOURCE_HEADER]: session.source,
				},
				logger,
				observeUsage: trackUsage,
			});
			if (trackUsage && statsRecorder) {
				const completedAt = new Date();
				await statsRecorder.record({
					ts: completedAt.toISOString(),
					day: localDay(completedAt),
					tool: tool.name,
					keyMask: maskKey(tool.key),
					model: extractRequestModel(parsedBody, url.pathname),
					api: route.family,
					stream: isStreamingRequest(parsedBody, url.pathname),
					status: outcome.status,
					ok:
						outcome.completed &&
						!outcome.aborted &&
						outcome.status !== null &&
						outcome.status < 400,
					aborted: outcome.aborted,
					durationMs: Math.round(performance.now() - started),
					usage: outcome.usage,
				});
			}
		} catch (err) {
			if (err instanceof HttpError) {
				if (!res.headersSent) {
					sendError(err.status, err.message, { code: err.code ?? undefined });
				} else {
					res.destroy();
				}
				return;
			}
			const error = err instanceof Error ? err : new Error(String(err));
			logger.error(
				`[proxy] ${method} ${url.pathname} 处理失败：${error.stack ?? error.message}`,
			);
			if (!res.headersSent) {
				sendError(500, "代理内部错误");
			} else {
				res.destroy();
			}
		}
	};
}

export async function startProxy(
	config: ProxyConfig,
	options: ProxyHandlerOptions = {},
): Promise<ProxyHandle> {
	let boundUrl: string | null = null;
	const fallbackPublicUrl = options.publicUrl;
	const logger = options.logger ?? defaultLogger;
	const statsRecorder =
		options.statsRecorder !== undefined
			? options.statsRecorder
			: config.stats.enabled
				? new StatsRecorder(config.stats.file, logger)
				: null;
	const handler = createRequestHandler(config, {
		...options,
		logger,
		statsRecorder,
		publicUrl: (): string => {
			if (boundUrl) return boundUrl;
			if (typeof fallbackPublicUrl === "function") return fallbackPublicUrl();
			if (typeof fallbackPublicUrl === "string") return fallbackPublicUrl;
			return defaultPublicUrl(config);
		},
	});
	const server = http.createServer(handler);
	server.requestTimeout = 0;
	server.headersTimeout = 60_000;
	server.keepAliveTimeout = 5_000;

	const sockets = new Set<Socket>();
	server.on("connection", (socket) => {
		sockets.add(socket);
		socket.setNoDelay(true);
		socket.on("close", () => sockets.delete(socket));
	});

	await new Promise<void>((resolve, reject) => {
		const onError = (err: Error): void => {
			server.off("listening", onListening);
			reject(err);
		};
		const onListening = (): void => {
			server.off("error", onError);
			resolve();
		};
		server.once("error", onError);
		server.once("listening", onListening);
		server.listen(config.listen.port, config.listen.host);
	});

	const address = server.address();
	const port =
		address && typeof address === "object" ? address.port : config.listen.port;
	const host = config.listen.host;
	const url = `http://${displayHost(host)}:${port}`;
	boundUrl = url;

	return {
		server,
		port,
		host,
		url,
		async close(): Promise<void> {
			for (const socket of sockets) socket.destroy();
			await new Promise<void>((resolve) => {
				server.close(() => resolve());
			});
			await statsRecorder?.flush();
		},
	};
}
