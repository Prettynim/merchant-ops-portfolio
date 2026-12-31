/**
 * tests/not-eligible-safe.spec.ts
 *
 * "Which merchants appear Not Eligible, but are Safe and Cosmos shows Onboarded or
 * Onboarding? I need these for MCP / Merchant+Processing / Waitlisted." (2026-11-04, ops.)
 *
 * Pinned here:
 *   1. isEligible ≠ Eligible AND Safe AND Cosmos status Onboarded/Onboarding ⇒ listed,
 *      in EVERY state (Waitlisted has no eligibility gate, so `notEligible` alone misses it);
 *   2. Safe includes an ATS-override clearance; an unreadable override is never Safe;
 *   3. eligibility UNKNOWN is counted, never listed;
 *   4. the sheet is written in both workbooks, even when empty.
 *
 * Pure logic. Run with: npm run test:unit
 */

// Pins: OPERATING-RULES.md §7e ('Not Eligible - Safe Onboarded' bullet) and §2 (isEligible is a
// STRING: Eligible / InProgress / NotEligible). Module: mcp-validation.ts
// (notEligibleSafeOnboardedRows + the sheet in both workbooks). Why: a stale eligibility flag on
// a safe, Cosmos-onboarded merchant keeps it off every work sheet; this sheet surfaces them.
import { test, expect } from "@playwright/test";
import * as XLSX from "xlsx";
import { buildOutputExcel, categorize, notEligibleSafeOnboardedRows, LIVE_DATASETS } from "../tools/modules/mcp-validation";

type Row = Record<string, string>;

// Fixture: a well-formed ATS safety override object (CosmosMetadata.safetyOverride); fake author.
const OV = { by: "x@.com", at: "2026-09-02T22:46:04+00:00", reason: "Re-run was safe",
             reasonCode: "FALSE_POSITIVE_CONFIRMED", overrideId: "csb-1" };
const cosmos = (o: Record<string, unknown>) => JSON.stringify(o);
// Default row is already a HIT: Not Eligible + Safe + Cosmos Onboarded. Overrides break one leg.
const row = (over: Partial<Row> & { AdID: string }): Row => ({
  Status: "Processing", Experience: "MCP", Platform: "Shopify",
  CosmosMetadata: cosmos({ isEligible: "NotEligible", status: "Onboarded" }), SafetyCheckStatus: "Safe",
  EnrichmentStage2Status: "NotStarted", IsBrandVoiceEnabled: "", IsClientConfigEnabled: "",
  ...over,
});
const parse = (rows: Row[]) => categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });

// One merchant per branch: hit (default) · Waitlisted+Onboarding (no eligibility gate there) ·
// InProgress · Unsafe+ATS override (counts as Safe) · plain Unsafe · non-Safe verdict ·
// Cosmos Offboarded · Eligible (not stale) · isEligible absent (UNKNOWN: counted, not listed).
const ROWS: Row[] = [
  row({ AdID: "sample-store.example" }),
  row({ AdID: "sample-store.example", Status: "Waitlisted", CosmosMetadata: cosmos({ isEligible: "NotEligible", status: "Onboarding" }) }),
  row({ AdID: "sample-store.example", CosmosMetadata: cosmos({ isEligible: "InProgress", status: "Onboarded" }) }),
  row({ AdID: "sample-store.example", SafetyCheckStatus: "Unsafe", CosmosMetadata: cosmos({ isEligible: "NotEligible", status: "Onboarded", safetyOverride: OV }) }),
  row({ AdID: "sample-store.example", SafetyCheckStatus: "Unsafe" }),
  row({ AdID: "sample-store.example", SafetyCheckStatus: "SitescrapeFailed" }),
  row({ AdID: "sample-store.example", CosmosMetadata: cosmos({ isEligible: "NotEligible", status: "Offboarded" }) }),
  row({ AdID: "sample-store.example", CosmosMetadata: cosmos({ isEligible: "Eligible", status: "Onboarded" }) }),
  row({ AdID: "sample-store.example", CosmosMetadata: cosmos({ status: "Onboarded" }) }),
];

// Scenario: the stale-eligibility lister over the mixed fixture. Guards: Waitlisted merchants
// being missed (they never hit the notEligible gate) and UNKNOWN eligibility being listed.
test.describe("Not Eligible · Safe · Cosmos Onboarded", () => {
  // Exact list and order (Not Eligible before In Progress); ATS-cleared shows the portal label.
  test("lists exactly the stale-eligibility merchants, every state, Not Eligible first", () => {
    const rep = notEligibleSafeOnboardedRows(parse(ROWS));
    expect(rep.rows.map(r => r.adID)).toEqual(["sample-store.example", "sample-store.example", "sample-store.example", "sample-store.example"]);
    expect(rep.rows.find(r => r.adID === "sample-store.example")!.portalShows).toBe("Cleared (ATS override)");
    expect(rep.rows.find(r => r.adID === "sample-store.example")!.cosmosStatus).toBe("Onboarding");
    expect(rep.eligibilityUnknown, "absent isEligible is counted, never listed").toBe(1);
  });

  // No CosmosMetadata column at all => the sheet cannot judge anyone: empty list + flag, not 'none'.
  test("no CosmosMetadata column ⇒ UNKNOWN, nobody listed", () => {
    const rep = notEligibleSafeOnboardedRows(parse(ROWS.map(({ CosmosMetadata, ...r }) => r as Row)));
    expect(rep.noCosmosColumn).toBe(true);
    expect(rep.rows).toEqual([]);
  });

  // The sheet exists in the full AND the retrigger-only (Waitlisted) workbook, with a 0-count
  // title when empty — 'no rows' must read as nothing matched, not 'not run' (§8).
  test("written in the full workbook and the retrigger-only workbook, even when empty", async () => {
    const full = XLSX.read(await buildOutputExcel(parse(ROWS), null), { type: "buffer" });
    const aoa = XLSX.utils.sheet_to_json<unknown[]>(full.Sheets["Not Eligible - Safe Onboarded"], { header: 1 });
    expect(aoa.slice(3).map(r => String(r[0]))).toContain("sample-store.example");

    const empty = XLSX.read(await buildOutputExcel(parse([row({ AdID: "sample-store.example", SafetyCheckStatus: "Unsafe" })]), null), { type: "buffer" });
    expect(String(XLSX.utils.sheet_to_json<unknown[]>(empty.Sheets["Not Eligible - Safe Onboarded"], { header: 1 })[0][0])).toMatch(/— 0 Not Eligible/);

    const ds = LIVE_DATASETS.waitlisted_retrigger;
    const wl = categorize(ROWS.map(r => ({ ...r, Status: "Waitlisted" })), {
      sheetName: "Index", sheetNames: ["Index"], reupload: false,
      population: ds.population, datasetLabel: ds.label, retriggerStates: ds.statuses,
    });
    const ro = XLSX.read(await buildOutputExcel(wl, null), { type: "buffer" });
    expect(ro.SheetNames).not.toContain("Index");   // really the retrigger-only workbook
    const roAoa = XLSX.utils.sheet_to_json<unknown[]>(ro.Sheets["Not Eligible - Safe Onboarded"], { header: 1 });
    expect(roAoa.slice(3).map(r => String(r[0]))).toContain("sample-store.example");
  });
});

// 2026-12-11, ops: "for Not Eligible we want to check against LIVE merchants — not Blocked ones".
test("Blocked on Merchant / Safety are counted, never listed — on both Not Eligible sheets", async () => {
  const P = parse([
    row({ AdID: "sample-store.example" }),
    row({ AdID: "sample-store.example", Status: "Blocked on Merchant" }),
    row({ AdID: "sample-store.example", Status: "Blocked on Safety" }),
  ]);
  const rep = notEligibleSafeOnboardedRows(P);
  expect(rep.rows.map(r => r.adID)).toEqual(["sample-store.example"]);
  expect(rep.blocked).toBe(2);
  const wb = XLSX.read(await buildOutputExcel(P, null), { type: "buffer" });
  const nes = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets["Not Eligible - Safe Onboarded"], { header: 1 });
  expect(String(nes[0][0])).toMatch(/2 in Blocked on Merchant \/ Safety \(counted, not listed/);
  const oos = XLSX.utils.sheet_to_json<Record<string, string>>(wb.Sheets["Not Eligible (Out of Scope)"], { defval: "" });
  expect(oos.map(r => r.adID)).toEqual(["sample-store.example"]);
  const sum = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets["Summary"], { header: 1 });
  const line = sum.find(r => String(r[0]).includes("of which in Blocked on Merchant / Safety"));
  expect(line?.[1]).toBe(2);
});
