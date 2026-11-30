import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	addAdvisorInstance,
	advisorReferencesRole,
	loadPersonaCatalog,
	removeAdvisorInstance,
} from "../../src/advisor/personas";
import { loadWatchdogConfigFile, saveWatchdogConfigFile, serializeWatchdogConfig } from "../../src/advisor/config";
import type { WatchdogConfigDoc } from "@oh-my-pi/pi-tui/overlays/advisor-config";

const CRITIC = {
	slug: "critic",
	label: "Constructive critic",
	prompt: "critic.md",
	defaults: {
		reviewMode: "turn" as const,
		reviewInterval: 3,
		syncBacklog: "strict" as const,
		maxNotesPerUpdate: 2,
		tools: ["read", "grep", "glob"],
	},
};

const COACH = {
	slug: "coach",
	label: "Session coach",
	prompt: "coach.md",
	defaults: {
		scope: "main" as const,
		reviewMode: "agent-end" as const,
		syncBacklog: "off" as const,
		maxNotesPerUpdate: 2,
		tools: ["read", "grep"],
	},
};

const existingDoc = (): WatchdogConfigDoc => ({
	advisors: [
		{
			name: "Constructive critic",
			model: "@advisor-critic, @advisor",
			tools: ["read", "grep", "glob"],
			reviewMode: "turn",
			syncBacklog: "strict",
			instructions: "@personas/critic.md",
			maxNotesPerUpdate: 2,
			reviewInterval: 3,
		},
		{
			name: "Session coach",
			model: "@advisor-coach, @advisor",
			tools: ["read", "grep"],
			instructions: "@personas/coach.md",
		},
	],
});

describe("loadPersonaCatalog", () => {
	let agentDir: string;

	beforeEach(async () => {
		agentDir = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-personas-"));
		await fsp.mkdir(path.join(agentDir, "personas"));
	});

	afterEach(async () => {
		await fsp.rm(agentDir, { recursive: true, force: true });
	});

	it("merges top-level defaults under each entry's defaults, field by field", async () => {
		const catalog = [
			"defaults:",
			"  reviewMode: agent-end",
			"  tools: [read, grep, glob]",
			"personas:",
			"  - slug: critic",
			"    label: Constructive critic",
			"    prompt: critic-persona.md",
			"    description: Reviews proposals.",
			"    defaults:",
			"      reviewMode: turn",
			"      reviewInterval: 3",
			"  - slug: security",
			"    label: Security adversary",
		].join("\n");
		await Bun.write(path.join(agentDir, "personas", "catalog.yml"), catalog);

		const { entries, warnings } = await loadPersonaCatalog(agentDir);
		expect(warnings).toEqual([]);
		expect(entries.map(entry => entry.slug)).toEqual(["critic", "security"]);
		expect(entries[0]?.prompt).toBe("critic-persona.md");
		// A missing `prompt` defaults to the slug's markdown file.
		expect(entries[1]?.prompt).toBe("security.md");
		expect(entries[0]?.defaults).toMatchObject({
			reviewMode: "turn",
			reviewInterval: 3,
			tools: ["read", "grep", "glob"],
		});
		expect(entries[1]?.defaults).toMatchObject({ reviewMode: "agent-end", tools: ["read", "grep", "glob"] });
		expect(entries[0]?.description).toBe("Reviews proposals.");
	});

	it("reports a missing catalog and yields no templates", async () => {
		const { entries, warnings } = await loadPersonaCatalog(agentDir);
		expect(entries).toEqual([]);
		expect(warnings[0]).toContain("persona catalog not found");
	});

	it("drops malformed entries while keeping healthy ones", async () => {
		const catalog = [
			"personas:",
			"  - slug: critic",
			"    label: Constructive critic",
			"  - label: Missing slug",
			"  - just-a-string",
		].join("\n");
		await Bun.write(path.join(agentDir, "personas", "catalog.yml"), catalog);

		const { entries, warnings } = await loadPersonaCatalog(agentDir);
		expect(entries.map(entry => entry.slug)).toEqual(["critic"]);
		expect(warnings).toHaveLength(2);
		expect(warnings[0]).toContain("missing slug");
	});

	it("reports unparseable YAML without throwing", async () => {
		await Bun.write(path.join(agentDir, "personas", "catalog.yml"), "personas: [\n");
		const { entries, warnings } = await loadPersonaCatalog(agentDir);
		expect(entries).toEqual([]);
		expect(warnings[0]).toContain("failed to parse YAML");
	});
});

describe("advisor instance add/remove", () => {
	it("allocates critic, then critic 2, and keeps @personas instructions literal", () => {
		const first = addAdvisorInstance({ advisors: [] }, CRITIC, []);
		expect(first.roleId).toBe("advisor-critic");
		expect(first.name).toBe("Constructive critic");
		expect(first.doc.advisors[0]).toEqual({
			name: "Constructive critic",
			model: "@advisor-critic, @advisor",
			instructions: "@personas/critic.md",
			tools: ["read", "grep", "glob"],
			reviewMode: "turn",
			reviewInterval: 3,
			syncBacklog: "strict",
			maxNotesPerUpdate: 2,
		});

		const second = addAdvisorInstance(first.doc, CRITIC, [first.roleId]);
		expect(second.roleId).toBe("advisor-critic-2");
		expect(second.name).toBe("Constructive critic 2");
		expect(second.doc.advisors[1]?.model).toBe("@advisor-critic-2, @advisor");

		const serialized = serializeWatchdogConfig(second.doc);
		expect(serialized).toContain('instructions: "@personas/critic.md"');
		expect(serialized).not.toContain("You are a constructive critic");
	});

	it("round-trips a saved instance through the file loader", async () => {
		const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-personas-doc-"));
		try {
			const file = path.join(dir, "WATCHDOG.yml");
			const added = addAdvisorInstance({ advisors: [] }, COACH, []);
			await saveWatchdogConfigFile(file, added.doc);
			expect(await loadWatchdogConfigFile(file)).toEqual(added.doc);
		} finally {
			await fsp.rm(dir, { recursive: true, force: true });
		}
	});

	it("recognises the live @role, @parent model chain and only the first selector identifies the role", () => {
		const doc = existingDoc();
		expect(advisorReferencesRole(doc.advisors[0]!, "advisor-critic")).toBe(true);
		expect(advisorReferencesRole(doc.advisors[0]!, "advisor-coach")).toBe(false);
		// A literal fallback after the primary selector is not the role identity.
		const literalFallback = { ...doc.advisors[1]!, model: "@advisor-coach, opencode-go/deepseek-v4.1-flash:auto" };
		expect(advisorReferencesRole(literalFallback, "advisor-coach")).toBe(true);
		const trailingOnly = { ...doc.advisors[0]!, model: "@advisor, @advisor-critic" };
		expect(advisorReferencesRole(trailingOnly, "advisor-critic")).toBe(false);
	});

	it("removes the matching entry and refuses the last advisor", () => {
		const doc = existingDoc();
		const removed = removeAdvisorInstance(doc, "advisor-critic");
		expect(removed.kind).toBe("removed");
		if (removed.kind !== "removed") throw new Error("expected removal");
		expect(removed.advisor.name).toBe("Constructive critic");
		expect(removed.doc.advisors.map(advisor => advisor.name)).toEqual(["Session coach"]);

		const last = removeAdvisorInstance(removed.doc, "advisor-coach");
		expect(last.kind).toBe("last-advisor");
	});

	it("reports a role with no matching entry", () => {
		expect(removeAdvisorInstance(existingDoc(), "advisor-security").kind).toBe("not-found");
	});
});
