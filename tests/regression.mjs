import test from "node:test";
import { AssistantMessageComponent, CompactionSummaryMessageComponent, createReadTool, getMarkdownTheme, InteractiveMode, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, ScrollView, visibleWidth } from "@earendil-works/pi-tui";
import { stripVTControlCharacters } from "node:util";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import background from "./extensions/background.ts";
import checkpoint from "./extensions/git-checkpoint.ts";
import memory from "./extensions/memory.ts";
import plan from "./extensions/plan-mode/index.ts";
import { extractTodoItems, extractDoneSteps, allStepsComplete } from "./extensions/plan-mode/utils.ts";
import prettyFooter from "./extensions/pretty-footer.ts";
import prettyUI from "./extensions/pretty-ui.ts";
import sessionRecall, { selectWindowsWithFastModel } from "./extensions/session-recall.ts";
import subagent from "./extensions/subagent/index.ts";
import scoutBudget, { createScoutGuard } from "./extensions/subagent/scout-guard.ts";
import { copyOptions, smartCopy } from "./extensions/smart-copy.ts";
import todo from "./extensions/todo.ts";

import { loadThemeFromPath, setThemeInstance } from "./node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";

// The suite itself may be launched by a worker.
delete process.env.PI_CONFIG_SUBAGENT;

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

test("copy only complete fenced blocks, preserving literal content", () => {
	const source = "`inline`\n\n    indented\n\n````md\n```js\n  foo()\n```\n````\n\n> ~~~\n>   x  \n> ~~~\n\n```\nunfinished";
	assert.deepEqual(copyOptions(source).blocks.map(b => b.text), ["```js\n  foo()\n```", "  x  "]);
});

test("smart copy bypasses picker for one block and supports history, digits, plain text and cancel", async () => {
	const copied = [], notices = [], branch = [];
	const add = text => branch.push({ type: "message", message: { role: "assistant", content: [
		{ type: "thinking", thinking: "hidden" }, { type: "text", text },
	] } });
	let inputs;
	const ctx = { mode: "tui", sessionManager: { getBranch: () => branch }, ui: {
		notify: (...args) => notices.push(args),
		custom(factory) {
			let result, finished = false;
			const picker = factory({ requestRender: noop }, theme, { matches: (data, key) => key === `tui.select.${data}` },
				text => { finished = true; result = text; });
			assert.ok(picker.render(22).every(line => visibleWidth(line) <= 22));
			for (const input of inputs) picker.handleInput(input);
			assert.ok(finished);
			return result;
		},
	} };
	const run = (quick = true) => smartCopy(ctx, quick, text => copied.push(text));
	add("**早**\n\n```sh\n  echo ok\n```");
	await run();
	inputs = ["cancel"];
	await run(false);
	add("```\nfirst\n```\n\n~~~json\n{}\n~~~");
	inputs = ["2"];
	await run();
	inputs = ["\x1b[D", "confirm"];
	await run();
	add("**Hello** `world`");
	inputs = ["down", "confirm"];
	await run();
	inputs = ["1"];
	await run();
	assert.deepEqual(copied, ["  echo ok", "{}", "  echo ok", "Hello world", "**Hello** `world`"]);
	await smartCopy(ctx, true, async () => { throw Error("denied"); });
	assert.equal(notices.at(-1)[1], "error");
});

test("read deduplication follows Pi's handling of @ and spaces in file names", async () => {
	const { hooks } = register(sessionRecall);
	const content = [{ type: "text", text: "same contents\n".repeat(100) }];
	const branch = [
		{ id: "a", type: "message", message: { role: "assistant", content: [
			{ type: "toolCall", id: "first", name: "read", arguments: { path: "types/a.ts" } },
		] } },
		{ id: "b", type: "message", message: { role: "toolResult", toolCallId: "first", toolName: "read", content } },
	];
	const ctx = { isProjectTrusted: () => false, cwd: process.cwd(), sessionManager: {
		getBranch: () => branch, getSessionId: () => "paths", getSessionFile: noop,
	} };
	const read = path => hooks.tool_result({ toolName: "read", toolCallId: "next", input: { path }, content }, ctx);
	const tool = createReadTool(ctx.cwd, { operations: { access: noop, readFile: async path => Buffer.from(path) } });
	for (const path of ["./types/a.ts", "@types/a.ts", " types/a.ts", "types/a.ts "]) {
		const result = await tool.execute("probe", { path });
		const sameFile = result.content[0].text === resolve(ctx.cwd, "types/a.ts");
		assert.equal(Boolean((await read(path))?.details.deduplicatedFromSeq), sameFile, path);
	}
});

test("native compaction never deduplicates a read or recall against the text-only fallback tail", async () => {
	const { hooks, tool } = register(sessionRecall);
	const args = { action: "read", seq: 1 };
	const content = [{ type: "text", text: "original file contents\n".repeat(60) }];
	const branch = [
		{ id: "u", type: "message", message: { role: "user", content: "original question" } },
		{ id: "a", type: "message", message: { role: "assistant", content: [
			{ type: "toolCall", id: "file", name: "read", arguments: { path: "a.ts" } },
			{ type: "toolCall", id: "recall", name: "session_recall", arguments: args },
		] } },
		...["read", "session_recall"].map((toolName, i) => ({ id: "r" + i, type: "message",
			message: { role: "toolResult", toolCallId: i ? "recall" : "file", toolName, content } })),
		{ id: "c", type: "compaction", firstKeptEntryId: "a", summary: "summary", details: { nativeCompaction: { provider: "demo", model: "source" } } },
	];
	const ctx = { isProjectTrusted: () => false, cwd: process.cwd(), model: { provider: "demo", id: "source" }, sessionManager: { getBranch: () => branch, getSessionId: () => "native", getSessionFile: noop } };
	const read = () => hooks.tool_result({ toolName: "read", toolCallId: "new", input: { path: "a.ts" }, content }, ctx);
	const recall = params => tool.execute("new", params, undefined, undefined, ctx);
	assert.equal(await read(), undefined);
	assert.match((await recall(args)).content[0].text, /original question/);
	assert.match((await recall({ action: "search", scope: "compacted", query: "original file" })).content[0].text, /toolResult.*read/);
	ctx.model.id = "other";
	assert.ok((await read()).details.deduplicatedFromSeq);
	ctx.model.id = "source";
	assert.equal(await read(), undefined);
	branch.push({ type: "custom", customType: "native_compaction_rejected", data: "c" });
	assert.ok((await read()).details.deduplicatedFromSeq);
	assert.ok((await recall(args)).details.deduplicated);
	assert.match((await recall({ ...args, max_chars: 12000 })).content[0].text, /original question/);
});

test("fork restores tracked files to the message it starts from and saves what it overwrites", async t => {
	const repo = mkdtempSync(resolve(tmpdir(), "pi-checkpoint-"));
	t.after(() => rmSync(repo, { recursive: true, force: true }));
	const exec = async (command, args) => {
		const { status, stdout, stderr } = spawnSync(command, args, { cwd: repo, encoding: "utf8",
			env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
		return { code: status, stdout, stderr };
	};
	const git = async (...args) => (await exec("git", args)).stdout.trim();
	const file = resolve(repo, "a.txt"), write = text => writeFileSync(file, text), read = () => readFileSync(file, "utf8");
	await git("init", "-q");
	write("base"); await git("add", "."); await git("commit", "-qm", "base");

	const { hooks } = register(checkpoint, { exec });
	const notes = [], entries = { u1: { parentId: null }, a1: { parentId: "u1" }, u2: { parentId: "a1" }, a2: { parentId: "u2" } };
	let leaf, prompts = 0;
	const ctx = { hasUI: true, sessionManager: { getLeafEntry: () => leaf && { id: leaf }, getEntry: id => entries[id] },
		ui: { notify: text => notes.push(text), select: async (_, options) => { prompts++; return options[0]; } } };
	// Pi starts a turn before it stores the message that asked for it.
	await hooks.turn_start({}, ctx);
	write("one"); leaf = "a1";
	await hooks.turn_start({}, ctx);
	write("two");

	await hooks.session_before_fork({ entryId: "a2", position: "at" }, ctx);
	assert.equal(prompts, 0, "a clone keeps the code");
	await hooks.session_before_fork({ entryId: "u2", position: "before" }, ctx);
	assert.equal(read(), "one");
	await exec("sh", ["-c", notes[0].split("Undo with: ")[1]]);
	assert.equal(read(), "two");
	assert.match(await git("stash", "list"), /before restoring a checkpoint/);

	await git("commit", "-qam", "two");
	await hooks.session_before_fork({ entryId: "u1", position: "before" }, ctx);
	assert.equal(read(), "base", "a clean tree is a checkpoint too");
	await exec("sh", ["-c", notes[1].split("Undo with: ")[1]]);
	assert.equal(read(), "two");
	await hooks.session_start({}, ctx);
	await hooks.session_before_fork({ entryId: "u2", position: "before" }, ctx);
	assert.equal(prompts, 2);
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

test("the memory section stays as it was until a compaction; the user's own notes arrive as messages", async () => {
	const { tool, hooks, commands, messages } = register(memory);
	const cwd = mkdtempSync(resolve("memory-"));
	const ctx = { cwd, ui: { notify: noop } };
	const section = async () => {
		const sections = {};
		await hooks.before_agent_start({ systemPromptOptions: { sections } }, ctx);
		return sections.persistent_memory;
	};
	await commands.remember.handler("before the first prompt", ctx);
	assert.equal(messages.length, 0, "the first prompt will read it from the file");
	const first = await section();
	assert.match(first, /before the first prompt/);
	await tool.execute("", { action: "add", content: "from the model" }, undefined, undefined, ctx);
	await commands.remember.handler("from the user", ctx);
	assert.equal(await section(), first);
	assert.equal(messages.length, 1);
	assert.match(messages[0].message.content, /from the user/);
	hooks.session_compact({}, ctx);
	assert.match(await section(), /from the model[^]*from the user/);
});

test("recall text goes into prompt sections and never replaces the prompt", async () => {
	const { hooks } = register(sessionRecall);
	const entries = [
		{ type: "message", id: "u1", parentId: null, timestamp: new Date(0).toISOString(), message: { role: "user", content: "earlier question" } },
		{ type: "message", id: "u2", parentId: "u1", timestamp: new Date(1).toISOString(), message: { role: "user", content: "kept question" } },
		{ type: "compaction", id: "c1", parentId: "u2", timestamp: new Date(2).toISOString(), summary: "s", firstKeptEntryId: "u2", tokensBefore: 1 },
	];
	const ctx = { isProjectTrusted: () => false, cwd: mkdtempSync(resolve("recall-")), sessionManager: {
		getBranch: () => entries, getEntries: () => entries, getSessionId: () => "s1", getSessionFile: () => undefined,
		getSessionDir: () => mkdtempSync(resolve("sessions-")), getLeafId: () => "c1" } };
	const sections = { other: "kept", compacted_history_recall: "stale", project_session_continuity: "stale" };
	assert.equal(await hooks.before_agent_start({ systemPrompt: "base", systemPromptOptions: { sections } }, ctx), undefined);
	assert.equal(sections.other, "kept");
	assert.match(sections.compacted_history_recall, /#1[^]*earlier question/);
	assert.equal(sections.project_session_continuity, undefined);
});

test("plan mode runs read-only subagents and blocks the ones that write", async () => {
	const { hooks, commands } = register(plan);
	const ctx = { ui: { notify: noop, setStatus: noop, setWidget: noop, theme } };
	const call = input => hooks.tool_call({ toolName: "subagent", input }, ctx);
	assert.equal(await call({ agent: "worker", task: "x" }), undefined);
	await commands.plan.handler("", ctx);
	assert.equal(await call({ agent: "scout", task: "x" }), undefined);
	assert.equal(await call({ tasks: [{ agent: "planner", task: "x" }, { agent: "reviewer", task: "y" }] }), undefined);
	for (const input of [{ agent: "worker", task: "x" }, { tasks: [{ agent: "scout", task: "x" }, { agent: "worker", task: "y" }] },
		{ chain: [{ agent: "worker", task: "x" }] }]) assert.equal((await call(input)).block, true);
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

async function dispatch(t, params, limits = {}, update, projectAgents = {}) {
	const { records, tool } = register(subagent);
	const cwd = mkdtempSync(resolve("dispatch-"));
	mkdirSync(resolve(cwd, ".pi/agents"), { recursive: true });
	for (const [name, config] of Object.entries(projectAgents)) {
		writeFileSync(resolve(cwd, ".pi/agents", name + ".md"), `---\nname: ${name}\ndescription: Test agent\n${config}\n---\nTest`);
	}
	writeFileSync(resolve(cwd, ".pi/settings.json"), JSON.stringify({ fastModel: "test/fast", subagent: { scout: limits } }));
	const ctx = { isProjectTrusted: () => true, cwd, hasUI: false, model: { id: "parent", provider: "test" }, thinkingLevel: "high",
		modelRegistry: { getAvailable: () => [], getAll: () => [],
			find: (provider, id) => provider === "test" && id === "fast" ? { provider, id } : undefined,
			getApiKeyAndHeaders: async () => ({ ok: true }) } };
	const original = process.argv[1];
	process.argv[1] = resolve("fake-pi.mjs");
	t.after(() => { process.argv[1] = original; });
	const result = await tool.execute("", params, AbortSignal.timeout(12000), update, ctx);
	return { records, result };
}

test("parallel reports queued and live workers until their subprocesses exit", async t => {
	const tasks = Array.from({ length: 5 }, () => ({ agent: "worker", task: "progress" }));
	const updates = [];
	const { result } = await dispatch(t, { tasks }, {}, partial => updates.push(partial));
	const first = updates[0].details.results;
	assert.ok(first.every(r => r.exitCode === -1));
	assert.equal(first.filter(r => r.startedAt === undefined).length, 4);
	assert.match(updates[0].content[0].text, /0\/5 done, 1 running, 4 queued/);
	assert.ok(updates.length < 50, "token deltas should not trigger one update each");
	for (let i = 0; i < tasks.length; i++) {
		const rows = updates.map(update => update.details.results[i]);
		assert.ok(rows.some(r => r.activity === "思考中"));
		const reading = rows.find(r => r.activity === "read main.ts");
		assert.equal(reading.exitCode, -1);
		assert.equal(reading.usage.turns, 1);
		assert.equal(reading.messages.length, 1);
		assert.equal(result.details.results[i].exitCode, 0);
		assert.ok(result.details.results[i].durationMs >= 0);
	}
	assert.match(updates.at(-1).content[0].text, /5\/5 done, 0 running, 0 queued/);
});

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
	const ctx = { isProjectTrusted: () => false, hasUI: true, ui: { setFooter: f => { factory = f; } }, getContextUsage: noop,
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

test("worker inherits the session model and thinking; scout uses the fast model", async t => {
	const tasks = ["worker", "scout"].map(agent => ({ agent, task: "model" }));
	const { result } = await dispatch(t, { tasks });
	assert.deepEqual(result.details.results.map(r => r.messages.at(-1).content[0].text), [
		"test/parent high", "test/fast off",
	]);
});

test("subagents pass max from frontmatter and model suffix to Pi", async t => {
	const chain = ["explicit", "suffix"].map(agent => ({ agent, task: "model" }));
	const { result } = await dispatch(t, { chain, agentScope: "project" }, {}, undefined, {
		explicit: "model: test/fast\nthinking: max",
		suffix: "model: test/fast:max",
	});
	assert.deepEqual(result.details.results.map(r => r.messages.at(-1).content[0].text), [
		"test/fast max", "test/fast max",
	]);
});

test("subagents nest two layers; the second one cannot start more", async t => {
	t.after(() => { delete process.env.PI_CONFIG_SUBAGENT; });
	const depth = async () => (await dispatch(t, { agent: "worker", task: "depth" })).result.content[0].text;
	assert.equal(await depth(), "1");
	process.env.PI_CONFIG_SUBAGENT = "1";
	assert.equal(await depth(), "2");
	process.env.PI_CONFIG_SUBAGENT = "2";
	assert.equal(register(subagent).tool, undefined);
	assert.equal(register(background).tool, undefined);
});

test("long subagent output keeps its head, tail and a private file in every mode", async t => {
	const long = { agent: "worker", task: "long" };
	const check = (text, bound) => {
		assert.ok(text.length < bound, `${text.length}`);
		assert.match(text, /HEADx+\n\n\[\d+ of 80008 characters omitted\. Full text: [^\]]+\]\n\nx+TAIL/);
		for (const [, file] of text.matchAll(/Full text: ([^\]]+)\]/g)) {
			assert.equal(readFileSync(file, "utf8").length, 80_008);
			if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
			rmSync(file);
		}
	};
	check((await dispatch(t, long)).result.content[0].text, 31_000);
	check((await dispatch(t, { tasks: [long, long, long] })).result.content[0].text, 62_000);
	const { result } = await dispatch(t, { chain: [long, { agent: "worker", task: "echo {previous}" }] });
	const passed = result.details.results[1].task;
	assert.ok(passed.length < 31_000);
	check(passed, 31_000);
});

test("a chain passes text with replacement patterns on unchanged", async t => {
	const { result } = await dispatch(t, { chain: [{ agent: "worker", task: "patterns" }, { agent: "worker", task: "echo {previous}" }] });
	assert.equal(result.details.results[1].task, "echo a $& b $' c $$");
});

test("turn cap stops a chain before the next agent starts", async t => {
	const { result } = await dispatch(t, { chain: [{ agent: "scout", task: "repeat" }, { agent: "worker", task: "ok" }] }, { maxTurns: 2 });
	assert.equal(result.details.results.length, 1);
	assert.match(result.details.results[0].errorMessage, /limit of 2 turns/);
});

test("scout reserves its final request and respects separate time and turn limits", () => {
	const defaults = createScoutGuard({ timeoutSeconds: 2_147_484, idleTimeoutSeconds: 0 });
	assert.deepEqual([defaults.timeoutSeconds, defaults.idleTimeoutSeconds, defaults.maxTurns], [600, 120, 50]);
	for (const byTime of [true, false]) {
		const handlers = {};
		const flags = { "scout-turns": "3", "scout-wrap-at": String(Date.now() + 10000) };
		scoutBudget({ registerFlag: noop, getFlag: key => flags[key], on: (name, hook) => { handlers[name] = hook; } });
		const messages = [{ role: "system", toolsAdded: [{name: "read"}] }, { role: "user", content: "task" }];
		handlers.turn_start({ turnIndex: 0 });
		assert.equal(handlers.context_with_system({ messages }), undefined);
		if (byTime) flags["scout-wrap-at"] = String(Date.now() - 1);
		handlers.turn_start({ turnIndex: byTime ? 1 : 2 });
		const final = handlers.context_with_system({ messages }).messages;
		assert.deepEqual(final[0].toolsAdded, []);
		assert.match(final.at(-1).content, /Finish now.*original task/);
		assert.equal(messages[0].toolsAdded.length, 1);
		assert.equal(messages.length, 2);
	}
});

test("idle Scout returns partial text and source references without raw tool data", async t => {
	const { result } = await dispatch(t, { agent: "scout", task: "partial" }, { timeoutSeconds: 5, idleTimeoutSeconds: 1 });
	assert.equal(result.isError, true);
	const text = result.content[0].text;
	assert.match(text, /no progress for 1s/);
	assert.match(text, /Partial output: found the bug/);
	assert.match(text, /src\/other.ts:21, docs\/notes.md, src\/file.ts:7/);
	assert.doesNotMatch(text, /private|raw|missing/);
});

test("streamed deltas extend the idle deadline", async t => {
	const { result } = await dispatch(t, { agent: "scout", task: "streaming" }, { idleTimeoutSeconds: 1, timeoutSeconds: 4 });
	assert.equal(result.content[0].text, "result 1");
});

test("continued streaming cannot extend the total deadline", async t => {
	const hard = await dispatch(t, { agent: "scout", task: "streaming" }, { timeoutSeconds: 1 });
	assert.match(hard.result.content[0].text, /timed out after 1s/);
});

test("deadline kills a child ignoring SIGTERM", async t => {
	const { result } = await dispatch(t, { agent: "scout", task: "hang" }, { timeoutSeconds: 1 });
	assert.match(result.content[0].text, /timed out after 1s/);
});

test("Codex quota uses reported windows, not fixed primary/secondary labels", async t => {
	const { hooks, commands } = register(prettyFooter);
	let factory, note;
	const reset_at = Math.floor(Date.now() / 1000) + 3600;
	const model = { provider: "openai-codex", id: "test", contextWindow: 272000 };
	const ctx = { model, isProjectTrusted: () => false, hasUI: true, getContextUsage: noop,
		ui: { setFooter: f => { factory = f; }, notify: msg => { note = msg; } },
		sessionManager: { getSessionId: noop, getLeafId: noop, getEntries: () => [], getCwd: () => "/test", getSessionName: noop },
		modelRegistry: { isUsingOAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true,
			apiKey: "test." + Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "demo" } })).toString("base64url") + ".test" }) } };
	await hooks.session_start({}, ctx);
	const footer = factory({}, theme, { onBranchChange: noop, getGitBranch: noop, getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1 });
	const line = () => footer.render(120)[1];
	const data = { type: "codex.rate_limits", rate_limits: { primary: { window_minutes: 10080, used_percent: 2, reset_at }, secondary: null } };
	hooks.provider_stream_event({ provider: "openai-codex", data });
	assert.match(line(), /7d 98% left/);
	assert.doesNotMatch(line(), /5h/);
	hooks.after_provider_response({ headers: { "x-codex-primary-window-minutes": "300", "x-codex-primary-used-percent": "100", "x-codex-primary-reset-at": String(reset_at) } }, ctx);
	assert.match(line(), /5h 0% left/);
	const fetchMock = t.mock.method(globalThis, "fetch", async () => Response.json({ rate_limit: {
		primary_window: { limit_window_seconds: 18000, used_percent: 18, reset_at },
		secondary_window: { limit_window_seconds: 604800, used_percent: 36, reset_at },
	} }));
	await commands.usage.handler("", ctx);
	assert.match(note, /5h 剩余 82%.*重置\n7d 剩余 64%/);
	assert.match(line(), /5h 82% left.*7d 64% left/);
	fetchMock.mock.mockImplementation(async () => { throw Error("offline"); });
	await commands.usage.handler("", ctx);
	assert.match(note, /刷新失败/);
	model.provider = "magpie";
	await commands.usage.handler("", ctx);
	assert.equal(fetchMock.mock.callCount(), 2);
	assert.doesNotMatch(line(), /left/);
	model.provider = "openai-codex";
	hooks.model_select();
	assert.doesNotMatch(line(), /left/);
});

test("footer budgets for the project, model and context before optional labels", async () => {
	const { hooks } = register(prettyFooter, { getThinkingLevel: () => "medium", getFlag: () => "75%" });
	let factory;
	const ctx = {
		isProjectTrusted: () => false, hasUI: true, ui: { setFooter: f => { factory = f; } },
		model: { provider: "provider", id: "vendor/model-1", reasoning: true, contextWindow: 200000 },
		getContextUsage: () => ({ contextWindow: 200000, tokens: 144000, percent: 72 }),
		sessionManager: { getSessionId: noop, getLeafId: noop, getEntries: () => [],
			getCwd: () => "/work/很长的路径/测试项目", getSessionName: () => "A long session name" },
	};
	await hooks.session_start({}, ctx);
	const palette = { ...theme, fg: (color, text) => color === "error" ? `\x1b[31m${text}\x1b[39m` : text };
	const footer = factory({}, palette, { onBranchChange: noop, getGitBranch: () => "feature/" + "x".repeat(55),
		getExtensionStatuses: () => new Map([["plan", "计划\n模式"]]), getAvailableProviderCount: () => 2 });
	const busy = factory({}, palette, { onBranchChange: noop, getGitBranch: () => "main",
		getExtensionStatuses: () => new Map([["background", "后台 2 · #1 subagent 18s · 读取文件".repeat(3)]]),
		getAvailableProviderCount: () => 2 });
	assert.match(busy.render(60)[0], /后台 2.*….*model-1/);
	for (let width = 1; width <= 160; width++) {
		const lines = footer.render(width);
		assert.equal(lines.length, 2);
		assert.ok(lines.every(line => visibleWidth(line) <= width && !line.includes("\n")), `width ${width}`);
		if (width >= 38) {
			assert.match(stripVTControlCharacters(lines[0]), /测试项目.*model-1 · medium/);
			assert.match(lines[1], /\x1b\[31m72%.*144k\/200k/);
		}
	}
	ctx.getContextUsage = () => ({ tokens: null, percent: null, contextWindow: 200000 });
	assert.match(footer.render(80)[1], /–\/200k/);
});

test("footer avoids copying history on cache hits when Pi exposes the entry count", async () => {
	const { hooks } = register(prettyFooter);
	let factory, copies = 0;
	const entries = [];
	const ctx = {
		isProjectTrusted: () => false, hasUI: true, ui: { setFooter: fn => { factory = fn; } }, getContextUsage: noop,
		sessionManager: { getCwd: process.cwd, getSessionName: noop, getLeafId: () => "leaf", getSessionId: () => "test",
			getEntryCount: () => entries.length, getEntries: () => { copies++; return entries.slice(); } },
	};
	await hooks.session_start({}, ctx);
	const bar = factory({}, theme, { onBranchChange: noop, getGitBranch: noop, getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1 });
	bar.render(100);
	bar.render(90);
	assert.equal(copies, 1);
	entries.push({ type: "message", message: { role: "assistant" } });
	assert.match(bar.render(100)[1], /1 turn/);
	assert.equal(copies, 2);
});

function luminance(hex) {
	const [r, g, b] = hex.slice(1).match(/../g).map(channel => {
		const c = Number.parseInt(channel, 16) / 255;
		return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
	});
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

test("Graphite text roles meet 4.5:1 on the reference background and panels", () => {
	for (const mode of ["dark", "light"]) {
		const { colors, vars, export: backgrounds } = JSON.parse(readFileSync(`themes/graphite-${mode}.json`, "utf8"));
		const resolve = label => vars[colors[label]] ?? colors[label];
		const surfaces = [backgrounds.pageBg, ...["userMessageBg", "customMessageBg", "selectedBg", "toolSuccessBg", "toolErrorBg"].map(resolve)];
		const roles = ["text", "muted", "dim", "accent", "error", "warning", "success", "thinkingText", "mdCode",
			"toolDiffAdded", "toolDiffRemoved", ...Object.keys(colors).filter(key => key.startsWith("syntax"))];
		for (const surface of surfaces) {
			for (const role of roles) {
				const ratio = (luminance(resolve(role)) + 0.05) / (luminance(surface) + 0.05);
				assert.ok(Math.max(ratio, 1 / ratio) >= 4.5, `${mode} ${role} on ${surface}`);
			}
		}
	}
});

test("switching Graphite themes recolors file previews and narrow Markdown without changing their text", async () => {
	const { hooks } = register(prettyUI);
	const edit = mockTool("edit", { path: "demo.ts" }, {
		details: { diff: " 11 const a = 1;\n-12 const b = 0;\n+12 const b = a;" }, durationMs: 100,
	});
	const write = mockTool("write", { path: "demo.ts", content: "const a = 1;" }, { durationMs: 100 });
	let previous;
	for (const mode of ["light", "dark"]) {
		const theme = loadThemeFromPath(`themes/graphite-${mode}.json`, "truecolor");
		assert.equal(theme.appearance, mode);
		setThemeInstance(theme);
		await hooks.session_start({}, { hasUI: true, ui: { theme, setEditorComponent: noop } });
		const lines = edit.render(56);
		assert.ok(lines.every(line => visibleWidth(line) <= 56));
		for (const row of [lines[2], write.render(56)[2]]) assert.ok(row.includes(theme.fg("syntaxKeyword", "const")));
		assert.ok(lines[3].includes(theme.getBgAnsi("toolErrorBg")));
		assert.ok(lines[4].includes(theme.getBgAnsi("toolSuccessBg")));
		const md = new Markdown("# 代码预览\n\n~~~typescript info\nconst a = 1;\n~~~", 0, 0, getMarkdownTheme());
		for (const width of [8, 12, 32]) {
			const output = md.render(width);
			assert.ok(output.every(line => visibleWidth(line) <= width));
			assert.ok(output.some(line => stripVTControlCharacters(line).includes("╭")));
		}
		if (previous) {
			assert.notEqual(previous[2], lines[2]);
			assert.deepEqual(previous.map(stripVTControlCharacters), lines.map(stripVTControlCharacters));
		}
		previous = lines;
	}
});

test("compaction cards distinguish generation, confirmed replay and fallback across history rebuilds", async () => {
	register(prettyUI);
	const branch = [
		{ id: "old", type: "compaction" },
		{ id: "text", type: "compaction", details: { textSummaryReason: "noRequest" } },
		{ id: "native", type: "compaction", details: { nativeCompaction: { item: { encrypted_content: "secret" } } } },
	];
	const im = Object.assign(Object.create(InteractiveMode.prototype), {
		chatContainer: new Container(), renderSessionEntries: noop, isInitialized: true,
		footer: { invalidate: noop }, programStatus: { handleEvent: noop }, ui: { requestRender: noop },
		entriesRenderedByBoundaryCompaction: new Set(), addCustomEntryToChat: noop,
	});
	Object.defineProperty(im, "sessionManager", { value: { getBranch: () => branch } });
	const st = globalThis[Symbol.for("pretty-ui:globalState")];
	const previous = { ...st };
	try {
		im.rebuildChatFromMessages();
		function card(messageId, width = 100, expanded = false) {
			const component = Object.assign(Object.create(CompactionSummaryMessageComponent.prototype), {
				messageId, outputPad: 1, expanded, message: { tokensBefore: 12345, summary: "portable text" },
			});
			const lines = component.render(width);
			assert.ok(lines.every(line => visibleWidth(line) <= width));
			const text = lines.map(stripVTControlCharacters).join("\n");
			assert.doesNotMatch(text, /secret/);
			return text;
		}
		assert.match(card("old"), /文本摘要.*12,345/);
		assert.match(card("text"), /缺少近期请求.*先对话一轮/);
		assert.match(card("native"), /原生压缩 · 已生成/);
		assert.match(card(undefined), /原生压缩 · 已生成/);
		for (const width of [24, 36, 60]) card("text", width);
		for (const [customType, expected] of [["native_compaction_reused", /原生压缩 · 已复用/], ["native_compaction_rejected", /文本摘要 · 原生记录被拒绝/]]) {
			branch.push({ type: "custom", customType, data: "native" });
			await im.handleEvent({ type: "entry_appended", entry: branch.at(-1) });
			assert.match(card("native"), expected);
			im.rebuildChatFromMessages();
			assert.match(card("native"), expected);
			assert.match(card("native", 36, true), /portable text/);
			assert.match(card("text"), /缺少近期请求/);
		}
	} finally {
		Object.assign(st, previous);
	}
});

function mockTool(toolName, args, result) {
	return Object.assign(Object.create(ToolExecutionComponent.prototype), {
		toolName, args, isPartial: !result, result, outputPad: 2, ui: { requestRender: noop },
	});
}

test("streaming reuses Markdown while honoring the last transform and new content", async () => {
	const { hooks } = register(prettyUI);
	const theme = loadThemeFromPath("themes/graphite-dark.json", "truecolor");
	setThemeInstance(theme);
	await hooks.session_start({}, { hasUI: true, ui: { theme, setEditorComponent: noop } });
	const host = Object.assign(Object.create(AssistantMessageComponent.prototype), {
		contentContainer: new Container(), outputPad: 1, markdownTheme: getMarkdownTheme(),
		thinkingVisibilityOverrides: new Map(), markdownTransformers: [
			(text, ctx) => text + (ctx.isStreaming ? "" : " done"),
		],
	});
	const update = (s, streaming) => {
		host.updateContent({ content: [{ type: "text", text: s }] }, streaming);
		return host.contentContainer.render(56).map(stripVTControlCharacters).map(line => line.trimEnd());
	};
	const view = new ScrollView(host.contentContainer, { follow: "end", scrollbar: "hidden" });
	const old = update("## 任务\n\n第一段\n\n第二", true);
	view.updateLayout(old.length, 3, noop);
	view.scrollBy(-2);
	const readingAt = view.scrollTop;
	assert.equal(view.isFollowingEnd, false);
	const block = host.contentContainer.children[1];
	const next = update("## 任务\n\n第一段\n\n第二段", true);
	assert.equal(host.contentContainer.children[1], block);
	assert.deepEqual(next.slice(0, -1), old.slice(0, -1));
	assert.match(next.at(-1), /第二段$/);
	const more = update("## 任务\n\n第一段\n\n第二段\n\n" + "新增文字".repeat(120), true);
	view.updateLayout(more.length, 3, noop);
	assert.equal(view.scrollTop, readingAt);
	assert.deepEqual(more.slice(readingAt, readingAt + 3), old.slice(readingAt, readingAt + 3));
	view.scrollToEnd();
	assert.equal(view.scrollTop, more.length - 3);
	assert.match(update("## 任务\n\n第一段\n\n第二段", false).at(-1), /第二段 done$/);
});

test("subagents keep a fixed row order and separate adjacent tool groups", async t => {
	const { hooks } = register(prettyUI);
	await hooks.session_start({}, { hasUI: true, ui: { theme, setEditorComponent: noop } });
	t.after(() => hooks.session_shutdown());
	const chat = new Container();
	t.mock.method(Date, "now", () => 100000);
	const rows = [
		{ agent: "scout", task: "定位界面", startedAt: Date.now() - 65000, activity: "read main.ts", exitCode: -1 },
		{ agent: "worker", task: "改动\n文件", exitCode: -1 },
	];
	const result = { content: [{ type: "text", text: "output" }], details: { mode: "parallel", results: rows } };
	const group = mockTool("subagent", {});
	group.result = result;
	chat.addChild(mockTool("read", { path: "first.ts" }, { content: [] }));
	chat.addChild(group);
	chat.addChild(mockTool("read", { path: "last.ts" }, { content: [] }));
	const render = (w = 64) => chat.render(w).filter(Boolean);
	const before = render();
	assert.equal(before.length, 5);
	assert.match(before[1], /并行.*0\/2/);
	assert.match(before[2], /scout.*read main.ts.*1:05/);
	assert.match(before[3], /worker.*排队中/);
	rows[1].exitCode = 0;
	const after = render();
	assert.equal(after.length, before.length);
	assert.match(after[1], /1\/2/);
	assert.match(after[3], /✓ worker/);
	for (let w = 10; w < 80; w++) assert.ok(render(w).every(l => visibleWidth(l) <= w && !l.includes("\n")));
	const click = () => group.handleMouse({ type: "click", button: "left", y: 1 });
	click();
	assert.equal(render().length, 3);
	click();
	rows[0].exitCode = 0;
	group.isPartial = false;
	assert.equal(render().length, 3);
	click();
	assert.match(render().at(-2), /output/);
	click();
	rows[0].exitCode = 1;
	rows[0].errorMessage = "timed out\npartial output";
	assert.match(render()[2], /✗ scout.*timed out/);
	assert.doesNotMatch(render().join(""), /partial output/);
});

test("tool groups stay compact, expose errors and preserve row hit targets after expansion", async () => {
	const { hooks } = register(prettyUI);
	await hooks.session_start({}, { hasUI: true, ui: { theme, setEditorComponent: noop } });
	const chat = new Container();
	const result = { content: [{ type: "text", text: "file content" }], durationMs: 350 };
	const first = mockTool("read", { path: "目录/文件.ts" }, result);
	const last = mockTool("bash", { command: "npm test" });
	chat.addChild(first);
	chat.addChild(last);
	const render = (width = 56) => chat.render(width).filter(Boolean);
	const click = y => ({ type: "click", button: "left", y });
	assert.match(render().join("\n"), /执行中.*\n.*npm test/);
	last.isPartial = false;
	last.result = result;
	const [summary] = render();
	assert.equal(render().length, 1);
	assert.match(summary, /读取 1 · 命令 1.*700ms$/);
	last.handleMouse({ type: "move", y: 1 });
	assert.match(render()[0], /展开历史/);
	assert.equal(visibleWidth(render()[0]), visibleWidth(summary));
	last.handleMouse(click(1));
	assert.equal(render().length, 3);
	first.handleMouse(click(2));
	assert.match(render().join("\n"), /file content/);
	first.handleMouse(click(1));
	assert.equal(render().length, 1);
	first.result = { ...result, isError: true, content: [{ type: "text", text: "file missing\ntrace" }] };
	assert.match(render().join("\n"), /1 失败.*\n.*file missing/);
	assert.ok(render(16).every(line => visibleWidth(line) <= 16));
	await hooks.session_shutdown();
});

test("file previews retain the filename and change counts when the directory is too long", async () => {
	const { hooks } = register(prettyUI);
	await hooks.session_start({}, { hasUI: true, ui: { theme, setEditorComponent: noop } });
	const edit = mockTool("edit", { path: "目录/".repeat(30) + "demo.ts" }, {
		details: { diff: "-12 const a = 0;\n+12 const a = 1;" }, durationMs: 100,
	});
	const lines = edit.render(36);
	assert.equal(edit.render(36), lines);
	assert.notEqual(edit.render(50), lines);
	assert.equal(visibleWidth(edit.render(50)[1]), 50);
	assert.match(lines[1], /demo\.ts.*\+1  −1$/);
	assert.ok(lines.every(line => visibleWidth(line) <= 36));
	edit.handleMouse({ type: "move", y: 1 });
	assert.equal(edit.render(36).length, lines.length);
	edit.handleMouse({ type: "click", button: "left", y: 1 });
	assert.equal(edit.render(36).filter(Boolean).length, 1);
	edit.handleMouse({ type: "click", button: "left", y: 1 });
	assert.deepEqual(edit.render(36), lines);
});

test("truecolor activity uses the theme and changes color without moving text", async t => {
	const { hooks } = register(prettyUI);
	const colors = { accent: "90;140;250", borderMuted: "10;20;30" };
	const palette = { ...theme, fg: (color, text) => colors[color] ? `\x1b[38;2;${colors[color]}m${text}\x1b[39m` : text };
	await hooks.session_start({}, { hasUI: true, ui: { theme: palette, setEditorComponent: noop } });
	t.after(() => hooks.session_shutdown());
	let clock = 0;
	t.mock.method(performance, "now", () => clock);
	const tool = mockTool("read", { path: "src/main.ts" });
	const start = tool.render(48)[1];
	clock = 1200;
	const peak = tool.render(48)[1];
	assert.equal(stripVTControlCharacters(start), stripVTControlCharacters(peak));
	assert.match(peak, /90;140;250m◉/);
	if (process.env.PI_REDUCE_MOTION === "1") assert.equal(start, peak);
	else assert.match(start, /38;62;107m◉/);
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

test("cancelled background work cannot wake a later conversation", async () => {
	for (const action of ["stop 1", "stop all", "session_shutdown", "session_tree"]) {
		const { tool, commands, hooks, messages } = register(background);
		const work = Promise.withResolvers();
		let signal;
		const ctx = { mode: "tui", isIdle: () => true, ui: { notify: noop }, tools: [{ name: "bash" }], sessionManager: { getBranch: () => [] },
			executeTool(_name, _args, options) { signal = options.signal; return work.promise; } };
		await tool.execute("id", { command: "test" }, undefined, undefined, ctx);
		hooks.agent_settled({ aborted: false }, ctx);
		assert.equal(signal.aborted, false);
		if (action.startsWith("stop")) await commands.jobs.handler(action, ctx);
		else hooks[action]({ aborted: true }, ctx);
		assert.equal(signal.aborted, true);
		work.resolve({ result: { content: [{ type: "text", text: "late" }] } });
		await new Promise(resolve => setImmediate(resolve));
		assert.equal(messages.length, action.startsWith("stop") ? 1 : 0);
		if (!messages.length) continue;
		assert.match(messages[0].message.content, /#1.*stopped by the user/, "the model still expects a result");
		assert.equal(messages[0].opts.triggerTurn, false);
	}
});

test("Esc keeps background work; its results wait for the user's next message", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { tool, hooks, messages } = register(background);
	const works = [], signals = [];
	const ctx = { mode: "tui", isIdle: () => true, ui: { notify: noop }, tools: [{ name: "bash" }],
		executeTool(_name, _args, options) { signals.push(options.signal); works.push(Promise.withResolvers()); return works.at(-1).promise; } };
	const finish = async i => {
		works[i].resolve({ result: { content: [{ type: "text", text: `result ${i}` }] } });
		await new Promise(resolve => setImmediate(resolve));
		t.mock.timers.tick(1000);
	};
	for (const id of ["a", "b"]) await tool.execute(id, { command: "test" }, undefined, undefined, ctx);
	hooks.agent_settled({ aborted: true }, ctx);
	assert.ok(signals.every(signal => !signal.aborted));
	await finish(0);
	assert.match(messages[0].message.content, /result 0/);
	assert.equal(messages[0].opts.triggerTurn, false);
	hooks.agent_start({}, ctx);
	hooks.agent_settled({ aborted: false }, ctx);
	await finish(1);
	assert.equal(messages[1].opts.triggerTurn, true);
});

test("moving in the session tree keeps the background work that branch started", async () => {
	const { tool, hooks } = register(background);
	const signals = {};
	const ctx = { mode: "tui", isIdle: () => true, tools: [{ name: "bash" }],
		sessionManager: { getBranch: () => [{ type: "message", message: { role: "toolResult", toolCallId: "before" } }] },
		executeTool(_name, { command }, options) { signals[command] = options.signal; return new Promise(noop); } };
	for (const id of ["before", "after"]) await tool.execute(id, { command: id }, undefined, undefined, ctx);
	hooks.session_tree({}, ctx);
	assert.equal(signals.before.aborted, false);
	assert.equal(signals.after.aborted, true);
});

test("background mail is scoped to the running child; stop discards queued and late reports", async () => {
	let connect;
	const { tool, hooks } = register(background, { events: { on: (_, callback) => { connect = callback; } } });
	const boxes = [], sent = [];
	const ctx = { mode: "rpc", isIdle: () => false, tools: [{ name: "subagent" }, { name: "bash" }],
		executeTool(name, { task }, { signal }) {
			const request = { signal };
			connect(request);
			if (name === "bash") assert.equal(request.mailbox, undefined);
			else {
				boxes.push(request.mailbox);
				request.mailbox.send = message => sent.push([task, message]);
			}
			return new Promise(noop);
		} };
	const run = args => tool.execute("id", args, undefined, undefined, ctx);
	for (const task of ["a", "b"]) await run({ agent: "worker", task });
	await run({ command: "test" });
	const send = id => run({ action: "send", id, message: "new evidence" });
	assert.equal((await send(3)).isError, true);
	assert.equal((await send(2)).isError, false);
	assert.deepEqual(sent, [["b", "new evidence"]]);
	boxes[0].report("cancel me");
	boxes[1].report("keep me");
	await run({ action: "stop", id: 1 });
	assert.equal((await send(1)).isError, true);
	boxes[0].report("too late");
	const turn = () => hooks.turn_end({ outcome: "completed", entries: [] });
	const batch = turn();
	assert.equal(batch.entries.length, 1);
	assert.match(batch.entries[0].content, /#2.*\nkeep me/);
	assert.equal(turn(), undefined);
	hooks.session_shutdown({}, ctx);
});

test("Bash subscriptions batch latest output, throttle and drop queued progress on unsubscribe", async t => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const { tool, messages, commands } = register(background);
	let options;
	const ctx = { mode: "rpc", isIdle: () => true, tools: [{ name: "bash" }], ui: { notify: noop },
		executeTool(_name, _args, opts) { options = opts; return new Promise(noop); } };
	const run = args => tool.execute("id", args, undefined, undefined, ctx);
	await run({ command: "watch" });
	const emit = text => options.onUpdate({ content: [{ type: "text", text }] });
	emit("first");
	t.mock.timers.tick(40000);
	assert.equal(messages.length, 0);
	assert.match((await run({ action: "list" })).content[0].text, /first/);
	await run({ action: "subscribe", id: 1 });
	emit("first second");
	emit("first second third");
	t.mock.timers.tick(1000);
	t.mock.timers.tick(200);
	assert.equal(messages.length, 1);
	assert.match(messages[0].message.content, /second third/);
	assert.equal(messages[0].opts.triggerTurn, true);
	emit("first second third");
	t.mock.timers.tick(1200);
	emit("fourth");
	t.mock.timers.tick(28800);
	assert.equal(messages.length, 1);
	await commands.jobs.handler("unsubscribe 1", ctx);
	t.mock.timers.tick(500);
	assert.equal(messages.length, 1);
	assert.equal(options.signal.aborted, false);
	await commands.jobs.handler("subscribe 1", ctx);
	emit("fifth");
	t.mock.timers.tick(1000);
	t.mock.timers.tick(200);
	assert.equal(messages.length, 2);
	emit("sixth");
	await run({ action: "stop", id: 1 });
	assert.ok(options.signal.aborted);
	t.mock.timers.tick(40000);
	assert.equal(messages.length, 2);
});

test("completion supersedes pending monitor progress while busy or waiting for idle delivery", async t => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	for (const idle of [true, false]) {
		const { tool, messages, hooks } = register(background);
		const work = Promise.withResolvers();
		const ctx = { mode: "rpc", isIdle: () => idle, tools: [{ name: "bash" }],
			executeTool(_, __, opts) { opts.onUpdate({ content: [{ type: "text", text: "early" }] }); return work.promise; } };
		await tool.execute("id", { command: "watch", monitor: true }, undefined, undefined, ctx);
		t.mock.timers.tick(1050);
		work.resolve({ result: { content: [{ type: "text", text: "done" }] } });
		await new Promise(resolve => setImmediate(resolve));
		t.mock.timers.tick(500);
		const batch = idle ? messages.map(m => m.message) : hooks.turn_end({ outcome: "completed", entries: [] }).entries;
		assert.deepEqual(batch.map(e => e.details.status), ["finished"]);
	}
});

test("background renders nested subagent activity and bounds collapsed rows by terminal cells", async () => {
	let render, opts, status;
	const { tool } = register(background, { registerMessageRenderer: (_, fn) => { render = fn; } });
	const ctx = { mode: "tui", hasUI: true, ui: { setStatus: (_, s) => { status = s; } },
		tools: [{ name: "subagent" }], executeTool(_, __, o) { opts = o; return new Promise(noop); } };
	const run = args => tool.execute("id", args, undefined, undefined, ctx);
	await run({ agent: "worker", task: "check" });
	try {
		opts.onUpdate({ content: [], details: { results: [{ activity: "读取文件" }] } });
		assert.match(status, /读取文件/);
		assert.equal((await run({ action: "subscribe", id: 1 })).isError, true);
	} finally { await run({ action: "stop", id: 1 }); }
	assert.equal(status, undefined);
	const msg = { details: { id: 3, name: "bash", status: "failed" },
		content: "Background #3 (bash) failed. Tool output follows:\nfirst\n" + "测试".repeat(1800) + "end" };
	const card = expanded => render(msg, { expanded, outputPad: 1 }, { ...theme, bg: (_, s) => s });
	for (const width of [12, 36, 80]) {
		const rows = card(false).render(width);
		assert.ok(rows.length <= 2 && rows.every(row => visibleWidth(row) <= width));
		assert.match(rows[0], /✗/);
		assert.doesNotMatch(rows.join(""), /first/);
	}
	const local = card(false);
	const click = { type: "click", button: "left", x: 2, y: 0 };
	const move = { ...click, type: "move", screenX: 2, screenY: 3, width: 80, height: 2 };
	const parent = new Container();
	parent.addChild(local);
	parent.render(80);
	assert.doesNotMatch(local.render(80)[0], /Ctrl\+O/);
	assert.equal(parent.handleMouse(move)?.render, true);
	assert.match(local.render(80)[0], /点击展开/);
	assert.equal(local.handleMouse(click)?.render, true);
	assert.match(local.render(80)[0], /点击收起/);
	const blank = new Container();
	blank.render(80);
	blank.handleMouse({ ...move, screenY: 7 });
	assert.doesNotMatch(local.render(80)[0], /Ctrl\+O/);
	assert.match(local.render(80).join(""), /first.*end/);
	assert.match(card(false).render(80).join(""), /first.*end/); // rebuild
	local.handleMouse(click);
	assert.equal(local.render(80).length, 2);
	assert.match(card(true).render(80).join(""), /first.*end/);
	assert.equal(card(false).render(80).length, 2);
});

test("background delivers a burst once alongside the current turn's other entries", async () => {
	const { tool, hooks, messages } = register(background);
	const ctx = { mode: "rpc", isIdle: () => false, tools: [{ name: "bash" }],
		async executeTool(_, { command }) { return { result: { content: [{ type: "text", text: command }] } }; } };
	for (let i = 1; i <= 16; i++) await tool.execute("id", { command: String(i) }, undefined, undefined, ctx);
	await new Promise(resolve => setImmediate(resolve));
	const prior = { type: "custom", customType: "other-extension" };
	const event = { entries: [prior], outcome: "completed" };
	const batch = hooks.turn_end(event, ctx);
	assert.equal(batch.continue, true);
	assert.equal(batch.entries[0], prior);
	assert.deepEqual(batch.entries.slice(1).map(e => e.details.id), Array.from({ length: 16 }, (_, i) => i + 1));
	assert.equal(hooks.turn_end(event, ctx), undefined);
	assert.equal(messages.length, 0);
});

test("background results arriving during manual compaction wake once after success or failure", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	for (const event of ["session_compact", "session_compact_failed"]) {
		let idle = false;
		const { tool, hooks, messages } = register(background);
		const ctx = { mode: "rpc", isIdle: () => idle, tools: [{ name: "bash" }],
			async executeTool() { return { result: { content: [] } }; } };
		await tool.execute("id", { command: "done" }, undefined, undefined, ctx);
		await new Promise(resolve => setImmediate(resolve));
		t.mock.timers.tick(500);
		assert.equal(messages.length, 0);
		hooks[event]({}, ctx);
		idle = true;
		t.mock.timers.tick(500);
		assert.equal(messages.length, 1);
		assert.equal(messages[0].opts.triggerTurn, true);
		hooks.agent_settled({ aborted: false }, ctx);
		t.mock.timers.tick(500);
		assert.equal(messages.length, 1);
	}
});

test("background drops pending wakeups on session change", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	for (const boundary of ["session_shutdown", "session_tree"]) {
		const { tool, hooks, messages } = register(background);
		const ctx = { mode: "rpc", isIdle: () => true, tools: [{ name: "bash" }], sessionManager: { getBranch: () => [] },
			async executeTool() { return { result: { content: [] } }; } };
		await tool.execute("id", { command: "done" }, undefined, undefined, ctx);
		await new Promise(resolve => setImmediate(resolve));
		hooks[boundary]({ aborted: true }, ctx);
		t.mock.timers.tick(1000);
		assert.equal(messages.length, 0);
		assert.equal(hooks.turn_end({ entries: [], outcome: "completed" }, ctx), undefined);
	}
});

test("large background results use a short tail and a recoverable file", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { tool, messages } = register(background);
	const text = "start" + "x".repeat(15000) + "end";
	const result = { content: [{ type: "text", text }] };
	const ctx = { mode: "rpc", isIdle: () => true, tools: [{ name: "bash" }], async executeTool() { return { result }; } };
	for (const path of [undefined, "/tmp/pi-existing.log"]) {
		result.details = { fullOutputPath: path };
		await tool.execute("id", { command: "build" }, undefined, undefined, ctx);
		await new Promise(resolve => setImmediate(resolve));
		t.mock.timers.tick(200);
		const { content } = messages.pop().message;
		assert.ok(content.length < 9000);
		const file = content.match(/end\nFull output: (.+)$/)[1];
		if (path) assert.equal(file, path);
		else {
			try { assert.equal(readFileSync(file, "utf8"), text); }
			finally { rmSync(file); }
		}
	}
});

test("background uses only available tools and waits in one-shot sessions", async () => {
	const { tool, messages } = register(background);
	const ctx = { mode: "json", tools: [{ name: "subagent" }],
		async executeTool(name, args) {
			assert.equal(name, "subagent");
			assert.deepEqual(args, { agent: "worker", task: "test" });
			return { result: { content: [{ type: "text", text: "done" }] } };
		} };
	const run = args => tool.execute("id", args, undefined, undefined, ctx);
	for (const args of [{}, { agent: "worker" }, { command: "test" }, { command: "test", agent: "worker", task: "test" }]) {
		assert.equal((await run(args)).isError, true);
	}
	assert.equal((await run({ agent: "worker", task: "test" })).content[0].text, "done");
	assert.equal(messages.length, 0);
});
