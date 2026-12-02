/**
 * Phase C: judge-selected, task-scoped advisors.
 *
 * The coordinator judges a typed roster decision at task start and at phase
 * boundaries, applies the result with the existing in-memory
 * {@link SessionAdvisors.applyAdvisorConfigs} live-apply hook, and restores the
 * complete manual roster when the temporary roster expires. It never writes
 * `WATCHDOG.yml` or `modelRoles`: automatic selection is a session-local view
 * of existing persona definitions, not an `/model` add.
 *
 * A judge failure or an invalid answer preserves the complete manual roster
 * with its configured cadence and models. A valid verdict selecting zero
 * advisors is a deliberate suspension, never a failure fallback.
 */
import type { AgentMessage, AgentTelemetryConfig } from "@oh-my-pi/pi-agent-core";
import {
	type Answer,
	type Judge,
	type JudgmentRequest,
	type JudgmentResult,
	type Model,
	type Questions,
	judgeQuestions,
	renderQuestion,
} from "@oh-my-pi/pi-ai";
import type { AdvisorConfig, AdvisorReviewMode } from "@oh-my-pi/pi-tui/overlays/advisor-config";
import type { TodoPhase } from "@oh-my-pi/pi-tui/tools/todo";
import { logger } from "@oh-my-pi/pi-utils";
import { slugifyAdvisorName } from "../advisor";
import { loadPersonaCatalog, type PersonaCatalogEntry, type PersonaCatalogLoad } from "../advisor/personas";
import { formatModelString, resolveModelOverride } from "../config/model-resolver";
import type { ModelRegistry } from "../config/model-registry";
import type { Settings } from "../config/settings";
import { cfgAdvisorRosterCandidateTimeoutMs, cfgAdvisorRosterFailureNotifyCommand } from "../advisor/settings";
import { type JudgmentDecision, JudgmentUnavailableError, resolveJudge, type JudgmentUsage } from "../judgment";
import questionFile from "../prompts/judge/advisor-roster.json" with { type: "json" };
import { isAdvisorCard } from "./queued-messages";

const QUESTIONS = judgeQuestions(questionFile);

/** Model labels offered per advisor question; enough for a real session pool without an unbounded question set. */
const MAX_MODEL_CHOICES = 24;
/** Bounds on the task state the judge sees. */
const MAX_TASK_CHARS = 4000;
const MAX_PATHS = 40;
const MAX_FINDINGS = 5;
const MAX_FINDING_CHARS = 300;

/** When a temporary roster expires and the manual roster returns. */
export type AdvisorRosterExpiry = "task-end" | "phase-end";
/** The boundary a judgment answers for. */
export type AdvisorRosterBoundary = "task-start" | "phase" | "final";
/** Thinking levels the judge may append to a selected advisor's model selector. */
export const ADVISOR_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type AdvisorEffort = (typeof ADVISOR_EFFORT_LEVELS)[number];

/** One selected advisor for the current task or phase. */
export interface AdvisorRosterSelection {
	slug: string;
	reviewMode: AdvisorReviewMode;
	reviewInterval: number;
	/** Validated model selector, already carrying the judge's effort suffix when one was chosen. */
	model?: string;
	effort?: AdvisorEffort;
	expiresAt: AdvisorRosterExpiry;
}

/** Signals both judge boundaries share. */
export interface AdvisorRosterComplexity {
	turns: number;
	toolCalls: number;
	changedPaths: number;
	corrections: number;
	solutionReached: boolean;
}

export interface AdvisorRosterRequestInput {
	boundary: AdvisorRosterBoundary;
	task: string;
	phase?: string;
	catalog: readonly PersonaCatalogEntry[];
	manual: readonly AdvisorConfig[];
	currentModel?: string;
	/** Explicit model selectors offered to the judge; validated on the way back. */
	modelSelectors: readonly string[];
	changedPaths: readonly string[];
	riskMarkers: readonly string[];
	previousFindings: readonly string[];
	complexity: AdvisorRosterComplexity;
	/** Ask the judge when the roster should expire; omitted on the final boundary, which always ends the task. */
	askExpiry: boolean;
}

/** A built request plus the model labels its answers may legitimately name. */
export interface AdvisorRosterRequest {
	request: JudgmentRequest<Questions>;
	modelChoices: string[];
}

export interface AdvisorRosterParseOptions {
	catalog: readonly PersonaCatalogEntry[];
	manual: readonly AdvisorConfig[];
	modelChoices: readonly string[];
	/** Expiry used on the final boundary, where no expiry question is asked. */
	defaultExpiry: AdvisorRosterExpiry;
	askExpiry: boolean;
	/** Explicit-selector validator; role aliases are accepted internally and never reach it. */
	validateModel?: (selector: string) => boolean;
}

/** Raised when a judge answer is malformed, names an unknown slug, or carries an invalid value. */
export class AdvisorRosterError extends Error {
	constructor(message: string) {
		super(`advisor roster: ${message}`);
		this.name = "AdvisorRosterError";
	}
}

/** Stable prefix of {@link AdvisorRosterUnavailableError} messages; turn recovery matches it to keep the stop non-retryable. */
export const ADVISOR_ROSTER_UNAVAILABLE_PREFIX = "advisor roster unavailable at ";
/** Raised when every judge candidate failed; the boundary decides whether the task stops. */
export class AdvisorRosterUnavailableError extends Error {
	readonly boundary: AdvisorRosterBoundary;
	readonly reasons: readonly string[];
	constructor(boundary: AdvisorRosterBoundary, reasons: readonly string[]) {
		super(`${ADVISOR_ROSTER_UNAVAILABLE_PREFIX}${boundary}: ${reasons.join("; ") || "no judge candidate"}`);
		this.name = "AdvisorRosterUnavailableError";
		this.boundary = boundary;
		this.reasons = reasons;
	}
}

/** Identical failure signatures inside this window notify once, process-wide. */
const NOTIFY_DEDUP_MS = 10 * 60_000;
const recentNotifications = new Map<string, number>();

export interface AdvisorRosterFailureEvent {
	boundary: AdvisorRosterBoundary;
	reasons: readonly string[];
	sessionId?: string;
	cwd?: string;
	at: Date;
}

/** Plain-text body for the failure notifier: short, provider- and channel-neutral. */
export function formatAdvisorRosterFailure(event: AdvisorRosterFailureEvent): string {
	const lines = [
		"Advisor roster unavailable: every judge candidate failed.",
		`Session: ${event.sessionId ?? "unknown"}`,
		`Working directory: ${event.cwd ?? "unknown"}`,
		`Boundary: ${event.boundary}`,
		`Time: ${event.at.toISOString()}`,
		"Failed candidates:",
		...(event.reasons.length > 0 ? event.reasons.map(reason => `- ${reason}`) : ["- no judge candidate"]),
	];
	return `${lines.join("\n")}\n`;
}

/**
 * Run the configured failure-notification command with a plain-text body on stdin. An unset command
 * never spawns. An identical failure signature within 10 minutes is skipped. A 30 s guard kills a hung
 * command. Never throws.
 */
export async function notifyAdvisorRosterUnavailable(
	argv: readonly string[],
	event: AdvisorRosterFailureEvent,
): Promise<void> {
	if (argv.length === 0) return;
	const signature = `${event.boundary}\u0000${event.reasons.join("\u0000")}`;
	const now = event.at.getTime();
	const last = recentNotifications.get(signature);
	if (last !== undefined && now - last < NOTIFY_DEDUP_MS) return;
	recentNotifications.set(signature, now);
	const NOTIFY_GUARD_MS = 30_000;
	try {
		const proc = Bun.spawn([...argv], {
			stdin: new Blob([formatAdvisorRosterFailure(event)]),
			stdout: "ignore",
			stderr: "ignore",
		});
		const guard = setTimeout(() => proc.kill(), NOTIFY_GUARD_MS);
		try {
			await proc.exited;
		} finally {
			clearTimeout(guard);
		}
	} catch (error) {
		logger.warn("advisor roster: failure notify command failed", {
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

const CADENCE_LABELS = ["none", "turn-1", "turn-2", "turn-3", "agent-end"] as const;
type CadenceLabel = (typeof CADENCE_LABELS)[number];

const CADENCE: Record<CadenceLabel, { mode: AdvisorReviewMode; interval: number } | undefined> = {
	none: undefined,
	"turn-1": { mode: "turn", interval: 1 },
	"turn-2": { mode: "turn", interval: 2 },
	"turn-3": { mode: "turn", interval: 3 },
	"agent-end": { mode: "agent-end", interval: 1 },
};

const THINKING_SUFFIX = /:(?:auto|off|low|medium|high|xhigh|max)$/i;

function clip(value: string, max: number): string {
	return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

/** First selector of a manual entry's model chain, without a thinking suffix. */
function baseModel(model: string | undefined): string | undefined {
	const first = model?.split(",")[0]?.trim();
	if (!first) return undefined;
	return first.replace(THINKING_SUFFIX, "");
}

/** Add an effort suffix, replacing any existing thinking suffix instead of stacking one. */
function withEffort(selector: string, effort: AdvisorEffort): string {
	return `${selector.replace(THINKING_SUFFIX, "")}:${effort}`;
}

/**
 * Match a manual `WATCHDOG.yml` entry to a catalog persona. Names are labels
 * ("Constructive critic"), while the catalog slug is `critic`, so the persona
 * prompt import and the backing `advisor-*` role are equally valid identities.
 */
function manualFor(manual: readonly AdvisorConfig[], entry: PersonaCatalogEntry): AdvisorConfig | undefined {
	return manual.find(advisor => {
		if (slugifyAdvisorName(advisor.name) === entry.slug) return true;
		const instructions = advisor.instructions?.trim();
		if (instructions === `@personas/${entry.prompt}` || instructions === `@personas/${entry.slug}.md`) return true;
		const role = baseModel(advisor.model)?.replace(/^@/, "");
		return role === `advisor-${entry.slug}` || role === entry.slug;
	});
}

/** Deduplicated model labels: the session model first, then manually configured models, then the available pool. */
export function buildModelChoices(
	available: readonly Model[],
	current: Model | undefined,
	manual: readonly AdvisorConfig[],
): string[] {
	const selectors: string[] = [];
	const add = (selector: string | undefined): void => {
		if (!selector || selector.startsWith("@") || selectors.includes(selector)) return;
		if (selectors.length < MAX_MODEL_CHOICES) selectors.push(selector);
	};
	if (current) add(formatModelString(current));
	for (const advisor of manual) add(baseModel(advisor.model));
	for (const model of available) {
		if (selectors.length >= MAX_MODEL_CHOICES) break;
		add(formatModelString(model));
	}
	return selectors;
}

/** The judge's structured view of the task; every value is JSON so the native judge receives it verbatim. */
function buildState(
	input: AdvisorRosterRequestInput,
	modelChoices: readonly string[],
): JudgmentRequest<Questions>["state"] {
	const manual = input.manual.map(advisor => {
		const matched = input.catalog.find(entry => manualFor([advisor], entry) === advisor);
		return {
			slug: matched?.slug ?? slugifyAdvisorName(advisor.name),
			name: advisor.name,
			model: advisor.model ?? "",
			reviewMode: advisor.reviewMode ?? "",
			reviewInterval: advisor.reviewInterval ?? 0,
		};
	});
	return {
		boundary: input.boundary,
		task: clip(input.task, MAX_TASK_CHARS),
		phase: input.phase ?? "",
		catalog: input.catalog.map(entry => ({
			slug: entry.slug,
			label: entry.label,
			description: entry.description ?? "",
			reviewMode: entry.defaults.reviewMode ?? "",
			reviewInterval: entry.defaults.reviewInterval ?? 0,
		})),
		manualRoster: manual,
		currentModel: input.currentModel ?? "",
		modelChoices: [...modelChoices],
		changedPaths: input.changedPaths.slice(0, MAX_PATHS),
		riskMarkers: [...input.riskMarkers],
		previousFindings: input.previousFindings.slice(-MAX_FINDINGS),
		complexity: { ...input.complexity },
	};
}

/**
 * Build the typed roster question set for one boundary. One cadence question per
 * catalog slug encodes both participation and cadence; model and effort are
 * per-advisor temporary overrides; expiry applies to the whole roster.
 */
export function buildAdvisorRosterRequest(input: AdvisorRosterRequestInput): AdvisorRosterRequest | undefined {
	if (input.catalog.length === 0) return undefined;
	const modelChoices = [...input.modelSelectors];
	const modelCriteria: Record<string, string | null> = {
		inherit: "Keep this advisor's configured model.",
	};
	for (const selector of modelChoices) modelCriteria[selector] = null;
	const questions: Questions = {};
	for (const entry of input.catalog) {
		const context = { slug: entry.slug, label: entry.label, description: entry.description ?? "" };
		questions[`cadence_${entry.slug}`] = renderQuestion(QUESTIONS.cadence, context);
		questions[`model_${entry.slug}`] = {
			...renderQuestion(QUESTIONS.model, context),
			criteria: modelCriteria,
		};
		questions[`effort_${entry.slug}`] = renderQuestion(QUESTIONS.effort, context);
	}
	if (input.askExpiry) questions.expiry = renderQuestion(QUESTIONS.expiry, {});
	return {
		request: { state: buildState(input, modelChoices), questions },
		modelChoices,
	};
}

function choiceAnswer(answers: Readonly<Record<string, Answer>>, id: string): string {
	const answer = answers[id];
	if (answer?.type !== "choice" || typeof answer.choice !== "string") {
		throw new AdvisorRosterError(`the judge returned no usable answer to "${id}"`);
	}
	return answer.choice;
}

function isCadence(label: string): label is CadenceLabel {
	return (CADENCE_LABELS as readonly string[]).includes(label);
}

function isEffort(label: string): label is AdvisorEffort {
	return (ADVISOR_EFFORT_LEVELS as readonly string[]).includes(label);
}

function isExpiry(label: string): label is AdvisorRosterExpiry {
	return label === "task-end" || label === "phase-end";
}

/**
 * Validate a model selector: a judge-chosen selector must be one of the offered
 * labels; a role selector (`@…`) is accepted only as the trusted inherited base.
 */
function selectorAllowed(
	selector: string,
	options: AdvisorRosterParseOptions,
	validateModel: ((selector: string) => boolean) | undefined,
	trustedRoleBase?: string,
): boolean {
	const base = selector.replace(THINKING_SUFFIX, "");
	if (base.startsWith("@")) return base === trustedRoleBase;
	if (!options.modelChoices.includes(base)) return false;
	return validateModel?.(selector) ?? true;
}

/** A validated judge verdict: the selected advisors plus the roster's expiry. */
export interface AdvisorRosterVerdict {
	selections: AdvisorRosterSelection[];
	/** Verdict-level expiry; preserved even when the verdict selects zero advisors. */
	expiresAt: AdvisorRosterExpiry;
}

/**
 * Parse the judge's typed answers into a strict verdict. Any unknown slug,
 * cadence, effort, or model — or an unanswerable question — throws so the
 * caller restores the complete manual roster instead of selecting none.
 */
export function parseAdvisorRosterVerdict(
	options: AdvisorRosterParseOptions,
	answers: Readonly<Record<string, Answer>>,
): AdvisorRosterVerdict {
	const catalogBySlug = new Map(options.catalog.map(entry => [entry.slug, entry]));
	const knownSlugs = new Set(catalogBySlug.keys());
	for (const id of Object.keys(answers)) {
		const match = /^(?:cadence|model|effort)_(.+)$/.exec(id);
		if (match && !knownSlugs.has(match[1]!)) {
			throw new AdvisorRosterError(`the judge named unknown catalog slug "${match[1]}"`);
		}
	}
	const expiresAt = options.askExpiry ? choiceAnswer(answers, "expiry") : options.defaultExpiry;
	if (!isExpiry(expiresAt)) throw new AdvisorRosterError(`invalid expiry "${expiresAt}"`);
	const selections: AdvisorRosterSelection[] = [];
	for (const entry of options.catalog) {
		const cadenceLabel = choiceAnswer(answers, `cadence_${entry.slug}`);
		if (!isCadence(cadenceLabel)) {
			throw new AdvisorRosterError(`invalid cadence "${cadenceLabel}" for "${entry.slug}"`);
		}
		const cadence = CADENCE[cadenceLabel];
		if (!cadence) continue;
		const modelId = `model_${entry.slug}`;
		const effortId = `effort_${entry.slug}`;
		const modelLabel = answers[modelId] === undefined ? "inherit" : choiceAnswer(answers, modelId);
		const effortLabel = answers[effortId] === undefined ? "inherit" : choiceAnswer(answers, effortId);
		if (effortLabel !== "inherit" && !isEffort(effortLabel)) {
			throw new AdvisorRosterError(`invalid effort "${effortLabel}" for "${entry.slug}"`);
		}
		if (modelLabel !== "inherit" && !selectorAllowed(modelLabel, options, options.validateModel)) {
			throw new AdvisorRosterError(`invalid model "${modelLabel}" for "${entry.slug}"`);
		}
		const configuredModel = manualFor(options.manual, entry)?.model;
		const manualModel = baseModel(configuredModel);
		let model: string | undefined;
		if (modelLabel !== "inherit") model = modelLabel;
		// Keep the manual fallback chain when no effort is applied; an effort
		// suffix belongs on the primary selector only.
		else if (manualModel) model = effortLabel === "inherit" ? configuredModel?.trim() : manualModel;
		let effort: AdvisorEffort | undefined;
		if (effortLabel !== "inherit") {
			effort = effortLabel;
			const base = model ?? `@advisor`;
			model = withEffort(base, effort);
			const trustedRoleBase = modelLabel === "inherit" ? (manualModel ?? "@advisor") : undefined;
			if (!selectorAllowed(model, options, options.validateModel, trustedRoleBase)) {
				throw new AdvisorRosterError(`invalid effort selector "${model}" for "${entry.slug}"`);
			}
		}
		if (cadence.interval < 1 || !Number.isInteger(cadence.interval)) {
			throw new AdvisorRosterError(`invalid review interval for "${entry.slug}"`);
		}
		selections.push({
			slug: entry.slug,
			reviewMode: cadence.mode,
			reviewInterval: cadence.interval,
			...(model ? { model } : {}),
			...(effort ? { effort } : {}),
			expiresAt,
		});
	}
	return { selections, expiresAt };
}

/** Selections-only view of {@link parseAdvisorRosterVerdict}. */
export function parseAdvisorRosterAnswers(
	options: AdvisorRosterParseOptions,
	answers: Readonly<Record<string, Answer>>,
): AdvisorRosterSelection[] {
	return parseAdvisorRosterVerdict(options, answers).selections;
}

/** Validate a programmatic verdict (tests, future callers) with the same slug/model/interval rules. */
export function validateAdvisorRosterSelections(
	catalog: readonly PersonaCatalogEntry[],
	selections: readonly AdvisorRosterSelection[],
	validateModel?: (selector: string) => boolean,
): void {
	const slugs = new Set(catalog.map(entry => entry.slug));
	const seen = new Set<string>();
	for (const selection of selections) {
		if (!slugs.has(selection.slug)) throw new AdvisorRosterError(`unknown catalog slug "${selection.slug}"`);
		if (seen.has(selection.slug)) throw new AdvisorRosterError(`duplicate slug "${selection.slug}"`);
		seen.add(selection.slug);
		if (selection.reviewMode !== "turn" && selection.reviewMode !== "agent-end") {
			throw new AdvisorRosterError(`invalid review mode "${selection.reviewMode}" for "${selection.slug}"`);
		}
		if (!Number.isInteger(selection.reviewInterval) || selection.reviewInterval < 1) {
			throw new AdvisorRosterError(`invalid review interval for "${selection.slug}"`);
		}
		if (selection.model !== undefined) {
			if (!selection.model.trim()) throw new AdvisorRosterError(`empty model for "${selection.slug}"`);
			if (!selection.model.startsWith("@") && validateModel && !validateModel(selection.model)) {
				throw new AdvisorRosterError(`invalid model "${selection.model}" for "${selection.slug}"`);
			}
		}
		if (selection.effort !== undefined && !isEffort(selection.effort)) {
			throw new AdvisorRosterError(`invalid effort "${selection.effort}" for "${selection.slug}"`);
		}
		if (!isExpiry(selection.expiresAt)) {
			throw new AdvisorRosterError(`invalid expiry "${selection.expiresAt}" for "${selection.slug}"`);
		}
	}
}

/**
 * Materialize selections as live `AdvisorConfig`s. A selected manual entry keeps
 * its configured name, instructions, tools, and model; otherwise the persona's
 * catalog defaults and prompt file are used. The judge owns cadence here.
 */
export function selectionsToAdvisorConfigs(
	catalog: readonly PersonaCatalogEntry[],
	manual: readonly AdvisorConfig[],
	selections: readonly AdvisorRosterSelection[],
	options: { forceAgentEnd?: boolean } = {},
): AdvisorConfig[] {
	const catalogBySlug = new Map(catalog.map(entry => [entry.slug, entry]));
	const configs: AdvisorConfig[] = [];
	for (const selection of selections) {
		const entry = catalogBySlug.get(selection.slug);
		if (!entry) throw new AdvisorRosterError(`unknown catalog slug "${selection.slug}"`);
		const configured = manualFor(manual, entry);
		const config: AdvisorConfig = {
			name: configured?.name ?? entry.label,
			instructions: configured?.instructions ?? `@personas/${entry.prompt}`,
			reviewMode: options.forceAgentEnd ? "agent-end" : selection.reviewMode,
			reviewInterval: options.forceAgentEnd ? 1 : selection.reviewInterval,
			enabled: true,
		};
		const model = selection.model ?? configured?.model;
		if (model) config.model = model;
		const tools = configured?.tools ?? entry.defaults.tools;
		if (tools !== undefined) config.tools = [...tools];
		const maxNotes = configured?.maxNotesPerUpdate ?? entry.defaults.maxNotesPerUpdate;
		if (maxNotes !== undefined) config.maxNotesPerUpdate = maxNotes;
		const scope = configured?.scope ?? entry.defaults.scope;
		if (scope !== undefined) config.scope = scope;
		const syncBacklog = configured?.syncBacklog ?? entry.defaults.syncBacklog;
		if (syncBacklog !== undefined) config.syncBacklog = syncBacklog;
		if (configured?.includeReasoning !== undefined) config.includeReasoning = configured.includeReasoning;
		configs.push(config);
	}
	return configs;
}

/** One tool-call path and per-turn signals the judge can see without another scan. */
export interface AdvisorRosterSignals {
	changedPaths: string[];
	toolCalls: number;
	corrections: number;
	assistantTurns: number;
	previousFindings: string[];
}

const EDITING_TOOLS = new Set(["edit", "write", "ast_edit"]);

/** Extract changed paths, tool activity, failed calls (corrections), and recent advisor notes from a transcript delta. */
export function collectAdvisorRosterSignals(messages: readonly AgentMessage[]): AdvisorRosterSignals {
	const changedPaths = new Set<string>();
	const findings: string[] = [];
	let toolCalls = 0;
	let corrections = 0;
	let assistantTurns = 0;
	for (const message of messages) {
		if (message.role === "assistant") {
			assistantTurns++;
			for (const part of message.content) {
				if (part.type !== "toolCall") continue;
				toolCalls++;
				if (!EDITING_TOOLS.has(part.name)) continue;
				const args = part.arguments;
				const path =
					typeof args === "object" && args !== null
						? ((args as Record<string, unknown>).path ?? (args as Record<string, unknown>).file_path)
						: undefined;
				if (typeof path === "string" && path.trim()) changedPaths.add(path);
			}
			continue;
		}
		if (message.role === "toolResult" && message.isError) corrections++;
		if (isAdvisorCard(message)) {
			const content = typeof message.content === "string" ? message.content : "";
			if (content.trim()) findings.push(clip(content.replace(/\s+/g, " ").trim(), MAX_FINDING_CHARS));
		}
	}
	return {
		changedPaths: [...changedPaths],
		toolCalls,
		corrections,
		assistantTurns,
		previousFindings: findings.slice(-MAX_FINDINGS),
	};
}

const RISK_MARKERS: ReadonlyArray<{ marker: string; pattern: RegExp }> = [
	{ marker: "auth/security", pattern: /(auth|security|credential|token|oauth|permission|secret)/i },
	{ marker: "data/migration", pattern: /(migration|schema|database|\bsql\b)/i },
	{ marker: "dependency-lockfile", pattern: /(package\.json|bun\.lock|Cargo\.(?:toml|lock))/i },
	{ marker: "release/ci", pattern: /(^|\/)(?:\.github|release|deploy|Dockerfile)/i },
	{ marker: "session/runtime core", pattern: /(session\/|agent-session|session-manager|runtime)/i },
];

/** Risk markers from the task text and changed paths; deterministic and cheap, never judge-derived. */
export function detectRiskMarkers(task: string, changedPaths: readonly string[]): string[] {
	const haystack = `${task}\n${changedPaths.join("\n")}`;
	return RISK_MARKERS.filter(({ pattern }) => pattern.test(haystack)).map(({ marker }) => marker);
}

/** The active todo phase: the first phase with an open task, independent of the session's todo tooling. */
export function activeTodoPhase(phases: readonly TodoPhase[]): string | undefined {
	for (const phase of phases) {
		if (phase.tasks.some(task => task.status !== "completed" && task.status !== "abandoned")) return phase.name;
	}
	return undefined;
}

/** Host surface the coordinator borrows from its owning session. */
export interface AdvisorRosterHost {
	settings: Settings;
	registry: ModelRegistry;
	sessionId?(): string | undefined;
	cwd?(): string | undefined;
	telemetry?: AgentTelemetryConfig;
	onUsage?: (usage: JudgmentUsage) => void;
	onDecision?: (decision: JudgmentDecision) => void;
	onUnavailable?: (event: { boundary: AdvisorRosterBoundary; reasons: readonly string[] }) => void;
	/** Called once a judgment starts, so the host can show a pending status while the advisor roster is chosen. */
	onJudgmentPending?: () => void;
	sessionModel(): Model | undefined;
	availableModels(): readonly Model[];
	isEnabled(): boolean;
	agentDir(): string;
	getMessages(): readonly AgentMessage[];
	getPhases(): readonly TodoPhase[];
	getPrimaryTurnCount(): number;
	getManualConfigs(): AdvisorConfig[];
	getSharedInstructions(): string | undefined;
	getSharedMaxNotesPerUpdate(): number | undefined;
	applyConfigs(
		configs: AdvisorConfig[],
		sharedInstructions: string | undefined,
		sharedMaxNotesPerUpdate: number | undefined,
		options?: { explicitEmpty?: boolean; seedTo?: number },
	): number;
	/** Test seam; production resolves the live `judge` role chain. */
	createJudge?(): Judge;
	/** Test seam; production reads `<agentDir>/personas/catalog.yml`. */
	loadCatalog?(): Promise<PersonaCatalogLoad>;
}

interface ManualRoster {
	configs: AdvisorConfig[];
	sharedInstructions: string | undefined;
	sharedMaxNotesPerUpdate: number | undefined;
}

/** The advisor surface one turn boundary needs; satisfied by {@link SessionAdvisors}. */
export interface AdvisorBoundaryDelivery {
	onPrimaryTurnEnd(
		messages: AgentMessage[],
		willContinue: boolean | undefined,
		signal?: AbortSignal,
		options?: { skipRuntimeTurnEnd?: boolean },
	): Promise<void>;
	dispatchFinalRetrospective(messages: AgentMessage[], signal?: AbortSignal): Promise<number>;
	/** True when the boundary is an advisor-started continuation, not a task/phase boundary. */
	isAdvisorContinuationBoundary(messages: AgentMessage[]): boolean;
}

/**
 * Deliver one primary turn boundary with the Phase C roster rules:
 *
 * - a continuing boundary re-judges a changed todo phase and then follows the
 *   normal cadence over the temporary roster;
 * - a terminal boundary judges the retrospective roster first, lets
 *   {@link AdvisorBoundaryDelivery.onPrimaryTurnEnd} do its delivery bookkeeping
 *   without consuming the delta, explicitly dispatches the selected `agent-end`
 *   advisors exactly once, and restores the manual roster.
 *
 * A judge failure at the terminal boundary restores the manual roster and
 * returns to the unchanged cadence path, never to a select-none roster. When
 * every candidate failed, the manual roster is restored and no retrospective
 * runs: the task is complete, and the outage is reported once through
 * `onUnavailable` and the notifier.
 */
export async function deliverAdvisorBoundary(
	coordinator: AdvisorRosterCoordinator,
	advisors: AdvisorBoundaryDelivery,
	messages: AgentMessage[],
	willContinue: boolean | undefined,
	signal?: AbortSignal,
): Promise<void> {
	// An advisor-started continuation is not a new task or phase: leave its
	// cadence and review-owed handling to the existing turn-end policy.
	if (advisors.isAdvisorContinuationBoundary(messages)) {
		await advisors.onPrimaryTurnEnd(messages, willContinue, signal);
		return;
	}
	if (willContinue === true) {
		await coordinator.preparePhaseRoster(messages, signal);
		await advisors.onPrimaryTurnEnd(messages, willContinue, signal);
		return;
	}
	const count = await coordinator.prepareFinalRoster(messages, signal);
	try {
		const judged = count !== undefined;
		await advisors.onPrimaryTurnEnd(
			messages,
			willContinue,
			signal,
			judged ? { skipRuntimeTurnEnd: true } : undefined,
		);
		// A zero-advisor verdict is a deliberate suspension: skip the normal
		// cadence above, and do not call dispatch at all.
		if (count) await advisors.dispatchFinalRetrospective(coordinator.taskMessages(messages), signal);
	} finally {
		coordinator.endTask();
	}
}

/**
 * Session-owned Phase C coordinator. One instance per session; task start and
 * phase boundaries call {@link beginTask}/{@link preparePhaseRoster}, the
 * terminal boundary calls {@link prepareFinalRoster} then {@link endTask}.
 */
export class AdvisorRosterCoordinator {
	readonly #host: AdvisorRosterHost;
	#manual: ManualRoster | undefined;
	#taskText = "";
	#taskStartIndex: number | undefined;
	#taskTurnStart = 0;
	#phase: string | undefined;
	#phaseDirty = false;
	#temporary = false;
	#temporaryExpiry: AdvisorRosterExpiry | undefined;
	#taskActive = false;

	constructor(host: AdvisorRosterHost) {
		this.#host = host;
	}

	/** Whether a judge-selected roster currently owns the live advisors. */
	get temporaryActive(): boolean {
		return this.#temporary;
	}

	/** Capture the manual roster and judge the task's opening roster. Throws AdvisorRosterUnavailableError when every candidate fails. */
	async beginTask(task: string, signal?: AbortSignal): Promise<void> {
		this.restore();
		this.#manual = {
			configs: this.#host.getManualConfigs(),
			sharedInstructions: this.#host.getSharedInstructions(),
			sharedMaxNotesPerUpdate: this.#host.getSharedMaxNotesPerUpdate(),
		};
		this.#taskText = task;
		this.#taskStartIndex = this.#host.getMessages().length;
		this.#taskTurnStart = this.#host.getPrimaryTurnCount();
		this.#taskActive = true;
		this.#temporaryExpiry = undefined;
		this.#phase = activeTodoPhase(this.#host.getPhases());
		this.#phaseDirty = false;
		if (!this.#host.isEnabled()) return;
		const catalog = await this.#loadCatalog();
		if (!catalog) return;
		const verdict = await this.#decide("task-start", catalog, signal);
		if (verdict) this.#applyOrRestore(catalog, verdict);
	}

	/**
	 * Re-judge at a todo phase boundary, but only at a turn boundary and only
	 * when the active phase changed since the last judgment. Throws
	 * {@link AdvisorRosterUnavailableError} when every candidate failed; the manual
	 * roster is restored first so the stopped task never runs under a stale temporary roster.
	 */
	async preparePhaseRoster(messages: readonly AgentMessage[], signal?: AbortSignal): Promise<void> {
		if (!this.#taskActive || !this.#phaseDirty || !this.#host.isEnabled()) return;
		this.#phaseDirty = false;
		// A `task-end` verdict owns the whole task: a phase change neither
		// rejudges it nor restores the manual roster under it.
		if (this.#temporary && this.#temporaryExpiry === "task-end") return;
		const catalog = await this.#loadCatalog();
		if (!catalog) return;
		let verdict: AdvisorRosterVerdict | undefined;
		try {
			verdict = await this.#decide("phase", catalog, signal, messages);
		} catch (error) {
			this.restore();
			throw error;
		}
		if (verdict) this.#applyOrRestore(catalog, verdict);
		else this.restore();
	}

	/**
	 * Judge the final boundary and apply the retrospective roster. Returns the
	 * number of advisors to dispatch (possibly zero, a deliberate suspension);
	 * `undefined` means the judge failed and the manual roster is live for the
	 * normal cadence. When every candidate failed, the manual roster is restored
	 * and `0` returned: the task is complete, so no retrospective runs.
	 */
	async prepareFinalRoster(messages: readonly AgentMessage[], signal?: AbortSignal): Promise<number | undefined> {
		if (!this.#taskActive) {
			this.restore();
			return undefined;
		}
		if (!this.#host.isEnabled()) {
			this.restore();
			return undefined;
		}
		const catalog = await this.#loadCatalog();
		if (!catalog) {
			this.#restoreForFinalFallback();
			return undefined;
		}
		let verdict: AdvisorRosterVerdict | undefined;
		try {
			verdict = await this.#decide("final", catalog, signal, messages);
		} catch (error) {
			if (!(error instanceof AdvisorRosterUnavailableError)) throw error;
			this.restore();
			return 0;
		}
		if (!verdict) {
			this.#restoreForFinalFallback();
			return undefined;
		}
		return this.#applyOrRestore(catalog, verdict, {
			forceAgentEnd: true,
			restoreSeedTo: this.#taskStartIndex,
		})
			? verdict.selections.length
			: undefined;
	}

	/**
	 * A failed final judgment restores the manual roster with the task window
	 * still visible, so its agent-end advisors run the retrospective the judge
	 * could not select. Without a temporary roster the live manual runtimes are
	 * already at the boundary and must not be rewound.
	 */
	#restoreForFinalFallback(): void {
		this.restore(this.#temporary ? this.#taskStartIndex : undefined);
	}

	/** The messages this task added, for judge signals and the explicit final retrospective. */
	taskMessages(messages: readonly AgentMessage[]): AgentMessage[] {
		return this.#taskStartIndex === undefined ? [...messages] : messages.slice(this.#taskStartIndex);
	}

	/**
	 * Re-anchor a task window after compaction replaced the primary transcript.
	 * `previousMessages` lets us retain the first surviving current-task message
	 * by identity; when compaction happened before the task had any messages,
	 * the rewritten summary and tail are prior history and must stay excluded.
	 */
	noteHistoryRewrite(previousMessages?: readonly AgentMessage[]): void {
		if (!this.#taskActive) return;
		const rewrittenMessages = this.#host.getMessages();
		const previousStart = this.#taskStartIndex ?? previousMessages?.length ?? 0;
		if (!previousMessages) {
			this.#taskStartIndex = 0;
			return;
		}
		if (previousStart >= previousMessages.length) {
			this.#taskStartIndex = rewrittenMessages.length;
			return;
		}
		const previousTaskMessages = previousMessages.slice(previousStart);
		const identities = new Set<AgentMessage>(previousTaskMessages);
		// Compaction rebuilds custom messages from their entries as fresh objects
		// (same customType and timestamp), so identity alone would miss them.
		const customKeys = new Set(previousTaskMessages.map(customMessageKey).filter(key => key !== undefined));
		const firstSurvivingTaskMessage = rewrittenMessages.findIndex(message => {
			if (identities.has(message)) return true;
			const key = customMessageKey(message);
			return key !== undefined && customKeys.has(key);
		});
		// If compaction summarized the entire task, the new summary is the only
		// representation left and starts the usable rewritten task window.
		this.#taskStartIndex = firstSurvivingTaskMessage >= 0 ? firstSurvivingTaskMessage : 0;
	}

	/** Restore the captured manual roster and end the task scope. */
	endTask(): void {
		this.#taskActive = false;
		this.#taskStartIndex = undefined;
		this.#taskTurnStart = 0;
		this.#phaseDirty = false;
		this.restore();
	}

	/** Restore the manual roster now; a no-op when no temporary roster is live. */
	restore(seedTo?: number): void {
		if (!this.#temporary) return;
		const manual = this.#manual;
		this.#temporary = false;
		this.#temporaryExpiry = undefined;
		if (!manual) return;
		this.#host.applyConfigs(manual.configs, manual.sharedInstructions, manual.sharedMaxNotesPerUpdate, {
			explicitEmpty: false,
			...(seedTo !== undefined ? { seedTo } : {}),
		});
	}

	/**
	 * A manual `/advisor configure` save during a temporary roster is the new
	 * fallback: endTask must restore that config, not the task-start snapshot.
	 */
	noteManualRoster(
		configs: readonly AdvisorConfig[],
		sharedInstructions: string | undefined,
		sharedMaxNotesPerUpdate: number | undefined,
	): void {
		if (!this.#manual) return;
		this.#manual = {
			configs: [...configs],
			sharedInstructions,
			sharedMaxNotesPerUpdate,
		};
	}

	/** Mark a phase change for the next turn boundary; never judges from inside a tool call. */
	noteTodoPhases(phases: readonly TodoPhase[]): void {
		if (!this.#taskActive) return;
		const active = activeTodoPhase(phases);
		if (active === this.#phase) return;
		this.#phase = active;
		this.#phaseDirty = true;
	}

	/** Apply a validated roster; a build failure restores the manual roster instead of breaking the turn. */
	#applyOrRestore(
		catalog: readonly PersonaCatalogEntry[],
		verdict: AdvisorRosterVerdict,
		options: { forceAgentEnd?: boolean; restoreSeedTo?: number } = {},
	): boolean {
		const manual = this.#manual;
		try {
			const configs = selectionsToAdvisorConfigs(catalog, manual?.configs ?? [], verdict.selections, options);
			this.#temporary = true;
			this.#temporaryExpiry = verdict.expiresAt;
			this.#host.applyConfigs(configs, manual?.sharedInstructions, manual?.sharedMaxNotesPerUpdate, {
				// A zero-advisor verdict is a deliberate suspension, not "no WATCHDOG.yml".
				explicitEmpty: configs.length === 0,
			});
			return true;
		} catch (error) {
			logger.warn("advisor roster: applying the temporary roster failed; keeping the manual roster", {
				error: error instanceof Error ? error.message : String(error),
			});
			this.restore(options.restoreSeedTo);
			return false;
		}
	}

	async #loadCatalog(): Promise<PersonaCatalogEntry[] | undefined> {
		try {
			const loaded = this.#host.loadCatalog
				? await this.#host.loadCatalog()
				: await loadPersonaCatalog(this.#host.agentDir());
			return loaded.entries.length > 0 ? loaded.entries : undefined;
		} catch (error) {
			logger.debug("advisor roster: persona catalog unavailable", { error: String(error) });
			return undefined;
		}
	}

	/**
	 * Judge one boundary. Resolves undefined when the judge cannot be created, rejects,
	 * or answers unusably. Throws AdvisorRosterUnavailableError when every candidate failed.
	 */
	async #decide(
		boundary: AdvisorRosterBoundary,
		catalog: readonly PersonaCatalogEntry[],
		signal?: AbortSignal,
		messages?: readonly AgentMessage[],
	): Promise<AdvisorRosterVerdict | undefined> {
		const host = this.#host;
		// Judge only the current task's transcript: prior-task paths, tool calls,
		// findings, and risk markers must not steer this verdict. A compaction
		// re-anchors the window at the first surviving current-task message.
		const taskMessages = this.taskMessages(messages ?? host.getMessages());
		const signals = collectAdvisorRosterSignals(taskMessages);
		const changedPaths = signals.changedPaths;
		const currentModel = host.sessionModel();
		// While a temporary roster is live, `getManualConfigs` reports it; the
		// judge must keep seeing and preserving the captured manual baseline.
		const manual = this.#manual?.configs ?? host.getManualConfigs();
		const modelChoices = buildModelChoices(host.availableModels(), currentModel, manual);
		const built = buildAdvisorRosterRequest({
			boundary,
			task: this.#taskText,
			phase: activeTodoPhase(host.getPhases()) ?? this.#phase,
			catalog,
			manual,
			currentModel: currentModel ? formatModelString(currentModel) : undefined,
			modelSelectors: modelChoices,
			changedPaths,
			riskMarkers: detectRiskMarkers(this.#taskText, changedPaths),
			previousFindings: signals.previousFindings,
			complexity: {
				turns: Math.max(0, host.getPrimaryTurnCount() - this.#taskTurnStart),
				toolCalls: signals.toolCalls,
				changedPaths: changedPaths.length,
				corrections: signals.corrections,
				solutionReached: boundary === "final",
			},
			askExpiry: boundary !== "final",
		});
		if (!built) return undefined;
		const options = { signal };
		let judge: Judge;
		try {
			judge = host.createJudge?.() ?? this.#createJudge();
		} catch (error) {
			logger.warn("advisor roster: judge could not be created; keeping the manual roster", {
				boundary,
				error: error instanceof Error ? error.message : String(error),
			});
			return undefined;
		}
		host.onJudgmentPending?.();
		// A malformed or invalid answer gets one retry of the full judgment; a second one counts as unavailable.
		let invalid: AdvisorRosterError | undefined;
		for (let attempt = 1; attempt <= 2; attempt++) {
			let result: JudgmentResult<Questions>;
			try {
				result = await judge.judge(built.request, options);
			} catch (error) {
				if (error instanceof JudgmentUnavailableError) return this.#unavailable(boundary, error.reasons);
				logger.warn("advisor roster: judge unavailable; keeping the manual roster", {
					boundary,
					error: error instanceof Error ? error.message : String(error),
				});
				return undefined;
			}
			try {
				return parseAdvisorRosterVerdict(
					{
						catalog,
						manual,
						modelChoices: built.modelChoices,
						defaultExpiry: "task-end",
						askExpiry: boundary !== "final",
						validateModel: selector => this.#validModel(selector),
					},
					result.answers,
				);
			} catch (error) {
				if (!(error instanceof AdvisorRosterError)) {
					logger.warn("advisor roster: judge answered unusably; keeping the manual roster", {
						boundary,
						error: error instanceof Error ? error.message : String(error),
					});
					return undefined;
				}
				invalid = error;
				logger.warn("advisor roster: judge answered invalidly", { boundary, attempt, error: error.message });
			}
		}
		return this.#unavailable(boundary, [`invalid answer after retry: ${invalid?.message ?? "unknown"}`]);
	}

	/** Judge chain exhausted: report it, then throw so each boundary decides (task start and phase stop; final restores). */
	#unavailable(boundary: AdvisorRosterBoundary, reasons: readonly string[]): never {
		this.#reportUnavailable(boundary, reasons);
		throw new AdvisorRosterUnavailableError(boundary, reasons);
	}

	/** Record an exhausted judge chain: log it, emit the onUnavailable event, and run the configured notifier. */
	#reportUnavailable(boundary: AdvisorRosterBoundary, reasons: readonly string[]): void {
		logger.warn("advisor roster: every judge candidate failed", { boundary, reasons });
		this.#host.onUnavailable?.({ boundary, reasons });
		void notifyAdvisorRosterUnavailable(cfgAdvisorRosterFailureNotifyCommand.get(this.#host.settings), {
			boundary,
			reasons,
			sessionId: this.#host.sessionId?.(),
			cwd: this.#host.cwd?.(),
			at: new Date(),
		});
	}

	#createJudge(): Judge {
		return resolveJudge({
			settings: this.#host.settings,
			registry: this.#host.registry,
			sessionModel: this.#host.sessionModel(),
			sessionId: this.#host.sessionId?.(),
			purpose: "advisor-roster",
			attemptTimeoutMs: cfgAdvisorRosterCandidateTimeoutMs.get(this.#host.settings),
			sessionFallback: "always",
			onUsage: this.#host.onUsage,
			onDecision: this.#host.onDecision,
			telemetry: this.#host.telemetry,
		});
	}

	#validModel(selector: string): boolean {
		if (selector.startsWith("@")) return true;
		return (
			resolveModelOverride([selector], this.#host.registry, this.#host.settings, { exactOnly: true }).model !==
			undefined
		);
	}
}

/** Stable identity of a custom message across a transcript rebuild. */
function customMessageKey(message: AgentMessage): string | undefined {
	if (message.role !== "custom") return undefined;
	return `${message.customType}\u0000${message.timestamp}`;
}
