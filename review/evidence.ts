/**
 * 会话证据组装：取会话分支 entries 转纯文本，按 token 预算裁剪。
 *
 * 根因规避：首条用户消息是原始需求锚点，固定保留，不参与预算竞争；
 * 预算只裁剪中间的旧消息，从最新往前保留最近工作，审查者既知道要什么也知道做了什么。
 * assistant 的工具调用轨迹（工具名 + path/command）随消息渲染：它是范围归因的一手证据，
 * 审查者靠它判断本会话实际编辑了什么，共享 checkout 上无法归因的 diff 不得立案。
 * 普通调用和嵌套调用按各自的结果标注：外层脚本报错前可能已写入文件，也可能捕获了内层错误后正常返回。
 * 无结果的调用不标——把压缩/中止场景的真实编辑误标未完成，会反向把归因弱化成假 PASS。
 * toolResult 正文仍跳过（输出体积大且非一手证据——审查者应自行重跑验证命令）。
 */
import type { AssistantMessage, NestedToolCallRecord, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { textOf } from "../format.js";
import { msg } from "./messages.js";

const DEFAULT_EVIDENCE_TOKENS = 24_000;
/** 单条消息渲染上限，防单条超长消息撑爆预算。 */
const MESSAGE_MAX_CHARS = 3_000;

interface Render {
	/** 会话文件：截断标记据此告诉审查者完整原文在哪里。内存会话没有。 */
	sessionFile?: string;
	results: ReadonlyMap<string, ToolResultMessage>;
}

export function buildEvidence(
	entries: readonly SessionEntry[],
	{ budgetTokens = DEFAULT_EVIDENCE_TOKENS, sessionFile }: { budgetTokens?: number; sessionFile?: string } = {},
): string {
	const results = new Map<string, ToolResultMessage>();
	for (const entry of entries) {
		if (entry.type !== "message" || entry.message.role !== "toolResult") continue;
		const result = entry.message;
		if (result.isError || result.nestedCalls) results.set(result.toolCallId, result);
	}
	const render: Render = { ...(sessionFile ? { sessionFile } : {}), results };
	const blocks = entries.flatMap((entry) => renderEntry(entry, render));
	if (blocks.length === 0) return "";
	// 锚点必须是首条用户消息（原始需求）：它之前可能排着其他扩展的可显示消息，
	// 盲取第一块会把真正的需求锚点让进预算竞争、在长会话里被裁掉。
	const anchorIndex = Math.max(
		0,
		blocks.findIndex((block) => block.role === "user"),
	);
	const anchor = blocks[anchorIndex];
	const rest = blocks.filter((_, index) => index !== anchorIndex);
	const recent: string[] = [];
	let used = estimateTokens(anchor.text);
	let omitted = 0;
	for (let index = rest.length - 1; index >= 0; index -= 1) {
		const block = rest[index];
		const cost = estimateTokens(block.text);
		// 超预算就停：保留的必须是连续的最近后缀，省略标记才指得对位置。
		if (used + cost > budgetTokens) {
			omitted = index + 1;
			break;
		}
		recent.push(block.text);
		used += cost;
	}
	recent.reverse();
	return [anchor.text, ...(omitted > 0 ? [msg.evidence.gap(omitted)] : []), ...recent].join("\n\n");
}

type EvidenceBlock = { text: string; role?: "user" };

function renderEntry(entry: SessionEntry, render: Render): EvidenceBlock[] {
	switch (entry.type) {
		case "message": {
			const { message } = entry;
			if (message.role === "user")
				return [
					{
						text: `## ${msg.evidence.user}\n${clip(textOf(message.content), render)}`,
						role: "user" as const,
					},
				];
			if (message.role === "assistant")
				return [{ text: `## ${msg.evidence.assistant}\n${assistantBody(message.content, render)}` }];
			return [];
		}
		case "custom_message": {
			if (entry.display !== true) return [];
			return [{ text: `## ${msg.evidence.custom(entry.customType)}\n${clip(textOf(entry.content), render)}` }];
		}
		case "compaction":
		case "branch_summary": {
			if (!entry.summary) return [];
			const label = entry.type === "compaction" ? msg.evidence.compaction : msg.evidence.branchSummary;
			return [{ text: `## ${label}\n${clip(entry.summary, render)}` }];
		}
		default:
			return [];
	}
}

/** assistant 正文 = 文本段 + 工具调用轨迹；纯工具回合也因此留下编辑记录。 */
function assistantBody(content: AssistantMessage["content"], render: Render): string {
	const lines = [clip(textOf(content), render)];
	for (const part of content) {
		if (part.type !== "toolCall") continue;
		const result = render.results.get(part.id);
		lines.push(toolCallLine(part, render, result?.isError ? "error" : undefined));
		const nested = result?.nestedCalls;
		if (!nested) continue;
		for (const call of nested.calls) lines.push(`  ${toolCallLine(call, render, call.status)}`);
		if (!nested.complete) lines.push(`  ${msg.evidence.incompleteCalls}`);
	}
	return lines.filter(Boolean).join("\n");
}

function toolCallLine(call: ToolCall | NestedToolCallRecord, render: Render, status?: NestedToolCallRecord["status"]): string {
	const args = call.arguments;
	const target = typeof args?.path === "string" ? args.path : typeof args?.command === "string" ? args.command : "";
	const suffix = status === "error" ? msg.evidence.failedCall : status === "unfinished" ? msg.evidence.unfinishedCall : "";
	return `[${call.name}] ${clipLine(target, render)}`.trimEnd() + suffix;
}

/** 单行轨迹上限：防超长 bash 命令撑大证据块；路径不受影响。 */
const TOOL_LINE_MAX_CHARS = 200;

function clipLine(text: string, { sessionFile }: Render) {
	const single = text.replace(/\s+/gu, " ").trim();
	if (single.length <= TOOL_LINE_MAX_CHARS) return single;
	const note = msg.evidence.lineTruncated(single.length, sessionFile ?? msg.evidence.sessionFile);
	return `${single.slice(0, TOOL_LINE_MAX_CHARS)}${note}`;
}

/**
 * 截断处必须写明是证据组装的截断：裸省略号会被审查者当成回复本身没写完（长交付物曾因此连判 FAIL）。
 * 完整原文在会话文件里，审查者能用 read 自行核对。
 */
function clip(text: string, { sessionFile }: Render) {
	if (text.length <= MESSAGE_MAX_CHARS) return text.trim();
	const note = msg.evidence.messageTruncated(text.length, MESSAGE_MAX_CHARS, sessionFile ?? msg.evidence.sessionFile);
	return `${text.slice(0, MESSAGE_MAX_CHARS).trim()}\n${note}`;
}

/**
 * 粗略 token 估计：CJK 每字 1 token，其余按 4 字符/token。
 * 用于预算裁剪的相对量级，不追求精确。
 */
function estimateTokens(text: string): number {
	let cjk = 0;
	let other = 0;
	for (const char of text) {
		if (isCjk(char)) cjk += 1;
		else other += 1;
	}
	return Math.ceil(cjk + other / 4);
}

function isCjk(char: string) {
	const code = char.codePointAt(0) ?? 0;
	return (
		(code >= 0x4e00 && code <= 0x9fff) ||
		(code >= 0x3400 && code <= 0x4dbf) ||
		(code >= 0xf900 && code <= 0xfaff)
	);
}
