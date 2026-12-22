import type { Lang } from "../i18n";

// 宣传片本身的文案在 firecode-promo 仓库；这里只有区块的标题、说明和播放控件的无障碍文字
export const copy = {
	en: {
		title: "FireCode in under a minute.",
		lede: "One sentence sends sub-agents to work in parallel. Before a high-risk change is merged, a sub-agent that had no part in it hunts for defects and proves each one with a failing test. Its author fixes them, and the result reaches you.",
		videoLabel: "FireCode film: one sentence in, sub-agents work in parallel, each change is reviewed by someone who did not write it, the one that fails its tests is fixed by its author, and the commander checks the merged work before delivery",
		play: "Play the film",
		pause: "Pause the film",
	},
	zh: {
		title: "一分钟看懂",
		lede: "你说一句话，指挥官派出子代理并行干活。高风险改动合并前，换一个没参与的子代理来挑毛病，每条都用会失败的测试证明；谁写的谁修，修好了才交到你手里。",
		videoLabel: "FireCode 宣传片：一句话进来，子代理并行干活，合并前换人来审，测试没过的打回给原作者修，指挥官终审后交付",
		play: "播放宣传片",
		pause: "暂停宣传片",
	},
} satisfies Record<Lang, Record<string, string>>;
