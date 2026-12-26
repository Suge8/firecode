/** 机器消息（指挥官事件、审查卡）的一行投影：卡片与折叠展开态共用，数据只来自信封正文。 */
import type { Theme } from "@earendil-works/pi-coding-agent";
import { type EnvelopeTag, parseEnvelopes } from "../deliver.js";
import { clip, firstSentence } from "../format.js";
import { msg } from "../messages.js";
import { termPattern } from "../review/messages.js";
import { CHAT_GUTTER } from "./line.js";

export interface MachineEntry {
	/** 一行标题：信封正文第一行原样。 */
	title: string;
	/** 正文首句，没有则为空。 */
	preview: string;
	/** 画失败色：只认生产端声明的事实——Master 事件带“错误：”分节，审查卡的 details.tone 为 warning/error。 */
	alarm: boolean;
	/** 画提醒色：旧会话里首个分节是“结论：”的 Master 事件（审查未通过），不是失败。 */
	caution?: boolean;
	/** Master 事件才有：标题第一个空格前的子代理名。 */
	worker?: string;
	/** Master 事件的首个分节是“错误：”：子代理失败。 */
	failed?: boolean;
	/** 落定类 Master 事件的子代理本次运行时长；有它即触发摘要行的到达高亮。 */
	duration?: string;
}

/** 正文分节标记独占一行（如“回复：”“错误：”，词汇见 messages.ts 的 envelope，生产端同源）；预览取首个分节之后的正文。 */
const SECTIONS: ReadonlySet<string> = new Set(Object.values(msg.envelope.sections));
const ERROR_SECTION = msg.envelope.sections.error;
const VERDICT_SECTION = msg.envelope.sections.verdict;
const escape = (literal: string) => literal.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
const RUN_TIME = new RegExp(`^${escape(msg.envelope.elapsed + msg.envelope.thisRun)} (\\S+)`, "mu");
/** 审查卡生产端（review/card.ts）在 details.tone 里声明的失败色。 */
const ALARM_TONES = new Set(["warning", "error"]);
/**
 * 审查卡正文里的发现标题（“## 发现 1：…”）与原因行（“原因：…”），以及不是结论的行：模型分节、模型清单、卡点、分隔线与用时脚注。
 * 字段名取自 review/messages.ts 的 terms（生产端同源），两种语言都认：会话历史可能跨语言，
 * 只认当前语言会让切换语言前的旧卡片预览退化成第一句非结论正文。
 */
const FINDING = new RegExp(`^#{1,6}\\s*${termPattern((terms) => terms.finding)}\\s*[^：:]*[：:]\\s*(.+)$`, "mu");
const REASON = new RegExp(`^${termPattern((terms) => terms.reason)}[：:]\\s*(.+)$`, "mu");
const REVIEW_NOISE = new RegExp(
	`^(?:\\*\\*${termPattern((terms) => terms.model)}[ ·].*\\*\\*|${termPattern((terms) => terms.models)}[：:].*|${termPattern((terms) => terms.blocker)}[：:].*|---|${termPattern((terms) => terms.elapsed)}[：:].*)$`,
	"u",
);

/** review/state.ts 多审查者通过汇总的一行：“• 模型短名：结论”。 */
const MODEL_BULLET = /^•\s*[^\s：:]+[：:]\s*/u;

/** details 是承载信封的 CustomMessage 的 details（审查卡带 tone）。 */
export function machineEntries(text: string, details?: unknown): MachineEntry[] | undefined {
	return parseEnvelopes(text)?.map(({ tag, body }) => entryOf(tag, body, details));
}

function entryOf(tag: EnvelopeTag, body: string, details: unknown): MachineEntry {
	const [heading = "", ...rest] = body.split("\n");
	if (tag === "firecode_goal" || tag === "firecode_closing") return { title: heading, preview: firstSentence(rest.join("\n")), alarm: false };
	if (tag === "firecode_review")
		return { title: heading, preview: reviewPreview(rest), alarm: ALARM_TONES.has((details as { tone?: string } | undefined)?.tone ?? "") };
	// 结局只看首个分节（event-format.ts 把定结局的分节放在最前）：后面的回复是子代理原话，里面独占一行的“错误：”“结论：”不算。
	// 预览只取分节里给人看的正文：没有分节的事件（通知、被中断）正文是写给模型的指令，↳ 只显示标题。
	const marker = rest.findIndex((line) => SECTIONS.has(line.trim()));
	const section = marker < 0 ? undefined : rest[marker].trim();
	const failed = section === ERROR_SECTION;
	const content = marker < 0 ? "" : rest.slice(marker + 1).filter((line) => !RUN_TIME.test(line)).join("\n");
	const duration = RUN_TIME.exec(body)?.[1];
	return {
		title: heading,
		preview: firstSentence(content),
		alarm: failed,
		...(section === VERDICT_SECTION ? { caution: true } : {}),
		worker: heading.split(" ", 1)[0],
		failed,
		...(duration ? { duration } : {}),
	};
}

/** 审查卡的预览是结论：首条发现标题，否则原因，否则第一句非模型名的正文（多审查者汇总行去掉“• 模型：”前缀）。 */
function reviewPreview(lines: string[]): string {
	const text = lines.join("\n");
	const pick = FINDING.exec(text)?.[1] ?? REASON.exec(text)?.[1];
	const body = lines.filter((line) => !REVIEW_NOISE.test(line.trim())).map((line) => line.replace(MODEL_BULLET, ""));
	return firstSentence(pick ?? body.join("\n"));
}

/** “↳ 标题 · 时长 首句”；不铺背景，可直接用 clip 截断。宿主在聊天区右缘画滚动条，留一列给它，截断才由 clip 加省略号。 */
export function machineLine(entry: MachineEntry, theme: Theme, width: number): string {
	const tone = entry.alarm ? "error" : entry.caution ? "warning" : undefined;
	const head = `${theme.fg(tone ?? "success", "↳")} ${theme.fg(tone ?? "text", entry.title)}`;
	const duration = entry.duration ? `${theme.fg("dim", " · ")}${theme.fg("muted", entry.duration)}` : "";
	const preview = entry.preview ? ` ${theme.fg("muted", entry.preview)}` : "";
	return clip(`${head}${duration}${preview}`, Math.max(1, width - CHAT_GUTTER));
}
