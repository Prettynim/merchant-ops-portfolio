/**
 * tests/green-test-not-run.spec.ts
 *
 * "Find all readiness green but test not run, so I can sort the queue the tests."
 * (2026-10-20, ops.) `greenTestNotRun()` is the queue; the `Green - Test Not Run` sheet
 * writes it in order. Pinned: only green + no verdict; tiers Queue now → Confirm first
 * (UNKNOWN verdict / enrichment disagreement) → Not testable (IsJSEnabled false); a blank
 * IsJSEnabled is UNKNOWN and NOT cut; band first inside a tier, oldest enrichment first.
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 *
 * Rule: OPERATING-RULES.md §8 "Green - Test Not Run" (greenTestNotRun in mcp-validation.ts,
 * green = computeGreenReady). Also §0: a blank IsJSEnabled is UNKNOWN, not false, and an unread
 * test verdict is UNKNOWN (tier 2), never "not run".
 */

import { test, expect } from "@playwright/test";
import * as XLSX from "xlsx";
import { buildOutputExcel, categorize, greenTestNotRun, type ParsedResult } from "../tools/modules/mcp-validation";
import { type PiRow, type StepIssue } from "../tools/modules/product-index";

type Row = Record<string, string>;
// Default row: Shipped MCP merchant with every readiness flag green.
const row = (over: Partial<Row> & { AdID: string }): Row => ({
  Status: "Shipped", Experience: "MCP", Platform: "Shopify",
  CosmosMetadata: '{"isEligible":"Eligible","clarityProjectId":"p1"}',
  SafetyCheckStatus: "Safe", EnrichmentStage2Status: "Completed",
  IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True",
  ...over,
});
const parse = (rows: Row[]): ParsedResult =>
  categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });

// Default PiRow: index pass, enrichment Completed since 2026-10-10, test Not Run.
const pi = (adID: string, over: Partial<PiRow> = {}): PiRow => ({
  adID, verdict: "pass", statusLabel: "Completed", errorDetails: "",
  failedSteps: [] as StepIssue[], skippedSteps: [], missingRequired: [], allSteps: [],
  readinessEnrichmentStatus: "Completed", enrichmentStage2Status: "Completed",
  readinessEnrichmentAt: "2026-10-10T00:00:00Z",
  discussionRead: true, testStatus: "not_run",
  ...over,
} as PiRow);

test.describe("greenTestNotRun — the test queue", () => {
  // Fixture: three Queue-now merchants (two P1 with different enrichment dates, one P3 Processing),
  // one passed and one failed (have a verdict — excluded), one with an unreadable test verdict
  // (tier 2), one JS-off (tier 3) and one not green (BrandVoice blank — excluded).
  const rows = [
    row({ AdID: "sample-store.example", Status: "Processing" }),
    row({ AdID: "sample-store.example" }),
    row({ AdID: "sample-store.example" }),
    row({ AdID: "sample-store.example" }),
    row({ AdID: "sample-store.example" }),
    row({ AdID: "sample-store.example" }),
    row({ AdID: "sample-store.example", IsJSEnabled: "false" }),
    row({ AdID: "sample-store.example", IsBrandVoiceEnabled: "" }),
  ];
  const piRows = [
    pi("sample-store.example"),
    pi("sample-store.example", { readinessEnrichmentAt: "2026-10-01T00:00:00Z" }),
    pi("sample-store.example", { readinessEnrichmentAt: "2026-10-15T00:00:00Z" }),
    pi("sample-store.example", { testStatus: "pass" }),
    pi("sample-store.example", { testStatus: "fail" }),
    pi("sample-store.example", { testUnavailable: "discussion HTTP 500" }),
    pi("sample-store.example"),
    pi("sample-store.example"),
  ];

  test("only green merchants with no verdict, in queue order", () => {
    const q = greenTestNotRun(parse(rows), piRows);
    expect(q.map(r => r.adID)).toEqual([
      "sample-store.example",   // tier 1 · P1 · oldest enrichment
      "sample-store.example",   // tier 1 · P1
      "sample-store.example",    // tier 1 · P3
      "sample-store.example",     // tier 2 — verdict UNKNOWN
      "sample-store.example",       // tier 3 — IsJSEnabled false
    ]);
    expect(q.find(r => r.adID === "sample-store.example")!.testStatus).toMatch(/^UNKNOWN/);
    expect(q[0].jsEnabled).toMatch(/UNKNOWN/);   // blank flag is not cut
  });

  // No index run (null) ⇒ empty queue, not "everyone is green".
  test("no index run ⇒ nothing claimed", () => {
    expect(greenTestNotRun(parse(rows), null)).toEqual([]);
  });

  // Sheet order = function order (column 1 is adID).
  test("the sheet carries the queue in the same order", async () => {
    const buf = await buildOutputExcel(parse(rows), piRows, null);
    const wb  = XLSX.read(buf, { type: "buffer" });
    const aoa = XLSX.utils.sheet_to_json<(string | number)[]>(wb.Sheets["Green - Test Not Run"], { header: 1 });
    expect(aoa.slice(1).map(r => r[1])).toEqual(greenTestNotRun(parse(rows), piRows).map(r => r.adID));
  });
});
