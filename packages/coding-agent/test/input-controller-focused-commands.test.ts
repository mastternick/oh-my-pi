/**
 * Focused subagent views are chat-only, except for viewer-scoped commands: `/btw`
 * asks a side question about the focused transcript, `/copy` picks from it,
 * `/export` writes the focused agent's own transcript (with its nested subagents),
 * `/jobs` lists the focused agent's background jobs, `/context` breaks down the focused
 * agent's context, `/usage` reports account-wide limits, and the model and thinking
 * controls (`/model`, `/switch`, `/effort`, their keys) act on the focused agent's
 * session. Everything else, and mutating forms such as `/usage reset` and `/jobs kill`,
 * still requires returning to main.
 *
 * Failure mode if this regresses: these commands silently do nothing (or steer the
 * agent) in a focused view, `/copy` or `/export` reads the main session instead of
 * the viewed one, or a model/thinking change lands on the main session instead of
 * the agent.
 */
import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as path from "node:path";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { BUILTIN_SESSION_SLASH_COMMANDS } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-session";
import * as clipboard from "@oh-my-pi/pi-coding-agent/utils/clipboard";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { TempDir } from "@oh-my-pi/pi-utils";
import { beginSettingsTest, restoreSettingsTestState } from "./helpers/settings-test-state";

function createFocusedContext() {
	let editorText = "";
	const editor = {
		setText(text: string) {
			editorText = text;
		},
		getText() {
			return editorText;
		},
		setCollapsedText(text: string) {
			editorText = text;
		},
		composerChips() {
			return [];
		},
		addToHistory: vi.fn(),
		imageLinks: undefined,
		pendingImages: [],
		pendingImageLinks: [],
		clearDraft: vi.fn(),
	};
	const prompt = vi.fn(async () => {});
	const resume = vi.fn(async () => {});
	const ctx = {
		editor,
		ui: { requestRender: vi.fn() },
		session: {
			isStreaming: false,
			isCompacting: false,
			extensionRunner: undefined,
			queuedMessageCount: 0,
			customCommands: [],
			promptTemplates: [],
		},
		viewSession: { isStreaming: false, queuedMessageCount: 0, prompt, resume, abort: vi.fn(async () => {}) },
		focusedAgentId: "Worker",
		skillCommands: new Map(),
		fileSlashCommands: new Set<string>(),
		collabGuest: false,
		compactionQueuedMessages: [],
		locallySubmittedUserSignatures: new Set<string>(),
		showStatus: vi.fn(),
		showError: vi.fn(),
		updatePendingMessagesDisplay: vi.fn(),
		handleContextCommand: vi.fn(),
		handleUsageCommand: vi.fn(async () => {}),
		handleExportCommand: vi.fn(async () => {}),
		handleBtwCommand: vi.fn(async () => {}),
		handleJobsCommand: vi.fn(async () => {}),
		showResetUsageSelector: vi.fn(async () => {}),
		withLocalSubmission: vi.fn(async <T>(_text: string, fn: () => Promise<T>) => fn()),
	};
	return { ctx: ctx as unknown as InteractiveModeContext, raw: ctx, editor, prompt, resume };
}

async function submit(text: string) {
	const focused = createFocusedContext();
	const controller = new InputController(focused.ctx);
	controller.setupEditorSubmitHandler();
	focused.editor.setText(text);
	await focused.ctx.editor.onSubmit?.(text);
	return focused;
}

describe("focused subagent view slash commands", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("resumes the focused session for . and c", async () => {
		for (const shortcut of [".", "c"]) {
			const { prompt, resume, editor, raw } = await submit(shortcut);
			expect(resume).toHaveBeenCalledTimes(1);
			expect(prompt).not.toHaveBeenCalled();
			expect(editor.clearDraft).toHaveBeenCalledWith(shortcut);
			expect(raw.withLocalSubmission).not.toHaveBeenCalled();
		}
	});

	it("runs /usage from the focused view", async () => {
		const { raw, prompt } = await submit("/usage");
		expect(raw.handleUsageCommand).toHaveBeenCalledTimes(1);
		expect(prompt).not.toHaveBeenCalled();
	});

	it("runs /context from the focused view instead of refusing it", async () => {
		const { raw, prompt } = await submit("/context");
		expect(raw.handleContextCommand).toHaveBeenCalledTimes(1);
		expect(prompt).not.toHaveBeenCalled();
	});

	it("runs /jobs from the focused view", async () => {
		for (const [text, full] of [
			["/jobs", false],
			["/jobs full", true],
		] as const) {
			const { raw, prompt } = await submit(text);
			expect(raw.handleJobsCommand).toHaveBeenCalledTimes(1);
			expect(raw.handleJobsCommand).toHaveBeenCalledWith({ full });
			expect(prompt).not.toHaveBeenCalled();
		}
	});

	it("runs /export with its arguments from the focused view", async () => {
		const { raw, prompt } = await submit("/export out.html");
		expect(raw.handleExportCommand).toHaveBeenCalledWith("/export out.html");
		expect(prompt).not.toHaveBeenCalled();
	});

	it("runs /btw with its question from the focused view instead of steering the agent", async () => {
		const { raw, prompt } = await submit("/btw what is it doing?");
		expect(raw.handleBtwCommand).toHaveBeenCalledWith("what is it doing?", undefined);
		expect(prompt).not.toHaveBeenCalled();
	});

	it("copies the focused agent's last code block with /copy code instead of steering the agent", async () => {
		const copySpy = spyOn(clipboard, "copyToClipboard").mockResolvedValue(undefined);
		const codeMessage = (code: string) =>
			({
				role: "assistant",
				content: [{ type: "text", text: `\`\`\`ts\n${code}\n\`\`\`` }],
			}) as unknown as AgentMessage;
		const focused = createFocusedContext();
		Object.assign(focused.raw.session, { messages: [codeMessage("const main = 1;")] });
		Object.assign(focused.raw.viewSession, { messages: [codeMessage("const worker = 1;")] });
		const controller = new InputController(focused.ctx);
		controller.setupEditorSubmitHandler();
		focused.editor.setText("/copy code");
		await focused.ctx.editor.onSubmit?.("/copy code");

		expect(copySpy).toHaveBeenCalledWith("const worker = 1;");
		expect(focused.prompt).not.toHaveBeenCalled();
	});

	it("answers a side file command from the focused view and releases its draft", async () => {
		const focused = createFocusedContext();
		Object.assign(focused.raw, { fileSlashCommands: new Set(["sitrep"]) });
		Object.assign(focused.raw.session, {
			slashCommands: [
				{
					name: "sitrep",
					description: "",
					content: "Report. Focus: $ARGUMENTS",
					side: true,
					source: "via OMP User",
				},
			],
		});
		const controller = new InputController(focused.ctx);
		controller.setupEditorSubmitHandler();
		focused.editor.setText("/sitrep the migration");
		await focused.ctx.editor.onSubmit?.("/sitrep the migration");
		expect(focused.raw.handleBtwCommand).toHaveBeenCalledWith(
			"Report. Focus: the migration",
			undefined,
			"/sitrep the migration",
		);
		expect(focused.editor.clearDraft).toHaveBeenCalledTimes(1);
		expect(focused.prompt).not.toHaveBeenCalled();
	});

	it("keeps a builtin gated to the main session when a side file command shares its name", async () => {
		const focused = createFocusedContext();
		Object.assign(focused.raw, { fileSlashCommands: new Set(["clear"]) });
		Object.assign(focused.raw.session, {
			slashCommands: [{ name: "clear", description: "", content: "Side", side: true, source: "via OMP User" }],
		});
		const controller = new InputController(focused.ctx);
		controller.setupEditorSubmitHandler();
		focused.editor.setText("/clear");
		await focused.ctx.editor.onSubmit?.("/clear");
		expect(focused.raw.handleBtwCommand).not.toHaveBeenCalled();
		expect(focused.raw.showStatus).toHaveBeenCalledTimes(1);
		expect(focused.editor.getText()).toBe("/clear");
	});

	it("sets the focused agent's thinking level with /effort, leaving the main session alone", async () => {
		const focused = createFocusedContext();
		const setFocusedThinking = vi.fn();
		const setMainThinking = vi.fn();
		Object.assign(focused.raw.viewSession, {
			model: { provider: "anthropic", id: "claude-sonnet", reasoning: true },
			getAvailableEffortSelectors: () => ["off", "auto", "low", "medium", "high"],
			setThinkingLevel: setFocusedThinking,
		});
		Object.assign(focused.raw.session, { setThinkingLevel: setMainThinking });
		const controller = new InputController(focused.ctx);
		controller.setupEditorSubmitHandler();
		focused.editor.setText("/effort high");
		await focused.ctx.editor.onSubmit?.("/effort high");

		expect(setFocusedThinking).toHaveBeenCalledWith("high");
		expect(setMainThinking).not.toHaveBeenCalled();
		expect(focused.prompt).not.toHaveBeenCalled();
	});

	it("opens the model selector for /model aliases from the focused view", async () => {
		const focused = createFocusedContext();
		const showModelSelector = vi.fn();
		Object.assign(focused.raw, { showModelSelector });
		const controller = new InputController(focused.ctx);
		controller.setupEditorSubmitHandler();
		focused.editor.setText("/models");
		await focused.ctx.editor.onSubmit?.("/models");

		expect(showModelSelector).toHaveBeenCalledTimes(1);
		expect(focused.prompt).not.toHaveBeenCalled();
		expect(focused.editor.getText()).toBe("");
	});

	it("cycles the focused agent's thinking level and role model, not the main session's", async () => {
		const focused = createFocusedContext();
		const focusedCycleThinking = vi.fn(() => "high");
		const chain = (role: string) => ({
			role,
			models: [{ model: { provider: "p", id: "a" } }, { model: { provider: "p", id: "b" } }],
			currentIndex: 1,
			thinkingLevel: undefined,
		});
		const focusedCycleRoles = vi.fn(async () => chain("slow"));
		const mainCycleThinking = vi.fn(() => "low");
		const mainCycleRoles = vi.fn(async () => chain("default"));
		Object.assign(focused.raw.viewSession, {
			cycleThinkingLevel: focusedCycleThinking,
			cycleRoleChain: focusedCycleRoles,
		});
		Object.assign(focused.raw.session, { cycleThinkingLevel: mainCycleThinking, cycleRoleChain: mainCycleRoles });
		Object.assign(focused.raw, {
			statusLine: { invalidate: vi.fn() },
			updateEditorBorderColor: vi.fn(),
			showModelCycleTrack: vi.fn(),
		});
		const controller = new InputController(focused.ctx);
		const settingsState = beginSettingsTest();
		try {
			await Settings.init({ inMemory: true });
			controller.cycleThinkingLevel();
			await controller.cycleRoleModel("forward");
		} finally {
			restoreSettingsTestState(settingsState);
		}

		expect(focusedCycleThinking).toHaveBeenCalledTimes(1);
		expect(focusedCycleRoles).toHaveBeenCalledTimes(1);
		expect(mainCycleThinking).not.toHaveBeenCalled();
		expect(mainCycleRoles).not.toHaveBeenCalled();
	});

	it("keeps other commands gated to the main session, draft intact", async () => {
		const { editor, prompt } = await submit("/compact");
		expect(editor.getText()).toBe("/compact");
		expect(prompt).not.toHaveBeenCalled();
	});

	it("keeps the mutating /usage reset form gated to the main session", async () => {
		for (const text of ["/usage reset", "/usage reset anthropic/active"]) {
			const { raw, editor } = await submit(text);
			expect(raw.showResetUsageSelector).not.toHaveBeenCalled();
			expect(raw.handleUsageCommand).not.toHaveBeenCalled();
			expect(editor.getText()).toBe(text);
		}
	});

	it("keeps the mutating /jobs kill form gated to the main session", async () => {
		for (const text of ["/jobs kill all", "/jobs kill job-1"]) {
			const { raw, editor } = await submit(text);
			expect(raw.handleJobsCommand).not.toHaveBeenCalled();
			expect(raw.showStatus).toHaveBeenCalled();
			expect(editor.getText()).toBe(text);
		}
	});

	it("exports the viewed (focused) session rather than the main session", async () => {
		const mainExport = vi.fn(async () => "main.html");
		const viewExport = vi.fn(async () => "worker.html");
		const showStatus = vi.fn();
		const ctx = {
			session: { exportToHtml: mainExport },
			viewSession: { exportToHtml: viewExport },
			showStatus,
			showError: vi.fn(),
			showWarning: vi.fn(),
		} as unknown as InteractiveModeContext;
		const controller = new CommandController(ctx);
		vi.spyOn(controller, "openInBrowser").mockImplementation(() => {});

		await controller.handleExportCommand("/export");

		expect(viewExport).toHaveBeenCalledTimes(1);
		expect(mainExport).not.toHaveBeenCalled();
		expect(showStatus).toHaveBeenCalledWith("Session exported to: worker.html");
	});

	it("builds /context from the viewed session, not the main session", () => {
		const showWarning = vi.fn();
		const showOverlay = vi.fn();
		const viewSession = Object.create(AgentSession.prototype) as AgentSession;
		Object.defineProperty(viewSession, "model", { value: undefined });
		const ctx = {
			session: { model: { id: "main-model" } },
			viewSession,
			showWarning,
			showStatus: vi.fn(),
			ui: { requestRender: vi.fn(), showOverlay, terminal: { rows: 24 } },
		} as unknown as InteractiveModeContext;

		new CommandController(ctx).handleContextCommand();

		expect(showWarning).toHaveBeenCalledWith("Context usage is unavailable: no model is selected for this session.");
		expect(showOverlay).not.toHaveBeenCalled();
	});

	it("refuses /context for a viewed session that runs on a worker thread", () => {
		const showWarning = vi.fn();
		const showOverlay = vi.fn();
		const ctx = {
			session: { model: { id: "main-model" } },
			viewSession: { model: { id: "worker-model" } },
			showWarning,
			showStatus: vi.fn(),
			ui: { requestRender: vi.fn(), showOverlay, terminal: { rows: 24 } },
		} as unknown as InteractiveModeContext;

		new CommandController(ctx).handleContextCommand();

		expect(showWarning).toHaveBeenCalledWith(
			"Context for this agent is not available: its session runs on a worker thread.",
		);
		expect(showOverlay).not.toHaveBeenCalled();
	});

	it("builds /context from a real viewed session and titles the viewer for the focused agent", async () => {
		initTheme();
		const settingsState = beginSettingsTest();
		const tempDir = TempDir.createSync("@pi-focused-context-");
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		let viewSession: AgentSession | undefined;
		try {
			await Settings.init({ inMemory: true, cwd: tempDir.path() });
			const modelRegistry = new ModelRegistry(authStorage);
			const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected claude-sonnet-4-5 test model");
			viewSession = new AgentSession({
				agent: new Agent({
					getApiKey: () => "test-key",
					initialState: { model, systemPrompt: ["focused system block"], tools: [] },
					streamFn: createMockModel({ responses: [{ content: ["unused"] }] }).stream,
				}),
				sessionManager: SessionManager.inMemory(tempDir.path()),
				settings: Settings.isolated({ "compaction.enabled": false, "todo.enabled": false }),
				modelRegistry,
				autoTitle: false,
			});
			// Any read of the main session throws, so the breakdown must come from the viewed session alone.
			const mainSession = new Proxy(
				{},
				{
					get: (_target, property) => {
						throw new Error(`main session read: ${String(property)}`);
					},
				},
			);
			const showWarning = vi.fn();
			const showOverlay = vi.fn((_component: unknown, _options: unknown) => ({ hide: vi.fn() }));
			const ctx = {
				session: mainSession,
				viewSession,
				focusedAgentId: "Worker",
				showWarning,
				reportContainer: { children: [], clear: vi.fn(), dispose: vi.fn() },
				editorContainer: { children: [] },
				editor: {},
				ui: { requestRender: vi.fn(), showOverlay, setFocus: vi.fn(), terminal: { rows: 24 } },
			} as unknown as InteractiveModeContext;

			new CommandController(ctx).handleContextCommand();

			expect(showWarning).not.toHaveBeenCalled();
			expect(showOverlay).toHaveBeenCalledTimes(1);
			const viewer = showOverlay.mock.calls[0]![0] as { render(width: number): readonly string[] };
			const rendered = viewer
				.render(120)
				.map(line => Bun.stripANSI(line))
				.join("\n");
			expect(rendered).toContain("Context · Worker");
			expect(rendered).toContain(model.name);

			const hint = BUILTIN_SESSION_SLASH_COMMANDS.find(
				spec => spec.name === "context",
			)?.getTuiAutocompleteDescription;
			expect(hint?.({ ctx } as never)).toMatch(/^Context: \d+%/);
		} finally {
			await viewSession?.dispose();
			authStorage.close();
			tempDir.removeSync();
			restoreSettingsTestState(settingsState);
		}
	});

	it("shows the /context autocomplete hint as unavailable for a remote viewed session", () => {
		const command = BUILTIN_SESSION_SLASH_COMMANDS.find(spec => spec.name === "context");
		const runtime = {
			ctx: { viewSession: { getContextUsage: () => ({ percent: 10, tokens: 1, contextWindow: 10 }) } },
		};
		expect(command?.getTuiAutocompleteDescription?.(runtime as never)).toBe("Context: unavailable");
	});
});
