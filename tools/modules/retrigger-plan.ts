/**
 * tools/modules/retrigger-plan.ts — THE retrigger WALK order (2026-12-10, ops). Pure rule, no I/O.
 *
 * The Onboarding tab lists only what is missing NOW; fixing one step reveals the next. So the
 * queue is a per-merchant WALK: re-read → fire the FIRST step in the ops order that needs
 * firing → re-read → … It never offers a later step while an earlier one is still a gap.
 *
 *   1  All Advertiser Configs    — BY HAND, never sent (ops, 2026-12-16): it runs on the Advertiser Onboarding
 *                                  page with a Status (Processing / Waitlisted) and the right Batch picked. A gap here
 *                                  (Set Configs on CosmosDB · Search Configuration) stops the walk for a person.
 *   1.2 Brand Voice Config       — its own dropdown option (BrandVoiceConfig)
 *   1.4 Client Config            — its own dropdown option (ClientConfig)
 *       Shop Policies Config and Collection Enrichment (Latest Blob) are not in the order (ops, 2026-12-16):
 *       a gap there is listed, never sent by the walk.
 *   2  Product Ingestion
 *   3  Collection Ingestion
 *   4  VectorIndex Product Index      — MISSING or FAILED (ops exception), its own approval, cap 50/day
 *   5  VectorIndex Collection Index   — same VectorIndex rule
 *   6  Webhook Registration      — the step, or missing topics via the Readiness webhooks API
 *   7  Metadata Update
 *   8  Enrichment Pipeline       — last; by design before Live (P1)
 *
 * Every other rule stays with its owner: the caller still passes each candidate through
 * `stepRetriggerDecision` at the write (§2c); this module only decides ORDER, TIER, and when the
 * walk must STOP for a human. One shot for VectorIndex and Enrichment only (ops, 2026-12-16): any other step
 * still a gap may go again once its last trigger is RESULT_WAIT_HOURS old; a FAILED one stops for a human.
 * UNKNOWN (unread payload / history / webhooks) stops, never fires.
 *
 * Portal facts it rests on (tools/portal-tool-discovery.ts, docs/PORTAL-TOOLS.md): the
 * /app/tools/onboarding-retrigger-step dropdown offers TOOL_STEP_KEYS (13). Its names differ
 * from the Onboarding tab's (STEP_KEYS: AdvertiserClientConfig vs ClientConfig …) — both POST
 * the same endpoint and both work (ops, 2026-12-10). The walk fires the TOOL page's keys.
 */

/** The onboarding-retrigger-step tool page's dropdown, value → label, read 2026-12-10. */
export const TOOL_STEP_OPTIONS: readonly { key: string; label: string }[] = [
  { key: "WebhookRegistration", label: "Webhook Registration" },
  { key: "ProductIngestion", label: "Product Ingestion" },
  { key: "CollectionIngestion", label: "Collection Ingestion" },
  { key: "CollectionEnrichment", label: "Collection Enrichment (Latest Blob)" },
  { key: "MilvusProductIndexCreation", label: "VectorIndex Product Index Creation" },
  { key: "MilvusCollectionIndexCreation", label: "VectorIndex Collection Index Creation" },
  { key: "Enrichment", label: "Enrichment Pipeline" },
  { key: "CosmosDBOnboarding", label: "All Advertiser Configs (CosmosDBOnboarding)" },
  { key: "BrandVoiceConfig", label: "Brand Voice Config" },
  { key: "ClientConfig", label: "Client Config" },
  { key: "ShopPoliciesConfig", label: "Shop Policies Config" },
  { key: "EntryPoint", label: "Entry Point" },
  { key: "MetadataUpdate", label: "Metadata Update" },
];
export const TOOL_STEP_KEYS: readonly string[] = TOOL_STEP_OPTIONS.map(o => o.key);

/** Lower-case, alphanumerics only, cut at "(" or ":" — "ProductIngestion (detail)" ≡ "Product Ingestion". */
const canonName = (s: string): string => String(s ?? "").split(/[(:]/)[0].toLowerCase().replace(/[^a-z0-9]/g, "");
/**
 * Every step name the portal shows (rollup missingSteps, the Onboarding tab, the guard's keys) → the Retrigger
 * Step dropdown option it is sent as. Rechecked against the dropdown on 2026-12-16: the rollup's
 * "ProductIndexCreation" is Product Ingestion, not the VectorIndex build.
 */
const DROPDOWN_ALIASES: Record<string, string[]> = {
  WebhookRegistration: ["WebhookRegistration", "Webhook Registration"],
  ProductIngestion: ["ProductIngestion", "Product Ingestion", "ProductIndexCreation", "Product Index Creation"],
  CollectionIngestion: ["CollectionIngestion", "Collection Ingestion", "CollectionIndexCreation", "Collection Index Creation"],
  CollectionEnrichment: ["CollectionEnrichment", "Collection Enrichment", "Collection Enrichment (Latest Blob)"],
  MilvusProductIndexCreation: ["MilvusProductIndexCreation", "VectorIndex Product Index Creation"],
  MilvusCollectionIndexCreation: ["MilvusCollectionIndexCreation", "VectorIndex Collection Index Creation"],
  Enrichment: ["Enrichment", "Enrichment Pipeline", "EnrichmentPipeline"],
  CosmosDBOnboarding: ["CosmosDBOnboarding", "Set Configs on CosmosDB", "SetConfigsOnCosmosDB", "All Advertiser Configs",
    "Search Configuration", "SearchConfig", "AdvertiserSearchConfig"],
  BrandVoiceConfig: ["BrandVoiceConfig", "Brand Voice Config", "Brand Voice Configuration", "AdvertiserBrandVoiceConfig"],
  ClientConfig: ["ClientConfig", "Client Config", "Client Configuration", "AdvertiserClientConfig"],
  ShopPoliciesConfig: ["ShopPoliciesConfig", "Shop Policies Config", "Shop Policies Configuration", "AdvertiserShopPoliciesConfig"],
  EntryPoint: ["EntryPoint", "Entry Point", "Entry Point Creation", "EntryPointCreation"],
  MetadataUpdate: ["MetadataUpdate", "Metadata Update", "MetadataStatusUpdate", "Metadata Status Update"],
};
/** Portal step names the dropdown has NO option for — named, so a new name can never slip through unmapped. */
export const NO_DROPDOWN_OPTION: Readonly<Record<string, string>> = {
  EnableScriptInjection: "no Retrigger Step option — Merchant Fixer / readiness",
  AdvertiserEnrichmentConfig: "no Retrigger Step option — held by the guard as not retriggerable",
  EnrichmentCompletion: "Enrichment stage 2 — follows the Enrichment Pipeline; no option of its own",
  "Enrichment Completion": "Enrichment stage 2 — follows the Enrichment Pipeline; no option of its own",
  "Enrichment Trigger Index": "the index run the Enrichment Pipeline starts — no option of its own",
  triggerIndexerFromEnrichment: "the index run the Enrichment Pipeline starts — no option of its own",
  enrichmentTriggerIndex: "the index run the Enrichment Pipeline starts — no option of its own",
};
const DROPDOWN_BY_NAME = new Map(Object.entries(DROPDOWN_ALIASES).flatMap(([k, ns]) => ns.map(n => [canonName(n), k] as const)));
/** The Retrigger Step dropdown option a portal step name is sent as, or undefined when it has none. */
export function dropdownOptionFor(name: string): { key: string; label: string } | undefined {
  const k = DROPDOWN_BY_NAME.get(canonName(name));
  return k ? TOOL_STEP_OPTIONS.find(o => o.key === k) : undefined;
}
import type { StepCandidate } from "./retrigger-guard";
import { statePriority, STEP_RESULT_WAIT_MIN, STEP_MAX_SENDS, RESULT_WAIT_HOURS, isPendingState, STEP_STATE_BLOCKS } from "./retrigger-policy";
/** A step's trigger history for the walk: "recent" = inside STEP_RESULT_WAIT_MIN · "repeated" = sent STEP_MAX_SENDS times in a day. */
export type WalkHistory = "never" | "triggered" | "recent" | "repeated" | "unknown";

export type WalkTier = "safe" | "vectorindex" | "enrichment";

/** One slot of the ops order. `key` "" = the portal has no retrigger key for it. */
export interface Slot {
  slot: number; group: string; names: string[]; key: string; tier: WalkTier;
  /** Set = a person does this step by hand: the walk stops on it and never sends it. */
  manual?: string;
}

/** Lower-case, alphanumerics only — "VectorIndex Product Index Creation" ≡ "MilvusProductIndexCreation". */
const canon = (s: string): string => String(s ?? "").split("(")[0].toLowerCase().replace(/[^a-z0-9]/g, "");

/** THE order. Names = the rollup key and the Onboarding-tab label, both canonicalised. */
export const WALK_ORDER: readonly Slot[] = [
  // All Advertiser Configs (CosmosDBOnboarding) is sent from the Onboarding Retrigger Step tool like any step
  // (ops, 2026-12-16 21:30) — it shows up after VectorIndex with Webhook / Metadata, and those three are quick.
  // The Advertiser Onboarding page's run (Status + Batch) stays a person's, for a merchant with no payload at all.
  { slot: 1, group: "All Advertiser Configs", names: [
      "CosmosDBOnboarding", "Set Configs on CosmosDB", "SetConfigsOnCosmosDB", "All Advertiser Configs",
      "AdvertiserSearchConfig", "Search Configuration", "SearchConfig"], key: "CosmosDBOnboarding", tier: "safe" },
  // Brand Voice and Client Config: their own dropdown options, found on the step table as on the Step Matrix (2026-12-16).
  { slot: 1.2, group: "Brand Voice Config", names: ["BrandVoiceConfig", "Brand Voice Config", "Brand Voice Configuration", "AdvertiserBrandVoiceConfig"], key: "BrandVoiceConfig", tier: "safe" },
  { slot: 1.4, group: "Client Config", names: ["ClientConfig", "Client Config", "Client Configuration", "AdvertiserClientConfig"], key: "ClientConfig", tier: "safe" },
  // The portal's rollup names Product Ingestion "ProductIndexCreation" on some merchants ("Partially Onboarded ·
  // Missing: ProductIndexCreation, MilvusProductIndexCreation"). It is the Ingestion, not the VectorIndex build
  // (2026-12-16, ops) — it once sat on the VectorIndex slot, so the two merged and VectorIndex went first.
  { slot: 2, group: "Product Ingestion", names: ["ProductIngestion", "Product Ingestion", "ProductIndexCreation", "Product Index Creation"], key: "ProductIngestion", tier: "safe" },
  { slot: 3, group: "Collection Ingestion", names: ["CollectionIngestion", "Collection Ingestion", "CollectionIndexCreation", "Collection Index Creation"], key: "CollectionIngestion", tier: "safe" },
  { slot: 4, group: "VectorIndex Product Index", names: ["MilvusProductIndexCreation", "VectorIndex Product Index Creation"], key: "MilvusProductIndexCreation", tier: "vectorindex" },
  { slot: 5, group: "VectorIndex Collection Index", names: ["MilvusCollectionIndexCreation", "VectorIndex Collection Index Creation"], key: "MilvusCollectionIndexCreation", tier: "vectorindex" },
  { slot: 6, group: "Webhook Registration", names: ["WebhookRegistration", "Webhook Registration"], key: "WebhookRegistration", tier: "safe" },
  { slot: 7, group: "Metadata Update", names: ["MetadataUpdate", "Metadata Update", "MetadataStatusUpdate", "Metadata Status Update"], key: "MetadataUpdate", tier: "safe" },
  { slot: 8, group: "Enrichment Pipeline", names: ["Enrichment", "Enrichment Pipeline", "EnrichmentPipeline"], key: "Enrichment", tier: "enrichment" },
];
/**
 * Quick steps (ops, 2026-12-16 21:30): All Advertiser Configs, Webhook Registration and Metadata Update finish in
 * seconds and normally always take. One sent less than STEP_RESULT_WAIT_MIN ago does not hold the walk — it goes on
 * to the next open step; the missing list is read again at the end, and a quick step still listed is sent again.
 */
export const CONFIGS_LEAD_KEY = "CosmosDBOnboarding";
export const QUICK_STEPS: ReadonlySet<string> = new Set(["CosmosDBOnboarding", "WebhookRegistration", "MetadataUpdate"]);
const SLOT_BY_NAME = new Map(WALK_ORDER.flatMap(s => s.names.map(n => [canon(n), s] as const)));
/** The walk slot a step name belongs to (any of the portal's names for it); undefined = the walk never sends it. */
export const walkSlotOf = (name: string): Slot | undefined => SLOT_BY_NAME.get(canon(name));

/** VectorIndex builds per day, across the hub — each Product or Collection index build counts one (ops, 2026-12-10; 20 → 50 on 2026-12-16). */
export const MILVUS_DAILY_CAP = 50;
/** Webhook topics missing at which the store, not the webhooks, is the suspect (§2c, 2026-12-03). */
export const WEBHOOK_STORE_SUSPECT_TOPICS = 12;

export type WalkStopCode =
  | "done"                 // nothing in the order needs firing
  | "unread"               // onboarding payload not read — UNKNOWN
  | "merchant_side"        // merchant-side blocked — their fix, not a retrigger
  | "failed_needs_human"   // a non-VectorIndex step FAILED — read its error
  | "tried_once"           // already triggered and still a gap — one shot, a human decides
  | "sent_repeatedly"      // a non-once-only step sent STEP_MAX_SENDS times in a day and still a gap — a person reads it
  | "history_unknown"      // trigger history unread — UNKNOWN never writes
  | "awaiting_result"      // sent within RESULT_WAIT_HOURS — its result is not in yet (2026-12-16)
  | "no_key"               // the portal has no retrigger key for this step
  | "milvus_cap"           // the day's VectorIndex cap is used up
  | "webhook_unread"       // webhook readiness not read — UNKNOWN
  | "webhooks_store_suspect" // ≥12 topics missing — check the storefront first
  | "enrichment_by_design" // enrichment before Live
  | "ingestion_unconfirmed" // a VectorIndex build's Ingestion status was not read — UNKNOWN never builds
  | "manual_step";         // a step a person does by hand (All Advertiser Configs) — never sent

export interface WalkNext {
  action: "retrigger_step" | "register_webhooks";
  key: string;              // stepKey, or "WebhookRegistration" for the topics registration
  group: string;
  tier: WalkTier;
  kind: "missing" | "failed";
  /** "single" = its own tick per merchant (VectorIndex); "batch" = may be approved with others. */
  approval: "batch" | "single";
  why: string;
  /** All Advertiser Configs sent FIRST although it is not a gap (configsFirst, 2026-12-29) — its own card rule at the guardrail. */
  lead?: boolean;
}
export interface WalkStop { code: WalkStopCode; why: string; group?: string }

export interface WalkInput {
  /** Onboarding payload read? false ⇒ UNKNOWN. */
  read: boolean;
  /** `stepCandidates(missing, failed)` — the rollup's current gaps. */
  gaps: StepCandidate[];
  /** Merchant's MerchantPortal state (enrichment is by design before P1). */
  state: string;
  /** merchantBlockedReason() — "" = none. */
  merchantSide?: string;
  /** Webhook topics missing; undefined = webhook readiness not read. Non-Shopify (no webhooks) passes 0. */
  webhookMissingTopics?: number;
  /** Per stepKey: triggered before (ledger ∪ Discussion)? "recent" = inside RESULT_WAIT_HOURS · "unknown" = history unread. */
  history: (stepKey: string) => WalkHistory;
  /** VectorIndex builds already fired today (hub ledger). */
  milvusFiredToday: number;
  milvusCap?: number;
  /**
   * The browser opened this storefront (§7d ACCESSIBLE) — its probe date. Set ⇒ a ≥12-topic webhook
   * miss is no longer a store question: the shop is up, so registering is the fix (2026-12-11, ops).
   * Unset (not probed, REVIEW, down) ⇒ the ≥12 stop stands.
   */
  storefrontUp?: string;
  /**
   * The Onboarding tab's own status for an Ingestion step (2026-12-16, ops: a VectorIndex build only after its
   * Ingestion is Completed). Unset = not checked (older callers); the live walk always passes it.
   */
  ingestion?: (key: IngestionKey) => IngestionRead;
  /**
   * The Ingestion's own row ran to Completed AFTER its last trigger (2026-12-29, ops "A"): the status it reads, "" = no.
   * Such an Ingestion is done even when the rollup still lists it (ProductIndexCreation on WooCommerce stayed listed after
   * every run — the chain sent it twice and stopped). Unset = not checked.
   */
  ingestionRanAfterSend?: (key: IngestionKey) => string;
  /**
   * All Advertiser Configs goes FIRST (2026-12-29, ops: "Always All Advertiser configs first"): before the first MISSING gap,
   * once a day per merchant (sentWithinDay = sent in the last 24h by the hub or in the Discussion). Unset = off.
   */
  configsFirst?: { sentWithinDay: boolean };
}

/** The Ingestion step each VectorIndex build stands on: Product → Product Ingestion, Collection → Collection Ingestion. */
export type IngestionKey = "ProductIngestion" | "CollectionIngestion";
export const MILVUS_PREREQ: Readonly<Record<string, IngestionKey>> = {
  MilvusProductIndexCreation: "ProductIngestion",
  MilvusCollectionIndexCreation: "CollectionIngestion",
};
export interface IngestionRead { state: "completed" | "running" | "failed" | "not_done" | "unknown"; status: string }

const RUNNING = new Set(["queued", "inprogress", "running", "processing", "pending", "started"]);
/**
 * One Ingestion step's state, read from the Onboarding tab's step table (`allSteps`).
 * `steps` undefined = the table was not read (UNKNOWN). A step absent from a READ table, Skipped or
 * Not Started has not run: it is `not_done`, and the walk sends the Ingestion before any VectorIndex build.
 */
export function ingestionStateOf(steps: readonly { stepName: string; status: string; success?: boolean }[] | undefined,
                                 key: IngestionKey): IngestionRead {
  if (!Array.isArray(steps)) return { state: "unknown", status: "" };
  const names = new Set(WALK_ORDER.find(s => s.key === key)!.names.map(canon));
  const rows = steps.filter(s => names.has(canon(s.stepName)));
  if (!rows.length) return { state: "not_done", status: "absent" };
  // Both names on one tab (productIngestion + productIndexCreation): the WORST row speaks for the step.
  const rank = { failed: 4, running: 3, not_done: 2, completed: 1, unknown: 0 } as const;
  return rows.map(oneIngestionRow).sort((a, b) => rank[b.state] - rank[a.state])[0];
}
function oneIngestionRow(row: { status: string; success?: boolean }): IngestionRead {
  const st = String(row.status ?? "").trim();
  const n = st.toLowerCase().replace(/[^a-z]/g, "");
  if (/^(completed?|success|succeeded)$/.test(n) || (row.success === true && !n)) return { state: "completed", status: st || "Success" };
  if (row.success === false || /fail|error/.test(n)) return { state: "failed", status: st || "Failed" };
  if (RUNNING.has(n)) return { state: "running", status: st };
  return { state: "not_done", status: st || "no status" };
}

export interface WalkPlan {
  next?: WalkNext;
  stop?: WalkStop;
  /** Every gap in walk order, then the ones the order does not cover (never fired by the walk). */
  ordered: { slot: number; group: string; step: string; kind: "missing" | "failed"; key: string }[];
  outside: StepCandidate[];
  /** Gaps the portal does not run in this state (STEP_STATE_BLOCKS — Client Config while Waitlisted): never the walk's next step. */
  stateBlocked?: { group: string; step: string; why: string }[];
  /** Ingestion gaps whose own row ran Completed after the last trigger — done, the walk moved on (ingestionRanAfterSend). */
  ingestionDone?: { group: string; step: string; why: string }[];
  /** The step the walk would send after a lead All Advertiser Configs (configsFirst) — what the card names as "then". */
  afterLead?: WalkNext;
}

/** The walk's one decision for a merchant: the next step to fire, or why it stops. */
/**
 * ONE display name per step (2026-12-19 UX review, Phase D: "MetadataUpdate" · "Metadata Status Update" · "Metadata Update"
 * were the same step on one screen). The walk group's name, matched on any of the portal's spellings (WALK_ORDER.names /
 * key, case and punctuation ignored). A name the walk does not know is returned as it is — never guessed.
 */
export function stepDisplayName(name: string): string {
  const c = (x: string) => String(x ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const k = c(name);
  if (!k) return String(name ?? "");
  return WALK_ORDER.find(s => c(s.key) === k || c(s.group) === k || s.names.some(n => c(n) === k))?.group ?? String(name);
}

/**
 * All Advertiser Configs FIRST (2026-12-29, ops: "Always All Advertiser configs first"): whenever the walk would SEND a step
 * (a stop is never replaced), All Advertiser Configs goes before it — once a day per merchant, never on unread / just-sent
 * history, never ahead of a FAILED step. Not a gap: `lead`, so a chain counts it and the guardrail asks its card rule.
 */
export function nextWalkStep(x: WalkInput): WalkPlan {
  const p = nextWalkStepBase(x);
  const n = p.next;
  // Never ahead of VectorIndex: its own card and per-merchant approval, and a chain never sends it.
  if (!x.configsFirst || x.configsFirst.sentWithinDay || !n || n.lead || n.kind !== "missing" || n.key === CONFIGS_LEAD_KEY || n.tier === "vectorindex") return p;
  if (p.ordered.some(o => o.key === CONFIGS_LEAD_KEY)) return p;
  const h = x.history(CONFIGS_LEAD_KEY);
  if (h === "unknown" || h === "recent" || h === "repeated") return p;
  return { ...p, afterLead: n, next: { action: "retrigger_step", key: CONFIGS_LEAD_KEY, group: "All Advertiser Configs", tier: "safe", kind: "missing", approval: "batch", lead: true,
    why: `All Advertiser Configs first (once a day), then ${n.group}` } };
}
function nextWalkStepBase(x: WalkInput): WalkPlan {
  const ordered: WalkPlan["ordered"] = [];
  const outside: StepCandidate[] = [];
  for (const g of x.gaps) {
    const s = SLOT_BY_NAME.get(canon(g.step)) ?? SLOT_BY_NAME.get(canon(g.stepKey));
    if (s) ordered.push({ slot: s.slot, group: s.group, step: g.step, kind: g.kind, key: s.key });
    else outside.push(g);
  }
  // Stable by slot; within a slot, the WALK_ORDER position (config steps keep their order).
  const pos = (o: WalkPlan["ordered"][number]) => WALK_ORDER.findIndex(s => s.key ? s.key === o.key : s.group === o.group && s.names.some(n => canon(n) === canon(o.step)));
  ordered.sort((a, b) => a.slot - b.slot || pos(a) - pos(b));
  // Several config gaps are ONE fire of the same key — keep the first, MISSING before FAILED.
  for (let i = ordered.length - 1; i > 0; i--)
    if (ordered[i].key && ordered.findIndex(o => o.key === ordered[i].key) < i) {
      const first = ordered.findIndex(o => o.key === ordered[i].key);
      if (ordered[i].kind === "missing") ordered[first].kind = "missing";
      ordered.splice(i, 1);
    }
  // A step the portal does not run in this state is not the next step (2026-12-29, live: ~60 Waitlisted merchants each
  // offered Client Config first, every send "refused — guardrail", and the walk never reached VectorIndex). Named, never sent.
  const stateBlocked: NonNullable<WalkPlan["stateBlocked"]> = [];
  for (let i = ordered.length - 1; i >= 0; i--) {
    const sb = STEP_STATE_BLOCKS[GUARD_KEY_ALIAS[ordered[i].key] ?? ordered[i].key];
    if (sb && sb.states.some(st => st.toLowerCase() === String(x.state ?? "").trim().toLowerCase())) {
      stateBlocked.unshift({ group: ordered[i].group, step: ordered[i].step, why: sb.why });
      ordered.splice(i, 1);
    }
  }
  const ingestionDone: NonNullable<WalkPlan["ingestionDone"]> = [];
  if (x.ingestionRanAfterSend) for (let i = ordered.length - 1; i >= 0; i--) {
    const k = ordered[i].key;
    if (ordered[i].kind !== "missing" || (k !== "ProductIngestion" && k !== "CollectionIngestion")) continue;
    const st = x.ingestionRanAfterSend(k);
    if (st) {
      ingestionDone.unshift({ group: ordered[i].group, step: ordered[i].step, why: `${ordered[i].group} ran to ${st} after its trigger — done, though the portal still lists ${ordered[i].step}` });
      ordered.splice(i, 1);
    }
  }
  const plan = (r: { next?: WalkNext; stop?: WalkStop }): WalkPlan => ({ ...r, ordered, outside, ...(stateBlocked.length ? { stateBlocked } : {}), ...(ingestionDone.length ? { ingestionDone } : {}) });

  if (!x.read) return plan({ stop: { code: "unread", why: "Onboarding payload not read — UNKNOWN; re-read before firing anything" } });
  if (x.merchantSide) return plan({ stop: { code: "merchant_side", why: `Merchant-side: ${x.merchantSide} — the merchant's to fix; a retrigger cannot clear it` } });

  // The webhook slot (6) also opens on missing TOPICS with no step gap.
  const topics = x.webhookMissingTopics;
  const webhookStepGap = ordered.some(o => o.slot === 6);
  // VectorIndex only after its Ingestion clears (ops, 2026-12-16 20:37): an Ingestion whose run read Success but is still
  // listed missing holds the chain — it is sent again after 30 min, and after 2 sends a person reads it. VectorIndex never
  // goes while its Ingestion is on the missing list (a VectorIndex build on an uncleared index gave HTTP 500 that morning).
  // A quick step that just went out does not hold the walk (QUICK_STEPS): the next open step goes. Only quick
  // steps left, all just sent ⇒ the first one's awaiting_result below.
  const firstGap = ordered.find(o => !(QUICK_STEPS.has(o.key) && x.history(o.key) === "recent")) ?? ordered[0];
  // Pending (2026-12-16, ops): an uninstall + reinstall drops every webhook topic, so "N Missing" is the
  // reinstall's, not a dead store — Register Webhooks comes FIRST, ahead of the walk order, with no ≥12 store stop.
  const pendingWebhooks = isPendingState(x.state) && (topics ?? 0) > 0;
  const webhookTopicsFirst = pendingWebhooks || (!webhookStepGap && (topics ?? 0) > 0 && (!firstGap || firstGap.slot > 6));

  if (!firstGap && !(topics ?? 0)) {
    return plan(topics === undefined && ordered.length === 0
      ? { stop: { code: "webhook_unread", why: "No step gap, but webhook readiness was not read — UNKNOWN, not done" } }
      : { stop: { code: "done", why: "Nothing in the retrigger order is missing or failed" } });
  }

  // ≥12 topics is a store question — unless the browser already answered it (storefront UP).
  const upNote = x.storefrontUp ? ` · storefront confirmed UP ${x.storefrontUp.slice(0, 10)}` : "";
  if (webhookTopicsFirst) {
    if (!pendingWebhooks && topics! >= WEBHOOK_STORE_SUSPECT_TOPICS && !x.storefrontUp)
      return plan({ stop: { code: "webhooks_store_suspect", group: "Webhook Registration", why: `${topics} webhook topics missing — check the storefront is up before registering (≥${WEBHOOK_STORE_SUSPECT_TOPICS})` } });
    const h = x.history("WebhookRegistration");
    if (h === "unknown") return plan({ stop: { code: "history_unknown", group: "Webhook Registration", why: "Webhook registration history unread — UNKNOWN never writes" } });
    if (h === "recent") return plan({ stop: { code: "awaiting_result", group: "Webhook Registration", why: `${topics} topic(s) still missing — a registration went out less than ${STEP_RESULT_WAIT_MIN} min ago; its result is not in yet` } });
    return plan({ next: { action: "register_webhooks", key: "WebhookRegistration", group: "Webhook Registration", tier: "safe", kind: "missing", approval: "batch",
      why: `${topics} webhook topic(s) missing — register via the Readiness webhooks API${pendingWebhooks ? ` (${x.state.trim()}: after a reinstall)` : topics! >= WEBHOOK_STORE_SUSPECT_TOPICS ? upNote : ""}` } });
  }

  const g = firstGap;
  // Past the webhook slot with webhooks unread: the order cannot be proven — UNKNOWN stops.
  if (g.slot > 6 && !webhookStepGap && topics === undefined)
    return plan({ stop: { code: "webhook_unread", group: "Webhook Registration", why: `Next is ${g.group}, but webhook readiness was not read — the walk cannot prove the webhook slot is clear` } });
  const slot = WALK_ORDER.find(s => s.group === g.group)!;
  if (slot.manual) return plan({ stop: { code: "manual_step", group: g.group, why: `${g.step} is ${g.kind.toUpperCase()} — ${slot.manual}; the walk stops here` } });
  if (!g.key) return plan({ stop: { code: "no_key", group: g.group, why: `${g.step} is ${g.kind.toUpperCase()}, and the portal's retrigger tool has no key for it — by hand; the walk does not skip past it` } });
  // Slot 6 needs the topic count too: a ≥12 miss is a store question, not a webhook one.
  // Unread topics cannot rule that out — UNKNOWN stops, never reads as 0 (§0).
  if (g.slot === 6 && topics === undefined)
    return plan({ stop: { code: "webhook_unread", group: g.group, why: `${g.step} is ${g.kind.toUpperCase()}, but webhook readiness was not read — the ≥${WEBHOOK_STORE_SUSPECT_TOPICS}-topic store check cannot be made` } });
  if (g.slot === 6 && topics !== undefined && topics >= WEBHOOK_STORE_SUSPECT_TOPICS && !x.storefrontUp)
    return plan({ stop: { code: "webhooks_store_suspect", group: g.group, why: `${topics} webhook topics missing — check the storefront is up first` } });
  // FAILED fires only for VectorIndex (ops exception); any other failed step is read, not re-fired.
  if (g.kind === "failed" && slot.tier !== "vectorindex")
    return plan({ stop: { code: "failed_needs_human", group: g.group, why: `${g.step} FAILED — read its error and bill its owner; only VectorIndex is re-fired on failure` } });
  // Pending (2026-12-16, ops): Enrichment is sent once and not waited on — the merchant moves on to Waitlisted.
  if (slot.tier === "enrichment" && statePriority(x.state).pri !== 1 && !isPendingState(x.state))
    return plan({ stop: { code: "enrichment_by_design", group: g.group, why: `Enrichment is by design before Live — ${x.state || "state unknown"} is not P1` } });
  const h = x.history(g.key);
  if (h === "unknown") return plan({ stop: { code: "history_unknown", group: g.group, why: `${g.key}: trigger history unread — UNKNOWN never writes` } });
  // Pending (ops, 2026-12-16 21:54): Enrichment triggered once is Pending's whole job — not a person's item; the
  // Waitlisted rule moves the merchant and the Waitlisted work checks the result later.
  if (slot.tier === "enrichment" && isPendingState(x.state) && h !== "never")
    return plan({ stop: { code: "done", why: `Enrichment already triggered on ${x.state.trim()} — not waited on; the Waitlisted work checks it later` } });
  // VectorIndex / Enrichment: one shot (ops, 2026-12-16). Any other step may go again once its last result is in.
  if (slot.tier !== "safe" && (h === "triggered" || h === "recent" || h === "repeated"))
    return plan({ stop: { code: "tried_once", group: g.group, why: `${g.key} was already triggered and is still ${g.kind} — one shot for VectorIndex / Enrichment; a human decides` } });
  if (h === "recent") return plan({ stop: { code: "awaiting_result", group: g.group, why: `${g.key} went out less than ${STEP_RESULT_WAIT_MIN} min ago — its result is not in yet` } });
  // An Ingestion the portal shows running (InProgress / Queued) is not sent again, however old its trigger.
  // Its run can also read Success and leave the step on the missing list (2026-12-16: 2 seconds, nothing built):
  // the missing list decides, and the line says so.
  const own = x.ingestion && (g.key === "ProductIngestion" || g.key === "CollectionIngestion") ? x.ingestion(g.key) : undefined;
  if (own?.state === "running") return plan({ stop: { code: "awaiting_result", group: g.group, why: `${g.group} is ${own.status} on the portal — not sent again while it runs` } });
  const ranOk = own?.state === "completed" ? ` (its last run reads ${own.status || "Success"}, yet the portal still lists ${g.step} missing)` : "";
  if (h === "repeated") return plan({ stop: { code: "sent_repeatedly", group: g.group, why: `${g.key} was sent ${STEP_MAX_SENDS}+ times in the last ${RESULT_WAIT_HOURS}h and is still ${g.kind}${ranOk} — a person reads it` } });
  if (slot.tier === "vectorindex") {
    // A VectorIndex build stands on its Ingestion: Completed, or the walk does the Ingestion first (2026-12-16).
    const pre = MILVUS_PREREQ[g.key];
    if (pre && x.ingestion) {
      const ing = x.ingestion(pre);
      const preGroup = WALK_ORDER.find(s => s.key === pre)!.group;
      if (ing.state === "unknown")
        return plan({ stop: { code: "ingestion_unconfirmed", group: g.group, why: `${preGroup} status was not read — ${g.group} is built only after it is Completed` } });
      if (ing.state === "running")
        return plan({ stop: { code: "awaiting_result", group: preGroup, why: `${preGroup} is ${ing.status} — ${g.group} waits until it is Completed` } });
      if (ing.state === "failed")
        return plan({ stop: { code: "failed_needs_human", group: preGroup, why: `${preGroup} ${ing.status} — read its error; ${g.group} is not built on a failed Ingestion` } });
      if (ing.state === "not_done") {
        // The Ingestion becomes the open gap, so the order (and a chain) starts from it.
        if (!ordered.some(o => o.key === pre)) {
          ordered.push({ slot: WALK_ORDER.find(s => s.key === pre)!.slot, group: preGroup, step: pre, kind: "missing", key: pre });
          ordered.sort((a, b) => a.slot - b.slot || pos(a) - pos(b));
        }
        const hp = x.history(pre);
        if (hp === "unknown") return plan({ stop: { code: "history_unknown", group: preGroup, why: `${pre}: trigger history unread — UNKNOWN never writes` } });
        if (hp === "repeated") return plan({ stop: { code: "sent_repeatedly", group: preGroup, why: `${pre} was sent ${STEP_MAX_SENDS}+ times in the last ${RESULT_WAIT_HOURS}h and still reads ${ing.status} — a person reads it` } });
        if (hp === "recent") return plan({ stop: { code: "awaiting_result", group: preGroup, why: `${pre} went out less than ${STEP_RESULT_WAIT_MIN} min ago and reads ${ing.status} — ${g.group} waits for it` } });
        return plan({ next: { action: "retrigger_step", key: pre, group: preGroup, tier: "safe", kind: "missing", approval: "batch",
          why: `${preGroup} reads ${ing.status}, not Completed — it runs before ${g.group}` } });
      }
    }
    const cap = x.milvusCap ?? MILVUS_DAILY_CAP;
    if (x.milvusFiredToday >= cap) return plan({ stop: { code: "milvus_cap", group: g.group, why: `VectorIndex cap reached (${x.milvusFiredToday}/${cap} today) — resumes tomorrow` } });
  }
  return plan({ next: {
    action: "retrigger_step", key: g.key, group: g.group, tier: slot.tier, kind: g.kind,
    approval: slot.tier === "vectorindex" ? "single" : "batch",
    why: slot.tier === "vectorindex"
      ? `${g.step} is ${g.kind.toUpperCase()} — VectorIndex build (extra traffic / cost): approve this merchant on its own`
      : h === "triggered" ? `${g.step} is still MISSING after an earlier trigger — sent again (not VectorIndex / Enrichment)`
      : `${g.step} is MISSING and never triggered — first in the ops order`,
  } });
}

// ════════════════════════════════════════════════════════════════════════════════════
// PR C (2026-12-10) — the WRITE gate and the VERIFY reading for one approved walk step.
// Pure: the caller re-reads the merchant's onboarding summary first and passes the walk it
// recomputed from that fresh read. Nothing here sends anything.
// ════════════════════════════════════════════════════════════════════════════════════

/** The Onboarding tab's key for a tool-page key, where one exists — the guardrail's vocabulary. */
const GUARD_KEY_ALIAS: Record<string, string> = {
  BrandVoiceConfig: "AdvertiserBrandVoiceConfig",
  ClientConfig: "AdvertiserClientConfig",
  ShopPoliciesConfig: "AdvertiserShopPoliciesConfig",
};
/** The portal does not run this walk step in this state (STEP_STATE_BLOCKS — Brand Voice / Client Config while Waitlisted). */
export function walkStepStateBlocked(toolKey: string, state: string): boolean {
  const sb = STEP_STATE_BLOCKS[GUARD_KEY_ALIAS[toolKey] ?? toolKey];
  const st = String(state ?? "").trim().toLowerCase();
  return !!sb && !!st && sb.states.some(s => s.toLowerCase() === st);
}
/** The `stepKey` stepRetriggerDecision understands, or "" when the tool key has none
 *  (CosmosDBOnboarding · MilvusCollectionIndexCreation — the walk's own history rule applies). */
export function guardKeyFor(toolKey: string, stepKeys: readonly string[]): string {
  if (stepKeys.includes(toolKey)) return toolKey;
  return GUARD_KEY_ALIAS[toolKey] ?? "";
}

export type FireRefusal =
  | "not_tool_key" | "by_hand" | "stopped_now" | "plan_changed" | "milvus_not_approved" | "milvus_cap"
  | "out_of_priority" | "guardrail";

export interface FireGateInput {
  /** What the human approved. */
  approved: { adID: string; key: string; action: "retrigger_step" | "register_webhooks" };
  /** The walk recomputed from a FRESH onboarding-summary read, just before the write. */
  fresh: WalkPlan;
  /** Is the merchant's band in the scope the human ticked? */
  inPriority: boolean;
  bandLabel: string;
  /** Per-merchant VectorIndex approval (its own tick, never "select all"). */
  milvusApproved: boolean;
  /** VectorIndex builds already fired today, this batch included. */
  milvusUsed: number;
  milvusCap?: number;
  /** stepRetriggerDecision's answer for a key it knows; null when the key has no guard alias. */
  guard: { allow: boolean; code: string; reason: string } | null;
}
export type FireGate = { allow: true; why: string } | { allow: false; code: FireRefusal; why: string };

/**
 * Decided at the WRITE, not at approval time: the Onboarding tab only shows what is missing
 * NOW, so a step approved minutes ago may already be done — or a different step may lead.
 * First refusal wins.
 */
export function walkFireGate(x: FireGateInput): FireGate {
  const { approved, fresh } = x;
  const cap = x.milvusCap ?? MILVUS_DAILY_CAP;
  if (approved.action === "retrigger_step" && !TOOL_STEP_KEYS.includes(approved.key))
    return { allow: false, code: "not_tool_key", why: `"${approved.key}" is not on the retrigger tool's dropdown — never sent` };
  const hand = WALK_ORDER.find(s => s.manual && s.key === approved.key);
  if (hand) return { allow: false, code: "by_hand", why: hand.manual! };
  if (!fresh.next)
    return { allow: false, code: "stopped_now", why: `Re-read: the walk stops now — ${fresh.stop?.code ?? "?"}: ${fresh.stop?.why ?? ""}` };
  if (fresh.next.key !== approved.key || fresh.next.action !== approved.action)
    return { allow: false, code: "plan_changed", why: fresh.next.key === approved.key
      // Same step, different action (2026-12-17: it read "now MetadataUpdate, not MetadataUpdate").
      ? `Re-read: ${approved.key} is now to be sent as ${fresh.next.action || "(no action)"}, not ${approved.action || "(no action)"} — rebuild the queue and approve again`
      : `Re-read: the next step is now ${fresh.next.key || fresh.next.action}, not ${approved.key} — rebuild the queue and approve again` };
  if (!x.inPriority)
    return { allow: false, code: "out_of_priority", why: `${x.bandLabel} is not in the ticked scope` };
  if (fresh.next.tier === "vectorindex") {
    if (!x.milvusApproved) return { allow: false, code: "milvus_not_approved", why: "VectorIndex needs its own approval for this merchant" };
    if (x.milvusUsed >= cap) return { allow: false, code: "milvus_cap", why: `VectorIndex daily cap reached (${x.milvusUsed}/${cap})` };
  }
  if (x.guard && !x.guard.allow)
    return { allow: false, code: "guardrail", why: `${x.guard.code}: ${x.guard.reason}` };
  return { allow: true, why: fresh.next.why };
}

/** `pending_result` (2026-12-17): the send was accepted and its result arrives later by design (a triggered test) —
 *  neither cleared nor still missing; the next index run reads it. Never escalated. */
/** `no_action` (2026-12-29): the pipeline answered and nothing is requested of us (e.g. Enrichment skipped: woocommerce_zero_publish). */
export type VerifyVerdict = "cleared" | "still_missing" | "failed_now" | "unknown" | "pending_enrichment" | "pending_result" | "no_action";
export interface WalkVerify { verdict: VerifyVerdict; why: string; revealed?: string }

/**
 * Reading AFTER the write: did the fired step leave the gap list? The fresh walk also names
 * what the Onboarding tab reveals next — the next approval, never an automatic fire.
 */
export function verifyWalkFire(key: string, action: "retrigger_step" | "register_webhooks", after: WalkPlan | null,
                               webhookTopicsAfter?: number): WalkVerify {
  if (!after || after.stop?.code === "unread") return { verdict: "unknown", why: "Onboarding summary not read after the write — UNKNOWN, re-check" };
  const revealed = after.next ? `${after.next.key || after.next.action} (${after.next.kind})` : after.stop && after.stop.code !== "done" ? `STOP · ${after.stop.code}` : "nothing — walk done";
  if (action === "register_webhooks") {
    if (webhookTopicsAfter === undefined) return { verdict: "unknown", why: "Webhooks not re-read — UNKNOWN", revealed };
    return webhookTopicsAfter === 0
      ? { verdict: "cleared", why: "Webhooks: no topic missing now", revealed }
      : { verdict: "still_missing", why: `Webhooks: ${webhookTopicsAfter} topic(s) still missing`, revealed };
  }
  const still = after.ordered.find(o => o.key === key);
  if (!still) return { verdict: "cleared", why: `${key} is no longer missing or failed`, revealed };
  if (key === "Enrichment" && still.kind === "missing")
    return { verdict: "pending_enrichment", why: "Enrichment is slow — still missing; re-check later before judging", revealed };
  return still.kind === "failed"
    ? { verdict: "failed_now", why: `${key} FAILED after the retrigger — read its error`, revealed }
    : { verdict: "still_missing", why: `${key} still MISSING — may still be running; re-check`, revealed };
}
