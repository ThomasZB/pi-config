/**
 * Subagent Tool - Delegate tasks to specialized agents
 *
 * Spawns a separate `pi` process for each subagent invocation,
 * giving it an isolated context window.
 *
 * Supports three modes:
 *   - Single: { agent: "name", task: "..." }
 *   - Parallel: { tasks: [{ agent: "name", task: "..." }, ...] }
 *   - Chain: { chain: [{ agent: "name", task: "... {previous} ..." }, ...] }
 *
 * Uses JSON mode to capture structured output from subagents.
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentToolResult, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, Message, Model } from "@earendil-works/pi-ai";
import {
	CONFIG_DIR_NAME,
	type ExtensionAPI,
	type ExtensionContext,
	formatReadLineRange,
	getAgentDir,
	getMarkdownTheme,
	withFileMutationQueue,
} from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { type AgentConfig, type AgentScope, discoverAgents } from "./agents.ts";
import type { ChannelRequest, Mailbox } from "./channel.ts";
import { createScoutGuard, scoutProgress, type ScoutLimits } from "./scout-guard.ts";

const MAX_PARALLEL_TASKS = 8;
const MAX_CONCURRENCY = 4;
const COLLAPSED_ITEM_COUNT = 10;
// Characters of its children's text one call returns at most, and one child's share of them.
const MAX_RESULT_CHARS = 60_000;
const MAX_CHILD_CHARS = 30_000;
// Layers of subagents below the main session. A child at the limit does its work itself.
const MAX_DEPTH = 2;
const VALID_THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const BUILTIN_TOOLS = new Set(["read", "bash", "powershell", "edit", "write", "grep", "find", "ls", "codemode"]);

interface RawSubagentSettings {
	fastModel?: string | string[];
	fastThinkingLevel?: string;
	fast?: {
		model?: string | string[];
		thinkingLevel?: string;
	};
	compactionModel?: string | string[];
	compaction?: {
		model?: string | string[];
		thinkingLevel?: string;
	};
	subagent?: {
		scoutModel?: string | string[];
		scout?: Partial<ScoutLimits>;
		models?: Record<string, string | string[]>;
	};
}

function readJsonSettings(filePath: string): RawSubagentSettings | undefined {
	if (!fs.existsSync(filePath)) return undefined;
	try {
		const raw = fs.readFileSync(filePath, "utf-8").replace(/^\uFEFF/, "");
		const parsed = JSON.parse(raw);
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
			? (parsed as RawSubagentSettings)
			: undefined;
	} catch {
		return undefined;
	}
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

function findCandidateModel(
	ctx: ExtensionContext,
	spec: string,
): { model: Model<Api>; thinkingOverride?: ThinkingLevel } | undefined {
	let modelSpec = spec.trim();
	let thinkingOverride: ThinkingLevel | undefined;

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

	const exactIdMatch =
		available.find((m) => m.id.toLowerCase() === lowerSpec) ??
		allModels.find((m) => m.id.toLowerCase() === lowerSpec);
	if (exactIdMatch) return { model: exactIdMatch, thinkingOverride };

	const substringMatch = available.find(
		(m) =>
			m.id.toLowerCase().includes(lowerSpec) ||
			`${m.provider}/${m.id}`.toLowerCase().includes(lowerSpec),
	);
	if (substringMatch) return { model: substringMatch, thinkingOverride };

	return undefined;
}

function isFastModelId(id: string): boolean {
	const lower = id.toLowerCase();
	return (
		lower.includes("haiku") ||
		lower.includes("flash") ||
		lower.includes("mini") ||
		lower.includes("nano") ||
		lower.includes("lite") ||
		lower.includes("fast")
	);
}

async function resolveFirstAvailableCandidate(
	ctx: ExtensionContext,
	candidates: string[],
): Promise<{ modelId: string; thinkingOverride?: ThinkingLevel } | undefined> {
	for (const candidate of candidates) {
		const found = findCandidateModel(ctx, candidate);
		if (!found) continue;
		const auth = await ctx.modelRegistry.getApiKeyAndHeaders(found.model);
		if (!auth.ok) continue;
		return {
			modelId: `${found.model.provider}/${found.model.id}`,
			thinkingOverride: found.thinkingOverride,
		};
	}
	return undefined;
}

async function resolveAgentExecutionConfig(
	agent: AgentConfig,
	ctx: ExtensionContext,
	dispatchDefaults: DispatchDefaults,
): Promise<{ model?: string; thinkingLevel?: ThinkingLevel }> {
	const { projectSettings, globalSettings } = dispatchDefaults;

	const rawModel = agent.model?.trim();
	const isFastAlias =
		rawModel === "fast" ||
		rawModel === "explore" ||
		rawModel === "haiku" ||
		(!rawModel && agent.name === "scout");

	// Check per-agent model overrides in settings.json first
	const configuredAgentCandidates = [
		...parseModelCandidates(projectSettings?.subagent?.models?.[agent.name]),
		...parseModelCandidates(globalSettings?.subagent?.models?.[agent.name]),
	];
	if (configuredAgentCandidates.length > 0) {
		const resolved = await resolveFirstAvailableCandidate(ctx, configuredAgentCandidates);
		if (resolved) {
			return {
				model: resolved.modelId,
				thinkingLevel: agent.thinking ?? resolved.thinkingOverride ?? (agent.name === "scout" ? "off" : dispatchDefaults.thinkingLevel),
			};
		}
	}

	// If explicit model is set in agent frontmatter (and not a "fast" alias), try resolving it first
	if (rawModel && !isFastAlias) {
		const resolved = await resolveFirstAvailableCandidate(ctx, [rawModel]);
		if (resolved) {
			return {
				model: resolved.modelId,
				thinkingLevel: agent.thinking ?? resolved.thinkingOverride,
			};
		}
		// If the hardcoded frontmatter model isn't available (e.g. `claude-haiku-4-5` on a custom provider),
		// fall through to fast model resolution if it looks like a fast model or is scout
		if (!isFastModelId(rawModel) && agent.name !== "scout") {
			return {
				model: dispatchDefaults.model,
				thinkingLevel: agent.thinking ?? dispatchDefaults.thinkingLevel,
			};
		}
	}

	if (isFastAlias || (rawModel && isFastModelId(rawModel)) || agent.name === "scout") {
		const fastCandidates = [
			...parseModelCandidates(
				process.env.PI_FAST_MODEL ??
					process.env.PI_SCOUT_MODEL ??
					process.env.PI_EXPLORE_MODEL ??
					process.env.PI_COMPACTION_MODEL,
			),
			...parseModelCandidates(
				projectSettings?.fast?.model ??
					projectSettings?.fastModel ??
					projectSettings?.subagent?.scoutModel ??
					projectSettings?.compaction?.model ??
					projectSettings?.compactionModel,
			),
			...parseModelCandidates(
				globalSettings?.fast?.model ??
					globalSettings?.fastModel ??
					globalSettings?.subagent?.scoutModel ??
					globalSettings?.compaction?.model ??
					globalSettings?.compactionModel,
			),
		];

		const fastThinking =
			agent.thinking ??
			parseThinkingLevel(
				process.env.PI_FAST_THINKING ??
					projectSettings?.fast?.thinkingLevel ??
					projectSettings?.fastThinkingLevel ??
					globalSettings?.fast?.thinkingLevel ??
					globalSettings?.fastThinkingLevel,
			) ??
			"off";

		const resolvedFast = await resolveFirstAvailableCandidate(ctx, fastCandidates);
		if (resolvedFast) {
			return {
				model: resolvedFast.modelId,
				thinkingLevel: resolvedFast.thinkingOverride ?? fastThinking,
			};
		}

		// Auto-detect a fast model from available models (prefer current provider first)
		const available = ctx.modelRegistry.getAvailable();
		const activeProvider = ctx.model?.provider;
		const sortedFast = [
			...available.filter((m) => activeProvider && m.provider === activeProvider && isFastModelId(m.id)),
			...available.filter((m) => (!activeProvider || m.provider !== activeProvider) && isFastModelId(m.id)),
		];
		for (const candidate of sortedFast) {
			const auth = await ctx.modelRegistry.getApiKeyAndHeaders(candidate);
			if (auth.ok) {
				return {
					model: `${candidate.provider}/${candidate.id}`,
					thinkingLevel: agent.thinking ?? "off",
				};
			}
		}

		return {
			model: dispatchDefaults.model,
			thinkingLevel: agent.thinking ?? "off",
		};
	}

	return {
		model: dispatchDefaults.model,
		thinkingLevel: agent.thinking ?? dispatchDefaults.thinkingLevel,
	};
}

function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	return `${(count / 1000000).toFixed(1)}M`;
}

function formatUsageStats(
	usage: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		cost: number;
		contextTokens?: number;
		turns?: number;
	},
	model?: string,
): string {
	const parts: string[] = [];
	if (usage.turns) parts.push(`${usage.turns} turn${usage.turns > 1 ? "s" : ""}`);
	if (usage.input) parts.push(`↑${formatTokens(usage.input)}`);
	if (usage.output) parts.push(`↓${formatTokens(usage.output)}`);
	if (usage.cacheRead) parts.push(`R${formatTokens(usage.cacheRead)}`);
	if (usage.cacheWrite) parts.push(`W${formatTokens(usage.cacheWrite)}`);
	if (usage.cost) parts.push(`$${usage.cost.toFixed(4)}`);
	if (usage.contextTokens && usage.contextTokens > 0) {
		parts.push(`ctx:${formatTokens(usage.contextTokens)}`);
	}
	if (model) parts.push(model);
	return parts.join(" ");
}

function formatToolCall(
	toolName: string,
	args: Record<string, unknown>,
	themeFg: (color: any, text: string) => string,
): string {
	const shortenPath = (p: string) => {
		const home = os.homedir();
		return p.startsWith(home) ? `~${p.slice(home.length)}` : p;
	};

	switch (toolName) {
		case "bash": {
			const command = (args.command as string) || "...";
			const preview = command.length > 60 ? `${command.slice(0, 60)}...` : command;
			return themeFg("muted", "$ ") + themeFg("toolOutput", preview);
		}
		case "read": {
			const rawPath = (args.file_path || args.path || "...") as string;
			const filePath = shortenPath(rawPath);
			const lineRange = formatReadLineRange(args.offset, args.limit);
			let text = themeFg("accent", filePath);
			if (lineRange) {
				text += themeFg("warning", lineRange);
			}
			return themeFg("muted", "read ") + text;
		}
		case "write": {
			const rawPath = (args.file_path || args.path || "...") as string;
			const filePath = shortenPath(rawPath);
			const content = (args.content || "") as string;
			const lines = content.split("\n").length;
			let text = themeFg("muted", "write ") + themeFg("accent", filePath);
			if (lines > 1) text += themeFg("dim", ` (${lines} lines)`);
			return text;
		}
		case "edit": {
			const rawPath = (args.file_path || args.path || "...") as string;
			return themeFg("muted", "edit ") + themeFg("accent", shortenPath(rawPath));
		}
		case "ls": {
			const rawPath = (args.path || ".") as string;
			return themeFg("muted", "ls ") + themeFg("accent", shortenPath(rawPath));
		}
		case "find": {
			const pattern = (args.pattern || "*") as string;
			const rawPath = (args.path || ".") as string;
			return themeFg("muted", "find ") + themeFg("accent", pattern) + themeFg("dim", ` in ${shortenPath(rawPath)}`);
		}
		case "grep": {
			const pattern = (args.pattern || "") as string;
			const rawPath = (args.path || ".") as string;
			return (
				themeFg("muted", "grep ") +
				themeFg("accent", `/${pattern}/`) +
				themeFg("dim", ` in ${shortenPath(rawPath)}`)
			);
		}
		default: {
			const argsStr = JSON.stringify(args);
			const preview = argsStr.length > 50 ? `${argsStr.slice(0, 50)}...` : argsStr;
			return themeFg("accent", toolName) + themeFg("dim", ` ${preview}`);
		}
	}
}

interface UsageStats {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	contextTokens: number;
	turns: number;
}

interface SingleResult {
	agent: string;
	agentSource: "user" | "project" | "unknown";
	task: string;
	exitCode: number;
	messages: Message[];
	stderr: string;
	usage: UsageStats;
	model?: string;
	stopReason?: string;
	errorMessage?: string;
	step?: number;
	startedAt?: number;
	durationMs?: number;
	activity?: string;
}

export interface SubagentDetails {
	mode: "single" | "parallel" | "chain";
	agentScope: AgentScope;
	projectAgentsDir: string | null;
	results: SingleResult[];
}

function getFinalOutput(messages: Message[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg.role === "assistant") {
			const text = msg.content.filter(part => part.type === "text").map(part => part.text).join("\n\n");
			if (text) return text;
		}
	}
	return "";
}

function isFailedResult(result: SingleResult): boolean {
	return result.exitCode !== 0 || result.stopReason === "error" || result.stopReason === "aborted";
}

function getResultOutput(result: SingleResult): string {
	if (isFailedResult(result)) {
		return result.errorMessage || result.stderr || getFinalOutput(result.messages) || "(no output)";
	}
	return getFinalOutput(result.messages) || "(no output)";
}

/** Text over `share` comes back as its head and tail, with the path of a file that holds it whole. */
function capped(text: string, share: number): string {
	if (text.length <= share) return text;
	const cut = (text.length - share) + Math.floor((share * 2) / 3);
	// Never between the halves of a surrogate pair.
	const head = text.slice(0, Math.floor((share * 2) / 3)).replace(/[\ud800-\udbff]$/, "");
	const tail = text.slice(cut).replace(/^[\udc00-\udfff]/, "");
	const file = path.join(os.tmpdir(), `pi-subagent-${randomBytes(6).toString("hex")}.md`);
	let where = `Full text: ${file}`;
	try {
		fs.writeFileSync(file, text, { flag: "wx", mode: 0o600 });
	} catch (error) {
		where = `Could not save the full text: ${error}`;
	}
	return `${head}\n\n[${text.length - head.length - tail.length} of ${text.length} characters omitted. ${where}]\n\n${tail}`;
}

type DisplayItem = { type: "text"; text: string } | { type: "toolCall"; name: string; args: Record<string, any> };

function getDisplayItems(messages: Message[]): DisplayItem[] {
	const items: DisplayItem[] = [];
	for (const msg of messages) {
		if (msg.role === "assistant") {
			for (const part of msg.content) {
				if (part.type === "text") items.push({ type: "text", text: part.text });
				else if (part.type === "toolCall") items.push({ type: "toolCall", name: part.name, args: part.arguments });
			}
		}
	}
	return items;
}

async function mapWithConcurrencyLimit<TIn, TOut>(
	items: TIn[],
	concurrency: number,
	fn: (item: TIn, index: number) => Promise<TOut>,
): Promise<TOut[]> {
	if (items.length === 0) return [];
	const limit = Math.max(1, Math.min(concurrency, items.length));
	const results: TOut[] = new Array(items.length);
	let nextIndex = 0;
	const workers = new Array(limit).fill(null).map(async () => {
		while (true) {
			const current = nextIndex++;
			if (current >= items.length) return;
			results[current] = await fn(items[current], current);
		}
	});
	await Promise.all(workers);
	return results;
}

async function writePromptToTempFile(agentName: string, prompt: string): Promise<{ dir: string; filePath: string }> {
	const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-subagent-"));
	const safeName = agentName.replace(/[^\w.-]+/g, "_");
	const filePath = path.join(tmpDir, `prompt-${safeName}.md`);
	await withFileMutationQueue(filePath, async () => {
		await fs.promises.writeFile(filePath, prompt, { encoding: "utf-8", mode: 0o600 });
	});
	return { dir: tmpDir, filePath };
}

function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const currentScript = process.argv[1];
	const isBunVirtualScript = currentScript?.startsWith("/$bunfs/root/");
	if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}

	const execName = path.basename(process.execPath).toLowerCase();
	const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
	if (!isGenericRuntime) {
		return { command: process.execPath, args };
	}

	return { command: "pi", args };
}

type OnUpdateCallback = (partial: AgentToolResult<SubagentDetails>) => void;

interface DispatchDefaults {
	projectSettings?: RawSubagentSettings;
	globalSettings?: RawSubagentSettings;
	appendUsage: ExtensionAPI["appendUsage"];
	model?: string;
	thinkingLevel?: ThinkingLevel;
	ctx: ExtensionContext;
}

async function runSingleAgent(
	defaultCwd: string,
	dispatchDefaults: DispatchDefaults,
	agents: AgentConfig[],
	agentName: string,
	task: string,
	cwd: string | undefined,
	step: number | undefined,
	signal: AbortSignal | undefined,
	onUpdate: OnUpdateCallback | undefined,
	makeDetails: (results: SingleResult[]) => SubagentDetails,
	mailbox?: Mailbox,
): Promise<SingleResult> {
	signal?.throwIfAborted();
	const agent = agents.find((a) => a.name === agentName);

	if (!agent) {
		const available = agents.map((a) => `"${a.name}"`).join(", ") || "none";
		return {
			agent: agentName,
			agentSource: "unknown",
			task,
			exitCode: 1,
			messages: [],
			stderr: `Unknown agent: "${agentName}". Available agents: ${available}.`,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
			step,
		};
	}

	const resolvedExec = await resolveAgentExecutionConfig(agent, dispatchDefaults.ctx, dispatchDefaults);
	const model = resolvedExec.model;
	const thinkingLevel = resolvedExec.thinkingLevel;

	const args: string[] = [
		"--mode",
		"json",
		"-p",
		"--no-session",
		"--no-themes",
		"--no-prompt-templates",
		"--no-skills",
	];
	if (model) args.push("--model", model);
	if (thinkingLevel) {
		args.push("--thinking", thinkingLevel);
	}
	if (agent.tools && agent.tools.length > 0) {
		args.push("--tools", (mailbox ? [...agent.tools, "report"] : agent.tools).join(","));
		if (agent.tools.every((t) => BUILTIN_TOOLS.has(t))) {
			args.push("--no-extensions", "--no-mcp");
		}
	}
	if (agent.omitContextFiles) {
		args.push("--no-context-files");
	}

	const guard = agentName === "scout" ? createScoutGuard({
		...dispatchDefaults.globalSettings?.subagent?.scout,
		...dispatchDefaults.projectSettings?.subagent?.scout,
	}) : undefined;
	let tmpPromptDir: string | null = null;
	let tmpPromptPath: string | null = null;

	const currentResult: SingleResult = {
		agent: agentName,
		agentSource: agent.source,
		task,
		exitCode: 0,
		messages: [],
		stderr: "",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
		model,
		step,
	};

	const activeTools = new Map<string, string>();
	let activity = "启动中";
	const emitUpdate = () => {
		if (!onUpdate) return;
		// Keep the exit status pending until the child actually closes. Do not
		// mutate a previously published snapshot when finalizing the child.
		const progress = {
			...currentResult, exitCode: -1, activity,
			usage: { ...currentResult.usage }, messages: currentResult.messages.slice(),
		};
		onUpdate({
			content: [{ type: "text", text: getFinalOutput(currentResult.messages) || "(running...)" }],
			details: makeDetails([progress]),
		});
	};
	const showActivity = (next: string) => {
		if (next === activity) return;
		activity = next;
		emitUpdate();
	};

	try {
		const prompt = guard
			? agent.systemPrompt + `\nYou have up to ${guard.maxTurns} turns and ${guard.timeoutSeconds}s. Report partial findings if time or turns run short.`
			: agent.systemPrompt;
		if (prompt.trim()) {
			const tmp = await writePromptToTempFile(agent.name, prompt);
			tmpPromptDir = tmp.dir;
			tmpPromptPath = tmp.filePath;
			args.push("--append-system-prompt", tmpPromptPath);
		}

		if (guard) {
			const wrapAt = Date.now() + guard.timeoutSeconds * 1000 * 0.8;
			args.push("-e", fileURLToPath(new URL("./scout-guard.ts", import.meta.url)),
				"--scout-wrap-at", String(wrapAt), "--scout-turns", String(guard.maxTurns));
		}
		if (mailbox) args.push("-e", fileURLToPath(new URL("./channel.ts", import.meta.url)));
		args.push(`Task: ${task}`);
		signal?.throwIfAborted();
		let limitReason: string | undefined;
		let streamedText = "";

		const exitCode = await new Promise<number>((resolve) => {
			const invocation = getPiInvocation(args);
			const proc = spawn(invocation.command, invocation.args, {
				cwd: cwd ?? defaultCwd,
				shell: false,
				env: { ...process.env, PI_CONFIG_SUBAGENT: String(depth() + 1) },
				stdio: mailbox ? ["ignore", "pipe", "pipe", "ipc"] : ["ignore", "pipe", "pipe"],
			});
			if (mailbox) {
				proc.on("message", message => {
					if (typeof message === "string") mailbox.report(message);
				});
				mailbox.send = message => {
					if (!proc.connected) return false;
					proc.send(message, error => {
						if (error) mailbox.report(`Could not deliver parent update: ${error.message}`);
					});
					return true;
				};
			}
			currentResult.startedAt = Date.now();
			emitUpdate();
			let buffer = "";
			let killTimer: ReturnType<typeof setTimeout> | undefined;
			const terminate = () => {
				if (killTimer) return;
				proc.kill("SIGTERM");
				killTimer = setTimeout(() => {
					// proc.killed only indicates signal delivery, even for an ignored SIGTERM.
					if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
					proc.stdout!.destroy();
					proc.stderr!.destroy();
				}, 5000);
			};
			const stopAtLimit = (reason: string) => {
				limitReason ??= reason;
				terminate();
			};
			const deadline = guard && setTimeout(() => {
				stopAtLimit(`Scout timed out after ${guard.timeoutSeconds}s.`);
			}, guard.timeoutSeconds * 1000);
			const idle = guard && guard.idleTimeoutSeconds < guard.timeoutSeconds ? setTimeout(() => {
				stopAtLimit(`Scout made no progress for ${guard.idleTimeoutSeconds}s (${activity}).`);
			}, guard.idleTimeoutSeconds * 1000) : undefined;

			const processLine = (line: string) => {
				if (!line.trim()) return;
				let event: any;
				try {
					event = JSON.parse(line);
				} catch {
					return;
				}

				if (guard && !limitReason) {
					if (event.type === "message_update") {
						const delta = event.assistantMessageEvent;
						if (typeof delta?.delta === "string" && delta.delta) {
							idle?.refresh();
							if (delta.type === "text_delta" && streamedText.length < 4000) {
								streamedText += delta.delta.slice(0, 4000 - streamedText.length);
							}
						}
					} else if (event.type === "message_end" || event.type === "tool_execution_start" ||
						event.type === "tool_execution_update" || event.type === "tool_execution_end") {
						idle?.refresh();
						if (event.message?.role === "assistant") streamedText = "";
					}
				}

				// Emit state transitions only. No streamed text or reasoning is copied to status rows.
				if (event.type === "tool_execution_start" || event.type === "tool_execution_end") {
					if (event.type === "tool_execution_start") {
						const file = typeof event.args?.path === "string" ? path.basename(event.args.path) : "";
						activeTools.set(event.toolCallId, [event.toolName, file].filter(Boolean).join(" "));
					} else activeTools.delete(event.toolCallId);
					const first = activeTools.values().next().value;
					showActivity(first ? first + (activeTools.size > 1 ? ` +${activeTools.size - 1}` : "") : "等待响应");
					return;
				}
				if (event.type === "turn_start" && !activeTools.size) showActivity("等待响应");
				if (event.type === "message_update" && !activeTools.size) {
					switch (event.assistantMessageEvent?.type) {
						case "thinking_start": showActivity("思考中"); break;
						case "text_start": showActivity("输出中"); break;
						case "toolcall_start": showActivity("准备调用"); break;
					}
					return;
				}
				if (event.type === "entry_appended" && event.entry?.type === "usage") {
					const { provider, model, usage } = event.entry;
					dispatchDefaults.appendUsage({ kind: "subagent", note: agentName, provider, model, usage });
				}
				if (event.type === "message_end" && event.message) {
					const msg = event.message as Message;
					currentResult.messages.push(msg);

					if (msg.role === "assistant") {
						currentResult.usage.turns++;
						const usage = msg.usage;
						if (usage) {
							currentResult.usage.input += usage.input || 0;
							currentResult.usage.output += usage.output || 0;
							currentResult.usage.cacheRead += usage.cacheRead || 0;
							currentResult.usage.cacheWrite += usage.cacheWrite || 0;
							currentResult.usage.cost += usage.cost?.total || 0;
							currentResult.usage.contextTokens = usage.totalTokens || 0;
							if (msg.provider && msg.model) {
								dispatchDefaults.appendUsage({
									kind: "subagent", note: agentName, provider: msg.provider, model: msg.model, usage,
								});
							}
						}
						if (!currentResult.model && msg.model) currentResult.model = msg.model;
						if (msg.stopReason) currentResult.stopReason = msg.stopReason;
						currentResult.errorMessage = msg.errorMessage;
						const reason = guard?.check(msg, currentResult.usage.turns);
						if (reason) stopAtLimit(reason);
					}
					emitUpdate();
				}

				if (event.type === "tool_result_end" && event.message) {
					currentResult.messages.push(event.message as Message);
					emitUpdate();
				}
			};

			proc.stdout!.setEncoding("utf8").on("data", (data: string) => {
				const lines = data.split("\n");
				lines[0] = buffer + lines[0];
				buffer = lines.pop() || "";
				for (const line of lines) processLine(line);
			});
			proc.stderr!.setEncoding("utf8").on("data", (data: string) => {
				currentResult.stderr += data;
			});
			proc.on("error", (error) => {
				currentResult.errorMessage = error.message;
			});
			proc.on("close", (code, killedBy) => {
				if (buffer.trim()) processLine(buffer);
				clearTimeout(deadline);
				clearTimeout(idle);
				clearTimeout(killTimer);
				signal?.removeEventListener("abort", terminate);
				if (killedBy) currentResult.errorMessage ??= `Subagent terminated by ${killedBy}`;
				resolve(code ?? 1);
			});
			signal?.addEventListener("abort", terminate, { once: true });
		});

		signal?.throwIfAborted();
		currentResult.exitCode = exitCode;
		currentResult.durationMs = Math.max(0, Date.now() - currentResult.startedAt!);
		if (limitReason) {
			currentResult.exitCode = 1;
			currentResult.stopReason = "error";
			currentResult.errorMessage = limitReason + scoutProgress(currentResult.messages, streamedText || getFinalOutput(currentResult.messages));
		}
		return currentResult;
	} finally {
		if (tmpPromptPath)
			try {
				fs.unlinkSync(tmpPromptPath);
			} catch {
				/* ignore */
			}
		if (tmpPromptDir)
			try {
				fs.rmdirSync(tmpPromptDir);
			} catch {
				/* ignore */
			}
	}
}

const TaskItem = Type.Object({
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task to delegate to the agent" }),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
});

const ChainItem = Type.Object({
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task with optional {previous} placeholder for prior output" }),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
});

const AgentScopeSchema = Type.Enum(["user", "project", "both"] as const, {
	type: "string",
	description: 'Which agent directories to use. Default: "user". Use "both" to include project-local agents.',
	default: "user",
});

const SubagentParams = Type.Object({
	agent: Type.Optional(Type.String({ description: "Name of the agent to invoke (for single mode)" })),
	task: Type.Optional(Type.String({ description: "Task to delegate (for single mode)" })),
	tasks: Type.Optional(Type.Array(TaskItem, { description: "Array of {agent, task} for parallel execution" })),
	chain: Type.Optional(Type.Array(ChainItem, { description: "Array of {agent, task} for sequential execution" })),
	agentScope: Type.Optional(AgentScopeSchema),
	confirmProjectAgents: Type.Optional(
		Type.Boolean({ description: "Prompt before running project-local agents. Default: true.", default: true }),
	),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process (single mode)" })),
});

/** How many subagents deep this process runs; 0 in the main session. */
function depth(): number {
	return Number(process.env.PI_CONFIG_SUBAGENT) || 0;
}

export default function (pi: ExtensionAPI) {
	if (depth() >= MAX_DEPTH) return;

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: [
			"Delegate by outcome. Built-in roles: scout locates code and evidence (fast, read-only); worker is your general-purpose counterpart for independent diagnosis, experiments, implementation and verification; planner proposes a plan; reviewer critiques changes without editing.",
			"A worker defaults to your model and thinking level, with fresh conversation context but shared files. Pass relevant findings, constraints and scope.",
			"Modes: single (agent + task), parallel (tasks array), chain (sequential with {previous} placeholder).",
			`Default agent scope is "user" (from ${path.join(getAgentDir(), "agents")}).`,
			`To enable project-local agents in ${CONFIG_DIR_NAME}/agents, set agentScope: "both" (or "project").`,
		].join(" "),
		promptSnippet:
			"Delegate discovery (scout), end-to-end work (worker), planning (planner) or code review (reviewer)",
		promptGuidelines: [
			"Delegating through `subagent` pays off when work has 2+ parts that can proceed independently (separate fixes, features or tests, or competing approaches to compare). Give each part to its own `worker`, several at once with `tasks`. State the outcome, the relevant findings and the files it may write; workers that would write the same files each need their own `cwd` (a copy or a git worktree). Do small parts yourself: a worker first has to build up its own context.",
			"Send a `scout` through `subagent` when you do not know yet where to look: an unfamiliar area, call chains across modules, large logs. Read files you can already name and run single commands yourself.",
		],
		parameters: SubagentParams,

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const agentScope: AgentScope = params.agentScope ?? "user";
			const dispatchDefaults: DispatchDefaults = {
				projectSettings: ctx.isProjectTrusted() ? readJsonSettings(path.join(ctx.cwd, ".pi", "settings.json")) : undefined,
				globalSettings: readJsonSettings(path.join(getAgentDir(), "settings.json")),
				appendUsage: (record) => pi.appendUsage(record),
				model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
				thinkingLevel: ctx.thinkingLevel,
				ctx,
			};
			const discovery = discoverAgents(ctx.cwd, agentScope);
			const agents = discovery.agents;
			const confirmProjectAgents = params.confirmProjectAgents ?? true;

			const hasChain = (params.chain?.length ?? 0) > 0;
			const hasTasks = (params.tasks?.length ?? 0) > 0;
			const hasSingle = Boolean(params.agent && params.task);
			const modeCount = Number(hasChain) + Number(hasTasks) + Number(hasSingle);

			const makeDetails =
				(mode: "single" | "parallel" | "chain") =>
				(results: SingleResult[]): SubagentDetails => ({
					mode,
					agentScope,
					projectAgentsDir: discovery.projectAgentsDir,
					results,
				});

			if (modeCount !== 1) {
				const available = agents.map((a) => `${a.name} (${a.source})`).join(", ") || "none";
				return {
					content: [
						{
							type: "text",
							text: `Invalid parameters. Provide exactly one mode.\nAvailable agents: ${available}`,
						},
					],
					details: makeDetails("single")([]),
				};
			}

			if (
				(agentScope === "project" || agentScope === "both") &&
				confirmProjectAgents &&
				ctx.hasUI &&
				!ctx.isProjectTrusted()
			) {
				const requestedAgentNames = new Set<string>();
				if (params.chain) for (const step of params.chain) requestedAgentNames.add(step.agent);
				if (params.tasks) for (const t of params.tasks) requestedAgentNames.add(t.agent);
				if (params.agent) requestedAgentNames.add(params.agent);

				const projectAgentsRequested = Array.from(requestedAgentNames)
					.map((name) => agents.find((a) => a.name === name))
					.filter((a): a is AgentConfig => a?.source === "project");

				if (projectAgentsRequested.length > 0) {
					const names = projectAgentsRequested.map((a) => a.name).join(", ");
					const dir = discovery.projectAgentsDir ?? "(unknown)";
					const ok = await ctx.ui.confirm(
						"Run project-local agents?",
						`Agents: ${names}\nSource: ${dir}\n\nProject agents are repo-controlled. Only continue for trusted repositories.`,
					);
					if (!ok)
						return {
							content: [{ type: "text", text: "Canceled: project-local agents not approved." }],
							details: makeDetails(hasChain ? "chain" : hasTasks ? "parallel" : "single")([]),
						};
				}
			}

			if (params.chain && params.chain.length > 0) {
				const results: SingleResult[] = [];
				let previousOutput = "";

				for (let i = 0; i < params.chain.length; i++) {
					const step = params.chain[i];
					const taskWithContext = step.task.replace(/\{previous\}/g, () => previousOutput); // A function: `$&` in the output stays text.

					// Create update callback that includes all previous results
					const chainUpdate: OnUpdateCallback | undefined = onUpdate
						? (partial) => {
								// Combine completed results with current streaming result
								const currentResult = partial.details?.results[0];
								if (currentResult) {
									const allResults = [...results, currentResult];
									onUpdate({
										content: partial.content,
										details: makeDetails("chain")(allResults),
									});
								}
							}
						: undefined;

					const result = await runSingleAgent(
						ctx.cwd,
						dispatchDefaults,
						agents,
						step.agent,
						taskWithContext,
						step.cwd,
						i + 1,
						signal,
						chainUpdate,
						makeDetails("chain"),
					);
					results.push(result);

					const isError = isFailedResult(result);
					if (isError) {
						const errorMsg = capped(getResultOutput(result), MAX_CHILD_CHARS);
						return {
							content: [{ type: "text", text: `Chain stopped at step ${i + 1} (${step.agent}): ${errorMsg}` }],
							details: makeDetails("chain")(results),
							isError: true,
						};
					}
					previousOutput = capped(getFinalOutput(result.messages), MAX_CHILD_CHARS);
				}
				return {
					content: [{ type: "text", text: previousOutput || "(no output)" }],
					details: makeDetails("chain")(results),
				};
			}

			if (params.tasks && params.tasks.length > 0) {
				if (params.tasks.length > MAX_PARALLEL_TASKS)
					return {
						content: [
							{
								type: "text",
								text: `Too many parallel tasks (${params.tasks.length}). Max is ${MAX_PARALLEL_TASKS}.`,
							},
						],
						details: makeDetails("parallel")([]),
					};

				// Track all results for streaming updates
				const allResults: SingleResult[] = new Array(params.tasks.length);

				// Initialize placeholder results
				for (let i = 0; i < params.tasks.length; i++) {
					allResults[i] = {
						agent: params.tasks[i].agent,
						agentSource: "unknown",
						task: params.tasks[i].task,
						exitCode: -1, // Pending without a start time means queued.
						messages: [],
						stderr: "",
						usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
					};
				}

				const emitParallelUpdate = () => {
					if (onUpdate) {
						const running = allResults.filter(r => r.exitCode === -1 && r.startedAt !== undefined).length;
						const done = allResults.filter(r => r.exitCode !== -1).length;
						const queued = allResults.length - done - running;
						onUpdate({
							content: [
								{ type: "text", text: `Parallel: ${done}/${allResults.length} done, ${running} running, ${queued} queued...` },
							],
							details: makeDetails("parallel")([...allResults]),
						});
					}
				};

				const results = await mapWithConcurrencyLimit(params.tasks, MAX_CONCURRENCY, async (t, index) => {
					const result = await runSingleAgent(
						ctx.cwd,
						dispatchDefaults,
						agents,
						t.agent,
						t.task,
						t.cwd,
						undefined,
						signal,
						// Per-task update callback
						(partial) => {
							if (partial.details?.results[0]) {
								allResults[index] = partial.details.results[0];
								emitParallelUpdate();
							}
						},
						makeDetails("parallel"),
					);
					allResults[index] = result;
					emitParallelUpdate();
					return result;
				});

				const successCount = results.filter((r) => !isFailedResult(r)).length;
				const summaries = results.map((r) => {
					const output = capped(getResultOutput(r), Math.min(MAX_CHILD_CHARS, Math.floor(MAX_RESULT_CHARS / results.length)));
					const status = isFailedResult(r)
						? `failed${r.stopReason && r.stopReason !== "end" ? ` (${r.stopReason})` : ""}`
						: "completed";
					return `### [${r.agent}] ${status}\n\n${output}`;
				});
				return {
					content: [
						{
							type: "text",
							text: `Parallel: ${successCount}/${results.length} succeeded\n\n${summaries.join("\n\n---\n\n")}`,
						},
					],
					details: makeDetails("parallel")(results),
				};
			}

			if (params.agent && params.task) {
				const channel: ChannelRequest | undefined = signal && { signal };
				if (channel) pi.events?.emit("pi-config:subagent-channel", channel);
				const result = await runSingleAgent(
					ctx.cwd,
					dispatchDefaults,
					agents,
					params.agent,
					params.task,
					params.cwd,
					undefined,
					signal,
					onUpdate,
					makeDetails("single"),
					channel?.mailbox,
				);
				const isError = isFailedResult(result);
				if (isError) {
					const errorMsg = capped(getResultOutput(result), MAX_CHILD_CHARS);
					return {
						content: [{ type: "text", text: `Agent ${result.stopReason || "failed"}: ${errorMsg}` }],
						details: makeDetails("single")([result]),
						isError: true,
					};
				}
				return {
					content: [{ type: "text", text: capped(getFinalOutput(result.messages), MAX_CHILD_CHARS) || "(no output)" }],
					details: makeDetails("single")([result]),
				};
			}

			const available = agents.map((a) => `${a.name} (${a.source})`).join(", ") || "none";
			return {
				content: [{ type: "text", text: `Invalid parameters. Available agents: ${available}` }],
				details: makeDetails("single")([]),
			};
		},

		renderCall(args, theme, _context) {
			const scope: AgentScope = args.agentScope ?? "user";
			if (args.chain && args.chain.length > 0) {
				let text =
					theme.fg("toolTitle", theme.bold("subagent ")) +
					theme.fg("accent", `chain (${args.chain.length} steps)`) +
					theme.fg("muted", ` [${scope}]`);
				for (let i = 0; i < Math.min(args.chain.length, 3); i++) {
					const step = args.chain[i];
					// Clean up {previous} placeholder for display
					const cleanTask = step.task.replace(/\{previous\}/g, "").trim();
					const preview = cleanTask.length > 40 ? `${cleanTask.slice(0, 40)}...` : cleanTask;
					text +=
						"\n  " +
						theme.fg("muted", `${i + 1}.`) +
						" " +
						theme.fg("accent", step.agent) +
						theme.fg("dim", ` ${preview}`);
				}
				if (args.chain.length > 3) text += `\n  ${theme.fg("muted", `... +${args.chain.length - 3} more`)}`;
				return new Text(text, 0, 0);
			}
			if (args.tasks && args.tasks.length > 0) {
				let text =
					theme.fg("toolTitle", theme.bold("subagent ")) +
					theme.fg("accent", `parallel (${args.tasks.length} tasks)`) +
					theme.fg("muted", ` [${scope}]`);
				for (const t of args.tasks.slice(0, 3)) {
					const preview = t.task.length > 40 ? `${t.task.slice(0, 40)}...` : t.task;
					text += `\n  ${theme.fg("accent", t.agent)}${theme.fg("dim", ` ${preview}`)}`;
				}
				if (args.tasks.length > 3) text += `\n  ${theme.fg("muted", `... +${args.tasks.length - 3} more`)}`;
				return new Text(text, 0, 0);
			}
			const agentName = args.agent || "...";
			const preview = args.task ? (args.task.length > 60 ? `${args.task.slice(0, 60)}...` : args.task) : "...";
			let text =
				theme.fg("toolTitle", theme.bold("subagent ")) +
				theme.fg("accent", agentName) +
				theme.fg("muted", ` [${scope}]`);
			text += `\n  ${theme.fg("dim", preview)}`;
			return new Text(text, 0, 0);
		},

		renderResult(result, { expanded, isPartial }, theme, _context) {
			const details = result.details as SubagentDetails | undefined;
			if (!details || details.results.length === 0) {
				const text = result.content[0];
				return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
			}

			if (isPartial) {
				const rows = details.results.map(r => {
					if (r.exitCode === -1) return theme.fg(r.startedAt ? "accent" : "muted",
						`${r.startedAt ? "◉" : "○"} ${r.agent}  ${r.activity ?? "排队中"}`);
					return isFailedResult(r) ? theme.fg("error", `✗ ${r.agent}`) : theme.fg("muted", `✓ ${r.agent}`);
				});
				return new Text(rows.join("\n"), 0, 0);
			}

			const mdTheme = getMarkdownTheme();

			const renderDisplayItems = (items: DisplayItem[], limit?: number) => {
				const toShow = limit ? items.slice(-limit) : items;
				const skipped = limit && items.length > limit ? items.length - limit : 0;
				let text = "";
				if (skipped > 0) text += theme.fg("muted", `... ${skipped} earlier items\n`);
				for (const item of toShow) {
					if (item.type === "text") {
						const preview = expanded ? item.text : item.text.split("\n").slice(0, 3).join("\n");
						text += `${theme.fg("toolOutput", preview)}\n`;
					} else {
						text += `${theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme))}\n`;
					}
				}
				return text.trimEnd();
			};

			if (details.mode === "single" && details.results.length === 1) {
				const r = details.results[0];
				const isError = isFailedResult(r);
				const icon = isError ? theme.fg("error", "✗") : theme.fg("success", "✓");
				const displayItems = getDisplayItems(r.messages);
				const finalOutput = getFinalOutput(r.messages);

				if (expanded) {
					const container = new Container();
					let header = `${icon} ${theme.fg("toolTitle", theme.bold(r.agent))}${theme.fg("muted", ` (${r.agentSource})`)}`;
					if (isError && r.stopReason) header += ` ${theme.fg("error", `[${r.stopReason}]`)}`;
					container.addChild(new Text(header, 0, 0));
					if (isError && r.errorMessage)
						container.addChild(new Text(theme.fg("error", `Error: ${r.errorMessage}`), 0, 0));
					container.addChild(new Spacer(1));
					container.addChild(new Text(theme.fg("muted", "─── Task ───"), 0, 0));
					container.addChild(new Text(theme.fg("dim", r.task), 0, 0));
					container.addChild(new Spacer(1));
					container.addChild(new Text(theme.fg("muted", "─── Output ───"), 0, 0));
					if (displayItems.length === 0 && !finalOutput) {
						container.addChild(new Text(theme.fg("muted", "(no output)"), 0, 0));
					} else {
						for (const item of displayItems) {
							if (item.type === "toolCall")
								container.addChild(
									new Text(
										theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)),
										0,
										0,
									),
								);
						}
						if (finalOutput) {
							container.addChild(new Spacer(1));
							container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
						}
					}
					const usageStr = formatUsageStats(r.usage, r.model);
					if (usageStr) {
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("dim", usageStr), 0, 0));
					}
					return container;
				}

				let text = `${icon} ${theme.fg("toolTitle", theme.bold(r.agent))}${theme.fg("muted", ` (${r.agentSource})`)}`;
				if (isError && r.stopReason) text += ` ${theme.fg("error", `[${r.stopReason}]`)}`;
				if (isError && r.errorMessage) text += `\n${theme.fg("error", `Error: ${r.errorMessage}`)}`;
				else if (displayItems.length === 0) text += `\n${theme.fg("muted", "(no output)")}`;
				else {
					text += `\n${renderDisplayItems(displayItems, COLLAPSED_ITEM_COUNT)}`;
					if (displayItems.length > COLLAPSED_ITEM_COUNT) text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
				}
				const usageStr = formatUsageStats(r.usage, r.model);
				if (usageStr) text += `\n${theme.fg("dim", usageStr)}`;
				return new Text(text, 0, 0);
			}

			const aggregateUsage = (results: SingleResult[]) => {
				const total = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 };
				for (const r of results) {
					total.input += r.usage.input;
					total.output += r.usage.output;
					total.cacheRead += r.usage.cacheRead;
					total.cacheWrite += r.usage.cacheWrite;
					total.cost += r.usage.cost;
					total.turns += r.usage.turns;
				}
				return total;
			};

			if (details.mode === "chain") {
				const successCount = details.results.filter((r) => r.exitCode === 0).length;
				const icon = successCount === details.results.length ? theme.fg("success", "✓") : theme.fg("error", "✗");

				if (expanded) {
					const container = new Container();
					container.addChild(
						new Text(
							icon +
								" " +
								theme.fg("toolTitle", theme.bold("chain ")) +
								theme.fg("accent", `${successCount}/${details.results.length} steps`),
							0,
							0,
						),
					);

					for (const r of details.results) {
						const rIcon = r.exitCode === 0 ? theme.fg("success", "✓") : theme.fg("error", "✗");
						const displayItems = getDisplayItems(r.messages);
						const finalOutput = getFinalOutput(r.messages);

						container.addChild(new Spacer(1));
						container.addChild(
							new Text(
								`${theme.fg("muted", `─── Step ${r.step}: `) + theme.fg("accent", r.agent)} ${rIcon}`,
								0,
								0,
							),
						);
						container.addChild(new Text(theme.fg("muted", "Task: ") + theme.fg("dim", r.task), 0, 0));

						// Show tool calls
						for (const item of displayItems) {
							if (item.type === "toolCall") {
								container.addChild(
									new Text(
										theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)),
										0,
										0,
									),
								);
							}
						}

						// Show final output as markdown
						if (finalOutput) {
							container.addChild(new Spacer(1));
							container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
						}

						const stepUsage = formatUsageStats(r.usage, r.model);
						if (stepUsage) container.addChild(new Text(theme.fg("dim", stepUsage), 0, 0));
					}

					const usageStr = formatUsageStats(aggregateUsage(details.results));
					if (usageStr) {
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("dim", `Total: ${usageStr}`), 0, 0));
					}
					return container;
				}

				// Collapsed view
				let text =
					icon +
					" " +
					theme.fg("toolTitle", theme.bold("chain ")) +
					theme.fg("accent", `${successCount}/${details.results.length} steps`);
				for (const r of details.results) {
					const rIcon = r.exitCode === 0 ? theme.fg("success", "✓") : theme.fg("error", "✗");
					const displayItems = getDisplayItems(r.messages);
					text += `\n\n${theme.fg("muted", `─── Step ${r.step}: `)}${theme.fg("accent", r.agent)} ${rIcon}`;
					if (displayItems.length === 0) text += `\n${theme.fg("muted", "(no output)")}`;
					else text += `\n${renderDisplayItems(displayItems, 5)}`;
				}
				const usageStr = formatUsageStats(aggregateUsage(details.results));
				if (usageStr) text += `\n\n${theme.fg("dim", `Total: ${usageStr}`)}`;
				text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
				return new Text(text, 0, 0);
			}

			if (details.mode === "parallel") {
				const running = details.results.filter((r) => r.exitCode === -1).length;
				const successCount = details.results.filter((r) => r.exitCode !== -1 && !isFailedResult(r)).length;
				const failCount = details.results.filter((r) => r.exitCode !== -1 && isFailedResult(r)).length;
				const isRunning = running > 0;
				const icon = isRunning
					? theme.fg("warning", "⏳")
					: failCount > 0
						? theme.fg("warning", "◐")
						: theme.fg("success", "✓");
				const status = isRunning
					? `${successCount + failCount}/${details.results.length} done, ${running} running`
					: `${successCount}/${details.results.length} tasks`;

				if (expanded && !isRunning) {
					const container = new Container();
					container.addChild(
						new Text(
							`${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)}`,
							0,
							0,
						),
					);

					for (const r of details.results) {
						const rIcon = isFailedResult(r) ? theme.fg("error", "✗") : theme.fg("success", "✓");
						const displayItems = getDisplayItems(r.messages);
						const finalOutput = getFinalOutput(r.messages);

						container.addChild(new Spacer(1));
						container.addChild(
							new Text(`${theme.fg("muted", "─── ") + theme.fg("accent", r.agent)} ${rIcon}`, 0, 0),
						);
						container.addChild(new Text(theme.fg("muted", "Task: ") + theme.fg("dim", r.task), 0, 0));

						// Show tool calls
						for (const item of displayItems) {
							if (item.type === "toolCall") {
								container.addChild(
									new Text(
										theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)),
										0,
										0,
									),
								);
							}
						}

						// Show final output as markdown
						if (finalOutput) {
							container.addChild(new Spacer(1));
							container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
						}

						const taskUsage = formatUsageStats(r.usage, r.model);
						if (taskUsage) container.addChild(new Text(theme.fg("dim", taskUsage), 0, 0));
					}

					const usageStr = formatUsageStats(aggregateUsage(details.results));
					if (usageStr) {
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("dim", `Total: ${usageStr}`), 0, 0));
					}
					return container;
				}

				// Collapsed view (or still running)
				let text = `${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)}`;
				for (const r of details.results) {
					const rIcon =
						r.exitCode === -1
							? theme.fg("warning", "⏳")
							: isFailedResult(r)
								? theme.fg("error", "✗")
								: theme.fg("success", "✓");
					const displayItems = getDisplayItems(r.messages);
					text += `\n\n${theme.fg("muted", "─── ")}${theme.fg("accent", r.agent)} ${rIcon}`;
					if (displayItems.length === 0)
						text += `\n${theme.fg("muted", r.exitCode === -1 ? "(running...)" : "(no output)")}`;
					else text += `\n${renderDisplayItems(displayItems, 5)}`;
				}
				if (!isRunning) {
					const usageStr = formatUsageStats(aggregateUsage(details.results));
					if (usageStr) text += `\n\n${theme.fg("dim", `Total: ${usageStr}`)}`;
				}
				if (!expanded) text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
				return new Text(text, 0, 0);
			}

			const text = result.content[0];
			return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
		},
	});
}
