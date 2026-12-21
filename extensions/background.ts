import type { CustomMessageEntryDraft, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";

interface Job {
	label: string;
	kind: "bash" | "subagent";
	controller: AbortController;
	started: number;
	preview: string;
	fullOutputPath?: string;
	activity: string;
}

interface OutputSnapshot {
	text: string;
	fullOutputPath?: string;
}

// Pi streams cumulative snapshots, not deltas. Reuse its spill file once available.
function output(result: { content: { type: string; text?: string }[]; details?: unknown }, final = false): OutputSnapshot {
	const text = result.content.filter(c => c.type === "text").map(c => c.text).join("\n");
	const limit = final ? 8000 : 1200;
	const preview = text.length > limit ? `…${text.slice(-limit)}` : text;
	const existing = (result.details as { fullOutputPath?: string } | undefined)?.fullOutputPath;
	if (existing) return { text: preview, fullOutputPath: existing };
	if (!final || text.length <= limit) return { text: preview };

	const path = join(tmpdir(), `pi-background-${randomUUID()}.log`);
	try {
		writeFileSync(path, text, { flag: "wx", mode: 0o600 });
		return { text: preview, fullOutputPath: path };
	} catch (error) {
		return { text: preview, fullOutputPath: `无法保存完整输出：${error}` };
	}
}

function outputText(snapshot: OutputSnapshot): string {
	return snapshot.fullOutputPath ? `${snapshot.text}\nFull output: ${snapshot.fullOutputPath}` : snapshot.text;
}

/** Let Pi run its own tools, including their permission hooks, and deliver the result later. */
export default function background(pi: ExtensionAPI) {
	const jobs = new Map<number, Job>();
	const completed: CustomMessageEntryDraft[] = [];
	let wakeTimer: NodeJS.Timeout | undefined;
	let sequence = 0;
	let statusTimer: NodeJS.Timeout | undefined;

	pi.registerMessageRenderer?.("background-result", (message, { expanded, outputPad }, theme) => {
		const details = (message.details ?? {}) as {
			id?: number;
			name?: string;
			status?: string;
			durationMs?: number;
			preview?: string;
			fullOutputPath?: string;
		};
		const status = details.status ?? "finished";
		const color = status === "failed" ? "error" : status === "running" ? "warning" : "success";
		const icon = status === "failed" ? "✗" : status === "running" ? "◉" : "✓";
		const elapsed = details.durationMs === undefined ? "" : ` · ${(details.durationMs / 1000).toFixed(1)}s`;
		const title = `${theme.fg(color, icon)} ${theme.fg("toolTitle", theme.bold(`后台 #${details.id ?? "?"}`))}` +
			` ${theme.fg("accent", details.name ?? "task")}${theme.fg("muted", elapsed)}`;
		let body = expanded ? (details.preview ?? String(message.content ?? "")) :
			(details.preview ?? String(message.content ?? "")).split("\n").slice(-3).join("\n");
		if (expanded && details.fullOutputPath) body += `\n${theme.fg("dim", `完整输出：${details.fullOutputPath}`)}`;
		const box = new Box(outputPad, 1, t => theme.bg("customMessageBg", t));
		box.addChild(new Text(title + (expanded ? "" : theme.fg("dim", "  Ctrl+O 展开")), 0, 0));
		if (body.trim()) box.addChild(new Text(theme.fg("toolOutput", body), 0, 0));
		return box;
	});

	function status(ctx: ExtensionContext) {
		if (!ctx.hasUI) return;
		if (!jobs.size) {
			ctx.ui.setStatus("background", undefined);
			if (statusTimer) clearInterval(statusTimer);
			statusTimer = undefined;
			return;
		}
		const summaries = Array.from(jobs, ([id, job]) => {
			const age = Math.floor((Date.now() - job.started) / 1000);
			const activity = job.activity || job.preview.split("\n")[0]?.trim();
			return `#${id} ${job.kind} ${age}s${activity ? ` · ${activity.slice(0, 36)}` : ""}`;
		}).slice(0, 2);
		ctx.ui.setStatus("background", `后台 ${jobs.size} · ${summaries.join("  ")}`);
		if (!statusTimer) statusTimer = setInterval(() => status(ctx), 1000);
	}
	function cancel(ctx: ExtensionContext, id?: number) {
		for (const [key, job] of jobs) {
			if (id !== undefined && key !== id) continue;
			jobs.delete(key);
			job.controller.abort();
		}
		if (id === undefined) {
			completed.length = 0;
			clearTimeout(wakeTimer);
			wakeTimer = undefined;
		}
		status(ctx);
	}

	function wakeIfIdle(ctx: ExtensionContext) {
		if (!completed.length || wakeTimer || !ctx.isIdle()) return;
		wakeTimer = setTimeout(() => {
			wakeTimer = undefined;
			if (!ctx.isIdle()) return;
			// Persist each result, but let only the last one start a run.
			const batch = completed.splice(0);
			batch.forEach((message, i) => pi.sendMessage(message, { triggerTurn: i === batch.length - 1 }));
		}, 200);
	}

	pi.on("turn_end", event => {
		if (!completed.length || event.outcome !== "completed") return;
		// Pi reuses the next tool-loop request for all results from this turn.
		return { entries: [...event.entries, ...completed.splice(0)], continue: true };
	});
	pi.on("session_shutdown", (_, ctx) => cancel(ctx));
	pi.on("session_tree", (_, ctx) => cancel(ctx));
	pi.on("agent_settled", (event, ctx) => {
		if (event.aborted) cancel(ctx);
		else wakeIfIdle(ctx);
	});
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
		description: "Run a long bash command or one user subagent independently. Results arrive automatically during your work or wake you when idle. No polling needed. Use action=list for running jobs and recent output, or action=stop with id to cancel.",
		promptGuidelines: ["For longer investigations, follow useful leads within the user's scope. Independent checks can run in the background while you work on other parts."],
		parameters: Type.Object({
			action: Type.Optional(Type.Union([Type.Literal("list"), Type.Literal("stop")])),
			id: Type.Optional(Type.Integer({ minimum: 1 })),
			monitor: Type.Optional(Type.Boolean({ description: "Bash only: keep the footer status updated while running. Completion is delivered automatically." })),
			command: Type.Optional(Type.String({ description: "Bash command, or omit to delegate instead" })),
			timeout: Type.Optional(Type.Number({ description: "Bash timeout in seconds" })),
			agent: Type.Optional(Type.String({ description: "User subagent name" })),
			task: Type.Optional(Type.String({ description: "Task for the subagent" })),
		}),
		reachesTools: input => input.action ? [] : [typeof input.command === "string" ? "bash" : "subagent"],
		async execute(_id, { command, timeout, agent, task, action, id: target, monitor }, signal, _update, ctx) {
			const reply = (text: string, isError = false) => ({ content: [{ type: "text" as const, text }], details: {}, isError });
			if (action) {
				if ([command, timeout, agent, task, monitor].some(v => v !== undefined)) return reply("Use action separately from launch options.", true);
				if (action === "list") {
					const lines = Array.from(jobs, ([id, job]) =>
						`#${id} ${Math.floor((Date.now() - job.started) / 1000)}s ${job.label}\n${job.preview}`.trimEnd());
					return reply(lines.join("\n\n") || "No running jobs.");
				}
				if (!target || !jobs.has(target)) return reply("Provide a running job id to stop.", true);
				cancel(ctx, target);
				return reply(`Cancelled #${target}.`);
			}
			const shell = command !== undefined;
			if (target !== undefined || (monitor && !shell)) return reply("Use id with stop, monitor with command.", true);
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
			const job: Job = { label, kind: name, controller, started: Date.now(), preview: "", activity: "启动中" };
			jobs.set(id, job);
			status(ctx);
			void ctx.executeTool(name, args, {
				signal: controller.signal,
				onUpdate(result) {
					if (!jobs.has(id)) return;
					const snapshot = output(result);
					job.preview = snapshot.text;
					job.fullOutputPath = snapshot.fullOutputPath;
					const details = result.details as { activity?: unknown } | undefined;
					job.activity = typeof details?.activity === "string" ? details.activity : job.kind === "subagent" ? "子 Agent 工作中" : "命令运行中";
					status(ctx);
				},
			}).then(({ result, isError }) => {
				if (!jobs.has(id)) return { text: "", status: "failed" as const, fullOutputPath: undefined };
				const snapshot = output(result, true);
				return {
					text: `${isError ? "failed" : "finished"}. Tool output follows:\n${outputText(snapshot)}`,
					status: isError ? "failed" as const : "finished" as const,
					fullOutputPath: snapshot.fullOutputPath,
				};
			}, error => ({ text: `failed\n${String(error)}`, status: "failed" as const, fullOutputPath: undefined })).then(delivery => {
				if (!jobs.delete(id)) return; // Cancelled or belongs to a previous session.
				status(ctx);
				completed.push({
					type: "custom_message", customType: "background-result", display: true,
					content: `Background #${id} (${name}) ${delivery.text}`,
					details: { id, name, status: delivery.status, durationMs: Date.now() - job.started,
						preview: delivery.text.trim(), fullOutputPath: delivery.fullOutputPath ?? job.fullOutputPath },
				});
				wakeIfIdle(ctx);
			}).catch(error => ctx.ui.notify(String(error), "error"));
			return reply(`Started #${id}. Its result will arrive automatically.`);
		},
	});
}
