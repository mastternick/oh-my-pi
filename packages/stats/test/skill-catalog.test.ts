import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { initDb, currentDb } from "@oh-my-pi/omp-stats/db";
import { readSkillCatalog } from "@oh-my-pi/omp-stats/skill-catalog";
import { getAgentDir } from "@oh-my-pi/pi-utils";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("skill-catalog");

describe("readSkillCatalog", () => {
	it("reads the agent dir, measures folded descriptions and reference bytes", async () => {
		await initDb();
		const db = currentDb();
		if (!db) throw new Error("db not open");
		const skillDir = path.join(getAgentDir(), "skills", "folded");
		await fs.mkdir(path.join(skillDir, "references"), { recursive: true });
		await Bun.write(
			path.join(skillDir, "SKILL.md"),
			"---\nname: folded\ndescription: >-\n  first line\n  second line\n---\nbody\n",
		);
		await Bun.write(path.join(skillDir, "references", "a.md"), "12345");
		const managedDir = path.join(getAgentDir(), "managed-skills", "quoted");
		await fs.mkdir(managedDir, { recursive: true });
		await Bun.write(path.join(managedDir, "SKILL.md"), '---\nname: quoted\ndescription: "short one"\n---\nbody\n');

		const catalog = await readSkillCatalog(db);
		const folded = catalog.skills.find(row => row.skill === "folded");
		const quoted = catalog.skills.find(row => row.skill === "quoted");
		expect(folded?.descriptionChars).toBe("first line second line".length);
		expect(folded?.referenceBytes).toBe(5);
		expect(quoted?.descriptionChars).toBe("short one".length);
		expect(catalog.descriptionChars).toBe(folded!.descriptionChars + quoted!.descriptionChars);
		expect(catalog.snapshot?.skills).toBe(2);
		expect(catalog.trend.length).toBe(1);
	});
});
