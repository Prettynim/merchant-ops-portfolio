/**
 * tests/onboarding-complete.spec.ts
 *
 * Onboarding failures are tracked ONLY when the portal says onboarding did NOT complete
 * (2026-09-11, per ops).
 *
 * The portal's verdict is `onboardingOverallStatus` — on every one of 1,219 merchants read on
 * 2026-09-11 it was exactly `{ isCompletedSuccessfully, failedSteps: [], missingSteps: [] }`.
 * The tab's "All onboarding steps completed successfully" / "Completed Successfully: Yes" is
 * that boolean. When it is `true`, the failed steps still on the payload are leftovers of a
 * superseded attempt: 134 of 267 "Onboarding Failures" and 51 of 1,016 "Merchant Testing -
 * Onb Errors" rows were exactly that.
 *
 *   true    → off Onboarding Failures · Failure Rollup (own column) · Merchant Testing - Onb
 *             Errors · onboardingErrorsByGroup; named on "Onboarding Ignored (Complete)"
 *   false   → tracked
 *   UNKNOWN → tracked — a completion the portal never claimed is never assumed (Rule 0)
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 */
// Pins: OPERATING-RULES.md §4 ('Onboarding failures are tracked only when the portal says NOT
// completed') and §0 (UNKNOWN completion stays tracked). Modules: product-index.ts
// (readOnboardingRollupStatus) and mcp-validation.ts (Onboarding Failures, Failure Rollup,
// onboardingErrorsByGroup, 'Onboarding Ignored (Complete)', Summary reconciliation).
import { test, expect } from "@playwright/test";
import * as XLSX from "xlsx";
import { buildOutputExcel, categorize, onboardingErrorsByGroup, type ParsedResult } from "../tools/modules/mcp-validation";
import { partSheet, mergedSheetOf, readSheetPart } from "../tools/modules/mcp-validation";
import { readOnboardingRollupStatus, type PiRow, type StepIssue } from "../tools/modules/product-index";

// A non-ingestion step with a wording no merchant-side rule matches — so nothing here is
// carved out as merchant-blocked, and only the completion verdict decides.
const step = (): StepIssue => ({ stepName: "Shop Policies Configuration", status: "Failed",
                                 errorMessage: "Policy sync aborted: unexpected state 'PARTIAL' after 3 attempts" } as StepIssue);
// Fixture: an in-scope MCP Shopify row with every readiness signal green, so only the
// onboarding-completion verdict on its PiRow can change where it lands.
const row = (AdID: string, Status: string) => ({
  AdID, Status, Experience: "MCP", Platform: "Shopify", CosmosMetadata: '{"isEligible":"Eligible"}', SafetyCheckStatus: "Safe",
  EnrichmentStage2Status: "Completed", IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True",
});
// PiRow carrying the one failed step; `onboardingFully` is the portal's isCompletedSuccessfully:
// true / false / undefined (= rollup unread, UNKNOWN).
const pi = (adID: string, onboardingFully: boolean | undefined): PiRow => ({
  adID, verdict: "pass", statusLabel: "OK", errorDetails: "",
  failedSteps: [step()], skippedSteps: [], missingRequired: [], allSteps: [step()],
  onboardingFully, onboardingStatusDetail: "",
  readinessEnrichmentStatus: "Completed", discussionRead: true,
} as PiRow);
const parse = (rows: Record<string, string>[]): ParsedResult =>
  categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });

// Two states × the three verdicts.
const ROWS = [
  row("sf-complete", "Shipped"), row("sf-notcomplete", "Shipped"), row("sf-unknown", "Shipped"),
  row("mt-complete", "Merchant Testing"), row("mt-notcomplete", "Merchant Testing"), row("mt-unknown", "Merchant Testing"),
];
const PI = [
  pi("sf-complete", true), pi("sf-notcomplete", false), pi("sf-unknown", undefined),
  pi("mt-complete", true), pi("mt-notcomplete", false), pi("mt-unknown", undefined),
];
const build = async (pis = PI) => XLSX.read(await buildOutputExcel(parse(ROWS), pis, null), { type: "buffer" });
const sheet = (wb: XLSX.WorkBook, n: string) => XLSX.utils.sheet_to_json<Record<string, string | number>>(partSheet(wb, n));
const ids = (wb: XLSX.WorkBook, n: string) => sheet(wb, n).map(r => String(r.adID)).sort();

// Scenario: reading the portal's real rollup shape into true / false / UNKNOWN.
// Guards: a missing flag being collapsed into 'complete' or 'not complete'.
test.describe("the verdict — the portal's real rollup shape", () => {
  test("isCompletedSuccessfully: true is complete, even with no wording at all", () => {
    expect(readOnboardingRollupStatus({ isCompletedSuccessfully: true, failedSteps: [], missingSteps: [] }).fully).toBe(true);
  });
  test("isCompletedSuccessfully: false is NOT complete", () => {
    expect(readOnboardingRollupStatus({ isCompletedSuccessfully: false, failedSteps: ["x"], missingSteps: [] }).fully).toBe(false);
  });
  test("no rollup, or a rollup with no flag, is UNKNOWN — never 'complete', never 'not complete'", () => {
    expect(readOnboardingRollupStatus(null).fully).toBeUndefined();
    expect(readOnboardingRollupStatus({ failedSteps: [], missingSteps: [] }).fully).toBeUndefined();
  });
});

// Scenario: 2 states x 3 verdicts on the same leftover step error. Guards: completed merchants
// staying on the failure worklists (the 134-of-267 stale rows found 2026-09-11).
test.describe("Onboarding Failures — tracked only when NOT completed successfully", () => {
  // Only the two 'complete' merchants leave Onboarding Failures; UNKNOWN stays.
  test("completed merchants are off the sheet; not-complete AND unknown stay", async () => {
    expect(ids(await build(), "Onboarding Failures")).toEqual(["mt-notcomplete", "mt-unknown", "sf-notcomplete", "sf-unknown"]);
  });

  // The old Merchant Testing - Onb Errors sheet is gone (retired 2026-12-02), not half-present.
  test("Merchant Testing - Onb Errors is retired — Step Matrix is the Merchant Testing worklist (2026-12-02)", async () => {
    const wb = await build();
    expect(wb.SheetNames).not.toContain("Merchant Testing - Onb Errors");
    expect(readSheetPart(wb, "Merchant Testing - Onb Errors")).toEqual([]);
  });

  // Failure Rollup: 4 verified, 2 ignored-as-complete, 6 reported by portal (adds up); samples
  // never cite an ignored merchant.
  test("Failure Rollup: completed merchants leave the blast radius but keep their own column, and the portal total adds up", async () => {
    const r = sheet(await build(), "Failure Rollup").find(x => x["Step Name"] === "Shop Policies Configuration")!;
    expect(r["Merchants Failing (verified)"]).toBe(4);
    expect(r["Ignored — portal: completed successfully"]).toBe(2);
    expect(r["Reported by portal"]).toBe(6);
    const sample = String(r["Sample adIDs (up to 10)"]).split("\n");
    expect(sample).not.toContain("sf-complete");
    expect(sample).not.toContain("mt-complete");
  });

  // Per-group counts: complete is its own bucket and total = merchants + clean + notIndexed + ignored.
  test("onboardingErrorsByGroup: completed is its own bucket inside the total — never an error, never clean", () => {
    const g = onboardingErrorsByGroup(parse(ROWS), PI);
    for (const k of ["shipped_flighting", "merchant_testing"] as const) {
      expect(g[k].total).toBe(3);
      expect(g[k].merchants).toBe(2);          // not-complete + unknown
      expect(g[k].completeIgnored).toBe(1);
      expect(g[k].clean).toBe(0);
      expect(g[k].merchants + g[k].clean + g[k].notIndexed + g[k].completeIgnored).toBe(g[k].total);
    }
  });
});

// Scenario: 'removed, never dropped' — every excluded merchant is named somewhere with why.
// Guards: a silent carve-out that makes counts unreconcilable.
test.describe("removed, never dropped", () => {
  // Each ignored merchant is listed with the portal verdict and the step error that was ignored.
  test("every ignored merchant is named on 'Onboarding Ignored (Complete)' with what was ignored", async () => {
    const rows = sheet(await build(), "Onboarding Ignored (Complete)");
    expect(rows.map(r => r.adID).sort()).toEqual(["mt-complete", "sf-complete"]);
    for (const r of rows) {
      expect(r["Portal Verdict"]).toMatch(/Completed Successfully: Yes/);
      expect(r["Failed Steps Ignored"]).toBe(1);
      expect(String(r["Ignored Onboarding Errors (named)"])).toContain("Shop Policies Configuration");
    }
    for (const r of rows) {
      expect(String(r["Removed From"])).toContain("Onboarding Failures");
      expect(String(r["Removed From"])).not.toContain("Merchant Testing - Onb Errors");
    }
  });

  // Flip every 'true' to false: the sheet still exists (header survives merge) with zero rows.
  test("the sheet is written even when nothing was ignored", async () => {
    const wb = await build(PI.map(p => ({ ...p, onboardingFully: p.onboardingFully === true ? false : p.onboardingFully })));
    expect(wb.SheetNames).toContain(mergedSheetOf("Onboarding Ignored (Complete)"));
    expect(readSheetPart(wb, "Onboarding Ignored (Complete)")[0]?.length, "its header survives the merge").toBeGreaterThan(0);
    expect(sheet(wb, "Onboarding Ignored (Complete)")).toEqual([]);
  });

  // UNKNOWN completion is never presented as 'ignored because complete'.
  test("an UNKNOWN verdict is never listed as ignored", async () => {
    const names = ids(await build(), "Onboarding Ignored (Complete)");
    expect(names).not.toContain("sf-unknown");
    expect(names).not.toContain("mt-unknown");
  });

  // Summary prints how many left Onboarding Failures and where they are named.
  test("the Summary reconciles it: how many left each sheet, and where they are named", async () => {
    const aoa = XLSX.utils.sheet_to_json<(string | number)[]>(partSheet(await build(), "Summary"), { header: 1, blankrows: false });
    const text = aoa.map(r => r.join(" | ")).join("\n");
    expect(text).toContain("ignored as completed: 2 on 'Onboarding Failures' — every one named on 'Onboarding Ignored (Complete)'");
    expect(text).toMatch(/IGNORED — portal: all onboarding steps completed successfully \(leftover step errors\) \| 1/);
  });
});
