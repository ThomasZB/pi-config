import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import checkpoint from "./extensions/git-checkpoint.ts";
import memory from "./extensions/memory.ts";
import plan from "./extensions/plan-mode/index.ts";
import { extractTodoItems, extractDoneSteps, allStepsComplete } from "./extensions/plan-mode/utils.ts";
import prettyFooter from "./extensions/pretty-footer.ts";
import prettyUI from "./extensions/pretty-ui.ts";
import { selectWindowsWithFastModel } from "./extensions/session-recall.ts";
import subagent from "./extensions/subagent/index.ts";
import { createScoutGuard } from "./extensions/subagent/scout-guard.ts";
import todo from "./extensions/todo.ts";

const noop = () => {};
const theme = { fg: (_, text) => text, bold: String, strikethrough: String };
function register(extension, overrides = {}) {
	const hooks = {}, commands = {}, messages = [], records = [];
	let tool;
	extension({
		on: (event, fn) => { hooks[event] = fn; },
		registerTool: (value) => { tool = value; },
		registerCommand: (key, value) => { commands[key] = value; },
		registerFlag: noop, registerShortcut: noop, registerToolRenderer: noop,
		appendEntry: noop, appendUsage: record => records.push(record),
		sendMessage: (message, opts) => messages.push({ message, opts }),
		getFlag: () => true, getActiveTools: () => ["read", "edit"], setActiveTools: noop,
		getThinkingLevel: () => "off", ...overrides,
	});
	return { hooks, tool, commands, messages, records };
}

test("session start clears the previous checkpoint", async () => {
	const { hooks } = register(checkpoint, { exec: async () => ({ stdout: "ref", code: 0 }) });
	let prompts = 0;
	const ctx = { hasUI: true, sessionManager: { getLeafEntry: () => ({ id: "leaf" }) },
		ui: { notify: noop, select: async () => { prompts++; } } };
	await hooks.turn_start({}, ctx);
	await hooks.session_before_fork({ entryId: "leaf" }, ctx);
	assert.equal(prompts, 1);
	await hooks.session_start({}, ctx);
	await hooks.session_before_fork({ entryId: "leaf" }, ctx);
	assert.equal(prompts, 1);
});

test("judge omits reasoning where supported and chooses the lowest supported fallback", async () => {
	for (const [thinkingLevelMap, expected] of [[{}, undefined], [{ off: null, minimal: null }, "low"]]) {
		let options;
		const ctx = { hasUI: false, modelRegistry: { streamSimple(_model, _context, opts) {
			options = opts;
			return { result: async () => ({ stopReason: "stop", content: [{ type: "text", text: '{"cluttered":true,"close":[1],"keep":[]}' }] }) };
		} } };
		const result = await selectWindowsWithFastModel({ provider: "test", id: "judge", reasoning: true, thinkingLevelMap }, ctx, [{ seq: 1 }], [], "");
		assert.equal(options.reasoning, expected);
		assert.equal(Object.hasOwn(options, "reasoning"), expected !== undefined);
		assert.equal(options.maxTokens, 400);
		assert.ok(result.closeSeqs.has(1));
	}
});

test("plans keep the last draft, action, full text and completion variants", async () => {
	const step = "Delete `old/**/*.ts` after " + "测试".repeat(70);
	const text = `Plan:\n1. Discard\n## **Plan:**\n1. ${step}\n2. 测试`;
	assert.deepEqual(extractTodoItems(text).map(t => t.text), [step, "测试"]);
	assert.deepEqual(extractDoneSteps("[DONE:1] [Done: 2] [DONE 3] Step 4 finished. Step 5 is not done"), [1, 2, 3, 4]);
	assert.equal(allStepsComplete("If all steps are complete, stop"), false);
	assert.equal(allStepsComplete("All steps are complete."), true);
	const { hooks, commands, messages } = register(plan);
	assert.ok(commands["plan-todos"] && !commands.todos);
	const ctx = { hasUI: true, sessionManager: { getEntries: () => [] }, ui: { theme, setStatus: noop, notify: noop, setWidget: noop, select: (_, choices) => choices[0] } };
	const answer = text => ({ role: "assistant", stopReason: "stop", content: [{ type: "text", text }] });
	await hooks.session_start({}, ctx);
	await hooks.agent_end({ messages: [answer(text)] }, ctx);
	assert.ok(messages.at(-1).message.content.includes(step));
	const message = answer("[Done: 1] [DONE 2]");
	await hooks.turn_end({ message }, ctx);
	await hooks.agent_end({ messages: [message] }, ctx);
	assert.equal(messages.at(-1).message.customType, "plan-complete");
	assert.deepEqual(messages.at(-1).opts, { deliverAs: "nextTurn" });
});

test("memory queue returns each mutation's actual outcome", async () => {
	const { tool } = register(memory);
	const cwd = mkdtempSync(resolve("memory-"));
	const run = params => tool.execute("", params, undefined, undefined, { cwd });
	await Promise.all(["first", "second"].map(content => run({ action: "add", content })));
	await run({ action: "replace", match: "first", content: "updated" });
	await run({ action: "remove", match: "second" });
	const file = readFileSync(resolve(cwd, ".pi/MEMORY.md"), "utf8");
	assert.match(file, /updated/);
	assert.doesNotMatch(file, /first|second/);
});

test("unknown todo result still renders", () => {
	const { tool } = register(todo);
	assert.ok(tool.renderResult({ details: { action: "unknown" }, content: [{ type: "text", text: "failed" }] }, {}, theme).render(80).length);
});

test("scout detects long repeated tool sequences without matching distinct requests", () => {
	const guard = createScoutGuard();
	for (let i = 0; i < 36; i++) {
		const reason = guard.check({ content: [{ type: "toolCall", id: String(i), name: "read", arguments: { path: i % 18 } }] }, i + 1);
		assert.equal(Boolean(reason), i === 35);
	}
	assert.equal(guard.check({ content: [{ type: "text", text: "done" }] }, 50), undefined);
});

async function dispatch(t, params, limits = {}) {
	const { records, tool } = register(subagent);
	const cwd = mkdtempSync(resolve("dispatch-"));
	mkdirSync(resolve(cwd, ".pi"));
	writeFileSync(resolve(cwd, ".pi/settings.json"), JSON.stringify({ fastModel: "test/fast", subagent: { scout: limits } }));
	const ctx = { cwd, hasUI: false, model: { id: "parent", provider: "test" }, thinkingLevel: "high",
		modelRegistry: { getAvailable: () => [], getAll: () => [],
			find: (provider, id) => provider === "test" && id === "fast" ? { provider, id } : undefined,
			getApiKeyAndHeaders: async () => ({ ok: true }) } };
	const original = process.argv[1];
	process.argv[1] = resolve("fake-pi.mjs");
	t.after(() => { process.argv[1] = original; });
	const result = await tool.execute("", params, AbortSignal.timeout(12000), undefined, ctx);
	return { records, result };
}

test("parallel loop termination preserves partial text, child usage and worker success", async t => {
	const { result, records } = await dispatch(t, { tasks: [{ agent: "scout", task: "repeat" }, { agent: "worker", task: "ok" }] });
	const [scout, worker] = result.details.results;
	assert.match(scout.errorMessage, /repeated.*\nPartial output: result 3/);
	assert.equal(scout.model, "test/fast");
	assert.equal(worker.exitCode, 0);
	assert.equal(worker.model, "test/parent");
	assert.equal(records.filter(r => r.note === "scout").length, 3);
	assert.equal(records.filter(r => r.note === "worker").length, 3);
	assert.equal(records.filter(r => r.model === "nested").length, 1);
	const { hooks } = register(prettyFooter);
	let factory;
	const entries = [{ type: "message", message: { role: "assistant", usage: records[0].usage } }, ...records.map(r => ({ type: "usage", ...r }))];
	const ctx = { hasUI: true, ui: { setFooter: f => { factory = f; } }, getContextUsage: noop,
		sessionManager: { getSessionId: noop, getLeafId: noop, getEntries: () => entries, getCwd: () => "/", getSessionName: noop } };
	await hooks.session_start({}, ctx);
	const footer = factory({}, theme, { onBranchChange: noop, getGitBranch: noop, getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1 });
	assert.match(footer.render(200)[1], /↑49 ↓21.*\$0\.210.*1 turn\b/);
});

test("scout uses the fast model while planner, reviewer and worker inherit the session", async t => {
	const chain = ["scout", "planner", "reviewer", "worker"].map(agent => ({ agent, task: "model" }));
	const { result } = await dispatch(t, { chain }, { maxTurns: 2 });
	assert.deepEqual(result.details.results.map(r => r.messages.at(-1).content[0].text), [
		"test/fast off", "test/parent high", "test/parent high", "test/parent high",
	]);
});

test("turn cap stops a chain before the next agent starts", async t => {
	const { result } = await dispatch(t, { chain: [{ agent: "scout", task: "repeat" }, { agent: "worker", task: "ok" }] }, { maxTurns: 2 });
	assert.equal(result.details.results.length, 1);
	assert.match(result.details.results[0].errorMessage, /limit of 2 turns/);
});

test("deadline kills a child ignoring SIGTERM", async t => {
	const { result } = await dispatch(t, { agent: "scout", task: "hang" }, { timeoutSeconds: 1 });
	assert.match(result.content[0].text, /timed out after 1s/);
});

test("pretty editor accepts bracketed paste and renders the text", async () => {
	const { hooks } = register(prettyUI);
	let factory;
	await hooks.session_start({}, { hasUI: true, ui: { theme, setEditorComponent: f => { factory = f; } } });
	const editor = factory({ requestRender: noop, terminal: { rows: 24, columns: 80 } }, { borderColor: String }, { matches: () => false });
	editor.handleInput("\x1b[200~hello\x1b[201~");
	assert.equal(editor.getText(), "hello");
	assert.ok(editor.render(80).join("").includes("hello"));
});
