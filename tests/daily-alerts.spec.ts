/**
 * Alerts on the daily counts (2026-12-18, backlog priority 1): each dataset vs its own last run-day; a count that ROSE or
 * reached a person's limit fires; unrecorded is UNKNOWN; a count the run does not take is named. Pure (alerts.ts).
 */
import { test, expect } from "@playwright/test";
import * as fs from "fs";
import * as path from "path";
import { evaluateAlerts, alertsText, alertLimit, ALERT_METRICS, NOT_COUNTED } from "../tools/modules/alerts";
import { enrichmentStallSplit } from "../tools/modules/retrigger-policy";

const e = (dataset: string, n: Record<string, number | null | undefined>) => ({ dataset, ts: "2026-12-18T10:00:00Z", n });
const noLimit = () => null;

test("RISE: a count up since the dataset's own last run-day fires; flat or down does not; another dataset is never the baseline", () => {
  const r = evaluateAlerts("2026-12-18",
    [e("MCP Only", { enrPending: 40, liveEnrIssues: 5, enrFailed: 2, neverRanIngestion: 10, webhookMissing: 3 }),
     e("All Processing", { enrPending: 900, liveEnrIssues: 0, enrFailed: 0, neverRanIngestion: 300, webhookMissing: 0 })],
    { day: "2026-12-16", entries: [e("MCP Only", { enrPending: 30, liveEnrIssues: 5, enrFailed: 3, neverRanIngestion: 10, webhookMissing: 3 })] }, noLimit);
  const mcp = (k: string) => r.rows.find(x => x.dataset === "MCP Only" && x.metric === k)!;
  expect(mcp("enrPending")).toMatchObject({ state: "rose", value: 40, prev: 30, prevDay: "2026-12-16" });
  expect(mcp("enrPending").why).toBe("up 10 since 2026-12-16 (30 → 40) · no limit set");
  expect(mcp("enrFailed").state).toBe("ok");          // down
  expect(mcp("liveEnrIssues").state).toBe("ok");      // flat
  const ap = r.rows.find(x => x.dataset === "All Processing" && x.metric === "enrPending")!;
  expect(ap.state).toBe("ok");                         // no earlier run of THIS dataset: the rise is UNKNOWN, not fired
  expect(ap.why).toMatch(/no earlier run of this dataset to compare \(rise UNKNOWN\)/);
  expect(r.firing).toBe(1);
  expect(r.rows[0].metric).toBe("enrPending");        // firing first
});

test("LIMIT: only a person's hub.env value; reached fires (with or without a rise); unset or junk is no limit", () => {
  expect(alertLimit("ALERT_X", () => undefined)).toBeNull();
  expect(alertLimit("ALERT_X", () => " ")).toBeNull();
  expect(alertLimit("ALERT_X", () => "abc")).toBeNull();
  expect(alertLimit("ALERT_X", () => "-1")).toBeNull();
  expect(alertLimit("ALERT_X", () => "0")).toBe(0);
  const lim = (env: string) => (env === "ALERT_WEBHOOKS_MISSING" ? 5 : null);
  const r = evaluateAlerts("2026-12-18", [e("MCP Only", { webhookMissing: 5, enrPending: 1 })], null, lim);
  const w = r.rows.find(x => x.metric === "webhookMissing")!;
  expect(w).toMatchObject({ state: "limit", limit: 5 });
  expect(w.why).toContain("limit 5 — REACHED");
  const both = evaluateAlerts("2026-12-18", [e("MCP Only", { webhookMissing: 9 })], { day: "2026-12-17", entries: [e("MCP Only", { webhookMissing: 2 })] }, lim);
  expect(both.rows.find(x => x.metric === "webhookMissing")!.state).toBe("rose+limit");
});

test("UNKNOWN: an unrecorded count (older entry) is UNKNOWN, never 0 or quiet; no run today says so", () => {
  const r = evaluateAlerts("2026-12-18", [e("MCP Only", { webhookMissing: 1 })], null, noLimit);
  const u = r.rows.find(x => x.metric === "enrPending")!;
  expect(u).toMatchObject({ state: "unknown", value: null });
  expect(r.unknown).toBe(ALERT_METRICS.length - 1);
  const prevNull = evaluateAlerts("2026-12-18", [e("MCP Only", { enrPending: 4 })], { day: "2026-12-17", entries: [e("MCP Only", {})] }, noLimit);
  expect(prevNull.rows.find(x => x.metric === "enrPending")!.why).toMatch(/not recorded on 2026-12-17 \(rise UNKNOWN\)/);
  const none = evaluateAlerts("2026-12-18", [], null, noLimit);
  expect(none.noRun).toBe(true);
  expect(alertsText(none)).toBe(`No run today (2026-12-18) — alerts UNKNOWN, not "quiet". Run today's pull.`);
  expect(alertsText(r)).toContain(`No alert — 2026-12-18 (${ALERT_METRICS.length - 1} count(s) UNKNOWN)`);
  expect(NOT_COUNTED).toEqual([]);   // stalled > 24 h is counted since 2026-12-18 (below)
});

test("WIRING: the run journals both new counts; read-only route on the audit; the Report shows the card; nothing is sent", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "tools", "modules", "mcp-validation.ts"), "utf8");
  expect(src).toContain("enrPending: out.e2InProgress, neverRanIngestion: stats.notReached - stats.ingestionBlocked,");
  expect(src).toContain("enrStalled: e2Stall.stalled, enrAgeUnknown: e2Stall.ageUnknown,");
  expect(src).toContain('method === "GET" && pathname === "/mcp/alerts"');
  expect(fs.readFileSync(path.join(__dirname, "..", "tools", "modules", "hub-mode.ts"), "utf8")).toContain('pathname === \\"/mcp/alerts\\"');
  const view = fs.readFileSync(path.join(__dirname, "..", "tools", "public", "app", "reportview.js"), "utf8");
  expect(view).toContain('getJson("/mcp/alerts")');
  const mod = fs.readFileSync(path.join(__dirname, "..", "tools", "modules", "alerts.ts"), "utf8");
  expect(mod).not.toMatch(/\bfetch\(|sendMail|webhook\.post|https?:\/\//);
});

// Stalled > 24 h (2026-12-18, later): the guardrail's backlog-vs-stall rule, counted from the timestamps the index run
// already reads — no extra request. No timestamp is age UNKNOWN: never stalled, never running, said beside the count.
test("stalled: the guardrail's age rule, counted; no timestamp is UNKNOWN and said; a rise fires", () => {

  const now = Date.parse("2026-12-18T12:00:00Z");
  expect(enrichmentStallSplit(["2026-12-17T11:00:00Z", "2026-12-18T10:00:00Z", "", "not a date", "2026-12-17T12:00:00Z"], now, 24))
    .toEqual({ stalled: 2, running: 1, ageUnknown: 2 });   // exactly 24 h is stalled — the guardrail's `hours < stall` keeps running
  const r = evaluateAlerts("2026-12-18", [e("MCP Only", { enrStalled: 3, enrAgeUnknown: 2 })],
    { day: "2026-12-17", entries: [e("MCP Only", { enrStalled: 1 })] }, noLimit);
  const s = r.rows.find(x => x.metric === "enrStalled")!;
  expect(s).toMatchObject({ state: "rose", value: 3, prev: 1 });
  expect(s.why).toContain("2 more with no timestamp — age UNKNOWN, not counted");
  expect(ALERT_METRICS.find(m => m.key === "enrStalled")!.env).toBe("ALERT_ENR_STALLED");
});
