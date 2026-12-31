/**
 * tools/modules/bug-fixing.ts
 *
 * Bug Fixing (MCP) — ONE action per merchant (2026-11-12, ops: "Bug Fixing as MCP. These
 * usually test failed and other issue might have. I may need to retrigger or validate the
 * test run.").
 *
 * A pure ladder: the caller reads every input through the EXISTING classifiers (merchant-side
 * blocker, JS-disabled, verified failed step, `missingStepRows` + the guardrail, the
 * enrichment verdict, the Discussion test, `computeGreenReady`) — nothing is re-derived here,
 * this only CHOOSES between their answers, first match wins:
 *
 *   0 UNKNOWN          payload or Discussion unread — re-pull (§0: never a verdict)
 *   1 MERCHANT-SIDE    determined ⇒ MOVE to Blocked on Merchant · undetermined ⇒ confirm first
 *   2 SCRIPT EMAIL     JS disabled — the test never RAN (§2), never "fix test"
 *   3 FIX STEP         a verified failed onboarding step — read the error, bill its owner
 *   4 RETRIGGER STEP   a real MISSING step the guardrail clears · else INVESTIGATE (held)
 *   5 ENRICHMENT       Failed ⇒ retrigger · Queued / In Progress ⇒ wait
 *   5b NO ACTION       the pipeline answered "Enrichment was skipped (reason: woocommerce_zero_publish)" — the store publishes
 *                      0%, Enrichment Missing is expected, and nothing else is not green (2026-12-29, ops)
 *   6 RE-RUN TEST      never ran · or a fix landed AFTER the failing test (stale verdict)
 *   7 FIX CONFIG       test failed after the last fix, but readiness is not green
 *   8 FIX TEST         test failed after the last fix, readiness green — a real failure
 *   9 MOVE → MT        test passed after entering Bug Fixing, readiness green (confirm)
 *  10 WAIT             test passed, readiness not green — the signal is named
 *
 * Automation (the tests-finished processor) is the usual mover INTO Bug Fixing, so the entry
 * time is the failing test's own time; freshness is judged against FIXES (hub ledger +
 * Discussion manual triggers), never against the entry itself.
 *
 * Where it sits: pure, no imports. `mcp-validation.ts` builds one `BugFixInput` per Bug
 * Fixing (MCP) merchant from the index-run PiRow + the Discussion + the guardrail's
 * `missingStepRows`, calls `bugFixAction`, and writes the `Bug Fixing Worklist` sheet of the
 * `bugfixing_mcp` retrigger-only workbook sorted by BUG_FIX_ORDER. Rule:
 * OPERATING-RULES.md §7g (also §0, §2 JS-disabled, §2c guardrail, §3 verified failures).
 * Vocabulary: "Bug Fixing" / "Merchant Testing" / "Blocked on Merchant" are portal states;
 * "readiness green" = every readiness signal green (`computeGreenReady`); the "Discussion"
 * is the merchant's activity log on the MerchantPortal portal.
 */

import { isTestRunTrigger, type ManualTrigger } from "./product-index";

/** Every action the ladder can choose — also the worklist's "Action" cell text. */
export type BugFixAction =
  | "UNKNOWN — re-pull"
  | "MOVE to Blocked on Merchant"
  | "MERCHANT-SIDE — confirm first"
  | "SCRIPT EMAIL — JS disabled"
  | "FIX STEP"
  | "RETRIGGER STEP"
  | "INVESTIGATE STEP — held"
  | "RETRIGGER ENRICHMENT"
  | "WAIT — enrichment running"
  | "RE-RUN TEST"
  | "FIX CONFIG — not green"
  | "FIX TEST — real failure"
  | "MOVE to Merchant Testing"
  | "WAIT — not green"
  | "NO ACTION — publish 0%";

/** Worklist order — worst / most actionable first. */
export const BUG_FIX_ORDER: BugFixAction[] = [
  "FIX TEST — real failure", "RE-RUN TEST", "RETRIGGER STEP", "RETRIGGER ENRICHMENT", "FIX STEP",
  "FIX CONFIG — not green", "INVESTIGATE STEP — held", "MOVE to Merchant Testing", "MOVE to Blocked on Merchant",
  "MERCHANT-SIDE — confirm first", "SCRIPT EMAIL — JS disabled", "WAIT — enrichment running", "WAIT — not green", "NO ACTION — publish 0%",
  "UNKNOWN — re-pull",
];

/**
 * The actions whose merchants go to the Test Runner (our own suite — a second, independent check).
 * Since the Test Runner Queue sheet was removed (2026-12-02, §7h) only tests/bugfixing-mcp.spec.ts
 * references this set — no production caller.
 */
export const TEST_RUNNER_ACTIONS: ReadonlySet<BugFixAction> = new Set(["RE-RUN TEST", "FIX TEST — real failure"]);

/**
 * One real MISSING step with the guardrail's answer: `fire` = stepRetriggerDecision allowed
 * it, `guard` = decisionCell text, `why` = the decision's reason sentence.
 */
export interface BugFixMissing {
  step: string; stepKey: string; fire: boolean; guard: string; why: string;
  /** `missingStepResolution()` — the worklist's "how to resolve" line (2026-12-09). */
  resolution?: string;
  /** What the Discussion says about this step: manual triggers + discarded ones ("" = none / unread). */
  history?: string;
}

/**
 * HOW TO RESOLVE one missing step (2026-12-09, ops: "for Bug Fixing, determine what step is
 * missing and how we can resolve it"). Keyed on the guardrail's own decision code
 * (`stepRetriggerDecision` — never its wording), so the sentence cannot promise a write the
 * gate refuses. The Discussion history the gate read rides along: a step tried before is a
 * human's call, and a trigger the pipeline DISCARDED will be discarded again.
 */
export interface StepResolutionInput {
  step: string; stepKey: string; code: string; guardWhy: string;
  lastTriggered: string; triggerCount: number; triggerSource: string;
  /** "" = no discarded trigger on record. */
  discardedNote: string;
}
export function missingStepResolution(m: StepResolutionInput): string {
  const tried = m.triggerCount ? `tried ${m.triggerCount}× (last ${day(m.lastTriggered) || "time UNKNOWN"}${m.triggerSource ? `, ${m.triggerSource}` : ""})` : "";
  switch (m.code) {
    case "never_triggered":
      return `RETRIGGER ${m.stepKey} — Merchant Fixer → 'Bug Fixing · MCP' (tick P5). Never triggered`;
    case "never_triggered_unverified":
      return `RETRIGGER ${m.stepKey} — but only one history source was read: check the Discussion for a manual trigger first`;
    case "already_triggered":
      return m.discardedNote
        ? `RESET, don't retrigger — the pipeline DISCARDED the trigger (${m.discardedNote}); another one is discarded too`
        : `INVESTIGATE — ${tried || "already triggered"} and still MISSING: a retrigger did not fix it. Read the step on the Onboarding tab / Discussion and escalate to its owner`;
    case "retry_allowed":
      return `RETRIGGER ${m.stepKey} again — ${tried || "triggered before"} and still MISSING; only VectorIndex / Enrichment are one-shot`;
    case "awaiting_result":
      return `WAIT — ${tried || "triggered"} too recently; its result is not in yet`;
    case "enrichment_skipped":
      return `INVESTIGATE — ${m.guardWhy}`;
    case "upstream_missing":
      return `FIX UPSTREAM FIRST — ${m.guardWhy}`;
    case "not_retriggerable":
      return `NO RETRIGGER KEY for '${m.step}' — the portal names a step we cannot POST: retrigger by hand on the portal, or escalate`;
    case "not_in_state":
      return `NOT IN THIS STATE — ${m.guardWhy}`;
    case "history_unknown":
      return "RE-PULL — the trigger history could not be read; never fired on UNKNOWN";
    case "out_of_priority":
      return "TICK P5 — Bug Fixing is P5; the Merchant Fixer only works it when P5 is ticked";
    case "enrichment_stalled":
    case "enrichment_not_processing":
      return `RETRIGGER ENRICHMENT — ${m.guardWhy}`;
    case "enrichment_running":
      return "WAIT — enrichment is Queued / In Progress inside the stall window; a retrigger does not make it faster";
    case "enrichment_age_unknown":
      return "CHECK READINESS — enrichment In Progress with no timestamp: backlog cannot be told from stall";
    case "enrichment_by_design":
      return "NONE — enrichment does not run until the merchant is Live";
    case "enrichment_completed":
    case "not_missing":
      return "NONE — not missing";
    default:
      return `REVIEW — guardrail code '${m.code || "?"}': ${m.guardWhy}`;
  }
}

/** Everything the ladder needs, already classified by the caller. */
export interface BugFixInput {
  /** Onboarding payload read (PiRow present, not unknown / fetch_error). */
  read: boolean;
  /** Was the merchant's Discussion read? false ⇒ test verdict and fix history are UNKNOWN. */
  discussionRead: boolean;
  /** Present only when merchant-side blocked; `determined` = the cause is not a guess (§1). */
  merchantSide?: { label: string; determined: boolean; action: string };
  /** `jsDisabledReason` — "" when the store is not known to be JS-disabled. */
  jsDisabled: string;
  /** A verified (not stale) failed step, Fully Onboarded already excused. */
  failedStep?: { name: string; error: string };
  /** Real missing steps (not by-design, not fleet-wide), with the guardrail's verdict. */
  missing: BugFixMissing[];
  /** onboardingEnrichmentVerdict(). Only Failed / InProgress change the action. */
  enrichment: "Completed" | "Failed" | "InProgress" | "Missing";
  /**
   * The portal test from the Discussion. `status` undefined = no verdict could be read;
   * `finishedAt` "" = no time; `unavailable` non-empty = why the verdict could not be read.
   */
  test: { status: "pass" | "fail" | "not_run" | undefined; finishedAt: string; unavailable: string };
  /** Newest fix on the merchant (ledger or Discussion manual trigger). "" = none on record. */
  lastFixAt: string; lastFixWhat: string;
  /** When it entered Bug Fixing. undefined = UNKNOWN (Discussion unread / no transition found). */
  enteredAt: string | undefined;
  /** computeGreenReady(): every readiness signal green. */
  green: boolean;
  /** Which readiness signals are not green, in words ("" when green). Enrichment is left out when `noActionSkip` is set. */
  notGreen: string;
  /** The newest Discussion skip ends the matter (`noActionSkipLabel`, fix-manual-rules.ts) — "" / undefined = none. */
  noActionSkip?: string;
}

/**
 * Is the test verdict newer than the last fix? FRESH = yes (or no fix on record) · STALE =
 * a fix landed after the test · UNKNOWN = the test has no time · "—" = no pass/fail to judge.
 */
export type TestFreshness = "FRESH" | "STALE" | "UNKNOWN" | "—";

/**
 * The newest FIX on a merchant — the hub ledger or a Discussion manual trigger, whichever is later. ONE rule for the Bug
 * Fixing worklist and Test Failed's `Changed After Last Test?` (2026-12-19, P1 "evidence beside each failure"). A
 * `Validation tests triggered manually` entry starts a test — it is not a fix (`isTestRunTrigger`), and neither is the hub's
 * own `test_trigger` ledger entry (Today › Trigger tests; found 2026-12-19: 6 of 77 Test Failed rows named it). Undated entries are
 * dropped (never guessed). undefined = no fix on record.
 */
export function newestFix(ledger: readonly { ts: string; action: string }[],
    manual: readonly ManualTrigger[] | undefined): { at: string; what: string } | undefined {
  return [
    ...ledger.filter(e => e.action !== "test_trigger").map(e => ({ at: e.ts, what: `${e.action} (hub ledger)` })),
    ...(manual ?? []).filter(m => !isTestRunTrigger(m)).map(m => ({ at: m.at, what: `${m.step || "step not named"} (Discussion${m.user ? `, ${m.user}` : ""})` })),
  ].filter(f => Number.isFinite(Date.parse(f.at))).sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];
}

/**
 * Test Failed › `Changed After Last Test?` — did a fix land AFTER the failing test? YES ⇒ the verdict predates the fix:
 * re-run the test before anything else. No ⇒ the failure stands on today's set-up: investigate. Same `testFreshness`
 * as the Bug Fixing ladder. A Discussion that was not read is UNKNOWN, never "no fix".
 */
export function changedAfterTestLabel(finishedAt: string, fix: { at: string; what: string } | undefined, discussionRead: boolean): string {
  const f = testFreshness({ test: { status: "fail", finishedAt, unavailable: "" }, lastFixAt: fix?.at ?? "" });
  if (f === "UNKNOWN") return "UNKNOWN — the test has no time";
  if (f === "STALE") return `YES — ${day(fix!.at)} ${fix!.what} came after the test (${day(finishedAt)}) → re-run the test first`;
  if (!fix) return discussionRead ? "No — no fix on record → investigate" : "UNKNOWN — Discussion not read (hub ledger: no fix)";
  return `No — last fix ${day(fix.at)} ${fix.what} is older than the test → investigate`;
}

/** The ladder's answer for one merchant — one worklist row. */
export interface BugFixVerdict {
  action: BugFixAction;
  why: string;
  /** The step key / TC / signal the action is about ("" = none). */
  target: string;
  freshness: TestFreshness;
}

/** ISO → epoch ms; "" / unparseable → NaN (every comparison with NaN is false). */
const t = (s: string) => Date.parse(s || "");
/** "2026-11-12T09:40:00Z" → "2026-11-12 09:40" for the `why` sentence; "" stays "". */
const day = (s: string) => (s || "").slice(0, 16).replace("T", " ");

/** Is the last test older than the last fix? UNKNOWN when the test has no time. */
export function testFreshness(i: Pick<BugFixInput, "test" | "lastFixAt">): TestFreshness {
  // Not run / unread: nothing to date.
  if (i.test.status !== "fail" && i.test.status !== "pass") return "—";
  if (!Number.isFinite(t(i.test.finishedAt))) return "UNKNOWN";
  // No fix on record ⇒ nothing could have made the verdict stale.
  if (!i.lastFixAt) return "FRESH";
  // (An unparseable lastFixAt compares false here and so reads FRESH.)
  return t(i.lastFixAt) > t(i.test.finishedAt) ? "STALE" : "FRESH";
}

/**
 * THE ladder (see the header table): returns the first matching action with its sentence.
 * Order is the rule; note merchant-side (rung 1) is checked BEFORE the Discussion-read
 * check, because it rests on the onboarding payload alone.
 */
export function bugFixAction(i: BugFixInput): BugFixVerdict {
  const freshness = testFreshness(i);
  /** Build a verdict; every verdict carries the same freshness for the row's column. */
  const v = (action: BugFixAction, why: string, target = ""): BugFixVerdict => ({ action, why, target, freshness });

  // 0 — payload unread.
  if (!i.read) return v("UNKNOWN — re-pull", "The onboarding payload was not read this run — nothing about this merchant can be judged");
  if (i.merchantSide) {
    return i.merchantSide.determined
      ? v("MOVE to Blocked on Merchant", `${i.merchantSide.label} — ${i.merchantSide.action}. The merchant must act; a test or retrigger cannot clear it`, i.merchantSide.label)
      : v("MERCHANT-SIDE — confirm first", `${i.merchantSide.label} — cause UNDETERMINED; confirm before moving`, i.merchantSide.label);
  }
  // 0b — Discussion unread: the remaining rungs all need it (test, fixes, triggers).
  if (!i.discussionRead) return v("UNKNOWN — re-pull", "The Discussion was not read — the test verdict and retrigger history are UNKNOWN");
  if (i.jsDisabled) return v("SCRIPT EMAIL — JS disabled", `The test never ran — ${i.jsDisabled}. Ask the merchant to enable JS (Email Tools → Script)`);
  if (i.failedStep) return v("FIX STEP", `${i.failedStep.name} failed — ${i.failedStep.error || "no error text"}. A failed step is never retriggered: read it and bill its owner`, i.failedStep.name);
  // 4 — missing steps: fire the ones the guardrail cleared; otherwise a human investigates.
  const fire = i.missing.filter(m => m.fire);
  if (fire.length) return v("RETRIGGER STEP", `MISSING and never triggered: ${fire.map(m => m.step).join(", ")} — Merchant Fixer → Bug Fixing segment`, fire.map(m => m.stepKey).join(", "));
  if (i.missing.length) {
    // The first held step's guard reason stands for the row.
    const m = i.missing[0];
    return v("INVESTIGATE STEP — held", `${i.missing.map(x => x.step).join(", ")} still MISSING — guardrail: ${m.guard}${m.why ? ` (${m.why})` : ""}. A human's call, not another auto-fire`, i.missing.map(x => x.stepKey || x.step).join(", "));
  }
  if (i.enrichment === "Failed")     return v("RETRIGGER ENRICHMENT", "Enrichment Failed (Readiness) — the test cannot be judged until it completes", "Enrichment");
  if (i.enrichment === "InProgress") return v("WAIT — enrichment running", "Enrichment is Queued / In Progress — re-run the test once it completes", "Enrichment");
  // 5b — the pipeline said nothing is requested (publish 0%) and nothing else is open.
  if (i.noActionSkip && !i.notGreen) return v("NO ACTION — publish 0%", `${i.noActionSkip}. Nothing else is not green — no action requested`, "Enrichment");

  // 6–10 — the test.
  const s = i.test.status;
  // Verdict unreadable ⇒ UNKNOWN (never "not run", never "failed").
  if (s === undefined || i.test.unavailable) {
    return v("UNKNOWN — re-pull", `The test verdict could not be read${i.test.unavailable ? ` — ${i.test.unavailable}` : ""}`);
  }
  if (s === "not_run") return v("RE-RUN TEST", "No test verdict on record — the test never ran (Not Run is never Test Failed)");
  if (s === "fail") {
    // A fix landed after the failing test — its verdict is out of date.
    if (freshness === "STALE") {
      return v("RE-RUN TEST", `The failing test (${day(i.test.finishedAt)}) is OLDER than the last fix (${day(i.lastFixAt)} — ${i.lastFixWhat}). Its verdict predates the fix`);
    }
    if (!i.green) {
      return v("FIX CONFIG — not green", `Test failed${freshness === "UNKNOWN" ? " (time UNKNOWN)" : ` ${day(i.test.finishedAt)}`}, and readiness is not green: ${i.notGreen}. Fix that, then re-run the test`, i.notGreen);
    }
    return v("FIX TEST — real failure", freshness === "UNKNOWN"
      ? "Test failed, readiness green — but the test time is UNKNOWN, so it may predate a fix: validate in Test Runner first"
      : `Test failed ${day(i.test.finishedAt)} with no fix since, and readiness is green — a real storefront failure. Read the timeline; validate in Test Runner`);
  }
  // pass (freshness is not consulted here: a pass is judged against the Bug Fixing entry)
  if (!i.green) return v("WAIT — not green", `Test passed, but readiness is not green: ${i.notGreen}`, i.notGreen);
  if (i.enteredAt === undefined) {
    return v("MOVE to Merchant Testing", `Test passed (${day(i.test.finishedAt)}) and readiness is green — Bug Fixing entry time UNKNOWN, so confirm the pass is the newer event`);
  }
  // Pass newer than the entry ⇒ move back. An unparseable entry time ("") compares false and
  // falls to RE-RUN TEST below rather than claiming the pass is newer.
  if (Number.isFinite(t(i.test.finishedAt)) && t(i.test.finishedAt) > t(i.enteredAt)) {
    return v("MOVE to Merchant Testing", `Test PASSED ${day(i.test.finishedAt)}, after entering Bug Fixing (${day(i.enteredAt)}), and readiness is green — confirm and move back`);
  }
  return v("RE-RUN TEST", `The passing test (${day(i.test.finishedAt) || "time UNKNOWN"}) is not newer than the move into Bug Fixing (${day(i.enteredAt)}) — re-run to confirm`);
}
