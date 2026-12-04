import { afterEach, describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { AdvisorConfig } from "@oh-my-pi/pi-tui/overlays/advisor-config";

// Terminal-boundary coverage for `strict` advisors: a forced final review for a
// mutating run that ends off the review interval (item A) and a visible
// `review NOT_RUN` card when an awaited advisor fails (item B).

const stepToolSchema = type({});
const stepTool = (name: string): AgentTool<typeof stepToolSchema, undefined> => ({
	name,
	label: name,
	description: `${name} test tool`,
	parameters: stepToolSchema,
	execute: async () => ({ content: [{ type: "text", text: `${name} done` }] }),
});

let active: { session: AgentSession; auth: AuthStorage; temp: TempDir } | undefined;

afterEach(async () => {
	await active?.session.dispose().catch(() => {});
	active?.auth.close();
	await active?.temp.remove().catch(() => {});
	active = undefined;
});

interface BoundaryHarness {
	session: AgentSession;
	reviews: () => number;
	primaryCalls: () => number;
}

/**
 * Primary: one tool step with `toolName`, then a terminal text answer (two
 * primary turns). Advisor: one `AdvisorConfig` under global `strict` backlog.
 */
async function setup(
	toolName: string,
	advisorConfig: AdvisorConfig,
	options: {
		/** Called per review start (1-based); throw to fail that advisor turn, return a stream to park it. */
		advisorTurn?: (attempt: number) => "park" | undefined;
		settings?: Record<string, unknown>;
	} = {},
): Promise<BoundaryHarness> {
	const temp = TempDir.createSync("@pi-advisor-final-boundary-");
	const auth = await AuthStorage.create(":memory:");
	auth.keys.setRuntime("anthropic", "test-key");
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected bundled model");
	let primaryCalls = 0;
	let reviews = 0;
	let attempts = 0;
	const primaryMock = createMockModel({
		id: "boundary-primary",
		provider: "anthropic",
		handler: () =>
			primaryCalls === 1
				? { content: [{ type: "toolCall", id: "step-1", name: toolName, arguments: {} }], stopReason: "toolUse" }
				: { content: ["terminal answer"], stopReason: "stop" },
	});
	const advisorMock = createMockModel({
		id: "boundary-advisor",
		provider: "anthropic",
		handler: () => ({ content: ["advisor quiet"], stopReason: "stop" }),
	});
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: ["boundary review"], tools: [stepTool(toolName)] },
		convertToLlm,
		streamFn: (messages, context, options) => {
			primaryCalls++;
			return primaryMock.stream(messages, context, options);
		},
	});
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"retry.enabled": false,
		"advisor.syncBacklog": "strict",
		"advisor.continueSeverity": "nit",
		...options.settings,
	});
	settings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
	const session = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(),
		settings,
		modelRegistry: new ModelRegistry(auth, temp.join("models.yml")),
		advisorConfigs: [advisorConfig],
		advisorStreamFn: (advisorModel, context, streamOptions) => {
			attempts++;
			if (context.messages.at(-1)?.role === "user") reviews++;
			if (options.advisorTurn?.(attempts) === "park") return new AssistantMessageEventStream();
			return advisorMock.stream(advisorModel, context, streamOptions);
		},
	});
	active = { session, auth, temp };
	if (!session.setAdvisorEnabled(true)) throw new Error("Expected advisor runtime");
	return { session, reviews: () => reviews, primaryCalls: () => primaryCalls };
}

function advisorCardText(messages: readonly AgentMessage[]): string[] {
	return messages
		.filter(message => message.role === "custom" && message.customType === "advisor")
		.map(message => JSON.stringify(message));
}

describe("forced final review for a strict advisor off the review interval", () => {
	const strictEvery3: AdvisorConfig = { name: "Final reviewer", reviewInterval: 3, syncBacklog: "strict" };

	it("pays nothing for a read-only run", async () => {
		const ctx = await setup("read", strictEvery3);
		await ctx.session.prompt("inspect the file");
		await ctx.session.waitForIdle();
		expect(ctx.primaryCalls()).toBe(2);
		expect(ctx.reviews()).toBe(0);
	});

	it.each(["edit", "write", "bash"])("reviews once when the run mutated via %s", async toolName => {
		const ctx = await setup(toolName, strictEvery3);
		await ctx.session.prompt("change the file");
		await ctx.session.waitForIdle();
		expect(ctx.primaryCalls()).toBe(2);
		expect(ctx.reviews()).toBe(1);
	});

	it("adds no extra review when the terminal boundary already lands on the interval", async () => {
		const ctx = await setup("edit", { name: "Final reviewer", reviewInterval: 2, syncBacklog: "strict" });
		await ctx.session.prompt("change the file");
		await ctx.session.waitForIdle();
		expect(ctx.reviews()).toBe(1);
	});

	it("never forces a review for a non-strict advisor", async () => {
		const ctx = await setup(
			"edit",
			{ name: "Final reviewer", reviewInterval: 3, syncBacklog: "off" },
			{ settings: { "advisor.syncBacklog": "off" } },
		);
		await ctx.session.prompt("change the file");
		await ctx.session.waitForIdle();
		expect(ctx.reviews()).toBe(0);
	});
});

async function until(condition: () => boolean, timeoutMs = 12_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error("condition not met in time");
		await Bun.sleep(20);
	}
}

/** Exact note text of every advisor card, taken from the card details (not the stringified message). */
const advisorCardNotes = (ctx: BoundaryHarness): string[] =>
	ctx.session.agent.state.messages.flatMap(message =>
		message.role === "custom" && message.customType === "advisor"
			? (message.details as { notes: { note: string }[] }).notes.map(n => n.note)
			: [],
	);

const notRunCards = (ctx: BoundaryHarness): string[] =>
	advisorCardText(ctx.session.agent.state.messages).filter(card => card.includes("review NOT_RUN"));

describe("advisor failure during the strict boundary wait", () => {
	const strict: AdvisorConfig = { name: "Final reviewer", syncBacklog: "strict" };

	it("posts no NOT_RUN card when the first attempt fails and the retry succeeds", async () => {
		let failed = false;
		const ctx = await setup("edit", strict, {
			advisorTurn: () => {
				if (failed) return undefined;
				failed = true;
				throw new Error("transient provider hiccup");
			},
		});
		await ctx.session.prompt("change the file");
		await ctx.session.waitForIdle();
		// Let the retry (1 s backoff) finish and the late reporter settle.
		expect(await ctx.session.waitForAdvisorCatchup(15_000, { waitThroughRecovery: true })).toBe(true);
		await Bun.sleep(100);
		expect(failed).toBe(true);
		expect(ctx.reviews()).toBeGreaterThanOrEqual(1);
		expect(notRunCards(ctx)).toHaveLength(0);
		expect(ctx.primaryCalls()).toBe(2);
	}, 30_000);

	it("posts no NOT_RUN card when the session is disposed during the wait", async () => {
		const ctx = await setup("edit", strict, { advisorTurn: () => "park" });
		const run = ctx.session.prompt("change the file");
		await until(() => ctx.reviews() >= 1);
		const messages = ctx.session.agent.state.messages;
		await ctx.session.dispose();
		await run.catch(() => {});
		await Bun.sleep(100);
		expect(advisorCardText(messages).filter(card => card.includes("review NOT_RUN"))).toHaveLength(0);
		expect(advisorCardText(ctx.session.agent.state.messages)).toHaveLength(0);
	}, 30_000);

	it("posts exactly one NOT_RUN card, with no continuation, when the advisor halts permanently", async () => {
		const ctx = await setup("edit", strict, {
			advisorTurn: () => {
				throw new Error(
					"The 'x' model is not supported when using Codex with a ChatGPT account. (code=invalid_request_error)",
				);
			},
		});
		await ctx.session.prompt("change the file");
		await until(() => notRunCards(ctx).length > 0);
		await Bun.sleep(300);
		const cards = notRunCards(ctx);
		expect(cards).toHaveLength(1);
		expect(advisorCardNotes(ctx)).toEqual(["review NOT_RUN (Final reviewer: halted after repeated failures)"]);
		// Reported, not approved, and it never wakes the primary even at continueSeverity=nit.
		expect(ctx.primaryCalls()).toBe(2);
	}, 30_000);

	it("posts exactly one NOT_RUN card, with no continuation, when the provider hits a usage limit", async () => {
		const ctx = await setup("edit", strict, {
			advisorTurn: () => {
				throw new Error("You have hit your ChatGPT usage limit (usage_limit_reached). Try again in ~158 min.");
			},
		});
		await ctx.session.prompt("change the file");
		await until(() => notRunCards(ctx).length > 0);
		await Bun.sleep(300);
		const cards = notRunCards(ctx);
		expect(cards).toHaveLength(1);
		expect(advisorCardNotes(ctx)).toEqual(["review NOT_RUN (Final reviewer: quota exhausted)"]);
		expect(ctx.primaryCalls()).toBe(2);
	}, 30_000);

	it("posts one NOT_RUN card when two terminal boundaries overlap one retry cycle", async () => {
		const ctx = await setup("edit", strict, {
			advisorTurn: () => {
				throw new Error("503 Service Unavailable: upstream overloaded");
			},
		});
		await ctx.session.prompt("change the file");
		await ctx.session.waitForIdle();
		// Second terminal boundary while the first batch is still retrying.
		await ctx.session.prompt("and once more");
		await ctx.session.waitForIdle();
		expect(await ctx.session.waitForAdvisorCatchup(30_000, { waitThroughRecovery: true })).toBe(true);
		await until(() => notRunCards(ctx).length > 0);
		await Bun.sleep(500);
		expect(advisorCardNotes(ctx)).toEqual(["review NOT_RUN (Final reviewer: review failed)"]);
	}, 45_000);

	it("posts a second NOT_RUN card for a later dropped batch once the first reporter finished", async () => {
		const ctx = await setup("edit", strict, {
			advisorTurn: () => {
				throw new Error("503 Service Unavailable: upstream overloaded");
			},
		});
		await ctx.session.prompt("change the file");
		await ctx.session.waitForIdle();
		await until(() => notRunCards(ctx).length === 1);
		await Bun.sleep(300);
		await ctx.session.prompt("another change");
		await ctx.session.waitForIdle();
		await until(() => notRunCards(ctx).length === 2);
		await Bun.sleep(500);
		expect(advisorCardNotes(ctx)).toEqual([
			"review NOT_RUN (Final reviewer: review failed)",
			"review NOT_RUN (Final reviewer: review failed)",
		]);
	}, 45_000);

	it("posts no card across a session transition and does not wedge the pending reporter", async () => {
		const ctx = await setup("edit", strict, {
			advisorTurn: () => {
				throw new Error("503 Service Unavailable: upstream overloaded");
			},
		});
		await ctx.session.prompt("change the file");
		await ctx.session.waitForIdle();
		// The late reporter is parked on the retrying batch: switch session now.
		expect(await ctx.session.newSession()).toBe(true);
		await Bun.sleep(4_000);
		expect(notRunCards(ctx)).toHaveLength(0);

		// A later run whose batch is dropped still reports exactly once.
		await ctx.session.prompt("change it again");
		await ctx.session.waitForIdle();
		await until(() => notRunCards(ctx).length > 0);
		await Bun.sleep(500);
		expect(advisorCardNotes(ctx)).toEqual(["review NOT_RUN (Final reviewer: review failed)"]);
	}, 45_000);

	it("posts exactly one NOT_RUN card, with no continuation, when the batch is dropped after retries", async () => {
		const ctx = await setup("edit", strict, {
			advisorTurn: () => {
				throw new Error("advisor provider down");
			},
		});
		await ctx.session.prompt("change the file");
		await until(() => notRunCards(ctx).length > 0);
		await Bun.sleep(300);
		const cards = notRunCards(ctx);
		expect(cards).toHaveLength(1);
		expect(advisorCardNotes(ctx)).toEqual(["review NOT_RUN (Final reviewer: review failed)"]);
		expect(ctx.primaryCalls()).toBe(2);
	}, 30_000);
});
