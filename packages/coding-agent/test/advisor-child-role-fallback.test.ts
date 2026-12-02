/**
 * Contract: an advisor built from `@advisor-coach, @advisor` walks the child
 * role's own `retry.fallbackChains["advisor-coach"]` before the shared
 * `advisor` chain when its model fails. Before this fix only the `advisor`
 * chain was consulted, so a per-persona backup was silently ignored.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Api, AssistantMessageEventStream, Context, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

const PRIMARY_ADVISOR = "claude-sonnet-4-5";
const CHILD_BACKUP = "claude-opus-4-5";
const SHARED_BACKUP = "claude-haiku-4-5";

describe("advisor child role fallback chain", () => {
	let tempDir: TempDir;
	let session: AgentSession | undefined;
	let authStorage: AuthStorage | undefined;
	let state: SettingsTestState | undefined;

	beforeAll(() => {
		state = beginSettingsTest();
		tempDir = TempDir.createSync("@pi-advisor-child-fallback-");
		// No personas/catalog.yml under this agent dir: the roster judge stays off, so only the fallback chain runs.
		setAgentDir(tempDir.join("agent"));
	});

	afterEach(async () => {
		try {
			await session?.dispose();
		} finally {
			session = undefined;
			authStorage?.close();
			authStorage = undefined;
		}
	});

	afterAll(async () => {
		restoreSettingsTestState(state);
		state = undefined;
		await tempDir?.remove();
	});

	async function startSessionWithChildAdvisor(opts: { reapplyChildRole?: string } = {}) {
		const activeChildRole = opts.reapplyChildRole ?? "advisor-coach";
		for (const id of [PRIMARY_ADVISOR, CHILD_BACKUP, SHARED_BACKUP]) {
			if (!getBundledModel("anthropic", id)) throw new Error(`Expected bundled anthropic/${id}`);
		}
		const primaryModel = getBundledModel("anthropic", PRIMARY_ADVISOR);
		if (!primaryModel) throw new Error("unreachable");

		const primary = createMockModel({ responses: [{ content: ["primary answer"], stopReason: "stop" }] });
		const unavailableAdvisor = createMockModel({
			handler: () => ({ stopReason: "error", errorMessage: "503 Service Unavailable: upstream connect error" }),
		});
		const childBackup = createMockModel({ handler: () => ({ content: [], stopReason: "stop" }) });
		const sharedBackup = createMockModel({ handler: () => ({ content: [], stopReason: "stop" }) });
		const advisorStreamFn = (
			model: Model<Api>,
			context: Context,
			options?: SimpleStreamOptions,
		): AssistantMessageEventStream => {
			if (model.id === CHILD_BACKUP) return childBackup.stream(model, context, options);
			if (model.id === SHARED_BACKUP) return sharedBackup.stream(model, context, options);
			return unavailableAdvisor.stream(model, context, options);
		};

		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: primaryModel, systemPrompt: ["Test"], tools: [] },
			streamFn: primary.stream,
		});
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 1,
			"retry.fallbackChains": {
				[activeChildRole]: [`anthropic/${CHILD_BACKUP}`],
				advisor: [`anthropic/${SHARED_BACKUP}`],
			},
		});
		// The child role and the shared role both name the failing model, so both
		// chain keys are eligible; only the child chain should be walked first.
		settings.setModelRole("advisor-coach", `anthropic/${PRIMARY_ADVISOR}`);
		settings.setModelRole("advisor-critic", `anthropic/${PRIMARY_ADVISOR}`);
		settings.setModelRole("advisor", `anthropic/${PRIMARY_ADVISOR}`);
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		const advised = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry: new ModelRegistry(authStorage, tempDir.join("models.yml")),
			advisorStreamFn,
		});
		session = advised;
		advised.applyAdvisorConfigs([{ name: "Coach", model: "@advisor-coach, @advisor" }], undefined);
		if (opts.reapplyChildRole) {
			// Same resolved model, only the child role differs: the runtime must rebuild with the new role.
			advised.applyAdvisorConfigs([{ name: "Coach", model: `@${opts.reapplyChildRole}, @advisor` }], undefined);
		}
		expect(advised.setAdvisorEnabled(true)).toBe(true);

		advised.prepareForHeadlessAdvisorDrain();
		await advised.prompt("answer in one line");
		return { advised, unavailableAdvisor, childBackup, sharedBackup };
	}

	it("tries the child role's chain before the shared advisor chain", async () => {
		const { advised, unavailableAdvisor, childBackup, sharedBackup } = await startSessionWithChildAdvisor();

		expect(await advised.waitForAdvisorCatchup(10_000, { waitThroughRecovery: true })).toBe(true);
		expect(unavailableAdvisor.calls).toHaveLength(1);
		expect(childBackup.calls).toHaveLength(1);
		expect(sharedBackup.calls).toHaveLength(0);
	}, 20_000);

	it("rebuilds the runtime when only the child role changes, so the new role's chain is used", async () => {
		const { advised, unavailableAdvisor, childBackup, sharedBackup } = await startSessionWithChildAdvisor({
			reapplyChildRole: "advisor-critic",
		});

		expect(await advised.waitForAdvisorCatchup(10_000, { waitThroughRecovery: true })).toBe(true);
		expect(unavailableAdvisor.calls).toHaveLength(1);
		expect(childBackup.calls).toHaveLength(1);
		expect(sharedBackup.calls).toHaveLength(0);
	}, 20_000);
});
