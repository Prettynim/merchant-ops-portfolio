/**
 * demo-portal.ts — SAMPLE-DATA MODE (2026-12-14, ops: "a demo build they can try — all the code, plus something
 * that runs"). `HUB_DEMO=1` swaps the MerchantPortal portal for a SAMPLE portal held in memory, so someone with no
 * MerchantPortal sign-in can run the day's pull, open every view and walk a fix through review → send → re-check.
 *
 * WHERE it plugs in — the hub reaches MerchantPortal only through the debug Chrome, by two doors:
 *   1. Playwright `chromium.connectOverCDP` (index run, live pull, Merchant Fixer, Status & JS, Step Matrix …)
 *   2. raw CDP `CdpTab` (Discussion scraper live pull)
 * `installDemoPortal()` replaces both with a fake browser whose page answers every portal URL from the sample
 * set below (`demoRespond`). Nothing else changes: the SAME pull, index run, classifiers, guardrail, review
 * token and write routes run — only the answers are made up. `cdpReady()` / `launchChrome()` answer
 * "ready" / do nothing in this mode (product-index.ts, discussion-scraper.ts).
 *
 * What the sample portal is NOT: Analytics. The off-waitlist e-mail and Email Tools' auto-clean drive Analytics's own
 * pages, which are not simulated — those routes answer 409 in this mode (hub-server.ts), never a fake success.
 *
 * Writes (retrigger a step · Brand Voice / safety · register webhooks · status move · pre-onboarding job) change the
 * SAMPLE portal only, so the re-check reads CLEARED / MOVED the way the live portal would. Sample state lives in
 * memory: a restart starts the sample fleet over.
 *
 * The merchants are invented (`*sample-store.example`, `shop-*-demo-example-com`); no real merchant, store or
 * person is in this file. Shapes follow the live payloads field for field (captured read-only 2026-12-14).
 *
 * DATA SAFETY — tools/data holds real ledgers / snapshots / baselines. `demoDataGuard()` refuses to start sample
 * mode on a tools/data that already holds REAL files (no `.demo` marker), so a sample run can never become
 * tomorrow's baseline or a ledger entry in a real folder. Run the demo from its own copy (the hand-over ZIP).
 * Pinned by tests/demo-portal.spec.ts.
 */
import * as fs from "fs";
import * as path from "path";
import { PORTAL_BASE } from "./portal-host";
import type { FormUi } from "./portal-forms";

/** `HUB_DEMO=1|on|true|yes` turns sample-data mode on. */
export function demoOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(1|on|true|yes)$/i.test(String(env.HUB_DEMO ?? "").trim());
}

export const DEMO_MARKER = ".demo";

/**
 * May sample mode use `dataDir`? Only an absent / empty folder, or one sample mode made (`.demo` marker).
 * A folder with real files is refused BY NAME — never quietly mixed. PURE apart from reading the folder.
 */
export function demoDataGuard(dataDir: string): { ok: true } | { ok: false; why: string } {
  let names: string[] = [];
  try { names = fs.readdirSync(dataDir); } catch { return { ok: true }; }     // no folder yet
  if (names.includes(DEMO_MARKER)) return { ok: true };
  const real = names.filter(n => n !== ".gitkeep" && n !== "README.md");
  return real.length === 0 ? { ok: true }
    : { ok: false, why: `${dataDir} already holds real hub data (${real.slice(0, 4).join(", ")}${real.length > 4 ? ", …" : ""}). Sample-data mode writes snapshots and ledgers there and would mix with it. Run the demo from its own copy (the hand-over ZIP), or start without HUB_DEMO.` };
}

/** Mark `dataDir` as a sample-mode folder (the real hub warns when it sees this marker). */
export function markDemoData(dataDir: string): void {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, DEMO_MARKER), "This folder was written by sample-data mode (HUB_DEMO=1). Its numbers are made up.\n");
}

// ── The sample fleet ──────────────────────────────────────────────────────────────────────────────────

type StepState = "ok" | "missing" | { fail: string } | { prog: string };
interface Sample {
  adID: string; brand: string; status: string; platform: "Shopify" | "WooCommerce"; experience: string;
  batch: string; js: "True" | "False" | ""; tests: "True" | "False" | "Unknown";
  cosmosStatus: string; eligible: string; override?: boolean;
  safety: string | null; bv: boolean; cc: boolean; e2: string | null;
  steps: Record<string, StepState>; rollupMissing: string[]; rollupFailedExtra: string[];
  webhooks: { missing: string[] } | { error: string } | "na";
  enrich: "none" | "done" | "s2failed" | "notstarted";
  disc: { text: string; user: string; type: string; daysAgo: number }[];
  /** summary / readiness answer 500 (unreadable) · nopayload: the summary answers 404 until CosmosDBOnboarding is retriggered. */
  broken?: "summary" | "readiness" | "nopayload";
  /** The storefront as the sample's browser check finds it (default up). */
  store?: "up" | "down";
  /** Days since the last safety check (default 8). */
  safetyAgo?: number;
}

const DAY = 86_400_000;
const iso = (daysAgo: number, extraMs = 0) => new Date(Date.now() - daysAgo * DAY + extraMs).toISOString();
const TOPICS = ["PRODUCTS_CREATE", "PRODUCTS_UPDATE", "PRODUCTS_DELETE", "COLLECTIONS_CREATE", "COLLECTIONS_UPDATE", "COLLECTIONS_DELETE",
  "INVENTORY_LEVELS_UPDATE", "SHOP_UPDATE", "APP_UNINSTALLED", "THEMES_PUBLISH", "LOCATIONS_UPDATE", "PRODUCT_LISTINGS_ADD",
  "PRODUCT_LISTINGS_REMOVE", "PRODUCT_LISTINGS_UPDATE"];

/** Step key → its row label and the rollup / tool name (the live payload's own vocabulary). */
export const DEMO_STEPS: Record<string, [label: string, rollup: string]> = {
  webhookRegistration: ["Webhook Registration", "WebhookRegistration"],
  productIngestion: ["Product Ingestion", "ProductIngestion"],
  collectionIngestion: ["Collection Ingestion", "CollectionIngestion"],
  productIndexCreation: ["Product Index Creation", "ProductIndexCreation"],
  milvusProductIndexCreation: ["VectorIndex Product Index Creation", "MilvusProductIndexCreation"],
  milvusCollectionIndexCreation: ["VectorIndex Collection Index Creation", "MilvusCollectionIndexCreation"],
  searchConfig: ["Search Configuration", "AdvertiserSearchConfig"],
  shopPoliciesConfig: ["Shop Policies Configuration", "AdvertiserShopPoliciesConfig"],
  clientConfig: ["Client Configuration", "AdvertiserClientConfig"],
  cosmosDBOnboarding: ["CosmosDB Onboarding", "CosmosDBOnboarding"],
  brandVoiceConfig: ["Brand Voice Configuration", "AdvertiserBrandVoiceConfig"],
  metadataUpdate: ["Metadata Status Update", "MetadataUpdate"],
  enrichment: ["Enrichment Pipeline", "Enrichment"],
  enrichmentCompletion: ["Enrichment Completion", "EnrichmentCompletion"],
  triggerIndexerFromEnrichment: ["Trigger Indexer From Enrichment", "TriggerIndexerFromEnrichment"],
  faqConfig: ["FAQ Configuration", "AdvertiserFaqConfig"],
  advertiserEligibilityCheck: ["Advertiser eligibility check", "AdvertiserEligibilityCheck"],
};
const BASE_STEPS = ["webhookRegistration", "productIngestion", "collectionIngestion", "milvusProductIndexCreation", "milvusCollectionIndexCreation",
  "searchConfig", "shopPoliciesConfig", "clientConfig", "cosmosDBOnboarding", "brandVoiceConfig", "metadataUpdate"];
const LIVE_STEPS = [...BASE_STEPS, "productIndexCreation", "enrichment", "enrichmentCompletion", "triggerIndexerFromEnrichment", "faqConfig"];
const DEFERRED = "Deferred: waiting for go-live (rollout is 0%). Enrichment runs at go-live, or trigger it manually.";

const WORDS = ["Glowleaf", "Harbor", "Velvet Tide", "Northbound", "Lumen", "Saltmarsh", "Copper Fern", "Quill", "Brightwater", "Oakline",
  "Juniper", "Marigold", "Fable", "Driftwood", "Kestrel", "Linen", "Pebble", "Sorrel", "Tidal", "Wren", "Amber", "Birch", "Cobalt",
  "Dune", "Ember", "Fjord", "Garnet", "Hazel", "Indigo", "Jasper", "Kelp", "Lark", "Moss", "Nectar", "Opal", "Pine", "Quartz", "Rook",
  "Sage", "Thistle", "Umber", "Vale", "Willow", "Yarrow", "Zephyr", "Aster", "Bramble", "Cedar"];
const KINDS = ["Skincare", "Outfitters", "Candle Co.", "Ceramics", "Coffee", "Swim", "Bakery", "Books", "Garden", "Pet Supply", "Studio", "Goods"];

/** Build the sample fleet: a fixed mix of healthy merchants and one of every case the tools handle. Deterministic. */
export function demoFleet(): Sample[] {
  const out: Sample[] = [];
  let n = 0;
  const mk = (status: string, o: Partial<Sample> = {}): Sample => {
    // Past one round of WORDS the pairing shifts, so every name stays unique (48 words × 12 kinds repeat at 48).
    const w = WORDS[n % WORDS.length], k = KINDS[(n + 5 * Math.floor(n / WORDS.length)) % KINDS.length]; n++;
    const slug = `${w}-${k}`.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/-+$/, "");
    const woo = o.platform === "WooCommerce";
    const live = /^(Shipped|Flighting)$/.test(status);
    const steps: Record<string, StepState> = {};
    for (const s of live ? LIVE_STEPS : BASE_STEPS) steps[s] = "ok";
    if (!live) steps.enrichment = { prog: DEFERRED };
    if (woo) delete steps.webhookRegistration;
    const into = status === "Shipped" ? "Flighting" : status === "Flighting" ? "Merchant Testing" : "Processing";
    return {
      adID: woo ? `shop-${slug}-demo-example-com` : `${slug}sample-store.example`, brand: `${w} ${k}`, status,
      platform: "Shopify", experience: "MCP", batch: "Self Serve", js: "True", tests: live ? "True" : "Unknown",
      cosmosStatus: "Onboarded", eligible: "Eligible", safety: "Safe", bv: true, cc: true, e2: live ? "Completed" : "NotStarted",
      steps, rollupMissing: [], rollupFailedExtra: live ? [] : ["Enrichment Stage 2 status: NotStarted"],
      webhooks: woo ? "na" : { missing: [] }, enrich: live ? "done" : "none",
      disc: [
        { text: `Status changed from "${into}" to "${status}" (via auto_onboard)`, user: "rai_callback_received_processor", type: "status_change", daysAgo: 6 + (n % 9) },
        ...(live ? [{ text: "Tests finished: pass (session: demo)", user: "tests_finished_notification_processor", type: "comment", daysAgo: 5 }] : []),
      ],
      ...o,
    };
  };
  const step = (s: Sample, key: string, st: StepState) => { s.steps[key] = st; return s; };
  const drop = (s: Sample, key: string) => { delete s.steps[key]; s.rollupMissing.push(DEMO_STEPS[key][1]); return s; };
  const trig = (s: Sample, name: string, daysAgo = 2) => { s.disc.push({ text: `${name} triggered manually`, user: "demo.user", type: "manual_trigger", daysAgo }); return s; };

  // Healthy live merchants — the bulk of any day.
  for (let i = 0; i < 12; i++) out.push(mk(i < 10 ? "Shipped" : "Flighting"));
  for (let i = 0; i < 6; i++) out.push(mk("Merchant Testing"));
  for (let i = 0; i < 3; i++) out.push(mk("Processing"));
  // ① walk: a step never triggered · the same step tried once already (held) · a VectorIndex failure · webhooks.
  out.push(drop(mk("Shipped"), "collectionIngestion"));
  out.push(trig(drop(mk("Shipped"), "collectionIngestion"), "CollectionIngestion", 3));
  // VectorIndex: a failure beside a healthy productIndexCreation reads stale (the sibling rule) and never reaches the walk
  // (2026-12-17 test report) — so the walk's VectorIndex case is a MISSING build (VectorIndex fires on missing or failed).
  out.push(step(mk("Shipped"), "milvusProductIndexCreation", { fail: "Failed to validate storage resources for the product index (demo)." }));
  out.push(drop(mk("Shipped"), "milvusProductIndexCreation"));
  // Step chain: two missing steps, neither triggered → one approval runs them in order.
  out.push(drop(drop(mk("Shipped"), "collectionIngestion"), "metadataUpdate"));
  out.push({ ...mk("Shipped"), webhooks: { missing: TOPICS.slice(0, 3) } });
  out.push({ ...mk("Flighting"), webhooks: { missing: TOPICS.slice(0, 13) } });
  out.push(drop(mk("Processing"), "collectionIngestion"));
  // Readiness retriggers: Brand Voice off · safety Not Run.
  out.push({ ...mk("Shipped"), bv: false });   // its brandVoiceConfig step succeeded: the portal disagrees → held
  // Brand Voice off AND its step not succeeded: the readiness retrigger that can actually be sent.
  out.push(drop({ ...mk("Shipped"), bv: false }, "brandVoiceConfig"));
  // Client Config not enabled (2026-12-16): the export lists it; Today shows it as a person's card.
  out.push({ ...mk("Shipped"), cc: false });
  out.push({ ...mk("Shipped"), safety: null });
  // Escalations: Enrichment Stage 2 failed on a live merchant · an OOM of ours.
  out.push({ ...mk("Shipped"), e2: "Failed", enrich: "s2failed" });
  out.push(step(mk("Processing"), "productIngestion", { fail: "Exception of type 'System.OutOfMemoryException' was thrown while reading the catalogue (demo)." }));
  // Merchant-side: a WooCommerce origin 503 · a Shopify shop that is unavailable · an empty catalogue.
  out.push(step(mk("Processing", { platform: "WooCommerce" }), "productIngestion", { fail: "WooCommerce API request failed: 503 Service Unavailable (demo)." }));
  out.push(step(mk("Merchant Testing"), "productIngestion", { fail: "Shopify Admin API error (402 PaymentRequired): {\"errors\":\"Unavailable Shop\"}" }));
  const empty = (s: Sample) => step(s, "productIngestion", { fail: `No products were uploaded for advertiser ${s.adID} (processed 0). Verify the store has ACTIVE products published to the sales channel used by the app, and that the Storefront and Admin API credentials grant access to them.` });
  // JS disabled + test failed · UNKNOWN reads (readiness / summary answer 500).
  out.push({ ...mk("Shipped"), js: "False", tests: "False" });
  out.push({ ...mk("Shipped"), broken: "readiness" });
  out.push({ ...mk("Merchant Testing"), broken: "summary" });
  // Not eligible · real unsafe outside Blocked on Safety.
  out.push({ ...mk("Merchant Testing"), eligible: "NotEligible" });
  out.push({ ...mk("Merchant Testing"), safety: "Unsafe" });
  // Blocked → Processing decisions.
  const bom = (o: Partial<Sample>) => mk("Blocked on Merchant", { tests: "Unknown", ...o });
  out.push(empty(bom({})));
  out.push(bom({}));
  out.push(mk("Blocked on Safety", { safety: "Unsafe", override: true }));
  out.push(mk("Blocked on Safety", { safety: "SitescrapeFailed" }));
  // Pre-onboarding ③: Skipped for no products, and product ingestion processed 0 → PRE-ONBOARDING CHECK (confirmed).
  out.push(empty(mk("Blocked on Safety", { safety: "SkipNoProducts" })));
  out.push(mk("Blocked on Safety", { safety: "Unsafe" }));
  // Bug Fixing (test failed after the last fix) · out-of-scope states (counted, never worked).
  const bug = mk("Bug Fixing", { tests: "False" });
  bug.disc.push({ text: "Tests finished: fail (session: demo)", user: "tests_finished_notification_processor", type: "comment", daysAgo: 1 });
  out.push(bug);
  out.push(mk("Waitlisted"), mk("Ready for Merchant"), mk("Pending Analysis"), mk("Merchant Uninstalled"));

  // ── 2026-12-16 cards (PRs #96–#101): one of each, so every new Today card has something to show ──
  const green = (s: Sample) => { for (const k of LIVE_STEPS) s.steps[k] = "ok"; s.e2 = "Completed"; s.enrich = "done"; s.rollupFailedExtra = []; return s; };
  const testFail = (s: Sample, daysAgo: number) => { s.disc.push({ text: "Tests finished: fail (session: demo)", user: "tests_finished_notification_processor", type: "comment", daysAgo }); return s; };
  // A WooCommerce origin that never answered (connection timed out / dropped) → Blocked on Merchant, on review.
  out.push(step(mk("Processing", { platform: "WooCommerce" }), "productIngestion", { fail: "Failed to fetch products from WooCommerce API: A connection attempt failed because the connected party did not properly respond after a period of time, or established connection failed because connected host has failed to respond. (demo)" }));
  // Real Unsafe sitting in Blocked on Merchant: JS off → Blocked on Safety on review · JS blank → a person.
  // (Cosmos not Onboarded and no ATS override: a REAL unsafe, not a stale state.)
  out.push(mk("Blocked on Merchant", { tests: "Unknown", safety: "Unsafe", js: "False", cosmosStatus: "Onboarding" }));
  out.push(mk("Blocked on Merchant", { tests: "Unknown", safety: "Unsafe", js: "", cosmosStatus: "Onboarding" }));
  // Metadata Status Update never triggered → the walk's retrigger card.
  out.push(drop(mk("Shipped"), "metadataUpdate"));
  // An error wording no rule names → one Metadata Update retrigger, then the platform owner.
  out.push(step(mk("Merchant Testing"), "productIngestion", { fail: "Catalogue sync stopped: option set 'Gift wrap' references a variant group that is not in the batch (demo)." }));
  // Enrichment not Live on a Shipped merchant → retrigger with "skip live check"; one already retriggered → Enrichment team.
  // (The Onboarding tab's Enrichment Completion step sits Queued since onboarding — stalled, so the guardrail lets the retrigger through.)
  out.push(step({ ...mk("Shipped"), e2: "NotStarted", enrich: "notstarted", rollupFailedExtra: ["Enrichment Stage 2 status: NotStarted"] }, "enrichmentCompletion", { prog: "Queued" }));
  out.push(trig(step({ ...mk("Flighting"), e2: "NotStarted", enrich: "notstarted", rollupFailedExtra: ["Enrichment Stage 2 status: NotStarted"] }, "enrichmentCompletion", { prog: "Queued" }), "Enrichment", 4));
  // Our failure on a WooCommerce merchant → escalation, owner WooCommerce.
  out.push(step(mk("Processing", { platform: "WooCommerce" }), "productIngestion", { fail: "Exception of type 'System.OutOfMemoryException' was thrown while reading the WooCommerce catalogue (demo)." }));
  // Bug Fixing: FIX TEST (green, test failed, no fix since) · RE-RUN TEST (a fix after the failing test) · UNKNOWN (payload unread).
  out.push(testFail(green(mk("Bug Fixing", { tests: "False" })), 2));
  out.push(trig(testFail(green(mk("Bug Fixing", { tests: "False" })), 3), "MetadataUpdate", 1));
  out.push(testFail(mk("Bug Fixing", { tests: "False", broken: "summary" }), 2));
  // 2026-12-17: green on every signal, no test ever run → "Trigger the first test" (Green - Test Not Run, tier 1).
  { const s = green(mk("Shipped", { tests: "Unknown" })); s.disc = s.disc.filter(x => !/^Tests finished/.test(x.text)); out.push(s); }
  // Webhook check: Shopify 404 with the store UP → Product Ingestion · 404 with the store DOWN → Store Unavailable ·
  // the token service unavailable with the store UP → a person.
  out.push({ ...mk("Shipped"), webhooks: { error: "Shopify Admin API error (404 NotFound): Not Found (demo)" } });
  out.push({ ...mk("Merchant Testing"), webhooks: { error: "Shopify Admin API error (404 NotFound): Not Found (demo)" }, store: "down" });
  out.push({ ...mk("Shipped"), webhooks: { error: "Token for shop is temporarily unavailable: Analytics token service configuration is invalid (demo)" } });
  // Blocked on Safety, SitescrapeFailed, last checked 40 days ago → re-run the safety check.
  out.push(mk("Blocked on Safety", { safety: "SitescrapeFailed", safetyAgo: 40 }));
  // 2026-12-17: the wider safety re-run — Inconclusive · Not Run · ClosedPassword whose storefront is UP (the Closed*
  // check after the index run finds it UP, then the re-run card offers it).
  out.push(mk("Blocked on Safety", { safety: "Inconclusive", safetyAgo: 40 }));
  out.push(mk("Blocked on Safety", { safety: "" }));
  out.push(mk("Blocked on Safety", { safety: "ClosedPassword", safetyAgo: 40 }));
  // 2026-12-17: a failed step that says the shop may be gone — storefront UP (a person reads it) · DOWN (Store Unavailable).
  const gone402 = "Shopify Admin API error (402 PaymentRequired): {\"errors\":\"Unavailable Shop\"} (demo)";
  out.push(step(mk("Shipped"), "metadataUpdate", { fail: gone402 }));
  out.push({ ...step(mk("Merchant Testing"), "metadataUpdate", { fail: gone402 }), store: "down" });
  // 2026-12-17: RE-RUN TEST outside Bug Fixing — a Merchant Testing test failed, a fix went out after it.
  out.push(trig(testFail(green(mk("Merchant Testing", { tests: "False" })), 3), "MetadataUpdate", 1));
  // No onboarding payload yet → All Advertiser Configs first.
  out.push(mk("Processing", { broken: "nopayload" }));
  // Pending Analysis, readiness all green, eligibility check InProgress → Waitlisted.
  out.push(step({ ...mk("Pending Analysis"), e2: "Completed" }, "advertiserEligibilityCheck", { prog: "Advertiser eligibility check is running" }));
  // JS flag blank on a Processing merchant → JS Unknown, storefront check first.
  out.push(mk("Processing", { js: "" }));
  return out;
}

// ── Payloads, shaped like the live answers ────────────────────────────────────────────────────────────

function listRow(s: Sample) {
  const cosmos: Record<string, unknown> = {
    id: s.adID, advertiserId: s.adID, status: s.cosmosStatus, waitListed: s.status === "Waitlisted", clarityProjectId: `demo${s.adID.length}x${s.brand.length}`,
    isEligible: s.eligible, platform: s.platform, domain: s.adID, experience: s.experience, createdAt: iso(40),
    ...(s.override ? { safetyOverride: { by: "demo.reviewer", at: iso(3), reasonCode: "FALSE_POSITIVE", reason: "Reviewed by hand (demo)", overrideId: "demo-ovr-1" } } : {}),
  };
  return {
    AdID: s.adID, Brand: s.brand, Status: s.status, Batch: s.batch, Category: "", Platform: s.platform, AgentKind: "commerce", Subcategory: "",
    URL: `https://example.invalid`, Thumbnail: "", ProductCount: "24", IsAgentInstalled: "True", IsJSEnabled: s.js, IsAgentEnabled: "False",
    CosmosMetadata: JSON.stringify(cosmos), CosmosSyncedAt: iso(0), TestsPassed: s.tests, IsPrePublished: "False", Experience: s.experience,
  };
}

function summary(s: Sample) {
  const steps: Record<string, unknown> = {}, status: Record<string, unknown> = {};
  const failed: string[] = [];
  let i = 0;
  for (const [key, st] of Object.entries(s.steps)) {
    const [label, rollup] = DEMO_STEPS[key] ?? [key, key];
    const t = iso(10 - i * 0.01); i++;
    if (st === "ok") {
      steps[key] = { stepName: label, success: true, timestamp: t, elapsedTimeSeconds: 4.2, startTimestamp: t, endTimestamp: t };
      status[key] = { timestamp: t, stepName: label, status: "Completed" };
    } else if (typeof st === "object" && "fail" in st) {
      steps[key] = { stepName: label, success: false, errorMessage: st.fail, timestamp: t, elapsedTimeSeconds: 2.1, startTimestamp: t, endTimestamp: t };
      status[key] = { timestamp: t, stepName: label, status: "Failed", errorMessage: st.fail };
      failed.push(`${rollup} (${st.fail})`);
    } else if (typeof st === "object" && "prog" in st) {
      status[key] = { timestamp: t, stepName: label, status: "InProgress", errorMessage: st.prog };
    }
  }
  if (s.status === "Shipped" || s.status === "Flighting") { if (s.e2 === "Failed") failed.push("Enrichment Stage 2 status: Failed"); }
  const fails = [...failed, ...s.rollupFailedExtra];
  const done = fails.length === 0 && s.rollupMissing.length === 0;
  return {
    onboardingSummary: { id: s.adID, advertiserId: s.adID, documentType: "OnboardingSummary", onboardingDate: iso(10), steps,
      overallStatus: done ? "Success" : "Partial", productsUploadedCount: 24, collectionsUploadedCount: 5,
      testsTriggeredAtTimestamps: s.tests === "Unknown" ? [] : [iso(5)] },
    onboardingStepsStatus: { steps: status },
    onboardingOverallStatus: { isCompletedSuccessfully: done, missingSteps: s.rollupMissing, failedSteps: fails },
  };
}

function readiness(s: Sample) {
  return { safetyCheckStatus: s.safety, safetyCheckAt: s.safety ? iso(s.safetyAgo ?? 8) : null, isClientConfigEnabled: s.cc, clientConfigUpdatedAt: iso(10),
    isBrandVoiceEnabled: s.bv, brandVoiceUpdatedAt: iso(10), isFaqEnabled: true, faqUpdatedAt: iso(10), enrichmentStage2Status: s.e2 };
}

function enrichmentTab(s: Sample): { status: number; json: unknown } {
  if (s.enrich === "none") return { status: 404, json: { error: `No enrichment config found for advertiser ${s.adID}` } };
  const st = (cur: string, extra: object = {}) => ({ currentStatus: cur, previousStatus: "InProgress", completedCount: cur === "Completed" ? 1 : 0,
    failedCount: cur === "Failed" ? 1 : 0, lastUpdatedAt: iso(4), ...(cur === "Completed" ? { lastCompletedAt: iso(4) } : {}), ...(cur === "Failed" ? { lastFailedAt: iso(4) } : {}), ...extra });
  const s2 = s.enrich === "s2failed" ? "Failed" : s.enrich === "notstarted" ? "NotStarted" : "Completed";
  const overall = s2 === "Failed" ? "Failed" : s2 === "Completed" ? "Completed" : "NotStarted";
  const stages = { "stage 1": st("Completed"), "stage 2": st(s2), "stage 3": st(s2 === "Completed" ? "Completed" : "NotStarted") };
  return { status: 200, json: { adId: s.adID, stage1Status: "Completed", stage1FailureReason: null, stage2Status: s2, stage3Status: stages["stage 3"].currentStatus,
    overallEnrichmentStatus: overall, currentEnrichmentStage: null, lastEnrichmentCompletedAt: iso(4), lastEnrichmentUpdatedAt: iso(4),
    totalCompletedStages: s2 === "Completed" ? 3 : 1, totalFailedStages: s2 === "Failed" ? 1 : 0, overallStatusJson: stages,
    createdAt: iso(10), updatedAt: iso(4) } };
}

function discussion(s: Sample) {
  return s.disc.map((d, i) => ({ id: 900000 + i, text: d.text, user: d.user, timestamp: iso(d.daysAgo, i * 1000).replace(/\.\d+Z$/, "Z"), type: d.type }))
    .sort((a, b) => b.timestamp.localeCompare(a.timestamp));
}

// ── The responder ──────────────────────────────────────────────────────────────────────────────────────

let fleet: Sample[] | null = null;
const byId = () => new Map((fleet ??= demoFleet()).map(s => [s.adID.toLowerCase(), s]));
/** Start the sample fleet over (tests; a hub restart does the same). */
export function resetDemoFleet(): void { fleet = null; }
let jobSeq = 0;
const jobs = new Map<string, string[]>();
const uploads = new Map<string, string[]>();

const parseBody = (b: unknown): Record<string, any> => {
  if (b == null) return {};
  if (typeof b === "string") { try { return JSON.parse(b); } catch { return {}; } }
  if (Buffer.isBuffer(b)) { try { return JSON.parse(b.toString("utf8")); } catch { return {}; } }
  return b as Record<string, any>;
};

/**
 * Answer one portal request from the sample fleet: `{status, json}`. Unknown paths answer 404 — never a made-up
 * success. Writes change the sample state the way the live portal's effect would show on the next read.
 */
export function demoRespond(method: string, url: string, body?: unknown): { status: number; json: unknown } {
  const u = new URL(url, PORTAL_BASE);
  const p = u.pathname.replace(/\/+$/, "");
  const q = (k: string) => u.searchParams.get(k);
  const m = byId();
  const one = () => m.get(String(q("advertiserId") ?? "").toLowerCase());
  const b = parseBody(body);
  const M = method.toUpperCase();

  if (M === "GET" && p === "/portal-api/merchants") {
    let rows = fleet!;
    const eq = (k: string, f: (s: Sample) => string) => { const v = q(k); if (v != null && v !== "") rows = rows.filter(s => f(s).toLowerCase() === v.toLowerCase()); };
    eq("experience", s => s.experience); eq("status", s => s.status); eq("batch", s => s.batch); eq("platform", s => s.platform);
    // searchBrands sends several ids comma-joined; the real portal matches any of them (2026-12-17 test report).
    const terms = String(q("search") ?? "").toLowerCase().split(",").map(t => t.trim()).filter(Boolean);
    if (terms.length) rows = rows.filter(s => terms.some(t => s.adID.includes(t) || s.brand.toLowerCase().includes(t)));
    const page = Math.max(1, Number(q("page") ?? 1)), size = Math.max(1, Number(q("pageSize") ?? 50));
    return { status: 200, json: { page, pageSize: size, totalCount: rows.length, items: rows.slice((page - 1) * size, page * size).map(listRow) } };
  }
  if (M === "GET" && p === "/portal-api/merchants/readiness") {
    const s = one(); if (!s) return { status: 404, json: { error: "Advertiser not found" } };
    return s.broken === "readiness" ? { status: 500, json: { error: "Readiness service unavailable (sample: always unreadable)" } } : { status: 200, json: readiness(s) };
  }
  if (M === "GET" && p === "/portal-api/merchants/onboarding-summary") {
    const s = one(); if (!s) return { status: 404, json: { error: "Advertiser not found" } };
    if (s.broken === "nopayload") return { status: 404, json: { error: "No onboarding summary found for this advertiser" } };
    return s.broken === "summary" ? { status: 500, json: { error: "Onboarding summary unavailable (sample: always unreadable)" } } : { status: 200, json: summary(s) };
  }
  if (M === "GET" && p === "/portal-api/merchants/discussion") { const s = one(); return s ? { status: 200, json: discussion(s) } : { status: 404, json: { error: "Advertiser not found" } }; }
  if (M === "GET" && p === "/portal-api/merchants/enrichment-config") { const s = one(); return s ? enrichmentTab(s) : { status: 404, json: { error: "Advertiser not found" } }; }

  if (M === "POST" && p === "/portal-api/merchants/webhooks") {
    const ids: string[] = Array.isArray(b.advertiserIds) ? b.advertiserIds : [];
    const results = ids.map(id => {
      const s = m.get(String(id).toLowerCase());
      if (!s) return { advertiserId: id, status: "error", message: "Advertiser not found.", missingWebhooks: [] };
      if (s.webhooks === "na") return { advertiserId: id, status: "error", message: "The advertiser is on a non-Shopify platform.", missingWebhooks: [] };
      if ("error" in s.webhooks) return { advertiserId: id, status: "error", message: s.webhooks.error, missingWebhooks: [] };
      if (b.operation === "register") { s.webhooks = { missing: [] }; delete s.steps.webhookRegistration; s.steps.webhookRegistration = "ok"; return { advertiserId: id, status: "registered", message: "All webhooks registered.", missingWebhooks: [] }; }
      const miss = s.webhooks.missing;
      return miss.length ? { advertiserId: id, status: "missing_webhooks", message: `${miss.length} webhook(s) missing.`, missingWebhooks: miss }
        : { advertiserId: id, status: "all_registered", message: "All webhooks registered.", missingWebhooks: [] };
    });
    return { status: 200, json: { operation: b.operation, webhookType: b.webhookType, totalRequested: ids.length, successCount: results.filter(r => r.status !== "error").length,
      failureCount: results.filter(r => r.status === "error").length, results } };
  }
  if (M === "POST" && p === "/portal-api/merchants/retrigger-onboarding-step") {
    const s = m.get(String(b.advertiserId ?? "").toLowerCase()); if (!s) return { status: 404, json: { error: "Advertiser not found" } };
    const want = String(b.stepKey ?? "").toLowerCase();
    const key = Object.keys(DEMO_STEPS).find(k => DEMO_STEPS[k][1].toLowerCase() === want || k.toLowerCase() === want
      || (want === "cosmosdbonboarding" && k === "cosmosDBOnboarding"));
    if (!key) return { status: 400, json: { error: `Unknown stepKey "${b.stepKey}"` } };
    s.steps[key] = "ok";
    if (key === "cosmosDBOnboarding" && s.broken === "nopayload") delete s.broken;   // All Advertiser Configs makes the payload
    if (key === "enrichment") { s.e2 = "Completed"; s.enrich = "done"; s.rollupFailedExtra = []; s.steps.enrichmentCompletion = "ok"; }
    if (key === "productIngestion" && typeof s.webhooks === "object" && "error" in s.webhooks) s.webhooks = { missing: [] };
    s.rollupMissing = s.rollupMissing.filter(r => r.toLowerCase() !== DEMO_STEPS[key][1].toLowerCase());
    s.disc.push({ text: `${b.stepKey} triggered manually`, user: "demo.user", type: "manual_trigger", daysAgo: 0 });
    return { status: 200, json: { success: true, message: `${b.stepKey} retriggered (sample portal)` } };
  }
  // The Onboarding Trigger Tests tool page's send (sample only — the live page's request is not modelled field for field).
  if (M === "POST" && p === "/portal-api/merchants/trigger-tests") {
    const ids: string[] = Array.isArray(b.advertiserIds) ? b.advertiserIds : [];
    const miss = ids.filter(id => !m.get(String(id).toLowerCase()));
    if (!ids.length || miss.length) return { status: 404, json: { error: `Advertiser not found: ${miss.join(", ") || "(none given)"}` } };
    for (const id of ids) {
      const s = m.get(String(id).toLowerCase())!;
      s.tests = "True";
      s.disc.push({ text: "Tests finished: pass (session: demo)", user: "tests_finished_notification_processor", type: "comment", daysAgo: 0 });
    }
    return { status: 200, json: { success: true, triggered: ids.length } };
  }
  if (M === "POST" && (p === "/portal-api/merchants/retrigger-brand-voice" || p === "/portal-api/merchants/retrigger-safety-check")) {
    const s = m.get(String(b.advertiserId ?? "").toLowerCase()); if (!s) return { status: 404, json: { error: "Advertiser not found" } };
    const bv = p.endsWith("brand-voice");
    if (bv) s.bv = true; else s.safety = "Safe";
    s.disc.push({ text: `${bv ? "BrandVoice" : "SafetyCheck"} triggered manually`, user: "demo.user", type: "manual_trigger", daysAgo: 0 });
    return { status: 200, json: { success: true } };
  }
  if (M === "POST" && p === "/portal-api/bulk-status-change") {
    const ids: string[] = Array.isArray(b.advertiser_ids) ? b.advertiser_ids : [];
    const results = ids.map(id => {
      const s = m.get(String(id).toLowerCase()); if (!s) return { advertiser_id: id, success: false, error: "not found" };
      s.disc.push({ text: `Status changed from "${s.status}" to "${b.status}" (bulk_status_change)`, user: "demo.user", type: "status_change", daysAgo: 0 });
      s.status = String(b.status);
      return { advertiser_id: id, success: true };
    });
    return { status: 200, json: { success: true, updated: results.filter(r => r.success).length, results } };
  }
  if (M === "POST" && p === "/portal-api/upload_dataset") {
    const text = String(b.content ?? b.text ?? b.data ?? "");
    const path_ = `demo/pre-onboarding-${++jobSeq}.txt`;
    uploads.set(path_, text.split(/\s+/).filter(Boolean));
    return { status: 200, json: { path: path_ } };
  }
  if (M === "POST" && p === "/portal-api/submit_job") {
    const id = `demo-job-${++jobSeq}`;
    jobs.set(id, uploads.get(String(b.job_args?.txt_file_path ?? "")) ?? []);
    return { status: 200, json: { instanceId: id } };
  }
  if (M === "GET" && p === "/portal-api/jobs") return { status: 200, json: [...jobs.keys()].map(id => ({ instanceId: id, name: "pre_onboarding_check", createdTime: iso(0), runtimeStatus: "Completed" })) };
  const job = p.match(/^\/api\/jobs\/(.+)$/);
  if (M === "GET" && job) {
    const ids = jobs.get(decodeURIComponent(job[1])); if (!ids) return { status: 404, json: { error: "job not found" } };
    return { status: 200, json: { instanceId: job[1], runtimeStatus: "Completed", output: { jobs: ids.map(a => ({ success: true, shop_id: a, store_analyzer_job_id: `${job[1]}-${a}` })) } } };
  }
  if (M === "GET" && p === "/portal-api/store-analyzer/pre-onboarding/summary") {
    const ids = jobs.get(String(q("job_id"))) ?? [];
    return { status: 200, json: { total_submitted: ids.length, total_processed: ids.length, pending: 0, passed_count: ids.length, failed_count: 0 } };
  }
  if (M === "GET" && p === "/portal-api/store-analyzer/pre-onboarding/results") {
    const ids = jobs.get(String(q("job_id"))) ?? [];
    return { status: 200, json: { results: ids.map(a => ({ ad_id: a, verdict: "Store reachable — products found (sample)", status: "Completed" })) } };
  }
  return { status: 404, json: { error: `Not part of the sample portal: ${M} ${p}` } };
}

// ── The fake browser (the two doors) ───────────────────────────────────────────────────────────────────

/** `fetch` as seen from inside a portal page: answers from the sample portal. */
async function demoFetch(input: unknown, init: { method?: string; body?: unknown } = {}): Promise<Response> {
  const url = typeof input === "string" ? input : String((input as { url?: string })?.url ?? input);
  const r = demoRespond(init.method ?? "GET", url, init.body);
  return new Response(JSON.stringify(r.json), { status: r.status, headers: { "content-type": "application/json" } });
}

/** Run a page function / expression with `fetch` bound to the sample portal (no DOM: portal pages only fetch). */
function runInPage(src: string, arg?: unknown): Promise<unknown> {
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const fn = new Function("fetch", `return (${src});`)(demoFetch);
  return Promise.resolve(typeof fn === "function" ? fn(arg) : fn);
}

function apiResponse(url: string, r: { status: number; json: unknown }) {
  const text = JSON.stringify(r.json);
  return { status: () => r.status, ok: () => r.status >= 200 && r.status < 300, url: () => url, text: async () => text,
    json: async () => JSON.parse(text), body: async () => Buffer.from(text), headers: () => ({ "content-type": "application/json" }) };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function fakePage(ctx: any): any {
  let url = PORTAL_BASE;
  const request = {
    fetch: async (u: string, o: { method?: string; data?: unknown } = {}) => apiResponse(u, demoRespond(o.method ?? "GET", u, o.data)),
    get: async (u: string) => apiResponse(u, demoRespond("GET", u)),
    post: async (u: string, o: { data?: unknown } = {}) => apiResponse(u, demoRespond("POST", u, o.data)),
  };
  return {
    url: () => url, goto: async (u: string) => { url = u; return null; }, reload: async () => null,
    waitForLoadState: async () => {}, waitForTimeout: async () => {}, waitForURL: async () => {}, bringToFront: async () => {},
    close: async () => {}, isClosed: () => false, title: async () => "MerchantPortal — sample data", content: async () => "<html></html>",
    on: () => {}, off: () => {}, once: () => {}, setDefaultTimeout: () => {}, setDefaultNavigationTimeout: () => {},
    evaluate: async (fn: unknown, arg?: unknown) => runInPage(typeof fn === "function" ? fn.toString() : String(fn), arg),
    request, context: () => ctx,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function demoBrowser(): any {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ctx: any = { pages: () => [page], newPage: async () => fakePage(ctx), close: async () => {}, cookies: async () => [], on: () => {} };
  const page = fakePage(ctx);
  ctx.request = page.request;
  return { contexts: () => [ctx], newContext: async () => ctx, close: async () => {}, isConnected: () => true, on: () => {}, version: () => "sample" };
}

/** The raw-CDP door: a tab whose fetchJson / eval answer from the sample portal. */
function demoTab() {
  return {
    owned: true, acceptDialogs: false, lastDialog: "",
    send: async () => ({}),
    eval: async (expr: string) => runInPage(expr),
    fetchJson: async (u: string) => { const r = demoRespond("GET", u); return r.status === 200 ? r.json : null; },
    close: async () => {},
  };
}

/** Swap both doors for the sample portal. Called once at hub start-up when `demoOn()`. Idempotent. */
export function installDemoPortal(): void {
  const browser = demoBrowser();
  for (const name of ["playwright-core", "@playwright/test", "playwright"]) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const mod = require(name);
      if (mod?.chromium) mod.chromium.connectOverCDP = async () => browser;
    } catch { /* that package is not installed */ }
  }
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { CdpTab } = require("./cdp-raw");
  CdpTab.open = async () => demoTab();
  CdpTab.attachOrOpen = async () => demoTab();
}

/** Routes that drive CLARITY's own pages — not simulated, so sample mode refuses them in words (never a fake send). */
export function demoRefusal(method: string, pathname: string): string | null {
  if (method !== "POST") return null;
  return /^\/(rfm\/run|rfm\/review|em\/auto|mcp\/fix-queue\/rfm|mcp\/fix-queue\/script)$/.test(pathname)
    ? "Sample-data mode: Analytics is not simulated — the off-waitlist e-mail, the Script e-mail and Email Tools' auto-clean need a real Analytics sign-in."
    : null;
}

// ── The two portal tool pages (2026-12-16) and the storefront check, in sample-data mode ──────────────────

/** The Onboarding Step list on the sample Retrigger Step page: the live page's labels (DEMO_STEPS). */
const FORM_STEPS = Object.values(DEMO_STEPS).map(([label]) => label);

/**
 * The tool pages Today fills (portal-forms.ts), as a sample: the same form the live page shows — one Advertiser IDs
 * box, the Onboarding Step list and the skip-live box on Retrigger Step, one send button — and the send changes the
 * SAMPLE only (no real page is opened). `submitToolForm` runs its every check against it, exactly as on the live page.
 */
export function demoFormUi(): FormUi {
  let page: "retrigger_step" | "trigger_tests" | "" = "", ids = "", step = "", skip = false;
  const skipRe = (label: RegExp) => page === "retrigger_step" && label.test("Non-MCP merchant (skip live check) — subject to daily limit");
  return {
    async open(url) {
      page = /onboarding-retrigger-step/.test(url) ? "retrigger_step" : /onboarding-trigger-tests/.test(url) ? "trigger_tests" : "";
      ids = ""; step = ""; skip = false;
    },
    textareaCount: async () => (page ? 1 : 0),
    fillTextarea: async text => { ids = text; },
    async pick(label, option) {
      if (page !== "retrigger_step" || !label.test("Onboarding Step")) return { ok: false, shown: "" };
      const hit = FORM_STEPS.find(l => l.toLowerCase() === option.trim().toLowerCase());
      if (!hit) return { ok: false, shown: "" };
      step = hit;
      return { ok: true, shown: hit };
    },
    checkboxCount: async label => (skipRe(label) ? 1 : 0),
    setChecked: async (label, on) => { if (skipRe(label)) skip = on; },
    isChecked: async label => skipRe(label) && skip,
    buttons: async () => (page === "retrigger_step" ? ["Reset", "RETRIGGER STEP"] : page === "trigger_tests" ? ["Reset", "Trigger Tests"] : []),
    async clickAndCapture(name) {
      const list = ids.split(/[\s,]+/).filter(Boolean);
      if (page === "trigger_tests" && /^trigger tests$/i.test(name)) {
        const body = { advertiserIds: list };
        const r = demoRespond("POST", `${PORTAL_BASE}/portal-api/merchants/trigger-tests`, body);
        return { status: r.status, url: `${PORTAL_BASE}/portal-api/merchants/trigger-tests`, body: JSON.stringify(body), json: r.json };
      }
      if (page === "retrigger_step" && /^retrigger step$/i.test(name)) {
        const key = Object.entries(DEMO_STEPS).find(([, [label]]) => label === step)?.[1][1] ?? step;
        let last = { status: 400, json: { error: "no advertiser ID" } as unknown };
        for (const id of list) last = demoRespond("POST", `${PORTAL_BASE}/portal-api/merchants/retrigger-onboarding-step`, { advertiserId: id, stepKey: key, skipLiveCheck: skip });
        return { status: last.status, url: `${PORTAL_BASE}/portal-api/merchants/retrigger-onboarding-step`,
          body: JSON.stringify({ advertiserIds: list, stepKey: key, skipLiveCheck: skip }), json: last.json };
      }
      return null;
    },
  };
}

/**
 * The storefront check in sample-data mode: the sample says whether the store is up, so no real site is opened and
 * no test browser is needed. Same shape as a browser verdict (accessibility.ts StorefrontProbe).
 */
export function demoStorefront(adID: string, url: string): { adID: string; url: string; verdict: "ACCESSIBLE" | "INACCESSIBLE" | "REVIEW";
    reason: string; evidence: string; observed: string; screenshot: string; finalUrl: string; pageTitle: string; httpStatus: string; probedAt: string } {
  const s = byId().get(String(adID).toLowerCase());
  const base = { adID, url, evidence: "sample-data mode: the sample says how the store answers (no real site opened)", screenshot: "",
    finalUrl: url, probedAt: new Date().toISOString() };
  if (!s) return { ...base, verdict: "REVIEW", reason: "Not part of the sample — not checked", observed: "", pageTitle: "", httpStatus: "" };
  return s.store === "down"
    ? { ...base, verdict: "INACCESSIBLE", reason: "This store is unavailable (sample)", observed: "This store is unavailable", pageTitle: "Store unavailable", httpStatus: "404" }
    : { ...base, verdict: "ACCESSIBLE", reason: "Storefront loaded with products (sample)", observed: `${s.brand} — shop all`, pageTitle: s.brand, httpStatus: "200" };
}
