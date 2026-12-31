/**
 * tests/xlsx-cell-limit.spec.ts
 *
 * Excel caps a cell at 32,767 chars and SheetJS THROWS past it. On 2026-09-11 the MCP export
 * over "Processing · BA + MCP" crashed the hub twice (exit 1, every tab's results lost). The
 * carrier is a VERBATIM portal error — a storefront that answers with an HTML page instead of
 * JSON — which the workbook copies uncut into ~20 columns on 13 sheets (Step to Fix, Failed /
 * Skipped Steps, Error Catalog sample, Merchant-Side Ingestion verbatim, …). A small dataset
 * never carries one; an all-merchants run does.
 *
 * writeXlsx() is the one writer every hub export goes through; these pin that it clips, says
 * so, and that no export can bypass it.
 */
// Pins: OPERATING-RULES.md §6 (footgun row: 'SheetJS throws on a cell > 32,767 chars' — every hub
// export writes via writeXlsx(), which clips with a visible TRUNCATED marker). Modules: shared.ts
// (writeXlsx, clampWorkbookCells, EXCEL_CELL_MAX) and mcp-validation.ts (buildOutputExcel).
// The last test scans tools/modules on disk to prove no module bypasses the writer.
import { test, expect } from "@playwright/test";
import * as fs   from "fs";
import * as path from "path";
import * as XLSX from "xlsx";
import { writeXlsx, clampWorkbookCells, EXCEL_CELL_MAX } from "../tools/modules/shared";
import { buildOutputExcel, categorize, type ParsedResult } from "../tools/modules/mcp-validation";
import type { PiRow, StepIssue } from "../tools/modules/product-index";

// Fixture: a one-sheet workbook from an array of rows (sheet named like a real export sheet).
const book = (rows: (string | number)[][]) => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), "Error Catalog");
  return wb;
};

// Scenario: baseline — raw SheetJS throws past the limit. If this ever stops throwing the guard
// is still harmless, but this documents why it exists.
test("the raw SheetJS writer throws on an over-limit cell — this is the crash being guarded", () => {
  expect(() => XLSX.write(book([["x", "a".repeat(EXCEL_CELL_MAX + 1)]]), { type: "buffer", bookType: "xlsx" }))
    .toThrow(/32767/);
});

// Scenario: a 50,000-char cell is clipped, counted (1) and states its original length.
test("a clipped cell says so in its own text, with the original length — never silently shortened", () => {
  const long = "e".repeat(50_000);
  const wb = book([[long]]);
  expect(clampWorkbookCells(wb)).toBe(1);
  const v = wb.Sheets["Error Catalog"]["A1"].v as string;
  expect(v).toMatch(/TRUNCATED — 50,000 chars; Excel caps a cell at 32,767/);
  expect(v.length).toBeLessThanOrEqual(EXCEL_CELL_MAX);
});

// Scenario: exactly-at-limit strings and numbers are left alone. Guards: off-by-one clipping.
test("cells at or under the limit, and numbers, are untouched", () => {
  const exact = "b".repeat(EXCEL_CELL_MAX);
  const wb = book([[exact, 42, "short"]]);
  expect(clampWorkbookCells(wb)).toBe(0);
  const ws = XLSX.read(writeXlsx(wb), { type: "buffer" }).Sheets["Error Catalog"];
  expect(ws["A1"].v).toBe(exact);
  expect(ws["B1"].v).toBe(42);
  expect(ws["C1"].v).toBe("short");
});

// Scenario: emoji (surrogate pairs) at the cut point. Guards: a lone high surrogate making the
// XML invalid. The regex matches a high surrogate NOT followed by a low one.
test("a surrogate pair is never split at the cut", () => {
  const wb = book([["😀".repeat(20_000)]]);
  clampWorkbookCells(wb);
  const v = wb.Sheets["Error Catalog"]["A1"].v as string;
  expect(v).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
});

// ── The actual crash: a storefront answered with an HTML page ──────────────────

// Scenario: the real crash shape — a storefront HTML page (~75k chars) embedded verbatim in an
// ingestion error and in an unclassified error, flowing into ~20 columns across sheets.
test.describe("MCP export with a verbatim HTML-page error (the 2026-09-11 crash)", () => {
  // Fixture: an HTML body well over the cell limit (a bot-challenge page repeated).
  const HTML = "<html><body>" + "<div>Checking your browser before accessing</div>".repeat(1500) + "</body></html>";
  // Default row: an in-scope BA WooCommerce merchant with enrichment Failed (so it lands on many sheets).
  const row = (AdID: string, Status: string) => ({
    AdID, Status, Experience: "BA", Platform: "WooCommerce", CosmosMetadata: '{"isEligible":"Eligible"}',
    SafetyCheckStatus: "Safe", EnrichmentStage2Status: "Failed",
    IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True",
  });
  const parse = (rows: Record<string, string>[]): ParsedResult =>
    categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });
  // A failed PiRow carrying the given error on the given step.
  const pi = (adID: string, stepName: string, errorMessage: string): PiRow => ({
    adID, verdict: "failed", statusLabel: "Blocked on ProductIngestion", errorDetails: "",
    failedSteps: [{ stepName, status: "Failed", errorMessage } as StepIssue],
    skippedSteps: [], missingRequired: [], allSteps: [],
    readinessEnrichmentStatus: "Failed", discussionRead: true,
  } as PiRow);

  // Builds the workbook, silencing the console warnings the clipper emits.
  const build = async () => {
    const pis = [
      pi("html-page", "productIngestion", `Storefront for 'html-page.com' returned a non-JSON payload: ${HTML}`),
      pi("review-long", "shopPoliciesConfig", `Policy sync aborted unexpectedly: ${HTML}`),
    ];
    const warn = console.warn;
    console.warn = () => {};
    try {
      return XLSX.read(await buildOutputExcel(parse([row("html-page", "Processing"), row("review-long", "Shipped")]), pis, null), { type: "buffer" });
    } finally { console.warn = warn; }
  };

  // Building no longer throws.
  test("the workbook builds — no throw", async () => {
    expect(HTML.length).toBeGreaterThan(EXCEL_CELL_MAX);
    await expect(build()).resolves.toBeTruthy();
  });

  // Every string cell on every sheet is within the limit.
  test("no cell on any sheet exceeds Excel's limit", async () => {
    const wb = await build();
    for (const name of wb.SheetNames) {
      for (const [addr, cell] of Object.entries(wb.Sheets[name])) {
        if (addr[0] === "!") continue;
        const v = (cell as XLSX.CellObject).v;
        if (typeof v === "string") expect(v.length, `${name}!${addr}`).toBeLessThanOrEqual(EXCEL_CELL_MAX);
      }
    }
  });

  // The clipped Error Catalog sample keeps the start of the real error and the TRUNCATED note.
  test("the verbatim sample still starts with the real error and names the cut", async () => {
    const rows = XLSX.utils.sheet_to_json<Record<string, string>>((await build()).Sheets["Error Catalog"]);
    const html = rows.find(r => String(r["Error (verbatim sample)"]).startsWith("Storefront for 'html-page.com'"));
    expect(html).toBeTruthy();
    expect(html!["Error (verbatim sample)"]).toMatch(/TRUNCATED — [\d,]+ chars/);
  });
});

// ── Exports are deflated ───────────────────────────────────────────────────────

// Scenario: 400 merchants x 13 repetitive rows; writeXlsx output must be < 1/3 of the uncompressed
// size and round-trip intact. Guards: losing compression (a 50 MB Processing export).
test("writeXlsx deflates — SheetJS stores sheets uncompressed unless asked (50 MB Processing export)", () => {
  const onbBlock = "Product Ingestion | Failed | 12s | Start: 2026-09-10 | End: 2026-09-10 | Content fetch failed for store <url> (page 1). Status: Forbidden.";
  const rows: (string | number)[][] = [["adID", "Step Name", "Failed / Skipped Steps (Onboarding tab)"]];
  for (let m = 0; m < 400; m++) for (let s = 0; s < 13; s++) rows.push([`merchant-${m}-com`, `step-${s}`, onbBlock]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), "Step Gaps");
  const stored   = (XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer).length;
  const deflated = writeXlsx(wb).length;
  expect(deflated).toBeLessThan(stored / 3);
  // and it still opens with every row intact
  expect(XLSX.utils.sheet_to_json(XLSX.read(writeXlsx(wb), { type: "buffer" }).Sheets["Step Gaps"])).toHaveLength(400 * 13);
});

// ── No export can bypass the guard ─────────────────────────────────────────────

// Scenario: static scan of tools/modules/*.ts (except shared.ts) for XLSX.write / XLSX.writeFile.
// Guards: a new export bypassing the clipping writer.
test("no hub module writes a workbook except through writeXlsx()", () => {
  const dir = path.join(__dirname, "..", "tools", "modules");
  const offenders = fs.readdirSync(dir)
    .filter(f => f.endsWith(".ts") && f !== "shared.ts")
    .filter(f => /XLSX\.write(File)?\s*\(/.test(fs.readFileSync(path.join(dir, f), "utf8")));
  expect(offenders).toEqual([]);
});
