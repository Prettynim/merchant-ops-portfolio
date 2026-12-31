/**
 * tools/modules/daily-triage.ts
 *
 * THE daily triage view — "what do I work this morning?" answered once, read by both the
 * export's Visual Summary and the hub's MCP tab (`GET /mcp/today`). One function, two
 * surfaces, per the one-rule-two-surfaces rule; a triage page that disagreed with the
 * workbook would be worse than no triage page.
 *
 * It answers three questions and nothing else:
 *
 *   NEW        — this merchant's blocker was not there at yesterday's last run
 *   CARRIED    — the same blocker was already there, and for how long
 *   RESOLVED   — it was blocked yesterday and is not now (removed, never dropped)
 *   DO NOW     — the steps the guardrail will actually fire, and what it held, by reason
 *
 * ── The baseline (chosen 2026-09-24, ops) ─────────────────────────────────────────────
 *
 * **Yesterday's last run**, not "the previous run". A re-run at 16:00 must still say "new
 * since yesterday" — a delta against the previous run shrinks as you work, so the morning's
 * 12 new merchants would read as 0 by lunchtime and the day's real intake would vanish.
 * After a weekend / holiday with no run (2026-12-07) it is the last run of the most recent
 * earlier run-day (`findIssueBaseline`, ≤ TRIAGE_BASELINE_MAX_GAP_DAYS back) and says so.
 *
 * ── No baseline is UNKNOWN, and UNKNOWN is never zero ─────────────────────────────────
 *
 * If there is no prior-day snapshot carrying blockers — the first ever run, a skipped day,
 * a snapshot written before this module existed — then NEW and RESOLVED are **not** 0 and
 * the whole fleet is **not** "new". `baselineKnown` is false, every blocked merchant lands
 * in `carried` with `since: UNKNOWN`, and both surfaces print the words instead of a
 * number. "Nothing new today" and "we could not tell what was new today" are different
 * claims and must never render the same way.
 *
 * ── One row per merchant, worst blocker named ─────────────────────────────────────────
 *
 * Per ops: the shortest list that still says what to chase. The precedence below is NOT a
 * new rule — it is the existing one (§ "the earliest failure is the blocker, not the
 * loudest"), applied through the existing classifiers. Nothing here re-derives a verdict.
 *
 * ── Where it sits ─────────────────────────────────────────────────────────────────────
 * Called only via `buildTriage()` in `mcp-validation.ts` (the hub's MCP tab — route
 * `GET /mcp/today`, SSE ns "mcp" — and the workbook's Visual Summary TODAY block). Reads
 * the per-merchant index-run rows (`PiRow`, built in product-index.ts) and the blocker
 * snapshots written by index-snapshot.ts (`RosterSnap.issues`: adID → worstBlocker
 * signature, one per day). `worstBlocker` is ALSO what mcp-validation uses to WRITE those
 * signatures, so the writer and the reader are the same function (§7c). Rules:
 * OPERATING-RULES.md §7c (TODAY), §0 (no baseline is UNKNOWN), §2 (merchant-side blocked
 * counted, never listed), §2c (DO NOW is the guardrail's verdict), §5.
 *
 * Vocabulary: adID = advertiser ID (merchant key); P1–P5 = priority bands by portal state
 * (retrigger-policy.ts); "merchant-side" = a failure the merchant must fix (§1).
 *
 * Reading order: worstBlocker → dailyTriage (today's rows → baseline → NEW / CARRIED /
 * RESOLVED → DO NOW).
 */

import {
  isMerchantBlocked, merchantBlockedReason, primaryFailedStep, stepToFix,
  missingStepsExcludingEnrichment, isFullyOnboarded, platformLabel,
  onboardingEnrichmentVerdict, stepGaps,
  type PiRow, type StepGap,
} from "./product-index";
import { statePriority, priorityTag } from "./retrigger-policy";
import { enrichSheetAction } from "./fix-manual-rules";
import { enrichS2Route, ENRICH_S2_STEP } from "./fix-coverage";
import { readIssueSnapshot, issueHistoryDays, findIssueBaseline, baselineReadIds, TRIAGE_BASELINE_MAX_GAP_DAYS } from "./index-snapshot";

/** What is holding ONE merchant, and who owns it. */
export type TriageKind =
  | "merchant_blocked"    // their storefront / their credentials — our worklist excludes them
  | "step_failed"         // a step ran and broke — read its error, bill its owner
  | "step_missing"        // a step never ran — the retrigger candidate
  | "enrichment_failed"   // enrichment is not in the queue at all
  | "unknown";            // the merchant was never indexed — never "clean"

/** One merchant's line in NEW / CARRIED / RESOLVED. */
export interface TriageRow {
  adID:      string;
  /** platformLabel() — "Shopify" / the portal's Platform / "Non-Shopify (unknown)". */
  platform:  string;
  pri:       string;        // "P1" … "P5" · "—"   ("" on a RESOLVED row: today's state unknown here)
  priLabel:  string;
  /** Portal state today ("" on RESOLVED rows). */
  state:     string;
  /** On RESOLVED rows this is always "unknown" — the kind is not carried in the baseline. */
  kind:      TriageKind;
  /** The one thing holding this merchant, in words. Never "". */
  blocker:   string;
  /** What to do about it — the action, not a restatement of the problem. */
  action:    string;
  /** "new" · "3d" · "≥30d" · "UNKNOWN" — how long this blocker has been on this merchant. */
  since:     string;
  /** The stable fingerprint compared day over day. Internal, but exported for the tests. */
  signature: string;
}

/**
 * One group of guardrail refusals: `code` = the decision code as printed by decisionCell
 * minus the "No — " prefix (e.g. "already triggered"), `why` = the FIRST row's sentence.
 */
export interface HeldReason { code: string; count: number; why: string }

/** The whole TODAY view — rendered by the hub's MCP tab and the Visual Summary. */
export interface DailyTriage {
  asOf:          string;   // YYYY-MM-DD of this run
  baselineDay:   string;   // the day the baseline came from ("" when none)
  /** Run-less days stepped over to reach it (weekend / holiday). 0 = yesterday. */
  baselineGapDays: number;
  /** Was a prior-day blocker snapshot readable? False ⇒ NEW / RESOLVED are UNKNOWN. */
  baselineKnown: boolean;
  /** Why there is no baseline, in words. "" when there is one. */
  baselineNote:  string;
  /** Baseline blockers that were Enrichment Stage 2 below Live — BY DESIGN since 2026-12-18, so neither carried nor
   *  RESOLVED (nothing was fixed; the rule changed). Counted, never folded into resolved. */
  byDesignNow?: number;

  newToday: TriageRow[];
  carried:  TriageRow[];
  resolved: TriageRow[];
  /** Blocked at the baseline, NOT in today's in-scope list (left the pull, out of scope now, or not read) — never
   *  RESOLVED (§4: LEFT is not resolved). 2026-12-17: counting them made one Processing run read "Resolved 3,647". */
  left:     TriageRow[];

  /** Steps an automated run will fire right now — the guardrail's own verdict. */
  fireNow:  { adID: string; step: string; stepKey: string; pri: string; state: string }[];
  /** Everything it refused, grouped by the reason it gave. */
  held:     HeldReason[];

  /** Merchants with no PiRow — nothing was read, so they are neither blocked nor clean. */
  notIndexed: number;
  /** Blocked merchants whose state carries no priority band. Counted, never folded into P1. */
  unknownBand: number;
  /**
   * Merchant-side blocked, split the same three ways. **Counted here and named NOWHERE
   * else on this surface**: a blocked adID appears on exactly three sheets
   * (`Merchant-Side Ingestion` · `Client Blocked (Re-OAuth)` · `Summary`), and the triage
   * [Note: per OPERATING-RULES.md §2 the Client Blocked list is now a `Kind` inside the
   * merged `Merchant-Side Ingestion` sheet, so today that is TWO sheets.]
   * is not one of them. Removed, never dropped — the count is printed with a pointer to
   * their own sheet, because a merchant who became blocked overnight is still news even
   * though nobody here can work them.
   */
  merchantBlocked: { newToday: number; carried: number; resolved: number };
}

/** A merchant with no blocker at all. `signature` "" means clean. */
const CLEAN = "";

/**
 * The ONE blocker for one merchant, worst first. Every branch delegates to the existing
 * classifier for that surface — this function chooses BETWEEN them, it never re-implements
 * one. Returns `undefined` for a merchant with nothing holding it.
 *
 * @param pr        the merchant's index-run row; `undefined` = not indexed (UNKNOWN bucket)
 * @param platform  the portal's Platform cell (blank allowed — stepGaps then skips
 *                  Shopify-only steps rather than assuming them)
 * @param agentKind the portal's AgentKind (content agents have a different step set)
 * @param fleetWide steps MISSING for ≥98% of read merchants (§4b) — not counted as gaps
 * @returns kind / blocker sentence / action sentence / signature. The signature is the
 *          day-over-day fingerprint: stable for the same blocker, different for a different
 *          one (e.g. "failed:Collection Ingestion", "missing:A,B" sorted). Changing its
 *          format makes every merchant read NEW the next day.
 */
export function worstBlocker(
  pr: PiRow | undefined,
  platform: string,
  agentKind: string,
  fleetWide: Set<string>,
  /** The merchant's portal state. Given ⇒ an Enrichment Stage 2 NotStarted / Queued / In Progress below Live is BY DESIGN
   *  (`enrichS2Route`, the Fix Queue's own rule) and is no blocker — 2026-12-18 audit: 1,604 of "1,624 carried" were that.
   *  Omitted ⇒ the old reading (every caller in the hub passes it). */
  state?: string,
): { kind: TriageKind; blocker: string; action: string; signature: string } | undefined {
  // No PiRow at all: nothing was read. UNKNOWN is not clean and it is not a blocker we can
  // name — it is its own bucket, and it stays visible until somebody indexes the merchant.
  if (!pr) {
    return { kind: "unknown", blocker: "Not indexed — the onboarding summary was never read",
             action: "Run the index over this merchant before judging it",
             signature: "unknown:not-indexed" };
  }

  // 1 — Merchant-side. The whole step table is downstream of an ingestion that cannot run
  //     without them, so nothing below this is the real cause. A BLOCKER OUTRANKS THE STATE.
  if (isMerchantBlocked(pr)) {
    const why = merchantBlockedReason(pr) || "merchant-side blocked";
    // Signature truncated to 80 chars so a long verbatim reason stays a stable key.
    return { kind: "merchant_blocked", blocker: why,
             action: "Merchant-side — see 'Merchant-Side Ingestion'; not our worklist",
             signature: `merchant:${why.slice(0, 80)}` };
  }

  // The portal's own "completed successfully" makes leftover onboarding errors stale — it
  // outranks our derivations, within scope. Enrichment is a different surface and still gates.
  const onboardingTrusted = isFullyOnboarded(pr);

  // 2 — The earliest FAILED step is the blocker, not the loudest; later ones are cascades.
  if (!onboardingTrusted) {
    const byDesign = (s: { stepName: string; errorMessage?: string }) =>
      state !== undefined && s.stepName === ENRICH_S2_STEP && enrichS2Route(state, String(s.errorMessage ?? "")).route === "by_design";
    const failed = primaryFailedStep(state === undefined ? pr : { ...pr, failedSteps: (pr.failedSteps ?? []).filter(s => !byDesign(s)) });
    if (failed) {
      return { kind: "step_failed", blocker: stepToFix(pr) || failed.stepName,
               action: `Read the error on ${failed.stepName} and bill its owner — a FAILED step is never retriggered`,
               signature: `failed:${failed.stepName}` };
    }
  }

  // 3 — A step that never ran. Enrichment-before-Live and fleet-wide-missing are excluded:
  //     the first is by design, the second is a stale expectation, not a gap.
  if (!onboardingTrusted) {
    // `undefined` = step table unread ⇒ nothing derived (falls through); `[]` = read, no gap.
    const gaps: StepGap[] | undefined = stepGaps(pr, platform, agentKind);
    const real = missingStepsExcludingEnrichment(gaps, fleetWide);
    if (real && real.length) {
      const names = real.map(g => g.step);
      return { kind: "step_missing", blocker: `MISSING: ${names.join(" · ")}`,
               action: `Retrigger candidate — see 'Missing Steps (Action)' for the guardrail's verdict`,
               signature: `missing:${[...names].sort().join(",")}` };
    }
  }

  // 4 — Enrichment. Failed is never expected, in any state; Missing before Live is by design
  //     and is therefore NOT a blocker here (the guardrail says the same).
  if (onboardingEnrichmentVerdict(pr) === "Failed") {
    return { kind: "enrichment_failed", blocker: "Enrichment FAILED — not in the queue at all",
             action: "Retrigger enrichment — it is not backlog, it stopped",
             signature: "enrichment:failed" };
  }

  // Nothing holding the merchant (or an unread step table with no other signal).
  return undefined;
}

/** Everything dailyTriage needs; assembled by buildTriage() in mcp-validation.ts. */
export interface TriageInput {
  /** In-scope merchants, already gated by state ∩ eligibility ∩ safety by the caller. */
  merchants: { adID: string; state: string; platform: string; agentKind: string }[];
  /** adID → index-run row; an absent key = not indexed. */
  piByAd:    Map<string, PiRow>;
  /** Fleet-wide MISSING step names (§4b). */
  fleetWide: Set<string>;
  /** `missingStepRows()` output — the guardrail's own verdicts, never recomputed here. */
  msRows:    { adID: string; step: string; stepKey: string; state: string; pri: string;
               autoEligible: boolean; guard: string; guardWhy: string }[];
  /** Today, as YYYY-MM-DD. Injected so the tests are not clock-dependent. */
  today:     string;
  /**
   * Whether the snapshot on disk is a baseline FOR THIS POPULATION. Default true.
   *
   * ⚠ 2026-09-29, ops. `RosterSnap.issues` is written by the MCP daily pull and by nothing
   * else, so it is a baseline for the MCP fleet — not for the non-MCP state slices. Diffed
   * against it, a Flighting non-MCP run reported 20 merchants as NEW (they were merely
   * never in the MCP population) and would have reported every MCP merchant missing from
   * its own narrower pull as RESOLVED — "Gone from the pull, confirm it upgraded".
   *
   * That is the precise failure Domain Rule 7c names: a baseline that does not cover this
   * population is NO baseline, and no baseline is UNKNOWN, never zero and never intake.
   * So a population that does not write the snapshot does not read it either.
   */
  baselineAvailable?: boolean;
  /** Why the baseline does not apply — printed instead of a number. */
  baselineUnavailableNote?: string;
  /**
   * A lighter split run (2026-10-14) diffs against the MCP baseline for PART of its
   * population. `baselineCovers(adID)` = the baseline applies to this merchant today (it is
   * on MCP) — anyone else (the non-MCP half of a Processing run) is CARRIED with an UNKNOWN
   * age, never NEW. `baselineScope(adID)` = a baseline entry belongs to THIS run's
   * population — anyone else is another run's to resolve, never "gone from the pull" here.
   * Omit both for the full MCP pull.
   */
  baselineCovers?: (adID: string) => boolean;
  baselineScope?:  (adID: string) => boolean;
}

/**
 * Build the triage view. Pure apart from reading the snapshot files, which are injected in
 * the tests via `deps`.
 *
 * Steps: (1) worstBlocker for every in-scope merchant → today's rows + signatures;
 * (2) find the baseline (yesterday's last run, or the last run-day within the gap cap);
 * (3) bucket each row NEW / CARRIED, and each baseline blocker that is gone as RESOLVED;
 * (4) sort; (5) DO NOW from the guardrail's msRows.
 */
export function dailyTriage(
  input: TriageInput,
  deps: {
    readIssueSnapshot: typeof readIssueSnapshot;
    issueHistoryDays:  typeof issueHistoryDays;
    /** The adIDs the baseline day READ (index-snapshot baselineReadIds); absent = every merchant counts as covered. */
    baselineRead?:     (day: string) => Set<string> | undefined;
  } = { readIssueSnapshot, issueHistoryDays, baselineRead: baselineReadIds },
): DailyTriage {
  const { merchants, piByAd, fleetWide, msRows, today } = input;

  // ── Today's blockers ────────────────────────────────────────────────────────
  const rows: TriageRow[] = [];
  // adID → today's signature (CLEAN "" for a clean merchant). An adID ABSENT from this map
  // was not in today's in-scope list at all — used below for "gone from the pull".
  const nowSig = new Map<string, string>();
  let notIndexed = 0, unknownBand = 0, byDesignNow = 0;

  for (const m of merchants) {
    const pr = piByAd.get(m.adID);
    const w  = worstBlocker(pr, m.platform, m.agentKind, fleetWide, m.state);
    // Clean: recorded (so a baseline blocker can be RESOLVED against it), no row.
    if (!w) { nowSig.set(m.adID, CLEAN); continue; }
    // Not-indexed merchants still become rows (kind "unknown") AND are counted.
    if (w.kind === "unknown") notIndexed++;
    const band = statePriority(m.state);
    if (band.pri === null) unknownBand++;
    nowSig.set(m.adID, w.signature);
    // A failed enrichment step reads by its exact word and the state (2026-12-15 later): not Live below
    // Shipped / Flighting is by design; Skipped means enrichment already exists (no action); Published not Live gets the skip-live-check retrigger.
    const fs = w.kind === "step_failed" ? primaryFailedStep(pr) : undefined;
    const enr = fs ? enrichSheetAction(fs.stepName, String(fs.errorMessage || fs.status || ""), m.state) : null;
    rows.push({
      adID: m.adID, platform: platformLabel(m.adID, m.platform),
      pri: priorityTag(m.state), priLabel: band.label, state: m.state,
      kind: w.kind, blocker: w.blocker, action: enr?.action ?? w.action,
      since: "", signature: w.signature,
    });
  }

  // ── The baseline: yesterday's LAST run ──────────────────────────────────────
  // A population that does not write the snapshot must not read it: the file covers the
  // MCP fleet, and diffing a different population against it invents both NEW and RESOLVED.
  // Yesterday's, or — after a weekend / holiday with no run — the last earlier run-day's.
  const applicable = input.baselineAvailable !== false;
  const found = applicable ? findIssueBaseline(today, deps.readIssueSnapshot) : undefined;
  // undefined = no usable baseline; {} = a baseline day on which nobody was blocked.
  const base = found?.issues;
  const baselineKnown = base !== undefined;
  // The sentence printed in place of numbers; three cases: known (maybe with a gap note),
  // not applicable to this population, or no snapshot within the gap cap.
  const baselineNote = baselineKnown
    ? (found!.gapDays > 0
      ? `No run on the ${found!.gapDays} day(s) before today — baseline is the last run of ${found!.day}, `
      + "so NEW / RESOLVED cover everything since then."
      : "")
    : !applicable
    ? (input.baselineUnavailableNote
      || "This population keeps no day-over-day baseline, so NEW and RESOLVED cannot be computed for it. "
       + "Every blocked merchant is listed as carried with an UNKNOWN age; this is not a claim that nothing arrived today.")
    : `No blocker snapshot in the ${TRIAGE_BASELINE_MAX_GAP_DAYS + 1} day(s) before ${today} — NEW and RESOLVED cannot be computed. `
    + "Every blocked merchant is listed as carried with an UNKNOWN age; this is not a claim "
    + "that nothing arrived today.";

  const newToday: TriageRow[] = [];
  const carried:  TriageRow[] = [];
  const resolved: TriageRow[] = [];
  const left: TriageRow[] = [];
  const merchantBlocked = { newToday: 0, carried: 0, resolved: 0 };
  // Rows outside the baseline's population (split runs: the non-MCP half).
  let uncovered = 0;

  // A merchant-side-blocked adID is COUNTED on this surface and NAMED on none of it — the
  // export's scope gate allows its adID on exactly three sheets and the triage is not one
  // of them. `isMerchantBlockedSig` reads the signature rather than re-running the
  // classifier, so the resolved branch (which only has yesterday's signature to go on) and
  // the today branch agree by construction.
  const blockedRow = (sig: string) => sig.startsWith("merchant:");

  // No baseline: everything is CARRIED with an UNKNOWN age; NEW / RESOLVED stay empty and
  // the surfaces print baselineNote instead of 0.
  if (!baselineKnown) {
    for (const r of rows) {
      if (blockedRow(r.signature)) { merchantBlocked.carried++; continue; }
      carried.push({ ...r, since: "UNKNOWN" });
    }
  } else {
    const prev = base!;
    // A merchant the baseline day did not READ (its state was not read by that pull) cannot be NEW — 2026-12-28: MCP Only
    // read 3 states on Dec 23 and every state on Dec 28, and the newly read states' blockers came out NEW. A caller's own
    // baselineCovers (a split run) wins.
    const readIds = input.baselineCovers ? undefined : deps.baselineRead?.(found!.day);
    const covers = input.baselineCovers ?? (readIds ? (ad: string) => readIds.has(ad) : undefined);
    for (const r of rows) {
      // Not covered by the baseline's population ⇒ cannot be NEW; carried with UNKNOWN age.
      if (covers && !covers(r.adID)) {
        uncovered++;
        if (blockedRow(r.signature)) { merchantBlocked.carried++; continue; }
        carried.push({ ...r, since: "UNKNOWN" });
        continue;
      }
      // NEW = baseline had no signature for this merchant, or a different one.
      const was = prev[r.adID];
      const isNew = was !== r.signature;
      if (blockedRow(r.signature)) {
        if (isNew) merchantBlocked.newToday++; else merchantBlocked.carried++;
        continue;
      }
      if (!isNew) {
        // Same blocker as yesterday — how many consecutive days back does it go?
        const days = deps.issueHistoryDays(r.adID, r.signature, today);
        carried.push({ ...r, since: days.capped ? `≥${days.days}d` : `${days.days}d` });
      } else {
        // Absent yesterday, or a DIFFERENT blocker today. A changed blocker is new work:
        // "still broken" and "broken by something else now" are not the same row.
        newToday.push({ ...r, since: "new" });
      }
    }
    // Was blocked at the baseline, is not now. Removed, never dropped.
    const stateNow = new Map(merchants.map(m => [m.adID, m.state]));
    for (const [adID, sig] of Object.entries(prev)) {
      // Clean at the baseline — nothing to resolve.
      if (!sig || sig === CLEAN) continue;
      // Another run's population — not ours to call resolved (split runs).
      if (input.baselineScope && !input.baselineScope(adID)) continue;
      const now = nowSig.get(adID);
      if (now === sig) continue;                 // still carried
      if (now && now !== CLEAN) continue;        // changed blocker — already counted as new
      if (blockedRow(sig)) { merchantBlocked.resolved++; continue; }
      // A Stage 2 signature on a merchant still below Live: the rule changed, nothing was fixed — not resolved.
      if (now === CLEAN && sig === `failed:${ENRICH_S2_STEP}` && statePriority(stateNow.get(adID) ?? "").pri !== 1) { byDesignNow++; continue; }
      // Not read in scope today: LEFT, never resolved — only a merchant read today and clean is resolved.
      (now === undefined ? left : resolved).push({
        adID, platform: platformLabel(adID), pri: "", priLabel: "", state: "",
        kind: "unknown",
        blocker: sig,
        // `now === undefined`: not in today's IN-SCOPE list — which covers both "left the
        // pull" and "still pulled but out of scope now"; the sentence names only the first.
        action: now === undefined
          ? "Not in today's in-scope list (left the pull or out of scope) — NOT counted as resolved"
          : `Cleared since ${found!.day}`,
        since: "", signature: sig,
      });
    }
  }

  // Worst first, then oldest first — a P1 carried for 9 days outranks a P3 that arrived today.
  // Unknown band sorts last (99).
  const bandOf = (r: TriageRow) => statePriority(r.state).pri ?? 99;
  // "12d" → 12, "≥30d" → 30; "UNKNOWN" / "new" → 0 (no digits), i.e. sorted as youngest.
  const ageOf  = (r: TriageRow) => parseInt(r.since.replace(/\D/g, ""), 10) || 0;
  newToday.sort((a, b) => bandOf(a) - bandOf(b) || a.adID.localeCompare(b.adID));
  carried.sort((a, b) => bandOf(a) - bandOf(b) || ageOf(b) - ageOf(a) || a.adID.localeCompare(b.adID));
  resolved.sort((a, b) => a.adID.localeCompare(b.adID));
  left.sort((a, b) => a.adID.localeCompare(b.adID));

  // ── DO NOW — the guardrail's own arithmetic, not a second opinion ───────────
  const fireNow = msRows.filter(m => m.autoEligible)
    .map(m => ({ adID: m.adID, step: m.step, stepKey: m.stepKey, pri: m.pri, state: m.state }))
    .sort((a, b) => (statePriority(a.state).pri ?? 99) - (statePriority(b.state).pri ?? 99)
                 || a.adID.localeCompare(b.adID));

  // Group every refusal by its code; the first row's sentence stands for the group.
  const heldBy = new Map<string, { count: number; why: string }>();
  for (const m of msRows) {
    if (m.autoEligible) continue;
    // m.guard is decisionCell() output, e.g. "No — already triggered" → "already triggered".
    const code = m.guard.replace(/^No — /, "");
    const e = heldBy.get(code);
    if (e) e.count++;
    else heldBy.set(code, { count: 1, why: m.guardWhy });
  }
  const held: HeldReason[] = [...heldBy.entries()]
    .map(([code, v]) => ({ code, count: v.count, why: v.why }))
    .sort((a, b) => b.count - a.count || a.code.localeCompare(b.code));

  return {
    asOf: today, baselineDay: found?.day ?? "",
    baselineGapDays: found?.gapDays ?? 0,
    baselineKnown,
    baselineNote: uncovered > 0
      ? `${baselineNote ? baselineNote + " " : ""}${uncovered} merchant(s) are outside the MCP baseline (non-MCP) — `
        + "listed as carried with an UNKNOWN age, never as new."
      : baselineNote,
    newToday, carried, resolved, left, fireNow, held,
    notIndexed, unknownBand, merchantBlocked, byDesignNow,
  };
}

