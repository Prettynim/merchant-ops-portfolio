/**
 * tests/retrigger-plan.spec.ts — THE retrigger walk order (2026-12-10, ops). Pure logic.
 *
 * Order (2026-12-16 19:28, ops): All Advertiser Configs (Retrigger Step tool, a quick step — 21:30) > Brand Voice Config >
 * Client Config > Product Ingestion > Collection Ingestion > VectorIndex Product Index
 * (missing OR failed) > VectorIndex Collection Index (no portal key) > Webhook Registration >
 * Metadata Update > Enrichment Pipeline. One step at a time, never past an earlier gap,
 * VectorIndex on its own approval with a 50/day cap, UNKNOWN stops.
 *
 * Rules: OPERATING-RULES.md §2c "The retrigger walk". Module: tools/modules/retrigger-plan.ts.
 */
import { test, expect } from "@playwright/test";
import { nextWalkStep, walkFireGate, MILVUS_DAILY_CAP, TOOL_STEP_KEYS, WALK_ORDER, QUICK_STEPS, type WalkInput } from "../tools/modules/retrigger-plan";
import { stepCandidates, STEP_KEYS } from "../tools/modules/retrigger-guard";

const walk = (missing: string[], o: Partial<WalkInput> = {}, failed: string[] = []) => nextWalkStep({
  read: true, gaps: stepCandidates(missing, failed), state: "Shipped", webhookMissingTopics: 0,
  history: () => "never", milvusFiredToday: 0, ...o,
});

test("the walk fires the FIRST step in the ops order — never a later one while an earlier gap exists", () => {
  const all = ["Enrichment", "MetadataUpdate", "WebhookRegistration", "MilvusProductIndexCreation", "CollectionIngestion", "ProductIngestion", "AdvertiserClientConfig", "AdvertiserBrandVoiceConfig"];
  expect(walk(all).next?.key).toBe("BrandVoiceConfig");
  expect(walk(all.slice(0, 7)).next?.key).toBe("ClientConfig");
  expect(walk(all.slice(0, 6)).next?.key).toBe("ProductIngestion");
  expect(walk(all.slice(0, 5)).next?.key).toBe("CollectionIngestion");
  expect(walk(["Enrichment", "MetadataUpdate"]).next?.key).toBe("MetadataUpdate");
  expect(walk(all).ordered.map(o => o.group)).toEqual([
    "Brand Voice Config", "Client Config", "Product Ingestion", "Collection Ingestion", "VectorIndex Product Index",
    "Webhook Registration", "Metadata Update", "Enrichment Pipeline"]);
});

test("All Advertiser Configs is sent from the Retrigger Step tool, first in the order (ops, 2026-12-16 21:30)", () => {
  for (const g of ["Set Configs on CosmosDB", "Search Configuration", "CosmosDBOnboarding"]) {
    const p = walk([g, "ProductIngestion", "AdvertiserClientConfig"]);
    expect(p.next?.key, g).toBe("CosmosDBOnboarding");
    expect(p.next?.action, g).toBe("retrigger_step");
  }
  expect(TOOL_STEP_KEYS).toContain("CosmosDBOnboarding");
  // No slot is by hand any more; the fire gate lets an approved CosmosDBOnboarding through when it is next.
  expect(WALK_ORDER.filter(s => s.manual)).toEqual([]);
  const fresh = walk(["CosmosDBOnboarding", "WebhookRegistration", "MetadataUpdate"]);
  const g = walkFireGate({ approved: { key: "CosmosDBOnboarding", action: "retrigger_step" } as any, fresh, inPriority: true, bandLabel: "P1",
    milvusApproved: false, milvusUsed: 0, guard: null } as any);
  expect(g).toMatchObject({ allow: true });
});

test("quick steps (Configs · Webhook · Metadata) just sent do not hold the walk — the next open step goes", () => {
  expect([...QUICK_STEPS].sort()).toEqual(["CosmosDBOnboarding", "MetadataUpdate", "WebhookRegistration"]);
  const gaps = ["WebhookRegistration", "CosmosDBOnboarding", "MetadataUpdate"];
  const recent = (keys: string[]) => (k: string) => keys.includes(k) ? "recent" as const : "never" as const;
  expect(walk(gaps).next?.key).toBe("CosmosDBOnboarding");
  expect(walk(gaps, { history: recent(["CosmosDBOnboarding"]) }).next?.key).toBe("WebhookRegistration");
  expect(walk(gaps, { history: recent(["CosmosDBOnboarding", "WebhookRegistration"]) }).next?.key).toBe("MetadataUpdate");
  // All three just sent and still listed: wait for the 30-min mark, then they go again.
  const all = walk(gaps, { history: recent(gaps) });
  expect(all.next).toBeUndefined();
  expect(all.stop?.code).toBe("awaiting_result");
  expect(walk(gaps, { history: () => "triggered" }).next?.key).toBe("CosmosDBOnboarding");
  expect(walk(gaps, { history: () => "repeated" }).stop?.code).toBe("sent_repeatedly");
  // A quick step just sent lets a later step go — but a slow step just sent still holds the walk.
  expect(walk(["CosmosDBOnboarding", "ProductIngestion"], { history: recent(["CosmosDBOnboarding"]) }).next?.key).toBe("ProductIngestion");
  expect(walk(["ProductIngestion", "WebhookRegistration"], { history: recent(["ProductIngestion"]) }).stop?.code).toBe("awaiting_result");
});

test("Shop Policies and Collection Enrichment are never in the walk — listed outside, never fired (ops, 2026-12-16)", () => {
  const p = walk(["AdvertiserShopPoliciesConfig", "Shop Policies Config", "CollectionEnrichment"]);
  expect(p.ordered).toEqual([]);
  expect(p.outside.length).toBe(3);
  expect(p.stop?.code).toBe("done");
  expect(walk(["ShopPoliciesConfig", "ProductIngestion"]).next?.key).toBe("ProductIngestion");
});

test("Onboarding-tab labels and rollup keys are the same step", () => {
  expect(walk(["VectorIndex Product Index Creation"]).next?.key).toBe("MilvusProductIndexCreation");
  expect(walk(["Product Ingestion (Shopify StoreFront API error)"]).next?.key).toBe("ProductIngestion");
});

test("VectorIndex: MISSING or FAILED fires — on its OWN approval, under the 50/day cap", () => {
  const m = walk(["MilvusProductIndexCreation"]).next!;
  expect([m.tier, m.approval, m.kind]).toEqual(["vectorindex", "single", "missing"]);
  expect(walk([], {}, ["MilvusProductIndexCreation"]).next?.kind).toBe("failed");
  expect(MILVUS_DAILY_CAP).toBe(50);
  expect(walk(["MilvusProductIndexCreation"], { milvusFiredToday: 50 }).stop?.code).toBe("milvus_cap");
  expect(walk(["MilvusProductIndexCreation"], { milvusFiredToday: 49 }).next?.key).toBe("MilvusProductIndexCreation");
});

test("any other FAILED step stops for a human — only VectorIndex is re-fired on failure", () => {
  expect(walk([], {}, ["ProductIngestion"]).stop?.code).toBe("failed_needs_human");
  // …and it holds back every later step, VectorIndex included.
  expect(walk(["MilvusProductIndexCreation"], {}, ["CollectionIngestion"]).stop?.code).toBe("failed_needs_human");
});

test("one shot for VectorIndex / Enrichment only; other steps wait for their result, then go again (ops, 2026-12-16)", () => {
  // Safe tier: triggered earlier and still a gap ⇒ sent again; triggered in the last RESULT_WAIT_HOURS ⇒ wait.
  expect(walk(["ProductIngestion"], { history: () => "triggered" }).next?.key).toBe("ProductIngestion");
  expect(walk(["ProductIngestion"], { history: () => "triggered" }).next?.why).toMatch(/after an earlier trigger/);
  expect(walk(["ProductIngestion"], { history: () => "recent" }).stop?.code).toBe("awaiting_result");
  expect(walk(["ProductIngestion"], { history: () => "unknown" }).stop?.code).toBe("history_unknown");
  // VectorIndex / Enrichment: any earlier trigger stops, recent or not.
  expect(walk(["MilvusProductIndexCreation"], { history: () => "triggered" }).stop?.code).toBe("tried_once");
  expect(walk(["MilvusProductIndexCreation"], { history: () => "recent" }).stop?.code).toBe("tried_once");
  expect(walk(["Enrichment"], { history: () => "triggered" }).stop?.code).toBe("tried_once");
});

// Read from the portal bundle 2026-12-10 (docs/PORTAL-TOOLS.md). Two name sets, one endpoint:
// the Onboarding tab's retriggerable set (STEP_KEYS) and the tool page's dropdown (TOOL_STEP_KEYS).
// "Not exactly the same names, but it does work" (ops). Re-run discovery if the portal changes.
test("STEP_KEYS = the Onboarding tab's set; TOOL_STEP_KEYS = the tool page's dropdown", () => {
  expect([...STEP_KEYS]).toEqual(["ProductIngestion", "CollectionIngestion", "MilvusProductIndexCreation",
    "WebhookRegistration", "Enrichment", "EntryPoint", "EnableScriptInjection", "MetadataUpdate",
    "AdvertiserBrandVoiceConfig", "AdvertiserShopPoliciesConfig", "AdvertiserClientConfig"]);
  expect([...TOOL_STEP_KEYS]).toEqual(["WebhookRegistration", "ProductIngestion", "CollectionIngestion",
    "CollectionEnrichment", "MilvusProductIndexCreation", "MilvusCollectionIndexCreation", "Enrichment",
    "CosmosDBOnboarding", "BrandVoiceConfig", "ClientConfig", "ShopPoliciesConfig", "EntryPoint", "MetadataUpdate"]);
});

test("Brand Voice and Client Config are separate fires, each its own tool key; every walk key is on the tool page", () => {
  const p = walk(["AdvertiserClientConfig", "Client Configuration", "Brand Voice Configuration", "ProductIngestion"]);
  expect(p.next?.key).toBe("BrandVoiceConfig");
  expect(p.ordered.map(o => o.key)).toEqual(["BrandVoiceConfig", "ClientConfig", "ProductIngestion"]);   // two Client names ⇒ one fire
  for (const k of ["BrandVoiceConfig", "ClientConfig", "ProductIngestion", "CollectionIngestion", "MilvusProductIndexCreation",
                   "MilvusCollectionIndexCreation", "WebhookRegistration", "MetadataUpdate", "Enrichment"])
    expect(TOOL_STEP_KEYS, k).toContain(k);
});

test("VectorIndex Collection Index follows the VectorIndex rule — missing or failed, own approval, shared cap", () => {
  expect(walk(["MilvusCollectionIndexCreation"]).next).toMatchObject({ key: "MilvusCollectionIndexCreation", tier: "vectorindex", approval: "single" });
  expect(walk([], {}, ["VectorIndex Collection Index Creation"]).next?.kind).toBe("failed");
  expect(walk(["MilvusCollectionIndexCreation"], { milvusFiredToday: 50 }).stop?.code).toBe("milvus_cap");
});

test("webhooks: missing topics register via Readiness, after the earlier slots; ≥12 is a store question", () => {
  expect(walk([], { webhookMissingTopics: 3 }).next).toMatchObject({ action: "register_webhooks", approval: "batch" });
  expect(walk(["ProductIngestion"], { webhookMissingTopics: 3 }).next?.key).toBe("ProductIngestion");
  expect(walk(["MetadataUpdate"], { webhookMissingTopics: 3 }).next?.action).toBe("register_webhooks");
  expect(walk([], { webhookMissingTopics: 12 }).stop?.code).toBe("webhooks_store_suspect");
  expect(walk(["WebhookRegistration"], { webhookMissingTopics: 14 }).stop?.code).toBe("webhooks_store_suspect");
});

// 2026-12-11: the browser answered the store question — the walk registers instead of stopping.
test("webhooks ≥12 with the storefront confirmed UP: register (topics or the step); history still gates", () => {
  const up = { storefrontUp: "2026-12-11T10:00:00Z" };
  const a = walk([], { webhookMissingTopics: 12, ...up });
  expect(a.next).toMatchObject({ action: "register_webhooks" });
  expect(a.next!.why).toMatch(/storefront confirmed UP 2026-12-11/);
  expect(walk(["WebhookRegistration"], { webhookMissingTopics: 14, ...up }).next?.key).toBe("WebhookRegistration");
  expect(walk([], { webhookMissingTopics: 12, ...up, history: () => "recent" }).stop?.code).toBe("awaiting_result");
  expect(walk([], { webhookMissingTopics: 12, ...up, history: () => "triggered" }).next).toMatchObject({ action: "register_webhooks" });
  expect(walk([], { webhookMissingTopics: 12, ...up, history: () => "unknown" }).stop?.code).toBe("history_unknown");
});

test("webhooks unread: no claim of 'done', and no step past the webhook slot", () => {
  expect(walk([], { webhookMissingTopics: undefined }).stop?.code).toBe("webhook_unread");
  expect(walk(["MetadataUpdate"], { webhookMissingTopics: undefined }).stop?.code).toBe("webhook_unread");
  expect(walk(["ProductIngestion"], { webhookMissingTopics: undefined }).next?.key).toBe("ProductIngestion");
});

test("Enrichment Pipeline is last, and by design before Live", () => {
  expect(walk(["Enrichment"]).next).toMatchObject({ key: "Enrichment", tier: "enrichment" });
  expect(walk(["Enrichment"], { state: "Processing" }).stop?.code).toBe("enrichment_by_design");
});

test("UNKNOWN and merchant-side stop before anything; a clean merchant is done", () => {
  expect(walk(["ProductIngestion"], { read: false }).stop?.code).toBe("unread");
  expect(walk(["ProductIngestion"], { merchantSide: "Shopify app token expired or revoked" }).stop?.code).toBe("merchant_side");
  expect(walk([]).stop?.code).toBe("done");
});

// ── Coverage added 2026-12-10 (test/fix-queue-coverage) ──────────────────────────────

test("NEG: a Webhook Registration STEP gap with webhooks unread stops — unread topics are never 0 (§0)", () => {
  // Bug: `(topics ?? 0) >= 12` read an unread webhook check as 0 topics and fired the step.
  expect(walk(["WebhookRegistration"], { webhookMissingTopics: undefined }).stop?.code).toBe("webhook_unread");
  expect(walk(["WebhookRegistration"], { webhookMissingTopics: undefined }).next).toBeUndefined();
  // POS: read and under the store-suspect line, the step fires.
  expect(walk(["WebhookRegistration"], { webhookMissingTopics: 3 }).next).toMatchObject({ action: "retrigger_step", key: "WebhookRegistration" });
  expect(walk(["WebhookRegistration"], { webhookMissingTopics: 0 }).next?.key).toBe("WebhookRegistration");
});

test("NEG: webhook topic registration waits for its result — recent ⇒ awaiting_result; history unread ⇒ UNKNOWN", () => {
  const hist = (v: "triggered" | "recent" | "unknown") => (k: string) => k === "WebhookRegistration" ? v : "never" as const;
  expect(walk([], { webhookMissingTopics: 3, history: hist("recent") }).stop?.code).toBe("awaiting_result");
  expect(walk([], { webhookMissingTopics: 3, history: hist("triggered") }).next?.action).toBe("register_webhooks");
  expect(walk([], { webhookMissingTopics: 3, history: hist("unknown") }).stop?.code).toBe("history_unknown");
});

test("webhook topics: 11 registers, 12 is the store-suspect line (boundary)", () => {
  expect(walk([], { webhookMissingTopics: 11 }).next?.action).toBe("register_webhooks");
  expect(walk([], { webhookMissingTopics: 12 }).next).toBeUndefined();
});

test("NEG: FAILED config / ingestion / enrichment never re-fires; FAILED VectorIndex already tried ⇒ tried_once", () => {
  expect(walk([], {}, ["AdvertiserClientConfig"]).stop?.code).toBe("failed_needs_human");
  expect(walk([], {}, ["CollectionIngestion"]).stop?.code).toBe("failed_needs_human");
  expect(walk([], {}, ["Enrichment"]).stop?.code).toBe("failed_needs_human");
  expect(walk([], { history: () => "triggered" }, ["MilvusProductIndexCreation"]).stop?.code).toBe("tried_once");
  expect(walk([], { history: () => "unknown" }, ["MilvusProductIndexCreation"]).stop?.code).toBe("history_unknown");
  // POS: FAILED VectorIndex, never tried, under the cap ⇒ offered on its own approval.
  expect(walk([], {}, ["MilvusProductIndexCreation"]).next).toMatchObject({ kind: "failed", approval: "single", tier: "vectorindex" });
});

test("config gaps: a FAILED Client Config stops for a human, even with Brand Voice MISSING after it fires first", () => {
  expect(walk(["AdvertiserBrandVoiceConfig"], {}, ["AdvertiserClientConfig"]).next).toMatchObject({ key: "BrandVoiceConfig", kind: "missing" });
  expect(walk([], {}, ["AdvertiserClientConfig"]).stop?.code).toBe("failed_needs_human");
  expect(walk(["ProductIngestion"], {}, ["AdvertiserBrandVoiceConfig"]).stop?.code).toBe("failed_needs_human");
});

test("NEG: enrichment with an unknown / non-P1 state is by design — never fired", () => {
  expect(walk(["Enrichment"], { state: "" }).stop?.code).toBe("enrichment_by_design");
  expect(walk(["Enrichment"], { state: "Merchant Testing" }).stop?.code).toBe("enrichment_by_design");
  expect(walk(["Enrichment"], { state: "Flighting" }).next?.key).toBe("Enrichment");   // POS: P1
});

test("NEG: VectorIndex cap — an explicit milvusCap override is honoured; one under it still fires", () => {
  expect(walk(["MilvusProductIndexCreation"], { milvusCap: 5, milvusFiredToday: 5 }).stop?.code).toBe("milvus_cap");
  expect(walk(["MilvusProductIndexCreation"], { milvusCap: 5, milvusFiredToday: 4 }).next?.key).toBe("MilvusProductIndexCreation");
});

test("NEG: unread outranks merchant-side; out-of-order gaps with webhooks unread are UNKNOWN, never done", () => {
  expect(walk(["ProductIngestion"], { read: false, merchantSide: "x" }).stop?.code).toBe("unread");
  expect(walk([], { read: false }).stop?.code).toBe("unread");
  expect(walk(["EntryPoint"], { webhookMissingTopics: undefined }).stop?.code).toBe("webhook_unread");
  // merchant-side holds back even a VectorIndex gap
  expect(walk(["MilvusProductIndexCreation"], { merchantSide: "store gone" }).next).toBeUndefined();
});

test("steps outside the ops order are reported, never fired by the walk", () => {
  const p = walk(["EntryPoint", "EnableScriptInjection"]);
  expect(p.outside.map(o => o.stepKey)).toEqual(["EntryPoint", "EnableScriptInjection"]);
  expect(p.stop?.code).toBe("done");
});

// 2026-12-29 (live): ~60 Waitlisted merchants were each offered Client Config first; every send was "refused — guardrail"
// (the portal does not run it in Waitlisted) and the walk never reached VectorIndex. A state-blocked step is named, never next.
test("Waitlisted: Client Config is skipped (named on stateBlocked); the next gap goes", () => {
  const p = walk(["AdvertiserClientConfig", "MilvusProductIndexCreation"], { state: "Waitlisted" });
  expect(p.next?.key).not.toBe("ClientConfig");
  expect(p.ordered.some(o => o.key === "ClientConfig")).toBe(false);
  expect(p.stateBlocked?.[0]?.why).toMatch(/Waitlisted/);
  expect(walk(["AdvertiserClientConfig", "MilvusProductIndexCreation"], { state: "Processing" }).next?.key).toBe("ClientConfig");
  expect(walk(["AdvertiserClientConfig"], { state: "Waitlisted" }).stop?.code).toBe("done");
});

// 2026-12-29 (ops "A"): ProductIndexCreation stayed listed after Product Ingestion ran Completed — the chain sent it twice.
test("an Ingestion that ran Completed after its trigger is done — the walk moves on, never sends it again", () => {
  const ran = (k: string) => k === "ProductIngestion" ? "Completed" : "";
  const p = walk(["ProductIndexCreation", "CollectionIngestion"], { ingestionRanAfterSend: ran as any, history: () => "triggered" });
  expect(p.next?.key).toBe("CollectionIngestion");
  expect(p.ingestionDone?.[0]?.why).toMatch(/ran to Completed after its trigger/);
  // Not run after the trigger ⇒ the old rule (sent again once the 30 min are up).
  expect(walk(["ProductIndexCreation"], { ingestionRanAfterSend: () => "", history: () => "triggered" }).next?.key).toBe("ProductIngestion");
});
