import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { zstdDecompressSync } from "node:zlib";
import { streamSimple } from "@earendil-works/pi-ai/api/openai-codex-responses";
import { streamSimple as streamGateway } from "@earendil-works/pi-ai/api/openai-responses";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { convertToLlm, SessionManager } from "@earendil-works/pi-coding-agent";
import { installNativeCompaction } from "./extensions/compaction/native.ts";
import research from "./extensions/research.ts";

delete process.env.PI_CONFIG_SUBAGENT;
const [model, otherModel] = openaiCodexProvider().getModels();
const gatewayModel = { ...model, provider: "magpie", api: "openai-responses", id: `codex/${model.id}`, baseUrl: "http://127.0.0.1:3425/v1" };
const user = content => ({ role: "user", content, timestamp: Date.now() });
const text = text => ({ type: "text", text });
const wireUser = text => ({ role: "user", content: [{ type: "input_text", text }] });
const developer = { role: "developer", content: "system prompt" };
const trigger = { type: "compaction_trigger" };
const covered = ["old prefix", "inspect"].map(wireUser); // The user's messages stay, word for word.
const checkpoint = n => ({ type: "compaction", id: `cmp_${n}`, encrypted_content: `opaque-${n}` });
const account = "fixture-account";
function token(id) {
	const claims = { sub: "fixture-user", "https://api.openai.com/auth": { chatgpt_account_id: id } };
	return `test.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.test`;
}

// Intercept the final HTTP body, not onPayload: Pi renders one assistant message into
// several input items and may compress the result. Neither auth nor transport is live.
function fixture(t, nativeOutput = n => [checkpoint(n)]) {
	const dir = mkdtempSync(join(tmpdir(), "pi-native-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const requests = [];
	let count = 0;
	t.mock.method(Socket.prototype, "connect", () => { throw Error("Offline test"); });
	t.mock.method(globalThis, "fetch", async (url, { headers, body }) => {
		const payload = JSON.parse(headers.get("content-encoding") === "zstd" ? zstdDecompressSync(body) : body);
		requests.push({ url, headers, payload });
		const output = payload.input.at(-1)?.type === trigger.type ? nativeOutput(++count) : [];
		const events = output.map(item => ({ type: "response.output_item.done", output_index: 0, item }));
		const usage = { input_tokens: 20, output_tokens: 3, total_tokens: 23 };
		events.push({ type: "response.completed", response: { id: "resp_test", status: "completed", usage, output } });
		return new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(""), {
			headers: { "content-type": "text/event-stream" },
		});
	});

	const sm = SessionManager.create(dir, dir);
	sm.appendMessage({ role: "system", content: developer.content, timestamp: Date.now() });
	const prefix = sm.appendMessage(user("old prefix"));
	sm.appendLabelChange(prefix, "before tools"); // /fork removes and re-parents this label.
	const firstKeptEntryId = sm.appendMessage(user("inspect"));
	const usage = { input: 8, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 10,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
	const assistant = { role: "assistant", model: model.id, api: model.api, provider: model.provider, usage, timestamp: Date.now() };
	sm.appendMessage({ ...assistant, providerThinkingLevel: "low", stopReason: "toolUse", content: [
		{ ...text("reading"), textSignature: "msg_1" },
		{ type: "toolCall", id: "call_1|fc_1", name: "read", arguments: { path: "file" } },
	] });
	sm.appendMessage({ role: "toolResult", toolCallId: "call_1|fc_1", toolName: "read", isError: false,
		content: [text("file contents")], timestamp: Date.now() });
	sm.appendMessage({ ...assistant, providerThinkingLevel: "high", stopReason: "stop", content: [{ ...text("finished"), textSignature: "msg_2" }] });
	const baseline = { summary: "portable summary", firstKeptEntryId, tokensBefore: 100, usage, details: { readFiles: ["file"] } };
	return { dir, sm, requests, prefix, baseline };
}

function client(sm, requests, { selected = model, routed = selected, authBase, compactBase, id = account, enabled = true, researchFirst = false, reasoning } = {}) {
	const hooks = {}, notes = {};
	const apiKey = token(id);
	const ctx = {
		cwd: sm.getCwd(), sessionManager: sm, model: selected,
		modelRegistry: {
			getApiKeyAndHeaders: async () => ({ ok: true, apiKey, baseUrl: authBase }),
			streamSimple: (target, context, options) => {
				const baseUrl = (options.onProviderStreamEvent && compactBase) || authBase || target.baseUrl;
				return (target.api === model.api ? streamSimple : streamGateway)({ ...target, baseUrl }, context, { ...options, transport: "sse", env: {} });
			},
		},
	};
	const enhance = installNativeCompaction({
		on: (name, fn) => { hooks[name] = fn; }, getThinkingLevel: () => "off",
	}, () => enabled);
	research({ on: (name, fn) => { notes[name] = fn; }, registerTool() {} });
	hooks.session_start?.({}, ctx);

	async function compact(baseline) {
		await request(); // Pi compacts the most recent filtered request, not the raw log.
		const before = requests.length;
		const result = await enhance(ctx, sm.getBranch(), baseline);
		assert.equal(requests.length, before + 1);
		assert.equal(result.summary, baseline.summary);
		assert.equal(result.firstKeptEntryId, baseline.firstKeptEntryId);
		assert.deepEqual(result.details.readFiles, baseline.details.readFiles);
		assert.equal(result.usage.totalTokens, baseline.usage.totalTokens + 23);
		return sm.appendCompaction(result.summary, result.firstKeptEntryId, result.tokensBefore, result.details, true, result.usage);
	}
	async function request(plain = false) {
		let { messages } = sm.buildSessionContext();
		if (!plain) {
			hooks.turn_start?.({}, ctx);
			for (const extension of researchFirst ? [notes, hooks] : [hooks, notes]) {
				const result = await extension.context_with_system({ messages }, ctx);
				messages = result?.messages ?? messages;
			}
		}
		const result = await ctx.modelRegistry.streamSimple(routed, { messages: convertToLlm(messages) }, {
			apiKey, maxRetries: 0, reasoning,
			onPayload: plain ? undefined : payload => hooks.before_provider_request({ payload }, ctx),
		}).result();
		assert.equal(result.stopReason, "stop", result.errorMessage);
		return requests.at(-1).payload.input;
	}
	return { compact, request, enhance: (baseline, signal) => enhance(ctx, sm.getBranch(), baseline, signal) };
}

test("Codex compacts the entire rendered window; replay keeps the user's words, research and new input, not the covered tool tail", async t => {
	const { sm, requests, baseline } = fixture(t);
	sm.appendCustomEntry("research-focus", "follow the evidence");
	const pi = client(sm, requests);
	const full = await pi.request(true);
	assert.deepEqual(full.map(i => i.type ?? i.role),
		["developer", "user", "user", "message", "function_call", "function_call_output", "message"]);
	assert.equal(full[5].output, "file contents");
	await pi.compact(baseline);
	const { url, headers, payload } = requests.at(-1);
	assert.equal(url, "https://chatgpt.com/backend-api/codex/responses");
	assert.equal(headers.get("x-codex-beta-features"), "remote_compaction_v2");
	assert.equal(payload.store, false);
	assert.deepEqual(payload.input, [...full, trigger]);
	sm.appendMessage(user("inspect")); // Same text as the covered user message, but a new turn.
	sm.appendMessage(user("next question"));
	for (const instance of [pi, client(sm, requests, { researchFirst: true })]) {
		const input = await instance.request();
		const focus = input[4].content[0].text;
		assert.match(focus, /follow the evidence$/);
		assert.deepEqual(input, [developer, ...covered, checkpoint(1), wireUser(focus), wireUser("inspect"), wireUser("next question")]);
	}
});

test("recompaction chains checkpoints; resume, fork and sibling branches select only their own window", async t => {
	const { sm, requests, dir, baseline, prefix } = fixture(t);
	const pi = client(sm, requests);
	const first = await pi.compact(baseline);
	const next = sm.appendMessage(user("delta"));
	sm.appendCustomMessageEntry("update", "new evidence", false);
	await pi.compact({ ...baseline, firstKeptEntryId: next, summary: "second summary" });
	assert.deepEqual(requests.at(-1).payload.input, [developer, ...covered, checkpoint(1), wireUser("delta"), wireUser("new evidence"), trigger]);
	sm.appendMessage(user("after second"));
	const file = sm.getSessionFile();
	const saved = readFileSync(file, "utf8");
	for (const secret of [account, token(account), "fixture-user"]) assert.ok(!saved.includes(secret));
	const resumed = SessionManager.open(file, dir);
	const expected = [developer, ...covered, wireUser("delta"), checkpoint(2), wireUser("after second")];
	assert.deepEqual(await client(resumed, requests).request(), expected);
	const fork = SessionManager.open(resumed.createBranchedSession(resumed.getLeafId()), dir);
	const branch = client(fork, requests);
	assert.deepEqual(await branch.request(), expected);
	fork.branch(first);
	fork.appendMessage(user("sibling"));
	assert.deepEqual(await branch.request(), [developer, ...covered, checkpoint(1), wireUser("sibling")]);
	fork.branch(prefix);
	fork.appendMessage(user("before either"));
	assert.deepEqual(await branch.request(), [developer, wireUser("old prefix"), wireUser("before either")]);
});

test("the last effort update within the compacted tool tail survives replay", async t => {
	const { sm, requests, baseline } = fixture(t);
	const pi = client(sm, requests, { reasoning: "high", selected: { ...model, compat: { ...model.compat, supportsMidConvoEffort: true } } });
	await pi.compact(baseline);
	sm.appendMessage(user("after"));
	const input = await pi.request();
	assert.equal(requests.at(-1).payload.reasoning.effort, "low");
	assert.deepEqual(input, [developer, ...covered, checkpoint(1), { type: "configuration_update", reasoning: { effort: "high" } }, wireUser("after")]);
});

test("a missing or ambiguous checkpoint never replaces the text result", async t => {
	const { sm, requests, baseline } = fixture(t, n => n === 1 ? [] : [checkpoint(1), checkpoint(2)]);
	const pi = client(sm, requests);
	assert.equal(await pi.enhance(baseline), baseline); // No recent request after /resume.
	for (let i = 0; i < 2; i++) {
		await pi.request();
		const result = await pi.enhance(baseline);
		assert.equal(result.summary, baseline.summary);
		assert.deepEqual(result.details, baseline.details);
		assert.equal(result.usage.totalTokens, baseline.usage.totalTokens + 23);
	}
});

async function assertTextFallback(pi) {
	const plain = await pi.request(true);
	assert.match(plain[1].content[0].text, /portable summary/);
	assert.ok(plain.some(i => i.type === "function_call_output"));
	// When rerouting, Pi drops model-specific signatures and assigns position-derived assistant IDs.
	const normalize = item => item.type === "message" && item.id?.startsWith("msg_pi_") ? { ...item, id: "msg_pi_" } : item;
	assert.deepEqual((await pi.request()).map(normalize), plain.map(normalize));
}

test("model, account and settings gate replay without destroying the portable summary or checkpoint", async t => {
	const { sm, requests, baseline } = fixture(t);
	const pi = client(sm, requests);
	const off = client(sm, requests, { enabled: false });
	const proxy = client(sm, requests, { selected: { ...model, baseUrl: "https://example.invalid/backend-api" } });
	assert.deepEqual(await off.enhance(baseline), baseline);
	assert.deepEqual(await proxy.enhance(baseline), baseline);
	assert.deepEqual(await pi.enhance(baseline, AbortSignal.abort()), baseline);
	assert.equal(requests.length, 0);
	await pi.compact(baseline);
	sm.appendMessage(user("new turn"));
	await assertTextFallback(off);
	await assertTextFallback(proxy);
	// Even a matching model ID and official URL cannot opt a different provider or API into Codex replay.
	for (const override of [{ provider: "magpie" }, { provider: "openai" }, { api: "openai-responses" }]) {
		const other = client(sm, requests, { selected: { ...model, ...override } });
		await assertTextFallback(other);
		assert.equal(await other.enhance(baseline), baseline);
	}
	await assertTextFallback(client(sm, requests, { selected: otherModel }));
	await assertTextFallback(client(sm, requests, { id: "different" }));
	// The actual target can change between context_with_system and the provider request.
	await assertTextFallback(client(sm, requests, { routed: otherModel }));
	assert.deepEqual(await pi.request(), [developer, ...covered, checkpoint(1), wireUser("new turn")]);
});

test("tampered session data and later edits to covered context fall back to Pi's intact text window", async t => {
	const { sm, requests, dir, baseline } = fixture(t);
	const pi = client(sm, requests);
	await pi.compact(baseline);
	const file = sm.getSessionFile();
	const original = readFileSync(file, "utf8");
	for (const value of ["old prefix", "opaque-1", "portable summary"]) {
		assert.ok(original.includes(value));
		writeFileSync(file, original.replace(value, `${value} changed`));
		await assertTextFallback(client(SessionManager.open(file, dir), requests));
	}
	writeFileSync(file, original);
	sm.appendContextEdit(baseline.firstKeptEntryId, { content: "corrected request" });
	await assertTextFallback(pi);
});

test("only sent occurrences of repeated user messages survive compaction and replay", async t => {
	const { sm, requests, baseline, prefix } = fixture(t);
	const pi = client(sm, requests);
	const duplicate = sm.appendMessage(user("old prefix"));
	sm.appendContextEdit(prefix, null);
	await pi.compact(baseline);
	assert.deepEqual(sm.getLeafEntry().details.nativeCompaction.users, [baseline.firstKeptEntryId, duplicate]);
	const next = sm.appendMessage(user("old prefix"));
	await pi.compact(baseline);
	assert.deepEqual(sm.getLeafEntry().details.nativeCompaction.users, [baseline.firstKeptEntryId, duplicate, next]);
	assert.deepEqual(await pi.request(), [developer, wireUser("inspect"), wireUser("old prefix"), wireUser("old prefix"), checkpoint(2)]);
});

test("replay verifies the user selection; legacy checkpoints never trust unbound IDs", async t => {
	const { sm, requests, baseline, prefix, dir } = fixture(t);
	sm.appendContextEdit(prefix, null);
	const branch = sm.getBranch();
	await client(sm, requests).compact(baseline);
	const file = sm.getSessionFile();
	const lines = readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line));
	const state = lines.find(e => e.type === "compaction").details.nativeCompaction;
	const reopen = () => {
		writeFileSync(file, lines.map(e => JSON.stringify(e)).join("\n") + "\n");
		return client(SessionManager.open(file, dir), requests);
	};
	assert.deepEqual(state.users, [baseline.firstKeptEntryId]);
	state.users.push(prefix);
	await assertTextFallback(reopen());
	delete state.users;
	await assertTextFallback(reopen());
	// The original v1 digest covered message and edit entries, but not labels or user IDs.
	const hash = data => createHash("sha256").update(JSON.stringify(data)).digest("hex");
	const legacy = createHash("sha256");
	for (const { parentId, ...entry } of branch) if (entry.type !== "label") legacy.update(hash(entry));
	state.version = 1;
	state.contextHash = legacy.update(hash([baseline.summary, baseline.firstKeptEntryId, state.item, model.id, state.accountHash])).digest("hex");
	assert.deepEqual(await reopen().request(), [developer, checkpoint(1)]);
	state.users = [prefix];
	assert.deepEqual(await reopen().request(), [developer, checkpoint(1)]);
});

const size = input => Buffer.byteLength(input.filter(i => i.role === "user").map(i => i.content[0].text).join("")) / 4;

test("a pasted log keeps the words around it across compactions; the user's messages share one budget", async t => {
	const { sm, requests, baseline } = fixture(t);
	const pi = client(sm, requests);
	const log = "2026-12-27 传感器 frame dropped\n".repeat(4_000);
	sm.appendMessage(user(`为什么会丢帧？\n${log}只改 driver.cpp，别动标定。`));
	await pi.compact(baseline);
	for (const n of [1, 2]) {
		sm.appendMessage(user(`next ${n}`));
		const kept = (await pi.request())[3].content[0].text;
		assert.match(kept, /^为什么会丢帧？/);
		assert.match(kept, /只改 driver\.cpp，别动标定。$/);
		assert.match(kept, /\d{5} characters of this message were left out.*session_recall/);
		assert.ok(!kept.includes("\ufffd"));
		assert.ok(kept.length < 4_300);
		await pi.compact({ ...baseline, summary: `summary ${n}` });
	}
	for (let i = 0; i < 40; i++) sm.appendMessage(user(`message ${i} ${"x".repeat(3_000)}`));
	await pi.compact({ ...baseline, summary: "last" });
	const input = await pi.request();
	assert.ok(size(input) > 14_000 && size(input) <= 16_000);
	assert.match(input.at(-2).content[0].text, /^message 39 /);
	assert.equal(input.at(-1).type, "compaction");
});

test("gateway checkpoints follow the effective auth URL and never compact through a different target", async t => {
	const { sm, requests, baseline } = fixture(t);
	const authBase = "http://localhost:8731/v1", other = "http://localhost:8732/v1";
	const pi = client(sm, requests, { selected: gatewayModel, authBase });
	await pi.compact(baseline);
	assert.equal(requests.at(-1).url, `${authBase}/responses`);
	assert.deepEqual((await pi.request()).slice(1), [...covered, checkpoint(1)]);
	await assertTextFallback(client(sm, requests, { selected: gatewayModel, authBase: other }));
	const rerouted = client(sm, requests, { selected: gatewayModel, authBase, compactBase: other });
	await rerouted.request();
	const before = requests.length;
	assert.equal((await rerouted.enhance(baseline)).details.nativeCompaction, undefined);
	assert.equal(requests.length, before);
});

test("a local magpie gateway replays Codex's own item, and its plain summary never replaces Pi's", async t => {
	const { sm, requests, baseline } = fixture(t);
	const remote = client(sm, requests, { selected: { ...gatewayModel, baseUrl: "http://example.invalid:3425/v1" } });
	await remote.request();
	assert.equal(await remote.enhance(baseline), baseline);
	const pi = client(sm, requests, { selected: gatewayModel });
	await pi.compact(baseline);
	assert.equal(requests.at(-1).url, "http://127.0.0.1:3425/v1/responses");
	sm.appendMessage(user("new turn"));
	assert.deepEqual((await pi.request()).slice(1), [...covered, checkpoint(1), wireUser("new turn")]);
	await assertTextFallback(client(sm, requests)); // Another route is another account as far as Pi can tell.

	const plain = fixture(t, n => [n === 1 ? { ...checkpoint(n), encrypted_content: "magpie1:c3VtbWFyeQ==" } : checkpoint(n)]);
	const selected = { ...gatewayModel };
	const summarized = client(plain.sm, plain.requests, { selected });
	await summarized.request();
	assert.deepEqual((await summarized.enhance(plain.baseline)).details, plain.baseline.details);
	await summarized.request();
	const before = plain.requests.length;
	assert.equal(await summarized.enhance(plain.baseline), plain.baseline); // Asked once, not at every compaction.
	assert.equal(plain.requests.length, before);
	selected.baseUrl = "http://127.0.0.1:3436/v1";
	await summarized.compact(plain.baseline);
	assert.deepEqual(plain.sm.getLeafEntry().details.nativeCompaction.item, checkpoint(2));
});
