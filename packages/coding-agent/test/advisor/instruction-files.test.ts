import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createAdvisorInstructionFiles } from "@oh-my-pi/pi-coding-agent/advisor/instruction-files";
import { clearCache } from "@oh-my-pi/pi-coding-agent/capability/fs";
import { collectAtImportRefs } from "@oh-my-pi/pi-coding-agent/discovery/at-imports";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

describe("advisor instruction files", () => {
	let tmp: string;
	let agentDir: string;
	let persona: string;

	beforeEach(async () => {
		tmp = await fs.mkdtemp(path.join(os.tmpdir(), "omp-advisor-instr-"));
		agentDir = path.join(tmp, "agent");
		persona = path.join(agentDir, "personas", "x.md");
		await fs.mkdir(path.dirname(persona), { recursive: true });
		await fs.writeFile(persona, "Be terse.\n");
	});

	afterEach(async () => {
		clearCache();
		await removeWithRetries(tmp);
	});

	const dirs = () => ({ projectDir: path.join(tmp, "project"), agentDir });

	it("resolves @imports against the scope's WATCHDOG.yml directory and lists the files", async () => {
		const host = createAdvisorInstructionFiles(
			dirs(),
			async () => null,
			() => true,
		);
		const resolved = await host.resolveInstructions("Intro\n@personas/x.md\n@personas/gone.md", "user");
		expect(resolved.text).toContain("Be terse.");
		expect(resolved.refs).toEqual([
			{ ref: "@personas/x.md", path: persona, exists: true },
			{ ref: "@personas/gone.md", path: path.join(agentDir, "personas", "gone.md"), exists: false },
		]);
	});

	it("ignores @ tokens in code and mid-word", async () => {
		const refs = await collectAtImportRefs(
			"mail a@b.c `@personas/x.md`\n```\n@personas/x.md\n```\n",
			path.join(agentDir, "WATCHDOG.yml"),
		);
		expect(refs).toEqual([]);
	});

	it("writes an edit back in place and reports the new text only when it changed", async () => {
		let next: string | null = "Be verbose.\n";
		const seen: string[] = [];
		const host = createAdvisorInstructionFiles(
			dirs(),
			async text => {
				seen.push(text);
				return next;
			},
			() => true,
		);
		await host.resolveInstructions("@personas/x.md", "user");

		expect(await host.editFile(persona)).toBe("Be verbose.\n");
		expect(await Bun.file(persona).text()).toBe("Be verbose.\n");
		// The preview read after the edit sees the new content, not the process cache.
		expect((await host.resolveInstructions("@personas/x.md", "user")).text).toBe("Be verbose.\n");

		next = "Be verbose.\n";
		expect(await host.editFile(persona)).toBeNull();
		next = null;
		expect(await host.editFile(persona)).toBeNull();
		expect(await Bun.file(persona).text()).toBe("Be verbose.\n");
		expect(seen[0]).toBe("Be terse.\n");
	});

	it("refuses to edit a file the instructions did not reference", async () => {
		const host = createAdvisorInstructionFiles(
			dirs(),
			async () => "pwned",
			() => true,
		);
		await host.resolveInstructions("@personas/x.md", "user");
		const other = path.join(tmp, "other.md");
		await fs.writeFile(other, "keep");
		await expect(host.editFile(other)).rejects.toThrow("not referenced");
		expect(await Bun.file(other).text()).toBe("keep");
	});

	it("refuses symlinks and absolute paths outside the agent/project dirs", async () => {
		const outside = path.join(tmp, "outside.md");
		await fs.writeFile(outside, "secret");
		const link = path.join(agentDir, "personas", "link.md");
		await fs.symlink(outside, link);
		const host = createAdvisorInstructionFiles(
			dirs(),
			async () => "pwned",
			() => true,
		);
		await host.resolveInstructions(`@personas/link.md\n@${outside}\n@personas/x.md`, "user");
		await expect(host.editFile(link)).rejects.toThrow("outside the agent/project dir");
		await expect(host.editFile(outside)).rejects.toThrow("outside the agent/project dir");
		expect(await Bun.file(outside).text()).toBe("secret");
		expect(await host.editFile(persona)).toBe("pwned");
	});
});
