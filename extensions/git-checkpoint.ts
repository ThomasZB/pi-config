/**
 * Git Checkpoint Extension
 *
 * Notes the state of the tracked files before each turn, without touching them, so that /fork
 * can offer to put them back as they were before the message it forks from.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const MAX_CHECKPOINTS = 50;

export default function (pi: ExtensionAPI) {
	if (process.env.PI_CONFIG_SUBAGENT) return;

	/** By the entry a turn followed ("" for the first): its own user message is not in the session yet. */
	const checkpoints = new Map<string, string>();

	pi.on("turn_start", async (_event, ctx) => {
		const after = ctx.sessionManager.getLeafEntry()?.id ?? "";
		// Prints a commit holding the changes, or nothing when there are none.
		const { code, stdout } = await pi.exec("git", ["stash", "create"]);
		const ref = stdout.trim() || (await pi.exec("git", ["rev-parse", "--verify", "-q", "HEAD"])).stdout.trim();
		checkpoints.set(after, code === 0 ? ref : "");
		if (checkpoints.size > MAX_CHECKPOINTS) checkpoints.delete(checkpoints.keys().next().value!);
	});

	pi.on("session_before_fork", async (event, ctx) => {
		if (!ctx.hasUI || event.position === "at") return;

		let id: string | null | undefined = event.entryId;
		do id = ctx.sessionManager.getEntry(id)?.parentId; while (id && !checkpoints.has(id));
		const ref = checkpoints.get(id ?? "");
		if (!ref) return;

		const choice = await ctx.ui.select("Restore code state?", [
			"Yes, restore code to that point",
			"No, keep current code",
		]);
		if (!choice?.startsWith("Yes")) return;

		// `git stash apply` refuses once the same files changed again, which is when restoring matters.
		// Overwrite them instead, and keep what is overwritten in the stash list.
		const { code, stdout } = await pi.exec("git", ["stash", "create"]);
		const now = stdout.trim();
		const saved = now ? await pi.exec("git", ["stash", "store", "-m", "pi: before restoring a checkpoint", now]) : undefined;
		if (code !== 0 || (saved && saved.code !== 0)) {
			ctx.ui.notify("Code left as it is: its current state could not be saved first", "warning");
			return;
		}
		const res = await pi.exec("git", ["restore", `--source=${ref}`, "--worktree", "--", ":/"]);
		if (res.code === 0) {
			ctx.ui.notify(`Tracked files restored. Undo with: git restore ${now && `--source=${now.slice(0, 12)} `}-- :/`, "info");
		} else {
			ctx.ui.notify(`Failed to restore checkpoint: ${res.stderr.trim() || `exit code ${res.code}`}`, "warning");
		}
	});

	pi.on("session_start", () => checkpoints.clear());
}
