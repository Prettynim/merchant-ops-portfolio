/**
 * tests/today-coverage.spec.ts — "make sure these appear in Today" (ops, 2026-12-16).
 *
 * A merchant waiting on a browser check used to reach NO card until the check ran, and the Today
 * "Webhook suspects" check never answered a live webhook 404 / token merchant. Pure over a fixture:
 * buildFixQueue → boardFrom, no portal call.
 */
import { test, expect } from "@playwright/test";
import path from "path";
import { pathToFileURL } from "url";
import {
  buildFixQueue, categorize, bomWebhookProbeTargets, setBomWebhookProbes, setJsUnknownProbes, setStoreChecks,
  type ParsedResult,
} from "../tools/modules/mcp-validation";
import type { PiRow, StorefrontProbe } from "../tools/modules/product-index";

type Row = Record<string, string>;
const cosmos = (o: Record<string, unknown>) => JSON.stringify(o);
const row = (o: Partial<Row> & { AdID: string }): Row => ({
  Status: "Shipped", Experience: "MCP", Platform: "Shopify", ReadinessRead: "Yes",
  CosmosMetadata: cosmos({ isEligible: "Eligible", status: "Onboarded" }), SafetyCheckStatus: "Safe",
  EnrichmentStage2Status: "NotStarted", IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True", IsJSEnabled: "True", ...o,
});
const parse = (rows: Row[]): ParsedResult => categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });
const pi = (adID: string, o: Partial<PiRow> = {}): PiRow => ({
  adID, verdict: "passed", statusLabel: "", errorDetails: "", failedSteps: [], skippedSteps: [],
  missingRequired: [], allSteps: [], readinessEnrichmentStatus: "", discussionRead: true,
  manualTriggers: [], webhookVerdict: "registered", ...o,
} as unknown as PiRow);
const probe = (verdict: StorefrontProbe["verdict"]): StorefrontProbe =>
  ({ verdict, reason: verdict === "ACCESSIBLE" ? "storefront loaded" : "store unavailable page", probedAt: "2026-12-16T00:00:00Z" } as unknown as StorefrontProbe);

const NF = "sample-store.example", TOK = "sample-store.example", JSU = "sample-store.example";
const fresh = () => parse([
  row({ AdID: NF }),
  row({ AdID: TOK, Status: "Merchant Testing" }),
  row({ AdID: JSU, IsJSEnabled: "" }),
]);
const PI = [
  pi(NF, { webhookVerdict: "unknown", webhookDetail: "Shopify Admin API error (404 NotFound)" } as Partial<PiRow>),
  pi(TOK, { webhookVerdict: "unknown", webhookDetail: "Token for shop sample-store.example is temporarily unavailable: Analytics token service configuration is invalid" } as Partial<PiRow>),
  pi(JSU),
];

const importEsm = new Function("u", "return import(u)") as (u: string) => Promise<any>;
const APP = path.join(__dirname, "..", "tools", "public", "app");
const board = async (q: unknown) => (await importEsm(pathToFileURL(path.join(APP, "board.mjs")).href)).boardFrom(q);

test("before any browser check: the webhook 404 / token stores and the JS Unknown merchant are on Today", async () => {
  const P = fresh();
  const q = buildFixQueue(P, PI);
  const by = (c: string) => q.notices.filter(n => n.card === c).map(n => n.adID).sort();
  expect(by("storefront_unchecked")).toEqual([NF, TOK]);
  // JS Unknown is the weekly card now (2026-12-30): All Advertiser Configs first, no "not checked" card.
  expect(by("jsu_unchecked")).toEqual([]);
  expect(q.manual.filter(m => m.action === "jsu_weekly").map(m => [m.adID, m.key])).toEqual([[JSU, "CosmosDBOnboarding"]]);
  const b = await board({ loaded: true, indexed: true, ...q });
  const sf = b.person.find((c: { id: string }) => c.id === "note:storefront_unchecked");
  expect(sf).toMatchObject({ count: 2, action: "Check storefronts" });
  expect(b.person.find((c: { id: string }) => c.id === "note:jsu_unchecked")).toBeUndefined();
});

test("Today's 'Webhook suspects' check opens the live 404 / token stores too", () => {
  const P = fresh();
  expect(bomWebhookProbeTargets(P, PI).map(t => t.adID).sort()).toEqual([NF, TOK]);
});

test("its answers drive the cards: 404 UP → Product Ingestion · token UP → a person · DOWN → Store Unavailable", async () => {
  const P = fresh();
  setBomWebhookProbes(P, new Map([[NF, probe("ACCESSIBLE")], [TOK, probe("ACCESSIBLE")]]));
  let q = buildFixQueue(P, PI);
  expect(q.manual.filter(m => m.action === "ingest_after_404").map(m => m.adID)).toEqual([NF]);
  expect(q.notices.filter(n => n.card === "token_store_up").map(n => n.adID)).toEqual([TOK]);
  expect(q.notices.some(n => n.card === "storefront_unchecked")).toBe(false);
  const b = await board({ loaded: true, indexed: true, ...q });
  expect(b.review.some((c: { id: string }) => c.id === "manual:ingest_after_404")).toBe(true);
  expect(b.person.some((c: { id: string }) => c.id === "note:token_store_up")).toBe(true);

  setBomWebhookProbes(P, new Map([[NF, probe("INACCESSIBLE")]]));
  q = buildFixQueue(P, PI);
  expect(q.move.filter(m => m.target === "Store Unavailable").map(m => [m.adID, m.source])).toEqual([[NF, "Store Unavailable (Confirmed)"]]);
  expect(q.move.find(m => m.adID === NF)!.reason).toMatch(/webhook: (store_gone|shop_not_found)/);
  expect(q.notices.filter(n => n.card === "storefront_unchecked").map(n => n.adID)).toEqual([TOK]);
  setBomWebhookProbes(P, null);
});

test("the store check answers a webhook-store suspect too; the newest answer wins", () => {
  const P = fresh();
  setStoreChecks(P, new Map([[NF, probe("ACCESSIBLE")]]));
  const q = buildFixQueue(P, PI);
  expect(q.manual.filter(m => m.action === "ingest_after_404").map(m => m.adID)).toEqual([NF]);
  setStoreChecks(P, null);
});

test("after the JS Unknown check runs, the 'not checked' card goes; no index run lists no webhook suspect", () => {
  const P = fresh();
  setJsUnknownProbes(P, new Map());
  expect(buildFixQueue(P, PI).notices.some(n => n.card === "jsu_unchecked")).toBe(false);
  setJsUnknownProbes(P, null);
  const q = buildFixQueue(P, null);
  expect(q.notices.some(n => n.card === "storefront_unchecked")).toBe(false);
});

test("a Store Unavailable merchant is never a webhook probe target", () => {
  const P = parse([row({ AdID: NF, Status: "Store Unavailable" })]);
  expect(bomWebhookProbeTargets(P, [PI[0]])).toEqual([]);
});

// ── Parity with the export (2026-12-16): sheets NEXT never showed ─────────────────
test("JSON - Review and NE Safe Onboarded land on Today as person cards", async () => {
  const J = "sample-store.example", N = "sample-store.example";
  const P = parse([
    row({ AdID: J }),
    row({ AdID: N, CosmosMetadata: cosmos({ isEligible: "NotEligible", status: "Onboarded" }) }),
  ]);
  const err = "The JSON value could not be converted to System.String. Path: $[0].image.src | LineNumber: 0 | BytePositionInLine: 353.";
  const q = buildFixQueue(P, [pi(J, { failedSteps: [{ stepName: "Collection Ingestion", errorMessage: err }] } as Partial<PiRow>)]);
  expect(q.notices.filter(n => n.card === "json_review").map(n => n.adID)).toEqual([J]);
  expect(q.notices.find(n => n.card === "json_review")!.text).toMatch(/Collection Ingestion · field image\.src/);
  expect(q.notices.filter(n => n.card === "ne_safe_onboarded").map(n => n.adID)).toEqual([N]);
  const b = await board({ loaded: true, indexed: true, ...q });
  expect(b.person.map((c: { id: string }) => c.id)).toEqual(expect.arrayContaining(["note:json_review", "note:ne_safe_onboarded"]));
});
