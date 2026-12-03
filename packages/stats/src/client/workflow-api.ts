import type { WorkflowDashboardStats, WorkflowWindow } from "./types";

/**
 * Workflow endpoint client. Kept out of `api.ts` on purpose: the hosted export
 * viewer bundles `api.ts`, so any edit there would stale its committed
 * `viewer.generated.json`.
 */
export async function getWorkflowStats(window: WorkflowWindow, signal?: AbortSignal): Promise<WorkflowDashboardStats> {
	const endpoint = `/api/stats/workflow?window=${encodeURIComponent(window)}`;
	const res = await fetch(endpoint, { signal });
	if (!res.ok) throw new Error(`HTTP error ${res.status} on ${endpoint}`);
	return (await res.json()) as WorkflowDashboardStats;
}
