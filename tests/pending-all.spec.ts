/**
 * tests/pending-all.spec.ts
 *
 * "Run for Pending — what onboarding error we have, what step needs retriggering, and check
 * the Cosmos status … all pending, not just MCP" (2026-11-18, ops). Pinned here:
 *
 *   1. the dataset pulls "Pending Analysis" — `status=Pending` is not a portal status (it
 *      answers with the whole fleet) — BOTH experiences, retrigger-only, own baseline, daily;
 *   2. the Pending Worklist: one row per merchant, worst action first, Cosmos status beside
 *      the portal state, UNKNOWN (no PiRow / blank Cosmos) never read as clean or a match;
 *   3. the other retrigger-only workbooks do not grow the sheet.
 */

// Pins: OPERATING-RULES.md §7i (All Pending Analysis — pending_all, Pending Worklist).
// Module: mcp-validation.ts (LIVE_DATASETS.pending_all, categorize with workbook 'pending',
// msPrioritiesOf, stateVsCosmos, buildOutputExcel). Why: 'Pending' is not a portal status, and
// the worklist must never read an unread merchant or a blank Cosmos status as clean / matching.
import { test, expect } from "@playwright/test";
import * as XLSX from "xlsx";
import { buildOutputExcel, categorize, LIVE_DATASETS, msPrioritiesOf, stateVsCosmos } from "../tools/modules/mcp-validation";
import type { PiRow } from "../tools/modules/product-index";

// The dataset under test; categorize() is called with its own population/states/workbook.
const ds = LIVE_DATASETS.pending_all;
// Fixture: a Pending Analysis MCP Shopify row; `cosmos` becomes the CosmosMetadata blob.
const row = (adID: string, cosmos: object) => ({
  AdID: adID, Status: "Pending Analysis", Experience: "MCP", Platform: "Shopify",
  CosmosMetadata: JSON.stringify(cosmos), EnrichmentStage2Status: "Completed",
});
const parse = (rows: Record<string, string>[]) => categorize(rows, {
  sheetName: "Index", sheetNames: ["Index"], reupload: false, population: ds.population, datasetLabel: ds.label,
  retriggerStates: ds.statuses, workbook: ds.workbook,
});
// A read-and-clean PiRow (no failures, Discussion read); tests override only what they need.
const p = (o: Partial<PiRow> & { adID: string }): PiRow => ({ verdict: "pass", statusLabel: "", errorDetails: "", failedSteps: [],
  missingRequired: [], manualTriggers: [], discussionRead: true, readinessEnrichmentStatus: "Completed", ...o } as PiRow);

// Scenario: dataset wiring + scope. Guards: pulling status=Pending (whole fleet) or dropping BA.
// Fixture mixes MCP, BA and a Waitlisted row; only the two Pending Analysis rows are in scope (P5).
test("dataset: ALL Pending Analysis (MCP + non-MCP), retrigger-only, own baseline, pending workbook, P5", () => {
  expect(ds.statuses).toEqual(["Pending Analysis"]);
  expect(ds.experience).toBeUndefined();
  expect(ds.excludeMcp).toBeFalsy();
  expect(ds.baseFilter).toBeUndefined();
  expect(ds).toMatchObject({ retriggerOnly: true, workbook: "pending", baseline: "own", persist: false });
  expect(ds.daily).toBeFalsy();   // off the dropdown since 2026-12-28 — Non-MCP Pending Analysis + MCP Only
  expect(LIVE_DATASETS.pending_nonmcp).toMatchObject({ statuses: ["Pending Analysis"], excludeMcp: true, retriggerOnly: true, workbook: "pending", baseline: "own", daily: true });
  const r = parse([row("sample-store.example", {}), { ...row("sample-store.example", {}), Experience: "BA" },
                   { ...row("sample-store.example", {}), Status: "Waitlisted" }]);
  expect([...r.inScopeAdIds].sort()).toEqual(["sample-store.example", "sample-store.example"]);
  expect(msPrioritiesOf(r)).toEqual([5]);
});

// Scenario: MerchantPortal state vs Cosmos status. Guards: a blank Cosmos status read as a match,
// and a Cosmos 'Onboarded' not being flagged as a stale MerchantPortal state.
test("stateVsCosmos: same · different · Onboarded flagged stale · blank is UNKNOWN", () => {
  expect(stateVsCosmos("Pending Analysis", "PendingAnalysis")).toBe("SAME");
  expect(stateVsCosmos("Pending Analysis", "Waitlisted")).toBe("DIFFERENT — Cosmos says Waitlisted");
  expect(stateVsCosmos("Pending Analysis", "Onboarded")).toMatch(/^DIFFERENT — Cosmos says Onboarded.*stale/);
  expect(stateVsCosmos("Pending Analysis", "")).toBe("UNKNOWN — no Cosmos status");
});

// Scenario: four merchants, one per action — clean, failed step, Cosmos mismatch, no PiRow
// (unread). Guards: wrong ordering (worst first) and UNKNOWN rendered as NO ISSUE.
test("worklist: failed step → FIX STEP, Cosmos mismatch → CHECK STATE, unread → UNKNOWN, worst first", async () => {
  const r = parse([
    row("sample-store.example", { status: "Pending Analysis" }),
    row("sample-store.example", { status: "Pending Analysis" }),
    row("sample-store.example", { status: "Onboarded" }),
    row("sample-store.example", {}),
  ]);
  const buf = await buildOutputExcel(r, [
    p({ adID: "sample-store.example" }),
    p({ adID: "sample-store.example", onboardingFully: false,
        failedSteps: [{ stepName: "ProductIngestion", status: "Failed", errorMessage: "Storefront request failed: 503", verified: "confirmed" } as never] }),
    p({ adID: "sample-store.example" }),
  ]);
  const wb = XLSX.read(buf, { type: "buffer" });
  expect(wb.SheetNames).toContain("Pending Worklist");
  const wl = XLSX.utils.sheet_to_json<Record<string, string>>(wb.Sheets["Pending Worklist"], { defval: "" });
  const act = (x: Record<string, string>) => x["Next Action"].split(":")[0];
  expect(wl.map(x => [x.adID, act(x)])).toEqual([
    ["sample-store.example", "UNKNOWN"],
    ["sample-store.example", "FIX STEP"],
    ["sample-store.example", "CHECK STATE"],
    ["sample-store.example", "NO ISSUE"],
  ]);
  const by = Object.fromEntries(wl.map(x => [x.adID, x]));
  expect(by["sample-store.example"]["Step to Fix (earliest verified failure)"]).toContain("Storefront request failed: 503");
  expect(by["sample-store.example"]["Cosmos Status"]).toBe("(blank)");
  expect(by["sample-store.example"]["State vs Cosmos"]).toBe("UNKNOWN — no Cosmos status");
  expect(by["sample-store.example"]["Missing Steps"]).toMatch(/^UNKNOWN/);
  expect(by["sample-store.example"]["State vs Cosmos"]).toBe("SAME");
});

// Scenario: a Waitlisted retrigger-only workbook. Guards: the Pending sheet leaking into other workbooks.
test("only the pending workbook carries the sheet", async () => {
  const w = LIVE_DATASETS.waitlisted_retrigger;
  const rw = categorize([{ AdID: "sample-store.example", Status: "Waitlisted", Experience: "MCP", CosmosMetadata: "{}" }],
    { sheetName: "Index", sheetNames: ["Index"], reupload: false, population: w.population, datasetLabel: w.label, retriggerStates: w.statuses });
  const wbw = XLSX.read(await buildOutputExcel(rw, []), { type: "buffer" });
  expect(wbw.SheetNames).not.toContain("Pending Worklist");
});
