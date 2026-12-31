/**
 * Skip webhook check (2026-11-25, ops: "the run keeps sticking on webhook processing — make an
 * option to skip it"). The endpoint answered a 1-adID POST with a 504 after 60s, then 200 in
 * 390 ms on the next call. A skipped check is NOT CHECKED — UNKNOWN (§0): never Registered,
 * never Missing, and it never turns yesterday's webhook issue into RESOLVED or today's into NEW.
 */
// Pins: OPERATING-RULES.md §6 (the webhooks footgun row: 'Skip webhook check', PiRow.webhookSkipped,
// IssueSnap.unreadCats) and §4 ('A retrigger is judged by the NEXT RUN'). Modules:
// product-index.ts (webhookRead, webhookNotChecked) and issue-tracker.ts (buildIssueSnap,
// diffIssueSnaps, judgeByRuns).
import { test, expect } from "@playwright/test";
import { buildIssueSnap, diffIssueSnaps, judgeByRuns } from "../tools/modules/issue-tracker";
import { webhookRead, webhookNotChecked, type PiRow } from "../tools/modules/product-index";

// Fixtures: a minimal PiRow; `skipped` is the exact shape a run with skipWebhooks=1 writes.
const pi = (adID: string, o: Partial<PiRow> = {}): PiRow =>
  ({ adID, verdict: "pass", statusLabel: "", errorDetails: "", missingRequired: [], ...o });
const skipped = (adID: string) => pi(adID, { webhookVerdict: "unknown", webhookSkipped: true, webhookDetail: "NOT CHECKED" });

// Scenario: which webhook verdicts count as READ. Guards: a skipped or failed check counting as
// a reading, and a skip being confused with an ordinary UNKNOWN (it has its own flag).
test("webhookRead: registered / missing / N/A are read; unknown, skipped and absent are not", () => {
  expect(webhookRead(pi("a", { webhookVerdict: "registered" }))).toBe(true);
  expect(webhookRead(pi("a", { webhookVerdict: "missing" }))).toBe(true);
  expect(webhookRead(pi("a", { webhookVerdict: "na" }))).toBe(true);
  expect(webhookRead(pi("a", { webhookVerdict: "unknown" }))).toBe(false);
  expect(webhookRead(skipped("a"))).toBe(false);
  expect(webhookRead(pi("a"))).toBe(false);
  expect(webhookNotChecked(skipped("a"))).toBe(true);
  expect(webhookNotChecked(pi("a", { webhookVerdict: "unknown" }))).toBe(false);
});

// Scenario: yesterday both merchants had missing webhooks; today 'a' was skipped and 'b' timed out.
// Guards: unread webhooks reading RESOLVED, while a's other category (Product Index) still resolves.
test("a webhook issue yesterday + check skipped today = UNKNOWN, never RESOLVED; other categories still resolve", () => {
  const prev = buildIssueSnap("ds", "", { a: "Processing", b: "Processing" }, ["a", "b"], [
    pi("a", { webhookVerdict: "missing", verdict: "failed" }), pi("b", { webhookVerdict: "missing" }),
  ], "2026-11-24T10:00:00.000Z");
  const cur = buildIssueSnap("ds", "", { a: "Processing", b: "Processing" }, ["a", "b"], [
    { ...skipped("a") }, pi("b", { webhookVerdict: "unknown", webhookDetail: "HTTP 504 (gateway timeout)" }),
  ], "2026-11-25T10:00:00.000Z");
  expect(cur.unreadCats).toEqual({ a: ["Webhook"], b: ["Webhook"] });
  const rows = diffIssueSnaps(prev, cur, []).rows;
  const of = (ad: string, cat: string) => rows.find(r => r.adID === ad && r.cat === cat)?.outcome;
  expect(of("a", "Webhook")).toBe("UNKNOWN");
  expect(of("a", "Product Index")).toBe("RESOLVED");   // the payload WAS read — only webhooks were not
  expect(of("b", "Webhook")).toBe("UNKNOWN");          // a timeout is unread too
});

// Scenario: skipped yesterday, missing today. Guards: a category with no baseline reading NEW.
test("check skipped yesterday + webhook missing today = not NEW (no baseline for that category)", () => {
  const prev = buildIssueSnap("ds", "", { a: "Processing" }, ["a"], [skipped("a")], "2026-11-24T10:00:00.000Z");
  const cur  = buildIssueSnap("ds", "", { a: "Processing" }, ["a"], [pi("a", { webhookVerdict: "missing" })], "2026-11-25T10:00:00.000Z");
  expect(diffIssueSnaps(prev, cur, []).rows.filter(r => r.outcome === "NEW")).toEqual([]);
});

// Scenario: the Report's retrigger verdict. Guards: a run that skipped the check judging a webhooks
// retrigger; a later run that read it does. Other step retriggers are still judged by the skip run.
test("Report: a webhooks retrigger is not judged by a run that skipped the check — the next run that read it is", () => {
  const skipRun = buildIssueSnap("ds", "", { a: "Processing" }, ["a"], [skipped("a")], "2026-11-25T10:00:00.000Z");
  expect(judgeByRuns("a", "webhooks", "2026-11-24T12:00:00.000Z", [skipRun]).verdict).toBe("no_run_since");
  const readRun = buildIssueSnap("ds", "", { a: "Processing" }, ["a"], [pi("a", { webhookVerdict: "registered" })], "2026-11-26T10:00:00.000Z");
  expect(judgeByRuns("a", "webhooks", "2026-11-24T12:00:00.000Z", [skipRun, readRun])).toMatchObject({ verdict: "resolved", at: readRun.ts });
  // A retrigger of another step on the same merchant is still judged by the skip run.
  expect(judgeByRuns("a", "onboarding:ProductIngestion", "2026-11-24T12:00:00.000Z", [skipRun]).verdict).toBe("resolved");
});
