/**
 * tools/modules/who-fixes.ts — every error in the run, who fixes it and what help is needed (2026-12-24, ops: "if that is
 * something not triggerable or action, i still want see what error we getting and what help need. is it i can take care
 * of it, or other engineer need to involve it").
 *
 * One row per (error signature, who). The ownership verdict is the Error Catalog's own (classifyIngestError over the same
 * failed steps, grouped by errorSignature) — never a second classifier. On top of it, two answers the catalog did not give:
 *   · NOT AN ERROR — Enrichment Stage 2 NotStarted / Queued / In Progress below Live is by design (enrichS2 rule, §4), and a
 *     leftover onboarding error on a merchant the portal calls onboarding complete is ignored (§4: Enrichment / Brand Voice /
 *     Client Config still count).
 *   · RE-RUN PRODUCT INGESTION — an error on the index-trigger step (Enrichment Trigger Index / Trigger Indexer From
 *     Enrichment) is a leftover once the Onboarding tab says Fully Onboarded (ignored); otherwise it hides the real error,
 *     and a Product Ingestion run reveals it (2026-12-24, ops).
 *   · ON TODAY — how many of those merchants already have a card the operator can send from Today.
 * Who: YOU (on Today) · YOU (by hand) · ENGINEERING (named contact) · MERCHANT · UNDECIDED (no rule — decide) · NOT AN ERROR.
 * Pure: the caller passes the state / platform / Today lookups.
 */
import { errorSignature, classifyIngestError, isFullyOnboarded, type PiRow, type ErrorClass } from "./product-index";
import { enrichS2Route, ENRICH_S2_STEP } from "./fix-coverage";
import { escalationOwner, isEnrichmentSide } from "./fix-verify";
import { INDEX_TRIGGER_STEP_RE, isConfigStep, isConfigTrigger, configFailures } from "./fix-manual-rules";

export type WhoKind = "you_today" | "rerun_ingestion" | "reset_enrichment" | "retrigger_config" | "engineering" | "merchant" | "undecided" | "by_design" | "step_green" | "ignored_complete";
export interface WhoRow {
  who: WhoKind;
  /** One line a person reads: who, and the contact when there is one. */
  whoLabel: string;
  contact: string;
  /** What has to happen, in one sentence. */
  help: string;
  signature: string;
  sample: string;
  steps: string[];
  merchants: number;
  /** Of `merchants`, how many have a card on Today right now. */
  onToday: number;
  byState: Record<string, number>;
  adIDs: string[];
  verdict: ErrorClass["verdict"];
  kind: string;
}
export interface WhoInput {
  stateOf: (adID: string) => string;
  platformOf: (adID: string) => string;
  /** adIDs (lower case) with a Today card the operator can send (walk next · manual · move · readiness · retest). */
  onToday: Set<string>;
}

const ORDER: Record<WhoKind, number> = { undecided: 0, engineering: 1, rerun_ingestion: 2, reset_enrichment: 3, retrigger_config: 4, you_today: 5, merchant: 6, by_design: 7, step_green: 8, ignored_complete: 9 };
const GATING_STEP_RE = /enrich|brand\s*voice|client\s*config/i;
/** The index-trigger step (2026-12-24, ops: aad872-2 — "Fully Onboarded … All required onboarding steps completed successfully"
 *  with "No regional endpoints configured" left on Enrichment Trigger Index; "there is some other cases as well, so we need
 *  ignore if Onboarding tab showing fully onboarded otherwise we need to run product ingestion to reveal the real error"). */
// INDEX_TRIGGER_STEP_RE — fix-manual-rules.ts (the Product Ingestion re-run card reads the same rule).

/** Who, for one occurrence (merchant + step + error). */
function whoOf(r: PiRow, step: string, text: string, state: string, cls: ErrorClass): WhoKind {
  // Enrichment Stage 2 status: the coverage lane's own routing (§5 — one rule; 2026-12-24, ops "go": stale ⇒ the reset,
  // Failed ⇒ the Enrichment owner). An unknown status falls through to the catalog's verdict (UNDECIDED).
  if (step === ENRICH_S2_STEP) {
    const rt = enrichS2Route(state, text).route;
    if (rt === "by_design") return "by_design";
    if (rt === "stale") return "reset_enrichment";
    if (rt === "escalate") return "engineering";
  }
  if (INDEX_TRIGGER_STEP_RE.test(step)) return isFullyOnboarded(r) ? "ignored_complete" : "rerun_ingestion";
  // An advertiser config error (2026-12-28, ops: "that error fixed by all advertiser config. so we can fixed by retrigger" —
  // live: 7 of 7 with "No regional search clients or VectorIndex collection names configured" read Success after the retrigger).
  // The step table's config rows all Success ⇒ the text is the sticky reason, not an error · never retriggered (Discussion
  // read) ⇒ YOU, Retrigger All Advertiser Configs · retriggered and still failing / history unread ⇒ the catalog's verdict.
  if (isConfigStep(step)) {
    if (!configFailures(r).length) return "step_green";
    if (r.manualTriggers !== undefined && !r.manualTriggers.some(m => isConfigTrigger(String(m.step ?? "")))) return "retrigger_config";
  }
  if (isFullyOnboarded(r) && !GATING_STEP_RE.test(step)) return "ignored_complete";
  if (cls.verdict === "Merchant") return "merchant";
  if (cls.verdict === "Ours") return "engineering";
  return "undecided";
}

/** The rows, worst first: undecided → engineering → on Today → merchant → not an error. */
/** The help an engineer needs, per ours-signature (oursSignatures' labels). First match wins; none ⇒ undefined. */
const OURS_HELP: Array<[RegExp, string]> = [
  [/index capacity exhausted/i, "no index capacity left in the regions named — engineering adds capacity; a retrigger fails the same way until then"],
  [/index shard state unreadable/i, "our index shard's state cannot be read — engineering repairs the shard; a retrigger did not clear it (2026-12-19)"],
  [/VectorIndex storage validation failed/i, "VectorIndex rejects the storage resources — engineering checks the indexer's storage config; a retrigger fails the same way"],
  [/enrichment blob missing/i, "the enriched-products file the indexer points at is not in storage — engineering re-creates it or resets enrichment"],
  [/Analytics token service config invalid/i, "our Analytics token service configuration is invalid for this shop — engineering fixes the token config; the merchant has nothing to do"],
  [/regional endpoints missing/i, "no regional index endpoint is configured for this index version — the Enrichment owner adds it; a retrigger fails the same way"],
  [/regional search config missing/i, "no regional search client / VectorIndex collection is configured for this advertiser — Retrigger All Advertiser Configs usually sets it (2026-12-28: 7 of 7 cleared); still failing after a retrigger ⇒ engineering adds the config"],
  [/VectorIndex request failed/i, "a VectorIndex request failed on our side — engineering reads the verbatim error"],
  [/OutOfMemory/i, "our process ran out of memory — engineering; a retry may pass"],
  [/our deserializer/i, "our deserializer failed on the payload — engineering fixes the parser"],
  [/throttled \(429\)|platform 5xx/i, "the platform answered an error to us — usually passes on a later retry; escalate if it repeats"],
];
export function oursHelp(kind: string): string | undefined { return OURS_HELP.find(([re]) => re.test(kind))?.[1]; }
/** Ours errors the Enrichment owner takes whatever step they show on (2026-12-24, ops: regional endpoints → Rayhan). */
const ENRICHMENT_OWNED_RE = /regional endpoints missing/i;
const enrichmentOwned = (step: string, kind: string): boolean => isEnrichmentSide(step) || ENRICHMENT_OWNED_RE.test(kind);

export function whoFixesIt(pi: PiRow[], x: WhoInput): WhoRow[] {
  type Acc = WhoRow & { ads: Set<string>; stepSet: Set<string> };
  const by = new Map<string, Acc>();
  for (const r of pi) {
    const state = x.stateOf(r.adID);
    for (const st of r.failedSteps ?? []) {
      const text = String(st.errorMessage ?? "").replace(/\s+/g, " ").trim();
      if (!text) continue;
      const sig = errorSignature(text, r.adID);
      if (!sig) continue;
      const cls = classifyIngestError(st.stepName, text);
      const who = whoOf(r, st.stepName, text, state, cls);
      // An ours error is split by its owner (platform, or Enrichment for an enrichment step) so each row goes to ONE person
      // (2026-12-24 full run: 33 merchants of one capacity error read "UNKNOWN — mixed platforms" and had no one to escalate to).
      const ownerKey = who === "engineering" ? escalationOwner(x.platformOf(r.adID), enrichmentOwned(st.stepName, cls.kind)).owner : "";
      const k = `${who}\u0000${sig}\u0000${ownerKey}`;
      let e = by.get(k);
      if (!e) {
        e = { who, whoLabel: "", contact: "", help: "", signature: sig, sample: text, steps: [], merchants: 0, onToday: 0, byState: {},
              adIDs: [], verdict: cls.verdict, kind: cls.kind, ads: new Set(), stepSet: new Set() };
        by.set(k, e);
      }
      e.stepSet.add(st.stepName);
      if (!e.ads.has(r.adID)) { e.ads.add(r.adID); e.byState[state || "(state blank)"] = (e.byState[state || "(state blank)"] ?? 0) + 1; }
    }
  }
  const rows: WhoRow[] = [];
  for (const e of by.values()) {
    const ads = [...e.ads].sort();
    const steps = [...e.stepSet].sort();
    const onToday = ads.filter(a => x.onToday.has(a.toLowerCase())).length;
    const cls = classifyIngestError(steps[0] ?? "", e.sample);
    let who = e.who, whoLabel = "", contact = "", help = "";
    if (who === "by_design") {
      whoLabel = "NOT AN ERROR — by design"; help = "Enrichment waits for Live (Shipped / Flighting); nothing to do below it";
    } else if (who === "ignored_complete") {
      whoLabel = "NOT AN ERROR — onboarding complete"; help = "The portal calls onboarding complete, so this leftover step error is ignored (§4)";
    } else if (who === "rerun_ingestion") {
      whoLabel = "YOU — re-run Product Ingestion"; contact = "you";
      help = "The index-trigger error hides the real one and the Onboarding tab does not say Fully Onboarded — re-run Product Ingestion (Today's re-run card, or the Retrigger Step page), then read the error it shows";
    } else if (who === "reset_enrichment") {
      whoLabel = "YOU — reset the enrichment config"; contact = "you";
      help = "Stage 2 completed before the current product index — the live index was never enriched and a retrigger is discarded: reset the enrichment config, retrigger Enrichment, re-pull; still stale ⇒ the Enrichment owner";
    } else if (who === "retrigger_config") {
      whoLabel = "YOU — Retrigger All Advertiser Configs"; contact = "you";
      help = "An advertiser config step failed and was never retriggered — Retrigger All Advertiser Configs (Today's card or the Retrigger Step page, CosmosDBOnboarding) clears it; still failing after one retrigger ⇒ engineering";
    } else if (who === "step_green") {
      whoLabel = "NOT AN ERROR — the step reads Success now"; help = "The config rows on the step table all read Success — the text is a sticky Step Failure Reason from an earlier attempt (§3)";
    } else if (who === "merchant") {
      whoLabel = "MERCHANT"; contact = "the merchant";
      help = `${cls.label} — ${cls.determined ? "the merchant must fix it; Today offers the move to Blocked on Merchant" : "confirm the cause first (the portal does not name it)"}`;
    } else if (who === "engineering") {
      // The platform owner by the merchants' platform (Shopify / WooCommerce); enrichment steps → the Enrichment owner.
      const plats = new Set(ads.map(a => x.platformOf(a)));
      const owner = escalationOwner(plats.size === 1 ? [...plats][0] : "", steps.some(s => enrichmentOwned(s, cls.kind)));
      contact = owner.owner === "UNKNOWN" ? `UNKNOWN — ${plats.size > 1 ? "mixed platforms" : owner.team}` : `${owner.owner} (${owner.team})`;
      whoLabel = `ENGINEERING — ${contact}`;
      help = steps.includes(ENRICH_S2_STEP) ? `${enrichS2Route(x.stateOf(ads[0] ?? ""), e.sample).why} — the Enrichment owner reads the stage` : `${cls.label} — ${oursHelp(cls.kind) ?? cls.action}`;
    } else {
      whoLabel = "UNDECIDED — no rule names whose it is"; contact = "decide, then a rule is added";
      help = `${cls.action}`;
    }
    // Every merchant on it already has a Today card ⇒ the operator can act now, whoever owns the cause.
    if ((who === "engineering" || who === "undecided" || who === "merchant" || who === "rerun_ingestion" || who === "reset_enrichment" || who === "retrigger_config") && onToday === ads.length && ads.length) {
      whoLabel = `YOU — on Today (${whoLabel.toLowerCase()} cause)`; who = "you_today";
    }
    rows.push({ who, whoLabel, contact, help, signature: e.signature, sample: e.sample, steps, merchants: ads.length, onToday,
      byState: e.byState, adIDs: ads, verdict: e.verdict, kind: e.kind });
  }
  return rows.sort((a, b) => ORDER[a.who] - ORDER[b.who] || b.merchants - a.merchants || a.signature.localeCompare(b.signature));
}

/** Totals by who — merchants counted once per row, so a merchant with two errors counts twice (said on the surface). */
export function whoTotals(rows: WhoRow[]): Record<WhoKind, { errors: number; merchants: number }> {
  const t = {} as Record<WhoKind, { errors: number; merchants: number }>;
  for (const k of Object.keys(ORDER) as WhoKind[]) t[k] = { errors: 0, merchants: 0 };
  for (const r of rows) { t[r.who].errors++; t[r.who].merchants += r.merchants; }
  return t;
}

/** The sheet: one row per error · who. */
export function whoFixesAoa(rows: WhoRow[]): (string | number)[][] {
  const head = ["Who Fixes It", "Help Needed", "Merchants", "On Today", "By State", "Steps", "Error (normalised)", "Error (verbatim sample)", "Contact", "adIDs"];
  return [head, ...rows.map(r => [r.whoLabel, r.help, r.merchants, r.onToday,
    Object.entries(r.byState).sort((a, b) => b[1] - a[1]).map(([s, n]) => `${s} ${n}`).join(" · "),
    r.steps.join(" · "), r.signature, r.sample.slice(0, 2000), r.contact, r.adIDs.join("\n").slice(0, 30000)])];
}
