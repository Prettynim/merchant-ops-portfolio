/**
 * tests/block-revert.spec.ts
 *
 * "Some merchants I moved to Blocked revert back to Merchant Testing — track and note it,
 * I will review again; the rollout needs changing (Nada Kamel, Shopify only)." (2026-10-27, ops.)
 *
 * Pinned: `blockRevertOf` reads the LAST ended block episode and who ended it; automation
 * ⇒ listed, a person ⇒ counted only, no user ⇒ UNKNOWN and listed; the rollout owner is
 * named for Shopify only; an unread Discussion is UNKNOWN, never "not reverted".
 *
 * Pure logic. Run with: npm run test:unit
 *
 * Rule: OPERATING-RULES.md §7e "Block Reverted" — blockRevertOf / rolloutOwner in
 * tools/modules/product-index.ts, blockRevertRows in tools/modules/mcp-validation.ts. Scope is
 * Merchant-Side Ingestion merchants only (2026-10-28) within the last 24h (2026-10-29).
 * Fixture `Disc*` columns are what the live pull writes onto a brand row after reading the
 * Discussion (the per-merchant activity log); a row without them = Discussion NOT read.
 */

import { test, expect } from "@playwright/test";
import { blockRevertOf, rolloutOwner } from "../tools/modules/product-index";
import type { PiRow, StepIssue } from "../tools/modules/product-index";
import { categorize, blockRevertRows } from "../tools/modules/mcp-validation";

// The anchor's revert (2026-10-11T13:08:05Z) sits inside the 24h window ending here.
const NOW = Date.parse("2026-10-12T00:00:00Z");

// 2026-10-28, ops: Block Reverted lists Merchant-Side Ingestion merchants ONLY.
const SUSPENDED =
  "Storefront for 'x.ir' returned a non-JSON payload (HTTP 200, content-type: none). " +
  "The cause is undetermined: it may be a maintenance page, redirect, missing REST route or origin error. " +
  'Payload starts: <!DOCTYPE html> <html> <head> <title>Account Suspended</title>';
// PiRow factory: merchantSide=true gives a productIngestion failure with the suspended-host page
// above (a merchant-side blocker per §1); false gives a clean index read.
const piRow = (adID: string, merchantSide: boolean): PiRow => ({
  adID, verdict: merchantSide ? "failed" : "success", statusLabel: "", errorDetails: "",
  failedSteps: merchantSide ? [{ stepName: "productIngestion", status: "Failed", errorMessage: SUSPENDED } as StepIssue] : [],
  skippedSteps: [], missingRequired: [], allSteps: [], readinessEnrichmentStatus: "",
} as unknown as PiRow);

// The Discussion API is newest-first.
const ANCHOR = [
  { type: "status_change", user: "tests_finished_notification_processor", timestamp: "2026-10-11T13:08:05Z",
    text: 'Status changed from "Blocked on Safety" to "Merchant Testing" (tests_finished_pass)' },
  { type: "status_change", user: "v-youngki", timestamp: "2026-07-29T12:20:58Z",
    text: 'Status changed from "Merchant Testing" to "Blocked on Safety" — Unsafe' },
];

// The anchor: blocked by a person, unblocked by the test-finished automation ⇒ automated revert.
test("blockRevertOf — the anchor reads as an automated revert", () => {
  const r = blockRevertOf(ANCHOR)!;
  expect(r).toMatchObject({ blockState: "Blocked on Safety", fromState: "Merchant Testing", blockedBy: "v-youngki",
    reason: "Unsafe", unblockedBy: "tests_finished_notification_processor", unblockVia: "tests_finished_pass",
    toState: "Merchant Testing", automated: true });
});

// No ended block ⇒ null (nothing to report); a person ⇒ automated=false; blank user ⇒ null
// (UNKNOWN who ended it — must not read as either).
test("blockRevertOf — still blocked / never blocked / a person unblocked", () => {
  expect(blockRevertOf([ANCHOR[1]])).toBeNull();
  expect(blockRevertOf([])).toBeNull();
  expect(blockRevertOf(null)).toBeNull();
  const human = [{ ...ANCHOR[0], user: "alkalomo" }, ANCHOR[1]];
  expect(blockRevertOf(human)!.automated).toBe(false);
  const blank = [{ ...ANCHOR[0], user: "" }, ANCHOR[1]];
  expect(blockRevertOf(blank)!.automated).toBeNull();
});

// The owner is only known for Shopify; any other platform says so and names UNKNOWN.
test("rolloutOwner — Nada Kamel for Shopify only", () => {
  expect(rolloutOwner("Shopify")).toMatch(/^Nada Kamel/);
  expect(rolloutOwner("WooCommerce")).toMatch(/^NOT Nada Kamel.*WooCommerce.*UNKNOWN/);
  expect(rolloutOwner("Non-Shopify (unknown)")).toMatch(/^NOT/);
});

// Fixture: rev = automated revert (listed); human = a person unblocked (counted only);
// unread = no Disc* columns (UNKNOWN); healthy = reverted but no merchant-side blocker (skipped);
// noindex = no PiRow at all (ingestion UNKNOWN, counted, never listed).
test("blockRevertRows — automated listed, person counted, unread UNKNOWN", () => {
  const base = { Status: "Merchant Testing", Experience: "MCP", Platform: "Shopify",
    CosmosMetadata: JSON.stringify({ isEligible: "Eligible" }), SafetyCheckStatus: "Unsafe",
    EnrichmentStage2Status: "", IsBrandVoiceEnabled: "", IsClientConfigEnabled: "" };
  const enc = (items: unknown[]) => JSON.stringify(blockRevertOf(items));
  const r = categorize([
    { ...base, AdID: "sample-store.example", SafetyRepairRead: "Yes", SafetyRepair: "", DiscBlockRevert: enc(ANCHOR),
      DiscRollout: JSON.stringify([{ at: "2026-10-12T00:00:00Z", kind: "applied", percent: 100, text: "" }]) },
    { ...base, AdID: "sample-store.example", SafetyRepairRead: "Yes", SafetyRepair: "",
      DiscBlockRevert: enc([{ ...ANCHOR[0], user: "alkalomo" }, ANCHOR[1]]), DiscRollout: "[]" },
    { ...base, AdID: "sample-store.example" },
    { ...base, AdID: "sample-store.example", SafetyRepairRead: "Yes", SafetyRepair: "", DiscBlockRevert: enc(ANCHOR), DiscRollout: "[]" },
    { ...base, AdID: "sample-store.example", SafetyRepairRead: "Yes", SafetyRepair: "", DiscBlockRevert: enc(ANCHOR), DiscRollout: "[]" },
  ], { sheetName: "Index", sheetNames: ["Index"], reupload: false });
  const pi = [piRow("sample-store.example", true), piRow("sample-store.example", true),
    piRow("sample-store.example", true), piRow("sample-store.example", false)];
  const rep = blockRevertRows(r, pi, null, NOW);
  expect(rep.rows.map(x => x.adID)).toEqual(["sample-store.example"]);
  expect(rep.rows[0].owner).toMatch(/^Nada Kamel/);
  expect(rep.rows[0].rolloutPct).toBe(100);
  expect(rep.rows[0].merchantSide).not.toBe("");
  expect(rep.humanUnblocked).toBe(1);
  expect(rep.notRead).toBe(1);
  expect(rep.notMerchantSide).toBe(1);   // healthy — reverted, but no merchant-side blocker
  expect(rep.ingestUnknown).toBe(1);     // noindex — no PiRow: UNKNOWN, not listed
});

// A merchant only found by the opt-in out-of-scope probe (Blocked on Merchant) must count once
// that probe's PiRows are passed; without them it is not listed.
test("blockRevertRows — the out-of-scope probe's rows count as Merchant-Side Ingestion", () => {
  const r = categorize([
    { AdID: "sample-store.example", Status: "Blocked on Merchant", Experience: "MCP", Platform: "Shopify",
      CosmosMetadata: JSON.stringify({ isEligible: "Eligible" }), SafetyCheckStatus: "Safe",
      EnrichmentStage2Status: "", IsBrandVoiceEnabled: "", IsClientConfigEnabled: "",
      SafetyRepairRead: "Yes", SafetyRepair: "", DiscBlockRevert: JSON.stringify(blockRevertOf(ANCHOR)), DiscRollout: "[]" },
  ], { sheetName: "Index", sheetNames: ["Index"], reupload: false });
  expect(blockRevertRows(r, [], null, NOW).rows).toHaveLength(0);
  expect(blockRevertRows(r, [], [piRow("sample-store.example", true)], NOW).rows.map(x => x.adID)).toEqual(["sample-store.example"]);
});

// 2026-10-29, ops: "track on last 24 hours date/time only".
// Window edges: exactly 24h before NOW is inside; one second earlier is outside; an empty
// timestamp is age UNKNOWN (own count), never treated as "old".
test("blockRevertRows — only reverts in the last 24h; no timestamp is UNKNOWN, not old", () => {
  const at = (iso: string) => JSON.stringify(blockRevertOf([{ ...ANCHOR[0], timestamp: iso }, ANCHOR[1]]));
  const base = { Status: "Merchant Testing", Experience: "MCP", Platform: "Shopify",
    CosmosMetadata: JSON.stringify({ isEligible: "Eligible" }), SafetyCheckStatus: "Unsafe",
    EnrichmentStage2Status: "", IsBrandVoiceEnabled: "", IsClientConfigEnabled: "",
    SafetyRepairRead: "Yes", SafetyRepair: "", DiscRollout: "[]" };
  const r = categorize([
    { ...base, AdID: "sample-store.example", DiscBlockRevert: at("2026-10-11T12:00:00Z") },   // 12h before NOW
    { ...base, AdID: "sample-store.example",  DiscBlockRevert: at("2026-10-11T00:00:00Z") },   // exactly 24h — in
    { ...base, AdID: "sample-store.example",   DiscBlockRevert: at("2026-10-10T23:59:59Z") },   // just outside
    { ...base, AdID: "sample-store.example", DiscBlockRevert: at("") },
  ], { sheetName: "Index", sheetNames: ["Index"], reupload: false });
  const pi = ["fresh", "edge", "old", "notime"].map(s => piRow(`${s}.myshopify.com`, true));
  const rep = blockRevertRows(r, pi, null, NOW);
  expect(rep.rows.map(x => x.adID).sort()).toEqual(["sample-store.example", "sample-store.example"]);
  expect(rep.olderThanWindow).toBe(1);
  expect(rep.revertedAtUnknown).toBe(1);
  expect(rep.windowHours).toBe(24);
  expect(rep.since).toBe("2026-10-11T00:00:00.000Z");
});
