/**
 * tests/focus-columns.spec.ts
 *
 * "each sheet has too many column … sometime bit hard to find the real issue"
 * (2026-09-22, ops).
 *
 * `focusWorkbook()` hides the columns a sheet does not need to answer its question — and
 * the whole point of this spec is that it HIDES, never deletes: the evidence a verdict
 * rests on must still be in the file, and the trimming must be announced on the first sheet
 * rather than discovered by missing a column.
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 *
 * Rule: OPERATING-RULES.md §8 "FOCUS: hide, never delete" — module mcp-validation.ts
 * focusWorkbook(wb), which sets `!cols[i].hidden` per a FOCUS map and returns a per-sheet report
 * {sheet, shown, total, asks}. adID and Platform are never hidden; a sheet absent from the map
 * keeps every column; header matching is by prefix because some headers carry live counts.
 * Also pins the WHERE TO LOOK guide on Visual Summary and "no sheet prints the same header twice".
 */

import { test, expect } from "@playwright/test";
import * as XLSX from "xlsx";
import { buildOutputExcel, categorize, focusWorkbook, type ParsedResult } from "../tools/modules/mcp-validation";
import type { PiRow, StepIssue } from "../tools/modules/product-index";

type Row = Record<string, string>;

// Default row: in-scope Shipped MCP Shopify merchant with a linked Analytics project.
const row = (over: Partial<Row> & { AdID: string }): Row => ({
  Status: "Shipped", Experience: "MCP", Platform: "Shopify",
  CosmosMetadata: '{"isEligible":"Eligible","clarityProjectId":"p1"}',
  SafetyCheckStatus: "Safe", EnrichmentStage2Status: "NotStarted",
  IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True",
  ...over,
});

const parse = (rows: Row[]): ParsedResult =>
  categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });

// A merchant-side PiRow: WooCommerce REST route 404 (rest_route) on productIngestion.
const piRow = (adID: string): PiRow => ({
  adID, verdict: "failed", statusLabel: "Blocked on ProductIngestion", errorDetails: "",
  failedSteps: [{ stepName: "productIngestion", status: "Failed",
    errorMessage: "Failed to fetch products from WooCommerce API: Request failed with status code NotFound" } as StepIssue],
  skippedSteps: [], missingRequired: ["enrichmentTrigger"], allSteps: [],
  readinessEnrichmentStatus: "", discussionRead: true,
} as PiRow);

/** A workbook shaped like the real one: a focused sheet, and one that is left alone. */
const sample = (): XLSX.WorkBook => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
    ["adID", "Platform", "Scope — out-of-scope sweep ran: 3 probed", "Band", "Status", "Blocker Kind",
     "Cause", "What The Merchant Must Do", "Cause Determined?", "Storefront Host", "Evidence (portal)",
     "Step to Fix", "Attempt Integrity"],
    ["shop-one", "WooCommerce", "In scope", "P1", "Shipped", "rest_route",
     "WooCommerce REST API not found (404)", "expose the REST API", "Yes", "shop.example", "HTTP 404",
     "productIngestion — 404", "1 attempt"],
  ]), "Merchant-Side Ingestion");
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
    ["adID", "Platform", "State", "Webhook Registration", "Product Ingestion"],
    ["shop-one", "Shopify", "Shipped", "Success", "Failed"],
  ]), "Step Matrix");
  return wb;
};

// Per-column hidden flags read back from the sheet's `!cols` (missing entry = shown).
const hiddenOf = (wb: XLSX.WorkBook, sheet: string) =>
  ((wb.Sheets[sheet]["!cols"] ?? []) as Array<{ hidden?: boolean }>).map(c => !!(c && c.hidden));

// Unit tests on a hand-built two-sheet workbook (one focused, one absent from the map).
test.describe("focusWorkbook", () => {
  test("hides the diagnostic columns and keeps the ones that answer the question", () => {
    const wb = sample();
    const head = (XLSX.utils.sheet_to_json(wb.Sheets["Merchant-Side Ingestion"], { header: 1 })[0] as string[]);
    focusWorkbook(wb);
    const hidden = hiddenOf(wb, "Merchant-Side Ingestion");
    const shown = head.filter((_h, i) => !hidden[i]);
    expect(shown).toContain("Cause");
    expect(shown).toContain("What The Merchant Must Do");
    expect(shown).toContain("Cause Determined?");
    // The header carries a live count, so the match is by PREFIX — never by exact text.
    expect(shown.some(h => h.startsWith("Scope"))).toBe(true);
    expect(shown).not.toContain("Attempt Integrity");
    expect(shown).not.toContain("Evidence (portal)");
  });

  test("the row's identity is never hidden", () => {
    const wb = sample();
    focusWorkbook(wb);
    const hidden = hiddenOf(wb, "Merchant-Side Ingestion");
    expect(hidden[0], "adID").toBe(false);
    expect(hidden[1], "Platform").toBe(false);
  });

  test("a sheet the map does not name keeps ALL its columns", () => {
    // The default is show-everything, so a NEW sheet is never quietly trimmed by a list
    // nobody updated — and the Step Matrix grid IS the answer, so it is never trimmed.
    const wb = sample();
    const report = focusWorkbook(wb);
    expect(hiddenOf(wb, "Step Matrix").some(Boolean)).toBe(false);
    const sm = report.find(r => r.sheet === "Step Matrix")!;
    expect(sm.shown).toBe(sm.total);
  });

  test("NOTHING is deleted — a hidden column keeps its value", () => {
    const wb = sample();
    focusWorkbook(wb);
    const aoa = XLSX.utils.sheet_to_json(wb.Sheets["Merchant-Side Ingestion"], { header: 1 }) as unknown[][];
    const i = (aoa[0] as string[]).indexOf("Attempt Integrity");
    expect(i).toBeGreaterThan(-1);
    expect(String(aoa[1][i]), "the evidence is still in the file, just not on screen").toBe("1 attempt");
  });

  // 13 = the header count in sample(); `asks` is the sheet's one-line question.
  test("the report says what it did, per sheet", () => {
    const report = focusWorkbook(sample());
    const mi = report.find(r => r.sheet === "Merchant-Side Ingestion")!;
    expect(mi.total).toBe(13);
    expect(mi.shown).toBeLessThan(mi.total);
    expect(mi.asks).toMatch(/merchant/i);
  });
});

// ── The workbook: the trimming is announced, not discovered ──────────────────

// Full export: the trimming is announced on the first sheet, never discovered.
test.describe("the export", () => {
  test("the Visual Summary carries a WHERE TO LOOK guide naming every sheet", async () => {
    const rows = [row({ AdID: "shop-one" }), row({ AdID: "shop-two", Status: "Merchant Testing" })];
    const wb   = XLSX.read(await buildOutputExcel(parse(rows), [piRow("shop-one"), piRow("shop-two")], null), { type: "buffer" });
    const vs   = (XLSX.utils.sheet_to_json(wb.Sheets["Visual Summary"], { header: 1 }) as unknown[][])
      .map(r => (r ?? []).map(v => String(v ?? "")));
    const at = vs.findIndex(r => r[0] === "WHERE TO LOOK");
    expect(at, "the guide must be on the first sheet").toBeGreaterThan(-1);

    const guide = vs.slice(at).map(r => [r[0] ?? "", r[1] ?? "", r[2] ?? ""]);
    const text  = guide.map(r => r.join(" | ")).join("\n");
    // It must say that columns are hidden, and how to get them back.
    expect(text).toMatch(/NOTHING is deleted/);
    expect(text).toMatch(/Unhide/);
    // Every sheet in the book (bar the guide's own) gets a line, with its row count.
    for (const name of wb.SheetNames) {
      if (name === "Visual Summary") continue;
      expect(guide.some(r => r[0] === name || r[0].startsWith(`${name} — `)), `"${name}" is missing from the guide`).toBe(true);
    }
    // …and a trimmed sheet says how many columns it is showing.
    const mi = guide.find(r => r[0].startsWith("Merchant-Side Ingestion"))!;
    expect(String(mi[2])).toMatch(/of \d+ \(\d+ hidden\)/);
  });

  test("NO sheet prints the same column twice", async () => {
    // Found while trimming (2026-09-22): "Merchant Testing - Onb Errors" carried its own
    // Step to Fix / Onboarding Complete? / Verification AND the ONB block's copies, and the
    // Index sheet got a second "Platform" on top of the export's own. A duplicated column is
    // pure noise — and the reader cannot tell which of the two they are filtering.
    const rows = [row({ AdID: "shop-one", Status: "Merchant Testing" })];
    const wb   = XLSX.read(await buildOutputExcel(parse(rows), [piRow("shop-one")], null), { type: "buffer" });
    for (const name of wb.SheetNames) {
      const head = ((XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1 })[0] ?? []) as unknown[])
        .map(h => String(h ?? "")).filter(Boolean);
      const dupes = head.filter((h, i) => head.indexOf(h) !== i);
      expect([...new Set(dupes)], `"${name}" prints a column twice`).toEqual([]);
    }
  });
});
