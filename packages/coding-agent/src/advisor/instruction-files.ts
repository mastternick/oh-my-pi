/**
 * Host side of the advisor configuration overlay's `@import` visibility: expands
 * an instructions string the way the live advisors read it, and edits the files
 * that expansion pulled in. `WATCHDOG.yml` itself is never touched, so the raw
 * `@ref` stays in the document.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AdvisorConfigDeps } from "@oh-my-pi/pi-tui/overlays/advisor-config";
import { clearCache, invalidate } from "../capability/fs";
import { collectAtImportRefs, expandAtImports } from "../discovery/at-imports";
import { resolveAdvisorConfigEditPath } from "./config";

/** Edits `text` externally and returns the result, or `null` when the editor failed or was cancelled. */
export type AdvisorFileEditor = (
	text: string,
	options: { extension: string; trimTrailingNewline: false },
) => Promise<string | null>;

export function createAdvisorInstructionFiles(
	dirs: { projectDir: string; agentDir: string },
	openEditor: AdvisorFileEditor,
	hasEditor: () => boolean,
): Required<Pick<AdvisorConfigDeps, "resolveInstructions" | "editFile" | "hasEditor">> {
	// Only files a resolved instructions string named may be edited.
	const editable = new Set<string>();
	const real = (p: string) => fs.realpath(p).catch(() => path.resolve(p));
	return {
		hasEditor,
		resolveInstructions: async (text, scope) => {
			// Nested imports are read through a process-wide content cache; start from what is on disk now.
			clearCache();
			const watchdogPath = await resolveAdvisorConfigEditPath(scope, dirs);
			const refs = await collectAtImportRefs(text, watchdogPath);
			for (const ref of refs) {
				editable.add(ref.path);
				// `expandAtImports` reads through a process-wide content cache; show what is on disk now.
				invalidate(ref.path);
			}
			return { text: await expandAtImports(text, watchdogPath), refs };
		},
		editFile: async filePath => {
			if (!editable.has(filePath)) throw new Error(`${filePath} is not referenced by these instructions.`);
			const target = await real(filePath);
			const roots = await Promise.all([real(dirs.agentDir), real(dirs.projectDir)]);
			if (!roots.some(root => target === root || target.startsWith(root + path.sep))) {
				throw new Error(`${filePath} is outside the agent/project dir; edit it manually.`);
			}
			const before = await Bun.file(filePath).text();
			const after = await openEditor(before, {
				extension: path.extname(filePath) || ".md",
				trimTrailingNewline: false,
			});
			if (after === null || after === before) return null;
			await Bun.write(filePath, after);
			invalidate(filePath);
			return after;
		},
	};
}
