import { getAuxiliaryCostStats } from "../api";
import { formatCompact, formatCost, formatEstimatedCost, formatInteger, formatPercent } from "../data/formatters";
import { useQuery } from "../data/query";
import { rangeMeta } from "../data/range";
import type { AuxiliaryCostRow, TimeRange } from "../types";
import { Badge, Card, type Column, EmptyState, QueryView, Table, TableSkeleton } from "../ui";

const MISSING_USAGE_TITLE = "Zero cost and zero tokens: the calls journaled no usage, so this spend is unknown";
const UNPRICED_TITLE = "Tokens were recorded but no tariff could price them: the cost shown leaves these calls out";

const COLUMNS: readonly Column<AuxiliaryCostRow>[] = [
	{
		key: "purpose",
		header: "Purpose",
		sort: row => row.purpose,
		render: row => <span className="cell-primary">{row.purpose}</span>,
	},
	{
		key: "category",
		header: "Category",
		sort: row => row.category,
		render: row => <span className="muted">{row.category}</span>,
	},
	{
		key: "calls",
		header: "Calls",
		align: "right",
		sort: row => row.calls,
		render: row => <span className="num">{formatInteger(row.calls)}</span>,
	},
	{
		key: "input",
		header: "Input",
		title: "Uncached input tokens",
		align: "right",
		sort: row => row.inputTokens,
		render: row => <span className="num">{formatCompact(row.inputTokens)}</span>,
	},
	{
		key: "output",
		header: "Output",
		align: "right",
		sort: row => row.outputTokens,
		render: row => <span className="num">{formatCompact(row.outputTokens)}</span>,
	},
	{
		key: "cacheRead",
		header: "Cache read",
		align: "right",
		sort: row => row.cacheReadTokens,
		render: row => <span className="num">{formatCompact(row.cacheReadTokens)}</span>,
	},
	{
		key: "cost",
		header: "Cost",
		title: "API-equivalent cost",
		align: "right",
		sort: row => row.cost,
		render: row =>
			row.usageMissing ? (
				<span title={MISSING_USAGE_TITLE}>
					<Badge tone="warn">usage not captured</Badge>
				</span>
			) : (
				<span className="row" style={{ gap: 6, justifyContent: "flex-end" }}>
					{row.unpricedCalls > 0 && (
						<span title={UNPRICED_TITLE}>
							<Badge tone="warn">{formatInteger(row.unpricedCalls)} unpriced</Badge>
						</span>
					)}
					<span className="num">
						{formatEstimatedCost(row.cost, row.unpricedCalls, row.cost > 0 && row.cost < 1 ? 4 : 2)}
					</span>
				</span>
			),
	},
	{
		key: "share",
		header: "Share",
		title: "Share of the window's total spend, conversation turns included",
		align: "right",
		sort: row => row.share,
		render: row => (
			<span className="num">{formatPercent(row.share, row.share > 0 && row.share < 0.001 ? 2 : 1)}</span>
		),
	},
	{
		key: "models",
		header: "Models",
		render: row => {
			const hidden = row.modelCount - row.models.length;
			return (
				<span
					className="muted truncate"
					title={row.models.map(m => `${m.model} (${formatInteger(m.calls)})`).join("\n")}
				>
					{row.models.map(m => m.model).join(", ")}
					{hidden > 0 ? ` +${hidden}` : ""}
				</span>
			);
		},
	},
];

/** Auxiliary LLM spend by purpose (side channels, advisors by slug) over the page's active range. */
export function AuxiliaryCostCard({ active, range, index }: { active: boolean; range: TimeRange; index?: number }) {
	const query = useQuery(["auxiliary-cost", range], ({ signal }) => getAuxiliaryCostStats(range, signal), {
		enabled: active,
	});
	const meta = rangeMeta(range);
	const data = query.data;
	return (
		<Card
			index={index}
			title="Cost auxiliar pe scop"
			description={`Side-channel and advisor spend in ${meta.windowLabel}. Turns count in the total only.`}
			stale={query.stale}
			flush
			footer={
				data && data.rows.length > 0 ? (
					<div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "4px 24px" }}>
						<span>
							<strong>Total auxiliary</strong>{" "}
							<span className="num">
								{formatEstimatedCost(data.auxiliary.totalCost, data.auxiliary.unpricedCalls)} ·{" "}
								{formatPercent(data.auxiliary.share)} ·{" "}
								{formatInteger(data.auxiliary.totalRequests)} calls ·{" "}
								{formatCompact(data.auxiliary.totalInputTokens)} in ·{" "}
								{formatCompact(data.auxiliary.totalOutputTokens)} out ·{" "}
								{formatCompact(data.auxiliary.totalCacheReadTokens)} cache read
							</span>
							{data.auxiliary.unpricedCalls > 0 && (
								<>
									{" "}
									<span title={UNPRICED_TITLE}>
										<Badge tone="warn">{formatInteger(data.auxiliary.unpricedCalls)} unpriced</Badge>
									</span>
								</>
							)}
						</span>
						<span className="muted">
							Total spend <span className="num">{formatCost(data.totalCost)}</span> (turns{" "}
							<span className="num">{formatCost(data.turnCost)}</span>)
						</span>
					</div>
				) : undefined
			}
		>
			<QueryView query={query} skeleton={<TableSkeleton rows={6} />}>
				{({ rows, stale }) => (
					<>
						{stale && (
							<p className="muted" style={{ margin: 0, padding: "8px 16px" }}>
								Rollups refreshing, shares approximate.
							</p>
						)}
						<Table
							rows={rows}
							rowKey={row => row.purpose}
							columns={COLUMNS}
							initialSort={{ key: "cost", dir: "desc" }}
							dense
							empty={<EmptyState />}
						/>
					</>
				)}
			</QueryView>
		</Card>
	);
}
