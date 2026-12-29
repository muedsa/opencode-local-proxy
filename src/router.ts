/**
 * 把工具常用的客户端路径映射到 OpenCode 上游路径。
 *
 * 上游 baseUrl 默认是 https://opencode.ai/inference/go：
 *   OpenAI Chat Completions -> /openai/v1/chat/completions
 *   OpenAI Responses        -> /openai/v1/responses
 *   Anthropic Messages      -> /anthropic/v1/messages
 *   Gemini                  -> /google/v1beta/models/<model>:<action>
 *   模型列表 / 用量          -> /v1/models、/v1/usage
 */

export type ApiFamily = "openai" | "anthropic" | "gemini";

export interface ProxyEndpoint {
	method: string;
	path: string;
	upstream: string;
}

interface RouteMatch {
	upstreamPath: string;
	family: ApiFamily;
	methods: readonly string[];
}

interface PrefixRoute {
	from: string;
	to: string;
	family: ApiFamily;
	methods: readonly string[];
}

export type RouteResult =
	| { kind: "health" }
	| { kind: "info" }
	| { kind: "stats" }
	| { kind: "not-found"; family: ApiFamily }
	| { kind: "method-not-allowed"; family: ApiFamily; allow: readonly string[] }
	| {
			kind: "proxy";
			upstreamPath: string;
			family: ApiFamily;
			methods: readonly string[];
	  };

const EXACT_ROUTES = new Map<string, RouteMatch>([
	[
		"/v1/chat/completions",
		{
			upstreamPath: "/openai/v1/chat/completions",
			family: "openai",
			methods: ["POST"],
		},
	],
	[
		"/v1/embeddings",
		{
			upstreamPath: "/openai/v1/embeddings",
			family: "openai",
			methods: ["POST"],
		},
	],
	[
		"/v1/decisions",
		{
			upstreamPath: "/openai/v1/decisions",
			family: "openai",
			methods: ["POST"],
		},
	],
	[
		"/v1/models",
		{ upstreamPath: "/v1/models", family: "openai", methods: ["GET", "HEAD"] },
	],
	[
		"/v1/usage",
		{ upstreamPath: "/v1/usage", family: "openai", methods: ["GET", "HEAD"] },
	],
	[
		"/v1/messages",
		{
			upstreamPath: "/anthropic/v1/messages",
			family: "anthropic",
			methods: ["POST"],
		},
	],
]);

const PREFIX_ROUTES: readonly PrefixRoute[] = [
	{
		from: "/v1/responses",
		to: "/openai/v1/responses",
		family: "openai",
		methods: ["POST"],
	},
	{
		from: "/v1/messages",
		to: "/anthropic/v1/messages",
		family: "anthropic",
		methods: ["POST"],
	},
	{
		from: "/v1/models",
		to: "/v1/models",
		family: "openai",
		methods: ["GET", "HEAD"],
	},
	{
		from: "/v1beta/models",
		to: "/google/v1beta/models",
		family: "gemini",
		methods: ["POST"],
	},
	{
		from: "/openai",
		to: "/openai",
		family: "openai",
		methods: ["GET", "HEAD", "POST"],
	},
	{
		from: "/anthropic",
		to: "/anthropic",
		family: "anthropic",
		methods: ["GET", "HEAD", "POST"],
	},
	{
		from: "/google",
		to: "/google",
		family: "gemini",
		methods: ["GET", "HEAD", "POST"],
	},
];

export const PROXY_ENDPOINTS: readonly ProxyEndpoint[] = Object.freeze([
	{
		method: "POST",
		path: "/v1/chat/completions",
		upstream: "/openai/v1/chat/completions",
	},
	{ method: "POST", path: "/v1/responses", upstream: "/openai/v1/responses" },
	{ method: "POST", path: "/v1/embeddings", upstream: "/openai/v1/embeddings" },
	{ method: "POST", path: "/v1/messages", upstream: "/anthropic/v1/messages" },
	{
		method: "POST",
		path: "/v1beta/models/{model}:generateContent",
		upstream: "/google/v1beta/models/{model}:generateContent",
	},
	{ method: "GET", path: "/v1/models", upstream: "/v1/models" },
	{ method: "GET", path: "/v1/usage", upstream: "/v1/usage" },
]);

export function detectFamily(pathname: string | null | undefined): ApiFamily {
	const path = String(pathname ?? "").toLowerCase();
	if (
		path.startsWith("/anthropic/") ||
		path === "/v1/messages" ||
		path.startsWith("/v1/messages/")
	) {
		return "anthropic";
	}
	if (path.startsWith("/google/") || path.startsWith("/v1beta/")) {
		return "gemini";
	}
	return "openai";
}

export function normalizePathname(pathname: string | null | undefined): string {
	const raw = String(pathname ?? "");
	if (!raw || raw === "/") return "/";
	const withSlash = raw.startsWith("/") ? raw : `/${raw}`;
	const trimmed = withSlash.replace(/\/+$/, "");
	return trimmed === "" ? "/" : trimmed;
}

function matchProxyRoute(cleanPath: string): RouteMatch | null {
	const exact = EXACT_ROUTES.get(cleanPath);
	if (exact) return exact;

	for (const rule of PREFIX_ROUTES) {
		if (cleanPath === rule.from || cleanPath.startsWith(`${rule.from}/`)) {
			return {
				upstreamPath: `${rule.to}${cleanPath.slice(rule.from.length)}`,
				family: rule.family,
				methods: rule.methods,
			};
		}
	}
	return null;
}

export function routeRequest(method: string, pathname: string): RouteResult {
	const clean = normalizePathname(pathname);

	if (clean === "/healthz" || clean === "/health") {
		return { kind: "health" };
	}
	if (clean === "/" || clean === "/info") {
		return { kind: "info" };
	}
	if (clean === "/stats") {
		if (method !== "GET" && method !== "HEAD") {
			return {
				kind: "method-not-allowed",
				family: "openai",
				allow: ["GET", "HEAD"],
			};
		}
		return { kind: "stats" };
	}

	const matched = matchProxyRoute(clean);
	if (!matched) {
		return { kind: "not-found", family: detectFamily(pathname) };
	}
	if (!matched.methods.includes(method)) {
		return {
			kind: "method-not-allowed",
			family: matched.family,
			allow: matched.methods,
		};
	}
	return {
		kind: "proxy",
		upstreamPath: matched.upstreamPath,
		family: matched.family,
		methods: matched.methods,
	};
}
