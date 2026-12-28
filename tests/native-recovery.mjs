import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { zstdDecompressSync } from "node:zlib";
import {
	createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import compaction from "./extensions/compaction-model.ts";
import { installNativeCompaction } from "./extensions/compaction/native.ts";

function stream(item, tokens = 50) {
	const usage = { input_tokens: tokens, output_tokens: 5, total_tokens: tokens + 5 };
	const events = [
		{ type: "response.output_item.added", output_index: 0, item },
		{ type: "response.output_item.done", output_index: 0, item },
		{ type: "response.completed", response: { id: "resp_test", status: "completed", usage, output: [item] } },
	];
	return new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

const refusals = [
	{ code: "invalid_encrypted_content", message: "The encrypted content for item cmp_test could not be verified. Reason: Encrypted content could not be decrypted or parsed." },
	{ message: "The conversation was compacted natively by ChatGPT, and only that key or account can read the compaction it sealed, so magpie doesn't send it to another account" },
];

async function setup(t, settings, filter, refusal = refusals[0], factory = compaction) {
	const cwd = mkdtempSync(join(tmpdir(), "pi-recovery-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	mkdirSync(join(cwd, ".pi"));
	writeFileSync(join(cwd, ".pi/settings.json"), JSON.stringify(settings));
	const requests = [];
	t.mock.method(Socket.prototype, "connect", () => { throw Error("Offline test"); });
	t.mock.method(globalThis, "fetch", async (_, options) => {
		const body = JSON.parse(typeof options.body === "string" ? options.body : zstdDecompressSync(options.body));
		const { input } = body;
		requests.push(input);
		if (input.at(-1).type === "compaction_trigger") {
			return stream({ type: "compaction", id: "cmp_test", encrypted_content: "opaque" });
		}
		if (refusal && input.some(i => i.type === "compaction")) {
			return Response.json({ error: refusal }, { status: 400 });
		}
		return stream({ type: "message", role: "assistant", id: `msg_${requests.length}`, status: "completed",
			content: [{ type: "output_text", text: `reply-${requests.length}`, annotations: [] }] },
			settings.autoCompact && requests.length === 2 ? 10_000 : 50);
	});
	const claims = { "https://api.openai.com/auth": { chatgpt_account_id: "test-account" } };
	const authPath = join(cwd, "auth.json");
	writeFileSync(authPath, JSON.stringify({ "openai-codex": { type: "oauth", access: `test.${btoa(JSON.stringify(claims))}.test`,
		refresh: "fixture", expires: Date.now() + 86_400_000 } }));
	const modelRuntime = await ModelRuntime.create({ modelsPath: null, authPath });
	t.after(() => modelRuntime.dispose());
	const model = modelRuntime.getModel("openai-codex", "gpt-6.3-astra");
	const settingsManager = SettingsManager.inMemory({ transport: "sse", retry: { enabled: false }, compaction: { keepRecentTokens: 32 } });
	const resourceLoader = new DefaultResourceLoader({ cwd, agentDir: cwd, settingsManager, noExtensions: true,
		noContextFiles: true, noSkills: true, noPromptTemplates: true, noThemes: true, extensionFactories: [factory, ...(filter ? [filter] : [])] });
	await resourceLoader.reload();
	const sessionManager = SessionManager.create(cwd, cwd);
	const { session, extensionsResult } = await createAgentSession({ cwd, agentDir: cwd, modelRuntime, model,
		settingsManager, resourceLoader, sessionManager, noTools: "all" });
	t.after(() => session.dispose());
	const errors = [...extensionsResult.errors];
	const widgets = [];
	const uiContext = {
		theme: { fg: (_, text) => text }, notify() {},
		setWidget: (key, lines) => widgets.push([key, lines?.join("")]),
	};
	await session.bindExtensions({ mode: "tui", uiContext, onError: e => errors.push(e) });
	await session.prompt("very old history ".repeat(120));
	await session.prompt("recent tail ".repeat(24));
	async function reopen() {
		const manager = SessionManager.open(sessionManager.getSessionFile(), cwd);
		const loader = new DefaultResourceLoader({ cwd, agentDir: cwd, settingsManager, noExtensions: true,
			noContextFiles: true, noSkills: true, noPromptTemplates: true, noThemes: true, extensionFactories: [factory] });
		await loader.reload();
		const { session: restored } = await createAgentSession({ cwd, agentDir: cwd, modelRuntime, model,
			settingsManager, resourceLoader: loader, sessionManager: manager, noTools: "all" });
		t.after(() => restored.dispose());
		await restored.bindExtensions({ mode: "tui", uiContext, onError: e => errors.push(e) });
		return restored;
	}
	return { session, sessionManager, requests, errors, cwd, widgets, modelRuntime, model, reopen };
}

// Exercise actual Pi turn boundaries. A turn_end continuation alone does not retry an error.
for (const refusal of refusals) test(`Codex defaults to native compaction and retries once with the saved text window: ${refusal.message.slice(0, 40)}`, async t => {
	const { session, sessionManager, requests, errors, cwd } = await setup(t, {}, undefined, refusal);
	await session.compact();
	assert.deepEqual(errors, []);
	const checkpoint = sessionManager.getLeafEntry();
	assert.equal(checkpoint.type, "compaction");
	assert.ok(checkpoint.details.nativeCompaction);
	const original = requests.length;
	await session.prompt("continue task");
	assert.deepEqual(errors, []);
	const follow = requests.slice(original);
	assert.equal(follow.length, 2);
	assert.ok(follow[0].some(i => i.type === "compaction"));
	assert.doesNotMatch(JSON.stringify(follow[0]), /reply-/);
	assert.match(JSON.stringify(follow[0]), /recent tail/);
	assert.ok(!follow[1].some(i => i.type === "compaction"));
	assert.ok(JSON.stringify(follow[1]).includes(checkpoint.summary.trim().split("\n")[0]));
	assert.match(JSON.stringify(follow[1]), /recent tail/);
	assert.match(JSON.stringify(follow[1]), /continue task/);
	const reopened = SessionManager.open(sessionManager.getSessionFile(), cwd);
	assert.ok(reopened.getBranch().some(e => e.type === "custom" && e.data === checkpoint.id));
	assert.equal(reopened.buildSessionContext().messages.at(-1).stopReason, "stop");
	await session.prompt("next");
	assert.equal(requests.length, original + 3);
	assert.ok(!requests.at(-1).some(i => i.type === "compaction"));
});

for (const refusal of [null, refusals[0]]) test(`Pi reports actual replay ${refusal ? "rejection after text recovery" : "success"}`, async t => {
	let status;
	const native = pi => {
		const enhance = installNativeCompaction(pi, () => "auto");
		pi.on("session_before_compact", async ({ branchEntries, preparation, signal }, ctx) => {
			status = () => enhance.status(ctx);
			const { firstKeptEntryId, tokensBefore } = preparation;
			return { compaction: await enhance(ctx, branchEntries, { firstKeptEntryId, tokensBefore, summary: "portable" }, signal) };
		});
	};
	const { session, sessionManager, requests, errors, cwd } = await setup(t, {}, undefined, refusal, native);
	await session.compact();
	assert.match(await status(), /已生成，待复用/);
	const before = requests.length;
	await session.prompt("continue task");
	assert.deepEqual(errors, []);
	assert.ok(requests[before].some(i => i.type === "compaction"));
	assert.equal(requests.length, before + (refusal ? 2 : 1));
	assert.match(await status(), refusal ? /临时回退/ : /原生记录已复用/);
	await session.prompt("once more");
	const reopened = SessionManager.open(sessionManager.getSessionFile(), cwd);
	const branch = reopened.getBranch();
	const checkpoint = branch.findLast(e => e.type === "compaction");
	const marks = branch.filter(e => e.type === "custom" && e.data === checkpoint.id);
	assert.deepEqual(marks.map(e => e.customType), [refusal ? "native_compaction_rejected" : "native_compaction_reused"]);
	assert.doesNotMatch(JSON.stringify(requests.at(-1)), /native_compaction_reused/);
});

test("turn_end compacts the filtered prompt and just-finished answer, not hidden history", async t => {
	const filter = pi => pi.on("context", ({ messages }) => ({ messages: messages.slice(1) }));
	const { sessionManager, requests, errors } = await setup(t, { nativeCompaction: true, autoCompact: "8k" }, filter);
	assert.deepEqual(errors, []);
	const entry = sessionManager.getLeafEntry();
	assert.equal(entry.type, "compaction");
	assert.ok(entry.details.nativeCompaction);
	const native = requests.filter(input => input.at(-1).type === "compaction_trigger");
	assert.equal(native.length, 1);
	assert.deepEqual(native[0].slice(0, -2), requests[1]);
	assert.equal(native[0].at(-2).content[0].text, "reply-2");
	assert.doesNotMatch(JSON.stringify(native[0]), /very old history/);
});

for (const first of [true, false]) test(`queued background output survives native compaction (background ${first ? "first" : "last"})`, async t => {
	const factory = pi => {
		if (!first) compaction(pi);
		let turns = 0;
		pi.on("turn_end", event => {
			if (++turns !== 2) return;
			return { entries: [...event.entries, { type: "custom_message", customType: "background-result",
				content: "fresh job result", display: true }], continue: true };
		});
		if (first) compaction(pi);
	};
	const { sessionManager, requests, errors } = await setup(t, { autoCompact: "8k" }, undefined, null, factory);
	assert.deepEqual(errors, []);
	const branch = sessionManager.getBranch();
	const cut = branch.findLastIndex(e => e.type === "compaction");
	assert.ok(branch[cut].details.nativeCompaction);
	assert.equal(branch[cut + 1].customType, "background-result");
	assert.ok(requests.at(-1).some(item => item.type === "compaction"));
	assert.equal(JSON.stringify(requests.at(-1)).split("fresh job result").length, 2);
	assert.equal(requests.slice(0, -1).some(input => JSON.stringify(input).includes("fresh job result")), false);
});

test("manual compaction ignores the automatic threshold switch and honors custom instructions", async t => {
	const { session, sessionManager, requests } = await setup(t, { autoCompact: "off" }, undefined, null);
	await session.compact();
	assert.ok(sessionManager.getLeafEntry().details.nativeCompaction);
	await session.prompt("continue work ".repeat(50));
	await session.prompt("recent work ".repeat(32));
	const start = requests.length;
	await session.compact("Keep the outstanding tasks");
	assert.equal(sessionManager.getLeafEntry().details.textSummaryReason, "instructions");
	assert.equal(sessionManager.getLeafEntry().details.nativeCompaction, undefined);
	assert.ok(!requests.slice(start).some(input => input.some(i => i.type === "compaction_trigger")));
});

test("a manual compact immediately after reload explains how to get a fresh provider request", async t => {
	const { session, sessionManager, requests, errors, widgets } = await setup(t, {}, undefined, null);
	await session.reload();
	assert.match(widgets.at(-1)[1], /先对话一轮/);
	await session.compact();
	assert.deepEqual(errors, []);
	assert.equal(sessionManager.getLeafEntry().details.textSummaryReason, "noRequest");
	assert.equal(requests.length, 3);
	await session.prompt("continue work ".repeat(50));
	await session.prompt("recent work ".repeat(32));
	await session.compact();
	assert.ok(sessionManager.getLeafEntry().details.nativeCompaction);
});

for (const refusal of [null, refusals[0]]) test(`reopen a session with a ${refusal ? "rejected" : "working"} native record`, async t => {
	const { session, requests, errors, widgets, reopen } = await setup(t, {}, undefined, refusal);
	await session.compact();
	await session.prompt("before restart");
	const before = requests.length;
	const restored = await reopen();
	assert.equal(requests.length, before);
	assert.match(widgets.at(-1)[1], refusal ? /已被拒绝.*文本摘要/ : /下轮尝试复用/);
	await restored.prompt("after restart");
	assert.equal(widgets.at(-1)[1], undefined);
	assert.equal(requests.length, before + 1);
	assert.equal(requests.at(-1).some(item => item.type === "compaction"), !refusal);
	assert.deepEqual(errors, []);
});

test("Pi reload, switching models and switching back show a single hint and send the correct window", async t => {
	const { session, sessionManager, requests, errors, widgets, modelRuntime, model } = await setup(t, {}, undefined, null);
	assert.equal(widgets.length, 0);
	await session.compact();
	const checkpoint = sessionManager.getLeafEntry();
	await session.prompt("reuse on this model");
	assert.ok(requests.at(-1).some(item => item.type === "compaction"));
	const before = requests.length;
	await session.reload();
	assert.match(widgets.at(-1)[1], /下轮尝试复用/);
	const other = modelRuntime.getModels(model.provider).find(m => m.id !== model.id);
	await session.setModel(other);
	assert.match(widgets.at(-1)[1], /模型.*不匹配.*文本摘要/);
	assert.equal(requests.length, before);
	await session.prompt("different model");
	assert.equal(widgets.at(-1)[1], undefined);
	assert.ok(!requests.at(-1).some(item => item.type === "compaction"));
	assert.ok(JSON.stringify(requests.at(-1)).includes(checkpoint.summary.trim().split("\n")[0]));
	await session.setModel(model);
	assert.match(widgets.at(-1)[1], /下轮尝试复用/);
	await session.prompt("original model");
	assert.equal(widgets.at(-1)[1], undefined);
	assert.ok(requests.at(-1).some(item => item.type === "compaction"));
	assert.match(JSON.stringify(requests.at(-1)), /different model/);
	assert.equal(sessionManager.getBranch().filter(e => e.customType === "native_compaction_reused").length, 1);
	assert.deepEqual(errors, []);
});

test("explicitly disabling native compaction issues no additional request", async t => {
	const { session, sessionManager, requests, errors } = await setup(t, { nativeCompaction: false });
	await session.compact();
	assert.deepEqual(errors, []);
	assert.equal(sessionManager.getLeafEntry().type, "compaction");
	assert.equal(sessionManager.getLeafEntry().details.nativeCompaction, undefined);
	assert.equal(requests.length, 3);
});
