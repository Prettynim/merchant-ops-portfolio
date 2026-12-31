/**
 * tests/export-scope.spec.ts
 *
 * The export's MAIN SCOPE (2026-09-11, per ops): Shipped · Flighting · Merchant Testing ·
 * Processing — "everything else should be not in scope", and "not displayed in export sheet".
 *
 * The gate used to be a BLACKLIST (OUT_OF_SCOPE_STATUSES), so any state nobody had named went
 * straight in: on the 2026-09-11 MCP pull, 170 Bug Fixing rows sat on Index, Readiness, Test
 * Failed, Onboarding Failures …, 37 Blocked on Merchant rows were re-attached to Test Failed on
 * purpose, and "Safety Cleared Not Progressed" listed Blocked on Safety / Store Unavailable /
 * Uninstalled merchants. It is now a WHITELIST cut from the one state-band table.
 *
 *   in scope     → the four states, on every sheet as before
 *   out of scope → no row on ANY sheet; counted by state in the Summary
 *
 * And the case log must not read "left the main scope" as "upgraded to BA".
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 *
 * Rules: OPERATING-RULES.md §2 "Export main scope = Shipped · Flighting · Merchant Testing ·
 * Processing" (inMainScope in retrigger-policy.ts, a whitelist), "…and only isEligible ===
 * 'Eligible'" (a STRING bucketed Eligible / Not Eligible / In Progress / Unknown / Other), and
 * "Removed, never dropped". (The case-log tests moved to archive/tests/case-log.spec.ts with the
 * case log, 2026-12-11.) The leak tests scan every cell
 * of every sheet, so a new sheet is covered the day it is added (§8).
 */
import { test, expect } from "@playwright/test";
import * as XLSX from "xlsx";
import {
  buildOutputExcel, categorize, extractCosmosEligibility, eligibilityBucket, type ParsedResult,
} from "../tools/modules/mcp-validation";
import { partSheet, mergedSheetOf } from "../tools/modules/mcp-validation";
import { inMainScope, MAIN_SCOPE_PRIORITIES } from "../tools/modules/retrigger-policy";
import { parseSafetyClearance, type PiRow, type StepIssue } from "../tools/modules/product-index";

// IN = the four main-scope states; OUT = every other named state plus an invented one and blank.
// 2026-12-09, ops: Blocked on Merchant · Blocked on Safety · Bug Fixing are main scope too
// (MAIN_SCOPE_EXTRA_STATES). The rest of P5 and an unknown / blank state stay out.
const IN = ["Shipped", "Flighting", "Merchant Testing", "Processing", "Blocked on Merchant", "Blocked on Safety", "Bug Fixing"];
const OUT = ["Pending", "Pending Analysis", "Waitlisted", "Merchant Uninstalled", "Store Unavailable", "Some New Lifecycle State", ""];

// Default row: Shopify MCP, Eligible, Safe, enrichment Failed (a signal that would list it).
const row = (AdID: string, Status: string, over: Record<string, string> = {}) => ({
  AdID, Status, Experience: "MCP", Platform: "Shopify", CosmosMetadata: '{"isEligible":"Eligible"}', SafetyCheckStatus: "Safe",
  EnrichmentStage2Status: "Failed", IsBrandVoiceEnabled: "", IsClientConfigEnabled: "", ...over,
});
const parse = (rows: Record<string, string>[]): ParsedResult =>
  categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });
// Stable fixture adID per state, e.g. "Merchant Testing" → "st-merchant-testing", "" → "st-blank".
const idOf = (state: string) => `st-${(state || "blank").toLowerCase().replace(/[^a-z]+/g, "-")}`;

test.describe("the main scope is the four states — and nothing else", () => {
  // The whitelist itself, including case / underscore variants of the state names.
  test("P1-P3 are exactly Shipped · Flighting · Merchant Testing · Processing", () => {
    expect([...MAIN_SCOPE_PRIORITIES]).toEqual([1, 2, 3]);
    for (const s of IN) expect(inMainScope(s), s).toBe(true);
    for (const s of ["shipped", "MERCHANT TESTING", "merchant_testing"]) expect(inMainScope(s), s).toBe(true);
  });

  test("every other state is out — including a blank and a state nobody has named", () => {
    for (const s of OUT) expect(inMainScope(s), JSON.stringify(s)).toBe(false);
  });

  // Every row is either in scope, out of scope or safety-excluded — the three add up to the input.
  test("categorize keeps the four and removes the rest, counting every removed row", () => {
    const r = parse([...IN, ...OUT].map(s => row(idOf(s), s)));
    expect(r.inScopeAdIds.sort()).toEqual(IN.map(idOf).sort());
    expect(r.outOfScope.map(x => x.AdID).sort()).toEqual(OUT.map(idOf).sort());
    expect(r.inScope.length + r.outOfScope.length + r.safetyExcluded.length).toBe(IN.length + OUT.length);
  });

  // Pre-2026-09-11 behaviour re-attached Blocked on Merchant to Test Failed; it must stay empty.
  test("Blocked on Merchant is no longer re-attached anywhere", () => {
    const r = parse([row("bom", "Blocked on Merchant"), row("ship", "Shipped")]);
    expect(r.blockedOnMerchant).toEqual([]);
    expect(r.blockedOnMerchantAdIds).toEqual([]);
  });

  // Only cos-odd carries isEligible, so the other two also fall to eligibility Unknown; what this
  // really pins is that an unrecognised Cosmos status (cos-odd) does not exclude by itself.
  test("a KNOWN non-main status nested in CosmosMetadata excludes; an UNKNOWN Cosmos value does not", () => {
    const r = parse([
      row("cos-wait", "Processing", { CosmosMetadata: '{"status":"Waitlisted"}' }),
      row("cos-analytics", "Shipped", { CosmosMetadata: '{"status":"ClarityAppInstalled"}' }),
      row("cos-odd", "Shipped", { CosmosMetadata: '{"status":"SomethingNew","isEligible":"Eligible"}' }),
    ]);
    expect(r.inScopeAdIds).toEqual(["cos-odd"]);
  });
});

// Leak test: out-of-scope rows carry every signal that used to put them on a sheet, and outPi
// feeds them in through the legacy piBlocked argument — still nothing may be displayed.
test.describe("no out-of-scope merchant is displayed on ANY export sheet", () => {
  // A REVIEW-class failed step (no rule matches this wording) so the merchant is not merchant-side.
  const step = (): StepIssue => ({ stepName: "Shop Policies Configuration", status: "Failed",
                                   errorMessage: "Policy sync aborted: unexpected state 'PARTIAL'" } as StepIssue);
  // Failing PiRow with a confirmed safety clearance in its Discussion and a failed test.
  const pi = (adID: string): PiRow => ({
    adID, verdict: "failed", statusLabel: "Failed", errorDetails: "",
    failedSteps: [step()], skippedSteps: [], missingRequired: ["Enrichment"], allSteps: [step()],
    onboardingFully: false, readinessEnrichmentStatus: "Failed", discussionRead: true, testStatus: "fail",
    safetyClearance: parseSafetyClearance([{ timestamp: "2026-09-01T10:00:00Z", user: "ops", type: "comment",
                                             text: "Safety block clearance requested — result: FALSE_POSITIVE_CONFIRMED" }]),
  } as PiRow);

  const build = async () => {
    // Out-of-scope rows carry every signal that used to put them on a sheet: a failed test,
    // failed steps, a confirmed safety clearance (in their own cells too), enrichment failed.
    const rows = [...IN, ...OUT].map(s => row(idOf(s), s, OUT.includes(s) ? { SafetyCheckStatus: "FALSE_POSITIVE_CONFIRMED" } : {}));
    const inPi  = IN.map(s => pi(idOf(s)));
    const outPi = OUT.map(s => pi(idOf(s)));   // a legacy caller handing PiRows in through piBlocked
    return XLSX.read(await buildOutputExcel(parse(rows), inPi, outPi), { type: "buffer" });
  };
  // All cells of one sheet (or merged-sheet part) joined as text, for adID searches.
  const textOf = (wb: XLSX.WorkBook, name: string) =>
    (XLSX.utils.sheet_to_json(partSheet(wb, name), { header: 1, blankrows: false }) as unknown[][]).flat().map(v => String(v ?? "")).join("\n");

  const CARVE_OUT_WORKLIST: Record<string, string> = {
    "Blocked on Safety - Action": "Blocked on Safety", "Blocked on Merchant - Action": "Blocked on Merchant" };
  // Word-boundary match so "st-shipped" does not match inside another id.
  test("every sheet, every cell — Summary and Test Failed included", async () => {
    const wb = await build();
    const leaks: string[] = [];
    for (const name of wb.SheetNames) {
      const text = textOf(wb, name);
      for (const s of OUT) {
        // 2026-12-09, ops: each Blocked state has ONE worklist that exists to list it — that
        // state, on that sheet, is the point (blocked-to-processing.spec.ts). Nothing else is exempt.
        if (CARVE_OUT_WORKLIST[name] === s) continue;
        if (new RegExp(`\\b${idOf(s)}\\b`).test(text)) leaks.push(`${name} → ${idOf(s)} (${s || "blank"})`);
      }
    }
    expect(leaks, `out-of-scope merchants still displayed:\n  ${leaks.join("\n  ")}`).toEqual([]);
  });

  // Positive control: the in-scope merchants must still be listed, or the leak test proves nothing.
  test("…while the in-scope merchants are still there", async () => {
    const wb = await build();
    for (const sheet of ["Index", "Test Failed", "Onboarding Failures", "Readiness"]) {   // State Readiness folded into Readiness 2026-12-02
      const text = textOf(wb, sheet);
      for (const s of IN) expect(new RegExp(`\\b${idOf(s)}\\b`).test(text), `${idOf(s)} on ${sheet}`).toBe(true);
    }
  });

  // Every removed state, including the invented one and blank, is named in the Summary.
  test("the Summary counts every removed row by its state — removed, never dropped", async () => {
    const text = textOf(await build(), "Summary");
    expect(text).toContain("main scope is Shipped · Flighting · Merchant Testing · Processing · Blocked on Merchant · Blocked on Safety · Bug Fixing");
    for (const s of ["Pending Analysis", "Waitlisted", "Some New Lifecycle State"]) {
      expect(text, s).toContain(`↳ ${s} — no row on any sheet`);
    }
    expect(text).toContain("↳ (blank state) — no row on any sheet");
  });

  // All seven OUT rows carry the clearance verdict, so the scan note counts 7, none listed.
  test("Safety Cleared Not Progressed counts the out-of-scope cleared merchants on its note", async () => {
    const text = textOf(await build(), "Safety Cleared Not Progressed");
    expect(text).toMatch(/Out of main scope — counted, NOT listed[\s\S]*\b7 cleared merchant\(s\)/);
  });
});

// ── Eligibility: only CosmosMetadata isEligible "Eligible" is tracked ───────────────
//
// Asked 2026-09-11: "isEligible": "Eligible" is the only scope; everything else goes to its own
// sheet, bucketed. On that day's MCP pull the key was a STRING on all 1,478 rows — Eligible
// 1,471 · InProgress 6 · NotEligible 1.

test.describe("eligibility — only isEligible \"Eligible\" is tracked", () => {
  // cm(v) = CosmosMetadata with isEligible set to v (any type, to test non-string values).
  const cm = (v: unknown) => JSON.stringify({ id: "x", status: "Onboarded", waitListed: false, isEligible: v });
  const stepE = (): StepIssue => ({ stepName: "Shop Policies Configuration", status: "Failed", errorMessage: "Policy sync aborted" } as StepIssue);
  const piE = (adID: string): PiRow => ({
    adID, verdict: "failed", statusLabel: "Failed", errorDetails: "", failedSteps: [stepE()], skippedSteps: [],
    missingRequired: ["Enrichment"], allSteps: [stepE()], onboardingFully: false, readinessEnrichmentStatus: "Failed",
    discussionRead: true, testStatus: "fail",
  } as PiRow);
  const textOfE = (wb: XLSX.WorkBook, name: string) =>
    (XLSX.utils.sheet_to_json(partSheet(wb, name), { header: 1, blankrows: false }) as unknown[][]).flat().map(v => String(v ?? "")).join("\n");

  // Fixture: one Eligible, four main-scope rows in each non-Eligible bucket, and one Bug Fixing row
  // that must stay outOfScope (state outranks eligibility).
  const ROWS = [
    row("el-ship", "Shipped", { CosmosMetadata: cm("Eligible") }),
    row("ne-ship", "Shipped", { CosmosMetadata: cm("NotEligible") }),
    row("ip-proc", "Processing", { CosmosMetadata: cm("InProgress") }),
    row("unk-mt", "Merchant Testing", { CosmosMetadata: '{"id":"x","status":"Onboarded"}' }),
    row("oth-flight", "Flighting", { CosmosMetadata: cm("PendingReview") }),
    row("bug-ne", "Waitlisted", { CosmosMetadata: cm("NotEligible") }),   // Bug Fixing is main scope since 2026-12-09
  ];
  const NOT_ELIGIBLE = ["ne-ship", "ip-proc", "unk-mt", "oth-flight"];

  // A CosmosMetadata blob in the exact shape the live pull returns.
  test("the real CosmosMetadata shape — isEligible is a STRING", () => {
    const real = '{"id": "sample-store.example", "advertiserId": "sample-store.example", "status": "Onboarded", ' +
                 '"waitListed": false, "isEligible": "Eligible", "isOldLiveMerchant": false, "platform": "Shopify"}';
    expect(extractCosmosEligibility(real)).toBe("Eligible");
    expect(eligibilityBucket("Eligible")).toBe("Eligible");
    expect(eligibilityBucket("NotEligible")).toBe("Not Eligible");
    expect(eligibilityBucket("InProgress")).toBe("In Progress");
  });

  // Absent / unparseable ⇒ Unknown; a boolean true or an unnamed string ⇒ Other, never Eligible.
  test("absent, blank or unreadable is UNKNOWN — never Eligible; an unnamed value is OTHER, not folded in", () => {
    expect(eligibilityBucket(extractCosmosEligibility(""))).toBe("Unknown");
    expect(eligibilityBucket(extractCosmosEligibility('{"status":"Onboarded"}'))).toBe("Unknown");
    expect(eligibilityBucket(extractCosmosEligibility("not json at all"))).toBe("Unknown");
    expect(eligibilityBucket(extractCosmosEligibility(cm(true)))).toBe("Other");
    expect(eligibilityBucket(extractCosmosEligibility(cm("PendingReview")))).toBe("Other");
  });

  test("categorize: Eligible stays, every other main-scope row goes to notEligible, an out-of-scope state stays outOfScope", () => {
    const r = parse(ROWS);
    expect(r.inScopeAdIds).toEqual(["el-ship"]);
    expect(r.notEligible.map(x => x.AdID).sort()).toEqual([...NOT_ELIGIBLE].sort());
    expect(r.outOfScope.map(x => x.AdID)).toEqual(["bug-ne"]);
  });

  // The non-eligible PiRows are passed in too, to prove the sheets still filter them.
  const build = async (rows = ROWS) =>
    XLSX.read(await buildOutputExcel(parse(rows), [piE("el-ship")], NOT_ELIGIBLE.map(piE)), { type: "buffer" });

  // Leak test for eligibility; the two sheets whose job is to list them are skipped.
  test("a not-Eligible merchant is on NO sheet except 'Not Eligible (Out of Scope)'", async () => {
    const wb = await build();
    const leaks: string[] = [];
    for (const name of wb.SheetNames) {
      if (name === "Not Eligible (Out of Scope)") continue;
      // 2026-11-04, ops: Safe + Cosmos Onboarded but not Eligible — listing them is the point
      // (not-eligible-safe.spec.ts).
      if (name === "Not Eligible - Safe Onboarded") continue;
      const text = textOfE(wb, name);
      for (const id of [...NOT_ELIGIBLE, "bug-ne"]) if (new RegExp(`\\b${id}\\b`).test(text)) leaks.push(`${name} → ${id}`);
    }
    expect(leaks, `not-eligible merchants still displayed:\n  ${leaks.join("\n  ")}`).toEqual([]);
    expect(textOfE(wb, "Test Failed")).toMatch(/\bel-ship\b/);
  });

  // Worst-first bucket order with the raw value verbatim; the Bug Fixing row is not listed here.
  test("the new sheet buckets them worst-first, with the raw value verbatim — and never lists an out-of-scope state", async () => {
    const rows = XLSX.utils.sheet_to_json<Record<string, string>>(partSheet(await build(), "Not Eligible (Out of Scope)"));
    expect(rows.map(r => [r.adID, r.Eligibility])).toEqual([
      ["ne-ship", "Not Eligible"], ["ip-proc", "In Progress"], ["unk-mt", "Unknown"], ["oth-flight", "Other"],
    ]);
    expect(rows.find(r => r.adID === "oth-flight")!["isEligible (CosmosMetadata, verbatim)"]).toBe("PendingReview");
    expect(rows.find(r => r.adID === "unk-mt")!["isEligible (CosmosMetadata, verbatim)"]).toBe("(key absent or unreadable)");
    expect(rows.find(r => r.adID === "unk-mt")!["Why It Is Out of Scope"]).toMatch(/UNKNOWN is never treated as Eligible/);
    expect(rows.map(r => r.adID)).not.toContain("bug-ne");
  });

  // §8 written even when empty.
  test("it is written even when every merchant is Eligible", async () => {
    const wb = await build([row("el-ship", "Shipped", { CosmosMetadata: cm("Eligible") })]);
    expect(wb.SheetNames).toContain("Not Eligible (Out of Scope)");
    expect(XLSX.utils.sheet_to_json(partSheet(wb, "Not Eligible (Out of Scope)"))).toEqual([]);
  });

  test("the Summary counts them per bucket — removed, never dropped", async () => {
    const text = textOfE(await build(), "Summary");
    expect(text).toContain("Not eligible (removed) — only CosmosMetadata isEligible \"Eligible\" is in scope");
    for (const b of ["Not Eligible", "In Progress", "Unknown", "Other"]) expect(text, b).toContain(`↳ ${b}`);
  });
});
