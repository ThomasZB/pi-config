/**
 * Git Checkpoint Extension
 *
 * Creates git stash checkpoints at each turn so /fork can restore code state.
 * When forking, offers to restore code to that point in history.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const MAX_CHECKPOINTS = 50;

export default function (pi: ExtensionAPI) {
	const checkpoints = new Map<string, string>();

	pi.on("turn_start", async (_event, ctx) => {
		const entryId = ctx.sessionManager.getLeafEntry()?.id;
		if (!entryId) return;

		// Create a git stash entry before LLM makes changes
		const { stdout, code } = await pi.exec("git", ["stash", "create"]);
		const ref = stdout.trim();
		if (code === 0 && ref) {
			checkpoints.set(entryId, ref);
			if (checkpoints.size > MAX_CHECKPOINTS) {
				const oldestKey = checkpoints.keys().next().value;
				if (oldestKey !== undefined) checkpoints.delete(oldestKey);
			}
		}
	});

	pi.on("session_before_fork", async (event, ctx) => {
		const ref = checkpoints.get(event.entryId);
		if (!ref) return;

		if (!ctx.hasUI) {
			// In non-interactive mode, don't restore automatically
			return;
		}

		const choice = await ctx.ui.select("Restore code state?", [
			"Yes, restore code to that point",
			"No, keep current code",
		]);

		if (choice?.startsWith("Yes")) {
			const res = await pi.exec("git", ["stash", "apply", ref]);
			if (res.code === 0) {
				ctx.ui.notify("Code restored to checkpoint", "info");
			} else {
				const detail = res.stderr.trim() || res.stdout.trim() || `exit code ${res.code}`;
				ctx.ui.notify(`Failed to restore checkpoint: ${detail}`, "warning");
			}
		}
	});

	pi.on("session_switch", async () => {
		checkpoints.clear();
	});

	pi.on("session_shutdown", async () => {
		checkpoints.clear();
	});
}
