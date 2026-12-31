/**
 * tests/pull-split.spec.ts — ops, 2026-12-17: MCP Only READS Shipped + Flighting only (the rest listed for the roster,
 * counted, not read); Blocked on Merchant / Safety are their own pulls; a state-excluded row is carved out like a
 * WordPress row — on no sheet, counted.
 */
import { test, expect } from "@playwright/test";
import { LIVE_DATASETS, categorize, BLOCKED_STATES_OWN_PULL, readStatesOf, stateShownBy } from "../tools/modules/mcp-validation";

// 2026-12-28 (ops): "MCP only contain all of states except Store Unavailable or Merchant Uninstalled. All other drop down
// should be run only non-MCP" · "Separate per state" · MCP Only split in parts.
test("MCP Only reads every MCP state but Store Unavailable / Merchant Uninstalled; every other daily pull is non-MCP, one state", () => {
  const m = LIVE_DATASETS.mcp;
  expect(m.onlyStates).toBeUndefined();
  expect([...(m.exceptStates ?? [])].sort()).toEqual(["Merchant Uninstalled", "Store Unavailable"]);
  expect([...(m.extraScope ?? [])].sort()).toEqual(["Pending Analysis", "Ready for Merchant", "Waitlisted"]);
  expect(m.population).toMatch(/every state READ except (Merchant Uninstalled|Store Unavailable) \/ (Merchant Uninstalled|Store Unavailable)/);
  expect(readStatesOf(m)!("Blocked on Safety")).toBe(true);
  expect(readStatesOf(m)!("store unavailable")).toBe(false);
  expect([...BLOCKED_STATES_OWN_PULL].sort()).toEqual(["Blocked on Merchant", "Blocked on Safety"]);
  const daily = Object.entries(LIVE_DATASETS).filter(([, d]) => d.daily);
  expect(daily.map(([k]) => k).sort()).toEqual(["blocked_merchant_nonmcp", "blocked_safety_nonmcp", "bugfixing_nonmcp", "mcp",
    "nonmcp_merchanttesting", "nonmcp_processing", "pending_nonmcp", "waitlisted_nonmcp"]);
  for (const [k, d] of daily.filter(([k]) => k !== "mcp")) {
    expect(d.excludeMcp, k).toBe(true);
    expect(d.statuses?.length, k).toBe(1);
    expect(d.baseline, k).toBe("own");
    expect(d.label, k).toMatch(/^Non-MCP /);
    expect(d.population, k).toMatch(/Experience ≠ MCP/);
  }
  expect(LIVE_DATASETS.blocked_safety_nonmcp.statuses).toEqual(["Blocked on Safety"]);
  expect(LIVE_DATASETS.blocked_merchant_nonmcp.statuses).toEqual(["Blocked on Merchant"]);
  // a Blocked state is shown by MCP Only (its MCP merchants) and by its non-MCP pull — by no other daily pull
  for (const [k, d] of daily) expect(stateShownBy("Blocked on Safety", d.label), k).toBe(k === "mcp" || k === "blocked_safety_nonmcp");
});

test("MCP Only works Waitlisted / Pending / Ready for Merchant as scope with no eligibility / safety gate; SU stays out", () => {
  const row = (ad: string, st: string, cm = '{"isEligible":"NotEligible"}') =>
    ({ AdID: ad, Status: st, Experience: "MCP", CosmosMetadata: cm, SafetyCheckStatus: "Unsafe" });
  const r = categorize([row("sample-store.example", "Waitlisted"), row("sample-store.example", "Pending Analysis"), row("sample-store.example", "Store Unavailable")],
    { sheetName: "Index", sheetNames: ["Index"], reupload: false, extraScope: LIVE_DATASETS.mcp.extraScope });
  expect(r.inScope.map(x => x.AdID).sort()).toEqual(["sample-store.example", "sample-store.example"]);
  expect(r.outOfScope.map(x => x.AdID)).toEqual(["sample-store.example"]);
  // without the option (an upload, another pull) the main whitelist still decides
  const u = categorize([row("sample-store.example", "Waitlisted")], { sheetName: "Index", sheetNames: ["Index"], reupload: false });
  expect(u.inScope).toHaveLength(0);
});

test("a StateExcluded row is carved out of every sheet input and counted", () => {
  const row = (o: Record<string, string>) => ({ AdID: "", Status: "Shipped", Experience: "MCP", ...o });
  const r = categorize([row({ AdID: "sample-store.example" }), row({ AdID: "sample-store.example", Status: "Processing", StateExcluded: "Processing" })],
    { source: "live" } as never);
  expect((r.stateExcluded ?? []).map(x => x.AdID)).toEqual(["sample-store.example"]);
  expect(r.allRows.map(x => x.AdID)).toEqual(["sample-store.example"]);
  expect(r.headers).not.toContain("StateExcluded");
});
