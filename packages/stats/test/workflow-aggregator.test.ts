import { describe, expect, it } from "bun:test";
import {
	currentDb,
	initDb,
	insertMessageStats,
	insertSnapcompactCompactions,
	insertToolCalls,
} from "@oh-my-pi/omp-stats/db";
import type { AgentType, MessageStats, ToolCallStats } from "@oh-my-pi/omp-stats/types";
import {
	buildWorkflowDashboard,
	buildWorkflowStats,
	getWorkflowStats,
	parseWorkflowCompare,
	resolveWorkflowPeriods,
	rootSessionId,
	WorkflowRequestError,
} from "@oh-my-pi/omp-stats/workflow-aggregator";
import { parseTimeRange } from "@oh-my-pi/omp-stats/aggregator";
import { getAgentDir, getSessionsDir } from "@oh-my-pi/pi-utils";
import * as path from "node:path";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("@pi-stats-workflow-");

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 3, 12, 0, 0);

interface Row {
	file: string;
	entry: string;
	agent: AgentType;
	ageDays: number;
	model?: string;
	provider?: string;
	/** input, output, cacheRead, cacheWrite tokens. */
	tokens?: [number, number, number, number];
	/** input, output, cacheRead, cacheWrite cost. */
	cost?: [number, number, number, number];
	stop?: "stop" | "error";
	purpose?: string | null;
	duration?: number | null;
	ttft?: number | null;
}

function message(row: Row): MessageStats {
	const [input, output, cacheRead, cacheWrite] = row.tokens ?? [0, 0, 0, 0];
	const [ci, co, ccr, ccw] = row.cost ?? [0, 0, 0, 0];
	return {
		sessionFile: row.file,
		entryId: row.entry,
		folder: "/tmp/project",
		model: row.model ?? "model-a",
		provider: row.provider ?? "prov-a",
		api: "anthropic-messages",
		timestamp: NOW - row.ageDays * DAY_MS,
		duration: row.duration === undefined ? 1000 : row.duration,
		ttft: row.ttft === undefined ? 100 : row.ttft,
		stopReason: row.stop ?? "stop",
		errorMessage: row.stop === "error" ? "boom" : null,
		usage: {
			input,
			output,
			cacheRead,
			cacheWrite,
			totalTokens: input + output + cacheRead + cacheWrite,
			cost: { input: ci, output: co, cacheRead: ccr, cacheWrite: ccw, total: ci + co + ccr + ccw },
		},
		agentType: row.agent,
		purpose: row.purpose ?? null,
	};
}

function tool(
	file: string,
	entry: string,
	id: string,
	name: string,
	ageDays: number,
	isError = false,
	targetPath?: string,
): ToolCallStats {
	return {
		sessionFile: file,
		entryId: entry,
		toolCallId: id,
		folder: "/tmp/project",
		toolName: name,
		model: "model-a",
		provider: "prov-a",
		timestamp: NOW - ageDays * DAY_MS,
		agentType: "main",
		callsInTurn: 1,
		targetPath,
		argsChars: 10,
		resultChars: 20,
		isError,
	};
}

/**
 * Session A (inside every window): main + two subagent + one advisor transcript.
 * Session B: main, 10 days old (outside 7d). Session C: main, 100 days old (outside all).
 *
 * Costs are chosen so each class has a distinct, exactly-representable total.
 */
function seed(): { a: string; sub1: string; sub2: string; adv: string; b: string; c: string } {
	const sessions = getSessionsDir();
	const a = path.join(sessions, "--proj--", "2026-12-01T00-00-00-000Z_aaaa.jsonl");
	const dirA = a.replace(/\.jsonl$/, "");
	const sub1 = path.join(dirA, "0-Explore.jsonl");
	const sub2 = path.join(dirA, "1-Plan.jsonl");
	const adv = path.join(dirA, "__advisor.jsonl");
	const b = path.join(sessions, "--proj--", "2026-11-23T00-00-00-000Z_bbbb.jsonl");
	const c = path.join(sessions, "--proj--", "2026-08-01T00-00-00-000Z_cccc.jsonl");

	insertMessageStats([
		// Session A main: two turns + one failed turn + one title side-channel call.
		message({
			file: a,
			entry: "a1",
			agent: "main",
			ageDays: 1,
			tokens: [100, 50, 1000, 200],
			cost: [1, 2, 0.5, 0.25],
		}),
		message({
			file: a,
			entry: "a2",
			agent: "main",
			ageDays: 0.5,
			tokens: [200, 100, 3000, 0],
			cost: [2, 1, 1, 0],
			duration: 3000,
			ttft: 300,
		}),
		message({ file: a, entry: "a3", agent: "main", ageDays: 0.4, stop: "error", duration: null, ttft: null }),
		message({
			file: a,
			entry: "a4",
			agent: "main",
			ageDays: 0.3,
			purpose: "title",
			model: "model-b",
			provider: "prov-b",
			tokens: [50, 10, 0, 0],
			cost: [0.125, 0.125, 0, 0],
		}),
		// Subagents and advisor of A: separate ingested transcripts.
		message({
			file: sub1,
			entry: "s1",
			agent: "subagent",
			ageDays: 0.9,
			tokens: [10, 10, 500, 0],
			cost: [0.5, 0.25, 0.25, 0],
		}),
		message({
			file: sub2,
			entry: "s2",
			agent: "subagent",
			ageDays: 0.8,
			tokens: [10, 10, 700, 0],
			cost: [0.5, 0.25, 0.25, 0],
		}),
		message({
			file: adv,
			entry: "v1",
			agent: "advisor",
			ageDays: 0.7,
			model: "model-b",
			provider: "prov-b",
			tokens: [5, 5, 100, 0],
			cost: [0.5, 0.5, 0.25, 0],
		}),
		// Session B: 10 days old.
		message({
			file: b,
			entry: "b1",
			agent: "main",
			ageDays: 10,
			tokens: [1, 1, 1, 1],
			cost: [0.25, 0.25, 0.25, 0.25],
		}),
		// Session C: 100 days old, outside every window.
		message({ file: c, entry: "c1", agent: "main", ageDays: 100, tokens: [1, 1, 1, 1], cost: [8, 8, 8, 8] }),
	]);

	insertToolCalls([
		tool(a, "a1", "t1", "bash", 1),
		tool(a, "a1", "t2", "wait", 1),
		tool(a, "a2", "t3", "wait", 0.5, true),
		tool(a, "a2", "t4", "task", 0.5),
		tool(b, "b1", "t5", "bash", 10),
		tool(c, "c1", "t6", "bash", 100),
	]);
	insertSnapcompactCompactions([
		{
			sessionFile: a,
			entryId: "k1",
			folder: "/tmp/project",
			timestamp: NOW - DAY_MS,
			tokensBefore: 1000,
			tokensAfter: 200,
		},
		{
			sessionFile: a,
			entryId: "k2",
			folder: "/tmp/project",
			timestamp: NOW - 2 * DAY_MS,
			tokensBefore: 3000,
			tokensAfter: 600,
		},
		{
			sessionFile: c,
			entryId: "k3",
			folder: "/tmp/project",
			timestamp: NOW - 100 * DAY_MS,
			tokensBefore: 9000,
			tokensAfter: 1,
		},
	]);
	return { a, sub1, sub2, adv, b, c };
}

async function build(window: "7d" | "30d" | "90d") {
	await initDb();
	const db = currentDb();
	if (!db) throw new Error("db not open");
	const days = { "7d": 7, "30d": 30, "90d": 90 }[window];
	return buildWorkflowStats(db, NOW - days * DAY_MS, NOW, getSessionsDir());
}

describe("workflow aggregation", () => {
	it("totals the 7-day window once, with every agent type, and splits cost by token class", async () => {
		await initDb();
		seed();
		const stats = await build("7d");

		// A: main 3.75 + 4 + 0 + 0.25 (title) = 8; subagents 1.0 + 1.0; advisor 1.25.
		expect(stats.totals.cost).toBeCloseTo(8 + 2 + 1.25, 10);
		expect(stats.totals.requests).toBe(7);
		expect(stats.totals.errors).toBe(1);
		expect(stats.totals.turns).toBe(6);
		expect(stats.totals.sideChannelRequests).toBe(1);
		expect(stats.totals.sideChannelCost).toBeCloseTo(0.25, 10);
		expect(stats.totals.costSplit).toEqual({
			input: 1 + 2 + 0.125 + 0.5 + 0.5 + 0.5,
			output: 2 + 1 + 0.125 + 0.25 + 0.25 + 0.5,
			cacheRead: 0.5 + 1 + 0.25 + 0.25 + 0.25,
			cacheWrite: 0.25,
			total: 11.25,
		});
		expect(stats.totals.rootSessions).toBe(1);
		expect(stats.totals.transcripts).toBe(4);
		expect(stats.totals.costPerRootSession).toBeCloseTo(11.25, 10);
	});

	it("does not double count: every breakdown sums to the total", async () => {
		await initDb();
		seed();
		for (const window of ["7d", "30d", "90d"] as const) {
			const stats = await build(window);
			const sum = (rows: { cost: number }[]) => rows.reduce((total, row) => total + row.cost, 0);
			expect(sum(stats.byAgentType)).toBeCloseTo(stats.totals.cost, 10);
			expect(sum(stats.byModel)).toBeCloseTo(stats.totals.cost, 10);
			expect(sum(stats.byProvider)).toBeCloseTo(stats.totals.cost, 10);
			expect(sum(stats.topSessions)).toBeCloseTo(stats.totals.cost, 10);
			expect(stats.byAgentType.reduce((total, row) => total + row.requests, 0)).toBe(stats.totals.requests);
			const split = stats.totals.costSplit;
			expect(split.input + split.output + split.cacheRead + split.cacheWrite).toBeCloseTo(split.total, 10);
		}
	});

	it("groups by agent type, model and provider", async () => {
		await initDb();
		seed();
		const stats = await build("7d");

		expect(stats.byAgentType.map(row => [row.key, row.sessions, row.requests, row.cost])).toEqual([
			["main", 1, 4, 8],
			["subagent", 2, 2, 2],
			["advisor", 1, 1, 1.25],
		]);
		expect(stats.byModel.map(row => [row.key, row.provider, row.requests, row.cost])).toEqual([
			["model-a", "prov-a", 5, 9.75],
			["model-b", "prov-b", 2, 1.5],
		]);
		expect(stats.byProvider.map(row => [row.key, row.requests, row.cost])).toEqual([
			["prov-a", 5, 9.75],
			["prov-b", 2, 1.5],
		]);
	});

	it("rolls subagent and advisor transcripts up into their root session", async () => {
		await initDb();
		const files = seed();
		const stats = await build("30d");

		expect(stats.topSessions).toHaveLength(2);
		const [top, other] = stats.topSessions;
		expect(top).toMatchObject({
			id: "--proj--/2026-12-01T00-00-00-000Z_aaaa",
			requests: 7,
			errors: 1,
			subagentSessions: 2,
			advisorSessions: 1,
		});
		expect(top.cost).toBeCloseTo(11.25, 10);
		expect(top.mainCost).toBeCloseTo(8, 10);
		expect(top.subagentCost).toBeCloseTo(2, 10);
		expect(top.advisorCost).toBeCloseTo(1.25, 10);
		expect(other).toMatchObject({ id: "--proj--/2026-11-23T00-00-00-000Z_bbbb", requests: 1, subagentSessions: 0 });
		expect(other.cost).toBeCloseTo(1, 10);
		expect(rootSessionId(files.adv, getSessionsDir())).toBe(top.id);
		expect(rootSessionId("/elsewhere/x.jsonl", getSessionsDir())).toBe("/elsewhere/x.jsonl");
	});

	it("respects the window edges", async () => {
		await initDb();
		seed();
		expect((await build("7d")).totals.requests).toBe(7);
		const thirty = await build("30d");
		expect(thirty.totals.requests).toBe(8);
		expect(thirty.totals.cost).toBeCloseTo(12.25, 10);
		const ninety = await build("90d");
		expect(ninety.totals.requests).toBe(8);
		expect(ninety.totals.rootSessions).toBe(2);
		expect(ninety.since).toBe(NOW - 90 * DAY_MS);
		expect(ninety.until).toBe(NOW);
	});

	it("measures context and latency over conversation turns only", async () => {
		await initDb();
		seed();
		const stats = await build("7d");

		// Turns with tokens: a1 1300, a2 3200, s1 510, s2 710, v1 105 (a3 has none; the title call is a side channel).
		expect(stats.context.measuredTurns).toBe(5);
		expect(stats.context.meanTokens).toBeCloseTo((1300 + 3200 + 510 + 710 + 105) / 5, 10);
		expect(stats.context.maxTokens).toBe(3200);
		// Turns recording a duration: a1 1000, a2 3000, s1 1000, s2 1000, v1 1000; ttft: 100, 300, 100, 100, 100.
		expect(stats.latency.meanDurationMs).toBeCloseTo(7000 / 5, 10);
		expect(stats.latency.maxDurationMs).toBe(3000);
		expect(stats.latency.meanTtftMs).toBeCloseTo(700 / 5, 10);
		expect(stats.byAgentType.find(row => row.key === "main")?.meanContextTokens).toBeCloseTo((1300 + 3200) / 2, 10);
	});

	it("counts tool calls, wait calls and compactions inside the window", async () => {
		await initDb();
		seed();
		const week = await build("7d");
		expect(week.tools).toEqual({
			calls: 4,
			errors: 1,
			waitCalls: 2,
			byTool: [
				{ tool: "wait", calls: 2, errors: 1 },
				{ tool: "bash", calls: 1, errors: 0 },
				{ tool: "task", calls: 1, errors: 0 },
			],
		});
		expect(week.compactions).toEqual({
			count: 2,
			meanTokensBefore: 2000,
			maxTokensBefore: 3000,
			meanTokensAfter: 400,
			meanReduction: 0.8,
		});
		expect((await build("30d")).tools.calls).toBe(5);
		expect((await build("90d")).compactions?.count).toBe(2);
	});

	it("is empty, not an error, when nothing was recorded", async () => {
		await initDb();
		const stats = await build("7d");
		expect(stats.totals.requests).toBe(0);
		expect(stats.totals.cost).toBe(0);
		expect(stats.totals.costPerRootSession).toBeNull();
		expect(stats.context.meanTokens).toBeNull();
		expect(stats.latency.meanDurationMs).toBeNull();
		expect(stats.byAgentType).toEqual([]);
		expect(stats.topSessions).toEqual([]);
		expect(stats.tools).toEqual({ calls: 0, errors: 0, waitCalls: 0, byTool: [] });
		expect(stats.compactions).toBeNull();
	});

	it("serves the live DB through getWorkflowStats and validates the window", async () => {
		await initDb();
		insertMessageStats([
			{
				...message({
					file: path.join(getSessionsDir(), "--p--", "s.jsonl"),
					entry: "n1",
					agent: "main",
					ageDays: 0,
					cost: [1, 0, 0, 0],
				}),
				timestamp: Date.now(),
			},
		]);
		const stats = await getWorkflowStats("7d", "off");
		expect(stats.range).toBe("7d");
		expect(stats.comparison).toBeNull();
		expect(stats.totals.cost).toBe(1);
		await expect(getWorkflowStats("all", "previous")).rejects.toBeInstanceOf(WorkflowRequestError);
	});

	it("rejects invalid range and compare values at the parser", () => {
		expect(parseTimeRange(null)).toBe("24h");
		expect(parseTimeRange("90d")).toBe("90d");
		expect(parseTimeRange("1y")).toBeNull();
		expect(parseTimeRange("toString")).toBeNull();
		expect(parseWorkflowCompare(null)).toBe("off");
		expect(parseWorkflowCompare("previous")).toBe("previous");
		expect(parseWorkflowCompare("2026-11-20")).toBe("2026-11-20");
		expect(parseWorkflowCompare("2026-02-30")).toBeNull();
		expect(parseWorkflowCompare("yesterday")).toBeNull();
		expect(parseWorkflowCompare("toString")).toBeNull();
	});

	it("starts the all range at 0 and refuses a comparison for it", () => {
		expect(resolveWorkflowPeriods("all", "off", NOW)).toEqual({ since: 0, until: NOW, comparison: null });
		expect(() => resolveWorkflowPeriods("all", "previous", NOW)).toThrow(WorkflowRequestError);
		expect(() => resolveWorkflowPeriods("all", "2026-11-01", NOW)).toThrow(WorkflowRequestError);
	});

	it("puts the previous window right before the current one, same length", () => {
		const w = resolveWorkflowPeriods("7d", "previous", NOW);
		expect(w.since).toBe(NOW - 7 * DAY_MS);
		expect(w.comparison).toEqual({ mode: "previous", since: NOW - 14 * DAY_MS, until: NOW - 7 * DAY_MS - 1 });
	});

	it("starts a date window at local midnight and requires it to end before the current window", () => {
		const w = resolveWorkflowPeriods("7d", "2026-11-01", NOW);
		const start = new Date(2026, 10, 1).getTime();
		expect(w.comparison).toEqual({ mode: "date", since: start, until: start + 7 * DAY_MS - 1 });
		expect(() => resolveWorkflowPeriods("7d", "2026-11-30", NOW)).toThrow(WorkflowRequestError);
	});

	it("matches comparison rows by model and provider, without a nested comparison", async () => {
		await initDb();
		const db = currentDb();
		if (!db) throw new Error("db not open");
		const file = path.join(getSessionsDir(), "--p--", "cmp.jsonl");
		const row = (entry: string, ageDays: number, provider: string, cost: number) =>
			message({ file, entry, agent: "main", ageDays, model: "shared-model", provider, cost: [cost, 0, 0, 0] });
		insertMessageStats([row("c1", 1, "prov-a", 1), row("p1", 8, "prov-a", 2), row("p2", 8, "prov-b", 4)]);
		const stats = buildWorkflowDashboard(db, "7d", "previous", NOW, getSessionsDir());
		expect(stats.range).toBe("7d");
		expect(stats.totals.cost).toBeCloseTo(1, 10);
		expect(stats.comparison?.mode).toBe("previous");
		const prev = stats.comparison?.stats;
		expect(prev?.totals.cost).toBeCloseTo(6, 10);
		expect(prev?.byModel.map(m => `${m.provider}/${m.key}:${m.cost}`).sort()).toEqual([
			"prov-a/shared-model:2",
			"prov-b/shared-model:4",
		]);
		expect(stats.byModel.map(m => `${m.provider}/${m.key}`)).toEqual(["prov-a/shared-model"]);
		expect(prev && "comparison" in prev).toBe(false);
	});

	it("compares the current top tools against the comparison window's full counts, adding no comparison-only tools", async () => {
		await initDb();
		const db = currentDb();
		if (!db) throw new Error("db not open");
		const file = path.join(getSessionsDir(), "--p--", "tools.jsonl");
		// 12 current tools (t00 busiest) plus one rarely used; "zz" is used only in the comparison window,
		// and "t11" is outside the previous window's own top 12 by calls.
		const calls: ToolCallStats[] = [];
		let n = 0;
		for (let i = 0; i < 12; i++) {
			const name = `t${String(i).padStart(2, "0")}`;
			for (let k = 0; k < 20 - i; k++) calls.push(tool(file, `c${n}`, `c${n++}`, name, 1));
		}
		// Previous window: 12 other tools dominate, the current tools appear with 1 call each.
		for (let i = 0; i < 12; i++) {
			const name = `p${String(i).padStart(2, "0")}`;
			for (let k = 0; k < 50; k++) calls.push(tool(file, `c${n}`, `c${n++}`, name, 8));
		}
		for (let i = 0; i < 12; i++) calls.push(tool(file, `c${n}`, `c${n++}`, `t${String(i).padStart(2, "0")}`, 9));
		insertToolCalls(calls);
		const stats = buildWorkflowDashboard(db, "7d", "previous", NOW, getSessionsDir());
		const current = stats.tools.byTool.map(row => row.tool);
		expect(current).toEqual(Array.from({ length: 12 }, (_, i) => `t${String(i).padStart(2, "0")}`));
		const prev = stats.comparison?.stats.tools;
		expect(prev?.byTool.map(row => row.tool)).toEqual(current);
		expect(prev?.byTool.every(row => row.calls === 1)).toBe(true);
		expect(prev?.calls).toBe(12 * 50 + 12);
	});
	it("groups skill reads and counts repeats within each session", async () => {
		await initDb();
		const db = currentDb();
		if (!db) throw new Error("db not open");
		const fileA = path.join(getSessionsDir(), "--skill--", "a.jsonl");
		const fileB = path.join(getSessionsDir(), "--skill--", "b.jsonl");
		insertToolCalls([
			tool(fileA, "s1", "skill-1", "read", 1, false, "skill://omp-config-change-mechanics"),
			tool(fileA, "s2", "skill-2", "read", 1, false, "skill://omp-config-change-mechanics/references/config.md"),
			tool(fileA, "s3", "skill-3", "read", 1, false, "skill://other-skill"),
			tool(
				fileB,
				"s4",
				"skill-4",
				"read",
				1,
				false,
				path.join(getAgentDir(), "managed-skills", "omp-config-change-mechanics", "SKILL.md"),
			),
			tool(fileA, "s5", "skill-5", "read", 1, false, "skill://"),
			tool(fileA, "s6", "skill-6", "read", 1, false, "skill://other-skill:1-50"),
			tool(fileA, "s7", "skill-7", "read", 1, false, path.join(getAgentDir(), "skills", "README.md")),
			tool(fileA, "s8", "skill-8", "read", 1, false, "/home/user/DEV/other/skills/foreign/SKILL.md"),
		]);
		const stats = buildWorkflowStats(db, NOW - 7 * DAY_MS, NOW, getSessionsDir());
		expect(stats.skills.bySkill).toEqual([
			{
				skill: "omp-config-change-mechanics",
				reads: 3,
				sessions: 2,
				repeatReads: 1,
				resultChars: 60,
				estimatedTokens: 15,
			},
			{ skill: "other-skill", reads: 2, sessions: 1, repeatReads: 1, resultChars: 40, estimatedTokens: 10 },
		]);
		expect(stats.skills.sessions).toBe(2);
	});
});
