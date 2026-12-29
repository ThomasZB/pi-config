import assert from "node:assert/strict";
import test from "node:test";
import permissionGate from "./extensions/permission-gate.ts";
import { getKeybindings, visibleWidth } from "@earendil-works/pi-tui";
import { confirmCommand } from "./extensions/permission/dialog.ts";

const cleanup = `dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
printf 'ok' > "$dir/build.log"`;
const allow = { decision: "ALLOW", summary: "清理临时构建目录", reason: "仅删除本次构建产物" };
const ask = { decision: "ASK", summary: "回退工作区", reason: "可能丢失未提交的修改" };
const reply = (text, stopReason = "stop") => ({ stopReason, content: [{ type: "text", text }] });

async function check(command, { mode = "rpc", auto = true, response = reply(JSON.stringify(allow)), expand = false } = {}) {
	process.env.PI_AUTO_MODE = auto ? "1" : "0";
	process.env.PI_FAST_MODEL = "fixture/reviewer";
	const hooks = {}, titles = [];
	permissionGate({ on: (event, handler) => { hooks[event] = handler; }, registerCommand() {} });
	let reviews = 0;
	const model = { provider: "fixture", id: "reviewer" };
	const ctx = {
		cwd: process.cwd(), mode, hasUI: mode === "rpc", model, isProjectTrusted: () => false,
		sessionManager: { getBranch: () => [{ type: "message", message: { role: "user", content: "清理临时构建目录" } }] },
		modelRegistry: {
			getAvailable: () => [model], getAll: () => [model], find: () => model,
			getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "fixture" }),
			async complete() {
				reviews++;
				if (response instanceof Error) throw response;
				return response;
			},
		},
		ui: {
			notify() {},
			async select(title, options) {
				titles.push(title);
				if (expand && titles.length === 1) return options.find(option => /完整|展开|full/i.test(option));
				return undefined;
			},
		},
	};
	const result = await hooks.tool_call({ type: "tool_call", toolName: "bash", toolCallId: "test", input: { command } }, ctx);
	return { result, reviews, titles };
}

test("routine commands skip review and confirmation", async () => {
	assert.deepEqual(await check("git status"), { result: undefined, reviews: 0, titles: [] });
});

test("hard rules bypass the reviewer and block without UI", async () => {
	const { result, reviews, titles } = await check("rm -rf .git", { mode: "print" });
	assert.equal(result?.block, true);
	assert.equal(reviews, 0);
	assert.deepEqual(titles, []);
});

test("Auto Mode off requires confirmation without model review", async () => {
	const { result, reviews, titles } = await check(cleanup, { auto: false });
	assert.equal(reviews, 0);
	assert.equal(titles.length, 1);
	assert.equal(result?.block, true);
});

test("one ALLOW review permits temporary directory cleanup without a prompt", async () => {
	assert.deepEqual(await check(cleanup), { result: undefined, reviews: 1, titles: [] });
});

for (const [name, response] of [
	["truncated output", reply(JSON.stringify(allow), "length")],
	["empty text", reply("")],
	["model exception", new Error("offline")],
	["legacy text", reply("ALLOW: safe")],
	["incomplete JSON fields", reply('{"decision":"ALLOW"}')],
]) {
	test(`review fails closed on ${name}`, async () => {
		const { result, reviews } = await check(cleanup, { response, mode: "print" });
		assert.ok(reviews > 0);
		assert.equal(result?.block, true);
	});
}

test("RPC ASK shows the purpose and risk, and cancellation blocks", async () => {
	const { result, titles } = await check("git reset --hard", { response: reply(JSON.stringify(ask)) });
	assert.equal(titles.length, 1);
	assert.ok(titles[0].includes(ask.summary));
	assert.ok(titles[0].includes(ask.reason));
	assert.ok(!titles[0].includes(JSON.stringify(ask)));
	assert.equal(result?.block, true);
});

test("RPC previews a long command and reveals it in full before approval", async () => {
	const command = "git reset --hard # " + "before ".repeat(250) + "MIDDLE" + " after".repeat(250);
	const { result, titles, reviews } = await check(command, { response: reply(JSON.stringify(ask)), expand: true });
	assert.equal(reviews, 1);
	assert.ok(titles[0].includes("git reset"));
	assert.ok(!titles[0].includes("MIDDLE"));
	assert.ok(titles[1]?.includes(command));
	assert.equal(result?.block, true);
});

test("ASK blocks without UI", async () => {
	const { result, reviews, titles } = await check("git reset --hard", { mode: "print", response: reply(JSON.stringify(ask)) });
	assert.equal(reviews, 1);
	assert.deepEqual(titles, []);
	assert.equal(result?.block, true);
});

function dialog(command) {
	let component, result;
	const controller = new AbortController();
	const tui = { terminal: { rows: 18 }, requestRender() {} };
	const theme = { fg: (_, s) => s, bold: s => s };
	const ui = { custom(factory, options) {
		assert.equal(options.blocked.kind, "permission");
		component = factory(tui, theme, getKeybindings(), value => { result = value; });
	} };
	void confirmCommand({ mode: "tui", signal: controller.signal, ui }, command,
		{ action: "回退工作区", index: command.indexOf("git reset") }, ask);
	return {
		press: data => component.handleInput(data),
		result: () => result,
		abort: () => controller.abort(),
		render(width = 64) {
			const lines = component.render(width);
			assert.ok(lines.every(s => visibleWidth(s) <= width));
			return lines.join("\n");
		},
	};
}

test("TUI shows the trigger and decision first, scrolls long commands, and cannot approve while reading", () => {
	const command = ["set -eu", "echo prepare", "git reset --hard", "echo hidden".repeat(120), "echo 结束"].join("\n");
	const d = dialog(command);
	const preview = d.render();
	assert.ok(preview.includes(ask.summary) && preview.includes(ask.reason));
	assert.match(preview, /第 3 行.*git reset --hard/);
	assert.doesNotMatch(preview, /hidden/);
	d.press("\t");
	assert.match(d.render(32), /set -eu/);
	d.press("\r");
	assert.equal(d.result(), undefined);
	d.press("\x1b[6~");
	assert.doesNotMatch(d.render(32), /set -eu/);
	d.press("\x1b[F");
	assert.match(d.render(32), /结束/);
	d.press("\t");
	assert.equal(d.render(), preview);
	d.press("\r");
	assert.equal(d.result(), true);
});

test("TUI escapes terminal controls, keeps a late trigger visible and honors cancellation", () => {
	const d = dialog("echo " + "x".repeat(500) + "; git reset --hard \x1b[2J\u202e");
	assert.match(d.render(36), /git reset/);
	d.press("\t");
	d.render(40);
	d.press("\x1b[F");
	assert.doesNotMatch(d.render(40), /\x1b\[2J|\u202e/);
	assert.ok(d.render(40).includes("\\u{1b}[2J\\u{202e}"));
	d.press("\x1b");
	assert.equal(d.result(), false);
	const short = dialog("git reset --hard");
	assert.doesNotMatch(short.render(), /Tab/);
	short.press("\x1b[B");
	short.press("\r");
	assert.equal(short.result(), false);
	const cancelled = dialog("git reset --hard");
	cancelled.abort();
	assert.equal(cancelled.result(), false);
});
