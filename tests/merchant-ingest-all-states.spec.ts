/**
 * tests/merchant-ingest-all-states.spec.ts
 *
 * "Merchant-Side Ingestion" covers EVERY state (2026-09-16, per ops) — not just the main
 * scope. A suspended host · CDN/WAF · dead REST route · gone store is the merchant's to fix
 * whatever lifecycle state we have filed them under, and a carve-out was never a statement
 * that their storefront is fine — it is a statement about OUR worklist.
 *
 * The rules this pins:
 *   - out-of-scope rows reach ONLY this sheet, and move NO count anywhere else,
 *   - they are NAMED as out of scope, with their band, on their own row,
 *   - the sweep is MCP-only and opt-in,
 *   - not running it is UNKNOWN and says so on the sheet's own face — never rendered as
 *     "no carved-out merchant has a blocker",
 *   - an adID that is in scope on any row is never probed as though it were carved out.
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 *
 * Rule: OPERATING-RULES.md §2 "Merchant-Side Ingestion covers EVERY state" and "A BLOCKER
 * OUTRANKS THE STATE", plus §2d (WORK_STATUSES = P2 + P3, derived from STATE_BANDS). Modules:
 * mcp-validation.ts (categorize → outOfScopeAdIds, isMcpExperienceRow, buildOutputExcel's 4th
 * argument = the opt-in probe's PiRows: null = sweep NOT RUN, [] = ran and found nobody) and
 * retrigger-policy.ts (WORK_STATUSES).
 */

import { test, expect } from "@playwright/test";
import * as XLSX from "xlsx";
import { buildOutputExcel, categorize, isMcpExperienceRow, type ParsedResult } from "../tools/modules/mcp-validation";
import { partSheet, mergedSheetOf } from "../tools/modules/mcp-validation";
import type { PiRow, StepIssue } from "../tools/modules/product-index";
import { WORK_STATUSES } from "../tools/modules/retrigger-policy";

type Row = Record<string, string>;

// Default row: in-scope Shipped MCP WooCommerce merchant.
const row = (over: Partial<Row> & { AdID: string }): Row => ({
  Status: "Shipped", Experience: "MCP", Platform: "WooCommerce", CosmosMetadata: '{"isEligible":"Eligible"}',
  SafetyCheckStatus: "Safe", EnrichmentStage2Status: "NotStarted",
  IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True",
  ...over,
});

// Runs the real categorizer (scope rules applied).
const parse = (rows: Row[]): ParsedResult =>
  categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });

const SUSPENDED =
  "Storefront for 'x.ir' returned a non-JSON payload (HTTP 200, content-type: none). " +
  "The cause is undetermined: it may be a maintenance page, redirect, missing REST route or origin error. " +
  'Payload starts: <!DOCTYPE html> <html> <head> <title>Account Suspended</title>';

// PiRow whose productIngestion failed with the suspended-host page — merchant-side by default.
const piRow = (adID: string, over: Partial<PiRow> = {}): PiRow => ({
  adID,
  verdict: "failed",
  statusLabel: "Blocked on ProductIngestion",
  errorDetails: "",
  failedSteps: [{ stepName: "productIngestion", status: "Failed", errorMessage: SUSPENDED } as StepIssue],
  skippedSteps: [], missingRequired: [], allSteps: [],
  readinessEnrichmentStatus: "", discussionRead: true,
  ...over,
} as PiRow);

// Sheet helpers: rows of a (merged) sheet, the Merchant-Side Ingestion part, its Scope header,
// and the adIDs in column 1 of any sheet.
const aoaOf = (wb: XLSX.WorkBook, n: string) =>
  XLSX.utils.sheet_to_json(partSheet(wb, n), { header: 1 }) as (string | number)[][];
const mi = (wb: XLSX.WorkBook) => aoaOf(wb, "Merchant-Side Ingestion");
/** `withPlatformCol` inserts Platform at index 1, so Scope is found by name, never by index. */
const scopeHead = (wb: XLSX.WorkBook) => String(mi(wb)[0].map(String).find(h => h.startsWith("Scope")) ?? "");
const adsOn = (wb: XLSX.WorkBook, n: string) => aoaOf(wb, n).slice(1).map(r => String(r[0]));

// One in scope, and one carved out by each of the three gates.
const ROWS = [
  row({ AdID: "live-one" }),
  row({ AdID: "blocked-one", Status: "Pending Analysis" }),   // state (Blocked on Merchant is main scope since 2026-12-09)
  row({ AdID: "ineligible-one", CosmosMetadata: '{"isEligible":"NotEligible"}' }),               // eligibility
  row({ AdID: "unsafe-one", SafetyCheckStatus: "Unsafe" }),                                      // safety
];
const PI  = [piRow("live-one")];
const OOS = [piRow("blocked-one"), piRow("ineligible-one"), piRow("unsafe-one")];

// ── P2 / P3 are tracked here, not just Shipped ───────────────────────────────
//
// 2026-09-22, ops: "Merchant-Side Ingestion seems not tracking merchant testing".
// The SHEET never filtered by state — the status-sliced live datasets pulled Processing
// ONLY, so a Merchant Testing merchant was never in the population to begin with (fixed by
// WORK_STATUSES). This pins the sheet's half of it: a blocked P2/P3 merchant is listed,
// in scope, with its own band.

test.describe("Merchant Testing and Processing are tracked", () => {
  // Fixture: one blocked Merchant Testing (P2) and one Processing (P3) merchant.
  const WORK_ROWS = [
    row({ AdID: "mt-one", Status: "Merchant Testing" }),
    row({ AdID: "proc-one", Status: "Processing" }),
  ];
  const WORK_PI = [piRow("mt-one"), piRow("proc-one")];

  test("a blocked P2 / P3 merchant is on the sheet with its band", async () => {
    const wb   = XLSX.read(await buildOutputExcel(parse(WORK_ROWS), WORK_PI, null), { type: "buffer" });
    const aoa  = mi(wb);
    const head = aoa[0].map(String);
    const iBand = head.indexOf("Band");
    const byAd  = new Map(aoa.slice(1).map(r => [String(r[0]), r]));
    expect([...byAd.keys()].sort()).toEqual(["mt-one", "proc-one"]);
    expect(String(byAd.get("mt-one")![iBand])).toBe("P2");
    expect(String(byAd.get("proc-one")![iBand])).toBe("P3");
  });

  test("both states reach the sheet from the MAIN scan — no opt-in probe needed", async () => {
    const wb = XLSX.read(await buildOutputExcel(parse(WORK_ROWS), WORK_PI, null), { type: "buffer" });
    const iScope = mi(wb)[0].map(String).findIndex(h => h.startsWith("Scope"));
    for (const r of mi(wb).slice(1)) expect(String(r[iScope])).toMatch(/main scan/);
  });

  // WORK_STATUSES normalised (case, spaces, _ and -) must include P2 and P3 and exclude Shipped.
  test("WORK_STATUSES — the status-sliced pulls cover both, derived from the band table", () => {
    const norm = (s: string) => s.toLowerCase().replace(/[\s_-]/g, "");
    const got = WORK_STATUSES.map(norm);
    expect(got).toContain("merchanttesting");
    expect(got).toContain("processing");
    // P1 is pulled by the MCP dataset, not by a status slice — it must not creep in here.
    expect(got).not.toContain("shipped");
  });
});

// ── The carved-out adIDs the probe would sweep ────────────────────────────────

// outOfScopeAdIds = the adIDs the opt-in MCP probe would sweep.
test.describe("outOfScopeAdIds", () => {
  test("collects all three carve-outs and nothing that is in scope", () => {
    const p = parse(ROWS);
    expect(p.outOfScopeAdIds.sort()).toEqual(["blocked-one", "ineligible-one", "unsafe-one"]);
    expect(p.outOfScopeAdIds).not.toContain("live-one");
  });

  // A BA (non-MCP) carve-out is not swept — the sweep is MCP-only.
  test("MCP only — a non-MCP carve-out is never swept", () => {
    const p = parse([...ROWS, row({ AdID: "woo-other", Status: "Waitlisted", Experience: "BA" })]);
    expect(p.outOfScopeAdIds).not.toContain("woo-other");
  });

  // isMcpExperienceRow(row, experienceHeader): an empty header means no Experience column, so the
  // row passes and the sheet header says membership is UNVERIFIED.
  test("no Experience column ⇒ membership UNVERIFIABLE, so every row passes and the sheet says so", () => {
    expect(isMcpExperienceRow({ AdID: "x" }, "")).toBe(true);
    expect(isMcpExperienceRow({ AdID: "x", Experience: "BA" }, "Experience")).toBe(false);
    expect(isMcpExperienceRow({ AdID: "x", Experience: "mcp" }, "Experience")).toBe(true);
  });

  // Duplicate adID: in scope on one row and Waitlisted on another ⇒ treated as in scope.
  test("an adID in scope on ANOTHER row is never treated as carved out", () => {
    const p = parse([row({ AdID: "dup" }), row({ AdID: "dup", Status: "Waitlisted" })]);
    expect(p.outOfScopeAdIds).not.toContain("dup");
  });
});

// ── The sheet ─────────────────────────────────────────────────────────────────

/** Sheets that EXIST to list carve-outs — being on them is the point, not a leak. */
const LISTS_CARVE_OUTS = new Set([
  "Merchant-Side Ingestion", "Summary", "Not Eligible (Out of Scope)",
  // 2026-10-23, ops: the REAL unsafe list scans EVERY state of the pull — an Unsafe merchant
  // carved out by the safety gate is exactly who it exists to name (real-unsafe.spec.ts).
  "Real Unsafe",
  // 2026-10-27, ops: Block Reverted also scans every state (block-revert.spec.ts).
  "Block Reverted",
  // 2026-11-04, ops: Not Eligible · Safe · Cosmos Onboarded scans every state (not-eligible-safe.spec.ts).
  "Not Eligible - Safe Onboarded",
  // 2026-12-09, ops: the Blocked on Safety / Merchant worklists ARE carve-out listers (blocked-to-processing.spec.ts).
  "Blocked on Safety - Action", "Blocked on Merchant - Action",
]);

// With OOS passed, the three carve-outs join live-one on this sheet and nowhere else.
test.describe("the sheet covers every state", () => {
  test("out-of-scope merchants are listed, named as such, and carry their band", async () => {
    const wb   = XLSX.read(await buildOutputExcel(parse(ROWS), PI, null, OOS), { type: "buffer" });
    const aoa  = mi(wb);
    const head = aoa[0].map(String);
    const iScope = head.findIndex(h => h.startsWith("Scope"));
    const iBand  = head.indexOf("Band");
    const byAd   = new Map(aoa.slice(1).map(r => [String(r[0]), r]));

    expect([...byAd.keys()].sort()).toEqual(["blocked-one", "ineligible-one", "live-one", "unsafe-one"]);
    // ⚠ A BLOCKER OUTRANKS THE STATE (2026-09-21, ops). Every row on this sheet is blocked,
    // so no row may read "In scope" — not even `live-one`, which is Shipped (P1). The cell
    // says which population the row was found in, never that the merchant is workable.
    for (const ad of [...byAd.keys()]) {
      expect(String(byAd.get(ad)![iScope]), ad).toMatch(/^Out of scope/);
    }
    expect(String(byAd.get("live-one")![iScope])).toMatch(/main scan/);
    for (const ad of ["blocked-one", "ineligible-one", "unsafe-one"]) {
      expect(String(byAd.get(ad)![iScope]), ad).toMatch(/carve-out/);
    }
    expect(String(byAd.get("blocked-one")![iBand])).toBe("P5");   // Pending Analysis since 2026-12-09
    expect(String(byAd.get("live-one")![iBand])).toBe("P1");
  });

  // Sort: main-scan rows first.
  test("main-scan rows sort first — the standing merchant worklist stays at the top", async () => {
    const wb  = XLSX.read(await buildOutputExcel(parse(ROWS), PI, null, OOS), { type: "buffer" });
    const aoa = mi(wb);
    const iScope = aoa[0].map(String).findIndex(h => h.startsWith("Scope"));
    expect(String(aoa[1][iScope])).toMatch(/main scan/);
  });

  // Leak test across every sheet not in LISTS_CARVE_OUTS.
  test("NO other sheet gains a row — the carve-outs stay carved out", async () => {
    const wb = XLSX.read(await buildOutputExcel(parse(ROWS), PI, null, OOS), { type: "buffer" });
    for (const name of wb.SheetNames) {
      if (LISTS_CARVE_OUTS.has(name)) continue;
      for (const ad of ["blocked-one", "ineligible-one", "unsafe-one"]) {
        expect(adsOn(wb, name), `${ad} leaked onto "${name}"`).not.toContain(ad);
      }
    }
  });
});

// ── UNKNOWN is never rendered as a verdict ────────────────────────────────────

// §0: null (not run) vs [] (ran, nobody) must read differently in the header and the Summary.
test.describe("a sweep that did not run", () => {
  test("says UNKNOWN on the sheet's own face, not silence", async () => {
    const wb = XLSX.read(await buildOutputExcel(parse(ROWS), PI, null, null), { type: "buffer" });
    expect(scopeHead(wb)).toMatch(/NOT RUN \(UNKNOWN, not zero\)/);
    // …and no carved-out merchant is listed, because none was probed.
    expect(mi(wb).slice(1).map(r => String(r[0]))).toEqual(["live-one"]);
  });

  test("a sweep that RAN and found nobody is a different answer", async () => {
    const wb = XLSX.read(await buildOutputExcel(parse(ROWS), PI, null, []), { type: "buffer" });
    expect(scopeHead(wb)).toMatch(/sweep ran: 0 carved-out MCP merchant\(s\) probed, 0 with a blocker/);
    expect(scopeHead(wb)).not.toMatch(/NOT RUN/);
  });

  // Experience column stripped from every row ⇒ the header warns.
  test("the header warns when MCP membership could not be verified", async () => {
    const noExp = ROWS.map(({ Experience, ...rest }) => rest as Row);
    const wb    = XLSX.read(await buildOutputExcel(parse(noExp), PI, null, OOS), { type: "buffer" });
    expect(scopeHead(wb)).toMatch(/no Experience column, so MCP membership is UNVERIFIED/);
  });

  test("the Summary reports the sweep both ways and never prints 0 for 'not run'", async () => {
    const summaryOf = async (oos: PiRow[] | null) => {
      const wb = XLSX.read(await buildOutputExcel(parse(ROWS), PI, null, oos), { type: "buffer" });
      return aoaOf(wb, "Summary").map(r => r.map(String).join(" | ")).join("\n");
    };
    expect(await summaryOf(null)).toMatch(/sweep NOT RUN — UNKNOWN, not zero/);
    const ran = await summaryOf(OOS);
    expect(ran).toMatch(/OUT-OF-SCOPE rows on that sheet/);
    expect(ran).not.toMatch(/sweep NOT RUN/);
  });
});
