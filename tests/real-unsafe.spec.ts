/**
 * tests/real-unsafe.spec.ts
 *
 * "MerchantPortal export shows Unsafe, but MerchantPortal is actually Safety Check: Cleared (ATS
 * override). I need the REAL unsafe list — not ATS-overridden yet, outside Blocked on
 * Safety." (2026-10-23, ops.)
 *
 * The portal's chip is `CosmosMetadata.safetyOverride` (a plain object) and it WINS over
 * `safetyCheckStatus`, which the brands export prints verbatim. Pinned here:
 *
 *   1. `safetyOverrideOf` answers found / none / UNKNOWN exactly as the portal tests it;
 *   2. `realUnsafeKind`: Unsafe + no override + not Blocked on Safety ⇒ real; an unreadable
 *      blob is its own UNKNOWN kind, never real unsafe;
 *   3. the export's safety gate KEEPS an override-cleared merchant in scope;
 *   4. `Real Unsafe` scans every state, written even when empty;
 *   5. the per-population snapshot folder: an own-baseline population never reads MCP's
 *      yesterday, and NEW / GONE are UNKNOWN (null) without a baseline — never 0.
 *
 * Pure logic + a throwaway snapshot folder. Run with: npm run test:unit
 */

// Pins: OPERATING-RULES.md §7e (Safety — the ATS override and the REAL unsafe list) and §7f
// (own-baseline populations). Modules: product-index.ts (safetyOverrideOf, portalSafetyLabel,
// realUnsafeKind), mcp-validation.ts (realUnsafeRows, Real Unsafe sheet, safety gate),
// index-snapshot.ts (withSnapshotNs, unsafeDelta). Writes a throwaway snapshot folder and removes it.
import { test, expect } from "@playwright/test";
import * as fs from "fs";
import * as path from "path";
import { DATA_DIR } from "../tools/modules/shared";
import * as XLSX from "xlsx";
import { safetyOverrideOf, portalSafetyLabel, realUnsafeKind } from "../tools/modules/product-index";
import { buildOutputExcel, categorize, realUnsafeRows, LIVE_DATASETS } from "../tools/modules/mcp-validation";
import { withSnapshotNs, snapshotIndexRoster, unsafeDelta, readUnsafeSnapshot } from "../tools/modules/index-snapshot";

type Row = Record<string, string>;

// Fixture: a well-formed ATS override object, the shape the portal bundle reads; fake author.
const OV = { by: "x@.com", at: "2026-09-02T22:46:04+00:00", reason: "Re-run was safe",
             reasonCode: "FALSE_POSITIVE_CONFIRMED", overrideId: "csb-1" };
const cosmos = (extra: Record<string, unknown> = {}) => JSON.stringify({ isEligible: "Eligible", ...extra });
// Default row: in-scope Processing MCP, Safe, Eligible. Tests set SafetyCheckStatus/Status.
const row = (over: Partial<Row> & { AdID: string }): Row => ({
  Status: "Processing", Experience: "MCP", Platform: "Shopify",
  CosmosMetadata: cosmos(), SafetyCheckStatus: "Safe", EnrichmentStage2Status: "NotStarted",
  IsBrandVoiceEnabled: "", IsClientConfigEnabled: "",
  ...over,
});
const parse = (rows: Row[]) => categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });

// Scenario: the override detector mirrors the portal: object => found, anything else => none,
// no/unparseable blob => UNKNOWN. Guards: an unreadable blob read as 'not cleared'.
test.describe("safetyOverrideOf — the portal's own test", () => {
  test("an object is an override; its fields are read verbatim", () => {
    const o = safetyOverrideOf(cosmos({ safetyOverride: OV }));
    expect(o.state).toBe("found");
    expect(o.reasonCode).toBe("FALSE_POSITIVE_CONFIRMED");
    expect(o.overrideId).toBe("csb-1");
  });
  test("absent / null / array / string ⇒ none (the portal shows the automated verdict)", () => {
    for (const v of [undefined, null, [], "yes"]) {
      expect(safetyOverrideOf(cosmos(v === undefined ? {} : { safetyOverride: v })).state, String(v)).toBe("none");
    }
  });
  test("no blob / unparseable blob ⇒ UNKNOWN, never 'not cleared'", () => {
    for (const c of ["", "{oops", undefined, null]) expect(safetyOverrideOf(c).state).toBe("unknown");
  });
  test("the label follows the portal's branches", () => {
    expect(portalSafetyLabel("Unsafe", safetyOverrideOf(cosmos({ safetyOverride: OV })))).toBe("Cleared (ATS override)");
    expect(portalSafetyLabel("Unsafe", safetyOverrideOf(cosmos()))).toBe("Unsafe");
    expect(portalSafetyLabel("", safetyOverrideOf(cosmos()))).toBe("Not Run");
  });
});

// Scenario: the per-merchant real-unsafe verdict. Guards: Blocked on Safety merchants being
// listed, and an unreadable override counted as real unsafe.
test.describe("realUnsafeKind", () => {
  test("Unsafe, no override, outside Blocked on Safety ⇒ real", () => {
    expect(realUnsafeKind("Waitlisted", "Unsafe", cosmos())).toBe("real_unsafe");
  });
  test("an override clears it; Blocked on Safety is not listed; a non-Unsafe verdict is not unsafe", () => {
    expect(realUnsafeKind("Processing", "Unsafe", cosmos({ safetyOverride: OV }))).toBe("ats_cleared");
    expect(realUnsafeKind("Blocked on Safety", "Unsafe", cosmos())).toBeNull();
    expect(realUnsafeKind("Processing", "Inconclusive", cosmos())).toBeNull();
  });
  test("an unreadable override is its own UNKNOWN kind", () => {
    expect(realUnsafeKind("Processing", "Unsafe", "{oops")).toBe("override_unknown");
  });
});

// Scenario: the workbook. Fixture: real (Processing) · ATS-cleared · parked in Blocked on Safety
// · real in Waitlisted (out of scope but still listed) · a Safe control.
test.describe("the export", () => {
  const ROWS = [
    row({ AdID: "sample-store.example", SafetyCheckStatus: "Unsafe" }),
    row({ AdID: "sample-store.example", SafetyCheckStatus: "Unsafe", CosmosMetadata: cosmos({ safetyOverride: OV }) }),
    row({ AdID: "sample-store.example", SafetyCheckStatus: "Unsafe", Status: "Blocked on Safety" }),
    row({ AdID: "sample-store.example", SafetyCheckStatus: "Unsafe", Status: "Waitlisted" }),
    row({ AdID: "sample-store.example" }),
  ];

  // The export's safety gate keeps the ATS-cleared merchant and counts it; real stays excluded.
  test("the safety gate keeps an ATS-cleared merchant IN scope, and counts it", () => {
    const p = parse(ROWS);
    expect(p.inScopeAdIds).toContain("sample-store.example");
    expect(p.safetyOverrideKept.map(r => r.AdID)).toEqual(["sample-store.example"]);
    expect(p.safetyExcluded.map(r => r.AdID)).toContain("sample-store.example");
  });

  // Every state is scanned (Waitlisted included); Blocked on Safety only counted; real sorts first.
  test("realUnsafeRows scans every state; Blocked on Safety is counted, not listed", () => {
    const rep = realUnsafeRows(parse(ROWS));
    expect(rep.real.map(r => r.adID).sort()).toEqual(["sample-store.example", "sample-store.example"]);
    expect(rep.cleared.map(r => r.adID)).toEqual(["sample-store.example"]);
    expect(rep.inBlockedOnSafety).toBe(1);
    expect(rep.rows[0].kind, "real unsafe sorts first").toBe("real_unsafe");
  });

  // Sheet lists ONLY real unsafe (2026-12-11, ops) — cleared is counted in row 1, not listed; an
  // all-safe pull still writes it with '0 REAL'.
  test("'Real Unsafe' is written — and written even when nobody is unsafe", async () => {
    const wb = XLSX.read(await buildOutputExcel(parse(ROWS), null), { type: "buffer" });
    const aoa = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets["Real Unsafe"], { header: 1 });
    const ads = aoa.slice(3).map(r => String(r[0]));
    expect(ads.sort()).toEqual(["sample-store.example", "sample-store.example"]);
    expect(String(aoa[0][0])).toMatch(/Counted, not listed: \d+ override UNKNOWN · 1 export-Unsafe but portal-Cleared/);
    const empty = XLSX.read(await buildOutputExcel(parse([row({ AdID: "sample-store.example" })]), null), { type: "buffer" });
    expect(empty.SheetNames).toContain("Real Unsafe");
    expect(String(XLSX.utils.sheet_to_json<unknown[]>(empty.Sheets["Real Unsafe"], { header: 1 })[0][0])).toMatch(/^REAL UNSAFE — 0 REAL/);
  });
});

// Scenario: populations with their own snapshot folder. Guards: an own-baseline population
// reading MCP's yesterday, and NEW/GONE printing 0 when there is no baseline (must be null).
test.describe("own-baseline populations", () => {
  // Throwaway namespace under <DATA_DIR>/index-snapshots; deleted before and after the test.
  const NS = "zz_unit_real_unsafe";
  const dir = path.join(DATA_DIR, "index-snapshots", NS);   // the test run's scratch folder (playwright.config.ts)

  // The two daily non-MCP populations are 'own'; MCP keeps 'mcp-daily'.
  test("Processing / Merchant Testing and Waitlisted keep their OWN baseline", () => {
    expect(LIVE_DATASETS.processing_all.baseline).toBe("own");
    expect(LIVE_DATASETS.waitlisted_retrigger.baseline).toBe("own");
    expect(LIVE_DATASETS.mcp.baseline).toBe("mcp-daily");
  });

  // Before any snapshot every delta field is null (UNKNOWN); after one, NEW/GONE are computed
  // inside the namespace and the MCP root folder never sees the file.
  test("a namespace reads only its own folder; NEW / GONE are UNKNOWN without a baseline", () => {
    fs.rmSync(dir, { recursive: true, force: true });
    try {
    withSnapshotNs(NS, () => {
      expect(unsafeDelta(["a"], "2020-01-02")).toEqual({ baselineDay: null, newIds: null, goneIds: null, carried: null });
      snapshotIndexRoster({ a: "", b: "" }, {}, new Date("2020-01-01T12:00:00"), {}, { unsafe: ["a", "b"] });
      expect(readUnsafeSnapshot("2020-01-01")).toEqual(["a", "b"]);
      expect(unsafeDelta(["b", "c"], "2020-01-02")).toEqual({ baselineDay: "2020-01-01", newIds: ["c"], goneIds: ["a"], carried: 1 });
    });
    // The MCP root never saw it.
    expect(readUnsafeSnapshot("2020-01-01")).toBeUndefined();
    expect(fs.existsSync(path.join(dir, "2020-01-01-EOD.json"))).toBe(true);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  // A namespace that would escape the snapshot folder ('../x') throws instead of resolving a path.
  test("an invalid namespace is refused, never a path", () => {
    expect(() => withSnapshotNs("../x", () => 1)).toThrow(/Invalid snapshot namespace/);
  });
});
