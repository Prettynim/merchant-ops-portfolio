/**
 * tests/exclude-wordpress.spec.ts
 *
 * "I do not need WordPress merchants" (2026-10-26, ops) — MCP, All Processing / Merchant
 * Testing and All Waitlisted drop them so the run processes fewer merchants. Pinned here:
 *
 *   1. `isWordPressMerchant` — Platform names WordPress or AgentKind = content; a Woo value
 *      wins; both blank is UNKNOWN ⇒ KEPT;
 *   2. the three daily datasets opt in, nothing else does;
 *   3. `categorize` carves a PlatformExcluded row out of `allRows` / `inScope` and counts it;
 *      an upload (no such column) is untouched.
 *
 * Pure logic. Run with: npm run test:unit
 *
 * Rule: OPERATING-RULES.md §2 "WordPress is OUT of the three daily pulls" (+ Wix, 2026-11-03):
 * there is no retrigger tool for either platform, so a finding could not be fixed. Modules:
 * product-index.ts (isWordPressMerchant, isWixMerchant, excludedPlatformOf — the one
 * predicate) and mcp-validation.ts (categorize → ParsedResult.platformExcluded,
 * excludedBreakdown, LIVE_DATASETS[].excludePlatforms). The `PlatformExcluded` column in the
 * fixtures is what the live fetch stamps on a row; an uploaded export never has it.
 */

import { test, expect } from "@playwright/test";
import { isWordPressMerchant, isWixMerchant, excludedPlatformOf } from "../tools/modules/product-index";
import { categorize, excludedBreakdown, LIVE_DATASETS } from "../tools/modules/mcp-validation";

type Row = Record<string, string>;
// Default row: an in-scope Shopify commerce merchant in Processing.
const row = (over: Partial<Row> & { AdID: string }): Row => ({
  Status: "Processing", Experience: "MCP", Platform: "Shopify", AgentKind: "commerce",
  CosmosMetadata: JSON.stringify({ isEligible: "Eligible" }), SafetyCheckStatus: "Safe",
  EnrichmentStage2Status: "NotStarted", IsBrandVoiceEnabled: "", IsClientConfigEnabled: "",
  ...over,
});
// categorize() options for a live (not re-uploaded) Index sheet.
const meta = { sheetName: "Index", sheetNames: ["Index"], reupload: false };

// WordPress = Platform says WordPress OR AgentKind=content; a WooCommerce-on-WordPress store
// is commerce and kept; both blank is UNKNOWN and kept (never excluded on a guess).
test("isWordPressMerchant — portal fields only, UNKNOWN kept", () => {
  expect(isWordPressMerchant("WordPress", "")).toBe(true);
  expect(isWordPressMerchant("", "content")).toBe(true);
  expect(isWordPressMerchant("WordPress + WooCommerce", "content")).toBe(false);
  expect(isWordPressMerchant("WooCommerce", "commerce")).toBe(false);
  expect(isWordPressMerchant("Shopify", "commerce")).toBe(false);
  expect(isWordPressMerchant("", "")).toBe(false);
});

// Wix by Platform only; excludedPlatformOf must name Wix (not WordPress) for a Wix content agent.
test("Wix — same rule as WordPress, portal Platform only, UNKNOWN kept", () => {
  expect(isWixMerchant("Wix")).toBe(true);
  expect(isWixMerchant("")).toBe(false);
  expect(isWixMerchant("Shopify")).toBe(false);
  expect(excludedPlatformOf("Wix", "content")).toBe("Wix");      // not mislabelled WordPress
  expect(excludedPlatformOf("WordPress", "content")).toBe("WordPress");
  expect(excludedPlatformOf("", "content")).toBe("WordPress");
  expect(excludedPlatformOf("WooCommerce", "commerce")).toBe("");
  expect(excludedPlatformOf("", "")).toBe("");
});

// Both platforms leave allRows and are counted per platform for the Summary line.
test("categorize carves Wix out alongside WordPress, counted per platform", () => {
  const r = categorize([
    row({ AdID: "wp.example.com", Platform: "WordPress", AgentKind: "content", PlatformExcluded: "WordPress" }),
    row({ AdID: "shop.wixsite.com", Platform: "Wix", PlatformExcluded: "Wix" }),
    row({ AdID: "sample-store.example" }),
  ], meta);
  expect(r.allRows.map(x => x.AdID)).toEqual(["sample-store.example"]);
  expect(excludedBreakdown(r.platformExcluded)).toBe("WordPress 1 · Wix 1");
});

// Exactly these datasets opt in; a new dataset is not excluded by accident (list grew 2026-11-12
// and 2026-11-18).
test("only the three daily datasets exclude WordPress / Wix", () => {
  const on = Object.entries(LIVE_DATASETS).filter(([, d]) => d.excludePlatforms).map(([k]) => k).sort();
  expect(on).toEqual(["blocked_merchant_all", "blocked_merchant_nonmcp", "blocked_safety_all", "blocked_safety_nonmcp", "bugfixing_mcp", "bugfixing_nonmcp", "mcp",
    "nonmcp_merchanttesting", "nonmcp_processing", "pending_all", "pending_nonmcp", "processing_all", "waitlisted_nonmcp", "waitlisted_retrigger"]);   // + the non-MCP daily pulls 2026-12-28   // + the two Blocked pulls 2026-12-17   // + MCP Bug Fixing 2026-11-12, + MCP Pending Analysis 2026-11-18
});

// Carved-out rows leave allRows and inScope, and the internal flag column never reaches a sheet.
test("categorize carves PlatformExcluded rows out of every sheet input, counted", () => {
  const r = categorize([
    row({ AdID: "wp.example.com", Platform: "WordPress", AgentKind: "content", PlatformExcluded: "WordPress" }),
    row({ AdID: "sample-store.example" }),
  ], meta);
  expect(r.platformExcluded.map(x => x.AdID)).toEqual(["wp.example.com"]);
  expect(r.allRows.map(x => x.AdID)).toEqual(["sample-store.example"]);
  expect(r.inScopeAdIds).toEqual(["sample-store.example"]);
  expect(r.headers).not.toContain("PlatformExcluded");
});

// Upload safety: without the live flag nothing is excluded, even a WordPress row.
test("an upload without the flag is untouched — WordPress rows stay", () => {
  const r = categorize([row({ AdID: "wp.example.com", Platform: "WordPress", AgentKind: "content" })], meta);
  expect(r.platformExcluded).toEqual([]);
  expect(r.allRows).toHaveLength(1);
});
