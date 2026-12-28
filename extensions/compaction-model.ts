/**
 * Compaction Model, Adaptive Auto-Compact & Semantic State Prompt Extension
 *
 * 1. Injects high-precision semantic state preservation guidelines (inspired by
 *    arXiv:2611.05306 Appendix A) into `/compact`, auto-compaction, and `/tree`
 *    branch summarization:
 *    - Separates verified facts from unverified hypotheses
 *    - Tracks verification status of code/config modifications
 *    - Preserves failed paths / ruled-out approaches to prevent rework
 *    - Records actionable next steps, completion criteria, and recall pointers
 *
 * 2. Adaptive Auto-Compact (`/autocompact`):
 *    - Percentage-first context threshold (e.g. `80%`) that scales automatically
 *      with any model's `contextWindow` (200K -> 160K, 1M -> 800K), never capping
 *      stronger/larger-window models with stale fixed token limits.
 *    - Fixed token thresholds (e.g. `200k`) are automatically capped at
 *      `min(configuredTokens, 0.8 * contextWindow)` so smaller-window models
 *      still compact safely without relying on external `reserveTokens` overrides.
 *    - Triggers mid-turn at `turn_end` boundaries via `CompactionEntryDraft`
 *      (without aborting multi-step tool loops) with `agent_settled` fallback,
 *      while intercepting `session_before_compact` so `/autocompact off` and
 *      high thresholds take effect immediately.
 *    - Every compaction aims well below the trigger: the recent tail it keeps is
 *      sized to the room the trigger leaves after the system prompt, the tools and
 *      the summary, and halved while the projected context misses the target. When
 *      only the last step's tool results would keep the context high, a mid-turn
 *      compaction waits one step for a cut after them. After a compaction the next
 *      one waits for the context to grow, unless it would free as much.
 *    - Zero LLM tool schema / system-prompt overhead.
 *
 * 3. Unified lightweight model (`/fast-model`) for context compaction and branch
 *    summarization, while preserving Pi's native summarization format, split-turn
 *    handling, and cumulative `<read-files>` / `<modified-files>` tracking (all
 *    modified files, the most recent read ones; the previous summary's lists are
 *    removed before it is updated, so they are never copied twice).
 *
 * Configuration in `~/.pi/agent/settings.json` or `.pi/settings.json`:
 * ```json
 * {
 *   "fastModel": "anthropic/claude-haiku-4-5",
 *   "autoCompact": "80%"
 * }
 * ```
 *
 * Interactive commands:
 * - `/autocompact`                      Open context compaction settings
 * - `/autocompact <80% | 75 | 160k>`    Set global auto-compact threshold
 * - `/autocompact -p <80%>`             Set project-level threshold (`.pi/settings.json`)
 * - `/autocompact off`                  Disable automatic threshold compaction
 * - `/autocompact auto`                 Reset to Pi's native reserve-token behavior
 * - `/autocompact status`               Show effective threshold & remaining budget
 * - `/autocompact now`                  Trigger compaction immediately
 * - `/fast-model`                       Configure lightweight model for compaction & scout
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, Model, ProviderHeaders } from "@earendil-works/pi-ai";
import {
	buildSessionProjection,
	compact,
	type CompactionEntryDraft,
	DEFAULT_COMPACTION_SETTINGS,
	estimateTokens,
	type ExtensionAPI,
	type ExtensionContext,
	generateBranchSummary,
	getAgentDir,
	getLatestCompactionEntry,
	type ProjectedSessionEntry,
	type SessionEntry,
	sessionEntryToContextMessages,
	withFileMutationQueue,
} from "@earendil-works/pi-coding-agent";

import { choose } from "./compaction/menu.ts";
import { installNativeCompaction } from "./compaction/native.ts";
import { compactionLabel, hasCheckpoint, replayOutcome, reused, textResult } from "./compaction/notice.ts";

const VALID_THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

const SEMANTIC_STATE_COMPACTION_GUIDELINES = `Follow these state-preservation rules within the required sections above:
1. Separate Verified Facts from Hypotheses: Never state unverified guesses or suspected causes as facts; tag unverified ideas explicitly as "[Hypothesis]" in In Progress or Critical Context.
2. Track Verification Status: For completed or ongoing file changes in Progress, note exact paths/symbols AND verification status (e.g. tested & passing, typechecked only, untested, or uncommitted).
3. Record Failed Paths & Ruled-Out Ideas: In Key Decisions or Blocked, briefly note approaches or commands that were tried and failed (and why) so the next turn does not repeat dead ends.
4. Concrete Next Steps & Done Criteria: List remaining subgoals in execution order, specify the immediate next command or edit, and state the condition for completion.
5. Pointers Over Hallucination: Tool outputs above may be truncated. Never invent missing logs, metrics, or code—record exact known values/locations in Critical Context and note how to retrieve omitted details (e.g. \`session_recall\` search/read or a narrow file/command check).
6. Stay Compact: Keep the whole summary within about 3,000 tokens. When updating a previous summary, condense older completed work and settled details into one-line entries instead of carrying them over verbatim; never drop exact paths, identifiers, open problems, or next steps. Do not write <read-files> or <modified-files> lists: they are appended automatically.`;

function mergeCompactionInstructions(customInstructions?: string): string {
	const trimmed = customInstructions?.trim();
	if (!trimmed) {
		return SEMANTIC_STATE_COMPACTION_GUIDELINES;
	}
	return `User priority instructions: ${trimmed}\n\n${SEMANTIC_STATE_COMPACTION_GUIDELINES}`;
}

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

interface RawSettingsFile {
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

const MIN_PERCENT_THRESHOLD = 15;
const MAX_PERCENT_THRESHOLD = 97;
const MIN_TOKEN_THRESHOLD = 8_000;
/** Fixed token thresholds (e.g. "200k") are capped at 80% of the model's context window */
const MAX_FIXED_TOKEN_WINDOW_RATIO = 0.8;
/** Minimum output/prompt headroom reserved so the summarization call itself does not overflow */
const MIN_SUMMARY_HEADROOM_TOKENS = 8_192;
/** Floor of the growth steps below */
const MIN_RECOMPACT_GROWTH_TOKENS = 4_000;
/**
 * Growth step, as a share of the trigger. After an auto-compaction the next one waits until
 * the context has grown by one step past what the compaction left, unless it would itself
 * free a step: a compaction that cannot get the context down is not repeated at every tool
 * call. After a mid-turn compaction fails, the context must grow by one step before the next
 * try, doubling with each further failure in a row: a failing summary model is not handed
 * the whole history again at every tool call.
 */
const RECOMPACT_GROWTH_RATIO = 0.1;
/**
 * The recent messages a compaction keeps verbatim take at most this share of the room the
 * trigger leaves after the system prompt, the tools and the summary (and never more than
 * pi's `keepRecentTokens`): on a small window or under a large system prompt the kept tail
 * shrinks with the room instead of leaving the context above the trigger.
 */
const KEEP_RECENT_ROOM_SHARE = 0.25;
/** A compaction aims to leave the context below this share of the trigger */
const POST_COMPACT_TARGET_RATIO = 0.6;
/** Times the kept tail is halved, at most, while the projected context misses that target */
const MAX_KEEP_HALVINGS = 4;
/** Size assumed for a summary before it is written (or the previous one's, when larger) */
const SUMMARY_ESTIMATE_TOKENS = 2_000;
/** A summary lists every modified file but only the most recently read of the files only read */
const MAX_LISTED_READ_FILES = 40;

type ParsedAutoCompactRule =
	| { mode: "off"; customInstructions?: string }
	| { mode: "native"; customInstructions?: string }
	| { mode: "percent"; percent: number; customInstructions?: string }
	| { mode: "tokens"; tokens: number; customInstructions?: string };

interface ResolvedAutoCompactConfig {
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

function formatCompactTokens(count: number): string {
	if (count < 1_000) return `${Math.round(count)}`;
	if (count < 10_000) return `${(count / 1_000).toFixed(1)}k`;
	if (count < 1_000_000) return `${Math.round(count / 1_000)}k`;
	return `${(count / 1_000_000).toFixed(1)}M`;
}

function parseAutoCompactSpec(raw: unknown): ParsedAutoCompactRule | undefined {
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
	const modelKey = model ? `${model.provider}/${model.id}` : undefined;
	const candidates = [
		modelKey ? projectSettings?.compaction?.modelOverrides?.[modelKey]?.reserveTokens : undefined,
		projectSettings?.compaction?.reserveTokens,
		modelKey ? globalSettings?.compaction?.modelOverrides?.[modelKey]?.reserveTokens : undefined,
		globalSettings?.compaction?.reserveTokens,
	];
	for (const val of candidates) {
		if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
			return Math.round(val);
		}
	}
	return DEFAULT_COMPACTION_SETTINGS.reserveTokens;
}

function resolveAutoCompactConfig(
	pi: ExtensionAPI,
	cwd: string,
	contextWindow: number,
	model?: { provider: string; id: string },
): ResolvedAutoCompactConfig {
	const safeWindow = contextWindow > 0 ? contextWindow : 200_000;
	const maxSafeTrigger = Math.max(MIN_TOKEN_THRESHOLD, safeWindow - MIN_SUMMARY_HEADROOM_TOKENS);

	const projectSettings = readJsonSettings(path.join(cwd, ".pi", "settings.json"));
	const globalSettings = readJsonSettings(path.join(getAgentDir(), "settings.json"));
	const nativeReserve = getNativeReserveTokens(projectSettings, globalSettings, model);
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

function parseModelCandidates(value: unknown): string[] {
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

function parseThinkingLevel(value: unknown): ThinkingLevel | undefined {
	if (typeof value !== "string") return undefined;
	const normalized = value.trim().toLowerCase() as ThinkingLevel;
	return VALID_THINKING_LEVELS.includes(normalized) ? normalized : undefined;
}

function readJsonSettings(filePath: string): RawSettingsFile | undefined {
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

async function updateJsonSettings(
	filePath: string,
	updater: (data: RawSettingsFile) => void,
): Promise<void> {
	await withFileMutationQueue(filePath, async () => {
		const data = fs.existsSync(filePath) ? readJsonSettings(filePath) : {};
		if (!data) throw new Error(`无法解析设置文件，已保留原文件 ${filePath}`);
		updater(data);
		await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
		await fs.promises.writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf-8");
	});
}

function resolveConfig(pi: ExtensionAPI, cwd: string, fastOnly = false): CompactionModelConfig {
	const flagModel = (fastOnly ? undefined : pi.getFlag("compact-model")) ?? pi.getFlag("fast-model");
	const flagCandidates = parseModelCandidates(flagModel);

	const envCandidates = parseModelCandidates(
		(fastOnly ? undefined : process.env.PI_COMPACTION_MODEL) ?? process.env.PI_FAST_MODEL,
	);
	const envThinking = parseThinkingLevel(
		(fastOnly ? undefined : process.env.PI_COMPACTION_THINKING) ?? process.env.PI_FAST_THINKING,
	);

	const projectSettingsPath = path.join(cwd, ".pi", "settings.json");
	const globalSettingsPath = path.join(getAgentDir(), "settings.json");

	const projectSettings = readJsonSettings(projectSettingsPath);
	const globalSettings = readJsonSettings(globalSettingsPath);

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
function findCandidateModel(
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
function compactionHeaders(headers?: ProviderHeaders): Record<string, string> | undefined {
	return headers as Record<string, string> | undefined;
}

/**
 * Resolve the actual model + auth to use for summarization.
 * Falls back to the active session model so semantic compaction guidelines still apply
 * even when no separate `fastModel` is configured.
 */
async function resolveCompactionTarget(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	config = resolveConfig(pi, ctx.cwd),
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

/**
 * Carry over `readFiles` and `modifiedFiles` from an earlier hook-generated compaction entry.
 * Pi's built-in `prepareCompaction()` skips entries with `fromHook: true`, so we merge them here
 * to keep cumulative file tracking intact across multiple compactions. They go first: they are
 * older than anything read since, and `limitReadFiles` keeps the most recent reads.
 */
function preservePreviousHookFileOps(branchEntries: SessionEntry[], fileOps: FileOps): void {
	const prevCompaction = getLatestCompactionEntry(branchEntries);
	if (!prevCompaction?.fromHook || !prevCompaction.details) return;
	const details = prevCompaction.details as {
		readFiles?: unknown;
		modifiedFiles?: unknown;
	};
	if (Array.isArray(details.readFiles)) {
		const read = [...details.readFiles.filter((file): file is string => typeof file === "string"), ...fileOps.read];
		fileOps.read.clear();
		for (const file of read) fileOps.read.add(file);
	}
	if (Array.isArray(details.modifiedFiles)) {
		for (const file of details.modifiedFiles) {
			if (typeof file === "string") fileOps.edited.add(file);
		}
	}
}

type FileOps = { read: Set<string>; written: Set<string>; edited: Set<string> };

/** Drop all but the `MAX_LISTED_READ_FILES` most recent files that were only read (in insertion order) */
function limitReadFiles(fileOps: FileOps): void {
	const modified = new Set([...fileOps.written, ...fileOps.edited]);
	const readOnly = [...fileOps.read].filter((file) => !modified.has(file));
	for (const file of readOnly.slice(0, Math.max(0, readOnly.length - MAX_LISTED_READ_FILES))) {
		fileOps.read.delete(file);
	}
}

const FILE_LIST_BLOCK = /\s*<(read-files|modified-files)>[\s\S]*?<\/\1>/g;

/**
 * A summary without the `<read-files>` / `<modified-files>` blocks pi appends to it. Pi appends
 * them again, from the compaction's file operations, to every summary it writes: left in the
 * previous summary they are copied into the update by the summary model, or reused verbatim
 * when a split turn leaves no history to summarize, and pile up with every compaction.
 */
function stripFileLists(summary: string): string {
	return summary.replace(FILE_LIST_BLOCK, "").trimEnd();
}

/** Pi's preparation, cleaned in place the same way as the extension's own (`planBoundaryCompaction`) */
function sanitizePreparation(preparation: CompactionPreparation, branchEntries: SessionEntry[]): void {
	if (preparation.previousSummary) {
		preparation.previousSummary = stripFileLists(preparation.previousSummary);
	}
	preservePreviousHookFileOps(branchEntries, preparation.fileOps);
	limitReadFiles(preparation.fileOps);
}

function isFastModel(model: Model<Api>): boolean {
	const id = model.id.toLowerCase();
	return (
		id.includes("haiku") ||
		id.includes("flash") ||
		id.includes("mini") ||
		id.includes("nano") ||
		id.includes("lite") ||
		id.includes("fast")
	);
}

type CompactionPreparation = Parameters<typeof compact>[0];
type ProjectedMessage = ProjectedSessionEntry["messages"][number];

/** Pi counts an image as 4800 characters */
const IMAGE_TOKENS = 1_200;

function isWideChar(code: number): boolean {
	return (
		(code >= 0x3000 && code <= 0x30ff) || // CJK punctuation, kana
		(code >= 0x3400 && code <= 0x4dbf) || // CJK extension A
		(code >= 0x4e00 && code <= 0x9fff) || // CJK unified ideographs
		(code >= 0xac00 && code <= 0xd7af) || // Hangul syllables
		(code >= 0xf900 && code <= 0xfaff) || // CJK compatibility ideographs
		(code >= 0xff00 && code <= 0xffef) // full-width forms
	);
}

/**
 * Pi's chars/4 estimate, except that a CJK character counts as a token of its own: tokenizers
 * spend about one token per Chinese character, so chars/4 would count Chinese at a quarter.
 */
function estimateTextTokens(text: string): number {
	let wide = 0;
	for (let i = 0; i < text.length; i++) {
		if (isWideChar(text.charCodeAt(i))) wide++;
	}
	return Math.ceil((text.length - wide) / 4 + wide);
}

function estimateContentTokens(content: unknown): number {
	if (typeof content === "string") return estimateTextTokens(content);
	if (!Array.isArray(content)) return 0;
	let tokens = 0;
	for (const block of content as Array<{ type?: string; text?: unknown }>) {
		if (block?.type === "text" && typeof block.text === "string") tokens += estimateTextTokens(block.text);
		else if (block?.type === "image") tokens += IMAGE_TOKENS;
	}
	return tokens;
}

/** Pi's `estimateTokens` for each kind of message, with `estimateTextTokens` for the text */
function estimateMessageTokens(message: ProjectedMessage): number {
	const m = message as {
		role: string;
		content?: unknown;
		summary?: string;
		command?: string;
		output?: string;
		excludeFromContext?: boolean;
	};
	switch (m.role) {
		case "user":
		case "custom":
		case "toolResult":
			return estimateContentTokens(m.content);
		case "assistant": {
			let tokens = 0;
			for (const block of Array.isArray(m.content) ? m.content : []) {
				const b = block as { type?: string; text?: string; thinking?: string; name?: string; arguments?: unknown };
				if (b.type === "text") tokens += estimateTextTokens(b.text ?? "");
				else if (b.type === "thinking") tokens += estimateTextTokens(b.thinking ?? "");
				else if (b.type === "toolCall") tokens += estimateTextTokens(`${b.name ?? ""}${JSON.stringify(b.arguments)}`);
			}
			return tokens;
		}
		case "bashExecution":
			return m.excludeFromContext ? 0 : estimateTextTokens(`${m.command ?? ""}${m.output ?? ""}`);
		case "branchSummary":
		case "compactionSummary":
			return estimateTextTokens(m.summary ?? "");
		default:
			return estimateTokens(message);
	}
}

/** Conversation tokens of a projected entry; system messages belong to the prompt, which no cut removes */
function estimateEntryTokens(entry: ProjectedSessionEntry): number {
	let tokens = 0;
	for (const message of entry.messages) {
		if (message.role !== "system") tokens += estimateMessageTokens(message);
	}
	return tokens;
}

function resolveKeepRecentTokens(
	pi: ExtensionAPI,
	cwd: string,
	model?: { provider: string; id: string },
): number {
	const modelKey = model ? `${model.provider}/${model.id}` : undefined;
	const runtimeSettings = typeof pi.getSettings === "function" ? pi.getSettings() : undefined;
	const projectSettings = readJsonSettings(path.join(cwd, ".pi", "settings.json"));
	const globalSettings = readJsonSettings(path.join(getAgentDir(), "settings.json"));
	const candidates = [
		modelKey ? runtimeSettings?.compaction?.modelOverrides?.[modelKey]?.keepRecentTokens : undefined,
		runtimeSettings?.compaction?.keepRecentTokens,
		modelKey ? projectSettings?.compaction?.modelOverrides?.[modelKey]?.keepRecentTokens : undefined,
		projectSettings?.compaction?.keepRecentTokens,
		modelKey ? globalSettings?.compaction?.modelOverrides?.[modelKey]?.keepRecentTokens : undefined,
		globalSettings?.compaction?.keepRecentTokens,
	];
	for (const val of candidates) {
		if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
			return Math.round(val);
		}
	}
	return DEFAULT_COMPACTION_SETTINGS.keepRecentTokens;
}

function isCutPointMessage(message: ProjectedMessage): boolean {
	switch (message.role) {
		case "user":
		case "assistant":
		case "bashExecution":
		case "custom":
		case "branchSummary":
		case "compactionSummary":
			return true;
		default:
			return false;
	}
}

function isTurnStartMessage(message: ProjectedMessage): boolean {
	switch (message.role) {
		case "user":
		case "bashExecution":
		case "custom":
		case "branchSummary":
		case "compactionSummary":
			return true;
		default:
			return false;
	}
}

function isProjectedTurnStart(entry: ProjectedSessionEntry): boolean {
	if (entry.sourceEntry.type === "compaction") return false;
	return entry.messages.some(isTurnStartMessage);
}

function findProjectedTurnStartIndex(
	entries: ProjectedSessionEntry[],
	entryIndex: number,
	startIndex: number,
): number {
	for (let i = entryIndex; i >= startIndex; i--) {
		if (isProjectedTurnStart(entries[i])) {
			return i;
		}
	}
	return -1;
}

function isCutPointEntry(entry: ProjectedSessionEntry): boolean {
	return entry.sourceEntry.type !== "compaction" && entry.messages.some(isCutPointMessage);
}

/** Pi 1.7.0's `findProjectedCutPoint`, on the entries' token estimates (`entryTokens`) */
function findProjectedCutPoint(
	entries: ProjectedSessionEntry[],
	entryTokens: number[],
	startIndex: number,
	endIndex: number,
	keepRecentTokens: number,
): { firstKeptEntryIndex: number; turnStartIndex: number; isSplitTurn: boolean } {
	const cutPoints: number[] = [];
	for (let i = startIndex; i < endIndex; i++) {
		if (isCutPointEntry(entries[i])) {
			cutPoints.push(i);
		}
	}
	if (cutPoints.length === 0) {
		return { firstKeptEntryIndex: startIndex, turnStartIndex: -1, isSplitTurn: false };
	}

	let accumulatedTokens = 0;
	let exceededBudget = false;
	let cutIndex = cutPoints[0];
	for (let i = endIndex - 1; i >= startIndex; i--) {
		const messageTokens = entryTokens[i];
		if (messageTokens === 0) continue;
		accumulatedTokens += messageTokens;
		if (accumulatedTokens >= keepRecentTokens) {
			exceededBudget = true;
			cutIndex = cutPoints.find((candidate) => candidate >= i) ?? cutPoints[cutPoints.length - 1];
			break;
		}
	}

	// Keep recovery-omission suffix logic aligned with Pi 1.7.0 compaction.js
	const suffix = entries.slice(cutIndex + 1, endIndex);
	const isIntrinsicallyVisible = (entry: ProjectedSessionEntry) =>
		entry.sourceEntry.type !== "context_edit" && sessionEntryToContextMessages(entry.sourceEntry).length > 0;
	const isOmitted = (entry: ProjectedSessionEntry) =>
		isIntrinsicallyVisible(entry) && entry.messages.length === 0;
	const omittedSuffixIds = new Set(suffix.filter(isOmitted).map((entry) => entry.sourceEntry.id));
	const hasExternalReplacement = suffix.some((entry) => {
		if (entry.sourceEntry.type !== "context_edit") return false;
		const ce = entry.sourceEntry as { replacement?: unknown; targetId?: string };
		return ce.replacement !== null && typeof ce.targetId === "string" && !omittedSuffixIds.has(ce.targetId);
	});
	const isRecoveryOmissionSuffix =
		exceededBudget &&
		!hasExternalReplacement &&
		suffix.some(
			(entry) =>
				entry.sourceEntry.type === "message" &&
				(entry.sourceEntry as { message?: { role?: string } }).message?.role === "assistant" &&
				isOmitted(entry),
		) &&
		suffix.every(
			(entry) =>
				entry.sourceEntry.type !== "compaction" && (!isIntrinsicallyVisible(entry) || isOmitted(entry)),
		);
	if (isRecoveryOmissionSuffix) {
		cutIndex++;
	}

	while (cutIndex > startIndex) {
		const previous = entries[cutIndex - 1];
		if (previous.sourceEntry.type === "compaction" || previous.messages.length > 0) {
			break;
		}
		cutIndex--;
	}

	const startsTurn = isProjectedTurnStart(entries[cutIndex]);
	const turnStartIndex = startsTurn ? -1 : findProjectedTurnStartIndex(entries, cutIndex, startIndex);
	return {
		firstKeptEntryIndex: cutIndex,
		turnStartIndex,
		isSplitTurn: !startsTurn && turnStartIndex !== -1,
	};
}

function addFileOpFromCall(toolName: string | undefined, args: Record<string, unknown> | undefined, fileOps: FileOps): void {
	const filePath = typeof args?.path === "string" ? args.path : undefined;
	if (!filePath) return;
	switch (toolName) {
		case "read":
			// Moved to the end: the order is recency, for `limitReadFiles`
			fileOps.read.delete(filePath);
			fileOps.read.add(filePath);
			break;
		case "write":
			fileOps.written.add(filePath);
			break;
		case "edit":
			fileOps.edited.add(filePath);
			break;
	}
}

function extractFileOpsFromMessages(
	messages: ProjectedMessage[],
	prevCompactionEntry?: SessionEntry,
	fileOps: FileOps = { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() },
): FileOps {
	if (prevCompactionEntry?.type === "compaction" && prevCompactionEntry.details) {
		const details = prevCompactionEntry.details as {
			readFiles?: unknown;
			modifiedFiles?: unknown;
		};
		if (Array.isArray(details.readFiles)) {
			for (const file of details.readFiles) {
				if (typeof file === "string") fileOps.read.add(file);
			}
		}
		if (Array.isArray(details.modifiedFiles)) {
			for (const file of details.modifiedFiles) {
				if (typeof file === "string") fileOps.edited.add(file);
			}
		}
	}

	for (const msg of messages) {
		if (msg.role === "toolResult") {
			const nestedCalls = (
				msg as { nestedCalls?: { calls?: Array<{ name?: string; arguments?: Record<string, unknown> }> } }
			).nestedCalls?.calls;
			if (Array.isArray(nestedCalls)) {
				for (const call of nestedCalls) {
					addFileOpFromCall(call.name, call.arguments, fileOps);
				}
			}
			continue;
		}
		if (msg.role === "assistant" && "content" in msg && Array.isArray(msg.content)) {
			for (const block of msg.content) {
				if (typeof block !== "object" || block === null) continue;
				const b = block as { type?: string; name?: string; arguments?: Record<string, unknown> };
				if (b.type === "toolCall") {
					addFileOpFromCall(b.name, b.arguments, fileOps);
				}
			}
		}
	}

	return fileOps;
}

interface CompactionPlan {
	preparation: CompactionPreparation;
	/** What a compaction leaves alone: system prompt, tool definitions and the estimates' error */
	fixedTokens: number;
	/** The messages kept verbatim after the cut */
	keptTokens: number;
	/**
	 * The tool results after the cut when no later cut exists: the last step's results, which
	 * only the next assistant message lets a compaction summarize
	 */
	stuckTokens: number;
	/** The context after this compaction, counted like the current context, with the summary at its estimate */
	projectedTokens: number;
}

/**
 * Prepare a compaction the way pi 1.7.0's `prepareCompaction` does, with a kept tail sized to the
 * trigger. The tail is pi's `keepRecentTokens`, at most `KEEP_RECENT_ROOM_SHARE` of the room left
 * under the trigger by what the compaction cannot remove (`fixedTokens`, everything in
 * `currentTokens` that is not a conversation message) and the summary. While the projected
 * context stays at or above `POST_COMPACT_TARGET_RATIO` of the trigger, or there is nothing to
 * cut because the conversation is shorter than the tail, the tail is halved and the cut made again.
 */
function planBoundaryCompaction(
	branchEntries: SessionEntry[],
	options: {
		currentTokens: number;
		triggerTokens: number;
		keepRecentTokens: number;
		reserveTokens: number;
		tokensBefore?: number;
	},
): CompactionPlan | undefined {
	if (branchEntries.length === 0 || branchEntries[branchEntries.length - 1].type === "compaction") {
		return undefined;
	}

	const leafId = branchEntries[branchEntries.length - 1].id;
	const projection = buildSessionProjection(branchEntries, leafId);
	const projectedEntries = projection.entries;
	const prevCompactionIndex = projectedEntries.findIndex(
		(entry) => entry.sourceEntry.type === "compaction" && entry.messages.length > 0,
	);
	let previousSummary: string | undefined;
	let boundaryStart = 0;
	let prevCompactionEntry: SessionEntry | undefined;
	if (prevCompactionIndex >= 0) {
		prevCompactionEntry = projectedEntries[prevCompactionIndex].sourceEntry;
		if (prevCompactionEntry.type === "compaction") {
			previousSummary = stripFileLists(prevCompactionEntry.summary);
		}
		boundaryStart = prevCompactionIndex + 1;
	}

	const entryTokens = projectedEntries.map(estimateEntryTokens);
	const messageTokens = entryTokens.reduce((sum, tokens) => sum + tokens, 0);
	const fixedTokens = Math.max(0, options.currentTokens - messageTokens);
	const summaryTokens = Math.max(SUMMARY_ESTIMATE_TOKENS, previousSummary ? estimateTextTokens(previousSummary) : 0);
	const room = Math.max(0, options.triggerTokens - fixedTokens - summaryTokens);
	const targetTokens = options.triggerTokens * POST_COMPACT_TARGET_RATIO;

	const extractMessages = (entries: ProjectedSessionEntry[]): ProjectedMessage[] =>
		entries.flatMap((entry) =>
			entry.sourceEntry.type === "compaction"
				? []
				: entry.messages.filter((message) => message.role !== "system"),
		);

	const prepareWith = (keepRecentTokens: number): CompactionPlan | undefined => {
		const cutPoint = findProjectedCutPoint(
			projectedEntries,
			entryTokens,
			boundaryStart,
			projectedEntries.length,
			keepRecentTokens,
		);
		const firstKeptEntry = projectedEntries[cutPoint.firstKeptEntryIndex]?.sourceEntry;
		if (!firstKeptEntry?.id) return undefined;

		const historyEnd = cutPoint.isSplitTurn ? cutPoint.turnStartIndex : cutPoint.firstKeptEntryIndex;
		const messagesToSummarize = extractMessages(projectedEntries.slice(boundaryStart, historyEnd));
		const turnPrefixMessages = cutPoint.isSplitTurn
			? extractMessages(projectedEntries.slice(cutPoint.turnStartIndex, cutPoint.firstKeptEntryIndex))
			: [];

		if (messagesToSummarize.length === 0 && turnPrefixMessages.length === 0) {
			return undefined;
		}

		const fileOps = extractFileOpsFromMessages(messagesToSummarize, prevCompactionEntry);
		if (cutPoint.isSplitTurn) {
			extractFileOpsFromMessages(turnPrefixMessages, undefined, fileOps);
		}
		limitReadFiles(fileOps);

		const keptFrom = cutPoint.firstKeptEntryIndex;
		let keptTokens = 0;
		for (let i = keptFrom; i < projectedEntries.length; i++) keptTokens += entryTokens[i];
		const isLastCut = !projectedEntries.slice(keptFrom + 1).some(isCutPointEntry);

		return {
			preparation: {
				firstKeptEntryId: firstKeptEntry.id,
				messagesToSummarize,
				turnPrefixMessages,
				isSplitTurn: cutPoint.isSplitTurn,
				tokensBefore: options.tokensBefore ?? options.currentTokens,
				previousSummary,
				fileOps,
				settings: {
					enabled: true,
					reserveTokens: options.reserveTokens,
					keepRecentTokens,
				},
			},
			fixedTokens,
			keptTokens,
			stuckTokens: isLastCut ? keptTokens - entryTokens[keptFrom] : 0,
			projectedTokens: fixedTokens + summaryTokens + keptTokens,
		};
	};

	let keepRecentTokens = Math.min(options.keepRecentTokens, Math.round(room * KEEP_RECENT_ROOM_SHARE));
	let plan: CompactionPlan | undefined;
	for (let halvings = 0; ; halvings++) {
		const candidate = prepareWith(keepRecentTokens);
		if (candidate) plan = candidate;
		if ((candidate && candidate.projectedTokens < targetTokens) || halvings >= MAX_KEEP_HALVINGS || keepRecentTokens === 0) {
			return plan;
		}
		keepRecentTokens = Math.floor(keepRecentTokens / 2);
	}
}

/** The context a compaction leaves, once its summary is written; counted like the current context */
function tokensAfterCompaction(plan: CompactionPlan, summary: string): number {
	return plan.fixedTokens + estimateTextTokens(summary) + plan.keptTokens;
}

function recompactGrowthTokens(triggerTokens: number): number {
	return Math.max(MIN_RECOMPACT_GROWTH_TOKENS, Math.round(triggerTokens * RECOMPACT_GROWTH_RATIO));
}

function collectPreviousHookBranchFiles(entries: SessionEntry[]): {
	readFiles: Set<string>;
	modifiedFiles: Set<string>;
} {
	const readFiles = new Set<string>();
	const modifiedFiles = new Set<string>();
	for (const entry of entries) {
		if (entry.type !== "branch_summary" || !entry.fromHook || !entry.details) continue;
		const details = entry.details as { readFiles?: unknown; modifiedFiles?: unknown };
		if (Array.isArray(details.readFiles)) {
			for (const file of details.readFiles) {
				if (typeof file === "string") readFiles.add(file);
			}
		}
		if (Array.isArray(details.modifiedFiles)) {
			for (const file of details.modifiedFiles) {
				if (typeof file === "string") modifiedFiles.add(file);
			}
		}
	}
	return { readFiles, modifiedFiles };
}

type NativeMode = "auto" | "prefer" | "off";
const modeLabels = { auto: "自动", prefer: "优先使用原生压缩", off: "仅使用文本摘要" };
const sources = { flag: "启动参数", env: "环境变量", project: "项目", global: "全局", default: "默认" };
const modelKey = (m: { provider: string; id: string }) => `${m.provider}/${m.id}`;

function nativePolicy(cwd: string, key: string) {
	const local = readJsonSettings(path.join(cwd, ".pi", "settings.json"));
	const global = readJsonSettings(path.join(getAgentDir(), "settings.json"));
	const projectMode = local?.nativeCompactionOverrides?.[key];
	const selected = projectMode ?? global?.nativeCompactionOverrides?.[key];
	const mode: NativeMode = selected === "prefer" || selected === "off" ? selected : "auto";
	// A separate compaction request must not bypass Pi's image filter.
	const blocked = (local?.images?.blockImages ?? global?.images?.blockImages) ? "已禁用图片，仅使用文本摘要"
		: (local?.nativeCompaction ?? global?.nativeCompaction ?? true) !== true ? "原生压缩已关闭" : undefined;
	return { mode, blocked, source: projectMode ? "项目" : mode === "auto" ? "默认" : "全局" };
}

function thresholdLabel(ac: ResolvedAutoCompactConfig) {
	if (!ac.enabled) return "已关闭";
	const trigger = formatCompactTokens(ac.triggerTokens);
	if (ac.mode === "native") return `跟随 Pi 默认设置 · ${trigger}`;
	if (ac.mode === "tokens") return ac.clampedToWindow ? `${ac.label} · 实际 ${trigger}` : ac.label;
	return `${ac.label} · ${trigger}`;
}

function chooseModel(ctx: ExtensionContext, title: string, fallback: string, current?: string) {
	const models = [...ctx.modelRegistry.getAvailable()].sort((a, b) =>
		Number(isFastModel(b)) - Number(isFastModel(a)) || modelKey(a).localeCompare(modelKey(b)));
	return choose(ctx, title, [
		{ value: "default", label: fallback },
		...models.map(m => ({ value: modelKey(m), label: modelKey(m) })),
	], { current: current ?? "default", search: true });
}

export default function compactionModelExtension(pi: ExtensionAPI): void {
	const enhance = installNativeCompaction(pi, (cwd, model) => {
		const policy = nativePolicy(cwd, modelKey(model));
		return policy.blocked ? "off" : policy.mode;
	});
	pi.registerFlag("fast-model", {
		description: "Lightweight model for compaction, scout exploration, and branch summaries (e.g. anthropic/claude-haiku-4-5)",
		type: "string",
	});
	pi.registerFlag("compact-model", {
		description: "Alias for --fast-model",
		type: "string",
	});
	pi.registerFlag("autocompact", {
		description: "Auto-compaction context threshold, e.g. 80%, 160k, auto, or off",
		type: "string",
	});

	let autoCompactingInFlight = false;
	let isThresholdTriggeredCompact = false;
	let lastAutoCompactLeafId: string | null = null;
	let lastAutoCompactPostTokens: number | undefined;
	/** Mid-turn compactions that failed in a row, and the context size at the last one */
	let midTurnFailures = 0;
	let midTurnFailedAtTokens: number | undefined;

	pi.on("session_start", () => {
		autoCompactingInFlight = false;
		isThresholdTriggeredCompact = false;
		lastAutoCompactLeafId = null;
		lastAutoCompactPostTokens = undefined;
		midTurnFailures = 0;
		midTurnFailedAtTokens = undefined;
	});

	pi.on("session_compact", (event, ctx) => {
		lastAutoCompactLeafId = ctx.sessionManager.getLeafId();
		midTurnFailures = 0;
		midTurnFailedAtTokens = undefined;
		if (ctx.hasUI) {
			const kind = compactionLabel(event.compactionEntry.details);
			ctx.ui.notify(`上下文已压缩 · ${kind}`, "info");
		}
		if (!event.fromExtension) {
			// Pi summarized with its own preparation: the size it left is not known here
			lastAutoCompactPostTokens = undefined;
		}
	});

	/**
	 * Whether the last compaction left the context less than a growth step ago while this one
	 * would not free a step either; all three counted like the current context, system prompt
	 * and tools included.
	 */
	const recompactsTooSoon = (currentTokens: number, plan: CompactionPlan, triggerTokens: number): boolean => {
		if (lastAutoCompactPostTokens === undefined) return false;
		const step = recompactGrowthTokens(triggerTokens);
		return currentTokens - lastAutoCompactPostTokens < step && currentTokens - plan.projectedTokens < step;
	};

	// Trigger adaptive auto-compaction mid-turn at `turn_end` boundaries using
	// Pi 1.7.0's `CompactionEntryDraft` (without calling `ctx.compact()`, which
	// aborts the active tool loop). Completely self-contained: does not rely on
	// external `settings.json` `compaction.modelOverrides`.
	pi.on("turn_end", async (event, ctx) => {
		if (event.outcome !== "completed" || ctx.signal?.aborted || autoCompactingInFlight) {
			return;
		}
		if (event.entries.some((entry) => entry.type === "compaction")) {
			return;
		}
		if (ctx.sessionManager.getLeafEntry()?.type === "compaction") {
			return;
		}

		const usage = ctx.getContextUsage();
		const currentTokens = usage?.tokens ?? null;
		const contextWindow = usage?.contextWindow ?? ctx.model?.contextWindow ?? 0;
		if (currentTokens === null || contextWindow <= 0) {
			return;
		}

		const ac = resolveAutoCompactConfig(pi, ctx.cwd, contextWindow, ctx.model);
		if (!ac.enabled || ac.mode === "native") {
			return;
		}
		if (currentTokens < ac.triggerTokens) {
			return;
		}

		const leafId = ctx.sessionManager.getLeafId();
		if (leafId && leafId === lastAutoCompactLeafId) {
			return;
		}
		if (midTurnFailedAtTokens !== undefined) {
			const backoff = recompactGrowthTokens(ac.triggerTokens) * 2 ** (midTurnFailures - 1);
			if (currentTokens - midTurnFailedAtTokens < backoff) {
				return;
			}
		}

		const branch = ctx.sessionManager.getBranch();
		const plan = planBoundaryCompaction(branch, {
			currentTokens,
			triggerTokens: ac.triggerTokens,
			keepRecentTokens: resolveKeepRecentTokens(pi, ctx.cwd, ctx.model),
			reserveTokens: ac.reserveTokens,
		});
		if (!plan) {
			lastAutoCompactPostTokens = currentTokens;
			return;
		}
		if (recompactsTooSoon(currentTokens, plan, ac.triggerTokens)) {
			return;
		}
		// No cut can fall inside the last step's tool results: the next assistant message is the
		// first one after them. When they are what would keep the context near the trigger, wait
		// for that message (the next turn_end), unless the context is already at pi's own limit.
		const targetTokens = ac.triggerTokens * POST_COMPACT_TARGET_RATIO;
		if (
			plan.projectedTokens >= targetTokens &&
			plan.projectedTokens - plan.stuckTokens < targetTokens &&
			currentTokens < ac.hardLimitTokens
		) {
			return;
		}

		const target = await resolveCompactionTarget(pi, ctx);
		if (!target) {
			return;
		}

		const instructions = mergeCompactionInstructions(ac.customInstructions);
		const isTui = ctx.hasUI && ctx.mode === "tui";
		if (isTui) {
			const pctStr = ((currentTokens / contextWindow) * 100).toFixed(1);
			ctx.ui.notify(
				`📦 上下文已达 ${pctStr}% (${formatCompactTokens(currentTokens)}/${formatCompactTokens(contextWindow)}，阈值 ${ac.label})，正在轮内自动压缩...`,
				"info",
			);
		}

		autoCompactingInFlight = true;
		lastAutoCompactLeafId = leafId;
		try {
			let result: Awaited<ReturnType<typeof compact>>;
			try {
				result = await compact(
					plan.preparation,
					target.model,
					target.apiKey,
					target.headers,
					instructions,
					ctx.signal,
					target.thinkingLevel,
					undefined,
					target.env,
				);
			} catch (err) {
				if (ctx.signal?.aborted) {
					return;
				}
				if (!target.usesCustomTarget || !ctx.model) {
					throw err;
				}
				const fallbackAuth = await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model);
				if (!fallbackAuth.ok) {
					throw err;
				}
				const fallbackModel = fallbackAuth.baseUrl ? { ...ctx.model, baseUrl: fallbackAuth.baseUrl } : ctx.model;
				result = await compact(
					plan.preparation,
					fallbackModel,
					fallbackAuth.apiKey,
					compactionHeaders(fallbackAuth.headers),
					instructions,
					ctx.signal,
					pi.getThinkingLevel(),
					undefined,
					fallbackAuth.env,
				);
			}

			// Pending messages (such as completed background jobs) belong after the
			// checkpoint. They're not in the provider request it covers.
			const pending = event.entries.some(e => e.type === "custom_message");
			if (ac.customInstructions?.trim()) result = textResult(result, "instructions");
			else if (event.entries.some(e => e.type !== "custom_message" && (e.type !== "custom" || e.customType !== reused))) result = textResult(result, "pending");
			else result = await enhance(ctx, branch, result, ctx.signal);
			if (ctx.signal?.aborted) return;
			const estimatedAfter = tokensAfterCompaction(plan, result.summary);
			lastAutoCompactPostTokens = estimatedAfter;
			midTurnFailures = 0;
			midTurnFailedAtTokens = undefined;

			const draft: CompactionEntryDraft = {
				type: "compaction",
				summary: result.summary,
				firstKeptEntryId: result.firstKeptEntryId,
				details: result.details,
				usage: result.usage,
			};

			if (isTui) {
				const before = formatCompactTokens(currentTokens);
				const resultLabel = compactionLabel(result.details) + (hasCheckpoint(result.details) ? "" : ` · 约 ${formatCompactTokens(estimatedAfter)}`);
				ctx.ui.notify(`上下文已压缩 · 压缩前 ${before} · ${resultLabel}`, "info");
			}

			return { entries: pending && hasCheckpoint(result.details) ? [draft, ...event.entries] : [...event.entries, draft] };
		} catch (err) {
			if (!ctx.signal?.aborted) {
				midTurnFailures++;
				midTurnFailedAtTokens = currentTokens;
				if (isTui) {
					const msg = err instanceof Error ? err.message : String(err);
					ctx.ui.notify(`⚠️ 轮内自动压缩未完成: ${msg}`, "warning");
				}
			}
			return;
		} finally {
			autoCompactingInFlight = false;
		}
	});

	// Fallback at task boundaries (`agent_settled`) in case the final turn didn't
	// trigger `turn_end` compaction or was deferred until pending messages drained.
	pi.on("agent_settled", (event, ctx) => {
		if (event.aborted || autoCompactingInFlight || ctx.hasPendingMessages()) {
			return;
		}
		if (ctx.sessionManager.getLeafEntry()?.type === "compaction") {
			return;
		}

		const usage = ctx.getContextUsage();
		const currentTokens = usage?.tokens ?? null;
		const contextWindow = usage?.contextWindow ?? ctx.model?.contextWindow ?? 0;
		if (currentTokens === null || contextWindow <= 0) {
			return;
		}

		const ac = resolveAutoCompactConfig(pi, ctx.cwd, contextWindow, ctx.model);
		if (!ac.enabled || ac.mode === "native") {
			return;
		}
		if (currentTokens < ac.triggerTokens) {
			return;
		}

		const leafId = ctx.sessionManager.getLeafId();
		if (leafId && leafId === lastAutoCompactLeafId) {
			return;
		}
		// The plan `session_before_compact` makes for this compaction, for the growth gate
		const plan = planBoundaryCompaction(ctx.sessionManager.getBranch(), {
			currentTokens,
			triggerTokens: ac.triggerTokens,
			keepRecentTokens: resolveKeepRecentTokens(pi, ctx.cwd, ctx.model),
			reserveTokens: ac.reserveTokens,
		});
		if (!plan) {
			lastAutoCompactPostTokens = currentTokens;
			return;
		}
		if (recompactsTooSoon(currentTokens, plan, ac.triggerTokens)) {
			return;
		}

		autoCompactingInFlight = true;
		isThresholdTriggeredCompact = true;
		lastAutoCompactLeafId = leafId;

		ctx.compact({
			customInstructions: ac.customInstructions,
			onComplete: () => {
				autoCompactingInFlight = false;
				isThresholdTriggeredCompact = false;
				lastAutoCompactLeafId = ctx.sessionManager.getLeafId();
			},
			onError: (err) => {
				autoCompactingInFlight = false;
				isThresholdTriggeredCompact = false;
				if (/nothing to compact|already compacted|too few|no messages/i.test(err.message || String(err))) {
					lastAutoCompactPostTokens = currentTokens;
				}
			},
		});
	});

	// Intercept manual (/compact) and automatic compaction
	pi.on("session_before_compact", async (event, ctx) => {
		const contextWindow = ctx.getContextUsage()?.contextWindow ?? ctx.model?.contextWindow ?? 200_000;
		const ac = resolveAutoCompactConfig(pi, ctx.cwd, contextWindow, ctx.model);

		// Respect `/autocompact off` and high user thresholds (e.g. 95%) without requiring /reload,
		// while always allowing manual `/compact` and emergency context-overflow recovery.
		if (event.reason === "threshold" && !isThresholdTriggeredCompact) {
			if (!ac.enabled) {
				return { cancel: true };
			}
			if (
				(ac.mode === "percent" || ac.mode === "tokens") &&
				Math.max(event.preparation.tokensBefore, ctx.getContextUsage()?.tokens ?? 0) < ac.triggerTokens
			) {
				return { cancel: true };
			}
		}

		const effectiveCustomInstructions = event.customInstructions ?? ac.customInstructions;
		const { branchEntries, signal } = event;
		// Pi's own preparation is what pi summarizes if this handler leaves it the work
		sanitizePreparation(event.preparation, branchEntries);

		const target = await resolveCompactionTarget(pi, ctx);
		if (!target) return;

		// The cut a mid-turn compaction would make, its kept tail sized to the trigger (to pi's
		// limit when automatic compaction is off); pi's preparation if that finds nothing to cut
		const plan = planBoundaryCompaction(branchEntries, {
			currentTokens: Math.max(event.preparation.tokensBefore, ctx.getContextUsage()?.tokens ?? 0),
			triggerTokens: Math.min(ac.triggerTokens, ac.hardLimitTokens),
			keepRecentTokens: event.preparation.settings.keepRecentTokens,
			reserveTokens: event.preparation.settings.reserveTokens,
			tokensBefore: event.preparation.tokensBefore,
		});

		try {
			const result = await compact(
				plan?.preparation ?? event.preparation,
				target.model,
				target.apiKey,
				target.headers,
				mergeCompactionInstructions(effectiveCustomInstructions),
				signal,
				target.thinkingLevel,
				undefined,
				target.env,
			);
			lastAutoCompactPostTokens = plan ? tokensAfterCompaction(plan, result.summary) : undefined;

			const compaction = effectiveCustomInstructions?.trim() ? textResult(result, "instructions")
				: event.reason === "overflow" ? textResult(result, "overflow")
				: await enhance(ctx, branchEntries, result, signal);
			return signal.aborted ? { cancel: true } : { compaction };
		} catch {
			if (signal.aborted) {
				return { cancel: true };
			}
			return;
		}
	});

	// Intercept /tree branch summarization when user chooses to summarize
	pi.on("session_before_tree", async (event, ctx) => {
		const { preparation, signal } = event;
		if (!preparation.userWantsSummary || preparation.entriesToSummarize.length === 0) {
			return;
		}

		const target = await resolveCompactionTarget(pi, ctx);
		if (!target) return;

		const modelLabel = `${target.model.provider}/${target.model.id}`;
		if (target.usesCustomTarget && ctx.hasUI) {
			ctx.ui.notify(`⚡ 正在使用 ${modelLabel} 生成分支摘要...`, "info");
		}

		const branchInstructions =
			preparation.replaceInstructions && preparation.customInstructions
				? preparation.customInstructions
				: mergeCompactionInstructions(preparation.customInstructions);

		try {
			const result = await generateBranchSummary(preparation.entriesToSummarize, {
				model: target.model,
				apiKey: target.apiKey,
				headers: target.headers,
				env: target.env,
				signal,
				thinkingLevel: target.thinkingLevel,
				customInstructions: branchInstructions,
				replaceInstructions: preparation.replaceInstructions,
			});

			if (result.aborted) {
				return { cancel: true };
			}
			if (result.error || !result.summary) {
				throw new Error(result.error ?? "Empty branch summary");
			}

			const prevHookFiles = collectPreviousHookBranchFiles(preparation.entriesToSummarize);
			const modifiedFiles = [...new Set<string>([
				...prevHookFiles.modifiedFiles,
				...(result.modifiedFiles ?? []),
			])].sort();
			const modifiedLookup = new Set(modifiedFiles);
			const readFiles = [...new Set<string>(
				[...prevHookFiles.readFiles, ...(result.readFiles ?? [])].filter(
					(file) => !modifiedLookup.has(file),
				),
			)].sort();

			let mergedSummary = result.summary;
			if (prevHookFiles.readFiles.size > 0 || prevHookFiles.modifiedFiles.size > 0) {
				const stripped = stripFileLists(mergedSummary);
				const fileSections: string[] = [];
				if (readFiles.length > 0) {
					fileSections.push(`<read-files>\n${readFiles.join("\n")}\n</read-files>`);
				}
				if (modifiedFiles.length > 0) {
					fileSections.push(`<modified-files>\n${modifiedFiles.join("\n")}\n</modified-files>`);
				}
				mergedSummary = fileSections.length > 0 ? `${stripped}\n\n${fileSections.join("\n\n")}` : stripped;
			}

			return {
				summary: {
					summary: mergedSummary,
					usage: result.usage,
					details: {
						readFiles,
						modifiedFiles,
					},
				},
			};
		} catch (error) {
			if (signal.aborted) {
				return { cancel: true };
			}
			if (target.usesCustomTarget && ctx.hasUI) {
				const message = error instanceof Error ? error.message : String(error);
				ctx.ui.notify(`分支摘要使用 ${modelLabel} 失败 (${message})，回退到默认模型`, "warning");
			}
			return;
		}
	});

	const fastModelCommandHandler = async (args: string, ctx: ExtensionContext) => {
		const rawArgs = args.trim();
		const globalSettingsPath = path.join(getAgentDir(), "settings.json");
		const projectSettingsPath = path.join(ctx.cwd, ".pi", "settings.json");

		const clearFastModelSettings = (data: RawSettingsFile) => {
			delete data.fastModel;
			delete data.fast;
		};

		const saveFastModelSettings = (data: RawSettingsFile, modelValue: string | string[]) => {
			data.fastModel = modelValue;
			delete data.fast;
		};

		// 1. Status check
		if (rawArgs === "status") {
			const config = resolveConfig(pi, ctx.cwd, true);
			if (config.models.length === 0) {
				const activeModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "未选择";
				const thinkingNote = config.thinkingLevel
					? `（思考档位覆盖为: ${config.thinkingLevel}）`
					: "";
				ctx.ui.notify(
					`轻量模型跟随主模型 (${activeModel}) ${thinkingNote}`,
					"info",
				);
				return;
			}
			const target = await resolveCompactionTarget(pi, ctx, config);
			const resolvedStr = target
				? `✅ 已就绪: ${target.model.provider}/${target.model.id} (thinking: ${target.thinkingLevel})`
				: "⚠️ 未匹配到可用模型，将回退到主模型";
			ctx.ui.notify(
				`轻量模型 · ${sources[config.source]} · ${config.models.join(", ")} → ${resolvedStr}`,
				"info",
			);
			return;
		}

		// 2. Reset / turn off
		if (rawArgs === "off" || rawArgs === "default" || rawArgs === "clear" || rawArgs === "reset") {
			await updateJsonSettings(globalSettingsPath, clearFastModelSettings);
			if (fs.existsSync(projectSettingsPath)) {
				await updateJsonSettings(projectSettingsPath, clearFastModelSettings);
			}
			ctx.ui.notify("已恢复默认轻量模型，单独设置的摘要模型保持不变", "info");
			return;
		}

		// 3. Set thinking level: `/fast-model thinking <level>`
		if (rawArgs.startsWith("thinking ")) {
			const levelArg = rawArgs.slice("thinking ".length).trim();
			const level = parseThinkingLevel(levelArg);
			if (!level) {
				ctx.ui.notify(
					`无效的思考等级 "${levelArg}"，可选值: ${VALID_THINKING_LEVELS.join(", ")}`,
					"warning",
				);
				return;
			}
			await updateJsonSettings(globalSettingsPath, (data) => {
				data.fastThinkingLevel = level === "off" ? undefined : level;
			});
			ctx.ui.notify(`✅ 已将轻量模型思考等级设置为: ${level}`, "info");
			return;
		}

		// 4. Direct model argument: `/fast-model [-p|--project] <model>`
		if (rawArgs.length > 0) {
			let isProject = false;
			let modelSpec = rawArgs;
			if (modelSpec.startsWith("-p ") || modelSpec.startsWith("--project ")) {
				isProject = true;
				modelSpec = modelSpec.replace(/^(-p|--project)\s+/, "").trim();
			}

			const targetFile = isProject ? projectSettingsPath : globalSettingsPath;
			const candidates = parseModelCandidates(modelSpec);
			if (candidates.length === 0) {
				ctx.ui.notify("请提供有效的模型标识，例如: anthropic/claude-haiku-4-5", "warning");
				return;
			}

			const matched = findCandidateModel(ctx, candidates[0]);
			const savedValue =
				candidates.length === 1 && matched
					? `${matched.model.provider}/${matched.model.id}`
					: candidates.length === 1
						? candidates[0]
						: candidates;

			await updateJsonSettings(targetFile, (data) => {
				saveFastModelSettings(data, savedValue);
			});

			if (matched) {
				ctx.ui.notify(
					`✅ 已设置${isProject ? "项目" : "全局"}轻量模型 · ${matched.model.provider}/${matched.model.id}`,
					"info",
				);
			} else {
				ctx.ui.notify(
					`⚠️ 已写入配置 "${modelSpec}" 到 ${targetFile}，但当前可用模型列表中暂未找到匹配项`,
					"warning",
				);
			}
			return;
		}

		const current = resolveConfig(pi, ctx.cwd, true).models[0];
		const choice = await chooseModel(ctx, "轻量模型 · Scout 等辅助任务", "跟随主对话模型", current);
		if (!choice) return;

		if (choice === "default") {
			await updateJsonSettings(globalSettingsPath, clearFastModelSettings);
			ctx.ui.notify("全局轻量模型已恢复为跟随主对话模型", "info");
			return;
		}
		await updateJsonSettings(globalSettingsPath, data => saveFastModelSettings(data, choice));
		ctx.ui.notify(`全局轻量模型已设为 ${choice}`, "info");
	};

	const commandCompletions = (prefix: string) => {
		const trimmed = prefix.trim().toLowerCase();
		const staticItems = [
			{ value: "status", label: "status — 查看当前轻量模型配置" },
			{ value: "off", label: "off — 恢复默认（跟随当前主模型）" },
			{ value: "thinking off", label: "thinking off — 关闭轻量模型思考 (推荐)" },
			{ value: "thinking low", label: "thinking low — 使用低强度思考" },
		];
		return staticItems.filter((item) => item.value.toLowerCase().startsWith(trimmed));
	};

	pi.registerCommand("fast-model", {
		description: "选择轻量模型，用于 Scout、自动审核和未单独配置的摘要任务",
		getArgumentCompletions: commandCompletions,
		handler: fastModelCommandHandler,
	});

	// ─── /autocompact command ────────────────────────────────────────────────
	const applyAutoCompactSetting = async (
		ctx: ExtensionContext,
		rawSpec: string,
		isProject: boolean,
	): Promise<boolean> => {
		const parsed = parseAutoCompactSpec(rawSpec);
		if (!parsed) {
			ctx.ui.notify(
				`无效的阈值 "${rawSpec}"。支持百分比 (${MIN_PERCENT_THRESHOLD}%–${MAX_PERCENT_THRESHOLD}%，推荐如 80%)、Token 数 (如 160k)、auto 或 off`,
				"warning",
			);
			return false;
		}

		const globalSettingsPath = path.join(getAgentDir(), "settings.json");
		const projectSettingsPath = path.join(ctx.cwd, ".pi", "settings.json");
		const targetPath = isProject ? projectSettingsPath : globalSettingsPath;

		const saveValue = (data: RawSettingsFile) => {
			const existingInstr =
				typeof data.autoCompact === "object" &&
				data.autoCompact !== null &&
				!Array.isArray(data.autoCompact) &&
				typeof data.autoCompact.customInstructions === "string"
					? data.autoCompact.customInstructions
					: undefined;

			if (parsed.mode === "native") {
				if (existingInstr) {
					data.autoCompact = { customInstructions: existingInstr };
				} else {
					delete data.autoCompact;
				}
				return;
			}

			const formatSavedTokens = (tokens: number): string => {
				if (tokens % 1_000_000 === 0) return `${tokens / 1_000_000}m`;
				const k = tokens / 1_000;
				return Number.isInteger(k) ? `${k}k` : `${Math.round(k * 10) / 10}k`;
			};

			const scalarValue: string =
				parsed.mode === "off"
					? "off"
					: parsed.mode === "percent"
						? `${parsed.percent}%`
						: formatSavedTokens(parsed.tokens);

			if (existingInstr) {
				data.autoCompact =
					parsed.mode === "off"
						? { enabled: false, customInstructions: existingInstr }
						: { threshold: scalarValue, customInstructions: existingInstr };
			} else {
				data.autoCompact = scalarValue;
			}
		};

		await updateJsonSettings(targetPath, saveValue);
		// Reset anti-loop guard so a newly lowered threshold can trigger on next turn
		lastAutoCompactLeafId = null;
		lastAutoCompactPostTokens = undefined;
		midTurnFailures = 0;
		midTurnFailedAtTokens = undefined;

		const usage = ctx.getContextUsage();
		const contextWindow = usage?.contextWindow ?? ctx.model?.contextWindow ?? 200_000;
		const effective = resolveAutoCompactConfig(pi, ctx.cwd, contextWindow, ctx.model);
		const scope = isProject ? "项目" : "全局";
		ctx.ui.notify(`${scope}阈值已更新 · 当前自动压缩 ${thresholdLabel(effective)}（${sources[effective.source]}）`, "info");
		return true;
	};

	const autoCompactCommandHandler = async (args: string, ctx: ExtensionContext) => {
		let rawArgs = args.trim();
		let isProject = false;
		if (rawArgs === "-p" || rawArgs === "--project") {
			isProject = true;
			rawArgs = "";
		} else if (rawArgs.startsWith("-p ") || rawArgs.startsWith("--project ")) {
			isProject = true;
			rawArgs = rawArgs.replace(/^(-p|--project)\s+/, "").trim();
		}

		const usage = ctx.getContextUsage();
		const contextWindow = usage?.contextWindow ?? ctx.model?.contextWindow ?? 200_000;
		const usedTokens = usage?.tokens ?? null;
		const scope = isProject ? "项目" : "全局";
		const file = isProject ? path.join(ctx.cwd, ".pi", "settings.json") : path.join(getAgentDir(), "settings.json");
		const key = ctx.model ? modelKey(ctx.model) : "";
		const runNow = () => {
			ctx.compact({
				customInstructions: resolveAutoCompactConfig(pi, ctx.cwd, contextWindow, ctx.model).customInstructions,
				onError: err => { if (ctx.hasUI) ctx.ui.notify(`压缩失败 · ${err.message}`, "error"); },
			});
		};
		const setMode = async (value: string) => {
			if (!key || (value !== "auto" && value !== "prefer" && value !== "off")) {
				ctx.ui.notify(key ? "请选择 auto、prefer 或 off" : "请先选择主模型", "warning");
				return;
			}
			await updateJsonSettings(file, data => {
				const overrides = { ...data.nativeCompactionOverrides };
				if (value === "auto") delete overrides[key];
				else overrides[key] = value;
				if (Object.keys(overrides).length) data.nativeCompactionOverrides = overrides;
				else delete data.nativeCompactionOverrides;
			});
			await enhance.reset(ctx);
			const policy = nativePolicy(ctx.cwd, key);
			const effective = policy.blocked ?? modeLabels[policy.mode];
			ctx.ui.notify(`${scope} · ${key} · ${value === "auto" ? "已清除覆盖" : modeLabels[value]}` +
				(policy.blocked || policy.mode !== value ? ` · 当前生效为${effective}` : ""), "info");
		};

		const command = rawArgs.toLowerCase();
		if (command === "now") return runNow();
		if (/^mode\s+/.test(command)) return setMode(command.slice(4).trim());
		if (command && command !== "status" && command !== "mode") {
			await applyAutoCompactSetting(ctx, rawArgs, isProject);
			return;
		}

		const windowSize = formatCompactTokens(contextWindow);
		const usageLabel = usedTokens === null ? `窗口 ${windowSize}`
			: `${formatCompactTokens(usedTokens)} / ${windowSize} · ${Math.round(100 * usedTokens / contextWindow)}%`;
		let cursor = "threshold";
		while (true) {
			const ac = resolveAutoCompactConfig(pi, ctx.cwd, contextWindow, ctx.model);
			const policy = nativePolicy(ctx.cwd, key);
			const config = resolveConfig(pi, ctx.cwd);
			const summary = config.models.join(", ") || "跟随主模型";
			const native = policy.blocked ?? (ac.customInstructions?.trim()
				? "已设置自定义要求，使用文本摘要" : await enhance.status(ctx));
			const mode = policy.mode === "off" ? modeLabels.off : `${modeLabels[policy.mode]} · ${native}`;
			if (command === "status") {
				const branch = ctx.sessionManager.getBranch();
				const last = getLatestCompactionEntry(branch);
				const remaining = ac.enabled && usedTokens !== null
					? ` · 剩余 ${formatCompactTokens(Math.max(0, ac.triggerTokens - usedTokens))}` : "";
				ctx.ui.notify([
					`上下文压缩  ${key || "未选择模型"}`,
					`当前用量  ${usageLabel}`,
					`自动压缩  ${thresholdLabel(ac)}${remaining} · ${sources[ac.source]}`,
					`压缩方式  ${mode} · ${policy.source}`,
					`摘要模型  ${summary} · ${sources[config.source]}`,
					...(last ? [`上次压缩  ${compactionLabel(last.details, replayOutcome(branch, last.id))} · 压缩前 ${formatCompactTokens(last.tokensBefore)}`] : []),
				].join("\n"), "info");
				return;
			}

			const action = command === "mode" ? "mode" : await choose(ctx, `上下文压缩 · ${scope}设置`, [
				{ value: "threshold", label: "自动压缩", detail: thresholdLabel(ac),
					hint: `当前阈值来自${sources[ac.source]}设置。关闭后仍可使用 /compact。` },
				{ value: "mode", label: "压缩方式", detail: mode,
					hint: `当前使用${policy.source}设置。仅对当前模型生效，手动和自动压缩共用。` },
				{ value: "model", label: "摘要模型", detail: summary,
					hint: `当前使用${sources[config.source]}设置。用于文本和分支摘要，原生压缩使用主模型。` },
				{ value: "now", label: "立即压缩", hint: "按当前设置压缩一次，与 /compact 相同。" },
			], { subtitle: `${usageLabel}   ${ctx.model?.name || key || "未选择模型"}`, cursor });
			if (!action) return;
			cursor = action;
			if (action === "now") return runNow();
			if (action === "mode") {
				if (!key) { ctx.ui.notify("请先选择主模型", "warning"); return; }
				const scopedMode = readJsonSettings(file)?.nativeCompactionOverrides?.[key] ?? "auto";
				const value = await choose(ctx, `压缩方式 · ${scope} · ${native}`, [
					{ value: "auto", label: isProject ? "跟随全局设置" : modeLabels.auto, hint: isProject
						? "清除项目覆盖，跟随全局设置。" : "识别已知的 Codex 路由。生成原生记录会多用一次模型请求。" },
					{ value: "prefer", label: modeLabels.prefer,
						hint: "对兼容的 Responses 网关也尝试原生压缩。每次多发一次请求，失败时使用文本摘要。" },
					{ value: "off", label: modeLabels.off, hint: "保留已有记录，停止生成和复用原生压缩记录。" },
				], { subtitle: key, current: scopedMode });
				if (value) await setMode(value);
				if (command) return;
			} else if (action === "model") {
				const data = readJsonSettings(file);
				const current = parseModelCandidates(data?.compaction?.model ?? data?.compactionModel)[0];
				const choice = await chooseModel(ctx, `摘要模型 · ${scope}设置`, "使用默认配置（轻量模型或主模型）", current);
				if (!choice) continue;
				await updateJsonSettings(file, settings => {
					delete settings.compactionModel;
					if (choice === "default") {
						if (settings.compaction) {
							delete settings.compaction.model;
							if (!Object.keys(settings.compaction).length) delete settings.compaction;
						}
					} else {
						(settings.compaction ??= {}).model = choice;
					}
				});
			} else {
				const presets = [75, 80, 85, 90];
				const scoped = parseAutoCompactSpec(readJsonSettings(file)?.autoCompact);
				const selected = scoped?.mode === "percent" && presets.includes(scoped.percent) ? `${scoped.percent}%`
					: scoped?.mode === "tokens" || scoped?.mode === "percent" ? "custom" : scoped?.mode ?? "native";
				const custom = scoped?.mode === "tokens" ? formatCompactTokens(scoped.tokens)
					: scoped?.mode === "percent" ? `${scoped.percent}%` : "";
				let spec = await choose(ctx, `自动压缩 · ${scope}设置`, [
					...presets.map(pct => ({
						value: `${pct}%`, label: `${pct}%`,
						detail: formatCompactTokens(Math.max(MIN_TOKEN_THRESHOLD, Math.min(Math.round(contextWindow * pct / 100), contextWindow - MIN_SUMMARY_HEADROOM_TOKENS))),
					})),
					{ value: "custom", label: "自定义阈值…", detail: selected === "custom" ? custom : "" },
					{ value: "native", label: isProject && !scoped?.customInstructions ? "跟随全局设置" : "跟随 Pi 默认设置" },
					{ value: "off", label: "关闭自动压缩", hint: "仍可手动压缩，并保留上下文溢出恢复。" },
				], { subtitle: `窗口 ${windowSize} · 当前生效 ${thresholdLabel(ac)}`, current: selected });
				if (spec === "custom") spec = (await ctx.ui.input("输入百分比或 Token 数，例如 80% 或 160k", custom || "80%"))?.trim();
				if (spec) await applyAutoCompactSetting(ctx, spec, isProject);
			}
		}
	};

	const autoCompactCompletions = (prefix: string) => {
		const trimmed = prefix.trim().toLowerCase();
		const staticItems = [
			...["80%", "75%", "85%", "90%"].map(value => ({ value, label: `${value} — 按上下文窗口比例触发` })),
			{ value: "200k", label: "200k — 固定阈值，最高为窗口的 80%" },
			{ value: "status", label: "status — 查看压缩设置和原生记录复用情况" },
			{ value: "now", label: "now — 立即压缩" },
			{ value: "auto", label: "auto — 恢复默认触发阈值" },
			{ value: "off", label: "off — 关闭自动压缩" },
			...Object.entries(modeLabels).map(([id, label]) => ({ value: `mode ${id}`, label: `mode ${id} — 当前模型 · ${label}` })),
			{ value: "-p", label: "-p — 打开项目压缩设置" },
		];
		return staticItems.filter(item => item.value.startsWith(trimmed));
	};

	pi.registerCommand("autocompact", {
		description: "上下文压缩 · 自动阈值、压缩方式、摘要模型和立即压缩",
		getArgumentCompletions: autoCompactCompletions,
		handler: autoCompactCommandHandler,
	});
}
