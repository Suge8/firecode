/**
 * 事件发件箱：落定事件先以 pending entry 写进主会话，再经 deliver.ts 投递，成功后写 ack；reload 重投差集。
 * 同一节拍内的落定合并成一条消息。只管持久化与投递：正文（含耗时）与是否只告知由运行时定好再交来，发件箱不读档案与子代理会话。
 * 唤醒指挥官的批次在交给 deliver 的那一刻向运行时要一句“还有谁会再叫醒你”，接在最后一个信封的正文末尾：它说的是送达时的池，
 * 不随事件持久化，重投时重新要。
 * 在飞子代理数由运行时汇总（runtime.ts 的 inFlight），这里只报哪些子代理的唤醒事件还在队列或投递中，以及有没有一次待补的唤醒（resuming）：
 * 归零只发生在事件进入指挥官的回合之后（deliver 的回执，见 deliver.ts）。
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { deliver, inform, wrapEnvelope } from "../deliver.js";
import { failureCooldown } from "../model-route.js";
import { delayUntil, type Timing } from "../timing.js";
import { MASTER_EVENT_TYPE, masterEvent } from "./event-format.js";
import { msg } from "./messages.js";

/** 发件箱要的外部依赖：宿主接口、主会话、时限、队列变化的通知（在飞数据此重发布），以及唤醒批次末尾的那句“还有谁会再叫醒你”。 */
export interface OutboxHost {
	pi: ExtensionAPI;
	ctx: ExtensionContext;
	timing: Timing;
	changed(): void;
	stillRunning(): string;
}

const PENDING_EVENT_TYPE = "firecode-master-pending-event";
const EVENT_ACK_TYPE = "firecode-master-event-ack";
/** 投递失败的重试间隔从 Timing.eventRetryMs 起逐次翻倍，封顶于此。 */
const EVENT_RETRY_MAX_MS = 60_000;
/** 指挥官空闲时，从第一条结果入队起最多等这么久就唤醒，即使结果还在陆续到达。 */
const WAKE_MAX_MS = 6_000;

interface PendingMasterEvent {
	id: string;
	content: string;
	worker?: string;
	/** 指挥官没在等这个结果（视图起的运行）：只告知不唤醒，也不计入在飞。 */
	inform?: true;
}

export class Outbox {
	private readonly queued: PendingMasterEvent[] = [];
	/** 已交给 deliver、尚未确认送达的事件：投递完成前对应子代理仍算在飞。 */
	private readonly delivering = new Set<PendingMasterEvent>();
	private flushTimer?: NodeJS.Timeout;
	/** 连续投递失败的次数：重试间隔翻倍的指数；一次成功归零。 */
	private failures = 0;
	/** 重试计时已挂上：这期间入队的事件等重试一并带走，不另开计时。 */
	private retryScheduled = false;
	/** 空闲合并窗口里第一条事件入队的时刻。 */
	private firstQueuedAt?: number;
	/** 发件箱收口（随运行时关闭）：中止悬而未决的唤起，停用后不再确认旧事件，迟到的回调一律作废。 */
	private readonly closing = new AbortController();
	/** 指挥官回合瞬时失败后补唤醒的计时（resumeIfStranded）。 */
	private resumeTimer?: NodeJS.Timeout;
	/** 连续几次补唤醒的回合仍以瞬时失败收场：冷却阶梯的序号；一次正常收尾归零。 */
	private resumeFailures = 0;
	private expected?: Resume;
	private resumePending = false;
	/** 补唤醒判定的序号：每次判定（setResuming）加一；补唤醒送达时序号没变才放掉 resuming，迟到的回执不盖过之后的判定。 */
	private resumeJudged = 0;

	constructor(private readonly host: OutboxHost) {}

	private get closed(): boolean {
		return this.closing.signal.aborted;
	}

	/**
	 * 持久化为 pending、排队投递。informOnly 只告知不唤醒。
	 * 返回 pending 是否落盘：没落盘的事件这次照样投，但 reload 不会重投，靠档案标记重新产出它的调用方据此决定清不清标记。
	 */
	enqueue(content: string, worker: string | undefined, informOnly: boolean): boolean {
		if (this.closed) return false;
		const event: PendingMasterEvent = {
			id: crypto.randomUUID(),
			content,
			...(worker ? { worker } : {}),
			...(informOnly ? { inform: true as const } : {}),
		};
		let persisted = true;
		try {
			this.host.pi.appendEntry(PENDING_EVENT_TYPE, event);
		} catch (error) {
			persisted = false;
			this.host.ctx.ui.notify(msg.outbox.persistFailed(String(error)), "warning");
		}
		this.push(event);
		return persisted;
	}

	/** reload 重投 pending 与 ack 的差集：正文已带落定当时的耗时，原样再投。 */
	replayUnacked(ctx: ExtensionContext): void {
		for (const event of unackedEvents(ctx)) this.push(event);
	}

	/** 唤醒事件还在队列或投递中（投递失败重试期间也算）的子代理。 */
	awaited(): Set<string> {
		const names = new Set<string>();
		for (const event of [...this.queued, ...this.delivering]) if (event.worker && !event.inform) names.add(event.worker);
		return names;
	}

	/** 有一次补唤醒在等（判定成立、等冷却或投递中，到它进入回合为止）：结果一定会来，与在飞子代理一样算会话还在等。 */
	get resuming(): boolean {
		return this.resumePending;
	}

	private setResuming(pending: boolean): void {
		this.resumeJudged++;
		if (this.resumePending === pending) return;
		this.resumePending = pending;
		this.host.changed();
	}

	close(): void {
		clearTimeout(this.flushTimer);
		clearTimeout(this.resumeTimer);
		this.closing.abort();
	}

	/**
	 * 指挥官回合落定后调用（激活时也调一次）：回合以瞬时错误收场（宿主自动重试已用完）、回合里收到的事件却还没处理时，
	 * 事件已确认送达不会再投，也不会再有人唤醒它。按冷却阶梯（报错写明重置时刻就到那时）补一次唤醒；那一回合又失败就再挂，
	 * 期间别的回合先开并正常收尾就不再补。判定只读主会话分支、不另存：reload 后重判一次，等待中 reload 也只补一次。
	 */
	resumeIfStranded(): void {
		clearTimeout(this.resumeTimer);
		this.resumeTimer = undefined;
		const resume = this.resumePlan();
		this.expected = undefined;
		this.setResuming(resume !== undefined);
		if (!resume) {
			this.resumeFailures = 0;
			return;
		}
		this.resumeFailures++;
		this.wakeAt(resume);
	}

	/**
	 * 回合落定之前（agent_before_settle）先判一次：歇下边沿在 agent_settled 里先于 resumeIfStranded 触发（busy.ts 的处理器注册在前），
	 * 这一回合若会留下待补的唤醒，要在落定之前就算在等，否则先闪出一次歇下。最终判定与计时仍归 resumeIfStranded。
	 */
	expectResume(): void {
		this.expected = this.resumePlan();
		if (this.expected) this.setResuming(true);
	}

	private resumePlan(): Resume | undefined {
		const failure = strandedFailure(this.host.ctx);
		if (!failure) return undefined;
		if (this.expected && this.expected.id === failure.id) return this.expected;
		const cooldown = failureCooldown(failure.reason, this.resumeFailures + 1, this.host.timing.cooldownMs, Date.parse(failure.timestamp));
		return cooldown.transient ? { ...failure, until: cooldown.until } : undefined;
	}

	/** 到重置时刻补唤醒：超过计时上限就按同一时刻重挂（“N 分钟后重置”会随之后移）。 */
	private wakeAt(resume: Resume, deliveryFailures = 0): void {
		const { until: at, reason } = resume;
		this.resumeTimer = setTimeout(() => {
			this.resumeTimer = undefined;
			const { host } = this;
			if (this.closed) return;
			if (Date.now() < at) return this.wakeAt(resume, deliveryFailures);
			// 忙着就不补：那个回合落定时会再判一次。
			if (!host.ctx.isIdle() || strandedFailure(host.ctx)?.id !== resume.id) return this.setResuming(false);
			const content = wrapEnvelope("firecode_master_event", masterEvent.masterResume(reason).body);
			const judged = this.resumeJudged;
			deliver(host.pi, host.ctx, { customType: MASTER_EVENT_TYPE, content }, this.closing.signal).then(() => {
				if (!this.closed && judged === this.resumeJudged) this.setResuming(false);
			}, (error) => {
				if (this.closed || judged !== this.resumeJudged) return;
				const delay = this.deliveryRetry(error, deliveryFailures);
				this.wakeAt({ ...resume, until: Date.now() + delay }, deliveryFailures + 1);
			});
		}, delayUntil(at));
		this.resumeTimer.unref?.();
	}

	/**
	 * 指挥官在跑：立即投（句缝送达，不打断）。指挥官空闲：每次唤醒都是一个完整回合，陆续到达的一批结果
	 * 等一个安静窗口合并成一次唤醒——最后一条入队后 wakeQuietMs 内没有新结果才唤醒，从第一条起最多等 WAKE_MAX_MS。
	 * 只告知的事件不开窗口、立即追加；窗口已开就随那一批唤醒送达。
	 */
	private push(event: PendingMasterEvent): void {
		this.queued.push(event);
		this.host.changed();
		if (this.retryScheduled) return;
		const quiet = this.host.timing.wakeQuietMs;
		if (!this.host.ctx.isIdle() || quiet <= 0) {
			if (!this.flushTimer || this.firstQueuedAt !== undefined) this.schedule(0);
			return;
		}
		if (event.inform) {
			if (this.firstQueuedAt === undefined) this.schedule(0);
			return;
		}
		this.firstQueuedAt ??= Date.now();
		this.schedule(Math.min(quiet, Math.max(0, this.firstQueuedAt + WAKE_MAX_MS - Date.now())));
	}

	private deliveryRetry(error: unknown, failures: number): number {
		if (!failures) this.host.ctx.ui.notify(msg.outbox.deliverFailed(String(error)), "warning");
		return Math.min(this.host.timing.eventRetryMs * 2 ** failures, EVENT_RETRY_MAX_MS);
	}

	private schedule(delay: number): void {
		clearTimeout(this.flushTimer);
		this.flushTimer = setTimeout(() => this.flush(), delay);
		this.flushTimer.unref?.();
	}

	private flush(): void {
		const { host } = this;
		if (this.closed) return;
		this.flushTimer = undefined;
		this.retryScheduled = false;
		this.firstQueuedAt = undefined;
		if (!this.queued.length) return;
		const batch = this.queued.splice(0);
		for (const event of batch) this.delivering.add(event);
		const wakes = batch.some((event) => !event.inform);
		const bodies = batch.map((event) => event.content);
		if (wakes) bodies[bodies.length - 1] += `\n${host.stillRunning()}`;
		const envelope = {
			customType: MASTER_EVENT_TYPE,
			content: bodies.map((body) => wrapEnvelope("firecode_master_event", body)).join("\n\n"),
		};
		const sent = wakes
			? deliver(host.pi, host.ctx, envelope, this.closing.signal)
			: (async () => inform(host.pi, envelope))();
		sent.then(() => {
			if (this.closed) return;
			this.failures = 0;
			for (const event of batch) this.delivering.delete(event);
			try {
				host.pi.appendEntry(EVENT_ACK_TYPE, { ids: batch.map((event) => event.id) });
			} catch (error) {
				host.ctx.ui.notify(msg.outbox.ackFailed(String(error)), "warning");
			}
			host.changed();
		}, (error) => {
			if (this.closed) return;
			for (const event of batch) this.delivering.delete(event);
			this.queued.unshift(...batch);
			this.retryScheduled = true;
			this.schedule(this.deliveryRetry(error, this.failures));
			this.failures++;
		});
	}
}

interface StrandedFailure { id: string; reason: string; timestamp: string }
interface Resume extends StrandedFailure { until: number }

/** 最后一次回复出错且上次收尾后收到过子代理事件。工具调用不算收尾，用户中止算。 */
function strandedFailure(ctx: ExtensionContext): StrandedFailure | undefined {
	const branch = ctx.sessionManager.getBranch();
	let failure: StrandedFailure | undefined;
	let pending = false;
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i]!;
		if (entry.type === "custom_message" && entry.customType === MASTER_EVENT_TYPE) pending = true;
		if (entry.type === "message" && entry.message.role === "assistant") {
			const { stopReason, errorMessage } = entry.message;
			if (!failure) {
				if (stopReason !== "error" || !errorMessage) return undefined;
				failure = { id: entry.id, reason: errorMessage, timestamp: entry.timestamp };
			} else if (stopReason !== "error" && stopReason !== "toolUse") return undefined;
		}
		if (pending && failure) return failure;
	}
	return undefined;
}

function unackedEvents(ctx: ExtensionContext): PendingMasterEvent[] {
	const pending = new Map<string, PendingMasterEvent>();
	const acked = new Set<string>();
	for (const entry of ctx.sessionManager.getEntries()) {
		if (entry.type !== "custom" || !entry.data || typeof entry.data !== "object") continue;
		const data = entry.data as Record<string, unknown>;
		if (entry.customType === PENDING_EVENT_TYPE && typeof data.id === "string" && typeof data.content === "string")
			pending.set(data.id, {
				id: data.id,
				content: data.content,
				...(typeof data.worker === "string" ? { worker: data.worker } : {}),
				...(data.inform === true ? { inform: true as const } : {}),
			});
		if (entry.customType === EVENT_ACK_TYPE && Array.isArray(data.ids))
			for (const id of data.ids) if (typeof id === "string") acked.add(id);
	}
	return [...pending.values()].filter((event) => !acked.has(event.id));
}
