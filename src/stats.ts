import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import type { ApiFamily } from "./router.ts";
import { isRecord, type NormalizedUsage } from "./usage.ts";

export interface UsageRecord {
	ts: string;
	/** 本地日期 YYYY-MM-DD，用于按天聚合 */
	day: string;
	tool: string;
	/** 脱敏后的工具 key，用于按 key 汇总 */
	keyMask: string;
	model: string | null;
	api: ApiFamily;
	stream: boolean;
	status: number | null;
	ok: boolean;
	aborted: boolean;
	durationMs: number;
	usage: NormalizedUsage | null;
}

export interface UsageTotals {
	requests: number;
	ok: number;
	failed: number;
	aborted: number;
	usageRequests: number;
	cacheHitRequests: number;
	uncachedInput: number;
	output: number;
	reasoning: number;
	cacheRead: number;
	cacheWrite: number;
	cacheWrite5m: number;
	cacheWrite1h: number;
	total: number;
	cacheHitRate: number | null;
	cost: number;
	costKnownRequests: number;
	listCost: number;
	allowance: number;
}

export interface UsageKeyGroup extends UsageTotals {
	tool: string;
	keyMask: string;
}

export interface UsageLabeledGroup extends UsageTotals {
	key: string;
}

export interface UsageSummary {
	generatedAt: string;
	days: number | null;
	tool: string | null;
	totals: UsageTotals;
	byKey: UsageKeyGroup[];
	byModel: UsageLabeledGroup[];
	byDay: UsageLabeledGroup[];
}

export interface SummarizeUsageOptions {
	days?: number;
	tool?: string;
	now?: Date;
}

export interface StatsLogger {
	error(line: string): void;
}

function emptyTotals(): UsageTotals {
	return {
		requests: 0,
		ok: 0,
		failed: 0,
		aborted: 0,
		usageRequests: 0,
		cacheHitRequests: 0,
		uncachedInput: 0,
		output: 0,
		reasoning: 0,
		cacheRead: 0,
		cacheWrite: 0,
		cacheWrite5m: 0,
		cacheWrite1h: 0,
		total: 0,
		cacheHitRate: null,
		cost: 0,
		costKnownRequests: 0,
		listCost: 0,
		allowance: 0,
	};
}

export function localDay(date: Date): string {
	const month = String(date.getMonth() + 1).padStart(2, "0");
	const day = String(date.getDate()).padStart(2, "0");
	return `${date.getFullYear()}-${month}-${day}`;
}

function accumulate(target: UsageTotals, record: UsageRecord): void {
	target.requests += 1;
	if (record.ok) target.ok += 1;
	else if (record.aborted) target.aborted += 1;
	else target.failed += 1;

	const usage = record.usage;
	if (!usage) return;
	target.usageRequests += 1;
	if (usage.cacheRead > 0) target.cacheHitRequests += 1;
	target.uncachedInput += usage.uncachedInput;
	target.output += usage.output;
	target.reasoning += usage.reasoning;
	target.cacheRead += usage.cacheRead;
	target.cacheWrite += usage.cacheWrite;
	target.cacheWrite5m += usage.cacheWrite5m;
	target.cacheWrite1h += usage.cacheWrite1h;
	target.total += usage.total;
	if (usage.cost !== null) {
		target.cost += usage.cost;
		target.costKnownRequests += 1;
	}
	if (usage.listCost !== null) target.listCost += usage.listCost;
	if (usage.allowance !== null) target.allowance += usage.allowance;
}

function finalizeTotals<T extends UsageTotals>(target: T): T {
	const promptTokens =
		target.uncachedInput + target.cacheRead + target.cacheWrite;
	target.cacheHitRate =
		promptTokens > 0 ? target.cacheRead / promptTokens : null;
	return target;
}

function byUsageDescending<T extends UsageTotals>(
	a: T,
	b: T,
	label: (group: T) => string,
): number {
	return (
		b.total - a.total ||
		b.requests - a.requests ||
		label(a).localeCompare(label(b))
	);
}

export function summarizeUsage(
	records: readonly UsageRecord[],
	options: SummarizeUsageOptions = {},
): UsageSummary {
	const now = options.now ?? new Date();
	let cutoff: string | null = null;
	if (options.days !== undefined) {
		const cutoffDate = new Date(
			now.getFullYear(),
			now.getMonth(),
			now.getDate() - (options.days - 1),
		);
		cutoff = localDay(cutoffDate);
	}

	const filtered = records.filter((record) => {
		if (
			options.tool !== undefined &&
			record.tool !== options.tool &&
			record.keyMask !== options.tool
		) {
			return false;
		}
		if (cutoff !== null && record.day < cutoff) return false;
		return true;
	});

	const totals = emptyTotals();
	const keyGroups = new Map<string, UsageKeyGroup>();
	const modelGroups = new Map<string, UsageLabeledGroup>();
	const dayGroups = new Map<string, UsageLabeledGroup>();

	for (const record of filtered) {
		accumulate(totals, record);

		const keyId = `${record.tool}\u0000${record.keyMask}`;
		let keyGroup = keyGroups.get(keyId);
		if (!keyGroup) {
			keyGroup = {
				...emptyTotals(),
				tool: record.tool,
				keyMask: record.keyMask,
			};
			keyGroups.set(keyId, keyGroup);
		}
		accumulate(keyGroup, record);

		const modelKey = record.model ?? "(unknown)";
		let modelGroup = modelGroups.get(modelKey);
		if (!modelGroup) {
			modelGroup = { ...emptyTotals(), key: modelKey };
			modelGroups.set(modelKey, modelGroup);
		}
		accumulate(modelGroup, record);

		const dayKey = record.day;
		let dayGroup = dayGroups.get(dayKey);
		if (!dayGroup) {
			dayGroup = { ...emptyTotals(), key: dayKey };
			dayGroups.set(dayKey, dayGroup);
		}
		accumulate(dayGroup, record);
	}

	return {
		generatedAt: now.toISOString(),
		days: options.days ?? null,
		tool: options.tool ?? null,
		totals: finalizeTotals(totals),
		byKey: [...keyGroups.values()]
			.map(finalizeTotals)
			.sort((a, b) =>
				byUsageDescending(a, b, (group) => `${group.tool} ${group.keyMask}`),
			),
		byModel: [...modelGroups.values()]
			.map(finalizeTotals)
			.sort((a, b) => byUsageDescending(a, b, (group) => group.key)),
		byDay: [...dayGroups.values()]
			.map(finalizeTotals)
			.sort((a, b) => a.key.localeCompare(b.key)),
	};
}

function isStoredUsage(value: unknown): value is NormalizedUsage {
	if (!isRecord(value)) return false;
	for (const key of [
		"uncachedInput",
		"output",
		"reasoning",
		"cacheRead",
		"cacheWrite",
		"cacheWrite5m",
		"cacheWrite1h",
		"total",
	]) {
		const field = value[key];
		if (typeof field !== "number" || !Number.isFinite(field)) return false;
	}
	return true;
}

export function parseUsageRecord(value: unknown): UsageRecord | null {
	if (!isRecord(value)) return null;
	if (typeof value.ts !== "string" || typeof value.tool !== "string")
		return null;
	const date = new Date(value.ts);
	if (Number.isNaN(date.getTime())) return null;
	const day =
		typeof value.day === "string" && value.day !== ""
			? value.day
			: localDay(date);
	const api: ApiFamily =
		value.api === "anthropic" || value.api === "gemini" ? value.api : "openai";
	return {
		ts: value.ts,
		day,
		tool: value.tool,
		keyMask: typeof value.keyMask === "string" ? value.keyMask : "",
		model: typeof value.model === "string" ? value.model : null,
		api,
		stream: value.stream === true,
		status:
			typeof value.status === "number" && Number.isFinite(value.status)
				? value.status
				: null,
		ok: value.ok === true,
		aborted: value.aborted === true,
		durationMs:
			typeof value.durationMs === "number" && Number.isFinite(value.durationMs)
				? value.durationMs
				: 0,
		usage: isStoredUsage(value.usage) ? value.usage : null,
	};
}

export async function readUsageRecords(
	filePath: string,
): Promise<UsageRecord[]> {
	const absolutePath = resolve(filePath);
	let text: string;
	try {
		text = await readFile(absolutePath, "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw err;
	}
	const records: UsageRecord[] = [];
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const record = parseUsageRecord(JSON.parse(trimmed));
			if (record) records.push(record);
		} catch {
			// 跳过损坏的行
		}
	}
	return records;
}

/** 追加写入 JSONL；同一实例的写入按调用顺序串行执行，失败只记日志不影响代理。 */
export class StatsRecorder {
	private readonly filePath: string;
	private readonly logger: StatsLogger | undefined;
	private queue: Promise<void> = Promise.resolve();

	constructor(filePath: string, logger?: StatsLogger) {
		this.filePath = resolve(filePath);
		this.logger = logger;
	}

	record(record: UsageRecord): Promise<void> {
		this.queue = this.queue.then(async () => {
			try {
				await mkdir(dirname(this.filePath), { recursive: true });
				await appendFile(this.filePath, `${JSON.stringify(record)}\n`, {
					encoding: "utf8",
					mode: 0o600,
				});
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				this.logger?.error(`[stats] 写入用量记录失败：${message}`);
			}
		});
		return this.queue;
	}

	flush(): Promise<void> {
		return this.queue;
	}
}
