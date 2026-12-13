import { copyToClipboard, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Marked, matchesKey, truncateToWidth, type Token, type Tokens } from "@earendil-works/pi-tui";

const markdown = new Marked();
const preview = (text: string) => text.replace(/[\x00-\x1f\x7f-\x9f\s]+/g, " ").trim().slice(0, 180);

function plain(tokens: Token[]): string {
	return tokens.map(token => {
		switch (token.type) {
			case "space": return token.raw;
			case "br": return "\n";
			case "hr": return "\n\n";
			case "list": return token.items.map((item: Tokens.ListItem) => plain(item.tokens)).join("\n") + "\n";
			case "table": return [token.header, ...token.rows].map(row =>
				row.map((cell: Tokens.TableCell) => plain(cell.tokens)).join("\t")).join("\n") + "\n";
			case "heading": case "blockquote": return plain(token.tokens ?? []) + "\n";
			case "link": {
				const label = plain(token.tokens ?? []);
				return label === token.href ? label : `${label} (${token.href})`;
			}
			default: return "tokens" in token && token.tokens ? plain(token.tokens) : "text" in token ? token.text : "";
		}
	}).join("");
}

export function copyOptions(source: string) {
	const tokens = markdown.lexer(source);
	const blocks: { label: string; text: string }[] = [];
	markdown.walkTokens(tokens, token => {
		if (token.type !== "code" || !token.text.trim()) return;
		// Marked also accepts indented and unterminated blocks. Only copy complete fences.
		const fence = /^ {0,3}(`{3,}|~{3,})/.exec(token.raw)?.[1];
		if (!fence || !new RegExp(`\\n {0,3}${fence[0]}{${fence.length},}[ \\t]*\\n*$`).test(token.raw)) return;
		blocks.push({ label: preview(token.lang || "code"), text: token.text });
	});
	return { blocks, tokens };
}

function choose(ctx: ExtensionContext, replies: string[], first: ReturnType<typeof copyOptions>) {
	return ctx.ui.custom<string | undefined>((tui, theme, keys, done) => {
		let reply = 0, cursor = 0;
		function rowsFor({ blocks, tokens }: ReturnType<typeof copyOptions>) {
			return [...blocks, { label: "Markdown", text: replies[reply] }, { label: "纯文本", text: plain(tokens).trimEnd() }];
		}
		let rows = rowsFor(first);
		return {
			invalidate() {},
			render(width) {
				const start = Math.max(0, Math.min(cursor - 3, rows.length - 7));
				const lines = [theme.fg("accent", `  复制 · ${reply ? `往前 ${reply} 条` : "最新回复"}  ${cursor + 1}/${rows.length}`)];
				for (const [i, row] of rows.slice(start, start + 7).entries()) {
					const selected = start + i === cursor;
					const number = start + i < 9 ? start + i + 1 : " ";
					lines.push(theme.fg(selected ? "accent" : "text", `${selected ? "›" : " "} ${number}  ${row.label}  ${preview(row.text)}`));
				}
				lines.push(theme.fg("dim", "  数字复制 · ↑↓ 选择 · Enter 复制 · Esc 取消" + (replies.length > 1 ? " · ← 更早 → 更新" : "")));
				return lines.map(line => truncateToWidth(line, width));
			},
			handleInput(data) {
				if (keys.matches(data, "tui.select.cancel")) return done(undefined);
				if (keys.matches(data, "tui.select.confirm")) return done(rows[cursor].text);
				if (/^[1-9]$/.test(data) && rows[Number(data) - 1]) return done(rows[Number(data) - 1].text);
				if (keys.matches(data, "tui.select.up")) cursor = (cursor + rows.length - 1) % rows.length;
				else if (keys.matches(data, "tui.select.down")) cursor = (cursor + 1) % rows.length;
				else {
					const next = reply + (matchesKey(data, "left") ? 1 : matchesKey(data, "right") ? -1 : 0);
					if (!replies[next] || next === reply) return;
					reply = next;
					cursor = 0;
					rows = rowsFor(reply ? copyOptions(replies[reply]) : first);
				}
				tui.requestRender();
			},
		};
	});
}

export async function smartCopy(ctx: ExtensionContext, quick: boolean, write = copyToClipboard) {
	if (ctx.mode !== "tui") return;
	const replies: string[] = [];
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		const text = entry.message.content.filter(part => part.type === "text").map(part => part.text).join("\n");
		if (text.trim()) replies.push(text);
	}
	if (!replies.length) return ctx.ui.notify("还没有可复制的回复", "info");
	replies.reverse();
	const first = copyOptions(replies[0]);
	const text = quick && first.blocks.length === 1 ? first.blocks[0].text : await choose(ctx, replies, first);
	if (!text) return;
	try {
		await write(text);
		ctx.ui.notify(`已复制 · ${text.split("\n").length} 行`, "info");
	} catch (error) {
		ctx.ui.notify(`复制失败 · ${String(error)}`, "error");
	}
}

export default function (pi: ExtensionAPI) {
	pi.registerShortcut("alt+c", { description: "Copy code from the latest reply", handler: ctx => smartCopy(ctx, true) });
	pi.registerCommand("smart-copy", { description: "Choose code or a full reply to copy", handler: (_, ctx) => smartCopy(ctx, false) });
}
