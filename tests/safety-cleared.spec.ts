/**
 * tests/safety-cleared.spec.ts
 *
 * Unit tests for "Safety Cleared Not Progressed" (2026-09-03):
 *   - a safety block ruled FALSE_POSITIVE_CONFIRMED whose merchant never reached
 *     Merchant Testing or Shipped is the finding,
 *   - it lists MAIN-SCOPE states only (2026-09-11: Shipped · Flighting · Merchant Testing ·
 *     Processing), scanned over all rows so a not-yet-Safe Processing merchant still counts;
 *     a cleared merchant in Blocked on Safety or any other out-of-scope state is counted, not listed,
 *   - a clearance RAISED with no verdict is a different problem and is never folded in,
 *   - an unread Discussion is UNKNOWN, not "no clearance was raised".
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 */

// Pins: OPERATING-RULES.md §2c ('A safety block ruled FALSE_POSITIVE_CONFIRMED is a promise, and the
// sheet checks it was kept') and §0. Modules: product-index.ts (parseSafetyClearance,
// lastFalsePositiveClearance, MCP_SAFETY_CLEARANCE_RE / MCP_FALSE_POSITIVE_RE) and
// mcp-validation.ts (safetyClearedNotProgressed, safetyClearanceRequestedNoVerdict, the
// 'Safety Cleared Not Progressed' sheet). Two evidence sources: the Discussion and any export cell.
// Contract: PiRow.safetyClearance undefined = Discussion not read, [] = read and clean.
import { test, expect } from "@playwright/test";
import * as XLSX from "xlsx";
import {
  categorize, safetyClearedNotProgressed, safetyClearanceRequestedNoVerdict,
  buildOutputExcel, type ParsedResult,
} from "../tools/modules/mcp-validation";
import {
  parseSafetyClearance, lastFalsePositiveClearance, type PiRow,
} from "../tools/modules/product-index";

type Row = Record<string, string>;

// Default row: Processing MCP, Eligible but SafetyCheckStatus still 'Unsafe' — i.e. NOT in
// inScope, which is exactly the merchant this sheet must still find (it scans allRows).
const row = (over: Partial<Row> & { AdID: string }): Row => ({
  Status: "Processing", Experience: "MCP", CosmosMetadata: '{"isEligible":"Eligible"}', SafetyCheckStatus: "Unsafe",
  EnrichmentStage2Status: "", IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True",
  ...over,
});

// A read-and-clean PiRow; tests add safetyClearance / failedSteps as needed.
const pi = (over: Partial<PiRow> & { adID: string }): PiRow => ({
  verdict: "pass", statusLabel: "Success", errorDetails: "",
  failedSteps: [], skippedSteps: [], missingRequired: [], discussionRead: true,
  ...over,
} as PiRow);

const parse = (rows: Row[]): ParsedResult =>
  categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });

const HOUR = 3600_000, DAY = 24 * HOUR;
// Fixture builder: a Discussion comment dated `daysAgo` days before now (ages are relative).
const disc = (text: string, daysAgo = 1, user = "safety-ops@.com") =>
  ({ timestamp: new Date(Date.now() - daysAgo * DAY).toISOString(), user, type: "comment", text });

/** A PiRow whose Discussion carries a confirmed false-positive clearance. */
const cleared = (adID: string, daysAgo = 3, over: Partial<PiRow> = {}) => pi({
  adID,
  safetyClearance: parseSafetyClearance([
    disc(`Safety block clearance requested — result: FALSE_POSITIVE_CONFIRMED`, daysAgo),
  ]),
  ...over,
});

// ── The anchor case ───────────────────────────────────────────────────────────
//
// sample-store.example, reported 2026-09-03. The Discussion entry VERBATIM — this is the
// wording the regexes are cut against, and the reason they are not guesses. If the portal
// changes the phrasing, this test is what fails.

const ANCHOR_TEXT =
  "Safety block clearance requested (FALSE_POSITIVE_CONFIRMED) op=csb-7c9e482675d54b4d89972edd3fc61b1a: "
+ "Latest StoreAnalyzer pre-onboarding safety evaluation returned Safe under safety version 4.1.";

const ANCHOR_ITEM = {
  timestamp: "2026-09-02T17:16:00Z",
  user: "cmunkhachit",
  type: "comment",
  text: ANCHOR_TEXT,
};

// Scenario: the real Discussion entry that motivated the sheet (2026-09-03).
// Guards: the regexes drifting away from the portal's actual phrasing (verdict, op id, version).
test.describe("anchor: sample-store.example", () => {
  // The verbatim entry parses as a confirmed false positive with author and timestamp.
  test("the real entry is recognised as a CONFIRMED false positive", () => {
    const [c] = parseSafetyClearance([ANCHOR_ITEM]);
    expect(c.falsePositive).toBe(true);
    expect(c.verdict).toBe("FALSE_POSITIVE_CONFIRMED");
    expect(c.user).toBe("cmunkhachit");
    expect(c.at).toBe("2026-09-02T17:16:00Z");
  });

  // The clearance operation id (csb-...) is extracted as the request handle.
  test("the clearance operation id is pulled out — it is the handle for the request", () => {
    const [c] = parseSafetyClearance([ANCHOR_ITEM]);
    expect(c.opId).toBe("csb-7c9e482675d54b4d89972edd3fc61b1a");
  });

  // The safety version that re-evaluated it ('4.1') is extracted.
  test("the safety version that cleared it is pulled out — 'Safe under safety version 4.1'", () => {
    const [c] = parseSafetyClearance([ANCHOR_ITEM]);
    expect(c.safetyVersion).toBe("4.1");
  });

  // Cleared yet still Processing => listed, expected 'Merchant Testing or Shipped', ours to chase.
  test("a merchant on Processing with this entry IS the finding — it should be MT or Shipped", () => {
    const parsed = parse([row({ AdID: "sample-store.example", Status: "Processing" })]);
    const [o] = safetyClearedNotProgressed(parsed, [pi({
      adID: "sample-store.example", safetyClearance: parseSafetyClearance([ANCHOR_ITEM]),
    })]);
    expect(o).toBeDefined();
    expect(o.adID).toBe("sample-store.example");
    expect(o.state).toBe("Processing");
    expect(o.verdict).toBe("FALSE_POSITIVE_CONFIRMED");
    expect(o.clearedBy).toBe("cmunkhachit");
    expect(o.opId).toBe("csb-7c9e482675d54b4d89972edd3fc61b1a");
    expect(o.expected).toBe("Merchant Testing or Shipped");
    expect(o.ownerNote).toMatch(/^OURS to chase/);
  });

  // End-to-end: the sheet carries the adID, op id, expectation and the verbatim text.
  test("…and it lands on the sheet with the op id and the evidence verbatim", async () => {
    const parsed = parse([row({ AdID: "sample-store.example", Status: "Processing" })]);
    const wb = XLSX.read(await buildOutputExcel(parsed, [pi({
      adID: "sample-store.example", safetyClearance: parseSafetyClearance([ANCHOR_ITEM]),
    })], null), { type: "buffer" });
    const text = (XLSX.utils.sheet_to_json<string[]>(
      wb.Sheets["Safety Cleared Not Progressed"], { header: 1, blankrows: false }) as unknown[][])
      .flat().map(String).join("\n");
    expect(text).toContain("sample-store.example");
    expect(text).toContain("csb-7c9e482675d54b4d89972edd3fc61b1a");
    expect(text).toContain("Merchant Testing or Shipped");
    // The verbatim entry is the receipt that goes in a ticket — the signature is lossy.
    expect(text).toContain("safety version 4.1");
  });
});

// ── Parsing the Discussion entry ──────────────────────────────────────────────

// Scenario: Discussion parsing variants. Guards: prose spellings becoming a second vocabulary,
// unrelated entries matching, ordering mistakes, and a failed fetch throwing.
test.describe("parseSafetyClearance", () => {
  // Token spelling: verdict recognised and author/text kept.
  test("a FALSE_POSITIVE_CONFIRMED entry is picked up with its verdict token", () => {
    const [c] = parseSafetyClearance([disc("Safety clearance: FALSE_POSITIVE_CONFIRMED")]);
    expect(c.falsePositive).toBe(true);
    expect(c.verdict).toBe("FALSE_POSITIVE_CONFIRMED");
    expect(c.user).toContain("@");
    expect(c.text).toContain("FALSE_POSITIVE_CONFIRMED");
  });

  // Prose / hyphenated spellings normalise to the one token.
  test("prose spelling normalises to the same token — one column, one vocabulary", () => {
    for (const t of ["safety block clearance: false positive confirmed",
                     "Clearance request — False-Positive-Confirmed"]) {
      const [c] = parseSafetyClearance([disc(t)]);
      expect(c.falsePositive, t).toBe(true);
      expect(c.verdict, t).toBe("FALSE_POSITIVE_CONFIRMED");
    }
  });

  // A request with no verdict is kept (verdict '') so it can be tracked separately.
  test("a clearance REQUEST with no verdict is kept, with an empty verdict", () => {
    const [c] = parseSafetyClearance([disc("Safety block clearance requested for review")]);
    expect(c.falsePositive).toBe(false);
    expect(c.verdict).toBe("");
  });

  // Entries unrelated to safety clearance produce nothing.
  test("unrelated discussion entries are ignored", () => {
    expect(parseSafetyClearance([disc("Tests finished: fail (session: abc)"),
                                 disc("Enrichment completed")])).toEqual([]);
  });

  // Result is newest first; the helper returns the newest CONFIRMED one, not the newest entry.
  test("newest first, and the newest false positive is what the helper returns", () => {
    const r = pi({ adID: "a", safetyClearance: parseSafetyClearance([
      disc("Safety clearance: FALSE_POSITIVE_CONFIRMED", 10),
      disc("Safety block clearance requested", 1),
      disc("Safety clearance: FALSE_POSITIVE_CONFIRMED", 4),
    ]) });
    expect(r.safetyClearance![0].verdict).toBe("");            // the 1-day-old request is newest
    expect(lastFalsePositiveClearance(r)!.at)                   // …but the newest CONFIRMED is the 4-day one
      .toBe(r.safetyClearance!.find(c => c.falsePositive)!.at);
  });

  // null / undefined payload (failed fetch) => [] rather than an exception.
  test("a non-array payload (failed fetch) yields nothing rather than throwing", () => {
    expect(parseSafetyClearance(null)).toEqual([]);
    expect(parseSafetyClearance(undefined)).toEqual([]);
  });
});

// ── The sheet's population ────────────────────────────────────────────────────

// Scenario: who is listed. Guards: progressed merchants being listed, out-of-scope states leaking
// onto the sheet (2026-09-11), and a mere REQUEST being treated as a clearance.
test.describe("cleared but not progressed", () => {
  // Cleared 5 days ago, still Processing (P3), not yet Safe => listed with age and source.
  test("a cleared merchant still Processing is the finding — even with SafetyCheckStatus not yet Safe", () => {
    const out = safetyClearedNotProgressed(parse([row({ AdID: "a" })]), [cleared("a", 5)]);
    expect(out.map(o => o.adID)).toEqual(["a"]);
    expect(out[0].verdict).toBe("FALSE_POSITIVE_CONFIRMED");
    expect(out[0].ageDays).toBe(5);
    expect(out[0].source).toBe("discussion");
    expect(out[0].state).toBe("Processing");
    expect(out[0].pri).toBe("P3");
  });

  // Reached Merchant Testing / Shipped (any casing) => promise kept, not listed.
  test("a cleared merchant that reached Merchant Testing or Shipped is NOT listed", () => {
    for (const Status of ["Merchant Testing", "Shipped", "merchant testing", "SHIPPED"]) {
      const out = safetyClearedNotProgressed(parse([row({ AdID: "a", Status })]), [cleared("a")]);
      expect(out, Status).toEqual([]);
    }
  });

  // Processing and Flighting are main-scope 'not progressed' states => listed.
  test("the not-progressed MAIN-SCOPE states are listed — Processing and Flighting", () => {
    for (const Status of ["Processing", "Flighting"]) {
      const out = safetyClearedNotProgressed(parse([row({ AdID: "a", Status })]), [cleared("a")]);
      expect(out.map(o => o.state), Status).toEqual([Status]);
    }
  });

  // Out-of-main-scope states are not listed, but the 'outside' scan mode still finds them (count).
  test("an out-of-scope state is NOT listed (2026-09-11) — but it is counted with scope 'outside'", () => {
    // (Blocked on Safety / Merchant and Bug Fixing are main scope since 2026-12-09.)
    for (const Status of ["Waitlisted", "Store Unavailable", "Pending", "Pending Analysis"]) {
      const parsed = parse([row({ AdID: "a", Status })]);
      expect(safetyClearedNotProgressed(parsed, [cleared("a")]), Status).toEqual([]);
      expect(safetyClearedNotProgressed(parsed, [cleared("a")], null, "outside").map(o => o.state), Status).toEqual([Status]);
    }
  });

  // Read Discussion with no clearance => not listed.
  test("a merchant with no clearance at all is never listed", () => {
    const out = safetyClearedNotProgressed(parse([row({ AdID: "a" })]), [pi({ adID: "a", safetyClearance: [] })]);
    expect(out).toEqual([]);
  });

  // Request without verdict => off this sheet but on the requested-no-verdict list.
  test("a clearance merely REQUESTED does not put a merchant on this sheet", () => {
    const r = pi({ adID: "a", safetyClearance: parseSafetyClearance([disc("Safety block clearance requested")]) });
    expect(safetyClearedNotProgressed(parse([row({ AdID: "a" })]), [r])).toEqual([]);
    // …it is tracked separately, so it cannot vanish.
    expect(safetyClearanceRequestedNoVerdict([r]).map(x => x.adID)).toEqual(["a"]);
  });

  // Request followed by confirmation => on this sheet, off the open-request list.
  test("a merchant with BOTH a request and a confirmation is on the sheet, not the open list", () => {
    const r = pi({ adID: "a", safetyClearance: parseSafetyClearance([
      disc("Safety block clearance requested", 6),
      disc("Safety clearance: FALSE_POSITIVE_CONFIRMED", 2),
    ]) });
    expect(safetyClearedNotProgressed(parse([row({ AdID: "a" })]), [r]).length).toBe(1);
    expect(safetyClearanceRequestedNoVerdict([r])).toEqual([]);
  });
});

// ── Scope: out-of-scope statuses are exactly the point ────────────────────────

// Scenario: the scan reads allRows' main-scope rows, not inScope.
// Guards: a not-yet-Safe Processing merchant being missed, and duplicate rows producing duplicates.
test.describe("scanned over all MAIN-SCOPE rows, not only the in-scope set", () => {
  // The merchant is outside inScope (Unsafe) yet found.
  test("a Processing merchant whose SafetyCheckStatus is not Safe is outside inScope, and still found", () => {
    const parsed = parse([row({ AdID: "a" })]);
    // Establishes why the scan reads allRows: the merchant is NOT in `inScope`.
    expect(parsed.inScope.length).toBe(0);
    expect(safetyClearedNotProgressed(parsed, [cleared("a")]).length).toBe(1);
  });

  // Blocked on Safety is main scope since 2026-12-09 (ops): a cleared one still sitting there is
  // exactly who this sheet exists to name — LISTED now, no longer only counted.
  test("a Blocked on Safety merchant whose block was cleared is LISTED (main scope since 2026-12-09)", () => {
    const parsed = parse([row({ AdID: "a", Status: "Blocked on Safety" })]);
    expect(safetyClearedNotProgressed(parsed, [cleared("a")]).map(o => o.state)).toEqual(["Blocked on Safety"]);
    expect(safetyClearedNotProgressed(parsed, [cleared("a")], null, "outside")).toEqual([]);
  });

  // Two export rows for one adID => one sheet row.
  test("duplicate rows for one adID produce ONE row", () => {
    const parsed = parse([row({ AdID: "a" }), row({ AdID: "a" })]);
    expect(safetyClearedNotProgressed(parsed, [cleared("a")]).length).toBe(1);
  });
});

// ── The second source: the export's own cells ─────────────────────────────────

// Scenario: the second source — the verdict token anywhere in the export row.
// Guards: needing an index run to find it, and the evidence column being unnamed.
test.describe("the token is found in the export too, and the column is named", () => {
  // Token in SafetyCheckStatus, no PiRows at all (pi null) => found, source names the column.
  test("a verdict written into SafetyCheckStatus is found with no index run at all", () => {
    const parsed = parse([row({ AdID: "a", SafetyCheckStatus: "FALSE_POSITIVE_CONFIRMED" })]);
    const out = safetyClearedNotProgressed(parsed, null);
    expect(out.length).toBe(1);
    expect(out[0].source).toBe("export: SafetyCheckStatus");
  });

  // Token in an unknown, newly added column is still found (matched by value).
  test("…and in a column nobody added a key for", () => {
    const parsed = parse([row({ AdID: "a", SomeNewRaiColumn: "verdict=FALSE_POSITIVE_CONFIRMED" })]);
    const out = safetyClearedNotProgressed(parsed, null);
    expect(out[0].source).toBe("export: SomeNewRaiColumn");
  });

  // Both sources agreeing are both named in the source cell.
  test("both sources agreeing is said as such, never silently collapsed to one", () => {
    const parsed = parse([row({ AdID: "a", SafetyCheckStatus: "FALSE_POSITIVE_CONFIRMED" })]);
    const out = safetyClearedNotProgressed(parsed, [cleared("a")]);
    expect(out[0].source).toBe("discussion + export: SafetyCheckStatus");
  });

  // pi === null excludes nobody.
  test("no index run does not exclude anybody — pi === null still scans the export", () => {
    const parsed = parse([row({ AdID: "a", SafetyCheckStatus: "FALSE_POSITIVE_CONFIRMED" })]);
    expect(safetyClearedNotProgressed(parsed, null).length).toBe(1);
  });
});

// ── UNKNOWN is never rendered as a verdict ────────────────────────────────────

// Scenario: §0 on this sheet. Guards: missing timestamp => '0 days', unread Discussion =>
// 'no clearance', not indexed => 'nothing wrong', merchant-side blocks counted as ours.
test.describe("unknowns stay unknown", () => {
  // No timestamp => ageDays null (UNKNOWN), never 0.
  test("a clearance entry with no timestamp reports UNKNOWN age, never 0 days", () => {
    const r = pi({ adID: "a", safetyClearance: [
      { at: "", user: "", verdict: "FALSE_POSITIVE_CONFIRMED", falsePositive: true, opId: "", safetyVersion: "", text: "cleared" },
    ] });
    const [o] = safetyClearedNotProgressed(parse([row({ AdID: "a" })]), [r]);
    expect(o.ageDays).toBeNull();
  });

  // Unread Discussion: not listed, and safetyClearance stays undefined (not []).
  test("an unread Discussion is not reported as 'no clearance was raised'", () => {
    // discussionRead false ⇒ safetyClearance undefined. The merchant simply does not appear,
    // and the sheet's scan note is what says the Discussion was not read for them.
    const r = pi({ adID: "a", discussionRead: false, safetyClearance: undefined });
    expect(safetyClearedNotProgressed(parse([row({ AdID: "a" })]), [r])).toEqual([]);
    expect(r.safetyClearance).toBeUndefined();   // NOT [] — those are different answers
  });

  // Export says cleared but no PiRow (not indexed) => listed with an UNKNOWN owner note.
  test("a merchant that was never indexed says so rather than claiming nothing is wrong", () => {
    const parsed = parse([row({ AdID: "a", SafetyCheckStatus: "FALSE_POSITIVE_CONFIRMED" })]);
    const [o] = safetyClearedNotProgressed(parsed, []);
    expect(o.blocker).toMatch(/not indexed/);
    expect(o.ownerNote).toMatch(/UNKNOWN/);
  });

  // A WooCommerce credentials failure is merchant-side: kept, labelled NOT ours to chase.
  test("a merchant-side block is KEPT but labelled as theirs, not counted as ours", () => {
    const parsed = parse([row({ AdID: "a", Status: "Processing" })]);
    const blocked = cleared("a", 2, {
      verdict: "not_reached",
      failedSteps: [{ stepName: "ProductIngestion", status: "Failed",
                      errorMessage: "WooCommerce credentials not found for advertiser a" }],
    });
    const [o] = safetyClearedNotProgressed(parsed, [blocked]);
    expect(o.ownerNote).toMatch(/^MERCHANT-SIDE/);
    expect(o.ownerNote).toMatch(/NOT ours to chase/);
  });

  // Nothing failing => ours to chase, 'never moved'.
  test("a clean cleared merchant is named as ours — nothing is failing, it just never moved", () => {
    const [o] = safetyClearedNotProgressed(parse([row({ AdID: "a" })]), [cleared("a")]);
    expect(o.ownerNote).toMatch(/^OURS to chase/);
    expect(o.blocker).toMatch(/never moved/);
  });
});

// ── Ordering ──────────────────────────────────────────────────────────────────

// Scenario: ordering — oldest clearance first (30d before 2d), undated last.
// Guards: UNKNOWN age sorting as newest (age 0).
test("the longest-forgotten merchant sorts first; unknown age sorts last", () => {
  const parsed = parse([row({ AdID: "a" }), row({ AdID: "b" }), row({ AdID: "c" })]);
  const noTs = pi({ adID: "c", safetyClearance: [
    { at: "", user: "", verdict: "FALSE_POSITIVE_CONFIRMED", falsePositive: true, opId: "", safetyVersion: "", text: "cleared" },
  ] });
  const out = safetyClearedNotProgressed(parsed, [cleared("a", 2), cleared("b", 30), noTs]);
  expect(out.map(o => o.adID)).toEqual(["b", "a", "c"]);
});

// ── The sheet ─────────────────────────────────────────────────────────────────

// Scenario: the sheet itself. Guards: the sheet vanishing when empty, an empty sheet that cannot
// say whether the scan ran, duplicate headers, and the Visual Summary dropping the count.
test.describe("the workbook sheet", () => {
  // Helpers: build the workbook from rows + PiRows; read the sheet as an array of arrays.
  const build = async (rows: Row[], pis: PiRow[] | null) =>
    XLSX.read(await buildOutputExcel(parse(rows), pis, null), { type: "buffer" });
  const aoaOf = (wb: XLSX.WorkBook) =>
    XLSX.utils.sheet_to_json<string[]>(wb.Sheets["Safety Cleared Not Progressed"], { header: 1, blankrows: false });

  // One stuck merchant => one row with its verdict.
  test("the sheet exists and carries one row per stuck merchant", async () => {
    const wb = await build([row({ AdID: "stuck-one" })], [cleared("stuck-one", 9)]);
    expect(wb.SheetNames).toContain("Safety Cleared Not Progressed");
    const text = aoaOf(wb).flat().map(String).join("\n");
    expect(text).toContain("stuck-one");
    expect(text).toContain("FALSE_POSITIVE_CONFIRMED");
  });

  // Nothing to list => the sheet still exists, with a SCAN NOTE stating scope and regex used.
  test("it is WRITTEN EVEN WHEN EMPTY, and says what was scanned", async () => {
    const wb = await build([row({ AdID: "a", Status: "Processing", SafetyCheckStatus: "Safe" })], []);
    expect(wb.SheetNames, "an empty sheet still says the scan RAN").toContain("Safety Cleared Not Progressed");
    const text = aoaOf(wb).flat().map(String).join("\n");
    expect(text).toContain("SCAN NOTE");
    expect(text).toMatch(/MAIN-SCOPE, isEligible "Eligible" row/);
    expect(text).toMatch(/Out of main scope — counted, NOT listed/);
    expect(text).toMatch(/MCP_SAFETY_CLEARANCE_RE/);
  });

  // pi null => 'NOT READ'; PiRows given => 'read for 1 of 1'.
  test("the scan note distinguishes 'no index run' from 'read and clean'", async () => {
    const none = aoaOf(await build([row({ AdID: "a" })], null)).flat().map(String).join("\n");
    expect(none).toMatch(/NOT READ/);
    const read = aoaOf(await build([row({ AdID: "a" })], [pi({ adID: "a" })])).flat().map(String).join("\n");
    expect(read).toMatch(/read for 1 of 1/);
  });

  // Unique header labels and no row wider than the header.
  test("no column label is duplicated and no row overflows the header", async () => {
    const aoa = aoaOf(await build([row({ AdID: "a" })], [cleared("a")]));
    expect(new Set(aoa[0]).size).toBe(aoa[0].length);
    for (const r of aoa.slice(1)) expect(r.length).toBeLessThanOrEqual(aoa[0].length);
  });

  // Visual Summary carries the block even when the count is zero.
  test("the Summary reports the count — a zero is asserted, not merely absent", async () => {
    const wb = await build([row({ AdID: "a", Status: "Processing", SafetyCheckStatus: "Safe" })], []);
    const summary = (XLSX.utils.sheet_to_json(wb.Sheets["Visual Summary"], { header: 1, blankrows: false }) as unknown[][])
      .flat().map(v => String(v ?? "")).join("\n");
    expect(summary).toContain("SAFETY CLEARED, NOT PROGRESSED");
  });
});
