import type { CompactionResult, SessionEntry } from "@earendil-works/pi-coding-agent";

export const reused = "native_compaction_reused";
export const rejected = "native_compaction_rejected";

const reasons = {
	noRequest: "缺少近期请求，请先对话一轮再压缩",
	changed: "请求与当前上下文不匹配",
	instructions: "使用了自定义压缩要求",
	overflow: "上下文超限恢复",
	pending: "有待写入的消息",
	unsupported: "网关不支持原生压缩",
	gatewaySummary: "网关返回了文本摘要",
	failed: "原生压缩未完成",
};

export function textResult(result: CompactionResult, reason: keyof typeof reasons): CompactionResult {
	const details = result.details && typeof result.details === "object" ? result.details : {};
	return { ...result, details: { ...details, textSummaryReason: reason } };
}

export function hasCheckpoint(details: unknown) {
	return !!details && typeof details === "object" && "nativeCompaction" in details && !!details.nativeCompaction;
}

export function compactionLabel(details: unknown, outcome?: string) {
	if (hasCheckpoint(details)) {
		if (outcome === rejected) return "文本摘要 · 原生记录被拒绝";
		return outcome === reused ? "原生压缩 · 已复用" : "原生压缩 · 已生成";
	}
	const reason = details && typeof details === "object" && "textSummaryReason" in details && details.textSummaryReason;
	return typeof reason === "string" && Object.hasOwn(reasons, reason)
		? `文本摘要 · ${reasons[reason as keyof typeof reasons]}` : "文本摘要";
}

export function replayOutcome(branch: SessionEntry[], id: string) {
	const entry = branch.findLast(e => e.type === "custom" && e.data === id && (e.customType === reused || e.customType === rejected));
	return entry?.type === "custom" ? entry.customType : undefined;
}
