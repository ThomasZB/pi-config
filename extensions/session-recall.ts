/**
 * Session Recall & Cache-Aware Micro-Compaction Extension (`session_recall`)
 *
 * Brings Claude Code's 5-layer context hygiene + pi-vcc (`#seq` recall) + pi-smart-compact
 * (cross-session continuity) to Pi while strictly protecting Prompt Cache hit rates:
 *
 * 1. Post-Compaction Recall (Current Session):
 *    - Automatically detects when the active session has been compacted (`/compact` or auto-compact).
 *    - Injects a deterministic, memoized index of pre-compaction user turns (`#1..#N`) into the
 *      system prompt so the LLM knows what raw logs, prompts, and tool outputs exist before `<summary>`.
 *    - Allows the LLM to search (`action: "search"`) or read (`action: "read"`) exact pre-compaction
 *      or micro-compacted messages and tool outputs on demand.
 *
 * 2. Cross-Session Continuity (Same Project / `cwd`):
 *    - Indexes the most recent previous sessions in the same project directory.
 *    - When you open a new window and say "继续之前的工作" ("continue our previous work") or ask about
 *      something done in an earlier session, the LLM uses `session_recall` (`session_id: "previous"`
 *      or `scope: "project"`) to read or search past sessions.
 *
 * 3. Smart Cache-Aware Workspace Window Management (`fastModel` + Position-Aware Cache ROI):
 *    - Deduplicates unchanged `read` outputs on the fly (`tool_result` hook, zero cache invalidation;
 *      compares exact file content so external user edits are always shown in full).
 *    - Detects deterministically superseded `read` snapshots when a modified file is re-read later.
 *    - Evaluates workspace clutter on new user prompts (including mid-run `steer` / `followUp` messages)
 *      using `fastModel` over a compact window tab-bar view to close noisy/expired investigation outputs
 *      while keeping active reference files open.
 *    - Applies a Position-Aware Suffix Cache ROI formula before mutating hot prefixes: folding near the
 *      tail has near-zero cache invalidation cost, while early windows behind a large hot prefix wait
 *      until expected savings outweigh cache rewrite cost or the cache TTL naturally expires.
 *    - Persisted via a `custom` session entry (`session_recall_microcompact`) and applied in `context`
 *      BEFORE the LLM request so `assistant.usage.totalTokens` in the footer always reflects the true
 *      API token count (without triggering Pi's `context_edit` `chars/4` estimator fallback glitch).
 *
 * Commands:
 * - `/recall` or `/recall status`     Show recall, smart window manager & micro-compaction status
 * - `/recall ttl <minutes>`           Set cache expiry idle threshold in minutes (default: 6)
 * - `/recall smart [on | off]`        Enable or disable `fastModel` smart window selection
 * - `/recall compact [all]`           Run smart micro-compaction now (`all` forces folding every candidate)
 * - `/recall on` / `/recall off`      Enable or disable automatic micro-compaction
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { type Api, clampThinkingLevel, type Model } from "@earendil-works/pi-ai";
import {
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
	SessionManager,
	type SessionEntry,
	withFileMutationQueue,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

interface IndexedEntry {
	/** 1-based sequence number within the session branch */
	seq: number;
	id: string;
	type: string;
	role: string;
	timestamp: string;
	/** Whether this entry was compacted away (before `firstKeptEntryId`) */
	compacted: boolean;
	/** Tool name if assistant toolCall or toolResult */
	toolName?: string;
	/** Full extracted plain text (always raw, ignoring micro-compaction) */
	text: string;
	lineCount: number;
	charCount: number;
	preview: string;
}

interface ParsedBranchInfo {
	sessionId: string;
	sessionFile?: string;
	hasCompaction: boolean;
	latestCompactionId?: string;
	compactionCount: number;
	firstKeptSeq?: number;
	entries: IndexedEntry[];
	compactedEntries: IndexedEntry[];
	microCompactedIds: Set<string>;
}

interface RecentSessionSummary {
	id: string;
	filePath: string;
	modified: Date;
	messageCount: number;
	name?: string;
	firstUserPreview: string;
	lastUserPreview: string;
	lastAssistantPreview: string;
}

export interface MicroCompactionConfig {
	/** Master switch (default: true) */
	enabled: boolean;
	/**
	 * Idle gap in minutes before Time-Based Micro-Compaction triggers (default: 6 minutes).
	 * Since standard provider prompt cache TTL is 5 minutes, any gap >= 6 minutes means the
	 * server cache has already expired and will be rewritten anyway — making cleanup 100% free!
	 */
	cacheTtlMinutes: number;
	/**
	 * Number of most recent assistant/tool steps whose tool outputs are always kept intact
	 * within the active turn (default: 6).
	 */
	keepRecentToolSteps: number;
	/** Minimum character length of a single toolResult to be eligible for micro-compaction (default: 3000) */
	minToolResultChars: number;
	/**
	 * Hard upper safety bound (tokens) for context-rot protection even behind a large cache (default: 30000).
	 */
	clearAtLeastTokens: number;
	/**
	 * Use `fastModel` to judge which open tool windows are noisy/expired vs still needed (default: true).
	 */
	smartSelection: boolean;
	/**
	 * Intercept duplicate `read` outputs at `tool_result` when exact file text is already open (default: true).
	 */
	deduplicateReads: boolean;
	/**
	 * Minimum open candidate windows (default: 4) or candidate tokens (`smartTriggerTokens`, default: 12000)
	 * to wake `fastModel` while prompt cache is still hot.
	 */
	smartMinWindows: number;
	smartTriggerTokens: number;
	/**
	 * Expected future LLM requests within the hot cache window used by Position-Aware Cache ROI (default: 5).
	 */
	expectedFutureTurns: number;
	/**
	 * Minimum net equivalent input tokens gained before breaking a hot prefix (default: 1200).
	 */
	minNetGainTokens: number;
	/**
	 * Optional dedicated model spec override for smart window selection (falls back to `fastModel`).
	 */
	model?: string;
}

interface PinnedMicroEdit {
	entryId: string;
	toolCallId: string;
	toolName: string;
	seq: number;
	savedChars: number;
	replacementText: string;
}

interface PersistedMicroCompactData {
	edits: PinnedMicroEdit[];
}

const DEFAULT_MC_CONFIG: MicroCompactionConfig = {
	enabled: true,
	cacheTtlMinutes: 6,
	keepRecentToolSteps: 6,
	minToolResultChars: 3000,
	clearAtLeastTokens: 30000,
	smartSelection: true,
	deduplicateReads: true,
	smartMinWindows: 4,
	smartTriggerTokens: 12000,
	expectedFutureTurns: 5,
	minNetGainTokens: 1200,
};

const CUSTOM_MICROCOMPACT_TYPE = "session_recall_microcompact";
const MAX_READ_CHARS_DEFAULT = 8000;
const MAX_READ_CHARS_LIMIT = 24000;
const HEAD_KEEP_LINES = 10;
const TAIL_KEEP_LINES = 8;
const MICRO_COMPACTED_SENTINEL = "[Micro-compacted toolResult";
const UNCHANGED_READ_SENTINEL = "[Unchanged file already open in active context";
const MIN_DEDUP_READ_CHARS = 800;
const SMART_JUDGE_TIMEOUT_MS = 10000;
const ESTIMATED_IMAGE_TOKENS = 2000;

/**
 * Memoized system prompt appendix keyed by `${sessionId}:${latestCompactionId ?? "none"}`.
 * Guarantees `systemPrompt` is 100% byte-for-byte identical across turns so prefix cache never invalidates.
 */
const promptAppendixCache = new Map<string, string>();

/**
 * Pinned micro-compaction edits for the active session, keyed by `toolCallId`.
 * Once an edit is triggered (after cache TTL expiry or ROI check), it is persisted in a
 * `custom` entry (`session_recall_microcompact`) and applied deterministically in `pi.on("context")`.
 */
const pinnedEditsByCallId = new Map<string, PinnedMicroEdit>();
const judgedKeptCallIds = new Set<string>();
let hydratedSessionKey = "";
let lastEvaluatedUserEntryId = "";
let deduplicatedReadCount = 0;

function readSettingsFile(filePath: string): Record<string, any> | undefined {
	if (!fs.existsSync(filePath)) return undefined;
	try {
		const raw = fs.readFileSync(filePath, "utf-8").replace(/^\uFEFF/, "");
		const parsed = JSON.parse(raw);
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

async function updateSettingsFile(
	filePath: string,
	updater: (data: Record<string, any>) => void,
): Promise<void> {
	await withFileMutationQueue(filePath, async () => {
		let data: Record<string, any> = {};
		if (fs.existsSync(filePath)) {
			try {
				const raw = fs.readFileSync(filePath, "utf-8").replace(/^\uFEFF/, "");
				const parsed = JSON.parse(raw);
				if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
					data = parsed;
				}
			} catch {
				// ignore malformed
			}
		}
		updater(data);
		await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
		await fs.promises.writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf-8");
	});
}

function resolveMicroCompactionConfig(cwd: string): MicroCompactionConfig {
	const projectSettings = readSettingsFile(path.join(cwd, ".pi", "settings.json"));
	const globalSettings = readSettingsFile(path.join(getAgentDir(), "settings.json"));

	const pMc = projectSettings?.microCompaction ?? {};
	const gMc = globalSettings?.microCompaction ?? {};

	const envTtl = process.env.PI_CACHE_TTL_MINUTES ? Number(process.env.PI_CACHE_TTL_MINUTES) : undefined;

	const enabled =
		typeof pMc.enabled === "boolean"
			? pMc.enabled
			: typeof gMc.enabled === "boolean"
				? gMc.enabled
				: DEFAULT_MC_CONFIG.enabled;

	const rawTtl =
		(typeof envTtl === "number" && !Number.isNaN(envTtl) ? envTtl : undefined) ??
		(typeof pMc.cacheTtlMinutes === "number" ? pMc.cacheTtlMinutes : undefined) ??
		(typeof gMc.cacheTtlMinutes === "number" ? gMc.cacheTtlMinutes : undefined) ??
		DEFAULT_MC_CONFIG.cacheTtlMinutes;

	const keepRecentToolSteps =
		typeof pMc.keepRecentToolSteps === "number"
			? pMc.keepRecentToolSteps
			: typeof gMc.keepRecentToolSteps === "number"
				? gMc.keepRecentToolSteps
				: DEFAULT_MC_CONFIG.keepRecentToolSteps;

	const minToolResultChars =
		typeof pMc.minToolResultChars === "number"
			? pMc.minToolResultChars
			: typeof gMc.minToolResultChars === "number"
				? gMc.minToolResultChars
				: DEFAULT_MC_CONFIG.minToolResultChars;

	const clearAtLeastTokens =
		typeof pMc.clearAtLeastTokens === "number"
			? pMc.clearAtLeastTokens
			: typeof gMc.clearAtLeastTokens === "number"
				? gMc.clearAtLeastTokens
				: DEFAULT_MC_CONFIG.clearAtLeastTokens;

	const smartSelection =
		typeof pMc.smartSelection === "boolean"
			? pMc.smartSelection
			: typeof gMc.smartSelection === "boolean"
				? gMc.smartSelection
				: DEFAULT_MC_CONFIG.smartSelection;

	const deduplicateReads =
		typeof pMc.deduplicateReads === "boolean"
			? pMc.deduplicateReads
			: typeof gMc.deduplicateReads === "boolean"
				? gMc.deduplicateReads
				: DEFAULT_MC_CONFIG.deduplicateReads;

	const smartMinWindows =
		typeof pMc.smartMinWindows === "number"
			? pMc.smartMinWindows
			: typeof gMc.smartMinWindows === "number"
				? gMc.smartMinWindows
				: DEFAULT_MC_CONFIG.smartMinWindows;

	const smartTriggerTokens =
		typeof pMc.smartTriggerTokens === "number"
			? pMc.smartTriggerTokens
			: typeof gMc.smartTriggerTokens === "number"
				? gMc.smartTriggerTokens
				: DEFAULT_MC_CONFIG.smartTriggerTokens;

	const expectedFutureTurns =
		typeof pMc.expectedFutureTurns === "number"
			? pMc.expectedFutureTurns
			: typeof gMc.expectedFutureTurns === "number"
				? gMc.expectedFutureTurns
				: DEFAULT_MC_CONFIG.expectedFutureTurns;

	const minNetGainTokens =
		typeof pMc.minNetGainTokens === "number"
			? pMc.minNetGainTokens
			: typeof gMc.minNetGainTokens === "number"
				? gMc.minNetGainTokens
				: DEFAULT_MC_CONFIG.minNetGainTokens;

	const customModel =
		(typeof pMc.model === "string" && pMc.model.trim()) ||
		(typeof gMc.model === "string" && gMc.model.trim()) ||
		undefined;

	return {
		enabled,
		cacheTtlMinutes: Math.max(0, rawTtl),
		keepRecentToolSteps: Math.max(2, keepRecentToolSteps),
		minToolResultChars: Math.max(1000, minToolResultChars),
		clearAtLeastTokens: Math.max(2000, clearAtLeastTokens),
		smartSelection,
		deduplicateReads,
		smartMinWindows: Math.max(1, smartMinWindows),
		smartTriggerTokens: Math.max(2000, smartTriggerTokens),
		expectedFutureTurns: Math.max(1, expectedFutureTurns),
		minNetGainTokens: Math.max(0, minNetGainTokens),
		model: customModel,
	};
}

function singleLinePreview(text: string, maxLen = 120): string {
	const cleaned = text
		.replace(/\r?\n+/g, " ↵ ")
		.replace(/\s+/g, " ")
		.trim();
	if (!cleaned) return "(empty)";
	return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function extractEntryContent(entry: SessionEntry): {
	role: string;
	toolName?: string;
	text: string;
} {
	if (entry.type === "message") {
		const msg = (entry as any).message;
		if (!msg || typeof msg !== "object") {
			return { role: "unknown", text: "" };
		}
		const role = String(msg.role ?? "unknown");
		const toolName = msg.toolName ? String(msg.toolName) : undefined;

		// Guardrail 1: Never index `session_recall` toolResults into recallable history
		// to prevent recursive "recall-of-recall" bloat.
		if (role === "toolResult" && toolName === "session_recall") {
			return { role, toolName, text: "" };
		}

		const content = msg.content;

		if (typeof content === "string") {
			return { role, toolName, text: content };
		}

		if (Array.isArray(content)) {
			const parts: string[] = [];
			const toolCalls: string[] = [];
			for (const block of content) {
				if (!block || typeof block !== "object") continue;
				if (block.type === "text" && typeof block.text === "string") {
					parts.push(block.text);
				} else if (block.type === "image") {
					parts.push(`[image: ${block.mimeType ?? "image"}]`);
				} else if (block.type === "toolCall") {
					const name = block.name ?? "tool";
					if (name === "session_recall") continue;
					let argsPreview = "";
					if (block.arguments && typeof block.arguments === "object") {
						const a = block.arguments as Record<string, unknown>;
						const keyArg = a.command ?? a.path ?? a.pattern ?? a.query ?? a.url ?? a.action ?? "";
						if (keyArg) {
							argsPreview = `(${singleLinePreview(String(keyArg), 60)})`;
						}
					}
					toolCalls.push(`[toolCall: ${name}${argsPreview}]`);
				}
			}
			const combined = [...parts, ...(toolCalls.length > 0 ? [toolCalls.join(" ")] : [])]
				.filter(Boolean)
				.join("\n");
			return { role, toolName, text: combined };
		}

		return { role, toolName, text: "" };
	}

	if (entry.type === "compaction") {
		const summary = String((entry as any).summary ?? "");
		return {
			role: "compaction_summary",
			text: summary,
		};
	}

	if (entry.type === "branch_summary") {
		const summary = String((entry as any).summary ?? "");
		return {
			role: "branch_summary",
			text: summary,
		};
	}

	if (entry.type === "custom_message") {
		const rawContent = (entry as any).content;
		const text =
			typeof rawContent === "string"
				? rawContent
				: Array.isArray(rawContent)
					? rawContent
							.filter((b: any) => b?.type === "text" && typeof b.text === "string")
							.map((b: any) => b.text)
							.join("\n")
					: "";
		return {
			role: `custom:${String((entry as any).customType ?? "message")}`,
			text,
		};
	}

	return { role: entry.type, text: "" };
}

/**
 * Restore any persisted micro-compaction edits from the current session branch so
 * resumed sessions or post-reload sessions keep the exact same pinned edits.
 */
function ensureHydratedFromBranch(branch: SessionEntry[], sessionId: string): void {
	let latestCompactionId = "none";
	for (const e of branch) {
		if (e.type === "compaction") {
			latestCompactionId = e.id;
		}
	}
	const key = `${sessionId}:${latestCompactionId}`;
	if (hydratedSessionKey === key) return;
	hydratedSessionKey = key;
	pinnedEditsByCallId.clear();

	let startIdx = 0;
	for (let i = 0; i < branch.length; i++) {
		const e = branch[i]!;
		if (e.type === "compaction") {
			startIdx = i + 1;
			const firstKeptId = (e as any).firstKeptEntryId;
			if (firstKeptId) {
				const found = branch.findIndex((b, idx) => idx <= i && b.id === firstKeptId);
				if (found >= 0) startIdx = found;
			}
		}
	}

	for (let i = startIdx; i < branch.length; i++) {
		const e = branch[i]!;
		if (e.type === "custom" && (e as any).customType === CUSTOM_MICROCOMPACT_TYPE) {
			const data = (e as any).data as PersistedMicroCompactData | undefined;
			if (data && Array.isArray(data.edits)) {
				for (const edit of data.edits) {
					if (edit && typeof edit.toolCallId === "string" && typeof edit.replacementText === "string") {
						pinnedEditsByCallId.set(edit.toolCallId, edit);
					}
				}
			}
		}
	}
}

function indexBranchEntries(
	branch: SessionEntry[],
	sessionId: string,
	sessionFile?: string,
): ParsedBranchInfo {
	ensureHydratedFromBranch(branch, sessionId);

	let latestCompactionIdx = -1;
	let latestCompactionId: string | undefined;
	let compactionCount = 0;
	let firstKeptEntryId: string | undefined;
	const microCompactedIds = new Set<string>();

	for (const edit of pinnedEditsByCallId.values()) {
		microCompactedIds.add(edit.entryId);
	}

	for (let i = 0; i < branch.length; i++) {
		const e = branch[i]!;
		if (e.type === "compaction") {
			latestCompactionIdx = i;
			latestCompactionId = e.id;
			compactionCount++;
			firstKeptEntryId = (e as any).firstKeptEntryId;
		} else if (e.type === "context_edit" && typeof (e as any).targetId === "string") {
			microCompactedIds.add((e as any).targetId);
		}
	}

	let compactedBoundaryIdx = -1;
	if (latestCompactionIdx >= 0) {
		compactedBoundaryIdx = latestCompactionIdx;
		if (firstKeptEntryId) {
			const foundIdx = branch.findIndex(
				(e, idx) => idx <= latestCompactionIdx && e.id === firstKeptEntryId,
			);
			if (foundIdx >= 0) {
				compactedBoundaryIdx = foundIdx;
			}
		}
	}

	const entries: IndexedEntry[] = [];
	let seq = 0;
	let firstKeptSeq: number | undefined;

	for (let i = 0; i < branch.length; i++) {
		const entry = branch[i]!;
		if (
			entry.type !== "message" &&
			entry.type !== "compaction" &&
			entry.type !== "branch_summary" &&
			entry.type !== "custom_message"
		) {
			continue;
		}

		const { role, toolName, text } = extractEntryContent(entry);
		if (!text.trim() && role !== "compaction_summary") {
			continue;
		}

		seq++;
		const isCompacted = compactedBoundaryIdx >= 0 && i < compactedBoundaryIdx;
		if (!isCompacted && firstKeptSeq === undefined && compactedBoundaryIdx >= 0) {
			firstKeptSeq = seq;
		}

		const lines = text.split(/\r?\n/);
		entries.push({
			seq,
			id: entry.id,
			type: entry.type,
			role,
			timestamp: entry.timestamp ?? "",
			compacted: isCompacted,
			toolName,
			text,
			lineCount: lines.length,
			charCount: text.length,
			preview: singleLinePreview(text, 120),
		});
	}

	return {
		sessionId,
		sessionFile,
		hasCompaction: latestCompactionIdx >= 0,
		latestCompactionId,
		compactionCount,
		firstKeptSeq,
		entries,
		compactedEntries: entries.filter((e) => e.compacted),
		microCompactedIds,
	};
}

function getCurrentSessionBranchInfo(ctx: ExtensionContext): ParsedBranchInfo {
	const sm = ctx.sessionManager;
	const branch = sm.getBranch();
	return indexBranchEntries(branch, sm.getSessionId(), sm.getSessionFile());
}

/**
 * Build a head+tail micro-compacted replacement with a `#seq` reference so the LLM
 * still sees the beginning and end of the output and knows how to recall the middle if needed.
 */
function buildMicroCompactedText(
	seq: number,
	entryId: string,
	toolName: string,
	rawText: string,
	hasImage: boolean,
): string {
	if (hasImage && rawText.length < 1500) {
		return [
			`${MICRO_COMPACTED_SENTINEL}(${toolName}) — #${seq} (id:${entryId}, image + ${rawText.length} chars). Base64 image payload was micro-compacted after cache expiry to save context; re-read the image file if you need to inspect it again.]`,
			rawText ? `--- Note ---\n${rawText}` : "",
		]
			.filter(Boolean)
			.join("\n");
	}

	const lines = rawText.split(/\r?\n/);
	const totalLines = lines.length;
	const totalChars = rawText.length;
	const imgNote = hasImage ? " + image" : "";

	const header = `${MICRO_COMPACTED_SENTINEL}(${toolName}) — #${seq} (id:${entryId}, ${totalLines} lines, ${totalChars.toLocaleString()} chars${imgNote}). Full verbatim output is preserved; call session_recall({ action: "read", seq: ${seq} }) if you need the omitted middle content.]`;

	if (totalLines <= HEAD_KEEP_LINES + TAIL_KEEP_LINES + 4) {
		const headSlice = rawText.slice(0, 900);
		const tailSlice = rawText.slice(-600);
		const omittedChars = Math.max(0, totalChars - headSlice.length - tailSlice.length);
		return [
			header,
			"--- Head ---",
			headSlice,
			`... [${omittedChars.toLocaleString()} chars micro-compacted to save context] ...`,
			"--- Tail ---",
			tailSlice,
		].join("\n");
	}

	const headLines = lines.slice(0, HEAD_KEEP_LINES).join("\n").slice(0, 1200);
	const tailLines = lines.slice(-TAIL_KEEP_LINES).join("\n").slice(-900);
	const omittedLines = Math.max(1, totalLines - HEAD_KEEP_LINES - TAIL_KEEP_LINES);

	return [
		header,
		`--- Head (first ${HEAD_KEEP_LINES} lines) ---`,
		headLines,
		`... [${omittedLines} lines micro-compacted to save context] ...`,
		`--- Tail (last ${TAIL_KEEP_LINES} lines) ---`,
		tailLines,
	].join("\n");
}

interface ToolCallMeta {
	toolCallId: string;
	toolName: string;
	argsSummary: string;
	readAbsPath?: string;
	readOffset?: number;
	readLimit?: number;
}

interface ActiveReadSnapshot {
	branchIdx: number;
	seq: number;
	toolCallId: string;
	absPath: string;
	rawText: string;
	startLine: number;
	endLine: number;
	isFullUnboundedRead: boolean;
	isTruncated: boolean;
}

interface CandidateWindow extends PinnedMicroEdit {
	branchIdx: number;
	savedTokens: number;
	hasImage: boolean;
	lineCount: number;
	argsSummary: string;
	headPreview: string;
	tailPreview: string;
	userTurnsAgo: number;
	stepsAgo: number;
	supersededBySeq?: number;
}

function normalizeReadPath(rawPath: unknown, cwd: string): string | undefined {
	if (typeof rawPath !== "string") return undefined;
	const trimmed = rawPath.trim().replace(/^@/, "");
	if (!trimmed) return undefined;
	return path.resolve(cwd, trimmed);
}

function getActiveStartIndex(branch: SessionEntry[]): number {
	let startIdx = 0;
	for (let i = 0; i < branch.length; i++) {
		const e = branch[i]!;
		if (e.type === "compaction") {
			startIdx = i + 1;
			const firstKeptId = (e as any).firstKeptEntryId;
			if (firstKeptId) {
				const found = branch.findIndex((b, idx) => idx <= i && b.id === firstKeptId);
				if (found >= 0) startIdx = found;
			}
		}
	}
	return startIdx;
}

function extractToolCallMetaMap(
	branch: SessionEntry[],
	startIdx: number,
	cwd: string,
): Map<string, ToolCallMeta> {
	const metaMap = new Map<string, ToolCallMeta>();
	for (let i = startIdx; i < branch.length; i++) {
		const e = branch[i]!;
		if (e.type !== "message") continue;
		const msg = (e as any).message;
		if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) continue;

		for (const block of msg.content) {
			if (!block || typeof block !== "object" || block.type !== "toolCall") continue;
			const id = typeof block.id === "string" ? block.id : "";
			if (!id) continue;
			const toolName = String(block.name ?? "tool");
			const a =
				block.arguments && typeof block.arguments === "object"
					? (block.arguments as Record<string, unknown>)
					: {};
			const rawPath = a.path ?? a.file_path;
			const keyArg =
				rawPath ?? a.command ?? a.pattern ?? a.query ?? a.url ?? a.action ?? a.code ?? "";
			const argsSummary = keyArg ? singleLinePreview(String(keyArg), 80) : "";

			let readAbsPath: string | undefined;
			let readOffset: number | undefined;
			let readLimit: number | undefined;
			if (toolName === "read") {
				readAbsPath = normalizeReadPath(rawPath, cwd);
				if (typeof a.offset === "number" && Number.isFinite(a.offset)) {
					readOffset = a.offset;
				}
				if (typeof a.limit === "number" && Number.isFinite(a.limit)) {
					readLimit = a.limit;
				}
			}

			metaMap.set(id, {
				toolCallId: id,
				toolName,
				argsSummary,
				readAbsPath,
				readOffset,
				readLimit,
			});
		}
	}
	return metaMap;
}

function extractRawToolResultText(msg: any): { rawText: string; hasImage: boolean } {
	const rawText = Array.isArray(msg?.content)
		? msg.content
				.filter((c: any) => c?.type === "text" && typeof c.text === "string")
				.map((c: any) => c.text)
				.join("\n")
		: typeof msg?.content === "string"
			? msg.content
			: "";
	const hasImage =
		Array.isArray(msg?.content) && msg.content.some((c: any) => c?.type === "image");
	return { rawText, hasImage };
}

function isReadOutputTruncated(rawText: string): boolean {
	return /\[\d+ more lines in file\. Use offset=\d+ to continue\.\]\s*$/.test(rawText);
}

/**
 * Check if an earlier uncompacted `read` toolResult in the active branch already holds
 * the EXACT same file text for `absPath`.
 * Because we compare `prevRawText === newText` verbatim, any external file edit by the user
 * produces different text and will NEVER be suppressed.
 */
function findIdenticalActiveRead(
	ctx: ExtensionContext,
	currentToolCallId: string,
	absPath: string,
	newText: string,
): { seq: number } | undefined {
	const branch = ctx.sessionManager.getBranch();
	const parsed = indexBranchEntries(
		branch,
		ctx.sessionManager.getSessionId(),
		ctx.sessionManager.getSessionFile(),
	);
	const seqById = new Map<string, number>();
	for (const item of parsed.entries) {
		seqById.set(item.id, item.seq);
	}

	const startIdx = getActiveStartIndex(branch);
	const metaMap = extractToolCallMetaMap(branch, startIdx, ctx.cwd);

	for (let i = startIdx; i < branch.length; i++) {
		const e = branch[i]!;
		if (e.type !== "message") continue;
		const msg = (e as any).message;
		if (!msg || msg.role !== "toolResult" || msg.isError) continue;
		if (String(msg.toolName ?? "") !== "read") continue;

		const callId = String(msg.toolCallId ?? "");
		if (!callId || callId === currentToolCallId) continue;
		if (pinnedEditsByCallId.has(callId)) continue;

		const meta = metaMap.get(callId);
		if (!meta?.readAbsPath || meta.readAbsPath !== absPath) continue;

		const { rawText } = extractRawToolResultText(msg);
		if (
			!rawText ||
			rawText.startsWith(MICRO_COMPACTED_SENTINEL) ||
			rawText.startsWith(UNCHANGED_READ_SENTINEL)
		) {
			continue;
		}

		if (rawText === newText) {
			return { seq: seqById.get(e.id) ?? i + 1 };
		}
	}
	return undefined;
}

/**
 * Resolve the configured lightweight model (`fastModel`) for smart workspace window selection.
 */
function resolveFastJudgeModel(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	config: MicroCompactionConfig,
): Model<Api> | undefined {
	const projectSettings = readSettingsFile(path.join(ctx.cwd, ".pi", "settings.json"));
	const globalSettings = readSettingsFile(path.join(getAgentDir(), "settings.json"));

	const rawFlagFast = pi.getFlag("fast-model");
	const rawFlagCompact = pi.getFlag("compact-model");
	const candidates = [
		config.model,
		typeof rawFlagFast === "string" ? rawFlagFast : undefined,
		typeof rawFlagCompact === "string" ? rawFlagCompact : undefined,
		process.env.PI_FAST_MODEL,
		typeof projectSettings?.fastModel === "string" ? projectSettings.fastModel : undefined,
		typeof projectSettings?.compaction?.model === "string"
			? projectSettings.compaction.model
			: undefined,
		typeof globalSettings?.fastModel === "string" ? globalSettings.fastModel : undefined,
		typeof globalSettings?.compaction?.model === "string"
			? globalSettings.compaction.model
			: undefined,
	]
		.map((s) => (typeof s === "string" ? s.trim() : ""))
		.filter(Boolean);

	if (candidates.length === 0) return undefined;

	const available = ctx.modelRegistry.getAvailable();
	const allModels = ctx.modelRegistry.getAll();
	const thinkingSuffixes = new Set([
		"off",
		"minimal",
		"low",
		"medium",
		"high",
		"xhigh",
		"max",
	]);

	for (const rawSpec of candidates) {
		let spec = rawSpec;
		const colonIdx = spec.lastIndexOf(":");
		if (colonIdx > 0 && thinkingSuffixes.has(spec.slice(colonIdx + 1).toLowerCase())) {
			spec = spec.slice(0, colonIdx);
		}

		let matched: Model<Api> | undefined;
		const slashIdx = spec.indexOf("/");
		if (slashIdx > 0) {
			const provider = spec.slice(0, slashIdx).trim();
			const modelId = spec.slice(slashIdx + 1).trim();
			matched =
				ctx.modelRegistry.find(provider, modelId) ??
				available.find(
					(m) =>
						m.provider.toLowerCase() === provider.toLowerCase() &&
						m.id.toLowerCase() === modelId.toLowerCase(),
				) ??
				allModels.find(
					(m) =>
						m.provider.toLowerCase() === provider.toLowerCase() &&
						m.id.toLowerCase() === modelId.toLowerCase(),
				) ??
				available.find(
					(m) =>
						m.provider.toLowerCase() === provider.toLowerCase() &&
						m.id.toLowerCase().endsWith(`/${modelId.toLowerCase()}`),
				);
		} else {
			const lower = spec.toLowerCase();
			matched =
				available.find((m) => m.id.toLowerCase() === lower) ??
				allModels.find((m) => m.id.toLowerCase() === lower) ??
				available.find(
					(m) =>
						m.id.toLowerCase().includes(lower) ||
						`${m.provider}/${m.id}`.toLowerCase().includes(lower),
				);
		}

		if (matched && ctx.modelRegistry.hasConfiguredAuth(matched)) {
			return matched;
		}
	}

	return undefined;
}

/**
 * Estimate active token footprint of each branch entry so Position-Aware Cache ROI knows
 * accurately how much cached prefix sits AFTER any candidate index.
 */
function computeBranchActiveTokens(branch: SessionEntry[], startIdx: number): number[] {
	const tokens = new Array<number>(branch.length).fill(0);
	for (let i = startIdx; i < branch.length; i++) {
		const e = branch[i]!;
		if (e.type === "custom" || e.type === "session_info" || e.type === "label") {
			tokens[i] = 0;
			continue;
		}
		if (e.type === "message") {
			const msg = (e as any).message;
			if (msg?.role === "toolResult" && typeof msg.toolCallId === "string") {
				const pinned = pinnedEditsByCallId.get(msg.toolCallId);
				if (pinned) {
					tokens[i] = Math.ceil(pinned.replacementText.length / 3.2);
					continue;
				}
				const { rawText, hasImage } = extractRawToolResultText(msg);
				tokens[i] =
					Math.ceil(rawText.length / 3.2) + (hasImage ? ESTIMATED_IMAGE_TOKENS : 0);
				continue;
			}
		}
		const { text } = extractEntryContent(e);
		tokens[i] = Math.ceil(text.length / 3.2);
	}
	return tokens;
}

/**
 * Position-Aware Suffix Cache ROI Optimizer.
 *
 * Folding a candidate at branch index `pos` invalidates ONLY cached tokens at `>= pos`,
 * leaving `0 .. pos - 1` 100% cache-hit intact. Thus folding near the tail costs almost
 * nothing, whereas folding at the very beginning behind 70k cached tokens incurs a steep
 * one-time cache-miss penalty.
 *
 * Scans all suffix cut points `i` over `candidatesToClose` (sorted by `branchIdx` ascending)
 * and picks the suffix `candidatesToClose.slice(bestIdx)` maximizing net equivalent input
 * token savings across `(1 + expectedFutureTurns)` requests.
 */
function optimizeSuffixCacheRoi(
	candidatesToClose: CandidateWindow[],
	entryActiveTokens: number[],
	lastCachedIdx: number,
	ctx: ExtensionContext,
	config: MicroCompactionConfig,
	options: { bypassCacheCost: boolean; hardClearThresholdTokens: number },
): {
	accepted: CandidateWindow[];
	bestNetGain: number;
	totalCandidateTokens: number;
	usedHardCap: boolean;
} {
	if (candidatesToClose.length === 0) {
		return { accepted: [], bestNetGain: 0, totalCandidateTokens: 0, usedHardCap: false };
	}

	const sorted = [...candidatesToClose].sort((a, b) => a.branchIdx - b.branchIdx);
	const totalCandidateTokens = sorted.reduce((acc, c) => acc + c.savedTokens, 0);

	if (options.bypassCacheCost || lastCachedIdx < 0) {
		return {
			accepted: sorted,
			bestNetGain: totalCandidateTokens,
			totalCandidateTokens,
			usedHardCap: false,
		};
	}

	// Derive provider cache economics from active model pricing when available
	let cacheReadRatio = 0.1;
	let cacheWriteRatio = 1.0;
	const cost = ctx.model?.cost;
	if (
		cost &&
		typeof cost.input === "number" &&
		cost.input > 0 &&
		typeof cost.cacheRead === "number" &&
		cost.cacheRead > 0 &&
		cost.cacheRead < cost.input
	) {
		cacheReadRatio = Math.min(0.5, Math.max(0.02, cost.cacheRead / cost.input));
		if (typeof cost.cacheWrite === "number" && cost.cacheWrite >= cost.input) {
			cacheWriteRatio = Math.min(1.5, cost.cacheWrite / cost.input);
		}
	}

	// Suffix sum of active cached tokens up to `lastCachedIdx`
	const suffixCachedTokens = new Array<number>(entryActiveTokens.length + 1).fill(0);
	const clampedLastCached = Math.min(lastCachedIdx, entryActiveTokens.length - 1);
	for (let idx = clampedLastCached; idx >= 0; idx--) {
		suffixCachedTokens[idx] = suffixCachedTokens[idx + 1]! + (entryActiveTokens[idx] ?? 0);
	}

	const futureTurns = config.expectedFutureTurns;
	const cachedSavedWeight = (1 + futureTurns) * cacheReadRatio;
	const uncachedSavedWeight = cacheWriteRatio + futureTurns * cacheReadRatio;
	const invalidationPenaltyWeight = Math.max(0.1, cacheWriteRatio - cacheReadRatio);

	let runningCachedSaved = 0;
	let runningUncachedSaved = 0;
	let bestNetGain = Number.NEGATIVE_INFINITY;
	let bestStartIdx = -1;

	for (let i = sorted.length - 1; i >= 0; i--) {
		const c = sorted[i]!;
		if (c.branchIdx <= clampedLastCached) {
			runningCachedSaved += c.savedTokens;
		} else {
			runningUncachedSaved += c.savedTokens;
		}

		const pos = c.branchIdx;
		const totalCachedFromPos =
			pos <= clampedLastCached ? (suffixCachedTokens[pos] ?? 0) : 0;
		const keptCachedRewritten = Math.max(0, totalCachedFromPos - runningCachedSaved);

		const netGain =
			cachedSavedWeight * runningCachedSaved +
			uncachedSavedWeight * runningUncachedSaved -
			invalidationPenaltyWeight * keptCachedRewritten;

		// Prefer higher net gain; break ties by folding more bloat (earlier `i`)
		if (netGain >= bestNetGain - 1e-6) {
			bestNetGain = netGain;
			bestStartIdx = i;
		}
	}

	if (bestStartIdx >= 0 && bestNetGain >= config.minNetGainTokens) {
		return {
			accepted: sorted.slice(bestStartIdx),
			bestNetGain: Math.round(bestNetGain),
			totalCandidateTokens,
			usedHardCap: false,
		};
	}

	// Context-rot safety valve if total stale bloat exceeds hard cap
	if (totalCandidateTokens >= options.hardClearThresholdTokens) {
		return {
			accepted: sorted,
			bestNetGain: Math.round(bestNetGain),
			totalCandidateTokens,
			usedHardCap: true,
		};
	}

	return {
		accepted: [],
		bestNetGain: Math.round(bestNetGain),
		totalCandidateTokens,
		usedHardCap: false,
	};
}

/**
 * Ask `fastModel` to inspect a compact Workspace Tab-Bar summary of open tool windows and
 * decide which windows are noisy/expired vs needed for the user's current request.
 */
export async function selectWindowsWithFastModel(
	judgeModel: Model<Api>,
	ctx: ExtensionContext,
	candidates: CandidateWindow[],
	recentUserPrompts: string[],
	latestUserPrompt: string,
	signal?: AbortSignal,
): Promise<{ closeSeqs: Set<number>; modelLabel: string } | undefined> {
	if (candidates.length === 0) {
		return { closeSeqs: new Set(), modelLabel: `${judgeModel.provider}/${judgeModel.id}` };
	}

	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), SMART_JUDGE_TIMEOUT_MS);
	const onParentAbort = () => controller.abort();
	if (signal) {
		if (signal.aborted) {
			clearTimeout(timer);
			return undefined;
		}
		signal.addEventListener("abort", onParentAbort, { once: true });
	}

	const shortModel = judgeModel.id.split("/").pop() ?? judgeModel.id;
	if ((ctx as any).hasUI !== false) {
		ctx.ui?.setWorkingMessage?.(
			`🧹 正在使用 ${shortModel} 智能整理工作区窗口 (${candidates.length} 个候选)...`,
		);
		ctx.ui?.setStatus?.("recall-smart", `🧹 整理窗口 (${shortModel})...`);
	}

	try {
		const historySection =
			recentUserPrompts.length > 0
				? recentUserPrompts
						.map((p, idx) => `  ${idx + 1}. ${singleLinePreview(p, 260)}`)
						.join("\n")
				: "  (none)";

		const windowCards = candidates.map((w) => {
			const title = w.argsSummary ? `${w.toolName}(${w.argsSummary})` : w.toolName;
			return [
				`<window seq="${w.seq}" tool="${title}" tokens="${w.savedTokens}" lines="${w.lineCount}" user_turns_ago="${w.userTurnsAgo}" tool_steps_ago="${w.stepsAgo}">`,
				`[Head] ${w.headPreview}`,
				`[Tail] ${w.tailPreview}`,
				`</window>`,
			].join("\n");
		});

		const systemPrompt = [
			"You are a fast Workspace Window Manager for a coding agent.",
			"Decide which open tool-output windows in the agent's context can be folded (closed) vs kept fully open, just like a developer periodically closing unneeded editor tabs and terminal logs.",
			"Important: Folding a window is NON-DESTRUCTIVE (it keeps head/tail lines and a `#seq` handle so the main model can recall it if unexpectedly needed).",
			"",
			"FOLD (`close`) windows that are:",
			"- Exploratory search/listing outputs (`find`, `grep`, `ls`, `web_search`, `web_fetch`, directory scans) whose target has already been located or answered.",
			"- Verbose command/build/test logs, git diffs, or resolved error traces no longer needed verbatim.",
			"- Source files from an earlier sub-task or investigation branch unrelated to the Current User Request.",
			"",
			"KEEP (`keep`) windows that are:",
			"- Core source/config/doc files the main agent is actively editing, implementing against, or directly answering about in the Current User Request (avoid forcing an immediate re-read).",
			"- Unresolved error outputs or data that the Current User Request asks to analyze.",
			"",
			'Respond with ONLY a single JSON object and no markdown prose: {"cluttered": true|false, "close": [<seq numbers>], "keep": [<seq numbers>]}',
		].join("\n");

		const userContent = [
			`Recent user prompts:\n${historySection}`,
			"",
			`Current User Request:\n${(latestUserPrompt || "(continuing current task)").slice(0, 1200)}`,
			"",
			`Open tool-output windows (${candidates.length}):`,
			windowCards.join("\n\n"),
		].join("\n");

		const level = clampThinkingLevel(judgeModel, "off");
		const response = await ctx.modelRegistry
			.streamSimple(
				judgeModel,
				{
					systemPrompt,
					messages: [
						{
							role: "user",
							content: [{ type: "text", text: userContent }],
							timestamp: Date.now(),
						},
					],
				},
				{
					...(level === "off" ? {} : { reasoning: level }),
					maxTokens: 400,
					signal: controller.signal,
				},
			)
			.result();

		if (response.stopReason === "error" || response.stopReason === "aborted") {
			return undefined;
		}

		const outText = Array.isArray(response.content)
			? response.content
					.filter((b: any) => b?.type === "text" && typeof b.text === "string")
					.map((b: any) => b.text)
					.join("\n")
			: "";

		const jsonMatch = outText.match(/\{[\s\S]*\}/);
		if (!jsonMatch) return undefined;

		const parsed = JSON.parse(jsonMatch[0]);
		const validSeqs = new Set(candidates.map((c) => c.seq));
		const closeSeqs = new Set<number>();

		if (Array.isArray(parsed?.close)) {
			for (const item of parsed.close) {
				const num = Number(item);
				if (Number.isInteger(num) && validSeqs.has(num)) {
					closeSeqs.add(num);
				}
			}
		}

		return {
			closeSeqs,
			modelLabel: `${judgeModel.provider}/${judgeModel.id}`,
		};
	} catch {
		return undefined;
	} finally {
		clearTimeout(timer);
		if (signal) {
			signal.removeEventListener("abort", onParentAbort);
		}
		if ((ctx as any).hasUI !== false) {
			ctx.ui?.setWorkingMessage?.();
			ctx.ui?.setStatus?.("recall-smart", undefined);
		}
	}
}

/**
 * Evaluate and stage Smart Cache-Aware Micro-Compaction candidates.
 *
 * Modes:
 * - `"user_turn"`: Fired in `context` (after `agent_start` spinner is already active!) whenever
 *   a new `role: "user"` message enters the branch (covers idle prompts, mid-run `steer`, and `followUp`).
 * - `"mid_turn"`: Zero-latency safety check during tool loops (no `fastModel` call).
 * - `"manual"`: `/recall compact` (uses `fastModel` if available, bypasses cache cost).
 * - `"manual_all"`: `/recall compact all` (folds every eligible candidate unconditionally).
 */
async function evaluateAndStageMicroCompaction(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	config: MicroCompactionConfig,
	options: {
		mode: "user_turn" | "mid_turn" | "manual" | "manual_all";
		latestUserPrompt?: string;
		signal?: AbortSignal;
	},
): Promise<{
	triggered: boolean;
	reason?: string;
	count: number;
	keptCount: number;
	savedChars: number;
	savedTokensApprox: number;
	gapMinutes: number;
}> {
	const { mode } = options;
	const isManual = mode === "manual" || mode === "manual_all";
	if (!config.enabled && !isManual) {
		return {
			triggered: false,
			count: 0,
			keptCount: 0,
			savedChars: 0,
			savedTokensApprox: 0,
			gapMinutes: 0,
		};
	}

	const branch = ctx.sessionManager.getBranch();
	const parsed = indexBranchEntries(
		branch,
		ctx.sessionManager.getSessionId(),
		ctx.sessionManager.getSessionFile(),
	);
	const seqById = new Map<string, number>();
	for (const item of parsed.entries) {
		seqById.set(item.id, item.seq);
	}

	const startIdx = getActiveStartIndex(branch);
	const toolMetaMap = extractToolCallMetaMap(branch, startIdx, ctx.cwd);

	// Find latest completed assistant step (defines the server-side cached prefix boundary)
	let lastAssistantIdx = -1;
	let lastAssistantTimestampMs = 0;
	for (let i = branch.length - 1; i >= startIdx; i--) {
		const e = branch[i]!;
		if (e.type === "message") {
			const msg = (e as any).message;
			if (
				msg?.role === "assistant" &&
				msg.stopReason !== "error" &&
				msg.stopReason !== "aborted"
			) {
				if (lastAssistantIdx < 0) {
					lastAssistantIdx = i;
				}
				const msgTs = msg.timestamp;
				const entryTs = e.timestamp ? new Date(e.timestamp).getTime() : 0;
				const ts = typeof msgTs === "number" && msgTs > 0 ? msgTs : entryTs;
				if (ts > 0) {
					lastAssistantTimestampMs = ts;
					break;
				}
			}
		}
	}

	const gapMinutes =
		lastAssistantTimestampMs > 0 ? (Date.now() - lastAssistantTimestampMs) / 60000 : 0;

	// Count assistant steps and user turns AFTER each branch index.
	// Since evaluation runs in `context`, the latest user prompt is already appended to `branch`.
	const assistantStepsAfter = new Array<number>(branch.length).fill(0);
	const userTurnsAfter = new Array<number>(branch.length).fill(0);
	let seenAssistantSteps = 0;
	let seenUserTurns = 0;
	for (let i = branch.length - 1; i >= startIdx; i--) {
		assistantStepsAfter[i] = seenAssistantSteps;
		userTurnsAfter[i] = seenUserTurns;
		const e = branch[i]!;
		if (e.type === "message") {
			const role = (e as any).message?.role;
			if (role === "assistant") seenAssistantSteps++;
			else if (role === "user") seenUserTurns++;
		}
	}

	// Collect all active (uncompacted) `read` snapshots to detect deterministically superseded old reads
	const activeReads: ActiveReadSnapshot[] = [];
	const recentUserPrompts: string[] = [];
	for (let i = startIdx; i < branch.length; i++) {
		const e = branch[i]!;
		if (e.type !== "message") continue;
		const msg = (e as any).message;
		if (!msg) continue;

		if (msg.role === "user") {
			const { text } = extractEntryContent(e);
			if (text.trim()) recentUserPrompts.push(text.trim());
			continue;
		}

		if (msg.role === "toolResult" && !msg.isError && String(msg.toolName ?? "") === "read") {
			const callId = String(msg.toolCallId ?? "");
			if (!callId || pinnedEditsByCallId.has(callId) || parsed.microCompactedIds.has(e.id)) {
				continue;
			}
			const meta = toolMetaMap.get(callId);
			if (!meta?.readAbsPath) continue;
			const { rawText } = extractRawToolResultText(msg);
			if (
				!rawText ||
				rawText.startsWith(MICRO_COMPACTED_SENTINEL) ||
				rawText.startsWith(UNCHANGED_READ_SENTINEL)
			) {
				continue;
			}
			const isTruncated = isReadOutputTruncated(rawText);
			const hasRange = meta.readOffset !== undefined || meta.readLimit !== undefined;
			const startLine = Math.max(1, Math.floor(Number(meta.readOffset) || 1));
			const lineCount = rawText.split(/\r?\n/).length;
			activeReads.push({
				branchIdx: i,
				seq: seqById.get(e.id) ?? i + 1,
				toolCallId: callId,
				absPath: meta.readAbsPath,
				rawText,
				startLine,
				endLine: startLine + Math.max(0, lineCount - 1),
				isFullUnboundedRead: !hasRange && !isTruncated,
				isTruncated,
			});
		}
	}

	// Collect eligible open candidate windows
	const allCandidates: CandidateWindow[] = [];
	for (let i = startIdx; i < branch.length; i++) {
		const minStepsToKeep =
			isManual || userTurnsAfter[i]! > 0 ? 1 : config.keepRecentToolSteps;
		if (assistantStepsAfter[i]! < minStepsToKeep) {
			continue;
		}

		const e = branch[i]!;
		if (e.type !== "message") continue;
		if (parsed.microCompactedIds.has(e.id)) continue;

		const msg = (e as any).message;
		if (!msg || msg.role !== "toolResult" || msg.isError) continue;
		const toolCallId = String(msg.toolCallId ?? "");
		const toolName = String(msg.toolName ?? "tool");
		if (!toolCallId || pinnedEditsByCallId.has(toolCallId)) continue;
		if (toolName === "memory" || toolName === "todo" || toolName === "session_recall") {
			continue;
		}

		const { rawText, hasImage } = extractRawToolResultText(msg);
		if (
			rawText.startsWith(MICRO_COMPACTED_SENTINEL) ||
			rawText.startsWith(UNCHANGED_READ_SENTINEL)
		) {
			continue;
		}
		if (!hasImage && rawText.length < config.minToolResultChars) continue;

		const seq = seqById.get(e.id) ?? i + 1;
		const replacementText = buildMicroCompactedText(seq, e.id, toolName, rawText, hasImage);
		const savedChars = Math.max(0, rawText.length - replacementText.length);
		if (!hasImage && savedChars < 800) continue;

		const savedTokens =
			Math.round(savedChars / 3.2) + (hasImage ? ESTIMATED_IMAGE_TOKENS : 0);
		const lines = rawText ? rawText.split(/\r?\n/) : [];
		const meta = toolMetaMap.get(toolCallId);

		// Check if this `read` snapshot was later superseded by a fresh `read` of the same file
		let supersededBySeq: number | undefined;
		if (toolName === "read" && meta?.readAbsPath) {
			const selfSnap = activeReads.find((r) => r.toolCallId === toolCallId);
			for (const newer of activeReads) {
				if (newer.branchIdx <= i || newer.absPath !== meta.readAbsPath) continue;
				if (
					newer.isFullUnboundedRead ||
					(!newer.isTruncated &&
						selfSnap &&
						!selfSnap.isTruncated &&
						newer.startLine <= selfSnap.startLine &&
						newer.endLine >= selfSnap.endLine)
				) {
					supersededBySeq = newer.seq;
				}
			}
		}

		allCandidates.push({
			entryId: e.id,
			toolCallId,
			toolName,
			seq,
			savedChars,
			replacementText,
			branchIdx: i,
			savedTokens,
			hasImage,
			lineCount: lines.length,
			argsSummary: meta?.argsSummary ?? "",
			headPreview: singleLinePreview(lines.slice(0, 8).join("\n"), 420),
			tailPreview: singleLinePreview(lines.slice(-6).join("\n"), 320),
			userTurnsAgo: userTurnsAfter[i]!,
			stepsAgo: assistantStepsAfter[i]!,
			supersededBySeq,
		});
	}

	if (allCandidates.length === 0) {
		return {
			triggered: false,
			count: 0,
			keptCount: 0,
			savedChars: 0,
			savedTokensApprox: 0,
			gapMinutes,
		};
	}

	const cacheExpired =
		mode === "user_turn" &&
		config.cacheTtlMinutes > 0 &&
		gapMinutes >= config.cacheTtlMinutes;
	const bypassCacheCost = isManual || cacheExpired;
	const lastCachedIdx = bypassCacheCost ? -1 : lastAssistantIdx;
	const hardClearThresholdTokens =
		mode === "mid_turn" ? config.clearAtLeastTokens * 2 : config.clearAtLeastTokens;
	const entryActiveTokens = computeBranchActiveTokens(branch, startIdx);

	// Optimistic upper-bound precheck while cache is hot:
	// If even closing 100% of candidates cannot beat Position-Aware Cache ROI (or hard cap),
	// skip calling `fastModel` altogether (saves latency & cost).
	if (!bypassCacheCost) {
		const upperBound = optimizeSuffixCacheRoi(
			allCandidates,
			entryActiveTokens,
			lastCachedIdx,
			ctx,
			config,
			{ bypassCacheCost: false, hardClearThresholdTokens },
		);
		if (upperBound.accepted.length === 0) {
			return {
				triggered: false,
				count: 0,
				keptCount: allCandidates.length,
				savedChars: 0,
				savedTokensApprox: 0,
				gapMinutes,
			};
		}
	}

	// Step 1 (Semantic Layer): Decide which candidate windows SHOULD close
	const supersededCandidates = allCandidates.filter((c) => c.supersededBySeq !== undefined);
	const semanticPool = allCandidates.filter((c) => c.supersededBySeq === undefined);
	const unseenSemanticCount = semanticPool.filter(
		(c) => !judgedKeptCallIds.has(c.toolCallId),
	).length;
	const totalCandidateTokens = allCandidates.reduce((s, c) => s + c.savedTokens, 0);

	// Avoid re-calling `fastModel` on consecutive pure-text turns when ZERO new candidate windows
	// have appeared since the last `fastModel` judgment (unless cache TTL expired or manual `/recall compact`).
	const hasFreshClutter = bypassCacheCost || unseenSemanticCount > 0;

	const canCallFastModel =
		config.smartSelection &&
		mode !== "mid_turn" &&
		mode !== "manual_all" &&
		semanticPool.length > 0 &&
		hasFreshClutter &&
		(bypassCacheCost ||
			allCandidates.length >= config.smartMinWindows ||
			totalCandidateTokens >= config.smartTriggerTokens);

	let desiredClose: CandidateWindow[] = [];
	let judgeModelLabel: string | undefined;

	if (mode === "manual_all") {
		desiredClose = allCandidates;
	} else if (canCallFastModel) {
		const judgeModel = resolveFastJudgeModel(pi, ctx, config);
		if (judgeModel) {
			const promptForJudge =
				options.latestUserPrompt ??
				recentUserPrompts[recentUserPrompts.length - 1] ??
				"";
			const priorPrompts =
				mode === "manual"
					? recentUserPrompts.slice(-4)
					: recentUserPrompts.slice(-5, -1);

			const judged = await selectWindowsWithFastModel(
				judgeModel,
				ctx,
				semanticPool,
				priorPrompts,
				promptForJudge,
				options.signal,
			);
			if (judged) {
				judgeModelLabel = judged.modelLabel;
				for (const c of semanticPool) {
					if (!judged.closeSeqs.has(c.seq)) {
						judgedKeptCallIds.add(c.toolCallId);
					} else {
						judgedKeptCallIds.delete(c.toolCallId);
					}
				}
				desiredClose = [
					...supersededCandidates,
					...semanticPool.filter((c) => judged.closeSeqs.has(c.seq)),
				];
			} else {
				// Fallback if fastModel timed out or errored
				desiredClose =
					bypassCacheCost || totalCandidateTokens >= hardClearThresholdTokens
						? allCandidates
						: supersededCandidates;
			}
		} else {
			// No `fastModel` configured -> rule-based fallback
			desiredClose =
				bypassCacheCost || totalCandidateTokens >= config.clearAtLeastTokens
					? allCandidates
					: supersededCandidates;
		}
	} else {
		// `mid_turn` or smartSelection disabled or below clutter wake threshold
		desiredClose =
			!config.smartSelection || totalCandidateTokens >= hardClearThresholdTokens
				? allCandidates
				: supersededCandidates;
	}

	if (desiredClose.length === 0) {
		return {
			triggered: false,
			count: 0,
			keptCount: allCandidates.length,
			savedChars: 0,
			savedTokensApprox: 0,
			gapMinutes,
		};
	}

	// Step 2 (Cache Economics Layer): Apply Position-Aware Suffix Cache ROI
	const roi = optimizeSuffixCacheRoi(
		desiredClose,
		entryActiveTokens,
		lastCachedIdx,
		ctx,
		config,
		{ bypassCacheCost, hardClearThresholdTokens },
	);

	if (roi.accepted.length === 0) {
		return {
			triggered: false,
			count: 0,
			keptCount: allCandidates.length,
			savedChars: 0,
			savedTokensApprox: 0,
			gapMinutes,
		};
	}

	let savedChars = 0;
	let savedTokensApprox = 0;
	const editsToPersist: PinnedMicroEdit[] = [];

	for (const c of roi.accepted) {
		const edit: PinnedMicroEdit = {
			entryId: c.entryId,
			toolCallId: c.toolCallId,
			toolName: c.toolName,
			seq: c.seq,
			savedChars: c.savedChars,
			replacementText: c.replacementText,
		};
		pinnedEditsByCallId.set(edit.toolCallId, edit);
		editsToPersist.push(edit);
		savedChars += c.savedChars;
		savedTokensApprox += c.savedTokens;
	}

	// Persist in a `custom` entry (`session_recall_microcompact`) so:
	// 1. It survives `/reload` and `--continue` / `/resume`
	// 2. Unlike `context_edit` appended at `agent_before_settle`, a `custom` entry does NOT
	//    invalidate `usageEntryIndex` in Pi's `estimateProjectedContextTokens()`, so the footer
	//    ALWAYS displays the real LLM API `usage.totalTokens` without jumping to `chars/4` (100k) and back!
	pi.appendEntry<PersistedMicroCompactData>(CUSTOM_MICROCOMPACT_TYPE, {
		edits: editsToPersist,
	});

	const keptCount = Math.max(0, allCandidates.length - roi.accepted.length);
	const smartTag = judgeModelLabel ? `smart:${judgeModelLabel.split("/").pop()}` : "rule";
	const reason = isManual
		? `manual (${smartTag})`
		: cacheExpired
			? `cache_ttl_expired (${gapMinutes.toFixed(1)}m >= ${config.cacheTtlMinutes}m, ${smartTag})`
			: roi.usedHardCap
				? `context_rot_cap (~${savedTokensApprox.toLocaleString()}t, ${smartTag})`
				: `position_roi (+${roi.bestNetGain.toLocaleString()} net tokens, ${smartTag})`;

	return {
		triggered: true,
		reason,
		count: editsToPersist.length,
		keptCount,
		savedChars,
		savedTokensApprox,
		gapMinutes,
	};
}

/**
 * Fast inspection of recent project session `.jsonl` files in the current session directory.
 */
function listRecentProjectSessions(
	ctx: ExtensionContext,
	limit = 10,
	excludeCurrent = true,
): RecentSessionSummary[] {
	const sm = ctx.sessionManager;
	const sessionDir = sm.getSessionDir();
	const currentSessionId = sm.getSessionId();
	const currentSessionFile = sm.getSessionFile();

	if (!sessionDir || !fs.existsSync(sessionDir)) {
		return [];
	}

	let files: Array<{ filePath: string; mtimeMs: number }> = [];
	try {
		files = fs
			.readdirSync(sessionDir)
			.filter((f) => f.endsWith(".jsonl"))
			.map((f) => {
				const filePath = path.join(sessionDir, f);
				try {
					const st = fs.statSync(filePath);
					return { filePath, mtimeMs: st.mtimeMs };
				} catch {
					return null;
				}
			})
			.filter((x): x is { filePath: string; mtimeMs: number } => x !== null)
			.sort((a, b) => b.mtimeMs - a.mtimeMs);
	} catch {
		return [];
	}

	const results: RecentSessionSummary[] = [];
	for (const { filePath, mtimeMs } of files) {
		if (results.length >= limit) break;
		if (excludeCurrent && currentSessionFile && path.resolve(filePath) === path.resolve(currentSessionFile)) {
			continue;
		}

		try {
			const raw = fs.readFileSync(filePath, "utf-8");
			const lines = raw.split(/\r?\n/).filter(Boolean);
			if (lines.length <= 1) continue;

			const header = JSON.parse(lines[0]!);
			if (header?.type !== "session") continue;
			const id = String(header.id ?? path.basename(filePath, ".jsonl"));
			if (excludeCurrent && id === currentSessionId) continue;

			let messageCount = 0;
			let name: string | undefined;
			let firstUserPreview = "";
			let lastUserPreview = "";
			let lastAssistantPreview = "";

			for (let i = 1; i < lines.length; i++) {
				let entry: any;
				try {
					entry = JSON.parse(lines[i]!);
				} catch {
					continue;
				}
				if (entry.type === "session_info" && entry.name) {
					name = String(entry.name).trim() || undefined;
				}
				if (entry.type !== "message" || !entry.message) continue;
				const role = entry.message.role;
				if (role !== "user" && role !== "assistant") continue;

				const { text } = extractEntryContent(entry as SessionEntry);
				if (!text.trim()) continue;
				messageCount++;

				if (role === "user") {
					if (!firstUserPreview) {
						firstUserPreview = singleLinePreview(text, 110);
					}
					lastUserPreview = singleLinePreview(text, 110);
				} else if (role === "assistant") {
					lastAssistantPreview = singleLinePreview(text, 120);
				}
			}

			if (messageCount === 0) continue;

			results.push({
				id,
				filePath,
				modified: new Date(mtimeMs),
				messageCount,
				name,
				firstUserPreview: firstUserPreview || "(no user prompt)",
				lastUserPreview: lastUserPreview || firstUserPreview || "(no user prompt)",
				lastAssistantPreview: lastAssistantPreview || "(no assistant reply)",
			});
		} catch {
			continue;
		}
	}

	return results;
}

function loadTargetSessionBranch(
	ctx: ExtensionContext,
	sessionIdOrAlias?: string,
): { info?: ParsedBranchInfo; error?: string } {
	if (
		!sessionIdOrAlias ||
		sessionIdOrAlias === "current" ||
		sessionIdOrAlias === ctx.sessionManager.getSessionId()
	) {
		return { info: getCurrentSessionBranchInfo(ctx) };
	}

	const recent = listRecentProjectSessions(ctx, 50, false);
	const currentId = ctx.sessionManager.getSessionId();
	const nonCurrent = recent.filter((s) => s.id !== currentId);

	let targetSummary: RecentSessionSummary | undefined;
	const normalized = sessionIdOrAlias.trim().toLowerCase();

	if (normalized === "previous" || normalized === "latest" || normalized === "last") {
		targetSummary = nonCurrent[0];
		if (!targetSummary) {
			return { error: "同项目下没有找到更早的历史会话。" };
		}
	} else {
		targetSummary =
			recent.find((s) => s.id.toLowerCase() === normalized) ??
			recent.find((s) => s.id.toLowerCase().startsWith(normalized)) ??
			recent.find((s) => path.basename(s.filePath).toLowerCase().includes(normalized));
	}

	if (!targetSummary) {
		return {
			error: `未找到会话 "${sessionIdOrAlias}"。请先使用 action: "list_sessions" 查看可用会话 ID。`,
		};
	}

	try {
		const sm = SessionManager.open(targetSummary.filePath, ctx.sessionManager.getSessionDir(), ctx.cwd);
		const branch = sm.getBranch();
		return {
			info: indexBranchEntries(branch, targetSummary.id, targetSummary.filePath),
		};
	} catch (err) {
		return {
			error: `读取历史会话失败: ${err instanceof Error ? err.message : String(err)}`,
		};
	}
}

function formatRoleLabel(entry: IndexedEntry): string {
	if (entry.role === "toolResult") {
		return entry.toolName ? `toolResult(${entry.toolName})` : "toolResult";
	}
	return entry.role;
}

function formatStaticTime(date: Date): string {
	return date.toISOString().slice(0, 16).replace("T", " ");
}

function formatRelativeTime(date: Date): string {
	const diffMs = Date.now() - date.getTime();
	const diffMin = Math.max(0, Math.floor(diffMs / 60000));
	if (diffMin < 1) return "刚刚";
	if (diffMin < 60) return `${diffMin} 分钟前`;
	const diffHours = Math.floor(diffMin / 60);
	if (diffHours < 24) return `${diffHours} 小时前`;
	const diffDays = Math.floor(diffHours / 24);
	return `${diffDays} 天前 (${date.toISOString().slice(0, 10)})`;
}

function buildRecallSignature(params: Record<string, unknown>): string {
	return JSON.stringify({
		action: params.action ?? "read",
		scope: params.scope ?? "",
		session_id: params.session_id ?? "current",
		query: params.query ?? "",
		seq: params.seq ?? "",
		start_seq: params.start_seq ?? "",
		end_seq: params.end_seq ?? "",
		entry_id: params.entry_id ?? "",
		offset: params.offset ?? 0,
	});
}

function hasIdenticalRecallInActiveBranch(
	ctx: ExtensionContext,
	currentToolCallId: string,
	targetSig: string,
): boolean {
	const branch = ctx.sessionManager.getBranch();
	let startIdx = 0;
	for (let i = 0; i < branch.length; i++) {
		const e = branch[i]!;
		if (e.type === "compaction") {
			startIdx = i + 1;
			const firstKeptId = (e as any).firstKeptEntryId;
			if (firstKeptId) {
				const found = branch.findIndex((b, idx) => idx <= i && b.id === firstKeptId);
				if (found >= 0) startIdx = found;
			}
		}
	}

	const matchingCallIds = new Set<string>();
	for (let i = startIdx; i < branch.length; i++) {
		const e = branch[i]!;
		if (e.type !== "message") continue;
		const msg = (e as any).message;
		if (msg?.role === "assistant" && Array.isArray(msg.content)) {
			for (const block of msg.content) {
				if (
					block?.type === "toolCall" &&
					block.name === "session_recall" &&
					typeof block.id === "string" &&
					block.id !== currentToolCallId
				) {
					const sig = buildRecallSignature((block.arguments ?? {}) as Record<string, unknown>);
					if (sig === targetSig) {
						matchingCallIds.add(block.id);
					}
				}
			}
		} else if (
			msg?.role === "toolResult" &&
			msg.toolName === "session_recall" &&
			!msg.isError &&
			typeof msg.toolCallId === "string" &&
			matchingCallIds.has(msg.toolCallId)
		) {
			return true;
		}
	}
	return false;
}

export default function sessionRecallExtension(pi: ExtensionAPI): void {
	// 1. Register the `session_recall` tool for the LLM
	pi.registerTool({
		name: "session_recall",
		label: "Session Recall",
		description:
			"Recall or search raw conversation history that was compacted away or micro-compacted in the current session, or inspect/search previous sessions in the same project directory. " +
			"Use this tool ONLY when: (1) the user asks about specific details, logs, numbers, errors, or code from earlier in the conversation that were omitted from <summary> or micro-compacted tool outputs; " +
			"or (2) the user says 'continue previous work' / references a past conversation in the same project. " +
			"Do NOT call this tool repeatedly for the same entry once retrieved.",
		promptSnippet:
			"Search or read compacted/micro-compacted history from the current session or previous sessions in the same project",
		promptGuidelines: [
			"When the current session has been compacted (or an older tool output shows `[Micro-compacted toolResult ... #seq]`) and you need the exact original lines, call `session_recall` (`action: \"read\"`, `seq: N` or `action: \"search\"`) instead of guessing.",
			"When starting a new session and the user asks to continue previous work or references an earlier session in this project, call `session_recall` with `session_id: \"previous\"` (or `action: \"list_sessions\"` / `action: \"search\"` with `scope: \"project\"`).",
			"To save context tokens, prefer `action: \"search\"` first to pinpoint the `#seq` number, then `action: \"read\"` only that specific `#seq`. Never re-read the same `#seq` if its content is already in active context.",
		],
		parameters: Type.Object({
			action: Type.Enum(["outline", "search", "read", "list_sessions"] as const, {
				type: "string",
				description:
					"Operation: 'outline' (list message timeline #1..#N), 'search' (keyword/regex search across messages), 'read' (read full raw text of message #seq), or 'list_sessions' (list recent sessions in this project)",
			}),
			scope: Type.Optional(
				Type.Enum(["compacted", "current", "project"] as const, {
					type: "string",
					description:
						"Search/outline scope: 'compacted' (only compacted-away entries in current session), 'current' (entire current session), or 'project' (across all sessions in this project directory). Default: 'compacted' if current session is compacted, otherwise 'current'.",
				}),
			),
			session_id: Type.Optional(
				Type.String({
					description:
						"Target session ID (or prefix), or 'previous' for the most recent previous session in this project. Defaults to 'current'.",
				}),
			),
			query: Type.Optional(
				Type.String({
					description: "Search keyword or regular expression (required for action='search').",
				}),
			),
			seq: Type.Optional(
				Type.Number({
					description: "1-based message sequence number (#seq) to read (for action='read').",
				}),
			),
			start_seq: Type.Optional(
				Type.Number({
					description: "Start message sequence number (#seq, inclusive) for range read or outline.",
				}),
			),
			end_seq: Type.Optional(
				Type.Number({
					description: "End message sequence number (#seq, inclusive) for range read or outline.",
				}),
			),
			entry_id: Type.Optional(
				Type.String({
					description: "Specific entry ID to read (alternative to seq for action='read').",
				}),
			),
			offset: Type.Optional(
				Type.Number({
					description: "Character offset when reading a very large single message (default: 0).",
				}),
			),
			max_chars: Type.Optional(
				Type.Number({
					description: `Maximum characters to return for action='read' (default: ${MAX_READ_CHARS_DEFAULT}, max: ${MAX_READ_CHARS_LIMIT}).`,
				}),
			),
		}),

		async execute(toolCallId, params, _signal, _onUpdate, ctx) {
			const action = params.action;
			const callSig = buildRecallSignature(params as Record<string, unknown>);

			if (hasIdenticalRecallInActiveBranch(ctx, toolCallId, callSig)) {
				return {
					content: [
						{
							type: "text",
							text: `[Already recalled in active context: identical session_recall(${action}) result is already present in an earlier toolResult above. Use that existing content directly.]`,
						},
					],
					details: { action, deduplicated: true },
				};
			}

			// ── Action 1: list_sessions ──────────────────────────────────────────
			if (action === "list_sessions") {
				const currentInfo = getCurrentSessionBranchInfo(ctx);
				const sessions = listRecentProjectSessions(ctx, 15, true);
				const lines: string[] = [];

				lines.push(
					`Current Session: ${currentInfo.sessionId} (${currentInfo.entries.length} entries, compacted: ${currentInfo.compactedEntries.length}, micro-compacted tools: ${currentInfo.microCompactedIds.size})`,
				);
				if (sessions.length === 0) {
					lines.push("\nNo other historical sessions found in this project directory.");
				} else {
					lines.push(`\nRecent Historical Sessions in Project (${ctx.cwd}):`);
					sessions.forEach((s, idx) => {
						const tag = idx === 0 ? " [previous / latest]" : "";
						const title = s.name ? ` "${s.name}"` : "";
						lines.push(
							`\n${idx + 1}. Session ID: ${s.id}${tag}${title} (${formatRelativeTime(s.modified)}, ${s.messageCount} msgs)`,
						);
						lines.push(`   - First user prompt: ${s.firstUserPreview}`);
						if (s.lastUserPreview !== s.firstUserPreview) {
							lines.push(`   - Last user prompt : ${s.lastUserPreview}`);
						}
						lines.push(`   - Last assistant   : ${s.lastAssistantPreview}`);
					});
					lines.push(
						`\nTip: Call session_recall with action="outline" or action="read" and session_id="previous" (or a Session ID prefix) to inspect a session.`,
					);
				}

				return {
					content: [{ type: "text", text: lines.join("\n") }],
					details: { action, count: sessions.length },
				};
			}

			// ── Action 2: outline ────────────────────────────────────────────────
			if (action === "outline") {
				const target = loadTargetSessionBranch(ctx, params.session_id);
				if (target.error || !target.info) {
					return {
						content: [{ type: "text", text: target.error ?? "Failed to load session." }],
						details: { action, error: true },
					};
				}

				const info = target.info;
				const isExternalSession =
					Boolean(params.session_id) &&
					params.session_id !== "current" &&
					info.sessionId !== ctx.sessionManager.getSessionId();

				const effectiveScope =
					params.scope ??
					(isExternalSession ? "current" : info.compactedEntries.length > 0 ? "compacted" : "current");

				let sourceEntries =
					effectiveScope === "compacted" && info.compactedEntries.length > 0
						? info.compactedEntries
						: info.entries;

				if (params.start_seq !== undefined || params.end_seq !== undefined) {
					const start = params.start_seq ?? 1;
					const end = params.end_seq ?? Number.MAX_SAFE_INTEGER;
					sourceEntries = info.entries.filter((e) => e.seq >= start && e.seq <= end);
				}

				const lines: string[] = [];
				lines.push(
					`Session ${info.sessionId} Outline (showing ${sourceEntries.length} of ${info.entries.length} entries, compacted: ${info.compactedEntries.length}):`,
				);

				for (const e of sourceEntries) {
					const stateBadge = e.compacted
						? "[compacted]"
						: info.microCompactedIds.has(e.id)
							? "[micro-compacted]"
							: "[active]";
					const timeShort = e.timestamp ? e.timestamp.slice(11, 19) : "";
					lines.push(
						`#${e.seq} (id:${e.id}) ${stateBadge} ${timeShort} [${formatRoleLabel(e)}] (${e.lineCount}L, ${e.charCount}c): ${e.preview}`,
					);
				}

				lines.push(
					`\nTip: Use session_recall({ action: "read", session_id: "${info.sessionId}", seq: N }) or start_seq/end_seq to read full content.`,
				);

				return {
					content: [{ type: "text", text: lines.join("\n") }],
					details: { action, sessionId: info.sessionId, count: sourceEntries.length },
				};
			}

			// ── Action 3: search ─────────────────────────────────────────────────
			if (action === "search") {
				const rawQuery = (params.query ?? "").trim();
				if (!rawQuery) {
					return {
						content: [{ type: "text", text: "Error: 'query' parameter is required for action='search'." }],
						details: { action, error: true },
					};
				}

				let regex: RegExp;
				try {
					regex = new RegExp(rawQuery, "i");
				} catch {
					const escaped = rawQuery.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
					regex = new RegExp(escaped, "i");
				}

				if (params.scope === "project" && !params.session_id) {
					const currentInfo = getCurrentSessionBranchInfo(ctx);
					const recentSessions = listRecentProjectSessions(ctx, 20, true);
					const matches: string[] = [];

					const searchInSession = (info: ParsedBranchInfo, label: string) => {
						for (const e of info.entries) {
							if (!regex.test(e.text)) continue;
							const matchedLines = e.text
								.split(/\r?\n/)
								.filter((l) => regex.test(l))
								.slice(0, 3)
								.map((l) => `      > ${singleLinePreview(l, 140)}`);
							matches.push(
								`- [${label}] #${e.seq} (id:${e.id}) [${formatRoleLabel(e)}] (${e.lineCount}L, ${e.charCount}c):\n${matchedLines.join("\n")}`,
							);
							if (matches.length >= 30) break;
						}
					};

					searchInSession(currentInfo, `current:${currentInfo.sessionId.slice(0, 8)}`);
					for (const s of recentSessions) {
						if (matches.length >= 30) break;
						const loaded = loadTargetSessionBranch(ctx, s.id);
						if (loaded.info) {
							searchInSession(
								loaded.info,
								`session:${s.id.slice(0, 8)} (${formatStaticTime(s.modified)})`,
							);
						}
					}

					const out =
						matches.length > 0
							? `Found ${matches.length} matching entries across project sessions for /${rawQuery}/i:\n\n${matches.join("\n\n")}`
							: `No matches found for "${rawQuery}" across project sessions.`;
					return {
						content: [{ type: "text", text: out }],
						details: { action, query: rawQuery, matches: matches.length },
					};
				}

				const target = loadTargetSessionBranch(ctx, params.session_id);
				if (target.error || !target.info) {
					return {
						content: [{ type: "text", text: target.error ?? "Failed to load session." }],
						details: { action, error: true },
					};
				}

				const info = target.info;
				const searchPool =
					params.scope === "compacted" && info.compactedEntries.length > 0
						? info.compactedEntries
						: info.entries;

				const matches: string[] = [];
				for (const e of searchPool) {
					if (!regex.test(e.text)) continue;
					const lines = e.text.split(/\r?\n/);
					const snippets: string[] = [];
					for (let i = 0; i < lines.length; i++) {
						if (regex.test(lines[i]!)) {
							snippets.push(`    L${i + 1}: ${singleLinePreview(lines[i]!, 150)}`);
							if (snippets.length >= 5) break;
						}
					}
					const badge = e.compacted
						? "[compacted]"
						: info.microCompactedIds.has(e.id)
							? "[micro-compacted]"
							: "[active]";
					matches.push(
						`#${e.seq} (id:${e.id}) ${badge} [${formatRoleLabel(e)}] (${e.lineCount}L, ${e.charCount}c):\n${snippets.join("\n")}`,
					);
					if (matches.length >= 25) break;
				}

				if (matches.length === 0 && searchPool !== info.entries) {
					for (const e of info.entries) {
						if (!regex.test(e.text)) continue;
						matches.push(
							`#${e.seq} (id:${e.id}) [active] [${formatRoleLabel(e)}]: ${e.preview}`,
						);
					}
				}

				const out =
					matches.length > 0
						? `Search results in session ${info.sessionId} for /${rawQuery}/i (${matches.length} matches):\n\n${matches.join("\n\n")}\n\nTip: Call session_recall({ action: "read", session_id: "${info.sessionId}", seq: N }) to read the full message.`
						: `No matches found for "${rawQuery}" in session ${info.sessionId}.`;

				return {
					content: [{ type: "text", text: out }],
					details: { action, query: rawQuery, matches: matches.length },
				};
			}

			// ── Action 4: read ───────────────────────────────────────────────────
			const target = loadTargetSessionBranch(ctx, params.session_id);
			if (target.error || !target.info) {
				return {
					content: [{ type: "text", text: target.error ?? "Failed to load session." }],
					details: { action: "read", error: true },
				};
			}

			const info = target.info;
			let selected: IndexedEntry[] = [];

			if (params.entry_id) {
				const byId = info.entries.find((e) => e.id === params.entry_id);
				if (byId) selected = [byId];
			} else if (params.seq !== undefined) {
				const bySeq = info.entries.find((e) => e.seq === params.seq);
				if (bySeq) selected = [bySeq];
			} else if (params.start_seq !== undefined || params.end_seq !== undefined) {
				const start = params.start_seq ?? 1;
				const end = params.end_seq ?? start + 4;
				selected = info.entries.filter((e) => e.seq >= start && e.seq <= end);
			} else {
				selected = info.entries.slice(-6);
			}

			if (selected.length === 0) {
				return {
					content: [
						{
							type: "text",
							text: `No matching entry found in session ${info.sessionId} (valid seq range: #1..#${info.entries.length}).`,
						},
					],
					details: { action: "read", count: 0 },
				};
			}

			const maxChars = Math.min(
				MAX_READ_CHARS_LIMIT,
				Math.max(1000, params.max_chars ?? MAX_READ_CHARS_DEFAULT),
			);
			const offset = Math.max(0, params.offset ?? 0);

			const blocks: string[] = [];
			let usedChars = 0;

			for (const e of selected) {
				const stateTag = e.compacted
					? "[compacted]"
					: info.microCompactedIds.has(e.id)
						? "[micro-compacted-raw]"
						: "[active]";
				const header = `=== #${e.seq} (id:${e.id}) [${formatRoleLabel(e)}] ${stateTag} (${e.lineCount} lines, ${e.charCount} chars) ===`;
				const body = offset > 0 && selected.length === 1 ? e.text.slice(offset) : e.text;
				const remaining = maxChars - usedChars;
				if (remaining <= 0) {
					blocks.push(`... (remaining entries omitted due to max_chars=${maxChars} limit)`);
					break;
				}
				if (body.length > remaining) {
					const slice = body.slice(0, remaining);
					const nextOffset = offset + remaining;
					blocks.push(
						`${header}\n${slice}\n\n[... truncated at ${remaining} chars. Call session_recall({ action: "read", session_id: "${info.sessionId}", seq: ${e.seq}, offset: ${nextOffset} }) for more]`,
					);
					usedChars += remaining;
					break;
				}
				blocks.push(`${header}\n${body}`);
				usedChars += body.length;
			}

			return {
				content: [{ type: "text", text: blocks.join("\n\n") }],
				details: {
					action: "read",
					sessionId: info.sessionId,
					count: selected.length,
				},
			};
		},

		renderCall(args, theme) {
			const action = args.action ?? "recall";
			const detail =
				args.query
					? `"${args.query}"`
					: args.seq !== undefined
						? `#${args.seq}`
						: args.start_seq !== undefined
							? `#${args.start_seq}..#${args.end_seq ?? ""}`
							: args.session_id ?? args.scope ?? "";
			return new Text(
				theme.fg("toolTitle", theme.bold("session_recall ")) +
					theme.fg("accent", action) +
					(detail ? ` ${theme.fg("muted", String(detail))}` : ""),
				0,
				0,
			);
		},
	});

	// 1b. Zero-Cache-Cost Duplicate Read Interceptor:
	//     Suppresses re-emitting an identical `read` output when the exact same file text is already
	//     open in active context. Because comparison checks verbatim `newText === prevRawText`, any
	//     external file modification by the user immediately passes through in full.
	pi.on("tool_result", async (event, ctx) => {
		if (event.toolName !== "read" || event.isError || event.parentToolCallId) return;
		const mcConfig = resolveMicroCompactionConfig(ctx.cwd);
		if (!mcConfig.enabled || !mcConfig.deduplicateReads) return;

		if (Array.isArray(event.content) && event.content.some((c: any) => c?.type === "image")) {
			return;
		}
		const newText = Array.isArray(event.content)
			? event.content
					.filter((c: any) => c?.type === "text" && typeof c.text === "string")
					.map((c: any) => c.text)
					.join("\n")
			: "";
		if (
			newText.length < MIN_DEDUP_READ_CHARS ||
			newText.startsWith(MICRO_COMPACTED_SENTINEL) ||
			newText.startsWith(UNCHANGED_READ_SENTINEL)
		) {
			return;
		}

		const inputObj =
			event.input && typeof event.input === "object"
				? (event.input as Record<string, unknown>)
				: {};
		const rawPath = inputObj.path ?? inputObj.file_path;
		const absPath = normalizeReadPath(rawPath, ctx.cwd);
		if (!absPath) return;

		const dup = findIdenticalActiveRead(ctx, event.toolCallId, absPath, newText);
		if (!dup) return;

		deduplicatedReadCount++;
		const relPath = path.relative(ctx.cwd, absPath);
		const displayPath = relPath && !relPath.startsWith("..") ? relPath : absPath;
		const lineCount = newText.split(/\r?\n/).length;

		return {
			content: [
				{
					type: "text",
					text: `${UNCHANGED_READ_SENTINEL} at #${dup.seq} (${displayPath}, ${lineCount} lines). Refer to #${dup.seq} above directly.]`,
				},
			],
			details: {
				...(event.details && typeof event.details === "object" ? event.details : {}),
				truncation: undefined,
				deduplicatedFromSeq: dup.seq,
			},
		};
	});

	// 2. Evaluate & apply Smart Cache-Aware Workspace Window Management in `context`
	//    (AFTER `agent_start`, so the user's message is already rendered on screen and the
	//    working spinner / breathing animation starts with 0ms delay!).
	//    Covers normal idle prompts, mid-run `steer` interrupts, and queued `followUp` messages uniformly.
	pi.on("context", async (event, ctx) => {
		const branch = ctx.sessionManager.getBranch();
		ensureHydratedFromBranch(branch, ctx.sessionManager.getSessionId());
		const mcConfig = resolveMicroCompactionConfig(ctx.cwd);

		let latestUserEntry: SessionEntry | undefined;
		for (let i = branch.length - 1; i >= 0; i--) {
			const e = branch[i]!;
			if (e.type === "message" && (e as any).message?.role === "user") {
				latestUserEntry = e;
				break;
			}
		}

		if (latestUserEntry && latestUserEntry.id !== lastEvaluatedUserEntryId) {
			lastEvaluatedUserEntryId = latestUserEntry.id;
			const { text: latestPrompt } = extractEntryContent(latestUserEntry);
			const mcRes = await evaluateAndStageMicroCompaction(pi, ctx, mcConfig, {
				mode: "user_turn",
				latestUserPrompt: latestPrompt,
				signal: ctx.signal,
			});
			if (mcRes.triggered && ctx.hasUI) {
				const keptBadge =
					mcRes.keptCount > 0 ? `，保留 ${mcRes.keptCount} 个活跃窗口` : "";
				ctx.ui.notify(
					`🧹 已智能整理 ${mcRes.count} 个旧工具窗口${keptBadge} (释放 ~${mcRes.savedTokensApprox.toLocaleString()} tokens，${mcRes.reason})`,
					"info",
				);
			}
		} else {
			// Standard mid-turn tool loop safety check (zero LLM latency)
			await evaluateAndStageMicroCompaction(pi, ctx, mcConfig, {
				mode: "mid_turn",
				signal: ctx.signal,
			});
		}

		if (pinnedEditsByCallId.size === 0) return;

		const messages = event.messages;
		if (!Array.isArray(messages) || messages.length === 0) return;

		let modified = false;
		const nextMessages = messages.map((msg) => {
			const m = msg as any;
			if (m?.role !== "toolResult" || typeof m.toolCallId !== "string") return msg;
			const edit = pinnedEditsByCallId.get(m.toolCallId);
			if (!edit) return msg;

			const currentText = Array.isArray(m.content)
				? m.content.find((c: any) => c?.type === "text")?.text ?? ""
				: "";
			const hasImg = Array.isArray(m.content) && m.content.some((c: any) => c?.type === "image");
			if (currentText.startsWith(MICRO_COMPACTED_SENTINEL) && !hasImg) {
				return msg;
			}

			modified = true;
			return {
				...m,
				content: [{ type: "text", text: edit.replacementText }],
			};
		});

		if (!modified) return;
		return { messages: nextMessages };
	});

	// 3. Prompt-Cache Safe `before_agent_start` (0ms synchronous memory lookup, no network wait!):
	//    Injects memoized `<compacted_history_recall>` and `<project_session_continuity>` into systemPrompt
	pi.on("before_agent_start", async (event, ctx) => {

		// Step B: Memoized System Prompt appendix (100% static per sessionId + compactionId)
		const currentInfo = getCurrentSessionBranchInfo(ctx);
		const cacheKey = `${currentInfo.sessionId}:${currentInfo.latestCompactionId ?? "none"}`;

		let appendix = promptAppendixCache.get(cacheKey);
		if (appendix === undefined) {
			const extraSections: string[] = [];

			if (currentInfo.compactedEntries.length > 0) {
				const userTurns = currentInfo.compactedEntries.filter((e) => e.role === "user");
				const turnLines = userTurns.slice(-15).map((u) => {
					return `  - #${u.seq} (id:${u.id}, ${u.lineCount}L/${u.charCount}c): ${u.preview}`;
				});

				extraSections.push(
					[
						"<compacted_history_recall>",
						`This session has been compacted. ${currentInfo.compactedEntries.length} earlier entries (#1..#${currentInfo.compactedEntries[currentInfo.compactedEntries.length - 1]!.seq}) were summarized into <summary>, but their FULL verbatim text (including pasted logs, code, and tool outputs) is still preserved and retrievable via the \`session_recall\` tool.`,
						userTurns.length > 0
							? `Compacted user turns index:\n${turnLines.join("\n")}`
							: "",
						"IMPORTANT: If the user asks about specific details, log lines, metrics, error messages, or code from earlier turns that are missing or abbreviated in <summary>, DO NOT guess — call `session_recall` (`action: \"search\"` or `action: \"read\"`) once to inspect the exact original entries.",
						"</compacted_history_recall>",
					]
						.filter(Boolean)
						.join("\n"),
				);
			}

			const recentSessions = listRecentProjectSessions(ctx, 3, true);
			if (recentSessions.length > 0) {
				const sessionLines = recentSessions.map((s, idx) => {
					const tag = idx === 0 ? " [previous]" : "";
					return `  - Session ${s.id}${tag} (${formatStaticTime(s.modified)}, ${s.messageCount} msgs) | First: ${s.firstUserPreview} | Last: ${s.lastUserPreview}`;
				});

				extraSections.push(
					[
						"<project_session_continuity>",
						`Recent sessions in this project directory (${ctx.cwd}):`,
						sessionLines.join("\n"),
						"If the user asks to 'continue previous work' (继续之前的工作) or references a past conversation in this project without providing details, call `session_recall` with `session_id: \"previous\"` (`action: \"read\"` or `action: \"outline\"`) or `action: \"search\"` (`scope: \"project\"`) to retrieve the context from the previous session.",
						"</project_session_continuity>",
					].join("\n"),
				);
			}

			appendix = extraSections.join("\n\n");
			promptAppendixCache.set(cacheKey, appendix);
		}

		if (!appendix) return;

		return {
			systemPrompt: `${event.systemPrompt}\n\n${appendix}`,
		};
	});

	const syncLatestUserEntryId = (ctx: ExtensionContext) => {
		lastEvaluatedUserEntryId = "";
		const branch = ctx.sessionManager.getBranch();
		for (let i = branch.length - 1; i >= 0; i--) {
			const e = branch[i]!;
			if (e.type === "message" && (e as any).message?.role === "user") {
				lastEvaluatedUserEntryId = e.id;
				break;
			}
		}
	};

	pi.on("session_tree", async (_event, ctx) => {
		promptAppendixCache.clear();
		pinnedEditsByCallId.clear();
		judgedKeptCallIds.clear();
		hydratedSessionKey = "";
		syncLatestUserEntryId(ctx);
	});
	pi.on("session_start", async (_event, ctx) => {
		promptAppendixCache.clear();
		pinnedEditsByCallId.clear();
		judgedKeptCallIds.clear();
		hydratedSessionKey = "";
		deduplicatedReadCount = 0;
		syncLatestUserEntryId(ctx);
	});

	// 4. Register `/recall` command for status, smart mode, custom TTL configuration, and manual cleanup
	pi.registerCommand("recall", {
		description:
			"查看历史回溯与智能窗口微压缩状态 (/recall [status | smart [on|off] | ttl <分钟> | compact [all] | on | off])",
		getArgumentCompletions: (prefix: string) => {
			const items = [
				{ value: "status", label: "status — 查看当前回溯索引、智能窗口管理与微压缩状态" },
				{ value: "smart on", label: "smart on — 开启 fastModel 智能窗口筛选 (默认)" },
				{ value: "smart off", label: "smart off — 关闭 fastModel 筛选，仅使用位置缓存回本规则" },
				{ value: "ttl 6", label: "ttl 6 — 设置空闲 6 分钟（缓存过期后）自动整理窗口 (默认)" },
				{ value: "ttl 35", label: "ttl 35 — 设置空闲 35 分钟自动整理窗口" },
				{ value: "compact", label: "compact — 立即用 fastModel 智能整理无关旧窗口" },
				{ value: "compact all", label: "compact all — 强制折叠全部候选旧工具窗口" },
				{ value: "on", label: "on — 开启自动缓存感知微压缩" },
				{ value: "off", label: "off — 关闭自动缓存感知微压缩" },
			];
			const trimmed = prefix.trim().toLowerCase();
			return items.filter((i) => i.value.startsWith(trimmed));
		},
		handler: async (args, ctx) => {
			const raw = args.trim();
			const lower = raw.toLowerCase();
			const globalSettingsPath = path.join(getAgentDir(), "settings.json");
			const config = resolveMicroCompactionConfig(ctx.cwd);

			// `/recall smart [on|off]`
			if (lower === "smart" || lower.startsWith("smart ")) {
				const sub = lower.slice(5).trim();
				const judge = resolveFastJudgeModel(pi, ctx, config);
				const judgeLabel = judge ? `${judge.provider}/${judge.id}` : "未配置 fastModel";
				if (sub !== "on" && sub !== "off") {
					ctx.ui.notify(
						`当前智能窗口筛选: ${config.smartSelection ? "开启" : "关闭"} (模型: ${judgeLabel}，用法: /recall smart on|off)`,
						"info",
					);
					return;
				}
				const nextSmart = sub === "on";
				await updateSettingsFile(globalSettingsPath, (data) => {
					const mc =
						typeof data.microCompaction === "object" && data.microCompaction
							? data.microCompaction
							: {};
					mc.smartSelection = nextSmart;
					data.microCompaction = mc;
				});
				ctx.ui.notify(
					nextSmart
						? `✅ 已开启 fastModel 智能窗口筛选 (${judgeLabel})`
						: "⏸️ 已关闭 fastModel 智能窗口筛选（保留位置感知缓存回本规则与重复读取去重）",
					"info",
				);
				return;
			}

			// `/recall ttl <minutes>`
			if (lower.startsWith("ttl")) {
				const numStr = raw.slice(3).trim();
				const minutes = Number(numStr);
				if (!numStr || Number.isNaN(minutes) || minutes < 0) {
					ctx.ui.notify(
						`当前缓存过期整理时间: ${config.cacheTtlMinutes} 分钟（用法: /recall ttl <分钟>，如 /recall ttl 6）`,
						"info",
					);
					return;
				}
				await updateSettingsFile(globalSettingsPath, (data) => {
					const mc = typeof data.microCompaction === "object" && data.microCompaction ? data.microCompaction : {};
					mc.cacheTtlMinutes = minutes;
					data.microCompaction = mc;
				});
				ctx.ui.notify(
					minutes === 0
						? "✅ 已设置 cacheTtlMinutes = 0（关闭按空闲时间触发，仅按位置缓存回本 ROI 触发）"
						: `✅ 已将缓存过期整理时间设为 ${minutes} 分钟（空闲超过 ${minutes} 分钟发消息时自动智能整理旧窗口）`,
					"info",
				);
				return;
			}

			// `/recall on` / `/recall off`
			if (lower === "on" || lower === "off") {
				const nextEnabled = lower === "on";
				await updateSettingsFile(globalSettingsPath, (data) => {
					const mc = typeof data.microCompaction === "object" && data.microCompaction ? data.microCompaction : {};
					mc.enabled = nextEnabled;
					data.microCompaction = mc;
				});
				ctx.ui.notify(
					nextEnabled
						? `✅ 已开启智能缓存感知微压缩 (TTL: ${config.cacheTtlMinutes} 分钟)`
						: "⏸️ 已关闭自动微压缩",
					"info",
				);
				return;
			}

			// `/recall compact [all|force]`
			if (lower === "compact" || lower.startsWith("compact ")) {
				const sub = lower.slice(7).trim();
				const forceAll = sub === "all" || sub === "force";
				const res = await evaluateAndStageMicroCompaction(pi, ctx, config, {
					mode: forceAll ? "manual_all" : "manual",
				});
				if (!res.triggered) {
					ctx.ui.notify(
						res.keptCount > 0
							? `✨ fastModel 评估认为当前打开的 ${res.keptCount} 个窗口仍对当前工作有用，无需折叠（如需强制全折可执行 /recall compact all）`
							: "当前没有需要整理的超大旧工具窗口（上下文已处于精简状态）",
						"info",
					);
				} else {
					const keptBadge = res.keptCount > 0 ? `，保留 ${res.keptCount} 个活跃窗口` : "";
					ctx.ui.notify(
						`🧹 已整理 ${res.count} 个旧工具窗口${keptBadge}，预计释放 ~${res.savedTokensApprox.toLocaleString()} tokens（下一轮请求生效，原文仍可通过 session_recall 查阅）`,
						"info",
					);
				}
				return;
			}

			// Default: `/recall` or `/recall status`
			const current = getCurrentSessionBranchInfo(ctx);
			const recent = listRecentProjectSessions(ctx, 5, true);
			const totalMicroCount = current.microCompactedIds.size;
			let savedCharsSum = 0;
			for (const edit of pinnedEditsByCallId.values()) {
				savedCharsSum += edit.savedChars;
			}
			const approxSavedTokens = Math.round(savedCharsSum / 3.2);
			const judge = resolveFastJudgeModel(pi, ctx, config);
			const smartDesc = config.smartSelection
				? judge
					? `智能:${judge.id}`
					: "智能:未配fastModel(回退规则)"
				: "纯规则ROI";

			const compactMsg =
				current.compactedEntries.length > 0
					? `已压缩归档: ${current.compactedEntries.length} 条 (#1..#${current.compactedEntries[current.compactedEntries.length - 1]!.seq})`
					: `会话记录: ${current.entries.length} 条`;

			const dedupBadge = deduplicatedReadCount > 0 ? ` · 去重读取 ${deduplicatedReadCount} 次` : "";
			const mcMsg = `窗口管理: ${config.enabled ? `开启 (${smartDesc}, TTL=${config.cacheTtlMinutes}m)` : "关闭"} · 已折叠 ${totalMicroCount} 个${approxSavedTokens > 0 ? ` (~${approxSavedTokens.toLocaleString()}t)` : ""}${dedupBadge}`;

			const recentMsg =
				recent.length > 0
					? `同项目历史会话: ${recent.length} 个 (最近: ${formatRelativeTime(recent[0]!.modified)})`
					: "同项目暂无其他会话";

			ctx.ui.notify(`📚 ${compactMsg} ｜ 🧹 ${mcMsg} ｜ 🗂️ ${recentMsg}`, "info");
		},
	});
}
