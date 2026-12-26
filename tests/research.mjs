import assert from "node:assert/strict";
import test from "node:test";
import research from "./extensions/research.ts";

// The suite itself may be launched by a worker.
delete process.env.PI_CONFIG_SUBAGENT;

function harness(branch = []) {
	const hooks = new Map();
	let tool;
	research({
		on: (name, handler) => hooks.set(name, handler),
		registerTool: definition => { tool = definition; },
		appendEntry: (customType, data) => branch.push({ type: "custom", customType, data }),
	});
	const ctx = { sessionManager: { getBranch: () => branch } };
	const emit = (name, event = {}) => hooks.get(name)?.(event, ctx);
	const request = (messages = []) => emit("context_with_system", { messages })?.messages;
	const run = params => tool.execute("id", params, undefined, undefined, ctx);
	emit("session_start");
	return { branch, emit, run, request, tool };
}

test("research is model-selected; its guidance comes once, in the tool result, and requests stay untouched", async () => {
	const { run, request, branch } = harness();
	const messages = [{ role: "system" }, { role: "user", content: "research" }];
	const text = async params => (await run(params)).content[0].text;
	assert.equal(branch.length, 0);
	assert.match(await text({ action: "update", focus: "目标：解释回归\n线索：日志 A" }), /background.*send/);
	assert.equal(await text({ action: "update", focus: "线索：日志 B" }), "Research focus updated.");
	await assert.rejects(run({ action: "update", focus: "  " }), /focus/);
	await assert.rejects(run({ action: "update" }), /focus/);
	assert.equal(request(messages), undefined);
	assert.equal(await text({ action: "close" }), "Research closed.");
	assert.match(await text({ action: "update", focus: "新的问题" }), /background.*send/);
	assert.equal(branch.length, 4);
	assert.equal(request(messages), undefined);
});

test("after a compaction the notes stand behind its summary, the same in every request and after resume", async () => {
	const { branch, run, request } = harness();
	const compact = () => branch.push({ type: "compaction", timestamp: "2026-01-01T00:00:00.000Z" });
	const compacted = [{ role: "system" }, { role: "compactionSummary" }, { role: "user" }];
	compact();
	assert.equal(request(compacted), undefined);
	await run({ action: "update", focus: "first hypothesis" });
	await run({ action: "update", focus: "revised hypothesis" });
	compact();
	const first = request(compacted);
	assert.deepEqual(first.map(m => m.role), ["system", "compactionSummary", "custom", "user"]);
	assert.match(first[2].content, /background.*send[^]*revised hypothesis/);
	assert.doesNotMatch(first[2].content, /first hypothesis/);
	await run({ action: "update", focus: "third hypothesis" });
	assert.deepEqual(request(compacted), first);
	assert.deepEqual(harness(structuredClone(branch)).request(compacted), first);
	await run({ action: "close" });
	assert.deepEqual(request(compacted), first);
	compact();
	assert.equal(request(compacted), undefined);
});

test("research belongs to its branch", async () => {
	const { branch, run, emit } = harness();
	const guided = async () => /background/.test((await run({ action: "update", focus: "x" })).content[0].text);
	assert.equal(await guided(), true);
	assert.equal(await guided(), false);
	branch.length = 0;
	emit("session_tree");
	assert.equal(await guided(), true);
});

test("unrestricted child agents do not inherit the research lead tool", () => {
	try {
		process.env.PI_CONFIG_SUBAGENT = "1";
		assert.equal(harness().tool, undefined);
	} finally {
		delete process.env.PI_CONFIG_SUBAGENT;
	}
});
