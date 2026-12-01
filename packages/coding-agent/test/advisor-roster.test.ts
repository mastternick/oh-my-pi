import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { type } from "@oh-my-pi/omptype";
import {
	type Answer,
	type Judge,
	type JudgeOptions,
	type JudgmentRequest,
	type JudgmentResult,
	type Questions,
	tokenUsage,
} from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import type { AdvisorConfig } from "@oh-my-pi/pi-tui/overlays/advisor-config";
import { discoverAdvisorConfigs } from "@oh-my-pi/pi-coding-agent/advisor/config";
import type { PersonaCatalogEntry } from "@oh-my-pi/pi-coding-agent/advisor/personas";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSession as AgentSessionType } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	activeTodoPhase,
	type AdvisorBoundaryDelivery,
	AdvisorRosterCoordinator,
	AdvisorRosterError,
	type AdvisorRosterHost,
	buildAdvisorRosterRequest,
	collectAdvisorRosterSignals,
	deliverAdvisorBoundary,
	detectRiskMarkers,
	parseAdvisorRosterAnswers,
	selectionsToAdvisorConfigs,
	validateAdvisorRosterSelections,
} from "@oh-my-pi/pi-coding-agent/session/advisor-roster";
import { ChainJudge } from "@oh-my-pi/pi-coding-agent/judgment";
import type { SessionAdvisors } from "@oh-my-pi/pi-coding-agent/session/session-advisors";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { __resetDirsFromEnvForTests, logger, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage, fixedAdvisorTools } from "./helpers/agent-session-setup";

const CATALOG: PersonaCatalogEntry[] = [
	{
		slug: "coach",
		label: "Session coach",
		prompt: "coach.md",
		defaults: { reviewMode: "agent-end" },
	},
	{
		slug: "critic",
		label: "Constructive critic",
		prompt: "critic.md",
		defaults: { reviewMode: "turn", reviewInterval: 3 },
	},
	{
		slug: "security",
		label: "Security reviewer",
		prompt: "security.md",
		defaults: { reviewMode: "agent-end", tools: ["read", "grep"] },
	},
];

const MANUAL: AdvisorConfig[] = [
	{ name: "Constructive critic", model: "@advisor-critic, @advisor", reviewMode: "turn", reviewInterval: 3 },
	{ name: "Session coach", model: "@advisor-coach, @advisor", reviewMode: "agent-end" },
];

afterEach(() => {
	vi.restoreAllMocks();
});

function choice(label: string): Answer {
	return { type: "choice", choice: label, probabilities: { [label]: 1 }, confidence: 1 };
}

function answerMap(choices: Record<string, string>): Record<string, Answer> {
	return Object.fromEntries(Object.entries(choices).map(([id, label]) => [id, choice(label)]));
}

/** Test-only message fixture; the judge only reads role/content/isError. */
function fixtureMessage(value: object): AgentMessage {
	return value as unknown as AgentMessage;
}

/** Concatenate the text of message contents, tolerating custom and multipart content. */
function messageTexts(messages: readonly object[]): string {
	const parts: string[] = [];
	for (const message of messages) {
		if (!("content" in message)) continue;
		const content = message.content;
		if (typeof content === "string") parts.push(content);
		else if (Array.isArray(content)) {
			for (const part of content) {
				if (part && typeof part === "object" && "type" in part && part.type === "text" && "text" in part) {
					if (typeof part.text === "string") parts.push(part.text);
				}
			}
		}
	}
	return parts.join("\n");
}

function boundaryOf(request: JudgmentRequest<Questions>): string {
	const state = request.state;
	return typeof state === "object" && state !== null && !Array.isArray(state)
		? String((state as Record<string, unknown>).boundary)
		: "";
}

/** Answers every roster question from a per-slug cadence map; model/effort default to inherit. */
function rosterAnswers(
	request: JudgmentRequest<Questions>,
	cadence: Record<string, string>,
	overrides: Record<string, string> = {},
): Record<string, string> {
	const answers: Record<string, string> = {};
	for (const id of Object.keys(request.questions)) {
		if (id === "expiry") answers.expiry = "task-end";
		else if (id.startsWith("cadence_")) answers[id] = cadence[id.slice("cadence_".length)] ?? "none";
		else if (id.startsWith("model_")) answers[id] = "inherit";
		else if (id.startsWith("effort_")) answers[id] = "inherit";
	}
	return { ...answers, ...overrides };
}

function makeJudge(
	answerFor: (request: JudgmentRequest<Questions>) => Record<string, string>,
	onCall?: (request: JudgmentRequest<Questions>) => void,
): Judge {
	return {
		label: "test judge",
		async judge<Q extends Questions>(request: JudgmentRequest<Q>): Promise<JudgmentResult<Q>> {
			onCall?.(request as JudgmentRequest<Questions>);
			const answers = answerFor(request as JudgmentRequest<Questions>);
			const typed = Object.fromEntries(
				Object.entries(answers).map(([id, label]) => [id, choice(label)]),
			) as unknown as JudgmentResult<Q>["answers"];
			return { api: "test", provider: "test", model: "test", usage: tokenUsage(0, 0), answers: typed };
		},
	};
}

interface AppliedRoster {
	configs: AdvisorConfig[];
	explicitEmpty: boolean;
	seedTo?: number;
}

function createHost(
	catalog: PersonaCatalogEntry[],
	manual: AdvisorConfig[],
	answerFor: (request: JudgmentRequest<Questions>) => Record<string, string>,
	onCall?: (request: JudgmentRequest<Questions>) => void,
	context: { messages?: AgentMessage[]; turnCount?: { value: number } } = {},
): {
	host: AdvisorRosterHost;
	applied: AppliedRoster[];
	judgeCalls: { count: number };
	messages: AgentMessage[];
	turnCount: { value: number };
} {
	const applied: AppliedRoster[] = [];
	const judgeCalls = { count: 0 };
	const messages = context.messages ?? [];
	const turnCount = context.turnCount ?? { value: 1 };
	const counted = makeJudge(answerFor, request => {
		judgeCalls.count++;
		onCall?.(request);
	});
	const host: AdvisorRosterHost = {
		settings: Settings.isolated({ "advisor.enabled": true }),
		registry: new ModelRegistry(createInMemoryAuthStorage()),
		sessionModel: () => undefined,
		availableModels: () => [],
		isEnabled: () => true,
		agentDir: () => "/nonexistent-agent-dir",
		getMessages: () => messages,
		getPhases: () => [],
		getPrimaryTurnCount: () => turnCount.value,
		getManualConfigs: () => manual,
		getSharedInstructions: () => undefined,
		getSharedMaxNotesPerUpdate: () => undefined,
		applyConfigs: (configs, _shared, _max, options) => {
			applied.push({
				configs: [...configs],
				explicitEmpty: options?.explicitEmpty === true,
				...(options?.seedTo !== undefined ? { seedTo: options.seedTo } : {}),
			});
			return configs.length;
		},
		createJudge: () => counted,
		loadCatalog: async () => ({ entries: catalog, warnings: [] }),
	};
	return { host, applied, judgeCalls, messages, turnCount };
}

describe("advisor roster typed judge contract", () => {
	it("round-trips cadence, model, effort, and expiry through the typed request", () => {
		const built = buildAdvisorRosterRequest({
			boundary: "task-start",
			task: "Harden the auth token rotation",
			phase: "Phase 1",
			catalog: CATALOG,
			manual: MANUAL,
			modelSelectors: ["anthropic/claude-sonnet-4-5"],
			changedPaths: ["src/auth/token.ts"],
			riskMarkers: ["auth/security"],
			previousFindings: [],
			complexity: { turns: 1, toolCalls: 0, changedPaths: 1, corrections: 0, solutionReached: false },
			askExpiry: true,
		});
		if (!built) throw new Error("expected a request");
		expect(Object.keys(built.request.questions)).toEqual(
			expect.arrayContaining(["cadence_coach", "model_coach", "effort_coach", "expiry"]),
		);
		const answers = answerMap(
			rosterAnswers(built.request, { coach: "agent-end", critic: "turn-2" }, { effort_critic: "high" }),
		);
		answers.expiry = choice("phase-end");
		const selections = parseAdvisorRosterAnswers(
			{
				catalog: CATALOG,
				manual: MANUAL,
				modelChoices: built.modelChoices,
				defaultExpiry: "task-end",
				askExpiry: true,
			},
			answers,
		);
		expect(selections).toEqual([
			{
				slug: "coach",
				reviewMode: "agent-end",
				reviewInterval: 1,
				model: "@advisor-coach, @advisor",
				expiresAt: "phase-end",
			},
			{
				slug: "critic",
				reviewMode: "turn",
				reviewInterval: 2,
				model: "@advisor-critic:high",
				effort: "high",
				expiresAt: "phase-end",
			},
		]);
		const configs = selectionsToAdvisorConfigs(CATALOG, MANUAL, selections);
		expect(configs[0]?.name).toBe("Session coach");
		expect(configs[0]?.reviewMode).toBe("agent-end");
		expect(configs[1]?.reviewInterval).toBe(2);
		expect(configs[1]?.model).toBe("@advisor-critic:high");
	});

	it("rejects unknown slugs, invalid cadence/model/interval, and falls back to the manual roster", () => {
		const parse = (choices: Record<string, string>) =>
			parseAdvisorRosterAnswers(
				{
					catalog: CATALOG,
					manual: MANUAL,
					modelChoices: ["anthropic/claude-sonnet-4-5"],
					defaultExpiry: "task-end",
					askExpiry: false,
					validateModel: () => true,
				},
				answerMap(choices),
			);
		const valid = {
			cadence_coach: "none",
			cadence_critic: "none",
			cadence_security: "none",
		};
		expect(() => parse({ ...valid, cadence_ghost: "agent-end" })).toThrow(AdvisorRosterError);
		expect(() => parse({ ...valid, cadence_critic: "turn-0" })).toThrow(AdvisorRosterError);
		expect(() => parse({ ...valid, cadence_critic: "agent-end", model_critic: "ghost/model" })).toThrow(
			AdvisorRosterError,
		);
		expect(() => parse({ ...valid, cadence_critic: "agent-end", model_critic: "@missing-role" })).toThrow(
			AdvisorRosterError,
		);
		expect(() =>
			validateAdvisorRosterSelections(CATALOG, [
				{ slug: "critic", reviewMode: "turn", reviewInterval: 0, expiresAt: "task-end" },
			]),
		).toThrow(AdvisorRosterError);
	});
});

describe("advisor roster coordinator", () => {
	it("preserves the complete manual roster when the judge fails, including critic interval 3 and coach model", async () => {
		let calls = 0;
		const { host, applied } = createHost(
			CATALOG,
			MANUAL,
			request => rosterAnswers(request, { security: "turn-1" }),
			() => {
				calls++;
				if (calls === 2) throw new Error("judge down");
			},
		);
		const coordinator = new AdvisorRosterCoordinator(host);
		await coordinator.beginTask("review auth");
		expect(applied).toHaveLength(1);
		expect(applied[0]?.configs.map(config => config.name)).toEqual(["Security reviewer"]);
		expect(await coordinator.prepareFinalRoster([])).toBeUndefined();
		expect(applied).toHaveLength(2);
		expect(applied[1]?.configs).toEqual(MANUAL);
		expect(applied[1]?.configs.find(config => config.name === "Constructive critic")?.reviewInterval).toBe(3);
		expect(applied[1]?.configs.find(config => config.name === "Session coach")?.model).toBe(
			"@advisor-coach, @advisor",
		);
		expect(applied[1]?.explicitEmpty).toBe(false);
	});

	it("applies a zero-advisor verdict as a deliberate suspension and restores the manual roster at task end", async () => {
		const { host, applied } = createHost(CATALOG, MANUAL, request => rosterAnswers(request, {}));
		const coordinator = new AdvisorRosterCoordinator(host);
		await coordinator.beginTask("trivial question");
		expect(coordinator.temporaryActive).toBe(true);
		expect(applied[0]?.configs).toEqual([]);
		expect(applied[0]?.explicitEmpty).toBe(true);
		coordinator.endTask();
		expect(coordinator.temporaryActive).toBe(false);
		expect(applied[1]?.configs).toEqual(MANUAL);
		expect(applied[1]?.explicitEmpty).toBe(false);
	});

	it("applies a complex temporary roster including coach without persisting anything", async () => {
		const temp = TempDir.createSync("@pi-advisor-roster-");
		const watchdog = temp.join("WATCHDOG.yml");
		fs.writeFileSync(watchdog, "advisors:\n  - name: Session coach\n", "utf8");
		try {
			const { host, applied } = createHost(CATALOG, MANUAL, request =>
				rosterAnswers(
					request,
					{ coach: "agent-end", security: "turn-1" },
					{ effort_security: "high", model_coach: "inherit" },
				),
			);
			const coordinator = new AdvisorRosterCoordinator(host);
			await coordinator.beginTask("ship the security fix");
			const configs = applied[0]?.configs ?? [];
			expect(configs.map(config => config.name)).toEqual(["Session coach", "Security reviewer"]);
			expect(configs[1]?.model).toBe("@advisor:high");
			expect(configs[0]?.reviewMode).toBe("agent-end");
			// The coordinator never writes the manual config file.
			expect(fs.readFileSync(watchdog, "utf8")).toBe("advisors:\n  - name: Session coach\n");
			coordinator.endTask();
			expect(applied[1]?.configs).toEqual(MANUAL);
			expect(fs.readFileSync(watchdog, "utf8")).toBe("advisors:\n  - name: Session coach\n");
		} finally {
			await temp.remove();
		}
	});

	it("dispatches exactly once at the terminal boundary and not at all for a zero verdict", async () => {
		const dispatched: unknown[][] = [];
		const boundaries: Array<{ skipRuntimeTurnEnd?: boolean }> = [];
		const advisors = {
			isAdvisorContinuationBoundary: () => false,
			onPrimaryTurnEnd: async (...args: unknown[]) => {
				boundaries.push((args[3] as { skipRuntimeTurnEnd?: boolean } | undefined) ?? {});
			},
			dispatchFinalRetrospective: async (...args: unknown[]) => {
				dispatched.push(args);
				return 1;
			},
		};
		const { host } = createHost(CATALOG, MANUAL, request => rosterAnswers(request, { coach: "agent-end" }));
		const coordinator = new AdvisorRosterCoordinator(host);
		await coordinator.beginTask("substantial task");
		await deliverAdvisorBoundary(coordinator, advisors, [], undefined);
		expect(boundaries).toHaveLength(1);
		expect(boundaries[0]?.skipRuntimeTurnEnd).toBe(true);
		expect(dispatched).toHaveLength(1);

		const zero = createHost(CATALOG, MANUAL, request => rosterAnswers(request, {}));
		const zeroCoordinator = new AdvisorRosterCoordinator(zero.host);
		await zeroCoordinator.beginTask("trivial task");
		const zeroDispatched: unknown[] = [];
		await deliverAdvisorBoundary(
			zeroCoordinator,
			{
				isAdvisorContinuationBoundary: () => false,
				onPrimaryTurnEnd: async () => {},
				dispatchFinalRetrospective: async () => {
					zeroDispatched.push(true);
					return 0;
				},
			},
			[],
			undefined,
		);
		expect(zeroDispatched).toHaveLength(0);
	});

	it("judges only at task start, a changed phase, and the final boundary", async () => {
		const { host, judgeCalls } = createHost(CATALOG, MANUAL, request => {
			const boundary = boundaryOf(request);
			return rosterAnswers(
				request,
				boundary === "final" ? { coach: "agent-end" } : {},
				boundary === "final" ? {} : { expiry: "phase-end" },
			);
		});
		const coordinator = new AdvisorRosterCoordinator(host);
		await coordinator.beginTask("task");
		expect(judgeCalls.count).toBe(1);
		await coordinator.preparePhaseRoster([]);
		expect(judgeCalls.count).toBe(1);
		coordinator.noteTodoPhases([{ name: "Phase 2", tasks: [{ content: "x", status: "pending" }] }]);
		await coordinator.preparePhaseRoster([]);
		expect(judgeCalls.count).toBe(2);
		await coordinator.prepareFinalRoster([]);
		expect(judgeCalls.count).toBe(3);
	});

	it("leaves an advisor-started continuation to the normal cadence without judging", async () => {
		const { host, judgeCalls } = createHost(CATALOG, MANUAL, request => rosterAnswers(request, {}));
		const coordinator = new AdvisorRosterCoordinator(host);
		await coordinator.beginTask("task");
		const before = judgeCalls.count;
		const calls: string[] = [];
		await deliverAdvisorBoundary(
			coordinator,
			{
				isAdvisorContinuationBoundary: () => true,
				onPrimaryTurnEnd: async () => {
					calls.push("normal");
				},
				dispatchFinalRetrospective: async () => {
					calls.push("dispatch");
					return 1;
				},
			},
			[],
			undefined,
		);
		expect(calls).toEqual(["normal"]);
		expect(judgeCalls.count).toBe(before);
	});

	it("honors task-end expiry across phases and rejudges a phase-end verdict", async () => {
		const taskEnd = createHost(CATALOG, MANUAL, request => rosterAnswers(request, { critic: "turn-1" }));
		const taskEndCoordinator = new AdvisorRosterCoordinator(taskEnd.host);
		await taskEndCoordinator.beginTask("long task");
		expect(taskEnd.judgeCalls.count).toBe(1);
		taskEndCoordinator.noteTodoPhases([{ name: "Phase 2", tasks: [{ content: "x", status: "pending" }] }]);
		await taskEndCoordinator.preparePhaseRoster([]);
		expect(taskEnd.judgeCalls.count).toBe(1);
		expect(taskEnd.applied).toHaveLength(1);

		const phaseEnd = createHost(CATALOG, MANUAL, request =>
			rosterAnswers(request, { critic: "turn-1" }, { expiry: "phase-end" }),
		);
		const phaseEndCoordinator = new AdvisorRosterCoordinator(phaseEnd.host);
		await phaseEndCoordinator.beginTask("long task");
		phaseEndCoordinator.noteTodoPhases([{ name: "Phase 2", tasks: [{ content: "x", status: "pending" }] }]);
		await phaseEndCoordinator.preparePhaseRoster([]);
		expect(phaseEnd.judgeCalls.count).toBe(2);
		expect(phaseEnd.applied).toHaveLength(2);
	});

	it("warns when the judge fails or answers invalidly", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const failing = createHost(CATALOG, MANUAL, () => {
			throw new Error("judge down");
		});
		await new AdvisorRosterCoordinator(failing.host).beginTask("task");
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("keeping the manual roster"), expect.anything());

		warn.mockClear();
		const invalid = createHost(CATALOG, MANUAL, request => ({
			...rosterAnswers(request, {}),
			cadence_ghost: "agent-end",
		}));
		await new AdvisorRosterCoordinator(invalid.host).beginTask("task");
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("answered invalidly"), expect.anything());
	});

	it("keeps the task window anchored across an in-place rewrite", async () => {
		const history = [fixtureMessage({ role: "user", content: "old task", timestamp: 1 })];
		const current = fixtureMessage({ role: "user", content: "do the work", timestamp: 2 });
		const { host, messages } = createHost(CATALOG, MANUAL, () => ({}), undefined, { messages: history });
		const coordinator = new AdvisorRosterCoordinator(host);
		await coordinator.beginTask("do the work");
		messages.push(current);
		const rewritten = fixtureMessage({ role: "user", content: "do the work (rewritten in place)", timestamp: 2 });
		messages[1] = rewritten;
		expect(coordinator.taskMessages(messages)).toEqual([rewritten]);
	});

	it("excludes the rewritten pre-task summary and tail", async () => {
		const history = [
			fixtureMessage({ role: "user", content: "old task", timestamp: 1 }),
			fixtureMessage({ role: "assistant", content: [{ type: "text", text: "old work" }], timestamp: 2 }),
		];
		const { host, messages } = createHost(CATALOG, MANUAL, () => ({}), undefined, { messages: history });
		const coordinator = new AdvisorRosterCoordinator(host);
		await coordinator.beginTask("new task");
		const previousMessages = messages.slice();
		messages.splice(
			0,
			messages.length,
			fixtureMessage({ role: "compactionSummary", summary: "old summary", timestamp: 3 }),
			fixtureMessage({ role: "assistant", content: [{ type: "text", text: "old tail" }], timestamp: 4 }),
		);
		coordinator.noteHistoryRewrite(previousMessages);
		expect(coordinator.taskMessages(messages)).toEqual([]);
	});

	it("anchors mid-task compaction at the first surviving task message", async () => {
		const oldTask = fixtureMessage({ role: "user", content: "old task", timestamp: 1 });
		const oldWork = fixtureMessage({
			role: "assistant",
			content: [{ type: "text", text: "old work" }],
			timestamp: 2,
		});
		const currentTask = fixtureMessage({ role: "user", content: "do the work", timestamp: 3 });
		const currentWork = fixtureMessage({
			role: "assistant",
			content: [{ type: "text", text: "task work" }],
			timestamp: 4,
		});
		const { host, messages } = createHost(CATALOG, MANUAL, () => ({}), undefined, {
			messages: [oldTask, oldWork],
		});
		const coordinator = new AdvisorRosterCoordinator(host);
		await coordinator.beginTask("do the work");
		messages.push(currentTask, currentWork);
		const previousMessages = messages.slice();
		messages.splice(
			0,
			messages.length,
			fixtureMessage({ role: "compactionSummary", summary: "task summary", timestamp: 5 }),
			currentWork,
		);
		coordinator.noteHistoryRewrite(previousMessages);
		expect(coordinator.taskMessages(messages)).toEqual([currentWork]);
	});

	it("anchors at a surviving custom task message rebuilt as a fresh object", async () => {
		const oldTask = fixtureMessage({ role: "user", content: "old task", timestamp: 1 });
		const taskNote = fixtureMessage({ role: "custom", customType: "skill", content: "task skill", timestamp: 3 });
		const { host, messages } = createHost(CATALOG, MANUAL, () => ({}), undefined, { messages: [oldTask] });
		const coordinator = new AdvisorRosterCoordinator(host);
		await coordinator.beginTask("do the work");
		messages.push(taskNote);
		const previousMessages = messages.slice();
		const rebuiltNote = fixtureMessage({ role: "custom", customType: "skill", content: "task skill", timestamp: 3 });
		messages.splice(
			0,
			messages.length,
			fixtureMessage({ role: "compactionSummary", summary: "old summary", timestamp: 2 }),
			rebuiltNote,
		);
		coordinator.noteHistoryRewrite(previousMessages);
		expect(coordinator.taskMessages(messages)).toEqual([rebuiltNote]);
	});

	it("re-anchors the task window after a history rewrite for a successful final verdict", async () => {
		const history = [
			fixtureMessage({ role: "user", content: "old task", timestamp: 1 }),
			fixtureMessage({ role: "assistant", content: [{ type: "text", text: "old work" }], timestamp: 2 }),
		];
		const { host, messages, applied } = createHost(
			CATALOG,
			MANUAL,
			request =>
				boundaryOf(request) === "final"
					? rosterAnswers(request, { coach: "agent-end" })
					: rosterAnswers(request, {}),
			undefined,
			{ messages: history },
		);
		const coordinator = new AdvisorRosterCoordinator(host);
		await coordinator.beginTask("new task");
		messages.splice(
			0,
			messages.length,
			fixtureMessage({ role: "user", content: "do the work", timestamp: 3 }),
			fixtureMessage({ role: "assistant", content: [{ type: "text", text: "task work" }], timestamp: 4 }),
		);
		coordinator.noteHistoryRewrite();
		const dispatched: AgentMessage[][] = [];
		await deliverAdvisorBoundary(
			coordinator,
			{
				isAdvisorContinuationBoundary: () => false,
				onPrimaryTurnEnd: async () => {},
				dispatchFinalRetrospective: async dispatchedMessages => {
					dispatched.push([...dispatchedMessages]);
					return 1;
				},
			},
			messages,
			undefined,
		);
		expect(applied.some(roster => roster.configs.some(config => config.name === "Session coach"))).toBe(true);
		expect(dispatched).toHaveLength(1);
		expect(dispatched[0]).toHaveLength(messages.length);
		expect(messageTexts(dispatched[0]!)).toContain("task work");
	});

	it("re-anchors the manual fallback window after a history rewrite when the final judge fails", async () => {
		const history = [fixtureMessage({ role: "user", content: "old task", timestamp: 1 })];
		const { host, messages, applied } = createHost(
			CATALOG,
			MANUAL,
			request => {
				if (boundaryOf(request) === "final") throw new Error("judge down");
				return rosterAnswers(request, {});
			},
			undefined,
			{ messages: history },
		);
		const coordinator = new AdvisorRosterCoordinator(host);
		await coordinator.beginTask("new task");
		messages.splice(
			0,
			messages.length,
			fixtureMessage({ role: "user", content: "do the work", timestamp: 3 }),
			fixtureMessage({ role: "assistant", content: [{ type: "text", text: "task work" }], timestamp: 4 }),
		);
		coordinator.noteHistoryRewrite();
		const normal: AgentMessage[][] = [];
		await deliverAdvisorBoundary(
			coordinator,
			{
				isAdvisorContinuationBoundary: () => false,
				onPrimaryTurnEnd: async normalMessages => {
					normal.push([...normalMessages]);
				},
				dispatchFinalRetrospective: async () => 1,
			},
			messages,
			undefined,
		);
		expect(applied.at(-1)?.configs).toEqual(MANUAL);
		expect(applied.at(-1)?.seedTo).toBe(0);
		expect(normal).toHaveLength(1);
		expect(normal[0]).toHaveLength(messages.length);
		expect(messageTexts(normal[0]!)).toContain("task work");
	});

	it("scopes judge signals to the current task, excluding prior history", async () => {
		const history = [
			fixtureMessage({
				role: "assistant",
				content: [{ type: "toolCall", name: "edit", arguments: { path: "src/auth/old-secret.ts" }, id: "1" }],
				timestamp: 1,
			}),
			fixtureMessage({
				role: "toolResult",
				toolCallId: "1",
				toolName: "edit",
				content: [],
				isError: true,
				timestamp: 2,
			}),
			fixtureMessage({
				role: "custom",
				customType: "advisor",
				content: "old finding about auth",
				display: true,
				timestamp: 3,
			}),
		];
		const turnCount = { value: 3 };
		let finalState: unknown;
		const { host, messages } = createHost(
			CATALOG,
			MANUAL,
			request => {
				if (boundaryOf(request) === "final") finalState = request.state;
				return rosterAnswers(request, {});
			},
			undefined,
			{ messages: history, turnCount },
		);
		const coordinator = new AdvisorRosterCoordinator(host);
		await coordinator.beginTask("new task");
		messages.push(
			fixtureMessage({ role: "user", content: "change src/current.ts", timestamp: 4 }),
			fixtureMessage({
				role: "assistant",
				content: [{ type: "toolCall", name: "edit", arguments: { path: "src/current.ts" }, id: "2" }],
				timestamp: 5,
			}),
		);
		turnCount.value = 5;
		await coordinator.prepareFinalRoster(messages);
		if (!finalState || typeof finalState !== "object") throw new Error("expected final judge state");
		const state = finalState as {
			changedPaths: string[];
			riskMarkers: string[];
			previousFindings: string[];
			complexity: { turns: number; toolCalls: number; corrections: number };
		};
		expect(state.changedPaths).toEqual(["src/current.ts"]);
		expect(state.riskMarkers).not.toContain("auth/security");
		expect(state.previousFindings).toEqual([]);
		expect(state.complexity.turns).toBe(2);
		expect(state.complexity.toolCalls).toBe(1);
		expect(state.complexity.corrections).toBe(0);
	});
});

describe("advisor roster signals", () => {
	it("extracts changed paths, tool activity, phase, and risk markers deterministically", () => {
		const signals = collectAdvisorRosterSignals([
			{
				role: "assistant",
				content: [
					{
						type: "toolCall",
						name: "edit",
						arguments: { path: "src/auth/token.ts" },
					},
				],
			} as never,
			{
				role: "toolResult",
				toolCallId: "1",
				toolName: "edit",
				content: [],
				isError: true,
			} as never,
		]);
		expect(signals.changedPaths).toEqual(["src/auth/token.ts"]);
		expect(signals.toolCalls).toBe(1);
		expect(signals.corrections).toBe(1);
		expect(detectRiskMarkers("rotate auth tokens", signals.changedPaths)).toContain("auth/security");
		expect(activeTodoPhase([{ name: "Done", tasks: [{ content: "a", status: "completed" }] }])).toBeUndefined();
	});
});

describe("advisor boundary delivery contract", () => {
	it("wires the real SessionAdvisors continuation guard and final dispatch", () => {
		// Compile-time contract: a method-name mismatch here would leave the
		// continuation guard unwired while still type-checking as optional.
		const asBoundaryDelivery = (advisors: SessionAdvisors): AdvisorBoundaryDelivery => advisors;
		expect(typeof asBoundaryDelivery).toBe("function");
	});
});

describe("explicit final retrospective dispatch", () => {
	let tempDir: TempDir | undefined;
	let authStorage: AuthStorage | undefined;
	let session: AgentSessionType | undefined;

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		authStorage?.close();
		authStorage = undefined;
		await tempDir?.remove();
		tempDir = undefined;
	});

	function createSession(advisorResponses = [{ content: ["reviewed"] }]) {
		tempDir = TempDir.createSync("@pi-advisor-roster-dispatch-");
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		const settings = Settings.isolated({
			"advisor.syncBacklog": "strict",
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
		});
		settings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
		const primary = createMockModel({ provider: "anthropic", responses: [{ content: ["primary complete"] }] });
		const advisor = createMockModel({ provider: "anthropic", responses: advisorResponses });
		session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model: primary, systemPrompt: [], tools: [] },
				streamFn: primary.stream,
			}),
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings,
			modelRegistry: new ModelRegistry(authStorage, tempDir.join("models.yml")),
			advisorTools: fixedAdvisorTools(),
			advisorConfigs: [
				{
					name: "Session coach",
					model: "@advisor",
					reviewMode: "agent-end",
					reviewInterval: 99,
				},
			],
			advisorStreamFn: advisor.stream,
		});
		expect(session.setAdvisorEnabled(true)).toBe(true);
		return { advisor };
	}

	it("delivers exactly one retrospective to a selected agent-end advisor", async () => {
		const { advisor } = createSession();
		await session!.agent.prompt("do the work");
		expect(advisor.calls).toHaveLength(0);
		const count = await session!.dispatchAdvisorFinalRetrospective(session!.agent.state.messages);
		expect(count).toBe(1);
		expect(advisor.calls).toHaveLength(1);
	});

	it("dispatches nothing when the roster is explicitly empty", async () => {
		const { advisor } = createSession();
		await session!.agent.prompt("do the work");
		expect(session!.applyAdvisorConfigs([], undefined, undefined, { explicitEmpty: true })).toBe(0);
		const count = await session!.dispatchAdvisorFinalRetrospective(session!.agent.state.messages);
		expect(count).toBe(0);
		expect(advisor.calls).toHaveLength(0);
	});
});

describe("advisor roster end-to-end task scope", () => {
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
	let tempDir: TempDir | undefined;
	let authStorage: AuthStorage | undefined;
	let session: AgentSessionType | undefined;

	afterEach(async () => {
		vi.restoreAllMocks();
		await session?.dispose();
		session = undefined;
		authStorage?.close();
		authStorage = undefined;
		await tempDir?.remove();
		tempDir = undefined;
		if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
		__resetDirsFromEnvForTests();
	});

	it("judges task start and the final boundary, makes one coach retrospective, and restores the manual roster", async () => {
		tempDir = TempDir.createSync("@pi-advisor-roster-e2e-");
		const agentDir = path.join(tempDir.path(), "agent");
		const cwd = path.join(tempDir.path(), "project");
		fs.mkdirSync(path.join(agentDir, "personas"), { recursive: true });
		fs.mkdirSync(cwd, { recursive: true });
		fs.writeFileSync(
			path.join(agentDir, "personas", "catalog.yml"),
			[
				"personas:",
				"  - slug: coach",
				"    label: Session coach",
				"    prompt: coach.md",
				"    reviewMode: agent-end",
				"  - slug: critic",
				"    label: Constructive critic",
				"    prompt: critic.md",
				"    reviewMode: turn",
				"    reviewInterval: 3",
				"",
			].join("\n"),
			"utf8",
		);
		const watchdogText = [
			"advisors:",
			"  - name: Constructive critic",
			'    model: "@advisor-critic, @advisor"',
			'    instructions: "@personas/critic.md"',
			"    reviewMode: turn",
			"    reviewInterval: 3",
			"  - name: Session coach",
			'    model: "@advisor-coach, @advisor"',
			'    instructions: "@personas/coach.md"',
			"    reviewMode: agent-end",
			"",
		].join("\n");
		const watchdogPath = path.join(cwd, "WATCHDOG.yml");
		fs.writeFileSync(watchdogPath, watchdogText, "utf8");
		setAgentDir(agentDir);

		const discovered = await discoverAdvisorConfigs(cwd, agentDir);
		expect(discovered.advisors).toHaveLength(2);
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		const settings = Settings.isolated({
			"advisor.enabled": true,
			"advisor.syncBacklog": "strict",
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
		});
		settings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
		settings.setModelRole("advisor-coach", "@advisor");
		settings.setModelRole("advisor-critic", "@advisor");
		const primary = createMockModel({ provider: "anthropic", responses: [{ content: ["primary complete"] }] });
		const advisor = createMockModel({ provider: "anthropic", responses: [{ content: ["reviewed"] }] });
		session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model: primary, systemPrompt: [], tools: [] },
				streamFn: primary.stream,
			}),
			sessionManager: SessionManager.inMemory(cwd),
			settings,
			modelRegistry: new ModelRegistry(authStorage, tempDir.join("models.yml")),
			advisorTools: fixedAdvisorTools(),
			advisorConfigs: discovered.advisors,
			advisorSharedInstructions: discovered.sharedInstructions,
			advisorSharedMaxNotesPerUpdate: discovered.sharedMaxNotesPerUpdate,
			advisorStreamFn: advisor.stream,
		});

		const originalJudge = ChainJudge.prototype.judge;
		let rosterCalls = 0;
		const rosterJudge = async (
			request: JudgmentRequest<Questions>,
			options?: JudgeOptions,
		): Promise<JudgmentResult<Questions>> => {
			if (!("cadence_coach" in request.questions)) {
				return originalJudge.call(ChainJudge.prototype, request, options);
			}
			rosterCalls++;
			const boundary = boundaryOf(request);
			const answers: Record<string, Answer> = {};
			for (const id of Object.keys(request.questions)) {
				if (id === "expiry") answers[id] = choice("task-end");
				else if (id === "cadence_coach") answers[id] = choice(boundary === "final" ? "agent-end" : "none");
				else if (id.startsWith("cadence_")) answers[id] = choice("none");
				else answers[id] = choice("inherit");
			}
			return { api: "test", provider: "test", model: "test", usage: tokenUsage(0, 0), answers };
		};
		vi.spyOn(ChainJudge.prototype, "judge").mockImplementation(rosterJudge as unknown as ChainJudge["judge"]);

		await session.prompt("do the work");
		expect(rosterCalls).toBe(2);
		expect(advisor.calls).toHaveLength(1);
		expect(session.getAdvisorStatusOverview().advisors.map(entry => entry.name)).toEqual([
			"Constructive critic",
			"Session coach",
		]);
		expect(fs.readFileSync(watchdogPath, "utf8")).toBe(watchdogText);
		expect(settings.getModelRole("advisor-coach")).toBe("@advisor");
		expect(settings.getModelRole("advisor-critic")).toBe("@advisor");
	});
});

describe("advisor roster final fallback and merge windows", () => {
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
	let tempDir: TempDir | undefined;
	let authStorage: AuthStorage | undefined;
	let session: AgentSessionType | undefined;

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		authStorage?.close();
		authStorage = undefined;
		await tempDir?.remove();
		tempDir = undefined;
		if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
		__resetDirsFromEnvForTests();
	});

	async function setup(
		options: {
			advisorResponses?: MockResponse[];
			primaryResponses?: MockResponse[];
			tools?: AgentTool[];
			settings?: Record<string, unknown>;
		} = {},
	) {
		tempDir = TempDir.createSync("@pi-advisor-roster-fallback-");
		const agentDir = path.join(tempDir.path(), "agent");
		const cwd = path.join(tempDir.path(), "project");
		fs.mkdirSync(path.join(agentDir, "personas"), { recursive: true });
		fs.mkdirSync(cwd, { recursive: true });
		fs.writeFileSync(
			path.join(agentDir, "personas", "catalog.yml"),
			[
				"personas:",
				"  - slug: coach",
				"    label: Session coach",
				"    prompt: coach.md",
				"    reviewMode: agent-end",
				"  - slug: critic",
				"    label: Constructive critic",
				"    prompt: critic.md",
				"    reviewMode: turn",
				"    reviewInterval: 3",
				"  - slug: security",
				"    label: Security reviewer",
				"    prompt: security.md",
				"    reviewMode: agent-end",
				"",
			].join("\n"),
			"utf8",
		);
		const watchdogText = [
			"advisors:",
			"  - name: Constructive critic",
			'    model: "@advisor-critic, @advisor"',
			'    instructions: "@personas/critic.md"',
			"    reviewMode: turn",
			"    reviewInterval: 3",
			"  - name: Session coach",
			'    model: "@advisor-coach, @advisor"',
			'    instructions: "@personas/coach.md"',
			"    reviewMode: agent-end",
			"",
		].join("\n");
		const watchdogPath = path.join(cwd, "WATCHDOG.yml");
		fs.writeFileSync(watchdogPath, watchdogText, "utf8");
		setAgentDir(agentDir);
		const discovered = await discoverAdvisorConfigs(cwd, agentDir);
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		const settings = Settings.isolated({
			"advisor.enabled": true,
			"advisor.syncBacklog": "strict",
			"advisor.continueSeverity": "blocker",
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
			...options.settings,
		});
		settings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
		settings.setModelRole("advisor-coach", "@advisor");
		settings.setModelRole("advisor-critic", "@advisor");
		const primary = createMockModel({
			provider: "anthropic",
			responses: options.primaryResponses ?? [{ content: ["primary complete"] }],
		});
		const advisor = createMockModel({
			provider: "anthropic",
			responses: options.advisorResponses ?? [{ content: ["reviewed"] }],
		});
		session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model: primary, systemPrompt: [], tools: options.tools ?? [] },
				streamFn: primary.stream,
			}),
			sessionManager: SessionManager.inMemory(cwd),
			settings,
			modelRegistry: new ModelRegistry(authStorage, tempDir.join("models.yml")),
			advisorTools: fixedAdvisorTools(),
			advisorConfigs: discovered.advisors,
			advisorSharedInstructions: discovered.sharedInstructions,
			advisorSharedMaxNotesPerUpdate: discovered.sharedMaxNotesPerUpdate,
			advisorStreamFn: advisor.stream,
		});
		return { advisor, watchdogPath, watchdogText, settings, manual: discovered.advisors };
	}

	function installJudge(
		answerFor: (request: JudgmentRequest<Questions>, boundary: string) => Record<string, string>,
	): { calls: () => number } {
		const originalJudge = ChainJudge.prototype.judge;
		let calls = 0;
		const judge = async (
			request: JudgmentRequest<Questions>,
			options?: JudgeOptions,
		): Promise<JudgmentResult<Questions>> => {
			if (!("cadence_coach" in request.questions)) {
				return originalJudge.call(ChainJudge.prototype, request, options);
			}
			calls++;
			const answers = answerFor(request, boundaryOf(request));
			return { api: "test", provider: "test", model: "test", usage: tokenUsage(0, 0), answers: answerMap(answers) };
		};
		vi.spyOn(ChainJudge.prototype, "judge").mockImplementation(judge as unknown as ChainJudge["judge"]);
		return { calls: () => calls };
	}

	/** A coordinator backed by the real AgentSession advisor runtime, for end-to-end rewrite tests. */
	function realCoordinator(judge: Judge, manual: AdvisorConfig[]): AdvisorRosterCoordinator {
		const live = session!;
		return new AdvisorRosterCoordinator({
			settings: live.settings,
			registry: live.modelRegistry,
			sessionModel: () => live.model,
			availableModels: () => live.modelRegistry.getAvailable(),
			isEnabled: () => true,
			agentDir: () => "/nonexistent-agent-dir",
			getMessages: () => live.agent.state.messages,
			getPhases: () => [],
			getPrimaryTurnCount: () => 1,
			getManualConfigs: () => manual,
			getSharedInstructions: () => undefined,
			getSharedMaxNotesPerUpdate: () => undefined,
			applyConfigs: (configs, shared, max, options) => live.applyAdvisorConfigs(configs, shared, max, options),
			createJudge: () => judge,
			loadCatalog: async () => ({ entries: CATALOG, warnings: [] }),
		});
	}

	it("runs the real coach once over a rewritten task window when the final verdict succeeds", async () => {
		const { advisor, manual } = await setup({ advisorResponses: [{ content: ["retrospective"] }] });
		const judge = makeJudge(request =>
			rosterAnswers(request, boundaryOf(request) === "final" ? { coach: "agent-end" } : {}),
		);
		const coordinator = realCoordinator(judge, manual);
		session!.agent.replaceMessages([
			fixtureMessage({ role: "user", content: "old task", timestamp: 1 }),
			fixtureMessage({ role: "assistant", content: [{ type: "text", text: "old work" }], timestamp: 2 }),
		]);
		await coordinator.beginTask("do the work");
		session!.agent.replaceMessages([
			fixtureMessage({ role: "user", content: "do the work", timestamp: 3 }),
			fixtureMessage({ role: "assistant", content: [{ type: "text", text: "task work" }], timestamp: 4 }),
		]);
		coordinator.noteHistoryRewrite();
		expect(await coordinator.prepareFinalRoster(session!.agent.state.messages)).toBe(1);
		const count = await session!.dispatchAdvisorFinalRetrospective(
			coordinator.taskMessages(session!.agent.state.messages),
		);
		expect(count).toBe(1);
		expect(advisor.calls).toHaveLength(1);
		expect(messageTexts(advisor.calls[0]?.context.messages ?? [])).toContain("do the work");
		coordinator.endTask();
	});

	it("runs the real manual coach once over a rewritten task window when the final judge fails", async () => {
		const { advisor, manual } = await setup({ advisorResponses: [{ content: ["retrospective"] }] });
		const judge = makeJudge(request => {
			if (boundaryOf(request) === "final") throw new Error("judge down");
			return rosterAnswers(request, {});
		});
		const coordinator = realCoordinator(judge, manual);
		session!.agent.replaceMessages([
			fixtureMessage({ role: "user", content: "old task", timestamp: 1 }),
			fixtureMessage({ role: "assistant", content: [{ type: "text", text: "old work" }], timestamp: 2 }),
		]);
		await coordinator.beginTask("do the work");
		session!.agent.replaceMessages([
			fixtureMessage({ role: "user", content: "do the work", timestamp: 3 }),
			fixtureMessage({ role: "assistant", content: [{ type: "text", text: "task work" }], timestamp: 4 }),
		]);
		coordinator.noteHistoryRewrite();
		expect(await coordinator.prepareFinalRoster(session!.agent.state.messages)).toBeUndefined();
		const count = await session!.dispatchAdvisorFinalRetrospective(
			coordinator.taskMessages(session!.agent.state.messages),
		);
		expect(count).toBe(1);
		expect(advisor.calls).toHaveLength(1);
		expect(messageTexts(advisor.calls[0]?.context.messages ?? [])).toContain("do the work");
		coordinator.endTask();
	});

	it("runs the manual coach exactly once when the final judge fails after a critic-only task-start verdict", async () => {
		const { advisor } = await setup({ advisorResponses: [{ content: ["retrospective"] }] });
		const judge = installJudge((request, boundary) => {
			if (boundary === "task-start") return rosterAnswers(request, { critic: "turn-3" });
			throw new Error("final judge down");
		});
		await session!.prompt("do the work");
		expect(judge.calls()).toBe(2);
		expect(advisor.calls).toHaveLength(1);
		expect(messageTexts(advisor.calls[0]?.context.messages ?? [])).toContain("do the work");
		expect(session!.getAdvisorStatusOverview().advisors.map(entry => entry.name)).toEqual([
			"Constructive critic",
			"Session coach",
		]);
	});

	it("merges two final retrospective notes into one advisor message", async () => {
		const { advisor } = await setup({
			advisorResponses: [
				{
					content: [
						{
							type: "toolCall",
							name: "advise",
							arguments: { note: "concern one from coach", severity: "concern" },
						},
					],
				},
				{
					content: [
						{
							type: "toolCall",
							name: "advise",
							arguments: { note: "concern two from critic", severity: "concern" },
						},
					],
				},
			],
		});
		installJudge((request, boundary) =>
			boundary === "final"
				? rosterAnswers(request, { coach: "agent-end", critic: "agent-end" })
				: rosterAnswers(request, {}),
		);
		await session!.prompt("do the work");
		expect(advisor.calls).toHaveLength(2);
		const cards = session!.agent.state.messages.filter(
			message => message.role === "custom" && message.customType === "advisor",
		);
		expect(cards).toHaveLength(1);
		const merged = messageTexts(cards);
		expect(merged).toContain("concern one from coach");
		expect(merged).toContain("concern two from critic");
	});

	it("preserves a manual roster save made during a temporary roster", async () => {
		const reconfigure: AgentTool = {
			name: "reconfigure",
			label: "Reconfigure",
			description: "Apply a manual advisor roster",
			parameters: type({}),
			execute: async () => {
				session!.applyAdvisorConfigs(
					[{ name: "Reconfigured coach", model: "@advisor", reviewMode: "agent-end" }],
					undefined,
				);
				return { content: [{ type: "text", text: "ok" }], details: {} };
			},
		};
		const { advisor } = await setup({
			tools: [reconfigure],
			primaryResponses: [
				{ content: [{ type: "toolCall", name: "reconfigure", arguments: {} }] },
				{ content: ["primary complete"] },
			],
		});
		installJudge((request, boundary) => {
			if (boundary === "task-start") return rosterAnswers(request, { security: "turn-1" });
			throw new Error("final judge down");
		});
		await session!.prompt("do the work");
		expect(session!.getAdvisorStatusOverview().advisors.map(entry => entry.name)).toEqual(["Reconfigured coach"]);
		expect(advisor.calls).toHaveLength(1);
	});

	it("restores the manual roster when a cost-cap preflight refuses the run", async () => {
		const { advisor } = await setup({
			settings: { "session.maxCost": 1 },
			primaryResponses: [{ content: ["expensive"], usage: { cost: { total: 1.5 } } }],
		});
		const judge = installJudge((request, boundary) =>
			boundary === "task-start" ? rosterAnswers(request, { security: "turn-1" }) : rosterAnswers(request, {}),
		);
		await session!.prompt("first expensive task");
		expect(session!.getAdvisorStatusOverview().advisors.map(entry => entry.name)).toEqual([
			"Constructive critic",
			"Session coach",
		]);
		// The second task-start applies the temporary roster, then the cost cap
		// refuses the run before dispatch; the outer finally must restore manual.
		await session!.prompt("second task");
		expect(judge.calls()).toBe(3);
		expect(session!.getAdvisorStatusOverview().advisors.map(entry => entry.name)).toEqual([
			"Constructive critic",
			"Session coach",
		]);
		expect(advisor.calls.length).toBeLessThanOrEqual(1);
	});
});

describe("advisor roster queued follow-up tasks", () => {
	let tempDir: TempDir | undefined;
	let authStorage: AuthStorage | undefined;
	let session: AgentSessionType | undefined;
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR;

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		authStorage?.close();
		authStorage = undefined;
		await tempDir?.remove();
		tempDir = undefined;
		if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
		__resetDirsFromEnvForTests();
	});

	it("judges a queued follow-up as a new task", async () => {
		tempDir = TempDir.createSync("@pi-advisor-roster-queued-");
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		const settings = Settings.isolated({
			"advisor.enabled": false,
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
		});
		const primary = createMockModel({
			provider: "anthropic",
			responses: [{ content: ["first complete"], delayMs: 150 }, { content: ["second complete"] }],
		});
		session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model: primary, systemPrompt: [], tools: [] },
				streamFn: primary.stream,
			}),
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings,
			modelRegistry: new ModelRegistry(authStorage, tempDir.join("models.yml")),
		});
		const beginTask = vi.spyOn(AdvisorRosterCoordinator.prototype, "beginTask");
		const first = session.prompt("first task");
		await Bun.sleep(20);
		expect(session.isStreaming).toBe(true);
		await session.prompt("second task", { streamingBehavior: "followUp" });
		await first;
		await session.waitForIdle();
		expect(beginTask.mock.calls.map(call => call[0])).toEqual(["first task", "second task"]);
	});

	it("restores the manual roster when a queued follow-up is dropped before commit", async () => {
		tempDir = TempDir.createSync("@pi-advisor-roster-queued-cancel-");
		const agentDir = path.join(tempDir.path(), "agent");
		const cwd = path.join(tempDir.path(), "project");
		fs.mkdirSync(path.join(agentDir, "personas"), { recursive: true });
		fs.mkdirSync(cwd, { recursive: true });
		fs.writeFileSync(
			path.join(agentDir, "personas", "catalog.yml"),
			[
				"personas:",
				"  - slug: security",
				"    label: Security reviewer",
				"    prompt: security.md",
				"    reviewMode: agent-end",
				"",
			].join("\n"),
			"utf8",
		);
		setAgentDir(agentDir);
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		const settings = Settings.isolated({
			"advisor.enabled": true,
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
		});
		settings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
		const primary = createMockModel({
			provider: "anthropic",
			responses: [{ content: ["first complete"], delayMs: 150 }],
		});
		const advisor = createMockModel({ provider: "anthropic", responses: [{ content: ["reviewed"] }] });
		const manual: AdvisorConfig[] = [
			{ name: "Manual critic", model: "@advisor", reviewMode: "turn", reviewInterval: 3 },
		];
		session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model: primary, systemPrompt: [], tools: [] },
				streamFn: primary.stream,
			}),
			sessionManager: SessionManager.inMemory(cwd),
			settings,
			modelRegistry: new ModelRegistry(authStorage, tempDir.join("models.yml")),
			advisorTools: fixedAdvisorTools(),
			advisorConfigs: manual,
			advisorStreamFn: advisor.stream,
		});

		let rosterCalls = 0;
		const originalJudge = ChainJudge.prototype.judge;
		vi.spyOn(ChainJudge.prototype, "judge").mockImplementation((async (
			request: JudgmentRequest<Questions>,
			options?: JudgeOptions,
		) => {
			if (!("cadence_security" in request.questions)) {
				return originalJudge.call(ChainJudge.prototype, request, options);
			}
			rosterCalls++;
			const boundary = boundaryOf(request);
			const labels: Record<string, string> = {};
			for (const id of Object.keys(request.questions)) {
				if (id === "expiry") labels[id] = "task-end";
				else if (id === "cadence_security") labels[id] = boundary === "final" ? "none" : "agent-end";
				else labels[id] = "inherit";
			}
			return {
				api: "test",
				provider: "test",
				model: "test",
				usage: tokenUsage(0, 0),
				answers: answerMap(labels),
			};
		}) as unknown as ChainJudge["judge"]);

		const prepare = session.agent.prepareQueuedMessages;
		if (!prepare) throw new Error("Session queue preparation was not installed");
		const preparationStarted = Promise.withResolvers<void>();
		const releasePreparation = Promise.withResolvers<void>();
		session.agent.prepareQueuedMessages = async (messages, signal, queue) => {
			const pending = await prepare(messages, signal, queue);
			preparationStarted.resolve();
			await releasePreparation.promise;
			return pending;
		};

		const firstModelCall = Promise.withResolvers<void>();
		session.agent.addBeforeModelCallHook(() => firstModelCall.resolve());
		const first = session.prompt("first task");
		await firstModelCall.promise;
		expect(session.isStreaming).toBe(true);
		await session.prompt("dropped task", { streamingBehavior: "followUp" });
		await preparationStarted.promise;
		expect(session.getAdvisorStatusOverview().advisors.map(entry => entry.name)).toEqual(["Security reviewer"]);

		session.agent.replaceQueue("followUp", []);
		releasePreparation.resolve();
		await first;
		await session.waitForIdle();

		expect(rosterCalls).toBe(3);
		expect(advisor.calls).toHaveLength(0);
		expect(session.getAdvisorStatusOverview().advisors.map(entry => entry.name)).toEqual(["Manual critic"]);
	});

	it("restores the manual roster when a committed queued follow-up is discarded before delivery", async () => {
		tempDir = TempDir.createSync("@pi-advisor-roster-queued-discard-");
		const agentDir = path.join(tempDir.path(), "agent");
		const cwd = path.join(tempDir.path(), "project");
		fs.mkdirSync(path.join(agentDir, "personas"), { recursive: true });
		fs.mkdirSync(cwd, { recursive: true });
		fs.writeFileSync(
			path.join(agentDir, "personas", "catalog.yml"),
			["personas:", "  - slug: security", "    label: Security reviewer", "    prompt: security.md", ""].join("\n"),
			"utf8",
		);
		setAgentDir(agentDir);
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		const settings = Settings.isolated({
			"advisor.enabled": true,
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
		});
		settings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
		const primary = createMockModel({ provider: "anthropic", responses: [{ content: ["done"] }] });
		const advisor = createMockModel({ provider: "anthropic", responses: [{ content: ["reviewed"] }] });
		session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model: primary, systemPrompt: [], tools: [] },
				streamFn: primary.stream,
			}),
			sessionManager: SessionManager.inMemory(cwd),
			settings,
			modelRegistry: new ModelRegistry(authStorage, tempDir.join("models.yml")),
			advisorTools: fixedAdvisorTools(),
			advisorConfigs: [{ name: "Manual critic", model: "@advisor", reviewMode: "turn", reviewInterval: 3 }],
			advisorStreamFn: advisor.stream,
		});
		vi.spyOn(ChainJudge.prototype, "judge").mockImplementation((async (request: JudgmentRequest<Questions>) => {
			const labels: Record<string, string> = {};
			for (const id of Object.keys(request.questions)) {
				labels[id] = id === "expiry" ? "task-end" : id === "cadence_security" ? "agent-end" : "inherit";
			}
			return { api: "test", provider: "test", model: "test", usage: tokenUsage(0, 0), answers: answerMap(labels) };
		}) as unknown as ChainJudge["judge"]);

		const prepare = session.agent.prepareQueuedMessages;
		if (!prepare) throw new Error("Session queue preparation was not installed");
		const queued: AgentMessage = {
			role: "user",
			content: [{ type: "text", text: "queued task" }],
			timestamp: Date.now(),
		};
		const preparation = await prepare([queued], new AbortController().signal, "followUp");
		if (!preparation) throw new Error("Queued follow-up produced no preparation");
		expect(preparation.commit()).toBeDefined();
		expect(session.getAdvisorStatusOverview().advisors.map(entry => entry.name)).toEqual(["Security reviewer"]);

		// Agent-core discards a committed delivery it withdraws or requeues before sending it.
		preparation.discard?.();

		expect(session.getAdvisorStatusOverview().advisors.map(entry => entry.name)).toEqual(["Manual critic"]);
		expect(advisor.calls).toHaveLength(0);
	});
});
