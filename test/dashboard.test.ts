import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { renderToString } from "ink";
import { createElement } from "react";

import { StatusDashboard, StatusView } from "../src/dashboard.ts";
import { summarizeUsage, type UsageRecord } from "../src/stats.ts";

const usage = {
	uncachedInput: 1200,
	output: 300,
	reasoning: 120,
	cacheRead: 8000,
	cacheWrite: 30,
	cacheWrite5m: 10,
	cacheWrite1h: 20,
	total: 9530,
	cost: 0.00412,
	listCost: 0.00412,
	allowance: 0.01,
	estimated: false,
	billingSource: "go",
	source: "opencode" as const,
};

const baseRecord: UsageRecord = {
	ts: "2026-12-29T10:32:10.000Z",
	day: "2026-12-29",
	tool: "web-tool",
	keyMask: "sk-ocproxy-…abcd",
	model: "glm-5.3",
	api: "openai",
	stream: true,
	status: 200,
	ok: true,
	aborted: false,
	durationMs: 842,
	usage,
};

const options = {
	title: "opencode-local-proxy 0.1.0",
	url: "http://127.0.0.1:8787",
	upstream: "https://opencode.ai/inference/go",
	configPath: "D:\\mine\\workspace\\opencode-local-proxy\\config.json",
	toolsTotal: 1,
	toolsEnabled: 1,
	statsEnabled: true,
	statsFile: "data/usage.jsonl",
	envLabel: null,
	notice: null,
	refreshMs: 1000,
};

function render(optionsOverride: {
	summary: ReturnType<typeof summarizeUsage> | null;
	recent: UsageRecord[];
	errors?: string[];
	rows?: number;
	columns?: number;
	spin?: number;
}): string {
	const columns = optionsOverride.columns ?? 120;
	return renderToString(
		createElement(StatusView, {
			options,
			summary: optionsOverride.summary,
			recent: optionsOverride.recent,
			errors: optionsOverride.errors ?? [],
			rows: optionsOverride.rows ?? 40,
			columns,
			spin: optionsOverride.spin ?? 1,
		}),
		{ columns },
	);
}

test("StatusView 在宽终端渲染统计、按 key 汇总与最近请求", () => {
	const summary = summarizeUsage([baseRecord], {
		now: new Date("2026-12-29T12:00:00.000Z"),
	});
	const output = render({
		summary,
		recent: [baseRecord],
		rows: 40,
		columns: 120,
	});
	assert.ok(output.includes("opencode-local-proxy 0.1.0"));
	assert.ok(output.includes("http://127.0.0.1:8787"));
	assert.ok(output.includes("用量总计"));
	assert.ok(output.includes("请求 1 次"));
	assert.ok(output.includes("未缓存输入 1,200"));
	assert.ok(output.includes("缓存读取 8,000"));
	assert.ok(output.includes("缓存写入 30"));
	assert.ok(output.includes("输出 300（推理 120）"));
	assert.ok(output.includes("Token 合计 9,530"));
	assert.ok(output.includes("缓存命中率 86.7%"));
	assert.ok(output.includes("按工具 key"));
	assert.ok(output.includes("web-tool"));
	assert.ok(output.includes("sk-ocproxy-…abcd"));
	assert.ok(output.includes("最近请求"));
	assert.ok(output.includes("glm-5.3"));
	assert.ok(output.includes("$0.00412"));
});

test("StatusView 在窄终端把每个 key 拆成两行，费用与推理不被截断", () => {
	const summary = summarizeUsage([baseRecord], {
		now: new Date("2026-12-29T12:00:00.000Z"),
	});
	const output = render({
		summary,
		recent: [baseRecord],
		rows: 40,
		columns: 100,
	});
	assert.ok(output.includes("web-tool sk-ocproxy-…abcd · 1次 · 未缓存 1,200"));
	assert.ok(
		output.includes("输出 300（推理 120） · 合计 9,530 · 费用 $0.00412"),
	);
});

test("StatusView 在加载中、无记录和错误状态下都能渲染", () => {
	const loading = render({ summary: null, recent: [], rows: 30, columns: 120 });
	assert.ok(loading.includes("正在读取用量统计"));

	const empty = render({
		summary: summarizeUsage([]),
		recent: [],
		rows: 30,
		columns: 120,
	});
	assert.ok(empty.includes("（暂无用量记录）"));

	const errored = render({
		summary: summarizeUsage([baseRecord]),
		recent: [baseRecord],
		errors: ["upstream timeout"],
		rows: 30,
		columns: 120,
	});
	assert.ok(errored.includes("最近错误"));
	assert.ok(errored.includes("upstream timeout"));
});

test("StatusView 的行数受 rows 约束，并限制展示的 key 数量", () => {
	const records = Array.from({ length: 8 }, (_, index) => ({
		...baseRecord,
		tool: `tool-${index}`,
		keyMask: `sk-ocproxy-…${String(index).padStart(4, "0")}`,
	}));
	const summary = summarizeUsage(records, {
		now: new Date("2026-12-29T12:00:00.000Z"),
	});
	const output = render({
		summary,
		recent: records,
		rows: 24,
		columns: 120,
	});
	const lines = output.split("\n");
	assert.ok(lines.length <= 24);
	assert.ok(output.includes("按工具 key（共 8 个，显示前 "));
	assert.ok(output.includes("最近请求（显示最近 "));
});

test("StatusDashboard 在 TTY 输出中渲染并正常退出备用屏幕", async () => {
	const output = new PassThrough();
	Object.assign(output, { columns: 100, rows: 30, isTTY: true });
	let written = "";
	output.on("data", (chunk: Buffer) => {
		written += chunk.toString();
	});
	const dashboard = new StatusDashboard(output, {
		...options,
		statsFile: join(
			tmpdir(),
			`ocproxy-dashboard-missing-${process.pid}-${Date.now()}.jsonl`,
		),
		refreshMs: 50,
	});
	try {
		dashboard.start();
		for (let attempt = 0; attempt < 100; attempt += 1) {
			if (written.includes("用量总计")) break;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		assert.ok(written.includes("用量总计"));
		assert.ok(written.includes("opencode-local-proxy 0.1.0"));
		assert.ok(written.includes("\u001b[?1049h"));
	} finally {
		dashboard.stop();
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	assert.ok(written.includes("\u001b[?1049l"));
});
