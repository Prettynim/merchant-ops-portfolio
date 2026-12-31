/**
 * tests/mf-merchant-testing.spec.ts
 *
 * "add Merchant fixer for Merchant Testing." (2026-09-30, ops.)
 *
 * The Merchant Fixer could not reach a Merchant Testing merchant at all. Its segments were
 * MCP-wide, Processing (split by experience), or one of the P4/P5 bands — so P2, which is
 * **in the default priority scope** and whose onboarding steps still gate the merchant
 * (§2b), had no segment. A missing step there is real work and the fixer had no route to it.
 *
 * Measured against the live portal on 2026-09-30:
 *
 *   status=Merchant Testing                 12,490
 *   status=Merchant Testing&experience=MCP   1,273   ← and the combined filter IS honoured
 *   status=Processing                         2,748
 *   status=Processing&experience=MCP             73
 *
 * So the split mirrors Processing's, and only the BA half (~11.2k) carries the bulk read
 * profile — the audit phase walks EVERY merchant in a segment (the cap limits WRITES, not
 * reads), which is the same ~26-minute grind the MCP tab had before 2026-09-29.
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 *
 * Rule: OPERATING-RULES.md §2b "Every worked band needs a REACHABLE segment" and "The CAP
 * limits WRITES, not READS". Module: tools/modules/merchant-fixer.ts — SEGMENTS (filter,
 * requireExperience / excludeMcp, bulk) and MF_SEG_BAND (the non-default band a segment is
 * wholly made of); retrigger-policy.ts statePriority / DEFAULT_PRIORITIES.
 */

import { test, expect } from "@playwright/test";
import { SEGMENTS, MF_SEG_BAND } from "../tools/modules/merchant-fixer";
import { statePriority, DEFAULT_PRIORITIES } from "../tools/modules/retrigger-policy";

// The two segment keys under test.
const MT_MCP = "merchant_testing_mcp";
const MT_BA  = "merchant_testing_ba";

// Segment definitions: names, URL encoding, client-side experience split, Processing mirror.
test.describe("Merchant Testing segments", () => {
  test("both halves exist and are named for what they target", () => {
    for (const key of [MT_MCP, MT_BA]) {
      expect(SEGMENTS[key], `segment "${key}" is missing`).toBeTruthy();
      expect(SEGMENTS[key].label).toMatch(/merchant testing/i);
    }
    expect(SEGMENTS[MT_MCP].label).toMatch(/MCP/);
    expect(SEGMENTS[MT_BA].label).toMatch(/non-MCP/i);
  });

  test("the status is URL-encoded — a raw space would be a filter the portal ignores", () => {
    // §6: /portal-api/merchants answers 200 with the ENTIRE fleet for a filter it does not
    // understand, so "Merchant Testing" unencoded would silently retarget the run.
    for (const key of [MT_MCP, MT_BA]) {
      expect(SEGMENTS[key].filter).toContain("status=Merchant%20Testing");
      expect(SEGMENTS[key].filter).not.toContain("Merchant Testing");
    }
  });

  test("the experience split is enforced CLIENT-SIDE on both halves", () => {
    // The server filter is not trusted on either side: `experience=` combined with
    // `status=` is not documented to be honoured, and there is no "not" filter at all.
    expect(SEGMENTS[MT_MCP].requireExperience).toBe("MCP");
    expect(SEGMENTS[MT_MCP].filter).toContain("experience=MCP");
    expect(SEGMENTS[MT_BA].excludeMcp).toBe(true);
    // The BA half must NOT ask the server to filter by experience — it asks for every
    // Merchant Testing merchant and drops the MCP ones itself.
    expect(SEGMENTS[MT_BA].filter).not.toContain("experience");
  });

  test("it mirrors the Processing pair exactly — same shape, different status", () => {
    // Processing is the precedent; a second shape here would be a second rule.
    expect(SEGMENTS[MT_MCP].requireExperience).toBe(SEGMENTS.processing_mcp.requireExperience);
    expect(SEGMENTS[MT_BA].excludeMcp).toBe(SEGMENTS.processing_ba.excludeMcp);
    expect(SEGMENTS[MT_MCP].filter.replace("Merchant%20Testing", "Processing"))
      .toBe(SEGMENTS.processing_mcp.filter);
    expect(SEGMENTS[MT_BA].filter.replace("Merchant%20Testing", "Processing"))
      .toBe(SEGMENTS.processing_ba.filter);
  });

  // Segments carry no batch= filter.
  test("no batch filter — these cover EVERY batch, as the others have since 2026-08-19", () => {
    for (const key of [MT_MCP, MT_BA]) expect(SEGMENTS[key].filter).not.toContain("batch");
  });
});

// Band bookkeeping: P2 is default, so MF_SEG_BAND must not list it, and every entry in the map
// must be a non-default band.
test.describe("Merchant Testing is P2, so it ticks no extra band", () => {
  test("it is inside the DEFAULT priority scope", () => {
    const band = statePriority("Merchant Testing");
    expect(band.pri).toBe(2);
    expect(DEFAULT_PRIORITIES).toContain(2);
  });

  test("…and is therefore ABSENT from the non-default band map", () => {
    // MF_SEG_BAND exists to tick a band a segment is entirely made of, because a segment
    // silently filtered to zero rows reads as "nothing to do" (§2b). Merchant Testing needs
    // no such rescue, and listing it would widen the write scope for no reason.
    expect(MF_SEG_BAND[MT_MCP]).toBeUndefined();
    expect(MF_SEG_BAND[MT_BA]).toBeUndefined();
    // The segments that DO need it still have it.
    expect(MF_SEG_BAND.blocked_safety).toBe(4);
    expect(MF_SEG_BAND.waitlisted).toBe(5);
    expect(MF_SEG_BAND.pending_analysis).toBe(5);
  });

  test("every band in the map is genuinely non-default", () => {
    for (const [key, pri] of Object.entries(MF_SEG_BAND)) {
      expect(DEFAULT_PRIORITIES, `${key} names P${pri}, which is already default`).not.toContain(pri);
    }
  });
});

// Throughput: only the large BA half opts into the bulk read profile; older segments unchanged.
test.describe("the bulk read profile is opt-in per segment", () => {
  test("only the ~11.2k BA half carries it", () => {
    expect(SEGMENTS[MT_BA].bulk).toBe(true);
    // 1,273 merchants finishes comfortably at the default settings, so it is left alone —
    // the same reasoning that keeps the MCP daily pull untuned.
    expect(SEGMENTS[MT_MCP].bulk).toBeFalsy();
  });

  test("no pre-existing segment was re-rated", () => {
    // Adding a segment must not change the load profile of the ones that already worked.
    for (const key of ["mcp", "processing_mcp", "processing_ba", "waitlisted",
                       "blocked_safety", "pending_analysis"]) {
      expect(SEGMENTS[key].bulk, `${key} must keep its original request profile`).toBeFalsy();
    }
  });
});
