import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import {
	localDay,
	parseUsageRecord,
	readUsageRecords,
	StatsRecorder,
	summarizeUsage,
	type UsageRecord,
} from "../src/stats.ts";
import type { NormalizedUsage } from "../src/usage.ts";

async function tempDir(t: TestContext): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "ocproxy-stats-test-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

function makeUsage(overrides: Partial<NormalizedUsage> = {}): NormalizedUsage {
	return {
		uncachedInput: 100,
		output: 50,
		reasoning: 10,
		cacheRead: 200,
		cacheWrite: 0,
		cacheWrite5m: 0,
		cacheWrite1h: 0,
		total: 350,
		cost: 0,
		listCost: 0.01,
		allowance: 0.02,
		estimated: false,
		billingSource: "go",
		source: "opencode",
		...overrides,
	};
}

function makeRecord(overrides: Partial<UsageRecord> = {}): UsageRecord {
	return {
		ts: "2026-12-29T04:00:00.000Z",
		day: "2026-12-29",
		tool: "web-tool",
		keyMask: "sk-ocproxy-…abcd",
		model: "glm-5.3",
		api: "openai",
		stream: false,
		status: 200,
		ok: true,
		aborted: false,
		durationMs: 500,
		usage: makeUsage(),
		...overrides,
	};
}

test("summarizeUsage 按工具 key、模型、日期汇总请求与 tokens", () => {
	const usageB = makeUsage({
		uncachedInput: 50,
		output: 20,
		reasoning: 5,
		cacheRead: 100,
		cacheWrite: 30,
		cacheWrite5m: 10,
		cacheWrite1h: 20,
		total: 200,
		cost: 0.5,
		listCost: 1,
		allowance: 0.2,
	});
	const records = [
		makeRecord(),
		makeRecord({ usage: usageB }),
		makeRecord({ status: 500, ok: false, usage: null }),
		makeRecord({
			tool: "other-tool",
			keyMask: "sk-ocproxy-…ef01",
			model: "kimi-k3",
			day: "2026-12-28",
		}),
		makeRecord({
			day: "2026-12-26",
			status: null,
			ok: false,
			aborted: true,
			usage: null,
		}),
	];
	const summary = summarizeUsage(records, {
		now: new Date(2026, 11, 29, 12),
	});
	const totals = summary.totals;
	assert.equal(totals.requests, 5);
	assert.equal(totals.ok, 3);
	assert.equal(totals.failed, 1);
	assert.equal(totals.aborted, 1);
	assert.equal(totals.usageRequests, 3);
	assert.equal(totals.cacheHitRequests, 3);
	assert.equal(totals.uncachedInput, 250);
	assert.equal(totals.output, 120);
	assert.equal(totals.reasoning, 25);
	assert.equal(totals.cacheRead, 500);
	assert.equal(totals.cacheWrite, 30);
	assert.equal(totals.cacheWrite5m, 10);
	assert.equal(totals.cacheWrite1h, 20);
	assert.equal(totals.total, 900);
	assert.equal(totals.costKnownRequests, 3);
	assert.equal(totals.cost, 0.5);
	assert.equal(totals.listCost, 1.02);
	assert.equal(totals.allowance, 0.24);
	assert.ok(
		totals.cacheHitRate !== null &&
			Math.abs(totals.cacheHitRate - 500 / 780) < 1e-9,
	);

	assert.equal(summary.byKey.length, 2);
	assert.equal(summary.byKey[0].tool, "web-tool");
	assert.equal(summary.byKey[0].keyMask, "sk-ocproxy-…abcd");
	assert.equal(summary.byKey[0].requests, 4);
	assert.equal(summary.byKey[0].ok, 2);
	assert.equal(summary.byKey[0].failed, 1);
	assert.equal(summary.byKey[0].aborted, 1);
	assert.equal(summary.byKey[0].usageRequests, 2);
	assert.equal(summary.byKey[0].total, 550);
	assert.equal(summary.byKey[0].cost, 0.5);
	assert.equal(summary.byKey[1].tool, "other-tool");
	assert.equal(summary.byKey[1].requests, 1);
	assert.equal(summary.byModel[0].key, "glm-5.3");
	assert.equal(summary.byModel[0].requests, 4);
	assert.equal(summary.byModel[1].key, "kimi-k3");
	assert.deepEqual(
		summary.byDay.map((group) => group.key),
		["2026-12-26", "2026-12-28", "2026-12-29"],
	);
	assert.equal(summary.byDay[2].requests, 3);
});

test("summarizeUsage 支持 days 与 tool/keyMask 过滤", () => {
	const records = [
		makeRecord({ day: "2026-12-27", ts: "2026-12-27T04:00:00.000Z" }),
		makeRecord({ day: "2026-12-28", ts: "2026-12-28T04:00:00.000Z" }),
		makeRecord({ day: "2026-12-29", ts: "2026-12-29T04:00:00.000Z" }),
		makeRecord({
			tool: "other-tool",
			keyMask: "sk-ocproxy-…ef01",
			day: "2026-12-29",
			ts: "2026-12-29T05:00:00.000Z",
		}),
	];
	const now = new Date(2026, 11, 29, 12);

	const lastTwoDays = summarizeUsage(records, { days: 2, now });
	assert.deepEqual(
		lastTwoDays.byDay.map((group) => group.key),
		["2026-12-28", "2026-12-29"],
	);
	assert.equal(lastTwoDays.totals.requests, 3);

	const today = summarizeUsage(records, { days: 1, now });
	assert.equal(today.totals.requests, 2);

	const byName = summarizeUsage(records, { tool: "web-tool", now });
	assert.equal(byName.totals.requests, 3);
	assert.equal(byName.byKey.length, 1);

	const byMask = summarizeUsage(records, {
		tool: "sk-ocproxy-…ef01",
		now,
	});
	assert.equal(byMask.totals.requests, 1);
	assert.equal(byMask.byKey[0].tool, "other-tool");

	const none = summarizeUsage(records, { tool: "missing", now });
	assert.equal(none.totals.requests, 0);
	assert.equal(none.totals.cacheHitRate, null);
	assert.deepEqual(none.byKey, []);
});

test("summarizeUsage 对空记录返回零值", () => {
	const summary = summarizeUsage([]);
	assert.equal(summary.totals.requests, 0);
	assert.equal(summary.totals.cacheHitRate, null);
	assert.deepEqual(summary.byKey, []);
	assert.deepEqual(summary.byModel, []);
	assert.deepEqual(summary.byDay, []);
});

test("localDay 按本地日期格式化并补零", () => {
	assert.equal(localDay(new Date(2026, 0, 5, 12)), "2026-01-05");
	assert.equal(localDay(new Date(2026, 11, 29, 0)), "2026-12-29");
});

test("readUsageRecords 跳过空行和损坏行，缺失文件返回空数组", async (t) => {
	const dir = await tempDir(t);
	const file = join(dir, "usage.jsonl");
	await writeFile(
		file,
		`${JSON.stringify(makeRecord())}\n\nnot-json\n${JSON.stringify(makeRecord({ tool: "second-tool", keyMask: "sk-ocproxy-…ef01" }))}\n`,
		"utf8",
	);
	const records = await readUsageRecords(file);
	assert.equal(records.length, 2);
	assert.equal(records[0].tool, "web-tool");
	assert.equal(records[1].tool, "second-tool");
	assert.deepEqual(await readUsageRecords(join(dir, "missing.jsonl")), []);
});

test("parseUsageRecord 校验最少字段并在缺失 day 时从 ts 推导", () => {
	assert.equal(parseUsageRecord(null), null);
	assert.equal(parseUsageRecord({ ts: "bad-date", tool: "x" }), null);
	assert.equal(parseUsageRecord({ ts: "2026-12-29T04:00:00.000Z" }), null);
	const localNoon = new Date(2026, 11, 29, 12).toISOString();
	const parsed = parseUsageRecord({
		ts: localNoon,
		tool: "web-tool",
		usage: null,
	});
	assert.ok(parsed);
	assert.equal(parsed.day, "2026-12-29");
	assert.equal(parsed.status, null);
	assert.equal(parsed.usage, null);
});

test("StatsRecorder 创建目录、串行追加 JSONL 并可读回", async (t) => {
	const dir = await tempDir(t);
	const file = join(dir, "nested", "usage.jsonl");
	const recorder = new StatsRecorder(file);
	const first = makeRecord();
	const second = makeRecord({
		tool: "second-tool",
		keyMask: "sk-ocproxy-…ef01",
		usage: null,
		status: 429,
		ok: false,
	});
	await Promise.all([recorder.record(first), recorder.record(second)]);
	await recorder.flush();
	const text = await readFile(file, "utf8");
	assert.ok(text.endsWith("\n"));
	assert.equal(text.trim().split("\n").length, 2);
	const records = await readUsageRecords(file);
	assert.equal(records.length, 2);
	assert.equal(records[0].tool, "web-tool");
	assert.equal(records[1].tool, "second-tool");
	assert.equal(records[1].usage, null);
});
