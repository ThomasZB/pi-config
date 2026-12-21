import { isDeepStrictEqual } from "node:util";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export interface ScoutLimits {
	timeoutSeconds: number;
	idleTimeoutSeconds: number;
	maxTurns: number;
}

function positiveInteger(value: number | undefined, fallback: number): number {
	return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function seconds(value: number | undefined, fallback: number) {
	const n = positiveInteger(value, fallback);
	return n <= 2_147_483 ? n : fallback;
}

// Loaded explicitly in the Scout child. Change the next request without queuing a new turn.
export default function scoutBudget(pi: ExtensionAPI) {
	pi.registerFlag("scout-wrap-at", { type: "string" });
	pi.registerFlag("scout-turns", { type: "string" });
	let wrap = false;
	pi.on("turn_start", ({ turnIndex }) => {
		if (wrap) return;
		if (turnIndex + 1 >= Number(pi.getFlag("scout-turns")) || Date.now() >= Number(pi.getFlag("scout-wrap-at"))) {
			wrap = true;
		}
	});
	pi.on("context_with_system", ({ messages }) => {
		if (!wrap) return;
		const transcript = messages.map(m => m.role === "system" ? { ...m, toolsAdded: [], toolsRemoved: [] } : m);
		return { messages: [...transcript, {
			role: "custom", customType: "scout-budget", display: false, timestamp: Date.now(),
			content: "Finish now using the evidence already collected. Follow the original task and its requested output format exactly. Do not call more tools.",
		}] };
	});
}

export function scoutProgress(messages: Message[], partial: string): string {
	const reads = new Map<string, string>();
	const files = new Set<string>();
	const hits = new Set<string>();
	for (const message of messages) {
		if (message.role === "assistant") {
			for (const part of message.content) {
				if (part.type !== "toolCall" || part.name !== "read") continue;
				const { path, offset } = part.arguments;
				if (typeof path === "string") reads.set(part.id, path + (typeof offset === "number" ? `:${offset}` : ""));
			}
			continue;
		}
		if (message.role !== "toolResult" || message.isError) continue;
		const file = reads.get(message.toolCallId);
		if (file) files.add(file);
		// Only keep source locations, never shell commands or arbitrary tool output.
		if (!["grep", "bash", "find"].includes(message.toolName)) continue;
		for (const part of message.content) {
			if (part.type !== "text") continue;
			const refs = part.text.matchAll(/^[\w./@+-]{1,180}\.\w{1,12}(?::\d+(?=:|$)|$)/gm);
			let count = 0;
			for (const [ref] of refs) {
				hits.add(ref);
				if (++count === 2) break;
			}
		}
	}
	const refs = [...hits, ...files].slice(-8).map(s => s.replace(/[\x00-\x1f\x7f]/g, " ").slice(-200));
	return (partial ? `\nPartial output: ${partial.slice(0, 4000)}` : "") +
		(refs.length ? `\nRecent search hits and reads: ${refs.join(", ")}` : "");
}

/** One instance per scout, including parallel tasks. Never compare request IDs or prose. */
export function createScoutGuard(settings: Partial<ScoutLimits> = {}) {
	const maxTurns = positiveInteger(settings.maxTurns, 50);
	const timeoutSeconds = seconds(settings.timeoutSeconds, 600);
	const idleTimeoutSeconds = seconds(settings.idleTimeoutSeconds, 120);
	const history: { name: string; arguments: unknown }[][] = [];
	return {
		maxTurns,
		timeoutSeconds,
		idleTimeoutSeconds,
		check(message: AssistantMessage, turns: number): string | undefined {
			const calls = message.content.filter((part) => part.type === "toolCall");
			// A final answer on the last allowed turn is a successful result.
			if (!calls.length || message.stopReason === "error" || message.stopReason === "aborted") return;
			if (turns >= maxTurns) return `Scout reached its limit of ${maxTurns} turns.`;
			history.push(calls.map(({ name, arguments: args }) => ({ name, arguments: args })));
			if (history.length > 48) history.shift();
			// Require three passes for short stretches. Two long identical passes
			// catch cycles such as 18 repeated calls before the default turn cap.
			for (let size = 1; size <= history.length / 2; size++) {
				const passes = size < 8 ? 3 : 2;
				if (history.length < size * passes) continue;
				const tail = history.slice(-size * passes);
				if (tail.slice(size).every((turn, i) => isDeepStrictEqual(turn, tail[i]))) {
					return `Scout repeated the same ${size}-turn tool sequence ${passes} times.`;
				}
			}
		},
	};
}
