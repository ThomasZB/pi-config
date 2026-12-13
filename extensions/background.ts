import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

/** Let Pi run its own tools, including their permission hooks, and deliver the result later. */
export default function background(pi: ExtensionAPI) {
	const jobs = new Map<number, { label: string; controller: AbortController }>();
	let sequence = 0;
	function status(ctx: ExtensionContext) {
		if (ctx.hasUI) ctx.ui.setStatus("background", jobs.size ? `后台 ${jobs.size}` : undefined);
	}
	function cancel(ctx: ExtensionContext, id?: number) {
		for (const [key, job] of jobs) {
			if (id !== undefined && key !== id) continue;
			jobs.delete(key);
			job.controller.abort();
		}
		status(ctx);
	}
	pi.on("session_shutdown", (_, ctx) => cancel(ctx));
	pi.on("session_tree", (_, ctx) => cancel(ctx));
	pi.on("agent_settled", (event, ctx) => { if (event.aborted) cancel(ctx); });
	pi.registerCommand("jobs", {
		description: "查看后台任务 · /jobs stop <编号|all>",
		async handler(args, ctx) {
			const stop = /^stop (all|\d+)$/.exec(args.trim());
			if (stop) cancel(ctx, stop[1] === "all" ? undefined : Number(stop[1]));
			const list = Array.from(jobs, ([id, job]) => `#${id} ${job.label}`);
			ctx.ui.notify(list.join("\n") || "没有后台任务", "info");
		},
	});

	pi.registerTool({
		name: "background",
		label: "Background",
		description: "Run a long bash command or one user subagent independently. Completion returns the result to this conversation automatically, even when idle. No polling needed.",
		promptGuidelines: ["For longer investigations, follow useful leads within the user's scope. Independent checks can run in the background while you work on other parts."],
		parameters: Type.Object({
			command: Type.Optional(Type.String({ description: "Bash command, or omit to delegate instead" })),
			timeout: Type.Optional(Type.Number({ description: "Bash timeout in seconds" })),
			agent: Type.Optional(Type.String({ description: "User subagent name" })),
			task: Type.Optional(Type.String({ description: "Task for the subagent" })),
		}),
		reachesTools: input => [typeof input.command === "string" ? "bash" : "subagent"],
		async execute(_id, { command, timeout, agent, task }, signal, _update, ctx) {
			const reply = (text: string, isError = false) => ({ content: [{ type: "text" as const, text }], details: {}, isError });
			const shell = command !== undefined;
			if (shell ? !command.trim() || agent !== undefined || task !== undefined : !agent?.trim() || !task?.trim() || timeout !== undefined) {
				return reply("Provide either command or agent + task.", true);
			}
			const name = shell ? "bash" : "subagent";
			if (!ctx.tools.some(tool => tool.name === name)) return reply(`${name} is unavailable.`, true);
			const args = shell ? { command, timeout } : { agent, task };
			// One-shot Pi processes exit on settlement, so keep their work in the foreground.
			if (ctx.mode !== "tui" && ctx.mode !== "rpc") {
				const { result, isError } = await ctx.executeTool(name, args, { signal });
				return { ...result, isError };
			}
			signal?.throwIfAborted();
			const id = ++sequence;
			const controller = new AbortController();
			const label = (command?.trim() || `${agent}: ${task}`).replace(/\s+/g, " ").slice(0, 100);
			jobs.set(id, { label, controller });
			status(ctx);
			void ctx.executeTool(name, args, { signal: controller.signal }).then(({ result, isError }) => {
				const text = result.content.map(c => c.type === "text" ? c.text : "").join("\n");
				return `${isError ? "failed" : "finished"}. Tool output follows:\n${text}`;
			}, error => `failed\n${String(error)}`).then(output => {
				if (!jobs.delete(id)) return; // Cancelled or belongs to a previous session.
				status(ctx);
				pi.sendMessage({
					customType: "background-result", display: true, details: { id },
					content: `Background #${id} (${name}) ${output}`,
				}, { triggerTurn: true, deliverAs: "followUp" });
			}).catch(error => ctx.ui.notify(String(error), "error"));
			return reply(`Started #${id}. Its result will arrive automatically.`);
		},
	});
}
