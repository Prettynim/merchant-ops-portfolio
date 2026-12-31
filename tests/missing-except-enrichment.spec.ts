/**
 * tests/missing-except-enrichment.spec.ts
 *
 * "need to figure if there is any missing steps except Enrichment; and if issue is from
 * Merchant side, then i need to moving to Blocked on Merchant." (2026-09-22, ops.)
 *
 * Two things drown that question out on a Merchant Testing worklist:
 *   1. ENRICHMENT — Missing before Live is by design, so it is on nearly every row.
 *   2. A step MISSING for the WHOLE FLEET. On the 2026-09-22 run `Entry Point Creation`
 *      and `Metadata Update` were MISSING for 1,267 of 1,267 merchants — including every
 *      Shipped one. That is a stale expectation in EXPECTED_STEPS, not 1,267 gaps.
 *
 * Fleet-wide is DERIVED PER RUN, never hardcoded, and always reported with its share.
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 *
 * Rule: OPERATING-RULES.md §4b "A step missing for the WHOLE FLEET is a stale expectation, not a
 * gap" (fleetWideMissingSteps ≥ FLEET_WIDE_MISSING_PCT of READ merchants;
 * missingStepsExcludingEnrichment = MISSING − enrichment − fleet-wide, undefined in ⇒ undefined
 * out) and "Move to Blocked on Merchant is only ever offered on a DETERMINED cause". Modules:
 * product-index.ts (the two functions) and mcp-validation.ts (Step Matrix `Missing excl.
 * Enrichment` columns, Summary per-state block, Merchant-Side Ingestion `Recommended State Change`).
 */

import { test, expect } from "@playwright/test";
import * as XLSX from "xlsx";
import { buildOutputExcel, categorize, type ParsedResult } from "../tools/modules/mcp-validation";
import { partSheet, mergedSheetOf } from "../tools/modules/mcp-validation";
import {
  fleetWideMissingSteps, missingStepsExcludingEnrichment,
  type PiRow, type StepGap, type StepIssue,
} from "../tools/modules/product-index";

type Row = Record<string, string>;

// Default row: in-scope Merchant Testing MCP Shopify merchant.
const row = (over: Partial<Row> & { AdID: string }): Row => ({
  Status: "Merchant Testing", Experience: "MCP", Platform: "Shopify",
  CosmosMetadata: '{"isEligible":"Eligible","clarityProjectId":"p1"}',
  SafetyCheckStatus: "Safe", EnrichmentStage2Status: "NotStarted",
  IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True",
  ...over,
});

// Runs the real categorizer (scope rules applied).
const parse = (rows: Row[]): ParsedResult =>
  categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });

// One StepGap (default MISSING); FAILED gets severity 1.
const gap = (step: string, kind: StepGap["kind"] = "missing"): StepGap => ({
  step, kind, kindLabel: kind, severity: kind === "failed" ? 1 : 2,
  status: "", elapsed: "N/A", detail: "", extra: false,
});

test.describe("fleetWideMissingSteps", () => {
  // Four read merchants: Metadata Update missing on all four (fleet-wide), the others on one each.
  const FLEET = [
    [gap("Metadata Update"), gap("Enrichment Pipeline")],
    [gap("Metadata Update"), gap("Client Configuration")],
    [gap("Metadata Update")],
    [gap("Metadata Update"), gap("Entry Point Creation")],
  ];

  test("a step missing for every merchant is fleet-wide, with its share", () => {
    const fw = fleetWideMissingSteps(FLEET);
    expect(fw.map(f => f.step)).toEqual(["Metadata Update"]);
    expect(fw[0].missing).toBe(4);
    expect(fw[0].scanned).toBe(4);
    expect(fw[0].pct).toBe(1);
  });

  test("a step missing for ONE merchant is that merchant's own gap", () => {
    const fw = fleetWideMissingSteps(FLEET).map(f => f.step);
    expect(fw).not.toContain("Client Configuration");
    expect(fw).not.toContain("Entry Point Creation");
  });

  test("a merchant whose step table could NOT be read is not counted either way", () => {
    // `undefined` = nothing was read. Counting it as "present" would drag a genuinely
    // fleet-wide step below the threshold; counting it as missing would invent evidence.
    const fw = fleetWideMissingSteps([[gap("Metadata Update")], undefined, undefined]);
    expect(fw[0].scanned).toBe(1);
    expect(fw[0].pct).toBe(1);
  });

  test("no merchants read at all ⇒ no claim", () => {
    expect(fleetWideMissingSteps([undefined, undefined])).toEqual([]);
  });

  // 99 of 100 merchants miss Metadata Update ⇒ still ≥ the 98% threshold, so one odd merchant does
  // not un-flag a fleet-wide step.
  test("the threshold tolerates a single unreadable outlier", () => {
    const many = Array.from({ length: 100 }, (_, i) =>
      i === 0 ? [gap("Search Configuration")] : [gap("Metadata Update")]);
    expect(fleetWideMissingSteps(many).map(f => f.step)).toEqual(["Metadata Update"]);
  });
});

// Filtering per merchant against a given fleet-wide set.
test.describe("missingStepsExcludingEnrichment", () => {
  const fleetWide = new Set(["Metadata Update"]);

  test("drops enrichment and fleet-wide, keeps the real gap", () => {
    const got = missingStepsExcludingEnrichment(
      [gap("Enrichment Pipeline"), gap("Metadata Update"), gap("Client Configuration")], fleetWide)!;
    expect(got.map(g => g.step)).toEqual(["Client Configuration"]);
  });

  test("a FAILED step is not a missing step — this answers 'what never ran'", () => {
    const got = missingStepsExcludingEnrichment([gap("Product Ingestion", "failed")], fleetWide)!;
    expect(got).toEqual([]);
  });

  test("no step table read ⇒ undefined, never an empty list", () => {
    // "No missing steps" would be a claim the data does not support.
    expect(missingStepsExcludingEnrichment(undefined, fleetWide)).toBeUndefined();
  });
});

// ── The workbook ─────────────────────────────────────────────────────────────

/** A Merchant Testing merchant with the step table the portal actually publishes. */
const pi = (adID: string, steps: Array<[string, string]>, failed: StepIssue[] = []): PiRow => ({
  adID, verdict: "pass", statusLabel: "Completed", errorDetails: "",
  failedSteps: failed, skippedSteps: [], missingRequired: [],
  allSteps: steps.map(([stepName, status]) => ({ stepName, status, elapsedSec: 1 })),
  readinessEnrichmentStatus: "", discussionRead: true,
} as PiRow);

// Every step the portal reports, minus the ones each merchant is missing.
// FULL = the 13 step rows a payload carries. Entry Point Creation and Metadata Update are
// deliberately absent: they are in EXPECTED_STEPS but in no payload, so they come out fleet-wide.
const FULL: Array<[string, string]> = [
  ["webhookRegistration", "Success"], ["productIngestion", "Success"], ["collectionIngestion", "Success"],
  ["milvusProductIndexCreation", "Success"], ["milvusCollectionIndexCreation", "Success"],
  ["searchConfiguration", "Success"], ["brandVoiceConfiguration", "Success"],
  ["shopPoliciesConfiguration", "Success"], ["clientConfiguration", "Success"],
  ["setConfigsOnCosmosDB", "Success"], ["enrichmentPipeline", "Success"],
  ["enrichmentCompletion", "Success"], ["enrichmentTriggerIndex", "Success"],
];
// FULL minus the named step rows ⇒ those steps read MISSING for that merchant.
const without = (drop: string[]): Array<[string, string]> => FULL.filter(([s]) => !drop.includes(s));

// Merchant Testing fixture: one merchant missing only an enrichment step, one with a real gap.
test.describe("the Merchant Testing worklist", () => {
  // Entry Point Creation + Metadata Update are in EXPECTED_STEPS but in NO payload — the
  // fleet-wide case, on every merchant here.
  const ROWS = [row({ AdID: "mt-enr-only" }), row({ AdID: "mt-real-gap" })];
  const PI = [
    pi("mt-enr-only", without(["enrichmentCompletion"])),          // enrichment only
    pi("mt-real-gap", without(["clientConfiguration"])),           // a REAL missing step
  ];

  // Builds the workbook; aoaOf reads a sheet (or merged-sheet part) as rows of cells.
  const build = async () => XLSX.read(await buildOutputExcel(parse(ROWS), PI, null), { type: "buffer" });
  const aoaOf = (wb: XLSX.WorkBook, n: string) =>
    XLSX.utils.sheet_to_json(partSheet(wb, n), { header: 1 }) as (string | number)[][];

  // The Merchant Testing worklist is Step Matrix filtered to State = Merchant Testing since
  // 2026-12-02 ("Merchant Testing - Onb Errors" duplicated it and was retired).
  test("Step Matrix answers 'anything missing except enrichment?' per merchant", async () => {
    const aoa  = aoaOf(await build(), "Step Matrix");
    const head = aoa[0].map(String);
    const iN   = head.indexOf("Missing excl. Enrichment");
    const iNam = head.indexOf("Missing excl. Enrichment (named)");
    expect(iN).toBeGreaterThan(-1);
    const byAd = new Map(aoa.slice(1).map(r => [String(r[0]), r]));

    const real = byAd.get("mt-real-gap")!;
    expect(Number(real[iN])).toBe(1);
    expect(String(real[iNam])).toContain("Client Configuration");

    // The enrichment-only merchant is on the sheet but answers ZERO here —
    // enrichment Missing before Live is by design, and the fleet-wide pair does not count.
    const enr = byAd.get("mt-enr-only")!;
    expect(Number(enr[iN])).toBe(0);
    expect(String(enr[iNam])).toBe("");
  });

  // Sort: non-zero `Missing excl. Enrichment` rows first.
  test("the merchant with a real missing step sorts to the top", async () => {
    const aoa = aoaOf(await build(), "Step Matrix");
    expect(String(aoa[1][0])).toBe("mt-real-gap");
  });

  // Summary: the fleet-wide step with its share (2/2, 100%), then a per-state line and the named step.
  test("the Summary names the fleet-wide steps with their share, and counts the real ones", async () => {
    const sum = aoaOf(await build(), "Summary").map(r => [String(r[0] ?? ""), String(r[1] ?? "")] as [string, string]);
    const text = sum.map(r => r.join(" | ")).join("\n");
    expect(text).toMatch(/Steps MISSING for \(almost\) EVERY merchant/);
    // Entry Point Creation / Metadata Update are in no payload here → fleet-wide at 100%.
    expect(text).toMatch(/Metadata Update \| 2 \/ 2 {2}\(100%\)/);
    // Reported PER STATE (2026-09-23) — Processing and Shipped are answered the same way
    // Merchant Testing is, so the block names the state and its count on one line.
    const line = sum.find(([k]) => k.startsWith("  Merchant Testing — "))!;
    expect(line[0]).toMatch(/1 of 2 merchant\(s\)/);
    expect(line[1]).toBe("1");
    expect(sum.some(([k]) => k.trim() === "↳ Client Configuration")).toBe(true);
  });
});

// ── Every state, not just Merchant Testing ───────────────────────────────────
//
// 2026-09-23, ops: "Do we track the Processing Missing Steps as well?" — the per-merchant
// answer lives on the Step Matrix, which spans every in-scope state, so Processing and
// Shipped are answered exactly the way Merchant Testing is.

// Same column for Processing and Shipped; Shipped Client Configuration is a real gap too.
test.describe("Processing and Shipped are tracked the same way", () => {
  const ROWS = [
    row({ AdID: "proc-gap", Status: "Processing" }),
    row({ AdID: "ship-gap", Status: "Shipped" }),
    row({ AdID: "mt-enr", Status: "Merchant Testing" }),
  ];
  const PI = [
    pi("proc-gap", without(["searchConfiguration"])),
    pi("ship-gap", without(["clientConfiguration"])),
    pi("mt-enr", without(["enrichmentCompletion"])),
  ];

  // Builds once and returns the Step Matrix rows, its header and the workbook.
  const matrix = async () => {
    const wb  = XLSX.read(await buildOutputExcel(parse(ROWS), PI, null), { type: "buffer" });
    const aoa = XLSX.utils.sheet_to_json(partSheet(wb, "Step Matrix"), { header: 1 }) as (string | number)[][];
    const head = aoa[0].map(String);
    return { aoa, head, wb };
  };

  test("the Step Matrix carries the same answer for every state", async () => {
    const { aoa, head } = await matrix();
    const iN = head.indexOf("Missing excl. Enrichment");
    const iNam = head.indexOf("Missing excl. Enrichment (named)");
    expect(iN).toBeGreaterThan(-1);
    const byAd = new Map(aoa.slice(1).map(r => [String(r[0]), r]));
    expect(Number(byAd.get("proc-gap")![iN]), "Processing is tracked").toBe(1);
    expect(String(byAd.get("proc-gap")![iNam])).toContain("Search Configuration");
    expect(Number(byAd.get("ship-gap")![iN]), "Shipped too").toBe(1);
    expect(Number(byAd.get("mt-enr")![iN]), "enrichment-only answers zero").toBe(0);
  });

  test("those merchants sort to the top of the grid", async () => {
    const { aoa } = await matrix();
    expect([String(aoa[1][0]), String(aoa[2][0])].sort()).toEqual(["proc-gap", "ship-gap"]);
  });

  test("the Summary breaks the count down BY STATE", async () => {
    const { wb } = await matrix();
    const sum = (XLSX.utils.sheet_to_json(partSheet(wb, "Summary"), { header: 1 }) as (string | number)[][])
      .map(r => [String(r[0] ?? ""), String(r[1] ?? "")] as [string, string]);
    for (const st of ["Processing", "Shipped", "Merchant Testing"]) {
      const line = sum.find(([k]) => k.startsWith(`  ${st} — `));
      expect(line, `"${st}" must have its own line`).toBeTruthy();
    }
    expect(sum.find(([k]) => k.startsWith("  Processing — "))![1]).toBe("1");
    expect(sum.find(([k]) => k.startsWith("  Merchant Testing — "))![1]).toBe("0");
  });
});

// ── "Move to Blocked on Merchant" ────────────────────────────────────────────

// `Recommended State Change` on Merchant-Side Ingestion: MOVE only for a determined cause on a
// P1–P3 merchant; undetermined (empty catalogue, `no_products`) ⇒ Confirm first; already
// Blocked on Merchant ⇒ says so.
test.describe("the state-change recommendation", () => {
  // A failed productIngestion PiRow with the given error.
  const woo = (adID: string, err: string): PiRow => ({
    adID, verdict: "failed", statusLabel: "Blocked on ProductIngestion", errorDetails: "",
    failedSteps: [{ stepName: "productIngestion", status: "Failed", errorMessage: err } as StepIssue],
    skippedSteps: [], missingRequired: [], allSteps: [],
    readinessEnrichmentStatus: "", discussionRead: true,
  } as PiRow);

  // DETERMINED = WooCommerce REST route 404 (rest_route); UNDETERMINED = the portal's empty-catalogue
  // sentence (§1 no_products — two possible causes, neither chosen).
  const DETERMINED = "Failed to fetch products from WooCommerce API: Request failed with status code NotFound";
  const UNDETERMINED = "No products were uploaded for advertiser sample-store.example (processed 0). " +
    "Verify the store has ACTIVE products published to the sales channel used by the app.";

  // Map adID → Recommended State Change cell.
  const recOf = async (rows: Row[], pi: PiRow[]) => {
    const wb  = XLSX.read(await buildOutputExcel(parse(rows), pi, null), { type: "buffer" });
    const aoa = XLSX.utils.sheet_to_json(partSheet(wb, "Merchant-Side Ingestion"), { header: 1 }) as (string | number)[][];
    const i   = aoa[0].map(String).indexOf("Recommended State Change");
    return new Map(aoa.slice(1).map(r => [String(r[0]), String(r[i])]));
  };

  test("a DETERMINED merchant-side cause on a Merchant Testing merchant says MOVE", async () => {
    const rec = await recOf([row({ AdID: "mt-woo" })], [woo("mt-woo", DETERMINED)]);
    expect(rec.get("mt-woo")).toMatch(/^MOVE to Blocked on Merchant/);
  });

  test("an UNDETERMINED cause never says move — investigate first", async () => {
    const rec = await recOf([row({ AdID: "mt-empty" })], [woo("mt-empty", UNDETERMINED)]);
    expect(rec.get("mt-empty")).toMatch(/^Confirm first/);
  });

  test("a merchant already in Blocked on Merchant says so instead", async () => {
    const rows = [row({ AdID: "already", Status: "Blocked on Merchant" })];
    // A carved-out state only reaches this sheet through the opt-in probe.
    const wb  = XLSX.read(await buildOutputExcel(parse(rows), [], null, [woo("already", DETERMINED)]), { type: "buffer" });
    const aoa = XLSX.utils.sheet_to_json(partSheet(wb, "Merchant-Side Ingestion"), { header: 1 }) as (string | number)[][];
    const i   = aoa[0].map(String).indexOf("Recommended State Change");
    const r   = aoa.slice(1).find(x => String(x[0]) === "already")!;
    expect(String(r[i])).toBe("Already Blocked on Merchant");
  });
});
