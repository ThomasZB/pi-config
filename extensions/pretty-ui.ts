/**
 * Theme-aware editor, markdown, collapsible reasoning and tool history.
 * File modifications retain their own preview. Running work shares one pulse
 * with the prompt, and completed work falls back to static summaries.
 */

import { homedir } from "node:os";
import {
	AssistantMessageComponent,
	CompactionSummaryMessageComponent,
	CustomEditor,
	type ExtensionAPI,
	type SessionEntry,
	formatReadLineRange,
	getLanguageFromPath,
	getMarkdownTheme,
	highlightCode,
	InteractiveMode,
	type KeybindingsManager,
	type ReadToolDetails,
	type Theme,
	ToolExecutionComponent,
	UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import {
	type Component,
	Container,
	type EditorTheme,
	Markdown,
	type TuiMouseEvent,
	ScrollView,
	Spacer,
	sliceByColumn,
	Text,
	type TUI,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";

import { stripVTControlCharacters } from "node:util";
import type { SubagentDetails } from "./subagent/index.ts";
import { compactionLabel, rejected, reused } from "./compaction/notice.ts";

const PROMPT_PREFIX_WIDTH = 2;
const GLOBAL_STATE_KEY = Symbol.for("pretty-ui:globalState");

const reduceMotion = process.env.PI_REDUCE_MOTION === "1";

interface GlobalPrettyState {
	theme?: Theme;
	tui?: TUI;
	lastInteractiveMode?: any;
	activeEditor?: ArrowPromptEditor;
	keepFullHistory?: boolean;
	hoverTarget: any;
	hoverSubRow: number;
	lastMoveScreenKey: string;
	targetClaimedOnMove: boolean;
	agentBusy: boolean;
	lastActiveRenderAt: number;
	animTimer?: ReturnType<typeof setInterval>;
	lastFrameAt?: number;
}

function getGlobalState(): GlobalPrettyState {
	const g = globalThis as any;
	if (!g[GLOBAL_STATE_KEY]) {
		g[GLOBAL_STATE_KEY] = {
			theme: undefined,
			tui: undefined,
			lastInteractiveMode: undefined,
			keepFullHistory: true,
			hoverTarget: null,
			hoverSubRow: -1,
			lastMoveScreenKey: "",
			targetClaimedOnMove: false,
			agentBusy: false,
			lastActiveRenderAt: 0,
			animTimer: undefined,
		} satisfies GlobalPrettyState;
	}
	if (g[GLOBAL_STATE_KEY].keepFullHistory === undefined) {
		g[GLOBAL_STATE_KEY].keepFullHistory = true;
	}
	return g[GLOBAL_STATE_KEY];
}

function setActiveTheme(t: Theme): void {
	getGlobalState().theme = t;
}

function getActiveTheme(): Theme | undefined {
	return getGlobalState().theme;
}

function setActiveTui(tui?: TUI): void {
	if (tui) {
		getGlobalState().tui = tui;
	}
}

// Interpolate only truecolor foregrounds. Indexed palettes and unstyled terminals
// keep their original colors, including when the theme changes mid-session.
function tint(base: string, accent: string, amount: number): string {
	const rgb = /\x1b\[38;2;(\d+);(\d+);(\d+)m/;
	const from = rgb.exec(base);
	const to = rgb.exec(accent);
	if (!from || !to) return accent;
	const mixed = [1, 2, 3].map(i => Math.round(Number(from[i]) * (1 - amount) + Number(to[i]) * amount));
	return accent.replace(rgb, `\x1b[38;2;${mixed.join(";")}m`);
}

function pulse(text: string): string {
	const accent = fg("accent", text);
	if (reduceMotion) return accent;
	const phase = (1 - Math.cos(performance.now() * Math.PI / 1200)) / 2;
	return tint(fg("borderMuted", text), accent, 0.35 + 0.65 * phase);
}

function disclosure(expanded: boolean, hovered: boolean): string {
	return fg(hovered ? "accent" : "muted", expanded ? "▾" : "▸");
}

// Timings and change counts share a right edge. Hints only occupy spare space.
function summaryRow(width: number, title: string, detail = "", hint = ""): string {
	if (width <= 0) return "";
	const right = visibleWidth(detail) + 8 <= width ? detail : "";
	const room = width - (right ? visibleWidth(right) + 2 : 0);
	let left = truncateToWidth(title, room, "…");
	if (hint && visibleWidth(left) + visibleWidth(hint) + 2 <= room) left += "  " + fg("accent", hint);
	return right ? left + " ".repeat(width - visibleWidth(left) - visibleWidth(right)) + right : left;
}

function markAnimationActive(): void {
	const st = getGlobalState();
	st.lastActiveRenderAt = Date.now();
	ensureAnimTimer();
}

function ensureAnimTimer(): void {
	const st = getGlobalState();
	if (st.animTimer) return;
	st.animTimer = setInterval(() => {
		const now = Date.now();
		// Keep running while agentBusy is true or an active streaming/tool render happened within the last 600ms
		if (!st.agentBusy && now - st.lastActiveRenderAt > 600) {
			clearInterval(st.animTimer);
			st.animTimer = undefined;
			return;
		}
		// Token, input and resize events already draw the pulse. Fill gaps only.
		if (now - (st.lastFrameAt ?? 0) >= (reduceMotion ? 450 : 30)) st.tui?.requestRender();
	}, reduceMotion ? 500 : 50);
	st.animTimer.unref?.();
}

function stopAnimTimerIfIdle(): void {
	const st = getGlobalState();
	st.agentBusy = false;
	st.lastActiveRenderAt = 0;
	if (st.animTimer) {
		clearInterval(st.animTimer);
		st.animTimer = undefined;
	}
	st.tui?.requestRender();
}

function claimHover(target: any, subRow = 0): boolean {
	const st = getGlobalState();
	st.targetClaimedOnMove = true;
	if (st.hoverTarget !== target || st.hoverSubRow !== subRow) {
		st.hoverTarget = target;
		st.hoverSubRow = subRow;
		return true;
	}
	return false;
}

function isHovered(target: any, subRow?: number): boolean {
	const st = getGlobalState();
	if (st.hoverTarget !== target) return false;
	if (subRow === undefined) return true;
	return st.hoverSubRow === subRow;
}

// Safe styling helpers that use the active Theme if available, or getMarkdownTheme() fallback
const fg = (color: any, text: string): string => {
	const t = getActiveTheme();
	if (t) {
		try {
			return t.fg(color, text);
		} catch {
			// fall through
		}
	}
	try {
		const md = getMarkdownTheme();
		switch (color) {
			case "accent":
			case "mdLink":
				return md.link(text);
			case "warning":
			case "bashMode":
			case "mdHeading":
				return md.heading(text);
			case "success":
			case "toolDiffAdded":
				return md.codeBlock(text);
			case "error":
			case "toolDiffRemoved":
				return md.bold(text);
			case "toolTitle":
			case "mdCode":
				return md.code(text);
			case "dim":
			case "borderMuted":
				return md.codeBlockBorder(text);
			default:
				return md.quote(text);
		}
	} catch {
		return text;
	}
};

const bold = (text: string): string => {
	const t = getActiveTheme();
	if (t) return t.bold(text);
	try {
		return getMarkdownTheme().bold(text);
	} catch {
		return `\x1b[1m${text}\x1b[22m`;
	}
};

const italic = (text: string): string => {
	const t = getActiveTheme();
	if (t) return t.italic(text);
	try {
		return getMarkdownTheme().italic(text);
	} catch {
		return `\x1b[3m${text}\x1b[23m`;
	}
};

function shortenPath(filePath: string): string {
	if (!filePath) return "";
	const home = homedir();
	if (filePath.startsWith(home)) {
		return `~${filePath.slice(home.length)}`;
	}
	return filePath;
}

function formatDuration(durationMs?: number): string {
	if (durationMs === undefined || durationMs < 50) return "";
	if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
	if (durationMs >= 60_000) return elapsedLabel(durationMs);
	return `${(durationMs / 1000).toFixed(1)}s`;
}

function extractText(result?: { content?: Array<{ type: string; text?: string }> }): string {
	if (!result?.content) return "";
	const block = result.content.find((c) => c.type === "text");
	return block?.text ?? "";
}

// ============================================================================
// 1. Rich Markdown Patch (clean headings, framed code blocks, bullets & bold)
// ============================================================================
const ORIG_RENDER_TOKEN_KEY = Symbol.for("pretty-ui:origRenderToken");
const ORIG_RENDER_LIST_KEY = Symbol.for("pretty-ui:origRenderList");
const ORIG_RENDER_INLINE_KEY = Symbol.for("pretty-ui:origRenderInline");

let prettyMarkdownEnabled = true;
let compactToolsEnabled = true;

function installRichMarkdownRenderer(): void {
	const proto = Markdown.prototype as any;

	if (!proto[ORIG_RENDER_TOKEN_KEY]) {
		proto[ORIG_RENDER_TOKEN_KEY] = proto.renderToken;
	}
	if (!proto[ORIG_RENDER_LIST_KEY]) {
		proto[ORIG_RENDER_LIST_KEY] = proto.renderList;
	}
	if (!proto[ORIG_RENDER_INLINE_KEY]) {
		proto[ORIG_RENDER_INLINE_KEY] = proto.renderInlineTokens;
	}

	const origRenderToken = proto[ORIG_RENDER_TOKEN_KEY];
	const origRenderList = proto[ORIG_RENDER_LIST_KEY];
	const origRenderInline = proto[ORIG_RENDER_INLINE_KEY];

	proto.renderInlineTokens = function (tokens: any[], styleContext?: any): string {
		if (!prettyMarkdownEnabled || !Array.isArray(tokens)) {
			return origRenderInline.call(this, tokens, styleContext);
		}
		const isCustomContext = styleContext !== undefined;
		const resolvedStyleContext = styleContext ?? this.getDefaultInlineStyleContext();
		const { stylePrefix } = resolvedStyleContext;

		let result = "";
		for (const token of tokens) {
			if (token.type === "strong" && !isCustomContext) {
				const boldStyleFn = (t: string) => this.theme.bold(t);
				const inner = this.renderInlineTokens(token.tokens || [], {
					applyText: boldStyleFn,
					stylePrefix: this.getStylePrefix(boldStyleFn),
				});
				result += boldStyleFn(inner) + stylePrefix;
			} else if (token.type === "codespan") {
				result += this.theme.code(token.text) + stylePrefix;
			} else {
				result += origRenderInline.call(this, [token], resolvedStyleContext);
			}
		}
		while (stylePrefix && result.endsWith(stylePrefix)) {
			result = result.slice(0, -stylePrefix.length);
		}
		return result;
	};

	proto.renderToken = function (token: any, width: number, nextTokenType?: string, styleContext?: any): string[] {
		if (!prettyMarkdownEnabled) {
			return origRenderToken.call(this, token, width, nextTokenType, styleContext);
		}

		const lines: string[] = [];

		switch (token.type) {
			case "heading": {
				const depth: number = token.depth || 1;
				const headingStyleFn = (text: string) => depth <= 2
					? this.theme.heading(this.theme.bold(text)) : this.theme.bold(text);

				const headingStyleContext = {
					applyText: headingStyleFn,
					stylePrefix: this.getStylePrefix(headingStyleFn),
				};
				const headingText = this.renderInlineTokens(token.tokens || [], headingStyleContext);

				const badge = depth === 1 && width >= 6 ? fg("accent", "▎ ") : "";
				const indent = " ".repeat(visibleWidth(badge));
				for (const line of wrapTextWithAnsi(headingText, Math.max(1, width - visibleWidth(badge)))) {
					lines.push((lines.length ? indent : badge) + line);
				}
				if (nextTokenType && nextTokenType !== "space") {
					lines.push("");
				}
				return lines;
			}

			case "code": {
				const lang = (token.lang || "").trim().split(/\s+/)[0];
				const borderStyle = (s: string) => this.theme.codeBlockBorder(s);
				const frameWidth = Math.min(width, 76);
				const label = lang && frameWidth >= 10 ? ` ${truncateToWidth(lang, frameWidth - 7, "…")} ` : "";
				const start = label ? borderStyle("╭─") + this.theme.code(label) : borderStyle("╭");
				lines.push(start + borderStyle("─".repeat(Math.max(0, frameWidth - visibleWidth(start)))));

				const codeInnerWidth = Math.max(1, width - 2);
				const rawCodeLines: string[] = this.theme.highlightCode
					? this.theme.highlightCode(token.text, lang)
					: String(token.text ?? "")
							.split("\n")
							.map((l: string) => this.theme.codeBlock(l));

				const leftBar = width > 2 ? borderStyle("│ ") : "";
				for (const hlLine of rawCodeLines) {
					const wrapped = wrapTextWithAnsi(hlLine, codeInnerWidth);
					if (wrapped.length === 0) {
						lines.push(leftBar);
					} else {
						for (const wLine of wrapped) {
							lines.push(`${leftBar}${wLine}`);
						}
					}
				}

				lines.push(borderStyle(`╰${"─".repeat(Math.max(0, frameWidth - 1))}`));
				if (nextTokenType && nextTokenType !== "space") {
					lines.push("");
				}
				return lines;
			}

			case "hr": {
				lines.push(this.theme.hr("┄".repeat(Math.min(width, 64))));
				if (nextTokenType && nextTokenType !== "space") {
					lines.push("");
				}
				return lines;
			}

			case "blockquote": {
				const rendered: string[] = origRenderToken.call(this, token, width, nextTokenType, styleContext);
				const oldBorder = this.theme.quoteBorder("│ ");
				const newBorder = this.theme.quoteBorder("▎ ");
				return rendered.map((l) => (l.startsWith(oldBorder) ? newBorder + l.slice(oldBorder.length) : l));
			}

			default:
				return origRenderToken.call(this, token, width, nextTokenType, styleContext);
		}
	};

	proto.renderList = function (token: any, depth: number, width: number, styleContext?: any): string[] {
		if (!prettyMarkdownEnabled) {
			return origRenderList.call(this, token, depth, width, styleContext);
		}

		const lines: string[] = [];
		const indent = "  ".repeat(depth);
		const startNumber = typeof token.start === "number" ? token.start : 1;
		const bullets = ["• ", "◦ ", "▪ "];

		for (let i = 0; i < token.items.length; i++) {
			const item = token.items[i];
			const isLastItem = i === token.items.length - 1;

			let markerFormatted: string;
			let markerPlainWidth: number;

			if (item.task) {
				if (item.checked) {
					markerFormatted = this.theme.codeBlock("☑ ");
					markerPlainWidth = 2;
				} else {
					markerFormatted = this.theme.codeBlockBorder("☐ ");
					markerPlainWidth = 2;
				}
			} else if (token.ordered) {
				const numStr = `${startNumber + i}. `;
				markerFormatted = this.theme.listBullet(this.theme.bold(numStr));
				markerPlainWidth = visibleWidth(numStr);
			} else {
				const bulletChar = bullets[Math.min(depth, bullets.length - 1)]!;
				markerFormatted = this.theme.listBullet(bulletChar);
				markerPlainWidth = visibleWidth(bulletChar);
			}

			const firstPrefix = indent + markerFormatted;
			const continuationPrefix = indent + " ".repeat(markerPlainWidth);
			const itemWidth = Math.max(1, width - visibleWidth(firstPrefix));
			let renderedAnyLine = false;

			for (const itemToken of item.tokens) {
				if (itemToken.type === "list") {
					lines.push(...this.renderList(itemToken, depth + 1, width, styleContext));
					renderedAnyLine = true;
					continue;
				}
				const itemLines = this.renderToken(itemToken, itemWidth, undefined, styleContext);
				for (const line of itemLines) {
					for (const wrappedLine of wrapTextWithAnsi(line, itemWidth)) {
						const linePrefix = renderedAnyLine ? continuationPrefix : firstPrefix;
						lines.push(linePrefix + wrappedLine);
						renderedAnyLine = true;
					}
				}
			}

			if (!renderedAnyLine) {
				lines.push(firstPrefix);
			}
			if (token.loose && !isLastItem) {
				lines.push("");
			}
		}

		return lines;
	};
}

// ============================================================================
// 2. Collapsible reasoning
// ============================================================================
const ORIG_ASSISTANT_UPDATE_KEY = Symbol.for("pretty-ui:origAssistantUpdate");
const ORIG_ASSISTANT_SET_HIDE_KEY = Symbol.for("pretty-ui:origAssistantSetHide");

function hasVisibleAssistantText(msg: any): boolean {
	if (!msg || !Array.isArray(msg.content)) return false;
	if (msg.content.some((c: any) => c.type === "text" && typeof c.text === "string" && c.text.trim().length > 0)) {
		return true;
	}
	const hasTools = msg.content.some((c: any) => c.type === "toolCall");
	if (msg.stopReason === "length") return true;
	if (!hasTools && (msg.stopReason === "aborted" || msg.stopReason === "error")) return true;
	return false;
}

function isAssistantShowingAnything(comp: any): boolean {
	if (!comp || !comp.lastMessage) return false;
	if (hasVisibleAssistantText(comp.lastMessage)) return true;
	if (comp.__forceExpandThinking) return true;
	if (comp.thinkingVisibilityOverrides && comp.thinkingVisibilityOverrides.size > 0) {
		for (const val of comp.thinkingVisibilityOverrides.values()) {
			if (val === false) return true;
		}
	}
	const hasTools = comp.lastMessage.content?.some((c: any) => c.type === "toolCall");
	if (comp.isStreaming && !hasTools) {
		const hasThinking = comp.lastMessage.content?.some(
			(c: any) => c.type === "thinking" && typeof c.thinking === "string" && c.thinking.trim().length > 0,
		);
		if (hasThinking) return true;
	}
	return false;
}

class InteractiveThinkingBlock implements Component {
	private host: any;
	private runIndex: number;
	private fullThinking: string;
	private lineCount: number;
	private lastLine: string;
	private hasTextAfter: boolean;
	private hasTools: boolean;

	constructor(
		host: any,
		runIndex: number,
		fullThinking: string,
		lineCount: number,
		lastLine: string,
		hasTextAfter: boolean,
		hasTools: boolean,
	) {
		this.host = host;
		this.runIndex = runIndex;
		this.fullThinking = fullThinking;
		this.lineCount = lineCount;
		this.lastLine = lastLine;
		this.hasTextAfter = hasTextAfter;
		this.hasTools = hasTools;
	}

	private isHidden(): boolean {
		const defaultHidden = !this.host.__forceExpandThinking;
		return this.host.thinkingVisibilityOverrides?.get(this.runIndex) ?? defaultHidden;
	}

	invalidate(): void {}

	render(width: number): string[] {
		const pad = " ".repeat(this.host.outputPad ?? 1);
		const hidden = this.isHidden();
		const hovered = isHovered(this.host, this.runIndex);

		if (this.host.isStreaming && !this.hasTextAfter && !this.hasTools && hidden) {
			markAnimationActive();
			const snippet = this.lastLine.replace(/^#+\s*/, "");
			return [summaryRow(width, `${pad}${pulse("◉")} ${fg("accent", "思考中")}  ${fg("thinkingText", snippet)}`)];
		}

		const title = fg(hovered ? "accent" : "muted", hidden ? "已思考" : "思考过程");
		const header = summaryRow(width, `${pad}${disclosure(!hidden, hovered)} ${title} ${fg("dim", `· ${this.lineCount} 行`)}`,
			"", hovered ? "Ctrl+T" : "");
		if (hidden) return [header];
		const lines = [header];
		const bodyPrefix = `${pad}  ${fg("borderMuted", "│")} `;
		const innerWidth = Math.max(1, width - visibleWidth(bodyPrefix));
		for (const rawLine of this.fullThinking.split("\n")) {
			const wrapped = wrapTextWithAnsi(italic(fg("thinkingText", rawLine)), innerWidth);
			if (wrapped.length === 0) {
				lines.push(bodyPrefix);
			} else {
				for (const w of wrapped) {
					lines.push(`${bodyPrefix}${w}`);
				}
			}
		}
		return lines;
	}

	handleMouse(event: TuiMouseEvent) {
		if (event.type === "move") {
			const changed = claimHover(this.host, this.runIndex);
			return { handled: true, render: changed };
		}
		if (event.type === "click" && event.button === "left") {
			const hidden = this.isHidden();
			this.host.thinkingVisibilityOverrides.set(this.runIndex, !hidden);
			if (this.host.lastMessage) {
				this.host.updateContent(this.host.lastMessage, this.host.isStreaming);
			}
			return { handled: true, render: true };
		}
		return undefined;
	}
}

function createPrettyMarkdownTransform(
	messageType: "assistant" | "assistant-thinking" | "summary",
	isStreaming: () => boolean,
	transformers: unknown,
	messageId?: string,
	timestamp?: number,
): ((markdown: string, availableWidth: number) => string) | undefined {
	if (!Array.isArray(transformers) || transformers.length === 0) return undefined;
	return (markdown: string, availableWidth: number) => {
		let transformedMarkdown = markdown;
		const context = {
			messageType,
			isStreaming: isStreaming(),
			availableWidth,
			messageId,
			timestamp,
		};
		for (const transformer of transformers) {
			if (typeof transformer !== "function") continue;
			try {
				const transformed = transformer(transformedMarkdown, context);
				if (typeof transformed === "string") {
					transformedMarkdown = transformed;
				}
			} catch {
				// Keep the current Markdown and continue with the next transformer.
			}
		}
		return transformedMarkdown;
	};
}

// Pi Markdown keeps reusable block layout on the component itself. Hold on to
// streaming blocks only until the final update, which runs the final transformers.
const streamingText = new WeakMap<object, Map<number, Markdown>>();

function installCompactThinkingRenderer(): void {
	const proto = AssistantMessageComponent.prototype as any;

	if (!proto[ORIG_ASSISTANT_UPDATE_KEY]) {
		proto[ORIG_ASSISTANT_UPDATE_KEY] = proto.updateContent;
	}
	if (!proto[ORIG_ASSISTANT_SET_HIDE_KEY]) {
		proto[ORIG_ASSISTANT_SET_HIDE_KEY] = proto.setHideThinkingBlock;
	}

	const origUpdateContent = proto[ORIG_ASSISTANT_UPDATE_KEY];
	const origSetHideThinkingBlock = proto[ORIG_ASSISTANT_SET_HIDE_KEY];

	proto.setHideThinkingBlock = function (hide: boolean) {
		if (!compactToolsEnabled) {
			return origSetHideThinkingBlock.call(this, hide);
		}
		this.__forceExpandThinking = !this.__forceExpandThinking;
		this.thinkingVisibilityOverrides?.clear();
		if (this.lastMessage) {
			this.updateContent(this.lastMessage, this.isStreaming);
		}
	};

	proto.updateContent = function (this: typeof proto, message: any, isStreaming = this.isStreaming) {
		if (!compactToolsEnabled) {
			return origUpdateContent.call(this, message, isStreaming);
		}

		const blocks = isStreaming ? streamingText.get(this) ?? new Map<number, Markdown>() : undefined;
		if (blocks) streamingText.set(this, blocks);
		else streamingText.delete(this);
		this.lastMessage = message;
		this.isStreaming = isStreaming;
		this.contentContainer.clear();

		if (!message || !Array.isArray(message.content)) {
			return;
		}

		const hasTools = message.content.some((c: any) => c.type === "toolCall");
		this.hasToolCalls = hasTools;
		const hasText = message.content.some((c: any) => c.type === "text" && c.text?.trim());

		let addedTopSpacer = false;
		const ensureTopSpacer = () => {
			if (!addedTopSpacer) {
				this.contentContainer.addChild(new Spacer(1));
				addedTopSpacer = true;
			}
		};

		let thinkingRunIndex = 0;
		for (let i = 0; i < message.content.length; i++) {
			const content = message.content[i];
			if (content.type === "text" && content.text.trim()) {
				ensureTopSpacer();
				let block = blocks?.get(i);
				if (block) {
					block.setText(content.text.trim());
				} else {
					block = new Markdown(content.text.trim(), this.outputPad, 0, this.markdownTheme, undefined, {
						transform: createPrettyMarkdownTransform("assistant", () => this.isStreaming,
							this.markdownTransformers, this.messageId, this.timestamp),
					});
					blocks?.set(i, block);
				}
				this.contentContainer.addChild(block);
			} else if (content.type === "thinking") {
				const thinkingBlocks: string[] = [];
				for (; i < message.content.length; i++) {
					const tc = message.content[i];
					if (tc.type !== "thinking") break;
					const t = tc.thinking?.trim();
					if (t) thinkingBlocks.push(t);
				}
				i--;
				if (thinkingBlocks.length === 0) continue;

				const runIndex = thinkingRunIndex++;
				const defaultHidden = !this.__forceExpandThinking;
				const hidden = this.thinkingVisibilityOverrides.get(runIndex) ?? defaultHidden;

				if (!hasText && (hasTools || !this.isStreaming) && hidden) continue;
				const fullThinking = thinkingBlocks.join("\n\n");
				const allLines = fullThinking
					.split("\n")
					.map((l) => l.trim())
					.filter(Boolean);
				const lineCount = allLines.length;
				const lastLine = allLines[allLines.length - 1] ?? "";

				const hasTextAfter = message.content
					.slice(i + 1)
					.some((c: any) => c.type === "text" && c.text?.trim());

				ensureTopSpacer();
				this.contentContainer.addChild(
					new InteractiveThinkingBlock(
						this,
						runIndex,
						fullThinking,
						lineCount,
						lastLine,
						hasTextAfter,
						hasTools,
					),
				);

				if (hasTextAfter) {
					this.contentContainer.addChild(new Spacer(1));
				}
			}
		}

		if (message.stopReason === "length") {
			ensureTopSpacer();
			this.contentContainer.addChild(
				new Text(fg("error", "Response was truncated before completion."), this.outputPad, 0),
			);
		} else if (!hasTools) {
			if (message.stopReason === "aborted") {
				ensureTopSpacer();
				const abortMessage =
					message.errorMessage && message.errorMessage !== "Request was aborted"
						? message.errorMessage
						: "Operation aborted";
				this.contentContainer.addChild(new Text(fg("error", abortMessage), this.outputPad, 0));
			} else if (message.stopReason === "error") {
				ensureTopSpacer();
				const errorMsg = message.errorMessage || "Unknown error";
				this.contentContainer.addChild(new Text(fg("error", `Error: ${errorMsg}`), this.outputPad, 0));
			}
		}
	};
}

// ============================================================================
// 3. Tool history and file previews
// ============================================================================
const ORIG_CONTAINER_ADD_KEY = Symbol.for("pretty-ui:origContainerAdd");
const ORIG_CONTAINER_RENDER_KEY = Symbol.for("pretty-ui:origContainerRender");
const ORIG_CONTAINER_MOUSE_KEY = Symbol.for("pretty-ui:origContainerMouse");
const ORIG_TOOL_RENDER_KEY = Symbol.for("pretty-ui:origToolRender");
const ORIG_TOOL_MOUSE_KEY = Symbol.for("pretty-ui:origToolMouse");
const ORIG_TOOL_SET_EXPANDED_KEY = Symbol.for("pretty-ui:origToolSetExpanded");
const ORIG_TOOL_MARK_START_KEY = Symbol.for("pretty-ui:origToolMarkStart");

const EDIT_THUMBNAIL_MAX_LINES = 8;
const EDIT_EXPANDED_MAX_LINES = 100;
const WRITE_THUMBNAIL_MAX_LINES = 6;
const WRITE_EXPANDED_MAX_LINES = 80;

function extractCodemodeFileOps(toolComp: any): Array<{ type: "edit" | "write"; path: string; status?: string }> {
	const ops: Array<{ type: "edit" | "write"; path: string; status?: string }> = [];
	const seen = new Set<string>();
	const calls = toolComp?.result?.details?.calls;
	if (Array.isArray(calls)) {
		for (const call of calls) {
			if (call?.name !== "edit" && call?.name !== "write") continue;
			let filePath = "";
			if (typeof call.args === "string") {
				const m = call.args.match(/"(?:path|file_path)"\s*:\s*"([^"]+)"/);
				if (m?.[1]) filePath = m[1];
			}
			const key = `${call.name}:${filePath || ops.length}`;
			if (!seen.has(key)) {
				seen.add(key);
				ops.push({ type: call.name, path: filePath, status: call.status });
			}
		}
	}
	if (ops.length === 0) {
		const code = String(toolComp?.args?.code ?? "");
		const re = /\btools\.(edit|write)\s*\(\s*\{[^}]*?\bpath\s*:\s*["'`]([^"'`]+)["'`]/gs;
		for (const m of code.matchAll(re)) {
			const type = m[1] as "edit" | "write";
			const filePath = m[2] ?? "";
			const key = `${type}:${filePath}`;
			if (!seen.has(key)) {
				seen.add(key);
				ops.push({ type, path: filePath });
			}
		}
		if (ops.length === 0) {
			for (const m of code.matchAll(/\btools\.(edit|write)\s*\(/g)) {
				const type = m[1] as "edit" | "write";
				ops.push({ type, path: "" });
			}
		}
	}
	return ops;
}

const componentParents = new WeakMap<object, Container>();

function isFileModificationTool(toolComp: any): boolean {
	if (!(toolComp instanceof ToolExecutionComponent) || toolComp["hideComponent"]) {
		return false;
	}
	const name = toolComp["toolName"];
	if (name === "edit" || name === "write") {
		return true;
	}
	if (name === "codemode") {
		return extractCodemodeFileOps(toolComp).length > 0;
	}
	return false;
}

// Build each group once per parent render. Scope it to that render so a new
// message, expansion or an in-place tool update cannot leave stale boundaries.
type GroupMember = { group: any[]; index: number };
const renderingGroups = new WeakMap<Container, Map<object, GroupMember>>();

function indexToolGroups(parent: Container): Map<object, GroupMember> {
	const members = new Map<object, GroupMember>();
	let group: any[] = [];
	for (const child of parent.children) {
		if (child instanceof ToolExecutionComponent) componentParents.set(child, parent);
		if (child instanceof AssistantMessageComponent && !isAssistantShowingAnything(child)) continue;
		if (child instanceof ToolExecutionComponent && !child["hideComponent"] &&
			child["toolName"] !== "subagent" && !isFileModificationTool(child)) {
			members.set(child, { group, index: group.length });
			group.push(child);
		} else if (group.length) group = [];
	}
	return members;
}

function getToolPosition(tool: object): GroupMember {
	const parent = componentParents.get(tool);
	const members = parent && (renderingGroups.get(parent) ?? indexToolGroups(parent));
	return members?.get(tool) ?? { group: [tool], index: 0 };
}

const toolLabels = new Map([
	["read", "读取"], ["grep", "搜索"], ["find", "查找"], ["ls", "列目录"],
	["bash", "命令"], ["web_search", "联网搜索"], ["web_fetch", "网页"],
]);

function summarizeGroupCounts(group: { toolName: string }[]): string {
	const counts = new Map<string, number>();
	for (const tool of group) {
		const name = String(tool.toolName || "tool");
		counts.set(name, (counts.get(name) ?? 0) + 1);
	}
	return Array.from(counts, ([name, count]) => `${toolLabels.get(name) ?? name} ${count}`).join(" · ");
}

function formatSingleToolLine(
	tool: any,
	width: number,
	opts: { expanded?: boolean; hovered?: boolean; nested?: boolean; hint?: string } = {},
): string {
	const name = String(tool.toolName || "tool");
	const args = tool.args ?? {};
	const result = tool.result;
	const running = tool.isPartial || !result;
	const failed = result?.isError && !running;
	const file = name === "edit" || name === "write";
	const { hovered, expanded, nested } = opts;
	const chevron = nested && expanded === undefined ? "" : disclosure(Boolean(expanded), Boolean(hovered)) + " ";
	const status = failed ? fg("error", "✗ ") : running && !nested ? pulse("◉ ") : "";
	const verb = name === "bash" ? "$" : name;
	const label = fg(hovered || running ? "accent" : "muted", nested && expanded !== undefined ? verb.padEnd(6) : verb);
	const prefix = `${chevron}${status}${label}  `;
	const duration = running && tool.__startedAt ? Date.now() - tool.__startedAt : result?.durationMs;
	let detail = nested && expanded === undefined ? "" : fg("muted", formatDuration(duration));
	let subject = "";
	let note = "";
	const output = file ? "" : extractText(result).trim();
	const count = output ? output.split("\n").length : 0;
	const data = result?.details;

	switch (name) {
		case "edit":
		case "write": {
			const path = shortenPath(String(args.path ?? args.file_path ?? ""));
			const split = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1;
			const line = name === "edit" && data?.firstChangedLine ? `:${data.firstChangedLine}` : "";
			if (!running && !failed) {
				if (name === "edit") {
					const { added, removed } = getEditDiffStats(tool);
					detail = `${fg("toolDiffAdded", `+${added}`)}  ${fg("toolDiffRemoved", `−${removed}`)}`;
				} else {
					const content = String(args.content ?? "");
					const bytes = Buffer.byteLength(content);
					const size = bytes >= 1024 ? ` · ${(bytes / 1024).toFixed(1)} KB` : "";
					detail = fg("muted", `${content ? content.split("\n").length : 0} 行${size}`);
				}
			}
			subject = bold(fg(hovered ? "accent" : "text", path.slice(split))) + fg("dim", line);
			if (split) subject += fg("muted", "  " + path.slice(0, split));
			break;
		}
		case "bash":
		case "powershell":
			subject = String(args.command ?? "…").trim().replace(/\r?\n/g, " ↵ ");
			if (running) note = output.split("\n").at(-1) ?? "";
			else if (count === 1 && output !== "(no output)" && visibleWidth(output) <= 36) note = output;
			else if (count > 1) note = `${count} 行`;
			break;
		case "read": {
			subject = shortenPath(String(args.path ?? "")) + formatReadLineRange(args.offset, args.limit);
			const trunc = (data as ReadToolDetails | undefined)?.truncation;
			if (result?.content?.some((c: any) => c.type === "image")) note = "图片";
			else if (typeof data?.deduplicatedFromSeq === "number") note = `未改变 #${data.deduplicatedFromSeq}`;
			else if (!running) note = `${count}${trunc?.truncated ? `/${trunc.totalLines}` : ""} 行`;
			break;
		}
		case "web_search":
			subject = String(args.query ?? "");
			if (typeof data?.resultCount === "number") note = `${data.resultCount} 项`;
			break;
		case "web_fetch":
			subject = String(args.url ?? "");
			if (typeof data?.charCount === "number") note = `${data.charCount} 字符`;
			break;
		case "codemode": {
			const calls = Array.from(String(args.code ?? "").matchAll(/\btools\.(\w+)\s*\(/g), m => ({ toolName: m[1] }));
			subject = summarizeGroupCounts(calls) || "JavaScript";
			break;
		}
		case "session_recall":
			subject = [args.action, args.query ?? args.seq ?? args.start_seq ?? args.session_id ?? args.scope].join(" ");
			break;
		default:
			subject = [args.pattern, args.path && shortenPath(String(args.path))].filter(Boolean).join("  ") || String(args.action ?? args.task ?? "");
			if (count && !running) note = output === "No matches found" ? "无匹配" : `${count} 行`;
	}
	if (!file) subject = fg(hovered ? "accent" : "text", subject);
	const extra = note && !failed ? fg("dim", `  ·  ${note}`) : "";
	const title = (prefix + subject + extra).replace(/[\r\n\t]/g, " ");
	return summaryRow(width, title, detail, hovered ? opts.hint : "");
}

function getRawEditDiffLines(toolComp: any): string[] {
	const diffStr = toolComp?.result?.details?.diff;
	if (typeof diffStr === "string" && diffStr.trim().length > 0) {
		return diffStr.split("\n");
	}
	const args = toolComp?.args || {};
	const edits: Array<{ oldText?: string; newText?: string }> = Array.isArray(args.edits)
		? args.edits
		: typeof args.oldText === "string" || typeof args.newText === "string"
			? [{ oldText: args.oldText, newText: args.newText }]
			: [];
	if (edits.length === 0) return [];

	const fallback: string[] = [];
	for (let idx = 0; idx < edits.length; idx++) {
		if (idx > 0) fallback.push("   ...");
		const ed = edits[idx]!;
		if (typeof ed.oldText === "string" && ed.oldText.length > 0) {
			for (const l of ed.oldText.replace(/\r\n/g, "\n").split("\n")) {
				fallback.push(`-  ${l}`);
			}
		}
		if (typeof ed.newText === "string" && ed.newText.length > 0) {
			for (const l of ed.newText.replace(/\r\n/g, "\n").split("\n")) {
				fallback.push(`+  ${l}`);
			}
		}
	}
	return fallback;
}

function getEditDiffStats(toolComp: any): { added: number; removed: number } {
	const lines = getRawEditDiffLines(toolComp);
	let added = 0;
	let removed = 0;
	for (const l of lines) {
		if (l.startsWith("+") && !l.startsWith("+++")) added++;
		else if (l.startsWith("-") && !l.startsWith("---")) removed++;
	}
	return { added, removed };
}

function isDiffChangeLine(line: string): boolean {
	return (line.startsWith("+") && !line.startsWith("+++")) || (line.startsWith("-") && !line.startsWith("---"));
}

/**
 * Condenses raw diff lines into a high-signal thumbnail preview:
 * 1. Keeps at most 1 context line immediately adjacent to changed (+/-) lines.
 * 2. Replaces multi-line unchanged gaps with a single `   ...` separator.
 * 3. If a large replacement block has many `-` lines followed by `+` lines that would push all `+` lines
 *    past `maxLines`, balances the preview so both removed and added lines are visible!
 */
function buildCondensedDiffThumbnail(
	rawDiffLines: string[],
	maxLines: number,
): { previewLines: string[]; hiddenCount: number; totalChangeLines: number } {
	if (rawDiffLines.length === 0) {
		return { previewLines: [], hiddenCount: 0, totalChangeLines: 0 };
	}

	const totalChangeLines = rawDiffLines.filter(isDiffChangeLine).length;
	const condensed: string[] = [];

	for (let i = 0; i < rawDiffLines.length; i++) {
		const line = rawDiffLines[i]!;
		if (isDiffChangeLine(line)) {
			condensed.push(line);
			continue;
		}
		if (line.trim() === "...") {
			if (condensed.length > 0 && condensed[condensed.length - 1]!.trim() !== "...") {
				condensed.push("   ...");
			}
			continue;
		}
		// Context line: keep only if immediately adjacent (within 1 line) to a change line
		const prevIsChange = i > 0 && isDiffChangeLine(rawDiffLines[i - 1]!);
		const nextIsChange = i + 1 < rawDiffLines.length && isDiffChangeLine(rawDiffLines[i + 1]!);
		if (prevIsChange || nextIsChange) {
			condensed.push(line);
		} else if (condensed.length > 0 && condensed[condensed.length - 1]!.trim() !== "...") {
			condensed.push("   ...");
		}
	}

	// Trim leading/trailing ellipsis separators
	while (condensed.length > 0 && condensed[0]!.trim() === "...") {
		condensed.shift();
	}
	while (condensed.length > 0 && condensed[condensed.length - 1]!.trim() === "...") {
		condensed.pop();
	}

	if (condensed.length <= maxLines + 2) {
		const shownChanges = condensed.filter(isDiffChangeLine).length;
		const hiddenCount = Math.max(0, totalChangeLines - shownChanges);
		return { previewLines: condensed, hiddenCount, totalChangeLines };
	}

	// Check if a naive slice(0, maxLines) would miss all `+` lines when `+` lines exist
	const sliced = condensed.slice(0, maxLines);
	const hasAddedInFull = condensed.some((l) => l.startsWith("+") && !l.startsWith("+++"));
	const hasAddedInSlice = sliced.some((l) => l.startsWith("+") && !l.startsWith("+++"));

	if (hasAddedInFull && !hasAddedInSlice && maxLines >= 6) {
		const firstAddIdx = condensed.findIndex((l) => l.startsWith("+") && !l.startsWith("+++"));
		if (firstAddIdx > 0) {
			const headCount = Math.max(2, Math.floor((maxLines - 1) / 2));
			const tailCount = Math.max(2, maxLines - 1 - headCount);
			const balanced = [
				...condensed.slice(0, headCount),
				"   ...",
				...condensed.slice(firstAddIdx, firstAddIdx + tailCount),
			];
			const shownChanges = balanced.filter(isDiffChangeLine).length;
			return {
				previewLines: balanced,
				hiddenCount: Math.max(1, totalChangeLines - shownChanges),
				totalChangeLines,
			};
		}
	}

	const shownChanges = sliced.filter(isDiffChangeLine).length;
	const hiddenCount = Math.max(1, totalChangeLines - shownChanges);
	return { previewLines: sliced, hiddenCount, totalChangeLines };
}

// Keep one highlighted excerpt per card. A hover or pulse redraw must not parse code again.
const previewCache = new WeakMap<object, {
	code: string; language: string; palette: Theme["colors"]; lines: string[];
}>();

function previewCode(tool: any, source: string[]): string[] {
	const language = getLanguageFromPath(String(tool.args?.path ?? tool.args?.file_path ?? ""));
	const palette = getActiveTheme()?.colors;
	if (!palette || !language || !source.length) return source.map(line => fg("mdCodeBlock", line));
	const code = source.join("\n");
	const cached = previewCache.get(tool);
	if (cached && cached.code === code && cached.language === language && cached.palette === palette) return cached.lines;
	const lines = highlightCode(code, language);
	previewCache.set(tool, { code, language, palette, lines });
	return lines;
}

function styleDiff(tool: any, lines: string[], width: number): string[] {
	// Pi prefixes each line with a sign and a padded line number. Highlight the new
	// side together so deleted lines cannot change the syntax of following context.
	const rows = lines.map(line => line.replace(/\t/g, "  "));
	const parts = rows.map(line => /^([+ -])( *\d+) (.*)$/.exec(line));
	const source = parts.flatMap(m => m && m[1] !== "-" ? [m[3]!] : []);
	const highlighted = previewCode(tool, source);
	let index = 0;
	return rows.map((line, i) => {
		const match = parts[i];
		const added = line.startsWith("+");
		const color = added ? "toolDiffAdded" : "toolDiffRemoved";
		if (!match) return isDiffChangeLine(line) ? fg(color, line) : fg("dim", line);
		const [, sign, number, code] = match;
		const gutter = fg("dim", number!) + " ";
		const syntax = sign === "-" ? undefined : highlighted[index++];
		if (sign === " ") return gutter + "   " + (syntax ?? fg("toolDiffContext", code!));
		const text = ` ${sign} ${code}`;
		const padding = Math.max(0, width - visibleWidth(gutter) - visibleWidth(text));
		const change = fg(color, text + " ".repeat(padding));
		const bg = added ? "toolSuccessBg" : "toolErrorBg";
		return gutter + (getActiveTheme()?.bg?.(bg, change) ?? change);
	});
}

function hasFileToolMoreLinesToExpand(toolComp: any): boolean {
	const toolName = String(toolComp.toolName || "");
	if (toolName === "edit") {
		const rawLines = getRawEditDiffLines(toolComp);
		const { hiddenCount, previewLines } = buildCondensedDiffThumbnail(rawLines, EDIT_THUMBNAIL_MAX_LINES);
		return hiddenCount > 0 || rawLines.length > previewLines.length;
	}
	if (toolName === "write") {
		const content = typeof toolComp.args?.content === "string" ? toolComp.args.content : "";
		return content.split("\n").length > WRITE_THUMBNAIL_MAX_LINES;
	}
	return true;
}

function getFileToolViewMode(toolComp: any): "thumbnail" | "expanded" | "collapsed" {
	if (toolComp.__fileViewMode === "expanded" || toolComp.__fileViewMode === "collapsed" || toolComp.__fileViewMode === "thumbnail") {
		return toolComp.__fileViewMode;
	}
	return toolComp.__itemExpanded ? "expanded" : "thumbnail";
}

// Completed cards are immutable until Pi replaces their arguments or result.
// Cache just the last layout and let it die with the component.
const fileCards = new WeakMap<object, {
	args: unknown; result: unknown; width: number; pad: string; mode: string; hovered: boolean;
	palette?: Theme["colors"]; lines: string[];
}>();

function fileCard(tool: any, width: number, pad: string): string[] {
	const { args, result } = tool;
	const mode = getFileToolViewMode(tool);
	const hovered = isHovered(tool);
	const palette = getActiveTheme()?.colors;
	const cached = fileCards.get(tool);
	if (!tool.isPartial && cached && cached.args === args && cached.result === result && cached.width === width &&
		cached.pad === pad && cached.mode === mode && cached.hovered === hovered && cached.palette === palette) {
		return cached.lines;
	}
	const lines = renderStandaloneFileTool(tool, width, pad).map(line => truncateToWidth(line, width, "…"));
	if (!tool.isPartial && result) fileCards.set(tool, { args, result, width, pad, mode, hovered, palette, lines });
	return lines;
}

function renderStandaloneFileTool(toolComp: any, width: number, pad: string): string[] {
	if (!toolComp.__startedAt) toolComp.__startedAt = Date.now();

	const toolName = String(toolComp.toolName || "tool");
	const hovered = isHovered(toolComp);
	const viewMode = getFileToolViewMode(toolComp);
	const isExpanded = viewMode === "expanded";
	const isCollapsed = viewMode === "collapsed";
	let hint = "";
	if (hovered && !toolComp.isPartial) {
		if (isCollapsed) hint = "展开预览";
		else if (isExpanded) hint = "返回预览";
		else hint = hasFileToolMoreLinesToExpand(toolComp) ? "展开全部" : "收起";
	}
	const mainLine = formatSingleToolLine(toolComp, width - visibleWidth(pad), { expanded: !isCollapsed, hovered, hint });
	const lines = ["", pad + mainLine];

	// Error state
	if (toolComp.result?.isError && !toolComp.isPartial) {
		const detailPrefix = `${pad}  ${fg("borderMuted", "╰─ ")}`;
		const errLines = extractText(toolComp.result).trim().split("\n").filter(Boolean);
		for (const errLine of errLines.slice(0, isExpanded ? 20 : 3)) {
			lines.push(`${detailPrefix}${fg("error", truncateToWidth(errLine, Math.max(12, width - 8), "…"))}`);
		}
		return lines;
	}

	// Manually collapsed to 1-line header
	if (isCollapsed) {
		return lines;
	}

	const pipeChar = fg(hovered ? "accent" : "borderMuted", "│ ");
	const cornerChar = fg(hovered ? "accent" : "borderMuted", "└─");
	const bodyPrefix = `${pad}  ${pipeChar}`;
	const innerWidth = Math.max(1, width - visibleWidth(bodyPrefix));

	// 1. `edit` tool: compact thumbnail diff vs full diff
	if (toolName === "edit") {
		const rawDiffLines = getRawEditDiffLines(toolComp);
		if (rawDiffLines.length === 0) {
			return lines;
		}

		if (isExpanded) {
			const shown = rawDiffLines.slice(0, EDIT_EXPANDED_MAX_LINES);
			for (const styled of styleDiff(toolComp, shown, innerWidth)) {
				for (const w of wrapTextWithAnsi(styled, innerWidth)) {
					lines.push(`${bodyPrefix}${w}`);
				}
			}
			if (rawDiffLines.length > EDIT_EXPANDED_MAX_LINES) {
				lines.push(`${pad}  ${cornerChar} ${fg("dim", `省略 ${rawDiffLines.length - EDIT_EXPANDED_MAX_LINES} 行`)}`);
			}
			return lines;
		}

		// Thumbnail mode (default): compact 1-line context diff, single-line truncated
		const { previewLines, hiddenCount } = buildCondensedDiffThumbnail(rawDiffLines, EDIT_THUMBNAIL_MAX_LINES);
		const extraContextLines = Math.max(0, rawDiffLines.length - previewLines.length);

		for (const styled of styleDiff(toolComp, previewLines, innerWidth)) {
			lines.push(`${bodyPrefix}${truncateToWidth(styled, innerWidth, "…")}`);
		}

		if (hiddenCount || extraContextLines) {
			const more = hiddenCount ? `还有 ${hiddenCount} 行变更` : `还有 ${extraContextLines} 行上下文`;
			lines.push(`${pad}  ${cornerChar} ${fg("muted", more)}`);
		}
		return lines;
	}

	// 2. `write` tool: compact file head preview vs full content
	if (toolName === "write") {
		const rawContent: string = typeof toolComp.args?.content === "string" ? toolComp.args.content.replace(/\r\n/g, "\n") : "";
		if (!rawContent) {
			return lines;
		}
		const contentLines = rawContent.split("\n");
		const totalLines = contentLines.length;
		const lineNumWidth = Math.max(2, String(Math.min(totalLines, WRITE_EXPANDED_MAX_LINES)).length);

		const limit = isExpanded ? WRITE_EXPANDED_MAX_LINES : WRITE_THUMBNAIL_MAX_LINES;
		const shown = contentLines.slice(0, limit).map(line => line.replace(/\t/g, "  "));
		const highlighted = previewCode(toolComp, shown);
		for (const [i, code] of highlighted.entries()) {
			const num = String(i + 1).padStart(lineNumWidth, " ");
			const styled = fg("dim", num) + fg("toolDiffAdded", "  + ") + code;
			const display = isExpanded ? wrapTextWithAnsi(styled, innerWidth) : [truncateToWidth(styled, innerWidth, "…")];
			for (const line of display) lines.push(bodyPrefix + line);
		}
		const remaining = totalLines - shown.length;
		if (remaining > 0) {
			lines.push(`${pad}  ${cornerChar} ${fg("muted", `${isExpanded ? "省略" : "还有"} ${remaining} 行`)}`);
		}
		return lines;
	}

	// 3. `codemode` with nested `edit`/`write` calls
	const fileOps = extractCodemodeFileOps(toolComp);
	if (fileOps.length > 0) {
		const maxOps = isExpanded ? fileOps.length : Math.min(4, fileOps.length);
		for (let i = 0; i < maxOps; i++) {
			const op = fileOps[i]!;
			const isLastOp = i === maxOps - 1 && (!isExpanded || fileOps.length <= maxOps);
			const prefix = isLastOp && !isExpanded && fileOps.length <= maxOps ? `${pad}  ${cornerChar} ` : bodyPrefix;
			const label = fg("muted", op.type);
			const path = op.path ? shortenPath(op.path) : "(file)";
			const state = op.status === "error" ? fg("error", "✗ ") : op.status === "running" ? fg("accent", "◉ ") : "";
			lines.push(`${prefix}${state}${label}  ${path}`);
		}
		if (!isExpanded && fileOps.length > maxOps) {
			lines.push(`${pad}  ${cornerChar} ${fg("muted", `还有 ${fileOps.length - maxOps} 个文件`)}`);
		} else if (isExpanded) {
			lines.push(...renderToolExpandedDetails(toolComp, width, bodyPrefix));
		}
	}

	return lines;
}

function renderToolExpandedDetails(toolComp: any, width: number, indentPrefix: string): string[] {
	const lines: string[] = [];
	const toolName = String(toolComp.toolName || "tool");
	const args = toolComp.args || {};
	const result = toolComp.result;
	const innerWidth = Math.max(10, width - visibleWidth(indentPrefix));

	if (toolName === "bash" || toolName === "powershell") {
		const rawCmd = String(args?.command ?? "").trim();
		if (rawCmd.includes("\n") || rawCmd.length > 50) {
			for (const cmdLine of rawCmd.split("\n")) {
				for (const w of wrapTextWithAnsi(`${fg("bashMode", "$")} ${fg("toolTitle", cmdLine)}`, innerWidth)) {
					lines.push(`${indentPrefix}${w}`);
				}
			}
		}
	}


	const textOut = extractText(result).trim();
	if (!textOut) {
		if (!toolComp.isPartial) {
			lines.push(`${indentPrefix}${fg("dim", "(no output)")}`);
		}
		return lines;
	}

	const outLines = textOut.split("\n");
	const maxLines = 50;
	const colorKey = result?.isError ? "error" : "toolOutput";
	for (const oLine of outLines.slice(0, maxLines)) {
		for (const w of wrapTextWithAnsi(fg(colorKey, oLine), innerWidth)) {
			lines.push(`${indentPrefix}${w}`);
		}
	}
	if (outLines.length > maxLines) {
		lines.push(`${indentPrefix}${fg("dim", `… (${outLines.length - maxLines} more lines)`)}`);
	}
	return lines;
}

function elapsedLabel(ms?: number): string {
	if (ms === undefined) return "";
	const seconds = Math.max(0, Math.floor(ms / 1000));
	return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

// Keep one row per child while running. Task names stay in dispatch order, even
// when a later worker finishes first or a queued worker takes its slot.
function renderSubagents(tool: any, details: SubagentDetails, width: number, pad: string): string[] {
	const { results, mode } = details;
	const live = tool.isPartial;
	const expanded = Boolean(tool.__itemExpanded);
	const showRows = live ? !tool.__hideProgress : expanded;
	const hovered = isHovered(tool);
	const now = Date.now();
	const room = Math.max(1, width - pad.length);
	const clean = (s = "") => stripVTControlCharacters(s.slice(0, 512)).replace(/\s+/g, " ").trim();
	const done = results.filter(r => r.exitCode !== -1);
	const failed = done.filter(r => r.exitCode !== 0 || r.stopReason === "error" || r.stopReason === "aborted");
	const total = mode === "chain" ? (tool.args?.chain?.length ?? results.length) : results.length;
	const title = mode === "parallel" ? "并行" : mode === "chain" ? "串行" : clean(results[0]!.agent);
	const count = mode === "single" ? "" : ` ${done.length}/${total}`;
	const status = live ? pulse("◉ ") : "";
	const errors = failed.length ? fg("error", ` · ${failed.length} 失败`) : "";
	const name = fg(live || hovered ? "accent" : "muted", title + count);
	const summary = mode === "single" ? clean(results[0]!.task) : [...new Set(results.map(r => clean(r.agent)))].join(" · ");
	const task = !live && !expanded ? fg("muted", "  " + summary) : "";
	const header = `${disclosure(showRows, hovered)} ${status}${name}${errors}${task}`;
	const duration = live ? elapsedLabel(now - tool.__startedAt) : formatDuration(tool.result.durationMs);
	const lines = ["", pad + summaryRow(room, header, fg("muted", duration), hovered ? showRows ? "收起" : "展开" : "")];
	const children = showRows ? results : failed;
	const agentWidth = Math.min(12, Math.floor(room / 4), Math.max(0, ...children.map(r => visibleWidth(clean(r.agent)))));
	for (const r of children) {
		const pending = r.exitCode === -1;
		const error = failed.includes(r);
		const queued = pending && r.startedAt === undefined;
		const icon = error ? fg("error", "✗") : pending ? queued ? fg("dim", "○") : fg("accent", "◉") : fg("muted", "✓");
		const agent = truncateToWidth(clean(r.agent), agentWidth, "…");
		const label = agent + " ".repeat(Math.max(0, agentWidth - visibleWidth(agent)));
		const lead = `  ${icon} ${fg("text", label)}  `;
		const elapsed = pending && r.startedAt !== undefined ? elapsedLabel(now - r.startedAt) : formatDuration(r.durationMs);
		const activity = pending ? clean(r.activity ?? (queued ? "排队中" : "运行中")) : "";
		const reason = error ? clean((r.errorMessage || r.stderr || "执行失败").split("\n")[0]!) : "";
		const description = error ? fg("error", reason) : fg("muted", clean(r.task));
		const space = room - visibleWidth(lead) - visibleWidth(elapsed) - 2;
		const state = activity ? fg(queued ? "dim" : "accent", truncateToWidth(activity, Math.max(6, Math.floor(space / 2)), "…")) : "";
		const compact = !!state && space < visibleWidth(state) + 8;
		const body = compact ? state : description;
		const tail = [!compact && state, fg("dim", elapsed)].filter(Boolean).join("  ");
		lines.push(pad + summaryRow(room, lead + body, tail));
	}
	if (expanded && !live) lines.push(...renderToolExpandedDetails(tool, width, pad + fg("borderMuted", "  │ ")));
	return lines.map(line => truncateToWidth(line, width, "…"));
}

function installGroupedToolRenderer(): void {
	const containerProto = Container.prototype as any;
	if (!containerProto[ORIG_CONTAINER_ADD_KEY]) {
		containerProto[ORIG_CONTAINER_ADD_KEY] = containerProto.addChild;
	}
	if (!containerProto[ORIG_CONTAINER_RENDER_KEY]) {
		containerProto[ORIG_CONTAINER_RENDER_KEY] = containerProto.render;
	}
	if (!containerProto[ORIG_CONTAINER_MOUSE_KEY]) {
		containerProto[ORIG_CONTAINER_MOUSE_KEY] = containerProto.handleMouse;
	}

	const origAddChild = containerProto[ORIG_CONTAINER_ADD_KEY];
	const origContainerRender = containerProto[ORIG_CONTAINER_RENDER_KEY];
	const origContainerMouse = containerProto[ORIG_CONTAINER_MOUSE_KEY];

	containerProto.addChild = function (component: any) {
		if (
			!(this instanceof ToolExecutionComponent) &&
			!(this instanceof AssistantMessageComponent) &&
			(component instanceof ToolExecutionComponent || component instanceof AssistantMessageComponent)
		) {
			componentParents.set(component, this);
		}
		return origAddChild.call(this, component);
	};

	containerProto.render = function (width: number) {
		if (!compactToolsEnabled || this instanceof ToolExecutionComponent || this instanceof AssistantMessageComponent ||
			!this.children.some((child: Component) => child instanceof ToolExecutionComponent)) {
			return origContainerRender.call(this, width);
		}
		renderingGroups.set(this, indexToolGroups(this));
		try {
			return origContainerRender.call(this, width);
		} finally {
			renderingGroups.delete(this);
		}
	};
	containerProto.handleMouse = function (event: TuiMouseEvent) {
		const st = getGlobalState();
		if (event.type === "move") {
			const moveKey = `${event.screenX},${event.screenY}`;
			if (st.lastMoveScreenKey !== moveKey) {
				st.lastMoveScreenKey = moveKey;
				st.targetClaimedOnMove = false;
			}
		}

		const result = origContainerMouse.call(this, event);

		// If a mouse move hit non-interactive space in any outer container, clear hover state immediately
		if (
			event.type === "move" &&
			!result &&
			!st.targetClaimedOnMove &&
			st.hoverTarget !== null &&
			!(this instanceof ToolExecutionComponent) &&
			!(this instanceof AssistantMessageComponent)
		) {
			st.hoverTarget = null;
			st.hoverSubRow = -1;
			return { handled: true, render: true };
		}

		return result;
	};

	// Also clear hover when moving into empty ScrollView viewport space below the messages
	const scrollProto = ScrollView.prototype as any;
	scrollProto.handleMouse = function (event: TuiMouseEvent) {
		const st = getGlobalState();
		if (event.type === "move" && st.hoverTarget !== null && !st.targetClaimedOnMove) {
			st.hoverTarget = null;
			st.hoverSubRow = -1;
			return { handled: true, render: true };
		}
		return undefined;
	};

	const toolProto = ToolExecutionComponent.prototype as any;
	if (!toolProto[ORIG_TOOL_RENDER_KEY]) {
		toolProto[ORIG_TOOL_RENDER_KEY] = toolProto.render;
	}
	if (!toolProto[ORIG_TOOL_MOUSE_KEY]) {
		toolProto[ORIG_TOOL_MOUSE_KEY] = toolProto.handleMouse;
	}
	if (!toolProto[ORIG_TOOL_SET_EXPANDED_KEY]) {
		toolProto[ORIG_TOOL_SET_EXPANDED_KEY] = toolProto.setExpanded;
	}
	if (!toolProto[ORIG_TOOL_MARK_START_KEY]) {
		toolProto[ORIG_TOOL_MARK_START_KEY] = toolProto.markExecutionStarted;
	}

	const origToolRender = toolProto[ORIG_TOOL_RENDER_KEY];
	const origToolMouse = toolProto[ORIG_TOOL_MOUSE_KEY];
	const origToolSetExpanded = toolProto[ORIG_TOOL_SET_EXPANDED_KEY];
	const origToolMarkStart = toolProto[ORIG_TOOL_MARK_START_KEY];

	toolProto.markExecutionStarted = function () {
		this.__startedAt = Date.now();
		setActiveTui(this.ui);
		markAnimationActive();
		return origToolMarkStart.call(this);
	};

	toolProto.setExpanded = function (expanded: boolean) {
		const wasInChat = componentParents.has(this);
		this.__itemExpanded = expanded;
		if (wasInChat) {
			this.__fileViewMode = expanded ? "expanded" : "thumbnail";
			// Pi broadcasts Ctrl+O to every tool, including the group leader.
			this.__groupExpanded = expanded;
		}
		return origToolSetExpanded.call(this, expanded);
	};

	toolProto.render = function (width: number): string[] {
		if (!compactToolsEnabled) {
			return origToolRender.call(this, width);
		}
		if (this.hideComponent) {
			return [];
		}

		setActiveTui(this.ui);
		if (this.isPartial) {
			if (!this.__startedAt) this.__startedAt = Date.now();
			markAnimationActive();
		}

		const pad = " ".repeat(this.outputPad ?? 1);

		// Standalone file modification card (edit / write / codemode with file edits):
		// Never buried in a consecutive command group; shows a balanced compact diff/content thumbnail by default!
		if (isFileModificationTool(this)) {
			return fileCard(this, width, pad);
		}
		if (this.toolName === "subagent" && this.result?.details?.results?.length) {
			return renderSubagents(this, this.result.details, width, pad);
		}

		const { group, index: myIndex } = getToolPosition(this);
		const total = group.length;
		const hovered = isHovered(this);
		const hoverRow = getGlobalState().hoverSubRow;

		const room = Math.max(1, width - visibleWidth(pad));
		const lines: string[] = [];
		const clip = () => lines.map(line => truncateToWidth(line, width, "…"));
		const addError = (tool: any) => {
			const message = extractText(tool.result).trim().split("\n")[0];
			if (message) lines.push(`${pad}  ${fg("borderMuted", "└─")} ${fg("error", message)}`);
		};
		const itemExpanded = Boolean(this.__itemExpanded);
		if (total <= 1) {
			lines.push("", pad + formatSingleToolLine(this, room, {
				expanded: itemExpanded, hovered, hint: itemExpanded ? "收起" : "展开输出",
			}));
			if (itemExpanded) {
				const prefix = `${pad}  ${fg(hovered ? "accent" : "borderMuted", "│ ")}`;
				lines.push(...renderToolExpandedDetails(this, width, prefix));
			} else if (this.result?.isError && !this.isPartial) addError(this);
			return clip();
		}

		// The last tool owns a collapsed group. Only the first owns the expanded header.
		const leader = group[0];
		const expanded = Boolean(leader.__groupExpanded);
		if (!expanded && myIndex < total - 1) return [];
		const headerHovered = hovered && (!expanded || (myIndex === 0 && hoverRow <= 1));
		if (!expanded || myIndex === 0) {
			const pending = group.filter(t => !t.result || t.isPartial);
			const errors = group.filter(t => t.result?.isError && !t.isPartial);
			const active = pending.at(-1);
			const elapsed = active
				? Date.now() - (leader.__startedAt ?? active.__startedAt ?? Date.now())
				: group.reduce((sum, t) => sum + (t.result?.durationMs ?? 0), 0);
			const error = errors.length ? fg("error", `✗ ${errors.length} 失败  `) : "";
			const status = active ? pulse("◉ ") + fg("accent", `执行中 · ${total - pending.length} 步已完成`) : "";
			const summary = fg(headerHovered ? "accent" : "muted", summarizeGroupCounts(group));
			const title = `${disclosure(expanded, headerHovered)} ${error}${status || summary}`;
			const hint = headerHovered ? (expanded ? "收起" : "展开历史") : "";
			lines.push("", pad + summaryRow(room, title, fg("muted", formatDuration(elapsed)), hint));
			if (!expanded) {
				if (active) {
					const branch = fg("borderMuted", "  └─ ");
					lines.push(pad + branch + formatSingleToolLine(active, room - visibleWidth(branch), { nested: true }));
				}
				if (errors.length) addError(errors[errors.length - 1]);
				return clip();
			}
		}

		const stepHovered = hovered && !headerHovered;
		const last = myIndex === total - 1;
		const branch = fg(stepHovered ? "accent" : "borderMuted", last ? "  └─ " : "  ├─ ");
		const item = formatSingleToolLine(this, room - visibleWidth(branch), {
			nested: true, expanded: itemExpanded, hovered: stepHovered, hint: itemExpanded ? "收起" : "展开输出",
		});
		lines.push(pad + branch + item);
		if (itemExpanded) {
			const prefix = pad + fg("borderMuted", last ? "       │ " : "  │    │ ");
			lines.push(...renderToolExpandedDetails(this, width, prefix));
		}
		return clip();
	};

	toolProto.handleMouse = function (event: TuiMouseEvent) {
		if (!compactToolsEnabled) {
			return origToolMouse.call(this, event);
		}
		setActiveTui(this.ui);

		if (event.type === "move") {
			const changed = claimHover(this, event.y);
			return { handled: true, render: changed };
		}

		if (event.type !== "click" || event.button !== "left") {
			return undefined;
		}

		if (this.toolName === "subagent" && this.isPartial) {
			this.__hideProgress = !this.__hideProgress;
			return { handled: true, render: true };
		}

		if (isFileModificationTool(this)) {
			const currentMode = getFileToolViewMode(this);
			const hasMore = hasFileToolMoreLinesToExpand(this);
			if (currentMode === "thumbnail") {
				this.__fileViewMode = hasMore ? "expanded" : "collapsed";
			} else if (currentMode === "expanded") {
				this.__fileViewMode = "thumbnail";
			} else {
				this.__fileViewMode = "thumbnail";
			}
			this.__itemExpanded = this.__fileViewMode === "expanded";
			this.ui?.requestRender();
			return { handled: true, render: true };
		}

		const { group, index: myIndex } = getToolPosition(this);
		const total = group.length;

		if (total <= 1) {
			this.__itemExpanded = !this.__itemExpanded;
			this.ui?.requestRender();
			return { handled: true, render: true };
		}

		const leader = group[0];

		if (!leader.__groupExpanded) {
			leader.__groupExpanded = true;
			this.ui?.requestRender();
			return { handled: true, render: true };
		}

		if (myIndex === 0 && event.y <= 1) {
			leader.__groupExpanded = false;
			this.ui?.requestRender();
			return { handled: true, render: true };
		}

		this.__itemExpanded = !this.__itemExpanded;
		this.ui?.requestRender();
		return { handled: true, render: true };
	};
}

// ============================================================================
// 4. Prompt editor, focus transitions and paste folding
// ============================================================================
const PASTE_COLLAPSE_MIN_LINES = 5;
const PASTE_COLLAPSE_MIN_CHARS = 400;
const EDITOR_PASTE_MARKER_RE = /\[paste #(\d+)(?: (\+\d+ lines|\d+ chars))?\]/g;
const EDITOR_PASTE_MARKER_SINGLE_RE = /^\[paste #(\d+)(?: (\+\d+ lines|\d+ chars))?\]$/;

class ArrowPromptEditor extends CustomEditor {
	private getAppTheme: () => Theme;
	private lastExpandedPastes: string[] = [];
	private suppressSmartInsert = false;

	constructor(tui: TUI, editorTheme: EditorTheme, keybindings: KeybindingsManager, getAppTheme: () => Theme) {
		super(tui, editorTheme, keybindings, { paddingX: 0, embedWorkingStatus: true });
		this.getAppTheme = getAppTheme;
		// Pi calls its private paste handler for bracketed terminal pastes.
		const nativePaste = this["handlePaste"].bind(this);
		this["handlePaste"] = (text: string) => this.handleSmartPaste(text, nativePaste);
		setActiveTui(tui);
		getGlobalState().activeEditor = this;
	}

	hasCollapsedPasteMarkers(): boolean {
		const pastes: Map<number, string> | undefined = (this as any).pastes;
		if (!pastes || pastes.size === 0) return false;
		const text = this.getText();
		if (!text.includes("[paste #")) return false;
		for (const m of text.matchAll(EDITOR_PASTE_MARKER_RE)) {
			const id = Number.parseInt(m[1]!, 10);
			if (pastes.has(id)) return true;
		}
		return false;
	}

	isMultiLineCollapsible(): boolean {
		if (this.hasCollapsedPasteMarkers()) return false;
		const lines: string[] = (this as any).state?.lines ?? [];
		return lines.length >= 4 || this.getText().length > 300;
	}

	canToggleInputFold(): boolean {
		return this.hasCollapsedPasteMarkers() || this.isMultiLineCollapsible();
	}

	getCollapsedPasteStats(): { count: number; totalLines: number; totalChars: number } {
		const pastes: Map<number, string> | undefined = (this as any).pastes;
		if (!pastes || pastes.size === 0) return { count: 0, totalLines: 0, totalChars: 0 };
		const text = this.getText();
		let count = 0;
		let totalLines = 0;
		let totalChars = 0;
		for (const m of text.matchAll(EDITOR_PASTE_MARKER_RE)) {
			const id = Number.parseInt(m[1]!, 10);
			const content = pastes.get(id);
			if (content !== undefined) {
				count++;
				totalLines += content.split("\n").length;
				totalChars += content.length;
			}
		}
		return { count, totalLines, totalChars };
	}

	toggleInputFold(): "expanded" | "collapsed" | false {
		const pastes: Map<number, string> | undefined = (this as any).pastes;
		const state = (this as any).state as { lines: string[]; cursorLine: number; cursorCol: number } | undefined;
		if (!state || !pastes) return false;

		if (this.hasCollapsedPasteMarkers()) {
			(this as any).pushUndoSnapshot?.();
			const rawText = state.lines.join("\n");
			const savedBlocks: string[] = [];
			for (const m of rawText.matchAll(EDITOR_PASTE_MARKER_RE)) {
				const id = Number.parseInt(m[1]!, 10);
				const content = pastes.get(id);
				if (content !== undefined) {
					savedBlocks.push(content);
				}
			}
			this.lastExpandedPastes = savedBlocks;
			const expandedText: string = (this as any).expandPasteMarkers(rawText);
			pastes.clear();
			(this as any).pasteCounter = 0;
			const newLines = expandedText.split("\n");
			state.lines = newLines.length > 0 ? newLines : [""];
			state.cursorLine = Math.min(state.cursorLine, state.lines.length - 1);
			(this as any).setCursorCol?.(
				Math.min(state.cursorCol, (state.lines[state.cursorLine] ?? "").length),
			);
			this.onChange?.(this.getText());
			(this as any).tui?.requestRender();
			return "expanded";
		}

		const currentText = state.lines.join("\n");
		if (state.lines.length <= 1 && currentText.length <= 200) {
			return false;
		}

		(this as any).pushUndoSnapshot?.();
		pastes.clear();
		(this as any).pasteCounter = 0;

		let foldedText = currentText;
		let matchedAny = false;
		for (const block of this.lastExpandedPastes) {
			if ((block.includes("\n") || block.length > 200) && foldedText.includes(block)) {
				(this as any).pasteCounter++;
				const pasteId: number = (this as any).pasteCounter;
				pastes.set(pasteId, block);
				const blockLines = block.split("\n").length;
				const marker =
					blockLines > 1
						? `[paste #${pasteId} +${blockLines} lines]`
						: `[paste #${pasteId} ${block.length} chars]`;
				foldedText = foldedText.replace(block, () => marker);
				matchedAny = true;
			}
		}

		if (!matchedAny) {
			(this as any).pasteCounter = 1;
			pastes.set(1, currentText);
			const totalLines = state.lines.length;
			const marker =
				totalLines > 1
					? `[paste #1 +${totalLines} lines]`
					: `[paste #1 ${currentText.length} chars]`;
			foldedText = marker;
		}

		const foldedLines = foldedText.split("\n");
		state.lines = foldedLines.length > 0 ? foldedLines : [""];
		state.cursorLine = Math.min(state.cursorLine, state.lines.length - 1);
		(this as any).setCursorCol?.((state.lines[state.cursorLine] ?? "").length);
		(this as any).scrollOffset = 0;
		this.onChange?.(this.getText());
		(this as any).tui?.requestRender();
		return "collapsed";
	}

	private handleSmartPaste(pastedText: string, nativePaste: (text: string) => void): void {
		const decodedText = pastedText.replace(/\x1b\[(\d+);5u/g, (match, code) => {
			const cp = Number(code);
			if (cp >= 97 && cp <= 122) return String.fromCharCode(cp - 96);
			if (cp >= 65 && cp <= 90) return String.fromCharCode(cp - 64);
			return match;
		});
		const cleanText: string = (this as any).normalizeText
			? (this as any).normalizeText(decodedText)
			: decodedText.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\t/g, "    ");
		let filteredText = cleanText
			.split("")
			.filter((char) => char === "\n" || char.charCodeAt(0) >= 32)
			.join("");

		const pastedLines = filteredText.split("\n");
		const totalChars = filteredText.length;

		if (pastedLines.length > PASTE_COLLAPSE_MIN_LINES || totalChars > PASTE_COLLAPSE_MIN_CHARS) {
			(this as any).cancelAutocomplete?.();
			(this as any).exitHistoryBrowsing?.();
			(this as any).lastAction = null;
			(this as any).pushUndoSnapshot?.();

			if (/^[/~.]/.test(filteredText)) {
				const state = (this as any).state;
				const currentLine = state?.lines?.[state.cursorLine] || "";
				const charBeforeCursor = state?.cursorCol > 0 ? currentLine[state.cursorCol - 1] : "";
				if (charBeforeCursor && /\w/.test(charBeforeCursor)) {
					filteredText = ` ${filteredText}`;
				}
			}

			(this as any).pasteCounter = ((this as any).pasteCounter ?? 0) + 1;
			const pasteId: number = (this as any).pasteCounter;
			(this as any).pastes?.set(pasteId, filteredText);
			const marker =
				pastedLines.length > 1
					? `[paste #${pasteId} +${pastedLines.length} lines]`
					: `[paste #${pasteId} ${totalChars} chars]`;
			this.suppressSmartInsert = true;
			try {
				(this as any).insertTextAtCursorInternal(marker);
			} finally {
				this.suppressSmartInsert = false;
			}
			return;
		}

		nativePaste(pastedText);
	}

	override insertTextAtCursor(text: string): void {
		if (!this.suppressSmartInsert && text) {
			const lineCount = text.split(/\r?\n/).length;
			if (lineCount > PASTE_COLLAPSE_MIN_LINES || text.length > PASTE_COLLAPSE_MIN_CHARS) {
				this["handlePaste"](text);
				return;
			}
		}
		super.insertTextAtCursor(text);
	}

	private getPromptPrefix(): string {
		const thm = this.getAppTheme();
		const text = this.getText();
		const color = text.startsWith("!") ? "bashMode" : text.startsWith("/") ? "warning" : "accent";
		return thm.bold(thm.fg(color, "❯ "));
	}

	private focus = 0;
	private focusTime = 0;
	private focusFrame?: ReturnType<typeof setTimeout>;

	private updateFocus(hovered: boolean): number {
		const target = hovered ? 1 : 0;
		const now = performance.now();
		const step = reduceMotion ? 1 : Math.min(1, (this.focusTime ? now - this.focusTime : 16) / 160);
		this.focus += Math.sign(target - this.focus) * Math.min(step, Math.abs(target - this.focus));
		this.focusTime = this.focus === target ? 0 : now;
		if (this.focusTime && !this.focusFrame) {
			this.focusFrame = setTimeout(() => {
				this.focusFrame = undefined;
				const st = getGlobalState();
				if (st.activeEditor === this) st.tui?.requestRender();
			}, 16);
			this.focusFrame.unref?.();
		}
		return this.focus * this.focus * (3 - 2 * this.focus);
	}

	override renderTopBorder(width: number, hiddenLineCount: number): string {
		const baseBorder = super.renderTopBorder(width, hiddenLineCount);
		if (!this.canToggleInputFold() || width < 28) {
			return baseBorder;
		}

		const st = getGlobalState();
		const borderHovered = isHovered(this) && st.hoverSubRow === 0;
		const collapsed = this.hasCollapsedPasteMarkers();
		const stats = this.getCollapsedPasteStats();
		const info = collapsed
			? stats.totalLines > 1 ? `${stats.totalLines} 行` : `${stats.totalChars} 字符`
			: `${(this as any).state?.lines?.length ?? 1} 行`;
		const action = collapsed ? "展开粘贴" : "折叠输入";
		const shortcut = borderHovered && width >= 48 ? " · Ctrl+Alt+F" : "";
		const badge = ` ${disclosure(!collapsed, borderHovered)} ${fg(borderHovered ? "accent" : "muted", action + " " + info + shortcut)} `;

		const tail = this.borderColor("──");
		const rightSegment = `${badge}${tail}`;
		const rightWidth = visibleWidth(rightSegment);
		if (width <= rightWidth + 10) {
			return baseBorder;
		}

		const leftWidth = width - rightWidth;
		const leftPart = sliceByColumn(baseBorder, 0, leftWidth, true);
		const padCount = Math.max(0, leftWidth - visibleWidth(leftPart));
		return `${leftPart}${this.borderColor("─".repeat(padCount))}${rightSegment}`;
	}

	override render(width: number): string[] {
		if (width <= PROMPT_PREFIX_WIDTH + 2) {
			return super.render(width);
		}

		const st = getGlobalState();
		const hovered = isHovered(this);
		const thm = this.getAppTheme();
		setActiveTheme(thm);
		st.lastFrameAt = Date.now();
		const focus = this.updateFocus(hovered);
		const savedBorderColor = this.borderColor;
		// Pi normally colors the whole border by reasoning level. The footer already
		// shows that level, so reserve the border's accent for pointer focus.
		const border = (s: string) => {
			const resting = thm.fg("border", s);
			return focus ? tint(resting, thm.fg("accent", s), focus) : resting;
		};
		const innerWidth = width - PROMPT_PREFIX_WIDTH;
		let lines: string[];
		this.borderColor = border;
		try {
			lines = super.render(innerWidth);
		} finally {
			this.borderColor = savedBorderColor;
		}
		if (lines.length < 2) return lines;
		const visibleLineCount: number = (this as any).renderedVisibleLineCount ?? Math.max(1, lines.length - 2);
		const bottomBorderIdx = Math.min(lines.length - 1, visibleLineCount + 1);
		// Hand the pulse back to the editor when no live tool or reasoning row is visible.
		const busy = st.agentBusy && Date.now() - st.lastActiveRenderAt > 150;
		const borderPrefix = busy ? pulse("━━") : border("──");
		const firstPrompt = this.getPromptPrefix();
		const contPrompt = thm.fg("muted", "· ");
		const autocompleteIndent = " ".repeat(PROMPT_PREFIX_WIDTH);

		const out: string[] = new Array(lines.length);
		out[0] = `${borderPrefix}${lines[0]}`;

		const hasPastes = ((this as any).pastes?.size ?? 0) > 0;
		for (let i = 1; i < bottomBorderIdx; i++) {
			const prefix = i === 1 ? firstPrompt : contPrompt;
			let lineStr = lines[i]!;
			if (hasPastes && lineStr.includes("[paste #")) {
				const lineHovered = hovered && st.hoverSubRow === i;
				lineStr = lineStr.replace(
					/(?<!\x1b\[7m)(\[paste #\d+(?: (?:\+\d+ lines|\d+ chars))?\])/g,
					(m) => fg(lineHovered ? "accent" : "muted", bold(m)),
				);
			}
			out[i] = `${prefix}${lineStr}`;
		}

		out[bottomBorderIdx] = `${borderPrefix}${lines[bottomBorderIdx]}`;

		for (let i = bottomBorderIdx + 1; i < lines.length; i++) {
			out[i] = `${autocompleteIndent}${lines[i]}`;
		}

		return out;
	}

	private isClickOnPasteMarker(innerX: number, y: number): boolean {
		if (!this.hasCollapsedPasteMarkers()) return false;
		const visibleLineCount: number = (this as any).renderedVisibleLineCount ?? 0;
		if (y <= 0 || y > visibleLineCount) return false;
		const visualLines: Array<{ logicalLine: number; startCol: number; length: number }> | undefined =
			(this as any).buildVisualLineMap?.((this as any).lastWidth);
		const scrollOffset: number = (this as any).scrollOffset ?? 0;
		const visualLine = visualLines?.[scrollOffset + y - 1];
		if (!visualLine) return false;
		const state = (this as any).state as { lines: string[] } | undefined;
		const logicalLine = state?.lines?.[visualLine.logicalLine] ?? "";
		const chunk = logicalLine.slice(visualLine.startCol, visualLine.startCol + visualLine.length);
		if (!chunk.includes("[paste #")) return false;

		const maxPadding = Math.max(0, Math.floor(((this as any).lastWidth - 1) / 2));
		const paddingX = Math.min((this as any).paddingX ?? 0, maxPadding);
		const targetColumn = Math.max(0, innerX - paddingX);

		let visibleColumn = 0;
		const segments: Iterable<{ segment: string; index: number }> =
			(this as any).segment?.(chunk, "grapheme") ?? [];
		for (const grapheme of segments) {
			const segWidth = visibleWidth(grapheme.segment);
			const nextColumn = visibleColumn + segWidth;
			if (targetColumn >= visibleColumn && targetColumn < nextColumn) {
				return EDITOR_PASTE_MARKER_SINGLE_RE.test(grapheme.segment);
			}
			visibleColumn = nextColumn;
		}
		return false;
	}

	override handleMouse(event: TuiMouseEvent) {
		const innerX = Math.max(0, event.x - PROMPT_PREFIX_WIDTH);
		const innerWidth = Math.max(4, event.width - PROMPT_PREFIX_WIDTH);

		if (event.type === "move") {
			const changed = claimHover(this, event.y);
			const sub = super.handleMouse({
				...event,
				x: innerX,
				width: innerWidth,
			});
			return sub ?? { handled: true, render: changed };
		}

		if (event.type === "click" && event.button === "left") {
			if (event.y === 0 && this.canToggleInputFold()) {
				this.toggleInputFold();
				return { handled: true, render: true, focus: true };
			}
			if (this.isClickOnPasteMarker(innerX, event.y)) {
				this.toggleInputFold();
				return { handled: true, render: true, focus: true };
			}
		}

		return super.handleMouse({
			...event,
			x: innerX,
			width: innerWidth,
		});
	}
}

// ============================================================================
// 5. Claude-Style Collapsible User Messages (Auto-Fold Large Pastes & Logs)
// ============================================================================
const ORIG_USER_RENDER_KEY = Symbol.for("pretty-ui:origUserRender");
const ORIG_USER_MOUSE_KEY = Symbol.for("pretty-ui:origUserMouse");
const USER_AUTO_COLLAPSE_LINES = 6;
const USER_AUTO_COLLAPSE_CHARS = 450;
const USER_PREVIEW_LINES = 3;
const OSC133_END_PREFIX = "\x1b]133;B\x07\x1b]133;C\x07";

function installCollapsibleUserMessageRenderer(): void {
	const userProto = UserMessageComponent.prototype as any;
	if (!userProto[ORIG_USER_RENDER_KEY]) {
		userProto[ORIG_USER_RENDER_KEY] = userProto.render;
	}
	if (!userProto[ORIG_USER_MOUSE_KEY]) {
		userProto[ORIG_USER_MOUSE_KEY] = userProto.handleMouse;
	}

	const origUserRender = userProto[ORIG_USER_RENDER_KEY];
	const origUserMouse = userProto[ORIG_USER_MOUSE_KEY];

	userProto.setExpanded = function (expanded: boolean) {
		this.__userExpanded = expanded ? true : undefined;
		getGlobalState().tui?.requestRender();
	};

	userProto.render = function (width: number): readonly string[] {
		const lines: readonly string[] = origUserRender.call(this, width);
		if (!compactToolsEnabled || lines.length < 3) {
			return lines;
		}

		const contentLines = lines.slice(1, lines.length - 1);
		const totalLines = contentLines.length;
		this.__lastTotalLines = totalLines;

		const rawText = String(this.text ?? "");
		const rawLineCount = rawText.split("\n").length;
		const charCount = rawText.length;

		const shouldAutoCollapse =
			totalLines > USER_AUTO_COLLAPSE_LINES ||
			rawLineCount > USER_AUTO_COLLAPSE_LINES ||
			charCount > USER_AUTO_COLLAPSE_CHARS;
		const isCollapsible = totalLines >= 2 || shouldAutoCollapse;
		if (!isCollapsible) {
			return lines;
		}

		const defaultExpanded = !shouldAutoCollapse;
		const expanded: boolean = this.__userExpanded ?? defaultExpanded;
		const hovered = isHovered(this);

		const pad = " ".repeat(Math.max(1, this.outputPad ?? 1));
		const maxInnerWidth = Math.max(10, width - visibleWidth(pad) * 2);
		const styleWithUserBg = (innerText: string): string => {
			const clipped = truncateToWidth(innerText, maxInnerWidth, "…");
			const withMargins = `${pad}${clipped}${pad}`;
			const vis = visibleWidth(withMargins);
			const fill = " ".repeat(Math.max(0, width - vis));
			const full = withMargins + fill;
			const t = getActiveTheme();
			if (t) {
				try {
					return t.bg("userMessageBg", full);
				} catch {
					// fall through
				}
			}
			return full;
		};

		// 1. Collapsed state: show first preview lines + interactive fold summary bar
		if (!expanded) {
			const previewCount = totalLines > USER_PREVIEW_LINES ? USER_PREVIEW_LINES : 1;
			const previewLines = contentLines.slice(0, previewCount);
			const hiddenCount = Math.max(1, totalLines - previewCount);

			const foldLine = styleWithUserBg(`${disclosure(false, hovered)} ${fg(hovered ? "accent" : "muted",
				`还有 ${hiddenCount} 行 · ${charCount.toLocaleString()} 字符${hovered ? " · 展开" : ""}`)}`);

			return [lines[0]!, ...previewLines, foldLine, lines[lines.length - 1]!];
		}

		// 2. Expanded state for large messages (or manually expanded messages)
		if (shouldAutoCollapse || this.__userExpanded === true) {
			const collapseBar = styleWithUserBg(`${disclosure(true, hovered)} ${fg(hovered ? "accent" : "muted",
				`共 ${totalLines} 行 · ${charCount.toLocaleString()} 字符${hovered ? " · 收起" : ""}`)}`);

			if (totalLines > 12) {
				return [lines[0]!, collapseBar, ...contentLines, collapseBar, lines[lines.length - 1]!];
			}
			return [lines[0]!, ...contentLines, collapseBar, lines[lines.length - 1]!];
		}

		// 3. Medium multi-line message (2-6 lines) in default expanded state:
		// Show hover hint inside the existing bottom padding line (0 layout height shift!)
		if (hovered) {
			const bottomHint = OSC133_END_PREFIX + styleWithUserBg(fg("accent", `▾ 折叠输入 · ${totalLines} 行`));
			return [...lines.slice(0, -1), bottomHint];
		}

		return lines;
	};

	userProto.handleMouse = function (event: TuiMouseEvent) {
		if (!compactToolsEnabled) {
			return origUserMouse ? origUserMouse.call(this, event) : undefined;
		}
		if (event.type === "move") {
			const changed = claimHover(this, 0);
			return { handled: true, render: changed };
		}
		if (event.type === "click" && event.button === "left") {
			const rawText = String(this.text ?? "");
			const rawLineCount = rawText.split("\n").length;
			const charCount = rawText.length;
			const lastTotalLines = this.__lastTotalLines ?? rawLineCount;
			const shouldAutoCollapse =
				lastTotalLines > USER_AUTO_COLLAPSE_LINES ||
				rawLineCount > USER_AUTO_COLLAPSE_LINES ||
				charCount > USER_AUTO_COLLAPSE_CHARS;
			const isCollapsible = lastTotalLines >= 2 || shouldAutoCollapse;
			if (!isCollapsible) {
				return origUserMouse ? origUserMouse.call(this, event) : undefined;
			}
			const defaultExpanded = !shouldAutoCollapse;
			const currentExpanded = this.__userExpanded ?? defaultExpanded;
			this.__userExpanded = !currentExpanded;
			getGlobalState().tui?.requestRender();
			return { handled: true, render: true };
		}
		return origUserMouse ? origUserMouse.call(this, event) : undefined;
	};
}

// ============================================================================
// 5. Preserve Pre-Compaction History in UI & Interactive Compaction Card
// ============================================================================
function installFullHistoryPreserver() {
	const imProto = InteractiveMode.prototype as any;
	if (!imProto.__origRebuildChat) {
		imProto.__origRebuildChat = imProto.rebuildChatFromMessages;
		imProto.__origRenderInitial = imProto.renderInitialMessages;
		imProto.__origHandleEvent = imProto.handleEvent;
	}

	// Pi omits the entry ID on a live card in the compact history view.
	let cards: Map<string, string> | undefined;
	let latestId: string | undefined;
	function cardLabel(id?: string) {
		if (!cards) {
			const entries: SessionEntry[] = getGlobalState().lastInteractiveMode?.sessionManager?.getBranch() ?? [];
			cards = new Map();
			latestId = undefined;
			const outcomes = new Map<string, string>();
			for (let i = entries.length - 1; i >= 0; i--) {
				const e = entries[i];
				if (e.type === "custom" && typeof e.data === "string" && (e.customType === reused || e.customType === rejected)) {
					if (!outcomes.has(e.data)) outcomes.set(e.data, e.customType);
				} else if (e.type === "compaction") {
					latestId ??= e.id;
					cards.set(e.id, compactionLabel(e.details, outcomes.get(e.id)));
				}
			}
		}
		return cards.get(id ?? latestId ?? "");
	}

	const origRebuildChat = imProto.__origRebuildChat;
	const origRenderInitial = imProto.__origRenderInitial;
	const origHandleEvent = imProto.__origHandleEvent;

	imProto.rebuildChatFromMessages = function () {
		cards = undefined;
		const st = getGlobalState();
		st.lastInteractiveMode = this;
		setActiveTui(this.ui);
		if (!st.keepFullHistory) {
			return origRebuildChat.call(this);
		}
		this.chatContainer.clear();
		this.renderSessionEntries(this.sessionManager.getBranch());
	};

	imProto.renderInitialMessages = function () {
		cards = undefined;
		const st = getGlobalState();
		st.lastInteractiveMode = this;
		setActiveTui(this.ui);
		if (!st.keepFullHistory) {
			return origRenderInitial.call(this);
		}
		const entries = this.sessionManager.getBranch();
		this.renderSessionEntries(entries, {
			updateFooter: true,
			populateHistory: true,
		});
		this.renderProjectTrustWarningIfNeeded?.();
		const allEntries = this.sessionManager.getEntries();
		const compactionCount = allEntries.filter((e: any) => e.type === "compaction").length;
		if (compactionCount > 0) {
			const times = compactionCount === 1 ? "1 次" : `${compactionCount} 次`;
			this.showStatus?.(`会话已压缩 ${times} · 历史已保留 · /history 切换视图`);
		}
	};

	imProto.handleEvent = async function (event: any) {
		const st = getGlobalState();
		st.lastInteractiveMode = this;
		setActiveTui(this.ui);
		if (
			event?.type === "agent_start" ||
			event?.type === "turn_start" ||
			event?.type === "tool_execution_start"
		) {
			st.agentBusy = true;
			markAnimationActive();
		} else if (event?.type === "agent_end") {
			stopAnimTimerIfIdle();
		}
		const compacted = (event?.type === "compaction_end" && event.result && !event.aborted) ||
			(event?.type === "entry_appended" && event.entry?.type === "compaction");
		const replayed = event?.type === "entry_appended" && event.entry?.type === "custom" &&
			(event.entry.customType === reused || event.entry.customType === rejected);
		if (compacted || replayed) cards = undefined;
		await origHandleEvent.call(this, event);
		if (st.keepFullHistory && compacted) {
			this.rebuildChatFromMessages();
			this.footer?.invalidate?.();
			this.ui?.requestRender?.();
		}
	};

	// Beautify CompactionSummaryMessageComponent with hover & expandable rich markdown
	const compProto = CompactionSummaryMessageComponent.prototype as any;
	if (!compProto.__origRender) {
		compProto.__origRender = compProto.render;
		compProto.__origHandleMouse = compProto.handleMouse;
	}

	compProto.render = function (width: number): readonly string[] {
		const hovered = isHovered(this);
		const pad = " ".repeat(Math.max(0, this.outputPad ?? 1));
		const ruleWidth = Math.max(6, width - visibleWidth(pad) * 2);
		const tokenStr = Number(this.message?.tokensBefore ?? 0).toLocaleString();

		const borderColor = (s: string) => fg(hovered ? "accent" : "borderMuted", s);
		const chevron = disclosure(this.expanded, hovered);
		const badge = hovered ? fg("accent", this.expanded ? "  收起摘要" : "  展开摘要") : "";
		const label = cardLabel(this.messageId);
		const title = `${chevron} ${bold("上下文已压缩")}${label ? "  " + fg("accent", label) : ""}`;
		const remaining = ruleWidth - 4 - visibleWidth(title);
		const meta = [`  压缩前 ${tokenStr} tokens · 已保留历史`, `  压缩前 ${tokenStr} tokens`, ""]
			.find(s => visibleWidth(s + badge) <= remaining);
		const titleText = meta === undefined ? title : title + fg("muted", meta) + badge;
		const topRule = `${pad}${borderColor(`╭${"─".repeat(Math.max(1, ruleWidth - 2))}╮`)}`;
		const bottomRule = `${pad}${borderColor(`╰${"─".repeat(Math.max(1, ruleWidth - 2))}╯`)}`;
		const header = wrapTextWithAnsi(titleText, ruleWidth - 4).map(line => `${pad}${borderColor("│")} ${line}`);

		if (!this.expanded) {
			return [topRule, ...header, bottomRule];
		}

		const md = new Markdown(
			String(this.message?.summary ?? "").trim(),
			0,
			0,
			this.markdownTheme ?? getMarkdownTheme(),
			undefined,
			{
				transform: createPrettyMarkdownTransform(
					"summary",
					() => false,
					this.markdownTransformers,
					this.messageId,
					this.timestamp,
				),
			},
		);
		const mdLines = md.render(ruleWidth - 4);
		const sepLine = `${pad}${borderColor(`├${"─".repeat(Math.max(1, ruleWidth - 2))}┤`)}`;
		const bodyLines = mdLines.map((l: string) => `${pad}${borderColor("│")} ${l}`);
		return [topRule, ...header, sepLine, ...bodyLines, bottomRule];
	};

	compProto.handleMouse = function (event: TuiMouseEvent) {
		if (event.type === "move") {
			const changed = claimHover(this, event.y);
			return { handled: true, render: changed };
		}
		if (event.type === "click" && event.button === "left") {
			this.setExpanded(!this.expanded);
			getGlobalState().tui?.requestRender();
			return { handled: true, render: true };
		}
		return undefined;
	};
}

// ============================================================================
// Extension Entrypoint
// ============================================================================
export default function prettyUiExtension(pi: ExtensionAPI) {
	installRichMarkdownRenderer();
	installCompactThinkingRenderer();
	installGroupedToolRenderer();
	installCollapsibleUserMessageRenderer();
	installFullHistoryPreserver();

	pi.on("session_start", async (_event, ctx) => {
		if (!ctx.hasUI) return;
		setActiveTheme(ctx.ui.theme);
		ctx.ui.setEditorComponent(
			(tui, editorTheme, keybindings) => new ArrowPromptEditor(tui, editorTheme, keybindings, () => ctx.ui.theme),
		);
	});

	// Start/stop the breathing light animation loop automatically during agent turns
	pi.on("agent_start", async () => {
		const st = getGlobalState();
		st.agentBusy = true;
		markAnimationActive();
	});

	pi.on("agent_end", async () => {
		stopAnimTimerIfIdle();
	});

	// Detect & strip mid-stream upstream retries / continuations from local proxies (e.g. magpie / 127.0.0.1:3425)
	// SAFETY INVARIANT: Never blindly wipe already-streamed assistant text on a silence timeout (`>2.2s`),
	// because Magpie's `(*continuation)` (and normal network jitter) usually *continues* from the cutoff point
	// rather than restarting from scratch. Furthermore, whenever any mid-stream reset DOES happen, preserve
	// the pre-reset text in a fallback snapshot so if the post-reset output is only a short tail fragment,
	// we automatically restore/merge the prefix on `message_end` instead of permanently losing user output.
	let activeStreamContent: any[] | undefined;
	let activeStreamChunkId: string | undefined;
	let hasStreamedTextInTurn = false;
	let preservedStreamTextSnapshots: string[] = [];
	let preservedStreamThinkingSnapshots: string[] = [];
	let pendingSilenceCheck = false;
	let pendingSilenceBuffer = "";
	let lastTextDeltaAt = 0;

	const getStreamText = (content: any[] | undefined): string => {
		if (!Array.isArray(content)) return "";
		return content
			.filter((b) => b && b.type === "text" && typeof b.text === "string")
			.map((b) => b.text)
			.join("");
	};

	const getStreamThinking = (content: any[] | undefined): string => {
		if (!Array.isArray(content)) return "";
		return content
			.filter((b) => b && b.type === "thinking" && typeof b.thinking === "string")
			.map((b) => b.thinking)
			.join("");
	};

	const snapshotAndResetStreamBlocks = (includeToolCalls: boolean) => {
		if (!Array.isArray(activeStreamContent)) return;
		const existingText = getStreamText(activeStreamContent);
		if (existingText.trim().length > 0) {
			preservedStreamTextSnapshots.push(existingText);
		}
		const existingThinking = getStreamThinking(activeStreamContent);
		if (existingThinking.trim().length > 0) {
			preservedStreamThinkingSnapshots.push(existingThinking);
		}
		for (const block of activeStreamContent) {
			if (block && block.type === "text") {
				block.text = "";
			} else if (block && block.type === "thinking") {
				block.thinking = "";
			} else if (includeToolCalls && block && block.type === "toolCall") {
				block.id = "";
				block.partialArgs = "";
				block.arguments = {};
			}
		}
	};

	const isDuplicateDraftRestart = (existingFullText: string, incomingProbe: string): boolean => {
		const existingTrimmed = existingFullText.trimStart();
		const probeTrimmed = incomingProbe.trimStart();
		if (existingTrimmed.length < 24 || probeTrimmed.length < 16) return false;
		const compareLen = Math.min(24, existingTrimmed.length, probeTrimmed.length);
		return existingTrimmed.slice(0, compareLen) === probeTrimmed.slice(0, compareLen);
	};

	pi.on("message_start", async (event: any) => {
		if (event?.message?.role === "assistant" && Array.isArray(event.message.content)) {
			activeStreamContent = event.message.content;
			activeStreamChunkId = undefined;
			hasStreamedTextInTurn = false;
			preservedStreamTextSnapshots = [];
			preservedStreamThinkingSnapshots = [];
			pendingSilenceCheck = false;
			pendingSilenceBuffer = "";
			lastTextDeltaAt = 0;
		}
	});

	pi.on("provider_stream_event", async (event: any) => {
		const chunk = event?.data;
		if (!chunk || typeof chunk !== "object" || !Array.isArray(activeStreamContent)) return;

		const now = Date.now();
		const chunkId = typeof chunk.id === "string" && chunk.id.length > 0 ? chunk.id : undefined;
		const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;
		const delta = choice?.delta;
		const hasContentDelta = typeof delta?.content === "string" && delta.content.length > 0;

		const idChangedMidStream = Boolean(chunkId && activeStreamChunkId && chunkId !== activeStreamChunkId);
		const reasoningRestartedAfterText = Boolean(
			hasStreamedTextInTurn &&
				((typeof delta?.reasoning_content === "string" && delta.reasoning_content.length > 0) ||
					(typeof delta?.reasoning === "string" && delta.reasoning.length > 0) ||
					(typeof delta?.reasoning_text === "string" && delta.reasoning_text.length > 0)),
		);

		// When a silence gap (>2.2s) or a mid-stream `role: "assistant"` occurs, DO NOT wipe immediately!
		// Instead, enter `pendingSilenceCheck` and inspect the incoming text tokens: only if they clearly
		// repeat the very beginning of the already-streamed draft is it a full-draft restart; otherwise it
		// is a normal continuation (e.g. Magpie `(*continuation).unecho`) and must be appended intact.
		if (
			hasStreamedTextInTurn &&
			((hasContentDelta && lastTextDeltaAt > 0 && now - lastTextDeltaAt > 2200) || delta?.role === "assistant")
		) {
			pendingSilenceCheck = true;
			pendingSilenceBuffer = "";
		}

		if (idChangedMidStream || reasoningRestartedAfterText) {
			snapshotAndResetStreamBlocks(true);
			activeStreamChunkId = chunkId;
			hasStreamedTextInTurn = false;
			pendingSilenceCheck = false;
			pendingSilenceBuffer = "";
			lastTextDeltaAt = 0;
		} else if (chunkId && !activeStreamChunkId) {
			activeStreamChunkId = chunkId;
		}

		if (hasContentDelta) {
			if (pendingSilenceCheck) {
				const existingText = getStreamText(activeStreamContent);
				pendingSilenceBuffer += delta.content;
				if (isDuplicateDraftRestart(existingText, pendingSilenceBuffer)) {
					// Confirmed duplicate full-draft restart from the beginning:
					// replace the old draft with the buffered restart prefix accrued before this chunk.
					const priorRestartPrefix = pendingSilenceBuffer.slice(
						0,
						pendingSilenceBuffer.length - delta.content.length,
					);
					snapshotAndResetStreamBlocks(false);
					for (const block of activeStreamContent) {
						if (block && block.type === "text") {
							block.text = priorRestartPrefix;
							break;
						}
					}
					pendingSilenceCheck = false;
					pendingSilenceBuffer = "";
				} else if (pendingSilenceBuffer.trimStart().length >= 24) {
					// Not a duplicate prefix -> it's a normal continuation, keep everything intact!
					pendingSilenceCheck = false;
					pendingSilenceBuffer = "";
				}
			}
			hasStreamedTextInTurn = true;
			lastTextDeltaAt = now;
		}

		// Also guard against a tool_call retry at the same streamIndex with a new toolCall.id
		if (Array.isArray(delta?.tool_calls)) {
			for (const tc of delta.tool_calls) {
				if (tc?.id && tc?.function?.name) {
					for (const block of activeStreamContent) {
						if (
							block &&
							block.type === "toolCall" &&
							block.streamIndex === tc.index &&
							block.id &&
							block.id !== tc.id &&
							block.partialArgs
						) {
							block.id = tc.id;
							block.partialArgs = "";
							block.arguments = {};
						}
					}
				}
			}
		}
	});

	pi.on("message_end", async (event: any) => {
		if (event?.message?.role && event.message.role !== "assistant") {
			return;
		}
		// Final safety net before the assistant message is persisted to `.jsonl`:
		// If a mid-stream reset happened (`preservedStreamTextSnapshots` non-empty) and the post-reset
		// text is NOT a duplicate restart of the preserved prefix (i.e. it was actually a continuation tail
		// or the reset truncated the response), prepend the preserved text so it is never lost forever.
		if (Array.isArray(activeStreamContent) && preservedStreamTextSnapshots.length > 0) {
			const finalText = getStreamText(activeStreamContent);
			const preservedPrefix = preservedStreamTextSnapshots.join("");
			if (
				preservedPrefix.length > 0 &&
				!isDuplicateDraftRestart(preservedPrefix, finalText) &&
				!finalText.startsWith(preservedPrefix.slice(0, Math.min(32, preservedPrefix.length)))
			) {
				for (const block of activeStreamContent) {
					if (block && block.type === "text") {
						block.text = preservedPrefix + finalText;
						break;
					}
				}
			}
		}
		if (Array.isArray(activeStreamContent) && preservedStreamThinkingSnapshots.length > 0) {
			const finalThinking = getStreamThinking(activeStreamContent);
			if (!finalThinking.trim()) {
				const preservedThinking = preservedStreamThinkingSnapshots.join("\n");
				for (const block of activeStreamContent) {
					if (block && block.type === "thinking") {
						block.thinking = preservedThinking;
						break;
					}
				}
			}
		}
		activeStreamContent = undefined;
		activeStreamChunkId = undefined;
		hasStreamedTextInTurn = false;
		preservedStreamTextSnapshots = [];
		preservedStreamThinkingSnapshots = [];
		pendingSilenceCheck = false;
		pendingSilenceBuffer = "";
		lastTextDeltaAt = 0;
	});

	pi.on("session_shutdown", async () => {
		const st = getGlobalState();
		st.agentBusy = false;
		if (st.animTimer) {
			clearInterval(st.animTimer);
			st.animTimer = undefined;
		}
	});

	pi.registerCommand("compact-tools", {
		description: "Toggle Claude-style grouped tool & thinking view vs default output",
		handler: async (_args, ctx) => {
			compactToolsEnabled = !compactToolsEnabled;
			ctx.ui.notify(
				compactToolsEnabled
					? "Claude-style compact tools & thinking enabled"
					: "Default tool & thinking output restored",
				"info",
			);
		},
	});

	pi.registerCommand("pretty-md", {
		description: "Toggle rich Markdown rendering (framed code blocks, clean headings, bullets)",
		handler: async (_args, ctx) => {
			prettyMarkdownEnabled = !prettyMarkdownEnabled;
			ctx.ui.notify(
				prettyMarkdownEnabled ? "Rich Markdown rendering enabled" : "Default Markdown rendering restored",
				"info",
			);
		},
	});

	pi.registerCommand("history", {
		description: "Toggle showing full pre-compaction conversation history in chat scrollback",
		handler: async (_args, ctx) => {
			const st = getGlobalState();
			st.keepFullHistory = !st.keepFullHistory;
			const im = st.lastInteractiveMode;
			if (im && typeof im.rebuildChatFromMessages === "function") {
				im.rebuildChatFromMessages();
				im.ui?.requestRender?.();
			}
			ctx.ui.notify(
				st.keepFullHistory
					? "已开启：显示完整历史对话（含 Compact 之前的所有记录）"
					: "已切换：仅显示 Compact 之后的精简上下文",
				"info",
			);
		},
	});

	const toggleFoldAction = (ctx: any) => {
		const st = getGlobalState();
		const editor = st.activeEditor;
		if (editor && editor.canToggleInputFold()) {
			const result = editor.toggleInputFold();
			if (result === "expanded") {
				ctx.ui.notify("已展开输入框内的粘贴内容（可编辑，再次按 Ctrl+Alt+F 或点击上边框可折叠）", "info");
				return;
			}
			if (result === "collapsed") {
				ctx.ui.notify("已将输入框多行内容折叠为 [paste] 胶囊（发送时会自动还原完整文本）", "info");
				return;
			}
		}

		const children: any[] = st.lastInteractiveMode?.chatContainer?.children ?? [];
		const userComps = children.filter((c) => c instanceof UserMessageComponent);
		if (userComps.length === 0) {
			ctx.ui.notify("当前没有可折叠/展开的用户输入记录", "info");
			return;
		}

		// Find collapsible user messages
		const collapsible = userComps.filter((c: any) => {
			const raw = String(c.text ?? "");
			return (c.__lastTotalLines ?? raw.split("\n").length) >= 2 || raw.length > USER_AUTO_COLLAPSE_CHARS;
		});
		const targets = collapsible.length > 0 ? collapsible : userComps;
		const anyCollapsed = targets.some((c: any) => {
			const raw = String(c.text ?? "");
			const total = c.__lastTotalLines ?? raw.split("\n").length;
			const autoCollapse =
				total > USER_AUTO_COLLAPSE_LINES ||
				raw.split("\n").length > USER_AUTO_COLLAPSE_LINES ||
				raw.length > USER_AUTO_COLLAPSE_CHARS;
			const isExpanded = c.__userExpanded ?? !autoCollapse;
			return !isExpanded;
		});

		for (const c of targets) {
			(c as any).__userExpanded = anyCollapsed;
		}
		st.tui?.requestRender();
		ctx.ui.notify(
			anyCollapsed ? "已展开对话中的所有多行用户输入" : "已折叠对话中的所有多行用户输入",
			"info",
		);
	};

	pi.registerCommand("fold", {
		description: "Toggle folding/expanding pasted logs in the input box or user messages in chat",
		handler: async (_args, ctx) => {
			toggleFoldAction(ctx);
		},
	});

	pi.registerShortcut("ctrl+alt+f", {
		description: "Fold or unfold pasted logs in editor / user messages in chat",
		handler: async (ctx) => {
			toggleFoldAction(ctx);
		},
	});

	pi.registerToolRenderer((_toolName, next) => {
		const base = next();
		if (!base) return undefined;
		return {
			...base,
			renderShell: "self",
			renderCall(args, theme, context) {
				setActiveTheme(theme);
				return base.renderCall ? base.renderCall(args, theme, context) : new Text("", 0, 0);
			},
		};
	});
}
