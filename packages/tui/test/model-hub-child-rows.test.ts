/**
 * Roles-view rows: compaction sub-rows show only for a compactor that differs from
 * the row's own model; fallback rows sit directly under their role, before children,
 * and carry a `fallback: ` label; child rows take `f`, and `i`/`e` gated by the
 * host's child-role callbacks.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { TspPickerProps } from "@oh-my-pi/pi-wire";
import type { DescribeContext, NativeNode } from "../src/native/node";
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
const nativeCx: DescribeContext = { ...pickerCx, supports: () => false };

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

const TEMPLATES: ChildRoleTemplate[] = [{ id: "critic", label: "Constructive critic" }];

interface Setup {
	roles: Record<string, string>;
	knownRoleIds: string[];
	fallbackChains?: Record<string, string[]>;
	compactionModels?: Record<string, string>;
	/** Host facts for child rows; absent means `getChildRoleInfo` is not wired. */
	childInfo?: boolean;
	/** Whether `onEditChildRole` is wired. */
	childEdit?: boolean;
}

function createSource(setup: Setup): ModelHubSource {
	return {
		revision: 0,
		disabledProviders: [],
		get fallbackChains() {
			return setup.fallbackChains ?? {};
		},
		get compactionModels() {
			return setup.compactionModels ?? {};
		},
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
			const parent = role.startsWith("advisor-") ? "advisor" : role.startsWith("mcp-") ? "mcp" : undefined;
			return {
				name: role,
				section: "chat",
				accepts: () => true,
				...(parent ? { parent, compactionRow: false as const } : {}),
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
	find: (provider, id) => [parentModel, otherModel].find(m => m.provider === provider && m.id === id),
	refresh: async () => {},
	refreshProvider: async () => {},
};

interface HubHarness {
	body(width?: number): string;
	lines(): string[];
	describe(): TspPickerProps;
	describeNative(): NativeNode;
	fallbackCalls: { role: string; chain: string[] }[];
	compactionCalls: string[];
	childEdits: string[];
	key(data: string): void;
	flush(): Promise<void>;
}

function createHub(setup: Setup): HubHarness {
	const fallbackCalls: { role: string; chain: string[] }[] = [];
	const compactionCalls: string[] = [];
	const childEdits: string[] = [];
	const callbacks: ModelHubCallbacks = {
		onAssign: (_m, role, _t, selector) => {
			if (selector) setup.roles[role] = selector;
			return true;
		},
		onUnassign: () => {},
		onCancel: () => {},
		listChildTemplates: parent => (parent === "advisor" ? TEMPLATES : []),
		onAddChildRole: async (_parent, templateId) => {
			const roleId = `advisor-${templateId}`;
			setup.knownRoleIds.push(roleId);
			setup.roles[roleId] = "@advisor";
			return roleId;
		},
		onRemoveChildRole: async () => {},
		onFallbackChainChange: (role, chain) => {
			fallbackCalls.push({ role, chain: [...chain] });
			setup.fallbackChains = { ...setup.fallbackChains, [role]: [...chain] };
		},
		onCompactionModelChange: (selector, compactor) => {
			compactionCalls.push(`model:${selector}:${compactor}`);
			const next = { ...setup.compactionModels };
			if (compactor === undefined) delete next[selector];
			else next[selector] = compactor;
			setup.compactionModels = next;
		},
		...(setup.childInfo
			? {
					getChildRoleInfo: role => ({
						description: `Facts for ${role}`,
						details: [["Parent:", "advisor"]],
						editable: true,
					}),
				}
			: {}),
		...(setup.childEdit
			? {
					onEditChildRole: (role, parent) => {
						childEdits.push(`${role}:${parent}`);
					},
				}
			: {}),
	};
	const scoped: ScopedModelItem[] = [{ model: parentModel }, { model: otherModel }];
	const source = createSource(setup);
	const hub = new ModelHubComponent(tuiStub, source, registryStub, scoped, callbacks);
	const lines = () => hub.render(120).map(line => line.replace(ANSI_PATTERN, ""));
	return {
		body: (width = 120) =>
			hub
				.render(width)
				.map(line => line.replace(ANSI_PATTERN, ""))
				.join("\n"),
		lines,
		describe: () => {
			const root = hub.describe(pickerCx);
			if (root.k !== "picker" || !root.p) throw new Error(`expected a picker root, got ${root.k}`);
			return root.p;
		},
		describeNative: () => hub.describe(nativeCx),
		fallbackCalls,
		compactionCalls,
		childEdits,
		key: data => hub.handleInput(data),
		// The fallback/compaction callbacks are sync; the add-child callback is async.
		flush: async () => {
			for (let i = 0; i < 4; i++) await Promise.resolve();
		},
	};
}

const UP = "\x1b[A";
const DOWN = "\x1b[B";
const ENTER = "\r";

function openRoles(key: (data: string) => void): void {
	key(UP);
	key(ENTER);
}

function moveCursorTo(hub: HubHarness, needle: string): void {
	for (let i = 0; i < 40; i++) {
		if (hub.lines().some(l => l.includes(needle) && l.includes(theme.nav.cursor))) return;
		hub.key(DOWN);
	}
	throw new Error(`cursor never reached a row containing "${needle}"`);
}

function cursorLine(hub: HubHarness): string {
	const line = hub.lines().find(l => l.includes(theme.nav.cursor));
	if (!line) throw new Error("no cursor row rendered");
	return line;
}

function footer(hub: HubHarness): string {
	const line = hub.lines().find(l => l.includes(" rows · "));
	if (!line) throw new Error("Roles footer not rendered");
	return line;
}

function actionLabels(hub: HubHarness): string[] {
	return (hub.describe().actions ?? []).map(action => action.label);
}

beforeAll(async () => {
	await initTheme(false);
});

describe("compaction sub-rows show only for a differing compactor", () => {
	test("a self-compacting role has no compaction row", () => {
		const hub = createHub({ roles: { default: "anthropic/claude-sonnet" }, knownRoleIds: ["default"] });
		openRoles(hub.key);
		expect(hub.body()).toContain("default");
		expect(hub.lines().filter(line => line.includes("compaction:"))).toHaveLength(0);
	});

	test("a role whose model compacts elsewhere shows exactly one compaction row under it", () => {
		const hub = createHub({
			roles: { default: "anthropic/claude-sonnet" },
			knownRoleIds: ["default"],
			compactionModels: { "anthropic/claude-sonnet": "openai/gpt-mini" },
		});
		openRoles(hub.key);
		const roleAt = hub.lines().findIndex(l => l.includes("default"));
		const compactionAt = hub.lines().findIndex(l => l.includes("compaction:"));
		expect(compactionAt).toBe(roleAt + 1);
	});

	test("c on a self-compacting role opens the compactor picker and commits", () => {
		const hub = createHub({ roles: { default: "anthropic/claude-sonnet" }, knownRoleIds: ["default"] });
		openRoles(hub.key);
		moveCursorTo(hub, "default");
		hub.key("c");
		hub.key(ENTER);
		expect(hub.compactionCalls).toHaveLength(1);
		expect(hub.compactionCalls[0]?.startsWith("model:anthropic/claude-sonnet:")).toBe(true);
	});

	test("m is inert on a self-compacting role and no cycle UI is rendered", () => {
		const hub = createHub({ roles: { default: "anthropic/claude-sonnet" }, knownRoleIds: ["default"] });
		openRoles(hub.key);
		moveCursorTo(hub, "default");
		hub.key("m");
		expect(hub.compactionCalls).toEqual([]);
		expect(hub.body(220)).not.toContain("Compaction model for");
		expect(footer(hub)).not.toMatch(/cycle|⟳/);
		expect(actionLabels(hub).join(" ")).not.toMatch(/cycle/i);
		expect(JSON.stringify(hub.describe())).not.toMatch(/cycle/i);
	});

	test("x on a compaction row clears its compactor and parks the cursor on the subject row", () => {
		const hub = createHub({
			roles: { default: "anthropic/claude-sonnet", other: "openai/gpt-mini" },
			knownRoleIds: ["default", "other"],
			compactionModels: { "anthropic/claude-sonnet": "openai/gpt-mini" },
		});
		openRoles(hub.key);
		moveCursorTo(hub, "compaction:");
		hub.key("x");
		expect(hub.compactionCalls).toEqual(["model:anthropic/claude-sonnet:undefined"]);
		// The compaction row is gone (self-compacting now); the cursor sits on its role row.
		expect(hub.lines().filter(line => line.includes("compaction:"))).toHaveLength(0);
		expect(cursorLine(hub)).toContain("default");
	});

	test("the footer row count equals the number of listed items", () => {
		const hub = createHub({
			roles: { advisor: "anthropic/claude-sonnet", "advisor-critic": "@advisor" },
			knownRoleIds: ["advisor", "advisor-critic"],
			fallbackChains: { advisor: ["openai/gpt-mini"] },
			compactionModels: { "anthropic/claude-sonnet": "openai/gpt-mini" },
		});
		openRoles(hub.key);
		const props = hub.describe();
		expect(props.total).toBe((props.items ?? []).length);
	});
});

describe("fallback rows sit under their role and carry a label", () => {
	test("a role's fallback row renders right after the role and before its children", () => {
		const hub = createHub({
			roles: { advisor: "anthropic/claude-sonnet", "advisor-critic": "@advisor" },
			knownRoleIds: ["advisor", "advisor-critic"],
			fallbackChains: { advisor: ["openai/gpt-mini"] },
		});
		openRoles(hub.key);
		const lines = hub.lines();
		const advisorAt = lines.findIndex(l => /\badvisor\b/.test(l) && !l.includes("↳"));
		const fallbackAt = lines.findIndex(l => l.includes("fallback: openai/gpt-mini"));
		const criticAt = lines.findIndex(l => l.includes("↳") && l.includes("critic:"));
		expect(advisorAt).toBeGreaterThanOrEqual(0);
		expect(fallbackAt).toBe(advisorAt + 1);
		expect(criticAt).toBeGreaterThan(fallbackAt);
	});

	test("a child's fallback row renders directly under that child", () => {
		const hub = createHub({
			roles: { advisor: "anthropic/claude-sonnet", "advisor-critic": "@advisor" },
			knownRoleIds: ["advisor", "advisor-critic"],
			fallbackChains: { "advisor-critic": ["openai/gpt-mini"] },
		});
		openRoles(hub.key);
		const lines = hub.lines();
		const criticAt = lines.findIndex(l => l.includes("↳") && l.includes("critic:"));
		const fallbackAt = lines.findIndex(l => l.includes("fallback: openai/gpt-mini"));
		expect(criticAt).toBeGreaterThanOrEqual(0);
		expect(fallbackAt).toBe(criticAt + 1);
	});

	test("c on a child's fallback row is inert and advertises no compactor action", () => {
		const hub = createHub({
			roles: { advisor: "anthropic/claude-sonnet", "advisor-critic": "@advisor" },
			knownRoleIds: ["advisor", "advisor-critic"],
			fallbackChains: { "advisor-critic": ["openai/gpt-mini"] },
		});
		openRoles(hub.key);
		moveCursorTo(hub, "fallback: openai/gpt-mini");
		expect(footer(hub)).not.toMatch(/compactor/);
		expect(actionLabels(hub).join(" ")).not.toMatch(/compaction|compactor/i);
		hub.key("c");
		expect(hub.compactionCalls).toEqual([]);
		expect(hub.body(220)).not.toContain("Compaction model for");
	});
});

describe("f and child-row info/edit", () => {
	test("f on a child row stores the fallback under the child role id", async () => {
		const hub = createHub({
			roles: { advisor: "anthropic/claude-sonnet", "advisor-critic": "@advisor" },
			knownRoleIds: ["advisor", "advisor-critic"],
		});
		openRoles(hub.key);
		moveCursorTo(hub, "↳ critic:");
		hub.key("f");
		hub.key(ENTER);
		await hub.flush();
		expect(hub.fallbackCalls).toHaveLength(1);
		expect(hub.fallbackCalls[0]?.role).toBe("advisor-critic");
		expect(hub.fallbackCalls[0]?.chain).toHaveLength(1);
	});

	test("without getChildRoleInfo the child row offers no info action", () => {
		const hub = createHub({
			roles: { advisor: "anthropic/claude-sonnet", "advisor-critic": "@advisor" },
			knownRoleIds: ["advisor", "advisor-critic"],
		});
		openRoles(hub.key);
		moveCursorTo(hub, "↳ critic:");
		expect(actionLabels(hub)).not.toContain("Info");
		hub.key("i");
		expect(hub.body()).not.toContain("Facts for advisor-critic");
	});

	test("with getChildRoleInfo, i opens the host facts for the child row", () => {
		const hub = createHub({
			roles: { advisor: "anthropic/claude-sonnet", "advisor-critic": "@advisor" },
			knownRoleIds: ["advisor", "advisor-critic"],
			childInfo: true,
		});
		openRoles(hub.key);
		moveCursorTo(hub, "↳ critic:");
		expect(actionLabels(hub)).toContain("Info");
		hub.key("i");
		expect(hub.body()).toContain("Facts for advisor-critic");
	});

	test("e opens the child editor only when onEditChildRole is wired", () => {
		const without = createHub({
			roles: { advisor: "anthropic/claude-sonnet", "advisor-critic": "@advisor" },
			knownRoleIds: ["advisor", "advisor-critic"],
		});
		openRoles(without.key);
		moveCursorTo(without, "↳ critic:");
		expect(actionLabels(without)).not.toContain("Edit");
		without.key("e");
		expect(without.childEdits).toEqual([]);

		const withEdit = createHub({
			roles: { advisor: "anthropic/claude-sonnet", "advisor-critic": "@advisor" },
			knownRoleIds: ["advisor", "advisor-critic"],
			childInfo: true,
			childEdit: true,
		});
		openRoles(withEdit.key);
		moveCursorTo(withEdit, "↳ critic:");
		expect(actionLabels(withEdit)).toContain("Edit");
		withEdit.key("e");
		expect(withEdit.childEdits).toEqual(["advisor-critic:advisor"]);
	});
});

/** Every node in a native tree, depth-first. */
function nodes(root: NativeNode): NativeNode[] {
	return [root, ...(root.c ?? []).flatMap(child => ("k" in child ? nodes(child) : []))];
}

/** Labels of the Tern/native key-hint row, one per hint (its keycaps are skipped). */
function nativeHintLabels(hub: HubHarness): string[] {
	const row = nodes(hub.describeNative()).find(n => n.k === "row" && n.p?.role === "omp.overlay.hints");
	if (!row) throw new Error("native key-hint row not described");
	return (row.c ?? []).flatMap(group =>
		"k" in group
			? nodes(group)
					.filter(n => n.k === "text")
					.map(n => n.p?.text ?? n.p?.spans?.map(s => s.t).join("") ?? "")
			: [],
	);
}

describe("Tern/native key hints for child rows", () => {
	test("an advisor child offers fallback, info and edit", () => {
		const hub = createHub({
			roles: { advisor: "anthropic/claude-sonnet", "advisor-critic": "@advisor" },
			knownRoleIds: ["advisor", "advisor-critic"],
			childInfo: true,
			childEdit: true,
		});
		openRoles(hub.key);
		moveCursorTo(hub, "↳ critic:");
		const labels = nativeHintLabels(hub);
		expect(labels).toContain("fallback");
		expect(labels).toContain("info");
		expect(labels).toContain("edit");
	});

	test("an mcp child with onEditChildRole wired but not editable offers fallback, not info or edit", () => {
		const hub = createHub({
			roles: { mcp: "anthropic/claude-sonnet", "mcp-lifeos": "@mcp" },
			knownRoleIds: ["mcp", "mcp-lifeos"],
			childEdit: true,
		});
		openRoles(hub.key);
		moveCursorTo(hub, "↳ lifeos:");
		const labels = nativeHintLabels(hub);
		expect(labels).toContain("fallback");
		expect(labels).not.toContain("info");
		expect(labels).not.toContain("edit");
	});
});
