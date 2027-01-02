import assert from "node:assert/strict";
import test from "node:test";
import { registerApiProvider, unregisterApiProviders } from "@earendil-works/pi-ai/compat";
import autoCompaction from "./extensions/compaction/auto.ts";

// Exercise Pi's real split-turn compact(). A cancelled provider can resolve with partial text.
for (const scenario of ["timeout", "cancel", "fallback error", "session only"]) {
	test(`mid-turn summary: ${scenario}`, async t => {
		const api = "summary-fixture";
		const models = ["primary", "session"].map(id => ({ id, provider: api, api, contextWindow: 64000 }));
		const controller = new AbortController(), deadline = new AbortController();
		const calls = [], deadlines = [];
		t.mock.method(AbortSignal, "timeout", ms => { deadlines.push(ms); return deadline.signal; });
		registerApiProvider({ api, streamSimple(model, context, { signal }) {
			const part = JSON.stringify(context.messages).includes("OLD_FIXTURE") ? "history" : "prefix";
			calls.push({ model: model.id, part, signal });
			if (model.id === "primary" && part === "prefix") {
				(scenario === "cancel" ? controller : deadline).abort();
			}
			const failed = model.id === "session" && part === "prefix" && scenario === "fallback error";
			return { result: async () => ({ stopReason: signal?.aborted ? "aborted" : failed ? "error" : "stop",
				content: [{ type: "text", text: signal?.aborted ? "partial" : `${model.id}-${part}` }] }) };
		} }, api);
		t.after(() => unregisterApiProviders(api));

		const branch = ["OLD_FIXTURE".repeat(2500), "ok", "current".repeat(1000), "kept".repeat(80)]
			.map((text, i) => ({ id: `m${i}`, parentId: i ? `m${i - 1}` : null, type: "message",
				message: { role: i % 2 ? "assistant" : "user", content: [{ type: "text", text }] } }));
		const target = scenario === "session only" ? "session" : "primary";
		const flags = { autocompact: "8k", "compact-model": `${api}/${target}:off` };
		const hooks = {};
		autoCompaction({ on: (name, fn) => { hooks[name] = fn; }, getFlag: name => flags[name],
			getThinkingLevel: () => "off", getSettings: () => ({ compaction: { keepRecentTokens: 32 } }) });
		const ctx = {
			cwd: process.cwd(), isProjectTrusted: () => false, model: models[1],
			signal: scenario === "fallback error" ? undefined : controller.signal,
			getContextUsage: () => ({ tokens: 9000 }),
			modelRegistry: { getAvailable: () => models, getAll: () => models,
				find: (_, id) => models.find(m => m.id === id), getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test" }) },
			sessionManager: { getBranch: () => branch, getLeafEntry: () => branch.at(-1), getLeafId: () => "m3" },
		};
		const result = await hooks.turn_end({ outcome: "completed", entries: [] }, ctx);
		assert.deepEqual(deadlines, target === "primary" ? [300000] : []);
		const attempts = target === "session" || scenario === "cancel" ? [target] : [target, "session"];
		assert.deepEqual(calls.map(c => `${c.model}-${c.part}`), attempts.flatMap(id => [`${id}-history`, `${id}-prefix`]));
		assert.equal(calls[0].signal, calls[1].signal);
		if (target === "primary") assert.ok(calls[1].signal.aborted);
		for (const call of calls.filter(c => c.model === "session")) assert.equal(call.signal, ctx.signal);
		if (scenario === "cancel" || scenario === "fallback error") return assert.equal(result, undefined);
		const [draft] = result.entries;
		assert.equal(draft.firstKeptEntryId, "m3");
		assert.match(draft.summary, /session-history[\s\S]*session-prefix/);
		assert.doesNotMatch(draft.summary, /primary|partial/);
	});
}
