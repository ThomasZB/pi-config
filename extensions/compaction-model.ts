/**
 * Compaction Model & Semantic State Prompt Extension
 *
 * 1. Injects high-precision semantic state preservation guidelines (inspired by
 *    arXiv:2611.05306 Appendix A) into `/compact`, auto-compaction, and `/tree`
 *    branch summarization:
 *    - Separates verified facts from unverified hypotheses
 *    - Tracks verification status of code/config modifications
 *    - Preserves failed paths / ruled-out approaches to prevent rework
 *    - Records actionable next steps, completion criteria, and recall pointers
 *
 * 2. Allows configuring a dedicated (typically faster/cheaper) model and thinking level
 *    for context compaction and branch summarization, while preserving 100% of Pi's
 *    native summarization format, split-turn handling, and cumulative
 *    `<read-files>` / `<modified-files>` tracking.
 *
 * Configuration priority (highest to lowest):
 * 1. CLI flag: `--compact-model <provider/modelId>`
 * 2. Environment variable: `PI_COMPACTION_MODEL` (and `PI_COMPACTION_THINKING`)
 * 3. Project settings (`.pi/settings.json`): `compaction.model` / `compaction.thinkingLevel`
 * 4. Global settings (`~/.pi/agent/settings.json`): `compaction.model` / `compaction.thinkingLevel`
 *
 * Example in `~/.pi/agent/settings.json`:
 * ```json
 * {
 *   "compaction": {
 *     "model": "anthropic/claude-haiku-4-5",
 *     "thinkingLevel": "off"
 *   }
 * }
 * ```
 * You can also specify a fallback array or comma-separated list:
 * `"model": ["anthropic/claude-haiku-4-5", "google/gemini-2.5-flash"]`
 *
 * Interactive command:
 * - `/compact-model`                    Open interactive model selector
 * - `/compact-model <provider/model>`   Set global compaction model
 * - `/compact-model -p <provider/model>`Set project compaction model
 * - `/compact-model thinking <level>`   Set compaction thinking level (off|minimal|low|medium|high)
 * - `/compact-model off`                Reset to follow the active session model
 * - `/compact-model status`             Show current compaction model configuration
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
	compact,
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

interface RawSettingsFile {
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
		model?: string | string[];
		thinkingLevel?: string;
		[key: string]: unknown;
	};
	[key: string]: unknown;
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

	// Intercept manual (/compact) and automatic compaction
	pi.on("session_before_compact", async (event, ctx) => {
		const target = await resolveCompactionTarget(pi, ctx);
		if (!target) return;

		const { preparation, branchEntries, customInstructions, signal } = event;

		preservePreviousHookFileOps(branchEntries, preparation.fileOps);

		const modelLabel = `${target.model.provider}/${target.model.id}`;
		if (target.usesCustomTarget) {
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
				mergeCompactionInstructions(customInstructions),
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
}
