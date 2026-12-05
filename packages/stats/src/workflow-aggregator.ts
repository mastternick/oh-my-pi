/**
 * Workflow-efficiency view: spend, context and tool activity of the omp agents
 * (main, task subagents, advisors) over a dashboard time range, optionally
 * compared with an earlier window of the same length.
 *
 * Read-only and DB-derived. Subagent and advisor transcripts are ingested as
 * their own `session_file` rows, so ONE grouped scan over `messages` already
 * covers every agent; each figure below is folded from that single result, which
 * makes the lists add up to the totals by construction and never re-reads a
 * transcript.
 */

import type { Database } from "bun:sqlite";
import * as path from "node:path";
import { getAgentDir, getSessionsDir } from "@oh-my-pi/pi-utils";
import { currentDb, initDb, unpricedRequestSql } from "./db";
import { timeRangeSpanMs } from "./aggregator";
import type {
	AgentType,
	TimeRange,
	WorkflowCompactionStats,
	WorkflowDashboardStats,
	WorkflowGroupRow,
	WorkflowPeriodStats,
	WorkflowSessionRow,
	WorkflowSkillRow,
	WorkflowSkills,
	WorkflowToolRow,
} from "./shared-types";
import { readSkillCatalog } from "./skill-catalog";

const TOP_SESSIONS = 15;
const TOP_TOOLS = 12;
const SKILL_URI = /^skill:\/\/([^/:]+)(?:[/:]|$)/;

/** Extract a skill name from a read target; bare `skill://` is the catalog listing. */
export function skillNameFromTargetPath(target: string | null | undefined): string | null {
	if (!target || target === "skill://") return null;
	const uri = SKILL_URI.exec(target)?.[1];
	if (uri) return uri;
	// Disk reads count only inside this agent's own skill trees, and only a
	// directory entry (name followed by `/`), never a loose file.
	const agentDir = getAgentDir();
	for (const catalog of ["skills", "managed-skills"]) {
		const prefix = `${path.join(agentDir, catalog)}${path.sep}`;
		if (!target.startsWith(prefix)) continue;
		const rest = target.slice(prefix.length);
		const slash = rest.indexOf("/");
		if (slash > 0) return rest.slice(0, slash).split(":")[0] || null;
	}
	return null;
}

/** A bad `range`/`compare` request, reported to the client as HTTP 400. */
export class WorkflowRequestError extends Error {}

/** `compare` query value: no comparison, the window right before the current one, or a `YYYY-MM-DD` start day. */
export type WorkflowCompareRequest = "off" | "previous" | `${number}-${number}-${number}`;

const COMPARE_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Local midnight of a `YYYY-MM-DD` day; `null` when it is not a real calendar day. */
function localMidnight(date: string): number | null {
	const match = COMPARE_DATE.exec(date);
	if (!match) return null;
	const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
	const start = new Date(year, month - 1, day);
	if (start.getFullYear() !== year || start.getMonth() !== month - 1 || start.getDate() !== day) return null;
	return start.getTime();
}

/** Parse `?compare=` (missing = off); `null` when it is neither `off`, `previous` nor a real `YYYY-MM-DD` day. */
export function parseWorkflowCompare(value: string | null | undefined): WorkflowCompareRequest | null {
	const trimmed = value?.trim();
	if (!trimmed) return "off";
	if (trimmed === "off" || trimmed === "previous") return trimmed;
	return localMidnight(trimmed) === null ? null : (trimmed as WorkflowCompareRequest);
}

export interface WorkflowPeriods {
	since: number;
	until: number;
	comparison: { mode: "previous" | "date"; since: number; until: number } | null;
}

/**
 * Window bounds (inclusive, Unix ms) for a request made at `now`. `all` starts
 * at 0. The comparison has the current window's length and never overlaps it:
 * `previous` ends 1 ms before the current start, `date` starts at that day's
 * local midnight and must end before the current start.
 */
export function resolveWorkflowPeriods(
	range: TimeRange,
	compare: WorkflowCompareRequest,
	now: number,
): WorkflowPeriods {
	const span = timeRangeSpanMs(range);
	const since = span === null ? 0 : now - span;
	if (compare === "off") return { since, until: now, comparison: null };
	if (span === null) throw new WorkflowRequestError("compare is not available for range=all");
	if (compare === "previous") {
		return { since, until: now, comparison: { mode: "previous", since: since - span, until: since - 1 } };
	}
	const start = localMidnight(compare);
	if (start === null) throw new WorkflowRequestError("compare must be off, previous or a YYYY-MM-DD date");
	const end = start + span - 1;
	if (end >= since) throw new WorkflowRequestError("compare window must end before the current window starts");
	return { since, until: now, comparison: { mode: "date", since: start, until: end } };
}

/**
 * A conversation turn: an assistant message (NULL purpose) or the billed usage
 * of a discarded one. Mirrors `sideChannelCategory(purpose) === null`; every
 * other `model_usage` row is a side-channel call.
 */
const IS_TURN = `(purpose IS NULL OR purpose = 'discarded-turn' OR purpose LIKE 'discarded-turn:%')`;
const CONTEXT_TOKENS = "(input_tokens + cache_read_tokens + cache_write_tokens)";

interface MessageGroupRow {
	session_file: string;
	agent_type: AgentType;
	model: string;
	provider: string;
	folder: string;
	requests: number;
	errors: number;
	cost: number;
	cost_input: number;
	cost_output: number;
	cost_cache_read: number;
	cost_cache_write: number;
	unpriced: number;
	turns: number;
	side_cost: number;
	ctx_n: number;
	ctx_sum: number;
	ctx_max: number | null;
	duration_n: number;
	duration_sum: number;
	duration_max: number | null;
	ttft_n: number;
	ttft_sum: number;
	first_ts: number;
	last_ts: number;
}

interface Slice {
	sessions: Set<string>;
	provider?: string;
	requests: number;
	errors: number;
	cost: number;
	ctxN: number;
	ctxSum: number;
}

function newSlice(provider?: string): Slice {
	return { sessions: new Set(), provider, requests: 0, errors: 0, cost: 0, ctxN: 0, ctxSum: 0 };
}

function addToSlice(map: Map<string, Slice>, key: string, row: MessageGroupRow, provider?: string): void {
	let slice = map.get(key);
	if (!slice) {
		slice = newSlice(provider);
		map.set(key, slice);
	}
	slice.sessions.add(row.session_file);
	slice.requests += row.requests;
	slice.errors += row.errors;
	slice.cost += row.cost;
	slice.ctxN += row.ctx_n;
	slice.ctxSum += row.ctx_sum;
}

function sliceRows(map: Map<string, Slice>): WorkflowGroupRow[] {
	const rows = [...map].map(([key, s]) => {
		const row: WorkflowGroupRow = {
			key,
			sessions: s.sessions.size,
			requests: s.requests,
			errors: s.errors,
			cost: s.cost,
			meanContextTokens: s.ctxN > 0 ? s.ctxSum / s.ctxN : null,
		};
		if (s.provider !== undefined) row.provider = s.provider;
		return row;
	});
	return rows.sort((a, b) => b.cost - a.cost || b.requests - a.requests || a.key.localeCompare(b.key));
}

interface SkillReadRow {
	session_file: string;
	target_path: string;
	result_chars: number | null;
}

function buildSkillStats(db: Database, since: number, until: number): WorkflowSkills {
	const rows = db
		.query(
			`SELECT session_file, target_path, result_chars
			FROM tool_calls
			WHERE tool_name = 'read' AND target_path IS NOT NULL
				AND timestamp >= ?1 AND timestamp <= ?2`,
		)
		.all(since, until) as SkillReadRow[];
	const grouped = new Map<
		string,
		{ sessions: Set<string>; reads: number; repeatReads: number; resultChars: number; seen: Map<string, number> }
	>();
	for (const row of rows) {
		const skill = skillNameFromTargetPath(row.target_path);
		if (!skill) continue;
		let entry = grouped.get(skill);
		if (!entry) {
			entry = { sessions: new Set(), reads: 0, repeatReads: 0, resultChars: 0, seen: new Map() };
			grouped.set(skill, entry);
		}
		entry.sessions.add(row.session_file);
		entry.reads++;
		const sessionReads = entry.seen.get(row.session_file) ?? 0;
		if (sessionReads > 0) entry.repeatReads++;
		entry.seen.set(row.session_file, sessionReads + 1);
		entry.resultChars += row.result_chars ?? 0;
	}
	const bySkill: WorkflowSkillRow[] = [...grouped]
		.map(([skill, value]) => ({
			skill,
			reads: value.reads,
			sessions: value.sessions.size,
			repeatReads: value.repeatReads,
			resultChars: value.resultChars,
			estimatedTokens: value.resultChars / 4,
		}))
		.sort((a, b) => b.resultChars - a.resultChars || b.reads - a.reads || a.skill.localeCompare(b.skill));
	const distinctSessions = new Set<string>();
	for (const value of grouped.values()) for (const session of value.sessions) distinctSessions.add(session);
	const totals = bySkill.reduce(
		(sum, row) => ({
			reads: sum.reads + row.reads,
			sessions: distinctSessions.size,
			repeatReads: sum.repeatReads + row.repeatReads,
			resultChars: sum.resultChars + row.resultChars,
			estimatedTokens: sum.estimatedTokens + row.estimatedTokens,
		}),
		{ reads: 0, sessions: 0, repeatReads: 0, resultChars: 0, estimatedTokens: 0 },
	);
	return { ...totals, bySkill, catalog: { skills: [], descriptionChars: 0, snapshot: null, trend: [] } };
}

/**
 * Key of the top-level session a transcript belongs to. Layout (see
 * `classifyAgentType`): `<sessions>/<project>/<file>.jsonl` is a main session;
 * subagent and advisor transcripts nest in `<sessions>/<project>/<file>/…`.
 * Transcripts outside the sessions directory are their own root.
 */
export function rootSessionId(sessionFile: string, sessionsDir: string): string {
	const rel = path.relative(sessionsDir, sessionFile);
	const segments = rel.split(path.sep);
	if (rel === "" || segments[0] === ".." || path.isAbsolute(rel) || segments.length < 2) return sessionFile;
	return `${segments[0]}/${segments[1].replace(/\.jsonl$/, "")}`;
}

/**
 * Build the Workflow figures for `[since, until]` (both inclusive, Unix ms). Pure
 * over the database handle, so tests run it on a temp DB. `byTool` lists the
 * top tools by calls, or exactly `toolNames` (with their counts in this window,
 * zero when unused) so a comparison window can be read against another
 * window's top list.
 */
export function buildWorkflowStats(
	db: Database,
	since: number,
	until: number,
	sessionsDir: string,
	toolNames?: readonly string[],
): WorkflowPeriodStats {
	const groups = db
		.query(
			`SELECT session_file, agent_type, model, provider, MIN(folder) AS folder,
				COUNT(*) AS requests,
				SUM(CASE WHEN stop_reason = 'error' THEN 1 ELSE 0 END) AS errors,
				TOTAL(cost_total) AS cost,
				TOTAL(cost_input) AS cost_input,
				TOTAL(cost_output) AS cost_output,
				TOTAL(cost_cache_read) AS cost_cache_read,
				TOTAL(cost_cache_write) AS cost_cache_write,
				SUM(${unpricedRequestSql()}) AS unpriced,
				SUM(CASE WHEN ${IS_TURN} THEN 1 ELSE 0 END) AS turns,
				TOTAL(CASE WHEN ${IS_TURN} THEN 0 ELSE cost_total END) AS side_cost,
				SUM(CASE WHEN ${IS_TURN} AND ${CONTEXT_TOKENS} > 0 THEN 1 ELSE 0 END) AS ctx_n,
				TOTAL(CASE WHEN ${IS_TURN} AND ${CONTEXT_TOKENS} > 0 THEN ${CONTEXT_TOKENS} ELSE 0 END) AS ctx_sum,
				MAX(CASE WHEN ${IS_TURN} THEN ${CONTEXT_TOKENS} END) AS ctx_max,
				SUM(CASE WHEN ${IS_TURN} AND duration IS NOT NULL THEN 1 ELSE 0 END) AS duration_n,
				TOTAL(CASE WHEN ${IS_TURN} THEN duration END) AS duration_sum,
				MAX(CASE WHEN ${IS_TURN} THEN duration END) AS duration_max,
				SUM(CASE WHEN ${IS_TURN} AND ttft IS NOT NULL THEN 1 ELSE 0 END) AS ttft_n,
				TOTAL(CASE WHEN ${IS_TURN} THEN ttft END) AS ttft_sum,
				MIN(timestamp) AS first_ts,
				MAX(timestamp) AS last_ts
			FROM messages
			WHERE timestamp >= ?1 AND timestamp <= ?2
			GROUP BY session_file, agent_type, model, provider`,
		)
		.all(since, until) as MessageGroupRow[];

	const byAgent = new Map<string, Slice>();
	const byModel = new Map<string, Slice>();
	const byProvider = new Map<string, Slice>();
	const roots = new Map<string, WorkflowSessionRow & { subagentFiles: Set<string>; advisorFiles: Set<string> }>();
	const transcripts = new Set<string>();

	let cost = 0;
	let requests = 0;
	let errors = 0;
	let turns = 0;
	let sideCost = 0;
	let unpriced = 0;
	let costInput = 0;
	let costOutput = 0;
	let costCacheRead = 0;
	let costCacheWrite = 0;
	let ctxN = 0;
	let ctxSum = 0;
	let ctxMax: number | null = null;
	let durationN = 0;
	let durationSum = 0;
	let durationMax: number | null = null;
	let ttftN = 0;
	let ttftSum = 0;

	for (const row of groups) {
		transcripts.add(row.session_file);
		cost += row.cost;
		requests += row.requests;
		errors += row.errors;
		turns += row.turns;
		sideCost += row.side_cost;
		unpriced += row.unpriced;
		costInput += row.cost_input;
		costOutput += row.cost_output;
		costCacheRead += row.cost_cache_read;
		costCacheWrite += row.cost_cache_write;
		ctxN += row.ctx_n;
		ctxSum += row.ctx_sum;
		if (row.ctx_max !== null && (ctxMax === null || row.ctx_max > ctxMax)) ctxMax = row.ctx_max;
		durationN += row.duration_n;
		durationSum += row.duration_sum;
		if (row.duration_max !== null && (durationMax === null || row.duration_max > durationMax)) {
			durationMax = row.duration_max;
		}
		ttftN += row.ttft_n;
		ttftSum += row.ttft_sum;

		addToSlice(byAgent, row.agent_type, row);
		addToSlice(byModel, `${row.provider}\0${row.model}`, row, row.provider);
		addToSlice(byProvider, row.provider, row);

		const rootId = rootSessionId(row.session_file, sessionsDir);
		let root = roots.get(rootId);
		if (!root) {
			root = {
				id: rootId,
				folder: row.folder,
				firstTimestamp: row.first_ts,
				lastTimestamp: row.last_ts,
				requests: 0,
				errors: 0,
				cost: 0,
				mainCost: 0,
				subagentCost: 0,
				advisorCost: 0,
				subagentSessions: 0,
				advisorSessions: 0,
				subagentFiles: new Set(),
				advisorFiles: new Set(),
			};
			roots.set(rootId, root);
		}
		root.firstTimestamp = Math.min(root.firstTimestamp, row.first_ts);
		root.lastTimestamp = Math.max(root.lastTimestamp, row.last_ts);
		root.requests += row.requests;
		root.errors += row.errors;
		root.cost += row.cost;
		if (row.agent_type === "subagent") {
			root.subagentCost += row.cost;
			root.subagentFiles.add(row.session_file);
		} else if (row.agent_type === "advisor") {
			root.advisorCost += row.cost;
			root.advisorFiles.add(row.session_file);
		} else {
			root.mainCost += row.cost;
		}
	}

	// A model id can exist under several providers: keep them apart, show the bare id.
	const modelRows = sliceRows(byModel).map(row => ({ ...row, key: row.key.slice(row.key.indexOf("\0") + 1) }));

	const topSessions: WorkflowSessionRow[] = [...roots.values()]
		.sort((a, b) => b.cost - a.cost || b.lastTimestamp - a.lastTimestamp)
		.slice(0, TOP_SESSIONS)
		.map(({ subagentFiles, advisorFiles, ...root }) => ({
			...root,
			subagentSessions: subagentFiles.size,
			advisorSessions: advisorFiles.size,
		}));

	const toolRows = db
		.query(
			`SELECT tool_name AS tool, COUNT(*) AS calls, SUM(CASE WHEN is_error = 1 THEN 1 ELSE 0 END) AS errors
			FROM tool_calls WHERE timestamp >= ?1 AND timestamp <= ?2
			GROUP BY tool_name ORDER BY calls DESC, tool ASC`,
		)
		.all(since, until) as WorkflowToolRow[];
	const toolCalls = toolRows.reduce((sum, row) => sum + row.calls, 0);
	const toolErrors = toolRows.reduce((sum, row) => sum + row.errors, 0);
	const counts = new Map(toolRows.map(row => [row.tool, row]));
	const waitCalls = toolRows.find(row => row.tool === "wait")?.calls ?? 0;

	const compaction = db
		.query(
			`SELECT COUNT(*) AS count, TOTAL(tokens_before) AS sum_before, MAX(tokens_before) AS max_before,
				TOTAL(tokens_after) AS sum_after
			FROM snapcompact_compactions WHERE timestamp >= ?1 AND timestamp <= ?2`,
		)
		.get(since, until) as { count: number; sum_before: number; max_before: number | null; sum_after: number };
	const compactions: WorkflowCompactionStats | null =
		compaction.count > 0
			? {
					count: compaction.count,
					meanTokensBefore: compaction.sum_before / compaction.count,
					maxTokensBefore: compaction.max_before ?? 0,
					meanTokensAfter: compaction.sum_after / compaction.count,
					meanReduction: compaction.sum_before > 0 ? 1 - compaction.sum_after / compaction.sum_before : null,
				}
			: null;

	return {
		since,
		until,
		totals: {
			cost,
			costSplit: {
				input: costInput,
				output: costOutput,
				cacheRead: costCacheRead,
				cacheWrite: costCacheWrite,
				total: cost,
			},
			requests,
			errors,
			turns,
			sideChannelRequests: requests - turns,
			sideChannelCost: sideCost,
			unpricedRequests: unpriced,
			rootSessions: roots.size,
			transcripts: transcripts.size,
			costPerRootSession: roots.size > 0 ? cost / roots.size : null,
		},
		context: { measuredTurns: ctxN, meanTokens: ctxN > 0 ? ctxSum / ctxN : null, maxTokens: ctxMax },
		latency: {
			meanDurationMs: durationN > 0 ? durationSum / durationN : null,
			maxDurationMs: durationMax,
			meanTtftMs: ttftN > 0 ? ttftSum / ttftN : null,
		},
		byAgentType: sliceRows(byAgent),
		byModel: modelRows,
		byProvider: sliceRows(byProvider),
		topSessions,
		tools: {
			calls: toolCalls,
			errors: toolErrors,
			waitCalls,
			byTool: toolNames
				? toolNames.map(name => counts.get(name) ?? { tool: name, calls: 0, errors: 0 })
				: toolRows.slice(0, TOP_TOOLS),
		},
		skills: buildSkillStats(db, since, until),
		compactions,
	};
}

/**
 * Workflow payload for `range` and `compare`: the current window plus, when
 * asked, a same-length comparison window. Pure over `db`; throws
 * {@link WorkflowRequestError} for a combination the range cannot satisfy.
 */
export function buildWorkflowDashboard(
	db: Database,
	range: TimeRange,
	compare: WorkflowCompareRequest,
	now: number,
	sessionsDir: string,
): WorkflowDashboardStats {
	const periods = resolveWorkflowPeriods(range, compare, now);
	const stats = buildWorkflowStats(db, periods.since, periods.until, sessionsDir);
	const comparison = periods.comparison
		? {
				mode: periods.comparison.mode,
				since: periods.comparison.since,
				until: periods.comparison.until,
				// Current top tools, counted over the comparison window's full tool list.
				stats: buildWorkflowStats(
					db,
					periods.comparison.since,
					periods.comparison.until,
					sessionsDir,
					stats.tools.byTool.map(row => row.tool),
				),
			}
		: null;
	return { ...stats, range, comparison };
}

/**
 * The 90-day scan reads hundreds of thousands of rows synchronously on the
 * server's thread, and open pages refetch on every ingest bump. Serving a
 * payload for a few seconds keeps a busy ingest from re-running it back to back.
 */
const CACHE_TTL_MS = 15_000;
const cache = new Map<string, { db: Database; at: number; stats: WorkflowDashboardStats }>();

/** Workflow payload for `range` and `compare`, computed from the live stats DB. */
export async function getWorkflowStats(
	range: TimeRange,
	compare: WorkflowCompareRequest,
): Promise<WorkflowDashboardStats> {
	await initDb();
	const db = currentDb();
	if (!db) throw new Error("stats database is not open");
	const now = Date.now();
	const key = `${range}|${compare}`;
	const cached = cache.get(key);
	if (cached && cached.db === db && now - cached.at < CACHE_TTL_MS) return cached.stats;
	const stats = buildWorkflowDashboard(db, range, compare, now, getSessionsDir());
	const catalog = await readSkillCatalog(db);
	stats.skills.catalog = catalog;
	if (stats.comparison) stats.comparison.stats.skills.catalog = catalog;
	for (const [entryKey, entry] of cache) {
		if (entry.db !== db || now - entry.at >= CACHE_TTL_MS) cache.delete(entryKey);
	}
	cache.set(key, { db, at: now, stats });
	return stats;
}
