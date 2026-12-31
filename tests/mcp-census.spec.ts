/**
 * tests/mcp-census.spec.ts — ops, 2026-12-18: "how we can collect the MCP number on each run … if we need different
 * state configuration, we need new plans". The census counts the whole MCP list by state on every pull; coverage says
 * which daily pull reads each state, so a state no pull reads is NAMED (Ready for Merchant fell out with #130).
 */
import { test, expect } from "@playwright/test";
import { censusOf, censusCoverage, censusLine, pullReads, BLANK_STATE } from "../tools/modules/mcp-census";
import { LIVE_DATASETS } from "../tools/modules/mcp-validation";

test("census: one count per adID (case-insensitive), by state; a blank state is its own bucket", () => {
  const c = censusOf([{ adID: "A", status: "Shipped" }, { adID: "a", status: "Shipped" }, { adID: "b", status: " Waitlisted " },
    { adID: "c", status: "" }, { adID: "", status: "Shipped" }], "MCP Only", "2026-12-18T10:00:00Z");
  expect(c).toEqual({ at: "2026-12-18T10:00:00Z", takenBy: "MCP Only", total: 3, byState: { Shipped: 1, Waitlisted: 1, [BLANK_STATE]: 1 } });
});

test("coverage from the REAL daily pulls: every worked MCP state has one owner; the rest are NOT READ, by name", () => {
  const byState = { Shipped: 150, Flighting: 10, "Ready for Merchant": 40, Processing: 900, "Merchant Testing": 1200, Waitlisted: 1800,
    "Bug Fixing": 60, "Blocked on Merchant": 300, "Blocked on Safety": 200, "Pending Analysis": 29, "Store Unavailable": 120, [BLANK_STATE]: 2 };
  const rows = censusCoverage({ byState }, pullReads(LIVE_DATASETS));
  const of = (s: string) => rows.find(r => r.state === s)!;
  // 2026-12-28: MCP Only reads every MCP state but Store Unavailable / Merchant Uninstalled; the non-MCP pulls claim none.
  for (const s of ["Shipped", "Flighting", "Ready for Merchant", "Processing", "Merchant Testing", "Waitlisted", "Bug Fixing",
    "Blocked on Merchant", "Blocked on Safety", "Pending Analysis"]) expect(of(s), s).toMatchObject({ owner: "MCP Only", alsoReadBy: [] });
  expect(of("Store Unavailable")).toMatchObject({ owner: null, status: "not_read" });
  expect(of(BLANK_STATE).status).toBe("unknown_state");
  expect(rows[0].state).toBe("Waitlisted");                                   // most merchants first
  expect(censusLine({ at: "", takenBy: "x", total: 4811, byState }, rows))
    .toBe("MCP 4,811 · read by a pull 4,689 · NOT READ by any pull 122 (Store Unavailable 120, (blank) 2)");
});

test("a non-MCP pull claims no MCP state; MCP Only reads by exception", () => {
  const reads = pullReads(LIVE_DATASETS);
  expect(reads.map(p => p.key)).toEqual(["mcp"]);
  expect([...(reads[0].except ?? [])].sort()).toEqual(["Merchant Uninstalled", "Store Unavailable"]);
});
