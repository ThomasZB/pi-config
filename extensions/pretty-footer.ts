/** Two responsive rows for project/model and context/session usage. */

import * as fs from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
	DEFAULT_COMPACTION_SETTINGS,
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
	type ReadonlyFooterDataProvider,
	type SessionEntry,
	type Theme,
	type ThemeColor,
} from "@earendil-works/pi-coding-agent";
import { type TUI, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

interface CachedStats {
	sessionId: string;
	leafId: string | null;
	entryCount: number;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	turns: number;
	latestCacheHitRate?: number;
}

function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
	return `${Math.round(count / 1000000)}M`;
}

function formatCwd(cwd: string, home?: string): string {
	if (!home) return cwd;
	const resolvedCwd = resolve(cwd);
	const resolvedHome = resolve(home);
	const rel = relative(resolvedHome, resolvedCwd);
	const isInsideHome = rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
	if (!isInsideHome) return cwd;
	return rel === "" ? "~" : `~${sep}${rel}`;
}

function sanitizeStatusText(text: string): string {
	return text
		.replace(/[\r\n\t]/g, " ")
		.replace(/ +/g, " ")
		.trim();
}

function getThinkingColor(level: string): ThemeColor {
	switch (level) {
		case "minimal":
			return "thinkingMinimal";
		case "low":
			return "thinkingLow";
		case "medium":
			return "thinkingMedium";
		case "high":
			return "thinkingHigh";
		case "xhigh":
			return "thinkingXhigh";
		case "max":
			return "thinkingMax";
		default:
			return "thinkingOff";
	}
}

function getContextColor(percent: number): ThemeColor {
	if (percent >= 95) return "error";
	if (percent >= 85) return "warning";
	return "accent";
}

function renderProgressBar(theme: Theme, percent: number, width: number, color: ThemeColor): string {
	const filled = Math.min(width, Math.max(0, Math.round(percent * width / 100)));
	return theme.fg(color, "━".repeat(filled)) + theme.fg("borderMuted", "─".repeat(width - filled));
}

function alignRow(left: string, right: string, width: number): string {
	const padding = Math.max(0, width - visibleWidth(left) - visibleWidth(right));
	return truncateToWidth(left + " ".repeat(padding) + right, width, "…");
}


function estimateTextTokens(text: string): number {
	if (!text) return 0;
	let asciiChars = 0;
	let nonAsciiChars = 0;
	for (let i = 0; i < text.length; i++) {
		if (text.charCodeAt(i) <= 0x7f) {
			asciiChars++;
		} else {
			nonAsciiChars++;
		}
	}
	// Mixed English/Code (~4 chars/token) + CJK/Unicode (~1.5 chars/token)
	return Math.ceil(asciiChars / 4 + nonAsciiChars / 1.5);
}

function extractContentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const b = block as Record<string, unknown>;
		if (b.type === "text" && typeof b.text === "string") {
			parts.push(b.text);
		} else if (b.type === "thinking" && typeof b.thinking === "string") {
			parts.push(b.thinking);
		} else if (b.type === "toolCall") {
			parts.push(`${String(b.name ?? "")}:${JSON.stringify(b.arguments ?? {})}`);
		} else if (b.type === "image") {
			parts.push("x".repeat(4800));
		}
	}
	return parts.join("\n");
}

interface ContextConsumerItem {
	label: string;
	tokens: number;
	category: "system" | "tools" | "messages" | "toolResults";
}

interface ContextBreakdown {
	modelLabel: string;
	contextWindow: number;
	usedTokens: number;
	isCalibrated: boolean;
	systemTokens: number;
	memoryAndRulesTokens: number;
	toolSchemaTokens: number;
	activeToolCount: number;
	messageTokens: number;
	userTurnCount: number;
	assistantTurnCount: number;
	compactionSummaryTokens: number;
	toolResultTokens: number;
	toolResultCount: number;
	microCompactedCount: number;
	microCompactedSavedTokens: number;
	autoCompactEnabled: boolean;
	autoCompactNote: string;
	triggerTokens: number;
	reserveTokens: number;
	freeTokens: number;
	topConsumers: ContextConsumerItem[];
}

function resolveContextAutoCompactInfo(
	pi: ExtensionAPI,
	cwd: string,
	contextWindow: number,
	model?: { provider: string; id: string },
): { enabled: boolean; triggerTokens: number; reserveTokens: number; note: string } {
	const safeWindow = contextWindow > 0 ? contextWindow : 200_000;
	const maxSafeTrigger = Math.max(8_000, safeWindow - 8_192);

	const readJson = (p: string): Record<string, any> | undefined => {
		if (!fs.existsSync(p)) return undefined;
		try {
			const parsed = JSON.parse(fs.readFileSync(p, "utf-8").replace(/^\uFEFF/, ""));
			return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed : undefined;
		} catch {
			return undefined;
		}
	};

	const parseRule = (
		raw: unknown,
	): { mode: "off" | "native" } | { mode: "percent"; percent: number } | { mode: "tokens"; tokens: number } | undefined => {
		if (raw === undefined || raw === null) return undefined;
		if (typeof raw === "boolean") return { mode: raw ? "native" : "off" };
		if (typeof raw === "number" && Number.isFinite(raw)) {
			if (raw === 0) return { mode: "off" };
			if (raw >= 15 && raw <= 97) return { mode: "percent", percent: Math.round(raw * 10) / 10 };
			if (raw >= 8_000) return { mode: "tokens", tokens: Math.round(raw) };
			return undefined;
		}
		if (typeof raw === "string") {
			const lower = raw.trim().toLowerCase();
			if (!lower) return undefined;
			if (["off", "false", "disable", "disabled", "none", "0"].includes(lower)) return { mode: "off" };
			if (["on", "true", "auto", "default", "native", "reset"].includes(lower)) return { mode: "native" };
			const pct = lower.match(/^(\d+(?:\.\d+)?)\s*%$/);
			if (pct) {
				const v = Number.parseFloat(pct[1]);
				return v >= 15 && v <= 97 ? { mode: "percent", percent: Math.round(v * 10) / 10 } : undefined;
			}
			const unit = lower.match(/^(\d+(?:\.\d+)?)\s*([km])$/);
			if (unit) {
				const v = Math.round(Number.parseFloat(unit[1]) * (unit[2] === "m" ? 1_000_000 : 1_000));
				return v >= 8_000 ? { mode: "tokens", tokens: v } : undefined;
			}
			if (/^\d+(?:\.\d+)?$/.test(lower)) {
				const v = Number.parseFloat(lower);
				if (v === 0) return { mode: "off" };
				if (v >= 15 && v <= 97) return { mode: "percent", percent: Math.round(v * 10) / 10 };
				if (v >= 8_000) return { mode: "tokens", tokens: Math.round(v) };
			}
			return undefined;
		}
		if (typeof raw === "object" && !Array.isArray(raw)) {
			const obj = raw as { enabled?: boolean; threshold?: unknown };
			if (obj.enabled === false) return { mode: "off" };
			if (obj.threshold !== undefined) return parseRule(obj.threshold);
			if (obj.enabled === true) return { mode: "native" };
		}
		return undefined;
	};

	const proj = readJson(join(cwd, ".pi", "settings.json"));
	const glob = readJson(join(getAgentDir(), "settings.json"));
	const modelKey = model ? `${model.provider}/${model.id}` : undefined;
	const nativeReserve =
		(modelKey ? proj?.compaction?.modelOverrides?.[modelKey]?.reserveTokens : undefined) ??
		proj?.compaction?.reserveTokens ??
		(modelKey ? glob?.compaction?.modelOverrides?.[modelKey]?.reserveTokens : undefined) ??
		glob?.compaction?.reserveTokens ??
		DEFAULT_COMPACTION_SETTINGS.reserveTokens;

	const rule =
		parseRule(pi.getFlag("autocompact")) ??
		parseRule(process.env.PI_AUTOCOMPACT ?? process.env.PI_AUTOCOMPACT_PCT) ??
		parseRule(proj?.autoCompact) ??
		parseRule(glob?.autoCompact) ??
		(proj?.compaction?.enabled === false || glob?.compaction?.enabled === false
			? { mode: "off" as const }
			: { mode: "native" as const });

	if (rule.mode === "off") {
		return {
			enabled: false,
			triggerTokens: safeWindow,
			reserveTokens: 0,
			note: "自动压缩已关闭 (/autocompact off)",
		};
	}
	if (rule.mode === "percent") {
		const triggerTokens = Math.max(8_000, Math.min(Math.round((rule.percent / 100) * safeWindow), maxSafeTrigger));
		const reserveTokens = Math.max(0, safeWindow - triggerTokens);
		return {
			enabled: true,
			triggerTokens,
			reserveTokens,
			note: `阈值 ${rule.percent}% (~${formatTokens(triggerTokens)} 触发，预留 ${formatTokens(reserveTokens)})`,
		};
	}
	if (rule.mode === "tokens") {
		const triggerTokens = Math.max(8_000, Math.min(rule.tokens, maxSafeTrigger));
		const reserveTokens = Math.max(0, safeWindow - triggerTokens);
		return {
			enabled: true,
			triggerTokens,
			reserveTokens,
			note: `阈值 ${formatTokens(triggerTokens)} (预留 ${formatTokens(reserveTokens)})`,
		};
	}
	const triggerTokens = Math.max(8_000, safeWindow - nativeReserve);
	const reserveTokens = Math.max(0, safeWindow - triggerTokens);
	return {
		enabled: true,
		triggerTokens,
		reserveTokens,
		note: `原生默认 (~${formatTokens(triggerTokens)} 触发，预留 ${formatTokens(reserveTokens)})`,
	};
}

function computeContextBreakdown(pi: ExtensionAPI, ctx: ExtensionContext): ContextBreakdown {
	const usage = ctx.getContextUsage();
	const model = ctx.model;
	const modelLabel = model ? `${model.provider}/${model.id}` : "no-model";
	const contextWindow = usage?.contextWindow ?? model?.contextWindow ?? 200_000;

	// 1. System prompt & injected sections
	const sysPrompt = ctx.getSystemPrompt() || "";
	const rawSystemTotal = estimateTextTokens(sysPrompt);
	let rawMemoryAndRules = 0;
	for (const tag of ["persistent_memory", "project_session_continuity", "claude_rules"]) {
		const match = sysPrompt.match(new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`));
		if (match?.[1]) {
			rawMemoryAndRules += estimateTextTokens(match[1]);
		}
	}
	const rawBaseSystem = Math.max(0, rawSystemTotal - rawMemoryAndRules);

	// 2. Active tool schemas
	const activeNames = new Set(pi.getActiveTools());
	const activeTools = pi.getAllTools().filter((t) => activeNames.has(t.name));
	let rawToolSchemas = 0;
	for (const tool of activeTools) {
		const schemaStr = `${tool.name}\n${tool.description ?? ""}\n${JSON.stringify(tool.parameters ?? {})}`;
		rawToolSchemas += estimateTextTokens(schemaStr);
	}

	// 3. Projected conversation messages & tool results
	const allEntries = ctx.sessionManager.getEntries();
	const seqById = new Map<string, number>();
	allEntries.forEach((entry, idx) => {
		seqById.set(entry.id, idx + 1);
	});

	const projection = ctx.sessionManager.buildSessionProjection();
	let rawMessages = 0;
	let rawCompactionSummary = 0;
	let rawToolResults = 0;
	let userTurnCount = 0;
	let assistantTurnCount = 0;
	let toolResultCount = 0;
	let microCompactedCount = 0;
	let rawMicroCompactedSaved = 0;

	const rawConsumers: ContextConsumerItem[] = [];

	for (const projEntry of projection.entries) {
		const src: SessionEntry = projEntry.sourceEntry;
		const seq = seqById.get(src.id);
		const seqPrefix = seq ? `#${seq} ` : "";

		if (src.type === "compaction") {
			const summaryTok = estimateTextTokens(src.summary || "");
			rawCompactionSummary += summaryTok;
			rawMessages += summaryTok;
			if (summaryTok > 100) {
				rawConsumers.push({
					label: `${seqPrefix}Compaction summary`,
					tokens: summaryTok,
					category: "messages",
				});
			}
			continue;
		}

		for (const msg of projEntry.messages) {
			const m = msg as unknown as Record<string, unknown>;
			const role = String(m.role ?? "");
			const text = extractContentText(m.content);
			const tok = estimateTextTokens(text);

			if (role === "toolResult") {
				rawToolResults += tok;
				toolResultCount++;
				const toolName = String(m.toolName ?? "tool");

				// Check if this toolResult was micro-compacted compared to sourceEntry
				if (src.type === "message" && src.message.role === "toolResult") {
					const origText = extractContentText(src.message.content);
					const origTok = estimateTextTokens(origText);
					if (origTok > tok + 50) {
						microCompactedCount++;
						rawMicroCompactedSaved += origTok - tok;
					}
				}

				rawConsumers.push({
					label: `${seqPrefix}toolResult(${toolName})`,
					tokens: tok,
					category: "toolResults",
				});
			} else if (role === "user") {
				userTurnCount++;
				rawMessages += tok;
				const preview = text.replace(/\s+/g, " ").trim().slice(0, 32);
				rawConsumers.push({
					label: `${seqPrefix}user "${preview}${text.length > 32 ? "…" : ""}"`,
					tokens: tok,
					category: "messages",
				});
			} else if (role === "assistant") {
				assistantTurnCount++;
				rawMessages += tok;
				rawConsumers.push({
					label: `${seqPrefix}assistant response`,
					tokens: tok,
					category: "messages",
				});
			} else if (role !== "system") {
				rawMessages += tok;
			}
		}
	}

	const rawTotal = rawBaseSystem + rawMemoryAndRules + rawToolSchemas + rawMessages + rawToolResults;
	const hasActualTokens = typeof usage?.tokens === "number" && usage.tokens > 0;
	const usedTokens = hasActualTokens ? usage.tokens! : rawTotal;
	const scale = hasActualTokens && rawTotal > 0 ? usedTokens / rawTotal : 1;

	const systemTokens = Math.round((rawBaseSystem + rawMemoryAndRules) * scale);
	const memoryAndRulesTokens = Math.round(rawMemoryAndRules * scale);
	const toolSchemaTokens = Math.round(rawToolSchemas * scale);
	const messageTokens = Math.round(rawMessages * scale);
	const compactionSummaryTokens = Math.round(rawCompactionSummary * scale);
	const toolResultTokens = Math.max(
		0,
		usedTokens - systemTokens - toolSchemaTokens - messageTokens,
	);
	const microCompactedSavedTokens = Math.round(rawMicroCompactedSaved * scale);

	const acInfo = resolveContextAutoCompactInfo(pi, ctx.cwd, contextWindow, model);
	const reserveTokens = acInfo.reserveTokens;
	const freeTokens = Math.max(0, contextWindow - usedTokens);

	const topConsumers = rawConsumers
		.map((c) => ({ ...c, tokens: Math.round(c.tokens * scale) }))
		.filter((c) => c.tokens > 0)
		.sort((a, b) => b.tokens - a.tokens)
		.slice(0, 5);

	return {
		modelLabel,
		contextWindow,
		usedTokens,
		isCalibrated: hasActualTokens,
		systemTokens,
		memoryAndRulesTokens,
		toolSchemaTokens,
		activeToolCount: activeTools.length,
		messageTokens,
		userTurnCount,
		assistantTurnCount,
		compactionSummaryTokens,
		toolResultTokens,
		toolResultCount,
		microCompactedCount,
		microCompactedSavedTokens,
		autoCompactEnabled: acInfo.enabled,
		autoCompactNote: acInfo.note,
		triggerTokens: acInfo.triggerTokens,
		reserveTokens,
		freeTokens,
		topConsumers,
	};
}

function renderSegmentedContextBar(
	theme: Theme,
	bd: ContextBreakdown,
	barWidth: number,
): string {
	const total = Math.max(1, bd.contextWindow);
	const segments: Array<{ tokens: number; color: ThemeColor; char: string }> = [
		{ tokens: bd.systemTokens, color: "mdLink", char: "█" },
		{ tokens: bd.toolSchemaTokens, color: "accent", char: "█" },
		{ tokens: bd.messageTokens, color: "success", char: "█" },
		{ tokens: bd.toolResultTokens, color: "warning", char: "█" },
		{ tokens: Math.min(bd.freeTokens, bd.reserveTokens), color: "borderMuted", char: "▒" },
	];

	let usedCells = 0;
	const parts: string[] = [];

	for (const seg of segments) {
		if (seg.tokens <= 0) continue;
		const exactCells = (seg.tokens / total) * barWidth;
		const cells = seg.tokens > 0 ? Math.max(1, Math.round(exactCells)) : 0;
		const clamped = Math.min(cells, Math.max(0, barWidth - usedCells));
		if (clamped > 0) {
			parts.push(theme.fg(seg.color, seg.char.repeat(clamped)));
			usedCells += clamped;
		}
	}

	const remainingCells = Math.max(0, barWidth - usedCells);
	if (remainingCells > 0) {
		parts.push(theme.fg("dim", "░".repeat(remainingCells)));
	}

	return `${theme.fg("borderMuted", "[")}${parts.join("")}${theme.fg("borderMuted", "]")}`;
}

type QuotaWindow = { period: string; remaining: number; reset: number };

// Codex streams use primary/window_minutes; the usage endpoint uses primary_window/limit_window_seconds.
function codexWindows(data: unknown): QuotaWindow[] {
	if (!data || typeof data !== "object") return [];
	const limits = data as Record<string, unknown>;
	const windows: QuotaWindow[] = [];
	for (const key of ["primary", "secondary"]) {
		const w = (limits[key] ?? limits[key + "_window"]) as Record<string, number> | undefined;
		if (!w) continue;
		const minutes = w.window_minutes ?? w.limit_window_seconds / 60;
		const used = w.used_percent;
		const reset = w.reset_at * 1000;
		if (!Number.isSafeInteger(minutes) || minutes <= 0 || !Number.isFinite(used) || used < 0 ||
			!Number.isFinite(reset) || reset <= Date.now()) continue;
		const period = minutes % 1440 === 0 ? `${minutes / 1440}d` : minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`;
		windows.push({ period, remaining: Math.max(0, Math.round(100 - used)), reset });
	}
	return windows;
}

async function fetchCodexWindows(ctx: ExtensionContext) {
	const model = ctx.model;
	if (model?.provider !== "openai-codex" || !ctx.modelRegistry.isUsingOAuth(model)) return [];
	const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
	if (!auth.ok || !auth.apiKey) return [];
	// Use the same workspace claim as Pi's Codex adapter. Never forward credentials to a custom base URL.
	const claims = JSON.parse(Buffer.from(auth.apiKey.split(".")[1], "base64url").toString());
	const account = claims["https://api.openai.com/auth"]?.chatgpt_account_id;
	if (typeof account !== "string" || !account) return [];
	const response = await fetch("https://chatgpt.com/backend-api/wham/usage", {
		headers: { Authorization: `Bearer ${auth.apiKey}`, "ChatGPT-Account-Id": account },
		redirect: "error", signal: AbortSignal.timeout(6000),
	});
	if (!response.ok) return [];
	const body = await response.json() as { rate_limit?: unknown };
	return codexWindows(body.rate_limit);
}

export default function prettyFooterExtension(pi: ExtensionAPI) {
	let enabled = true;
	let quota: QuotaWindow[] = [];
	const currentQuota = () => quota.filter(w => w.reset > Date.now());
	pi.on("provider_stream_event", event => {
		if (event.provider !== "openai-codex") return;
		const data = event.data as { type?: string; rate_limits?: unknown } | null;
		if (data?.type === "codex.rate_limits") quota = codexWindows(data.rate_limits);
	});
	pi.on("after_provider_response", ({ headers }, ctx) => {
		if (ctx.model?.provider !== "openai-codex") return;
		const read = (key: string) => ({
			used_percent: Number(headers[`x-codex-${key}-used-percent`] || undefined),
			window_minutes: Number(headers[`x-codex-${key}-window-minutes`]),
			reset_at: Number(headers[`x-codex-${key}-reset-at`]),
		});
		const windows = codexWindows({ primary: read("primary"), secondary: read("secondary") });
		if (windows.length) quota = windows;
	});
	pi.on("model_select", () => { quota = []; });
	let cachedStats: CachedStats | undefined;

	function computeStats(ctx: ExtensionContext): CachedStats {
		const sm = ctx.sessionManager;
		const sessionId = sm.getSessionId();
		const leafId = sm.getLeafId();
		// getEntryCount is available at runtime but absent from ReadonlySessionManager.
		let entries: SessionEntry[] | undefined;
		let entryCount: number;
		if ("getEntryCount" in sm && typeof sm.getEntryCount === "function") {
			entryCount = sm.getEntryCount();
		} else {
			entries = sm.getEntries();
			entryCount = entries.length;
		}

		if (
			cachedStats &&
			cachedStats.sessionId === sessionId &&
			cachedStats.leafId === leafId &&
			cachedStats.entryCount === entryCount
		) {
			return cachedStats;
		}

		let input = 0;
		let output = 0;
		let cacheRead = 0;
		let cacheWrite = 0;
		let cost = 0;
		let turns = 0;
		let latestCacheHitRate: number | undefined;

		for (const entry of entries ?? sm.getEntries()) {
			const message = entry.type === "message" ? entry.message : undefined;
			const usage = entry.type === "usage" || entry.type === "compaction" || entry.type === "branch_summary"
				? entry.usage
				: message?.role === "assistant" || message?.role === "toolResult" ? message.usage : undefined;
			// Only the active conversation determines turn count and latest cache hit rate.
			if (message?.role === "assistant") {
				turns++;
				if (usage) {
					const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
					if (promptTokens > 0) latestCacheHitRate = (usage.cacheRead / promptTokens) * 100;
				}
			}
			if (!usage) continue;
			input += usage.input || 0;
			output += usage.output || 0;
			cacheRead += usage.cacheRead || 0;
			cacheWrite += usage.cacheWrite || 0;
			cost += usage.cost?.total || 0;
		}

		cachedStats = {
			sessionId,
			leafId,
			entryCount,
			input,
			output,
			cacheRead,
			cacheWrite,
			cost,
			turns,
			latestCacheHitRate,
		};
		return cachedStats;
	}

	function createFooterComponent(ctx: ExtensionContext, tui: TUI, theme: Theme, footerData: ReadonlyFooterDataProvider) {
		const unsubBranch = footerData.onBranchChange(() => tui.requestRender());
		let compactKey = "";
		let threshold = 0;

		return {
			dispose: unsubBranch,
			invalidate() { compactKey = ""; },
			render(width: number): string[] {
				if (width <= 0) return [];

				const margin = width >= 60 ? "  " : "";
				const room = width - 2 * margin.length;
				const dot = theme.fg("dim", " · ");
				const fits = (left: string, right: string) => visibleWidth(left) + visibleWidth(right) + 2 <= room;
				const row = (left: string, right: string) => margin + alignRow(left, right, room) + margin;

				// Reserve both ends first. Long paths and status labels must never push the model off screen.
				const cwd = ctx.sessionManager.getCwd();
				const path = formatCwd(cwd, process.env.HOME || process.env.USERPROFILE);
				const project = basename(path) || path;
				const model = ctx.model;
				const id = model?.id || "no-model";
				const shortId = id.split("/").pop() || id;
				const level = pi.getThinkingLevel() || "off";
				const thinking = model?.reasoning ? dot + theme.fg(getThinkingColor(level), level) : "";
				const modelRoom = Math.max(1, room - Math.min(visibleWidth(project), Math.floor(room / 3)) - 2);
				const suffix = visibleWidth(thinking) + 5 <= modelRoom ? thinking : "";
				let right = theme.bold(theme.fg("accent", truncateToWidth(shortId, modelRoom - visibleWidth(suffix), "…"))) + suffix;
				let left = theme.bold(truncateToWidth(project, Math.max(0, room - visibleWidth(right) - 2), "…"));
				const branch = footerData.getGitBranch();
				const session = ctx.sessionManager.getSessionName();
				const statuses = new Map(footerData.getExtensionStatuses());
				const background = statuses.get("background");
				if (background) {
					statuses.delete("background");
					const available = room - visibleWidth(left + dot) - visibleWidth(right) - 2;
					if (available >= 7) left += dot + truncateToWidth(sanitizeStatusText(background), available, "…");
				}
				for (const label of [branch ? theme.fg("muted", branch) : "", ...Array.from(statuses).sort(([a], [b]) => a.localeCompare(b)).map(([, s]) => s), session && theme.fg("muted", session)]) {
					if (!label) continue;
					const candidate = left + dot + sanitizeStatusText(label);
					if (fits(candidate, right)) left = candidate;
				}
				const provider = footerData.getAvailableProviderCount() > 1 && model?.provider ? model.provider + "/" : "";
				const qualified = theme.fg("muted", provider + id.slice(0, -shortId.length)) + right;
				if (fits(left, qualified)) right = qualified;
				const parent = theme.fg("muted", path.slice(0, -project.length));
				if (fits(parent + left, right)) left = parent + left;
				const line1 = row(left, right);

				const contextUsage = ctx.getContextUsage();
				const contextWindow = contextUsage?.contextWindow ?? model?.contextWindow ?? 0;
				const contextPercent = contextUsage?.percent ?? null;
				const contextTokens =
					contextUsage?.tokens ??
					(contextPercent !== null && contextWindow > 0
						? Math.round((contextPercent / 100) * contextWindow)
						: null);

				// Read compaction settings once per model, never once per animation frame.
				const key = JSON.stringify([cwd, model?.provider, id, contextWindow]);
				if (key !== compactKey) {
					const rule = resolveContextAutoCompactInfo(pi, cwd, contextWindow, model);
					threshold = rule.enabled ? rule.triggerTokens : contextWindow;
					compactKey = key;
				}
				const pct = contextPercent ?? (contextTokens !== null && contextWindow ? contextTokens * 100 / contextWindow : null);
				const color = getContextColor(threshold && contextTokens !== null ? contextTokens * 100 / threshold : pct ?? 0);
				const value = (n: number | null) => n === null ? "–" : formatTokens(n);
				const percent = pct === null ? theme.fg("muted", "–") : theme.bold(theme.fg(color, `${Math.floor(pct)}%`));
				const usage = contextWindow ? theme.fg("muted", `${value(contextTokens)}/${formatTokens(contextWindow)}`) : "";
				const bar = pct !== null && room >= 40 ? renderProgressBar(theme, pct, room >= 90 ? 14 : room >= 60 ? 10 : 6, color) : "";
				const label = theme.fg("muted", room >= 40 ? "Context" : "CTX");
				left = [label, bar, percent, usage].filter(Boolean).join(" ");
				if (visibleWidth(left) > room) left = [percent, usage].filter(Boolean).join(" ");

				const stats = computeStats(ctx);
				right = "";
				const metrics = [
					...(model?.provider === "openai-codex" ? currentQuota().map(w => `${w.period} ${w.remaining}% left`) : []),
					(stats.input || stats.output) && `↑${formatTokens(stats.input)} ↓${formatTokens(stats.output)}`,
					stats.latestCacheHitRate !== undefined && `Cache ${stats.latestCacheHitRate.toFixed(0)}%`,
					stats.cost > 0 && `$${stats.cost.toFixed(3)}`,
					stats.cacheRead > 0 && `Read ${formatTokens(stats.cacheRead)}`,
					stats.turns > 0 && `${stats.turns} turn${stats.turns > 1 ? "s" : ""}`,
				];
				for (const metric of metrics) {
					if (!metric) continue;
					const candidate = (right ? right + dot : "") + theme.fg("muted", metric);
					if (fits(left, candidate)) right = candidate;
				}
				return [line1, row(left, right)];
			},
		};
	}

	const applyFooter = (ctx: ExtensionContext) => {
		if (!ctx.hasUI) return;
		if (enabled) {
			ctx.ui.setFooter((tui, theme, footerData) => createFooterComponent(ctx, tui, theme, footerData));
		} else {
			ctx.ui.setFooter(undefined);
		}
	};

	pi.on("session_start", async (_event, ctx) => {
		quota = [];
		applyFooter(ctx);
	});

	pi.registerCommand("usage", {
		description: "查看 Codex 订阅剩余额度和重置时间",
		handler: async (_args, ctx) => {
			if (ctx.model?.provider !== "openai-codex") {
				ctx.ui.notify("请切换到 openai-codex 模型查看订阅额度。当前会话用量见 /session。", "info");
				return;
			}
			const previous = quota;
			const fresh = await fetchCodexWindows(ctx).catch(() => []);
			if (fresh.length && quota === previous) quota = fresh;
			const windows = currentQuota();
			if (!windows.length) {
				ctx.ui.notify("未获取到 Codex 额度，请检查登录状态或在下一次回复后重试。", "warning");
				return;
			}
			const lines = windows.map(w => `${w.period} 剩余 ${w.remaining}% · ${new Date(w.reset).toLocaleString()} 重置`);
			ctx.ui.notify([fresh.length ? "Codex 订阅额度" : "Codex 订阅额度（刷新失败，显示最近一次数据）", ...lines].join("\n"), "info");
		},
	});

	pi.registerCommand("footer", {
		description: "Toggle between the colorful progress-bar footer and Pi's default footer",
		handler: async (_args, ctx) => {
			enabled = !enabled;
			applyFooter(ctx);
			ctx.ui.notify(enabled ? "Pretty footer enabled" : "Default footer restored", "info");
		},
	});

	pi.registerCommand("context", {
		description: "查看当前会话上下文 Token 占用拆解 (System / Tools / Messages / Tool Outputs / 微压缩节省)",
		handler: async (_args, ctx) => {
			const bd = computeContextBreakdown(pi, ctx);
			const stats = computeStats(ctx);
			const pct = bd.contextWindow > 0 ? (bd.usedTokens / bd.contextWindow) * 100 : 0;

			const formatRow = (
				theme: Theme,
				dotColor: ThemeColor,
				dotChar: string,
				title: string,
				tokens: number,
				detail: string,
			) => {
				const rowPct = bd.contextWindow > 0 ? ((tokens / bd.contextWindow) * 100).toFixed(1) : "0.0";
				const dot = theme.fg(dotColor, dotChar);
				const nameCol = title.padEnd(18);
				const tokCol = formatTokens(tokens).padStart(7);
				const pctCol = `(${rowPct.padStart(4)}%)`;
				return `  ${dot} ${theme.fg("text", nameCol)} ${theme.bold(tokCol)} ${theme.fg("muted", pctCol)}  ${theme.fg("dim", detail)}`;
			};

			const buildLines = (theme: Theme, width: number): string[] => {
				const barWidth = Math.max(20, Math.min(48, width - 10));
				const pctColor = getContextColor(bd.autoCompactEnabled && bd.triggerTokens
					? bd.usedTokens * 100 / bd.triggerTokens : pct);
				const calibTag = bd.isCalibrated ? "API 精确校准" : "本地估算";
				const cacheTag =
					stats.latestCacheHitRate !== undefined
						? ` · Cache 命中 ${stats.latestCacheHitRate.toFixed(0)}%`
						: "";
				const costTag = stats.cost > 0 ? ` · $${stats.cost.toFixed(3)}` : "";

				const lines: string[] = [
					truncateToWidth(
						`${theme.bold(theme.fg("accent", "Context Usage"))} ${theme.fg("muted", "—")} ${theme.fg("text", bd.modelLabel)}`,
						width,
					),
					truncateToWidth(
						`  ${theme.bold(theme.fg(pctColor, `${formatTokens(bd.usedTokens)} / ${formatTokens(bd.contextWindow)} tokens (${pct.toFixed(1)}%)`))}  ${theme.fg("dim", `[${calibTag}${cacheTag}${costTag}]`)}`,
						width,
					),
					`  ${renderSegmentedContextBar(theme, bd, barWidth)}`,
					"",
					truncateToWidth(
						formatRow(
							theme,
							"mdLink",
							"█",
							"System & Memory",
							bd.systemTokens,
							bd.memoryAndRulesTokens > 0
								? `含记忆/规则/连续性 ~${formatTokens(bd.memoryAndRulesTokens)}`
								: "base system prompt",
						),
						width,
					),
					truncateToWidth(
						formatRow(
							theme,
							"accent",
							"█",
							"Tool Definitions",
							bd.toolSchemaTokens,
							`${bd.activeToolCount} active tools`,
						),
						width,
					),
					truncateToWidth(
						formatRow(
							theme,
							"success",
							"█",
							"Messages",
							bd.messageTokens,
							`${bd.userTurnCount} user, ${bd.assistantTurnCount} assistant${bd.compactionSummaryTokens > 0 ? ` (含摘要 ~${formatTokens(bd.compactionSummaryTokens)})` : ""}`,
						),
						width,
					),
					truncateToWidth(
						formatRow(
							theme,
							"warning",
							"█",
							"Tool Outputs",
							bd.toolResultTokens,
							`${bd.toolResultCount} results${bd.microCompactedSavedTokens > 0 ? ` (⚡ 微压缩已省 ~${formatTokens(bd.microCompactedSavedTokens)}, ${bd.microCompactedCount} 项)` : ""}`,
						),
						width,
					),
					truncateToWidth(
						formatRow(
							theme,
							"borderMuted",
							"▒",
							"Autocompact Buffer",
							Math.min(bd.freeTokens, bd.reserveTokens),
							bd.autoCompactNote,
						),
						width,
					),
					truncateToWidth(
						formatRow(
							theme,
							"dim",
							"░",
							"Free Space",
							Math.max(0, bd.freeTokens - bd.reserveTokens),
							!bd.autoCompactEnabled
								? `距离窗口上限还剩 ~${formatTokens(bd.freeTokens)}`
								: bd.usedTokens >= bd.triggerTokens
									? "已达自动压缩水位，将在本轮空闲后自动压缩"
									: `距离自动压缩还剩 ~${formatTokens(Math.max(0, bd.triggerTokens - bd.usedTokens))}`,
						),
						width,
					),
				];

				if (bd.topConsumers.length > 0) {
					lines.push("");
					lines.push(truncateToWidth(`  ${theme.bold(theme.fg("muted", "Top Context Consumers (当前最占空间的项):"))}`, width));
					bd.topConsumers.forEach((item, idx) => {
						const itemPct = bd.contextWindow > 0 ? ((item.tokens / bd.contextWindow) * 100).toFixed(1) : "0.0";
						const color: ThemeColor = item.category === "toolResults" ? "warning" : "success";
						lines.push(
							truncateToWidth(
								`    ${theme.fg("dim", `${idx + 1}.`)} ${theme.fg(color, formatTokens(item.tokens).padStart(6))} ${theme.fg("dim", `(${itemPct}%)`)}  ${theme.fg("text", item.label)}`,
								width,
							),
						);
					});
				}

				return lines;
			};

			if (ctx.mode === "tui") {
				await ctx.ui.custom<void>((_tui, theme, keybindings, done) => ({
					render(width: number) {
						return [
							...buildLines(theme, width),
							"",
							truncateToWidth(`  ${theme.fg("dim", "按 Enter / Esc / Space 关闭面板")}`, width),
						];
					},
					handleInput(data: string) {
						if (
							keybindings.matches(data, "tui.select.confirm") ||
							keybindings.matches(data, "tui.select.cancel") ||
							data === " " ||
							data === "q"
						) {
							done();
						}
					},
					invalidate() {},
				}));
			} else {
				const dummyTheme = {
					fg: (_c: ThemeColor, t: string) => t,
					bold: (t: string) => t,
				} as unknown as Theme;
				ctx.ui.notify(buildLines(dummyTheme, 100).join("\n"), "info");
			}
		},
	});
}
