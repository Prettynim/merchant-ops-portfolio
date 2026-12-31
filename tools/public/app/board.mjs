// Redesign Phase 1 — the Today board's cards, from GET /mcp/fix-queue. PURE: no DOM, no fetch.
// It only GROUPS what the server's queue already decided (§0: the UI derives no verdict), so the
// card counts must equal the classic Fix Queue on the same dataset — tests/redesign-board.spec.ts.

const by = (rows, keyOf) => {
  const m = new Map();
  for (const r of rows) { const k = keyOf(r); if (!m.has(k)) m.set(k, []); m.get(k).push(r); }
  return [...m.entries()];
};

const STOP_TITLE = {
  no_key: "the portal has no retrigger key for the step",
  failed_needs_human: "a step FAILED with an error no rule names — escalate to the platform owner",
  tried_once: "the step was tried once and is still open",
  sent_repeatedly: "sent twice today and still missing — a person reads it",
  webhook_unread: "webhook readiness could not be read (UNKNOWN)",
  unread: "the onboarding payload could not be read (UNKNOWN)",
  history_unknown: "the retrigger history could not be read (UNKNOWN)",
  webhooks_store_suspect: "12+ webhook topics missing — the store may be down",
  merchant_side: "merchant-side blocker",
  milvus_cap: "the VectorIndex daily cap is used up",
  manual_step: "All Advertiser Configs — run it by hand on the Advertiser Onboarding page (Status + Batch)",
};

/** Plain names on card titles (2026-12-17 UX review) — the keys stay on the chips and in the requests. */
const READINESS_LABEL = { SafetyCheck: "Safety check re-run", BrandVoiceConfig: "Brand Voice retrigger", BrandVoice: "Brand Voice retrigger" };
const MOVE_FROM = {
  "Blocked on Safety - Action": "the Blocked on Safety sheet says it can go back (safe, onboarded, eligible)",
  "Blocked on Merchant - Action": "the Blocked on Merchant sheet says it can go back (JS on, no block reason)",
  "Store Unavailable (Confirmed)": "the browser confirmed the storefront is down",
  "Real Unsafe": "Real Unsafe — no ATS override",
  "Merchant-Side": "a merchant-side ingestion error",
  "Failed step (merchant-side)": "a failed step whose error is the merchant's",
  "Failed step - shop may be gone": "a failed step said the shop may be gone, and the browser confirmed it is down",
  "JS Unknown": "the JS Unknown check found the storefront down",
  "Blocked on Merchant - Webhook": "webhooks not registered on a Blocked on Merchant store, and the browser confirmed it is down",
  "Webhook - 12+ topics missing": "12+ webhook topics missing, and the browser confirmed the store is down",
};
/**
 * Stop cards that only say UNKNOWN or offer an early escalation, and the cards that already answer the SAME question
 * for that merchant (2026-12-17 UX review — one merchant, one answer). A merchant on an unrelated card stays listed.
 *  webhook_unread     — the webhook check did answer (404 / token / store down): its store card acts on that answer
 *  unread             — the Bug Fixing UNKNOWN card already says "re-read"
 *  failed_needs_human — the one Metadata Update retry comes first; then the after-retry escalation card
 */
const SHADOWED_BY = {
  webhook_unread: q => [...(q.move ?? []).filter(m => m.target === "Store Unavailable"), ...(q.manual ?? []).filter(m => m.action === "ingest_after_404"),
    ...(q.notices ?? []).filter(n => n.card === "token_store_up" || n.card === "storefront_unchecked")],
  unread: q => [...(q.retest ?? []).filter(r => /^UNKNOWN/.test(String(r.action ?? ""))), ...(q.notices ?? []).filter(n => n.card === "bug_unknown")],
  failed_needs_human: q => [...(q.manual ?? []).filter(m => m.action === "metadata_unclassified"),
    ...(q.notices ?? []).filter(n => n.card === "unclassified_escalate" || n.card === "retriggered_failed"), ...(q.afterRetry ?? [])],
};
/** Person cards that say the same thing as a stronger one for the same merchant: [hidden, kept]. */
// 2026-12-29 (ops: "isn't this JS unknown case? add it to JS Unknown merchants with the storefront UP"): one card per merchant.
const SAME_ANSWER = [["bom_unknown", "real_unsafe_review"], ["bom_js_unknown", "real_unsafe_review"], ["bom_js_unknown", "jsu_escalate"], ["bom_unknown", "jsu_escalate"]];

/**
 * @param q the /mcp/fix-queue answer (loaded: true)
 * @returns { review: Card[], person: Card[], notes: string[], totals }
 * Card = { id, tone, title, count, detail, chips: [kind, text][], action, items: { adID, text }[] }
 * `action` is the label of the classic Fix Queue's own button — this page only links there.
 */
// `ingestion_unconfirmed` is UNKNOWN too — a re-read, never an escalation (2026-12-17, UX review).
const UNREAD = new Set(["unread", "history_unknown", "webhook_unread", "ingestion_unconfirmed"]);
const STORE = "webhooks_store_suspect";

const s1 = n => (n === 1 ? "" : "s");
const lc = s => String(s ?? "").trim().toLowerCase();
/** Step names for the in-order chain card (fix-chain.ts CHAIN_LABEL). */
export const CHAIN_LABEL = { CosmosDBOnboarding: "All Advertiser Configs", BrandVoiceConfig: "Brand Voice Config", ClientConfig: "Client Config",
  ProductIngestion: "Product Ingestion", CollectionIngestion: "Collection Ingestion",
  MilvusProductIndexCreation: "VectorIndex Product Index", MilvusCollectionIndexCreation: "VectorIndex Collection Index", WebhookRegistration: "Webhooks",
  MetadataUpdate: "Metadata Update", Enrichment: "Enrichment" };
/** The 2026-12-15 manual writes (fix-manual-rules.ts) — review cards. */
const MANUAL_CARD = {
  rerun_safety_bos: { title: n => `${n} Blocked on Safety merchant${s1(n)} to re-run the safety check (SitescrapeFailed · Inconclusive · Not Run · Closed* found UP · SkipNoProducts with products)`,
    detail: "The Blocked on Safety sheet says re-run for these. Once every 30 days: re-read just before each send (the verdict must still be the one on the card), then hidden for 30 days. The new verdict decides what happens next.",
    chip: "safety re-run", action: "Re-run the safety check" },
  ingest_after_404: { title: n => `${n} store${s1(n)} UP despite a webhook 404 — run Product Ingestion`,
    detail: "The storefront is opened again right before each send. After it, the latest onboarding status comes back for a person to review.",
    chip: "ProductIngestion", action: "Run Product Ingestion" },
  metadata_unclassified: { title: n => `${n} merchant${s1(n)} with an unclassified error — retrigger Metadata Update`,
    detail: "No rule names whose error it is. Metadata Update is sent (again after 24h if still unclassified); if its step FAILS after a send, it goes to the platform owner (Shopify: Nada Kamel · WooCommerce: Richie Piyasirisilp).",
    chip: "MetadataUpdate", action: "Retrigger Metadata Update" },
  enrich_stale: { title: n => `${n} stale enrichment stage${s1(n)} — retrigger Enrichment once`,
    detail: "The stage failed before the index last completed. One Enrichment retrigger; Skipped, failed or not done after it goes to the Enrichment team.",
    chip: "Enrichment", action: "Retrigger Enrichment" },
  refresh_chain: { title: n => `${n} 30-day refresh step${s1(n)} due (test failed after one retrigger)`,
    detail: "Only for a merchant whose test still failed after a single retrigger. Every 30 days at most, in order: Product Ingestion › Collection Ingestion › VectorIndex Product Index › VectorIndex Collection Index › Enrichment Pipeline › Test Trigger. Each VectorIndex index runs after its own ingestion; the collection pair is included only where the Onboarding tab or missing steps show it. One step per review; the next shows only after the one before it completed. VectorIndex steps start unticked and use the daily VectorIndex cap.",
    chip: "30-day refresh", action: "Send the refresh step" },
  enrich_skip_live: { title: n => `${n} merchant${s1(n)} with Enrichment not Live — retrigger with the skip-live-check box`,
    detail: "Shipped / Flighting with enrichment not Live (NotStarted / Queued), or an ATS-cleared Processing merchant whose only gap is Enrichment skipped as not_live. After your review the hub fills the portal's Onboarding Retrigger Step page: this adID, Enrichment Pipeline, \"Non-MCP merchant (skip live check) — subject to daily limit\" ticked, RETRIGGER STEP. Once; still not Live goes to the Enrichment team. The hub stops at the portal's daily skip-live limit (50) before the portal does.",
    chip: "Enrichment · skip live", action: "Retrigger Enrichment (skip live)" },
  rerun_test: { title: n => `${n} test${s1(n)} to re-run (RE-RUN TEST)`,
    detail: "The last fix came after the last test, or no test ran. After your review the hub fills the portal's Onboarding Trigger Tests page with each adID and triggers it (no checkbox there). Then the merchant waits off this card for a newer test result.",
    chip: "Trigger Tests", action: "Trigger the tests" },
  matrix_metadata: { title: n => `${n} merchant${s1(n)} missing Metadata Update on the Step Matrix — retrigger it`,
    detail: "Processing · Merchant Testing · Waitlisted: the Onboarding tab has no Metadata Update row. Each merchant is re-read right before the send (a row there now ⇒ skipped). Sent again only after 30 min if still missing; twice in a day ⇒ a person.",
    chip: "Metadata Update", action: "Retrigger Metadata Update" },
  matrix_entry_point: { title: n => `${n} merchant${s1(n)} missing Entry Point on the Step Matrix — retrigger it`,
    detail: "Processing · Merchant Testing · Waitlisted: the Onboarding tab has no Entry Point row. Each merchant is re-read right before the send (a row there now ⇒ skipped). Sent again only after 30 min if still missing; twice in a day ⇒ a person.",
    chip: "Entry Point", action: "Retrigger Entry Point" },
  matrix_client_config: { title: n => `${n} merchant${s1(n)} missing Client Config on the Step Matrix — retrigger it`,
    detail: "Processing · Merchant Testing · Waitlisted: the Onboarding tab has no Client Config row. Each merchant is re-read right before the send (a row there now ⇒ skipped). Sent again only after 30 min if still missing; twice in a day ⇒ a person. Never offered while Waitlisted (the portal does not run it there).",
    chip: "Client Config", action: "Retrigger Client Config" },
  config_failed: { title: n => `${n} merchant${s1(n)} with a FAILED advertiser config — retrigger CosmosDBOnboarding once`,
    detail: "An All Advertiser Configs step (e.g. AdvertiserSearchConfig) FAILED and the walk stopped for a person. One CosmosDBOnboarding retrigger (never sent before, hub or Discussion); the Onboarding tab is re-read right before the send. Still failed after it ⇒ its owner (Who fixes the errors › Escalate) — never a second retrigger.",
    chip: "CosmosDBOnboarding", action: "Retrigger All Advertiser Configs" },
  ingest_reveal: { title: n => `${n} merchant${s1(n)} with an index-trigger error — run Product Ingestion to reveal the real error`,
    detail: "The error on Enrichment Trigger Index / Trigger Indexer From Enrichment hides the real one, and the Onboarding tab does not say Fully Onboarded. One Product Ingestion run; the tab is re-read right before the send (Fully Onboarded now or the error gone ⇒ skipped). Not sent again within 30 days, or after it FAILED once — then a person reads the error it shows.",
    chip: "ProductIngestion", action: "Run Product Ingestion" },
  jsu_enrich: { title: n => `${n} JS Unknown merchant${s1(n)} with Enrichment never triggered — retrigger Enrichment once`,
    detail: "The storefront is UP, IsJSEnabled is blank and Readiness Enrichment is NotStarted / Missing. The Discussion shows no Enrichment trigger and no \"skipped (not_live)\" — so one Enrichment retrigger. A not_live skip on record means no send (the pipeline would skip it again). The JS flag itself goes to Nada Kamel on its own card.",
    chip: "Enrichment", action: "Retrigger Enrichment" },
  jsu_weekly: { title: n => `${n} JS Unknown merchant${s1(n)} — weekly All Advertiser Configs › Product Ingestion`,
    detail: "IsJSEnabled is blank. Once a week: All Advertiser Configs, then Product Ingestion (the next card after the first goes), to see whether the flag changes. Between weeks the merchant is not shown. Product Ingestion completed and the next pull still reads the flag blank ⇒ a move to Blocked on Merchant (JS Unknown) to review. The tab and the ledger are re-read right before each send.",
    chip: "JS Unknown", action: "Send the weekly step" },
  password_safety: { title: n => `${n} password-protected storefront${s1(n)} — re-run the safety check (every 14 days)`,
    detail: "The storefront check found a password page: a store not launched yet, not a closed one — so it is NOT moved to Store Unavailable. The safety check is re-run every 14 days; Readiness is re-read right before each send (a check by anyone in the last 14 days ⇒ skipped). After it the new verdict is shown.",
    chip: "safety check", action: "Re-run the safety check" },
  first_test: { title: n => `${n} green merchant${s1(n)} never tested — run the first test`,
    detail: "Every readiness signal is green and no test verdict is on record (Green - Test Not Run, tier 1). After your review the hub fills the portal's Onboarding Trigger Tests page with each adID. Then the merchant waits off this card for its result (72h).",
    chip: "Trigger Tests", action: "Trigger the tests" },
};
/** Person-style lists that sit in Needs your review (ops, 2026-12-16: "the ones I pointed out go to Needs your
 *  review, the leftmost column"). Their button reads, records or opens a tool — nothing is sent from the card. */
export const REVIEW_NOTES = ["retriggered_failed", "bug_fix_config", "bug_unknown", "enrich_escalate", "enrich_reset", "unclassified_escalate", "script_email"];
/** Bug Fixing worklist action → its card (the export's Bug Fixing sheet). */
export const bugCardOf = a => /^FIX TEST/.test(a) ? "bug_fix_test" : /^RE-RUN TEST/.test(a) ? "bug_rerun_test"
  : /^FIX CONFIG/.test(a) ? "bug_fix_config" : /^UNKNOWN/.test(a) ? "bug_unknown" : null;
/** Read-only person cards, in the order they show. */
const NOTE_ORDER = ["block_reverted", "real_unsafe_review", "no_clarity", "jsu_escalate", "retriggered_failed", "failed_ours", "unclassified_escalate", "enrich_skip_live", "enrich_escalate", "enrich_reset", "ours_also",
  "storefront_unchecked", "jsu_unchecked", "jsu_review", "token_store_up", "failed_store", "failed_store_up", "failed_review", "pi_timeout", "bom_js_unknown", "bom_unknown",
  "bug_fix_test", "bug_rerun_test", "bug_fix_config", "bug_unknown", "script_email", "test_trigger", "json_review", "ne_safe_onboarded", "safety_cleared"];
const NOTE_CARD = {
  block_reverted: { tone: "bad", title: n => `${n} block${s1(n)} reverted by automation — expected none`,
    detail: "A Blocked on Safety / Merchant ended by automation in the last 24h. Review, then change the rollout.",
    chips: [["bad", "Block reverted"], ["", "notify"]], action: "Copy adIDs" },
  real_unsafe_review: { tone: "bad", title: n => `${n} real Unsafe merchant${s1(n)} for a person`,
    detail: "Unsafe with no ATS override and a blank JS flag — never assumed. JS enabled or disabled moves to Blocked on Safety on review.",
    chips: [["bad", "Real Unsafe"], ["", "human review"]], action: "Copy adIDs" },
  no_clarity: { tone: "bad", title: n => `${n} merchant${s1(n)} with no Analytics project — escalate to Nada Kamel`,
    detail: "CosmosMetadata carries no clarityProjectId. The Analytics project is fixed on the MerchantPortal Overview.",
    chips: [["bad", "Escalate"], ["", "Analytics"]], action: "Record escalation" },
  jsu_escalate: { tone: "bad", title: n => `${n} JS Unknown merchant${s1(n)} with the storefront UP — report to Nada Kamel`,
    detail: "IsJSEnabled is blank (JS Unknown) and the browser found the storefront UP. Each row also says what happens to Enrichment (retrigger card · skipped as not_live · triggered before).",
    chips: [["bad", "Escalate"], ["", "JS Unknown"]], action: "Record escalation" },
  jsu_review: { tone: "warn", title: n => `${n} storefront${s1(n)} reachable, but an error shows — a person reviews`,
    detail: "The real site and the Onboarding tab are both shown. A site that is not accessible is a Store Unavailable move instead.",
    chips: [["warn", "Human review"], ["", "site + onboarding"]], action: "Copy adIDs" },
  failed_ours: { tone: "bad", title: n => `${n} failed step${s1(n)} with our error — escalate by owner`,
    detail: "The step's error on the Onboarding tab is ours (429 / 5xx from the platform, OutOfMemory, index capacity). Shopify goes to Nada Kamel, WooCommerce to Richie Piyasirisilp, an enrichment step to the Enrichment team. A failed step is never retriggered.",
    chips: [["bad", "Escalate"], ["", "failed step"]], action: "Record escalation" },
  failed_store: { tone: "unk", title: n => `${n} failed step${s1(n)} whose error says the shop may be gone — check the storefront`,
    detail: "402 Unavailable Shop, 404, DNS or a token error on the failed step, and the storefront not checked yet (or the browser could not decide). The storefront check after the index run opens these: DOWN ⇒ a Store Unavailable move to review · UP ⇒ a person reads the error. Never moved on the wording alone.",
    chips: [["unk", "Check store"], ["", "failed step"]], action: "Copy adIDs" },
  failed_store_up: { tone: "warn", title: n => `${n} failed step${s1(n)} said the shop may be gone, but the storefront is UP — read the error`,
    detail: "The browser opened the storefront, so it is not Store Unavailable. The step still FAILED: read the onboarding status on the card and decide (reconnect, escalate, or retrigger by hand). A failed step is never retriggered from here.",
    chips: [["warn", "Human review"], ["", "store UP"]], action: "Copy adIDs" },
  failed_review: { tone: "unk", title: n => `${n} failed step${s1(n)} with no clear owner — a person reads the error`,
    detail: "No error text, a JSON parse trace, or a merchant-side cause the portal did not name. Read the Onboarding tab, then move it to Blocked on Merchant or escalate.",
    chips: [["unk", "Review"], ["", "failed step"]], action: "Copy adIDs" },
  json_review: { tone: "unk", title: n => `${n} merchant${s1(n)} with a JSON parse failure — a person decides whose it is`,
    detail: "A step failed because a product or collection field could not be read (the export's JSON - Review sheet). The field is shown; nothing is retriggered.",
    chips: [["unk", "Review"], ["", "JSON"]], action: "Copy adIDs" },
  ne_safe_onboarded: { tone: "warn", title: n => `${n} merchant${s1(n)} Safe and onboarded, but marked not eligible`,
    detail: "The isEligible flag looks stale (the export's NE Safe Onboarded sheet). A person checks the eligibility.",
    chips: [["warn", "Review"], ["", "eligibility"]], action: "Copy adIDs" },
  storefront_unchecked: { tone: "unk", title: n => `${n} store${s1(n)} with a webhook 404 / token error — storefront not checked yet`,
    detail: "Rule: not accessible ⇒ Store Unavailable move · 404 and UP ⇒ Product Ingestion, then a person reads the onboarding status · token and UP ⇒ a person. Run › Check storefronts › Store suspects opens them (and runs by itself after an index run); the answers land on this board.",
    chips: [["unk", "Not checked"], ["", "webhook"]], action: "Check storefronts" },
  jsu_unchecked: { tone: "unk", title: n => `${n} JS Unknown merchant${s1(n)} — storefront not checked yet`,
    detail: "Rule: not accessible ⇒ Store Unavailable move · accessible but an error or onboarding message shows ⇒ a person reviews. Run › Check storefronts › JS Unknown opens them.",
    chips: [["unk", "Not checked"], ["", "JS Unknown"]], action: "Check storefronts" },
  token_store_up: { tone: "warn", title: n => `${n} store${s1(n)} UP while the token service says unavailable`,
    detail: "The webhook check could not get a token, but the storefront opened. A person decides.",
    chips: [["warn", "Human review"], ["", "token"]], action: "Copy adIDs" },
  pi_timeout: { tone: "unk", title: n => `${n} onboarding summar${n === 1 ? "y" : "ies"} timed out twice — investigate`,
    detail: "The summary read timed out at 20s and again on the longer retry, but loads by hand.",
    chips: [["unk", "Timeout"], ["", "investigate"]], action: "Copy adIDs" },
  // 2026-12-29 (ops: "showing as JS unknown instead of Unknown — it is bit confused"): the usual cause is a blank JS flag.
  bom_js_unknown: { tone: "unk", title: n => `${n} Blocked on Merchant merchant${s1(n)} — JS Unknown (IsJSEnabled blank) — a person decides`,
    detail: "IsJSEnabled is blank, so whether JS is on is not known — never assumed. JS on would make it a re-onboarding candidate; JS off keeps it here (Script email).",
    chips: [["unk", "JS Unknown"], ["", "Blocked on Merchant"]], action: "Copy adIDs" },
  bom_unknown: { tone: "unk", title: n => `${n} Blocked on Merchant merchant${s1(n)} UNKNOWN — a person decides`,
    detail: "Not enough was read to decide (a blank IsJSEnabled is never assumed).",
    chips: [["unk", "UNKNOWN"], ["", "Blocked on Merchant"]], action: "Copy adIDs" },
  bug_fix_test: { tone: "bad", title: n => `${n} Bug Fixing test${s1(n)} failed for real — investigate`,
    detail: "FIX TEST: readiness is green and the test still fails. A person investigates.",
    chips: [["bad", "FIX TEST"], ["", "human"]], action: "Copy adIDs" },
  bug_rerun_test: { tone: "warn", title: n => `${n} Bug Fixing test${s1(n)} to re-run`,
    detail: "RE-RUN TEST: the last fix came after the last test. Trigger the test on the portal's Onboarding Trigger Tests.",
    chips: [["warn", "RE-RUN TEST"], ["", "portal tool"]], action: "Open Onboarding Trigger Tests" },
  bug_fix_config: { tone: "warn", title: n => `${n} Bug Fixing merchant${s1(n)} not green — retrigger the missing steps`,
    detail: "FIX CONFIG: the missing steps show on the retrigger cards above when the walk can send them; the rest are listed here.",
    chips: [["warn", "FIX CONFIG"], ["", "missing steps"]], action: "Copy adIDs" },
  retriggered_failed: { tone: "bad", title: n => `${n} step${s1(n)} retriggered before that FAILED since — a person reads the error`,
    detail: "The step was sent before (from the hub or by hand in the Discussion) and is FAILED on the Onboarding tab now. It is not retried and not moved; read the error and decide.",
    chips: [["bad", "Human review"], ["", "failed after trigger"]], action: "Copy adIDs" },
  unclassified_escalate: { tone: "bad", title: n => `${n} unclassified error${s1(n)} where Metadata Update FAILED after our retrigger — escalate`,
    detail: "Metadata Update was retriggered and its step FAILED since; it is not retried. Shopify goes to Nada Kamel, WooCommerce to Richie Piyasirisilp.",
    chips: [["bad", "Escalate"], ["", "platform owner"]], action: "Record escalation" },
  enrich_escalate: { tone: "bad", title: n => `${n} enrichment issue${s1(n)} still there after our retrigger — contact the Enrichment team`,
    detail: "Enrichment was retriggered once (or the portal skipped the trigger) and the stage is still stale, or still not Live on a Shipped / Flighting merchant. Each line names the exact error.",
    chips: [["bad", "Escalate"], ["", "Enrichment"]], action: "Record escalation" },
  enrich_reset: { tone: "bad", title: n => `${n} stale enrichment stage${s1(n)} — reset the enrichment config by hand`,
    detail: "A stage failed before the product index last completed, so a retrigger is discarded (already tried once, or Enrichment reads Completed). Checklist for each merchant: 1) copy the adIDs · 2) reset the enrichment config where your team does it (no portal tool the hub can send) · 3) retrigger Enrichment · 4) re-pull and check the stage is no longer stale — still stale ⇒ the Enrichment team (Rayhan Shikder). Each line names the stage and why.",
    chips: [["bad", "Reset config"], ["", "by hand"]], action: "Copy adIDs" },
  enrich_skip_live: { tone: "warn", title: n => `${n} Shipped / Flighting merchant${s1(n)} with Enrichment not Live — retrigger with the skip-live-check box`,
    detail: "Published but enrichment is not Live (NotStarted / Queued). Retrigger Enrichment on the Onboarding Retrigger Step tool page with \"non-MCP Merchant (skip live check)\" ticked. Still not Live after that goes to the Enrichment team. Skipped is not listed: it means enrichment already exists. Not Live on Merchant Testing / Processing is by design.",
    chips: [["warn", "Enrichment"], ["", "tool page"]], action: "Open Onboarding Retrigger Step" },
  ours_also: { tone: "warn", title: n => `${n} merchant-side row${s1(n)} outside Blocked on Merchant that also carr${n === 1 ? "ies" : "y"} our failure`,
    detail: "The merchant's blocker decides the state, but the failure that is ours needs a person. Rows already in Blocked on Merchant are hidden.",
    chips: [["warn", "Action list"], ["", "ours too"]], action: "Copy adIDs" },
  safety_cleared: { tone: "unk", title: n => `${n} merchant${s1(n)} cleared on safety but not moving — monitoring`,
    detail: "Active merchants only (Waitlisted · Processing · Merchant Testing · Shipped · Flighting). No action: the ATS team re-onboards these. Each row says WHY it stays: a failed step (Enrichment Stage 2 NotStarted is a status, not an error) · the missing steps besides Enrichment · Enrichment with its Discussion reason code. A missing step on one of them is on the retrigger card (Blocked on Merchant / Safety stay hidden there).",
    chips: [["unk", "Monitoring"], ["", "ATS"]], action: "Copy adIDs" },
  script_email: { tone: "warn", title: n => `${n} merchant${s1(n)} with JS off and no Script Email on record — send it`,
    detail: "From Shipped Not BA, Test Failed JS Off, Blocked on Merchant with JS off, and Enable Script Injection on the Onboarding tab. IsJSEnabled is false and the hub's Script ledger has nothing for the merchant. Send the Script email: after your review the hub sends it on Analytics's Script email page, one merchant at a time, and records Analytics's own answer (sent · failed with the reason · UNKNOWN, never re-sent). Or open Tools › Merchant emails with this list pasted and send there as before.",
    chips: [["warn", "Script Email"], ["", "you send"]], action: "Open in Merchant emails", mail: "script_mcp_shipped" },
  test_trigger: { tone: "warn", title: n => `${n} 30-day refresh${n === 1 ? "" : "es"} at Test Trigger — run the test`,
    detail: "The refresh steps before it (ingestion, VectorIndex indexes, Enrichment) completed this cycle. Trigger the test on the portal's Onboarding Trigger Tests; the step closes when a newer test result shows.",
    chips: [["warn", "Test Trigger"], ["", "portal tool"]], action: "Open Onboarding Trigger Tests" },
  bug_unknown: { tone: "unk", title: n => `${n} Bug Fixing merchant${s1(n)} UNKNOWN — re-pull`,
    detail: "UNKNOWN: re-read first; then retrigger the missing steps, or re-onboard.",
    chips: [["unk", "UNKNOWN"], ["", "re-pull"]], action: "Re-read" },
};

/** 12+ webhook topics missing (2026-12-15, ops): rows the store check can still help — not checked yet, or found UP
 *  (the walk now offers the register). A store found DOWN / unclear stays a person's call. */
export const storeRows = walk => walk.filter(w => (w.stop?.code === STORE && !w.storeCheck)
  || (w.next?.action === "register_webhooks" && w.storeCheck?.verdict === "ACCESSIBLE"));
/** The onboarding payload is missing until "All Advertiser Configs" runs (2026-12-15, ops) — the server's `configs` mark. */
export const configsRows = walk => walk.filter(w => !w.next && w.configs);

/** The walk is waiting on the result of a step it sent in the last 24h — never a person's item. */
export const awaitingOf = w => !w.next && w.stop?.code === "awaiting_result";

export function boardFrom(q) {
  const review = [], person = [], notes = [];
  const walk = q.walk ?? [];

  const store = storeRows(walk), configs = configsRows(walk);
  // A failed step whose owner is known sits on its own card (a move, or failed_ours / failed_store / failed_review).
  const failedOwned = walk.filter(w => w.failed && w.failed.side !== "unclassified");
  const onOwnCard = new Set([...store, ...configs, ...failedOwned].map(w => w.adID));
  // 2026-12-16: the whole order on one approval per merchant (fix-chain.ts) — the walk cards below still send one step.
  const chain = walk.filter(w => (w.chainSteps ?? []).length && !onOwnCard.has(w.adID));
  if (chain.length) review.push({ id: "chain", tone: "warn", count: chain.length,
    title: `${chain.length} merchant${s1(chain.length)} can run their missing steps in order`,
    detail: `One approval each covers the list shown. One step now, the next when a fresh read shows it done (re-checked through the day). A failed step stops the chain and goes to Human review. When every step is done, a Pending Analysis merchant that passes the Waitlisted rule is moved to Waitlisted. Every step and the move are logged. A VectorIndex build is never sent by a chain — it stops there and the merchant goes to the VectorIndex card.`,
    chips: [["w", "Retrigger"], ["", "in order"]], action: "Run missing steps in order",
    items: chain.map(w => ({ adID: w.adID, text: `${awaitingOf(w) ? `WAITING ON A RESULT: ${w.stop.why} — the chain waits for it, then goes on · ` : ""}${w.chainSteps.map((k, i) => `${i + 1}. ${CHAIN_LABEL[k] ?? k}`).join(" › ")} — ${w.state}` })) });
  // One missing step: a one-step card. Two or more: the chain card only (ops, 2026-12-16 21:22).
  const onChain = new Set(chain.map(w => w.adID));
  const stepsAll = walk.filter(w => w.next && w.next.approval !== "single" && !onOwnCard.has(w.adID) && !onChain.has(w.adID));
  // Quick steps (2026-12-18): Metadata Update / Webhook Registration — the server's own list (FixQueue.autoSend.ids).
  const quickIds = new Set((q.autoSend?.ids ?? []).map(lc));
  const quick = stepsAll.filter(w => quickIds.has(lc(w.adID)));
  const steps = stepsAll.filter(w => !quickIds.has(lc(w.adID)));
  if (quick.length) {
    const a = q.autoSend;
    const head = a.mode === "on"
      ? (a.phase === "countdown" ? `AUTOMATIC: sent at ${String(a.at ?? "").slice(11, 16)} UTC unless you skip.` : `AUTOMATIC (FIX_QUEUE_AUTO_SEND=on) — ${a.note ?? a.phase}.`)
      : "The automatic send is OFF — this card shows what it WOULD send; review and send it by hand.";
    review.push({ id: "quick", tone: "warn", count: quick.length,
      title: `${quick.length} merchant${s1(quick.length)} need only a quick step (Metadata Update · Webhook Registration)`,
      detail: `${head} Each merchant is re-read and re-decided just before its send (guardrail, daily caps, 429 stop), then re-checked.${a.more ? ` At most ${a.max} per send — ${a.more} wait for the next.` : ""}`,
      chips: [["w", "Retrigger"], ["", a.mode === "on" ? "automatic" : "auto OFF"]], action: "Review & send quick steps",
      auto: { mode: a.mode, phase: a.phase, at: a.at ?? "" },
      items: quick.map(w => ({ adID: w.adID, text: `${w.next.group} — ${w.state}` })) });
  }
  if (steps.length) review.push({ id: "walk", tone: "warn", count: steps.length,
    title: `${steps.length} merchant${steps.length === 1 ? "" : "s"} can take their next onboarding step`,
    detail: "One step each, in the walk order. Re-read and re-decided just before each send.",
    chips: [["w", "Retrigger"], ["", "one-shot"]], action: "Retrigger next steps",
    items: steps.map(w => ({ adID: w.adID, text: `${w.next.group} — ${w.state}` })) });

  if (store.length) {
    const up = store.filter(w => w.next).length, unchecked = store.length - up;
    review.push({ id: "store", tone: "warn", count: store.length,
      title: `${store.length} merchant${store.length === 1 ? "" : "s"} with 12+ webhook topics missing — check the store, then register`,
      detail: `${unchecked} to check · ${up} store${up === 1 ? "" : "s"} UP, ready to register. The check only opens each storefront; a store found UP is registered after your review, and opened again right before each send. A store found down goes to a person.`,
      chips: [["w", "Webhooks"], ["", "store checked first"]], action: "Check stores, then register",
      items: store.map(w => ({ adID: w.adID, text: w.next ? `store UP (${String(w.storeCheck.probedAt || "").slice(0, 16)}) — register webhooks — ${w.state}` : `${w.stop.why} — ${w.state}` })) });
  }

  // All Advertiser Configs: by hand (ops, 2026-12-16) unless FIX_QUEUE_CONFIGS_SEND is pilot / on (2026-12-17, ops: "trigger
  // the DB onboarding BEFORE Product and Collection Ingestion") — then a reviewed send through the Retrigger Step API.
  const cfMode = q.configsSend?.mode ?? "off";
  if (configs.length && cfMode !== "off") review.push({ id: "configs", tone: "warn", count: configs.length,
    title: `${configs.length} merchant${s1(configs.length)} with no onboarding payload — send All Advertiser Configs first`,
    detail: `${cfMode === "pilot" ? "PILOT (FIX_QUEUE_CONFIGS_SEND=pilot): ONE merchant per send — read its re-check before the next. " : ""}CosmosDBOnboarding through the Retrigger Step API, so Product / Collection Ingestion can follow. Re-read just before the send: only a payload the portal still answers as absent is sent; an unread answer is UNKNOWN. Not yet confirmed: whether this alone creates the payload, or the Advertiser Onboarding page's Status + Batch are needed — the re-check says which.`,
    chips: [["w", "Retrigger"], ["", cfMode === "pilot" ? "pilot · 1 per send" : "reviewed"]], action: "Send All Advertiser Configs",
    items: configs.map(w => ({ adID: w.adID, text: `${w.configs.why} — ${w.state}` })) });
  else if (configs.length) person.push({ id: "configs", tone: "warn", count: configs.length,
    title: `${configs.length} merchant${configs.length === 1 ? "" : "s"} with no onboarding payload — run All Advertiser Configs by hand`,
    detail: "On the Advertiser Onboarding page: pick the Status (Processing or Waitlisted) and the right Batch. The hub does not send this step. Once the payload shows, the missing steps come back on the in-order card.",
    chips: [["warn", "By hand"], ["", "Advertiser Onboarding"]], action: "Copy adIDs",
    items: configs.map(w => ({ adID: w.adID, text: `${w.configs.why} — ${w.state}` })) });

  const vectorindex = walk.filter(w => w.next && w.next.approval === "single" && !onChain.has(w.adID));
  if (vectorindex.length) review.push({ id: "vectorindex", tone: "warn", count: vectorindex.length,
    title: `${vectorindex.length} VectorIndex build${vectorindex.length === 1 ? "" : "s"} — each its own approval`,
    detail: `${q.milvusFiredToday ?? 0} of ${q.milvusCap ?? 0} used today.`,
    chips: [["w", "Retrigger"], ["warn", `VectorIndex cap ${q.milvusFiredToday ?? 0} of ${q.milvusCap ?? 0} used`]], action: "Rebuild indexes",
    items: vectorindex.map(w => ({ adID: w.adID, text: `${w.next.group} (${w.next.kind})` })) });

  const rdSend = (q.readiness ?? []).filter(r => !r.held);
  for (const [key, rows] of by(rdSend, r => r.key)) review.push({ id: `rd:${key}`, tone: "warn", count: rows.length,
    title: `${rows.length} × ${READINESS_LABEL[key] ?? `${key} retrigger`}`, detail: "Readiness re-read before each send.",
    chips: [["w", "Retrigger"], ["", "one-shot"]], action: `Retrigger ${key}`,
    items: rows.map(r => ({ adID: r.adID, text: r.why })) });

  for (const [k, rows] of by(q.move ?? [], m => `${m.target}\u0000${m.source}`)) {
    const [target, source] = k.split("\u0000");
    review.push({ id: `move:${k}`, tone: "bad", count: rows.length,
      title: `${rows.length} to move → ${target}`, detail: `Why: ${MOVE_FROM[source] ?? source}. Each state re-read, then ONE bulk request.`,
      chips: [["w", "Status change"], ["", source]], action: `Move to ${target}`,
      items: rows.map(m => ({ adID: m.adID, text: `${m.from} — ${m.why}` })) });
  }

  const pre = q.preOnboarding ?? [];
  if (pre.length) review.push({ id: "pre", tone: "warn", count: pre.length,
    title: `${pre.length} pre-onboarding check${pre.length === 1 ? "" : "s"}`,
    detail: `${pre.filter(p => p.confirmed).length} confirmed · ${pre.filter(p => !p.confirmed).length} unconfirmed (left unticked). Two approvals: upload, then submit.`,
    chips: [["w", "Pre-onboarding"], ["", "two approvals"]], action: "Upload, then submit",
    items: pre.map(p => { const o = (q.notices ?? []).find(n => n.card === "ours_also" && n.adID === p.adID);
      return { adID: p.adID, text: `${p.confirmed ? "" : "UNCONFIRMED — "}${p.why}${o ? ` · ⚠ also: ${o.text}` : ""}` }; }) });

  // 2026-12-15 manual rules: one-off writes, each its own review, re-decided at the send.
  for (const [action, rows] of by(q.manual ?? [], m => m.action)) {
    const m = MANUAL_CARD[action] ?? { title: n => `${n} × ${action}`, detail: "", chip: action, action };
    // The portal's skip-live daily limit, counted by the hub (2026-12-16): shown like the VectorIndex cap.
    const capLine = action === "enrich_skip_live" && q.skipLiveCap ? ` Skip live check: ${q.skipLiveUsedToday ?? 0} of ${q.skipLiveCap} used today.` : "";
    review.push({ id: `manual:${action}`, tone: "warn", count: rows.length, title: m.title(rows.length), detail: m.detail + capLine,
      chips: [["w", "Retrigger"], ["", m.chip]], action: m.action, items: rows.map(r => ({ adID: r.adID, text: `${r.why} — ${r.state}` })) });
  }

  // Client Config not enabled (2026-12-16): the export lists it; the hub cannot send its retrigger, so a person does it.
  const cc = q.clientConfig ?? [];
  if (cc.length) person.push({ id: "clientconfig", tone: "warn", count: cc.length,
    title: `${cc.length} merchant${s1(cc.length)} with Client Config not enabled`,
    detail: "From the export's ClientConfig list (Readiness). The hub does not send this retrigger (its request is not confirmed) — enable the client config by hand, or escalate.",
    chips: [["warn", "Client Config"], ["", "by hand"]], action: "Copy adIDs",
    items: cc.map(r => ({ adID: r.adID, text: `${r.band} · ${r.state} · ${r.platform}` })) });

  const rfm = q.readyForMerchant ?? [];
  if (rfm.length) review.push({ id: "rfm", tone: "ok", count: rfm.length,
    title: `${rfm.length} off-waitlist email${rfm.length === 1 ? "" : "s"}`, detail: "Preview first, then send the previewed ones.",
    chips: [["w", "Email"], ["", "Analytics"]], action: "Preview, then send",
    items: rfm.map(a => ({ adID: a, text: "Ready for Merchant" })) });

  // A step sent in the last 24h whose result is not in yet is waiting, not a person's item (2026-12-16, ops). With a
  // chain list it sits on the chain card; without one it is a note only — it comes back when the result is in.
  const waiting = walk.filter(w => awaitingOf(w) && !onOwnCard.has(w.adID) && !(w.chainSteps ?? []).length);
  if (waiting.length) notes.push(`${waiting.length} merchant(s) waiting on the result of a step sent in the last 24h — nothing to do now: ${waiting.map(w => `${w.adID} (${w.stop.why})`).join("; ")}.`);
  // A merchant-side stop already on a reviewed move card is that card's row — listed once (2026-12-17, UX review: it was on
  // both, and its "Record escalation" opened an empty sheet — merchant-side is never an escalation candidate).
  const onMove = new Set((q.move ?? []).map(m => m.adID));
  const shadow = Object.fromEntries(Object.entries(SHADOWED_BY).map(([code, f]) => [code, new Set(f(q).map(x => x.adID))]));
  for (const [code, rows] of by(walk.filter(w => w.stop && !awaitingOf(w) && !onOwnCard.has(w.adID)
      && !shadow[w.stop.code]?.has(w.adID)
      && !(w.stop.code === "merchant_side" && onMove.has(w.adID))), w => w.stop.code)) person.push({ id: `stop:${code}`,
    tone: UNREAD.has(code) ? "unk" : "bad", count: rows.length,
    title: `${rows.length} merchant${rows.length === 1 ? "" : "s"} the hub cannot send for — ${STOP_TITLE[code] ?? code}`,
    detail: "Escalate by owner, or fix by hand.",
    items: rows.map(w => ({ adID: w.adID, text: w.failed ? `${w.failed.step} FAILED — ${w.failed.error || "(no error text)"}` : w.storeCheck ? `store check: ${w.storeCheck.verdict === "INACCESSIBLE" ? "DOWN" : "unclear"}${w.storeCheck.reason ? ` — ${w.storeCheck.reason}` : ""} · ${w.stop.why}` : w.stop.why })),
    ...(UNREAD.has(code) ? { chips: [["unk", "UNKNOWN"]], action: "Re-read" }
      : code === "milvus_cap" ? { tone: "warn", detail: "Today's VectorIndex builds are used up — these go out tomorrow on their own card. Nothing to escalate.", chips: [["warn", "Tomorrow"], ["", "VectorIndex cap"]], action: "Copy adIDs" }
      : code === "merchant_side" ? { tone: "warn", detail: "The merchant's to fix — not an escalation. A move to Blocked on Merchant, when one is due, is on its own review card.", chips: [["warn", "Merchant-side"]], action: "Copy adIDs" }
      : code === "manual_step" ? { tone: "warn", detail: "On the Advertiser Onboarding page: pick the Status (Processing or Waitlisted) and the right Batch. The hub does not send this step.", chips: [["warn", "By hand"], ["", "Advertiser Onboarding"]], action: "Copy adIDs" }
      : { chips: [["bad", "Escalate"], ["", code]], action: "Record escalation" }) });

  const held = (q.readiness ?? []).filter(r => r.held);
  if (held.length) person.push({ id: "rd-held", tone: "bad", count: held.length,
    title: `${held.length} readiness retrigger${held.length === 1 ? "" : "s"} held`, detail: "Tried before, or the portal disagrees with itself — a person decides.",
    chips: [["bad", "Held"], ["", "tried before"]], action: "Decide by hand",
    items: held.map(r => ({ adID: r.adID, text: `${r.key}: ${r.held}` })) });

  // Person cards (read-only notices) + the retest lane's Bug Fixing rows, filed by their worklist action.
  const bugOf = r => /^bug\s*fixing$/i.test(String(r.state ?? "").trim()) ? bugCardOf(r.action) : null;
  // Bug Fixing RE-RUN TEST is the server's "Trigger the tests" review card (or waiting for its result) — never a person card.
  const notices = [...(q.notices ?? []),
    ...(q.retest ?? []).filter(r => bugOf(r) && bugOf(r) !== "bug_rerun_test").map(r => ({ adID: r.adID, card: bugOf(r), text: `${r.action} · ${r.why}` }))]
    // One merchant, one answer (2026-12-17 UX review): a weaker card that says the same thing is dropped, and the
    // "ours too" hint of a pre-onboarding merchant already rides on its upload row.
    .filter(n => !SAME_ANSWER.some(([hid, kept]) => n.card === hid && (q.notices ?? []).some(m => m.card === kept && m.adID === n.adID)))
    .filter(n => !(n.card === "ours_also" && (q.preOnboarding ?? []).some(x => x.adID === n.adID)))
    // A test that failed after one retrigger is the 30-day refresh card's (ops, 2026-12-16) — not also "investigate".
    .filter(n => !(n.card === "bug_fix_test" && (q.manual ?? []).some(m => m.action === "refresh_chain" && m.adID === n.adID)));
  for (const id of NOTE_ORDER) {
    const rows = notices.filter(n => n.card === id);
    if (!rows.length) continue;
    const n = NOTE_CARD[id];
    (REVIEW_NOTES.includes(id) ? review : person).push({ id: `note:${id}`, tone: n.tone, count: rows.length, title: n.title(rows.length), detail: n.detail, chips: n.chips,
      action: n.action, ...(n.mail ? { mail: n.mail } : {}),
      ...((id === "bug_rerun_test" || id === "test_trigger") && q.triggerTestsUrl ? { href: q.triggerTestsUrl }
        : id === "enrich_skip_live" && q.retriggerStepUrl ? { href: q.retriggerStepUrl } : {}),
      items: rows.map(r => ({ adID: r.adID, text: r.text })) });
  }
  if (q.testTriggerWaiting?.length) notes.push(`${q.testTriggerWaiting.length} Bug Fixing test(s) triggered from Today — waiting for a newer test result before they show again.`);

  // A RE-RUN TEST outside Bug Fixing is the "Trigger the tests" card too (2026-12-17) — or waiting for its result.
  const onTrigger = new Set([...(q.manual ?? []).filter(m => m.action === "rerun_test" || m.action === "refresh_chain").map(m => m.adID), ...(q.testTriggerWaiting ?? [])]);
  const retest = (q.retest ?? []).filter(r => !bugOf(r) && !onTrigger.has(r.adID));
  if (retest.length) person.push({ id: "retest", tone: "bad", count: retest.length,
    title: `${retest.length} test${retest.length === 1 ? "" : "s"} failed — re-run by hand`,
    detail: q.retestBlocked ? `${q.retestBlocked} more in the two Blocked states are counted, not listed.` : "Read-only.",
    chips: [["bad", "Test failed"], ["", "read-only"]], action: "Re-run the test",
    items: retest.map(r => ({ adID: r.adID, text: `${r.state} — ${r.why}` })) });

  if (q.passwordSafety?.note) notes.push(q.passwordSafety.note);
  if (q.downStoreHeld?.note) notes.push(q.downStoreHeld.note);
  if (q.movedOutHidden) notes.push(`${q.movedOutHidden} merchant(s) moved out of Processing / Merchant Testing since this pull — no longer tracked here.`);
  if (q.safetyRerunHidden) notes.push(`${q.safetyRerunHidden} Blocked on Safety merchant(s) with SitescrapeFailed had a safety check in the last 30 days — hidden until it is due.`);
  if (q.walkByDesign) notes.push(`${q.walkByDesign} merchant(s) whose only gap is enrichment below Live — by design, not listed.`);
  if (q.readinessNote) notes.push(q.readinessNote);
  if (q.refreshNote) notes.push(q.refreshNote);
  if (q.matrixNote) notes.push(q.matrixNote);

  const sum = cs => cs.reduce((n, c) => n + c.count, 0);
  return { review, person, notes, totals: { review: sum(review), person: sum(person), byDesign: q.walkByDesign ?? 0 } };
}

// ── Phase 2: Sending & re-checking (GET /mcp/fix-queue/run) and Done today (GET /mcp/fix-queue/history) ──
// Still PURE and still only grouping: every outcome / verdict word is the server's.

const countBy = (rows, f) => rows.reduce((m, r) => { const k = f(r); m[k] = (m[k] || 0) + 1; return m; }, {});
const words = o => Object.entries(o).map(([k, n]) => `${n} ${k}`).join(" · ");
const up = s => String(s ?? "").replace(/_/g, " ");
const time = s => { const d = new Date(s); return isNaN(d) ? "" : d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }); };
const GOOD = new Set(["cleared", "moved", "sent", "result in"]);
const BAD = new Set(["still missing", "not moved", "failed now", "failed", "refused", "throttled"]);
const chipKind = w => GOOD.has(w) ? "ok" : BAD.has(w) ? "bad" : /unknown|not re-checked|unread/i.test(w) ? "unk" : "";
const chipsOf = counts => Object.entries(counts).map(([w, n]) => [chipKind(w), `${n} ${w}`]);

/**
 * Cards for work in flight or waiting for its re-check. `expected` = { run: n } — how many items the
 * last send from this page asked for (the server's run state does not carry the total).
 * Card = { id, title, detail, pct, status, chips, items, act? } — `act` is a read-only follow-up
 * (re-check / refresh) or, for an uploaded pre-onboarding job, the SECOND approval.
 */
/**
 * Failures of the day's bulk sends (2026-12-16, ops): a batch never stops for one merchant (only a 429 stops it),
 * so every item that FAILED, came back UNKNOWN or was THROTTLED is listed here for a person — merchant, what was
 * sent, when, and the exact error. Read only: it lists, it never re-sends. Lives in Needs your review.
 */
export const FAILED_OUTCOMES = new Set(["failed", "unread", "throttled", "skipped"]);
/**
 * WHICH PULL a result came from (2026-12-28, ops: "it is bit confusing for these error came from MCP or other runs …
 * each pull reset it but it can be review with history"). Today's lanes show the LOADED pull's results; every other
 * pull's are on one folded card, grouped by pull, never deleted. A result with no pull recorded (older sends) stays in
 * view — UNKNOWN is never hidden (§0). Nothing here is a verdict: it only sorts the server's rows.
 */
export const currentPull = (run, hist) => hist?.pull?.key ?? run?.pull?.key ?? "";
export const inPull = (ds, cur) => !cur || !ds || ds === cur;
export const pullName = (ds, d) => (ds && (d?.pullLabels?.[ds] ?? (String(ds).startsWith("fixer:") ? `Merchant Fixer · ${String(ds).slice(6)}` : ds))) || "pull not recorded";
/** The day's batch rows, newest result per (merchant, action), each with the pull it was sent from. */
function batchRows(d) {
  // Every run of the day (2026-12-17: a new send no longer replaces the last one's rows), and the items a 429 or the
  // batch cap SKIPPED — they were not sent and are not re-sent by themselves.
  // 2026-12-19 (live): a move row carries no time of its own — it takes its batch's ("time not recorded" before).
  const all = [...[d?.run, ...(d?.runs ?? [])].filter(Boolean).flatMap(r => r.rows.map(x => ({ ...x, at: x.at || r.startedAt || "", dataset: r.dataset }))).map(r => ({ ...r, what: r.key || r.action })),
    ...(d?.moves ?? []).flatMap(m => m.rows.map(r => ({ ...r, at: r.at || m.at || "", what: `move to ${m.target}`, dataset: m.dataset })))];
  const newest = new Map();
  for (const r of all) {
    const k = `${String(r.adID).toLowerCase()}|${r.what}`, o = newest.get(k);
    if (!o || String(r.at) > String(o.at)) newest.set(k, r);
  }
  return [...newest.values()];
}
/**
 * One folded card for the OTHER pulls of the day: their failed / UNKNOWN batch items and re-checks that said no or could
 * not tell, grouped by pull. Their good results are counted in the detail. null when nothing came from another pull.
 */
export function otherPullsCard(run, hist) {
  const cur = currentPull(run, hist);
  if (!cur) return null;
  const isOther = ds => !!ds && ds !== cur;
  const fails = batchRows(run).filter(r => isOther(r.dataset) && FAILED_OUTCOMES.has(r.outcome))
    .map(r => ({ ds: r.dataset, adID: r.adID, text: `${r.what} — ${up(r.outcome).toUpperCase()} at ${r.at ? time(r.at) : "time not recorded"}: ${r.why}` }));
  const hrows = (hist?.rows ?? []).filter(r => isOther(r.dataset));
  const notGood = hrows.filter(r => !GOOD.has(verdictOf(r.verify)) && !/pending|submitted/.test(verdictOf(r.verify)))
    .map(r => ({ ds: r.dataset, adID: r.adID, text: `${r.what} — ${r.verify || "not re-checked (UNKNOWN)"} · sent ${time(r.at)}` }));
  const items = [...fails, ...notGood];
  const good = hrows.length - notGood.length;
  if (!items.length && !good) return null;
  const byPull = countBy(items, i => pullName(i.ds, run ?? hist));
  return { id: "note:other_pulls", tone: "unk", count: items.length, folded: true,
    title: `From other pulls today: ${items.length} to look at${items.length ? ` (${words(byPull)})` : ""}`,
    detail: `Today shows ${pullName(cur, run ?? hist)}. These came from the other pulls you ran today — kept, not deleted.`
      + `${good ? ` ${good} more from other pulls went through (Done today).` : ""} Load that pull to work them.`,
    chips: Object.entries(byPull).map(([k, n]) => ["unk", `${n} ${k}`]),
    items: items.sort((x, y) => pullName(x.ds, run ?? hist).localeCompare(pullName(y.ds, run ?? hist)))
      .map(i => ({ adID: i.adID, text: `[${pullName(i.ds, run ?? hist)}] ${i.text}` })) };
}
export function batchFailureCard(d) {
  const cur = currentPull(d, null);
  const all = batchRows(d).filter(r => inPull(r.dataset, cur));
  // One line per merchant + action, its NEWEST result (2026-12-19: a merchant re-sent after a fix was listed twice, and a
  // failure stayed after a later send went through). Only a newest result that failed is listed.
  const rows = all.filter(r => FAILED_OUTCOMES.has(r.outcome));
  if (!rows.length) return null;
  return { id: "note:batch_failures", tone: "bad", count: rows.length,
    title: `${rows.length} item${s1(rows.length)} failed in today's bulk sends — the rest of each batch went on`,
    detail: "Each was logged and skipped; nothing here is re-sent by itself. A 429 still stops a batch (Shopify throttling, counted across the team). UNKNOWN = the request may have landed: re-check before sending again.",
    chips: [["bad", "Failed"], ["", "logged"]], action: "Copy adIDs",
    items: rows.map(r => ({ adID: r.adID, text: `${r.what} — ${up(r.outcome).toUpperCase()} at ${r.at ? time(r.at) : "time not recorded"}: ${r.why}` })) };
}

/**
 * THE REVIEW SHEET FOLLOWS ITS SEND TO THE END (2026-12-17, ops: "close the window only when it actually succeeded or
 * failed — never in the middle"). `sent` = what confirm() posted ({ kind, jobId, moveId, at, error }); `d` = GET
 * /mcp/fix-queue/run. Answers the headline, one line per merchant, and `final` — the sheet can be closed only then.
 * Nothing here decides a verdict: it reads the server's rows and re-checks.
 */
/**
 * How a followed send ended (2026-12-17, ops: "minimize, auto-close when completed, and if failed then remain").
 * "running" — not final yet · "clean" — final, every row sent and every re-check good (or no rows to judge) · "attention"
 * — anything else: an error, a refusal, a 429 / skipped, an UNKNOWN, a re-check that did not clear. Reads sendProgress's
 * answer only — never a verdict of its own.
 */
const CLEAN_OUTCOME = new Set(["sent", "SENT", "ALREADY SENT"]);
const CLEAN_VERDICT = new Set(["", "cleared", "moved", "pending_result", "enrichment_pending", "no_action"]);
/** `kind` = the send kind: one the sheet does not follow per merchant ("Started — follow it on its lane card") is
 *  "untracked" — never auto-closed, never called finished. */
/**
 * A send that sent NOTHING (2026-12-17 test + UX reports: it read "Finished — 0 sent" in green, and an "already done"
 * merchant read "REFUSED — stopped_now: … done"). Every row the re-read found already done ⇒ "Already done — nothing to
 * send", clean (closes by itself). Anything else ⇒ "Not sent — N refused", red; the rows keep the exact reasons.
 */
const ALREADY_DONE_RE = /^stopped_now: Re-read: the walk stops now — done:/i;
function nothingSent(raw, rows) {
  const done = (raw ?? []).length > 0 && (raw ?? []).every(x => x.outcome === "refused" && ALREADY_DONE_RE.test(String(x.why ?? "")));
  return done
    ? { final: true, tone: "ok", alreadyDone: true, headline: `Already done — nothing to send (${raw.length} merchant${raw.length === 1 ? "" : "s"} re-read: no step left)`,
        rows: rows.map(x => ({ ...x, text: `ALREADY DONE — ${String(x.text).replace(/^REFUSED — (stopped_now|plan_changed): /, "")}` })) }
    : { final: true, tone: "bad", headline: `Not sent — ${(raw ?? []).length} refused, nothing went out (each reason below)`, rows };
}
export function finishOf(p, kind) {
  if (kind && !FOLLOWED_KINDS.has(kind)) return "untracked";
  if (!p || !p.final) return "running";
  if (p.alreadyDone) return "clean";
  if (p.tone === "bad") return "attention";
  return (p.rows ?? []).every(r => CLEAN_OUTCOME.has(r.outcome) && CLEAN_VERDICT.has(String(r.verdict ?? ""))) ? "clean" : "attention";
}
/** One line for a finished send: "Retrigger next steps — 16 sent · 16 cleared". */
export function finishLine(label, p) {
  if (p?.summary) return `${label} — ${p.summary}`;   // a send that lists only its failures (Script email) says its own counts
  const rows = p?.rows ?? [];
  const n = f => rows.filter(f).length;
  const parts = [`${n(r => CLEAN_OUTCOME.has(r.outcome))} sent`];
  const cleared = n(r => r.verdict === "cleared" || r.verdict === "moved");
  if (cleared) parts.push(`${cleared} cleared`);
  const other = rows.length - n(r => CLEAN_OUTCOME.has(r.outcome) && CLEAN_VERDICT.has(String(r.verdict ?? "")));
  if (other) parts.push(`${other} need a look`);
  return `${label} — ${rows.length ? parts.join(" · ") : p?.headline ?? "finished"}`;
}
/**
 * What a queued send is waiting for, in words (2026-12-19 review: "Queued (#1) — starts by itself…" sat ~50 s naming
 * nothing). Read from the run state the page already has (GET /mcp/fix-queue/run): the send in progress, its re-check
 * time, a move and its re-check, and how many queued sends are ahead. Nothing it cannot read is guessed.
 */
const hm = s => { const d = new Date(s); return isNaN(d) ? "" : `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; };
export function queuedWaitLine(d, qi) {
  const r = d?.run, m = (d?.moves ?? []).find(x => x.running || x.verifying);
  const what = r?.running ? "the send in progress"
    : r?.verifying ? `the re-check of the last send${hm(r.verifyAt) ? ` at ${hm(r.verifyAt)}` : ""}`
    : m ? `the move to ${m.target}${m.verifying && hm(m.verifyAt) ? ` (re-check at ${hm(m.verifyAt)})` : ""}`
    : "the current send";
  return `Queued (#${qi + 1}) — waiting for ${what}${qi > 0 ? ` and ${qi} queued send${qi === 1 ? "" : "s"} ahead` : ""}; it starts by itself`;
}

export const FOLLOWED_KINDS = new Set(["walk", "readiness", "manual", "move", "rfm_send", "script_send"]);
export function sendProgress(sent, d, now = Date.now()) {
  if (!sent) return null;
  if (sent.error) return { final: true, tone: "bad", headline: `Not sent — ${sent.error}`, rows: [] };
  if (!FOLLOWED_KINDS.has(sent.kind))
    return { final: true, tone: "ok", headline: sent.kind === "chain"
      ? "Chain started — it runs in the background over the next re-checks; follow it on the Step chain card"
      : "Started — follow it on its lane card", rows: [] };
  const qi = (d?.queue ?? []).findIndex(j => j.id === sent.jobId);
  if (qi >= 0) return { final: false, tone: "unk", headline: queuedWaitLine(d, qi), rows: [] };
  const lostOr = what => now - Date.parse(sent.at) > 20000
    ? { final: true, tone: "unk", headline: `This send is no longer listed (hub restarted?) — its result is UNKNOWN; see Done today`, rows: [] }
    : { final: false, tone: "unk", headline: what, rows: [] };
  const line = (adID, outcome, why, v) => ({ adID, outcome, verdict: v?.verdict ?? "",
    text: v ? `${up(v.verdict).toUpperCase()} — ${v.why ?? v.state ?? ""}` : `${up(outcome).toUpperCase()}${why ? ` — ${why}` : ""}` });
  if (sent.kind === "rfm_send") {
    const r = d?.rfm;
    if (!r) return lostOr("Starting…");
    const rows = (r.rows ?? []).map(x => ({ adID: x.adId, outcome: x.outcome, verdict: "", text: `${x.outcome}${x.detail ? ` — ${x.detail}` : ""}` }));
    return { final: !r.running, tone: r.running ? "unk" : "ok", headline: r.running ? `Sending one at a time… ${rows.length} done` : `Finished — ${rows.length} merchant(s)`, rows };
  }
  if (sent.kind === "script_send") {
    const r = d?.script;
    if (!r || Date.parse(r.startedAt) < Date.parse(sent.at) - 5000) return lostOr("Starting…");
    const all = (r.rows ?? []).map(x => ({ adID: x.adId, outcome: x.outcome, verdict: "", text: `${x.outcome}${x.detail ? ` — ${x.detail}` : ""}` }));
    // 2026-12-28 (ops: "already sent does not need to listed … only listed real failure"): SENT and ALREADY SENT (Analytics's
    // own record — nothing was clicked, and it is filed as sent so it never comes back) are COUNTED; only what did not go
    // out is LISTED — FAILED with Analytics's reason, NO PROJECT, NOT SENT, UNKNOWN.
    const nSent = all.filter(x => x.outcome === "SENT").length, nAlready = all.filter(x => x.outcome === "ALREADY SENT").length;
    const rows = all.filter(x => x.outcome !== "SENT" && x.outcome !== "ALREADY SENT");
    const bad = rows.some(x => x.outcome === "UNKNOWN" || x.outcome === "FAILED");
    const summary = `${nSent} sent${nAlready ? ` · ${nAlready} already sent before (Analytics's record — not re-sent, not listed)` : ""} · ${rows.length} not sent${rows.length ? " — listed below" : ""}`;
    return { final: !r.running, tone: r.running ? "unk" : bad ? "bad" : "ok", summary, all: all.length,
      headline: r.running ? `Sending the Script email one at a time… ${all.length} done` : `Finished — ${all.length} merchant(s): ${nSent} sent${rows.length ? `, ${rows.length} not sent` : ""}`, rows };
  }
  if (sent.kind === "move") {
    const m = (d?.moves ?? []).find(x => (sent.jobId && x.jobId === sent.jobId) || (sent.moveId && x.id === sent.moveId));
    if (!m) return lostOr("Starting…");
    const rows = m.rows.map(r => line(r.adID, r.outcome, r.why, r.verify));
    const waiting = m.rows.some(r => r.outcome === "sent" && !r.verify) && !!m.verifyAt;
    const final = !m.running && !m.verifying && !waiting;
    // Nothing was sent (e.g. the debug Chrome could not be attached): that is a refusal, never "Finished" (2026-12-17).
    if (final && !m.rows.length) return { final, tone: "bad", rows, headline: `Not sent — ${m.note || "no merchant was sent"}` };
    return { final, tone: final ? "ok" : "unk", rows,
      headline: m.running ? "Sending the status change…" : m.verifying ? "Re-reading the states…"
        : waiting ? `Sent — the states are re-read at ${time(m.verifyAt)}` : `Finished${m.note ? ` — ${m.note}` : ""}` };
  }
  const r = [d?.run, ...(d?.runs ?? [])].find(x => x && x.jobId === sent.jobId);
  if (!r) return lostOr("Starting…");
  const rows = r.rows.map(x => line(x.adID, x.outcome, x.why, x.verify));
  const total = r.total ?? rows.length;
  const final = !r.running && !r.verifying && !r.verifyAt;
  if (final && !rows.length) return { final, tone: "bad", rows, headline: `Not sent — ${r.note || "no merchant was sent"}` };
  if (final && !rows.some(x => x.outcome === "sent")) return nothingSent(r.rows, rows);
  return { final, tone: final ? "ok" : "unk", rows,
    headline: r.running ? `Sending… ${rows.length} of ${total} decided (each merchant re-read first)`
      : r.verifying ? "Re-reading the merchants…"
      : r.verifyAt ? `Sent — re-read at ${time(r.verifyAt)}`
      : `Finished — ${rows.filter(x => x.outcome === "sent").length} sent${r.note ? ` · ${r.note}` : ""}` };
}

export function sendingCards(d, expected = {}) {
  const out = [];
  if (!d) return out;
  const run = d.run;
  if (run && (run.running || run.verifying || run.rows.some(r => r.outcome === "sent" && !r.verify))) {
    const n = run.rows.length, total = Math.max(n, expected.run ?? 0), sent = run.rows.filter(r => r.outcome === "sent");
    const verified = sent.filter(r => r.verify).length;
    out.push({ id: `run:${run.id}`, title: run.running ? `Sending ${n}${total ? ` of ${total}` : ""} retrigger${total === 1 ? "" : "s"}…` : `${sent.length} retrigger${sent.length === 1 ? "" : "s"} sent — waiting for the re-check`,
      detail: run.note || (run.verifying ? "Re-checking now…" : run.verifyAt ? `Automatic re-check at ${time(run.verifyAt)}.` : run.running ? "Re-read and re-decided before each send." : "No automatic re-check is scheduled — re-check by hand."),
      pct: run.running ? (total ? Math.round(n / total * 55) : 10) : 55 + Math.round(verified / Math.max(1, sent.length) * 45),
      status: words(countBy(run.rows, r => up(r.outcome))),
      chips: chipsOf(countBy(run.rows, r => up(r.outcome))),
      items: run.rows.map(r => ({ adID: r.adID, text: `${r.key || r.action} — ${up(r.outcome).toUpperCase()}: ${r.why}${r.verify ? ` · re-check: ${up(r.verify.verdict).toUpperCase()} — ${r.verify.why}` : ""}` })),
      act: run.running || run.verifying ? null : { what: "recheck_run", label: "Re-check now" },
      // 2026-12-29 (ops): a running send can be cancelled — the merchants not yet sent are skipped; queued sends are dropped too.
      stop: run.running ? { what: "cancel_sends", label: "Cancel the rest" } : null });
  }
  // Queued sends (approved, waiting for the writer): listed, and cancellable (2026-12-29).
  const q = d.queue ?? [];
  if (q.length) out.push({ id: "queue", title: `${q.length} send${q.length === 1 ? "" : "s"} queued — each starts by itself when the one before it is done`,
    detail: "Approved and waiting. Cancel drops them all (and stops the running send before its next merchant); a cancelled send needs a new review.",
    pct: 0, status: `${q.reduce((t, j) => t + (j.n || 0), 0)} merchants waiting`, chips: [],
    items: q.map((j, i) => ({ adID: `#${i + 1}`, text: `${j.label} — ${j.n} merchant${j.n === 1 ? "" : "s"}, queued ${time(j.queuedAt)}` })),
    act: null, stop: { what: "cancel_sends", label: "Cancel all queued" } });
  for (const m of d.moves ?? []) {
    const sent = m.rows.filter(r => r.outcome === "sent");
    if (!(m.running || m.verifying || sent.some(r => !r.verify))) continue;
    out.push({ id: `move:${m.id}`, title: m.running ? `Moving to ${m.target}…` : `${sent.length} moved to ${m.target} — waiting for the re-check`,
      detail: m.note || (m.verifying ? "Re-checking now…" : m.verifyAt ? `Automatic re-check at ${time(m.verifyAt)}.` : `From ${m.source}. Re-check by hand.`),
      pct: m.running ? 30 : 55 + Math.round(sent.filter(r => r.verify).length / Math.max(1, sent.length) * 45),
      status: words(countBy(m.rows, r => up(r.outcome))), chips: chipsOf(countBy(m.rows, r => up(r.outcome))),
      items: m.rows.map(r => ({ adID: r.adID, text: `${up(r.outcome).toUpperCase()}: ${r.why}${r.verify ? ` · re-check: ${up(r.verify.verdict).toUpperCase()}${r.verify.state ? ` — now ${r.verify.state}` : ""}` : ""}` })),
      act: m.running || m.verifying ? null : { what: "recheck_move", id: m.id, label: "Re-check now" } });
  }
  for (const j of d.preJobs ?? []) {
    const inc = j.rows.filter(x => x.included);
    if (j.phase === "submitted" && inc.every(x => x.result || x.status === "not accepted")) continue;   // finished → Done
    // A failed job with nothing in it sent nothing (2026-12-29 UX review: "Pre-onboarding check: failed · 0 in the file" sat
    // in Running and on the progress bar all day) — no card. A failed job WITH merchants stays, but is not "in progress".
    if (j.phase === "failed" && !inc.length) continue;
    out.push({ id: `pre:${j.id}`, title: j.phase === "uploaded" ? `${inc.length} uploaded — submit to run the check` : `Pre-onboarding check: ${up(j.phase)}`,
      detail: [j.fileName, j.jobId ? `job ${j.jobId}` : "", j.jobStatus, j.note].filter(Boolean).join(" · "),
      pct: { uploading: 15, uploaded: 35, submitting: 50, submitted: 75, failed: 100 }[j.phase] ?? 0,
      status: j.progress && Object.keys(j.progress.counts ?? {}).length ? words(j.progress.counts) : `${inc.length} in the file${j.rows.length > inc.length ? ` · ${j.rows.length - inc.length} left out` : ""}`,
      chips: j.phase === "failed" ? [["bad", "failed"]] : [],
      items: j.rows.map(x => ({ adID: x.adID, text: x.included ? (x.status === "not accepted" ? "the portal did not accept this shop" : x.result ? "result in" : "PENDING — never read as passed") : `left out — ${x.why}` })),
      act: j.phase === "uploaded" ? { what: "pre_submit", job: j, label: "Submit the check", write: true }
        : j.phase === "submitted" ? { what: "pre_results", id: j.id, label: "Refresh results" } : null });
  }
  // Step chains (2026-12-16): running or waiting ones are in flight; finished ones list once under the same card.
  const chains = d.chains ?? [];
  const live = chains.filter(c => c.status === "running" || c.status === "waiting");
  // Shown while any chain of today is on record, so what it did (sent, waited, stopped, moved) stays in view.
  if (chains.length) out.push({ id: "chains",
    // Each merchant's chain ends on its own (2026-12-29, ops: "are we not seeing progress until all finished?"): the title counts them.
    title: live.length ? `${chains.length - live.length} of ${chains.length} step chains finished · ${live.length} running — the next step goes as soon as the last one shows done` : `${chains.length} step chain${s1(chains.length)} finished today`,
    detail: live.length ? `${d.chainNextAt ? `Next re-read at ${time(d.chainNextAt)}. ` : ""}A step just sent is re-read after ${d.chainFastFirstSec ?? 60}s, then up to every ${Math.round((d.chainFastMaxSec ?? 300) / 60)} min; after a long run, every ${d.chainRecheckMin ?? 15} min. Today only.`
      : "Nothing more is sent. The log lists every step sent, each wait and stop, and the Waitlisted move.",
    pct: live.length ? Math.round((chains.length - live.length) / chains.length * 100) : 100,   // chains finished, of all today's
    status: words(countBy(chains, c => c.status)), chips: chipsOf(countBy(chains, c => c.human ? "Human review" : c.status)),
    items: chains.map(chainItem),
    act: live.length ? { what: "recheck_chains", label: "Re-check now" } : null,
    stop: live.length ? { what: "stop_chains", label: "Stop all chains" } : null,
    log: { href: "/mcp/fix-queue/chain/log?view=html", label: "Open the full log" } });
  const sc = d.script;
  if (sc?.running) out.push({ id: "script", title: "Script email — one page at a time…", detail: "Analytics /admin/ba/baEmailScript.", pct: 50,
    status: words(countBy(sc.rows ?? [], r => r.outcome)), chips: chipsOf(countBy(sc.rows ?? [], r => r.outcome)),
    items: (sc.rows ?? []).map(r => ({ adID: r.adId, text: `${r.outcome}${r.detail ? ` — ${r.detail}` : ""}` })), act: null });
  const rfm = d.rfm;
  if (rfm?.running) out.push({ id: "rfm", title: "Off-waitlist email — one at a time…", detail: "Analytics /admin/ba/offwaitlist.", pct: 50,
    status: words(countBy(rfm.rows ?? [], r => r.outcome)), chips: chipsOf(countBy(rfm.rows ?? [], r => r.outcome)),
    items: (rfm.rows ?? []).map(r => ({ adID: r.adId, text: `${r.outcome}${r.detail ? ` — ${r.detail}` : ""}` })), act: null });
  return out;
}

/**
 * Readable logs (2026-12-18, ops: "logs easy to read … instead of one long line"). PURE.
 * plainWhy: the guardrail's code and "refused:" are for the code, not the reader — the sentence after them stays verbatim.
 */
export const plainWhy = t => String(t ?? "").replace(/\b(?:refused: )?guardrail: [a-z_]+: /gi, "").replace(/\s+/g, " ").trim();
const EVENT_ICON = { APPROVED: ["ok", "✔"], SENT: ["acc", "➜"], COMPLETED: ["ok", "✓"], DONE: ["ok", "✓"], FAILED: ["bad", "✖"],
  "NOT SENT": ["bad", "⊘"], WAIT: ["unk", "⏳"], STOPPED: ["bad", "■"], EXPIRED: ["unk", "⌛"], MOVED: ["ok", "⇢"], "NOT MOVED": ["bad", "⊘"], CHECKED: ["acc", "🔎"] };
/** One chain-log line → { at, word, tone, icon, text }: the leading WORD: becomes the badge, the rest the sentence. */
export function logEvent(l) {
  const m = /^([A-Z][A-Z ]*[A-Z]):\s*([\s\S]*)$/.exec(String(l?.text ?? ""));
  const word = m ? m[1] : "";
  const [tone, icon] = EVENT_ICON[word] ?? ["unk", "•"];
  return { at: l?.at ?? "", word: word || "NOTE", tone, icon, text: plainWhy(m ? m[2] : l?.text) };
}
/**
 * Time to finish (2026-12-29, ops: "add the time to finish column"): approval → end. A live chain reads "running N min";
 * an ended chain with no end recorded (before this change) uses its last log line; no approval time ⇒ "" (UNKNOWN, never 0).
 */
export function chainDuration(c, now = Date.now()) {
  const from = Date.parse(c?.approvedAt ?? "");
  if (!Number.isFinite(from)) return "";
  const live = c.status === "running" || c.status === "waiting";
  const log = c.log ?? [];
  const to = live ? now : Date.parse(c.endedAt || log[log.length - 1]?.at || "");
  if (!Number.isFinite(to)) return "";
  const m = Math.max(0, Math.round((to - from) / 60000));
  const t = m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
  return live ? `running ${t}` : `finished in ${t}`;
}
/** A chain as a Who? item: the old one-line text (kept for copy / tests) + a heading, its reason and its timeline. */
export function chainItem(c) {
  return { adID: c.adID, text: chainLine(c), group: plainWhy(c.why) || "No reason recorded", head: `${c.status.toUpperCase()} · ${c.fired.length}/${c.steps.length} sent${chainDuration(c) ? ` · ${chainDuration(c)}` : ""}${c.human ? " · Human review" : ""}`,
    lines: (c.log ?? []).map(logEvent) };
}
/** Items with the same reason together, biggest group first: [[reason, items]]. */
export function groupItems(items) {
  const m = new Map();
  for (const i of items ?? []) { const k = i.group ?? ""; if (!m.has(k)) m.set(k, []); m.get(k).push(i); }
  return [...m].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
}

/** One chain on the in-flight card: where it stands, then its last log lines (2026-12-16: "need log to what you have done"). */
export function chainLine(c) {
  const lines = (c.log ?? []).slice(-4).map(l => `${time(l.at)} ${l.text}`).join(" · ");
  return `${c.status.toUpperCase()} · ${c.fired.length}/${c.steps.length} sent — ${c.why}${lines ? ` · log: ${lines}` : ""}`;
}

/** The re-check verdict word of a history row; "" verify = not re-checked (UNKNOWN, never a pass). */
export function verdictOf(v) {
  if (!v) return "not re-checked";
  const m = /^(CLEARED|STILL MISSING|FAILED NOW|PENDING ENRICHMENT|NOT MOVED|MOVED|SENT|UNKNOWN)\b/.exec(v);
  if (m) return m[1] === "UNKNOWN" ? "UNKNOWN" : m[1].toLowerCase().replace("pending enrichment", "enrichment pending");
  return /result in/.test(v) ? "result in" : /PENDING/.test(v) ? "pending" : "submitted";
}
const KIND = { walk: ["onboarding retrigger", "onboarding retriggers"], webhooks: ["webhook registration", "webhook registrations"],
  move: ["status move", "status moves"], pre_onboarding: ["pre-onboarding check", "pre-onboarding checks"], email: ["off-waitlist email", "off-waitlist emails"] };

/** Done today: the day's writes from the LEDGERS (fqDayHistory), one card per kind, with their re-check. */
export function doneCards(h) {
  if (!h?.rows) return [];
  return by(h.rows, r => r.kind).map(([kind, rows]) => {
    const counts = countBy(rows, r => verdictOf(r.verify));
    const [one, many] = KIND[kind] ?? [kind, kind];
    return { id: `done:${kind}`, count: rows.length, title: `${rows.length} ${rows.length === 1 ? one : many} sent`,
      detail: `Last at ${time(rows[0].at)}.`, status: words(counts), chips: chipsOf(counts),
      items: rows.map(r => ({ adID: r.adID, text: `${r.what} — ${r.verify || "not re-checked (UNKNOWN)"}` })) };
  });
}
/**
 * Today's four status columns (2026-12-17, ops: "Not run / Run / Failed / Completed — a failed one still remains in the
 * left, so it is not clear"). Pure: it only SORTS the existing cards and the day's history by outcome — no verdict of
 * its own. Each card keeps `src` (the old lane) so its buttons are the same as before.
 *   notrun    — the write cards not sent yet ("To send") + the lists a person decides ("To decide": the hub sends nothing)
 *   running   — sends in flight / waiting for their re-check (a history row < RUNNING_GRACE_MIN old with no re-check yet)
 *   failed    — the failed-batch card · re-checks that said no · "Couldn't tell — UNKNOWN" (never counted as failed or
 *               done, §0) · step chains that stopped
 *   completed — re-checked good (the Done count) · step chains that finished
 */
export const LANE_DEFS = [["notrun", "Not run", "var(--write)"], ["running", "Running", "var(--acc)"], ["failed", "Failed", "var(--bad)"], ["completed", "Completed", "var(--ok)"]];
export const RUNNING_GRACE_MIN = 15;
const histCards = (rows, idp, suffix, extra = {}) => by(rows, r => r.kind).map(([kind, rs]) => {
  const counts = countBy(rs, r => verdictOf(r.verify));
  const [one, many] = KIND[kind] ?? [kind, kind];
  return { id: `${idp}:${kind}`, count: rs.length, title: `${rs.length} ${rs.length === 1 ? one : many} ${suffix}`,
    detail: `Last at ${time(rs[0].at)}.`, status: words(counts), chips: chipsOf(counts), ...extra,
    items: rs.map(r => ({ adID: r.adID, text: `${r.what} — ${r.verify || "not re-checked (UNKNOWN)"}` })) };
});
/** Ended with nothing left to send — done, or stopped on the send's "already done" refusal (2026-12-30; fix-chain.ts chainEndedDone). */
const CHAIN_ALREADY_DONE_RE = /stopped_now: Re-read: the walk stops now — done:/;
export const chainEndedDone = c => c.status === "done" || (c.status === "stopped" && CHAIN_ALREADY_DONE_RE.test(String(c.why ?? "")));
/**
 * What was done for a stopped chain's merchant AFTER it stopped (2026-12-30, ops: four Cloudflare-blocked merchants stopped on
 * Product Ingestion, then were moved to Blocked on Merchant from their card, and the stopped card never said so). The day's
 * writes (Done today) for that merchant after the chain ended, newest first. handled = the newest one re-checked good.
 */
export function chainSince(c, rows) {
  const end = c.endedAt ?? c.lastCheck ?? "";
  const later = (rows ?? []).filter(r => String(r.adID).toLowerCase() === String(c.adID).toLowerCase() && end && r.at > end)
    .sort((a, b) => b.at.localeCompare(a.at));
  if (!later.length) return { handled: false, line: "" };
  const r = later[0];
  return { handled: GOOD.has(verdictOf(r.verify)), line: `Since ${time(r.at)}: ${r.what} — ${r.verify || "not re-checked (UNKNOWN)"}` };
}
export function laneModel({ b, other, fails, run, hist, expected = {}, now = Date.now() }) {
  const tag = (src, cs) => (cs ?? []).filter(Boolean).map(c => ({ ...c, src }));
  // Step chains: live ones are Running; finished ones leave Running for Completed (done) or Failed (stopped / human).
  const chains = run?.chains ?? [];
  const isLive = c => c.status === "running" || c.status === "waiting";
  const sending = sendingCards(run, expected).filter(c => c.id !== "chains" || chains.some(isLive));
  const chainCard = (cs, id, title, tone) => cs.length ? [{ id, tone, count: cs.length, title, detail: "Nothing more is sent. The log lists every step sent, each wait and stop.",
    status: words(countBy(cs, c => c.human ? "Human review" : c.status)), chips: chipsOf(countBy(cs, c => c.human ? "Human review" : c.status)),
    items: cs.map(c => { const it = chainItem(c); const s = chainSince(c, hist?.rows); return s.line ? { ...it, text: `${s.line} · ${it.text}`, head: `${it.head} · ${s.line}` } : it; }),
    log: { href: "/mcp/fix-queue/chain/log?view=html", label: "Open the full log" } }] : [];
  const fin = chains.filter(c => !isLive(c));
  const finDone = fin.filter(chainEndedDone);
  const finStop = fin.filter(c => !chainEndedDone(c));
  const handled = finStop.filter(c => chainSince(c, hist?.rows).handled);
  const stopped = finStop.filter(c => !handled.includes(c));
  // The loaded pull's results only (2026-12-28); the other pulls' are on one folded card in Failed.
  const cur = currentPull(run, hist);
  const rows = (hist?.rows ?? []).filter(r => inPull(r.dataset, cur));
  const others = otherPullsCard(run, hist);
  const waiting = r => !r.verify && now - Date.parse(r.at) < RUNNING_GRACE_MIN * 60_000;
  const good = rows.filter(r => GOOD.has(verdictOf(r.verify)));
  const bad = rows.filter(r => BAD.has(verdictOf(r.verify)));
  // Sent, result later (a triggered test, an enrichment run): Running, never UNKNOWN and never Failed.
  const later = rows.filter(r => /pending|submitted/.test(verdictOf(r.verify)));
  const unk = rows.filter(r => !GOOD.has(verdictOf(r.verify)) && !BAD.has(verdictOf(r.verify)) && !later.includes(r) && !waiting(r));
  // Sent, no re-check yet, and on no sending card (a single send whose run card is gone): its own Running card with the time
  // it turns into "couldn't tell" — never invisible (2026-12-18 UX review: "Running has no next re-check time for single sends").
  const onCard = new Set(sending.flatMap(c => (c.items ?? []).map(it => String(it.adID).toLowerCase())));
  const alone = rows.filter(r => waiting(r) && !onCard.has(String(r.adID).toLowerCase()));
  const aloneCard = alone.length ? [{ id: "waiting", tone: "unk", count: alone.length, title: `${alone.length} sent — waiting for the re-check`,
    detail: `No automatic re-check is scheduled for these. Each one moves to Failed › couldn't tell (UNKNOWN) at the time shown unless something re-checks it — re-check it by hand to be sure.`,
    status: words(countBy(alone, r => KIND[r.kind]?.[0] ?? r.kind)), chips: chipsOf(countBy(alone, r => KIND[r.kind]?.[0] ?? r.kind)),
    items: alone.map(r => ({ adID: r.adID, text: `${r.what} — sent ${time(r.at)} · no re-check yet · couldn't tell after ${time(new Date(Date.parse(r.at) + RUNNING_GRACE_MIN * 60_000).toISOString())}` })) }] : [];
  const send = tag("review", [...(b?.review ?? []), other]);
  const decide = tag("person", b?.person ?? []);
  const lanes = {
    notrun: [...send, ...decide],
    running: [...tag("run", sending), ...tag("done", aloneCard), ...tag("done", histCards(later, "later", "— sent, the result comes later", { tone: "unk" }))],
    failed: [...tag("review", [fails]), ...tag("done", histCards(bad, "failed", "— re-check said no", { tone: "bad" })),
      ...tag("done", others ? [others] : []),
      ...tag("done", unk.length ? histCards(unk, "unknown", "— couldn't tell (UNKNOWN): may have landed, never re-sent blind", { tone: "unk", unknown: true }) : []),
      ...tag("run", chainCard(stopped, "chains:stopped", `${stopped.length} step chain(s) stopped — a person reads why`, "bad"))],
    completed: [...tag("done", histCards(good, "done", "— re-checked good", { tone: "ok" })),
      ...tag("run", chainCard(finDone, "chains:done", `${finDone.length} step chain(s) finished`, "ok")),
      ...tag("run", chainCard(handled, "chains:handled", `${handled.length} stopped step chain(s) — handled since (each line says what was done)`, "ok"))],
  };
  const counts = {
    notrun: lanes.notrun.reduce((n, c) => n + (c.count ?? 0), 0), toSend: send.reduce((n, c) => n + (c.count ?? 0), 0),
    toDecide: decide.reduce((n, c) => n + (c.count ?? 0), 0), running: sending.length + alone.length + later.length,
    failed: bad.length + unk.length + (fails?.count ?? 0) + stopped.length,
    completed: good.length + finDone.length + handled.length,
  };
  return { lanes, counts, sections: { notrun: [["To send", send.length], ["To decide — the hub sends nothing", decide.length]] } };
}

/** "Done" = written AND the re-check said so (cleared · moved · sent · result in). Never a bare write. */
export const doneCount = h => (h?.rows ?? []).filter(r => GOOD.has(verdictOf(r.verify))).length;

/** History list: the day's rows grouped by (minute, what) — one line per action, newest first. */
export function historyGroups(h) {
  if (!h?.rows) return [];
  return by(h.rows, r => `${time(r.at)}\u0000${r.what}`).map(([k, rows]) => {
    const [at, what] = k.split("\u0000");
    return { id: k, at, what, n: rows.length, res: words(countBy(rows, r => verdictOf(r.verify))), rows };
  });
}

// ── Phase 3a: escalations (GET /mcp/fix-queue/escalations) ──
/**
 * The escalation candidates of the given adIDs (a person card's), minus the ones already OPEN.
 * `unreadable` = the record could not be read: nothing can be recorded (UNKNOWN never writes).
 */
export function escalationsFor(esc, ids) {
  if (!esc) return { rows: [], open: 0, unreadable: true };
  const want = ids ? new Set(ids.map(a => String(a).toLowerCase())) : null;
  const open = new Set((esc.recorded ?? []).filter(e => e.status === "OPEN").map(e => e.key));
  const mine = (esc.candidates ?? []).filter(c => !want || want.has(String(c.adID).toLowerCase()));
  return { rows: mine.filter(c => !open.has(c.key)), open: mine.filter(c => open.has(c.key)).length, unreadable: !esc.recordReadable };
}
/**
 * The sheet's rows grouped by the owner each will go to (ops, 2026-12-16: "one owner at a time, with a button to
 * pick who"). `picks` = key → owner role from the server's `owners` list; no pick = the candidate's own owner.
 * UNKNOWN owners come last. Pure — the server still checks every pick against its own roles.
 */
export function escalationGroups(rows, picks = {}, owners = []) {
  const groups = new Map();
  for (const r of rows) {
    const p = owners.find(o => o.role === picks[r.key]);
    const owner = p ? p.owner : r.owner, team = p ? p.team : r.team;
    if (!groups.has(owner)) groups.set(owner, { owner, teams: [], rows: [] });
    const g = groups.get(owner);
    if (team && !g.teams.includes(team)) g.teams.push(team);
    g.rows.push(r);
  }
  return [...groups.values()].sort((a, b) => Number(a.owner === "UNKNOWN") - Number(b.owner === "UNKNOWN") || a.owner.localeCompare(b.owner));
}
/** Candidates no walk-stop card already names (enrichment STAGE FAILED, a retrigger still missing…) — their own card. */
export function otherEscalationCard(esc, q) {
  // Not a merchant already on a card that records its own escalation (2026-12-17 test report: the Enrichment escalation
  // merchants were listed twice — that card and this one).
  const ESC_NOTES = new Set(["enrich_escalate", "unclassified_escalate", "failed_ours", "no_clarity", "jsu_escalate"]);
  const onBoard = new Set([...(q?.walk ?? []).filter(w => w.stop), ...(q?.notices ?? []).filter(n => ESC_NOTES.has(n.card))].map(w => String(w.adID).toLowerCase()));
  const rest = (esc?.candidates ?? []).filter(c => !onBoard.has(String(c.adID).toLowerCase()));
  const { rows } = escalationsFor(esc, rest.map(c => c.adID));
  if (!rows.length) return null;
  const owners = [...new Set(rows.map(r => r.owner))];
  return { id: "esc:other", tone: "bad", count: new Set(rows.map(r => r.adID)).size,
    title: `${new Set(rows.map(r => r.adID)).size} problem${rows.length === 1 ? "" : "s"} the tools cannot fix`,
    detail: `Owners: ${owners.join(" · ")}. Pick who each one goes to, then record one owner at a time. Recording sends no email.`, chips: [["bad", "Escalate"], ...owners.slice(0, 2).map(o => ["", o])],
    action: "Record escalation", items: rows.map(r => ({ adID: r.adID, text: `${r.issue}${r.step ? ` — ${r.step}` : ""}` })) };
}

// ── Phase 3b — Tools panels (pure: the server's rows in, a view out; no verdict of our own).

/**
 * Check a list = Status & JS joined to Step Matrix by adID (SPEC §4). One row per pasted input: an input
 * Status & JS could not resolve keeps its row as NOT FOUND; a resolved merchant whose step table was not
 * (yet) read has `sm` undefined — UNKNOWN, never clean. Order: failed · missing · unread · not found · clean.
 */
export function checkGrid(scRows, smRows) {
  const sm = new Map((smRows ?? []).map(r => [String(r.adID).toLowerCase(), r]));
  const rows = (scRows ?? []).map(s => {
    const m = s.adID ? sm.get(String(s.adID).toLowerCase()) : undefined;
    return { ...s, sm: m, rank: !s.adID ? 3 : !m || !m.found ? 2 : m.clientBlocked ? 2.5 : m.failed ? 0 : m.missing ? 1 : 4 };
  });
  const steps = (smRows ?? []).find(r => r.cells && Object.keys(r.cells).length)?.cells;
  return { rows: rows.sort((a, b) => a.rank - b.rank), steps: steps ? Object.keys(steps) : [] };
}

/**
 * The Step Matrix priority row (2026-12-18): the server's step priorities (step-priority.ts, sent with the lookup) and a
 * filter — "auto" / "review" / "by_hand" keeps the merchants with at least one MISSING step of that priority. Only an
 * exact "MISSING" cell counts; an unread row (no cells) is UNKNOWN and is never filtered in. "" = every row.
 */
export const SM_TIER = { auto: "Auto", review: "Review", by_hand: "By hand" };
export function smPriorityView(rows, priority, filter = "") {
  const tierOf = new Map((priority?.steps ?? []).map(p => [p.label, p.tier]));
  const tiersMissing = r => new Set(Object.entries(r.sm?.cells ?? {}).filter(([, v]) => v === "MISSING").map(([k]) => tierOf.get(k)).filter(Boolean));
  const counts = { auto: 0, review: 0, by_hand: 0 };
  for (const r of rows ?? []) for (const t of tiersMissing(r)) counts[t]++;
  return { tierOf, counts, rows: filter ? (rows ?? []).filter(r => tiersMissing(r).has(filter)) : rows ?? [] };
}

/** Webhooks for a list: the server's verdicts, missing first; only MISSING ids may go to Register. */
export function whView(d) {
  const order = { missing: 0, unknown: 1, registered: 2, na: 3 };
  const rows = [...(d?.rows ?? [])].sort((a, b) => (order[a.verdict] ?? 9) - (order[b.verdict] ?? 9));
  return { rows, missing: rows.filter(r => r.verdict === "missing").map(r => r.adID), counts: d?.counts ?? null };
}

const csvCell = v => { const s = String(v ?? ""); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
/** Coverage → one CSV: every UNCOVERED and INVESTIGATING merchant with its issues (the panel's export). */
export function coverageCsv(d) {
  const out = [["Lane", "adID", "State", "Issues / evidence"]];
  const line = r => (r.issues ?? []).map(k => (r.evidence?.[k] ? `${k}: ${r.evidence[k]}` : k)).join(" | ");
  for (const r of d?.uncovered ?? []) out.push(["UNCOVERED", r.adID, r.state, line(r)]);
  for (const r of d?.investigating ?? []) out.push(["INVESTIGATING", r.adID, r.state, line(r)]);
  return out.map(r => r.map(csvCell).join(",")).join("\n") + "\n";
}
