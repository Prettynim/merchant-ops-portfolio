/**
 * tests/report-numbers.spec.ts — the Test agent's audit of the Dec 17 "Copy for Teams" (2026-12-18): numbers that read
 * wrong. Each test pins one fix.
 */
import { test, expect } from "@playwright/test";
import { judgeByRuns, actionMatches, actionJudgeable, type IssueSnap } from "../tools/modules/issue-tracker";
import { retriggerOutcomes } from "../tools/modules/retrigger-outcomes";
import { tilesFrom, reportModel, teamsReport } from "../tools/public/app/report.mjs";

const snap = (ts: string, issues: Record<string, string[]>, read = Object.keys(issues)): IssueSnap =>
  ({ ts, dataset: "MCP Only", pulled: Object.fromEntries(read.map(a => [a, "Shipped"])), read, issues } as unknown as IssueSnap);

test("a status move, an email or a safety re-run targets no issue — never judged resolved", () => {
  for (const a of ["status:Processing", "safety", "refresh30", "script"]) expect(actionJudgeable(a)).toBe(false);
  for (const a of ["webhooks", "brandvoice", "test_trigger", "onboarding:ProductIngestion"]) expect(actionJudgeable(a)).toBe(true);
  const after = snap("2026-12-18T10:00:00.000Z", { a: [] });
  expect(judgeByRuns("a", "status:Processing", "2026-12-18T09:00:00.000Z", [after]).verdict).toBe("not_judged");
});

test("Client Config and a test trigger are matched to THEIR issue — still there means still there", () => {
  expect(actionMatches("onboarding:ClientConfig", "Readiness", "ClientConfig")).toBe(true);
  expect(actionMatches("test_trigger", "Test", "failed")).toBe(true);
  const before = snap("2026-12-18T08:00:00.000Z", { a: ["Test|failed"] }), after = snap("2026-12-18T10:00:00.000Z", { a: ["Test|failed"] });
  expect(judgeByRuns("a", "test_trigger", "2026-12-18T09:00:00.000Z", [before, after]).verdict).toBe("still_there");
});

test("nothing to resolve: the run before the trigger read the merchant WITHOUT the issue ⇒ not judged", () => {
  const before = snap("2026-12-18T08:00:00.000Z", { a: [] }), after = snap("2026-12-18T10:00:00.000Z", { a: [] });
  expect(judgeByRuns("a", "onboarding:ProductIngestion", "2026-12-18T09:00:00.000Z", [before, after]).verdict).toBe("not_judged");
  const had = snap("2026-12-18T08:00:00.000Z", { a: ["Missing Step|ProductIngestion"] });
  expect(judgeByRuns("a", "onboarding:ProductIngestion", "2026-12-18T09:00:00.000Z", [had, after]).verdict).toBe("resolved");
});

test("retrigger outcomes: status moves are not retriggers; an unjudgeable write is NOT VERIFIED, never resolved", () => {
  const ledger = [
    { adID: "a", action: "status:Processing", ts: "2026-12-18T09:00:00.000Z" },
    { adID: "b", action: "safety", ts: "2026-12-18T09:00:00.000Z" },
  ] as never[];
  const r = retriggerOutcomes(ledger, {}, 14, "2026-12-18", [snap("2026-12-18T10:00:00.000Z", { a: [], b: [] })]);
  expect(r.total).toMatchObject({ merchants: 1, resolved: 0, notVerified: 1 });
});

test("the Report names its baseline, says UNKNOWN without one, and the Teams copy is DAILY", () => {
  const T = tilesFrom({ last: { parsed: { stats: { total: 10, inScope: 5 } } }, od: { hasData: false },
    today: { ready: true, baselineKnown: true, baselineDay: "2026-12-11", baselineGapDays: 6, newToday: [1], carried: [], resolved: [1, 2], fireNow: [], held: [], notIndexed: 0 } });
  expect(T["mcp-c-ba"]).toBe("?");                                  // no prior day: UNKNOWN, not 0
  const m = reportModel(T);
  expect(m.K.upgraded).toBeNull();
  expect(m.kpis.find((k: { label: string }) => /Upgraded|Left/.test(k.label)).sub).toBe("no prior day — UNKNOWN");
  expect(m.hl.map((h: string[]) => h[1])).toContain("2 resolved (read today and clean) vs 2026-12-11 (6 days back)");
  const { text } = teamsReport(m, { now: new Date(2026, 11, 18) });
  expect(text).toMatch(/DAILY report · .* \(one day\)/);
  expect(text).toContain("Today (vs 2026-12-11 (6 days back))");
  expect(text).toContain("Tests (Shipped + Flighting)");
  expect(text).not.toMatch(/since yesterday/);
});

import { dailyTriage, worstBlocker } from "../tools/modules/daily-triage";
import { ENRICH_S2_STEP } from "../tools/modules/fix-coverage";
import type { PiRow } from "../tools/modules/product-index";

test("Enrichment Stage 2 NotStarted below Live is BY DESIGN: no blocker, and yesterday's signature is not RESOLVED", () => {
  const s2 = (adID: string) => ({ adID, verdict: "pass", statusLabel: "", errorDetails: "", skippedSteps: [], missingRequired: [],
    failedSteps: [{ stepName: ENRICH_S2_STEP, status: "Failed", errorMessage: "Enrichment Stage 2 status: NotStarted" }] } as unknown as PiRow);
  expect(worstBlocker(s2("a"), "Shopify", "commerce", new Set(), "Processing")).toBeUndefined();
  expect(worstBlocker(s2("a"), "Shopify", "commerce", new Set(), "Shipped")?.kind).toBe("step_failed");   // Live: still a blocker
  const t = dailyTriage(
    { merchants: [{ adID: "a", state: "Processing", platform: "Shopify", agentKind: "commerce" }], piByAd: new Map([["a", s2("a")]]),
      fleetWide: new Set(), msRows: [], today: "2026-12-18" },
    { readIssueSnapshot: () => ({ a: `failed:${ENRICH_S2_STEP}` }), issueHistoryDays: () => ({ days: 0, capped: false }) } as never);
  expect(t.carried.length).toBe(0);
  expect(t.resolved.length).toBe(0);
  expect(t.byDesignNow).toBe(1);
});

// UX review Phase B (2026-12-19): every share names its denominator; Shipped on MCP vs Shipped in scope are both said.
test("PHASE B: a share names what it is of; the pass rate is a percent of every Shipped + Flighting test; in scope beside Shipped", () => {
  const T = tilesFrom({
    last: { parsed: { stats: { total: 34, inScope: 31 } }, index: { stats: { stateReadiness: { byState: { Shipped: { testPassed: 30, testFailed: 0, notRunEnrOk: 1 } } } } } },
    ba: { hasData: true, hasRun: true, shippedTotal: 29, inScope: 27, ready: { actionable: 14 }, blocked: 12, gates: [], notIndexed: 0 },
  });
  const m = reportModel(T);
  const k = (l: string) => m.kpis.find(x => x.label === l)!;
  expect(k("Ready to upgrade").sub).toBe("48% of 29 Shipped");
  expect(k("Blocked (Shipped)").sub).toBe("41% of 29 Shipped");
  expect(k("Shipped on MCP").sub).toContain("· 27 in scope");
  expect(k("Test pass rate").v).toBe(97);
  expect((k("Test pass rate") as any).pctv).toBe(true);
  expect(k("Test pass rate").sub).toBe("Shipped + Flighting: 30 of 31 passed · 0 failed · 1 not run");
});
