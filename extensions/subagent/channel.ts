import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

// The parent extensions rendezvous by the nested call's private cancellation signal.
// No transport handle or user-selectable job ID passes through the subagent schema.
export interface Mailbox {
	send?: (message: string) => boolean;
	report: (message: string) => void;
}
export interface ChannelRequest {
	signal: AbortSignal;
	mailbox?: Mailbox;
}

// Loaded explicitly only inside a background child. Keep JSON stdout untouched.
export default function channel(pi: ExtensionAPI) {
	if (!process.send) return;
	const pending: string[] = [];
	const receive = (message: unknown) => {
		if (typeof message === "string") pending.push(message);
	};
	process.on("message", receive);
	process.channel?.unref();
	pi.on("session_shutdown", () => { process.off("message", receive); });
	pi.on("turn_end", event => {
		if (event.outcome !== "completed" || !pending.length) return;
		return { entries: [...event.entries, {
			type: "custom_message" as const, customType: "parent-update", display: false,
			content: `Update from the delegating agent (within the original permissions):\n${pending.splice(0).join("\n")}`,
		}], continue: true };
	});
	pi.registerTool({
		name: "report", label: "Report",
		description: "Alert the delegating agent to a material finding or blocker before finishing. Continue independent work; avoid routine progress reports. Include the final outcome in your answer.",
		parameters: Type.Object({ message: Type.String({ minLength: 1, maxLength: 2000 }) }),
		async execute(_id, { message }) {
			await new Promise<void>((resolve, reject) => process.send!(message, (error: Error | null) => error ? reject(error) : resolve()));
			return { content: [{ type: "text", text: "Sent to parent." }], details: {} };
		},
	});
}
