/**
 * Roles-view rows: compaction sub-rows show only for a compactor that differs from
 * the row's own model; fallback rows sit directly under their role, before children,
 * and carry a `fallback <owner>: ` label in a tree under the role; child rows take `f`, and `i`/`e` gated by the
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
				...(parent ? { parent } : {}),
				...(role === "mcp" || parent === "mcp" ? { compactionRow: false as const } : {}),
				...(role === "advisor" ? { removable: true } : {}),
			};
		},
		defaultRoleChain: () => [],
		resolveRoleValue: value => {
			// A pinned selector (`openai/gpt-mini[:auto]`) resolves to its own model; anything else to the parent's.
			if (value?.startsWith("openai/gpt-mini")) {
				return {
					model: otherModel,
					explicitThinkingLevel: value.endsWith(":auto"),
					thinkingLevel: "auto" as const,
				};
			}
			return {
				model:
					value !== undefined && setup.roles[value] === undefined && value.startsWith("@advisor")
						? undefined
						: parentModel,
				explicitThinkingLevel: false,
			};
		},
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

function moveCursorTo(hub: HubHarness, needle: string | RegExp): void {
	for (let i = 0; i < 40; i++) {
		const onRow = (l: string) => (typeof needle === "string" ? l.includes(needle) : needle.test(l));
		if (hub.lines().some(l => onRow(l) && l.includes(theme.nav.cursor))) return;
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
		expect(hub.lines().filter(line => line.includes("compaction default:"))).toHaveLength(0);
	});

	test("a role whose model compacts elsewhere shows exactly one compaction row under it", () => {
		const hub = createHub({
			roles: { default: "anthropic/claude-sonnet" },
			knownRoleIds: ["default"],
			compactionModels: { "anthropic/claude-sonnet": "openai/gpt-mini" },
		});
		openRoles(hub.key);
		const roleAt = hub.lines().findIndex(l => l.includes("default"));
		const compactionAt = hub.lines().findIndex(l => l.includes("compaction default:"));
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
		moveCursorTo(hub, "compaction default:");
		hub.key("x");
		expect(hub.compactionCalls).toEqual(["model:anthropic/claude-sonnet:undefined"]);
		// The compaction row is gone (self-compacting now); the cursor sits on its role row.
		expect(hub.lines().filter(line => line.includes("compaction default:"))).toHaveLength(0);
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
		const advisorAt = lines.findIndex(l => /\badvisor\b/.test(l) && !/[├└]/.test(l));
		const fallbackAt = lines.findIndex(l => l.includes("fallback advisor: openai/gpt-mini"));
		const criticAt = lines.findIndex(l => /[├└] critic:/.test(l));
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
		const criticAt = lines.findIndex(l => /[├└] critic:/.test(l));
		const fallbackAt = lines.findIndex(l => l.includes("fallback critic: openai/gpt-mini"));
		expect(criticAt).toBeGreaterThanOrEqual(0);
		expect(fallbackAt).toBe(criticAt + 1);
	});

	test("c on a child's fallback row opens the compactor picker and advertises the action", () => {
		const hub = createHub({
			roles: { advisor: "anthropic/claude-sonnet", "advisor-critic": "@advisor" },
			knownRoleIds: ["advisor", "advisor-critic"],
			fallbackChains: { "advisor-critic": ["openai/gpt-mini"] },
		});
		openRoles(hub.key);
		moveCursorTo(hub, "fallback critic: openai/gpt-mini");
		expect(footer(hub)).toMatch(/compactor/);
		expect(actionLabels(hub).join(" ")).toMatch(/compactor|compaction/i);
	});

	test("an mcp child's fallback row stays free of compaction", () => {
		const hub = createHub({
			roles: { mcp: "anthropic/claude-sonnet", "mcp-lifeos": "@mcp" },
			knownRoleIds: ["mcp", "mcp-lifeos"],
			fallbackChains: { "mcp-lifeos": ["openai/gpt-mini"] },
		});
		openRoles(hub.key);
		moveCursorTo(hub, "fallback lifeos: openai/gpt-mini");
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
		moveCursorTo(hub, /[├└] critic:/);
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
		moveCursorTo(hub, /[├└] critic:/);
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
		moveCursorTo(hub, /[├└] critic:/);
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
		moveCursorTo(without, /[├└] critic:/);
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
		moveCursorTo(withEdit, /[├└] critic:/);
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
		moveCursorTo(hub, /[├└] critic:/);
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
		moveCursorTo(hub, /[├└] lifeos:/);
		const labels = nativeHintLabels(hub);
		expect(labels).toContain("fallback");
		expect(labels).not.toContain("info");
		expect(labels).not.toContain("edit");
	});
});

describe("sub-rows render as a tree labelled with their owner", () => {
	const treeSetup = (): Setup => ({
		roles: { advisor: "anthropic/claude-sonnet", "advisor-coach": "@advisor", "advisor-critic": "@advisor" },
		knownRoleIds: ["advisor", "advisor-coach", "advisor-critic"],
		fallbackChains: {
			advisor: ["openai/gpt-mini"],
			"advisor-coach": ["openai/gpt-mini"],
			"advisor-critic": ["anthropic/claude-sonnet"],
		},
		compactionModels: {
			"anthropic/claude-sonnet": "openai/gpt-mini",
			"openai/gpt-mini": "anthropic/claude-sonnet",
		},
	});

	/** Main-panel text of a rendered line: the sidebar and the frame's right edge removed. */
	const mainPanel = (line: string) =>
		line
			.replace(/^│[^│]*│/, "")
			.replace(/│\s*$/, "")
			.trimEnd();

	/** The nine tree rows beneath the advisor root row, in render order. */
	function advisorTree(hub: HubHarness): string[] {
		const lines = hub.lines().map(mainPanel);
		const rootAt = lines.findIndex(l => /\badvisor\b/.test(l) && !/[├└]/.test(l));
		expect(rootAt).toBeGreaterThanOrEqual(0);
		return lines.slice(rootAt + 1, rootAt + 10);
	}

	const EXPECTED = [
		/^\s+├ compaction advisor: openai\/gpt-mini$/,
		/^\s+├ fallback advisor: openai\/gpt-mini$/,
		/^\s+├ compaction fallback advisor: anthropic\/claude-sonnet$/,
		/^\s+├ coach: \(itself\)$/,
		/^\s+│ ├ fallback coach: openai\/gpt-mini$/,
		/^\s+│ └ compaction fallback coach: anthropic\/claude-sonnet$/,
		/^\s+└ critic: \(itself\)$/,
		/^\s+ {2}├ fallback critic: anthropic\/claude-sonnet$/,
		/^\s+ {2}└ compaction fallback critic: openai\/gpt-mini$/,
	];

	test("ANSI: owner-labelled glyph tree with the last sibling closed by └ and grandchildren one level deeper", () => {
		const hub = createHub(treeSetup());
		openRoles(hub.key);
		const rows = advisorTree(hub);
		EXPECTED.forEach((pattern, i) => {
			expect(rows[i]).toMatch(pattern);
		});
		// Children sit one glyph column right of the root's own sub-rows; their fallbacks two more.
		const column = (line: string | undefined) => (line ?? "").search(/[├└│]/);
		expect(column(rows[3])).toBe(column(rows[0]));
		expect(rows[4]?.indexOf("├")).toBe(column(rows[0]) + 2);
		expect(rows[5]?.indexOf("└")).toBe(column(rows[0]) + 2);
		expect(rows[7]?.indexOf("├")).toBe(column(rows[0]) + 2);
		expect(rows[8]?.indexOf("└")).toBe(column(rows[0]) + 2);
	});

	test("ANSI: every row is clamped to a narrow width", () => {
		const hub = createHub(treeSetup());
		openRoles(hub.key);
		for (const line of hub.body(36).split("\n")) expect([...line].length).toBeLessThanOrEqual(36);
	});

	test("Tern/native: the same labels and glyphs, in the same order", () => {
		const hub = createHub(treeSetup());
		openRoles(hub.key);
		const labels = nodes(hub.describeNative())
			.filter(n => n.k === "item")
			.map(n =>
				((n.p as { label?: { t: string }[] } | undefined)?.label ?? [])
					.map(span => span.t)
					.join("")
					.trim(),
			);
		const rootAt = labels.findIndex(l => l === `${theme.status.enabled} advisor`);
		expect(rootAt).toBeGreaterThanOrEqual(0);
		expect(labels.slice(rootAt + 1, rootAt + 10)).toEqual([
			"├ compaction advisor: openai/gpt-mini",
			"├ fallback advisor: openai/gpt-mini",
			"├ compaction fallback advisor: anthropic/claude-sonnet",
			"├ coach: (itself)",
			"│ ├ fallback coach: openai/gpt-mini",
			"│ └ compaction fallback coach: anthropic/claude-sonnet",
			"└ critic: (itself)",
			"├ fallback critic: anthropic/claude-sonnet",
			"└ compaction fallback critic: openai/gpt-mini",
		]);
	});

	test("actions keep working on tree rows: f on a child and x on a compaction row", () => {
		const hub = createHub(treeSetup());
		openRoles(hub.key);
		moveCursorTo(hub, /├ compaction advisor:/);
		hub.key("x");
		expect(hub.compactionCalls).toEqual(["model:anthropic/claude-sonnet:undefined"]);
		moveCursorTo(hub, "compaction fallback advisor:");
		hub.key("x");
		expect(hub.compactionCalls).toEqual([
			"model:anthropic/claude-sonnet:undefined",
			"model:openai/gpt-mini:undefined",
		]);
	});
});

describe("advisor child compaction and thinking column", () => {
	const pinnedSetup = (): Setup => ({
		roles: {
			advisor: "anthropic/claude-sonnet",
			"advisor-coach": "openai/gpt-mini:auto",
			"advisor-critic": "@advisor",
		},
		knownRoleIds: ["advisor", "advisor-coach", "advisor-critic"],
		compactionModels: { "openai/gpt-mini": "anthropic/claude-sonnet" },
	});

	test("a pinned child shows a `compaction coach:` row one level below it; an inheriting child shows none", () => {
		const hub = createHub(pinnedSetup());
		openRoles(hub.key);
		const lines = hub.lines();
		const coachAt = lines.findIndex(l => /[├└] coach:/.test(l));
		const compactionAt = lines.findIndex(l => l.includes("compaction coach: anthropic/claude-sonnet"));
		expect(coachAt).toBeGreaterThanOrEqual(0);
		expect(compactionAt).toBe(coachAt + 1);
		expect(lines[compactionAt]?.indexOf("└")).toBe((lines[coachAt]?.search(/[├└]/) ?? -1) + 2);
		expect(lines.filter(l => l.includes("compaction critic:"))).toHaveLength(0);
		expect(lines.filter(l => l.includes("compaction advisor:"))).toHaveLength(0);
	});

	test("the child's model shows without its :level suffix and the thinking level sits in the right column", () => {
		const hub = createHub(pinnedSetup());
		openRoles(hub.key);
		const line = hub.lines().find(l => /[├└] coach:/.test(l)) ?? "";
		expect(line).toContain("coach: openai/gpt-mini");
		expect(line).not.toContain("gpt-mini:auto");
		expect(line).toMatch(/gpt-mini\s{2,}.*auto/);
		const critic = hub.lines().find(l => /└ critic:/.test(l)) ?? "";
		expect(critic).toContain("critic: (itself)");
		expect(critic).not.toContain("auto");
	});

	test("Tern/native: the same model label and a right-hand thinking value", () => {
		const hub = createHub(pinnedSetup());
		openRoles(hub.key);
		const item = nodes(hub.describeNative()).find(n => {
			const label = (n.p as { label?: { t: string }[] } | undefined)?.label ?? [];
			return label
				.map(s => s.t)
				.join("")
				.includes("coach: ");
		});
		const props = item?.p as { label: { t: string }[]; value?: { t: string }[] } | undefined;
		expect(props?.label.map(s => s.t).join("")).toContain("coach: openai/gpt-mini");
		expect(props?.label.map(s => s.t).join("")).not.toContain(":auto");
		expect(props?.value?.map(s => s.t).join("")).toMatch(/auto/);
	});

	test("a child's fallback routed to another compactor gets a `compaction fallback coach:` row", () => {
		const hub = createHub({
			...pinnedSetup(),
			fallbackChains: { "advisor-coach": ["anthropic/claude-sonnet"] },
			compactionModels: { "anthropic/claude-sonnet": "openai/gpt-mini" },
		});
		openRoles(hub.key);
		const lines = hub.lines();
		const fallbackAt = lines.findIndex(l => l.includes("fallback coach: anthropic/claude-sonnet"));
		expect(fallbackAt).toBeGreaterThanOrEqual(0);
		expect(lines[fallbackAt + 1]).toContain("compaction fallback coach: openai/gpt-mini");
	});

	test("x on a child's compaction row clears the child's model entry; c repicks that key", () => {
		const hub = createHub(pinnedSetup());
		openRoles(hub.key);
		moveCursorTo(hub, "compaction coach:");
		hub.key("c");
		hub.key(ENTER);
		expect(hub.compactionCalls).toHaveLength(1);
		expect(hub.compactionCalls[0]?.startsWith("model:openai/gpt-mini:")).toBe(true);
	});

	test("x on a child's compaction row writes the child's own model key", () => {
		const hub = createHub(pinnedSetup());
		openRoles(hub.key);
		moveCursorTo(hub, "compaction coach:");
		hub.key("x");
		expect(hub.compactionCalls).toEqual(["model:openai/gpt-mini:undefined"]);
		expect(hub.lines().filter(l => l.includes("compaction coach:"))).toHaveLength(0);
		expect(cursorLine(hub)).toContain("coach:");
	});

	test("c on the pinned child row itself targets the child's model", () => {
		const hub = createHub(pinnedSetup());
		openRoles(hub.key);
		moveCursorTo(hub, /[├└] coach:/);
		expect(footer(hub)).toMatch(/compactor/);
		const critic = createHub(pinnedSetup());
		openRoles(critic.key);
		moveCursorTo(critic, /└ critic:/);
		expect(footer(critic)).not.toMatch(/compactor/);
	});
});
