/** Where a compaction cuts, what it summarizes, and how large it leaves the context. */
import {
	buildSessionProjection, type compact, estimateTokens, getLatestCompactionEntry,
	type ProjectedSessionEntry, type SessionEntry, sessionEntryToContextMessages,
} from "@earendil-works/pi-coding-agent";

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
export const POST_COMPACT_TARGET_RATIO = 0.6;
/** Times the kept tail is halved, at most, while the projected context misses that target */
const MAX_KEEP_HALVINGS = 4;
/** Size assumed for a summary before it is written (or the previous one's, when larger) */
const SUMMARY_ESTIMATE_TOKENS = 2_000;
/** A summary lists every modified file but only the most recently read of the files only read */
const MAX_LISTED_READ_FILES = 40;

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
export function stripFileLists(summary: string): string {
	return summary.replace(FILE_LIST_BLOCK, "").trimEnd();
}

/** Pi's preparation, cleaned in place the same way as the extension's own (`planBoundaryCompaction`) */
export function sanitizePreparation(preparation: CompactionPreparation, branchEntries: SessionEntry[]): void {
	if (preparation.previousSummary) {
		preparation.previousSummary = stripFileLists(preparation.previousSummary);
	}
	preservePreviousHookFileOps(branchEntries, preparation.fileOps);
	limitReadFiles(preparation.fileOps);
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

export interface CompactionPlan {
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
export function planBoundaryCompaction(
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
export function tokensAfterCompaction(plan: CompactionPlan, summary: string): number {
	return plan.fixedTokens + estimateTextTokens(summary) + plan.keptTokens;
}

export function recompactGrowthTokens(triggerTokens: number): number {
	return Math.max(MIN_RECOMPACT_GROWTH_TOKENS, Math.round(triggerTokens * RECOMPACT_GROWTH_RATIO));
}
