/**
 * `advisor-*` roles nest under the built-in `advisor` role: children render beneath
 * their parent, carry no compaction sub-row, `a` adds from the persona catalog without
 * filtering duplicates, and `x` is a two-step reset/remove.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { TspPickerProps } from "@oh-my-pi/pi-wire";
import type { DescribeContext } from "../src/native/node";
import {
	type ChildRoleTemplate,
	ModelHubComponent,
	type ModelHubCallbacks,
	type ModelHubRegistry,
	type ModelHubSource,
	type ScopedModelItem,
} from "../src/overlays/model-hub";
import { initTheme } from "../src/theme";
import { theme } from "../src/theme/theme";
import type { TUI } from "../src/index";

const ANSI_PATTERN = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const tuiStub = { requestRender: () => {}, terminal: { rows: 30 } } as unknown as TUI;
const pickerCx: DescribeContext = {
	cols: 120,
	reduceMotion: false,
	dark: true,
	supports: () => true,
	feature: () => true,
};

function model(provider: string, id: string) {
	return buildModel({
		id,
		name: id,
		api: "ollama-chat",
		provider,
		baseUrl: "https://example.com",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 1024,
	});
}

const parentModel = model("anthropic", "claude-sonnet");
const otherModel = model("openai", "gpt-mini");

const TEMPLATES: ChildRoleTemplate[] = [
	{ id: "critic", label: "Constructive critic" },
	{ id: "coach", label: "Session coach" },
	{ id: "security", label: "Security adversary" },
];

interface Setup {
	roles: Record<string, string>;
	knownRoleIds: string[];
	/** Templates offered by the `advisor` parent; absent means no `a` hint. */
	templates?: ChildRoleTemplate[];
}

function createSource(setup: Setup): ModelHubSource {
	return {
		revision: 0,
		disabledProviders: [],
		fallbackChains: {},
		compactionModels: {},
		modelRoleStorage: "global",
		getProjectModelRole: () => undefined,
		getGlobalModelRole: role => setup.roles[role],
		getModelRoleSource: () => "default",
		defaultThinkingLevel: "high",
		modelProviderOrder: [],
		knownRoleIds: setup.knownRoleIds,
		mruOrder: [],
		modelPerf: new Map(),
		getModelRole: role => setup.roles[role],
		getRoleInfo: role => {
			const childOfAdvisor = role.startsWith("advisor-");
			const childOfMcp = role.startsWith("mcp-");
			return {
				name: role,
				section: "chat",
				accepts: () => true,
				...(childOfAdvisor ? { parent: "advisor" } : {}),
				...(childOfMcp ? { parent: "mcp" } : {}),
				...(role === "mcp" || childOfMcp || childOfAdvisor ? { compactionRow: false as const } : {}),
				...(role === "advisor" ? { removable: true } : {}),
			};
		},
		defaultRoleChain: () => [],
		resolveRoleValue: value => ({
			model:
				value !== undefined && setup.roles[value] === undefined && value.startsWith("@advisor")
					? undefined
					: parentModel,
			explicitThinkingLevel: false,
		}),
	};
}

const registryStub: ModelHubRegistry = {
	getError: () => undefined,
	getAvailable: () => [],
	getAll: () => [],
	authStorage: { keys: { source: () => undefined } },
	getDiscoverableProviders: () => [],
	getProviderDiscoveryState: () => undefined,
	find: () => undefined,
	refresh: async () => {},
	refreshProvider: async () => {},
};

interface HubHarness {
	body(): string;
	lines(): string[];
	describe(): TspPickerProps;
	assigned: string[];
	added: { parent: string; templateId: string }[];
	removed: string[];
	key(data: string): void;
	flush(): Promise<void>;
}

function createHub(setup: Setup): HubHarness {
	const assigned: string[] = [];
	const added: { parent: string; templateId: string }[] = [];
	const removed: string[] = [];
	const callbacks: ModelHubCallbacks = {
		onAssign: (_m, role, _t, selector) => {
			assigned.push(`${role}:${selector}`);
			if (selector) setup.roles[role] = selector;
			return true;
		},
		onUnassign: () => {},
		onCancel: () => {},
		listChildTemplates: parent => (parent === "advisor" ? (setup.templates ?? []) : []),
		onAddChildRole: async (parent, templateId) => {
			added.push({ parent, templateId });
			let roleId = `advisor-${templateId}`;
			for (let suffix = 2; setup.knownRoleIds.includes(roleId); suffix++) {
				roleId = `advisor-${templateId}-${suffix}`;
			}
			setup.knownRoleIds.push(roleId);
			setup.roles[roleId] = "@advisor";
			return roleId;
		},
		onRemoveChildRole: async role => {
			removed.push(role);
			setup.knownRoleIds = setup.knownRoleIds.filter(id => id !== role);
			delete setup.roles[role];
		},
	};
	const scoped: ScopedModelItem[] = [{ model: parentModel }, { model: otherModel }];
	const hub = new ModelHubComponent(tuiStub, createSource(setup), registryStub, scoped, callbacks);
	const lines = () => hub.render(120).map(line => line.replace(ANSI_PATTERN, ""));
	return {
		body: () => lines().join("\n"),
		lines,
		describe: () => {
			const root = hub.describe(pickerCx);
			if (root.k !== "picker" || !root.p) throw new Error(`expected a picker root, got ${root.k}`);
			return root.p;
		},
		assigned,
		added,
		removed,
		key: data => hub.handleInput(data),
		// The add/remove callbacks are async; drain their microtask chain without a wall-clock wait.
		flush: async () => {
			for (let i = 0; i < 4; i++) await Promise.resolve();
		},
	};
}

const UP = "\x1b[A";
const DOWN = "\x1b[B";
const LEFT = "\x1b[D";
const ENTER = "\r";

function openRoles(key: (data: string) => void): void {
	key(UP);
	key(ENTER);
}

function moveCursorTo(hub: HubHarness, needle: string | RegExp): void {
	for (let i = 0; i < 40; i++) {
		const onRow = (l: string) => (typeof needle === "string" ? l.includes(needle) : needle.test(l));
		if (hub.lines().some(l => onRow(l) && l.includes(theme.nav.cursor))) return;
		hub.key(DOWN);
	}
	throw new Error(`cursor never reached a row containing "${needle}"`);
}

function footer(hub: HubHarness): string {
	const line = hub.lines().find(l => l.includes(" rows · "));
	if (!line) throw new Error("Roles footer not rendered");
	return line;
}

function stripLabels(hub: HubHarness): string[] {
	const strip = hub.describe().strip;
	if (!strip) throw new Error("expected an open strip");
	return (strip.items ?? []).map(item => String(item.label));
}

beforeAll(async () => {
	await initTheme(false);
});

describe("advisor roles nest under advisor", () => {
	const setup = (): Setup => ({
		roles: { advisor: "anthropic/claude-sonnet", "advisor-critic": "@advisor", "advisor-coach": "openai/gpt-mini" },
		knownRoleIds: ["advisor", "advisor-critic", "advisor-coach"],
		templates: TEMPLATES,
	});

	test("children render beneath advisor; a self-compacting parent shows no compaction row and children have none", () => {
		const hub = createHub(setup());
		openRoles(hub.key);
		const lines = hub.lines();
		const advisorAt = lines.findIndex(l => /\badvisor\b/.test(l) && !/[├└]/.test(l));
		const criticAt = lines.findIndex(l => /[├└] critic:/.test(l));
		const coachAt = lines.findIndex(l => /[├└] coach:/.test(l));
		expect(advisorAt).toBeGreaterThanOrEqual(0);
		// Children sort by role id: advisor-coach before advisor-critic.
		expect(coachAt).toBeGreaterThan(advisorAt);
		expect(criticAt).toBeGreaterThan(coachAt);
		expect(hub.body()).toContain("critic: (itself)");
		expect(hub.body()).toContain("coach: openai/gpt-mini");
		// The parent compacts itself (no compactionModels entry), so no compaction sub-row renders.
		expect(hub.lines().filter(line => line.includes("compaction:"))).toHaveLength(0);
		const items = hub.describe().items ?? [];
		expect(items.filter(item => item.id === "childRole:advisor-critic")).toHaveLength(1);
		expect(items.some(item => item.id === "role:advisor-critic")).toBe(false);
	});

	test("the All tab count includes advisor children", () => {
		const hub = createHub(setup());
		openRoles(hub.key);
		const props = hub.describe();
		const roles = (props.items ?? []).filter(row => /^(role|childRole):/.test(row.id ?? ""));
		expect(roles).toHaveLength(3);
		expect(props.tabs?.find(tab => tab.id === "all")?.count).toBe(roles.length);
		expect(props.total).toBe((props.items ?? []).length);
	});

	test("a on the advisor parent lists every template, including already-added personas", () => {
		const hub = createHub(setup());
		openRoles(hub.key);
		moveCursorTo(hub, "advisor");
		expect(footer(hub)).toContain("add");
		hub.key("a");
		expect(stripLabels(hub)).toEqual(["Constructive critic", "Session coach", "Security adversary"]);
		// The strip's action bar offers Add child, not Assign / clear.
		expect((hub.describe().actions ?? []).map(action => action.label)).toEqual(["Add child", "Cancel"]);
	});

	test("a on a child opens the same list, and adding critic twice lands on critic 2", async () => {
		const state = setup();
		const hub = createHub(state);
		openRoles(hub.key);
		moveCursorTo(hub, /[├└] critic:/);
		hub.key("a");
		hub.key(ENTER);
		await hub.flush();
		expect(hub.added).toEqual([{ parent: "advisor", templateId: "critic" }]);
		expect(state.knownRoleIds).toContain("advisor-critic-2");
		// The row label drops the `advisor-` prefix and shows the duplicate suffix as ` 2`.
		expect(hub.body()).toMatch(/[├└] critic 2: \(itself\)/);
		// The cursor follows the newly created child.
		expect(hub.lines().some(l => /[├└] critic 2:/.test(l) && l.includes(theme.nav.cursor))).toBe(true);

		moveCursorTo(hub, /[├└] critic 2:/);
		hub.key("a");
		hub.key(ENTER);
		await hub.flush();
		expect(hub.added[1]).toEqual({ parent: "advisor", templateId: "critic" });
		expect(state.knownRoleIds).toContain("advisor-critic-3");
	});

	test("x on a pinned child resets to @advisor and removes nothing", () => {
		const state = setup();
		state.roles["advisor-coach"] = "openai/gpt-mini";
		const hub = createHub(state);
		openRoles(hub.key);
		moveCursorTo(hub, /[├└] coach:/);
		expect(footer(hub)).toContain("use advisor");
		hub.key("x");
		expect(hub.assigned).toContain("advisor-coach:@advisor");
		expect(hub.removed).toEqual([]);
	});

	test("a second x on an inheriting child asks for confirmation, then removes it", async () => {
		const state = setup();
		const hub = createHub(state);
		openRoles(hub.key);
		moveCursorTo(hub, /[├└] critic:/);
		expect(footer(hub)).toContain("remove");
		hub.key("x");
		const strip = hub.describe().strip;
		expect(strip?.items?.map(item => item.label)).toEqual(["Remove", "Keep"]);
		// The confirmation strip's action bar offers Remove / Keep, not Assign / clear.
		expect((hub.describe().actions ?? []).map(action => action.label)).toEqual(["Remove", "Keep"]);
		// Keep is preselected: Left moves to Remove, Enter confirms.
		hub.key(LEFT);
		hub.key(ENTER);
		await hub.flush();
		expect(hub.removed).toEqual(["advisor-critic"]);
		expect(state.knownRoleIds).not.toContain("advisor-critic");
	});

	test("mcp rows never gain add or removal", () => {
		const hub = createHub({
			roles: { mcp: "anthropic/claude-sonnet", "mcp-lifeos": "@mcp" },
			knownRoleIds: ["mcp", "mcp-lifeos"],
			templates: TEMPLATES,
		});
		openRoles(hub.key);
		moveCursorTo(hub, /[├└] lifeos:/);
		const line = footer(hub);
		expect(line).toContain("use mcp");
		expect(line).not.toContain("remove");
		expect(line).not.toContain("add");
		hub.key("a");
		expect(hub.describe().strip).toBeNull();
	});
});
