import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";

import {
	createUsageCapture,
	ensureChatStreamUsage,
	type NormalizedUsage,
	normalizeUsage,
} from "../src/usage.ts";

async function captureResponse(
	contentType: string,
	chunks: string[],
	contentEncoding?: string,
): Promise<{ usage: NormalizedUsage | null; text: string }> {
	const capture = createUsageCapture(contentType, contentEncoding);
	if (!capture) throw new Error("应创建 usage capture");
	const emitted: Buffer[] = [];
	capture.stream.on("data", (chunk: Buffer) =>
		emitted.push(Buffer.from(chunk)),
	);
	const ended = once(capture.stream, "end");
	for (const chunk of chunks) capture.stream.write(Buffer.from(chunk, "utf8"));
	capture.stream.end();
	await ended;
	return {
		usage: capture.finish(),
		text: Buffer.concat(emitted).toString("utf8"),
	};
}

function splitEvery(text: string, size: number): string[] {
	const chunks: string[] = [];
	for (let index = 0; index < text.length; index += size) {
		chunks.push(text.slice(index, index + size));
	}
	return chunks;
}

test("normalizeUsage 优先使用 opencode.tokens 并保留计费字段", () => {
	const usage = normalizeUsage({
		prompt_tokens: 9300,
		completion_tokens: 300,
		cost: 0.0123,
		opencode: {
			billing_source: "go",
			list_cost: 0.02,
			allowance: 0.03,
			estimated: false,
			tokens: {
				input: 1200,
				output: 300,
				reasoning: 120,
				cache_read: 8000,
				cache_write_5m: 10,
				cache_write_1h: 20,
			},
		},
	});
	assert.ok(usage);
	assert.equal(usage.uncachedInput, 1200);
	assert.equal(usage.output, 300);
	assert.equal(usage.reasoning, 120);
	assert.equal(usage.cacheRead, 8000);
	assert.equal(usage.cacheWrite, 30);
	assert.equal(usage.cacheWrite5m, 10);
	assert.equal(usage.cacheWrite1h, 20);
	assert.equal(usage.total, 9530);
	assert.equal(usage.cost, 0.0123);
	assert.equal(usage.listCost, 0.02);
	assert.equal(usage.allowance, 0.03);
	assert.equal(usage.estimated, false);
	assert.equal(usage.billingSource, "go");
	assert.equal(usage.source, "opencode");
});

test("normalizeUsage 按 OpenAI Chat 字段回退（含缓存与推理明细）", () => {
	const usage = normalizeUsage({
		prompt_tokens: 1200,
		completion_tokens: 300,
		total_tokens: 1500,
		prompt_tokens_details: { cached_tokens: 800 },
		completion_tokens_details: { reasoning_tokens: 50 },
	});
	assert.ok(usage);
	assert.equal(usage.uncachedInput, 400);
	assert.equal(usage.cacheRead, 800);
	assert.equal(usage.output, 300);
	assert.equal(usage.reasoning, 50);
	assert.equal(usage.cacheWrite, 0);
	assert.equal(usage.total, 1500);
	assert.equal(usage.source, "provider");
	assert.equal(usage.cost, null);
});

test("normalizeUsage 按 OpenAI Responses 字段回退", () => {
	const usage = normalizeUsage({
		input_tokens: 1200,
		output_tokens: 300,
		total_tokens: 1500,
		input_tokens_details: { cached_tokens: 800 },
		output_tokens_details: { reasoning_tokens: 75 },
	});
	assert.ok(usage);
	assert.equal(usage.uncachedInput, 400);
	assert.equal(usage.cacheRead, 800);
	assert.equal(usage.output, 300);
	assert.equal(usage.reasoning, 75);
	assert.equal(usage.total, 1500);
});

test("normalizeUsage 按 Anthropic 字段回退并拆分缓存写入", () => {
	const usage = normalizeUsage({
		input_tokens: 100,
		output_tokens: 50,
		cache_read_input_tokens: 800,
		cache_creation_input_tokens: 25,
		cache_creation: {
			ephemeral_5m_input_tokens: 20,
			ephemeral_1h_input_tokens: 5,
		},
	});
	assert.ok(usage);
	assert.equal(usage.uncachedInput, 100);
	assert.equal(usage.output, 50);
	assert.equal(usage.cacheRead, 800);
	assert.equal(usage.cacheWrite, 25);
	assert.equal(usage.cacheWrite5m, 20);
	assert.equal(usage.cacheWrite1h, 5);
	assert.equal(usage.total, 975);
});

test("normalizeUsage 按 Gemini usageMetadata 字段回退", () => {
	const usage = normalizeUsage({
		promptTokenCount: 1200,
		candidatesTokenCount: 200,
		thoughtsTokenCount: 50,
		cachedContentTokenCount: 300,
		totalTokenCount: 1450,
	});
	assert.ok(usage);
	assert.equal(usage.uncachedInput, 900);
	assert.equal(usage.cacheRead, 300);
	assert.equal(usage.output, 250);
	assert.equal(usage.reasoning, 50);
	assert.equal(usage.total, 1450);
});

test("normalizeUsage 无法识别 token 字段时返回 null", () => {
	assert.equal(normalizeUsage(null), null);
	assert.equal(normalizeUsage({ foo: "bar" }), null);
});

test("ensureChatStreamUsage 只给未设置 include_usage 的流式请求补 true", () => {
	type Body = {
		model?: string;
		stream?: boolean;
		stream_options?: Record<string, unknown>;
	};
	const plain: Body = { model: "glm-5.3", stream: true };
	const patched = ensureChatStreamUsage(plain) as Body;
	assert.notEqual(patched, plain);
	assert.deepEqual(patched.stream_options, { include_usage: true });
	assert.equal(plain.stream_options, undefined);

	const withOptions: Body = {
		stream: true,
		stream_options: { foo: "bar" },
	};
	assert.deepEqual(
		(ensureChatStreamUsage(withOptions) as Body).stream_options,
		{
			foo: "bar",
			include_usage: true,
		},
	);

	const optedOut: Body = {
		stream: true,
		stream_options: { include_usage: false },
	};
	assert.equal(ensureChatStreamUsage(optedOut), optedOut);

	const nonStream: Body = { stream: false };
	assert.equal(ensureChatStreamUsage(nonStream), nonStream);
});

test("SSE Chat Completions 的 usage 分片可跨 chunk 解析，且响应字节原样透传", async () => {
	const events = [
		'data: {"id":"1","choices":[{"delta":{"content":"hi"}}]}\n\n',
		'data: {"id":"1","choices":[],"usage":{"prompt_tokens":1500,"completion_tokens":100,"total_tokens":1600,"prompt_tokens_details":{"cached_tokens":1200},"opencode":{"billing_source":"go","list_cost":0.01,"allowance":0.02,"tokens":{"input":300,"output":100,"reasoning":0,"cache_read":1200,"cache_write_5m":0,"cache_write_1h":0}}}}\n\n',
		"data: [DONE]\n\n",
	].join("");
	const result = await captureResponse(
		"text/event-stream; charset=utf-8",
		splitEvery(events, 17),
	);
	assert.equal(result.text, events);
	assert.ok(result.usage);
	assert.equal(result.usage.uncachedInput, 300);
	assert.equal(result.usage.cacheRead, 1200);
	assert.equal(result.usage.output, 100);
	assert.equal(result.usage.cacheWrite, 0);
	assert.equal(result.usage.total, 1600);
	assert.equal(result.usage.source, "opencode");
	assert.equal(result.usage.billingSource, "go");
	assert.equal(result.usage.listCost, 0.01);
	assert.equal(result.usage.allowance, 0.02);
});

test("Anthropic SSE 的 message_start 与 message_delta usage 会合并", async () => {
	const events = [
		"event: message_start\n",
		'data: {"type":"message_start","message":{"usage":{"input_tokens":100,"cache_read_input_tokens":800,"cache_creation_input_tokens":0,"output_tokens":1}}}\n\n',
		"event: message_delta\n",
		'data: {"type":"message_delta","usage":{"output_tokens":50}}\n\n',
	].join("");
	const result = await captureResponse("text/event-stream", [events]);
	assert.ok(result.usage);
	assert.equal(result.usage.uncachedInput, 100);
	assert.equal(result.usage.cacheRead, 800);
	assert.equal(result.usage.output, 50);
	assert.equal(result.usage.total, 950);
});

test("Responses response.completed 事件中的 usage 会被采集", async () => {
	const events = [
		"event: response.completed\n",
		'data: {"type":"response.completed","response":{"usage":{"input_tokens":1200,"output_tokens":300,"total_tokens":1500,"input_tokens_details":{"cached_tokens":800},"output_tokens_details":{"reasoning_tokens":50}}}}\n\n',
	].join("");
	const result = await captureResponse("text/event-stream", [events]);
	assert.ok(result.usage);
	assert.equal(result.usage.uncachedInput, 400);
	assert.equal(result.usage.cacheRead, 800);
	assert.equal(result.usage.output, 300);
	assert.equal(result.usage.reasoning, 50);
	assert.equal(result.usage.total, 1500);
});

test("Gemini 流式 usageMetadata 以最后一个 chunk 为准", async () => {
	const result = await captureResponse("text/event-stream", [
		'data: {"candidates":[],"usageMetadata":{"promptTokenCount":100,"candidatesTokenCount":5,"totalTokenCount":105}}\n\n',
		'data: {"candidates":[],"usageMetadata":{"promptTokenCount":1200,"candidatesTokenCount":200,"thoughtsTokenCount":50,"cachedContentTokenCount":300,"totalTokenCount":1450}}\n\n',
	]);
	assert.ok(result.usage);
	assert.equal(result.usage.uncachedInput, 900);
	assert.equal(result.usage.cacheRead, 300);
	assert.equal(result.usage.output, 250);
	assert.equal(result.usage.total, 1450);
});

test("普通 JSON 响应中的 usage 可被采集", async () => {
	const body = JSON.stringify({
		usage: {
			prompt_tokens: 100,
			completion_tokens: 20,
			opencode: {
				tokens: {
					input: 80,
					output: 20,
					reasoning: 0,
					cache_read: 20,
					cache_write_5m: 0,
					cache_write_1h: 0,
				},
			},
		},
	});
	const result = await captureResponse(
		"application/json; charset=utf-8",
		splitEvery(body, 11),
	);
	assert.equal(result.text, body);
	assert.ok(result.usage);
	assert.equal(result.usage.uncachedInput, 80);
	assert.equal(result.usage.cacheRead, 20);
	assert.equal(result.usage.output, 20);
	assert.equal(result.usage.total, 120);
});

test("非 JSON/SSE 或已压缩响应不启用采集", () => {
	assert.equal(createUsageCapture("text/plain", undefined), null);
	assert.equal(createUsageCapture("application/json", "gzip"), null);
});
