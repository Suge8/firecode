/**
 * /fire-review：对抗性审查插件的入口。
 *
 * 职责分界：领域状态只活在纯 reducer（state.ts）里，一场审查的副作用由 run.ts 的 Run 执行；
 * 本文件只做注册与会话级事件分发。运行时状态按会话隔离：pi 在同一进程内对同一 cwd 复用扩展模块实例，
 * 主会话与每个 Worker 子会话共用本文件，registerReview 各自持有一份当前 Run，模块级不留任何会话状态。
 * 渲染器在此无条件注册，live 与 reload 外观一致。
 */
import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "../config.js";
import type { InProcessSessionPool } from "../spawn.js";
import { registerCardRenderer } from "./card.js";
import { CheckpointWriter, readCheckpoint, recordRefusal, sealCheckpoint } from "./checkpoint.js";
import { msg } from "./messages.js";
import { sessionLabel } from "./ui.js";
import { errorText, Run, type RunHost } from "./run.js";
import { CANCEL_REVIEW_ARG, REVIEW_COMMAND } from "./outcome.js";
import { initialState, isActive } from "./state.js";

export interface ReviewOptions {
	/** 用户关闭 review 功能：只封存遗留的活动 checkpoint。 */
	enabled?: boolean;
	/** features 配置坏掉不是关闭：保留 checkpoint，修好配置重启后继续恢复。 */
	configBroken?: boolean;
	/** 开审时接在关注点后面的话（验收不接）：会话里别的功能要审查者知道的现状，没有就给 undefined。 */
	focusNote?: (ctx: ExtensionContext) => string | undefined;
}

/**
 * 在这个会话发起一场审查（先排队，歇下后开审）；被拒时返回原因，原因已按 refuse 记录并通知。
 * acceptance：目标验收，focus 是目标原文，审查者换成验收立场，其余（轮次、顾问、修复反馈、结局）与审查相同。
 */
export type StartReview = (focus: string, ctx: ExtensionContext, acceptance?: boolean) => string | undefined;

/**
 * pool：审查/顾问会话开在这个池里，进程里唯一的子会话池，由入口传入，本模块不自建。
 * 返回值是命令之外唯一的开审入口，与命令同一条路；Master 的 self_review 工具用它。
 */
export function registerReview(pi: ExtensionAPI, pool: InProcessSessionPool, { enabled = true, configBroken = false, focusNote }: ReviewOptions = {}): StartReview {
	// 渲染器与开关解耦：关闭 review 后历史卡 reload 仍使用原生结果卡样式。
	registerCardRenderer(pi);
	if (!enabled) {
		if (!configBroken) pi.on("session_start", (_event, ctx) => settleDisabledCheckpoint(pi, ctx));
		return () => msg.command.off;
	}
	let current: Run | undefined;
	const host: RunHost = {
		pi,
		pool,
		ended: (run) => {
			if (current === run) current = undefined;
		},
	};

	pi.registerCommand(REVIEW_COMMAND, {
		description: msg.command.description,
		// 取消不依赖配置能否解析：配置坏掉时也要能停掉已在跑的审查。
		handler: async (args, ctx) => {
			if (args.trim() === CANCEL_REVIEW_ARG) cancelReview(ctx);
			else startReview(args, ctx);
		},
	});
	pi.on("session_start", (_event, ctx) => resume(ctx));
	// 宿主保证 resources_discover 在整次 session_start（含所有异步 handler）完成后发出。
	pi.on("resources_discover", (_event, ctx) => current?.advance(ctx));
	pi.on("agent_start", () => current?.agentStarted());
	// 只有最终落定才判回合结局；后续 handler 若再触发模型，agent_start 互锁会先停审查。
	pi.on("agent_settled", (event, ctx) => current?.agentSettled(event, ctx));
	pi.on("session_shutdown", (event, ctx) => current?.shutdown(event.reason, ctx));

	function startReview(args: string, ctx: ExtensionContext, acceptance = false): string | undefined {
		// 配置解析失败不能让命令无声失败：pi 会捕获 handler 异常，用户只会看到什么都没发生。
		// 命令与恢复两个入口共用同一判定：任何一个静默回退默认模型都会花真钱跑错模型。
		const loaded = loadConfig().review;
		if ("error" in loaded) return refuse(ctx, loaded.error, "error");
		if (current) return refuse(ctx, msg.command.alreadyRunning, "info");
		const input = args.trim();
		if (!acceptance && input.startsWith("--")) return refuse(ctx, msg.command.invalidArgs, "error");
		const focus = acceptance ? input : [input, focusNote?.(ctx)].filter(Boolean).join("\n\n");
		current = new Run(host, ctx, loaded.config, initialState(randomUUID()), new CheckpointWriter(pi));
		current.start(focus, acceptance);
	}

	function cancelReview(ctx: ExtensionContext): void {
		if (current) current.cancel();
		else if (ctx.hasUI) ctx.ui.notify(msg.command.nothingToCancel, "info");
	}

	/** 拒绝启动：有 UI 时通知，无论有无 UI 都记录——Worker 里没有 UI，Master 靠这条记录读到原因。 */
	function refuse(ctx: ExtensionContext, message: string, level: "info" | "error"): string {
		recordRefusal(pi, message);
		if (ctx.hasUI) ctx.ui.notify(message, level);
		return message;
	}

	/**
	 * 重启 / 会话恢复：从 checkpoint 重建 Run 并续跑未完成的环节。
	 * reload / new / resume / fork 是运行时替换（新 pi、新 runtime），旧 runtime 已在 session_shutdown 收口；
	 * 这里只按新会话的 checkpoint 恢复，quit 之外不 settle。
	 */
	function resume(ctx: ExtensionContext): void {
		const checkpoint = readCheckpoint(ctx, () => voidDamaged(pi, ctx));
		if (!checkpoint || !isActive(checkpoint)) return;
		// 配置问题的告警由入口统一聚合；这里保留活动 checkpoint，修好后继续恢复。
		const loaded = loadConfig().review;
		if ("error" in loaded) return;
		current = new Run(host, ctx, loaded.config, checkpoint, new CheckpointWriter(pi, checkpoint));
		current.resume();
	}

	return startReview;
}

/** 提示存档损坏并写一份空的已收口存档作废它：之后读到的是有效存档，同一会话不再重复提示。 */
function voidDamaged(pi: ExtensionAPI, ctx: ExtensionContext): void {
	if (ctx.hasUI) ctx.ui.notify(msg.notify.checkpointDamaged(sessionLabel(ctx)), "error");
	try {
		sealCheckpoint(pi, initialState(randomUUID()));
	} catch (error) {
		if (ctx.hasUI) ctx.ui.notify(msg.notify.cannotSealOld(errorText(error)), "error");
	}
}

function settleDisabledCheckpoint(pi: ExtensionAPI, ctx: ExtensionContext): void {
	const checkpoint = readCheckpoint(ctx);
	if (!checkpoint || !isActive(checkpoint)) return;
	try {
		sealCheckpoint(pi, checkpoint);
	} catch (error) {
		if (ctx.hasUI) ctx.ui.notify(msg.notify.cannotSealOld(errorText(error)), "error");
	}
}
