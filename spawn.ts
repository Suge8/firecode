import { AsyncLocalStorage } from "node:async_hooks";
import { basename, dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { type Api, clampThinkingLevel, type Context, type Model } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	createCodemodeExtension,
	DefaultResourceLoader,
	getAgentDir,
	hasTrustRequiringProjectResources,
	ModelRuntime,
	ProjectTrustStore,
	SessionManager,
	SettingsManager,
	type AgentSession,
	type ExtensionError,
	type ExtensionFactory,
	type InlineExtension,
} from "@earendil-works/pi-coding-agent";
import type { ModelAtom, ModelChain, ThinkingLevelValue } from "./config.js";
import { type Candidate, candidates, type ChainCompletion, completeOnChain, createModelRoute, followRoute, tryOnChain } from "./model-route.js";
import { msg } from "./messages.js";
import { processShared } from "./process-shared.js";
import { DEFAULT_TIMING, type Timing } from "./timing.js";

type SessionPersistence =
	| { type: "memory" }
	| { type: "file"; sessionPath: string };

interface SpawnSessionOptions {
	cwd: string;
	chain: ModelChain;
	thinkingOverride?: ThinkingLevelValue;
	onModelChange?: (atom: ModelAtom, previous?: ModelAtom, reason?: string) => void;
	tools: string[];
	excludeExtensions?: string[];
	systemPrompt: { mode: "append" | "replace"; text: string };
	contextFiles: boolean;
	persistence: SessionPersistence;
	/** 审查会话关闭自动扩展（含 FireCode）、Skill 与模板，保持评判政策不受被审项目改写。 */
	isolated?: boolean;
	/** 子会话里的扩展出错（加载后的事件处理抛错）时通知；不给就不接线，宿主丢弃这些错误。 */
	onExtensionError?: (error: ExtensionError) => void;
	/**
	 * 调用方还要不要这个会话：抛错即不要了（如它所属的票已被 kill、指挥官会话已关闭）。池在两处问：等完同一路径的打开与释放、
	 * 真正新建之前（不要就不建，原样抛出）；建好、交出之前（不要就先释放再抛出）。都在池里问，是因为同一路径的 spawn 只在这里汇合：
	 * 调用方在 spawn 之前核对挡不住“已在等释放时被 kill”；交出前问，下一次 spawn 等到的就是这一次的最终去向（持有或已在释放）。
	 */
	claim?: () => void;
}

interface SpawnedSession {
	readonly session: AgentSession;
	prompt(text: string): Promise<void>;
	/** 先中止在跑的回合，让会话内扩展按宿主契约收口（session_shutdown），再释放；resolve 即收口完成。 */
	dispose(): Promise<void>;
}

interface HeldSession {
	key: string;
	session: AgentSession;
	sessionPath?: string;
	timer?: NodeJS.Timeout;
	releasing?: Promise<void>;
	route?: Awaited<ReturnType<typeof createModelRoute>>;
	/** 宿主发了 agent_start、还没把 agent_settled 发给订阅方的那次运行：idle 等它。 */
	settling?: PromiseWithResolvers<void>;
}

export const CODEMODE_TOOL = "codemode";
/** 宿主只给 CLI 主会话装内置扩展；要 codemode 的子会话自带一份（不标 builtin：隔离会话关掉扩展时也要在），on/only 读同一份 settings。 */
const CODEMODE_EXTENSION: InlineExtension = { name: CODEMODE_TOOL, factory: createCodemodeExtension(), replaceable: true };
/**
 * 宿主让进程里所有会话共用 codemode 名额（缺省 2，每次调用现读环境变量），脚本等工具返回时也占着，满额排队 60 秒后失败。
 * 子会话与主会话同进程：不加名额的话，两个子会话各跑一条长命令就能让 codemode only 的主会话连中断都发不出。
 * 所以每个带 codemode 的子会话另加两个名额（一个运行、一个留给取消后尚未退出的），主会话原有的名额永远不被挤占。
 */
const CODEMODE_LIMIT_ENV = "PI_CODEMODE_MAX_WORKERS";
const HOST_DEFAULT_CODEMODE_WORKERS = 2;
const CODEMODE_SLOTS_PER_SESSION = 2;
// 有子会话在用时环境变量由这里独写，都释放后还原成进程里第一次读到的原值（含未设置）；登记跨模块拷贝共享。
const CODEMODE_SLOTS = processShared("codemode-slots", () => ({ original: process.env[CODEMODE_LIMIT_ENV], sessions: new Set<string>() }));

function trackCodemodeSession(key: string, live: boolean): void {
	const { original, sessions } = CODEMODE_SLOTS;
	if (live) sessions.add(key);
	else if (!sessions.delete(key)) return;
	if (sessions.size > 0) {
		const base = Number(original);
		const limit = Number.isInteger(base) && base > 0 ? base : HOST_DEFAULT_CODEMODE_WORKERS;
		process.env[CODEMODE_LIMIT_ENV] = String(limit + CODEMODE_SLOTS_PER_SESSION * sessions.size);
	} else if (original === undefined) delete process.env[CODEMODE_LIMIT_ENV];
	else process.env[CODEMODE_LIMIT_ENV] = original;
}

// 单写者登记必须进程唯一，跨模块拷贝共享。
const SESSION_WRITERS = processShared("session-writers", () => new Set<string>());
// 子会话加载扩展期间的标记，跨模块拷贝共享：宿主从磁盘另读的那份 FireCode 读到它就不注册。
const LOADING_SUBSESSION = processShared("loading-subsession", () => new AsyncLocalStorage<true>());

/** 当前是否处在本池建子会话、加载扩展的过程中。 */
export function loadingSubsession(): boolean {
	return LOADING_SUBSESSION.getStore() === true;
}

interface PoolEnvironment {
	/**
	 * 注册进非隔离子会话的 FireCode：主会话已加载的这一份。宿主为子会话从磁盘另读的 FireCode 不注册，
	 * 否则 FireCode 在会话中途更新后，主会话与子会话会跑两个版本，彼此的落盘约定（如审查 checkpoint 版本）对不上。
	 */
	firecode?: ExtensionFactory;
	/** 覆盖默认时限（见 timing.ts）：全插件唯一的时间注入点，只给端到端测试缩短等待用。 */
	timing?: Partial<Timing>;
}

/** 全插件唯一的进程内子会话入口：模型解析、单写者登记与热会话生命周期都在这里。 */
export class InProcessSessionPool {
	private readonly held = new Map<string, HeldSession>();
	/** 打开或释放中的会话：同一路径的重开等它，主会话关闭时等全部（含内存审查会话）。 */
	private readonly pending = new Map<string, Promise<void>>();
	private readonly lifetime = new AbortController();
	private runtime?: Promise<ModelRuntime>;
	private readonly releaseListeners = new Set<(sessionPath: string) => void>();
	readonly timing: Timing;

	constructor(private readonly environment: PoolEnvironment = {}) {
		this.timing = { ...DEFAULT_TIMING, ...environment.timing };
	}

	/** 刷新可用模型后解析链首选（会跑供应商鉴权，没有时限，不放在动作的返回路径上）。 */
	async resolveChain(chain: ModelChain, signal = this.lifetime.signal): Promise<ModelAtom | undefined> {
		const first = (await candidates(await this.modelRuntime(), chain, signal))[0];
		return first && { model: `${first.model.provider}/${first.model.id}`, thinking: clampThinkingLevel(first.model, first.thinking) };
	}

	/** 物理模型在配置链中首次匹配的位置。整条链只查一次可用模型，匹配顺序与路由相同。 */
	async chainIndex(chain: ModelChain, model: string, signal = this.lifetime.signal): Promise<number> {
		const list = await candidates(await this.modelRuntime(), chain, signal);
		return list.find((entry) => `${entry.model.provider}/${entry.model.id}` === model)?.index ?? -1;
	}

	/** 在链上做一次不开会话的单请求（选择、冷却与失败记账同 model-route.ts 的 completeOnChain）。 */
	async complete(chain: ModelChain, context: Context, options: { maxTokens: number; signal: AbortSignal }): Promise<ChainCompletion> {
		return completeOnChain(await this.modelRuntime(), chain, this.timing.cooldownMs, context, options);
	}

	/** 在链上逐个候选做一件活直到成功（选择、冷却与失败记账同 model-route.ts 的 tryOnChain）；attempt 拿到池的模型运行时发请求。 */
	async tryOnChain<T>(
		chain: ModelChain,
		signal: AbortSignal,
		unfit: (model: Model<Api>) => string | undefined,
		attempt: (candidate: Candidate, runtime: ModelRuntime) => Promise<T>,
	): Promise<{ value: T; model: string }> {
		const runtime = await this.modelRuntime();
		return tryOnChain(runtime, chain, this.timing.cooldownMs, signal, unfit, (candidate) => attempt(candidate, runtime));
	}

	configureRoute(sessionPath: string, chain: ModelChain, override?: ThinkingLevelValue): void {
		this.held.get(sessionPath)?.route?.configure(chain, override);
	}

	async spawn(options: SpawnSessionOptions): Promise<SpawnedSession> {
		const sessionPath = options.persistence.type === "file" ? options.persistence.sessionPath : undefined;
		// 空闲释放收口期间重开同一会话（send、自动续跑）是正当的接续：等那次释放落定（成败都行，登记在 finally 里放开），
		// 而不是撞上还没放开的单写者登记报“已持有”。落定后的登记检查与占位仍在同一同步段，并发 spawn 照样只放行一个。
		// 还在建的同一路径同理：建它的一方可能已不要它（所属的指挥官会话关闭后才建好），等它有了去向再判。
		for (let earlier; sessionPath && (earlier = this.pending.get(sessionPath));) await earlier;
		this.claim(options);
		if (sessionPath && SESSION_WRITERS.has(sessionPath)) throw new Error(msg.spawn.held(sessionPath));
		const key = sessionPath ?? `memory:${crypto.randomUUID()}`;
		return this.track(key, this.create(options, key, sessionPath));
	}

	private claim(options: SpawnSessionOptions): void {
		this.lifetime.signal.throwIfAborted();
		options.claim?.();
	}

	/** 操作的成败交给发起方。等同一路径的调用者只关心它落定后还有没有人持有。 */
	private track<T>(key: string, operation: Promise<T>): Promise<T> {
		const settled = () => {
			if (this.pending.get(key) === done) this.pending.delete(key);
		};
		const done = operation.then(settled, settled);
		this.pending.set(key, done);
		return operation;
	}

	private async create(options: SpawnSessionOptions, key: string, sessionPath: string | undefined): Promise<SpawnedSession> {
		if (sessionPath) SESSION_WRITERS.add(sessionPath);

		const codemode = options.tools.includes(CODEMODE_TOOL);
		let created: AgentSession;
		let partial: AgentSession | undefined;
		let route: Awaited<ReturnType<typeof createModelRoute>> | undefined;
		try {
			const agentDir = getAgentDir();
			const runtime = await this.modelRuntime();
			route = await createModelRoute(runtime, options.chain, this.timing.cooldownMs, options.thinkingOverride, options.onModelChange);
			// 加载器与会话共用同一个 SettingsManager：项目信任只判定一次，两处读到的设置也不会分叉；压缩设置按路由到的物理模型查。
			const settingsManager = followRoute(SettingsManager.create(options.cwd, agentDir, { projectTrusted: false }));
			settingsManager.setProjectTrusted(projectTrusted(options.cwd, agentDir, settingsManager));
			const loader = new DefaultResourceLoader({
				cwd: options.cwd,
				agentDir,
				settingsManager,
				noContextFiles: !options.contextFiles,
				extensionFactories: [
					...(codemode ? [CODEMODE_EXTENSION] : []),
					...(!options.isolated && this.environment.firecode ? [{ name: "firecode", factory: this.environment.firecode, hidden: true }] : []),
					...(route ? [{ name: "firecode-route", factory: route.extension, hidden: true }] : []),
				],
				noExtensions: options.isolated,
				noSkills: options.isolated,
				noPromptTemplates: options.isolated,
				...(options.systemPrompt.mode === "replace"
					? { systemPrompt: options.systemPrompt.text }
					: { appendSystemPrompt: [options.systemPrompt.text] }),
				extensionsOverride: (base) => ({
					...base,
					extensions: base.extensions.filter((extension) =>
						!matchesExtension(extension.path, options.excludeExtensions ?? [])),
				}),
			});
			await LOADING_SUBSESSION.run(true, () => loader.reload());
			if (loader.getExtensions().errors.length)
				throw new Error(msg.spawn.extensionErrors(JSON.stringify(loader.getExtensions().errors)));
			const sessionManager = makeSessionManager(options.persistence, options.cwd);
			const result = await createAgentSession({
				cwd: options.cwd,
				// 与模型解析同一份：不传时宿主会为每个子会话重读一次 auth.json 与 models.json。共用的后果：某个子会话里
				// 扩展注册的 provider 对同池其他子会话也可见（宿主把它写进这份运行时，升级 pi 时重核）。
				modelRuntime: runtime,
				model: route.model,
				tools: options.tools,
				resourceLoader: loader,
				settingsManager,
				sessionManager,
			});
			partial = result.session;
			await partial.bindExtensions({ mode: "print", ...(options.onExtensionError ? { onError: options.onExtensionError } : {}) });
			created = partial;
		} catch (error) {
			partial?.dispose();
			route?.dispose();
			if (sessionPath) SESSION_WRITERS.delete(sessionPath);
			throw error;
		}

		const held: HeldSession = { key, session: created, sessionPath, route };
		// 建会话即挂上、随会话 dispose 失效，所以每次运行的开始与收尾都看得到（idle 的判据）。
		created.subscribe((event) => {
			if (event.type === "agent_start") held.settling ??= Promise.withResolvers();
			else if (event.type === "agent_settled") {
				held.settling?.resolve();
				held.settling = undefined;
			}
		});
		this.held.set(key, held);
		if (codemode) trackCodemodeSession(key, true);
		try {
			this.claim(options);
		} catch (error) {
			await this.release(held);
			throw error;
		}
		return {
			session: created,
			prompt: (text) => created.prompt(text),
			dispose: () => this.release(held),
		};
	}

	/** 热会话被释放（空闲到期或 dispose）后通知持有方放掉对它的订阅与引用；返回退订函数。 */
	onRelease(listener: (sessionPath: string) => void): () => void {
		this.releaseListeners.add(listener);
		return () => this.releaseListeners.delete(listener);
	}

	private modelRuntime(): Promise<ModelRuntime> {
		const { signal } = this.lifetime;
		signal.throwIfAborted();
		return this.runtime ??= ModelRuntime.create({ signal });
	}

	/**
	 * 等池里的子会话真正空闲，再在它上面开回合（prompt 或 triggerTurn）。宿主的 waitForIdle 在 agent_settled 处理器还在跑时就返回
	 * （那时 isIdle 已为 true），此刻的 prompt 与 triggerTurn 被宿主推迟到处理器跑完、调用当场返回而不开回合，回合就没人跟踪了。
	 * 宿主没有“处理器还在跑”的公开状态，只在全部处理器跑完后才把 agent_settled 发给订阅方；所以真正空闲 = waitForIdle 返回，
	 * 且最近一个 agent_start 已等到它的 agent_settled。处理器里又开了运行就再等一轮。
	 */
	async idle(session: AgentSession): Promise<void> {
		for (;;) {
			await session.waitForIdle();
			const settling = [...this.held.values()].find((held) => held.session === session)?.settling;
			if (!settling) return;
			await settling.promise;
		}
	}

	/** 纯查询：不改变释放计时（视图、steer、interrupt 只看不占）。 */
	getSession(sessionPath: string): AgentSession | undefined {
		return this.held.get(sessionPath)?.session;
	}

	/** 占用热会话：取消空闲释放计时，直到调用方再次 markIdle。只有要在它上面开回合的一方调用。 */
	hold(sessionPath: string): AgentSession | undefined {
		const held = this.held.get(sessionPath);
		if (!held) return undefined;
		this.clearTimer(held);
		return held.session;
	}

	/** 何时可释放只由调用方判定：池不按会话事件自判释放；超时后释放热会话，档案与 JSONL 保留。 */
	markIdle(sessionPath: string): void {
		const held = this.held.get(sessionPath);
		if (!held) return;
		this.clearTimer(held);
		held.timer = setTimeout(() => void this.release(held), this.timing.idleSessionMs);
		held.timer.unref?.();
	}

	async dispose(sessionPath: string): Promise<boolean> {
		const held = this.held.get(sessionPath);
		if (!held) return false;
		await this.release(held);
		return true;
	}

	/**
	 * 释放全部落盘的（Worker）会话。内存会话（审查）归创建它的一方 dispose，不在此列：
	 * 池由 Master 与审查共用，Master 关闭时不能顺手掐掉审查会话。
	 */
	async disposeWorkers(): Promise<void> {
		await Promise.all([...this.held.values()].filter((held) => held.sessionPath).map((held) => this.release(held)));
	}

	/** 只在主会话离开时关闭。重载会另建一个池，旧池必须先交还会话文件和模型运行时。 */
	async close(): Promise<void> {
		this.lifetime.abort();
		const pending = [...this.pending.values()];
		for (const held of this.held.values()) pending.push(this.release(held));
		const results = await Promise.allSettled(pending);
		const runtime = await this.runtime;
		if (runtime) {
			// Pi 1.11 起可同时停止目录刷新与鉴权。最低支持版本 1.6 只能等已开始的凭据写入。
			if ("dispose" in runtime && typeof runtime.dispose === "function") await runtime.dispose();
			else await runtime.settleCredentialWrites();
		}
		for (const result of results) if (result.status === "rejected") throw result.reason;
	}

	/**
	 * 镜像宿主替换会话的顺序：先中止在跑的回合并等它落定，再 session_shutdown 让扩展收口，最后 dispose 作废上下文。
	 * session_shutdown 是会话给扩展的最后一个事件：少了第一步，dispose 中止的那一轮会在它之后才发 agent_settled，
	 * 扩展在已收口、上下文已作废的会话上重新挂起计时与状态。
	 * 落定只等 Timing.abortSettleMs：模型流卡在半开连接上时宿主的 abort 永不返回，过了照旧收口，不让一条卡死的流拖住调用方。
	 */
	private release(held: HeldSession): Promise<void> {
		if (held.releasing) return held.releasing;
		held.releasing = (async () => {
			this.clearTimer(held);
			if (this.held.get(held.key) === held) this.held.delete(held.key);
			try {
				await Promise.race([
					Promise.all([held.session.abort(), held.settling?.promise]),
					sleep(this.timing.abortSettleMs, undefined, { ref: false }),
				]);
				await held.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			} finally {
				held.session.dispose();
				held.route?.dispose();
				// 会话作废、脚本已被中止后才收回名额。
				trackCodemodeSession(held.key, false);
				if (held.sessionPath) {
					SESSION_WRITERS.delete(held.sessionPath);
					for (const listener of this.releaseListeners) listener(held.sessionPath);
				}
			}
		})();
		return this.track(held.key, held.releasing);
	}

	private clearTimer(held: HeldSession): void {
		if (held.timer) clearTimeout(held.timer);
		held.timer = undefined;
	}
}

/**
 * 子会话的项目信任，与宿主非交互路径同一判定：没有需要信任的项目资源就信任；否则取信任存储里离 cwd 最近的显式决定，
 * 没有决定时看全局 defaultProjectTrust 是否为 always。子会话无法弹窗询问，所以 ask 按不信任；
 * 主会话里只对本次会话生效、没写进信任存储的选择，子会话看不到，同样按不信任。
 */
function projectTrusted(cwd: string, agentDir: string, settings: SettingsManager): boolean {
	if (!hasTrustRequiringProjectResources(cwd)) return true;
	return new ProjectTrustStore(agentDir).get(cwd) ?? settings.getDefaultProjectTrust() === "always";
}

function makeSessionManager(persistence: SessionPersistence, cwd: string): SessionManager {
	if (persistence.type === "memory") return SessionManager.inMemory(cwd);
	return SessionManager.open(persistence.sessionPath, dirname(persistence.sessionPath), cwd);
}

function matchesExtension(path: string, exclusions: string[]): boolean {
	return exclusions.some((excluded) => excluded === path || excluded === basename(path));
}
