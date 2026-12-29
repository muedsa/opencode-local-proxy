import { Transform } from "node:stream";
import { TextDecoder } from "node:util";

export interface NormalizedUsage {
	/** 未命中缓存的输入 tokens */
	uncachedInput: number;
	/** 输出 tokens（含 reasoning） */
	output: number;
	/** 推理 tokens（output 的子集） */
	reasoning: number;
	/** 从缓存读取的 tokens */
	cacheRead: number;
	/** 写入缓存的 tokens（5m + 1h） */
	cacheWrite: number;
	cacheWrite5m: number;
	cacheWrite1h: number;
	/** input + output + cacheRead + cacheWrite */
	total: number;
	/** 实际计费（美元）；上游未返回时为 null */
	cost: number | null;
	listCost: number | null;
	allowance: number | null;
	estimated: boolean | null;
	billingSource: string | null;
	source: "opencode" | "provider";
}

interface TokenCounts {
	uncachedInput: number;
	output: number;
	reasoning: number;
	cacheRead: number;
	cacheWrite: number;
	cacheWrite5m: number;
	cacheWrite1h: number;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function nonNegative(value: number | null): number {
	return value !== null && value > 0 ? value : 0;
}

function hasTokenField(tokens: Record<string, unknown>): boolean {
	for (const key of [
		"input",
		"output",
		"reasoning",
		"cache_read",
		"cache_write_5m",
		"cache_write_1h",
	]) {
		if (typeof tokens[key] === "number") return true;
	}
	return false;
}

function normalizeOpenAIChatUsage(raw: Record<string, unknown>): TokenCounts {
	const prompt = nonNegative(finiteNumber(raw.prompt_tokens));
	const completion = nonNegative(finiteNumber(raw.completion_tokens));
	const promptDetails = isRecord(raw.prompt_tokens_details)
		? raw.prompt_tokens_details
		: null;
	const completionDetails = isRecord(raw.completion_tokens_details)
		? raw.completion_tokens_details
		: null;
	const cacheRead = nonNegative(finiteNumber(promptDetails?.cached_tokens));
	const cacheWrite = nonNegative(
		finiteNumber(promptDetails?.cache_write_tokens),
	);
	return {
		uncachedInput: Math.max(0, prompt - cacheRead - cacheWrite),
		output: completion,
		reasoning: nonNegative(finiteNumber(completionDetails?.reasoning_tokens)),
		cacheRead,
		cacheWrite,
		cacheWrite5m: 0,
		cacheWrite1h: 0,
	};
}

function normalizeOpenAIResponsesUsage(
	raw: Record<string, unknown>,
): TokenCounts {
	const prompt = nonNegative(finiteNumber(raw.input_tokens));
	const completion = nonNegative(finiteNumber(raw.output_tokens));
	const inputDetails = isRecord(raw.input_tokens_details)
		? raw.input_tokens_details
		: null;
	const outputDetails = isRecord(raw.output_tokens_details)
		? raw.output_tokens_details
		: null;
	const cacheRead = nonNegative(finiteNumber(inputDetails?.cached_tokens));
	return {
		uncachedInput: Math.max(0, prompt - cacheRead),
		output: completion,
		reasoning: nonNegative(finiteNumber(outputDetails?.reasoning_tokens)),
		cacheRead,
		cacheWrite: 0,
		cacheWrite5m: 0,
		cacheWrite1h: 0,
	};
}

function normalizeAnthropicUsage(raw: Record<string, unknown>): TokenCounts {
	const cacheCreation = isRecord(raw.cache_creation)
		? raw.cache_creation
		: null;
	const cacheWrite5m = nonNegative(
		finiteNumber(cacheCreation?.ephemeral_5m_input_tokens),
	);
	const cacheWrite1h = nonNegative(
		finiteNumber(cacheCreation?.ephemeral_1h_input_tokens),
	);
	const reportedCacheWrite = nonNegative(
		finiteNumber(raw.cache_creation_input_tokens),
	);
	const outputDetails = isRecord(raw.output_tokens_details)
		? raw.output_tokens_details
		: null;
	return {
		uncachedInput: nonNegative(finiteNumber(raw.input_tokens)),
		output: nonNegative(finiteNumber(raw.output_tokens)),
		reasoning: nonNegative(finiteNumber(outputDetails?.reasoning_tokens)),
		cacheRead: nonNegative(finiteNumber(raw.cache_read_input_tokens)),
		cacheWrite:
			reportedCacheWrite > 0 ? reportedCacheWrite : cacheWrite5m + cacheWrite1h,
		cacheWrite5m,
		cacheWrite1h,
	};
}

function normalizeGeminiUsage(raw: Record<string, unknown>): TokenCounts {
	const prompt = nonNegative(finiteNumber(raw.promptTokenCount));
	const candidates = nonNegative(finiteNumber(raw.candidatesTokenCount));
	const thoughts = nonNegative(finiteNumber(raw.thoughtsTokenCount));
	const cacheRead = nonNegative(finiteNumber(raw.cachedContentTokenCount));
	return {
		uncachedInput: Math.max(0, prompt - cacheRead),
		output: candidates + thoughts,
		reasoning: thoughts,
		cacheRead,
		cacheWrite: 0,
		cacheWrite5m: 0,
		cacheWrite1h: 0,
	};
}

function normalizeProviderUsage(
	raw: Record<string, unknown>,
): TokenCounts | null {
	if (
		finiteNumber(raw.promptTokenCount) !== null ||
		finiteNumber(raw.candidatesTokenCount) !== null ||
		finiteNumber(raw.totalTokenCount) !== null
	) {
		return normalizeGeminiUsage(raw);
	}
	if (
		finiteNumber(raw.cache_read_input_tokens) !== null ||
		finiteNumber(raw.cache_creation_input_tokens) !== null ||
		isRecord(raw.cache_creation)
	) {
		return normalizeAnthropicUsage(raw);
	}
	if (
		finiteNumber(raw.prompt_tokens) !== null ||
		finiteNumber(raw.completion_tokens) !== null
	) {
		return normalizeOpenAIChatUsage(raw);
	}
	if (
		isRecord(raw.input_tokens_details) ||
		isRecord(raw.output_tokens_details)
	) {
		return normalizeOpenAIResponsesUsage(raw);
	}
	if (
		finiteNumber(raw.input_tokens) !== null ||
		finiteNumber(raw.output_tokens) !== null
	) {
		return normalizeAnthropicUsage(raw);
	}
	return null;
}

/**
 * 把 OpenCode usage 对象归一化成统一口径：
 *   uncachedInput = 未缓存输入，cacheRead = 缓存读取，cacheWrite = 缓存写入，
 *   output = 输出（含 reasoning），reasoning = 推理明细。
 * 优先使用 usage.opencode.tokens；缺失时按 OpenAI / Anthropic / Gemini 字段回退。
 */
export function normalizeUsage(raw: unknown): NormalizedUsage | null {
	if (!isRecord(raw)) return null;
	const opencode = isRecord(raw.opencode) ? raw.opencode : null;
	const opencodeTokens =
		opencode && isRecord(opencode.tokens) ? opencode.tokens : null;

	let counts: TokenCounts | null = null;
	let source: NormalizedUsage["source"] = "provider";

	if (opencodeTokens && hasTokenField(opencodeTokens)) {
		source = "opencode";
		const cacheWrite5m = nonNegative(
			finiteNumber(opencodeTokens.cache_write_5m),
		);
		const cacheWrite1h = nonNegative(
			finiteNumber(opencodeTokens.cache_write_1h),
		);
		counts = {
			uncachedInput: nonNegative(finiteNumber(opencodeTokens.input)),
			output: nonNegative(finiteNumber(opencodeTokens.output)),
			reasoning: nonNegative(finiteNumber(opencodeTokens.reasoning)),
			cacheRead: nonNegative(finiteNumber(opencodeTokens.cache_read)),
			cacheWrite: cacheWrite5m + cacheWrite1h,
			cacheWrite5m,
			cacheWrite1h,
		};
	} else {
		counts = normalizeProviderUsage(raw);
	}
	if (!counts) return null;

	return {
		...counts,
		total:
			counts.uncachedInput +
			counts.output +
			counts.cacheRead +
			counts.cacheWrite,
		cost: finiteNumber(raw.cost),
		listCost: finiteNumber(opencode?.list_cost),
		allowance: finiteNumber(opencode?.allowance),
		estimated:
			opencode && typeof opencode.estimated === "boolean"
				? opencode.estimated
				: null,
		billingSource:
			opencode && typeof opencode.billing_source === "string"
				? opencode.billing_source
				: null,
		source,
	};
}

function mergeInto(
	target: Record<string, unknown>,
	source: Record<string, unknown>,
): void {
	for (const [key, value] of Object.entries(source)) {
		if (value === undefined) continue;
		const existing = target[key];
		if (isRecord(value) && isRecord(existing)) {
			mergeInto(existing, value);
		} else {
			target[key] = structuredClone(value);
		}
	}
}

export function mergeUsageFragment(
	current: Record<string, unknown> | null,
	fragment: unknown,
): Record<string, unknown> | null {
	if (!isRecord(fragment)) return current;
	const next = current ?? {};
	mergeInto(next, fragment);
	return next;
}

/** 从一个 JSON 事件（普通响应或 SSE data）里找出所有 usage 片段。 */
export function usageFragmentsFromEvent(
	event: unknown,
): Record<string, unknown>[] {
	const fragments: Record<string, unknown>[] = [];
	if (!isRecord(event)) return fragments;
	if (isRecord(event.usage)) fragments.push(event.usage);
	if (isRecord(event.usageMetadata)) fragments.push(event.usageMetadata);
	if (isRecord(event.message) && isRecord(event.message.usage)) {
		fragments.push(event.message.usage);
	}
	if (isRecord(event.response) && isRecord(event.response.usage)) {
		fragments.push(event.response.usage);
	}
	return fragments;
}

const MAX_JSON_CAPTURE_BYTES = 16 * 1024 * 1024;
const MAX_SSE_BUFFER_LENGTH = 4 * 1024 * 1024;

type CaptureMode = "sse" | "json";

function detectCaptureMode(
	contentType: string | undefined,
	contentEncoding: string | undefined,
): CaptureMode | null {
	const encoding = (contentEncoding ?? "").trim().toLowerCase();
	if (encoding !== "" && encoding !== "identity") return null;
	const type = (contentType ?? "").toLowerCase();
	if (type.includes("text/event-stream")) return "sse";
	if (type.includes("json")) return "json";
	return null;
}

/**
 * 旁路解析响应流里的 usage。只观察经过的 chunk，原样放行，不缓冲整个响应。
 * 只处理未压缩的 JSON / SSE 响应。
 */
export class UsageCapture {
	readonly stream: Transform;
	private readonly mode: CaptureMode;
	private readonly decoder = new TextDecoder();
	private sseBuffer = "";
	private dataLines: string[] = [];
	private jsonChunks: Buffer[] = [];
	private jsonBytes = 0;
	private jsonOverflow = false;
	private mergedUsage: Record<string, unknown> | null = null;
	private finalUsage: NormalizedUsage | null = null;
	private completed = false;

	constructor(mode: CaptureMode) {
		this.mode = mode;
		this.stream = new Transform({
			transform: (chunk: Buffer, _encoding, callback) => {
				try {
					this.pushChunk(chunk);
				} catch {
					// 采集失败不能影响原始响应透传
				}
				callback(null, chunk);
			},
			flush: (callback) => {
				try {
					this.finish();
				} catch {
					// 忽略采集失败
				}
				callback();
			},
		});
	}

	private pushChunk(chunk: Buffer): void {
		if (this.mode === "sse") {
			this.sseBuffer += this.decoder.decode(chunk, { stream: true });
			this.processSseLines();
			return;
		}
		if (this.jsonOverflow) return;
		this.jsonChunks.push(chunk);
		this.jsonBytes += chunk.length;
		if (this.jsonBytes > MAX_JSON_CAPTURE_BYTES) {
			this.jsonOverflow = true;
			this.jsonChunks = [];
			this.jsonBytes = 0;
		}
	}

	private processSseLines(): void {
		let newline = this.sseBuffer.indexOf("\n");
		while (newline >= 0) {
			let line = this.sseBuffer.slice(0, newline);
			this.sseBuffer = this.sseBuffer.slice(newline + 1);
			if (line.endsWith("\r")) line = line.slice(0, -1);
			this.handleSseLine(line);
			newline = this.sseBuffer.indexOf("\n");
		}
		if (this.sseBuffer.length > MAX_SSE_BUFFER_LENGTH) {
			this.sseBuffer = "";
			this.dataLines = [];
		}
	}

	private handleSseLine(line: string): void {
		if (line === "") {
			this.dispatchSseEvent();
			return;
		}
		if (line.startsWith(":")) return;
		if (line.startsWith("data:")) {
			let data = line.slice(5);
			if (data.startsWith(" ")) data = data.slice(1);
			this.dataLines.push(data);
		}
	}

	private dispatchSseEvent(): void {
		if (this.dataLines.length === 0) return;
		const payload = this.dataLines.join("\n");
		this.dataLines = [];
		if (payload.trim() === "[DONE]") return;
		let parsed: unknown;
		try {
			parsed = JSON.parse(payload);
		} catch {
			return;
		}
		this.consume(parsed);
	}

	private consume(parsed: unknown): void {
		for (const fragment of usageFragmentsFromEvent(parsed)) {
			this.mergedUsage = mergeUsageFragment(this.mergedUsage, fragment);
		}
	}

	/** 在流结束后调用（可重复调用），返回归一化后的 usage。 */
	finish(): NormalizedUsage | null {
		if (this.completed) return this.finalUsage;
		this.completed = true;
		if (this.mode === "sse") {
			this.sseBuffer += this.decoder.decode();
			this.processSseLines();
			if (this.sseBuffer.length > 0) {
				this.handleSseLine(this.sseBuffer);
				this.sseBuffer = "";
			}
			this.dispatchSseEvent();
		} else if (!this.jsonOverflow && this.jsonChunks.length > 0) {
			const body = Buffer.concat(this.jsonChunks).toString("utf8");
			this.jsonChunks = [];
			try {
				this.consume(JSON.parse(body));
			} catch {
				// 非 JSON 响应，忽略
			}
		}
		this.finalUsage = normalizeUsage(this.mergedUsage);
		return this.finalUsage;
	}
}

export function createUsageCapture(
	contentType: string | undefined,
	contentEncoding: string | undefined,
): UsageCapture | null {
	const mode = detectCaptureMode(contentType, contentEncoding);
	return mode === null ? null : new UsageCapture(mode);
}

/**
 * 流式 Chat Completions 默认不返回 usage；如果客户端没有显式设置
 * include_usage，默认补上 true。显式 false 会被尊重。
 */
export function ensureChatStreamUsage(parsed: unknown): unknown {
	if (!isRecord(parsed) || parsed.stream !== true) return parsed;
	const existing = parsed.stream_options;
	if (isRecord(existing)) {
		if (existing.include_usage !== undefined) return parsed;
		return { ...parsed, stream_options: { ...existing, include_usage: true } };
	}
	return { ...parsed, stream_options: { include_usage: true } };
}
