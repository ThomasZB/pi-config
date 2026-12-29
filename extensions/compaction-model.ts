/**
 * The interactive side of compaction: the settings panel, commands, flags and `/tree` summaries. When and how a
 * conversation is compacted is `compaction/auto.ts`, which also runs by itself in a headless Pi; what the settings
 * mean is in `compaction/settings.ts`.
 *
 * - `/autocompact`                      Open context compaction settings
 * - `/autocompact <80% | 75 | 160k>`    Set the global threshold; `off`, or `auto` for Pi's own
 * - `/autocompact -p <80%>`             The same for this project (`.pi/settings.json`)
 * - `/autocompact mode <auto | prefer | off>`  Native compaction for the current model
 * - `/autocompact status | now`         Show the effective settings, or compact at once
 * - `/fast-model`                       The lightweight model for summaries, scouts and command review
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
	type ExtensionAPI, type ExtensionContext, generateBranchSummary, getAgentDir, getLatestCompactionEntry, type SessionEntry, withFileMutationQueue,
} from "@earendil-works/pi-coding-agent";

import autoCompaction, { mergeCompactionInstructions } from "./compaction/auto.ts";
import { choose } from "./compaction/menu.ts";
import { compactionLabel, replayOutcome } from "./compaction/notice.ts";
import { stripFileLists } from "./compaction/plan.ts";
import {
	findCandidateModel, formatCompactTokens, MAX_PERCENT_THRESHOLD, MIN_PERCENT_THRESHOLD, MIN_SUMMARY_HEADROOM_TOKENS, MIN_TOKEN_THRESHOLD,
	modelKey, nativePolicy, parseAutoCompactSpec, parseModelCandidates, parseThinkingLevel, type RawSettingsFile, readJsonSettings,
	resolveAutoCompactConfig, resolveCompactionTarget, resolveConfig, type ResolvedAutoCompactConfig, VALID_THINKING_LEVELS,
} from "./compaction/settings.ts";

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

const projectIgnored = "Pi 没有信任这个项目，项目设置不会生效。可先用 /trust 信任它，再重启 Pi。";
const modeLabels = { auto: "自动", prefer: "优先使用原生压缩", off: "仅使用文本摘要" };
const sources = { flag: "启动参数", env: "环境变量", project: "项目", global: "全局", default: "默认" };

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
	const { native: nativeCompaction, rearm } = autoCompaction(pi);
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
			const config = resolveConfig(pi, ctx, true);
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
			if (ctx.isProjectTrusted() && fs.existsSync(projectSettingsPath)) {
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

			if (isProject && !ctx.isProjectTrusted()) return ctx.ui.notify(projectIgnored, "warning");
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

		const current = resolveConfig(pi, ctx, true).models[0];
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
		rearm();
		pi.events?.emit("pi-config:autocompact", undefined);

		const usage = ctx.getContextUsage();
		const contextWindow = usage?.contextWindow ?? ctx.model?.contextWindow ?? 200_000;
		const effective = resolveAutoCompactConfig(pi, ctx, contextWindow);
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
		if (isProject && !ctx.isProjectTrusted()) return ctx.ui.notify(projectIgnored, "warning");

		const usage = ctx.getContextUsage();
		const contextWindow = usage?.contextWindow ?? ctx.model?.contextWindow ?? 200_000;
		const usedTokens = usage?.tokens ?? null;
		const scope = isProject ? "项目" : "全局";
		const file = isProject ? path.join(ctx.cwd, ".pi", "settings.json") : path.join(getAgentDir(), "settings.json");
		const key = ctx.model ? modelKey(ctx.model) : "";
		const runNow = () => {
			ctx.compact({
				customInstructions: resolveAutoCompactConfig(pi, ctx, contextWindow).customInstructions,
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
			await nativeCompaction.reset(ctx);
			const policy = nativePolicy(ctx, key);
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
			const ac = resolveAutoCompactConfig(pi, ctx, contextWindow);
			const policy = nativePolicy(ctx, key);
			const config = resolveConfig(pi, ctx);
			const summary = config.models.join(", ") || "跟随主模型";
			const native = policy.blocked ?? (ac.customInstructions?.trim()
				? "已设置自定义要求，使用文本摘要" : await nativeCompaction.status(ctx));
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
