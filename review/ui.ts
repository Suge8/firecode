/**
 * /fire-review 的界面接管：esc 取消的只读编辑器与终端标题。
 *
 * 审查进度不在这里画：它经占用频道（busy.ts）发布，由输入框外壳嵌进上边框，界面只此一处。
 * Working 指示的可见性归输入框外壳（statusbar）统一管理，这里不碰。
 */
import { basename } from "node:path";
import {
	CustomEditor,
	type ExtensionContext,
	type KeybindingsManager,
} from "@earendil-works/pi-coding-agent";
import type { EditorComponent, EditorTheme, TUI } from "@earendil-works/pi-tui";
import { clip } from "../format.js";
import { msg } from "./messages.js";

type EditorFactory = NonNullable<ReturnType<ExtensionContext["ui"]["getEditorComponent"]>>;
const editors = new WeakMap<EditorFactory, ReviewEditor>();

/** 宿主每次替换编辑器都从默认编辑器复制旧边框色与动作，自己的编辑器原地锁定。 */
export function reviewable(create: (...args: Parameters<EditorFactory>) => ReviewEditor): EditorFactory {
	const factory: EditorFactory = (...args) => {
		const editor = create(...args);
		editors.set(factory, editor);
		return editor;
	};
	return factory;
}

/**
 * 审查等模型结论时（排队/审查中/顾问仲裁）接管编辑器：禁止输入，esc/Ctrl+C 随时取消。
 * 返回解锁函数，还原成锁定前的编辑器工厂（可能是别的扩展设置的自定义编辑器）。
 *
 * 不能用全局输入钩子比对裸 \x1b：终端开启增强键盘协议后 esc 是带修饰的序列，
 * 字面量比较会漏。这里统一走 keybindings 匹配。
 * awaiting_fix 相不接管——那时是执行模型在改代码，用户应能正常输入与中断。
 */
function lockEditor(ctx: ExtensionContext, cancel: () => void): () => void {
	const previous = ctx.ui.getEditorComponent();
	const editor = previous && editors.get(previous);
	if (editor) return editor.lock(cancel);
	ctx.ui.setEditorComponent((tui, theme, keys) => {
		const locked = new ReviewEditor(tui, theme, keys, previous?.(tui, theme, keys));
		locked.lock(cancel);
		return locked;
	});
	return () => ctx.ui.setEditorComponent(previous);
}

export class ReviewEditor extends CustomEditor {
	private cancel?: () => void;

	constructor(
		tui: TUI,
		theme: EditorTheme,
		private readonly keys: KeybindingsManager,
		private readonly frame?: EditorComponent,
	) {
		super(tui, theme, keys);
		if (frame instanceof CustomEditor) this.actionHandlers = frame.actionHandlers;
	}

	lock(cancel: () => void): () => void {
		this.cancel = cancel;
		this.tui.requestRender();
		return () => {
			this.cancel = undefined;
			this.tui.requestRender();
		};
	}

	override handleInput(data: string): void {
		if (!this.cancel) return super.handleInput(data);
		if (this.keys.matches(data, "app.interrupt") || this.keys.matches(data, "app.clear")) return this.cancel();
		// 应用级按键（切模型、展开工具、退出……）与扩展快捷键照常工作；文字输入与提交一律吞掉：插话会污染本轮审查的会话证据。
		if (this.onExtensionShortcut?.(data)) return;
		if (this.keys.matches(data, "app.exit")) return this.onCtrlD?.();
		for (const [action, handler] of this.actionHandlers) {
			if (this.keys.matches(data, action)) return handler();
		}
	}

	override render(width: number): string[] {
		if (!this.cancel) return super.render(width);
		if (this.frame?.borderColor) this.frame.borderColor = this.borderColor;
		const lines = this.frame?.render(width) ?? [this.renderTopBorder(width, 0), this.renderBottomBorder(width, 0)];
		if (lines.length < 2) return [...lines];
		const keys = this.keys.getKeys("app.interrupt").join("/").replaceAll("escape", "esc") || "esc";
		const hint = clip(msg.ui.editorHint(keys), width, "end", "");
		return [lines[0], `\x1b[2m${hint}\x1b[22m`, lines[lines.length - 1]];
	}
}

/** 一场审查的界面接管：终端标题与只读编辑器，各自记着要还原的东西；只在有 UI 的会话里使用。 */
export class ReviewUi {
	private unlockEditor: (() => void) | undefined;
	private titleShown = false;

	/** 标题始终写明审查轮次；canCancel 为真（等模型结论）时才接管编辑器，修复/总结相把输入交还用户。 */
	show(ctx: ExtensionContext, round: number, canCancel: boolean, cancel: () => void): void {
		this.showTitle(ctx, round);
		if (!canCancel) return this.releaseEditor();
		this.unlockEditor ??= lockEditor(ctx, cancel);
	}

	clear(ctx: ExtensionContext): void {
		if (this.titleShown) ctx.ui.setTitle(restoredTitle(ctx));
		this.titleShown = false;
		this.releaseEditor();
	}

	private showTitle(ctx: ExtensionContext, round: number): void {
		const who = sessionLabel(ctx);
		this.titleShown = true;
		ctx.ui.setTitle(`${msg.ui.reviewing}${round > 0 ? ` R${round}` : ""}${who ? ` · ${who}` : ""}`);
	}

	private releaseEditor(): void {
		this.unlockEditor?.();
		this.unlockEditor = undefined;
	}
}

/** 向用户指认会话：会话名，没有名字时用工作目录名。 */
export function sessionLabel(ctx: ExtensionContext): string {
	return ctx.sessionManager.getSessionName() || basename(ctx.sessionManager.getCwd());
}

/**
 * 与宿主默认终端标题同一写法，手抄自 pi 的 InteractiveMode.updateTerminalTitle
 * （packages/coding-agent/src/modes/interactive/interactive-mode.ts）。
 * 宿主没有不依赖格式的还原办法，v1.1.0 源码核对过：ctx.ui.setTitle 只是直写终端的 OSC，没有“交还宿主”的取值；
 * updateTerminalTitle 是私有方法，只在启动、会话切换与 session_info_changed 时被宿主自己调用，
 * 扩展触发后者的唯一公开入口 pi.setSessionName 会往会话里追加一条 session_info 记录；
 * APP_TITLE 也没有从包入口导出（官方示例 titlebar-spinner 同样手抄）。
 * 不改标题则看不到终端标签页里的审查状态，审查进度在输入框边框上已有。保留标题，升级 pi 时核对宿主标题格式并同步这里。
 */
function restoredTitle(ctx: ExtensionContext): string {
	const name = ctx.sessionManager.getSessionName();
	const dir = basename(ctx.sessionManager.getCwd());
	return name ? `π - ${name} - ${dir}` : `π - ${dir}`;
}
