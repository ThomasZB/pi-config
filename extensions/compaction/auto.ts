/**
 * Automatic compaction without commands or flags: an extension by itself for a headless Pi, and the part
 * `compaction-model.ts` adds the settings panel to. When to compact and which model summarizes: `settings.ts`.
 *
 * At Pi's events:
 * - `turn_end`: once the context reaches the trigger, a compaction mid-turn. It plans its own cut (`plan.ts`), has
 *   the summary model write, and returns a `CompactionEntryDraft` with the turn's entries: the tool loop goes on,
 *   nothing is aborted, and Pi reports no `compaction_start` / `compaction_end` for it, only the entry.
 * - `agent_settled`: at the end of a run still over the trigger, `ctx.compact()`. Neither of the two acts when
 *   automatic compaction is off or Pi's own threshold applies.
 * - `session_before_compact`: every compaction Pi runs, whether asked for, at Pi's own threshold, or to recover from
 *   an overflow. Pi's threshold compaction is cancelled while automatic compaction is off or the context is under
 *   the trigger. Otherwise the summary model writes, cut as a mid-turn compaction cuts (Pi's own preparation when
 *   that finds nothing to cut); when it fails, Pi summarizes by itself.
 *
 * Every compaction aims well below the trigger: the recent tail it keeps is sized to the room the trigger leaves
 * after the system prompt, the tools and the summary, and halved while the projected context misses the target.
 * When only the last step's tool results would keep the context high, a mid-turn compaction waits one step for a cut
 * after them, unless the context is at Pi's own limit. After a compaction the next one waits for the context to
 * grow, unless it would free as much; after a failed mid-turn one the wait doubles with each failure.
 *
 * The summary keeps Pi's format and split-turn handling. Pi appends the `<read-files>` / `<modified-files>` lists:
 * every modified file, the most recent of the files only read. The previous summary's lists are removed before it
 * is updated, so they are never copied twice. On a Codex model the main model compacts the whole window natively as
 * well (`native.ts`); the text summary stays for whatever cannot use that record.
 */
import { compact, type CompactionEntryDraft, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { installNativeCompaction } from "./native.ts";
import { compactionLabel, hasCheckpoint, textResult } from "./notice.ts";
import {
	type CompactionPlan, planBoundaryCompaction, POST_COMPACT_TARGET_RATIO, recompactGrowthTokens, sanitizePreparation, tokensAfterCompaction,
} from "./plan.ts";
import {
	compactionHeaders, formatCompactTokens, modelKey, nativePolicy, resolveAutoCompactConfig, resolveCompactionTarget, resolveKeepRecentTokens,
} from "./settings.ts";

const SEMANTIC_STATE_COMPACTION_GUIDELINES = `Follow these state-preservation rules within the required sections above:
1. Separate Verified Facts from Hypotheses: Never state unverified guesses or suspected causes as facts; tag unverified ideas explicitly as "[Hypothesis]" in In Progress or Critical Context.
2. Track Verification Status: For completed or ongoing file changes in Progress, note exact paths/symbols AND verification status (e.g. tested & passing, typechecked only, untested, or uncommitted).
3. Record Failed Paths & Ruled-Out Ideas: In Key Decisions or Blocked, briefly note approaches or commands that were tried and failed (and why) so the next turn does not repeat dead ends.
4. Concrete Next Steps & Done Criteria: List remaining subgoals in execution order, specify the immediate next command or edit, and state the condition for completion.
5. Pointers Over Hallucination: Tool outputs above may be truncated. Never invent missing logs, metrics, or code—record exact known values/locations in Critical Context and note how to retrieve omitted details (e.g. \`session_recall\` search/read or a narrow file/command check).
6. Stay Compact: Keep the whole summary within about 3,000 tokens. When updating a previous summary, condense older completed work and settled details into one-line entries instead of carrying them over verbatim; never drop exact paths, identifiers, open problems, or next steps. Do not write <read-files> or <modified-files> lists: they are appended automatically.`;

export function mergeCompactionInstructions(customInstructions?: string): string {
	const trimmed = customInstructions?.trim();
	if (!trimmed) {
		return SEMANTIC_STATE_COMPACTION_GUIDELINES;
	}
	return `User priority instructions: ${trimmed}\n\n${SEMANTIC_STATE_COMPACTION_GUIDELINES}`;
}

export default function autoCompaction(pi: ExtensionAPI) {
	const native = installNativeCompaction(pi, ctx => {
		const policy = nativePolicy(ctx, modelKey(ctx.model!));
		return policy.blocked ? "off" : policy.mode;
	});

	let autoCompactingInFlight = false;
	let isThresholdTriggeredCompact = false;
	let lastAutoCompactLeafId: string | null = null;
	let lastAutoCompactPostTokens: number | undefined;
	/** Mid-turn compactions that failed in a row, and the context size at the last one */
	let midTurnFailures = 0;
	let midTurnFailedAtTokens: number | undefined;

	/** Forget the last compaction and failure, so that a new threshold can trigger at once */
	const rearm = () => {
		lastAutoCompactLeafId = null;
		lastAutoCompactPostTokens = undefined;
		midTurnFailures = 0;
		midTurnFailedAtTokens = undefined;
	};

	pi.on("session_start", () => {
		autoCompactingInFlight = false;
		isThresholdTriggeredCompact = false;
		rearm();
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

		const ac = resolveAutoCompactConfig(pi, ctx, contextWindow);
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
			keepRecentTokens: resolveKeepRecentTokens(pi, ctx),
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
				// One deadline across both halves of a split turn, only when we can retry on the session model.
				let primarySignal = ctx.signal;
				if (target.usesCustomTarget && ctx.model) {
					const deadline = AbortSignal.timeout(300_000);
					primarySignal = ctx.signal ? AbortSignal.any([ctx.signal, deadline]) : deadline;
				}
				result = await compact(
					plan.preparation,
					target.model,
					target.apiKey,
					target.headers,
					instructions,
					primarySignal,
					target.thinkingLevel,
					undefined,
					target.env,
				);
				// Pi can resolve an aborted stream with partial text instead of throwing.
				primarySignal?.throwIfAborted();
			} catch (err) {
				if (ctx.signal?.aborted) {
					return;
				}
				if (!target.usesCustomTarget || !ctx.model) {
					throw err;
				}
				const fallbackAuth = await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model);
				if (ctx.signal?.aborted) return;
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
			// checkpoint. They're not in the provider request it covers. `custom` entries
			// never reach the model; native.ts adds one to the turn that first reused a record.
			const pending = event.entries.some(e => e.type === "custom_message");
			if (ac.customInstructions?.trim()) result = textResult(result, "instructions");
			else if (event.entries.some(e => e.type !== "custom_message" && e.type !== "custom")) result = textResult(result, "pending");
			else result = await native(ctx, branch, result, ctx.signal);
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

		const ac = resolveAutoCompactConfig(pi, ctx, contextWindow);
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
			keepRecentTokens: resolveKeepRecentTokens(pi, ctx),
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
		const ac = resolveAutoCompactConfig(pi, ctx, contextWindow);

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
				: await native(ctx, branchEntries, result, signal);
			return signal.aborted ? { cancel: true } : { compaction };
		} catch {
			if (signal.aborted) {
				return { cancel: true };
			}
			return;
		}
	});

	return { native, rearm };
}
