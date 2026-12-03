import { useMemo, useState } from "react";
import { getWorkflowStats } from "../workflow-api";
import { BarList, ShareBar } from "../charts";
import {
	formatCompact,
	formatCost,
	formatDurationMs,
	formatErrorRate,
	formatInteger,
	formatPercent,
	formatRelativeTime,
} from "../data/formatters";
import { useQuery } from "../data/query";
import type { WorkflowDashboardStats, WorkflowGroupRow, WorkflowSessionRow, WorkflowWindow } from "../types";
import {
	Badge,
	Card,
	ChartSkeleton,
	type Column,
	EmptyState,
	PageHeader,
	QueryView,
	Segmented,
	Stat,
	StatGrid,
	Table,
} from "../ui";

export interface WorkflowRouteProps {
	active: boolean;
}

const WINDOW_OPTIONS: readonly { value: WorkflowWindow; label: string; title: string }[] = [
	{ value: "7d", label: "7d", title: "Last 7 days" },
	{ value: "30d", label: "30d", title: "Last 30 days" },
	{ value: "90d", label: "90d", title: "Last 90 days" },
];

const SPLIT_COLORS = {
	input: "var(--chart-primary)",
	output: "oklch(0.7 0.18 40)",
	cacheRead: "oklch(0.72 0.14 160)",
	cacheWrite: "oklch(0.7 0.14 300)",
};

const AGENT_LABELS: Record<string, string> = { main: "Main", subagent: "Subagents", advisor: "Advisors" };

const NO_DATA = <EmptyState title="No requests in this window" />;

/** Spend, context and tool activity of the main agent, its subagents and its advisors over 7/30/90 days. */
export function WorkflowRoute({ active }: WorkflowRouteProps) {
	const [windowId, setWindowId] = useState<WorkflowWindow>("7d");
	const workflow = useQuery(["workflow", windowId], ({ signal }) => getWorkflowStats(windowId, signal), {
		enabled: active,
	});
	const isEmpty = (data: WorkflowDashboardStats) => data.totals.requests === 0;

	return (
		<div className="page">
			<PageHeader
				title="Workflow"
				description="What a working session costs across the main agent, subagents and advisors. Read-only; every figure comes from requests already recorded. This page has its own 7/30/90-day window; the top-bar range does not apply."
				actions={<Segmented options={WINDOW_OPTIONS} value={windowId} onChange={setWindowId} aria-label="Window" />}
			/>

			<QueryView query={workflow} skeleton={<ChartSkeleton height={112} />} isEmpty={isEmpty} empty={NO_DATA}>
				{data => (
					<div data-stale={workflow.stale} className="stack" style={{ gap: 16 }}>
						<Summary data={data} />
						<div className="grid grid-2">
							<CostSplit data={data} />
							<Breakdown
								title="Cost by agent type"
								description="Main transcripts, task subagents and advisors are separate ingested transcripts, each counted once"
								rows={data.byAgentType}
								label={row => AGENT_LABELS[row.key] ?? row.key}
							/>
						</div>
						<div className="grid grid-2">
							<Breakdown
								title="Cost by model"
								description="Per model and provider"
								rows={data.byModel}
								label={row => `${row.key}${row.provider ? ` · ${row.provider}` : ""}`}
							/>
							<Breakdown title="Cost by provider" rows={data.byProvider} label={row => row.key} />
						</div>
						<Sessions rows={data.topSessions} data={data} />
						<div className="grid grid-2">
							<Tools data={data} />
							<Compactions data={data} />
						</div>
					</div>
				)}
			</QueryView>
		</div>
	);
}

function Summary({ data }: { data: WorkflowDashboardStats }) {
	const { totals, context, latency } = data;
	const subagents = data.byAgentType.find(row => row.key === "subagent");
	const advisors = data.byAgentType.find(row => row.key === "advisor");
	return (
		<div className="stack" style={{ gap: 16 }}>
			<StatGrid min={190}>
				<Stat
					label="Total cost"
					title="Sum of recorded request cost in the window, every agent type"
					value={formatCost(totals.cost)}
					hint={
						totals.unpricedRequests > 0
							? `${formatInteger(totals.unpricedRequests)} unpriced requests count as $0`
							: "API-equivalent"
					}
				/>
				<Stat
					label="Per session"
					title="Total cost over top-level sessions; each includes the subagents and advisors it spawned"
					value={totals.costPerRootSession === null ? "-" : formatCost(totals.costPerRootSession)}
					hint={`${formatInteger(totals.rootSessions)} sessions · ${formatInteger(totals.transcripts)} transcripts`}
				/>
				<Stat
					label="Requests"
					value={formatInteger(totals.requests)}
					hint={`${formatInteger(totals.turns)} turns · ${formatInteger(totals.sideChannelRequests)} side-channel (${formatCost(totals.sideChannelCost)})`}
				/>
				<Stat
					label="Errors"
					value={formatInteger(totals.errors)}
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
					hint={`${formatInteger(context.measuredTurns)} turns`}
				/>
				<Stat
					size="sm"
					label="Max context"
					title="Largest input + cacheRead + cacheWrite of any conversation turn"
					value={context.maxTokens === null ? "-" : `${formatCompact(context.maxTokens)} tok`}
				/>
				<Stat size="sm" label="Mean duration" value={formatDurationMs(latency.meanDurationMs)} />
				<Stat size="sm" label="Max duration" value={formatDurationMs(latency.maxDurationMs)} />
				<Stat size="sm" label="Mean TTFT" value={formatDurationMs(latency.meanTtftMs)} />
			</StatGrid>
		</div>
	);
}

function CostSplit({ data }: { data: WorkflowDashboardStats }) {
	const { costSplit } = data.totals;
	const parts = [
		{ key: "input", label: "Input", value: costSplit.input, color: SPLIT_COLORS.input },
		{ key: "output", label: "Output", value: costSplit.output, color: SPLIT_COLORS.output },
		{ key: "cacheRead", label: "Cache read", value: costSplit.cacheRead, color: SPLIT_COLORS.cacheRead },
		{ key: "cacheWrite", label: "Cache write", value: costSplit.cacheWrite, color: SPLIT_COLORS.cacheWrite },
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
						display: `${formatCost(part.value)} · ${partsTotal > 0 ? formatPercent(part.value / partsTotal) : "-"}`,
					}))}
				/>
			</div>
		</Card>
	);
}

function Breakdown({
	title,
	description,
	rows,
	label,
}: {
	title: string;
	description?: string;
	rows: readonly WorkflowGroupRow[];
	label: (row: WorkflowGroupRow) => string;
}) {
	const columns = useMemo<Column<WorkflowGroupRow>[]>(
		() => [
			{ key: "name", header: "", render: row => label(row), sort: row => label(row) },
			{
				key: "cost",
				header: "Cost",
				align: "right",
				render: row => formatCost(row.cost),
				sort: row => row.cost,
			},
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
		],
		[label],
	);
	return (
		<Card index={2} title={title} description={description} flush>
			<Table
				rows={rows}
				rowKey={row => `${row.provider ?? ""}\0${row.key}`}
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

function Tools({ data }: { data: WorkflowDashboardStats }) {
	const { tools } = data;
	return (
		<Card index={4} title="Tool calls" description="Every agent type; calls recorded in the window">
			<div className="stack" style={{ gap: 12 }}>
				<StatGrid min={120}>
					<Stat size="sm" label="Calls" value={formatInteger(tools.calls)} />
					<Stat
						size="sm"
						label="Failed"
						value={formatInteger(tools.errors)}
						hint={formatErrorRate(tools.calls > 0 ? tools.errors / tools.calls : 0)}
					/>
					<Stat size="sm" label="wait" title="Calls to the wait tool" value={formatInteger(tools.waitCalls)} />
				</StatGrid>
				{tools.byTool.length === 0 ? (
					<EmptyState title="No tool calls in this window" />
				) : (
					<BarList items={tools.byTool.map(row => ({ key: row.tool, label: row.tool, value: row.calls }))} />
				)}
			</div>
		</Card>
	);
}

function Compactions({ data }: { data: WorkflowDashboardStats }) {
	const c = data.compactions;
	return (
		<Card index={5} title="Compactions" description="Snapcompact context estimates before and after each compaction">
			{c === null ? (
				<EmptyState title="No compactions recorded in this window" />
			) : (
				<StatGrid min={140}>
					<Stat size="sm" label="Compactions" value={formatInteger(c.count)} />
					<Stat size="sm" label="Mean before" value={`${formatCompact(Math.round(c.meanTokensBefore))} tok`} />
					<Stat size="sm" label="Max before" value={`${formatCompact(c.maxTokensBefore)} tok`} />
					<Stat size="sm" label="Mean after" value={`${formatCompact(Math.round(c.meanTokensAfter))} tok`} />
					<Stat
						size="sm"
						label="Reduction"
						title="1 - sum(after) / sum(before)"
						value={c.meanReduction === null ? "-" : formatPercent(c.meanReduction)}
					/>
				</StatGrid>
			)}
		</Card>
	);
}
