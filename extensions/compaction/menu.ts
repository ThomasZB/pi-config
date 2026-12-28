import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { fuzzyFilter, Input, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

interface Choice {
	value: string;
	label: string;
	detail?: string;
	hint?: string;
}

export async function choose(ctx: ExtensionContext, title: string, choices: Choice[], options: {
	subtitle?: string;
	current?: string;
	cursor?: string;
	search?: boolean;
} = {}): Promise<string | undefined> {
	const { subtitle, current, cursor = current } = options;
	if (ctx.mode !== "tui") {
		const labels = choices.map(c => [c.label, c.detail, c.value === current ? "✓" : "", c.hint].filter(Boolean).join("  "));
		const result = await ctx.ui.select([title, subtitle].filter(Boolean).join("\n"), labels);
		return result === undefined ? undefined : choices[labels.indexOf(result)]?.value;
	}
	return ctx.ui.custom<string | undefined>((tui, theme, keys, done) => {
		const search = options.search ? new Input({ prompt: "搜索  ", placeholder: "模型或提供商" }) : undefined;
		let items = choices;
		let index = Math.max(0, items.findIndex(c => c.value === cursor));
		return {
			get focused() { return search?.focused ?? false; },
			set focused(value: boolean) { if (search) search.focused = value; },
			render(width: number) {
				const lines = [theme.fg("accent", theme.bold(title))];
				if (subtitle) lines.push(theme.fg("muted", subtitle));
				if (search) lines.push(...search.render(width));
				const rows = Math.max(1, Math.min(10, tui.terminal.rows - lines.length - 6));
				const start = Math.max(0, Math.min(index - Math.floor(rows / 2), items.length - rows));
				const column = Math.min(20, Math.floor(width / 2), Math.max(...choices.map(c => visibleWidth(c.label))) + 2);
				for (const [i, item] of items.slice(start, start + rows).entries()) {
					const selected = start + i === index;
					const check = item.value === current ? "✓ " : current === undefined ? "" : "  ";
					const label = (selected ? "› " : "  ") + check + item.label;
					const detail = item.detail ? " ".repeat(Math.max(1, column - visibleWidth(item.label))) + item.detail : "";
					lines.push(selected ? theme.fg("accent", label + detail) : label + theme.fg("muted", detail));
				}
				if (!items.length) lines.push(theme.fg("muted", "  没有匹配的模型"));
				const hint = items[index]?.hint;
				if (hint) lines.push(...wrapTextWithAnsi(theme.fg("muted", hint), Math.max(1, width)));
				const count = items.length > rows ? `  ${index + 1}/${items.length}` : "";
				lines.push(theme.fg("dim", `↑↓ 选择   Enter 确认   Esc 返回${count}`));
				return lines.map(line => truncateToWidth(line, width));
			},
			handleInput(data: string) {
				if (keys.matches(data, "tui.select.cancel")) return done(undefined);
				if (keys.matches(data, "tui.select.confirm")) {
					if (items[index]) done(items[index].value);
					return;
				}
				const delta = keys.matches(data, "tui.select.up") ? -1 : keys.matches(data, "tui.select.down") ? 1 : 0;
				if (delta && items.length) index = (index + items.length + delta) % items.length;
				else if (search) {
					search.handleInput(data);
					items = fuzzyFilter(choices, search.getValue(), c => c.label);
					index = 0;
				}
				tui.requestRender();
			},
			invalidate() { search?.invalidate(); },
		};
	}, { blocked: { kind: "question", message: title } });
}
