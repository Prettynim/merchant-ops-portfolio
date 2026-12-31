/**
 * tests/short-sheet-names.spec.ts — the download's short tab names (2026-12-11, ops: "report text too
 * long … make a short report name on export"). A DISPLAY rename at the end of the export: same sheets,
 * same order, same cell data; the guide sheets name the new tabs; a `↳ Kind =` part name is untouched.
 */
import { test, expect } from "@playwright/test";
import * as XLSX from "xlsx";
import { buildOutputExcel, categorize, type ParsedResult } from "../tools/modules/mcp-validation";
import { SHORT_SHEET_NAMES, shortSheetNames } from "../tools/modules/sheet-names";
import type { PiRow, StepIssue } from "../tools/modules/product-index";

type Row = Record<string, string>;
const row = (over: Partial<Row> & { AdID: string }): Row => ({
  Status: "Processing", Experience: "MCP", Platform: "Shopify",
  CosmosMetadata: '{"isEligible":"Eligible","clarityProjectId":"p1"}',
  SafetyCheckStatus: "Safe", EnrichmentStage2Status: "", IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True", ...over,
});
const parse = (rows: Row[]): ParsedResult => categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });
const pi = (adID: string, over: Partial<PiRow> = {}): PiRow => ({
  adID, verdict: "pass", statusLabel: "Completed", errorDetails: "", failedSteps: [] as StepIssue[], skippedSteps: [],
  missingRequired: [], allSteps: [], discussionRead: true, testStatus: "not_run", ...over,
} as PiRow);
const ROWS = [row({ AdID: "sample-store.example" }), row({ AdID: "sample-store.example", Status: "Merchant Testing" })];
const PI = [
  pi("sample-store.example", { onboardingFully: false, onboardingStatusDetail: "status: Partially Onboarded",
    failedSteps: [{ stepName: "Product Ingestion", status: "Failed", errorMessage: "Shopify returned 500" } as StepIssue] }),
  pi("sample-store.example", { onboardingFully: false, onboardingStatusDetail: "status: In Progress", missingRequired: ["Webhook Registration"] }),
];
const read = (b: Buffer) => XLSX.read(b, { type: "buffer" });
const cells = (ws: XLSX.WorkSheet) => XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, defval: "" });

test("every short name fits Excel's tab bar and is unique", () => {
  const to = Object.values(SHORT_SHEET_NAMES);
  expect(new Set(to).size).toBe(to.length);
  for (const n of to) expect(n.length, n).toBeLessThanOrEqual(18);
  for (const n of Object.keys(SHORT_SHEET_NAMES)) expect(to).not.toContain(n);   // no rename chains
});

test("the download has short tabs, in the same order, with the same data on every renamed sheet", async () => {
  const long = read(await buildOutputExcel(parse(ROWS), PI, null));
  const short = read(await buildOutputExcel(parse(ROWS), PI, null, null, { shortNames: true }));
  expect(short.SheetNames).toEqual(long.SheetNames.map(n => SHORT_SHEET_NAMES[n] ?? n));
  for (const n of long.SheetNames.filter(x => SHORT_SHEET_NAMES[x]))
    expect(cells(short.Sheets[SHORT_SHEET_NAMES[n]]), n).toEqual(cells(long.Sheets[n]));
  for (const n of short.SheetNames) expect(n.length).toBeLessThanOrEqual(31);
});

test("the WHERE TO LOOK guide names the new tabs; Kind lines keep the part names; a TAB NAMES legend maps old → new", async () => {
  const short = read(await buildOutputExcel(parse(ROWS), PI, null, null, { shortNames: true }));
  const vs = cells(short.Sheets["Visual Summary"]).map(r => String(r[0] ?? ""));
  expect(vs.some(l => /^Merchant-Side( |$)/.test(l) || l.startsWith("Merchant-Side —"))).toBe(true);
  expect(vs.some(l => /^Merchant-Side Ingestion( —|$)/.test(l))).toBe(false);
  expect(vs.some(l => /^\s*↳ Kind = Merchant-Side Ingestion/.test(l))).toBe(true);   // a part name, a filter value
  const at = vs.findIndex(l => l.startsWith("TAB NAMES"));
  expect(at).toBeGreaterThan(0);
  expect(vs.slice(at)).toContain("  Merchant-Side  ←  Merchant-Side Ingestion");
});

test("default (tests, internal callers) keeps the internal names; a name clash refuses instead of overwriting", async () => {
  const long = read(await buildOutputExcel(parse(ROWS), PI, null));
  expect(long.SheetNames).toContain("Merchant-Side Ingestion");
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["x"]]), "Onboarding Failures");
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["y"]]), "Onboarding");
  expect(() => shortSheetNames(wb)).toThrow(/already used/);
});
