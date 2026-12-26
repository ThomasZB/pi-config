import assert from "node:assert/strict";
import test from "node:test";
import research from "./extensions/research.ts";

// The suite itself may be launched by a worker.
delete process.env.PI_CONFIG_SUBAGENT;

function harness(branch = []) {
	const hooks = new Map();
	let tool;
	const active = ["research"];
	research({
		on: (name, handler) => hooks.set(name, handler),
		registerTool: definition => { tool = definition; },
		appendEntry: (customType, data) => branch.push({ type: "custom", customType, data }),
		getActiveTools: () => active,
	});
	const ctx = { sessionManager: { getBranch: () => branch } };
	const emit = (name, event = {}) => hooks.get(name)?.(event, ctx);
	const request = (messages = []) => emit("context_with_system", { messages })?.messages.at(-1);
	const run = params => tool.execute("id", params, undefined, undefined, ctx);
	emit("session_start");
	return { branch, emit, run, request, active, tool };
}

test("research is model-selected, takes effect mid-turn and closes without leaving a reminder", async () => {
	const { run, request, branch, active } = harness();
	const messages = [{ role: "system" }, { role: "user", content: "research" }];
	assert.equal(request(messages), undefined);
	assert.equal(branch.length, 0);
	await run({ action: "update", focus: "目标：解释回归\n线索：日志 A" });
	const note = request(messages);
	assert.equal(note.display, false);
	assert.match(note.content, /background.*send/);
	assert.match(note.content, /目标：解释回归\n线索：日志 A/);
	assert.equal(messages.length, 2);
	await assert.rejects(run({ action: "update", focus: "  " }), /focus/);
	await assert.rejects(run({ action: "update" }), /focus/);
	assert.equal(request().content, note.content);
	assert.equal(branch.length, 1);
	active.pop();
	assert.equal(request(), undefined);
	active.push("research");
	await run({ action: "close" });
	assert.equal(request(), undefined);
	assert.equal(harness(branch).request(), undefined);
});

test("research restores only the current branch across compaction, resume and tree navigation", async () => {
	const { branch, run, request, emit } = harness();
	await run({ action: "update", focus: "first hypothesis" });
	const fork = branch.slice();
	await run({ action: "update", focus: "revised hypothesis" });
	branch.push({ type: "compaction" });
	const compacted = [{ role: "system" }, { role: "compactionSummary" }];
	assert.match(request(compacted).content, /revised hypothesis/);
	const resumed = harness(structuredClone(branch)).request(compacted);
	assert.match(resumed.content, /revised hypothesis/);
	assert.doesNotMatch(resumed.content, /first hypothesis/);
	branch.splice(0, branch.length, ...fork);
	emit("session_tree");
	assert.match(request().content, /first hypothesis/);
	branch.length = 0;
	emit("session_tree");
	assert.equal(request(), undefined);
});

test("unrestricted child agents do not inherit the research lead tool", () => {
	try {
		process.env.PI_CONFIG_SUBAGENT = "1";
		assert.equal(harness().tool, undefined);
	} finally {
		delete process.env.PI_CONFIG_SUBAGENT;
	}
});
