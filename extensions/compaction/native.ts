import { createHash, randomUUID } from "node:crypto";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { getCurrentTools, type Api, type Model, type Usage } from "@earendil-works/pi-ai";
import {
	buildSessionProjection, convertToLlm, getLatestCompactionEntry,
	type CompactionEntry, type CompactionResult, type ExtensionAPI, type ExtensionContext, type SessionEntry,
} from "@earendil-works/pi-coding-agent";

import { rejected, replayOutcome, reused, textResult } from "./notice.ts";
import { pinnedEdits } from "./recall.ts";
const official = (url: string) => /^https:\/\/chatgpt\.com\/backend-api(?:\/codex(?:\/responses)?)?\/?$/.test(url);
type Route = Pick<Model<Api>, "provider" | "api" | "id" | "baseUrl">;
type Mode = "auto" | "prefer" | "off";
const direct = (m: Route) => m.provider === "openai-codex" && m.api === "openai-codex-responses" && official(m.baseUrl);
const codexPath = /^(?:([^/]+)\/)?codex\/[^/]+$/;

function supported(m: Route, mode: Mode) {
	if (mode === "off") return false;
	if (direct(m)) return true;
	if (m.api !== "openai-responses" || !/^https?:\/\//.test(m.baseUrl) || /[\s\\?#]/.test(m.baseUrl)) return false;
	const url = URL.parse(m.baseUrl);
	if (!url || url.username || url.password) return false;
	const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
	if (mode === "prefer") return local || url.protocol === "https:";
	return local && m.provider === "magpie" && codexPath.test(m.id);
}

function magpieHint(model: Route) {
	const match = codexPath.exec(model.id);
	const provider = model.provider === "magpie" && match && (match[1] ?? "codex");
	const hint = provider && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(provider)
		? `，可执行 magpie provider set ${provider} compaction=native` : "，请在对应的提供方启用原生压缩";
	return `Magpie 返回文本摘要，本会话暂停重试${hint}`;
}

// Like the Codex client, replay the user's own messages next to the checkpoint: it only paraphrases them.
// A long one is mostly pasted text, which the checkpoint covers, so only its two ends stay.
const maxMessageTokens = 1_000;
const maxUserTokens = 16_000;
const tokens = (text: string) => Math.ceil(Buffer.byteLength(text) / 4);

const hash = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");

interface Item {
	type: "compaction";
	id?: string;
	encrypted_content: string;
}
interface Checkpoint {
	version: 2;
	provider: string;
	model: string;
	accountHash: string;
	contextHash: string;
	/** Entry ids of the user messages to replay before the checkpoint */
	users: string[];
	item: Item;
}

function record(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

// Whitelist wire fields: session data is not a source of arbitrary Responses input items.
function item(value: unknown): Item | undefined {
	if (!record(value) || value.type !== "compaction" || typeof value.encrypted_content !== "string" || !value.encrypted_content) return;
	return { type: "compaction", ...(typeof value.id === "string" && { id: value.id }), encrypted_content: value.encrypted_content };
}

// Custom gateways expose no stable account ID. Persist only a random handle, never a key fingerprint.
const gatewayAccounts = new Map<string, string>();
async function identity(ctx: ExtensionContext, mode: Mode) {
	const selected = ctx.model;
	if (!selected || !supported(selected, mode)) return;
	const auth = await ctx.modelRegistry.getApiKeyAndHeaders(selected);
	if (!auth.ok || !auth.apiKey) return;
	const model = { ...selected, baseUrl: auth.baseUrl ?? selected.baseUrl };
	if (!supported(model, mode)) return;
	const session = ctx.sessionManager.getSessionId();
	const route = hash([session, model.provider, model.api, model.id, model.baseUrl]);
	const credentials = { session, route, model, apiKey: auth.apiKey, headers: auth.headers };
	if (!direct(model)) {
		// Local Magpie owns account selection and rejects checkpoints from other accounts.
		if (supported(model, "auto")) return { ...credentials, accountHash: hash(["gateway", model.baseUrl]) };
		const key = hash([model.provider, model.api, model.baseUrl, auth.apiKey, auth.headers, model.headers]);
		const accountHash = gatewayAccounts.get(key) ?? randomUUID();
		gatewayAccounts.set(key, accountHash);
		return { ...credentials, accountHash };
	}
	// Same account claim as Pi's Codex transport. Neither the token nor account ID is persisted.
	const claims = JSON.parse(Buffer.from(auth.apiKey.split(".")[1], "base64url").toString());
	const account = claims["https://api.openai.com/auth"]?.chatgpt_account_id;
	if (typeof account !== "string" || !account) return;
	return { ...credentials, accountHash: hash([account, claims.sub]) };
}

// Session entries are append-only. Hash each large tool result once, not on every request.
const digests = new WeakMap<SessionEntry, string>();
function contextHash(branch: SessionEntry[], summary: string, firstKept: string, checkpoint: Item, model: string, accountHash: string, users?: string[]): string {
	const h = createHash("sha256");
	for (const entry of branch) {
		if (entry.type !== "message" && entry.type !== "custom_message" && entry.type !== "context_edit" &&
			entry.type !== "compaction" && entry.type !== "branch_summary") continue;
		let digest = digests.get(entry);
		if (!digest) {
			// A fork can re-parent entries when it strips labels.
			const { parentId: _, ...data } = entry;
			digest = hash(data);
			digests.set(entry, digest);
		}
		h.update(digest);
	}
	if (users) h.update(hash(users)); // v1 covered the entries, but not the selection.
	return h.update(hash([summary, firstKept, checkpoint, model, accountHash])).digest("hex");
}

function addUsage(a: Usage | undefined, b: Usage): Usage {
	if (!a) return b;
	const result = { ...a, cost: { ...a.cost, totalFromProvider: a.cost.totalFromProvider === true && b.cost.totalFromProvider === true } };
	for (const key of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const) result[key] += b[key];
	for (const key of ["cacheWrite1h", "reasoning", "imageOutput"] as const) {
		if (b[key] !== undefined) result[key] = (a[key] ?? 0) + b[key];
	}
	for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) result.cost[key] += b.cost[key];
	return result;
}

function plainText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.flatMap(c => record(c) && typeof c.text === "string" ? [c.text] : []).join("\n");
}

function bounded(text: string): string {
	if (tokens(text) <= maxMessageTokens) return text;
	const bytes = Buffer.from(text), side = maxMessageTokens * 2;
	// Do not cut inside a UTF-8 character.
	let head = side, tail = bytes.length - side;
	while ((bytes[head] & 0xc0) === 0x80) head--;
	while ((bytes[tail] & 0xc0) === 0x80) tail++;
	const omitted = bytes.subarray(head, tail).toString().length;
	return `${bytes.subarray(0, head)}\n\n[... ${omitted} characters of this message were left out when the context was compacted. ` +
		`The session file keeps all of it; session_recall can search it. ...]\n\n${bytes.subarray(tail)}`;
}

// Newest first. Only what the compacted request itself carried: a filter may have hidden the rest.
function selectUsers(branch: SessionEntry[], input: unknown[], replayed?: Set<string>): string[] {
	const sent = new Map<string, number>();
	for (const i of input) {
		if (!record(i) || i.role !== "user") continue;
		const text = plainText(i.content);
		sent.set(text, (sent.get(text) ?? 0) + 1);
	}
	const ids: string[] = [];
	const edited = new Set<string>();
	let room = maxUserTokens, prior = false;
	for (const entry of branch.toReversed()) {
		if (entry.type === "context_edit") edited.add(entry.targetId);
		if (entry.type === "compaction") prior = true;
		if (entry.type !== "message" || entry.message.role !== "user" || edited.has(entry.id)) continue;
		// Before a replayed checkpoint only its verified, already bounded messages were sent.
		if (prior && replayed && !replayed.has(entry.id)) continue;
		const text = plainText(entry.message.content), short = bounded(text);
		const key = prior && replayed ? short : text;
		const count = sent.get(key);
		if (!count || !text.trim()) continue;
		sent.set(key, count - 1);
		room -= tokens(short);
		if (room < 0) break;
		ids.unshift(entry.id);
	}
	return ids;
}

interface Replay {
	entry: CompactionEntry;
	accountHash: string;
	item: Item;
	users: unknown[];
	ids: Set<string>;
	kept: AgentMessage[];
}

function replay(branch: SessionEntry[], model: Route): Replay | undefined {
	const entry = getLatestCompactionEntry(branch);
	if (!entry || !record(entry.details)) return;
	const state = entry.details.nativeCompaction;
	if (!record(state) || (state.version !== 1 && state.version !== 2) || state.provider !== model.provider || state.model !== model.id || typeof state.accountHash !== "string") return;
	// Legacy checkpoints remain usable, but their unverified user IDs must never be replayed.
	let selection: string[] | undefined;
	if (state.version === 2) {
		if (!Array.isArray(state.users) || !state.users.every(id => typeof id === "string")) return;
		selection = state.users;
	}
	const checkpoint = item(state.item);
	if (!checkpoint) return;
	const at = branch.indexOf(entry);
	const covered = branch.slice(0, at);
	if (state.contextHash !== contextHash(covered, entry.summary, entry.firstKeptEntryId, checkpoint, model.id, state.accountHash, selection)) return;
	for (const e of branch.slice(at + 1)) {
		if (e.type === "custom" && e.customType === rejected && e.data === entry.id) return;
		if (e.type === "context_edit" && covered.some(old => old.id === e.targetId)) return;
	}
	const messages = buildSessionProjection(branch.slice(0, at + 1), entry.id).messages;
	const cut = messages.findIndex(m => m.role === "compactionSummary");
	if (cut < 0) return;
	const ids = new Set<string>(selection);
	const users = covered.flatMap(e => ids.has(e.id) && e.type === "message" && e.message.role === "user"
		? [{ role: "user", content: [{ type: "input_text", text: bounded(plainText(e.message.content)) }] }] : []);
	return { entry, accountHash: state.accountHash, item: checkpoint, users, ids, kept: messages.slice(cut + 1) };
}

// Pi has no native compaction message type. Mark the kept span *only in the request copy*
// so that the payload hook can remove exactly its rendered items (one Pi message can expand
// to many tool/other items). Do not guess counts or drop newly injected context/queued input.
function mark(messages: AgentMessage[], plan: Replay, branch: SessionEntry[]) {
	const index = messages.findIndex(m => m.role === "compactionSummary" && m.summary === plan.entry.summary);
	if (index < 0) return;
	let start = index + 1;
	// Other extensions can insert transient notes immediately after the summary.
	const expected = hash(plan.kept);
	let folded: string | undefined;
	while (true) {
		const actual = hash(messages.slice(start, start + plan.kept.length));
		if (actual === expected) break;
		// session_recall folds tool results in the request copy only. Accept exactly
		// its persisted replacements, never an arbitrary edit to the retained span.
		if (!folded) {
			const edits = pinnedEdits(branch);
			folded = edits.size ? hash(plan.kept.map(m => {
				const edit = m.role === "toolResult" && edits.get(m.toolCallId);
				return edit ? { ...m, content: [{ type: "text", text: edit.replacementText }] } : m;
			})) : expected;
		}
		if (actual === folded) break;
		if (messages[start]?.role !== "custom") return;
		start++;
	}
	const end = start + plan.kept.length;
	const summary = convertToLlm([messages[index]])[0].content;
	if (!Array.isArray(summary) || summary[0]?.type !== "text") return;
	const open = randomUUID(), close = randomUUID();
	const boundary = (content: string): AgentMessage => ({ role: "user", content, timestamp: 0 });
	return {
		messages: [...messages.slice(0, start), boundary(open), ...messages.slice(start, end), boundary(close), ...messages.slice(end)],
		open, close, summary: summary[0].text, plan,
	};
}

type Marked = NonNullable<ReturnType<typeof mark>>;
function userText(input: unknown): unknown {
	if (!record(input) || input.role !== "user" || !Array.isArray(input.content) || input.content.length !== 1) return;
	return input.content[0]?.text;
}

function replace(input: unknown[], marked: Marked) {
	const start = input.findIndex(i => userText(i) === marked.open);
	const end = input.findIndex(i => userText(i) === marked.close);
	const summary = input.findIndex(i => userText(i) === marked.summary);
	if (summary < 0 || start <= summary || end <= start) return;
	// Codex pins the initial effort in the request and updates it in the transcript.
	// Carry the last update forward, otherwise removing this span silently resets effort.
	const update = input.slice(start + 1, end).findLast(i => record(i) && i.type === "configuration_update");
	return [...input.slice(0, summary), ...marked.plan.users, marked.plan.item, ...(update ? [update] : []),
		...input.slice(summary + 1, start), ...input.slice(end + 1)];
}

// Never reconstruct a previously filtered prompt from the raw session file. Keep one
// in-memory reference to the actual Codex request; only its checkpoint goes on disk.
interface Window {
	leaf: string;
	session: string;
	route: string;
	accountHash: string;
	replayed?: Set<string>;
	payload: Record<string, unknown> & { input: unknown[] };
}

export function installNativeCompaction(pi: ExtensionAPI, enabled: (cwd: string, model: Route) => boolean | Mode) {
	let pending: (Marked & { session: string; model: string; provider: string }) | undefined;
	let last: Window | undefined;
	let active: { id: string; key: string; model: Route } | undefined;
	let retry: string | undefined;
	let observed: { id: string; message: string } | undefined;
	let hintVisible = false;
	const states = new Map<string, string>();
	const summarized = new Map<string, { message: string; reason: "gatewaySummary" | "unsupported" }>();
	const waiting = "已生成，待复用";
	const fallback = "原生压缩未完成，临时回退到文本摘要";
	function mode(ctx: ExtensionContext): Mode {
		if (!ctx.model) return "off";
		const value = enabled(ctx.cwd, ctx.model);
		return value === true ? "auto" : value === false ? "off" : value;
	}
	function recordStatus(ctx: ExtensionContext, branch: SessionEntry[], setting: Mode) {
		const entry = getLatestCompactionEntry(branch);
		const state = record(entry?.details) ? entry.details.nativeCompaction : undefined;
		if (!entry || !record(state)) return;
		if (replayOutcome(branch, entry.id) === rejected) return "原生记录已被拒绝，使用文本摘要";
		if (state.provider !== ctx.model?.provider || state.model !== ctx.model?.id) return "模型与原生记录不匹配，使用文本摘要";
		if (!ctx.model || !supported(ctx.model, setting)) return "当前设置使用文本摘要";
	}
	async function status(ctx: ExtensionContext) {
		const setting = mode(ctx);
		if (setting === "off") return "已关闭";
		const branch = ctx.sessionManager.getBranch();
		const current = recordStatus(ctx, branch, setting);
		if (!ctx.model || !supported(ctx.model, setting)) return current ?? "使用文本摘要";
		const auth = await identity(ctx, setting).catch(() => undefined);
		if (!auth) return "认证或有效地址不可用，临时回退到文本摘要";
		const saved = summarized.get(auth.route)?.message ?? states.get(auth.route + auth.accountHash);
		if (saved) return saved;
		if (current) return current;
		const plan = replay(branch, auth.model);
		if (plan) {
			if (plan.accountHash !== auth.accountHash) return "账号或网关已变化，使用文本摘要";
			if (observed?.id === plan.entry.id) return observed.message;
			return replayOutcome(branch, plan.entry.id) === reused ? "此前已复用，下轮重新验证" : waiting;
		}
		const entry = getLatestCompactionEntry(branch);
		return record(entry?.details) && entry.details.nativeCompaction ? "原生记录已失效，使用文本摘要" : "原生压缩待验证";
	}
	const reset = async (ctx: ExtensionContext) => {
		observed = undefined;
		clearHint(ctx);
		const auth = await identity(ctx, mode(ctx)).catch(() => undefined);
		if (!auth) return;
		states.delete(auth.route + auth.accountHash);
		summarized.delete(auth.route);
	};
	const clearTurn = () => { pending = undefined; active = undefined; retry = undefined; last = undefined; };
	function clearHint(ctx: ExtensionContext) {
		if (hintVisible) ctx.ui.setWidget("native-compaction", undefined);
		hintVisible = false;
	}
	function transition(ctx: ExtensionContext, reload = false) {
		clearTurn();
		observed = undefined;
		states.clear();
		if (!ctx.hasUI || ctx.mode !== "tui") return;
		const branch = ctx.sessionManager.getBranch();
		const entry = getLatestCompactionEntry(branch);
		const setting = mode(ctx);
		let hint: string | undefined;
		if (record(entry?.details) && entry.details.nativeCompaction) {
			hint = recordStatus(ctx, branch, setting) ?? "已找到原生压缩记录，下轮尝试复用";
		} else if (reload && ctx.model && supported(ctx.model, setting) && branch.some(e => e.type === "message")) {
			hint = "如需原生压缩，请先对话一轮再执行 /compact";
		}
		if (!hint) return clearHint(ctx);
		ctx.ui.setWidget("native-compaction", [ctx.ui.theme.fg("muted", hint)]);
		hintVisible = true;
	}
	pi.on("session_start", (event, ctx) => { summarized.clear(); transition(ctx, event.reason === "reload"); });
	pi.on("session_tree", (_, ctx) => transition(ctx));
	pi.on("model_select", (_, ctx) => transition(ctx));
	pi.on("agent_start", (_, ctx) => clearHint(ctx));
	pi.on("session_before_compact", (_, ctx) => clearHint(ctx));
	function missed(ctx: ExtensionContext, id: string, message: string) {
		if (observed?.id === id && observed.message === message) return;
		observed = { id, message };
		if (ctx.hasUI) ctx.ui.notify(message, "info");
	}
	pi.on("turn_start", clearTurn);
	pi.on("context_with_system", ({ messages }, ctx) => {
		pending = undefined;
		if (!ctx.model || !messages.some(m => m.role === "compactionSummary")) return;
		const setting = mode(ctx);
		if (!supported(ctx.model, setting)) return;
		const branch = ctx.sessionManager.getBranch();
		const plan = replay(branch, ctx.model);
		if (!plan) {
			const entry = getLatestCompactionEntry(branch);
			if (entry && record(entry.details) && entry.details.nativeCompaction && !recordStatus(ctx, branch, setting)) {
				missed(ctx, entry.id, "原生记录已失效，本轮使用文本摘要");
			}
			return;
		}
		const marked = mark(messages, plan, branch);
		if (!marked) return missed(ctx, plan.entry.id, "上下文已被调整，本轮使用文本摘要");
		pending = { ...marked, session: ctx.sessionManager.getSessionId(), model: ctx.model.id, provider: ctx.model.provider };
		return { messages: marked.messages };
	});
	pi.on("before_provider_request", async ({ payload }, ctx) => {
		const marked = pending;
		pending = undefined;
		active = undefined;
		last = undefined;
		if (!record(payload) || !Array.isArray(payload.input)) return;
		const auth = ctx.model && payload.model === ctx.model.id && payload.store === false
			? await identity(ctx, mode(ctx)).catch(() => undefined) : undefined;
		const replacement = auth && marked && marked.session === auth.session && marked.model === auth.model.id &&
			marked.provider === auth.model.provider && marked.plan.accountHash === auth.accountHash && !summarized.has(auth.route)
			? replace(payload.input, marked) : undefined;
		if (replacement && marked && auth) active = { id: marked.plan.entry.id, key: auth.route + auth.accountHash, model: auth.model };
		if (marked && !replacement) {
			missed(ctx, marked.plan.entry.id, !auth || marked.plan.accountHash !== auth.accountHash
				? "账号或网关已变化，本轮使用文本摘要" : "未能复用原生记录，本轮使用文本摘要");
		}
		if (!auth && !marked) return;
		const input = replacement ?? (marked
			? payload.input.filter(i => userText(i) !== marked.open && userText(i) !== marked.close)
			: payload.input);
		const request = { ...payload, input };
		const leaf = ctx.sessionManager.getLeafId();
		if (auth && leaf) {
			last = { leaf, session: auth.session, route: auth.route,
				accountHash: auth.accountHash, replayed: replacement ? marked?.plan.ids : undefined, payload: request };
		}
		return request;
	});

	// A rejected checkpoint must not poison /resume. Only retry a clean pre-output rejection;
	// never replay a tool, a partial response, a cancellation or a generic transport error.
	pi.on("turn_end", (event, ctx) => {
		const attempt = active;
		active = undefined;
		const m = event.message;
		if (!attempt || ctx.signal?.aborted || m.role !== "assistant" || m.provider !== attempt.model.provider ||
			m.model !== attempt.model.id || m.api !== attempt.model.api) return;
		const { id, key } = attempt;
		const branch = ctx.sessionManager.getBranch();
		if (getLatestCompactionEntry(branch)?.id !== id) return;
		if (event.outcome === "completed" && (m.stopReason === "stop" || m.stopReason === "toolUse") &&
			m.content.some(c => c.type === "toolCall" || (c.type === "text" && c.text.trim()))) {
			states.delete(key);
			observed = { id, message: "原生记录已复用" };
			if (!replayOutcome(branch, id)) {
				return { entries: [...event.entries, { type: "custom" as const, customType: reused, data: id }] };
			}
		}
		if (m.stopReason !== "error") return;
		const error = m.errorMessage ?? "";
		if (!/compaction|encrypted[_ ]content/i.test(error) ||
			// The last one is the gateway's: it has only another account left for this model.
			!/invalid|unsupported|not supported|unknown|cannot be verified|could not be verified|decrypt|compacted natively by/i.test(error)) return;
		last = undefined;
		states.set(key, "回放被拒绝，临时回退到文本摘要");
		if (ctx.hasUI) ctx.ui.notify("原生压缩记录被拒绝，已回退到文本摘要。", "warning");
		const entries = [...event.entries, { type: "custom" as const, customType: rejected, data: id }];
		if (!m.content.length && !event.toolResults.length) {
			entries.push({ type: "context_edit", targetId: event.messageEntryId, replacement: null });
			retry = id;
		}
		return { entries };
	});
	pi.on("agent_before_settle", (event, ctx) => {
		const id = retry;
		retry = undefined;
		if (id && event.outcome === "error" && event.context.canContinue && !ctx.signal?.aborted &&
			getLatestCompactionEntry(ctx.sessionManager.getBranch())?.id === id) return { continue: true };
	});

	const enhance = async (ctx: ExtensionContext, branch: SessionEntry[], baseline: CompactionResult, signal?: AbortSignal): Promise<CompactionResult> => {
		const window = last;
		const setting = mode(ctx);
		if (signal?.aborted || !ctx.model || !supported(ctx.model, setting)) return baseline;
		if (!window || window.session !== ctx.sessionManager.getSessionId()) {
			const auth = await identity(ctx, setting).catch(() => undefined);
			return auth ? textResult(baseline, "noRequest") : baseline;
		}
		const paused = summarized.get(window.route);
		if (paused) return textResult(baseline, paused.reason);
		const key = window.route + window.accountHash;
		const warn = (message: string) => {
			states.set(key, message);
			if (ctx.hasUI) ctx.ui.notify(message, "warning");
		};
		try {
			const auth = await identity(ctx, setting);
			if (!auth || window.route !== auth.route || window.accountHash !== auth.accountHash) return textResult(baseline, "changed");
			const { model, accountHash, apiKey } = auth;
			const at = branch.findIndex(e => e.id === window.leaf);
			if (at < 0) return textResult(baseline, "changed");
			// Only the just-completed response and its tool results have not gone through
			// the request hooks yet. Never unfilter a user message, an edit or an image.
			const tail = branch.slice(at + 1);
			if (tail.some(e => e.type !== "message" && e.type !== "custom" && e.type !== "label")) return textResult(baseline, "changed");
			const messages = tail.flatMap(e => e.type === "message" ? [e.message] : []);
			if (messages.some(m => (m.role !== "assistant" && m.role !== "toolResult") ||
				m.content.some(c => c.type === "image") || (m.role === "assistant" && (m.stopReason === "error" || m.stopReason === "aborted")))) return textResult(baseline, "changed");
			const projection = buildSessionProjection(branch);
			const tools = getCurrentTools(convertToLlm(projection.messages));
			const timeout = AbortSignal.timeout(90_000);
			const items: Item[] = [];
			let completed = false;
			const thinking = pi.getThinkingLevel();
			const response = await ctx.modelRegistry.streamSimple(model, { messages: convertToLlm(messages), tools }, {
				apiKey, sessionId: window.session, transport: "sse", maxRetries: 0,
				reasoning: thinking === "off" ? undefined : thinking,
				signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
				headers: { ...auth.headers, "x-codex-beta-features": "remote_compaction_v2" },
				fetch: (url, init) => fetch(url, { ...init, redirect: "error" }),
				onPayload(payload, target) {
					if (!record(payload) || !Array.isArray(payload.input) || target.provider !== model.provider || target.api !== model.api ||
						target.id !== model.id || target.baseUrl !== model.baseUrl || payload.model !== model.id || payload.store !== false ||
						window.payload.model !== model.id || window.payload.store !== false) throw Error("Unexpected compaction target");
					// Tools are needed to serialize grammar calls but already declared in the original window.
					const delta = payload.input.filter(i => i.role !== "developer" && i.type !== "additional_tools");
					return { ...window.payload, input: [...window.payload.input, ...delta, { type: "compaction_trigger" }] };
				},
				onProviderStreamEvent(event) {
					if (!record(event)) return;
					if (event.type === "response.output_item.done") {
						const result = item(event.item);
						if (result) items.push(result);
					}
					if ((event.type === "response.completed" || event.type === "response.done") && record(event.response)) {
						completed = event.response.status === "completed";
					}
				},
			}).result();
			if (signal?.aborted) return baseline;
			const usage = addUsage(baseline.usage, response.usage);
			if (response.stopReason !== "stop" || !completed || items.length !== 1) {
				const error = response.errorMessage ?? "";
				if (response.stopReason === "error" && /compaction_trigger|remote_compaction_v2/i.test(error) &&
					/unsupported|not supported|unknown|unrecognized|not allowed/i.test(error)) {
					const reason = "网关不支持原生压缩，本会话改用文本摘要";
					summarized.set(window.route, { message: reason, reason: "unsupported" });
					warn(reason);
					return textResult({ ...baseline, usage }, "unsupported");
				}
				warn(fallback);
				return textResult({ ...baseline, usage }, "failed");
			}
			if (model.api === "openai-responses" && items[0].encrypted_content.startsWith("magpie")) {
				const message = magpieHint(model);
				summarized.set(window.route, { message, reason: "gatewaySummary" });
				warn(message);
				return textResult({ ...baseline, usage }, "gatewaySummary");
			}
			const candidates = window.replayed ? branch : projection.entries.map(e => e.sourceEntry);
			const users = selectUsers(candidates, window.payload.input, window.replayed);
			const state: Checkpoint = {
				version: 2, provider: model.provider, model: model.id, accountHash, item: items[0], users,
				contextHash: contextHash(branch, baseline.summary, baseline.firstKeptEntryId, items[0], model.id, accountHash, users),
			};
			states.delete(key);
			return { ...baseline, usage,
				details: { ...(record(baseline.details) ? baseline.details : {}), nativeCompaction: state } };
		} catch {
			if (signal?.aborted) return baseline;
			warn(fallback);
			return textResult(baseline, "failed");
		} finally {
			if (last === window) last = undefined;
		}
	};
	return Object.assign(enhance, { status, reset });
}
