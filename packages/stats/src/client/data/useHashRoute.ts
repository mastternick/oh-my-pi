import { useCallback, useEffect, useState } from "react";
import { type DashboardSection, SECTIONS } from "../app/nav";
import type { TimeRange } from "../types";
import { TIME_RANGES } from "./range";

export interface HashRoute {
	section: DashboardSection;
	range: TimeRange;
	/** Deep-linked trace session file (traces only). */
	session: string | null;
	/** Workflow comparison choice (Workflow only). */
	cmp: WorkflowCmp;
}

/** Workflow comparison choice: previous period, off, or the `YYYY-MM-DD` day the comparison window starts on. */
export type WorkflowCmp = "prev" | "off" | `${number}-${number}-${number}`;

export const DEFAULT_CMP: WorkflowCmp = "prev";

const CMP_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** True for a real calendar day written as `YYYY-MM-DD` (rejects `2026-02-30`). */
function isCalendarDay(value: string): boolean {
	const match = CMP_DATE.exec(value);
	if (!match) return false;
	const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
	const date = new Date(year, month - 1, day);
	return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day;
}

function parseCmp(value: string | null): WorkflowCmp {
	if (value === "prev" || value === "off") return value;
	return value !== null && isCalendarDay(value) ? (value as WorkflowCmp) : DEFAULT_CMP;
}

export function parseHash(hash: string): HashRoute {
	const [pathPart, queryPart] = hash.replace(/^#\/?/, "").split("?");
	const section = (SECTIONS as readonly string[]).includes(pathPart) ? (pathPart as DashboardSection) : "overview";
	const params = new URLSearchParams(queryPart ?? "");
	const rangeParam = params.get("range");
	const range = (TIME_RANGES as readonly string[]).includes(rangeParam ?? "") ? (rangeParam as TimeRange) : "24h";
	return { section, range, session: params.get("s"), cmp: parseCmp(params.get("cmp")) };
}

/** `cmp` is written only for the Workflow page and only when it differs from the default. */
export function buildHash({ section, range, session, cmp }: HashRoute): string {
	const sessionPart = session ? `&s=${encodeURIComponent(session)}` : "";
	const cmpPart = section === "workflow" && cmp !== DEFAULT_CMP ? `&cmp=${cmp}` : "";
	return `#/${section}?range=${range}${sessionPart}${cmpPart}`;
}

/**
 * Dashboard location in the URL hash (`#/models?range=7d`). Setters update
 * state synchronously and push a history entry, so the UI never waits on the
 * `hashchange` round trip.
 */
export function useHashRoute() {
	const [route, setRoute] = useState(() => parseHash(window.location.hash));

	useEffect(() => {
		const onHashChange = () => setRoute(parseHash(window.location.hash));
		window.addEventListener("hashchange", onHashChange);
		window.addEventListener("popstate", onHashChange);
		// Canonicalize a missing/partial hash without adding a history entry.
		const canonical = buildHash(parseHash(window.location.hash));
		if (window.location.hash !== canonical) history.replaceState(null, "", canonical);
		return () => {
			window.removeEventListener("hashchange", onHashChange);
			window.removeEventListener("popstate", onHashChange);
		};
	}, []);

	const navigate = useCallback((next: HashRoute, opts?: { replace?: boolean }) => {
		setRoute(next);
		const hash = buildHash(next);
		if (window.location.hash === hash) return;
		if (opts?.replace) history.replaceState(null, "", hash);
		else history.pushState(null, "", hash);
	}, []);

	const setSection = useCallback(
		(section: DashboardSection) =>
			// The deep-linked session only applies to the traces view.
			navigate({ ...route, section, session: section === "traces" ? route.session : null }),
		[route, navigate],
	);
	const setRange = useCallback((range: TimeRange) => navigate({ ...route, range }), [route, navigate]);
	const setSession = useCallback((session: string | null) => navigate({ ...route, session }), [route, navigate]);
	const setCmp = useCallback((cmp: WorkflowCmp) => navigate({ ...route, cmp }), [route, navigate]);
	const replaceCmp = useCallback(
		(cmp: WorkflowCmp) => navigate({ ...route, cmp }, { replace: true }),
		[route, navigate],
	);

	return { ...route, setSection, setRange, setSession, setCmp, replaceCmp };
}
