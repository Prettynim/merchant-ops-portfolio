/**
 * tests/woo-credentials-move.spec.ts — ops, 2026-12-17 (item 9 of the UX review): "WooCommerce credentials not found"
 * merchants need no email. In Blocked on Merchant ⇒ no action. In any other worked state ⇒ a reviewed move to
 * Blocked on Merchant. Both forms of the error (`isClientBlocked`): the failed ingestion step's own text, and the
 * Product Index "not reached" row that carries it upstream.
 */
import { test, expect } from "@playwright/test";
import { buildFixQueue, categorize, type ParsedResult } from "../tools/modules/mcp-validation";
import { isClientBlocked, type PiRow } from "../tools/modules/product-index";

type Row = Record<string, string>;
const row = (o: Partial<Row> & { AdID: string }): Row => ({
  Status: "Processing", Experience: "MCP", Platform: "WooCommerce", ReadinessRead: "Yes",
  CosmosMetadata: JSON.stringify({ isEligible: "Eligible", status: "Onboarded", clarityProjectId: "p1" }), SafetyCheckStatus: "Safe",
  EnrichmentStage2Status: "NotStarted", IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True", IsJSEnabled: "True", ...o,
});
const parse = (rows: Row[]): ParsedResult => categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });
const CRED = "Failed to fetch products: WooCommerce credentials not found for advertiser x (demo)";
const stepPi = (adID: string): PiRow => ({
  adID, verdict: "failed", statusLabel: "", errorDetails: "", skippedSteps: [],
  failedSteps: [{ stepName: "productIngestion", status: "Failed", errorMessage: CRED }],
  missingRequired: [], allSteps: [{ stepName: "productIngestion", status: "Failed", errorMessage: CRED }],
  readinessEnrichmentStatus: "", discussionRead: true, manualTriggers: [], webhookVerdict: "registered",
} as unknown as PiRow);
const notReachedPi = (adID: string): PiRow => ({
  adID, verdict: "not_reached", statusLabel: "Blocked — upstream ingestion", errorDetails: CRED, skippedSteps: [],
  failedSteps: [], missingRequired: [], allSteps: [], readinessEnrichmentStatus: "", discussionRead: true,
  manualTriggers: [], webhookVerdict: "registered",
} as unknown as PiRow);

test("WooCommerce credentials not found: outside Blocked on Merchant → a reviewed move; inside → nothing", () => {
  const P = parse([
    row({ AdID: "shop-proc-example-com" }),
    row({ AdID: "shop-mt-example-com", Status: "Merchant Testing" }),
    row({ AdID: "shop-live-example-com", Status: "Shipped" }),
    row({ AdID: "shop-up-example-com", Status: "Processing" }),
    row({ AdID: "shop-bom-example-com", Status: "Blocked on Merchant" }),
  ]);
  const PI = [stepPi("shop-proc-example-com"), stepPi("shop-mt-example-com"), stepPi("shop-live-example-com"),
    notReachedPi("shop-up-example-com"), stepPi("shop-bom-example-com")];
  for (const r of PI) expect(isClientBlocked(r), r.adID).toBe(true);
  const q = buildFixQueue(P, PI);
  const mv = new Map(q.move.filter(m => m.target === "Blocked on Merchant").map(m => [m.adID, m]));
  expect([...mv.keys()].sort()).toEqual(["shop-live-example-com", "shop-mt-example-com", "shop-proc-example-com", "shop-up-example-com"]);
  expect(mv.get("shop-proc-example-com")!.why).toMatch(/WooCommerce credentials not found/);
  // A LIVE merchant starts unticked (confirm first); the others are ticked.
  expect(mv.get("shop-live-example-com")!.confirm).toBe(true);
  expect(mv.get("shop-proc-example-com")!.confirm).toBe(false);
  // Already in Blocked on Merchant: no move, no retrigger, no email.
  expect(q.move.some(m => m.adID === "shop-bom-example-com")).toBe(false);
  expect(q.walk.some(w => w.adID === "shop-bom-example-com")).toBe(false);
  expect(q.manual.some(m => m.adID === "shop-bom-example-com")).toBe(false);
});
