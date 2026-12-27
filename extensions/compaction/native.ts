import { createHash, randomUUID } from "node:crypto";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { getCurrentTools, type Api, type Model, type Usage } from "@earendil-works/pi-ai";
import {
	buildSessionProjection, convertToLlm, getLatestCompactionEntry,
	type CompactionEntry, type CompactionResult, type ExtensionAPI, type ExtensionContext, type SessionEntry,
} from "@earendil-works/pi-coding-agent";

const invalidation = "native_compaction_rejected";
const official = (url: string) => /^https:\/\/chatgpt\.com\/backend-api(?:\/codex(?:\/responses)?)?\/?$/.test(url);
const loopback = (url: string) => /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+(?:\/|$)/.test(url);

type Route = Pick<Model<Api>, "provider" | "api" | "id" | "baseUrl">;
const direct = (m: Route) => m.provider === "openai-codex" && m.api === "openai-codex-responses" && official(m.baseUrl);
// A local magpie gateway hands on Codex's own item once its Codex provider has `compaction=native`.
const gateway = (m: Route) => m.provider === "magpie" && m.api === "openai-responses" && m.id.startsWith("codex/") && loopback(m.baseUrl);
const supported = (m: Route | undefined) => !!m && (direct(m) || gateway(m));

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

async function identity(ctx: ExtensionContext) {
	if (!ctx.model || !supported(ctx.model)) return;
	const auth = await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model);
	if (!auth.ok || !auth.apiKey) return;
	const model = { ...ctx.model, baseUrl: auth.baseUrl ?? ctx.model.baseUrl };
	if (!supported(model)) return;
	// The gateway holds the accounts. A checkpoint of another one is refused, which turn_end handles.
	if (gateway(model)) return { model, apiKey: auth.apiKey, accountHash: hash(["gateway", model.baseUrl]) };
	// Same account claim as Pi's Codex transport. Neither the token nor account ID is persisted.
	const claims = JSON.parse(Buffer.from(auth.apiKey.split(".")[1], "base64url").toString());
	const account = claims["https://api.openai.com/auth"]?.chatgpt_account_id;
	if (typeof account !== "string" || !account) return;
	return { model, apiKey: auth.apiKey, accountHash: hash([account, claims.sub]) };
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
		if (e.type === "custom" && e.customType === invalidation && e.data === entry.id) return;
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
function mark(messages: AgentMessage[], plan: Replay) {
	const index = messages.findIndex(m => m.role === "compactionSummary" && m.summary === plan.entry.summary);
	if (index < 0) return;
	let start = index + 1;
	// Other extensions can insert transient notes immediately after the summary.
	const expected = hash(plan.kept);
	while (hash(messages.slice(start, start + plan.kept.length)) !== expected) {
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
	model: string;
	accountHash: string;
	replayed?: Set<string>;
	payload: Record<string, unknown> & { input: unknown[] };
}

export function installNativeCompaction(pi: ExtensionAPI, enabled: (cwd: string) => boolean) {
	let pending: Marked | undefined;
	let last: Window | undefined;
	let active: string | undefined;
	let retry: string | undefined;
	const summarizingGateways = new Set<string>();
	const reset = () => { pending = undefined; active = undefined; retry = undefined; last = undefined; };
	pi.on("session_start", reset);
	pi.on("turn_start", reset);
	pi.on("context_with_system", ({ messages }, ctx) => {
		pending = undefined;
		if (!ctx.model || !supported(ctx.model) ||
			!messages.some(m => m.role === "compactionSummary") || !enabled(ctx.cwd)) return;
		const branch = ctx.sessionManager.getBranch();
		const plan = replay(branch, ctx.model);
		if (!plan) return;
		pending = mark(messages, plan);
		if (pending) return { messages: pending.messages };
	});
	pi.on("before_provider_request", async ({ payload }, ctx) => {
		const marked = pending;
		pending = undefined;
		active = undefined;
		last = undefined;
		if (!record(payload) || !Array.isArray(payload.input) || (!marked && !supported(ctx.model))) return;
		const auth = ctx.model && supported(ctx.model) && payload.model === ctx.model.id && payload.store === false && enabled(ctx.cwd)
			? await identity(ctx).catch(() => undefined) : undefined;
		const replacement = auth && marked && marked.plan.accountHash === auth.accountHash ? replace(payload.input, marked) : undefined;
		if (replacement && marked) active = marked.plan.entry.id;
		if (!auth && !marked) return;
		const input = replacement ?? (marked
			? payload.input.filter(i => userText(i) !== marked.open && userText(i) !== marked.close)
			: payload.input);
		const request = { ...payload, input };
		const leaf = ctx.sessionManager.getLeafId();
		if (auth && leaf) {
			last = { leaf, session: ctx.sessionManager.getSessionId(), model: auth.model.id,
				accountHash: auth.accountHash, replayed: replacement ? marked?.plan.ids : undefined, payload: request };
		}
		return request;
	});

	// A rejected checkpoint must not poison /resume. Only retry a clean pre-output rejection;
	// never replay a tool, a partial response, a cancellation or a generic transport error.
	pi.on("turn_end", (event, ctx) => {
		const id = active;
		active = undefined;
		const m = event.message;
		if (!id || ctx.signal?.aborted || m.role !== "assistant" || m.stopReason !== "error" || m.provider !== ctx.model?.provider ||
			getLatestCompactionEntry(ctx.sessionManager.getBranch())?.id !== id) return;
		const error = m.errorMessage ?? "";
		if (!/compaction|encrypted[_ ]content/i.test(error) ||
			// The last one is the gateway's: it has only another account left for this model.
			!/invalid|unsupported|not supported|unknown|cannot be verified|could not be verified|decrypt|compacted natively by/i.test(error)) return;
		if (ctx.hasUI) ctx.ui.notify("Codex 拒绝了压缩记录，已回退到文本摘要。", "warning");
		const entries = [...event.entries, { type: "custom" as const, customType: invalidation, data: id }];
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

	return async (ctx: ExtensionContext, branch: SessionEntry[], baseline: CompactionResult, signal?: AbortSignal): Promise<CompactionResult> => {
		const window = last;
		if (!window || !supported(ctx.model) || summarizingGateways.has(window.accountHash) || window.session !== ctx.sessionManager.getSessionId() ||
			!enabled(ctx.cwd) || signal?.aborted) return baseline;
		try {
			const auth = await identity(ctx);
			if (!auth || window.model !== auth.model.id || window.accountHash !== auth.accountHash) return baseline;
			const { model, accountHash, apiKey } = auth;
			const at = branch.findIndex(e => e.id === window.leaf);
			if (at < 0) return baseline;
			// Only the just-completed response and its tool results have not gone through
			// the request hooks yet. Never unfilter a user message, an edit or an image.
			const tail = branch.slice(at + 1);
			if (tail.some(e => e.type !== "message" && e.type !== "custom" && e.type !== "label")) return baseline;
			const messages = tail.flatMap(e => e.type === "message" ? [e.message] : []);
			if (messages.some(m => (m.role !== "assistant" && m.role !== "toolResult") ||
				m.content.some(c => c.type === "image") || (m.role === "assistant" && (m.stopReason === "error" || m.stopReason === "aborted")))) return baseline;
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
				headers: { "x-codex-beta-features": "remote_compaction_v2" },
				onPayload(payload, target) {
					if (!record(payload) || !Array.isArray(payload.input) || !supported(target) ||
						target.baseUrl !== model.baseUrl || payload.model !== model.id || payload.store !== false) throw Error("Unexpected Codex request");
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
				if (ctx.hasUI) ctx.ui.notify("Codex 原生压缩未完成，保留文本摘要。", "warning");
				return { ...baseline, usage };
			}
			// Without that setting magpie writes a plain summary of its own: Pi's says more.
			if (gateway(model) && items[0].encrypted_content.startsWith("magpie")) {
				summarizingGateways.add(accountHash);
				if (ctx.hasUI) ctx.ui.notify("magpie 没有使用 Codex 原生压缩，保留文本摘要。开启：magpie provider set codex compaction=native", "warning");
				return { ...baseline, usage };
			}
			const candidates = window.replayed ? branch : projection.entries.map(e => e.sourceEntry);
			const users = selectUsers(candidates, window.payload.input, window.replayed);
			const state: Checkpoint = {
				version: 2, provider: model.provider, model: model.id, accountHash, item: items[0], users,
				contextHash: contextHash(branch, baseline.summary, baseline.firstKeptEntryId, items[0], model.id, accountHash, users),
			};
			return { ...baseline, usage,
				details: { ...(record(baseline.details) ? baseline.details : {}), nativeCompaction: state } };
		} catch {
			return baseline;
		} finally {
			if (last === window) last = undefined;
		}
	};
}
