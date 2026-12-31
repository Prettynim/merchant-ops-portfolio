/**
 * tools/modules/fix-verify.ts — PR H (2026-12-10, ops): when is a fixed merchant DONE, and
 * who gets it when the tools cannot fix it.
 *
 * DONE (ops): the MerchantPortal **Readiness tab is all green** AND the **Onboarding tab says
 * onboarding completed**, cross-checked with the **Onboarding Summary Batch Check**
 * (`POST /portal-api/merchants/batch-onboarding-summaries`). `doneCheck()` reads the three answers:
 *   NOT DONE  — something known is not green / onboarding NOT completed (named, one by one)
 *   UNKNOWN   — nothing known is wrong but a source could not be read (§0: never DONE)
 *   DISPUTED  — everything green, but the batch check says otherwise (a human breaks the tie, §3)
 *   DONE      — all green, onboarding completed, batch agrees (or was not run — said so)
 * A merchant upgraded to BA after being Fully Onboarded shows `mcp_to_ba_upgrade_processor`
 * in its Discussion — ops counts that as **MCP to BA Upgraded**.
 *
 * ESCALATION (ops): a step that failed and cannot be resolved from the tool side is RECORDED and
 * escalated to the owning engineering team — Enrichment (incl. Enrichment Skipped) → Rayhan
 * Shikder, whatever the platform · Shopify → Nada Kamel · WooCommerce → Richie Piyasirisilp ·
 * any other / unknown platform → owner UNKNOWN (never guessed, §6). `escalationCandidates()`
 * lists only what the tools could not fix: a FAILED step the walk stops on, a step already
 * tried once, a step the portal has no key for, a retrigger the re-check found still
 * missing / failed, an enrichment-side failure, a NOT DONE whose remaining gaps are ours.
 * Merchant-side blocks are the MERCHANT's (Blocked on Merchant), and UNKNOWN is re-read,
 * never escalated.
 *
 * Pure except `loadEscalations` / `recordEscalations` (tools/data/escalations.json, gitignored).
 */
import * as fs from "fs";
import * as path from "path";
import { readOnboardingRollupStatus } from "./product-index";

import { DATA_DIR } from "./shared";
import { sharedOn, storeRead, storeWrite } from "./shared-store";
export const ESCALATION_OWNERS = {
  shopify:     process.env.ESCALATE_SHOPIFY     ?? "Nada Kamel",
  woocommerce: process.env.ESCALATE_WOOCOMMERCE ?? "Richie Piyasirisilp",
  enrichment:  process.env.ESCALATE_ENRICHMENT  ?? "Rayhan Shikder",
  /** No Analytics project on the MerchantPortal Overview (ops, 2026-12-15) — whatever the platform. */
  analytics:     process.env.ESCALATE_CLARITY     ?? "Nada Kamel",
  /** IsJSEnabled blank (JS Unknown) on a storefront the browser found UP (ops, 2026-12-29: "JS unknown case need to be
   *  report to Nada Kamel") — whatever the platform. */
  jsUnknown:   process.env.ESCALATE_JS_UNKNOWN  ?? "Nada Kamel",
};
export const BA_UPGRADE_USER = "mcp_to_ba_upgrade_processor";
export const BATCH_SUMMARIES_API_PATH = "/portal-api/merchants/batch-onboarding-summaries";

// ── DONE check ──────────────────────────────────────────────────────────────────

export type DoneVerdict = "DONE" | "NOT DONE" | "DISPUTED" | "UNKNOWN";
export interface DoneInput {
  /** `/portal-api/merchants/readiness` payload; null = not read. */
  readiness: Record<string, unknown> | null;
  /** CosmosMetadata.safetyOverride found (ATS override clears any non-Safe verdict, §7e). */
  safetyOverrideFound?: boolean;
  /** Webhooks (Readiness tab): "n/a" for non-Shopify. */
  webhooks: "registered" | "missing" | "unknown" | "n/a";
  /** The onboarding-summary payload (Onboarding tab); null = not read. */
  summary: unknown | null;
  /** This merchant's entry in the batch check; undefined = batch not run, null = run but unread / absent. */
  batch?: unknown | null;
  /** Users seen in the Discussion; undefined = Discussion not read. */
  discussionUsers?: string[];
}
export interface DoneCheck {
  verdict: DoneVerdict;
  /** Readiness signals known NOT green, named ("EnrichmentStage2: Failed"). */
  notGreen: string[];
  /** Sources / signals that could not be read. */
  unread: string[];
  onboarding: "completed" | "not completed" | "UNKNOWN";
  batch: "agrees" | "disagrees" | "not run" | "UNKNOWN";
  /** MCP to BA Upgraded = the upgrade processor in the Discussion AND onboarding completed. */
  baUpgrade: "MCP to BA Upgraded" | "processor seen, onboarding not completed" | "no" | "UNKNOWN";
  /** Every gap left is enrichment-side (the escalation owner question). */
  enrichmentOnly: boolean;
  why: string;
}

const s = (v: unknown) => String(v ?? "").trim();

/** Onboarding completion out of an onboarding-summary-shaped payload (or a batch entry). */
export function completionOf(payload: unknown): boolean | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const p = payload as Record<string, unknown>;
  const rollup = p.onboardingOverallStatus
    ?? (p.onboardingSummary as Record<string, unknown> | undefined)?.onboardingOverallStatus
    ?? (p.summary as Record<string, unknown> | undefined)?.onboardingOverallStatus;
  return readOnboardingRollupStatus(rollup).fully;
}

export function doneCheck(x: DoneInput): DoneCheck {
  const notGreen: string[] = [], unread: string[] = [];
  const enrich: string[] = [];
  if (!x.readiness) unread.push("Readiness tab");
  else {
    const rd = x.readiness;
    const safety = s(rd.safetyCheckStatus);
    if (!/^safe$/i.test(safety) && !x.safetyOverrideFound) notGreen.push(`Safety: ${safety || "Not Run"}`);
    const e2 = s(rd.enrichmentStage2Status);
    if (!/^completed$/i.test(e2)) { const m = `EnrichmentStage2: ${e2 || "(blank)"}`; notGreen.push(m); enrich.push(m); }
    if (rd.isBrandVoiceEnabled !== true) notGreen.push(`BrandVoice: ${rd.isBrandVoiceEnabled === false ? "not enabled" : "(blank)"}`);
    if (rd.isClientConfigEnabled !== true) notGreen.push(`ClientConfig: ${rd.isClientConfigEnabled === false ? "not enabled" : "(blank)"}`);
  }
  if (x.webhooks === "missing") notGreen.push("Webhooks: missing");
  else if (x.webhooks === "unknown") unread.push("Webhooks");

  const fully = x.summary === null ? undefined : completionOf(x.summary);
  const onboarding = fully === true ? "completed" : fully === false ? "not completed" : "UNKNOWN";
  if (onboarding === "UNKNOWN") unread.push("Onboarding tab");

  const bFully = x.batch === undefined ? undefined : x.batch === null ? null : completionOf(x.batch);
  const batch = x.batch === undefined ? "not run" : bFully === undefined || bFully === null ? "UNKNOWN"
    : fully === undefined ? "UNKNOWN" : bFully === fully ? "agrees" : "disagrees";

  const seen = x.discussionUsers === undefined ? undefined : x.discussionUsers.some(u => s(u).toLowerCase() === BA_UPGRADE_USER);
  const baUpgrade = seen === undefined ? "UNKNOWN" : !seen ? "no"
    : fully === true ? "MCP to BA Upgraded" : "processor seen, onboarding not completed";

  let verdict: DoneVerdict, why: string;
  if (notGreen.length || onboarding === "not completed") {
    verdict = "NOT DONE";
    why = [...notGreen, ...(onboarding === "not completed" ? ["Onboarding: not completed"] : [])].join(" · ")
      + (unread.length ? ` (also unread: ${unread.join(", ")})` : "");
  } else if (unread.length) {
    verdict = "UNKNOWN"; why = `Not read: ${unread.join(", ")} — never DONE on an unread source`;
  } else if (batch === "disagrees") {
    verdict = "DISPUTED"; why = "Readiness green and the Onboarding tab says completed, but the batch check does not — a human breaks the tie";
  } else {
    verdict = "DONE";
    why = `Readiness all green · onboarding completed · batch check ${batch === "agrees" ? "agrees" : batch === "UNKNOWN" ? "asked for but UNREAD (UNKNOWN — the tabs decided)" : "not run"}`;
  }
  const enrichmentOnly = verdict === "NOT DONE" && onboarding !== "not completed" && notGreen.length > 0 && notGreen.every(g => enrich.includes(g));
  return { verdict, notGreen, unread, onboarding, batch, baUpgrade, enrichmentOnly, why };
}

/** Why a step outside the order is a person's (2026-12-17, UX review): Shop Policies / Collection Enrichment / Entry
 *  Point ARE options on the portal's tool — ops kept them out of the walk (2026-12-16); only the rest truly has no key. */
export function noKeyWhy(step: string): string {
  const c = String(step ?? "").toLowerCase().replace(/[^a-z]/g, "");
  return /shoppolic|collectionenrichment|entrypoint/.test(c)
    ? "the portal's tool page lists it, but ops keep it out of the automatic walk (2026-12-16)"
    : "the portal's retrigger tool has no key for it";
}

// ── Escalation owner ────────────────────────────────────────────────────────────

export const isEnrichmentSide = (text: string): boolean => /enrich/i.test(text);

/** Owner by ops' map. Enrichment wins over platform; an unknown platform is never guessed. */
/** The owners a person may pick on the escalation sheet (ops, 2026-12-16: "choose who each one goes to"). A pick is
 *  one of these roles, never free text — the record keeps the owner's name and team. */
export type EscOwnerRole = keyof typeof ESCALATION_OWNERS;
export const ESC_OWNER_TEAM: Record<EscOwnerRole, string> = { shopify: "Shopify", woocommerce: "WooCommerce", enrichment: "Enrichment", analytics: "Analytics", jsUnknown: "JS Unknown" };
export function escalationOwnerChoices(): { role: EscOwnerRole; owner: string; team: string }[] {
  return (Object.keys(ESCALATION_OWNERS) as EscOwnerRole[]).map(role => ({ role, owner: ESCALATION_OWNERS[role], team: ESC_OWNER_TEAM[role] }));
}
/** A candidate re-assigned to a picked owner role; an unknown role is refused (undefined). */
export function withOwner(c: EscCandidate, role: string | undefined): EscCandidate | undefined {
  if (role === undefined || role === "") return c;
  const pick = escalationOwnerChoices().find(o => o.role === role);
  return pick ? { ...c, owner: pick.owner, team: pick.team } : undefined;
}

export function escalationOwner(platform: string, enrichmentSide: boolean): { owner: string; team: string } {
  if (enrichmentSide) return { owner: ESCALATION_OWNERS.enrichment, team: "Enrichment" };
  if (/^shopify$/i.test(s(platform))) return { owner: ESCALATION_OWNERS.shopify, team: "Shopify" };
  if (/^woo\s*commerce$/i.test(s(platform))) return { owner: ESCALATION_OWNERS.woocommerce, team: "WooCommerce" };
  return { owner: "UNKNOWN", team: `no owner for platform "${s(platform) || "unknown"}" — assign by hand` };
}

// ── Escalation candidates ───────────────────────────────────────────────────────

export type EscKind = "step_failed" | "tried_once" | "no_key" | "retrigger_not_cleared" | "enrichment" | "not_done" | "store_suspect" | "no_clarity" | "js_unknown";
export interface EscCandidate {
  key: string; adID: string; platform: string; kind: EscKind; step: string;
  issue: string; evidence: string; owner: string; team: string;
}
/** Walk stop codes that mean "the tools cannot fix this" (retrigger-plan.ts). */
// webhooks_store_suspect (2026-12-15): "escalate by owner" was offered on its card with no candidate behind it.
const HUMAN_STOPS: Record<string, EscKind> = { failed_needs_human: "step_failed", tried_once: "tried_once", no_key: "no_key", webhooks_store_suspect: "store_suspect" };
/** Failed-step owner verdicts that are escalated; merchant / store / review have their own Today cards. */
const FAILED_ESCALATED = new Set(["ours", "unclassified"]);
/** Walk stops whose `outside` steps are NOT escalated: merchant-side and UNKNOWN are never escalated. */
const NO_ESCALATE_STOPS = new Set(["merchant_side", "unread"]);

export interface EscSources {
  /** The queue's walk rows (buildFixQueue().walk). */
  walk: { adID: string; platform: string; stop?: { code: string; why: string; group?: string } | null;
          /** Gaps the walk order does not cover — no portal key (2026-12-11). Investigating steps already removed. */
          outside?: string[];
          /** A failed_needs_human stop's step, error and owner verdict (failedStepOwner, 2026-12-16). */
          failed?: { step: string; error: string; side: string; label: string } }[];
  /** Sent walk rows with their re-check (the persisted run). */
  fired?: { adID: string; key: string; outcome: string; verify?: { verdict: string; why: string } }[];
  /** Enrichment-side failures per adID (enrichSkipCheck: STAGE FAILED / triggers discarded). */
  enrichment?: { adID: string; platform: string; verdict: string; why: string }[];
  /** DONE checks (NOT DONE rows). */
  done?: { adID: string; platform: string; check: DoneCheck }[];
  /** No Analytics project (clarityProjectGaps MISSING, listed rows) — escalated to the Analytics owner. */
  analytics?: { adID: string; platform: string; why: string }[];
  jsUnknown?: { adID: string; platform: string; why: string }[];
  /** Retriggered once and still not fixed (unclassified error → MetadataUpdate · stale enrichment → Enrichment). */
  afterRetry?: { adID: string; platform: string; step: string; why: string }[];
}

export function escalationCandidates(src: EscSources): EscCandidate[] {
  const out = new Map<string, EscCandidate>();
  const add = (adID: string, platform: string, kind: EscKind, step: string, issue: string, evidence: string) => {
    const key = `${adID.toLowerCase()}|${kind}|${step}`;
    if (out.has(key)) return;
    out.set(key, { key, adID, platform, kind, step, issue, evidence,
      ...escalationOwner(platform, isEnrichmentSide(`${step} ${kind === "enrichment" ? "enrichment" : ""}`)) });
  };
  for (const w of src.walk) {
    const kind = w.stop ? HUMAN_STOPS[w.stop.code] : undefined;
    // A failed step goes by its error (ops, 2026-12-16): only OUR failure, or one no rule classifies, is escalated.
    // Merchant-side moves to Blocked on Merchant; a shop that may be gone is checked first; no text / JSON → a person.
    const f = kind === "step_failed" ? w.failed : undefined;
    if (f) { if (FAILED_ESCALATED.has(f.side)) add(w.adID, w.platform, kind!, w.stop!.group ?? "", `${f.step} failed — ${f.side === "ours" ? `ours: ${f.label}` : "unclassified error"}`,
      f.error ? `${f.error} · ${w.stop!.why}` : w.stop!.why); }
    else if (kind) add(w.adID, w.platform, kind, w.stop!.group ?? "", `Walk stopped: ${w.stop!.code}`, w.stop!.why);
    // A gap outside the walk order has no key on the portal's retrigger tool — it used to read
    // "done" and leave the queue silently (2026-12-11, ops: "escalate by owner").
    // …unless that step is the one already escalated as FAILED above (2026-12-23 live: 4 shard merchants listed twice,
    // "Shard Index Creation failed" and "No portal key: Shard Index Creation" — one problem, one line).
    const failedStep = (f?.step ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
    if (!NO_ESCALATE_STOPS.has(w.stop?.code ?? ""))
      for (const step of w.outside ?? [])
        if (!failedStep || step.toLowerCase().replace(/[^a-z0-9]/g, "") !== failedStep) add(w.adID, w.platform, "no_key", step, `No portal key: ${step}`,
          `${step} is not in the retrigger order — ${noKeyWhy(step)} — fix by hand`);
  }
  const plat = new Map(src.walk.map(w => [w.adID.toLowerCase(), w.platform]));
  for (const f of src.fired ?? [])
    if (f.outcome === "sent" && f.verify && (f.verify.verdict === "still_missing" || f.verify.verdict === "failed_now"))
      add(f.adID, plat.get(f.adID.toLowerCase()) ?? "", "retrigger_not_cleared", f.key,
        `Retriggered, re-check: ${f.verify.verdict.replace("_", " ")}`, f.verify.why);
  for (const e of src.enrichment ?? []) add(e.adID, e.platform, "enrichment", "Enrichment", `Enrichment: ${e.verdict}`, e.why);
  for (const d of src.done ?? [])
    if (d.check.verdict === "NOT DONE" && d.check.enrichmentOnly)
      add(d.adID, d.platform, "enrichment", "Enrichment", "NOT DONE — only enrichment left", d.check.why);
  // One retrigger already on record and the problem is still there: the platform owner, or the Enrichment team.
  for (const a of src.afterRetry ?? [])
    add(a.adID, a.platform, "retrigger_not_cleared", a.step, `Retriggered ${a.step} once, still not fixed`, a.why);
  for (const c of src.analytics ?? []) {
    const key = `${c.adID.toLowerCase()}|no_clarity|Analytics Project`;
    if (!out.has(key)) out.set(key, { key, adID: c.adID, platform: c.platform, kind: "no_clarity", step: "Analytics Project",
      issue: "No Analytics project on the MerchantPortal Overview", evidence: c.why, owner: ESCALATION_OWNERS.analytics, team: "Analytics" });
  }
  for (const c of src.jsUnknown ?? []) {
    const key = `${c.adID.toLowerCase()}|js_unknown|IsJSEnabled`;
    if (!out.has(key)) out.set(key, { key, adID: c.adID, platform: c.platform, kind: "js_unknown", step: "IsJSEnabled",
      issue: "JS Unknown — IsJSEnabled is blank, the storefront is UP", evidence: c.why, owner: ESCALATION_OWNERS.jsUnknown, team: "JS Unknown" });
  }
  return [...out.values()].sort((a, b) => a.owner.localeCompare(b.owner) || a.adID.localeCompare(b.adID));
}

// ── Escalation record (the ledger ops sends from) ───────────────────────────────

export const ESCALATIONS_FILE = path.join(DATA_DIR, "escalations.json");
export interface Escalation extends EscCandidate { recordedAt: string; status: "OPEN" | "RESOLVED" }

/** Missing ⇒ []; corrupt or wrong shape ⇒ THROWS (never read as "nothing escalated"). */
const listOnly = (t: string): unknown => { const v = JSON.parse(t); if (!Array.isArray(v)) throw new Error("escalations file is not a list"); return v; };
export function loadEscalations(file = ESCALATIONS_FILE): Escalation[] {
  if (sharedOn()) return (storeRead(file, "array", listOnly) ?? []) as Escalation[];   // every operator's, merged
  if (!fs.existsSync(file)) return [];
  const v = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!Array.isArray(v)) throw new Error("escalations file is not a list");
  return v as Escalation[];
}

/** Record approved candidates. One OPEN record per (adID, kind, step) — a repeat is skipped, named. */
export function recordEscalations(items: EscCandidate[], now = new Date(), file = ESCALATIONS_FILE): { recorded: Escalation[]; skipped: { key: string; why: string }[] } {
  const all = loadEscalations(file);
  const open = new Set(all.filter(e => e.status === "OPEN").map(e => e.key));
  const recorded: Escalation[] = [], skipped: { key: string; why: string }[] = [];
  for (const c of items) {
    if (open.has(c.key)) { skipped.push({ key: c.key, why: "already escalated — still OPEN" }); continue; }
    const e: Escalation = { ...c, recordedAt: now.toISOString(), status: "OPEN" };
    all.push(e); recorded.push(e); open.add(c.key);
  }
  if (recorded.length && sharedOn()) storeWrite(file, "array", all, listOnly);   // own shard only
  else if (recorded.length) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(all, null, 1));
    fs.renameSync(tmp, file);
  }
  return { recorded, skipped };
}

// ── The DONE run (portal reads injected — read-only; the batch check is a POST that only reads) ──

export interface DoneDeps {
  readReadiness(adID: string): Promise<Record<string, unknown> | null>;
  readSummary(adID: string): Promise<unknown | null>;
  /** The batch check over all ids; null = the call failed (every merchant's batch reads UNKNOWN). */
  readBatch?(adIDs: string[]): Promise<unknown | null>;
  readWebhooks(adIDs: string[]): Promise<Map<string, { verdict: string }>>;
  /** Discussion users; null = not read. */
  readDiscussionUsers(adID: string): Promise<string[] | null>;
  platformOf(adID: string): string;
  safetyOverrideFound(adID: string): boolean;
}
export interface DoneRow { adID: string; platform: string; check: DoneCheck; at: string }

const idOf = (o: Record<string, unknown>) => s(o.advertiserId ?? o.advertiser_id ?? o.adId ?? o.ad_id ?? o.AdID ?? o.id).toLowerCase();
/** One entry per asked adID out of the batch answer (array · {results|items|summaries|data} · keyed object). Absent ⇒ null (UNKNOWN). */
export function batchEntries(json: unknown, ids: string[]): Map<string, unknown | null> {
  const out = new Map<string, unknown | null>(ids.map(i => [i.toLowerCase(), null]));
  if (!json || typeof json !== "object") return out;
  const j = json as Record<string, unknown>;
  const list = Array.isArray(json) ? json : [j.results, j.items, j.summaries, j.data].find(Array.isArray) as unknown[] | undefined;
  if (list) for (const it of list) { if (it && typeof it === "object") { const k = idOf(it as Record<string, unknown>); if (out.has(k)) out.set(k, it); } }
  else for (const [k, v] of Object.entries(j)) if (out.has(k.toLowerCase())) out.set(k.toLowerCase(), v);
  return out;
}

export async function runDoneChecks(ids: string[], d: DoneDeps, now = () => new Date()): Promise<DoneRow[]> {
  const seen = new Set<string>();
  const uniq = ids.filter(i => { const k = i.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });   // first spelling kept
  const shopify = uniq.filter(a => /^shopify$/i.test(d.platformOf(a)));
  const wh = shopify.length ? await d.readWebhooks(shopify).catch(() => new Map<string, { verdict: string }>()) : new Map<string, { verdict: string }>();
  const batch = d.readBatch ? batchEntries(await d.readBatch(uniq).catch(() => null), uniq) : undefined;
  const rows: DoneRow[] = [];
  for (const adID of uniq) {
    const platform = d.platformOf(adID);
    const [readiness, summary, users] = await Promise.all([
      d.readReadiness(adID).catch(() => null), d.readSummary(adID).catch(() => null), d.readDiscussionUsers(adID).catch(() => null)]);
    const w = wh.get(adID)?.verdict;
    const webhooks: DoneInput["webhooks"] = !/^shopify$/i.test(platform) ? "n/a"
      : w === "registered" ? "registered" : w === "missing" ? "missing" : "unknown";
    rows.push({ adID, platform, at: now().toISOString(), check: doneCheck({
      readiness, summary, webhooks, safetyOverrideFound: d.safetyOverrideFound(adID),
      batch: batch === undefined ? undefined : batch.get(adID.toLowerCase()) ?? null,
      discussionUsers: users ?? undefined }) });
  }
  return rows;
}
