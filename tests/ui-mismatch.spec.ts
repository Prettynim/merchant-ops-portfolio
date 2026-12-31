/**
 * tests/ui-mismatch.spec.ts
 *
 * MerchantPortal UI Mismatch (2026-10-12): the portal contradicting itself for one merchant.
 * Anchor — sample-store.example: Onboarding tab "Enrichment Pipeline: Success" while the
 * Readiness tab and the Failed-Steps rollup say "Enrichment Stage 2 status: NotStarted".
 * The payload below is that merchant's live shape (enrichment keys only).
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 */

// Pins: OPERATING-RULES.md §4 ('The portal contradicting itself is its own sheet' —
// uiMismatches is the only definition; analyzeSteps keeps `success` and `tableStatus` apart;
// no count moves). Modules: product-index.ts (analyzeSteps, uiMismatches) and mcp-validation.ts
// (the 'MerchantPortal UI Mismatch' part + Summary line). Return contract: undefined = payload never
// analysed (UNKNOWN), [] = analysed and consistent.
import { test, expect } from "@playwright/test";
import * as XLSX from "xlsx";
import { buildOutputExcel, categorize, type ParsedResult } from "../tools/modules/mcp-validation";
import { partSheet, mergedSheetOf, readSheetPart } from "../tools/modules/mcp-validation";
import { analyzeSteps, uiMismatches, type PiRow } from "../tools/modules/product-index";

// Fixture: the anchor merchant's enrichment-only payload. The summary says Enrichment Pipeline
// success=true, the status container says InProgress / Started, and the rollup lists
// 'Enrichment Stage 2 status: NotStarted' as failed.
const BFAB = {
  onboardingSummary: { steps: {
    enrichment: { stepName: "Enrichment Pipeline", success: true, timestamp: "2026-10-10T11:42:58.955359Z",
                  elapsedTimeSeconds: 0.145, startTimestamp: "2026-10-10T11:42:58.8003817Z", endTimestamp: "2026-10-10T11:42:58.9458781Z" },
  } },
  onboardingStepsStatus: { steps: {
    enrichment:           { timestamp: "2026-10-12T17:46:18.6965471Z", stepName: "Enrichment Pipeline", status: "InProgress" },
    enrichmentCompletion: { timestamp: "2026-10-10T11:42:59.0161099Z", stepName: "Enrichment Complete Callback", status: "Started" },
  } },
  onboardingOverallStatus: { isCompletedSuccessfully: false, missingSteps: [], failedSteps: ["Enrichment Stage 2 status: NotStarted"] },
};

// Builds a PiRow from a raw payload via analyzeSteps; `readiness` undefined = Readiness tab not read.
const rowFrom = (payload: unknown, readiness: string | undefined, adID = "sample-store.example"): PiRow =>
  ({ adID, verdict: "pass", statusLabel: "OK", errorDetails: "", ...analyzeSteps(payload, readiness ?? ""),
     ...(readiness !== undefined ? { readinessEnrichmentStatus: readiness } : {}) } as PiRow);

// Scenario: the anchor contradiction is reported exactly once, naming both surfaces.
test("bfab43-96: Pipeline Success + Stage 2 NotStarted is flagged once, with both surfaces named", () => {
  const mm = uiMismatches(rowFrom(BFAB, "NotStarted"))!;
  expect(mm.map(m => m.check)).toEqual(["pipeline_success_e2_not_started"]);
  expect(mm[0].shows).toMatch(/Enrichment Pipeline: Success/);
  expect(mm[0].butShows).toMatch(/Stage 2: NotStarted/);
  expect(mm[0].detail).toMatch(/InProgress/);
});

// Scenario: the merged step keeps the summary's success=true beside the container status.
// Guards: the status container overwriting what the Onboarding tab renders.
test("the step table's Success survives the merge — the status container no longer hides it", () => {
  const pipe = rowFrom(BFAB, "NotStarted").allSteps!.find(s => s.stepName === "Enrichment Pipeline")!;
  expect(pipe).toMatchObject({ success: true, tableStatus: "InProgress", status: "InProgress" });
});

// Scenario: Readiness unread — the rollup alone still exposes the mismatch.
test("the rollup alone is enough when Readiness was not read", () => {
  expect(uiMismatches(rowFrom(BFAB, undefined))!.map(m => m.check)).toEqual(["pipeline_success_e2_not_started"]);
});

// Scenario: Stage 2 blank with Pipeline Success is its own check; Queued is in flight, not a mismatch.
test("Stage 2 null with Pipeline Success is its own check; Queued is in flight, not a mismatch", () => {
  const noRollup = { ...BFAB, onboardingOverallStatus: { isCompletedSuccessfully: false, missingSteps: [], failedSteps: [] } };
  expect(uiMismatches(rowFrom(noRollup, ""))!.map(m => m.check)).toContain("pipeline_success_e2_blank");
  expect(uiMismatches(rowFrom(noRollup, "Queued"))).toEqual([]);
});

// Scenario: Readiness Completed while the Complete Callback is only Started.
test("Readiness Completed while the callback never completed", () => {
  const ok = { ...BFAB, onboardingOverallStatus: { isCompletedSuccessfully: true, missingSteps: [], failedSteps: [] } };
  expect(uiMismatches(rowFrom(ok, "Completed"))!.map(m => m.check)).toEqual(["readiness_vs_onboarding_e2"]);
});

// Scenario: a single step reading Success in the summary but Failed in the status container.
test("one step, Success in the summary but Failed in the status container", () => {
  const p = {
    onboardingSummary: { steps: { productIngestion: { stepName: "Product Ingestion", success: true } } },
    onboardingStepsStatus: { steps: { productIngestion: { stepName: "Product Ingestion", status: "Failed" } } },
    onboardingOverallStatus: { isCompletedSuccessfully: false, missingSteps: [], failedSteps: [] },
  };
  expect(uiMismatches(rowFrom(p, undefined))!.map(m => m.check)).toContain("step_summary_vs_status");
});

// Scenario: 'Completed Successfully: Yes' while a missing step is still listed.
test("'Completed Successfully: Yes' with a non-empty missing list", () => {
  const p = { onboardingSummary: { steps: {} }, onboardingStepsStatus: { steps: {} },
              onboardingOverallStatus: { isCompletedSuccessfully: true, missingSteps: ["MetadataUpdate"], failedSteps: [] } };
  expect(uiMismatches(rowFrom(p, undefined))!.map(m => m.check)).toEqual(["fully_onboarded_with_failures"]);
});

// Scenario: no PiRow, or a PiRow never analysed => undefined. Guards §0: UNKNOWN as 'consistent'.
test("UNKNOWN ≠ consistent: a never-analysed payload answers undefined", () => {
  expect(uiMismatches(undefined)).toBeUndefined();
  expect(uiMismatches({ adID: "x" } as PiRow)).toBeUndefined();
});

// Scenario: the workbook sheet. Guards: the anchor missing from the sheet/Summary, and the part
// vanishing when no merchant has a mismatch (written even when empty, §8).
test.describe("the 'MerchantPortal UI Mismatch' sheet", () => {
  // Default row: in-scope Shipped MCP merchant with Stage 2 NotStarted in the export.
  const row = (AdID: string) => ({ AdID, Status: "Shipped", Experience: "MCP", CosmosMetadata: '{"isEligible":"Eligible"}',
    SafetyCheckStatus: "Safe", EnrichmentStage2Status: "NotStarted", IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True" });
  const parse = (ads: string[]): ParsedResult => categorize(ads.map(row), { sheetName: "Index", sheetNames: ["Index"], reupload: false });

  test("lists the anchor merchant and reports per check in the Summary", async () => {
    const wb = XLSX.read(await buildOutputExcel(parse(["sample-store.example"]), [rowFrom(BFAB, "NotStarted")], null), { type: "buffer" });
    const rows = XLSX.utils.sheet_to_json<Record<string, string>>(partSheet(wb, "MerchantPortal UI Mismatch"));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ adID: "sample-store.example", Status: "Shipped", Step: "Enrichment Pipeline" });
    expect(rows[0].Check).toMatch(/Stage 2 NotStarted/);
    const summary = (XLSX.utils.sheet_to_json(partSheet(wb, "Summary"), { header: 1, blankrows: false }) as unknown[][]).flat().join("\n");
    expect(summary).toContain("MERCHANTPORTAL UI MISMATCH");
  });

  test("written even when EMPTY", async () => {
    const wb = XLSX.read(await buildOutputExcel(parse(["sample-store.example"]), [rowFrom(BFAB, "Completed", "sample-store.example")].map(r => ({ ...r, allSteps: [], verify: undefined })), null), { type: "buffer" });
    expect(wb.SheetNames).toContain(mergedSheetOf("MerchantPortal UI Mismatch"));
    expect(readSheetPart(wb, "MerchantPortal UI Mismatch")[0]?.length, "its header survives the merge").toBeGreaterThan(0);
  });
});
