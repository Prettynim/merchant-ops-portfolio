/**
 * tests/waitlisted-readiness.spec.ts
 *
 * "Waitlisted has a lot of errors — track what the Onboarding tab says (Partially Onboarded
 * or In Progress), track the readiness to see which steps failed, and another sheet for the
 * safety check: I need to retrigger the Safety Check: Not Run specifically." (2026-10-22, ops.)
 *
 * Pinned:
 *   - `safetyRunState` — Not Run is a blank status on a READ payload; unread is UNKNOWN,
 *     never Not Run (it is THE rule the Merchant Fixer's safety write path reads);
 *   - the retrigger-only export carries `Onboarding Partial-In Progress` and `Readiness`; the
 *     Safety Check columns ride on Readiness (folded 2026-12-02) — YES only for a real Not Run;
 *   - Readiness names every signal that is not green, and the failed onboarding steps.
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 */

// Pins: OPERATING-RULES.md §2d ('…plus two tracking sheets' — Onboarding Partial-In Progress and
// Readiness with the Safety Check columns; Safety Retrigger? = YES only for a real Not Run).
// Modules: product-index.ts (safetyRunState — also read by the Merchant Fixer's safety write path)
// and mcp-validation.ts (retrigger-only workbook). ReadinessRead 'No' = readiness payload unread.
import { test, expect } from "@playwright/test";
import * as XLSX from "xlsx";
import { buildOutputExcel, categorize, LIVE_DATASETS } from "../tools/modules/mcp-validation";
import { safetyRunState, type PiRow, type StepIssue } from "../tools/modules/product-index";

type Row = Record<string, string>;
// Default row: Waitlisted MCP merchant with a READ readiness payload and a blank safety status
// (= Not Run). BrandVoice/ClientConfig blank => Missing on a read payload.
const row = (over: Partial<Row> & { AdID: string }): Row => ({
  Status: "Waitlisted", Experience: "MCP", Platform: "Shopify",
  CosmosMetadata: '{"isEligible":"NotEligible"}',
  SafetyCheckStatus: "", EnrichmentStage2Status: "NotStarted",
  IsBrandVoiceEnabled: "", IsClientConfigEnabled: "", ReadinessRead: "Yes",
  ...over,
});
// A clean PiRow whose Discussion was read.
const pi = (over: Partial<PiRow> & { adID: string }): PiRow => ({
  verdict: "pass", statusLabel: "Success", errorDetails: "",
  failedSteps: [], skippedSteps: [], missingRequired: [], manualTriggers: [],
  ...over,
} as PiRow);
// categorize() configured exactly like the waitlisted_retrigger live dataset.
const ds = LIVE_DATASETS.waitlisted_retrigger;
const parse = (rows: Row[]) => categorize(rows, {
  sheetName: "Index", sheetNames: ["Index"], reupload: false,
  population: ds.population, datasetLabel: ds.label, retriggerStates: ds.statuses,
});
const sheet = (wb: XLSX.WorkBook, name: string) =>
  XLSX.utils.sheet_to_json<Record<string, string | number>>(wb.Sheets[name], { defval: "" });

// Fixture: notrun (read, blank safety, partially onboarded with a failed step), unread
// (readiness not read, onboarding In Progress), unsafe (check ran, fully onboarded).
const ROWS = [
  row({ AdID: "sample-store.example" }),
  row({ AdID: "sample-store.example", ReadinessRead: "No" }),
  row({ AdID: "sample-store.example", SafetyCheckStatus: "Unsafe", IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True" }),
];
const PI = [
  pi({ adID: "sample-store.example", onboardingFully: false, onboardingStatusDetail: "status: Partially Onboarded",
       failedSteps: [{ stepName: "Product Ingestion", status: "Failed", errorMessage: "Shopify returned 401" } as StepIssue] }),
  pi({ adID: "sample-store.example", onboardingFully: false, onboardingStatusDetail: "status: In Progress" }),
  pi({ adID: "sample-store.example", onboardingFully: true }),
];
const build = async () => XLSX.read(await buildOutputExcel(parse(ROWS), PI, null), { type: "buffer" });

// Scenario: safetyRunState truth table. Guards: an unread payload being treated as Not Run and
// fired by the fixer.
test.describe("safetyRunState — THE Not Run rule", () => {
  test("blank on a read payload is Not Run; a verdict ran; unread is UNKNOWN", () => {
    expect(safetyRunState(null, true)).toBe("not_run");
    expect(safetyRunState("", true)).toBe("not_run");
    expect(safetyRunState("Unsafe", true)).toBe("ran");
    expect(safetyRunState("", false)).toBe("unknown");
    expect(safetyRunState(null, false)).toBe("unknown");
  });
});

// Scenario: the retrigger-only export's tracking sheets. Guards: retriggering safety for UNKNOWN
// or already-run merchants, and unread signals printed as 'Missing'.
test.describe("Waitlisted retrigger-only export", () => {
  // Both tracking sheets exist; the old separate 'Safety Check' sheet does not (folded 2026-12-02).
  test("carries Onboarding Partial-In Progress and Readiness; Safety Check is a column set on Readiness", async () => {
    const wb = await build();
    for (const n of ["Onboarding Partial-In Progress", "Readiness"]) expect(wb.SheetNames).toContain(n);
    expect(wb.SheetNames).not.toContain("Safety Check");
  });

  // Safety Retrigger?: YES only for notrun; unread => NO — UNKNOWN; unsafe => NO — check ran.
  test("Safety Retrigger?: YES only for a real Not Run; unread is never retriggered", async () => {
    const s = sheet(await build(), "Readiness");
    const by = Object.fromEntries(s.map(r => [r.adID, String(r["Safety Retrigger?"])]));
    expect(by["sample-store.example"]).toBe("YES — Not Run");
    expect(by["sample-store.example"]).toBe("NO — UNKNOWN");
    expect(by["sample-store.example"]).toBe("NO — check ran");
  });

  // Signals Not Green and earliest-first failed steps are named; unread signals read UNKNOWN.
  test("Readiness names what is not green and the failed onboarding step", async () => {
    const r = sheet(await build(), "Readiness");
    const nr = r.find(x => x.adID === "sample-store.example")!;
    expect(String(nr["Signals Not Green"])).toContain("Safety: Not Run");
    expect(String(nr["Signals Not Green"])).toContain("Brand Voice: Missing");
    expect(String(nr["Onboarding Failed Steps (earliest first)"])).toContain("Product Ingestion — Shopify returned 401");
    const ur = r.find(x => x.adID === "sample-store.example")!;
    expect(String(ur["Safety"])).toMatch(/^UNKNOWN/);
    expect(String(ur["Brand Voice"])).toMatch(/^UNKNOWN/);   // unread is never "Missing"
  });

  // Only the portal's not-finished verdicts (Partial / In Progress) are listed; Fully Onboarded is not.
  test("Onboarding Partial-In Progress lists the portal's not-finished verdict only", async () => {
    const o = sheet(await build(), "Onboarding Partial-In Progress");
    expect(o.map(x => x.adID).sort()).toEqual(["sample-store.example", "sample-store.example"]);
    expect(o.find(x => x.adID === "sample-store.example")!["Onboarding Status (portal)"]).toBe("In Progress");
  });
});
