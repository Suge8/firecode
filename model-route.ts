import { clampThinkingLevel, isRetryableAssistantError, type Api, type AssistantMessage, type Context, type Model, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { ExtensionFactory, ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import { THINKING_LEVELS, type ModelAtom, type ModelChain, type ServiceTier, type ThinkingLevelValue } from "./config.js";
import { isRecord } from "./jsonc.js";
import { matchModels } from "./model-match.js";
import { msg } from "./messages.js";
import { processShared } from "./process-shared.js";
import { effectiveTier, offeredTiers, type RequestAuth, runtimeAuth, sessionAuth, WIRE_TIER } from "./provider/openai-native/src/tiers.js";

/** transient：失败会自己过去（网络、过载、限流、写明重置时刻的额度窗口）；否则是鉴权、参数、模型不存在这类要人处理的。 */
interface Cooldown { failures: number; until: number; reason: string; transient: boolean }
export interface Candidate { model: Model<Api>; thinking: ThinkingLevelValue; tier?: ServiceTier }
/**
 * candidates 是最近一次选模型时的候选表：链暂停判定按它查冷却表，不再异步取可用模型。
 * 本任务有过不可恢复的失败就不自动续跑；别的任务随后更新共享冷却表也不改变这个判断。
 */
interface RouteState { current?: Candidate; candidates?: Candidate[]; permanentFailure?: boolean }
const cooldowns = processShared("model-cooldowns", () => new Map<string, Cooldown>());
const routes = processShared("physical-models", () => new Map<string, RouteState>());
export function physicalModel(model: Model<Api> | undefined): Model<Api> | undefined {
	return model?.api === "pi-virtual" ? routes.get(`${model.provider}/${model.id}`)?.current?.model : model;
}
const key = (model: Pick<Model<Api>, "provider" | "id">) => `${model.provider}/${model.id}`;

/**
 * 让 settings 的压缩设置跟随路由：宿主按会话模型查 compaction.modelOverrides，路由会话的会话模型是随机 id 的虚拟模型，
 * 查不到覆写就退回默认，而窗口取自产生回复的物理模型——阈值与窗口对不上。这里改成按虚拟模型此刻路由到的物理模型查，
 * 换模型后下一次查询即用新模型的值；解析规则仍是宿主的，设置仍只在 pi 的 settings.json。
 * 不改写设置层（applyOverrides）：宿主 reload/保存会按文件重算设置，写进去的映射会被冲掉，还得在每次换模型时重写。
 */
export function followRoute(settings: SettingsManager): SettingsManager {
	const routed = <T extends Pick<Model<Api>, "provider" | "id">>(model?: T) => (model && routes.get(key(model))?.current?.model) ?? model;
	// 三个公开查询都改：宿主现在只调 getCompactionSettings，它内部经另两个取值；物理模型不在路由表里，重复映射无害。
	for (const name of ["getCompactionSettings", "getCompactionReserveTokens", "getCompactionKeepRecentTokens"] as const) {
		const original = settings[name].bind(settings) as (model?: Pick<Model<Api>, "provider" | "id">) => never;
		settings[name] = ((model?: Pick<Model<Api>, "provider" | "id">) => original(routed(model))) as never;
	}
	return settings;
}

/** 模型失败后记一次冷却：连续第 n 次失败按阶梯或报错里的重置时刻决定何时再选它。 */
function coolDown(model: Model<Api>, reason: string, ladder: readonly number[]): Cooldown {
	const name = key(model);
	const cooldown = failureCooldown(reason, (cooldowns.get(name)?.failures ?? 0) + 1, ladder, Date.now());
	cooldowns.set(name, cooldown);
	return cooldown;
}

const NETWORK_ERROR = /unable to connect|\b(?:enetunreach|ehostunreach)\b/iu;

/** 同一次判定决定能否自动恢复和何时重试，过了重置时刻也不重新分类。 */
export function failureCooldown(reason: string, failures: number, ladder: readonly number[], failedAt: number): Cooldown {
	const reset = resetTime(reason, failedAt);
	const message = { role: "assistant", stopReason: "error", errorMessage: reason } as AssistantMessage;
	return {
		reason, failures,
		transient: reset !== undefined || isRetryableAssistantError(message) || NETWORK_ERROR.test(reason),
		until: reset ?? failedAt + ladder[Math.min(failures, ladder.length) - 1]!,
	};
}

/** 整条链暂时不可用：最早恢复的瞬时失败候选的时刻与原因。 */
export interface ChainPause { until: number; reason: string }

/**
 * 路由的链此刻是否整条暂停：最近一个任务里实际失败的模型全是瞬时失败，候选表里每个都有冷却记录（失败过且没成功过），
 * 且至少一个是瞬时失败；恢复时刻取瞬时失败里最早的那个（已过就是现在）。这个任务里有模型以非瞬时错误失败（鉴权、参数、
 * 模型不存在）时不暂停，照常算失败：否则别的候选的瞬时冷却会把要人处理的错误盖住。有没失败过的候选时同样不暂停。
 * 物理模型（不经路由的会话）没有暂停。
 */
export function routePause(model: Model<Api> | undefined): ChainPause | undefined {
	const state = model?.api === "pi-virtual" ? routes.get(key(model)) : undefined;
	const list = state?.candidates;
	if (!list?.length || state!.permanentFailure) return undefined;
	const entries = list.map(({ model: candidate }) => cooldowns.get(key(candidate)));
	if (entries.some((entry) => !entry)) return undefined;
	const first = entries.filter((entry) => entry!.transient).sort((a, b) => a!.until - b!.until)[0];
	return first && { until: Math.max(first.until, Date.now()), reason: first.reason };
}

/** 报错里写明的额度重置时刻；读不出就交给退避表。 */
function resetTime(reason: string, now: number): number | undefined {
	const minutes = /try again in\s*~?\s*(\d+(?:\.\d+)?)\s*min/iu.exec(reason);
	if (minutes) return now + Number(minutes[1]) * 60_000;
	const seconds = /["']?resets_in_seconds["']?\s*[:=]\s*["']?(\d+(?:\.\d+)?)/iu.exec(reason);
	if (seconds) return now + Number(seconds[1]) * 1000;
	// Claude 订阅：“You've hit your 5-hour limit · resets 5:10am (Asia/Singapore)”，只给当地时刻与 IANA 时区。
	const clock = /\bresets\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*\(([A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+)\)/iu.exec(reason);
	if (clock) {
		const hour = Number(clock[1]);
		const meridiem = clock[3]?.toLowerCase();
		return nextWallClock(now, clock[4]!, meridiem ? hour % 12 + (meridiem === "pm" ? 12 : 0) : hour, Number(clock[2] ?? 0));
	}
	const at = /["']?resets_at["']?\s*[:=]\s*["']?([^"',}\s]+)/iu.exec(reason);
	if (!at) return undefined;
	const numeric = Number(at[1]);
	const time = Number.isFinite(numeric) ? numeric < 1e12 ? numeric * 1000 : numeric : Date.parse(at[1]);
	return Number.isFinite(time) && time > now ? time : undefined;
}

/** 时区 zone 里下一次到达 hour:minute 的时刻；时区不认识时读不出。 */
function nextWallClock(now: number, zone: string, hour: number, minute: number): number | undefined {
	let format: Intl.DateTimeFormat;
	try {
		format = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" });
	} catch {
		return undefined;
	}
	const wall = (time: number) => {
		const part = Object.fromEntries(format.formatToParts(time).map((entry) => [entry.type, Number(entry.value)]));
		return Date.UTC(part.year!, part.month! - 1, part.day!, part.hour!, part.minute!, part.second!);
	};
	const today = new Date(wall(now));
	for (let day = 0; day <= 1; day += 1) {
		const target = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + day, hour, minute);
		// 当地时刻换成绝对时刻：减去该时刻附近的时区偏移，再按新位置的偏移校一次（跨夏令时）。
		let time = target - (wall(target) - target);
		time = target - (wall(time) - time);
		if (time > now) return time;
	}
	return undefined;
}

export async function candidates(runtime: ModelRuntime, chain: ModelChain, signal?: AbortSignal): Promise<(Candidate & { index: number })[]> {
	const models = await runtime.getAvailable(undefined, { signal });
	// Pi 取消可用性检查时仍会返回上次的快照。
	signal?.throwIfAborted();
	const available = models.filter((model) => model.api !== "pi-virtual");
	const seen = new Set<string>();
	return chain.flatMap((atom, index) => matchModels(available, atom.model).flatMap((model) => {
		const name = key(model);
		if (seen.has(name)) return [];
		seen.add(name);
		return [{ index, model, thinking: atom.thinking, ...(atom.tier ? { tier: atom.tier } : {}) }];
	}));
}

/** 链上没有可选的模型：每个原子为什么不可用（没匹配、本任务已失败、冷却中）加最早恢复时间。 */
function exhausted(chain: ModelChain, list: Candidate[], attempted: ReadonlyMap<string, string>): Error {
	const reasons = chain.flatMap((atom) => {
		const matches = matchModels(list.map((entry) => entry.model), atom.model);
		if (!matches.length) return [msg.spawn.modelUnavailable(atom.model)];
		return matches.map((model) => {
			const name = key(model);
			const failure = cooldowns.get(name);
			const reason = attempted.get(name);
			if (reason && failure?.reason !== reason) return msg.spawn.modelFailed(name, reason);
			return failure ? msg.spawn.modelCooling(name, failure.reason, new Date(failure.until).toISOString()) : msg.spawn.modelUnavailable(name);
		});
	});
	const times = list.flatMap(({ model }) => {
		const failure = cooldowns.get(key(model));
		return failure ? [failure.until] : [];
	});
	const earliest = times.length ? msg.spawn.earliestRecovery(new Date(Math.min(...times)).toISOString()) : "";
	return new Error(msg.spawn.chainExhausted([reasons.join("; "), earliest].filter(Boolean).join("; ")));
}

/**
 * 原子里的加速档：请求体已按物理模型建好，这里只补 service_tier，返回 undefined 即不改。列表读不到时按标准档发——
 * 子会话与后台请求都没有界面可提示，宿主又吞掉钩子的 throw，抛出只会让这次请求同样按标准档发出。
 */
async function withTier(payload: unknown, candidate: Candidate, auth: RequestAuth): Promise<unknown> {
	if (!candidate.tier || !isRecord(payload)) return undefined;
	const tier = effectiveTier(candidate.tier, await offeredTiers(candidate.model, auth).catch(() => []));
	return tier && payload.service_tier !== WIRE_TIER[tier] ? { ...payload, service_tier: WIRE_TIER[tier] } : undefined;
}

/** 不开会话的请求没有 before_provider_request 钩子：加速档经请求选项补，展开进 completeSimple / streamSimple 的选项。 */
export function tierOption(runtime: ModelRuntime, candidate: Candidate): Pick<SimpleStreamOptions, "onPayload"> {
	return candidate.tier ? { onPayload: (payload) => withTier(payload, candidate, runtimeAuth(runtime)) } : {};
}

export interface ChainCompletion {
	message: AssistantMessage;
	/** 实际用的物理模型 provider/id。 */
	model: string;
}

/**
 * 在链上做一次不开会话的单请求：选第一个不在冷却的候选，失败按同一张冷却表记冷却并抛出，不在这次调用里换模型重试——
 * 调用方的下一次调用自然落到下一个候选；成功清掉该模型的冷却。signal 中止不算模型失败。
 */
export async function completeOnChain(
	runtime: ModelRuntime,
	chain: ModelChain,
	ladder: readonly number[],
	context: Context,
	options: { maxTokens: number; signal: AbortSignal },
): Promise<ChainCompletion> {
	const list = await candidates(runtime, chain, options.signal);
	const selected = list.find(({ model }) => (cooldowns.get(key(model))?.until ?? 0) <= Date.now());
	if (!selected) throw exhausted(chain, list, new Map());
	const thinking = clampThinkingLevel(selected.model, selected.thinking);
	const message = await runtime.completeSimple(selected.model, context, {
		maxTokens: options.maxTokens,
		signal: options.signal,
		...(thinking === "off" ? {} : { reasoning: thinking }),
		...tierOption(runtime, selected),
	});
	if (message.stopReason === "aborted") throw new DOMException("aborted", "AbortError");
	// 输出被截断是这次请求的预算问题，不是模型故障：不冷却，免得连累同一模型上的 Worker。
	if (message.stopReason === "length") throw new Error(msg.outputTruncated);
	if (message.stopReason === "error") {
		const reason = message.errorMessage ?? "model error";
		coolDown(selected.model, reason, ladder);
		throw new Error(reason);
	}
	cooldowns.delete(key(selected.model));
	return { message, model: key(selected.model) };
}

/** tryOnChain 的一次尝试里模型自己报了错：cools 为 true 时记冷却（截断这类预算问题不算模型故障）。 */
export class ModelFailure extends Error {
	constructor(message: string, readonly cools: boolean) {
		super(message);
	}
}

/**
 * 在链上依次尝试一件不开会话的活，直到有一个候选成功：跳过冷却中的与 unfit 给出原因的候选，失败就换下一个。
 * 与 completeOnChain 共用同一张冷却表；它一次只试一个候选，是因为进展行下一句自然会换，而压缩这类活必须当次有结果。
 * signal 中止直接抛出，不算模型失败；整条链都不行时抛出逐个原因。
 */
export async function tryOnChain<T>(
	runtime: ModelRuntime,
	chain: ModelChain,
	ladder: readonly number[],
	signal: AbortSignal,
	unfit: (model: Model<Api>) => string | undefined,
	attempt: (candidate: Candidate) => Promise<T>,
): Promise<{ value: T; model: string }> {
	const list = await candidates(runtime, chain, signal);
	const reasons = chain.flatMap((atom) => matchModels(list.map((entry) => entry.model), atom.model).length ? [] : [msg.spawn.modelUnavailable(atom.model)]);
	for (const candidate of list) {
		signal.throwIfAborted();
		const name = key(candidate.model);
		const cooling = cooldowns.get(name);
		if (cooling && cooling.until > Date.now()) {
			reasons.push(msg.spawn.modelCooling(name, cooling.reason, new Date(cooling.until).toISOString()));
			continue;
		}
		const misfit = unfit(candidate.model);
		if (misfit) {
			reasons.push(msg.spawn.modelFailed(name, misfit));
			continue;
		}
		try {
			const value = await attempt({ ...candidate, thinking: clampThinkingLevel(candidate.model, candidate.thinking) });
			cooldowns.delete(name);
			return { value, model: name };
		} catch (error) {
			signal.throwIfAborted();
			const reason = error instanceof Error ? error.message : String(error);
			if (error instanceof ModelFailure && error.cools) coolDown(candidate.model, reason, ladder);
			reasons.push(msg.spawn.modelFailed(name, reason));
		}
	}
	throw new Error(msg.spawn.chainExhausted(reasons.join("; ")));
}

export async function createModelRoute(
	runtime: ModelRuntime,
	initialChain: ModelChain,
	ladder: readonly number[],
	initialOverride?: ThinkingLevelValue,
	onChange?: (atom: ModelAtom, previous?: ModelAtom, reason?: string) => void,
): Promise<{ model: Model<Api>; extension: ExtensionFactory; configure(chain: ModelChain, override?: ThinkingLevelValue): void; dispose(): void }> {
	let chain = initialChain;
	let override = initialOverride;
	const provider = "firecode-route";
	const id = crypto.randomUUID();
	const state: RouteState = {};
	/**
	 * 任务相：idle 没有回合在跑（空闲时的 direct 请求按新任务从链首选）；pending 新回合已开始、第一个请求还没路由，从链首重选；
	 * running 同一件活留在当前模型。attempted 是本任务里已经以最终错误失败的模型与原因；failure 是当前模型刚失败的原因，
	 * 只在紧接着的那次换模型上报告，换完即清，新任务不会带出旧任务的错误。
	 */
	type Task = { phase: "idle" } | { phase: "pending" | "running"; attempted: Map<string, string>; failure?: string };
	let task: Task = { phase: "idle" };
	const attemptedOf = (current: Task) => (current.phase === "idle" ? new Map<string, string>() : current.attempted);
	const fail = (model: Model<Api>, reason: string, cool: boolean) => {
		if (task.phase === "idle") return;
		const name = key(model);
		task.attempted.set(name, reason);
		task.failure = reason;
		if (!cool || !coolDown(model, reason, ladder).transient) state.permanentFailure = true;
	};
	const choose = async (restart: boolean, signal?: AbortSignal) => {
		const list = await candidates(runtime, chain, signal);
		state.candidates = list;
		const attempted = attemptedOf(task);
		const failure = task.phase === "idle" ? undefined : task.failure;
		const available = list.filter(({ model }) => !attempted.has(key(model)) && (cooldowns.get(key(model))?.until ?? 0) <= Date.now());
		const selected = !restart && failure === undefined && state.current && list.find(({ model }) => key(model) === key(state.current!.model)) || available[0];
		if (!selected) throw exhausted(chain, list, attempted);
		const previous = state.current && { model: key(state.current.model), thinking: state.current.thinking };
		const atom = { model: key(selected.model), thinking: clampThinkingLevel(selected.model, override ?? selected.thinking) };
		state.current = { model: selected.model, thinking: atom.thinking, ...(selected.tier ? { tier: selected.tier } : {}) };
		if (task.phase !== "idle") task = { phase: "running", attempted };
		if (!previous || previous.model !== atom.model || previous.thinking !== atom.thinking) onChange?.(atom, previous, failure);
		return { model: selected.model, thinkingLevel: atom.thinking };
	};
	runtime.registerVirtualModel({ provider, id, name: "FireCode", thinkingLevels: THINKING_LEVELS,
		route: async (request) => {
			// 带 failed 的重试是真实请求失败后的宿主短重试，留在原模型。没有 failed 的重试只可能是路由自己抛的“链已用尽”：
			// 一律从链首重选（冷却期内照旧抛），不能沿用 state.current——它多半正是刚冷却的那个，
			// 交出去既必败又让冷却阶梯多升一级，报错文本命中宿主可重试模式时还会在同一回合里反复循环。
			if (request.reason === "retry" && request.failed && state.current) {
				if (task.phase === "pending") task = { ...task, phase: "running" };
				return { model: state.current.model, thinkingLevel: state.current.thinking };
			}
			const restart = request.reason === "direct" ? task.phase === "idle" : request.reason === "retry" || task.phase === "pending";
			return choose(restart, request.signal);
		},
	});
	const model = runtime.getModel(provider, id);
	if (!model) throw new Error(`Virtual model ${provider}/${id} was not registered`);
	routes.set(`${provider}/${id}`, state);
	const extension: ExtensionFactory = (pi) => {
		// 续跑（agent_before_settle 返回 continue）在同一任务里再开回合，不是新任务。
		pi.on("agent_start", () => {
			if (task.phase !== "idle") return;
			task = { phase: "pending", attempted: new Map() };
			state.permanentFailure = false;
		});
		pi.on("agent_settled", () => { task = { phase: "idle" }; });
		// Pi 在路由前用虚拟模型构造身份段；只修正本次请求的副本，保留未声明身份的提示。
		pi.on("context_with_system", ({ messages }) => {
			const current = state.current?.model;
			if (!current) return;
			for (const message of messages) {
				if (message.role === "system" && message.sections?.model?.includes(provider)) {
					message.sections.model = `<model>\n${msg.spawn.identity(key(current))}\n</model>`;
				}
			}
		});
		pi.on("before_provider_request", (event, ctx) => state.current && withTier(event.payload, state.current, sessionAuth(ctx)));
		pi.on("message_end", (event) => {
			const message = event.message;
			if (message.role === "assistant" && state.current && message.api !== "pi-virtual"
				&& message.stopReason !== "error" && message.stopReason !== "aborted" && message.stopReason !== "length") cooldowns.delete(key(state.current.model));
		});
		pi.on("agent_before_settle", (event, ctx) => {
			if (event.outcome === "aborted" || event.continue) return;
			const failure = ctx.sessionManager.getBranch().findLast((entry) => entry.type === "message");
			if (failure?.type !== "message" || failure.message.role !== "assistant") return;
			if (failure.message.stopReason !== "error" && failure.message.stopReason !== "length") return;
			if (!state.current || failure.message.api === "pi-virtual") return;
			const reason = failure.message.stopReason === "length" ? msg.outputTruncated : failure.message.errorMessage ?? "model error";
			if (task.phase !== "idle" && task.failure === undefined) fail(state.current.model, reason, failure.message.stopReason === "error");
			return { entries: [...event.entries, { type: "context_edit", targetId: failure.id, replacement: null }], continue: true };
		});
	};
	// 重配（换角色或思考档）后忘掉上一次选定：下一次选定一定报给 onChange，即使选回同一个原子——调用方在重配时清掉了它记的原子。
	return { model, extension, configure: (next, level) => { chain = next; override = level; state.current = undefined; }, dispose: () => { routes.delete(`${provider}/${id}`); runtime.unregisterVirtualModel(provider, id); } };
}
