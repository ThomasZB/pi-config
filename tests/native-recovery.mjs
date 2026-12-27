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

async function setup(t, settings, filter, refusal = refusals[0]) {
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
		if (input.some(i => i.type === "compaction")) {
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
		noContextFiles: true, noSkills: true, noPromptTemplates: true, noThemes: true, extensionFactories: [compaction, ...(filter ? [filter] : [])] });
	await resourceLoader.reload();
	const sessionManager = SessionManager.create(cwd, cwd);
	const { session, extensionsResult } = await createAgentSession({ cwd, agentDir: cwd, modelRuntime, model,
		settingsManager, resourceLoader, sessionManager, noTools: "all" });
	t.after(() => session.dispose());
	const errors = [...extensionsResult.errors];
	await session.bindExtensions({ onError: e => errors.push(e) });
	await session.prompt("very old history ".repeat(120));
	await session.prompt("recent tail ".repeat(24));
	return { session, sessionManager, requests, errors, cwd };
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

test("explicitly disabling native compaction issues no additional request", async t => {
	const { session, sessionManager, requests, errors } = await setup(t, { nativeCompaction: false });
	await session.compact();
	assert.deepEqual(errors, []);
	assert.equal(sessionManager.getLeafEntry().type, "compaction");
	assert.equal(sessionManager.getLeafEntry().details.nativeCompaction, undefined);
	assert.equal(requests.length, 3);
});
