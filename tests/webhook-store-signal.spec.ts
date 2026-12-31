/**
 * G3 — webhook errors that mean the STORE is gone (2026-12-03, ops):
 *
 *   Unexpected error: Shopify Admin API error (402 PaymentRequired): {"errors":"Unavailable Shop"}
 *   Unexpected error: No such host is known.
 *
 * Both used to read as a bare webhook UNKNOWN. webhookStoreSignal() reads them with the same
 * merchant-side rules as ingestion and returns a HINT — the verdict is unchanged, so an UNKNOWN is
 * still never registered. 12+ topics missing is a hint too ("chances are the site is not
 * accessible; ~3 missing is normally retriggerable").
 */
// Pins: OPERATING-RULES.md §2c ('A webhook error can say the STORE is gone' and '…a revoked app
// token is the MERCHANT's, not a dead store') and §1 (merchant wording is filed merchant-side only
// on ingestion steps). Modules: product-index.ts (classifyWebhookResult, webhookStoreSignal,
// classifyIngestError, WEBHOOK_ALL_MISSING, WEBHOOK_REAUTH_SIGNAL) and webhook-list.ts
// (webhookRows, registerPlan). The signal is a HINT: it never changes the verdict.
import { test, expect } from "@playwright/test";
import { classifyWebhookResult, webhookStoreSignal, classifyIngestError, WEBHOOK_ALL_MISSING, WEBHOOK_REAUTH_SIGNAL,
         merchantIngestBlocker, isMerchantBlocked, storefrontSuspectKind, storefrontProbeKind, type PiRow, type StepIssue } from "../tools/modules/product-index";
import { webhookRows, registerPlan } from "../tools/modules/webhook-list";

// Fixtures: the two verbatim webhook-check errors from the 2026-12-03 report, and a topic list builder.
const E402 = 'Unexpected error: Shopify Admin API error (402 PaymentRequired): {"errors":"Unavailable Shop"}';
const EDNS = "Unexpected error: No such host is known.";
const topics = (n: number) => Array.from({ length: n }, (_, i) => `topic_${i + 1}`);

// Scenario: 402 Unavailable Shop => store signal; verdict stays UNKNOWN.
test("402 Unavailable Shop on a webhook check → shop-unavailable signal; the verdict stays UNKNOWN", () => {
  const c = classifyWebhookResult({ status: "error", message: E402 });
  expect(c.verdict).toBe("unknown");
  expect(webhookStoreSignal(c.verdict, c.detail)).toMatch(/^Shopify shop unavailable \(402\)/);
});

// Scenario: DNS failure => 'Domain does not resolve' signal.
test("No such host is known → domain does not resolve", () => {
  const c = classifyWebhookResult({ status: "error", message: EDNS });
  expect(webhookStoreSignal(c.verdict, c.detail)).toMatch(/^Domain does not resolve/);
});

// Fixture: the revoked-refresh-token message (the shop is usually up).
const EREAUTH = "Unexpected error: Refresh token expired or revoked for shop sample-store.example. Merchant must re-authenticate.";

// Scenario: revoked token => re-auth signal (Blocked on Merchant), never Store Unavailable.
test("Refresh token expired / revoked → re-authenticate signal (Blocked on Merchant, not Store Unavailable); verdict stays UNKNOWN", () => {
  const c = classifyWebhookResult({ status: "error", message: EREAUTH });
  expect(c.verdict).toBe("unknown");
  expect(webhookStoreSignal(c.verdict, c.detail)).toBe(WEBHOOK_REAUTH_SIGNAL);
  expect(WEBHOOK_REAUTH_SIGNAL).toMatch(/Blocked on Merchant, not Store Unavailable/);
});

// 2026-12-10, ops (anchor sample-store.example, Blocked on Merchant): the SAME wording failed
// Product Ingestion + Shop Policies. Validated there now — filed merchant-side, never probed.
const reauthPi = (adID: string, msg: string): PiRow => ({
  adID, verdict: "failed", statusLabel: "Failed", errorDetails: "",
  failedSteps: [{ stepName: "productIngestion", status: "Failed", errorMessage: msg } as StepIssue],
  skippedSteps: [], missingRequired: [], allSteps: [], readinessEnrichmentStatus: "", discussionRead: true,
} as PiRow);
test("re-auth on an INGESTION step is merchant-side (2026-12-10) — and never storefront-probed", () => {
  const msg = "Refresh token expired or revoked for shop sample-store.example. Merchant must re-authenticate.";
  expect(classifyIngestError("productIngestion", msg).verdict).toBe("Merchant");
  const pr = reauthPi("sample-store.example", msg);
  expect(merchantIngestBlocker(pr)?.kind).toBe("shopify_reauth");
  expect(isMerchantBlocked(pr)).toBe(true);
  expect(storefrontSuspectKind(pr)).toBe("");
  expect(storefrontProbeKind(pr)).toBe("");
});

// 2026-12-10, ops: "402 Unavailable Shop seems hit and miss — make sure the page is open". A
// webhook UNKNOWN that claims the shop is gone earns the browser probe too; a re-auth does not.
test("a webhook 'Unavailable Shop' earns the storefront probe; a webhook re-auth does not", () => {
  const clean = (o: Partial<PiRow>): PiRow => ({ ...reauthPi("sample-store.example", ""), failedSteps: [], ...o } as PiRow);
  expect(storefrontProbeKind(clean({ webhookVerdict: "unknown", webhookDetail: E402 }))).toBe("webhook: shop_unavailable");
  expect(storefrontProbeKind(clean({ webhookVerdict: "unknown", webhookDetail: EREAUTH }))).toBe("");
  expect(storefrontProbeKind(clean({ webhookVerdict: "registered", webhookDetail: E402 }))).toBe("");
});

// Scenario: a re-auth row in the pasted-list tool is never registered.
test("Merchant Fixer list: a re-auth row is never registered", () => {
  const rows = webhookRows(["sample-store.example"], [{ advertiserId: "sample-store.example", status: "error", message: EREAUTH }], new Map());
  expect(rows[0].storeSignal).toBe(WEBHOOK_REAUTH_SIGNAL);
  expect(registerPlan(rows).fire).toEqual([]);
});

// Scenario: indeterminate errors (502, 401, generic). Guards: inventing a store cause for UNKNOWN.
test("an indeterminate error (502 / 401) carries no store signal — UNKNOWN is not invented into a cause", () => {
  for (const m of ["Shopify returned 502 Bad Gateway", "Unauthorized (401)", "webhook status error"]) {
    expect(webhookStoreSignal("unknown", m), m).toBe("");
  }
});

// Scenario: 12+ missing topics is a 'check the storefront' hint; 3 missing is ordinary work.
test(`${WEBHOOK_ALL_MISSING}+ topics missing is a hint; a few missing is not`, () => {
  const all = classifyWebhookResult({ status: "missing_webhooks", missingWebhooks: topics(12) });
  const few = classifyWebhookResult({ status: "missing_webhooks", missingWebhooks: topics(3) });
  expect(all.verdict).toBe("missing");
  expect(webhookStoreSignal(all.verdict, all.detail)).toMatch(/12 webhook topics missing — check the storefront/);
  expect(webhookStoreSignal(few.verdict, few.detail)).toBe("");
  expect(webhookStoreSignal("registered", "")).toBe("");
});

// Scenario: the Merchant Fixer list. Signals ride on the rows; the two UNKNOWNs are skipped and
// only the ordinary 3-missing merchant is registered.
test("Merchant Fixer list: the signal rides on the row and an UNKNOWN is still never registered", () => {
  const rows = webhookRows(["sample-store.example", "sample-store.example", "sample-store.example"], [
    { advertiserId: "sample-store.example", status: "error", message: E402 },
    { advertiserId: "sample-store.example", status: "error", message: EDNS },
    { advertiserId: "sample-store.example", status: "missing_webhooks", missingWebhooks: topics(3) },
  ], new Map());
  const by = new Map(rows.map(r => [r.adID, r]));
  expect(by.get("sample-store.example")!.storeSignal).toMatch(/Shopify shop unavailable/);
  expect(by.get("sample-store.example")!.detail).toContain("⚠");
  expect(by.get("sample-store.example")!.storeSignal).toMatch(/Domain does not resolve/);
  expect(by.get("sample-store.example")!.storeSignal).toBe("");
  const plan = registerPlan(rows);
  expect(plan.fire).toEqual(["sample-store.example"]);
  expect(plan.skip.map(s => s.adID).sort()).toEqual(["sample-store.example", "sample-store.example"]);
});

// Scenario: the 402 wording on Product Ingestion IS merchant-side (ingestion rules apply there).
test("the same 402 wording on a Product Ingestion error is merchant-side: Shopify shop unavailable", () => {
  const c = classifyIngestError("productIngestion", E402);
  expect(c.verdict).toBe("Merchant");
  expect(c.label).toBe("Shopify shop unavailable (402)");
});
