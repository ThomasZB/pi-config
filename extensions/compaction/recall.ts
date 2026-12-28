import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { hasCheckpoint, rejected, replayOutcome } from "./notice.ts";

export const CUSTOM_MICROCOMPACT_TYPE = "session_recall_microcompact";

export interface PinnedMicroEdit {
	entryId: string;
	toolCallId: string;
	toolName: string;
	seq: number;
	savedChars: number;
	replacementText: string;
}

export interface PersistedMicroCompactData {
	edits: PinnedMicroEdit[];
}

// Pi keeps a tail for text fallback. Native requests replace that entire span, so a
// duplicate read cannot rely on the original result still being visible to the model.
export function activeStart(branch: SessionEntry[], model?: ExtensionContext["model"] | null): number {
	const at = branch.findLastIndex(e => e.type === "compaction");
	const entry = branch[at];
	if (entry?.type !== "compaction") return 0;
	if (model !== null && hasCheckpoint(entry.details) && replayOutcome(branch, entry.id) !== rejected) {
		const { nativeCompaction } = entry.details as { nativeCompaction: { provider: string; model: string } };
		if (!model || (nativeCompaction.provider === model.provider && nativeCompaction.model === model.id)) return at + 1;
	}
	const first = branch.findIndex(e => e.id === entry.firstKeptEntryId);
	return first >= 0 && first <= at ? first : at + 1;
}

export function pinnedEdits(branch: SessionEntry[], target = new Map<string, PinnedMicroEdit>()) {
	for (let i = activeStart(branch, null); i < branch.length; i++) {
		const e = branch[i];
		if (e.type !== "custom" || e.customType !== CUSTOM_MICROCOMPACT_TYPE) continue;
		const data = e.data as PersistedMicroCompactData | undefined;
		if (!Array.isArray(data?.edits)) continue;
		for (const edit of data.edits) {
			if (typeof edit?.toolCallId === "string" && typeof edit.replacementText === "string") {
				target.set(edit.toolCallId, edit);
			}
		}
	}
	return target;
}
