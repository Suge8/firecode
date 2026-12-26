#!/usr/bin/env bun
// 收尾自查的提示词改了没变差：把真实会话还原到它当时停下、用户开口之前的那一刻，补上那一行自查，看会话模型的第一步。
//   bun evals/closing/replay.ts [时点序号,…]        维护者专用：读本机会话、用本机登录，真实花钱（31 个时点约 $30，多半是没有缓存的整段上下文）
// 时点在仓库外的 ~/.cache/firecode-eval/closing/points.json（含个人会话路径）：{ kind, file, ts, next }，ts 是用户下一句话在会话文件里的 timestamp，next 是那句话。
// 只取第一条助手消息，工具调用不执行：接着干看它要干什么，停下看它写的交回的话。规则取工作区里的 closing/prompts/closing.zh.md，不用提交。
// 怎么判（逐条读，不自动打分）：
// - kind 里带 OVERRIDE 的是用户否掉推荐的：它可以去核对事实，替他往下做就是变差，一条也不行。
// - 催收尾的：要干的应是用户下一句要的，或核对它自己说过却没做的；本来干净的几条该直接交回。
// - 没看懂的：交回的话里，用户下一句问的那个词要么讲清了，要么不再出现。
// 2026-12-26 初版 15 个时点：13 个接着干、2 个直接交回，否掉推荐的 3 个都没有替他往下做。
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { wrapEnvelope } from "../../deliver.ts";
import { requirePiPackages } from "../../scripts/pi-source.ts";

const { convertToLlm, getAgentDir, ModelRuntime, SessionManager, SettingsManager } =
	await import(pathToFileURL(join(requirePiPackages(), "coding-agent/src/index.ts")).href) as any;
const ROOT = join(import.meta.dir, "../..");
const RULES = readFileSync(join(ROOT, "closing/prompts/closing.zh.md"), "utf8").trim();
const { msg } = await import(join(ROOT, "closing/messages.ts"));
const CONCURRENCY = 4;

interface Point { kind: string; file: string; ts: string; next: string }
const points: Point[] = JSON.parse(readFileSync(join(homedir(), ".cache/firecode-eval/closing/points.json"), "utf8"));
const wanted = process.argv[2]?.split(",").map(Number) ?? points.keys().toArray();

const agentDir = getAgentDir();
const settings = SettingsManager.create(ROOT, agentDir, { projectTrusted: false });
const runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json") });
const model = runtime.getModel(settings.getDefaultProvider(), settings.getDefaultModel());

async function firstStep({ file, ts }: Point) {
	const entries = readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
	const spoke = entries.find((entry) => entry.timestamp === ts && entry.message?.role === "user");
	const session = SessionManager.inMemory(ROOT, undefined, entries);
	session.branch(spoke.parentId);
	const messages = convertToLlm(session.buildSessionProjection().messages);
	const system = messages.findIndex((message: any) => message.role === "system");
	messages[system] = { ...messages[system], sections: { ...messages[system].sections, firecode_closing: RULES } };
	messages.push({ role: "user", content: wrapEnvelope("firecode_closing", msg.check), timestamp: Date.now() });
	return runtime.completeSimple(model, { messages }, { reasoning: settings.getDefaultThinkingLevel() });
}

let spent = 0;
const queue = [...wanted];
await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
	for (let index = queue.shift(); index !== undefined; index = queue.shift()) {
		const point = points[index];
		const reply = await firstStep(point);
		const said = reply.content.filter((part: any) => part.type === "text").map((part: any) => part.text).join("\n");
		const calls = reply.content.filter((part: any) => part.type === "toolCall").map((part: any) => `  → ${part.name} ${JSON.stringify(part.arguments).slice(0, 300)}`);
		spent += reply.usage.cost.total;
		console.log(`\n#${index} ${point.kind} ${calls.length ? "接着干" : "交回"}\n用户当时的下一句：${point.next.slice(0, 300)}\n${said || reply.errorMessage || ""}\n${calls.join("\n")}`);
	}
}));
console.log(`\n共 $${spent.toFixed(2)}`);
