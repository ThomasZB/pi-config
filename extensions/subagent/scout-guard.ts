import { isDeepStrictEqual } from "node:util";
import type { AssistantMessage } from "@earendil-works/pi-ai";

export interface ScoutLimits {
	timeoutSeconds: number;
	maxTurns: number;
}

function positiveInteger(value: number | undefined, fallback: number): number {
	return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

/** One instance per scout, including parallel tasks. Never compare request IDs or prose. */
export function createScoutGuard(settings: Partial<ScoutLimits> = {}) {
	const maxTurns = positiveInteger(settings.maxTurns, 50);
	const timeoutSeconds = positiveInteger(settings.timeoutSeconds, 300);
	const history: { name: string; arguments: unknown }[][] = [];
	return {
		maxTurns,
		timeoutSeconds: timeoutSeconds <= 2_147_483 ? timeoutSeconds : 300,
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
