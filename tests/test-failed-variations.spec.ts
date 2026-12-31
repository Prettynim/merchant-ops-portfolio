/**
 * tests/test-failed-variations.spec.ts
 *
 * Unit tests for the MCP Test Failed split (2026-08-20):
 *   V1 — every readiness signal green AND the portal's Onboarding Status Details reports
 *        "Fully Onboarded" / "All onboarding steps completed successfully".
 *   V2 — incomplete readiness, onboarding not complete, or no onboarding verdict at all.
 *
 * Two rules are locked here:
 *   - A Fully Onboarded verdict makes the ONBOARDING-derived errors stale (failed steps,
 *     missing steps, the Product Index verdict) — but it does NOT excuse the Readiness-tab
 *     signals (Enrichment · BrandVoice · ClientConfig), which are published separately.
 *   - UNKNOWN is not "onboarded". A merchant whose payload carried no rollup verdict falls
 *     to V2; asserting a completion the portal never claimed is how a blocked merchant ends
 *     up on a retest list.
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 */

// Pins: OPERATING-RULES.md §4 ('Fully Onboarded makes leftover step errors stale' — it excuses
// only onboarding-derived signals; computeGreenReady(trustFullyOnboarded) only on the Test Failed
// surface) and §0 (no rollup verdict => V2, never V1). Modules: product-index.ts
// (readOnboardingRollupStatus, isFullyOnboarded, staleOnboardingErrors) and mcp-validation.ts
// (computeTestFailedVariations, the Test Failed sheet's Variation column).
import { test, expect } from "@playwright/test";
import * as XLSX from "xlsx";
import { buildOutputExcel, categorize, computeTestFailedVariations, type ParsedResult } from "../tools/modules/mcp-validation";
import { readOnboardingRollupStatus, isFullyOnboarded, staleOnboardingErrors, type PiRow } from "../tools/modules/product-index";

type Row = Record<string, string>;

// Default row: in-scope Shipped MCP merchant, all readiness signals green.
const row = (over: Partial<Row> & { AdID: string }): Row => ({
  Status:                 "Shipped",
  Experience:             "MCP",
  CosmosMetadata:         '{"isEligible":"Eligible"}',
  SafetyCheckStatus:      "Safe",
  EnrichmentStage2Status: "Completed",
  IsBrandVoiceEnabled:    "True",
  IsClientConfigEnabled:  "True",
  ...over,
});

/** A PiRow that is green everywhere and whose last test FAILED. */
const pi = (over: Partial<PiRow> & { adID: string }): PiRow => ({
  verdict: "pass", statusLabel: "Success", errorDetails: "",
  failedSteps: [], skippedSteps: [], missingRequired: [],
  readinessEnrichmentStatus: "Completed",
  testStatus: "fail",
  onboardingFully: true, onboardingStatusDetail: "status: Fully Onboarded",
  ...over,
} as PiRow);

// Fixture builder for a failed onboarding step.
const step = (name: string, status = "Failed", errorMessage = "boom") => ({ stepName: name, status, errorMessage });

const parse = (rows: Row[]): ParsedResult =>
  categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });

// ── Reading the portal's rollup ───────────────────────────────────────────────

// Scenario: reading the portal rollup in its several shapes (boolean, wording, any string key).
// Guards: a missing or ambiguous rollup being read as onboarded OR as denied.
test.describe("Onboarding Status Details", () => {
  test("isCompletedSuccessfully=true is Fully Onboarded", () => {
    expect(readOnboardingRollupStatus({ isCompletedSuccessfully: true }).fully).toBe(true);
  });

  test('the wording alone is enough — "All onboarding steps completed successfully"', () => {
    const r = readOnboardingRollupStatus({ statusDetails: "All onboarding steps completed successfully" });
    expect(r.fully).toBe(true);
    expect(r.detail).toContain("completed successfully");
  });

  test('"Fully Onboarded" in any string key counts', () => {
    expect(readOnboardingRollupStatus({ status: "Fully Onboarded" }).fully).toBe(true);
  });

  test("isCompletedSuccessfully=false is a denial, not unknown", () => {
    expect(readOnboardingRollupStatus({ isCompletedSuccessfully: false }).fully).toBe(false);
  });

  test("partial wording is a denial", () => {
    expect(readOnboardingRollupStatus({ status: "Partially Onboarded" }).fully).toBe(false);
  });

  test("a rollup that says neither is UNKNOWN, never false", () => {
    expect(readOnboardingRollupStatus({ someOtherField: "whatever" }).fully).toBeUndefined();
  });

  test("no rollup at all is UNKNOWN", () => {
    expect(readOnboardingRollupStatus(undefined).fully).toBeUndefined();
    expect(readOnboardingRollupStatus(null).fully).toBeUndefined();
  });

  // A PiRow with no onboardingFully field is not onboarded.
  test("unknown never reads as onboarded", () => {
    expect(isFullyOnboarded({ adID: "x", verdict: "pass", statusLabel: "", errorDetails: "" } as PiRow)).toBe(false);
  });

  // When Fully Onboarded, every ignored error (failed step, missing step, PI verdict) is named.
  test("the ignored errors are named, not just counted", () => {
    const r = pi({ adID: "x", verdict: "failed", statusLabel: "Failed", failedSteps: [step("ProductIngestion")], missingRequired: ["ProductIndexCreation"] });
    const stale = staleOnboardingErrors(r);
    expect(stale.join(" ")).toContain("ProductIngestion");
    expect(stale.join(" ")).toContain("ProductIndexCreation");
    expect(stale.join(" ")).toContain("Product Index");
  });

  // When the portal has not said Fully Onboarded, nothing is ignored.
  test("nothing is ignored when the portal has NOT said fully onboarded", () => {
    const r = pi({ adID: "x", onboardingFully: undefined, failedSteps: [step("ProductIngestion")] });
    expect(staleOnboardingErrors(r)).toEqual([]);
  });
});

// ── The split ─────────────────────────────────────────────────────────────────

// Scenario: the V1/V2 split of failed tests. Guards: stale onboarding errors pushing an
// onboarded merchant to V2, Fully Onboarded excusing Readiness-tab signals, and UNKNOWN in V1.
test.describe("Test Failed — V1 / V2", () => {
  // Green + Fully Onboarded => V1.
  test("green + Fully Onboarded is V1", () => {
    const out = computeTestFailedVariations(parse([row({ AdID: "a" })]), [pi({ adID: "a" })], null);
    expect(out.v1).toEqual(["a"]);
    expect(out.v2).toEqual([]);
  });

  // Stale errors ignored => still V1, reported as 'V1 only by ignoring' and not strictly green.
  test("stale onboarding errors do NOT push a Fully Onboarded merchant to V2", () => {
    const out = computeTestFailedVariations(
      parse([row({ AdID: "a" })]),
      [pi({ adID: "a", verdict: "failed", statusLabel: "Failed", failedSteps: [step("ProductIngestion")] })],
      null,
    );
    expect(out.v1).toEqual(["a"]);
    // …and the fact that it only qualifies because they were ignored is reported.
    expect(out.v1ByIgnoring).toEqual(["a"]);
    expect(out.strictGreen.has("a")).toBe(false);
  });

  // No errors to ignore => not listed under v1ByIgnoring.
  test("a merchant with no errors to ignore is not counted as 'only by ignoring'", () => {
    const out = computeTestFailedVariations(parse([row({ AdID: "a" })]), [pi({ adID: "a" })], null);
    expect(out.v1ByIgnoring).toEqual([]);
  });

  // Enrichment Failed is not excused by Fully Onboarded => V2.
  test("Fully Onboarded does NOT excuse enrichment — that is a different surface", () => {
    const out = computeTestFailedVariations(
      parse([row({ AdID: "a", EnrichmentStage2Status: "Failed" })]),
      [pi({ adID: "a", readinessEnrichmentStatus: "Failed" })],
      null,
    );
    expect(out.v1).toEqual([]);
    expect(out.v2).toEqual(["a"]);
  });

  // BrandVoice / ClientConfig off are not excused either => V2.
  test("Fully Onboarded does NOT excuse BrandVoice / ClientConfig", () => {
    const out = computeTestFailedVariations(
      parse([row({ AdID: "a", IsBrandVoiceEnabled: "" }), row({ AdID: "b", IsClientConfigEnabled: "" })]),
      [pi({ adID: "a" }), pi({ adID: "b" })],
      null,
    );
    expect(out.v1).toEqual([]);
    expect(out.v2.sort()).toEqual(["a", "b"]);
  });

  // Onboarding UNKNOWN => V2.
  test("onboarding UNKNOWN falls to V2 — never assumed onboarded", () => {
    const out = computeTestFailedVariations(
      parse([row({ AdID: "a" })]),
      [pi({ adID: "a", onboardingFully: undefined, onboardingStatusDetail: "" })],
      null,
    );
    expect(out.v1).toEqual([]);
    expect(out.v2).toEqual(["a"]);
  });

  // Onboarding explicitly false => V2.
  test("onboarding explicitly not complete is V2", () => {
    const out = computeTestFailedVariations(
      parse([row({ AdID: "a" })]),
      [pi({ adID: "a", onboardingFully: false })],
      null,
    );
    expect(out.v2).toEqual(["a"]);
  });

  // Pass and not_run are in neither variation.
  test("only FAILED tests are split — passes and not-run are not in either variation", () => {
    const out = computeTestFailedVariations(
      parse([row({ AdID: "a" }), row({ AdID: "b" }), row({ AdID: "c" })]),
      [pi({ adID: "a" }), pi({ adID: "b", testStatus: "pass" }), pi({ adID: "c", testStatus: "not_run" })],
      null,
    );
    expect(out.v1).toEqual(["a"]);
    expect(out.v2).toEqual([]);
  });

  test("an out-of-scope state is in NEITHER variation — it has no row in the export (2026-09-11)", () => {
    // Blocked on Merchant used to be re-attached here as V2; out of the main scope now means
    // no row on any sheet, even when a stale PiRow for it is handed in.
    // (Blocked on Merchant / Bug Fixing are main scope since 2026-12-09 — two states still out.)
    const r = parse([row({ AdID: "a" }), row({ AdID: "b", Status: "Waitlisted" }), row({ AdID: "c", Status: "Pending Analysis" })]);
    const out = computeTestFailedVariations(r, [pi({ adID: "a" })], [pi({ adID: "b" }), pi({ adID: "c" })]);
    expect(out.v1).toEqual(["a"]);
    expect(out.v2).toEqual([]);
  });

  // Four failures with different causes partition exactly into V1 + V2.
  test("V1 and V2 partition the failures — no row is lost or double-counted", () => {
    const rows = ["a", "b", "c", "d"].map(AdID => row({ AdID }));
    const out = computeTestFailedVariations(parse(rows), [
      pi({ adID: "a" }),                                            // V1
      pi({ adID: "b", onboardingFully: false }),                    // V2 — not onboarded
      pi({ adID: "c", readinessEnrichmentStatus: "Failed" }),       // V2 — enrichment
      pi({ adID: "d", verdict: "failed", failedSteps: [step("X")] }), // V1 — stale, ignored
    ], null);
    expect([...out.v1, ...out.v2].sort()).toEqual(["a", "b", "c", "d"]);
    expect(out.v1.length + out.v2.length).toBe(4);
  });

  // pi null (no index run) => no split at all.
  test("no index run means no split at all — nothing is guessed from the export alone", () => {
    const out = computeTestFailedVariations(parse([row({ AdID: "a" })]), null, null);
    expect(out.v1).toEqual([]);
    expect(out.v2).toEqual([]);
  });
});

// ── The workbook the split is delivered in ────────────────────────────────────

// Scenario: the workbook delivery. Fixture: green-onboarded (V1), stale-errors (V1 by ignoring a
// Shopify 502 — ours, so not carved out as merchant-side), not-onboarded (V2), enr-failed (V2).
test.describe("Test Failed sheets", () => {
  // Builds the workbook for the fixture.
  const build = async () => {
    const rows = [
      row({ AdID: "green-onboarded" }),
      row({ AdID: "stale-errors" }),
      row({ AdID: "not-onboarded" }),
      row({ AdID: "enr-failed", EnrichmentStage2Status: "Failed" }),
    ];
    const piRows = [
      pi({ adID: "green-onboarded" }),
      // The stale error must be one that is OURS — a merchant-side ingest blocker is
      // excluded from the Test Failed sheet entirely since 2026-08-31.
      pi({ adID: "stale-errors", verdict: "failed", statusLabel: "Failed", failedSteps: [step("ProductIngestion", "Failed", "Shopify API error: 502 Bad Gateway")] }),
      pi({ adID: "not-onboarded", onboardingFully: false, onboardingStatusDetail: "status: Partially Onboarded" }),
      pi({ adID: "enr-failed", readinessEnrichmentStatus: "Failed" }),
    ];
    const buf = await buildOutputExcel(parse(rows), piRows, null);
    return XLSX.read(buf, { type: "buffer" });
  };

  // The V1/V2 SHEETS were removed on 2026-08-24 — they partitioned "Test Failed" exactly,
  // which already carries a `Variation` column, so they were the same ~30-column rows
  // written three times. The partition invariant still has to hold; it is now asserted on
  // that column instead of on sheet membership.
  test("only the combined Test Failed sheet is written", async () => {
    const wb = await build();
    expect(wb.SheetNames).toContain("Test Failed");
    expect(wb.SheetNames).not.toContain("Test Failed V1 Green+Onbrd");
    expect(wb.SheetNames).not.toContain("Test Failed V2 Incomplete");
  });

  // Variation column partitions the sheet; V1 holds exactly the two onboarded merchants.
  test("Variation partitions the sheet — every failure is V1 or V2, never both or neither", async () => {
    const wb = await build();
    const rows = XLSX.utils.sheet_to_json<Record<string, string>>(wb.Sheets["Test Failed"]);
    const v1 = rows.filter(r => String(r.Variation).startsWith("1 —"));
    const v2 = rows.filter(r => String(r.Variation).startsWith("2 —"));
    expect(v1.length + v2.length).toBe(rows.length);
    expect(v1.map(r => r.adID).sort()).toEqual(["green-onboarded", "stale-errors"]);
  });

  // Header labels unique and no row wider than the header.
  test("every data row has as many cells as the header — no column drifted", async () => {
    const wb = await build();
    const aoa = XLSX.utils.sheet_to_json<string[]>(wb.Sheets["Test Failed"], { header: 1, blankrows: false });
    const width = aoa[0].length;
    for (const r of aoa.slice(1)) expect(r.length, `row ${r[0]} has ${r.length} cells, header has ${width}`).toBeLessThanOrEqual(width);
    expect(width).toBe(new Set(aoa[0]).size);   // header labels are unique → no duplicated column
  });

  // Portal verdict and ignored errors are printed; the strict and relaxed green columns sit side
  // by side so neither reading is substituted for the other.
  test("the sheet states the portal verdict and names what it ignored", async () => {
    const wb = await build();
    const rows = XLSX.utils.sheet_to_json<Record<string, string>>(wb.Sheets["Test Failed"]);
    const stale = rows.find(r => r.adID === "stale-errors")!;
    expect(stale["Onboarding Status (portal)"]).toBe("Fully Onboarded");
    expect(stale["Onboarding Errors Ignored"]).toContain("ProductIngestion");
    expect(stale["Blocker Note"]).toContain("IGNORED");
    expect(stale["Variation"]).toContain("1 —");
    // The strict reading stays on the row beside the relaxed one — neither is substituted.
    expect(stale["All Readiness Green"]).toBe("No");
    expect(stale["Green (errors ignored when Fully Onboarded)"]).toBe("Yes");

    const notOnb = rows.find(r => r.adID === "not-onboarded")!;
    expect(notOnb["Variation"]).toContain("2 —");
    expect(notOnb["Onboarding Status (portal)"]).toBe("Not fully onboarded");
    expect(notOnb["Onboarding Errors Ignored"] ?? "").toBe("");     // nothing was ignored for it
  });
});
