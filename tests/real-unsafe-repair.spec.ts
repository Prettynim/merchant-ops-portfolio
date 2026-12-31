/**
 * tests/real-unsafe-repair.spec.ts
 *
 * "If alkalomo made the comment, this is not a real unsafe." (2026-10-26, ops.) Anchor:
 *   alkalomo · 8/25/2026 — Status changed from "Blocked on Safety" to "Processing" —
 *   Projection repair: … no active safety block; the MerchantPortal status was stale.
 *
 * Pinned: `safetyRepairOf` finds only a repair author's move OUT of Blocked on Safety; a
 * found repair makes the row `repair_cleared` (off the real list); an UNREAD Discussion
 * leaves it REAL and says so — never a clearance on a guess.
 *
 * Pure logic. Run with: npm run test:unit
 */

// Pins: OPERATING-RULES.md §7e ('Two more ways out of Real Unsafe': Cosmos Onboarded and a
// Discussion status repair). Modules: product-index.ts (safetyRepairOf, realUnsafeKind) and
// mcp-validation.ts (realUnsafeRows). 'alkalomo' is the configured repair author
// (SAFETY_REPAIR_USERS); it is the code's default when MCP_SAFETY_REPAIR_USERS is unset, so
// these tests fail if that env var is set in the shell running them.
import { test, expect } from "@playwright/test";
import { safetyRepairOf, realUnsafeKind } from "../tools/modules/product-index";
import { categorize, realUnsafeRows } from "../tools/modules/mcp-validation";

// Fixture: the Discussion entry text of a projection repair moving a merchant OUT of Blocked on Safety.
const ANCHOR = 'Status changed from "Blocked on Safety" to "Processing" — Projection repair: merchant is onboarded and healthy in Cosmos with no active safety block; the MerchantPortal status was stale.';

// Scenario: both the author AND the move out of Blocked on Safety are required. Guards: any
// user's comment, or any status change by the repair user, clearing a real unsafe merchant.
test("safetyRepairOf — the author AND the move out of Blocked on Safety", () => {
  expect(safetyRepairOf([{ user: "alkalomo", timestamp: "2026-08-25T15:09:41Z", text: ANCHOR }])?.user).toBe("alkalomo");
  expect(safetyRepairOf([{ user: "someoneelse", timestamp: "2026-08-25T15:09:41Z", text: ANCHOR }])).toBeNull();
  expect(safetyRepairOf([{ user: "alkalomo", timestamp: "2026-08-25T15:09:41Z",
    text: 'Status changed from "Processing" to "Merchant Testing"' }])).toBeNull();
  expect(safetyRepairOf(null)).toBeNull();
});

// Scenario: precedence — the 4th arg (repair found) clears, but an ATS override still wins.
test("realUnsafeKind — a repair clears, the ATS override still wins", () => {
  const none = JSON.stringify({ isEligible: "Eligible" });
  expect(realUnsafeKind("Processing", "Unsafe", none)).toBe("real_unsafe");
  expect(realUnsafeKind("Processing", "Unsafe", none, true)).toBe("repair_cleared");
  const ov = JSON.stringify({ safetyOverride: { by: "x", at: "", reasonCode: "FALSE_POSITIVE_CONFIRMED", reason: "", overrideId: "1" } });
  expect(realUnsafeKind("Processing", "Unsafe", ov, true)).toBe("ats_cleared");
});

// Scenario: Cosmos status Onboarded => SAFE even in Blocked on Safety (listed there as stale);
// blank Cosmos status changes nothing; an empty blob is override UNKNOWN.
test("Cosmos status Onboarded ⇒ SAFE, inside Blocked on Safety too; blank changes nothing", () => {
  const onb = JSON.stringify({ isEligible: "Eligible", status: "Onboarded" });
  expect(realUnsafeKind("Processing", "Unsafe", onb)).toBe("cosmos_onboarded");
  expect(realUnsafeKind("Blocked on Safety", "Unsafe", onb)).toBe("cosmos_onboarded");
  expect(realUnsafeKind("Blocked on Safety", "Unsafe", JSON.stringify({ status: "" }))).toBeNull();
  expect(realUnsafeKind("Processing", "Unsafe", "")).toBe("override_unknown");

  const base = { Experience: "MCP", Platform: "Shopify", SafetyCheckStatus: "Unsafe",
    EnrichmentStage2Status: "", IsBrandVoiceEnabled: "", IsClientConfigEnabled: "" };
  const rep = realUnsafeRows(categorize([
    { ...base, AdID: "sample-store.example", Status: "Blocked on Safety", CosmosMetadata: onb },
    { ...base, AdID: "sample-store.example",   Status: "Blocked on Safety", CosmosMetadata: JSON.stringify({ isEligible: "Eligible" }) },
  ], { sheetName: "Index", sheetNames: ["Index"], reupload: false }));
  expect(rep.cosmosOnboarded.map(x => x.adID)).toEqual(["sample-store.example"]);
  expect(rep.real).toEqual([]);
  expect(rep.inBlockedOnSafety).toBe(1);
});

// Scenario: export columns SafetyRepairRead/SafetyRepair drive the list. Guards: an UNREAD
// Discussion being treated as cleared — it stays real and is labelled UNREAD.
test("Real Unsafe sheet input — repaired off the list, UNREAD stays real and labelled", () => {
  const base = { Status: "Processing", Experience: "MCP", Platform: "Shopify",
    CosmosMetadata: JSON.stringify({ isEligible: "Eligible" }), SafetyCheckStatus: "Unsafe",
    EnrichmentStage2Status: "", IsBrandVoiceEnabled: "", IsClientConfigEnabled: "" };
  const r = categorize([
    { ...base, AdID: "sample-store.example", SafetyRepairRead: "Yes", SafetyRepair: `alkalomo · 2026-08-25 · ${ANCHOR}` },
    { ...base, AdID: "sample-store.example", SafetyRepairRead: "No", SafetyRepair: "" },
    { ...base, AdID: "sample-store.example", SafetyRepairRead: "Yes", SafetyRepair: "" },
  ], { sheetName: "Index", sheetNames: ["Index"], reupload: false });
  const rep = realUnsafeRows(r);
  expect(rep.repaired.map(x => x.adID)).toEqual(["sample-store.example"]);
  expect(rep.real.map(x => x.adID).sort()).toEqual(["sample-store.example", "sample-store.example"]);
  expect(rep.real.find(x => x.adID === "sample-store.example")!.discussion).toMatch(/^UNREAD/);
});
