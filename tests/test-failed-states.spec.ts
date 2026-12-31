/**
 * tests/test-failed-states.spec.ts
 *
 * "Can we add the Test failed for Merchant Testing and Processing as well? … Test not run is
 * not a Test failed." (2026-10-30, ops.)
 *
 * Pinned: `testOutcome` counts a failure only for a test that RAN — a JS-disabled "fail" is a
 * test that never ran, a missing verdict is Not Run, and a missing verdict from an UNREAD
 * Discussion is UNKNOWN, never Not Run and never Failed.
 *
 * Pure logic. Run with: npm run test:unit
 */

// Pins: OPERATING-RULES.md §2 ('Merchant Testing and Processing have their own Test Failed';
// 'A test that never RAN is not a failure'; 'Not Run is never Test Failed').
// Module: mcp-validation.ts (testOutcome over StateReadinessRow).
import { test, expect } from "@playwright/test";
import { testOutcome, type StateReadinessRow } from "../tools/modules/mcp-validation";

// Default row: a Merchant Testing merchant with no test verdict (Not Run), enrichment Missing.
const row = (over: Partial<StateReadinessRow>): StateReadinessRow => ({
  adID: "a", platform: "Shopify", state: "Merchant Testing", testResult: "Not Run",
  testFinishedAt: "", testDuration: "", testSession: "", enrichmentVerdict: "Missing",
  bucket: "Test Not Run — Missing Enrichment", testTimeline: "", testNote: "", jsDisabled: "",
  ...over,
});

// Scenario: one row per outcome — ran+failed, JS-disabled 'fail' (never ran), pass, two Not Run,
// and an unread Discussion (testNote carries the read error) => UNKNOWN.
// Guards: JS-disabled or Not Run inflating the failed count, and UNKNOWN reading as Not Run.
test("testOutcome — ran-and-failed · never ran · not run · UNKNOWN are four different answers", () => {
  const o = testOutcome([
    row({ adID: "fail", testResult: "Fail", bucket: "Test Failed" }),
    row({ adID: "jsoff", testResult: "Fail", bucket: "Test Failed", jsDisabled: "portal IsJSEnabled = false" }),
    row({ adID: "pass", testResult: "Pass", bucket: "Test Passed" }),
    row({ adID: "notrun" }),
    row({ adID: "notrun2", bucket: "Test Not Run — Enrichment Completed", enrichmentVerdict: "Completed" }),
    row({ adID: "unread", testNote: "discussion HTTP 429" }),
  ]);
  expect(o).toEqual({ total: 6, passed: 1, failed: 1, failedJsDisabled: 1, notRun: 2, unknown: 1 });
});

// Scenario: a Processing population with no tests. Guards: notRun being reported as failed.
test("testOutcome — a population with no test run reports 0 failed, not its not-run count", () => {
  const o = testOutcome([row({ state: "Processing" }), row({ state: "Processing" })]);
  expect(o.failed).toBe(0);
  expect(o.notRun).toBe(2);
});
