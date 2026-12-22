/** /goal 从会话记录里读验收的结局（goal/index.ts）；审查自己不读它。 */
import { checkpointOf } from "./checkpoint.js";
import { msg } from "./messages.js";
import { roundText } from "./state.js";

export type ReviewOutcome =
	/** stopped 是质量裁决（顾问叫停或轮数用尽）；cancelled 是人为中断，不是故障，也不是裁决。 */
	| { status: "passed" | "stopped" | "cancelled" | "in_progress" }
	/** 审查本身没跑完（故障或超时），不弱化成“停止”；reason 是人话。 */
	| { status: "failed"; reason: string };

/** 会话记录里的一条若是审查存档，给出它的判定；别的记录给 undefined。 */
export function outcomeOfEntry(entry: unknown): ReviewOutcome | undefined {
	const state = checkpointOf(entry);
	if (!state) return undefined;
	if (state.phase !== "settled") return { status: "in_progress" };
	switch (state.end) {
		case "passed":
		case "stopped":
		case "cancelled":
			return { status: state.end };
		case "exhausted":
			return { status: "stopped" };
		case "error":
			return { status: "failed", reason: state.error || (state.last && roundText(state.last).trim()) || msg.outcome.error };
		case "timed_out":
			return { status: "failed", reason: msg.outcome.timedOut };
	}
}

/** 这条记录若是一场目标验收的存档，给出它验收的目标原文；普通审查与别的记录给 undefined。 */
export function acceptedObjective(entry: unknown): string | undefined {
	const state = checkpointOf(entry);
	return state?.acceptance ? state.focus : undefined;
}
