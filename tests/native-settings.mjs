import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { visibleWidth } from "@earendil-works/pi-tui";
import compaction from "./extensions/compaction-model.ts";
import prettyFooter from "./extensions/pretty-footer.ts";
import sessionRecall from "./extensions/session-recall.ts";
import permissionGate from "./extensions/permission-gate.ts";

function fixture(t) {
	const dir = mkdtempSync(join(tmpdir(), "pi-compaction-menu-"));
	const cwd = join(dir, "work");
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	const global = join(dir, "settings.json"), project = join(cwd, ".pi/settings.json");
	const env = { ...process.env };
	process.env.PI_CODING_AGENT_DIR = dir;
	for (const key of ["PI_AUTOCOMPACT", "PI_AUTOCOMPACT_PCT", "PI_FAST_MODEL", "PI_COMPACTION_MODEL"]) delete process.env[key];
	t.after(() => {
		process.env = env;
		rmSync(dir, { recursive: true, force: true });
	});
	const commands = {}, notes = [], inputs = [], panels = [], calls = [];
	const model = { provider: "magpie", api: "openai-responses", baseUrl: "http://127.0.0.1:3425/v1",
		id: "office/codex/gpt-test", name: "测试模型", contextWindow: 200000 };
	const ctx = {
		cwd, model, hasUI: true, mode: "tui", isProjectTrusted: () => true,
		sessionManager: { getBranch: () => [], getSessionId: () => "session" },
		getContextUsage: () => ({ tokens: 40000, contextWindow: model.contextWindow }),
		modelRegistry: {
			getAvailable: () => [model, { provider: "mock", id: "flash", name: "Flash" }],
			getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "fixture" }),
			streamSimple() { assert.fail("the settings screen must not call a model"); },
		},
		compact(options) { calls.push(options); },
		ui: {
			notify(message) { notes.push(message); },
			custom(factory) {
				const keys = inputs.shift();
				assert.ok(keys, "unexpected dialog");
				let result, finished = false;
				const picker = factory({ terminal: { rows: 24 }, requestRender() {} },
					{ fg: (_, text) => text, bold: String }, { matches: (key, name) => name === `tui.select.${key}` },
					value => { result = value; finished = true; });
				panels.push(picker.render(80).join("\n"));
				for (const key of keys) {
					assert.ok(picker.render(24).every(line => visibleWidth(line) <= 24));
					picker.handleInput(key);
				}
				assert.ok(finished);
				return result;
			},
		},
	};
	const events = new EventEmitter();
	compaction({ events, registerFlag() {}, on() {}, getFlag: () => undefined,
		registerCommand: (name, spec) => { commands[name] = spec; } });
	const run = (args = "", name = "autocompact") => commands[name].handler(args, ctx);
	const settings = file => JSON.parse(readFileSync(file, "utf8"));
	return { ctx, events, global, project, notes, inputs, panels, calls, run, settings };
}

test("compaction dashboard shares manual settings, supports keyboard navigation and preserves scopes", async t => {
	const { global, project, notes, inputs, panels, calls, run, settings } = fixture(t);
	writeFileSync(global, JSON.stringify({ fastModel: "mock/flash", autoCompact: "80%", compaction: { keepRecentTokens: 1234 } }));
	inputs.push(["down", "confirm"], ["up", "confirm"], ["down", "confirm"], ["down", "confirm"], ["cancel"]);
	await run("-p");
	assert.match(panels[0], /自动压缩 +80% · 160k/);
	assert.match(panels[0], /压缩方式 +自动/);
	assert.match(panels[0], /摘要模型 +mock\/flash/);
	assert.match(panels[2], /仅使用文本摘要/);
	const key = "magpie/office/codex/gpt-test";
	assert.deepEqual(settings(project).nativeCompactionOverrides, { [key]: "off" });
	assert.equal(settings(project).compaction.model, "mock/flash");
	assert.equal(settings(global).fastModel, "mock/flash");
	await run("mode prefer");
	await run("status");
	assert.match(notes.at(-1), /仅使用文本摘要/);
	await run("-p mode auto");
	assert.equal(settings(project).nativeCompactionOverrides, undefined);
	await run("status");
	assert.match(notes.at(-1), /优先使用原生压缩/);
	await run("-p 75%");
	await run("auto");
	assert.equal(settings(project).autoCompact, "75%");
	await run("-p off");
	await run("now");
	assert.equal(calls.length, 1);
	assert.equal(settings(global).compaction.keepRecentTokens, 1234);
	await run("off", "fast-model");
	assert.equal(settings(project).compaction.model, "mock/flash");
});

test("compaction settings preserve custom instructions, cancellation, image filtering and invalid files", async t => {
	const { global, notes, inputs, run, settings, calls } = fixture(t);
	const original = JSON.stringify({ autoCompact: { customInstructions: "keep plans" }, images: { blockImages: true } });
	writeFileSync(global, original);
	inputs.push(["confirm"], ["cancel"], ["cancel"]);
	await run();
	assert.equal(readFileSync(global, "utf8"), original);
	await run("mode prefer");
	await run("status");
	assert.match(notes.at(-1), /已禁用图片/);
	await run("90%");
	assert.equal(settings(global).autoCompact.customInstructions, "keep plans");
	await run("now");
	assert.equal(calls.at(-1).customInstructions, "keep plans");
	writeFileSync(global, "{");
	await assert.rejects(run("mode off"), /无法解析设置文件/);
	assert.equal(readFileSync(global, "utf8"), "{");
});

test("an untrusted project's settings neither apply nor get written", async t => {
	const { ctx, global, project, notes, run } = fixture(t);
	writeFileSync(global, JSON.stringify({ autoCompact: "80%", compaction: { model: "mock/flash" } }));
	const own = JSON.stringify({ autoCompact: "20%", compaction: { model: "elsewhere/reader" }, nativeCompaction: false });
	writeFileSync(project, own);
	await run("status");
	assert.match(notes.at(-1), /20%[^]*elsewhere\/reader/);
	ctx.isProjectTrusted = () => false;
	await run("status");
	assert.match(notes.at(-1), /80%[^]*mock\/flash/);
	assert.doesNotMatch(notes.at(-1), /原生压缩已关闭/);
	await run("-p 50%");
	await run("-p mock/flash", "fast-model");
	assert.match(notes.at(-1), /没有信任/);
	assert.equal(readFileSync(project, "utf8"), own);
});

test("resetting the fast model only writes trusted settings", async t => {
	const { ctx, global, project, settings, run } = fixture(t);
	const own = JSON.stringify({ fastModel: "local/model", autoCompact: "20%" });
	writeFileSync(global, JSON.stringify({ fastModel: "mock/flash" }));
	writeFileSync(project, own);
	ctx.isProjectTrusted = () => false;
	await run("reset", "fast-model");
	assert.equal(settings(global).fastModel, undefined);
	assert.equal(readFileSync(project, "utf8"), own);
	ctx.isProjectTrusted = () => true;
	await run("off", "fast-model");
	assert.deepEqual(settings(project), { autoCompact: "20%" });
});

test("context, recall and auto-mode respect the current project's trust decision", async t => {
	const { ctx, global, project, notes } = fixture(t);
	const commands = {};
	const pi = { on() {}, registerCommand: (name, spec) => { commands[name] = spec; },
		registerTool() {}, getFlag() {}, getAllTools: () => [], getActiveTools: () => [] };
	for (const extension of [prettyFooter, sessionRecall, permissionGate]) extension(pi);
	ctx.mode = "rpc";
	ctx.getSystemPrompt = () => "";
	Object.assign(ctx.sessionManager, { getEntries: () => [], getLeafId() {}, buildSessionProjection: () => ({ entries: [] }) });
	Object.assign(ctx.modelRegistry, { hasConfiguredAuth: () => true, getAll: () => [], find: (provider, id) => ({ provider, id }) });
	delete process.env.PI_AUTO_MODE;
	delete process.env.PI_CACHE_TTL_MINUTES;
	writeFileSync(global, JSON.stringify({ autoCompact: "180k", fastModel: "global/reviewer", autoMode: false }));
	writeFileSync(project, JSON.stringify({ autoCompact: "20%", fastModel: "local/other", autoMode: true,
		microCompaction: { smartSelection: false } }));
	for (const trusted of [false, true]) {
		ctx.isProjectTrusted = () => trusted;
		await commands.context.handler("", ctx);
		assert.match(notes.at(-1).split("\n").find(s => s.includes("Autocompact Buffer")), trusted ? /阈值 20%.*40k/ : /阈值 160k/);
		await commands.recall.handler("smart", ctx);
		assert.match(notes.at(-1), trusted ? /关闭.*local\/other/ : /开启.*global\/reviewer/);
		await commands["auto-mode"].handler("status", ctx);
		assert.match(notes.at(-1), trusted ? /已开启.*local\/other/ : /已关闭.*global\/reviewer/);
	}
});

test("the footer colours the context by a threshold changed with /autocompact at once", async t => {
	const { ctx, events, global, run } = fixture(t);
	writeFileSync(global, JSON.stringify({ autoCompact: "80%" }));
	const hooks = {};
	let factory;
	prettyFooter({ events, on: (name, fn) => { hooks[name] = fn; }, registerCommand() {}, getFlag() {}, getThinkingLevel: () => "off" });
	ctx.ui.setFooter = value => { factory = value; };
	ctx.getContextUsage = () => ({ tokens: 80000, percent: 40, contextWindow: 200000 });
	Object.assign(ctx.sessionManager, { getCwd: () => ctx.cwd, getSessionName() {}, getLeafId() {}, getEntries: () => [] });
	await hooks.session_start({}, ctx);
	const footer = factory({}, { fg: (color, text) => `<${color}>${text}`, bold: String }, { onBranchChange() {}, getGitBranch() {},
		getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1 });
	const colour = () => /<(\w+)>40%/.exec(footer.render(100)[1])[1];
	assert.equal(colour(), "accent");
	await run("45%");
	assert.equal(colour(), "warning");
	await run("80%");
	assert.equal(colour(), "accent");
});
