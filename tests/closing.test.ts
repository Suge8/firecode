import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installFaux } from "./faux-host.ts";
import { TEST_REVIEW_CONFIG, featuresOnly, firecodeModulePath, loadFirecodeModule, PI_AI_COMPAT_URL, PI_AI_URL, PI_CODING_AGENT_URL } from "./loader.ts";
import { until } from "./until.ts";

const { fauxAssistantMessage, fauxToolCall } = await import(PI_AI_COMPAT_URL) as any;
const { getCurrentSystemPrompt } = await import(PI_AI_URL) as any;
const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } = await import(PI_CODING_AGENT_URL) as any;

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const tool = (name: string) => ({
	name, label: name, description: name, parameters: { type: "object", properties: {}, additionalProperties: false },
	execute: async () => ({ content: [{ type: "text", text: "done" }], details: {} }),
});
const work = () => fauxAssistantMessage(fauxToolCall("work", {}), { stopReason: "toolUse" });
const say = (text: string) => fauxAssistantMessage(text);

/** 真实主会话（registerFirecode）+ faux 供应商：answer 按顺序回答每次请求，记下每次请求的系统提示与最后一条消息。 */
async function setup(answer: (index: number) => unknown, { mode = "rpc", features = ["closing"] }: { mode?: string; features?: string[] } = {}) {
	const directory = await mkdtemp(join(tmpdir(), "firecode-closing-"));
	const cwd = join(directory, "project");
	const agentDir = join(directory, "agent");
	await Promise.all([mkdir(cwd), mkdir(agentDir)]);
	process.env.PI_CODING_AGENT_DIR = agentDir;
	await writeFile(join(agentDir, "settings.json"), JSON.stringify({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" }));
	const faux = await installFaux(agentDir, ["test/session"]);
	const requests: { system: string; last: string }[] = [];
	faux.setResponses(Array.from({ length: 20 }, () => (context: any) =>
		answer(requests.push({ system: getCurrentSystemPrompt(context.messages) ?? "", last: JSON.stringify(context.messages.at(-1)) }) - 1)));

	const options = { configJsonc: JSON.stringify({ review: TEST_REVIEW_CONFIG, features: await featuresOnly(...features) }) };
	const { registerFirecode } = await loadFirecodeModule("index.ts", options) as any;
	const { InProcessSessionPool } = await import(await firecodeModulePath("spawn.ts", options)) as any;
	const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
	const resourceLoader = new DefaultResourceLoader({
		cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true, noContextFiles: true,
		extensionFactories: [{ name: "firecode", factory: (pi: any) => registerFirecode(pi, false, new InProcessSessionPool()) }],
	});
	await resourceLoader.reload();
	const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json") });
	const { session } = await createAgentSession({
		cwd, agentDir, resourceLoader, settingsManager, sessionManager: SessionManager.inMemory(cwd), modelRuntime,
		model: modelRuntime.getModel("test", "session"), tools: ["work", "goal_complete"], customTools: [tool("work")],
	});
	const errors: string[] = [];
	const ui = { notify() {}, setStatus() {}, setTitle() {}, setWidget() {}, setEditorComponent() {}, getEditorComponent: () => undefined };
	await session.bindExtensions({ mode, uiContext: ui, onError: (error: any) => errors.push(error.error) });
	cleanups.push(async () => {
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
		faux.unregister();
		await rm(directory, { recursive: true, force: true });
	});
	const branch = () => session.sessionManager.getBranch();
	const shown = () => branch().filter((entry: any) => entry.type === "custom_message" && entry.display);
	return { session, requests, errors, branch, shown };
}

test("动过工具的一轮停下前自查：又做了事就再查一次，没有可做的那条回复就是交回的话；再说一句重新算起", async () => {
	const answers = [work(), say("做完了，手机上没验"), work(), say("手机上也验了"), say("都好了，不用你做什么"), work(), say("改了"), say("改好了")];
	const { session, requests, errors, shown } = await setup((index) => answers[index]);

	await session.prompt("做这件事");
	await session.waitForIdle();
	expect(errors).toEqual([]);
	// 开工、工具后、自查一（补做）、工具后、自查二（没有了）。
	expect(requests).toHaveLength(5);
	expect(requests[0].system).toContain("收尾自查");
	expect(requests.map(({ last }) => last.includes("firecode_closing"))).toEqual([false, false, true, false, true]);
	expect(session.getLastAssistantText()).toBe("都好了，不用你做什么");
	expect(shown()).toEqual([]);

	await session.prompt("再改一处");
	await session.waitForIdle();
	expect(requests).toHaveLength(8);
	expect(requests[7].last).toContain("firecode_closing");
}, 20_000);

test("每次自查都又动了工具：三次为止", async () => {
	const { session, requests } = await setup((index) => (index % 2 ? say("又做了一点") : work()));
	await session.prompt("做这件事");
	await session.waitForIdle();
	expect(requests.filter(({ last }) => last.includes("firecode_closing"))).toHaveLength(3);
	expect(requests).toHaveLength(8);
}, 20_000);

test("不该自查的：只说话没动工具、一次性运行、出错的回合；目标进行中只有目标自己续跑", async () => {
	const talk = await setup(() => say("这个按钮在右上角"));
	await talk.session.prompt("按钮在哪");
	await talk.session.waitForIdle();
	expect(talk.requests).toHaveLength(1);

	const print = await setup((index) => (index ? say("答案") : work()), { mode: "print" });
	await print.session.prompt("算一下");
	await print.session.waitForIdle();
	expect(print.requests).toHaveLength(2);
	expect(print.requests[0].system).not.toContain("收尾自查");

	const broken = await setup((index) => (index ? fauxAssistantMessage("", { stopReason: "error", errorMessage: "boom" }) : work()));
	await broken.session.prompt("做这件事");
	await broken.session.waitForIdle();
	expect(broken.requests).toHaveLength(2);

	const answers = [work(), say("做了一部分"), fauxAssistantMessage(fauxToolCall("goal_complete", {}), { stopReason: "toolUse" }), say("目标完成"), say("交回")];
	const goal = await setup((index) => answers[index], { features: ["closing", "goal"] });
	await goal.session.prompt("/goal 做完两部分");
	await until(() => goal.requests.length === 5);
	await goal.session.waitForIdle();
	expect(goal.requests.map(({ last }) => last.includes("firecode_closing"))).toEqual([false, false, false, false, true]);
	expect(goal.requests[2].last).toContain("继续朝目标推进");
}, 30_000);

test("用户新设 /goal 后自查次数重新计算", async () => {
	const { session, requests, errors } = await setup((index) => index === 8
		? fauxAssistantMessage(fauxToolCall("goal_complete", {}), { stopReason: "toolUse" })
		: index < 8 && index % 2 === 0 ? work() : say("完成"), { features: ["closing", "goal"] });
	await session.prompt("改第一处");
	await session.waitForIdle();
	expect(requests).toHaveLength(8);
	await session.prompt("/goal 改第二处");
	await until(() => requests.length >= 10);
	await session.waitForIdle();
	expect(errors).toEqual([]);
	expect(requests.slice(8).filter(({ last }) => last.includes("firecode_closing"))).toHaveLength(1);
}, 20_000);

test("用户取消排队中的目标验收，暂停前不插入自查", async () => {
	const { session, requests, branch, errors } = await setup(async (index) => {
		if (!index) return fauxAssistantMessage(fauxToolCall("goal_complete", {}), { stopReason: "toolUse" });
		if (index === 1) await session.prompt("/fire-review --cancel");
		return say("交付说明");
	}, { features: ["closing", "goal", "review"] });
	await session.prompt("/goal 改完验收");
	await until(() => requests.length >= 2);
	await session.waitForIdle();
	expect(errors).toEqual([]);
	expect(branch().filter((entry: any) => entry.customType === "firecode-goal").map((entry: any) => entry.data.status)).toEqual(["active", "verifying", "paused"]);
	expect(requests.filter(({ last }) => last.includes("firecode_closing"))).toHaveLength(0);
}, 20_000);
