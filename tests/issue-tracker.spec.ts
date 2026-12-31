/**
 * Run-over-run issues (2026-11-11, ops): "after I retrigger, I want to see it gone on the next
 * run — missing/failed steps, Product Index / ingestion blocks, webhooks. A merchant no longer
 * in the export means I retriggered it or it resolved." LEFT / UNKNOWN are never resolved (§0).
 *
 * Rule: OPERATING-RULES.md §4 "A retrigger is judged by the NEXT RUN". Module:
 * tools/modules/issue-tracker.ts — issueKeysOf ("Category|detail" keys per merchant),
 * buildIssueSnap / diffIssueSnaps (RESOLVED · STILL THERE · LEFT THE PULL · UNKNOWN · NEW),
 * writeIssueSnap / previousIssueSnap (per-dataset store), judgeByRuns; plus
 * retrigger-outcomes.ts (the Report card). LedgerEntry = one hub retrigger write.
 */
import { test, expect } from "@playwright/test";
import fs from "fs";
import os from "os";
import path from "path";
import {
  issueKeysOf, buildIssueSnap, diffIssueSnaps, judgeByRuns, writeIssueSnap, previousIssueSnap, triggersBetween, type IssueSnap,
} from "../tools/modules/issue-tracker";
import { retriggerOutcomes } from "../tools/modules/retrigger-outcomes";
import type { PiRow } from "../tools/modules/product-index";
import type { LedgerEntry } from "../tools/modules/retrigger-guard";

// Minimal PiRow: index pass, nothing missing.
const pi = (adID: string, o: Partial<PiRow> = {}): PiRow =>
  ({ adID, verdict: "pass", statusLabel: "", errorDetails: "", missingRequired: [], ...o });
// One ledger write (`action` like "webhooks" or "onboarding:ProductIngestion") at time ts.
const led = (adID: string, action: string, ts: string): LedgerEntry => ({ adID, action, ts, runId: "r", tool: "t", guarded: false });

// Keys per category; Fully Onboarded silences step issues (§4); a fleet-wide missing step is not
// an issue (§4b). Enrichment Completion is by design, so only WebhookRegistration is kept.
test("issueKeysOf: index, webhook, missing, enrichment Failed; Fully Onboarded silences step errors", () => {
  const k = issueKeysOf(pi("a", { verdict: "not_reached", webhookVerdict: "missing", missingRequired: ["WebhookRegistration", "EnrichmentCompletion"],
    readinessEnrichmentStatus: "Failed" }), new Set());
  expect(k).toEqual(["Enrichment|Failed", "Missing Step|WebhookRegistration", "Product Index|not reached — ingestion blocked", "Webhook|missing"]);
  expect(issueKeysOf(pi("b", { onboardingFully: true, missingRequired: ["EntryPoint"] }), new Set())).toEqual([]);
  expect(issueKeysOf(pi("c", { missingRequired: ["MetadataUpdate"] }), new Set(["MetadataUpdate"]))).toEqual([]);
});

// Five merchants across two runs: a fixed after a webhook retrigger (RESOLVED), b retriggered but
// still missing, c gone from the pull (LEFT, never resolved), d unreadable now (fetch_error ⇒
// UNKNOWN), e changed state and gained a webhook issue (NEW).
test("diff: resolved · still there · left the pull · UNKNOWN · new — and who was retriggered", () => {
  const prev = buildIssueSnap("ds", "", { a: "Processing", b: "Processing", c: "Processing", d: "Processing", e: "Processing" },
    ["a", "b", "c", "d", "e"], [
      pi("a", { webhookVerdict: "missing" }), pi("b", { missingRequired: ["ProductIngestion"] }),
      pi("c", { verdict: "failed" }), pi("d", { verdict: "failed" }), pi("e", { webhookVerdict: "registered" }),
    ], "2026-11-10T10:00:00.000Z");
  const cur = buildIssueSnap("ds", "", { a: "Processing", b: "Processing", d: "Processing", e: "Merchant Testing" },
    ["a", "b", "d", "e"], [
      pi("a", { webhookVerdict: "registered" }), pi("b", { missingRequired: ["ProductIngestion"] }), pi("d", { verdict: "fetch_error" }), pi("e", { webhookVerdict: "missing" }),
    ], "2026-11-11T10:00:00.000Z");
  const d = diffIssueSnaps(prev, cur, [led("a", "webhooks", "2026-11-10T12:00:00.000Z"), led("b", "onboarding:ProductIngestion", "2026-11-10T13:00:00.000Z")]);
  const o = Object.fromEntries(d.rows.map(r => [r.adID, r]));
  expect(o.a).toMatchObject({ outcome: "RESOLVED", cat: "Webhook", retriggered: "YES — this step" });
  expect(o.b).toMatchObject({ outcome: "STILL THERE", retriggered: "YES — this step" });
  expect(o.c).toMatchObject({ outcome: "LEFT THE PULL", stateNow: "(not in pull)" });
  expect(o.d).toMatchObject({ outcome: "UNKNOWN" });
  expect(o.e).toMatchObject({ outcome: "NEW", cat: "Webhook" });
  expect(d.resolvedAfterRetrigger).toBe(1);
  expect(d.stillAfterRetrigger).toBe(1);
});

// Baseline lookup only considers snapshots of the same dataset name, older than `now`; temp dir root.
test("store: the previous run is the newest one of the SAME dataset before now", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "iss-"));
  const s = (ds: string, ts: string): IssueSnap => ({ ts, dataset: ds, population: "", pulled: {}, read: [], unread: [], issues: {} });
  writeIssueSnap(s("All Processing", "2026-11-09T10:00:00.000Z"), root);
  writeIssueSnap(s("All Processing", "2026-11-10T10:00:00.000Z"), root);
  writeIssueSnap(s("MCP Only", "2026-11-10T11:00:00.000Z"), root);
  expect(previousIssueSnap("All Processing", "2026-11-11T00:00:00.000Z", root)?.ts).toBe("2026-11-10T10:00:00.000Z");
  expect(previousIssueSnap("Nope", "2026-11-11T00:00:00.000Z", root)).toBeUndefined();
});

// judgeByRuns: the first run after the retrigger that READ the merchant decides; absent from the
// pull = left; no run since = no_run_since. retriggerOutcomes rolls those into the Report totals.
test("Report: a retrigger is judged by the first run that READ the merchant after it", () => {
  const snap = (ts: string, issues: Record<string, string[]>, pulled = { "sample-store.example": "Shipped" }): IssueSnap =>
    ({ ts, dataset: "ds", population: "", pulled, read: Object.keys(pulled), unread: [], issues });
  const before = snap("2026-11-09T00:00:00.000Z", { "sample-store.example": ["Missing Step|ProductIngestion"] });
  const fixed  = snap("2026-11-10T00:00:00.000Z", {});
  const t = "2026-11-09T12:00:00.000Z";
  expect(judgeByRuns("sample-store.example", "onboarding:ProductIngestion", t, [before, fixed]).verdict).toBe("resolved");
  const still = snap("2026-11-10T00:00:00.000Z", { "sample-store.example": ["Missing Step|ProductIngestion"] });
  expect(judgeByRuns("sample-store.example", "onboarding:ProductIngestion", t, [before, still]).verdict).toBe("still_there");
  const gone = snap("2026-11-10T00:00:00.000Z", {}, {} as Record<string, string>);
  expect(judgeByRuns("sample-store.example", "onboarding:ProductIngestion", t, [before, gone]).verdict).toBe("left");
  expect(judgeByRuns("sample-store.example", "onboarding:ProductIngestion", t, [before]).verdict).toBe("no_run_since");

  const r = retriggerOutcomes([led("sample-store.example", "onboarding:ProductIngestion", t)], {}, 14, "2026-11-11", [before, still]);
  expect(r.total).toMatchObject({ merchants: 1, stillMissing: 1, resolved: 0 });
  const r2 = retriggerOutcomes([led("sample-store.example", "onboarding:ProductIngestion", t)], {}, 14, "2026-11-11", [before, gone]);
  expect(r2.total).toMatchObject({ left: 1, resolved: 0 });
});

test("triggersBetween: a validation-test trigger re-runs the Test issue only, and is no step retrigger", () => {
  const pr = { manualTriggers: [
    { at: "2026-12-10T10:00:01Z", user: "ops", step: "", text: "Validation tests triggered manually" },
    { at: "2026-12-10T11:00:00Z", user: "ops", step: "ProductIngestion", text: "ProductIngestion triggered manually" },
  ] } as unknown as PiRow;
  const from = "2026-12-09T00:00:00.000Z", to = "2026-12-11T00:00:00.000Z";
  const test_ = triggersBetween("sample-store.example", "Test", "failed", from, to, [], pr);
  expect(test_.matched.map(m => m.what)).toEqual(["validation tests (re-run)"]);
  expect(test_.other.map(m => m.what)).toEqual(["ProductIngestion"]);
  const webhook = triggersBetween("sample-store.example", "Webhook", "", from, to, [], pr);
  expect(webhook.matched).toEqual([]);
  expect(webhook.other.map(m => m.what)).toEqual(["ProductIngestion"]);
});

// 2026-12-16, ops: "NEXT missed a Client Config issue". The export's BrandVoice / ClientConfig buckets become
// `Readiness` issue keys, so the Fix Queue, coverage ⑦ and Today see what the export lists. Unread readiness is
// UNKNOWN for that category; an older snapshot that did not track it is no baseline (never NEW).
test.describe("Readiness issues (Client Config / Brand Voice) come from the export's buckets", () => {
  test("keys, unread readiness, and no false NEW against an older snapshot", async () => {
    const { buildIssueSnap, diffIssueSnaps, READINESS_CC, READINESS_BV } = await import("../tools/modules/issue-tracker");
    const pr = (adID: string) => ({ adID, verdict: "ok", steps: [], missingRequired: [] } as any);
    const snap = buildIssueSnap("mcp", "MCP", { a: "Shipped", b: "Shipped", c: "Processing" }, ["a", "b", "c"], [pr("a"), pr("b"), pr("c")],
      "2026-12-16T10:00:00.000Z", new Set(), { clientConfig: new Set(["a", "c"]), brandVoice: new Set(["a"]), unread: new Set(["c"]) });
    expect(snap.issues.a).toEqual([`Readiness|${READINESS_BV}`, `Readiness|${READINESS_CC}`]);
    expect(snap.issues.b).toBeUndefined();
    expect(snap.issues.c).toBeUndefined();               // unread readiness: never an issue, never clean
    expect(snap.unreadCats?.c).toContain("Readiness");
    const older = { ...snap, ts: "2026-12-15T10:00:00.000Z", issues: {}, cats: snap.cats!.filter(c => c !== "Readiness"), unreadCats: {} };
    const d = diffIssueSnaps(older as any, snap, []);
    expect(d.rows.filter((r: any) => r.cat === "Readiness" && r.outcome === "NEW")).toEqual([]);
  });
});
