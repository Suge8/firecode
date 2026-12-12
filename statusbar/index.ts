/**
 * 输入框外壳：状态画进编辑器的上下边框，不再有独立底栏。
 * 上边框：回合火苗与计时、主会话审查进度 | 指挥官；下边框：会话标题 | 模型、上下文、闲置压缩预告。
 */
import {
	type ExtensionAPI,
	type ExtensionContext,
	type KeybindingsManager,
	type MessageStartEvent,
	type Theme,
	type ThemeColor,
} from "@earendil-works/pi-coding-agent";
import type { EditorTheme, TUI } from "@earendil-works/pi-tui";
import { type BusyView, IDLE, type ReviewProgress, watchBusy } from "../busy.js";
import { HEAT_COLORS, SETTLE_MS, flame, onFrame, paint, phaseOf, reviewMark, settleMark, settling } from "../flame.js";
import { formatDuration, formatModelName, formatTokens } from "../format.js";
import { type BranchEntry, latestTurnRecord, OUTCOME_TEXT, roundTexts, type TurnRecord, watchRoundRecorded } from "../round.js";
import { ReviewEditor, reviewable } from "../review/ui.js";
import { STATUS_KEYS } from "../status-keys.js";
import { msg } from "./messages.js";
import { type BottomParts, type TopParts, bottomBorder, topBorder } from "./render.js";
import { displayTitle, promptRename } from "./title.js";

/** 上下文占用的分级色：低占用保持灰色，接近既有阈值才警告。 */
const contextColor = (percent: number | null | undefined): ThemeColor =>
	percent == null ? "muted" : percent >= 75 ? "error" : percent >= 50 ? "warning" : "dim";

const THINKING_COLORS: Record<string, ThemeColor> = {
	off: "thinkingOff",
	minimal: "thinkingMinimal",
	low: "thinkingLow",
	medium: "thinkingMedium",
	high: "thinkingHigh",
	xhigh: "thinkingXhigh",
	max: "thinkingMax",
};

/** 外壳要展示的全部运行状态；事件写入，编辑器每次绘制只读。 */
class Shell {
	title = msg.newSession;
	/** busy.ts 的会话进行中快照：起点、指挥官是否在跑、在飞子代理数、审查进度访问器。 */
	busy: BusyView = IDLE;
	/**
	 * 最近一轮的落定事实（分支轮记录按与摘要行同一条规则合成）与落定时刻，留到下一轮开始。
	 * 只在轮记录写入、开会话、切分支时算一次，绘制只读它：读分支是整条回溯。at 为空是开会话时恢复的，不播落定过渡。
	 */
	settled: { record: TurnRecord; at?: number } | undefined;
	statuses: () => ReadonlyMap<string, string> = () => new Map();
	theme: Theme | undefined;
	requestRender = () => {};
	private stopClock: (() => void) | undefined;

	/** 时钟只在有动效要播时订阅：会话进行中（含审查）或落定过渡。 */
	syncClock(): void {
		const need = this.busy.busy || (this.settled?.at !== undefined && settling(Date.now() - this.settled.at));
		if (need && !this.stopClock) this.stopClock = onFrame(() => { this.syncClock(); this.requestRender(); });
		if (!need && this.stopClock) { this.stopClock(); this.stopClock = undefined; }
	}

	dispose(): void {
		this.stopClock?.();
		this.stopClock = undefined;
		this.requestRender = () => {};
		this.busy = IDLE;
		this.settled = undefined;
	}

	sync(view: BusyView): void {
		this.busy = view;
		if (view.busy) this.settled = undefined;
	}

	showRecord(branch: readonly BranchEntry[], at?: number): void {
		if (this.busy.busy) return;
		const record = latestTurnRecord(branch);
		this.settled = record && { record, at };
	}

	private readonly fg = (color: Parameters<Theme["fg"]>[0], text: string): string => this.theme?.fg(color, text) ?? text;

	top(): TopParts {
		const { busy, settled } = this;
		const status = (key: string) => this.statuses().get(key) ?? "";
		const parts: TopParts = {
			mark: "", word: "", line: "", elapsed: "", review: [], glow: 0,
			master: status(STATUS_KEYS.master),
		};
		if (busy.since !== undefined) {
			parts.mark = flame(3, phaseOf(0));
			const word = activityWord(busy);
			parts.word = word && this.fg("text", word);
			// 进展行只说指挥官自己的回合：等子代理与审查期间各有自己的说明。
			const line = busy.agentRunning && !busy.review ? status(STATUS_KEYS.progress) : "";
			parts.line = line && this.fg("text", line);
			parts.elapsed = this.fg("muted", formatDuration(Date.now() - busy.since));
			parts.glow = 1;
		} else if (settled) {
			const { record } = settled;
			const since = settled.at === undefined ? Infinity : Date.now() - settled.at;
			const text = OUTCOME_TEXT[record.round.outcome];
			parts.mark = settleMark(text ? "failed" : "done", since);
			// 与摘要行同一写法：终态字样、耗时、均速之间都是“ · ”；终态字样不随窄屏退让。
			parts.elapsed = [
				...(text ? [this.fg("error", text)] : []),
				...roundTexts(record.round).map((part) => this.fg("muted", part)),
				...record.earlier.map((part) => this.fg("warning", part)),
			].join(this.fg("dim", " · "));
			// 暖光与标记转色同走落定过渡；时钟在过渡结束时退订，渐隐必须在这之前走完，否则最后一帧会定格在半途。
			parts.glow = Math.max(0, 1 - since / SETTLE_MS);
		}
		if (busy.review) parts.review = reviewTiers(busy.review(), (text) => this.fg("error", text));
		return parts;
	}

	bottom(ctx: ExtensionContext, thinking: string): BottomParts {
		const { fg } = this;
		const model = ctx.model;
		const usage = ctx.getContextUsage();
		const window = usage?.contextWindow ?? model?.contextWindow ?? 0;
		const percent = usage?.percent;
		const idle = this.statuses().get(STATUS_KEYS.idleCompaction);
		return {
			title: fg("muted", this.title),
			model: fg("text", formatModelName(model?.id)),
			think: model?.reasoning ? fg(THINKING_COLORS[thinking], `/${thinking}`) : "",
			fast: this.statuses().get(STATUS_KEYS.fast) ?? "",
			percent: fg(contextColor(percent), percent == null ? "?" : `${percent.toFixed(1)}%`),
			capacity: fg("dim", `/${formatTokens(window)}`),
			idle: idle ? fg("muted", idle) : "",
		};
	}
}

/** 进行中的那个词：主会话审查期间（等结论、修复、总结）一律由审查进度说明，不另写词；否则指挥官在跑是“处理中”，再否则是在等子代理，没有在飞子代理就只剩指挥官等补唤醒（“等待续跑”）。 */
function activityWord(busy: BusyView): string {
	if (busy.review) return "";
	if (busy.agentRunning) return msg.working;
	return busy.inFlight > 0 ? msg.waitingWorkers(busy.inFlight) : msg.waitingResume;
}

/** 审查进度的退让档：`审查 第2轮 1/3 · 1 阻断` → 丢阻断数 → 丢票数或阶段，“审查 第N轮”留到最后；字形始终在。 */
function reviewTiers(progress: ReviewProgress | undefined, error: (text: string) => string): string[] {
	const gold = (text: string) => paint(HEAT_COLORS.gold, text);
	const mark = reviewMark(phaseOf(2));
	const head = `${mark} ${gold(msg.review)}`;
	if (!progress) return [head];
	const named = progress.round > 0 ? `${head}${gold(` ${msg.reviewRound(progress.round)}`)}` : head;
	const body = gold(progress.stage === "reviewing" ? `${progress.passed}/${progress.total}` : msg.reviewStage[progress.stage]);
	const blocked = progress.stage === "reviewing" && progress.blocked ? `${gold(" · ")}${error(msg.reviewBlocked(progress.blocked))}` : "";
	const tiers = [`${named} ${body}${blocked}`, `${named} ${body}`, named];
	return tiers.filter((tier, index) => tier !== tiers[index - 1]);
}

class ShellEditor extends ReviewEditor {
	constructor(
		tui: TUI,
		theme: EditorTheme,
		keybindings: KeybindingsManager,
		private readonly shell: Shell,
		private readonly bottomParts: () => BottomParts,
		onRename: () => void,
	) {
		super(tui, theme, keybindings);
		shell.requestRender = () => tui.requestRender();
		this.onAction("app.session.rename", onRename);
	}

	// 输入过长滚动时让位给宿主的“↑ n more”提示。
	protected override renderTopBorder(width: number, hiddenLineCount: number): string {
		return hiddenLineCount > 0
			? super.renderTopBorder(width, hiddenLineCount)
			: topBorder(width, this.shell.top(), this.borderColor);
	}

	protected override renderBottomBorder(width: number, hiddenLineCount: number): string {
		return hiddenLineCount > 0
			? super.renderBottomBorder(width, hiddenLineCount)
			: bottomBorder(width, this.bottomParts(), this.borderColor);
	}
}

export function registerStatusBar(pi: ExtensionAPI): void {
	const shell = new Shell();
	const updateTitle = (ctx: ExtensionContext, incoming?: MessageStartEvent["message"]) => {
		shell.title = displayTitle(ctx, incoming);
		shell.requestRender();
	};
	pi.on("message_start", (event, ctx) => {
		if (event.message.role === "user") updateTitle(ctx, event.message);
	});
	pi.on("session_info_changed", (_event, ctx) => updateTitle(ctx));
	watchBusy(pi, {
		onChange: (view) => {
			shell.sync(view);
			shell.syncClock();
			shell.requestRender();
		},
	});
	let branch: () => readonly BranchEntry[] = () => [];
	/**
	 * 落定态只在三个时点算一次并存下，绘制只读（读分支是整条回溯，不能放进每次按键重绘）：轮记录写入后的发布、
	 * session_start（重开会话直接显示上一轮，不播落定过渡）、session_tree。不取歇下边沿：那一刻记录未必已写进分支，订阅顺序不定。
	 */
	const showRecord = (at?: number) => {
		shell.showRecord(branch(), at);
		shell.syncClock();
		shell.requestRender();
	};
	watchRoundRecorded(pi, () => showRecord(Date.now()));
	pi.on("session_tree", (_event, ctx) => {
		updateTitle(ctx);
		showRecord();
	});
	pi.on("session_start", (_event, ctx) => {
		updateTitle(ctx);
		branch = () => ctx.sessionManager.getBranch();
		showRecord();
		// 宿主内嵌的 Working 指示由外壳的火苗取代，可见性只在这里管理。
		ctx.ui.setWorkingVisible(false);
		// 独立底栏 0 行；借它拿到状态订阅与主题。
		ctx.ui.setFooter((_tui, theme, footerData) => {
			shell.theme = theme;
			shell.statuses = () => footerData.getExtensionStatuses();
			return { dispose() {}, invalidate() {}, render: () => [] };
		});
		ctx.ui.setEditorComponent(reviewable((tui, theme, keybindings) =>
			new ShellEditor(tui, theme, keybindings, shell, () => shell.bottom(ctx, pi.getThinkingLevel()),
				() => void promptRename(pi, ctx))));
	});
	pi.on("thinking_level_select", () => shell.requestRender());
	pi.on("model_select", () => shell.requestRender());
	pi.on("session_shutdown", (_event, ctx) => {
		shell.dispose();
		ctx.ui.setFooter(undefined);
		ctx.ui.setEditorComponent(undefined);
	});
}
