/**
 * tests/test-failed-js-disabled.spec.ts
 *
 * "For the test failed, if JS disabled then not displayed in Test failed sheet."
 * (2026-09-22, ops.)
 *
 * A storefront with JavaScript disabled cannot run the harness at all, so the portal's
 * "fail" is not a regression — it is a test that never happened. Those merchants used to
 * sit at the top of a sheet people work from, carrying `Testable = No — JS disabled`; a
 * column nobody filters is not a carve-out.
 *
 * The two rules this pins:
 *   - a KNOWN JS-disabled failure is OFF the sheet (and off its V1/V2 partition),
 *   - an UNKNOWN one — nothing in the timeline says JS is disabled — STAYS. Unknown is
 *     never rendered as "not testable", and a merchant whose Discussion was never read
 *     must not be cut on a guess.
 *
 * Removed, never dropped: the Summary counts them, and they are still on "State Readiness".
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 */

// Pins: OPERATING-RULES.md §2 ('A test that never RAN is not a failure' — jsDisabledReason needs the
// failure timeline OR portal IsJSEnabled explicitly false; blank is UNKNOWN and stays; the
// 'Test Failed - JS Disabled' sheet; the MCP tab tile). Modules: product-index.ts (isNotTestable)
// and mcp-validation.ts (testFailedJsDisabled, computeTestFailedVariations, baReadySplit, the
// Test Failed / Readiness / Summary sheets). Note: 'State Readiness' in the header above was
// folded into 'Readiness' on 2026-12-02; the tests read Readiness.
import { test, expect } from "@playwright/test";
import * as XLSX from "xlsx";
import { buildOutputExcel, categorize, readSheetPart, testFailedJsDisabled, computeTestFailedVariations, type ParsedResult } from "../tools/modules/mcp-validation";
import { isNotTestable, type PiRow, type StepIssue } from "../tools/modules/product-index";

type Row = Record<string, string>;

// Default row: in-scope Shipped MCP Shopify, all readiness green, no IsJSEnabled column.
const row = (over: Partial<Row> & { AdID: string }): Row => ({
  Status: "Shipped", Experience: "MCP", Platform: "Shopify",
  CosmosMetadata: '{"isEligible":"Eligible","clarityProjectId":"p1"}',
  SafetyCheckStatus: "Safe", EnrichmentStage2Status: "Completed",
  IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True",
  ...over,
});

const parse = (rows: Row[]): ParsedResult =>
  categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });

/** A merchant whose last test FAILED, with the timeline the verdict is read from. */
const failed = (adID: string, timeline: string[], over: Partial<PiRow> = {}): PiRow => ({
  adID,
  verdict: "pass",
  statusLabel: "Completed",
  errorDetails: "",
  failedSteps: [] as StepIssue[],
  skippedSteps: [], missingRequired: [], allSteps: [],
  readinessEnrichmentStatus: "Completed",
  enrichmentStage2Status: "Completed",
  discussionRead: true,
  testStatus: "fail",
  testFinishedAt: "2026-09-20T10:00:00Z",
  testTimeline: timeline.map(text => ({ text, at: "2026-09-20T10:00:00Z" })),
  ...over,
} as PiRow);

// Fixture timelines: one that SAYS JS is disabled, one ordinary engineering failure.
const JS_OFF   = "tests_finished: FAILED — the storefront has JavaScript disabled, the agent never loaded";
const REAL_FAIL = "tests_finished: FAILED — TC2 add-to-cart timed out after 15000ms";

// Three failed merchants: known JS-off, real failure, and an unread Discussion (UNKNOWN).
const ROWS = [row({ AdID: "js-off" }), row({ AdID: "real-fail" }), row({ AdID: "unread" })];
const PI = [
  failed("js-off", [JS_OFF]),
  failed("real-fail", [REAL_FAIL]),
  // The Discussion was never read: no timeline at all ⇒ UNKNOWN, never "not testable".
  failed("unread", [], { discussionRead: false }),
];

// Helpers: build the workbook; read a sheet as arrays; list the adIDs (column 0) on a sheet.
const build = async (rows = ROWS, pi = PI) =>
  XLSX.read(await buildOutputExcel(parse(rows), pi, null), { type: "buffer" });
// A merged part (Test Failed - JS Disabled → 'JS Off or Unknown', 2026-12-18) reads back exactly via readSheetPart.
const aoaOf = (wb: XLSX.WorkBook, name: string) =>
  (wb.Sheets[name] ? XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1 }) : readSheetPart(wb, name)) as (string | number)[][];
const adsOn = (wb: XLSX.WorkBook, name: string) => aoaOf(wb, name).slice(1).map(r => String(r[0]));

// Scenario: the timeline-based JS-disabled predicate. Guards: an empty/unread timeline or a
// passing test ever reading 'not testable'.
test.describe("isNotTestable", () => {
  test("only a timeline that SAYS JavaScript is disabled counts", () => {
    expect(isNotTestable(PI[0])).toBe(true);
    expect(isNotTestable(PI[1])).toBe(false);
    expect(isNotTestable(PI[2]), "no timeline is UNKNOWN, not 'not testable'").toBe(false);
  });

  test("a PASSING test is never 'not testable', whatever its timeline says", () => {
    const passing = failed("passing", [JS_OFF], { testStatus: "pass" } as Partial<PiRow>);
    expect(isNotTestable(passing)).toBe(false);
  });
});

// Scenario: the Test Failed sheet and its carve-out. Guards: JS-off merchants back on the
// worklist, UNKNOWN ones being cut on a guess, and the carve-out happening silently.
test.describe("the Test Failed sheet", () => {
  // Known JS-off failure is absent from Test Failed.
  test("a JS-disabled failure is NOT displayed", async () => {
    const wb = await build();
    expect(adsOn(wb, "Test Failed")).not.toContain("js-off");
  });

  // Real and UNKNOWN failures remain.
  test("a real failure and an UNKNOWN one both stay", async () => {
    const ads = adsOn(await build(), "Test Failed");
    expect(ads).toContain("real-fail");
    expect(ads, "a merchant whose Discussion was not read is not cut on a guess").toContain("unread");
  });

  // No Test Failed* sheet except the JS Disabled one lists the JS-off merchant.
  test("it is off the V1 / V2 partition too — they are cut from the same rows", async () => {
    const wb = await build();
    // …except the sheet that exists to list them (2026-10-07).
    for (const name of wb.SheetNames.filter(n => n.startsWith("Test Failed") && n !== "Test Failed - JS Disabled")) {
      expect(adsOn(wb, name), `"${name}" still shows the JS-disabled merchant`).not.toContain("js-off");
    }
  });

  // Summary has an 'EXCLUDED — JS disabled' line (count 1) pointing at the dedicated sheet.
  test("REMOVED, NEVER DROPPED — the Summary counts it and names why", async () => {
    const sum = aoaOf(await build(), "Summary").map(r => [String(r[0] ?? ""), r[1]] as [string, unknown]);
    const line = sum.find(([k]) => k.includes("EXCLUDED — JS disabled"))!;
    expect(line, "the Summary must report the carve-out").toBeTruthy();
    expect(line[1]).toBe(1);
    expect(line[0]).toMatch(/Test Failed - JS Disabled/);
  });

  // The merchant is still on Readiness with its failed test result.
  test("…and it is still on Readiness with its failed test", async () => {
    const wb = await build();
    const aoa = aoaOf(wb, "Readiness");
    const iTest = aoa[0].map(String).indexOf("Test Result");
    const r = aoa.slice(1).find(x => String(x[0]) === "js-off")!;
    expect(r, "nothing may become invisible").toBeTruthy();
    expect(String(r[iTest])).toMatch(/fail/i);
  });

  // Reconciliation: 2 on the sheet + 1 JS-disabled = 3 portal failures.
  test("the portal reconciliation line adds the carve-outs back", async () => {
    const sum = aoaOf(await build(), "Summary").map(r => [String(r[0] ?? ""), r[1]] as [string, unknown]);
    const sheet = sum.find(([k]) => k.startsWith("TEST FAILED — 'Test Failed' sheet"))!;
    const recon = sum.find(([k]) => k.includes("portal reconciliation"))!;
    // sheet rows (2: real-fail + unread) + 1 JS-disabled = every failure the portal counts.
    expect(sheet[1]).toBe(2);
    expect(recon[1]).toBe(3);
  });
});

// "We cannot do anything with JS disabled — display it on the MCP Test Failed section by
// default" (2026-10-07, ops). Off the sheet, never out of sight: the tab lists them.
test.describe("the MCP tab's JS-disabled tile", () => {
  // Scenario: the hub tile's list (testFailedJsDisabled). Guards: unread or real failures in the
  // tile, and the Blocked-on-Merchant query (3rd arg) being ignored.
  test("lists exactly the KNOWN JS-disabled failures, with state and the timeline reason", () => {
    const got = testFailedJsDisabled(parse(ROWS), PI, null, new Map([["js-off", "Shipped"]]));
    expect(got).toEqual([{ adID: "js-off", state: "Shipped", reason: JS_OFF, finishedAt: "2026-09-20T10:00:00Z" }]);
  });

  test("an UNKNOWN (unread) failure and a real one are never listed", () => {
    const ids = testFailedJsDisabled(parse(ROWS), PI, null, new Map()).map(r => r.adID);
    expect(ids).not.toContain("unread");
    expect(ids).not.toContain("real-fail");
  });

  test("Blocked-on-Merchant merchants queried for Test Failed are covered too", () => {
    const got = testFailedJsDisabled(parse(ROWS), PI, [failed("blocked-js", [JS_OFF])], new Map());
    expect(got.map(r => [r.adID, r.state])).toContainEqual(["blocked-js", "Blocked on Merchant"]);
  });
});

// "Test failed — still not seeing JS disabled" (2026-10-07, ops): the timeline alone missed
// every JS-off store whose harness failed with a generic message. The portal's own
// IsJSEnabled = false is the second source; blank stays UNKNOWN and stays a failure.
test.describe("second source — the portal's IsJSEnabled", () => {
  // Scenario: IsJSEnabled as the second source. Fixture: three merchants that all fail with a
  // GENERIC message; only the portal flag differs (False / blank / True).
  const rows = [row({ AdID: "portal-off", IsJSEnabled: "False" }), row({ AdID: "portal-blank", IsJSEnabled: "" }),
                row({ AdID: "portal-on", IsJSEnabled: "True" })];
  const pi = [failed("portal-off", [REAL_FAIL]), failed("portal-blank", [REAL_FAIL]), failed("portal-on", [REAL_FAIL])];

  // Explicit false => JS disabled, with the source named.
  test("IsJSEnabled = false with a GENERIC failure is JS disabled, and says which source", () => {
    const got = testFailedJsDisabled(parse(rows), pi, null, new Map());
    expect(got.map(r => [r.adID, r.reason])).toEqual([["portal-off", "Portal IsJSEnabled = false"]]);
  });

  // Off the Test Failed sheet; blank and true stay on it.
  test("…and it is off the Test Failed sheet like a timeline-detected one", async () => {
    const wb = await build(rows, pi);
    expect(adsOn(wb, "Test Failed")).not.toContain("portal-off");
    expect(adsOn(wb, "Test Failed")).toEqual(expect.arrayContaining(["portal-blank", "portal-on"]));
  });

  // The tab's V1/V2 tiles exclude it too, agreeing with the sheet.
  test("V1/V2 on the tab leave it out too — the tiles agree with the sheet", () => {
    const v = computeTestFailedVariations(parse(rows), pi, null);
    expect([...v.v1, ...v.v2]).not.toContain("portal-off");
    expect([...v.v1, ...v.v2].sort()).toEqual(["portal-blank", "portal-on"]);
  });
});

// Scenario: Readiness's JS Disabled column names the source text, blank when not disabled.
// Guards: the reason being findable only via a filter on another column.
test("Readiness names WHY in its own 'JS Disabled' column — the Summary points there", async () => {
  const rows = [...ROWS, row({ AdID: "portal-off", IsJSEnabled: "False" })];
  const pi   = [...PI, failed("portal-off", [REAL_FAIL])];
  const aoa  = aoaOf(await build(rows, pi), "Readiness");
  const iJs  = aoa[0].map(String).indexOf("JS Disabled");
  expect(iJs).toBeGreaterThan(-1);
  const js = (ad: string) => String(aoa.slice(1).find(x => String(x[0]) === ad)![iJs] ?? "");
  expect(js("js-off")).toBe(JS_OFF);
  expect(js("portal-off")).toBe("Portal IsJSEnabled = false");
  expect(js("real-fail")).toBe("");
  expect(js("unread")).toBe("");
});

// "Need a more clear way to display the test failed due to JS disabled" (2026-10-07, ops):
// a sheet of their own, right after Test Failed — not one column of State Readiness.
test.describe("'Test Failed - JS Disabled' sheet", () => {
  // Scenario: the dedicated sheet — placement, contents with source, disjoint from Test Failed,
  // and written (header only) even when empty.
  const rows = [...ROWS, row({ AdID: "portal-off", IsJSEnabled: "False", Status: "Merchant Testing" })];
  const pi   = [...PI, failed("portal-off", [REAL_FAIL])];

  test("sits right after 'Test Failed' and lists exactly the cut rows, with their source", async () => {
    const wb = await build(rows, pi);
    const i = wb.SheetNames.indexOf("Test Failed");
    // Merged with JS Unknown into 'JS Off or Unknown' (2026-12-18), still right after Test Failed; the part reads back whole.
    expect(wb.SheetNames[i + 1]).toBe("JS Off or Unknown");
    const aoa = aoaOf(wb, "Test Failed - JS Disabled");
    const h = aoa[0].map(String);
    const bySrc = Object.fromEntries(aoa.slice(1).map(r => [String(r[0]), String(r[h.indexOf("JS Disabled — Source")])]));
    expect(bySrc).toEqual({ "js-off": "Failure timeline", "portal-off": "Portal IsJSEnabled = false" });
    // …and the two sheets never share a merchant.
    const onTf = new Set(adsOn(wb, "Test Failed"));
    expect(Object.keys(bySrc).filter(a => onTf.has(a))).toEqual([]);
  });

  test("written even when nobody is JS-disabled — the header asserts the empty answer", async () => {
    const wb = await build([row({ AdID: "real-fail" })], [failed("real-fail", [REAL_FAIL])]);
    expect(aoaOf(wb, "Test Failed - JS Disabled").length).toBe(1);
  });
});

// "If I cannot do anything about it, the GUI shows only the actionable number" (2026-10-07).
test.describe("BA Upgrade Ready — actionable split", () => {
  // Scenario: BA Upgrade Ready split. Fixture: passed, JS-off by timeline, JS-off by portal flag,
  // engineering failure, and no PiRow (not run). Actionable = passed + JS-disabled (an email can
  // be sent); a failing test or no verdict is not.
  test("passed + JS disabled are actionable; an engineering test failure and no verdict are not", async () => {
    const { baReadySplit } = await import("../tools/modules/mcp-validation");
    const rows = [row({ AdID: "p" }), row({ AdID: "js" }), row({ AdID: "jsp", IsJSEnabled: "false" }),
                  row({ AdID: "eng" }), row({ AdID: "nr" })];
    const pi = new Map<string, PiRow>([
      ["p",   failed("p", [], { testStatus: "pass" })],
      ["js",  failed("js", [JS_OFF])],
      ["jsp", failed("jsp", [REAL_FAIL])],
      ["eng", failed("eng", [REAL_FAIL])],
      // no PiRow for "nr" — no test verdict, UNKNOWN, never actionable
    ]);
    expect(baReadySplit(rows, pi, "AdID")).toEqual({ passed: 1, jsDisabled: 2, testFailing: 1, notRun: 1, actionable: 3 });
  });
});
