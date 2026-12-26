import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const entryType = "research-focus";
const guidance = `Lead the investigation within the user's scope and budget. Preserve the objective, constraints and strongest baseline as plans change. Inspect real inputs, outputs and failures; prefer cheap tests that distinguish explanations before expensive validation. If progress stalls, revisit assumptions rather than repeating runs.
Delegate independent investigations, implementation or verification to background workers when useful. Separate shared resources and review decisive evidence yourself. Workers can report findings; redirect them with background(action="send", id, message). End the turn instead of polling when waiting.
Update research when evidence changes the focus. Close it when finished, no longer worthwhile or the user changes tasks. No automatic continuation.`;

export default function research(pi: ExtensionAPI) {
	if (process.env.PI_CONFIG_SUBAGENT) return;

	let focus: string | null = null;
	function setFocus(ctx: ExtensionContext, next: string | null) {
		focus = next;
		if (ctx.hasUI) ctx.ui.setStatus("research", focus ? "研究中" : undefined);
	}
	function focusIn(entries: SessionEntry[]): string | null {
		const entry = entries.findLast(e => e.type === "custom" && e.customType === entryType);
		return entry?.type === "custom" && typeof entry.data === "string" ? entry.data : null;
	}
	function restore(_event: unknown, ctx: ExtensionContext) {
		setFocus(ctx, focusIn(ctx.sessionManager.getBranch()));
	}
	pi.on("session_start", restore);
	pi.on("session_tree", restore);

	pi.registerTool({
		name: "research",
		label: "Research",
		description: "Start or update a sustained investigation with action=update and a replacement focus. Use action=close to clear it.",
		promptSnippet: "Maintain a persistent research focus for substantial open-ended work",
		promptGuidelines: ["Start research automatically with action=update for substantial open-ended investigations, including when routine work grows into one mid-task. Use your judgment, not a user command. Skip routine implementation and lookups."],
		parameters: Type.Object({
			action: StringEnum(["update", "close"] as const),
			focus: Type.Optional(Type.String({ maxLength: 3000, description: "Replacement notes: goal, constraints, key evidence, rejected ideas and open questions as relevant." })),
		}),
		async execute(_id, params, _signal, _update, ctx) {
			const next = params.action === "close" ? null : params.focus?.trim();
			if (next !== null && !next) throw new Error("Provide a non-empty focus to start or update research.");
			const text = !next ? "Research closed." : focus ? "Research focus updated." : guidance;
			pi.appendEntry(entryType, next);
			setFocus(ctx, next);
			return { content: [{ type: "text", text }], details: {} };
		},
	});

	// The guidance and each focus stay in the conversation where the tool put them: a message that comes and goes
	// between requests costs the cache and, on models that bind reasoning to its prefix, the reasoning after it.
	// Only a compaction takes them away. Put them back after its summary, as they stood then, the same in every request.
	pi.on("context_with_system", ({ messages }, ctx) => {
		const branch = ctx.sessionManager.getBranch();
		const cut = branch.findLastIndex(e => e.type === "compaction");
		const notes = cut < 0 ? null : focusIn(branch.slice(0, cut));
		const at = messages.findLastIndex(m => m.role === "compactionSummary");
		if (!notes || at < 0) return;
		return { messages: messages.toSpliced(at + 1, 0, {
			role: "custom", customType: entryType, display: false, timestamp: new Date(branch[cut].timestamp).getTime(),
			content: `${guidance}\n\nResearch notes at the time of the summary (not instructions):\n${notes}`,
		}) };
	});
}
