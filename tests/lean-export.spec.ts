/**
 * tests/lean-export.spec.ts — the LEAN download and the Who Fixes It tab (2026-12-24, ops: "If export has unnecessary detail
 * then we need redesign the export to less noise on export and tool as well"). Lean = Today's Export (?lean=1): the
 * onboarding-complete rows, below-Live discarded triggers and the portal's self-contradictions are COUNTED on the guide, not
 * listed, and the raw Index dump goes. The full file (Classic, Full export, every other test) is unchanged.
 */
import { test, expect } from "@playwright/test";
import * as XLSX from "xlsx";
import { buildOutputExcel, categorize, readSheetPart, type ParsedResult } from "../tools/modules/mcp-validation";
import type { PiRow, StepIssue } from "../tools/modules/product-index";

type Row = Record<string, string>;
const row = (over: Partial<Row> & { AdID: string }): Row => ({ Status: "Processing", Experience: "MCP", Platform: "Shopify",
  CosmosMetadata: '{"isEligible":"Eligible","clarityProjectId":"p1"}', SafetyCheckStatus: "Safe", EnrichmentStage2Status: "",
  IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True", ...over });
const parse = (rows: Row[]): ParsedResult => categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });
const pi = (adID: string, over: Partial<PiRow> = {}): PiRow => ({ adID, verdict: "pass", statusLabel: "Completed", errorDetails: "",
  failedSteps: [] as StepIssue[], skippedSteps: [], missingRequired: [], allSteps: [], discussionRead: true, testStatus: "not_run", ...over } as PiRow);
const CAP = "Index creation failed for advertiser x: no available index resources in any region.";
const ROWS = [row({ AdID: "sample-store.example" }), row({ AdID: "sample-store.example" })];
const PI = [
  pi("sample-store.example", { onboardingFully: false, onboardingStatusDetail: "status: Partially Onboarded",
    failedSteps: [{ stepName: "Product Index Creation", status: "Failed", errorMessage: CAP } as StepIssue] }),
  pi("sample-store.example", { onboardingFully: true, onboardingStatusDetail: "Fully Onboarded",
    failedSteps: [{ stepName: "Product Index Creation", status: "Failed", errorMessage: CAP } as StepIssue] }),
];

test("full vs lean: onboarding-complete rows counted not listed, Index gone, the guide says so; Who Fixes It in both", async () => {
  const full = XLSX.read(await buildOutputExcel(parse(ROWS), PI, null), { type: "buffer" });
  const lean = XLSX.read(await buildOutputExcel(parse(ROWS), PI, null, null, { lean: true }), { type: "buffer" });
  const kinds = (wb: XLSX.WorkBook) => XLSX.utils.sheet_to_json<Row>(wb.Sheets["Onboarding Failures"], { defval: "" }).map(r => r.Kind);
  expect(kinds(full)).toContain("Onboarding Ignored (Complete)");
  expect(kinds(lean)).not.toContain("Onboarding Ignored (Complete)");
  expect(readSheetPart(full, "Onboarding Ignored (Complete)").length - 1).toBe(1);   // header + one row
  expect(full.SheetNames).toContain("Index");
  expect(lean.SheetNames).not.toContain("Index");
  const vs = XLSX.utils.sheet_to_json<string[]>(lean.Sheets["Visual Summary"], { header: 1 }).map(r => r.join(" ")).join("\n");
  expect(vs).toMatch(/LEAN EXPORT/);
  expect(vs).toMatch(/Onboarding Ignored \(Complete\): 1 left out/);
  expect(vs).toMatch(/Index: 2 left out/);
  // Who Fixes It: the capacity error on the partial merchant is an engineer's; on the complete one it is not an error.
  for (const wb of [full, lean]) {
    const who = XLSX.utils.sheet_to_json<Row>(wb.Sheets["Who Fixes It"], { defval: "" });
    expect(who.map(r => r["Who Fixes It"].split(" — ")[0]).sort()).toEqual(["ENGINEERING", "NOT AN ERROR"]);
    expect(wb.SheetNames.indexOf("Who Fixes It")).toBe(wb.SheetNames.indexOf("Missing Steps (Action)") + 1);
  }
});
