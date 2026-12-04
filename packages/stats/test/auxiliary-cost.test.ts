import { describe, expect, it } from "bun:test";
import { getAuxiliaryCostStats } from "@oh-my-pi/omp-stats/aggregator";
import { initDb, insertMessageStats } from "@oh-my-pi/omp-stats/db";
import { refreshRollups } from "@oh-my-pi/omp-stats/rollup";
import { advisorSlug } from "@oh-my-pi/omp-stats/side-channels";
import type { AgentType, MessageStats } from "@oh-my-pi/omp-stats/types";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("@pi-stats-auxiliary-cost-");

/** One stored model call; `tokens` is uncached input, `cost` its priced total. */
function call(
	entryId: string,
	agentType: AgentType,
	cost: number,
	tokens: number,
	over: { purpose?: string; sessionFile?: string; model?: string } = {},
): MessageStats {
	return {
		sessionFile: over.sessionFile ?? `/tmp/${agentType}.jsonl`,
		entryId,
		folder: "/tmp/project",
		model: over.model ?? "claude-sonnet-4.5",
		provider: "anthropic",
		api: "anthropic-messages",
		timestamp: Date.now(),
		duration: 1000,
		ttft: 100,
		stopReason: "stop",
		errorMessage: null,
		usage: {
			input: tokens,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: tokens,
			cost: { input: cost, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
		},
		agentType,
		purpose: over.purpose,
	};
}

describe("advisorSlug", () => {
	it("reads the slug from the transcript name", () => {
		expect(advisorSlug("/s/p/sess/__advisor.constructive-critic.jsonl")).toBe("constructive-critic");
		expect(advisorSlug("/s/p/sess/__advisor.a.b.jsonl")).toBe("a.b");
		expect(advisorSlug("/s/p/sess/__advisor.jsonl")).toBe("default");
		// An advisor of a subagent session sits one directory deeper; only the file name names the slug.
		expect(advisorSlug("/s/p/sess/0-Sub/__advisor.jsonl")).toBe("default");
		expect(advisorSlug("/s/p/sess/0-Sub/__advisor.session-coach.jsonl")).toBe("session-coach");
	});
});

describe("auxiliary cost by purpose", () => {
	it("lists side channels and advisors by slug, with shares over the total spend", async () => {
		await initDb();
		insertMessageStats([
			// Turns: not auxiliary, but part of the denominator (discarded turn included).
			call("turn-main", "main", 5, 500),
			call("turn-sub", "subagent", 1, 100),
			call("turn-discarded", "main", 1, 10, { purpose: "discarded-turn" }),
			// Side channels: one purpose on two models, a detail-suffixed purpose, and a call with no usage journaled.
			call("title-1", "main", 0.4, 40, { purpose: "title" }),
			call("title-2", "main", 0.2, 20, { purpose: "title", model: "gpt-5-mini" }),
			call("title-3", "subagent", 0.2, 20, { purpose: "title" }),
			call("warm", "main", 0.1, 10, { purpose: "cache-warm:extension-override" }),
			call("recap", "main", 0, 0, { purpose: "recap" }),
			// Advisors: purpose NULL, told apart by transcript name.
			call("adv-1", "advisor", 1.5, 150, { sessionFile: "/tmp/p/s/__advisor.constructive-critic.jsonl" }),
			call("adv-2", "advisor", 0.5, 50, { sessionFile: "/tmp/p/s/__advisor.constructive-critic.jsonl" }),
			call("adv-3", "advisor", 0.15, 15, { sessionFile: "/tmp/p/s/__advisor.jsonl" }),
		]);

		const check = async () => {
			const stats = await getAuxiliaryCostStats("all");
			expect(stats.rows.map(row => row.purpose)).toEqual([
				"advisor:constructive-critic",
				"title",
				"advisor:default",
				"cache-warm:extension-override",
				"recap",
			]);
			const byPurpose = Object.fromEntries(stats.rows.map(row => [row.purpose, row]));
			expect(byPurpose["advisor:constructive-critic"]).toMatchObject({
				category: "advisor",
				calls: 2,
				inputTokens: 200,
			});
			expect(byPurpose["cache-warm:extension-override"].category).toBe("cache");
			expect(byPurpose.title).toMatchObject({ category: "title", calls: 3, modelCount: 2 });
			expect(byPurpose.title.models).toEqual([
				{ model: "claude-sonnet-4.5", calls: 2 },
				{ model: "gpt-5-mini", calls: 1 },
			]);
			expect(byPurpose.title.cost).toBeCloseTo(0.8, 10);
			// Only the row with zero cost and zero tokens is flagged.
			expect(stats.rows.filter(row => row.usageMissing).map(row => row.purpose)).toEqual(["recap"]);
			// Turns (including the discarded one) are the denominator but get no row.
			expect(stats.turnCost).toBeCloseTo(7, 10);
			expect(stats.auxiliary.totalCost).toBeCloseTo(3.05, 10);
			expect(stats.totalCost).toBeCloseTo(10.05, 10);
			expect(stats.auxiliary.totalRequests).toBe(8);
			expect(byPurpose.title.share).toBeCloseTo(0.8 / 10.05, 10);
			expect(stats.rows.reduce((sum, row) => sum + row.share, 0)).toBeCloseTo(stats.auxiliary.share, 10);
			expect(stats.auxiliary.share + stats.turnCost / stats.totalCost).toBeCloseTo(1, 10);
		};

		// Fresh rows are read raw from their dirty hour, then from the rollup once it is refreshed.
		await check();
		await refreshRollups();
		await check();
	});

	it("respects the range window", async () => {
		await initDb();
		const old = call("old", "main", 3, 30, { purpose: "title" });
		old.timestamp = Date.now() - 3 * 24 * 60 * 60 * 1000;
		const oldAdvisor = call("old-adv", "advisor", 2, 20, { sessionFile: "/tmp/p/s/__advisor.jsonl" });
		oldAdvisor.timestamp = old.timestamp;
		insertMessageStats([old, oldAdvisor, call("new", "main", 1, 10, { purpose: "title" })]);
		const day = await getAuxiliaryCostStats("24h");
		expect(day.rows.map(row => [row.purpose, row.cost])).toEqual([["title", 1]]);
		const week = await getAuxiliaryCostStats("7d");
		expect(week.rows.map(row => [row.purpose, row.cost])).toEqual([
			["title", 4],
			["advisor:default", 2],
		]);
		expect(week.totalCost).toBeCloseTo(6, 10);
	});

	it("flags unpriced calls apart from rows whose usage was not captured", async () => {
		await initDb();
		// A call with tokens but a zero cost the ingest could not price (xai-oauth is subscription-billed).
		const unpriced = call("unpriced", "main", 0, 500, { purpose: "title" });
		unpriced.provider = "xai-oauth";
		const unpricedAdvisor = call("unpriced-adv", "advisor", 0, 70, {
			sessionFile: "/tmp/p/s/__advisor.economist.jsonl",
		});
		unpricedAdvisor.provider = "xai-oauth";
		insertMessageStats([
			unpriced,
			call("priced", "main", 0.5, 50, { purpose: "title" }),
			unpricedAdvisor,
			call("missing", "main", 0, 0, { purpose: "recap" }),
		]);

		const check = async () => {
			const byPurpose = Object.fromEntries((await getAuxiliaryCostStats("all")).rows.map(row => [row.purpose, row]));
			expect(byPurpose.title).toMatchObject({ calls: 2, unpricedCalls: 1, usageMissing: false });
			expect(byPurpose["advisor:economist"]).toMatchObject({ unpricedCalls: 1, usageMissing: false });
			// No tokens and no cost is a different state: usage was never captured, nothing to price.
			expect(byPurpose.recap).toMatchObject({ unpricedCalls: 0, usageMissing: true });
			// The footer total carries the rows' unpriced calls.
			expect((await getAuxiliaryCostStats("all")).auxiliary.unpricedCalls).toBe(2);
		};
		await check();
		await refreshRollups();
		await check();
	});

	it("counts an advisor-typed row with a purpose as a side channel, and its discarded turns as turns", async () => {
		await initDb();
		insertMessageStats([
			call("adv-title", "advisor", 0.25, 25, { purpose: "title", sessionFile: "/tmp/p/s/__advisor.critic.jsonl" }),
			call("adv-discarded", "advisor", 0.75, 75, {
				purpose: "discarded-turn",
				sessionFile: "/tmp/p/s/__advisor.critic.jsonl",
			}),
			// Advisor of a subagent session: `<sub>/__advisor.jsonl` is the default advisor.
			call("adv-nested", "advisor", 1, 100, { sessionFile: "/tmp/p/s/0-Sub/__advisor.jsonl" }),
			call("turn", "main", 2, 200),
		]);

		const check = async () => {
			const stats = await getAuxiliaryCostStats("all");
			expect(stats.rows.map(row => [row.purpose, row.category, row.cost])).toEqual([
				["advisor:default", "advisor", 1],
				["title", "title", 0.25],
			]);
			// The discarded advisor turn is a turn: in the denominator, never an `advisor:<slug>` row.
			expect(stats.turnCost).toBeCloseTo(2.75, 10);
			expect(stats.totalCost).toBeCloseTo(4, 10);
		};
		await check();
		await refreshRollups();
		await check();
	});

	it("reports stale shares only while dirty hours inside the window await a rollup refresh", async () => {
		await initDb();
		const hour = 60 * 60 * 1000;
		const turn = (id: string, age: number) => {
			const row = call(id, "main", 1, 10);
			row.timestamp = Date.now() - age;
			return row;
		};
		// More distinct dirty hours than the exact read tolerates, all of them older than 10 days.
		insertMessageStats(Array.from({ length: 100 }, (_, i) => turn(`old-${i}`, (240 + i) * hour)));
		expect((await getAuxiliaryCostStats("24h")).stale).toBe(false);
		expect((await getAuxiliaryCostStats("all")).stale).toBe(true);

		// A dirty hour inside the window makes the window's shares approximate.
		insertMessageStats([turn("recent", hour / 2)]);
		expect((await getAuxiliaryCostStats("24h")).stale).toBe(true);

		await refreshRollups();
		for (const range of ["24h", "all"]) expect((await getAuxiliaryCostStats(range)).stale).toBe(false);
		expect((await getAuxiliaryCostStats("all")).turnCost).toBeCloseTo(101, 10);
	});
});
