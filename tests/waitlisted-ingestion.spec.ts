/**
 * tests/waitlisted-ingestion.spec.ts
 *
 * "For the Waitlisted MCP run, I want to see the ProductIngestion error, to see if that is
 * blocked by merchant — the merchant issue function should support Waitlisted as well."
 * (2026-11-05, ops.) Pinned here:
 *
 *   1. the retrigger-only workbook carries `Merchant-Side Ingestion` from the SAME builder
 *      as the full export (`merchantSideIngestionSheet`), so one merchant reads one way;
 *   2. `ProductIngestion Errors` lists EVERY ingestion error with its owner — Merchant, Ours,
 *      JSON, REVIEW — worst first, a stale failure kept and labelled;
 *   3. no index run ⇒ both headers say so: UNKNOWN, never "nobody is blocked".
 *
 * Pure logic. Run with: npm run test:unit
 */

// Pins: OPERATING-RULES.md §2d ('…plus the merchant-side answer' on the retrigger-only
// Waitlisted workbook) and §1 (owner order REVIEW -> JSON -> Merchant -> Ours). Modules:
// product-index.ts (ingestionErrorRows, classifyIngestError) and mcp-validation.ts
// (merchantSideIngestionSheet shared by both workbooks; 'ProductIngestion Errors').
import { test, expect } from "@playwright/test";
import * as XLSX from "xlsx";
import { buildOutputExcel, categorize, LIVE_DATASETS } from "../tools/modules/mcp-validation";
import { ingestionErrorRows, type PiRow } from "../tools/modules/product-index";

type Row = Record<string, string>;
// Default row: a Waitlisted (P5) MCP merchant, Not Eligible, no safety verdict — normally carved
// out of everything, but in scope for the retrigger-only dataset.
const row = (over: Partial<Row> & { AdID: string }): Row => ({
  Status: "Waitlisted", Experience: "MCP", Platform: "Shopify",
  CosmosMetadata: '{"isEligible":"NotEligible"}', SafetyCheckStatus: "", EnrichmentStage2Status: "NotStarted",
  IsBrandVoiceEnabled: "", IsClientConfigEnabled: "", ...over,
});
// A clean PiRow whose Discussion was read (manualTriggers: []).
const pi = (over: Partial<PiRow> & { adID: string }): PiRow => ({
  verdict: "pass", statusLabel: "Success", errorDetails: "",
  failedSteps: [], skippedSteps: [], missingRequired: [], manualTriggers: [], ...over,
} as PiRow);
// Fixture builder for a failed ingestion step; `verified` (e.g. 'stale') is optional.
const failed = (stepName: string, errorMessage: string, verified?: string) =>
  ({ stepName, status: "Failed", errorMessage, ...(verified ? { verified } : {}) });

// categorize() configured exactly like the waitlisted_retrigger live dataset.
const ds = LIVE_DATASETS.waitlisted_retrigger;
const parse = (rows: Row[]) => categorize(rows, {
  sheetName: "Index", sheetNames: ["Index"], reupload: false,
  population: ds.population, datasetLabel: ds.label, retriggerStates: ds.statuses,
});
// Sheet readers: rows as objects, and the header row as strings.
const sheet = (wb: XLSX.WorkBook, name: string) =>
  XLSX.utils.sheet_to_json<Record<string, string>>(wb.Sheets[name], { defval: "" });
const header = (wb: XLSX.WorkBook, name: string) =>
  (XLSX.utils.sheet_to_json<string[]>(wb.Sheets[name], { header: 1 })[0] ?? []).map(String);

// Fixture: one merchant per owner — suspended host (Merchant), OOM (Ours), an unmatched text
// marked stale (REVIEW, kept and labelled), and a clean control.
const SUSPENDED = "Failed to fetch products: account has been suspended by the host";
const PI = [
  pi({ adID: "sample-store.example", failedSteps: [failed("productIngestion", SUSPENDED)] as PiRow["failedSteps"] }),
  pi({ adID: "sample-store.example", failedSteps: [failed("productIngestion", "System.OutOfMemoryException: Insufficient memory")] as PiRow["failedSteps"] }),
  pi({ adID: "sample-store.example", failedSteps: [failed("productIngestion", "Something nobody has a rule for", "stale")] as PiRow["failedSteps"] }),
  pi({ adID: "sample-store.example" }),
];

// Scenario: ingestionErrorRows over the fixture. Guards: stale errors being dropped and the owner
// being re-derived instead of read from classifyIngestError.
test("ingestionErrorRows: every ingestion error, owner from classifyIngestError, stale kept", () => {
  const rs = ingestionErrorRows(PI);
  expect(rs.map(r => [r.adID, r.cls.verdict])).toEqual([
    ["sample-store.example", "Merchant"], ["sample-store.example", "Ours"], ["sample-store.example", "REVIEW"],
  ]);
  expect(rs[2].verified).toMatch(/^FALSE/);
});

// Scenario: the Waitlisted workbook. Merchant-Side Ingestion lists only the merchant-side row
// ('Found in this pull'); ProductIngestion Errors lists all three worst first with the merchant-
// level blocker and verbatim error beside each. Guards: the two sheets disagreeing about a merchant.
test("Waitlisted workbook: Merchant-Side Ingestion + ProductIngestion Errors", async () => {
  const r = parse(PI.map(p => row({ AdID: p.adID })));
  const wb = XLSX.read(await buildOutputExcel(r, PI), { type: "buffer" });

  const msi = sheet(wb, "Merchant-Side Ingestion");
  expect(msi.map(x => x.adID)).toEqual(["sample-store.example"]);
  expect(Object.values(msi[0]).some(v => /Found in this pull/.test(String(v)))).toBe(true);

  const ie = sheet(wb, "ProductIngestion Errors");
  const owner = header(wb, "ProductIngestion Errors")[4];
  // Worst first: REVIEW → JSON → Merchant → Ours.
  expect(ie.map(x => [x.adID, x[owner]])).toEqual([
    ["sample-store.example", "REVIEW"], ["sample-store.example", "Merchant"], ["sample-store.example", "Ours"],
  ]);
  expect(ie.find(x => x.adID === "sample-store.example")!["Merchant-Side Blocked?"]).toMatch(/^YES — Hosting account suspended/);
  expect(ie.find(x => x.adID === "sample-store.example")!["Merchant-Side Blocked?"]).toMatch(/^No/);
  expect(ie.find(x => x.adID === "sample-store.example")!["Error (verbatim)"]).toBe(SUSPENDED);
});

// Scenario: no index run (PiRows null). Guards: empty sheets reading 'nobody is blocked' — both
// headers must carry NO INDEX RUN (UNKNOWN).
test("no index run ⇒ both sheets say UNKNOWN in the header", async () => {
  const wb = XLSX.read(await buildOutputExcel(parse([row({ AdID: "sample-store.example" })]), null), { type: "buffer" });
  expect(header(wb, "Merchant-Side Ingestion").find(h => h.startsWith("Scope"))).toMatch(/NO INDEX RUN/);
  expect(header(wb, "ProductIngestion Errors")[4]).toMatch(/NO INDEX RUN/);
});
