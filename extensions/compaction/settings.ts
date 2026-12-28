/**
 * What compaction reads from the environment and Pi's settings files: when to compact, how much to keep, which
 * model writes the summary, and whether Codex compacts natively as well. Read again each time it is needed.
 *
 * - The trigger: the `--autocompact` flag, `PI_AUTOCOMPACT` (or `PI_AUTOCOMPACT_PCT`), `autoCompact` in the
 *   settings files, their `compaction.enabled: false` (off), then Pi's own threshold. `off`, `auto` (Pi's own), a
 *   share such as `80%` (15 to 97 %) or a token count such as `200k` (at least 8000, at most 80 % of the window);
 *   in a settings file also `{ "enabled", "threshold", "customInstructions" }`.
 * - The summary model: the `--compact-model` or `--fast-model` flag, `PI_COMPACTION_MODEL` or `PI_FAST_MODEL`, then
 *   `compaction.model`, `compactionModel`, `fast.model` or `fastModel`. One name or several (a list, or commas); the
 *   first one Pi knows and has credentials for, with `:<thinking>` after it or not. Thinking comes from the
 *   matching `...thinkingLevel` keys and is off by default. Failing all, the main model.
 * - Pi's own `compaction.reserveTokens`, `compaction.keepRecentTokens` and `compaction.modelOverrides`.
 * - `nativeCompaction: false` turns Codex's own compaction off, `nativeCompactionOverrides` sets it per model.
 *
 * The settings files are the project's `.pi/settings.json`, only when Pi trusts the project, then the global one.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, Model, ProviderHeaders } from "@earendil-works/pi-ai";
import { DEFAULT_COMPACTION_SETTINGS, type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";

export const VALID_THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

interface CompactionModelConfig {
	/** Ordered list of model candidates (e.g. ["anthropic/claude-haiku-4-5", "gemini-2.5-flash"]) */
	models: string[];
	/** Thinking level used during compaction (defaults to "off" when using a dedicated compaction model) */
	thinkingLevel?: ThinkingLevel;
	/** Where the model setting came from */
	source: "flag" | "env" | "project" | "global" | "default";
}

interface RawAutoCompactObject {
	enabled?: boolean;
	threshold?: string | number;
	customInstructions?: string;
	[key: string]: unknown;
}

type RawAutoCompactValue = boolean | number | string | RawAutoCompactObject;

export interface RawSettingsFile {
	autoCompact?: RawAutoCompactValue;
	nativeCompaction?: boolean;
	nativeCompactionOverrides?: Record<string, "prefer" | "off">;
	images?: { blockImages?: boolean };
	fastModel?: string | string[];
	fastThinkingLevel?: string;
	fast?: {
		model?: string | string[];
		thinkingLevel?: string;
		[key: string]: unknown;
	};
	compactionModel?: string | string[];
	compactionThinkingLevel?: string;
	compaction?: {
		enabled?: boolean;
		reserveTokens?: number;
		modelOverrides?: Record<string, { reserveTokens?: number; keepRecentTokens?: number }>;
		model?: string | string[];
		thinkingLevel?: string;
		[key: string]: unknown;
	};
	[key: string]: unknown;
}

export const MIN_PERCENT_THRESHOLD = 15;
export const MAX_PERCENT_THRESHOLD = 97;
export const MIN_TOKEN_THRESHOLD = 8_000;
/** Fixed token thresholds (e.g. "200k") are capped at 80% of the model's context window */
const MAX_FIXED_TOKEN_WINDOW_RATIO = 0.8;
/** Minimum output/prompt headroom reserved so the summarization call itself does not overflow */
export const MIN_SUMMARY_HEADROOM_TOKENS = 8_192;

type ParsedAutoCompactRule =
	| { mode: "off"; customInstructions?: string }
	| { mode: "native"; customInstructions?: string }
	| { mode: "percent"; percent: number; customInstructions?: string }
	| { mode: "tokens"; tokens: number; customInstructions?: string };

export interface ResolvedAutoCompactConfig {
	enabled: boolean;
	mode: "off" | "native" | "percent" | "tokens";
	source: "flag" | "env" | "project" | "global" | "default";
	/** Human-readable rule label, e.g. "80%" / "160k" / "native (预留 16.4k)" / "off" */
	label: string;
	/** Effective context token level that triggers auto-compaction for the active model */
	triggerTokens: number;
	/** Effective buffer tokens (contextWindow - triggerTokens) */
	reserveTokens: number;
	/**
	 * Context size at which a compaction can no longer wait for a better cut: pi's native
	 * reserve below the window (pi compacts by itself there), never below the trigger
	 */
	hardLimitTokens: number;
	percent?: number;
	configuredTokens?: number;
	/** True if a fixed token limit had to be clamped down to fit a smaller model window */
	clampedToWindow?: boolean;
	customInstructions?: string;
}

export function formatCompactTokens(count: number): string {
	if (count < 1_000) return `${Math.round(count)}`;
	if (count < 10_000) return `${(count / 1_000).toFixed(1)}k`;
	if (count < 1_000_000) return `${Math.round(count / 1_000)}k`;
	return `${(count / 1_000_000).toFixed(1)}M`;
}

export function parseAutoCompactSpec(raw: unknown): ParsedAutoCompactRule | undefined {
	if (raw === undefined || raw === null) return undefined;

	if (typeof raw === "boolean") {
		return raw ? { mode: "native" } : { mode: "off" };
	}

	if (typeof raw === "number") {
		if (!Number.isFinite(raw)) return undefined;
		if (raw === 0) return { mode: "off" };
		if (raw >= MIN_PERCENT_THRESHOLD && raw <= MAX_PERCENT_THRESHOLD) {
			return { mode: "percent", percent: Math.round(raw * 10) / 10 };
		}
		if (raw >= MIN_TOKEN_THRESHOLD) {
			return { mode: "tokens", tokens: Math.round(raw) };
		}
		return undefined;
	}

	if (typeof raw === "string") {
		const trimmed = raw.trim();
		if (!trimmed) return undefined;
		const lower = trimmed.toLowerCase();

		if (["off", "false", "disable", "disabled", "none", "0"].includes(lower)) {
			return { mode: "off" };
		}
		if (["on", "true", "auto", "default", "native", "reset"].includes(lower)) {
			return { mode: "native" };
		}

		// Percentage: "80%" or "82.5%"
		const pctMatch = lower.match(/^(\d+(?:\.\d+)?)\s*%$/);
		if (pctMatch) {
			const pct = Number.parseFloat(pctMatch[1]);
			if (Number.isFinite(pct) && pct >= MIN_PERCENT_THRESHOLD && pct <= MAX_PERCENT_THRESHOLD) {
				return { mode: "percent", percent: Math.round(pct * 10) / 10 };
			}
			return undefined;
		}

		// Token suffix: "160k", "1.2m"
		const unitMatch = lower.match(/^(\d+(?:\.\d+)?)\s*([km])$/);
		if (unitMatch) {
			const base = Number.parseFloat(unitMatch[1]);
			const mult = unitMatch[2] === "m" ? 1_000_000 : 1_000;
			const tokens = Math.round(base * mult);
			if (Number.isFinite(tokens) && tokens >= MIN_TOKEN_THRESHOLD) {
				return { mode: "tokens", tokens };
			}
			return undefined;
		}

		// Plain numeric string: 15..97 -> percent, >= 8000 -> tokens
		if (/^\d+(?:\.\d+)?$/.test(lower)) {
			const num = Number.parseFloat(lower);
			if (num === 0) return { mode: "off" };
			if (num >= MIN_PERCENT_THRESHOLD && num <= MAX_PERCENT_THRESHOLD) {
				return { mode: "percent", percent: Math.round(num * 10) / 10 };
			}
			if (num >= MIN_TOKEN_THRESHOLD) {
				return { mode: "tokens", tokens: Math.round(num) };
			}
		}

		return undefined;
	}

	if (typeof raw === "object" && !Array.isArray(raw)) {
		const obj = raw as RawAutoCompactObject;
		const customInstructions =
			typeof obj.customInstructions === "string" && obj.customInstructions.trim()
				? obj.customInstructions.trim()
				: undefined;
		if (obj.enabled === false) {
			return { mode: "off", customInstructions };
		}
		if (obj.threshold !== undefined) {
			const parsed = parseAutoCompactSpec(obj.threshold);
			if (parsed) {
				return { ...parsed, customInstructions };
			}
		}
		if (obj.enabled === true || customInstructions) {
			return { mode: "native", customInstructions };
		}
	}

	return undefined;
}

function getNativeReserveTokens(
	projectSettings?: RawSettingsFile,
	globalSettings?: RawSettingsFile,
	model?: { provider: string; id: string },
): number {
	const key = model && modelKey(model);
	const candidates = [
		key ? projectSettings?.compaction?.modelOverrides?.[key]?.reserveTokens : undefined,
		projectSettings?.compaction?.reserveTokens,
		key ? globalSettings?.compaction?.modelOverrides?.[key]?.reserveTokens : undefined,
		globalSettings?.compaction?.reserveTokens,
	];
	for (const val of candidates) {
		if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
			return Math.round(val);
		}
	}
	return DEFAULT_COMPACTION_SETTINGS.reserveTokens;
}

export function resolveAutoCompactConfig(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	contextWindow: number,
): ResolvedAutoCompactConfig {
	const safeWindow = contextWindow > 0 ? contextWindow : 200_000;
	const maxSafeTrigger = Math.max(MIN_TOKEN_THRESHOLD, safeWindow - MIN_SUMMARY_HEADROOM_TOKENS);

	const { projectSettings, globalSettings } = readSettings(ctx);
	const nativeReserve = getNativeReserveTokens(projectSettings, globalSettings, ctx.model);
	const nativeLimit = Math.max(MIN_TOKEN_THRESHOLD, safeWindow - nativeReserve);

	const sources: Array<{ raw: unknown; source: ResolvedAutoCompactConfig["source"] }> = [
		{ raw: pi.getFlag("autocompact"), source: "flag" },
		{ raw: process.env.PI_AUTOCOMPACT ?? process.env.PI_AUTOCOMPACT_PCT, source: "env" },
		{ raw: projectSettings?.autoCompact, source: "project" },
		{ raw: globalSettings?.autoCompact, source: "global" },
	];

	let chosenRule: ParsedAutoCompactRule | undefined;
	let chosenSource: ResolvedAutoCompactConfig["source"] = "default";

	for (const entry of sources) {
		const parsed = parseAutoCompactSpec(entry.raw);
		if (parsed) {
			chosenRule = parsed;
			chosenSource = entry.source;
			break;
		}
	}

	// Respect native `compaction.enabled: false` when `autoCompact` is not explicitly configured
	if (!chosenRule) {
		if (projectSettings?.compaction?.enabled === false) {
			chosenRule = { mode: "off" };
			chosenSource = "project";
		} else if (globalSettings?.compaction?.enabled === false) {
			chosenRule = { mode: "off" };
			chosenSource = "global";
		} else {
			chosenRule = { mode: "native" };
			chosenSource = "default";
		}
	}

	if (chosenRule.mode === "off") {
		return {
			enabled: false,
			mode: "off",
			source: chosenSource,
			label: "off",
			triggerTokens: safeWindow,
			reserveTokens: 0,
			hardLimitTokens: nativeLimit,
			customInstructions: chosenRule.customInstructions,
		};
	}

	if (chosenRule.mode === "percent") {
		const rawTrigger = Math.round((chosenRule.percent / 100) * safeWindow);
		const triggerTokens = Math.max(MIN_TOKEN_THRESHOLD, Math.min(rawTrigger, maxSafeTrigger));
		return {
			enabled: true,
			mode: "percent",
			source: chosenSource,
			label: `${chosenRule.percent}%`,
			percent: chosenRule.percent,
			triggerTokens,
			reserveTokens: Math.max(0, safeWindow - triggerTokens),
			hardLimitTokens: Math.max(triggerTokens, nativeLimit),
			customInstructions: chosenRule.customInstructions,
		};
	}

	if (chosenRule.mode === "tokens") {
		const ratioCap = Math.round(safeWindow * MAX_FIXED_TOKEN_WINDOW_RATIO);
		const effectiveCap = Math.max(MIN_TOKEN_THRESHOLD, Math.min(ratioCap, maxSafeTrigger));
		const clampedToWindow = chosenRule.tokens > effectiveCap;
		const triggerTokens = Math.max(MIN_TOKEN_THRESHOLD, Math.min(chosenRule.tokens, effectiveCap));
		return {
			enabled: true,
			mode: "tokens",
			source: chosenSource,
			label: formatCompactTokens(chosenRule.tokens),
			configuredTokens: chosenRule.tokens,
			clampedToWindow,
			triggerTokens,
			reserveTokens: Math.max(0, safeWindow - triggerTokens),
			hardLimitTokens: Math.max(triggerTokens, nativeLimit),
			customInstructions: chosenRule.customInstructions,
		};
	}

	const triggerTokens = Math.max(MIN_TOKEN_THRESHOLD, safeWindow - nativeReserve);
	return {
		enabled: true,
		mode: "native",
		source: chosenSource,
		label: `Pi 默认阈值（预留 ${formatCompactTokens(nativeReserve)}）`,
		triggerTokens,
		reserveTokens: Math.max(0, safeWindow - triggerTokens),
		hardLimitTokens: Math.max(triggerTokens, nativeLimit),
		customInstructions: chosenRule.customInstructions,
	};
}

export function parseModelCandidates(value: unknown): string[] {
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (!trimmed || trimmed === "default" || trimmed === "off" || trimmed === "none" || trimmed === "auto") {
			return [];
		}
		return trimmed
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean);
	}
	if (Array.isArray(value)) {
		return value
			.filter((item): item is string => typeof item === "string")
			.map((s) => s.trim())
			.filter(Boolean);
	}
	return [];
}

export function parseThinkingLevel(value: unknown): ThinkingLevel | undefined {
	if (typeof value !== "string") return undefined;
	const normalized = value.trim().toLowerCase() as ThinkingLevel;
	return VALID_THINKING_LEVELS.includes(normalized) ? normalized : undefined;
}

export function readJsonSettings(filePath: string): RawSettingsFile | undefined {
	if (!fs.existsSync(filePath)) return undefined;
	try {
		const raw = fs.readFileSync(filePath, "utf-8").replace(/^\uFEFF/, "");
		const parsed = JSON.parse(raw);
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
			? (parsed as RawSettingsFile)
			: undefined;
	} catch {
		return undefined;
	}
}

/** The project's settings pick the model that reads the conversation, so an untrusted project has none. */
function readSettings(ctx: ExtensionContext) {
	return {
		projectSettings: ctx.isProjectTrusted() ? readJsonSettings(path.join(ctx.cwd, ".pi", "settings.json")) : undefined,
		globalSettings: readJsonSettings(path.join(getAgentDir(), "settings.json")),
	};
}

export function resolveConfig(pi: ExtensionAPI, ctx: ExtensionContext, fastOnly = false): CompactionModelConfig {
	const flagModel = (fastOnly ? undefined : pi.getFlag("compact-model")) ?? pi.getFlag("fast-model");
	const flagCandidates = parseModelCandidates(flagModel);

	const envCandidates = parseModelCandidates(
		(fastOnly ? undefined : process.env.PI_COMPACTION_MODEL) ?? process.env.PI_FAST_MODEL,
	);
	const envThinking = parseThinkingLevel(
		(fastOnly ? undefined : process.env.PI_COMPACTION_THINKING) ?? process.env.PI_FAST_THINKING,
	);

	const { projectSettings, globalSettings } = readSettings(ctx);

	const projectCandidates = parseModelCandidates(
		(fastOnly ? undefined : projectSettings?.compaction?.model ?? projectSettings?.compactionModel) ??
			projectSettings?.fast?.model ??
			projectSettings?.fastModel,
	);
	const globalCandidates = parseModelCandidates(
		(fastOnly ? undefined : globalSettings?.compaction?.model ?? globalSettings?.compactionModel) ??
			globalSettings?.fast?.model ??
			globalSettings?.fastModel,
	);

	const projectThinking = parseThinkingLevel(
		(fastOnly ? undefined : projectSettings?.compaction?.thinkingLevel ?? projectSettings?.compactionThinkingLevel) ??
			projectSettings?.fast?.thinkingLevel ??
			projectSettings?.fastThinkingLevel,
	);
	const globalThinking = parseThinkingLevel(
		(fastOnly ? undefined : globalSettings?.compaction?.thinkingLevel ?? globalSettings?.compactionThinkingLevel) ??
			globalSettings?.fast?.thinkingLevel ??
			globalSettings?.fastThinkingLevel,
	);

	const thinkingLevel = envThinking ?? projectThinking ?? globalThinking;

	if (flagCandidates.length > 0) {
		return { models: flagCandidates, thinkingLevel: thinkingLevel ?? "off", source: "flag" };
	}
	if (envCandidates.length > 0) {
		return { models: envCandidates, thinkingLevel: thinkingLevel ?? "off", source: "env" };
	}
	if (projectCandidates.length > 0) {
		return { models: projectCandidates, thinkingLevel: thinkingLevel ?? "off", source: "project" };
	}
	if (globalCandidates.length > 0) {
		return { models: globalCandidates, thinkingLevel: thinkingLevel ?? "off", source: "global" };
	}

	return {
		models: [],
		thinkingLevel,
		source: "default",
	};
}

/**
 * Find a matching model from `ctx.modelRegistry` given a candidate spec:
 * - Exact `provider/modelId`
 * - Exact `modelId` (preferring models with configured auth)
 * - Case-insensitive substring match on `provider/modelId` or `modelId`
 */
export function findCandidateModel(
	ctx: ExtensionContext,
	spec: string,
): { model: Model<Api>; thinkingOverride?: ThinkingLevel } | undefined {
	let modelSpec = spec.trim();
	let thinkingOverride: ThinkingLevel | undefined;

	// Support optional `:thinkingLevel` suffix, e.g. `anthropic/claude-haiku-4-5:off`
	const colonIndex = modelSpec.lastIndexOf(":");
	if (colonIndex > 0) {
		const maybeLevel = parseThinkingLevel(modelSpec.slice(colonIndex + 1));
		if (maybeLevel) {
			thinkingOverride = maybeLevel;
			modelSpec = modelSpec.slice(0, colonIndex);
		}
	}

	const available = ctx.modelRegistry.getAvailable();
	const allModels = ctx.modelRegistry.getAll();

	const slashIndex = modelSpec.indexOf("/");
	if (slashIndex > 0) {
		const provider = modelSpec.slice(0, slashIndex).trim();
		const modelId = modelSpec.slice(slashIndex + 1).trim();
		const exact = ctx.modelRegistry.find(provider, modelId);
		if (exact) return { model: exact, thinkingOverride };

		const lowerProvider = provider.toLowerCase();
		const lowerId = modelId.toLowerCase();
		const ciMatch =
			available.find(
				(m) => m.provider.toLowerCase() === lowerProvider && m.id.toLowerCase() === lowerId,
			) ??
			allModels.find(
				(m) => m.provider.toLowerCase() === lowerProvider && m.id.toLowerCase() === lowerId,
			);
		if (ciMatch) return { model: ciMatch, thinkingOverride };
	}

	const lowerSpec = modelSpec.toLowerCase();

	// 1. Exact ID match in available models first, then all models
	const exactIdMatch =
		available.find((m) => m.id.toLowerCase() === lowerSpec) ??
		allModels.find((m) => m.id.toLowerCase() === lowerSpec);
	if (exactIdMatch) return { model: exactIdMatch, thinkingOverride };

	// 2. Substring match in available models
	const substringMatch = available.find(
		(m) =>
			m.id.toLowerCase().includes(lowerSpec) ||
			`${m.provider}/${m.id}`.toLowerCase().includes(lowerSpec),
	);
	if (substringMatch) return { model: substringMatch, thinkingOverride };

	return undefined;
}

// Pi's compaction declarations narrow headers to strings. The runtime forwards
// them unchanged to pi-ai, where null removes an inherited provider header.
export function compactionHeaders(headers?: ProviderHeaders): Record<string, string> | undefined {
	return headers as Record<string, string> | undefined;
}

/**
 * Resolve the actual model + auth to use for summarization.
 * Falls back to the active session model so semantic compaction guidelines still apply
 * even when no separate `fastModel` is configured.
 */
export async function resolveCompactionTarget(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	config = resolveConfig(pi, ctx),
): Promise<
	| {
			model: Model<Api>;
			apiKey?: string;
			headers?: Record<string, string>;
			env?: Record<string, string>;
			thinkingLevel: ThinkingLevel;
			source: CompactionModelConfig["source"];
			usesCustomTarget: boolean;
	  }
	| undefined
> {
	const fallbackToSessionModel = async (thinkingOverride?: ThinkingLevel) => {
		if (!ctx.model) return undefined;
		const auth = await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model);
		if (!auth.ok) return undefined;
		const currentThinking = pi.getThinkingLevel();
		const effectiveThinking = thinkingOverride ?? currentThinking;
		const requestModel = auth.baseUrl ? { ...ctx.model, baseUrl: auth.baseUrl } : ctx.model;
		return {
			model: requestModel,
			apiKey: auth.apiKey,
			headers: compactionHeaders(auth.headers),
			env: auth.env,
			thinkingLevel: effectiveThinking,
			source: config.source,
			usesCustomTarget: Boolean(thinkingOverride && thinkingOverride !== currentThinking),
		};
	};

	// No custom model configured: follow active session model (with optional thinking override)
	if (config.models.length === 0) {
		return fallbackToSessionModel(config.thinkingLevel);
	}

	// Try each configured candidate model in order
	const errors: string[] = [];
	for (const candidate of config.models) {
		const found = findCandidateModel(ctx, candidate);
		if (!found) {
			errors.push(`未找到模型 "${candidate}"`);
			continue;
		}
		const auth = await ctx.modelRegistry.getApiKeyAndHeaders(found.model);
		if (!auth.ok) {
			errors.push(`${found.model.provider}/${found.model.id} 鉴权失败 (${auth.error})`);
			continue;
		}
		const targetThinking = found.thinkingOverride ?? config.thinkingLevel ?? "off";
		const isSameAsActive =
			Boolean(ctx.model) &&
			found.model.provider === ctx.model!.provider &&
			found.model.id === ctx.model!.id &&
			targetThinking === pi.getThinkingLevel();
		const requestModel = auth.baseUrl ? { ...found.model, baseUrl: auth.baseUrl } : found.model;
		return {
			model: requestModel,
			apiKey: auth.apiKey,
			headers: compactionHeaders(auth.headers),
			env: auth.env,
			thinkingLevel: targetThinking,
			source: config.source,
			usesCustomTarget: !isSameAsActive,
		};
	}

	if (errors.length > 0 && ctx.hasUI) {
		ctx.ui.notify(
			`压缩模型不可用 (${errors.join("；")})，已回退到当前对话模型`,
			"warning",
		);
	}
	return fallbackToSessionModel(config.thinkingLevel);
}

export function resolveKeepRecentTokens(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
): number {
	const key = ctx.model && modelKey(ctx.model);
	const runtimeSettings = typeof pi.getSettings === "function" ? pi.getSettings() : undefined;
	const { projectSettings, globalSettings } = readSettings(ctx);
	const candidates = [
		key ? runtimeSettings?.compaction?.modelOverrides?.[key]?.keepRecentTokens : undefined,
		runtimeSettings?.compaction?.keepRecentTokens,
		key ? projectSettings?.compaction?.modelOverrides?.[key]?.keepRecentTokens : undefined,
		projectSettings?.compaction?.keepRecentTokens,
		key ? globalSettings?.compaction?.modelOverrides?.[key]?.keepRecentTokens : undefined,
		globalSettings?.compaction?.keepRecentTokens,
	];
	for (const val of candidates) {
		if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
			return Math.round(val);
		}
	}
	return DEFAULT_COMPACTION_SETTINGS.keepRecentTokens;
}

export type NativeMode = "auto" | "prefer" | "off";

export const modelKey = (m: { provider: string; id: string }) => `${m.provider}/${m.id}`;

export function nativePolicy(ctx: ExtensionContext, key: string) {
	const { projectSettings: local, globalSettings: global } = readSettings(ctx);
	const projectMode = local?.nativeCompactionOverrides?.[key];
	const selected = projectMode ?? global?.nativeCompactionOverrides?.[key];
	const mode: NativeMode = selected === "prefer" || selected === "off" ? selected : "auto";
	// A separate compaction request must not bypass Pi's image filter.
	const blocked = (local?.images?.blockImages ?? global?.images?.blockImages) ? "已禁用图片，仅使用文本摘要"
		: (local?.nativeCompaction ?? global?.nativeCompaction ?? true) !== true ? "原生压缩已关闭" : undefined;
	return { mode, blocked, source: projectMode ? "项目" : mode === "auto" ? "默认" : "全局" };
}
