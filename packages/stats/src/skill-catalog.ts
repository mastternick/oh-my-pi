import type { Database } from "bun:sqlite";
import { YAML } from "bun";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getAgentDir } from "@oh-my-pi/pi-utils";
import type { WorkflowSkillCatalogRow, WorkflowSkillSnapshot } from "./shared-types";

interface CatalogResult {
	skills: WorkflowSkillCatalogRow[];
	descriptionChars: number;
	snapshot: WorkflowSkillSnapshot | null;
	trend: WorkflowSkillSnapshot[];
}

async function fileSize(file: string): Promise<number> {
	try {
		return (await fs.stat(file)).size;
	} catch {
		return 0;
	}
}

function descriptionLength(text: string): number {
	const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
	if (!match) return 0;
	try {
		const parsed = YAML.parse(match[1]) as { description?: unknown } | null;
		return typeof parsed?.description === "string" ? parsed.description.trim().length : 0;
	} catch {
		return 0;
	}
}

/** Read the two local skill catalogs without modifying either catalog. */
export async function readSkillCatalog(db: Database): Promise<CatalogResult> {
	const root = getAgentDir();
	const bySkill = new Map<string, WorkflowSkillCatalogRow>();
	for (const catalog of ["skills", "managed-skills"]) {
		let entries: string[];
		try {
			entries = (await fs.readdir(path.join(root, catalog), { withFileTypes: true }))
				.filter(entry => entry.isDirectory())
				.map(entry => entry.name);
		} catch {
			continue;
		}
		for (const skill of entries) {
			const dir = path.join(root, catalog, skill);
			const skillFile = path.join(dir, "SKILL.md");
			let descriptionChars = 0;
			try {
				descriptionChars = descriptionLength(await fs.readFile(skillFile, "utf8"));
			} catch {}
			let referenceBytes = 0;
			try {
				const refs = await fs.readdir(path.join(dir, "references"), { withFileTypes: true });
				for (const ref of refs) {
					if (ref.isFile() && ref.name.endsWith(".md"))
						referenceBytes += await fileSize(path.join(dir, "references", ref.name));
				}
			} catch {}
			const previous = bySkill.get(skill);
			bySkill.set(skill, {
				skill,
				skillBytes: (previous?.skillBytes ?? 0) + (await fileSize(skillFile)),
				referenceBytes: (previous?.referenceBytes ?? 0) + referenceBytes,
				descriptionChars: (previous?.descriptionChars ?? 0) + descriptionChars,
			});
		}
	}
	const skills = [...bySkill.values()].sort(
		(a, b) => b.skillBytes + b.referenceBytes - (a.skillBytes + a.referenceBytes) || a.skill.localeCompare(b.skill),
	);
	const totals = skills.reduce(
		(sum, row) => ({
			skillBytes: sum.skillBytes + row.skillBytes,
			referenceBytes: sum.referenceBytes + row.referenceBytes,
			descriptionChars: sum.descriptionChars + row.descriptionChars,
		}),
		{ skillBytes: 0, referenceBytes: 0, descriptionChars: 0 },
	);
	const day = new Date().toISOString().slice(0, 10);
	db.query(
		"INSERT OR REPLACE INTO skill_size_snapshots (day, skill_bytes, reference_bytes, description_chars, skills) VALUES (?, ?, ?, ?, ?)",
	).run(day, totals.skillBytes, totals.referenceBytes, totals.descriptionChars, skills.length);
	const snapshot = db
		.query(
			"SELECT day, skill_bytes AS skillBytes, reference_bytes AS referenceBytes, description_chars AS descriptionChars, skills FROM skill_size_snapshots WHERE day = ?",
		)
		.get(day) as WorkflowSkillSnapshot | null;
	const trend = db
		.query(
			"SELECT day, skill_bytes AS skillBytes, reference_bytes AS referenceBytes, description_chars AS descriptionChars, skills FROM skill_size_snapshots ORDER BY day DESC LIMIT 90",
		)
		.all() as WorkflowSkillSnapshot[];
	return { skills, descriptionChars: totals.descriptionChars, snapshot, trend };
}
