import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http, {
	type IncomingHttpHeaders,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";

import {
	maskKey,
	normalizeConfig,
	type ProxyConfig,
	VERSION,
} from "../src/config.ts";
import { type ProxyHandle, startProxy } from "../src/server.ts";
import { deriveSession } from "../src/session.ts";
import { readUsageRecords } from "../src/stats.ts";

const TOOL_KEY = "sk-ocproxy-0123456789abcdef0123456789abcdef01234567";
const UPSTREAM_KEY = "upstream-secret-0001";

interface UpstreamRecord {
	method: string;
	url: string;
	headers: IncomingHttpHeaders;
	body: Buffer;
}

type UpstreamHandler = (
	req: IncomingMessage,
	res: ServerResponse,
	record: UpstreamRecord,
) => void | Promise<void>;

interface Upstream {
	requests: UpstreamRecord[];
	url: string;
	close(): Promise<void>;
}

interface ProxyContext {
	upstream: Upstream;
	config: ProxyConfig;
	proxy: ProxyHandle;
}

interface InferenceContext {
	proxy: { url: string };
	config?: ProxyConfig;
}

interface TestJson {
	status?: string;
	version?: string;
	name?: string;
	upstream?: { keyConfigured?: boolean; baseUrl?: string };
	tools?:
		| Array<{ name?: string; key?: string; enabled?: boolean }>
		| { total?: number; enabled?: number };
	baseUrls?: { openai?: string; anthropic?: string; gemini?: string };
	session?: { header?: string };
	error?: { code?: string; message?: string; type?: string };
	[key: string]: unknown;
}

function makeConfig(
	upstreamUrl: string,
	overrides: Record<string, unknown> = {},
): ProxyConfig {
	return normalizeConfig({
		listen: { host: "127.0.0.1", port: 0 },
		upstream: { baseUrl: upstreamUrl, apiKey: UPSTREAM_KEY, timeoutMs: 5000 },
		limits: { maxBodyBytes: 1024 * 1024 },
		stats: { enabled: false },
		tools: [{ name: "web-tool", key: TOOL_KEY }],
		...overrides,
	});
}

async function createUpstream(handler: UpstreamHandler): Promise<Upstream> {
	const requests: UpstreamRecord[] = [];
	const server = http.createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			const record: UpstreamRecord = {
				method: req.method ?? "",
				url: req.url ?? "",
				headers: req.headers,
				body: Buffer.concat(chunks),
			};
			requests.push(record);
			Promise.resolve(handler(req, res, record)).catch((err: unknown) => {
				res.statusCode = 500;
				res.end(String(err));
			});
		});
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") {
		throw new Error("upstream 未取得端口");
	}
	const { port } = address;
	return {
		requests,
		url: `http://127.0.0.1:${port}`,
		async close(): Promise<void> {
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}

function jsonHandler(req: IncomingMessage, res: ServerResponse): void {
	res.writeHead(200, { "content-type": "application/json" });
	res.end(JSON.stringify({ ok: true, path: req.url }));
}

function lastRequest(upstream: Upstream): UpstreamRecord {
	const request = upstream.requests.at(-1);
	assert.ok(request, "应至少收到一个上游请求");
	return request;
}

async function setup(
	t: TestContext,
	{
		handler = jsonHandler,
		configOverrides = {},
	}: {
		handler?: UpstreamHandler;
		configOverrides?: Record<string, unknown>;
	} = {},
): Promise<ProxyContext> {
	const upstream = await createUpstream(handler);
	const config = makeConfig(upstream.url, configOverrides);
	const proxy = await startProxy(config, {
		logger: { request() {}, error() {} },
	});
	t.after(async () => {
		await proxy.close();
		await upstream.close();
	});
	return { upstream, config, proxy };
}

function inference(
	ctx: InferenceContext,
	path: string,
	{
		key = TOOL_KEY,
		headers = {},
		body,
		method = "POST",
	}: {
		key?: string | null;
		headers?: Record<string, string>;
		body?: string | Record<string, unknown>;
		method?: string;
	} = {},
): Promise<Response> {
	const requestHeaders: Record<string, string> = { ...headers };
	let payload: string | undefined;
	if (method !== "GET" && method !== "HEAD") {
		requestHeaders["content-type"] =
			requestHeaders["content-type"] || "application/json";
		payload =
			typeof body === "string"
				? body
				: JSON.stringify(
						body ?? {
							model: "glm-5.3",
							messages: [{ role: "user", content: "hi" }],
						},
					);
	}
	if (key !== null) {
		requestHeaders.authorization = `Bearer ${key}`;
	}
	return fetch(`${ctx.proxy.url}${path}`, {
		method,
		headers: requestHeaders,
		body: payload,
	});
}

// @types/node 24 把 Response.json() 的返回类型标成 unknown，测试里统一按结构断言
async function responseJson(response: Response): Promise<TestJson> {
	return (await response.json()) as TestJson;
}

test("GET /healthz 无需鉴权", async (t: TestContext) => {
	const ctx = await setup(t);
	const response = await fetch(`${ctx.proxy.url}/healthz`);
	assert.equal(response.status, 200);
	const body = await responseJson(response);
	assert.equal(body.status, "ok");
	assert.equal(body.version, VERSION);
	assert.equal(body.upstream?.keyConfigured, true);
	assert.deepEqual(body.tools, { total: 1, enabled: 1 });
});

test("GET / 返回接入信息（本机回环包含脱敏 key）", async (t: TestContext) => {
	const ctx = await setup(t);
	const response = await fetch(`${ctx.proxy.url}/`);
	assert.equal(response.status, 200);
	const body = await responseJson(response);
	assert.equal(body.baseUrls?.openai, `${ctx.proxy.url}/v1`);
	assert.equal(body.session?.header, "x-opencode-session");
	const tools = body.tools;
	if (!Array.isArray(tools)) throw new Error("tools 应为数组");
	assert.equal(tools[0]?.name, "web-tool");
	assert.match(tools[0]?.key ?? "", /^sk-ocproxy-/);
	assert.ok(!(tools[0]?.key ?? "").includes(TOOL_KEY.slice(12, -4)));
});

test("缺少工具 key 返回 401 且不访问上游", async (t: TestContext) => {
	const ctx = await setup(t);
	const response = await inference(ctx, "/v1/chat/completions", { key: null });
	assert.equal(response.status, 401);
	assert.equal(response.headers.get("www-authenticate"), "Bearer");
	assert.equal(response.headers.get("access-control-allow-origin"), "*");
	const body = await responseJson(response);
	assert.equal(body.error?.code, "missing_api_key");
	assert.match(body.error?.message ?? "", /工具 key/);
	assert.equal(ctx.upstream.requests.length, 0);
});

test("错误工具 key 返回 401 且不访问上游", async (t: TestContext) => {
	const ctx = await setup(t);
	const response = await inference(ctx, "/v1/chat/completions", {
		key: "sk-wrong-key",
	});
	assert.equal(response.status, 401);
	const body = await responseJson(response);
	assert.equal(body.error?.code, "invalid_api_key");
	assert.equal(ctx.upstream.requests.length, 0);
});

test("合法工具 key 换上上游 key，并注入工具级 session", async (t: TestContext) => {
	const ctx = await setup(t);
	const response = await inference(ctx, "/v1/chat/completions");
	assert.equal(response.status, 200);

	const record = lastRequest(ctx.upstream);
	assert.equal(record.method, "POST");
	assert.equal(record.url, "/openai/v1/chat/completions");
	assert.equal(record.headers.authorization, `Bearer ${UPSTREAM_KEY}`);
	assert.equal(record.headers["x-api-key"], undefined);

	const expected = deriveSession({
		toolName: "web-tool",
		headers: {},
		body: null,
		hintHeaders: ctx.config.session.hintHeaders,
		bodyKeys: ctx.config.session.bodyKeys,
	});
	assert.equal(record.headers["x-opencode-session"], expected.id);
	assert.match(
		String(record.headers["x-opencode-session"]),
		/^ses_[0-9a-f]{32}$/,
	);
	assert.equal(response.headers.get("x-opencode-session"), expected.id);
	assert.equal(response.headers.get("x-opencode-proxy-session-source"), "tool");

	const forwarded = JSON.parse(record.body.toString("utf8"));
	assert.equal(forwarded.model, "glm-5.3");

	const body = await responseJson(response);
	assert.deepEqual(body, { ok: true, path: "/openai/v1/chat/completions" });
});

test("客户端自带 x-opencode-session 时原样透传", async (t: TestContext) => {
	const ctx = await setup(t);
	const sessionId = "ses_00ff11ee22dd33cc44bb55aa66ff77ee";
	const response = await inference(ctx, "/v1/chat/completions", {
		headers: { "x-opencode-session": sessionId },
	});
	assert.equal(response.status, 200);
	assert.equal(
		lastRequest(ctx.upstream).headers["x-opencode-session"],
		sessionId,
	);
	assert.equal(response.headers.get("x-opencode-session"), sessionId);
	assert.equal(
		response.headers.get("x-opencode-proxy-session-source"),
		"client",
	);
});

test("x-api-key 鉴权同样可用，且不会把工具 key 转发给上游", async (t: TestContext) => {
	const ctx = await setup(t);
	const response = await inference(ctx, "/v1/chat/completions", {
		key: null,
		headers: { "x-api-key": TOOL_KEY },
	});
	assert.equal(response.status, 200);
	const record = lastRequest(ctx.upstream);
	assert.equal(record.headers["x-api-key"], undefined);
	assert.equal(record.headers.authorization, `Bearer ${UPSTREAM_KEY}`);
});

test("会话提示头参与 session 派生，并回显来源", async (t: TestContext) => {
	const ctx = await setup(t);
	const response = await inference(ctx, "/v1/chat/completions", {
		headers: { "x-conversation-id": "conv-42" },
	});
	assert.equal(response.status, 200);
	const expected = deriveSession({
		toolName: "web-tool",
		headers: { "x-conversation-id": "conv-42" },
		hintHeaders: ctx.config.session.hintHeaders,
		bodyKeys: ctx.config.session.bodyKeys,
	});
	assert.equal(
		lastRequest(ctx.upstream).headers["x-opencode-session"],
		expected.id,
	);
	assert.equal(
		lastRequest(ctx.upstream).headers["x-conversation-id"],
		undefined,
	);
	assert.equal(
		response.headers.get("x-opencode-proxy-session-source"),
		"header:x-conversation-id",
	);
});

test("请求体里的 user 字段作为最后的会话提示", async (t: TestContext) => {
	const ctx = await setup(t);
	const response = await inference(ctx, "/v1/chat/completions", {
		body: { model: "glm-5.3", messages: [], metadata: { user_id: "u-7" } },
	});
	assert.equal(response.status, 200);
	assert.equal(
		response.headers.get("x-opencode-proxy-session-source"),
		"body:metadata.user_id",
	);
});

test("GET /v1/models 支持 ?key= 鉴权并剥离工具 key", async (t: TestContext) => {
	const ctx = await setup(t);
	const response = await fetch(
		`${ctx.proxy.url}/v1/models?key=${encodeURIComponent(TOOL_KEY)}&foo=bar`,
	);
	assert.equal(response.status, 200);
	const record = lastRequest(ctx.upstream);
	assert.equal(record.method, "GET");
	assert.equal(record.url, "/v1/models?foo=bar");
	assert.equal(record.headers.authorization, `Bearer ${UPSTREAM_KEY}`);
});

test("Anthropic 路径映射与 401 错误结构", async (t: TestContext) => {
	const ctx = await setup(t);
	const unauthorized = await inference(ctx, "/v1/messages", {
		key: null,
		body: { max_tokens: 16, messages: [{ role: "user", content: "hi" }] },
	});
	assert.equal(unauthorized.status, 401);
	const errorBody = await responseJson(unauthorized);
	assert.equal(errorBody.type, "error");
	assert.equal(errorBody.error?.type, "authentication_error");

	const ok = await inference(ctx, "/v1/messages", {
		body: { max_tokens: 16, messages: [{ role: "user", content: "hi" }] },
	});
	assert.equal(ok.status, 200);
	assert.equal(lastRequest(ctx.upstream).url, "/anthropic/v1/messages");
});

test("Gemini 路径、查询参数与 key 剥离", async (t: TestContext) => {
	const ctx = await setup(t);
	const response = await fetch(
		`${ctx.proxy.url}/v1beta/models/gemini-4-argon:generateContent?alt=sse&key=${encodeURIComponent(TOOL_KEY)}`,
		{
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ contents: [] }),
		},
	);
	assert.equal(response.status, 200);
	const record = lastRequest(ctx.upstream);
	assert.equal(
		record.url,
		"/google/v1beta/models/gemini-4-argon:generateContent?alt=sse",
	);
	assert.equal(record.headers["x-goog-api-key"], undefined);
});

test("SSE 流式响应逐块透传", async (t: TestContext) => {
	let release: () => void = () => {};
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const ctx = await setup(t, {
		handler: async (_req, res) => {
			res.writeHead(200, {
				"content-type": "text/event-stream",
				"cache-control": "no-cache",
			});
			res.write('data: {"n":1}\n\n');
			await gate;
			res.end("data: [DONE]\n\n");
		},
	});

	const response = await inference(ctx, "/v1/chat/completions");
	assert.equal(response.status, 200);
	assert.match(
		response.headers.get("content-type") ?? "",
		/text\/event-stream/,
	);

	const responseBody = response.body;
	assert.ok(responseBody);
	const reader = responseBody.getReader();
	try {
		const first = await reader.read();
		assert.equal(
			Buffer.from(first.value ?? new Uint8Array()).toString("utf8"),
			'data: {"n":1}\n\n',
		);
		release();
		let rest = "";
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			rest += Buffer.from(value).toString("utf8");
		}
		assert.match(rest, /\[DONE\]/);
	} finally {
		release();
	}
});

test("上游状态码、响应体与限流头原样返回", async (t: TestContext) => {
	const ctx = await setup(t, {
		handler: (_req, res) => {
			res.writeHead(429, {
				"content-type": "application/json",
				"retry-after": "2",
				"x-ratelimit-remaining-requests": "0",
			});
			res.end(
				JSON.stringify({
					error: { message: "slow down", type: "rate_limit_error" },
				}),
			);
		},
	});
	const response = await inference(ctx, "/v1/chat/completions");
	assert.equal(response.status, 429);
	assert.equal(response.headers.get("retry-after"), "2");
	assert.equal(response.headers.get("x-ratelimit-remaining-requests"), "0");
	assert.deepEqual(await responseJson(response), {
		error: { message: "slow down", type: "rate_limit_error" },
	});
});

test("上游压缩响应原样透传，不破坏 content-encoding", async (t: TestContext) => {
	const compressed = gzipSync(Buffer.from(JSON.stringify({ ok: true })));
	const ctx = await setup(t, {
		handler: (_req, res) => {
			res.writeHead(200, {
				"content-type": "application/json",
				"content-encoding": "gzip",
			});
			res.end(compressed);
		},
	});

	const result = await new Promise<{
		headers: IncomingHttpHeaders;
		body: Buffer;
	}>((resolve, reject) => {
		const outgoing = http.request(
			`${ctx.proxy.url}/v1/chat/completions`,
			{
				method: "POST",
				headers: {
					authorization: `Bearer ${TOOL_KEY}`,
					"content-type": "application/json",
				},
			},
			(incoming) => {
				const chunks: Buffer[] = [];
				incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
				incoming.on("end", () =>
					resolve({ headers: incoming.headers, body: Buffer.concat(chunks) }),
				);
			},
		);
		outgoing.on("error", reject);
		outgoing.end(JSON.stringify({ model: "glm-5.3", messages: [] }));
	});

	assert.equal(result.headers["content-encoding"], "gzip");
	assert.deepEqual(
		gunzipSync(result.body),
		Buffer.from(JSON.stringify({ ok: true })),
	);
});

test("OPTIONS 预检放行 Authorization 头与 POST", async (t: TestContext) => {
	const ctx = await setup(t);
	const response = await fetch(`${ctx.proxy.url}/v1/chat/completions`, {
		method: "OPTIONS",
		headers: {
			origin: "https://tool.example",
			"access-control-request-method": "POST",
			"access-control-request-headers": "authorization, content-type",
		},
	});
	assert.equal(response.status, 204);
	assert.equal(response.headers.get("access-control-allow-origin"), "*");
	assert.equal(
		response.headers.get("access-control-allow-headers"),
		"authorization, content-type",
	);
	assert.match(
		response.headers.get("access-control-allow-methods") ?? "",
		/POST/,
	);
	assert.equal(response.headers.get("access-control-max-age"), "86400");
});

test("未知路径与不支持的方法给出代理错误", async (t: TestContext) => {
	const ctx = await setup(t);
	const notFound = await fetch(`${ctx.proxy.url}/nope`);
	assert.equal(notFound.status, 404);
	assert.equal((await responseJson(notFound)).error?.code, "unknown_path");

	const getChat = await fetch(`${ctx.proxy.url}/v1/chat/completions`, {
		headers: { authorization: `Bearer ${TOOL_KEY}` },
	});
	assert.equal(getChat.status, 405);
	assert.equal(getChat.headers.get("allow"), "POST");
});

test("请求体超过 limits.maxBodyBytes 返回 413", async (t: TestContext) => {
	const ctx = await setup(t, {
		configOverrides: { limits: { maxBodyBytes: 1024 } },
	});
	const response = await inference(ctx, "/v1/chat/completions", {
		body: "x".repeat(2048),
	});
	assert.equal(response.status, 413);
	const body = await responseJson(response);
	assert.equal(body.error?.code, "request_too_large");
	assert.equal(ctx.upstream.requests.length, 0);
});

test("上游 key 未配置时返回 503，且不访问上游", async (t: TestContext) => {
	const upstream = await createUpstream(jsonHandler);
	const config = makeConfig(upstream.url, {
		upstream: { baseUrl: upstream.url, apiKey: "", timeoutMs: 5000 },
	});
	const proxy = await startProxy(config, {
		logger: { request() {}, error() {} },
	});
	t.after(async () => {
		await proxy.close();
		await upstream.close();
	});

	const response = await inference({ proxy, config }, "/v1/chat/completions");
	assert.equal(response.status, 503);
	const body = await responseJson(response);
	assert.equal(body.error?.code, "upstream_not_configured");
	assert.equal(body.error?.type, "api_error");
	assert.equal(upstream.requests.length, 0);
});

test("upstream.baseUrl 带路径前缀时正确拼接", async (t: TestContext) => {
	const upstream = await createUpstream(jsonHandler);
	const config = makeConfig(`${upstream.url}/inference/go`);
	const proxy = await startProxy(config, {
		logger: { request() {}, error() {} },
	});
	t.after(async () => {
		await proxy.close();
		await upstream.close();
	});

	const response = await inference({ proxy, config }, "/v1/chat/completions");
	assert.equal(response.status, 200);
	assert.equal(
		lastRequest(upstream).url,
		"/inference/go/openai/v1/chat/completions",
	);
});

interface StatsSummaryJson {
	enabled?: boolean;
	generatedAt?: string;
	days?: number | null;
	tool?: string | null;
	totals: Record<string, number | null>;
	byKey: Array<Record<string, unknown>>;
	byModel: Array<Record<string, unknown>>;
	byDay: Array<Record<string, unknown>>;
}

async function tempStatsDir(t: TestContext): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "ocproxy-stats-http-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

async function waitForStats(
	ctx: InferenceContext,
	predicate: (body: StatsSummaryJson) => boolean,
	query = "",
): Promise<StatsSummaryJson> {
	for (let attempt = 0; attempt < 100; attempt += 1) {
		const response = await fetch(`${ctx.proxy.url}/stats${query}`);
		const body = (await response.json()) as StatsSummaryJson;
		if (response.ok && predicate(body)) return body;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error("等待 /stats 超时");
}

test("非流式响应记录 usage，并按工具 key 汇总到 /stats", async (t: TestContext) => {
	const dir = await tempStatsDir(t);
	const usageFile = join(dir, "usage.jsonl");
	const ctx = await setup(t, {
		configOverrides: { stats: { enabled: true, file: usageFile } },
		handler: (_req, res) => {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					id: "chatcmpl-test",
					choices: [{ message: { role: "assistant", content: "hi" } }],
					usage: {
						prompt_tokens: 2000,
						completion_tokens: 40,
						cost: 0.001,
						opencode: {
							billing_source: "go",
							list_cost: 0.01,
							allowance: 0.02,
							tokens: {
								input: 120,
								output: 30,
								reasoning: 5,
								cache_read: 800,
								cache_write_5m: 2,
								cache_write_1h: 3,
							},
						},
					},
				}),
			);
		},
	});

	const response = await inference(ctx, "/v1/chat/completions", {
		body: { model: "glm-5.3", messages: [{ role: "user", content: "hi" }] },
	});
	assert.equal(response.status, 200);
	await response.text();

	const stats = await waitForStats(ctx, (body) => body.totals.requests === 1);
	assert.equal(stats.enabled, true);
	assert.equal(stats.totals.ok, 1);
	assert.equal(stats.totals.failed, 0);
	assert.equal(stats.totals.aborted, 0);
	assert.equal(stats.totals.usageRequests, 1);
	assert.equal(stats.totals.cacheHitRequests, 1);
	assert.equal(stats.totals.uncachedInput, 120);
	assert.equal(stats.totals.cacheRead, 800);
	assert.equal(stats.totals.cacheWrite, 5);
	assert.equal(stats.totals.cacheWrite5m, 2);
	assert.equal(stats.totals.cacheWrite1h, 3);
	assert.equal(stats.totals.output, 30);
	assert.equal(stats.totals.reasoning, 5);
	assert.equal(stats.totals.total, 955);
	assert.equal(stats.totals.cost, 0.001);
	assert.equal(stats.totals.listCost, 0.01);
	assert.equal(stats.totals.allowance, 0.02);
	const rate = stats.totals.cacheHitRate;
	assert.ok(typeof rate === "number" && Math.abs(rate - 800 / 925) < 1e-9);
	assert.equal(stats.byKey.length, 1);
	assert.equal(stats.byKey[0].tool, "web-tool");
	assert.equal(stats.byKey[0].keyMask, maskKey(TOOL_KEY));
	assert.equal(stats.byKey[0].requests, 1);
	assert.equal(stats.byKey[0].total, 955);
	assert.equal(stats.byModel[0].key, "glm-5.3");
	assert.equal(stats.byDay.length, 1);

	const statsResponse = await fetch(`${ctx.proxy.url}/stats`);
	assert.equal(statsResponse.headers.get("access-control-allow-origin"), null);

	const records = await readUsageRecords(usageFile);
	assert.equal(records.length, 1);
	const record = records[0];
	assert.equal(record.tool, "web-tool");
	assert.equal(record.keyMask, maskKey(TOOL_KEY));
	assert.equal(record.model, "glm-5.3");
	assert.equal(record.api, "openai");
	assert.equal(record.stream, false);
	assert.equal(record.status, 200);
	assert.equal(record.ok, true);
	assert.equal(record.aborted, false);
	assert.equal(record.usage?.uncachedInput, 120);
	assert.equal(record.usage?.cacheRead, 800);
	assert.equal(record.usage?.total, 955);
	const rawUsage = await readFile(usageFile, "utf8");
	assert.ok(!rawUsage.includes(TOOL_KEY));

	const filtered = await waitForStats(
		ctx,
		(body) => body.totals.requests === 1,
		"?tool=web-tool",
	);
	assert.equal(filtered.tool, "web-tool");
	const none = await waitForStats(
		ctx,
		(body) => body.totals.requests === 0,
		"?tool=missing",
	);
	assert.deepEqual(none.byKey, []);
	const invalid = await fetch(`${ctx.proxy.url}/stats?days=0`);
	assert.equal(invalid.status, 400);
	const invalidBody = await responseJson(invalid);
	assert.equal(invalidBody.error?.code, "invalid_days");
});

test("流式 Chat Completions 自动补 include_usage 并采集 SSE usage", async (t: TestContext) => {
	const dir = await tempStatsDir(t);
	const usageFile = join(dir, "usage.jsonl");
	const ctx = await setup(t, {
		configOverrides: { stats: { enabled: true, file: usageFile } },
		handler: (_req, res) => {
			res.writeHead(200, {
				"content-type": "text/event-stream",
				"cache-control": "no-cache",
			});
			res.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n');
			res.write(
				`data: ${JSON.stringify({
					choices: [],
					usage: {
						prompt_tokens: 1500,
						completion_tokens: 100,
						total_tokens: 1600,
						opencode: {
							tokens: {
								input: 300,
								output: 100,
								reasoning: 0,
								cache_read: 1200,
								cache_write_5m: 0,
								cache_write_1h: 0,
							},
						},
					},
				})}\n\n`,
			);
			res.end("data: [DONE]\n\n");
		},
	});

	const response = await inference(ctx, "/v1/chat/completions", {
		body: {
			model: "glm-5.3",
			messages: [{ role: "user", content: "hi" }],
			stream: true,
		},
	});
	assert.equal(response.status, 200);
	const text = await response.text();
	assert.match(text, /\[DONE\]/);
	const forwarded = JSON.parse(
		lastRequest(ctx.upstream).body.toString("utf8"),
	) as { stream_options?: { include_usage?: boolean } };
	assert.equal(forwarded.stream_options?.include_usage, true);

	const stats = await waitForStats(ctx, (body) => body.totals.requests === 1);
	assert.equal(stats.totals.usageRequests, 1);
	assert.equal(stats.totals.uncachedInput, 300);
	assert.equal(stats.totals.cacheRead, 1200);
	assert.equal(stats.totals.output, 100);
	assert.equal(stats.totals.total, 1600);
});

test("显式 include_usage=false 不被覆盖，无 usage 的流式请求仍计入请求次数", async (t: TestContext) => {
	const dir = await tempStatsDir(t);
	const usageFile = join(dir, "usage.jsonl");
	const ctx = await setup(t, {
		configOverrides: { stats: { enabled: true, file: usageFile } },
		handler: (_req, res) => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n');
			res.end("data: [DONE]\n\n");
		},
	});
	const response = await inference(ctx, "/v1/chat/completions", {
		body: {
			model: "glm-5.3",
			messages: [{ role: "user", content: "hi" }],
			stream: true,
			stream_options: { include_usage: false },
		},
	});
	await response.text();
	const forwarded = JSON.parse(
		lastRequest(ctx.upstream).body.toString("utf8"),
	) as { stream_options?: { include_usage?: boolean } };
	assert.equal(forwarded.stream_options?.include_usage, false);

	const stats = await waitForStats(ctx, (body) => body.totals.requests === 1);
	assert.equal(stats.totals.ok, 1);
	assert.equal(stats.totals.usageRequests, 0);
	assert.equal(stats.totals.uncachedInput, 0);
	const records = await readUsageRecords(usageFile);
	assert.equal(records.length, 1);
	assert.equal(records[0].usage, null);
});

test("上游错误响应计入请求次数与 failed，不计 usage", async (t: TestContext) => {
	const dir = await tempStatsDir(t);
	const usageFile = join(dir, "usage.jsonl");
	const ctx = await setup(t, {
		configOverrides: { stats: { enabled: true, file: usageFile } },
		handler: (_req, res) => {
			res.writeHead(429, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: { message: "slow down" } }));
		},
	});
	const response = await inference(ctx, "/v1/chat/completions");
	assert.equal(response.status, 429);
	await response.text();

	const stats = await waitForStats(ctx, (body) => body.totals.requests === 1);
	assert.equal(stats.totals.ok, 0);
	assert.equal(stats.totals.failed, 1);
	assert.equal(stats.totals.usageRequests, 0);
	assert.equal(stats.byKey[0].failed, 1);
});
