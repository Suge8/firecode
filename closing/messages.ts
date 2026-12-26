/** closing/ 的文案：停下前追加给模型的那一行。规则正文在 prompts/。 */
import { defineMessages } from "../i18n.js";

export const msg = defineMessages({
	zh: { check: "收尾自查：还有自己能做完的就接着做，没有就写交回的话。" },
	en: { check: "Closing check: carry on with anything you can still finish yourself; if there is nothing, write the handoff." },
});
