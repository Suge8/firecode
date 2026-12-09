/**
 * “会话进行中”的单一事实：指挥官回合在跑 || 有子代理在飞（定义见 master/runtime.ts 的 inFlight）|| 主会话 /fire-review 进行中（review 的占用频道）。
 * 指挥官回合结束不等于歇下：回合结束后仍有子代理在飞、审查在跑，会话照旧进行中。
 * Master 是在飞子代理数的唯一发布者；轮记录器、上边框、本轮摘要与指挥官事件的耗时都经 watchBusy / busyView 读同一个事实并消费同一个歇下边沿。
 * 本段进行中的起点也只在这里记：首次变忙那一刻起，中途的人类输入与结果唤醒都不重置，歇下边沿报告整段时长（终态与均速的测量归 round.ts）。
 * 两个输入频道（在飞子代理数、审查占用）的名字与 payload 只在本文件定义，各有唯一发布者；本扩展里的读者一律经 watchBusy，不另订阅频道。
 * 别的扩展读 WAITING_CHANNEL：本文件是它的唯一发布者。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { processShared } from "./process-shared.js";

/**
 * 进程内事件总线：在飞数或待补唤醒变化时发布，激活/停用同步。在飞数 = 指挥官在等结果的子代理（含暂停待续跑的），见 master/runtime.ts 的 inFlight。
 */
export const WORKERS_CHANNEL = "firecode:workers";
export interface WorkersPayload {
	inFlight: number;
	/** 指挥官回合瞬时失败、收到的事件没处理完，正等补唤醒（master/outbox.ts 的 resuming）：不是子代理，但同样算在等。 */
	resuming?: true;
	/** Master 停用遗弃在飞子代理：归零只结束本段，不是歇下。 */
	teardown?: true;
}

/**
 * 审查占用频道：review 是唯一发布者。进度变化不能靠重发 true：持有时带活的 progress 访问器，
 * 读者（输入框外壳）每次绘制调用它。progress 是进程内求值函数，频道不可序列化转发。
 */
export const OCCUPANCY_CHANNEL = "firecode:review";

/** 审查此刻在哪一步：排队等回合结束、审查者在审、顾问介入、执行模型修复、总结回合。 */
export type ReviewStage = "queued" | "reviewing" | "advisor" | "fixing" | "summarizing";

export interface ReviewProgress {
	stage: ReviewStage;
	/** 当前轮次；排队时为 0。 */
	round: number;
	/** 本轮通过 / 阻断 / 审查者总数；只有 reviewing 有意义。 */
	passed: number;
	blocked: number;
	total: number;
	/** 审查给执行模型的最后一个回合（总结相，含轮数用完时先修再总结的那一回合）：这之后审查不再唤醒它。 */
	last: boolean;
}

export type OccupancyPayload =
	| { active: true; progress: () => ReviewProgress | undefined }
	| { active: false };

/**
 * 给同进程里其他扩展（如 CuePad 桥）读的稳定接口：指挥官回合之外会话还在等什么，不在等是 null；变了才发。
 * 回合本身（agent_start → agent_settled）各扩展从宿主事件自己看得到，这里不重复：回合在跑或这里不是 null，就是会话进行中。
 * 读者只认这一个频道，不订阅上面两个输入频道、不自己拼；以后多出一种要等的，读者把不认识的值当作还在进行。
 *
 * 算“在等”的只有结果一定会来、会叫醒会话的：在飞子代理（含瞬时故障暂停、到点自动续跑的），指挥官回合瞬时失败后待补的那次唤醒
 * （master/outbox.ts 的 resuming），主会话审查（含修复与总结回合之间）。重载后被打断的子代理到时只提醒指挥官：提醒不是结果，不算等待。
 * 给读者的先后保证：变成 null 时要么会话已歇下（同一时刻发歇下边沿），要么指挥官的下一个回合已经 agent_start——
 * 结果唤醒指挥官时在飞数等唤醒消息进入回合（deliver 的回执）才扣掉；审查在总结回合 agent_settled 时才放占用，此刻回合已不算在跑；
 * 待补唤醒在落定之前（agent_before_settle）就算上，等补的那条进入回合才放。
 * 已知例外：/goal 进行中有一场普通审查时，审查结束会话先歇下，/goal 再在歇下边沿开回合续跑。不能改成在总结回合里原地续跑：
 * 审查要到整次运行 agent_settled 才放占用，续跑里的 goal_complete 会被“已有审查在进行中”拒掉，验收开不起来。
 */
export const WAITING_CHANNEL = "firecode:waiting";
/** 子代理在飞与审查都在时报子代理：名册（master/roster.ts）里看得到是谁。 */
export type Waiting = "workers" | "review";
export interface WaitingPayload {
	on: Waiting | null;
}

export interface BusyView {
	agentRunning: boolean;
	inFlight: number;
	/** 指挥官正等补唤醒（见 WorkersPayload.resuming）。 */
	resuming: boolean;
	/** 主会话 /fire-review 进行中（含修复与总结回合之间的等待）时的进度访问器，否则 undefined：审查算会话进行中，审查时长计入这一段。 */
	review: (() => ReviewProgress | undefined) | undefined;
	/** 指挥官回合之外在等的：它们的结果会叫醒会话。 */
	waiting: Waiting | undefined;
	/** 会话进行中 = 指挥官回合在跑 || 回合之外还在等。 */
	busy: boolean;
	/** 本段进行中的起点（Date.now）；当且仅当 busy 时存在。 */
	since?: number;
}
export const IDLE: BusyView = { agentRunning: false, inFlight: 0, resuming: false, review: undefined, waiting: undefined, busy: false };

interface BusyHandlers {
	/** 任一来源变化后调用（含歇下那一次，先于 onSettled）。 */
	onChange?(view: BusyView): void;
	/** 会话歇下边沿：busy 由真变假时触发一次，带本段进行中的总时长（毫秒）。两个来源——agent_settled 时在飞数为 0，或在飞数归零时指挥官已空闲。 */
	onSettled?(elapsed: number): void;
}

/** 每个 pi 一份：订阅者与最近一次的视图（供拉取）。 */
interface Hub {
	subscribers: BusyHandlers[];
	view: BusyView;
}
const hubs = () => processShared("busy", () => new WeakMap<ExtensionAPI, Hub>());

/**
 * 会话进行中的唯一判定与歇下边沿：上边框、herdr 投影等都只订阅这里，不各自拼装。
 * 每个 pi 只有一份状态机，首个订阅者安装宿主事件，之后只追加订阅；登记跨模块拷贝共享（process-shared.ts），
 * 宿主按文件加载模块副本时同一个 pi 仍只命中一份。
 * 指挥官回合以 agent_start → agent_settled 为界：宿主只在回合彻底结束（不再有自动重试、压缩或排队的续跑）后才发
 * agent_settled，排队的续跑要等本次通知派发完才开始，所以它就是回合结束。会话启动时回合已在跑（扩展在回合中重载宿主）
 * 以 ctx.isIdle() 补上，否则这一段会漏掉起点。在飞数归零与回合落定先后不定
 * （闲时投递等它开的回合 agent_start 才算送达，见 deliver.ts），歇下必须在两个来源都满足的那一刻触发。
 * 拆会话（session_shutdown）与 Master 停用遗弃子代理只结束本段，不发歇下边沿。
 */
export function watchBusy(pi: ExtensionAPI, handlers: BusyHandlers): void {
	hubOf(pi).subscribers.push(handlers);
}

/**
 * 当前会话进行中的快照（拉取，只在用到的那一刻读，不必为它订阅）。状态机在首次被引用时安装，只能看到安装之后的事件：
 * 入口最先注册轮记录器（每个会话都有），所以其余功能拉取时一个事件都没漏。
 */
export function busyView(pi: ExtensionAPI): BusyView {
	return hubOf(pi).view;
}

function hubOf(pi: ExtensionAPI): Hub {
	let hub = hubs().get(pi);
	if (!hub) {
		hub = { subscribers: [], view: IDLE };
		hubs().set(pi, hub);
		installBusy(pi, hub);
	}
	return hub;
}

function installBusy(pi: ExtensionAPI, hub: Hub): void {
	let agentRunning = false;
	let inFlight = 0;
	let resuming = false;
	let review: BusyView["review"];
	/** 本段起点；有值即进行中。 */
	let since: number | undefined;
	let published: Waiting | undefined;
	let closed = false;
	const update = (teardown = false) => {
		if (closed) return;
		const now = Date.now();
		// 待补唤醒对外也报 workers：它等的是子代理事件的处理，外部读者只需知道还在进行。
		const waiting: Waiting | undefined = inFlight > 0 || resuming ? "workers" : review ? "review" : undefined;
		const busy = agentRunning || waiting !== undefined;
		if (busy && since === undefined) since = now;
		const started = since;
		if (!busy) since = undefined;
		const view: BusyView = { agentRunning, inFlight, resuming, review, waiting, busy, since };
		hub.view = view;
		if (waiting !== published) {
			published = waiting;
			pi.events.emit(WAITING_CHANNEL, { on: waiting ?? null } satisfies WaitingPayload);
		}
		for (const subscriber of hub.subscribers) subscriber.onChange?.(view);
		if (busy || started === undefined || teardown) return;
		for (const subscriber of hub.subscribers) subscriber.onSettled?.(now - started);
	};
	pi.on("session_shutdown", () => {
		closed = true;
	});
	pi.on("session_start", (_event, context) => {
		agentRunning = !context.isIdle();
		update();
	});
	pi.on("agent_start", () => {
		agentRunning = true;
		update();
	});
	pi.on("agent_settled", () => {
		agentRunning = false;
		update();
	});
	// 主会话审查算会话进行中：审查与修复、总结回合同属这一段，审查时长计入轮记录。
	pi.events.on(OCCUPANCY_CHANNEL, (data) => {
		const occupancy = data as OccupancyPayload;
		review = occupancy.active ? occupancy.progress : undefined;
		update();
	});
	pi.events.on(WORKERS_CHANNEL, (data) => {
		const payload = data as WorkersPayload;
		inFlight = payload.inFlight;
		resuming = payload.resuming === true;
		update(payload.teardown === true);
	});
}
