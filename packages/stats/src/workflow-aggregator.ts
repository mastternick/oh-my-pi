/**
 * Workflow-efficiency view: spend, context and tool activity of the omp agents
 * (main, task subagents, advisors) over a 7/30/90-day window.
 *
 * Read-only and DB-derived. Subagent and advisor transcripts are ingested as
 * their own `session_file` rows, so ONE grouped scan over `messages` already
 * covers every agent; each figure below is folded from that single result, which
 * makes the lists add up to the totals by construction and never re-reads a
 * transcript.
 */

import type { Database } from "bun:sqlite";
import * as path from "node:path";
import { getSessionsDir } from "@oh-my-pi/pi-utils";
import { currentDb, initDb, unpricedRequestSql } from "./db";
import type {
	AgentType,
	WorkflowCompactionStats,
	WorkflowDashboardStats,
	WorkflowGroupRow,
	WorkflowSessionRow,
	WorkflowToolRow,
	WorkflowWindow,
} from "./shared-types";

const DAY_MS = 24 * 60 * 60 * 1000;

export const WORKFLOW_WINDOW_DAYS: Record<WorkflowWindow, number> = { "7d": 7, "30d": 30, "90d": 90 };

export const DEFAULT_WORKFLOW_WINDOW: WorkflowWindow = "7d";

const TOP_SESSIONS = 15;
const TOP_TOOLS = 12;

/** Parse a `?window=` value; `null` when it is not one of the offered windows. */
export function parseWorkflowWindow(value: string | null | undefined): WorkflowWindow | null {
	if (value === null || value === undefined || value === "") return DEFAULT_WORKFLOW_WINDOW;
	return Object.hasOwn(WORKFLOW_WINDOW_DAYS, value) ? (value as WorkflowWindow) : null;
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
 * Build the Workflow payload from `db` for `[until - window, until]`. Pure over
 * the database handle, so tests run it on a temp DB.
 */
export function buildWorkflowStats(
	db: Database,
	window: WorkflowWindow,
	until: number,
	sessionsDir: string,
): WorkflowDashboardStats {
	const since = until - WORKFLOW_WINDOW_DAYS[window] * DAY_MS;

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
		window,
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
		tools: { calls: toolCalls, errors: toolErrors, waitCalls, byTool: toolRows.slice(0, TOP_TOOLS) },
		compactions,
	};
}

/**
 * The 90-day scan reads hundreds of thousands of rows synchronously on the
 * server's thread, and open pages refetch on every ingest bump. Serving a
 * payload for a few seconds keeps a busy ingest from re-running it back to back.
 */
const CACHE_TTL_MS = 15_000;
const cache = new Map<WorkflowWindow, { db: Database; at: number; stats: WorkflowDashboardStats }>();

/** Workflow payload for `window`, computed from the live stats DB. */
export async function getWorkflowStats(
	window: WorkflowWindow = DEFAULT_WORKFLOW_WINDOW,
): Promise<WorkflowDashboardStats> {
	await initDb();
	const db = currentDb();
	if (!db) throw new Error("stats database is not open");
	const now = Date.now();
	const cached = cache.get(window);
	if (cached && cached.db === db && now - cached.at < CACHE_TTL_MS) return cached.stats;
	const stats = buildWorkflowStats(db, window, now, getSessionsDir());
	cache.set(window, { db, at: now, stats });
	return stats;
}
