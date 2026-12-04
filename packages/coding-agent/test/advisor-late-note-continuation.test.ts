import { afterEach, describe, expect, it } from "bun:test";
import { Agent, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

// Regression for the "late coach concern never continued the finished run"
// symptom: a terminal text answer, `advisor.syncBacklog: off`, a concern that
// lands after the boundary window closed, and `advisor.continueSeverity: nit`.
// A late concern normally takes exactly ONE latched continuation without
// scheduling a review for it. The recorded session lost the continuation because
// the primary had just been steered by a blocker, which arms the post-interrupt
// immune window (`advisor.immuneTurns`, default 3): inside it a non-blocker note
// against a finished run is preserved as a card by design.

let active: { session: AgentSession; auth: AuthStorage; temp: TempDir } | undefined;

afterEach(async () => {
	await active?.session.dispose().catch(() => {});
	active?.auth.close();
	await active?.temp.remove().catch(() => {});
	active = undefined;
});

interface LateNoteHarness {
	session: AgentSession;
	advise: AgentTool;
	agent: Agent;
	calls: () => number;
	reviews: () => number;
}

async function setup(overrides: Record<string, unknown>): Promise<LateNoteHarness> {
	const temp = TempDir.createSync("@pi-advisor-late-note-");
	const auth = await AuthStorage.create(":memory:");
	auth.keys.setRuntime("anthropic", "test-key");
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected bundled model");
	let primaryCalls = 0;
	let reviewStarts = 0;
	const primaryMock = createMockModel({
		id: "late-note-primary",
		provider: "anthropic",
		handler: () => {
			return { content: [primaryCalls === 1 ? "terminal answer" : "continuation answer"], stopReason: "stop" };
		},
	});
	const advisorMock = createMockModel({
		id: "late-note-advisor",
		provider: "anthropic",
		handler: () => ({ content: ["advisor quiet"], stopReason: "stop" }),
	});
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: ["late note regression"], tools: [] },
		convertToLlm,
		streamFn: (messages, context, options) => {
			primaryCalls++;
			return primaryMock.stream(messages, context, options);
		},
	});
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"retry.enabled": false,
		"advisor.syncBacklog": "off",
		"advisor.continueSeverity": "nit",
		...overrides,
	});
	settings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
	const session = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(),
		settings,
		modelRegistry: new ModelRegistry(auth, temp.join("models.yml")),
		advisorStreamFn: (advisorModel, context, options) => {
			if (context.messages.at(-1)?.role === "user") reviewStarts++;
			return advisorMock.stream(advisorModel, context, options);
		},
	});
	active = { session, auth, temp };
	if (!session.setAdvisorEnabled(true)) throw new Error("Expected advisor runtime");
	const advise = session.getAdvisorAgent()?.state.tools.find(tool => tool.name === "advise");
	if (!advise) throw new Error("Expected advise tool");
	return {
		session,
		advise,
		agent,
		calls: () => primaryCalls,
		reviews: () => reviewStarts,
	};
}

/** Arms the post-interrupt immune window the way a live mid-run steer does. */
async function steerLiveBlocker(ctx: LateNoteHarness, severity: "blocker" | "concern"): Promise<void> {
	ctx.agent.state.isStreaming = true;
	try {
		await ctx.advise.execute("live-steer", { note: "live steer note", severity });
		await Bun.sleep(0);
		expect(ctx.agent.peekSteeringQueue()).toHaveLength(1);
		ctx.agent.clearSteeringQueue();
	} finally {
		ctx.agent.state.isStreaming = false;
	}
}

async function settle(ctx: LateNoteHarness): Promise<void> {
	for (let i = 0; i < 5; i++) await Bun.sleep(0);
	await ctx.session.waitForIdle();
	expect(await ctx.session.waitForAdvisorCatchup(2_000)).toBe(true);
}

function advisorCards(messages: AgentMessage[], marker: string): AgentMessage[] {
	return messages.filter(
		message =>
			message.role === "custom" && message.customType === "advisor" && JSON.stringify(message).includes(marker),
	);
}

describe("late advisor note against a finished run", () => {
	it("continues exactly once and does not review the continuation", async () => {
		const ctx = await setup({});
		await ctx.session.prompt("report the status");
		await settle(ctx);
		expect(ctx.calls()).toBe(1);
		expect(ctx.reviews()).toBe(1);

		await ctx.advise.execute("late-concern", { note: "LATE_CONCERN_MARKER", severity: "concern" });
		await settle(ctx);

		expect(ctx.calls()).toBe(2);
		expect(JSON.stringify(ctx.session.agent.state.messages)).toContain("LATE_CONCERN_MARKER");
		// The advisor-started continuation never schedules another review.
		expect(ctx.reviews()).toBe(1);
	});

	it("preserves a late concern as a card inside the immune window opened by an earlier blocker steer", async () => {
		const ctx = await setup({});
		await steerLiveBlocker(ctx, "blocker");
		await ctx.session.prompt("report the status");
		await settle(ctx);
		expect(ctx.calls()).toBe(1);

		await ctx.advise.execute("late-concern", { note: "LATE_CONCERN_MARKER", severity: "concern" });
		await settle(ctx);

		// Evidence-session behaviour: no continuation turn, a visible card instead.
		expect(ctx.calls()).toBe(1);
		expect(advisorCards(ctx.session.agent.state.messages, "LATE_CONCERN_MARKER")).toHaveLength(1);
	});

	it("still continues on a late blocker inside the immune window (blockers are exempt)", async () => {
		const ctx = await setup({});
		await steerLiveBlocker(ctx, "blocker");
		await ctx.session.prompt("report the status");
		await settle(ctx);

		await ctx.advise.execute("late-blocker", { note: "LATE_BLOCKER_MARKER", severity: "blocker" });
		await settle(ctx);

		expect(ctx.calls()).toBe(2);
		expect(ctx.reviews()).toBe(1);
	});

	it("continues on a late concern after the immune window with advisor.immuneTurns=0", async () => {
		const ctx = await setup({ "advisor.immuneTurns": 0 });
		await steerLiveBlocker(ctx, "blocker");
		await ctx.session.prompt("report the status");
		await settle(ctx);

		await ctx.advise.execute("late-concern", { note: "LATE_CONCERN_MARKER", severity: "concern" });
		await settle(ctx);

		expect(ctx.calls()).toBe(2);
		expect(ctx.reviews()).toBe(1);
	});
});
