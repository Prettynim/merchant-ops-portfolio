/**
 * tests/webhook-list.spec.ts
 *
 * "for webhook, i would like to copy and paste the lists and check the webhook and trigger."
 * (2026-10-14, ops.) A pasted list → one verdict per adID → register only the MISSING ones.
 * UNKNOWN is never written and never reads as registered (§0).
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 */

// Pins: OPERATING-RULES.md §6 (footgun row: 'A pasted adID list carries URLs, BOM, U+200B,
// bullets'; 'https-' is a legal adID prefix, not a scheme) and the Merchant Fixer's pasted-list
// webhook tool (Architecture: /mf/webhooks/{check,register,export}). Module: webhook-list.ts
// (parseAdIdList, webhookRows, webhookCounts, registerPlan).
import { test, expect } from "@playwright/test";
import { parseAdIdList, registerPlan, webhookCounts, webhookRows } from "../tools/modules/webhook-list";

// Scenario: one pasted blob with a leading BOM, a bullet, a URL with path, a duplicate, a tab, a
// zero-width space before 'https-shop.com.au' and a quoted id. Guards: junk sticking to the first
// token, 'https-' being stripped as a scheme, and duplicates being counted silently.
test("a pasted list is canonicalised — URLs, BOM, bullets, case, duplicates", () => {
  const { ids, duplicates } = parseAdIdList(
    "﻿• https://example.invalid sample-store.example\t​https-shop.com.au ; \"sample-store.example\"");
  expect(ids).toEqual(["sample-store.example", "sample-store.example", "https-shop.com.au", "sample-store.example"]);
  expect(duplicates).toBe(1);
});

// Scenario: six asked ids — registered (portal casing differs), missing (with a last-registered
// timestamp), portal error, no result at all, failed batch (HTTP 502), non-Shopify (N/A).
// Guards: UNKNOWN reading as registered or being written; blank detail cells; only MISSING fires.
test("one row per asked id: registered · missing · UNKNOWN (no result / failed batch / portal error) · N/A", () => {
  const ids = ["sample-store.example", "sample-store.example", "sample-store.example", "sample-store.example", "sample-store.example", "woo.com.au"];
  const rows = webhookRows(ids, [
    { advertiserId: "OK.myshopify.com", status: "ok", missingWebhooks: [] },
    { advertiserId: "sample-store.example", status: "ok", missingWebhooks: ["orders/create", "app/uninstalled"] },
    { advertiserId: "sample-store.example", status: "error", message: "Shopify 401" },
  ], new Map([["sample-store.example", "HTTP 502"]]), a => a === "sample-store.example" ? "2026-10-01T10:00:00Z" : "");
  const v = Object.fromEntries(rows.map(r => [r.adID, r.verdict]));
  expect(v).toEqual({
    "sample-store.example": "registered", "sample-store.example": "missing", "sample-store.example": "unknown",
    "sample-store.example": "unknown", "sample-store.example": "unknown", "woo.com.au": "na",
  });
  expect(rows.every(r => r.detail)).toBe(true);                      // no cell blank without saying why
  expect(rows.find(r => r.adID === "sample-store.example")!.detail).toMatch(/HTTP 502/);
  expect(rows.find(r => r.adID === "sample-store.example")!.lastRegistered).toBe("2026-10-01T10:00:00Z");
  expect(webhookCounts(rows)).toEqual({ registered: 1, missing: 1, unknown: 3, na: 1 });

  const plan = registerPlan(rows);
  expect(plan.fire).toEqual(["sample-store.example"]);                // MISSING only
  expect(plan.skip).toHaveLength(5);                                 // every other id is named
  expect(plan.skip.filter(s => /UNKNOWN is never written/.test(s.reason))).toHaveLength(3);
});

