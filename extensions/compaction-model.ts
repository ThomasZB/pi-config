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
 *    - Triggers cleanly at task boundaries (`agent_settled`) so mid-task multi-step
 *      tool chains are never aborted or split mid-reasoning, while intercepting
 *      `session_before_compact` so `/autocompact off` and high thresholds (e.g. `95%`)
 *      take effect immediately without reload or early native-reserve clamping.
 *    - Zero LLM tool schema / system-prompt overhead.
 *
 * 3. Unified lightweight model (`/fast-model`) for context compaction and branch
 *    summarization, while preserving 100% of Pi's native summarization format,
 *    split-turn handling, and cumulative `<read-files>` / `<modified-files>` tracking.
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
 * - `/autocompact`                      Open interactive threshold selector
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
import type { Api, Model } from "@earendil-works/pi-ai";
import {
	compact,
	DEFAULT_COMPACTION_SETTINGS,
	type ExtensionAPI,
	type ExtensionContext,
	generateBranchSummary,
	getAgentDir,
	getLatestCompactionEntry,
	type SessionEntry,
	withFileMutationQueue,
} from "@earendil-works/pi-coding-agent";

import { fuzzyFilter, Input, SelectList, truncateToWidth } from "@earendil-works/pi-tui";

const VALID_THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh"];

const SEMANTIC_STATE_COMPACTION_GUIDELINES = `Follow these state-preservation rules within the required sections above:
1. Separate Verified Facts from Hypotheses: Never state unverified guesses or suspected causes as facts; tag unverified ideas explicitly as "[Hypothesis]" in In Progress or Critical Context.
2. Track Verification Status: For completed or ongoing file changes in Progress, note exact paths/symbols AND verification status (e.g. tested & passing, typechecked only, untested, or uncommitted).
3. Record Failed Paths & Ruled-Out Ideas: In Key Decisions or Blocked, briefly note approaches or commands that were tried and failed (and why) so the next turn does not repeat dead ends.
4. Concrete Next Steps & Done Criteria: List remaining subgoals in execution order, specify the immediate next command or edit, and state the condition for completion.
5. Pointers Over Hallucination: Tool outputs above may be truncated. Never invent missing logs, metrics, or code—record exact known values/locations in Critical Context and note how to retrieve omitted details (e.g. \`session_recall\` search/read or a narrow file/command check).`;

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
/** Minimum output/prompt headroom reserved so the summarization call itself does not overflow */
const MIN_SUMMARY_HEADROOM_TOKENS = 8_192;
/** Minimum new token growth required after an auto-compaction before triggering again */
const MIN_RECOMPACT_GROWTH_TOKENS = 4_000;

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
			customInstructions: chosenRule.customInstructions,
		};
	}

	if (chosenRule.mode === "tokens") {
		const clampedToWindow = chosenRule.tokens > maxSafeTrigger;
		const triggerTokens = Math.max(MIN_TOKEN_THRESHOLD, Math.min(chosenRule.tokens, maxSafeTrigger));
		return {
			enabled: true,
			mode: "tokens",
			source: chosenSource,
			label: formatCompactTokens(chosenRule.tokens),
			configuredTokens: chosenRule.tokens,
			clampedToWindow,
			triggerTokens,
			reserveTokens: Math.max(0, safeWindow - triggerTokens),
			customInstructions: chosenRule.customInstructions,
		};
	}

	const triggerTokens = Math.max(MIN_TOKEN_THRESHOLD, safeWindow - nativeReserve);
	return {
		enabled: true,
		mode: "native",
		source: chosenSource,
		label: `native (预留 ${formatCompactTokens(nativeReserve)})`,
		triggerTokens,
		reserveTokens: Math.max(0, safeWindow - triggerTokens),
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
		let data: RawSettingsFile = {};
		if (fs.existsSync(filePath)) {
			try {
				const raw = fs.readFileSync(filePath, "utf-8").replace(/^\uFEFF/, "");
				const parsed = JSON.parse(raw);
				if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
					data = parsed as RawSettingsFile;
				}
			} catch {
				// Start fresh if malformed
			}
		}
		updater(data);
		await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
		await fs.promises.writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf-8");
	});
}

function resolveConfig(pi: ExtensionAPI, cwd: string): CompactionModelConfig {
	const flagModel = pi.getFlag("fast-model") ?? pi.getFlag("compact-model");
	const flagCandidates = parseModelCandidates(flagModel);

	const envCandidates = parseModelCandidates(
		process.env.PI_FAST_MODEL ?? process.env.PI_COMPACTION_MODEL,
	);
	const envThinking = parseThinkingLevel(
		process.env.PI_FAST_THINKING ?? process.env.PI_COMPACTION_THINKING,
	);

	const projectSettingsPath = path.join(cwd, ".pi", "settings.json");
	const globalSettingsPath = path.join(getAgentDir(), "settings.json");

	const projectSettings = readJsonSettings(projectSettingsPath);
	const globalSettings = readJsonSettings(globalSettingsPath);

	const projectCandidates = parseModelCandidates(
		projectSettings?.fast?.model ??
			projectSettings?.fastModel ??
			projectSettings?.compaction?.model ??
			projectSettings?.compactionModel,
	);
	const globalCandidates = parseModelCandidates(
		globalSettings?.fast?.model ??
			globalSettings?.fastModel ??
			globalSettings?.compaction?.model ??
			globalSettings?.compactionModel,
	);

	const projectThinking = parseThinkingLevel(
		projectSettings?.fast?.thinkingLevel ??
			projectSettings?.fastThinkingLevel ??
			projectSettings?.compaction?.thinkingLevel ??
			projectSettings?.compactionThinkingLevel,
	);
	const globalThinking = parseThinkingLevel(
		globalSettings?.fast?.thinkingLevel ??
			globalSettings?.fastThinkingLevel ??
			globalSettings?.compaction?.thinkingLevel ??
			globalSettings?.compactionThinkingLevel,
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

/**
 * Resolve the actual model + auth to use for summarization.
 * Falls back to the active session model so semantic compaction guidelines still apply
 * even when no separate `fastModel` is configured.
 */
async function resolveCompactionTarget(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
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
	const config = resolveConfig(pi, ctx.cwd);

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
			headers: auth.headers,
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
			headers: auth.headers,
			env: auth.env,
			thinkingLevel: targetThinking,
			source: config.source,
			usesCustomTarget: !isSameAsActive,
		};
	}

	if (errors.length > 0) {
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
 * to keep cumulative file tracking intact across multiple compactions.
 */
function preservePreviousHookFileOps(
	branchEntries: SessionEntry[],
	fileOps: { read: Set<string>; written: Set<string>; edited: Set<string> },
): void {
	const prevCompaction = getLatestCompactionEntry(branchEntries);
	if (!prevCompaction?.fromHook || !prevCompaction.details) return;
	const details = prevCompaction.details as {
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

export default function compactionModelExtension(pi: ExtensionAPI): void {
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

	pi.on("session_start", () => {
		autoCompactingInFlight = false;
		isThresholdTriggeredCompact = false;
		lastAutoCompactLeafId = null;
		lastAutoCompactPostTokens = undefined;
	});

	pi.on("session_compact", (_event, ctx) => {
		lastAutoCompactLeafId = ctx.sessionManager.getLeafId();
	});

	// Trigger adaptive auto-compaction cleanly at task boundaries (`agent_settled`),
	// never aborting or splitting an active multi-step tool loop mid-task.
	pi.on("agent_settled", (event, ctx) => {
		if (event.aborted || autoCompactingInFlight || ctx.hasPendingMessages()) {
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
		if (
			lastAutoCompactPostTokens !== undefined &&
			currentTokens - lastAutoCompactPostTokens < MIN_RECOMPACT_GROWTH_TOKENS
		) {
			return;
		}

		autoCompactingInFlight = true;
		isThresholdTriggeredCompact = true;
		lastAutoCompactLeafId = leafId;

		const pctStr = ((currentTokens / contextWindow) * 100).toFixed(1);
		if (ctx.hasUI) {
			ctx.ui.notify(
				`📦 上下文已达 ${pctStr}% (${formatCompactTokens(currentTokens)}/${formatCompactTokens(contextWindow)}，阈值 ${ac.label})，正在自动压缩...`,
				"info",
			);
		}

		ctx.compact({
			customInstructions: ac.customInstructions,
			onComplete: () => {
				autoCompactingInFlight = false;
				isThresholdTriggeredCompact = false;
				lastAutoCompactLeafId = ctx.sessionManager.getLeafId();
				const afterUsage = ctx.getContextUsage();
				lastAutoCompactPostTokens = afterUsage?.tokens ?? undefined;
				if (ctx.hasUI) {
					const afterStr =
						afterUsage?.tokens !== null && afterUsage?.tokens !== undefined
							? ` → ${formatCompactTokens(afterUsage.tokens)} (${(afterUsage.percent ?? 0).toFixed(1)}%)`
							: "";
					ctx.ui.notify(`✅ 自动压缩完成：${formatCompactTokens(currentTokens)}${afterStr}`, "info");
				}
			},
			onError: (err) => {
				autoCompactingInFlight = false;
				isThresholdTriggeredCompact = false;
				const msg = err.message || String(err);
				if (/nothing to compact|already compacted|too few|no messages/i.test(msg)) {
					lastAutoCompactPostTokens = currentTokens;
					return;
				}
				if (ctx.hasUI) {
					ctx.ui.notify(`⚠️ 自动压缩未完成: ${msg}`, "warning");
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
				event.preparation.tokensBefore < ac.triggerTokens
			) {
				return { cancel: true };
			}
		}

		const effectiveCustomInstructions = event.customInstructions ?? ac.customInstructions;

		const target = await resolveCompactionTarget(pi, ctx);
		if (!target) return;

		const { preparation, branchEntries, signal } = event;

		preservePreviousHookFileOps(branchEntries, preparation.fileOps);

		const modelLabel = `${target.model.provider}/${target.model.id}`;
		if (target.usesCustomTarget && !isThresholdTriggeredCompact) {
			const thinkingBadge = target.thinkingLevel !== "off" ? `:${target.thinkingLevel}` : "";
			ctx.ui.notify(
				`⚡ 正在使用 ${modelLabel}${thinkingBadge} 压缩上下文 (${preparation.tokensBefore.toLocaleString()} tokens)...`,
				"info",
			);
		}

		try {
			const result = await compact(
				preparation,
				target.model,
				target.apiKey,
				target.headers,
				mergeCompactionInstructions(effectiveCustomInstructions),
				signal,
				target.thinkingLevel,
				undefined,
				target.env,
			);

			return {
				compaction: {
					summary: result.summary,
					firstKeptEntryId: result.firstKeptEntryId,
					tokensBefore: result.tokensBefore,
					usage: result.usage,
					details: result.details,
				},
			};
		} catch (error) {
			if (signal.aborted) {
				return { cancel: true };
			}
			if (target.usesCustomTarget) {
				const message = error instanceof Error ? error.message : String(error);
				ctx.ui.notify(
					`使用 ${modelLabel} 压缩失败 (${message})，正在回退到默认模型重试...`,
					"warning",
				);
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
		if (target.usesCustomTarget) {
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
				const stripped = mergedSummary
					.replace(/\n*<read-files>[\s\S]*?<\/read-files>/g, "")
					.replace(/\n*<modified-files>[\s\S]*?<\/modified-files>/g, "")
					.trimEnd();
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
			if (target.usesCustomTarget) {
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
			delete data.compactionModel;
			if (data.compaction && typeof data.compaction === "object") {
				delete data.compaction.model;
				if (Object.keys(data.compaction).length === 0) {
					delete data.compaction;
				}
			}
		};

		const saveFastModelSettings = (
			data: RawSettingsFile,
			modelValue: string | string[],
			thinkingLevel?: ThinkingLevel,
		) => {
			data.fastModel = modelValue;
			// Clean legacy duplicate keys so settings.json stays tidy
			delete data.fast;
			delete data.compactionModel;
			if (data.compaction && typeof data.compaction === "object") {
				delete data.compaction.model;
				if (thinkingLevel) {
					data.compaction.thinkingLevel = thinkingLevel;
				}
				if (
					Object.keys(data.compaction).length === 0 ||
					(Object.keys(data.compaction).length === 1 && data.compaction.thinkingLevel === "off")
				) {
					delete data.compaction;
				}
			}
		};

		// 1. Status check
		if (rawArgs === "status") {
			const config = resolveConfig(pi, ctx.cwd);
			if (config.models.length === 0) {
				const activeModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "未选择";
				const thinkingNote = config.thinkingLevel
					? `（思考档位覆盖为: ${config.thinkingLevel}）`
					: "";
				ctx.ui.notify(
					`当前轻量模型 (压缩 + Scout探索): 未单独配置，跟随主模型 (${activeModel}) ${thinkingNote}`,
					"info",
				);
				return;
			}
			const target = await resolveCompactionTarget(pi, ctx);
			const resolvedStr = target
				? `✅ 已就绪: ${target.model.provider}/${target.model.id} (thinking: ${target.thinkingLevel})`
				: "⚠️ 未匹配到可用模型，将回退到主模型";
			ctx.ui.notify(
				`轻量模型配置 [${config.source}] (用于压缩 + Scout探索): ${config.models.join(", ")} → ${resolvedStr}`,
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
			ctx.ui.notify("✅ 已恢复默认：上下文压缩与 Scout 探索将跟随当前主对话模型", "info");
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
				if (data.compaction && typeof data.compaction === "object") {
					delete data.compaction.thinkingLevel;
					if (Object.keys(data.compaction).length === 0) delete data.compaction;
				}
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
				saveFastModelSettings(data, savedValue, "off");
			});

			if (matched) {
				ctx.ui.notify(
					`✅ 已设置${isProject ? "项目" : "全局"}轻量模型 (压缩 + Scout探索): ${matched.model.provider}/${matched.model.id}`,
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

		// 5. Interactive selector when called without arguments
		const config = resolveConfig(pi, ctx.cwd);
		const availableModels = ctx.modelRegistry.getAvailable();

		// Sort fast/flash/haiku models first for convenience
		const sortedModels = [...availableModels].sort((a, b) => {
			const aFast = isFastModel(a) ? 0 : 1;
			const bFast = isFastModel(b) ? 0 : 1;
			if (aFast !== bFast) return aFast - bFast;
			return `${a.provider}/${a.id}`.localeCompare(`${b.provider}/${b.id}`);
		});

		const currentDesc =
			config.models.length > 0
				? `当前: ${config.models.join(", ")}`
				: "当前: 跟随主模型";

		const FOLLOW_DEFAULT_OPTION = "🔄 跟随主对话模型 (默认)";
		const options: string[] = [
			FOLLOW_DEFAULT_OPTION,
			...sortedModels.map((m) => {
				const fullId = `${m.provider}/${m.id}`;
				const tag = isFastModel(m) ? " ⚡ 推荐轻量/快速" : "";
				const activeMark = config.models.includes(fullId) || config.models.includes(m.id) ? " ✓" : "";
				return `${fullId}${tag}${activeMark}`;
			}),
		];

		const title = `选择轻量模型 Fast Model — 用于上下文压缩 & Scout 探索 (${currentDesc})`;
		const choice = ctx.mode === "tui"
			? await ctx.ui.custom<string | undefined>((tui, theme, keybindings, done) => {
				const search = new Input({ prompt: "搜索: ", placeholder: "模型名称或提供商 (如 haiku / flash)" });
				const items = options.map((label) => ({ value: label, label }));
				let filtered = items;
				let selectedIndex = 0;
				let list: SelectList | undefined;
				return {
					get focused() { return search.focused; },
					set focused(value: boolean) { search.focused = value; },
					render(width: number) {
						const visibleRows = Math.max(1, Math.min(10, tui.terminal.rows - 8));
						list = new SelectList(filtered, visibleRows, {
							selectedPrefix: (text) => theme.fg("accent", text),
							selectedText: (text) => theme.fg("accent", text),
							description: (text) => theme.fg("muted", text),
							scrollInfo: (text) => theme.fg("dim", text),
							noMatch: () => theme.fg("muted", "  没有匹配的模型"),
						});
						list.setSelectedIndex(selectedIndex);
						list.onSelectionChange = (item) => { selectedIndex = filtered.indexOf(item); };
						list.onSelect = (item) => done(item.value);
						list.onCancel = () => done(undefined);
						return [
							truncateToWidth(theme.fg("accent", title), width),
							...search.render(width),
							...list.render(width),
							truncateToWidth(theme.fg("dim", "输入筛选 · ↑↓ 选择 · Enter 确认 · Esc 取消"), width),
						];
					},
					handleInput(data: string) {
						if ((["tui.select.up", "tui.select.down", "tui.select.confirm", "tui.select.cancel"] as const)
							.some((action) => keybindings.matches(data, action))) {
							list?.handleInput(data);
						} else {
							search.handleInput(data);
							filtered = fuzzyFilter(items, search.getValue(), (item) => item.label);
							selectedIndex = 0;
						}
						tui.requestRender();
					},
					invalidate() { search.invalidate(); list?.invalidate(); },
				};
			})
			: await ctx.ui.select(title, options);
		if (!choice) return;

		if (choice === FOLLOW_DEFAULT_OPTION) {
			await updateJsonSettings(globalSettingsPath, clearFastModelSettings);
			ctx.ui.notify("✅ 已恢复默认：上下文压缩与 Scout 探索将跟随当前主对话模型", "info");
			return;
		}

		const selectedFullId = choice.split(" ")[0].trim();
		await updateJsonSettings(globalSettingsPath, (data) => {
			saveFastModelSettings(data, selectedFullId, "off");
		});

		ctx.ui.notify(
			`✅ 已设置全局轻量模型 (压缩 + Scout探索): ${selectedFullId}`,
			"info",
		);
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
		description: "查看或设置轻量模型 Fast Model (统一用于上下文压缩 /compact、Scout 代码探索、Auto Mode 安全审核)",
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
		// If resetting to native globally and project settings also had an override, leave project only if `-p` wasn't used?
		// Better: if user runs `/autocompact auto` without `-p` while project has an override, note it clearly.
		if (!isProject && parsed.mode === "native" && fs.existsSync(projectSettingsPath)) {
			const proj = readJsonSettings(projectSettingsPath);
			if (proj?.autoCompact !== undefined) {
				await updateJsonSettings(projectSettingsPath, saveValue);
			}
		}

		// Reset anti-loop guard so a newly lowered threshold can trigger on next turn
		lastAutoCompactLeafId = null;
		lastAutoCompactPostTokens = undefined;

		const usage = ctx.getContextUsage();
		const contextWindow = usage?.contextWindow ?? ctx.model?.contextWindow ?? 200_000;
		const effective = resolveAutoCompactConfig(pi, ctx.cwd, contextWindow, ctx.model);
		const scopeLabel = isProject ? "项目" : "全局";
		const modelName = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "当前模型";

		if (!effective.enabled) {
			ctx.ui.notify(
				`⏸️ 已关闭${scopeLabel}自动压缩 (仍可手动 /compact，物理溢出时仍自动兜底恢复)`,
				"info",
			);
			return true;
		}

		if (effective.mode === "native") {
			ctx.ui.notify(
				`✅ 已恢复 Pi 原生默认策略：预留 ${formatCompactTokens(effective.reserveTokens)} 缓冲 (${modelName} 约 ${formatCompactTokens(effective.triggerTokens)} 触发)`,
				"info",
			);
			return true;
		}

		const fixedTokenHint =
			effective.mode === "tokens"
				? "（提示：切换更大窗口模型时推荐使用百分比，如 80%，可随模型窗口自动扩容）"
				: "";
		const overNotice =
			usage?.tokens !== null && usage?.tokens !== undefined && usage.tokens >= effective.triggerTokens
				? ` · 当前已用 ${formatCompactTokens(usage.tokens)}，将在下轮回复完成后自动压缩（或输入 /autocompact now 立即压缩）`
				: "";

		ctx.ui.notify(
			`✅ 已设置${scopeLabel}自动压缩阈值: ${effective.label} → ${modelName} 满 ~${formatCompactTokens(effective.triggerTokens)}/${formatCompactTokens(contextWindow)} 时触发${fixedTokenHint}${overNotice}`,
			"info",
		);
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
		const ac = resolveAutoCompactConfig(pi, ctx.cwd, contextWindow, ctx.model);
		const modelLabel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "未选择模型";

		// 1. `/autocompact status`
		if (rawArgs.toLowerCase() === "status") {
			if (!ac.enabled) {
				ctx.ui.notify(
					`自动压缩状态 [${ac.source}]: 已关闭 (off) · 当前上下文: ${usedTokens !== null ? `${formatCompactTokens(usedTokens)}/` : ""}${formatCompactTokens(contextWindow)} (${modelLabel})`,
					"info",
				);
				return;
			}
			const pctTrigger = ((ac.triggerTokens / contextWindow) * 100).toFixed(1);
			const remaining =
				usedTokens !== null ? Math.max(0, ac.triggerTokens - usedTokens) : undefined;
			const usagePart =
				usedTokens !== null
					? ` · 当前已用 ${formatCompactTokens(usedTokens)} (${((usedTokens / contextWindow) * 100).toFixed(1)}%)，距触发还剩 ~${formatCompactTokens(remaining!)}`
					: "";
			ctx.ui.notify(
				`自动压缩配置 [${ac.source}]: ${ac.label} → 在 ~${formatCompactTokens(ac.triggerTokens)}/${formatCompactTokens(contextWindow)} (${pctTrigger}%) 触发${usagePart}`,
				"info",
			);
			return;
		}

		// 2. `/autocompact now` — immediate manual trigger with configured guidelines
		if (rawArgs.toLowerCase() === "now") {
			ctx.ui.notify("📦 正在立即执行上下文压缩...", "info");
			ctx.compact({
				customInstructions: ac.customInstructions,
				onComplete: () => {
					if (ctx.hasUI) ctx.ui.notify("✅ 上下文压缩完成", "info");
				},
				onError: (err) => {
					if (ctx.hasUI) ctx.ui.notify(`压缩失败: ${err.message}`, "error");
				},
			});
			return;
		}

		// 3. Direct argument: `/autocompact [-p] 80% | off | auto | 160k`
		if (rawArgs.length > 0) {
			await applyAutoCompactSetting(ctx, rawArgs, isProject);
			return;
		}

		// 4. Interactive selector when called without threshold argument
		const pctTokens = (pct: number) =>
			formatCompactTokens(
				Math.min(
					Math.round((pct / 100) * contextWindow),
					Math.max(MIN_TOKEN_THRESHOLD, contextWindow - MIN_SUMMARY_HEADROOM_TOKENS),
				),
			);

		const presets: Array<{ spec: string; label: string; isActive: boolean }> = [
			{
				spec: "80%",
				label: `⚡ 80% — 推荐平衡档 (${modelLabel} 约 ${pctTokens(80)}/${formatCompactTokens(contextWindow)} 触发，换大模型自动扩容)`,
				isActive: ac.enabled && ac.mode === "percent" && ac.percent === 80,
			},
			{
				spec: "75%",
				label: `🎯 75% — 积极精简档 (约 ${pctTokens(75)} 触发，防超长上下文后段注意力退化)`,
				isActive: ac.enabled && ac.mode === "percent" && ac.percent === 75,
			},
			{
				spec: "85%",
				label: `📦 85% — 标准水位档 (约 ${pctTokens(85)} 触发，对标 Claude Code / Qwen 默认水位)`,
				isActive: ac.enabled && ac.mode === "percent" && ac.percent === 85,
			},
			{
				spec: "90%",
				label: `🚀 90% — 宽松保留档 (约 ${pctTokens(90)} 触发，尽可能保留原始对话记录)`,
				isActive: ac.enabled && ac.mode === "percent" && ac.percent === 90,
			},
			{
				spec: "native",
				label: `🔧 native — Pi 原生默认 (固定预留末尾 ${formatCompactTokens(DEFAULT_COMPACTION_SETTINGS.reserveTokens)} 缓冲)`,
				isActive: ac.enabled && ac.mode === "native",
			},
			{
				spec: "__custom__",
				label: `✏️ 自定义阈值... (输入任意百分比 ${MIN_PERCENT_THRESHOLD}%–${MAX_PERCENT_THRESHOLD}% 或 Token 数如 160k)`,
				isActive:
					ac.enabled &&
					((ac.mode === "percent" && ![75, 80, 85, 90].includes(ac.percent ?? 0)) ||
						ac.mode === "tokens"),
			},
			{
				spec: "off",
				label: "⏸️ off — 关闭自动压缩 (仅保留手动 /compact 与溢出恢复)",
				isActive: !ac.enabled,
			},
		];

		const items = presets.map((p) => ({
			value: p.spec,
			label: `${p.label}${p.isActive ? " ✓" : ""}`,
		}));

		const scopeTag = isProject ? "项目级 .pi/settings.json" : "全局 settings.json";
		const title = `设置自动压缩阈值 Auto-Compact [${scopeTag}] (当前生效: ${ac.label})`;

		const selectedSpec =
			ctx.mode === "tui"
				? await ctx.ui.custom<string | undefined>((tui, theme, keybindings, done) => {
						let selectedIndex = Math.max(
							0,
							presets.findIndex((p) => p.isActive),
						);
						let list: SelectList | undefined;
						return {
							render(width: number) {
								list = new SelectList(items, items.length, {
									selectedPrefix: (text) => theme.fg("accent", text),
									selectedText: (text) => theme.fg("accent", text),
									description: (text) => theme.fg("muted", text),
									scrollInfo: (text) => theme.fg("dim", text),
									noMatch: () => theme.fg("muted", "  无匹配项"),
								});
								list.setSelectedIndex(selectedIndex);
								list.onSelectionChange = (item) => {
									selectedIndex = items.indexOf(item);
								};
								list.onSelect = (item) => done(item.value);
								list.onCancel = () => done(undefined);
								return [
									truncateToWidth(theme.fg("accent", title), width),
									...list.render(width),
									truncateToWidth(
										theme.fg("dim", "↑↓ 选择 · Enter 确认 · Esc 取消 (百分比随模型上下文窗口自动缩放)"),
										width,
									),
								];
							},
							handleInput(data: string) {
								if (
									(["tui.select.up", "tui.select.down", "tui.select.confirm", "tui.select.cancel"] as const).some(
										(action) => keybindings.matches(data, action),
									)
								) {
									list?.handleInput(data);
									tui.requestRender();
								}
							},
							invalidate() {
								list?.invalidate();
							},
						};
					})
				: await ctx.ui
						.select(
							title,
							items.map((i) => i.label),
						)
						.then((picked) => items.find((i) => i.label === picked)?.value);

		if (!selectedSpec) return;

		if (selectedSpec === "__custom__") {
			const customVal = await ctx.ui.input(
				"输入自动压缩阈值 (推荐百分比，随模型窗口自动缩放):",
				ac.mode === "percent" ? `${ac.percent}%` : ac.mode === "tokens" ? ac.label : "80%",
			);
			if (!customVal?.trim()) return;
			await applyAutoCompactSetting(ctx, customVal.trim(), isProject);
			return;
		}

		await applyAutoCompactSetting(ctx, selectedSpec, isProject);
	};

	const autoCompactCompletions = (prefix: string) => {
		const trimmed = prefix.trim().toLowerCase();
		const staticItems = [
			{ value: "80%", label: "80% — 推荐平衡档 (随模型窗口自动缩放)" },
			{ value: "75%", label: "75% — 积极精简档 (防超长会话注意力退化)" },
			{ value: "85%", label: "85% — 标准水位档" },
			{ value: "90%", label: "90% — 宽松保留档" },
			{ value: "200k", label: "200k — 固定 Token 水位 (如在大窗口模型上控成本)" },
			{ value: "status", label: "status — 查看当前自动压缩水位与剩余空间" },
			{ value: "now", label: "now — 立即执行一次上下文压缩" },
			{ value: "auto", label: "auto — 恢复 Pi 原生默认 (预留 16.4k 缓冲)" },
			{ value: "off", label: "off — 关闭自动压缩" },
			{ value: "-p 80%", label: "-p 80% — 为当前项目单独设置阈值" },
		];
		return staticItems.filter((item) => item.value.toLowerCase().startsWith(trimmed));
	};

	pi.registerCommand("autocompact", {
		description: "查看或设置上下文自动压缩阈值 (如 /autocompact 80% 随模型窗口自动缩放、off 关闭、status 查看状态)",
		getArgumentCompletions: autoCompactCompletions,
		handler: autoCompactCommandHandler,
	});
}
