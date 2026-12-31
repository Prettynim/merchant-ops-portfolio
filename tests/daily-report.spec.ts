/**
 * tests/daily-report.spec.ts — THE Daily Report (2026-12-18, daily-report.ts · GET /mcp/daily-report). One day, said on
 * its face; UNKNOWN never 0; runs never summed; sends per state from the ledger's own state.
 */
import { test, expect } from "@playwright/test";
import { buildDailyReport, dailyReportText, dailyReportSheets, sendKind, type DailyReportInput, type ReportRun } from "../tools/modules/daily-report";
import type { LedgerEntry } from "../tools/modules/retrigger-guard";

const DAY = "2026-12-18";
const run = (over: Partial<ReportRun> & { today?: Partial<ReportRun["today"]> } = {}): ReportRun => ({
  ts: `${DAY}T09:00:00.000Z`, dataset: "MCP Only", population: "MCP · Shipped + Flighting + Ready for Merchant",
  n: { pulled: 1300, inScope: 1200, merchantBlocked: 40, testPass: 900, testFail: 30, testNotRun: 270, stepsToFire: 12 },
  ...over,
  today: { baselineKnown: true, baselineDay: "2026-12-17", baselineGapDays: 1, newToday: 5, carried: 20, resolved: 7, left: 2, byDesignNow: 0,
    blockedByKind: { step_failed: 10, step_missing: 15 }, ...(over.today ?? {}) },
});
const L = (adID: string, action: string, state?: string, ts = `${DAY}T10:00:00.000Z`): LedgerEntry =>
  ({ adID, action, ts, runId: "r", tool: "fix-queue", ...(state ? { state } : {}) });
const input = (over: Partial<DailyReportInput> = {}): DailyReportInput => ({
  day: DAY, runs: [run()], uniqueMerchants: { total: 1200, mcp: 1200, nonMcp: 0, unknown: 0 }, ledger: [], outcomes: null,
  census: { at: `${DAY}T08:59:00.000Z`, takenBy: "MCP Only", total: 4300, byState: { Shipped: 900, "Waiting On Enrichment": 30 } },
  coverage: [{ state: "Shipped", count: 900, owner: "MCP Only", alsoReadBy: [], status: "read" },
    { state: "Waiting On Enrichment", count: 30, owner: null, alsoReadBy: [], status: "not_read" }],
  upgraded: null, localDay: ts => ts.slice(0, 10), ...over,
});

test("one day, named; the census names a state no pull reads; no baseline for BA is UNKNOWN, never 0", () => {
  const { text } = dailyReportText(buildDailyReport(input()));
  expect(text).toContain("DAILY report · 2026-12-18 (one day — not a week)");
  expect(text).toContain("⚠ NOT READ by any pull: Waiting On Enrichment 30 — no pull covers them (UNKNOWN).");
  expect(text).toMatch(/Upgraded to BA\n.*UNKNOWN\s*$/m);
  expect(text).toMatch(/MCP Only\s+09:00\s+1,200\s+2026-12-17\s+5\s+7\s+2\s+20\s+10\s+15\s+900 \/ 30 \/ 270/);
  expect(text).not.toMatch(/since yesterday/);
});

test("sends are counted by the state RECORDED at the send; none recorded ⇒ UNKNOWN (not recorded), listed last", () => {
  const r = buildDailyReport(input({ ledger: [
    L("a", "onboarding:ProductIngestion", "Processing"), L("b", "webhooks", "Processing"), L("c", "status:Blocked on Merchant", "Shipped"),
    L("d", "brandvoice"), L("e", "onboarding:MetadataUpdate", "Shipped", "2026-12-17T10:00:00.000Z"),   // another day — not counted
  ] }));
  expect(r.sends.total).toBe(4);
  expect(r.sends.byState.map(s => [s.state, s.total])).toEqual([["Processing", 2], ["Shipped", 1], ["UNKNOWN (not recorded)", 1]]);
  expect(r.sends.byState[0].byKind).toEqual({ "Step retrigger": 1, Webhooks: 1 });
  expect(sendKind("test_trigger")).toBe("Test trigger");
});

test("still blocked by reason: summed only when EVERY run recorded it; one older run ⇒ UNKNOWN", () => {
  const two = buildDailyReport(input({ runs: [run(), run({ dataset: "All Processing / Merchant Testing", today: { blockedByKind: { step_missing: 5, enrichment_failed: 1 } } })] }));
  expect(two.blocked.map(b => [b.label, b.count])).toEqual([["A step is missing", 20], ["A step failed", 10], ["Enrichment failed", 1]]);
  const old = buildDailyReport(input({ runs: [run(), run({ dataset: "x", today: { blockedByKind: undefined } })] }));
  expect(old.blockedKnown).toBe(false);
  // Per run now: the run that did not record its reasons reads UNKNOWN in its own Step failed / Step missing cells.
  expect(dailyReportText(old).text).toMatch(/\bx\s+09:00.*UNKNOWN\s+UNKNOWN/);
});

test("no run, no census, no outcomes: every section says UNKNOWN or none in words; the Excel has one sheet per section", () => {
  const r = buildDailyReport(input({ runs: [], uniqueMerchants: null, census: null, coverage: null }));
  const { text, html } = dailyReportText(r);
  expect(text).toContain("UNKNOWN — no MCP list was read today.");
  expect(text).toContain("No pull finished today.");
  expect(text).toContain("🔁 Retriggers judged by the next run\n  UNKNOWN — could not be read.");
  expect(html).toContain("<b>📋 Merchant Issue Detection — DAILY report · 2026-12-18 (one day — not a week)</b>");
  expect(html).toContain("<table");
  expect(dailyReportSheets(r).map(([n]) => n)).toEqual(["Report", "MCP Census", "Runs", "Sends by State", "Still Blocked"]);
});

test("2026-12-29 (ops, the pasted Teams report): markers are not sends · out-of-scope states named as such · a daily pull with no run said · glance never sums the runs", () => {
  const r = buildDailyReport(input({
    ledger: [L("a", "onboarding:Enrichment", "Bug Fixing"), L("a", "skiplive", "Bug Fixing"), L("b", "onboarding:ProductIngestion", "Merchant Testing"), L("b", "refresh30", "Merchant Testing")],
    coverage: [{ state: "Shipped", count: 900, owner: "MCP Only", alsoReadBy: [], status: "read" },
      { state: "Merchant Uninstalled", count: 1147, owner: null, alsoReadBy: [], status: "not_read", skippedBy: "MCP Only" },
      { state: "Waiting On Enrichment", count: 30, owner: null, alsoReadBy: [], status: "not_read" }],
    expected: ["MCP Only", "Non-MCP Merchant Testing"],
    runs: [run(), run({ dataset: "Non-MCP Processing", today: { baselineKnown: false } })],
    outcomes: { total: { merchants: 4, resolved: 1, stillMissing: 1, left: 0, notVerified: 2 } } as any,
  }));
  expect(r.sends.total).toBe(2);
  expect(r.sends.kinds).toEqual(["Step retrigger"]);
  expect(r.sends.byState.find(s => s.state === "Bug Fixing")).toMatchObject({ total: 1, skipLive: 1 });
  expect(r.notRunYet).toEqual(["Non-MCP Merchant Testing"]);
  const { text, html } = dailyReportText(r);
  expect(text).toContain("Out of scope (by design, not worked): Merchant Uninstalled 1,147 — MCP Only leaves them out.");
  expect(text).toContain("⚠ NOT READ by any pull: Waiting On Enrichment 30");
  expect(text).not.toMatch(/Merchant Uninstalled\s+1,147\s+🟦/);           // not in the read table
  expect(text).toContain("⚪ Not run yet today: Non-MCP Merchant Testing — its numbers are UNKNOWN, not zero.");
  expect(text).toContain("1 (1 skip-live)");
  expect(text).toMatch(/Non-MCP Processing\s+09:00\s+1,200\s+first run — nothing to compare\s+—\s+—\s+—/);
  expect(text).toMatch(/2\s+1 of 4\s+UNKNOWN/);                              // glance: sends 2 · retriggers resolved 1 of 4 · BA UNKNOWN
  expect(html.match(/<table/g)?.length).toBe(5);
});
