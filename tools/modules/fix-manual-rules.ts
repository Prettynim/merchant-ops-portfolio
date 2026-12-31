/**
 * tools/modules/fix-manual-rules.ts — the hand rules ops worked in Classic + Export on 2026-12-15,
 * now on the NEXT Today board. PURE: no I/O. buildFixQueue, fireWalk and board.mjs call these.
 *
 * Nothing here loosens a guard. Every write is still a review card → token → re-read → send, with the
 * retrigger guardrail, the spacing, the batch cap and the 429 stop of fireWalk; every status move is
 * still the bulk-status-change review. What this module adds:
 *
 *   WRITES (review cards):
 *   - Blocked on Safety · SitescrapeFailed → re-run the safety check. Once; then hidden for 30 days
 *     (ops: "we re-run the safety check every 30 days — once triggered, not shown for the next 30").
 *   - Webhook 404 NotFound, storefront UP → Product Ingestion, then the LATEST onboarding status is
 *     shown for a person's review (never another automatic step).
 *   - Real Unsafe in Blocked on Merchant with JS enabled → move to Blocked on Safety.
 *   - A determined merchant-side blocker outside Blocked on Merchant / Safety → move to Blocked on Merchant.
 *
 *   NOTICES (person cards — read-only, a person decides):
 *   - No Analytics project → escalate to the Analytics owner (Nada Kamel by default).
 *   - Webhook "token temporarily unavailable" with the storefront UP · JS Unknown with the storefront UP or
 *     unclear · Real Unsafe with JS off / unknown · Blocked on Merchant UNKNOWN · Block Reverted · the
 *     Product Index summary fetch timing out twice · the four Bug Fixing actions.
 *
 * Moving status on a guess is never offered: an UNKNOWN (JS blank, payload unread, store unclear)
 * is a person card, never a move card (§0).
 */
import { WALK_ORDER, type WalkVerify } from "./retrigger-plan";
import { classifyIngestError, failedStepOwner, STORE_DATA_RE, verifiedFailedSteps, onboardingEnrichmentVerdict, stepGaps, missingStepsExcludingEnrichment, TRIGGER_DISCARD_WINDOW_SEC, type PiRow } from "./product-index";
import { enrichS2Route, ENRICH_S2_STEP } from "./fix-coverage";
import { RESULT_WAIT_HOURS, isPendingState, isUnsafeReviewState, blockingSkipReason, isTodayWalkState } from "./retrigger-policy";

// ── Write actions ──────────────────────────────────────────────────────────────

export type ManualAction = "rerun_safety_bos" | "ingest_after_404" | "metadata_unclassified" | "enrich_stale"
  // 2026-12-15 (later): the 30-day refresh chain for a failed test one retrigger did not fix.
  | "refresh_chain"
  // 2026-12-16: the two portal tool pages, driven as a person would after the review — Enrichment with the
  // "skip live check" box (Shipped / Flighting, not Live) · the Onboarding Trigger Tests page (Bug Fixing RE-RUN TEST).
  | "enrich_skip_live" | "rerun_test"
  // 2026-12-17: green on every readiness signal and never tested (Green - Test Not Run, tier 1) — the same Trigger Tests page.
  | "first_test"
  // 2026-12-24 (ops: "Step Matrix is most important one for Processing/Merchant Testing and Waitlisted … I want see them
  // in Today tab and trigger it"): a step the Step Matrix lists MISSING, one card per step (matrixStepCards).
  | "matrix_metadata" | "matrix_entry_point" | "matrix_client_config"
  // 2026-12-24 (ops: "why this is not show up in card?" — 9 merchants with AdvertiserSearchConfig FAILED, the walk stopped
  // for a person): an advertiser config step FAILED → one CosmosDBOnboarding retrigger; failed again → its owner.
  | "config_failed"
  // 2026-12-24 (ops: "build the Product Ingestion re-run card"): an index-trigger step error on a merchant the Onboarding tab
  // does not call Fully Onboarded hides the real error — one Product Ingestion run reveals it.
  | "ingest_reveal"
  // 2026-12-28 (ops: "for the password protected sites, we need trigger the safety check on every 2 weeks"): a storefront the
  // browser finds behind a password is NOT moved to Store Unavailable — the safety check is re-run every PASSWORD_SAFETY_DAYS.
  | "password_safety"
  // 2026-12-29 (ops, on 4 JS Unknown merchants with Enrichment Stage 2 NotStarted: "If discussion does not have any data
  // regarding enrichment trigger then we need to retrigger; if it has Not Live in discussion then skip enrichment"):
  // a JS Unknown merchant whose storefront is UP and whose Enrichment never ran — one Enrichment retrigger.
  | "jsu_enrich"
  // 2026-12-30 (ops: "Any JS Unknown case, need to run dbonboarding > Product Ingestion 1 per week to see if status changes …
  // I do not want this appeared every time" · "if still no change after retrigger then send this to Blocked on Merchant as JS
  // unknown"): All Advertiser Configs › Product Ingestion once a week (jsuWeeklyNext); no change ⇒ a Blocked on Merchant move.
  | "jsu_weekly";
export const MANUAL_ACTIONS: readonly ManualAction[] = ["rerun_safety_bos", "ingest_after_404", "metadata_unclassified", "enrich_stale",
  "refresh_chain", "enrich_skip_live", "rerun_test", "first_test", "matrix_metadata", "matrix_entry_point", "matrix_client_config", "config_failed", "ingest_reveal", "password_safety", "jsu_enrich", "jsu_weekly"];
export const isManualAction = (a: unknown): a is ManualAction => MANUAL_ACTIONS.includes(a as ManualAction);
/** The key shown on the row / in the run. `refresh_chain` sends whichever chain step is due (refreshChainNext) —
 *  its entry here is only the first step; fireManual re-derives the key and refuses any other. */
export const MANUAL_KEY: Record<ManualAction, string> = { rerun_safety_bos: "SafetyCheck", ingest_after_404: "ProductIngestion",
  metadata_unclassified: "MetadataUpdate", enrich_stale: "Enrichment", refresh_chain: "ProductIngestion",
  enrich_skip_live: "Enrichment", rerun_test: "TriggerTests", first_test: "TriggerTests",
  matrix_metadata: "MetadataUpdate", matrix_entry_point: "EntryPoint", matrix_client_config: "ClientConfig", config_failed: "CosmosDBOnboarding", ingest_reveal: "ProductIngestion", password_safety: "SafetyCheck", jsu_enrich: "Enrichment", jsu_weekly: "CosmosDBOnboarding" };
/** Ledger action — `safety` is the SAME string the Merchant Fixer and the readiness lane record; steps are `onboarding:<key>`. */
export const MANUAL_LEDGER: Record<ManualAction, string> = { rerun_safety_bos: "safety", password_safety: "safety", ingest_after_404: "onboarding:ProductIngestion",
  metadata_unclassified: "onboarding:MetadataUpdate", enrich_stale: "onboarding:Enrichment",
  // The chain's own start marker; each step is ALSO recorded as `onboarding:<key>` so caps and cooldowns see it.
  refresh_chain: "refresh30",
  // The skip-live retrigger IS an Enrichment retrigger: the same ledger action, so every Enrichment cooldown and cap sees it.
  enrich_skip_live: "onboarding:Enrichment", rerun_test: "test_trigger",
  // One ledger for every Trigger Tests send: the 72h wait sees both cards' sends.
  first_test: "test_trigger",
  // The walk's own ledger strings for these steps, so its caps and waits see a card send and the card sees a walk send.
  matrix_metadata: "onboarding:MetadataUpdate", matrix_entry_point: "onboarding:EntryPoint", matrix_client_config: "onboarding:ClientConfig",
  // The walk's own ledger string for All Advertiser Configs.
  config_failed: "onboarding:CosmosDBOnboarding",
  // The same Product Ingestion ledger as the 404 card and the 30-day refresh, so each sees the others' sends.
  ingest_reveal: "onboarding:ProductIngestion",
  // The same Enrichment ledger as every other Enrichment send, so caps and cooldowns see it.
  jsu_enrich: "onboarding:Enrichment",
  // The weekly cycle's start marker; each step is ALSO recorded as `onboarding:<key>` (as the 30-day refresh).
  jsu_weekly: "jsuweekly" };
/** The manual actions that are one onboarding-step retrigger (the retrigger guardrail applies as for a walk step). */
/** The portal's daily limit on "Non-MCP merchant (skip live check) — subject to daily limit" (ops, 2026-12-16). The hub
 *  counts its own sends against it and stops at the limit, before the portal's 429. */
export const SKIP_LIVE_DAILY_CAP = Number(process.env.FIX_QUEUE_SKIP_LIVE_CAP) || 50;
/** Ledger mark for one skip-live send (recorded beside `onboarding:Enrichment`, which the Enrichment rules read). */
export const SKIP_LIVE_LEDGER = "skiplive";
export const MANUAL_STEP_ACTIONS: readonly ManualAction[] = ["ingest_after_404", "metadata_unclassified", "enrich_stale", "refresh_chain", "enrich_skip_live",
  "matrix_metadata", "matrix_entry_point", "matrix_client_config", "config_failed", "ingest_reveal", "jsu_enrich", "jsu_weekly"];

// ── An index-trigger step error (2026-12-24) ──
/** The index-trigger step: Enrichment Trigger Index / Trigger Indexer From Enrichment. Who Fixes It reads the same rule. */
export const INDEX_TRIGGER_STEP_RE = /trigger\s*index/i;
/** The index-trigger step errors on the Onboarding tab now (verified failures). */
export function indexTriggerFailures(r: PiRow): { step: string; error: string }[] {
  return (r.failedSteps ?? []).filter(s => INDEX_TRIGGER_STEP_RE.test(String(s.stepName ?? ""))).map(s => ({ step: s.stepName, error: String(s.errorMessage ?? "").trim() }));
}
/**
 * The RE-INDEX case (2026-12-29, ops: "Trigger Indexer From Enrichment FAILED — VectorIndex storage validation … this is relative
 * with index, so we need product ingestion / collection ingestion and both vectorindex and enrichment trigger again to see if any
 * difference"): an index-trigger step error on a merchant the Onboarding tab does not call Fully Onboarded runs the refresh
 * chain (Product Ingestion › Collection Ingestion › VectorIndex Product › VectorIndex Collection › Enrichment), one approval a step,
 * instead of going straight to its owner. Its first error is the "before" for the card.
 */
export function reindexCase(r: PiRow | undefined, fullyOnboarded: boolean): { step: string; error: string } | undefined {
  // The Discussion unread: the trigger history is UNKNOWN — the single re-run card's own rule counts it, nothing is chained.
  if (!r || fullyOnboarded || r.manualTriggers === undefined) return undefined;
  return indexTriggerFailures(r)[0];
}
/** The newest Product Ingestion trigger in the Discussion (ISO), "" = none; undefined = the Discussion was not read. */
export function lastDiscIngest(r: PiRow): string | undefined {
  if (r.manualTriggers === undefined) return undefined;
  return r.manualTriggers.filter(m => /^productingestion/.test(STEP_CANON_X(m.step))).map(m => String(m.at ?? ""))
    .filter(x => Number.isFinite(Date.parse(x))).sort().pop() ?? "";
}
const STEP_CANON_X = (x: unknown) => String(x ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");

// ── A FAILED advertiser config (2026-12-24) ──
const CONFIG_NAMES = new Set((WALK_ORDER.find(s => s.key === "CosmosDBOnboarding")?.names ?? []).map(n => String(n).toLowerCase().replace(/[^a-z0-9]/g, "")));
/** An All Advertiser Configs step name (the walk's slot 1 names: AdvertiserSearchConfig, CosmosDBOnboarding, …). */
export const isConfigStep = (name: string): boolean => CONFIG_NAMES.has(String(name ?? "").toLowerCase().replace(/[^a-z0-9]/g, ""));
/** A Discussion manual trigger of that step. */
export const isConfigTrigger = (step: string): boolean => isConfigStep(step) || /^cosmosdbonboarding/.test(String(step ?? "").toLowerCase().replace(/[^a-z0-9]/g, ""));
/** A step-table row that reads Success now (the step's own flag or its status word). */
const tableSuccess = (s: { success?: boolean; status?: string; tableStatus?: string }): boolean =>
  s.success === true || /^(success|succeeded|completed?)\b/i.test(String(s.status ?? "").trim()) || /^(success|succeeded|completed?)\b/i.test(String(s.tableStatus ?? "").trim());
/**
 * The advertiser config steps FAILED on the Onboarding tab now. A verified FALSE error (`stale`) is not one, and
 * neither is the sticky "Step Failure Reasons" text when the step table's config rows ALL read Success
 * (2026-12-28, live: 7 merchants retriggered with "AdvertiserSearchConfig: No regional search clients or VectorIndex
 * collection names configured" read FAILED NOW and went to an owner, while Search Configuration and Set Configs on
 * CosmosDB both read Success — the rollup name AdvertiserSearchConfig is not on the step table, so the verifier
 * could not date the text). With no config row on the table the text still counts (UNKNOWN is never cleared).
 */
export function configFailures(r: PiRow): { step: string; error: string }[] {
  const rows = (r.allSteps ?? []).filter(s => isConfigStep(s.stepName));
  const tableGreen = rows.length > 0 && rows.every(tableSuccess);
  return (r.failedSteps ?? []).filter(s => isConfigStep(s.stepName) && s.verified !== "stale" && !tableGreen)
    .map(s => ({ step: s.stepName, error: String(s.errorMessage ?? "").trim() }));
}
/** After the CosmosDBOnboarding retrigger: still FAILED ⇒ its owner; no failure left ⇒ cleared. */
export function verifyConfigRetry(r: PiRow | null): WalkVerify {
  if (!r || r.verdict === "unknown" || r.verdict === "fetch_error" || !r.allSteps)
    return { verdict: "unknown", why: "Onboarding summary not read after the write — UNKNOWN, re-check" };
  const f = configFailures(r);
  if (f.length) return { verdict: "failed_now", why: `${f[0].step} still FAILED after the retrigger: ${f[0].error.slice(0, 200) || "(no message)"} — its owner (Who fixes the errors › Escalate)` };
  return { verdict: "cleared", why: "No advertiser config step failed on the Onboarding tab now" };
}

// ── Step Matrix MISSING (2026-12-24) ──
/** The Step Matrix cards: the column label they read, the action, and the states the step is NOT sent in. */
// `off`: no card, the MISSING merchants are counted on Today's note with this reason (removed, never dropped).
export const MATRIX_STEP_CARDS: readonly { action: ManualAction; label: string; notIn: RegExp | null; off?: string }[] = [
  { action: "matrix_client_config", label: "Client Configuration", notIn: /^waitlisted$/i },   // the portal does not run it there (STEP_STATE_BLOCKS)
  // 2026-12-24 (ops: "Retrigger Metadata and entry point need to removed from today panel … We can retrigger the metadata on
  // onboarding tab, but not base on Step Matrix"). Metadata Update: the walk offers it from the Onboarding tab's own row
  // ("Metadata Status Update"). Entry Point: the Onboarding tab has no such row — nothing to send against.
  { action: "matrix_entry_point", label: "Entry Point Creation", notIn: null, off: "not offered — MerchantPortal's Onboarding tab has no Entry Point row (fleet-wide, §4b)" },
  { action: "matrix_metadata", label: "Metadata Update", notIn: null, off: "not offered here — the retrigger card reads the Onboarding tab's Metadata Status Update row" },
];
export const isMatrixAction = (a: unknown): boolean => MATRIX_STEP_CARDS.some(c => c.action === a);
/** Processing · Merchant Testing · Waitlisted — the states whose Step Matrix ops works from Today. Client Config also in every
 *  Today walk state (matrixCardStateFor). */
export const isMatrixCardState = (state: string): boolean => /^(processing|merchant\s*testing|waitlisted)$/i.test(String(state ?? "").trim());
/** THE state rule of a Step Matrix card — the card (mcp-validation) and its send (fix-walk) both ask it (2026-12-29: #241 widened
 *  the card to every Today walk state for Client Config, the send still said Processing / Merchant Testing / Waitlisted only and
 *  refused 8 Shipped merchants). "" = may send; otherwise why not. */
export function matrixCardStateRefusal(action: string, state: string): string {
  const st = String(state ?? "").trim();
  const c = MATRIX_STEP_CARDS.find(x => x.action === action);
  if (c?.notIn?.test(st)) return `not_in_state: ${c.label} is not run by the portal while ${st}`;
  if (action === "matrix_client_config") return isMatrixCardState(st) || isTodayWalkState(st) ? "" : `out_of_scope: ${st || "(state blank)"} — Client Config is sent in the Today walk states only`;
  return isMatrixCardState(st) ? "" : `out_of_scope: ${st || "(state blank)"} — the Step Matrix card sends in Processing, Merchant Testing and Waitlisted only`;
}
/** May this card send now? The walk's own history answer (walkHistoryOf — ledger + Discussion): sent inside
 *  STEP_RESULT_WAIT_MIN ⇒ wait for its result · STEP_MAX_SENDS in a day ⇒ a person · unread ⇒ UNKNOWN. No cap of its own;
 *  every send still passes the guardrail (card mode) and the state rule. */
export function matrixRoute(h: "never" | "triggered" | "recent" | "repeated" | "unknown"): { code: "ok" | "awaiting" | "repeated" | "unknown"; why: string } {
  if (h === "unknown") return { code: "unknown", why: "trigger history or the Discussion unread — UNKNOWN" };
  if (h === "recent") return { code: "awaiting", why: "sent less than 30 min ago — its result is not in yet" };
  if (h === "repeated") return { code: "repeated", why: "sent twice in the last day and still MISSING — a person reads it, no third send" };
  return { code: "ok", why: h === "never" ? "never sent" : "sent before, still MISSING — once more" };
}
/** After a send: the step row exists now and is not failed ⇒ cleared; failed ⇒ a person; still absent ⇒ still missing. */
export function verifyMatrixStep(r: PiRow | null, label: string): WalkVerify {
  if (!r || r.verdict === "unknown" || r.verdict === "fetch_error" || !r.allSteps)
    return { verdict: "unknown", why: "Onboarding summary not read after the write — UNKNOWN, re-check" };
  const want = canonStep(label);
  const rows = r.allSteps.filter(x => canonStep(x.stepName) === want);
  if (rows.some(x => failRe.test(String(x.status ?? "")))) return { verdict: "failed_now", why: `${label} FAILED after the send — a person reads its error` };
  if (rows.length) return { verdict: "cleared", why: `${label} has a row on the Onboarding tab now (${String(rows[0].status ?? "no status")})` };
  return { verdict: "still_missing", why: `${label} sent; still no row on the Onboarding tab — re-check later` };
}

// ── RE-RUN TEST on the Onboarding Trigger Tests page (2026-12-16) ──
/** After a test trigger from Today, the card waits this long for a newer test result before it is offered again. */
export const TEST_TRIGGER_WAIT_HOURS = Number(process.env.FIX_QUEUE_TEST_TRIGGER_WAIT_HOURS) || 72;
/**
 * Is a RE-RUN TEST due a trigger from Today? Not when a hub trigger is on record that is newer than the last test
 * result and younger than TEST_TRIGGER_WAIT_HOURS (the test is running or its result is not read yet).
 * @param lastTrigger ISO of the newest hub test trigger ("" none) · @param testAt ISO of the last test result ("" none)
 */
export function rerunTestDue(lastTrigger: string, testAt: string, now = Date.now()): { due: boolean; why: string } {
  const t = Date.parse(lastTrigger), f = Date.parse(testAt);
  if (lastTrigger && !Number.isFinite(t)) return { due: false, why: "last test trigger time unreadable — UNKNOWN, not offered" };
  if (!Number.isFinite(t)) return { due: true, why: "no test trigger from Today on record" };
  if (Number.isFinite(f) && f > t) return { due: true, why: `a newer test result (${testAt.slice(0, 10)}) came after the last trigger (${lastTrigger.slice(0, 10)})` };
  if (now - t < TEST_TRIGGER_WAIT_HOURS * 3_600_000)
    return { due: false, why: `test triggered from Today ${lastTrigger.slice(0, 16).replace("T", " ")} UTC — waiting for a newer test result` };
  return { due: true, why: `test triggered ${lastTrigger.slice(0, 10)}, no newer result after ${TEST_TRIGGER_WAIT_HOURS}h — trigger again` };
}
/**
 * RE-RUN TEST's state rule (2026-12-17, item 5: not only Bug Fixing). The verdict is still bugFixAction's RE-RUN TEST
 * (no test yet, or a fix after the failing test); this only says where a re-run may go: any state but the two Blocked
 * ones (their answer is the '… - Action' sheet) — the guardrail's band check still applies at the send.
 * Blank ⇒ UNKNOWN, never sent.
 */
export function rerunTestStateGate(state: string): { ok: true } | { ok: false; code: "unread" | "moved"; why: string } {
  const st = String(state ?? "").trim();
  if (!st) return { ok: false, code: "unread", why: "state unread — UNKNOWN, nothing sent" };
  if (/^blocked\s*on\s*(safety|merchant)$/i.test(st)) return { ok: false, code: "moved", why: `the merchant is ${st} now — its answer is the '${st} - Action' sheet, not a test` };
  return { ok: true };
}
/** After a test trigger: a test result newer than the send clears it; otherwise it is still running (or not read yet). */
export function verifyTestTrigger(testAt: string, testStatus: string, sentAt: string): WalkVerify {
  const f = Date.parse(testAt), s = Date.parse(sentAt);
  if (!Number.isFinite(s)) return { verdict: "unknown", why: "Send time unreadable — UNKNOWN, re-check" };
  if (Number.isFinite(f) && f >= s)
    return /pass/i.test(testStatus) ? { verdict: "cleared", why: `Test passed (${testAt.slice(0, 16).replace("T", " ")} UTC)` }
      : { verdict: "failed_now", why: `Test ran again and ${testStatus || "did not pass"} (${testAt.slice(0, 16).replace("T", " ")} UTC) — Bug Fixing decides the next step` };
  // Not STILL MISSING (2026-12-17 test report: it read as a failed retrigger and raised a false escalation).
  return { verdict: "pending_result", why: "Test triggered — the result shows after it runs and the next index run reads it; this card stays off Today until then" };
}

/** What the merchant's Discussion says about a test run, read fresh after a Trigger Tests click. */
export interface TestDiscussion { status: string; finishedAt: string; triggeredAt: string }
/**
 * After Trigger Tests, the Discussion is the only answer (2026-12-28, ops: "after trigger the tests, only succeed or
 * unsucceed. only way to check is MerchantPortal discussion to see, if test failed again or pass it"). A "Tests finished" after
 * the click ⇒ PASSED / FAILED · a test trigger after the click ⇒ it reached the portal, the result is not in yet · neither ⇒
 * not seen (check the portal before sending again) · Discussion unread ⇒ UNKNOWN. `reached` = the click reached the portal.
 */
export function verifyTestFromDiscussion(disc: TestDiscussion | null | undefined, sentAt: string): WalkVerify & { reached: boolean } {
  const s = Date.parse(sentAt);
  if (!disc) return { verdict: "unknown", why: "Discussion not read — UNKNOWN, re-check", reached: false };
  if (!Number.isFinite(s)) return { verdict: "unknown", why: "Send time unreadable — UNKNOWN, re-check", reached: false };
  const since = (t: string) => Number.isFinite(Date.parse(t)) && Date.parse(t) >= s - 60_000;
  const hhmm = (t: string) => t.slice(0, 16).replace("T", " ");
  if (since(disc.finishedAt))
    return /pass/i.test(disc.status)
      ? { verdict: "cleared", why: `PASSED — Discussion: Tests finished ${hhmm(disc.finishedAt)} UTC`, revealed: "pass", reached: true }
      : { verdict: "failed_now", why: `FAILED again — Discussion: Tests finished ${hhmm(disc.finishedAt)} UTC (${disc.status || "not passed"}) — Bug Fixing decides the next step`, revealed: disc.status || "fail", reached: true };
  if (since(disc.triggeredAt))
    return { verdict: "pending_result", why: `Tests triggered ${hhmm(disc.triggeredAt)} UTC (Discussion) — waiting for the result; re-check later`, reached: true };
  return { verdict: "unknown", why: "The Discussion shows no test trigger since the click — check the portal before sending again", reached: false };
}

/**
 * FIRST TEST (2026-12-17): green on every readiness signal, never tested → the Trigger Tests page. ONE rule for the card
 * (buildFixQueue) and the send (fireManual), so the card is never offered for a merchant the send would refuse.
 * State blank ⇒ UNKNOWN (never offered) · Blocked / Bug Fixing ⇒ not a first test (Bug Fixing has RE-RUN TEST) · a verdict
 * on record ⇒ tested · a trigger still waiting for its result (the shared `test_trigger` ledger, 72h) ⇒ waiting.
 */
export type FirstTestCode = "ok" | "unread" | "moved" | "tested" | "waiting";
export function firstTestGate(state: string, testStatus: string | undefined, lastTrigger: string, testAt: string,
  now = Date.now()): { code: FirstTestCode; why: string } {
  const st = String(state ?? "").trim();
  if (!st || st === "(none)") return { code: "unread", why: "state unread — UNKNOWN, nothing sent" };
  if (/^blocked\s*on\b|^bug\s*fixing$/i.test(st)) return { code: "moved", why: `the merchant is ${st} — not a first test (Bug Fixing has RE-RUN TEST)` };
  if (testStatus === "pass" || testStatus === "fail") return { code: "tested", why: `the test already reads ${testStatus}` };
  const due = rerunTestDue(lastTrigger, testAt, now);
  return due.due ? { code: "ok", why: due.why } : { code: "waiting", why: due.why };
}

/** An automation switch from the environment: on unless set to off / 0 / false / no (2026-12-17). */
export const autoFlagOn = (v: string | undefined): boolean => !/^(off|0|false|no)$/i.test(String(v ?? "").trim());

/** The storefront checks an index run starts by itself, in this order (2026-12-17). READ ONLY: each only fills the probe
 *  maps Today reads. JS Unknown is left out when the index run's own tick box already checked it. */
export const AUTO_SWEEP_STEPS = ["Store suspects (webhooks · failed steps)", "JS Unknown", "Closed* Blocked on Safety"] as const;
export type AutoSweepStep = typeof AUTO_SWEEP_STEPS[number];
export const autoSweepSteps = (jsuDoneByIndex: boolean): AutoSweepStep[] =>
  AUTO_SWEEP_STEPS.filter(s => !(s === "JS Unknown" && jsuDoneByIndex));

/** The DONE check a walk re-check starts by itself (2026-12-17): only the merchants it CLEARED, at most `max`; skipped —
 *  with the reason — when switched off or when a send is waiting in the queue (it never delays a send). */
export function autoDoneTargets(rows: { adID: string; verify?: { verdict?: string } }[], queued: number, on: boolean,
  max = 200): { ids: string[]; skip: string } {
  const ids = [...new Set(rows.filter(r => r.verify?.verdict === "cleared").map(r => r.adID))];
  if (!ids.length) return { ids: [], skip: "nothing cleared" };
  if (!on) return { ids: [], skip: "switched off (FIX_QUEUE_AUTO_DONE=off)" };
  if (queued > 0) return { ids: [], skip: `${queued} send(s) waiting in the queue — run DONE from Today` };
  return { ids: ids.slice(0, max), skip: "" };
}

/** The Blocked on Safety safety re-run comes back after this many days (ops, 2026-12-15). */
export const SAFETY_RERUN_DAYS = Number(process.env.FIX_QUEUE_SAFETY_RERUN_DAYS) || 30;
const DAY_MS = 86_400_000;
/** The verdict the 2026-12-15 re-run answered first (its sheet answer is pre-onboarding; the re-run comes first). */
export const SITESCRAPE_RE = /^sitescrapefailed$/i;
/** Every verdict a Blocked on Safety safety re-run may be sent for (blank = Not Run on a read payload). Which of them
 *  is due is the Blocked on Safety sheet's call — `bosRerunReason` — never this list alone. */
export const BOS_RERUN_VERDICT_RE = /^(sitescrapefailed|inconclusive|skipnoproducts|closed(unavailable|password|other))?$/i;
/** A verdict as the card names it: blank is "Not Run". */
export const safetyLabel = (sf: string) => String(sf ?? "").trim() || "Not Run";
/**
 * Does this Blocked on Safety row get the safety re-run card? (2026-12-17, item 4.) The SHEET decides
 * (`safetyBlockAction`, safety-block.ts) — this only reads its answer, so the two can never disagree:
 *  · SitescrapeFailed — the 2026-12-15 rule (re-run before pre-onboarding)
 *  · `safety_rerun` — Closed* the browser found UP · Inconclusive · SkipNoProducts with products ingested
 *  · `safety_not_run` — a blank verdict on a READ payload (unread is UNKNOWN on the sheet, never Not Run)
 * Returns the verdict the card re-runs, or null.
 */
export function bosRerunReason(safety: string, sheetAction: string): string | null {
  const sf = String(safety ?? "").trim();
  if (SITESCRAPE_RE.test(sf)) return "SitescrapeFailed";
  if (sheetAction === "safety_not_run" && !sf) return "Not Run";
  if (sheetAction === "safety_rerun" && BOS_RERUN_VERDICT_RE.test(sf)) return safetyLabel(sf);
  return null;
}
export const isBlockedOnSafety = (st: string) => /^blocked\s*on\s*safety$/i.test(String(st ?? "").trim());
export const isBlockedOnMerchantState = (st: string) => /^blocked\s*on\s*merchant$/i.test(String(st ?? "").trim());

/**
 * Is a Blocked on Safety merchant due its safety re-run? Only SitescrapeFailed, and only when the last
 * safety retrigger (ledger, either tool) is older than SAFETY_RERUN_DAYS — or there is none.
 * @param lastTrigger ISO of the newest safety retrigger; "" = none on record
 */
export function bosSafetyRerunDue(state: string, safety: string, lastTrigger: string, now = Date.now(),
                                  /** The portal's own SafetyCheckAt — a check run by anyone, not only by the hub. */
                                  lastCheckedAt = ""): { due: boolean; why: string; hiddenUntil?: string } {
  if (!isBlockedOnSafety(state)) return { due: false, why: "not Blocked on Safety" };
  if (!BOS_RERUN_VERDICT_RE.test(String(safety ?? "").trim())) return { due: false, why: `verdict ${safety || "(blank)"} — not one the safety re-run answers` };
  const label = safetyLabel(safety);
  const t = Date.parse(lastTrigger), c = Date.parse(lastCheckedAt);
  if (lastTrigger && !Number.isFinite(t)) return { due: false, why: "last safety retrigger time unreadable — UNKNOWN, not offered" };
  if (lastCheckedAt && !Number.isFinite(c)) return { due: false, why: "the portal's last safety check time is unreadable — UNKNOWN, not offered" };
  // The 30 days run from the LATER of our own re-run and the portal's last check (ops 2026-12-15: all 41
  // SitescrapeFailed merchants were checked on Dec 10 — a re-run 5 days later is not the 30-day re-run).
  const last = Math.max(Number.isFinite(t) ? t : -Infinity, Number.isFinite(c) ? c : -Infinity);
  const src = last === t ? "safety check re-run" : "safety check ran (portal)";
  const day = Number.isFinite(last) ? new Date(last).toISOString().slice(0, 10) : "";
  if (Number.isFinite(last) && now - last < SAFETY_RERUN_DAYS * DAY_MS) {
    const until = new Date(last + SAFETY_RERUN_DAYS * DAY_MS).toISOString();
    return { due: false, why: `${src} ${day} — hidden until ${until.slice(0, 10)}`, hiddenUntil: until };
  }
  return { due: true, why: Number.isFinite(last)
    ? `${label} — last ${src} ${day}, over ${SAFETY_RERUN_DAYS} days ago`
    : label === "SitescrapeFailed" ? "SitescrapeFailed — the safety check could not scrape the storefront; no check time on record"
    : `${label} — no safety check time on record` };
}

// ── Password-protected storefronts (2026-12-28, ops) ──
/** The safety check on a password-protected storefront comes back after this many days. */
export const PASSWORD_SAFETY_DAYS = Number(process.env.FIX_QUEUE_PASSWORD_SAFETY_DAYS) || 14;
/** The storefront check's own answer for a password page (site-verdict.ts: password form · /password URL · template-password). */
export const PASSWORD_PROTECTED_RE = /\bpassword protected\b/i;
export const isPasswordProtected = (browserWhy: string) => PASSWORD_PROTECTED_RE.test(String(browserWhy ?? ""));

/**
 * Is a password-protected storefront due its safety check? The PASSWORD_SAFETY_DAYS run from the LATER of our own
 * safety retrigger (ledger `safety`, either tool) and the portal's SafetyCheckAt — a check run by anyone counts.
 * An unreadable time is UNKNOWN: not offered (§0).
 */
export function passwordSafetyDue(lastTrigger: string, lastCheckedAt: string, now = Date.now()): { due: boolean; why: string; hiddenUntil?: string } {
  const t = Date.parse(lastTrigger), c = Date.parse(lastCheckedAt);
  if (lastTrigger && !Number.isFinite(t)) return { due: false, why: "last safety retrigger time unreadable — UNKNOWN, not offered" };
  if (lastCheckedAt && !Number.isFinite(c)) return { due: false, why: "the portal's last safety check time is unreadable — UNKNOWN, not offered" };
  const last = Math.max(Number.isFinite(t) ? t : -Infinity, Number.isFinite(c) ? c : -Infinity);
  const src = last === t ? "safety check re-run" : "safety check ran (portal)";
  const day = Number.isFinite(last) ? new Date(last).toISOString().slice(0, 10) : "";
  if (Number.isFinite(last) && now - last < PASSWORD_SAFETY_DAYS * DAY_MS) {
    const until = new Date(last + PASSWORD_SAFETY_DAYS * DAY_MS).toISOString();
    return { due: false, why: `${src} ${day} — next one ${until.slice(0, 10)}`, hiddenUntil: until };
  }
  return { due: true, why: Number.isFinite(last)
    ? `password-protected storefront — last ${src} ${day}, over ${PASSWORD_SAFETY_DAYS} days ago`
    : "password-protected storefront — no safety check time on record" };
}

/** THE decision at the send, on a FRESH Readiness read: still due (its SafetyCheckAt + our ledger)? */
export function passwordSafetyGate(rd: unknown | null, lastTrigger: string, now = Date.now()): ManualGate {
  const r = rd && typeof rd === "object" && !Array.isArray(rd) ? rd as Record<string, unknown> : null;
  if (!r) return { allow: false, code: "unread", why: "Readiness could not be read — UNKNOWN, nothing sent" };
  const d = passwordSafetyDue(lastTrigger, String(r.safetyCheckAt ?? ""), now);
  if (!d.due) return { allow: false, code: /UNKNOWN/.test(d.why) ? "unread" : "rerun_cooldown", why: d.why };
  return { allow: true, code: "ok", why: d.why };
}

/** After the send: a safety check time at or after the send = it ran (the verdict is shown, nothing else is sent). */
export function verifyPasswordSafety(rd: unknown | null, sentAt: string): WalkVerify {
  const r = rd && typeof rd === "object" && !Array.isArray(rd) ? rd as Record<string, unknown> : null;
  if (!r) return { verdict: "unknown", why: "Readiness not read after the write — UNKNOWN, re-check" };
  const at = Date.parse(String(r.safetyCheckAt ?? "")), sent = Date.parse(sentAt);
  const sf = safetyLabel(String(r.safetyCheckStatus ?? ""));
  if (Number.isFinite(at) && Number.isFinite(sent) && at >= sent)
    return { verdict: "cleared", why: `The safety check ran: ${sf} — the next one in ${PASSWORD_SAFETY_DAYS} days`, revealed: sf };
  return { verdict: "still_missing", why: "The safety check has not reported a new result yet — re-check later" };
}

export type ManualCode = "ok" | "unread" | "not_blocked_on_safety" | "verdict_changed" | "rerun_cooldown";
export interface ManualGate { allow: boolean; code: ManualCode; why: string }

/**
 * THE decision at the send, on a FRESH Readiness read. The state is the loaded dataset's (a merchant
 * moved since is caught by the verdict: a re-run sets a new verdict).
 * @param rd    the Readiness payload; null = not read
 */
export function bosSafetyRerunGate(rd: unknown | null, state: string, lastTrigger: string, now = Date.now(),
  /** The verdict the card was built for (`bosRerunReason`); the fresh read must still say it. */
  expected = "SitescrapeFailed"): ManualGate {
  const r = rd && typeof rd === "object" && !Array.isArray(rd) ? rd as Record<string, unknown> : null;
  if (!r) return { allow: false, code: "unread", why: "Readiness could not be read — UNKNOWN, nothing sent" };
  if (!isBlockedOnSafety(state)) return { allow: false, code: "not_blocked_on_safety", why: `State is ${state || "(blank)"} now — this re-run is for Blocked on Safety only` };
  const sf = String(r.safetyCheckStatus ?? "").trim();
  if (safetyLabel(sf).toLowerCase() !== safetyLabel(expected).toLowerCase() || !BOS_RERUN_VERDICT_RE.test(sf))
    return { allow: false, code: "verdict_changed", why: `The safety verdict is ${safetyLabel(sf)} now, not ${safetyLabel(expected)} as on the card — rebuild the queue` };
  const d = bosSafetyRerunDue(state, sf, lastTrigger, now, String(r.safetyCheckAt ?? "").trim());
  if (!d.due) return { allow: false, code: "rerun_cooldown", why: d.why };
  return { allow: true, code: "ok", why: d.why };
}

/** The ingestion keys the 404 path watches (the portal's step names vary). */
const INGEST_STEP_RE = /^product\s*ingestion$|^productingestion$/i;

/**
 * After Product Ingestion on a webhook-404 store: the LATEST onboarding status, for a person to read.
 * `r` = the PiRow after a fresh summary read; null = not re-read.
 */
export function verifyIngestAfter404(r: PiRow | null): WalkVerify {
  if (!r || r.verdict === "unknown" || r.verdict === "fetch_error")
    return { verdict: "unknown", why: "Onboarding summary not read after the write — UNKNOWN, re-check" };
  const latest = [r.statusLabel, r.onboardingStatusDetail, r.errorDetails].filter(Boolean).join(" · ") || "(no status text)";
  const failed = (r.failedSteps ?? []).find(s => INGEST_STEP_RE.test(String(s.stepName).replace(/\s+/g, "")) || INGEST_STEP_RE.test(String(s.stepName)));
  if (failed) {
    // A run that SHOWS its reason did its job (2026-12-28, ops: "It should be success and reason appeared"): the reason and
    // what happens next. No error text ⇒ still FAILED NOW, a person reads it.
    const msg = String(failed.errorMessage ?? "").trim();
    if (!msg) return { verdict: "failed_now", why: `Product Ingestion FAILED with no error text · latest onboarding status: ${latest} — a person reviews it` };
    const own = failedStepOwner(String(failed.stepName), msg);
    const next = own.side === "store" ? "next: the storefront is checked in the browser — down ⇒ Store Unavailable" + (STORE_DATA_RE.test(msg) ? ", up ⇒ Blocked on Merchant" : ", up ⇒ a person reads the error")
      : own.side === "merchant" ? "next: Blocked on Merchant (on Today after the next pull)"
      : own.side === "ours" ? `next: its owner — Ours (${own.label})`
      : "next: a person reads it — no rule names whose it is";
    return { verdict: "cleared", why: `Product Ingestion ran and showed the reason: ${msg.slice(0, 200)} — ${next}`, revealed: msg.slice(0, 200) };
  }
  if ((r.missingRequired ?? []).some(s => INGEST_STEP_RE.test(s.replace(/\s+/g, ""))))
    return { verdict: "still_missing", why: `Product Ingestion still not on the Onboarding tab — it can take a while · latest onboarding status: ${latest} — re-check, then a person reviews it` };
  return { verdict: "cleared", why: `Product Ingestion ran · latest onboarding status: ${latest} — a person reviews it before anything else is sent`, revealed: latest };
}

// ── Retry once, then escalate (ops, 2026-12-15) ────────────────────────────────

/** A failed step whose error wording no rule classifies (Error Catalog "REVIEW — unclassified"). */
export interface UnclassifiedError { step: string; error: string }
/** The merchant's verified failed steps that no ownership rule matches. JSON parser traces are their own bucket, not these. */
export function unclassifiedErrorsOf(r: PiRow | undefined): UnclassifiedError[] {
  return verifiedFailedSteps(r)
    // Enrichment failures have their own routing (Stage 2 / stale / STAGE FAILED → the Enrichment team).
    .filter(s => !/enrich/i.test(String(s.stepName ?? "")))
    .filter(s => classifyIngestError(s.stepName, String(s.errorMessage ?? "")).verdict === "REVIEW")
    // ONE rule with the failed-step routing (2026-12-17, §5): a wording failedStepOwner names (shop may be gone, ours,
    // merchant-side, no text / JSON) has its own card — never also an "unclassified" Metadata Update.
    .filter(s => failedStepOwner(s.stepName, String(s.errorMessage ?? "")).side === "unclassified")
    .map(s => ({ step: s.stepName, error: String(s.errorMessage ?? "").replace(/\s+/g, " ").trim().slice(0, 200) }));
}

/**
 * Unclassified error / stale enrichment: retrigger ONCE, and when the retrigger is already on record and
 * the problem is still there, escalate — never a second retrigger.
 * @param triggered how many times the step was retriggered (ledger); null = history unread → UNKNOWN, neither
 * @param portalSkipped the portal discarded an earlier trigger (Enrichment "already_triggered" skip) — counts as tried
 */
export type RetryRoute = "retrigger" | "escalate" | "unknown";
/**
 * The stale-enrichment card's route — the SAME count and the same Completed refusal as the send (fix-walk.ts
 * fireManual + the guardrail), so the card never offers a send that will be refused (2026-12-19 live: 5 of 5 refused).
 * @param manualTriggers the Discussion's hand-fired triggers; undefined = Discussion unread ⇒ UNKNOWN (not offered)
 * @param hubCount Enrichment retriggers in the hub's ledger
 * @param completed the Onboarding tab's Enrichment step reads Completed ⇒ the Enrichment team (config reset)
 */
export function enrichStaleRoute(manualTriggers: readonly { step?: string }[] | undefined, hubCount: number, skipped: boolean, completed: boolean): RetryRoute {
  if (completed) return "escalate";
  if (manualTriggers === undefined) return retryOnceRoute(null, skipped);
  const disc = manualTriggers.filter(m => /^enrichment/.test(String(m.step ?? "").toLowerCase().replace(/[^a-z0-9]/g, ""))).length;
  return retryOnceRoute(hubCount + disc, skipped);
}
export function retryOnceRoute(triggered: number | null, portalSkipped = false): RetryRoute {
  if (portalSkipped) return "escalate";
  if (triggered === null || !Number.isFinite(triggered)) return "unknown";
  return triggered > 0 ? "escalate" : "retrigger";
}

const STEP_CANON = (x: string) => String(x ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
const stepOf = (r: PiRow, re: RegExp) => (r.allSteps ?? []).filter(s => re.test(STEP_CANON(s.stepName)));
const METADATA_RE = /^metadataupdate$/;
const ENRICH_RE = /^enrichment(pipeline)?$/;

/**
 * Product Ingestion was triggered before (the hub ledger count, or a hand trigger in the Discussion) and the
 * Onboarding tab shows it FAILED now (ops, 2026-12-16): a person reads the error — no second send.
 */
export function ingestFailedAfterTrigger(r: PiRow, ledgerCount: number): boolean {
  const disc = (r.manualTriggers ?? []).some(m => /^productingestion$/.test(STEP_CANON(m.step)));
  if (!ledgerCount && !disc) return false;
  const PI = /^productingestion$/;
  return (r.failedSteps ?? []).some(s => PI.test(STEP_CANON(s.stepName)))
      || stepOf(r, PI).some(s => /fail/i.test(String(s.status ?? "")));
}

/**
 * Metadata Update is not once-only (ops, 2026-12-16): only VectorIndex and Enrichment keep "already tried".
 * Sent less than RESULT_WAIT_HOURS ago                    ⇒ "awaiting" (its result is not in yet)
 * Sent before and the Metadata Update step is FAILED now ⇒ "escalate" (Needs your review, no retry)
 * Never sent, or sent earlier and not failed              ⇒ "retrigger"
 * @param triggered ledger + Discussion count; null = unread → "unknown"
 * @param last newest send time ("" when none on record)
 */
export type MetadataRoute = RetryRoute | "awaiting";
export function metadataRoute(r: PiRow, triggered: number | null, last: string, now = Date.now()): MetadataRoute {
  if (triggered === null || !Number.isFinite(triggered)) return "unknown";
  if (triggered === 0) return "retrigger";
  const t = Date.parse(last);
  if (!Number.isFinite(t) || now - t < RESULT_WAIT_HOURS * 3600_000) return "awaiting";
  if (stepOf(r, METADATA_RE).some(s => /fail/i.test(String(s.status ?? "")))) return "escalate";
  return "retrigger";
}

/** After the Metadata Update retrigger: is any unclassified error still on the Onboarding tab? */
export function verifyMetadataRetry(r: PiRow | null, sentAt = ""): WalkVerify {
  if (!r || r.verdict === "unknown" || r.verdict === "fetch_error")
    return { verdict: "unknown", why: "Onboarding summary not read after the write — UNKNOWN, re-check" };
  const steps = stepOf(r, METADATA_RE);
  const sent = Date.parse(sentAt);
  // 2026-12-19 (live): the re-check ran ~3 min after the send, read the OLD error and listed 4 merchants for
  // escalation. A step that has not run since the send says nothing yet: the result comes later (Today's own
  // Metadata Update rule — awaiting the result, then a person if it FAILED) — never an escalation now.
  const ranSince = (s: { startAt?: string; endAt?: string }) => Math.max(Date.parse(s.startAt || ""), Date.parse(s.endAt || "")) > sent;
  if (Number.isFinite(sent) && !steps.some(ranSince))
    return { verdict: "pending_result", why: `Metadata Update sent ${sentAt.slice(11, 16)} UTC — the step has not run since; Today re-reads it after the result wait (no escalation yet)` };
  const md = steps.find(s => /fail/i.test(String(s.status ?? "")) && (!Number.isFinite(sent) || ranSince(s)));
  if (md) return { verdict: "failed_now", why: `Metadata Update FAILED: ${String(md.errorMessage || "(no message)").slice(0, 200)} — escalate by platform owner` };
  const left = unclassifiedErrorsOf(r);
  if (left.length) return { verdict: "still_missing", why: `Still unclassified after Metadata Update: ${left[0].step} — ${left[0].error} — escalate by platform owner` };
  return { verdict: "cleared", why: "No unclassified error left on the Onboarding tab after Metadata Update" };
}

/** After the Enrichment retrigger: Skipped (discarded) or failed is the enrichment team's; Completed clears. */
/** What each Discussion skip reason means for the next step (2026-12-28, ops: "reason code need to be more information"). */
export const ENRICH_SKIP_MEANING: Record<string, string> = {
  already_triggered: "the pipeline DISCARDED this retrigger (one is already on record) — another retrigger is discarded the same way; reset the enrichment config or contact the Enrichment team",
  not_live: "the merchant is not live — Shipped / Flighting: Enrichment with the skip-live-check box; below Live it is by design",
  enrichment_already_in_summary: "enrichment is already in the summary — nothing to re-run; if the tab still says otherwise, the Enrichment team reads it",
  woocommerce_zero_publish: "the WooCommerce store publishes 0% — enrichment is not run while nothing is published; NO ACTION (Enrichment Missing is expected)",
};
/**
 * Skip reasons that END the matter: the pipeline answered and nothing is requested of us (2026-12-29, ops: after an
 * Enrichment send on a Bug Fixing merchant the Discussion answered "Enrichment was skipped (reason: woocommerce_zero_publish)"
 * — "since this is 0% meaning no action requested"). The newest skip carrying one makes Enrichment Missing expected.
 */
export const NO_ACTION_SKIP_REASONS: readonly string[] = ["woocommerce_zero_publish"];
export const isNoActionSkip = (reason: string | undefined | null): boolean =>
  NO_ACTION_SKIP_REASONS.includes(String(reason ?? "").trim().toLowerCase());
/** The newest Discussion skip, when it ends the matter (`isNoActionSkip`); undefined otherwise / unread. */
export function noActionSkipOf(skips: readonly { reason: string; ts: string; text: string }[] | null | undefined):
  { reason: string; ts: string; text: string } | undefined {
  const dated = (skips ?? []).filter(s => Number.isFinite(Date.parse(s.ts || "")));
  const newest = dated.sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts))[0];
  return newest && isNoActionSkip(newest.reason) ? newest : undefined;
}
/** "Enrichment skipped (reason: woocommerce_zero_publish) 2026-12-29 11:07 — <meaning>" — the sentence every surface prints. */
export const noActionSkipLabel = (s: { reason: string; ts: string }): string =>
  `Enrichment skipped (reason: ${s.reason}) ${s.ts.slice(0, 16).replace("T", " ")} — ${ENRICH_SKIP_MEANING[s.reason] ?? "no action"}`;
/** The Discussion's own skip entries AFTER a send (the pipeline answers within seconds). undefined = Discussion not read. */
export function skipsAfter(skips: { reason: string; ts: string; text: string }[] | null | undefined, sentAt: string) {
  if (!skips) return undefined;
  const t = Date.parse(sentAt);
  return skips.filter(s => Number.isFinite(Date.parse(s.ts)) && Number.isFinite(t) && Date.parse(s.ts) >= t - 60_000);
}
export function verifyEnrichRetry(r: PiRow | null,
  /** The Discussion's skip entries since the send (`skipsAfter`); undefined = not read — the tab alone answers. */
  skipsSince?: { reason: string; ts: string; text: string }[]): WalkVerify {
  // The pipeline's own answer outranks the tab: a retrigger it skipped never ran (2026-12-28, live: poke-jeux read
  // "Enrichment InProgress" while the Discussion said "Enrichment was skipped (reason: already_triggered)" at 11:56).
  const sk = skipsSince?.[0];
  if (sk && isNoActionSkip(sk.reason))
    return { verdict: "no_action", why: `Discussion ${sk.ts.slice(0, 16).replace("T", " ")}: "${sk.text.replace(/\s+/g, " ").trim().slice(0, 120)}" — ${ENRICH_SKIP_MEANING[sk.reason]}`, revealed: sk.reason };
  if (sk) {
    const meaning = ENRICH_SKIP_MEANING[sk.reason] ?? "no rule names what this reason means — a person reads it";
    return { verdict: "failed_now", why: `Discussion ${sk.ts.slice(0, 16).replace("T", " ")}: "${sk.text.replace(/\s+/g, " ").trim().slice(0, 120)}" — ${meaning}`, revealed: sk.reason };
  }
  if (!r || r.verdict === "unknown" || r.verdict === "fetch_error")
    return { verdict: "unknown", why: "Onboarding summary not read after the write — UNKNOWN, re-check" };
  const st = stepOf(r, ENRICH_RE);
  if (!st.length) return { verdict: "unknown", why: "No Enrichment step on the Onboarding tab — UNKNOWN, re-check" };
  const status = st.map(s => String(s.status ?? "")).join(", ");
  if (st.some(s => /skip/i.test(String(s.status ?? "")))) return { verdict: "failed_now", why: `Enrichment was SKIPPED (${status}) — the retrigger was discarded; contact the Enrichment team` };
  if (st.some(s => /fail/i.test(String(s.status ?? "")))) return { verdict: "failed_now", why: `Enrichment FAILED (${status}) — contact the Enrichment team` };
  if (st.every(s => /^(completed|success)$/i.test(String(s.status ?? "").trim()))) return { verdict: "cleared", why: `Enrichment ${status}` };
  return { verdict: "still_missing", why: `Enrichment ${status || "(no status)"} — not done yet${skipsSince === undefined ? " (Discussion not read — a skip reason would not show here)" : " · no skip in the Discussion since the send"}; if it does not finish, contact the Enrichment team` };
}

// ── Status moves decided here ──────────────────────────────────────────────────

/** Real Unsafe (§7e) per state: what Today does with it. */
export type RealUnsafeTodo = "drop" | "move_bos" | "review_move_bos" | "review_js_unknown" | "review";
export const isUninstalledState = (st: string) => /^(merchant\s*)?uninstalled$/i.test(String(st ?? "").trim());
/**
 * @param js `portalJsFlag()` — "true" | "false" | ""
 * Uninstalled: off the lists. Blocked on Merchant + JS enabled OR disabled: move to Blocked on Safety (the
 * block it belongs in; JS disabled joined 2026-12-16, ops). JS blank: UNKNOWN — never a move, a person reviews.
 * Pending / Pending Analysis (2026-12-16, ops): move to Blocked on Safety whatever the JS flag — Pending
 * comes from an uninstall and a reinstall, not an ATS review, so an Unsafe verdict with no override is real.
 * Processing · Merchant Testing · Waitlisted · Bug Fixing (2026-12-16, ops): nothing is sent, and the move to
 * Blocked on Safety is offered UNTICKED — a person reviews each one first.
 * Any other state: listed for a person (ops gave no move for those).
 */
export function realUnsafeTodo(state: string, js: string): RealUnsafeTodo {
  if (isUninstalledState(state)) return "drop";
  if (isBlockedOnMerchantState(state)) return js === "true" || js === "false" ? "move_bos" : "review_js_unknown";
  if (isPendingState(state)) return "move_bos";
  if (isUnsafeReviewState(state)) return "review_move_bos";
  return "review";
}

/** States a merchant-side move never leaves from: already blocked, gone, or the store's own state. */
const NO_MS_MOVE_RE = /^(blocked\s*on\s*(merchant|safety)|store\s*unavailable|(merchant\s*)?uninstalled)$/i;
/**
 * A DETERMINED merchant-side blocker (§1) outside the two Blocked states → move to Blocked on Merchant.
 * Store-existence kinds are the storefront probe's (→ Store Unavailable), never this move.
 * @returns null when no move; `confirm` = P1 (live) starts unticked.
 */
export function merchantSideMove(state: string, mb: { kind: string; label: string; determined: boolean } | undefined,
                                 storeKind: boolean, pri: number | null): { confirm: boolean; why: string } | null {
  if (!mb || !mb.determined || storeKind) return null;
  if (!state.trim() || NO_MS_MOVE_RE.test(state.trim())) return null;
  return { confirm: pri === 1, why: `Merchant-side: ${mb.label}${pri === 1 ? " — a LIVE merchant: confirm first" : ""}` };
}

/**
 * A failed step's Today answer, from its owner verdict (failedStepOwner).
 *   move     merchant-side → Blocked on Merchant (merchantSideMove's states; a LIVE merchant starts unticked)
 *   notice   ours / store / review → its person card; ours is also an escalation candidate
 *   none     unclassified — today's rule: one Metadata Update, then the platform owner (unclassifiedErrorsOf)
 */
/** The move card's source for a merchant-side failed step (its own card on Today, apart from Merchant-Side ingestion). */
export const FAILED_MS_SOURCE = "Failed step (merchant-side)";
export function failedStepTodo(state: string, side: string, label: string, pri: number | null):
    { kind: "move"; confirm: boolean; why: string } | { kind: "notice"; card: NoticeCard } | { kind: "none" } {
  if (side === "merchant") {
    const mv = merchantSideMove(state, { kind: "failed_step", label, determined: true }, false, pri);
    return mv ? { kind: "move", ...mv } : { kind: "notice", card: "failed_review" };
  }
  if (side === "ours") return { kind: "notice", card: "failed_ours" };
  if (side === "store") return { kind: "notice", card: "failed_store" };
  if (side === "review") return { kind: "notice", card: "failed_review" };
  return { kind: "none" };
}

/** The Store Unavailable move source for a failed step whose error says the shop may be gone (2026-12-17). */
export const FAILED_STORE_SOURCE = "Failed step - shop may be gone";
/**
 * A failed step whose error says the shop may be gone (402 Unavailable Shop · 404 · DNS · token), after the storefront
 * check (2026-12-17, item 7). The browser decides, never the wording (§7d): INACCESSIBLE ⇒ a reviewed Store Unavailable
 * move · ACCESSIBLE ⇒ a person reads the onboarding error (the shop is up) · REVIEW ⇒ by hand · not checked ⇒ the
 * card stays and says so (UNKNOWN).
 */
export function failedStoreRoute(probe: { verdict: string; reason?: string; probedAt?: string } | undefined,
    /** The failed step's error text: "Failed to retrieve store data" on a store that is UP ⇒ Blocked on Merchant (2026-12-28, ops). */
    error = ""):
    { kind: "move"; why: string; at: string } | { kind: "move_bom"; why: string; at: string } | { kind: "notice"; card: "failed_store" | "failed_store_up"; note: string } {
  if (!probe) return { kind: "notice", card: "failed_store", note: "storefront not checked yet — UNKNOWN" };
  const at = String(probe.probedAt ?? "").slice(0, 10);
  if (probe.verdict === "INACCESSIBLE") return { kind: "move", why: probe.reason || "storefront not accessible", at };
  if (probe.verdict === "ACCESSIBLE" && STORE_DATA_RE.test(error))
    return { kind: "move_bom", why: `storefront UP${at ? ` ${at}` : ""} but its store data could not be retrieved — the merchant must act`, at };
  if (probe.verdict === "ACCESSIBLE") return { kind: "notice", card: "failed_store_up", note: `storefront UP${at ? ` ${at}` : ""} — the error is not the shop being gone; read the onboarding status` };
  return { kind: "notice", card: "failed_store", note: `browser: ${probe.verdict}${probe.reason ? ` — ${probe.reason}` : ""} — confirm by hand` };
}

// ── Notices (person cards) ─────────────────────────────────────────────────────

export type NoticeCard =
  | "no_clarity" | "pi_timeout" | "token_store_up" | "jsu_review" | "jsu_escalate" | "real_unsafe_review"
  | "bom_unknown" | "bom_js_unknown" | "block_reverted"
  | "bug_fix_test" | "bug_rerun_test" | "bug_fix_config" | "bug_unknown"
  // 2026-12-15, the export sections NEXT lacked: safety cleared but not progressed (monitoring — ATS re-onboards) ·
  // our failure on a merchant-side row outside Blocked on Merchant · after one retrigger, still unclassified /
  // still stale enrichment (escalated by owner).
  | "safety_cleared" | "ours_also" | "unclassified_escalate" | "enrich_escalate"
  // 2026-12-24 (ops: reset config = "Link + checklist"): a stale enrichment stage a retrigger will not clear — reset the
  // enrichment config by hand (no portal endpoint the hub knows); the checklist card.
  | "enrich_reset"
  // Shipped Not BA / Test Failed JS Off (counts only — no action list): the Script Email the hub ledger has
  // not recorded · the refresh chain's last step, Test Trigger, done on the portal tool page ·
  // Enrichment not Live on Shipped / Flighting: retriggered on the tool page with "skip live check" ticked.
  | "script_email" | "test_trigger" | "enrich_skip_live"
  // 2026-12-16: listed on Today BEFORE the browser check runs, so nothing waits off the board unseen —
  // a webhook 404 / token-unavailable store, and a JS Unknown merchant.
  | "storefront_unchecked" | "jsu_unchecked"
  // 2026-12-16: a step triggered before that FAILED since — no retry, no automated move; Needs your review.
  | "retriggered_failed"
  // 2026-12-16 parity with the export: JSON - Review · NE Safe Onboarded.
  | "json_review" | "ne_safe_onboarded"
  // 2026-12-16: a FAILED step goes by its error — ours → escalate by owner · the shop may be gone → check the
  // storefront · no text / JSON / unnamed cause → a person reads it. Merchant-side is a MOVE, not a notice.
  | "failed_ours" | "failed_store" | "failed_review"
  // 2026-12-17: the shop-may-be-gone failed step after the browser opened it UP — a person reads the onboarding error.
  | "failed_store_up";
export interface FixNoticeRow { adID: string; card: NoticeCard; text: string }

/** Bug Fixing action → its Today card (ops, 2026-12-15). Other actions stay on the worklist / other lanes. */
export function bugFixCard(action: string): NoticeCard | null {
  if (/^FIX TEST/.test(action)) return "bug_fix_test";
  if (/^RE-RUN TEST/.test(action)) return "bug_rerun_test";
  if (/^FIX CONFIG/.test(action)) return "bug_fix_config";
  if (/^UNKNOWN/.test(action)) return "bug_unknown";
  return null;
}

/** The Onboarding tab's own words for a merchant (status + detail + error), "" when nothing was read. */
/** "Enrichment Stage 2 status: NotStarted / Queued / In Progress" listed as a failed step — a status, not an error (2026-12-29:
 *  the JS Unknown card printed "Enrichment Stage 2 status FAILED: Enrichment Stage 2 status: NotStarted"). */
export const isEnrichS2StatusRow = (s: { stepName?: string; errorMessage?: string }): boolean =>
  /enrichment\s*stage\s*2/i.test(String(s.stepName ?? "")) && /not\s*started|queued|in\s*progress/i.test(String(s.errorMessage ?? ""));
export function onboardingMessageOf(r: PiRow | undefined): string {
  if (!r) return "";
  const fails = (r.failedSteps ?? []).slice(0, 2).map(s => isEnrichS2StatusRow(s)
    ? `Enrichment Stage 2: ${String(s.errorMessage || "").replace(/^.*status:\s*/i, "").trim() || "not started"} (a status, not an error)`
    : `${s.stepName} FAILED: ${String(s.errorMessage || "").replace(/\s+/g, " ").slice(0, 140)}`);
  return [r.statusLabel, r.onboardingStatusDetail, ...fails, fails.length ? "" : r.errorDetails].filter(Boolean).join(" · ").slice(0, 400);
}

/**
 * JS Unknown (ops, 2026-12-15): check the real site AND the onboarding message. INACCESSIBLE is the
 * Store Unavailable move (unchanged); anything else is a person's review with both shown.
 * null = not probed yet (the JS Unknown check has not run).
 */
/**
 * JS Unknown + storefront UP: what to do about Enrichment (2026-12-29, ops). Only when Readiness Enrichment is NotStarted /
 * Missing: the Discussion decides — a `not_live` skip on record ⇒ no send (the pipeline will skip it again) · no Enrichment
 * trigger and no skip ⇒ ONE Enrichment retrigger · triggered before (no not_live) ⇒ read its result · Discussion unread ⇒
 * UNKNOWN, nothing sent. Any other Readiness value (Completed, running, Failed) ⇒ none — its own rules answer it.
 */
export type JsuEnrich = { kind: "send" | "not_live" | "triggered" | "unread" | "none"; why: string };
/**
 * Safety cleared, not moving — WHY it stays (2026-12-29, ops: "review specifically if any step is missing and why stay there
 * other than missing enrichment, or with enrichment missing reason code"). Three parts, each UNKNOWN in words when unread:
 *  · the first failed step that is not the Enrichment Stage 2 STATUS row (NotStarted is a status, not an error);
 *  · the MISSING steps other than Enrichment and fleet-wide ones (missingStepsExcludingEnrichment);
 *  · Enrichment: the Readiness status, and when not Completed the Discussion's newest skip reason code.
 * `stays` is the one-phrase answer, first match: failed step · missing steps · Enrichment only · nothing found.
 */
export function safetyClearedReview(r: PiRow | undefined, fleetWide: ReadonlySet<string> = new Set(), platform = "", agentKind = ""):
  { failed: string; missing: string; enrichment: string; stays: string } {
  if (!r) return { failed: "UNKNOWN", missing: "UNKNOWN", enrichment: "UNKNOWN", stays: "not indexed — UNKNOWN" };
  const f = (r.failedSteps ?? []).find(s => !isEnrichS2StatusRow(s));
  const failed = f ? `${f.stepName} FAILED: ${String(f.errorMessage || "no error text").replace(/\s+/g, " ").slice(0, 140)}` : "";
  const miss = missingStepsExcludingEnrichment(stepGaps(r, platform, agentKind), fleetWide);
  const missing = miss === undefined ? "UNKNOWN (step table not read)" : miss.map(g => g.step).join(", ");
  const enr = String(r.readinessEnrichmentStatus ?? "").trim();
  const skips = r.enrichSkips;
  const code = skips === undefined ? "reason code UNKNOWN (Discussion not read)"
    : skips.length ? `reason code ${skips[0].reason}${skips[0].ts ? ` (${String(skips[0].ts).slice(0, 10)})` : ""}`
    : "no skip in the Discussion";
  const enrichment = !enr ? "Enrichment UNKNOWN (Readiness not read)" : /^completed$/i.test(enr) ? "Enrichment Completed" : `Enrichment ${enr} · ${code}`;
  const stays = failed ? `stays on a failed step — ${f!.stepName}`
    : miss === undefined ? "UNKNOWN — the step table was not read"
    : miss.length ? `stays on missing step${miss.length === 1 ? "" : "s"} — ${missing}`
    : enr && !/^completed$/i.test(enr) ? `only Enrichment is not done — ${code}`
    : "nothing missing or failing — the state was never moved (confirm by hand)";
  return { failed, missing: missing || "none besides Enrichment", enrichment, stays };
}
/** A JS flag that says nothing: empty, "(blank)", "blank", "Unknown" (2026-12-29: 5ctvam-wd read "(blank)" and stayed UNKNOWN). */
export const isBlankJsFlag = (js: unknown): boolean => /^\s*\(?\s*(blank|unknown)?\s*\)?\s*$/i.test(String(js ?? ""));
/**
 * FIX TEST (Bug Fixing, test failed with readiness green): what the steps say (2026-12-29, ops: "I need what steps is missing in
 * these lists, or everything green but test failed"). The same reading as safetyClearedReview: the first real failed step, the
 * missing steps besides Enrichment / fleet-wide, Enrichment. Nothing missing or failing and Enrichment Completed ⇒ EVERYTHING
 * GREEN — the test is the only failure. Unread ⇒ UNKNOWN in words.
 */
/** FIX TEST with every step green (no failed / missing step, Enrichment Completed) — the 30-day refresh chain re-onboards it
 *  before the test is triggered again, no prior retrigger needed (2026-12-29, ops). Not indexed ⇒ false (UNKNOWN). */
export function fixTestAllGreen(r: PiRow | undefined, fleetWide: ReadonlySet<string> = new Set(), platform = "", agentKind = ""): boolean {
  if (!r) return false;
  const v = safetyClearedReview(r, fleetWide, platform, agentKind);
  return !v.failed && v.missing === "none besides Enrichment" && /Completed$/.test(v.enrichment);
}
export function fixTestDetail(r: PiRow | undefined, fleetWide: ReadonlySet<string> = new Set(), platform = "", agentKind = ""): string {
  const v = safetyClearedReview(r, fleetWide, platform, agentKind);
  if (!r) return "steps UNKNOWN (not indexed)";
  const green = fixTestAllGreen(r, fleetWide, platform, agentKind);
  if (green) return "EVERYTHING GREEN on the steps — no step missing or failed, Enrichment Completed: the test is the only failure";
  return [v.failed ? `failed: ${v.failed}` : "no failed step", `missing (not Enrichment): ${v.missing}`, v.enrichment].join(" · ");
}
export function jsuEnrichDecision(r: PiRow | undefined): JsuEnrich {
  const enr = String(r?.readinessEnrichmentStatus ?? "").trim();
  if (!r || !/^(not\s*started|missing)$/i.test(enr)) return { kind: "none", why: "" };
  if (r.manualTriggers === undefined) return { kind: "unread", why: `Enrichment ${enr} · Discussion not read — UNKNOWN, nothing sent` };
  const skips = r.enrichSkips ?? [];
  const nl = skips.filter(k => /not_live/i.test(String(k.reason ?? ""))).map(k => String(k.ts ?? "")).sort().pop();
  if (nl !== undefined) return { kind: "not_live", why: `Enrichment ${enr} · the Discussion shows "skipped (not_live)"${nl ? ` on ${nl.slice(0, 10)}` : ""} — no Enrichment send` };
  const trig = r.manualTriggers.filter(m => /^enrichment/.test(STEP_CANON_X(m.step))).map(m => String(m.at ?? "")).sort().pop();
  if (trig !== undefined || skips.length) return { kind: "triggered", why: `Enrichment ${enr} · triggered before${trig ? ` (${trig.slice(0, 10)})` : ""} — read its result, no second send` };
  return { kind: "send", why: `Enrichment ${enr} · no Enrichment trigger in the Discussion — retrigger Enrichment once` };
}
export function jsUnknownReviewText(probe: { verdict: string; reason: string } | undefined, onboarding: string): string | null {
  if (!probe || probe.verdict === "INACCESSIBLE") return null;
  const site = probe.verdict === "ACCESSIBLE" ? `storefront UP${probe.reason ? ` (${probe.reason})` : ""}` : `storefront unclear — ${probe.reason || "needs a look"}`;
  return `${site} · Onboarding tab: ${onboarding || "not read (UNKNOWN)"}`;
}

/**
 * After a Blocked on Safety safety re-run: what the Readiness tab says now. A new verdict is the answer
 * (a person moves it — nothing else is sent); still SitescrapeFailed with a NEWER check time = it ran and
 * scraped nothing again; an older or absent check time = not run yet.
 */
export function verifySafetyRerun(rd: unknown | null, sentAt: string,
  /** The verdict the re-run was sent for. */
  before = "SitescrapeFailed"): WalkVerify {
  const r = rd && typeof rd === "object" && !Array.isArray(rd) ? rd as Record<string, unknown> : null;
  if (!r) return { verdict: "unknown", why: "Readiness not read after the write — UNKNOWN, re-check" };
  const sf = String(r.safetyCheckStatus ?? "").trim();
  const at = Date.parse(String(r.safetyCheckAt ?? "")), sent = Date.parse(sentAt);
  const same = safetyLabel(sf).toLowerCase() === safetyLabel(before).toLowerCase();
  if (sf && !same) return { verdict: "cleared", why: `The safety check answered ${sf} — the Blocked on Safety card decides what happens next`, revealed: sf };
  if (sf && Number.isFinite(at) && Number.isFinite(sent) && at >= sent)
    return { verdict: "failed_now", why: `The safety check ran again and is still ${sf} — hidden for ${SAFETY_RERUN_DAYS} days; a person may look at the storefront` };
  return { verdict: "still_missing", why: "The safety check has not reported a new result yet — re-check later" };
}


// ── Enrichment: the exact onboarding error (ops, 2026-12-15 later, corrected 2026-12-16) ──
//
// Ops: "Skipped means enrichment already has [run], so it will be skipped. Not Live means they are not
// published yet — that is Merchant Testing / Processing. If any Shipped / Flighting merchant appears as
// Not Live, we need to trigger it with the non-MCP Merchant (skip live check) checkbox."
// So: Skipped is never an issue, in any state. Not Live (Stage 2 NotStarted / Queued) is by design below
// Published and, on Shipped / Flighting, one Enrichment retrigger WITH that checkbox, then the team.

/** Published = Shipped or Flighting — the only states enrichment is expected to run in. */
export const isPublishedState = (st: string) => /^(shipped|flighting)$/i.test(String(st ?? "").trim());

export type EnrichErrorRoute =
  | "by_design"  // below Published — NotStarted / Queued / InProgress is expected
  | "skip_live"  // Published and NotStarted / Queued — retrigger once with "skip live check", then the Enrichment team
  | "running"    // Published and InProgress — let it finish; nothing sent
  | "failed"     // Failed — never expected, in any state
  | "stale"      // completed before the current index — reset the config (a retrigger is discarded)
  | "unknown";   // state blank, or a status word the routing does not know
export interface EnrichError { exact: string; route: EnrichErrorRoute; why: string }

const NOT_LIVE_RE = /^(notstarted|not started)$/i;
/** Queued is running too (2026-12-28, ops): enrichment takes time and does not fail — no card, no escalation. */
const RUNNING_RE  = /^(queued|in ?progress|started|running)$/i;
/** The portal tool page's checkbox for a Published merchant whose enrichment is not Live. */
export const SKIP_LIVE_BOX = "non-MCP Merchant (skip live check)";

/**
 * The exact enrichment error on one merchant, and what it means in its state. null = no enrichment
 * problem (or nothing read). Reads the Stage 2 step's verbatim status. Skipped is not read as an
 * error: enrichment already exists, so the pipeline skips it.
 */
export function enrichExactError(r: PiRow | undefined, state: string): EnrichError | null {
  if (!r) return null;
  const s2 = verifiedFailedSteps(r).find(x => x.stepName === ENRICH_S2_STEP && x.verified !== "stale");
  if (!s2) return null;
  const rt = enrichS2Route(state || "Shipped", String(s2.errorMessage ?? ""));
  const word = rt.status, exact = `Stage 2: ${word || "(no status text)"}`;
  if (rt.route === "stale") return { exact, route: "stale", why: rt.why };
  if (/^skipped$/i.test(word)) return null;
  if (/^failed\b/i.test(word)) return { exact, route: "failed", why: `${exact} — Failed is never expected, in any state` };
  const notLive = NOT_LIVE_RE.test(word), running = RUNNING_RE.test(word);
  if (running) return { exact, route: "running", why: `${exact}${state ? ` while ${state}` : ""} — enrichment is running; it takes time and does not fail (left alone)` };
  if (!String(state ?? "").trim()) return { exact, route: "unknown", why: `${exact} — state blank, Published or not is UNKNOWN` };
  if (!notLive && !running) return { exact, route: "unknown", why: `${exact} — a status the routing does not know (UNKNOWN)` };
  if (!isPublishedState(state) && !isPendingState(state))
    return { exact, route: "by_design", why: `${exact} while ${state} — not published yet: enrichment runs only once Shipped / Flighting (by design)` };
  if (running) return { exact, route: "running", why: `${exact} while ${state} — enrichment is running; let it finish` };
  // Pending (ops, 2026-12-16): not Live because not published — trigger it once with the box, then move to Waitlisted.
  if (isPendingState(state))
    return { exact, route: "skip_live", why: `${exact} while ${state} — not published, so not Live: retrigger Enrichment once with "${SKIP_LIVE_BOX}" ticked; Waitlisted checks the result later` };
  return { exact, route: "skip_live", why: `${exact} while ${state} — Published but not Live: retrigger Enrichment with "${SKIP_LIVE_BOX}" ticked, then the Enrichment team` };
}

/**
 * Enrichment not Live on a merchant that should be Live (ops, 2026-12-16): the Stage 2 status reads NotStarted /
 * Queued, OR the pipeline's newest answer was "Enrichment was skipped (reason: not_live)". Shipped / Flighting →
 * the skip-live-check send · Merchant Testing / Processing (any state not yet published) → by design, nothing ·
 * a blank state → UNKNOWN, nothing. null = nothing to send.
 */
export function skipLiveDue(r: PiRow | undefined, state: string, fleetWide?: ReadonlySet<string>): { exact: string; why: string } | null {
  if (!r) return null;
  const ats = atsSkipLiveDue(r, state, fleetWide);
  if (ats) return ats;
  const e = enrichExactError(r, state);
  if (e?.route === "skip_live") return { exact: e.exact, why: e.why };
  if (e) return null;
  const sk = (r.enrichSkips ?? [])[0];
  if (!sk || String(sk.reason ?? "").trim().toLowerCase() !== "not_live") return null;
  if (!isPublishedState(state) && !isPendingState(state)) return null;
  if (onboardingEnrichmentVerdict(r) === "Completed") return null;
  const exact = `Enrichment skipped (reason: not_live)${sk.ts ? ` ${String(sk.ts).slice(0, 10)}` : ""}`;
  return { exact, why: `${exact} while ${state} — Published but not Live: retrigger Enrichment with "${SKIP_LIVE_BOX}" ticked, then the Enrichment team` };
}

/**
 * ATS-reviewed (2026-12-29, ops: "for ATS reviewed case, if they are processing and only missing enrichment due to Not Live then
 * we need to retrigger the enrichment as skip [live check] — the daily 50 limit should be handled"). Processing · a
 * FALSE_POSITIVE_CONFIRMED clearance in the Discussion · the newest Enrichment skip is not_live · nothing else missing or failing
 * (safetyClearedReview: "only Enrichment is not done") ⇒ the skip-live card, under SKIP_LIVE_DAILY_CAP like every skip-live send.
 * Unread Discussion / clearance ⇒ null (no card).
 */
export function atsSkipLiveDue(r: PiRow | undefined, state: string, fleetWide: ReadonlySet<string> = new Set()): { exact: string; why: string } | null {
  if (!r || !/^processing$/i.test(String(state ?? "").trim())) return null;
  if (!(r.safetyClearance ?? []).some(c => c.falsePositive)) return null;
  // 2026-12-30 (ops, ijfi1v-wy: "Processing and ATS reviewed, we need enrichment retrigger with non MCP skipped" — no not_live skip,
  // Readiness not read): an Enrichment that never ran counts too. Discussion unread ⇒ no card; a skip other than not_live ⇒ the
  // pipeline's answer stands; Completed or running (Queued / In Progress, Readiness or Onboarding tab) ⇒ nothing.
  if (r.enrichSkips === undefined) return null;
  const sk = r.enrichSkips[0];
  if (sk && String(sk.reason ?? "").trim().toLowerCase() !== "not_live") return null;
  const enr = String(r.readinessEnrichmentStatus ?? "").trim(), tab = String(r.enrichmentStage2Status ?? "").trim();
  if (/^completed$/i.test(enr) || onboardingEnrichmentVerdict(r) === "Completed") return null;
  if ([enr, tab].some(s => /^(queued|in\s*progress|running)$/i.test(s))) return null;
  const rv = safetyClearedReview(r, fleetWide);
  if (rv.failed || rv.missing !== "none besides Enrichment") return null;
  const exact = sk ? `Enrichment skipped (reason: not_live)${sk.ts ? ` ${String(sk.ts).slice(0, 10)}` : ""}`
    : `Enrichment ${enr || "not read on Readiness"} (Onboarding tab: ${tab || "no Stage 2 row"}) · no Enrichment skip in the Discussion`;
  return { exact, why: `${exact} on an ATS-cleared Processing merchant with nothing else missing — retrigger Enrichment with "${SKIP_LIVE_BOX}" ticked, then the Enrichment team` };
}

/**
 * The newest Enrichment trigger that counts against the skip-live "once per REFRESH_DAYS" rule (2026-12-29, live: 14 ATS-cleared
 * Processing merchants went to the Enrichment team because of plain triggers on Dec 1 / Dec 4 that the pipeline skipped as
 * not_live): a trigger answered by a not_live skip inside TRIGGER_DISCARD_WINDOW_SEC never ran — it is exactly the case the
 * skip-live box exists for — so it is not counted. `hubTimes` (the hub ledger's own Enrichment sends) always count; the Discussion's
 * Enrichment triggers are added here. "" = none that counts.
 */
export function lastSkipLiveCountedTrigger(r: PiRow | undefined, hubTimes: string[]): string {
  const notLive = (r?.enrichSkips ?? []).filter(s => /not_live/i.test(String(s.reason ?? ""))).map(s => Date.parse(s.ts || "")).filter(Number.isFinite);
  const disc = (r?.manualTriggers ?? []).filter(m => /^enrichment/i.test(String(m.step ?? "").replace(/[^a-z]/gi, ""))).map(m => String(m.at ?? ""));
  // The hub's own sends always count (a skip-live send answered not_live must not be offered again every day).
  const counted = disc.filter(x => !notLive.some(t => Math.abs(t - Date.parse(x)) <= TRIGGER_DISCARD_WINDOW_SEC * 1000));
  return [...hubTimes, ...counted].filter(x => Number.isFinite(Date.parse(x))).sort().pop() ?? "";
}

/**
 * A Live merchant not Live on enrichment whose NEWEST pipeline answer was a blocking skip (already_triggered,
 * enrichment_already_in_summary …): another trigger is discarded the same way, and the guardrail refuses the send
 * (enrichmentDecision → enrichment_skipped). ONE rule for the card and the send (2026-12-18, P2 "11 Live stuck on
 * already triggered"): no skip-live card — the Enrichment team clears it. null = not held.
 */
export function skipLiveHeldBySkip(r: PiRow | undefined): string | null {
  const why = blockingSkipReason(r?.enrichSkipReason);
  return why ? `Enrichment skipped (reason: ${why}) — the pipeline already holds a trigger; another is discarded the same way. The Enrichment team clears it (reset the config)` : null;
}

/**
 * Owner / next action for an enrichment step on the Onboarding sheet and the daily triage, from the state
 * and the step's verbatim error. null = not an enrichment step (the generic owner hint stands).
 */
export function enrichSheetAction(stepName: string, error: string, state: string): { owner: string; action: string; exact: string } | null {
  if (!/enrich/i.test(String(stepName ?? ""))) return null;
  const t = String(error ?? "").replace(/\s+/g, " ").trim();
  const word = stepName === ENRICH_S2_STEP ? (t.match(/Enrichment Stage 2 status:\s*(.+)$/i)?.[1] ?? "").trim()
    : /\bskipped\b/i.test(t) ? "Skipped" : /\bfailed\b/i.test(t) || t ? "Failed" : "";
  const exact = `${stepName}: ${word || "(no status text)"}`;
  if (/^skipped$/i.test(word))
    return { owner: "(no action)", exact, action: `${exact} — enrichment already exists, so the pipeline skipped it; nothing to do` };
  if (/before current product index/i.test(word))
    return { owner: "Enrichment pipeline", exact, action: `${exact} — STALE: reset the enrichment config (a retrigger is discarded)` };
  if (/^failed\b/i.test(word))
    return { owner: "Enrichment pipeline", exact, action: `${exact} — Failed is never expected: retrigger Enrichment once, then the Enrichment team` };
  if (!word) return { owner: "Enrichment pipeline", exact, action: `${exact} — UNKNOWN, read the Onboarding tab` };
  if (!String(state ?? "").trim()) return { owner: "Enrichment pipeline", exact, action: `${exact} — state blank, Published or not is UNKNOWN` };
  const notLive = NOT_LIVE_RE.test(word), running = RUNNING_RE.test(word);
  if (!notLive && !running) return { owner: "Enrichment pipeline", exact, action: `${exact} — a status the routing does not know: read the Onboarding tab` };
  if (!isPublishedState(state))
    return { owner: "(by design)", exact, action: `${exact} while ${state} — not published yet, so not Live is by design (enrichment runs once Shipped / Flighting); nothing to do` };
  if (running) return { owner: "Enrichment pipeline", exact, action: `${exact} while ${state} — running; let it finish, then re-check` };
  return { owner: "Enrichment pipeline", exact,
    action: `${exact} while ${state} — Published but not Live: retrigger Enrichment on the tool page with "${SKIP_LIVE_BOX}" ticked; if still ${word}, contact the Enrichment team` };
}

// ── The 30-day refresh chain (ops, 2026-12-15 later, narrowed 2026-12-16) ─────
//
// Only for a merchant whose test FAILED and a single retrigger did not fix: one of our / the portal's
// retriggers went out, the test ran after it, and still failed. Every 30 days at most, in this order:
// Product Ingestion > (Collection Ingestion) > VectorIndex Product Index > (VectorIndex Collection Index) >
// Enrichment Pipeline > Test Trigger. A VectorIndex index errors without its ingestion first, so each index
// follows its own ingestion. The collection pair is in the chain only when the Onboarding tab lists it,
// or its missing steps name it. One step per approval; each step waits until the one before it shows
// Completed / Success AFTER it was sent.

export const REFRESH_DAYS = Number(process.env.FIX_QUEUE_REFRESH_DAYS) || 30;
export const REFRESH_LEDGER = "refresh30";
export interface RefreshStep { key: string; label: string; names: RegExp; linkOnly?: boolean; collection?: boolean }
export const REFRESH_CHAIN: readonly RefreshStep[] = [
  { key: "ProductIngestion",              label: "Product Ingestion",       names: /^productingestion$/ },
  { key: "CollectionIngestion",           label: "Collection Ingestion",    names: /^collectioningestion$/, collection: true },
  { key: "MilvusProductIndexCreation",    label: "VectorIndex Product Index",    names: /^(milvusproductindexcreation|productindexcreation)$/ },
  { key: "MilvusCollectionIndexCreation", label: "VectorIndex Collection Index", names: /^(milvuscollectionindexcreation|collectionindexcreation)$/, collection: true },
  { key: "Enrichment",                    label: "Enrichment Pipeline",     names: /^enrichment(pipeline)?$/ },
  // The portal's Onboarding Trigger Tests tool — no hub write is known for it, so the chain ends on a link.
  { key: "TestTrigger",                   label: "Test Trigger",            names: /^$/, linkOnly: true },
];
const canonStep = (x: string) => String(x ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");

/** The chain for THIS merchant: the collection pair only where the Onboarding tab or missing steps show it. */
export function refreshChainFor(r: PiRow): RefreshStep[] {
  const seen = [...(r.allSteps ?? []).map(x => canonStep(x.stepName)), ...(r.missingRequired ?? []).map(canonStep)];
  return REFRESH_CHAIN.filter(st => !st.collection || seen.some(n => st.names.test(n)));
}

/**
 * Is this merchant one the refresh is for? Its last test FAILED, and a retrigger (ours on the ledger, or a
 * manual one in the Discussion — a test run is not a fix) went out BEFORE that test, which still failed.
 * `lastRetrigger` is the newest such retrigger, "" = none on record.
 */
export function refreshEligible(r: PiRow | undefined, lastRetrigger: string): { ok: boolean; why: string } {
  if (!r || r.testStatus !== "fail") return { ok: false, why: "last test did not fail" };
  const tested = Date.parse(r.testFinishedAt || "");
  if (!Number.isFinite(tested)) return { ok: false, why: "test time unreadable — UNKNOWN" };
  const fixed = Date.parse(lastRetrigger || "");
  if (!Number.isFinite(fixed)) return { ok: false, why: "no retrigger on record yet — a single retrigger comes first" };
  if (fixed >= tested) return { ok: false, why: "a retrigger went out after the last test — re-test first" };
  return { ok: true, why: `test failed ${String(r.testFinishedAt).slice(0, 10)} after a retrigger on ${lastRetrigger.slice(0, 10)}` };
}

export type RefreshState =
  | { kind: "due"; index: number; step: RefreshStep; why: string }
  | { kind: "waiting"; index: number; step: RefreshStep; why: string }
  | { kind: "stopped"; index: number; step: RefreshStep; why: string }
  | { kind: "done"; why: string; nextDue: string }
  | { kind: "unknown"; why: string };

const doneRe = /^(completed|success)$/i, failRe = /fail/i;

/**
 * Where one merchant's refresh chain stands. `started` = the chain's start (ledger `refresh30`), "" = never;
 * `lastSent(key)` = our newest `onboarding:<key>` send. Pure.
 */
export function refreshChainNext(r: PiRow | undefined, started: string, lastSent: (key: string) => string, now = Date.now()): RefreshState {
  if (!r || r.verdict === "unknown" || r.verdict === "fetch_error" || !r.allSteps)
    return { kind: "unknown", why: "Onboarding tab not read — UNKNOWN, nothing offered" };
  const t0 = started ? Date.parse(started) : NaN;
  if (started && !Number.isFinite(t0)) return { kind: "unknown", why: "chain start time unreadable — UNKNOWN, nothing offered" };
  const chain = refreshChainFor(r);
  const first = chain[0];
  if (!started || now - t0 >= REFRESH_DAYS * DAY_MS)
    return { kind: "due", index: 0, step: first, why: started
      ? `last refresh started ${started.slice(0, 10)}, over ${REFRESH_DAYS} days ago — ${first.label} first`
      : `no refresh on record — ${first.label} first` };
  for (let i = 1; i < chain.length; i++) {
    const prev = chain[i - 1], step = chain[i];
    const prevSent = Date.parse(lastSent(prev.key));
    if (!Number.isFinite(prevSent) || prevSent < t0)
      return { kind: "unknown", why: `${prev.label} has no send on record since the chain started ${started.slice(0, 10)} — UNKNOWN` };
    const rows = (r.allSteps ?? []).filter(x => prev.names.test(canonStep(x.stepName)));
    if (!rows.length) return { kind: "waiting", index: i, step, why: `${prev.label} is not on the Onboarding tab yet — waiting before ${step.label}` };
    if (rows.some(x => failRe.test(String(x.status ?? ""))))
      return { kind: "stopped", index: i, step, why: `${prev.label} FAILED after the refresh — a person reads its error; ${step.label} is not sent` };
    const doneAfter = rows.some(x => doneRe.test(String(x.status ?? "").trim()) && Date.parse(x.endAt || "") > prevSent);
    if (!doneAfter) return { kind: "waiting", index: i, step, why: `${prev.label} has not completed since it was sent ${new Date(prevSent).toISOString().slice(0, 16)}Z — waiting before ${step.label}` };
    if (step.linkOnly) {
      // Done by hand on the portal tool page: a test that finished after the enrichment completed closes it.
      const doneAt = Math.max(...rows.map(x => Date.parse(x.endAt || "")).filter(Number.isFinite));
      const tested = Date.parse(r.testFinishedAt || "");
      if (Number.isFinite(tested) && tested > doneAt) break;
      return { kind: "due", index: i, step, why: `${prev.label} completed — ${step.label} next (portal tool page; closes when a newer test result shows)` };
    }
    const sent = Date.parse(lastSent(step.key));
    if (Number.isFinite(sent) && sent >= prevSent) continue;   // already sent in this chain — check the next one
    return { kind: "due", index: i, step, why: `${prev.label} completed — ${step.label} next` };
  }
  const nextDue = new Date(t0 + REFRESH_DAYS * DAY_MS).toISOString().slice(0, 10);
  return { kind: "done", why: `refresh chain finished — next one from ${nextDue}`, nextDue };
}

/** After a chain step was sent: did that step complete? */
// ── JS Unknown, once a week (2026-12-30, ops) ──
export const JSU_WEEKLY_DAYS = Number(process.env.FIX_QUEUE_JSU_WEEKLY_DAYS) || 7;
export const JSU_WEEKLY_LEDGER = "jsuweekly";
export type JsuWeekly =
  | { kind: "due"; key: "CosmosDBOnboarding" | "ProductIngestion"; why: string }
  | { kind: "waiting"; why: string }
  | { kind: "failed"; why: string }
  | { kind: "move"; why: string }
  | { kind: "unknown"; why: string };
/**
 * A JS Unknown merchant (IsJSEnabled blank on the CURRENT pull): All Advertiser Configs, then Product Ingestion, once per
 * JSU_WEEKLY_DAYS, to see whether the flag changes. `started` = the last cycle's All Advertiser Configs send (ledger marker) ·
 * `lastIngest` = the last Product Ingestion send · `pullReadAt` = when the loaded pull read the flag (0 = unknown).
 * After the cycle: Product Ingestion completed before the pull read the flag, and the flag is still blank ⇒ MOVE to Blocked on
 * Merchant (JS Unknown). Product Ingestion FAILED ⇒ the failed-step card owns it. Anything not read ⇒ UNKNOWN, nothing offered.
 */
export function jsuWeeklyNext(r: PiRow | undefined, started: string, lastIngest: string, pullReadAt: number, now = Date.now()): JsuWeekly {
  if (!r || r.verdict === "unknown" || r.verdict === "fetch_error" || !r.allSteps)
    return { kind: "unknown", why: "Onboarding tab not read — UNKNOWN, nothing offered" };
  const t0 = started ? Date.parse(started) : NaN;
  if (!started || !Number.isFinite(t0) || now - t0 >= JSU_WEEKLY_DAYS * DAY_MS)
    return { kind: "due", key: "CosmosDBOnboarding", why: started && Number.isFinite(t0)
      ? `JS Unknown · last weekly retrigger ${started.slice(0, 10)}, ${JSU_WEEKLY_DAYS}+ days ago — All Advertiser Configs, then Product Ingestion`
      : "JS Unknown · no weekly retrigger on record — All Advertiser Configs, then Product Ingestion" };
  const ing = Date.parse(lastIngest || "");
  if (!Number.isFinite(ing) || ing < t0)
    return { kind: "due", key: "ProductIngestion", why: `JS Unknown · All Advertiser Configs sent ${started.slice(0, 16).replace("T", " ")} — Product Ingestion next` };
  const rows = (r.allSteps ?? []).filter(x => canonStep(x.stepName) === "productingestion");
  if (rows.some(x => failRe.test(String(x.status ?? "")) && (Date.parse(x.endAt || "") || 0) >= ing))
    return { kind: "failed", why: "Product Ingestion FAILED after the weekly retrigger — the failed-step card shows its error" };
  const doneAt = Math.max(0, ...rows.filter(x => doneRe.test(String(x.status ?? "").trim())).map(x => Date.parse(x.endAt || "")).filter(t => Number.isFinite(t) && t > ing));
  if (!doneAt) return { kind: "waiting", why: `Product Ingestion sent ${new Date(ing).toISOString().slice(0, 16).replace("T", " ")} — not completed yet` };
  if (!(pullReadAt > doneAt))
    return { kind: "waiting", why: `Product Ingestion completed ${new Date(doneAt).toISOString().slice(0, 16).replace("T", " ")} — IsJSEnabled is judged on the next pull` };
  return { kind: "move", why: `JS Unknown — IsJSEnabled still blank after All Advertiser Configs › Product Ingestion (completed ${new Date(doneAt).toISOString().slice(0, 10)})` };
}

export function verifyRefreshStep(r: PiRow | null, key: string, sentAt: string): WalkVerify {
  if (!r || r.verdict === "unknown" || r.verdict === "fetch_error")
    return { verdict: "unknown", why: "Onboarding summary not read after the write — UNKNOWN, re-check" };
  const step = REFRESH_CHAIN.find(s => s.key === key);
  if (!step) return { verdict: "unknown", why: `${key} is not a refresh step — UNKNOWN` };
  const rows = (r.allSteps ?? []).filter(x => step.names.test(canonStep(x.stepName)));
  if (rows.some(x => failRe.test(String(x.status ?? "")))) return { verdict: "failed_now", why: `${step.label} FAILED — a person reads its error; the chain stops here` };
  const sent = Date.parse(sentAt);
  if (rows.some(x => doneRe.test(String(x.status ?? "").trim()) && Date.parse(x.endAt || "") > sent))
    return { verdict: "cleared", why: `${step.label} completed — the next chain step shows on Today` };
  return { verdict: "still_missing", why: `${step.label} sent; not completed yet — re-check later` };
}

/**
 * Script Email: of these adIDs, the ones the hub's Script ledger has no entry for. The ledger already files
 * Analytics's "already sent for:" answer as SENT and "no project found" as rejected (email-ledger auto-clean),
 * so `handled` holds both. null = ledger unread.
 */
export function scriptEmailPending(adIDs: string[], sent: Set<string> | null): string[] | null {
  if (!sent) return null;
  return [...new Set(adIDs.map(a => String(a ?? "").trim().toLowerCase()).filter(Boolean))].filter(a => !sent.has(a));
}
