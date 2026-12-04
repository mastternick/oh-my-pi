import type { TimeRange, WorkflowDashboardStats } from "./types";

/** `compare` query value: `off`, `previous`, or the `YYYY-MM-DD` day the comparison window starts on. */
export type WorkflowCompareParam = "off" | "previous" | `${number}-${number}-${number}`;

/**
 * Workflow endpoint client. Kept out of `api.ts` on purpose: the hosted export
 * viewer bundles `api.ts`, so any edit there would stale its committed
 * `viewer.generated.json`.
 */
export async function getWorkflowStats(
	range: TimeRange,
	compare: WorkflowCompareParam,
	signal?: AbortSignal,
): Promise<WorkflowDashboardStats> {
	const endpoint = `/api/stats/workflow?range=${encodeURIComponent(range)}&compare=${encodeURIComponent(compare)}`;
	const res = await fetch(endpoint, { signal });
	if (!res.ok) throw new Error(`HTTP error ${res.status} on ${endpoint}`);
	return (await res.json()) as WorkflowDashboardStats;
}

/**
 * A `date` comparison later than `maxDate` (the latest start day whose window
 * still ends before the current one) would overlap the current window and be
 * rejected by the server; clamp it to `maxDate`. `prev`/`off`, earlier dates
 * and an unbounded range (`maxDate === null`) pass through unchanged.
 */
export function clampCompareDate<T extends string>(cmp: T, maxDate: string | null): T | string {
	if (cmp === "prev" || cmp === "off" || maxDate === null) return cmp;
	// `YYYY-MM-DD` strings order lexicographically.
	return cmp > maxDate ? maxDate : cmp;
}
