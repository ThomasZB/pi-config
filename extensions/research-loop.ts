import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const KEY = "research-loop-v1";
const MAX = 20;
const HELP = `/research <1-${MAX}> <goal> | status | pause | resume | stop`;
type State = { goal: string; round: number; limit: number; previous: string };

function valid(data: unknown): data is State {
	const s = data as State | undefined;
	return !!s && typeof s.goal === "string" && !!s.goal.trim() && typeof s.previous === "string" &&
		Number.isInteger(s.round) && Number.isInteger(s.limit) && s.round >= 1 && s.round <= s.limit && s.limit <= MAX;
}

function prompt(s: State) {
	const end = s.round === s.limit
		? "本轮是最后一轮。汇总已验证的结论、局限和可恢复的进度，结束工作。"
		: "若仍有值得执行的下一步，末行单独写 RESEARCH_NEXT: 具体下一步。目标已达成时末行写 RESEARCH_DONE。";
	return `研究进度 ${s.round}/${s.limit}。用户指定的目标：${s.goal}\n` +
		"在原授权范围内完成一项可验证的工作，简报证据和结论。不得扩大权限。需要用户决定、缺少授权或无法取得新进展时，说明原因并在末行写 RESEARCH_PAUSE。\n" + end;
}

export default function research(pi: ExtensionAPI) {
	let state: State | undefined;
	let running = false;
	function show(ctx: ExtensionContext) {
		if (ctx.hasUI) ctx.ui.setStatus(KEY, state ? `研究 ${state.round}/${state.limit}${running ? "" : " 已暂停"}` : undefined);
	}
	function pause(ctx: ExtensionContext) {
		running = false;
		show(ctx);
	}
	function restore(ctx: ExtensionContext) {
		const entry = ctx.sessionManager.getBranch().findLast(e => e.type === "custom" && e.customType === KEY);
		state = entry?.type === "custom" && valid(entry.data) ? entry.data : undefined;
		pause(ctx); // Never start work merely by opening a session or navigating the tree.
	}
	pi.on("session_start", (_, ctx) => restore(ctx));
	pi.on("session_tree", (_, ctx) => restore(ctx));
	pi.on("input", (event, ctx) => {
		if (running && event.source !== "extension") pause(ctx);
		return { action: "continue" };
	});
	pi.on("agent_settled", (_, ctx) => {
		if (running) pause(ctx); // Includes Escape, which can bypass agent_before_settle.
	});

	pi.registerCommand("research", {
		description: "自动推进多轮研究。" + HELP,
		async handler(args, ctx) {
			const cmd = args.trim();
			if (!cmd || cmd === "status") {
				ctx.ui.notify(state ? `${running ? "运行中" : "已暂停"} ${state.round}/${state.limit} · ${state.goal}` : HELP, "info");
				return;
			}
			if (cmd === "pause" || cmd === "stop") {
				if (cmd === "stop" && state) {
					state = undefined;
					pi.appendEntry(KEY, null);
				}
				pause(ctx);
				ctx.ui.notify("已关闭自动续轮。按 Esc 可中断当前操作。", "info");
				return;
			}
			if (running || !ctx.isIdle() || ctx.hasPendingMessages()) {
				ctx.ui.notify("请等当前任务结束后再启动。", "warning");
				return;
			}
			const match = /^(\d+)\s+([\s\S]+)$/.exec(cmd);
			if (cmd === "resume" && state) {
				// The interrupted round may already have made changes. Reconcile before retrying.
			} else if (match && +match[1] >= 1 && +match[1] <= MAX && !state) {
				state = { goal: match[2], limit: +match[1], round: 1, previous: "" };
				pi.appendEntry(KEY, state);
			} else {
				ctx.ui.notify(state ? "已有研究，请用 /research resume 或 /research stop。" : HELP, "warning");
				return;
			}
			running = true;
			show(ctx);
			const prefix = cmd === "resume" ? "恢复本轮。先核对已有成果，跳过已完成操作。\n" : "";
			try {
				pi.sendMessage({ customType: KEY, content: prefix + prompt(state), display: true, details: {} }, { triggerTurn: true });
			} catch (error) {
				pause(ctx);
				throw error;
			}
		},
	});

	pi.on("agent_before_settle", (event, ctx) => {
		if (!running || !state) return;
		const last = event.context.llmMessages.at(-1);
		if (event.outcome !== "completed" || event.continue || event.context.pendingMessages.length ||
			last?.role !== "assistant" || last.stopReason !== "stop") {
			pause(ctx);
			return;
		}
		const line = last.content.filter(c => c.type === "text").map(c => c.text).join("\n").trim().split("\n").at(-1)?.trim();
		const next = line?.match(/^RESEARCH_NEXT[:：]\s*(.{1,500})$/)?.[1]?.trim();
		if (line === "RESEARCH_DONE" || state.round >= state.limit) {
			state = undefined;
			running = false;
		} else if (next && next !== state.previous) {
			state = { ...state, round: state.round + 1, previous: next };
		} else {
			pause(ctx);
			ctx.ui.notify("研究已暂停，检查最后一轮后可用 /research resume。", "info");
			return;
		}
		show(ctx);
		const entries = [...event.entries, { type: "custom" as const, customType: KEY, data: state ?? null }];
		if (!state) return { entries };
		return {
			entries: [...entries, { type: "custom_message" as const, customType: KEY, content: prompt(state), display: true }],
			continue: true,
		};
	});
}
