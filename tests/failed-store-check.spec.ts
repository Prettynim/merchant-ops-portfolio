/**
 * tests/failed-store-check.spec.ts — ops, 2026-12-17 (item 7 of the UX review): a FAILED step whose error says the
 * shop may be gone (402 Unavailable Shop · 404 · DNS · token) gets its storefront checked — by the same "store suspects"
 * check the webhook 404 stores use, which also runs by itself after an index run. The browser decides (§7d):
 * DOWN ⇒ a reviewed Store Unavailable move · UP ⇒ a person reads the error · REVIEW / not checked ⇒ the card stays.
 */
import { test, expect } from "@playwright/test";
import path from "path";
import { pathToFileURL } from "url";
import { buildFixQueue, categorize, storeSuspectTargets, bomWebhookProbeTargets, setBomWebhookProbes, setStoreChecks,
  type ParsedResult } from "../tools/modules/mcp-validation";
import { failedStoreRoute, FAILED_STORE_SOURCE } from "../tools/modules/fix-manual-rules";
import type { PiRow, StorefrontProbe } from "../tools/modules/product-index";

type Row = Record<string, string>;
const row = (o: Partial<Row> & { AdID: string }): Row => ({
  Status: "Merchant Testing", Experience: "MCP", Platform: "Shopify", ReadinessRead: "Yes",
  CosmosMetadata: JSON.stringify({ isEligible: "Eligible", status: "Onboarded", clarityProjectId: "p1" }), SafetyCheckStatus: "Safe",
  EnrichmentStage2Status: "NotStarted", IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True", IsJSEnabled: "True", ...o,
});
const parse = (rows: Row[]): ParsedResult => categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });
const failedPi = (adID: string, stepName: string, errorMessage: string): PiRow => ({
  adID, verdict: "failed", statusLabel: "", errorDetails: "", skippedSteps: [],
  failedSteps: [{ stepName, status: "Failed", errorMessage }],
  missingRequired: [], allSteps: [{ stepName, status: "Failed", errorMessage }], readinessEnrichmentStatus: "", discussionRead: true,
  manualTriggers: [], webhookVerdict: "registered",
} as unknown as PiRow);
const probe = (verdict: string, probedAt = "2026-12-17T00:00:00Z"): StorefrontProbe =>
  ({ verdict, reason: verdict === "ACCESSIBLE" ? "storefront loaded" : "store unavailable page", probedAt } as unknown as StorefrontProbe);

const STORE = "sample-store.example", OURS = "sample-store.example";
const fixture = () => parse([row({ AdID: STORE }), row({ AdID: OURS })]);
const PI = [
  failedPi(STORE, "MetadataUpdate", 'Shopify Admin API error (402 PaymentRequired): {"errors":"Unavailable Shop"}'),
  failedPi(OURS, "MetadataUpdate", "Shopify StoreFront API error: 502 Bad Gateway"),
];
const importEsm = new Function("u", "return import(u)") as (u: string) => Promise<any>;
const board = async (q: unknown) => (await importEsm(pathToFileURL(path.join(__dirname, "..", "tools", "public", "app", "board.mjs")).href)).boardFrom(q);

test("failedStoreRoute: DOWN ⇒ move · UP ⇒ a person · REVIEW / not checked ⇒ the card stays, saying why", () => {
  expect(failedStoreRoute(probe("INACCESSIBLE"))).toMatchObject({ kind: "move", at: "2026-12-17" });
  expect(failedStoreRoute(probe("ACCESSIBLE"))).toMatchObject({ kind: "notice", card: "failed_store_up" });
  expect(failedStoreRoute(probe("REVIEW"))).toMatchObject({ kind: "notice", card: "failed_store", note: expect.stringMatching(/confirm by hand/) });
  expect(failedStoreRoute(undefined)).toMatchObject({ kind: "notice", card: "failed_store", note: expect.stringMatching(/UNKNOWN/) });
});

test("the store-suspects check opens the failed-step stores too — never one whose failure is ours", () => {
  const P = fixture();
  expect(bomWebhookProbeTargets(P, PI).map(t => t.adID)).toEqual([]);   // no webhook suspect here
  expect(storeSuspectTargets(P, PI).map(t => t.adID)).toEqual([STORE]);
  expect(buildFixQueue(P, PI).failedStore).toEqual([STORE]);
  expect(storeSuspectTargets(P, null)).toEqual([]);                      // not indexed ⇒ nothing to open (UNKNOWN)
});

test("its answer drives the card: DOWN → Store Unavailable move (own source), UP → a person, unchecked → stays", async () => {
  const P = fixture();
  let q = buildFixQueue(P, PI);
  expect(q.notices.filter(n => n.card === "failed_store").map(n => n.adID)).toEqual([STORE]);
  expect(q.notices.find(n => n.card === "failed_store")!.text).toMatch(/not checked yet — UNKNOWN/);

  setBomWebhookProbes(P, new Map([[STORE, probe("INACCESSIBLE")]]));
  q = buildFixQueue(P, PI);
  const mv = q.move.filter(m => m.target === "Store Unavailable");
  expect(mv.map(m => [m.adID, m.source, m.confirm])).toEqual([[STORE, FAILED_STORE_SOURCE, false]]);
  expect(mv[0].reason).toMatch(/browser confirmed 2026-12-17 \(failed step: MetadataUpdate/);
  expect(q.notices.filter(n => n.adID === STORE).map(n => n.card)).toEqual([]);
  let b = await board({ loaded: true, indexed: true, ...q });
  expect(b.review.some((c: { id: string }) => c.id === `move:Store Unavailable\u0000${FAILED_STORE_SOURCE}`)).toBe(true);

  setBomWebhookProbes(P, new Map([[STORE, probe("ACCESSIBLE")]]));
  q = buildFixQueue(P, PI);
  expect(q.move.some(m => m.adID === STORE)).toBe(false);
  expect(q.notices.filter(n => n.card === "failed_store_up").map(n => n.adID)).toEqual([STORE]);
  b = await board({ loaded: true, indexed: true, ...q });
  expect(b.person.find((c: { id: string }) => c.id === "note:failed_store_up")).toMatchObject({ count: 1, action: "Copy adIDs" });

  // The newest answer wins across the two checks (Today's "Check stores" after the sweep).
  setStoreChecks(P, new Map([[STORE, probe("INACCESSIBLE", "2026-12-18T00:00:00Z")]]));
  q = buildFixQueue(P, PI);
  expect(q.move.filter(m => m.adID === STORE).map(m => m.source)).toEqual([FAILED_STORE_SOURCE]);
  setStoreChecks(P, new Map());
  setBomWebhookProbes(P, null);
});

// 2026-12-28, ops (ev0tcu-in): "Failed to retrieve store data" after a Product Ingestion — the reason appeared, so the run
// succeeded; then the browser decides: DOWN ⇒ Store Unavailable · UP ⇒ Blocked on Merchant. Even right after a retrigger.
test("'Failed to retrieve store data': a store error — DOWN ⇒ Store Unavailable, UP ⇒ Blocked on Merchant, also after a retrigger", async () => {
  const AD = "sample-store.example";
  const ERR = `Failed to retrieve store data for ${AD}`;
  const { failedStepOwner, STORE_DATA_LABEL } = await import("../tools/modules/product-index");
  expect(failedStepOwner("Product Ingestion", ERR)).toEqual({ side: "store", label: STORE_DATA_LABEL });
  expect(failedStoreRoute(probe("ACCESSIBLE"), ERR)).toMatchObject({ kind: "move_bom" });
  expect(failedStoreRoute(probe("ACCESSIBLE"), "402 Unavailable Shop")).toMatchObject({ kind: "notice", card: "failed_store_up" });   // unchanged
  expect(failedStoreRoute(probe("INACCESSIBLE"), ERR)).toMatchObject({ kind: "move" });

  const P = parse([row({ AdID: AD })]);
  // Product Ingestion was just sent (Discussion) and FAILED with this reason.
  const pi = { ...failedPi(AD, "Product Ingestion", ERR), manualTriggers: [{ step: "ProductIngestion", at: "2026-12-28T19:00:00Z", by: "x" }] } as unknown as PiRow;
  setBomWebhookProbes(P, new Map([[AD, probe("INACCESSIBLE", "2026-12-28T20:00:00Z")]]));
  let q = buildFixQueue(P, [pi]);
  expect(q.move.filter(m => m.adID === AD).map(m => [m.target, m.source])).toEqual([["Store Unavailable", FAILED_STORE_SOURCE]]);
  expect(q.notices.some(n => n.adID === AD && n.card === "retriggered_failed")).toBe(false);

  setBomWebhookProbes(P, new Map([[AD, probe("ACCESSIBLE", "2026-12-28T20:00:00Z")]]));
  q = buildFixQueue(P, [pi]);
  const mv = q.move.filter(m => m.adID === AD);
  expect(mv.map(m => [m.target, m.source, m.confirm])).toEqual([["Blocked on Merchant", FAILED_STORE_SOURCE, false]]);
  expect(mv[0].why).toMatch(/storefront UP .* store data could not be retrieved/);
  setBomWebhookProbes(P, null);
});

test("after a Product Ingestion send: a reason shown is SUCCESS with the next step; no error text stays FAILED NOW", async () => {
  const { verifyIngestAfter404 } = await import("../tools/modules/fix-manual-rules");
  const AD = "sample-store.example";
  const v = verifyIngestAfter404(failedPi(AD, "Product Ingestion", `Failed to retrieve store data for ${AD}`));
  expect(v.verdict).toBe("cleared");
  expect(v.why).toMatch(/^Product Ingestion ran and showed the reason: Failed to retrieve store data .* — next: the storefront is checked in the browser — down ⇒ Store Unavailable, up ⇒ Blocked on Merchant$/);
  expect(verifyIngestAfter404(failedPi(AD, "Product Ingestion", "")).verdict).toBe("failed_now");
});
