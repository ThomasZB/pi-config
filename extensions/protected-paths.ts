/**
 * Protected Paths Extension
 *
 * Blocks write and edit operations to protected paths.
 * Useful for preventing accidental modifications to sensitive files.
 */

import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const ALLOWED_ENV_SUFFIXES = new Set([".example", ".sample", ".template", ".dist", ".defaults"]);
const PROTECTED_DIRS = new Set([".git", "node_modules"]);

function isProtectedPath(rawPath: string): boolean {
	const normalized = path.posix.normalize(rawPath.replace(/\\/g, "/"));
	const segments = normalized.split("/").filter(Boolean);
	if (segments.some((seg) => PROTECTED_DIRS.has(seg))) {
		return true;
	}
	const base = segments[segments.length - 1] ?? "";
	if (base === ".env") return true;
	if (base.startsWith(".env.")) {
		const suffix = base.slice(4).toLowerCase();
		if (!ALLOWED_ENV_SUFFIXES.has(suffix)) return true;
	}
	return false;
}

export default function (pi: ExtensionAPI) {
	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName !== "write" && event.toolName !== "edit") {
			return undefined;
		}

		const targetPath = String(event.input.path ?? "");
		if (isProtectedPath(targetPath)) {
			if (ctx.hasUI) {
				ctx.ui.notify(`Blocked write to protected path: ${targetPath}`, "warning");
			}
			return { block: true, reason: `Path "${targetPath}" is protected` };
		}

		return undefined;
	});
}
