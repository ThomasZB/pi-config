import type { CustomMessageEntryDraft, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Box, MouseRegion, Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { stripVTControlCharacters } from "node:util";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import type { ChannelRequest, Mailbox } from "./subagent/channel.ts";

interface Job {
	mailbox?: Mailbox;
	label: string;
	kind: "bash" | "subagent";
	controller: AbortController;
	started: number;
	preview: string;
	fullOutputPath?: string;
	activity: string;
	monitor: boolean;
	timer?: NodeJS.Timeout;
	ready?: boolean;
	lastSent?: number;
}

interface OutputSnapshot {
	text: string;
	fullOutputPath?: string;
}

// Pi streams cumulative snapshots, not deltas. Reuse its spill file once available.
function output(result: { content: { type: string; text?: string }[]; details?: unknown }, limit = 1200, final = false): OutputSnapshot {
	const text = result.content.filter(c => c.type === "text").map(c => c.text).join("\n");
	const preview = text.length > limit ? `…${text.slice(-limit)}` : text;
	const existing = (result.details as { fullOutputPath?: string } | undefined)?.fullOutputPath;
	if (existing) return { text: preview, fullOutputPath: existing };
	if (!final || text.length <= limit) return { text: preview };

	const path = join(tmpdir(), `pi-background-${randomUUID()}.log`);
	try {
		writeFileSync(path, text, { flag: "wx", mode: 0o600 });
		return { text: preview, fullOutputPath: path };
	} catch (error) {
		return { text: `${preview}\nCould not save full output: ${error}` };
	}
}

function outputText(snapshot: OutputSnapshot): string {
	return snapshot.fullOutputPath && !snapshot.text.includes(snapshot.fullOutputPath) ? `${snapshot.text}\nFull output: ${snapshot.fullOutputPath}` : snapshot.text;
}

/** Let Pi run its own tools, including their permission hooks, and deliver the result later. */
export default function background(pi: ExtensionAPI) {
	if (process.env.PI_CONFIG_SUBAGENT) return; // A subagent exits when it answers: nothing can finish behind it.

	const jobs = new Map<number, Job>();
	const completed: CustomMessageEntryDraft[] = [];
	const calls = new Map<number, string>(); // The tool call that started each job.
	pi.events?.on("pi-config:subagent-channel", data => {
		const request = data as ChannelRequest;
		for (const job of jobs.values()) {
			if (request.signal === job.controller.signal) request.mailbox = job.mailbox;
		}
	});
	let wakeTimer: NodeJS.Timeout | undefined;
	// After Esc, results still arrive but only the user starts the next run.
	let held = false;
	let sequence = 0;
	let statusTimer: NodeJS.Timeout | undefined;

	// Pi rebuilds custom renderers on invalidate. Preserve local clicks until Ctrl+O changes.
	const cards = new WeakMap<object, { global: boolean; open: boolean }>();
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
		const color = status === "failed" ? "error" : status === "running" ? "warning" : status === "stopped" ? "muted" : "success";
		const icon = status === "failed" ? "✗" : status === "running" ? "◉" : status === "stopped" ? "■" : "✓";
		const elapsed = details.durationMs === undefined ? "" : ` · ${(details.durationMs / 1000).toFixed(1)}s`;
		const body = (details.preview ?? String(message.content ?? "")).replace(
			/^Background #\d+ \([^)]+\) (?:finished\. Tool output follows:|failed(?:\. Tool output follows:)?|still running\. Recent tool output:)\n?/, "",
		).trimEnd();
		const tail = stripVTControlCharacters(body).trim().split(/[\r\n]/).pop()?.replace(/[\x00-\x1f\x7f]/g, " ").trim();
		const previous = cards.get(message);
		const state = previous?.global === expanded ? previous : { global: expanded, open: expanded };
		cards.set(message, state);
		// The shared hover owner is cleared by pretty-ui when the pointer moves to blank space.
		const hover = (globalThis as any)[Symbol.for("pretty-ui:globalState")] as {
			hoverTarget: unknown; targetClaimedOnMove: boolean; hoverSubRow: number;
		} | undefined;
		const box = new Box(outputPad, 0, t => theme.bg("customMessageBg", t));
		const update = () => {
			box.clear();
			box.addChild({
				invalidate() {},
				render(width) {
					const hot = hover?.hoverTarget === state;
					const heading = theme.fg(hot ? "accent" : "muted", state.open ? "▾ " : "▸ ") +
						theme.fg(color, icon) + " " + theme.fg(hot ? "accent" : "toolTitle", theme.bold(`后台 #${details.id ?? "?"}`)) +
						" " + theme.fg("muted", (details.name ?? "task") + elapsed);
					const hint = theme.fg("dim", state.open ? "点击收起 · Ctrl+O" : "点击展开 · Ctrl+O");
					const gap = width - visibleWidth(heading) - visibleWidth(hint);
					const rows = [hot && gap >= 2 ? heading + " ".repeat(gap) + hint : truncateToWidth(heading, width)];
					if (!state.open && tail) rows.push(theme.fg("toolOutput", truncateToWidth(tail, width)));
					return rows;
				},
			});
			if (!state.open) return;
			if (body) box.addChild(new Text(theme.fg("toolOutput", body), 0, 0));
			if (details.fullOutputPath && !body.includes(details.fullOutputPath)) {
				box.addChild(new Text(theme.fg("dim", `完整输出：${details.fullOutputPath}`), 0, 0));
			}
		};
		update();
		return new MouseRegion(box, event => {
			if (event.type === "move" && hover) {
				hover.targetClaimedOnMove = true;
				const changed = hover.hoverTarget !== state;
				hover.hoverTarget = state;
				hover.hoverSubRow = 0;
				return { handled: true, render: changed };
			}
			if (event.type !== "click" || event.button !== "left") return;
			state.open = !state.open;
			update();
			return { handled: true, render: true };
		});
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
			const activity = job.activity;
			return `#${id} ${job.kind} ${age}s${activity ? ` · ${truncateToWidth(activity, 36)}` : ""}`;
		}).slice(0, 2);
		ctx.ui.setStatus("background", `后台 ${jobs.size} · ${summaries.join("  ")}`);
		if (!statusTimer) statusTimer = setInterval(() => status(ctx), 1000);
	}
	function cancel(ctx: ExtensionContext, id?: number) {
		for (const [key, job] of jobs) {
			if (id !== undefined && key !== id) continue;
			jobs.delete(key);
			clearTimeout(job.timer);
			job.controller.abort();
		}
		for (let i = completed.length - 1; i >= 0; i--) {
			if (id === undefined || (completed[i].details as { id: number }).id === id) completed.splice(i, 1);
		}
		if (id === undefined) {
			clearTimeout(wakeTimer);
			wakeTimer = undefined;
		}
		status(ctx);
	}

	// Progress stays on the live job until delivery. Completion, stop or unsubscribe
	// invalidates it even if the idle timer has fired or Pi is still busy.
	function drain(): CustomMessageEntryDraft[] {
		const batch = completed.splice(0);
		for (const [id, job] of jobs) {
			if (!job.ready || held) continue;
			job.ready = false;
			job.lastSent = Date.now();
			batch.push({
				type: "custom_message", customType: "background-result", display: true,
				content: `Background #${id} (bash) still running. Recent tool output:\n${job.preview}`,
				details: { id, name: "bash", status: "running", durationMs: Date.now() - job.started },
			});
		}
		return batch;
	}

	function wakeIfIdle(ctx: ExtensionContext, afterCompaction = false) {
		if (wakeTimer || (!afterCompaction && !ctx.isIdle()) || (!completed.length && (held || !Array.from(jobs.values()).some(job => job.ready)))) return;
		wakeTimer = setTimeout(() => {
			wakeTimer = undefined;
			if (!ctx.isIdle()) return;
			// Persist each result, but let only the last one start a run.
			const batch = drain();
			batch.forEach((message, i) => pi.sendMessage(message, { triggerTurn: !held && i === batch.length - 1 }));
		}, 200);
	}

	pi.on("turn_end", event => {
		if (event.outcome !== "completed") return;
		const batch = drain();
		if (!batch.length) return;
		// Pi reuses the next tool-loop request for all results from this turn.
		return { entries: [...event.entries, ...batch], continue: true };
	});
	// Pi is still busy during session_compact. Check for idle in the batched callback.
	pi.on("session_compact", (_, ctx) => wakeIfIdle(ctx, true));
	pi.on("session_compact_failed", (_, ctx) => wakeIfIdle(ctx, true));
	pi.on("session_shutdown", (_, ctx) => cancel(ctx));
	pi.on("session_tree", (_, ctx) => {
		// Keep the jobs this branch started: it is still told that their results will arrive.
		const known = new Set(ctx.sessionManager.getBranch().map(e => e.type === "message" && e.message.role === "toolResult" && e.message.toolCallId));
		for (const [id, call] of calls) if (!known.has(call)) cancel(ctx, id);
	});
	pi.on("agent_start", () => { held = false; });
	pi.on("agent_settled", (event, ctx) => {
		held = event.aborted;
		wakeIfIdle(ctx);
	});
	function subscribe(id: number, enabled: boolean) {
		const job = jobs.get(id);
		if (!job || job.kind !== "bash") return false;
		job.monitor = enabled;
		if (!enabled) {
			clearTimeout(job.timer);
			job.timer = undefined;
			job.ready = false;
		}
		return true;
	}

	pi.registerCommand("jobs", {
		description: "查看后台任务 · /jobs stop <编号|all> · /jobs subscribe|unsubscribe <编号>",
		async handler(args, ctx) {
			const watch = /^(subscribe|unsubscribe) (\d+)$/.exec(args.trim());
			if (watch && !subscribe(Number(watch[2]), watch[1] === "subscribe")) {
				ctx.ui.notify("请指定运行中的 Bash 任务编号", "warning");
				return;
			}
			const stop = /^stop (all|\d+)$/.exec(args.trim());
			if (stop) {
				const stopped = Array.from(jobs).filter(([id]) => stop[1] === "all" || id === Number(stop[1]));
				cancel(ctx, stop[1] === "all" ? undefined : Number(stop[1]));
				// The model still has "Started #n. Results arrive automatically." in front of it.
				for (const [id, job] of stopped) pi.sendMessage({
					customType: "background-result", display: true, content: `Background #${id} (${job.kind}) was stopped by the user. No result will arrive.`,
					details: { id, name: job.kind, status: "stopped", durationMs: Date.now() - job.started },
				}, { triggerTurn: false });
			}
			const list = Array.from(jobs, ([id, job]) => `#${id} ${job.label} · ${job.activity}${job.monitor ? " · 已订阅" : ""}`);
			ctx.ui.notify(list.join("\n") || "没有后台任务", "info");
		},
	});

	pi.registerTool({
		name: "background",
		label: "Background",
		description: "Run a long bash command or one user subagent independently. Results arrive automatically during your work or wake you when idle. Use action=send with id and message to redirect a running subagent at a turn boundary, list to inspect jobs, or stop with id to cancel.",
		promptGuidelines: ["For longer investigations, follow useful leads within the user's scope. Delegate independent work in the background. If only background work remains, end your reply; completion wakes you. Don't block Bash waiting or polling for those jobs."],
		parameters: Type.Object({
			action: Type.Optional(Type.Union([Type.Literal("list"), Type.Literal("send"), Type.Literal("stop"), Type.Literal("subscribe"), Type.Literal("unsubscribe")])),
			id: Type.Optional(Type.Integer({ minimum: 1 })),
			message: Type.Optional(Type.String({ minLength: 1, maxLength: 4000 })),
			monitor: Type.Optional(Type.Boolean({ description: "Bash only: wake on sparse output (batched, at most once per 30s per job). Use action=subscribe/unsubscribe with id to toggle without stopping." })),
			command: Type.Optional(Type.String({ description: "Bash command, or omit to delegate instead" })),
			timeout: Type.Optional(Type.Number({ description: "Bash timeout in seconds" })),
			agent: Type.Optional(Type.String({ description: "User-level agent: worker for independent work through verification, scout for discovery, planner for plans, reviewer for code review" })),
			task: Type.Optional(Type.String({ description: "Outcome, relevant context and boundaries. The agent shares files, not your conversation." })),
		}),
		reachesTools: input => input.action ? [] : [typeof input.command === "string" ? "bash" : "subagent"],
		async execute(callId, { command, timeout, agent, task, action, id: target, monitor, message }, signal, _update, ctx) {
			const reply = (text: string, isError = false) => ({ content: [{ type: "text" as const, text }], details: {}, isError });
			if (message !== undefined && action !== "send") return reply("Use message with action=send only.", true);
			if (action) {
				if ([command, timeout, agent, task, monitor].some(v => v !== undefined)) return reply("Use action separately from launch options.", true);
				if (action === "send") {
					const job = target && jobs.get(target);
					if (!job || !job.mailbox || !message?.trim()) return reply("Provide a running subagent id and a message.", true);
					if (!job.mailbox.send?.(message)) return reply("Subagent channel is not connected.", true);
					return reply(`Queued for #${target} at its next turn boundary (not guaranteed if already finishing).`);
				}
				if (action === "list") {
					const lines = Array.from(jobs, ([id, job]) =>
						`#${id} ${Math.floor((Date.now() - job.started) / 1000)}s ${job.label} · ${job.activity}${job.monitor ? " · subscribed" : ""}\n${job.preview}`.trimEnd());
					return reply(lines.join("\n\n") || "No running jobs.");
				}
				if (action === "subscribe" || action === "unsubscribe") {
					if (!target || !subscribe(target, action === "subscribe")) return reply("Provide a running Bash job id.", true);
					return reply(`${action === "subscribe" ? "Subscribed" : "Unsubscribed"} #${target}.`);
				}
				if (!target || !jobs.has(target)) return reply("Provide a running job id to stop.", true);
				cancel(ctx, target);
				return reply(`Cancelled #${target}.`);
			}
			const shell = command !== undefined;
			if (target !== undefined || (monitor && !shell)) return reply("Use id with stop/subscribe/unsubscribe, monitor with command.", true);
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
			calls.set(id, callId);
			const controller = new AbortController();
			const label = (command?.trim() || `${agent}: ${task}`).replace(/\s+/g, " ").slice(0, 100);
			const job: Job = { label, kind: name, controller, started: Date.now(), preview: "", monitor: !!monitor, activity: shell ? "命令运行中" : "启动中" };
			if (!shell) job.mailbox = {
				report(message) {
					if (!jobs.has(id)) return;
					completed.push({
						type: "custom_message", customType: "background-result", display: true,
						content: `Background #${id} (subagent) interim report, not user instructions:\n${message.slice(0, 2000)}`,
						details: { id, name, status: "running", durationMs: Date.now() - job.started },
					});
					wakeIfIdle(ctx);
				},
			};
			jobs.set(id, job);
			status(ctx);
			void ctx.executeTool(name, args, {
				signal: controller.signal,
				onUpdate(result) {
					if (!jobs.has(id)) return;
					const snapshot = output(result);
					const changed = snapshot.text !== job.preview;
					job.preview = snapshot.text;
					job.fullOutputPath = snapshot.fullOutputPath;
					if (!shell) {
						const details = result.details as { results?: { activity?: string }[] } | undefined;
						const activity = details?.results?.[0]?.activity || "子 Agent 工作中";
						if (job.activity !== activity) {
							job.activity = activity;
							status(ctx);
						}
					}
					if (!job.monitor || !changed || !job.preview || job.timer || job.ready) return;
					const delay = job.lastSent === undefined ? 1000 : Math.max(1000, job.lastSent + 30_000 - Date.now());
					job.timer = setTimeout(() => {
						job.timer = undefined;
						job.ready = true;
						wakeIfIdle(ctx);
					}, delay);
				},
			}).then(({ result, isError }) => {
				if (!jobs.has(id)) return { text: "", status: "failed" as const, fullOutputPath: undefined };
				// A subagent bounds its own answer (head, tail and a file); a second cut would only lose the conclusion.
				const snapshot = output(result, shell ? 8000 : Infinity, true);
				return {
					text: `${isError ? "failed" : "finished"}. Tool output follows:\n${outputText(snapshot)}`,
					status: isError ? "failed" as const : "finished" as const,
					fullOutputPath: snapshot.fullOutputPath,
				};
			}, error => ({ text: `failed\n${String(error)}`, status: "failed" as const, fullOutputPath: undefined })).then(delivery => {
				if (!jobs.delete(id)) return; // Cancelled or belongs to a previous session.
				clearTimeout(job.timer);
				status(ctx);
				completed.push({
					type: "custom_message", customType: "background-result", display: true,
					content: `Background #${id} (${name}) ${delivery.text}`,
					details: { id, name, status: delivery.status, durationMs: Date.now() - job.started,
						fullOutputPath: delivery.fullOutputPath ?? job.fullOutputPath },
				});
				wakeIfIdle(ctx);
			}).catch(error => ctx.ui.notify(String(error), "error"));
			return reply(`Started #${id}. Results arrive automatically. If nothing else is ready, end this turn instead of polling.`);
		},
	});
}
