import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

export interface Review {
	decision: "ALLOW" | "ASK";
	summary?: string;
	reason: string;
}

function displayCommand(text: string): string {
	return text.replace(/\r\n/g, "\n").replace(/\t/g, "    ").replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu,
		c => c === "\n" ? c : `\\u{${c.codePointAt(0)!.toString(16)}}`);
}

export async function confirmCommand(
	ctx: ExtensionContext, command: string, risk: { action: string; index: number }, review: Review,
): Promise<boolean> {
	const title = "执行这条命令？";
	const action = review.summary ? `用途  ${review.summary}` : `命中规则  ${risk.action}`;
	const reason = `需确认  ${review.reason}`;
	const full = displayCommand(command);
	const count = full.split("\n").length;
	const folded = count > 2 || full.length > 100 || visibleWidth(full) > 100;
	const line = command.slice(0, risk.index).split("\n").length;
	const start = command.lastIndexOf("\n", risk.index) + 1;
	const context = risk.index - start <= 16 ? displayCommand(command.slice(start, risk.index)).trimStart() : "… ";
	const trigger = displayCommand(command.slice(risk.index).split("\n", 1)[0]);
	const location = `第 ${line} 行  `;
	const excerpt = (width: number) => {
		if (!folded) return full;
		const space = Math.max(1, width - visibleWidth(location));
		const text = visibleWidth(context + trigger) <= space ? context + trigger : trigger;
		return location + truncateToWidth(text, space, "…");
	};
	const allow = "允许一次";
	const deny = "拒绝";
	const details = `查看完整命令（${count} 行）`;
	const signal = ctx.signal;

	if (ctx.mode !== "tui") {
		let expanded = false;
		while (!signal?.aborted) {
			const toggle = expanded ? "收起命令" : details;
			const choice = await ctx.ui.select(
				[title, action, reason, expanded ? full : excerpt(96)].join("\n"),
				folded ? [allow, deny, toggle] : [allow, deny], { signal, blockedKind: "permission" },
			);
			if (!folded || choice !== toggle) return choice === allow;
			expanded = !expanded;
		}
		return false;
	}

	return ctx.ui.custom<boolean>((tui, theme, keys, done) => {
		let selected = 0;
		let expanded = false;
		let offset = 0;
		let wrapped: string[] = [];
		let wrappedWidth = 0;
		const pageSize = () => Math.max(1, Math.min(18, tui.terminal.rows - 8));
		const abort = () => done(false);
		signal?.addEventListener("abort", abort, { once: true });
		return {
			render(width) {
				const w = Math.max(1, width);
				const lines: string[] = [];
				if (expanded) {
					if (wrappedWidth !== w) {
						wrapped = wrapTextWithAnsi(full, w);
						wrappedWidth = w;
					}
					offset = Math.max(0, Math.min(offset, wrapped.length - pageSize()));
					const page = wrapped.slice(offset, offset + pageSize());
					const progress = Math.floor(100 * (offset + page.length) / wrapped.length);
					lines.push(theme.fg("accent", `完整命令 · ${count} 行  ${progress}%`), ...page,
						theme.fg("muted", "Tab 收起   ↑↓ 滚动   PgUp/PgDn 翻页   Esc 拒绝"));
				} else {
					lines.push(theme.fg("accent", theme.bold(title)), ...wrapTextWithAnsi(action, w),
						...wrapTextWithAnsi(reason, w).map(s => theme.fg("warning", s)),
						...wrapTextWithAnsi(excerpt(w), w).map(s => theme.fg("muted", s)));
					if (folded) lines.push(theme.fg("muted", `Tab ${details}`));
					lines.push(...[allow, deny].map((label, i) => selected === i ? theme.fg("accent", `› ${label}`) : `  ${label}`),
						theme.fg("dim", "↑↓ 选择   Enter 确认   Esc 拒绝"));
				}
				return lines.map(s => truncateToWidth(s, w));
			},
			handleInput(data) {
				if (keys.matches(data, "tui.select.cancel")) return done(false);
				const up = keys.matches(data, "tui.select.up");
				const down = keys.matches(data, "tui.select.down");
				if (folded && matchesKey(data, Key.tab)) expanded = !expanded;
				else if (expanded) {
					if (up || down) offset += up ? -1 : 1;
					else if (keys.matches(data, "tui.select.pageUp")) offset -= pageSize();
					else if (keys.matches(data, "tui.select.pageDown")) offset += pageSize();
					else if (matchesKey(data, Key.home)) offset = 0;
					else if (matchesKey(data, Key.end)) offset = wrapped.length;
					else return;
				} else if (up || down) selected = up ? 0 : 1;
				else if (keys.matches(data, "tui.select.confirm")) return done(selected === 0);
				else return;
				tui.requestRender();
			},
			invalidate() { wrappedWidth = 0; },
			dispose() { signal?.removeEventListener("abort", abort); },
		};
	}, { blocked: { kind: "permission", message: title } });
}
