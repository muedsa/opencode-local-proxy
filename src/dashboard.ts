import { Box, type Instance, render, Text, type TextProps } from "ink";
import { createElement, type ReactElement, type ReactNode } from "react";

import {
	readUsageRecords,
	summarizeUsage,
	type UsageKeyGroup,
	type UsageRecord,
	type UsageSummary,
} from "./stats.ts";

export interface DashboardOptions {
	title: string;
	url: string;
	upstream: string;
	configPath: string;
	envLabel?: string | null;
	toolsTotal: number;
	toolsEnabled: number;
	statsEnabled: boolean;
	statsFile: string;
	notice?: string | null;
	refreshMs?: number;
}

export interface DashboardOutput {
	write(chunk: string): unknown;
	columns?: number;
	rows?: number;
}

export interface StatusViewProps {
	options: DashboardOptions;
	summary: UsageSummary | null;
	recent: UsageRecord[];
	errors: string[];
	rows?: number;
	columns?: number;
	spin?: number;
}

function formatCount(value: number): string {
	return Math.round(value).toLocaleString("en-US");
}

function formatRate(rate: number | null): string {
	return rate === null ? "—" : `${(rate * 100).toFixed(1)}%`;
}

function formatCost(value: number | null): string {
	if (value === null) return "—";
	if (value === 0) return "$0";
	const digits = Math.abs(value) < 0.001 ? 8 : 6;
	return `$${value.toFixed(digits).replace(/0+$/, "").replace(/\.$/, "")}`;
}

function formatClock(ts: string): string {
	const date = new Date(ts);
	if (Number.isNaN(date.getTime())) return "--:--:--";
	const pad = (value: number): string => String(value).padStart(2, "0");
	return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function formatDuration(durationMs: number): string {
	if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
	return `${(durationMs / 1000).toFixed(2)}s`;
}

function formatKeyRow(group: UsageKeyGroup): string {
	const cost = group.costKnownRequests > 0 ? formatCost(group.cost) : "—";
	return `${group.tool} ${group.keyMask || "—"} · ${formatCount(group.requests)}次·未缓存 ${formatCount(group.uncachedInput)}·缓存读 ${formatCount(group.cacheRead)}·缓存写 ${formatCount(group.cacheWrite)}·输出 ${formatCount(group.output)}·合计 ${formatCount(group.total)}·命中 ${formatRate(group.cacheHitRate)}·${cost}`;
}

function formatKeyRowLines(group: UsageKeyGroup, narrow: boolean): string[] {
	if (!narrow) return [formatKeyRow(group)];
	const cost = group.costKnownRequests > 0 ? formatCost(group.cost) : "—";
	return [
		`${group.tool} ${group.keyMask || "—"} · ${formatCount(group.requests)}次 · 未缓存 ${formatCount(group.uncachedInput)} · 缓存读 ${formatCount(group.cacheRead)} · 缓存写 ${formatCount(group.cacheWrite)} · 命中 ${formatRate(group.cacheHitRate)}`,
		`   输出 ${formatCount(group.output)}（推理 ${formatCount(group.reasoning)}） · 合计 ${formatCount(group.total)} · 费用 ${cost}`,
	];
}

function formatRecentRow(record: UsageRecord): string {
	const status =
		record.status === null
			? record.aborted
				? "ABORT"
				: "—"
			: String(record.status);
	const tokenText = record.usage
		? `${formatCount(record.usage.total)} tok`
		: "—";
	const cacheText =
		record.usage && record.usage.cacheRead > 0
			? `  缓存 ${formatCount(record.usage.cacheRead)}`
			: "";
	return `${formatClock(record.ts)}  ${status}  ${record.tool}  ${record.model ?? "—"}  ${tokenText}${cacheText}  ${formatDuration(record.durationMs)}`;
}

function line(
	content: ReactNode,
	props: TextProps = {},
	key?: string,
): ReactElement {
	return createElement(Text, { ...props, key, wrap: "truncate-end" }, content);
}

const SPINNER_FRAMES = ["◐", "◓", "◑", "◒"];

export function StatusView({
	options,
	summary,
	recent,
	errors,
	rows = 30,
	columns = 120,
	spin = 0,
}: StatusViewProps): ReactElement {
	const maxRows = Math.max(12, rows - 1);
	const errorLines = errors.slice(-2);
	const intervalMs = options.refreshMs ?? 1000;
	const refreshLabel =
		intervalMs >= 1000 && intervalMs % 1000 === 0
			? `${intervalMs / 1000}s`
			: `${intervalMs}ms`;
	const spinner = SPINNER_FRAMES[spin % SPINNER_FRAMES.length] ?? "◐";
	const narrow = columns < 110;
	const keyRowHeight = narrow ? 2 : 1;

	let budget =
		maxRows -
		17 -
		(options.notice ? 1 : 0) -
		(errorLines.length > 0 ? 2 + errorLines.length : 0);
	budget = Math.max(0, budget);

	const keyGroups = summary?.byKey ?? [];
	const recentRecords = summary ? recent : [];
	let keysShown = 0;
	let recentShown = 0;
	let keysPlaceholder = false;
	let recentPlaceholder = false;

	if (summary) {
		if (keyGroups.length === 0) {
			keysPlaceholder = true;
			budget = Math.max(0, budget - 1);
		}
		if (recentRecords.length === 0) {
			recentPlaceholder = true;
			budget = Math.max(0, budget - 1);
		}
		if (recentRecords.length === 0) {
			if (keyGroups.length > 0) {
				keysShown = Math.min(
					keyGroups.length,
					5,
					Math.floor(budget / keyRowHeight),
				);
			}
		} else {
			if (keyGroups.length > 0) {
				keysShown = Math.min(
					keyGroups.length,
					5,
					Math.floor(Math.ceil(budget / 2) / keyRowHeight),
				);
			}
			recentShown = Math.min(
				recentRecords.length,
				5,
				Math.max(0, budget - keysShown * keyRowHeight),
			);
		}
	}

	const children: ReactNode[] = [];
	let lineKey = 0;
	let blankKey = 0;
	const pushLine = (content: ReactNode, props: TextProps = {}): void => {
		children.push(line(content, props, `line-${lineKey}`));
		lineKey += 1;
	};
	const pushBlank = (): void => {
		children.push(
			createElement(Box, {
				key: `blank-${blankKey}`,
				height: 1,
				flexShrink: 0,
			}),
		);
		blankKey += 1;
	};

	children.push(
		createElement(
			Box,
			{ key: "header", justifyContent: "space-between" },
			line(
				createElement(Text, { bold: true, color: "cyan" }, options.title),
				{},
				"title",
			),
			line(
				createElement(
					Text,
					{ color: errorLines.length > 0 ? "red" : "green" },
					`${errorLines.length > 0 ? "▲ 有错误" : "● 运行中"} ${spinner}`,
				),
				{},
				"status",
			),
		),
	);

	pushLine(`监听 ${options.url}  ·  上游 ${options.upstream}`);
	pushLine(
		`工具 ${options.toolsTotal} 个（${options.toolsEnabled} 启用）  ·  统计 ${options.statsEnabled ? options.statsFile : "已禁用"}`,
	);
	pushLine(
		`配置 ${options.configPath}${options.envLabel ? `  ·  环境 ${options.envLabel}` : ""}`,
		{ dimColor: true },
	);
	if (options.notice) {
		pushLine(`注意 ${options.notice}`, { color: "yellow" });
	}

	pushBlank();
	children.push(
		createElement(
			Box,
			{ key: "usage-heading", justifyContent: "space-between" },
			line(
				createElement(Text, { bold: true, color: "green" }, "用量总计"),
				{},
				"usage-title",
			),
			line(`自动刷新 ${refreshLabel}`, { dimColor: true }, "usage-hint"),
		),
	);

	if (summary) {
		const totals = summary.totals;
		pushLine(
			`请求 ${formatCount(totals.requests)} 次  ·  成功 ${formatCount(totals.ok)}  ·  失败 ${formatCount(totals.failed)}  ·  中止 ${formatCount(totals.aborted)}  ·  有 usage ${formatCount(totals.usageRequests)}  ·  命中缓存 ${formatCount(totals.cacheHitRequests)} 次`,
		);
		pushLine(
			`未缓存输入 ${formatCount(totals.uncachedInput)}  ·  缓存读取 ${formatCount(totals.cacheRead)}  ·  缓存写入 ${formatCount(totals.cacheWrite)}（5m ${formatCount(totals.cacheWrite5m)} / 1h ${formatCount(totals.cacheWrite1h)}）`,
		);
		pushLine(
			`输出 ${formatCount(totals.output)}（推理 ${formatCount(totals.reasoning)}）  ·  Token 合计 ${formatCount(totals.total)}  ·  缓存命中率 ${formatRate(totals.cacheHitRate)}`,
		);
		pushLine(
			`费用 ${totals.costKnownRequests > 0 ? formatCost(totals.cost) : "—"}  ·  列表价 ${formatCost(totals.listCost)}  ·  Go 额度 ${formatCost(totals.allowance)}`,
		);

		pushBlank();
		const keysCaption =
			keyGroups.length > keysShown && keyGroups.length > 0
				? `按工具 key（共 ${keyGroups.length} 个，显示前 ${keysShown} 个）`
				: "按工具 key";
		pushLine(createElement(Text, { bold: true, color: "green" }, keysCaption));
		if (keysPlaceholder) {
			pushLine("（暂无用量记录）", { dimColor: true });
		} else {
			for (const group of keyGroups.slice(0, keysShown)) {
				for (const row of formatKeyRowLines(group, narrow)) {
					pushLine(row);
				}
			}
		}

		pushBlank();
		const recentCaption =
			recentRecords.length > recentShown && recentRecords.length > 0
				? `最近请求（显示最近 ${recentShown} 条）`
				: "最近请求";
		pushLine(
			createElement(Text, { bold: true, color: "yellow" }, recentCaption),
		);
		if (recentPlaceholder) {
			pushLine("（暂无）", { dimColor: true });
		} else {
			for (const record of recentRecords.slice(0, recentShown)) {
				pushLine(formatRecentRow(record));
			}
		}
	} else {
		pushLine("正在读取用量统计…", { dimColor: true });
	}

	if (errorLines.length > 0) {
		pushBlank();
		pushLine(createElement(Text, { bold: true, color: "red" }, "最近错误"));
		for (const error of errorLines) {
			pushLine(error, { color: "red" });
		}
	}

	pushLine(
		"按 Ctrl+C 停止  ·  GET /stats 查看完整 JSON  ·  --no-dashboard 切换请求日志模式",
		{ dimColor: true },
	);

	return createElement(
		Box,
		{
			flexDirection: "column",
			borderStyle: "round",
			borderColor: "cyan",
			paddingX: 1,
			height: maxRows,
			overflow: "hidden",
		},
		...children,
	);
}

/** 运行中的状态面板：定时读取用量文件，用 Ink 重绘同一块区域。 */
export class StatusDashboard {
	private readonly output: DashboardOutput;
	private readonly options: DashboardOptions;
	private readonly refreshMs: number;
	private instance: Instance | null = null;
	private timer: ReturnType<typeof setInterval> | null = null;
	private summary: UsageSummary | null = null;
	private recent: UsageRecord[] = [];
	private errors: string[] = [];
	private spin = 0;
	private loading = false;
	private stopped = true;

	constructor(output: DashboardOutput, options: DashboardOptions) {
		this.output = output;
		this.options = options;
		this.refreshMs = options.refreshMs ?? 1000;
	}

	addError(message: string): void {
		const text = message.trim();
		if (!text) return;
		if (this.errors.at(-1) === text) return;
		this.errors.push(text);
		if (this.errors.length > 3) this.errors.shift();
	}

	start(): void {
		if (this.instance !== null) return;
		this.stopped = false;
		this.output.write("\x1b[?1049h\x1b[2J\x1b[H\x1b[?25l");
		try {
			this.instance = render(this.view(), {
				stdout: this.output as unknown as NodeJS.WriteStream,
				exitOnCtrlC: false,
				patchConsole: false,
				maxFps: 10,
			});
		} catch (error) {
			this.stopped = true;
			this.output.write("\x1b[?25h\x1b[?1049l");
			throw error;
		}
		this.timer = setInterval(() => {
			void this.refresh();
		}, this.refreshMs);
		this.timer.unref?.();
		void this.refresh();
	}

	private view(): ReactElement {
		return createElement(StatusView, {
			options: { ...this.options, refreshMs: this.refreshMs },
			summary: this.summary,
			recent: this.recent,
			errors: this.errors,
			rows: this.output.rows,
			columns: this.output.columns,
			spin: this.spin,
		});
	}

	async refresh(): Promise<void> {
		if (this.stopped || this.loading) return;
		this.loading = true;
		let errorMessage: string | null = null;
		try {
			const records = await readUsageRecords(this.options.statsFile);
			this.summary = summarizeUsage(records);
			this.recent = records.slice(-5).reverse();
		} catch (err) {
			errorMessage = err instanceof Error ? err.message : String(err);
		} finally {
			this.loading = false;
		}
		if (this.stopped) return;
		if (errorMessage !== null) {
			this.addError(`读取用量统计失败：${errorMessage}`);
		}
		this.spin = (this.spin + 1) % SPINNER_FRAMES.length;
		this.instance?.rerender(this.view());
	}

	stop(): void {
		if (this.timer !== null) {
			clearInterval(this.timer);
			this.timer = null;
		}
		if (this.stopped) return;
		this.stopped = true;
		this.instance?.unmount();
		this.instance = null;
		this.output.write("\x1b[?25h\x1b[?1049l");
	}
}
