import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { Effort } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import * as autoThinkingClassifier from "@oh-my-pi/pi-coding-agent/auto-thinking/classifier";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SKILL_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { thinkingLevelWord } from "@oh-my-pi/pi-tui/status-line/segments";
import { AUTO_THINKING, clampAutoThinkingEffort, resolveProvisionalAutoLevel } from "@oh-my-pi/pi-tui/thinking";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";

import { cfgDefaultThinkingLevel, cfgRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/settings";

describe("AgentSession role model thinking behavior", () => {
	let tempDir: TempDir;
	let fixtureDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession;
	let sessionSettings: Settings;

	beforeAll(async () => {
		fixtureDir = TempDir.createSync("@pi-role-thinking-fixture-");
		authStorage = await AuthStorage.create(path.join(fixtureDir.path(), "testauth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		authStorage.keys.setRuntime("openai", "test-key");
		modelRegistry = new ModelRegistry(authStorage, path.join(fixtureDir.path(), "models.yml"));
	});

	beforeEach(() => {
		tempDir = TempDir.createSync("@pi-role-thinking-");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		if (session) {
			await session.dispose();
		}
		tempDir.removeSync();
	});

	afterAll(() => {
		authStorage.close();
		fixtureDir.removeSync();
	});

	function getAnthropicModelOrThrow(id: string) {
		const model = getBundledModel("anthropic", id);
		if (!model) throw new Error(`Expected anthropic model ${id} to exist`);
		return model;
	}

	async function createSession(options: {
		initialModelId: string;
		initialThinkingLevel: Effort;
		modelRoles: Record<string, string>;
		fallbackChains?: Record<string, string[]>;
		runtimeApiKeys?: Record<string, string>;
	}) {
		const model = getAnthropicModelOrThrow(options.initialModelId);
		const agent = new Agent({
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
				thinkingLevel: options.initialThinkingLevel,
			},
		});
		authStorage.keys.setRuntime("anthropic", "test-key");
		const runtimeApiKeys = options.runtimeApiKeys ?? {};
		for (const provider in runtimeApiKeys) {
			authStorage.keys.setRuntime(provider, runtimeApiKeys[provider]);
		}

		sessionSettings = Settings.isolated();
		for (const [role, modelRoleValue] of Object.entries(options.modelRoles)) {
			sessionSettings.setModelRole(role, modelRoleValue);
		}
		if (options.fallbackChains) cfgRetryFallbackChains.override(sessionSettings, options.fallbackChains);
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: sessionSettings,
			modelRegistry,
		});
	}

	it("re-applies explicit fallback thinking each time that entry is walked", async () => {
		const defaultModel = getAnthropicModelOrThrow("claude-sonnet-4-5");
		const slowModel = getAnthropicModelOrThrow("claude-sonnet-4-6");

		await createSession({
			initialModelId: defaultModel.id,
			initialThinkingLevel: Effort.High,
			modelRoles: { default: `${defaultModel.provider}/${defaultModel.id}` },
			fallbackChains: { default: [`${slowModel.provider}/${slowModel.id}:off`] },
		});

		const firstSwitch = await session.cycleRoleChain("forward");
		expect(firstSwitch?.models[firstSwitch.currentIndex]?.model.id).toBe(slowModel.id);
		expect(firstSwitch?.thinkingLevel).toBe("off");
		expect(session.thinkingLevel).toBe("off");

		session.setThinkingLevel(Effort.High);
		expect(session.thinkingLevel).toBe(Effort.High);

		const secondSwitch = await session.cycleRoleChain("forward");
		expect(secondSwitch?.models[secondSwitch.currentIndex]?.model.id).toBe(defaultModel.id);
		expect(session.thinkingLevel).toBe(Effort.High);

		const thirdSwitch = await session.cycleRoleChain("forward");
		expect(thirdSwitch?.models[thirdSwitch.currentIndex]?.model.id).toBe(slowModel.id);
		expect(thirdSwitch?.thinkingLevel).toBe("off");
		expect(session.thinkingLevel).toBe("off");
	});

	it("activates auto thinking when walking into a fallback whose value carries an explicit :auto suffix", async () => {
		const defaultModel = getAnthropicModelOrThrow("claude-sonnet-4-5");
		const smolModel = getAnthropicModelOrThrow("claude-sonnet-4-6");

		await createSession({
			initialModelId: defaultModel.id,
			initialThinkingLevel: Effort.High,
			modelRoles: { default: `${defaultModel.provider}/${defaultModel.id}` },
			fallbackChains: { default: [`${smolModel.provider}/${smolModel.id}:auto`] },
		});

		const toSmol = await session.cycleRoleChain("forward");
		expect(toSmol?.models[toSmol.currentIndex]?.model.id).toBe(smolModel.id);
		expect(session.configuredThinkingLevel()).toBe(AUTO_THINKING);
	});

	it("preserves current thinking when walking onto an entry without a suffix", async () => {
		const defaultModel = getAnthropicModelOrThrow("claude-sonnet-4-5");
		const slowModel = getAnthropicModelOrThrow("claude-sonnet-4-6");

		await createSession({
			initialModelId: defaultModel.id,
			initialThinkingLevel: Effort.Low,
			modelRoles: { default: `${defaultModel.provider}/${defaultModel.id}` },
			fallbackChains: { default: [`${slowModel.provider}/${slowModel.id}:high`] },
		});

		const toSlow = await session.cycleRoleChain("forward");
		expect(toSlow?.models[toSlow.currentIndex]?.model.id).toBe(slowModel.id);
		expect(toSlow?.thinkingLevel).toBe(Effort.High);
		expect(session.thinkingLevel).toBe(Effort.High);

		// `medium` is supported on both ladders (4-6 dropped `minimal`), so the
		// selection survives the walk unclamped.
		session.setThinkingLevel(Effort.Medium);
		expect(session.thinkingLevel).toBe(Effort.Medium);

		const toDefault = await session.cycleRoleChain("forward");
		expect(toDefault?.models[toDefault.currentIndex]?.model.id).toBe(defaultModel.id);
		expect(toDefault?.thinkingLevel).toBe(Effort.Medium);
		expect(session.thinkingLevel).toBe(Effort.Medium);
	});

	it("applies each walked fallback's own thinking level across a multi-entry chain", async () => {
		const defaultModel = getAnthropicModelOrThrow("claude-sonnet-4-5");
		const smolModel = getAnthropicModelOrThrow("claude-sonnet-4-6");
		const slowPlanModel = getAnthropicModelOrThrow("claude-opus-4-5");

		await createSession({
			initialModelId: defaultModel.id,
			initialThinkingLevel: Effort.Medium,
			modelRoles: { default: `${defaultModel.provider}/${defaultModel.id}` },
			fallbackChains: {
				default: [
					`${smolModel.provider}/${smolModel.id}:low`,
					`${slowPlanModel.provider}/${slowPlanModel.id}:high`,
				],
			},
		});

		const toSmol = await session.cycleRoleChain("forward");
		expect(toSmol?.models[toSmol.currentIndex]?.model.id).toBe(smolModel.id);
		expect(toSmol?.thinkingLevel).toBe(Effort.Low);
		expect(session.thinkingLevel).toBe(Effort.Low);

		const toSlow = await session.cycleRoleChain("forward");
		expect(toSlow?.models[toSlow.currentIndex]?.model.id).toBe(slowPlanModel.id);
		expect(toSlow?.thinkingLevel).toBe(Effort.High);
		expect(session.thinkingLevel).toBe(Effort.High);
	});

	it("walks a three-entry chain forward through both fallbacks and wraps to the primary, without persisting", async () => {
		const primary = getAnthropicModelOrThrow("claude-sonnet-4-5");
		const fb1 = getAnthropicModelOrThrow("claude-sonnet-4-6");
		const fb2 = getAnthropicModelOrThrow("claude-opus-4-5");

		await createSession({
			initialModelId: primary.id,
			initialThinkingLevel: Effort.High,
			modelRoles: { default: `${primary.provider}/${primary.id}` },
			fallbackChains: { default: [`${fb1.provider}/${fb1.id}`, `${fb2.provider}/${fb2.id}`] },
		});

		const step1 = await session.cycleRoleChain("forward");
		expect(step1?.models.map(entry => entry.model.id)).toEqual([primary.id, fb1.id, fb2.id]);
		expect(step1?.models[step1.currentIndex]?.model.id).toBe(fb1.id);
		expect(session.model?.id).toBe(fb1.id);

		const step2 = await session.cycleRoleChain("forward");
		expect(step2?.models[step2.currentIndex]?.model.id).toBe(fb2.id);
		expect(session.model?.id).toBe(fb2.id);

		const step3 = await session.cycleRoleChain("forward");
		expect(step3?.models[step3.currentIndex]?.model.id).toBe(primary.id);
		expect(session.model?.id).toBe(primary.id);

		// Session-only: the configured default role is untouched by the walk.
		expect(sessionSettings.getModelRole("default")).toBe(`${primary.provider}/${primary.id}`);
	});

	it("walks a three-entry chain backward from the primary to the last fallback", async () => {
		const primary = getAnthropicModelOrThrow("claude-sonnet-4-5");
		const fb1 = getAnthropicModelOrThrow("claude-sonnet-4-6");
		const fb2 = getAnthropicModelOrThrow("claude-opus-4-5");

		await createSession({
			initialModelId: primary.id,
			initialThinkingLevel: Effort.High,
			modelRoles: { default: `${primary.provider}/${primary.id}` },
			fallbackChains: { default: [`${fb1.provider}/${fb1.id}`, `${fb2.provider}/${fb2.id}`] },
		});

		const step1 = await session.cycleRoleChain("backward");
		expect(step1?.models[step1.currentIndex]?.model.id).toBe(fb2.id);
		expect(session.model?.id).toBe(fb2.id);

		const step2 = await session.cycleRoleChain("backward");
		expect(step2?.models[step2.currentIndex]?.model.id).toBe(fb1.id);
		expect(session.model?.id).toBe(fb1.id);

		const step3 = await session.cycleRoleChain("backward");
		expect(step3?.models[step3.currentIndex]?.model.id).toBe(primary.id);
		expect(session.model?.id).toBe(primary.id);
	});
	it("skips failed candidates in direction and lands on the next working fallback", async () => {
		const primary = getAnthropicModelOrThrow("claude-sonnet-4-5");
		const bad = getAnthropicModelOrThrow("claude-sonnet-4-6");
		const good = getAnthropicModelOrThrow("claude-opus-4-5");

		await createSession({
			initialModelId: primary.id,
			initialThinkingLevel: Effort.High,
			modelRoles: { default: `${primary.provider}/${primary.id}` },
			fallbackChains: { default: [`${bad.provider}/${bad.id}`, `${good.provider}/${good.id}`] },
		});
		vi.spyOn(modelRegistry, "hasConfiguredAuth").mockImplementation(model => model.id !== bad.id);

		const result = await session.cycleRoleChain("forward");

		expect(result?.models[result.currentIndex]?.model.id).toBe(good.id);
		expect(session.model?.id).toBe(good.id);
	});

	it("surfaces the last failed candidate after trying each switch target once", async () => {
		const primary = getAnthropicModelOrThrow("claude-sonnet-4-5");
		const bad = getAnthropicModelOrThrow("claude-sonnet-4-6");
		const good = getAnthropicModelOrThrow("claude-opus-4-5");

		await createSession({
			initialModelId: primary.id,
			initialThinkingLevel: Effort.High,
			modelRoles: { default: `${primary.provider}/${primary.id}` },
			fallbackChains: { default: [`${bad.provider}/${bad.id}`, `${good.provider}/${good.id}`] },
		});
		const refreshSpy = vi.spyOn(modelRegistry, "refreshSelectedModelMetadata").mockImplementation(async model => {
			if (model.id === bad.id) throw new Error("bad candidate failed");
			if (model.id === good.id) throw new Error("good candidate failed");
			return model;
		});

		await expect(session.cycleRoleChain("forward")).rejects.toThrow("good candidate failed");
		expect(refreshSpy.mock.calls.map(([model]) => model.id)).toEqual([bad.id, good.id]);
		expect(session.model?.id).toBe(primary.id);
	});


	it("skips chain entries that do not resolve to a model", async () => {
		const primary = getAnthropicModelOrThrow("claude-sonnet-4-5");
		const fb = getAnthropicModelOrThrow("claude-sonnet-4-6");

		await createSession({
			initialModelId: primary.id,
			initialThinkingLevel: Effort.High,
			modelRoles: { default: `${primary.provider}/${primary.id}` },
			fallbackChains: {
				default: [`${primary.provider}/no-such-model-anywhere`, `${fb.provider}/${fb.id}`],
			},
		});

		const step1 = await session.cycleRoleChain("forward");
		expect(step1?.models.map(entry => entry.model.id)).toEqual([primary.id, fb.id]);
		expect(step1?.models[step1.currentIndex]?.model.id).toBe(fb.id);
		expect(session.model?.id).toBe(fb.id);
	});

	it("starts an unconfigured default role from the session's current model", async () => {
		const current = getAnthropicModelOrThrow("claude-sonnet-4-5");
		const slow = getAnthropicModelOrThrow("claude-sonnet-4-6");

		await createSession({
			initialModelId: current.id,
			initialThinkingLevel: Effort.High,
			modelRoles: {},
			fallbackChains: { default: [`${slow.provider}/${slow.id}`] },
		});

		const result = await session.cycleRoleChain("forward");
		expect(result?.role).toBe("default");
		expect(result?.models.map(entry => entry.model.id)).toEqual([current.id, slow.id]);
		expect(result?.currentIndex).toBe(1);
		expect(session.model?.id).toBe(slow.id);
		expect(sessionSettings.getModelRole("default")).toBeUndefined();
	});

	it("reports a one-entry default chain when no fallbacks are configured", async () => {
		const current = getAnthropicModelOrThrow("claude-sonnet-4-5");

		await createSession({
			initialModelId: current.id,
			initialThinkingLevel: Effort.High,
			modelRoles: {},
		});

		const result = await session.cycleRoleChain("forward");
		expect(result?.models.map(entry => entry.model.id)).toEqual([current.id]);
		expect(session.model?.id).toBe(current.id);
	});

	it("preserves explicit role thinking when updating default model despite unresolved previous model", async () => {
		const defaultModel = getAnthropicModelOrThrow("claude-sonnet-4-5");
		const slowModel = getAnthropicModelOrThrow("claude-sonnet-4-6");

		await createSession({
			initialModelId: defaultModel.id,
			initialThinkingLevel: Effort.High,
			modelRoles: {
				default: "anthropic/nonexistent-model:off",
			},
		});

		await session.setModel(slowModel, "default", { persist: true });

		expect(sessionSettings.getModelRole("default")).toBe(`${slowModel.provider}/${slowModel.id}:off`);
	});

	it.each([
		{ selector: "a:max", id: "a:max", available: true },
		{ selector: "a:max", id: "a:max", available: false },
		{ selector: "A:max", id: "a:max", available: true },
		{ selector: "A:auto", id: "a:auto", available: false },
	])("does not inherit literal effort from $selector (available=$available)", async ({ selector, id, available }) => {
		const defaultModel = getAnthropicModelOrThrow("claude-sonnet-4-5");
		const nextModel = getAnthropicModelOrThrow("claude-sonnet-4-6");
		const literalModel = { ...defaultModel, id };

		await createSession({
			initialModelId: defaultModel.id,
			initialThinkingLevel: Effort.High,
			modelRoles: { default: selector },
		});
		const allModels = modelRegistry.getAll("all");
		vi.spyOn(modelRegistry, "getAll").mockReturnValue([...allModels, literalModel]);
		if (available) {
			const availableModels = modelRegistry.getAvailable();
			vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([...availableModels, literalModel]);
		}

		await session.setModel(nextModel, "default", { persist: true });

		expect(sessionSettings.getModelRole("default")).toBe(`${nextModel.provider}/${nextModel.id}`);
	});

	it("clamps unsupported selections from model metadata", async () => {
		const model = getAnthropicModelOrThrow("claude-sonnet-4-6");
		const agent = new Agent({
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
				thinkingLevel: undefined,
			},
		});
		authStorage.keys.setRuntime("anthropic", "test-key");

		sessionSettings = Settings.isolated();
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: sessionSettings,
			modelRegistry,
		});

		session.setThinkingLevel(Effort.XHigh);
		expect(session.thinkingLevel).toBe(Effort.High);
		expect(session.getAvailableThinkingLevels()).not.toContain("xhigh");
	});

	it("clamps max selections down to the ladder ceiling on models without a max tier", async () => {
		// Budget-mode sonnet-4-5 tops out at xhigh; a max request must clamp down.
		const model = getAnthropicModelOrThrow("claude-sonnet-4-5");
		const agent = new Agent({
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
				thinkingLevel: undefined,
			},
		});
		authStorage.keys.setRuntime("anthropic", "test-key");

		sessionSettings = Settings.isolated();
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: sessionSettings,
			modelRegistry,
		});

		session.setThinkingLevel(Effort.Max);
		expect(session.thinkingLevel).toBe(Effort.XHigh);
		expect(session.getAvailableThinkingLevels()).not.toContain("max");
	});

	it("carries the session effort to an unknown model and offers auto before capability discovery", async () => {
		await createSession({
			initialModelId: "claude-sonnet-4-5",
			initialThinkingLevel: Effort.High,
			modelRoles: {},
		});
		const model = buildModel({
			id: "unlisted-reasoner",
			name: "Unlisted Reasoner",
			api: "openai-completions",
			provider: "custom-thinking",
			baseUrl: "https://custom.example/v1",
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 8192,
		});
		authStorage.keys.setRuntime(model.provider, "test-key");
		session.setThinkingLevel(Effort.High);

		await session.setModel(model);
		expect(model.thinking?.unverified).toBe(true);
		expect(session.thinkingLevel).toBe(Effort.High);
		expect(session.agent.state.thinkingLevel).toBe(Effort.High);
		expect(session.getAvailableEffortSelectors()).toEqual(["off", AUTO_THINKING, ...THINKING_EFFORTS]);

		vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined);
		vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.Medium);
		session.setThinkingLevel(AUTO_THINKING);
		expect(session.thinkingLevel).toBe(Effort.High);
		await session.prompt("Implement a focused parser fix");
		expect(session.configuredThinkingLevel()).toBe(AUTO_THINKING);
		expect(session.thinkingLevel).toBe(Effort.Medium);
		expect(session.agent.state.thinkingLevel).toBe(Effort.Medium);
	});

	it("cycles through off and auto before returning to effort levels", async () => {
		const model = getAnthropicModelOrThrow("claude-sonnet-4-5");

		const agent = new Agent({
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
				thinkingLevel: Effort.High,
			},
		});
		authStorage.keys.setRuntime("anthropic", "test-key");

		sessionSettings = Settings.isolated();
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: sessionSettings,
			modelRegistry,
		});

		expect(session.cycleThinkingLevel()).toBe("off");
		expect(session.thinkingLevel).toBe("off");
		expect(agent.state.disableReasoning).toBe(true);
		expect(session.cycleThinkingLevel()).toBe(AUTO_THINKING);
		expect(session.configuredThinkingLevel()).toBe(AUTO_THINKING);
		expect(session.thinkingLevel).toBe(resolveProvisionalAutoLevel(model));
		expect(agent.state.disableReasoning).toBe(false);
		const autoReceipt = session.sessionManager
			.getEntries()
			.filter(entry => entry.type === "thinking_level_change")
			.at(-1);
		expect(autoReceipt).toMatchObject({
			thinkingLevel: resolveProvisionalAutoLevel(model),
			configured: AUTO_THINKING,
		});
		const autoReceiptCount = session.sessionManager
			.getEntries()
			.filter(entry => entry.type === "thinking_level_change").length;
		session.setThinkingLevel(AUTO_THINKING);
		expect(session.sessionManager.getEntries().filter(entry => entry.type === "thinking_level_change")).toHaveLength(
			autoReceiptCount,
		);
		expect(session.cycleThinkingLevel()).toBe(Effort.Minimal);
		expect(session.thinkingLevel).toBe(Effort.Minimal);
	});

	it("cycles through max as the final tier on a max-capable model", async () => {
		const model = getAnthropicModelOrThrow("claude-opus-4-7");
		const agent = new Agent({
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
				thinkingLevel: Effort.XHigh,
			},
		});
		authStorage.keys.setRuntime("anthropic", "test-key");

		sessionSettings = Settings.isolated();
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: sessionSettings,
			modelRegistry,
		});

		const available = session.getAvailableThinkingLevels();
		expect(available.at(-1)).toBe(Effort.Max);

		session.setThinkingLevel(Effort.XHigh);
		expect(session.cycleThinkingLevel()).toBe(Effort.Max);
		expect(session.thinkingLevel).toBe(Effort.Max);
		// max is the last tier: the wheel wraps back to off.
		expect(session.cycleThinkingLevel()).toBe("off");
	});

	it("keeps auto configured while applying the classifier result as the effective level", async () => {
		const model = getAnthropicModelOrThrow("claude-sonnet-4-5");
		await createSession({
			initialModelId: model.id,
			initialThinkingLevel: Effort.High,
			modelRoles: { default: `${model.provider}/${model.id}` },
		});
		const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined);
		const classifierSpy = vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.Medium);

		session.setThinkingLevel(AUTO_THINKING);
		expect(session.configuredThinkingLevel()).toBe(AUTO_THINKING);
		expect(session.autoResolvedThinkingLevel()).toBeUndefined();

		await session.prompt("Implement a focused parser fix");

		expect(classifierSpy).toHaveBeenCalledTimes(1);
		expect(promptSpy).toHaveBeenCalledTimes(1);
		expect(session.configuredThinkingLevel()).toBe(AUTO_THINKING);
		expect(session.thinkingLevel).toBe(Effort.Medium);
		expect(session.autoResolvedThinkingLevel()).toBe(Effort.Medium);
		expect(session.agent.state.thinkingLevel).toBe(Effort.Medium);
	});

	it("does not record late classifier usage in a replacement session after abort", async () => {
		const model = getAnthropicModelOrThrow("claude-sonnet-4-5");
		await createSession({
			initialModelId: model.id,
			initialThinkingLevel: Effort.High,
			modelRoles: { default: `${model.provider}/${model.id}` },
		});
		vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined);
		const classifierStarted = Promise.withResolvers<void>();
		const releaseClassifier = Promise.withResolvers<void>();
		vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockImplementation(async (_prompt, options) => {
			classifierStarted.resolve();
			await releaseClassifier.promise;
			options.onUsage?.({
				purpose: "auto-thinking",
				role: "smol",
				api: model.api,
				provider: model.provider,
				model: model.id,
				stopReason: "stop",
				usage: {
					input: 3,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 4,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			});
			return Effort.Low;
		});

		session.setThinkingLevel(AUTO_THINKING);
		const prompt = session.prompt("Classify this turn");
		await classifierStarted.promise;
		await session.abort();
		await session.newSession();
		releaseClassifier.resolve();
		await prompt;

		expect(session.sessionManager.getEntries().some(entry => entry.type === "model_usage")).toBe(false);
	});

	it("classifies a user-invoked /skill turn under auto (resolves concrete effort)", async () => {
		const model = getAnthropicModelOrThrow("claude-sonnet-4-5");
		await createSession({
			initialModelId: model.id,
			initialThinkingLevel: Effort.High,
			modelRoles: { default: `${model.provider}/${model.id}` },
		});
		const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined);
		const classifierSpy = vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.Medium);

		session.setThinkingLevel(AUTO_THINKING);
		expect(session.autoResolvedThinkingLevel()).toBeUndefined();

		// A /skill:<name> invocation reaches the session as a user-attributed
		// custom message, not a `user` role. It is still a real user turn.
		await session.promptCustomMessage({
			customType: SKILL_PROMPT_MESSAGE_TYPE,
			content: "Expanded SKILL.md body: implement the focused parser fix",
			display: true,
			details: { name: "implement", path: "/skills/implement/SKILL.md", args: "the parser" },
			attribution: "user",
		});

		expect(classifierSpy).toHaveBeenCalledTimes(1);
		expect(classifierSpy.mock.calls[0]?.[0]?.request).toContain("implement the focused parser fix");
		expect(promptSpy).toHaveBeenCalledTimes(1);
		expect(session.configuredThinkingLevel()).toBe(AUTO_THINKING);
		expect(session.thinkingLevel).toBe(Effort.Medium);
		expect(session.autoResolvedThinkingLevel()).toBe(Effort.Medium);
		expect(session.agent.state.thinkingLevel).toBe(Effort.Medium);
	});

	it("does not classify an agent-originated skill custom message under auto", async () => {
		const model = getAnthropicModelOrThrow("claude-sonnet-4-5");
		await createSession({
			initialModelId: model.id,
			initialThinkingLevel: Effort.High,
			modelRoles: { default: `${model.provider}/${model.id}` },
		});
		vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined);
		const classifierSpy = vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.Medium);

		session.setThinkingLevel(AUTO_THINKING);

		// Autoloaded / agent-originated skill injections must stay excluded.
		await session.promptCustomMessage({
			customType: SKILL_PROMPT_MESSAGE_TYPE,
			content: "Autoloaded skill body",
			display: false,
			details: { name: "autoload", path: "/skills/autoload/SKILL.md" },
			attribution: "agent",
		});

		expect(classifierSpy).not.toHaveBeenCalled();
		expect(session.autoResolvedThinkingLevel()).toBeUndefined();
	});

	it("keeps auto active on resume (pending until the next turn reclassifies)", async () => {
		const model = getAnthropicModelOrThrow("claude-sonnet-4-5");
		const agent = new Agent({
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
				thinkingLevel: resolveProvisionalAutoLevel(model),
			},
		});
		authStorage.keys.setRuntime("anthropic", "test-key");
		const sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
		sessionSettings = Settings.isolated();
		cfgDefaultThinkingLevel.set(sessionSettings, AUTO_THINKING);
		session = new AgentSession({
			agent,
			sessionManager,
			settings: sessionSettings,
			modelRegistry,
			thinkingLevel: AUTO_THINKING,
		});
		vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined);
		vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.Medium);

		await session.prompt("Implement a focused parser fix");

		expect(session.isAutoThinking).toBe(true);
		expect(session.sessionManager.buildSessionContext().thinkingLevel).toBe(Effort.Medium);
		session.sessionManager.appendMessage(createAssistantMessage("done"));

		const sessionFile = session.sessionFile;
		expect(sessionFile).toBeDefined();
		await session.sessionManager.flush();

		expect(await session.switchSession(sessionFile!)).toBe(true);
		expect(session.isAutoThinking).toBe(true);
		expect(session.configuredThinkingLevel()).toBe(AUTO_THINKING);
		// Resumes in auto and pending — not frozen to the last resolved level, and
		// not pre-seeded; the next user turn reclassifies.
		expect(session.autoResolvedThinkingLevel()).toBeUndefined();
	});

	it("keeps a manual concrete pin (not auto) on resume even when the global default is auto", async () => {
		const model = getAnthropicModelOrThrow("claude-sonnet-4-5");
		const agent = new Agent({
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
				thinkingLevel: resolveProvisionalAutoLevel(model),
			},
		});
		authStorage.keys.setRuntime("anthropic", "test-key");
		const sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
		sessionSettings = Settings.isolated();
		cfgDefaultThinkingLevel.set(sessionSettings, AUTO_THINKING);
		session = new AgentSession({
			agent,
			sessionManager,
			settings: sessionSettings,
			modelRegistry,
			thinkingLevel: AUTO_THINKING,
		});
		vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined);
		const classifierSpy = vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.Medium);

		// User pins a concrete level mid-session; it must survive resume as-is and
		// must not be reinterpreted as `auto` just because the global default is auto.
		session.setThinkingLevel(Effort.Low);
		expect(session.isAutoThinking).toBe(false);
		await session.prompt("Pinned concrete turn");
		expect(classifierSpy).not.toHaveBeenCalled();
		session.sessionManager.appendMessage(createAssistantMessage("done"));

		const sessionFile = session.sessionFile;
		expect(sessionFile).toBeDefined();
		await session.sessionManager.flush();

		expect(await session.switchSession(sessionFile!)).toBe(true);
		expect(session.isAutoThinking).toBe(false);
		expect(session.configuredThinkingLevel()).toBe(Effort.Low);
		expect(session.thinkingLevel).toBe(Effort.Low);
	});

	it("persists a concrete pin that matches the auto-resolved effort so resume stays concrete", async () => {
		const model = getAnthropicModelOrThrow("claude-sonnet-4-5");
		const agent = new Agent({
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
				thinkingLevel: resolveProvisionalAutoLevel(model),
			},
		});
		authStorage.keys.setRuntime("anthropic", "test-key");
		const sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
		sessionSettings = Settings.isolated();
		cfgDefaultThinkingLevel.set(sessionSettings, AUTO_THINKING);
		session = new AgentSession({
			agent,
			sessionManager,
			settings: sessionSettings,
			modelRegistry,
			thinkingLevel: AUTO_THINKING,
		});
		vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined);
		vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.Medium);

		// Auto resolves to medium.
		await session.prompt("Implement a focused parser fix");
		expect(session.autoResolvedThinkingLevel()).toBe(Effort.Medium);

		// User then pins the *same* effort: selector changes auto -> medium even though
		// the effort is unchanged, so it must persist as a concrete pin (entry +
		// defaultThinkingLevel), not silently stay `configured: "auto"`.
		session.setThinkingLevel(Effort.Medium, true);
		expect(session.isAutoThinking).toBe(false);
		expect(cfgDefaultThinkingLevel.get(sessionSettings)).toBe(Effort.Medium);
		session.sessionManager.appendMessage(createAssistantMessage("done"));

		const sessionFile = session.sessionFile;
		expect(sessionFile).toBeDefined();
		await session.sessionManager.flush();

		expect(await session.switchSession(sessionFile!)).toBe(true);
		expect(session.isAutoThinking).toBe(false);
		expect(session.configuredThinkingLevel()).toBe(Effort.Medium);
	});

	it("falls back to a concrete auto level when classification fails", async () => {
		const model = getAnthropicModelOrThrow("claude-sonnet-4-5");
		await createSession({
			initialModelId: model.id,
			initialThinkingLevel: Effort.High,
			modelRoles: { default: `${model.provider}/${model.id}` },
		});
		vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined);
		vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockRejectedValue(new Error("classifier down"));

		session.setThinkingLevel(AUTO_THINKING);
		const fallback = resolveProvisionalAutoLevel(model);
		await session.prompt("Investigate a regression");

		expect(session.configuredThinkingLevel()).toBe(AUTO_THINKING);
		expect(session.thinkingLevel).toBe(fallback);
		expect(session.autoResolvedThinkingLevel()).toBe(fallback);
		expect(session.agent.state.thinkingLevel).toBe(fallback);
		expect(session.sessionManager.getEntries().filter(entry => entry.type === "thinking_level_change")).toHaveLength(
			1,
		);
	});

	it("preserves the resolved auto level when a later classification fails", async () => {
		const model = getAnthropicModelOrThrow("claude-sonnet-4-5");
		await createSession({
			initialModelId: model.id,
			initialThinkingLevel: Effort.High,
			modelRoles: { default: `${model.provider}/${model.id}` },
		});
		vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined);
		vi.spyOn(autoThinkingClassifier, "classifyDifficulty")
			.mockResolvedValueOnce(Effort.Low)
			.mockRejectedValueOnce(new Error("classifier down"));

		session.setThinkingLevel(AUTO_THINKING);
		await session.prompt("Handle a straightforward update");
		const receiptCount = session.sessionManager
			.getEntries()
			.filter(entry => entry.type === "thinking_level_change").length;
		await session.prompt("Investigate another update");

		expect(session.configuredThinkingLevel()).toBe(AUTO_THINKING);
		expect(session.thinkingLevel).toBe(Effort.Low);
		expect(session.autoResolvedThinkingLevel()).toBe(Effort.Low);
		expect(session.agent.state.thinkingLevel).toBe(Effort.Low);
		expect(session.sessionManager.getEntries().filter(entry => entry.type === "thinking_level_change")).toHaveLength(
			receiptCount,
		);
	});

	it("skips classification for synthetic turns", async () => {
		const model = getAnthropicModelOrThrow("claude-sonnet-4-5");
		await createSession({
			initialModelId: model.id,
			initialThinkingLevel: Effort.High,
			modelRoles: { default: `${model.provider}/${model.id}` },
		});
		vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined);
		const classifierSpy = vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.XHigh);

		session.setThinkingLevel(AUTO_THINKING);
		const provisional = resolveProvisionalAutoLevel(model);
		await session.prompt("Synthetic maintenance turn", { synthetic: true });

		expect(classifierSpy).not.toHaveBeenCalled();
		expect(session.configuredThinkingLevel()).toBe(AUTO_THINKING);
		expect(session.thinkingLevel).toBe(provisional);
		expect(session.autoResolvedThinkingLevel()).toBeUndefined();
	});

	it("settles auto on the running level when a run starts without a user turn", async () => {
		const model = getAnthropicModelOrThrow("claude-sonnet-4-5");
		const mock = createMockModel({ provider: "anthropic", handler: async () => ({ content: ["ack"] }) });
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: mock.stream,
		});
		sessionSettings = Settings.isolated({ "compaction.enabled": false });
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: sessionSettings,
			modelRegistry,
			thinkingLevel: AUTO_THINKING,
		});
		const classifierSpy = vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.Low);
		expect(thinkingLevelWord(session)).toBe(AUTO_THINKING);

		// An IRC wake runs the agent without a user turn to classify. The composer
		// must show the level it runs at, not auto as pending.
		await session.sendCustomMessage(
			{ customType: "irc:incoming", content: "ping", display: false },
			{ triggerTurn: true },
		);
		await session.waitForIdle();

		const provisional = resolveProvisionalAutoLevel(model);
		expect(classifierSpy).not.toHaveBeenCalled();
		expect(session.agent.state.thinkingLevel).toBe(provisional);
		expect(thinkingLevelWord(session)).toBe(provisional);
		expect(session.configuredThinkingLevel()).toBe(AUTO_THINKING);
	});

	it("maps ultrathink prompts to the model's highest supported level, clamped below max", async () => {
		const model = getAnthropicModelOrThrow("claude-sonnet-4-5");
		await createSession({
			initialModelId: model.id,
			initialThinkingLevel: Effort.High,
			modelRoles: { default: `${model.provider}/${model.id}` },
		});
		vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined);
		const classifierSpy = vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.Low);

		session.setThinkingLevel(AUTO_THINKING);
		// sonnet-4-5 has no max tier, so the ultrathink jump clamps to xhigh.
		const expected = clampAutoThinkingEffort(model, Effort.Max);
		expect(expected).toBe(Effort.XHigh);
		await session.prompt("ultrathink through the unsafe refactor");

		expect(classifierSpy).not.toHaveBeenCalled();
		expect(session.thinkingLevel).toBe(expected);
		expect(session.autoResolvedThinkingLevel()).toBe(expected);
	});

	it("resolves ultrathink to max on max-capable models", async () => {
		const model = getAnthropicModelOrThrow("claude-opus-4-7");
		await createSession({
			initialModelId: model.id,
			initialThinkingLevel: Effort.High,
			modelRoles: { default: `${model.provider}/${model.id}` },
		});
		vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined);
		const classifierSpy = vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.Low);

		session.setThinkingLevel(AUTO_THINKING);
		await session.prompt("ultrathink through the unsafe refactor");

		expect(classifierSpy).not.toHaveBeenCalled();
		expect(session.thinkingLevel).toBe(Effort.Max);
		expect(session.autoResolvedThinkingLevel()).toBe(Effort.Max);
	});

	it("keeps auto effectively off for non-reasoning models", async () => {
		const model = getBundledModel("openai", "gpt-4o-mini");
		if (!model) throw new Error("Expected bundled gpt-4o-mini model");
		const agent = new Agent({
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
				thinkingLevel: undefined,
			},
		});
		authStorage.keys.setRuntime("openai", "test-key");
		sessionSettings = Settings.isolated();
		cfgDefaultThinkingLevel.set(sessionSettings, AUTO_THINKING);
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: sessionSettings,
			modelRegistry,
			thinkingLevel: AUTO_THINKING,
		});
		vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined);
		const classifierSpy = vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.XHigh);

		expect(session.isAutoThinking).toBe(true);
		expect(session.thinkingLevel).toBeUndefined();
		expect(session.agent.state.thinkingLevel).toBeUndefined();

		await session.prompt("Implement a tiny change");

		expect(classifierSpy).not.toHaveBeenCalled();
		expect(session.thinkingLevel).toBeUndefined();
		expect(session.agent.state.thinkingLevel).toBeUndefined();
		expect(session.autoResolvedThinkingLevel()).toBeUndefined();
	});

	it("ignores a stale recorded role and cycles from the active model", async () => {
		const defaultModel = getAnthropicModelOrThrow("claude-sonnet-4-5");
		const slowModel = getAnthropicModelOrThrow("claude-sonnet-4-6");

		await createSession({
			initialModelId: defaultModel.id,
			initialThinkingLevel: Effort.High,
			modelRoles: {
				default: `${defaultModel.provider}/${defaultModel.id}`,
				slow: `${slowModel.provider}/${slowModel.id}`,
			},
			fallbackChains: { default: [`${slowModel.provider}/${slowModel.id}`] },
		});

		// Record a model_change for the "slow" role WITHOUT switching the
		// active model — the session still runs the default model. This is the
		// stale state left behind when the model is changed through another
		// surface (alt+m, temporary model, /model) after a role cycle.
		session.sessionManager.appendModelChange(`${slowModel.provider}/${slowModel.id}`, "slow");
		expect(session.sessionManager.getLastModelChangeRole()).toBe("slow");
		expect(session.model?.id).toBe(defaultModel.id);

		// The recorded role's resolved model (4-6) no longer equals the active
		// model (4-5), so the cycle position must fall back to model equality
		// and point at "default" — not trust the stale "slow" slot.
		const cycle = session.getRoleModelCycle(["default", "slow"]);
		if (!cycle) throw new Error("Expected a resolved role model cycle");
		expect(cycle.models.map(entry => entry.role)).toEqual(["default", "slow"]);
		expect(cycle.currentIndex).toBe(0);
		expect(cycle.models[cycle.currentIndex]?.role).toBe("default");

		// Cycling advances from the ACTIVE model's position: default → slow.
		// With the stale slot trusted, the cycle would compute slow → default
		// and "switch" right back onto the model already running.
		const result = await session.cycleRoleChain("forward");
		expect(result?.models[result.currentIndex]?.model.id).toBe(slowModel.id);
		expect(session.model?.id).toBe(slowModel.id);
	});

	it("does not carry the previous session's auto-resolved level across /new (#13383)", async () => {
		const model = getAnthropicModelOrThrow("claude-sonnet-4-5");
		await createSession({
			initialModelId: model.id,
			initialThinkingLevel: Effort.High,
			modelRoles: { default: `${model.provider}/${model.id}` },
		});
		vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined);
		vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.Medium);

		session.setThinkingLevel(AUTO_THINKING);
		await session.prompt("Classify this turn");
		// First session classified to Medium; the cache is what `/new` must drop.
		expect(session.isAutoThinking).toBe(true);
		expect(session.autoResolvedThinkingLevel()).toBe(Effort.Medium);

		await session.newSession();

		// The configured auto mode survives, but the per-turn cache is gone,
		// so the next turn reclassifies its own prompt from undefined.
		expect(session.isAutoThinking).toBe(true);
		expect(session.configuredThinkingLevel()).toBe(AUTO_THINKING);
		expect(session.autoResolvedThinkingLevel()).toBeUndefined();
		const provisional = resolveProvisionalAutoLevel(model);
		const entries = session.sessionManager.getEntries().filter(e => e.type === "thinking_level_change");
		expect(session.thinkingLevel).toBe(provisional);
		expect(session.agent.state.thinkingLevel).toBe(provisional);
		expect(entries.at(-1)).toMatchObject({ thinkingLevel: provisional, configured: AUTO_THINKING });
	});
});
