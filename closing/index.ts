/**
 * 收尾自查：动过工具的一轮要停下时，追加一行让会话先查还有没有自己能做完的，有就接着做，没有就写交回给用户的那条回复。
 *
 * 规则挂在系统提示段里，只有一份；停下时只追加一行，走 /goal 续跑的同一个口子（agent_before_settle 返回 continue，宿主原地再跑一次请求）。
 * 判断还有没有事的是会话模型自己，不另请小模型看最后一条回复：小模型没有上下文，拿真实会话对过，该接着做的与该停的它分不开。
 * 查完没有只看会话分支：上一行自查之后没再动过工具，就是没有能做的了，那条回复就是交回的话。
 * 从哪里数起：上一次歇下或上一句人类输入。只认后者不够，/goal 开的工没有人类消息。
 * 那一行不显示：界面把同一轮里先前的回复收起来，用户只看到查完的那一条。
 */
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { busyView } from "../busy.js";
import { boundaryMessage, wrapEnvelope } from "../deliver.js";
import { readPrompt } from "../i18n.js";
import { isHumanEntry, roundFromEntry } from "../round.js";
import { msg } from "./messages.js";

const CLOSING_MESSAGE = "firecode-closing";
/** 一段最多自查几次：每次都又做了事的会话到此交回，不无止境地给自己找活。 */
const MAX_CHECKS = 3;
const RULES = readPrompt(new URL("./prompts/", import.meta.url), "closing").trim();

/** 这一段里：最近一行自查之后动过工具，而且没查满。 */
function due(branch: readonly SessionEntry[]): boolean {
	let checks = 0;
	let worked = false;
	for (const entry of branch.toReversed()) {
		if (isHumanEntry(entry) || roundFromEntry(entry)) break;
		if (entry.type === "custom_message" && entry.customType === CLOSING_MESSAGE) checks += 1;
		if (entry.type === "message" && entry.message.role === "toolResult" && checks === 0) worked = true;
	}
	return worked && checks < MAX_CHECKS;
}

/** print/json 是一次性运行，调用方等的就是第一条回复。 */
const oneShot = (ctx: ExtensionContext) => ctx.mode === "print" || ctx.mode === "json";

/** goalLive：目标还没了结（含等验收）。这时每次停下都归 /goal 管。 */
export function registerClosing(pi: ExtensionAPI, goalLive: (ctx: ExtensionContext) => boolean): void {
	pi.on("before_agent_start", (event, ctx) => {
		if (!oneShot(ctx)) event.systemPromptOptions.sections.firecode_closing = RULES;
	});
	pi.on("agent_before_settle", (event, ctx) => {
		if (oneShot(ctx) || event.outcome !== "completed") return undefined;
		// 还没到停下的时候：目标没了结，先注册的功能已在接手这次停下（/goal 刚暂停、换发凭据后重试），子代理或审查的结果会叫醒会话，或用户又说了话。
		if (goalLive(ctx) || event.continue || event.entries.length || busyView(pi).waiting || ctx.hasPendingMessages()) return undefined;
		if (!due(ctx.sessionManager.getBranch())) return undefined;
		return { entries: [boundaryMessage({ customType: CLOSING_MESSAGE, content: wrapEnvelope("firecode_closing", msg.check) }, false)], continue: true };
	});
}
