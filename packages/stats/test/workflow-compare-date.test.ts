import { describe, expect, it } from "bun:test";
import { parseHash } from "../src/client/data/useHashRoute";
import { clampCompareDate } from "../src/client/workflow-api";

describe("clampCompareDate", () => {
	it("passes prev/off through and ignores an unbounded range", () => {
		expect(clampCompareDate("prev", "2026-12-01")).toBe("prev");
		expect(clampCompareDate("off", "2026-12-01")).toBe("off");
		expect(clampCompareDate("2026-12-03", null)).toBe("2026-12-03");
	});

	it("keeps a date on or before the latest allowed day", () => {
		expect(clampCompareDate("2026-11-20", "2026-12-01")).toBe("2026-11-20");
		expect(clampCompareDate("2026-12-01", "2026-12-01")).toBe("2026-12-01");
	});

	it("clamps a date past the latest allowed day", () => {
		expect(clampCompareDate("2026-12-03", "2026-12-01")).toBe("2026-12-01");
		expect(clampCompareDate("2027-01-01", "2026-12-01")).toBe("2026-12-01");
	});
});

describe("parseHash cmp", () => {
	it("accepts a real calendar day and rejects impossible dates", () => {
		expect(parseHash("#/workflow?range=7d&cmp=2026-02-28").cmp).toBe("2026-02-28");
		expect(parseHash("#/workflow?range=7d&cmp=2028-02-29").cmp).toBe("2028-02-29");
		expect(parseHash("#/workflow?range=7d&cmp=2026-02-30").cmp).toBe("prev");
		expect(parseHash("#/workflow?range=7d&cmp=2026-13-01").cmp).toBe("prev");
	});
});
