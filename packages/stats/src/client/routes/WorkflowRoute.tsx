import { format } from "@oh-my-pi/pi-utils/dates";
import { useEffect, useMemo } from "react";
import { BarList, ShareBar } from "../charts";
import {
	formatBytes,
	formatCompact,
	formatCost,
	formatDurationMs,
	formatErrorRate,
	formatInteger,
	formatPercent,
	formatRelativeTime,
} from "../data/formatters";
import { useQuery } from "../data/query";
import { rangeMeta } from "../data/range";
import type { WorkflowCmp } from "../data/useHashRoute";
import type {
	TimeRange,
	WorkflowDashboardStats,
	WorkflowGroupRow,
	WorkflowPeriodStats,
	WorkflowSessionRow,
} from "../types";
import {
	Badge,
	Card,
	ChartSkeleton,
	type Column,
	Delta,
	EmptyState,
	PageHeader,
	QueryView,
	relativeChange,
	Segmented,
	Stat,
	StatGrid,
	type StatDelta,
	Table,
} from "../ui";
import { clampCompareDate, getWorkflowStats, type WorkflowCompareParam } from "../workflow-api";

export interface WorkflowRouteProps {
	active: boolean;
	range: TimeRange;
	cmp: WorkflowCmp;
	onCmpChange: (cmp: WorkflowCmp) => void;
	onCmpClamp: (cmp: WorkflowCmp) => void;
}

type CompareMode = "off" | "prev" | "date";

const COMPARE_OPTIONS: readonly { value: CompareMode; label: string; title: string }[] = [
	{ value: "off", label: "Off", title: "No comparison" },
	{
		value: "prev",
		label: "Previous period",
		title: "Compare with the window of the same length right before this one",
	},
	{ value: "date", label: "From date", title: "Compare with a window of the same length starting on a chosen day" },
];

const SPLIT_COLORS = {
	input: "var(--chart-primary)",
	output: "oklch(0.7 0.18 40)",
	cacheRead: "oklch(0.72 0.14 160)",
	cacheWrite: "oklch(0.7 0.14 300)",
};

const AGENT_LABELS: Record<string, string> = { main: "Main", subagent: "Subagents", advisor: "Advisors" };

const NO_DATA = <EmptyState title="No requests in this window" />;

/** Local `YYYY-MM-DD` of a timestamp (what `<input type="date">` uses). */
function localDate(ms: number): string {
	const d = new Date(ms);
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Latest start day whose same-length window still ends before the current window starts. */
function latestCompareDate(range: TimeRange): string | null {
	const span = rangeMeta(range).spanMs;
	return span === null ? null : localDate(Date.now() - 2 * span);
}

function windowText(since: number, until: number): string {
	return `${format(new Date(since), "MMM d HH:mm")} – ${format(new Date(until), "MMM d HH:mm")}`;
}

/** Signed percentage change as text; `new` when the baseline is zero. */
function changeText(change: number | null): string {
	if (change === null || !Number.isFinite(change)) return "new";
	const pct = Math.abs(change) * 100;
	if (pct < 0.05) return "±0%";
	return `${change > 0 ? "+" : "−"}${pct >= 100 ? pct.toFixed(0) : pct.toFixed(1)}%`;
}

/** Stat delta against the comparison period; `undefined` without one (or without a value on either side). */
function statDelta(
	current: number | null,
	previous: number | null | undefined,
	good: "up" | "down" = "up",
): StatDelta | undefined {
	if (current === null || previous === null || previous === undefined) return undefined;
	return { change: relativeChange(current, previous), good };
}

/** Spend, context and tool activity of the main agent, its subagents and its advisors over the top-bar range, optionally against an earlier window. */
export function WorkflowRoute({ active, range, cmp, onCmpChange, onCmpClamp }: WorkflowRouteProps) {
	const unavailable = range === "all";
	const maxDate = latestCompareDate(range);
	// A stored or typed date past `maxDate` overlaps the current window (server 400); clamp it and sync the URL.
	const effective = (unavailable ? "off" : clampCompareDate(cmp, maxDate)) as WorkflowCmp;
	useEffect(() => {
		if (!unavailable && effective !== cmp) onCmpClamp(effective);
	}, [unavailable, effective, cmp, onCmpClamp]);
	const param: WorkflowCompareParam = effective === "prev" ? "previous" : effective;
	const workflow = useQuery(["workflow", range, param], ({ signal }) => getWorkflowStats(range, param, signal), {
		enabled: active,
	});
	const isEmpty = (data: WorkflowDashboardStats) => data.totals.requests === 0 && !data.comparison;

	const mode: CompareMode = effective === "prev" || effective === "off" ? effective : "date";
	const onMode = (next: CompareMode) => {
		if (unavailable) return;
		if (next === "date") onCmpChange((maxDate ?? localDate(Date.now())) as WorkflowCmp);
		else onCmpChange(next);
	};

	return (
		<div className="page">
			<PageHeader
				title="Workflow"
				description={`What a working session costs across the main agent, subagents and advisors over ${rangeMeta(range).windowLabel}. Read-only; every figure comes from requests already recorded.`}
				actions={
					<div className="row" style={{ gap: 8, alignItems: "center" }}>
						<span
							title={
								unavailable
									? "Comparison needs a bounded range; pick a shorter range in the top bar"
									: undefined
							}
							style={unavailable ? { opacity: 0.5 } : undefined}
							aria-disabled={unavailable}
						>
							<Segmented options={COMPARE_OPTIONS} value={mode} onChange={onMode} aria-label="Compare with" />
						</span>
						{mode === "date" && !unavailable && (
							<input
								type="date"
								className="input"
								aria-label="Comparison window start"
								title="The comparison window starts at midnight on this day and is as long as the current one"
								value={effective}
								max={maxDate ?? undefined}
								onChange={event => {
									if (event.target.value) {
										onCmpChange(clampCompareDate(event.target.value, maxDate) as WorkflowCmp);
									}
								}}
							/>
						)}
					</div>
				}
			/>

			<QueryView query={workflow} skeleton={<ChartSkeleton height={112} />} isEmpty={isEmpty} empty={NO_DATA}>
				{data => {
					const prev = data.comparison?.stats ?? null;
					return (
						<div data-stale={workflow.stale} className="stack" style={{ gap: 16 }}>
							{data.comparison && (
								<p className="page-description" style={{ margin: 0 }}>
									Comparing {windowText(data.since, data.until)} with{" "}
									{windowText(data.comparison.since, data.comparison.until)} (
									{data.comparison.mode === "previous" ? "previous period" : "from date"}).
								</p>
							)}
							<Summary data={data} prev={prev} />
							<div className="grid grid-2">
								<CostSplit data={data} prev={prev} />
								<Breakdown
									title="Cost by agent type"
									description="Main transcripts, task subagents and advisors are separate ingested transcripts, each counted once"
									rows={data.byAgentType}
									prevRows={prev?.byAgentType}
									label={row => AGENT_LABELS[row.key] ?? row.key}
								/>
							</div>
							<div className="grid grid-2">
								<Breakdown
									title="Cost by model"
									description="Per model and provider"
									rows={data.byModel}
									prevRows={prev?.byModel}
									label={row => `${row.key}${row.provider ? ` · ${row.provider}` : ""}`}
								/>
								<Breakdown
									title="Cost by provider"
									rows={data.byProvider}
									prevRows={prev?.byProvider}
									label={row => row.key}
								/>
							</div>
							<Sessions rows={data.topSessions} data={data} />
							<div className="grid grid-2">
								<Tools data={data} prev={prev} />
								<Skills data={data} />
								<Compactions data={data} prev={prev} />
							</div>
						</div>
					);
				}}
			</QueryView>
		</div>
	);
}

function Summary({ data, prev }: { data: WorkflowDashboardStats; prev: WorkflowPeriodStats | null }) {
	const { totals, context, latency } = data;
	const subagents = data.byAgentType.find(row => row.key === "subagent");
	const advisors = data.byAgentType.find(row => row.key === "advisor");
	const p = prev?.totals;
	const unpricedHint =
		totals.unpricedRequests > 0
			? `${formatInteger(totals.unpricedRequests)} unpriced requests count as $0`
			: "API-equivalent";
	const unpricedDelta = p
		? ` (${changeText(relativeChange(totals.unpricedRequests, p.unpricedRequests))} unpriced)`
		: "";
	return (
		<div className="stack" style={{ gap: 16 }}>
			<StatGrid min={190}>
				<Stat
					label="Total cost"
					title="Sum of recorded request cost in the window, every agent type"
					value={formatCost(totals.cost)}
					delta={statDelta(totals.cost, p?.cost, "down")}
					hint={
						p
							? `${unpricedHint}${totals.unpricedRequests > 0 || p.unpricedRequests > 0 ? unpricedDelta : ""} · prev ${formatCost(p.cost)}`
							: unpricedHint
					}
				/>
				<Stat
					label="Per session"
					title="Total cost over top-level sessions; each includes the subagents and advisors it spawned"
					value={totals.costPerRootSession === null ? "-" : formatCost(totals.costPerRootSession)}
					delta={statDelta(totals.costPerRootSession, p?.costPerRootSession, "down")}
					hint={`${formatInteger(totals.rootSessions)} sessions · ${formatInteger(totals.transcripts)} transcripts`}
				/>
				<Stat
					label="Requests"
					value={formatInteger(totals.requests)}
					delta={statDelta(totals.requests, p?.requests)}
					hint={`${formatInteger(totals.turns)} turns · ${formatInteger(totals.sideChannelRequests)} side-channel (${formatCost(totals.sideChannelCost)})`}
				/>
				<Stat
					label="Errors"
					value={formatInteger(totals.errors)}
					delta={statDelta(totals.errors, p?.errors, "down")}
					hint={`${formatErrorRate(totals.requests > 0 ? totals.errors / totals.requests : 0)} of requests`}
				/>
				<Stat
					label="Subagents · advisors"
					title="Distinct subagent and advisor transcripts that billed in the window"
					value={`${formatInteger(subagents?.sessions ?? 0)} · ${formatInteger(advisors?.sessions ?? 0)}`}
					hint="transcripts"
				/>
			</StatGrid>
			<StatGrid min={150}>
				<Stat
					size="sm"
					label="Mean context"
					title="Proxy: input + cacheRead + cacheWrite tokens per conversation turn"
					value={context.meanTokens === null ? "-" : `${formatCompact(Math.round(context.meanTokens))} tok`}
					delta={statDelta(context.meanTokens, prev?.context.meanTokens, "down")}
					hint={`${formatInteger(context.measuredTurns)} turns`}
				/>
				<Stat
					size="sm"
					label="Max context"
					title="Largest input + cacheRead + cacheWrite of any conversation turn"
					value={context.maxTokens === null ? "-" : `${formatCompact(context.maxTokens)} tok`}
					delta={statDelta(context.maxTokens, prev?.context.maxTokens, "down")}
				/>
				<Stat
					size="sm"
					label="Mean duration"
					value={formatDurationMs(latency.meanDurationMs)}
					delta={statDelta(latency.meanDurationMs, prev?.latency.meanDurationMs, "down")}
				/>
				<Stat
					size="sm"
					label="Max duration"
					value={formatDurationMs(latency.maxDurationMs)}
					delta={statDelta(latency.maxDurationMs, prev?.latency.maxDurationMs, "down")}
				/>
				<Stat
					size="sm"
					label="Mean TTFT"
					value={formatDurationMs(latency.meanTtftMs)}
					delta={statDelta(latency.meanTtftMs, prev?.latency.meanTtftMs, "down")}
				/>
			</StatGrid>
		</div>
	);
}

function CostSplit({ data, prev }: { data: WorkflowDashboardStats; prev: WorkflowPeriodStats | null }) {
	const { costSplit } = data.totals;
	const prevSplit = prev?.totals.costSplit;
	const parts = [
		{ key: "input", label: "Input", value: costSplit.input, before: prevSplit?.input, color: SPLIT_COLORS.input },
		{
			key: "output",
			label: "Output",
			value: costSplit.output,
			before: prevSplit?.output,
			color: SPLIT_COLORS.output,
		},
		{
			key: "cacheRead",
			label: "Cache read",
			value: costSplit.cacheRead,
			before: prevSplit?.cacheRead,
			color: SPLIT_COLORS.cacheRead,
		},
		{
			key: "cacheWrite",
			label: "Cache write",
			value: costSplit.cacheWrite,
			before: prevSplit?.cacheWrite,
			color: SPLIT_COLORS.cacheWrite,
		},
	];
	const partsTotal = parts.reduce((sum, part) => sum + part.value, 0);
	return (
		<Card index={1} title="Cost split" description="By billed token class">
			<div className="stack" style={{ gap: 12 }}>
				<ShareBar segments={parts} height={10} />
				<BarList
					items={parts.map(part => ({
						key: part.key,
						label: part.label,
						value: part.value,
						color: part.color,
						display: `${formatCost(part.value)} · ${partsTotal > 0 ? formatPercent(part.value / partsTotal) : "-"}${
							part.before === undefined
								? ""
								: ` · prev ${formatCost(part.before)} (${changeText(relativeChange(part.value, part.before))})`
						}`,
					}))}
				/>
			</div>
		</Card>
	);
}

type BreakdownRow = WorkflowGroupRow & { prevCost?: number };

const groupKey = (row: WorkflowGroupRow) => `${row.provider ?? ""}\0${row.key}`;

/** Current rows with their comparison cost, plus rows that only exist in the comparison period (current 0). */
function mergeComparison(
	rows: readonly WorkflowGroupRow[],
	prevRows: readonly WorkflowGroupRow[] | undefined,
): BreakdownRow[] {
	if (!prevRows) return [...rows];
	const before = new Map(prevRows.map(row => [groupKey(row), row]));
	const merged: BreakdownRow[] = rows.map(row => ({ ...row, prevCost: before.get(groupKey(row))?.cost ?? 0 }));
	const seen = new Set(rows.map(groupKey));
	for (const row of prevRows) {
		if (seen.has(groupKey(row))) continue;
		merged.push({
			key: row.key,
			provider: row.provider,
			sessions: 0,
			requests: 0,
			errors: 0,
			cost: 0,
			meanContextTokens: null,
			prevCost: row.cost,
		});
	}
	return merged;
}

function Breakdown({
	title,
	description,
	rows,
	prevRows,
	label,
}: {
	title: string;
	description?: string;
	rows: readonly WorkflowGroupRow[];
	/** Comparison-period rows; omit when there is no comparison. */
	prevRows?: readonly WorkflowGroupRow[];
	label: (row: WorkflowGroupRow) => string;
}) {
	const compare = prevRows !== undefined;
	const merged = useMemo(() => mergeComparison(rows, prevRows), [rows, prevRows]);
	const columns = useMemo<Column<BreakdownRow>[]>(() => {
		const cols: Column<BreakdownRow>[] = [
			{ key: "name", header: "", render: row => label(row), sort: row => label(row) },
			{
				key: "cost",
				header: "Cost",
				align: "right",
				render: row => formatCost(row.cost),
				sort: row => row.cost,
			},
		];
		if (compare) {
			cols.push(
				{
					key: "prevCost",
					header: "Prev cost",
					align: "right",
					title: "Cost of the same slice in the comparison window",
					render: row => formatCost(row.prevCost ?? 0),
					sort: row => row.prevCost ?? 0,
				},
				{
					key: "delta",
					header: "Δ",
					align: "right",
					title: "Cost change vs the comparison window",
					render: row => <Delta change={relativeChange(row.cost, row.prevCost ?? 0)} good="down" />,
					sort: row => relativeChange(row.cost, row.prevCost ?? 0) ?? Number.MAX_SAFE_INTEGER,
				},
			);
		}
		cols.push(
			{
				key: "requests",
				header: "Req",
				align: "right",
				render: row => formatInteger(row.requests),
				sort: row => row.requests,
			},
			{
				key: "errors",
				header: "Err",
				align: "right",
				render: row => formatInteger(row.errors),
				sort: row => row.errors,
			},
			{
				key: "sessions",
				header: "Transcripts",
				align: "right",
				title: "Distinct transcripts that billed in the slice",
				render: row => formatInteger(row.sessions),
				sort: row => row.sessions,
			},
			{
				key: "context",
				header: "Mean ctx",
				align: "right",
				title: "input + cacheRead + cacheWrite tokens per conversation turn",
				render: row => (row.meanContextTokens === null ? "-" : formatCompact(Math.round(row.meanContextTokens))),
				sort: row => row.meanContextTokens ?? -1,
			},
		);
		return cols;
	}, [label, compare]);
	return (
		<Card index={2} title={title} description={description} flush>
			<Table
				rows={merged}
				rowKey={groupKey}
				columns={columns}
				initialSort={{ key: "cost", dir: "desc" }}
				limit={12}
				dense
			/>
		</Card>
	);
}

function Sessions({ rows, data }: { rows: readonly WorkflowSessionRow[]; data: WorkflowDashboardStats }) {
	const columns = useMemo<Column<WorkflowSessionRow>[]>(
		() => [
			{
				key: "session",
				header: "Session",
				render: row => (
					<span className="truncate" title={row.id}>
						{row.id.split("/").pop()}
					</span>
				),
				sort: row => row.id,
			},
			{ key: "folder", header: "Project", render: row => row.folder, sort: row => row.folder },
			{
				key: "cost",
				header: "Total",
				align: "right",
				render: row => formatCost(row.cost),
				sort: row => row.cost,
			},
			{
				key: "main",
				header: "Main",
				align: "right",
				render: row => formatCost(row.mainCost),
				sort: row => row.mainCost,
			},
			{
				key: "subagent",
				header: "Subagents",
				align: "right",
				render: row => `${formatCost(row.subagentCost)} · ${formatInteger(row.subagentSessions)}`,
				sort: row => row.subagentCost,
			},
			{
				key: "advisor",
				header: "Advisors",
				align: "right",
				render: row => `${formatCost(row.advisorCost)} · ${formatInteger(row.advisorSessions)}`,
				sort: row => row.advisorCost,
			},
			{
				key: "requests",
				header: "Req",
				align: "right",
				render: row => (
					<>
						{formatInteger(row.requests)}
						{row.errors > 0 && <Badge tone="bad">{formatInteger(row.errors)} err</Badge>}
					</>
				),
				sort: row => row.requests,
			},
			{
				key: "last",
				header: "Last active",
				align: "right",
				render: row => formatRelativeTime(row.lastTimestamp),
				sort: row => row.lastTimestamp,
			},
		],
		[],
	);
	return (
		<Card
			index={3}
			title="Costliest sessions"
			description={`Top ${rows.length} of ${formatInteger(data.totals.rootSessions)}. A session's cost counts only requests inside the window and includes its subagent and advisor transcripts (cost · transcript count).`}
			flush
		>
			<Table rows={rows} rowKey={row => row.id} columns={columns} initialSort={{ key: "cost", dir: "desc" }} dense />
		</Card>
	);
}

function Tools({ data, prev }: { data: WorkflowDashboardStats; prev: WorkflowPeriodStats | null }) {
	const { tools } = data;
	const before = prev ? new Map(prev.tools.byTool.map(row => [row.tool, row.calls])) : null;
	const items = tools.byTool.map(row => ({ tool: row.tool, calls: row.calls }));
	return (
		<Card index={4} title="Tool calls" description="Every agent type; calls recorded in the window">
			<div className="stack" style={{ gap: 12 }}>
				<StatGrid min={120}>
					<Stat
						size="sm"
						label="Calls"
						value={formatInteger(tools.calls)}
						delta={statDelta(tools.calls, prev?.tools.calls)}
					/>
					<Stat
						size="sm"
						label="Failed"
						value={formatInteger(tools.errors)}
						delta={statDelta(tools.errors, prev?.tools.errors, "down")}
						hint={formatErrorRate(tools.calls > 0 ? tools.errors / tools.calls : 0)}
					/>
					<Stat
						size="sm"
						label="wait"
						title="Calls to the wait tool"
						value={formatInteger(tools.waitCalls)}
						delta={statDelta(tools.waitCalls, prev?.tools.waitCalls)}
					/>
				</StatGrid>
				{items.length === 0 ? (
					<EmptyState title="No tool calls in this window" />
				) : (
					<BarList
						items={items.map(item => {
							const prevCalls = before?.get(item.tool) ?? 0;
							return {
								key: item.tool,
								label: item.tool,
								value: item.calls,
								display: before
									? `${formatInteger(item.calls)} · prev ${formatInteger(prevCalls)} (Δ ${changeText(relativeChange(item.calls, prevCalls))})`
									: undefined,
							};
						})}
					/>
				)}
			</div>
		</Card>
	);
}

function Skills({ data }: { data: WorkflowDashboardStats }) {
	const skills = data.skills;
	const catalog = skills.catalog;
	const catalogRows = catalog.skills.slice(0, 8);
	const [latest, earlier] = catalog.trend;
	const latestBytes = latest ? latest.skillBytes + latest.referenceBytes : null;
	const sizeDelta = latest && earlier ? latestBytes! - (earlier.skillBytes + earlier.referenceBytes) : null;
	type CatalogRow = (typeof catalogRows)[number];
	const columns: Column<CatalogRow>[] = [
		{
			key: "skill",
			header: "Skill",
			render: row => (
				<span className="truncate" title={row.skill}>
					{row.skill}
				</span>
			),
		},
		{
			key: "size",
			header: "Files",
			align: "right",
			render: row => formatBytes(row.skillBytes + row.referenceBytes),
			sort: row => row.skillBytes + row.referenceBytes,
		},
	];
	return (
		<Card
			index={5}
			title="Skills"
			description="Context consumed by skill reads; token values are estimates (characters ÷ 4)"
		>
			<div className="stack" style={{ gap: 12 }}>
				<StatGrid min={120}>
					<Stat size="sm" label="Reads" value={formatInteger(skills.reads)} />
					<Stat size="sm" label="Repeat reads" value={formatInteger(skills.repeatReads)} />
					<Stat size="sm" label="Estimated tokens" value={formatCompact(Math.round(skills.estimatedTokens))} />
					<Stat
						size="sm"
						label="Catalog descriptions"
						value={formatInteger(catalog.descriptionChars)}
						hint="characters"
					/>
					{latestBytes !== null && (
						<Stat
							size="sm"
							label="Catalog size"
							value={formatBytes(latestBytes)}
							hint={
								sizeDelta === null
									? `${latest.skills} skills`
									: `${sizeDelta >= 0 ? "+" : "-"}${formatBytes(Math.abs(sizeDelta))} vs ${earlier.day}`
							}
						/>
					)}
				</StatGrid>
				{skills.bySkill.length === 0 ? (
					<EmptyState title="No skill reads in this window" />
				) : (
					<BarList
						items={skills.bySkill.slice(0, 12).map(row => ({
							key: row.skill,
							label: row.skill,
							value: row.resultChars,
							display: `${formatCompact(Math.round(row.estimatedTokens))} tok est · ${formatInteger(row.repeatReads)} repeat`,
						}))}
					/>
				)}
				{catalogRows.length > 0 && <Table rows={catalogRows} rowKey={row => row.skill} columns={columns} dense />}
			</div>
		</Card>
	);
}

function Compactions({ data, prev }: { data: WorkflowDashboardStats; prev: WorkflowPeriodStats | null }) {
	const c = data.compactions;
	const before = prev?.compactions ?? null;
	return (
		<Card index={6} title="Compactions" description="Snapcompact context estimates before and after each compaction">
			{c === null && before === null ? (
				<EmptyState title="No compactions recorded in this window" />
			) : (
				<StatGrid min={140}>
					<Stat
						size="sm"
						label="Compactions"
						value={formatInteger(c?.count ?? 0)}
						delta={prev ? statDelta(c?.count ?? 0, before?.count ?? 0) : undefined}
					/>
					{c && (
						<>
							<Stat
								size="sm"
								label="Mean before"
								value={`${formatCompact(Math.round(c.meanTokensBefore))} tok`}
							/>
							<Stat size="sm" label="Max before" value={`${formatCompact(c.maxTokensBefore)} tok`} />
							<Stat size="sm" label="Mean after" value={`${formatCompact(Math.round(c.meanTokensAfter))} tok`} />
							<Stat
								size="sm"
								label="Reduction"
								title="1 - sum(after) / sum(before)"
								value={c.meanReduction === null ? "-" : formatPercent(c.meanReduction)}
							/>
						</>
					)}
				</StatGrid>
			)}
		</Card>
	);
}
