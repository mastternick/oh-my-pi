/**
 * Managed-skills primitives for the experimental auto-learn feature.
 *
 * Managed skills are auto-generated/enhanced `SKILL.md` files kept in an
 * isolated directory (`~/.omp/agent/managed-skills`) separate from
 * user-authored skills (`~/.omp/agent/skills`). They are discovered and
 * surfaced like normal skills, but every write here is confined to
 * `getManagedSkillsDir()` — auto-management can never touch authored skills.
 */
import { constants as fsConstants, type Stats } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getAgentDir, isEnoent } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";

/** Provider id stamped on discovered managed skills (distinguishes them from authored). */
export const MANAGED_SKILLS_PROVIDER_ID = "omp-managed";

/** Hard cap on a managed SKILL.md body to keep generated skills bounded. */
export const MAX_MANAGED_SKILL_BYTES = 64_000;

const SKILL_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** Resolve the isolated managed-skills directory (`~/.omp/agent/managed-skills`). */
export function getManagedSkillsDir(agentDir: string = getAgentDir()): string {
	return path.join(agentDir, "managed-skills");
}

/**
 * Validate + normalize a managed-skill name. Throws on anything outside the
 * strict allowlist so a bad name can never escape `getManagedSkillsDir()`
 * (blocks `..`, slashes, empty, and uppercase).
 */
export function sanitizeSkillName(raw: string): string {
	const name = raw.trim().toLowerCase();
	if (!SKILL_NAME_PATTERN.test(name)) {
		throw new Error(
			`Invalid skill name "${raw}". Use lowercase letters, digits, and hyphens (1-64 chars, starting with a letter or digit).`,
		);
	}
	return name;
}

/**
 * Whether `name` is a safe managed-skill name (the exact post-sanitize shape).
 * Used to validate names read from disk at discovery time — a managed
 * `SKILL.md` whose `frontmatter.name` was not produced by `sanitizeSkillName`
 * (e.g. hand-placed) must not render unescaped into the system prompt.
 */
export function isValidManagedSkillName(name: string): boolean {
	return SKILL_NAME_PATTERN.test(name);
}

/**
 * Neutralize a machine-generated managed-skill description so it cannot break
 * out of the system prompt's `<skills>` listing. Managed descriptions are
 * generated from prior task content and persist across sessions, so this is a
 * trust boundary: strip control/format chars, angle brackets (`<system-directive>`
 * / `</skills>`), and Markdown fence delimiters (backticks, `~~~`), then collapse
 * to a single line. Applied on BOTH write and read so existing files are safe too.
 */
export function sanitizeManagedDescription(raw: string): string {
	return raw
		.replace(/[\p{Cc}\p{Cf}]/gu, " ")
		.replace(/[<>`]/g, "")
		.replace(/~{2,}/g, "~")
		.replace(/\s+/g, " ")
		.trim();
}

/**
 * Serialize the minimal `name`/`description` frontmatter block via the repo's
 * YAML helper (round-trips through `parseFrontmatter`).
 */
export function toSkillFrontmatter(name: string, description: string): string {
	const frontmatter = YAML.stringify(
		{ name, description: sanitizeManagedDescription(description) },
		null,
		2,
	).trimEnd();
	return `---\n${frontmatter}\n---\n`;
}

export interface ManagedSkillReferenceFile {
	path: string;
	content: string;
}

export interface WriteManagedSkillInput {
	action: "create" | "update";
	name: string;
	description: string;
	body: string;
	files?: ManagedSkillReferenceFile[];
}

const REFERENCE_PATH_PATTERN = /^references\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}\.md$/;

function validateReferenceFiles(files: ManagedSkillReferenceFile[] | undefined): ManagedSkillReferenceFile[] {
	if (!files) return [];
	const validated = files.map(file => {
		if (!REFERENCE_PATH_PATTERN.test(file.path)) {
			throw new Error(`Invalid managed skill reference path "${file.path}". Use references/<name>.md.`);
		}
		if (Buffer.byteLength(file.content, "utf8") > MAX_MANAGED_SKILL_BYTES) {
			throw new Error(`Managed skill reference "${file.path}" exceeds the ${MAX_MANAGED_SKILL_BYTES}-byte limit.`);
		}
		return file;
	});
	if (new Set(validated.map(file => file.path)).size !== validated.length) {
		throw new Error("Managed skill reference paths must be unique.");
	}
	return validated;
}

export function isManagedSkillOverBudget(contentBytes: number, description: string): boolean {
	return contentBytes > 6_000 || description.length > 300;
}

/**
 * Serialize create/update/delete on the same skill name. Both tools are
 * non-exclusive, so a parallel tool batch in one turn can run two mutations on
 * the same skill at once (e.g. an update observing the file mid-delete). This
 * per-name promise chain runs same-skill mutations in submission order while
 * different names still proceed in parallel. In-process only; cross-process
 * races are out of scope.
 */
const skillMutationChains = new Map<string, Promise<unknown>>();
function serializeSkillMutation<T>(name: string, op: () => Promise<T>): Promise<T> {
	const prev = skillMutationChains.get(name) ?? Promise.resolve();
	const run = prev.then(op, op);
	const guarded = run.catch(() => {});
	skillMutationChains.set(name, guarded);
	void guarded.finally(() => {
		if (skillMutationChains.get(name) === guarded) skillMutationChains.delete(name);
	});
	return run;
}

/**
 * Validate the managed-skills root before composing any child path. A symlinked
 * root is allowed when it resolves to an existing directory: the operator may
 * point the store at the shared skills tree (`~/.omp/agent/managed-skills` ->
 * `~/meta/notes/omp-skills`). Child paths stay inside that target because a
 * skill name is one safe path segment and a child directory symlink is rejected
 * at the mutation itself. A broken link or a link to a non-directory has no
 * defined write target, so it is refused.
 */
async function assertManagedRootSafe(): Promise<void> {
	const root = getManagedSkillsDir();
	const rootStat = await fs.lstat(root).catch(err => {
		if (isEnoent(err)) return null;
		throw err;
	});
	if (!rootStat?.isSymbolicLink()) return;
	const targetStat = await fs.stat(root).catch(err => {
		if (isEnoent(err)) {
			throw new Error(`The managed-skills root ${root} is a broken symlink; refusing to write.`);
		}
		throw err;
	});
	if (!targetStat.isDirectory()) {
		throw new Error(`The managed-skills root ${root} links to a non-directory; refusing to write.`);
	}
}

const UPDATE_FILE_OPEN_FLAGS = fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW;

function assertManagedSkillFileSafeForUpdate(name: string, fileStat: Stats): void {
	if (!fileStat.isFile()) {
		throw new Error(`Managed skill "${name}" SKILL.md is not a regular file; refusing to overwrite it.`);
	}
	if (fileStat.nlink > 1) {
		throw new Error(
			`Managed skill "${name}" SKILL.md has ${fileStat.nlink} hard links; refusing to overwrite a file that may be user-authored elsewhere.`,
		);
	}
}

async function openManagedSkillFileForUpdate(name: string, file: string) {
	try {
		return await fs.open(file, UPDATE_FILE_OPEN_FLAGS);
	} catch (err) {
		if ((err as { code?: string }).code === "ELOOP") {
			throw new Error(`Managed skill "${name}" SKILL.md is a symlink; refusing to overwrite it.`);
		}
		throw err;
	}
}

/** Pre-flight: reject every unsafe reference target before any file is written. */
async function assertReferenceFilesSafe(name: string, dir: string, files: ManagedSkillReferenceFile[]): Promise<void> {
	if (files.length === 0) return;
	const referencesDir = path.join(dir, "references");
	const referencesStat = await fs.lstat(referencesDir).catch(err => {
		if (isEnoent(err)) return null;
		throw err;
	});
	if (referencesStat?.isSymbolicLink()) {
		throw new Error(`Managed skill "${name}" references directory is a symlink; refusing to write.`);
	}
	if (referencesStat && !referencesStat.isDirectory()) {
		throw new Error(`Managed skill "${name}" references path is not a directory; refusing to write.`);
	}
	for (const reference of files) {
		const file = path.join(referencesDir, reference.path.slice("references/".length));
		const fileStat = await fs.lstat(file).catch(err => {
			if (isEnoent(err)) return null;
			throw err;
		});
		if (fileStat?.isSymbolicLink()) {
			throw new Error(`Managed skill "${name}" reference "${reference.path}" is a symlink; refusing to write.`);
		}
		if (fileStat && (!fileStat.isFile() || fileStat.nlink > 1)) {
			throw new Error(`Managed skill "${name}" reference "${reference.path}" is not a safe regular file.`);
		}
	}
}

/** Write or remove the explicitly supplied flat reference files. */
async function applyReferenceFiles(name: string, dir: string, files: ManagedSkillReferenceFile[]): Promise<void> {
	if (files.length === 0) return;
	const referencesDir = path.join(dir, "references");
	const referencesStat = await fs.lstat(referencesDir).catch(err => {
		if (isEnoent(err)) return null;
		throw err;
	});
	if (referencesStat?.isSymbolicLink()) {
		throw new Error(`Managed skill "${name}" references directory is a symlink; refusing to write.`);
	}
	await fs.mkdir(referencesDir, { recursive: true });
	for (const reference of files) {
		const file = path.join(referencesDir, reference.path.slice("references/".length));
		const fileStat = await fs.lstat(file).catch(err => {
			if (isEnoent(err)) return null;
			throw err;
		});
		if (fileStat?.isSymbolicLink()) {
			throw new Error(`Managed skill "${name}" reference "${reference.path}" is a symlink; refusing to write.`);
		}
		if (fileStat && (!fileStat.isFile() || fileStat.nlink > 1)) {
			throw new Error(`Managed skill "${name}" reference "${reference.path}" is not a safe regular file.`);
		}
		if (!reference.content) {
			if (fileStat) await fs.rm(file);
			continue;
		}
		if (!fileStat) {
			await fs.writeFile(file, reference.content, { flag: "wx" });
			continue;
		}
		const handle = await fs.open(file, UPDATE_FILE_OPEN_FLAGS);
		try {
			const openStat = await handle.stat();
			if (!openStat.isFile() || openStat.nlink > 1) {
				throw new Error(`Managed skill "${name}" reference "${reference.path}" is not a safe regular file.`);
			}
			await handle.truncate(0);
			await handle.writeFile(reference.content);
		} finally {
			await handle.close();
		}
	}
}

/** Create or update a managed `SKILL.md`. Returns the resolved file path. */
export async function writeManagedSkill(input: WriteManagedSkillInput): Promise<{ path: string; overBudget: boolean }> {
	const referenceFiles = validateReferenceFiles(input.files);
	const name = sanitizeSkillName(input.name);
	const description = sanitizeManagedDescription(input.description);
	const body = input.body.trim();
	// Reject empty content: an all-whitespace/control description sanitizes to ""
	// and the `requireDescription` discovery scan then silently drops the skill,
	// so the tool would report success for a skill that never appears.
	if (!description) {
		throw new Error(`Managed skill "${name}" needs a non-empty description.`);
	}
	if (!body) {
		throw new Error(`Managed skill "${name}" needs a non-empty body.`);
	}
	const content = `${toSkillFrontmatter(name, description)}\n${body}\n`;
	const bytes = Buffer.byteLength(content, "utf8");
	const overBudget = isManagedSkillOverBudget(bytes, description);
	// Cap the UTF-8 byte size of the FINAL file (body + description + frontmatter),
	// not the UTF-16 code-unit length of the body alone.
	if (bytes > MAX_MANAGED_SKILL_BYTES) {
		throw new Error(
			`Managed skill is ${bytes} bytes; the limit is ${MAX_MANAGED_SKILL_BYTES}. Trim the body or description.`,
		);
	}
	return serializeSkillMutation(name, async () => {
		await assertManagedRootSafe();
		const dir = path.join(getManagedSkillsDir(), name);
		const file = path.join(dir, "SKILL.md");
		// Reject a symlinked skill directory: an intermediate symlink would let the
		// write escape the isolated managed root. lstat does not follow the final
		// component, so a symlinked `dir` is caught here.
		const dirStat = await fs.lstat(dir).catch(err => {
			if (isEnoent(err)) return null;
			throw err;
		});
		if (dirStat?.isSymbolicLink()) {
			throw new Error(
				`Managed skill "${name}" resolves through a symlink; refusing to write outside the managed directory.`,
			);
		}
		if (input.action === "create") {
			await assertReferenceFilesSafe(name, dir, referenceFiles);
			if (
				await fs.lstat(file).then(
					() => true,
					err => (isEnoent(err) ? false : Promise.reject(err)),
				)
			) {
				throw new Error(`Managed skill "${name}" already exists. Use action "update" to change it.`);
			}
			await fs.mkdir(dir, { recursive: true });
			// References first: a failed reference write must not leave a SKILL.md
			// that points at content which never landed.
			await applyReferenceFiles(name, dir, referenceFiles);
			// O_CREAT|O_EXCL ("wx"): atomic create that fails if the file already
			// exists (closing the check-then-write race) and refuses a symlinked SKILL.md.
			try {
				await fs.writeFile(file, content, { flag: "wx" });
			} catch (err) {
				if ((err as { code?: string }).code === "EEXIST") {
					throw new Error(`Managed skill "${name}" already exists. Use action "update" to change it.`);
				}
				throw err;
			}
			return { path: file, overBudget };
		}
		// update: the file must already exist, be a plain managed file, and must
		// not share an inode with a user-authored file via hard link. Open the
		// checked file handle before truncating so a path swap after lstat cannot
		// redirect the write into a symlink or newly hard-linked target.
		const fileStat = await fs.lstat(file).catch(err => {
			if (isEnoent(err)) return null;
			throw err;
		});
		if (fileStat === null) {
			throw new Error(`Managed skill "${name}" does not exist. Use action "create" to add it.`);
		}
		if (fileStat.isSymbolicLink()) {
			throw new Error(`Managed skill "${name}" SKILL.md is a symlink; refusing to overwrite it.`);
		}
		assertManagedSkillFileSafeForUpdate(name, fileStat);
		const handle = await openManagedSkillFileForUpdate(name, file);
		try {
			const openStat = await handle.stat();
			assertManagedSkillFileSafeForUpdate(name, openStat);
			// Validate and write references before truncating SKILL.md so a failure
			// leaves the previous SKILL.md intact.
			await assertReferenceFilesSafe(name, dir, referenceFiles);
			await applyReferenceFiles(name, dir, referenceFiles);
			await handle.truncate(0);
			await handle.writeFile(content);
		} finally {
			await handle.close();
		}
		return { path: file, overBudget };
	});
}

/** Delete a managed skill directory. Throws when it does not exist. */
export async function deleteManagedSkill(name: string): Promise<void> {
	const safe = sanitizeSkillName(name);
	await serializeSkillMutation(safe, async () => {
		await assertManagedRootSafe();
		const dir = path.join(getManagedSkillsDir(), safe);
		// Refuse to follow a symlinked skill directory (rm would delete the target).
		const dirStat = await fs.lstat(dir).catch(err => {
			if (isEnoent(err)) return null;
			throw err;
		});
		if (dirStat?.isSymbolicLink()) {
			throw new Error(`Managed skill "${safe}" is a symlink; refusing to delete outside the managed directory.`);
		}
		try {
			await fs.rm(dir, { recursive: true });
		} catch (err) {
			if (isEnoent(err)) {
				throw new Error(`Managed skill "${safe}" does not exist.`);
			}
			throw err;
		}
	});
}
