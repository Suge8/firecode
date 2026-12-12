/**
 * 一场 /fire-review 的执行器：领域状态只活在纯 reducer（state.ts）里，本文件是唯一执行副作用的地方
 * （起审查会话、投递反馈、发卡、持久化、占用信号、界面接管、总体看门狗），会话结果一律回灌成事件交给 reducer。
 *
 * 迁移是同步的：dispatch 把事件放进收件箱，若已有迁移在跑（效果里又触发了事件）就留给外层循环依次处理，
 * 所以没有异步队列，也没有“等队列排空”的需要。所有终止路径（reducer 收尾、持久化失败、会话离开）都汇到 release()。
 */
import type { AgentSettledEvent, ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { OCCUPANCY_CHANNEL, type ReviewProgress, type ReviewStage } from "../busy.js";
import { type ModelChain, type ReviewConfig } from "../config.js";
import { deliver, wrapEnvelope } from "../deliver.js";
import { readPrompt } from "../i18n.js";
import { routePause } from "../model-route.js";
import { runAdvisor } from "./advisor.js";
import { buildCard, CARD_TYPE } from "./card.js";
import type { CheckpointWriter } from "./checkpoint.js";
import { buildEvidence } from "./evidence.js";
import { msg } from "./messages.js";
import { buildAdvisorPrompt, buildFixFeedback, buildReviewPrompt, buildSummaryPrompt, type PromptLayers } from "./prompt.js";
import { runReviewer } from "./reviewer.js";
import type { InProcessSessionPool } from "../spawn.js";
import type { ReviewModelConfig } from "./session.js";
import {
	type CardData,
	findingsOf,
	isActive,
	type Phase,
	type ReviewEffect,
	type ReviewEvent,
	type ReviewerResult,
	type ReviewerSlot,
	type ReviewState,
	reduce,
	resultsOf,
	roundText,
	isRepairTurn,
	summaryKindOf,
} from "./state.js";
import { ReviewUi } from "./ui.js";

/** 顾问看的需求证据只要锚点与最近几步：它核实的是发现，不重做全量审查。 */
const ADVISOR_EVIDENCE_TOKENS = 6_000;

const PROMPTS = new URL("./prompts/", import.meta.url);
/** 审查者的提示词 = 立场（审查找缺陷 / 验收证明完成）+ 共用的证据规则、多轮收敛与输出契约：契约只有一份，解析它的代码在 reviewer.ts。 */
const CONTRACT_PROMPT = readPrompt(PROMPTS, "contract");
const REVIEW_PROMPT = readPrompt(PROMPTS, "review") + CONTRACT_PROMPT;
const ACCEPT_PROMPT = readPrompt(PROMPTS, "accept") + CONTRACT_PROMPT;
const ADVISOR_PROMPT = readPrompt(PROMPTS, "advisor");

/** 总体超时：maxRounds 轮 × 每轮 2 倍单进程超时，最低 30 分钟。 */
function overallTimeoutMs(config: ReviewConfig) {
	return Math.max(30 * 60_000, config.maxRounds * config.timeoutMinutes * 2 * 60_000);
}

export interface RunHost {
	readonly pi: ExtensionAPI;
	readonly pool: InProcessSessionPool;
	/** 这场审查已收尾：宿主侧不再持有它。 */
	ended(run: Run): void;
}

/** 在途的审查者/顾问任务；执行模型 agent_start 必须 await 它退出后才能继续。 */
interface Action {
	/** 本运行时已启动的阶段；reload 后新 Run 会重启被中断的审查会话。 */
	key: string;
	abort: AbortController;
	done: Promise<void>;
}

const STAGE: Partial<Record<Phase, ReviewStage>> = {
	queued: "queued", reviewing: "reviewing", needs_fix: "advisor", awaiting_fix: "fixing", summarizing: "summarizing",
};

export function errorText(error: unknown) {
	return error instanceof Error ? error.message : String(error);
}

export class Run {
	state: ReviewState;
	ctx: ExtensionContext;
	private readonly pi: ExtensionAPI;
	/** 终止时中止：投递中的唤起、新工作的启动都以它为准。 */
	private readonly lifetime = new AbortController();
	private readonly ui = new ReviewUi();
	private readonly inbox: ReviewEvent[] = [];
	private action: Action | undefined;
	private watchdog: ReturnType<typeof setTimeout> | undefined;
	private draining = false;
	private delivering = false;
	private occupied = false;
	private released = false;

	constructor(
		private readonly host: RunHost,
		ctx: ExtensionContext,
		private readonly config: ReviewConfig,
		state: ReviewState,
		private readonly writer: CheckpointWriter,
	) {
		this.pi = host.pi;
		this.ctx = ctx;
		this.state = state;
	}

	get active(): boolean {
		return isActive(this.state);
	}

	/** 命令入口：只提出排队请求；真正开审统一经 advance 的 idle 门。 */
	start(focus: string, acceptance: boolean): void {
		this.armWatchdog();
		this.dispatch({ type: "START", focus, acceptance });
	}

	/** 会话恢复：只更新持久状态并提出推进请求，绝不在 session_start handler 内起任何工作。 */
	resume(): void {
		this.syncOccupancy();
		this.syncUi();
		this.armWatchdog();
		this.dispatch({ type: "RECOVER" });
	}

	dispatch(event: ReviewEvent): void {
		if (this.released) return;
		this.inbox.push(event);
		if (this.draining) return;
		this.draining = true;
		try {
			for (let next = this.inbox.shift(); next; next = this.inbox.shift()) this.step(next);
		} finally {
			this.draining = false;
		}
	}

	private step(event: ReviewEvent): void {
		const { state, effects } = reduce(this.state, event, this.config, Date.now());
		if (state !== this.state) {
			this.state = state;
			// 持久化失败不能当成功继续：否则会拿不一致的状态去起会话、投反馈，重启后又从旧 checkpoint 恢复，重现幽灵审查与重复反馈。
			if (!this.persist()) return;
			this.syncOccupancy();
			this.syncUi();
		}
		for (const effect of effects) this.execute(effect);
		if (!this.active) this.release();
	}

	private execute(effect: ReviewEffect): void {
		if (effect.kind === "advance") return this.advance(this.ctx);
		if (effect.kind === "notify_cancelled") return this.notify(msg.notify.cancelled, "info");
		if (effect.kind === "notify_summary_skipped") return this.notify(msg.notify.summarySkipped, "info");
		// 发卡只是展示，失败不能吞掉同一迁移里的推进请求。
		try {
			this.sendCard(effect.card);
		} catch (error) {
			this.notify(msg.notify.stepFailed(errorText(error)), "warning");
		}
	}

	// ---- 终止 ----

	/** 所有终止路径的唯一出口，幂等：中止在途工作与投递、停看门狗、放占用、还界面。 */
	release(): void {
		if (this.released) return;
		this.released = true;
		this.lifetime.abort();
		this.action?.abort.abort();
		clearTimeout(this.watchdog);
		this.setOccupancy(false);
		this.ui.clear(this.ctx);
		this.host.ended(this);
	}

	/** 返回是否已可靠落盘；失败即收口：通知、尽力补写终态（否则重启会把磁盘上的活动 checkpoint 恢复成幽灵审查）、释放。 */
	private persist(): boolean {
		try {
			this.writer.write(this.state);
			return true;
		} catch (error) {
			this.notify(msg.notify.checkpointWriteFailed(errorText(error)), "error");
			try {
				this.writer.seal(this.state);
			} catch {
				this.notify(msg.notify.cannotSeal, "warning");
			}
			this.release();
			return false;
		}
	}

	/** 会话离开当前运行时：取消并等待审查会话退出，quit 落终态，其余保留 checkpoint 给新运行时恢复。 */
	async shutdown(reason: "quit" | "reload" | "new" | "resume" | "fork", ctx: ExtensionContext): Promise<void> {
		this.ctx = ctx;
		this.lifetime.abort();
		this.action?.abort.abort();
		await this.action?.done;
		if (reason === "quit") this.dispatch({ type: "CANCEL", reason: "shutdown" });
		this.release();
	}

	private armWatchdog(): void {
		const elapsed = this.state.startedAt ? Math.max(0, Date.now() - this.state.startedAt) : 0;
		const remaining = Math.max(0, overallTimeoutMs(this.config) - elapsed);
		if (remaining === 0) return this.dispatch({ type: "TIMEOUT" });
		this.watchdog = setTimeout(() => this.dispatch({ type: "TIMEOUT" }), remaining);
		this.watchdog.unref?.();
	}

	// ---- 宿主事件 ----

	/** 其他扩展可在我们排队后异步触发执行模型。agent_start 是宿主提供的硬边界：宿主会 await 本 handler，
	 * 所以先 abort 并等所有审查会话真正退出（dispose 时审查者的 bash 子进程随中止被杀），再允许模型 turn_start。 */
	async agentStarted(): Promise<void> {
		const action = this.action;
		if (!action) return;
		action.abort.abort();
		await action.done;
	}

	/** 自动重试和续跑结束后，依据当前分支上的最终回复判定结局。 */
	agentSettled(event: AgentSettledEvent, ctx: ExtensionContext): void {
		const { state } = this;
		if ((state.phase === "summarizing" || state.phase === "awaiting_fix") && state.turn === "running") {
			const assistant = ctx.sessionManager.getBranch().findLast((entry) => entry.type === "message" && entry.message.role === "assistant");
			if (event.aborted || !isRepairTurn(state)) this.dispatch({ type: "TURN_ENDED", aborted: event.aborted });
			else if (assistant?.type === "message" && assistant.message.role === "assistant" && assistant.message.stopReason === "error")
				// 执行模型链暂时整条不可用（瞬时故障）时带上恢复时刻：Master 到时续审，而不是报审查未完成。
				this.dispatch({ type: "INFRASTRUCTURE_ERROR", details: assistant.message.errorMessage || msg.outcome.error, retry: routePause(ctx.model) });
			else this.dispatch({ type: "TURN_ENDED", aborted: false });
		}
		this.advance(ctx);
	}

	/** 推进的唯一入口：所有启动工作的路径都经过这道 idle 门；正确性另由 agentStarted 的同步停审互锁保证。 */
	advance(ctx: ExtensionContext): void {
		if (this.released || this.lifetime.signal.aborted || !ctx.isIdle() || ctx.hasPendingMessages()) return;
		this.ctx = ctx;
		const { state } = this;
		switch (state.phase) {
			case "queued":
				return this.dispatch({ type: "ADVANCE" });
			case "reviewing":
				return this.startAction(`review:${state.round}`, (signal) => this.reviewRound(signal));
			case "needs_fix":
				return this.startAction(`advisor:${state.round}`, (signal) => this.consultAdvisor(signal));
			case "summarizing":
				if (state.turn === "pending") void this.deliverTurn(this.summaryPrompt());
				return;
			case "awaiting_fix":
				if (state.turn === "done") return this.dispatch({ type: "ADVANCE" });
				if (state.turn === "pending") void this.deliverTurn(this.feedbackPrompt());
				return;
		}
	}

	/** 对外中止整场审查（CANCEL_REVIEW_COMMAND）：与 esc 取消同一事件，但顾问阶段也整场取消，不只是跳过咨询。 */
	cancel(): void {
		this.dispatch({ type: "CANCEL", reason: "user" });
	}

	/** 界面上的 esc：顾问阶段只跳过本次咨询，其余取消整场审查。 */
	private cancelByUser(): void {
		if (this.state.phase !== "needs_fix") return this.dispatch({ type: "CANCEL", reason: "user" });
		const action = this.action;
		action?.abort.abort();
		void (action?.done ?? Promise.resolve()).then(() => this.dispatch({ type: "ADVISOR_SKIPPED" }));
	}

	// ---- 工作 ----

	private startAction(key: string, work: (signal: AbortSignal) => Promise<void>): void {
		if (this.action?.key === key) return;
		const abort = new AbortController();
		const done: Promise<void> = work(abort.signal)
			.catch((error) => {
				if (!abort.signal.aborted) this.dispatch({ type: "INFRASTRUCTURE_ERROR", details: msg.failure.reviewerSession(errorText(error)) });
			})
			.finally(() => {
				if (this.action?.done === done) this.action = undefined;
			});
		this.action = { key, abort, done };
	}

	private modelConfig(models: ModelChain, kind: "firecode-reviewer" | "firecode-advisor"): ReviewModelConfig {
		const config = { models, tools: this.config.tools, timeoutMs: this.config.timeoutMinutes * 60_000 };
		// Pi 1.8 起扩展可向所属会话追加独立用量。审查者与顾问只有内存会话，普通子代理已有自己的会话文件。
		if (!("appendUsage" in this.pi) || typeof this.pi.appendUsage !== "function") return config;
		const appendUsage = this.pi.appendUsage.bind(this.pi);
		return {
			...config,
			recordUsage: ({ provider, model, responseModel, usage }) => {
				if (!usage.totalTokens && !usage.cost.total) return;
				try {
					appendUsage({ kind, provider, model: responseModel ?? model, usage });
				} catch (error) {
					const warning = msg.notify.usageWriteFailed(errorText(error));
					if (this.ctx.hasUI) this.ctx.ui.notify(warning, "warning");
					else console.error(warning);
				}
			},
		};
	}

	/** 开审那一刻取会话分支快照构造 prompt，所有审查者共用同一 prompt。 */
	private async reviewRound(signal: AbortSignal): Promise<void> {
		const { state } = this;
		if (state.phase !== "reviewing") return;
		const evidence = buildEvidence(this.sessionEntries(), { sessionFile: this.ctx.sessionManager.getSessionFile() });
		const prompt = buildReviewPrompt(state.acceptance ? ACCEPT_PROMPT : REVIEW_PROMPT, {
			scope: msg.command.scope,
			focus: state.focus,
			acceptance: state.acceptance,
			evidence,
			history: state.history,
			round: state.round,
		});
		await Promise.all(state.slots.map((slot, index) => (slot.result ? undefined : this.review(index, slot, prompt, signal))));
	}

	/** history 只含本场审查的轮（新一场从空开始，reload 从轮记录补回）；偏好取该席位最近一次给出结论的模型，中间轮缺席不丢。 */
	private async review(index: number, _slot: ReviewerSlot, prompt: PromptLayers, signal: AbortSignal): Promise<void> {
		const lastVoter = this.state.history.findLast((round) => round.reviewers.some((item) => item.index === index && item.status !== "error"))
			?.reviewers.find((item) => item.index === index)?.model;
		const result = await runReviewer({ index, config: this.modelConfig(this.config.reviewers[index], "firecode-reviewer"), prompt, cwd: this.ctx.cwd, signal, pool: this.host.pool, lastVoter });
		if (!signal.aborted) this.dispatch({ type: "REVIEWER_SETTLED", index, result });
	}

	/** 顾问不可用不终止审查：跳过咨询，带着本轮发现继续修复，并发一张可见的卡说明。 */
	private async consultAdvisor(signal: AbortSignal): Promise<void> {
		const { state } = this;
		if (state.phase !== "needs_fix") return;
		try {
			const prompt = buildAdvisorPrompt(ADVISOR_PROMPT, {
				focus: state.focus,
				acceptance: state.acceptance,
				requirement: buildEvidence(this.sessionEntries(), { budgetTokens: ADVISOR_EVIDENCE_TOKENS, sessionFile: this.ctx.sessionManager.getSessionFile() }),
				details: findingsOf(state.voters),
				history: state.history,
				round: state.round,
			});
			const result = await runAdvisor({ config: this.modelConfig(this.config.advisor, "firecode-advisor"), prompt, cwd: this.ctx.cwd, signal, pool: this.host.pool });
			if (!signal.aborted) this.dispatch({ type: "ADVISOR_SETTLED", result });
		} catch (error) {
			if (!signal.aborted) this.dispatch({ type: "ADVISOR_SKIPPED", message: errorText(error) });
		}
	}

	private feedbackPrompt(): string {
		const last = this.state.history.at(-1);
		return buildFixFeedback({ details: last ? roundText(last) : "", advisor: last?.advisor ?? null });
	}

	private summaryPrompt(): string {
		const last = this.state.history.at(-1);
		return buildSummaryPrompt({ kind: summaryKindOf(last), rounds: this.state.history.length, material: last ? roundText(last) : "" });
	}

	/**
	 * 修复反馈与总结提示经统一投递入口（deliver.ts），回合照常经过 before_agent_start；
	 * deliver resolve 即消息已进入回合，pending → running 由它推进，没有计时器；reload 从 pending 重投。delivering 防止等待期间重复投递。
	 * 只做总结的回合是尽力而非必须：投递抛错就静默收尾（裁决与结果卡已落地）；改代码的回合投递抛错按故障收尾。
	 */
	private async deliverTurn(content: string): Promise<void> {
		if (this.delivering) return;
		this.delivering = true;
		const { signal } = this.lifetime;
		try {
			await deliver(this.pi, this.ctx, { customType: CARD_TYPE, content }, signal);
			this.dispatch({ type: "TURN_STARTED" });
		} catch (error) {
			if (signal.aborted) return;
			this.notify(msg.notify.stepFailed(errorText(error)), "warning");
			this.dispatch({ type: "INFRASTRUCTURE_ERROR", details: errorText(error) });
		} finally {
			this.delivering = false;
		}
	}

	// ---- 投影 ----

	private notify(message: string, level: "info" | "warning" | "error"): void {
		if (this.ctx.hasUI) this.ctx.ui.notify(message, level);
	}

	private syncOccupancy(): void {
		this.setOccupancy(this.active);
	}

	private setOccupancy(held: boolean): void {
		if (this.occupied === held) return;
		this.occupied = held;
		this.pi.events.emit(OCCUPANCY_CHANNEL, held ? { active: true, progress: () => this.progress() } : { active: false });
	}

	/** 审查进度只读 reducer 的当前状态；只有审查相的票数可数。 */
	private progress(): ReviewProgress | undefined {
		const { state } = this;
		// 轮数用完的收尾回合先修末轮发现再总结，界面上按修复算。
		const stage = isRepairTurn(state) ? "fixing" : STAGE[state.phase];
		if (!stage) return undefined;
		const results = state.phase === "reviewing" ? resultsOf(state.slots) : [];
		const count = (status: string) => results.filter((result) => result.status === status).length;
		return {
			stage, round: state.round, passed: count("passed"), blocked: count("failed"), total: state.phase === "reviewing" ? state.slots.length : 0,
			last: state.phase === "summarizing",
		};
	}

	/** UI 投影：终端标题 + esc 接管，全部从当前状态派生；审查进度经占用频道由输入框外壳显示。 */
	private syncUi(): void {
		if (!this.active || !this.ctx.hasUI) return this.ui.clear(this.ctx);
		const { phase, round } = this.state;
		// 只在等模型结论时接管编辑器；awaiting_fix 与 summarizing 相把输入交还用户。
		const canCancel = phase === "queued" || phase === "reviewing" || phase === "needs_fix";
		this.ui.show(this.ctx, round, canCancel, () => this.cancelByUser());
	}

	/**
	 * 结果卡一律不带 triggerTurn：卡片只是 UI 投影，不能唤醒执行模型；宿主在回合进行中会把它推迟到本回合末追加，
	 * 空闲时当场追加。
	 */
	private sendCard(card: CardData): void {
		const built = buildCard(card);
		this.pi.sendMessage(
			{ customType: CARD_TYPE, content: wrapEnvelope("firecode_review", built.content), display: true, details: built.details },
			{ triggerTurn: false },
		);
	}

	/** 会话分支 entries（供证据组装）；本插件的卡与投给执行模型的反馈/总结信封不参与证据，避免自指。 */
	private sessionEntries(): SessionEntry[] {
		return this.ctx.sessionManager.getBranch().filter((entry) => !isOwnMessage(entry));
	}
}

/** 结果卡与投给执行模型的反馈、总结提示（沿用卡的类型，渲染器降级成纯文本）。 */
function isOwnMessage(entry: SessionEntry): boolean {
	return entry.type === "custom_message" && entry.customType === CARD_TYPE;
}
