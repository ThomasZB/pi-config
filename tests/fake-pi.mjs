// Minimal Pi JSON stream for subprocess tests. No model, provider or network needed.
const task = process.argv.at(-1);
const arg = flag => process.argv[process.argv.indexOf(flag) + 1];
const usage = { input: 7, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 10,
	cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 } };
function emit(event) {
	process.stdout.write(JSON.stringify(event) + "\n");
}
function message(i, tools) {
	const special = {
		"Task: model": `${arg("--model")} ${arg("--thinking")}`,
		"Task: depth": process.env.PI_CONFIG_SUBAGENT,
		"Task: long": `HEAD${"x".repeat(80_000)}TAIL`,
		"Task: patterns": "a $& b $' c $$",
	};
	const text = task.startsWith("Task: echo ") ? task : special[task] ?? `result ${i}`;
	const content = [{ type: "text", text }];
	if (tools) content.push({ type: "toolCall", id: String(i), name: "read", arguments: { path: "file" } });
	emit({ type: "message_end", message: { role: "assistant", provider: "fixture", model: "child", usage,
		content, stopReason: tools ? "toolUse" : "stop" } });
}
// Avoid leaking a process if a regression breaks both termination paths.
setTimeout(() => process.exit(1), 15000).unref();
if (task === "Task: progress") {
	emit({ type: "turn_start" });
	emit({ type: "message_update", assistantMessageEvent: { type: "thinking_start" } });
	for (let i = 0; i < 100; i++) emit({ type: "message_update", assistantMessageEvent: { type: "thinking_delta" } });
	message(1, true);
	emit({ type: "tool_execution_start", toolCallId: "1", toolName: "read", args: { path: "/tmp/目录/main.ts" } });
	emit({ type: "tool_execution_end", toolCallId: "1" });
	message(2, false);
} else if (task === "Task: partial") {
	emit({ type: "message_end", message: { role: "assistant", content: [
		{ type: "toolCall", id: "1", name: "read", arguments: { path: "src/file.ts", offset: 7 } },
		{ type: "toolCall", id: "2", name: "read", arguments: { path: "missing.ts" } },
	] } });
	for (const id of ["1", "2"]) emit({ type: "message_end", message: {
		role: "toolResult", toolCallId: id, toolName: "read", isError: id === "2", content: [{type: "text", text: "raw file body"}],
	} });
	emit({ type: "message_end", message: { role: "toolResult", toolCallId: "3", toolName: "grep",
		content: [{ type: "text", text: "src/other.ts:21: raw search match" }] } });
	emit({ type: "message_end", message: { role: "toolResult", toolCallId: "4", toolName: "bash",
		content: [{ type: "text", text: "docs/notes.md\nraw shell output" }] } });
	for (const [type, delta] of [["thinking_delta", "private"], ["text_delta", "found "], ["text_delta", "the bug"]])
		emit({ type: "message_update", assistantMessageEvent: { type, delta } });
	setInterval(() => emit({ type: "turn_start" }), 100);
} else if (task === "Task: streaming") {
	for (const type of ["thinking_delta", "toolcall_delta", "text_delta"]) {
		await new Promise(resolve => setTimeout(resolve, 450));
		emit({ type: "message_update", assistantMessageEvent: { type, delta: "chunk" } });
	}
	message(1, false);
} else if (task === "Task: hang") {
	process.on("SIGTERM", () => {});
	setInterval(() => {}, 1000);
} else if (task === "Task: repeat") {
	for (let i = 1; i <= 3; i++) message(i, true);
	setInterval(() => {}, 1000);
} else {
	message(1, true);
	message(2, false);
	emit({ type: "entry_appended", entry: { type: "usage", provider: "fixture", model: "nested", usage } });
}
