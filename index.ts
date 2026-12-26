/**
 * FireCode：个人 pi 定制层——启动横幅、状态栏、工具行渲染、预设、会话命名，
 * Claude 订阅适配、OpenAI 请求层、对抗审查、按需 Master、/goal 与收尾自查。各功能可在 config.jsonc 的 features 里单独关闭。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { CONFIG_PATH, seedConfig } from "./config-file.js";
import { type Feature, loadConfig } from "./config.js";
import { registerHeader } from "./header.js";
import { msg } from "./messages.js";
import { registerClaudeFiles } from "./provider/claude-files.js";
import { registerClaudeSub } from "./provider/claude-sub.js";
import { registerOpenAINative } from "./provider/openai-native/index.js";
import { registerBackground } from "./background/index.js";
import { registerClosing } from "./closing/index.js";
import { registerHerdrProjection } from "./session/herdr-projection.js";
import { registerStats } from "./session/stats.js";
import { registerStatusBar } from "./statusbar/index.js";
import { registerToolRendering } from "./tools/index.js";
import { registerGoal } from "./goal/index.js";
import { registerCardRenderer } from "./review/card.js";
import { registerReview } from "./review/index.js";
import { registerWorkerGuard } from "./master/guard.js";
import { registerMaster } from "./master/index.js";
import { InProcessSessionPool, loadingSubsession } from "./spawn.js";
import { registerRoundRecorder } from "./round.js";
import { registerSiblingRead } from "./sibling-read.js";
import { registerSleepGuard } from "./sleep-guard.js";
import { registerTruncatedWriteGuard } from "./truncated-write.js";
import { registerToday } from "./today.js";

type SimpleFeature = Exclude<Feature, "review" | "master" | "openaiNative" | "goal" | "closing">;

const REGISTRARS: Record<SimpleFeature, (pi: ExtensionAPI) => void> = {
	header: registerHeader,
	tools: registerToolRendering,
	stats: registerStats,
	claudeSub: registerClaudeSub,
	claudeFiles: registerClaudeFiles,
	statusbar: registerStatusBar,
};

/** 只属于交互主会话的功能：子会话（Worker）没有界面与命令入口，注册了只会白占资源。 */
const MAIN_ONLY = new Set<SimpleFeature>(["header", "tools", "stats", "statusbar"]);

/**
 * subsession：Worker 子会话，由池把主会话这一份注册进去（见 spawn.ts 的 firecode）。
 * pool 是进程里唯一的子会话池：主会话建一个，Master 与审查共用它——
 * 模型运行时只读一次，也只有一处登记谁持有哪个会话文件；子会话注册时由池把自己传回来。
 */
export function registerFirecode(
	pi: ExtensionAPI,
	subsession = false,
	pool: InProcessSessionPool = new InProcessSessionPool({ firecode: (child) => registerFirecode(child, true, pool) }),
): void {
	let seeding = subsession ? undefined : seedConfigNotice();
	const { config, problems, featuresBroken } = loadConfig();
	const reviewEnabled = config.features.review !== false;
	// 轮记录不属于任何可关的功能：每个会话（含子代理）都写，界面、Master 耗时与子代理视图都只读它。
	// 这一行是全部宿主事件顺序的锚点：同一事件的处理器按注册顺序跑，它先登记轮记录自己的 agent_settled，再经 watchBusy 装上忙闲状态机（busy.ts）。
	// 挪动它或把别的注册提到它前面不会报错，只会静默出错。依赖它的：
	// - busy.ts 的 busyView：状态机最先安装，其余功能拉取时一个事件都没漏；
	// - round.ts：轮记录先拿到 aborted，歇下边沿才写得出“已中断”；
	// - goal/index.ts：歇下边沿先于 /goal 自己的 agent_settled，被中止的回合从轮记录读终态；
	// - master/outbox.ts 的 expectResume：歇下边沿先于 Master 的 resumeIfStranded，所以待补唤醒要在 agent_before_settle 就算上；
	// - review 注册在最后（见下）：总结回合 agent_settled 时忙闲状态机先把回合置为不在跑，审查再放占用，firecode:waiting 的先后保证靠它。
	registerRoundRecorder(pi);
	registerTruncatedWriteGuard(pi);
	registerSleepGuard(pi);
	registerSiblingRead(pi);
	registerToday(pi);
	// 关闭请求选项也不能让已有原生检查点静默丢失历史。压缩钩子只有一个：原生先决定，不接时交给后台模型链。
	registerOpenAINative(pi, config.features.openaiNative !== false, registerBackground(pi, pool, subsession));
	for (const [feature, register] of Object.entries(REGISTRARS) as [SimpleFeature, (pi: ExtensionAPI) => void][]) {
		if (config.features[feature] === false || (subsession && MAIN_ONLY.has(feature))) continue;
		register(pi);
	}
	// 子会话到此为止：不带 Master 本体（只注册 checkout 守卫）、/goal、收尾自查与审查。级联抑制是代码规则，不靠进程环境；配置问题由主会话报。
	if (subsession) {
		if (config.features.master !== false) registerWorkerGuard(pi);
		// 1.20 及以前子代理会话里也跑审查：打开它的全过程视图时，留下的结果卡照旧渲染。
		registerCardRenderer(pi);
		return;
	}
	// 注册顺序就是同一事件上各处理器的执行顺序，review 留在最后不动。
	if (config.features.master !== false) registerMaster(pi, pool);
	// 验收走 review 的同一个开审入口，review 关着时目标由模型自己声明完成。goal 节有问题时不注册（问题已进启动警告）。
	const goal = config.features.goal !== false && config.goal
		? registerGoal(pi, reviewEnabled ? (objective, ctx) => startReview(objective, ctx, true) : undefined)
		: undefined;
	// 在 /goal 之后：它看先注册的有没有接手这次停下。
	if (config.features.closing !== false) registerClosing(pi, goal?.live ?? (() => false));
	// herdr 投影没有开关：herdr 之外自我禁用。
	registerHerdrProjection(pi);
	// 历史卡渲染与 checkpoint 收口不受 feature 开关控制；开关只控制命令和执行循环。
	// features 整节类型错误会被安全回退成全关，但那是配置坏而非用户关闭：不封存 checkpoint。
	const startReview = registerReview(pi, pool, { enabled: reviewEnabled, configBroken: featuresBroken, focusNote: goal?.focusNote });
	// 宿主按注册顺序等待：后台、指挥官和审查先收口，最后由主会话关闭共享池。
	pi.on("session_shutdown", () => pool.close());

	if (problems.length === 0 && !seeding) return;
	pi.on("session_start", (_event, ctx) => {
		if (seeding) {
			// 无界面（print 等）时成功提示无处可显示，但失败必须到 stderr，不能静默。
			if (ctx.hasUI) ctx.ui.notify(seeding.message, seeding.level);
			else if (seeding.level === "error") console.error(seeding.message);
			seeding = undefined;
		}
		if (problems.length) ctx.ui.notify(msg.startup.problems(problems), "warning");
	});
}

type SeedNotice = { message: string; level: "info" | "error" };

/** 主会话加载时补默认配置，必须先于 loadConfig；子会话不写盘。提示留到 session_start 有 UI 时显示。 */
function seedConfigNotice(): SeedNotice | undefined {
	try {
		return seedConfig()
			? { message: msg.startup.seeded(CONFIG_PATH), level: "info" }
			: undefined;
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		return { message: msg.startup.seedFailed(CONFIG_PATH, reason), level: "error" };
	}
}

/** 宿主从磁盘加载的入口。子会话里宿主另读的这份不注册：池已注册主会话那一份。 */
export default function firecode(pi: ExtensionAPI): void {
	if (loadingSubsession()) return;
	registerFirecode(pi);
}
