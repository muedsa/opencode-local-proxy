import assert from "node:assert/strict";
import test from "node:test";

import {
	detectFamily,
	normalizePathname,
	type RouteResult,
	routeRequest,
} from "../src/router.ts";

type ProxyRoute = Extract<RouteResult, { kind: "proxy" }>;

function proxyRoute(method: string, pathname: string): ProxyRoute {
	const route = routeRequest(method, pathname);
	assert.equal(route.kind, "proxy");
	if (route.kind !== "proxy") throw new Error("expected proxy route");
	return route;
}

test("OpenAI 兼容路径映射到上游 /openai", () => {
	const route = proxyRoute("POST", "/v1/chat/completions");
	assert.equal(route.upstreamPath, "/openai/v1/chat/completions");
	assert.equal(route.family, "openai");

	assert.equal(
		proxyRoute("POST", "/v1/responses").upstreamPath,
		"/openai/v1/responses",
	);
	assert.equal(
		proxyRoute("POST", "/v1/responses/compact").upstreamPath,
		"/openai/v1/responses/compact",
	);
	assert.equal(
		proxyRoute("POST", "/v1/embeddings").upstreamPath,
		"/openai/v1/embeddings",
	);
	assert.equal(
		proxyRoute("POST", "/v1/decisions").upstreamPath,
		"/openai/v1/decisions",
	);
});

test("Anthropic 与 Gemini 路径映射", () => {
	const messages = proxyRoute("POST", "/v1/messages");
	assert.equal(messages.upstreamPath, "/anthropic/v1/messages");
	assert.equal(messages.family, "anthropic");

	const countTokens = proxyRoute("POST", "/v1/messages/count_tokens");
	assert.equal(countTokens.upstreamPath, "/anthropic/v1/messages/count_tokens");

	const gemini = proxyRoute(
		"POST",
		"/v1beta/models/gemini-4-argon:generateContent",
	);
	assert.equal(
		gemini.upstreamPath,
		"/google/v1beta/models/gemini-4-argon:generateContent",
	);
	assert.equal(gemini.family, "gemini");

	assert.equal(
		proxyRoute("POST", "/anthropic/v1/messages").upstreamPath,
		"/anthropic/v1/messages",
	);
	assert.equal(
		proxyRoute("POST", "/google/v1beta/models/x:streamGenerateContent")
			.upstreamPath,
		"/google/v1beta/models/x:streamGenerateContent",
	);
});

test("模型与用量接口只允许 GET/HEAD", () => {
	assert.equal(proxyRoute("GET", "/v1/models").upstreamPath, "/v1/models");
	assert.equal(proxyRoute("GET", "/v1/usage").upstreamPath, "/v1/usage");
	assert.equal(routeRequest("POST", "/v1/models").kind, "method-not-allowed");

	const usagePost = routeRequest("POST", "/v1/usage");
	assert.equal(usagePost.kind, "method-not-allowed");
	if (usagePost.kind === "method-not-allowed") {
		assert.deepEqual(usagePost.allow, ["GET", "HEAD"]);
	}
});

test("尾斜杠会被规范化", () => {
	assert.equal(
		proxyRoute("POST", "/v1/chat/completions/").upstreamPath,
		"/openai/v1/chat/completions",
	);
	assert.equal(normalizePathname("/v1/models///"), "/v1/models");
	assert.equal(normalizePathname(""), "/");
	assert.equal(normalizePathname("//"), "/");
});

test("本地端点与未知路径", () => {
	assert.equal(routeRequest("GET", "/healthz").kind, "health");
	assert.equal(routeRequest("GET", "/health").kind, "health");
	assert.equal(routeRequest("GET", "/").kind, "info");
	assert.equal(routeRequest("GET", "/nope").kind, "not-found");
	assert.equal(routeRequest("GET", "/v2/chat").kind, "not-found");
});

test("错误结构按路径家族区分", () => {
	assert.equal(detectFamily("/v1/messages"), "anthropic");
	assert.equal(detectFamily("/v1beta/models/x:generateContent"), "gemini");
	assert.equal(detectFamily("/v1/chat/completions"), "openai");
});

test("/stats 只允许 GET/HEAD", () => {
	assert.equal(routeRequest("GET", "/stats").kind, "stats");
	assert.equal(routeRequest("HEAD", "/stats").kind, "stats");
	assert.equal(routeRequest("POST", "/stats").kind, "method-not-allowed");
});
