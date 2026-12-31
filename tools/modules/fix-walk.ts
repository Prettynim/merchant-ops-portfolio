/**
 * tools/modules/fix-walk.ts — PR C (2026-12-10): SEND the walk steps a human approved on the
 * ✅ Fix Queue tab, then VERIFY each one by re-reading the merchant.
 *
 * Per approved item, in order:
 *   1. RE-READ the onboarding summary (the Onboarding tab shows only what is missing NOW).
 *   2. Recompute the walk from that read; `walkFireGate` must still pick the SAME step, the
 *      merchant must be in the ticked bands, VectorIndex needs its own tick and the daily cap, and
 *      a key the guardrail knows must pass `stepRetriggerDecision`.
 *   3. POST it (retrigger-onboarding-step, or webhooks register), record it in the ledger.
 *   A 429 stops the batch. Nothing is sent that was not ticked.
 * Verify (on demand, or after `VERIFY_AFTER_SEC`): re-read → `verifyWalkFire` → CLEARED /
 * STILL MISSING / FAILED NOW / UNKNOWN, plus the step the tab reveals next (a new approval,
 * never an automatic fire).
 *
 * The portal calls and the walk are INJECTED (`FireDeps`), so the order of checks is testable
 * without a browser.
 */
import { analyzeSteps, classify, type PiRow, type WebhookStatus } from "./product-index";
import { walkFireGate, verifyWalkFire, MILVUS_DAILY_CAP, type FireGate, type WalkPlan, type WalkVerify, type WalkHistory } from "./retrigger-plan";
import { PORTAL_BASE } from "./portal-host";
import { errorText } from "./shared";
import { isReadinessAction, readinessGate, verifyReadiness, READINESS_API, READINESS_LEDGER, type ReadinessAction } from "./fix-readiness";
import { CONFIGS_KEY, CONFIGS_LABEL, configsGate, payloadAnswer, type ConfigsSendMode, type StoreGate } from "./fix-store-check";
import { SKIP_LIVE_DAILY_CAP, SKIP_LIVE_LEDGER, isManualAction, skipsAfter, isNoActionSkip, verifyTestFromDiscussion, type TestDiscussion, bosSafetyRerunGate, passwordSafetyGate, verifyPasswordSafety, verifyIngestAfter404, verifySafetyRerun, verifyMetadataRetry, verifyEnrichRetry, retryOnceRoute, metadataRoute, skipLiveDue, skipLiveHeldBySkip, ingestFailedAfterTrigger, unclassifiedErrorsOf,
  refreshChainNext, verifyRefreshStep, REFRESH_LEDGER, MANUAL_KEY, MANUAL_LEDGER, rerunTestDue, verifyTestTrigger, REFRESH_DAYS,
  firstTestGate, rerunTestStateGate, type ManualAction, configFailures, isConfigTrigger, verifyConfigRetry, indexTriggerFailures, lastDiscIngest, MATRIX_STEP_CARDS, isMatrixAction, matrixCardStateRefusal, matrixRoute,
  verifyMatrixStep, jsuEnrichDecision, lastSkipLiveCountedTrigger, jsuWeeklyNext, JSU_WEEKLY_LEDGER } from "./fix-manual-rules";
import type { ToolFormSpec, ToolFormResult } from "./portal-forms";
import { TOOL_STEP_OPTIONS } from "./retrigger-plan";

const BASE = PORTAL_BASE.replace(/\/$/, "");
export const RETRIGGER_STEP_API = `${BASE}/portal-api/merchants/retrigger-onboarding-step`;
export const WEBHOOKS_API = `${BASE}/portal-api/merchants/webhooks`;
/** Seconds between the last write and the automatic re-read (non-enrichment steps update within minutes). */
export const VERIFY_AFTER_SEC = Number(process.env.FIX_QUEUE_VERIFY_AFTER_SEC) || 180;
/**
 * The FIRST re-read comes sooner (2026-12-17, ops: "no unnecessary long wait"): most quick steps clear in about a
 * minute. A row that reads final then (cleared · failed now · enrichment pending) is done; anything else (still
 * missing · UNKNOWN) is read again at VERIFY_AFTER_SEC — an early STILL MISSING is never the last word.
 */
export const VERIFY_FIRST_SEC = Math.min(Number(process.env.FIX_QUEUE_VERIFY_FIRST_SEC) || 60, VERIFY_AFTER_SEC);
/** A re-read verdict that a later re-read would not change. */
export function isFinalVerify(v: { verdict?: string } | undefined): boolean {
  return !!v && (v.verdict === "cleared" || v.verdict === "failed_now" || v.verdict === "pending_enrichment" || v.verdict === "pending_result" || v.verdict === "no_action");
}
/** Seconds until the next re-read: the first one, or a second at VERIFY_AFTER_SEC when a sent row is not final.
 *  `null` = no more re-reads. `elapsedSec` = since the send. */
/** A row the re-check reads: sent — or a Trigger Tests click the tool page saw no request for (the Discussion decides). */
export const needsReCheck = (x: { outcome: string; action?: string; why?: string }): boolean =>
  x.outcome === "sent" || (x.outcome === "unread" && (x.action === "rerun_test" || x.action === "first_test") && /^tool_page:/.test(String(x.why ?? "")));
export function nextVerifyInSec(rows: { outcome: string; action?: string; why?: string; verify?: { verdict?: string } }[], elapsedSec: number): number | null {
  const sent = rows.filter(needsReCheck);
  if (!sent.length) return null;
  if (sent.every(x => !x.verify)) return Math.max(0, VERIFY_FIRST_SEC - elapsedSec);
  if (sent.every(x => isFinalVerify(x.verify))) return null;
  const left = VERIFY_AFTER_SEC - elapsedSec;
  return left > 5 ? left : null;
}
/** Spacing between writes. */
export const FIRE_SPACING_MS = 1500;
/** Most items one approval may send. */
export const FIRE_BATCH_MAX = 50;

/** `retrigger_brand_voice` / `retrigger_safety` (2026-12-11): readiness gaps, decided by fix-readiness.ts.
 *  `bootstrap_configs` (2026-12-15): "All Advertiser Configs" — REFUSED since 2026-12-16 (ops: a person runs it on
 *  the Advertiser Onboarding page with a Status and a Batch). Kept as a type so an older day's rows still read. */
export interface FireItem { adID: string; key: string; action: "retrigger_step" | "register_webhooks" | "bootstrap_configs" | ReadinessAction | ManualAction }

/** A walk item (an onboarding step or a webhook register) — what walkFireGate / verifyWalkFire judge. */
type WalkItem = FireItem & { action: "retrigger_step" | "register_webhooks" };
/** The safety re-run endpoint (the Readiness tab's, `{advertiserId}`). */
const SAFETY_RERUN_API = READINESS_API.retrigger_safety;

export interface FireRow extends FireItem {
  /** sent · refused (gate) · failed (HTTP) · throttled · skipped (batch stopped) · unread */
  outcome: "sent" | "refused" | "failed" | "throttled" | "skipped" | "unread";
  why: string;
  at: string;
  verify?: WalkVerify & { at: string };
  /** A Blocked on Safety safety re-run: the verdict it was sent for (blank = Not Run) — its re-check judges against it. */
  before?: string;
}

export interface FireDeps {
  /** Called as each merchant's row is decided — live progress on the board (2026-12-17). */
  onRow?(row: FireRow): void;
  /** GET the onboarding summary; null = not read (non-200 / non-JSON / threw). */
  readSummary(adID: string): Promise<unknown | null>;
  /** The Discussion's Enrichment skip entries (parseEnrichmentSkips); null = not read. Absent ⇒ the Enrichment re-check reads the tab alone. */
  readEnrichSkips?(adID: string): Promise<{ reason: string; ts: string; text: string }[] | null>;
  /** The Discussion's newest test result + test trigger (verifyTestFromDiscussion); null = not read. */
  readTestDiscussion?(adID: string): Promise<TestDiscussion | null>;
  /** The same GET with the portal's status (0 = threw) — the "no payload" answer needs it. Absent ⇒ a
   *  `bootstrap_configs` item reads UNKNOWN and nothing is sent. */
  readSummaryAnswer?(adID: string): Promise<{ status: number; json: unknown }>;
  /** CosmosDBOnboarding triggered before (ledger ∪ Discussion)? "unknown" = Discussion unread. Absent ⇒ UNKNOWN. */
  configsHistory?(r: PiRow): "never" | "triggered" | "recent" | "repeated" | "unknown";
  /** FIX_QUEUE_CONFIGS_SEND (fix-store-check.ts). Absent ⇒ "off": the item is refused by_hand, nothing sent. */
  configsSend?: ConfigsSendMode;
  /** A register of ≥12 topics: open the storefront AGAIN right before the send (null = not a ≥12 register).
   *  Absent ⇒ the stored probe stands, as before. It can only refuse — never unlock. */
  storeRecheck?(r: PiRow): Promise<StoreGate | null>;
  post(url: string, body: object): Promise<{ ok: boolean; status: number; json: unknown }>;
  /** Re-check webhooks for these adIDs (verify of a register). */
  readWebhooks?(adIDs: string[]): Promise<Map<string, WebhookStatus>>;
  /** The merchant's PiRow from the index run (history, Discussion, webhooks). */
  rowFor(adID: string): PiRow | undefined;
  /** The walk's fleet-wide MISSING steps (the ATS skip-live rule asks "anything else missing?"). Absent ⇒ none excluded. */
  fleetWide?(): ReadonlySet<string>;
  /** THE walk for a PiRow — walkPlanFor with the live ledger. */
  planFor(r: PiRow): WalkPlan;
  /** Band check against the priorities the human ticked. */
  inPriority(adID: string): { ok: boolean; label: string };
  /** stepRetriggerDecision for a key it knows; null when the key has no guard alias. */
  guardFor(r: PiRow, plan: WalkPlan): { allow: boolean; code: string; reason: string } | null;
  milvusFiredToday(): number;
  /** Skip-live sends today (hub ledger). Absent ⇒ the count is UNKNOWN and no skip-live send goes. */
  skipLiveUsedToday?(): number;
  /** GET the Readiness payload; null = not read. Absent ⇒ every readiness item reads UNKNOWN. */
  readReadiness?(adID: string): Promise<unknown | null>;
  /** Ledger submissions for (merchant, action) — both tools record there. Absent ⇒ UNKNOWN, nothing sent. */
  historyFor?(adID: string, action: string): { count: number; last: string };
  /** The walk's history answer for one step (walkHistoryOf, ledger + Discussion) — the Step Matrix cards. Absent ⇒ UNKNOWN. */
  stepHistory?(r: PiRow, key: string): WalkHistory;
  record(adID: string, action: string): void;
  log(text: string, cls?: "ok" | "err" | "info" | "warn"): void;
  sleep(ms: number): Promise<void>;
  isCancelled?(): boolean;
  /** The merchant's MerchantPortal state in the loaded dataset ("" unknown). Absent ⇒ a safety re-run reads UNKNOWN. */
  stateOf?(adID: string): string;
  /** The Blocked on Safety safety re-run card's verdict for this adID (`bosRerunReason` on the loaded run); undefined =
   *  no such card. Absent ⇒ SitescrapeFailed only (the 2026-12-15 rule). */
  bosRerunVerdictOf?(adID: string): string | undefined;
  /** Open the storefront right now, whatever the webhook count. Absent ⇒ Product Ingestion after a 404 reads UNKNOWN. */
  storeOpenNow?(r: PiRow): Promise<StoreGate>;
  /** Fill and send a portal tool page's own form (portal-forms.ts). Absent ⇒ the skip-live retrigger and the test
   *  trigger read UNKNOWN and nothing is sent. */
  submitForm?(spec: ToolFormSpec): Promise<ToolFormResult>;
  /** Settings › "Send retriggers through the tool page" (2026-12-23, ops: "single/bulk retrigger that i can monitor"):
   *  every onboarding-step retrigger fills the Retrigger Step page in the hub's work tab instead of the API. */
  viaToolPage?: boolean;
}

/**
 * ONE onboarding-step retrigger, by the API or — Settings on — on the portal's Retrigger Step page in the hub's visible
 * work tab, one merchant per submit (each re-read and re-decided right before its own send, as by the API). The page's
 * answer maps onto the API's: sent ⇒ ok · its HTTP answer ⇒ that status · clicked with no request seen ⇒ status 0
 * (UNKNOWN — it MAY have landed) · not the expected form ⇒ status -1, nothing clicked.
 */
export async function sendStep(d: FireDeps, adID: string, stepKey: string): Promise<{ ok: boolean; status: number; json: unknown; via?: string }> {
  const label = TOOL_STEP_OPTIONS.find(o => o.key === stepKey)?.label;
  if (!d.viaToolPage || !d.submitForm || !label)
    return d.post(RETRIGGER_STEP_API, { advertiserId: adID, stepKey }).catch(e => ({ ok: false, status: 0, json: { error: errorText(e) } }));
  const f = await d.submitForm({ page: "retrigger_step", adID, stepLabel: label })
    .catch((e): ToolFormResult => ({ kind: "not_form", status: 0, json: null, why: `the tool page could not be driven — ${errorText(e)} — nothing sent` }));
  if (f.kind === "sent") return { ok: true, status: f.status, json: f.json, via: "tool page" };
  if (f.kind === "http") return { ok: false, status: f.status, json: f.json, via: "tool page" };
  return { ok: false, status: f.kind === "no_request" ? 0 : -1, json: { error: `tool_page: ${f.why}` }, via: "tool page" };
}

/** Merge a fresh onboarding-summary payload into the PiRow (in place). null ⇒ the row reads UNKNOWN. */
export function applySummary(r: PiRow, json: unknown | null): void {
  if (json === null || (json as { error?: unknown })?.error !== undefined) {
    r.verdict = "unknown"; r.missingRequired = undefined;
    return;
  }
  const c = classify(json), a = analyzeSteps(json);
  Object.assign(r, {
    verdict: c.verdict, statusLabel: c.statusLabel, errorDetails: c.errorDetails,
    failedSteps: a.failedSteps, skippedSteps: a.skippedSteps, missingRequired: a.missingRequired,
    enrichmentSteps: a.enrichmentSteps, allSteps: a.allSteps, onboardingFully: a.onboardingFully,
    onboardingComplete: a.onboardingComplete, onboardingStatusDetail: a.onboardingStatusDetail, verify: a.verify,
  });
}

/** Topics missing after a webhook re-check; undefined = not read. */
function topicsOf(w: WebhookStatus | undefined): number | undefined {
  if (!w) return undefined;
  if (w.verdict === "registered") return 0;
  if (w.verdict === "missing") { const n = Number((/^(\d+) missing/.exec(w.detail) ?? [])[1]); return Number.isFinite(n) ? n : undefined; }
  return undefined;
}

/** Send the approved items, one at a time, each re-decided on a fresh read. */
export async function fireWalk(items: FireItem[], milvusApproved: Set<string>, d: FireDeps): Promise<FireRow[]> {
  const out: FireRow[] = [];
  const push0 = out.push.bind(out);
  out.push = (...r: FireRow[]) => { const n = push0(...r); for (const x of r) d.onRow?.(x); return n; };
  let milvusUsed = d.milvusFiredToday();
  const skipLive = { used: d.skipLiveUsedToday?.() };
  let stopped = "";
  for (const [i, it] of items.entries()) {
    const at = new Date().toISOString();
    try {
      // Over the batch cap: reported as skipped, never silently dropped (§2 "removed, never dropped").
      if (i >= FIRE_BATCH_MAX) { out.push({ ...it, outcome: "skipped", why: `over the batch cap (${FIRE_BATCH_MAX} per approval) — not sent; approve it in the next batch`, at }); continue; }
      if (stopped || d.isCancelled?.()) { out.push({ ...it, outcome: "skipped", why: stopped || "cancelled", at }); continue; }
      if (isReadinessAction(it.action)) {
        const action = it.action;
        const band = d.inPriority(it.adID);
        if (!band.ok) { out.push({ ...it, outcome: "refused", why: `out_of_priority: ${band.label}`, at }); continue; }
        if (!d.readReadiness || !d.historyFor) { out.push({ ...it, outcome: "unread", why: "Readiness cannot be read here — UNKNOWN, nothing sent", at }); continue; }
        const rd = await d.readReadiness(it.adID).catch(() => null);
        const summary = action === "retrigger_brand_voice" ? await d.readSummary(it.adID).catch(() => null) : undefined;
        // Brand Voice: the walk's Brand Voice Config step is the same fix by another route — its send counts too (2026-12-17).
        const own = d.historyFor(it.adID, READINESS_LEDGER[action]);
        const viaStep = action === "retrigger_brand_voice" ? d.historyFor(it.adID, "onboarding:BrandVoiceConfig") : { count: 0, last: "" };
        const tried = { count: own.count + viaStep.count, last: [own.last, viaStep.last].filter(Boolean).sort().pop() ?? "" };
        const g = readinessGate(action, rd, summary, tried);
        if (!g.allow) {
          out.push({ ...it, outcome: g.code === "unread" ? "unread" : "refused", why: `${g.code}: ${g.why}`, at });
          d.log(`${it.adID} ${it.key}: not sent — ${g.code}`, "warn"); continue;
        }
        const res = await d.post(READINESS_API[action], { advertiserId: it.adID }).catch(e => ({ ok: false, status: 0, json: { error: errorText(e) } }));
        if (res.status === 429) {
          stopped = "batch stopped after a 429 (throttled)";
          out.push({ ...it, outcome: "throttled", why: `HTTP 429 — ${JSON.stringify(res.json ?? "").slice(0, 160)}`, at });
          d.log(`429 on ${it.adID} — batch stopped`, "err"); continue;
        }
        if (isNoAnswer(res.status)) out.push(noAnswerRow(it, res, at, d, [READINESS_LEDGER[action]]));
        else if (!res.ok) {
          const err = portalMessage(res.json);
          out.push({ ...it, outcome: "failed", why: `HTTP ${res.status} — ${err}`, at });
          d.log(`${it.adID} ${it.key}: HTTP ${res.status}`, "err");
        } else {
          d.record(it.adID, READINESS_LEDGER[action]);
          out.push({ ...it, outcome: "sent", why: `${g.why} · ${portalAnswer(res)}`, at });
          d.log(`${it.adID}: sent ${it.key}`, "ok");
        }
        await d.sleep(FIRE_SPACING_MS);
        continue;
      }
      if (isManualAction(it.action)) {
        const res = await fireManual(it as FireItem & { action: ManualAction }, d, at, { approved: milvusApproved.has(it.adID), used: milvusUsed }, skipLive);
        if (res.vectorindex) milvusUsed++;
        out.push(res.row);
        if (res.throttled) stopped = "batch stopped after a 429 (throttled)";
        if (res.posted) await d.sleep(FIRE_SPACING_MS);
        continue;
      }
      const r = d.rowFor(it.adID);
      if (!r) { out.push({ ...it, outcome: "refused", why: "Not in the loaded index run — rebuild the queue", at }); continue; }
      // All Advertiser Configs (ops 2026-12-16: a person's step; 2026-12-17: send it before ingestion when the payload is
      // ANSWERED absent). OFF unless FIX_QUEUE_CONFIGS_SEND says pilot / on — then decided on a FRESH read (configsGate).
      if (it.action === "bootstrap_configs") {
        if ((d.configsSend ?? "off") === "off") {
          out.push({ ...it, outcome: "refused", why: `by_hand: ${CONFIGS_LABEL} runs by hand on the Advertiser Onboarding page (Status + Batch) — FIX_QUEUE_CONFIGS_SEND is off`, at });
          d.log(`${it.adID} ${it.key}: not sent — by hand`, "warn"); continue;
        }
        if (it.key !== CONFIGS_KEY) { out.push({ ...it, outcome: "refused", why: `not_tool_key: "${it.key}" — only ${CONFIGS_KEY} runs before the payload exists`, at }); continue; }
        if (!d.readSummaryAnswer || !d.configsHistory) { out.push({ ...it, outcome: "unread", why: "The onboarding payload cannot be re-read here — UNKNOWN, nothing sent", at }); continue; }
        const ans = await d.readSummaryAnswer(it.adID).catch(() => ({ status: 0, json: null as unknown }));
        const answer = payloadAnswer(ans.status, ans.json);
        if (answer.kind === "readable") applySummary(r, ans.json);
        const g = configsGate(answer, d.inPriority(it.adID), d.configsHistory(r));
        if (!g.allow) {
          out.push({ ...it, outcome: g.code === "unread" ? "unread" : "refused", why: `${g.code}: ${g.why}`, at });
          d.log(`${it.adID} ${it.key}: not sent — ${g.code}`, "warn"); continue;
        }
        // The same retrigger guardrail a walk step meets (cooldown / ledger), asked as if the walk had picked it.
        const guard = d.guardFor(r, { next: { key: CONFIGS_KEY, action: "retrigger_step" } } as unknown as WalkPlan);
        if (guard && !guard.allow) {
          out.push({ ...it, outcome: "refused", why: `guardrail: ${guard.reason}`, at });
          d.log(`${it.adID} ${it.key}: refused — guardrail`, "warn"); continue;
        }
        const res = await sendStep(d, it.adID, CONFIGS_KEY);
        if (res.status === 429) {
          stopped = "batch stopped after a 429 (throttled)";
          out.push({ ...it, outcome: "throttled", why: `HTTP 429 — ${JSON.stringify(res.json ?? "").slice(0, 160)}`, at });
          d.log(`429 on ${it.adID} — batch stopped`, "err"); continue;
        }
        if (isNoAnswer(res.status)) out.push(noAnswerRow(it, res, at, d, [`onboarding:${CONFIGS_KEY}`]));
        else if (!res.ok) {
          const err = portalMessage(res.json);
          out.push({ ...it, outcome: "failed", why: `HTTP ${res.status} — ${err}`, at });
          d.log(`${it.adID} ${it.key}: HTTP ${res.status}`, "err");
        } else {
          d.record(it.adID, `onboarding:${CONFIGS_KEY}`);
          out.push({ ...it, outcome: "sent", why: `${g.why} · ${portalAnswer(res)}`, at });
          d.log(`${it.adID}: sent ${CONFIGS_LABEL}`, "ok");
        }
        await d.sleep(FIRE_SPACING_MS);
        continue;
      }
      applySummary(r, await d.readSummary(it.adID));
      const fresh = d.planFor(r);
      if (fresh.stop?.code === "unread") { out.push({ ...it, outcome: "unread", why: "Onboarding summary could not be re-read — UNKNOWN, nothing sent", at }); continue; }
      const band = d.inPriority(it.adID);
      const gate: FireGate = walkFireGate({
        approved: it as WalkItem, fresh, inPriority: band.ok, bandLabel: band.label,
        milvusApproved: milvusApproved.has(it.adID), milvusUsed, guard: d.guardFor(r, fresh),
      });
      if (!gate.allow) { out.push({ ...it, outcome: "refused", why: `${gate.code}: ${gate.why}`, at }); d.log(`${it.adID} ${it.key}: refused — ${gate.code}`, "warn"); continue; }
      // ≥12 topics missing: the store, not the webhooks, may be the problem — open it again right now (2026-12-15).
      let storeWhy = "";
      if (it.action === "register_webhooks" && d.storeRecheck) {
        const sg = await d.storeRecheck(r).catch((): StoreGate => ({ allow: false, code: "store_unread", why: "The storefront could not be opened right before the send — UNKNOWN, nothing sent" }));
        if (sg && !sg.allow) {
          out.push({ ...it, outcome: sg.code === "store_unread" ? "unread" : "refused", why: `${sg.code}: ${sg.why}`, at });
          d.log(`${it.adID} ${it.key}: not sent — ${sg.code}`, "warn"); continue;
        }
        if (sg) storeWhy = ` · ${sg.why}`;
      }

      const res = it.action === "register_webhooks"
        ? await d.post(WEBHOOKS_API, { advertiserIds: [it.adID], operation: "register", webhookType: "All" }).catch(e => ({ ok: false, status: 0, json: { error: errorText(e) } }))
        : await sendStep(d, it.adID, it.key);
      if (res.status === 429) {
        stopped = "batch stopped after a 429 (throttled)";
        out.push({ ...it, outcome: "throttled", why: `HTTP 429 — ${JSON.stringify(res.json ?? "").slice(0, 160)}`, at });
        d.log(`429 on ${it.adID} — batch stopped`, "err");
        continue;
      }
      if (isNoAnswer(res.status)) out.push(noAnswerRow(it, res, at, d, [it.action === "register_webhooks" ? "webhooks" : `onboarding:${it.key}`]));
      else if (!res.ok) {
        const err = portalMessage(res.json);
        out.push({ ...it, outcome: "failed", why: `HTTP ${res.status} — ${err}`, at });
        d.log(`${it.adID} ${it.key}: HTTP ${res.status}`, "err");
      } else {
        d.record(it.adID, it.action === "register_webhooks" ? "webhooks" : `onboarding:${it.key}`);
        if (fresh.next?.tier === "vectorindex") milvusUsed++;
        out.push({ ...it, outcome: "sent", why: `${gate.why}${storeWhy} · ${portalAnswer(res)}`, at });
        d.log(`${it.adID}: sent ${it.key}`, "ok");
      }
      await d.sleep(FIRE_SPACING_MS);
    } catch (e) {
      // One item throwing never aborts the batch (2026-12-16, ops): it is logged with its exact error and the run
      // goes on to the next merchant, each of which is re-read and re-decided on its own. This merchant is UNKNOWN
      // (the POST may have landed) and is never re-sent blind. A 429 still stops the batch (above).
      out.push({ ...it, outcome: "unread", why: `error: ${errorText(e)} — whether it reached the portal is UNKNOWN; re-check this merchant before sending again`, at });
      d.log(`${it.adID} ${it.key}: error — ${errorText(e)} — logged, going on to the next merchant`, "err");
    }
  }
  return out;
}

/**
 * The 2026-12-15 manual writes, each re-decided on a fresh read (fix-manual-rules.ts):
 *  · rerun_safety_bos — still Blocked on Safety + the verdict the card was built for (SitescrapeFailed · Inconclusive ·
 *    Not Run · Closed* found UP · SkipNoProducts with products) + no safety check in 30 days (ours or the portal's)
 *  · ingest_after_404 — in priority, storefront UP right now, the retrigger guardrail allows ProductIngestion
 */
async function fireManual(it: FireItem & { action: ManualAction }, d: FireDeps, at: string,
                          vectorindex: { approved: boolean; used: number } = { approved: false, used: 0 },
                          skipLive: { used: number | undefined } = { used: undefined }):
    Promise<{ row: FireRow; posted: boolean; throttled: boolean; vectorindex?: boolean }> {
  const no = (outcome: FireRow["outcome"], why: string) => { d.log(`${it.adID} ${it.key}: not sent — ${why.split(":")[0]}`, "warn"); return { row: { ...it, outcome, why, at }, posted: false, throttled: false }; };
  if (it.action !== "refresh_chain" && it.action !== "jsu_weekly" && it.key !== MANUAL_KEY[it.action]) return no("refused", `not_tool_key: "${it.key}" — this card sends ${MANUAL_KEY[it.action]} only`);
  let url: string, body: object, why: string;
  let ledgerActs = [MANUAL_LEDGER[it.action]], isMilvus = false, before: string | undefined;
  if (it.action === "rerun_safety_bos") {
    if (!d.readReadiness || !d.historyFor || !d.stateOf) return no("unread", "Readiness cannot be read here — UNKNOWN, nothing sent");
    const rd = await d.readReadiness(it.adID).catch(() => null);
    const expected = d.bosRerunVerdictOf ? d.bosRerunVerdictOf(it.adID) : "SitescrapeFailed";
    if (expected === undefined) return no("refused", "not_on_card: no safety re-run card for this merchant in the loaded run — rebuild the queue");
    const g = bosSafetyRerunGate(rd, d.stateOf(it.adID), d.historyFor(it.adID, MANUAL_LEDGER.rerun_safety_bos).last, Date.now(), expected);
    if (!g.allow) return no(g.code === "unread" ? "unread" : "refused", `${g.code}: ${g.why}`);
    url = SAFETY_RERUN_API; body = { advertiserId: it.adID }; why = g.why; before = expected;
  } else if (it.action === "password_safety") {
    // A password-protected storefront (2026-12-28): the safety check every PASSWORD_SAFETY_DAYS, decided on a fresh Readiness read.
    if (!d.readReadiness || !d.historyFor) return no("unread", "Readiness cannot be read here — UNKNOWN, nothing sent");
    const band = d.inPriority(it.adID);
    if (!band.ok) return no("refused", `out_of_priority: ${band.label}`);
    const rd = await d.readReadiness(it.adID).catch(() => null);
    const g = passwordSafetyGate(rd, d.historyFor(it.adID, MANUAL_LEDGER.password_safety).last, Date.now());
    if (!g.allow) return no(g.code === "unread" ? "unread" : "refused", `${g.code}: ${g.why}`);
    url = SAFETY_RERUN_API; body = { advertiserId: it.adID }; why = g.why;
  } else {
    // A Step Matrix card has its own state rule (Processing · Merchant Testing · Waitlisted, 2026-12-24); every other card
    // keeps the walk's (todayStateRefusal + the ticked bands).
    const mc = MATRIX_STEP_CARDS.find(c => c.action === it.action);
    if (mc) {
      if (!d.stateOf) return no("unread", "state cannot be read here — UNKNOWN, nothing sent");
      const st = d.stateOf(it.adID);
      const refusal = matrixCardStateRefusal(it.action, st);   // the card's own rule (Client Config: every Today walk state)
      if (refusal) return no("refused", refusal);
    } else {
      const band = d.inPriority(it.adID);
      if (!band.ok) return no("refused", `out_of_priority: ${band.label}`);
    }
    const r = d.rowFor(it.adID);
    if (!r) return no("refused", "Not in the loaded index run — rebuild the queue");
    const key = MANUAL_KEY[it.action];
    if (it.action === "refresh_chain") {
      // The 30-day refresh: re-read the tab and the ledger; only the step that is due NOW may go, and only the one approved.
      const js = await d.readSummary(it.adID).catch(() => null);
      if (!js) return no("unread", "Onboarding summary could not be re-read — UNKNOWN, nothing sent");
      applySummary(r, js);
      if (!d.historyFor) return no("unread", "Trigger history cannot be read here — UNKNOWN, nothing sent");
      const h = d.historyFor;
      const st = refreshChainNext(r, h(it.adID, REFRESH_LEDGER).last, k => h(it.adID, `onboarding:${k}`).last);
      if (st.kind !== "due") return no(st.kind === "unknown" ? "unread" : "refused", `chain_${st.kind}: ${st.why}`);
      if (st.step.linkOnly) return no("refused", `link_only: ${st.step.label} is done on the portal tool page — nothing is sent from here`);
      if (st.step.key !== it.key) return no("refused", `chain_moved: the due step is now ${st.step.label}, not ${it.key} — approve the new card`);
      if (/^VectorIndex/.test(st.step.key)) {
        if (!vectorindex.approved) return no("refused", "milvus_not_approved: a VectorIndex build needs its own tick");
        if (vectorindex.used >= MILVUS_DAILY_CAP) return no("refused", `milvus_cap: ${MILVUS_DAILY_CAP} VectorIndex builds already sent today`);
        isMilvus = true;
      }
      why = st.why;
      ledgerActs = [`onboarding:${st.step.key}`, ...(st.index === 0 ? [REFRESH_LEDGER] : [])];
    } else if (it.action === "ingest_after_404") {
      // Once per REFRESH_DAYS (ops, 2026-12-16): a Product Ingestion from the hub or by hand in the Discussion inside
      // that window means a person reads the latest onboarding status — not a second send.
      if (!d.historyFor) return no("unread", "Trigger history cannot be read here — UNKNOWN, nothing sent");
      if (r.manualTriggers === undefined) return no("unread", "history_unknown: the Discussion was not read — a Product Ingestion there would not show; nothing sent");
      const discIngest = r.manualTriggers.filter(m => /^productingestion/.test(String(m.step ?? "").toLowerCase().replace(/[^a-z0-9]/g, ""))).map(m => String(m.at ?? ""));
      const lastIngest = [d.historyFor(it.adID, MANUAL_LEDGER.ingest_after_404).last, ...discIngest].filter(x => Number.isFinite(Date.parse(x))).sort().pop() ?? "";
      // Sent before and Product Ingestion FAILED since: a person reads the error — no retry (ops, 2026-12-16).
      if (ingestFailedAfterTrigger(r, d.historyFor(it.adID, MANUAL_LEDGER.ingest_after_404).count))
        return no("refused", "failed_after_trigger: Product Ingestion was sent before and FAILED since — Needs your review, no retry");
      if (lastIngest && Date.now() - Date.parse(lastIngest) < REFRESH_DAYS * 86_400_000)
        return no("refused", `tried_once: Product Ingestion was sent ${lastIngest.slice(0, 10)} — a person reads the latest onboarding status, not a second send within ${REFRESH_DAYS} days`);
      if (!d.storeOpenNow) return no("unread", "The storefront cannot be opened here — UNKNOWN, nothing sent");
      const sg = await d.storeOpenNow(r).catch((): StoreGate => ({ allow: false, code: "store_unread", why: "The storefront could not be opened right before the send — UNKNOWN, nothing sent" }));
      if (!sg.allow) return no(sg.code === "store_unread" ? "unread" : "refused", `${sg.code}: ${sg.why}`);
      why = sg.why;
    } else if (it.action === "ingest_reveal") {
      // An index-trigger error hides the real one (2026-12-24, ops): re-read the tab — still that error and not Fully Onboarded —
      // then the Product Ingestion history (hub + Discussion): none in REFRESH_DAYS, not FAILED after a send.
      const js = await d.readSummary(it.adID).catch(() => null);
      if (!js) return no("unread", "Onboarding summary could not be re-read — UNKNOWN, nothing sent");
      applySummary(r, js);
      if (r.onboardingFully === true) return no("refused", "resolved: the Onboarding tab says Fully Onboarded now — the index-trigger error is a leftover; nothing sent");
      const left = indexTriggerFailures(r);
      if (!left.length) return no("refused", "resolved: no index-trigger error on the Onboarding tab any more — nothing sent");
      if (!d.historyFor) return no("unread", "Trigger history cannot be read here — UNKNOWN, nothing sent");
      const disc = lastDiscIngest(r);
      if (disc === undefined) return no("unread", "history_unknown: the Discussion was not read — a Product Ingestion there would not show; nothing sent");
      const hub = d.historyFor(it.adID, MANUAL_LEDGER.ingest_reveal);
      if (ingestFailedAfterTrigger(r, hub.count))
        return no("refused", "failed_after_trigger: Product Ingestion was sent before and FAILED since — Needs your review, no retry");
      const last = [hub.last, disc].filter(x => Number.isFinite(Date.parse(x ?? ""))).sort().pop() ?? "";
      if (last && Date.now() - Date.parse(last) < REFRESH_DAYS * 86_400_000)
        return no("refused", `tried_once: Product Ingestion was sent ${last.slice(0, 10)} — read its result, not a second send within ${REFRESH_DAYS} days`);
      why = `${left[0].step}: ${left[0].error.slice(0, 160) || "(no message)"} — Product Ingestion to reveal the real error`;
    } else if (it.action === "enrich_skip_live") {
      // Enrichment not Live on Shipped / Flighting: re-read, still the skip-live route, no Enrichment retrigger in REFRESH_DAYS.
      const js = await d.readSummary(it.adID).catch(() => null);
      if (!js) return no("unread", "Onboarding summary could not be re-read — UNKNOWN, nothing sent");
      applySummary(r, js);
      if (!d.historyFor || !d.stateOf) return no("unread", "Trigger history cannot be read here — UNKNOWN, nothing sent");
      // Shipped / Flighting and not Live (Stage 2 NotStarted / Queued, or a not_live skip): the skip-live send. Other states are by design.
      const e = skipLiveDue(r, d.stateOf(it.adID), d.fleetWide?.());
      if (!e) return no("refused", "resolved: Enrichment is no longer Not Live (Shipped / Flighting, or an ATS-cleared Processing merchant) — nothing to send");
      const held = skipLiveHeldBySkip(r);   // the card's own rule, asked again on the fresh read
      if (held) return no("refused", `enrichment_skipped: ${held}`);
      const disc = r.manualTriggers === undefined ? null
        : (r.manualTriggers.find(m => /^enrichment/i.test(String(m.step ?? "").replace(/[^a-z]/gi, "")))?.at ?? "");
      if (disc === null) return no("unread", "history_unknown: the Discussion was not read — an Enrichment retrigger there would not show; nothing sent");
      // The card's rule: a trigger the pipeline skipped as not_live never ran and is not counted (2026-12-29).
      const last = lastSkipLiveCountedTrigger(r, [d.historyFor(it.adID, MANUAL_LEDGER.enrich_skip_live).last ?? ""]);
      if (last && Date.now() - Date.parse(last) < REFRESH_DAYS * 86_400_000)
        return no("refused", `tried_once: Enrichment was retriggered ${last.slice(0, 10)} — still not Live goes to the Enrichment team, not a second retrigger`);
      // The portal allows SKIP_LIVE_DAILY_CAP skip-live sends a day: the hub stops at it itself, before a 429.
      if (skipLive.used === undefined) return no("unread", "skip_live_unknown: today's skip-live count cannot be read — UNKNOWN, nothing sent");
      if (skipLive.used >= SKIP_LIVE_DAILY_CAP)
        return no("refused", `skip_live_cap: ${skipLive.used} of ${SKIP_LIVE_DAILY_CAP} skip-live sends used today — resumes tomorrow`);
      ledgerActs = [...ledgerActs, SKIP_LIVE_LEDGER];
      why = `${e.why.split(" — ")[0]} — Enrichment Pipeline with the skip-live-check box (${skipLive.used + 1} of ${SKIP_LIVE_DAILY_CAP} today)`;
    } else if (mc) {
      // Re-read the Onboarding tab: the step must still have no row there; then the walk's send-history rule.
      const js = await d.readSummary(it.adID).catch(() => null);
      if (!js) return no("unread", "Onboarding summary could not be re-read — UNKNOWN, nothing sent");
      applySummary(r, js);
      if (!r.allSteps?.length) return no("unread", "the Onboarding tab has no step table — onboarding never started; not a Step Matrix gap — nothing sent");
      const canon = (x: string) => String(x ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
      if (r.allSteps.some(x => canon(x.stepName) === canon(mc.label)))
        return no("refused", `resolved: ${mc.label} has a row on the Onboarding tab now — nothing to send`);
      if (!d.stepHistory) return no("unread", "Trigger history cannot be read here — UNKNOWN, nothing sent");
      const route = matrixRoute(d.stepHistory(r, key));
      if (route.code !== "ok") return no(route.code === "unknown" ? "unread" : "refused", `${route.code}: ${route.why} — nothing sent`);
      why = `Step Matrix: ${mc.label} MISSING · ${route.why}`;
    } else if (it.action === "rerun_test") {
      // RE-RUN TEST: not Blocked (any other state since 2026-12-17), and no test trigger from Today still waiting for its result.
      if (!d.historyFor || !d.stateOf) return no("unread", "Trigger history cannot be read here — UNKNOWN, nothing sent");
      const sg = rerunTestStateGate(d.stateOf(it.adID));
      if (!sg.ok) return no(sg.code === "unread" ? "unread" : "refused", `${sg.code}: ${sg.why} — nothing sent`);
      const due = rerunTestDue(d.historyFor(it.adID, MANUAL_LEDGER.rerun_test).last, r.testFinishedAt ?? "");
      if (!due.due) return no("refused", `waiting: ${due.why}`);
      why = `RE-RUN TEST — ${due.why}`;
    } else if (it.action === "first_test") {
      // FIRST TEST: still in a worked state (never Blocked, never Bug Fixing — that is RE-RUN TEST), still no verdict
      // in the loaded run, and no Trigger Tests send from Today still waiting for its result.
      if (!d.historyFor || !d.stateOf) return no("unread", "Trigger history cannot be read here — UNKNOWN, nothing sent");
      const g = firstTestGate(d.stateOf(it.adID), r.testStatus, d.historyFor(it.adID, MANUAL_LEDGER.first_test).last, r.testFinishedAt ?? "");
      if (g.code === "unread") return no("unread", g.why);
      if (g.code !== "ok") return no("refused", `${g.code}: ${g.why} — nothing sent`);
      why = `FIRST TEST — green, never tested · ${g.why}`;
    } else if (it.action === "jsu_weekly") {
      // JS Unknown once a week (2026-12-30): re-read the tab and the ledger; only the step due NOW may go, and only the one approved.
      if (it.key !== "CosmosDBOnboarding" && it.key !== "ProductIngestion") return no("refused", `not_tool_key: "${it.key}" — this card sends All Advertiser Configs or Product Ingestion only`);
      const js = await d.readSummary(it.adID).catch(() => null);
      if (!js) return no("unread", "Onboarding summary could not be re-read — UNKNOWN, nothing sent");
      applySummary(r, js);
      if (!d.historyFor) return no("unread", "Trigger history cannot be read here — UNKNOWN, nothing sent");
      const st = jsuWeeklyNext(r, d.historyFor(it.adID, JSU_WEEKLY_LEDGER).last, d.historyFor(it.adID, "onboarding:ProductIngestion").last, 0);
      if (st.kind !== "due") return no(st.kind === "unknown" ? "unread" : "refused", `weekly_${st.kind}: ${st.why}`);
      if (st.key !== it.key) return no("refused", `weekly_moved: the due step is now ${st.key}, not ${it.key} — approve the new card`);
      why = st.why;
      ledgerActs = [`onboarding:${st.key}`, ...(st.key === "CosmosDBOnboarding" ? [JSU_WEEKLY_LEDGER] : [])];
    } else if (it.action === "jsu_enrich") {
      // JS Unknown + Enrichment never triggered (2026-12-29): the Discussion still shows no trigger and no not_live skip,
      // and the hub has not sent one — else nothing is sent.
      if (!d.historyFor) return no("unread", "Trigger history cannot be read here — UNKNOWN, nothing sent");
      const g = jsuEnrichDecision(r);
      if (g.kind === "unread") return no("unread", `history_unknown: ${g.why}`);
      if (g.kind !== "send") return no("refused", `${g.kind}: ${g.why || "Enrichment is not NotStarted / Missing any more"} — nothing sent`);
      const hub = d.historyFor(it.adID, MANUAL_LEDGER.jsu_enrich);
      if (hub.count) return no("refused", `already_sent: Enrichment was sent from the hub${hub.last ? ` (${hub.last.slice(0, 16)})` : ""} — read its result`);
      why = g.why;
    } else {
      // Retry once, then escalate: re-read the Onboarding tab and the ledger right before the send.
      const js = await d.readSummary(it.adID).catch(() => null);
      if (!js) return no("unread", "Onboarding summary could not be re-read — UNKNOWN, nothing sent");
      applySummary(r, js);
      if (!d.historyFor) return no("unread", "Trigger history cannot be read here — UNKNOWN, nothing sent");
      // Retry once counts the hub ledger AND a hand-fired retrigger in the Discussion; an unread Discussion is UNKNOWN (2026-12-16).
      const stepRe = it.action === "metadata_unclassified" ? /^metadataupdate/ : /^enrichment/;
      const disc = r.manualTriggers === undefined ? null
        : r.manualTriggers.filter(m => it.action === "config_failed" ? isConfigTrigger(String(m.step ?? ""))
          : stepRe.test(String(m.step ?? "").toLowerCase().replace(/[^a-z0-9]/g, ""))).length;
      // Metadata Update is not once-only (failed after a send → a person; inside the result wait → not yet).
      // Stale Enrichment stays once-only (ops, 2026-12-16).
      const hub = d.historyFor(it.adID, MANUAL_LEDGER[it.action]);
      const count = disc === null ? null : hub.count + disc;
      if (it.action === "metadata_unclassified") {
        const lastMd = [hub.last, ...(r.manualTriggers ?? []).filter(m => stepRe.test(String(m.step ?? "").toLowerCase().replace(/[^a-z0-9]/g, ""))).map(m => String(m.at ?? ""))]
          .filter(x => Number.isFinite(Date.parse(x ?? ""))).sort().pop() ?? "";
        const mr = metadataRoute(r, count, lastMd);
        if (mr === "unknown") return no("unread", "history_unknown: trigger history or the Discussion unread — UNKNOWN, nothing sent");
        if (mr === "escalate") return no("refused", `failed_after_trigger: ${key} was sent before and FAILED since — Needs your review, no retry`);
        if (mr === "awaiting") return no("refused", `awaiting_result: ${key} was sent ${lastMd ? lastMd.slice(0, 16) : "(time unknown)"} — its result is not in yet`);
      } else {
        const route = retryOnceRoute(count);
        if (route !== "retrigger") return no(route === "unknown" ? "unread" : "refused", route === "unknown"
          ? "history_unknown: trigger history or the Discussion unread — UNKNOWN, nothing sent"
          : `tried_once: ${key} was already retriggered — this goes to the owner, not a second retrigger`);
      }
      if (it.action === "metadata_unclassified") {
        const left = unclassifiedErrorsOf(r);
        if (!left.length) return no("refused", "resolved: no unclassified error on the Onboarding tab any more — nothing to send");
        why = `unclassified: ${left[0].step} — ${left[0].error}`;
      } else if (it.action === "config_failed") {
        const left = configFailures(r);
        if (!left.length) return no("refused", "resolved: no advertiser config step failed on the Onboarding tab any more — nothing to send");
        why = `${left[0].step} FAILED — one CosmosDBOnboarding retrigger, then its owner`;
      } else why = "stale enrichment stage — one retrigger before the Enrichment team";
    }
    const sendKey = it.action === "refresh_chain" || it.action === "jsu_weekly" ? it.key : key;
    if (it.action !== "rerun_test" && it.action !== "first_test") {
      // The four cards with their own documented rule are asked in card mode: that rule (checked above) replaces the
      // guardrail's MISSING-only and fire-once-ever rules; scope, state holds and the enrichment age rules still apply.
      const card = it.action === "ingest_after_404" || it.action === "metadata_unclassified" || it.action === "refresh_chain" || it.action === "enrich_skip_live"
        || it.action === "config_failed" || it.action === "ingest_reveal" || it.action === "jsu_enrich" || it.action === "jsu_weekly"
        || isMatrixAction(it.action);
      const guard = d.guardFor(r, { next: { key: sendKey, action: "retrigger_step", card, matrixCard: isMatrixAction(it.action), skipLive: it.action === "enrich_skip_live" } } as unknown as WalkPlan);
      if (guard && !guard.allow) return no("refused", `guardrail: ${guard.reason}`);
    }
    url = RETRIGGER_STEP_API; body = { advertiserId: it.adID, stepKey: sendKey };
  }
  // The two tool pages: their own form, filled and sent as a person would (portal-forms.ts).
  if (it.action === "enrich_skip_live" || it.action === "rerun_test" || it.action === "first_test") {
    if (!d.submitForm) return no("unread", "The portal tool page cannot be opened here — UNKNOWN, nothing sent");
    const spec: ToolFormSpec = it.action !== "enrich_skip_live" ? { page: "trigger_tests", adID: it.adID }
      : { page: "retrigger_step", adID: it.adID, stepLabel: TOOL_STEP_OPTIONS.find(o => o.key === "Enrichment")?.label ?? "Enrichment Pipeline", skipLive: true };
    const f = await d.submitForm(spec).catch((e): ToolFormResult => ({ kind: "not_form", status: 0, json: null, why: `the tool page could not be driven — ${errorText(e)} — nothing sent` }));
    if (f.kind === "not_form") return no("unread", `tool_page: ${f.why}`);
    if (f.kind === "no_request") {
      // The click may still have reached the portal: count it as triggered, so the once-only and 30-day / 72h
      // rules cannot send it a second time before a re-check settles it (2026-12-16).
      for (const a of ledgerActs) d.record(it.adID, a);
      if (spec.skipLive && skipLive.used !== undefined) skipLive.used++;
      d.log(`${it.adID} ${it.key}: ${f.why} — recorded as triggered until re-checked`, "warn");
      return { row: { ...it, outcome: "unread", why: `tool_page: ${f.why} — it MAY have reached the portal; recorded as triggered so it is not sent twice — re-check the merchant`, at }, posted: true, throttled: false };
    }
    if (f.status === 429) {
      d.log(`429 on ${it.adID} — batch stopped`, "err");
      return { row: { ...it, outcome: "throttled", why: `HTTP 429 — ${JSON.stringify(f.json ?? "").slice(0, 160)}`, at }, posted: true, throttled: true };
    }
    if (f.kind === "http") {
      const err = portalMessage(f.json);
      d.log(`${it.adID} ${it.key}: HTTP ${f.status}`, "err");
      return { row: { ...it, outcome: "failed", why: `HTTP ${f.status} — ${err}`, at }, posted: true, throttled: false };
    }
    for (const a of ledgerActs) d.record(it.adID, a);
    if (spec.skipLive && skipLive.used !== undefined) skipLive.used++;
    d.log(`${it.adID}: sent ${it.key} on the tool page`, "ok");
    return { row: { ...it, outcome: "sent", why: `${why} · ${f.why}${f.status ? ` · ${portalAnswer({ status: f.status, json: f.json })}` : ""}`, at }, posted: true, throttled: false };
  }
  const res = url === RETRIGGER_STEP_API ? await sendStep(d, it.adID, String((body as { stepKey?: string }).stepKey ?? ""))
    : await d.post(url, body).catch(e => ({ ok: false, status: 0, json: { error: errorText(e) } }));
  if (res.status === 429) {
    d.log(`429 on ${it.adID} — batch stopped`, "err");
    return { row: { ...it, outcome: "throttled", why: `HTTP 429 — ${JSON.stringify(res.json ?? "").slice(0, 160)}`, at }, posted: true, throttled: true };
  }
  if (isNoAnswer(res.status)) {
    // No answer (timeout, dropped connection, or the gateway's 504): the POST MAY have reached the portal — same rule as a tool-page click with no request seen.
    return { row: noAnswerRow(it, res, at, d, ledgerActs), posted: true, throttled: false };
  }
  if (!res.ok) {
    const err = portalMessage(res.json);
    d.log(`${it.adID} ${it.key}: HTTP ${res.status}`, "err");
    return { row: { ...it, outcome: "failed", why: `HTTP ${res.status} — ${err}`, at }, posted: true, throttled: false };
  }
  for (const a of ledgerActs) d.record(it.adID, a);
  d.log(`${it.adID}: sent ${it.key}`, "ok");
  return { row: { ...it, outcome: "sent", why: `${why} · ${portalAnswer(res)}`, at, ...(before !== undefined ? { before } : {}) }, posted: true, throttled: false, vectorindex: isMilvus };
}

/**
 * No answer to a POST (timeout, dropped connection — HTTP 0): it MAY have reached the portal. Never "not sent", never
 * "failed": the row is UNKNOWN and the send is recorded as triggered so it is not sent twice (2026-12-28, ops: a Client
 * Config send timed out after 35 s and the chain logged "not sent" + Human review, with nothing on the ledger).
 */
/**
 * The portal's own answer to a send, verbatim enough to act on (2026-12-28, ops: "i would like to see what exactly retrigger
 * steps responsed. if retrigger failed then it need to reflect to see what is causing issue"): its message / error / detail
 * field, else the body itself, cut at 300 chars; no body is said.
 */
export function portalMessage(json: unknown): string {
  if (json === null || json === undefined || json === "") return "(no body)";
  if (typeof json === "string") return json.replace(/\s+/g, " ").trim().slice(0, 300) || "(empty body)";
  const o = json as Record<string, unknown>;
  const field = [o.message, o.error, o.detail, o.title, o.errorMessage].find(v => typeof v === "string" && v.trim());
  const rest = JSON.stringify(json);
  const msg = field ? String(field) + (rest.length > String(field).length + 20 ? ` — ${rest}` : "") : rest;
  return msg.replace(/\s+/g, " ").trim().slice(0, 300);
}
export const portalAnswer = (res: { status: number; json?: unknown }): string => `portal answered HTTP ${res.status}: ${portalMessage(res.json)}`;

/** No answer from the portal: status 0 (timeout / dropped) or the gateway's 504 (2026-12-29, ops: 12 chains stopped on a 504
 *  while the portal often had taken the request). Recorded as triggered, judged by the next read — never "failed", never resent blind. */
export const isNoAnswer = (status: number): boolean => status === 0 || status === 504;
export function noAnswerRow(it: FireItem, res: { status?: number; json?: unknown }, at: string, d: Pick<FireDeps, "record" | "log">, ledgerActs: string[]): FireRow {
  for (const a of ledgerActs) d.record(it.adID, a);
  const err = res.status === 504 ? "HTTP 504 — the portal's gateway timed out"
    : String((res.json as { error?: string } | null)?.error ?? "").split("\n")[0].slice(0, 160);
  d.log(`${it.adID} ${it.key}: no answer — recorded as triggered until re-checked`, "err");
  return { ...it, outcome: "unread", why: `no answer — ${err} — it MAY have reached the portal; recorded as triggered so it is not sent twice — re-check the merchant`, at };
}

/** Re-read every SENT row and judge it. Rows not sent are left as they are. */
export async function verifyFired(rows: FireRow[], d: Pick<FireDeps, "readSummary" | "readWebhooks" | "rowFor" | "planFor" | "readReadiness" | "readEnrichSkips" | "readTestDiscussion">): Promise<FireRow[]> {
  // Readiness items are judged on the Readiness tab, not the onboarding walk.
  for (const x of rows) {
    if (x.outcome !== "sent" || !isReadinessAction(x.action)) continue;
    const rd = d.readReadiness ? await d.readReadiness(x.adID).catch(() => null) : null;
    x.verify = { ...verifyReadiness(x.action, rd), at: new Date().toISOString() };
  }
  // "All Advertiser Configs": did the onboarding payload appear? What the walk shows next is a NEW approval.
  for (const x of rows) {
    if (x.outcome !== "sent" || x.action !== "bootstrap_configs") continue;
    const r = d.rowFor(x.adID);
    let plan: WalkPlan | null = null;
    if (r) { applySummary(r, await d.readSummary(x.adID)); plan = d.planFor(r); }
    x.verify = { ...verifyConfigsFire(plan), at: new Date().toISOString() };
  }
  // Trigger Tests: the Discussion is the answer (2026-12-28) — for a sent click, and for a click the tool page saw no request
  // for (UNREAD): if the Discussion shows the trigger, it reached the portal and the row reads SENT.
  if (d.readTestDiscussion) for (const x of rows) {
    if (x.action !== "rerun_test" && x.action !== "first_test") continue;
    if (!(x.outcome === "sent" || (x.outcome === "unread" && /^tool_page:/.test(x.why)))) continue;
    const v = verifyTestFromDiscussion(await d.readTestDiscussion(x.adID).catch(() => null), x.at);
    if (x.outcome === "unread" && v.reached) { x.outcome = "sent"; x.why = `${x.why.split(" — ")[0]} · the Discussion shows the tests were triggered`; }
    const { reached: _r, ...vv } = v;
    x.verify = { ...vv, at: new Date().toISOString() };
  }
  // The manual writes: the safety re-run on the Readiness tab · Product Ingestion with the LATEST onboarding status.
  for (const x of rows) {
    if (x.outcome !== "sent" || !isManualAction(x.action)) continue;
    if ((x.action === "rerun_test" || x.action === "first_test") && d.readTestDiscussion) continue;   // read above
    if (x.action === "rerun_safety_bos") {
      const rd = d.readReadiness ? await d.readReadiness(x.adID).catch(() => null) : null;
      x.verify = { ...verifySafetyRerun(rd, x.at, x.before ?? "SitescrapeFailed"), at: new Date().toISOString() };
    } else if (x.action === "password_safety") {
      const rd = d.readReadiness ? await d.readReadiness(x.adID).catch(() => null) : null;
      x.verify = { ...verifyPasswordSafety(rd, x.at), at: new Date().toISOString() };
    } else {
      const r = d.rowFor(x.adID);
      const js = r ? await d.readSummary(x.adID).catch(() => null) : null;
      if (r && js) applySummary(r, js);
      const fresh = r && js ? r : null;
      const v = x.action === "metadata_unclassified" ? verifyMetadataRetry(fresh, x.at)
        : x.action === "enrich_stale" || x.action === "enrich_skip_live" || x.action === "jsu_enrich"
          ? verifyEnrichRetry(fresh, d.readEnrichSkips ? skipsAfter(await d.readEnrichSkips(x.adID).catch(() => null), x.at) : undefined)
        : x.action === "rerun_test" || x.action === "first_test" ? verifyTestTrigger(r?.testFinishedAt ?? "", r?.testStatus ?? "", x.at)
        : x.action === "refresh_chain" ? verifyRefreshStep(fresh, x.key, x.at)
        : x.action === "jsu_weekly" ? (x.key === "ProductIngestion" ? verifyRefreshStep(fresh, x.key, x.at) : verifyConfigRetry(fresh))
        : x.action === "config_failed" ? verifyConfigRetry(fresh)
        : isMatrixAction(x.action) ? verifyMatrixStep(fresh, MATRIX_STEP_CARDS.find(c => c.action === x.action)?.label ?? x.key)
        : verifyIngestAfter404(fresh);
      x.verify = { ...v, at: new Date().toISOString() };
    }
  }
  const sent = rows.filter(x => x.outcome === "sent" && !isReadinessAction(x.action) && !isManualAction(x.action) && x.action !== "bootstrap_configs");
  const hooks = sent.filter(x => x.action === "register_webhooks").map(x => x.adID);
  const wh = hooks.length && d.readWebhooks ? await d.readWebhooks(hooks).catch(() => new Map<string, WebhookStatus>()) : new Map<string, WebhookStatus>();
  for (const x of sent) {
    const r = d.rowFor(x.adID);
    let plan: WalkPlan | null = null;
    if (r) {
      applySummary(r, await d.readSummary(x.adID));
      const w = wh.get(x.adID);
      if (w) { r.webhookVerdict = w.verdict; r.webhookDetail = w.detail; }
      plan = d.planFor(r);
    }
    let v = verifyWalkFire(x.key, (x as WalkItem).action, plan, topicsOf(wh.get(x.adID)));
    // The Enrichment Pipeline step: the pipeline's own answer in the Discussion outranks the tab (2026-12-29) — a
    // woocommerce_zero_publish skip ends the matter (no action), whatever the tab still says.
    if (x.key === "Enrichment" && v.verdict !== "cleared" && d.readEnrichSkips) {
      const since = skipsAfter(await d.readEnrichSkips(x.adID).catch(() => null), x.at);
      const sk = since?.find(s => isNoActionSkip(s.reason));
      if (sk) v = verifyEnrichRetry(null, [sk]);
    }
    x.verify = { ...v, at: new Date().toISOString() };
  }
  return rows;
}

/** After "All Advertiser Configs": is the onboarding payload readable now? (null = the merchant was not re-read.) */
export function verifyConfigsFire(after: WalkPlan | null): WalkVerify {
  if (!after) return { verdict: "unknown", why: "Not re-read after the write — UNKNOWN, re-check" };
  if (after.stop?.code === "unread")
    return { verdict: "still_missing", why: "The onboarding payload is still not readable — the configs may still be running; re-check" };
  const revealed = after.next ? `${after.next.key || after.next.action} (${after.next.kind})` : after.stop && after.stop.code !== "done" ? `STOP · ${after.stop.code}` : "nothing — walk done";
  return { verdict: "cleared", why: "The onboarding payload is readable now — the walk can decide the next step", revealed };
}
