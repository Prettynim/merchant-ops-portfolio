/**
 * tools/modules/mcp-validation.ts  (ns = "mcp")
 *
 * MCP Validation — parses an exported Excel report, categorises export-derived
 * issues, then enriches the in-scope adIDs with a LIVE Product Index check, and
 * produces one combined workbook named MMDDYYYY_MCP.xlsx.
 *
 * Two-phase flow:
 *   Phase 1 (POST /mcp/upload)    — parse + categorise (fast, no browser):
 *     Out-of-scope rows removed (checks top-level Status AND the status nested in
 *     the CosmosMetadata JSON blob, case-insensitive):
 *       "Blocked on Merchant" | "Blocked on Safety" | "Merchant Uninstalled"
 *       | "Store unavailable" | "Waitlisted" | "ClarityAppInstalled" (Cosmos-only)
 *     Issues flagged per adID (from export columns):
 *       EnrichmentStage2Status — Failed (status Failed/Error) or Missing (anything
 *         that is not "Completed", INCLUDING queued / in-progress / "Started" — the
 *         portal Readiness tab has no in-progress state, so none are excluded)
 *       IsBrandVoiceEnabled    — empty
 *       IsClientConfigEnabled  — empty
 *   Phase 2 (POST /mcp/index-run) — live Product Index check (CDP 9222):
 *     For each in-scope adID, calls /portal-api/merchants/onboarding-summary and inspects
 *     productIndexCreation (see product-index.ts). productIndexCreation is NOT
 *     in the export — it can only be captured live.
 *
 * Output sheets (GET /mcp/export):
 *   Index                        — all in-scope rows
 *   Readiness                    — per-merchant readiness signals
 *   EnrichmentStage2 Issues      — Failed + Missing (incl. queued / in-progress)
 *   BrandVoice Missing           — IsBrandVoiceEnabled empty   (excl. Waitlisted)
 *   ClientConfig Missing         — IsClientConfigEnabled empty (excl. Waitlisted)
 *   Product_Index_Failures_List  — adID | Status | Error_Details   (Phase 2; only if run)
 *   Product Index Unknown        — portal-indeterminate adIDs       (Phase 2; only if run)
 *   Webhook Issues               — Shopify webhooks missing/unknown (Phase 2; only if run)
 *   Onboarding Steps             — the portal's Onboarding tab, one row per merchant×step
 *                                  (Failed → Skipped → Success)     (Phase 2; only if run)
 *   Missing Steps                — steps ABSENT from the payload (no row on the tab)
 *   Client Blocked (Re-OAuth)    — ProductIngestion credential failures only the merchant
 *                                  can fix — the named out-of-scope exception bucket
 *   Safety Cleared Not Progressed — safety block ruled FALSE_POSITIVE_CONFIRMED, yet the
 *                                  merchant is STILL not Merchant Testing / Shipped. Scanned
 *                                  over ALL rows: "Blocked on Safety" is an out-of-scope
 *                                  status, so an in-scope scan would always be empty. Always
 *                                  written, with a scan note saying what an empty sheet means.
 *   BA Upgrade Ready             — Shipped + all readiness green    (Phase 2; only if run)
 *   Test Failed                  — EVERY failed test, ALL states incl. Bug Fixing +
 *                                  Blocked on Merchant               (Phase 2; only if run)
 *   RDY <state>                  — one sheet per state (all merchants): test outcome
 *                                  (discussion) bucketed; test-not-run falls back to
 *                                  EnrichmentStage2                                   (Phase 2)
 *   Summary / Visual Summary     — counts incl. Product Index, BA Upgrade Ready, per-state readiness
 *
 * REMOVED (2026-08-18): "Product Ingestion Issues" — every row it produced is reproducible
 * on "Onboarding Steps" by filtering Step Name = Product Ingestion + Step Status = Failed,
 * and that sheet carries strictly more (elapsed · Start · End · the tab header block).
 *
 * Routes:
 *   POST /mcp/upload        — parse + categorise, return JSON stats
 *   POST /mcp/index-run     — run live Product Index enrichment over in-scope adIDs
 *   POST /mcp/cancel        — cancel in-progress index run
 *   GET  /mcp/export        — download combined MMDDYYYY_MCP.xlsx
 *   GET  /mcp/check-cdp     — { ready: bool }
 *   POST /mcp/launch-chrome — open Chrome with --remote-debugging-port=9222
 *
 * ── READ THIS FIRST (2026-12-08 annotation) ─────────────────────────────────────────────
 * The sheet / route lists above are the ORIGINAL design and are partly historical: several
 * sheets were since renamed, folded into merged sheets (MERGED_SHEETS — "Product Index Issues",
 * "Onboarding Failures", "Enrichment Issues", "Portal Disagreements", "Merchant-Side
 * Ingestion") or retired (each retirement is noted in-line as "REMOVED <date>"). The
 * authoritative list of sheets is what buildOutputExcel / buildRetriggerOnlyExcel append, and
 * the authoritative route list is the banner above handleRoute.
 *
 * What this file is: the MCP tab of the hub (localhost:3336, route prefix /mcp/*, SSE
 * namespace "mcp"). It (1) defines the selectable live populations (LIVE_DATASETS), (2) pulls a
 * population from the MerchantPortal portal (or parses an uploaded export) and categorises every row
 * into scope buckets (categorize), (3) runs the per-merchant "index run" (onboarding summary,
 * readiness, Discussion — product-index.ts) and (4) builds the ops workbook, the lean
 * retrigger-only workbook, the TODAY triage and the JSON behind every MCP-tab tile.
 * hub-server.ts calls createMcpModule(broadcast).handleRoute for every request.
 *
 * Vocabulary: adID = the merchant key (store domain, dot-slugged) · MCP / BA = the two merchant
 * "experiences" · P1–P5 = state priority bands (OPERATING-RULES.md §2b) · UNKNOWN = a signal
 * that could not be read (never rendered as a verdict, §0) · PiRow = one merchant's live
 * index-run result · "merchant-side" = a blocker only the merchant can fix (§1).
 *
 * Rules enforced here (OPERATING-RULES.md): §0 UNKNOWN is never a verdict (null / undefined /
 * [] are kept apart throughout) · §2 scope = P1–P3 state whitelist → isEligible "Eligible" →
 * Safe (or ATS override) → minus merchant-side blocked, every removal counted · §2d a run
 * states its population at the top of Summary + Visual Summary; split ("part") runs · §2c the
 * retrigger guardrail columns (via retrigger-policy.ts) · §4 portal verdicts outrank
 * derivations (Fully Onboarded, Readiness gates enrichment) · §7c TODAY triage (buildTriage)
 * · §7e Real Unsafe / Block Reverted / Not Eligible - Safe Onboarded · §7f own-baseline
 * populations · §7g / §7i Bug Fixing and Pending worklists · §8 sheet conventions (FOCUS
 * hides, never deletes; merged sheets; written even when empty).
 *
 * Files written (via other modules): tools/data/index-snapshots/ (roster + blocker
 * signatures), tools/data/run-journal/<day>.json,
 * data/issue-snapshots/<dataset>/. Reads the retrigger ledger (retrigger-guard.ts).
 *
 * ── Reading order / map of this file (line numbers approximate) ───────────────────────────
 *   130    imports
 *   184   failureSummary (GET /mcp/failures) · buildTriage / triageScope (TODAY, §7c)
 *   368   constants · ParsedResult (the categorised dataset every sheet reads)
 *   506   LiveDataset + LIVE_DATASETS — the selectable populations (read these first)
 *   606   part runs (split a big pull into N hash slices) · partPopulation
 *   873   module state (lastParsed, piResults, storefrontProbes, run flags)
 *   917   helpers · CosmosMetadata readers · Analytics link · eligibilityBucket · exportScopeOf
 *   1145  parseAndCategorize / categorize — the scope cascade (state → eligibility → safety)
 *   1393  enrichment verdicts · Enrichment Blocker text · state groups
 *   1691  onboarding errors by state group
 *   1788  missingStepRows — Missing Steps (Action) + the guardrail columns (§2c)
 *   2037  Safety Cleared Not Progressed · Enrichment FAILED · nextStep · platform registry
 *   2402  computeGreenReady · Analytics gaps · BA-upgrade report · JS-disabled · Test Failed V1/V2
 *   3012  Readiness rows / buckets · Green - Test Not Run queue · testOutcome
 *   3280  FOCUS (column hiding) · MERGED_SHEETS / mergeWorkbookSheets / readSheetPart
 *   3641  Step Matrix builders · Onboarding Partial / In Progress builder
 *   3789  retrigger-only Readiness sheet · Real Unsafe · Not Eligible - Safe Onboarded
 *   4205  Block Reverted · ONB_HEADERS · merchantSideIngestionSheet (shared builder)
 *   4556  Bug Fixing Worklist (§7g)
 *   4676  Resolved Since Last Run · Pending Worklist (§7i) · buildRetriggerOnlyExcel
 *   5039  buildOutputExcel — THE full workbook: shared inputs, then sheets in append order
 *   6754    ↳ Summary sheet
 *   7113    ↳ Visual Summary (TODAY, DO NOW, bars) + merge + FOCUS + WHERE TO LOOK guide
 *   7384  createMcpModule: launchIndexRun (7463) — the index run and its run-log narrative
 *   8187  handleRoute — every /mcp/* route (upload, live pull, export, JSON endpoints)
 *
 * Suggested first read for a reviewer: LIVE_DATASETS → categorize → missingStepRows →
 * buildOutputExcel's opening block (the `mbByAd` scope gate) → POST /mcp/live → launchIndexRun.
 */

// ── Imports ──────────────────────────────────────────────────────────────────
// Almost every verdict this file prints is computed elsewhere: product-index.ts is the
// verdict layer (steps, blockers, safety, platform, enrichment), retrigger-policy.ts is THE
// guardrail (§2c), daily-triage.ts answers TODAY (§7c), index-snapshot.ts keeps the day-
// over-day rosters. This module only ASSEMBLES them into sheets and routes (§5: never
// re-implement a verdict locally).
import * as http from "http";
import { portalWritesOff, writesOffBody } from "./hub-mode";
import * as XLSX from "xlsx";
import { BroadcastFn, jsonRes, writeXlsx, redactSecrets, errorText, DATA_DIR, LOCAL_DATA_DIR } from "./shared";
import { probeReuseDays, splitByCache, updateCache, loadProbeCache, saveProbeCache } from "./probe-reuse";
import { join as joinPath } from "path";
import { shortSheetNames } from "./sheet-names";
import { inMainScope, MAIN_SCOPE_STATES, MAIN_SCOPE_EXTRA_STATES, WORK_STATUSES, blockedOnToday, isTodayWalkState, isWaitlistedState, stepSelfFixesIn, todayStateRefusal, enrichmentStallSplit } from "./retrigger-policy";
import {
  enrichProductIndex, fetchMcpBrands, fetchWebhookStatuses, type WebhookStatus, cdpReady, launchChrome, closeHubChrome, openDebugChrome, ensureVisibleChrome, debugChromeKind, debugChromeProcesses, DEBUG_PROFILE_DIR, lastChromeLaunch, summarize, isClientBlocked, clientBlockedReason,
  merchantIngestBlocker, merchantIngestLabel, boundErrorText, isMerchantBlocked, merchantBlockedReason, catalogErrors, jsonReviewRows, ingestionErrorRows, type IngestionErrorRow,
  type LiveBrandRow,
  isNotTestable, notTestableReason, storefrontProbeKind, webhookAuthReason, webhookStoreKind,
  onboardingEnrichmentVerdict, onboardingEnrichmentStatus,
  enrichmentAtFor, enrichmentVsTest, testStreakLabel,
  discardedTriggers, discardedBySender, ENRICH_AGE_BUCKETS, enrichmentAgeDays, enrichAgeBucket, type EnrichAgeBucket, isNoOpSkipReason, enrichmentSkipLabel, enrichSkipCheck, enrichmentTabLabel, enrichmentFailureReasonCell, type EnrichSkipCheckVerdict, enrichStageFailures, enrichStaleFailures,
  notOkSteps, stepHealth,
  fleetWideMissingSteps, missingStepsExcludingEnrichment, enrichmentOnlyCheck,
  enrichmentDurationSec, enrichmentTimingLabel,
  onboardingTabView, onboardingOverallLabel, fmtPortalTs, stepTabLine, stepToFix, primaryFailedStep, classifyBlocker,
  isFullyOnboarded, onboardingRollupLabel, staleOnboardingErrors, onboardingProgress,
  verificationVerdict, falseErrorSteps, verifiedFailedSteps, failedStepOwner, type FailedStepSide, attemptNote, isTestRunTrigger,
  stepGaps, stepGapSummary, EXPECTED_STEPS, stepMatches, isSkippedStatus,
  PiRow, TimelineEntry, StepGap,
  FALSE_POSITIVE_RE, SAFETY_CLEARANCE_RE,
  platformLabel, isShopifyAdId, pool,
  countBrandFilters, type FetchTuning,
  rolloutPercent, rolloutLabel, partOf, safetyRunState,
  safetyOverrideOf, portalSafetyLabel, safetyShown, realUnsafeKind, type SafetyOverride, type RealUnsafeKind,
  rolloutOwner, ROLLOUT_OWNER_SHOPIFY, type BlockRevert, type RolloutEvent,
  uiMismatches, UI_MISMATCH_LABEL, UI_MISMATCH_ORDER, type UiMismatchCheck,
  enrichmentStallOf, type EnrichmentStall, requestWebhookSkip,
  parseEnrichmentSkips, parseTestResult, parseManualTriggers,
} from "./product-index";
import { fmtAge } from "./verify";
import { retriggerHistory, agoLabel, stepCandidates, guardConfig } from "./retrigger-guard";
import {
  stepRetriggerDecision, statePriority, priorityTag, decisionCell,
  DEFAULT_PRIORITIES, STATE_BANDS, UNKNOWN_BAND, enrichmentStallHours,
  type EnrichmentState,
} from "./retrigger-policy";
import { isoNow } from "./shared";
import { recordJournal, readJournal, journalView } from "./run-journal";
import { buildDailyReport, dailyReportText, dailyReportSheets, type ReportRun } from "./daily-report";
import { retriggerOutcomes, loadVerify, type OutcomeReport } from "./retrigger-outcomes";
import { censusOf, censusCoverage, censusLine, pullReads, type McpCensus } from "./mcp-census";
import { nextActivity, probeTally, activityLine, activityParts, checkParts, failureAction, checkStart, checkEnd, checkLine, dockSource, type Activity, type CheckTask } from "./activity";
import { allIssueSnaps, buildIssueSnap, writeIssueSnap, previousIssueSnap, diffIssueSnaps, fleetWideRollupMissing, ISSUE_CATS, OUTCOME_ORDER, type IssueDiff, type IssueSnap } from "./issue-tracker";
import { coverageOf, isInvestigatingStep, enrichS2Route, ENRICH_S2_STEP, type Coverage, type CoverLaneHit } from "./fix-coverage";
import { loadLedger, type LedgerEntry } from "./retrigger-guard";
import { bugFixAction, BUG_FIX_ORDER, missingStepResolution, newestFix, changedAfterTestLabel, type BugFixInput, type BugFixVerdict, type BugFixAction, type TestFreshness } from "./bug-fixing";
import { dailyTriage, worstBlocker, type DailyTriage } from "./daily-triage";
import { probeStorefronts, storeCheckVisible, storeCheckVisibleDefault, setStoreCheckVisible, type StorefrontProbe } from "./accessibility";
import { evaluateAlerts, alertsText, type JournalLike } from "./alerts";
/** How far back /mcp/alerts looks for the previous run-day (the triage's baseline gap cap). */
const TRIAGE_BASELINE_MAX_GAP_DAYS_ALERTS = 10;
import { buildWeeklyReport, weeklyReportText, weeklyReportSheets, weekDays, WEEK_DAYS } from "./weekly-report";
import { saveLoadedRun, loadLoadedRun, restoredPartState, localDayOf, mapToEntries, entriesToMap, LOADED_RUN_VERSION, type LoadedRunFile } from "./loaded-run";
import { autoSendMode, autoSendItems, autoSendGate, isAutoSendRow, AUTO_SEND_COUNTDOWN_SEC, AUTO_SEND_MAX, AUTO_SEND_LABEL, type AutoSendState } from "./fix-auto-send";
import { fireWalk, verifyFired, applySummary, VERIFY_AFTER_SEC, VERIFY_FIRST_SEC, nextVerifyInSec, needsReCheck, FIRE_BATCH_MAX, type FireItem, type FireDeps } from "./fix-walk";
import { chainStepsFor, chainOpenSteps, CHAIN_MIN_STEPS, chainBatchVerdict, chainDecide, chainActive, chainDue, chainAfterCheck, chainNewlyDone, chainFailedWhy, CHAIN_RECHECK_MIN, CHAIN_MAX, CHAIN_LABEL, CHAIN_FAST_FIRST_SEC, CHAIN_FAST_MAX_SEC, CHAIN_FAST_WINDOW_MIN, CHAIN_HEARTBEAT_SEC, CHAIN_READS_PER_CHECK, CHAIN_QUICK_BURST, CHAIN_PARALLEL, ALREADY_DONE_WHY_RE, type Chain } from "./fix-chain";
import { configsSendMode, configsSendMax } from "./fix-store-check";
import { storeCheckTargets, storeRecheckGate, payloadAnswerOfRow, payloadAnswer, STORE_CHECK_MAX, STORE_SUSPECT_STOP, CONFIGS_KEY, CONFIGS_LABEL, type StoreCheckRow } from "./fix-store-check";
import { waitlistDecision, waitlistReason, isWaitlistFrom, WAITLIST_TARGET, type WaitlistDecision } from "./fix-waitlist";
import { appendChainLog, readChainLog, chainLogHtml, type ChainLogEntry, saveChains, loadChains } from "./fix-chain-log";
import { failedStepTodo, FAILED_MS_SOURCE, failedStoreRoute, FAILED_STORE_SOURCE, unclassifiedErrorsOf, enrichStaleRoute, metadataRoute, isBlockedOnMerchantState, bosSafetyRerunDue, realUnsafeTodo, merchantSideMove, bugFixCard, onboardingMessageOf, jsUnknownReviewText, safetyClearedReview, fixTestDetail, fixTestAllGreen,
         SITESCRAPE_RE, bosRerunReason, isPasswordProtected, passwordSafetyDue, PASSWORD_SAFETY_DAYS, MANUAL_KEY, MANUAL_LEDGER, isManualAction, SAFETY_RERUN_DAYS as SAFETY_RERUN_DAYS_Q, type ManualAction, type FixNoticeRow,
         enrichSheetAction, refreshChainNext, refreshChainFor, refreshEligible, scriptEmailPending, SKIP_LIVE_BOX, REFRESH_LEDGER, REFRESH_DAYS,
         rerunTestDue, skipLiveDue, skipLiveHeldBySkip, SKIP_LIVE_DAILY_CAP, SKIP_LIVE_LEDGER, ingestFailedAfterTrigger,
         firstTestGate, jsuEnrichDecision, jsuWeeklyNext, JSU_WEEKLY_LEDGER, JSU_WEEKLY_DAYS, isBlankJsFlag, lastSkipLiveCountedTrigger, configFailures, isConfigTrigger, indexTriggerFailures, reindexCase, lastDiscIngest, MATRIX_STEP_CARDS, isMatrixAction, matrixCardStateRefusal, matrixRoute, autoFlagOn, autoSweepSteps, autoDoneTargets, noActionSkipOf, noActionSkipLabel, type AutoSweepStep } from "./fix-manual-rules";
import { submitToolForm, serialForm, TRIGGER_TESTS_PAGE, RETRIGGER_STEP_PAGE, playwrightFormUi } from "./portal-forms";
import { cdpFormUi } from "./form-tab";
import { whoFixesIt, whoTotals, whoFixesAoa, type WhoRow } from "./who-fixes";
import { escalationConfig, escalationDrafts, loadEscalations as loadAdoEscalations, saveEscalations as saveAdoEscalations, sendEscalation, type EscalationDraft } from "./escalation";
import { demoOn, demoFormUi } from "./demo-portal";
import { loadLedger as loadEmailLedger } from "./email-ledger";
import { CdpTab } from "./cdp-raw";
import { isReadinessAction, READINESS_KEY, READINESS_LEDGER, READINESS_API, READINESS_READ_API, type ReadinessAction } from "./fix-readiness";
import { connectPortal, searchBrands } from "./portal";
import { uploadPreList, submitPreJob, readPreResults, PRE_BATCH_MAX, type PreJob, type PreDeps } from "./fix-preonb";
import { loadLedger as loadRfmLedger, type RfmApi } from "./rfm-offwaitlist";
import { sendScriptOne, scriptSendGate, loadScriptUnknown, saveScriptUnknown, scriptUrlFor, SCRIPT_SEND_MAX, SNAPSHOT_JS as SCRIPT_SNAPSHOT_JS,
  type ScriptRow, type ScriptPage } from "./script-send";
import { recordEmail } from "./email-ledger";
import { createReview, takeReview, setSendGate, REVIEW_TTL_MIN, type ReviewKind, type ReviewItem, type ReviewStore } from "./fix-review";
import { runDoneChecks, escalationCandidates, recordEscalations, loadEscalations, escalationOwner, escalationOwnerChoices, withOwner, isEnrichmentSide, noKeyWhy, type EscCandidate, BATCH_SUMMARIES_API_PATH, batchEntries, type DoneRow, type DoneDeps } from "./fix-verify";
import { saveFqState, loadFqState, quarantineFqState, settleRestored, fqDayHistory, failedTodayKeys, localDay, teamFqStates, mergeFqStates, rollDay, chainsForToday, staleLoadedDay, type FqState, type FqRunState, type FqMoveState } from "./fix-history";
import { portalFetchJson } from "./portal";
import { readStatesWithin, fireMoveBatch, verifyMoves, moveBatchRefusal, MOVE_VERIFY_AFTER_SEC, BULK_STATUS_TARGETS, MOVE_BATCH_MAX, type MoveDeps } from "./fix-move";
import { PORTAL_BASE as FQ_PORTAL_BASE, PORTAL_POST_HEADERS as FQ_POST_HEADERS } from "./portal-host";
import { createRunGuard, STEP_KEYS as FQ_STEP_KEYS, type LedgerCtx } from "./retrigger-guard";
import { parsePriorities as fqParsePriorities, blockingSkipReason, RESULT_WAIT_HOURS, STEP_RESULT_WAIT_MIN, STEP_MAX_SENDS, isPendingState } from "./retrigger-policy";
import { WALK_ORDER, walkSlotOf, stepDisplayName, QUICK_STEPS, type WalkHistory, nextWalkStep, ingestionStateOf, MILVUS_DAILY_CAP, WEBHOOK_STORE_SUSPECT_TOPICS, guardKeyFor, type WalkNext, type WalkStop, type WalkPlan } from "./retrigger-plan";
import { safetyBlockAction, SB_ACTIONS, SB_ACTION_LABEL, type SbAction, merchantBlockAction, MB_ACTIONS, MB_ACTION_LABEL, type MbAction } from "./safety-block";
import { partsFor } from "./split-run";

/** Today as YYYY-MM-DD, local — the key the snapshot files are named by. */
const todayKey = (): string => isoNow().slice(0, 10);

// ── Failure aggregation & TODAY triage wiring ────────────────────────────────────
// failureSummary() feeds GET /mcp/failures; buildTriage()/triageScope() feed both the
// Visual Summary's TODAY block and GET /mcp/today (one function, two surfaces — §5, §7c).
//
// ── Failure aggregation — TWO different units, and every tally says which ─────
//
// A merchant whose store cannot be read fails Product Ingestion AND Collection
// Ingestion, so it contributes TWO failures and ONE merchant. `byOwner` used to keep
// only the failure counter while the table beside it showed merchants, so the hub read
// "Merchant (client) 742" as 742 merchants when it was 742 failed STEPS across roughly
// 400 of them — 394 Product Ingestion + 359 Collection Ingestion, largely the same
// stores twice (2026-09-25, ops: "is it correct numbers?").
//
// Every aggregate now carries an adID Set as well as its counter — the same shape
// `catalogErrors` already uses for the Error Catalog's "Merchants" / "Occurrences"
// pair, so the two surfaces agree on units. The Sets also make `byStep`/`byError`
// ROBUST rather than merely correct: both previously relied on a step name never
// repeating inside one merchant's `failedSteps`.
//
// Extracted from the `/mcp/failures` route so the units can be pinned by a test; the
// route is now assembly only.

/**
 * One row of the "who owns the failures" panel (GET /mcp/failures → `owners`).
 * `merchants` = distinct adIDs, `failures` = failed STEPS — deliberately two numbers
 * (see the banner above). `actionable` / `action` come from `classifyBlocker` and are a
 * hint, not a confirmed owner.
 */
export interface OwnerFailureRow {
  owner: string; merchants: number; failures: number;
  actionable: boolean; action: string; steps: string[];
}

/**
 * Aggregates every merchant's failed onboarding steps three ways — by step, by
 * (step, error text) and by owner (`classifyBlocker`) — for the hub's failures panel.
 *
 * @param rows  the index run's PiRows (one per merchant read live). A row whose
 *              `failedSteps` is undefined is treated as "no failures" here — this is a
 *              tally, not a verdict surface, and unread merchants are counted elsewhere.
 * @returns     counters (merchants vs failures kept apart), the top-50 error list, and
 *              `ownerOverlap` so the owner column's non-additivity is a stated number.
 */
export function failureSummary(rows: PiRow[]) {
  interface Agg { n: number; ads: Set<string>; errs: Map<string, number> }
  const byStep  = new Map<string, Agg>();
  const byError = new Map<string, { n: number; step: string; ads: Set<string> }>();
  const byOwner = new Map<string, { n: number; ads: Set<string>; actionable: boolean; action: string; steps: Set<string> }>();
  let merchantsWithFailures = 0, totalFailures = 0, skippedSteps = 0, merchantsWithSkips = 0;

  // One pass over every merchant: count skips, then fold each failed step into the three maps.
  for (const r of rows) {
    const failed = r.failedSteps ?? [];
    if ((r.skippedSteps?.length ?? 0) > 0) { merchantsWithSkips++; skippedSteps += r.skippedSteps!.length; }
    // No failed step ⇒ this merchant contributes nothing to the failure tallies.
    if (failed.length === 0) continue;
    merchantsWithFailures++;
    totalFailures += failed.length;
    for (const s of failed) {
      // Whitespace-normalised error text is the grouping key; fall back to the status, then to a
      // visible placeholder so an empty message is never grouped with a real one.
      const msg = (s.errorMessage ?? "").replace(/\s+/g, " ").trim() || s.status || "(no error text)";
      const st  = byStep.get(s.stepName) ?? { n: 0, ads: new Set<string>(), errs: new Map<string, number>() };
      st.n++; st.ads.add(r.adID);
      st.errs.set(msg, (st.errs.get(msg) ?? 0) + 1);
      byStep.set(s.stepName, st);

      // Key = "<step> :: <message>" — the " :: " separator (4 chars) is sliced back off below.
      const ek = `${s.stepName} :: ${msg}`;
      const er = byError.get(ek) ?? { n: 0, step: s.stepName, ads: new Set<string>() };
      er.n++; er.ads.add(r.adID);
      byError.set(ek, er);

      // Owner is the classifier's HINT (Merchant / Ours / …) — confirm before escalating.
      const cls = classifyBlocker(s.stepName, msg);
      const ow  = byOwner.get(cls.owner)
        ?? { n: 0, ads: new Set<string>(), actionable: cls.actionable, action: cls.action, steps: new Set<string>() };
      ow.n++; ow.ads.add(r.adID); ow.steps.add(s.stepName);
      byOwner.set(cls.owner, ow);
    }
  }

  // Per-step view: the most frequent error text per step is the "top error" shown in the panel.
  const steps = [...byStep.entries()].map(([step, e]) => {
    const top = [...e.errs.entries()].sort((a, b) => b[1] - a[1])[0];
    const cls = classifyBlocker(step, top?.[0] ?? "");
    return {
      step, merchants: e.ads.size, failures: e.n, distinctErrors: e.errs.size,
      topError: top?.[0] ?? "", topErrorCount: top?.[1] ?? 0,
      owner: cls.owner, action: cls.action, actionable: cls.actionable,
      sampleAdIds: [...e.ads].slice(0, 10),
    };
  }).sort((a, b) => b.merchants - a.merchants);

  // Per-error view, capped at the 50 most widespread (by distinct merchants).
  const errors = [...byError.entries()].map(([k, e]) => ({
    step: e.step, error: k.slice(e.step.length + 4),
    merchants: e.ads.size, failures: e.n, sampleAdIds: [...e.ads].slice(0, 10),
    owner: classifyBlocker(e.step, k).owner,
  })).sort((a, b) => b.merchants - a.merchants).slice(0, 50);

  // `merchants` and `failures` are BOTH reported and are deliberately different numbers.
  // Sorted by merchants — "how many stores is this owner holding up" is the question the
  // panel is asked, and failures is the one that double-counts.
  const owners: OwnerFailureRow[] = [...byOwner.entries()].map(([owner, e]) => ({
    owner, merchants: e.ads.size, failures: e.n,
    actionable: e.actionable, action: e.action, steps: [...e.steps],
  })).sort((a, b) => b.merchants - a.merchants || b.failures - a.failures);

  const ownerMerchantSum = owners.reduce((n, o) => n + o.merchants, 0);
  return {
    merchantsWithFailures, totalFailures, merchantsWithSkips, skippedSteps,
    steps, errors, owners,
    // The owners' `merchants` column does NOT sum to `merchantsWithFailures`: a merchant
    // with two failures owned by two different owners is counted under each. Reported so
    // the overlap is a stated number rather than something a reader discovers by adding
    // the column up and finding it does not reconcile.
    ownerMerchantSum,
    ownerOverlap: ownerMerchantSum - merchantsWithFailures,
  };
}

/**
 * THE triage, constructed ONE way. Both the export's Visual Summary and `GET /mcp/today`
 * call this — neither assembles the inputs itself, because a tab and a workbook that
 * disagree about what arrived today is exactly the drift the one-rule-two-surfaces rule
 * exists to stop. The inputs are all existing shared functions: the state map off the
 * in-scope rows, `fleetWideMissingSteps` per run, and the guardrail's own `missingStepRows`.
 */
/**
 * GET /mcp/today's answer, cached (2026-12-18): four views (Overview · Triage · Details · Report) each ask for it on open,
 * and every build reads the snapshot files and walks every row. Same rule as the Fix Queue cache: the answer is rebuilt
 * when an input changes — the loaded run, its index rows, `loadedVersion` (a send / re-read changed rows in place), the
 * snapshot folder, the day — and after TODAY_CACHE_MS at most. Only the route reads it; the export builds fresh.
 */
const TODAY_CACHE_MS = Number(process.env.TODAY_CACHE_MS) || 30_000;
let todayCache: { keys: unknown[]; at: number; body: Record<string, unknown> } | null = null;
export function todayCacheHit(keys: unknown[], now = Date.now()): Record<string, unknown> | null {
  const c = todayCache;
  return c && now - c.at < TODAY_CACHE_MS && c.keys.length === keys.length && c.keys.every((k, i) => k === keys[i]) ? c.body : null;
}
export function todayCachePut(keys: unknown[], body: Record<string, unknown>, now = Date.now()): void { todayCache = { keys, at: now, body }; }
export function dropTodayCache(): void { todayCache = null; }

function buildTriage(result: ParsedResult, pi: PiRow[] | null): DailyTriage {
  const { inScope, adIdKey, statusKey } = result;
  // adID → portal state, first in-scope row wins (a merchant can appear on several rows).
  const stateByAd = new Map<string, string>();
  for (const r of inScope) {
    const ad = cellVal(r, adIdKey);
    if (ad && !stateByAd.has(ad)) stateByAd.set(ad, cellVal(r, statusKey));
  }
  // A step MISSING for (almost) the whole fleet is a stale expectation, not a blocker on
  // every merchant — derived per run, never hardcoded.
  const fleetWide = new Set(
    fleetWideMissingSteps((pi ?? []).map(r => stepGaps(r, platformOf(r.adID), agentKindOf(r.adID))))
      .map(f => f.step));
  // An own-baseline population (LiveDataset.baseline "own") diffs against ITS OWN folder.
  return withSnapshotNs(result.snapshotNs, () => dailyTriage({
    merchants: [...stateByAd].map(([adID, state]) =>
      ({ adID, state, platform: platformOf(adID), agentKind: agentKindOf(adID) })),
    piByAd: new Map((pi ?? []).map(r => [r.adID, r])),
    fleetWide,
    msRows: missingStepRows(result, pi, retriggerHistory(), guardConfig().stepCooldownHours, msPrioritiesOf(result)),
    today: todayKey(),
    // Only the MCP daily pull writes the blocker snapshot, so only it may diff against
    // one. A state-sliced non-MCP run reported 20 merchants as NEW purely because they had
    // never been in the MCP population (2026-09-29, ops).
    baselineAvailable: result.baselineEligible,
    baselineUnavailableNote: result.datasetLabel
      ? `"${result.datasetLabel}" keeps no day-over-day baseline — only the MCP daily pull writes one. `
      + "NEW and RESOLVED are UNKNOWN for this population, NOT zero; every blocked merchant is "
      + "listed as carried with an UNKNOWN age. Run it again tomorrow and compare the sheets by hand."
      : undefined,
    ...(result.rosterMerge ? triageScope(result.rosterMerge) : {}),
  }));
}

/**
 * A split run diffs only ITS population against the MCP baseline: today's non-MCP rows have
 * no baseline (carried, UNKNOWN age), and a baseline entry counts as resolved here only if
 * it was in a covered state yesterday AND is not now in a state another run covers.
 */
export function triageScope(m: { states: string[]; mcpList: Roster; yesterdayStates?: Roster }): {
  baselineCovers: (adID: string) => boolean; baselineScope: (adID: string) => boolean;
} {
  const cov = new Set(m.states.map(s => s.toLowerCase()));
  const inCov = (s: string | undefined) => s !== undefined && cov.has(s.toLowerCase());
  return {
    baselineCovers: ad => ad in m.mcpList,
    // Yesterday's state unreadable ⇒ the entry cannot be attributed to this run — skipped,
    // never claimed as resolved.
    baselineScope: ad => inCov(m.yesterdayStates?.[ad]) && (!(ad in m.mcpList) || inCov(m.mcpList[ad])),
  };
}
// (Imported here rather than with the others above — import declarations are hoisted, so the
// position has no runtime effect; it is simply where it was added.)
import { snapshotIndexRoster, snapshotMergedRoster, readEodStates, eodRosterIds, lastEodDayBefore, findIssueBaseline, computeDailyDiff, computeOvernightDiff, computeStateCompare, dailyTrend, withSnapshotNs, unsafeDelta, INGESTION_BLOCKED_STATUS, CLIENT_BLOCKED_STATUS, PLATFORM_EXCLUDED_STATUS, type Roster } from "./index-snapshot";

import { flowSendGate } from "./flow-lock";
import { chromeV2, chromeHealth, dropHubTab, portalSignedIn, chromeInUse } from "./debug-chrome";
import { hiddenMode, hiddenFlags, shadowLaunch, shadowStatus } from "./chrome-shadow";
// ── Constants ─────────────────────────────────────────────────────────────────

/** EnrichmentStage2Status values that count as a hard Failed. */
const ENRICHMENT_FAILED_RE = /fail|error/i;

/**
 * EnrichmentStage2 raw statuses that mean the step is actively RUNNING (queued /
 * started / in-progress) — NOT genuinely missing. The portal collapses these into
 * "Missing" (it has no in-progress state); we split them back out so a brand that
 * is still enriching is not reported as Missing. NotStarted is intentionally
 * excluded (that is genuinely not begun → Missing).
 */
const ENRICHMENT_IN_PROGRESS_RE = /^(queued|started|inprogress|running|processing)$/;

/** True when an EnrichmentStage2 raw status means it is actively running. Compared after
 *  `norm()` (lower-case, separators stripped), so "In Progress" and "in_progress" both match. */
/** True when an EnrichmentStage2 raw status means it is actively running. */
function isEnrichmentInProgress(val: string): boolean {
  return ENRICHMENT_IN_PROGRESS_RE.test(norm(val));
}

// ── Types ─────────────────────────────────────────────────────────────────────

/** One spreadsheet / live-pull row: column header → cell text (every value a string; "" = blank). */
type RawRow = Record<string, string>;

/**
 * Everything the workbook is built from: the parsed (uploaded or live-pulled) rows split into
 * scope buckets, the column keys located in the header, and the run's population metadata.
 * Built by `categorize()`; held in module state as `lastResult`; read by every sheet builder
 * and route. Scope buckets follow OPERATING-RULES.md §2 (state whitelist → eligibility →
 * safety) — every removed row lands in a named bucket, never silently dropped.
 */
export interface ParsedResult {
  headers:             string[];  // every column header of the parsed sheet, in order
  allRows:             RawRow[];  // every main-scope + out-of-scope row (platform-excluded rows are NOT here)
  /**
   * WordPress (2026-10-26) and Wix (2026-11-03) merchants dropped by a live dataset with `excludePlatforms` —
   * list fields only, NOT in `allRows`. Read by the Summary count and the roster (as
   * PlatformExcluded) and nothing else. Always [] for an upload.
   */
  platformExcluded:    RawRow[];
  /** Rows of a state this dataset leaves to its OWN pull (2026-12-17: Blocked on Merchant / Safety out of MCP Only) —
   *  carved out like platformExcluded: no sheet or index run reads them; counted on the Summary; kept in the roster. */
  stateExcluded?:      RawRow[];
  inScope:            RawRow[];  // P1–P3 state ∩ Eligible ∩ Safe (or ATS-cleared) — the worklist population
  outOfScope:          RawRow[];  // carved out by state (not P1–P3); counted per state in the Summary
  safetyExcluded:      RawRow[];   // removed because SafetyCheckStatus !== "Safe" (incl. empty) AND no ATS override
  /**
   * Kept IN scope although SafetyCheckStatus is not "Safe", because the portal shows
   * "Safety Check: Cleared (ATS override)" — `CosmosMetadata.safetyOverride` (2026-10-23).
   * The portal's own verdict outranks the export's raw column (Domain Rule 4).
   */
  safetyOverrideKept:  RawRow[];
  /**
   * Blocked on Safety rows kept IN scope although their verdict is not Safe (2026-12-09, ops):
   * the block IS the safety verdict, so the gate would empty the state. The verdict rides as a
   * column (`Blocked on Safety - Action`); counted on the Summary, never silent.
   */
  safetyGateSkipped:   RawRow[];
  /**
   * Main-scope rows whose CosmosMetadata `isEligible` is not "Eligible" (2026-09-11) — Not
   * Eligible · In Progress · Unknown · Other. Off every work sheet; listed on "Not Eligible
   * (Out of Scope)" and counted per bucket in the Summary. See `exportScopeOf`.
   */
  notEligible:         RawRow[];
  enrichmentFailed:    RawRow[];   // EnrichmentStage2Status = Failed/Error
  enrichmentMissing:   RawRow[];   // EnrichmentStage2Status genuinely absent (null / NotStarted)
  enrichmentInProgress: RawRow[];  // EnrichmentStage2Status queued / started / in-progress
  brandVoiceMissing:   RawRow[];
  clientConfigMissing: RawRow[];
  inScopeAdIds:        string[];  // distinct adIDs of `inScope` — what the live index run reads
  /**
   * **MCP adIDs only** — every MCP row the export carved out by state (`outOfScope`),
   * eligibility (`notEligible`) or safety (`safetyExcluded`), minus anything that is also
   * in scope on another row.
   *
   * Used by ONE thing: the opt-in out-of-scope probe behind the "Merchant-Side Ingestion"
   * sheet. A merchant-side blocker (suspended host · CDN/WAF · dead REST route · store
   * gone) is the merchant's to fix in ANY state, and a carve-out was never a statement
   * that their storefront is fine — it is a statement about OUR worklist. Nothing else
   * reads this list, so no count moves.
   *
   * Non-MCP rows are NOT in here. When the extract has no Experience column, membership is
   * UNVERIFIABLE and every row passes `isMcpExperienceRow` — the sheet says so rather than
   * presenting the result as a confirmed MCP population.
   */
  outOfScopeAdIds:     string[];
  // ALWAYS EMPTY since 2026-09-11. Blocked on Merchant used to be re-attached to the "Test
  // Failed" sheet and queried by the index run for it; out of the main scope now means no row
  // on any sheet. The fields stay so every consumer degrades to "none" instead of breaking.
  blockedOnMerchant:      RawRow[];
  blockedOnMerchantAdIds: string[];
  adIdKey:    string;  // the header names located for each signal ("" = column absent ⇒ UNKNOWN, never blank verdict)
  statusKey:  string;
  expKey:     string;    // "" = no Experience column ⇒ MCP membership is UNVERIFIABLE
  cosmosKey:  string;
  safetyKey:  string;
  e2Key:      string;
  bvKey:      string;
  ccKey:      string;
  date:      string;  // the run date stamp the workbook is named and headed by
  filename:  string;
  /**
   * WHAT WAS PULLED, in words. "" = unstated (an uploaded workbook), which the sheets
   * print as UNKNOWN rather than assuming the full MCP fleet. See LiveDataset.population.
   */
  population:   string;
  datasetLabel: string;
  /**
   * Whether TODAY may be diffed against yesterday's snapshot for THIS population.
   * Defaults TRUE so an uploaded MCP export keeps diffing exactly as it always has; only
   * a live dataset that declares `baseline: "none"` turns it off. See TriageInput.
   */
  baselineEligible: boolean;
  /**
   * Which snapshot folder this population's day-over-day baseline lives in: "" = the MCP
   * root (the MCP daily pull, an uploaded export), else the dataset key of a population that
   * keeps its OWN baseline (LiveDataset.baseline === "own"). See `withSnapshotNs`.
   */
  snapshotNs: string;
  /**
   * Set by a lighter split run that MERGES into the MCP daily roster (2026-10-14) — the
   * states it read, the COMPLETE list-only MCP membership (adID → Status) and yesterday's
   * states. TODAY reads it to diff only this run's population against the MCP baseline.
   * Absent = the full MCP pull (or a run that keeps no baseline).
   */
  rosterMerge?: { states: string[]; mcpList: Roster; yesterdayStates?: Roster };
  /**
   * A retrigger-only run (LiveDataset.retriggerOnly): `states` were the whole scope and the
   * guardrail is asked about `priorities` (their bands). Absent = the normal export.
   */
  retriggerOnly?: { states: string[]; priorities: number[]; workbook?: RetriggerWorkbook };
  sheetName:   string;    // which sheet was parsed
  sheetNames:  string[];  // all sheets in the workbook
  reupload:    boolean;   // looks like a prior MCP export (Index sheet already in-scope only)
  /**
   * This run vs the PREVIOUS run of the same dataset (issue-tracker.ts, 2026-11-11). Set at
   * the end of a complete live index run. Absent ⇒ `issueDiffNote` says why (first run ·
   * split parts pending · uploaded workbook) — never an empty "nothing resolved".
   */
  issueDiff?: IssueDiff;
  issueDiffNote?: string;
}

// ── Module state (last upload + last index run) ─────────────────────────────────  // (empty banner — the module state itself is further down, under "Module state")

// ── Live datasets ───────────────────────────────────────────────────────────────
//
// WHAT a run pulls. One entry per selectable population; the hub's dropdown is rendered
// from this table (`GET /mcp/datasets`) so a dataset cannot exist on the server and be
// missing from the UI, or vice versa.

/**
 * One selectable live population (an entry in `LIVE_DATASETS`). Says WHAT to pull from the
 * portal (`experience` / `filter` / `statuses`), how to re-assert it client-side
 * (`requireStatus`, `excludeMcp` — the portal answers 200 with the whole fleet for a filter
 * it does not understand, §6), what it may write (`persist`, `baseline`) and how to label it
 * (`population`, printed at the top of Summary + Visual Summary — §2d).
 */
export interface LiveDataset {
  experience?: string; filter?: string; excludeMcp?: boolean;  // experience = "MCP" etc.; filter = raw list-API query; excludeMcp drops MCP rows client-side
  requireStatus?: string;  // single-status pull, re-asserted client-side (a filter the portal ignored is caught here)
  /** One filtered pull per status, merged. `baseFilter` is ANDed onto each. */
  statuses?: readonly string[]; baseFilter?: string;
  /**
   * SHEET-ONLY extra statuses (2026-12-09, ops): pulled one request each like `statuses`, but
   * NEVER scope — not the retrigger-only scope, not the main whitelist (they land in
   * `outOfScope`, counted). Read by the `Blocked on Safety - Action` sheet and nothing else.
   */
  sideStatuses?: readonly string[];
  label: string; slug: string; persist: boolean;  // persist = writes the MCP daily roster (only the MCP daily pull)
  /**
   * WHAT WAS PULLED, in words, for the workbook and the run log.
   *
   * Domain Rule 2d: "a sheet reading empty is a claim about the POPULATION as much as
   * the classifier". A state-sliced run is deliberately narrower than the export's main
   * scope, so it must say so where the numbers are read — otherwise "no non-MCP merchant
   * has a blocker" is readable off a workbook that only ever looked at Processing.
   */
  population: string;
  /** Which dropdown group it belongs to. */
  group: "MCP" | "MCP · by state" | "MCP + non-MCP" | "non-MCP · one state" | "non-MCP · combined";
  /**
   * Whether this population has a day-over-day baseline to diff TODAY against.
   *
   * Only the MCP daily pull writes `RosterSnap.issues`, so only it can read one. Kept
   * separate from `persist` on purpose: they happen to coincide today, and conflating
   * "does not write the roster" with "has no baseline" is how the next dataset would
   * inherit the wrong one silently.
   */
  /**
   * "own" (2026-10-23, ops: "compare with last day, as MCP does, for Processing + Merchant
   * Testing and Waitlisted"): the population writes and reads its OWN snapshot folder
   * (`index-snapshots/<key>/`) — never the MCP one.
   */
  baseline: "mcp-daily" | "own" | "none";
  /**
   * WordPress (2026-10-26, ops: "I do not need WordPress merchants") and Wix (2026-11-03, same
   * rule) merchants are OUT — `excludedPlatformOf()` — no
   * readiness / index / Discussion read, on no sheet. Kept in the roster as PlatformExcluded
   * so they never read "Upgraded to BA", and counted in the Summary.
   */
  excludePlatforms?: boolean;
  /** States this dataset leaves to their own pulls (2026-12-17, ops: Blocked on Merchant / Safety out of MCP Only). */
  excludeStates?: readonly string[];
  /**
   * Read ONLY these states (2026-12-17, ops: "MCP pull only covers Shipped / Flighting"). The whole population is still
   * LISTED (list pages only) so the daily roster keeps every member — a merchant missing from the pull would read
   * "Upgraded to BA" — but only these states get the per-merchant reads; the rest are carved out (stateExcluded).
   */
  onlyStates?: readonly string[];
  /**
   * The opposite of onlyStates (2026-12-28, ops: "MCP only contain all of states except Store Unavailable or Merchant
   * Uninstalled"): the whole population is listed, every state is read EXCEPT these (listed-only, counted, in the roster).
   */
  exceptStates?: readonly string[];
  /**
   * States this full-workbook pull works as SCOPE beside the main whitelist, with no eligibility / safety gate — the
   * retrigger-only pulls' rule for their own states (2026-12-28: MCP Only reads MCP Waitlisted / Pending Analysis /
   * Ready for Merchant, which their own pulls used to read).
   */
  extraScope?: readonly string[];
  /** Throughput only. Absent ⇒ the module defaults, i.e. exactly today's MCP behaviour. */
  tuning?: FetchTuning;
  /**
   * A lighter split run that feeds the MCP daily roster and TODAY for the MCP
   * merchants in `states` only (2026-10-14, ops). Every other MCP merchant is carried from
   * the last snapshot; membership ("Upgraded to BA") comes from a list-only MCP pull, and a
   * short list writes NOTHING. Never split — a slice would read as a mass drop-off.
   */
  rosterMerge?: { states: string[] };
  /**
   * Shown in the dropdown (2026-10-20, ops: the daily three — MCP Only · All Processing /
   * Merchant Testing · All Waitlisted). Every other dataset is OFF the dropdown but still
   * defined and reachable by key on POST /mcp/live.
   */
  daily?: boolean;
  /**
   * RETRIGGER-ONLY run (2026-10-15, ops: "Waitlisted only, MCP + non-MCP — export just the
   * missing steps I need to retrigger"). The pulled `statuses` ARE the scope — they replace
   * the P1–P3 main-scope whitelist and the eligibility / safety gates, exactly as the Merchant
   * Fixer's segment write path has none — and the guardrail is asked about THEIR bands. The
   * export is the lean `buildRetriggerOnlyExcel` workbook, never the full ops workbook.
   */
  retriggerOnly?: boolean;
  /** A retrigger-only run with its own worklist on top (2026-11-12: "bugfix" = Bug Fixing · MCP;
   *  2026-11-18: "pending" = Pending Analysis · MCP). */
  workbook?: RetriggerWorkbook;
}

/** The extra worklist a retrigger-only workbook carries on top of the shared sheets. */
export type RetriggerWorkbook = "bugfix" | "pending";

// ── Live-pull throughput profile ──────────────────────────────────────────────────
/**
 * Throughput profile for the LARGE non-MCP populations, measured against the live portal
 * on 2026-09-29. MCP does not carry it and is byte-for-byte unchanged.
 *
 * The four serial phases a big pull used to spend its time in: list paging (now pooled,
 * 500/page), readiness, the per-merchant summary+discussion loop, and the webhook batches
 * (which had no pool at all and were ~7 min of the ~26 min a 10k run took).
 */
// concurrency 10 → 20 (2026-10-12): measured 114 ms/merchant at 10, 68 at 20, 70 at 30 —
// 20 is the knee; past it only p99 latency grows. At 10 a 15k pull spent ~28 min in the
// per-merchant phase alone, which is what read as "stuck".
const BULK_TUNING: FetchTuning = {
  // Webhooks: one adID per request since 2026-11-30 (a 100-id batch always overran the
  // gateway's 60s). 32 in flight measured fastest (3.3 merchants/s) — same as the default.
  pageSize: 500, concurrency: 20, listConcurrency: 4, webhookConcurrency: 32,
};

// ── Part runs — one big population in N short runs ──────────────────────────────
//
// A 15k non-MCP pull is ~20-30 min of server time at the portal's measured ceiling
// (~15-20 merchants/s), and nothing could be exported until the very end. A part run pulls
// one FIXED hash slice (`partOf`) and MERGES it with the parts already loaded, so the
// workbook grows part by part and is exportable after each. What was NOT loaded is printed
// in the population line on Summary + Visual Summary — a missing part is UNKNOWN, never
// "nobody there" (Domain Rule 2d).

/** Upper bound on N for a split ("part") run — the hub's Split control offers 1..MAX_PARTS. */
export const MAX_PARTS = 20;

/**
 * The state of the ONE split run currently held in memory (`partRun`). A hub restart drops
 * it. Each part is pulled separately; categorisation runs over every loaded part's rows,
 * while the index run only reads the newly loaded slice and carries the others' PiRows.
 * A part absent from `state` was never loaded — UNKNOWN, never "nobody there".
 */
interface PartRun {
  dataset: string;  // LIVE_DATASETS key the parts belong to (a different dataset resets the split run)
  parts:   number;  // N — fixed for the life of the split run (partOf hashes into exactly N buckets)
  /** part → its merchants' rows, as the list + readiness pull produced them. */
  raw:     Map<number, RawRow[]>;
  /** part → "done" | "incomplete — <why>" | "running". */
  state:   Map<number, string>;
  /** part → ISO time it was pulled; parts are pulled at DIFFERENT times and say so. */
  at:      Map<number, string>;
  /** Every PiRow across loaded parts. */
  pi:      PiRow[];
  /** filter → the raw brand list, paged once per split run (expires after LIST_CACHE_MIN). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  lists:   Map<string, { items?: any[]; at?: string }>;
}
/** A split run re-uses its brand list this long; past it, the next part re-pages it. */
const LIST_CACHE_MIN = 120;
// null = no split run loaded (a normal single run, or nothing pulled yet).
let partRun: PartRun | null = null;

/** What the hub shows next to the Split control. `null` dataset = no split run loaded. */
/** "" when the automatic storefront checks may run now; otherwise which parts are still to come (2026-12-29). */
export function sweepWaitsForParts(ps: { dataset: string | null; notLoaded: number[]; running: number[] }): string {
  if (!ps.dataset) return "";
  const left = [...ps.notLoaded, ...ps.running].sort((x, y) => x - y);
  return left.length ? `part${left.length > 1 ? "s" : ""} ${left.join(", ")} not loaded yet` : "";
}
export function partStatus(): { dataset: string | null; parts: number; done: number[]; incomplete: { part: number; why: string }[]; running: number[]; notLoaded: number[] } {
  // No split run ⇒ report a single "part" with nothing loaded.
  if (!partRun) return { dataset: null, parts: 1, done: [], incomplete: [], running: [], notLoaded: [] };
  const all = Array.from({ length: partRun.parts }, (_, i) => i + 1);
  const st = partRun.state;
  return {
    dataset: partRun.dataset, parts: partRun.parts,
    done:       all.filter(k => st.get(k) === "done"),
    incomplete: all.filter(k => (st.get(k) ?? "").startsWith("incomplete")).map(k => ({ part: k, why: st.get(k)! })),
    running:    all.filter(k => st.get(k) === "running"),
    notLoaded:  all.filter(k => !st.has(k)),
  };
}

/** The population line for a part-run workbook — names what is loaded AND what is not. */
/**
 * The population line for a part-run workbook — names what is loaded AND what is not.
 * @param base   the dataset's own `population` sentence
 * @param parts  N
 * @param state  part → "done" | "incomplete — …" | "running" (absent = not loaded)
 * @param at     part → ISO pull time; HH:MM is sliced out (chars 11–16), "?" if unknown
 * @returns `base — ALL N parts loaded …` or `base — PARTIAL — k of N … NOT loaded: …`
 */
export function partPopulation(base: string, parts: number, state: Map<number, string>, at: Map<number, string>): string {
  const all = Array.from({ length: parts }, (_, i) => i + 1);
  const done = all.filter(k => state.get(k) === "done");
  const bad  = all.filter(k => state.has(k) && state.get(k) !== "done");
  const none = all.filter(k => !state.has(k));
  const when = (k: number) => `${k} @ ${(at.get(k) ?? "").slice(11, 16) || "?"}`;
  const head = none.length === 0 && bad.length === 0
    ? `ALL ${parts} parts loaded — the full population, pulled in ${parts} runs (${all.map(when).join(", ")} UTC).`
    : `PARTIAL — ${done.length} of ${parts} parts loaded (${done.map(when).join(", ") || "none"} UTC)`
      + (bad.length ? ` · INCOMPLETE: ${bad.map(k => `${k} (${state.get(k)})`).join(", ")}` : "")
      + (none.length ? ` · NOT loaded: ${none.join(", ")}` : "")
      + `. A part is a fixed hash slice of adIDs (~1/${parts} of the population; a merchant is always in the same part). `
      + `Every count and every empty sheet covers ONLY the loaded parts.`;
  return `${base} — ${head}`;
}

/** The non-MCP states offered individually, worst-work-first (P1 → P3). */
const SLICE_STATES: ReadonlyArray<{ state: string; band: string }> =
  STATE_BANDS.filter(b => b.pri !== null && (b.pri as number) <= 3)
    .flatMap(b => b.states.map(state => ({ state, band: b.label })));

/** Strips everything but letters/digits — "Merchant Testing" → "MerchantTesting" (used in dataset keys and file slugs). */
const slug = (s: string) => s.replace(/[^A-Za-z0-9]+/g, "");

/** States picked BY NAME out of STATE_BANDS — a renamed state drops out (and a test fails)
 *  instead of a typed string pulling a status the portal no longer has. */
const pickStates = (...want: string[]): string[] =>
  want.filter(s => SLICE_STATES.some(x => x.state === s));
const MCP_MT_LIVE = pickStates("Merchant Testing", "Shipped", "Flighting");
const PROCESSING_ONLY = pickStates("Processing");
/** P5, so picked off the whole band table — still by name, so a rename drops it (and a test fails). */
const WAITLISTED_ONLY = STATE_BANDS.flatMap(b => b.states).filter(s => s === "Waitlisted");
const BUG_FIXING_ONLY = STATE_BANDS.flatMap(b => b.states).filter(s => s === "Bug Fixing");
/** The two Blocked states, each its own pull (2026-12-17, ops: "cover Blocked on Safety and Blocked on Merchant as a
 *  separate loadout like Bug Fixing" · "take them out of MCP Only"). */
const BLOCKED_SAFETY_ONLY = STATE_BANDS.flatMap(b => b.states).filter(s => s === "Blocked on Safety");
const BLOCKED_MERCHANT_ONLY = STATE_BANDS.flatMap(b => b.states).filter(s => s === "Blocked on Merchant");
export const BLOCKED_STATES_OWN_PULL: readonly string[] = [...BLOCKED_MERCHANT_ONLY, ...BLOCKED_SAFETY_ONLY];
/** The main-scope extra states minus the two Blocked ones (each read only by its own pull, 2026-12-18). */
const NOT_BLOCKED_EXTRA = MAIN_SCOPE_EXTRA_STATES.filter(s => !/^blocked\s*on\s*(safety|merchant)$/i.test(s));

/** MCP Only reads every MCP state but these (2026-12-28, ops). */
const MCP_NOT_READ: readonly string[] = STATE_BANDS.flatMap(b => b.states).filter(s => s === "Store Unavailable" || s === "Merchant Uninstalled");
/** Worked as scope on MCP Only beside the main whitelist (their own pulls used to read MCP merchants too). */
const MCP_EXTRA_SCOPE: readonly string[] = STATE_BANDS.flatMap(b => b.states).filter(s => s === "Waitlisted" || s === "Pending Analysis" || s === "Ready for Merchant");
/** Said on every non-MCP pull. */
const NONMCP_NOTE = " NON-MCP ONLY (2026-12-28): MCP merchants in this state are read by MCP Only.";

/** "Pending" is NOT a portal status — `status=Pending` answers 200 with the whole fleet
 *  (measured 2026-11-18: 4,375 MCP rows, every state). The state is "Pending Analysis". */
const PENDING_ANALYSIS_ONLY = STATE_BANDS.flatMap(b => b.states).filter(s => s === "Pending Analysis");
/** Blocked on Safety / Blocked on Merchant are read ONLY by their own pulls (2026-12-18, ops) — said on every other pull. */
const BLOCKED_OWN_NOTE = " Blocked on Safety / Blocked on Merchant are not in this pull — each has its own pull (All Blocked on Safety · All Blocked on Merchant).";

/**
 * THE table of selectable live populations, keyed by the dataset key the hub posts to
 * POST /mcp/live. Served by GET /mcp/datasets so the dropdown has no second copy (§2d).
 * Only entries with `daily: true` appear in the dropdown (§2d "The dropdown is
 * LiveDataset.daily and nothing else"); the rest stay reachable by key.
 *
 * Reading order: `mcp` (the daily, persisting pull) → the lighter split runs → the
 * retrigger-only populations (Waitlisted / Bug Fixing / Pending — §7g, §7i) → the generated
 * per-state non-MCP slices → the combined non-MCP pulls. Every state list is picked BY NAME
 * out of STATE_BANDS, never typed, so a renamed state fails a test instead of silently
 * pulling a status the portal no longer has.
 */
export const LIVE_DATASETS: Record<string, LiveDataset> = {
  // ⚠ UNTOUCHED. This is the daily pull that works and the only one that persists the
  // roster. It carries no tuning on purpose.
  mcp: {
    experience: "MCP", label: "MCP Only", slug: "MCP", persist: true,
    group: "MCP", daily: true,
    baseline: "mcp-daily", excludePlatforms: true,
    // 2026-12-28 (ops): "MCP only contain all of states except Store Unavailable or Merchant Uninstalled. All other drop
    // down should be run only non-MCP." Every MCP merchant is LISTED (roster, "Upgraded to BA"); every state but those two is
    // READ. Waitlisted / Pending Analysis / Ready for Merchant are worked as scope (extraScope). Split in parts like any big
    // pull (ops chose parts); the roster / baseline is written once every part is in.
    exceptStates: MCP_NOT_READ,
    extraScope: MCP_EXTRA_SCOPE,
    population: `Experience = MCP — every state READ except ${MCP_NOT_READ.join(" / ")} (listed for the roster, counted, not read). `
      + `Waitlisted, Pending Analysis and Ready for Merchant are worked here too. Non-MCP merchants are read by the non-MCP pulls.`,
  },

  // ── Lighter runs (2026-10-14, ops) ────────────────────────────────────────────
  // The full MCP pull is heavy; these three split the worked population into shorter runs:
  //   1. MCP · Merchant Testing + Shipped + Flighting (Flighting = same condition as Shipped)   2. Processing · MCP + non-MCP
  //   3. Merchant Testing · non-MCP  (= the existing `nonmcp_merchanttesting` slice)
  // 1 and 2 MERGE their MCP merchants into the daily roster / TODAY (`rosterMerge`)
  // — only the states they read; every other MCP merchant is carried from the last snapshot.
  // The non-MCP halves (2's non-MCP rows, all of 3) keep no baseline. The full `mcp` pull
  // still works and is still the only one that may START the roster.
  mcp_mt_live: {
    experience: "MCP", statuses: MCP_MT_LIVE, baseFilter: "experience=MCP",
    label: "Merchant Testing + Shipped + Flighting · MCP",
    slug: "MT+Live-MCP", persist: false,
    group: "MCP · by state",
    baseline: "mcp-daily",
    rosterMerge: { states: MCP_MT_LIVE },
    population: `Status ∈ {${MCP_MT_LIVE.join(", ")}} AND Experience = MCP. `
      + `Covers neither Processing nor P4/P5 — an empty sheet here means "no MCP `
      + `Merchant Testing / Shipped / Flighting merchant matched", never "nobody matched".`,
    tuning: BULK_TUNING,
  },
  processing_mcp_nonmcp: {
    statuses: PROCESSING_ONLY,
    label: "Processing · MCP + non-MCP",
    slug: "Processing-MCP+nonMCP", persist: false,
    group: "MCP + non-MCP",
    baseline: "mcp-daily",
    rosterMerge: { states: PROCESSING_ONLY },
    population: `Status = ${PROCESSING_ONLY.join(", ")} (P3), BOTH experiences, every batch. `
      + `ONE state: this run says NOTHING about Merchant Testing, Shipped or Flighting.`,
    tuning: BULK_TUNING,
  },
  // Retrigger-only (2026-10-15, ops). Waitlisted is P5 — off the main scope, so the normal
  // workbook would carve every row out. This run makes Waitlisted its whole scope, skips the
  // eligibility / safety gates (the fixer's write path has neither) and exports only the
  // missing-step retrigger list. No baseline, no roster.
  waitlisted_retrigger: {
    statuses: WAITLISTED_ONLY,
    label: "All Waitlisted",
    slug: "Waitlisted-Retrigger", persist: false,
    group: "MCP + non-MCP",
    baseline: "own", excludePlatforms: true,
    retriggerOnly: true,
    population: `Status = ${WAITLISTED_ONLY.join(", ")} (P5), BOTH experiences, every batch, ANY eligibility / `
      + `safety verdict. RETRIGGER-ONLY: the export lists MISSING steps and the guardrail's verdict on each `
      + `(asked about P5) — nothing else. ONE state: says NOTHING about any other.` + BLOCKED_OWN_NOTE,
    tuning: BULK_TUNING,
  },

  // Bug Fixing · MCP (2026-11-12, ops: "these usually test failed and other issues might
  // have — I may need to retrigger or validate the test run"). P5, so off the main scope;
  // shaped like Waitlisted (the state IS the scope, own baseline) plus the Bug Fixing
  // Worklist — one action per merchant (bug-fixing.ts). MCP only.
  bugfixing_mcp: {
    experience: "MCP", statuses: BUG_FIXING_ONLY, baseFilter: "experience=MCP",
    label: "MCP Bug Fixing",
    slug: "BugFixing-MCP", persist: false,
    group: "MCP",
    baseline: "own", excludePlatforms: true,
    retriggerOnly: true, workbook: "bugfix",
    population: `Status = ${BUG_FIXING_ONLY.join(", ")} (P5) AND Experience = MCP, ANY eligibility / safety verdict. `
      + `ONE state: says NOTHING about any other — an empty sheet means "no MCP Bug Fixing merchant matched".`,
    tuning: BULK_TUNING,
  },

  // Blocked on Safety / Blocked on Merchant, each its OWN pull (2026-12-17, ops) — out of MCP Only. Since 2026-12-18 (ops:
  // "Blocked on Safety only appeared when i pull the Blocked on Safety and Blocked on Merchant only … Blocked on Merchant")
  // these are the ONLY pulls that read either state (stateShownBy), so they read BOTH experiences — no Blocked merchant
  // drops out of view. New keys (were blocked_*_mcp): a wider population starts its own baseline (§7f), never diffed
  // against the MCP-only one. The retrigger-only workbook; its '… - Action' sheet is the point.
  blocked_safety_all: {
    statuses: BLOCKED_SAFETY_ONLY,
    label: "All Blocked on Safety",
    slug: "BlockedOnSafety-All", persist: false,
    group: "MCP + non-MCP",
    baseline: "own", excludePlatforms: true,
    retriggerOnly: true,
    population: `Status = ${BLOCKED_SAFETY_ONLY.join(", ")}, BOTH experiences, every batch, ANY eligibility / safety verdict. `
      + `The ONLY pull that reads Blocked on Safety. ONE state: says NOTHING about any other.`,
    tuning: BULK_TUNING,
  },
  blocked_merchant_all: {
    statuses: BLOCKED_MERCHANT_ONLY,
    label: "All Blocked on Merchant",
    slug: "BlockedOnMerchant-All", persist: false,
    group: "MCP + non-MCP",
    baseline: "own", excludePlatforms: true,
    retriggerOnly: true,
    population: `Status = ${BLOCKED_MERCHANT_ONLY.join(", ")}, BOTH experiences, every batch, ANY eligibility / safety verdict. `
      + `The ONLY pull that reads Blocked on Merchant. ONE state: says NOTHING about any other.`,
    tuning: BULK_TUNING,
  },

  // All Pending Analysis (2026-11-18, ops: "run for Pending — what onboarding error we have,
  // what step needs retriggering, and check the Cosmos status … all pending, not just MCP").
  // BOTH experiences, every batch. Shaped like Waitlisted / Bug Fixing: the state IS the scope,
  // own baseline, plus the Pending Worklist — one row per merchant with the portal state beside
  // Cosmos `status`, the onboarding errors and the guardrail's verdict on every missing step.
  pending_all: {
    statuses: PENDING_ANALYSIS_ONLY,
    label: "All Pending Analysis",
    slug: "PendingAnalysis-All", persist: false,
    group: "MCP + non-MCP",
    baseline: "own", excludePlatforms: true,
    retriggerOnly: true, workbook: "pending",
    population: `Status = ${PENDING_ANALYSIS_ONLY.join(", ")} (P5), BOTH experiences, every batch, ANY eligibility / safety verdict. `
      + `ONE state: says NOTHING about any other — an empty sheet means "no Pending Analysis merchant matched".`,
    tuning: BULK_TUNING,
  },

  // ── non-MCP, ONE STATE per run ────────────────────────────────────────────────
  // Why single-state runs exist (2026-09-29, ops): the combined non-MCP dataset below is
  // ~11.4k merchants and the whole non-MCP fleet is ~66k, against ~3.4k for MCP. A slice
  // is what makes the non-MCP missing-step worklist finishable at all.
  //
  // This is a DELIBERATE narrowing of the Domain Rule 2d population, not an oversight of
  // it: the rule exists because a Processing-only pull silently answered questions about
  // Merchant Testing. The answer here is not to refuse the slice but to NAME it —
  // `population` rides into the workbook's Summary, the Visual Summary and the run log,
  // so a sheet reading empty says which state it looked at.
  // One generated dataset per P1–P3 state: key "nonmcp_<state>", e.g. "nonmcp_merchanttesting".
  ...Object.fromEntries(SLICE_STATES.map(({ state, band }) => [
    `nonmcp_${slug(state).toLowerCase()}`,
    {
      statuses: [state], excludeMcp: true,
      label: `${state} · non-MCP`,
      slug: `${slug(state)}-nonMCP`,
      persist: false,
      group: "non-MCP · one state",
      baseline: "none",
      population: `Status = ${state} (${band}) AND Experience ≠ MCP — every batch. `
        + `ONE state: this run says NOTHING about any other state, and an empty sheet here `
        + `means "no ${state} non-MCP merchant matched", never "nobody matched".`,
      tuning: BULK_TUNING,
    } as LiveDataset,
  ])),

  // ── non-MCP / all-experience, COMBINED ────────────────────────────────────────
  // Self Serve batch only — the `batch` filter is ANDed onto each status pull via baseFilter.
  processing_nonmcp: {
    statuses: WORK_STATUSES, baseFilter: `batch=${encodeURIComponent("Self Serve")}`,
    excludeMcp: true,
    label: "Processing + Merchant Testing · Self Serve · non-MCP",
    slug: "Processing+MT-SelfServe-nonMCP", persist: false,
    group: "non-MCP · combined",
    baseline: "none",
    population: `Status ∈ {${WORK_STATUSES.join(", ")}} (P2+P3) AND batch = Self Serve AND `
      + `Experience ≠ MCP. Covers neither Shipped nor Flighting — for those, run the P1 slices.`,
    tuning: BULK_TUNING,
  },
  // Both experiences, every batch — one run instead of the MCP/BA pair.
  // 2026-12-09, ops: Bug Fixing is main scope, so this run pulls it AS SCOPE. The two Blocked states left on 2026-12-18
  // (ops): each is read only by its own pull (stateShownBy).
  processing_all: {
    statuses: [...WORK_STATUSES, ...NOT_BLOCKED_EXTRA],
    label: "All Processing / Merchant Testing",
    slug: "Processing+MT-BA+MCP", persist: false,
    group: "non-MCP · combined",
    baseline: "own", excludePlatforms: true,
    population: `Status ∈ {${[...WORK_STATUSES, ...NOT_BLOCKED_EXTRA].join(", ")}} (P2+P3 + Bug Fixing), BOTH experiences, `
      + `every batch. Covers neither Shipped nor Flighting.` + BLOCKED_OWN_NOTE,
    tuning: BULK_TUNING,
  },

  // ── The daily NON-MCP pulls, one per state (2026-12-28, ops: "All other drop down should be run only non-MCP e.g.
  // non-MCP Processing, Non-MCP Merchant Testing, non-MCP Waitlisted" · "Separate per state"). MCP merchants of every
  // state are read by MCP Only. New keys ⇒ each starts its own baseline (§7f), never diffed against a both-experience one.
  // Processing / Merchant Testing replace the generated one-state slices of the same key (full workbook, own baseline).
  ...Object.fromEntries(pickStates("Processing", "Merchant Testing").map(state => [`nonmcp_${slug(state).toLowerCase()}`, {
    statuses: [state], excludeMcp: true,
    label: `Non-MCP ${state}`,
    slug: `${slug(state)}-nonMCP`, persist: false,
    group: "non-MCP · one state", daily: true,
    baseline: "own", excludePlatforms: true,
    population: `Status = ${state} (${statePriority(state).label}) AND Experience ≠ MCP, every batch. ONE state: says NOTHING about any other.` + NONMCP_NOTE,
    tuning: BULK_TUNING,
  } as LiveDataset])),
  waitlisted_nonmcp: {
    statuses: WAITLISTED_ONLY, excludeMcp: true,
    label: "Non-MCP Waitlisted", slug: "Waitlisted-nonMCP", persist: false,
    group: "non-MCP · one state", daily: true,
    baseline: "own", excludePlatforms: true, retriggerOnly: true,
    population: `Status = ${WAITLISTED_ONLY.join(", ")} (P5) AND Experience ≠ MCP, every batch, ANY eligibility / safety verdict. `
      + `RETRIGGER-ONLY. ONE state: says NOTHING about any other.` + NONMCP_NOTE,
    tuning: BULK_TUNING,
  },
  bugfixing_nonmcp: {
    statuses: BUG_FIXING_ONLY, excludeMcp: true,
    label: "Non-MCP Bug Fixing", slug: "BugFixing-nonMCP", persist: false,
    group: "non-MCP · one state", daily: true,
    baseline: "own", excludePlatforms: true, retriggerOnly: true, workbook: "bugfix",
    population: `Status = ${BUG_FIXING_ONLY.join(", ")} (P5) AND Experience ≠ MCP, ANY eligibility / safety verdict. ONE state: says NOTHING about any other.` + NONMCP_NOTE,
    tuning: BULK_TUNING,
  },
  pending_nonmcp: {
    statuses: PENDING_ANALYSIS_ONLY, excludeMcp: true,
    label: "Non-MCP Pending Analysis", slug: "PendingAnalysis-nonMCP", persist: false,
    group: "non-MCP · one state", daily: true,
    baseline: "own", excludePlatforms: true, retriggerOnly: true, workbook: "pending",
    population: `Status = ${PENDING_ANALYSIS_ONLY.join(", ")} (P5) AND Experience ≠ MCP, every batch, ANY eligibility / safety verdict. ONE state: says NOTHING about any other.` + NONMCP_NOTE,
    tuning: BULK_TUNING,
  },
  blocked_safety_nonmcp: {
    statuses: BLOCKED_SAFETY_ONLY, excludeMcp: true,
    label: "Non-MCP Blocked on Safety", slug: "BlockedOnSafety-nonMCP", persist: false,
    group: "non-MCP · one state", daily: true,
    baseline: "own", excludePlatforms: true, retriggerOnly: true,
    population: `Status = ${BLOCKED_SAFETY_ONLY.join(", ")} AND Experience ≠ MCP, every batch, ANY eligibility / safety verdict. ONE state: says NOTHING about any other.` + NONMCP_NOTE,
    tuning: BULK_TUNING,
  },
  blocked_merchant_nonmcp: {
    statuses: BLOCKED_MERCHANT_ONLY, excludeMcp: true,
    label: "Non-MCP Blocked on Merchant", slug: "BlockedOnMerchant-nonMCP", persist: false,
    group: "non-MCP · one state", daily: true,
    baseline: "own", excludePlatforms: true, retriggerOnly: true,
    population: `Status = ${BLOCKED_MERCHANT_ONLY.join(", ")} AND Experience ≠ MCP, every batch, ANY eligibility / safety verdict. ONE state: says NOTHING about any other.` + NONMCP_NOTE,
    tuning: BULK_TUNING,
  },
};

/**
 * THE rule for where a Blocked state is shown (2026-12-18, ops: "Blocked on Safety only appeared when i pull the Blocked on
 * Safety and Blocked on Merchant only appeared when i select the Blocked on Merchant. This applied on Export as well.").
 * A Blocked state belongs to ONE pull; every other state is shown by any pull that read it. One rule for the population
 * (LIVE_DATASETS), uploads (parseAndCategorize), Today (buildFixQueue) and the export (the '… - Action' sheets).
 */
export const BLOCKED_STATE_PULL: Readonly<Record<string, string>> = { "blocked on safety": "blocked_safety_nonmcp", "blocked on merchant": "blocked_merchant_nonmcp" };
/** Every pull that shows a Blocked state (2026-12-28): MCP Only (its MCP merchants), the non-MCP pull, and the old
 *  both-experience pull (reachable by key). */
const BLOCKED_SHOWN_BY: Readonly<Record<string, readonly string[]>> = {
  "blocked on safety": ["mcp", "blocked_safety_nonmcp", "blocked_safety_all"],
  "blocked on merchant": ["mcp", "blocked_merchant_nonmcp", "blocked_merchant_all"],
};
export function stateShownBy(state: string, datasetLabel: string | undefined): boolean {
  const ks = BLOCKED_SHOWN_BY[String(state ?? "").trim().toLowerCase().replace(/\s+/g, " ")];
  return !ks || (!!datasetLabel && ks.some(k => LIVE_DATASETS[k]?.label === datasetLabel));
}
/** The states a dataset READS out of its listed population: onlyStates / exceptStates; null = it reads what it pulls. */
export function readStatesOf(d: Pick<LiveDataset, "onlyStates" | "exceptStates">): ((state: string) => boolean) | null {
  const n = (x: string) => String(x ?? "").trim().toLowerCase();
  if (d.onlyStates?.length) { const w = new Set(d.onlyStates.map(n)); return st => w.has(n(st)); }
  if (d.exceptStates?.length) { const w = new Set(d.exceptStates.map(n)); return st => !w.has(n(st)); }
  return null;
}
export const readStatesLabel = (d: Pick<LiveDataset, "onlyStates" | "exceptStates">): string =>
  d.onlyStates?.length ? d.onlyStates.join(" + ") : d.exceptStates?.length ? `every state except ${d.exceptStates.join(" / ")}` : "";
/** The Summary line a workbook prints for a Blocked '… - Action' sheet it does not carry. */
export const blockedElsewhereLine = (state: string): string[] =>
  [`${state} - Action: not in this pull — ${state} is read only by ${ownPullOf(state)} (run one for this sheet).`];
/** The pull that shows a Blocked state ("" for any other state). */
export const ownPullOf = (state: string): string => {
  const k = BLOCKED_STATE_PULL[String(state ?? "").trim().toLowerCase().replace(/\s+/g, " ")];
  return k ? `"${LIVE_DATASETS.mcp.label}" (MCP) · "${LIVE_DATASETS[k]?.label ?? ""}" (non-MCP)` : "";
};

/** The list-API query string a dataset pulls, one per status. Shared by the run and the
 *  pre-flight count, so the number shown can never be for a different filter than the
 *  one that will actually be walked. */
/** Every status pull a dataset makes: its scope `statuses`, then its sheet-only `sideStatuses`. */
export function datasetPulls(d: LiveDataset): ReadonlyArray<string | null> {
  return d.statuses ? [...d.statuses, ...(d.sideStatuses ?? [])] : [null];
}
export function datasetFilters(d: LiveDataset): string[] {
  // No `statuses` ⇒ one pull with the raw `filter` (or experience=…); else one pull per status
  // because the list API has no OR (§2d).
  const pulls: ReadonlyArray<string | null> = datasetPulls(d);
  return pulls.map(st => st
    ? [`status=${encodeURIComponent(st)}`, d.baseFilter].filter(Boolean).join("&")
    : (d.filter ?? `experience=${encodeURIComponent(d.experience ?? "MCP")}`));
}

// ── Module state (last upload / live pull + last index run) ─────────────────────
// Everything below is process memory; the loaded run itself is kept for a restart (loaded-run.ts, today only).
//
// The last categorised dataset (upload or live pull). Every route and sheet reads this.
let lastParsed:   ParsedResult | null = null;
/** When `lastParsed` was set (ms) — the header's run indicator says how fresh the loaded dataset is. 0 = none. */
let lastParsedAt = 0;
/** The LIVE_DATASETS key of the loaded run ("" = an uploaded workbook) — its workflow is its write scope (flow-lock.ts). */
let lastDatasetKey = "";
/**
 * What the loaded run was BUILT from (loaded-run.ts, 2026-12-18): the pulled rows + categorize options, or the uploaded
 * bytes. null = nothing kept (a split part run, or nothing loaded). A restart rebuilds the dataset from it.
 */
let loadedSource: { kind: "live"; rows: RawRow[]; opts: Parameters<typeof categorize>[1] } | { kind: "upload"; buf: Buffer } | null = null;
/** Bumped by every change to the loaded run the object references do not show (a send's re-read, a re-read). */
let loadedVersion = 0;
/** How the loaded run came back after a restart ("" = it was pulled in this process). Shown on GET /mcp/status. */
let loadedRestored = "";
// The export build in flight, keyed by the dataset objects it was built from (see GET /mcp/export).
let exportInFlight: { key: readonly unknown[]; p: Promise<Buffer>; full: boolean } | null = null;
// The last "parsed" / "index_done" events, kept so a page opened AFTER the run (a refresh,
// a hub restart's reconnect, a second browser) can replay them via GET /mcp/last. The
// numbers used to arrive ONLY as live events, so every tile read "–" until the next run
// although the hub was holding the whole result (2026-10-07).
let lastParsedEvent: Record<string, unknown> | null = null;
let lastIndexEvent:  Record<string, unknown> | null = null;
// The last index run's PiRows (one per in-scope merchant read live). `null` = no index run
// yet — UNKNOWN, and `pi === null` excludes nobody (§0).
let piResults:    PiRow[] | null = null;
// PiRows for Blocked-on-Merchant adIDs. Kept OUT of `piResults` on purpose: every stat,
// bucket, denominator, and roster entry reads `piResults`, and those merchants
// are out of scope for all of it. Only the "Test Failed" sheet reads this.
let piBlockedResults: PiRow[] | null = null;
/**
 * Out-of-scope MCP merchants probed by the opt-in ingestion sweep. Read by the
 * "Merchant-Side Ingestion" sheet ONLY — never by a count, a denominator or another sheet.
 * `null` = the probe did not run (UNKNOWN); `[]` = it ran and found nobody.
 */
let piOutOfScopeResults: PiRow[] | null = null;
/**
 * Browser verdicts for the storefront-suspect merchants, keyed by adID.
 *
 * `null` = the probe DID NOT RUN (opt-in, off by default) — UNKNOWN, and every surface
 * says so rather than reporting nobody as down. An empty Map = it ran and no merchant
 * carried a storefront-existence blocker. Collapsing those two would turn "we did not
 * look" into "we looked and everything is fine".
 */
let storefrontProbes: Map<string, StorefrontProbe> | null = null;
/** The dataset `storefrontProbes` was run against — the ✅ Fix Queue reads the probes only for it,
 *  so a later run that skipped the probe never turns an old INACCESSIBLE into a Store Unavailable move. */
let storefrontProbesFor: ParsedResult | null = null;
/**
 * Browser verdicts for the Blocked on Safety merchants whose safety verdict is Closed*
 * (2026-12-09) — `POST /mcp/safety-probe`, keyed by adID. Same three-way contract as
 * `storefrontProbes`: null = not probed (UNKNOWN). `safetyProbesFor` pins it to the dataset
 * it was run against, so a new pull never inherits another population's verdicts.
 */
let safetyProbes: Map<string, StorefrontProbe> | null = null;
/**
 * PiRows of the Blocked on Merchant + JS-enabled merchants (2026-12-09) — read by the index
 * run ONLY to look for a block reason, split out like `piOutOfScopeResults` and read by the
 * `Blocked on Merchant - Action` sheet and NOTHING else. null = no index run (UNKNOWN).
 * `piBomFor` pins it to the dataset it was read for.
 */
let piBomResults: PiRow[] | null = null;
let piBomFor: ParsedResult | null = null;
let safetyProbesFor: ParsedResult | null = null;
let safetyProbeRunning = false;
/**
 * JS Unknown storefront probe (2026-12-10, ops: "for JS unknown we need to check accessibility —
 * most of them are not accessible, so I am moving them to Store Unavailable"). null = NOT probed
 * (UNKNOWN); pinned to the dataset it was run for. Filled by POST /mcp/js-unknown-probe, or by the
 * index run when 'Probe storefronts' is ticked.
 */
let jsuProbes: Map<string, StorefrontProbe> | null = null;
let jsuProbesFor: ParsedResult | null = null;
let jsuProbeRunning = false;
/**
 * Blocked on Merchant + webhooks not registered — storefront probe (2026-12-11, ops: "a lot of
 * Blocked on Merchant came up for webhooks — check if the site is accessible, if not move to Store
 * Unavailable"). null = NOT probed (UNKNOWN); pinned to its dataset. POST /mcp/bom-webhook-probe.
 */
let bomWhProbes: Map<string, StorefrontProbe> | null = null;
let bomWhProbesFor: ParsedResult | null = null;
let bomWhProbeRunning = false;
/** A DONE check after a re-check that cleared (2026-12-17). Off: FIX_QUEUE_AUTO_DONE=off. */
const AUTO_DONE_AFTER_VERIFY = autoFlagOn(process.env.FIX_QUEUE_AUTO_DONE);
/** The storefront checks an index run starts by itself (2026-12-17). Off: FIX_QUEUE_AUTO_PROBE=off. */
const AUTO_PROBE_AFTER_INDEX = autoFlagOn(process.env.FIX_QUEUE_AUTO_PROBE);
let autoProbe: { running: boolean; step: string; done: string[]; startedAt: string } = { running: false, step: "", done: [], startedAt: "" };
/**
 * "Check stores, then register" (2026-12-15, ops): storefronts opened for walk rows the ≥12-topic
 * webhook stop holds — whatever their state (Pending included). UP only UNLOCKS the walk's webhook
 * registration; nothing here ever becomes a Store Unavailable move (that stays bomWhProbes' job, for
 * the states it may move). Merged per adID; a NEW Map on every change (the coverage cache keys on it).
 * POST /mcp/fix-queue/store-check.
 */
let wsProbes: Map<string, StorefrontProbe> | null = null;
let wsProbesFor: ParsedResult | null = null;
let wsProbeRunning = false;
/**
 * A browser storefront probe is running (webhook · JS Unknown · Blocked on Safety). They share
 * `piCancelFlag` with the pull / index run, so none may start while another is in flight.
 */
const probeBusy = () => bomWhProbeRunning || jsuProbeRunning || safetyProbeRunning || wsProbeRunning;
/**
 * Last coverage answer, reused while nothing it reads has changed (the Overview asks on every open).
 * Keyed by object identity of every input + a 60 s ceiling (the ledger / escalations file can move).
 */
let covCache: { keys: unknown[]; at: number; body: object } | null = null;
const COV_CACHE_MS = 60_000;
let piRunning    = false;  // an index run (per-merchant onboarding-summary + Discussion reads) is in progress
let piCancelFlag  = false;  // set by POST /mcp/cancel; the run loop checks it between merchants
let liveRunning   = false;   // realtime /mcp/live load (brand list + readiness) in progress
// Heartbeat — when the last `mcp` event left the server, so the tab can tell a slow run
// from a frozen one (or from a page that merely missed `index_done`). 0 = none yet.
let runStartedAt  = 0;
let lastEventAt   = 0;
let lastEventType = "";
/** The pull / index run / storefront checks as one progress card (activity.ts, 2026-12-18). Its summary stays until the next run. */
let activity: Activity | null = null;
let activityTitle = "";
/** The last check a person (or the sweep) started — Re-read · DONE check · storefront checks. Shown on the dock beside the run's card. */
let lastCheck: CheckTask | null = null;
const probeSummary = (got: Map<string, { verdict: string }>, targets: number) => probeTally([...got.values()].map(p => p.verdict), targets);

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Normalises a header / status for comparison: lower-case, whitespace + "_" + "-" removed ("Merchant_Testing" → "merchanttesting"). */
function norm(s: string): string {
  return String(s ?? "").toLowerCase().replace(/[\s_\-]/g, "");
}

/** Reads a whole request body into one Buffer (used by the .xlsx upload route). */
function readBodyBuffer(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data",  (c: Buffer) => chunks.push(c));
    req.on("end",   () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/**
 * Locates a column by any of its known header spellings, compared via `norm()`.
 * @returns the header AS IT APPEARS in the sheet, or "" when none matched — callers treat ""
 *          as "column absent" (UNKNOWN), never as a blank cell.
 */
function findKey(headers: string[], candidates: string[]): string {
  const normCandidates = candidates.map(norm);
  for (const h of headers) {
    if (normCandidates.includes(norm(h))) return h;
  }
  return "";
}

/** One cell as trimmed text; a missing key reads "" (callers must tell absent column from blank via the key). */
function cellVal(row: RawRow, key: string): string {
  return String(row[key] ?? "").trim();
}

/** Blank-like cell: "", "null", "undefined", "n/a" (case-insensitive) — the export writes these as text. */
function isEmpty(val: string): boolean {
  const v = val.toLowerCase();
  return v === "" || v === "null" || v === "undefined" || v === "n/a";
}

/**
 * Pull the `status` field out of a CosmosMetadata cell. The cell is a JSON blob
 * like {"status":"ClarityAppInstalled", ...}; some out-of-scope states (e.g.
 * ClarityAppInstalled) only live here, not in the top-level Status column.
 * Tries JSON.parse first, falls back to a regex for malformed / partial JSON.
 */
function extractCosmosStatus(cell: string): string {
  // Empty cell ⇒ "" (callers read "" as UNKNOWN, never as a status).
  if (!cell) return "";
  try {
    const obj = JSON.parse(cell);
    if (obj && typeof obj === "object" && (obj as { status?: unknown }).status != null) {
      return String((obj as { status?: unknown }).status);
    }
  } catch { /* not clean JSON — fall through to regex */ }
  // Regex fallback for truncated / malformed JSON: matches `"status": "Shipped"` → Shipped.
  const m = cell.match(/"status"\s*:\s*"([^"]*)"/i);
  return m ? m[1] : "";
}

/**
 * CosmosMetadata `isEligible`, verbatim — "" when the key is absent or the cell is unreadable.
 * On the 2026-09-11 MCP pull it was a STRING on all 1,478 rows ("Eligible" 1,471 · "InProgress"
 * 6 · "NotEligible" 1), not the boolean `status-check.ts` assumes.
 */
export function extractCosmosEligibility(cell: string): string {
  if (!cell) return "";
  try {
    const obj = JSON.parse(cell);
    if (obj && typeof obj === "object") {
      const v = (obj as { isEligible?: unknown }).isEligible;
      return v === undefined || v === null ? "" : String(v);
    }
  } catch { /* not clean JSON — fall through to regex */ }
  // Regex fallback: matches `"isEligible":"Eligible"` or an unquoted `"isEligible":true`.
  const m = cell.match(/"isEligible"\s*:\s*"?([^",}\s]*)"?/i);
  return m ? m[1] : "";
}

// ── Analytics project link (MerchantPortal Overview → CosmosMetadata.clarityProjectId) ──
//
// The Overview tab shows a merchant's Analytics project, and some merchants have none
// (2026-09-22, ops). It is the same field `team-map.ts` resolves per adID
// (`CosmosMetadata.clarityProjectId`) and reports as "No Analytics Project" — read here off
// the roster payload the export already holds, so the whole fleet is checked without one
// extra request and without scraping Analytics.
//
// ⚠ A missing project moves NO count and carves nobody out: it says nothing about whether
// the storefront works or whether we can act on the merchant. It is a reporting gap — the
// Analytics side of a merchant (sessions, team emails, the project link on Overview) is what
// is unreachable without it.

/** Analytics-link verdict: Linked (an id was read) · MISSING (blob read, no id) · UNKNOWN (not readable). */
export type ClarityProjectState = "Linked" | "MISSING" | "UNKNOWN";

/** `clarityProject()`'s answer — the state plus the id and a never-blank reason for the sheet. */
export interface ClarityProjectVerdict {
  state:     ClarityProjectState;
  projectId: string;   // verbatim, "" unless state is "Linked"
  reason:    string;   // why this verdict — never blank
}

/**
 * CosmosMetadata `clarityProjectId`, verbatim — "" when the key is absent, null or blank.
 * Same JSON-then-regex strategy as the other Cosmos readers.
 */
export function extractCosmosClarityProject(cell: string): string {
  if (!cell) return "";
  try {
    const obj = JSON.parse(cell);
    if (obj && typeof obj === "object") {
      const v = (obj as { clarityProjectId?: unknown }).clarityProjectId;
      const id = v === undefined || v === null ? "" : String(v).trim();
      // "undefined" / "null" / "n/a" reach us as TEXT on some rows — a placeholder is not
      // an id, and treating one as a linked project hides the gap this check exists to find.
      return isEmpty(id) ? "" : id;
    }
  } catch { /* not clean JSON — fall through to regex */ }
  const m = cell.match(/"clarityProjectId"\s*:\s*"?([^",}\s]*)"?/i);
  const v = m ? m[1].trim() : "";
  return isEmpty(v) ? "" : v;
}

/**
 * Is a Analytics project linked to this merchant?
 *
 * ⚠ MISSING and UNKNOWN are different answers and are never merged (Domain Rule 0). The key
 * is only "absent" when the blob could actually be READ: a row with no CosmosMetadata
 * column, an empty cell, or a blob that neither parses nor matches proves nothing about the
 * merchant, and reporting it as missing would send somebody to create a project that may
 * already exist.
 */
export function clarityProject(cosmosCell: string, hasCosmosColumn: boolean): ClarityProjectVerdict {
  if (!hasCosmosColumn) {
    return { state: "UNKNOWN", projectId: "", reason: "the extract carries no CosmosMetadata column — the Analytics link could not be read at all" };
  }
  const cell = (cosmosCell || "").trim();
  if (!cell) {
    return { state: "UNKNOWN", projectId: "", reason: "this row's CosmosMetadata cell is empty — nothing was read, which is not the same as no project" };
  }
  const pid = extractCosmosClarityProject(cell);
  if (pid) return { state: "Linked", projectId: pid, reason: "" };
  // The id was not found: MISSING only if the blob actually parsed as an object; otherwise UNKNOWN.
  let readable = false;
  try { const o = JSON.parse(cell); readable = typeof o === "object" && o !== null; } catch { readable = false; }
  return readable
    ? { state: "MISSING", projectId: "", reason: "CosmosMetadata was read and carries no clarityProjectId — the merchant has no Analytics project on the MerchantPortal Overview" }
    : { state: "UNKNOWN", projectId: "", reason: "CosmosMetadata could not be parsed and names no clarityProjectId — UNREADABLE, not proof the project is absent" };
}

/** The five eligibility buckets the Summary counts; only "Eligible" is in scope (§2). */
export type EligibilityBucket = "Eligible" | "Not Eligible" | "In Progress" | "Unknown" | "Other";

/**
 * THE eligibility rule (2026-09-11, per ops): only `"isEligible": "Eligible"` is in scope.
 * Everything else is bucketed and never guessed — an absent key is UNKNOWN (never Eligible),
 * and a value nobody has named is OTHER, shown verbatim rather than folded into Not Eligible.
 */
export function eligibilityBucket(raw: string): EligibilityBucket {
  const n = norm(raw);
  if (n === "eligible")                          return "Eligible";
  if (n === "noteligible" || n === "ineligible") return "Not Eligible";
  if (n === "inprogress")                        return "In Progress";
  if (n === "")                                  return "Unknown";
  return "Other";
}

/**
 * The export scope of one raw row — ONE predicate, read by `categorize` and by Safety Cleared
 * Not Progressed, so the two can never disagree about who is in.
 *
 *   "state"       — not Shipped · Flighting · Merchant Testing · Processing, or a KNOWN
 *                   non-main state nested in CosmosMetadata (checked first: no row anywhere)
 *   "eligibility" — a main-scope state whose CosmosMetadata isEligible is not "Eligible"
 *   "in"          — tracked
 *
 * A Cosmos status the band table does not know (the live payload says "Onboarded") is never
 * allowed to exclude — it would empty the export.
 */
/**
 * MCP membership — the one definition, shared by the BA-upgrade report and the
 * out-of-scope ingestion probe so the two can never disagree about who is MCP.
 *
 * `expKey === ""` means the extract carries no Experience column: membership is
 * **UNVERIFIABLE**, every row passes, and the caller MUST say so (`mcpVerified: !!expKey`)
 * rather than presenting the result as a confirmed MCP population.
 */
export const isMcpExperienceRow = (row: RawRow, expKey: string): boolean =>
  !expKey || cellVal(row, expKey).toUpperCase() === "MCP";

// (The doc comment for exportScopeOf is the block above isMcpExperienceRow that begins
// "The export scope of one raw row" — the two doc comments sit stacked.)
export function exportScopeOf(row: RawRow, statusKey: string, cosmosKey: string): "in" | "state" | "eligibility" {
  const cosmos       = cosmosKey ? cellVal(row, cosmosKey) : "";
  const cosmosStatus = extractCosmosStatus(cosmos);
  const cosmosPri    = cosmosStatus ? statePriority(cosmosStatus).pri : null;
  // State gate first: the top-level Status must be P1–P3, AND a Cosmos status the band table
  // KNOWS must be P1–P3 too (an unknown Cosmos status has pri null and never excludes).
  // (2026-12-09: the Cosmos check reads the same whitelist — a Cosmos status of a main-scope
  // P4 / Bug Fixing state no longer excludes.)
  if (!inMainScope(cellVal(row, statusKey)) || (cosmosPri !== null && !inMainScope(cosmosStatus))) return "state";
  // Then eligibility — absent / unreadable isEligible is "Unknown", which is NOT in scope.
  if (eligibilityBucket(extractCosmosEligibility(cosmos)) !== "Eligible") return "eligibility";
  return "in";
}

/**
 * Pull the merchant `createdAt` ISO timestamp out of a CosmosMetadata cell — the
 * brand's onboarding/creation time, used to tell NEW merchants apart from
 * long-standing ones. Same JSON-then-regex strategy as extractCosmosStatus.
 */
function extractCosmosCreatedAt(cell: string): string {
  if (!cell) return "";
  try {
    const obj = JSON.parse(cell);
    if (obj && typeof obj === "object" && (obj as { createdAt?: unknown }).createdAt != null) {
      return String((obj as { createdAt?: unknown }).createdAt);
    }
  } catch { /* not clean JSON — fall through to regex */ }
  const m = cell.match(/"createdAt"\s*:\s*"([^"]*)"/i);
  return m ? m[1] : "";
}

/** ISO timestamp → "YYYY-MM-DD" (date-only, for clean Excel filter/sort); "" if unparseable. */
function ymd(iso: string): string {
  const m = String(iso ?? "").match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : "";
}

// ── Core parser: upload → ParsedResult ───────────────────────────────────────────
// parseAndCategorize() reads an uploaded .xlsx; categorize() is the shared scope + readiness
// split used by BOTH the upload path and the live pull, so they produce identical results.
// ── Core parser ───────────────────────────────────────────────────────────────

/** Parses an upload as xlsx; on failure retries as UTF-8 text (a .csv export) via SheetJS's string reader. */
function readWorkbook(buf: Buffer): XLSX.WorkBook {
  try {
    return XLSX.read(buf, { type: "buffer" });
  } catch {
    return XLSX.read(buf.toString("utf-8"), { type: "string" });
  }
}

/**
 * POST /mcp/upload's parser: picks the sheet (an "Index" sheet if this is a re-uploaded MCP
 * export, else the first), reads rows with blanks as "", and hands off to `categorize`.
 * Throws on an empty sheet — an upload with no rows must never read as "no issues".
 */
export function parseAndCategorize(buf: Buffer): ParsedResult {
  const wb = readWorkbook(buf);
  // Prefer an "Index" sheet if the upload is already an MCP output; else sheet 1.
  const sheetName = wb.SheetNames.find(n => n.toLowerCase() === "index") ?? wb.SheetNames[0];
  // A prior MCP export carries a "Summary" sheet — its Index sheet is in-scope only,
  // so Removed / Not Safe will legitimately be 0 when such a file is re-uploaded.
  const reupload  = wb.SheetNames.some(n => n.toLowerCase() === "summary")
                 && wb.SheetNames.some(n => n.toLowerCase() === "index");
  const ws  = wb.Sheets[sheetName];
  const raw = XLSX.utils.sheet_to_json<RawRow>(ws, { defval: "" });

  if (raw.length === 0) throw new Error("Uploaded file has no data rows.");
  // An upload has no pull of its own: a Blocked row is carved out like a live pull's (stateShownBy, 2026-12-18) — counted
  // on the Summary ("Other states — their own pulls"), never dropped.
  const stKey = Object.keys(raw[0] ?? {}).find(k => k.trim().toLowerCase() === "status");
  if (stKey) for (const r of raw) { const st = String(r[stKey] ?? "").trim(); if (st && !stateShownBy(st, undefined)) r.StateExcluded = st; }
  if (raw.length && raw.every(r => r.StateExcluded))
    throw new Error(`Every row of this upload is Blocked on Safety / Blocked on Merchant — those states are read only by their own pulls. Run "${LIVE_DATASETS.mcp.label}" (MCP) or "${LIVE_DATASETS.blocked_safety_nonmcp.label}" / "${LIVE_DATASETS.blocked_merchant_nonmcp.label}" (non-MCP).`);
  return categorize(raw, { sheetName, sheetNames: wb.SheetNames, reupload });
}

/** "WordPress 3 · Wix 1" — the excluded-platform rows counted by the platform they carry. */
/** "Blocked on Merchant 812 · Blocked on Safety 72" — the state-excluded rows by state. */
export function stateExcludedBreakdown(rows: RawRow[]): string {
  const by = new Map<string, number>();
  for (const r of rows) { const k = String(r.StateExcluded ?? "?"); by.set(k, (by.get(k) ?? 0) + 1); }
  return [...by].map(([k, n]) => `${k} ${n}`).join(" · ");
}
export function excludedBreakdown(rows: RawRow[]): string {
  const by = rows.reduce((m, r) => m.set(r.PlatformExcluded || "?", (m.get(r.PlatformExcluded || "?") ?? 0) + 1), new Map<string, number>());
  return [...by].map(([p, n]) => `${p} ${n}`).join(" · ");
}

/**
 * Run the in-scope filter + readiness categorisation over a row set. Shared by the
 * uploaded-export path (parseAndCategorize) and the realtime API path (/mcp/live),
 * so both feed identical ParsedResult into summarize / buildOutputExcel.
 */
export function categorize(
  raw: RawRow[],
  meta: {
    sheetName: string; sheetNames: string[]; reupload: boolean; datasetSlug?: string;
    /** What was pulled, in words — see LiveDataset.population. */
    population?: string; datasetLabel?: string;
    /** Default true — see ParsedResult.baselineEligible. */
    baselineEligible?: boolean;
    /** Default "" (the MCP root) — see ParsedResult.snapshotNs. */
    snapshotNs?: string;
    /** Retrigger-only run: these states ARE the scope (no eligibility / safety gate). */
    retriggerStates?: readonly string[];
    /** LiveDataset.workbook — "bugfix" adds the Bug Fixing worklist to the retrigger-only workbook. */
    workbook?: RetriggerWorkbook;
    /** LiveDataset.extraScope — scope beside the main whitelist, no eligibility / safety gate. */
    extraScope?: readonly string[];
  },
): ParsedResult {
  // Guard: an empty pull/upload must fail loudly, never categorise into "no issues".
  if (raw.length === 0) throw new Error("No data rows.");
  // WordPress + Wix (LiveDataset.excludePlatforms): carved out BEFORE anything reads the rows, so
  // no sheet, count or scanner of `allRows` ever sees them. Counted, never silent.
  const platformExcluded = raw.filter(r => r.PlatformExcluded);
  if (platformExcluded.length > 0) {
    raw = raw.filter(r => !r.PlatformExcluded);
    if (raw.length === 0) throw new Error(`No data rows — all ${platformExcluded.length} pulled merchant(s) are on an excluded platform (${excludedBreakdown(platformExcluded)}).`);
  }
  // States left to their own pulls (LiveDataset.excludeStates): carved out the same way — counted, never silent.
  const stateExcluded = raw.filter(r => r.StateExcluded);
  if (stateExcluded.length > 0) {
    raw = raw.filter(r => !r.StateExcluded);
    if (raw.length === 0) throw new Error(`No data rows — all ${stateExcluded.length} pulled merchant(s) are in a state left to its own pull.`);
  }
  // Retrigger-only run (Waitlisted / Bug Fixing / Pending): its states replace the P1–P3 whitelist.
  const rtStates = meta.retriggerStates?.length ? new Set(meta.retriggerStates.map(norm)) : null;
  const xtStates = !rtStates && meta.extraScope?.length ? new Set(meta.extraScope.map(norm)) : null;

  const headers = Object.keys(raw[0]);

  // Locate every column by its known spellings ("" = absent ⇒ that signal is UNKNOWN downstream).
  const adIdKey   = findKey(headers, ["adid", "adID", "Ad ID", "advertiserid", "Advertiser ID", "AdvertiserId"]);
  const statusKey = findKey(headers, ["status", "Status"]);
  const cosmosKey = findKey(headers, ["cosmosmetadata", "CosmosMetadata", "Cosmos Metadata"]);
  const safetyKey = findKey(headers, ["safetycheckstatus", "SafetyCheckStatus", "Safety Check Status"]);
  const e2Key     = findKey(headers, ["enrichmentstage2status", "EnrichmentStage2Status"]);
  const bvKey     = findKey(headers, ["isbrandvoiceenabled",    "IsBrandVoiceEnabled"]);
  const ccKey     = findKey(headers, ["isclientconfigenabled",  "IsClientConfigEnabled"]);
  // Optional — present on the live pull and on portal exports, absent on hand-made files.
  // "" means the population CANNOT be verified as MCP; callers must say so, never assume.
  const expKey    = findKey(headers, ["experience", "Experience"]);
  // Three platforms: Shopify · WooCommerce · WordPress. WordPress runs the CONTENT agent.
  // Absent on hand-made files ⇒ platform stays UNKNOWN for non-Shopify rows, never "WooCommerce".
  const platKey   = findKey(headers, ["platform", "Platform"]);
  const akKey     = findKey(headers, ["agentkind", "AgentKind", "Agent Kind", "agent"]);

  // adID and Status are the only hard requirements — without them nothing can be scoped.
  if (!adIdKey)   throw new Error("Column 'adID' not found in uploaded file. Headers: " + headers.join(", "));
  if (!statusKey) throw new Error("Column 'Status' not found in uploaded file. Headers: " + headers.join(", "));

  const outOfScope:          RawRow[] = [];
  const safetyExcluded:      RawRow[] = [];
  const safetyOverrideKept:  RawRow[] = [];
  const safetyGateSkipped:   RawRow[] = [];
  const notEligible:         RawRow[] = [];
  const inScope:             RawRow[] = [];
  const enrichmentFailed:     RawRow[] = [];
  const enrichmentMissing:    RawRow[] = [];
  const enrichmentInProgress: RawRow[] = [];
  const brandVoiceMissing:   RawRow[] = [];
  const clientConfigMissing: RawRow[] = [];
  const inScopeAdIds:        string[] = [];
  const blockedOnMerchant:      RawRow[] = [];
  const blockedOnMerchantAdIds: string[] = [];
  const seenAdId = new Set<string>();
  // adIDs carved out by state / eligibility / safety — MCP rows only. Narrowed at the end
  // to the ones that are NOT also in scope on some other row, because a duplicated adID
  // must never be probed as though it were out of scope.
  const carvedAdIds = new Set<string>();

  // The scope cascade, one row at a time: state → eligibility → safety → in scope. Each gate
  // pushes into a named bucket and `continue`s, so every removed row is counted (§2).
  for (const row of raw) {
    // EXPORT MAIN SCOPE (2026-09-11, per ops): Shipped · Flighting · Merchant Testing ·
    // Processing — `inMainScope()`, cut from the one state-band table in retrigger-policy.
    // A WHITELIST: the old blacklist (OUT_OF_SCOPE_STATUSES) let Bug Fixing, Pending and any
    // state nobody had named straight into every sheet — 170 Bug Fixing rows on 2026-09-11.
    // The CosmosMetadata-nested status still excludes when it names a KNOWN non-main state
    // (ClarityAppInstalled lives only in Cosmos); a Cosmos value the band table does not
    // know is never allowed to empty the export.
    const status       = cellVal(row, statusKey);
    const cosmosStatus = cosmosKey ? extractCosmosStatus(cellVal(row, cosmosKey)) : "";
    // A retrigger-only run's scope is its own states — the main-scope whitelist would carve
    // every Waitlisted row out. Everything else still lands in `outOfScope`, counted.
    const extra        = !!xtStates && xtStates.has(norm(status));
    const scope        = rtStates ? (rtStates.has(norm(status)) ? "in" : "state")
                                  : extra ? "in" : exportScopeOf(row, statusKey, cosmosKey);
    if (scope === "state") {
      // No re-attach: out of the main scope means no row on any sheet (Test Failed included).
      outOfScope.push(row);
      if (isMcpExperienceRow(row, expKey)) carvedAdIds.add(cellVal(row, adIdKey));
      continue;
    }
    // ELIGIBILITY (2026-09-11, per ops): only CosmosMetadata `"isEligible": "Eligible"` is
    // tracked. Checked AFTER the state gate, so an out-of-scope state still shows nowhere.
    if (scope === "eligibility") {
      notEligible.push(row);
      if (isMcpExperienceRow(row, expKey)) carvedAdIds.add(cellVal(row, adIdKey));
      continue;
    }

    // SafetyCheckStatus gate — only "Safe" stays in scope. Everything else
    // (ClosedOther, ClosedUnavailable, Inconclusive, Not Run, SitescrapeFailed,
    // SkipNoProducts, Unsafe, and empty) is excluded.
    // Not on a retrigger-only run: the step write path (Merchant Fixer) has no safety gate, so
    // the list it reads must not have one either. Safety rides on the row as a column instead.
    // Blocked on Safety (in the main scope since 2026-12-09) skips this gate — its verdict is
    // the reason it is blocked, and filtering on it would remove the whole state again.
    const bosSkip = !rtStates && safetyKey && norm(status) === "blockedonsafety" && norm(cellVal(row, safetyKey)) !== "safe";
    if (bosSkip) safetyGateSkipped.push(row);
    if (!rtStates && !extra && !bosSkip && safetyKey && norm(cellVal(row, safetyKey)) !== "safe") {
      // ATS override (CosmosMetadata.safetyOverride): the portal shows "Cleared" whatever the
      // automated verdict says, and the portal's verdict wins. Only a FOUND override keeps the
      // row; an unreadable blob is UNKNOWN and stays excluded, exactly as before this rule.
      if (cosmosKey && safetyOverrideOf(cellVal(row, cosmosKey)).state === "found") {
        safetyOverrideKept.push(row);
      } else {
      safetyExcluded.push(row);
      if (isMcpExperienceRow(row, expKey)) carvedAdIds.add(cellVal(row, adIdKey));
      continue;
      }
    }

    // ── Row is IN SCOPE from here on: record it, then bucket its readiness signals.
    inScope.push(row);

    const adId = cellVal(row, adIdKey);
    // First occurrence of an adID wins — the live index run reads each merchant once.
    if (adId && !seenAdId.has(adId)) { seenAdId.add(adId); inScopeAdIds.push(adId); }

    // No EnrichmentStage2 column ⇒ no enrichment bucket at all (UNKNOWN, not "all Completed").
    if (e2Key) {
      // "Completed" → ok, "Failed"/Error → Failed, queued/started/in-progress →
      // InProgress (split out of Missing), anything else (empty / NotStarted) → Missing.
      const val = cellVal(row, e2Key).trim();
      if (ENRICHMENT_FAILED_RE.test(val))      enrichmentFailed.push(row);
      else if (/^completed$/i.test(val))       { /* ok — not an issue */ }
      else if (isEnrichmentInProgress(val))    enrichmentInProgress.push(row);
      else                                     enrichmentMissing.push(row);
    }

    // BrandVoice / ClientConfig are not expected on a Waitlisted merchant (they
    // haven't progressed that far) — flagging them "missing" is noise. Waitlisted
    // stays IN scope for enrichment / roster / BA-upgrade; only these two buckets
    // exclude it. Checks both top-level Status and the Cosmos-nested status.
    const isWaitlisted = norm(status) === "waitlisted" || norm(cosmosStatus) === "waitlisted";

    if (bvKey && !isWaitlisted) {
      const val = cellVal(row, bvKey);
      if (isEmpty(val)) brandVoiceMissing.push(row);
    }

    if (ccKey && !isWaitlisted) {
      const val = cellVal(row, ccKey);
      if (isEmpty(val)) clientConfigMissing.push(row);
    }
  }

  // Register what the portal SAID about each merchant's platform, so platformOf() reports
  // rather than infers. Cleared each parse — a stale entry would relabel the next dataset.
  PLATFORM_BY_AD.clear();
  if (platKey || akKey) {
    for (const r of raw) {
      const ad = cellVal(r, adIdKey).trim().toLowerCase();
      if (!ad) continue;
      PLATFORM_BY_AD.set(ad, {
        platform:  platKey ? cellVal(r, platKey).trim() : "",
        agentKind: akKey   ? cellVal(r, akKey).trim()   : "",
      });
    }
  }

  // Date stamp MMDDYYYY (local time) — names the workbook, e.g. 12082026_MCP.xlsx.
  const now   = new Date();
  const mm    = String(now.getMonth() + 1).padStart(2, "0");
  const dd    = String(now.getDate()).padStart(2, "0");
  const yyyy  = now.getFullYear();
  const date  = `${mm}${dd}${yyyy}`;

  return {
    headers, allRows: raw, platformExcluded, stateExcluded,
    inScope, outOfScope, safetyExcluded, safetyOverrideKept, safetyGateSkipped, notEligible,
    enrichmentFailed, enrichmentMissing, enrichmentInProgress, brandVoiceMissing, clientConfigMissing,
    inScopeAdIds,
    // An adID that is in scope on ANY row is never treated as carved out.
    outOfScopeAdIds: [...carvedAdIds].filter(a => a && !seenAdId.has(a)),
    blockedOnMerchant, blockedOnMerchantAdIds,
    adIdKey, statusKey, expKey, cosmosKey, safetyKey, e2Key, bvKey, ccKey,
    date,
    // The workbook is named for the population it holds — a Processing run that
    // downloads as "…_MCP.xlsx" is indistinguishable from the real MCP export on disk.
    filename: `${date}_${meta.datasetSlug || "MCP"}.xlsx`,
    // An UPLOADED file states no population — it is whatever the person exported, and
    // saying so is the honest answer (never "MCP, every state", which would be a guess).
    population:   meta.population   ?? "",
    datasetLabel: meta.datasetLabel ?? "",
    baselineEligible: meta.baselineEligible ?? true,
    snapshotNs: meta.snapshotNs ?? "",
    ...(rtStates ? { retriggerOnly: {
      states: [...meta.retriggerStates!],
      // The retrigger-only run's bands, deduplicated and sorted (e.g. Waitlisted → [5]); a state
      // with no band (pri null) is dropped here — the guardrail is asked only about known bands.
      priorities: [...new Set(meta.retriggerStates!.map(s => statePriority(s).pri).filter((p): p is Exclude<typeof p, null> => p !== null))].sort() as number[],
      ...(meta.workbook ? { workbook: meta.workbook } : {}),
    } } : {}),
    sheetName: meta.sheetName, sheetNames: meta.sheetNames, reupload: meta.reupload,
  };
}

// ── Readiness verdicts: enrichment / blocker text / state groups ─────────────────────
// The per-merchant enrichment verdict and the "why is enrichment not Completed" text that
// rides on EnrichmentStage2 Issues, plus the shared state-group split (Shipped+Flighting /
// Merchant Testing / Processing / other) every enrichment and onboarding count is cut by.
// ── Excel builder ─────────────────────────────────────────────────────────────

/** Column widths for a header row: header length + 2, minimum 18 characters. */
function autoWidths(headers: string[]): XLSX.ColInfo[] {
  return headers.map(h => ({ wch: Math.max(String(h).length + 2, 18) }));
}

/** Header-row AutoFilter — row 1 sort/filter dropdowns across the whole sheet. */
function addAutoFilter(ws: XLSX.WorkSheet): void {
  if (ws["!ref"]) ws["!autofilter"] = { ref: ws["!ref"] };
}

/**
 * Enrichment Stage 2 readiness verdict for a raw status string, mirroring the
 * portal Readiness tab EXACTLY: "Completed" → Completed, "Failed"/Error → Failed,
 * ANYTHING ELSE (null / empty / "Started" / "Queued") → Missing. There is no
 * in-progress / Queued state in the portal.
 */
function e2Verdict(val: string): "Completed" | "Failed" | "Missing" {
  const v = String(val ?? "").trim();
  if (/^completed$/i.test(v)) return "Completed";
  if (ENRICHMENT_FAILED_RE.test(v)) return "Failed";
  return "Missing";
}

/**
 * Explains WHY a brand's EnrichmentStage2 is not Completed, so the "issues" can be
 * triaged into actionable vs expected. Three distinct causes:
 *
 *  1. Real blocker — a failed ProductIngestion whose errorMessage names the root cause
 *     (e.g. "WooCommerce credentials not found for advertiser <adID>", Shopify
 *     401/UNAUTHORIZED, 404 dead store). Enrichment can't run until ingestion succeeds.
 *
 *  2. Enrichment SKIPPED (from the Discussion, enrichment_skipped_notification_processor)
 *     — "Enrichment was skipped (reason: X)". Surfaced verbatim, e.g. reason
 *     `already_triggered` (pipeline already ran it, so a re-trigger was a no-op).
 *     `not_live` is treated as the expected case (3) rather than a note.
 *
 *  3. EXPECTED (not a problem) — a Missing enrichment on a merchant that has NOT reached
 *     Shipped/Flighting. Per the onboarding flow, enrichment only triggers once the
 *     merchant ships; the merchant sets their own rollout % and we must NOT set it for
 *     them, so at rollout 0% they simply haven't gone live yet. Missing enrichment is
 *     only an actionable problem for Shipped + Flighting merchants.
 *
 * ⚠ THE COLUMN IS NEVER BLANK. A blank cell used to mean five different things — the
 * step that failed was not an *ingestion* step · a required step is MISSING rather than
 * failed · the merchant was never covered by the index run · the Discussion was never
 * read so a skip reason could not have shown · genuinely nothing wrong — and a reader
 * could not tell "we looked and found nothing" from "we never looked". Every one of
 * those now says which it is, and `blockerSource()` gives the sheet a filterable label.
 */
function enrichmentBlockerFor(piRow: PiRow | undefined, group: StateGroup, verdict: string): string {
  // Collapses whitespace/newlines so verbatim portal errors fit in one cell line.
  const clean = (s: string) => s.replace(/\s+/g, " ").trim();

  // 0. No PiRow at all — this adID was never covered by the index run, so NOTHING was
  //    read for it. The verdict on this row came from the uploaded export snapshot.
  //    Reported as UNKNOWN; asserting "no cause" for a merchant we never opened is how a
  //    real blocker ends up looking like a mystery.
  if (!piRow) {
    return verdict === "Missing" && group !== "shipped_flighting"
      ? "Not shipped — rollout 0% (merchant self-service; enrichment not triggered)"
      : "UNKNOWN — not covered by the index run; no onboarding payload was read for this merchant (verdict is from the uploaded export)";
  }

  // 0b. The payload itself was unreadable.
  if (piRow.verdict === "unknown" || piRow.verdict === "fetch_error") {
    return `UNKNOWN — the onboarding payload could not be read: ${clean(piRow.errorDetails || piRow.statusLabel)}`;
  }

  // 1. A FAILED STEP is the blocker. Ingestion first — it is the canonical upstream gate
  //    (no catalog ⇒ nothing to enrich) — but ANY failed step is reported, which is the
  //    gap that left this column blank: productIndexCreation, vectorindex*, enrichmentTrigger*,
  //    shopPoliciesConfig and "Advertiser eligibility check" do NOT match /ingest/.
  //    Verified-FALSE failures are skipped: a sticky reason on a step that has since
  //    succeeded is not why enrichment did not run (see verify.ts).
  // Prefer an ingestion step among the VERIFIED failures; else the earliest failed step overall.
  const real = verifiedFailedSteps(piRow);
  const pick = real.find(s => /ingest/i.test(s.stepName)) ?? primaryFailedStep(piRow);
  if (pick && pick.verified !== "stale") {
    const why   = clean(pick.errorMessage || "") || `step reads ${pick.status || "Failed"} with no error text`;
    const extra = real.length - 1;
    return `${pick.stepName} failed — ${why}${extra > 0 ? ` (+${extra} more failed step${extra > 1 ? "s" : ""})` : ""}`;
  }
  // The index run itself reports "not reached — blocked …" with the upstream error attached.
  if (piRow.verdict === "not_reached" && /blocked/i.test(piRow.statusLabel) && piRow.errorDetails) {
    return clean(piRow.errorDetails);
  }

  // 2. A required step is MISSING rather than failed — it has no row on the Onboarding
  //    tab at all, so no failed-step scan could ever have found it. Enrichment cannot run
  //    until it is registered (e.g. AdvertiserEnrichmentConfig).
  const miss = piRow.missingRequired ?? [];
  if (miss.length) {
    return `Onboarding step MISSING (never ran, not failed): ${miss.join(", ")} — enrichment cannot run until it is registered`;
  }

  // 3. Discussion says enrichment was SKIPPED — surface the reason so the sheet explains
  //    why enrichment did not (re-)run. `already_triggered` = the pipeline had already
  //    triggered it, so a (re-)trigger was a no-op (enrichment_skipped_notification_processor).
  //    `not_live` is the expected "not shipped yet" case handled in step 4.
  const skip = clean(piRow.enrichSkipReason ?? "");
  if (skip && !/not_live/i.test(skip)) {
    const when = piRow.enrichSkipAt ? ` @ ${piRow.enrichSkipAt}` : "";
    return `Enrichment skipped (reason: ${skip})${when}`;
  }

  // 4. Missing on a non-shipped merchant = expected (rollout 0%, merchant self-service).
  if (verdict === "Missing" && group !== "shipped_flighting") {
    return "Not shipped — rollout 0% (merchant self-service; enrichment not triggered)";
  }

  // 5. Nothing in the onboarding payload explains it. Whether that is a FINDING or a GAP
  //    depends entirely on whether the Discussion was read — and that is exactly the
  //    distinction the blank cell used to destroy.
  const falseOnly = falseErrorSteps(piRow).length > 0
    ? ` (the ${falseErrorSteps(piRow).length} error(s) the portal shows on this merchant were verified FALSE — see the Verification sheet)`
    : "";
  if (piRow.discussionRead) {
    return `No blocker found${falseOnly} — every onboarding step reads Success, no required step is missing, and the Discussion reports no enrichment-skipped event. Enrichment simply has not run: RETRIGGER.`;
  }
  return `UNKNOWN — no blocker in the onboarding payload${falseOnly}, and this merchant's Discussion was NOT read, so an "enrichment skipped (reason: …)" event would not show here. Not "no cause".`;
}

/**
 * A short, filterable label for WHERE the blocker text came from. Pairs with
 * `enrichmentBlockerFor` — filter this column to separate the four populations that a
 * blank cell used to merge: real failures · expected-by-design · actionable retriggers ·
 * and the two flavours of UNKNOWN.
 */
// Mirrors enrichmentBlockerFor's branches one-for-one; keep the two in step when editing.
function blockerSource(piRow: PiRow | undefined, group: StateGroup, verdict: string): string {
  if (!piRow) {
    return verdict === "Missing" && group !== "shipped_flighting"
      ? "Expected (not live)" : "UNKNOWN — not indexed";
  }
  if (piRow.verdict === "unknown" || piRow.verdict === "fetch_error") return "UNKNOWN — payload unreadable";
  const pick = verifiedFailedSteps(piRow).find(s => /ingest/i.test(s.stepName)) ?? primaryFailedStep(piRow);
  if (pick && pick.verified !== "stale") return /ingest/i.test(pick.stepName) ? "Failed step (ingestion)" : "Failed step (other)";
  if (piRow.verdict === "not_reached" && /blocked/i.test(piRow.statusLabel) && piRow.errorDetails) return "Failed step (ingestion)";
  if ((piRow.missingRequired ?? []).length) return "Missing step";
  const skip = (piRow.enrichSkipReason ?? "").trim();
  if (skip && !/not_live/i.test(skip)) return "Enrichment skipped (discussion)";
  if (verdict === "Missing" && group !== "shipped_flighting") return "Expected (not live)";
  return piRow.discussionRead ? "No blocker — RETRIGGER" : "UNKNOWN — discussion not read";
}

/** The four enrichment verdicts the hub shows — the portal's three plus InProgress recovered from Missing. */
export type EnrVerdict = "Completed" | "Failed" | "InProgress" | "Missing";

/**
 * The SINGLE source of truth for a brand's enrichment verdict: the LIVE Readiness-tab
 * value (PiRow.readinessEnrichmentStatus from /portal-api/merchants/readiness) when present,
 * else the export/Phase-1 snapshot. Mapped via e2Verdict (Completed/Failed/Missing).
 * Used everywhere (cards, sheets, State Readiness, BA Upgrade Ready) so every GUI
 * element reports the same number.
 *
 * DIVERGES from the portal on one point (by request): the portal collapses the
 * Readiness values `Queued` / `InProgress` into "Missing"; we recover those as
 * **InProgress**. The split is derived SOLELY from the Readiness value
 * (enrichmentStage2Status) — NOT the onboarding `enrichmentCompletion` step, which
 * reports "Started" for hundreds of brands whose Readiness is `null` (that step is a
 * different signal and over-counts in-progress). Readiness `null` / `NotStarted` /
 * empty stays Missing.
 */
function enrichmentVerdictFor(pr: PiRow | undefined, e2Snapshot: string): EnrVerdict {
  // `!== undefined` on purpose: a live readiness value of "" / null is still the LIVE answer and
  // must win over the export snapshot; only an absent field (never read) falls back.
  const readiness = pr?.readinessEnrichmentStatus !== undefined ? pr.readinessEnrichmentStatus : e2Snapshot;
  const base = e2Verdict(readiness);   // Completed | Failed | Missing (portal mirror)
  if (base !== "Missing") return base;
  // Queued / InProgress in the Readiness value → InProgress; null / NotStarted → Missing.
  if (isEnrichmentInProgress(readiness)) return "InProgress";
  return "Missing";
}

/**
 * Classify every in-scope brand (dedup by adID) into Failed / InProgress / Missing /
 * Completed enrichment rows, via enrichmentVerdictFor (live Readiness preferred). This
 * is the one place enrichment "issues" are counted. InProgress (queued/started) is
 * split out of Missing — a still-enriching brand is not a Missing issue.
 */
function enrichmentIssueRows(result: ParsedResult, pi: PiRow[] | null): { failed: RawRow[]; missing: RawRow[]; inProgress: RawRow[]; merchantBlocked: RawRow[]; okCount: number } {
  const { inScope, adIdKey, e2Key } = result;
  const piByAd = new Map((pi ?? []).map(r => [r.adID, r]));
  const failed: RawRow[] = [], missing: RawRow[] = [], inProgress: RawRow[] = [], merchantBlocked: RawRow[] = [];
  let okCount = 0;
  const seen = new Set<string>();
  for (const row of inScope) {
    // Dedup by adID — a merchant on several rows is counted once.
    const adID = cellVal(row, adIdKey);
    if (!adID || seen.has(adID)) continue;
    seen.add(adID);
    const pr = piByAd.get(adID);
    // MERCHANT-SIDE BLOCKED is NOT actionable on our side — enrichment can never run
    // until the merchant acts (re-OAuth, restore the host, allowlist our egress, expose the
    // REST route…). Pull the whole population out of the Failed/Missing problem set and
    // track it separately. Widened 2026-08-31 from the credential case alone to EVERY
    // merchant-side ingest blocker; a Shopify 502 / timeout / 429 / VectorIndex failure on the
    // same step is OURS and still lands in the buckets below.
    if (isMerchantBlocked(pr)) { merchantBlocked.push(row); continue; }
    // No EnrichmentStage2 column on the upload ⇒ "" ⇒ Missing (unless live readiness was read).
    const snap = e2Key ? cellVal(row, e2Key) : "";
    const v = enrichmentVerdictFor(pr, snap);
    if (v === "Failed") failed.push(row);
    else if (v === "InProgress") inProgress.push(row);
    else if (v === "Missing") missing.push(row);
    else okCount++;
  }
  return { failed, missing, inProgress, merchantBlocked, okCount };
}

/**
 * Enrichment reporting groups. Per engineering, enrichment is NOT applied to
 * non-shipped merchants — so the Missing/Failed enrichment signal is split by
 * lifecycle state for both the GUI and the export:
 *   shipped_flighting — Shipped + Flighting (enrichment expected)
 *   merchant_testing  — Merchant Testing (enrichment not yet applied)
 *   other             — every other in-scope state
 */
// (Four groups: the doc above predates "processing" being split out of "other".)
export type StateGroup = "shipped_flighting" | "merchant_testing" | "processing" | "other";

/** Display names for each StateGroup — used in tiles, log lines and Summary rows. */
const STATE_GROUP_LABELS: Record<StateGroup, string> = {
  shipped_flighting: "Shipped + Flighting",
  merchant_testing:  "Merchant Testing",
  processing:        "Processing",
  other:             "Other states",
};

/** Group order used by every table, log line and tile that walks the groups. */
const STATE_GROUP_ORDER: StateGroup[] = ["shipped_flighting", "merchant_testing", "processing", "other"];

/**
 * Maps a portal state to its reporting group (compared via `norm`). Anything not Shipped /
 * Flighting / Merchant Testing / Processing — including blank — is "other".
 */
export function stateGroup(status: string): StateGroup {
  const n = norm(status);
  if (n === "shipped" || n === "flighting") return "shipped_flighting";
  if (n === "merchanttesting") return "merchant_testing";
  if (n === "processing") return "processing";
  return "other";
}

/**
 * Enrichment does not run until the merchant is LIVE.
 *
 * Onboarding lets the merchant set their own rollout %; at 0% they have not shipped, and
 * enrichment is never triggered — so on Processing / Merchant Testing a **Missing**
 * enrichment is EXPECTED, not a backlog item, and retriggering it does nothing. (Same rule
 * as `isLiveState` in index-snapshot.ts, which already gates the roster
 * diffs.)
 *
 * **A FAILED enrichment is never "expected"** — see `enrichmentFailedRows`: something ran
 * and broke, in any state, and that is always worth reading.
 */
export function enrichmentExpectedMissing(group: StateGroup): boolean {
  return group !== "shipped_flighting";
}

/** Enrichment issue counts for one state group. */
interface EnrGroupCounts { failed: number; inProgress: number; missing: number; }
/** Enrichment issue counts per state group — the shape of `summary.enrichmentByGroup`. */
export type EnrByGroup = Record<StateGroup, EnrGroupCounts>;

/** A zeroed EnrByGroup (every group present, so a group with no rows still prints 0 — a real count). */
function emptyEnrByGroup(): EnrByGroup {
  return {
    shipped_flighting: { failed: 0, inProgress: 0, missing: 0 },
    merchant_testing:  { failed: 0, inProgress: 0, missing: 0 },
    processing:        { failed: 0, inProgress: 0, missing: 0 },
    other:             { failed: 0, inProgress: 0, missing: 0 },
  };
}

/**
 * Break enrichment issue rows down by state group (Shipped+Flighting / Merchant
 * Testing / Other). Counts are kept for the whole in-scope set (headline totals are
 * unchanged); only the DISPLAY is split.
 */
function enrichmentByGroup(
  enr: { failed: RawRow[]; inProgress: RawRow[]; missing: RawRow[] },
  statusKey: string,
): EnrByGroup {
  const g = emptyEnrByGroup();
  // Each issue row is attributed to the group of its own portal state.
  for (const r of enr.failed)     g[stateGroup(cellVal(r, statusKey))].failed++;
  for (const r of enr.inProgress) g[stateGroup(cellVal(r, statusKey))].inProgress++;
  for (const r of enr.missing)    g[stateGroup(cellVal(r, statusKey))].missing++;
  return g;
}

// ── Onboarding errors by state group ─────────────────────────────────────────
//
// Added 2026-08-25. Merchant Testing was ALWAYS in scope and its onboarding errors were
// always on the detail sheets — but every headline number was scoped to
// `shipped_flighting`, so an MT merchant with a broken onboarding run had no visible
// count anywhere. This splits the onboarding-error population by state group so each one
// has its own number.
//
// ⚠ ONBOARDING errors only. The enrichment carve-out is untouched: a MISSING enrichment
// before Live stays by design (ops rule — enrichment does not trigger until the merchant
// ships and sets a non-zero rollout %), and a FAILED enrichment stays tracked in every
// state. Nothing here moves `enrichmentIssues`.

/** Onboarding-error tallies for one state group — see onboardingErrorsByGroup. */
export interface OnbErrorGroup {
  merchants: number;   // in this state group, with ≥1 actionable onboarding error
  failed:    number;   // merchants with ≥1 FAILED step (verified — false errors excluded)
  missing:   number;   // merchants with ≥1 MISSING step
  noStatus:  number;   // merchants with ≥1 step present but carrying no status
  clean:     number;   // no actionable error (cosmetic Skipped / N-A timing do not count)
  notIndexed: number;  // no PiRow — UNKNOWN, never counted clean
  total:     number;   // every ACTIONABLE in-scope merchant in the group (excl. clientBlocked)
  /**
   * Client-blocked (WooCommerce credentials not found → merchant re-OAuth). Carved OUT of
   * `total` and every bucket — same "fully out of scope" rule readiness has applied since
   * 2026-07-27 — and counted here so the carve-out is visible rather than silent.
   */
  clientBlocked: number;
  /**
   * Carried actionable step errors, but the portal's own verdict is `isCompletedSuccessfully:
   * true` — the tab's "All onboarding steps completed successfully". The errors belong to a
   * superseded attempt, so the merchant is NOT an onboarding failure (2026-09-11, per ops).
   * Inside `total`, outside `merchants` and `clean`, named on "Onboarding Ignored (Complete)".
   * An UNKNOWN verdict is never counted here — it stays in `merchants`.
   */
  completeIgnored: number;
}
/** One OnbErrorGroup per StateGroup — the shape of `summary.onboardingByGroup`. */
export type OnbByGroup = Record<StateGroup, OnbErrorGroup>;

const emptyOnbGroup = (): OnbErrorGroup =>
  ({ merchants: 0, failed: 0, missing: 0, noStatus: 0, clean: 0, notIndexed: 0, total: 0, clientBlocked: 0, completeIgnored: 0 });

/**
 * Actionable onboarding gaps for one merchant — Failed / MISSING / no-status only.
 * Skipped and "Success but N/A timing" are reported on the Step Matrix but are NOT
 * errors: Entry Point Creation is routinely Skipped and Brand Voice Configuration
 * routinely reports no duration, so counting them would put every merchant on the list.
 */
export function actionableGaps(pr: PiRow | undefined, platform: string, agentKind = ""): StepGap[] {
  // NOTE: `stepGaps` returns undefined for an unread step table; `?? []` turns that into "no
  // gaps" here, so callers must handle the no-PiRow case themselves BEFORE calling this.
  return (stepGaps(pr, platform, agentKind) ?? [])
    .filter(g => g.kind === "failed" || g.kind === "missing" || g.kind === "no_status");
}

/**
 * Splits the in-scope merchants' onboarding errors by state group (added 2026-08-25 so
 * Merchant Testing errors have their own number). Per merchant, first match wins:
 * merchant-side blocked (out of total) → not indexed (UNKNOWN) → clean → Fully Onboarded
 * (completeIgnored, §4) → counted, with failed / missing / no-status flags.
 */
export function onboardingErrorsByGroup(result: ParsedResult, pi: PiRow[] | null): OnbByGroup {
  const { inScope, adIdKey, statusKey } = result;
  const piByAd = new Map((pi ?? []).map(r => [r.adID, r]));
  const out = {
    shipped_flighting: emptyOnbGroup(), merchant_testing: emptyOnbGroup(),
    processing: emptyOnbGroup(), other: emptyOnbGroup(),
  } as OnbByGroup;
  const seen = new Set<string>();
  // One merchant per adID, first in-scope row wins.
  for (const row of inScope) {
    const adID = cellVal(row, adIdKey);
    if (!adID || seen.has(adID)) continue;
    seen.add(adID);
    const g = out[stateGroup(cellVal(row, statusKey))];
    const pr = piByAd.get(adID);
    // Merchant-side blocked: the whole step table is downstream of an ingestion that can
    // never run without the merchant, so it is neither an onboarding error of ours nor
    // clean. Out of the total entirely, counted on its own line.
    if (isMerchantBlocked(pr)) { g.clientBlocked++; continue; }
    g.total++;
    if (!pr) { g.notIndexed++; continue; }     // UNKNOWN — never counted clean
    const gaps = actionableGaps(pr, platformOf(adID), agentKindOf(adID));
    if (gaps.length === 0) { g.clean++; continue; }
    // The portal says onboarding completed successfully — the gaps are leftovers, not
    // failures. `onboardingFully === true` only: an UNKNOWN verdict stays counted below.
    if (isFullyOnboarded(pr)) { g.completeIgnored++; continue; }
    g.merchants++;
    if (gaps.some(x => x.kind === "failed"))    g.failed++;
    if (gaps.some(x => x.kind === "missing"))   g.missing++;
    if (gaps.some(x => x.kind === "no_status")) g.noStatus++;
  }
  return out;
}

// ════════════════════════════════════════════════════════════════════════════════════
// ── Missing steps & the retrigger guardrail columns (§2c, §4b) ──────────────────────
// missingStepRows() is the source of the "Missing Steps (Action)" / "Retrigger Now" /
// "Held by Guardrail" sheets and of TODAY's DO NOW list. It reads the guardrail
// (`stepRetriggerDecision`) and the canonicaliser (`stepCandidates`) — the SAME pair the
// Merchant Fixer's write path reads, so the sheet can never promise a write the fixer refuses.
// ════════════════════════════════════════════════════════════════════════════════════
// ── Missing steps: what to trigger, and whether it was already triggered ──────
//
// Two questions this answers, both asked on 2026-08-21 while opening Processing and
// Merchant Testing as working states:
//   1. Which missing steps do I actually need to take care of? (Enrichment on a non-live
//      merchant is BY DESIGN — retriggering it does nothing until the merchant is Live.)
//   2. Was this one already triggered, and WHEN? — so the same step is not fired every run.

/**
 * One (merchant × MISSING step) row with two independent readings side by side: `action`
 * (the human work list) and `guard` / `autoEligible` (the automated write gate). Built only by
 * `missingStepRows`.
 */
export interface MissingStepRow {
  adID:      string;
  state:     string;
  group:     StateGroup;
  /** The portal's own missing-step name, verbatim. */
  step:      string;
  /** The retrigger API's key for it — "" when the step is not retriggerable. */
  stepKey:   string;
  /** Expected at this lifecycle state, so NOT a backlog item. */
  expected:  boolean;
  why:       string;  // human-readable reason for `action`
  lastTriggered: string;   // ISO; "" = no record
  triggerCount:  number;  // ledger count + Discussion manual-trigger count for this step
  /** Where `lastTriggered` came from — `hub ledger` · `discussion (manual)` · both · "". */
  triggerSource: string;
  /** Manual "triggered manually" entries from the Discussion for THIS step. */
  manualNote:    string;
  /** Manual triggers on the merchant that name no step — context, never a suppressor. */
  merchantNote:  string;
  /**
   * Manual triggers the pipeline DISCARDED ("Enrichment was skipped (reason: already_triggered)"
   * within seconds of the trigger). "" when none. A row with this note must never read
   * "Yes — never triggered": the trigger was sent, the pipeline threw it away (2026-09-15).
   */
  discardedNote: string;
  /** Was the merchant's Discussion read? false ⇒ an empty Discussion note is UNKNOWN, not "none". */
  discussionRead?: boolean;
  /** Yes / No + the reason — the column you filter to get a HUMAN work list. */
  action:    string;

  // ── The guardrail, from `retrigger-policy` ────────────────────────────────────
  // `action` above is the human work list ("should someone look at this?"). These three
  // are the AUTOMATED write gate ("will the Merchant Fixer fire this?") and they are
  // deliberately stricter — a step already tried once is a human's call, not a loop's.
  // Both readings sit on the row side by side; neither is quietly substituted for the
  // other, and both are cut from the SAME decision object so they cannot drift.
  /** "P1" … "P5" · "—" for an unknown state. */
  pri:       string;
  priLabel:  string;  // the band's long label, e.g. "Live"
  /** `decisionCell()` — "Yes — never triggered" / "No — already triggered". */
  guard:     string;
  guardWhy:  string;  // the guardrail's refusal / allow reason code text (e.g. already_triggered)
  /** The decision's own code (2026-12-09) — what `missingStepResolution` keys on, never the wording. */
  guardCode: string;
  /** Will an automated run fire this step? */
  autoEligible: boolean;
}

/**
 * The trigger-history cells of a missing-step row as PRINTED (2026-12-07, export review): a
 * blank cell said nothing — "none", "not read" and "not applicable" all looked the same, and
 * 41 AdvertiserEnrichmentConfig rows read "(no record) · 0" beside "3 triggers DISCARDED"
 * (those were Enrichment triggers; this step was never fired itself). The row's fields stay
 * "" for the code that tests them as truthy — only the sheet says why.
 */
export function msTriggerCells(m: MissingStepRow): {
  last: string; source: string; manual: string; discarded: string; merchant: string;
} {
  // Empty-field wording: an unread Discussion says UNKNOWN; a read one says "none — …".
  const unread = "UNKNOWN — Discussion not read";
  const none = (what: string) => m.discussionRead === false ? unread : `none — ${what}`;
  return {
    last: fmtPortalTs(m.lastTriggered)
      || (m.discardedNote ? "(this step never fired — see Trigger DISCARDED: those were enrichment triggers)" : "(no record)"),
    source: m.triggerSource || (m.lastTriggered ? "" : "— never triggered"),
    manual: m.manualNote
      || (!m.stepKey ? "n/a — not a retriggerable step key" : none("no manual trigger for this step")),
    discarded: m.discardedNote || none("no trigger was discarded"),
    merchant: m.merchantNote || none("no step-less manual trigger"),
  };
}

/**
 * The priority bands the guardrail is asked about for THIS population — P1-P3 by default,
 * the run's own bands on a retrigger-only run. One answer for the sheet, the run log and
 * TODAY, so none of them reads a Waitlisted step as `out_of_priority` while another fires it.
 */
export const msPrioritiesOf = (r: ParsedResult): number[] => r.retriggerOnly?.priorities ?? DEFAULT_PRIORITIES;

/** Enrichment-family step names (the portal uses several spellings). */
const ENRICHMENT_STEP_RE = /enrich/i;  // matches "Enrichment", "AdvertiserEnrichmentConfig", "enrichmentCompletion", …

/**
 * One row per (merchant × missing step), with the by-design carve-out and the retrigger
 * history attached.
 *
 * `history` is injected so the caller reads the ledger once per export instead of per row,
 * and so this stays a pure function for the tests.
 */
// @param result             the categorised dataset (supplies adID → state from `inScope`)
// @param pi                 index-run PiRows; null (no run) ⇒ [] — no row can be derived without
//                           a step table, and the callers print "no index run" for that case
// @param stepCooldownHours  the guard config's step cooldown, used only by the human `action`
// @returns rows sorted band first (P1 → P5 → unknown), then actionability, then adID
export function missingStepRows(
  result: ParsedResult,
  pi: PiRow[] | null,
  history: ReturnType<typeof retriggerHistory>,
  stepCooldownHours: number,
  /** The priority scope the guardrail columns are evaluated against. Defaults to P1-P3. */
  priorities: number[] = DEFAULT_PRIORITIES,
): MissingStepRow[] {
  if (!pi) return [];
  const { adIdKey, statusKey, inScope, safetyKey } = result;
  const stateByAd = new Map(inScope.map(r => [cellVal(r, adIdKey), cellVal(r, statusKey)]));
  // Effective Safety Check — the guardrail holds an Unsafe merchant with no ATS override (2026-12-16).
  const safetyByAd = safetyKey ? new Map(inScope.map(r => [cellVal(r, adIdKey), effectiveSafetyOf(result, r)])) : null;
  const out: MissingStepRow[] = [];

  for (const r of pi) {
    // A merchant missing from `inScope` gets state "" → band unknown → sorted last, never dropped.
    const state = stateByAd.get(r.adID) ?? "";
    // Blocked on Merchant / Blocked on Safety (ops, 2026-12-15): their missing steps are WHY they are
    // blocked — the steps cannot be retriggered there, so they are not listed at all. Their answer is
    // the '… - Action' sheet (move / pre-onboarding / stay), never a retrigger (§2c P4).
    if (isBlockedState(state)) continue;
    const group = stateGroup(state);
    // Manual triggers this merchant's Discussion reports but that name no step. They prove
    // SOMETHING was fired; they must never suppress a specific step, because suppressing the
    // wrong one leaves a merchant stuck waiting for a trigger nobody sent.
    // Triggers the pipeline discarded. Matched per step below; an enrichment-family step also
    // accepts a discard whose entry named the sibling key (the portal's missing step is
    // `AdvertiserEnrichmentConfig`, the Discussion entry says `Enrichment`).
    const discardedAll = discardedTriggers(r);
    const unattributed = (r.manualTriggers ?? []).filter(m => !m.step);
    const merchantNote = unattributed.length
      ? `${unattributed.length} manual trigger(s) on this merchant naming no step — latest ${agoLabel(unattributed[0].at)}: "${unattributed[0].text.slice(0, 120)}"`
      : "";

    // `stepCandidates` is the SAME function the Merchant Fixer's write path reads, so this
    // sheet cannot list a step the fixer never saw (nor the reverse). This surface answers
    // MISSING only — the failed list is `Onboarding Failures`' job — so it passes none.
    const msCands = stepCandidates(r.missingRequired, []);
    // Every MISSING key on this merchant — the guardrail's upstream-first rule (G1) reads it.
    const missingKeys = msCands.map(c => c.stepKey).filter(Boolean);
    for (const { step, stepKey } of msCands) {
      // Ledger history for a retriggerable key; a non-retriggerable name has none by definition.
      const ledger  = stepKey ? history.forStep(r.adID, stepKey) : { last: "", count: 0, hoursAgo: null };
      // The Discussion is the better source: it sees hand triggers the ledger never
      // recorded. Take whichever is more recent and say which one it was.
      const manual  = stepKey ? (r.manualTriggers ?? []).filter(m => m.step === stepKey) : [];
      const mLast   = manual[0]?.at ?? "";
      // Prefer the Discussion's timestamp only when it is strictly newer than the ledger's.
      const useManual = Boolean(mLast) && (!ledger.last || Date.parse(mLast) > Date.parse(ledger.last));
      const h: { last: string; count: number; hoursAgo: number | null } = useManual
        ? { last: mLast, count: ledger.count + manual.length, hoursAgo: Math.floor((Date.now() - Date.parse(mLast)) / 3600_000) }
        : { last: ledger.last, count: ledger.count + manual.length, hoursAgo: ledger.hoursAgo };
      const triggerSource = !h.last ? ""
        : ledger.count && manual.length ? "hub ledger + discussion (manual)"
        : useManual ? "discussion (manual)" : "hub ledger";
      const manualNote = manual.length
        ? `${manual.length} manual trigger(s): latest ${agoLabel(mLast)}${manual[0].user ? ` by ${manual[0].user}` : ""} — "${manual[0].text.slice(0, 140)}"`
        : "";

      // By-design carve-out (§2c): an enrichment-family step on a non-live merchant is expected.
      const isEnr   = ENRICHMENT_STEP_RE.test(step);
      // Waitlisted Brand Voice / Client Config (2026-12-29): set automatically on the move to Processing — by design too.
      const selfFix = stepKey ? stepSelfFixesIn(stepKey, state) : "";
      const expected = (isEnr && enrichmentExpectedMissing(group)) || !!selfFix;

      // Discards that belong to THIS step: the same key, an unattributed entry, or — for an
      // enrichment-family step — any enrichment-named entry.
      const discarded = discardedAll.filter(d =>
        (stepKey && d.step === stepKey) || !d.step || (isEnr && ENRICHMENT_STEP_RE.test(d.step)));
      const noOpDiscarded = discarded.filter(d => isNoOpSkipReason(d.reason));
      const discardedNote = discarded.length
        ? `${discarded.length} manual trigger(s) DISCARDED by the pipeline — latest ${agoLabel(discarded[0].at)}`
          + `${discarded[0].user ? ` by ${discarded[0].user}` : ""} → "Enrichment was skipped (reason: ${discarded[0].reason})"`
        : "";

      // The HUMAN action column, first match wins: by design → not retriggerable → never
      // triggered → inside the step cooldown → tried before and still missing.
      let action: string, why: string;
      if (selfFix) {
        why = selfFix;
        action = "No — by design while Waitlisted (fixes itself in Processing)";
      } else if (expected) {
        why = `Enrichment does not run until the merchant is Live — expected on ${STATE_GROUP_LABELS[group]}`;
        action = "No — by design until Live";
      } else if (!stepKey) {
        // Never invent a stepKey: retrigger-onboarding-step rejects anything outside its
        // list, and POSTing a made-up one is a fix run that quietly does nothing.
        why = "Not a retriggerable step key — the portal's retrigger API does not accept it";
        action = "No — not retriggerable (investigate manually)";
      } else if (h.hoursAgo === null) {
        // "No record" is not the same as "never fired" when the discussion was never read.
        why = r.manualTriggers === undefined
          ? "No retrigger on record — and this merchant's Discussion was not read, so a manual trigger would not show"
          : "No retrigger on record for this step (ledger and Discussion both clean)";
        action = "Yes — never triggered";
      } else if (h.hoursAgo < stepCooldownHours) {
        why = `Retriggered ${agoLabel(h.last)} via ${triggerSource} — still running`;
        action = `No — triggered ${agoLabel(h.last)} (${stepCooldownHours}h step cooldown)`;
      } else {
        why = `Retriggered ${h.count}×, last ${agoLabel(h.last)} via ${triggerSource} — still missing`;
        action = `Yes — last triggered ${agoLabel(h.last)}, still missing`;
      }

      // A trigger the pipeline DISCARDED outranks every verdict above: it was fired and thrown
      // away, so "never triggered" is false and "trigger it again" is advice to repeat a no-op.
      // The reason is named so `not_live` (wait for the merchant to ship) stays distinct from
      // `already_triggered` (the pipeline holds it; work the underlying step).
      if (!expected && noOpDiscarded.length) {
        why = `${noOpDiscarded.length} manual trigger(s) were DISCARDED — the pipeline answered "skipped (reason: ${noOpDiscarded[0].reason})"`
            + ` ${agoLabel(noOpDiscarded[0].at)}. Another retrigger is a no-op.`;
        action = `No — retriggers are DISCARDED (${noOpDiscarded[0].reason})`;
      }

      // The automated write gate — the SAME function the Merchant Fixer calls before it
      // POSTs, so the sheet can never promise a write the fixer will refuse (or hide one
      // it will make). A missing enrichment step carries its live state so the backlog
      // rule can tell a queued job from a stalled one.
      const enrichment: EnrichmentState | undefined = isEnr
        ? { verdict: onboardingEnrichmentVerdict(r), status: onboardingEnrichmentStatus(r), at: r.readinessEnrichmentAt || r.enrichmentStage2At || "" }
        : undefined;
      const decision = stepRetriggerDecision({
        stepKey, kind: "missing", state, priorities, enrichment, missingKeys, enrichSkipReason: r.enrichSkipReason,
        history: { last: h.last, count: h.count, source: triggerSource, discussionRead: r.manualTriggers !== undefined },
        safety: safetyByAd?.get(r.adID),
      });

      out.push({
        adID: r.adID, state, group, step, stepKey, expected, why,
        lastTriggered: h.last, triggerCount: h.count, triggerSource,
        manualNote, merchantNote, discardedNote, action, discussionRead: r.manualTriggers !== undefined,
        pri: priorityTag(state), priLabel: statePriority(state).label,
        guard: decisionCell(decision), guardWhy: decision.reason, guardCode: decision.code, autoEligible: decision.allow,
      });
    }
  }
  // Work order, per ops (2026-09-03): **state priority first**, then actionability.
  // A P1 (Live) merchant's step outranks a P3 (Processing) one whatever their trigger
  // history says — that is what "prioritize per state" means. Within a band the old order
  // holds: never-triggered, then already-tried, then cooling, then by-design.
  // An unknown state sorts LAST but is never dropped.
  // statePriority(...).pri is null for an unknown state → 99 sorts it after P5.
  const priRank = (m: MissingStepRow): number => statePriority(m.state).pri ?? 99;
  const rank = (m: MissingStepRow): number =>
    // 0 never triggered · 1 tried before · 2 refused / cooling / discarded · 3 by design.
    m.expected ? 3 : m.action.startsWith("Yes — never") ? 0 : m.action.startsWith("Yes") ? 1 : 2;
  return out.sort((a, b) => priRank(a) - priRank(b) || rank(a) - rank(b) || a.adID.localeCompare(b.adID));
}

// ════════════════════════════════════════════════════════════════════════════════════
// ── Safety Cleared Not Progressed · Enrichment Failed · readiness helpers (§2c) ──────
// ════════════════════════════════════════════════════════════════════════════════════
//
// (Historical note: OUT_OF_SCOPE_STATUSES, named below, was replaced on 2026-09-11 by the
// `inMainScope()` whitelist; Blocked on Safety is still out of the main scope.)
//
// ── Safety block cleared, but the merchant never moved ────────────────────────
//
// Asked for 2026-09-03, and it is the tail of the same operation as the guardrail work: the
// safety-prompt standard changed, blocks were disputed, and the safety side answered
// FALSE_POSITIVE_CONFIRMED — the block was WRONG.
//
// Some of those merchants then resumed onboarding and reached Merchant Testing / Shipped.
// The ones that did NOT are the finding. They are invisible everywhere else, because:
//
//   - `blockedonsafety` is in OUT_OF_SCOPE_STATUSES, so they are not in `inScope` and carry
//     no readiness numbers, no buckets, no roster line;
//   - their readiness signals look identical to any other blocked merchant's;
//   - the only trace that a human already ruled in their favour is a Discussion entry.
//
// It scans **allRows** — a cleared Processing merchant whose SafetyCheckStatus is still not
// "Safe" is not in `inScope`, and would vanish from an in-scope scan. Since 2026-09-11 only
// MAIN-SCOPE states are listed (Processing · Flighting; Merchant Testing / Shipped have
// progressed). A cleared merchant still in Blocked on Safety or any other out-of-scope state
// is COUNTED on the sheet's scan note (`scope: "outside"`), never listed — per the main-scope rule.

/**
 * The states that count as having moved on. Per the request: **Merchant Testing** and
 * **Shipped** — "we are expecting these should be Merchant Testing or Shipped".
 *
 * `PROGRESSED_STATES` is the normalised matcher; `PROGRESSED_STATES_LABEL` is the portal's
 * own wording, used on the sheet so the row states the expectation it is measuring against
 * rather than leaving the reader to infer it.
 */
const PROGRESSED_STATES_LABEL = ["Merchant Testing", "Shipped"];
const PROGRESSED_STATES = new Set(PROGRESSED_STATES_LABEL.map(norm));

/** One row of the "Safety Cleared Not Progressed" sheet — built by `safetyClearedNotProgressed`. */
export interface SafetyClearedRow {
  adID:     string;
  state:    string;  // "P1".."P5" or "—" (priorityTag)
  pri:      string;
  priLabel: string;
  /** The clearance verdict as written — `FALSE_POSITIVE_CONFIRMED`, or "" for a request with no answer. */
  verdict:  string;
  /** A confirmed false positive, as opposed to a clearance merely requested. */
  falsePositive: boolean;
  clearedAt: string;  // ISO time of the Discussion entry; "" when only the export cell spoke
  clearedBy: string;
  /** The clearance operation id (`op=csb-…`) — the handle the safety side knows it by. */
  opId:      string;
  /** The safety version it was cleared under (`Safe under safety version 4.1`). */
  safetyVersion: string;
  /** What the state SHOULD be, stated on the row so the sheet says what it is asserting. */
  expected:  string;
  /** Whole days since the clearance. `null` when the entry carries no timestamp — UNKNOWN, not 0. */
  ageDays:  number | null;
  /** Where the evidence came from — `discussion` · `export: <column>` · both. Never blank. */
  source:   string;
  /** The clearance entry / cell verbatim. The signature is lossy; this is what goes in a ticket. */
  evidence: string;
  /** The merchant's CURRENT SafetyCheckStatus — is the block even still on the record? */
  safetyNow: string;
  /** The earliest thing still holding this merchant, if the index run read one. */
  blocker:  string;
  /**
   * Is the reason it never moved on the MERCHANT'S side?
   *
   * This sheet deliberately keeps merchant-blocked rows (like `Error Catalog`, it is about a
   * signal, not about who is in scope) — excluding them would hide exactly the merchants most
   * likely to be stuck. But the row must say so, because "cleared and nothing is wrong, it
   * just never moved" is ours to chase and "cleared but their store is unreachable" is not.
   */
  ownerNote: string;
  row:      RawRow;  // the raw export row, so the sheet can print any original column
}

/**
 * Merchants whose safety block was cleared (`FALSE_POSITIVE_CONFIRMED`) but which are NOT
 * in Merchant Testing or Shipped.
 *
 * Two independent sources, and the row names which one spoke:
 *   1. the merchant's **Discussion** (`PiRow.safetyClearance`) — where the verdict is posted;
 *   2. any **cell of the export row** carrying the token — so if the portal starts writing it
 *      into `SafetyCheckStatus`, a Cosmos field or a column that does not exist yet, it is
 *      still found and the column is named rather than the sheet silently coming back empty.
 *
 * `pi === null` (no index run) does not exclude anybody — source 2 still applies, and the
 * row says the Discussion was never read rather than claiming no clearance was raised.
 */
export function safetyClearedNotProgressed(
  result: ParsedResult,
  pi: PiRow[] | null,
  piBlocked: PiRow[] | null = null,
  /** "main" — the sheet's rows. "outside" — cleared merchants in an out-of-scope state, for the count only. */
  scope: "main" | "outside" = "main",
): SafetyClearedRow[] {
  const { allRows, adIdKey, statusKey, safetyKey, cosmosKey } = result;
  // Blocked-on-Merchant PiRows are kept apart from `pi` by design; a cleared merchant can
  // easily be sitting there, so both pools are read.
  const piByAd = new Map([...(pi ?? []), ...(piBlocked ?? [])].map(r => [r.adID, r]));
  const out: SafetyClearedRow[] = [];
  const seen = new Set<string>();
  const now = Date.now();

  // Scan every pulled row (not just inScope), one merchant per adID.
  for (const row of allRows) {
    const adID = cellVal(row, adIdKey);
    if (!adID || seen.has(adID)) continue;
    seen.add(adID);

    const state = cellVal(row, statusKey);
    // Export scope only (2026-09-11): a main-scope state AND isEligible "Eligible" — the same
    // `exportScopeOf` categorize uses. `scope: "outside"` returns exactly the rows this skips.
    if ((scope === "main") !== (exportScopeOf(row, statusKey, result.cosmosKey) === "in")) continue;
    // Moved on — the clearance did its job. Nothing to chase.
    if (PROGRESSED_STATES.has(norm(state))) continue;

    const pr = piByAd.get(adID);

    // Source 1 — the Discussion.
    const disc = (pr?.safetyClearance ?? []).find(c => c.falsePositive);

    // Source 2 — any cell of the export row. Scanned by VALUE, not by a known column list:
    // the token has to be findable even if it lands somewhere nobody added a key for.
    let cellHit = "", cellCol = "";
    for (const [k, v] of Object.entries(row)) {
      if (v && FALSE_POSITIVE_RE.test(String(v))) { cellCol = k; cellHit = String(v).replace(/\s+/g, " ").trim().slice(0, 300); break; }
    }

    // Neither source mentions a confirmed false positive ⇒ not on this sheet.
    if (!disc && !cellHit) continue;

    const source = disc && cellHit ? `discussion + export: ${cellCol}`
                 : disc ? "discussion" : `export: ${cellCol}`;
    const at = disc?.at ?? "";
    const t  = Date.parse(at);
    // A missing timestamp is UNKNOWN age, never 0 days — "cleared just now" and "cleared
    // three weeks ago and forgotten" are the whole difference this sheet exists to show.
    const ageDays = Number.isFinite(t) ? Math.floor((now - t) / 86400_000) : null;

    out.push({
      adID, state,
      pri: priorityTag(state), priLabel: statePriority(state).label,
      // The export-cell source carries no structured verdict; finding the token IS the verdict.
      verdict: disc?.verdict || (cellHit ? "FALSE_POSITIVE_CONFIRMED" : ""),
      falsePositive: true,
      clearedAt: at, clearedBy: disc?.user ?? "",
      opId: disc?.opId ?? "", safetyVersion: disc?.safetyVersion ?? "",
      expected: [...PROGRESSED_STATES_LABEL].join(" or "),
      ageDays, source,
      evidence: disc?.text || cellHit,
      safetyNow: (safetyKey ? safetyShown(cellVal(row, safetyKey), cosmosKey ? cellVal(row, cosmosKey) : "") : "") || "(blank — the portal's \"Not Run\")",
      blocker: primaryFailedStep(pr)
        ? `${primaryFailedStep(pr)!.stepName}: ${(primaryFailedStep(pr)!.errorMessage || "no error text").replace(/\s+/g, " ").slice(0, 180)}`
        : pr ? "no failed step on record — nothing is failing; it simply never moved"
             : "not indexed — the onboarding tab was never read for this merchant",
      ownerNote: isMerchantBlocked(pr)
        ? `MERCHANT-SIDE — ${merchantBlockedReason(pr)}. The clearance was correct; this merchant is blocked for an unrelated reason and is NOT ours to chase.`
        : pr ? "OURS to chase — nothing merchant-side is blocking it"
             : "UNKNOWN — not indexed, so no merchant-side check could run",
      row,
    });
  }

  // Oldest clearance first: the longest-forgotten merchant is the worst one, and an unknown
  // age sorts last rather than pretending to be new.
  // Sort key: descending age; null age → -1 → after every dated row.
  return out.sort((a, b) => (b.ageDays ?? -1) - (a.ageDays ?? -1) || a.adID.localeCompare(b.adID));
}

/**
 * Clearances that were RAISED but never answered — a different failure from this sheet's,
 * and never folded into it. Counted in the Summary so "no confirmed false positives" cannot
 * be read as "nothing is waiting on the safety side".
 */
export function safetyClearanceRequestedNoVerdict(pi: PiRow[] | null): PiRow[] {
  return (pi ?? []).filter(r => (r.safetyClearance ?? []).length > 0
                             && !(r.safetyClearance ?? []).some(c => c.falsePositive));
}

/**
 * Enrichment FAILED, in every state.
 *
 * Missing enrichment on a non-live merchant is by design and is carved out everywhere else;
 * a **failure** is not. Something ran and broke, and that is a real signal on Processing and
 * Merchant Testing too — it is the one enrichment number worth watching before a merchant
 * goes Live. Client-blocked merchants stay excluded (they are out of scope everywhere).
 */
/**
 * G4 (2026-12-07, readiness review §4.5) — the point at which Enrichment FAILED goes to the
 * Enrichment team. One threshold, read by the workbook (Summary + Visual Summary) and the
 * Overview (via GET /mcp/journal), so the two cannot disagree about when to escalate.
 */
// (The "Enrichment FAILED, in every state" doc comment just above belongs to
// enrichmentFailedRows further down; this constant's own doc follows it.)
// Override with env ENRICHMENT_ESCALATE_AT (a positive number); default 10 failed merchants.
export const ENRICHMENT_ESCALATE_AT = Number(process.env.ENRICHMENT_ESCALATE_AT) > 0
  ? Number(process.env.ENRICHMENT_ESCALATE_AT) : 10;

/** The escalation row: a verdict + the adIDs ready to paste into the message. */
// @returns escalate = n ≥ threshold; `line` = the Summary sentence; `list` = comma-joined
//          adIDs to paste, only when escalating ("" otherwise).
export function enrichmentEscalation(adIDs: string[]): { escalate: boolean; line: string; list: string } {
  const n = adIDs.length;
  return {
    escalate: n >= ENRICHMENT_ESCALATE_AT,
    line: n >= ENRICHMENT_ESCALATE_AT
      ? `⚠ ESCALATE to the Enrichment team — ${n} failed (threshold ${ENRICHMENT_ESCALATE_AT}); the adIDs are in the next column`
      : `  below the escalation point (${n} of ${ENRICHMENT_ESCALATE_AT}) — keep working them here`,
    list: n >= ENRICHMENT_ESCALATE_AT ? adIDs.join(", ") : "",
  };
}

/**
 * Every in-scope, non-merchant-blocked merchant whose enrichment verdict (live Readiness
 * first, export snapshot second — `enrichmentVerdictFor`) is Failed, in ANY state. See the
 * "Enrichment FAILED, in every state" block above ENRICHMENT_ESCALATE_AT for the rule.
 * `readiness` is the raw value ("(blank)" if neither source has one); `onboarding` is the
 * onboarding tab's enrichment step status, for cross-checking (§4: Readiness gates, the
 * Onboarding step only cross-checks).
 */
export function enrichmentFailedRows(result: ParsedResult, pi: PiRow[] | null): { adID: string; state: string; group: StateGroup; readiness: string; onboarding: string; row: RawRow }[] {
  const { inScope, adIdKey, statusKey, e2Key } = result;
  const piByAd = new Map((pi ?? []).map(r => [r.adID, r]));
  const out: { adID: string; state: string; group: StateGroup; readiness: string; onboarding: string; row: RawRow }[] = [];
  const seen = new Set<string>();
  for (const row of inScope) {
    const adID = cellVal(row, adIdKey);
    if (!adID || seen.has(adID)) continue;
    seen.add(adID);
    const pr = piByAd.get(adID);
    // Merchant-side blocked merchants are out of scope for every enrichment count (§2).
    if (isMerchantBlocked(pr)) continue;
    if (enrichmentVerdictFor(pr, e2Key ? cellVal(row, e2Key) : "") !== "Failed") continue;
    const state = cellVal(row, statusKey);
    out.push({
      adID, state, group: stateGroup(state),
      readiness: pr?.readinessEnrichmentStatus || (e2Key ? cellVal(row, e2Key) : "") || "(blank)",
      onboarding: onboardingEnrichmentStatus(pr),
      row,
    });
  }
  return out;
}

/** Display label for a brand's Webhooks readiness verdict (Shopify live check; WooCommerce skipped = N/A). */
function webhookLabel(pi?: PiRow): string {
  switch (pi?.webhookVerdict) {
    case "registered": return "Registered";
    case "missing":    return "Missing";
    case "unknown":    return "Unknown";
    case "na":         return "N/A";
    default:           return "—";   // no live run yet
  }
}

/**
 * Prioritized remediation for a brand's readiness signals — the SINGLE most
 * blocking next step to make it BA Upgrade Ready, in lifecycle order
 * (enrichment → product index → onboarding steps → config toggles). Export-derived
 * signals are authoritative; live Phase 2 data (Product Index verdict, failed /
 * missing steps) is folded in only when an index run has been done (`pi` present).
 * Returns "Ready" when every signal is green.
 */
// @param e2  EnrVerdict string (Completed / Failed / InProgress / Missing)
// @param pi  the merchant's PiRow; undefined ⇒ only export-derived signals are checked
function nextStep(args: { e2: string; bvMissing: boolean; ccMissing: boolean; pi?: PiRow }): string {
  const { e2, bvMissing, ccMissing, pi } = args;

  // Enrichment — Failed / InProgress / Missing all block readiness. InProgress is
  // transient (queued/started); Missing is genuinely not begun.
  if (e2 === "Failed")     return "Re-run EnrichmentStage2 (enrichmentCompletion)";
  if (e2 === "InProgress") return "Wait — EnrichmentStage2 in progress (queued / started)";
  if (e2 === "Missing")    return "Complete EnrichmentStage2 (not started)";

  if (pi) {
    if (pi.webhookVerdict === "missing") return "Register Webhooks (missing topics)";
    if (pi.webhookVerdict === "unknown" && !pi.webhookSkipped) return "Investigate Shopify auth — webhook status unknown (401/502)";

    if (pi.verdict === "failed")      return "Re-run ProductIndexCreation";
    if (pi.verdict === "not_reached") {
      // "Not reached" is almost always blocked by a failed upstream ProductIngestion
      // (index creation runs only after the catalog ingests). Point at the real fix.
      const ingestFail = (pi.failedSteps ?? []).find(s => /ingest/i.test(s.stepName));
      if (ingestFail) return "Fix ProductIngestion (re-auth store / catalog fetch) — blocks Product Index";
      return "Advance onboarding to ProductIndexCreation";
    }
    const missing = pi.missingRequired ?? [];
    if (missing.length)               return `Complete missing step: ${missing.join(", ")}`;
    const failed = pi.failedSteps ?? [];
    if (failed.length)                return `Fix failed step: ${failed.map(s => s.stepName).join(", ")}`;
  }

  if (bvMissing) return "Enable BrandVoice";
  if (ccMissing) return "Enable ClientConfig";

  // A product index we could not read is never "Ready" — it is the last thing checked.
  if (pi && pi.verdict === "unknown")        return "Investigate — Product Index state unknown";

  return "Ready";
}

// (The one-line doc above is stale — the registry below replaced adID inference.)
/** Storefront platform inferred from the adID host (myshopify.com → Shopify). */
/** adID → the platform/agent the PORTAL reported, filled by categorize(). Three platforms
 *  exist (Shopify · WooCommerce · WordPress) and only Shopify is provable from the adID, so
 *  everything else has to be read rather than guessed. */
const PLATFORM_BY_AD = new Map<string, { platform: string; agentKind: string }>();

/** "commerce" | "content" | "" — "" means the row carried no AgentKind (unknown, not commerce). */
function agentKindOf(adID: string): string {
  return PLATFORM_BY_AD.get((adID || "").trim().toLowerCase())?.agentKind ?? "";
}

/**
 * Platform for reporting — the portal's `Platform` field when the dataset carried one, else
 * the adID fallback. The rule itself is `platformLabel()` in product-index.ts, shared with
 * the Step Matrix tab and the Merchant Fixer; only the per-export registry lives here.
 */
function platformOf(adID: string): string {
  return platformLabel(adID, PLATFORM_BY_AD.get((adID || "").trim().toLowerCase())?.platform ?? "");
}

/**
 * Insert a "Platform" column (Shopify / WooCommerce) immediately after the adID
 * column — assumed to be column 0 of `aoa`, with the header in row 0.
 */
function withPlatformCol(aoa: (string | number)[][]): (string | number)[][] {
  return aoa.map((row, i) => [
    row[0],
    i === 0 ? "Platform" : platformOf(String(row[0] ?? "")),
    ...row.slice(1),
  ]);
}

/**
 * Writes `rows` as a sheet named `name` with the given column order, inserting a Platform
 * column right after the adID column (unless the source already has one), then appends it to
 * `wb`. Values are written verbatim; missing keys become "".
 */
function buildSheet(
  wb: XLSX.WorkBook, name: string, cols: string[], rows: RawRow[], adIdKey?: string,
): void {
  const idx = adIdKey ? cols.indexOf(adIdKey) : -1;
  // The uploaded export already carries its own Platform column, and inserting a second one
  // gave the Index sheet two identical headers (2026-09-22). Insert only when there is none.
  const hasPlatform = cols.some(c => norm(c) === "platform");
  const outCols = idx >= 0 && !hasPlatform
    ? [...cols.slice(0, idx + 1), "Platform", ...cols.slice(idx + 1)]
    : [...cols];
  const ws = XLSX.utils.aoa_to_sheet([
    outCols,
    ...rows.map(r => {
      const vals: (string | number)[] = cols.map(h => (r[h] ?? "") as string | number);
      if (idx >= 0 && !hasPlatform) vals.splice(idx + 1, 0, platformOf(cellVal(r, adIdKey!)));
      return vals;
    }),
  ]);
  ws["!cols"] = autoWidths(outCols);
  addAutoFilter(ws);
  XLSX.utils.book_append_sheet(wb, ws, name);
}

// ════════════════════════════════════════════════════════════════════════════════════
// ── Green-ready gates · Analytics gaps · BA upgrade report · test outcome helpers ──────
// computeGreenReady() is THE "every readiness signal green" gate (BA Upgrade Ready, Test
// Failed V1/V2, Green - Test Not Run). computeBaUpgradeReport() feeds GET /mcp/ba-upgrade.
// ════════════════════════════════════════════════════════════════════════════════════
//
// (The first doc comment below — "BA Upgrade Ready …" — describes computeBaUpgradeReady
// further down; the second one is computeGreenReady's.)
/**
 * BA Upgrade Ready — an in-scope adID is upgrade-ready when its project is
 * SHIPPED and every readiness signal is green:
 *   Status === "Shipped"             (top-level Status column)
 *   EnrichmentStage2  — not Failed, not Missing (a real completed value)
 *   IsBrandVoiceEnabled    — set
 *   IsClientConfigEnabled  — set
 *   Product Index verdict === "pass" (live Phase 2)
 *   no failed steps · no missing required steps  (live Phase 2)
 * Requires a live index run — without `pi`, nothing qualifies (returns []).
 */
/**
 * Rows whose EVERY readiness signal is green: live Product Index pass (no failed/missing
 * steps), EnrichmentStage2 Completed, and BrandVoice + ClientConfig enabled. `stateOk`
 * restricts by project Status. Shared by BA Upgrade Ready (Shipped only) and the
 * green-but-test-failed list (Shipped/Flighting). The Discussion test is NOT a gate here.
 */
function computeGreenReady(
  result: ParsedResult,
  pi: PiRow[],
  stateOk: (state: string) => boolean,
  /**
   * Trust the portal's "Fully Onboarded" rollup over the onboarding-derived error signals
   * (Product Index verdict · failed steps · missing steps). **Default OFF**, and switched on
   * only by the Test Failed surface — every other count in this workbook (BA Upgrade Ready,
   * State Readiness, the dashboards) keeps the strict gate, so nothing silently moves.
   *
   * It never relaxes the OTHER readiness surfaces: Enrichment (Readiness tab), BrandVoice
   * and ClientConfig are published independently of onboarding and still gate.
   */
  trustFullyOnboarded = false,
): RawRow[] {
  const {
    inScope, adIdKey, statusKey, e2Key,
    brandVoiceMissing, clientConfigMissing,
  } = result;

  // adIDs with BrandVoice / ClientConfig blank on the export (categorize's buckets).
  const adSet = (rows: RawRow[]) => new Set(rows.map(r => cellVal(r, adIdKey)));
  const bvBad = adSet(brandVoiceMissing);
  const ccBad = adSet(clientConfigMissing);
  const piByAd = new Map(pi.map(r => [r.adID, r]));

  // Live Product Index readiness per adID: pass + no failed/missing steps — unless the
  // portal's own rollup says the merchant is Fully Onboarded, in which case those errors
  // belong to a superseded run and are stale (see `readOnboardingRollupStatus`).
  const piGreen = new Map<string, boolean>();
  for (const r of pi) {
    const strict = r.verdict === "pass" &&
      (r.failedSteps?.length ?? 0) === 0 &&
      (r.missingRequired?.length ?? 0) === 0;
    piGreen.set(r.adID, strict || (trustFullyOnboarded && isFullyOnboarded(r)));
  }

  // A row passes only when every gate holds; a merchant with no PiRow is never green
  // (piGreen.get → undefined ≠ true).
  return inScope.filter(row => {
    if (!stateOk(cellVal(row, statusKey))) return false;
    const adId = cellVal(row, adIdKey);
    if (!adId || bvBad.has(adId) || ccBad.has(adId)) return false;
    // Enrichment must be Completed (live Readiness-tab signal — Missing/Failed block).
    if (enrichmentVerdictFor(piByAd.get(adId), e2Key ? cellVal(row, e2Key) : "") !== "Completed") return false;
    return piGreen.get(adId) === true;
  });
}

/** First row per adID, preserving order — an export can carry an adID more than once. */
function dedupeByAdId(rows: RawRow[], adIdKey: string): RawRow[] {
  const seen = new Set<string>();
  return rows.filter(r => {
    const a = cellVal(r, adIdKey);
    if (!a || seen.has(a)) return false;
    seen.add(a);
    return true;
  });
}

// ── Analytics project gaps — ONE definition, four surfaces ─────────────────────
//
// The sheet, the Summary, the run log and GET /mcp/analytics-gaps all read this function, so
// the tab and the workbook can never disagree about who is missing a project (Domain Rule 5).

/** One listed Analytics-project gap (in-scope merchants only) — a row of the "No Analytics Project" sheet. */
export interface ClarityGapRow {
  adID:        string;
  state:       ClarityProjectState;
  projectId:   string;
  reason:      string;
  status:      string;
  band:        string;    // P1…P5 / Unknown — the same statePriority every sheet sorts by
  inScope:     boolean;   // export main scope (state ∩ eligibility, minus blocked) — NOT a filter here
  blocked:     boolean;   // merchant-side blocked ⇒ out of scope whatever the state says
  eligibility: string;
  created:     string;
  cosmosRaw:   string;
}

/** clarityProjectGaps()'s full answer: fleet-wide counts + the in-scope rows + carved-out counts. */
export interface ClarityGapReport {
  scanned:         number;
  linked:          number;
  missing:         number;
  unknown:         number;
  missingInScope:  number;
  unknownInScope:  number;
  /** false ⇒ the whole answer is UNKNOWN: there is no CosmosMetadata column to read. */
  hasCosmosColumn: boolean;
  /**
   * The LISTED gaps: MISSING or UNKNOWN **and in the export's main scope** (state ∩
   * eligibility, minus merchant-side blocked), worst first.
   *
   * ⚠ A carved-out merchant is COUNTED (see `carvedOut*`) and NEVER listed — an out-of-scope,
   * not-eligible or blocked adID may not appear on a sheet that is not its own (the rule
   * six sheets broke in 2026-08-31, guarded by tests/export-scope.spec.ts).
   */
  rows:            ClarityGapRow[];
  /** Gaps on carved-out merchants — counted and named as a number, never as rows. */
  carvedOut:        number;
  carvedOutMissing: number;
  carvedOutUnknown: number;
}

/**
 * Every merchant in the pull whose Analytics project is MISSING or UNKNOWN.
 *
 * Scans **`allRows`**, not `inScope`: a merchant with no Analytics project has none whatever
 * state we filed them under, and the scope gate answers a different question (is this on our
 * worklist?). The scope is carried on the row as a COLUMN so the list can be filtered, never
 * as a silent cut — the same reasoning as `Merchant-Side Ingestion` covering every state.
 *
 * Nothing here excludes anybody or moves any other count.
 */
export function clarityProjectGaps(
  result: ParsedResult,
  /**
   * Merchant-side blocked? Optional — when given, the row says so, because a blocked
   * merchant is out of scope in ANY state (2026-09-21, ops) and this sheet must never
   * read as a worklist. Omitted ⇒ the flag is simply not claimed either way.
   */
  isBlocked: (adID: string) => boolean = () => false,
): ClarityGapReport {
  const { adIdKey, statusKey, cosmosKey } = result;
  const has = !!cosmosKey;
  // THE in-scope set, taken from `categorize` itself rather than re-derived: it already
  // applies state, eligibility AND safety. Re-deriving it from `exportScopeOf` alone missed
  // the SafetyCheckStatus carve-out and leaked an unsafe merchant onto this sheet.
  const inScopeAds = new Set(result.inScope.map(r => cellVal(r, adIdKey)));
  const rows: ClarityGapRow[] = [];
  let linked = 0, missing = 0, unknown = 0, missingInScope = 0, unknownInScope = 0;
  let carvedOut = 0, carvedOutMissing = 0, carvedOutUnknown = 0;

  for (const row of dedupeByAdId(result.allRows, adIdKey)) {
    const cosmos  = has ? cellVal(row, cosmosKey) : "";
    const v       = clarityProject(cosmos, has);
    // Linked merchants are counted and never listed.
    if (v.state === "Linked") { linked++; continue; }
    const status  = cellVal(row, statusKey);
    const adID    = cellVal(row, adIdKey);
    const blocked = isBlocked(adID);
    const inScope = !blocked && inScopeAds.has(adID);
    if (v.state === "MISSING") { missing++; if (inScope) missingInScope++; }
    else                       { unknown++; if (inScope) unknownInScope++; }
    if (!inScope) {
      // Counted, never listed — see ClarityGapReport.rows.
      carvedOut++;
      if (v.state === "MISSING") carvedOutMissing++; else carvedOutUnknown++;
      continue;
    }
    const band = statePriority(status);
    rows.push({
      adID, blocked,
      state: v.state, projectId: v.projectId, reason: v.reason,
      status: status || "unknown — no Status in the extract",
      band: band.pri === null ? (status ? "Unknown band" : "Unknown — no Status in the extract") : `P${band.pri}`,
      inScope,
      eligibility: has ? (extractCosmosEligibility(cosmos) || "(key absent or unreadable)") : "(no CosmosMetadata column)",
      created: extractCosmosCreatedAt(cosmos),
      // The blob is carried so a verdict can be checked against its own evidence; clipped
      // because a Cosmos payload is long and writeXlsx's cell limit is not a place to land.
      cosmosRaw: cosmos.replace(/\s+/g, " ").slice(0, 400),
    });
  }
  // MISSING before UNKNOWN — one is a finding, the other is a gap in what we could read —
  // then by band, then by adID.
  rows.sort((a, b) =>
    (a.state === "MISSING" ? 0 : 1) - (b.state === "MISSING" ? 0 : 1) ||
    a.band.localeCompare(b.band) || a.adID.localeCompare(b.adID));

  return {
    scanned: linked + missing + unknown,
    linked, missing, unknown, missingInScope, unknownInScope,
    carvedOut, carvedOutMissing, carvedOutUnknown,
    hasCosmosColumn: has, rows,
  };
}

/**
 * Why a failed-test merchant is not simply retestable, most-blocking first. "" when
 * nothing blocks it (green — a real regression, retest it).
 *
 * The WooCommerce credential case is called out by name because it is categorically
 * different from every other blocker on this sheet: the catalog can never ingest until
 * the MERCHANT re-authorizes their store, so no amount of retriggering on our side moves
 * it. It is reported here but is never a retest candidate.
 */
function testFailedBlockerNote(pr: PiRow | undefined, enrV: EnrVerdict, bv: string, cc: string): string {
  const notes: string[] = [];
  // The portal's own rollup outranks the step wreckage it still carries: "Fully Onboarded"
  // means the onboarding run FINISHED, so every onboarding-derived error below belongs to a
  // superseded attempt. They are named, not hidden — an ignored error you cannot see is
  // indistinguishable from one that was never there.
  // stale = the onboarding errors a Fully Onboarded verdict makes moot (named, not hidden).
  const stale = staleOnboardingErrors(pr);
  if (isFullyOnboarded(pr)) {
    if (stale.length) {
      notes.push(`Onboarding errors IGNORED — portal reports Fully Onboarded (${stale.length} stale: ${stale.slice(0, 3).join(" · ")}${stale.length > 3 ? " …" : ""})`);
    }
  } else {
    if (isClientBlocked(pr)) {
      const ing = (pr?.failedSteps ?? []).find(s => /ingest/i.test(s.stepName));
      const detail = (ing?.errorMessage || pr?.errorDetails || "").replace(/\s+/g, " ").trim();
      notes.push(`WooCommerce credentials not found — merchant re-OAuth required (NOT fixable our side)${detail ? `: ${detail}` : ""}`);
    } else {
      // The other merchant-side ingest blockers — suspended host, CDN/WAF, REST route,
      // maintenance, DNS, TLS, store gone, API auth, or a page where the API should be.
      const mb = merchantIngestBlocker(pr);
      if (mb) notes.push(`${mb.label} — ${mb.action} (NOT fixable our side)${mb.reason ? `: ${mb.reason}` : ""}`);
    }
    if (pr?.verdict === "failed")       notes.push("Product Index failed");
    else if (pr?.verdict === "not_reached" && !isMerchantBlocked(pr)) notes.push(`Product Index not reached — ${pr.statusLabel}`);
    else if (pr?.verdict === "unknown") notes.push("Product Index unknown (portal indeterminate)");
    if (pr?.onboardingFully === false)  notes.push("Onboarding not complete (portal rollup)");
  }
  // Readiness-tab signals are published independently of onboarding — a Fully Onboarded
  // verdict says nothing about them, so they always gate.
  if (enrV !== "Completed")           notes.push(`Enrichment ${enrV}`);
  if (bv === "Missing")               notes.push("BrandVoice not enabled");
  if (cc === "Missing")               notes.push("ClientConfig not enabled");
  if (pr?.testUnavailable)            notes.push(`test verdict not authoritative — ${pr.testUnavailable}`);
  return notes.join(" · ");
}

/**
 * BA-ready (every readiness gate green) split by what is still in the way — the TEST
 * (2026-10-07, ops: "only the actionable number"). On the 2026-10-07 pull all 108 ready
 * merchants had a FAILED last test: 42 on JS-disabled stores, 66 failing in 3–17 s after
 * repeated retriggers — an engineering problem nobody on ops can act on.
 *   passed      — nothing left: ACTIONABLE (upgrade)
 *   jsDisabled  — ACTIONABLE by the merchant: ask them to enable JS (Script Email)
 *   testFailing — NOT actionable here: test fails with readiness green → engineering
 *   notRun      — NOT actionable yet: no test verdict (not run / unreadable) — UNKNOWN
 * The headline shows `actionable`; the rest is shown beside it, never dropped.
 */
// (The doc comment above describes both BaReadyBucket and BaReadySplit.)
export type BaReadyBucket = "passed" | "jsDisabled" | "testFailing" | "notRun";
export interface BaReadySplit { passed: number; jsDisabled: number; testFailing: number; notRun: number; actionable: number }

/**
 * Which BA-ready bucket one green merchant falls in, by its last Discussion test:
 * pass → passed · fail on a known JS-disabled store → jsDisabled · other fail → testFailing ·
 * no verdict (not run / Discussion unread) → notRun (UNKNOWN, never counted as passed).
 */
export function baReadyBucket(pr: PiRow | undefined, row: RawRow): BaReadyBucket {
  if (pr?.testStatus === "pass") return "passed";
  if (pr?.testStatus === "fail") return jsDisabledReason(pr, row) ? "jsDisabled" : "testFailing";
  return "notRun";
}

/** Tallies `rows` into the four BA-ready buckets; `actionable` = passed + jsDisabled. */
export function baReadySplit(rows: RawRow[], piByAd: Map<string, PiRow>, adIdKey: string): BaReadySplit {
  const out: BaReadySplit = { passed: 0, jsDisabled: 0, testFailing: 0, notRun: 0, actionable: 0 };
  for (const row of rows) out[baReadyBucket(piByAd.get(cellVal(row, adIdKey)), row)]++;
  out.actionable = out.passed + out.jsDisabled;
  return out;
}

// computeBaUpgradeReady — its doc is the "BA Upgrade Ready" block above computeGreenReady.
// No index run (pi null) ⇒ [] : nothing is upgrade-ready without the live step table.
function computeBaUpgradeReady(result: ParsedResult, pi: PiRow[] | null): RawRow[] {
  if (!pi) return [];
  return computeGreenReady(result, pi, s => norm(s) === "shipped");
}

// ── Shipped (MCP) → BA upgrade: who is left, and what is holding them ──────────
//
// Every merchant in the MCP roster is BY DEFINITION not yet upgraded — upgrading to
// Shopping Agent drops a merchant out of the `experience=MCP` pull entirely. So the Shipped
// count here IS "shipped and still NOT upgraded to BA", and the question that matters is
// which readiness gate each one is failing.
//
// The gates are exactly `computeGreenReady`'s, in CASCADE order: an unusable catalog
// makes everything downstream unusable, so the earliest failing gate is the one that
// actually unblocks the merchant. Each merchant is attributed to ONE primary gate (the
// counts sum to `blocked`) while `total` reports everyone failing that gate (overlapping).

// Cascade order matters: the FIRST failing gate in this list is the merchant's primary gate.
const BA_GATES = ["clientBlocked", "productIndex", "enrichment", "brandVoice", "clientConfig"] as const;
type BaGate = typeof BA_GATES[number];

const BA_GATE_META: Record<BaGate, { label: string; fix: string; actionable: boolean }> = {
  clientBlocked: { label: "Merchant-side blocked (re-OAuth / storefront)", fix: "Only the merchant can clear it — re-OAuth, restore the host, allowlist our egress, expose the REST route — NOT fixable our side", actionable: false },
  productIndex:  { label: "Product Index not green",    fix: "Fix ingestion / re-run the index — nothing downstream works without a catalog", actionable: true },
  enrichment:    { label: "Enrichment not Completed",   fix: "Retrigger enrichment once the catalog is indexed", actionable: true },
  brandVoice:    { label: "BrandVoice not enabled",     fix: "Retrigger brand voice generation", actionable: true },
  clientConfig:  { label: "ClientConfig not enabled",   fix: "Enable the client config", actionable: true },
};

/** One blocked Shipped merchant: its primary (earliest-cascade) gate, every failing gate, and a reason per gate. */
interface BaBlockedRow { adID: string; primary: BaGate; gates: BaGate[]; details: Record<BaGate, string> }

/** Why one Shipped merchant fails a gate — the specific reason, never just the gate name. */
function baGateDetail(gate: BaGate, pr: PiRow | undefined, enrV: EnrVerdict): string {
  switch (gate) {
    case "clientBlocked":
      return merchantBlockedReason(pr) || "Merchant-side ingest blocker";
    case "productIndex":
      if (!pr) return "not covered by the index run";
      if (pr.verdict === "failed")      return "Product Index failed";
      if (pr.verdict === "not_reached") return `Product Index not reached — ${pr.statusLabel}`;
      if (pr.verdict === "unknown")     return "Product Index unknown (portal indeterminate)";
      if (pr.verdict === "fetch_error") return "onboarding-summary fetch failed";
      if ((pr.failedSteps?.length ?? 0) > 0)
        return `${pr.failedSteps!.length} failed step(s): ${pr.failedSteps!.map(s => s.stepName).join(", ")}`;
      if ((pr.missingRequired?.length ?? 0) > 0)
        return `missing required step(s): ${pr.missingRequired!.join(", ")}`;
      return "Product Index not green";
    case "enrichment":   return `Enrichment ${enrV}`;
    case "brandVoice":   return "IsBrandVoiceEnabled not set";
    case "clientConfig": return "IsClientConfigEnabled not set";
  }
}

/**
 * GET /mcp/ba-upgrade's answer: Shipped MCP merchants still not upgraded, how many are ready,
 * and per-gate counts (`primary` sums to `blocked`; `total` overlaps). `hasRun:false` ⇒ only
 * the export-derived counts are meaningful; every gate count is UNKNOWN, not 0.
 */
export interface BaUpgradeReport {
  hasRun:        boolean;
  mcpVerified:   boolean;   // false ⇒ the dataset carries no Experience column (see below)
  shippedTotal:  number;    // Status=Shipped on MCP — reconciles against the portal
  carvedOut:     number;    // Shipped but not actionable (not Safe / out-of-scope status)
  inScope:       number;    // shippedTotal − carvedOut
  notIndexed:    number;    // in scope but no PiRow — UNKNOWN, never counted ready
  readyToUpgrade: number;
  ready:         BaReadySplit;   // readyToUpgrade split by test outcome — the GUI shows `actionable`
  blocked:       number;
  blockedOurs:   number;    // blocked, primary gate is actionable by us
  blockedClient: number;    // blocked, primary gate needs the MERCHANT (re-OAuth)
  gates: { gate: BaGate; label: string; fix: string; actionable: boolean;
           primary: number; total: number; topDetail: string; sampleAdIds: string[] }[];
}

/**
 * Builds the BA-upgrade report over Shipped MCP merchants. Shipped rows come from `allRows`
 * (so carve-outs are counted), the worked set from `inScope`. Without an index run it returns
 * the counts only (`hasRun:false`). Each indexed merchant is either ready (bucketed by test
 * outcome) or blocked with a primary gate; an unindexed one is `notIndexed`, never either.
 */
export function computeBaUpgradeReport(result: ParsedResult, pi: PiRow[] | null): BaUpgradeReport {
  const { allRows, inScope, adIdKey, statusKey, expKey, e2Key } = result;
  const isShippedRow = (r: RawRow) => norm(cellVal(r, statusKey)) === "shipped";
  // No Experience column ⇒ MCP membership is UNVERIFIABLE. Report `mcpVerified:false` and
  // let the GUI say so — silently treating an unverified population as MCP is exactly the
  // bug this guards against.
  const isMcpRow = (r: RawRow) => isMcpExperienceRow(r, expKey);

  const shipped   = dedupeByAdId(allRows.filter(r => isShippedRow(r) && isMcpRow(r)), adIdKey);
  const scoped    = dedupeByAdId(inScope.filter(r => isShippedRow(r) && isMcpRow(r)), adIdKey);
  const base: BaUpgradeReport = {
    hasRun: pi !== null, mcpVerified: !!expKey,
    shippedTotal: shipped.length, carvedOut: shipped.length - scoped.length, inScope: scoped.length,
    notIndexed: 0, readyToUpgrade: 0,
    ready: { passed: 0, jsDisabled: 0, testFailing: 0, notRun: 0, actionable: 0 }, blocked: 0, blockedOurs: 0, blockedClient: 0, gates: [],
  };
  if (!pi) return base;

  const piByAd = new Map(pi.map(r => [r.adID, r]));
  const bvBad  = new Set(result.brandVoiceMissing.map(r => cellVal(r, adIdKey)));
  const ccBad  = new Set(result.clientConfigMissing.map(r => cellVal(r, adIdKey)));

  const blockedRows: BaBlockedRow[] = [];
  // Per in-scope Shipped merchant: collect every failing gate, in cascade order.
  for (const row of scoped) {
    const adID = cellVal(row, adIdKey);
    const pr   = piByAd.get(adID);
    if (!pr) { base.notIndexed++; continue; }   // UNKNOWN — never counted ready or blocked

    const enrV = enrichmentVerdictFor(pr, e2Key ? cellVal(row, e2Key) : "");
    const gates: BaGate[] = [];
    if (isMerchantBlocked(pr)) gates.push("clientBlocked");
    // The merchant-side blocker already explains the dead catalog — do not also bill it as
    // a Product Index failure, which would double-count the same root cause.
    else if (pr.verdict !== "pass" || (pr.failedSteps?.length ?? 0) > 0 || (pr.missingRequired?.length ?? 0) > 0)
      gates.push("productIndex");
    if (enrV !== "Completed") gates.push("enrichment");
    if (bvBad.has(adID))      gates.push("brandVoice");
    if (ccBad.has(adID))      gates.push("clientConfig");

    if (gates.length === 0) { base.readyToUpgrade++; base.ready[baReadyBucket(pr, row)]++; continue; }
    const primary = BA_GATES.find(g => gates.includes(g))!;
    // Keep the reason for EVERY failing gate, not just the primary one. A gate whose
    // merchants are all attributed elsewhere (enrichment, once the catalog is dead) still
    // has to render a reason — reading blank looks like a bug, not like a cascade.
    const details = {} as Record<BaGate, string>;
    for (const g of gates) details[g] = baGateDetail(g, pr, enrV);
    blockedRows.push({ adID, primary, gates, details });
  }
  base.ready.actionable = base.ready.passed + base.ready.jsDisabled;
  base.blocked = blockedRows.length;
  for (const r of blockedRows) {
    if (BA_GATE_META[r.primary].actionable) base.blockedOurs++; else base.blockedClient++;
  }

  // Per-gate summary: primary count, total (overlapping) count, most common reason, sample adIDs.
  base.gates = BA_GATES.map(gate => {
    const rows = blockedRows.filter(r => r.gates.includes(gate));
    // Group on the reason with the merchant's OWN adID stripped out: portal errors embed
    // it ("WooCommerce credentials not found for advertiser 35smhome-com"), so counting
    // raw text makes every row unique and the "most common reason" always reads ×1.
    const detailCount = new Map<string, number>();
    for (const r of rows) {
      const key = generalizeDetail(r.details[gate] ?? "", r.adID);
      if (key) detailCount.set(key, (detailCount.get(key) ?? 0) + 1);
    }
    const top = [...detailCount.entries()].sort((a, b) => b[1] - a[1])[0];
    return {
      gate, ...BA_GATE_META[gate],
      primary: blockedRows.filter(r => r.primary === gate).length,
      total:   rows.length,
      topDetail:   top ? `${top[0]}${top[1] > 1 ? ` (×${top[1]})` : ""}` : "",
      sampleAdIds: rows.slice(0, 10).map(r => r.adID),
    };
  }).filter(g => g.total > 0).sort((a, b) => b.primary - a.primary || b.total - a.total);

  return base;
}

/** Drop the merchant's own adID (and any "for advertiser <x>" tail) so reasons group. */
function generalizeDetail(detail: string, adID: string): string {
  // e.g. "WooCommerce credentials not found for advertiser shop-a-com" → "… for advertiser <id>".
  let s = detail.replace(/\bfor advertiser\s+\S+/gi, "for advertiser <id>");
  // Substitute only a SUBSTANTIAL id, and only as a whole token. A short adID used as a
  // plain substring shreds ordinary words ("failed" → "f<id>iled" for adID "a"); adIDs
  // carry dots and dashes, so \b cannot be relied on for the boundary.
  if (adID.length >= 6) {
    // Escape regex metacharacters in the adID so it matches literally.
    const esc = adID.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    s = s.replace(new RegExp(`(^|[^A-Za-z0-9])${esc}(?![A-Za-z0-9])`, "gi"), "$1<id>");
  }
  return s.replace(/\s+/g, " ").trim();
}

/**
 * Enrichment cross-check: the Readiness tab and the ONBOARDING tab report the same
 * milestone from two different sources. `computeGreenReady` gates on Readiness
 * (enrichmentVerdictFor); this reports whether the onboarding `enrichmentCompletion`
 * step agrees. "" = agree (or no Readiness Completed to contradict); otherwise a
 * human-readable disagreement carrying BOTH values, so the row is auditable without
 * re-running the scan.
 */
function enrichmentAgreement(pr: PiRow | undefined, readinessVerdict: EnrVerdict): string {
  const ob = onboardingEnrichmentVerdict(pr);
  if (ob === "Completed") return "";
  return `disagree (Readiness=${readinessVerdict} · Onboarding=${onboardingEnrichmentStatus(pr)})`;
}

/**
 * Shipped/Flighting merchants that are green on EVERY readiness signal yet whose last
 * Discussion test FAILED — "ready except the test regressed". Split into:
 *   `retest`      — the clean actionable retest list (only the failing test blocks them).
 *   `notTestable` — carved out because the store is not testable (JS disabled): the test
 *                   harness can never run, so the "fail" is not a real regression.
 *   `enrMismatch` — carved out because the ONBOARDING tab's `enrichmentCompletion` step
 *                   does NOT read Completed even though the Readiness tab does. Enrichment
 *                   is cross-checked on both surfaces here (this list must be green on
 *                   EVERY signal), and a still-Started / Failed / absent onboarding step
 *                   means the merchant is not actually done enriching — retesting it now
 *                   would just re-fail. Kept ON the sheet with its reason, never dropped.
 * A row that is both not-testable and mismatched lands in `notTestable` (the harder
 * blocker — the test can never run there at all); the agreement column still reports it.
 * Superset of the Shipped-only `baTestFailed`, adding Flighting.
 */
function computeGreenTestFailedSplit(result: ParsedResult, pi: PiRow[] | null): { retest: RawRow[]; notTestable: RawRow[]; enrMismatch: RawRow[] } {
  if (!pi) return { retest: [], notTestable: [], enrMismatch: [] };
  const { adIdKey } = result;
  const piByAd = new Map(pi.map(r => [r.adID, r]));
  const failedGreen = computeGreenReady(result, pi, s => stateGroup(s) === "shipped_flighting")
    .filter(row => piByAd.get(cellVal(row, adIdKey))?.testStatus === "fail");
  const retest: RawRow[] = [], notTestable: RawRow[] = [], enrMismatch: RawRow[] = [];
  for (const row of failedGreen) {
    const pr = piByAd.get(cellVal(row, adIdKey));
    if (jsDisabledReason(pr, row)) { notTestable.push(row); continue; }
    // Second enrichment source (onboarding tab) must agree with the Readiness "Completed".
    if (onboardingEnrichmentVerdict(pr) !== "Completed") { enrMismatch.push(row); continue; }
    retest.push(row);
  }
  return { retest, notTestable, enrMismatch };
}

/** A Test Failed merchant whose store is known JS-disabled (the "Test Failed - JS Disabled" sheet row). */
export interface JsDisabledFail { adID: string; state: string; reason: string; finishedAt: string }

/** Portal `IsJSEnabled` off the row: "false" | "true" | "" (blank / unreadable = UNKNOWN). */
export function portalJsFlag(row: RawRow | undefined): string {
  if (!row) return "";
  // Header matched loosely: "IsJSEnabled", "Is JS Enabled", "is_js_enabled" all hit.
  const k = Object.keys(row).find(h => h.replace(/[\s_]/g, "").toLowerCase() === "isjsenabled");
  const v = k ? String(row[k] ?? "").trim().toLowerCase() : "";
  return v === "false" || v === "true" ? v : "";
}

/**
 * Why a FAILED test is not testable, or "" — TWO sources (2026-10-07, ops):
 *   - the failure timeline SAYS JavaScript is disabled (`isNotTestable`), or
 *   - the portal's own `IsJSEnabled` is explicitly false on the merchant's list row.
 * The timeline alone missed every JS-off merchant whose harness failed with a generic
 * message, so the tile read 0 while the portal said otherwise. A blank / unreadable flag
 * with a silent timeline is UNKNOWN and stays a failure — never cut on a guess.
 */
export function jsDisabledReason(pr: PiRow | undefined, row: RawRow | undefined): string {
  // Only a test that RAN and failed can be "JS disabled"; anything else has nothing to cut.
  if (!pr || pr.testStatus !== "fail") return "";
  const tl     = isNotTestable(pr) ? notTestableReason(pr) : "";
  const portal = portalJsFlag(row) === "false";
  if (portal && tl) return `Portal IsJSEnabled = false · timeline: ${tl}`;
  if (portal)       return "Portal IsJSEnabled = false";
  return tl;
}

/**
 * Test Failed merchants whose store is JS-DISABLED, across every state the Test Failed
 * population covers (in scope + the Blocked-on-Merchant merchants queried for it). The
 * harness cannot run there, so the "fail" is a test that never happened — they are OFF
 * the Test Failed sheet (2026-09-22). Off the sheet is not out of sight: the MCP tab
 * shows them by default (2026-10-07, ops) — removed, never dropped. ONE rule for the run
 * log's funnel and the tab's tile. Merchant-side blocked merchants are not counted here;
 * the funnel subtracts them first.
 */
export function testFailedJsDisabled(result: ParsedResult, pi: PiRow[], blockedPi: PiRow[] | null,
                                     stateByAd: Map<string, string>): JsDisabledFail[] {
  const inScopeIds = new Set(result.inScope.map(r => cellVal(r, result.adIdKey)).filter(Boolean));
  const rawByAd = new Map([...result.inScope, ...result.blockedOnMerchant].map(r => [cellVal(r, result.adIdKey), r]));
  const fails = [
    ...pi.filter(r => r.testStatus === "fail" && inScopeIds.has(r.adID)).map(r => ({ r, state: stateByAd.get(r.adID) || "(unknown)" })),
    ...(blockedPi ?? []).filter(r => r.testStatus === "fail").map(r => ({ r, state: "Blocked on Merchant" })),
  ];
  return fails
    .map(x => ({ ...x, why: jsDisabledReason(x.r, rawByAd.get(x.r.adID)) }))
    .filter(({ r, why }) => !isMerchantBlocked(r) && !!why)
    .map(({ r, state, why }) => ({ adID: r.adID, state, reason: why, finishedAt: r.testFinishedAt ?? "" }));
}

/**
 * Test Failed, split into the two variations ops works from.
 *
 *   **V1** — every readiness signal green AND the portal's Onboarding Status Details reports
 *            **Fully Onboarded**. Nothing is outstanding but the test, so the failure is the
 *            whole story and a retest is worth running.
 *   **V2** — everything else: readiness not green, onboarding not complete, or the portal
 *            published no onboarding verdict at all. Retesting these just re-fails.
 *
 * Two deliberate rules:
 *   - **A Fully Onboarded verdict makes the onboarding-derived errors stale**, so V1 is cut
 *     from the RELAXED green gate (`trustFullyOnboarded`). `v1ByIgnoring` reports how many
 *     merchants reach V1 only because of that, so the effect of the rule is always visible
 *     and never has to be taken on trust.
 *   - **Unknown is not Fully Onboarded.** A merchant whose payload carried no rollup verdict
 *     falls to V2 — we cannot assert a completion the portal never claimed.
 *
 * Blocked-on-Merchant rows are out of scope everywhere else and their readiness is never
 * evaluated, so they can only ever be V2 — never counted as ready.
 */
export function computeTestFailedVariations(result: ParsedResult, pi: PiRow[] | null, piBlocked: PiRow[] | null): {
  v1: string[]; v2: string[]; v1ByIgnoring: string[];
  strictGreen: Set<string>; relaxedGreen: Set<string>;
} {
  // @returns v1 / v2 adID lists, v1ByIgnoring (V1 only thanks to the Fully Onboarded rule), and
  //          the strict / relaxed green sets so callers can reuse them without recomputing.
  const { adIdKey } = result;
  const byAd  = new Map([...(pi ?? []), ...(piBlocked ?? [])].map(r => [r.adID, r]));
  // "failed" = the test RAN and failed (testStatus "fail"); Not Run is never Test Failed (§2).
  const failed = (row: RawRow): boolean => byAd.get(cellVal(row, adIdKey))?.testStatus === "fail";
  const strictGreen  = new Set((pi ? computeGreenReady(result, pi, () => true)       : []).map(r => cellVal(r, adIdKey)));
  const relaxedGreen = new Set((pi ? computeGreenReady(result, pi, () => true, true) : []).map(r => cellVal(r, adIdKey)));

  const v1: string[] = [], v2: string[] = [], v1ByIgnoring: string[] = [];
  // JS-disabled is off V1/V2 here too — the tab's tiles must agree with the sheet.
  const testable = (row: RawRow): boolean => !jsDisabledReason(byAd.get(cellVal(row, adIdKey)), row);
  // In-scope failures: V1 needs relaxed-green AND an explicit Fully Onboarded verdict.
  for (const row of dedupeByAdId(result.inScope.filter(failed).filter(testable), adIdKey)) {
    const adID = cellVal(row, adIdKey);
    if (relaxedGreen.has(adID) && isFullyOnboarded(byAd.get(adID))) {
      v1.push(adID);
      if (!strictGreen.has(adID)) v1ByIgnoring.push(adID);
    } else v2.push(adID);
  }
  // Blocked-on-Merchant failures (always empty since 2026-09-11) can only ever be V2.
  for (const row of dedupeByAdId(result.blockedOnMerchant.filter(failed).filter(testable), adIdKey)) v2.push(cellVal(row, adIdKey));
  return { v1, v2, v1ByIgnoring, strictGreen, relaxedGreen };
}

// ════════════════════════════════════════════════════════════════════════════════════
// ── State readiness classification (all merchants — Shopify + WooCommerce) ──────
// One row per in-scope merchant on the "Readiness" sheet: its test outcome bucket, or —
// when no test ran — its enrichment verdict. Feeds the per-state Summary blocks and the
// Visual Summary's `TEST — <state>` blocks via testOutcome().

/** The six Readiness buckets: test outcome first, enrichment verdict only when the test did not run. */
export type ShippedBucket =
  | "Test Passed"
  | "Test Failed"
  | "Test Not Run — Enrichment Failed"
  | "Test Not Run — Enrichment In Progress"
  | "Test Not Run — Missing Enrichment"
  | "Test Not Run — Enrichment Completed";

/** One row of the Readiness sheet / per-state readiness stats — built by `computeStateReadiness`. */
export interface StateReadinessRow {
  adID:             string;
  platform:         string;   // Shopify | WooCommerce (inferred from adID host)  // (that note is historical — the value now comes from platformOf(), i.e. the portal's Platform field)
  state:            string;   // project Status (Shipped / Merchant Testing / Flighting / …)
  testResult:       string;   // Pass | Fail | Not Run
  testFinishedAt:   string;   // ISO timestamp of the last test run ("" if none)
  testDuration:     string;   // last run duration "Ns" ("" if unknown)
  testSession:      string;   // last run session UUID ("" if none)
  enrichmentVerdict:string;   // Completed | Failed | InProgress | Missing
  bucket:           ShippedBucket;
  testTimeline:     string;   // failure timeline as a multi-line cell ("" unless test failed)
  testNote:         string;   // "" when the verdict is authoritative; otherwise why it is NOT
                              //   (discussion HTTP error / unreadable verdict) — such a row sits
                              //   in a "Not Run" bucket but its real outcome is unknown.
  jsDisabled:       string;   // a FAILED test on a JS-disabled store: why (jsDisabledReason), "" otherwise
}

/** Failure timeline → one multi-line Excel cell (oldest-first). "" when none. */
function formatTimeline(tl?: TimelineEntry[]): string {
  if (!tl || tl.length === 0) return "";
  return tl.map(e => `${e.timestamp} · ${e.user} · ${e.text}`).join("\n");
}

/** Shopify gate — adID hosted on *.myshopify.com (WooCommerce/WordPress excluded). */
const isShopify = isShopifyAdId;

/**
 * Scope: ALL in-scope adIDs (Shopify + WooCommerce), ALL states (Shipped, Merchant
 * Testing, Flighting, …). Each row carries its project `state`. Bucket by the discussion test outcome
 * (live, on PiRow.testStatus); when the test was never run, judge the Enrichment from
 * the LIVE Readiness-tab signal (PiRow.readinessEnrichmentStatus = /portal-api/merchants/readiness
 * → enrichmentStage2Status), falling back to the export snapshot only when the live
 * fetch returned nothing. Mapping mirrors the portal Readiness tab EXACTLY:
 *   pass                          → Test Passed
 *   fail                          → Test Failed
 *   not_run + "Completed"         → Test Not Run — Enrichment Completed
 *   not_run + "Failed"/Error      → Test Not Run — Enrichment Failed
 *   not_run + queued/started      → Test Not Run — Enrichment In Progress
 *   not_run + anything else       → Test Not Run — Missing Enrichment
 * Unlike the portal (which collapses queued/started into Missing), In Progress is
 * split out via the onboarding `enrichmentCompletion` step (PiRow.enrichmentStage2Status).
 * Requires a live run (test + readiness come from Phase 2); [] without `pi`.
 */
export function computeStateReadiness(result: ParsedResult, pi: PiRow[] | null): StateReadinessRow[] {
  if (!pi) return [];
  const { inScope, adIdKey, statusKey, e2Key } = result;

  // A merchant with no PiRow defaults to "not_run" here — computeStateReadiness only runs after
  // an index run, and its `testNote` column carries the UNKNOWN cases (unreadable Discussion).
  const testByAd = new Map(pi.map(r => [r.adID, r.testStatus ?? "not_run"]));
  const piByAd   = new Map(pi.map(r => [r.adID, r]));

  const out: StateReadinessRow[] = [];
  const seen = new Set<string>();
  for (const row of inScope) {
    const adID = cellVal(row, adIdKey);
    if (!adID || seen.has(adID)) continue;   // all platforms (Shopify + WooCommerce)
    seen.add(adID);

    const state  = cellVal(row, statusKey) || "(none)";
    const test   = testByAd.get(adID) ?? "not_run";
    const pr     = piByAd.get(adID);

    // MERCHANT-SIDE BLOCKED is not fixable on our side and is treated as fully OUT OF
    // SCOPE for readiness — excluded from the State Readiness total, every bucket, the
    // donut and the State Readiness sheet. Tracked only on the dedicated
    // "Client Blocked (Re-OAuth)" / "Merchant-Side Ingestion" sheets + KPI tiles.
    if (isMerchantBlocked(pr)) continue;

    // Enrichment readiness via the shared classifier (live Readiness-tab value,
    // falling back to the export snapshot). Completed / Failed / InProgress / Missing.
    const e2Val = e2Key ? cellVal(row, e2Key) : "";
    const enrV  = enrichmentVerdictFor(pr, e2Val);

    // Test outcome outranks enrichment; enrichment only decides among the Not Run buckets.
    let bucket: ShippedBucket;
    const enrichmentVerdict: string = enrV;
    if (test === "pass")      bucket = "Test Passed";
    else if (test === "fail") bucket = "Test Failed";
    else if (enrV === "Completed")  bucket = "Test Not Run — Enrichment Completed";
    else if (enrV === "Failed")     bucket = "Test Not Run — Enrichment Failed";
    else if (enrV === "InProgress") bucket = "Test Not Run — Enrichment In Progress";
    else                            bucket = "Test Not Run — Missing Enrichment";

    const testResult = test === "pass" ? "Pass" : test === "fail" ? "Fail" : "Not Run";
    out.push({
      adID, platform: platformOf(adID), state, testResult,
      testFinishedAt: pr?.testFinishedAt ?? "",
      testDuration:   pr?.testDurationSec != null ? `${pr.testDurationSec}s` : "",
      testSession:    pr?.testSession ?? "",
      enrichmentVerdict, bucket,
      testTimeline:   formatTimeline(pr?.testTimeline),
      testNote:       pr?.testUnavailable ?? "",
      jsDisabled:     jsDisabledReason(pr, row),
    });
  }
  return out;
}

// ════════════════════════════════════════════════════════════════════════════════════
// ── Green - Test Not Run — the test QUEUE (2026-10-20, ops) ──────────────────
//
// Every readiness signal green (computeGreenReady — the same gate BA Upgrade Ready and Test
// Failed read) and NO test verdict yet: the merchants a test run should be queued for. All
// in-scope states. Ordered as a work queue:
//   1 — Queue now      : verdict is a real "not run", store testable, enrichment agrees on both tabs
//   2 — Confirm first  : the verdict is UNKNOWN (Discussion unreadable / not fetched — it may
//                        have run), or the onboarding tab's enrichment step disagrees
//   3 — Not testable   : portal IsJSEnabled = false — the harness cannot run (Script Email)
// then by band (P1 first), then by enrichment completion, OLDEST first (waiting longest).
// A blank IsJSEnabled is UNKNOWN and is NOT cut (§0) — it stays in tier 1 and says so.

/** Queue tier: 1 queue now · 2 confirm first · 3 not testable. */
export type GreenNotRunTier = 1 | 2 | 3;
/** One row of the "Green - Test Not Run" sheet — built by `greenTestNotRun`. */
export interface GreenNotRunRow {
  adID: string; platform: string; state: string; pri: string; experience: string;
  tier: GreenNotRunTier; queue: string; why: string;
  greenBasis: string; testStatus: string; jsEnabled: string;
  enrichmentReadiness: string; enrichmentOnboarding: string; agreement: string;
  enrichmentAt: string; onboarding: string;
}

/** Printed label per tier — the "Queue" column. */
const GNR_QUEUE: Record<GreenNotRunTier, string> = { 1: "1 — Queue now", 2: "2 — Confirm first", 3: "3 — Not testable" };

/**
 * The test queue: merchants green on every readiness signal (relaxed gate — Fully Onboarded
 * makes stale onboarding errors moot, named on the row as `greenBasis`) that have no pass / fail
 * test verdict. Tiered (see the block above) then sorted tier → band → oldest enrichment.
 * No index run ⇒ [] (green cannot be judged without the live step table).
 */
export function greenTestNotRun(result: ParsedResult, pi: PiRow[] | null): GreenNotRunRow[] {
  if (!pi) return [];
  const { adIdKey, statusKey, e2Key, expKey } = result;
  const piByAd  = new Map(pi.map(r => [r.adID, r]));
  const strict  = new Set(computeGreenReady(result, pi, () => true).map(r => cellVal(r, adIdKey)));
  const relaxed = computeGreenReady(result, pi, () => true, true);
  const out: GreenNotRunRow[] = [];
  for (const row of dedupeByAdId(relaxed, adIdKey)) {
    const adID = cellVal(row, adIdKey);
    const pr   = piByAd.get(adID);
    // A verdict already exists (pass or fail) ⇒ this merchant is not in the queue.
    if (pr?.testStatus === "pass" || pr?.testStatus === "fail") continue;
    // relaxed ⊇ strict; a relaxed-only row is green only because Fully Onboarded made its
    // onboarding errors stale — the same basis Test Failed V1 uses, named on the row.
    const state = cellVal(row, statusKey);
    const enrV  = enrichmentVerdictFor(pr, e2Key ? cellVal(row, e2Key) : "");
    const dis   = enrichmentAgreement(pr, enrV);
    const js    = portalJsFlag(row);
    // UNKNOWN verdict: the Discussion was unreadable (testUnavailable) or never fetched (undefined).
    const unknownVerdict = pr?.testUnavailable
      ? `UNKNOWN — ${pr.testUnavailable}`
      : pr?.testStatus === undefined ? "UNKNOWN — test status not fetched" : "";
    // Tier decision, first match: JS explicitly off → 3; verdict UNKNOWN → 2; enrichment tabs
    // disagree → 2; otherwise 1 (a blank IsJSEnabled stays in tier 1 and says so).
    let tier: GreenNotRunTier = 1, why = "";
    if (js === "false")       { tier = 3; why = "Portal IsJSEnabled = false — the harness cannot run; ask the merchant to enable JS (Script Email)"; }
    else if (unknownVerdict)  { tier = 2; why = `${unknownVerdict} — it may already have run; check the Discussion before queueing`; }
    else if (dis)             { tier = 2; why = `Onboarding enrichment ${dis} — a test now may just fail`; }
    else                      { why = js ? "ready — green, never tested" : "ready — green, never tested (IsJSEnabled blank: UNKNOWN, not cut)"; }
    out.push({
      adID, platform: platformOf(adID), state: state || "(none)", pri: priorityTag(state),
      experience: expKey ? cellVal(row, expKey) : "",
      tier, queue: GNR_QUEUE[tier], why,
      greenBasis: strict.has(adID) ? "Strict — every signal green" : "Fully Onboarded — stale onboarding errors ignored",
      testStatus: unknownVerdict || "Not Run",
      jsEnabled: js || "(blank — UNKNOWN)",
      enrichmentReadiness: enrV,
      enrichmentOnboarding: onboardingEnrichmentStatus(pr),
      agreement: dis || "agree",
      enrichmentAt: enrichmentAtFor(pr),
      onboarding: onboardingRollupLabel(pr),
    });
  }
  // Sort keys: unknown band → 99 (last); unparseable enrichment time → Infinity (last).
  const band = (r: GreenNotRunRow) => statePriority(r.state).pri ?? 99;
  const at   = (r: GreenNotRunRow) => { const t = Date.parse(r.enrichmentAt); return Number.isNaN(t) ? Infinity : t; };
  return out.sort((a, b) => a.tier - b.tier || band(a) - band(b) || at(a) - at(b) || a.adID.localeCompare(b.adID));
}

/** Readiness buckets in display order — the column order of every per-state block. */
const SHIPPED_BUCKETS: ShippedBucket[] = [
  "Test Passed", "Test Failed",
  "Test Not Run — Enrichment Failed",
  "Test Not Run — Enrichment In Progress",
  "Test Not Run — Missing Enrichment", "Test Not Run — Enrichment Completed",
];

/** Per-bucket counts for a set of readiness rows. */
function bucketStats(rows: StateReadinessRow[]) {
  // Returns: total plus one count per bucket; testFailedJsDisabled is a subset of testFailed.
  return {
    total:             rows.length,
    testPassed:        rows.filter(r => r.bucket === "Test Passed").length,
    testFailed:        rows.filter(r => r.bucket === "Test Failed").length,
    // Inside Test Failed, NOT beside it: the test never ran on these stores (JS disabled).
    testFailedJsDisabled: rows.filter(r => r.bucket === "Test Failed" && !!r.jsDisabled).length,
    notRunEnrFailed:   rows.filter(r => r.bucket === "Test Not Run — Enrichment Failed").length,
    notRunEnrInProg:   rows.filter(r => r.bucket === "Test Not Run — Enrichment In Progress").length,
    notRunEnrMissing:  rows.filter(r => r.bucket === "Test Not Run — Missing Enrichment").length,
    notRunEnrOk:       rows.filter(r => r.bucket === "Test Not Run — Enrichment Completed").length,
  };
}

/**
 * The test outcome for one population (2026-10-30, ops: "add Test Failed for Merchant Testing
 * and Processing — test not run is not a Test failed"). Same rows and buckets as State
 * Readiness; only the reading is stricter:
 *   failed            — a real failed run; the same merchants the 'Test Failed' sheet lists
 *   failedJsDisabled  — the portal says "fail" but the store has JS off: the test never RAN
 *   notRun            — no tests_finished verdict in a Discussion we read
 *   unknown           — no verdict because the Discussion could not be read: UNKNOWN, never not-run
 */
export function testOutcome(rows: StateReadinessRow[]) {
  const fail = rows.filter(r => r.bucket === "Test Failed");
  // Note: `testNote` non-empty marks a Not Run whose real outcome is unknown (Discussion unread).
  const notRun = rows.filter(r => r.testResult === "Not Run");
  return {
    total:            rows.length,
    passed:           rows.filter(r => r.bucket === "Test Passed").length,
    failed:           fail.filter(r => !r.jsDisabled).length,
    failedJsDisabled: fail.filter(r => !!r.jsDisabled).length,
    notRun:           notRun.filter(r => !r.testNote).length,
    unknown:          notRun.filter(r => !!r.testNote).length,
  };
}

/** Distinct states present, ordered with the known lifecycle first. */
function statesInOrder(rows: StateReadinessRow[]): string[] {
  const known = ["Shipped", "Flighting", "Merchant Testing", "Processing"];
  const present = Array.from(new Set(rows.map(r => r.state)));
  const head = known.filter(k => present.some(p => norm(p) === norm(k)));
  const tail = present.filter(p => !known.some(k => norm(k) === norm(p))).sort();
  return [...head.map(k => present.find(p => norm(p) === norm(k))!), ...tail];
}

/** Dashboard/summary payload: aggregate + per-state bucket counts. `all` = every
 *  in-scope merchant; `shippedFlighting` = LIVE merchants only (Shipped + Flighting) —
 *  the actionable scope for test-failed, since a test only runs once a merchant is live. */
function stateReadinessStats(rows: StateReadinessRow[]) {
  const byState: Record<string, ReturnType<typeof bucketStats>> = {};
  for (const st of statesInOrder(rows)) {
    byState[st] = bucketStats(rows.filter(r => r.state === st));
  }
  return {
    all:              bucketStats(rows),
    shippedFlighting: bucketStats(rows.filter(r => stateGroup(r.state) === "shipped_flighting")),
    byState,
  };
}

// ════════════════════════════════════════════════════════════════════════════════════
// ── Workbook presentation: FOCUS columns (hide, never delete) and MERGED sheets (§8) ──
// ════════════════════════════════════════════════════════════════════════════════════
//
// ── FOCUS — the columns that answer each sheet's question ────────────────────
//
// 2026-09-22, ops: "each sheet has too many column … sometime bit hard to find the real
// issue". Every column was added because somebody needed it once, and the diagnostic tail
// (Step to Fix · Onboarding … · Verification · Attempt Integrity) rides on ten sheets.
//
// ⚠ NOTHING IS REMOVED. The extra columns are HIDDEN — the data is still in the file, one
// "select all → Unhide" away, and every filter still reads it. Deleting them would delete
// the evidence a verdict rests on, which is the opposite of the rule this workbook is built
// on. The Visual Summary prints how many columns each sheet shows and how many it hides, so
// a hidden column is never a silent one.
//
// A sheet absent from this map keeps ALL its columns: the default is "show everything", so a
// NEW sheet is never quietly trimmed by a list nobody updated.

/** Always visible wherever they appear — the row's identity. */
/** Enrichment Skipped sheet: worst first — a hidden failure, then a blocker, then UNKNOWN, then the benign. */
const SKIP_CHECK_ORDER: EnrichSkipCheckVerdict[] = ["STAGE FAILED", "NO CONFIG", "INDEX BLOCKED", "UNKNOWN", "NOT STARTED", "RUNNING", "COMPLETED"];
// (The "Always visible wherever they appear" doc above belongs to FOCUS_ALWAYS, on this line.)
const FOCUS_ALWAYS = ["adID", "AdID", "Platform"];

/** Index sheet: the safety verdict the portal means (`safetyShown`), beside the verbatim column. */
const SAFETY_PORTAL_COL = "Safety (Portal)";

/**
 * Sheet → the columns to keep visible, plus the question the sheet answers (printed in the
 * Visual Summary's "WHERE TO LOOK" guide). A name matches a header EXACTLY or as a prefix,
 * so a header carrying a live count ("Scope — out-of-scope sweep ran: …") still matches.
 */
const FOCUS: Record<string, { asks: string; cols: string[] }> = {
  "Index": { asks: "the in-scope roster, every original column",
    cols: ["Status", "Experience", "SafetyCheckStatus", SAFETY_PORTAL_COL, "EnrichmentStage2Status", "IsBrandVoiceEnabled", "IsClientConfigEnabled"] },
  "Not Eligible (Out of Scope)": { asks: "who is out because CosmosMetadata isEligible is not Eligible",
    cols: ["Eligibility", "isEligible", "Status", "Why It Is Out of Scope"] },
  "No Analytics Project": { asks: "who has no Analytics project on the MerchantPortal Overview",
    cols: ["Analytics Project", "Band", "Status", "Why"] },
  "Live Without Enrichment": { asks: "which LIVE merchants have no completed enrichment, how long, whose side — the list to hand Engineering",
    cols: ["State", "EnrichmentStage2", "Last Status At", "Days Without Enrichment", "Whose Side?", "Why", "Enrichment Failure Reason", "Triggers DISCARDED", "Discarded — Sent By"] },
  "EnrichmentStage2 Issues": { asks: "why enrichment has not completed, per merchant",
    cols: ["Not Started — Whose Side?", "Why Blocked", "Status", "EnrichmentStage2", "Rollout %", "Rollout", "Blocker Source", "Enrichment Blocker", "Enrichment Skipped", "Enrichment Tab (Stages)", "Enrichment Failure Reason", "Enrichment Only?", "Other Issues Remaining", "Step to Fix"] },
  "MerchantPortal UI Mismatch": { asks: "where the MerchantPortal portal shows two contradicting answers for one merchant",
    cols: ["Status", "Check", "Step", "MerchantPortal shows", "…but also shows", "Latest Timestamp"] },
  "Enrichment Skipped (Discussion)": { asks: "whose manual enrichment triggers the pipeline threw away — and is the skip hiding an index block or a Stage 2/3 failure",
    cols: ["Status", "Skip Check", "Index Blocked?", "Enrichment Failure Reason", "Enrichment Stage Failure", "Skip Check — Why", "Rollout %", "Skips", "Latest Reason", "Triggers DISCARDED", "Discarded — Sent By", "Verdict"] },
  "Resolved Since Last Run": { asks: "what the previous run had and this run no longer has — resolved, after a retrigger or not",
    cols: ["Outcome", "Issue", "Detail", "Retriggered Between Runs", "Triggers (ledger + Discussion)", "State Then", "State Now"] },
  "Product_Index_Failures_List": { asks: "whose Product Index failed, and with what error",
    cols: ["Status", "Error_Details", "Step to Fix", "Verification"] },
  "Product Index Unknown": { asks: "whose Product Index verdict could not be read",
    cols: ["Status", "Why_Unknown", "Step to Fix"] },
  "Safety Cleared Not Progressed": { asks: "we cleared their safety block — why have they not moved",
    cols: ["Priority (state band)", "State", "Clearance Verdict", "Days Since Clearance", "Whose side is it on?", "What is still holding it"] },
  "Onboarding Failures": { asks: "which onboarding step to go fix, per merchant",
    cols: ["Step to Fix", "Why It Failed", "Failed (verified)", "Merchant Status", "Verification"] },
  "Failure Rollup": { asks: "which step fails for the most merchants",
    cols: ["Step Name", "Merchants Failing (verified)", "Most Common Error", "Sample adIDs"] },
  "Shipped - Why Not BA": { asks: "a Shipped merchant has not upgraded — what is holding it",
    cols: ["Verdict — why not upgraded to BA", "Blocking Gate", "All Readiness Green", "Step Gaps", "Worst Gap", "Last Test"] },
  "Onboarding Partial / In Progress": { asks: "the portal says onboarding is Partial or In Progress — its message, and where to start unblocking",
    cols: ["Onboarding Status (portal)", "Portal Message (verbatim)", "Merchant Status", "Pri", "Look At First", "Error (verbatim)", "Owner", "Next Action"] },
  "Onboarding Ignored (Complete)": { asks: "errors ignored because the portal says onboarding completed",
    cols: ["Merchant Status", "Portal Verdict", "Ignored Onboarding Errors (named)", "Removed From"] },
  "Verification": { asks: "where the portal disagrees with itself about a failure — FALSE errors, DISPUTED claims, payloads never verified (every verdict is counted on the Summary)",
    cols: ["Step", "Verdict", "Claimed By", "Claim Text", "Attempt Integrity"] },
  "Missing Steps (Action)": { asks: "which missing step may be retriggered, and which the guardrail holds",
    cols: ["Priority (state band)", "State", "Missing Step", "Trigger Now?", "Why", "Auto-Retrigger (guardrail)", "Guardrail Reason"] },
  "Client Blocked (Re-OAuth)": { asks: "who needs the MERCHANT to re-authorize the store",
    cols: ["Status", "Product Index", "Blocker (client re-OAuth required)"] },
  "Who Fixes It": { asks: "every error in this run — who fixes it (you on Today · an engineer · the merchant · undecided · not an error) and what help is needed",
    cols: ["Who Fixes It", "Help Needed", "Merchants", "On Today", "By State", "Steps", "Error (verbatim sample)", "Contact"] },
  "Error Catalog": { asks: "what distinct things are going wrong, and who owns each",
    cols: ["Verdict", "Blocker Kind", "Cause", "Merchants", "Occurrences", "What To Do", "Error (verbatim sample)"] },
  "Merchant-Side Ingestion": { asks: "the merchant's own worklist — blockers no engineer here can clear, and who to move to Blocked on Merchant",
    cols: ["Scope", "Band", "Status", "Recommended State Change", "Blocker Kind", "Cause", "What The Merchant Must Do", "Cause Determined?", "⚠ Also OURS"] },
  "Store Unavailable (Confirmed)": { asks: "whose storefront a BROWSER confirmed is really down — the move-to-Store-Unavailable worklist",
    cols: ["Platform", "State", "Band", "Move?", "Browser Verdict", "Why the storefront was suspected", "Browser Reason", "Probed At"] },
  // `Not Testable Reason` is no longer among the visible columns: since 2026-09-22 the
  // JS-disabled merchants are off this sheet entirely, so that cell is always blank here.
  // The column itself stays in the file (hidden) — the header is part of the layout.
  "Test Failed": { asks: "whose last test failed, and whether they are even retestable",
    cols: ["State", "Variation", "Blocker Note", "All Readiness Green", "Test Result", "Last Test At", "Failing Since (streak)", "Changed After Last Test?", "Testable"] },
  "Test Failed - JS Disabled": { asks: "whose test 'failed' only because the store has JavaScript OFF — never ran, nothing to fix on our side; ask the merchant to enable JS (Script Email)",
    cols: ["Platform", "State", "Experience", "JS Disabled — Source", "Why (verbatim)", "Last Test At"] },
  "Green - Test Not Run": { asks: "every readiness signal green but never tested — the test queue, in order (Queue now → Confirm first → Not testable)",
    cols: ["Queue #", "Pri", "State", "Queue", "Why", "Test Status", "Enrichment Completed At"] },
  // Deliberately NOT trimmed — every column IS the answer there: Readiness · Webhook Issues ·
  // JSON - Review (small already) · Step Matrix (the 15-step grid is the point) ·
  // Summary / Visual Summary (two columns of prose).
};

/** One sheet's header row, as strings. */
/** One sheet's header row, as strings ("" for a blank header cell). Empty sheet ⇒ []. */
function headerRow(ws: XLSX.WorkSheet): string[] {
  const ref = ws["!ref"];
  if (!ref) return [];
  const r = XLSX.utils.decode_range(ref);
  const out: string[] = [];
  for (let c = r.s.c; c <= r.e.c; c++) {
    const cell = ws[XLSX.utils.encode_cell({ r: r.s.r, c })];
    out.push(cell && cell.v != null ? String(cell.v) : "");
  }
  return out;
}

/** focusWorkbook()'s per-sheet answer: columns shown vs total, and the question the sheet asks. */
export interface FocusReport { sheet: string; shown: number; total: number; asks: string }

/**
 * Hide every column a sheet does not need to answer its question. Returns what it did, so
 * the Visual Summary can say it in words — a hidden column nobody announces is exactly the
 * "where did that column go" problem this is meant to avoid.
 */
/**
 * THE tab order of the full export (2026-12-18, export UX review: "Start → Work → Reference → Diagnostics"). Internal
 * names, AFTER the merge (so a part never appears here — its merged sheet does). Diagnostics stay VISIBLE, last (ops).
 * A tab not listed falls into REFERENCE (never lost, never first); tests/export-tab-order.spec.ts fails until it is listed.
 */
export const EXPORT_TAB_GROUPS: ReadonlyArray<{ group: "start" | "work" | "reference" | "diagnostics"; title: string; tabs: readonly string[] }> = [
  { group: "start", title: "START HERE", tabs: ["Visual Summary", "Summary", "Run Status"] },
  { group: "work", title: "WORK — one action per merchant", tabs: [
    "Missing Steps (Action)", "Who Fixes It", "Merchant-Side Ingestion", "Onboarding Failures", "Test Failed",
    "JS Off or Unknown", "Green - Test Not Run", "Webhook Issues", "Enrichment Issues", "Live Without Enrichment", "Safety Cleared Not Progressed",
    "Shipped - Why Not BA", "No Analytics Project", "Bug Fixing Worklist", "Blocked on Safety - Action", "Blocked on Merchant - Action"] },
  { group: "reference", title: "REFERENCE — look a merchant up", tabs: [
    "Step Matrix", "Step Priority", "Readiness", "Index", "Resolved Since Last Run", "Not Eligible (Out of Scope)",
    "Real Unsafe", "Not Eligible - Safe Onboarded"] },
  { group: "diagnostics", title: "DIAGNOSTICS — why a verdict was reached", tabs: [
    "Error Catalog", "JSON - Review", "Portal Disagreements", "Product Index Issues", "Block Reverted"] },
];
/** The group a tab belongs to — an unlisted tab is REFERENCE. */
export function exportTabGroup(name: string, groups: typeof EXPORT_TAB_GROUPS = EXPORT_TAB_GROUPS): (typeof EXPORT_TAB_GROUPS)[number]["group"] {
  return groups.find(g => g.tabs.includes(name))?.group ?? "reference";
}
/** The full export's tabs in THE order: group, then the group's list, unlisted reference tabs after the listed ones. */
export function orderExportTabs(names: readonly string[], groups: typeof EXPORT_TAB_GROUPS = EXPORT_TAB_GROUPS): string[] {
  const rank = (n: string): number => {
    const gi = groups.findIndex(g => g.group === exportTabGroup(n, groups));
    const ti = groups[gi].tabs.indexOf(n);
    return gi * 1000 + (ti < 0 ? 999 : ti);
  };
  return names.map((n, i) => ({ n, i })).sort((a, b) => rank(a.n) - rank(b.n) || a.i - b.i).map(x => x.n);
}

/** THE tab order of the retrigger-only workbooks (Waitlisted · Pending · Bug Fixing · the two Blocked pulls), same four
 *  groups: the pull's own worklist first (a Blocked pull's '… - Action' before Retrigger Now — its steps are not retriggered). */
export const RETRIGGER_TAB_GROUPS: typeof EXPORT_TAB_GROUPS = [
  { group: "start", title: "START HERE", tabs: ["Summary", "Run Status"] },
  { group: "work", title: "WORK — one action per merchant", tabs: [
    "Bug Fixing Worklist", "Pending Worklist", "Blocked on Safety - Action", "Blocked on Merchant - Action",
    "Retrigger Now", "Held by Guardrail", "Who Fixes It", "Merchant-Side Ingestion", "Onboarding Partial-In Progress"] },
  { group: "reference", title: "REFERENCE — look a merchant up", tabs: [
    "Readiness", "Step Matrix", "Not Indexed", "Resolved Since Last Run", "Real Unsafe", "Not Eligible - Safe Onboarded"] },
  { group: "diagnostics", title: "DIAGNOSTICS — why a verdict was reached", tabs: ["ProductIngestion Errors", "Block Reverted"] },
];

/** The WHERE TO LOOK guide: one line per tab (rows · columns shown), grouped under the four titles, in tab order. */
export function whereToLookAoa(wb: XLSX.WorkBook, focus: FocusReport[], merges: MergeReport[], groups: typeof EXPORT_TAB_GROUPS, on: string): (string | number)[][] {
  const groupOf = (n: string) => exportTabGroup(n, groups);
  const tabOrder = new Map(wb.SheetNames.map((n, i) => [n, i]));
  const guideLines = (f: FocusReport): (string | number)[][] => {
    const m = merges.find(x => x.sheet === f.sheet);
    const line = [
      m ? `${f.sheet} — combined: ${m.kinds.map(k => k.kind).join(" · ")}` : `${f.sheet}${f.asks ? ` — ${f.asks}` : ""}`,
      Math.max(0, XLSX.utils.decode_range(wb.Sheets[f.sheet]["!ref"] ?? "A1").e.r),
      f.shown === f.total ? `all ${f.total}` : `${f.shown} of ${f.total} (${f.total - f.shown} hidden)`,
    ] as (string | number)[];
    return [line, ...(m?.kinds ?? []).flatMap(k => [
      [`    ↳ Kind = ${k.kind}${FOCUS[k.kind]?.asks ? ` — ${FOCUS[k.kind].asks}` : ""}`, k.rows,
        k.rows ? "" : "its columns hidden — no rows"] as (string | number)[],
      ...(k.note ? [[`        ⚠ ${k.note}`, "", ""] as (string | number)[]] : [])]),
      ...(m?.folded ? [[`    ↳ ${m.folded} merchant(s) are on more than one Kind — ONE row each, Kind lists both (filter 'contains')`, m.folded, ""] as (string | number)[]] : [])];
  };
  return [
    [],
    ["WHERE TO LOOK", "Rows", "Columns shown"],
    ["Tabs run in this order: START HERE → WORK (one action per merchant) → REFERENCE (look a merchant up) → DIAGNOSTICS (why a verdict was reached).", "", ""],
    ["Each sheet is trimmed to the columns that answer its question.", "", ""],
    ["NOTHING is deleted — the rest are HIDDEN: select all columns → right-click → Unhide.", "", ""],
    ...(merges.length ? [["Related sheets are COMBINED: filter the 'Kind' column (the old sheet's name) to get one back. Every Kind is listed below with its rows, 0 included.", "", ""] as (string | number)[]] : []),
    ...[...focus].filter(f => f.sheet !== on)   // the sheet the guide is written on
      .sort((a, b) => (tabOrder.get(a.sheet) ?? 0) - (tabOrder.get(b.sheet) ?? 0))
      .flatMap((f, i, all) => {
        const g = groupOf(f.sheet);
        const head = i === 0 || groupOf(all[i - 1].sheet) !== g
          ? [[], [groups.find(x => x.group === g)!.title, "", ""]] as (string | number)[][] : [];
        return [...head, ...guideLines(f)];
      }),
  ];
}

export function focusWorkbook(wb: XLSX.WorkBook, merges: MergeReport[] = []): FocusReport[] {
  // @param merges  the merged-sheet report from mergeWorkbookSheets — a merged sheet's focus
  //                list is built from its parts' FOCUS entries
  const report: FocusReport[] = [];
  // A merged sheet shows the union of its parts' focus columns; a part with no FOCUS
  // entry keeps every one of its columns (same default as an unlisted sheet). A part with
  // ZERO rows shows none of its own (2026-12-07): its columns are blank on every row — e.g.
  // the 15 storefront-probe columns when the probe did not run. Hidden, never deleted, and
  // the guide's `↳ Kind =` line says the part has 0 rows and why.
  const mergedSpec = (m: MergeReport): { asks: string; cols: string[] } => ({
    asks: m.kinds.map(k => `${k.kind}: ${FOCUS[k.kind]?.asks ?? "every column"}`).join(" | "),
    cols: ["Kind", ...m.kinds.filter(k => k.rows > 0).flatMap(k => FOCUS[k.kind]?.cols ?? k.head)],
  });
  for (const name of wb.SheetNames) {
    const ws = wb.Sheets[name];
    if (!ws) continue;
    const m = merges.find(x => x.sheet === name);
    const spec = m ? mergedSpec(m) : FOCUS[name];
    const head = headerRow(ws);
    if (!spec) { report.push({ sheet: name, shown: head.length, total: head.length, asks: "" }); continue; }
    const keep = [...FOCUS_ALWAYS, ...spec.cols];
    const cols = (ws["!cols"] ??= []);
    let shown = 0;
    head.forEach((h, i) => {
      // Match by exact header or prefix (headers can carry a live count); blank headers are hidden.
      const visible = h !== "" && keep.some(k => h === k || h.startsWith(k));
      cols[i] = { ...(cols[i] ?? {}), hidden: !visible };
      if (visible) shown++;
    });
    report.push({ sheet: name, shown, total: head.length, asks: spec.asks });
  }
  return report;
}

// ── MERGED SHEETS — fewer tabs, nothing lost (2026-10-20, ops) ────────────────
//
// "combine the multiple sheets if that is relative, so we can have less sheets". Related
// sheets are still BUILT exactly as before — every rule that writes them is unchanged — and
// are then folded into one sheet whose first column `Kind` is the old sheet's name, so
// filtering `Kind` gives the old sheet back. Columns are the UNION of the parts' headers in
// first-seen order (a column a part never had is blank on its rows). The merged sheet sits
// where its first part was. A part with ZERO rows has no row here, so the WHERE TO LOOK guide
// prints every Kind with its count, 0 included — "written even when empty" is kept there.

/**
 * Merged sheet → its parts, in the order they are stacked. Every part is still built by its
 * own code under its old name; `mergeWorkbookSheets` folds them, adding a leading `Kind`
 * column. Pinned by tests/merged-sheets.spec.ts.
 */
export const MERGED_SHEETS: Record<string, string[]> = {
  "Product Index Issues":    ["Product_Index_Failures_List", "Product Index Unknown"],
  "Onboarding Failures":     ["Onboarding Partial / In Progress", "Onboarding Failures",
                              "Onboarding Ignored (Complete)", "Failure Rollup"],
  "Enrichment Issues":       ["EnrichmentStage2 Issues", "Enrichment Skipped (Discussion)"],
  "Portal Disagreements":    ["Verification", "MerchantPortal UI Mismatch"],
  "Merchant-Side Ingestion": ["Merchant-Side Ingestion", "Client Blocked (Re-OAuth)", "Store Unavailable (Confirmed)"],
  // 2026-12-18 export UX review: the two "the test could not run for JS" lists — JS known off (cut from Test Failed) and
  // JS flag blank / Unknown. Disjoint by construction (false vs blank), one row per merchant each. Kept right after
  // Test Failed (EXPORT_TAB_GROUPS), so §2's "right after Test Failed" still reads true.
  "JS Off or Unknown":       ["Test Failed - JS Disabled", "JS Unknown"],
};

/**
 * Merged sheets that are ONE ROW PER MERCHANT (2026-12-07, ops: "enrichment has some
 * duplicate"). A merchant on several parts — e.g. Missing enrichment AND triggers discarded —
 * printed one row per part. Here those rows fold into one, `Kind` lists every part it came from
 * ("EnrichmentStage2 Issues + Enrichment Skipped (Discussion)"), and every part's columns are on
 * it. Folded ONLY when the shared columns agree (Status, Rollout, Enrichment Tab… come from the
 * same functions); a clash keeps both rows — one part's value never overwrites another's.
 * `readSheetPart` still gives each old sheet back exactly, in its own row order.
 */
// "Onboarding Failures" too (same day): 1,489 merchants were on both `Onboarding Partial / In
// Progress` and `Onboarding Failures`, shared columns agreeing on every one. `Failure Rollup`
// rows carry no adID and are never folded.
export const ONE_ROW_PER_MERCHANT = new Set(["Enrichment Issues", "Onboarding Failures"]);
/** Joins the part names in a folded row's `Kind`. No part name contains it. */
export const KIND_SEP = " + ";

/** Each part's adID order as built — so a folded row reads back in its part's own order. */
const PART_ORDER = new Map<string, Map<string, number>>();

/** Where an old sheet lives now — "" when it was not merged. */
export function mergedSheetOf(oldName: string): string {
  for (const [merged, parts] of Object.entries(MERGED_SHEETS)) if (parts.includes(oldName)) return merged;
  return "";
}

/** kind → its header as built (`original`) and as named in the merged sheet (`merged`). */
const PART_HEADS = new Map<string, { original: string[]; merged: string[] }>();

/**
 * A sentence about ONE part, printed on its `↳ Kind =` line of the WHERE TO LOOK guide —
 * e.g. why an empty Store Unavailable part is empty. It used to ride in a column HEADER,
 * which turned a header into a paragraph and was hidden along with the column.
 */
// Keyed per workbook (WeakMap) so concurrent / successive exports never share notes.
const KIND_NOTES = new WeakMap<XLSX.WorkBook, Map<string, string>>();
/** Records the guide sentence for one merged part (`kind`) of this workbook. */
function noteKind(wb: XLSX.WorkBook, kind: string, note: string): void {
  const m = KIND_NOTES.get(wb) ?? new Map<string, string>();
  KIND_NOTES.set(wb, m);
  m.set(kind, note);
}

/** mergeWorkbookSheets()'s report for one merged sheet: its parts (rows, header, note) and the fold count. */
export interface MergeReport {
  sheet: string; kinds: { kind: string; rows: number; head: string[]; note?: string }[];
  /** Rows folded into another part's row of the same merchant (ONE_ROW_PER_MERCHANT). */
  folded: number;
}

/** Part sheets are appended under a short placeholder (`~N`) — an old name can exceed
 *  Excel's 31-char limit once prefixed, and a merged sheet may reuse a part's name. */
const STAGED = new WeakMap<XLSX.WorkBook, Map<string, string>>();
/** Appends a part sheet under a placeholder name `~N`, remembering oldName → placeholder for the merge. */
function stageSheet(wb: XLSX.WorkBook, ws: XLSX.WorkSheet, oldName: string): void {
  const m = STAGED.get(wb) ?? new Map<string, string>();
  STAGED.set(wb, m);
  const ph = `~${m.size + 1}`;
  m.set(oldName, ph);
  XLSX.utils.book_append_sheet(wb, ws, ph);
}

/**
 * Fold each MERGED_SHEETS group into one sheet. Missing parts (a sheet only an index run
 * writes) are simply absent from the group's Kind list.
 */
export function mergeWorkbookSheets(wb: XLSX.WorkBook, renames: Record<string, string> = {}): MergeReport[] {
  // @param renames  header renames applied to every part (old header → new header)
  // @returns one MergeReport per merged sheet actually written (focusWorkbook + the guide read it)
  const report: MergeReport[] = [];
  const staged = STAGED.get(wb) ?? new Map<string, string>();
  const ph = (p: string) => staged.get(p) ?? "";
  // One iteration per merged sheet: read each staged part, build the union header, stack rows.
  for (const [merged, parts] of Object.entries(MERGED_SHEETS)) {
    const present = parts.filter(p => ph(p) && wb.Sheets[ph(p)]);
    // No part of this group was written (e.g. index-run-only sheets on an upload) ⇒ no merged sheet.
    if (!present.length) continue;
    const header: string[] = ["Kind"];
    const widths = new Map<string, XLSX.ColInfo>();
    const blocks: { kind: string; head: string[]; rows: unknown[][] }[] = [];
    for (const p of present) {
      const ws  = wb.Sheets[ph(p)];
      // header:1 ⇒ array-of-arrays (row 0 = header); raw:true keeps numbers as numbers.
      const aoa = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, defval: "", raw: true });
      const original = (aoa[0] ?? []).map(h => String(h ?? ""));
      const head = original.map(s => renames[s] ?? s);
      PART_HEADS.set(p, { original, merged: head });
      head.forEach((h, i) => {
        if (!h) return;
        if (!header.includes(h)) header.push(h);
        if (!widths.has(h) && ws["!cols"]?.[i]) widths.set(h, { wch: ws["!cols"][i].wch });
      });
      // Fully blank rows are dropped so an empty part contributes zero rows (its count reads 0).
      blocks.push({ kind: p, head, rows: aoa.slice(1).filter(r => r.some(v => v !== "" && v != null)) });
    }
    // adID and Platform right after Kind — the row's identity, as on every other sheet.
    const lead = ["Kind", "adID", "Platform"].filter(h => header.includes(h));
    const cols = [...lead, ...header.filter(h => !lead.includes(h))];
    const at = new Map(cols.map((h, i) => [h, i]));
    const ai = at.get("adID");
    let out: unknown[][] = [cols];
    // Stack every part's rows under the union header, `Kind` = part name in column 0.
    for (const b of blocks) {
      const order = new Map<string, number>();
      for (const r of b.rows) {
        const line: unknown[] = new Array(cols.length).fill("");
        line[0] = b.kind;
        b.head.forEach((h, i) => { if (h && at.has(h)) line[at.get(h)!] = r[i]; });
        out.push(line);
        // Remember each part's adID order so readSheetPart can restore it after folding.
        if (ai !== undefined) { const ad = String(line[ai] ?? ""); if (!order.has(ad)) order.set(ad, order.size); }
      }
      PART_ORDER.set(b.kind, order);
    }
    let folded = 0;
    // ONE_ROW_PER_MERCHANT: fold a later row into the first row of the same adID, but only if
    // every non-blank shared cell agrees — a clash keeps both rows (no value is overwritten).
    if (ONE_ROW_PER_MERCHANT.has(merged) && ai !== undefined) {
      const blank = (v: unknown) => v === "" || v == null;
      const hostOf = new Map<string, unknown[]>();
      const keep: unknown[][] = [cols];
      for (const line of out.slice(1)) {
        const ad = String(line[ai] ?? "");
        const host = ad ? hostOf.get(ad) : undefined;
        const fits = !!host
          && !String(host[0]).split(KIND_SEP).includes(String(line[0]))    // never fold a part into itself
          && line.every((v, i) => i === 0 || blank(v) || blank(host[i]) || host[i] === v);
        if (fits) {
          line.forEach((v, i) => { if (i > 0 && !blank(v)) host![i] = v; });
          host![0] = `${host![0]}${KIND_SEP}${line[0]}`;
          folded++;
          continue;
        }
        if (ad && !host) hostOf.set(ad, line);
        keep.push(line);
      }
      out = keep;
    }
    const ws = XLSX.utils.aoa_to_sheet(out as (string | number)[][]);
    ws["!cols"] = cols.map(h => h === "Kind" ? { wch: 30 } : widths.get(h) ?? { wch: 18 });
    addAutoFilter(ws);
    // Drop the staged parts; the merged sheet takes the first part's position.
    // Replace the staged `~N` parts with the merged sheet at the earliest part's position.
    const gone = new Set(present.map(ph));
    const pos  = wb.SheetNames.findIndex(n => gone.has(n));   // earliest part
    for (const p of present) { delete wb.Sheets[ph(p)]; staged.delete(p); }
    wb.SheetNames = wb.SheetNames.filter(n => !gone.has(n));
    wb.Sheets[merged] = ws;
    wb.SheetNames.splice(Math.min(pos, wb.SheetNames.length), 0, merged);
    const notes = KIND_NOTES.get(wb);
    report.push({ sheet: merged, kinds: blocks.map(b => ({ kind: b.kind, rows: b.rows.length, head: b.head,
      ...(notes?.has(b.kind) ? { note: notes.get(b.kind)! } : {}) })), folded });
  }
  return report;
}

/**
 * An old sheet read back out of its merged sheet: the rows of that Kind, with only the
 * columns that carry data for them (plus adID). For tests and callers that still think in
 * old sheet names. Not merged ⇒ the sheet itself.
 */
export function readSheetPart(wb: XLSX.WorkBook, oldName: string): (string | number)[][] {
  const merged = mergedSheetOf(oldName);
  const ws = wb.Sheets[merged || oldName];
  if (!ws) return [];
  const aoa = XLSX.utils.sheet_to_json<(string | number)[]>(ws, { header: 1, defval: "" });
  if (!merged) return aoa;
  const [head, ...rows] = aoa;
  // Not a merged name ⇒ return the sheet as-is (header + rows).
  // A folded row (ONE_ROW_PER_MERCHANT) names every part it carries.
  const mine = rows.filter(r => String(r[0]).split(KIND_SEP).includes(oldName));
  // Back into the part's own row order — a folded row sits where its FIRST part had it. Only
  // for folding sheets: elsewhere a merchant may own several rows and the order is untouched.
  const order = ONE_ROW_PER_MERCHANT.has(merged) ? PART_ORDER.get(oldName) : undefined;
  const adAt = head.findIndex(h => String(h) === "adID");
  if (order && adAt >= 0) {
    const pos = (r: (string | number)[]) => order.get(String(r[adAt] ?? "")) ?? Number.MAX_SAFE_INTEGER;
    mine.sort((a, b) => pos(a) - pos(b));
  }
  // The part's own header, as it was built — recorded at merge time (in-process).
  const own = PART_HEADS.get(oldName);
  if (!own) return [head.slice(1), ...mine.map(r => r.slice(1))];
  // No recorded header (merge happened in another process) ⇒ drop the Kind column and return.
  const at = new Map(head.map((h, i) => [String(h), i]));
  return [own.original, ...mine.map(r => own.merged.map(h => (at.has(h) ? r[at.get(h)!] : "")))];
}

/** `readSheetPart` as a worksheet; the sheet itself when the name was not merged. */
export function partSheet(wb: XLSX.WorkBook, name: string): XLSX.WorkSheet {
  return mergedSheetOf(name) ? XLSX.utils.aoa_to_sheet(readSheetPart(wb, name)) : wb.Sheets[name];
}

/** Exported for the unit tests — the workbook is where a column misalignment shows up. */
// ── Step Matrix — ONE ROW PER MERCHANT, ONE COLUMN PER STEP ───────────────────
// (The "Exported for the unit tests" line above is a stray — it sits above this banner and
// documents nothing in particular; the Step Matrix builders below are module-private.)
// The list-building sheet. Every step is its own column carrying one short, uniform
// value, so a single AutoFilter dropdown ("Product Ingestion = Failed") gives the exact
// adID list to copy out. The row-per-gap "Step Gaps" sheet keeps the error text; this
// one deliberately carries none, because a wall of prose is what makes a sheet hard to
// filter and paste from. ONE builder, read by the full export and the retrigger-only
// export (2026-10-16), so the two grids cannot drift; the CALLER picks the population.
//
// Cell values are a CLOSED SET, so each is one dropdown entry:
//   Success · Success (N/A) · Failed · Skipped · MISSING · (no status) · n/a (Shopify only)
//   · n/a (content agent)
const MX_NA = "n/a (Shopify only)";
const MX_NA_CONTENT = "n/a (content agent)";
/** The closed-set value for one (merchant × expected step) cell of the Step Matrix. Same
 *  vocabulary as `smCell` on the Step Matrix tab (§5 — pinned together by a test). */
function matrixCell(r: PiRow, e: typeof EXPECTED_STEPS[number], isShopify: boolean, isContent = false): string {
  if (e.shopifyOnly && !isShopify) return MX_NA;      // absent by design, not a gap
  if (e.commerceOnly && isContent) return MX_NA_CONTENT;   // 2-step content pipeline
  // Step present on the payload? `stepMatches` handles the portal's alternate step names.
  const s = (r.allSteps ?? []).find(x => stepMatches(e, x.stepName, x.stepName));
  if (!s) return "MISSING";
  const st = (s.status || "").trim();
  if (/fail|error/i.test(st))  return "Failed";
  if (isSkippedStatus(st))     return "Skipped";
  if (!st)                     return "(no status)";
  // The user's "N/A" — the portal shows a blank Time Elapsed. Split from a plain
  // Success so it can be filtered on its own without dragging in healthy rows.
  return s.elapsedSec == null ? "Success (N/A)" : "Success";
}

/** The Step Matrix rows (header first, worst first), BEFORE `withPlatformCol`. */
// @param merchants     the PiRows to list (the caller picks the population — Eligible-only in
//                      the full export, §2d)
// @param gapByAd       adID → stepGaps(); undefined = step table unread (counts read 0, never "clean")
// @param fleetWideSet  steps MISSING for ≥98% of the run (§4b) — excluded from "Missing excl. Enrichment"
/** The Step Matrix sheet's merchants: indexed, in the main scope OR this pull's in-scope list (its extra scope), never Blocked
 *  on Merchant / Safety, never merchant-side blocked (2026-12-29, ops). */
export function stepMatrixSheetMerchants(pi: PiRow[], stateOf: (adID: string) => string, inScope: ReadonlySet<string>): PiRow[] {
  return pi.filter(r => {
    const st = stateOf(r.adID);
    if (/^blocked\s*on\s*(merchant|safety)$/i.test(st.trim())) return false;
    return (inMainScope(st) || inScope.has(r.adID)) && !isMerchantBlocked(r);
  }).sort((a, b) => a.adID.localeCompare(b.adID));
}
function stepMatrixAoa(
  merchants: PiRow[], stateOf: (adID: string) => string,
  gapByAd: Map<string, StepGap[] | undefined>, fleetWideSet: Set<string>,
): (string | number)[][] {
  const nOf = (g: StepGap[] | undefined, k: StepGap["kind"]) => (g ?? []).filter(x => x.kind === k).length;
  // `Portal Missing Steps` is a DIFFERENT source from the MISSING cells beside it: it is
  // the portal's own `onboardingOverallStatus.missingSteps` rollup, while a MISSING cell
  // means the step has no row in the step table vs EXPECTED_STEPS. They can disagree, and
  // that disagreement is worth seeing.
  const head: (string | number)[] = [
    "adID", "State", "Failed", "Missing", "Skipped", "N/A", "Total Gaps", "Portal Missing Steps",
    // The "anything missing EXCEPT enrichment?" answer for EVERY state (2026-09-22, ops). Same
    // two exclusions: enrichment (Missing before Live is by design) and a step MISSING for the
    // whole run (a stale expectation — see fleetWideMissingSteps).
    "Missing excl. Enrichment", "Missing excl. Enrichment (named)",
    ...EXPECTED_STEPS.map(e => e.label),
  ];
  const body = merchants.map(r => {
    const g = gapByAd.get(r.adID);
    const isShopify = /shopify/i.test(platformOf(r.adID));
    const isContent = /^\s*content\s*$/i.test(agentKindOf(r.adID)) || /wordpress/i.test(platformOf(r.adID));
    const real = missingStepsExcludingEnrichment(g, fleetWideSet) ?? [];
    return [
      r.adID, stateOf(r.adID),
      nOf(g, "failed"), nOf(g, "missing"), nOf(g, "skipped"),
      nOf(g, "na_timing") + nOf(g, "no_status"), (g ?? []).length,
      (r.missingRequired ?? []).join(", "),
      real.length, real.map(x => x.step).join(" · "),
      ...EXPECTED_STEPS.map(e => matrixCell(r, e, isShopify, isContent)),
    ] as (string | number)[];
  });
  // Worst first, so the merchants worth copying are already at the top before any filter.
  // A missing step that is NOT enrichment and NOT fleet-wide first — it is the only MISSING
  // on this grid that is neither by design nor a stale expectation. Then failed, missing,
  // total gaps, adID.
  // Column indexes below: 8 = "Missing excl. Enrichment", 2 = Failed, 3 = Missing, 6 = Total Gaps.
  body.sort((a, b) =>
    (Number(b[8]) > 0 ? 1 : 0) - (Number(a[8]) > 0 ? 1 : 0) ||
    Number(b[2]) - Number(a[2]) || Number(b[3]) - Number(a[3]) ||
    Number(b[6]) - Number(a[6]) || String(a[0]).localeCompare(String(b[0])));
  return [head, ...body];
}

/** Writes the Step Matrix sheet (Platform inserted after adID), freezing the identity/count columns. */
function appendStepMatrixSheet(wb: XLSX.WorkBook, aoa: (string | number)[][]): void {
  const ws = XLSX.utils.aoa_to_sheet(withPlatformCol(aoa));
  ws["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 18 }, { wch: 9 }, { wch: 9 }, { wch: 9 },
                 { wch: 9 }, { wch: 11 }, { wch: 40 }, { wch: 22 }, { wch: 46 },
                 ...EXPECTED_STEPS.map(() => ({ wch: 20 }))];
  // Freeze the adID + count block so the step columns stay identifiable while scrolling
  // right through 15 of them. 11 columns precede them after withPlatformCol inserts Platform.
  ws["!freeze"] = { xSplit: 11, ySplit: 1 };
  ws["!panes"]  = [{ state: "frozen", xSplit: 11, ySplit: 1, topLeftCell: "L2", activePane: "bottomRight" }];
  addAutoFilter(ws);
  XLSX.utils.book_append_sheet(wb, ws, "Step Matrix");
}

// ── Onboarding Partial / In Progress (2026-10-20, ops) ───────────────────────
// "easily check if onboarding message appeared as partial onboarding, so I can investigate
// how to unblock them — only Partial or In Progress". `onboardingProgress()` is the rule;
// Fully Onboarded and UNKNOWN (no rollup verdict) are not listed. A merchant with NO failed
// step is listed too — a partial onboarding with nothing failed is exactly the hard one.
// One row per merchant: the portal's message verbatim, then where to start, earliest failure
// first (later ones are cascades). ONE builder, read by the full export and the
// retrigger-only (Waitlisted) export. `stateOf` returns undefined for a merchant that is not
// in this population — it is not listed. The CALLER picks the population.
/**
 * Builds the "Onboarding Partial / In Progress" rows (see the banner above).
 * @returns the array-of-arrays (Platform already inserted) plus Partial / In Progress counts.
 */
function onboardingProgressAoa(pis: PiRow[], stateOf: (adID: string) => string | undefined):
    { aoa: (string | number)[][]; partial: number; inProgress: number } {
  const ppAoa: (string | number)[][] = [[
    "adID", "Onboarding Status (portal)", "Portal Message (verbatim)", "Merchant Status", "Pri",
    "Look At First", "Error (verbatim)", "Owner (hint — confirm before escalating)", "Next Action",
    "Failed Steps", "Missing Steps", "Skipped Steps", "Onboarding Start Time", "Onboarding Tab (all steps)",
  ]];
  // Keep only Partial / In Progress merchants that belong to this population; band first.
  const pp = pis
    .map(r => ({ r, kind: onboardingProgress(r) }))
    .filter((x): x is { r: PiRow; kind: "Partial" | "In Progress" } => !!x.kind && stateOf(x.r.adID) !== undefined)
    .sort((a, b) =>
      (statePriority(stateOf(a.r.adID) ?? "").pri ?? 99) - (statePriority(stateOf(b.r.adID) ?? "").pri ?? 99)
      || a.kind.localeCompare(b.kind) || a.r.adID.localeCompare(b.r.adID));
  // Per merchant: earliest failed step is "look at first"; else the first MISSING step.
  for (const { r, kind } of pp) {
    const first = primaryFailedStep(r);
    const miss  = r.missingRequired ?? [];
    const err   = (first?.errorMessage ?? "").replace(/\s+/g, " ").trim();
    const look  = first ? `FAILED: ${first.stepName}` : miss.length ? `MISSING: ${miss[0]}` : "No failed or missing step — read the message";
    const state = stateOf(r.adID) ?? "";
    // An enrichment step is decided by its exact word and the state (2026-12-15 later): not Live below Shipped /
    // Flighting is by design, never "failed — retrigger".
    const cls   = first ? (enrichSheetAction(first.stepName, err || first.status, state) ?? classifyBlocker(first.stepName, err)) : undefined;
    ppAoa.push([
      r.adID, kind, r.onboardingStatusDetail || "(no message text — portal flag only)", state, priorityTag(state),
      look, err || (first ? first.status : ""),
      cls?.owner ?? "", cls?.action ?? (miss.length ? "Step never ran — see Missing Steps (Action) for whether it may be retriggered" : ""),
      (r.failedSteps ?? []).map(stepTabLine).join("\n"),
      miss.join("\n"),
      (r.skippedSteps ?? []).map(stepTabLine).join("\n"),
      fmtPortalTs(r.onboardingStartAt) || "N/A",
      onboardingTabView(r),
    ]);
  }
  return { aoa: withPlatformCol(ppAoa),
           partial: pp.filter(x => x.kind === "Partial").length,
           inProgress: pp.filter(x => x.kind === "In Progress").length };
}
/** Column widths for the Onboarding Partial / In Progress sheet (after Platform is inserted). */
const ONB_PROGRESS_WIDTHS: XLSX.ColInfo[] = [{ wch: 42 }, { wch: 12 }, { wch: 14 }, { wch: 80 }, { wch: 16 }, { wch: 6 }, { wch: 36 }, { wch: 80 },
                       { wch: 30 }, { wch: 50 }, { wch: 60 }, { wch: 40 }, { wch: 40 }, { wch: 22 }, { wch: 90 }];

// ── Readiness + Safety Check for the retrigger-only export (2026-10-22, ops) ─────
// "track the readiness to see which steps failed … another sheet for safety check — I need
// to retrigger the Safety Check: Not Run specifically". One row per in-scope merchant on each.
//
// Safety reads `safetyRunState()` — THE rule the Merchant Fixer's write path reads. A live
// pull records whether readiness was READ (`ReadinessRead`); with no such column (an uploaded
// file) a non-blank cell counts as read and a literal "Not Run" is the portal's null.
// Blank + unread is UNKNOWN: never Not Run, never a retrigger (§0).

// NOTE: returns `undefined` (not "") when the column is absent and `undefined` for no row —
// callers use `?? ""` where they want text; `undefined` vs "" distinguishes absent vs blank.
/** A row's own column, matched case/space-insensitively — "" when absent. */
function rawCol(row: RawRow | undefined, name: string): string | undefined {
  if (!row) return undefined;
  const want = name.replace(/[\s_]/g, "").toLowerCase();
  const k = Object.keys(row).find(h => h.replace(/[\s_]/g, "").toLowerCase() === want);
  return k === undefined ? undefined : String(row[k] ?? "").trim();
}

/** Was readiness READ for this row? Explicit live flag wins; otherwise a non-blank safety cell proves it
 *  (an uploaded file / older pull has no flag). Shared by the Readiness sheet and ✅ Fix Queue ① readiness rows. */
export function readinessReadOf(result: ParsedResult, r: RawRow): boolean {
  const flag = rawCol(r, "ReadinessRead");
  if (flag === "Yes") return true;
  if (flag === "No")  return false;
  return !!(result.safetyKey && cellVal(r, result.safetyKey));
}
/** The safety cell, with the export's "Not Run" text normalised to the portal's null ("") for safetyRunState. */
export function safetyStatusOf(result: ParsedResult, r: RawRow): string {
  const v = result.safetyKey ? cellVal(r, result.safetyKey) : "";
  return /^not ?run$/i.test(v) ? "" : v;
}

/**
 * retriggerReadiness()'s answer: the Readiness sheet (with the Safety Check columns folded in,
 * 2026-12-02) plus the counts the retrigger-only Summary prints.
 */
export interface RetriggerReadiness {
  readinessAoa: (string | number)[][];
  total: number; notGreen: number; bySignal: string;
  safetyNotRun: number; safetyUnknown: number; safetyRan: number; safetyVerdicts: string;
}

/**
 * Builds the retrigger-only workbook's "Readiness" sheet: one row per in-scope merchant with
 * six readiness signals (Safety · Enrichment Stage 2 · Brand Voice · Client Config · Product
 * Index · Webhooks), each green / not green / UNKNOWN (`green: null`), plus the Safety
 * Retrigger column (`safetyRunState` — YES only for a real Not Run, §2d / §7e).
 * Sorted most-not-green first. `now` is injectable for tests (ledger ages).
 */
export function retriggerReadiness(result: ParsedResult, pi: PiRow[] | null, now = Date.now()): RetriggerReadiness {
  const { adIdKey, statusKey, expKey, e2Key, bvKey, ccKey, cosmosKey } = result;
  const piByAd = new Map((pi ?? []).map(r => [r.adID, r]));
  const hist   = retriggerHistory(now);
  // The portal's ATS override outranks the raw column — the chip reads "Cleared".
  const atsCleared = (r: RawRow) => !!cosmosKey && safetyOverrideOf(cellVal(r, cosmosKey)).state === "found";
  const rows   = dedupeByAdId(result.inScope, adIdKey);
  const expOf  = (r: RawRow) => expKey ? (cellVal(r, expKey) || "(blank)") : "UNKNOWN — no Experience column";

  const readOf = (r: RawRow): boolean => readinessReadOf(result, r);
  const safetyStatus = (r: RawRow) => safetyStatusOf(result, r);

  type Sig = { name: string; value: string; green: boolean | null };   // null = UNKNOWN
  const signals = (r: RawRow, pr: PiRow | undefined): Sig[] => {
    const read = readOf(r);
    const sr   = safetyRunState(safetyStatus(r), read);
    const st   = safetyStatus(r);
    const enr  = enrichmentVerdictFor(pr, e2Key ? cellVal(r, e2Key) : "");
    // BrandVoice / ClientConfig: no column → UNKNOWN; readiness unread → UNKNOWN; else Enabled / Missing.
    const flag = (key: string, label: string): Sig => !key
      ? { name: label, value: "UNKNOWN — no column", green: null }
      : !read
      ? { name: label, value: "UNKNOWN — readiness not read", green: null }
      : !isEmpty(cellVal(r, key)) ? { name: label, value: "Enabled", green: true } : { name: label, value: "Missing", green: false };
    return [
      // Safety: ATS override wins (green); else run-state decides — unknown → null, ran → Safe?, not run → red.
      atsCleared(r) ? { name: "Safety", green: true, value: safetyShown(st, cellVal(r, cosmosKey)) }
      : { name: "Safety", green: sr === "unknown" ? null : sr === "ran" ? /^safe$/i.test(st) : false,
        value: sr === "unknown" ? "UNKNOWN — readiness not read" : sr === "not_run" ? "Not Run" : st },
      { name: "Enrichment Stage 2", value: enr, green: enr === "Completed" },
      flag(bvKey, "Brand Voice"),
      flag(ccKey, "Client Config"),
      pr ? { name: "Product Index", value: pr.statusLabel || pr.verdict, green: pr.verdict === "pass" }
         : { name: "Product Index", value: "UNKNOWN — not indexed", green: null },
      !pr ? { name: "Webhooks", value: "UNKNOWN — not indexed", green: null }
        : pr.webhookVerdict === "na" ? { name: "Webhooks", value: "N/A (non-Shopify)", green: true }
        : { name: "Webhooks", value: pr.webhookVerdict === "registered" ? "Registered" : pr.webhookVerdict === "missing" ? "Missing" : pr.webhookSkipped ? "UNKNOWN — NOT CHECKED (skipped)" : "UNKNOWN",
            green: pr.webhookVerdict === "registered" ? true : pr.webhookVerdict === "missing" ? false : null },
    ];
  };

  const rHead = ["adID", "Platform", "Experience", "State", "Not Green", "Signals Not Green",
                 "Safety", "Enrichment Stage 2", "Brand Voice", "Client Config", "Product Index", "Webhooks",
                 "Onboarding Failed Steps (earliest first)", "Onboarding Missing Steps",
                 // Safety Check folded in (2026-12-02): YES only for a real Not Run (safetyRunState).
                 "Safety Retrigger?", "Safety — Why", "Safety Checked At", "Readiness Read", "Last Safety Retrigger (hub ledger)", "Times"];
  const rBody: { bad: number; unk: number; line: (string | number)[] }[] = [];
  const sigCount = new Map<string, number>();
  let notRun = 0, unknown = 0, ran = 0;
  const verdicts = new Map<string, number>();

  // One row per merchant; tally which signals are red and the safety run-state counts.
  for (const r of rows) {
    const adID = cellVal(r, adIdKey);
    const pr   = piByAd.get(adID);
    const sg   = signals(r, pr);
    const bad  = sg.filter(s => s.green === false);
    const unk  = sg.filter(s => s.green === null);
    for (const s of bad) sigCount.set(s.name, (sigCount.get(s.name) ?? 0) + 1);
    const failed = [...(pr?.failedSteps ?? [])];
    const first  = primaryFailedStep(pr);
    // Earliest failed step first (later ones are cascades — §8).
    if (first) failed.sort((a, b) => (a === first ? -1 : b === first ? 1 : 0));
    const v = (n: string) => sg.find(s => s.name === n)!.value;
    const read = readOf(r);
    const st   = safetyStatus(r);
    const sr   = safetyRunState(st, read);
    const h    = hist.forAction(adID, "safety");
    if (sr === "not_run") notRun++; else if (sr === "unknown") unknown++; else { ran++; verdicts.set(st, (verdicts.get(st) ?? 0) + 1); }
    rBody.push({ bad: bad.length, unk: unk.length, line: [
      adID, platformOf(adID), expOf(r), cellVal(r, statusKey),
      bad.length + (unk.length ? ` (+${unk.length} UNKNOWN)` : ""),
      [...bad.map(s => `${s.name}: ${s.value}`), ...unk.map(s => `${s.name}: UNKNOWN`)].join(" · ") || "all green",
      v("Safety"), v("Enrichment Stage 2"), v("Brand Voice"), v("Client Config"), v("Product Index"), v("Webhooks"),
      pr ? failed.map(s => `${s.stepName}${s.errorMessage ? ` — ${s.errorMessage.replace(/\s+/g, " ").slice(0, 160)}` : ""}`).join("\n") : "UNKNOWN — not indexed",
      pr ? (pr.missingRequired ?? []).join(", ") : "UNKNOWN — not indexed",
      sr === "not_run" ? "YES — Not Run" : sr === "unknown" ? "NO — UNKNOWN" : "NO — check ran",
      sr === "not_run"
        ? (h.last ? `Not Run, though the hub retriggered it ${h.hoursAgo}h ago — the fixer's cooldown decides if it fires again` : "Safety Check: Not Run — the check has never been evaluated")
        : sr === "unknown" ? "Readiness was not read on this pull — Not Run cannot be told from a failed read, so it is never retriggered"
        : `Already evaluated (${st}) — re-running it is not the gap`,
      fmtPortalTs(rawCol(r, "SafetyCheckAt") ?? "") || rawCol(r, "SafetyCheckAt") || "",
      rawCol(r, "ReadinessRead") || (read ? "Yes (value present)" : "UNKNOWN"),
      h.last ? fmtPortalTs(h.last) || h.last : "(no record)", h.count,
    ]});
  }
  rBody.sort((a, b) => b.bad - a.bad || b.unk - a.unk || String(a.line[0]).localeCompare(String(b.line[0])));
  return {
    readinessAoa: [rHead, ...rBody.map(x => x.line)],
    total: rows.length, notGreen: rBody.filter(x => x.bad > 0).length,
    bySignal: [...sigCount].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(" · ") || "—",
    safetyNotRun: notRun, safetyUnknown: unknown, safetyRan: ran,
    safetyVerdicts: [...verdicts].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(" · ") || "—",
  };
}

// ── Real Unsafe (2026-10-23, ops) ───────────────────────────────────────────────
//
// The MerchantPortal brands export prints `SafetyCheckStatus = Unsafe` for merchants the portal
// shows as "Safety Check: Cleared (ATS override)" — the override lives in
// `CosmosMetadata.safetyOverride` and the export never applies it. The REAL unsafe list is
// the merchants still Unsafe with NO override, OUTSIDE Blocked on Safety (the ones that
// escaped the state they belong in). `realUnsafeKind()` (product-index.ts) is THE rule;
// this function is its one caller over a dataset, read by the sheet, the MCP tab tile,
// `GET /mcp/real-unsafe` and the day-over-day snapshot.
//
// It scans `allRows` — EVERY state of the pull, in scope or not: an Unsafe merchant sitting
// in Waitlisted or Processing is exactly what the list is for, and the safety gate is what
// would otherwise have hidden it.

/** One row of the "Real Unsafe" sheet — built by `realUnsafeRows`. */
export interface RealUnsafeRow {
  adID: string; platform: string; experience: string; state: string; band: string;
  kind: RealUnsafeKind; safetyStatus: string; safetyCheckAt: string; portalShows: string;
  eligibility: string; override: SafetyOverride;
  /** Discussion check for a status repair: "Read — no repair" · "UNREAD — …" · "not checked". */
  discussion: string;
  /** The repair comment (user · at · text) when found, else "". */
  repair: string;
}
/** realUnsafeRows()'s answer: every listed row, split by kind, plus counts and per-state tallies. */
export interface RealUnsafeReport {
  rows: RealUnsafeRow[];
  real: RealUnsafeRow[]; cleared: RealUnsafeRow[]; unknown: RealUnsafeRow[];
  /** Cleared by a Discussion status repair out of Blocked on Safety (`safetyRepairOf`). */
  repaired: RealUnsafeRow[];
  /** Readiness Unsafe but CosmosMetadata status = Onboarded — SAFE; any state, Blocked on Safety included. */
  cosmosOnboarded: RealUnsafeRow[];
  /** Unsafe merchants already IN Blocked on Safety — counted, not listed. */
  inBlockedOnSafety: number;
  /** No SafetyCheckStatus column at all ⇒ the whole answer is UNKNOWN. */
  noSafetyColumn: boolean;
  noCosmosColumn: boolean;
  byState: { state: string; real: number; cleared: number; unknown: number; repaired: number }[];
}

// Sheet order: real first, then override-UNKNOWN, then the cleared kinds (evidence only).
const RU_RANK: Record<RealUnsafeKind, number> = { real_unsafe: 0, override_unknown: 1, cosmos_onboarded: 2, ats_cleared: 3, repair_cleared: 4 };
/** Printed label for each Real Unsafe kind (the sheet's "Kind" column and the tab tile). */
export const RU_KIND_LABEL: Record<RealUnsafeKind, string> = {
  real_unsafe:      "REAL UNSAFE — no ATS override",
  override_unknown: "UNKNOWN — override unreadable (CosmosMetadata)",
  ats_cleared:      "Cleared (ATS override) — export says Unsafe",
  repair_cleared:   "Cleared by status repair (Discussion) — export says Unsafe",
  cosmos_onboarded: "SAFE — Cosmos status Onboarded, readiness says Unsafe",
};

/**
 * THE Real Unsafe scan over a dataset (§7e): every state of the pull, one row per adID, kind
 * from `realUnsafeKind()` (product-index.ts). `SafetyRepair` / `SafetyRepairRead` are columns
 * the live pull adds after reading the Discussion of real-unsafe candidates; absent ⇒
 * "not checked". No SafetyCheckStatus column ⇒ empty report with `noSafetyColumn: true` (UNKNOWN).
 */
/**
 * The EFFECTIVE Safety Check verdict the send guardrail reads (2026-12-16, ops): "Unsafe" when the merchant is Real
 * Unsafe (no ATS override) or its override could not be read; "Cleared" when an ATS override, a status repair or a
 * Cosmos Onboarded record clears it — except in Pending, where Cosmos Onboarded is the record from before the
 * reinstall and clears nothing (the merchant needs a full re-onboarding). Otherwise the raw value.
 */
export function effectiveSafetyOf(result: ParsedResult, r: RawRow): string {
  const { statusKey, safetyKey, cosmosKey } = result;
  if (!safetyKey) return "";
  const st = cellVal(r, statusKey), raw = cellVal(r, safetyKey);
  const kind = realUnsafeKind(st, raw, cosmosKey ? cellVal(r, cosmosKey) : undefined, !!rawCol(r, "SafetyRepair"));
  if (!kind) return raw;
  if (kind === "real_unsafe" || kind === "override_unknown" || (kind === "cosmos_onboarded" && isPendingState(st))) return "Unsafe";
  return "Cleared";
}

export function realUnsafeRows(result: ParsedResult): RealUnsafeReport {
  const { adIdKey, statusKey, expKey, safetyKey, cosmosKey } = result;
  const rows: RealUnsafeRow[] = [];
  let inBlockedOnSafety = 0;
  const empty = { real: [], cleared: [], unknown: [], repaired: [], cosmosOnboarded: [], inBlockedOnSafety: 0, byState: [] };
  if (!safetyKey) return { rows, ...empty, noSafetyColumn: true, noCosmosColumn: !cosmosKey };
  for (const r of dedupeByAdId(result.allRows, adIdKey)) {
    const st = cellVal(r, statusKey), sf = cellVal(r, safetyKey);
    const cosmos = cosmosKey ? cellVal(r, cosmosKey) : undefined;
    const repRead = rawCol(r, "SafetyRepairRead");
    const repair  = rawCol(r, "SafetyRepair") ?? "";
    const kind = realUnsafeKind(st, sf, cosmos, !!repair);
    // Unsafe in Blocked on Safety: where they belong — counted, not listed. Unless Cosmos says
    // Onboarded (`cosmos_onboarded`): then the MerchantPortal state is stale and the row is listed.
    if (!kind) { if (/^unsafe$/i.test(sf.trim()) && /^blocked\s*on\s*safety$/i.test(st.trim())) inBlockedOnSafety++; continue; }
    const discussion = repair ? "Read — status repair found"
      : repRead === "Yes" ? "Read — no status repair"
      : repRead === "No"  ? "UNREAD — status repair NOT checked"
      : "not checked (no Discussion read for this dataset)";
    const ov = safetyOverrideOf(cosmos);
    const adID = cellVal(r, adIdKey);
    rows.push({
      adID, platform: platformOf(adID),
      experience: expKey ? (cellVal(r, expKey) || "(blank)") : "UNKNOWN — no Experience column",
      state: st, band: priorityTag(st), kind, safetyStatus: sf,
      safetyCheckAt: rawCol(r, "SafetyCheckAt") ?? "",
      portalShows: portalSafetyLabel(sf, ov),
      eligibility: cosmosKey ? eligibilityBucket(extractCosmosEligibility(cellVal(r, cosmosKey))) : "Unknown",
      override: ov, discussion, repair,
    });
  }
  // Sort: kind rank → band (unknown last) → adID.
  rows.sort((a, b) => RU_RANK[a.kind] - RU_RANK[b.kind]
    || (statePriority(a.state).pri ?? 99) - (statePriority(b.state).pri ?? 99) || a.adID.localeCompare(b.adID));
  // Per-state tally (both cleared-by-repair and Cosmos-Onboarded count as "repaired").
  const by = new Map<string, { state: string; real: number; cleared: number; unknown: number; repaired: number }>();
  for (const x of rows) {
    const e = by.get(x.state) ?? { state: x.state || "(blank)", real: 0, cleared: 0, unknown: 0, repaired: 0 };
    if (x.kind === "real_unsafe") e.real++; else if (x.kind === "ats_cleared") e.cleared++;
    else if (x.kind === "repair_cleared" || x.kind === "cosmos_onboarded") e.repaired++; else e.unknown++;
    by.set(x.state, e);
  }
  return {
    rows,
    real:    rows.filter(x => x.kind === "real_unsafe"),
    cleared: rows.filter(x => x.kind === "ats_cleared"),
    unknown: rows.filter(x => x.kind === "override_unknown"),
    repaired: rows.filter(x => x.kind === "repair_cleared"),
    cosmosOnboarded: rows.filter(x => x.kind === "cosmos_onboarded"),
    inBlockedOnSafety, noSafetyColumn: false, noCosmosColumn: !cosmosKey,
    byState: [...by.values()].sort((a, b) => (statePriority(a.state).pri ?? 99) - (statePriority(b.state).pri ?? 99)),
  };
}

/** The `Real Unsafe` sheet — written even when EMPTY, its header says which empty it is. */
// @param delta  NEW-vs-carried against the last snapshot of THIS population (`unsafeDelta`);
//               undefined ⇒ the column stays blank; baselineDay null ⇒ "UNKNOWN", never NEW.
function appendRealUnsafeSheet(wb: XLSX.WorkBook, rep: RealUnsafeReport, delta?: { baselineDay: string | null; newIds: string[] | null }): void {
  const isNew = new Set(delta?.newIds ?? []);
  const note = rep.noSafetyColumn
    ? "UNKNOWN — this dataset has no SafetyCheckStatus column; nobody can be called unsafe or safe from it."
    : `${rep.real.length} REAL unsafe (Unsafe, no ATS override, NOT in Blocked on Safety) — the only rows listed. Counted, not listed: `
      + `${rep.unknown.length} override UNKNOWN · `
      + `${rep.cleared.length} export-Unsafe but portal-Cleared (ATS override) · ${rep.repaired.length} cleared by status repair (Discussion) · ${rep.cosmosOnboarded.length} SAFE by Cosmos status Onboarded · `
      + `${rep.inBlockedOnSafety} Unsafe already in Blocked on Safety`
      + (rep.real.some(x => x.discussion.startsWith("UNREAD")) ? ` · ⚠ ${rep.real.filter(x => x.discussion.startsWith("UNREAD")).length} real with Discussion UNREAD` : "")
      + (rep.noCosmosColumn ? " · ⚠ no CosmosMetadata column — every override is UNKNOWN" : "");
  const since = !delta ? "" : delta.baselineDay ? `vs ${delta.baselineDay}` : "no baseline — UNKNOWN";
  const head = ["adID", "Platform", "Experience", "State", "Pri", "Kind", "New since last day?",
                "SafetyCheckStatus (export)", "Portal shows", "Safety Checked At", "Eligibility",
                "Override by", "Override at", "Override reasonCode", "Override reason", "Override ID",
                "Discussion (status repair)", "Status repair comment"];
  // Layout: row 1 = the count sentence, row 2 = the rule, row 3 = header, then data.
  const ws = XLSX.utils.aoa_to_sheet([
    [`REAL UNSAFE — ${note}`],
    ["Rule: CosmosMetadata.safetyOverride (an object) = the portal's 'Cleared (ATS override)', and it outranks SafetyCheckStatus. CosmosMetadata status = Onboarded ⇒ SAFE (counted in row 1, even in Blocked on Safety — the state is stale). A Discussion status repair out of Blocked on Safety ⇒ cleared. Only REAL unsafe rows are listed. Scanned: EVERY state of this pull."],
    head,
    // Only REAL unsafe is listed (2026-12-11, ops: "listed only real unsafe, other merchants not needed");
    // every other kind is counted in row 1 — never dropped silently.
    ...rep.real.map(x => [
      x.adID, x.platform, x.experience, x.state, x.band, RU_KIND_LABEL[x.kind],
      !delta ? "" : delta.baselineDay ? (isNew.has(x.adID) ? "NEW" : "carried") : "UNKNOWN",
      x.safetyStatus, x.portalShows, fmtPortalTs(x.safetyCheckAt) || x.safetyCheckAt, x.eligibility,
      x.override.by, fmtPortalTs(x.override.at) || x.override.at, x.override.reasonCode, x.override.reason, x.override.overrideId,
      x.discussion, x.repair,
    ]),
  ]);
  // The day-over-day note goes into row 2, column G (r:1, c:6), beside the rule text.
  if (since) XLSX.utils.sheet_add_aoa(ws, [[`Day-over-day: ${since}`]], { origin: { r: 1, c: 6 } });
  ws["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 12 }, { wch: 16 }, { wch: 8 }, { wch: 44 }, { wch: 16 },
                 { wch: 18 }, { wch: 28 }, { wch: 22 }, { wch: 14 }, { wch: 30 }, { wch: 22 }, { wch: 26 }, { wch: 70 }, { wch: 40 },
                 { wch: 30 }, { wch: 90 }];
  // AutoFilter starts at row 3 (r:2) — the header — so the two note rows never sort with the data.
  if (ws["!ref"]) {
    const rg = XLSX.utils.decode_range(ws["!ref"]);
    ws["!autofilter"] = { ref: XLSX.utils.encode_range({ s: { r: 2, c: 0 }, e: rg.e }) };
  }
  XLSX.utils.book_append_sheet(wb, ws, "Real Unsafe");
}

/**
 * Not Eligible · Safe · Cosmos Onboarded (2026-11-04, ops) — merchants whose CosmosMetadata
 * `isEligible` is NOT Eligible although they are Safe and Cosmos `status` already reads
 * Onboarded / Onboarding: the eligibility flag looks stale. Scans EVERY state of the pull
 * (Waitlisted has no eligibility gate, so `notEligible` alone would miss it) — a deliberate
 * carve-out lister like `Not Eligible (Out of Scope)`. Safe = SafetyCheckStatus Safe, or
 * Unsafe with an ATS override found (the portal's own verdict, §7e); an unreadable override
 * is never Safe. Listed: Not Eligible, then In Progress. Eligibility Unknown is COUNTED,
 * never listed — UNKNOWN is not "not eligible".
 */
// (The block above documents notEligibleSafeOnboardedRows and its two types together.)
export interface NotEligibleSafeRow {
  adID: string; platform: string; experience: string; state: string; band: string;
  eligibility: EligibilityBucket; isEligibleRaw: string; cosmosStatus: string; safety: string; portalShows: string;
}
/** notEligibleSafeOnboardedRows()'s answer; the two `no*Column` flags make the whole answer UNKNOWN. */
export interface NotEligibleSafeReport {
  rows: NotEligibleSafeRow[];
  /** Safe + Cosmos Onboarded/Onboarding, but isEligible could not be read — counted, not listed. */
  eligibilityUnknown: number;
  /** Would be listed, but in Blocked on Merchant / Blocked on Safety — counted, not listed (2026-12-11, ops). */
  blocked: number;
  noCosmosColumn: boolean;
  noSafetyColumn: boolean;
}
// Cosmos `status` "Onboarded" or "Onboarding" (case-insensitive, whole value).
const NES_COSMOS_RE = /^onboard(ed|ing)$/i;
export function notEligibleSafeOnboardedRows(result: ParsedResult): NotEligibleSafeReport {
  const { adIdKey, statusKey, expKey, safetyKey, cosmosKey } = result;
  const rows: NotEligibleSafeRow[] = [];
  let eligibilityUnknown = 0, blocked = 0;
  // Either column missing ⇒ nothing can be judged: empty rows + the flag, never "nobody stale".
  if (!cosmosKey || !safetyKey) return { rows, eligibilityUnknown, blocked, noCosmosColumn: !cosmosKey, noSafetyColumn: !safetyKey };
  for (const r of dedupeByAdId(result.allRows, adIdKey)) {
    const cosmos = cellVal(r, cosmosKey);
    const cosmosStatus = extractCosmosStatus(cosmos).trim();
    // Filter cascade: Cosmos Onboarded/Onboarding → Safe (or ATS-cleared) → not Eligible → listed.
    if (!NES_COSMOS_RE.test(cosmosStatus)) continue;
    const sf = cellVal(r, safetyKey).trim();
    const ov = safetyOverrideOf(cosmos);
    const safe = /^safe$/i.test(sf) || (/^unsafe$/i.test(sf) && ov.state === "found");
    if (!safe) continue;
    const raw = extractCosmosEligibility(cosmos);
    const bucket = eligibilityBucket(raw);
    if (bucket === "Eligible") continue;
    if (bucket === "Unknown") { eligibilityUnknown++; continue; }
    const adID = cellVal(r, adIdKey), st = cellVal(r, statusKey);
    // Live merchants only (2026-12-11, ops): a Blocked merchant's answer is its '… - Action' sheet.
    if (isBlockedState(st)) { blocked++; continue; }
    rows.push({
      adID, platform: platformOf(adID),
      experience: expKey ? (cellVal(r, expKey) || "(blank)") : "UNKNOWN — no Experience column",
      state: st, band: priorityTag(st), eligibility: bucket, isEligibleRaw: raw,
      cosmosStatus, safety: sf, portalShows: portalSafetyLabel(sf, ov),
    });
  }
  // "Other" (an unnamed isEligible value) is listed after In Progress; unknown sort keys → 9.
  const ORDER: Partial<Record<EligibilityBucket, number>> = { "Not Eligible": 0, "In Progress": 1, "Other": 2 };
  rows.sort((a, b) => (ORDER[a.eligibility] ?? 9) - (ORDER[b.eligibility] ?? 9)
    || (statePriority(a.state).pri ?? 99) - (statePriority(b.state).pri ?? 99) || a.adID.localeCompare(b.adID));
  return { rows, eligibilityUnknown, blocked, noCosmosColumn: false, noSafetyColumn: false };
}

/** The `Not Eligible - Safe Onboarded` sheet — written even when EMPTY; its header says which empty. */
function appendNotEligibleSafeSheet(wb: XLSX.WorkBook, rep: NotEligibleSafeReport): void {
  const n = (b: EligibilityBucket) => rep.rows.filter(x => x.eligibility === b).length;
  const note = rep.noCosmosColumn ? "UNKNOWN — this dataset has no CosmosMetadata column; neither eligibility nor Cosmos status can be read."
    : rep.noSafetyColumn ? "UNKNOWN — this dataset has no SafetyCheckStatus column; nobody can be called Safe from it."
    : `${n("Not Eligible")} Not Eligible · ${n("In Progress")} In Progress · ${n("Other")} Other — all Safe with Cosmos status Onboarded/Onboarding`
      + ` · ${rep.eligibilityUnknown} with isEligible UNREADABLE (counted, not listed)`
      + ` · ${rep.blocked} in Blocked on Merchant / Safety (counted, not listed — see their '… - Action' sheets)`;
  const ws = XLSX.utils.aoa_to_sheet([
    [`NOT ELIGIBLE · SAFE · COSMOS ONBOARDED — ${note}`],
    ["Rule: isEligible ≠ Eligible AND Safe (SafetyCheckStatus Safe, or Unsafe cleared by ATS override) AND CosmosMetadata status Onboarded/Onboarding — the eligibility flag looks stale. Scanned: EVERY state of this pull; Blocked on Merchant / Safety counted, not listed."],
    ["adID", "Platform", "Experience", "State", "Pri", "Eligibility", "isEligible (CosmosMetadata, verbatim)",
     "Cosmos Status", "SafetyCheckStatus (export)", "Portal shows"],
    ...rep.rows.map(x => [x.adID, x.platform, x.experience, x.state, x.band, x.eligibility, x.isEligibleRaw,
                          x.cosmosStatus, x.safety, x.portalShows]),
  ]);
  ws["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 12 }, { wch: 16 }, { wch: 8 }, { wch: 13 }, { wch: 16 },
                 { wch: 14 }, { wch: 18 }, { wch: 28 }];
  if (ws["!ref"]) {
    const rg = XLSX.utils.decode_range(ws["!ref"]);
    ws["!autofilter"] = { ref: XLSX.utils.encode_range({ s: { r: 2, c: 0 }, e: rg.e }) };
  }
  XLSX.utils.book_append_sheet(wb, ws, "Not Eligible - Safe Onboarded");
}

// ── Blocked on Safety - Action (2026-12-09, ops) ─────────────────────────────────
// One row per Blocked on Safety merchant of the pull, one action each — `safetyBlockAction()`
// (safety-block.ts) is THE rule. A deliberate carve-out lister like `Real Unsafe`: Blocked on
// Safety is P4, off every work sheet, and this is where it is worked. The MCP pull holds every
// state; the Processing/MT and Waitlisted daily runs add the state as a sheet-only slice
// (`LiveDataset.sideStatuses`). Nothing is written to the portal.

/** One row of the `Blocked on Safety - Action` sheet. */
export interface SafetyBlockRow {
  adID: string; platform: string; experience: string;
  action: SbAction; why: string; safeBy: string;
  safety: string; portalShows: string; safetyCheckAt: string;
  cosmosStatus: string; eligibility: EligibilityBucket; isEligibleRaw: string;
  override: SafetyOverride;
  probe?: StorefrontProbe;
  /** SkipNoProducts only: what product ingestion says ("" for any other verdict). */
  ingestionCell: string;
}
/** safetyBlockRows()'s answer. `probed` = the Closed* probe RAN for this dataset. */
export interface SafetyBlockReport {
  rows: SafetyBlockRow[];
  byAction: Map<SbAction, number>;
  /** Closed* rows — what `POST /mcp/safety-probe` would visit. */
  closedTargets: { adID: string; url: string }[];
  probed: boolean;
  noSafetyColumn: boolean;
  noCosmosColumn: boolean;
}

/** Is this row Blocked on Safety? (whole value, case / spacing tolerant — realUnsafeKind's test) */
const isBlockedOnSafety = (st: string) => /^blocked\s*on\s*safety$/i.test(String(st ?? "").trim());
/**
 * The two Blocked states are never WALKED (2026-12-11, ops: "fix the merchant who is live — not
 * Blocked on Merchant / Blocked on Safety; Bug Fixing we can do"). Their Fix Queue answer is the
 * '… - Action' sheet's: move to Processing (②), pre-onboarding (③), or stay — never a retrigger.
 */
export const isBlockedState = (st: string) => /^blocked\s*on\s*(safety|merchant)$/i.test(String(st ?? "").trim());
/** Already in Store Unavailable — nothing to check or move (2026-12-16). */
export const isStoreUnavailableState = (st: string) => /^store\s*unavailable$/i.test(String(st ?? "").trim());
/** Bug Fixing is walkable without ticking P5 — ops' call, the guardrail still decides each step. */
export const isBugFixingState = (st: string) => /^bug\s*fixing$/i.test(String(st ?? "").trim());

/**
 * THE scan over a dataset: every Blocked on Safety row of `allRows` (deduped), decided by
 * `safetyBlockAction`. `probes` defaults to the module's Closed* probe when it was run against
 * THIS dataset; anything else ⇒ not probed (UNKNOWN), never "the storefront is fine".
 */
export function safetyBlockRows(result: ParsedResult, probes: Map<string, StorefrontProbe> | null =
  safetyProbesFor === result ? safetyProbes : null,
  /** The side-read PiRows (SkipNoProducts ingestion check); null = no index run. */
  pi: PiRow[] | null = piBomFor === result ? piBomResults : null): SafetyBlockReport {
  const { adIdKey, statusKey, expKey, safetyKey, cosmosKey } = result;
  const piByAd = new Map((pi ?? []).map(r => [r.adID, r]));
  const rows: SafetyBlockRow[] = [];
  const closedTargets: { adID: string; url: string }[] = [];
  for (const r of dedupeByAdId(result.allRows, adIdKey)) {
    if (!isBlockedOnSafety(cellVal(r, statusKey))) continue;
    const adID = cellVal(r, adIdKey);
    const cosmos = cosmosKey ? cellVal(r, cosmosKey) : "";
    const ov = safetyOverrideOf(cosmosKey ? cosmos : undefined);
    const raw = cosmosKey ? extractCosmosEligibility(cosmos) : "";
    const eligibility = cosmosKey ? eligibilityBucket(raw) : "Unknown";
    // No SafetyCheckStatus column ⇒ readiness is as good as unread for every row.
    const safety = safetyKey ? cellVal(r, safetyKey).trim() : "";
    const readinessRead = safetyKey ? (rawCol(r, "ReadinessRead") ?? "") : "No";
    const cosmosStatus = cosmosKey ? extractCosmosStatus(cosmos).trim() : "";
    const probe = probes?.get(adID);
    const pr = piByAd.get(adID);
    const mbI = pr ? merchantIngestBlocker(pr) : undefined;
    // A Product Ingestion step that reads Success = the catalogue was there (stale SkipNoProducts).
    const ingested = !!pr?.allSteps?.some(st => /^productingestion$/i.test(String(st.stepName).replace(/[\s_]/g, "")) && /^succe/i.test(String(st.status)));
    const ingestion = pr ? { blockerKind: String(mbI?.kind ?? ""), blockerLabel: mbI?.label ?? "", ingested } : undefined;
    const input = { safety, readinessRead, override: ov.state, cosmosStatus, eligibility, ingestion };
    // Probe only whom the DECISION is waiting on — an ATS-cleared or unread Closed* row is not.
    if (safetyBlockAction(input).action === "storefront_check")
      closedTargets.push({ adID, url: /^https?:\/\//i.test(adID) ? adID : `https://example.invalid` });
    const dec = safetyBlockAction({ ...input, probe: probe ? { verdict: probe.verdict, reason: probe.reason } : undefined });
    rows.push({
      adID, platform: platformOf(adID),
      experience: expKey ? (cellVal(r, expKey) || "(blank)") : "UNKNOWN — no Experience column",
      action: dec.action, why: dec.why, safeBy: dec.safeBy,
      safety, portalShows: readinessRead === "No" ? "UNKNOWN — readiness unread" : portalSafetyLabel(safety, ov),
      safetyCheckAt: rawCol(r, "SafetyCheckAt") ?? "",
      cosmosStatus, eligibility, isEligibleRaw: raw, override: ov, probe,
      ingestionCell: !/^skipnoproducts$/i.test(safety) ? "" : !ingestion ? "NOT READ (UNKNOWN)"
        : mbI ? `${mbI.label}${mbI.kind === "no_products" ? " — confirms SkipNoProducts" : ""}`
        : ingested ? "Product Ingestion Success — products exist" : "no merchant-side blocker, no ingestion success",
    });
  }
  const rank = (a: SbAction) => SB_ACTIONS.indexOf(a);
  rows.sort((a, b) => rank(a.action) - rank(b.action) || a.adID.localeCompare(b.adID));
  const byAction = new Map<SbAction, number>(SB_ACTIONS.map(a => [a, 0]));
  for (const x of rows) byAction.set(x.action, (byAction.get(x.action) ?? 0) + 1);
  return { rows, byAction, closedTargets, probed: probes !== null, noSafetyColumn: !safetyKey, noCosmosColumn: !cosmosKey };
}

/** adID (lower case) → the verdict its Blocked on Safety safety re-run card re-runs (`bosRerunReason` over the sheet).
 *  The card builder and the send read the same rule; the send only re-checks that the portal still says it. */
export function bosRerunVerdictMap(result: ParsedResult): Map<string, string> {
  const out = new Map<string, string>();
  for (const x of safetyBlockRows(result).rows) { const v = bosRerunReason(x.safety, x.action); if (v) out.set(x.adID.toLowerCase(), v); }
  return out;
}

/** The probe sentence — said the same way on the sheet and in the Summary. */
function safetyProbeNote(rep: SafetyBlockReport): string {
  if (rep.closedTargets.length === 0) return "no Closed* merchant — nothing to probe";
  if (!rep.probed) return `NOT PROBED (UNKNOWN) — ${rep.closedTargets.length} Closed* storefront(s) need the browser check (MCP tab → 'Probe Closed* storefronts')`;
  const got = rep.rows.filter(x => x.probe);
  const n = (v: string) => got.filter(x => x.probe!.verdict === v).length;
  return `probed ${got.length} of ${rep.closedTargets.length} Closed* — ${n("INACCESSIBLE")} down/walled · ${n("ACCESSIBLE")} UP · ${n("REVIEW")} review`
    + (got.length < rep.closedTargets.length ? ` · ${rep.closedTargets.length - got.length} with no result (UNKNOWN)` : "");
}

/** The `Blocked on Safety - Action` sheet — written even when EMPTY; its header says which empty. */
function appendSafetyBlockSheet(wb: XLSX.WorkBook, rep: SafetyBlockReport, population: string): void {
  const n = (a: SbAction) => rep.byAction.get(a) ?? 0;
  const note = rep.rows.length === 0
    ? `0 Blocked on Safety merchants in this pull (${population || "population unstated"}) — nothing matched, not "not checked".`
    : `${rep.rows.length} merchant(s) · ${n("move_processing")} MOVE to Processing · ${n("move_processing_confirm")} move after confirming · `
      + `${n("pre_onboarding")} PRE-ONBOARDING CHECK · ${n("storefront_check") + n("confirm_storefront")} storefront unresolved · `
      + `${n("safety_rerun") + n("safety_not_run")} safety re-run · ${n("stays_blocked")} stay (real Unsafe) · ${n("unknown")} UNKNOWN`
      + (rep.noSafetyColumn ? " · ⚠ no SafetyCheckStatus column — every verdict UNKNOWN" : "")
      + (rep.noCosmosColumn ? " · ⚠ no CosmosMetadata column — onboarded / eligible / override UNKNOWN" : "");
  const ws = XLSX.utils.aoa_to_sheet([
    [`BLOCKED ON SAFETY — ${note}`],
    [`Rule (safety-block.ts): Safe (verdict Safe, or ATS override) + Cosmos Onboarded + Eligible ⇒ MOVE to Processing. `
      + `ClosedUnavailable / ClosedPassword / ClosedOther ⇒ the browser decides (down or password wall ⇒ PRE-ONBOARDING CHECK; up ⇒ re-run the safety check). `
      + `SitescrapeFailed / SkipNoProducts ⇒ PRE-ONBOARDING CHECK. Recommendations only — nothing is written. Probe: ${safetyProbeNote(rep)}.`],
    ["adID", "Platform", "Experience", "Action", "Why", "Safe by",
     "SafetyCheckStatus (automated)", "Portal shows", "Safety Checked At", "Cosmos Status", "Eligibility", "isEligible (verbatim)",
     "Storefront (browser)", "Storefront reason", "Storefront evidence", "Final URL", "Probed At", "Screenshot",
     "Override by", "Override reason", "Product Ingestion (SkipNoProducts check)"],
    ...rep.rows.map(x => [
      x.adID, x.platform, x.experience, SB_ACTION_LABEL[x.action], x.why, x.safeBy,
      x.safety || "(blank)", x.portalShows, fmtPortalTs(x.safetyCheckAt) || x.safetyCheckAt, x.cosmosStatus || "(blank)", x.eligibility, x.isEligibleRaw,
      x.probe ? x.probe.verdict : x.action === "storefront_check" ? (rep.probed ? "UNKNOWN — no result" : "NOT PROBED") : "",
      x.probe?.reason ?? "", x.probe?.evidence ?? "", x.probe?.finalUrl ?? "", x.probe?.probedAt ?? "", x.probe?.screenshot ?? "",
      x.override.by, x.override.reason, x.ingestionCell,
    ]),
  ]);
  ws["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 12 }, { wch: 44 }, { wch: 80 }, { wch: 28 },
                 { wch: 20 }, { wch: 30 }, { wch: 20 }, { wch: 14 }, { wch: 13 }, { wch: 14 },
                 { wch: 16 }, { wch: 40 }, { wch: 50 }, { wch: 40 }, { wch: 22 }, { wch: 40 }, { wch: 24 }, { wch: 50 }, { wch: 50 }];
  if (ws["!ref"]) {
    const rg = XLSX.utils.decode_range(ws["!ref"]);
    ws["!autofilter"] = { ref: XLSX.utils.encode_range({ s: { r: 2, c: 0 }, e: rg.e }) };
  }
  XLSX.utils.book_append_sheet(wb, ws, "Blocked on Safety - Action");
}

/** Summary lines — shared by both workbooks. */
function safetyBlockSummaryAoa(rep: SafetyBlockReport): (string | number)[][] {
  return [
    ["BLOCKED ON SAFETY ('Blocked on Safety - Action') — merchants", rep.rows.length, rep.rows.length ? "one action each — recommendations, nothing written" : "none in this pull"],
    ...SB_ACTIONS.filter(a => (rep.byAction.get(a) ?? 0) > 0)
      .map(a => [`  ↳ ${SB_ACTION_LABEL[a]}`, rep.byAction.get(a) ?? 0, ""] as (string | number)[]),
    ["  ↳ Closed* storefront probe", rep.closedTargets.length, safetyProbeNote(rep)],
  ];
}

// ── Blocked on Merchant - Action (2026-12-09, ops) ───────────────────────────────
// JS enabled ⇒ Processing, unless the onboarding payload or the Discussion names a block
// reason. `merchantBlockAction()` (safety-block.ts) is THE rule.

const isBlockedOnMerchant = (st: string) => /^blocked\s*on\s*merchant$/i.test(String(st ?? "").trim());

/** Blocked on Merchant adIDs with `IsJSEnabled = true` — the merchants the index run reads for a block reason. */
export function bomJsEnabledIds(result: ParsedResult): string[] {
  return dedupeByAdId(result.allRows, result.adIdKey)
    .filter(r => isBlockedOnMerchant(cellVal(r, result.statusKey)) && portalJsFlag(r) === "true")
    .map(r => cellVal(r, result.adIdKey)).filter(Boolean);
}

/**
 * The issue snapshot of a loaded dataset — THE issues the export's `Resolved Since Last Run`
 * sheet tracks (issueKeysOf). One builder for the run (written to disk) and the Fix Queue's
 * coverage check (in memory), so the two can never disagree about what is an issue.
 */
export function loadedIssueSnap(lp: ParsedResult, results: PiRow[]): IssueSnap {
  const pulled: Record<string, string> = {};
  for (const row of lp.allRows) { const ad = cellVal(row, lp.adIdKey); if (ad) pulled[ad] = cellVal(row, lp.statusKey); }
  // Merchant-side blocked merchants stay in: their ingestion block is one of the issues tracked.
  const inScopeIds = lp.inScope.map(r => cellVal(r, lp.adIdKey)).filter(Boolean);
  const piOf = new Map(results.map(r => [r.adID, r]));
  const jsOff = new Set(lp.inScope.filter(r => jsDisabledReason(piOf.get(cellVal(r, lp.adIdKey)), r)).map(r => cellVal(r, lp.adIdKey)));
  // The export's own BrandVoice / ClientConfig buckets (categorize — Waitlisted already left out), so the Fix Queue
  // sees exactly what the export lists (2026-12-16). A readiness payload the live pull did NOT read is UNKNOWN for them.
  const adsOf = (rows: RawRow[] | undefined) => new Set((rows ?? []).map(r => cellVal(r, lp.adIdKey)).filter(Boolean));
  const readinessUnread = new Set(lp.inScope.filter(r => /^no$/i.test(String(rawCol(r, "ReadinessRead") ?? "").trim()))
    .map(r => cellVal(r, lp.adIdKey)).filter(Boolean));
  return buildIssueSnap(lp.datasetLabel || "", lp.population || "", pulled, inScopeIds, results, undefined, jsOff,
    { brandVoice: adsOf(lp.brandVoiceMissing), clientConfig: adsOf(lp.clientConfigMissing), unread: readinessUnread });
}

// ════════════════════════════════════════════════════════════════════════════════════
// ── FIX QUEUE (PR B, 2026-12-10) — DRY RUN: what the approval-gated queues WOULD send ──
// ════════════════════════════════════════════════════════════════════════════════════
// Three queues, one per portal tool (docs/PORTAL-TOOLS.md). Nothing here decides anything new:
// every row comes from an existing rule (nextWalkStep · safetyBlockRows · merchantBlockRows ·
// the storefront / JS Unknown probes). NOTHING IS SENT — PR C/D add the writes.

export interface FixWalkRow {
  adID: string; platform: string; state: string; band: string;
  next?: WalkNext; stop?: WalkStop;
  /** The step after a lead All Advertiser Configs (configsFirst, 2026-12-29). */
  afterLead?: WalkNext;
  ordered: { group: string; step: string; kind: string }[];
  outside: string[];
  /** "Check stores, then register" (2026-12-15): this session's storefront check of a ≥12-topic row. */
  storeCheck?: StoreCheckRow;
  /** An `unread` stop the portal ANSWERED as "no payload yet": "All Advertiser Configs" may run first (2026-12-15). */
  configs?: { key: string; why: string };
  /** A `failed_needs_human` stop: the failed step, its Onboarding-tab error and whose it is (failedStepOwner, 2026-12-16). */
  failed?: { step: string; error: string; side: FailedStepSide; label: string };
  /** "Run all missing steps in order" (fix-chain.ts, 2026-12-16): the steps one approval covers, in order. */
  chainSteps?: string[];
}
/** The move source for a Real Unsafe merchant outside Pending: offered unticked, reviewed first (2026-12-16). */
export const REAL_UNSAFE_REVIEW = "Real Unsafe (review first)";
export interface FixMoveRow { adID: string; from: string; target: string; source: string; reason: string; confirm: boolean; why: string }
export interface FixPreRow { adID: string; safety: string; why: string; confirmed: boolean }
/** ⑥ Re-run test (2026-12-11): a test that RAN and failed — bugFixAction()'s verdict, read-only. */
export interface FixReadinessRow {
  adID: string; platform: string; state: string; band: string;
  action: ReadinessAction; key: string; why: string;
  /** Set when it will not be sent (tried before) — listed, never ticked. */
  held?: string;
}
export interface FixRetestRow { adID: string; platform: string; state: string; action: BugFixAction; why: string; target: string; freshness: TestFreshness }
/** ⑦ One-off writes from the 2026-12-15 manual rules (fix-manual-rules.ts) — reviewed, then re-decided at the send. */
export interface FixManualRow { adID: string; platform: string; state: string; band: string; action: ManualAction; key: string; why: string }
/** Retriggered once and still not fixed → the owner (escalation candidates), never a second retrigger. */
export interface FixAfterRetryRow { adID: string; platform: string; step: string; why: string }
export interface FixQueue {
  dataset: string; builtAt: string; indexed: boolean;
  walk: FixWalkRow[]; milvusFiredToday: number; milvusCap: number; skipLiveUsedToday: number; skipLiveCap: number;
  /** Cards held off today because their send failed today (failedTodayKeys) — offered again tomorrow. */
  failedTodayHeld?: number;
  /** ① merchants whose only walk gap is enrichment below Live (by design, §2c) — counted, not listed. */
  walkByDesign: number;
  /** ① readiness retriggers (2026-12-11): Brand Voice missing · Safety Check Not Run — fix-readiness.ts decides at the write. */
  readiness: FixReadinessRow[];
  /** What was left out of `readiness`, counted (merchant-side · readiness unread). */
  readinessNote: string;
  /**
   * Client Config not enabled (2026-12-16, ops: "NEXT failed to detect a Client Config issue"). The export lists
   * it (`clientConfigMissing`), but the hub cannot send its retrigger (`retrigger-client-config` body unconfirmed,
   * docs/PORTAL-TOOLS.md), so it is a person's card — same states and exclusions as `readiness`.
   */
  clientConfig: { adID: string; platform: string; state: string; band: string }[];
  move: FixMoveRow[];
  /** ⑥: test failures of merchants in the two Blocked states — counted, not listed (their answer is the '… - Action' sheet). */
  retestBlocked: number;
  /** Bug Fixing / Test Failed rows the ladder answered NO ACTION (publish 0%) — off every card, counted (2026-12-29). */
  retestNoAction?: number;
  preOnboarding: FixPreRow[];
  readyForMerchant: string[];
  /** ⑥ Merchants whose test RAN and failed (the export's Test issue) — read-only; the portal test is re-run by hand. */
  retest: FixRetestRow[];
  /** ⑦ Safety re-run (Blocked on Safety · SitescrapeFailed, every 30 days) · Product Ingestion on a webhook-404 store that is UP. */
  manual: FixManualRow[];
  /** SitescrapeFailed merchants inside the 30-day window — counted, not listed (ops: "not displayed for 30 days"). */
  safetyRerunHidden: number;
  /** Merchants the hub MOVED out of Processing / Merchant Testing since this run was pulled — nothing offered until a pull
   *  reads them again (2026-12-28). Counted, never listed. */
  movedOutHidden: number;
  /** Merchants with a browser-confirmed DOWN storefront (a Store Unavailable move on Today): no retrigger is offered —
   *  the move comes first (2026-12-28). Counted, never listed twice. */
  downStoreHeld: { merchants: number; cards: number; note: string };
  /** Password-protected storefronts (2026-12-28): never a Store Unavailable move; the safety check every PASSWORD_SAFETY_DAYS.
   *  `found` = the browser found them behind a password; `hidden` = checked inside the window (counted, not listed). */
  passwordSafety: { found: number; hidden: number; note: string };
  /** Retrigger cards NOT offered because the merchant's state is one Today does not retrigger in (todayStateRefusal) —
   *  by state, counted, never listed: the send would refuse every one (2026-12-18). */
  manualStateHidden: Record<string, number>;
  manualStateNote: string;
  /** ⑧ Person cards — read-only, for a human (No Analytics, JS Unknown review, Bug Fixing, …). */
  notices: FixNoticeRow[];
  /** Blocked on Merchant / Safety merchants kept off Today (HUB_BLOCKED_SCOPE off, 2026-12-17) — counted, named in words. */
  blockedHidden: number;
  scopeNote: string;
  /** Every merchant whose walk stops on a failed step that says the shop may be gone (2026-12-17) — checked or not.
   *  The webhook storefront check opens these too (`storeSuspectTargets`). */
  failedStore: string[];
  /** Unclassified error / stale enrichment already retriggered once and still there — escalated by owner. */
  afterRetry: FixAfterRetryRow[];
  /** Shipped Not BA · Test Failed JS Off counts, the Script Email, and the 30-day refresh (only a test that failed after one retrigger), in words. */
  refreshNote: string;
  /** Step Matrix cards held by the send-history rule (waiting for a result · sent twice today · unread), counted. */
  matrixNote?: string;
  /** Bug Fixing RE-RUN TEST merchants with a test trigger from Today still waiting for a newer result (2026-12-16). */
  testTriggerWaiting: string[];
  /** The portal's "Onboarding Trigger Tests" tool — RE-RUN TEST is sent there by filling its form after the review (2026-12-16). */
  triggerTestsUrl: string;
  /** The portal's Onboarding Retrigger Step tool page (the "skip live check" box lives there). */
  retriggerStepUrl: string;
  /** What each queue's request looks like — the dry run shows exactly this. */
  tools: Record<string, string>;
}

/** Ledger: VectorIndex builds fired today (local day), any tool. */
function milvusFiredToday(now = new Date()): number {
  const day = now.toDateString();
  return loadLedger().filter(e => /^onboarding:VectorIndex/i.test(e.action) && new Date(e.ts).toDateString() === day).length;
}

/** Ledger: skip-live sends today (local day) — the portal's own daily limit is SKIP_LIVE_DAILY_CAP. */
function skipLiveUsedToday(now = new Date()): number {
  const day = now.toDateString();
  return loadLedger().filter(e => e.action === SKIP_LIVE_LEDGER && new Date(e.ts).toDateString() === day).length;
}

/** Webhook topics missing for the walk; undefined = not read; non-Shopify has no webhooks (0). */
function walkWebhookTopics(r: PiRow): number | undefined {
  if (!/shopify/i.test(platformOf(r.adID))) return 0;
  if (r.webhookVerdict === "registered") return 0;
  if (r.webhookVerdict === "missing") {
    const n = Number((/^(\d+) missing/.exec(r.webhookDetail ?? "") ?? [])[1]);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

/** THE walk for one merchant — the dry run (buildFixQueue) and the write path (fireWalk) both
 *  read it, so the queue cannot list a step the write would not pick (nor the reverse). */
/** Pending → Waitlisted for one merchant (fix-waitlist.ts) — the Today card and a finished step chain ask the same. */
function waitlistFor(result: ParsedResult, row: ParsedResult["allRows"][number], state: string, pr: PiRow | undefined,
                     fleetWide: Set<string>, history: ReturnType<typeof retriggerHistory>): WaitlistDecision {
  return waitlistDecision(state, pr, {
    read: readinessReadOf(result, row),
    safety: result.safetyKey ? safetyShown(cellVal(row, result.safetyKey), result.cosmosKey ? cellVal(row, result.cosmosKey) : "") : undefined,
    enrichment: rawCol(row, "EnrichmentStage2Status"),
    brandVoice: rawCol(row, "IsBrandVoiceEnabled"),
    clientConfig: rawCol(row, "IsClientConfigEnabled"),
    webhookVerdict: pr?.webhookVerdict,
  }, fleetWide, step => {
    // Already retriggered (hub ledger or Discussion) — done Pending work, its result may come later (ops, 2026-12-16).
    // AdvertiserEnrichmentConfig has no key of its own: the Enrichment trigger is its trigger (2026-12-16 21:54).
    if (/enrich/i.test(step)) return enrichmentTriggeredOf(pr, history);
    const key = stepCandidates([step], [])[0]?.stepKey;
    const h = key && pr ? walkHistoryOf(pr, history, key) : "never";
    return h === "triggered" || h === "recent" || h === "repeated";
  }, enrichmentTriggeredOf(pr, history));
}

/** "AdvertiserEnrichmentConfig" in any spacing / case (the rollup's name for the missing Enrichment config). */
/** The LIVE Readiness tab reads Enrichment Failed (an unread readiness is not Failed — UNKNOWN changes nothing). */
export const enrichFailedOnReadiness = (r: PiRow): boolean =>
  r.readinessEnrichmentStatus !== undefined && e2Verdict(String(r.readinessEnrichmentStatus ?? "")) === "Failed";
const isEnrichConfigName = (s: unknown): boolean => String(s ?? "").split("(")[0].toLowerCase().replace(/[^a-z]/g, "") === "advertiserenrichmentconfig";
/** A sent Enrichment on a Pending Analysis merchant — the one-step card's cue for the Waitlisted move (2026-12-16 21:54). */
export function pendingEnrichSentToMove(x: { outcome: string; action: string; key: string }, state: string): boolean {
  // The Pending card sends Enrichment through the skip-live form (`enrich_skip_live`) — the same send, so the same move
  // (2026-12-17: matching only `retrigger_step`, the move after the card never ran).
  return x.outcome === "sent" && (x.action === "retrigger_step" || x.action === "enrich_skip_live") && /enrich/i.test(x.key) && isWaitlistFrom(state);
}
/** The rollup lists the Enrichment config missing (undefined / unread ⇒ false). */
export function pendingEnrichConfigGap(missing: unknown): boolean {
  return Array.isArray(missing) && missing.some(isEnrichConfigName);
}

/** Step Matrix labels the walk takes from the step table besides the rollup (2026-12-16, ops). */
// + Product / Collection Ingestion (2026-12-17, ops: "trigger them if they are missing in the Step Matrix") — each still passes
// the guardrail (MISSING, never triggered, upstream first) and the fleet-wide filter.
const WALK_MATRIX_STEPS = new Set(["Brand Voice Configuration", "Client Configuration", "Product Ingestion", "Collection Ingestion"]);
/** The walk's fleet-wide set: the rollup's names and the Step Matrix's labels missing for (nearly) every merchant. */
export function walkFleetWide(pi: PiRow[]): Set<string> {
  return new Set([...fleetWideRollupMissing(pi), ...mvFleetWide(pi)]);
}

export function walkPlanFor(r: PiRow, state: string, fleetWide: Set<string>,
                            history: ReturnType<typeof retriggerHistory>, milvusFired: number,
                            /** The webhook storefront probe's ACCESSIBLE date for this merchant, if any. */
                            storefrontUp?: string): WalkPlan {
  const fo = isFullyOnboarded(r);
  const rollup = Array.isArray(r.missingRequired) ? r.missingRequired.filter(s => !fleetWide.has(s)) : [];
  // Brand Voice / Client Config (2026-12-16, ops): the portal's rollup does not always name them, so the step
  // table is read the way the Step Matrix reads it (stepGaps) — a MISSING cell there is a walk gap too.
  // Only from a step table that HAS rows (2026-12-17): an empty table reads "everything missing" — that is onboarding
  // never started (no payload), whose answer is All Advertiser Configs first, never Brand Voice / ingestion.
  const matrix = fo || !(r.allSteps ?? []).length ? [] : (stepGaps(r, platformOf(r.adID), agentKindOf(r.adID)) ?? [])
    .filter(g => g.kind === "missing" && WALK_MATRIX_STEPS.has(g.step) && !fleetWide.has(g.step)).map(g => g.step);
  const missing = [...rollup, ...matrix];
  // Pending (ops, 2026-12-16 21:54): AdvertiserEnrichmentConfig missing has no Retrigger Step option of its own — the
  // Enrichment Pipeline is what creates it, so a Pending merchant gets the Enrichment step (sent once, then Waitlisted).
  // Read from the raw rollup: the config gap is common enough to be filtered as fleet-wide.
  if (isPendingState(state) && !fo && pendingEnrichConfigGap(r.missingRequired)) {
    for (let i = missing.length - 1; i >= 0; i--) if (isEnrichConfigName(missing[i])) missing.splice(i, 1);
    if (!missing.some(s => /^enrichment(pipeline)?$/i.test(s.replace(/\s+/g, "")))) missing.push("Enrichment");
  }
  // Readiness reads Enrichment FAILED (2026-12-29, ops: rkj0tw-62, Shipped — "This is actually Enrichment Failed on Readiness. I
  // think we missed": it sat on the no-key card as "AdvertiserEnrichmentConfig — not in the retrigger order"). Failed is never
  // expected (§4), in every state. The Enrichment Pipeline is what creates the config, so the config gap becomes the Enrichment
  // step — sent once (the guardrail's one-shot rule), then the tried-once stop escalates it to the Enrichment owner.
  if (enrichFailedOnReadiness(r)) {
    for (let i = missing.length - 1; i >= 0; i--) if (isEnrichConfigName(missing[i])) missing.splice(i, 1);
    if (!missing.some(s => /^enrichment(pipeline)?$/i.test(s.replace(/\s+/g, "")))) missing.push("Enrichment");
  }
  const failed = fo ? [] : verifiedFailedSteps(r).map(s => s.stepName);
  const p = nextWalkStep({
    read: r.verdict !== "unknown" && r.verdict !== "fetch_error" && Array.isArray(r.missingRequired),
    gaps: stepCandidates(missing, failed),
    state,
    merchantSide: merchantBlockedReason(r),
    webhookMissingTopics: walkWebhookTopics(r),
    history: key => walkHistoryOf(r, history, key, true),
    milvusFiredToday: milvusFired,
    ...(storefrontUp ? { storefrontUp } : {}),
    ingestion: key => ingestionStateOf(r.allSteps, key),
    ingestionRanAfterSend: key => ingestionRanAfterSendOf(r, history, key),
    configsFirst: { sentWithinDay: configsSentWithinDay(r, history) },
  });
  // A FAILED step whose error is the merchant's (refresh token revoked, 401 key, ... - failedStepOwner, the 7l rule), on ANY
  // step: nothing is retriggered until the merchant acts (2026-12-17 test report: 0xine9-am, app uninstalled and token
  // revoked on Webhook Registration + Metadata Update, was offered Client Config and a whole chain). The walk stops on
  // that step, so the failed-step lane offers the reviewed move to Blocked on Merchant. Ingestion blockers keep their own
  // merchant_side stop (nextWalkStep, above).
  if (!fo && p.stop?.code !== "merchant_side") {
    const ms = verifiedFailedSteps(r).find(x => failedStepOwner(x.stepName, String(x.errorMessage ?? "")).side === "merchant");
    if (ms) {
      const canon = (x: string) => String(x ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
      const hit = p.ordered.find(o => canon(o.step) === canon(ms.stepName));
      const first = hit ?? { slot: -1, group: ms.stepName, step: ms.stepName, kind: "failed" as const, key: "" };
      return { ...p, next: undefined, ordered: [first, ...p.ordered.filter(o => o !== first)],
        stop: { code: "failed_needs_human", group: first.group,
          why: `${ms.stepName} FAILED for a merchant-side reason — ${failedStepOwner(ms.stepName, String(ms.errorMessage ?? "")).label}; nothing is retriggered until the merchant acts` } };
    }
  }
  return p;
}

const INGEST_SEND_GRACE_MS = 120_000;
/** All Advertiser Configs sent in the last 24h (hub ledger ∪ the Discussion's config triggers) — configsFirst sends it once a day. */
function configsSentWithinDay(r: PiRow, history: ReturnType<typeof retriggerHistory>): boolean {
  const since = Date.now() - RESULT_WAIT_HOURS * 3600_000;
  const hub = Date.parse(history.forStep(r.adID, CONFIGS_KEY).last || "");
  if (Number.isFinite(hub) && hub >= since) return true;
  return (r.manualTriggers ?? []).some(m => isConfigTrigger(String(m.step ?? "")) && Date.parse(m.at || "") >= since);
}
/** The Ingestion's own row ran to Completed AFTER its newest trigger (hub ledger ∪ Discussion) — its status, else "" (2026-12-29). */
function ingestionRanAfterSendOf(r: PiRow, history: ReturnType<typeof retriggerHistory>, key: "ProductIngestion" | "CollectionIngestion"): string {
  const own = ingestionStateOf(r.allSteps, key);
  if (own.state !== "completed") return "";
  const last = [history.forStep(r.adID, key).last, ...(r.manualTriggers ?? []).filter(m => m.step === key).map(m => m.at)]
    .filter(x => Number.isFinite(Date.parse(x))).sort().pop();
  if (!last) return "";
  const slot = WALK_ORDER.find(s => s.key === key)!;
  const names = new Set(slot.names.map(n => n.toLowerCase().replace(/[^a-z0-9]/g, "")));
  const row = (r.allSteps ?? []).find(s => names.has(String(s.stepName).toLowerCase().replace(/[^a-z0-9]/g, "")) && /^(completed?|success|succeeded)$/i.test(String(s.status).replace(/[^a-z]/gi, "")));
  // The ledger is stamped when the portal ANSWERS the send, and a Product Ingestion can finish inside that round trip
  // (live 2026-12-29: started 23:58:56, ended 23:59:08, recorded 23:59:09). A run ending within INGEST_SEND_GRACE_MS before
  // the stamp is that send's run (the POST waits up to 60 s).
  const t = Date.parse(row?.endAt || row?.startAt || "");
  return Number.isFinite(t) && t > Date.parse(last) - INGEST_SEND_GRACE_MS ? own.status || "Completed" : "";
}
/** Triggered before (ledger ∪ Discussion)? "never" needs the Discussion READ — the ledger saw nothing before 2026-08-21 (§2c). */
/** An Enrichment retrigger is on record (hub ledger, the Discussion, or a pipeline answer to one) — 2026-12-16. */
function enrichmentTriggeredOf(r: PiRow | undefined, history: ReturnType<typeof retriggerHistory>): boolean {
  if (!r) return false;
  if (history.forStep(r.adID, "Enrichment").count > 0) return true;
  if ((r.manualTriggers ?? []).some(m => /^enrichment/i.test(String(m.step ?? "").replace(/[^a-z]/gi, "")))) return true;
  return (r.enrichSkips ?? []).length > 0;
}

function walkHistoryOf(r: PiRow, history: ReturnType<typeof retriggerHistory>, key: string,
                       /** The walk's own read: All Advertiser Configs from the Retrigger Step tool is a quick step
                        *  (30 min, then sent again; 2 sends in a day → a person), not the no-payload card's day-long wait. */
                       asStep = false): WalkHistory {
  const h = history.forStep(r.adID, key);
  const disc = (r.manualTriggers ?? []).filter(m => m.step === key).map(m => m.at);
  // Brand Voice has two portal routes (this step, and the Readiness retrigger `brandvoice`): each sees the other's send,
  // so one merchant is never sent Brand Voice twice (2026-12-17, UX review).
  const bv = (key === "BrandVoiceConfig" ? history.forAction?.(r.adID, "brandvoice") : undefined) ?? { count: 0, last: "" };
  if (h.count > 0 || bv.count > 0 || disc.length) {
    // Inside STEP_RESULT_WAIT_MIN of the last trigger (hub ledger or the Discussion) its result is not in yet;
    // after it, a step still missing may go again unless the portal shows it running (ops, 2026-12-16).
    const last = [h.last, bv.last, ...disc].filter(x => Number.isFinite(Date.parse(x))).sort().pop() ?? "";
    // The by-hand configs step keeps the day-long wait; onboarding steps wait STEP_RESULT_WAIT_MIN.
    const dayWait = key === CONFIGS_KEY && !asStep;
    const waitMs = dayWait ? RESULT_WAIT_HOURS * 3600_000 : STEP_RESULT_WAIT_MIN * 60_000;
    if (last && Date.now() - Date.parse(last) < waitMs) return "recent";
    if (dayWait) return "triggered";
    // Sent STEP_MAX_SENDS times in the last day (ledger + Discussion) and still a gap: a person reads it.
    const since = Date.now() - RESULT_WAIT_HOURS * 3600_000;
    const n = history.sentSince(r.adID, key, since) + disc.filter(x => Date.parse(x) >= since).length;
    return n >= STEP_MAX_SENDS ? "repeated" : "triggered";
  }
  return r.manualTriggers === undefined ? "unknown" : "never";
}

/** A readiness retrigger (Brand Voice / Safety) is not once-only: it is held only while its last
 *  send's result can't be in yet (RESULT_WAIT_HOURS). A FAILED step after a send is caught at
 *  send time by readinessGate (failed_after_trigger), which reads the onboarding summary. */
function readinessAwaiting(last: string | undefined): boolean {
  const t = Date.parse(last ?? "");
  return !Number.isFinite(t) || Date.now() - t < RESULT_WAIT_HOURS * 3600_000;
}

/** Canonical step key of a portal step name ("Product Ingestion" → ProductIngestion); "" when none. */
function stepKeyOfName(name: string): string {
  const c = String(name ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
  return FQ_STEP_KEYS.find(k => k.toLowerCase() === c) ?? "";
}

/**
 * The storefront's ACCESSIBLE date per adID, for the dataset it was run on ("" date ⇒ "up"): the webhook
 * probe and the Fix Queue's own store check. The NEWEST answer wins — a store found DOWN after it was UP
 * is not up (2026-12-15).
 */
function storefrontUpOf(result: ParsedResult): (adID: string) => string | undefined {
  const maps = [bomWhProbesFor === result ? bomWhProbes : null, wsProbesFor === result ? wsProbes : null];
  return adID => {
    const p = maps.map(m => m?.get(adID)).filter((x): x is StorefrontProbe => !!x)
      .sort((a, b) => String(b.probedAt).localeCompare(String(a.probedAt)))[0];
    return p?.verdict === "ACCESSIBLE" ? (p.probedAt || "up") : undefined;
  };
}

/** This session's store checks for a dataset (the Fix Queue's "Check stores"). */
function storeChecksOf(result: ParsedResult): Map<string, StorefrontProbe> {
  return (wsProbesFor === result ? wsProbes : null) ?? new Map();
}

/**
 * A walk that is "done" only because every gap is OUTSIDE the order has a gap the portal's tool
 * has no key for — that is a `no_key` stop (escalated by owner), never "done" (2026-12-11, ops).
 * Display only: fireWalk / walkFireGate re-read walkPlanFor and fire only a `next`.
 */
function noKeyStop(plan: WalkPlan, state: string): WalkStop | undefined {
  if (plan.stop?.code !== "done") return plan.stop;
  // A FAILED step outside the order — an Enrichment-family step included, in EVERY state (2026-12-17 test report: 6
  // Merchant Testing merchants with "Trigger Indexer From Enrichment — VectorIndex … Failed to validate storage resources"
  // reached no lane): Failed is never by design (§4). The failed-step lane reads its error and routes it by owner.
  const failedOut = plan.outside.find(o => o.kind === "failed" && !isInvestigatingStep(o.step));
  if (failedOut) return { code: "failed_needs_human", group: failedOut.step, why: `${failedOut.step} FAILED — read its error and bill its owner; it is not in the retrigger order` };
  const out = outsideSteps(plan, state);
  if (out.length)
    return { code: "no_key", group: out[0], why: `${out.join(", ")} — not in the retrigger order; ${noKeyWhy(out[0])} — by hand, escalated by owner` };
  // Only enrichment gaps below P1 are left: by design (§2c), named — never escalated, never "done".
  // (Investigating steps are not routed anywhere yet — not even as by-design.)
  const byDesign = plan.outside.map(o => o.step).filter(st => !isInvestigatingStep(st) && isEnrichmentByDesign(st, state));
  return byDesign.length
    ? { code: "enrichment_by_design", group: byDesign[0], why: `${byDesign.join(", ")} — enrichment is by design before Live; ${state || "state unknown"} is not P1` }
    : plan.stop;
}

/** An enrichment-family step on a merchant below P1 — missing by design (§2c), never a gap to escalate. */
const isEnrichmentByDesign = (step: string, state: string) => /enrich/i.test(step) && statePriority(state).pri !== 1;

/** The `outside` steps that ARE escalated as no_key: not under investigation, not enrichment-by-design. */
function outsideSteps(plan: WalkPlan, state: string): string[] {
  return plan.outside.map(o => o.step).filter(st => !isInvestigatingStep(st) && !isEnrichmentByDesign(st, state));
}

/** The newest Enrichment retrigger on record for a merchant: the hub ledger or a Discussion manual trigger ("" = none). */
function lastEnrichmentTrigger(r: PiRow | undefined, history: ReturnType<typeof retriggerHistory>): string {
  if (!r) return "";
  const hub = history.forStep(r.adID, MANUAL_KEY.enrich_stale).last ?? "";
  const disc = (r.manualTriggers ?? []).filter(m => /^enrichment/i.test(String(m.step ?? "").replace(/[^a-z]/gi, ""))).map(m => m.at);
  return [hub, ...disc].filter(x => Number.isFinite(Date.parse(x))).sort().pop() ?? "";
}

/** THE fix queue for a dataset. Pure over (result, pi, probes, ledger) — no portal call. */
// ── Redesign Phase 1 (docs/redesign/SPEC.md §3.1): one merchant, read from the LOADED run only ──
export type MvKind = "bad" | "warn" | "ok" | "unk" | "neutral";
export type MvStation = "done" | "failed" | "missing" | "next" | "by_design" | "unknown";
export interface MerchantView {
  adID: string; platform: string; state: string; band: string;
  verdict: { kind: MvKind; tag: string; sentence: string; action: string; who?: MvWho; owner?: string };
  /** WALK_ORDER, in order — names read from it, never hard-coded in the page. */
  line: { group: string; status: MvStation }[];
  /** Each value verbatim; "UNKNOWN" when not read — never blank, never a guess. */
  readiness: { label: string; value: string; kind: MvKind }[];
  /** PARTIAL: only what the index run keeps on the row (SPEC §3.1). Newest first. */
  timeline: { at: string; text: string }[];
  timelineNote: string;
  /** The portal's own words, bounded as stored. */
  evidence: string[];
  /** The Fix Queue lists this merchant is on — the page's ONE action reads it. */
  cards: { lane: string; what: string }[];
}

/** Steps MISSING for the whole fleet — the SAME set the daily triage snapshot uses (§4b). */
function mvFleetWide(pi: PiRow[]): Set<string> {
  return new Set(fleetWideMissingSteps(pi.map(r => stepGaps(r, platformOf(r.adID), agentKindOf(r.adID)))).map(f => f.step));
}

/** "Enrichment Stage 2 status: Enrichment Stage 2 status: NotStarted" → one prefix (a step name joined to an error text
 *  that already starts with it; 2026-12-19 UX review). Display only — the verbatim text is unchanged everywhere else. */
export function noDupPrefix(s: string): string {
  return String(s).replace(/(^|— |: )([^:—]{4,80}): \2: /g, "$1$2: ");
}

/** The new UI's verdict: `worstBlocker` (the triage's), then the Fix Queue's own Stage 2 routing
 *  (`enrichS2Route`) — so NotStarted below Live reads BY DESIGN here exactly as on ⑦ / the walk. */
function mvVerdict(pr: PiRow | undefined, ad: string, state: string, indexed: boolean, fleetWide: Set<string>):
  { kind: MvKind; tag: string; sentence: string; action: string } {
  if (!indexed) return { kind: "unk", tag: "UNKNOWN", sentence: "No index run yet — the onboarding steps were not read (UNKNOWN)", action: "Run a pull" };
  const w = worstBlocker(pr, platformOf(ad), agentKindOf(ad), fleetWide, state);
  // An unread step table falls through worstBlocker with no signal — that is UNKNOWN, never "nothing holds it".
  if (!w && pr && (pr.verdict === "unknown" || pr.verdict === "fetch_error" || !Array.isArray(pr.missingRequired)))
    return { kind: "unk", tag: "UNKNOWN", sentence: "The onboarding step table was not read in the last index run (UNKNOWN)", action: "Re-read it (run a pull)" };
  if (!w) return { kind: "ok", tag: "Nothing holds it", sentence: "Nothing holds this merchant in the onboarding steps", action: "" };
  if (w.kind === "step_failed" && w.signature === `failed:${ENRICH_S2_STEP}`) {
    const ev = verifiedFailedSteps(pr).find(st => st.stepName === ENRICH_S2_STEP)?.errorMessage ?? "";
    const rt = enrichS2Route(state, String(ev));
    if (rt.route === "by_design") return { kind: "neutral", tag: "By design", sentence: rt.why, action: "Nothing to do until the merchant is Live" };
    return { kind: rt.route === "unknown" ? "unk" : "bad", tag: rt.route === "stale" ? "Enrichment stale" : rt.route === "unknown" ? "UNKNOWN" : "Enrichment", sentence: rt.why,
             action: rt.route === "stale" ? "Reset the enrichment config — a retrigger is discarded" : rt.route === "escalate" ? "Escalate to the Enrichment owner" : "Confirm by hand" };
  }
  const TAG: Record<string, [MvKind, string]> = { merchant_blocked: ["bad", "Merchant-side"], step_failed: ["bad", "Step failed"],
    step_missing: ["warn", "Step missing"], enrichment_failed: ["bad", "Enrichment failed"], unknown: ["unk", "UNKNOWN"] };
  // Every failure on record was verified FALSE (stale, §3): primaryFailedStep falls back to the raw list so a red portal
  // never reads "nothing to fix" — but the drawer then showed "Failed" over a green line and an empty evidence list
  // (2026-12-19 UX review). Say it is the PORTAL that disagrees with its own step table; confirm, never "bill its owner".
  if (w.kind === "step_failed" && pr && verifiedFailedSteps(pr).length === 0 && falseErrorSteps(pr).length) {
    const name = stepDisplayName(falseErrorSteps(pr)[0].stepName);
    return { kind: "warn", tag: "Portal disagrees", action: `Confirm on the portal — ${name}'s own status is not Failed`,
             sentence: `The portal still lists ${name} as failed, but the step's own status says otherwise — a false (stale) error` };
  }
  const [kind, tag] = TAG[w.kind] ?? ["neutral", w.kind];
  // One display name per step (stepDisplayName) — only the step names of a MISSING list; error text stays verbatim.
  const sentence = w.kind === "step_missing" && /^MISSING: /.test(w.blocker) ? `MISSING: ${[...new Set(w.blocker.slice(9).split(" · ").map(stepDisplayName))].join(" · ")}` : w.blocker;
  return { kind, tag, sentence, action: w.action };
}

/** The onboarding line (WALK_ORDER) — the walk's own view of the gaps. Shared by the 360 drawer and the
 *  Merchants table, so the two can never draw a different line for one merchant. */
function mvLine(pr: PiRow | undefined, state: string, fleetWide: Set<string>, result: ParsedResult, ad: string,
                upOf = storefrontUpOf(result), history = retriggerHistory(), fired = milvusFiredToday()): MerchantView["line"] {
  if (!pr) return WALK_ORDER.map(s => ({ group: s.group, status: "unknown" as MvStation }));
  const plan = walkPlanFor(pr, state, fleetWide, history, fired, upOf(ad));
  const unread = plan.stop?.code === "unread";
  const gap = new Map(plan.ordered.map(o => [o.group, o.kind]));
  return WALK_ORDER.map(s => {
    if (unread) return { group: s.group, status: "unknown" as MvStation };
    if (plan.next?.group === s.group) return { group: s.group, status: "next" as MvStation };
    if (s.tier === "enrichment" && statePriority(state).pri !== 1) return { group: s.group, status: "by_design" as MvStation };
    const k = gap.get(s.group);
    return { group: s.group, status: (k === "failed" ? "failed" : k === "missing" ? "missing" : "done") as MvStation };
  });
}

/**
 * THE merchant view for the new UI. Chooses BETWEEN the existing verdicts (worstBlocker → walk plan →
 * queue membership) and never derives a new one (§5). `undefined` = the adID is not in the loaded run.
 */
export function merchantView(result: ParsedResult, pi: PiRow[] | null, adId: string, q: FixQueue): MerchantView | undefined {
  const { adIdKey, statusKey } = result;
  const want = adId.trim().toLowerCase();
  const row = dedupeByAdId(result.allRows, adIdKey).find(x => cellVal(x, adIdKey).toLowerCase() === want);
  if (!row) return undefined;
  const ad = cellVal(row, adIdKey), state = cellVal(row, statusKey);
  const band = statePriority(state);
  const pr = (pi ?? []).find(x => x.adID.toLowerCase() === want);
  const platform = platformOf(ad);
  const fleetWide = walkFleetWide(pi ?? []);   // the walk's set (walkPlanFor), as buildFixQueue passes it
  const read = readinessReadOf(result, row);
  const verdict = mvWorse(mvVerdict(pr, ad, state, pi !== null, mvFleetWide(pi ?? [])), mvQueueFacts(q).get(want));
  const who = mvWithTest(mvWhoOf(verdict, pr, platformOf(ad)), computeStateReadiness(result, pi).find(x => x.adID.toLowerCase() === want));

  const line = mvLine(pr, state, fleetWide, result, ad);

  // Readiness: export cells verbatim; unread ⇒ UNKNOWN.
  const cell = (name: string) => rawCol(row, name);
  const chip = (label: string, v: string | undefined, good: RegExp): MerchantView["readiness"][number] => {
    if (!read || v === undefined) return { label, value: "UNKNOWN", kind: "unk" };
    const t = String(v).trim();
    return { label, value: t || "(blank)", kind: !t ? "unk" : good.test(t) ? "ok" : "warn" };
  };
  const safety = result.safetyKey ? safetyShown(cellVal(row, result.safetyKey), result.cosmosKey ? cellVal(row, result.cosmosKey) : "") : undefined;
  const enr = cell("EnrichmentStage2Status");
  const readiness = [
    chip("Safety check", safety, /^safe$|ATS override/i),
    statePriority(state).pri !== 1 && read && enr !== undefined && /^(notstarted|not started|queued|in ?progress)/i.test(String(enr).trim())
      ? { label: "Enrichment", value: `${enr || "(blank)"} — by design before Live`, kind: "neutral" as MvKind }
      : chip("Enrichment", enr, /^completed$/i),
    chip("Brand Voice", cell("IsBrandVoiceEnabled"), /^true$/i),
    chip("Client config", cell("IsClientConfigEnabled"), /^true$/i),
    !pr ? { label: "Webhooks", value: "UNKNOWN", kind: "unk" as MvKind }
        : { label: "Webhooks", value: pr.webhookDetail ? `${pr.webhookVerdict ?? "unknown"} — ${pr.webhookDetail}` : String(pr.webhookVerdict ?? "UNKNOWN"),
            kind: (pr.webhookVerdict === "registered" ? "ok" : pr.webhookVerdict === "missing" ? "warn" : pr.webhookVerdict === "na" ? "neutral" : "unk") as MvKind },
  ];

  // Timeline: PARTIAL — the pieces of the Discussion the index run keeps.
  const tl: MerchantView["timeline"] = [];
  for (const m of pr?.manualTriggers ?? []) tl.push({ at: m.at, text: m.step ? `Triggered manually: ${m.step}` : (m.text || "Triggered manually (step not named)") });
  for (const k of pr?.enrichSkips ?? []) tl.push({ at: k.ts, text: `Enrichment skipped (${k.reason || "no reason"})` });
  tl.sort((a, b) => String(b.at).localeCompare(String(a.at)));
  const timelineNote = !pr ? "Not indexed — nothing read (UNKNOWN)"
    : pr.manualTriggers === undefined ? "Discussion not read — UNKNOWN, not 'nothing happened'"
    : "Partial: manual triggers and enrichment skips only — the full status timeline is in the portal's Discussion";

  const evidence = pr ? verifiedFailedSteps(pr).map(st => noDupPrefix(`${st.stepName}: ${String(st.errorMessage || "(no message)").slice(0, 1200)}`)) : [];
  if (pr && isMerchantBlocked(pr)) evidence.unshift(`Merchant-side: ${merchantBlockedReason(pr)}`);
  // False errors are shown too, labelled — never hidden (§3), so a "Portal disagrees" verdict has its evidence.
  for (const st of pr ? falseErrorSteps(pr) : []) evidence.push(`FALSE ERROR (the portal's list says Failed, the step's own status does not) — ${st.stepName}: ${String(st.errorMessage || "(no message)").slice(0, 1200)}`);

  const a = ad.toLowerCase(), same = (x: string) => x.toLowerCase() === a;
  const cards: MerchantView["cards"] = [];
  for (const x of q.walk.filter(x => same(x.adID)))
    cards.push(x.next ? { lane: "review", what: `Next onboarding step: ${x.next.group}${x.next.approval === "single" ? " (VectorIndex — its own approval)" : ""}` }
                      // Plain words only — the stop code (e.g. failed_needs_human) is for logs, not for a person (2026-12-19 UX review).
                      : { lane: "person", what: noDupPrefix(`Stops here — ${x.stop?.why || "a person must look (no reason given)"}`) });
  for (const x of q.readiness.filter(x => same(x.adID))) cards.push({ lane: x.held ? "person" : "review", what: `${x.key}${x.held ? ` — held: ${x.held}` : ""}` });
  for (const x of q.move.filter(x => same(x.adID))) cards.push({ lane: "review", what: `Move to ${x.target} — ${x.why}` });
  for (const x of q.preOnboarding.filter(x => same(x.adID))) cards.push({ lane: "review", what: `Pre-onboarding check — ${x.why}` });
  if (q.readyForMerchant.some(same)) cards.push({ lane: "review", what: "Off-waitlist email" });
  for (const _x of q.retest.filter(x => same(x.adID))) cards.push({ lane: "person", what: "Test failed — re-run by hand" });

  return { adID: ad, platform, state, band: band.pri === null ? "Unknown" : `P${band.pri}`, verdict: { ...verdict, ...who }, line, readiness,
           timeline: tl.slice(0, 30), timelineNote, evidence, cards };
}

/** The Merchants page (Phase 1): every IN-SCOPE merchant of the loaded run, worst blocker named. */
/** WORST first — the Merchants page's own order (app.js WORST). */
const MV_RANK: Record<MvKind, number> = { bad: 0, warn: 1, unk: 2, neutral: 3, ok: 4 };
type MvVerdict = { kind: MvKind; tag: string; sentence: string; action: string };

/**
 * Whose move is it (2026-12-19 UX review, Phase D: "Next move doesn't name the owner")? CHOOSES between existing
 * rules, never a new verdict (§5): Fine (nothing holds / by design) · UNKNOWN · Another team = an enrichment escalation
 * or a FAILED step whose error is ours / unclassified (failedStepOwner) → escalationOwner names the person · Needs you =
 * everything a person on this hub sends, moves, confirms or resets.
 */
export type MvWho = "you" | "team" | "unknown" | "fine" | "test";
export function mvWhoOf(v: MvVerdict, pr: PiRow | undefined, platform: string): { who: MvWho; owner: string } {
  if (v.kind === "ok" || v.kind === "neutral") return { who: "fine", owner: "" };
  if (v.kind === "unk") return { who: "unknown", owner: "" };
  const esc = (enrich: boolean) => { const o = escalationOwner(platform, enrich); return { who: "team" as MvWho, owner: o.owner === "UNKNOWN" ? `UNKNOWN (${o.team})` : `${o.owner} (${o.team})` }; };
  if (/^Escalate to the Enrichment owner/.test(v.action)) return esc(true);
  if (v.tag === "Step failed" && pr) {
    const f = primaryFailedStep(pr);
    if (f && f.verified !== "stale") { const side = failedStepOwner(f.stepName, String(f.errorMessage ?? "")).side; if (side === "ours" || side === "unclassified") return esc(false); }
  }
  return { who: "you", owner: "" };
}
/**
 * "Fine" is about the onboarding steps only — a merchant whose storefront test RAN and failed is not fine (2026-12-19,
 * live: 127 "Fine" while 77 Shipped tests failed). Same reading as the Test Failed sheet (computeStateReadiness bucket,
 * JS-disabled = never ran, so not counted). Only a "fine" verdict changes; a step problem still names its own move.
 */
export function mvWithTest(w: { who: MvWho; owner: string }, sr: Pick<StateReadinessRow, "bucket" | "jsDisabled"> | undefined): { who: MvWho; owner: string } {
  return w.who === "fine" && sr?.bucket === "Test Failed" && !sr.jsDisabled ? { who: "test", owner: "" } : w;
}
const MV_UNREAD_STOP = new Set(["unread", "history_unknown", "webhook_unread"]);

/**
 * What the Today queue holds for a merchant that the triage verdict (`worstBlocker`) does not see (2026-12-16, ops:
 * "Missing a step" and "UNKNOWN" showed 0 of 2,747 while Today listed both). `worstBlocker` skips every step gap once
 * the portal says Fully Onboarded, and only calls a merchant UNKNOWN when it was not indexed — but the walk still
 * fires a missing step on a Fully Onboarded merchant, and a Bug Fixing test verdict can be UNKNOWN. Membership only:
 * every verdict here is the queue's own, never a new one (SPEC §5).
 */
export function mvQueueFacts(q: FixQueue): Map<string, MvVerdict> {
  const out = new Map<string, MvVerdict>();
  const put = (ad: string, v: MvVerdict) => {
    const k = ad.toLowerCase(), cur = out.get(k);
    if (!cur || MV_RANK[v.kind] < MV_RANK[cur.kind]) out.set(k, v);
  };
  for (const w of q.walk) {
    if (w.stop && MV_UNREAD_STOP.has(w.stop.code)) {
      put(w.adID, { kind: "unk", tag: "UNKNOWN", sentence: w.stop.why, action: "Re-read it from its Today card" });
      continue;
    }
    const missing = [...w.ordered.filter(o => o.kind === "missing").map(o => o.step), ...w.outside];
    if (missing.length)
      put(w.adID, { kind: "warn", tag: "Step missing", sentence: `MISSING: ${[...new Set(missing.map(stepDisplayName))].join(" · ")}`,
        action: w.next ? `Retrigger ${w.next.group} from its Today card` : w.stop ? w.stop.why : "See its Today card" });
    else if (w.ordered.some(o => o.kind === "failed"))
      put(w.adID, { kind: "bad", tag: "Step failed", sentence: w.stop?.why ?? `FAILED: ${w.ordered.map(o => o.step).join(" · ")}`,
        action: "See its Today card" });
  }
  for (const r of q.retest)
    if (/^UNKNOWN/.test(r.action)) put(r.adID, { kind: "unk", tag: "UNKNOWN", sentence: r.why || "Test verdict could not be read", action: "Re-read it from its Today card" });
  for (const n of q.notices)
    if (n.card === "bug_unknown") put(n.adID, { kind: "unk", tag: "UNKNOWN", sentence: n.text, action: "Re-read it from its Today card" });
  return out;
}

/** The worse of the triage verdict and the queue's — "Nothing holds it" never hides a Today card. */
function mvWorse(v: MvVerdict, f: MvVerdict | undefined): MvVerdict {
  return f && MV_RANK[f.kind] < MV_RANK[v.kind] ? f : v;
}

export function merchantList(result: ParsedResult, pi: PiRow[] | null, q: FixQueue = buildFixQueue(result, pi)): { adID: string; platform: string; state: string; band: string; kind: MvKind; tag: string; sentence: string; action: string; who: MvWho; owner: string; line: MvStation[] }[] {
  const { adIdKey, statusKey } = result;
  const facts = mvQueueFacts(q);
  const inScope = new Set(result.inScopeAdIds.map(a => a.toLowerCase()));
  const byAd = new Map((pi ?? []).map(r => [r.adID.toLowerCase(), r]));
  const fleetWide = mvFleetWide(pi ?? []);
  // The line reads the walk's fleet-wide set (as merchantView does); history / VectorIndex / probes read once.
  const walkWide = fleetWideRollupMissing(pi ?? []), upOf = storefrontUpOf(result), history = retriggerHistory(), fired = milvusFiredToday();
  const srBy = new Map(computeStateReadiness(result, pi).map(x => [x.adID.toLowerCase(), x]));
  return dedupeByAdId(result.allRows, adIdKey).filter(r => inScope.has(cellVal(r, adIdKey).toLowerCase())).map(r => {
    const ad = cellVal(r, adIdKey), state = cellVal(r, statusKey), band = statePriority(state);
    const v = mvWorse(mvVerdict(byAd.get(ad.toLowerCase()), ad, state, pi !== null, fleetWide), facts.get(ad.toLowerCase()));
    return { adID: ad, platform: platformOf(ad), state, band: band.pri === null ? "Unknown" : `P${band.pri}`, kind: v.kind, tag: v.tag, sentence: v.sentence, action: v.action,
             ...mvWithTest(mvWhoOf(v, byAd.get(ad.toLowerCase()), platformOf(ad)), srBy.get(ad.toLowerCase())),
             line: mvLine(byAd.get(ad.toLowerCase()), state, walkWide, result, ad, upOf, history, fired).map(x => x.status) };
  });
}

/** The walk's failed step, its own error text and whose it is — read from the Onboarding tab (verified failures only). */
function failedOf(r: PiRow, step: string): NonNullable<FixWalkRow["failed"]> {
  const canon = (x: string) => String(x ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const s = verifiedFailedSteps(r).find(f => canon(f.stepName) === canon(step));
  const error = String(s?.errorMessage ?? "").replace(/\s+/g, " ").trim();
  const o = failedStepOwner(step, error);
  return { step, error: error.slice(0, 240), side: o.side, label: o.label };
}

/** The Script Email run (2026-12-17) — memory only; its outcomes are on the email ledger and the UNKNOWN list. */
let scriptRun: { running: boolean; startedAt: string; endedAt?: string; rows: ScriptRow[] } | null = null;
/** A Analytics Script page for one adID, in its OWN tab of the debug Chrome (raw CDP — connectOverCDP hangs on glic). */
async function openScriptPage(url: string): Promise<ScriptPage> {
  const tab = await CdpTab.open(url);
  return {
    snap: () => tab.eval<import("./script-send").ScriptPageSnap>(SCRIPT_SNAPSHOT_JS, 15_000).catch(() => null),
    tick: async adID => { await tab.eval(`(() => { const c = [...document.querySelectorAll("input.row-checkbox")].find(x => (x.getAttribute("data-advertiser-id") || "").toLowerCase() === ${JSON.stringify(adID.toLowerCase())}); if (c && !c.checked) c.click(); })()`); },
    clickSend: async () => {
      tab.acceptDialogs = true; tab.lastDialog = "";
      await tab.eval(`document.getElementById("sendEmailBtn").click()`);
      await new Promise(r => setTimeout(r, 1500));
      tab.acceptDialogs = false;
      return tab.lastDialog;
    },
    close: () => tab.close(),
  };
}

/**
 * Today's queue, built ONCE and reused (2026-12-17): one build is ~5 s of CPU over a full MCP pull, and the page asked
 * for it after every merchant a send decided (and from every open tab). The hub's one thread stayed busy, its Chrome
 * attach missed its 20 s window, and two moves and a walk were NOT SENT ("Could not attach to the debug Chrome").
 * The cache is dropped whenever an input changes in this process (a new pull or index run, a probe, a send, a re-check,
 * a re-read — every place that drops the coverage cache drops this one) and after FQ_QUEUE_CACHE_MS at most, so the
 * time rules (72h, 30 days) and other operators' files still move it. An explicit `now` (tests) always builds fresh.
 */
const FQ_QUEUE_CACHE_MS = Number(process.env.FIX_QUEUE_CACHE_MS) || 30_000;
let fqQueueCache: { keys: unknown[]; at: number; q: FixQueue } | null = null;
export function dropFixQueueCache(): void { fqQueueCache = null; }
/** Is this run one of the two Blocked pulls? Then Today shows its Blocked cards (they are the point of the pull). */
export const isBlockedPull = (result: ParsedResult): boolean =>
  Object.values(BLOCKED_STATE_PULL).some(k => LIVE_DATASETS[k]?.label === String(result.datasetLabel ?? ""));
/** The "Who Fixes It" tab: one row per error · who, written even when empty (§8). */
function appendWhoFixesSheet(wb: XLSX.WorkBook, rows: WhoRow[]): void {
  const aoa = whoFixesAoa(rows);
  if (!rows.length) aoa.push(["(no failed step with an error in this run)", "", 0, 0, "", "", "", "", "", ""]);
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws["!cols"] = [{ wch: 44 }, { wch: 80 }, { wch: 10 }, { wch: 9 }, { wch: 30 }, { wch: 34 }, { wch: 60 }, { wch: 80 }, { wch: 30 }, { wch: 42 }];
  addAutoFilter(ws);
  XLSX.utils.book_append_sheet(wb, ws, "Who Fixes It");
}

/** Every error in the run, who fixes it and what help is needed (who-fixes.ts, 2026-12-24) — the export tab and
 *  GET /mcp/who-fixes. "On Today" = a card the operator can send now (walk next · manual · move · readiness · retest). */
// Its own file: escalations.json is fix-verify's "escalate" record (a different thing — the DONE check's list).
const ADO_ESCALATIONS_FILE = joinPath(DATA_DIR, "escalations-ado.json");
const esReviews: ReviewStore = new Map();
const esReviewed = new Map<string, EscalationDraft[]>();
/** Drafts for the loaded pull's Engineering errors, against what was already sent. */
function escDrafts(): EscalationDraft[] {
  if (!lastParsed || !piResults) return [];
  const read = new Set(piResults.map(r => r.adID.toLowerCase()));
  return escalationDrafts(whoFixesFor(lastParsed, piResults), loadAdoEscalations(ADO_ESCALATIONS_FILE), read, lastParsed.population || "(population unstated)");
}

export function whoFixesFor(result: ParsedResult, pi: PiRow[] | null): WhoRow[] {
  if (!pi) return [];
  const q = buildFixQueue(result, pi);
  const lc = (a: string) => a.toLowerCase();
  // "On Today" = a card that can clear an ERROR. A Step Matrix card (a MISSING step) and a test re-run do not, so they
  // never move an error to YOU (2026-12-24 live: 2,257 Matrix cards turned every error, the ours shard one too, into YOU).
  const onToday = new Set<string>([...q.walk.filter(w => w.next).map(w => lc(w.adID)),
    // The weekly JS Unknown retrigger fixes no error of its own (2026-12-30): it never makes an error row "on Today".
    ...q.manual.filter(m => !isMatrixAction(m.action) && m.action !== "jsu_weekly").map(m => lc(m.adID)),
    ...q.move.map(m => lc(m.adID)), ...q.readiness.filter(r => !r.held).map(r => lc(r.adID))]);
  const stateOf = new Map(dedupeByAdId(result.allRows, result.adIdKey).map(r => [lc(cellVal(r, result.adIdKey)), cellVal(r, result.statusKey)]));
  // A merchant-side BLOCKED merchant is listed only on Merchant-Side Ingestion (§2): one counted row here, never its adIDs.
  const blocked = pi.filter(r => isMerchantBlocked(r));
  const rows = whoFixesIt(pi.filter(r => !isMerchantBlocked(r)), { stateOf: a => stateOf.get(lc(a)) ?? "", platformOf: a => platformOf(a), onToday });
  if (blocked.length) rows.push({ who: "merchant", whoLabel: "MERCHANT — merchant-side blocked", contact: "the merchant",
    help: `${blocked.length} merchant${blocked.length === 1 ? "" : "s"} blocked on the merchant's side — listed with each reason on Merchant-Side Ingestion (not here, §2)`,
    signature: "(merchant-side blocked — see Merchant-Side Ingestion)", sample: "", steps: [], merchants: blocked.length, onToday: 0, byState: {}, adIDs: [],
    verdict: "Merchant", kind: "merchant_side" });
  return rows;
}

export function buildFixQueue(result: ParsedResult, pi: PiRow[] | null, now?: Date): FixQueue {
  if (now) return buildFixQueueFresh(result, pi, now);
  const keys = [result, pi, bomWhProbes, bomWhProbesFor, wsProbes, wsProbesFor, storefrontProbes, storefrontProbesFor, safetyProbes, jsuProbes, jsuProbesFor, piBomResults];
  const c = fqQueueCache;
  if (c && Date.now() - c.at < FQ_QUEUE_CACHE_MS && c.keys.length === keys.length && c.keys.every((k, i) => k === keys[i])) return holdFailedToday(c.q);
  const q = buildFixQueueFresh(result, pi, new Date());
  fqQueueCache = { keys, at: Date.now(), q };
  return holdFailedToday(q);
}

/** Today's failed sends stay off the action lists until tomorrow (failedTodayKeys, 2026-12-29). Applied on every read, after
 *  the cache, so a send that just failed leaves the card at once. Counted and said on Today (manualStateNote). */
function holdFailedToday(q: FixQueue): FixQueue {
  const held = failedTodayKeys([fqRun, ...fqRunsPast], fqMoves);
  if (!held.size) return q;
  const has = (adID: string, key: string | undefined) => !!key && held.has(`${adID.toLowerCase()}|${key}`);
  const walk = q.walk.filter(w => !(w.next && has(w.adID, w.next.key)));
  const manual = q.manual.filter(m => !has(m.adID, m.key));
  const move = q.move.filter(m => !has(m.adID, `move:${m.target}`));
  const n = (q.walk.length - walk.length) + (q.manual.length - manual.length) + (q.move.length - move.length);
  if (!n) return q;
  const note = `${n} send${n === 1 ? "" : "s"} that failed today held off the cards until tomorrow (they are on Needs your review) — no resend today.`;
  return { ...q, walk, manual, move, failedTodayHeld: n, manualStateNote: [q.manualStateNote, note].filter(Boolean).join(" ") };
}

function buildFixQueueFresh(result: ParsedResult, pi: PiRow[] | null, now = new Date()): FixQueue {
  const { adIdKey, statusKey } = result;
  const day = now.toISOString().slice(0, 10);
  const stateOf = new Map(dedupeByAdId(result.allRows, adIdKey).map(r => [cellVal(r, adIdKey), cellVal(r, statusKey)]));
  const history = retriggerHistory(now.getTime());
  const fired = milvusFiredToday(now);
  // A step MISSING for (nearly) the whole fleet is a stale expectation (§4b), never a walk step.
  const fleetWide = walkFleetWide(pi ?? []);

  const upOf = storefrontUpOf(result);
  const checks = storeChecksOf(result);
  // Only the states Today retriggers in (isTodayWalkState, 2026-12-17: no walk / chain for Waitlisted and the rest of P5).
  const walkAll: FixWalkRow[] = (pi ?? []).filter(r => isTodayWalkState(stateOf.get(r.adID) ?? "")).map(r => {
    const state = stateOf.get(r.adID) ?? "";
    const plan = walkPlanFor(r, state, fleetWide, history, fired, upOf(r.adID));
    const band = statePriority(state);
    const stop = noKeyStop(plan, state);
    const ck = checks.get(r.adID);
    // A ≥12-topic row this session's store check answered: kept on the row (the board's "store" card reads it).
    const storeCheck: StoreCheckRow | undefined = ck && (stop?.code === STORE_SUSPECT_STOP || (plan.afterLead ?? plan.next)?.action === "register_webhooks")
      ? { adID: r.adID, verdict: ck.verdict, reason: ck.reason, probedAt: ck.probedAt } : undefined;
    // An unread payload the portal ANSWERED as absent: "All Advertiser Configs" first (ops, 2026-12-15) —
    // never on a merchant-side block, and only while CosmosDBOnboarding was never triggered.
    let configs: FixWalkRow["configs"], stopOut = stop;
    if (stop?.code === "unread") {
      const a = payloadAnswerOfRow(r);
      const h = walkHistoryOf(r, history, CONFIGS_KEY);
      const held = a.kind !== "absent" ? "" : merchantBlockedReason(r) ? `merchant-side: ${merchantBlockedReason(r)}`
        : h === "triggered" ? `${CONFIGS_KEY} was already triggered — one shot; a person decides`
        : h === "unknown" ? `${CONFIGS_KEY} trigger history unread (Discussion) — UNKNOWN` : "";
      const base = a.kind === "absent" ? { ...stop, why: `Onboarding payload missing — ${a.why}` } : stop;
      if (a.kind === "absent" && !held) { configs = { key: CONFIGS_KEY, why: `${a.why} — run ${CONFIGS_LABEL} by hand on the Advertiser Onboarding page (Status + Batch) so the payload appears` }; stopOut = base; }
      else if (a.kind === "absent") stopOut = { ...base, why: `${base.why} · ${CONFIGS_LABEL} not offered: ${held}` };
    }
    return {
      adID: r.adID, platform: platformOf(r.adID), state, band: band.pri === null ? "Unknown" : `P${band.pri}`,
      next: plan.next, ...(plan.afterLead ? { afterLead: plan.afterLead } : {}), stop: stopOut,
      ordered: plan.ordered.map(o => ({ group: o.group, step: o.step, kind: o.kind })),
      // Steps ops is still investigating (fix-coverage.ts INVESTIGATING) are not routed anywhere yet.
      // Steps ops is investigating, and enrichment below P1 (by design), are never escalated.
      outside: outsideSteps(plan, state),
      ...(storeCheck ? { storeCheck } : {}), ...(configs ? { configs } : {}),
      ...(stopOut?.code === "failed_needs_human" ? { failed: failedOf(r, plan.ordered[0]?.step ?? plan.outside.find(o => o.kind === "failed")?.step ?? "") } : {}),
      // One missing step: its own one-step card. Two or more: the chain (ops, 2026-12-16 21:22).
      ...((plan.next || plan.stop?.code === "awaiting_result") && !merchantBlockedReason(r) && chainOpenSteps(plan) >= CHAIN_MIN_STEPS && chainStepsFor(plan, state).length ? { chainSteps: chainStepsFor(plan, state) } : {}),
    };
  }).filter(w => w.stop?.code !== "done");
  // 2026-12-11 review: 45 of 53 walk rows were "enrichment by design" stops — nothing to do, so not a row.
  const walkByDesign = walkAll.filter(w => w.stop?.code === "enrichment_by_design").length;
  const walk = walkAll.filter(w => w.stop?.code !== "enrichment_by_design")
    // Fireable first (batch, then VectorIndex), then stops; band, then adID.
    .sort((a, b) => (a.next ? (a.next.approval === "batch" ? 0 : 1) : 2) - (b.next ? (b.next.approval === "batch" ? 0 : 1) : 2)
      || a.band.localeCompare(b.band) || a.adID.localeCompare(b.adID));

  // ── ① readiness retriggers: Brand Voice missing · Safety Check Not Run (2026-12-11 review) ──
  // Same states the walk works (live P1–P3 + Bug Fixing, P5 when ticked), never Blocked, never merchant-side.
  // The dry run lists; fix-readiness.ts re-decides every item on a fresh Readiness read before the POST.
  const readiness: FixReadinessRow[] = [];
  const clientConfig: FixQueue["clientConfig"] = [];
  let rdMerchantSide = 0, rdUnread = 0, rdWaitlisted = 0;
  {
    const piByAd = new Map((pi ?? []).map(r => [r.adID, r]));
    const bvMissing = new Set(result.brandVoiceMissing.map(r => cellVal(r, adIdKey)));
    const ccMissing = new Set(result.clientConfigMissing.map(r => cellVal(r, adIdKey)));
    for (const row of dedupeByAdId(result.allRows, adIdKey)) {
      const ad = cellVal(row, adIdKey), state = cellVal(row, statusKey);
      const band = statePriority(state);
      if (!ad || !isTodayWalkState(state)) continue;   // the walk's states (2026-12-17) — never Waitlisted / Blocked / unknown
      const wants: [ReadinessAction, string][] = [];
      const read = readinessReadOf(result, row);
      // Waitlisted: Brand Voice / Client Config set themselves on the move to Processing (2026-12-29) — no card, counted.
      const wl = isWaitlistedState(state);
      if (wl && (bvMissing.has(ad) || ccMissing.has(ad))) rdWaitlisted++;
      if (bvMissing.has(ad) && !wl) wants.push(["retrigger_brand_voice", "Brand Voice not enabled (Readiness)"]);
      if (result.safetyKey && read && safetyRunState(safetyStatusOf(result, row), true) === "not_run")
        wants.push(["retrigger_safety", "Safety Check: Not Run"]);
      const cc = ccMissing.has(ad) && !wl;
      if (!wants.length && !cc) continue;
      const p = piByAd.get(ad);
      if (p && isMerchantBlocked(p)) { rdMerchantSide++; continue; }
      if (!read) { rdUnread++; continue; }
      if (cc) clientConfig.push({ adID: ad, platform: platformOf(ad), state, band: band.pri === null ? "Unknown" : `P${band.pri}` });
      for (const [action, why] of wants) {
        const tried = history.forAction(ad, READINESS_LEDGER[action]);
        // The send's own portal_disagrees rule (readinessGate), applied when the card is built: the brandVoiceConfig step
        // already SUCCEEDED, so a retrigger is refused every time — it was offered daily and always refused (2026-12-17).
        const bvStepOk = action === "retrigger_brand_voice"
          && (p?.allSteps ?? []).some(st => /brand\s*voice/i.test(st.stepName) && st.success === true);
        const w = walk.find(x => x.adID === ad);
        const bvOnWalk = action === "retrigger_brand_voice" && (w?.next?.key === "BrandVoiceConfig" || (w?.chainSteps ?? []).includes("BrandVoiceConfig"));
        const bvStepTried = action === "retrigger_brand_voice" ? history.forAction(ad, "onboarding:BrandVoiceConfig") : { count: 0, last: "" };
        const held = bvOnWalk ? "" : tried.count && readinessAwaiting(tried.last)
          ? `retriggered ${tried.last || "(time unknown)"} — its result is not in yet; offered again after ${RESULT_WAIT_HOURS}h`
          : bvStepOk ? "portal disagrees — the brandVoiceConfig step succeeded but Readiness says not enabled; check by hand (a retrigger is refused)"
          : bvStepTried.count && readinessAwaiting(bvStepTried.last) ? `the Brand Voice Config step was sent ${bvStepTried.last.slice(0, 16)} — its result is not in yet` : "";
        // Brand Voice Config is the walk's next step / on its chain: the walk sends it — not this card too.
        if (bvOnWalk) continue;
        readiness.push({ adID: ad, platform: platformOf(ad), state, band: band.pri === null ? "Unknown" : `P${band.pri}`,
          action, key: READINESS_KEY[action], why, ...(held ? { held } : {}) });
      }
    }
    readiness.sort((a, b) => Number(!!a.held) - Number(!!b.held) || a.band.localeCompare(b.band) || a.adID.localeCompare(b.adID));
  }
  const readinessNote = [rdMerchantSide ? `${rdMerchantSide} merchant-side blocked (theirs to fix) not listed` : "",
    rdUnread ? `${rdUnread} with readiness unread — UNKNOWN, not listed` : "",
    rdWaitlisted ? `${rdWaitlisted} Waitlisted with Brand Voice / Client Config off — not listed: set automatically when moved to Processing` : ""].filter(Boolean).join(" · ");

  // ── Move (bulk-status-change): only rows a sheet already says MOVE for ──
  const move: FixMoveRow[] = [];
  for (const x of safetyBlockRows(result).rows)
    if (x.action === "move_processing" || x.action === "move_processing_confirm")
      move.push({ adID: x.adID, from: "Blocked on Safety", target: "Processing", source: "Blocked on Safety - Action",
        reason: `Blocked on Safety review ${day}: safe + Cosmos Onboarded + Eligible — re-onboard`,
        confirm: x.action === "move_processing_confirm", why: x.why });
  for (const x of merchantBlockRows(result).rows)
    if (x.action === "move_processing" || x.action === "move_processing_confirm")
      move.push({ adID: x.adID, from: "Blocked on Merchant", target: "Processing", source: "Blocked on Merchant - Action",
        reason: `Blocked on Merchant review ${day}: JS enabled, no block reason on record — re-onboard`,
        confirm: x.action === "move_processing_confirm", why: x.why });
  const jsu = jsuProbesFor === result ? jsuProbes : null;
  for (const [adID, p] of jsu ?? [])
    if (p.verdict === "INACCESSIBLE")
      move.push({ adID, from: stateOf.get(adID) ?? "", target: "Store Unavailable", source: "JS Unknown",
        reason: `Storefront not accessible — browser confirmed ${String(p.probedAt || day).slice(0, 10)} (JS Unknown check)`,
        confirm: false, why: p.reason });
  const bwh = bomWhProbesFor === result ? bomWhProbes : null;
  const piByAdW = new Map((pi ?? []).map(r => [r.adID, r]));
  for (const [adID, p] of bwh ?? []) {
    if (p.verdict !== "INACCESSIBLE" || move.some(m => m.adID === adID && m.target === "Store Unavailable")) continue;
    const st = stateOf.get(adID) ?? "", wk = webhookStoreKind(piByAdW.get(adID));
    // Opened only as a failed-step store (2026-12-17)? The failed-step loop below routes it, with its own label.
    { const pw = piByAdW.get(adID); if (!isBlockedState(st) && !wk && (pw ? walkWebhookTopics(pw) ?? 0 : 0) < WEBHOOK_STORE_SUSPECT_TOPICS) continue; }
    // A live merchant probed for a webhook 404 / token-unavailable answer (2026-12-16) keeps the label the
    // index run's storefront check gives it, so the move reads the same whichever check found it.
    move.push({ adID, from: st, target: "Store Unavailable",
      source: isBlockedState(st) ? "Blocked on Merchant - Webhook" : wk ? "Store Unavailable (Confirmed)" : "Webhook - 12+ topics missing",
      reason: `Storefront not accessible — browser confirmed ${String(p.probedAt || day).slice(0, 10)} (${!isBlockedState(st) && wk ? `webhook: ${wk}` : "webhooks not registered"})`,
      confirm: false, why: p.reason });
  }
  const sfp = storefrontProbesFor === result ? storefrontProbes : null;
  for (const r of pi ?? []) {
    const kind = storefrontProbeKind(r), p = sfp?.get(r.adID);
    if (kind && p?.verdict === "INACCESSIBLE" && !move.some(m => m.adID === r.adID && m.target === "Store Unavailable"))
      move.push({ adID: r.adID, from: stateOf.get(r.adID) ?? "", target: "Store Unavailable", source: "Store Unavailable (Confirmed)",
        reason: `Storefront not accessible — browser confirmed ${String(p.probedAt || day).slice(0, 10)} (${kind})`,
        confirm: false, why: p.reason });
  }

  // Pending → Waitlisted (2026-12-15, ops): Readiness all green + "Advertiser eligibility check: InProgress".
  // Product Index Skipped does not hold it — moved now, on its own flagged card. A merchant already
  // offered another move (e.g. Store Unavailable) is not offered this one.
  {
    const piByAd = new Map((pi ?? []).map(r => [r.adID.toLowerCase(), r]));
    for (const row of dedupeByAdId(result.allRows, adIdKey)) {
      const ad = cellVal(row, adIdKey), state = cellVal(row, statusKey);
      if (!ad || !isWaitlistFrom(state) || move.some(m => m.adID === ad)) continue;
      const pr = piByAd.get(ad.toLowerCase());
      const d = waitlistFor(result, row, state, pr, fleetWide, history);
      if (d.move) move.push({ adID: ad, from: state, target: WAITLIST_TARGET, source: d.source,
        reason: waitlistReason(d.source, day), confirm: false, why: d.why });
    }
  }

  // ── 2026-12-15 manual rules (fix-manual-rules.ts) — moves ──
  const rowByAdAll = new Map(dedupeByAdId(result.allRows, adIdKey).map(r => [cellVal(r, adIdKey), r]));
  const notices: FixNoticeRow[] = [];
  // Real Unsafe (§7e): uninstalled → off the lists · Blocked on Merchant + JS enabled or disabled → Blocked on
  // Safety (it outranks a MOVE to Processing for the same merchant) · JS blank → a person reviews.
  // Pending (2026-12-16, ops): an uninstall + reinstall, not an ATS review — Unsafe with no override is moved
  // whatever the JS flag, and NOTHING is sent to the merchant: no retrigger, readiness or manual write. A Cosmos
  // "Onboarded" record there is the one from before the reinstall: it clears nothing (a full re-onboarding is due).
  // Processing · Merchant Testing · Waitlisted · Bug Fixing: nothing is sent either; the move is offered unticked.
  const unsafeToBos = new Set<string>();
  const ruRep = realUnsafeRows(result);
  for (const x of [...ruRep.real, ...ruRep.cosmosOnboarded.filter(c => isPendingState(c.state))]) {
    const js = portalJsFlag(rowByAdAll.get(x.adID));
    const todo = realUnsafeTodo(x.state, js);
    if (todo === "drop") continue;
    if (todo === "move_bos" || todo === "review_move_bos") {
      unsafeToBos.add(x.adID);
      for (let i = move.length - 1; i >= 0; i--) if (move[i].adID === x.adID && (move[i].target === "Processing" || move[i].target === WAITLIST_TARGET)) move.splice(i, 1);
      const old = x.kind === "cosmos_onboarded" ? ", Cosmos still Onboarded from before the reinstall (full re-onboarding needed)" : "";
      if (todo === "review_move_bos") {
        move.push({ adID: x.adID, from: x.state, target: "Blocked on Safety", source: REAL_UNSAFE_REVIEW,
          reason: `Real Unsafe review ${day}: safety check Unsafe, no ATS override, in ${x.state} — Blocked on Safety`,
          confirm: true, why: `Unsafe (${x.safetyStatus || "?"}) with no ATS override, sitting in ${x.state} — nothing is sent; tick it after your review` });
        continue;
      }
      const jsText = js === "true" ? "JS enabled" : js === "false" ? "JS disabled" : "JS not read (not needed in Pending)";
      move.push({ adID: x.adID, from: x.state, target: "Blocked on Safety", source: "Real Unsafe",
        reason: `Real Unsafe review ${day}: safety check Unsafe, no ATS override${old}, ${jsText} — Blocked on Safety`,
        confirm: false, why: `Unsafe (${x.safetyStatus || "?"}) with no ATS override${old}, sitting in ${x.state} with ${jsText}` });
    } else notices.push({ adID: x.adID, card: "real_unsafe_review",
      text: `${x.state || "(blank)"} · Unsafe, no ATS override · ${todo === "review_js_unknown" ? "IsJSEnabled blank — UNKNOWN, never assumed" : "no rule for this state"}` });
  }
  // A merchant moving to Blocked on Safety gets no send of any kind (the walk and readiness lanes were built above).
  if (unsafeToBos.size) {
    for (let i = walk.length - 1; i >= 0; i--) if (unsafeToBos.has(walk[i].adID)) walk.splice(i, 1);
    for (let i = readiness.length - 1; i >= 0; i--) if (unsafeToBos.has(readiness[i].adID)) readiness.splice(i, 1);
  }
  // Merchant-Side (§1): a DETERMINED merchant-side blocker outside the two Blocked states → Blocked on
  // Merchant. Store-existence kinds belong to the storefront probe (Store Unavailable), never here.
  for (const r of pi ?? []) {
    const state = stateOf.get(r.adID) ?? "";
    if (move.some(m => m.adID === r.adID)) continue;
    const mb = merchantIngestBlocker(r);
    const mv = merchantSideMove(state, mb, !!storefrontProbeKind(r), statePriority(state).pri);
    if (mv && mb) move.push({ adID: r.adID, from: state, target: "Blocked on Merchant", source: "Merchant-Side",
      reason: `Merchant-Side review ${day}: a merchant-side ingestion blocker — the merchant must act before onboarding can go on`, confirm: mv.confirm, why: mv.why });
  }

  // Failed step by its error (2026-12-16, ops): merchant-side → Blocked on Merchant (reviewed here, like every move) ·
  // ours → escalate by owner (Shopify → Nada Kamel, WooCommerce → Richie Piyasirisilp, enrichment → the Enrichment
  // team) · the shop may be gone → check the storefront · no text / JSON / unnamed cause → a person reads it.
  // Unclassified wording keeps its rule: one Metadata Update, then the platform owner.
  // Triggered before, then FAILED (ops, 2026-12-16): no retry, no automated move — a person reads it (Needs your review).
  const piOf = new Map((pi ?? []).map(r => [r.adID, r]));
  const failedStore: string[] = [];
  const sfpF = storefrontProbesFor === result ? storefrontProbes : null;
  const storeProbe = (adID: string) => [bwh?.get(adID), storeChecksOf(result).get(adID), sfpF?.get(adID)].filter((x): x is StorefrontProbe => !!x)
    .sort((a, b) => String(b.probedAt).localeCompare(String(a.probedAt)))[0];
  for (const w of walk) {
    if (!w.failed) continue;
    const f = w.failed;
    const todo = failedStepTodo(w.state, f.side, f.label, statePriority(w.state).pri);
    const what = `${f.step} FAILED — ${f.label}${f.error ? `: ${f.error.slice(0, 160)}` : ""}`;
    const fKey = stepKeyOfName(f.step), pr = piOf.get(w.adID);
    // Triggered before (hub ledger or the Discussion) and FAILED now: Needs your review — no retry, no move (ops, 2026-12-16).
    const wh = todo.kind !== "none" && fKey && pr ? walkHistoryOf(pr, history, fKey) : "never";
    // …except a shop-may-be-gone error (2026-12-28, ops, ev0tcu-in): the retrigger revealed it; the browser decides the move,
    // and that route never retries anything.
    if (pr && f.side !== "store" && (wh === "triggered" || wh === "recent" || wh === "repeated")) {
      const h = history.forStep(w.adID, fKey);
      const disc = (pr.manualTriggers ?? []).filter(m => m.step === fKey).map(m => m.at);
      const last = [h.last, ...disc].filter(x => Number.isFinite(Date.parse(x))).sort().pop() ?? "";
      notices.push({ adID: w.adID, card: "retriggered_failed",
        text: `${w.state || "(state blank)"} · ${what} · triggered before${last ? ` (last ${last.slice(0, 10)})` : ""}` });
      continue;
    }
    if (todo.kind === "move") {
      if (!move.some(m => m.adID === w.adID)) move.push({ adID: w.adID, from: w.state, target: "Blocked on Merchant", source: FAILED_MS_SOURCE,
        reason: `Failed step review ${day}: ${f.step} failed for a merchant-side reason — the merchant must act before onboarding can go on`,
        confirm: todo.confirm, why: `${what}${todo.confirm ? " — a LIVE merchant: confirm first" : ""}` });
    } else if (todo.kind === "notice" && todo.card === "failed_store") {
      // The shop may be gone (2026-12-17, item 7): the browser decides — DOWN ⇒ a reviewed Store Unavailable move.
      failedStore.push(w.adID);
      const rt = failedStoreRoute(storeProbe(w.adID), f.error ?? "");
      if (rt.kind === "move_bom") {
        // UP, but its store data cannot be read (2026-12-28, ops): Blocked on Merchant — a LIVE merchant starts unticked.
        const mv = merchantSideMove(w.state, { kind: "failed_step", label: f.label, determined: true }, false, statePriority(w.state).pri);
        if (mv && !move.some(m => m.adID === w.adID))
          move.push({ adID: w.adID, from: w.state, target: "Blocked on Merchant", source: FAILED_STORE_SOURCE,
            reason: `Failed step review ${day}: ${f.step} — the storefront is up but its store data could not be retrieved; the merchant must act`,
            confirm: mv.confirm, why: `${what} · ${rt.why}${mv.confirm ? " — a LIVE merchant: confirm first" : ""}` });
        else if (!mv) notices.push({ adID: w.adID, card: "failed_store_up", text: `${w.state || "(state blank)"} · ${what} · ${rt.why}` });
      } else if (rt.kind === "move") {
        if (!move.some(m => m.adID === w.adID && m.target === "Store Unavailable"))
          move.push({ adID: w.adID, from: w.state, target: "Store Unavailable", source: FAILED_STORE_SOURCE,
            reason: `Storefront not accessible — browser confirmed ${rt.at || day} (failed step: ${f.step} — ${f.label})`, confirm: false, why: `${what} · ${rt.why}` });
      } else notices.push({ adID: w.adID, card: rt.card, text: `${w.state || "(state blank)"} · ${what} · ${rt.note}` });
    } else if (todo.kind === "notice") {
      const own = todo.card === "failed_ours" ? (() => { const o = escalationOwner(w.platform, isEnrichmentSide(f.step)); return ` → ${o.owner} (${o.team})`; })() : "";
      notices.push({ adID: w.adID, card: todo.card, text: `${w.state || "(state blank)"} · ${what}${own}` });
    }
  }

  // One merchant, one move: a browser-confirmed DOWN storefront outranks a text-rule MOVE to
  // Processing (§7B — the browser is the finding; re-onboarding a dead store is never offered).
  for (const su of move.filter(m => m.target === "Store Unavailable")) {
    const i = move.findIndex(m => m.adID === su.adID && m.target === "Processing");
    if (i >= 0) { su.why = `${su.why} · supersedes MOVE to Processing (${move[i].source})`; move.splice(i, 1); }
  }

  // ── Pre-onboarding (pre-onboarding-check job): the Blocked on Safety sheet's PRE-ONBOARDING rows ──
  // SitescrapeFailed is not one of them any more (ops, 2026-12-15): its answer is the safety re-run (⑦).
  const preOnboarding: FixPreRow[] = safetyBlockRows(result).rows
    .filter(x => x.action === "pre_onboarding" && !SITESCRAPE_RE.test(x.safety.trim()))
    .map(x => ({ adID: x.adID, safety: x.safety, why: x.why, confirmed: !/UNCONFIRMED|neither confirms/i.test(x.why) }));

  // ── Ready for Merchant → the off-waitlist email (🔎 Ready for Merchant tab) ──
  const readyForMerchant = [...stateOf].filter(([, s]) => /^ready\s*for\s*merchant$/i.test(s.trim())).map(([a]) => a).sort();

  // ── ⑥ Re-run test: the export's Test issue (a test that RAN and failed), with the Bug Fixing
  //    Worklist's own verdict (bugFixVerdicts → bugFixAction) — never a second test rule. ──
  const retest: FixRetestRow[] = [];
  let retestBlocked = 0;
  let retestNoAction = 0;
  // FIX CONFIG whose only not-green signal is Enrichment, with an Enrichment retrigger already on record: the
  // retrigger did not clear it, so it goes to the Enrichment team (ops, 2026-12-15) — not a FIX CONFIG card that
  // asks for a retrigger the walk has no gap to send (2026-12-16). Both Bug Fixing paths below read it.
  const bugEnrichEscalate: FixAfterRetryRow[] = [];
  // Bug Fixing RE-RUN TEST (2026-12-16, ops: "retrigger the test and move it to Needs your review"): a review card
  // that fills the portal's Onboarding Trigger Tests form — once; then it waits for a newer test result.
  const rerunTests: { adID: string; why: string }[] = [];
  const enrichAfterRetry = (x: { adID: string; pr?: PiRow; v: { action: string }; inp: { notGreen: string } }): boolean => {
    if (bugEnrichEscalate.some(e => e.adID === x.adID)) return true;
    if (!/^FIX CONFIG/.test(x.v.action) || !/^Enrichment \S+$/.test(x.inp.notGreen)) return false;
    const last = lastEnrichmentTrigger(x.pr, history);
    if (!last) return false;
    const why = `${stateOf.get(x.adID) || "(state blank)"} · test failed, ${x.inp.notGreen} after an Enrichment retrigger on ${last.slice(0, 10)}`;
    bugEnrichEscalate.push({ adID: x.adID, platform: platformOf(x.adID), step: "Enrichment", why });
    notices.push({ adID: x.adID, card: "enrich_escalate", text: why });
    return true;
  };
  if (pi) {
    const snap = loadedIssueSnap(result, pi);
    const testIds = new Set(Object.entries(snap.issues).filter(([, k]) => k.includes("Test|failed")).map(([a]) => a));
    if (testIds.size) {
      const rowByAd = new Map(dedupeByAdId(result.allRows, adIdKey).filter(r => testIds.has(cellVal(r, adIdKey))).map(r => [cellVal(r, adIdKey), r]));
      const ms = missingStepRows(result, pi, history, guardConfig().stepCooldownHours, msPrioritiesOf(result));
      for (const x of bugFixVerdicts(result, pi, ms, rowByAd)) {
        // 2026-12-11 review: a Blocked merchant's answer is its '… - Action' sheet (② / ③ or stay) — never
        // a test verdict. Listing them here read "MOVE to Blocked on Merchant" for 46 merchants ALREADY there.
        if (isBlockedState(stateOf.get(x.adID) ?? "")) { retestBlocked++; continue; }
        // NO ACTION (publish 0%, 2026-12-29): decided — off every card, counted.
        if (/^NO ACTION/.test(x.v.action)) { retestNoAction++; continue; }
        if (enrichAfterRetry(x)) continue;
        // RE-RUN TEST in any state but Blocked (2026-12-17, item 5 — was Bug Fixing only): the Trigger Tests card.
        if (/^RE-RUN TEST/.test(x.v.action)) rerunTests.push({ adID: x.adID, why: x.v.why });
        retest.push({ adID: x.adID, platform: platformOf(x.adID), state: stateOf.get(x.adID) ?? "",
          action: x.v.action, why: x.v.why, target: x.v.target, freshness: x.v.freshness });
      }
    }
  }

  // ── ⑦ Manual writes (2026-12-15) ──
  const manual: FixManualRow[] = [];
  let safetyRerunHidden = 0;
  const bandOf = (st: string) => { const b = statePriority(st); return b.pri === null ? "Unknown" : `P${b.pri}`; };
  const testTriggerWaiting: string[] = [];
  const piTest = new Map((pi ?? []).map(r => [r.adID, r]));
  const rerunTest = (adID: string, why: string) => {
    if (manual.some(m => m.adID === adID && m.action === "rerun_test") || testTriggerWaiting.includes(adID)) return;
    const due = rerunTestDue(history.forAction(adID, MANUAL_LEDGER.rerun_test).last, piTest.get(adID)?.testFinishedAt ?? "", now.getTime());
    if (!due.due) { testTriggerWaiting.push(adID); return; }
    const state = stateOf.get(adID) ?? "";
    manual.push({ adID, platform: platformOf(adID), state, band: bandOf(state), action: "rerun_test", key: MANUAL_KEY.rerun_test, why: `RE-RUN TEST — ${why}` });
  };
  for (const x of rerunTests) rerunTest(x.adID, x.why);
  // FIRST TEST (2026-12-17): Green - Test Not Run, tier 1 (every signal green, no verdict, JS not off, enrichment tabs
  // agree) → the same Trigger Tests page. Never Blocked / Bug Fixing; tier 2 / 3 stay on the export.
  for (const g of greenTestNotRun(result, pi)) {
    if (g.tier !== 1) continue;
    if (manual.some(m => m.adID === g.adID && (m.action === "rerun_test" || m.action === "first_test"))) continue;
    const t = piTest.get(g.adID);
    const gate = firstTestGate(g.state, t?.testStatus, history.forAction(g.adID, MANUAL_LEDGER.first_test).last, t?.testFinishedAt ?? "", now.getTime());
    if (gate.code !== "ok") continue;   // waiting / tested / moved / UNKNOWN state: no card
    manual.push({ adID: g.adID, platform: g.platform, state: g.state, band: bandOf(g.state), action: "first_test", key: MANUAL_KEY.first_test,
      why: `FIRST TEST — ${g.why} (${g.greenBasis})` });
  }
  // The safety re-run (2026-12-15: SitescrapeFailed · 2026-12-17: every re-run answer of the Blocked on Safety sheet —
  // Closed* found UP, Inconclusive, SkipNoProducts with products, Not Run). bosRerunReason reads the sheet's action.
  for (const x of safetyBlockRows(result).rows) {
    const reason = bosRerunReason(x.safety, x.action);
    if (!reason) continue;
    const last = history.forAction(x.adID, MANUAL_LEDGER.rerun_safety_bos).last;
    const d = bosSafetyRerunDue("Blocked on Safety", x.safety, last, now.getTime(), x.safetyCheckAt);
    if (!d.due) { safetyRerunHidden++; continue; }
    manual.push({ adID: x.adID, platform: platformOf(x.adID), state: "Blocked on Safety", band: bandOf("Blocked on Safety"),
      action: "rerun_safety_bos", key: MANUAL_KEY.rerun_safety_bos, why: reason === "SitescrapeFailed" ? d.why : `${x.why} · ${d.why}` });
  }
  // Password-protected storefronts (2026-12-28, ops: "for the password protected sites, we need trigger the safety check on
  // every 2 weeks"): a password page is a store not launched yet, not a closed one — never a Store Unavailable move. The safety
  // check is re-run every PASSWORD_SAFETY_DAYS (from the later of our safety re-run and the portal's SafetyCheckAt).
  const pwSafety = { found: 0, hidden: 0, note: "" };
  {
    const safetyAtOf = new Map(dedupeByAdId(result.allRows, adIdKey).map(r => [cellVal(r, adIdKey), rawCol(r, "SafetyCheckAt") ?? ""]));
    const pwIds: string[] = [];
    for (let i = move.length - 1; i >= 0; i--)
      if (move[i].target === "Store Unavailable" && isPasswordProtected(move[i].why)) { pwIds.unshift(move[i].adID); move.splice(i, 1); }
    for (const ad of [...new Set(pwIds)]) {
      pwSafety.found++;
      const state = stateOf.get(ad) ?? "";
      if (isBlockedOnSafety(state) || manual.some(m => m.adID === ad && m.action === "rerun_safety_bos")) continue;   // the Blocked on Safety card owns it
      const d = passwordSafetyDue(history.forAction(ad, MANUAL_LEDGER.password_safety).last, safetyAtOf.get(ad) ?? "", now.getTime());
      if (!d.due) { pwSafety.hidden++; continue; }
      manual.push({ adID: ad, platform: platformOf(ad), state, band: bandOf(state), action: "password_safety", key: MANUAL_KEY.password_safety,
        why: `Password protected (browser) · ${d.why}` });
    }
    if (pwSafety.found) pwSafety.note = `${pwSafety.found} storefront(s) behind a password — not moved to Store Unavailable; the safety check runs every ${PASSWORD_SAFETY_DAYS} days`
      + (pwSafety.hidden ? ` (${pwSafety.hidden} checked in the last ${PASSWORD_SAFETY_DAYS} days — hidden until due)` : "") + ".";
  }
  const piByAdQ = new Map((pi ?? []).map(r => [r.adID, r]));
  // The storefront answer for a webhook-store suspect: the index run's storefront check, the Today probe
  // ("Webhook suspects") or the store check — the newest wins (2026-12-16: the Today probe was never read
  // here, so a 404 / token merchant could only reach Today after an index run with storefronts ticked).
  const wsc = wsProbesFor === result ? wsProbes : null;
  const storeAnswer = (ad: string) => [sfp?.get(ad), bwh?.get(ad), wsc?.get(ad)].filter((x): x is StorefrontProbe => !!x)
    .sort((a, b) => String(b.probedAt).localeCompare(String(a.probedAt)))[0];
  for (const r of pi ?? []) {
    const kind = webhookStoreKind(r), p = storeAnswer(r.adID), state = stateOf.get(r.adID) ?? "";
    if (!kind || isStoreUnavailableState(state)) continue;
    // Not checked yet: listed, so the merchant is on Today before any browser look (2026-12-16, ops:
    // "make sure these appear in Today"). The check itself is the Run › Check storefronts tab.
    if (!p) { notices.push({ adID: r.adID, card: "storefront_unchecked", text: `${state || "(state blank)"} · webhook check: ${kind === "token_unavailable" ? "token temporarily unavailable" : kind === "store_gone" || kind === "shop_not_found" ? "404 Not Found" : kind} · storefront not checked yet` }); continue; }
    if (p.verdict === "INACCESSIBLE") continue;
    // A 404 reads "store_gone" (the shared ingest rule matches any 404) or "shop_not_found" (webhook-only wording).
    if ((kind === "shop_not_found" || kind === "store_gone") && p.verdict === "ACCESSIBLE" && !isBlockedState(state)) {
      const tried = history.forStep(r.adID, MANUAL_KEY.ingest_after_404);
      // Once per REFRESH_DAYS: a Product Ingestion sent in that window means a person reads the result, not another send.
      if (tried.count && tried.hoursAgo !== null && tried.hoursAgo < REFRESH_DAYS * 24) continue;
      // Triggered before and Product Ingestion FAILED now: Needs your review (the failed-step card), not another send.
      if (ingestFailedAfterTrigger(r, tried.count)) continue;
      manual.push({ adID: r.adID, platform: platformOf(r.adID), state, band: bandOf(state), action: "ingest_after_404",
        key: MANUAL_KEY.ingest_after_404, why: `Webhook check said 404 Not Found but the storefront is UP (browser ${String(p.probedAt || day).slice(0, 10)}) — run Product Ingestion, then a person reads the latest onboarding status` });
    } else notices.push({ adID: r.adID, card: kind === "token_unavailable" ? "token_store_up" : "jsu_review",
      text: `Webhook check: ${kind === "token_unavailable" ? "token temporarily unavailable" : kind} · storefront ${p.verdict === "ACCESSIBLE" ? "UP" : "unclear"}${p.reason ? ` (${p.reason})` : ""} · Onboarding tab: ${onboardingMessageOf(r) || "not read (UNKNOWN)"}` });
  }

  // ── ⑧ Person cards — read-only ──
  // JS Unknown (ops, 2026-12-15): the real site AND the onboarding message; INACCESSIBLE is the move above.
  // 2026-12-29 (ops): a JS Unknown storefront that is UP (or unclear) is reported to Nada Kamel (jsu_escalate, Record
  // escalation); its Enrichment, when NotStarted / Missing, is decided by the Discussion (jsuEnrichDecision): no trigger on
  // record ⇒ one Enrichment retrigger card · a not_live skip ⇒ no send · triggered before / unread ⇒ said on the row.
  let jsuEnrichCards = 0, jsuNotLive = 0;
  // JS Unknown, once a week (2026-12-30, ops: "Any JS Unknown case, need to run dbonboarding > Product Ingestion 1 per week to
  // see if status changes — I do not want this appeared every time" · "if still no change after retrigger then send this to Blocked
  // on Merchant as JS unknown"). jsuWeeklyNext decides; a merchant in the weekly cycle has no "not checked" / escalate card.
  const jsw = { due: 0, waiting: 0, failed: 0, moved: 0, unknown: 0, blocked: 0 };
  const jswIds = new Set<string>();
  {
    const pullReadAt = lastParsed === result ? lastParsedAt : 0;
    for (const t of jsUnknownProbeTargets(result, pi)) {
      const ad = t.adID, state = stateOf.get(ad) ?? "", lc = ad.toLowerCase();
      if (isBlockedOnMerchant(state)) { jsw.blocked++; jswIds.add(lc); continue; }   // already where "no change" sends it
      const st = jsuWeeklyNext(piByAdQ.get(ad), history.forAction(ad, JSU_WEEKLY_LEDGER).last, history.forStep(ad, "ProductIngestion").last, pullReadAt, now.getTime());
      if (st.kind === "unknown") { jsw.unknown++; continue; }   // keeps its old card: nothing could be decided
      jswIds.add(lc);
      if (st.kind === "due") { jsw.due++; manual.push({ adID: ad, platform: platformOf(ad), state, band: bandOf(state), action: "jsu_weekly", key: st.key, why: st.why }); }
      else if (st.kind === "move") {
        if (!move.some(m => m.adID.toLowerCase() === lc)) { jsw.moved++; move.push({ adID: ad, from: state, target: "Blocked on Merchant", source: "JS Unknown", reason: st.why, confirm: false, why: st.why }); }
      } else if (st.kind === "failed") jsw.failed++;
      else jsw.waiting++;
    }
  }
  for (const [adID, p] of jsu ?? []) {
    if (jswIds.has(adID.toLowerCase())) continue;
    const r = piByAdQ.get(adID);
    const t = jsUnknownReviewText(p, onboardingMessageOf(r));
    if (!t) continue;
    const state = stateOf.get(adID) ?? "", d = jsuEnrichDecision(r);
    const hasEnrichCard = manual.some(m => m.adID.toLowerCase() === adID.toLowerCase() && m.key === "Enrichment") || walk.some(w => w.adID === adID && w.next?.key === "Enrichment");
    if (d.kind === "send" && !hasEnrichCard && !isBlockedState(state)) {
      manual.push({ adID, platform: platformOf(adID), state, band: bandOf(state), action: "jsu_enrich", key: MANUAL_KEY.jsu_enrich, why: `JS Unknown, storefront UP · ${d.why}` });
      jsuEnrichCards++;
    } else if (d.kind === "not_live") jsuNotLive++;
    notices.push({ adID, card: "jsu_escalate", text: `${state || "(state blank)"} · IsJSEnabled blank · ${t}${d.why ? ` · ${d.why}` : ""}` });
  }
  // Export sheets NEXT never showed (2026-12-16 parity check): JSON - Review (a parse failure nobody has
  // attributed) and NE Safe Onboarded (isEligible looks stale) — read-only, a person decides.
  if (pi) {
    const jr = new Map<string, string[]>();
    for (const x of jsonReviewRows(pi)) jr.set(x.adID, [...(jr.get(x.adID) ?? []), `${x.step} · field ${x.field || "?"}`]);
    for (const [adID, xs] of jr) notices.push({ adID, card: "json_review", text: `${stateOf.get(adID) || "(state blank)"} · JSON parse failure: ${[...new Set(xs)].join(" · ")}` });
  }
  for (const x of notEligibleSafeOnboardedRows(result).rows)
    notices.push({ adID: x.adID, card: "ne_safe_onboarded", text: `${x.state || "(state blank)"} · isEligible ${x.isEligibleRaw || "blank"} · Cosmos ${x.cosmosStatus} · ${x.safety}` });
  // JS Unknown not checked yet (2026-12-16): the merchants are listed on Today until the JS Unknown check runs.
  if (!jsu) for (const t of jsUnknownProbeTargets(result, pi))
    if (!jswIds.has(t.adID.toLowerCase())) notices.push({ adID: t.adID, card: "jsu_unchecked", text: `${stateOf.get(t.adID) || "(state blank)"} · IsJSEnabled blank · storefront and onboarding message not checked yet` });
  // No Analytics project → Nada Kamel (the Overview's Analytics project). Listed rows only (main scope).
  for (const g of clarityProjectGaps(result).rows)
    if (g.state === "MISSING") notices.push({ adID: g.adID, card: "no_clarity", text: `${g.status || "(state blank)"} · ${g.band} · ${g.reason}` });
  // Product Index: the summary fetch timed out twice (the retry is product-index.ts's).
  for (const r of pi ?? [])
    if (r.verdict === "unknown" && /onboarding-summary fetch failed/i.test(r.errorDetails ?? "") && /timeout/i.test(r.errorDetails ?? ""))
      notices.push({ adID: r.adID, card: "pi_timeout", text: `${stateOf.get(r.adID) || "(state blank)"} · ${String(r.errorDetails).slice(0, 200)} — it loads by hand: investigate` });
  // Blocked on Merchant: UNKNOWN (IsJSEnabled blank is never assumed) → a person.
  for (const x of merchantBlockRows(result).rows)
    // A blank JS flag is its own card, named JS Unknown (2026-12-29, ops: "UNKNOWN … is bit confused when i first saw this").
    if (x.action === "unknown") notices.push({ adID: x.adID, card: isBlankJsFlag(x.js) ? "bom_js_unknown" : "bom_unknown", text: `IsJSEnabled ${x.js || "blank"} · ${x.why}` });
  // Block Reverted — expected empty; any row is news.
  if (pi) for (const x of blockRevertRows(result, pi).rows)
    notices.push({ adID: x.adID, card: "block_reverted", text: `${x.revert.blockState} ended ${x.revert.unblockedAt} by ${x.revert.unblockedBy || "automation"} → ${x.revert.toState || x.state} · rollout ${x.rollout} · owner ${x.owner}` });
  // FIX TEST merchants whose steps are all green — the refresh chain below re-onboards them (2026-12-29).
  const fixTestGreen = new Set<string>();
  // Bug Fixing worklist actions → their cards (the retest lane keeps the test-failed rows of other states).
  if (pi) {
    const bugRows = new Map([...rowByAdAll].filter(([, r]) => isBugFixingState(cellVal(r, statusKey))));
    if (bugRows.size) {
      const ms = missingStepRows(result, pi, history, guardConfig().stepCooldownHours, msPrioritiesOf(result));
      const inRetest = new Set(retest.map(r => r.adID));   // the retest lane's own Bug Fixing rows — the board files them by action
      for (const x of bugFixVerdicts(result, pi, ms, bugRows)) {
        if (inRetest.has(x.adID)) continue;
        if (enrichAfterRetry(x)) continue;
        const card = bugFixCard(x.v.action);
        if (card === "bug_fix_test" && fixTestAllGreen(piByAdQ.get(x.adID), fleetWide, platformOf(x.adID), agentKindOf(x.adID))) fixTestGreen.add(x.adID.toLowerCase());
        if (card === "bug_rerun_test") { rerunTest(x.adID, x.v.why); continue; }
        // FIX TEST says what the steps show (2026-12-29, ops): missing / failed, or everything green.
        const steps = card === "bug_fix_test" ? ` · STEPS: ${fixTestDetail(piByAdQ.get(x.adID), fleetWide, platformOf(x.adID), agentKindOf(x.adID))}` : "";
        if (card) notices.push({ adID: x.adID, card, text: `${x.v.action}${steps} · ${x.v.why}${x.v.target ? ` · ${x.v.target}` : ""}` });
      }
    }
  }

  // ── ⑨ The export sections NEXT lacked (ops, 2026-12-15) ──
  const afterRetry: FixAfterRetryRow[] = [...bugEnrichEscalate];
  const walkNext = new Map(walk.filter(w => w.next).map(w => [w.adID, w.next!.group]));
  // Safety cleared, not progressed: monitoring only (the ATS team re-onboards). A missing step on such a
  // merchant is already on the retrigger card — the note says so; Blocked on Merchant / Safety stay hidden there.
  const scFleetWide = fleetWide;
  // Active merchants only (2026-12-29, ops: "exclude the Blocked on Merchant, only track the Waitlisted / Processing / Merchant
  // Testing and Shipped / Flighting which is active merchant only"). The export sheet keeps every row.
  const SC_ACTIVE = /^(waitlisted|processing|merchant\s*testing|shipped|flighting)$/i;
  // Waitlisted is outside the export main scope, so its rows come from the "outside" scan.
  for (const x of [...safetyClearedNotProgressed(result, pi), ...safetyClearedNotProgressed(result, pi, null, "outside")].filter(y => SC_ACTIVE.test(String(y.state ?? "").trim()))) {
    const nx = walkNext.get(x.adID);
    // WHY it stays (2026-12-29, ops: "review specifically if any step is missing and why stay there other than missing
    // enrichment or with enrichment missing reason code") — safetyClearedReview; merchant-side keeps its blocker text.
    const side = x.ownerNote.split(" — ")[0];
    const rv = safetyClearedReview(piByAdQ.get(x.adID), scFleetWide, platformOf(x.adID), agentKindOf(x.adID));
    notices.push({ adID: x.adID, card: "safety_cleared", text: `${x.state || "(state blank)"} · cleared ${x.ageDays === null ? "(date unknown)" : `${x.ageDays}d ago`}`
      + `${x.clearedBy ? ` by ${x.clearedBy}` : ""} · ${side}`
      + (side === "MERCHANT-SIDE" ? ` · ${x.blocker.slice(0, 160)}` : ` · WHY: ${rv.stays} · missing (not Enrichment): ${rv.missing} · ${rv.enrichment}`)
      + (nx ? ` · missing step on the retrigger card: ${nx}` : "") });
  }
  // ── Step Matrix MISSING (2026-12-24, ops: "Step Matrix is most important one for Processing/Merchant Testing and
  // Waitlisted … I want see them in Today tab and trigger it"). One card per step; the Step Matrix's own read (stepGaps) —
  // fleet-wide or onboarding complete included, which the walk leaves out. Not: a merchant-side block, an empty step
  // table (onboarding never started), Client Config while Waitlisted, a step the walk already offers this merchant.
  const walkOffers = new Set(walk.flatMap(w => w.ordered.map(o => `${w.adID.toLowerCase()}|${walkSlotOf(o.step)?.key ?? ""}`)));
  const matrixHeld: Record<string, number> = {};
  const matrixOff = new Map<string, { n: number; why: string }>();
  for (const r of pi ?? []) {
    const state = stateOf.get(r.adID) ?? "";
    // Client Config: every Today walk state (2026-12-29, ops: "true source is onboarding tab, not readiness") — the other
    // matrix cards keep Processing / Merchant Testing / Waitlisted.
    if (!(r.allSteps ?? []).length || isMerchantBlocked(r)) continue;
    const gaps = new Set((stepGaps(r, platformOf(r.adID), agentKindOf(r.adID)) ?? []).filter(g => g.kind === "missing").map(g => g.step));
    for (const c of MATRIX_STEP_CARDS) {
      if (!gaps.has(c.label) || matrixCardStateRefusal(c.action, state)) continue;   // the send's own state rule
      if (c.off) { const o = matrixOff.get(c.label) ?? { n: 0, why: c.off }; o.n++; matrixOff.set(c.label, o); continue; }
      // 2026-12-29 (ops: "if steps retrigger missing then we need to run. true source is onboarding tab, not readiness"):
      // supersedes the 2026-12-24 Readiness-True hold — the Onboarding tab's MISSING row decides; Readiness is only said.
      const ccReady = c.action === "matrix_client_config" ? String(rawCol(rowByAdAll.get(r.adID), "IsClientConfigEnabled") ?? "").trim() : "";
      const key = MANUAL_KEY[c.action];
      if (walkOffers.has(`${r.adID.toLowerCase()}|${key}`)) continue;
      const route = matrixRoute(walkHistoryOf(r, history, key, true));
      if (route.code !== "ok") { matrixHeld[`${c.label} — ${route.code}`] = (matrixHeld[`${c.label} — ${route.code}`] ?? 0) + 1; continue; }
      manual.push({ adID: r.adID, platform: platformOf(r.adID), state, band: bandOf(state), action: c.action, key,
        why: `Step Matrix: ${c.label} MISSING (no row on the Onboarding tab)${ccReady ? ` · Readiness says ${ccReady} (the Onboarding tab decides)` : ""} · ${route.why}` });
    }
  }
  // A FAILED advertiser config (2026-12-24, ops: "why this is not show up in card?"): the walk stops for a person; Today
  // offers ONE CosmosDBOnboarding retrigger (hub ledger + Discussion never sent it). Sent before ⇒ its owner (Who fixes the
  // errors); history unread ⇒ UNKNOWN, no card. Fully Onboarded ⇒ a leftover (§4), no card. Counted on matrixNote.
  const configHeld: Record<string, number> = {};
  for (const r of pi ?? []) {
    const f = configFailures(r);
    if (!f.length || isMerchantBlocked(r) || isFullyOnboarded(r)) continue;
    const state = stateOf.get(r.adID) ?? "";
    if (isBlockedState(state)) continue;
    const key = MANUAL_KEY.config_failed;
    const hub = history.forStep(r.adID, key).count;
    const disc = r.manualTriggers === undefined ? null : r.manualTriggers.filter(m => isConfigTrigger(String(m.step ?? ""))).length;
    if (disc === null) { configHeld["history unread (UNKNOWN)"] = (configHeld["history unread (UNKNOWN)"] ?? 0) + 1; continue; }
    if (hub + disc > 0) { configHeld["retriggered before — goes to its owner"] = (configHeld["retriggered before — goes to its owner"] ?? 0) + 1; continue; }
    manual.push({ adID: r.adID, platform: platformOf(r.adID), state, band: bandOf(state), action: "config_failed", key,
      why: `${f[0].step} FAILED — ${f[0].error.slice(0, 200) || "(no message)"} — one CosmosDBOnboarding retrigger, then its owner` });
  }
  // An index-trigger step error, not Fully Onboarded (2026-12-24, ops: "otherwise we need to run product ingestion to reveal
  // the real error"): ONE Product Ingestion run reveals it. Not when one went out in the last REFRESH_DAYS (hub or Discussion)
  // or it FAILED after a send (a person reads it), never with the Discussion unread (UNKNOWN), never twice for one merchant
  // (the walk or another card already sends Product Ingestion). Counted on matrixNote.
  const revealHeld: Record<string, number> = {};
  const ingestOffered = new Set([...walk.filter(w => w.next?.key === "ProductIngestion").map(w => w.adID.toLowerCase()),
    ...manual.filter(m => m.key === "ProductIngestion").map(m => m.adID.toLowerCase())]);
  const holdReveal = (k: string) => { revealHeld[k] = (revealHeld[k] ?? 0) + 1; };
  for (const r of pi ?? []) {
    const f = indexTriggerFailures(r);
    if (!f.length || isMerchantBlocked(r) || isFullyOnboarded(r)) continue;
    const state = stateOf.get(r.adID) ?? "";
    if (isBlockedState(state) || ingestOffered.has(r.adID.toLowerCase())) continue;
    const disc = lastDiscIngest(r);
    if (disc === undefined) { holdReveal("history unread (UNKNOWN)"); continue; }
    const hub = history.forStep(r.adID, MANUAL_KEY.ingest_reveal);
    if (ingestFailedAfterTrigger(r, hub.count)) { holdReveal("Product Ingestion FAILED after a send — Needs your review"); continue; }
    const recent = (hub.count && hub.hoursAgo !== null && hub.hoursAgo < REFRESH_DAYS * 24)
      || (disc && now.getTime() - Date.parse(disc) < REFRESH_DAYS * 86_400_000);
    if (recent) { holdReveal(`Product Ingestion sent in the last ${REFRESH_DAYS} days — read its result`); continue; }
    manual.push({ adID: r.adID, platform: platformOf(r.adID), state, band: bandOf(state), action: "ingest_reveal", key: MANUAL_KEY.ingest_reveal,
      why: `${f[0].step}: ${f[0].error.slice(0, 200) || "(no message)"}${f.length > 1 ? ` (+${f.length - 1} more)` : ""} — not Fully Onboarded; run Product Ingestion to reveal the real error` });
  }
  const matrixNote = [
    Object.keys(revealHeld).length ? `Product Ingestion re-run — not offered: ${Object.entries(revealHeld).map(([k, n]) => `${k} ${n}`).join(" · ")}` : "",
    Object.keys(configHeld).length ? `Failed advertiser config — not offered: ${Object.entries(configHeld).map(([k, n]) => `${k} ${n}`).join(" · ")}` : "",
    Object.keys(matrixHeld).length ? `Step Matrix cards — not offered now: ${Object.entries(matrixHeld).map(([k, n]) => `${k} ${n}`).join(" · ")}` : "",
    ...[...matrixOff].map(([label, o]) => `${label} MISSING on ${o.n} — ${o.why}`),
  ].filter(Boolean).join(" · ");

  for (const r of pi ?? []) {
    const state = stateOf.get(r.adID) ?? "";
    // Our failure on a merchant-side row: inside Blocked on Merchant it is no action (hidden); outside it is an action list.
    const mb = merchantIngestBlocker(r);
    if (mb?.oursAlso && !isBlockedOnMerchantState(state))
      notices.push({ adID: r.adID, card: "ours_also", text: `${state || "(state blank)"} · ours: ${mb.oursAlso} · merchant-side: ${mb.label}` });
    if (isBlockedState(state) || isMerchantBlocked(r)) continue;
    // Unclassified error: one Metadata Update retrigger, then the platform owner (Shopify / WooCommerce).
    const un = unclassifiedErrorsOf(r).filter(u => !isInvestigatingStep(u.step));
    if (un.length) {
      // Not once-only (ops, 2026-12-16): sent before + Metadata Update FAILED → a person; inside the result wait → nothing yet.
      const h = history.forStep(r.adID, MANUAL_KEY.metadata_unclassified);
      const discMd = (r.manualTriggers ?? []).filter(m => /^metadataupdate/.test(String(m.step ?? "").toLowerCase().replace(/[^a-z0-9]/g, "")));
      const lastMd = [h.last, ...discMd.map(m => String(m.at ?? ""))].filter(x => Number.isFinite(Date.parse(x ?? ""))).sort().pop() ?? "";
      const route = metadataRoute(r, h.count + discMd.length, lastMd, now.getTime());
      const what = `${un[0].step}: ${un[0].error}${un.length > 1 ? ` (+${un.length - 1} more)` : ""}`;
      if (route === "retrigger")
        manual.push({ adID: r.adID, platform: platformOf(r.adID), state, band: bandOf(state), action: "metadata_unclassified",
          key: MANUAL_KEY.metadata_unclassified, why: `Unclassified error — ${what} — retrigger Metadata Update${h.count + discMd.length ? " (sent before; still unclassified)" : ""}` });
      else if (route === "escalate") {
        const why = `Metadata Update FAILED after a retrigger (${lastMd ? lastMd.slice(0, 10) : "on record"}) — ${what}`;
        afterRetry.push({ adID: r.adID, platform: platformOf(r.adID), step: MANUAL_KEY.metadata_unclassified, why });
        notices.push({ adID: r.adID, card: "unclassified_escalate", text: why });
      }
    }
    // Stale enrichment stage: one Enrichment retrigger; Skipped / still stale after it → the Enrichment team.
    const stale = enrichStaleFailures(r);
    if (stale.length) {
      const h = history.forStep(r.adID, MANUAL_KEY.enrich_stale);
      // The pipeline's newest answer a skip with a blocking reason (not not_live) — tried; the Enrichment team (2026-12-16).
      const skipped = blockingSkipReason(r.enrichSkipReason) !== null;
      // ONE count with the send (fix-walk.ts fireManual, 2026-12-19 live: 2 merchants offered, refused "already
      // retriggered"): the hub ledger AND a hand-fired Enrichment trigger in the Discussion; unread Discussion = UNKNOWN.
      // The guardrail refuses a retrigger on a Completed Enrichment (2026-12-19 live: 3 merchants offered, refused
      // "already completed"): a stale stage there is a config reset — the Enrichment team (§4), never a send.
      const completed = onboardingEnrichmentVerdict(r) === "Completed";
      const route = enrichStaleRoute(r.manualTriggers, h.count, skipped, completed);
      const what = stale.map(s => `${s.name}${s.reason ? ` ("${String(s.reason).slice(0, 80)}")` : ""}`).join(", ");
      if (route === "retrigger")
        manual.push({ adID: r.adID, platform: platformOf(r.adID), state, band: bandOf(state), action: "enrich_stale",
          key: MANUAL_KEY.enrich_stale, why: `Stale enrichment stage — ${what} failed before the index last completed — retrigger Enrichment once` });
      else if (route === "escalate") {
        const why = completed ? `Enrichment reads Completed with a stale stage — ${what} · a retrigger is refused; the Enrichment team resets the config · ${state || "(state blank)"}`
          : `${skipped ? "Enrichment trigger skipped" : `Retriggered ${h.last ? h.last.slice(0, 10) : "before"}`} and still stale — ${what} · ${state || "(state blank)"}`;
        afterRetry.push({ adID: r.adID, platform: platformOf(r.adID), step: "Enrichment", why });
        // A stale stage is a config reset (§4), done by hand — the checklist card (2026-12-24, ops: "Link + checklist").
        notices.push({ adID: r.adID, card: "enrich_reset", text: why });
      }
    }
    // Enrichment not Live (ops, 2026-12-16): Skipped is not an error (enrichment already exists). Not Live below
    // Shipped / Flighting is by design. A Shipped / Flighting merchant showing not Live is retriggered on the portal
    // tool page with the "skip live check" box ticked — the hub does not know that request field, so it is a card,
    // not a send. An Enrichment retrigger already on record in the last REFRESH_DAYS days → the Enrichment team.
    if (!stale.length) {
      // Stage 2 NotStarted / Queued, or the pipeline's newest answer a not_live skip (ops, 2026-12-16).
      const e = skipLiveDue(r, state, fleetWide);
      const held = e ? skipLiveHeldBySkip(r) : null;
      if (e && held) {
        // The pipeline's newest answer was a blocking skip: a card would be refused at the send — straight to the owner.
        const why = `${e.exact} on ${state} — ${held}`;
        afterRetry.push({ adID: r.adID, platform: platformOf(r.adID), step: "Enrichment", why });
        notices.push({ adID: r.adID, card: "enrich_escalate", text: why });
      } else if (e && !held) {
        // A trigger the pipeline skipped as not_live never ran — not counted (lastSkipLiveCountedTrigger, 2026-12-29).
        const last = lastSkipLiveCountedTrigger(r, [history.forStep(r.adID, MANUAL_KEY.enrich_stale).last ?? ""]);
        const recent = last && now.getTime() - Date.parse(last) < REFRESH_DAYS * 86_400_000;
        // 2026-12-16 (ops): a review card — after the review, the hub fills the tool page with the box ticked.
        if (!recent)
          manual.push({ adID: r.adID, platform: platformOf(r.adID), state, band: bandOf(state), action: "enrich_skip_live", key: MANUAL_KEY.enrich_skip_live,
            why: `${e.exact} on ${state} — retrigger Enrichment Pipeline with "${SKIP_LIVE_BOX}" ticked, once; still not Live goes to the Enrichment team` });
        // Pending: triggered once is all Pending does — the Waitlisted work checks the result later (ops, 2026-12-16).
        else if (!isPendingState(state)) {
          const why = `${e.exact} on ${state} — still not Live after an Enrichment retrigger on ${last.slice(0, 10)}`;
          afterRetry.push({ adID: r.adID, platform: platformOf(r.adID), step: "Enrichment", why });
          notices.push({ adID: r.adID, card: "enrich_escalate", text: why });
        }
      }
    }
  }

  // ── ⑩ Shipped Not BA · Test Failed JS Off (ops, 2026-12-15 later) ──
  // Counts, not action lists. The Script Email where JS is explicitly OFF and the hub's Script ledger has no entry.
  // Then the 30-day refresh chain, for any in-scope merchant whose test failed after a single retrigger.
  const piBy = new Map((pi ?? []).map(r => [r.adID, r]));
  const rawBy = new Map(dedupeByAdId(result.allRows, adIdKey).map(r => [cellVal(r, adIdKey), r]));
  const green = new Set(pi ? computeGreenReady(result, pi, () => true).map(r => cellVal(r, adIdKey)) : []);
  // The same rows the "Shipped - Why Not BA" sheet counts as green + gaps (in-scope Shipped, not merchant-side blocked).
  const shippedNotBa = dedupeByAdId(result.inScope.filter(r => /^shipped$/i.test(cellVal(r, statusKey).trim())), adIdKey)
    .map(r => cellVal(r, adIdKey))
    .filter(a => !isMerchantBlocked(piBy.get(a)) && green.has(a)
      && (stepGaps(piBy.get(a), platformOf(a), agentKindOf(a))?.length ?? 0) > 0);
  const bomPi = (pi ?? []).filter(r => isBlockedOnMerchantState(stateOf.get(r.adID) ?? ""));
  const jsOff = pi ? testFailedJsDisabled(result, pi, bomPi, stateOf).map(x => x.adID) : [];
  const source = new Map<string, string>();
  for (const a of shippedNotBa) source.set(a, "Shipped Not BA");
  for (const a of jsOff) source.set(a, source.has(a) ? `${source.get(a)} · Test Failed JS Off` : "Test Failed JS Off");
  // Blocked on Merchant with JS off (2026-12-17, ops: fords-jewelers sat on the export with no action on Today): the
  // Blocked on Merchant sheet says "STAYS — JS disabled (Script email)" — the Script email IS its action. Same card.
  for (const x of merchantBlockRows(result).rows.filter(x => x.action === "stays_js_off"))
    source.set(x.adID, source.has(x.adID) ? `${source.get(x.adID)} · Blocked on Merchant, JS off` : "Blocked on Merchant, JS off");
  // Enable Script Injection on the Onboarding tab with no portal retrigger key (2026-12-24, ops: "Yes, Script email"): the
  // Script email is its action. Still mailed only when IsJSEnabled is explicitly false (the send gate re-reads it).
  for (const w of walk.filter(w => w.outside.some(s => /^enablescriptinjection$/.test(String(s).toLowerCase().replace(/[^a-z0-9]/g, "")))))
    source.set(w.adID, source.has(w.adID) ? `${source.get(w.adID)} · Enable Script Injection` : "Enable Script Injection (no portal key)");
  // Script Email: only an explicit portal IsJSEnabled = false is mailed (the Email tab's own rule); blank JS is never mailed.
  let scriptSent: Set<string> | null = null;
  try {
    scriptSent = new Set(Object.values(loadEmailLedger()).filter(e => e.type === "script").map(e => String(e.adId).toLowerCase()));
    // A hub send whose result was not read (2026-12-17) is never offered again — it may have gone out.
    for (const k of Object.keys(loadScriptUnknown())) scriptSent.add(k.toLowerCase());
  } catch { scriptSent = null; }
  const jsFalse = [...source.keys()].filter(a => portalJsFlag(rawBy.get(a)) === "false");
  const pendingScript = scriptEmailPending(jsFalse, scriptSent);
  const pendingSet = new Set(pendingScript ?? []);
  for (const a of jsFalse.filter(x => pendingSet.has(x.trim().toLowerCase())))
    notices.push({ adID: a, card: "script_email", text: `${stateOf.get(a) || "(state blank)"} · ${source.get(a)} · IsJSEnabled false · no Script Email on the hub's Script ledger (Analytics's "already sent" answer is filed there as sent)` });
  // The refresh chain (narrowed 2026-12-16) — only a merchant whose test FAILED after a single retrigger, or one whose
  // chain is already running this cycle. Never on a blocked state, a merchant-side block, or one the walk already has.
  const walkHas = new Set(walk.filter(w => w.next).map(w => w.adID));
  // 2026-12-17 test report: never a merchant with JS explicitly OFF (its test never really ran — §2 / §7g: the Script
  // email is its action) and never one already escalated to the Enrichment team (that card is its answer).
  const enrichEscalated = new Set(notices.filter(n => n.card === "enrich_escalate" || n.card === "enrich_reset").map(n => n.adID));
  let rfEligible = 0, rfWaiting = 0, rfStopped = 0, rfDone = 0, rfUnknown = 0, rxIn = 0, greenIn = 0;
  const same = (x: string, y: string) => x.toLowerCase() === y.toLowerCase();
  for (const r of piBy.values()) {
    const a = r.adID, state = stateOf.get(a) ?? "";
    if (isBlockedState(state) || isMerchantBlocked(r) || walkHas.has(a)) continue;
    // The re-index case (2026-12-29): an index-trigger step error runs this chain, whatever the test says.
    const rx = reindexCase(r, isFullyOnboarded(r));
    if (!rx && (portalJsFlag(rawBy.get(a)) === "false" || enrichEscalated.has(a))) continue;
    const started = history.forAction(a, REFRESH_LEDGER).last;
    const inCycle = !!started && now.getTime() - Date.parse(started) < REFRESH_DAYS * 86_400_000;
    if (rx) {
      rxIn++;
      // The chain's first step IS Product Ingestion — the single re-run card would send it twice.
      for (let i = manual.length - 1; i >= 0; i--) if (manual[i].action === "ingest_reveal" && same(manual[i].adID, a)) manual.splice(i, 1);
    }
    // FIX TEST with every step green (2026-12-29, ops: "fully re-onboarding needs before trigger the test" — "yes"): the chain
    // re-onboards it before the test is triggered again; no single retrigger first (there is no gap to retrigger).
    const green = !rx && fixTestGreen.has(a.toLowerCase());
    if (green) greenIn++;
    if (!inCycle && !rx && !green) {
      const disc = (r.manualTriggers ?? []).find(m => !isTestRunTrigger(m))?.at ?? "";
      const lastFix = [history.forMerchant(a).last, disc].filter(x => Number.isFinite(Date.parse(x))).sort().pop() ?? "";
      if (!refreshEligible(r, lastFix).ok) continue;
    }
    rfEligible++;
    const st = refreshChainNext(r, started, k => history.forStep(a, k).last, now.getTime());
    if (green) {
      // The FIX TEST card waits while the chain runs; after it, the card stays and says the chain did not fix it.
      const own = notices.filter(n => n.card === "bug_fix_test" && same(n.adID, a));
      if (st.kind === "due" || st.kind === "waiting") for (const n of own) notices.splice(notices.indexOf(n), 1);
      else if (st.kind === "done") for (const n of own) n.text += ` · full re-onboarding (${REFRESH_DAYS}-day refresh) finished ${started.slice(0, 10)} and the test still fails — fix the test`;
    }
    if (rx) {
      // While the chain runs (due / waiting) its owner is not asked yet; done or stopped ⇒ the owner card stays, and says so.
      const own = notices.filter(n => n.card === "failed_ours" && same(n.adID, a));
      if (st.kind === "due" || st.kind === "waiting") for (const n of own) notices.splice(notices.indexOf(n), 1);
      else if (st.kind === "done") for (const n of own) n.text += ` · re-index chain finished (started ${started.slice(0, 10)}) and the error is still there — escalate`;
    }
    const rxWhy = rx ? `Index error (${rx.step}: ${rx.error.replace(/\s+/g, " ").slice(0, 90)}) · re-index`
      : green ? "FIX TEST, every step green · full re-onboarding before the test" : "";
    if (st.kind === "due") {
      const total = refreshChainFor(r).length;
      if (st.step.linkOnly) notices.push({ adID: a, card: "test_trigger", text: `${state} · ${rxWhy || "test failed after one retrigger"} · ${st.why}` });
      // One Product Ingestion card per merchant: the re-run card already sends it (2026-12-24) — the chain waits for its result.
      else if (st.step.key === "ProductIngestion" && manual.some(m => m.action === "ingest_reveal" && m.adID.toLowerCase() === a.toLowerCase())) continue;
      else manual.push({ adID: a, platform: platformOf(a), state, band: bandOf(state), action: "refresh_chain", key: st.step.key,
        why: `${rxWhy || "Test failed after one retrigger"} · ${REFRESH_DAYS}-day refresh step ${st.index + 1} of ${total} — ${st.step.label}: ${st.why}` });
    } else if (st.kind === "waiting") rfWaiting++;
    else if (st.kind === "stopped") { rfStopped++; notices.push({ adID: a, card: "bug_unknown", text: `${REFRESH_DAYS}-day refresh stopped — ${st.why}` }); }
    else if (st.kind === "done") rfDone++;
    else rfUnknown++;
  }
  const jswTotal = jsw.due + jsw.waiting + jsw.failed + jsw.moved + jsw.unknown + jsw.blocked;
  const refreshNote = (jswTotal ? `JS Unknown weekly (All Advertiser Configs › Product Ingestion every ${JSU_WEEKLY_DAYS} days): ${jsw.due} due · ${jsw.waiting} waiting · ${jsw.moved} no change → Blocked on Merchant · ${jsw.failed} Product Ingestion failed (failed-step card) · ${jsw.blocked} already Blocked on Merchant · ${jsw.unknown} UNKNOWN. ` : "")
    + `Shipped Not BA ${shippedNotBa.length} · Test Failed JS Off ${jsOff.length} — no action list. `
    + `Script Email: ${pendingScript === null ? "Script ledger unreadable — UNKNOWN, nothing listed" : `${pendingScript.length} with JS off and no send on record`}. `
    + `${REFRESH_DAYS}-day refresh (a test that failed after one retrigger, an index-trigger error — ${rxIn} re-index, or FIX TEST all green — ${greenIn}): ${rfEligible} in scope · ${rfWaiting} waiting on the step before · ${rfDone} done this cycle · ${rfStopped} stopped · ${rfUnknown} UNKNOWN.`;

  // Real Unsafe → Blocked on Safety: that move is the merchant's one entry — every other lane drops it.
  const keep = <T extends { adID: string }>(xs: T[]) => xs.filter(x => !unsafeToBos.has(x.adID));
  // A move the portal already confirmed TODAY (ledger `status:<target>`) leaves the card (2026-12-17 test report: moved
  // merchants stayed on Today until the next pull; a second send was caught only at the re-read as already_there).
  const movedToday = (m: { adID: string; target: string }) => {
    const t = history.forAction(m.adID, `status:${m.target}`);
    return t.count > 0 && !!t.last && localDay(t.last) === localDay(now);
  };
  const moveOut0 = move.filter(m => !movedToday(m))
    .filter(m => !unsafeToBos.has(m.adID) || (m.target === "Blocked on Safety" && (m.source === "Real Unsafe" || m.source === REAL_UNSAFE_REVIEW)));
  // Blocked on Merchant / Safety only on their OWN pull (stateShownBy, 2026-12-18) — by the merchant's CURRENT state, every
  // lane; counted. HUB_BLOCKED_SCOPE=on (blockedOnToday) remains as the unit suites' seam only.
  const blockedOff = !blockedOnToday();
  const hiddenBlk = new Set<string>();
  // MOVED OUT since this run was pulled (2026-12-28, ops: "if state changed to outside of Processing/Merchant Testing then it
  // should not track after moved them" — h7ktc2-we stayed on the webhook card after its Store Unavailable move): the hub's
  // newest move for the merchant (ledger `status:<target>`) is AFTER the pull and its target is not Processing / Merchant
  // Testing ⇒ nothing about it is offered until a pull reads it again. No pull time (an upload) ⇒ a move today.
  const pulledAt = lastParsed === result && lastParsedAt ? lastParsedAt : 0;
  const movedOutCache = new Map<string, string>();
  const movedOutTo = (ad: string): string => {
    const k = ad.toLowerCase();
    if (movedOutCache.has(k)) return movedOutCache.get(k)!;
    let best = "", bestAt = -Infinity;
    for (const t of BULK_STATUS_TARGETS) {
      const h = history.forAction(ad, `status:${t}`), at = Date.parse(h.last);
      if (h.count > 0 && Number.isFinite(at) && at > bestAt) { best = t; bestAt = at; }
    }
    const after = Number.isFinite(bestAt) && (pulledAt ? bestAt >= pulledAt : localDay(new Date(bestAt).toISOString()) === localDay(now));
    const out = best && after && !/^(processing|merchant testing)$/i.test(best) ? best : "";
    movedOutCache.set(k, out); return out;
  };
  const hiddenMoved = new Set<string>();
  const notMovedOut = <T extends { adID: string }>(xs: T[]): T[] => xs.filter(x => { if (!movedOutTo(x.adID)) return true; hiddenMoved.add(x.adID.toLowerCase()); return false; });
  const scoped = <T extends { adID: string }>(xs0: T[]): T[] => { const xs = notMovedOut(xs0); return !blockedOff ? xs
    : xs.filter(x => { if (!stateShownBy(stateOf.get(x.adID) ?? "", result.datasetLabel)) { hiddenBlk.add(x.adID); return false; } return true; }); };
  const moveOut = scoped(moveOut0);
  // The manual cards that send through the walk's state gate offer only what it accepts (todayStateRefusal, 2026-12-18).
  // The Blocked on Safety safety re-run is its own path (bosSafetyRerunGate) and keeps its own rule. Counted, never dropped.
  const manualStateHidden: Record<string, number> = {};
  // A browser-confirmed DOWN storefront (2026-12-28, live: two stores locked — HTTP 423 — were also on the "reveal the real
  // error" Product Ingestion card; both failed "Failed to retrieve store data"). The Store Unavailable move comes first:
  // no walk, readiness or manual retrigger for that merchant. The Blocked on Safety safety re-run keeps its own rule.
  const downIds = new Set(moveOut0.filter(m => m.target === "Store Unavailable").map(m => m.adID.toLowerCase()));
  const downHeldIds = new Set<string>();
  let downHeldCards = 0;
  const notDown = <T extends { adID: string }>(xs: T[], keep: (x: T) => boolean = () => false): T[] => xs.filter(x => {
    if (keep(x) || !downIds.has(x.adID.toLowerCase())) return true;
    downHeldIds.add(x.adID.toLowerCase()); downHeldCards++; return false;
  });
  const walkUp = notMovedOut(notDown(walk)), readinessUp = notMovedOut(notDown(readiness));
  const manualUp = notDown(manual, m => m.action === "rerun_safety_bos");
  const manualOk = manualUp.filter(m => {
    if (m.action === "rerun_safety_bos" || isMatrixAction(m.action)) return true;   // their own state rules
    const why = todayStateRefusal(stateOf.get(m.adID) ?? m.state ?? "");
    if (!why) return true;
    const st = (stateOf.get(m.adID) ?? m.state ?? "") || "(state blank)";
    if (!isBlockedState(st)) manualStateHidden[st] = (manualStateHidden[st] ?? 0) + 1;   // Blocked: counted by scoped / blockedHidden
    return false;
  });

  return {
    dataset: result.population || "(unstated)", builtAt: now.toISOString(), indexed: pi !== null,
    walk: walkUp, walkByDesign, readiness: readinessUp, readinessNote, clientConfig: clientConfig.sort((a, b) => a.band.localeCompare(b.band) || a.adID.localeCompare(b.adID)), milvusFiredToday: fired, milvusCap: MILVUS_DAILY_CAP,
    skipLiveUsedToday: skipLiveUsedToday(now), skipLiveCap: SKIP_LIVE_DAILY_CAP, move: moveOut,
    preOnboarding: scoped(keep(preOnboarding)), readyForMerchant, retest: scoped(keep(retest)), retestBlocked, retestNoAction,
    manual: scoped(keep(manualOk)), manualStateHidden, safetyRerunHidden, passwordSafety: pwSafety,
    movedOutHidden: hiddenMoved.size,
    downStoreHeld: { merchants: downHeldIds.size, cards: downHeldCards, note: downHeldIds.size
      ? `${downHeldIds.size} merchant(s) on the Store Unavailable card (browser-confirmed down) — no retrigger offered (${downHeldCards} held); the move comes first.` : "" },
    notices: scoped(keep(notices)), failedStore, afterRetry: scoped(keep(afterRetry)), refreshNote, matrixNote,
    blockedHidden: hiddenBlk.size,
    manualStateNote: Object.keys(manualStateHidden).length
      ? `Not offered for a retrigger (Today does not retrigger onboarding steps in this state — the send would refuse it): ${Object.entries(manualStateHidden).map(([s, n]) => `${s} ${n}`).join(" · ")}. Waitlisted retriggers stay in the All Waitlisted pull's export / the Merchant Fixer.`
      : "",
    scopeNote: !blockedOff || !hiddenBlk.size ? "" : `${hiddenBlk.size} Blocked merchant(s) not shown — Blocked on Safety / Blocked on Merchant are shown only on their own pull (${LIVE_DATASETS.mcp.label} for MCP · ${LIVE_DATASETS.blocked_safety_nonmcp.label} · ${LIVE_DATASETS.blocked_merchant_nonmcp.label}).`,
    testTriggerWaiting: testTriggerWaiting.filter(a => !unsafeToBos.has(a)),
    triggerTestsUrl: `${FQ_PORTAL_BASE.replace(/\/$/, "")}/app/tools/onboarding-trigger-tests`,
    retriggerStepUrl: `${FQ_PORTAL_BASE.replace(/\/$/, "")}/app/tools/onboarding-retrigger-step`,
    tools: {
      walk: "POST /portal-api/merchants/retrigger-onboarding-step {advertiserId, stepKey} — one per adID (/app/tools/onboarding-retrigger-step)",
      readiness: "POST /portal-api/merchants/retrigger-brand-voice | retrigger-safety-check {advertiserId} — one per adID, each re-read first (the Merchant Fixer's endpoints)",
      webhooks: "POST /portal-api/merchants/webhooks {advertiserIds:[id], operation:\"register\", webhookType:\"All\"} (Readiness tab)",
      move: "POST /portal-api/bulk-status-change {advertiser_ids, status, comment} — one per (target, reason) (/app/tools/bulk-status-change)",
      preOnboarding: "upload .txt → POST /portal-api/submit_job {job_name:\"pre_onboarding_check\", job_args:{txt_file_path}} (/app/tools/pre-onboarding-check)",
      readyForMerchant: "Analytics /admin/ba/offwaitlist — 🔎 Ready for Merchant tab (one adID at a time, Preview gates Send)",
      retest: "Nothing is sent — re-run the portal test by hand, or paste the adIDs into 🧰 Testing Tools › Test Runner",
      manual: "POST /portal-api/merchants/retrigger-safety-check {advertiserId} (Blocked on Safety · SitescrapeFailed, every 30 days) · POST /portal-api/merchants/retrigger-onboarding-step {advertiserId, stepKey:\"ProductIngestion\"} (webhook 404, storefront UP) · stepKey:\"MetadataUpdate\" (unclassified error) · stepKey:\"Enrichment\" (stale stage) — once each, then the owner · the 30-day refresh, only for a test that failed after one retrigger (ProductIngestion > CollectionIngestion > MilvusProductIndexCreation > MilvusCollectionIndexCreation > Enrichment, the collection pair only where the Onboarding tab or missing steps show it, then Test Trigger on the portal tool page) — one per adID, each re-decided first · Enrichment not Live on Shipped / Flighting: the Onboarding Retrigger Step page's own form, filled after the review (Enrichment Pipeline, the skip-live-check box ticked, RETRIGGER STEP) — once, then the Enrichment team · Bug Fixing RE-RUN TEST: the Onboarding Trigger Tests page's own form (the adID only, no box) — then it waits for a newer test result",
      notices: "Nothing is sent — a person reads each card",
    },
  };
}

/**
 * ✅ Fix Queue coverage (2026-12-11, ops: "make sure the queue works with all of the errors in the
 * export"). Every in-scope merchant the export's issue snapshot gives an issue must be in a lane —
 * or is named: UNCOVERED (a gap in the tool) or INVESTIGATING (ops has not routed it yet). Read-only.
 *
 * @param esc this session's escalation candidates (fqEscalationCandidates — walk stops, outside
 *            steps, enrichment STAGE FAILED, re-checks, DONE checks)
 */
export function enrichS2Escalations(result: ParsedResult, pi: PiRow[], snap = loadedIssueSnap(result, pi)):
  { adID: string; platform: string; verdict: string; why: string }[] {
  const piBy = new Map(pi.map(r => [r.adID, r]));
  const out: { adID: string; platform: string; verdict: string; why: string }[] = [];
  for (const [ad, keys] of Object.entries(snap.issues)) {
    if (!keys.includes(`Failed Step|${ENRICH_S2_STEP}`)) continue;
    const r = piBy.get(ad), state = snap.pulled[ad] ?? "";
    // Blocked rows' answer is the '… - Action' sheet; merchant-side is never escalated.
    if (!r || isBlockedState(state) || isMerchantBlocked(r)) continue;
    const v = enrichS2Route(state, enrichS2Evidence(r));
    if (v.route === "escalate" || v.route === "stale")
      out.push({ adID: ad, platform: platformOf(ad), verdict: v.route === "stale" ? "Stage 2 STALE — reset config" : `Stage 2 ${v.status}`, why: v.why });
  }
  return out;
}
/** The verbatim `Enrichment Stage 2 status: X` text of a merchant's (non-stale) failed step, or "". */
function enrichS2Evidence(r: PiRow): string {
  const f = verifiedFailedSteps(r).find(x => x.stepName === ENRICH_S2_STEP && x.verified !== "stale");
  return boundErrorText(f?.errorMessage ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
}

export function fixQueueCoverage(result: ParsedResult, pi: PiRow[], q: FixQueue,
                                 esc: { adID: string; kind: string; step: string }[]): Coverage {
  const snap = loadedIssueSnap(result, pi);
  const lanes = new Map<string, CoverLaneHit[]>();
  const hit = (ad: string, h: CoverLaneHit) => { const k = ad.toLowerCase(); (lanes.get(k) ?? lanes.set(k, []).get(k)!).push(h); };
  for (const w of q.walk)
    hit(w.adID, w.next ? { lane: "walk_next", detail: `${w.next.group}${w.next.key ? ` (${w.next.key})` : ""}` }
                       : { lane: "walk_stop", detail: `${w.stop?.code ?? "?"}${w.stop?.group ? ` · ${w.stop.group}` : ""}` });
  for (const m of q.move) hit(m.adID, { lane: "move", detail: `→ ${m.target} (${m.source})` });
  for (const x of q.preOnboarding) hit(x.adID, { lane: "pre_onboarding", detail: x.confirmed ? "confirmed" : "unconfirmed" });
  for (const a of q.readyForMerchant) hit(a, { lane: "off_waitlist", detail: "Ready for Merchant" });
  for (const e of esc) hit(e.adID, { lane: "escalation", detail: `${e.kind}${e.step ? ` · ${e.step}` : ""}` });
  for (const m of q.manual ?? []) hit(m.adID, { lane: "manual", detail: `${m.action} · ${m.key}` });
  for (const t of q.retest) hit(t.adID, { lane: "retest", detail: t.action });
  // 2026-12-16: the Readiness issues (Brand Voice / Client Config, from the export's buckets) have lanes too.
  for (const r of q.readiness) hit(r.adID, { lane: "readiness", detail: `${r.key}${r.held ? " — held" : ""}` });
  for (const c of q.clientConfig) hit(c.adID, { lane: "client_config", detail: c.state });
  // The two Blocked states are never walked: the '… - Action' sheet's verdict IS their answer
  // (a MOVE / PRE-ONBOARDING is already in ② / ③ above; this names the rest — stay, hold, UNKNOWN).
  for (const x of safetyBlockRows(result).rows) hit(x.adID, { lane: "blocked_action", detail: `Blocked on Safety: ${x.action}` });
  for (const x of merchantBlockRows(result).rows) hit(x.adID, { lane: "blocked_action", detail: `Blocked on Merchant: ${x.action}` });

  const piBy = new Map(pi.map(r => [r.adID, r]));
  const stateOf = (ad: string) => snap.pulled[ad] ?? "";
  const evidenceOf = (ad: string, issue: string): string => {
    const r = piBy.get(ad);
    const [cat, detail = ""] = issue.split("|");
    if (!r) return "";
    if (cat === "Failed Step") {
      const f = verifiedFailedSteps(r).find(x => x.stepName === detail && x.verified !== "stale");
      return boundErrorText(f?.errorMessage ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
    }
    if (cat === "Missing Step") return "MISSING — no row in the onboarding step table";
    if (cat === "Readiness") return `Readiness: ${detail} (the export's ${/client/i.test(detail) ? "IsClientConfigEnabled" : "IsBrandVoiceEnabled"} is blank)`;
    if (cat === "Merchant-Side Ingestion") return merchantIngestLabel(r) || "";
    if (cat === "Test") return [r.testFinishedAt ? `test finished ${r.testFinishedAt}` : "test time UNKNOWN", r.testUnavailable].filter(Boolean).join(" · ");
    return "";
  };
  // Enrichment Stage 2 below Live: NotStarted / Queued is by design (enrichS2Route) — not an issue.
  const byDesignOf = (ad: string, issue: string): string | undefined => {
    // An enrichment-family MISSING step below Live — the walk's own rule (isEnrichmentByDesign), so the
    // two never disagree (e.g. AdvertiserEnrichmentConfig on Processing).
    const [cat, step = ""] = issue.split("|");
    if (cat === "Missing Step" && isEnrichmentByDesign(step, stateOf(ad)))
      return `${step} — enrichment is by design before Live; ${stateOf(ad) || "state unknown"} is not P1`;
    if (issue !== `Failed Step|${ENRICH_S2_STEP}`) return undefined;
    const v = enrichS2Route(stateOf(ad), evidenceOf(ad, issue));
    return v.route === "by_design" ? v.why : undefined;
  };
  return coverageOf({ issues: snap.issues, unread: snap.unread, stateOf, lanes, evidenceOf, byDesignOf });
}

// ── PR C: the SEND + VERIFY state for the walk (one batch at a time, held in memory) ──
type FqRun = FqRunState;   // PR G: persisted per day (fix-history.ts)
let fqRun: FqRun | null = null;
/** Earlier runs of the day, newest first (last 30) — their verdicts stay on Done today (2026-12-17). */
let fqRunsPast: FqRun[] = [];
// PR D: status-move batches sent this hub session (newest first, last 20).
type FqMoveRun = FqMoveState;
let fqMoves: FqMoveRun[] = [];
// PR E: pre-onboarding jobs uploaded / submitted this hub session (newest first, last 20).
let fqPreJobs: PreJob[] = [];
let fqPreBusy = false;
// PR H: DONE checks run this hub session (newest per adID) — read-only portal reads.
let fqDone: DoneRow[] = [];
// 2026-12-10, ops: every write needs a human REVIEW first (fix-review.ts) — one-time tokens, memory only.
const fqReviews: ReviewStore = new Map();
// Several operators (flow-lock.ts): a Fix Queue send claims the loaded run's workflow and sends only its own merchants.
// The off-waitlist email is a BA tool with its own lock; a pre-onboarding Submit names a job, not merchants.
/** The send gate every reviewed send passes (takeReview) — and the automatic quick-step send calls it directly (2026-12-18). */
const fqSendGate = (kind: string, ids: string[]): string | null => {
  if (kind === "rfm_send") return flowSendGate("offwaitlist", ids);
  // The Script Email (2026-12-17) is Merchant emails' work: one emailer at a time across operators.
  if (kind === "script_send") return flowSendGate("email", ids);
  // A pre-onboarding Submit names a job: its merchants are the included rows (2026-12-19 — the Blocked on Safety pull
  // had no workflow, so every Submit was refused).
  if (kind === "pre_submit") { const job = fqPreJobs.find(j => ids.includes(j.id)); ids = job ? job.rows.filter(x => x.included).map(x => x.adID) : []; }
  const lp = lastParsed;
  const info = new Map<string, { experience?: string; state?: string }>();
  if (lp) for (const row of lp.allRows) {
    const ad = cellVal(row, lp.adIdKey).toLowerCase();
    if (ad) info.set(ad, { experience: lp.expKey ? cellVal(row, lp.expKey) : undefined, state: cellVal(row, lp.statusKey) });
  }
  return flowSendGate(null, ids, id => info.get(id.toLowerCase()));
};
setSendGate(fqReviews, fqSendGate as Parameters<typeof setSendGate>[1]);
/** The automatic quick-step send (fix-auto-send.ts): countdown state, memory only. A restart forgets a countdown — nothing is sent. */
let fqAuto: AutoSendState & { timer?: ReturnType<typeof setTimeout> } = { mode: "off", phase: "idle" };
let fqDoneBusy = false;
// 2026-12-16 (fix-chain.ts): merchants whose missing steps run in order on one approval — saved to disk, resumed after a restart.
/**
 * The MCP census (mcp-census.ts, 2026-12-18): the whole MCP list counted by state, taken on every pull. MCP Only takes
 * it from its own whole-list pass; every other pull reads the list once more (list pages only) unless a census from
 * today is under CENSUS_FRESH_MIN old. Memory only; each run's journal entry keeps the one it ran with.
 */
let lastCensus: McpCensus | null = null;
const CENSUS_FRESH_MIN = 60;
const censusFresh = (c: McpCensus | null, now = Date.now()) => !!c && new Date(c.at).toDateString() === new Date(now).toDateString() && now - Date.parse(c.at) < CENSUS_FRESH_MIN * 60_000;
/** The census of today with its coverage, or null (UNKNOWN — no census taken today). */
function censusToday(): (McpCensus & { coverage: ReturnType<typeof censusCoverage>; line: string }) | null {
  if (!lastCensus || new Date(lastCensus.at).toDateString() !== new Date().toDateString()) return null;
  const coverage = censusCoverage(lastCensus, pullReads(LIVE_DATASETS));
  return { ...lastCensus, coverage, line: censusLine(lastCensus, coverage) };
}

let fqChains: Chain[] = [];
let fqChainTicking = false;
let fqChainTimer: NodeJS.Timeout | null = null;
let fqChainSkipWhy = "";
// PR F: the off-waitlist sender (rfm-offwaitlist.ts), handed over by hub-server.ts.
let fqRfm: RfmApi | null = null;
export function attachFixQueueRfm(api: RfmApi) { fqRfm = api; }
/** Ready for Merchant: the queue's ids (lower-cased, as the rfm ledger keys them). */
const RFM_STATE_RE = /^ready\s*for\s*merchant$/i;

/** Real portal deps for the pre-onboarding job. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function fqPreDeps(page: any, log: PreDeps["log"]): PreDeps {
  const guard = createRunGuard("fix-queue", fqLedgerCtx);
  const mv = fqMoveDeps(page, log);
  const { "content-type": _ct, ...noCt } = FQ_POST_HEADERS;   // multipart sets its own boundary
  return {
    readStates: mv.readStates,
    post: mv.post,
    async upload(fileName, content) {
      const r = await page.request.fetch(`${FQ_PORTAL_BASE.replace(/\/$/, "")}/portal-api/upload_dataset`, {
        method: "POST", headers: noCt, timeout: 60000,
        multipart: { file: { name: fileName, mimeType: "text/plain", buffer: Buffer.from(content, "utf8") } },
      });
      let json: unknown = null;
      try { json = JSON.parse(await r.text()); } catch { /* non-JSON */ }
      return { ok: r.status() >= 200 && r.status() < 300, status: r.status(), json };
    },
    getJson: url => portalFetchJson(page, url),
    record: (adID, action) => guard.record(adID, action),
    log,
  };
}

/** What a Fix Queue send records beside the write (2026-12-18): the merchant's state in the loaded run and its dataset. */
let fqStateCache: { of: unknown; map: Map<string, string> } | null = null;
/** The loaded pull's key, as every send records it ("upload" = an uploaded file). */
function currentPullKey(): string { return lastDatasetKey || "upload"; }
/**
 * Which pull a result came from, for Today (2026-12-28, ops: "it is bit confusing for these error came from MCP or other
 * runs … each pull reset it but it can be review with history"). The loaded pull + a name for every key a send records.
 */
function pullInfo(): { pull: { key: string; label: string; pulledAt: string } | null; pullLabels: Record<string, string> } {
  const pullLabels: Record<string, string> = { upload: "Uploaded file" };
  for (const [k, d] of Object.entries(LIVE_DATASETS)) pullLabels[k] = d.label;
  return { pull: lastParsed ? { key: currentPullKey(), label: lastParsed.datasetLabel || "Uploaded file", pulledAt: lastParsedAt ? new Date(lastParsedAt).toISOString() : "" } : null, pullLabels };
}
function fqLedgerCtx(adID: string): LedgerCtx {
  const p = lastParsed;
  if (!p) return {};
  if (!fqStateCache || fqStateCache.of !== p) {
    const map = new Map<string, string>();
    for (const row of [...p.allRows, ...(p.stateExcluded ?? []), ...(p.platformExcluded ?? [])]) {
      const ad = cellVal(row, p.adIdKey), st = cellVal(row, p.statusKey);
      if (ad && st && !map.has(ad.toLowerCase())) map.set(ad.toLowerCase(), st);
    }
    fqStateCache = { of: p, map };
  }
  return { state: fqStateCache.map.get(adID.toLowerCase()), dataset: currentPullKey() };
}

/** How long a retrigger POST waits for the portal (2026-12-28: 35 s timed out on 4 sends in a day — Client Config, Product
 *  Ingestion ×3; a move already waits 60 s). No answer is UNKNOWN + recorded either way (noAnswerRow). */
const FQ_POST_TIMEOUT_MS = 60_000;

/** Real portal deps for a move batch. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function fqMoveDeps(page: any, log: MoveDeps["log"]): MoveDeps {
  const guard = createRunGuard("fix-queue", fqLedgerCtx);
  return {
    readStates: (ids, alsoIn = []) => readStatesWithin((x, status) => searchBrands(page, x, status ? { status } : {}), ids, alsoIn),
    async post(url, body) {
      const r = await page.request.fetch(url, { method: "POST", headers: FQ_POST_HEADERS, data: JSON.stringify(body), timeout: 60000 });
      let json: unknown = null;
      try { json = JSON.parse(await r.text()); } catch { /* non-JSON */ }
      return { ok: r.status() >= 200 && r.status() < 300, status: r.status(), json };
    },
    record: (adID, action) => guard.record(adID, action),
    log,
  };
}
let fqVerifyTimer: NodeJS.Timeout | null = null;
/**
 * THE SEND QUEUE (2026-12-17, ops: "several retriggers should work as a queue"). An approved walk / move send that
 * arrives while another writer is busy WAITS here instead of being refused. Its review is already taken; it starts the
 * moment the one writer is free (a walk also waits for the last walk's re-check, so no verdict is lost), and like
 * every send it re-reads and re-decides each merchant at that moment. Memory only: a hub restart drops the queue
 * (it is logged), and those items need a new review.
 */
interface FqJob { id: string; kind: "walk" | "move"; label: string; n: number; queuedAt: string; start: (jobId: string) => void }
let fqJobs: FqJob[] = [];
/** Cancel the send that is running (2026-12-29, ops: "is there way cancel the queued? there is no option"): the merchants not
 *  yet sent read SKIPPED "cancelled"; what was sent stays sent and is still re-checked. Its own flag — never the index run's. */
let fqCancelFlag = false;

/** The real portal deps for fireWalk / verifyFired over the loaded dataset. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function fqDeps(page: any, result: ParsedResult, pi: PiRow[], priorities: number[],
                log: FireDeps["log"], isCancelled: () => boolean): FireDeps {
  const { adIdKey, statusKey } = result;
  const stateOf = new Map(dedupeByAdId(result.allRows, adIdKey).map(r => [cellVal(r, adIdKey), cellVal(r, statusKey)]));
  // Effective Safety Check per adID — the guardrail holds an Unsafe merchant at the send too (2026-12-16).
  const safetyOf = new Map(result.safetyKey ? dedupeByAdId(result.allRows, adIdKey).map(r => [cellVal(r, adIdKey), effectiveSafetyOf(result, r)]) : []);
  const piBy = new Map(pi.map(r => [r.adID, r]));
  const fleetWide = walkFleetWide(pi);
  const guard = createRunGuard("fix-queue", fqLedgerCtx);
  const BASE = FQ_PORTAL_BASE.replace(/\/$/, "");
  return {
    async readSummary(adID) {
      try {
        const r = await page.request.fetch(`${BASE}/portal-api/merchants/onboarding-summary?advertiserId=${encodeURIComponent(adID)}`, { timeout: 20000 });
        if (r.status() !== 200) return null;
        try { return JSON.parse(await r.text()); } catch { return null; }
      } catch { return null; }
    },
    async readTestDiscussion(adID) {
      try {
        const r = await page.request.fetch(`${BASE}/portal-api/merchants/discussion?advertiserId=${encodeURIComponent(adID)}`, { timeout: 20000 });
        if (r.status() !== 200) return null;
        const items = JSON.parse(await r.text());
        const tr = parseTestResult(items);
        const trig = parseManualTriggers(items).filter(isTestRunTrigger).map(m => m.at).filter(t => Number.isFinite(Date.parse(t))).sort().pop() ?? "";
        return { status: String(tr.status ?? ""), finishedAt: String(tr.finishedAt ?? ""), triggeredAt: trig };
      } catch { return null; }
    },
    async readEnrichSkips(adID) {
      try {
        const r = await page.request.fetch(`${BASE}/portal-api/merchants/discussion?advertiserId=${encodeURIComponent(adID)}`, { timeout: 20000 });
        if (r.status() !== 200) return null;
        return parseEnrichmentSkips(JSON.parse(await r.text()));
      } catch { return null; }
    },
    async readSummaryAnswer(adID) {
      try {
        const r = await page.request.fetch(`${BASE}/portal-api/merchants/onboarding-summary?advertiserId=${encodeURIComponent(adID)}`, { timeout: 20000 });
        let json: unknown = null;
        try { json = JSON.parse(await r.text()); } catch { /* non-JSON */ }
        return { status: r.status(), json };
      } catch { return { status: 0, json: null }; }
    },
    configsHistory: r => walkHistoryOf(r, retriggerHistory(), CONFIGS_KEY),
    configsSend: configsSendMode(),
    // ≥12 topics missing: open the storefront AGAIN right before the register (2026-12-15). Read only;
    // the answer is kept with the store checks, so a store found DOWN now leaves the review card.
    async storeRecheck(r) {
      const topics = walkWebhookTopics(r);
      if (topics === undefined || topics < WEBHOOK_STORE_SUSPECT_TOPICS) return null;
      // Pending (2026-12-16, ops): every topic is missing after a reinstall — no store question, register as reviewed.
      if (isPendingState(stateOf.get(r.adID) ?? "")) return null;
      const url = /^https?:\/\//i.test(r.adID) ? r.adID : `https://example.invalid`;
      const got = await probeStorefronts([{ adID: r.adID, url }], { concurrency: 1, isCancelled, log });
      mergeStoreChecks(result, got);
      return storeRecheckGate(got.get(r.adID));
    },
    stateOf: adID => stateOf.get(adID) ?? "",
    // The safety re-run card's verdict, from the same rule that built the card (2026-12-17).
    bosRerunVerdictOf: adID => bosRerunVerdictMap(result).get(adID.toLowerCase()),
    // Product Ingestion after a webhook 404 (2026-12-15): the storefront is opened again right before the send.
    async storeOpenNow(r) {
      const url = /^https?:\/\//i.test(r.adID) ? r.adID : `https://example.invalid`;
      const got = await probeStorefronts([{ adID: r.adID, url }], { concurrency: 1, isCancelled, log });
      return storeRecheckGate(got.get(r.adID));
    },
    // The portal tool pages (2026-12-16): their own form. Since 2026-12-23 (ops: "minimize the new windows and use the same
    // window for all of the work") every form send uses ONE hub work tab, kept open and brought to the front so a person
    // can watch, and one form at a time (serialForm). Sample-data mode: a sample form that changes the sample only.
    // v2 (2026-12-24, live: connectOverCDP timed out with the hub idle): the hub's own work tab over its own websocket
    // (form-tab.ts) — Chrome's other tabs can no longer hold the attach. Classic keeps the Playwright tab.
    async submitForm(spec) { return serialForm(async () => submitToolForm(demoOn() ? demoFormUi()
      : chromeV2() ? await cdpFormUi(spec.page === "retrigger_step" ? RETRIGGER_STEP_PAGE : TRIGGER_TESTS_PAGE)
      : await playwrightFormUi(page), spec)); },
    // Settings › "Send retriggers through the tool page" — read on use, so a save applies to the next send.
    viaToolPage: !demoOn() && String(process.env.FIX_QUEUE_TOOL_PAGE ?? "").trim().toLowerCase() === "on",
    async post(url, body) {
      const r = await page.request.fetch(url, { method: "POST", headers: FQ_POST_HEADERS, data: JSON.stringify(body), timeout: FQ_POST_TIMEOUT_MS });
      let json: unknown = null;
      try { json = JSON.parse(await r.text()); } catch { /* non-JSON */ }
      return { ok: r.status() >= 200 && r.status() < 300, status: r.status(), json };
    },
    // D (2026-12-29): webhooks are Shopify-only — a non-Shopify store reads N/A without a request (or a log line).
    readWebhooks: async ids => {
      const out = new Map<string, WebhookStatus>(ids.filter(a => !isShopify(a)).map(a => [a, { verdict: "na", detail: "Non-Shopify platform — webhooks N/A" } as WebhookStatus]));
      const shop = ids.filter(a => isShopify(a));
      if (shop.length) for (const [k, v] of await fetchWebhookStatuses(page, shop, { isCancelled, log })) out.set(k, v);
      return out;
    },
    rowFor: adID => piBy.get(adID),
    fleetWide: () => fleetWide,
    // Same storefront answer as the dry run — the fire gate must see the plan the human approved.
    planFor: r => walkPlanFor(r, stateOf.get(r.adID) ?? "", fleetWide, retriggerHistory(), milvusFiredToday(), storefrontUpOf(result)(r.adID)),
    inPriority: adID => {
      const st = stateOf.get(adID) ?? "";
      const b = statePriority(st);
      // Re-asserted at the write: a merchant now in a Blocked state, or a state Today does not retrigger in (Waitlisted, …),
      // is refused — the SAME rule the cards were built with (todayStateRefusal).
      const refusal = todayStateRefusal(st);
      if (refusal) return { ok: false, label: refusal };
      return { ok: (b.pri !== null && priorities.includes(b.pri)) || isBugFixingState(st) || isWaitlistedState(st), label: b.label };
    },
    guardFor: (r, plan) => {
      const n = plan.next;
      if (!n || n.action !== "retrigger_step") return null;
      const stepKey = guardKeyFor(n.key, FQ_STEP_KEYS);
      if (!stepKey) return null;   // no guard vocabulary for it — the walk's own history rule decided
      const h = retriggerHistory().forStep(r.adID, stepKey);
      const manual = (r.manualTriggers ?? []).filter(m => m.step === stepKey);
      const last = [h.last, manual[0]?.at ?? ""].filter(Boolean).sort().pop() ?? "";
      const isEnr = ENRICHMENT_STEP_RE.test(stepKey);
      const d = stepRetriggerDecision({
        // VectorIndex fires on FAILED too — the walk's documented exception (§2c walk), so it is asked as missing.
        stepKey, kind: n.tier === "vectorindex" ? "missing" : n.kind, state: stateOf.get(r.adID) ?? "",
        // A reviewed Today card with its own rule (fix-walk.ts fireManual) — ops, 2026-12-16.
        cardRule: (n as { card?: boolean; lead?: boolean }).card === true || (n as { lead?: boolean }).lead === true,
        skipLive: (n as { skipLive?: boolean }).skipLive === true,
        enrichSkipReason: r.enrichSkipReason,
        // Bug Fixing is walkable without ticking P5 (ops, 2026-12-11) — the guardrail gets the SAME
        // exemption as inPriority, so the band check cannot pass at one gate and fail at the next.
        // …and a Step Matrix card in Waitlisted (2026-12-24): that card has its own state rule (fireManual).
        // …and Waitlisted on every card (2026-12-29, ops: "add Waitlisted to Today").
        priorities: (isBugFixingState(stateOf.get(r.adID) ?? "") || isWaitlistedState(stateOf.get(r.adID) ?? "")) && !priorities.includes(5) ? [...priorities, 5] : priorities,
        enrichment: isEnr ? { verdict: onboardingEnrichmentVerdict(r), status: onboardingEnrichmentStatus(r), at: r.readinessEnrichmentAt || r.enrichmentStage2At || "" } : undefined,
        history: { last, count: h.count + manual.length, source: last ? "ledger/discussion" : "", discussionRead: r.manualTriggers !== undefined },
        safety: safetyOf.get(r.adID),
      });
      return { allow: d.allow, code: d.code ?? "", reason: d.reason ?? "" };
    },
    milvusFiredToday: () => milvusFiredToday(),
    skipLiveUsedToday: () => skipLiveUsedToday(),
    async readReadiness(adID) {
      try {
        const r = await page.request.fetch(`${READINESS_READ_API}${encodeURIComponent(adID)}`, { timeout: 20000 });
        if (r.status() !== 200) return null;
        try { return JSON.parse(await r.text()); } catch { return null; }
      } catch { return null; }
    },
    historyFor: (adID, action) => { const h = retriggerHistory().forAction(adID, action); return { count: h.count, last: h.last }; },
    stepHistory: (r, key) => walkHistoryOf(r, retriggerHistory(), key, true),
    record: (adID, action) => guard.record(adID, action),
    log, sleep: ms => new Promise(res => setTimeout(res, ms)), isCancelled,
  };
}

/** Pins a JS Unknown probe result to a dataset (tests; the route and index run set it directly). */
export function setJsUnknownProbes(result: ParsedResult, probes: Map<string, StorefrontProbe> | null): void {
  jsuProbes = probes; jsuProbesFor = result;
}

/**
 * The JS Unknown sheet's population — in-scope, portal IsJSEnabled blank / "Unknown", not
 * merchant-side blocked (that one is on Merchant-Side Ingestion) — as storefront probe targets.
 */
export function jsUnknownProbeTargets(result: ParsedResult, pi: PiRow[] | null): { adID: string; url: string }[] {
  const piByAd = new Map((pi ?? []).map(r => [r.adID, r]));
  return dedupeByAdId(result.inScope, result.adIdKey)
    .filter(r => portalJsFlag(r) === "")
    .map(r => cellVal(r, result.adIdKey)).filter(a => a && !isMerchantBlocked(piByAd.get(a)))
    .map(adID => ({ adID, url: /^https?:\/\//i.test(adID) ? adID : `https://example.invalid` }));
}

/** Pins a Blocked on Merchant webhook probe result to a dataset (tests; the route sets it directly). */
export function setBomWebhookProbes(result: ParsedResult, probes: Map<string, StorefrontProbe> | null): void {
  bomWhProbes = probes; bomWhProbesFor = result;
}

/**
 * The webhook 404 / token stores with NO storefront answer yet (2026-12-30, ops: "1 store with a webhook 404 / token error —
 * storefront not checked yet … check the real site and decide where to send"). A split pull runs the big automatic checks only
 * after its last part; these few are checked after EVERY part, so Today can decide them now. Read only.
 */
export function webhookUncheckedTargets(result: ParsedResult, pi: PiRow[] | null, max = 40): { adID: string; url: string }[] {
  const answered = (ad: string) => [storefrontProbesFor === result ? storefrontProbes : null, bomWhProbesFor === result ? bomWhProbes : null,
    wsProbesFor === result ? wsProbes : null].some(m => m?.has(ad));
  return (pi ?? []).filter(r => webhookStoreKind(r) && !answered(r.adID)).slice(0, max)
    .map(r => ({ adID: r.adID, url: /^https?:\/\//i.test(r.adID) ? r.adID : `https://example.invalid` }));
}

/** Pins the Fix Queue's own store checks to a dataset (tests; the store-check route sets them directly). */
export function setStoreChecks(result: ParsedResult, probes: Map<string, StorefrontProbe> | null): void {
  wsProbes = probes; wsProbesFor = result;
}

/** Merge store-check answers into this dataset's map — a NEW Map, so the coverage cache sees the change. */
function mergeStoreChecks(result: ParsedResult, got: Map<string, StorefrontProbe>): void {
  const base = wsProbesFor === result && wsProbes ? wsProbes : new Map<string, StorefrontProbe>();
  wsProbes = new Map([...base, ...got]); wsProbesFor = result;
}

/**
 * Blocked on Merchant merchants whose webhooks are NOT registered — `missing`, or `unknown` from a
 * check that RAN (an error answer; a skipped check is not a finding) — as storefront probe targets.
 * No PiRow (not indexed) ⇒ not a target: unread is UNKNOWN, never a reason to probe or move.
 */
export function bomWebhookProbeTargets(result: ParsedResult, pi: PiRow[] | null): { adID: string; url: string }[] {
  const piByAd = new Map((pi ?? []).map(r => [r.adID, r]));
  return dedupeByAdId(result.allRows, result.adIdKey)
    .map(r => ({ adID: cellVal(r, result.adIdKey), st: cellVal(r, result.statusKey).trim() })).filter(x => x.adID)
    .filter(({ adID, st }) => {
      const w = piByAd.get(adID);
      if (!w) return false;
      // Blocked on Merchant: any webhook answer that is not "registered" from a check that RAN.
      if (/^blocked\s*on\s*merchant$/i.test(st)) return w.webhookVerdict === "missing" || (w.webhookVerdict === "unknown" && !w.webhookSkipped);
      // Walkable merchants (live + Bug Fixing): ≥12 topics missing is the walk's store-suspect stop —
      // the browser's UP lets the walk register; DOWN is a Store Unavailable move (2026-12-11).
      // Only states the walk WORKS: P1–P3 and Bug Fixing — a Waitlisted / Pending / Store Unavailable
      // merchant is never probed into a Store Unavailable move from here (review fix).
      const pri = statePriority(st).pri;
      const walked = (pri !== null && pri <= 3) || isBugFixingState(st);
      // A webhook 404 / token-unavailable answer in any state but Store Unavailable (2026-12-16, ops rule 3:
      // "check the site; not accessible → Store Unavailable; 404 and UP → Product Ingestion") — the same
      // merchants the index run's storefront check opens, so this Today check can answer them too.
      if (webhookStoreKind(w) && !isStoreUnavailableState(st)) return true;
      return walked && (walkWebhookTopics(w) ?? 0) >= WEBHOOK_STORE_SUSPECT_TOPICS;
    })
    .map(({ adID }) => ({ adID, url: /^https?:\/\//i.test(adID) ? adID : `https://example.invalid` }));
}

// ── Re-read these merchants (2026-12-17, items 6 + 8) ─────────────────────────────
/** At most this many merchants per re-read (the DONE check's order of size; a bigger list is a pull). */
export const REREAD_MAX = 100;
export interface RereadNote { adID: string; list: string; js: string; index: string }
/**
 * The fresh LIST row for each re-read merchant, applied to the loaded run. Only `IsJSEnabled` is written back
 * (§0: a blank flag the portal now answers is read; one still blank stays UNKNOWN). The STATE is never written:
 * it decides scope, and only a pull may re-scope — a changed state is reported. Pure over `result` (mutates its rows).
 * @param fresh lower-cased adID → the portal's list item; absent = not found in the list (UNKNOWN)
 */
export function applyListReread(result: ParsedResult, ids: string[], fresh: Map<string, Record<string, unknown>> | null):
    { adID: string; list: string; js: string }[] {
  const rowsBy = new Map<string, RawRow[]>();
  for (const r of [...result.allRows, ...result.inScope]) {
    const a = cellVal(r, result.adIdKey).toLowerCase();
    if (!a) continue;
    const l = rowsBy.get(a) ?? []; if (!l.includes(r)) l.push(r); rowsBy.set(a, l);
  }
  return ids.map(adID => {
    const rows = rowsBy.get(adID.toLowerCase()) ?? [];
    if (!fresh) return { adID, list: "list not read — UNKNOWN", js: "not re-read" };
    const it = fresh.get(adID.toLowerCase());
    if (!it) return { adID, list: "not found in the portal list — UNKNOWN", js: "not re-read" };
    const was = rows[0] ? cellVal(rows[0], result.statusKey).trim() : "";
    const now = String(it.Status ?? it.status ?? "").trim();
    const list = !now ? "state blank in the list — UNKNOWN" : now.toLowerCase() === was.toLowerCase() ? `state ${now} (unchanged)`
      : `state changed ${was || "(blank)"} → ${now} — not applied here; run a pull to re-scope`;
    const raw = it.IsJSEnabled ?? it.isJSEnabled;
    const jsNow = raw === undefined || raw === null ? "" : String(raw).trim();
    const jsKey = rows[0] ? Object.keys(rows[0]).find(h => h.replace(/[\s_]/g, "").toLowerCase() === "isjsenabled") : undefined;
    const jsWas = portalJsFlag(rows[0]);
    let js: string;
    if (!jsKey) js = "no IsJSEnabled column in this run — not written";
    else {
      for (const r of rows) r[jsKey] = jsNow;
      const shown = (v: string) => v || "blank (UNKNOWN)";
      js = jsWas === portalJsFlag(rows[0]) ? `IsJSEnabled ${shown(portalJsFlag(rows[0]))} (unchanged)` : `IsJSEnabled ${shown(jsWas)} → ${shown(portalJsFlag(rows[0]))}`;
    }
    return { adID, list, js };
  });
}
/** The loaded index rows with the re-read ones replaced (same order; a merchant not re-read keeps its row). */
export function mergeRereadRows(prior: PiRow[], fresh: PiRow[]): PiRow[] {
  const by = new Map(fresh.map(r => [r.adID.toLowerCase(), r]));
  return prior.map(r => by.get(r.adID.toLowerCase()) ?? r);
}

/** What the webhook storefront check opens (2026-12-17): the webhook suspects + every failed step whose error says the
 *  shop may be gone (`FixQueue.failedStore`, the queue's own rule — not a second copy). Deduped by adID. */
export function storeSuspectTargets(result: ParsedResult, pi: PiRow[] | null): { adID: string; url: string }[] {
  // Blocked states off Today ⇒ their storefronts are not opened either (2026-12-17).
  const stateBy = new Map(dedupeByAdId(result.allRows, result.adIdKey).map(r => [cellVal(r, result.adIdKey), cellVal(r, result.statusKey)]));
  const out = bomWebhookProbeTargets(result, pi).filter(t => blockedOnToday() || stateShownBy(stateBy.get(t.adID) ?? "", result.datasetLabel));
  const have = new Set(out.map(t => t.adID.toLowerCase()));
  for (const adID of pi ? buildFixQueue(result, pi).failedStore : [])
    if (!have.has(adID.toLowerCase())) { have.add(adID.toLowerCase()); out.push({ adID, url: /^https?:\/\//i.test(adID) ? adID : `https://example.invalid` }); }
  return out;
}

/** Blocked on Safety adIDs whose automated verdict is SkipNoProducts — confirmed by the ingestion result. */
export function bosSkipNoProductsIds(result: ParsedResult): string[] {
  if (!result.safetyKey) return [];
  return dedupeByAdId(result.allRows, result.adIdKey)
    .filter(r => isBlockedOnSafety(cellVal(r, result.statusKey)) && /^skipnoproducts$/i.test(cellVal(r, result.safetyKey).trim()))
    .map(r => cellVal(r, result.adIdKey)).filter(Boolean);
}

/** Every merchant the index run reads for the two '… - Action' sheets. */
export function blockedSideReadIds(result: ParsedResult): string[] {
  return [...new Set([...bomJsEnabledIds(result), ...bosSkipNoProductsIds(result)])];
}

export interface MerchantBlockRow {
  adID: string; platform: string; experience: string; js: string;
  action: MbAction; why: string;
  onboardingReason: string; onboardingDetail: string;
  discussion: string; blockedAt: string; blockedBy: string; blockedFrom: string;
  safety: string; eligibility: EligibilityBucket; cosmosStatus: string;
}
export interface MerchantBlockReport {
  rows: MerchantBlockRow[];
  byAction: Map<MbAction, number>;
  /** false = no index run read these merchants (every JS-enabled row is UNKNOWN). */
  indexed: boolean;
}

/** THE scan: every Blocked on Merchant row of the pull, decided by `merchantBlockAction`. */
export function merchantBlockRows(result: ParsedResult, pi: PiRow[] | null =
  piBomFor === result ? piBomResults : null): MerchantBlockReport {
  const { adIdKey, statusKey, expKey, safetyKey, cosmosKey } = result;
  const byAd = new Map((pi ?? []).map(r => [r.adID, r]));
  const rows: MerchantBlockRow[] = [];
  for (const r of dedupeByAdId(result.allRows, adIdKey)) {
    if (!isBlockedOnMerchant(cellVal(r, statusKey))) continue;
    const adID = cellVal(r, adIdKey);
    const js = portalJsFlag(r);
    const pr = byAd.get(adID);
    const cb = pr?.currentBlock;
    // An ongoing episode that is NOT Blocked on Merchant (a hop into Safety) carries no BoM reason.
    const dReason = cb && isBlockedOnMerchant(cb.blockState) ? cb.reason : "";
    // 401 Invalid API key / refresh token expired on the WEBHOOK check (ops, 2026-12-15): a block reason
    // like any other — the merchant stays, no move card, no store check.
    const obReason = pr ? merchantBlockedReason(pr) || webhookAuthReason(pr) : "";
    const dec = merchantBlockAction({
      js, onboardingRead: !!pr, onboardingReason: obReason,
      discussionRead: cb !== undefined, discussionReason: dReason,
      cosmosStatus: cosmosKey ? extractCosmosStatus(cellVal(r, cosmosKey)).trim() : "",
    });
    rows.push({
      adID, platform: platformOf(adID),
      experience: expKey ? (cellVal(r, expKey) || "(blank)") : "UNKNOWN — no Experience column",
      js: js || "(blank)", action: dec.action, why: dec.why,
      onboardingReason: !pr ? (js === "true" ? "NOT READ" : "") : obReason || "none — no merchant-side rule matched",
      onboardingDetail: pr?.onboardingStatusDetail ?? "",
      discussion: cb === undefined ? (js === "true" ? "NOT READ" : "")
        : cb === null ? "read — no ongoing block entry on record"
        : `${cb.blockState}${cb.reason ? ` — ${cb.reason}` : " — (no reason stated)"}`,
      blockedAt: cb ? fmtPortalTs(cb.enteredAt) || cb.enteredAt : "", blockedBy: cb?.by ?? "", blockedFrom: cb?.fromState ?? "",
      safety: safetyKey ? safetyShown(cellVal(r, safetyKey), cosmosKey ? cellVal(r, cosmosKey) : undefined) || "Not Run" : "UNKNOWN — no column",
      eligibility: cosmosKey ? eligibilityBucket(extractCosmosEligibility(cellVal(r, cosmosKey))) : "Unknown",
      cosmosStatus: !cosmosKey ? "UNKNOWN — no CosmosMetadata column" : extractCosmosStatus(cellVal(r, cosmosKey)).trim() || "(blank — UNKNOWN)",
    });
  }
  const rank = (a: MbAction) => MB_ACTIONS.indexOf(a);
  rows.sort((a, b) => rank(a.action) - rank(b.action) || a.adID.localeCompare(b.adID));
  const byAction = new Map<MbAction, number>(MB_ACTIONS.map(a => [a, 0]));
  for (const x of rows) byAction.set(x.action, (byAction.get(x.action) ?? 0) + 1);
  return { rows, byAction, indexed: pi !== null };
}

/** The `Blocked on Merchant - Action` sheet — written even when EMPTY; its header says which empty. */
function appendMerchantBlockSheet(wb: XLSX.WorkBook, rep: MerchantBlockReport, population: string): void {
  const n = (a: MbAction) => rep.byAction.get(a) ?? 0;
  const note = rep.rows.length === 0
    ? `0 Blocked on Merchant merchants in this pull (${population || "population unstated"}) — nothing matched, not "not checked".`
    : `${rep.rows.length} merchant(s) · ${n("move_processing")} MOVE to Processing · ${n("move_processing_confirm")} move after confirming · `
      + `${n("remains_onboarding") + n("remains_discussion")} REMAIN (block reason) · ${n("stays_js_off")} JS disabled · ${n("no_move_not_onboarded")} NO MOVE (not Onboarded) · ${n("unknown")} UNKNOWN`
      + (rep.indexed ? "" : " · ⚠ NO INDEX RUN — onboarding / Discussion not read: every JS-enabled merchant is UNKNOWN");
  const ws = XLSX.utils.aoa_to_sheet([
    [`BLOCKED ON MERCHANT — ${note}`],
    ["Rule (safety-block.ts): IsJSEnabled = true AND no merchant-side block reason in the onboarding payload AND no reason on the Discussion's current Blocked on Merchant entry ⇒ MOVE to Processing. "
      + "A reason that is only 'No JS' is what JS-enabled overturns ⇒ move after confirming. A move needs Cosmos status Onboarded — anything else ⇒ NO MOVE (cannot onboard), blank ⇒ UNKNOWN. Blank IsJSEnabled is UNKNOWN. Recommendations only — nothing is written. Safety / Eligibility are columns, not gates."],
    ["adID", "Platform", "Experience", "IsJSEnabled", "Action", "Why",
     "Block reason — Onboarding (merchant-side rules)", "Onboarding Status Details (verbatim)",
     "Block reason — Discussion (current block)", "Blocked At", "Blocked By", "Blocked From", "Safety", "Eligibility", "Cosmos Status"],
    ...rep.rows.map(x => [x.adID, x.platform, x.experience, x.js, MB_ACTION_LABEL[x.action], x.why,
      x.onboardingReason, x.onboardingDetail, x.discussion, x.blockedAt, x.blockedBy, x.blockedFrom, x.safety, x.eligibility, x.cosmosStatus]),
  ]);
  ws["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 12 }, { wch: 11 }, { wch: 48 }, { wch: 80 },
                 { wch: 60 }, { wch: 60 }, { wch: 60 }, { wch: 20 }, { wch: 24 }, { wch: 18 }, { wch: 30 }, { wch: 13 }, { wch: 18 }];
  if (ws["!ref"]) {
    const rg = XLSX.utils.decode_range(ws["!ref"]);
    ws["!autofilter"] = { ref: XLSX.utils.encode_range({ s: { r: 2, c: 0 }, e: rg.e }) };
  }
  XLSX.utils.book_append_sheet(wb, ws, "Blocked on Merchant - Action");
}

function merchantBlockSummaryAoa(rep: MerchantBlockReport): (string | number)[][] {
  return [
    ["BLOCKED ON MERCHANT ('Blocked on Merchant - Action') — merchants", rep.rows.length,
      rep.indexed ? "JS enabled ⇒ Processing unless a block reason is on record" : "NO INDEX RUN — JS-enabled rows are UNKNOWN"],
    ...MB_ACTIONS.filter(a => (rep.byAction.get(a) ?? 0) > 0)
      .map(a => [`  ↳ ${MB_ACTION_LABEL[a]}`, rep.byAction.get(a) ?? 0, ""] as (string | number)[]),
  ];
}

/**
 * NEW / GONE real-unsafe against the last earlier snapshot of THIS population. No baseline —
 * a population that keeps none, a split MCP merge run (partial roster), a split run with
 * parts still missing — is UNKNOWN (nulls), never 0.
 */
export function realUnsafeDeltaOf(result: ParsedResult, rep: RealUnsafeReport): {
  baselineDay: string | null; newIds: string[] | null; goneIds: string[] | null;
} {
  // No baseline for: a population that keeps none, a split merge run (partial roster), or a
  // dataset with no safety column.
  const none = { baselineDay: null, newIds: null, goneIds: null };
  if (!result.baselineEligible || result.rosterMerge || rep.noSafetyColumn) return none;
  // A split run with parts not done (or still running) has a partial roster — no delta either.
  const ps = partStatus();
  if (ps.dataset && result === lastParsed && ps.notLoaded.length + ps.incomplete.length + ps.running.length > 0) return none;
  return withSnapshotNs(result.snapshotNs, () => unsafeDelta(rep.real.map(x => x.adID)));
}

/** Summary lines for the Real Unsafe count — shared by both workbooks. */
function realUnsafeSummaryAoa(rep: RealUnsafeReport, delta: { baselineDay: string | null; newIds: string[] | null; goneIds: string[] | null }): (string | number)[][] {
  if (rep.noSafetyColumn) return [["REAL UNSAFE ('Real Unsafe')", "UNKNOWN", "no SafetyCheckStatus column in this dataset"]];
  const d = (v: string[] | null) => v === null ? "UNKNOWN" : v.length;
  return [
    ["REAL UNSAFE ('Real Unsafe') — Unsafe, no ATS override, outside Blocked on Safety", rep.real.length,
      rep.byState.filter(s => s.real).map(s => `${s.state} ${s.real}`).join(" · ") || "—"],
    [`  ↳ NEW since ${delta.baselineDay ?? "last day"}`, d(delta.newIds), delta.baselineDay ? "" : "no earlier snapshot for THIS population — UNKNOWN, not 0"],
    [`  ↳ GONE since ${delta.baselineDay ?? "last day"}`, d(delta.goneIds), "cleared, overridden, moved to Blocked on Safety, or left the pull"],
    ["  ↳ override UNKNOWN (CosmosMetadata unreadable)", rep.unknown.length, "never counted as real unsafe — confirm on the portal"],
    ["Export says Unsafe, portal says Cleared (ATS override)", rep.cleared.length, "the brands export does not apply CosmosMetadata.safetyOverride — these are NOT unsafe"],
    ["Export says Unsafe, cleared by status repair (Discussion)", rep.repaired.length, "moved out of Blocked on Safety by a status repair — these are NOT unsafe"],
    ["Readiness says Unsafe, Cosmos status Onboarded — SAFE", rep.cosmosOnboarded.length,
      `${rep.cosmosOnboarded.filter(x => /^blocked\s*on\s*safety$/i.test(x.state.trim())).length} of them still in Blocked on Safety — MerchantPortal state is stale`],
    ["Unsafe already in Blocked on Safety", rep.inBlockedOnSafety, "where they belong — counted, not listed"],
  ];
}

// ── Block Reverted (2026-10-27, ops) ──────────────────────────────────────────
//
// A merchant moved INTO Blocked on Safety / Blocked on Merchant whose last block was ENDED
// by automation (`blockRevertOf`, e.g. tests_finished_notification_processor → Merchant
// Testing). Ops re-reviews them and gets the rollout changed — by ROLLOUT_OWNER_SHOPIFY for
// Shopify only, so Platform and the owner ride on every row. Scans EVERY state of the pull
// (a carve-out lister, like Real Unsafe). The Discussion comes from the index run's PiRow,
// else from the live pull's Real Unsafe read; a merchant with neither is UNKNOWN and counted.
//
// 2026-10-28, ops: ONLY Merchant-Side Ingestion merchants — `isMerchantBlocked` over the
// index run ∪ the opt-in out-of-scope probe, the same population that sheet lists. A
// merchant with no PiRow in either has no ingestion verdict: UNKNOWN, counted, never listed.

/** One row of the "Block Reverted" sheet — built by `blockRevertRows`. */
export interface BlockRevertRow {
  adID: string; platform: string; owner: string; experience: string; state: string; band: string;
  revert: BlockRevert; rolloutPct: number | null | undefined; rollout: string;
  safetyStatus: string; source: string; merchantSide: string;
}
/** blockRevertRows()'s answer: the listed rows plus every not-listed count, each named. */
export interface BlockRevertReport {
  rows: BlockRevertRow[];
  /** Ended blocks a PERSON unblocked — a decision, counted not listed. */
  humanUnblocked: number;
  /** Merchants whose Discussion was read / was NOT (UNKNOWN). */
  read: number; notRead: number;
  /** Off the Merchant-Side Ingestion population: indexed, no merchant-side blocker. */
  notMerchantSide: number;
  /** No PiRow (index run nor out-of-scope probe) — ingestion verdict UNKNOWN, not listed. */
  ingestUnknown: number;
  /** The window (2026-10-29, ops): only reverts in the last `windowHours` before the run. */
  windowHours: number; since: string;
  /** Reverted before the window — counted, not listed. */
  olderThanWindow: number;
  /** No / unparseable revert timestamp — age UNKNOWN, never "outside the window". */
  revertedAtUnknown: number;
}

/** Block Reverted lists only reverts this recent (2026-10-29, ops: "last 24 hours only"). */
export const BLOCK_REVERT_WINDOW_HOURS = 24;

/**
 * THE Block Reverted scan (§7e) over every state of the pull, restricted to Merchant-Side
 * Ingestion merchants and to reverts within BLOCK_REVERT_WINDOW_HOURS of `now`.
 * @param pi            index-run PiRows (the Discussion + ingestion verdict source)
 * @param piOutOfScope  the opt-in out-of-scope probe's PiRows (same population as that sheet)
 * @param now           injectable clock for tests
 * Every skip is counted on its own field; nothing leaves silently.
 */
export function blockRevertRows(result: ParsedResult, pi: PiRow[] | null, piOutOfScope: PiRow[] | null = null,
                                 now = Date.now()): BlockRevertReport {
  const { adIdKey, statusKey, expKey, safetyKey, cosmosKey } = result;
  const since = now - BLOCK_REVERT_WINDOW_HOURS * 3_600_000;
  let olderThanWindow = 0, revertedAtUnknown = 0;
  const piByAd = new Map((pi ?? []).map(r => [r.adID, r]));
  const msiByAd = new Map([...(piOutOfScope ?? []), ...(pi ?? [])].map(r => [r.adID, r]));
  const rows: BlockRevertRow[] = [];
  let humanUnblocked = 0, read = 0, notRead = 0, notMerchantSide = 0, ingestUnknown = 0;
  // Per merchant, first match wins: no ingestion verdict (UNKNOWN) → not merchant-side →
  // Discussion unreadable (UNKNOWN) → never reverted → undated (age UNKNOWN) → outside the
  // window → unblocked by a person (a decision) → LISTED.
  for (const r of dedupeByAdId(result.allRows, adIdKey)) {
    const adID = cellVal(r, adIdKey);
    const mr = msiByAd.get(adID);
    if (!mr) { ingestUnknown++; continue; }
    if (!isMerchantBlocked(mr)) { notMerchantSide++; continue; }
    const pr = piByAd.get(adID) ?? mr;
    let rev: BlockRevert | null; let holder: { rollout?: RolloutEvent[] }; let source: string;
    // Discussion source: the index run's parsed blockRevert, else JSON the live pull stored in the
    // DiscBlockRevert / DiscRollout columns during its Real Unsafe read.
    const raw = rawCol(r, "DiscBlockRevert");
    if (pr && pr.blockRevert !== undefined) { rev = pr.blockRevert; holder = pr; source = "index run"; }
    else if (raw) {
      try { rev = JSON.parse(raw); holder = { rollout: JSON.parse(rawCol(r, "DiscRollout") || "[]") }; source = "Real Unsafe read"; }
      catch { notRead++; continue; }
    } else { notRead++; continue; }
    read++;
    if (!rev) continue;
    const at = Date.parse(rev.unblockedAt || "");
    if (!Number.isFinite(at)) { revertedAtUnknown++; continue; }
    if (at < since) { olderThanWindow++; continue; }
    if (rev.automated === false) { humanUnblocked++; continue; }
    const platform = platformOf(adID);
    const st = cellVal(r, statusKey);
    rows.push({
      adID, platform, owner: rolloutOwner(platform),
      experience: expKey ? (cellVal(r, expKey) || "(blank)") : "UNKNOWN — no Experience column",
      state: st, band: priorityTag(st), revert: rev,
      rolloutPct: rolloutPercent(holder as PiRow), rollout: rolloutLabel(holder as PiRow),
      safetyStatus: safetyKey ? safetyShown(cellVal(r, safetyKey), cosmosKey ? cellVal(r, cosmosKey) : "") : "", source,
      merchantSide: merchantIngestBlocker(mr)?.label ?? (isClientBlocked(mr) ? "Client Blocked (Re-OAuth)" : ""),
    });
  }
  // Sort: Blocked on Safety first, Shopify first (the known rollout owner), newest revert first.
  const safetyFirst = (s: string) => /safety/i.test(s) ? 0 : 1;
  rows.sort((a, b) => safetyFirst(a.revert.blockState) - safetyFirst(b.revert.blockState)
    || (/^shopify$/i.test(a.platform) ? 0 : 1) - (/^shopify$/i.test(b.platform) ? 0 : 1)
    || Date.parse(b.revert.unblockedAt || "0") - Date.parse(a.revert.unblockedAt || "0"));
  return { rows, humanUnblocked, read, notRead, notMerchantSide, ingestUnknown,
    windowHours: BLOCK_REVERT_WINDOW_HOURS, since: new Date(since).toISOString(), olderThanWindow, revertedAtUnknown };
}

/** The `Block Reverted` sheet — written even when EMPTY, its header says how much was read. */
function appendBlockRevertSheet(wb: XLSX.WorkBook, rep: BlockRevertReport): void {
  const shop = rep.rows.filter(x => /^shopify$/i.test(x.platform)).length;
  const head = ["adID", "Platform", "Rollout owner", "Experience", "Current State", "Pri",
    "Merchant-side blocker", "Was blocked in", "Blocked at", "Blocked by", "Block reason", "Came from",
    "Reverted at", "Reverted by", "Revert trigger", "Reverted to",
    "Rollout %", "Rollout", "SafetyCheckStatus (now)", "Source"];
  const ws = XLSX.utils.aoa_to_sheet([
    [`BLOCK REVERTED — Merchant-Side Ingestion merchants only · reverted in the last ${rep.windowHours}h (since ${fmtPortalTs(rep.since) || rep.since}) · `
      + `${rep.rows.length} merchant(s) whose last Blocked on Safety / Merchant was ENDED by automation · `
      + `${shop} Shopify (rollout → ${ROLLOUT_OWNER_SHOPIFY}) · ${rep.rows.length - shop} non-Shopify (NOT ${ROLLOUT_OWNER_SHOPIFY} — owner UNKNOWN) · `
      + `${rep.humanUnblocked} unblocked by a person (counted, not listed)`],
    [`Scope: ${rep.notMerchantSide} indexed merchant(s) with no merchant-side blocker skipped · ${rep.ingestUnknown} with no index row — ingestion UNKNOWN, not listed · `
      + `${rep.olderThanWindow} reverted before the window (not listed) · ${rep.revertedAtUnknown} with no revert time — age UNKNOWN, not listed · `
      + `Discussion read for ${rep.read} merchant-side merchant(s); ${rep.notRead} NOT read — UNKNOWN, not "never reverted". Review each, then get the rollout changed.`],
    head,
    ...rep.rows.map(x => [
      x.adID, x.platform, x.owner, x.experience, x.state, x.band,
      x.merchantSide, x.revert.blockState, fmtPortalTs(x.revert.blockedAt) || x.revert.blockedAt, x.revert.blockedBy || "(not stated)",
      x.revert.reason || "none stated", x.revert.fromState,
      fmtPortalTs(x.revert.unblockedAt) || x.revert.unblockedAt,
      x.revert.unblockedBy || "UNKNOWN — no user stated", x.revert.unblockVia, x.revert.toState,
      x.rolloutPct === undefined ? "" : x.rolloutPct === null ? "" : x.rolloutPct, x.rollout,
      x.safetyStatus, x.source,
    ]),
  ]);
  ws["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 36 }, { wch: 10 }, { wch: 16 }, { wch: 6 },
    { wch: 28 }, { wch: 18 }, { wch: 20 }, { wch: 18 }, { wch: 30 }, { wch: 16 },
    { wch: 20 }, { wch: 34 }, { wch: 22 }, { wch: 16 }, { wch: 9 }, { wch: 44 }, { wch: 14 }, { wch: 16 }];
  if (ws["!ref"]) {
    const rg = XLSX.utils.decode_range(ws["!ref"]);
    ws["!autofilter"] = { ref: XLSX.utils.encode_range({ s: { r: 2, c: 0 }, e: rg.e }) };
  }
  XLSX.utils.book_append_sheet(wb, ws, "Block Reverted");
}

/** Summary lines for Block Reverted — shared by both workbooks. */
function blockRevertSummaryAoa(rep: BlockRevertReport): (string | number)[][] {
  const n = (re: RegExp) => rep.rows.filter(x => re.test(x.revert.blockState)).length;
  const shop = rep.rows.filter(x => /^shopify$/i.test(x.platform)).length;
  return [
    [`BLOCK REVERTED ('Block Reverted') — Merchant-Side Ingestion only, last block ended by automation in the last ${rep.windowHours}h`, rep.rows.length,
      `Blocked on Safety ${n(/safety/i)} · Blocked on Merchant ${n(/merchant/i)} — review, then change the rollout`],
    [`  ↳ Shopify — rollout via ${ROLLOUT_OWNER_SHOPIFY}`, shop, ""],
    [`  ↳ non-Shopify — NOT ${ROLLOUT_OWNER_SHOPIFY} (Shopify only)`, rep.rows.length - shop, "rollout owner UNKNOWN"],
    ["  ↳ unblocked by a person (not listed)", rep.humanUnblocked, "a decision, not a revert"],
    ["  ↳ Discussion NOT read", rep.notRead, "UNKNOWN — never counted as not reverted"],
    ["  ↳ skipped — no merchant-side blocker", rep.notMerchantSide, "not on Merchant-Side Ingestion"],
    ["  ↳ skipped — not indexed (ingestion UNKNOWN)", rep.ingestUnknown, "no index row — never read as not merchant-side"],
    [`  ↳ skipped — reverted before the last ${rep.windowHours}h`, rep.olderThanWindow, `window starts ${fmtPortalTs(rep.since) || rep.since}`],
    ["  ↳ skipped — no revert time (age UNKNOWN)", rep.revertedAtUnknown, "never read as outside the window"],
  ];
}

/**
 * The onboarding-diagnostic column block appended to many sheets (Merchant-Side Ingestion,
 * Product Index, Test Failed, …) — `onbCells()` fills it, `ONB_WIDTHS` sizes it. Keep the
 * three in the same order.
 */
const ONB_HEADERS = [
  "Step to Fix",                      // leftmost of the block on purpose — the answer
  "Onboarding Overall Time (no enrichment)",
  "Onboarding Start Time",
  "Onboarding Complete?",
  "Failed / Skipped Steps (Onboarding tab)",
  // ── Double verification — on EVERY sheet, because a false error is misleading
  // wherever it is read, not only on the sheet that happens to list steps.
  "Verification",                     // filter: "1 FALSE" / "1 disputed" / "Not verified"
  "False Errors (verified stale)",    // WHICH reported errors are not real, and why
  "Attempt Integrity",                // "" when the payload describes one clean run
];
const ONB_WIDTHS  = [{ wch: 64 }, { wch: 30 }, { wch: 26 }, { wch: 34 }, { wch: 70 },
                     { wch: 30 }, { wch: 70 }, { wch: 70 }];
/** The ONB_HEADERS cells for one merchant; `pr` undefined ⇒ mostly blanks / "N/A" (not indexed). */
const onbCells = (pr: PiRow | undefined): (string | number)[] => [
  stepToFix(pr),
  onboardingOverallLabel(pr),
  fmtPortalTs(pr?.onboardingStartAt) || "N/A",
  pr?.allSteps?.length ? (pr.onboardingComplete ? "Complete" : "Incomplete — awaiting completion of all steps") : "",
  notOkSteps(pr).map(stepTabLine).join("\n"),
  verificationVerdict(pr),
  falseErrorSteps(pr).map(s => `${s.stepName} (step reads ${s.status || "?"}) — ${(s.errorMessage || "").replace(/\s+/g, " ").trim().slice(0, 180)}`).join("\n"),
  attemptNote(pr),
];

/** What the Summary reconciles against — the in-scope rows only; `probed: null` = sweep not run. */
export interface MerchantIngestStats {
  total: number; undetermined: number; alsoClientBlocked: number;
  alsoOurs: number; oursAds: string[]; byKind: [string, number][];
  outOfScopeRows: number; probed: number | null;
}

/**
 * THE `Merchant-Side Ingestion` sheet — one builder for the full export and the
 * retrigger-only (Waitlisted) workbook (2026-11-05, ops: "the Waitlisted run needs the
 * merchant issue too"), so the two can never classify one merchant two ways (§5).
 * `foundIn` / `scopeHeader` let a population that has no out-of-scope sweep say so in
 * its own words; everything else — verdict, Recommended State Change, columns — is shared.
 */
export function merchantSideIngestionSheet(o: {
  pi: PiRow[]; piOutOfScope: PiRow[] | null; stateOf: (adID: string) => string; hasExpKey: boolean;
  foundIn?: string; scopeHeader?: string;
}): { ws: XLSX.WorkSheet; stats: MerchantIngestStats } {
  // @returns the finished worksheet (Platform inserted) and the in-scope stats the Summary reconciles
  const { pi, piOutOfScope } = o;
  const miHead = ["adID", "Scope", "Band", "Status",
                  // 2026-09-22, ops: "if issue is from Merchant side, then i need to moving
                  // to Blocked on Merchant". The verdict is already on this row — this
                  // column just says what to DO with it, and never says "move" on a cause
                  // the portal did not determine.
                  "Recommended State Change",
                  "Blocker Kind", "Cause", "What The Merchant Must Do",
                  "Cause Determined?", "Storefront Host", "Evidence (portal)",
                  "Ingestion Steps Affected", "Product Index", "Also on Client Blocked?",
                  // The same step also carried a failure that is OURS. The merchant-side
                  // cause still blocks the ingest and still decides — but this merchant is
                  // excluded from every work sheet now, so our failure would leave with
                  // them if it were not named here. Filter this column to get it back.
                  "⚠ Also OURS (not the merchant's)",
                  "Blocker (verbatim)", "All Ingestion Errors (verbatim)", ...ONB_HEADERS];
  /**
   * The `Recommended State Change` cell for a merchant still in a worked band.
   *
   * Precedence: a browser verdict beats the portal's wording, because the wording is a
   * hint and the browser is the finding (§7B). Everything else falls back to the
   * determined/undetermined rule that was here before the probe existed — including
   * when the probe DID NOT RUN, which is UNKNOWN and must change no verdict.
   */
  function sfCell(adID: string, determined: boolean): string {
    const p = storefrontProbes?.get(adID);
    if (p?.verdict === "INACCESSIBLE")
      return `MOVE to Store Unavailable — browser CONFIRMED down ${p.probedAt.slice(0, 10)}: ${p.reason}`;
    if (p?.verdict === "ACCESSIBLE")
      return "Do NOT move — the browser found the storefront UP; the portal's blocker is not a dead store";
    if (p?.verdict === "REVIEW")
      return `Confirm by hand — the browser could not decide (${p.reason})`;
    return determined
      ? "MOVE to Blocked on Merchant — the merchant must act; nothing here is ours to fix"
      : "Confirm first — the portal names no single cause; investigate, then move";
  }

  const miRows: { sort: string; cells: (string | number)[] }[] = [];
  const miByKind = new Map<string, number>();
  let miUndetermined = 0;
  let miAlsoClientBlocked = 0;
  let miAlsoOurs = 0;
  let miOutOfScopeRows = 0;
  const miOursAds: string[] = [];
  // In-scope first (they are the standing worklist), then the opt-in out-of-scope sweep.
  const miSource: { row: PiRow; inScope: boolean }[] = [
    ...pi.map(row => ({ row, inScope: true })),
    ...(piOutOfScope ?? []).map(row => ({ row, inScope: false })),
  ];
  for (const { row: r, inScope: rowInScope } of miSource) {
    // Only merchants with a merchant-side ingestion blocker appear on this sheet.
    const mb = merchantIngestBlocker(r);
    if (!mb) continue;
    const state = o.stateOf(r.adID);
    const band  = statePriority(state);
    if (rowInScope) {
      // Only the in-scope population feeds the stats the Summary reconciles against.
      miByKind.set(mb.label, (miByKind.get(mb.label) ?? 0) + 1);
      if (!mb.determined) miUndetermined++;
    } else {
      miOutOfScopeRows++;
    }
    const alsoCb = isClientBlocked(r);
    if (alsoCb && rowInScope) miAlsoClientBlocked++;
    if (mb.oursAlso && rowInScope) { miAlsoOurs++; miOursAds.push(`${r.adID} (${mb.oursAlso})`); }
    miRows.push({
      // in scope first, then determined causes (actionable today), then grouped by kind
      sort: `${rowInScope ? "0" : "1"}|${mb.determined ? "0" : "1"}|${mb.kind}|${r.adID}`,
      cells: [
        r.adID,
        // ⚠ EVERY row on this sheet is blocked, so NONE of them is in scope — a blocker
        // outranks the state, Shipped included (2026-09-21, ops). This column says which
        // population the row was FOUND in; it never says the merchant is workable.
        rowInScope
          ? (o.foundIn ?? "Out of scope — blocked (found in the main scan)")
          : "Out of scope — state/eligibility carve-out (opt-in probe) — merchant side still theirs to fix",
        band.pri === null ? (state ? "Unknown band" : "Unknown — no Status in the extract") : `P${band.pri}`,
        state || "unknown — no Status in the extract",
        // Only a DETERMINED merchant-side cause on a merchant still being worked is a
        // move. An undetermined one (non-JSON page · empty catalogue) is a conversation
        // first: moving a merchant to Blocked on Merchant off a guess parks them.
        norm(state) === "blockedonmerchant" ? "Already Blocked on Merchant"
          : !state ? "UNKNOWN — no Status in the extract; check the portal before moving"
          : band.pri === null ? `No — state "${state}" is not a band this tool knows`
          : ![1, 2, 3].includes(band.pri) ? `No — already out of the working scope (${band.label})`
          // A BROWSER-CONFIRMED dead storefront is the one case where the destination is
          // Store Unavailable rather than Blocked on Merchant — the merchant has nothing
          // left to act on. It outranks the lines below because it is the stronger
          // evidence: the portal's wording was the hint, the browser is the finding.
          // ACCESSIBLE is just as decisive in the other direction — the shop is UP, so
          // whatever the portal said, this is not a store-gone case.
          : sfCell(r.adID, mb.determined),
        mb.kind,
        mb.label,
        mb.action,
        // Two flavours of NO, and they are not the same investigation: the portal named
        // nothing at all (non-JSON page), or it named TWO causes and chose neither
        // (zero products — an empty sales channel, or credentials that cannot see it).
        mb.determined ? "Yes"
          : mb.kind === "no_products"
            ? "NO — the portal names TWO causes and chooses neither (no ACTIVE products on the app's sales channel · credentials that do not reach them); check our app's scopes before mailing"
            : "NO — the portal names no cause; investigate before mailing the merchant",
        mb.host || "(not named in the error)",
        mb.evidence || "(none reported)",
        mb.steps.join(" · "),
        r.statusLabel,
        alsoCb ? "Yes — also on Client Blocked (Re-OAuth)" : "No",
        mb.oursAlso || "",
        mb.reason,
        mb.allReasons,
        ...onbCells(r),
      ],
    });
  }
  miRows.sort((a, b) => a.sort.localeCompare(b.sort));
  // Written even when EMPTY, so "no rows" reads as *no merchant-side blocker was found*
  // rather than *the classifier never ran*.
  //
  // The sweep's own state goes in the Scope COLUMN HEADER, not a footer row: this sheet
  // carries an autofilter over its whole range, so a note row would sort and filter with
  // the data. A header is always visible, is never mistaken for a merchant, and keeps
  // "the sweep did not run" (UNKNOWN) off the face of a sheet that would otherwise read
  // as "no carved-out merchant has a blocker".
  miHead[1] = o.scopeHeader ?? (piOutOfScope === null
    ? "Scope — ⚠ OUT-OF-SCOPE SWEEP NOT RUN (UNKNOWN, not zero): tick “also probe out-of-scope” before the index run"
    : `Scope — out-of-scope sweep ran: ${(piOutOfScope ?? []).length} carved-out MCP merchant(s) probed, ${miOutOfScopeRows} with a blocker`
      + (o.hasExpKey ? "" : " · ⚠ no Experience column, so MCP membership is UNVERIFIED"));
  const miAoa: (string | number)[][] = [miHead, ...miRows.map(r => r.cells)];
  const wsMi = XLSX.utils.aoa_to_sheet(withPlatformCol(miAoa));
  wsMi["!cols"] = [{ wch: 42 }, { wch: 46 }, { wch: 13 }, { wch: 12 }, { wch: 30 }, { wch: 66 }, { wch: 18 }, { wch: 20 }, { wch: 46 }, { wch: 76 },
                   { wch: 30 }, { wch: 30 }, { wch: 46 }, { wch: 40 }, { wch: 22 }, { wch: 34 },
                   { wch: 34 }, { wch: 100 }, { wch: 100 }, ...ONB_WIDTHS];
  addAutoFilter(wsMi);
  return { ws: wsMi, stats: {
    total: miRows.length,
    undetermined: miUndetermined,
    alsoClientBlocked: miAlsoClientBlocked,
    alsoOurs: miAlsoOurs,
    oursAds: miOursAds,
    byKind: [...miByKind.entries()].sort((a, b) => b[1] - a[1]),
    outOfScopeRows: miOutOfScopeRows,
    probed: piOutOfScope === null ? null : (piOutOfScope ?? []).length,
  } };
}

// ── Bug Fixing Worklist (bug-fixing.ts, 2026-11-12, ops) ─────────
// One action per merchant. Every input is read through the classifier the rest of the
// export already uses; `bugFixAction` only chooses between their answers.
/**
 * The Bug Fixing Worklist's verdicts (§7g): for each merchant in `rowByAd`, assemble a
 * `BugFixInput` from the existing classifiers (merchant-side, JS disabled, verified failed
 * step, guardrail-checked missing steps, enrichment, last test, last fix) and let
 * `bugFixAction()` (bug-fixing.ts) choose ONE action. Sorted by BUG_FIX_ORDER.
 * Unread payload / Discussion are passed through as such, so bugFixAction answers UNKNOWN.
 */
export function bugFixVerdicts(result: ParsedResult, pi: PiRow[] | null, msRows: MissingStepRow[], rowByAd: Map<string, RawRow>):
    { adID: string; pr: PiRow | undefined; v: BugFixVerdict; inp: BugFixInput }[] {
  const { e2Key, statusKey } = result;
  const piByAd = new Map((pi ?? []).map(r => [r.adID, r]));
  const green = new Set(computeGreenReady(result, pi ?? [], () => true, true).map(r => cellVal(r, result.adIdKey)));
  const bvBad = new Set(result.brandVoiceMissing.map(r => cellVal(r, result.adIdKey)));
  const ccBad = new Set(result.clientConfigMissing.map(r => cellVal(r, result.adIdKey)));
  // Missing steps MISSING for (almost) the whole population are stale expectations, not actions (§4b).
  const fleetWide = fleetWideRollupMissing([...(pi ?? [])].filter(r => rowByAd.has(r.adID)));
  const ledger = loadLedger();
  const ledgerByAd = new Map<string, LedgerEntry[]>();
  // adID (lower-cased) → its hub-ledger entries.
  for (const e of ledger) { const k = e.adID?.toLowerCase(); if (k) (ledgerByAd.get(k) ?? ledgerByAd.set(k, []).get(k)!).push(e); }
  const msByAd = new Map<string, MissingStepRow[]>();
  for (const m of msRows) (msByAd.get(m.adID) ?? msByAd.set(m.adID, []).get(m.adID)!).push(m);

  return [...rowByAd.keys()].map(adID => {
    const pr = piByAd.get(adID);
    const row = rowByAd.get(adID);
    // "read" = we have a usable onboarding payload for this merchant.
    const read = !!pr && pr.verdict !== "unknown" && pr.verdict !== "fetch_error";
    const mb = merchantIngestBlocker(pr);
    const fo = isFullyOnboarded(pr);
    // Fully Onboarded ⇒ failed-step leftovers are stale (§4) and not offered as the action.
    // Enrichment Stage 2 NotStarted / Queued / In Progress below Live is BY DESIGN — the same
    // enrichS2Route() the coverage lane reads (§5: one rule, two surfaces), never "FIX STEP".
    const state = row ? cellVal(row, statusKey) : "";
    const failed = fo ? undefined : verifiedFailedSteps(pr).find(s => s.verified !== "stale"
      && !(s.stepName === ENRICH_S2_STEP && enrichS2Route(state, s.errorMessage || "").route === "by_design"));
    const enr = enrichmentVerdictFor(pr, e2Key && row ? cellVal(row, e2Key) : "");
    // Newest fix: the hub ledger or a Discussion manual trigger, whichever is later — newestFix() (bug-fixing.ts), the
    // same rule Test Failed › Changed After Last Test? reads.
    const lastFix = newestFix(ledgerByAd.get(adID.toLowerCase()) ?? [], pr?.manualTriggers);
    // The pipeline's newest answer "Enrichment was skipped (reason: woocommerce_zero_publish)" ends the matter (2026-12-29):
    // Enrichment Missing is expected then, so it is not a not-green signal; anything else still is.
    const noAct = enr === "Missing" ? noActionSkipOf(pr?.enrichSkips) : undefined;
    const notGreen = [
      !pr ? "not indexed" : pr.verdict !== "pass" && !fo ? `Product Index ${pr.verdict}` : "",
      !fo && (pr?.failedSteps?.length ?? 0) ? `${pr!.failedSteps!.length} failed step(s)` : "",
      !fo && (pr?.missingRequired?.length ?? 0) ? `missing: ${pr!.missingRequired!.join(", ")}` : "",
      enr !== "Completed" && !noAct ? `Enrichment ${enr}` : "",
      bvBad.has(adID) ? "BrandVoice not enabled" : "",
      ccBad.has(adID) ? "ClientConfig not enabled" : "",
    ].filter(Boolean).join(" · ");
    const inp: BugFixInput = {
      read, discussionRead: pr?.discussionRead === true,
      ...(mb ? { merchantSide: { label: mb.label, determined: mb.determined, action: mb.action } } : {}),
      jsDisabled: jsDisabledReason(pr, row),
      ...(failed ? { failedStep: { name: failed.stepName, error: (failed.errorMessage || "").replace(/\s+/g, " ").trim().slice(0, 300) } } : {}),
      missing: (msByAd.get(adID) ?? [])
        .filter(m => !m.expected && !fleetWide.has(m.step))
        .map(m => ({ step: m.step, stepKey: m.stepKey, fire: m.autoEligible, guard: m.guard, why: m.guardWhy,
          resolution: missingStepResolution({ step: m.step, stepKey: m.stepKey, code: m.guardCode, guardWhy: m.guardWhy,
            lastTriggered: m.lastTriggered, triggerCount: m.triggerCount, triggerSource: m.triggerSource, discardedNote: m.discardedNote }),
          history: m.discussionRead === false ? "UNKNOWN — Discussion not read"
            : [m.manualNote, m.discardedNote ? `DISCARDED: ${m.discardedNote}` : ""].filter(Boolean).join(" · ") || "none on record" })),
      enrichment: enr,
      test: { status: pr?.testStatus, finishedAt: pr?.testFinishedAt ?? "", unavailable: pr?.testUnavailable ?? "" },
      lastFixAt: lastFix?.at ?? "", lastFixWhat: lastFix?.what ?? "",
      enteredAt: pr?.bugFixStay ? pr.bugFixStay.enteredAt : undefined,
      green: green.has(adID), notGreen,
      ...(noAct ? { noActionSkip: noActionSkipLabel(noAct) } : {}),
    };
    return { adID, pr, v: bugFixAction(inp), inp };
  }).sort((a, b) => BUG_FIX_ORDER.indexOf(a.v.action) - BUG_FIX_ORDER.indexOf(b.v.action) || a.adID.localeCompare(b.adID));
}

/** Writes the "Bug Fixing Worklist" sheet (and its Summary lines into `wsSum`) for the bugfix workbook. */
function appendBugFixingSheets(wb: XLSX.WorkBook, wsSum: XLSX.WorkSheet, result: ParsedResult, pi: PiRow[] | null,
                               msRows: MissingStepRow[], rowByAd: Map<string, RawRow>): void {
  const rows = bugFixVerdicts(result, pi, msRows, rowByAd);
  const ts = (s: string) => fmtPortalTs(s) || s || "";
  // Whole days since an ISO time; unparseable / absent ⇒ "UNKNOWN", never 0.
  const days = (s: string | undefined) => s && Number.isFinite(Date.parse(s)) ? Math.floor((Date.now() - Date.parse(s)) / 86_400_000) : "UNKNOWN";
  const aoa: (string | number)[][] = [[
    "adID", "Action", "Why", "Target (step / signal)", "Test Result", "Test Finished", "Test vs Last Fix", "Last Fix",
    "In Bug Fixing Since", "Days in Bug Fixing", "Moved In By", "Moved By Automation?", "From State", "Via / Reason",
    "Readiness Green (Fully Onboarded trusted)", "Not Green Because", "Enrichment", "Missing Steps (real)", "Merchant-Side Blocker",
    "JS Disabled", "Test Timeline (verbatim)",
    // 2026-12-09, ops: "what step is missing and how we can resolve it — Onboarding Status
    // Details and the Discussion for more detail, and check the readiness".
    "Missing Step → How to Resolve", "Missing Step — Discussion History",
    "Onboarding Status (portal)", "Onboarding Status Details (verbatim)", "Failed Steps (verified, verbatim error)",
    "Readiness — Safety", "Readiness — EnrichmentStage2", "Readiness — BrandVoice", "Readiness — ClientConfig",
    "Readiness — Webhooks", "Readiness — IsJSEnabled", "Product Index",
  ]];
  const { safetyKey, cosmosKey, e2Key, bvKey, ccKey } = result;
  const yesNo = (k: string, r: RawRow | undefined) => !k ? "UNKNOWN — no column" : !r ? "" : isEmpty(cellVal(r, k)) ? "NOT enabled" : "Enabled";
  for (const { adID, pr, v, inp } of rows) {
    const rb = rowByAd.get(adID);
    const st = pr?.bugFixStay;
    const tr = inp.test;
    aoa.push([
      adID, v.action, v.why, v.target,
      tr.unavailable ? `UNKNOWN — ${tr.unavailable}` : tr.status ?? "UNKNOWN — not read",
      ts(tr.finishedAt), v.freshness,
      inp.lastFixAt ? `${ts(inp.lastFixAt)} — ${inp.lastFixWhat}` : (pr?.manualTriggers === undefined ? "UNKNOWN — Discussion not read" : "none on record"),
      st === undefined ? "UNKNOWN — Discussion not read" : st === null ? "no transition on record" : ts(st.enteredAt),
      st ? days(st.enteredAt) : "UNKNOWN",
      st ? st.by || "(not stated)" : "",
      st ? (st.automated === null ? "UNKNOWN" : st.automated ? "Yes" : "No — a person") : "",
      st ? st.fromState : "", st ? [st.via, st.reason].filter(Boolean).join(" — ") : "",
      inp.green ? "Yes" : "No", inp.notGreen, inp.enrichment,
      inp.missing.map(m => `${m.step}: ${m.guard}`).join("\n"),
      inp.merchantSide ? `${inp.merchantSide.label}${inp.merchantSide.determined ? "" : " (UNDETERMINED)"}` : "",
      inp.jsDisabled, tr.status === "fail" ? formatTimeline(pr?.testTimeline) : "",
      inp.missing.map(m => `${m.step}: ${m.resolution ?? ""}`).join("\n"),
      inp.missing.map(m => `${m.step}: ${m.history ?? ""}`).join("\n"),
      pr ? [onboardingRollupLabel(pr), onboardingProgress(pr)].filter(Boolean).join(" — ") : "UNKNOWN — not indexed",
      pr?.onboardingStatusDetail || (pr ? "(no rollup text)" : ""),
      pr ? (verifiedFailedSteps(pr).map(f => `${f.stepName} [${f.verified}]: ${(f.errorMessage || "no error text").replace(/\s+/g, " ").trim().slice(0, 300)}`).join("\n") || "none") : "",
      safetyKey && rb ? (safetyShown(cellVal(rb, safetyKey), cosmosKey ? cellVal(rb, cosmosKey) : undefined) || "Not Run") : safetyKey ? "" : "UNKNOWN — no column",
      e2Key && rb ? (cellVal(rb, e2Key) || "(blank)") : e2Key ? "" : "UNKNOWN — no column",
      yesNo(bvKey, rb), yesNo(ccKey, rb),
      pr?.webhookSkipped ? "NOT CHECKED (UNKNOWN)" : pr?.webhookVerdict ? `${pr.webhookVerdict}${pr.webhookDetail ? ` — ${pr.webhookDetail}` : ""}` : "UNKNOWN",
      portalJsFlag(rb) || "(blank — UNKNOWN)",
      pr ? pr.statusLabel || pr.verdict : "not indexed",
    ]);
  }
  const ws = XLSX.utils.aoa_to_sheet(withPlatformCol(aoa));
  ws["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 28 }, { wch: 90 }, { wch: 26 }, { wch: 12 }, { wch: 20 }, { wch: 12 }, { wch: 50 },
                 { wch: 20 }, { wch: 10 }, { wch: 26 }, { wch: 12 }, { wch: 18 }, { wch: 40 }, { wch: 12 }, { wch: 60 }, { wch: 12 },
                 { wch: 50 }, { wch: 40 }, { wch: 40 }, { wch: 90 },
                 { wch: 90 }, { wch: 70 }, { wch: 30 }, { wch: 70 }, { wch: 90 },
                 { wch: 30 }, { wch: 18 }, { wch: 14 }, { wch: 14 }, { wch: 40 }, { wch: 14 }, { wch: 18 }];
  addAutoFilter(ws);
  XLSX.utils.book_append_sheet(wb, ws, "Bug Fixing Worklist");

  // The "Test Runner Queue" sheet and GET /mcp/bugfix-queue were retired with the Test Runner
  // tab (2026-12-02, archive/). RE-RUN TEST / FIX TEST still read on the worklist above.

  // Summary block: one count per action, in BUG_FIX_ORDER, appended at the bottom (origin -1).
  const by = new Map<string, number>();
  for (const r of rows) by.set(r.v.action, (by.get(r.v.action) ?? 0) + 1);
  XLSX.utils.sheet_add_aoa(wsSum, [
    [],
    ["BUG FIXING WORKLIST ('Bug Fixing Worklist') — one action per merchant", rows.length, "first match wins: UNKNOWN → merchant-side → JS disabled → failed step → missing step → enrichment → test"],
    ...BUG_FIX_ORDER.filter(a => by.has(a)).map(a => [`  ${a}`, by.get(a)!, ""] as (string | number)[]),
  ], { origin: -1 });
}

// ════════════════════════════════════════════════════════════════════════════════════
// ── Retrigger-only workbook (Waitlisted · Bug Fixing · Pending) + Resolved Since Last Run ──
// ════════════════════════════════════════════════════════════════════════════════════
//
// ── Resolved Since Last Run (issue-tracker.ts, 2026-11-11, ops) ─────────────────────
// Every issue the PREVIOUS run of this dataset had, and what became of it — plus what is
// NEW. "Retriggered" = the hub ledger or the Discussion, between the two runs. Written even
// when there is nothing to compare, and then says why (§0).
/**
 * Writes "Resolved Since Last Run" (§4 "A retrigger is judged by the NEXT RUN") into `wb` —
 * shared by both workbooks. `result.issueDiff` absent ⇒ a one-row sheet carrying
 * `issueDiffNote` (why there is no comparison), never an empty "nothing resolved".
 */
export function resolvedSinceLastRunSheet(wb: XLSX.WorkBook, result: ParsedResult, adIdKey: string): void {
  const d = result.issueDiff;
  const rsAoa: (string | number)[][] = [];
  if (!d) {
    rsAoa.push(["adID", "Note"], ["", result.issueDiffNote ?? "Not compared — not a live run (an uploaded workbook keeps no run history)."]);
  } else {
    rsAoa.push([
      adIdKey, "Outcome", "Issue", "Detail", "Retriggered Between Runs", "Triggers (ledger + Discussion)",
      "State Then", "State Now", "What It Means",
    ]);
    // A blank Triggers cell said nothing (2026-12-07: 1,674 of 1,674 blank, and it read as a
    // broken matcher). It names the window it searched, or why no retrigger can apply.
    const win = `${fmtPortalTs(d.prevTs) || d.prevTs} → ${fmtPortalTs(d.curTs) || d.curTs}`;
    for (const r of d.rows) {
      const trig = r.triggers
        || (r.cat === "Test" ? "n/a — the portal test is re-run by hand, never retriggered"
          : `none between the two runs (${win})`);
      rsAoa.push([r.adID, r.outcome, r.cat, r.detail, r.retriggered, trig, r.stateBefore, r.stateNow, r.meaning]);
    }
  }
  const ws = XLSX.utils.aoa_to_sheet(withPlatformCol(rsAoa));
  ws["!cols"] = [{ wch: 42 }, { wch: 18 }, { wch: 14 }, { wch: 22 }, { wch: 50 }, { wch: 20 }, { wch: 60 }, { wch: 18 }, { wch: 18 }, { wch: 70 }];
  addAutoFilter(ws);
  XLSX.utils.book_append_sheet(wb, ws, "Resolved Since Last Run");
}

/**
 * The RETRIGGER-ONLY workbook (LiveDataset.retriggerOnly). Four sheets, nothing else:
 *   Summary            — population, counts, the guardrail's arithmetic (fire + held = rows)
 *   Retrigger Now      — the steps `stepRetriggerDecision` CLEARS: MISSING + never triggered
 *   Held by Guardrail  — every other missing step, by its named refusal (written even empty)
 *   Not Indexed        — in-scope merchants with no PiRow: UNKNOWN, never "no missing steps"
 * (+ Step Matrix — the full export's grid, same builder, this population.)
 * Rows come from `missingStepRows` — the SAME function and the same gate the Merchant
 * Fixer's write path reads — so this list cannot promise a write the fixer refuses.
 */
// (The block above documents buildRetriggerOnlyExcel further down — it sits above this banner.)
// ── Pending Worklist (2026-11-18, ops) ──────────────────────────────────────────
//
// One row per Pending Analysis merchant (MCP + non-MCP): the portal state beside Cosmos `status`, the
// onboarding errors (verified, earliest first), and the guardrail's verdict on every missing
// step. It CHOOSES between existing readings and re-derives none: missing steps and their
// retrigger verdicts are the SAME `msRows` the Retrigger Now / Held sheets print, so the
// worklist can never promise a retrigger the fixer refuses. No PiRow ⇒ UNKNOWN, never clean.

/** Column widths for the Pending Worklist sheet (one per header in pendingWorklistAoa). */
export const PENDING_WORKLIST_WIDTHS = [42, 12, 12, 18, 18, 34, 30, 14, 60, 80, 10, 26, 50, 50, 70, 50, 70];
// Worst action first — the sheet's sort order and the Summary's row order.
const PENDING_ACTION_ORDER = ["BLOCKED ON SAFETY", "UNKNOWN", "MERCHANT-SIDE", "FIX STEP", "RETRIGGER", "HUMAN", "CHECK STATE", "NO ISSUE"] as const;
type PendingAction = typeof PENDING_ACTION_ORDER[number];

/** Portal state vs Cosmos `status`, in words. Blank Cosmos is UNKNOWN, never a match. */
export function stateVsCosmos(state: string, cosmos: string): string {
  // Compare with separators stripped: "Pending Analysis" == "PendingAnalysis" == "pending_analysis".
  const n = (s: string) => s.replace(/[\s_-]+/g, "").toLowerCase();
  if (!cosmos.trim()) return "UNKNOWN — no Cosmos status";
  if (n(cosmos) === n(state)) return "SAME";
  if (/^onboarded$/i.test(cosmos.trim())) return `DIFFERENT — Cosmos says Onboarded: the MerchantPortal state looks stale`;
  return `DIFFERENT — Cosmos says ${cosmos.trim()}`;
}

/**
 * The Pending Worklist rows (§7i) + its Summary block. One row per in-scope merchant; action,
 * first match: UNKNOWN (no PiRow) → MERCHANT-SIDE → FIX STEP (verified failure, not Fully
 * Onboarded) → RETRIGGER (guardrail allows) → HUMAN (held) → CHECK STATE (Cosmos differs) →
 * NO ISSUE. Every onboarding column of an unindexed merchant reads "UNKNOWN — not indexed".
 */
export function pendingWorklistAoa(
  result: ParsedResult, pi: PiRow[] | null, msRows: MissingStepRow[], rowByAd: Map<string, RawRow>,
): { aoa: (string | number)[][]; summary: (string | number)[][] } {
  const { statusKey, cosmosKey, expKey } = result;
  const piByAd = new Map((pi ?? []).map(r => [r.adID, r]));
  const msByAd = new Map<string, MissingStepRow[]>();
  for (const m of msRows) msByAd.set(m.adID, [...(msByAd.get(m.adID) ?? []), m]);
  // Safety Check Unsafe with no ATS override (2026-12-16, ops): Pending follows an uninstall and a reinstall,
  // so the merchant goes to Blocked on Safety — the same rule Today's move reads (realUnsafeTodo).
  // A Cosmos "Onboarded" record in Pending is from before the reinstall — it clears nothing.
  const ruRep = realUnsafeRows(result);
  const unsafeToBos = new Map([...ruRep.real, ...ruRep.cosmosOnboarded.filter(c => isPendingState(c.state))]
    .filter(x => realUnsafeTodo(x.state, portalJsFlag(rowByAd.get(x.adID))) === "move_bos").map(x => [x.adID, x]));

  const rows = result.inScopeAdIds.map(a => {
    const raw    = rowByAd.get(a) ?? {};
    const state  = cellVal(raw, statusKey);
    const cosmos = cosmosKey ? extractCosmosStatus(cellVal(raw, cosmosKey)).trim() : "";
    const vs     = cosmosKey ? stateVsCosmos(state, cosmos) : "UNKNOWN — no CosmosMetadata column";
    const pr     = piByAd.get(a);
    const ms     = msByAd.get(a) ?? [];
    const fire   = ms.filter(m => m.autoEligible);
    const held   = ms.filter(m => !m.autoEligible);
    const real   = verifiedFailedSteps(pr);
    const mb     = isMerchantBlocked(pr) ? merchantBlockedReason(pr) || "merchant-side" : "";
    const U = "UNKNOWN — not indexed";

    let action: PendingAction, next: string;
    const ru = unsafeToBos.get(a);
    if (ru) { action = "BLOCKED ON SAFETY"; next = `Safety Check ${ru.safetyStatus || "Unsafe"}, no ATS override — move to Blocked on Safety (Today › Move); nothing is retriggered`; }
    else if (!pr) { action = "UNKNOWN"; next = "Step table not read — re-run the pull; never read as 'no issue'"; }
    else if (mb) { action = "MERCHANT-SIDE"; next = `Theirs to fix: ${mb}`; }
    else if (real.length && !isFullyOnboarded(pr)) { action = "FIX STEP"; next = stepToFix(pr); }
    else if (fire.length) { action = "RETRIGGER"; next = `Retrigger ${fire.map(m => m.step).join(", ")} — Merchant Fixer → 'Pending Analysis' with P5 ticked`; }
    else if (held.length) { action = "HUMAN"; next = `Missing but held: ${held.map(m => `${m.step} (${m.guard.replace(/^No — /, "")})`).join("; ")}`; }
    else if (vs.startsWith("DIFFERENT")) { action = "CHECK STATE"; next = vs; }
    else { action = "NO ISSUE"; next = "No onboarding error or missing step found — check why it sits in Pending Analysis"; }

    return { action, line: [
      a, platformOf(a), expKey ? (cellVal(raw, expKey) || "(blank)") : "UNKNOWN — no Experience column",
      state || "(blank)", cosmos || "(blank)", vs,
      pr ? onboardingRollupLabel(pr) || "UNKNOWN — no verdict" : U,
      pr ? onboardingProgress(pr) ?? "" : U,
      pr ? stepToFix(pr) || (real.length ? "" : "none failed") : U,
      pr ? real.map(stepTabLine).join("\n") : U,
      pr ? falseErrorSteps(pr).length : U,
      pr ? verificationVerdict(pr) : U,
      pr ? (ms.map(m => m.step).join("\n") || "none") : U,
      pr ? (fire.map(m => `${m.step} → ${m.stepKey}`).join("\n") || "—") : U,
      pr ? (held.map(m => `${m.step} — ${m.guard}: ${m.guardWhy}`).join("\n") || "—") : U,
      pr ? (mb || "No") : U,
      `${action}: ${next}`,
    ] as (string | number)[] };
  }).sort((x, y) => PENDING_ACTION_ORDER.indexOf(x.action) - PENDING_ACTION_ORDER.indexOf(y.action)
                 || String(x.line[0]).localeCompare(String(y.line[0])));

  const aoa: (string | number)[][] = [[
    "adID", "Platform", "Experience", "Portal State", "Cosmos Status", "State vs Cosmos",
    "Onboarding (portal verdict)", "Partial / In Progress", "Step to Fix (earliest verified failure)",
    "Failed Steps (verified, verbatim)", "False Errors (excluded)", "Verification",
    "Missing Steps", "Retrigger Now (guardrail allows)", "Held by Guardrail (why)",
    "Merchant-side Blocker", "Next Action",
  ], ...rows.map(r => r.line)];

  // "k n · k n" tally of one column over every row, most frequent first.
  const tally = (f: (l: (string | number)[]) => string) =>
    [...rows.reduce((m, r) => m.set(f(r.line), (m.get(f(r.line)) ?? 0) + 1), new Map<string, number>())]
      .sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(" · ") || "—";
  const summary: (string | number)[][] = [
    ["PENDING WORKLIST ('Pending Worklist') — merchants", rows.length, pi ? "one row per merchant, worst action first" : "⚠ NO INDEX RUN — every onboarding / step column is UNKNOWN"],
    ...PENDING_ACTION_ORDER.map(a => [`  ↳ ${a}`, rows.filter(r => r.action === a).length, ""] as (string | number)[]),
    ["BY EXPERIENCE", "", tally(l => String(l[2]))],
    ["COSMOS STATUS", "", tally(l => String(l[4]))],
    ["  ↳ portal state ≠ Cosmos", rows.filter(r => String(r.line[5]).startsWith("DIFFERENT")).length, "filter 'State vs Cosmos' = DIFFERENT…"],
    ["  ↳ Cosmos status UNKNOWN", rows.filter(r => String(r.line[5]).startsWith("UNKNOWN")).length, "blank / unreadable — never counted as a match"],
  ];
  return { aoa, summary };
}

// @param pi  index-run PiRows; null ⇒ the workbook is still written and every count reads
//            UNKNOWN / NOT RUN rather than 0
// Sheet order: Summary · [Bug Fixing Worklist | Pending Worklist] · Retrigger Now · Held by
// Guardrail · Step Matrix · Onboarding Partial-In Progress · Merchant-Side Ingestion ·
// ProductIngestion Errors · Readiness · Real Unsafe · Not Eligible - Safe Onboarded · Block
// Reverted · Not Indexed · Resolved Since Last Run.
/** Export options. `shortNames`: the download's short tab names (sheet-names.ts) — the route sets it; tests read internal names. */
export interface ExportOpts { shortNames?: boolean;
  /** The LEAN download (2026-12-24, ops: "If export has unnecessary detail then we need redesign the export to less noise"):
   *  evidence-only rows are counted, not listed (leanWorkbook). Off = the full file (Classic, Full export, tests). Route: ?lean=1. */
  lean?: boolean }

/** What the lean download leaves out, part by part: every row is COUNTED on the guide (noteKind) and the Full export lists it. */
export const LEAN_RULES: readonly { part: string; why: string; keep?: "live" }[] = [
  { part: "Onboarding Ignored (Complete)", why: "the portal calls onboarding complete — their leftover step errors are ignored (§4)" },
  { part: "Enrichment Skipped (Discussion)", why: "a discarded trigger below Live — enrichment waits for Live by design; Shipped / Flighting rows are kept", keep: "live" },
  { part: "MerchantPortal UI Mismatch", why: "the portal contradicting itself — no count moves (§4); a diagnostic" },
];
/** Applies LEAN_RULES to the staged part sheets (before the merge) and drops the raw Index dump. Returns what was left out. */
export function leanWorkbook(wb: XLSX.WorkBook, stateOf: (adID: string) => string): { part: string; left: number; why: string }[] {
  const staged = STAGED.get(wb) ?? new Map<string, string>();
  const out: { part: string; left: number; why: string }[] = [];
  for (const rule of LEAN_RULES) {
    const ph = staged.get(rule.part);
    const ws = ph ? wb.Sheets[ph] : undefined;
    if (!ws) continue;
    const aoa = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, defval: "", raw: true });
    const head = (aoa[0] ?? []).map(h => String(h ?? ""));
    const ai = head.findIndex(h => /^adid$/i.test(h));
    const rows = aoa.slice(1).filter(r => r.some(v => v !== "" && v != null));
    const kept = rule.keep === "live" && ai >= 0 ? rows.filter(r => /^(shipped|flighting)$/i.test(stateOf(String(r[ai] ?? "")).trim())) : [];
    const left = rows.length - kept.length;
    if (!left) continue;
    const nws = XLSX.utils.aoa_to_sheet([head, ...kept]);
    nws["!cols"] = ws["!cols"];
    wb.Sheets[ph!] = nws;
    noteKind(wb, rule.part, `LEAN export: ${left} row${left === 1 ? "" : "s"} left out — ${rule.why}. The Full export lists them.`);
    out.push({ part: rule.part, left, why: rule.why });
  }
  if (wb.Sheets["Index"]) {
    const n = Math.max(0, (XLSX.utils.sheet_to_json(wb.Sheets["Index"], { header: 1 }) as unknown[]).length - 1);
    delete wb.Sheets["Index"]; wb.SheetNames = wb.SheetNames.filter(s => s !== "Index");
    out.push({ part: "Index", left: n, why: "the raw roster as pulled — Step Matrix and Readiness carry every merchant" });
  }
  return out;
}

export function buildRetriggerOnlyExcel(result: ParsedResult, pi: PiRow[] | null, opts: ExportOpts = {}): Buffer {
  const { adIdKey, statusKey, expKey, safetyKey, cosmosKey } = result;
  const pris   = msPrioritiesOf(result);
  // The Merchant Fixer segment + band this pull's writes go through. The two Blocked pulls fell back to "Waitlisted / P5"
  // (2026-12-18 UX review): Blocked on Safety is its own segment in P4; Blocked on Merchant has none — its answer is the
  // '… - Action' move, and its missing steps are never retriggered (§7l).
  const isBosPull = [LIVE_DATASETS.blocked_safety_all.label, LIVE_DATASETS.blocked_safety_nonmcp.label].includes(result.datasetLabel ?? "");
  const isBomPull = [LIVE_DATASETS.blocked_merchant_all.label, LIVE_DATASETS.blocked_merchant_nonmcp.label].includes(result.datasetLabel ?? "");
  const mfSegName = result.retriggerOnly?.workbook === "bugfix" ? (result.datasetLabel === LIVE_DATASETS.bugfixing_nonmcp.label ? "Bug Fixing" : "Bug Fixing · MCP")
    : result.retriggerOnly?.workbook === "pending" ? "Pending Analysis" : isBosPull ? "Blocked on Safety" : "Waitlisted";
  const mfBand = isBosPull ? "P4" : "P5";
  // THE missing-step list + guardrail verdicts — the same call the full export and TODAY make.
  const msRows = missingStepRows(result, pi, retriggerHistory(), guardConfig().stepCooldownHours, pris);
  const fire   = msRows.filter(m => m.autoEligible);
  const held   = msRows.filter(m => !m.autoEligible);
  // adID → its first in-scope row (the raw export / live-pull fields).
  const rowByAd = new Map<string, RawRow>();
  for (const r of result.inScope) { const a = cellVal(r, adIdKey); if (a && !rowByAd.has(a)) rowByAd.set(a, r); }
  const piByAd = new Map((pi ?? []).map(r => [r.adID, r]));
  // Reported, never a gate — the guardrail is platform-, experience- and safety-blind.
  const expOf    = (a: string) => expKey ? (cellVal(rowByAd.get(a) ?? {}, expKey) || "(blank)") : "UNKNOWN — no Experience column";
  const safetyOf = (a: string) => { const r = rowByAd.get(a) ?? {}; return safetyKey ? (safetyShown(cellVal(r, safetyKey), cosmosKey ? cellVal(r, cosmosKey) : "") || "Not Run") : ""; };
  const eligOf   = (a: string) => cosmosKey ? eligibilityBucket(extractCosmosEligibility(cellVal(rowByAd.get(a) ?? {}, cosmosKey))) : "Unknown";
  const mbOf     = (a: string) => { const pr = piByAd.get(a); return isMerchantBlocked(pr) ? merchantBlockedReason(pr) || "merchant-side" : ""; };

  // Step Matrix inputs — every indexed merchant of this population (see the sheet below).
  // 2026-11-05, ops: "the not-eligible rule applies on MCP and Merchant Testing / Processing
  // as well" — so the grid takes THE eligibility rule (§2: only `Eligible`), exactly as the
  // full export's Step Matrix does: Not Eligible · In Progress · Unknown · Other are off it.
  // Cut, never dropped: counted per bucket on the Summary. The retrigger sheets are
  // untouched — eligibility is still not a gate on the write path.
  const mxIndexed   = [...(pi ?? [])].filter(r => rowByAd.has(r.adID));
  const mxNotElig   = mxIndexed.filter(r => eligOf(r.adID) !== "Eligible");
  const mxMerchants = mxIndexed.filter(r => eligOf(r.adID) === "Eligible").sort((a, b) => a.adID.localeCompare(b.adID));
  const mxGapByAd   = new Map(mxMerchants.map(r => [r.adID, stepGaps(r, platformOf(r.adID), agentKindOf(r.adID))] as const));
  const mxFleetWide = fleetWideMissingSteps([...mxGapByAd.values()]);

  // ── Summary sheet ──
  const wb = XLSX.utils.book_new();
  const notIndexed = result.inScopeAdIds.filter(a => !piByAd.has(a));
  const merchants  = (rs: MissingStepRow[]) => new Set(rs.map(m => m.adID)).size;
  const byExp = (rs: MissingStepRow[]) => [...rs.reduce((m, r) => m.set(expOf(r.adID), (m.get(expOf(r.adID)) ?? 0) + 1), new Map<string, number>())]
    .map(([k, n]) => `${k} ${n}`).join(" · ") || "—";
  const heldCodes = [...new Set(held.map(m => m.guard))].sort();
  const sumAoa: (string | number)[][] = [
    ["RETRIGGER-ONLY RUN", result.datasetLabel || "", ""],
    ["Population", result.population || "unstated", ""],
    ["Guardrail asked about", `${pris.map(p => "P" + p).join(", ")} · MISSING steps only · never-triggered only`, ""],
    [],
    ["", "Count", "Note"],
    ["Merchants pulled", result.allRows.length, ""],
    ["WordPress / Wix EXCLUDED (not read, on no sheet)", (result.platformExcluded?.length ?? 0), excludedBreakdown(result.platformExcluded ?? [])],
    ["Other states — their own pulls (listed for the roster, not read here, on no sheet)", (result.stateExcluded?.length ?? 0), stateExcludedBreakdown(result.stateExcluded ?? [])],
    ["  ↳ in scope (state matched)", result.inScope.length, `by experience: ${[...result.inScope.reduce((m, r) => { const e = expKey ? cellVal(r, expKey) || "(blank)" : "UNKNOWN"; return m.set(e, (m.get(e) ?? 0) + 1); }, new Map<string, number>())].map(([k, n]) => `${k} ${n}`).join(" · ")}`],
    ["  ↳ other state (re-filtered out)", result.outOfScope.length, ""],
    ["Indexed (step table read)", pi ? pi.length : "NOT RUN", pi ? "" : "No index run — every count below is UNKNOWN, not zero"],
    ["NOT indexed — UNKNOWN", pi ? notIndexed.length : "—", "'Not Indexed' sheet — never read as 'no missing steps'"],
    [],
    ["Missing-step rows", pi ? msRows.length : "UNKNOWN", `${merchants(msRows)} merchant(s)`],
    ["  ✔ Retrigger Now (missing + never triggered)", pi ? fire.length : "UNKNOWN", `${merchants(fire)} merchant(s) · ${byExp(fire)}`],
    ...heldCodes.map(c => [`  ✖ Held — ${c.replace(/^No — /, "")}`, held.filter(m => m.guard === c).length, ""] as (string | number)[]),
    [],
    ["Step Matrix — merchants", pi ? mxMerchants.length : "UNKNOWN", "one row per indexed merchant, one column per expected step"],
    ["  ↳ not Eligible — off the Step Matrix (still on Retrigger Now / Held)", pi ? mxNotElig.length : "—",
      pi ? [...mxNotElig.reduce((m, r) => m.set(eligOf(r.adID), (m.get(eligOf(r.adID)) ?? 0) + 1), new Map<string, number>())]
             .map(([k, n]) => `${k} ${n}`).join(" · ") || "none" : "only isEligible = Eligible is on the grid — the full export's rule"],
    ...mxFleetWide.map(f => [`  ↳ MISSING fleet-wide: ${f.step}`, `${f.missing} of ${f.scanned} (${Math.round(f.pct * 100)}%)`,
      "Excluded from 'Missing excl. Enrichment' only — derived from THIS population, so on Waitlisted it may be a step that simply has not run yet"] as (string | number)[]),
    [],
    ["Write path", isBomPull ? "none — Blocked on Merchant is not retriggered (§7l); its answer is the 'Blocked on Merchant - Action' sheet"
      : `Merchant Fixer → segment '${mfSegName}' with ${mfBand} ticked — the same gate re-decides each step before it POSTs`, ""],
    ["Not gated (reported as columns)", "Experience · Platform · Safety · Eligibility · merchant-side blocker", ""],
  ];
  const ru = realUnsafeRows(result);
  const ruDelta = realUnsafeDeltaOf(result, ru);
  sumAoa.push([], ...realUnsafeSummaryAoa(ru, ruDelta));
  const wsSum = XLSX.utils.aoa_to_sheet(sumAoa);
  wsSum["!cols"] = [{ wch: 48 }, { wch: 60 }, { wch: 80 }];
  XLSX.utils.book_append_sheet(wb, wsSum, "Summary");
  if (result.retriggerOnly?.workbook === "bugfix") appendBugFixingSheets(wb, wsSum, result, pi, msRows, rowByAd);
  if (result.retriggerOnly?.workbook === "pending") {
    const pw = pendingWorklistAoa(result, pi, msRows, rowByAd);
    const ws = XLSX.utils.aoa_to_sheet(pw.aoa);
    ws["!cols"] = PENDING_WORKLIST_WIDTHS.map(wch => ({ wch }));
    addAutoFilter(ws);
    XLSX.utils.book_append_sheet(wb, ws, "Pending Worklist");
    XLSX.utils.sheet_add_aoa(wsSum, [[], ...pw.summary], { origin: -1 });
  }

  // ── Retrigger Now / Held by Guardrail — same columns, split by the guardrail's verdict ──
  const head = ["adID", "Platform", "Experience", "State", "Pri", "Missing Step", "Step Key (retrigger API)",
                "Auto-Retrigger (guardrail)", "Guardrail Reason", "Last Triggered", "Triggered (times)", "Trigger Source",
                "Trigger DISCARDED (Discussion)", "Safety", "Eligibility", "Merchant-side blocker"];
  const line = (m: MissingStepRow): (string | number)[] => { const c = msTriggerCells(m); return [
    m.adID, platformOf(m.adID), expOf(m.adID), m.state, m.pri, m.step, m.stepKey || "(not retriggerable)",
    m.guard, m.guardWhy, c.last, m.triggerCount, c.source,
    c.discarded, safetyOf(m.adID), eligOf(m.adID), mbOf(m.adID),
  ]; };
  const widths = [{ wch: 42 }, { wch: 12 }, { wch: 12 }, { wch: 14 }, { wch: 6 }, { wch: 34 }, { wch: 28 },
                  { wch: 34 }, { wch: 90 }, { wch: 22 }, { wch: 10 }, { wch: 26 }, { wch: 60 }, { wch: 16 }, { wch: 14 }, { wch: 50 }];
  for (const [name, rs] of [["Retrigger Now", fire], ["Held by Guardrail", held]] as const) {
    const ws = XLSX.utils.aoa_to_sheet([head, ...rs.map(line)]);
    ws["!cols"] = widths;
    addAutoFilter(ws);
    XLSX.utils.book_append_sheet(wb, ws, name);
  }
  appendWhoFixesSheet(wb, whoFixesFor(result, pi));

  // Step Matrix (2026-10-16, ops) — the same builder as the full export, over every indexed
  // merchant of THIS population. Merchant-side blocked rows are KEPT (unlike the full export):
  // the retrigger list above keeps them too, and the grid must show the steps of every row it
  // lists. Fleet-wide MISSING is derived over this population, per run, as everywhere else.
  // …never a Blocked state (2026-12-29, ops: a Blocked merchant's steps fail until the merchant fixes their side).
  appendStepMatrixSheet(wb, stepMatrixAoa(mxMerchants.filter(r => !/^blocked\s*on\s*(merchant|safety)$/i.test(cellVal(rowByAd.get(r.adID) ?? {}, statusKey).trim())), a => cellVal(rowByAd.get(a) ?? {}, statusKey), mxGapByAd,
    new Set(mxFleetWide.map(f => f.step))));

  // ── Onboarding Partial / In Progress (2026-10-22, ops: "Waitlisted has a lot of errors —
  // track what the Onboarding tab says, Partially Onboarded or In Progress"). Same builder
  // as the full export; merchant-side rows KEPT, as everywhere on this workbook.
  const op = onboardingProgressAoa([...(pi ?? [])], a => rowByAd.has(a) ? cellVal(rowByAd.get(a)!, statusKey) : undefined);
  {
    const ws = XLSX.utils.aoa_to_sheet(op.aoa);
    ws["!cols"] = ONB_PROGRESS_WIDTHS;
    addAutoFilter(ws);
    XLSX.utils.book_append_sheet(wb, ws, "Onboarding Partial-In Progress");
  }

  // ── Merchant-Side Ingestion + ProductIngestion Errors (2026-11-05, ops: "for the
  // Waitlisted run I want to see the ProductIngestion error, to see if it is blocked by
  // merchant"). The sheet is the full export's builder; the error list is every ingestion
  // error with its owner, so "not the merchant's" is answered too. No index run ⇒ both
  // headers say NOT RUN — an empty sheet is never "nobody is blocked".
  const stateOfAd = (a: string) => cellVal(rowByAd.get(a) ?? {}, statusKey);
  const msi = merchantSideIngestionSheet({
    pi: [...(pi ?? [])], piOutOfScope: [], stateOf: stateOfAd, hasExpKey: !!expKey,
    foundIn: `Found in this pull (${result.datasetLabel || "retrigger-only run"}) — merchant side, theirs to fix`,
    scopeHeader: pi ? `Scope — this pull only (${result.population || "population unstated"}); no out-of-scope sweep on a retrigger-only run`
                    : "Scope — ⚠ NO INDEX RUN: ingestion UNKNOWN for every merchant, not zero",
  });
  addAutoFilter(msi.ws);
  XLSX.utils.book_append_sheet(wb, msi.ws, "Merchant-Side Ingestion");

  // Owner order for ProductIngestion Errors: REVIEW → JSON → Merchant → Ours (§8 "worst first").
  const ING_ORDER: Record<string, number> = { REVIEW: 0, JSON: 1, Merchant: 2, Ours: 3 };
  const ie = ingestionErrorRows([...(pi ?? [])].filter(r => rowByAd.has(r.adID)))
    .sort((a, b) => ING_ORDER[a.cls.verdict] - ING_ORDER[b.cls.verdict] || a.adID.localeCompare(b.adID) || a.step.localeCompare(b.step));
  {
    const ws = XLSX.utils.aoa_to_sheet([
      ["adID", "Platform", "Experience", "State",
       pi ? "Owner (REVIEW → JSON → Merchant → Ours) — confirm before escalating" : "Owner — ⚠ NO INDEX RUN: UNKNOWN, not zero",
       "Merchant-Side Blocked?", "Step", "Step Status", "Verification", "Cause", "What To Do", "Cause Determined?", "Error (verbatim)"],
      ...ie.map(x => {
        const mb = merchantIngestBlocker(piByAd.get(x.adID));
        return [x.adID, platformOf(x.adID), expOf(x.adID), stateOfAd(x.adID), x.cls.verdict,
          mb ? `YES — ${mb.label}` : "No — no merchant-side rule matched any ingestion error",
          x.step, x.stepStatus, x.verified, x.cls.label, x.cls.action,
          x.cls.determined ? "Yes" : "NO — investigate first", x.error];
      }),
    ]);
    ws["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 12 }, { wch: 14 }, { wch: 14 }, { wch: 50 }, { wch: 30 }, { wch: 14 },
                   { wch: 30 }, { wch: 50 }, { wch: 70 }, { wch: 22 }, { wch: 100 }];
    addAutoFilter(ws);
    XLSX.utils.book_append_sheet(wb, ws, "ProductIngestion Errors");
  }
  const ieBy = (v: string) => new Set(ie.filter(x => x.cls.verdict === v).map(x => x.adID)).size;

  // ── Readiness (+ the Safety Check columns, folded in 2026-12-02) ────────────────
  const rd = retriggerReadiness(result, pi);
  {
    const ws = XLSX.utils.aoa_to_sheet(rd.readinessAoa);
    ws["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 12 }, { wch: 14 }, { wch: 10 }, { wch: 60 }, { wch: 22 }, { wch: 18 },
                   { wch: 14 }, { wch: 14 }, { wch: 30 }, { wch: 16 }, { wch: 70 }, { wch: 50 },
                   { wch: 16 }, { wch: 70 }, { wch: 22 }, { wch: 16 }, { wch: 22 }, { wch: 8 }];
    addAutoFilter(ws);
    XLSX.utils.book_append_sheet(wb, ws, "Readiness");
  }
  appendRealUnsafeSheet(wb, ru, ruDelta);
  appendNotEligibleSafeSheet(wb, notEligibleSafeOnboardedRows(result));
  // Each '… - Action' sheet only on its OWN pull (stateShownBy, 2026-12-18); elsewhere one Summary line names that pull.
  const showBos = stateShownBy("Blocked on Safety", result.datasetLabel), showBom = stateShownBy("Blocked on Merchant", result.datasetLabel);
  const sb = safetyBlockRows(result);
  if (showBos) appendSafetyBlockSheet(wb, sb, result.population);
  const mbk = merchantBlockRows(result);
  if (showBom) appendMerchantBlockSheet(wb, mbk, result.population);
  const br = blockRevertRows(result, pi);
  appendBlockRevertSheet(wb, br);
  XLSX.utils.sheet_add_aoa(wsSum, [
    [],
    ...(showBos ? safetyBlockSummaryAoa(sb) : [blockedElsewhereLine("Blocked on Safety")]),
    [],
    ...(showBom ? merchantBlockSummaryAoa(mbk) : [blockedElsewhereLine("Blocked on Merchant")]),
    [],
    ...blockRevertSummaryAoa(br),
    [],
    ["MERCHANT-SIDE INGESTION ('Merchant-Side Ingestion') — merchants", pi ? msi.stats.total : "UNKNOWN", pi ? msi.stats.byKind.map(([k, n]) => `${k} ${n}`).join(" · ") || "none matched" : "no index run"],
    ["  ↳ cause UNDETERMINED (confirm before moving)", pi ? msi.stats.undetermined : "—", ""],
    ["  ↳ ⚠ also carries an error that is OURS", pi ? msi.stats.alsoOurs : "—", "filter '⚠ Also OURS' on that sheet"],
    ["INGESTION ERRORS ('ProductIngestion Errors') — rows", pi ? ie.length : "UNKNOWN", pi ? `${new Set(ie.map(x => x.adID)).size} merchant(s) · one row per merchant × ingestion step` : "no index run"],
    ...(["Merchant", "Ours", "JSON", "REVIEW"] as const).map(v => [`  ↳ ${v} — merchants`, pi ? ieBy(v) : "—",
      v === "REVIEW" ? "no rule matches this wording — nobody has decided whose it is" : v === "JSON" ? "parser trace — unattributed by design" : ""] as (string | number)[]),
    [],
    ["ONBOARDING TAB — Partial / In Progress ('Onboarding Partial-In Progress')", pi ? op.partial + op.inProgress : "UNKNOWN", "only the portal's own not-finished verdict — Fully Onboarded / no verdict are not listed"],
    ["  ↳ Partial", pi ? op.partial : "—", ""],
    ["  ↳ In Progress", pi ? op.inProgress : "—", ""],
    [],
    ["READINESS ('Readiness') — merchants with ≥1 signal not green", rd.notGreen, `of ${rd.total} · ${rd.bySignal}`],
    ["SAFETY CHECK ('Readiness', columns 'Safety Retrigger?' …)", rd.total, ""],
    ["  ✔ Not Run — RETRIGGER (filter Safety Retrigger? = YES)", rd.safetyNotRun, isBomPull ? "no Merchant Fixer segment for Blocked on Merchant — move it first (its '… - Action' sheet)" : `Merchant Fixer → segment '${mfSegName}' · tick ONLY Safety · 'Not Run only' ON · ${mfBand} ticked. The fixer re-reads readiness before each write`],
    ["  ? UNKNOWN — readiness not read (never retriggered)", rd.safetyUnknown, "re-run the pull; an unread payload is never treated as Not Run"],
    ["  ✖ Check already ran (any verdict)", rd.safetyRan, rd.safetyVerdicts],
  ], { origin: -1 });

  // ── Not Indexed: in-scope merchants with no PiRow — UNKNOWN, listed so they are never "clean".
  const wsNi = XLSX.utils.aoa_to_sheet([
    ["adID", "Platform", "Experience", "State", "Why it is here"],
    ...notIndexed.map(a => [a, platformOf(a), expOf(a), cellVal(rowByAd.get(a) ?? {}, statusKey),
      pi ? "No step table read — missing steps UNKNOWN" : "No index run yet — missing steps UNKNOWN"]),
  ]);
  wsNi["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 12 }, { wch: 14 }, { wch: 50 }];
  addAutoFilter(wsNi);
  XLSX.utils.book_append_sheet(wb, wsNi, "Not Indexed");
  resolvedSinceLastRunSheet(wb, result, result.adIdKey);

  // THE tab order + FOCUS + the WHERE TO LOOK guide, as the full export (2026-12-18 UX review: these files had neither —
  // every column showed and nothing said where to start). A Blocked pull's '… - Action' tab comes before Retrigger Now.
  wb.SheetNames = orderExportTabs(wb.SheetNames, RETRIGGER_TAB_GROUPS);
  XLSX.utils.sheet_add_aoa(wsSum, whereToLookAoa(wb, focusWorkbook(wb), [], RETRIGGER_TAB_GROUPS, "Summary"), { origin: -1 });

  return writeXlsx(opts.shortNames ? shortSheetNames(wb) : wb);
}

// ════════════════════════════════════════════════════════════════════════════════════
// ── THE FULL OPS WORKBOOK — buildOutputExcel (GET /mcp/export) ────────────────────────
// The longest function in the file. It first computes every shared input (enrichment
// buckets, BA-ready, Test Failed populations, the scope gate `mbByAd` / `notMb` …), then
// appends sheets roughly in the order they appear in the file, then merges related sheets
// (MERGED_SHEETS), hides non-FOCUS columns, and finally writes the Summary and the Visual
// Summary (sheet #1). Retrigger-only datasets are diverted to buildRetriggerOnlyExcel.
// ════════════════════════════════════════════════════════════════════════════════════
/**
 * Builds the full ops workbook for a categorised dataset.
 * @param pi            the index run's PiRows; null = no index run — every index-derived
 *                      sheet is still written and says UNKNOWN / not run
 * @param piBlocked     legacy Blocked-on-Merchant PiRows (always empty since 2026-09-11)
 * @param piOutOfScope  the opt-in out-of-scope ingestion probe; null = not run (UNKNOWN)
 * @returns the .xlsx bytes (via writeXlsx, which clips over-long cells with a marker)
 */
export async function buildOutputExcel(result: ParsedResult, pi: PiRow[] | null, piBlocked: PiRow[] | null = null, piOutOfScope: PiRow[] | null = null, opts: ExportOpts = {}): Promise<Buffer> {
  // A retrigger-only run exports ONLY the missing-step retrigger list (2026-10-15, ops).
  if (result.retriggerOnly) return buildRetriggerOnlyExcel(result, pi, opts);
  const {
    headers, inScope, outOfScope, notEligible,
    brandVoiceMissing, clientConfigMissing,
    adIdKey, statusKey, cosmosKey, safetyKey, e2Key, bvKey, ccKey,
    date,
  } = result;

  // Merchant creation date (from CosmosMetadata.createdAt) — for new-merchant filtering.
  const createdOf = (row: RawRow): string =>
    cosmosKey ? ymd(extractCosmosCreatedAt(cellVal(row, cosmosKey))) : "";

  // Enrichment issues — single readiness-based source (live preferred). InProgress
  // (Queued/InProgress) is split out of Missing.
  const enr = enrichmentIssueRows(result, pi);
  // Split Failed/InProgress/Missing by state set — enrichment is not applied to
  // non-shipped merchants (Shipped+Flighting vs Merchant Testing vs Other).
  const enrGroups = enrichmentByGroup(enr, result.statusKey);

  // MERCHANT-SIDE BLOCKED is treated as fully out of scope — the actionable in-scope
  // denominator for every rate/readiness metric excludes them. Widened 2026-08-31 from the
  // credential case alone to every merchant-side ingest blocker.
  // (enr.merchantBlocked is [] until the index run supplies `pi`, so pre-run = full set.)
  const merchantBlockedN  = enr.merchantBlocked.length;
  const actionableInScope = Math.max(0, inScope.length - merchantBlockedN);

  // Shipped + all readiness green (requires live run; [] without pi).
  const baReady = computeBaUpgradeReady(result, pi);
  // Shipped/Flighting + all readiness green but last test FAILED (requires live run),
  // split into the actionable retest list vs. the not-testable (JS disabled) and
  // onboarding-enrichment-disagreement carve-outs. Still the basis for every count in
  // Summary / Visual Summary / the hub tiles — the sheet below is wider than this.
  const { retest: greenTestFailed, notTestable: notTestableRows, enrMismatch: enrMismatchRows } = computeGreenTestFailedSplit(result, pi);

  // ── Onboarding tab columns, shared by every per-merchant sheet ─────────────────
  // The portal's Onboarding tab is the authority on step state, so every sheet that
  // describes a merchant's problem carries the SAME four values in the SAME wording —
  // no sheet paraphrases the tab in its own dialect. Blank/N-A only when there is no
  // live index run (no PiRow) or the payload reported nothing.
  // The full 13-line tab dump is the largest cell in the workbook, so it is NOT repeated
  // on every sheet: secondary sheets get the LITE block (the header values + just the
  // failed/skipped lines), and the full dump appears only where you actually work a
  // merchant — the Test Failed sheet — with the whole tab one sheet away as "Onboarding
  // Steps". Same helpers either way, so the wording can never diverge.
  // (`piByAd` is declared further down in this function; the closure only runs after that.)
  const onbFor = (adID: string): (string | number)[] => onbCells(piByAd.get(adID));
  // Test Failed only — the lite block plus the whole tab in one Wrap-Text cell.
  const ONB_HEADERS_FULL = [...ONB_HEADERS, "Onboarding Tab (all steps)"];
  const ONB_WIDTHS_FULL  = [...ONB_WIDTHS, { wch: 90 }];
  const onbCellsFull = (pr: PiRow | undefined): (string | number)[] => [...onbCells(pr), onboardingTabView(pr)];

  // ── Test Failed sheet inputs ───────────────────────────────────────────────────
  // EVERY failed test in ANY state, plus the out-of-scope Blocked-on-Merchant merchants
  // (queried by the index run for this sheet alone — see launchIndexRun). `tfPiByAd`
  // merges both PiRow sets so one row renderer serves both; nothing else reads it.
  const tfPiByAd = new Map([...(pi ?? []), ...(piBlocked ?? [])].map(r => [r.adID, r]));
  const failedTest = (row: RawRow): boolean =>
    tfPiByAd.get(cellVal(row, adIdKey))?.testStatus === "fail";
  // MERCHANT-SIDE BLOCKED never reaches this sheet (2026-08-31). A store whose catalog
  // cannot ingest until the merchant acts is not a retest candidate in ANY state, and it
  // was the loudest population here — the credential rows were already called out by name.
  // ⚠ This DOES move the sheet away from the portal's raw Test Failed count. The excluded
  // number is named in the Summary and the run log, so the portal figure is still
  // reconcilable: portal ≈ sheet + merchantBlockedTestFailed.
  const tfMerchantBlocked = (row: RawRow): boolean =>
    isMerchantBlocked(tfPiByAd.get(cellVal(row, adIdKey)));
  // JS DISABLED never reaches this sheet either (2026-09-22, ops). The harness cannot run
  // on a storefront with JavaScript disabled, so the portal's "fail" is not a regression —
  // it is a test that never happened, and it was sitting at the top of a sheet people work
  // from. It used to be carried with `Testable = No — JS disabled`; a column nobody filters
  // is not a carve-out.
  //
  // ⚠ Only a KNOWN-disabled store is cut: `isNotTestable` needs the failure timeline to SAY
  // so (NOT_TESTABLE_RE). A merchant whose timeline was never read is UNKNOWN and STAYS on
  // the sheet — unknown is never rendered as "not testable".
  //
  // Removed, never dropped: counted in the Summary and the run log, and every one of them
  // is still on "Readiness" with its test result, so nothing is invisible.
  const tfNotTestable = (row: RawRow): boolean =>
    !!jsDisabledReason(tfPiByAd.get(cellVal(row, adIdKey)), row);
  // Test Failed population arithmetic: all failed → minus merchant-side → minus JS disabled.
  const testFailedAllInScope = dedupeByAdId(result.inScope.filter(failedTest), adIdKey);
  const testFailedAllBlocked = dedupeByAdId(result.blockedOnMerchant.filter(failedTest), adIdKey);
  const testFailedInScope = testFailedAllInScope.filter(r => !tfMerchantBlocked(r) && !tfNotTestable(r));
  const testFailedBlocked = testFailedAllBlocked.filter(r => !tfMerchantBlocked(r) && !tfNotTestable(r));
  const testFailedMerchantBlockedN =
    testFailedAllInScope.filter(tfMerchantBlocked).length +
    testFailedAllBlocked.filter(tfMerchantBlocked).length;
  // Counted on its own: a JS-disabled store is a different conversation from a merchant-side
  // ingest block, and summing the two would hide both.
  const testFailedJsDisabled = [...testFailedAllInScope, ...testFailedAllBlocked]
    .filter(r => !tfMerchantBlocked(r) && tfNotTestable(r));
  const testFailedJsDisabledN = testFailedJsDisabled.length;
  // Green on EVERY readiness signal, regardless of state — the "All Readiness Green"
  // column. computeGreenReady's own state filter is bypassed (`() => true`) because this
  // sheet spans states it was never scoped to.
  const greenAdIds = new Set(
    (pi ? computeGreenReady(result, pi, () => true) : []).map(r => cellVal(r, adIdKey)),
  );
  // Filled by the "Shipped - Why Not BA" sheet below (index-run only) so the Summary can
  // report the cross-tab without recomputing it from a second, drift-prone copy.
  let shippedWhyStats: { total: number; greenClean: number; greenGaps: number; notGreen: number; notIndexed: number } | null = null;
  // Client-blocked merchants removed from the step-table sheets (Step Gaps · Step Matrix ·
  // Merchant Testing - Onb Errors). Recorded so the Summary can say how many left, rather
  // than the sheets quietly shrinking.
  let stepSheetExcluded: { clientBlocked: number; adIDs: string[] } = { clientBlocked: 0, adIDs: [] };
  // Filled by the "Enrichment Skipped (Discussion)" sheet so the Summary reports the discarded
  // retriggers rather than leaving them on one sheet nobody has a reason to open.
  let e2OnlyStats: { only: number; other: number; unknown: number } | null = null;
  let onbProgressStats: { partial: number; inProgress: number } | null = null;
  let liveEnrStats: { total: number; byBucket: Record<EnrichAgeBucket, number> } | null = null;
  let enrichSkipStats: { merchants: number; noOp: number; discarded: number; discardedMerchants: number;
                         byCheck: Record<EnrichSkipCheckVerdict, number> } | null = null;
  // Enrichment-tab stage failures over the WHOLE indexed, non-merchant-blocked population — a
  // stale stage needs no skip to exist (2026-11-23, ops: "how many share 68qerr-s0's pattern").
  let enrichTabStats: { read: number; unread: number; noConfig: number; failed: number; stale: number;
                        staleSkipped: number; byStage: [string, number][]; staleByReason: [string, number][] } | null = null;
  // Filled by "Enrichment Not Started" — per side, for the Summary.
  let enrichStallOffSheet: string[] = [];
  let enrichStallStats: { total: number; index: number; enrichment: number; unknown: number; expected: number;
                          aecMissing: number; inSummary: number; merchantBlocked: number } | null = null;
  // Filled by "MerchantPortal UI Mismatch" — reported in the Summary per check.
  let uiMismatchStats: { scanned: number; unread: number; merchants: number; byCheck: [UiMismatchCheck, number][] } | null = null;
  // Merchants taken off the onboarding-failure surfaces because the portal reports
  // `isCompletedSuccessfully: true`. Filled by those sheets, reconciled in the Summary.
  const onbCompleteIgnored: { onboardingFailures: string[]; merchantTesting: string[] } = { onboardingFailures: [], merchantTesting: [] };
  // Filled by the "Merchant-Side Ingestion" sheet (index-run only) so the Summary and the
  // run log report the same numbers the sheet does. `null` means the sheet was not built
  // — no index run — which is NOT the same as "zero merchant-side blockers".
  // (The comment just above describes `merchantIngestStats` below; jsonReviewStats and
  // errorCatalogStats are filled by the JSON - Review and Error Catalog sheets.)
  let jsonReviewStats: {
    rows: number; merchants: number; byField: [string, number][];
  } | null = null;
  let errorCatalogStats: {
    total: number; review: number; merchant: number; ours: number; reviewTop: string[];
  } | null = null;
  // Filled by the Step Gaps / Merchant Testing sheets so the Summary reports exactly what
  // those sheets show. `fleetWide` = steps MISSING for (almost) the whole run: a stale
  // expectation, reported with its share, never silently dropped.
  let gapShapeStats: {
    fleetWide: { step: string; missing: number; scanned: number; pct: number }[];
    /** Per STATE — Processing and Shipped are tracked exactly like Merchant Testing. */
    byState: { state: string; scanned: number; withRealMissing: number; byStep: [string, number][] }[];
  } | null = null;
  let merchantIngestStats: {
    total: number; undetermined: number; alsoClientBlocked: number;
    alsoOurs: number; oursAds: string[]; byKind: [string, number][];
    // The opt-in out-of-scope sweep. `probed: null` = it did not run (UNKNOWN).
    outOfScopeRows: number; probed: number | null;
  } | null = null;
  // ── Missing steps + enrichment failures (Processing / Merchant Testing work) ───
  // The retrigger ledger is read ONCE per export — every missing-step row asks it whether
  // that step was already fired, and when.
  const trHistory   = retriggerHistory();
  const stepCooldown = guardConfig().stepCooldownHours;
  // The guardrail columns are evaluated against the DEFAULT priority scope (P1-P3). The
  // sheet still carries every row — a P4/P5 merchant is listed with its data and its band,
  // it is simply never marked auto-fireable. Removed, never dropped.
  const msPriorities = msPrioritiesOf(result);
  const msRows      = missingStepRows(result, pi, trHistory, stepCooldown, msPriorities);
  const enrFailedRows = enrichmentFailedRows(result, pi);
  // Safety blocks ruled a FALSE POSITIVE whose merchant never reached Merchant Testing or
  // Shipped. Scanned over ALL rows — these merchants are out of scope everywhere else.
  const clearedRows        = safetyClearedNotProgressed(result, pi, piBlocked);
  const clearedOutsideN    = safetyClearedNotProgressed(result, pi, piBlocked, "outside").length;
  const clearanceNoVerdict = safetyClearanceRequestedNoVerdict(pi);
  // "Yes …" in the HUMAN action column = someone should look; `expected` = by design (not work).
  const msActionable = msRows.filter(m => m.action.startsWith("Yes"));
  const msExpected   = msRows.filter(m => m.expected);

  // The two variations — one shared rule (see computeTestFailedVariations), so the sheets,
  // the Summary and the run log can never be cut from different definitions.
  const tfVar = computeTestFailedVariations(result, pi, piBlocked);
  // Same green gate, but trusting the portal's "Fully Onboarded" rollup over the stale
  // onboarding errors it still carries. The strict column stays on the sheet beside it so
  // the two readings sit side by side and neither is quietly substituted for the other.
  const greenRelaxedAdIds = tfVar.relaxedGreen;
  const tfV1Set = new Set(tfVar.v1);
  const tfVariation = (adID: string, blockedScope: boolean): 1 | 2 =>
    !blockedScope && tfV1Set.has(adID) ? 1 : 2;

  /** The variation with its reason — a bare "2" would not say what to fix. */
  const tfVariationLabel = (adID: string, blockedScope: boolean): string => {
    if (blockedScope) return "2 — out of scope (Blocked on Merchant), readiness never evaluated";
    const pr = tfPiByAd.get(adID);
    if (tfVariation(adID, blockedScope) === 1) return "1 — Green + Fully Onboarded";
    const why = [
      greenRelaxedAdIds.has(adID) ? "" : "readiness not green",
      // UNKNOWN and "no" stay apart: one needs a portal check, the other needs onboarding work.
      pr?.onboardingFully === true ? ""
        : pr?.onboardingFully === false ? "onboarding not complete (portal rollup)"
        : "onboarding status unknown (portal published no rollup verdict)",
    ].filter(Boolean).join(" · ");
    return `2 — ${why || "not green"}`;
  };

  const tfV1Count      = tfVar.v1.length;
  const tfV2Count      = tfVar.v2.length;
  /** Merchants that reach V1 ONLY because stale onboarding errors were ignored. */
  const tfV1ByIgnoring = tfVar.v1ByIgnoring.length;

  // Shopify state/test/enrichment readiness, all in-scope states (requires live run).
  const stateRows = computeStateReadiness(result, pi);
  const greenNotRun = greenTestNotRun(result, pi);

  // ── Workbook construction starts here. Sheets are appended in this order; part sheets
  // that will be merged (MERGED_SHEETS) go through stageSheet() instead of book_append_sheet.
  const wb = XLSX.utils.book_new();

  // ── The merchant-side carve-out, in ONE place ──────────────────────────────────
  // Every sheet below filters through these. Defined here rather than per-sheet because
  // the first cut applied it sheet-by-sheet and missed six of them — the excluded
  // merchants were off the work sheets but still on Index, Readiness,
  // Product_Index_Failures_List, Onboarding Failures, Failure Rollup and Verification.
  //
  // `pi` is null before an index run, so nothing is excluded then: the carve-out needs the
  // onboarding payload to know who is blocked, and guessing would be worse than showing.
  const mbByAd = new Map((pi ?? []).map(r => [r.adID, isMerchantBlocked(r)]));
  /** Is this adID merchant-side blocked (and therefore off every work surface)? */
  // `=== true`: a merchant with no PiRow (undefined) is NOT blocked — UNKNOWN excludes nobody (§0).
  const mbAd  = (adID: string): boolean => mbByAd.get(adID) === true;
  /** Same question, given the PiRow the sheet is already holding. */
  const mbRow = (r: PiRow): boolean => mbAd(r.adID);
  const notMb = (row: RawRow): boolean => !mbAd(cellVal(row, adIdKey));

  // Analytics project link per merchant — computed ONCE and read by both the "No Analytics
  // Project" sheet and the Summary, so the two cannot disagree. `mbAd` is passed so a
  // merchant-side blocked row says so instead of reading as in-scope work.
  const clarityGaps = clarityProjectGaps(result, mbAd);

  // Sheet 1 — Index (all in-scope rows, all original columns, minus the carve-out)
  // The verbatim SafetyCheckStatus stays (every original column); `Safety (Portal)` beside it
  // is what MerchantPortal means — an ATS override reads Cleared whatever the automated verdict.
  const sfAt = safetyKey ? headers.indexOf(safetyKey) : -1;
  const idxHeaders = sfAt >= 0 ? [...headers.slice(0, sfAt + 1), SAFETY_PORTAL_COL, ...headers.slice(sfAt + 1)] : headers;
  const idxRows = inScope.filter(notMb).map(r => sfAt < 0 ? r
    : { ...r, [SAFETY_PORTAL_COL]: safetyShown(cellVal(r, safetyKey), cosmosKey ? cellVal(r, cosmosKey) : "") || "Not Run" });
  buildSheet(wb, "Index", idxHeaders, idxRows, adIdKey);

  // Sheet 1a — Not Eligible (Out of Scope) — main-scope merchants whose CosmosMetadata
  // `isEligible` is anything but "Eligible" (2026-09-11, per ops). They are on NO other sheet.
  // Worst-first by bucket; the raw value is carried verbatim so a new spelling is visible, not
  // guessed. Written even when EMPTY — "no rows" must read as "every merchant is Eligible".
  {
    // Worst first: Not Eligible → In Progress → Unknown → Other ("Eligible" never appears here).
    const ORDER: Record<EligibilityBucket, number> = { "Not Eligible": 0, "In Progress": 1, "Unknown": 2, "Other": 3, "Eligible": 9 };
    // Live merchants only (2026-12-11, ops: "not eligible — check against live merchants, not Blocked"):
    // Blocked on Merchant / Safety are counted on the Summary, never listed here.
    const ne = dedupeByAdId(notEligible, adIdKey)
      .filter(row => !isBlockedState(cellVal(row, statusKey)))
      .map(row => {
        const raw = cosmosKey ? extractCosmosEligibility(cellVal(row, cosmosKey)) : "";
        return { row, raw, bucket: eligibilityBucket(raw) };
      })
      .sort((a, b) => ORDER[a.bucket] - ORDER[b.bucket] || cellVal(a.row, adIdKey).localeCompare(cellVal(b.row, adIdKey)));
    const neAoa: (string | number)[][] = [[
      "adID", "Eligibility", "isEligible (CosmosMetadata, verbatim)", "Status", "Cosmos Status",
      "SafetyCheckStatus", "Created", "Why It Is Out of Scope",
    ]];
    for (const x of ne) {
      neAoa.push([
        cellVal(x.row, adIdKey),
        x.bucket,
        x.raw || (cosmosKey ? "(key absent or unreadable)" : "(no CosmosMetadata column)"),
        cellVal(x.row, statusKey),
        cosmosKey ? extractCosmosStatus(cellVal(x.row, cosmosKey)) : "",
        safetyKey ? safetyShown(cellVal(x.row, safetyKey), cosmosKey ? cellVal(x.row, cosmosKey) : "") : "",
        createdOf(x.row),
        x.bucket === "Unknown" ? "isEligible could not be read — UNKNOWN is never treated as Eligible"
          : x.bucket === "Other" ? `isEligible is "${x.raw}" — a value nobody has classified; only "Eligible" is in scope`
          : `isEligible is "${x.raw}" — only "Eligible" is in scope`,
      ]);
    }
    const wsNe = XLSX.utils.aoa_to_sheet(withPlatformCol(neAoa));
    wsNe["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 14 }, { wch: 30 }, { wch: 18 }, { wch: 14 }, { wch: 18 }, { wch: 12 }, { wch: 80 }];
    addAutoFilter(wsNe);
    XLSX.utils.book_append_sheet(wb, wsNe, "Not Eligible (Out of Scope)");
  }

  // Sheet 1a-ii — No Analytics Project — merchants the MerchantPortal Overview shows without a
  // Analytics project (2026-09-22, ops). Read off CosmosMetadata.clarityProjectId, the same
  // field team-map resolves per adID, so the whole fleet is covered with no extra request.
  //
  // EVERY state is scanned and the scope rides in a COLUMN: a merchant with no project has
  // none whatever list we keep them on. Nothing here excludes anybody — no other count moves.
  // MISSING and UNKNOWN are separate verdicts and are never summed into one "gap" number.
  {
    const cg = clarityGaps;
    const cgAoa: (string | number)[][] = [[
      "adID",
      // The population goes in the COLUMN HEADER (same reason as Merchant-Side Ingestion's
      // Scope header): an autofilter would sort a footer note in with the data, and "no
      // rows" must never be readable as "the check did not run".
      cg.hasCosmosColumn
        ? `Analytics Project — ${cg.scanned} merchant(s) scanned: ${cg.linked} linked · ${cg.missing} MISSING · ${cg.unknown} UNKNOWN` +
          ` · ${cg.carvedOut} gap(s) on carved-out merchants COUNTED here, NOT listed (out of main scope, not eligible, or merchant-side blocked)`
        : "Analytics Project — ⚠ NO CosmosMetadata COLUMN: every row is UNKNOWN, nothing here is a finding",
      "Analytics Project ID", "Band", "Status", "isEligible", "Created",
      "Why", "CosmosMetadata (clipped)",
    ]];
    for (const r of cg.rows) {
      cgAoa.push([
        r.adID, r.state, r.projectId || "(none)",
        r.band, r.status, r.eligibility, r.created, r.reason, r.cosmosRaw,
      ]);
    }
    const wsCg = XLSX.utils.aoa_to_sheet(withPlatformCol(cgAoa));
    wsCg["!cols"] = [{ wch: 42 }, { wch: 14 }, { wch: 12 }, { wch: 30 }, { wch: 34 }, { wch: 12 }, { wch: 22 },
                     { wch: 16 }, { wch: 22 }, { wch: 92 }, { wch: 60 }];
    addAutoFilter(wsCg);
    XLSX.utils.book_append_sheet(wb, wsCg, "No Analytics Project");
  }

  // Sheet 1b — Readiness — one row per in-scope brand, every export-derived
  // readiness signal in one place. Product Index is NOT here: it is not in the
  // export and is scraped live from the debug browser (see Product_Index_* sheets).
  const bvMissingSet = new Set(brandVoiceMissing.map(r => cellVal(r, adIdKey)));
  const ccMissingSet = new Set(clientConfigMissing.map(r => cellVal(r, adIdKey)));
  const piByAd       = new Map((pi ?? []).map(r => [r.adID, r]));
  // The test outcome rides here since 2026-12-02 — "State Readiness" was the same merchants
  // (computeStateReadiness: in scope, merchant-side blocked out) with the test columns, so it
  // was folded in. No index run ⇒ the test columns read UNKNOWN, never "Not Run".
  const srByAd = new Map(stateRows.map(r => [r.adID, r]));
  // Columns (Platform comes from platformOf, not withPlatformCol, on this sheet).
  const readyCols = ["adID", "Platform", "Status", "Merchant Created", "SafetyCheck", "EnrichmentStage2", "BrandVoice", "ClientConfig", "Webhooks", "Next Step",
                     "Test Result", "Test Bucket", "JS Disabled", "Last Test At", "Duration", "Session", "Test Status Note", "Test Timeline"];
  const readySeen = new Set<string>();
  const readyAoa: (string | number)[][] = [readyCols];
  // One row per in-scope, non-merchant-blocked merchant.
  for (const row of inScope) {
    const adID = cellVal(row, adIdKey);
    if (!adID || readySeen.has(adID)) continue;
    if (mbAd(adID)) continue;             // merchant-side blocked — off every work sheet
    readySeen.add(adID);
    const piRow     = piByAd.get(adID);
    const e2v       = enrichmentVerdictFor(piRow, e2Key ? cellVal(row, e2Key) : "");
    const bvMissing = bvMissingSet.has(adID);
    const ccMissing = ccMissingSet.has(adID);
    readyAoa.push([
      adID,
      platformOf(adID),
      cellVal(row, statusKey),
      createdOf(row),
      safetyKey ? safetyShown(cellVal(row, safetyKey), cosmosKey ? cellVal(row, cosmosKey) : "") : "",
      e2v,
      bvMissing ? "Missing" : "Enabled",
      ccMissing ? "Missing" : "Enabled",
      webhookLabel(piRow),
      nextStep({ e2: e2v, bvMissing, ccMissing, pi: piRow }),
      // Test columns from computeStateReadiness (IIFE over the merchant's StateReadinessRow).
      ...((sr) => sr
        ? [sr.testResult, sr.bucket, sr.jsDisabled, sr.testFinishedAt, sr.testDuration, sr.testSession, sr.testNote, sr.testTimeline]
        : [pi ? "UNKNOWN — not indexed" : "UNKNOWN — no index run", "", "", "", "", "", "", ""])(srByAd.get(adID)),
    ]);
  }
  const wsReady = XLSX.utils.aoa_to_sheet(readyAoa);
  wsReady["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 18 }, { wch: 16 }, { wch: 16 }, { wch: 16 }, { wch: 12 }, { wch: 12 }, { wch: 12 }, { wch: 42 },
                      { wch: 12 }, { wch: 36 }, { wch: 44 }, { wch: 22 }, { wch: 10 }, { wch: 18 }, { wch: 36 }, { wch: 80 }];
  addAutoFilter(wsReady);
  XLSX.utils.book_append_sheet(wb, wsReady, "Readiness");

  // Sheet 2 — EnrichmentStage2 Issues — Failed + In Progress + Missing per the live
  // Readiness-tab verdict, GROUPED by state set (Shipped+Flighting / Merchant Testing /
  // Other) since enrichment is not applied to non-shipped merchants. The "State Group"
  // column is filterable; rows are ordered by group then verdict.
  // "Enrichment Blocker" surfaces WHY enrichment is not Completed: an upstream
  // ProductIngestion failure (e.g. "WooCommerce credentials not found for advertiser
  // <adID>") = a real blocker; or "Not shipped — rollout 0%" for Missing on a
  // non-shipped merchant, which is EXPECTED (enrichment only triggers once shipped; the
  // merchant owns their rollout %). Missing enrichment is only actionable for Shipped +
  // Flighting.
  //
  // ⚠ "Enrichment Blocker" IS NEVER BLANK (fixed 2026-08-22). It used to scan only steps
  // whose name matched /ingest/, so a merchant blocked on productIndexCreation, vectorindex*,
  // enrichmentTriggerIndex, shopPoliciesConfig or "Advertiser eligibility check" — or on a
  // step that is MISSING rather than failed — got an empty cell and read as "no known
  // cause". Every failed step is scanned now, missing steps are reported, and the two
  // genuinely-unknown cases (never indexed · Discussion unreadable) say so in words.
  // Filter "Blocker Source" to split the populations.
  //
  // Absorbed the "Enrichment Failed" sheet (2026-08-24): its only columns this sheet did
  // not already carry were the Onboarding-tab cross-check and the step timings, which are
  // now here. Filter `EnrichmentStage2 = Failed` to get that sheet back, in any state.
  // "Rollout %" = the newest APPLIED rollout from the Discussion (100 = ready for enrichment,
  // 0 = not live); blank when nothing was applied or the Discussion was not read — the
  // "Rollout" cell beside it says which, so blank is never read as 0.
  const rolloutPctCell = (pr: PiRow | undefined): string | number => rolloutPercent(pr) ?? "";
  // "Enrichment Not Started — index or enrichment?" rides here since 2026-12-02: every merchant
  // that sheet listed (1,487 on 2 Dec) was already a row here (1,496). enrichmentStallOf() names
  // the side exactly as before; a merchant that is not a not-started case reads "—".
  const stallOf = (r: RawRow) => {
    const pr = piByAd.get(cellVal(r, adIdKey));
    return enrichmentStallOf(pr, enrichmentVerdictFor(pr, e2Key ? cellVal(r, e2Key) : ""), cellVal(r, statusKey));
  };
  const e2Header = [adIdKey, statusKey, "State Group", "EnrichmentStage2", "Not Started — Whose Side?", "Why Blocked", "Rollout %", "Rollout",
                    "Blocker Source", "Enrichment Blocker", "Enrichment Skipped", "Enrichment Tab (Stages)", "Enrichment Failure Reason", "Enrichment Only?", "Other Issues Remaining",
                    "Enrichment (Onboarding)", "Enrichment Source Agreement", "Enrichment Step Timing",
                    "Enrichment Total Time (secs)", "Merchant Created",
                    "AdvertiserEnrichmentConfig", "'Already in Summary' Skips", "Product Index (steps)", "Enrichment Steps", "Evidence (verbatim)",
                    ...ONB_HEADERS];
  // "Is enrichment the ONLY issue, and what else remains?" Fleet-wide missing steps are a
  // stale expectation, not this merchant's issue — derived over the whole in-scope fleet, never
  // this sheet's rows: a real gap shared by everyone listed here would read as fleet-wide.
  // e2Rows = every enrichment issue row (Failed + In Progress + Missing), for the Enrichment-only tally.
  const e2Rows = [...enr.failed, ...enr.inProgress, ...enr.missing];
  const e2GapOf = (ad: string) => stepGaps(piByAd.get(ad), platformOf(ad), agentKindOf(ad));
  const e2FleetWide = new Set(fleetWideMissingSteps(
    result.inScope.map(r => cellVal(r, adIdKey)).filter(a => !mbAd(a)).map(e2GapOf)).map(f => f.step));
  const e2BvBad = new Set(result.brandVoiceMissing.map(r => cellVal(r, adIdKey)));
  const e2CcBad = new Set(result.clientConfigMissing.map(r => cellVal(r, adIdKey)));
  const e2OnlyCheck = (r: RawRow) => {
    const ad = cellVal(r, adIdKey);
    const pr = piByAd.get(ad);
    return enrichmentOnlyCheck(pr, e2GapOf(ad), e2FleetWide, {
      brandVoiceMissing: e2BvBad.has(ad), clientConfigMissing: e2CcBad.has(ad),
      // A JS-disabled "fail" never RAN, so it is not a failed test.
      testFailed: pr?.testStatus === "fail" && !jsDisabledReason(pr, r),
    });
  };
  const e2Row = (r: RawRow, verdict: string) => {
    const ad = cellVal(r, adIdKey);
    const g  = stateGroup(cellVal(r, statusKey));
    const pr = piByAd.get(ad);
    const onb = onboardingEnrichmentStatus(pr);
    const only = e2OnlyCheck(r);
    const st = stallOf(r);
    return [ad, cellVal(r, statusKey), STATE_GROUP_LABELS[g], verdict,
            st ? st.side : "—", st ? st.why : "",
            rolloutPctCell(pr), rolloutLabel(pr),
            blockerSource(pr, g, verdict), enrichmentBlockerFor(pr, g, verdict),
            enrichmentSkipLabel(pr, cellVal(r, statusKey)), enrichmentTabLabel(pr), enrichmentFailureReasonCell(pr),
            only.verdict, only.issues.join("\n") || "None found",
            onb,
            // The two enrichment surfaces can disagree; where they do, say so on the row.
            verdict === "Completed" && onboardingEnrichmentVerdict(pr) !== "Completed"
              ? `disagree (Readiness=Completed · Onboarding=${onb})` : "agree",
            enrichmentTimingLabel(pr), enrichmentDurationSec(pr) ?? "N/A",
            createdOf(r),
            st ? st.aec : "", st ? st.inSummarySkips : "", st ? st.index : "", st ? st.enrichSteps : "", st ? st.evidence : "",
            ...onbFor(ad)];
  };
  const E2_GROUP_ORDER: StateGroup[] = STATE_GROUP_ORDER;
  const e2Aoa: (string | number)[][] = [e2Header];
  // Row order: by state group (Shipped+Flighting first), then Failed → In Progress → Missing.
  for (const g of E2_GROUP_ORDER) {
    const inG = (r: RawRow) => stateGroup(cellVal(r, statusKey)) === g;
    for (const r of enr.failed.filter(inG))     e2Aoa.push(e2Row(r, "Failed"));
    for (const r of enr.inProgress.filter(inG)) e2Aoa.push(e2Row(r, "In Progress"));
    for (const r of enr.missing.filter(inG))    e2Aoa.push(e2Row(r, "Missing"));
  }
  const wsE2 = XLSX.utils.aoa_to_sheet(withPlatformCol(e2Aoa));
  // Tally the "Enrichment Only?" verdicts for the Summary (UNKNOWN kept apart, never "only").
  e2OnlyStats = e2Rows.reduce((s, r) => {
    const v = e2OnlyCheck(r).verdict;
    if (v.startsWith("UNKNOWN")) s.unknown++;
    else if (v.startsWith("Enrichment only")) s.only++;
    else s.other++;
    return s;
  }, { only: 0, other: 0, unknown: 0 });
  wsE2["!cols"] = [{ wch: 42 }, { wch: 14 }, { wch: 18 }, { wch: 16 }, { wch: 16 }, { wch: 14 }, { wch: 90 }, { wch: 10 }, { wch: 48 }, { wch: 26 }, { wch: 90 }, { wch: 70 }, { wch: 80 }, { wch: 60 },
                   { wch: 30 }, { wch: 70 }, { wch: 24 }, { wch: 44 }, { wch: 64 }, { wch: 26 }, { wch: 16 },
                   { wch: 22 }, { wch: 10 }, { wch: 60 }, { wch: 60 }, { wch: 80 }, ...ONB_WIDTHS];
  addAutoFilter(wsE2);
  stageSheet(wb, wsE2, "EnrichmentStage2 Issues");

  // ── Live Without Enrichment (P3, 2026-12-18) — the list to hand Engineering ─────────────
  // Shipped / Flighting merchants whose Stage 2 is not Completed (Failed · In Progress · Missing), one row each, with
  // the stage, its dates and age, whose side it is on, and every discarded trigger with its sender. Read only — the
  // same rows EnrichmentStage2 Issues lists for that group, re-shaped for a ticket. Written even when empty.
  {
    const now = Date.now();
    const hubSends = new Map<string, string[]>();
    for (const e of loadLedger()) if (/enrich/i.test(e.action)) {
      const k = String(e.adID ?? "").toLowerCase(); hubSends.set(k, [...(hubSends.get(k) ?? []), e.ts]);
    }
    const live = (r: RawRow) => stateGroup(cellVal(r, statusKey)) === "shipped_flighting";
    const rows = ([["Failed", enr.failed], ["In Progress", enr.inProgress], ["Missing", enr.missing]] as [string, RawRow[]][])
      .flatMap(([v, rs]) => rs.filter(live).map(r => ({ r, v, pr: piByAd.get(cellVal(r, adIdKey)) })))
      .map(x => ({ ...x, days: enrichmentAgeDays(x.pr, now) }))
      .sort((a, b) => (b.days ?? -1) - (a.days ?? -1));   // oldest first; no time last
    const byBucket = Object.fromEntries(ENRICH_AGE_BUCKETS.map(k => [k, 0])) as Record<EnrichAgeBucket, number>;
    const aoa: (string | number)[][] = [[adIdKey, statusKey, "EnrichmentStage2", "Last Status At", "Days Without Enrichment", "Age",
      "Whose Side?", "Why", "Skip Check", "Enrichment Tab (Stages)", "Enrichment Failure Reason", "AdvertiserEnrichmentConfig",
      "Product Index (steps)", "Rollout %", "Triggers DISCARDED", "Discarded — Sent By", "Latest Discarded Trigger", "Merchant Created", "Evidence (verbatim)"]];
    for (const { r, v, pr, days } of rows) {
      const ad = cellVal(r, adIdKey);
      const bucket = enrichAgeBucket(days); byBucket[bucket]++;
      const st = stallOf(r), chk = pr ? enrichSkipCheck(pr) : null;
      const disc = pr ? discardedTriggers(pr) : [];
      const d0 = disc[0];
      // Queued / In Progress past the guardrail's stall window is a STALL, whatever the skip check calls it (a live row
      // read "RUNNING" after 107 days queued, 2026-12-18). Same split as the alert (enrichmentStallSplit).
      const stalled = v === "In Progress" && enrichmentStallSplit([pr?.readinessEnrichmentAt || pr?.enrichmentStage2At || ""], now).stalled > 0;
      const side = stalled ? "STALLED" : st ? st.side : chk ? chk.verdict : "UNKNOWN — not indexed";
      const why0 = st ? st.why : chk ? chk.why : "";
      aoa.push([ad, cellVal(r, statusKey), v, enrichmentAtFor(pr), days ?? "UNKNOWN", bucket,
        side, stalled ? `No movement for ${days} d (stall window ${enrichmentStallHours()} h) — a stall, not a backlog. ${why0}` : why0,
        chk ? chk.verdict : "UNKNOWN — not indexed", enrichmentTabLabel(pr), enrichmentFailureReasonCell(pr),
        st ? st.aec : "", st ? st.index : "", rolloutPctCell(pr),
        pr?.discussionRead ? disc.length : "UNKNOWN — Discussion not read",
        discardedBySender(disc, hubSends.get(ad.toLowerCase()) ?? []),
        d0 ? `${fmtPortalTs(d0.at) || d0.at}${d0.user ? ` by ${d0.user}` : ""} → skipped (${d0.reason})` : "",
        createdOf(r), st ? st.evidence : ""]);
    }
    liveEnrStats = { total: rows.length, byBucket };
    const ws = XLSX.utils.aoa_to_sheet(withPlatformCol(aoa));
    ws["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 14 }, { wch: 22 }, { wch: 12 }, { wch: 14 }, { wch: 14 }, { wch: 70 }, { wch: 16 },
                   { wch: 60 }, { wch: 60 }, { wch: 18 }, { wch: 50 }, { wch: 10 }, { wch: 12 }, { wch: 50 }, { wch: 60 }, { wch: 20 }, { wch: 70 }];
    addAutoFilter(ws);
    XLSX.utils.book_append_sheet(wb, ws, "Live Without Enrichment");
  }

  // ── Enrichment Skipped (Discussion) ───────────────────────────────────────────
  // The pipeline answers a trigger it will not run with "Enrichment was skipped (reason: …)",
  // posted by `enrichment_skipped_notification_processor`. Until 2026-09-15 that reason was
  // printed in ONE place — the Enrichment Blocker cell — where it was invisible twice over:
  //   · a merchant whose readiness reads Completed has no row on EnrichmentStage2 Issues at
  //     all (174 merchants with `already_triggered` on the 2026-09-15 fleet), and
  //   · a failed or MISSING step outranks the skip reason in that cell.
  // So a human retriggered the same merchant over and over — 27 of 31 triggers discarded on
  // the worst one — while every sheet still said "trigger it". This sheet is keyed by the
  // MERCHANT, not by the enrichment verdict, so the signal cannot be masked again.
  // Written even when EMPTY: "no rows" must read as "no trigger was ever discarded".
  {
    // adID → state, for the Status column (PiRows carry no state of their own).
    const statusOfAd = new Map(inScope.map(r => [cellVal(r, adIdKey), cellVal(r, statusKey)]));
    const rows = (pi ?? [])
      .filter(r => !mbRow(r))
      .map(r => ({ r, skips: r.enrichSkips ?? [], discarded: discardedTriggers(r) }))
      // not_live-only merchants with nothing discarded are the expected case — the Enrichment
      // Blocker's by-design branch already says so, and 1,000+ rows of it would bury the rest.
      .filter(x => x.discarded.length > 0 || x.skips.some(s => isNoOpSkipReason(s.reason)))
      // 2026-11-23 (ops): is the skip hiding an INDEX block or a Stage 2/3 failure? `enrichSkipCheck`
      // answers from the onboarding payload + the Enrichment tab; worst first.
      .map(x => ({ ...x, chk: enrichSkipCheck(x.r) }))
      .sort((a, b) => SKIP_CHECK_ORDER.indexOf(a.chk.verdict) - SKIP_CHECK_ORDER.indexOf(b.chk.verdict)
        || b.discarded.length - a.discarded.length || b.skips.length - a.skips.length || a.r.adID.localeCompare(b.r.adID));
    const esAoa: (string | number)[][] = [[
      "adID", "Status", "Skip Check", "Index Blocked?", "Enrichment Stage Failure", "Skip Check — Why",
      "Enrichment Tab (Stages)", "Enrichment Failure Reason", "Enrichment (Readiness)", "Rollout %", "Rollout", "Skips", "Latest Skip", "Latest Reason",
      "Reasons (all, counted)", "Manual Triggers", "Triggers DISCARDED", "Discarded — Sent By", "Latest Discarded Trigger",
      "Verdict", "Latest Skip (verbatim)",
    ]];
    // The hub's own enrichment sends per merchant — so a discarded trigger the hub sent is named as the hub's (P2).
    const hubEnrSends = new Map<string, string[]>();
    for (const e of loadLedger()) if (/enrich/i.test(e.action)) {
      const k = String(e.adID ?? "").toLowerCase(); hubEnrSends.set(k, [...(hubEnrSends.get(k) ?? []), e.ts]);
    }
    for (const { r, skips, discarded, chk } of rows) {
      // "already_triggered ×12 · not_live ×3" — every skip kept (the newest alone hid repeats).
      const byReason = [...skips.reduce((m, s) => m.set(s.reason, (m.get(s.reason) ?? 0) + 1), new Map<string, number>())]
        .sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ×${n}`).join(" · ");
      const latest = skips[0];
      const d0 = discarded[0];
      const noOp = skips.some(s => isNoOpSkipReason(s.reason));
      esAoa.push([
        r.adID,
        statusOfAd.get(r.adID) ?? "",
        chk.verdict, chk.indexBlocked, chk.stageFailure || "none", chk.why,
        enrichmentTabLabel(r), enrichmentFailureReasonCell(r),
        r.readinessEnrichmentStatus || "(not read)",
        rolloutPctCell(r), rolloutLabel(r),
        skips.length,
        latest ? fmtPortalTs(latest.ts) || latest.ts : "",
        latest ? latest.reason : "",
        byReason,
        (r.manualTriggers ?? []).length,
        discarded.length,
        discardedBySender(discarded, hubEnrSends.get(r.adID.toLowerCase()) ?? []),
        d0 ? `${fmtPortalTs(d0.at) || d0.at}${d0.user ? ` by ${d0.user}` : ""}${d0.step ? ` · step ${d0.step}` : ""} → skipped (${d0.reason})` : "",
        noOp
          ? "RETRIGGER IS A NO-OP — the pipeline already holds this enrichment; firing it again is discarded, not queued. Work the underlying step instead."
          : "Triggered while not live — enrichment does not run until the merchant ships (rollout is theirs to set).",
        latest ? latest.text.replace(/\s+/g, " ").trim() : "",
      ]);
    }
    const wsEs = XLSX.utils.aoa_to_sheet(withPlatformCol(esAoa));
    wsEs["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 18 }, { wch: 14 }, { wch: 50 }, { wch: 40 }, { wch: 80 }, { wch: 80 }, { wch: 60 },
                     { wch: 18 }, { wch: 20 }, { wch: 10 }, { wch: 48 }, { wch: 8 }, { wch: 22 }, { wch: 20 },
                     { wch: 40 }, { wch: 16 }, { wch: 18 }, { wch: 50 }, { wch: 60 }, { wch: 90 }, { wch: 70 }];
    addAutoFilter(wsEs);
    stageSheet(wb, wsEs, "Enrichment Skipped (Discussion)");
    // Enrichment-tab stage stats over the WHOLE indexed, non-blocked population (not just this
    // sheet's rows): enrichTab undefined = tab unread (UNKNOWN) · null = 404 "no config" (a read answer).
    {
      const pop = (pi ?? []).filter(r => !mbRow(r));
      const failedRows = pop.filter(r => enrichStageFailures(r.enrichTab).length > 0);
      const staleRows  = pop.filter(r => enrichStaleFailures(r).length > 0);
      const count = (xs: string[]) => [...xs.reduce((m, k) => m.set(k, (m.get(k) ?? 0) + 1), new Map<string, number>())].sort((a, b) => b[1] - a[1]);
      enrichTabStats = {
        read: pop.filter(r => r.enrichTab !== undefined).length,
        unread: pop.filter(r => r.enrichTab === undefined).length,
        noConfig: pop.filter(r => r.enrichTab === null).length,
        failed: failedRows.length, stale: staleRows.length,
        staleSkipped: staleRows.filter(r => (r.enrichSkips ?? []).length > 0).length,
        byStage: count(failedRows.flatMap(r => enrichStageFailures(r.enrichTab).map(s => s.name))),
        staleByReason: count(staleRows.flatMap(r => enrichStaleFailures(r).map(s => `${s.name}: ${s.reason || "(no reason given)"}`))),
      };
    }
    const byCheck = Object.fromEntries(SKIP_CHECK_ORDER.map(v => [v, rows.filter(x => x.chk.verdict === v).length])) as Record<EnrichSkipCheckVerdict, number>;
    enrichSkipStats = {
      merchants: rows.length,
      noOp:      rows.filter(x => x.skips.some(s => isNoOpSkipReason(s.reason))).length,
      discarded: rows.reduce((n, x) => n + x.discarded.length, 0),
      discardedMerchants: rows.filter(x => x.discarded.length > 0).length,
      byCheck,
    };
  }

  // ── Enrichment Not Started — index or enrichment? (2026-11-10, ops) ──────────────
  // Readiness not green AND (Not Started · AdvertiserEnrichmentConfig MISSING · "already in
  // summary"). Both sides' evidence on one row; `enrichmentStallOf()` names the side. Its own
  // sheet, never merged. Merchant-side blocked rows are counted, not listed (§2).
  {
    const SIDE_ORDER = ["INDEX", "ENRICHMENT", "UNKNOWN", "EXPECTED"];
    const seen = new Set<string>();
    let mbSkipped = 0;
    const rows: { r: RawRow; pr: PiRow | undefined; st: EnrichmentStall }[] = [];
    // One merchant per adID; enrichmentStallOf answers undefined for a merchant that is not a
    // "not started" case — those are skipped, not listed.
    for (const r of inScope) {
      const ad = cellVal(r, adIdKey);
      if (!ad || seen.has(ad)) continue;
      seen.add(ad);
      const pr = piByAd.get(ad);
      const st = enrichmentStallOf(pr, enrichmentVerdictFor(pr, e2Key ? cellVal(r, e2Key) : ""), cellVal(r, statusKey));
      if (!st) continue;
      if (mbAd(ad)) { mbSkipped++; continue; }
      rows.push({ r, pr, st });
    }
    rows.sort((a, b) =>
      SIDE_ORDER.indexOf(a.st.side) - SIDE_ORDER.indexOf(b.st.side)
      || STATE_GROUP_ORDER.indexOf(stateGroup(cellVal(a.r, statusKey))) - STATE_GROUP_ORDER.indexOf(stateGroup(cellVal(b.r, statusKey)))
      || cellVal(a.r, adIdKey).localeCompare(cellVal(b.r, adIdKey)));
    const enAoa: (string | number)[][] = [[
      adIdKey, statusKey, "Whose Side?", "Why Blocked", "AdvertiserEnrichmentConfig", "Enrichment (Readiness)",
      "Enrichment (Onboarding)", "'Already in Summary' Skips", "Enrichment Skipped", "Enrichment Tab (Stages)", "Enrichment Failure Reason", "Product Index (steps)",
      "Enrichment Steps", "Rollout %", "Rollout", "Evidence (verbatim)", "Enrichment Blocker", "Merchant Created",
    ]];
    for (const { r, pr, st } of rows) {
      const g = stateGroup(cellVal(r, statusKey));
      const v = enrichmentVerdictFor(pr, e2Key ? cellVal(r, e2Key) : "");
      enAoa.push([
        cellVal(r, adIdKey), cellVal(r, statusKey), st.side, st.why, st.aec,
        pr?.readinessEnrichmentStatus === undefined ? `UNKNOWN — not read (export: ${e2Key ? cellVal(r, e2Key) || "blank" : "no column"})` : (pr.readinessEnrichmentStatus || "null"),
        onboardingEnrichmentStatus(pr), st.inSummarySkips, enrichmentSkipLabel(pr, cellVal(r, statusKey)), enrichmentTabLabel(pr), enrichmentFailureReasonCell(pr),
        st.index, st.enrichSteps, rolloutPctCell(pr), rolloutLabel(pr), st.evidence,
        enrichmentBlockerFor(pr, g, v), createdOf(r),
      ]);
    }
    // REMOVED 2026-12-02 — the "Enrichment Not Started" sheet. Its columns ride on the
    // "EnrichmentStage2 Issues" part of "Enrichment Issues" (filter "Not Started — Whose Side?").
    // `enAoa` is kept only to count a not-started merchant that is NOT on that part — which
    // would otherwise vanish; the Summary prints the number (0 expected).
    void enAoa;
    const onE2 = new Set(e2Rows.map(r => cellVal(r, adIdKey)));
    enrichStallOffSheet = rows.filter(x => !onE2.has(cellVal(x.r, adIdKey))).map(x => cellVal(x.r, adIdKey));
    const by = (s: string) => rows.filter(x => x.st.side === s).length;
    enrichStallStats = {
      total: rows.length, index: by("INDEX"), enrichment: by("ENRICHMENT"), unknown: by("UNKNOWN"), expected: by("EXPECTED"),
      aecMissing: rows.filter(x => x.st.aec === "MISSING").length,
      inSummary: rows.filter(x => x.st.inSummarySkips > 0).length,
      merchantBlocked: mbSkipped,
    };
  }

  // "Resolved Since Last Run" — shared builder, see resolvedSinceLastRunSheet.
  resolvedSinceLastRunSheet(wb, result, adIdKey);

  // ── MerchantPortal UI Mismatch ──────────────────────────────────────────────────────
  // The portal contradicting ITSELF for one merchant (2026-10-12) — anchor: bfab43-96,
  // "Enrichment Pipeline: Success" on the Onboarding tab while Readiness and the rollup say
  // "Enrichment Stage 2 status: NotStarted". One row per (merchant, check); `uiMismatches()`
  // is the only definition. A report about the PORTAL — no count elsewhere moves. Written
  // even when EMPTY; merchants whose payload was never analysed are counted, never "clean".
  {
    // Only in-scope, non-blocked indexed merchants are scanned; uiMismatches() → undefined = payload
    // not analysed (counted as unread), [] = analysed and consistent.
    const statusOfAd = new Map(inScope.map(r => [cellVal(r, adIdKey), cellVal(r, statusKey)]));
    const scanned = (pi ?? []).filter(r => !mbRow(r) && statusOfAd.has(r.adID));
    const found = scanned.map(r => ({ r, mm: uiMismatches(r) }));
    const unread = found.filter(x => x.mm === undefined).length;
    const umAoa: (string | number)[][] = [[
      "adID", "Status", "Band", "Check", "Step", "MerchantPortal shows", "…but also shows", "Latest Timestamp", "Detail",
    ]];
    // Sort: by check (UI_MISMATCH_ORDER), then by band key, then adID.
    const rows = found.flatMap(({ r, mm }) => (mm ?? []).map(m => ({ r, m })))
      .sort((x, y) => UI_MISMATCH_ORDER.indexOf(x.m.check) - UI_MISMATCH_ORDER.indexOf(y.m.check)
                   || statePriority(statusOfAd.get(x.r.adID) ?? "").key.localeCompare(statePriority(statusOfAd.get(y.r.adID) ?? "").key)
                   || x.r.adID.localeCompare(y.r.adID));
    for (const { r, m } of rows) {
      const st = statusOfAd.get(r.adID) ?? "";
      umAoa.push([r.adID, st, statePriority(st).label, UI_MISMATCH_LABEL[m.check], m.step, m.shows, m.butShows,
                  m.at ? fmtPortalTs(m.at) || m.at : "", m.detail]);
    }
    const wsUm = XLSX.utils.aoa_to_sheet(withPlatformCol(umAoa));
    wsUm["!cols"] = [{ wch: 42 }, { wch: 16 }, { wch: 14 }, { wch: 8 }, { wch: 52 }, { wch: 26 }, { wch: 60 }, { wch: 70 }, { wch: 18 }, { wch: 80 }];
    addAutoFilter(wsUm);
    stageSheet(wb, wsUm, "MerchantPortal UI Mismatch");
    uiMismatchStats = {
      scanned: scanned.length, unread,
      merchants: new Set(rows.map(x => x.r.adID)).size,
      byCheck: UI_MISMATCH_ORDER.map(c => [c, rows.filter(x => x.m.check === c).length] as [UiMismatchCheck, number]),
    };
  }

  // REMOVED 2026-08-24 — "BrandVoice Missing" and "ClientConfig Missing". Each was three
  // columns (adID · Status · the flag) and every row is reproducible on the Readiness
  // sheet by filtering `BrandVoice = Missing` / `ClientConfig = Missing`, which carries
  // strictly more (Platform · Merchant Created · SafetyCheck · EnrichmentStage2 ·
  // Webhooks · Next Step). No hub GUI element referenced either sheet — the KPI tiles are
  // fed by stats and download the whole workbook. `brandVoiceMissing` / `clientConfigMissing`
  // are still computed: they drive the counts and the BA-upgrade gates.

  // Sheet 5 — Product_Index_Failures_List — productIndexCreation failures only
  // (Readiness tab; Fetch Pending / Error excluded — not an index-step failure)
  const piList = (pi ?? []).filter(r => r.verdict === "failed" && !mbRow(r));
  const piAoa = [
    ["adID", "Status", "Error_Details", ...ONB_HEADERS],
    ...piList.map(r => [r.adID, r.statusLabel, r.errorDetails, ...onbCells(r)]),
  ];
  const wsPi = XLSX.utils.aoa_to_sheet(withPlatformCol(piAoa));
  wsPi["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 22 }, { wch: 90 }, ...ONB_WIDTHS];
  addAutoFilter(wsPi);
  stageSheet(wb, wsPi, "Product_Index_Failures_List");

  // Sheet 5b — Product Index Unknown — portal-indeterminate adIDs (neither a
  // rollup failure/missing nor a confirmed pass). Error_Details = the raw signals
  // explaining WHY it is unknown, so these can be investigated rather than hidden.
  const piUnknown = (pi ?? []).filter(r => r.verdict === "unknown");
  const piuAoa = [
    ["adID", "Status", "Why_Unknown", ...ONB_HEADERS],
    ...piUnknown.map(r => [r.adID, r.statusLabel, r.errorDetails, ...onbCells(r)]),
  ];
  const wsPiu = XLSX.utils.aoa_to_sheet(withPlatformCol(piuAoa));
  wsPiu["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 22 }, { wch: 110 }, ...ONB_WIDTHS];
  addAutoFilter(wsPiu);
  stageSheet(wb, wsPiu, "Product Index Unknown");

  // Sheet 5c — Webhook Issues — SHOPIFY brands whose Webhooks are Missing or Unknown
  // (live POST /portal-api/merchants/webhooks). WooCommerce is skipped (N/A) and Registered are
  // excluded. Empty until a live run.
  // A SKIPPED check is not listed per merchant (it would be every Shopify row) — one note
  // row says so, so an empty sheet never reads as "every webhook registered".
  // Listed: Missing / Unknown verdicts whose check actually ran; skipped checks get one note row.
  const whIssues = (pi ?? []).filter(r => (r.webhookVerdict === "missing" || r.webhookVerdict === "unknown") && !r.webhookSkipped);
  const whSkipped = (pi ?? []).filter(r => r.webhookSkipped).length;
  const whAoa = [
    ["adID", "Status", "Detail", "Store signal (hint — confirm before moving)"],
    ...(whSkipped ? [[`(${whSkipped} Shopify merchants NOT CHECKED)`, "NOT CHECKED",
      "Webhook check was SKIPPED for them this run — UNKNOWN, not Registered and not Missing. Rows below are only merchants whose check ran.", ""]] : []),
    // A store signal first (G3, 2026-12-03): "402 Unavailable Shop" / "No such host" mean the
    // store is gone — registering cannot work; check the storefront instead.
    ...[...whIssues].sort((a, b) => (b.webhookStoreSignal ? 1 : 0) - (a.webhookStoreSignal ? 1 : 0) || a.adID.localeCompare(b.adID))
      .map(r => [r.adID, r.webhookVerdict === "missing" ? "Missing" : "Unknown", r.webhookDetail ?? "", r.webhookStoreSignal ?? ""]),
  ];
  const wsWh = XLSX.utils.aoa_to_sheet(withPlatformCol(whAoa));
  wsWh["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 12 }, { wch: 100 }, { wch: 90 }];
  addAutoFilter(wsWh);
  XLSX.utils.book_append_sheet(wb, wsWh, "Webhook Issues");

  // ── Safety Cleared, Not Progressed ─────────────────────────────────────────
  // Merchants whose safety block was ruled a FALSE POSITIVE and who then went nowhere:
  // still not Merchant Testing, still not Shipped. They carry no readiness numbers on any
  // other sheet because `blockedonsafety` is out of scope — the clearance is the only
  // reason to look at them, and it lives in the Discussion.
  //
  // WRITTEN EVEN WHEN EMPTY, with what was scanned stated on the sheet: "no rows" must
  // read as *nobody is stuck*, never as *the scan did not run* or *we never read the
  // Discussion*. Those are three different answers and only one of them is good news.
  const scHead = ["adID", "Platform", "Pri", "Priority (state band)", "State",
                  "Clearance Verdict", "Expected State", "Clearance Op ID", "Safety Version",
                  "Cleared", "Days Since Clearance", "Cleared By",
                  "Evidence Source", "Evidence (verbatim)",
                  "SafetyCheckStatus now", "Whose side is it on?", "What is still holding it"];
  const scAoa: (string | number)[][] = [scHead, ...clearedRows.map(c => [
    c.adID, platformOf(c.adID), c.pri, c.priLabel, c.state,
    c.verdict || "(clearance raised, no verdict)",
    c.expected,
    c.opId || "(none in the entry)",
    c.safetyVersion || "(not named)",
    fmtPortalTs(c.clearedAt) || "(no timestamp)",
    // An unknown age is said in words. A blank or a 0 would both read as "just now".
    c.ageDays === null ? "UNKNOWN — the entry carries no timestamp" : c.ageDays,
    c.clearedBy || "(not recorded)",
    c.source, c.evidence,
    c.safetyNow, c.ownerNote, c.blocker,
  ])];
  // The scan note rides on the sheet itself, under the data, so a reader who opens an
  // empty sheet knows exactly what was looked at and what an empty result means.
  // How many indexed merchants' Discussions were actually read (the scan note states it).
  const discRead = (pi ?? []).filter(r => r.discussionRead === true).length;
  const discTotal = (pi ?? []).length;
  scAoa.push(
    [],
    ["SCAN NOTE — what an empty sheet means"],
    ["Population scanned", "every MAIN-SCOPE, isEligible \"Eligible\" row in the input (Shipped · Flighting · Merchant Testing · Processing), including rows whose SafetyCheckStatus is not Safe."],
    ["Out of main scope — counted, NOT listed", `${clearedOutsideN} cleared merchant(s) sit in an out-of-scope state (Blocked on Safety · Blocked on Merchant · Store Unavailable …) or are not isEligible "Eligible", and have no row on any export sheet. Found from export cells only — those merchants are not indexed, so their Discussion was not read.`],
    ["Excluded from this sheet", `merchants already in ${PROGRESSED_STATES_LABEL.join(" / ")} — the clearance did its job for those.`],
    ["Source 1 — Discussion", pi === null
      ? "NOT READ — no index run in this export, so a clearance posted in the Discussion could not have shown here."
      : `read for ${discRead} of ${discTotal} indexed merchant(s). A merchant whose Discussion failed to load is UNKNOWN, not clean.`],
    ["Source 2 — export cells", `every cell of every row matched against ${FALSE_POSITIVE_RE} — so the verdict is found even if the portal writes it to a column nobody added a key for.`],
    ["Clearance wording", String(SAFETY_CLEARANCE_RE)],
    ["Override", "MCP_SAFETY_CLEARANCE_RE (which entries are clearance-related) · MCP_FALSE_POSITIVE_RE (which verdict confirms a false positive)"],
    ["Merchant-side rows", "KEPT on this sheet, and labelled in \"Whose side is it on?\" — like Error Catalog, this sheet is about a SIGNAL, not about who is in scope. Excluding them would hide the merchants most likely to be stuck."],
    ["Raised but UNANSWERED", `${clearanceNoVerdict.length} merchant(s) have a clearance entry with no verdict yet — a different problem, deliberately NOT counted above.`],
  );
  const wsSc = XLSX.utils.aoa_to_sheet(scAoa);
  wsSc["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 6 }, { wch: 32 }, { wch: 20 },
                   { wch: 28 }, { wch: 26 }, { wch: 40 }, { wch: 14 },
                   { wch: 22 }, { wch: 26 }, { wch: 28 },
                   { wch: 26 }, { wch: 90 },
                   { wch: 30 }, { wch: 70 }, { wch: 80 }];
  addAutoFilter(wsSc);
  XLSX.utils.book_append_sheet(wb, wsSc, "Safety Cleared Not Progressed");

  // ── Real Unsafe (2026-10-23) — every state of the pull, Blocked on Safety excluded ──
  const ruRep = realUnsafeRows(result);
  const ruDelta = realUnsafeDeltaOf(result, ruRep);
  appendRealUnsafeSheet(wb, ruRep, ruDelta);
  // ── Not Eligible - Safe Onboarded (2026-11-04) — every state, eligibility flag looks stale ──
  appendNotEligibleSafeSheet(wb, notEligibleSafeOnboardedRows(result));
  // ── Blocked on Safety / Merchant - Action (2026-12-09): only on their OWN pull since 2026-12-18 (stateShownBy) — the full
  // workbook (MCP Only · All Processing / Merchant Testing · an upload) never reads either state; its Summary names the pull.
  if (stateShownBy("Blocked on Safety", result.datasetLabel)) appendSafetyBlockSheet(wb, safetyBlockRows(result), result.population);
  if (stateShownBy("Blocked on Merchant", result.datasetLabel)) appendMerchantBlockSheet(wb, merchantBlockRows(result), result.population);
  // ── Block Reverted (2026-10-27) — every state, last block ended by automation ──
  // (2026-10-28) Merchant-Side Ingestion merchants only — same pi ∪ piOutOfScope population.
  appendBlockRevertSheet(wb, blockRevertRows(result, pi, piOutOfScope));

  // Sheets 6 & 7 — step-level analysis (only when a live index run produced data)
  // ── Index-run-only sheets: everything inside this `if (pi)` needs the live step table. ──
  if (pi) {
    // Onboarding Steps — the portal's Onboarding tab, every queried merchant, one row per
    // merchant × step. Mirrors the tab's own columns (Step Name · Status · Time Elapsed
    // (secs) · Start · End) plus its header block (Overall Time Elapsed without
    // enrichment · Onboarding Start Time · complete?) plus the whole tab in one cell.
    // N/A means exactly what it means on the tab: nothing reported — never 0 and never
    // "no timestamp = never ran".
    //
    // ONE ROW PER adID. Every issue for a merchant is merged into that row — the failed
    // steps, the skipped steps and the deduped errors are each their own multi-line cell
    // (toggle Wrap Text) — so a merchant is never spread across N rows. Rows are ordered
    // failures → skipped-only → clean; filter "Step Health" ≠ Clean for the problem list.
    // SKIPPED is tracked apart from Failed: the portal renders it as its own status and a
    // skip means "did not run", not "broke" — some are routine (Entry Point Creation).
    const stepFailAoa: (string | number)[][] = [
      ["adID", "Step to Fix", "Why It Failed", "Failed (verified)", "False Errors", "Reported by portal",
       "Verification", "Merchant Status", "All Failed Steps", "Skipped", "Skipped Steps",
       "Onboarding Overall (no enrichment)", "Onboarding Start Time", "Attempt Integrity", "Onboarding Tab (all steps)"],
    ];
    const stepMerchantStatus = new Map(inScope.map(r => [cellVal(r, adIdKey), cellVal(r, statusKey)]));
    // The step sheets below (Onboarding Failures · Failure Rollup · Verification) all read
    // `pi` directly, so they get the carve-out applied once, here.
    const piWork = pi.filter(r => !mbRow(r));
    // One Onboarding Failures row per merchant: "what to fix" columns first, then the evidence.
    const merchantStepRow = (r: PiRow): (string | number)[] => {
      const failed  = r.failedSteps  ?? [];
      const skipped = r.skippedSteps ?? [];
      const first   = primaryFailedStep(r);
      const real  = verifiedFailedSteps(r);
      const false_ = falseErrorSteps(r);
      return [
        r.adID,
        // The two columns that answer "what do I fix?" sit immediately after the adID.
        first ? first.stepName : "",
        (first?.errorMessage ?? "").replace(/\s+/g, " ").trim() || (first ? first.status : ""),
        // Split, not substituted: the portal's raw count stays on the row beside the
        // verified one, so a reader can see exactly how far the two diverge and why.
        real.length,
        false_.length,
        failed.length,
        verificationVerdict(r),
        stepMerchantStatus.get(r.adID) ?? "",
        failed.map(stepTabLine).join("\n"),
        skipped.length,
        skipped.map(stepTabLine).join("\n"),
        onboardingOverallLabel(r),
        fmtPortalTs(r.onboardingStartAt) || "N/A",
        attemptNote(r),
        onboardingTabView(r),
      ];
    };
    // FAILURES ONLY. A merchant with nothing failed is not a worklist item, and burying
    // the ~1 in N that needs fixing under every clean row is what made failures hard to
    // find. Skipped-only and clean merchants are still visible on the Test Failed sheet's
    // "Step Health" column; this sheet is the fix queue. Most failures first, then adID.
    //
    // TRACKED ONLY WHEN THE PORTAL SAYS ONBOARDING DID NOT COMPLETE (2026-09-11, per ops).
    // `isCompletedSuccessfully: true` — "All onboarding steps completed successfully" on the
    // tab — means the failed steps still on the payload belong to a superseded attempt: 134
    // of the 267 merchants on this sheet on 2026-09-11 were exactly that. They move to
    // "Onboarding Ignored (Complete)" with every ignored error named. `false` AND an UNKNOWN
    // verdict stay here — a completion the portal never claimed is never assumed.
    const hasFailed = (r: PiRow) => (r.failedSteps?.length ?? 0) > 0;
    onbCompleteIgnored.onboardingFailures = piWork.filter(r => hasFailed(r) && isFullyOnboarded(r)).map(r => r.adID);
    const failing = piWork
      .filter(r => hasFailed(r) && !isFullyOnboarded(r))
      .sort((a, b) => (b.failedSteps?.length ?? 0) - (a.failedSteps?.length ?? 0) || a.adID.localeCompare(b.adID));
    for (const r of failing) stepFailAoa.push(merchantStepRow(r));
    const wsSf = XLSX.utils.aoa_to_sheet(withPlatformCol(stepFailAoa));
    wsSf["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 32 }, { wch: 80 }, { wch: 16 }, { wch: 13 }, { wch: 18 },
                     { wch: 30 }, { wch: 18 }, { wch: 70 }, { wch: 9 }, { wch: 50 }, { wch: 28 }, { wch: 26 },
                     { wch: 70 }, { wch: 90 }];
    addAutoFilter(wsSf);
    stageSheet(wb, wsSf, "Onboarding Failures");

    // ── Onboarding Partial / In Progress — see onboardingProgressAoa ────────────
    {
      const op = onboardingProgressAoa(piWork, a => stepMerchantStatus.get(a));
      const wsPp = XLSX.utils.aoa_to_sheet(op.aoa);
      wsPp["!cols"] = ONB_PROGRESS_WIDTHS;
      addAutoFilter(wsPp);
      stageSheet(wb, wsPp, "Onboarding Partial / In Progress");
      onbProgressStats = { partial: op.partial, inProgress: op.inProgress };
    }

    // Failure Rollup — WHICH STEP is breaking, across the whole fleet. One row per step
    // name: how many merchants it blocks, a sample of them, and an example error. This is
    // the "what needs to be resolved" view — fix the top row and N merchants move.
    //
    // ⚠ The blast-radius column counts VERIFIED failures only. A step whose error is a
    // stale "Step Failure Reasons" entry left over from an attempt that has since
    // succeeded would otherwise sit at the top of the fix queue and send the fleet after
    // a bug that is not there. The false ones are NOT deleted — they get their own
    // column, so the difference from the raw portal count is visible on the same row.
    interface FailAgg { n: number; falseN: number; ignoredN: number; ads: string[]; errs: Map<string, number> }
    const byStep = new Map<string, FailAgg>();
    // Fold every failed step into its step's aggregate: ignored (Fully Onboarded) / false (stale) /
    // verified — only verified ones count toward the blast radius and the sample adIDs.
    for (const r of piWork) {
      // Portal says onboarding completed successfully ⇒ its failed steps are leftovers. Counted
      // in their own column, never in the blast radius — same rule as Onboarding Failures.
      const complete = isFullyOnboarded(r);
      for (const s of r.failedSteps ?? []) {
        const e: FailAgg = byStep.get(s.stepName) ?? { n: 0, falseN: 0, ignoredN: 0, ads: [], errs: new Map<string, number>() };
        if (complete) { e.ignoredN++; byStep.set(s.stepName, e); continue; }
        if (s.verified === "stale") { e.falseN++; byStep.set(s.stepName, e); continue; }
        e.n++;
        if (e.ads.length < 10) e.ads.push(r.adID);
        const msg = (s.errorMessage ?? "").replace(/\s+/g, " ").trim() || s.status || "(no error text)";
        e.errs.set(msg, (e.errs.get(msg) ?? 0) + 1);
        byStep.set(s.stepName, e);
      }
    }
    const rollAoa: (string | number)[][] = [
      ["Step Name", "Merchants Failing (verified)", "False Errors (excluded)",
       "Ignored — portal: completed successfully", "Reported by portal",
       "Distinct Errors", "Most Common Error", "Sample adIDs (up to 10)"],
    ];
    for (const [name, e] of [...byStep.entries()].sort((a, b) => b[1].n - a[1].n || a[0].localeCompare(b[0]))) {
      const top = [...e.errs.entries()].sort((x, y) => y[1] - x[1])[0];
      rollAoa.push([name, e.n, e.falseN, e.ignoredN, e.n + e.falseN + e.ignoredN, e.errs.size,
                    top ? `${top[0]}${top[1] > 1 ? `  (×${top[1]})` : ""}` : "", e.ads.join("\n")]);
    }
    const wsRoll = XLSX.utils.aoa_to_sheet(rollAoa);
    wsRoll["!cols"] = [{ wch: 34 }, { wch: 26 }, { wch: 22 }, { wch: 22 }, { wch: 18 }, { wch: 16 }, { wch: 100 }, { wch: 44 }];
    addAutoFilter(wsRoll);
    stageSheet(wb, wsRoll, "Failure Rollup");

    // ── Verification — the audit trail behind every number above ──────────────────
    // One row per merchant × failure claim: which surfaces asserted it, what the step's
    // own status says, the verdict, and the evidence. This is the sheet you open when a
    // count here disagrees with the portal: it names, per claim, exactly why.
    const vAoa: (string | number)[][] = [[
      "adID", "Status", "Step", "Verdict", "Claimed By", "Step Status (own)", "Claim Text",
      "Evidence", "Step Ran At", "Age vs newest step", "Attempts in payload", "Attempt Integrity",
    ]];
    // Worst first: a false error being reported is the actionable finding, then a
    // disagreement a human has to break, then what could not be checked at all.
    const V_ORDER: Record<string, number> = { stale: 0, disputed: 1, unverified: 2, confirmed: 3 };
    // DISAGREEMENTS ONLY (2026-12-02 cleanup): a CONFIRMED claim, an UNVERIFIED one (one
    // source spoke) and a merchant with NO CLAIMS are not disagreements — they were 1,621 of
    // 3,100 rows on the MCP run. Every verdict is still COUNTED on the Summary's DOUBLE
    // VERIFICATION block and carried in each merchant's `Verification` column, so nothing
    // becomes invisible; this sheet lists what a human has to look at.
    const V_LISTED = new Set(["stale", "disputed"]);
    // Only FALSE ERROR (stale) and DISPUTED claims are listed — see V_LISTED above.
    const vRows = piWork.flatMap(r => (r.verify?.claims ?? []).filter(c => V_LISTED.has(c.verdict)).map(c => ({ r, c })));
    vRows.sort((a, b) =>
      (V_ORDER[a.c.verdict] ?? 9) - (V_ORDER[b.c.verdict] ?? 9) || a.r.adID.localeCompare(b.r.adID));
    for (const { r, c } of vRows) {
      vAoa.push([
        r.adID,
        stepMerchantStatus.get(r.adID) ?? "",
        c.step,
        c.verdict === "stale" ? "FALSE ERROR" : c.verdict.toUpperCase(),
        c.sources.join(" + "),
        c.ownStatus || "(no row in the Onboarding tab)",
        c.text,
        c.evidence,
        fmtPortalTs(c.ranAt) || "N/A",
        c.ageHours != null && c.ageHours >= 1 ? fmtAge(c.ageHours) : "",
        r.verify?.attempt.attempts ?? 0,
        r.verify?.attempt.note ?? "",
      ]);
    }
    // A payload that was never analysed is UNKNOWN and keeps a row. A merchant analysed
    // with no claim is verified clean — counted, not listed (2026-12-02).
    for (const r of piWork) {
      if (r.verify) continue;
      vAoa.push([
        r.adID, stepMerchantStatus.get(r.adID) ?? "", "—",
        "NOT VERIFIED", "", "", "",
        "The onboarding payload was never analysed (fetch error / non-JSON) — UNKNOWN, not clean.",
        "", "", 0, "",
      ]);
    }
    // ── Step gaps — every expected step that is not a clean Success ───────────────
    // MAIN-SCOPE STATES ONLY (inMainScope). Those are the states
    // where a step gap is actionable; a merchant that has not entered onboarding has no
    // steps by design, and reporting them would drown the sheet.
    //
    // Measured against EXPECTED_STEPS — the portal's full 15-step table. A step MISSING
    // from the payload has no row on the Onboarding tab, so no scan of the steps that ARE
    // there could ever have found it; Step Matrix shows that gap as MISSING.
    //
    // CLIENT-BLOCKED merchants are removed here too. "WooCommerce credentials not found"
    // means the catalog can never ingest until the MERCHANT re-authorizes their store, so
    // every step downstream of ingestion reads Failed/MISSING for one reason that is not
    // ours — a fleet of them at the top of the sheet buries the gaps we can actually work.
    // They are already fully out of scope for readiness (2026-07-27); this is the last
    // surface that still listed them. Nothing is lost: they keep the
    // "Client Blocked (Re-OAuth)" sheet, which carries the same onboarding block.
    const gapStateOf = (adID: string) => stepMerchantStatus.get(adID) ?? "";
    // Population: indexed merchants in the MAIN SCOPE (`inMainScope`, the one whitelist), minus
    // merchant-side blocked. 2026-12-09: was a typed {Shipped, Merchant Testing, Processing}
    // copy — it dropped Flighting and the newly in-scope Blocked / Bug Fixing states.
    const gapInState = pi.filter(r => inMainScope(gapStateOf(r.adID)));
    const gapClientBlocked = gapInState.filter(r => isMerchantBlocked(r));
    const gapMerchants = gapInState
      .filter(r => !isMerchantBlocked(r))
      .sort((a, b) => a.adID.localeCompare(b.adID));
    stepSheetExcluded = {
      clientBlocked: gapClientBlocked.length,
      adIDs: gapClientBlocked.map(r => r.adID),
    };

    // REMOVED 2026-12-02 — the row-per-gap "Step Gaps" sheet (8,805 rows on the MCP run).
    // Every gap it listed is a cell on "Step Matrix" (same population, same stepGaps()), and
    // the error text of a failed step is on "Onboarding Failures". The gaps are still derived
    // here: Step Matrix, Shipped - Why Not BA and the Summary read them.
    const gapByAd = new Map<string, StepGap[] | undefined>();
    // gapByAd value undefined = step table unread (stepGaps' UNKNOWN) — kept as undefined, never [].
    for (const r of gapMerchants) gapByAd.set(r.adID, stepGaps(r, platformOf(r.adID), agentKindOf(r.adID)));
    // A step MISSING for (almost) the whole fleet is a stale expectation, not 1,267
    // per-merchant gaps — see fleetWideMissingSteps(). Derived from THIS run, reported in
    // the Summary, and used to answer "any missing step except enrichment?" honestly.
    const fleetWide    = fleetWideMissingSteps([...gapByAd.values()]);
    const fleetWideSet = new Set(fleetWide.map(f => f.step));
    // ── Step Matrix — ONE ROW PER MERCHANT, ONE COLUMN PER STEP ───────────────────
    // The list-building sheet. Every step is its own column carrying one short, uniform
    // value, so a single AutoFilter dropdown ("Product Ingestion = Failed") gives the exact
    // adID list to copy out. The error text is on "Onboarding Failures"; this
    // one deliberately carries none, because a wall of prose is what makes a sheet hard to
    // filter and paste from.
    //
    // Cell values are a CLOSED SET, so each is one dropdown entry:
    //   Success · Success (N/A) · Failed · Skipped · MISSING · (no status) · n/a (Shopify only)
    //   · n/a (content agent)
    // (The grid itself is appended further down via appendStepMatrixSheet.)
    // The Step Matrix SHEET's rows (2026-12-29, ops): "Blocked on Merchant or Safety — remove from the Step Matrix, since if
    // there is an issue with Product Ingestion it will fail until the merchant fixes it" · "missing Waitlisted in Step Matrix
    // exports". stepMatrixSheetMerchants: the main scope + the pull's own extra scope (Waitlisted / Pending Analysis / Ready
    // for Merchant on MCP Only), never a Blocked state. Fleet-wide MISSING and every other sheet keep gapMerchants.
    const smMerchants = stepMatrixSheetMerchants(pi, gapStateOf, new Set(result.inScopeAdIds));
    for (const r of smMerchants) if (!gapByAd.has(r.adID)) gapByAd.set(r.adID, stepGaps(r, platformOf(r.adID), agentKindOf(r.adID)));
    const gapSumAoa = stepMatrixAoa(smMerchants, gapStateOf, gapByAd, fleetWideSet);
    // What the Summary reports about "any missing step except enrichment?" — computed over
    // the SAME population the Step Matrix prints (every in-scope state), so Processing and
    // Shipped are answered as directly as Merchant Testing.
    {
      // Per state: how many merchants have a REAL missing step (not enrichment, not fleet-wide).
      const perState = new Map<string, { scanned: number; withRealMissing: number; byStep: Map<string, number> }>();
      for (const r of gapMerchants) {
        const st = gapStateOf(r.adID) || "(no Status in the extract)";
        const e = perState.get(st) ?? { scanned: 0, withRealMissing: 0, byStep: new Map<string, number>() };
        e.scanned++;
        const real = missingStepsExcludingEnrichment(gapByAd.get(r.adID), fleetWideSet) ?? [];
        if (real.length) e.withRealMissing++;
        for (const g of real) e.byStep.set(g.step, (e.byStep.get(g.step) ?? 0) + 1);
        perState.set(st, e);
      }
      gapShapeStats = {
        fleetWide,
        byState: [...perState.entries()]
          .map(([state, e]) => ({
            state, scanned: e.scanned, withRealMissing: e.withRealMissing,
            byStep: [...e.byStep.entries()].sort((a, b) => b[1] - a[1]),
          }))
          .sort((a, b) => b.withRealMissing - a.withRealMissing || b.scanned - a.scanned),
      };
    }
    // ── Shipped — Why Not BA ──────────────────────────────────────────────────────
    // The question this sheet answers: a Shipped MCP merchant is BY DEFINITION not yet
    // upgraded (upgrading drops it out of the experience=MCP pull entirely), so what is
    // actually different between the ones that look ready and the ones that do not?
    //
    // It cross-tabs the two independent readings the user asked to compare:
    //   ALL READINESS GREEN  — the gate set (Product Index · Enrichment · BrandVoice ·
    //                          ClientConfig), computed by computeGreenReady
    //   STEP GAPS            — the onboarding step table vs EXPECTED_STEPS
    //
    // The interesting cell is green + gaps: readiness says ship it, the step table says
    // something never ran. That combination is invisible on every other sheet.
    const bvMissAd = new Set(result.brandVoiceMissing.map(r => cellVal(r, adIdKey)));
    const ccMissAd = new Set(result.clientConfigMissing.map(r => cellVal(r, adIdKey)));
    // Merchant-side blocked merchants are off this sheet too (2026-08-31): the answer to
    // "why has it not upgraded" is the merchant, not us, and it is already spelled out on
    // "Merchant-Side Ingestion" / "Client Blocked (Re-OAuth)".
    const shippedRows = dedupeByAdId(
      inScope.filter(r => norm(cellVal(r, statusKey)) === "shipped"), adIdKey)
      .filter(r => !isMerchantBlocked(piByAd.get(cellVal(r, adIdKey))));

    const whyAoa: (string | number)[][] = [[
      "adID", "All Readiness Green", "Step Gaps", "Verdict — why not upgraded to BA",
      "Blocking Gate", "Product Index", "Enrichment", "BrandVoice", "ClientConfig",
      "Failed Steps", "Missing Steps", "Skipped", "N/A Timing", "Total Gaps",
      "Worst Gap",
      // Absorbed from the retired "BA Upgrade Ready" sheet: a merchant can be
      // upgrade-ready and still have a failed last test (the test does not gate the
      // upgrade), so the outcome travels with the verdict.
      "Last Test", "Last Test At", "Session", ...ONB_HEADERS,
    ]];
    // Cross-tab counters for the Summary (green+clean · green+gaps · not green · not indexed).
    let whyGreenClean = 0, whyGreenGaps = 0, whyNotGreen = 0, whyNotIndexed = 0;
    for (const row of shippedRows) {
      const adID = cellVal(row, adIdKey);
      const pr   = piByAd.get(adID);
      const g    = stepGaps(pr, platformOf(adID), agentKindOf(adID));
      const enrV = enrichmentVerdictFor(pr, e2Key ? cellVal(row, e2Key) : "");
      const green = greenAdIds.has(adID);
      // `g` is undefined when the step table was not read. `!pr` is caught below, but a PiRow with
      // an unread table (g undefined) falls through to "Clean" / "NO BLOCKER FOUND" via `g ?? []`.
      const nFail = (g ?? []).filter(x => x.kind === "failed").length;
      const nMiss = (g ?? []).filter(x => x.kind === "missing").length;
      const nSkip = (g ?? []).filter(x => x.kind === "skipped").length;
      const nNa   = (g ?? []).filter(x => x.kind === "na_timing").length;

      // The blocking gate, in the same cascade order computeBaUpgradeReport uses, so the
      // two surfaces can never disagree about which gate owns a merchant.
      let gate = "";
      // Name the blocker, not the family. "Merchant-side blocked" alone read the same for a
      // suspended host and for a store that ingested zero products — and the second is the
      // whole answer to "why has it not upgraded", so it says so here.
      if (isMerchantBlocked(pr))                  gate = `Merchant-side blocked — ${merchantIngestLabel(pr) || "credentials / re-OAuth"}`;
      else if (!pr)                               gate = "Not indexed (UNKNOWN)";
      else if (pr.verdict !== "pass" || (pr.failedSteps?.length ?? 0) > 0 ||
               (pr.missingRequired?.length ?? 0) > 0) gate = "Product Index not green";
      else if (enrV !== "Completed")               gate = `Enrichment ${enrV}`;
      else if (bvMissAd.has(adID))                 gate = "BrandVoice not enabled";
      else if (ccMissAd.has(adID))                 gate = "ClientConfig not enabled";

      let verdict: string;
      if (!pr) {
        whyNotIndexed++;
        verdict = "UNKNOWN — not covered by the index run; no readiness or step data was read for this merchant";
      } else if (!green) {
        whyNotGreen++;
        verdict = `Blocked — ${gate || "a readiness gate is not green"}`;
      } else if ((g ?? []).length === 0) {
        whyGreenClean++;
        verdict = "NO BLOCKER FOUND — every readiness gate is green and every expected step is a clean Success. Nothing here explains why it has not upgraded.";
      } else {
        whyGreenGaps++;
        verdict = `Readiness GREEN but ${stepGapSummary(g)} — the step table is the only thing separating this merchant from the clean ones`;
      }

      const worst = (g ?? []).slice().sort((a, b) => a.severity - b.severity)[0];
      whyAoa.push([
        adID, green ? "Yes" : "No", stepGapSummary(g) || "Clean", verdict, gate || "(none)",
        pr ? pr.statusLabel : "not indexed", enrV,
        bvMissAd.has(adID) ? "Missing" : "Enabled", ccMissAd.has(adID) ? "Missing" : "Enabled",
        nFail, nMiss, nSkip, nNa, (g ?? []).length,
        worst ? `${worst.step} — ${worst.kindLabel}` : "",
        pr?.testStatus === "pass" ? "Pass" : pr?.testStatus === "fail" ? "Fail"
          : pr?.testStatus === "not_run" ? "Not Run" : "not fetched",
        pr?.testFinishedAt ?? "", pr?.testSession ?? "", ...onbCells(pr),
      ]);
    }
    // Green + gaps first — that is the population the sheet was built to expose.
    const whyRank = (v: string) => v.startsWith("Readiness GREEN but") ? 0 : v.startsWith("NO BLOCKER") ? 1 : v.startsWith("UNKNOWN") ? 3 : 2;
    const whyBody = whyAoa.slice(1).sort((a, b) => whyRank(String(a[3])) - whyRank(String(b[3])) || String(a[0]).localeCompare(String(b[0])));
    const wsWhy = XLSX.utils.aoa_to_sheet(withPlatformCol([whyAoa[0], ...whyBody]));
    wsWhy["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 20 }, { wch: 40 }, { wch: 90 }, { wch: 28 },
                      { wch: 34 }, { wch: 14 }, { wch: 12 }, { wch: 12 }, { wch: 9 }, { wch: 10 },
                      { wch: 9 }, { wch: 11 }, { wch: 11 }, { wch: 50 }, { wch: 12 }, { wch: 22 },
                      { wch: 38 }, ...ONB_WIDTHS];
    addAutoFilter(wsWhy);
    XLSX.utils.book_append_sheet(wb, wsWhy, "Shipped - Why Not BA");
    shippedWhyStats = { total: shippedRows.length, greenClean: whyGreenClean, greenGaps: whyGreenGaps, notGreen: whyNotGreen, notIndexed: whyNotIndexed };

    // REMOVED 2026-12-02 — "Merchant Testing - Onb Errors". It was Step Matrix filtered to
    // State = Merchant Testing (1,373 of its 1,374 merchants were also on Onboarding
    // Failures): filter Step Matrix by State, and "Missing excl. Enrichment" answers "is
    // anything missing besides enrichment" there for every state.

    // ── Onboarding Ignored (Complete) ─────────────────────────────────────────────
    // Every merchant the "completed successfully" rule took off an onboarding-failure surface,
    // with WHAT was ignored. Removed, never dropped: an ignored error you cannot see is
    // indistinguishable from one that was never there. Written even when EMPTY.
    // Fully Onboarded merchants that still carry failed steps or actionable gaps — what was ignored.
    const ignoredComplete = piWork
      .filter(r => isFullyOnboarded(r))
      .map(r => ({ r, failed: r.failedSteps ?? [], gaps: actionableGaps(r, platformOf(r.adID), agentKindOf(r.adID)) }))
      .filter(x => x.failed.length > 0 || x.gaps.length > 0)
      .sort((a, b) => b.failed.length - a.failed.length || b.gaps.length - a.gaps.length || a.r.adID.localeCompare(b.r.adID));
    const igAoa: (string | number)[][] = [[
      "adID", "Merchant Status", "Portal Verdict", "Failed Steps Ignored", "Step Gaps Ignored",
      "Ignored Onboarding Errors (named)", "Ignored Step Gaps (named)", "Removed From",
    ]];
    for (const { r, failed, gaps } of ignoredComplete) {
      igAoa.push([
        r.adID,
        stepMerchantStatus.get(r.adID) ?? "",
        "Completed Successfully: Yes — all onboarding steps completed successfully",
        failed.length,
        gaps.length,
        staleOnboardingErrors(r).join("\n"),
        gaps.map(g => `${g.step} — ${g.kindLabel}`).join("\n"),
        [
          failed.length ? "Onboarding Failures · Failure Rollup" : "",
          gaps.length ? "onboarding-error counts (Summary · dashboard)" : "",
        ].filter(Boolean).join(" · "),
      ]);
    }
    const wsIg = XLSX.utils.aoa_to_sheet(withPlatformCol(igAoa));
    wsIg["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 18 }, { wch: 44 }, { wch: 12 }, { wch: 12 },
                     { wch: 90 }, { wch: 60 }, { wch: 60 }];
    addAutoFilter(wsIg);
    stageSheet(wb, wsIg, "Onboarding Ignored (Complete)");

    appendStepMatrixSheet(wb, gapSumAoa);

    // Verification rows were built above (vAoa); appended here so it sits after Step Matrix.
    const wsV = XLSX.utils.aoa_to_sheet(withPlatformCol(vAoa));
    wsV["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 18 }, { wch: 32 }, { wch: 14 }, { wch: 22 },
                    { wch: 28 }, { wch: 80 }, { wch: 100 }, { wch: 26 }, { wch: 18 }, { wch: 18 }, { wch: 70 }];
    addAutoFilter(wsV);
    stageSheet(wb, wsV, "Verification");

    // REMOVED 2026-08-24 — "Missing Steps". It was a per-merchant rollup of the portal's
    // own onboardingOverallStatus.missingSteps. That rollup now rides on the Step Matrix as
    // the `Portal Missing Steps` column, beside the per-step MISSING cells derived from the
    // step table — so the two sources sit on one row and a disagreement is visible instead
    // of living on separate sheets. The per-step work list with the retrigger history is
    // still its own sheet: "Missing Steps (Action)".

    // ── Missing Steps (Action) — the work list ─────────────────────────────────
    // One row per merchant × missing step. Two columns carry the whole point:
    //   Expected (by design)  — Enrichment on a non-live merchant. It does not run until
    //                           the merchant is Live, so retriggering it does nothing.
    //   Trigger Now?          — Yes/No WITH the reason, cross-checked against the retrigger
    //                           ledger, so the same step is not fired run after run.
    //   Pri / Priority          — the state's work band. Rows are sorted by it first, so the
    //                             sheet opens on the P1 (Live) work.
    //   Auto-Retrigger (guard)  — what the Merchant Fixer will ACTUALLY do, from the shared
    //                             `retrigger-policy`. Stricter than "Trigger Now?" on purpose:
    //                             only a MISSING, never-triggered step in the default P1-P3
    //                             scope is ever fired automatically. Both columns are cut from
    //                             the same decision, so they cannot disagree by accident.
    const msHead = ["adID", "Platform", "Pri", "Priority (state band)", "State", "State Group",
                    "Missing Step", "Step Key (retrigger API)",
                    "Expected (by design)", "Trigger Now?", "Why",
                    "Auto-Retrigger (guardrail)", "Guardrail Reason",
                    "Last Triggered", "Last Triggered (ago)",
                    "Triggered (times)", "Trigger Source", "Manual Trigger (Discussion)",
                    "Trigger DISCARDED (Discussion)", "Manual Triggers — merchant (no step named)"];
    const msAoa: (string | number)[][] = [msHead, ...msRows.map(m => { const c = msTriggerCells(m); return [
      m.adID, platformOf(m.adID), m.pri, m.priLabel, m.state, STATE_GROUP_LABELS[m.group],
      m.step, m.stepKey || "(not retriggerable)",
      m.expected ? (stepSelfFixesIn(m.stepKey, m.state) ? "Yes — set when moved to Processing" : "Yes — enrichment waits for Live") : "No",
      m.action, m.why,
      m.guard, m.guardWhy,
      c.last,
      agoLabel(m.lastTriggered) || "—",
      m.triggerCount,
      c.source,
      c.manual,
      c.discarded,
      c.merchant,
    ]; })];
    const wsMsa = XLSX.utils.aoa_to_sheet(msAoa);
    wsMsa["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 6 }, { wch: 32 }, { wch: 18 }, { wch: 20 },
                      { wch: 34 }, { wch: 28 },
                      { wch: 30 }, { wch: 44 }, { wch: 76 },
                      { wch: 34 }, { wch: 96 },
                      { wch: 24 }, { wch: 16 },
                      { wch: 16 }, { wch: 30 }, { wch: 80 }, { wch: 80 }];
    addAutoFilter(wsMsa);
    XLSX.utils.book_append_sheet(wb, wsMsa, "Missing Steps (Action)");
    appendWhoFixesSheet(wb, whoFixesFor(result, pi));


    // REMOVED 2026-08-24 — "Enrichment Failed". It was `EnrichmentStage2 Issues` narrowed
    // to Failed, and the only columns it added (Enrichment (Onboarding) · Step Timing ·
    // Total Time) now live on that sheet for EVERY verdict, not just Failed. Filter
    // `EnrichmentStage2 = Failed` there. `enrFailedRows` is still computed — it drives the
    // Summary counts, the dashboard tile and the run-log warning about not-live failures.

    // REMOVED — "Product Ingestion Issues". It listed merchants whose ProductIngestion
    // step failed, which the "Onboarding Steps" sheet now reproduces exactly (filter
    // Step Name = Product Ingestion · Step Status = Failed) while also carrying the
    // elapsed time, Start/End and the tab header block that sheet never had. The
    // client-blocked subset keeps its own sheet below — that one is a named ops bucket,
    // not a re-cut of the step table.
    const statusByAd = new Map(inScope.map(r => [cellVal(r, adIdKey), cellVal(r, statusKey)]));

    // Client Blocked (Re-OAuth) — merchants whose ProductIngestion failed on a credential
    // error only the merchant can fix by re-authorizing (re-OAuth) their store (e.g.
    // "WooCommerce credentials not found"). NOT actionable on our side, so these are
    // excluded from the Missing/Failed enrichment problem set and listed here for the
    // client-side re-OAuth follow-up.
    const cbAoa: (string | number)[][] = [["adID", "Status", "Product Index", "Blocker (client re-OAuth required)", ...ONB_HEADERS]];
    // clientBlockedReason() = the WooCommerce credential subset ("" for everyone else).
    for (const r of pi) {
      const why = clientBlockedReason(r);
      if (!why) continue;
      cbAoa.push([r.adID, statusByAd.get(r.adID) || "", r.statusLabel, why, ...onbCells(r)]);
    }
    const wsCb = XLSX.utils.aoa_to_sheet(withPlatformCol(cbAoa));
    wsCb["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 16 }, { wch: 26 }, { wch: 100 }, ...ONB_WIDTHS];
    addAutoFilter(wsCb);
    stageSheet(wb, wsCb, "Client Blocked (Re-OAuth)");


    // ── Error Catalog — every UNIQUE error, and who has to deal with it ────────
    // The triage list. One row per NORMALISED error signature (see errorSignature: hosts,
    // cf-rays, adIDs, offsets and array indices are blanked, HTTP status codes are kept), so
    // the same failure across 40 merchants is ONE row carrying 40 in its count.
    //
    // Ordered REVIEW first, then by blast radius. REVIEW means no rule matches the wording,
    // so nobody has decided whose problem it is — that is the actionable top of this sheet,
    // and the merchants stay on every work sheet until somebody decides.
    //
    // Scans EVERY failed step, not just ingestion, so an index-capacity or enrichment error
    // is catalogued beside a storefront one.
    const ecAoa: (string | number)[][] = [[
      "Verdict", "Blocker Kind", "Cause", "Merchants", "Occurrences", "Excluded From Sheets?",
      "What To Do", "Steps Affected", "Error (normalised signature)", "Error (verbatim sample)",
      "Sample adIDs",
    ]];
    // catalogErrors() (product-index.ts) groups failures by normalised signature and classifies
    // each (REVIEW → JSON → Merchant → Ours); already sorted REVIEW first.
    const catalog = catalogErrors(pi);
    for (const e of catalog) {
      ecAoa.push([
        e.cls.verdict === "REVIEW" ? "REVIEW — unclassified" : e.cls.verdict,
        e.cls.kind || "(none)",
        e.cls.label,
        e.merchants,
        e.occurrences,
        e.cls.excludes
          ? (e.cls.determined ? "Yes — merchant-side" : "Yes — merchant-side (CAUSE UNDETERMINED)")
          : "No — still on every work sheet",
        e.cls.action,
        e.steps.join(" · "),
        e.signature,
        e.sample,
        e.adIDs.join(" · "),
      ]);
    }
    const wsEc = XLSX.utils.aoa_to_sheet(ecAoa);
    wsEc["!cols"] = [{ wch: 22 }, { wch: 18 }, { wch: 46 }, { wch: 11 }, { wch: 12 }, { wch: 34 },
                     { wch: 70 }, { wch: 40 }, { wch: 90 }, { wch: 90 }, { wch: 60 }];
    addAutoFilter(wsEc);
    XLSX.utils.book_append_sheet(wb, wsEc, "Error Catalog");
    errorCatalogStats = {
      total: catalog.length,
      review: catalog.filter(e => e.cls.verdict === "REVIEW").length,
      merchant: catalog.filter(e => e.cls.verdict === "Merchant").length,
      ours: catalog.filter(e => e.cls.verdict === "Ours").length,
      reviewTop: catalog.filter(e => e.cls.verdict === "REVIEW")
        .slice(0, 8).map(e => `${e.merchants}× ${e.signature.slice(0, 110)}`),
    };


    // ── JSON - Review — parse/deserialize failures, deliberately UNATTRIBUTED ──
    // One row per merchant x occurrence (not grouped: the JSON Path and byte offset differ
    // per merchant, and each is its own thing to look at). Scans BOTH surfaces the portal
    // shows them on: the per-step error map on the Onboarding Summary, and the Onboarding
    // Status Detail rollup.
    //
    // These merchants are NOT excluded from any work sheet. The same trace is produced by
    // two opposite causes — the store served something other than JSON, or our model is
    // wrong for a valid payload — and the text does not say which, so nobody is billed for
    // it until a human decides. `Field` collapses the array indices so the property being
    // read ("image.src") is filterable across merchants; that is the column that says
    // whether this is one bug of ours or many merchants with bad data.
    const jrRows = jsonReviewRows(pi);
    const jrAoa: (string | number)[][] = [[
      "adID", "Field (model property)", "JSON Path", "Step", "Found On", "Position",
      "Error (verbatim)",
    ]];
    for (const j of jrRows) {
      jrAoa.push([j.adID, j.field, j.path, j.step, j.source, j.detail, j.error]);
    }
    const wsJr = XLSX.utils.aoa_to_sheet(withPlatformCol(jrAoa));
    wsJr["!cols"] = [{ wch: 42 }, { wch: 14 }, { wch: 24 }, { wch: 26 }, { wch: 26 },
                     { wch: 34 }, { wch: 46 }, { wch: 110 }];
    addAutoFilter(wsJr);
    XLSX.utils.book_append_sheet(wb, wsJr, "JSON - Review");
    jsonReviewStats = {
      rows: jrRows.length,
      merchants: new Set(jrRows.map(j => j.adID)).size,
      byField: [...jrRows.reduce((m, j) => m.set(j.field, (m.get(j.field) ?? 0) + 1), new Map<string, number>())]
        .sort((a, b) => b[1] - a[1]),
    };

    // NOTE: the "NO EXISTING COUNT MOVES … NOT carved out of scope" paragraph below predates
    // 2026-08-31 / 2026-09-21 — merchant-side blocked merchants ARE now out of scope on every work
    // sheet (§2, `mbByAd` above). The sheet itself is still the complete merchant-side list.
    // ── Merchant-Side Ingestion — the WooCommerce blockers we cannot fix ───────
    // Every merchant whose PRODUCT/COLLECTION ingestion failed for a reason that lives on
    // the merchant's own storefront: hosting account suspended, Cloudflare/WAF blocking our
    // egress, the WC REST route missing, a non-JSON page where the API should be. None of
    // these is an engineering fix here — they need the merchant to act — so this is the
    // list to work the merchant side from.
    //
    // ⚠ NO EXISTING COUNT MOVES. Unlike Client Blocked (Re-OAuth), this population is NOT
    // carved out of scope: it stays in the enrichment problem set, State Readiness, the
    // step sheets and every denominator exactly as before. This sheet is a VIEW, added so
    // the merchant-side work is findable; deciding to exclude it from the actionable set
    // is a separate call, and making it silently here would move numbers nobody asked to
    // move. The credential (re-OAuth) rows deliberately appear on BOTH sheets and say so
    // in `Also on Client Blocked?`, so this sheet is the complete merchant-side list.
    //
    // SCOPE (2026-09-16, per ops): the sheet covers EVERY state, not just the main scope.
    // A suspended host / WAF / dead REST route / gone store is the merchant's to fix in any
    // state, and a carve-out was never a statement that their storefront is fine — it is a
    // statement about OUR worklist. Out-of-scope rows are MCP-only, come from the opt-in
    // probe (`piOutOfScope`), are NAMED as out of scope on their own row, and are counted
    // separately in the Summary. They still move no count: nothing else reads them.
    // `piOutOfScope === null` means the probe did not run — UNKNOWN, said in words on the
    // sheet, never rendered as "no out-of-scope merchant has a blocker".
    // `statusByAd` only knows the in-scope rows, so an out-of-scope merchant would land here
    // with a BLANK Status and an "Unknown band" — the two things this sheet must never print
    // when the extract plainly says otherwise. Fall back to the full extract, in-scope first.
    const stateAnyScope = new Map<string, string>();
    for (const raw of result.allRows) {
      const a = cellVal(raw, adIdKey);
      if (a && !stateAnyScope.has(a)) stateAnyScope.set(a, cellVal(raw, statusKey));
    }
    const msi = merchantSideIngestionSheet({
      pi, piOutOfScope, hasExpKey: !!result.expKey,
      stateOf: a => statusByAd.get(a) || stateAnyScope.get(a) || "",
    });
    stageSheet(wb, msi.ws, "Merchant-Side Ingestion");

    // ── Store Unavailable (Confirmed) — the hand-off list ─────────────────────
    //
    // "so i can find them lists and manually move to Store Unavailable" (2026-09-24, ops).
    // One row per merchant whose blocker CLAIMED the shop was down and whose storefront was
    // then browser-probed. Written even when empty, and its header states which of three
    // things an empty sheet means — not probed (UNKNOWN) · probed, nobody suspect · probed,
    // nobody actually down.
    //
    // The ACCESSIBLE rows are the point as much as the INACCESSIBLE ones: they are the
    // merchants you would have moved on the portal's wording and must NOT. REVIEW is its
    // own bucket and is never rounded into either (§7).
    const suHead = ["adID", "Platform", "State", "Band", "Move?", "Browser Verdict",
                    "Why the storefront was suspected", "Browser Reason", "Evidence",
                    "What the page showed", "Page Title", "Final URL", "HTTP", "Probed At",
                    "Screenshot", "Blocker (verbatim)"];
    const suRows: { sort: string; cells: (string | number)[] }[] = [];
    let suDown = 0, suUp = 0, suReview = 0;
    // Only merchants whose blocker CLAIMS the shop is gone (storefrontSuspectKind) are listed (§7d).
    if (storefrontProbes) {
      for (const r of pi) {
        const kind = storefrontProbeKind(r);
        if (!kind) continue;
        const p = storefrontProbes.get(r.adID);
        const state = statusByAd.get(r.adID) || stateAnyScope.get(r.adID) || "";
        const band  = statePriority(state);
        const mb    = merchantIngestBlocker(r);
        // A suspect with NO probe result is UNKNOWN — it is listed saying so, never
        // dropped and never counted as up or down.
        const verdict = p?.verdict ?? "NOT PROBED";
        if (p?.verdict === "INACCESSIBLE") suDown++;
        else if (p?.verdict === "ACCESSIBLE") suUp++;
        else if (p?.verdict === "REVIEW") suReview++;
        const move =
          verdict === "INACCESSIBLE" ? "YES — move to Store Unavailable"
          : verdict === "ACCESSIBLE" ? "NO — the shop is UP; do not move"
          : verdict === "REVIEW"     ? "CONFIRM BY HAND — the browser could not decide"
          : "UNKNOWN — this merchant was not probed";
        suRows.push({
          // Down first (the actual worklist), then review, then up, then unprobed.
          sort: `${verdict === "INACCESSIBLE" ? 0 : verdict === "REVIEW" ? 1 : verdict === "ACCESSIBLE" ? 2 : 3}|${r.adID}`,
          cells: [
            r.adID, platformOf(r.adID), state || "unknown — no Status in the extract",
            band.pri === null ? "Unknown band" : `P${band.pri}`,
            move, verdict, kind,
            p?.reason ?? "", p?.evidence ?? "", p?.observed ?? "",
            p?.pageTitle ?? "", p?.finalUrl ?? "", p?.httpStatus ?? "",
            p?.probedAt ?? "", p?.screenshot ?? "",
            // Already bounded where it entered the PiRow; writeXlsx() clips as the backstop.
            mb?.reason ?? (kind.startsWith("webhook:") ? `Webhook check: ${r.webhookDetail ?? ""}` : ""),
          ],
        });
      }
    }
    suRows.sort((a, b) => a.sort.localeCompare(b.sort));
    const suNote = !storefrontProbes
      ? "NOT PROBED — the storefront probe is opt-in and did not run on this pull. "
        + "An empty sheet here is UNKNOWN, NOT a finding that every storefront is fine. "
        + "Re-run the index with 'Probe storefronts' ticked."
      : suRows.length === 0
        ? "Probed: no merchant carried a storefront-existence blocker (suspended host · Shopify 402 Unavailable Shop · DNS · TLS · store gone · maintenance · refused — on ingestion OR the webhook check), so there was nothing to confirm."
        : `Probed ${suRows.length} suspect merchant(s) — ${suDown} confirmed DOWN · ${suUp} actually UP (do NOT move) · ${suReview} need a human.`;
    // The three meanings of an empty list (not probed · nobody suspect · nobody down) must
    // survive the merge. The full sentence goes on this Kind's line in the WHERE TO LOOK guide;
    // the "Move?" header keeps a SHORT tag (it was a 200-char paragraph as a column header).
    suHead[4] = `Move? — ${!storefrontProbes ? "NOT PROBED (UNKNOWN)" : suRows.length === 0 ? "probed, nobody suspect" : `probed ${suRows.length}`}`;
    noteKind(wb, "Store Unavailable (Confirmed)", suNote);
    const wsSu = XLSX.utils.aoa_to_sheet([suHead, ...suRows.map(r => r.cells)]);
    wsSu["!cols"] = [{ wch: 42 }, { wch: 20 }, { wch: 18 }, { wch: 8 }, { wch: 40 }, { wch: 16 },
                     { wch: 20 }, { wch: 60 }, { wch: 60 }, { wch: 60 }, { wch: 36 }, { wch: 44 },
                     { wch: 8 }, { wch: 22 }, { wch: 40 }, { wch: 80 }];
    stageSheet(wb, wsSu, "Store Unavailable (Confirmed)");
    merchantIngestStats = msi.stats;

    // REMOVED 2026-08-24 — "Not Live (Enr Skipped)". Reproducible on EnrichmentStage2
    // Issues by filtering `Blocker Source = Expected (not live)`, and the skip reason is
    // spelled out in the Enrichment Blocker cell there. The notLive stat, its KPI tile, its
    // Summary row and its log line followed on 2026-10-07 (ops: no longer needed). The
    // enrichment-before-Live RULE is untouched — "Expected (not live)" still marks a
    // by-design Missing, and the Discussion's not_live skips stay on
    // "Enrichment Skipped (Discussion)".

    // REMOVED 2026-08-24 — "BA Upgrade Ready". Its population is the "Shipped - Why Not BA"
    // sheet filtered to `Verdict = NO BLOCKER FOUND`, and its only unique columns (Last
    // Test At · Session) moved there. `baReady` is still computed — it feeds the KPI tile,
    // the Summary and the baTestFailed count.

    // ── Test Failed ────────────────────────────────────────────────────────────
    // EVERY merchant whose last Discussion test FAILED, in ANY state — Shipped,
    // Flighting, Bug Fixing, Merchant Testing, and Blocked on Merchant. This is the
    // reconciliation list against the portal's Test Failed count, so it is NOT gated on
    // readiness: "All Readiness Green" is a COLUMN, not a filter, and the old curated
    // retest list is one AutoFilter away (All Readiness Green = Yes + Testable = Yes).
    //
    //   State                — the merchant's lifecycle state (Shipped / Bug Fixing / …).
    //   Scope                — In scope, or "Out of scope (Blocked on Merchant)". Those
    //                          merchants are excluded from every OTHER count in this
    //                          workbook; they are queried only to appear here.
    //   Blocker Note         — why this merchant is not green, most-blocking first. A
    //                          WooCommerce credentials failure is called out explicitly:
    //                          only the merchant can fix it (re-OAuth), so it is never a
    //                          retest candidate no matter what the other columns say.
    //   All Readiness Green  — Product Index pass · no failed/missing steps ·
    //                          Enrichment Completed · BrandVoice + ClientConfig enabled.
    //   Testable             — the "on the retest list?" filter: Yes · No — onboarding
    //                          enrichment not Completed. ⚠ "No — JS disabled" can no longer
    //                          appear: those merchants are OFF this sheet (2026-09-22) —
    //                          the harness cannot run there, so the portal's "fail" is a
    //                          test that never happened. Counted in the Summary, and every
    //                          one of them is still on "Readiness".
    //
    // Enrichment is cross-checked on BOTH surfaces: "EnrichmentStage2 (Readiness)" is the
    // gating Readiness-tab value; "Enrichment (Onboarding)" is the onboarding tab's own
    // `enrichmentCompletion` step, and "Enrichment Source Agreement" states whether they
    // agree. "Enrichment Total Time (secs)" is the SUM of every enrichment step's portal
    // "Time Elapsed (secs)" (numeric, so it sorts/filters); "Enrichment Step Timing" is
    // the per-step breakdown, because a total alone hides which part was slow or broke.
    // "N/A" = the payload reports no duration, NOT 0s. "Enrichment vs Test" orders the
    // last test against enrichment (a test that ran BEFORE enrichment finished is a stale
    // failure); blank when either timestamp is unknown.
    const gtHeader = ["adID", "Platform", "State", "Scope", "Variation", "Blocker Note", "All Readiness Green", "Green (errors ignored when Fully Onboarded)", "Onboarding Status (portal)", "Onboarding Status Details (portal)", "Onboarding Errors Ignored", "Product Index", "Onboarding Steps", ...ONB_HEADERS_FULL, "EnrichmentStage2 (Readiness)", "Enrichment (Onboarding)", "Enrichment Step At (Onboarding)", "Enrichment Total Time (secs)", "Enrichment Step Timing", "Enrichment Source Agreement", "BrandVoice", "ClientConfig", "Test Result", "Last Test At", "Failing Since (streak)", "Changed After Last Test?", "Enrichment vs Test", "Duration", "Session", "Testable", "Not Testable Reason", "Test Timeline"];
    // adID (lower-cased) → hub-ledger entries, for Changed After Last Test? (read once per export).
    const tfLedgerByAd = new Map<string, LedgerEntry[]>();
    for (const e of loadLedger()) { const k = e.adID?.toLowerCase(); if (k) (tfLedgerByAd.get(k) ?? tfLedgerByAd.set(k, []).get(k)!).push(e); }
    /** One Test Failed row; `blockedScope` = the legacy Blocked-on-Merchant population (always empty now). */
    const gtRow = (row: RawRow, blockedScope: boolean): (string | number)[] => {
      const adID = cellVal(row, adIdKey);
      const pr   = tfPiByAd.get(adID);
      const ntWhy = jsDisabledReason(pr, row);
      const nt   = !!ntWhy;
      const enrV = enrichmentVerdictFor(pr, e2Key ? cellVal(row, e2Key) : "");
      const dis  = enrichmentAgreement(pr, enrV);
      // NOTE: with no IsBrandVoiceEnabled / IsClientConfigEnabled column this prints "Enabled".
      const bv   = bvKey && isEmpty(cellVal(row, bvKey)) ? "Missing" : "Enabled";
      const cc   = ccKey && isEmpty(cellVal(row, ccKey)) ? "Missing" : "Enabled";
      const stale = staleOnboardingErrors(pr);
      return [
        adID,
        platformOf(adID),
        cellVal(row, statusKey),
        blockedScope ? "Out of scope (Blocked on Merchant)" : "In scope",
        tfVariationLabel(adID, blockedScope),
        testFailedBlockerNote(pr, enrV, bv, cc),
        // computeGreenReady only ever scans in-scope rows, so a Blocked-on-Merchant row
        // was never evaluated — say so rather than reporting a "No" we did not compute.
        blockedScope ? "n/a (out of scope)" : greenAdIds.has(adID) ? "Yes" : "No",
        // The same question with the portal's Fully-Onboarded verdict believed. It differs
        // from the strict column ONLY for merchants carrying stale onboarding errors.
        blockedScope ? "n/a (out of scope)" : greenRelaxedAdIds.has(adID) ? "Yes" : "No",
        onboardingRollupLabel(pr),
        pr?.onboardingStatusDetail ?? "",
        // What was ignored, spelled out — never a silent suppression.
        stale.length ? `${stale.length} stale onboarding error(s) ignored: ${stale.join(" · ")}` : "",
        pr?.statusLabel ?? "",
        stepHealth(pr),
        // Same Onboarding-tab block as every other sheet, plus the full tab dump — this
        // is the sheet you work a merchant from, so it carries the whole tab inline.
        ...onbCellsFull(pr),
        enrV,
        onboardingEnrichmentStatus(pr),
        enrichmentAtFor(pr, "onboarding"),
        enrichmentDurationSec(pr) ?? "N/A",   // numeric when known → sortable/filterable
        enrichmentTimingLabel(pr),
        dis || "agree",
        bv,
        cc,
        "Fail",
        pr?.testFinishedAt ?? "",
        // P1: how long it has been failing (2026-12-18). Not on the row ⇒ say WHY it is UNKNOWN, never blame the Discussion
        // when it was read: index rows kept from a run before 2026-12-18 never computed it.
        pr?.testStreak ? testStreakLabel(pr.testStreak, Date.now())
          : !pr?.discussionRead ? "UNKNOWN — Discussion not read"
          : "UNKNOWN — not worked out by this index run (an older run, or only the status-change line records the fail) — re-run the index",
        // P1 evidence (2026-12-19): did a fix land after the failing test? YES ⇒ re-run the test; No ⇒ investigate.
        !pr ? "UNKNOWN — not indexed" : changedAfterTestLabel(pr.testFinishedAt ?? "", newestFix(tfLedgerByAd.get(adID.toLowerCase()) ?? [], pr.manualTriggers), pr.discussionRead === true),
        enrichmentVsTest(pr),
        pr?.testDurationSec != null ? `${pr.testDurationSec}s` : "",
        pr?.testSession ?? "",
        nt ? "No — JS disabled" : dis ? "No — onboarding enrichment not Completed" : "Yes",
        ntWhy,
        formatTimeline(pr?.testTimeline),
      ];
    };
    // Row order = work order: the clean retest list first (green + testable), then the
    // rest of the green rows (carved out by JS-disabled / enrichment disagreement), then
    // every other failure, then the out-of-scope Blocked-on-Merchant ones last.
    const tfRows: (string | number)[][] = [];
    const retestSet   = new Set(greenTestFailed.map(r => cellVal(r, adIdKey)));
    const carvedSet   = new Set([...enrMismatchRows, ...notTestableRows].map(r => cellVal(r, adIdKey)));
    const rank = (adID: string): number => retestSet.has(adID) ? 0 : carvedSet.has(adID) ? 1 : 2;
    // Variation is carried alongside each row so the two per-variation sheets are cut from
    // exactly the rows the combined sheet shows — they can never drift apart.
    const tfTagged: { row: (string | number)[]; variation: 1 | 2 }[] = [];
    // In-scope failures (merchant-side + JS-disabled already removed), work order by rank().
    for (const r of [...testFailedInScope].sort((a, b) => rank(cellVal(a, adIdKey)) - rank(cellVal(b, adIdKey)))) {
      tfTagged.push({ row: gtRow(r, false), variation: tfVariation(cellVal(r, adIdKey), false) });
    }
    for (const r of testFailedBlocked) tfTagged.push({ row: gtRow(r, true), variation: 2 });
    tfRows.push(...tfTagged.map(t => t.row));

    const tfWidths = [
      { wch: 42 }, { wch: 12 }, { wch: 18 }, { wch: 32 }, { wch: 46 }, { wch: 60 }, { wch: 20 },
      { wch: 34 }, { wch: 34 }, { wch: 60 }, { wch: 70 }, { wch: 16 }, { wch: 20 },
      ...ONB_WIDTHS_FULL,
      { wch: 26 }, { wch: 22 }, { wch: 26 }, { wch: 26 }, { wch: 64 }, { wch: 52 }, { wch: 12 }, { wch: 12 },
      { wch: 12 }, { wch: 22 }, { wch: 46 }, { wch: 10 }, { wch: 36 }, { wch: 40 }, { wch: 44 }, { wch: 80 },
    ];
    const wsGt = XLSX.utils.aoa_to_sheet([gtHeader, ...tfRows]);
    // Spread the shared widths rather than restating them — the block has changed size
    // twice, and a hand-kept copy silently misaligns every column after it.
    wsGt["!cols"] = tfWidths;
    addAutoFilter(wsGt);
    XLSX.utils.book_append_sheet(wb, wsGt, "Test Failed");

    // ── Test Failed - JS Disabled (2026-10-07, ops) ─────────────────────────────
    // The failures cut from "Test Failed" because the store has JavaScript OFF: the test
    // never ran and nothing on our side fixes it — the merchant is asked to enable JS
    // (Email Tools → Script Email). Until now they were only findable by filtering one
    // column of the whole-fleet State Readiness sheet, so a 130-row Test Failed sheet read
    // as "every failure is testable" with 64 of them nowhere in sight. Placed right after
    // "Test Failed" so the two are read together; same rows the Summary subtracts.
    // Written even when empty — "nobody is JS-disabled" must be visibly asserted.
    {
      // Source of the JS-disabled verdict, read off jsDisabledReason()'s wording.
      const jsSrc = (why: string): string =>
        /^Portal/.test(why) ? (/timeline:/.test(why) ? "Both — portal flag + failure timeline" : "Portal IsJSEnabled = false")
                            : "Failure timeline";
      const stOrder = (st: string) => { const i = ["Shipped", "Flighting", "Merchant Testing", "Processing"].indexOf(st); return i < 0 ? 99 : i; };
      const jsRows = testFailedJsDisabled.map(row => {
        const adID = cellVal(row, adIdKey);
        const pr   = tfPiByAd.get(adID);
        const why  = jsDisabledReason(pr, row);
        return [adID, platformOf(adID), cellVal(row, statusKey), result.expKey ? cellVal(row, result.expKey) : "",
                // The portal flag alone has no more words than its Source — say so once, not twice.
                jsSrc(why), why === jsSrc(why) ? "(the portal flag is the whole reason — no timeline evidence)" : why,
                pr?.testFinishedAt ?? "", formatTimeline(pr?.testTimeline)];
      }).sort((a, b) => stOrder(String(a[2])) - stOrder(String(b[2])) || String(a[0]).localeCompare(String(b[0])));
      const wsJs = XLSX.utils.aoa_to_sheet([
        ["adID", "Platform", "State", "Experience", "JS Disabled — Source", "Why (verbatim)", "Last Test At", "Test Timeline"],
        ...jsRows,
      ]);
      wsJs["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 18 }, { wch: 10 }, { wch: 34 }, { wch: 60 }, { wch: 22 }, { wch: 80 }];
      addAutoFilter(wsJs);
      stageSheet(wb, wsJs, "Test Failed - JS Disabled");

      // ── JS Unknown (G5, 2026-12-07, readiness review §4.5) ─────────────────────────
      // The portal's IsJSEnabled is blank / "Unknown" — not false, not true (§0: UNKNOWN is
      // never a verdict). The flag, the latest Product Ingestion error, its owner and what
      // to do used to sit on three sheets. One row each here, in-scope merchants. A
      // merchant-side blocked one is COUNTED in the header, not listed: its adID belongs on
      // Merchant-Side Ingestion, which already carries its move. Written even when empty.
      // First ingestion-error row per merchant, in the order ingestionErrorRows() returns them.
      const ingByAd = new Map<string, IngestionErrorRow>();
      for (const e of ingestionErrorRows(pi ?? [])) if (!ingByAd.has(e.adID)) ingByAd.set(e.adID, e);
      // portalJsFlag() "" = blank / "Unknown" / unreadable — exactly the population this sheet is for.
      const unknownJs = inScope.filter(row => portalJsFlag(row) === "");
      const juBlockedRows = unknownJs.filter(row => mbAd(cellVal(row, adIdKey)));
      const juBlocked = juBlockedRows.length;
      // Blocked reasons, COUNTED by label (2026-12-11, ops: "see if there is any blocked reason") — the
      // adIDs stay on Merchant-Side Ingestion only (§2: a blocked adID is on exactly two sheets).
      const juBlockedBy = new Map<string, number>();
      for (const row of juBlockedRows) {
        const pr = tfPiByAd.get(cellVal(row, adIdKey));
        // Client-blocked WooCommerce (re-OAuth) often has no ingest label — say so, never "not read".
        const l = merchantIngestLabel(pr) || (clientBlockedReason(pr) ? "WooCommerce credentials — re-OAuth (client blocked)" : "")
          || merchantBlockedReason(pr) || "merchant-side (label not read)";
        juBlockedBy.set(l, (juBlockedBy.get(l) ?? 0) + 1);
      }
      // Product Ingestion's own row in the step table: status verbatim; absent from a READ table = MISSING.
      const piStep = (pr: PiRow | undefined): string => {
        if (!pr?.allSteps) return "UNKNOWN — step table not read";
        const st = pr.allSteps.find(x => /^product\s*ingestion$/i.test(x.stepName.replace(/\(.*\)/, "").trim()));
        return st ? (st.status || "(no status)") : "MISSING — no Product Ingestion row";
      };
      // Webhooks (Shopify only): registered · missing (+ topics) · unknown (+ the check's answer) · skipped.
      const whCell = (pr: PiRow | undefined): string =>
        !pr ? "UNKNOWN — not indexed"
        : pr.webhookSkipped ? "NOT CHECKED (UNKNOWN) — webhook check skipped"
        : pr.webhookVerdict === "registered" ? "Registered"
        : pr.webhookVerdict === "na" ? "n/a — not Shopify"
        : pr.webhookVerdict === "missing" ? `NOT REGISTERED — ${pr.webhookDetail || "topics missing"}`
        : `UNKNOWN — ${pr.webhookDetail || "no webhook result"}`;
      const juProbes = jsuProbesFor === result ? jsuProbes : null;
      const juRows = unknownJs.filter(notMb).map(row => {
        const adID = cellVal(row, adIdKey);
        const probe = juProbes?.get(adID);
        const pr   = tfPiByAd.get(adID);
        const ing  = ingByAd.get(adID);
        const raw  = Object.entries(row).find(([h]) => h.replace(/[\s_]/g, "").toLowerCase() === "isjsenabled")?.[1];
        const tl   = jsDisabledReason(pr, row);
        // Recommended move, first match: not indexed → timeline says disabled → no ingestion error →
        // OURS → merchant wording (undetermined) → unclassified.
        // The browser outranks every text rule (§7d / §7B): a site that does not open is the finding.
        const move = probe?.verdict === "INACCESSIBLE"
            ? `MOVE to Store Unavailable — browser CONFIRMED down ${(probe.probedAt || "").slice(0, 10)}`.trim()
          : probe?.verdict === "REVIEW" ? `Confirm by hand — the browser could not decide (${probe.reason})`
          : !pr ? "UNKNOWN — not indexed; run the index before deciding"
          : tl ? "Treat as JS DISABLED — the failure timeline says so; Script Email (Email Tools), then re-test"
          : !ing ? "Check JS by hand (🔦 Status & JS) — no ingestion error; the portal flag alone is UNKNOWN"
          : ing.cls.verdict === "Ours" ? "Keep — the ingestion error is OURS: fix it, then re-check JS"
          : ing.cls.verdict === "Merchant" ? "Confirm first — a merchant-side wording, but not a determined blocker"
          : "Confirm first — the ingestion error is unclassified (REVIEW / JSON)";
        return [adID, platformOf(adID), cellVal(row, statusKey), priorityTag(cellVal(row, statusKey)),
          `${String(raw ?? "").trim() || "(blank)"} — UNKNOWN`, tl || "none in the failure timeline",
          ing ? ing.step : pr ? "none — no ingestion error" : "UNKNOWN — not indexed",
          ing ? ing.error : "", ing ? `${ing.cls.verdict} — ${ing.cls.label}` : "",
          piStep(pr), whCell(pr), pr?.webhookStoreSignal || "",
          probe?.verdict === "ACCESSIBLE" ? `Site UP — ${move}` : move,
          probe?.verdict ?? (juProbes ? "NOT PROBED (UNKNOWN)" : "NOT PROBED (UNKNOWN) — probe not run"),
          probe?.reason ?? "", probe?.finalUrl ?? "", probe?.screenshot ?? ""];
      }).sort((a, b) => {
        // Confirmed down first (the move list), then review, then by band.
        const r = (v: unknown) => v === "INACCESSIBLE" ? 0 : v === "REVIEW" ? 1 : 2;
        return r(a[13]) - r(b[13]) || String(a[3]).localeCompare(String(b[3])) || String(a[0]).localeCompare(String(b[0]));
      });
      const wsJu = XLSX.utils.aoa_to_sheet([
        ["adID", "Platform", "State", "Pri", "IsJSEnabled (portal)", "JS Signal (timeline)",
         "Latest Ingestion Step", "Ingestion Error (verbatim)", "Owner (confirm before escalating)",
         "Product Ingestion (step status)", "Webhooks", "Webhook Store Signal", "Recommended Move",
         "Browser Verdict", "Browser Reason", "Final URL", "Screenshot"],
        ...juRows,
        ...(juBlocked ? [[`(+${juBlocked} merchant-side blocked — listed on 'Merchant-Side Ingestion' with their move, not here)`],
                         ...[...juBlockedBy].sort((a, b) => b[1] - a[1]).map(([l, n]) => [`   ↳ ${n} × ${l}`])] : []),
      ]);
      wsJu["!cols"] = [{ wch: 42 }, { wch: 12 }, { wch: 18 }, { wch: 6 }, { wch: 22 }, { wch: 40 }, { wch: 28 }, { wch: 80 }, { wch: 40 },
                       { wch: 24 }, { wch: 40 }, { wch: 40 }, { wch: 70 },
                       { wch: 22 }, { wch: 50 }, { wch: 40 }, { wch: 40 }];
      addAutoFilter(wsJu);
      stageSheet(wb, wsJu, "JS Unknown");
    }

    // ── Green - Test Not Run — the test queue (greenTestNotRun) ──────────────────
    // Written even when empty: "nobody green is untested" must be visibly asserted.
    {
      const wsGnr = XLSX.utils.aoa_to_sheet([
        ["Queue #", "adID", "Platform", "Pri", "State", "Experience", "Queue", "Why", "Green Basis", "Test Status",
         "IsJSEnabled (portal)", "EnrichmentStage2 (Readiness)", "Enrichment (Onboarding)", "Enrichment Source Agreement",
         "Enrichment Completed At", "Onboarding Status (portal)"],
        ...greenNotRun.map((r, i) => [i + 1, r.adID, r.platform, r.pri, r.state, r.experience, r.queue, r.why, r.greenBasis,
          r.testStatus, r.jsEnabled, r.enrichmentReadiness, r.enrichmentOnboarding, r.agreement, r.enrichmentAt, r.onboarding]),
      ]);
      wsGnr["!cols"] = [{ wch: 8 }, { wch: 42 }, { wch: 12 }, { wch: 6 }, { wch: 18 }, { wch: 10 }, { wch: 18 }, { wch: 70 },
                        { wch: 40 }, { wch: 40 }, { wch: 18 }, { wch: 22 }, { wch: 22 }, { wch: 40 }, { wch: 24 }, { wch: 30 }];
      addAutoFilter(wsGnr);
      XLSX.utils.book_append_sheet(wb, wsGnr, "Green - Test Not Run");
    }

    // ── The same failures, split into the two variations ───────────────────────
    // The combined sheet above answers "how many failed"; these answer "which ones are
    // worth retesting right now". V1 is the actionable list — finished everywhere except
    // the test. V2 is everything still mid-flight, where a retest just re-fails.
    const tfV1 = tfTagged.filter(t => t.variation === 1).map(t => t.row);
    const tfV2 = tfTagged.filter(t => t.variation === 2).map(t => t.row);
    // REMOVED 2026-08-24 — "Test Failed V1 Green+Onbrd" / "Test Failed V2 Incomplete".
    // The two sheets PARTITION the "Test Failed" sheet exactly (locked by a test), and that
    // sheet already carries a `Variation` column — so they were the same ~30-column rows
    // written three times. Filter `Variation` there. tfV1/tfV2 still drive the Summary, the
    // run log and the dashboard tiles, which are computed from computeTestFailedVariations
    // and never read these sheets.
    void tfV1; void tfV2;

    // (Stale pointer: there is no "Steps (Failed-Skipped)" sheet any more — failed steps are on
    // "Onboarding Failures", the per-step grid is "Step Matrix".)
    // (The cross-merchant step table lives on the "Steps (Failed-Skipped)" sheet below.)

    // REMOVED 2026-12-02 — "State Readiness". Same merchants as "Readiness"; its test
    // columns (Test Result · Bucket · JS Disabled · Last Test At · Duration · Session · Test
    // Status Note · Test Timeline) are on "Readiness" now. stateRows still drives the Summary.
  }

  // ════════════════════════════════════════════════════════════════════════════════════
  // ── Summary sheet: every count that moved, reconciled (§8 "portal ≈ sheet + excluded") ──
  // Sections in order: population → input/out-of-scope → UI mismatch → enrichment blocks →
  // Resolved Since Last Run → eligibility/safety/Real Unsafe/Block Reverted → Analytics →
  // workable subtraction → issues → JSON/Error Catalog/Merchant-side → enrichment by state →
  // (index run only) Product Index, Webhooks, Double Verification, onboarding by state, …
  // ════════════════════════════════════════════════════════════════════════════════════
  // Summary
  const piStats = pi ? summarize(pi) : null;
  // Same for eligibility: every not-"Eligible" main-scope row counted by its bucket.
  const neByBucket = (["Not Eligible", "In Progress", "Unknown", "Other"] as EligibilityBucket[])
    .map(b => [b, notEligible.filter(r => eligibilityBucket(cosmosKey ? extractCosmosEligibility(cellVal(r, cosmosKey)) : "") === b).length] as [string, number])
    .filter(([, n]) => n > 0);
  // Removed, never dropped: every out-of-scope row is counted by its state, worst-first by size.
  const oosByState = [...outOfScope.reduce(
    (m, r) => m.set(cellVal(r, statusKey) || "(blank state)", (m.get(cellVal(r, statusKey) || "(blank state)") ?? 0) + 1),
    new Map<string, number>(),
  )].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  // BA Upgrade Ready brands whose last test FAILED (upgrade-ready yet still red).
  const baTestFailed = baReady.filter(row => piByAd.get(cellVal(row, adIdKey))?.testStatus === "fail").length;
  // WHAT THIS WORKBOOK LOOKED AT — before any count. Domain Rule 2d: an empty sheet is a
  // claim about the population as much as about the classifier, so the population is
  // stated where the counts are read, not only in the filename.
  const popRows: (string | number)[][] = [
    ["POPULATION — what was pulled", result.datasetLabel || "unstated (uploaded workbook)"],
    ["  ↳ exactly", result.population
      || "UNKNOWN — this workbook was built from an uploaded file, so what it covers is whatever was exported. "
       + "Do not read a count of 0 on any sheet as \"nobody matched\"."],
    [],
  ];

  const summaryRows: (string | number)[][] = [
    ["MCP Validation Report"],
    ["Generated", date],
    [],
    ...popRows,
    ["Category",                                         "Count"],
    ["Total rows (input)",                               result.allRows.length],
    ["WordPress / Wix EXCLUDED — not read, on no sheet (not in the total above)", (result.platformExcluded?.length ?? 0)],
    ["Other states — left to their own pulls, not read here (not in the total above)", (result.stateExcluded?.length ?? 0)],
    ...["WordPress", "Wix"].map((p): (string | number)[] =>
      [`  ↳ ${p}`, (result.platformExcluded ?? []).filter(r => r.PlatformExcluded === p).length]),
    [`Out of scope (removed) — main scope is ${MAIN_SCOPE_STATES.join(" · ")}`, outOfScope.length],
    // Blocked on Safety / Merchant are off every WORK sheet but listed on their own '… - Action'
    // worklist (2026-12-09) — the line says so instead of claiming no row anywhere.
    ...oosByState.map(([st, n]): (string | number)[] => [`  ↳ ${st} — ${isBlockedOnSafety(st) ? "no row on any work sheet — listed on 'Blocked on Safety - Action'"
      : isBlockedOnMerchant(st) ? "no row on any work sheet — listed on 'Blocked on Merchant - Action'" : "no row on any sheet"}`, n]),
    ...(uiMismatchStats ? [
      ["MERCHANTPORTAL UI MISMATCH — the portal contradicting itself (sheet: 'MerchantPortal UI Mismatch'; a report about the portal, no count moves)", ""],
      ["  Merchants with ≥1 mismatch", uiMismatchStats.merchants],
      ...uiMismatchStats.byCheck.map(([c, n]): (string | number)[] => [`  ↳ ${UI_MISMATCH_LABEL[c]}`, n]),
      ["  Not checked — onboarding payload never analysed (UNKNOWN, not consistent)", uiMismatchStats.unread],
    ] : []),
    ...(e2OnlyStats ? [
      ["ENRICHMENT ISSUES — is enrichment the only issue? (sheet: 'Enrichment Issues', columns 'Enrichment Only?' + 'Other Issues Remaining')", ""],
      ["  Enrichment only", e2OnlyStats.only],
      ["  Other issues too", e2OnlyStats.other],
      ["  UNKNOWN — not read, never counted as enrichment only", e2OnlyStats.unknown],
      [],
    ] as (string | number)[][] : []),
    ...(liveEnrStats ? [
      ["LIVE WITHOUT ENRICHMENT — Shipped / Flighting, Stage 2 not Completed, by days since its last status (sheet: 'Live Without Enrichment', the list for Engineering)", liveEnrStats.total],
      ...ENRICH_AGE_BUCKETS.map(k => [`  ${k}`, liveEnrStats!.byBucket[k]]),
      [],
    ] as (string | number)[][] : []),
    ...(enrichSkipStats ? [
      ["ENRICHMENT SKIPPED (Discussion) — a trigger the pipeline threw away (sheet: 'Enrichment Skipped (Discussion)')", ""],
      ["  Merchants whose enrichment was skipped for a reason that is NOT not_live", enrichSkipStats.noOp],
      ["  Manual retriggers DISCARDED by the pipeline", enrichSkipStats.discarded],
      ["  ↳ across merchants", enrichSkipStats.discardedMerchants],
      ["  SKIP CHECK — is the skip hiding an index block or an Enrichment-tab Stage failure? (worst first)", enrichSkipStats.merchants],
      ["    STAGE FAILED — Enrichment tab shows a stage (Stage 2 / 3 …) Failed; the skip hides it", enrichSkipStats.byCheck["STAGE FAILED"]],
      ["    NO CONFIG — Enrichment tab has no AdvertiserEnrichmentConfig", enrichSkipStats.byCheck["NO CONFIG"]],
      ["    INDEX BLOCKED — product index not built / index step missing; fix the index first", enrichSkipStats.byCheck["INDEX BLOCKED"]],
      ["    UNKNOWN — onboarding payload or Enrichment tab not read (never counted as clean)", enrichSkipStats.byCheck["UNKNOWN"]],
      ["    NOT STARTED — index built, no stage ran, none failed", enrichSkipStats.byCheck["NOT STARTED"]],
      ["    RUNNING — a stage is Queued / In Progress", enrichSkipStats.byCheck["RUNNING"]],
      ["    COMPLETED — Stage 1-3 Completed; the skip is harmless", enrichSkipStats.byCheck["COMPLETED"]],
      [],
    ] as (string | number)[][] : []),
    ...(enrichTabStats ? [
      ["ENRICHMENT TAB — Stage failures (every indexed, non-merchant-blocked merchant; read per merchant)", ""],
      ["  Enrichment tab read", enrichTabStats.read],
      ["  UNKNOWN — Enrichment tab NOT read (never counted as no failure)", enrichTabStats.unread],
      ["  NO CONFIG — no AdvertiserEnrichmentConfig (404)", enrichTabStats.noConfig],
      ["  Merchants with a stage FAILED now", enrichTabStats.failed],
      ...enrichTabStats.byStage.map(([k, n]) => [`    ↳ ${k} failed`, n] as (string | number)[]),
      ["  STALE — the stage failed BEFORE the index last completed: RESET the config, a retrigger is discarded", enrichTabStats.stale],
      ["    ↳ of which enrichment triggers were skipped (already retriggered, in vain)", enrichTabStats.staleSkipped],
      ...enrichTabStats.staleByReason.map(([k, n]) => [`    ↳ ${k}`, n] as (string | number)[]),
      [],
    ] as (string | number)[][] : []),
    ...(enrichStallStats ? [
      ["ENRICHMENT NOT STARTED — index or enrichment? ('Enrichment Issues', column 'Not Started — Whose Side?'; Readiness not green)", enrichStallStats.total],
      ...(enrichStallOffSheet.length ? [["  ⚠ not-started merchants NOT on 'Enrichment Issues' (listed here so none is silent)",
        enrichStallOffSheet.slice(0, 10).join(" · ") + (enrichStallOffSheet.length > 10 ? ` …+${enrichStallOffSheet.length - 10}` : "")]] : []),
      ["  INDEX side — product index not built / index step missing", enrichStallStats.index],
      ["  ENRICHMENT side — index built, enrichment never started / config missing / 'already in summary'", enrichStallStats.enrichment],
      ["  UNKNOWN — not indexed, payload or Discussion unread (never assigned a side)", enrichStallStats.unknown],
      ["  EXPECTED — index built, not live yet", enrichStallStats.expected],
      ["  ↳ AdvertiserEnrichmentConfig MISSING", enrichStallStats.aecMissing],
      ["  ↳ answered 'enrichment_already_in_summary' while Readiness is not green", enrichStallStats.inSummary],
      ["  Merchant-side blocked — counted, listed on 'Merchant-Side Ingestion'", enrichStallStats.merchantBlocked],
      [],
    ] as (string | number)[][] : []),
    ...(result.issueDiff ? [
      [`RESOLVED SINCE LAST RUN — vs ${result.issueDiff.prevTs.slice(0, 16).replace("T", " ")} UTC, same dataset (sheet: 'Resolved Since Last Run')`, ""],
      ["  Issue · " + OUTCOME_ORDER.join(" / "), ""],
      ...ISSUE_CATS.filter(c => result.issueDiff!.counts[c]).map((c): (string | number)[] =>
        [`  ${c}`, OUTCOME_ORDER.map(o => result.issueDiff!.counts[c][o] ?? 0).join(" / ")]),
      ["  Resolved AFTER a retrigger of that step", result.issueDiff.resolvedAfterRetrigger],
      ["  Retriggered but STILL THERE", result.issueDiff.stillAfterRetrigger],
      ["  LEFT THE PULL / UNKNOWN are never counted as resolved", ""],
      [],
    ] as (string | number)[][] : [
      ["RESOLVED SINCE LAST RUN", result.issueDiffNote ?? "Not compared — not a live run"],
      [],
    ] as (string | number)[][]),
    ["Not eligible (removed) — only CosmosMetadata isEligible \"Eligible\" is in scope (sheet: 'Not Eligible (Out of Scope)')", notEligible.length],
    ...neByBucket.map(([b, n]): (string | number)[] => [`  ↳ ${b}`, n]),
    ["  ↳ of which in Blocked on Merchant / Safety — counted, NOT listed on the sheet (live merchants only)",
     dedupeByAdId(notEligible, adIdKey).filter(r => isBlockedState(cellVal(r, statusKey))).length],
    // BY STATE (2026-09-22, ops): "I am seeing 1256 merchant testing" against 1,005 on the
    // sheets. The safety carve-out is the bulk of that gap and it was a single number, so
    // the difference could not be reconciled per state. Every removal is now attributable.
    ["SafetyCheckStatus not Safe (removed)",             result.safetyExcluded.length],
    // The portal's ATS override outranks the export column — kept, and the count says so.
    ["SafetyCheckStatus not Safe but Cleared (ATS override) — KEPT in scope", result.safetyOverrideKept.length],
    // 2026-12-09: Blocked on Safety is in the main scope and skips the safety gate.
    ["Blocked on Safety, not Safe — KEPT in scope (safety gate skipped; verdict on 'Blocked on Safety - Action')", (result.safetyGateSkipped ?? []).length],
    // (realUnsafeRows / blockRevertRows are recomputed here rather than reused from the sheets
    // above — same inputs, same answer, just computed twice.)
    ...realUnsafeSummaryAoa(realUnsafeRows(result), realUnsafeDeltaOf(result, realUnsafeRows(result))),
    ...(stateShownBy("Blocked on Safety", result.datasetLabel) ? safetyBlockSummaryAoa(safetyBlockRows(result)) : [blockedElsewhereLine("Blocked on Safety")]),
    ...(stateShownBy("Blocked on Merchant", result.datasetLabel) ? merchantBlockSummaryAoa(merchantBlockRows(result)) : [blockedElsewhereLine("Blocked on Merchant")]),
    ...blockRevertSummaryAoa(blockRevertRows(result, pi, piOutOfScope)),
    // Safety-excluded rows broken down by portal state (IIFE).
    ...(() => {
      const by = new Map<string, number>();
      for (const r of dedupeByAdId(result.safetyExcluded, adIdKey)) {
        const st = cellVal(r, statusKey) || "(no Status in the extract)";
        by.set(st, (by.get(st) ?? 0) + 1);
      }
      return [...by.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([st, n]): (string | number)[] => [`  ↳ ${st}`, n]);
    })(),
    // Reported, never subtracted: a missing Analytics project carves nobody out of anything.
    // MISSING and UNKNOWN stay on separate lines — one is a finding, the other is a gap in
    // what could be read (sheet: 'No Analytics Project').
    ["Analytics Project MISSING on the MerchantPortal Overview (sheet: 'No Analytics Project')", clarityGaps.missing],
    ["  ↳ of those, in export scope (the listed rows)",   clarityGaps.missingInScope],
    ["  ↳ on carved-out merchants — counted, NOT listed",  clarityGaps.carvedOutMissing],
    [clarityGaps.hasCosmosColumn
      ? "Analytics Project UNKNOWN — CosmosMetadata empty or unreadable (never counted as missing)"
      : "Analytics Project UNKNOWN — the extract has NO CosmosMetadata column, so nothing could be read",
      clarityGaps.unknown],
    ["Analytics Project linked",                           clarityGaps.linked],
    // A blocker outranks the state (2026-09-21, ops): a Shipped merchant with a
    // merchant-side block is OUT of scope. The subtraction is printed rather than applied
    // silently, so the roster figure still reconciles: state+eligibility − blocked = workable.
    ["In scope by state + eligibility (Index roster — BEFORE the blocked carve-out)", inScope.length],
    ["  ↳ Merchant-side BLOCKED (out of scope in ANY state, Shipped included)", merchantBlockedN],
    ["In scope — WORKABLE (state + eligibility − blocked)", actionableInScope],
    [],
    ["ISSUES (within in-scope rows)",                    ""],
    ["EnrichmentStage2 — Failed (Readiness)",            enr.failed.length],
    ["EnrichmentStage2 — In Progress (queued / started)", enr.inProgress.length],
    ["EnrichmentStage2 — Missing (Readiness)",           enr.missing.length],
    ["EnrichmentStage2 — Completed (Readiness)",         enr.okCount],
    ["Merchant-side blocked (re-OAuth / storefront — EXCLUDED from every sheet)", enr.merchantBlocked.length],
    ...(jsonReviewStats ? [
      ["JSON - REVIEW — parse/deserialize failures, NOT attributed (sheet: 'JSON - Review')", jsonReviewStats.rows],
      ["  ↳ merchants affected (they stay on every work sheet until someone decides)", jsonReviewStats.merchants],
      ...jsonReviewStats.byField.slice(0, 6).map(([f, n]) => [`  · field ${f}`, n] as (string | number)[]),
      [],
    ] as (string | number)[][] : []),
    ...(errorCatalogStats ? [
      ["ERROR CATALOG — unique errors across every failed step (sheet: 'Error Catalog')", errorCatalogStats.total],
      ["  ⚠ REVIEW — no rule matches the wording; nobody has decided whose it is", errorCatalogStats.review],
      ["  · Merchant-side (these exclude the merchant)", errorCatalogStats.merchant],
      ["  · Ours (the merchant stays on every work sheet)", errorCatalogStats.ours],
      ...errorCatalogStats.reviewTop.map(t => [`    ↳ REVIEW: ${t}`, ""] as (string | number)[]),
      [],
    ] as (string | number)[][] : []),
    ["MERCHANT-SIDE INGESTION — 'Merchant-Side Ingestion' sheet (EXCLUDED from every count)",
      merchantIngestStats ? merchantIngestStats.total : "run index for this"],
    ...(merchantIngestStats ? [
      ["  ↳ of which the credential (re-OAuth) rows also on 'Client Blocked (Re-OAuth)'",
        merchantIngestStats.alsoClientBlocked],
      ["  ↳ CAUSE UNDETERMINED — the portal returned a non-JSON page and named no reason",
        merchantIngestStats.undetermined],
      ["  ⚠ ALSO carrying a failure that is OURS (429 · 5xx · OOM · deserializer · index capacity)",
        merchantIngestStats.alsoOurs],
      ...(merchantIngestStats.alsoOurs
        ? [["    ↳ they left the work sheets with the merchant — filter '⚠ Also OURS' on that sheet",
            merchantIngestStats.oursAds.slice(0, 6).join(" · ") +
            (merchantIngestStats.oursAds.length > 6 ? ` …+${merchantIngestStats.oursAds.length - 6}` : "")]]
        : []),
      ...merchantIngestStats.byKind.map(([label, n]) => [`  · ${label}`, n] as (string | number)[]),
      // All states (2026-09-16): the sheet covers carved-out MCP merchants too. Named and
      // counted here, in NO other count — the in-scope numbers above are unchanged.
      ["  ↳ OUT-OF-SCOPE rows on that sheet (state · eligibility · safety carve-outs)",
        merchantIngestStats.probed === null
          ? "sweep NOT RUN — UNKNOWN, not zero"
          : merchantIngestStats.outOfScopeRows],
      ["    ↳ carved-out MCP merchants probed",
        merchantIngestStats.probed === null
          ? "tick “also probe out-of-scope” before the index run"
          : merchantIngestStats.probed],
    ] as (string | number)[][] : []),
    ["  ── Enrichment by state set (Failed · In Progress · Missing) ──", ""],
    ...STATE_GROUP_ORDER.map(g => [
      `  ${STATE_GROUP_LABELS[g]}${enrichmentExpectedMissing(g) ? "  (Missing is BY DESIGN — enrichment waits for Live)" : ""}`,
      `${enrGroups[g].failed} · ${enrGroups[g].inProgress} · ${enrGroups[g].missing}`,
    ] as (string | number)[]),
    ["  Enrichment FAILED — not-live states (Processing / Merchant Testing / other)",
      enrFailedRows.filter(e => e.group !== "shipped_flighting").length],
    (() => { const e = enrichmentEscalation(enrFailedRows.map(r => r.adID)); return [e.line, enrFailedRows.length, e.list] as (string | number)[]; })(),
    ["IsBrandVoiceEnabled — missing",                    brandVoiceMissing.length],
    ["IsClientConfigEnabled — missing",                  clientConfigMissing.length],
    [],
    ["PRODUCT INDEX (Readiness — productIndexCreation)", piStats ? "" : "not run"],
  ];
  if (piStats) {
    summaryRows.push(
      ["adIDs queried",                            piStats.total],
      ["Product Index Failed",                     piStats.failed],
      ["Product Index Unknown (indeterminate)",    piStats.unknown],
      ["Fetch Pending / Error",                    piStats.fetchErrors],
      ["OK (index created)",                       piStats.passed],
      ["Ingestion Blocked (total)",                piStats.notReached],
      ["  ↳ ProductIngestion failed",              piStats.ingestionBlocked],
      ["  ↳ Not Started (no ingestion yet)",       piStats.notReached - piStats.ingestionBlocked],
      [],
      ["WEBHOOKS (Shopify only; WooCommerce skipped = N/A)", ""],
      ["Webhooks — Registered (Shopify)",          piStats.webhookRegistered],
      ["Webhooks — Missing (Shopify)",             piStats.webhookMissing],
      ["Webhooks — Unknown (Shopify 401/502)",     piStats.webhookUnknown],
      ["Webhooks — NOT CHECKED (check skipped — UNKNOWN, not a verdict)", piStats.webhookNotChecked ?? 0],
      ["Webhooks — N/A (WooCommerce)",             piStats.webhookNa],
      ["  ↳ store signal — the webhook error says the store is gone (402 Unavailable Shop · DNS …), the app token was revoked (merchant must re-authenticate) or every topic is missing; check the storefront / ask the merchant, do not register ('Webhook Issues')",
        (pi ?? []).filter(r => r.webhookStoreSignal).length],
      [],
      ["Step failures (in-progress / Queued excluded)", piStats.stepFailures],
      ["Steps skipped (reported, NOT counted as failures)", piStats.stepSkips],
      ["  ↳ merchants with ≥1 skipped step",         piStats.adIdsWithSkips],
      ["adIDs missing required steps",             piStats.adIdsMissingSteps],
      [],
      // ── DOUBLE VERIFICATION ─────────────────────────────────────────────────────
      // Every failure claim cross-checked against the other surfaces the portal
      // publishes. See the "Verification" sheet for the per-claim audit trail.
      ["DOUBLE VERIFICATION — every failure claim cross-checked (FALSE / DISPUTED listed on 'Portal Disagreements', Kind = Verification)", ""],
      ["Failure claims made (all sources)",         piStats.vClaims],
      ["  ✔ Confirmed — ≥2 agreeing sources",       piStats.vConfirmed],
      ["  ✖ FALSE errors — stale / superseded (still listed, NOT counted as blockers)", piStats.vFalse],
      ["    ↳ merchants carrying ≥1 false error",   piStats.adIdsWithFalse],
      ["  ⚠ Disputed — the portal's rollup and its own step table contradict each other", piStats.vDisputed],
      ["    ↳ merchants needing a human to break the tie", piStats.adIdsWithDisputed],
      ["  ? Unverified — only ONE source could speak (UNKNOWN, never 'fine')", piStats.vUnverified],
      ["Merchants whose payload mixes >1 onboarding attempt (why reasons go stale)", piStats.adIdsMultiAttempt],
      ["Merchants NOT verified at all (payload unreadable — UNKNOWN, not clean)", piStats.adIdsNotVerified],
      [],
      // ── Onboarding errors by state ────────────────────────────────────────────
      // Every headline used to be Shipped/Flighting-scoped, so a Merchant Testing merchant
      // with a broken onboarding run had no number anywhere. Each group gets its own.
      // ONBOARDING only — the enrichment carve-out is untouched.
      // Onboarding errors by state group (IIFE) — index run only.
      ...(pi ? (() => {
        const g = onboardingErrorsByGroup(result, pi);
        const rows: (string | number)[][] = [
          ["ONBOARDING ERRORS BY STATE (Failed · MISSING · no-status; Skipped / N-A timing are NOT errors)", ""],
        ];
        for (const key of STATE_GROUP_ORDER) {
          const x = g[key];
          if (x.total === 0) continue;
          rows.push([`${STATE_GROUP_LABELS[key]} — merchants with an onboarding error`, x.merchants]);
          rows.push([`  ↳ of ${x.total} in scope · ${x.clean} clean${x.notIndexed ? ` · ${x.notIndexed} NOT indexed (unknown)` : ""}`,
                     `failed ${x.failed} · missing ${x.missing}${x.noStatus ? ` · no-status ${x.noStatus}` : ""}`]);
          if (x.clientBlocked) {
            rows.push([`  ↳ EXCLUDED — merchant-side blocked (re-OAuth / suspended host / CDN / REST route …)`, x.clientBlocked]);
          }
          if (x.completeIgnored) {
            rows.push([`  ↳ IGNORED — portal: all onboarding steps completed successfully (leftover step errors)`, x.completeIgnored]);
          }
        }
        if (onbProgressStats) {
          rows.push(["ONBOARDING PARTIAL / IN PROGRESS — portal says not finished ('Onboarding Failures' sheet, Kind = Onboarding Partial / In Progress)",
                     onbProgressStats.partial + onbProgressStats.inProgress]);
          rows.push(["  ↳ Partial", onbProgressStats.partial]);
          rows.push(["  ↳ In Progress", onbProgressStats.inProgress]);
        }
        rows.push(["  ↳ Onboarding failures are tracked only when the portal says NOT completed successfully (Unknown stays tracked)",
                   `ignored as completed: ${onbCompleteIgnored.onboardingFailures.length} on 'Onboarding Failures' — every one named on 'Onboarding Ignored (Complete)'`]);
        rows.push(["  ↳ Merchant Testing worklist", "sheet: 'Step Matrix' — filter State = Merchant Testing"]);
        rows.push([]);
        return rows;
      })() : []),
      ...(stepSheetExcluded.clientBlocked ? [
        ["STEP SHEETS — removed as merchant-side blocked (not our work)", stepSheetExcluded.clientBlocked],
        ["  ↳ off 'Step Matrix'; still listed on 'Merchant-Side Ingestion' / 'Client Blocked (Re-OAuth)'",
          stepSheetExcluded.adIDs.slice(0, 8).join(" · ") + (stepSheetExcluded.adIDs.length > 8 ? ` …+${stepSheetExcluded.adIDs.length - 8}` : "")],
        [],
      ] as (string | number)[][] : []),
      ...(gapShapeStats ? [
        ["MISSING STEPS — what is missing BESIDES enrichment (every state: 'Step Matrix', column 'Missing excl. Enrichment')", ""],
        ...(gapShapeStats.fleetWide.length ? [
          ["⚠ Steps MISSING for (almost) EVERY merchant in this run — a stale expectation in EXPECTED_STEPS, NOT a per-merchant gap. Excluded from the counts below and named here:", ""],
          ...gapShapeStats.fleetWide.map(f => [
            `  ↳ ${f.step}`,
            `${f.missing} / ${f.scanned}  (${Math.round(f.pct * 100)}%)`,
          ] as (string | number)[]),
        ] as (string | number)[][] : [["No step is missing fleet-wide — every MISSING below is this merchant's own", ""]]),
        ["Merchants with a MISSING step that is NOT enrichment and NOT fleet-wide — BY STATE (grid: 'Step Matrix', column 'Missing excl. Enrichment')", ""],
        ...gapShapeStats.byState.flatMap(b => [
          [`  ${b.state} — ${b.withRealMissing} of ${b.scanned} merchant(s)`, b.withRealMissing],
          ...b.byStep.map(([step, n]) => [`    ↳ ${step}`, n] as (string | number)[]),
        ] as (string | number)[][]),
        ["Everything else is enrichment (Missing before Live is BY DESIGN) or fleet-wide",
          gapShapeStats.byState.reduce((n, b) => n + b.scanned - b.withRealMissing, 0)],
        [],
      ] as (string | number)[][] : []),
      ...(shippedWhyStats ? [
        ["SHIPPED → BA: why has it not upgraded? (sheet: 'Shipped - Why Not BA')", ""],
        ["Shipped merchants (in scope)",              shippedWhyStats.total],
        ["  ⚠ Readiness GREEN but the step table has gaps", shippedWhyStats.greenGaps],
        ["  ✔ Readiness green AND every expected step clean — NO blocker found", shippedWhyStats.greenClean],
        ["  ✖ Blocked — a readiness gate is not green", shippedWhyStats.notGreen],
        ["  ? Not covered by the index run (UNKNOWN, never counted ready)", shippedWhyStats.notIndexed],
        [],
      ] as (string | number)[][] : []),
      ["BA Upgrade Ready (Shipped + all readiness green)", baReady.length],
      ["  ↳ of which last test FAILED",                    baTestFailed],
      ["GREEN - TEST NOT RUN — 'Green - Test Not Run' sheet (all readiness green, no test verdict; every in-scope state)", greenNotRun.length],
      ...([1, 2, 3] as GreenNotRunTier[]).map(t => [`  ↳ ${GNR_QUEUE[t]}`, greenNotRun.filter(r => r.tier === t).length] as (string | number)[]),
      ["TEST FAILED — 'Test Failed' sheet (main scope: Shipped · Flighting · Merchant Testing · Processing)", testFailedInScope.length + testFailedBlocked.length],
      // 2026-10-30, ops — the P2 / P3 share of the sheet, named (a test that ran and failed only).
      ...["Merchant Testing", "Processing"].map(st => [`  ↳ ${st} — the test RAN and failed`,
        testFailedInScope.filter(r => norm(cellVal(r, statusKey)) === norm(st)).length] as (string | number)[]),
      ["  ↳ EXCLUDED — merchant-side blocked (re-OAuth / suspended host / CDN / REST route …)",
        testFailedMerchantBlockedN],
      ["  ↳ EXCLUDED — JS disabled: the harness cannot run, so the 'fail' is a test that never happened — listed on 'Test Failed - JS Disabled'",
        testFailedJsDisabledN],
      ["    ↳ portal reconciliation: the portal's Test Failed count also holds these AND every out-of-scope state (never queried — see 'Out of scope' above)",
        testFailedInScope.length + testFailedBlocked.length + testFailedMerchantBlockedN + testFailedJsDisabledN],
      ["  ↳ all readiness green",
        [...testFailedInScope, ...testFailedBlocked].filter(r => greenAdIds.has(cellVal(r, adIdKey))).length],
      ["  ── The two variations (sheets 'Test Failed V1/V2'; they sum to the row above's sheet) ──", ""],
      ["  V1 — all readiness green AND portal reports Fully Onboarded", tfV1Count],
      ["    ↳ of which qualify only because stale onboarding errors were IGNORED", tfV1ByIgnoring],
      ["  V2 — incomplete readiness or onboarding (retesting these re-fails)", tfV2Count],
      ["Test Failed — all readiness green (Shipped/Flighting — the retest list)", greenTestFailed.length],
      ["  ↳ excluded: Not Testable (JS disabled — OFF the sheet entirely; see 'Test Failed - JS Disabled')", notTestableRows.length],
      ["  ↳ excluded: onboarding enrichment not Completed", enrMismatchRows.length],
      [],
      ["STATE READINESS (all merchants — all in-scope states)", ""],
      ["In-scope — total (all platforms)",          stateRows.length],
    );
    // One block per state present (known lifecycle order first), every bucket prefixed with the state.
    for (const st of statesInOrder(stateRows)) {
      const rows = stateRows.filter(r => r.state === st);
      summaryRows.push(
        [],
        [`State: ${st}`, rows.length],
        // The state leads each line (2026-12-07): the same labels repeat per state, and a line
        // filtered or copied out of its block must still say which state it counts.
        ...SHIPPED_BUCKETS.map(b => [`  ${st} — ${b}`, rows.filter(r => r.bucket === b).length] as (string | number)[]),
      );
    }
  }
  const ws6 = XLSX.utils.aoa_to_sheet(summaryRows);
  ws6["!cols"] = [{ wch: 50 }, { wch: 10 }];
  XLSX.utils.book_append_sheet(wb, ws6, "Summary");

  // ── Bug Fixing Worklist (2026-12-10, ops) — Bug Fixing is main scope since 2026-12-09, so the
  // full export carries the same worklist the MCP Bug Fixing run writes: SAME builder, fed the
  // in-scope Bug Fixing rows only. Placed right after the two Blocked '… - Action' sheets.
  {
    const bfRowByAd = new Map<string, RawRow>();
    for (const r of dedupeByAdId(result.inScope, adIdKey))
      if (norm(cellVal(r, statusKey)) === "bugfixing") bfRowByAd.set(cellVal(r, adIdKey), r);
    appendBugFixingSheets(wb, ws6, result, pi, msRows, bfRowByAd);   // placed by EXPORT_TAB_GROUPS (WORK)
  }

  // ════════════════════════════════════════════════════════════════════════════════════
  // ── Visual Summary (sheet #1): TODAY triage → DO NOW → key metrics → per-area bars ──
  // ════════════════════════════════════════════════════════════════════════════════════
  // ── Visual Summary — at-a-glance dashboard, placed as the FIRST sheet ──────
  // 100% SheetJS text bars. NO ExcelJS round-trip, NO embedded image, NO
  // conditional formatting — those made Excel flag the file as corrupt / needing
  // repair. Keep this writer plain so the export always opens cleanly.
  // Text bar, e.g. bar(5, 20) → "█████░░░░░░░░░░░░░░░ 25%" (width 20 cells).
  const bar = (n: number, max: number, width = 20): string => {
    const v = max > 0 ? n / max : 0;
    const filled = Math.max(0, Math.min(width, Math.round(v * width)));
    return `${"█".repeat(filled)}${"░".repeat(width - filled)} ${Math.round(v * 100)}%`;
  };
  const totalRows = result.allRows.length;
  // Readiness/enrichment rates are "of actionable in-scope" — client-blocked excluded.
  // `|| 1` only guards the bar's division; the printed ratios use the real denominator.
  const inN = actionableInScope || 1;
  const pctNum = (n: number, d: number) => (d > 0 ? Math.round((n / d) * 100) : 0);
  const ratio = (n: number, d: number) => `${n} / ${d}  (${pctNum(n, d)}%)`;

  // ── TODAY — the triage block, built by the SAME function `GET /mcp/today` serves ────
  // One row per merchant, worst blocker named, diffed against YESTERDAY'S LAST RUN. The
  // tab and this sheet must never disagree about what arrived today, so neither computes
  // it: `dailyTriage()` does, once.
  const triage = buildTriage(result, pi);
  // UNKNOWN is never a number. With no prior-day blocker snapshot, NEW and RESOLVED say so
  // in words — printing 0 there would read as "nothing arrived today", which is a claim the
  // data cannot support.
  const triCount = (n: number): string | number => triage.baselineKnown ? n : "UNKNOWN — no baseline";
  const topN = <T,>(a: T[], n = 10) => a.slice(0, n);

  const vs: (string | number)[][] = [
    ["MCP VALIDATION — VISUAL SUMMARY"],
    ["Generated", date],
    [],
    // Sheet #1 opens on this. The population belongs above TODAY: every bucket below is
    // scoped to it, and a state-sliced run's "0 new" means 0 in THAT state.
    ...popRows,
    // ── The three questions, before anything else on the sheet ──────────────────
    ["TODAY — what changed, and what to do", "Count", "Read"],
    [`NEW since ${triage.baselineKnown ? `${triage.baselineGapDays ? "the last run-day's" : "yesterday's"} last run (${triage.baselineDay})` : "— baseline unavailable"}`,
      triCount(triage.newToday.length), "listed below"],
    [`CARRIED OVER — same blocker as ${triage.baselineDay || "the baseline"}`, triage.carried.length, "oldest first, below"],
    [`RESOLVED since ${triage.baselineDay || "the baseline"}`, triCount(triage.resolved.length), "removed, never dropped"],
    ["Not indexed — nothing was read, so neither blocked nor clean", triage.notIndexed, "run the index over them"],
    // Counted here, named on their own sheet: a blocked adID appears on exactly three
    // sheets and this is not one of them. The subtraction is printed, never applied silently.
    ["Merchant-side blocked — counted, NOT listed here (out of our worklist)",
      `${triCount(triage.merchantBlocked.newToday)} new · ${triage.merchantBlocked.carried} carried · ${triCount(triage.merchantBlocked.resolved)} cleared`,
      "Merchant-Side Ingestion"],
    ...(triage.baselineNote ? [["  ⚠ " + triage.baselineNote, "", ""] as (string | number)[]] : []),
    [],
    ["DO NOW — the retrigger guardrail's own verdict", "Count", "Sheet"],
    ["✔ Steps it WILL fire (missing + never triggered)", triage.fireNow.length, "Missing Steps (Action)"],
    ...triage.held.map(h => [`✖ Held — ${h.code}`, h.count, "Held by Guardrail"] as (string | number)[]),
    [],
    [`NEW TODAY — worst blocker per merchant${triage.newToday.length > 10 ? ` (top 10 of ${triage.newToday.length})` : ""}`,
      "Pri · State", "What to do"],
    ...(triage.newToday.length
      ? topN(triage.newToday).map(r => [`  ${r.adID} — ${r.blocker}`, `${r.pri} · ${r.state}`, r.action] as (string | number)[])
      : [[triage.baselineKnown ? `  (none — nothing new since the last run of ${triage.baselineDay})`
                               : "  (UNKNOWN — no baseline to compare against)", "", ""] as (string | number)[]]),
    [],
    [`CARRIED OVER — oldest first${triage.carried.length > 10 ? ` (top 10 of ${triage.carried.length})` : ""}`,
      "Age · Pri", "What to do"],
    ...(triage.carried.length
      ? topN(triage.carried).map(r => [`  ${r.adID} — ${r.blocker}`, `${r.since} · ${r.pri}`, r.action] as (string | number)[])
      : [["  (none)", "", ""] as (string | number)[]]),
    [],
    ["KEY METRICS", "Value", ""],
    ["BA Upgrade Ready (of actionable in-scope)", ratio(baReady.length, actionableInScope), bar(baReady.length, inN)],
    ...(piStats
      ? [["Product Index OK (of queried)", ratio(piStats.passed, piStats.total), bar(piStats.passed, piStats.total || 1)] as (string | number)[]]
      : [["Product Index OK (of queried)", "not run", ""] as (string | number)[]]),
    ["In-Scope Rate (actionable, of input)", ratio(actionableInScope, totalRows), bar(actionableInScope, totalRows)],
    ["Enrichment Completed (of actionable in-scope)", ratio(enr.okCount, actionableInScope), bar(enr.okCount, inN)],
    [],
    ["SCOPE", "Count", ""],
    ["Total rows (input)", totalRows, ""],
    ["In scope — workable (blocked excluded, any state)", actionableInScope, bar(actionableInScope, totalRows)],
    ["Merchant-side blocked (excluded from scope)", merchantBlockedN, bar(merchantBlockedN, totalRows)],
    ["Out of scope (removed)", outOfScope.length, bar(outOfScope.length, totalRows)],
    ["Not eligible (removed)", notEligible.length, bar(notEligible.length, totalRows)],
    ["Not Safe (removed)", result.safetyExcluded.length, bar(result.safetyExcluded.length, totalRows)],
    [],
    ["READINESS (in-scope · live Readiness tab)", "Count", ""],
    ["EnrichmentStage2 — Failed", enr.failed.length, bar(enr.failed.length, inN)],
    ["EnrichmentStage2 — In Progress", enr.inProgress.length, bar(enr.inProgress.length, inN)],
    ["EnrichmentStage2 — Missing", enr.missing.length, bar(enr.missing.length, inN)],
    ["Merchant-side blocked (re-OAuth / storefront — excluded)", enr.merchantBlocked.length, bar(enr.merchantBlocked.length, inN)],
    ["BrandVoice — Missing", brandVoiceMissing.length, bar(brandVoiceMissing.length, inN)],
    ["ClientConfig — Missing", clientConfigMissing.length, bar(clientConfigMissing.length, inN)],
    [],
    ["ENRICHMENT BY STATE SET (Failed + Missing entitlement)", "Fail·InProg·Miss", ""],
    // Missing outside Shipped/Flighting is BY DESIGN (enrichment does not run until Live),
    // so the bar tracks what is actually actionable: Failed everywhere, Missing only where
    // enrichment was owed. Otherwise the Processing row would read as a huge backlog.
    ...STATE_GROUP_ORDER.map(g => [
      `${STATE_GROUP_LABELS[g]}${enrichmentExpectedMissing(g) ? " (Missing by design)" : ""}`,
      `${enrGroups[g].failed} · ${enrGroups[g].inProgress} · ${enrGroups[g].missing}`,
      bar(enrGroups[g].failed + (enrichmentExpectedMissing(g) ? 0 : enrGroups[g].missing), inN),
    ] as (string | number)[]),
    [],
    ["MISSING STEPS — 'Missing Steps (Action)' sheet", "Count", ""],
    ["Missing steps to trigger (never triggered, or tried and still missing)", msActionable.length,
      bar(msActionable.length, msRows.length || 1)],
    ["  ↳ never triggered", msRows.filter(m => m.action.startsWith("Yes — never")).length, ""],
    ["  ↳ already triggered, still missing", msRows.filter(m => m.action.startsWith("Yes — last")).length, ""],
    ["Within the step cooldown — do NOT re-trigger yet", msRows.filter(m => m.action.startsWith("No — triggered")).length, ""],
    ["Expected by design (enrichment waits for Live)", msExpected.length, ""],
    ["Not retriggerable (no valid step key)", msRows.filter(m => !m.stepKey && !m.expected).length, ""],
    [],
    // The GUARDRAIL's own arithmetic — what an automated run would actually fire, which is
    // a strict subset of the human work list above. Every row that is NOT fired is counted
    // under the reason it was refused, so the two numbers reconcile against msRows.length.
    ["RETRIGGER GUARDRAIL — what an automated run would fire", "Count", ""],
    [`  Scope: priorities ${msPriorities.map(p => "P" + p).join(", ")} · MISSING steps only · never-triggered only`, "", ""],
    ["  ✔ Will fire (missing + never triggered)", msRows.filter(m => m.autoEligible).length,
      bar(msRows.filter(m => m.autoEligible).length, msRows.length || 1)],
    ...(() => {
      const denied = msRows.filter(m => !m.autoEligible);
      const codes = [...new Set(denied.map(m => m.guard))].sort();
      return codes.map(c => [`  ✖ Held back — ${c.replace(/^No — /, "")}`, denied.filter(m => m.guard === c).length, ""] as (string | number)[]);
    })(),
    [],
    ["PRIORITY BANDS (state → work order)", "Rows on the sheet", ""],
    ...[...STATE_BANDS, UNKNOWN_BAND].map(b => [
      `  ${b.label}${b.byDefault ? "" : " — NOT in the default scope"}`,
      msRows.filter(m => statePriority(m.state).key === b.key).length,
      b.note,
    ] as (string | number)[]),
    [],
    // Reported whether or not it found anything: a zero here is the good outcome and has to
    // be visibly asserted, not merely absent.
    ["SAFETY CLEARED, NOT PROGRESSED — own sheet", clearedRows.length, ""],
    ["  ↳ FALSE_POSITIVE_CONFIRMED but still not Merchant Testing / Shipped", clearedRows.length,
      bar(clearedRows.length, result.allRows.length || 1)],
    ...(() => {
      const known = clearedRows.filter(c => c.ageDays !== null);
      const rows: (string | number)[][] = [];
      if (known.length) {
        rows.push(["    oldest clearance still unmoved", `${Math.max(...known.map(c => c.ageDays as number))} days`, ""]);
        rows.push(["    cleared over 7 days ago", known.filter(c => (c.ageDays as number) >= 7).length, ""]);
      }
      const unknownAge = clearedRows.length - known.length;
      // Never folded into a bucket: an entry with no timestamp is UNKNOWN age, not "new".
      if (unknownAge) rows.push(["    clearance carries NO timestamp (age UNKNOWN)", unknownAge, ""]);
      // Which state they are stuck in is the actionable half — Blocked on Safety means the
      // portal never got the memo; Processing means it did and something else stalled.
      for (const st of [...new Set(clearedRows.map(c => c.state))].sort()) {
        rows.push([`    stuck in "${st || "(blank)"}"`, clearedRows.filter(c => c.state === st).length, ""]);
      }
      return rows;
    })(),
    ["  ↳ clearance RAISED but no verdict yet (a different problem)", clearanceNoVerdict.length, ""],
    [],
    ["ENRICHMENT FAILED — 'Enrichment Issues' (filter EnrichmentStage2 = Failed), all states", enrFailedRows.length, ""],
    (() => { const e = enrichmentEscalation(enrFailedRows.map(r => r.adID)); return [e.line, "", e.list] as (string | number)[]; })(),
    ...STATE_GROUP_ORDER.map(g => [
      `  ${STATE_GROUP_LABELS[g]}`, enrFailedRows.filter(e => e.group === g).length, "",
    ] as (string | number)[]),
    [],
    ["PRODUCT INDEX (live scrape · debug browser)", piStats ? "Count" : "not run", ""],
  ];
  if (piStats) {
    const q = piStats.total || 1;
    vs.push(
      ["adIDs queried", piStats.total, ""],
      ["Failed", piStats.failed, bar(piStats.failed, q)],
      ["Unknown", piStats.unknown, bar(piStats.unknown, q)],
      ["Fetch Pending / Error", piStats.fetchErrors, bar(piStats.fetchErrors, q)],
      ["OK (index created)", piStats.passed, bar(piStats.passed, q)],
      ["Ingestion Blocked", piStats.notReached, bar(piStats.notReached, q)],
      ["  ↳ ProductIngestion failed", piStats.ingestionBlocked, bar(piStats.ingestionBlocked, q)],
      [],
      ["WEBHOOKS (Shopify only)", "Count", ""],
      ["Registered (Shopify)", piStats.webhookRegistered, bar(piStats.webhookRegistered, q)],
      ["Missing (Shopify)", piStats.webhookMissing, bar(piStats.webhookMissing, q)],
      ["Unknown (Shopify 401/502)", piStats.webhookUnknown, bar(piStats.webhookUnknown, q)],
      ["NOT CHECKED (skipped — UNKNOWN)", piStats.webhookNotChecked ?? 0, bar(piStats.webhookNotChecked ?? 0, q)],
      ["N/A (WooCommerce)", piStats.webhookNa, bar(piStats.webhookNa, q)],
    );
  }
  vs.push([], ["OUTCOME", "Count", ""], ["BA Upgrade Ready", baReady.length, ""]);
  // Test-outcome blocks (V1/V2, per-state TEST blocks) need the index run's test verdicts.
  if (pi) {
    const sa = bucketStats(stateRows);
    const sf = bucketStats(stateRows.filter(r => stateGroup(r.state) === "shipped_flighting"));
    const notRun = sa.notRunEnrFailed + sa.notRunEnrInProg + sa.notRunEnrMissing + sa.notRunEnrOk;
    vs.push(
      [],
      ["TEST FAILED — the two variations (ALL states, 'Test Failed' sheet, column 'Variation')", tfV1Count + tfV2Count, ""],
      ["  V1 — readiness green + portal says Fully Onboarded (retest these)", tfV1Count, bar(tfV1Count, (tfV1Count + tfV2Count) || 1)],
      ["    ↳ qualify only because stale onboarding errors were ignored", tfV1ByIgnoring, ""],
      ["  V2 — incomplete readiness or onboarding (a retest just re-fails)", tfV2Count, bar(tfV2Count, (tfV1Count + tfV2Count) || 1)],
      [],
      ["STATE READINESS — Shipped/Flighting (live)", sf.total, ""],
      ["Test Failed (Shipped/Flighting)", sf.testFailed, bar(sf.testFailed, sf.total)],
      ["  ↳ all readiness green (retest list — 'Test Failed' sheet, filter Green=Yes + Testable=Yes)", greenTestFailed.length, bar(greenTestFailed.length, sf.testFailed || 1)],
      ["  ↳ not testable (JS disabled — REMOVED from 'Test Failed'; listed on 'Test Failed - JS Disabled')", notTestableRows.length, bar(notTestableRows.length, sf.testFailed || 1)],
      ["  ↳ onboarding enrichment not Completed (Readiness says Completed — same sheet, Testable column)", enrMismatchRows.length, bar(enrMismatchRows.length, sf.testFailed || 1)],
      ["Test Passed (Shipped/Flighting)", sf.testPassed, bar(sf.testPassed, sf.total)],
      // 2026-10-30, ops — Merchant Testing and Processing get their own Test Failed. A test
      // that never RAN (no verdict, or a JS-disabled store) is never counted as failed.
      ...["Merchant Testing", "Processing"].flatMap(st => {
        // A pull that does not read this state says so — never a 0 (§0; 2026-12-18 UX review: MCP Only printed 0s).
        const ds = Object.values(LIVE_DATASETS).find(d => d.label === result.datasetLabel);
        const rs = ds ? readStatesOf(ds) : null;
        const reads = !ds || (rs ? rs(st) : [...(ds.statuses ?? [st])].some(s => norm(s) === norm(st)));
        const own = Object.values(LIVE_DATASETS).find(d => d.daily && d.excludeMcp && (d.statuses ?? []).length === 1 && norm(d.statuses![0]) === norm(st));
        if (!reads) return [[], [`TEST — ${st}`, "NOT READ", `this pull does not read ${st} — run "${LIVE_DATASETS.mcp.label}" (MCP) or "${own?.label ?? st}" (non-MCP)`]] as (string | number)[][];
        const o = testOutcome(stateRows.filter(r => norm(r.state) === norm(st)));
        const t = o.total || 1;
        return [
          [],
          [`TEST — ${st}`, o.total, ""],
          [`Test Failed (${st}) — the test RAN and failed ('Test Failed' sheet)`, o.failed, bar(o.failed, t)],
          [`  ↳ JS disabled (${st}) — the test never ran, NOT a failure ('Test Failed - JS Disabled')`, o.failedJsDisabled, bar(o.failedJsDisabled, t)],
          [`Test Passed (${st})`, o.passed, bar(o.passed, t)],
          [`Test Not Run (${st}) — never counted as failed`, o.notRun, bar(o.notRun, t)],
          [`  ↳ verdict UNKNOWN (${st}) — Discussion unread / unreadable, not a pass and not a fail`, o.unknown, bar(o.unknown, t)],
        ] as (string | number)[][];
      }),
      [],
      ["STATE READINESS (all merchants)", sa.total, ""],
      ["Test Passed", sa.testPassed, bar(sa.testPassed, sa.total)],
      ["Test Failed", sa.testFailed, bar(sa.testFailed, sa.total)],
      ["Not Run", notRun, bar(notRun, sa.total)],
      ["  ↳ Enrichment Failed", sa.notRunEnrFailed, bar(sa.notRunEnrFailed, sa.total)],
      ["  ↳ Enrichment In Progress", sa.notRunEnrInProg, bar(sa.notRunEnrInProg, sa.total)],
      ["  ↳ Enrichment Missing", sa.notRunEnrMissing, bar(sa.notRunEnrMissing, sa.total)],
      ["  ↳ Enrichment Completed", sa.notRunEnrOk, bar(sa.notRunEnrOk, sa.total)],
    );
  }
  const wsVs = XLSX.utils.aoa_to_sheet(vs);
  wsVs["!cols"] = [{ wch: 44 }, { wch: 10 }, { wch: 30 }];
  XLSX.utils.book_append_sheet(wb, wsVs, "Visual Summary");
  // Move Visual Summary to the front so the file opens on it — and the Summary right after it (2026-12-18 UX review: it
  // was the LAST tab of 29, behind every worklist).
  wb.SheetNames = ["Visual Summary", ...(wb.SheetNames.includes("Summary") ? ["Summary"] : []),
    ...wb.SheetNames.filter(n => n !== "Visual Summary" && n !== "Summary")];

  // ── Focus, then say so ─────────────────────────────────────────────────────
  // Hide the diagnostic columns (nothing is deleted — see FOCUS), then print what each
  // sheet ANSWERS and how many columns it is showing, on the first sheet. A reader should
  // learn that a sheet is trimmed from the guide, never by noticing a column is gone.
  // Related sheets folded into one (MERGED_SHEETS) — before focus, so the merged sheet is
  // focused on the union of its parts' columns.
  // Header rename so every merged part shares one "adID" column even when the source header
  // was spelled differently (e.g. "AdID").
  // LEAN download (2026-12-24): evidence-only rows counted, not listed — before the merge, so each part's count is the guide's.
  const leanState = opts.lean ? new Map(dedupeByAdId(result.allRows, adIdKey).map(r => [cellVal(r, adIdKey), cellVal(r, statusKey)])) : new Map<string, string>();
  const leanOut = opts.lean ? leanWorkbook(wb, a => leanState.get(a) ?? "") : [];
  const merges = mergeWorkbookSheets(wb, adIdKey && adIdKey !== "adID" ? { [adIdKey]: "adID" } : {});
  // THE tab order (EXPORT_TAB_GROUPS): Start → Work → Reference → Diagnostics — after the merge, so merged sheets place.
  wb.SheetNames = orderExportTabs(wb.SheetNames);
  const focus = focusWorkbook(wb, merges);
  XLSX.utils.sheet_add_aoa(wsVs, whereToLookAoa(wb, focus, merges, EXPORT_TAB_GROUPS, "Visual Summary"), { origin: -1 });
  if (opts.lean) XLSX.utils.sheet_add_aoa(wsVs, [[""], ["LEAN EXPORT — rows counted here, not listed (the Full export button on Today has every row):"],
    ...leanOut.map(x => [`  ${x.part}: ${x.left} left out — ${x.why}`])], { origin: -1 });

  return writeXlsx(opts.shortNames ? shortSheetNames(wb) : wb);
}

// ════════════════════════════════════════════════════════════════════════════════════
// ── Module factory: hub routes (/mcp/*), the live pull and the index run ─────────────
// createMcpModule() closes over the module state above and returns { handleRoute } for
// hub-server.ts. Events go out on SSE namespace "mcp" via `broadcast` (which also stamps
// the heartbeat GET /mcp/status reports).
// ════════════════════════════════════════════════════════════════════════════════════
// ── Module factory ────────────────────────────────────────────────────────────

/**
 * Builds the MCP module for the hub.
 * @param rawBroadcast  the hub's SSE broadcaster; wrapped so every "mcp" event updates the
 *                      heartbeat (`lastEventAt` / `lastEventType`)
 */
export function createMcpModule(rawBroadcast: BroadcastFn) {
  const broadcast: BroadcastFn = (ns, payload) => {
    if (ns === "mcp") { lastEventAt = Date.now(); lastEventType = String((payload as { type?: unknown }).type ?? "");
      try { activity = nextActivity(activity, payload as never, Date.now(), activityTitle || undefined); } catch { /* the card is a view; never stops a run */ } }
    // A failed pull / index run used to reach ONLY the page's live log, so a start-up auto-pull that failed
    // with nobody watching left no trace (2026-12-10: two start-up pulls failed, cause unknown). Errors and
    // error-level log lines now also go to the hub's own console / log file.
    if (ns === "mcp") {
      const p = payload as { type?: unknown; cls?: unknown; message?: unknown; text?: unknown };
      if (p.type === "error" || (p.type === "log" && p.cls === "err")) {
        console.error(`  [mcp] ${new Date().toISOString()} ${p.type === "error" ? "RUN FAILED" : "error"}: ${String(p.message ?? p.text ?? "")}`);
      }
    }
    rawBroadcast(ns, payload);
  };

  // PR G: restore TODAY's Fix Queue state (a restart used to drop every send / verify).
  try {
    const st = loadFqState();
    if (st) { settleRestored(st); fqRun = st.run; fqRunsPast = st.runs ?? []; fqMoves = st.moves ?? []; fqPreJobs = st.preJobs ?? []; }
  } catch (e) {
    // Corrupt: keep the file aside (never overwrite evidence), start empty.
    quarantineFqState();
    rawBroadcast("mcp", { type: "log", text: `Fix Queue state unreadable — set aside, starting empty: ${String(e).split("\n")[0]}`, cls: "warn" });
  }
  /** ONE busy check for every Fix Queue write path — two writers at once is the §6 429 risk. "" = free. */
  function fqBusy(): string {
    if (piRunning || liveRunning) return "A pull / index run is in progress";
    if (fqRun?.running || fqRun?.verifying) return "A walk send / re-check is in progress";
    if (fqMoves.some(m => m.running || m.verifying)) return "A status-move batch is in progress";
    if (fqPreBusy) return "A pre-onboarding call is in progress";
    if (fqRfm?.snapshot().running) return "An off-waitlist run is in progress";
    if (fqDoneBusy) return "A DONE check is in progress";
    if (fqChainTicking) return "A chain re-check is in progress";
    // A storefront check opens pages in the same browser the sends use (2026-12-15).
    if (probeBusy()) return "A storefront check is in progress";
    return "";
  }
  /** What the Review panel shows per merchant: the issue, the evidence it rests on, the exact request.
   *  Built from the SAME queue the send route checks against — never from what the client says. */
  function fqReviewItems(kind: ReviewKind, ids: string[], body: { target?: string; source?: string; reason?: string; jobId?: string }):
      { items: ReviewItem[]; notIn: string[] } {
    const p = lastParsed!;
    const q = buildFixQueue(p, piResults);
    const rowBy = new Map(dedupeByAdId(p.allRows, p.adIdKey).map(r => [cellVal(r, p.adIdKey).toLowerCase(), r]));
    const piBy = new Map((piResults ?? []).map(r => [r.adID.toLowerCase(), r]));
    const ctx = (a: string): string[] => {
      const r = rowBy.get(a.toLowerCase());
      if (!r) return ["Not in the loaded dataset — UNKNOWN"];
      const cos = p.cosmosKey ? cellVal(r, p.cosmosKey) : "";
      return [
        `MerchantPortal state: ${cellVal(r, p.statusKey) || "(blank)"} · platform: ${platformOf(a)}`,
        `Safety (Readiness): ${p.safetyKey ? safetyShown(cellVal(r, p.safetyKey), cos) || "(blank — Not Run)" : "UNKNOWN (no column)"}`,
        `Cosmos status: ${p.cosmosKey ? extractCosmosStatus(cos) || "(blank)" : "UNKNOWN"} · isEligible: ${p.cosmosKey ? extractCosmosEligibility(cos) || "(blank)" : "UNKNOWN"}`,
      ];
    };
    const items: ReviewItem[] = [], notIn: string[] = [];
    if (kind === "pre_submit") {
      const job = fqPreJobs.find(j => j.id === body.jobId);
      if (!job || job.phase !== "uploaded") return { items, notIn: [String(body.jobId ?? "")] };
      const inc = job.rows.filter(x => x.included);
      items.push({ adID: job.id, issue: `Run the Pre-Onboarding Check on ${inc.length} merchant(s) — uploaded as ${job.fileName}`,
        evidence: inc.map(x => `${x.adID} — state at upload: ${x.stateBefore}`),
        request: `POST /portal-api/submit_job {job_name:"pre_onboarding_check", job_args:{txt_file_path:"${job.path}", use_light_mode:${job.lightMode}}}` });
      return { items, notIn };
    }
    const snap = fqRfm?.snapshot();
    for (const a of ids) {
      if (kind === "readiness") {
        const rows = q.readiness.filter(x => x.adID.toLowerCase() === a.toLowerCase() && !x.held);
        if (!rows.length) { notIn.push(a); continue; }
        for (const x of rows)
          items.push({ adID: x.adID, issue: `${x.key} — ${x.why}`,
            evidence: [...ctx(a), `Band ${x.band} · never retriggered (ledger, both tools)`,
              x.action === "retrigger_brand_voice" ? "Re-read before the send: Readiness must still say not enabled and the brandVoiceConfig step must not have succeeded"
                                                   : "Re-read before the send: the safety check must still be Not Run (no verdict)"],
            request: `POST ${READINESS_API[x.action].replace(/^https?:\/\/[^/]+/, "")} {advertiserId:"${x.adID}"}` });
      } else if (kind === "chain") {
        const w = q.walk.find(x => x.adID.toLowerCase() === a.toLowerCase() && x.chainSteps?.length);
        if (!w || !w.chainSteps) { notIn.push(a); continue; }
        // The review says what the chain SENDS (2026-12-19 UX review: it listed VectorIndex builds the chain never sends):
        // the steps before the first VectorIndex build; the chain stops there and the merchant goes to the VectorIndex card.
        const mi = w.chainSteps.findIndex(k => /^VectorIndex/i.test(k));
        const sends = mi < 0 ? w.chainSteps : w.chainSteps.slice(0, mi), stopAt = mi < 0 ? "" : (CHAIN_LABEL[w.chainSteps[mi]] ?? w.chainSteps[mi]);
        const list = sends.map((k, i) => `${i + 1}. ${CHAIN_LABEL[k] ?? k}`).join(" › ");
        const stopNote = stopAt ? `then STOPS before ${stopAt} — a VectorIndex build is reviewed on the VectorIndex card, never sent by a chain` : "";
        items.push({ adID: w.adID, issue: `Run the missing steps in order — ${list || "(nothing before the VectorIndex build)"}${stopNote ? ` · ${stopNote}` : ""}`,
          evidence: [...ctx(a), `Band ${w.band} · open now in walk order: ${w.ordered.map(o => `${o.group} (${o.kind})`).join(" › ") || (w.configs ? "no onboarding payload yet" : "none")}`,
            ...(!w.next && w.stop?.code === "awaiting_result" ? [`Waiting on a result now: ${w.stop.why} — the chain sends nothing until a fresh read shows it done, then goes on`] : []),
            `Starts at ${CHAIN_LABEL[w.chainSteps[0]] ?? w.chainSteps[0]}: each step is sent as soon as a fresh read shows the one before it done (re-read ${CHAIN_FAST_FIRST_SEC}s after a send, then up to every ${Math.round(CHAIN_FAST_MAX_SEC / 60)} min; every ${CHAIN_RECHECK_MIN} min once a step has run ${CHAIN_FAST_WINDOW_MIN} min; today only); a step that is already done is skipped`,
            "Every send meets the same gates as one walk step: Safety / Blocked on Safety, the priority band, the retrigger guardrail, the 24h result wait, the store check for 12+ webhook topics; a 429 stops that re-check",
            ...(stopNote ? [`Will send now: ${list || "nothing"} · ${stopNote} (${q.milvusFiredToday}/${q.milvusCap} VectorIndex builds used today)`] : []),
            "A step that FAILED, or a stop a person must read, ends the chain — the merchant goes to Human review (the failed-step cards on Today)",
            isWaitlistFrom(w.state)
              ? `When every step is done (Enrichment sent counts): moved ${w.state} → ${WAITLIST_TARGET} if the Waitlisted rule passes on a fresh read (Readiness green, only "Advertiser eligibility check: InProgress" left) — state re-read right before one bulk-status-change request, then re-checked`
              : `${w.state || "This state"} is not Pending Analysis — no Waitlisted move after the chain`,
            "Every step sent, each wait and stop, and the move are written to the chain log (Open the full log on the in-flight card)"],
          request: sends.map(k => k === "WebhookRegistration" ? "webhooks register or WebhookRegistration" : k).join(" › ") + `${stopAt ? ` (stops before ${stopAt})` : ""} — POST /portal-api/merchants/retrigger-onboarding-step {advertiserId:"${w.adID}", stepKey} per step` });
      } else if (kind === "walk" && configsSendMode() !== "off" && q.walk.some(x => x.adID.toLowerCase() === a.toLowerCase() && !x.next && x.configs)) {
        const w = q.walk.find(x => x.adID.toLowerCase() === a.toLowerCase() && !x.next && x.configs)!;
        items.push({ adID: w.adID, issue: `No onboarding payload — ${CONFIGS_LABEL} first, so Product / Collection Ingestion can follow`,
          evidence: [...ctx(a), `Band ${w.band} · ${w.configs!.why}`,
            `FIX_QUEUE_CONFIGS_SEND=${configsSendMode()}${configsSendMode() === "pilot" ? " — PILOT: one merchant per send; check its re-check before the next" : ""}`,
            "Re-read right before the send: only a payload the portal still ANSWERS as absent is sent (a 5xx / timeout / unread is UNKNOWN); scope, trigger history (24h wait) and the guardrail are asked again",
            "UNCONFIRMED: whether this call alone creates the payload, or the Status + Batch of the Advertiser Onboarding page are needed — the re-check says which"],
          request: `POST /portal-api/merchants/retrigger-onboarding-step {advertiserId:"${w.adID}", stepKey:"${CONFIGS_KEY}"}` });
      } else if (kind === "walk") {
        const w = q.walk.find(x => x.adID.toLowerCase() === a.toLowerCase() && x.next);
        if (!w || !w.next) { notIn.push(a); continue; }
        const fails = verifiedFailedSteps(piBy.get(a.toLowerCase())).map(st => `FAILED ${st.stepName}: ${String(st.errorMessage || "(no message)").slice(0, 400)}`);
        const pr = piBy.get(a.toLowerCase());
        const topics = pr ? walkWebhookTopics(pr) : undefined;
        const store = w.next.action === "register_webhooks" && (topics ?? 0) >= WEBHOOK_STORE_SUSPECT_TOPICS
          ? [`${topics} webhook topics missing (≥${WEBHOOK_STORE_SUSPECT_TOPICS}: the store was the suspect)`,
             w.storeCheck ? `Storefront check: ${w.storeCheck.verdict} at ${w.storeCheck.probedAt || "(no time)"}${w.storeCheck.reason ? ` — ${w.storeCheck.reason}` : ""}` : "Storefront: UP on the webhook probe",
             "Re-opened right before the send: only a storefront that is UP right then is registered"] : [];
        items.push({ adID: w.adID, issue: `${w.next.group} — ${w.next.why}`,
          evidence: [...ctx(a), `Band ${w.band} · gaps in walk order: ${w.ordered.map(o => `${o.group} (${o.kind})`).join(" › ") || "none"}`, ...fails, ...store,
            ...(w.next.approval === "single" ? [`MILVUS build — ${q.milvusFiredToday}/${q.milvusCap} used today`] : [])],
          request: w.next.action === "register_webhooks"
            ? `POST /portal-api/merchants/webhooks {advertiserIds:["${w.adID}"], operation:"register", webhookType:"All"}`
            : `POST /portal-api/merchants/retrigger-onboarding-step {advertiserId:"${w.adID}", stepKey:"${w.next.key}"}` });
      } else if (kind === "manual") {
        const rows = q.manual.filter(x => x.adID.toLowerCase() === a.toLowerCase());
        if (!rows.length) { notIn.push(a); continue; }
        for (const x of rows) {
          if (x.action === "refresh_chain") {
            const vectorindex = /^VectorIndex/.test(x.key);
            items.push({ adID: x.adID, issue: `${x.key} — ${x.why}`,
              evidence: [...ctx(a), `Band ${x.band}`,
                `${REFRESH_DAYS}-day refresh, only for a test that failed after one retrigger, in this order: Product Ingestion › Collection Ingestion › VectorIndex Product Index › VectorIndex Collection Index › Enrichment Pipeline › Test Trigger (portal tool page) — each VectorIndex index after its own ingestion; the collection pair only where the Onboarding tab or missing steps show it; one step per review`,
                "Re-read before the send: the Onboarding tab and the trigger ledger — sent only if this is still the chain's next step, the step before it completed after our send, and nothing failed",
                ...(vectorindex ? [`MILVUS build — ${q.milvusFiredToday}/${q.milvusCap} used today · ticked one by one, never by default`] : []),
                "The flow lock and the VectorIndex daily cap apply, and a 429 from the portal stops the batch — the hub's hourly / daily retrigger counters are not checked for Today cards",
                "After the send: the step is re-read; the next step is a NEW review, never sent automatically"],
              request: `POST /portal-api/merchants/retrigger-onboarding-step {advertiserId:"${x.adID}", stepKey:"${x.key}"}` });
            continue;
          }
          if (x.action === "enrich_skip_live") {
            items.push({ adID: x.adID, issue: `Enrichment (skip live check) — ${x.why}`,
              evidence: [...ctx(a), `Band ${x.band}`,
                isPendingState(x.state ?? "")
                  ? `Re-read before the send: Pending Analysis with only AdvertiserEnrichmentConfig left (Enrichment skipped: not_live), and no Enrichment retrigger (ours or in the Discussion) in the last ${REFRESH_DAYS} days. Once sent, the Waitlisted rule is asked at once`
                  : `Re-read before the send: the Onboarding tab must still show Stage 2 Not Live on a Shipped / Flighting merchant, with no Enrichment retrigger (ours or in the Discussion) in the last ${REFRESH_DAYS} days`,
                "Sent on the portal's own tool page: Advertiser IDs = this adID · Onboarding Step = Enrichment Pipeline · \"Non-MCP merchant (skip live check)\" ticked · RETRIGGER STEP. If the page is not exactly that form, nothing is clicked",
                "The portal's daily skip-live limit answers 429: the batch stops there",
                "After the send: still not Live → the Enrichment team — never a second retrigger"],
              request: `Onboarding Retrigger Step page — adID ${x.adID} · Enrichment Pipeline · skip live check ✓ · RETRIGGER STEP (the page's own request)` });
            continue;
          }
          if (x.action === "first_test") {
            items.push({ adID: x.adID, issue: `Run the first test — ${x.why}`,
              evidence: [...ctx(a), `Band ${x.band}`,
                "Every readiness signal is green and no test verdict is on record (Green - Test Not Run, tier 1)",
                "Re-read before the send: not Blocked / Bug Fixing, still no verdict, no test trigger from Today still waiting for its result",
                "Sent on the portal's Onboarding Trigger Tests page: Advertiser IDs = this adID, then its trigger button. If the page is not exactly that form, nothing is clicked",
                "After the send: PENDING RESULT until a newer test result is read — never escalated for waiting"],
              request: `Onboarding Trigger Tests page — adID ${x.adID} · trigger (the page's own request)` });
            continue;
          }
          if (x.action === "rerun_test") {
            items.push({ adID: x.adID, issue: `Trigger the test — ${x.why}`,
              evidence: [...ctx(a), `Band ${x.band}`,
                "Re-read before the send: the merchant must not be Blocked (any other state since 2026-12-17), with no test trigger from Today still waiting for its result",
                "Sent on the portal's Onboarding Trigger Tests page: Advertiser IDs = this adID, then its trigger button (no checkbox on that page). If the page is not exactly that form, nothing is clicked",
                "After the send: off this card until a newer test result is read; then the test verdict decides the next step"],
              request: `Onboarding Trigger Tests page — adID ${x.adID} · trigger (the page's own request)` });
            continue;
          }
          if (x.action === "ingest_reveal") {
            items.push({ adID: x.adID, issue: `${x.key} — ${x.why}`,
              evidence: [...ctx(a), `Band ${x.band}`,
                `Re-read before the send: the Onboarding tab (the index-trigger error must still be there and the merchant not Fully Onboarded) and the Product Ingestion history — sent only if none went out (hub or Discussion) in the last ${REFRESH_DAYS} days and it did not FAIL after a send; a 429 from the portal stops the batch`,
                "After the send: the latest onboarding status is shown — the real error, for a person to read; nothing else is sent"],
              request: `POST /portal-api/merchants/retrigger-onboarding-step {advertiserId:"${x.adID}", stepKey:"${x.key}"}` });
            continue;
          }
          if (x.action === "config_failed") {
            items.push({ adID: x.adID, issue: `${x.key} — ${x.why}`,
              evidence: [...ctx(a), `Band ${x.band}`,
                "Re-read before the send: the Onboarding tab (an advertiser config step must still be FAILED) and the trigger ledger + Discussion — sent only if CosmosDBOnboarding was never retriggered; a 429 from the portal stops the batch",
                "After the send: still FAILED → its owner (Who fixes the errors › Escalate) — never a second retrigger"],
              request: `POST /portal-api/merchants/retrigger-onboarding-step {advertiserId:"${x.adID}", stepKey:"${x.key}"}` });
            continue;
          }
          if (x.action === "password_safety") {
            items.push({ adID: x.adID, issue: `SafetyCheck — ${x.why}`,
              evidence: [...ctx(a), `Band ${x.band}`,
                "The storefront check found a password page — this merchant is NOT moved to Store Unavailable",
                `Re-read before the send: Readiness — sent only if no safety check (ours or the portal's) in the last ${PASSWORD_SAFETY_DAYS} days; a 429 stops the batch`,
                `After the send: the new safety verdict is shown; offered again in ${PASSWORD_SAFETY_DAYS} days`],
              request: `POST /portal-api/merchants/retrigger-safety-check {advertiserId:"${x.adID}"}` });
            continue;
          }
          items.push(x.action === "metadata_unclassified" || x.action === "enrich_stale" ? { adID: x.adID, issue: `${x.key} — ${x.why}`,
            evidence: [...ctx(a), `Band ${x.band}`,
              "Re-read before the send: the Onboarding tab and the trigger ledger — sent only if the step was never retriggered"
                + (x.action === "metadata_unclassified" ? " and an unclassified error is still there" : "") + "; a 429 from the portal stops the batch",
              x.action === "metadata_unclassified"
                ? "After the send: still unclassified → escalated to the platform owner (Shopify: Nada Kamel · WooCommerce: Richie Piyasirisilp) — never a second retrigger"
                : "After the send: Skipped, failed or not done → escalated to the Enrichment team — never a second retrigger"],
            request: `POST /portal-api/merchants/retrigger-onboarding-step {advertiserId:"${x.adID}", stepKey:"${x.key}"}` } : { adID: x.adID, issue: `${x.key} — ${x.why}`,
            evidence: [...ctx(a), `Band ${x.band}`,
              x.action === "rerun_safety_bos"
                ? `Re-read before the send: Readiness must still say ${(lastParsed && bosRerunVerdictMap(lastParsed).get(x.adID.toLowerCase())) ?? "SitescrapeFailed"} (the verdict on this card), the state must still be Blocked on Safety, and no safety check (ours or the portal's) in the last ${SAFETY_RERUN_DAYS_Q} days`
                : `Re-opened before the send: only a storefront that is UP right then gets Product Ingestion, and only if no Product Ingestion (ours or in the Discussion) went out in the last ${REFRESH_DAYS} days; a 429 from the portal stops the batch`,
              x.action === "rerun_safety_bos" ? `After the send: hidden for ${SAFETY_RERUN_DAYS_Q} days` : "After the send: the latest onboarding status is shown for a person to review — nothing else is sent"],
            request: x.action === "rerun_safety_bos"
              ? `POST /portal-api/merchants/retrigger-safety-check {advertiserId:"${x.adID}"}`
              : `POST /portal-api/merchants/retrigger-onboarding-step {advertiserId:"${x.adID}", stepKey:"${x.key}"}` });
        }
      } else if (kind === "move") {
        const m = q.move.find(x => x.adID.toLowerCase() === a.toLowerCase() && x.target === body.target && x.source === body.source);
        if (!m) { notIn.push(a); continue; }
        items.push({ adID: m.adID, issue: m.why,
          evidence: [...ctx(a), `Recommended by: ${m.source}${m.confirm ? " — CONFIRM FIRST" : ""}`, `Comment that will be written: ${String(body.reason ?? m.reason)}`],
          request: `POST /portal-api/bulk-status-change {advertiser_ids:["${m.adID}"], status:"${m.target}", comment:"…"} — moves ${m.from || "(blank)"} → ${m.target}` });
      } else if (kind === "pre_upload") {
        const r = q.preOnboarding.find(x => x.adID.toLowerCase() === a.toLowerCase());
        if (!r) { notIn.push(a); continue; }
        items.push({ adID: r.adID, issue: r.why, evidence: [...ctx(a), r.confirmed ? "Cause confirmed" : "Cause UNCONFIRMED — check before uploading"],
          request: "Upload as one line of a .txt (POST /portal-api/upload_dataset) — nothing runs until ▶ Submit, a separate review" });
      } else if (kind === "rfm_send") {
        if (!q.readyForMerchant.some(x => x.toLowerCase() === a.toLowerCase())) { notIn.push(a); continue; }
        const k = a.toLowerCase();
        const last = snap?.rows.filter(x => x.adId === k).slice(-1)[0];
        const pv = snap?.previewed[k];
        const wl = snap?.waitlisted ? snap.waitlisted[k] : undefined;
        const led = snap?.ledger ? snap.ledger[k] : undefined;
        items.push({ adID: a, issue: "Ready for Merchant — send the off-waitlist email to the Analytics project admins",
          evidence: [...ctx(a),
            pv ? `Last preview OK at ${new Date(pv).toLocaleString()}${last?.recipients ? ` — recipients: ${last.recipients}` : ""}` : "NOT previewed — the send will be refused",
            ...(wl ? [`Analytics said "still waitlisted" at ${new Date(wl.at).toLocaleString()} — the send will be refused (held)`] : []),
            ...(led ? [`Already in the sent ledger: ${led.outcome} at ${led.at} — the send will be refused`] : [])],
          request: "Analytics /admin/ba/offwaitlist — Preview again, then Send Email for this one adID" });
      } else if (kind === "script_send") {
        const n = q.notices.find(x => x.card === "script_email" && x.adID.toLowerCase() === a.toLowerCase());
        if (!n) { notIn.push(a); continue; }
        let unk: string | undefined;
        try { unk = loadScriptUnknown()[a.toLowerCase()]?.at; } catch { unk = "unreadable"; }
        items.push({ adID: n.adID, issue: "IsJSEnabled is false — send the Script Email (enable JS / install the script) to the Analytics project admins",
          evidence: [...ctx(a), n.text,
            "Re-read before the send: the list row must still say IsJSEnabled = false and the same state; the Script ledger and the UNKNOWN list must have nothing for it",
            "On Analytics's Script email page for this one adID: only if the page shows exactly this one candidate row and no 'already sent' / 'no project' banner; only this row is ticked",
            "SENT only when Analytics lists it under 'Sent script emails' (or, re-opened, says 'already sent for' it). In 'send failures' ⇒ FAILED with Analytics's reason. Otherwise UNKNOWN — never re-sent by the hub",
            ...(unk ? [`An earlier send is UNKNOWN (${unk}) — this one will be refused`] : [])],
          request: `${scriptUrlFor(n.adID)} — tick this row, then "Send Script Email" (Include images left as Analytics sets it)` });
      }
    }
    return { items, notIn };
  }
  /** PR H: what the tools cannot fix, over the loaded dataset + this session's sends and DONE checks. */
  function fqEscalationCandidates() {
    if (!lastParsed) return [];
    const q = buildFixQueue(lastParsed, piResults);
    const inQueue = new Set(dedupeByAdId(lastParsed.allRows, lastParsed.adIdKey).map(r => cellVal(r, lastParsed!.adIdKey)));
    // Stale enrichment is retriggered once first (ops, 2026-12-15): not escalated while its retrigger card stands.
    // Not Live on Shipped / Flighting (2026-12-16): the skip-live-check retrigger card comes first too.
    const staleFirst = new Set(q.manual.filter(m => m.action === "enrich_stale" || m.action === "enrich_skip_live").map(m => m.adID.toLowerCase()));
    // An unclassified error gets its one Metadata Update first: the walk's "failed — a human" stop waits for it.
    const metaFirst = new Set(q.manual.filter(m => m.action === "metadata_unclassified").map(m => m.adID.toLowerCase()));
    // OUR failure is escalated now (2026-12-16): the Metadata Update waits only for an unclassified one.
    const oursFailed = new Set(q.walk.filter(w => w.failed?.side === "ours").map(w => w.adID.toLowerCase()));
    return escalationCandidates({
      walk: q.walk.map(w => ({ adID: w.adID, platform: w.platform, stop: w.stop ?? null, outside: w.outside, ...(w.failed ? { failed: w.failed } : {}) })),
      fired: fqRun?.rows,
      enrichment: (piResults ?? []).filter(r => inQueue.has(r.adID)).map(r => ({ r, c: enrichSkipCheck(r) }))
        .filter(x => x.c.verdict === "STAGE FAILED")
        .map(x => ({ adID: x.r.adID, platform: platformOf(x.r.adID), verdict: x.c.verdict as string, why: x.c.why }))
        // Enrichment Stage 2 on a Live merchant, Failed, or stale (enrichS2Route) — same owner, deduped per merchant.
        .concat(piResults ? enrichS2Escalations(lastParsed, piResults).filter(e => inQueue.has(e.adID)) : [])
        .filter(e => !staleFirst.has(e.adID.toLowerCase())),
      done: fqDone,
      analytics: q.notices.filter(n => n.card === "no_clarity").map(n => ({ adID: n.adID, platform: platformOf(n.adID), why: n.text })),
      jsUnknown: q.notices.filter(n => n.card === "jsu_escalate").map(n => ({ adID: n.adID, platform: platformOf(n.adID), why: n.text })),
      afterRetry: q.afterRetry,
    }).filter(c => !(c.kind === "step_failed" && metaFirst.has(c.adID.toLowerCase()) && !oursFailed.has(c.adID.toLowerCase())));
  }
  /** End a chain, with a line on its log. */
  function fqChainEnd(c: Chain, status: Chain["status"], why: string, human: boolean): void {
    c.status = status; c.why = why; c.human = human || undefined;
    if (status !== "running" && status !== "waiting") c.endedAt ??= new Date().toISOString();
    fqChainNote(c, status === "done" ? "done" : status === "expired" ? "expired" : "stopped", why);
  }
  /** The tool key for a step name the Onboarding tab shows ("Product Ingestion" → ProductIngestion), when the walk knows it. */
  function keyOfStep(step: string): string | undefined {
    const canon = (x: string) => x.toLowerCase().replace(/[^a-z0-9]/g, "");
    return WALK_ORDER.find(s => s.names.some(n => canon(n) === canon(step)))?.key;
  }
  /** One line on the chain (shown on Today) and in the chain log on disk (2026-12-16: "keep a log of what you did"). */
  function fqChainNote(c: Chain, kind: ChainLogEntry["kind"], text: string, step?: string, at = new Date().toISOString()): void {
    const label = step ? `${CHAIN_LABEL[step] ?? step}: ` : "";
    c.log.push({ at, text: `${kind.toUpperCase().replace("_", " ")}: ${label}${text}` });
    if (!appendChainLog({ at, adID: c.adID, kind, ...(step ? { step } : {}), text }))
      log(`Step chain log NOT written for ${c.adID} (${kind})`, "err");
  }
  /**
   * A finished chain (2026-12-16, ops: "auto move to Waitlisted if every work is done"): the Waitlisted rule is asked on
   * the fresh read, webhooks re-read, and only a Pending Analysis merchant it passes is moved — the same bulk-status-change
   * request as the Today card, its state re-read right before, then re-checked. The chain's approval card said so.
   */
  async function fqChainWaitlist(c: Chain, r: PiRow, deps: FireDeps, page: unknown, result: ParsedResult, pi: PiRow[]): Promise<void> {
    await fqWaitlistMove(c.adID, r, deps, page, result, pi, (k, t) => fqChainNote(c, k, t), `After the step chain for ${c.adID}`);
  }
  /**
   * The Waitlisted move for one merchant — shared by a finished chain and by a one-step Enrichment send on Pending
   * Analysis (ops, 2026-12-16 21:54: "Enrichment trigger card and move them to Waitlisted"). Every line goes to `note`.
   */
  async function fqWaitlistMove(adID: string, r: PiRow, deps: FireDeps, page: unknown, result: ParsedResult, pi: PiRow[],
    note: (kind: "moved" | "not_moved", text: string) => void, runNote: string): Promise<void> {
    const state = deps.stateOf?.(adID) ?? "";
    if (!isWaitlistFrom(state)) { note("not_moved", `${state || "state unread"} is not Pending Analysis — no Waitlisted move`); return; }
    if (portalWritesOff()) { note("not_moved", "Portal writes are off — not moved"); return; }
    const row = dedupeByAdId(result.allRows, result.adIdKey).find(x => cellVal(x, result.adIdKey).toLowerCase() === adID.toLowerCase());
    if (!row) { note("not_moved", "Not in the loaded dataset — not moved"); return; }
    const d = waitlistFor(result, row, state, r, walkFleetWide(pi), retriggerHistory());
    if (!d.move) { note("not_moved", `Waitlisted rule not met: ${d.why}`); return; }
    const day = localDay();
    const run: FqMoveRun = { id: `mv-${Date.now()}`, at: new Date().toISOString(), target: WAITLIST_TARGET, source: d.source,
      reason: waitlistReason(d.source, day), running: true, verifying: false, verifyAt: "", rows: [], note: runNote, dataset: currentPullKey() };
    fqMoves = [run, ...fqMoves].slice(0, 20);
    try {
      run.rows = await fireMoveBatch({ target: run.target, source: run.source, reason: run.reason, items: [{ adID, from: state }] },
        fqMoveDeps(page, (t, cl) => log(t, cl ?? "info")));
    } catch (e) { run.note = String(e).split("\n")[0]; }
    finally { run.running = false; }
    const x = run.rows[0];
    if (x?.outcome === "sent") {
      note("moved", `${state} → ${WAITLIST_TARGET} — ${x.why} (${d.why})`);
      run.verifyAt = new Date(Date.now() + MOVE_VERIFY_AFTER_SEC * 1000).toISOString();
      setTimeout(async () => {
        if (run.verifying) return;
        run.verifying = true; fqChanged();
        try { const s2 = await connectPortal(); if (s2.page) await verifyMoves(run.rows, fqMoveDeps(s2.page, log)); else run.note = `Verify: ${s2.fatal}`; }
        finally {
          run.verifying = false;
          const v = run.rows[0];
          note(v?.verify?.verdict === "moved" ? "moved" : "not_moved", `Re-check: ${v?.verify ? `${v.verify.verdict.replace("_", " ")} — state now ${v.verify.state || "unread"}` : "not read"}`);
          fqChanged();
        }
      }, MOVE_VERIFY_AFTER_SEC * 1000);
    } else note("not_moved", x ? `${x.outcome}: ${x.why}` : `Move not sent — ${run.note || "no answer"}`);
  }
  /** The earliest due time among running chains — what the card shows as the next re-check. */
  function fqChainNextDue(): string {
    const due = fqChains.filter(chainActive).map(c => c.nextCheckAt ?? new Date().toISOString()).sort();
    return due[0] ?? "";
  }
  /**
   * A heartbeat every CHAIN_HEARTBEAT_SEC: it re-reads only the chains that are due (fix-chain.ts chainNextCheckAt) —
   * soon after a step is sent, so the next step goes as soon as a read shows it done (2026-12-16, ops).
   */
  function fqChainSchedule(): void {
    if (fqChainTimer) return;
    fqChainTimer = setInterval(() => {
      if (!fqChains.some(c => chainDue(c))) return;
      fqChainTick().catch(e => log(`Step chain re-check failed: ${String(e).split("\n")[0]}`, "err"));
    }, CHAIN_HEARTBEAT_SEC * 1000);
  }
  function fqChainUnschedule(): void {
    if (fqChainTimer) { clearInterval(fqChainTimer); fqChainTimer = null; }
  }
  /**
   * One re-check of the chains that are due (all running ones when `force`): a FRESH read per merchant, chainDecide,
   * and at most one step each — sent through fireWalk, so every gate of a walk send applies. At most
   * CHAIN_READS_PER_CHECK merchants per check, the longest-due first. A 429 (send or read) ends this check and backs
   * every running chain off to at least CHAIN_FAST_MAX_SEC.
   */
  async function fqChainTick(force = false): Promise<void> {
    if (fqChainTicking) return;
    const active = fqChains.filter(chainActive);
    if (!active.length) { fqChainUnschedule(); return; }
    const busy = fqBusy();
    if (busy) {
      // One line per new reason — the heartbeat tries again in CHAIN_HEARTBEAT_SEC.
      if (fqChainSkipWhy !== busy) log(`Step chain: re-check waits (${busy}) — tried again when it is free`, "info");
      fqChainSkipWhy = busy; return;
    }
    fqChainSkipWhy = "";
    const due = (force ? active : active.filter(c => chainDue(c)))
      .sort((a, b) => (a.nextCheckAt ?? "").localeCompare(b.nextCheckAt ?? "")).slice(0, CHAIN_READS_PER_CHECK);
    if (!due.length) { fqChainSchedule(); return; }
    const target = lastParsed, pi = piResults;
    if (!target || !pi) { for (const c of active) fqChainEnd(c, "stopped", "The dataset or index run was unloaded — approve again", false); fqChanged(); return; }
    fqChainTicking = true; piCancelFlag = false; fqChanged();
    try {
      const s = await connectPortal();
      if (!s.page) { log(`Step chain: ${s.fatal} — tried again at the next re-check`, "err"); for (const c of due) chainAfterCheck(c, false); return; }
      const backoffAll = () => { const t = new Date(); for (const x of fqChains.filter(chainActive)) chainAfterCheck(x, false, t, true); };
      let stopAll = false;
      const checkOne = async (c: Chain): Promise<void> => {
        if (piCancelFlag || stopAll) return;
        const now = new Date();
        c.lastCheck = now.toISOString();
        let sent = false;
        const deps0 = fqDeps(s.page, target, pi, c.priorities, (t, cl) => log(t, cl ?? "info"), () => piCancelFlag);
        // D (2026-12-29): the chain's own read (seconds old) stands in for the send's re-read ONCE; a later send in the burst reads again.
        let chainRead: { json: unknown } | null = null;
        const deps: FireDeps = { ...deps0, readSummary: async (a: string) => {
          if (chainRead && a.toLowerCase() === c.adID.toLowerCase()) { const j = chainRead.json; chainRead = null; return j; }
          return deps0.readSummary(a);
        } };
        const r = deps.rowFor(c.adID);
        if (!r) { fqChainEnd(c, "stopped", "Not in the loaded index run any more — approve again after a new run", false); return; }
        const ans = deps.readSummaryAnswer ? await deps.readSummaryAnswer(c.adID).catch(() => ({ status: 0, json: null as unknown })) : { status: 0, json: null as unknown };
        if (ans.status === 429) {
          fqChainNote(c, "wait", "The onboarding-summary read answered 429 — every chain backs off");
          log(`Step chain: 429 on a read — this re-check stopped`, "err");
          stopAll = true; backoffAll(); return;
        }
        const pa = payloadAnswer(ans.status, ans.json);
        applySummary(r, pa.kind === "readable" ? ans.json : null);
        if (pa.kind === "readable") chainRead = { json: ans.json };
        // Webhooks re-read too: a registration this chain sent shows on the live check, not on the index run's answer.
        if (deps.readWebhooks && isShopify(c.adID)) {   // D: webhooks are Shopify-only — no read for any other store
          const w = (await deps.readWebhooks([c.adID]).catch(() => new Map<string, WebhookStatus>())).get(c.adID);
          if (w) { r.webhookVerdict = w.verdict; r.webhookDetail = w.detail; }
        }
        let fresh = deps.planFor(r);
        // Success is read, never assumed: each step this chain sent is logged COMPLETED once a fresh read shows it done.
        for (const k of chainNewlyDone(c, fresh)) {
          (c.confirmed ??= []).push(k);
          fqChainNote(c, "completed", "a fresh read shows it done — moving on", k, now.toISOString());
        }
        // Quick steps go back to back (QUICK_STEPS); any other send, wait or stop ends this merchant's check.
        for (let burst = 0; burst < CHAIN_QUICK_BURST; burst++) {
          const d = chainDecide(c, fresh, now);
          if (d.kind === "done") {
            // A second read before the end (ops, 2026-12-16 21:22): the Onboarding Summary Batch Check must agree.
            const bv = chainBatchVerdict(await fqBatchEntry(s.page, c.adID));
            if (bv.kind === "still_missing") {
              if (c.why !== bv.why) fqChainNote(c, "wait", bv.why);
              c.status = "waiting"; c.why = bv.why; chainAfterCheck(c, false, now); return;
            }
            fqChainNote(c, "checked", `Onboarding tab: nothing left to send · ${bv.why}`);
            fqChainEnd(c, "done", `${d.why} · ${bv.why}`, false);
            await fqChainWaitlist(c, r, deps, s.page, target, pi).catch(e => fqChainNote(c, "not_moved", `Move check failed: ${String(e).split("\n")[0]}`));
            return;
          }
          if (d.kind === "stop") {
            // A step FAILED after its trigger: the portal's own error text, on the hub and in the log, then Human review.
            const vf = d.human ? verifiedFailedSteps(r)[0] : undefined;
            if (vf) {
              const f = failedOf(r, vf.stepName);
              c.failed = { step: f.step, error: f.error || "the portal gave no error text", owner: f.label, key: keyOfStep(f.step) };
              fqChainNote(c, "failed", `${f.error || "the portal gave no error text"} (${f.label})`, keyOfStep(f.step), now.toISOString());
              fqChainEnd(c, "stopped", chainFailedWhy(f.step, f.error), true);
            } else fqChainEnd(c, "stopped", d.human ? `${d.why} — Human review` : d.why, d.human);
            return;
          }
          if (d.kind === "wait") {
            // One log line per new reason — a wait read again at every re-check is not news.
            if (c.why !== d.why) fqChainNote(c, "wait", d.why);
            // After quick steps went out in this check, the wait counts as progress (a fast re-read follows).
            c.status = "waiting"; c.why = d.why; chainAfterCheck(c, sent, now); return;
          }
          const item: FireItem = { adID: c.adID, key: d.next.key, action: d.next.action };
          // VectorIndex is NEVER sent by a chain (2026-12-17, ops: "Product Index / Collection Index need manual review"): the
          // chain stops right before it and the merchant goes to the VectorIndex card — its own approval, the daily cap.
          if (d.next.approval === "single" || /^vectorindex/i.test(item.key)) {
            fqChainNote(c, "wait", `${CHAIN_LABEL[item.key] ?? item.key} is next — a VectorIndex build is reviewed on its own card, never sent by a chain`, item.key);
            fqChainEnd(c, "stopped", `${CHAIN_LABEL[item.key] ?? item.key} needs its own review — on the VectorIndex card (one approval each, daily cap)`, false);
            return;
          }
          const [row] = await fireWalk([item], new Set(), deps);
          const label = CHAIN_LABEL[item.key] ?? item.key;
          if (row.outcome === "sent") {
            c.fired.push(item.key); c.status = "waiting"; sent = true;
            c.why = `Sent ${label} — the next step goes as soon as a re-read shows it done (first re-read in ${CHAIN_FAST_FIRST_SEC}s)`;
            fqChainNote(c, "sent", row.why || "sent", item.key, row.at);
            // A quick step is not waited on (ops, 2026-12-16 21:30): the next open step goes in this same check.
            if (QUICK_STEPS.has(item.key) && burst < CHAIN_QUICK_BURST - 1 && !piCancelFlag) {
              fresh = deps.planFor(r);
              c.why = `Sent ${label} — quick step, moving on to the next`;
              continue;
            }
          } else if (row.outcome === "throttled") {
            c.status = "waiting"; c.why = `${label}: the portal answered 429 — re-check stopped; tried again at the next one`;
            fqChainNote(c, "not_sent", `429 — ${row.why}`, item.key, row.at);
            log(`Step chain: 429 — this re-check stopped`, "err");
            stopAll = true; backoffAll(); return;
          } else if (row.outcome === "unread" || row.outcome === "skipped") {
            if (c.why !== `${label}: ${row.why}`) fqChainNote(c, "wait", `${row.outcome}: ${row.why}`, item.key, row.at);
            c.status = "waiting"; c.why = `${label}: ${row.why}`;
          } else if (row.outcome === "refused" && ALREADY_DONE_WHY_RE.test(row.why ?? "")) {
            // The send's own re-read found nothing left (2026-12-30): the chain is finished, not stopped — same end check as done.
            fqChainNote(c, "checked", `${label} not needed — the send-time re-read found nothing left to send`, item.key, row.at);
            const bv = chainBatchVerdict(await fqBatchEntry(s.page, c.adID));
            if (bv.kind === "still_missing") {
              if (c.why !== bv.why) fqChainNote(c, "wait", bv.why);
              c.status = "waiting"; c.why = bv.why; chainAfterCheck(c, sent, now); return;
            }
            fqChainEnd(c, "done", `Nothing in the order is missing or failed · ${bv.why}`, false);
            await fqChainWaitlist(c, r, deps, s.page, target, pi).catch(e => fqChainNote(c, "not_moved", `Move check failed: ${String(e).split("\n")[0]}`));
            return;
          } else {
            fqChainNote(c, "not_sent", `${row.outcome}: ${row.why}`, item.key, row.at);
            // refused by a gate, or the portal refused the request: a person reads it.
            fqChainEnd(c, "stopped", `${label} not sent — ${row.why}${row.outcome === "failed" ? " — Human review" : ""}`, row.outcome === "failed");
          }
          break;
        }
        if (chainActive(c)) chainAfterCheck(c, sent, now);
      };
      // C (2026-12-29, ops: "Step chain took long time"): up to CHAIN_PARALLEL merchants at once — each still read and gated
      // on its own; a 429 (read or send) stops the rest of this check and backs every chain off.
      await pool(due.length, CHAIN_PARALLEL, () => stopAll || piCancelFlag, i => checkOne(due[i]));
    } finally {
      fqChainTicking = false;
      fqChainSave();
      if (!fqChains.some(chainActive)) fqChainUnschedule(); else fqChainSchedule();
      fqChanged();
    }
  }
  /** This merchant's entry on the portal's Onboarding Summary Batch Check (the same read its tool page makes); null = unread. */
  async function fqBatchEntry(page: { request: { fetch: Function } }, adID: string): Promise<unknown | null> {
    if (demoOn()) return null;
    try {
      const r = await page.request.fetch(`${FQ_PORTAL_BASE.replace(/\/$/, "")}${BATCH_SUMMARIES_API_PATH}`, { method: "POST", headers: FQ_POST_HEADERS, data: JSON.stringify({ advertiser_ids: [adID] }), timeout: 60000 });
      if (r.status() < 200 || r.status() >= 300) return null;
      return batchEntries(JSON.parse(await r.text()), [adID]).get(adID.toLowerCase()) ?? null;
    } catch { return null; }
  }
  /** Keep the chains on disk, so a hub restart does not drop one mid-way (2026-12-16). */
  function fqChainSave(): void {
    if (!saveChains(fqChains)) log("Step chains NOT saved to disk — a restart would drop them", "err");
  }
  // A restart picks up the chains it was running: they are re-read and go on (an old day's approval ends at its first re-check).
  {
    const saved = loadChains<Chain>();
    if (saved.unreadable) log("Saved step chains could not be read — none resumed", "err");
    // Only TODAY's chains come back (2026-12-18): a restart after midnight must not bring yesterday's onto Today.
    const day = chainsForToday(saved.chains, chainActive);
    for (const c of day.endedActive) appendChainLog({ at: new Date().toISOString(), adID: c.adID, kind: "stopped",
      text: "Day reset — the hub restarted on a new day; a chain never carries yesterday's approval into a new day; re-approve today" });
    fqChains = day.keep;
    if (day.dropped) { fqChainSave(); log(`Step chains: ${day.dropped} from an earlier day left Today (${day.endedActive.length} were still running — stopped, in the chain log)`, "info"); }
    const live = fqChains.filter(chainActive).length;
    if (live) { log(`Step chain: ${live} chain(s) resumed after a restart`, "info"); fqChainSchedule(); }
  }

  // ── MIDNIGHT RESET (2026-12-17, ops: "each card should reset daily … reset on midnight") ──────────
  // Checked every minute: at the first tick of a new local day the finished work of yesterday leaves Today (it stays in
  // yesterday's day file), active chains END, and yesterday's pull stops driving the cards (staleLoadedDay). Work in
  // flight finishes and is cleared by a later tick. Never mid-send: a chain tick or a busy writer waits a minute.
  let fqDay = localDay();
  let fqRollPending = false;
  function fqMidnightCheck(): void {
    const today = localDay();
    if (today !== fqDay) { fqDay = today; fqRollPending = true; }
    if (!fqRollPending || fqChainTicking) return;
    const r = rollDay({ run: fqRun, runs: fqRunsPast, moves: fqMoves, preJobs: fqPreJobs, chains: fqChains,
      runBusy: x => !!(x.running || x.verifying), moveBusy: m => !!(m.running || m.verifying),
      preBusy: p => p.phase === "uploading" || p.phase === "submitting", chainActive });
    for (const c of r.chainsEnded) fqChainEnd(c, "stopped", "Day reset at midnight — a chain never carries yesterday's approval into a new day; re-approve today", false);
    fqRun = r.run; fqRunsPast = r.runs; fqMoves = r.moves; fqPreJobs = r.preJobs; fqChains = [];
    fqChainUnschedule();
    if (scriptRun && !scriptRun.running) scriptRun = null;
    fqRollPending = r.carried > 0;     // something still in flight: clear it on a later tick
    rawBroadcast("mcp", { type: "log", cls: "warn", text: `New day (${today}): Today reset — yesterday's sends, moves and re-checks are in yesterday's history`
      + (r.carried ? ` · ${r.carried} still in flight, cleared when it finishes` : "")
      + (staleLoadedDay(lastParsedAt) ? ` · the loaded pull is from ${staleLoadedDay(lastParsedAt)} — run today's pull` : "") });
    fqChanged();
  }
  setInterval(() => { try { fqMidnightCheck(); } catch (e) { console.error("midnight reset", e); } }, 60_000).unref();

  // ── The loaded run survives a restart (loaded-run.ts, 2026-12-18) ──
  // Saved when it CHANGED and nothing is running (a half-filled probe map or a pull in flight is never written);
  // restored once at start-up, today's only, rebuilt by the same categorize().
  let loadedSavedKey: unknown[] | null = null;
  const loadedKey = (): unknown[] => [lastParsed, loadedVersion, lastIndexEvent, piResults, piBlockedResults, piOutOfScopeResults, piBomResults,
    storefrontProbes, storefrontProbes?.size, safetyProbes, safetyProbes?.size, jsuProbes, jsuProbes?.size, bomWhProbes, bomWhProbes?.size, wsProbes, wsProbes?.size,
    partRun, partRun ? JSON.stringify([...partRun.state]) : ""];
  function persistLoadedRun(): void {
    if (!lastParsed || !loadedSource || piRunning || liveRunning || probeBusy()) return;
    const key = loadedKey();
    if (loadedSavedKey && key.length === loadedSavedKey.length && key.every((k, i) => k === loadedSavedKey![i])) return;
    const lp = lastParsed;
    const mine = <T>(m: T | null, f: ParsedResult | null): T | null => (f === lp ? m : null);
    const file: LoadedRunFile = {
      version: LOADED_RUN_VERSION, savedAt: isoNow(), day: localDayOf(lastParsedAt), datasetKey: lastDatasetKey, parsedAt: lastParsedAt,
      source: loadedSource.kind === "live"
        ? { kind: "live", rows: loadedSource.rows as Record<string, unknown>[], opts: loadedSource.opts as unknown as Record<string, unknown>, rosterMerge: lp.rosterMerge }
        : { kind: "upload", file: "loaded-run.upload.bin" },
      parsedEvent: lastParsedEvent, indexEvent: lastIndexEvent,
      pi: piResults, piBlocked: piBlockedResults, piOutOfScope: piOutOfScopeResults, piBom: mine(piBomResults, piBomFor),
      probes: {
        storefront: mapToEntries(mine(storefrontProbes, storefrontProbesFor)), safety: mapToEntries(mine(safetyProbes, safetyProbesFor)),
        jsu: mapToEntries(mine(jsuProbes, jsuProbesFor)), bomWh: mapToEntries(mine(bomWhProbes, bomWhProbesFor)), ws: mapToEntries(mine(wsProbes, wsProbesFor)),
      },
      ...(partRun && partRun.dataset === lastDatasetKey ? { parts: { dataset: partRun.dataset, parts: partRun.parts,
        raw: [...partRun.raw] as [number, Record<string, unknown>[]][], state: [...partRun.state], at: [...partRun.at], pi: partRun.pi } } : {}),
    };
    try {
      saveLoadedRun(file, loadedSource.kind === "upload" ? loadedSource.buf : null, undefined, redactSecrets);
      loadedSavedKey = key;
    } catch (e) { log(`The loaded run was NOT kept for a restart: ${errorText(e)}`, "warn"); loadedSavedKey = key; }
  }
  function restoreLoadedRun(): void {
    const a = loadLoadedRun();
    if (!a.ok) { if (a.why !== "no run kept on this PC") log(`Loaded run not restored: ${a.why}`, "info"); return; }
    const f = a.file;
    try {
      const result = f.source.kind === "live"
        ? categorize(f.source.rows as RawRow[], f.source.opts as unknown as Parameters<typeof categorize>[1])
        : parseAndCategorize(a.upload!);
      if (f.source.kind === "live" && f.source.rosterMerge) result.rosterMerge = f.source.rosterMerge as ParsedResult["rosterMerge"];
      // The label is display text that stateShownBy compares: a run kept before a label change would lose its own Blocked
      // sheets / Today lanes. Take today's label for its key (unknown key ⇒ the kept label stays).
      const lbl = LIVE_DATASETS[f.datasetKey]?.label; if (lbl) result.datasetLabel = lbl;
      lastParsed = result; lastParsedAt = f.parsedAt; lastDatasetKey = f.datasetKey;
      loadedSource = f.source.kind === "live" ? { kind: "live", rows: f.source.rows as RawRow[], opts: f.source.opts as unknown as Parameters<typeof categorize>[1] } : { kind: "upload", buf: a.upload! };
      lastParsedEvent = f.parsedEvent ?? { type: "parsed", stats: parsedStats(result), live: f.source.kind === "live", filename: result.filename };
      lastIndexEvent = f.indexEvent;
      piResults = f.pi as PiRow[] | null; piBlockedResults = f.piBlocked as PiRow[] | null; piOutOfScopeResults = f.piOutOfScope as PiRow[] | null;
      piBomResults = f.piBom as PiRow[] | null; piBomFor = f.piBom ? result : null;
      const back = (e: [string, unknown][] | null) => entriesToMap<StorefrontProbe>(e);
      storefrontProbes = back(f.probes.storefront); storefrontProbesFor = f.probes.storefront ? result : null;
      safetyProbes = back(f.probes.safety); safetyProbesFor = f.probes.safety ? result : null;
      jsuProbes = back(f.probes.jsu); jsuProbesFor = f.probes.jsu ? result : null;
      bomWhProbes = back(f.probes.bomWh); bomWhProbesFor = f.probes.bomWh ? result : null;
      wsProbes = back(f.probes.ws); wsProbesFor = f.probes.ws ? result : null;
      // A split pull comes back with its parts (2026-12-30): the next part merges with them, as before the restart.
      const sp = f.parts;
      partRun = sp && sp.dataset === f.datasetKey && Array.isArray(sp.raw)
        ? { dataset: sp.dataset, parts: sp.parts, raw: new Map(sp.raw as [number, RawRow[]][]), state: new Map(restoredPartState(sp.state)),
            at: new Map(sp.at), pi: (sp.pi ?? []) as PiRow[], lists: new Map() }
        : null;
      if (partRun) result.population = partPopulation(LIVE_DATASETS[f.datasetKey]?.population ?? result.population ?? "", partRun.parts, partRun.state, partRun.at);
      loadedRestored = `restored after a restart${partRun ? ` — parts ${[...partRun.state.keys()].sort().join(", ")} of ${partRun.parts}` : ""} — pulled ${new Date(f.parsedAt).toLocaleTimeString()}, kept ${f.savedAt.slice(11, 16)} UTC${f.pi ? " (with its index run)" : " (no index run yet)"}`;
      loadedSavedKey = loadedKey();
      log(`Loaded run ${loadedRestored}: ${f.datasetKey || "upload"} — ${result.allRows.length} merchants, in scope ${result.inScope.length}${f.pi ? `, ${f.pi.length} read by the index run` : ""}. Nothing was re-read from the portal.`, "ok");
    } catch (e) {
      log(`Loaded run not restored — it could not be rebuilt: ${errorText(e)}`, "warn");
      lastParsed = null; lastParsedAt = 0; lastDatasetKey = ""; loadedSource = null; piResults = null; lastIndexEvent = null; lastParsedEvent = null;
    }
  }
  // HUB_KEEP_RUN=off turns both off (the unit suites do: one hub's kept run must never load into another test's hub).
  if (autoFlagOn(process.env.HUB_KEEP_RUN)) {
    try { restoreLoadedRun(); } catch (e) { console.error("restore loaded run", e); }
    setInterval(() => { try { persistLoadedRun(); } catch (e) { console.error("keep loaded run", e); } }, 30_000).unref();
  }

  /** Every Fix Queue change: persist today's state, then tell the tab. */
  function fqChanged(): void {
    covCache = null; fqQueueCache = null;   // a send / re-check moves lanes (escalations, ledger) — coverage is recomputed
    loadedVersion++;   // a send re-reads PiRows in place — the kept run is written again (loaded-run.ts)
    try { saveFqState({ run: fqRun, runs: fqRunsPast, moves: fqMoves, preJobs: fqPreJobs }); }
    catch (e) { rawBroadcast("mcp", { type: "log", text: `Fix Queue state NOT saved: ${String(e).split("\n")[0]}`, cls: "err" }); }
    broadcast("mcp", { type: "fq_update" });
    fqPump();
  }
  /** A walk's automatic re-check is still due (or running): the next walk send waits, so its verdicts are not lost. */
  function walkVerifyPending(): boolean { return !!fqVerifyTimer || !!fqRun?.verifying; }
  let fqPumping = false;
  /** Starts the first queued send that can run now. Called whenever a writer frees up (fqChanged) and every 5 s. */
  function fqPump(): void {
    if (fqPumping || !fqJobs.length || fqBusy()) return;
    const j = fqJobs.find(x => x.kind !== "walk" || !walkVerifyPending());
    if (!j) return;
    fqPumping = true;
    try {
      fqJobs = fqJobs.filter(x => x !== j);
      log(`Send queue: starting ${j.label} (waited ${Math.round((Date.now() - Date.parse(j.queuedAt)) / 1000)}s) · ${fqJobs.length} still queued`, "info");
      try { j.start(j.id); } catch (e) { log(`Send queue: ${j.label} failed to start — ${String(e).split("\n")[0]}`, "err"); }
    } finally { fqPumping = false; }
    broadcast("mcp", { type: "fq_update" });
  }
  /** Queue an approved send; it starts now if the writer is free. Answers what the client is told. */
  function fqEnqueue(kind: FqJob["kind"], label: string, n: number, start: (jobId: string) => void): { started: boolean; queued: boolean; id: string; position: number } {
    const j: FqJob = { id: `job-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, kind, label, n, queuedAt: new Date().toISOString(), start };
    fqJobs.push(j);
    fqPump();
    const pos = fqJobs.indexOf(j);
    if (pos >= 0) log(`Send queue: ${label} queued (position ${pos + 1}) — starts when ${fqBusy() || "the last walk's re-check"} is done`, "info");
    broadcast("mcp", { type: "fq_update" });
    return { started: pos < 0, queued: pos >= 0, id: j.id, position: pos + 1 };
  }
  setInterval(() => fqPump(), 5000).unref();

  /** Sends one run-log line to the MCP tab (`cls` picks the colour). */
  function log(text: string, cls: "ok" | "err" | "info" | "warn" = "info"): void {
    broadcast("mcp", { type: "log", text, cls });
  }

  /** The snapshot folder of the LOADED population ("" = MCP root) — see withSnapshotNs. */
  const snapNs = (): string => lastParsed?.snapshotNs ?? "";
  /** Stamped on every day-over-day answer so the tab can say WHOSE yesterday it compared to. */
  const snapScope = () => ({
    snapshotNs: snapNs(),
    comparedPopulation: snapNs() ? (lastParsed?.datasetLabel || snapNs()) : "MCP daily roster",
  });

  /** Phase-1 (scope) stats payload — shared by /mcp/upload and /mcp/live. */
  const parsedStats = (result: ParsedResult) => {
    const e2ByGroup = enrichmentByGroup(
      { failed: result.enrichmentFailed, inProgress: result.enrichmentInProgress, missing: result.enrichmentMissing },
      result.statusKey);
    return {
    total:               result.allRows.length,
    outOfScope:          result.outOfScope.length,
    notEligible:         result.notEligible.length,
    safetyExcluded:      result.safetyExcluded.length,
    inScope:             result.inScope.length,
    e2Failed:            result.enrichmentFailed.length,
    e2InProgress:        result.enrichmentInProgress.length,
    e2Missing:           result.enrichmentMissing.length,
    e2ByGroup,
    // "Enrichment issues" = actionable only for LIVE (Shipped/Flighting) merchants —
    // enrichment does not run pre-ship (rollout 0%), so missing/failed in other states
    // is expected, not a problem. Whole-population failed/missing stay in e2Failed/e2Missing.
    enrichmentIssues:    e2ByGroup.shipped_flighting.failed + e2ByGroup.shipped_flighting.missing,
    brandVoiceMissing:   result.brandVoiceMissing.length,
    clientConfigMissing: result.clientConfigMissing.length,
    inScopeAdIds:        result.inScopeAdIds.length,
    // What the opt-in out-of-scope sweep would add — shown on the tick box so the cost is
    // known BEFORE the run, not discovered halfway through it.
    outOfScopeAdIds:     result.outOfScopeAdIds.length,
    reupload:            result.reupload,
    noSafetyColumn:      !result.safetyKey,
    };
  };

  /**
   * Start the live Product Index enrichment over the current in-scope adIDs.
   * Returns a sync status for the HTTP response; the run streams over SSE.
   * Shared by /mcp/index-run and /mcp/live (which chains into it).
   */
  // (Two stacked doc comments: the first describes the function, the second its `carry` param.)
  /**
   * `carry` (part runs): fetch ONLY `only`, then run every downstream computation over
   * `prior` + the new rows — so stats, sheets and the export describe all loaded parts.
   * `onSettled` fires once the merged rows are in `piResults`, before anything is broadcast.
   */
  // @param snapshotRoster   write the day-over-day roster snapshot (live pulls only)
  // @param probeOutOfScope  also index the carved-out MCP adIDs (opt-in, Merchant-Side Ingestion only)
  // @param probeStorefront  browser-confirm storefront-existence blockers (opt-in, §7d)
  // @param tuning           BULK_TUNING for big non-MCP pulls; undefined = MCP defaults
  // @returns an immediate HTTP status/body (409 already running · 400 nothing to do · 200 started);
  //          the run itself streams over SSE and ends with an "index_done" event.
  /** /mcp/bom-webhook-probe as a function (2026-12-17): the route and the automatic after-index sweep both start it. READ ONLY. */
  /**
   * After an index run: Webhook suspects → JS Unknown → Closed* Blocked on Safety, one after another. READ ONLY — each opens
   * storefronts in a browser and only fills the probe maps Today reads; every move / register stays a reviewed card.
   * A cancel, a busy hub or a new dataset ends the sweep; what was not checked stays NOT PROBED (UNKNOWN).
   */
  async function autoStorefrontSweep(target: ParsedResult, jsuDoneByIndex: boolean): Promise<void> {
    type Starter = () => ReturnType<typeof startBomWhProbe>;
    const starter: Record<AutoSweepStep, Starter> = { "Store suspects (webhooks · failed steps)": () => startBomWhProbe(target),
      "JS Unknown": () => startJsuProbe(target), "Closed* Blocked on Safety": () => startSafetyProbe(target) };
    const steps: [string, Starter][] = autoSweepSteps(!!(jsuDoneByIndex && jsuProbesFor === target && jsuProbes))
      .filter(n => n !== "Closed* Blocked on Safety" || blockedOnToday() || stateShownBy("Blocked on Safety", target.datasetLabel))   // only on its own pull (2026-12-18)
      .map(n => [n, starter[n]]);
    autoProbe = { running: true, step: "", done: [], startedAt: isoNow() };
    broadcast("mcp", { type: "auto_probe", ...autoProbe });
    log(`Automatic storefront checks after the index run: ${steps.map(x => x[0]).join(" → ")} (read only; FIX_QUEUE_AUTO_PROBE=off turns this off)`, "info");
    try {
      for (const [name, start] of steps) {
        if (lastParsed !== target) { log("Automatic storefront checks stopped — another dataset was loaded", "warn"); break; }
        autoProbe.step = name; broadcast("mcp", { type: "auto_probe", ...autoProbe });
        const r = start();
        if (r.status !== 200) { log(`Automatic storefront checks stopped at ${name}: ${String(r.body.error ?? r.status)}`, "warn"); break; }
        if (r.done) await r.done;
        // What each check FOUND, not just how many it opened (2026-12-18 UX review: "N checked" said nothing).
        const found = name === "JS Unknown" ? jsuProbes : name.startsWith("Store suspects") ? bomWhProbes : safetyProbes;
        autoProbe.done.push(`${name}: ${r.body.started ? probeTally(found ? [...found.values()].map(p => p.verdict) : null, Number(r.body.targets) || 0) : "nothing to check"}`);
        if (piCancelFlag) { log(`Automatic storefront checks cancelled after ${name}`, "warn"); break; }
      }
    } finally {
      autoProbe.running = false; autoProbe.step = "";
      broadcast("mcp", { type: "auto_probe", ...autoProbe });
      covCache = null; fqQueueCache = null; broadcast("mcp", { type: "fq_update" });
    }
  }

  /** The DONE check (⑤) as a function — the route and the automatic check after a clearing re-check (2026-12-17). READ ONLY. */
  function startDoneCheck(ids: string[], batch: boolean, why = ""): { status: number; body: Record<string, unknown> } {
    if (!lastParsed) return { status: 400, body: { error: "Load a dataset first" } };
    { const busy = fqBusy(); if (busy) return { status: 409, body: { error: busy } }; }
    const { adIdKey, cosmosKey } = lastParsed;
    const rowBy = new Map(dedupeByAdId(lastParsed.allRows, adIdKey).map(r => [cellVal(r, adIdKey).toLowerCase(), r]));
    if (why) log(`DONE check ${why}`, "info");
      fqDoneBusy = true;
      void (async () => {
        try {
          const s = await connectPortal();
          if (!s.page) { log(`DONE check: ${s.fatal}`, "err"); lastCheck = checkEnd(checkStart("done_check", ids.length), false, `not run — ${s.fatal}`, failureAction(String(s.fatal))); return; }
          const page = s.page, BASE = FQ_PORTAL_BASE.replace(/\/$/, "");
          const getJson = async (url: string): Promise<unknown | null> => {
            try { const r = await page.request.fetch(url, { timeout: 20000 }); if (r.status() !== 200) return null; return JSON.parse(await r.text()); } catch { return null; }
          };
          const deps: DoneDeps = {
            readReadiness: async a => (await getJson(`${BASE}/portal-api/merchants/readiness?advertiserId=${encodeURIComponent(a)}`)) as Record<string, unknown> | null,
            readSummary: a => getJson(`${BASE}/portal-api/merchants/onboarding-summary?advertiserId=${encodeURIComponent(a)}`),
            readBatch: !batch ? undefined : async list => {
              const r = await page.request.fetch(`${BASE}${BATCH_SUMMARIES_API_PATH}`, { method: "POST", headers: FQ_POST_HEADERS, data: JSON.stringify({ advertiser_ids: list }), timeout: 60000 });
              if (r.status() < 200 || r.status() >= 300) return null;
              try { return JSON.parse(await r.text()); } catch { return null; }
            },
            readWebhooks: list => fetchWebhookStatuses(page, list, { isCancelled: () => false, log }),
            readDiscussionUsers: async a => {
              try {
                const r = await page.request.fetch(`${BASE}/portal-api/merchants/discussion?advertiserId=${encodeURIComponent(a)}`, { timeout: 15000 });
                if (r.status() === 404) return [];   // no Discussion = read, empty (the scraper's rule)
                if (r.status() !== 200) return null;
                const items = JSON.parse(await r.text());
                return Array.isArray(items) ? items.map((i: { user?: unknown }) => String(i?.user ?? "")) : null;
              } catch { return null; }
            },
            platformOf: a => platformOf(a),
            safetyOverrideFound: a => { const row = rowBy.get(a.toLowerCase()); return !!row && !!cosmosKey && safetyOverrideOf(cellVal(row, cosmosKey)).state === "found"; },
          };
          log(`DONE check: ${ids.length} merchant(s) — Readiness · Onboarding · ${!batch ? "no batch" : "batch check"} · Discussion (read-only)`, "info");
          lastCheck = checkStart("done_check", ids.length);
          const rows = await runDoneChecks(ids, deps);
          const keep = new Map(fqDone.map(d => [d.adID.toLowerCase(), d]));
          for (const r of rows) keep.set(r.adID.toLowerCase(), r);
          fqDone = [...keep.values()].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 500);
          const n = (v: string) => rows.filter(r => r.check.verdict === v).length;
          const doneLine = `${n("DONE")} DONE · ${n("NOT DONE")} NOT DONE · ${n("DISPUTED")} DISPUTED · ${n("UNKNOWN")} UNKNOWN · ${rows.filter(r => r.check.baUpgrade === "MCP to BA Upgraded").length} MCP to BA Upgraded`;
          log(`DONE check: ${doneLine}`, "ok");
          if (lastCheck?.kind === "done_check") lastCheck = checkEnd(lastCheck, true, doneLine, n("NOT DONE") ? "the gaps are named on each merchant (Today › Done check)" : "");
        } catch (e) {
          log(`DONE check failed: ${String(e).split("\n")[0]}`, "err");
          lastCheck = checkEnd(lastCheck?.kind === "done_check" ? lastCheck : checkStart("done_check", ids.length), false, `failed — ${errorText(e)}`, "nothing was changed; run it again");
        }
        finally { fqDoneBusy = false; broadcast("mcp", { type: "fq_update" }); }
      })();
      return { status: 200, body: { started: true, count: ids.length } };
  }

  /** After a walk re-check: the merchants it CLEARED get a DONE check by themselves (no batch check — quick; the card's
   *  DONE button runs the full one). Never ahead of a queued send: with one waiting it is skipped and says so. */
  /**
   * Re-read these merchants (2026-12-17, items 6 + 8). READ ONLY on the portal. The list row (state + IsJSEnabled,
   * applyListReread) and the per-merchant reads the index run makes (onboarding summary · Readiness · Discussion ·
   * webhooks) for just these adIDs; their index rows are replaced, everyone else's stay. No journal, no issue snapshot,
   * no roster: a re-read is not a run.
   */
  /** The automatic quick-step send's view for Today: the switch, the phase, and which merchants it covers. */
  function autoSendView(q: FixQueue) {
    const { items, more, byKey } = autoSendItems(q.walk);
    const { timer: _t, ...st } = fqAuto;
    return { ...st, mode: autoSendMode(), ids: q.walk.filter(isAutoSendRow).map(w => w.adID), byKey, labels: AUTO_SEND_LABEL,
      nextSend: items.length, more, max: AUTO_SEND_MAX, countdownSec: AUTO_SEND_COUNTDOWN_SEC };
  }
  /** After an index run: ON ⇒ a countdown (Start now / Skip on Today); OFF ⇒ nothing is scheduled — the card is reviewed by hand. */
  function scheduleAutoSend(target: ParsedResult): void {
    if (fqAuto.timer) { clearTimeout(fqAuto.timer); fqAuto.timer = undefined; }
    const mode = autoSendMode();
    if (mode !== "on") { fqAuto = { mode, phase: "idle", note: "OFF — the Quick steps card is reviewed and sent by hand" }; return; }
    const n = autoSendItems(buildFixQueue(target, piResults!).walk).items.length;
    if (!n) { fqAuto = { mode, phase: "idle", note: "nothing to send after this index run" }; return; }
    const at = new Date(Date.now() + AUTO_SEND_COUNTDOWN_SEC * 1000).toISOString();
    fqAuto = { mode, phase: "countdown", at, note: `${n} quick step(s) will be sent at ${at.slice(11, 16)} UTC unless you skip` };
    log(`Automatic quick-step send (FIX_QUEUE_AUTO_SEND=on): ${n} step(s) in ${AUTO_SEND_COUNTDOWN_SEC}s — Today › Quick steps: Start now / Skip`, "info");
    fqAuto.timer = setTimeout(() => { fqAuto.timer = undefined; if (lastParsed === target) autoSendNow("the countdown ended"); }, AUTO_SEND_COUNTDOWN_SEC * 1000);
    broadcast("mcp", { type: "fq_update" });
  }
  /** Send the quick steps now — the SAME walk send a reviewed card runs (fqWalkBegin), minus the person's hold. */
  function autoSendNow(why: string): { status: number; body: Record<string, unknown> } {
    if (fqAuto.timer) { clearTimeout(fqAuto.timer); fqAuto.timer = undefined; }
    const mode = autoSendMode(), lp = lastParsed, pi = piResults;
    const q = lp && pi ? buildFixQueue(lp, pi) : null;
    const { items } = q ? autoSendItems(q.walk) : { items: [] as FireItem[] };
    const no = autoSendGate({ mode, writesOff: portalWritesOff(), staleDay: lp ? staleLoadedDay(lastParsedAt) : null, indexed: !!pi, items: items.length })
      ?? fqSendGate("walk", items.map(i => i.adID));
    if (no) {
      fqAuto = { mode, phase: mode === "on" ? "blocked" : "idle", note: `not sent — ${no}` };
      log(`Automatic quick-step send not sent (${why}): ${no}`, "warn");
      broadcast("mcp", { type: "fq_update" });
      return { status: 409, body: { error: no } };
    }
    const begin = fqWalkBegin(true, items, [], DEFAULT_PRIORITIES, lp!, pi!);
    const job = fqEnqueue("walk", `automatic quick-step send of ${items.length}`, items.length, jobId => { begin(jobId); if (fqRun) fqRun.auto = true; });
    fqAuto = { mode, phase: "sending", at: isoNow(), note: `${items.length} quick step(s) — ${why}; each merchant re-read and re-decided before its send` };
    log(`Automatic quick-step send: ${items.length} step(s) — ${why} (FIX_QUEUE_AUTO_SEND=on)`, "info");
    broadcast("mcp", { type: "fq_update" });
    return { status: 200, body: { ...job, items: items.length } };
  }

  /**
   * ONE walk send (2026-12-18, extracted from POST /mcp/fix-queue/fire so the automatic quick-step send runs the SAME
   * path): re-read → re-decide (walkFireGate / guardrail) → POST → ledger → re-check. `isFire` false = "Re-check now".
   */
  function fqWalkBegin(isFire: boolean, items: FireItem[], milvusApproved: string[], priorities: number[], target: ParsedResult, pi: PiRow[]) {
    const pullKey = currentPullKey();   // taken when the send is approved, not when the queue reaches it
    return (jobId?: string) => {
      if (fqVerifyTimer) { clearTimeout(fqVerifyTimer); fqVerifyTimer = null; }
      if (isFire) {
        if (fqRun && fqRun.rows.length) fqRunsPast = [fqRun, ...fqRunsPast].slice(0, 30);   // its verdicts stay on Done today
        fqRun = { id: `fq-${Date.now()}`, startedAt: new Date().toISOString(), running: true, verifying: false, verifyAt: "", rows: [], note: "", jobId, dataset: pullKey };
      }
      else fqRun!.verifying = true;
      piCancelFlag = false; fqCancelFlag = false;
      const run = fqRun!;
      const doVerify = async () => {
        run.verifying = true; fqChanged();
        const s = await connectPortal();
        if (!s.page) { run.note = `Verify: ${s.fatal}`; run.verifying = false; fqChanged(); return; }
        try {
          await verifyFired(run.rows, fqDeps(s.page, target, pi, priorities, log, () => piCancelFlag));
          const v = (k: string) => run.rows.filter(x => x.verify?.verdict === k).length;
          log(`Fix Queue verify: ${v("cleared")} cleared · ${v("still_missing")} still missing · ${v("failed_now")} failed · ${v("no_action")} no action · ${v("pending_enrichment")} enrichment pending · ${v("unknown")} UNKNOWN`, "ok");
        } finally { run.verifying = false; fqChanged(); }
      };
      (async () => {
        try {
          if (!isFire) { await doVerify(); return; }
          const s = await connectPortal();
          if (!s.page) { run.note = String(s.fatal); log(`Fix Queue: ${s.fatal}`, "err"); return; }
          log(`Fix Queue: sending ${items.length} approved step(s) — each re-read and re-decided first`, "info");
          const fdeps = fqDeps(s.page, target, pi, priorities, (t, c) => { log(t, c ?? "info"); fqChanged(); }, () => piCancelFlag || fqCancelFlag);
          run.total = items.length;
          fdeps.onRow = row => { run.rows = [...run.rows, row]; fqChanged(); };   // each merchant shows as it is decided
          run.rows = await fireWalk(items, new Set(milvusApproved), fdeps);
          // Pending Analysis (ops, 2026-12-16 21:54): once its Enrichment is sent, the merchant goes to Waitlisted —
          // Enrichment is not waited on; the Waitlisted work checks its result later.
          for (const x of run.rows.filter(x => pendingEnrichSentToMove(x, fdeps.stateOf?.(x.adID) ?? ""))) {
            const note = (kind: "moved" | "not_moved", text: string) => {
              const at = new Date().toISOString();
              if (!appendChainLog({ at, adID: x.adID, kind, step: "Enrichment", text })) log(`Step chain log NOT written for ${x.adID} (${kind})`, "err");
              log(`Pending ${x.adID}: ${kind === "moved" ? "moved" : "not moved"} — ${text}`, kind === "moved" ? "ok" : "info");
            };
            const r = fdeps.rowFor(x.adID);
            if (!r) { note("not_moved", "Not in the loaded index run — not moved"); continue; }
            if (fdeps.readWebhooks) {
              const w = (await fdeps.readWebhooks([x.adID]).catch(() => new Map<string, WebhookStatus>())).get(x.adID);
              if (w) { r.webhookVerdict = w.verdict; r.webhookDetail = w.detail; }
            }
            await fqWaitlistMove(x.adID, r, fdeps, s.page, target, pi, note, `After the Enrichment trigger for ${x.adID}`)
              .catch(e => note("not_moved", `Move check failed: ${String(e).split("\n")[0]}`));
          }
          const sent = run.rows.filter(x => x.outcome === "sent").length;
          const reCheck = run.rows.filter(needsReCheck).length;
          // Re-check: a first read after VERIFY_FIRST_SEC; what is not final then is read again at VERIFY_AFTER_SEC.
          // The timer handle stays set THROUGH the read, so a queued walk never starts between the two (fqPump).
          const sentAt = Date.now();
          const schedule = (sec: number) => {
            run.verifyAt = new Date(Date.now() + sec * 1000).toISOString();
            fqVerifyTimer = setTimeout(async () => {
              if (!run.verifying) await doVerify().catch(() => {});
              const next = nextVerifyInSec(run.rows, (Date.now() - sentAt) / 1000);
              if (next !== null) { log(`Fix Queue: not final yet — read again in ${Math.round(next)}s`, "info"); schedule(next); }
              else {
                fqVerifyTimer = null; run.verifyAt = "";
                autoDoneCheck(run.rows);
              }
              fqChanged();
            }, sec * 1000);
          };
          if (reCheck) schedule(VERIFY_FIRST_SEC);
          log(`Fix Queue: ${sent} sent · ${run.rows.length - sent} not sent — verify ${sent ? `in ${VERIFY_FIRST_SEC}s (again at ${VERIFY_AFTER_SEC}s if not final)` : "not needed"}`, "ok");
        } catch (e) {
          run.note = String(e).split("\n")[0]; log(`Fix Queue failed: ${run.note}`, "err");
        } finally { run.running = false; fqChanged(); }
      })();
    };
  }
  let rereadRunning = false;
  function startReread(ids: string[]): { status: number; body: Record<string, unknown> } {
    if (!lastParsed) return { status: 400, body: { error: "Load a dataset first" } };
    if (!piResults) return { status: 400, body: { error: "No index run yet — run one first (a re-read replaces its rows)" } };
    if (rereadRunning || piRunning || liveRunning || probeBusy()) return { status: 409, body: { error: "A run, a storefront check or a re-read is in progress — try again when it ends" } };
    const target = lastParsed;
    const indexed = new Set([...(piResults ?? []), ...(piBomResults ?? [])].map(r => r.adID.toLowerCase()));
    const idx = ids.filter(a => indexed.has(a.toLowerCase()));
    rereadRunning = true;
    lastCheck = checkStart("reread", ids.length);
    log(`Re-reading ${ids.length} merchant(s): the list row (state · IsJSEnabled) and ${idx.length} merchant(s)' onboarding · Readiness · Discussion · webhooks — read only`, "info");
    void (async () => {
      const notes: RereadNote[] = [];
      try {
        const s = await connectPortal();
        const fresh = s.page ? await searchBrands(s.page, ids).catch(() => null) : null;
        if (!s.page) log(`Re-read: the list could not be read — ${s.fatal}`, "warn");
        if (lastParsed !== target) { log("Re-read stopped — another dataset was loaded", "warn"); return; }
        const list = applyListReread(target, ids, fresh);
        // Only the log lines: the page must not take this for an index run.
        const quiet: BroadcastFn = (ns, d) => { if ((d as { type?: string }).type === "log") broadcast(ns, d); };
        const got = idx.length ? await enrichProductIndex({ adIds: idx, broadcast: quiet, ns: "mcp", isCancelled: () => piCancelFlag, testStatusFor: new Set(idx) }) : { results: [] as PiRow[] };
        if (lastParsed !== target) { log("Re-read stopped — another dataset was loaded", "warn"); return; }
        if (got.fatal) log(`Re-read: the index rows were not re-read — ${got.fatal}`, "warn");
        else {
          if (piResults) piResults = mergeRereadRows(piResults, got.results);
          loadedVersion++;   // the list rows were written back in place too
          if (piBomResults && piBomFor === target) piBomResults = mergeRereadRows(piBomResults, got.results);
        }
        const freshIdx = new Set(got.fatal ? [] : got.results.map(r => r.adID.toLowerCase()));
        for (const l of list) notes.push({ ...l, index: freshIdx.has(l.adID.toLowerCase()) ? "onboarding · Readiness · Discussion · webhooks re-read"
          : indexed.has(l.adID.toLowerCase()) ? "index rows NOT re-read — UNKNOWN, kept as loaded" : "not in the index run — nothing to re-read" });
        for (const n of notes) log(`  ${n.adID}: ${n.list} · ${n.js} · ${n.index}`, "info");
        log(`Re-read done: ${notes.length} merchant(s) — Today rebuilt from the fresh reads`, "ok");
        const reIdx = notes.filter(x => /re-read$/.test(x.index)).length;
        lastCheck = checkEnd(lastCheck!, true, `${notes.length} merchant(s) — list row re-read; onboarding · Readiness · Discussion re-read for ${reIdx}${notes.length - reIdx ? ` · ${notes.length - reIdx} kept as loaded (UNKNOWN)` : ""}`,
          "Today is rebuilt from the fresh reads");
      } catch (e) {
        log(`Re-read failed: ${String(e).split("\n")[0]} — the loaded rows are unchanged where not re-read`, "err");
        lastCheck = checkEnd(lastCheck ?? checkStart("reread", ids.length), false, `failed — ${errorText(e)}`, "the loaded rows are unchanged; try again");
      } finally {
        if (lastCheck?.kind === "reread" && lastCheck.state === "running") lastCheck = checkEnd(lastCheck, false, "stopped — another dataset was loaded or the list could not be read", "re-read again on the new pull");
        rereadRunning = false;
        lastReread = { at: isoNow(), notes };
        covCache = null; fqQueueCache = null;
        broadcast("mcp", { type: "reread_done", notes });
        broadcast("mcp", { type: "fq_update" });
      }
    })();
    return { status: 200, body: { started: true, count: ids.length, indexed: idx.length } };
  }
  let lastReread: { at: string; notes: RereadNote[] } | null = null;

  function autoDoneCheck(rows: { adID: string; verify?: { verdict?: string } }[]): void {
    const t = autoDoneTargets(rows, fqJobs.length, AUTO_DONE_AFTER_VERIFY);
    if (!t.ids.length) { if (t.skip.includes("queue")) log(`DONE check after the re-check skipped — ${t.skip}`, "info"); return; }
    const r = startDoneCheck(t.ids, false, `after the re-check: ${t.ids.length} cleared merchant(s) — Readiness · Onboarding · Discussion (no batch check)`);
    if (r.status !== 200) log(`DONE check after the re-check not run: ${String(r.body.error ?? r.status)}`, "info");
  }

  /** The running storefront check's "N of M done" (2026-12-19: 35 min of "running" said nothing). */
  const checkProgress = (done: number): void => { if (lastCheck?.state === "running") lastCheck = { ...lastCheck, done }; };

  /**
   * The automatic storefront checks (Store suspects · JS Unknown · Closed* Blocked on Safety): a store checked in the last
   * STORE_CHECK_REUSE_DAYS (7) keeps its decided verdict and date and is not opened again (2026-12-29, probe-reuse.ts).
   * A check a person starts by ticking stores (Today's store check, the per-merchant re-check) always opens the store.
   */
  async function probeWithReuse(targets: { adID: string; url: string }[], what: string): Promise<Map<string, StorefrontProbe>> {
    const days = probeReuseDays(), cacheFile = joinPath(LOCAL_DATA_DIR, "store-check-cache.json");
    const cache = loadProbeCache(cacheFile);
    const { reused, toProbe } = splitByCache(targets, cache, days);
    if (reused.size) log(`${what}: ${reused.size} of ${targets.length} store(s) checked in the last ${days} d — verdict reused, not opened again; opening ${toProbe.length}`, "info");
    checkProgress(reused.size);
    const opened = await probeStorefronts(toProbe, { isCancelled: () => piCancelFlag, log, httpFirst: true, fast: true,
      onProgress: d => checkProgress(d + reused.size) });
    try { saveProbeCache(cacheFile, updateCache(loadProbeCache(cacheFile), opened, days)); }
    catch (e) { log(`Store-check cache not saved: ${errorText(e)}`, "warn"); }
    return new Map([...reused, ...opened]);
  }
  function startBomWhProbe(target: ParsedResult): { status: number; body: Record<string, unknown>; done?: Promise<void> } {
    if (probeBusy() || piRunning || liveRunning) return { status: 409, body: { error: "A run is already in progress" } };
      const targets = storeSuspectTargets(target, piResults);
      bomWhProbes = null; bomWhProbesFor = target;
      if (targets.length === 0) {
        bomWhProbes = new Map();
        return { status: 200, body: { started: false, probed: 0, note: "no store suspect in this dataset (Blocked on Merchant unregistered, 12+ topics missing, a 404 / token answer, or a failed step that says the shop may be gone)" } };
      }
      bomWhProbeRunning = true;
      piCancelFlag = false;
      const startedBody = { started: true, targets: targets.length };
      log(`Store suspects (webhooks · failed steps): probing ${targets.length} storefront(s) with a browser…`, "info");
      lastCheck = checkStart("store_suspects", targets.length);
      const done = (async () => {
        try {
          const got = await probeWithReuse(targets, "Store suspects");
          if (bomWhProbesFor === target) bomWhProbes = got;
          const n = (v: string) => [...got.values()].filter(p => p.verdict === v).length;
          lastCheck = checkEnd(lastCheck!, true, probeSummary(got, targets.length), n("INACCESSIBLE") ? "the DOWN ones are on Today as Store Unavailable moves (after your review)" : "");
          log(`Blocked on Merchant webhook probe: ${n("INACCESSIBLE")} DOWN (→ ② move to Store Unavailable) · ${n("ACCESSIBLE")} UP · ${n("REVIEW")} review`
            + (got.size < targets.length ? ` · ${targets.length - got.size} not probed (UNKNOWN)` : ""), "ok");
        } catch (e) {
          if (bomWhProbesFor === target) bomWhProbes = null;
          log(`Blocked on Merchant webhook probe failed: ${String(e).split("\n")[0]} — storefronts remain UNCONFIRMED`, "warn");
          lastCheck = checkEnd(lastCheck ?? checkStart("store_suspects", targets.length), false, `failed — ${errorText(e)}; storefronts stay UNCONFIRMED`, "run the check again");
        } finally {
          bomWhProbeRunning = false;
          broadcast("mcp", { type: "bom_webhook_probe_done" });
          covCache = null; fqQueueCache = null; broadcast("mcp", { type: "fq_update" });   // NEXT's Today reloads (2026-12-16)
        }
      })();
      return { status: 200, body: startedBody, done };
  }
  /** The webhook 404 / token stores with no storefront answer (webhookUncheckedTargets) — opened now, answers kept with the store checks. */
  async function checkWebhookUnchecked(target: ParsedResult): Promise<void> {
    if (probeBusy() || piRunning || liveRunning) return;
    const targets = webhookUncheckedTargets(target, piResults);
    if (!targets.length) return;
    wsProbeRunning = true;
    log(`Webhook 404 / token stores: opening ${targets.length} storefront(s) now — not waiting for the last part (read only)…`, "info");
    try {
      const got = await probeWithReuse(targets, "Webhook 404 / token");
      if (lastParsed === target) mergeStoreChecks(target, got);
      const n = (v: string) => [...got.values()].filter(p => p.verdict === v).length;
      log(`Webhook 404 / token stores: ${n("INACCESSIBLE")} DOWN (→ Store Unavailable move, after your review) · ${n("ACCESSIBLE")} UP · ${n("REVIEW")} unclear`
        + (got.size < targets.length ? ` · ${targets.length - got.size} not opened (UNKNOWN)` : ""), "ok");
    } catch (e) {
      log(`Webhook 404 / token store check failed: ${String(e).split("\n")[0]} — storefronts stay UNCONFIRMED`, "warn");
    } finally {
      wsProbeRunning = false;
      covCache = null; fqQueueCache = null; broadcast("mcp", { type: "fq_update" });
    }
  }
  /** /mcp/js-unknown-probe as a function (2026-12-17): the route and the automatic after-index sweep both start it. READ ONLY. */
  function startJsuProbe(target: ParsedResult): { status: number; body: Record<string, unknown>; done?: Promise<void> } {
    if (probeBusy() || piRunning || liveRunning) return { status: 409, body: { error: "A run is already in progress" } };
      const targets = jsUnknownProbeTargets(target, piResults);
      jsuProbes = null; jsuProbesFor = target;
      if (targets.length === 0) {
        jsuProbes = new Map();
        return { status: 200, body: { started: false, probed: 0, note: "no in-scope JS Unknown merchant in this dataset" } };
      }
      jsuProbeRunning = true;
      piCancelFlag = false;
      const startedBody = { started: true, targets: targets.length };
      log(`JS Unknown: probing ${targets.length} storefront(s) with a browser…`, "info");
      lastCheck = checkStart("js_unknown", targets.length);
      const done = (async () => {
        try {
          const got = await probeWithReuse(targets, "JS Unknown");
          if (jsuProbesFor === target) jsuProbes = got;
          const n = (v: string) => [...got.values()].filter(p => p.verdict === v).length;
          lastCheck = checkEnd(lastCheck!, true, probeSummary(got, targets.length), n("INACCESSIBLE") ? "the DOWN ones are on Today as Store Unavailable moves (after your review)" : "");
          log(`JS Unknown probe: ${n("INACCESSIBLE")} DOWN (move to Store Unavailable) · ${n("ACCESSIBLE")} UP · ${n("REVIEW")} review`
            + (got.size < targets.length ? ` · ${targets.length - got.size} not probed (UNKNOWN)` : ""), "ok");
        } catch (e) {
          if (jsuProbesFor === target) jsuProbes = null;
          log(`JS Unknown probe failed: ${String(e).split("\n")[0]} — storefronts remain UNCONFIRMED`, "warn");
          lastCheck = checkEnd(lastCheck ?? checkStart("js_unknown", targets.length), false, `failed — ${errorText(e)}; storefronts stay UNCONFIRMED`, "run the check again");
        } finally {
          jsuProbeRunning = false;
          broadcast("mcp", { type: "js_unknown_probe_done" });
          covCache = null; fqQueueCache = null; broadcast("mcp", { type: "fq_update" });   // NEXT's Today reloads (2026-12-16)
        }
      })();
      return { status: 200, body: startedBody, done };
  }
  /** /mcp/safety-probe as a function (2026-12-17): the route and the automatic after-index sweep both start it. READ ONLY. */
  function startSafetyProbe(target: ParsedResult): { status: number; body: Record<string, unknown>; done?: Promise<void> } {
    if (probeBusy() || piRunning || liveRunning) return { status: 409, body: { error: "A run is already in progress" } };
      const { closedTargets } = safetyBlockRows(target, null);
      // Not probed (null) until the sweep finishes — a half-run sweep is never read as a result.
      safetyProbes = null; safetyProbesFor = target;
      if (closedTargets.length === 0) {
        safetyProbes = new Map();
        return { status: 200, body: { started: false, probed: 0, note: "no Closed* Blocked on Safety merchant in this dataset" } };
      }
      safetyProbeRunning = true;
      piCancelFlag = false;
      const startedBody = { started: true, targets: closedTargets.length };
      log(`Blocked on Safety: probing ${closedTargets.length} Closed* storefront(s) with a browser…`, "info");
      lastCheck = checkStart("closed_safety", closedTargets.length);
      const done = (async () => {
        try {
          const got = await probeWithReuse(closedTargets, "Closed* Blocked on Safety");
          if (safetyProbesFor === target) safetyProbes = got;
          const n = (v: string) => [...got.values()].filter(p => p.verdict === v).length;
          lastCheck = checkEnd(lastCheck!, true, probeSummary(got, closedTargets.length), n("ACCESSIBLE") ? "a store found UP gets the safety re-run card on Today" : "");
          log(`Blocked on Safety probe: ${n("INACCESSIBLE")} down / password wall · ${n("ACCESSIBLE")} UP · ${n("REVIEW")} review`
            + (got.size < closedTargets.length ? ` · ${closedTargets.length - got.size} not probed (UNKNOWN)` : ""), "ok");
        } catch (e) {
          // UNKNOWN, not "nobody down": back to not-probed.
          if (safetyProbesFor === target) safetyProbes = null;
          log(`Blocked on Safety probe failed: ${String(e).split("\n")[0]} — Closed* storefronts remain UNCONFIRMED`, "warn");
          lastCheck = checkEnd(lastCheck ?? checkStart("closed_safety", closedTargets.length), false, `failed — ${errorText(e)}; Closed* storefronts stay UNCONFIRMED`, "run the check again");
        } finally {
          safetyProbeRunning = false;
          broadcast("mcp", { type: "safety_probe_done" });
          covCache = null; fqQueueCache = null; broadcast("mcp", { type: "fq_update" });   // NEXT's Today reloads (2026-12-16)
        }
      })();
      return { status: 200, body: startedBody, done };
  }

  function launchIndexRun(snapshotRoster = false, probeOutOfScope = false, probeStorefront = false, tuning?: FetchTuning,
                          carry?: { prior: PiRow[]; only: Set<string>; onSettled: (results: PiRow[], why: string) => void },
                          /** Lighter split run: write ONLY these states' MCP merchants into the daily roster. */
                          merge?: { states: string[]; mcpList: Roster }): { status: number; body: Record<string, unknown> } {
    // Guards: one index run at a time, and a dataset must be loaded first.
    if (piRunning)   return { status: 409, body: { error: "Index run already in progress" } };
    if (probeBusy()) return { status: 409, body: { error: "A storefront probe is in progress — wait for it, or cancel it" } };
    if (!lastParsed) return { status: 400, body: { error: "Upload or load a dataset first" } };
    const inScopeIdSet = new Set(lastParsed.inScopeAdIds);
    // `blockedOnMerchantAdIds` is always empty since 2026-09-11 — out of the main scope means
    // no row anywhere, so nothing extra is queried. The split below stays as a no-op guard.
    const blockedIds = lastParsed.blockedOnMerchantAdIds.filter(a => !inScopeIdSet.has(a));
    // OPT-IN out-of-scope probe (MCP rows only) — feeds the "Merchant-Side Ingestion" sheet
    // and NOTHING else. Off by default: it roughly doubles the run, and a merchant nobody is
    // working is not worth that on every pull. The results are split back out below so every
    // existing computation sees exactly the in-scope set it saw before this existed.
    const oosIds = probeOutOfScope
      ? lastParsed.outOfScopeAdIds.filter(a => !inScopeIdSet.has(a) && !blockedIds.includes(a))
      : [];
    // Blocked on Merchant + IsJSEnabled true (2026-12-09): read their onboarding payload and
    // Discussion for a block reason — `Blocked on Merchant - Action` only, split back out below.
    const taken = new Set([...lastParsed.inScopeAdIds, ...blockedIds, ...oosIds]);
    // + Blocked on Safety · SkipNoProducts: the ingestion result confirms (or refutes) an empty
    // catalogue. Most of both are in scope now (2026-12-09) and indexed anyway; only the rest
    // (a side-slice pull, a not-Eligible row) is read extra and carved out again below.
    const sideAll = new Set(blockedSideReadIds(lastParsed));
    const bomIds = [...sideAll].filter(a => !taken.has(a));
    if (bomIds.length) log(`Blocked states: ${bomIds.length} out-of-scope merchant(s) (Blocked on Merchant + JS enabled · Blocked on Safety + SkipNoProducts) — reading their onboarding payload + Discussion for the two '… - Action' sheets only.`, "info");
    const adIds = [...lastParsed.inScopeAdIds, ...blockedIds, ...oosIds, ...bomIds].filter(a => !carry || carry.only.has(a));
    if (adIds.length === 0) return { status: 400, body: { error: carry ? "No in-scope adIDs in this part" : "No in-scope adIDs to check" } };

    piRunning    = true;
    piCancelFlag = false;
    if (!liveRunning) runStartedAt = Date.now();   // a live load chained into this keeps its own start

    // ALL in-scope adIDs (all states, all platforms) get a discussion fetch for the
    // test outcome — State Readiness now covers every merchant, not just Shopify.
    // Blocked-on-Merchant adIDs are added for the Test Failed sheet.
    const testAdIds = new Set(
      lastParsed.inScope
        .map(r => cellVal(r, lastParsed!.adIdKey))
        .filter(Boolean),
    );
    for (const b of blockedIds) testAdIds.add(b);
    // The Discussion read is gated on this set — the block reason lives there.
    for (const b of bomIds) testAdIds.add(b);
    const parsedAtLaunch = lastParsed;

    // Per-merchant onboarding-summary + readiness + Discussion reads (product-index.ts), pooled.
    enrichProductIndex({
      adIds,
      broadcast,
      ns: "mcp",
      isCancelled: () => piCancelFlag,
      testStatusFor: testAdIds,
      tuning,
    })
      // `async` since 2026-09-24: the opt-in storefront probe awaits a browser sweep here.
      // The chained `.catch`/`.finally` below still apply — and `piRunning` now correctly
      // stays true until the probe finishes, rather than clearing while it is still going.
      .then(async ({ results: fetched, fatal }) => {
        // Part run: the merchants of the parts already loaded ride along unchanged.
        const allResults = carry ? [...carry.prior.filter(r => !carry.only.has(r.adID)), ...fetched] : fetched;
        // Split the Blocked-on-Merchant rows back out BEFORE anything reads them. Every
        // downstream computation (summarize, enrichment buckets, State Readiness, roster)
        // must see exactly the in-scope set it saw before this feature existed.
        const blockedSet = new Set(blockedIds);
        const oosSet     = new Set(oosIds);
        const bomSet     = new Set(bomIds);
        const carvedOut  = (r: PiRow) => blockedSet.has(r.adID) || oosSet.has(r.adID) || bomSet.has(r.adID);
        const results = blockedSet.size === 0 && oosSet.size === 0 && bomSet.size === 0 ? allResults : allResults.filter(r => !carvedOut(r));
        // A part run reads only this part's slice: earlier parts' Blocked on Merchant rows are
        // kept when the dataset is unchanged, never mixed across datasets.
        const priorBom = carry && piBomFor === parsedAtLaunch ? (piBomResults ?? []).filter(r => !carry.only.has(r.adID)) : [];
        // Every side-read merchant's PiRow — the carved-out ones AND the in-scope ones the run read anyway.
        const seenSide = new Set<string>();
        // + every Blocked on Merchant merchant the run read (any IsJSEnabled, 2026-12-10): a block
        // reason in the onboarding payload outranks a blank JS flag (anchor bd5044).
        const bomAll = new Set(dedupeByAdId(parsedAtLaunch.allRows, parsedAtLaunch.adIdKey)
          .filter(r => isBlockedOnMerchant(cellVal(r, parsedAtLaunch.statusKey))).map(r => cellVal(r, parsedAtLaunch.adIdKey)));
        piBomResults = [...allResults.filter(r => sideAll.has(r.adID) || bomAll.has(r.adID)), ...priorBom]
          .filter(r => !seenSide.has(r.adID) && !!seenSide.add(r.adID));
        piBomFor = parsedAtLaunch;
        piBlockedResults    = blockedSet.size === 0 ? [] : allResults.filter(r => blockedSet.has(r.adID));
        piOutOfScopeResults = oosSet.size     === 0 ? [] : allResults.filter(r => oosSet.has(r.adID));
        piResults = results;
        carry?.onSettled(results, fatal ? `failed: ${fatal}`
          : piCancelFlag ? `cancelled after ${fetched.length} of ${adIds.length}` : "");
        if (fatal) return;   // error already broadcast

        // Merchant Status (adID → Shipped/Flighting/…) from the current extract — used
        // to scope "problem"/case-opening to LIVE merchants (enrichment only runs post-
        // ship). Used by the index-roster snapshot below.
        const stateByAd = new Map<string, string>();
        if (lastParsed) {
          for (const row of [...lastParsed.allRows, ...(lastParsed.platformExcluded ?? [])]) {
            const ad = cellVal(row, lastParsed.adIdKey);
            if (ad) stateByAd.set(ad, cellVal(row, lastParsed.statusKey));
          }
        }

        // ── Storefront probe — CONFIRM a "their shop is gone" blocker with a browser ──
        //
        // Opt-in (`?probeStorefront=1`). Only merchants whose blocker is a claim about the
        // STOREFRONT'S EXISTENCE are probed — `storefrontSuspectKind()` names the set and
        // its reasons. The portal's wording earns a merchant a look; only the browser may
        // condemn the site (§7B), and a challenge / browser 5xx / empty render comes back
        // REVIEW, never INACCESSIBLE.
        //
        // `storefrontProbes` stays NULL when the probe did not run. That is UNKNOWN, and
        // the sheet says so in its header — an empty result must never read as "every
        // storefront we suspected turned out to be fine".
        if (probeStorefront && !piCancelFlag) {
          try {
            const suspects = results
              .map(r => ({ r, kind: storefrontProbeKind(r) }))   // ingestion OR webhook claim (2026-12-10)
              .filter(x => x.kind !== "");
            storefrontProbesFor = parsedAtLaunch;
            if (suspects.length === 0) {
              storefrontProbes = new Map();
              log("Storefront probe: no merchant carries a storefront-existence blocker — nothing to confirm.", "ok");
            } else {
              log(`Storefront probe: ${suspects.length} merchant(s) whose blocker claims the shop is down — confirming with a browser…`, "info");
              storefrontProbes = await probeStorefronts(
                suspects.map(x => ({
                  adID: x.r.adID,
                  // A bare adID is the host for Shopify and a dot-slugged domain otherwise;
                  // `resolveTarget`/`candidateHosts` de-slug it, so never pre-judge here.
                  url: /^https?:\/\//i.test(x.r.adID) ? x.r.adID : `https://example.invalid`,
                })),
                { isCancelled: () => piCancelFlag, log },
              );
              const n = (v: string) => [...storefrontProbes!.values()].filter(p => p.verdict === v).length;
              log(`Storefront probe: ${n("INACCESSIBLE")} confirmed down · ${n("ACCESSIBLE")} actually UP (do NOT move) · ${n("REVIEW")} needs a human`,
                  n("INACCESSIBLE") > 0 ? "warn" : "ok");
            }
          } catch (e) {
            // A failed probe is UNKNOWN. Leave the map null so the sheet says "not probed"
            // rather than silently reporting nobody as down.
            storefrontProbes = null;
            log(`Storefront probe failed: ${String(e).split("\n")[0]} — storefronts remain UNCONFIRMED`, "warn");
          }
        }

        // ── JS Unknown storefronts — same opt-in tick box (2026-12-10, ops) ──────────
        if (probeStorefront && !piCancelFlag) {
          const jt = jsUnknownProbeTargets(parsedAtLaunch, results);
          jsuProbes = null; jsuProbesFor = parsedAtLaunch;
          try {
            log(`JS Unknown: probing ${jt.length} storefront(s) with a browser…`, "info");
            jsuProbes = jt.length ? await probeStorefronts(jt, { isCancelled: () => piCancelFlag, log }) : new Map();
            const n = (v: string) => [...jsuProbes!.values()].filter(p => p.verdict === v).length;
            log(`JS Unknown probe: ${n("INACCESSIBLE")} DOWN · ${n("ACCESSIBLE")} UP · ${n("REVIEW")} review`, "ok");
          } catch (e) {
            jsuProbes = null;
            log(`JS Unknown probe failed: ${String(e).split("\n")[0]} — storefronts remain UNCONFIRMED`, "warn");
          }
        }

        // A split run's MCP merchants — the roster merge below keeps only these.
        const expByAd  = new Map<string, string>();
        if (merge && lastParsed?.expKey) {
          for (const row of lastParsed.allRows) {
            const ad = cellVal(row, lastParsed.adIdKey);
            if (ad) expByAd.set(ad, cellVal(row, lastParsed.expKey));
          }
        }
        const isMcpAd  = (ad: string) => !merge || ad in merge.mcpList
          || (expByAd.get(ad) ?? "").toUpperCase() === "MCP";

        // ── Index roster snapshot — full extract + ingestion-blocked overlay ─────
        // Deferred to here (post-index-run) so the roster can mark empty-e2 stores
        // that are stuck on a failed ProductIngestion. Only the live pull snapshots
        // (snapshotRoster) — a manual index-run over a stale upload must not.
        // A split run of an own-baseline population writes its snapshot only once EVERY part
        // is loaded and done: a partial roster would read tomorrow as a mass drop-off.
        const partsPending = carry && partRun ? (() => { const ps = partStatus(); return ps.notLoaded.length + ps.incomplete.length + ps.running.length; })() : 0;
        if (snapshotRoster && lastParsed && partsPending > 0) {
          log(`Index roster snapshot DEFERRED — ${partsPending} part(s) of this split run not loaded/done yet; `
            + `the day-over-day baseline is written once every part is in.`, "warn");
        }
        if (snapshotRoster && lastParsed && partsPending === 0) {
          try {
            // Build the roster: adID → EnrichmentStage2 value, overlaid with blocker statuses below.
            const roster: Roster = {};
            const states: Roster = {};   // adID → merchant Status — scopes "problem" to Shipped/Flighting
            for (const row of lastParsed.allRows) {
              const ad = cellVal(row, lastParsed.adIdKey);
              if (ad) {
                roster[ad] = cellVal(row, lastParsed.e2Key);
                states[ad] = stateByAd.get(ad) ?? cellVal(row, lastParsed.statusKey);
              }
            }
            // WordPress / Wix (excluded): still in the pull, so never an "Upgraded to BA"; skipped
            // by the problem diff on both sides — its enrichment was never read.
            for (const row of lastParsed.platformExcluded ?? []) {
              const ad = cellVal(row, lastParsed.adIdKey);
              if (ad) { roster[ad] = PLATFORM_EXCLUDED_STATUS; states[ad] = cellVal(row, lastParsed.statusKey); }
            }
            // A state left to its own pull (2026-12-17): still in the MCP pull — never "Upgraded to BA", skipped by the
            // problem diff on both sides (not read here), exactly like an excluded platform.
            for (const row of lastParsed.stateExcluded ?? []) {
              const ad = cellVal(row, lastParsed.adIdKey);
              if (ad) { roster[ad] = PLATFORM_EXCLUDED_STATUS; states[ad] = cellVal(row, lastParsed.statusKey); }
            }
            let blocked = 0, clientBlocked = 0;
            for (const r of results) {
              // Client-blocked (WooCommerce credentials not found → re-OAuth) takes
              // priority: stamp a distinct non-problem status so it drops out of the
              // actionable Missing/Failed set instead of counting as IngestionBlocked.
              if (isClientBlocked(r)) {
                roster[r.adID] = CLIENT_BLOCKED_STATUS; clientBlocked++;
              } else if (r.verdict === "not_reached" && (r.failedSteps ?? []).some(s => /ingest/i.test(s.stepName))) {
                roster[r.adID] = INGESTION_BLOCKED_STATUS; blocked++;
              }
            }
            // The blocker signature per merchant — TOMORROW's baseline for "what is new
            // today". Written from the SAME `worstBlocker` the triage reads, so the
            // comparison is like-for-like; a second derivation here would make every
            // merchant look changed the first time the two disagreed. Only merchants we
            // actually READ get a signature — a fleet-wide-missing step is excluded for
            // the same reason it is excluded from the sheets.
            const issues: Roster = {};
            const snapFleetWide = new Set(
              fleetWideMissingSteps(results.map(r => stepGaps(r, platformOf(r.adID), agentKindOf(r.adID))))
                .map(f => f.step));
            for (const r of results) {
              const w = worstBlocker(r, platformOf(r.adID), agentKindOf(r.adID), snapFleetWide, states[r.adID] ?? "");
              if (w) issues[r.adID] = w.signature;
            }
            if (merge) {
              // Only this run's MCP merchants are readings; snapshotMergedRoster carries the rest.
              const mRows: Roster = {}, mIssues: Roster = {};
              for (const ad in roster) if (isMcpAd(ad)) { mRows[ad] = roster[ad]; if (issues[ad]) mIssues[ad] = issues[ad]; }
              const { result: ms, why } = snapshotMergedRoster({ rows: mRows, issues: mIssues, coverage: merge.states, mcpList: merge.mcpList });
              if (!ms) log(`Index roster snapshot SKIPPED — ${why}. Daily Change / TODAY are NOT updated by this run.`, "warn");
              else log(`Index roster snapshot (merged) — ${Object.keys(mRows).length} MCP merchant(s) read for ${merge.states.join(" + ")} · `
                + `${ms.carried} carried from ${ms.carriedFrom.slice(0, 16)} · ${ms.count} on MCP (${ms.sodWritten ? "SOD set" : "EOD updated"}) · `
                + `read today: ${ms.readStates ? ms.readStates.join(", ") : "every state"}`, "info");
            } else {
            // The REAL unsafe list rides along so tomorrow can say what is NEW / GONE.
            const unsafe = realUnsafeRows(lastParsed).real.map(x => x.adID);
            const ns = lastParsed.snapshotNs;
            const snap = withSnapshotNs(ns, () => snapshotIndexRoster(roster, states, new Date(), issues, { unsafe }));
            log(`Index roster snapshot${ns ? ` [${lastParsed.datasetLabel} — its OWN baseline]` : ""} — ${snap.count} AdIDs (${snap.sodWritten ? "SOD set" : "EOD updated"}) · ${blocked} ingestion-blocked · ${clientBlocked} client-blocked (re-OAuth) tracked · ${Object.keys(issues).length} blocker signatures · ${unsafe.length} real unsafe kept for tomorrow's "new today"`, "info");
            }
          } catch (e) {
            log(`Index roster snapshot failed: ${String(e).split("\n")[0]}`, "warn");
          }
        }

        // ── From here: compute the "index_done" stats payload and the run-log narrative. Every
        // number is cut by the same functions the workbook uses, so tab and export agree (§5).
        // Enrichment counts — live Readiness tab, with queued/started split out as
        // In Progress (not counted as a Missing issue).
        const enr = enrichmentIssueRows(lastParsed!, results);
        const e2Failed     = enr.failed.length;
        const e2InProgress = enr.inProgress.length;
        // Pending split by age — the guardrail's own backlog-vs-stall rule, from the timestamps this run already read
        // (no extra request). Feeds the "stalled > 24 h" alert.
        const e2Stall = (() => {
          const piBy = new Map(results.map(r => [r.adID, r]));
          return enrichmentStallSplit(enr.inProgress.map(row => { const p = piBy.get(cellVal(row, lastParsed!.adIdKey));
            return p?.readinessEnrichmentAt || p?.enrichmentStage2At || ""; }), Date.now());
        })();
        const e2Missing    = enr.missing.length;
        const e2ByGroup    = enrichmentByGroup(enr, lastParsed!.statusKey);

        const stats = summarize(results);
        const baReadyRows  = computeBaUpgradeReady(lastParsed!, results);
        const baReadyCount = baReadyRows.length;
        // BA Upgrade Ready brands whose LAST test failed — upgrade-ready yet still red.
        const baByAd = new Map(results.map(r => [r.adID, r]));
        const baTestFailed = baReadyRows.filter(row => baByAd.get(cellVal(row, lastParsed!.adIdKey))?.testStatus === "fail").length;
        const baReady      = baReadySplit(baReadyRows, baByAd, lastParsed!.adIdKey);
        // Shipped/Flighting green on every readiness signal but last test FAILED — split
        // into the actionable retest list vs. the not-testable (JS disabled) and
        // onboarding-enrichment-disagreement carve-outs.
        const gtSplit = computeGreenTestFailedSplit(lastParsed!, results);
        const greenTestFailed = gtSplit.retest.length;
        const notTestable = gtSplit.notTestable.length;
        const enrMismatch = gtSplit.enrMismatch.length;
        // Onboarding errors split by state group. Merchant Testing has always been in
        // scope; until 2026-08-25 it had no headline number because every count was
        // Shipped/Flighting-scoped. ONBOARDING only — the enrichment by-design carve-out
        // for non-live merchants is unchanged, and `enrichmentIssues` does not move.
        const onbByGroup = onboardingErrorsByGroup(lastParsed!, results);
        // Test Failed in the two variations (ALL states) — V1 is the list worth retesting
        // now, V2 is everything still mid-flight. Same helper the export sheets use.
        const tfVariations = computeTestFailedVariations(lastParsed!, results, piBlockedResults);
        const tfJsOff      = testFailedJsDisabled(lastParsed!, results, piBlockedResults, stateByAd);
        // Missing steps to take care of (with the retrigger history attached) and enrichment
        // failures in every state — the Processing / Merchant Testing work.
        const msRun        = missingStepRows(lastParsed!, results, retriggerHistory(), guardConfig().stepCooldownHours, msPrioritiesOf(lastParsed!));
        const enrFailedRun = enrichmentFailedRows(lastParsed!, results);
        // Safety blocks ruled a false positive whose merchant never moved on.
        const clearedRun   = safetyClearedNotProgressed(lastParsed!, results, piBlockedResults);
        const clearanceOpen = safetyClearanceRequestedNoVerdict(results);
        const msNever      = msRun.filter(m => m.action.startsWith("Yes — never")).length;
        const msRetry      = msRun.filter(m => m.action.startsWith("Yes — last")).length;
        const msCooling    = msRun.filter(m => m.action.startsWith("No — triggered")).length;
        const msByDesign   = msRun.filter(m => m.expected).length;
        const stateReadiness = stateReadinessStats(computeStateReadiness(lastParsed!, results));
        // Last-test failures (all merchants) — detail for the hub (status + when + session).
        const testFailures = results
          .filter(r => r.testStatus === "fail")
          .map(r => ({ adID: r.adID, finishedAt: r.testFinishedAt ?? "", session: r.testSession ?? "", durationSec: r.testDurationSec ?? null }));
        // enrichmentIssues = LIVE (Shipped/Flighting) failed+missing only (see parsedStats).
        const out = { ...stats, e2Failed, e2InProgress, e2Missing, e2ClientBlocked: enr.merchantBlocked.length, e2ByGroup, e2Completed: enr.okCount, enrichmentIssues: e2ByGroup.shipped_flighting.failed + e2ByGroup.shipped_flighting.missing, baUpgradeReady: baReadyCount, baTestFailed, baReady, greenTestFailed, notTestable, enrMismatch, onbByGroup,
          tfV1: tfVariations.v1.length, tfV2: tfVariations.v2.length, tfV1ByIgnoring: tfVariations.v1ByIgnoring.length,
          tfJsDisabled: tfJsOff.length, tfJsDisabledRows: tfJsOff,
          fullyOnboarded: results.filter(r => isFullyOnboarded(r)).length,
          onboardingUnknown: results.filter(r => r.onboardingFully === undefined).length,
          // Missing-step work list + retrigger history (see the "Missing Steps (Action)" sheet).
          msActionable: msNever + msRetry, msNever, msRetry, msCooling, msByDesign,
          msMerchants: new Set(msRun.filter(m => m.action.startsWith("Yes")).map(m => m.adID)).size,
          // Enrichment FAILED is tracked in every state — Missing outside Shipped/Flighting
          // is by design, a failure never is.
          enrFailedTotal:  enrFailedRun.length,
          enrFailedNonLive: enrFailedRun.filter(e => e.group !== "shipped_flighting").length,
          enrFailedByGroup: Object.fromEntries(STATE_GROUP_ORDER.map(g => [g, enrFailedRun.filter(e => e.group === g).length])),
          // Safety cleared (FALSE_POSITIVE_CONFIRMED) but never reached Merchant Testing /
          // Shipped — see the "Safety Cleared Not Progressed" sheet.
          safetyCleared:        clearedRun.length,
          safetyClearedAged:    clearedRun.filter(c => (c.ageDays ?? -1) >= 7).length,
          safetyClearedUnknownAge: clearedRun.filter(c => c.ageDays === null).length,
          safetyClearedByState: Object.fromEntries([...new Set(clearedRun.map(c => c.state))]
            .map(st => [st || "(blank)", clearedRun.filter(c => c.state === st).length])),
          safetyClearanceOpen:  clearanceOpen.length,
          stateReadiness };

        // Distinct live readiness values seen — a sample printed so an unexpected portal value is visible.
        const liveReadiness = results.map(r => r.readinessEnrichmentStatus ?? "").filter(Boolean);
        log(`Pending enrichment by age — ${e2Stall.stalled} stalled > ${enrichmentStallHours()}h · ${e2Stall.running} still inside the window · ${e2Stall.ageUnknown} with no timestamp (age UNKNOWN)`, "info");
        log(`EnrichmentStage2 (live Readiness tab) — ${e2Failed} Failed · ${e2InProgress} In Progress · ${e2Missing} Missing · ${enr.okCount} Completed` +
            (liveReadiness.length ? ` (sample: ${[...new Set(liveReadiness)].slice(0, 6).join(", ")})` : ""), e2Failed + e2Missing > 0 ? "warn" : "ok");
        for (const gk of STATE_GROUP_ORDER) {
          const gc = e2ByGroup[gk];
          // Missing outside Shipped/Flighting is expected — say so on the line instead of
          // letting a Processing backlog read as a problem to work.
          const byDesign = enrichmentExpectedMissing(gk);
          log(`  ↳ ${STATE_GROUP_LABELS[gk]} — ${gc.failed} Failed · ${gc.inProgress} In Progress · ${gc.missing} Missing` +
              (byDesign ? " (Missing is BY DESIGN — enrichment does not run until Live)" : ""),
              gc.failed > 0 || (!byDesign && gc.missing > 0) ? "warn" : "info");
        }
        // ── Safety cleared, but the merchant never moved ──────────────────────
        {
          const read = results.filter(r => r.discussionRead === true).length;
          if (clearedRun.length === 0) {
            // A zero is asserted with its scope attached. "0" on its own could equally mean
            // the scan found nobody or that it never looked.
            log(`Safety cleared (FALSE_POSITIVE_CONFIRMED) but not progressed — none found`
              + ` (scanned the main-scope rows; Discussion read for ${read}/${results.length}).`, "ok");
          } else {
            const aged = clearedRun.filter(c => (c.ageDays ?? -1) >= 7).length;
            log(`Safety cleared but NOT progressed — ${clearedRun.length} merchant(s) were ruled FALSE_POSITIVE_CONFIRMED`
              + ` and are still not in Merchant Testing or Shipped`
              + (aged ? ` (${aged} cleared over 7 days ago)` : "")
              + `  → "Safety Cleared Not Progressed" sheet`, "warn");
            for (const st of [...new Set(clearedRun.map(c => c.state))].sort()) {
              log(`  ↳ stuck in "${st || "(blank)"}" — ${clearedRun.filter(c => c.state === st).length}`, "info");
            }
            const oldest = clearedRun.find(c => c.ageDays !== null);
            if (oldest) log(`  ↳ longest waiting: ${oldest.adID} — cleared ${oldest.ageDays}d ago, still "${oldest.state}"`, "warn");
            const noTs = clearedRun.filter(c => c.ageDays === null).length;
            if (noTs) log(`  ↳ ${noTs} clearance entr(ies) carry no timestamp — age UNKNOWN, not counted as recent`, "info");
          }
          if (clearanceOpen.length > 0) {
            log(`  ↳ ${clearanceOpen.length} merchant(s) have a clearance RAISED with no verdict yet — waiting on the safety side, not on us. Tracked separately.`, "info");
          }
        }

        // ── Enrichment triggers the pipeline threw away ───────────────────────
        {
          const withNoOp = results.filter(r => (r.enrichSkips ?? []).some(s => isNoOpSkipReason(s.reason)));
          const disc     = results.map(r => discardedTriggers(r)).filter(d => d.length > 0);
          const discN    = disc.reduce((n, d) => n + d.length, 0);
          if (discN > 0) {
            const byReason = [...disc.flat().reduce((m, d) => m.set(d.reason, (m.get(d.reason) ?? 0) + 1), new Map<string, number>())]
              .sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(" · ");
            log(`Enrichment triggers DISCARDED by the pipeline: ${discN} across ${disc.length} merchant(s) — ${byReason}.`
              + ` Retriggering these does nothing → "Enrichment Skipped (Discussion)" sheet`, "warn");
          }
          if (withNoOp.length > 0) {
            log(`  ↳ ${withNoOp.length} merchant(s) carry an enrichment-skipped reason other than not_live`
              + ` (already_triggered / enrichment_already_in_summary) — the pipeline already holds it`, "info");
          }
        }

        // ── Missing steps: what to take care of, and what NOT to fire again ──
        {
          const hist = retriggerHistory();
          log(`Missing steps — ${msNever + msRetry} to trigger across ${new Set(msRun.filter(m => m.action.startsWith("Yes")).map(m => m.adID)).size} merchant(s)` +
              ` (${msNever} never triggered · ${msRetry} tried before and still missing)` +
              `  → "Missing Steps (Action)" sheet`, msNever + msRetry > 0 ? "warn" : "ok");
          if (msCooling > 0) {
            log(`  ↳ ${msCooling} step(s) already retriggered within the last ${guardConfig().stepCooldownHours}h — do NOT fire them again yet (they have not had time to run)`, "info");
          }
          if (msByDesign > 0) {
            log(`  ↳ ${msByDesign} missing enrichment step(s) on non-live merchants — BY DESIGN, enrichment does not run until Live. Not counted as work.`, "info");
          }
          // Two sources, and they are reported separately: our ledger only knows what this
          // hub wrote, the Discussion also sees hand triggers.
          const manualRows  = msRun.filter(m => m.manualNote);
          const manualMerch = new Set(results.filter(r => (r.manualTriggers ?? []).length).map(r => r.adID));
          const noDisc      = msRun.filter(m => !m.expected && m.stepKey && results.find(r => r.adID === m.adID)?.manualTriggers === undefined).length;
          log(`  ↳ retrigger history — hub ledger: ${hist.size} submission(s) since ${hist.since ? hist.since.slice(0, 10) : "—"}` +
              ` · Discussion "triggered manually": ${manualRows.length} step(s) across ${manualMerch.size} merchant(s)`, "info");
          if (noDisc > 0) {
            log(`  ↳ ⚠ ${noDisc} missing step(s) whose merchant Discussion could not be read — a manual trigger there would NOT show. Blank history means no record, not proof it was never fired.`, "warn");
          }
        }
        // ── Enrichment FAILED — tracked in every state ──
        {
          const nonLive = enrFailedRun.filter(e => e.group !== "shipped_flighting");
          const perGroup = STATE_GROUP_ORDER
            .map(g => ({ g, n: enrFailedRun.filter(e => e.group === g).length }))
            .filter(x => x.n > 0)
            .map(x => `${STATE_GROUP_LABELS[x.g]} ${x.n}`).join(" · ");
          log(`Enrichment FAILED (all states): ${enrFailedRun.length}${perGroup ? ` — ${perGroup}` : ""}  → "Enrichment Failed" sheet`,
              enrFailedRun.length > 0 ? "warn" : "ok");
          if (nonLive.length > 0) {
            log(`  ↳ ${nonLive.length} on NOT-live merchants — a missing enrichment there is expected, but a FAILED one is real: ${nonLive.slice(0, 6).map(e => e.adID).join(", ")}${nonLive.length > 6 ? " …" : ""}`, "warn");
          }
        }
        log(`BA Upgrade Ready: ${baReadyCount} (Shipped + all readiness green)` +
            (baTestFailed > 0 ? ` — ⚠ ${baTestFailed} with FAILED last test` : ""), baTestFailed > 0 ? "warn" : baReadyCount > 0 ? "ok" : "info");
        // The full cross-state Test Failed population — the number that reconciles against
        // the portal. Counted from the same PiRows the sheet uses, incl. the out-of-scope
        // Blocked-on-Merchant merchants queried just for it.
        {
          const inScopeIds = new Set(lastParsed!.inScope.map(r => cellVal(r, lastParsed!.adIdKey)).filter(Boolean));
          const tfIn      = results.filter(r => r.testStatus === "fail" && inScopeIds.has(r.adID)).length;
          const blockedPi = piBlockedResults ?? [];
          const tfBlocked = blockedPi.filter(r => r.testStatus === "fail").length;
          const byState = new Map<string, number>();
          for (const r of results) {
            if (r.testStatus !== "fail" || !inScopeIds.has(r.adID)) continue;
            const st = stateByAd.get(r.adID) || "(unknown)";
            byState.set(st, (byState.get(st) ?? 0) + 1);
          }
          if (tfBlocked > 0) byState.set("Blocked on Merchant", tfBlocked);
          const breakdown = [...byState.entries()].sort((a, b) => b[1] - a[1]).map(([s, n]) => `${s} ${n}`).join(" · ");
          // The sheet is NOT the raw count: merchant-side blocked (2026-08-31) and JS-disabled
          // (2026-09-22) are off it. Print the funnel rather than a number that disagrees with
          // the sheet — a shrunken count must explain itself.
          const tfFailRows = [...results.filter(r => r.testStatus === "fail" && inScopeIds.has(r.adID)),
                              ...blockedPi.filter(r => r.testStatus === "fail")];
          const cbOff = tfFailRows.filter(r => isMerchantBlocked(r)).length;
          const jsOff = tfJsOff.length;   // the same rows the tab's "JS disabled" tile lists
          log(`Test Failed — raw ${tfIn + tfBlocked}` +
              (cbOff > 0 ? ` → −${cbOff} merchant-side blocked` : "") +
              (jsOff > 0 ? ` → −${jsOff} JS disabled (the harness cannot run — the "fail" is a test that never happened; they stay on "Readiness")` : "") +
              ` → ${tfFailRows.length - cbOff - jsOff} on the "Test Failed" sheet` +
              (breakdown ? ` · raw by state: ${breakdown}` : ""), tfIn + tfBlocked > 0 ? "warn" : "info");
          if (blockedPi.length > 0) {
            log(`  ↳ Blocked on Merchant: ${blockedPi.length} queried (out of scope everywhere else) → ${tfBlocked} with a FAILED last test`, "info");
          }
        }
        // The two variations — the split the sheets are cut from.
        {
          const { v1, v2, v1ByIgnoring } = tfVariations;
          log(`Test Failed — V1 (readiness green + portal says Fully Onboarded): ${v1.length}` +
              ` · V2 (incomplete readiness or onboarding): ${v2.length}` +
              `  → sheets "Test Failed V1 Green+Onbrd" / "Test Failed V2 Incomplete"`,
              v1.length > 0 ? "warn" : "info");
          if (v1ByIgnoring.length > 0) {
            log(`  ↳ ${v1ByIgnoring.length} of V1 qualify ONLY because the portal reports Fully Onboarded and their stale onboarding errors were ignored` +
                ` (each row names what was ignored in "Onboarding Errors Ignored")`, "info");
          }
          const unknownRollup = results.filter(r => r.testStatus === "fail" && r.onboardingFully === undefined).length;
          if (unknownRollup > 0) {
            log(`  ↳ ${unknownRollup} failed-test merchant(s) published NO onboarding rollup verdict — counted V2 as UNKNOWN, never as Fully Onboarded`, "warn");
          }
        }
        log(`Test Failed — all readiness green (Shipped/Flighting): ${greenTestFailed} → retest list (filter Green=Yes on the "Test Failed" sheet)` +
            (notTestable > 0 ? ` · ${notTestable} not testable (JS disabled) — OFF the sheet entirely, see "Readiness"` : "") +
            (enrMismatch > 0 ? ` · ${enrMismatch} excluded — onboarding enrichment step not Completed (Readiness disagrees)` : ""), greenTestFailed > 0 ? "warn" : "info");
        if (enrMismatch > 0) {
          // Both enrichment sources are on the sheet — say which merchants split them, so a
          // shrunken retest count is explained rather than looking like data loss.
          const mmByAd = new Map(results.map(r => [r.adID, r]));
          const sample = gtSplit.enrMismatch.slice(0, 8)
            .map(row => { const a = cellVal(row, lastParsed!.adIdKey); return `${a} (onboarding=${onboardingEnrichmentStatus(mmByAd.get(a))})`; });
          log(`  ↳ enrichment source disagreement — Readiness says Completed, onboarding \`enrichmentCompletion\` does not: ${sample.join(", ")}` +
              (enrMismatch > sample.length ? ` … +${enrMismatch - sample.length} more` : ""), "warn");
        }
        log(`Webhooks (Shopify) — ${stats.webhookRegistered} Registered · ${stats.webhookMissing} Missing · ${stats.webhookUnknown} Unknown (401/502) · ${stats.webhookNotChecked ?? 0} NOT CHECKED (skipped) · ${stats.webhookNa} N/A (WooCommerce)`, stats.webhookMissing > 0 ? "warn" : "ok");
        log(`Merchant-side blocked — ${enr.merchantBlocked.length} merchant(s) EXCLUDED from every sheet and every denominator ` +
            `(${stats.merchantBlocked} across all queried: ${stats.clientBlocked} credentials/re-OAuth · ${stats.merchantIngest} storefront-side). ` +
            `They keep the "Merchant-Side Ingestion" and "Client Blocked (Re-OAuth)" sheets.`,
            enr.merchantBlocked.length > 0 ? "warn" : "info");
        if (stats.merchantIngestUndetermined > 0) {
          log(`  ↳ ⚠ ${stats.merchantIngestUndetermined} of them carry NO cause the portal would name ` +
              `(a non-JSON page, or a store that answered with zero products) — ` +
              `excluded like the rest, but UNDETERMINED: read "Merchant-Side Ingestion" before mailing those merchants.`, "warn");
        }
        // A merchant-side cause AND one of ours on the same step. The merchant-side cause
        // blocks the ingest so it still decides, but our failure must not leave with them.
        {
          const mixed = results
            .map(r => ({ r, mb: merchantIngestBlocker(r) }))
            .filter(x => x.mb?.oursAlso);
          if (mixed.length > 0) {
            log(`  ↳ ⚠ ${mixed.length} excluded merchant(s) ALSO carry a failure that is OURS — ` +
                mixed.slice(0, 5).map(x => `${x.r.adID} (${x.mb!.oursAlso})`).join(" · ") +
                (mixed.length > 5 ? ` …+${mixed.length - 5}` : "") +
                `. They left the work sheets with the merchant: filter "⚠ Also OURS" on "Merchant-Side Ingestion".`, "warn");
          }
        }
        // Merchant-side ingestion blockers — the "Merchant-Side Ingestion" export sheet.
        // Printed on every run, including at zero: "none" only means something next to how
        // many merchants were actually scanned for one.
        {
          const mi = results.map(merchantIngestBlocker).filter(Boolean) as NonNullable<ReturnType<typeof merchantIngestBlocker>>[];
          const byKind = new Map<string, number>();
          for (const b of mi) byKind.set(b.label, (byKind.get(b.label) ?? 0) + 1);
          const undet = mi.filter(b => !b.determined).length;
          log(`Merchant-Side Ingestion (storefront-side — merchant must fix, NOT an engineering fix) — ` +
              `${mi.length} of ${results.length} queried merchant(s)` +
              (byKind.size ? `: ${[...byKind.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(" · ")}` : "") +
              `. Listed on the 'Merchant-Side Ingestion' sheet; NOT excluded from any count.`,
              mi.length > 0 ? "warn" : "info");
          if (undet > 0) {
            log(`  ↳ ${undet} of them are CAUSE UNDETERMINED — the storefront returned a non-JSON page, or it answered ` +
                `with zero products and the portal named two possible reasons without choosing. ` +
                `Confirm before mailing the merchant.`, "warn");
          }
        }
        if (stats.notReached > 0) {
          log(`Ingestion Blocked (Product Index not reached) — ${stats.notReached}: ${stats.ingestionBlocked} ProductIngestion failed · ${stats.notReached - stats.ingestionBlocked} Not Started (no ingestion yet)`, stats.ingestionBlocked > 0 ? "warn" : "info");
        }
        const sa = stateReadiness.all;
        const sf = stateReadiness.shippedFlighting;
        log(`State readiness (all ${sa.total}) — Test Pass ${sa.testPassed} · Fail ${sa.testFailed} · ` +
            `NotRun: EnrFailed ${sa.notRunEnrFailed} · EnrInProgress ${sa.notRunEnrInProg} · EnrMissing ${sa.notRunEnrMissing} · EnrCompleted ${sa.notRunEnrOk}`,
            sa.testFailed > 0 || sa.notRunEnrFailed > 0 ? "warn" : "info");
        log(`  ↳ Shipped/Flighting (live) — Test Failed ${sf.testFailed} of ${sf.total} · Pass ${sf.testPassed}`,
            sf.testFailed > 0 ? "warn" : "info");

        // ── Test Failed reconciliation ──────────────────────────────────────────
        // The portal counts every merchant's last test; our tiles narrow that by scope.
        // Print the full funnel so a hub number can be reconciled against the portal's
        // instead of looking simply "wrong". Each step names exactly what it drops.
        {
          // Note: `failRows` includes non-in-scope results; this funnel is about the live tile only.
          const failRows   = results.filter(r => r.testStatus === "fail");
          const cbFail     = failRows.filter(isMerchantBlocked).length;
          const liveFail   = failRows.filter(r => !isMerchantBlocked(r) && stateGroup(stateByAd.get(r.adID) ?? "") === "shipped_flighting").length;
          const nonLive    = failRows.length - cbFail - liveFail;
          log(`Test outcome (raw discussion, all ${stats.total} queried) — Pass ${stats.testPass} · FAIL ${stats.testFail} · Not Run ${stats.testNotRun} · ⚠ Unavailable ${stats.testUnavailable} · not fetched ${stats.testNotFetched}`,
              stats.testUnavailable > 0 ? "warn" : "info");
          log(`  ↳ Test Failed funnel — raw ${failRows.length} → −${cbFail} merchant-side blocked → −${nonLive} not Shipped/Flighting → ${liveFail} on the live tile` +
              (liveFail !== sf.testFailed ? ` (⚠ tile shows ${sf.testFailed} — an adID in results but not in-scope/deduped)` : ""),
              "info");
          if (stats.testUnavailable > 0) {
            const un = results.filter(r => r.testUnavailable);
            log(`  ↳ ⚠ ${un.length} merchant(s) have NO authoritative test status (counted as "Not Run", so Test Failed is a FLOOR, not an exact count): ` +
                un.slice(0, 5).map(r => `${r.adID} (${r.testUnavailable})`).join(" · ") +
                (un.length > 5 ? ` …+${un.length - 5}` : ""), "warn");
          }
          if (stats.testNotFetched > 0) {
            log(`  ↳ ${stats.testNotFetched} queried adID(s) got no discussion fetch at all — outside lastParsed.inScope, so they can never appear in any Test Failed count.`, "warn");
          }
        }
        if (testFailures.length) {
          log(`Last test FAILED for ${testFailures.length} brand(s) — see "Test Failures" + "Test Timeline" sheets. ` +
              testFailures.slice(0, 4).map(t => `${t.adID}${t.session ? ` (session ${t.session.slice(0, 8)}…)` : ""}`).join(" · ") +
              (testFailures.length > 4 ? ` …+${testFailures.length - 4}` : ""), "warn");
        }

        // ── Onboarding errors by state ────────────────────────────────────────────
        {
          const parts = STATE_GROUP_ORDER
            .filter(k => onbByGroup[k].total > 0)
            .map(k => `${STATE_GROUP_LABELS[k]} ${onbByGroup[k].merchants}/${onbByGroup[k].total}`);
          if (parts.length) {
            log(`Onboarding errors (Failed · MISSING · no-status) — ${parts.join(" · ")}`, "info");
          }
          const ignoredComplete = STATE_GROUP_ORDER.reduce((n, k) => n + onbByGroup[k].completeIgnored, 0);
          if (ignoredComplete > 0) {
            log(`  ↳ ${ignoredComplete} merchant(s) with leftover step errors IGNORED — the portal says all onboarding steps completed successfully` +
                ` (named on "Onboarding Ignored (Complete)"; UNKNOWN verdicts stay tracked)`, "info");
          }
          const mt = onbByGroup.merchant_testing;
          if (mt.merchants > 0) {
            log(`  ↳ Merchant Testing — ${mt.merchants} merchant(s) with an onboarding error ` +
                `(failed ${mt.failed} · missing ${mt.missing}${mt.noStatus ? ` · no-status ${mt.noStatus}` : ""}), ` +
                `${mt.clean} clean of ${mt.total} in scope. Worklist: "Step Matrix", State = Merchant Testing.`, "warn");
          }
          if (mt.notIndexed > 0) {
            log(`  ↳ ${mt.notIndexed} Merchant Testing merchant(s) were NOT indexed — UNKNOWN, never counted clean.`, "warn");
          }
          const cb = STATE_GROUP_ORDER.reduce((n, k) => n + onbByGroup[k].clientBlocked, 0);
          if (cb > 0) {
            log(`  ↳ ${cb} merchant(s) REMOVED as Client Blocked (WooCommerce credentials not found — merchant re-OAuth). ` +
                `Off the Step Gaps / Step Matrix / Merchant Testing sheets; still on "Client Blocked (Re-OAuth)".`, "info");
          }
        }

        // ── Enrichment blockers, by where the explanation came from ───────────────
        // The "Enrichment Blocker" column used to go blank whenever the failing step was
        // not an INGESTION step (or was missing rather than failed), which read as "no
        // known cause". Print the breakdown so the size of each population is visible
        // without opening the workbook — especially the two genuinely UNKNOWN ones.
        {
          const byAd = new Map(results.map(r => [r.adID, r]));
          const srcCount = new Map<string, number>();
          const unknownAds: string[] = [];
          for (const [rows, v] of [[enr.failed, "Failed"], [enr.inProgress, "In Progress"], [enr.missing, "Missing"]] as const) {
            for (const row of rows) {
              const ad = cellVal(row, lastParsed!.adIdKey);
              const g  = stateGroup(cellVal(row, lastParsed!.statusKey));
              const src = blockerSource(byAd.get(ad), g, v);
              srcCount.set(src, (srcCount.get(src) ?? 0) + 1);
              if (src.startsWith("UNKNOWN") && unknownAds.length < 8) unknownAds.push(`${ad} (${src})`);
            }
          }
          if (srcCount.size) {
            log(`Enrichment blockers — ${[...srcCount.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k}: ${n}`).join(" · ")}`, "info");
            const unknownN = [...srcCount.entries()].filter(([k]) => k.startsWith("UNKNOWN")).reduce((n, [, c]) => n + c, 0);
            if (unknownN > 0) {
              log(`  ↳ ⚠ ${unknownN} merchant(s) have NO determinable enrichment blocker — the payload or the Discussion could not be read. UNKNOWN, NOT "no cause": ` +
                  unknownAds.join(" · ") + (unknownN > unknownAds.length ? ` …+${unknownN - unknownAds.length}` : ""), "warn");
            }
            const retrigger = srcCount.get("No blocker — RETRIGGER") ?? 0;
            if (retrigger > 0) {
              log(`  ↳ ${retrigger} merchant(s) have a fully clean onboarding payload and no skip event — nothing is blocking them, enrichment simply never ran. These are RETRIGGER candidates.`, "warn");
            }
          }
        }

        // ── Double verification ───────────────────────────────────────────────────
        // Printed on EVERY completion path, including the clean one: "0 failures" is
        // only meaningful next to how many claims were checked to get there.
        if (stats.vClaims > 0 || stats.adIdsNotVerified > 0) {
          log(`Verification — ${stats.vClaims} failure claim(s) cross-checked: ` +
              `${stats.vConfirmed} confirmed · ${stats.vFalse} FALSE · ` +
              `${stats.vDisputed} disputed · ${stats.vUnverified} unverified`,
              stats.vFalse > 0 || stats.vDisputed > 0 ? "warn" : "ok");
          if (stats.vFalse > 0) {
            const worst = results
              .filter(r => (r.verify?.stale ?? 0) > 0)
              .sort((a, b) => (b.verify!.stale) - (a.verify!.stale));
            log(`  ↳ ✖ ${stats.vFalse} FALSE error(s) across ${stats.adIdsWithFalse} merchant(s) — the step has since SUCCEEDED (or a sibling step satisfied the milestone), so the text is left over from a superseded attempt. Still listed, never counted as a blocker: ` +
                worst.slice(0, 5).map(r => `${r.adID} (${r.verify!.claims.filter(c => c.verdict === "stale").map(c => c.step).join(", ")})`).join(" · ") +
                (worst.length > 5 ? ` …+${worst.length - 5}` : ""), "warn");
          }
          if (stats.vDisputed > 0) {
            log(`  ↳ ⚠ ${stats.vDisputed} DISPUTED claim(s) across ${stats.adIdsWithDisputed} merchant(s) — the portal's "Failed Steps" rollup and its own step table disagree. NOT resolved either way and NOT removed from any count; see the "Verification" sheet.`, "warn");
          }
          if (stats.adIdsMultiAttempt > 0) {
            log(`  ↳ ${stats.adIdsMultiAttempt} merchant(s) have a payload mixing more than one onboarding attempt — that is WHY reasons go stale. "Overall Time Elapsed" and "Onboarding Start Time" on those rows describe the whole history, not this run.`, "warn");
          }
          if (stats.adIdsNotVerified > 0) {
            log(`  ↳ ${stats.adIdsNotVerified} merchant(s) could NOT be verified (onboarding payload unreadable) — UNKNOWN, not "verified clean".`, "warn");
          }
        }

        // ── Run-over-run issues (issue-tracker.ts) — "did my retrigger make it go away?" ──
        // Every complete live run snapshots each in-scope merchant's issues and is diffed with
        // the previous run of the SAME dataset. A split run with parts pending neither writes
        // nor diffs: its missing parts would read as a mass "left the pull".
        if (!piCancelFlag && lastParsed?.datasetLabel) {
          const lp = lastParsed;
          if (partsPending > 0) {
            lp.issueDiffNote = `Not compared — ${partsPending} part(s) of this split run not loaded/done yet; compared once every part is in.`;
          } else {
            try {
              const snap = loadedIssueSnap(lp, results);
              const prev = previousIssueSnap(lp.datasetLabel, snap.ts);
              writeIssueSnap(snap);
              if (prev) {
                lp.issueDiff = diffIssueSnaps(prev, snap, loadLedger(), results);
                const by = (o: string) => lp.issueDiff!.rows.filter(r => r.outcome === o).length;
                log(`Since the last run (${prev.ts.slice(0, 16).replace("T", " ")} UTC): ${by("RESOLVED")} issue(s) RESOLVED · ${by("LEFT THE PULL")} left the pull · `
                  + `${by("STILL THERE")} still there · ${by("NEW")} new · ${by("UNKNOWN")} UNKNOWN — ${lp.issueDiff.resolvedAfterRetrigger} resolved after a retrigger`, "ok");
              } else {
                lp.issueDiffNote = `No earlier run of "${lp.datasetLabel}" to compare with — this run is the baseline; the next run shows what resolved.`;
              }
            } catch (e) {
              lp.issueDiffNote = `Not compared — ${String(e).split("\n")[0]}`;
              log(`Issue snapshot not written: ${String(e).split("\n")[0]}`, "warn");
            }
          }
        }

        // ── The day's journal (run-journal.ts) — every LIVE dataset, MCP or not ─────
        // The Report shows the whole day from this; the hub itself keeps one dataset only.
        // A cancelled run is not a reading and is not journalled.
        if (!piCancelFlag && lastParsed?.datasetLabel) {
          try {
            const lp = lastParsed;
            const ids = { mcp: [] as string[], nonMcp: [] as string[], unknown: [] as string[] };
            for (const row of lp.inScope) {
              const ad = cellVal(row, lp.adIdKey);
              if (!ad) continue;
              if (!lp.expKey) ids.unknown.push(ad);
              else (isMcpExperienceRow(row, lp.expKey) ? ids.mcp : ids.nonMcp).push(ad);
            }
            const tri = buildTriage(lp, results);
            recordJournal(todayKey(), {
              ts: new Date().toISOString(), dataset: lp.datasetLabel, population: lp.population,
              experience: { mcp: ids.mcp.length, nonMcp: ids.nonMcp.length, unknown: ids.unknown.length },
              n: {
                pulled: lp.allRows.length, inScope: lp.inScope.length,
                removed: lp.outOfScope.length + lp.notEligible.length + lp.safetyExcluded.length,
                merchantBlocked: stats.merchantBlocked,
                testPass: stats.testPass, testFail: stats.testFail, testNotRun: stats.testNotRun,
                tfV1: out.tfV1, tfV2: out.tfV2, tfJsDisabled: out.tfJsDisabled,
                enrFailed: out.enrFailedTotal, liveEnrIssues: out.enrichmentIssues, piFailed: stats.failed,
                stepFailures: stats.stepFailures, missingStepMerchants: stats.adIdsMissingSteps,
                stepsToFire: out.msActionable, baReady: baReadyCount, webhookMissing: stats.webhookMissing,
                vFalse: stats.vFalse, vDisputed: stats.vDisputed, safetyCleared: out.safetyCleared,
                enrPending: out.e2InProgress, neverRanIngestion: stats.notReached - stats.ingestionBlocked,
                enrStalled: e2Stall.stalled, enrAgeUnknown: e2Stall.ageUnknown,
              },
              today: {
                baselineKnown: tri.baselineKnown,
                newToday: tri.baselineKnown ? tri.newToday.length : null,
                carried:  tri.carried.length,
                resolved: tri.baselineKnown ? tri.resolved.length : null,
                // Blocked at the baseline, not in scope today — never resolved (2026-12-17).
                left: tri.baselineKnown ? tri.left.length : null,
                fireNow:  tri.fireNow.length,
                held:     tri.held.reduce((n, h) => n + h.count, 0),
                notIndexed: tri.notIndexed,
                // For the Daily Report (2026-12-18): which day it compared with, and what still blocks, by reason.
                baselineDay: tri.baselineDay, baselineGapDays: tri.baselineGapDays, byDesignNow: tri.byDesignNow ?? 0,
                blockedByKind: [...tri.newToday, ...tri.carried].reduce<Record<string, number>>((m, r) => { m[r.kind] = (m[r.kind] ?? 0) + 1; return m; }, {}),
                merchantBlockedCarried: tri.merchantBlocked?.carried ?? null,
              },
              ids,
              // What this run READ, and the MCP census it ran with (2026-12-18) — null = no census today (UNKNOWN).
              readStates: (() => { const d = Object.values(LIVE_DATASETS).find(x => x.label === lp.datasetLabel); return d ? (d.exceptStates?.length ? [readStatesLabel(d)] : [...(d.onlyStates ?? d.statuses ?? [])]) : []; })(),
              census: censusToday(),
            });
          } catch (e) { log(`Day journal not written: ${String(e).split("\n")[0]}`, "warn"); }
        }

        // The line that stays on the dock and Today once the run is over (activity.ts, 2026-12-18): what was read and found.
        const indexSummary = (): string => {
          const f = (n: number) => n.toLocaleString("en-US");
          const lp = lastParsed;
          return [`${lp?.datasetLabel ?? "Run"} — ${f(lp?.inScope.length ?? 0)} in scope read`,
            `${f(stats.failed)} Product Index failed`, `${f(stats.stepFailures)} failed step(s)`,
            `${f(stats.adIdsMissingSteps)} merchant(s) missing a step`, stats.unknown ? `${f(stats.unknown)} UNKNOWN (not read)` : "",
            `finished ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`].filter(Boolean).join(" · ");
        };
        // Final event: cancelled / clean / with failures. `lastIndexEvent` is kept for GET /mcp/last replay.
        if (piCancelFlag) {
          log("Index run cancelled by user", "warn");
          broadcast("mcp", { type: "index_cancelled", stats: out });
        } else if (stats.failed === 0 && stats.fetchErrors === 0) {
          log(`No Product Index Failures detected for this batch.${stats.unknown > 0 ? ` (${stats.unknown} Unknown)` : ""}`, stats.unknown > 0 ? "warn" : "ok");
          lastIndexEvent = { type: "index_done", stats: out, summary: indexSummary() };
          broadcast("mcp", lastIndexEvent);
        } else {
          log(`Done — ${stats.failed} Product Index Failed | ${stats.unknown} Unknown | ${stats.fetchErrors} Fetch Pending/Error | ${stats.passed} OK`, stats.failed > 0 ? "err" : "warn");
          if (stats.stepFailures > 0 || stats.adIdsMissingSteps > 0) {
            log(`Steps — ${stats.stepFailures} failed step(s) | ${stats.adIdsMissingSteps} adID(s) missing required steps` +
                (stats.stepSkips > 0 ? ` | ${stats.stepSkips} skipped step(s) across ${stats.adIdsWithSkips} adID(s) — see the "Steps (Failed-Skipped)" sheet` : ""), "warn");
          }
          lastIndexEvent = { type: "index_done", stats: out, summary: indexSummary() };
          broadcast("mcp", lastIndexEvent);
        }
      })
      // An unexpected throw anywhere above → one "error" event; piRunning is always released.
      .catch(e => broadcast("mcp", { type: "error", message: String(e).split("\n")[0] }))
      .finally(() => {
        piRunning = false;
        // 2026-12-17 (ops: "more automated action"): the storefront checks Today waits on start by themselves.
        // A split pull does not wait for them between parts (2026-12-29, ops: "cannot use with 1 hours wait time"): they run
        // once, after the LAST part is loaded, over every part's merchants. Until then those stores read NOT PROBED (UNKNOWN).
        const partsLeft = sweepWaitsForParts(partStatus());
        if (partsLeft) log(`Automatic storefront checks wait for the last part (${partsLeft}) — they run once, over every part`, "info");
        // …except the few webhook 404 / token stores Today is waiting on (2026-12-30): checked after every part.
        if (partsLeft && !piCancelFlag && AUTO_PROBE_AFTER_INDEX && parsedAtLaunch && lastParsed === parsedAtLaunch && piResults)
          void checkWebhookUnchecked(parsedAtLaunch);
        if (!piCancelFlag && AUTO_PROBE_AFTER_INDEX && !partsLeft && parsedAtLaunch && lastParsed === parsedAtLaunch && piResults)
          void autoStorefrontSweep(parsedAtLaunch, probeStorefront);
        // The quick steps (FIX_QUEUE_AUTO_SEND=on): a countdown, then one send through the reviewed path. OFF: the card only.
        if (!piCancelFlag && parsedAtLaunch && lastParsed === parsedAtLaunch && piResults) scheduleAutoSend(parsedAtLaunch);
      });

    return { status: 200, body: { started: true, count: adIds.length } };
  }

  // ════════════════════════════════════════════════════════════════════════════════════
  // ── HTTP routes (handleRoute) ─────────────────────────────────────────────────────
  // Each route block: `if (method === … && pathname === …) { …; return true; }`. Returning
  // false lets hub-server.ts try the next module. Routes (all under /mcp/, grouped by method):
  //   POST upload · skip-webhooks · index-run · live · cancel
  //   GET  datasets · live-count · parts · export · case-stats · today · real-unsafe · journal ·
  //        trend · daily-diff · overnight-diff · state-compare · ba-upgrade · analytics-gaps ·
  //        failures · case-report · check-cdp · last · status   (POST launch-chrome)
  // ════════════════════════════════════════════════════════════════════════════════════
  /**
   * The MCP module's router. @returns true when this module handled the request.
   * Every route answers JSON via `jsonRes` (the export routes answer an .xlsx body).
   */
  async function handleRoute(
    method:   string,
    pathname: string,
    req:      http.IncomingMessage,
    res:      http.ServerResponse,
  ): Promise<boolean> {

    // ── POST /mcp/upload — parse + categorise, return JSON stats ───────────────
    if (method === "POST" && pathname === "/mcp/upload") {
      try {
        log("Reading uploaded file…");
        const buf = await readBodyBuffer(req);
        log(`Received ${(buf.length / 1024).toFixed(1)} KB`);

        // Reset everything derived from the previous dataset — a stale PiRow set must never be read
        // against a new upload.
        const result = parseAndCategorize(buf);
        lastParsed = result; lastParsedAt = Date.now(); lastDatasetKey = "";
        loadedSource = { kind: "upload", buf }; loadedRestored = ""; loadedVersion++;
        piResults  = null;            // reset any prior index run
        partRun    = null;            // an upload is not a part of a split live run
        piBlockedResults = null;
        piOutOfScopeResults = null;

        log(`Parsed sheet "${result.sheetName}" — ${result.allRows.length} rows (sheets: ${result.sheetNames.join(", ")})`);
        if (result.reupload) {
          log(`This file looks like a prior MCP export (has Index + Summary sheets). Its "Index" sheet is already in-scope only, so Removed / Not Safe will be 0. Upload the ORIGINAL export to see those counts.`, "warn");
        }
        if (!result.safetyKey) {
          log(`No SafetyCheckStatus column found — Not Safe count will be 0. Headers: ${result.headers.join(", ")}`, "warn");
        }
        log(`Parsed ${result.allRows.length} total rows`);
        log(`Out of scope removed: ${result.outOfScope.length}`, result.outOfScope.length > 0 ? "warn" : "ok");
        log(`Not eligible removed (CosmosMetadata isEligible ≠ "Eligible"): ${result.notEligible.length} → "Not Eligible (Out of Scope)" sheet`,
            result.notEligible.length > 0 ? "warn" : "ok");
        log(`SafetyCheckStatus not Safe removed: ${result.safetyExcluded.length}`, result.safetyExcluded.length > 0 ? "warn" : "ok");
        log(`In scope by state + eligibility (Index): ${result.inScope.length} — the blocked carve-out is applied after the index run; a blocker outranks the state, Shipped included`, "ok");
        // Analytics project link — printed on EVERY parse, including at zero, so "none" reads
        // as "the check ran and found none" rather than "the check was not made".
        {
          const cg = clarityProjectGaps(result);
          log(`Analytics Project — ${cg.linked} linked · ${cg.missing} MISSING (${cg.missingInScope} in scope) · ${cg.unknown} UNKNOWN` +
              (cg.hasCosmosColumn ? "" : " ⚠ no CosmosMetadata column, so EVERY row is UNKNOWN — nothing here is a finding") +
              ` → "No Analytics Project" sheet`,
              cg.missing > 0 ? "warn" : cg.hasCosmosColumn ? "ok" : "warn");
        }
        log(`EnrichmentStage2 — Failed: ${result.enrichmentFailed.length} · In Progress: ${result.enrichmentInProgress.length} · Missing: ${result.enrichmentMissing.length}`, (result.enrichmentFailed.length + result.enrichmentMissing.length) > 0 ? "warn" : "ok");
        log(`BrandVoice missing: ${result.brandVoiceMissing.length}`,     result.brandVoiceMissing.length > 0 ? "warn" : "ok");
        log(`ClientConfig missing: ${result.clientConfigMissing.length}`, result.clientConfigMissing.length > 0 ? "warn" : "ok");
        log(`In-scope adIDs ready for Product Index check: ${result.inScopeAdIds.length}`, "info");

        lastParsedEvent = { type: "parsed", stats: parsedStats(result), filename: result.filename };
        lastIndexEvent  = null;   // a new dataset makes the old index result meaningless
        broadcast("mcp", lastParsedEvent);
        jsonRes(res, 200, { ok: true, filename: result.filename, stats: parsedStats(result) });
      } catch (e) {
        const msg = String(e instanceof Error ? e.message : e);
        log(`Error: ${msg}`, "err");
        broadcast("mcp", { type: "error", message: msg });
        jsonRes(res, 400, { error: msg });
      }
      return true;
    }

    // ── POST /mcp/skip-webhooks — skip the webhook check of the run ALREADY going ──
    // The launch auto-collect starts a run with no options, so the tick box could not reach
    // it (a second run is refused 409). Batches not yet sent read NOT CHECKED.
    if (method === "POST" && pathname === "/mcp/skip-webhooks") {
      requestWebhookSkip();
      const running = piRunning || liveRunning;
      if (running) log("Skip webhook check requested for the run in progress — batches not yet sent will read NOT CHECKED", "warn");
      jsonRes(res, 200, { ok: true, running });
      return true;
    }

    // ── POST /mcp/index-run — live Product Index enrichment ────────────────────
    if (method === "POST" && pathname === "/mcp/index-run") {
      const qs = new URL(req.url ?? "/", "https://example.invalid").searchParams;
      // ?probeOutOfScope=1 — opt-in sweep of carved-out MCP merchants for merchant-side
      // ingestion blockers. Off by default: it roughly doubles the run.
      // Query flags accept 1 / true / yes (case-insensitive).
      const probeOos = /^(1|true|yes)$/i.test(qs.get("probeOutOfScope") ?? "");
      // ?probeStorefront=1 — opt-in browser confirmation of the "their shop is down"
      // blockers, so a move to Store Unavailable rests on a browser, not on error wording.
      const probeSf  = /^(1|true|yes)$/i.test(qs.get("probeStorefront") ?? "");
      // ?skipWebhooks=1 — do not run the live webhook check; Shopify rows read NOT CHECKED.
      const skipWh   = /^(1|true|yes)$/i.test(qs.get("skipWebhooks") ?? "");
      // Started on its own (not chained from a pull): its own card title (activity.ts).
      if (!liveRunning && !piRunning) { activity = null; activityTitle = `Re-read of the ${lastParsed?.datasetLabel ?? "loaded"} run`; }
      const { status, body } = launchIndexRun(false, probeOos, probeSf, skipWh ? { skipWebhooks: true } : undefined);
      jsonRes(res, status, body);
      return true;
    }

    // ── GET /mcp/datasets — the selectable populations ─────────────────────────
    // The hub's dropdown is rendered from this, so a dataset cannot exist on the server
    // and be missing from the UI (or be offered in the UI and 400 on the server).
    if (method === "GET" && pathname === "/mcp/datasets") {
      jsonRes(res, 200, {
        datasets: Object.entries(LIVE_DATASETS).map(([key, d]) => ({
          key, label: d.label, group: d.group, population: d.population,
          persist: d.persist, bulk: Boolean(d.tuning),
          daily: Boolean(d.daily), rosterMerge: Boolean(d.rosterMerge),
          retriggerOnly: Boolean(d.retriggerOnly),
          ownBaseline: d.baseline === "own",
        })),
      });
      return true;
    }

    // ── GET /mcp/safety-block — the Blocked on Safety worklist of the loaded dataset ──
    if (method === "GET" && pathname === "/mcp/safety-block") {
      if (!lastParsed) { jsonRes(res, 200, { loaded: false }); return true; }
      const rep = safetyBlockRows(lastParsed);
      jsonRes(res, 200, {
        loaded: true, dataset: lastParsed.datasetLabel, total: rep.rows.length,
        byAction: SB_ACTIONS.map(a => ({ action: a, label: SB_ACTION_LABEL[a], n: rep.byAction.get(a) ?? 0 })),
        closed: rep.closedTargets.length, probed: rep.probed, probeRunning: safetyProbeRunning, probeNote: safetyProbeNote(rep),
        rows: rep.rows.map(x => ({ adID: x.adID, action: x.action, label: SB_ACTION_LABEL[x.action], why: x.why, safety: x.safety, probe: x.probe?.verdict ?? "" })),
        merchant: (() => {
          const m = merchantBlockRows(lastParsed);
          return {
            total: m.rows.length, indexed: m.indexed,
            byAction: MB_ACTIONS.map(a => ({ action: a, label: MB_ACTION_LABEL[a], n: m.byAction.get(a) ?? 0 })),
            rows: m.rows.map(x => ({ adID: x.adID, action: x.action, label: MB_ACTION_LABEL[x.action], why: x.why, js: x.js })),
          };
        })(),
      });
      return true;
    }

    // ── POST /mcp/safety-probe — browser-check the Closed* Blocked on Safety storefronts ──
    // Opt-in, separate from the index run (Blocked on Safety is never indexed). The SAME
    // probeStorefronts → site-verdict path as §7d, so a password wall is detected
    // structurally, and a challenge / browser 5xx is REVIEW, never INACCESSIBLE (§7B).
    // A failed or cancelled sweep leaves unvisited adIDs absent ⇒ UNKNOWN on the sheet.
    // ── GET /mcp/fix-queue — DRY RUN of the approval-gated queues (PR B). Sends nothing. ──
    // Redesign Phase 1 — the in-scope list of the LOADED run (no portal call).
    if (method === "GET" && pathname === "/mcp/merchants") {
      if (!lastParsed) { jsonRes(res, 200, { loaded: false, rows: [] }); return true; }
      jsonRes(res, 200, { loaded: true, indexed: !!piResults, pulled: dedupeByAdId(lastParsed.allRows, lastParsed.adIdKey).length,
        steps: WALK_ORDER.map(st => st.group), rows: merchantList(lastParsed, piResults) });
      return true;
    }
    // Redesign Phase 1 — one merchant from the LOADED run (no portal call). 404 = not in the run.
    if (method === "GET" && pathname === "/mcp/merchant") {
      if (!lastParsed) { jsonRes(res, 200, { loaded: false }); return true; }
      const adId = new URL(req.url ?? "/", "https://example.invalid").searchParams.get("adId") ?? "";
      const v = adId.trim() ? merchantView(lastParsed, piResults, adId, buildFixQueue(lastParsed, piResults)) : undefined;
      if (!v) { jsonRes(res, 404, { error: "Not in the loaded run — use Tools › Check a list" }); return true; }
      jsonRes(res, 200, { loaded: true, ...v });
      return true;
    }
    if (method === "GET" && pathname === "/mcp/fix-queue") {
      if (!lastParsed) { jsonRes(res, 200, { loaded: false }); return true; }
      // Yesterday's pull never drives today's cards (midnight reset, 2026-12-17).
      const stale = staleLoadedDay(lastParsedAt);
      if (stale) { jsonRes(res, 200, { loaded: false, staleDay: stale, note: `The loaded pull is from ${stale} — Today resets at midnight. Run today's pull.` }); return true; }
      { const fq = buildFixQueue(lastParsed, piResults), cm = configsSendMode();
        jsonRes(res, 200, { loaded: true, ...fq, autoSend: piResults ? autoSendView(fq) : null, configsSend: { mode: cm, max: configsSendMax(cm, FIRE_BATCH_MAX) } }); }
      return true;
    }
    // ── POST /mcp/fix-queue/auto-send {action:"start"|"skip"} — the quick-step countdown (FIX_QUEUE_AUTO_SEND=on). ──
    //    start = send now (only when the switch is ON; OFF ⇒ 409, review the card instead) · skip = no automatic send this run.
    if (method === "POST" && pathname === "/mcp/fix-queue/auto-send") {
      let body: { action?: string } = {};
      try { body = JSON.parse((await readBodyBuffer(req)).toString("utf8") || "{}"); } catch { /* empty */ }
      if (body.action === "skip") {
        if (fqAuto.timer) { clearTimeout(fqAuto.timer); fqAuto.timer = undefined; }
        fqAuto = { mode: autoSendMode(), phase: "skipped", at: isoNow(), note: "skipped by a person — the Quick steps card can still be reviewed and sent by hand" };
        log("Automatic quick-step send skipped", "info");
        broadcast("mcp", { type: "fq_update" });
        jsonRes(res, 200, { skipped: true });
        return true;
      }
      if (body.action !== "start") { jsonRes(res, 400, { error: 'action must be "start" or "skip"' }); return true; }
      if (portalWritesOff()) { jsonRes(res, 403, writesOffBody("The automatic send")); return true; }
      { const r = autoSendNow("started by a person (Start now)"); jsonRes(res, r.status, r.body); }
      return true;
    }

    // ── PR C: SEND the approved walk steps (re-read → re-decide → POST), then VERIFY ──
    if (method === "GET" && pathname === "/mcp/fix-queue/run") {
      jsonRes(res, 200, { run: fqRun, verifyAfterSec: VERIFY_AFTER_SEC, batchMax: FIRE_BATCH_MAX,
        chains: fqChains, chainRecheckMin: CHAIN_RECHECK_MIN, chainFastFirstSec: CHAIN_FAST_FIRST_SEC, chainFastMaxSec: CHAIN_FAST_MAX_SEC, chainNextAt: fqChainNextDue(), chainMax: CHAIN_MAX,
        runs: fqRunsPast.slice(0, 10), moves: fqMoves, preJobs: fqPreJobs, verifyFirstSec: VERIFY_FIRST_SEC,
        queue: fqJobs.map(j => ({ id: j.id, kind: j.kind, label: j.label, n: j.n, queuedAt: j.queuedAt })), preBatchMax: PRE_BATCH_MAX, moveVerifyAfterSec: MOVE_VERIFY_AFTER_SEC, moveBatchMax: MOVE_BATCH_MAX, moveTargets: BULK_STATUS_TARGETS,
        rfm: fqRfm?.snapshot() ?? null, script: scriptRun, scriptMax: SCRIPT_SEND_MAX, ...pullInfo() });
      return true;
    }
    // ── REVIEW (2026-12-10, ops): the human sees issue + evidence + request; the token gates the write ──
    if (method === "POST" && pathname === "/mcp/fix-queue/review") {
      if (!lastParsed) { jsonRes(res, 400, { error: "Load a dataset first" }); return true; }
      if (staleLoadedDay(lastParsedAt)) { jsonRes(res, 409, { error: `The loaded pull is from ${staleLoadedDay(lastParsedAt)} — Today resets at midnight. Run today's pull before reviewing a send.` }); return true; }
      let body: { kind?: string; items?: string[]; target?: string; source?: string; reason?: string; jobId?: string } = {};
      try { body = JSON.parse((await readBodyBuffer(req)).toString("utf8") || "{}"); } catch { /* empty */ }
      const kinds: ReviewKind[] = ["walk", "readiness", "manual", "move", "pre_upload", "pre_submit", "rfm_send", "chain", "script_send"];
      const kind = kinds.find(k => k === body.kind);
      if (!kind) { jsonRes(res, 400, { error: `kind must be one of ${kinds.join(", ")}` }); return true; }
      const ids = [...new Set((body.items ?? []).map(a => String(a).trim()).filter(Boolean))];
      if (kind !== "pre_submit" && !ids.length) { jsonRes(res, 400, { error: "Nothing ticked" }); return true; }
      const { items, notIn } = fqReviewItems(kind, ids, body);
      if (notIn.length) { jsonRes(res, 400, { error: `Not in the current queue: ${notIn.slice(0, 5).join(", ")} — rebuild the queue` }); return true; }
      const e = createReview(fqReviews, kind, items);
      if (!e) { jsonRes(res, 400, { error: "Nothing to review" }); return true; }
      jsonRes(res, 200, { token: e.token, kind, items: e.items, expiresAt: new Date(Date.parse(e.at) + REVIEW_TTL_MIN * 60_000).toISOString() });
      return true;
    }
    // ── PR H: DONE check — Readiness all green + Onboarding completed (+ batch check). READ-ONLY. ──
    // Re-read these merchants (2026-12-17) — read only on the portal; replaces just their rows in the loaded run.
    if (method === "GET" && pathname === "/mcp/reread") { jsonRes(res, 200, { running: rereadRunning, last: lastReread, max: REREAD_MAX }); return true; }
    if (method === "POST" && pathname === "/mcp/reread") {
      let body: { adIds?: string[] } = {};
      try { body = JSON.parse((await readBodyBuffer(req)).toString("utf8") || "{}"); } catch { /* empty */ }
      const ids = [...new Set((body.adIds ?? []).map(a => String(a).trim()).filter(Boolean))];
      if (!ids.length) { jsonRes(res, 400, { error: "No adID given" }); return true; }
      if (ids.length > REREAD_MAX) { jsonRes(res, 400, { error: `At most ${REREAD_MAX} per re-read (${ids.length} given) — a bigger list is a pull` }); return true; }
      if (lastParsed) {
        const known = new Set(dedupeByAdId(lastParsed.allRows, lastParsed.adIdKey).map(r => cellVal(r, lastParsed!.adIdKey).toLowerCase()));
        const notIn = ids.filter(a => !known.has(a.toLowerCase()));
        if (notIn.length) { jsonRes(res, 400, { error: `Not in the loaded dataset: ${notIn.slice(0, 5).join(", ")}` }); return true; }
      }
      { const r = startReread(ids); jsonRes(res, r.status, r.body); }
      return true;
    }
    if (method === "POST" && pathname === "/mcp/fix-queue/done-check") {
      let body: { items?: string[]; batch?: boolean } = {};
      try { body = JSON.parse((await readBodyBuffer(req)).toString("utf8") || "{}"); } catch { /* empty */ }
      const ids = [...new Set((body.items ?? []).map(a => String(a).trim()).filter(Boolean))];
      if (!ids.length) { jsonRes(res, 400, { error: "No adID given" }); return true; }
      if (ids.length > 200) { jsonRes(res, 400, { error: `At most 200 per DONE check (${ids.length} given)` }); return true; }
      if (lastParsed) {
        const known = new Set(dedupeByAdId(lastParsed.allRows, lastParsed.adIdKey).map(r => cellVal(r, lastParsed!.adIdKey).toLowerCase()));
        const notIn = ids.filter(a => !known.has(a.toLowerCase()));
        if (notIn.length) { jsonRes(res, 400, { error: `Not in the loaded dataset: ${notIn.slice(0, 5).join(", ")}` }); return true; }
      }
      { const r = startDoneCheck(ids, body.batch !== false); jsonRes(res, r.status, r.body); }
      return true;
    }
    // ── PR H: ESCALATION — candidates (what the tools cannot fix) · record (approval) · export ──
    // Coverage (2026-12-11): every issue in the export → which lane holds it, or UNCOVERED / INVESTIGATING by name.
    if (method === "GET" && pathname === "/mcp/fix-queue/coverage") {
      if (!lastParsed) { jsonRes(res, 200, { loaded: false, note: "No dataset loaded — coverage is UNKNOWN, not complete" }); return true; }
      if (!piResults) { jsonRes(res, 200, { loaded: true, indexed: false, note: "No index run yet — the export has no issue snapshot to check against; coverage is UNKNOWN" }); return true; }
      try {
        // Every input the lanes read: the dataset, the index, each probe set, and the two append-only
        // files (ledger → history / escalations; escalations file). fqChanged() also drops the cache.
        const ledgerN = (() => { try { return loadLedger().length; } catch { return -1; } })();
        const escN = (() => { try { return loadEscalations().length; } catch { return -1; } })();
        const keys = [lastParsed, piResults, jsuProbes, bomWhProbes, wsProbes, storefrontProbes, safetyProbes, ledgerN, escN];
        const fresh = covCache && Date.now() - covCache.at < COV_CACHE_MS && covCache.keys.every((k, i) => k === keys[i]);
        if (!fresh) {
          const q = buildFixQueue(lastParsed, piResults);
          const cov = fixQueueCoverage(lastParsed, piResults, q, fqEscalationCandidates());
          covCache = { keys, at: Date.now(), body: { loaded: true, indexed: true, dataset: q.dataset, builtAt: q.builtAt, ...cov } };
        }
        // ?summary=1 (the Overview): counts, signatures and the split — not the per-merchant lists.
        const body = covCache!.body as Coverage & Record<string, unknown>;
        if (new URL(req.url ?? "/", "https://example.invalid").searchParams.get("summary") === "1") {
          const { uncovered, investigating, ...rest } = body;
          jsonRes(res, 200, { ...rest, summary: true, uncoveredCount: uncovered.length, investigatingCount: investigating.length });
        } else jsonRes(res, 200, body);
      } catch (e) { jsonRes(res, 500, { error: String(e).split("\n")[0] }); }
      return true;
    }
    if (method === "GET" && (pathname === "/mcp/fix-queue/escalations" || pathname === "/mcp/fix-queue/escalations.xlsx")) {
      let recorded: ReturnType<typeof loadEscalations> | null = null, note = "";
      try { recorded = loadEscalations(); } catch (e) { note = `escalation record unreadable — UNKNOWN: ${String(e).split("\n")[0]}`; }
      if (pathname.endsWith(".xlsx")) {
        if (!recorded) { jsonRes(res, 500, { error: note }); return true; }
        const open = recorded.filter(e => e.status === "OPEN");
        const H = ["Recorded", "Owner", "Team", "adID", "Platform", "Issue", "Step", "Evidence (verbatim)"];
        const aoa = (list: typeof open) => [H, ...list.map(e => [new Date(e.recordedAt).toLocaleString(), e.owner, e.team, e.adID, e.platform, e.issue, e.step, e.evidence])];
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa(open)), "All OPEN");
        for (const owner of [...new Set(open.map(e => e.owner))].sort())
          XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa(open.filter(e => e.owner === owner))), owner.slice(0, 31).replace(/[\\/?*[\]:]/g, "_"));
        res.writeHead(200, { "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          "Content-Disposition": `attachment; filename="${localDay()}_Escalations.xlsx"` });
        res.end(writeXlsx(wb));
        return true;
      }
      jsonRes(res, 200, { candidates: lastParsed ? fqEscalationCandidates() : [], recorded: recorded ?? [], recordReadable: !!recorded, note, done: fqDone,
        owners: escalationOwnerChoices() });
      return true;
    }
    if (method === "POST" && pathname === "/mcp/fix-queue/escalations/record") {
      if (!lastParsed) { jsonRes(res, 400, { error: "Load a dataset first" }); return true; }
      let body: { keys?: string[]; confirm?: string; owners?: Record<string, string> } = {};
      try { body = JSON.parse((await readBodyBuffer(req)).toString("utf8") || "{}"); } catch { /* empty */ }
      if (body.confirm !== "RECORD") { jsonRes(res, 400, { error: 'Recording needs confirm:"RECORD"' }); return true; }
      const picks = body.owners && typeof body.owners === "object" ? body.owners : {};
      const cand = new Map(fqEscalationCandidates().map(c => [c.key, c]));
      const keys = [...new Set(body.keys ?? [])];
      const notC = keys.filter(k => !cand.has(k));
      if (!keys.length) { jsonRes(res, 400, { error: "Nothing ticked" }); return true; }
      if (notC.length) { jsonRes(res, 400, { error: `Not a current escalation candidate: ${notC.slice(0, 3).join(", ")}` }); return true; }
      // A picked owner (the sheet's per-item / per-group choice) must be one of the known roles.
      const items = keys.map(k => withOwner(cand.get(k)!, picks[k]));
      const badPick = keys.filter((_, i) => !items[i]);
      if (badPick.length) { jsonRes(res, 400, { error: `Not a known owner for: ${badPick.slice(0, 3).join(", ")}` }); return true; }
      // An UNKNOWN owner is never recorded: a person picks one first (§2c Escalation; the UI already disables it, 2026-12-17).
      const noOwner = keys.filter((_, i) => !items[i]!.owner || /^unknown$/i.test(String(items[i]!.owner)));
      if (noOwner.length) { jsonRes(res, 400, { error: `Owner UNKNOWN — pick one before recording: ${noOwner.slice(0, 3).join(", ")}` }); return true; }
      try {
        const r = recordEscalations(items as EscCandidate[]);
        log(`Escalations: ${r.recorded.length} recorded${r.skipped.length ? ` · ${r.skipped.length} already OPEN` : ""}`, "ok");
        jsonRes(res, 200, r);
      } catch (e) { jsonRes(res, 500, { error: `Escalation record unreadable — nothing recorded: ${String(e).split("\n")[0]}` }); }
      broadcast("mcp", { type: "fq_update" });
      return true;
    }
    // ── PR G: what the Fix Queue wrote on a day (ledgers + the saved verify state). Read-only. ──
    if (method === "GET" && (pathname === "/mcp/fix-queue/history" || pathname === "/mcp/fix-queue/history.xlsx")) {
      const q = new URL(req.url ?? "/", "https://example.invalid").searchParams.get("day") ?? "";
      const day = /^\d{4}-\d{2}-\d{2}$/.test(q) ? q : localDay();
      let state: FqState | null = null, stateNote = "";
      try { state = day === localDay() ? { day, savedAt: "", run: fqRun, runs: fqRunsPast, moves: fqMoves, preJobs: fqPreJobs } : loadFqState(day); }
      catch (e) { stateNote = `saved state unreadable — re-checks UNKNOWN: ${String(e).split("\n")[0]}`; }
      // Several operators: their re-checks too (read-only), so a teammate's send is not read as "not re-checked".
      const team = teamFqStates(day);
      if (team.states.length) state = mergeFqStates(day, [state, ...team.states]);
      if (team.unread.length) stateNote = [stateNote, `a teammate's saved state is unreadable (${team.unread.join(", ")}) — their re-checks UNKNOWN`].filter(Boolean).join(" · ");
      let rfmLedger: ReturnType<typeof loadRfmLedger> | null = null, rfmNote = "";
      try { rfmLedger = loadRfmLedger(); } catch (e) { rfmNote = `off-waitlist ledger unreadable — emails UNKNOWN: ${String(e).split("\n")[0]}`; }
      const h = fqDayHistory(day, loadLedger(), rfmLedger, state, day === localDay() ? fqChains : []);
      const notes = [stateNote, rfmNote].filter(Boolean);
      if (!pathname.endsWith(".xlsx")) { jsonRes(res, 200, { ...h, notes, ...(day === localDay() ? pullInfo() : { pull: null, pullLabels: pullInfo().pullLabels }) }); return true; }
      const wb = XLSX.utils.book_new();
      const KIND: Record<string, string> = { walk: "Retrigger step", webhooks: "Webhooks", move: "Status move", pre_onboarding: "Pre-onboarding", email: "Off-waitlist email" };
      XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
        [`Fix Queue — ${day}`], [],
        ["What", "Count"], ...Object.entries(h.counts).map(([k, n]) => [KIND[k] ?? k, n]),
        [], ["Total", h.rows.length], [],
        // Sends per state, as recorded at the send (2026-12-18). Older entries carry none: UNKNOWN (not recorded).
        ["State at send", "Count"],
        ...[...h.rows.reduce((m, r) => m.set(r.state || "UNKNOWN (not recorded)", (m.get(r.state || "UNKNOWN (not recorded)") ?? 0) + 1), new Map<string, number>())]
          .sort((a, b) => b[1] - a[1]),
        [],
        ...(notes.length ? notes.map(n => [n]) : [["Re-check blank = not re-checked (UNKNOWN), never a pass."]]),
      ]), "Summary");
      XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
        ["Time", "adID", "Kind", "What", "Re-check", "State at send", "Pull"],
        ...h.rows.map(r => [new Date(r.at).toLocaleString(), r.adID, KIND[r.kind] ?? r.kind, r.what, r.verify || "not re-checked",
          r.state || "UNKNOWN (not recorded)", r.dataset ? (pullInfo().pullLabels[r.dataset] ?? r.dataset) : "UNKNOWN (not recorded)"]),
      ]), "Writes");
      res.writeHead(200, { "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="${day}_Fix-Queue.xlsx"` });
      res.end(writeXlsx(wb));
      return true;
    }
    // ── PR F: READY FOR MERCHANT — Preview (approval 1, no email) · Send previewed (approval 2) ──
    if (method === "POST" && pathname === "/mcp/fix-queue/rfm") {
      if (!lastParsed) { jsonRes(res, 400, { error: "Load a dataset first" }); return true; }
      if (!fqRfm) { jsonRes(res, 500, { error: "The off-waitlist sender is not attached" }); return true; }
      { const busy = fqBusy(); if (busy) { jsonRes(res, 409, { error: busy }); return true; } }
      let body: { mode?: string; items?: string[]; confirm?: string } = {};
      try { body = JSON.parse((await readBodyBuffer(req)).toString("utf8") || "{}"); } catch { /* empty */ }
      const send = body.mode === "send";
      if (!send && body.mode !== "preview") { jsonRes(res, 400, { error: 'mode must be "preview" or "send"' }); return true; }
      if (send && body.confirm !== "SEND") { jsonRes(res, 400, { error: 'Send needs confirm:"SEND"' }); return true; }
      if (send && portalWritesOff()) { jsonRes(res, 403, writesOffBody("The off-waitlist email")); return true; }
      const rec = new Set(buildFixQueue(lastParsed, piResults).readyForMerchant.map(a => a.toLowerCase()));
      const ids = (body.items ?? []).map(a => String(a).trim()).filter(Boolean);
      const notRec = ids.filter(a => !rec.has(a.toLowerCase()));
      if (notRec.length) { jsonRes(res, 400, { error: `Not Ready for Merchant in the loaded dataset: ${notRec.slice(0, 5).join(", ")}` }); return true; }
      if (send) { const no = takeReview(fqReviews, (body as { reviewToken?: unknown }).reviewToken, "rfm_send", ids); if (no) { jsonRes(res, 403, { error: no }); return true; } }
      let keep = ids;
      const leftOut: { adId: string; why: string }[] = [];
      if (send) {
        // Re-read every state first: a merchant moved since the dataset was loaded is not mailed.
        try {
          const s = await connectPortal();
          if (!s.page) { jsonRes(res, 502, { error: `State re-read failed — nothing sent: ${s.fatal}` }); return true; }
          const got = await searchBrands(s.page, ids);
          keep = [];
          for (const a of ids) {
            const st = got.get(a.toLowerCase());
            const raw = st ? (st.Status ?? st.status) : undefined;
            const now = raw === undefined || raw === null ? undefined : String(raw);
            if (now === undefined) leftOut.push({ adId: a, why: "state could not be re-read — UNKNOWN, not sent" });
            else if (!RFM_STATE_RE.test(now.trim())) leftOut.push({ adId: a, why: `now ${now || "(blank)"}, not Ready for Merchant — not sent` });
            else keep.push(a);
          }
        } catch (e) { jsonRes(res, 502, { error: `State re-read failed — nothing sent: ${String(e).split("\n")[0]}` }); return true; }
        if (!keep.length) { jsonRes(res, 400, { error: "Nothing to send — no ticked merchant is still Ready for Merchant", refused: leftOut }); return true; }
      }
      const r = fqRfm.start(keep, !send, send, "fix-queue");
      const refused = [...leftOut, ...(r.refused ?? [])];
      for (const x of refused) log(`Off-waitlist: ${x.adId} not sent — ${x.why}`, "warn");
      if (!r.ok) { jsonRes(res, r.status, { error: r.error, refused }); return true; }
      log(`Off-waitlist ${send ? "SEND" : "preview"}: ${r.count} merchant(s), one at a time${refused.length ? ` · ${refused.length} refused` : ""}`, "ok");
      jsonRes(res, 200, { started: true, count: r.count, dryRun: r.dryRun, refused });
      return true;
    }
    // ── The Script Email, sent by the hub after the review (2026-12-17, script-send.ts) ──
    if (method === "POST" && pathname === "/mcp/fix-queue/script") {
      if (portalWritesOff()) { jsonRes(res, 403, writesOffBody("The Script email")); return true; }
      if (!lastParsed) { jsonRes(res, 400, { error: "Load a dataset first" }); return true; }
      if (scriptRun?.running) { jsonRes(res, 409, { error: "A Script email send is already running" }); return true; }
      let body: { items?: string[]; confirm?: string; reviewToken?: unknown } = {};
      try { body = JSON.parse((await readBodyBuffer(req)).toString("utf8") || "{}"); } catch { /* empty */ }
      if (body.confirm !== "SEND") { jsonRes(res, 400, { error: 'Send needs confirm:"SEND"' }); return true; }
      const ids = [...new Set((body.items ?? []).map(a => String(a).trim()).filter(Boolean))];
      if (!ids.length) { jsonRes(res, 400, { error: "Nothing ticked" }); return true; }
      if (ids.length > SCRIPT_SEND_MAX) { jsonRes(res, 400, { error: `At most ${SCRIPT_SEND_MAX} per send (${ids.length} given)` }); return true; }
      const lp = lastParsed;
      const onCard = new Set(buildFixQueue(lp, piResults).notices.filter(n => n.card === "script_email").map(n => n.adID.toLowerCase()));
      const off = ids.filter(a => !onCard.has(a.toLowerCase()));
      if (off.length) { jsonRes(res, 400, { error: `Not on the Script Email card now: ${off.slice(0, 5).join(", ")} — rebuild the queue and review again; nothing sent` }); return true; }
      { const no = takeReview(fqReviews, body.reviewToken, "script_send", ids); if (no) { jsonRes(res, 403, { error: no }); return true; } }
      const loadedState = new Map(dedupeByAdId(lp.allRows, lp.adIdKey).map(r => [cellVal(r, lp.adIdKey).toLowerCase(), cellVal(r, lp.statusKey)]));
      scriptRun = { running: true, startedAt: isoNow(), rows: [] };
      log(`Script email: ${ids.length} merchant(s), one page at a time on Analytics — re-read first; SENT only on Analytics's own answer`, "info");
      void (async () => {
        const run = scriptRun!;
        const push = (r: ScriptRow) => { run.rows.push(r); broadcast("mcp", { type: "script_row", row: r }); log(`Script email ${r.adId}: ${r.outcome} — ${r.detail}`, r.outcome === "SENT" ? "ok" : r.outcome === "UNKNOWN" || r.outcome === "FAILED" ? "err" : "warn"); };
        try {
          // A manual tool: Analytics's page on screen, never in a hidden (headless) Chrome (2026-12-23, ops).
          const shown = await ensureVisibleChrome("Script email", log);
          if (!shown.ok) { for (const a of ids) push({ adId: a, outcome: "NOT SENT", detail: `nothing clicked — ${shown.why}`, at: isoNow() }); return; }
          // Fresh list rows (state + IsJSEnabled), the ledger and the UNKNOWN file — all read before the first click.
          const s = await connectPortal();
          const fresh = s.page ? await searchBrands(s.page, ids).catch(() => null) : null;
          let ledger: Record<string, { outcome: string; at: string }> | null = null;
          let unknown: ReturnType<typeof loadScriptUnknown> | null = null;
          try { ledger = Object.fromEntries(Object.values(loadEmailLedger()).filter(e => e.type === "script").map(e => [String(e.adId).toLowerCase(), e])); } catch { ledger = null; }
          try { unknown = loadScriptUnknown(); } catch { unknown = null; }
          if (!ledger || !unknown) {
            for (const a of ids) push({ adId: a, outcome: "NOT SENT", detail: `the ${!ledger ? "Script email ledger" : "UNKNOWN list"} could not be read — nothing sent`, at: isoNow() });
            return;
          }
          for (const a of ids) {
            const k = a.toLowerCase();
            const it = fresh?.get(k);
            const rawJs = it ? (it.IsJSEnabled ?? it.isJSEnabled) : undefined;
            const g = scriptSendGate({ loadedState: loadedState.get(k) ?? "", freshState: it ? String(it.Status ?? it.status ?? "") : undefined,
              freshJs: !it ? undefined : rawJs === null || rawJs === undefined ? "" : String(rawJs).trim().toLowerCase(),
              ledgered: ledger[k] ? `${ledger[k].outcome} at ${ledger[k].at}` : undefined, unknownAt: unknown[k]?.at });
            if (!g.ok) { push({ adId: a, outcome: "NOT SENT", detail: g.why, at: isoNow() }); continue; }
            const r = await sendScriptOne(a, { openPage: openScriptPage, sleep: ms => new Promise(res => setTimeout(res, ms)) });
            // The ledgers: SENT / ALREADY SENT ⇒ sent · NO PROJECT / FAILED ⇒ rejected (verbatim) · UNKNOWN ⇒ the UNKNOWN list.
            try {
              if (r.outcome === "SENT" || r.outcome === "ALREADY SENT") recordEmail("script", [a], "sent");
              else if (r.outcome === "NO PROJECT" || r.outcome === "FAILED") recordEmail("script", [a], "rejected", r.detail);
              else if (r.outcome === "UNKNOWN") { const u = loadScriptUnknown(); u[k] = { at: r.at, why: r.detail }; saveScriptUnknown(u); unknown[k] = u[k]; }
            } catch (e) { r.detail = `${r.detail} · ⚠ NOT RECORDED: ${String(e).split("\n")[0]} — record it by hand before any other send`; }
            push(r);
          }
        } catch (e) {
          log(`Script email run stopped: ${String(e).split("\n")[0]}`, "err");
        } finally {
          run.running = false; run.endedAt = isoNow();
          covCache = null; fqQueueCache = null; broadcast("mcp", { type: "fq_update" });
        }
      })();
      jsonRes(res, 200, { started: true, count: ids.length });
      return true;
    }
    // ── PR E: PRE-ONBOARDING CHECK — upload (approval 1) · submit (approval 2) · results (read) ──
    if (method === "POST" && pathname.startsWith("/mcp/fix-queue/pre/")) {
      const step = pathname.slice("/mcp/fix-queue/pre/".length);
      if (!["upload", "submit", "results"].includes(step)) { jsonRes(res, 404, { error: "unknown step" }); return true; }
      if (step !== "results" && portalWritesOff()) { jsonRes(res, 403, writesOffBody(`Pre-onboarding ${step}`)); return true; }
      if (!lastParsed) { jsonRes(res, 400, { error: "Load a dataset first" }); return true; }
      { const busy = fqBusy(); if (busy) { jsonRes(res, 409, { error: busy }); return true; } }
      let body: { id?: string; items?: string[]; lightMode?: boolean; confirm?: string } = {};
      try { body = JSON.parse((await readBodyBuffer(req)).toString("utf8") || "{}"); } catch { /* empty */ }
      let job: PreJob | undefined;
      let ids: string[] = [];
      if (step === "upload") {
        if (body.confirm !== "UPLOAD") { jsonRes(res, 400, { error: 'Upload needs confirm:"UPLOAD"' }); return true; }
        const rec = new Set(buildFixQueue(lastParsed, piResults).preOnboarding.map(p => p.adID));
        ids = [...new Set((body.items ?? []).map(String).filter(Boolean))];   // a ticked id twice ⇒ once in the .txt
        const notRec = ids.filter(a => !rec.has(a));
        if (notRec.length) { jsonRes(res, 400, { error: `Not a PRE-ONBOARDING CHECK row in the loaded dataset: ${notRec.slice(0, 5).join(", ")}` }); return true; }
        { const no = takeReview(fqReviews, (body as { reviewToken?: unknown }).reviewToken, "pre_upload", ids); if (no) { jsonRes(res, 403, { error: no }); return true; } }
      } else {
        job = fqPreJobs.find(j => j.id === body.id);
        if (!job) { jsonRes(res, 404, { error: "No such pre-onboarding job" }); return true; }
        if (step === "submit" && body.confirm !== "SUBMIT") { jsonRes(res, 400, { error: 'Submit needs confirm:"SUBMIT"' }); return true; }
        if (step === "submit") { const no = takeReview(fqReviews, (body as { reviewToken?: unknown }).reviewToken, "pre_submit", [job.id]); if (no) { jsonRes(res, 403, { error: no }); return true; } }
      }
      fqPreBusy = true;
      jsonRes(res, 200, { started: true });
      (async () => {
        try {
          const s = await connectPortal();
          if (!s.page) {
            if (job) job.note = String(s.fatal); else log(`Pre-onboarding: ${s.fatal}`, "err");
            return;
          }
          const deps = fqPreDeps(s.page, (t, c) => log(t, c ?? "info"));
          if (step === "upload") fqPreJobs = [await uploadPreList(ids, deps, !!body.lightMode), ...fqPreJobs].slice(0, 20);
          else if (step === "submit") await submitPreJob(job!, deps);
          else await readPreResults(job!, deps);
        } catch (e) {
          const m = String(e).split("\n")[0];
          if (job) job.note = m;
          log(`Pre-onboarding ${step} failed: ${m}`, "err");
        } finally { fqPreBusy = false; fqChanged(); }
      })();
      return true;
    }

    // ── PR D: SEND one approved status-move batch (bulk-status-change), then VERIFY ──
    if (method === "POST" && (pathname === "/mcp/fix-queue/move" || pathname === "/mcp/fix-queue/move-verify")) {
      if (pathname === "/mcp/fix-queue/move" && portalWritesOff()) { jsonRes(res, 403, writesOffBody("The status move")); return true; }
      if (!lastParsed) { jsonRes(res, 400, { error: "Load a dataset first" }); return true; }
      // A SEND that finds the writer busy is queued (below); only the re-check is refused while busy.
      if (pathname === "/mcp/fix-queue/move-verify") { const busy = fqBusy(); if (busy) { jsonRes(res, 409, { error: busy }); return true; } }
      let body: { id?: string; target?: string; source?: string; reason?: string; items?: { adID: string }[]; confirm?: string } = {};
      try { body = JSON.parse((await readBodyBuffer(req)).toString("utf8") || "{}"); } catch { /* empty */ }
      const isSend = pathname.endsWith("/move");
      let run: FqMoveRun | undefined;
      if (isSend) {
        if (body.confirm !== "SEND") { jsonRes(res, 400, { error: 'Writes need confirm:"SEND"' }); return true; }
        // Only merchants the CURRENT queue recommends for this target + source — never an arbitrary id.
        const rec = new Map(buildFixQueue(lastParsed, piResults).move
          .filter(m => m.target === body.target && m.source === body.source).map(m => [m.adID, m]));
        const asked = [...new Set((body.items ?? []).map(i => String(i?.adID ?? "")).filter(Boolean))];   // never one adID twice
        const notRec = asked.filter(a => !rec.has(a));
        if (notRec.length) { jsonRes(res, 400, { error: `Not recommended for ${body.target} from ${body.source} in the loaded dataset: ${notRec.slice(0, 5).join(", ")}${notRec.length > 5 ? " …" : ""}` }); return true; }
        const refusal = moveBatchRefusal({ target: String(body.target ?? ""), source: String(body.source ?? ""), reason: String(body.reason ?? ""),
          items: asked.map(a => ({ adID: a, from: "" })) });
        if (refusal) { jsonRes(res, 400, { error: refusal }); return true; }
        { const no = takeReview(fqReviews, (body as { reviewToken?: unknown }).reviewToken, "move", asked); if (no) { jsonRes(res, 403, { error: no }); return true; } }
        const mvTarget = String(body.target), mvSource = String(body.source), mvReason = String(body.reason ?? ""), mvPull = currentPullKey();
        const q = fqEnqueue("move", `move ${asked.length} → ${mvTarget}`, asked.length, (jobId: string) => {
        const r: FqMoveRun = { jobId, id: `mv-${Date.now()}`, at: new Date().toISOString(), target: mvTarget, source: mvSource,
          reason: mvReason, running: true, verifying: false, verifyAt: "", rows: [], note: "", dataset: mvPull };
        fqMoves = [r, ...fqMoves].slice(0, 20);
        fqChanged();   // the batch record exists before anything is sent
        (async () => {
          try {
            const s = await connectPortal();
            if (!s.page) { r.note = String(s.fatal); return; }
            r.rows = await fireMoveBatch({ target: r.target, source: r.source, reason: r.reason,
              items: asked.map(a => ({ adID: a, from: rec.get(a)!.from })) }, fqMoveDeps(s.page, (t, c) => log(t, c ?? "info")));
            if (r.rows.some(x => x.outcome === "sent")) {
              r.verifyAt = new Date(Date.now() + MOVE_VERIFY_AFTER_SEC * 1000).toISOString();
              setTimeout(async () => {
                if (r.verifying) return;
                r.verifying = true; fqChanged();
                try { const s2 = await connectPortal(); if (s2.page) await verifyMoves(r.rows, fqMoveDeps(s2.page, log)); else r.note = `Verify: ${s2.fatal}`; }
                finally { r.verifying = false; fqChanged(); }
              }, MOVE_VERIFY_AFTER_SEC * 1000);
            }
          } catch (e) { r.note = String(e).split("\n")[0]; log(`Status move failed: ${r.note}`, "err"); }
          finally { r.running = false; fqChanged(); }
        })();
        });
        jsonRes(res, 200, { ...q, items: asked.length });
        return true;
      }
      run = fqMoves.find(m => m.id === body.id);
      if (!run) { jsonRes(res, 404, { error: "No such move batch" }); return true; }
      const r = run;
      r.verifying = true; fqChanged();
      jsonRes(res, 200, { started: true });
      (async () => {
        try { const s = await connectPortal(); if (s.page) await verifyMoves(r.rows, fqMoveDeps(s.page, log)); else r.note = `Verify: ${s.fatal}`; }
        catch (e) { r.note = String(e).split("\n")[0]; }
        finally { r.verifying = false; fqChanged(); }
      })();
      return true;
    }
    // ── 2026-12-16 (fix-chain.ts): RUN ALL MISSING STEPS IN ORDER — one approval per merchant, one step per re-check ──
    if (method === "POST" && pathname === "/mcp/fix-queue/chain/start") {
      if (portalWritesOff()) { jsonRes(res, 403, writesOffBody("The step chain")); return true; }
      if (!lastParsed || !piResults) { jsonRes(res, 400, { error: "Load a dataset and run the index first" }); return true; }
      { const busy = fqBusy(); if (busy) { jsonRes(res, 409, { error: busy }); return true; } }
      let body: { items?: unknown[]; priorities?: unknown; confirm?: string; reviewToken?: unknown } = {};
      try { body = JSON.parse((await readBodyBuffer(req)).toString("utf8") || "{}"); } catch { /* empty */ }
      if (body.confirm !== "SEND") { jsonRes(res, 400, { error: 'Writes need confirm:"SEND"' }); return true; }
      const ids = [...new Set((body.items ?? []).map(a => String(a ?? "").trim()).filter(Boolean))];
      if (!ids.length) { jsonRes(res, 400, { error: "No approved merchant" }); return true; }
      if (ids.length > CHAIN_MAX) { jsonRes(res, 400, { error: `At most ${CHAIN_MAX} merchants per chain approval (${ids.length} ticked) — nothing started` }); return true; }
      const q = buildFixQueue(lastParsed, piResults);
      const stepsOf = new Map(q.walk.filter(w => w.chainSteps?.length).map(w => [w.adID.toLowerCase(), { adID: w.adID, steps: w.chainSteps! }]));
      const off = ids.filter(a => !stepsOf.has(a.toLowerCase()));
      if (off.length) { jsonRes(res, 400, { error: `No step chain on Today now: ${off.slice(0, 5).join(", ")} — rebuild the queue and review again; nothing started` }); return true; }
      { const no = takeReview(fqReviews, body.reviewToken, "chain", ids); if (no) { jsonRes(res, 403, { error: no }); return true; } }
      const pr = fqParsePriorities(body.priorities);
      const priorities = pr.length ? pr : DEFAULT_PRIORITIES;
      const now = new Date();
      for (const a of ids) {
        const { adID, steps } = stepsOf.get(a.toLowerCase())!;
        fqChains = fqChains.filter(c => c.adID.toLowerCase() !== adID.toLowerCase());
        const c: Chain = { adID, steps, fired: [], approvedAt: now.toISOString(), day: now.toDateString(), priorities,
          status: "running", why: "Approved — first re-check now", progressAt: now.toISOString(), checksSince: 0, log: [] };
        fqChains.unshift(c);
        fqChainNote(c, "approved", `${steps.map(k => CHAIN_LABEL[k] ?? k).join(" › ")}, then Waitlisted if Pending Analysis and the rule passes`, undefined, now.toISOString());
      }
      fqChains = fqChains.slice(0, 200);
      fqChainSave();
      jsonRes(res, 200, { started: true, merchants: ids.length, recheckMin: CHAIN_RECHECK_MIN, fastFirstSec: CHAIN_FAST_FIRST_SEC, fastMaxSec: CHAIN_FAST_MAX_SEC });
      log(`Step chain: ${ids.length} merchant(s) approved — each next step goes as soon as a re-read shows the one before it done (re-read ${CHAIN_FAST_FIRST_SEC}s after a send, backing off to ${Math.round(CHAIN_FAST_MAX_SEC / 60)} min), today only`, "info");
      fqChainSchedule();
      fqChainTick().catch(e => log(`Step chain re-check failed: ${String(e).split("\n")[0]}`, "err"));
      return true;
    }
    // Cancel queued sends (all, or one by id) and the rest of the send that is running (2026-12-29). Nothing is written.
    if (method === "POST" && pathname === "/mcp/fix-queue/cancel") {
      let body: { id?: unknown } = {};
      try { body = JSON.parse((await readBodyBuffer(req)).toString("utf8") || "{}"); } catch { /* empty */ }
      const id = String(body.id ?? "").trim();
      const before = fqJobs.length;
      fqJobs = id ? fqJobs.filter(j => j.id !== id) : [];
      const dropped = before - fqJobs.length;
      const stopping = !id && !!fqRun?.running;
      if (stopping) fqCancelFlag = true;
      log(`Send queue: cancelled by you — ${dropped} queued send${dropped === 1 ? "" : "s"} dropped${stopping ? "; the running send stops before its next merchant (what was sent stays sent and is re-checked)" : ""}`, "warn");
      fqChanged();
      jsonRes(res, 200, { dropped, stopping });
      return true;
    }
    if (method === "POST" && pathname === "/mcp/fix-queue/chain/stop") {
      let body: { items?: unknown[] } = {};
      try { body = JSON.parse((await readBodyBuffer(req)).toString("utf8") || "{}"); } catch { /* empty */ }
      const ids = new Set((body.items ?? []).map(a => String(a ?? "").trim().toLowerCase()).filter(Boolean));
      let n = 0;
      for (const c of fqChains) if (chainActive(c) && (!ids.size || ids.has(c.adID.toLowerCase()))) { fqChainEnd(c, "stopped", "Stopped by you — nothing more is sent", false); n++; }
      fqChainSave();
      if (!fqChains.some(chainActive)) fqChainUnschedule();
      fqChanged();
      jsonRes(res, 200, { stopped: n });
      return true;
    }
    // The chain log (2026-12-16): what the tool did, per merchant — newest first. ?adID= for one merchant.
    if (method === "GET" && pathname === "/mcp/fix-queue/chain/log") {
      const u = new URL(req.url ?? "", "https://example.invalid");
      const adID = u.searchParams.get("adID") ?? undefined;
      const limit = Math.min(Number(u.searchParams.get("limit")) || 500, 5000);
      const logAns = readChainLog({ adID, limit });
      if (u.searchParams.get("view") === "html") {   // readable page (2026-12-18); redacted like every answer
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(redactSecrets(chainLogHtml(logAns.entries, logAns.unreadable)));
        return true;
      }
      jsonRes(res, 200, logAns);
      return true;
    }
    if (method === "POST" && pathname === "/mcp/fix-queue/chain/recheck") {
      if (!fqChains.some(chainActive)) { jsonRes(res, 400, { error: "No step chain is running" }); return true; }
      { const busy = fqBusy(); if (busy) { jsonRes(res, 409, { error: busy }); return true; } }
      jsonRes(res, 200, { started: true });
      fqChainTick(true).catch(e => log(`Step chain re-check failed: ${String(e).split("\n")[0]}`, "err"));
      return true;
    }
    if (method === "POST" && (pathname === "/mcp/fix-queue/fire" || pathname === "/mcp/fix-queue/verify")) {
      if (pathname === "/mcp/fix-queue/fire" && portalWritesOff()) { jsonRes(res, 403, writesOffBody("The retrigger")); return true; }
      if (!lastParsed || !piResults) { jsonRes(res, 400, { error: "Load a dataset and run the index first" }); return true; }
      // A SEND that finds the writer busy is queued (below); only "Re-check now" is refused while busy.
      if (pathname === "/mcp/fix-queue/verify") { const busy = fqBusy(); if (busy) { jsonRes(res, 409, { error: busy }); return true; } }
      let body: { items?: FireItem[]; milvusApproved?: string[]; priorities?: unknown; confirm?: string } = {};
      try { body = JSON.parse((await readBodyBuffer(req)).toString("utf8") || "{}"); } catch { /* empty */ }
      const isFire = pathname.endsWith("/fire");
      if (isFire && body.confirm !== "SEND") { jsonRes(res, 400, { error: 'Writes need confirm:"SEND"' }); return true; }
      if (!isFire && !fqRun) { jsonRes(res, 400, { error: "Nothing sent yet" }); return true; }
      const items = (body.items ?? []).filter(i => i && i.adID && (i.action === "register_webhooks" || i.key));
      const nRd = items.filter(i => isReadinessAction(i.action)).length;
      const nMa = items.filter(i => isManualAction(i.action)).length;
      if (isFire && nRd && nRd !== items.length) { jsonRes(res, 400, { error: "Send walk steps and readiness retriggers separately — each has its own review" }); return true; }
      if (isFire && nMa && nMa !== items.length) { jsonRes(res, 400, { error: "Send the safety re-runs / Product Ingestion card on its own — it has its own review" }); return true; }
      if (isFire && !items.length) { jsonRes(res, 400, { error: "No approved item" }); return true; }
      // All Advertiser Configs (2026-12-17): its own review, OFF unless FIX_QUEUE_CONFIGS_SEND; a pilot carries one merchant.
      { const nCf = items.filter(i => i.action === "bootstrap_configs").length, cfMax = configsSendMax(configsSendMode(), FIRE_BATCH_MAX);
        if (isFire && nCf && nCf !== items.length) { jsonRes(res, 400, { error: "Send All Advertiser Configs on its own — it has its own review" }); return true; }
        if (isFire && nCf && !cfMax) { jsonRes(res, 400, { error: "All Advertiser Configs is not sent from the hub (FIX_QUEUE_CONFIGS_SEND is off) — run it on the Advertiser Onboarding page; nothing sent" }); return true; }
        if (isFire && nCf > cfMax) { jsonRes(res, 400, { error: `FIX_QUEUE_CONFIGS_SEND=${configsSendMode()}: at most ${cfMax} merchant(s) per All Advertiser Configs send (${nCf} ticked) — nothing sent` }); return true; } }
      if (isFire && items.length > FIRE_BATCH_MAX) { jsonRes(res, 400, { error: `At most ${FIRE_BATCH_MAX} steps per send (${items.length} ticked) — nothing sent` }); return true; }
      // A new send must not replace a run whose automatic re-check has not happened yet — its verdicts would be lost.
      // Since 2026-12-17 it is QUEUED behind that re-check (fqPump waits for walkVerifyPending), never refused.
      // A manual-card send carries exactly a card that is on Today now: same merchant, same card, same step.
      // The review is per merchant, so without this a review of one card could carry another card's action (2026-12-16).
      if (isFire && nMa) {
        const cards = buildFixQueue(lastParsed, piResults).manual;
        const off = items.filter(i => !cards.some(c => c.adID.toLowerCase() === String(i.adID).toLowerCase() && c.action === i.action && c.key === i.key));
        if (off.length) { jsonRes(res, 400, { error: `Not a card on Today now: ${off.slice(0, 5).map(i => `${i.adID} ${i.action} ${i.key}`).join(", ")} — rebuild the queue and review again; nothing sent` }); return true; }
      }
      if (isFire) { const no = takeReview(fqReviews, (body as { reviewToken?: unknown }).reviewToken, nRd ? "readiness" : nMa ? "manual" : "walk", items.map(i => i.adID)); if (no) { jsonRes(res, 403, { error: no }); return true; } }
      const pr = fqParsePriorities(body.priorities);
      const priorities = pr.length ? pr : DEFAULT_PRIORITIES;
      const target = lastParsed, pi = piResults;
      const begin = fqWalkBegin(isFire, items, body.milvusApproved ?? [], priorities, target!, pi!);
      if (!isFire) { begin(); jsonRes(res, 200, { started: true, items: items.length }); return true; }
      const q = fqEnqueue("walk", `${nRd ? "readiness" : nMa ? "manual card" : "walk"} send of ${items.length}`, items.length, begin);
      jsonRes(res, 200, { ...q, items: items.length });
      return true;
    }

    // ── POST /mcp/bom-webhook-probe — Blocked on Merchant with webhooks not registered: is the storefront up? ──
    if (method === "POST" && pathname === "/mcp/bom-webhook-probe") {
      if (!lastParsed) { jsonRes(res, 400, { error: "Load a dataset first" }); return true; }
      if (!piResults) { jsonRes(res, 400, { error: "No index run yet — webhook status is UNKNOWN, nothing to probe" }); return true; }
      { const r = startBomWhProbe(lastParsed); jsonRes(res, r.status, r.body); }
      return true;
    }

    // ── POST /mcp/fix-queue/store-check — "Check stores, then register" (2026-12-15). READ ONLY. ──
    // Opens the storefronts of the ticked walk rows the ≥12-topic webhook stop holds. UP unlocks the
    // walk's register (reviewed and sent like any walk step); DOWN / unclear stays a person's call.
    // Never a status move — whatever the state (Pending included).
    if (method === "POST" && pathname === "/mcp/fix-queue/store-check") {
      if (!lastParsed) { jsonRes(res, 400, { error: "Load a dataset first" }); return true; }
      if (!piResults) { jsonRes(res, 400, { error: "No index run yet — webhook status is UNKNOWN, nothing to check" }); return true; }
      if (probeBusy() || piRunning || liveRunning) { jsonRes(res, 409, { error: "A run is already in progress" }); return true; }
      { const busy = fqBusy(); if (busy) { jsonRes(res, 409, { error: busy }); return true; } }
      let body: { items?: string[] } = {};
      try { body = JSON.parse((await readBodyBuffer(req)).toString("utf8") || "{}"); } catch { /* empty */ }
      const ids = (body.items ?? []).map(a => String(a).trim()).filter(Boolean);
      if (!ids.length) { jsonRes(res, 400, { error: "Nothing ticked" }); return true; }
      const target = lastParsed;
      const { targets, notIn } = storeCheckTargets(buildFixQueue(target, piResults).walk, ids);
      if (notIn.length) { jsonRes(res, 400, { error: `Not held by the 12+ webhook-topic stop: ${notIn.slice(0, 5).join(", ")} — rebuild the queue` }); return true; }
      if (targets.length > STORE_CHECK_MAX) { jsonRes(res, 400, { error: `At most ${STORE_CHECK_MAX} storefronts per check (${targets.length} ticked)` }); return true; }
      wsProbeRunning = true;
      piCancelFlag = false;
      jsonRes(res, 200, { started: true, targets: targets.length });
      log(`Store check: opening ${targets.length} storefront(s) with 12+ webhook topics missing (read only)…`, "info");
      lastCheck = checkStart("store_check", targets.length);
      (async () => {
        try {
          const got = await probeStorefronts(targets, { isCancelled: () => piCancelFlag, log, onProgress: checkProgress });
          mergeStoreChecks(target, got);
          const n = (v: string) => [...got.values()].filter(p => p.verdict === v).length;
          lastCheck = checkEnd(lastCheck!, true, probeSummary(got, targets.length), n("ACCESSIBLE") ? "the UP ones can register webhooks on Today (after your review)" : "");
          log(`Store check: ${n("ACCESSIBLE")} UP (→ register webhooks, after your review) · ${n("INACCESSIBLE")} DOWN · ${n("REVIEW")} unclear (→ a person)`
            + (got.size < targets.length ? ` · ${targets.length - got.size} not opened (UNKNOWN)` : ""), "ok");
        } catch (e) {
          log(`Store check failed: ${String(e).split("\n")[0]} — storefronts remain UNCONFIRMED`, "warn");
          lastCheck = checkEnd(lastCheck ?? checkStart("store_check", targets.length), false, `failed — ${errorText(e)}; storefronts stay UNCONFIRMED`, "run the check again");
        } finally {
          wsProbeRunning = false;
          covCache = null; fqQueueCache = null;
          broadcast("mcp", { type: "fq_update" });
          broadcast("mcp", { type: "store_check_done" });
        }
      })();
      return true;
    }

    // ── POST /mcp/js-unknown-probe — open every JS Unknown storefront in the browser ──
    if (method === "POST" && pathname === "/mcp/js-unknown-probe") {
      if (!lastParsed) { jsonRes(res, 400, { error: "Load a dataset first" }); return true; }
      { const r = startJsuProbe(lastParsed); jsonRes(res, r.status, r.body); }
      return true;
    }

    if (method === "POST" && pathname === "/mcp/safety-probe") {
      if (!lastParsed) { jsonRes(res, 400, { error: "Load a dataset first" }); return true; }
      { const r = startSafetyProbe(lastParsed); jsonRes(res, r.status, r.body); }
      return true;
    }

    // ── GET /mcp/live-count?dataset=… — PRE-FLIGHT size ────────────────────────
    // How big is this run, before committing to it. One `pageSize=1` request per status
    // filter, so asking costs the same for a 20k population as for a 600 one.
    //
    // The number is the SERVER's count for the filter, taken BEFORE the client-side
    // `excludeMcp` / `requireStatus` re-filters — so it is an UPPER BOUND and is labelled
    // as one. A filter the portal did not understand answers with the whole fleet
    // (Domain Rule 6); here that shows up as an absurd number instead of as a silent
    // 69k-merchant pull.
    if (method === "GET" && pathname === "/mcp/live-count") {
      const key = new URL(req.url ?? "/", "https://example.invalid").searchParams.get("dataset") || "mcp";
      const d   = LIVE_DATASETS[key];
      if (!d) { jsonRes(res, 400, { error: `Unknown dataset "${key}"` }); return true; }
      const filters = datasetFilters(d).map((qs, i) => ({ key: String(i), qs }));
      const { counts, fatal } = await countBrandFilters(filters);
      if (fatal) { jsonRes(res, 200, { dataset: key, upperBound: null, note: fatal }); return true; }
      const vals = filters.map(f => counts[f.key]);
      // A single unreadable filter makes the TOTAL unknown — it must not be summed as 0.
      const upperBound = vals.some(v => v === null) ? null : vals.reduce((a, b) => (a as number) + (b as number), 0);
      jsonRes(res, 200, {
        dataset: key, label: d.label, population: d.population,
        upperBound,
        // THE split rule (split-run.ts): over SPLIT_SIZE ⇒ this many parts. 1 for a dataset
        // that is never split (the MCP daily pull) or an UNKNOWN size — never a guess.
        suggestedParts: upperBound === null || d.rosterMerge ? 1 : Math.min(MAX_PARTS, partsFor(upperBound)),
        perFilter: filters.map((f, i) => ({ filter: decodeURIComponent(f.qs), count: vals[i] })),
        excludeMcp: Boolean(d.excludeMcp),
        note: upperBound === null
          ? "UNKNOWN — at least one filter could not be read. This is not zero."
          : "Upper bound: the portal's count for this filter, BEFORE the client-side non-MCP / status re-filter.",
      });
      return true;
    }

    // ── POST /mcp/live — realtime read from MerchantPortal (Option 2) ────────────────
    // Pages /portal-api/merchants?experience=MCP + per-brand /portal-api/merchants/readiness, builds
    // the same in-scope dataset the export upload produces (no file), then chains
    // straight into the Product Index enrichment. Powers the live hub dashboard.
    if (method === "POST" && pathname === "/mcp/live") {
      if (probeBusy() || piRunning || liveRunning) { jsonRes(res, 409, { error: probeBusy() ? "A storefront probe is in progress — wait for it, or cancel it" : "A run is already in progress" }); return true; }
      liveRunning  = true;
      piCancelFlag = false;
      runStartedAt = lastEventAt = Date.now();
      activity = null;
      activityTitle = `${LIVE_DATASETS[new URL(req.url ?? "/", "https://example.invalid").searchParams.get("dataset") || "mcp"]?.label ?? "Pull"} pull`;

      // Dataset selector — default MCP. Every non-MCP dataset runs the SAME validation
      // pipeline but is validation/export ONLY: `persist:false` keeps the
      // daily roster untouched, because a status-sliced population is a PARTIAL view of MCP
      // and snapshotting it would read as a mass drop-off in the next daily diff.
      // `requireStatus` re-asserts the status filter client-side — /portal-api/merchants answers 200
      // with the entire fleet for a filter it does not understand (Domain Rule 6).
      //
      // ⚠ `statuses` (2026-09-22, ops): the status-sliced datasets pulled **Processing only**,
      // so a Merchant Testing merchant was never in the population — and every sheet built
      // from it, "Merchant-Side Ingestion" included, read as though none of them had a
      // blocker. Both states are in the export's main scope (P2/P3), so both are pulled.
      // The list API has no OR: one filtered request PER status, each re-asserted
      // client-side, merged by adID. A status that contributes nothing is logged, never
      // silently dropped — and it does not take the other status down with it (`softFail`).
      const DATASETS = LIVE_DATASETS;
      const liveQs  = new URL(req.url ?? "/", "https://example.invalid").searchParams;
      const dataset = liveQs.get("dataset") || "mcp";
      // ?skipWebhooks=1 — do not run the live webhook check (it can stall 60s+ per batch).
      const skipWh  = /^(1|true|yes)$/i.test(liveQs.get("skipWebhooks") ?? "");
      const dsCfg   = DATASETS[dataset];
      if (!dsCfg) {
        // An unrecognised key must never silently become the MCP run — that would
        // snapshot the roster off a population nobody asked for.
        liveRunning = false;
        jsonRes(res, 400, { error: `Unknown dataset "${dataset}" — expected one of: ${Object.keys(DATASETS).join(", ")}` });
        return true;
      }
      // ?parts=N&part=k — pull one fixed slice and merge it with the parts already loaded.
      // Validate the split request before answering: parts 1..MAX_PARTS, part 1..parts.
      const parts = Number(liveQs.get("parts") ?? "1");
      const part  = Number(liveQs.get("part") ?? "1");
      if (!Number.isInteger(parts) || parts < 1 || parts > MAX_PARTS || !Number.isInteger(part) || part < 1 || part > parts) {
        liveRunning = false;
        jsonRes(res, 400, { error: `parts must be 1-${MAX_PARTS} and part 1-parts (got parts=${liveQs.get("parts")}, part=${liveQs.get("part")})` });
        return true;
      }
      // A roster-MERGE run refreshes only its states from one list; a slice would read as a mass drop-off. The MCP daily pull
      // MAY be split since 2026-12-28 (ops: ~3,700 merchants): its roster / baseline is written once every part is in.
      if (parts > 1 && dsCfg.rosterMerge) {
        liveRunning = false;
        jsonRes(res, 400, { error: `${dsCfg.label} writes the daily roster and cannot be split — run it whole.` });
        return true;
      }
      // A different dataset or N starts a fresh split run (the old parts are dropped).
      const isPart = parts > 1;
      if (!isPart) partRun = null;
      else if (!partRun || partRun.dataset !== dataset || partRun.parts !== parts) {
        partRun = { dataset, parts, raw: new Map(), state: new Map(), at: new Map(), pi: [], lists: new Map() };
      }
      // One list per filter per split run; an expired one is dropped and re-paged.
      const listCacheFor = (key: string) => {
        const lists = partRun!.lists;
        const c = lists.get(key);
        if (c?.at && Date.now() - Date.parse(c.at) > LIST_CACHE_MIN * 60_000) lists.delete(key);
        if (!lists.has(key)) lists.set(key, {});
        return lists.get(key)!;
      };
      // Answer the HTTP request now; the pull runs in the background and reports over SSE.
      jsonRes(res, 200, { started: true, dataset, label: dsCfg.label, ...(isPart ? { part, parts } : {}) });

      (async () => {
        try {
          log(`Loading live dataset from MerchantPortal — ${dsCfg.label}…`);
          // Say WHAT is being pulled before anything is counted. A narrow run whose
          // population is only discoverable from the filename is how "none found" gets
          // read as "nobody has this problem" (Domain Rule 2d).
          log(`POPULATION — ${dsCfg.population}`, "warn");
          if (dsCfg.tuning) {
            const t = dsCfg.tuning;
            log(`Bulk throughput profile: ${t.pageSize}/list page × ${t.listConcurrency ?? t.concurrency} at once (failed pages retried) · ${t.concurrency} concurrent readiness `
              + `· webhooks 1/request × ${t.webhookConcurrency}. Verdicts and per-merchant `
              + `requests are UNCHANGED — this is rate only.`, "info");
          }
          // One pull per status (the list API has no OR), merged by adID. A single-filter
          // dataset runs exactly as before — one pull, `statuses` undefined.
          const pulls: ReadonlyArray<string | null> = datasetPulls(dsCfg);
          // onlyStates (MCP Only = Shipped + Flighting, 2026-12-17): list the WHOLE population first (list pages only),
          // read only the kept states, and carry every other member as a listed-only row (roster, counts).
          let onlyKeep: Set<string> | null = null;
          let listedOnly: LiveBrandRow[] = [];
          const readsOf = readStatesOf(dsCfg);
          if (readsOf) {
            const isRead = readsOf;
            const ml = await fetchMcpBrands({ broadcast, ns: "mcp", isCancelled: () => piCancelFlag,
              experience: dsCfg.experience, filter: dsCfg.filter, listOnly: true, label: `${dsCfg.label} — the whole list`,
              excludePlatforms: dsCfg.excludePlatforms, tuning: { pageSize: 500, listConcurrency: 4 } });
            if (ml.fatal) return;
            if (ml.incomplete || ml.rows.length === 0) {
              broadcast("mcp", { type: "error", fatal: true, message: `${dsCfg.label}: the list came back ${ml.incomplete ? "INCOMPLETE" : "empty"} — nothing loaded (a short list would read as merchants leaving MCP)` });
              return;
            }
            lastCensus = censusOf(ml.rows, dsCfg.label);
            const listed = ml.rows.filter(b => b.adID && !b.platformExcluded);
            onlyKeep = new Set(listed.filter(b => isRead(String(b.status ?? ""))).map(b => b.adID));
            listedOnly = listed.filter(b => !onlyKeep!.has(b.adID));
            log(`${dsCfg.label}: ${listed.length} MCP merchant(s) listed — ${onlyKeep.size} will be read (${readStatesLabel(dsCfg)}); `
              + `${listedOnly.length} in other states are left to their own pulls (counted, kept in the roster, not read).`, "info");
          }
          // The MCP census on every other pull (2026-12-18): list pages only; a failure is UNKNOWN and never stops the pull.
          if (!readsOf && !censusFresh(lastCensus)) {
            const quiet: typeof broadcast = (n, p) => { if ((p as { type?: string }).type === "error") log(`MCP census not taken — ${(p as { message?: string }).message ?? "list failed"} (UNKNOWN; the pull goes on)`, "warn"); else broadcast(n, p); };
            try {
              const cl = await fetchMcpBrands({ broadcast: quiet, ns: "mcp", isCancelled: () => piCancelFlag, experience: "MCP",
                listOnly: true, label: "MCP census — the whole MCP list", tuning: { pageSize: 500, listConcurrency: 4 } });
              if (!cl.fatal && !cl.incomplete && cl.rows.length) lastCensus = censusOf(cl.rows, dsCfg.label);
              else if (!cl.fatal) log(`MCP census not taken — the list came back ${cl.incomplete ? "INCOMPLETE" : "empty"} (UNKNOWN)`, "warn");
            } catch (e) { log(`MCP census not taken — ${errorText(e)} (UNKNOWN; the pull goes on)`, "warn"); }
          }
          { const ct = censusToday(); if (ct) log(`MCP census (${new Date(ct.at).toLocaleTimeString()}, by ${ct.takenBy}): ${ct.line}`, "info"); }
          const keepOf = (a: string) => (!onlyKeep || onlyKeep.has(a)) && (!isPart || partOf(a, parts) === part);
          const merged = new Map<string, LiveBrandRow>();
          const perStatus: string[] = [];
          for (const st of pulls) {
            if (piCancelFlag) break;
            const filter = st
              ? [`status=${encodeURIComponent(st)}`, dsCfg.baseFilter].filter(Boolean).join("&")
              : dsCfg.filter;
            const { rows: got, fatal } = await fetchMcpBrands({
              broadcast, ns: "mcp", isCancelled: () => piCancelFlag,
              experience: dsCfg.experience, filter, excludeMcp: dsCfg.excludeMcp,
              requireStatus: st ?? dsCfg.requireStatus,
              // Only a multi-status pull softens the "none matched" guard: one empty status
              // must not fail the other, but a single-status dataset keeps its hard stop.
              softFail: pulls.length > 1,
              label: st ? `${dsCfg.label} — ${st}` : dsCfg.label,
              tuning: dsCfg.tuning,
              excludePlatforms: dsCfg.excludePlatforms,
              ...(isPart || onlyKeep ? { keep: keepOf, keepLabel: [onlyKeep ? readStatesLabel(dsCfg) : "", isPart ? `Part ${part} of ${parts}` : ""].filter(Boolean).join(" · ") } : {}),
              ...(isPart ? { listCache: listCacheFor(String(filter ?? st ?? "")) } : {}),
            });
            // A connection/auth failure (or the hard guard on a single-status dataset) still
            // aborts: the error is already broadcast and the population would be wrong.
            if (fatal) return;
            // First occurrence of an adID wins across the per-status pulls.
            for (const b of got) if (b.adID && !merged.has(b.adID)) merged.set(b.adID, b);
            perStatus.push(`${st ?? dsCfg.label}: ${got.length}`);
          }
          const rows = [...merged.values()];
          if (pulls.length > 1) {
            log(`Merged ${rows.length} brand(s) across ${pulls.length} status pull(s) — ${perStatus.join(" · ")}`,
                rows.length > 0 ? "ok" : "warn");
          }

          // Split run feeding the daily roster: who is on MCP RIGHT NOW, list pages only (no
          // readiness). Absence from this list is the only thing that may read "Upgraded to
          // BA", so a short or failed list writes nothing — the run stays validation-only.
          let mergeCfg: { states: string[]; mcpList: Roster } | undefined;
          if (dsCfg.rosterMerge && !piCancelFlag) {
            const ml = await fetchMcpBrands({
              broadcast, ns: "mcp", isCancelled: () => piCancelFlag,
              experience: "MCP", listOnly: true, label: "MCP membership",
              tuning: { pageSize: 500, listConcurrency: 4 },
            });
            if (ml.fatal || ml.incomplete || ml.rows.length === 0) {
              log(`MCP membership list ${ml.fatal ? `failed (${ml.fatal})` : ml.incomplete ? "INCOMPLETE" : "empty"} — `
                + `this run will NOT update Daily Change or TODAY's baseline (an absent merchant would `
                + `read as "Upgraded to BA"). The workbook and tiles are unaffected.`, "warn");
            } else {
              const mcpList: Roster = {};
              for (const b of ml.rows) if (b.adID) mcpList[b.adID] = b.status;
              mergeCfg = { states: dsCfg.rosterMerge.states, mcpList };
              log(`MCP membership: ${ml.rows.length} merchant(s) on MCP — ${dsCfg.rosterMerge.states.join(" + ")} will be refreshed `
                + `in the daily roster, every other state carried from the last snapshot.`, "info");
            }
          }

          // Map API rows → the same RawRow shape the export upload yields, so the
          // shared categorize/summarize/export pipeline runs unchanged.
          const raw: RawRow[] = rows.map(b => ({
            AdID:                   b.adID,
            Status:                 b.status,
            Experience:             b.experience,
            Platform:               b.platform,
            AgentKind:              b.agentKind,
            CosmosMetadata:         b.cosmosMetadata,
            SafetyCheckStatus:      b.safetyCheckStatus,
            EnrichmentStage2Status: b.enrichmentStage2Status,
            IsBrandVoiceEnabled:    b.isBrandVoiceEnabled  ? "True" : "",
            IsClientConfigEnabled:  b.isClientConfigEnabled ? "True" : "",
            IsJSEnabled:            b.isJSEnabled,
            // "" (not "No") when the row came from a list-only pull that never asked.
            ReadinessRead:          b.readinessRead === undefined ? "" : b.readinessRead ? "Yes" : "No",
            SafetyCheckAt:          b.safetyCheckAt ?? "",
            // Only on rows the fetch dropped by platform; `categorize` carves them out.
            ...(b.platformExcluded ? { PlatformExcluded: b.platformExcluded } : {}),
            // A state this dataset leaves to its own pull (excludeStates); `categorize` carves it out.
            ...(dsCfg.excludeStates?.some(st => st.toLowerCase() === String(b.status ?? "").trim().toLowerCase()) ? { StateExcluded: b.status } : {}),
            // Real Unsafe candidates only — see `safetyRepairOf`.
            ...(b.safetyRepairRead !== undefined ? { SafetyRepairRead: b.safetyRepairRead ? "Yes" : "No", SafetyRepair: b.safetyRepair ?? "" } : {}),
            // Same read — `blockRevertRows` uses it for merchants the index run never reaches.
            ...(b.safetyRepairRead ? { DiscBlockRevert: JSON.stringify(b.blockRevert ?? null), DiscRollout: JSON.stringify(b.rollout ?? []) } : {}),
          }));
          // The listed-only members (onlyStates): carried for the roster and the counts — never read, on no sheet.
          for (const b of listedOnly) raw.push({ AdID: b.adID, Status: b.status, Experience: b.experience ?? "MCP", Platform: b.platform ?? "", StateExcluded: b.status || "(blank)" });
          if (raw.length === 0 && !isPart) { broadcast("mcp", { type: "error", message: `No brands returned for ${dsCfg.label}` }); return; }
          if (piCancelFlag) { log("Live load cancelled by user", "warn"); broadcast("mcp", { type: "index_cancelled", stats: {} }); return; }

          // Part run: this part's rows replace any earlier pull of the same part, then every
          // loaded part is categorised TOGETHER so the workbook describes all of them.
          let catRows = raw;
          let population = dsCfg.population;
          let slugOut = dsCfg.slug;
          if (isPart && partRun) {
            partRun.raw.set(part, raw);
            partRun.state.set(part, "running");
            partRun.at.set(part, new Date().toISOString());
            const seen = new Set<string>();
            catRows = [...partRun.raw.entries()].sort((a, b) => a[0] - b[0]).flatMap(([, rs]) => rs)
              .filter(r => { const a = String(r.AdID); if (seen.has(a)) return false; seen.add(a); return true; });
            population = partPopulation(dsCfg.population, parts, partRun.state, partRun.at);
            const loaded = [...partRun.raw.keys()].sort((a, b) => a - b);
            slugOut = `${dsCfg.slug}_part${loaded.join("+")}of${parts}`;
            log(`PART ${part} of ${parts} — ${raw.length} merchant(s) pulled; ${catRows.length} across loaded part(s) ${loaded.join(", ")}`, "info");
          }

          // baselineEligible: "own" populations always; the MCP-daily ones only if not a merge run, or
          // a merge run whose membership list was read (mergeCfg set). "none" ⇒ false.
          const catMeta: Parameters<typeof categorize>[1] = {
            sheetName: "Index", sheetNames: ["Index"], reupload: false,
            datasetSlug: slugOut, population, datasetLabel: dsCfg.label,
            // A merge run whose membership list failed has no population-scoped baseline.
            baselineEligible: dsCfg.baseline === "own" || (dsCfg.baseline === "mcp-daily" && (!dsCfg.rosterMerge || !!mergeCfg)),
            snapshotNs: dsCfg.baseline === "own" ? dataset : "",
            ...(dsCfg.retriggerOnly ? { retriggerStates: dsCfg.statuses ?? [], ...(dsCfg.workbook ? { workbook: dsCfg.workbook } : {}) } : {}),
            ...(dsCfg.extraScope?.length ? { extraScope: dsCfg.extraScope } : {}),
          };
          const result = categorize(catRows, catMeta);
          // Kept for a restart (loaded-run.ts) — a split part run too, with its parts (2026-12-30): persistLoadedRun saves partRun.
          loadedSource = { kind: "live", rows: catRows, opts: catMeta };
          loadedRestored = ""; loadedVersion++;
          if (mergeCfg) {
            // The SAME day dailyTriage diffs against (yesterday, or the last run-day before a
            // weekend / holiday) — the baseline's scope must describe the baseline's day.
            const bDay = findIssueBaseline(isoNow().slice(0, 10))?.day;
            result.rosterMerge = { ...mergeCfg, yesterdayStates: bDay ? readEodStates(bDay) : undefined };
          }
          lastParsed = result; lastParsedAt = Date.now(); lastDatasetKey = dataset;
          piResults  = null;
          piBlockedResults = null;
        piOutOfScopeResults = null;

          log(`Live dataset (${dsCfg.label}) — ${result.allRows.length} brands · in scope ${result.inScope.length} · out of scope ${result.outOfScope.length} · not eligible ${result.notEligible.length} · not Safe ${result.safetyExcluded.length}`
            + ((result.platformExcluded?.length ?? 0) ? ` · EXCLUDED ${(result.platformExcluded?.length ?? 0)} (${excludedBreakdown(result.platformExcluded ?? [])})` : ""), "ok");
          lastParsedEvent = { type: "parsed", stats: parsedStats(result), live: true, filename: result.filename };
          lastIndexEvent  = null;
          broadcast("mcp", lastParsedEvent);

          // Chain into the Product Index enrichment (hands the run lock to piRunning).
          // MCP: snapshot roster (daily tracking). Non-MCP: validation/export
          // only — pass false so the MCP daily-diff stays untouched.
          liveRunning = false;
          const pr = isPart ? partRun : null;
          const partIds = new Set(raw.map(r => String(r.AdID)));
          const settle = (results: PiRow[], why: string) => {
            if (!pr || partRun !== pr) return;   // a newer run replaced this part set
            pr.pi = results;
            pr.state.set(part, why ? `incomplete — ${why}` : "done");
            if (lastParsed === result) result.population = partPopulation(dsCfg.population, parts, pr.state, pr.at);
            log(`PART ${part} of ${parts} ${why ? `INCOMPLETE (${why})` : "done"} — `
              + `${[...pr.state].sort((a, b) => a[0] - b[0]).map(([k, v]) => `${k}=${v === "done" ? "done" : "incomplete"}`).join(" ")}`
              + ` · not loaded: ${Array.from({ length: parts }, (_, i) => i + 1).filter(k => !pr.state.has(k)).join(", ") || "none"}`,
              why ? "warn" : "ok");
            broadcast("mcp", { type: "parts", ...partStatus() });
          };
          // A part that kept no in-scope merchant has nothing to index — record it as done.
          if (pr && !result.inScopeAdIds.some(a => partIds.has(a))) {
            const keepSet = new Set(result.inScopeAdIds);
            piResults = pr.pi.filter(r => keepSet.has(r.adID));
            settle(piResults, "");
            log(`PART ${part} of ${parts}: no in-scope merchant in this slice — nothing to index.`, "info");
            return;
          }
          // An own-baseline population snapshots its OWN folder.
          // launchIndexRun(snapshotRoster, probeOutOfScope=false, probeStorefront=false,
          // tuning (+skipWebhooks), carry (part runs), merge (roster-merge runs)).
          const ir = launchIndexRun(dsCfg.persist || !!mergeCfg || dsCfg.baseline === "own", false, false, skipWh ? { ...dsCfg.tuning, skipWebhooks: true } : dsCfg.tuning,
            pr ? { prior: pr.pi, only: partIds, onSettled: settle } : undefined, mergeCfg);
          if (ir.status !== 200) {
            if (pr) pr.state.set(part, `incomplete — ${String(ir.body.error)}`);
            broadcast("mcp", { type: "error", message: String(ir.body.error) });
          }
        } catch (e) {
          broadcast("mcp", { type: "error", message: String(e).split("\n")[0] });
        } finally {
          liveRunning = false;
        }
      })();
      return true;
    }

    // ── GET /mcp/parts — which parts of a split run are loaded ─────────────────
    if (method === "GET" && pathname === "/mcp/parts") {
      jsonRes(res, 200, partStatus());
      return true;
    }

    // ── POST /mcp/cancel ───────────────────────────────────────────────────────
    if (method === "POST" && pathname === "/mcp/cancel") {
      piCancelFlag = true;
      jsonRes(res, 200, { cancelled: true });
      return true;
    }

    // ── GET /mcp/export — combined workbook ────────────────────────────────────
    if (method === "GET" && pathname === "/mcp/export") {
      if (!lastParsed) { jsonRes(res, 404, { error: "Nothing to export — upload a file first" }); return true; }
      // A big dataset takes minutes to build and the build blocks the event loop, so a second
      // click used to start a second build that stalled the FIRST download until it finished
      // (2026-11-10: a 6-part pull, ~3 min each — "it seems not to create the export file").
      // Requests for the same dataset share one in-flight build.
      // Identity key of the inputs: same objects ⇒ same in-flight build is reused.
      // ?lean=1 (2026-12-24): Today's Export — evidence-only rows counted, not listed. Without it (Classic, Full export): every row.
      const full = !/^(1|true|yes)$/i.test(new URL(req.url ?? "/", "https://example.invalid").searchParams.get("lean") ?? "");
      const key = [lastParsed, piResults, piBlockedResults, piOutOfScopeResults] as const;
      if (!exportInFlight || exportInFlight.full !== full || exportInFlight.key.some((k, i) => k !== key[i])) {
        log(`Building export — ${lastParsed.filename} …`, "info");
        const p = buildOutputExcel(...key, { shortNames: true, lean: !full });   // short tab names; lean on ?lean=1
        exportInFlight = { key, p, full };
        // `.catch(() => {})` only silences the unhandled-rejection on this side chain; the awaited
        // promise below still throws to the caller if the build fails.
        p.finally(() => { if (exportInFlight?.p === p) exportInFlight = null; }).catch(() => {});
      } else {
        log("Export already building — this request will get the same file", "info");
      }
      const buf = await exportInFlight.p;
      log(`Export ready — ${lastParsed.filename}${piResults ? " (incl. Product Index)" : ""}`, "ok");
      res.writeHead(200, {
        "Content-Type":        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="${full ? lastParsed.filename : lastParsed.filename.replace(/(\.xlsx)?$/i, "_LEAN$1")}"`,
        "Content-Length":      buf.length,
      });
      res.end(buf);
      return true;
    }

    // ── GET /mcp/today — THE daily triage, same object the Visual Summary prints ─
    //
    // New / carried / resolved / do-now, against YESTERDAY'S LAST RUN. The tab and the
    // workbook must never disagree about what arrived today, so both call `dailyTriage()`
    // and neither computes any part of it locally.
    //
    // No dataset loaded is UNKNOWN and says so — it is not an empty triage, which would
    // read as "nothing to do".
    // Every error in the loaded run: who fixes it and what help is needed (who-fixes.ts, 2026-12-24). Read only.
    // ── Escalate an Engineering error to ADO + Teams (escalation.ts, 2026-12-24). Review, then send — never automatic. ──
    if (method === "GET" && pathname === "/mcp/escalate") {
      const cfg = escalationConfig();
      const config = { ado: cfg.ado ? `${cfg.ado.org}/${cfg.ado.project} (${cfg.ado.type})` : null, teams: !!cfg.teams, missing: cfg.missing };
      if (!lastParsed || !piResults) { jsonRes(res, 200, { ready: false, config, note: "No indexed pull loaded — nothing to escalate (UNKNOWN)." }); return true; }
      const drafts = escDrafts();
      jsonRes(res, 200, { ready: true, config, drafts: drafts.map(d => ({ ...d, adIDs: d.adIDs.slice(0, 50), moreAdIDs: Math.max(0, d.adIDs.length - 50) })) });
      return true;
    }
    if (method === "POST" && (pathname === "/mcp/escalate/review" || pathname === "/mcp/escalate/send")) {
      let body: { keys?: unknown[]; reviewToken?: unknown } = {};
      try { body = JSON.parse((await readBodyBuffer(req)).toString("utf8") || "{}"); } catch { /* empty */ }
      const keys = [...new Set((body.keys ?? []).map(k => String(k).trim()).filter(Boolean))];
      if (!keys.length) { jsonRes(res, 400, { error: "No escalation chosen" }); return true; }
      const cfg = escalationConfig();
      if (pathname === "/mcp/escalate/review") {
        if (!lastParsed || !piResults) { jsonRes(res, 400, { error: "Load an indexed pull first" }); return true; }
        const all = new Map(escDrafts().map(d => [d.key, d]));
        const notIn = keys.filter(k => !all.has(k));
        if (notIn.length) { jsonRes(res, 400, { error: `Not an Engineering error in the loaded pull: ${notIn.join(", ")} — reload Who fixes the errors` }); return true; }
        const drafts = keys.map(k => all.get(k)!);
        const same = drafts.filter(d => d.unchanged);
        if (same.length) { jsonRes(res, 409, { error: `Nothing changed since the last send for ${same.length} of them — no update to send` }); return true; }
        const where = (d: EscalationDraft) => [
          cfg.ado ? (d.mode === "update" && d.adoId ? `ADO: comment on work item #${d.adoId}` : `ADO: create a ${cfg.ado.type} in ${cfg.ado.org}/${cfg.ado.project}`) : "ADO: NOT SET UP — nothing sent there",
          cfg.teams ? "Teams: post a card to the channel (ESCALATE_TEAMS_WEBHOOK)" : "Teams: NOT SET UP — nothing sent there"].join(" · ");
        const e = createReview(esReviews, "escalate", drafts.map(d => ({ adID: d.key, issue: d.title, evidence: d.body.split("\n").slice(0, 60), request: where(d) })));
        if (!e) { jsonRes(res, 400, { error: "Nothing to review" }); return true; }
        esReviewed.set(e.token, drafts);
        jsonRes(res, 200, { token: e.token, kind: "escalate", items: e.items, drafts, expiresAt: new Date(Date.parse(e.at) + REVIEW_TTL_MIN * 60_000).toISOString() });
        return true;
      }
      if (portalWritesOff()) { jsonRes(res, 403, writesOffBody("The escalation")); return true; }
      if (demoOn()) { jsonRes(res, 403, { error: "Sample-data mode — nothing is sent to ADO or Teams" }); return true; }
      if (!cfg.ado && !cfg.teams) { jsonRes(res, 400, { error: `Not set up — add to hub.env: ${cfg.missing.join(", ")}` }); return true; }
      const token = typeof body.reviewToken === "string" ? body.reviewToken : "";
      const reviewed = esReviewed.get(token) ?? [];
      { const no = takeReview(esReviews, body.reviewToken, "escalate", keys); if (no) { jsonRes(res, 403, { error: no }); return true; } }
      esReviewed.delete(token);
      // Exactly the drafts the person read — never rebuilt from a pull that may have changed since.
      const drafts = reviewed.filter(d => keys.includes(d.key));
      const store = loadAdoEscalations(ADO_ESCALATIONS_FILE);
      const results = [];
      for (const d of drafts) results.push(await sendEscalation(d, cfg, store, (u, i) => fetch(u, i)));
      saveAdoEscalations(ADO_ESCALATIONS_FILE, store);
      console.log(`[escalate] ${results.map(r => `${r.key}: ADO ${r.ado} · Teams ${r.teams}`).join(" | ")}`);
      jsonRes(res, 200, { results });
      return true;
    }
    if (method === "GET" && pathname === "/mcp/who-fixes") {
      if (!lastParsed || !piResults) {
        jsonRes(res, 200, { ready: false, note: lastParsed ? "The index run has not been read for this pull — UNKNOWN, not 'no errors'." : "No dataset loaded — UNKNOWN." });
        return true;
      }
      const rows = whoFixesFor(lastParsed, piResults);
      jsonRes(res, 200, { ready: true, dataset: lastParsed.population || "(unstated)", totals: whoTotals(rows),
        rows: rows.map(r => ({ ...r, adIDs: r.adIDs.slice(0, 200), more: Math.max(0, r.adIDs.length - 200) })) });
      return true;
    }
    if (method === "GET" && pathname === "/mcp/today") {
      if (!lastParsed) {
        jsonRes(res, 200, { ready: false,
          note: "No dataset loaded — run the live pull or upload an export first. This is not a claim that nothing is broken." });
        return true;
      }
      const keys = [lastParsed, piResults, loadedVersion, snapNs(), todayKey()];
      let body = todayCacheHit(keys);
      if (!body) { body = { ready: true, ...buildTriage(lastParsed, piResults), ...snapScope() }; todayCachePut(keys, body); }
      jsonRes(res, 200, body);
      return true;
    }

    // ── GET /mcp/real-unsafe — Unsafe, no ATS override, outside Blocked on Safety ──
    // The same `realUnsafeRows` the 'Real Unsafe' sheet prints, plus NEW / GONE against the
    // last earlier snapshot of THIS population. No dataset loaded is UNKNOWN, never 0.
    if (method === "GET" && pathname === "/mcp/real-unsafe") {
      if (!lastParsed) { jsonRes(res, 200, { ready: false, note: "No dataset loaded — this is not a claim that nobody is unsafe." }); return true; }
      const rep = realUnsafeRows(lastParsed);
      const d   = realUnsafeDeltaOf(lastParsed, rep);
      const pick = (x: RealUnsafeRow) => ({ adID: x.adID, platform: x.platform, experience: x.experience, state: x.state,
        pri: x.band, kind: x.kind, portalShows: x.portalShows, safetyCheckAt: x.safetyCheckAt, isNew: d.newIds ? d.newIds.includes(x.adID) : null });
      jsonRes(res, 200, {
        ready: true, dataset: lastParsed.datasetLabel || "(uploaded file)", ...snapScope(),
        noSafetyColumn: rep.noSafetyColumn,
        real: rep.real.length, cleared: rep.cleared.length, unknown: rep.unknown.length, repaired: rep.repaired.length, cosmosOnboarded: rep.cosmosOnboarded.length,
        inBlockedOnSafety: rep.inBlockedOnSafety, byState: rep.byState,
        baselineDay: d.baselineDay, newCount: d.newIds?.length ?? null, goneCount: d.goneIds?.length ?? null,
        goneIds: (d.goneIds ?? []).slice(0, 200),
        rows: rep.rows.filter(x => x.kind === "real_unsafe" || x.kind === "override_unknown").slice(0, 500).map(pick),
      });
      return true;
    }

    // ── GET /mcp/journal?date= — every dataset that finished today, MCP and non-MCP ──
    // ── GET /mcp/census — today's MCP census by state + which pull reads each state (2026-12-18). Read only. ──
    if (method === "GET" && pathname === "/mcp/census") {
      const ct = censusToday();
      jsonRes(res, 200, ct ? { taken: true, ...ct } : { taken: false, note: "No MCP census today yet — every pull takes one (list pages only). UNKNOWN, not zero.",
        reads: pullReads(LIVE_DATASETS) });
      return true;
    }
    // ── GET /mcp/daily-report[.xlsx]?day= — THE Daily Report (2026-12-18, daily-report.ts). READ ONLY: the day's journal,
    //    ledger, retrigger outcomes, MCP census and the MCP roster's diff. One day, said on its face; UNKNOWN never 0.
    if (method === "GET" && (pathname === "/mcp/daily-report" || pathname === "/mcp/daily-report.xlsx")) {
      const q = new URL(req.url ?? "/", "https://example.invalid").searchParams.get("day") ?? "";
      const day = /^\d{4}-\d{2}-\d{2}$/.test(q) ? q : todayKey();
      const view = journalView(readJournal(day));
      const ledger = (() => { try { return loadLedger(); } catch { return []; } })();
      let outcomes: OutcomeReport | null = null;
      try { outcomes = retriggerOutcomes(ledger, loadVerify(), 1, day, allIssueSnaps()); } catch { outcomes = null; }
      const census: McpCensus | null = [...view.entries].reverse().map(e => e.census).find(Boolean) ?? (day === todayKey() ? censusToday() : null);
      let upgraded: { count: number; fromDay: string } | null = null;
      try { const od = withSnapshotNs("", () => computeOvernightDiff(day)); if (od.hasData) upgraded = { count: od.baUpgrade, fromDay: od.fromDay }; } catch { upgraded = null; }
      const rep = buildDailyReport({ day, runs: view.entries as ReportRun[], uniqueMerchants: view.entries.length ? view.uniqueMerchants : null, ledger, outcomes,
        census, coverage: census ? censusCoverage(census, pullReads(LIVE_DATASETS)) : null, upgraded, expected: Object.values(LIVE_DATASETS).filter(d => d.daily).map(d => d.label), localDay: ts => localDay(new Date(ts)) });
      if (!pathname.endsWith(".xlsx")) { jsonRes(res, 200, { ...rep, ...dailyReportText(rep) }); return true; }
      const wb = XLSX.utils.book_new();
      for (const [name, aoa] of dailyReportSheets(rep)) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), name);
      res.writeHead(200, { "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="${day}_Daily-Report.xlsx"` });
      res.end(writeXlsx(wb));
      return true;
    }
    // ── GET /mcp/weekly-report[.xlsx]?day= — seven days ending on `day`, DISTINCT merchants (weekly-report.ts). Read only. ──
    if (method === "GET" && (pathname === "/mcp/weekly-report" || pathname === "/mcp/weekly-report.xlsx")) {
      const q = new URL(req.url ?? "/", "https://example.invalid").searchParams.get("day") ?? "";
      const day = /^\d{4}-\d{2}-\d{2}$/.test(q) ? q : todayKey();
      const days = weekDays(day);
      const journal = days.map(d => ({ day: d, entries: readJournal(d) }));
      const ledger = (() => { try { return loadLedger(); } catch { return []; } })();
      let snaps: IssueSnap[] = [];
      try { snaps = allIssueSnaps(); } catch { snaps = []; }
      let outcomes: OutcomeReport | null = null;
      try { outcomes = retriggerOutcomes(ledger, loadVerify(), WEEK_DAYS, day, snaps); } catch { outcomes = null; }
      const roster = withSnapshotNs("", () => {
        const bd = lastEodDayBefore(days[0]), bi = bd ? eodRosterIds(bd) : undefined;
        return { baseline: bd && bi ? { day: bd, ids: bi } : null,
          days: days.map(d => ({ day: d, ids: eodRosterIds(d) })).filter((x): x is { day: string; ids: string[] } => !!x.ids) };
      });
      const rep = buildWeeklyReport({ day, journal, ledger, outcomes, snaps, roster, localDay: ts => localDay(new Date(ts)) });
      if (!pathname.endsWith(".xlsx")) { jsonRes(res, 200, { ...rep, ...weeklyReportText(rep) }); return true; }
      const wb = XLSX.utils.book_new();
      for (const [name, aoa] of weeklyReportSheets(rep)) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), name);
      res.writeHead(200, { "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="${days[0]}_to_${day}_Weekly-Report.xlsx"` });
      res.end(writeXlsx(wb));
      return true;
    }
    // ── GET /mcp/alerts?day= — the daily counts vs each dataset's last earlier run-day (alerts.ts). Read only, sends nothing. ──
    if (method === "GET" && pathname === "/mcp/alerts") {
      const q = new URL(req.url ?? "/", "https://example.invalid").searchParams.get("day") ?? "";
      const day = /^\d{4}-\d{2}-\d{2}$/.test(q) ? q : todayKey();
      const today = readJournal(day) as unknown as JournalLike[];
      let prev: { day: string; entries: JournalLike[] } | null = null;
      for (let i = 1; i <= TRIAGE_BASELINE_MAX_GAP_DAYS_ALERTS && !prev; i++) {
        const d = new Date(`${day}T00:00:00`); d.setDate(d.getDate() - i);
        const k = localDay(d), e = readJournal(k);
        if (e.length) prev = { day: k, entries: e as unknown as JournalLike[] };
      }
      const rep = evaluateAlerts(day, today, prev);
      jsonRes(res, 200, { ...rep, text: alertsText(rep) });
      return true;
    }
    if (method === "GET" && pathname === "/mcp/journal") {
      const day = new URL(req.url ?? "/", "https://example.invalid").searchParams.get("date") || todayKey();
      jsonRes(res, 200, { day, ...journalView(readJournal(day)), enrichEscalateAt: ENRICHMENT_ESCALATE_AT });
      return true;
    }

    // ── GET /mcp/trend?days=14 — one point per day from each EOD ──
    // A day with no snapshot is null (a gap in the chart), never 0.
    if (method === "GET" && pathname === "/mcp/trend") {
      const days = Number(new URL(req.url ?? "/", "https://example.invalid").searchParams.get("days")) || 14;
      const points = withSnapshotNs(snapNs(), () => dailyTrend(days));
      jsonRes(res, 200, { points });
      return true;
    }

    // ── GET /mcp/daily-diff — same-day Index vs Index_EOD metrics (MCP method) ──
    if (method === "GET" && pathname === "/mcp/daily-diff") {
      const date = new URL(req.url ?? "/", "https://example.invalid").searchParams.get("date") || undefined;
      jsonRes(res, 200, { ...withSnapshotNs(snapNs(), () => computeDailyDiff(date)), ...snapScope() });
      return true;
    }

    // ── GET /mcp/overnight-diff — today's first run vs yesterday's last run ─────
    // Missing/failed enrichment that accumulated overnight + today's workload.
    if (method === "GET" && pathname === "/mcp/overnight-diff") {
      const date = new URL(req.url ?? "/", "https://example.invalid").searchParams.get("date") || undefined;
      jsonRes(res, 200, { ...withSnapshotNs(snapNs(), () => computeOvernightDiff(date)), ...snapScope() });
      return true;
    }

    // ── GET /mcp/state-compare — where merchants stand by state, vs yesterday ──
    // Roster-snapshot based (no portal calls). Every adID here is still on MCP, so
    // "Shipped" = shipped and NOT yet upgraded to BA.
    if (method === "GET" && pathname === "/mcp/state-compare") {
      const date = new URL(req.url ?? "/", "https://example.invalid").searchParams.get("date") || undefined;
      jsonRes(res, 200, { ...withSnapshotNs(snapNs(), () => computeStateCompare(date)), ...snapScope() });
      return true;
    }

    // ── GET /mcp/ba-upgrade — Shipped (MCP): who is left and what blocks them ──
    // Answers three questions off the ALREADY-loaded dataset (no portal calls):
    //   1. how many merchants are Shipped on MCP,
    //   2. how many of those are still NOT upgraded to BA (all of them — being in the MCP
    //      pull IS not-upgraded; the split that matters is ready-to-upgrade vs blocked),
    //   3. which readiness gate is blocking each one.
    if (method === "GET" && pathname === "/mcp/ba-upgrade") {
      if (!lastParsed) { jsonRes(res, 200, { hasData: false }); return true; }
      jsonRes(res, 200, { hasData: true, ...computeBaUpgradeReport(lastParsed, piResults) });
      return true;
    }

    // ── GET /mcp/analytics-gaps — merchants with NO Analytics project on the Overview ──
    // The same `clarityProjectGaps()` the workbook sheet and the Summary read, so the tab
    // and the export can never disagree. `hasData:false` = nothing is loaded yet — which is
    // NOT "every merchant has a project". `?limit=` caps the sample the tile renders.
    if (method === "GET" && pathname === "/mcp/analytics-gaps") {
      if (!lastParsed) { jsonRes(res, 200, { hasData: false }); return true; }
      // Same blocked-labelling as the sheet, when an index run has supplied the PiRows.
      const piByAdCg = new Map((piResults ?? []).map(r => [r.adID, r]));
      const cg = clarityProjectGaps(lastParsed, ad => isMerchantBlocked(piByAdCg.get(ad)));
      const limit = Math.max(1, Math.min(2000, Number(
        new URL(req.url ?? "/", "https://example.invalid").searchParams.get("limit") || 200)));
      jsonRes(res, 200, {
        hasData: true,
        scanned: cg.scanned, linked: cg.linked, missing: cg.missing, unknown: cg.unknown,
        missingInScope: cg.missingInScope, unknownInScope: cg.unknownInScope,
        carvedOut: cg.carvedOut, carvedOutMissing: cg.carvedOutMissing, carvedOutUnknown: cg.carvedOutUnknown,
        hasCosmosColumn: cg.hasCosmosColumn,
        // Which merchants — in-scope rows only (same as the sheet: a carved-out merchant is
        // counted, never listed), capped, with the cap stated rather than silently applied.
        rows: cg.rows.slice(0, limit),
        truncated: Math.max(0, cg.rows.length - limit),
        note: cg.hasCosmosColumn
          ? "MISSING = CosmosMetadata was read and carries no clarityProjectId. UNKNOWN = it could not be read — never counted as missing."
          : "⚠ The loaded dataset has NO CosmosMetadata column: every row is UNKNOWN and nothing here is a finding.",
      });
      return true;
    }

    // ── GET /mcp/failures — what is blocked, how many, and who should help ─────
    // Aggregates the LAST index run's failed steps two ways (by step, by error text)
    // and routes each to an owner via classifyBlocker(). Empty until an index run.
    //
    // SHIPPED + MCP ONLY. State and experience come from the loaded roster (`lastParsed`),
    // which is also what drove the run, so no extra portal calls. A queried adID that is
    // not Shipped, not MCP, or carries no state is EXCLUDED and reported separately —
    // never folded into the Shipped count.
    //
    // ⚠ `lastParsed` is NOT guaranteed to be MCP: the MCP tab's dataset selector can load
    // `processing_nonmcp`, and an uploaded export can be any population. Filtering on
    // Status alone (as this did) therefore counted non-MCP merchants.
    if (method === "GET" && pathname === "/mcp/failures") {
      const allRows = piResults ?? [];
      const stateOf = new Map<string, string>(), expOf = new Map<string, string>();
      const expKey = lastParsed?.expKey ?? "";
      if (lastParsed) {
        for (const row of lastParsed.allRows) {
          const ad = cellVal(row, lastParsed.adIdKey);
          if (!ad) continue;
          stateOf.set(ad.toLowerCase(), cellVal(row, lastParsed.statusKey));
          if (expKey) expOf.set(ad.toLowerCase(), cellVal(row, expKey));
        }
      }
      const isShipped = (s: string) => s.trim().toLowerCase() === "shipped";
      let unknownState = 0, nonShipped = 0, nonMcp = 0;
      const rows = allRows.filter(r => {
        const k  = String(r.adID).toLowerCase();
        const st = stateOf.get(k);
        if (st === undefined || st.trim() === "") { unknownState++; return false; }
        if (!isShipped(st)) { nonShipped++; return false; }
        // No Experience column ⇒ unverifiable; `mcpVerified:false` tells the GUI to say so
        // rather than let an unverified population read as MCP.
        if (expKey && expOf.get(k)?.toUpperCase() !== "MCP") { nonMcp++; return false; }
        return true;
      });
      jsonRes(res, 200, {
        hasRun: piResults !== null,
        scope: "Shipped · MCP",
        mcpVerified: !!expKey,
        queried: rows.length,          // Shipped MCP merchants in the last index run
        queriedAll: allRows.length,    // every merchant the run queried, any state
        nonShipped, nonMcp, unknownState,
        ...failureSummary(rows),
      });
      return true;
    }

    // ── GET /mcp/check-cdp ─────────────────────────────────────────────────────
    // ── The debug Chrome as the hub sees it (2026-12-18, debug-chrome.ts): no attach, 3 s at most. ─────────────────
    if (method === "GET" && pathname === "/mcp/chrome") {
      // 2026-12-24: what is on the port (headless or a window), the debug-profile processes (Windows) and the last start —
      // "the debug browser is not opening" answered from one page (https://example.invalid).
      jsonRes(res, 200, { mode: chromeV2() ? "v2" : "classic", ...(await chromeHealth()), shadow: shadowStatus(),
        kind: await debugChromeKind(), hiddenSetting: process.env.HUB_CHROME_HIDDEN ?? "", profile: DEBUG_PROFILE_DIR,
        processes: await debugChromeProcesses(), lastLaunch: lastChromeLaunch });
      return true;
    }
    // Drop the hub's own tab (v2): the next portal call opens a fresh one. Touches no tab of the user's, writes nothing.
    if (method === "POST" && pathname === "/mcp/chrome/reset") {
      await dropHubTab();
      jsonRes(res, 200, { reset: true, mode: chromeV2() ? "v2" : "classic" });
      return true;
    }
    // The storefront-check browser: hidden (headless) or a visible window (2026-12-23). GET reads it; POST {visible}
    // sets it until the hub restarts ({visible:null} = back to HUB_STORE_CHECK_BROWSER in hub.env). Writes nothing anywhere.
    if (method === "GET" && pathname === "/mcp/store-check-browser") {
      jsonRes(res, 200, { visible: storeCheckVisible(), default: storeCheckVisibleDefault() ? "visible" : "headless" });
      return true;
    }
    if (method === "POST" && pathname === "/mcp/store-check-browser") {
      let b: { visible?: boolean | null } = {};
      try { b = JSON.parse((await readBodyBuffer(req)).toString("utf8") || "{}"); } catch { /* empty */ }
      setStoreCheckVisible(typeof b.visible === "boolean" ? b.visible : null);
      jsonRes(res, 200, { visible: storeCheckVisible(), default: storeCheckVisibleDefault() ? "visible" : "headless" });
      return true;
    }
    if (method === "GET" && pathname === "/mcp/check-cdp") {
      jsonRes(res, 200, { ready: await cdpReady() });
      return true;
    }

    // ── POST /mcp/launch-chrome ────────────────────────────────────────────────
    if (method === "POST" && pathname === "/mcp/launch-chrome") {
      // Shadow mode (HUB_CHROME_HIDDEN, chrome-shadow.ts): hidden when the sign-in is checked, on screen to sign in.
      const hm = hiddenMode();
      if (hm) {
        void shadowLaunch({
          ready: cdpReady, signedIn: portalSignedIn, launch: hidden => launchChrome(hidden ? hiddenFlags(hm) : []),
          close: closeHubChrome, busy: chromeInUse, sleep: ms => new Promise(r => setTimeout(r, ms)), now: () => Date.now(),
        }, hm);
        jsonRes(res, 200, { launched: true, shadow: shadowStatus() });
        return true;
      }
      // A window on screen: start it · replace a leftover headless one · bring a hidden/minimized one forward (2026-12-23).
      jsonRes(res, 200, await openDebugChrome());
      return true;
    }

    // ── GET /mcp/status ────────────────────────────────────────────────────────
    // (The banner above says /mcp/status, but this first block is GET /mcp/last — the replay
    // endpoint; /mcp/status is the next block.)
    if (method === "GET" && pathname === "/mcp/last") {
      // Replayed by the tab on open. `null` = that step has not happened in this hub process.
      jsonRes(res, 200, { parsed: lastParsedEvent, index: piResults ? lastIndexEvent : null });
      return true;
    }

    // GET /mcp/status — heartbeat for the tab: is anything running, when did the last event leave.
    if (method === "GET" && pathname === "/mcp/status") {
      jsonRes(res, 200, {
        hasUpload: !!lastParsed, indexRunning: piRunning, hasIndex: !!piResults, autoProbe,
        liveRunning, running: piRunning || liveRunning,
        startedAt: runStartedAt || null, lastEventAt: lastEventAt || null, lastEventType: lastEventType || null,
        // Step k of N · n / N · ETA · Next — and, when finished, the summary that stays (activity.ts, 2026-12-18).
        activity: activity ? { ...activity, line: activityLine(activity), parts: activityParts(activity) } : null,
        // The last check (Re-read · DONE · storefronts) and which of the two the dock shows (activity.ts dockSource).
        check: lastCheck ? { ...lastCheck, line: checkLine(lastCheck), parts: checkParts(lastCheck) } : null,
        // Shadow mode (chrome-shadow.ts) for the header chip — memory only, no request to Chrome.
        chromeShadow: shadowStatus(),
        dockSource: dockSource(activity, lastCheck),
        // The header's run indicator (2026-12-10 UX phase 2): which dataset is loaded, how many are in scope,
        // since when. null = nothing loaded — never 0, never a dataset name it does not have.
        dataset: lastParsed ? (lastParsed.datasetLabel || "(uploaded file)") : null,
        inScope: lastParsed ? lastParsed.inScopeAdIds.length : null,
        loadedAt: lastParsed && lastParsedAt ? lastParsedAt : null,
        // "" = pulled in this process; else how it came back after a restart (loaded-run.ts) — nothing was re-read.
        restored: lastParsed ? loadedRestored : "",
        now: Date.now(),
      });
      return true;
    }

    return false;
  }

  return { handleRoute };
}
