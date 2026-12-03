import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { TUI } from "../src/index";
import {
	type AdvisorConfigDeps,
	AdvisorConfigOverlayComponent,
	type AdvisorInstructionRef,
	type AdvisorResolvedInstructions,
	type WatchdogConfigDoc,
} from "../src/overlays/advisor-config";
import { applyHyperlinkSetting } from "../src/render/hyperlink";
import { getThemeByName, setThemeInstance } from "../src/theme";

const baseDeps: AdvisorConfigDeps = {
	getAvailableModels: () => [],
	browserSource: {
		revision: 0,
		defaultThinkingLevel: "high",
		modelProviderOrder: [],
		knownRoleIds: [],
		mruOrder: [],
		modelPerf: new Map(),
		getModelRole: () => undefined,
		getRoleInfo: role => ({ name: role, section: "chat", accepts: () => true }),
		defaultRoleChain: () => [],
		resolveRoleValue: () => ({ model: undefined, explicitThinkingLevel: false }),
	},
	defaultToolNames: new Set(["read", "grep", "glob"]),
	scopedModels: [],
	availableToolNames: [],
};

const PERSONA = "/tmp/omp-test-agent/personas/frustrated-user.md";
const RAW = "@personas/frustrated-user.md";

/** Drains the overlay's promise chains (resolve → cache → render); the stubs never touch real I/O or timers. */
const flush = async () => {
	for (let i = 0; i < 50; i++) await Promise.resolve();
};

/** Resolver and editor stubs over an in-memory "file"; nothing touches the real filesystem. */
function harness(refs: AdvisorInstructionRef[], initialBody = "FULL PERSONA TEXT") {
	let body = initialBody;
	const calls = {
		resolve: 0,
		noEditor: false,
		edited: [] as string[],
		notes: [] as string[],
		saved: undefined as WatchdogConfigDoc | undefined,
	};
	const deps: AdvisorConfigDeps = {
		...baseDeps,
		resolveInstructions: async text => {
			calls.resolve++;
			const result: AdvisorResolvedInstructions = { text: text.replace(RAW, body), refs };
			return result;
		},
		hasEditor: () => !calls.noEditor,
		editFile: async filePath => {
			calls.edited.push(filePath);
			body = "EDITED PERSONA TEXT";
			return body;
		},
	};
	const tui = { stop: () => {}, start: () => {}, requestRender: () => {} } as unknown as TUI;
	const overlay = new AdvisorConfigOverlayComponent(
		tui,
		deps,
		"user",
		{ advisors: [{ name: "Frustrated user", instructions: RAW }] },
		{
			loadDoc: async () => ({ advisors: [] }),
			save: async (_scope, doc) => {
				calls.saved = structuredClone(doc);
			},
			close: () => {},
			requestRender: () => {},
			notify: message => calls.notes.push(message),
		},
	);
	return { overlay, calls };
}

describe("advisor overlay @import instructions", () => {
	beforeAll(async () => {
		const theme = await getThemeByName("dark");
		if (!theme) throw new Error("theme unavailable");
		setThemeInstance(theme);
		applyHyperlinkSetting("always");
	});
	afterAll(() => applyHyperlinkSetting("auto"));

	it("previews the resolved text with a linked Source line and an edit hint", async () => {
		const { overlay } = harness([{ ref: RAW, path: PERSONA, exists: true }]);
		// The first frame shows the raw string and starts the resolution.
		expect(overlay.render(140).join("\n")).toContain(RAW);
		await flush();
		const frame = overlay.render(140).join("\n");
		expect(frame).toContain("FULL PERSONA TEXT");
		expect(frame).toContain("Source:");
		expect(frame).toContain(`file://${PERSONA}`);
		expect(frame).toContain("\x1b]8;");
		expect(frame).toContain("f edit referenced file");
	});

	it("warns about a missing referenced file and refuses to edit it", async () => {
		const { overlay, calls } = harness([{ ref: RAW, path: PERSONA, exists: false }]);
		overlay.render(140);
		await flush();
		const frame = overlay.render(140).join("\n");
		expect(frame).toContain("Missing file");
		expect(frame).toContain(PERSONA);
		overlay.handleInput("f");
		await flush();
		expect(calls.edited).toEqual([]);
		expect(calls.notes.join("\n")).toContain("missing");
	});

	it("f edits the resolved path, invalidates the cache and shows the new text", async () => {
		const { overlay, calls } = harness([{ ref: RAW, path: PERSONA, exists: true }]);
		overlay.render(140);
		await flush();
		expect(calls.resolve).toBe(1);

		overlay.handleInput("f");
		await flush();
		expect(calls.edited).toEqual([PERSONA]);
		expect(calls.resolve).toBe(2);
		const frame = overlay.render(140).join("\n");
		expect(frame).toContain("EDITED PERSONA TEXT");
		expect(frame).not.toContain("FULL PERSONA TEXT");
		expect(calls.notes).toEqual([`Saved ${PERSONA}`]);
	});

	it("offers a picker when instructions import several files", async () => {
		const other = "/tmp/omp-test-agent/personas/second.md";
		const { overlay, calls } = harness([
			{ ref: RAW, path: PERSONA, exists: true },
			{ ref: "@personas/second.md", path: other, exists: true },
		]);
		overlay.render(140);
		await flush();
		overlay.handleInput("f");
		await flush();
		const picker = overlay.render(140).join("\n");
		expect(picker).toContain("@personas/second.md");
		overlay.handleInput("\x1b[B");
		overlay.handleInput("\r");
		await flush();
		expect(calls.edited).toEqual([other]);
	});

	it("keeps the raw @ref in the document through an edit and a save", async () => {
		const { overlay, calls } = harness([{ ref: RAW, path: PERSONA, exists: true }]);
		overlay.render(140);
		await flush();
		overlay.handleInput("f");
		await flush();
		// Roster: advisor, add, shared, scope, save.
		for (let i = 0; i < 4; i++) overlay.handleInput("\x1b[B");
		overlay.handleInput("\r");
		await flush();
		expect(calls.saved).toBeDefined();
		expect(calls.saved?.advisors).toEqual([{ name: "Frustrated user", instructions: RAW }]);
	});

	it("does not suspend the TUI when no editor is configured", async () => {
		const { overlay, calls } = harness([{ ref: RAW, path: PERSONA, exists: true }]);
		calls.noEditor = true;
		overlay.render(140);
		await flush();
		overlay.handleInput("f");
		await flush();
		expect(calls.edited).toEqual([]);
		expect(calls.notes.join("\n")).toContain("No editor configured");
	});

	it("ignores f when the instructions import nothing", async () => {
		const { overlay, calls } = harness([]);
		overlay.render(140);
		await flush();
		overlay.handleInput("f");
		await flush();
		expect(calls.edited).toEqual([]);
		expect(overlay.render(140).join("\n")).not.toContain("f edit referenced file");
	});
});
