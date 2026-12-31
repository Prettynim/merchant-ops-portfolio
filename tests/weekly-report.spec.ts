/**
 * THE Weekly report (2026-12-18): seven days ending on `day`, DISTINCT merchants — never a sum of days.
 * Pure (weekly-report.ts): every input is passed in.
 */
import { test, expect } from "@playwright/test";
import * as fs from "fs";
import * as path from "path";
import { buildWeeklyReport, weeklyReportText, weeklyReportSheets, weekDays, merchantWeekOutcomes, type WeeklyReportInput } from "../tools/modules/weekly-report";
import type { IssueSnap } from "../tools/modules/issue-tracker";

const localDay = (ts: string) => ts.slice(0, 10);
const snap = (ts: string, o: Partial<IssueSnap>): IssueSnap => ({ ts, dataset: "MCP Only", population: "", pulled: {}, read: [], unread: [], issues: {}, ...o });
const ids = (mcp: string[], nonMcp: string[] = []) => ({ mcp, nonMcp, unknown: [] as string[] });
const input = (o: Partial<WeeklyReportInput> = {}): WeeklyReportInput => ({
  day: "2026-12-18", journal: [], ledger: [], outcomes: null, snaps: [], roster: { baseline: null, days: [] }, localDay, ...o,
});

test("WEEK: seven local days ending on the day, named in the title; a day with no run is named, never quiet", () => {
  expect(weekDays("2026-12-18")).toEqual(["2026-12-12", "2026-12-13", "2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17", "2026-12-18"]);
  expect(weekDays("2026-03-03")[0]).toBe("2026-02-25");
  const r = buildWeeklyReport(input({ journal: [{ day: "2026-12-17", entries: [{ dataset: "MCP Only", ids: ids(["a"]) }] }] }));
  expect(r.title).toMatch(/WEEKLY report · 2026-12-12 → 2026-12-18 \(7 days — distinct merchants, never a sum of days\)/);
  expect(r.daysWithRun).toEqual(["2026-12-17"]);
  expect(r.daysWithoutRun).toHaveLength(6);
  expect(weeklyReportText(r).text).toContain("1 of 7 days had a run — no run on 2026-12-12");
});

test("DISTINCT: a merchant in five runs is one merchant; MCP beats non-MCP; sends count both ways, state = the LAST send", () => {
  const journal = ["2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17", "2026-12-18"].map(day => ({ day, entries: [
    { dataset: "MCP Only", ids: ids(["a", "b"]) }, { dataset: "All Processing", ids: ids(["c"], ["a", "d"]) }] }));
  journal.push({ day: "2026-12-01", entries: [{ dataset: "MCP Only", ids: ids(["outside-the-week"]) }] });
  const ledger: any[] = [
    { adID: "a", ts: "2026-12-13T10:00:00", tool: "fix-queue", action: "onboarding:MetadataUpdate", state: "Processing" },
    { adID: "a", ts: "2026-12-17T10:00:00", tool: "fix-queue", action: "webhooks", state: "Shipped" },
    { adID: "b", ts: "2026-12-15T10:00:00", tool: "merchant-fixer", action: "onboarding:ProductIngestion" },
    { adID: "z", ts: "2026-12-05T10:00:00", tool: "fix-queue", action: "webhooks", state: "Shipped" },     // last week
    { adID: "y", ts: "2026-12-16T10:00:00", tool: "rfm", action: "rfm", state: "Ready for Merchant" },       // not a send tool
  ];
  const r = buildWeeklyReport(input({ journal, ledger }));
  expect(r.inScope).toEqual({ total: 4, mcp: 3, nonMcp: 1, unknown: 0 });
  expect(r.sends.sends).toBe(3);
  expect(r.sends.merchants).toBe(2);
  expect(r.sends.byState).toEqual([{ state: "Shipped", merchants: 1 }, { state: "UNKNOWN (not recorded)", merchants: 1 }]);
  expect(r.sends.byKind).toEqual([{ kind: "Step retrigger", merchants: 2 }, { kind: "Webhooks", merchants: 1 }]);
  expect(buildWeeklyReport(input()).inScope).toBeNull();     // no run ⇒ UNKNOWN, never 0
});

test("ISSUES: vs the last run BEFORE the week; cleared only when read with none — left / unread never cleared; worst across datasets", () => {
  const base = snap("2026-12-10T09:00:00", { pulled: { a: "Shipped", b: "Shipped", c: "Shipped", d: "Shipped", e: "Shipped", f: "Shipped" },
    read: ["a", "b", "c", "d", "e", "f"], issues: { a: ["Missing Step|X"], b: ["Missing Step|X"], c: ["Missing Step|X"], d: ["Webhook|missing"], e: ["Missing Step|X"] } });
  const end = snap("2026-12-18T09:00:00", { pulled: { a: "Shipped", b: "Shipped", d: "Shipped", e: "Processing", f: "Shipped" },
    read: ["a", "b", "d", "f"], unread: ["e"], issues: { b: ["Missing Step|Y"], f: ["Webhook|missing"] }, unreadCats: { d: ["Webhook"] } });
  const o = merchantWeekOutcomes(base, end);
  expect(Object.fromEntries(o.out)).toEqual({ a: "cleared", b: "still", c: "left", d: "unknown", e: "unknown" });
  // Still pulled but out of scope now (a scope change, e.g. MCP Only reading fewer states) is its own number, never "left".
  expect(merchantWeekOutcomes(base, { ...end, read: ["a", "b", "d", "f"], unread: [] }).out.get("e")).toBe("out_of_scope");
  // No longer pulled, but still on the week's last MCP list ⇒ a scope change too; gone from both ⇒ left.
  expect(merchantWeekOutcomes(base, end, new Set(["c"])).out.get("c")).toBe("out_of_scope");
  expect(merchantWeekOutcomes(base, end, new Set(["zz"])).out.get("c")).toBe("left");
  expect([...o.newIssue]).toEqual(["f"]);
  // A second dataset still blocks "a" ⇒ the merchant is STILL, counted once.
  const other = { ...snap("2026-12-11T09:00:00", { dataset: "All Processing", pulled: { a: "Processing" }, read: ["a"], issues: { a: ["Test|failed"] } }) };
  const otherEnd = { ...snap("2026-12-17T09:00:00", { dataset: "All Processing", pulled: { a: "Processing" }, read: ["a"], issues: { a: ["Test|failed"] } }) };
  const lone = snap("2026-12-16T09:00:00", { dataset: "All Waitlisted", pulled: { w: "Waitlisted" }, read: ["w"], issues: { w: ["Missing Step|X"] } });
  const r = buildWeeklyReport(input({ snaps: [base, end, other, otherEnd, lone] }));
  expect(r.issues.merchants).toEqual({ hadIssue: 5, cleared: 0, still: 2, left: 1, outOfScope: 0, unknown: 2, newIssue: 1 });
  expect(r.issues.noBaseline).toEqual(["All Waitlisted"]);
  expect(r.issues.lines.find(l => l.dataset === "MCP Only")).toMatchObject({ hadIssue: 5, cleared: 1, still: 1, left: 1, outOfScope: 0, unknown: 2, newIssue: 1, baselineDay: "2026-12-10", endDay: "2026-12-18" });
  const t = weeklyReportText(r).text;
  expect(t).toContain("5 merchant(s) had an issue at the start · 0 cleared · 2 still have one · 1 left the pull (MCP list not read this week — some may still be listed) · 0 out of the pull's scope now or no longer read by it (still on the MCP list — a scope change, not cleared) · 2 not read (UNKNOWN)");
  expect(t).toContain("No baseline before 2026-12-12 (not counted): All Waitlisted");
  expect(buildWeeklyReport(input({ snaps: [lone] })).issues.merchants).toBeNull();
});

test("MCP LIST and STILL BLOCKED: left = seen in the baseline or the week, gone at the end; blocked is a point in time; no baseline ⇒ UNKNOWN", () => {
  const roster = { baseline: { day: "2026-12-11", ids: ["a", "b", "c"] }, days: [
    { day: "2026-12-14", ids: ["a", "b", "c", "m"] }, { day: "2026-12-18", ids: ["a", "n"] }] };
  const journal = [
    { day: "2026-12-17", entries: [{ dataset: "MCP Only", today: { blockedByKind: { step_missing: 9 } } }] },
    { day: "2026-12-18", entries: [{ dataset: "MCP Only", today: { blockedByKind: { step_missing: 4, step_failed: 1 } } },
      { dataset: "All Processing", today: { blockedByKind: { step_missing: 2 } } }] }];
  const r = buildWeeklyReport(input({ roster, journal }));
  expect(r.roster).toEqual({ fromDay: "2026-12-11", toDay: "2026-12-18", fromCount: 3, toCount: 2, left: 3, joined: 1 });
  expect(r.blockedAsOf).toEqual({ day: "2026-12-18", byKind: { step_missing: 6, step_failed: 1 } });
  expect(weeklyReportText(r).text).toContain("3 left the MCP list · 1 joined — 2026-12-11 (3 on the list) → 2026-12-18 (2)");
  const none = buildWeeklyReport(input({ roster: { baseline: null, days: roster.days }, journal: [{ day: "2026-12-18", entries: [{ dataset: "MCP Only", today: {} }] }] }));
  expect(none.roster).toBeNull();
  expect(none.blockedAsOf).toBeNull();
  const t = weeklyReportText(none).text;
  expect(t).toContain("UNKNOWN — no MCP roster before the week");
  expect(t).toContain("UNKNOWN — the week's last run day did not record its reasons");
  expect(t).toContain("Retriggers judged by the runs after them\n• UNKNOWN — could not be read.");
  expect(weeklyReportSheets(none).map(s => s[0])).toEqual(["Report", "Days", "Issues by Dataset", "Sends"]);
});

test("WIRING: read-only route on the audit, the Report card switches Daily / Weekly, no adID in the text", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "tools", "modules", "mcp-validation.ts"), "utf8");
  expect(src).toContain('pathname === "/mcp/weekly-report" || pathname === "/mcp/weekly-report.xlsx"');
  expect(src).toContain("retriggerOutcomes(ledger, loadVerify(), WEEK_DAYS, day, snaps)");
  expect(fs.readFileSync(path.join(__dirname, "..", "tools", "modules", "hub-mode.ts"), "utf8")).toContain('/mcp/weekly-report.xlsx');
  const view = fs.readFileSync(path.join(__dirname, "..", "tools", "public", "app", "reportview.js"), "utf8");
  expect(view).toContain('<option value="day">Daily</option><option value="week">Weekly</option>');
  expect(view).toContain('getJson("/mcp/weekly-report")');
  const r = buildWeeklyReport(input({ journal: [{ day: "2026-12-18", entries: [{ dataset: "MCP Only", ids: ids(["sample-store.example"]) }] }] }));
  expect(weeklyReportText(r).text).not.toContain("sample-store.example");
});
