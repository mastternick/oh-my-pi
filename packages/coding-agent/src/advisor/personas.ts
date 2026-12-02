/**
 * Persona catalog + advisor-instance helpers for the `/model` Roles tree.
 *
 * A persona is one entry in `<agentDir>/personas/catalog.yml`; adding it creates
 * one user-level `WATCHDOG.yml` advisor plus the matching `advisor-*` model role.
 * The catalog is deliberately separate from the prompt markdown so the existing
 * `@personas/<slug>.md` import keeps round-tripping untouched.
 */

import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { isEnoent, logger } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
import type {
	AdvisorConfig,
	AdvisorReviewMode,
	AdvisorSessionScope,
	AdvisorSyncBacklog,
	WatchdogConfigDoc,
} from "@oh-my-pi/pi-tui/overlays/advisor-config";
import { ADVISOR_SESSION_SCOPES, ADVISOR_SYNC_BACKLOG_MODES } from "@oh-my-pi/pi-tui/overlays/advisor-config";
import { roleReferencedBySelector } from "../config/model-roles";

/** Catalog defaults copied into a new advisor entry; omitted fields fall back to the runtime defaults. */
export interface PersonaDefaults {
	reviewMode?: AdvisorReviewMode;
	reviewInterval?: number;
	scope?: AdvisorSessionScope;
	tools?: string[];
	maxNotesPerUpdate?: number;
	syncBacklog?: AdvisorSyncBacklog;
}

/** One addable persona from `personas/catalog.yml`. */
export interface PersonaCatalogEntry {
	slug: string;
	label: string;
	/** Prompt file in `personas/`; `@personas/<prompt>` is the entry's instructions value. */
	prompt: string;
	description?: string;
	defaults: PersonaDefaults;
}

export interface PersonaCatalogLoad {
	entries: PersonaCatalogEntry[];
	/** Non-fatal problems (missing file, malformed entries); the host surfaces the first one once. */
	warnings: string[];
}

const recordSchema = type("Record<string, unknown>");

/** A YAML mapping, parsed through the project's schema validator; arrays and scalars yield undefined. */
function asRecord(value: unknown): Record<string, unknown> | undefined {
	const parsed = recordSchema(value);
	return parsed instanceof type.errors ? undefined : parsed;
}

function stringField(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** Normalize the optional default fields of one catalog entry. */
function parseDefaults(raw: Record<string, unknown>): PersonaDefaults {
	const defaults: PersonaDefaults = {};
	const reviewMode = raw.reviewMode;
	if (reviewMode === "turn" || reviewMode === "agent-end") defaults.reviewMode = reviewMode;
	const reviewInterval = raw.reviewInterval;
	if (typeof reviewInterval === "number" && Number.isInteger(reviewInterval) && reviewInterval >= 1) {
		defaults.reviewInterval = reviewInterval;
	}
	const scope = raw.scope;
	if (typeof scope === "string" && (ADVISOR_SESSION_SCOPES as readonly string[]).includes(scope)) {
		defaults.scope = scope as AdvisorSessionScope;
	}
	if (Array.isArray(raw.tools) && raw.tools.every(tool => typeof tool === "string")) {
		defaults.tools = [...raw.tools];
	}
	const maxNotes = raw.maxNotesPerUpdate;
	if (typeof maxNotes === "number" && Number.isFinite(maxNotes) && maxNotes >= 1) {
		defaults.maxNotesPerUpdate = Math.trunc(maxNotes);
	}
	const syncBacklog = raw.syncBacklog;
	if (typeof syncBacklog === "string" && (ADVISOR_SYNC_BACKLOG_MODES as readonly string[]).includes(syncBacklog)) {
		defaults.syncBacklog = syncBacklog as AdvisorSyncBacklog;
	}
	return defaults;
}

/** Entries may be a root list, a `personas`/`entries`/`catalog` list, or a slug-keyed mapping. */
function catalogEntryList(raw: unknown): unknown[] | undefined {
	if (Array.isArray(raw)) return raw;
	const record = asRecord(raw);
	if (!record) return undefined;
	for (const key of ["personas", "entries", "catalog", "templates"]) {
		const value = record[key];
		if (Array.isArray(value)) return value;
		const bySlug = asRecord(value);
		if (bySlug) {
			return Object.entries(bySlug).map(([slug, entry]) => {
				const spec = asRecord(entry);
				return spec ? { slug, ...spec } : entry;
			});
		}
	}
	// A bare slug → spec mapping is also accepted.
	if (Object.values(record).some(value => asRecord(value) !== undefined)) {
		return Object.entries(record).map(([slug, entry]) => {
			const spec = asRecord(entry);
			return spec ? { slug, ...spec } : entry;
		});
	}
	return undefined;
}

function parseCatalog(raw: unknown, source: string): PersonaCatalogLoad {
	const list = catalogEntryList(raw);
	if (!list) return { entries: [], warnings: [`${source}: expected a list of personas`] };
	// Top-level defaults apply to every persona field by field; the entry's own
	// `defaults` block wins where both set the same field.
	const rootDefaults = asRecord(asRecord(raw)?.defaults) ?? {};
	const entries: PersonaCatalogEntry[] = [];
	const warnings: string[] = [];
	for (const [index, value] of list.entries()) {
		const entry = asRecord(value);
		if (!entry) {
			warnings.push(`${source}: persona #${index + 1} dropped — expected a mapping`);
			continue;
		}
		const slug = stringField(entry.slug) ?? stringField(entry.id);
		if (!slug) {
			warnings.push(`${source}: persona #${index + 1} dropped — missing slug`);
			continue;
		}
		const label = stringField(entry.label) ?? stringField(entry.name) ?? slug;
		const prompt = stringField(entry.prompt) ?? `${slug}.md`;
		const description = stringField(entry.description);
		const entryDefaults = asRecord(entry.defaults) ?? entry;
		const defaultsRaw = { ...rootDefaults, ...entryDefaults };
		entries.push({
			slug,
			label,
			prompt,
			...(description ? { description } : {}),
			defaults: parseDefaults(defaultsRaw),
		});
	}
	return { entries, warnings };
}

/** Read `<agentDir>/personas/catalog.yml`; a missing or invalid catalog yields no templates plus a warning. */
export async function loadPersonaCatalog(agentDir: string): Promise<PersonaCatalogLoad> {
	const source = path.join(agentDir, "personas", "catalog.yml");
	let text: string;
	try {
		text = await Bun.file(source).text();
	} catch (error) {
		if (!isEnoent(error)) logger.warn("Persona catalog: failed to read", { path: source, error: String(error) });
		return { entries: [], warnings: [`${source}: persona catalog not found`] };
	}
	let parsed: unknown;
	try {
		parsed = YAML.parse(text);
	} catch (error) {
		const message = `${source}: failed to parse YAML (${String(error)})`;
		logger.warn("Persona catalog", { path: source, error: message });
		return { entries: [], warnings: [message] };
	}
	const result = parseCatalog(parsed, source);
	for (const warning of result.warnings) logger.warn("Persona catalog", { path: source, error: warning });
	return result;
}

/** One new advisor entry plus the model role that backs it. */
export interface AddedAdvisorInstance {
	doc: WatchdogConfigDoc;
	roleId: string;
	name: string;
}

/**
 * Append a persona as the first free `advisor-<slug>[-N]` instance. Names follow
 * the same sequence (`Constructive critic`, `Constructive critic 2`, …). The
 * model field chains the instance role into `@advisor`, so the child role is
 * the single place the model is pinned.
 */
export function addAdvisorInstance(
	doc: WatchdogConfigDoc,
	template: PersonaCatalogEntry,
	usedRoleIds: Iterable<string>,
): AddedAdvisorInstance {
	const used = new Set(usedRoleIds);
	let roleId = `advisor-${template.slug}`;
	for (let suffix = 2; used.has(roleId); suffix++) roleId = `advisor-${template.slug}-${suffix}`;

	let name = template.label;
	for (let suffix = 2; doc.advisors.some(advisor => advisor.name === name); suffix++) {
		name = `${template.label} ${suffix}`;
	}

	const advisor: AdvisorConfig = {
		name,
		model: `@${roleId}, @advisor`,
		instructions: `@personas/${template.prompt}`,
	};
	const defaults = template.defaults;
	if (defaults.tools !== undefined) advisor.tools = [...defaults.tools];
	if (defaults.reviewMode !== undefined) advisor.reviewMode = defaults.reviewMode;
	if (defaults.reviewInterval !== undefined) advisor.reviewInterval = defaults.reviewInterval;
	if (defaults.syncBacklog !== undefined) advisor.syncBacklog = defaults.syncBacklog;
	if (defaults.maxNotesPerUpdate !== undefined) advisor.maxNotesPerUpdate = defaults.maxNotesPerUpdate;
	if (defaults.scope !== undefined) advisor.scope = defaults.scope;

	return { doc: { ...doc, advisors: [...doc.advisors, advisor] }, roleId, name };
}

/**
 * Whether an advisor entry's primary `model` selector names `roleId` (`@role` or
 * `@role:level`). Only the first pattern identifies the backing role; later
 * selectors are fallbacks and may be a literal model.
 */
export function advisorReferencesRole(advisor: AdvisorConfig, roleId: string): boolean {
	const [primary] = (advisor.model ?? "").split(",");
	return primary !== undefined && roleReferencedBySelector(primary.trim()) === roleId;
}

/**
 * The child role a persona-style advisor draws its model from (`@advisor-coach, @advisor` →
 * `advisor-coach`). The shared `advisor` role is not a child, so it yields undefined.
 */
export function advisorChildRole(advisor: AdvisorConfig): string | undefined {
	const [primary] = (advisor.model ?? "").split(",");
	const role = primary === undefined ? undefined : roleReferencedBySelector(primary.trim());
	return role && role !== "advisor" ? role : undefined;
}

export type RemoveAdvisorResult =
	| { kind: "removed"; doc: WatchdogConfigDoc; advisor: AdvisorConfig }
	| { kind: "last-advisor" }
	| { kind: "not-found" };

/**
 * Remove the entry backed by `roleId` from one editable doc. Removing the last
 * entry is refused: an empty doc deletes `WATCHDOG.yml`, which would revive the
 * legacy default advisor.
 */
export function removeAdvisorInstance(doc: WatchdogConfigDoc, roleId: string): RemoveAdvisorResult {
	const index = doc.advisors.findIndex(advisor => advisorReferencesRole(advisor, roleId));
	if (index < 0) return { kind: "not-found" };
	if (doc.advisors.length <= 1) return { kind: "last-advisor" };
	const advisors = [...doc.advisors];
	const [advisor] = advisors.splice(index, 1);
	return { kind: "removed", doc: { ...doc, advisors }, advisor: advisor! };
}
