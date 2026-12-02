import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import * as path from "node:path";
import * as fsp from "node:fs/promises";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { Effort, type Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import * as autoThinkingClassifier from "@oh-my-pi/pi-coding-agent/auto-thinking/classifier";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { type RawSettings, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as modelHubModule from "@oh-my-pi/pi-tui/overlays/model-hub";
import * as modelPickerModule from "@oh-my-pi/pi-tui/overlays/model-picker";
import * as advisorConfigModule from "@oh-my-pi/pi-tui/overlays/advisor-config";
import type { WatchdogConfigDoc } from "@oh-my-pi/pi-tui/overlays/advisor-config";
import { discoverAdvisorConfigs, loadWatchdogConfigFile, serializeWatchdogConfig } from "../../../src/advisor";
import { AUTO_THINKING } from "@oh-my-pi/pi-tui/thinking";
import { TempDir } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../../helpers/settings-test-state";

const model = (id: string) => getBundledModel("anthropic", id) as Model;
/** Status/error reporters the controller receives from the interactive context. */
type DisplayMock = Mock<(...args: unknown[]) => void>;

// Writes made through the model hub and the session-only picker, driven through the controller's real callbacks.
describe("SelectorController model selector writes", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;
	let state: SettingsTestState | undefined;

	beforeEach(async () => {
		state = beginSettingsTest();
		tempDir = TempDir.createSync("@pi-selector-model-writes-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		restoreSettingsTestState(state);
		state = undefined;
		await session?.dispose();
		session = undefined;
		authStorage.close();
		AgentStorage.close();
		// SQLite keeps agent.db open until GC finalizes its statements; Windows cannot delete an open file.
		Bun.gc(true);
		tempDir.removeSync();
	});

	function start(
		settings: Settings,
		initial: Model,
	): { controller: SelectorController; showError: DisplayMock; showStatus: DisplayMock } {
		const live = new AgentSession({
			agent: new Agent({ initialState: { model: initial, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.inMemory(settings.getCwd()),
			settings,
			modelRegistry: new ModelRegistry(authStorage),
			obfuscator: new SecretObfuscator([]),
		});
		session = live;
		const showError = vi.fn();
		const showStatus = vi.fn();
		const controller = new SelectorController(
			createInteractiveModeContext({
				session: live,
				sessionManager: live.sessionManager,
				settings,
				ui: { showOverlay: () => ({ hide: () => {}, setHidden: () => {}, isHidden: () => false }) },
				keybindings: { getKeys: () => [], getDisplayString: () => "" },
				showError,
				showStatus,
			}),
		);
		return { controller, showError, showStatus };
	}

	/** Resolves once the hub has been refreshed by both its persona catalog load and its advisor child facts load. */
	let hubReady: Promise<void> = Promise.resolve();

	function openModelHub(controller: SelectorController): modelHubModule.ModelHubCallbacks {
		let callbacks: modelHubModule.ModelHubCallbacks | undefined;
		const loaded = Promise.withResolvers<void>();
		hubReady = loaded.promise;
		let refreshes = 0;
		vi.spyOn(modelHubModule, "ModelHubComponent").mockImplementation(function (...args: unknown[]) {
			callbacks = args[4] as modelHubModule.ModelHubCallbacks;
			return {
				refreshAfterExternalMutation: () => {
					if (++refreshes === 2) loaded.resolve();
				},
				dispose: () => {},
			};
		} as never);
		controller.showModelSelector();
		if (!callbacks) throw new Error("model hub was not opened");
		return callbacks;
	}

	function openModelPicker(controller: SelectorController): {
		callbacks: modelPickerModule.ModelPickerCallbacks;
		options: modelPickerModule.ModelPickerOptions;
	} {
		let opened:
			| { callbacks: modelPickerModule.ModelPickerCallbacks; options: modelPickerModule.ModelPickerOptions }
			| undefined;
		vi.spyOn(modelPickerModule, "ModelPickerComponent").mockImplementation(function (...args: unknown[]) {
			opened = {
				callbacks: args[4] as modelPickerModule.ModelPickerCallbacks,
				options: args[5] as modelPickerModule.ModelPickerOptions,
			};
			return {};
		} as never);
		controller.showModelSelector({ temporaryOnly: true });
		if (!opened) throw new Error("model picker was not opened");
		return opened;
	}

	async function writePersonaCatalog(agentDir: string): Promise<void> {
		await Bun.write(
			path.join(agentDir, "personas", "catalog.yml"),
			[
				"defaults:",
				"  reviewMode: agent-end",
				"  tools: [read, grep, glob]",
				"personas:",
				"  - slug: critic",
				"    label: Constructive critic",
				"    defaults:",
				"      reviewMode: turn",
				"      reviewInterval: 3",
				"  - slug: security",
				"    label: Security adversary",
			].join("\n"),
		);
	}

	it("shows and keeps the session's own level on its current model, not its role's", async () => {
		const sonnet = model("claude-sonnet-4-5");
		const settings = Settings.isolated({ modelRoles: { default: "anthropic/claude-sonnet-4-5:high" } });
		const { controller, showError } = start(settings, sonnet);
		session!.setThinkingLevel(Effort.Low);
		const first = openModelPicker(controller);

		// The slider opens on the level the session runs at.
		expect(first.options.thinkingLevelFor?.(sonnet)).toBe(Effort.Low);
		// Esc after moving the slider on the current model keeps the moved level.
		first.callbacks.onKeepThinking?.(Effort.Medium);
		first.callbacks.onCancel();
		expect(session!.configuredThinkingLevel()).toBe(Effort.Medium);

		// Picking the current model again with the slider untouched keeps it.
		const second = openModelPicker(controller);
		await second.callbacks.onPick(sonnet, "anthropic/claude-sonnet-4-5", { overContext: false });
		expect(session!.configuredThinkingLevel()).toBe(Effort.Medium);
		expect(showError).not.toHaveBeenCalled();
	});

	it("shows auto's resolved level once a turn settles it, and an untouched pick keeps auto", async () => {
		const sonnet = model("claude-sonnet-4-5");
		const { controller, showError } = start(Settings.isolated(), sonnet);
		vi.spyOn(session!.agent, "prompt").mockResolvedValue(undefined);
		vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.High);
		session!.setThinkingLevel(AUTO_THINKING);

		// Unresolved auto shows as auto.
		const pending = openModelPicker(controller);
		expect(pending.options.thinkingLevelFor?.(sonnet)).toBe(AUTO_THINKING);
		pending.callbacks.onCancel();

		await session!.prompt("Implement a focused parser fix");
		const { callbacks, options } = openModelPicker(controller);
		expect(options.thinkingLevelFor?.(sonnet)).toBe(Effort.High);

		await callbacks.onPick(sonnet, "anthropic/claude-sonnet-4-5", { overContext: false });
		expect(session!.configuredThinkingLevel()).toBe(AUTO_THINKING);
		expect(showError).not.toHaveBeenCalled();
	});

	it("carries the session's level to a picked model, clamped to its ladder, over a role's level for it", async () => {
		const settings = Settings.isolated({ modelRoles: { smol: "anthropic/claude-opus-4-5:low" } });
		const { controller, showError } = start(settings, model("claude-opus-4-7"));
		session!.setThinkingLevel(Effort.Max);

		const { callbacks } = openModelPicker(controller);
		await callbacks.onPick(model("claude-opus-4-5"), "anthropic/claude-opus-4-5", { overContext: false });

		// Opus 4.5 tops out at xhigh: the nearest level to max, not the smol role's low.
		expect(session!.model?.id).toBe("claude-opus-4-5");
		expect(session!.configuredThinkingLevel()).toBe(Effort.XHigh);
		expect(showError).not.toHaveBeenCalled();
	});

	it("saves only the edited fallback chain, never the chains a --config overlay supplies", async () => {
		const agentDir = tempDir.join("agent");
		const overlayPath = tempDir.join("overlay.yml");
		await Bun.write(overlayPath, YAML.stringify({ retry: { fallbackChains: { smol: ["overlay/cheap"] } } }));
		// The global instance, as in the app: the hub's status text reads the global settings.
		const settings = await Settings.init({ agentDir, cwd: tempDir.path(), configFiles: [overlayPath] });
		const { controller, showError } = start(settings, model("claude-sonnet-4-5"));

		openModelHub(controller).onFallbackChainChange?.("slow", ["user/slow-fallback"]);
		await settings.flush();

		expect(showError).not.toHaveBeenCalled();
		const saved = YAML.parse(await Bun.file(path.join(agentDir, "config.yml")).text()) as RawSettings;
		expect(saved).toEqual({ retry: { fallbackChains: { slow: ["user/slow-fallback"] } } });
	});

	it("switches the session to the project default when its already-assigned chip is picked", async () => {
		const agentDir = tempDir.join("agent");
		await Bun.write(
			tempDir.join(".omp", "config.yml"),
			YAML.stringify({ modelRoles: { default: "anthropic/claude-opus-4-5" } }),
		);
		const settings = await Settings.init({ agentDir, cwd: tempDir.path() });
		// The session moved off the configured default earlier (an in-session pick).
		const { controller, showError } = start(settings, model("claude-sonnet-4-5"));

		// The hub shows the project default as assigned, so picking it sends unassign.
		await openModelHub(controller).onUnassign("default");

		expect(showError).not.toHaveBeenCalled();
		expect(session?.model?.id).toBe("claude-opus-4-5");
	});

	it("refreshes the open hub once a confirmed compaction point has moved the model to its extended window", async () => {
		const settings = await Settings.init({ agentDir: tempDir.join("agent"), cwd: tempDir.path() });
		const { controller, showError } = start(settings, model("claude-sonnet-4-5"));
		const registry = session!.modelRegistry;
		const terra = registry.find("openai", "gpt-5.6-terra");
		if (!terra) throw new Error("Expected bundled gpt-5.6-terra");
		const refreshed = Promise.withResolvers<number | null | undefined>();
		vi.spyOn(modelHubModule, "ModelHubComponent").mockImplementation(function (...args: unknown[]) {
			const callbacks = args[4] as modelHubModule.ModelHubCallbacks;
			queueMicrotask(() => {
				expect(callbacks.onCompactionPointChange?.(terra, "400k", true)).toBeUndefined();
			});
			return {
				// The window the hub would re-read when it refreshes.
				refreshAfterExternalMutation: () =>
					refreshed.resolve(registry.find("openai", "gpt-5.6-terra")?.contextWindow),
				dispose: () => {},
			};
		} as never);
		controller.showModelSelector();

		expect(await refreshed.promise).toBe(1_050_000);
		expect(showError).not.toHaveBeenCalled();
	});

	it("adds a persona as a user advisor, writes its role, and applies it live", async () => {
		const agentDir = tempDir.join("agent");
		await writePersonaCatalog(agentDir);
		const settings = await Settings.init({ agentDir, cwd: tempDir.path() });
		const { controller, showError, showStatus } = start(settings, model("claude-sonnet-4-5"));
		const apply = vi.spyOn(session!, "applyAdvisorConfigs");
		const callbacks = openModelHub(controller);

		expect(await callbacks.onAddChildRole?.("advisor", "critic")).toBe("advisor-critic");
		expect(await callbacks.onAddChildRole?.("advisor", "critic")).toBe("advisor-critic-2");

		const doc = await loadWatchdogConfigFile(path.join(agentDir, "WATCHDOG.yml"));
		expect(doc.advisors.map(advisor => advisor.name)).toEqual(["Constructive critic", "Constructive critic 2"]);
		expect(doc.advisors[0]?.model).toBe("@advisor-critic, @advisor");
		expect(doc.advisors[0]?.instructions).toBe("@personas/critic.md");
		expect(doc.advisors[0]?.reviewInterval).toBe(3);
		expect(settings.getModelRole("advisor-critic")).toBe("@advisor");
		expect(settings.getModelRole("advisor-critic-2")).toBe("@advisor");
		expect(apply).toHaveBeenCalledTimes(2);
		expect(showError).not.toHaveBeenCalled();
		expect(showStatus.mock.calls.flat().join("\n")).toContain("active in this session");
	});

	it("removes an inheriting advisor but refuses the last one", async () => {
		const agentDir = tempDir.join("agent");
		const watchdogFile = path.join(agentDir, "WATCHDOG.yml");
		await writePersonaCatalog(agentDir);
		const settings = await Settings.init({ agentDir, cwd: tempDir.path() });
		const { controller, showError, showStatus } = start(settings, model("claude-sonnet-4-5"));
		const callbacks = openModelHub(controller);
		await callbacks.onAddChildRole?.("advisor", "critic");
		await callbacks.onAddChildRole?.("advisor", "critic");

		await callbacks.onRemoveChildRole?.("advisor-critic-2");
		expect(settings.getModelRole("advisor-critic-2")).toBeUndefined();
		const remaining = await loadWatchdogConfigFile(watchdogFile);
		expect(remaining.advisors.map(advisor => advisor.name)).toEqual(["Constructive critic"]);
		// The `@personas` import is still the instructions value: a remove never inlines it.
		expect(remaining.advisors[0]?.instructions).toBe("@personas/critic.md");
		expect(serializeWatchdogConfig(remaining)).not.toContain("You are a constructive critic");
		expect(showStatus.mock.calls.flat().join("\n")).toContain("active in this session");

		await callbacks.onRemoveChildRole?.("advisor-critic");
		expect(showStatus.mock.calls.flat().join("\n")).toContain("Last advisor — use /advisor off to stop advisors.");
		// The file must survive: an empty doc would delete it and revive the legacy advisor.
		expect(await Bun.file(watchdogFile).exists()).toBe(true);
		expect((await loadWatchdogConfigFile(watchdogFile)).advisors.map(advisor => advisor.name)).toEqual([
			"Constructive critic",
		]);
		expect(settings.getModelRole("advisor-critic")).toBe("@advisor");
		const rediscovered = await discoverAdvisorConfigs(tempDir.path(), agentDir);
		expect(rediscovered.advisors.map(advisor => advisor.name)).toEqual(["Constructive critic"]);
		expect(showError).not.toHaveBeenCalled();
	});

	it("leaves the role unwritten when the user WATCHDOG save fails", async () => {
		const agentDir = tempDir.join("agent");
		await writePersonaCatalog(agentDir);
		// A directory where WATCHDOG.yml belongs makes Bun.write fail, so the entry is never durable.
		await fsp.mkdir(path.join(agentDir, "WATCHDOG.yml"), { recursive: true });
		const settings = await Settings.init({ agentDir, cwd: tempDir.path() });
		const { controller, showError, showStatus } = start(settings, model("claude-sonnet-4-5"));
		const callbacks = openModelHub(controller);
		const add = callbacks.onAddChildRole;
		if (!add) throw new Error("model hub did not expose onAddChildRole");

		await expect(add("advisor", "critic")).rejects.toThrow();
		expect(showError).toHaveBeenCalledTimes(1);
		expect(String(showError.mock.calls[0]?.[0])).not.toBe("");
		expect(settings.getModelRole("advisor-critic")).toBeUndefined();
		expect(showStatus.mock.calls.flat().join("\n")).not.toContain("added");
	});

	it("surfaces a failed advisor removal in the UI and keeps the role", async () => {
		const agentDir = tempDir.join("agent");
		const settings = await Settings.init({ agentDir, cwd: tempDir.path() });
		const { controller, showError } = start(settings, model("claude-sonnet-4-5"));
		const callbacks = openModelHub(controller);
		const remove = callbacks.onRemoveChildRole;
		if (!remove) throw new Error("model hub did not expose onRemoveChildRole");

		await expect(remove("advisor-ghost")).rejects.toThrow(/No WATCHDOG\.yml entry references advisor-ghost/);
		expect(showError).toHaveBeenCalledTimes(1);
		expect(String(showError.mock.calls[0]?.[0])).toContain("No WATCHDOG.yml entry references advisor-ghost");
	});

	it("clears a shadowing global advisor role when project storage removes the child", async () => {
		const agentDir = tempDir.join("agent");
		await writePersonaCatalog(agentDir);
		const settings = await Settings.init({
			agentDir,
			cwd: tempDir.path(),
			overrides: { modelRoleStorage: "project" },
		});
		const { controller, showError } = start(settings, model("claude-sonnet-4-5"));
		const callbacks = openModelHub(controller);
		await callbacks.onAddChildRole?.("advisor", "critic");
		await callbacks.onAddChildRole?.("advisor", "critic");

		// Add keeps the hub's layer rule: the project layer, not global.
		expect(settings.getProjectModelRole("advisor-critic-2")).toBe("@advisor");
		expect(settings.getGlobalModelRole("advisor-critic-2")).toBeUndefined();
		// A global pin that a project key currently shadows.
		settings.setModelRole("advisor-critic-2", "@advisor");
		expect(settings.getGlobalModelRole("advisor-critic-2")).toBe("@advisor");

		await callbacks.onRemoveChildRole?.("advisor-critic-2");

		expect(settings.getProjectModelRole("advisor-critic-2")).toBeUndefined();
		expect(settings.getGlobalModelRole("advisor-critic-2")).toBeUndefined();
		expect(settings.getModelRole("advisor-critic-2")).toBeUndefined();
		expect(
			(await loadWatchdogConfigFile(path.join(agentDir, "WATCHDOG.yml"))).advisors.map(advisor => advisor.name),
		).toEqual(["Constructive critic"]);
		expect(showError).not.toHaveBeenCalled();
	});

	it("leaves an advisor defined only in the project WATCHDOG.yml alone", async () => {
		const agentDir = tempDir.join("agent");
		const projectFile = tempDir.join("WATCHDOG.yml");
		const settings = await Settings.init({ agentDir, cwd: tempDir.path() });
		const { controller, showError, showStatus } = start(settings, model("claude-sonnet-4-5"));
		const projectDoc: WatchdogConfigDoc = {
			advisors: [
				{ name: "Security adversary", model: "@advisor-security, @advisor", instructions: "@personas/security.md" },
			],
		};
		await Bun.write(projectFile, serializeWatchdogConfig(projectDoc));
		const apply = vi.spyOn(session!, "applyAdvisorConfigs");
		const callbacks = openModelHub(controller);

		await callbacks.onRemoveChildRole?.("advisor-security");

		expect(showStatus.mock.calls.flat().join("\n")).toContain("project WATCHDOG.yml");
		expect(apply).not.toHaveBeenCalled();
		expect((await loadWatchdogConfigFile(projectFile)).advisors).toEqual(projectDoc.advisors);
		expect(await Bun.file(path.join(agentDir, "WATCHDOG.yml")).exists()).toBe(false);
		expect(showError).not.toHaveBeenCalled();
	});

	it("keeps /advisor configure saves live through the shared save path", async () => {
		const agentDir = tempDir.join("agent");
		const settings = await Settings.init({ agentDir, cwd: tempDir.path() });
		const { controller, showError } = start(settings, model("claude-sonnet-4-5"));
		const apply = vi.spyOn(session!, "applyAdvisorConfigs");
		const overlayOpened = Promise.withResolvers<advisorConfigModule.AdvisorConfigCallbacks>();
		vi.spyOn(advisorConfigModule, "AdvisorConfigOverlayComponent").mockImplementation(function (...args: unknown[]) {
			overlayOpened.resolve(args[4] as advisorConfigModule.AdvisorConfigCallbacks);
			return {} as never;
		} as never);

		controller.showAdvisorConfigure();
		const captured = await overlayOpened.promise;
		const doc: WatchdogConfigDoc = { advisors: [{ name: "Critic", instructions: "@personas/critic.md" }] };
		await captured.save("user", doc);

		expect(apply).toHaveBeenCalledTimes(1);
		expect((await loadWatchdogConfigFile(path.join(agentDir, "WATCHDOG.yml"))).advisors).toEqual(doc.advisors);
		expect(showError).not.toHaveBeenCalled();
	});

	it("shows child facts for user and project advisors and opens the edited advisor's instructions", async () => {
		const agentDir = tempDir.join("agent");
		await Bun.write(
			path.join(agentDir, "personas", "catalog.yml"),
			[
				"defaults:",
				"  reviewMode: agent-end",
				"  tools: [read, grep, glob]",
				"personas:",
				"  - slug: critic",
				"    label: Constructive critic",
				"    description: Flags weak claims",
				"    defaults:",
				"      reviewMode: turn",
				"      reviewInterval: 3",
			].join("\n"),
		);
		await Bun.write(
			path.join(agentDir, "personas", "critic.md"),
			"You are a constructive critic.\nFlag weak claims.",
		);
		await Bun.write(
			path.join(tempDir.path(), "WATCHDOG.yml"),
			[
				"advisors:",
				"  - name: Project reviewer",
				'    model: "@advisor-proj, @advisor"',
				"    instructions: |",
				"      Check the diff first.",
				"      Then the tests.",
			].join("\n"),
		);
		const settings = await Settings.init({ agentDir, cwd: tempDir.path() });
		const { controller } = start(settings, model("claude-sonnet-4-5"));
		const callbacks = openModelHub(controller);

		await hubReady;
		const project = callbacks.getChildRoleInfo?.("advisor-proj", "advisor");
		expect(project?.details).toEqual(
			expect.arrayContaining([
				["Model", "@advisor-proj, @advisor"],
				["Tools", "read, grep, glob (default)"],
				["Review", "turn · every 1 eligible update"],
				["Scope", "project"],
				["Instructions", "Check the diff first."],
			]),
		);
		expect(callbacks.getChildRoleInfo?.("advisor-proj", "lint")).toBeUndefined();

		expect(await callbacks.onAddChildRole?.("advisor", "critic")).toBe("advisor-critic");
		const user = callbacks.getChildRoleInfo?.("advisor-critic", "advisor");
		expect(user?.description).toBe("Flags weak claims");
		expect(user?.details).toEqual(
			expect.arrayContaining([
				["Model", "@advisor-critic, @advisor"],
				["Review", "turn · every 3 eligible updates"],
				["Scope", "user"],
				["Instructions", "You are a constructive critic."],
			]),
		);
	});

	it("edit on an advisor child row opens the defining scope's overlay on that advisor's instructions", async () => {
		const agentDir = tempDir.join("agent");
		await writePersonaCatalog(agentDir);
		await Bun.write(
			path.join(tempDir.path(), "WATCHDOG.yml"),
			["advisors:", "  - name: Project reviewer", '    model: "@advisor-proj, @advisor"'].join("\n"),
		);
		const settings = await Settings.init({ agentDir, cwd: tempDir.path() });
		const { controller } = start(settings, model("claude-sonnet-4-5"));
		const callbacks = openModelHub(controller);
		await hubReady;
		await callbacks.onAddChildRole?.("advisor", "critic");

		const opened: unknown[][] = [];
		const overlayOpenWaiters: Array<() => void> = [];
		vi.spyOn(advisorConfigModule, "AdvisorConfigOverlayComponent").mockImplementation(function (...args: unknown[]) {
			opened.push(args);
			overlayOpenWaiters.shift()?.();
			return {} as never;
		} as never);
		const nextOverlayOpen = (): Promise<void> => {
			const { promise, resolve } = Promise.withResolvers<void>();
			overlayOpenWaiters.push(resolve);
			return promise;
		};

		// Each scope's WATCHDOG file holds only this one advisor, so its index in that file is 0.
		const userOpen = nextOverlayOpen();
		callbacks.onEditChildRole?.("advisor-critic", "advisor");
		await userOpen;
		expect(opened[0]?.[2]).toBe("user");
		expect(opened[0]?.[5]).toBe(0);

		const projectOpen = nextOverlayOpen();
		callbacks.onEditChildRole?.("advisor-proj", "advisor");
		await projectOpen;
		expect(opened[1]?.[2]).toBe("project");
		expect(opened[1]?.[5]).toBe(0);
	});
});
