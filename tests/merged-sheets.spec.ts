/**
 * tests/merged-sheets.spec.ts
 *
 * "combine the multiple sheets if that is relative, so we can have less sheets" and "easily
 * check if onboarding message appeared as partial onboarding … only Partial or In Progress"
 * (2026-10-20, ops).
 *
 * Pinned: every MERGED_SHEETS part is gone as a tab and present as a `Kind`; the merged sheet
 * carries every part's columns (nothing deleted); the guide lists every Kind with its rows,
 * 0 included; `readSheetPart` gives the old sheet back exactly; and the Partial / In Progress
 * list takes only the portal's not-finished verdict — never Fully Onboarded, never UNKNOWN.
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 *
 * Rule: OPERATING-RULES.md §8 "Related sheets are MERGED, never dropped" (MERGED_SHEETS,
 * mergeWorkbookSheets, readSheetPart in mcp-validation.ts), "one row per merchant where the parts
 * overlap" (2026-12-07), "a part with ZERO rows has its own FOCUS columns hidden", and §2's
 * `JS Unknown` sheet (G5, 2026-12-07). onboardingProgress lives in product-index.ts.
 */

import { test, expect } from "@playwright/test";
import * as XLSX from "xlsx";
import { buildOutputExcel, categorize, MERGED_SHEETS, readSheetPart, type ParsedResult } from "../tools/modules/mcp-validation";
import { onboardingProgress, type PiRow, type StepIssue } from "../tools/modules/product-index";

type Row = Record<string, string>;
// Default row: in-scope Processing MCP Shopify merchant.
const row = (over: Partial<Row> & { AdID: string }): Row => ({
  Status: "Processing", Experience: "MCP", Platform: "Shopify",
  CosmosMetadata: '{"isEligible":"Eligible","clarityProjectId":"p1"}',
  SafetyCheckStatus: "Safe", EnrichmentStage2Status: "",
  IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True",
  ...over,
});
// Runs the real categorizer (scope rules applied).
const parse = (rows: Row[]): ParsedResult =>
  categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });
// Default PiRow: clean, Discussion read, test Not Run; no onboardingFully flag (UNKNOWN).
const pi = (adID: string, over: Partial<PiRow> = {}): PiRow => ({
  adID, verdict: "pass", statusLabel: "Completed", errorDetails: "",
  failedSteps: [] as StepIssue[], skippedSteps: [], missingRequired: [], allSteps: [],
  discussionRead: true, testStatus: "not_run",
  ...over,
} as PiRow);

// Fixture: Partial (with a failed step, so also on Onboarding Failures), In Progress (missing
// step), Fully Onboarded, and one with no onboarding verdict at all (UNKNOWN).
const ROWS = [row({ AdID: "sample-store.example" }), row({ AdID: "sample-store.example", Status: "Merchant Testing" }),
              row({ AdID: "sample-store.example" }), row({ AdID: "sample-store.example" })];
const PI = [
  pi("sample-store.example", { onboardingFully: false, onboardingStatusDetail: "status: Partially Onboarded",
    failedSteps: [{ stepName: "Product Ingestion", status: "Failed", errorMessage: "Shopify returned 500" } as StepIssue] }),
  pi("sample-store.example", { onboardingFully: false, onboardingStatusDetail: "status: In Progress", missingRequired: ["Webhook Registration"] }),
  pi("sample-store.example", { onboardingFully: true, onboardingStatusDetail: "Fully Onboarded" }),
  pi("sample-store.example"),
];
// The full workbook for ROWS / PI.
const build = async () => XLSX.read(await buildOutputExcel(parse(ROWS), PI, null), { type: "buffer" });

// Only the portal's not-finished verdict counts; Fully Onboarded and UNKNOWN return undefined.
test.describe("onboardingProgress", () => {
  test("Partial · In Progress · never Fully Onboarded or UNKNOWN", () => {
    expect(onboardingProgress(PI[0])).toBe("Partial");
    expect(onboardingProgress(PI[1])).toBe("In Progress");
    expect(onboardingProgress(PI[2])).toBeUndefined();
    expect(onboardingProgress(PI[3])).toBeUndefined();
    expect(onboardingProgress(undefined)).toBeUndefined();
  });
});

test.describe("merged sheets", () => {
  // Structure: parts are not tabs, merged sheets start with Kind, no "~" staging sheet left behind.
  test("no part is its own tab any more; every merged sheet leads with Kind · adID", async () => {
    const wb = await build();
    for (const [merged, parts] of Object.entries(MERGED_SHEETS)) {
      for (const p of parts) if (p !== merged) expect(wb.SheetNames, p).not.toContain(p);
      if (!wb.Sheets[merged]) continue;
      const head = XLSX.utils.sheet_to_json<string[]>(wb.Sheets[merged], { header: 1 })[0];
      expect(head[0]).toBe("Kind");
    }
    expect(wb.SheetNames.some(n => n.startsWith("~")), "no staging placeholder leaks").toBe(false);
  });

  // readSheetPart returns the old sheet's header and rows; "Look At First" names the earliest
  // FAILED step, else the first MISSING one.
  test("the Partial / In Progress list: the portal's message, verbatim, and where to start", async () => {
    const part = readSheetPart(await build(), "Onboarding Partial / In Progress");
    const [head, ...rows] = part;
    const col = (n: string) => head.indexOf(n);
    expect(rows.map(r => r[0]).sort()).toEqual(["sample-store.example", "sample-store.example"]);
    const p = rows.find(r => r[0] === "sample-store.example")!;
    expect(p[col("Onboarding Status (portal)")]).toBe("Partial");
    expect(p[col("Portal Message (verbatim)")]).toContain("Partially Onboarded");
    expect(p[col("Look At First")]).toBe("FAILED: Product Ingestion");
    expect(p[col("Error (verbatim)")]).toBe("Shopify returned 500");
    const ip = rows.find(r => r[0] === "sample-store.example")!;
    expect(ip[col("Onboarding Status (portal)")]).toBe("In Progress");
    expect(ip[col("Look At First")]).toBe("MISSING: Webhook Registration");
  });

  // partial is on both Onboarding parts ⇒ folded into one row whose Kind names both.
  test("a merchant on Partial / In Progress AND Onboarding Failures is ONE row (2026-12-07)", async () => {
    const wb = await build();
    const merged = XLSX.utils.sheet_to_json<Record<string, string>>(wb.Sheets["Onboarding Failures"]);
    const mine = merged.filter(r => r.adID === "sample-store.example");
    expect(mine, "no duplicate row").toHaveLength(1);
    expect(mine[0].Kind).toBe("Onboarding Partial / In Progress + Onboarding Failures");
    expect(mine[0]["Look At First"]).toBe("FAILED: Product Ingestion");      // Partial part's column
    // …and each part still reads back with the merchant on it.
    expect(readSheetPart(wb, "Onboarding Failures").slice(1).map(r => r[0])).toContain("sample-store.example");
    expect(readSheetPart(wb, "Onboarding Partial / In Progress").slice(1).map(r => r[0])).toContain("sample-store.example");
  });

  test("an EMPTY part's columns are hidden, and its 'why empty' sentence is in the guide, not a header (2026-12-07)", async () => {
    // No probe ran (null) ⇒ Store Unavailable (Confirmed) has 0 rows.
    // cellStyles:true is needed to read `!cols[].hidden` back from the buffer.
    const wb = XLSX.read(await buildOutputExcel(parse(ROWS), PI, null), { type: "buffer", cellStyles: true });
    const ws = wb.Sheets["Merchant-Side Ingestion"];
    const head = XLSX.utils.sheet_to_json<string[]>(ws, { header: 1 })[0].map(String);
    const move = head.findIndex(h => h.startsWith("Move?"));
    expect(move).toBeGreaterThanOrEqual(0);
    expect(head[move]).toBe("Move? — NOT PROBED (UNKNOWN)");                 // a tag, not a paragraph
    expect(ws["!cols"]?.[move]?.hidden, "empty part ⇒ its column is hidden").toBe(true);
    expect(ws["!cols"]?.[head.indexOf("adID")]?.hidden ?? false).toBe(false); // identity never hidden
    const vs = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets["Visual Summary"], { header: 1 }).map(r => (r ?? []).map(String));
    const at = vs.findIndex(r => (r[0] ?? "").includes("↳ Kind = Store Unavailable (Confirmed)"));
    expect(vs[at][1]).toBe("0");
    expect(vs[at + 1][0]).toContain("NOT PROBED — the storefront probe is opt-in");
  });

  // WHERE TO LOOK lists every Kind with its count, including the zero-row ones.
  test("the guide lists every Kind with its rows — an empty part still says 0", async () => {
    const wb = await build();
    const vs = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets["Visual Summary"], { header: 1 }).map(r => (r ?? []).map(String));
    const kinds = vs.filter(r => (r[0] ?? "").trim().startsWith("↳ Kind = "));
    expect(kinds.some(r => r[0].includes("Onboarding Partial / In Progress") && r[1] === "2")).toBe(true);
    expect(kinds.some(r => r[1] === "0"), "a zero-row Kind is still listed").toBe(true);
  });
});

// ── G5 — one JS-unknown worklist (2026-12-07, §4.5) ─────────────────────────────

// JS Unknown: only blank / "Unknown" IsJSEnabled is listed; True and False are answers.
test.describe("JS Unknown sheet", () => {
  const JS_ROWS = [row({ AdID: "sample-store.example", IsJSEnabled: "" }), row({ AdID: "sample-store.example", IsJSEnabled: "Unknown" }),
                   row({ AdID: "sample-store.example", IsJSEnabled: "True" }), row({ AdID: "sample-store.example", IsJSEnabled: "False" })];
  const JS_PI = [pi("sample-store.example"), pi("sample-store.example"), pi("sample-store.example"), pi("sample-store.example")];

  test("only a blank / Unknown flag is listed — true and false are verdicts, not unknowns", async () => {
    const wb = XLSX.read(await buildOutputExcel(parse(JS_ROWS), JS_PI, null), { type: "buffer" });
    const rows = XLSX.utils.sheet_to_json<Record<string, string>>(XLSX.utils.aoa_to_sheet(readSheetPart(wb, "JS Unknown")));
    expect(rows.map(r => r.adID).sort()).toEqual(["sample-store.example", "sample-store.example"]);
    const u = rows.find(r => r.adID === "sample-store.example")!;
    expect(u["IsJSEnabled (portal)"]).toBe("Unknown — UNKNOWN");
    expect(u["Latest Ingestion Step"]).toBe("none — no ingestion error");
    expect(u["Recommended Move"]).toMatch(/Check JS by hand/);
  });

  // 2026-12-11, ops: "for JS Unknown we need Product Ingestion — any blocked reason — and maybe the
  // webhooks are not registered correctly". Step status and webhook state per row; a blocked one is
  // COUNTED by reason in the footer, its adID stays on Merchant-Side Ingestion (§2).
  test("Product Ingestion step status, webhooks and blocked reasons (counted) are on the sheet", async () => {
    const rows2 = [row({ AdID: "sample-store.example", IsJSEnabled: "" }), row({ AdID: "sample-store.example", IsJSEnabled: "" }),
                   row({ AdID: "sample-store.example", IsJSEnabled: "" })];
    const pi2 = [
      pi("sample-store.example", { allSteps: [{ stepName: "ProductIngestion", status: "Success", errorMessage: "" }] as StepIssue[],
        webhookVerdict: "missing", webhookDetail: "3 missing: orders/create, products/update, app/uninstalled" } as Partial<PiRow>),
      pi("sample-store.example", { allSteps: [{ stepName: "CollectionIngestion", status: "Success", errorMessage: "" }] as StepIssue[],
        webhookVerdict: "registered" } as Partial<PiRow>),
      pi("sample-store.example", { verdict: "not_reached",
        failedSteps: [{ stepName: "ProductIngestion", status: "Failed", errorMessage: "Account suspended. This account has been suspended." }] as StepIssue[] }),
    ];
    const wb = XLSX.read(await buildOutputExcel(parse(rows2), pi2, null), { type: "buffer" });
    const aoa = XLSX.utils.sheet_to_json<string[]>(XLSX.utils.aoa_to_sheet(readSheetPart(wb, "JS Unknown")), { header: 1, defval: "" });
    const head = aoa[0];
    const col = (ad: string, h: string) => aoa.find(r => r[0] === ad)![head.indexOf(h)];
    expect(col("sample-store.example", "Product Ingestion (step status)")).toBe("Success");
    expect(col("sample-store.example", "Webhooks")).toMatch(/^NOT REGISTERED — 3 missing/);
    expect(col("sample-store.example", "Product Ingestion (step status)")).toBe("MISSING — no Product Ingestion row");
    expect(col("sample-store.example", "Webhooks")).toBe("Registered");
    const ads = aoa.map(r => r[0]);
    expect(ads).not.toContain("sample-store.example");
    expect(ads.some(a => /^\(\+1 merchant-side blocked/.test(a))).toBe(true);
    expect(ads.find(a => /↳ 1 × /.test(a))).toMatch(/↳ 1 × .*suspend/i);
  });

  // No PiRows (index produced nothing) ⇒ every row's move is UNKNOWN — not indexed.
  test("not indexed is UNKNOWN, never a move", async () => {
    const wb = XLSX.read(await buildOutputExcel(parse(JS_ROWS), [], null), { type: "buffer" });
    const rows = XLSX.utils.sheet_to_json<Record<string, string>>(XLSX.utils.aoa_to_sheet(readSheetPart(wb, "JS Unknown")));
    expect(rows.every(r => /^UNKNOWN — not indexed/.test(r["Recommended Move"]))).toBe(true);
  });
});
