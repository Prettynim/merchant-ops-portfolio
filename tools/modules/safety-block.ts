/**
 * Blocked on Safety — one action per merchant (2026-12-09, ops: "merchants in Blocked on
 * Safety that are onboarded, safe and eligible need to move to Processing to re-onboard;
 * ClosedUnavailable / ClosedPassword / ClosedOther — check whether the site is really
 * password-protected or unreachable, then pre-onboarding check; SitescrapeFailed /
 * SkipNoProducts — pre-onboarding check").
 *
 * PURE. Callers pass values they have already read (mcp-validation.ts `safetyBlockRows`), so
 * this module has no dependency on the workbook and is pinned on its own by
 * tests/safety-block.spec.ts. It only CHOOSES between existing rules — `safetyOverrideOf`
 * (§7e — the ATS override outranks the automated verdict) and the browser's `site-verdict`
 * (§7B — only a browser may condemn a site). Nothing here re-implements either.
 *
 * Nothing is written to the portal: MerchantPortal has no state-change endpoint we use, so every
 * MOVE is a recommendation for a human, and "PRE-ONBOARDING CHECK" is a worklist label (not a
 * portal state). A safety re-run goes through Merchant Fixer → Blocked on Safety → Safety.
 *
 * First match wins:
 *   1. readiness NOT read                         → UNKNOWN (never a verdict — Domain Rule 0)
 *   2. safe (verdict Safe, or ATS override found):
 *        Cosmos Onboarded + Eligible              → MOVE to Processing — re-onboard
 *        Cosmos Onboarded + eligibility unread    → UNKNOWN
 *        Cosmos Onboarded + not Eligible          → HOLD (eligibility)
 *        Cosmos status blank / unread             → UNKNOWN
 *        Cosmos anything else                     → NO MOVE (never onboarded — cannot onboard)
 *   3. not Safe and the override is UNREADABLE    → UNKNOWN (an override would clear any verdict)
 *   4. (removed 2026-12-10, ops) Unsafe + Cosmos Onboarded + Eligible used to MOVE after confirming;
 *      the Readiness tab still read Unsafe and ops moved the merchant straight back. It is rule 9 now.
 *   5. Closed{Unavailable,Password,Other}         → the browser decides:
 *        INACCESSIBLE                             → PRE-ONBOARDING CHECK (confirmed)
 *        ACCESSIBLE                               → RE-RUN SAFETY CHECK (the Closed verdict looks stale)
 *        REVIEW                                   → CONFIRM by hand
 *        not probed                               → STOREFRONT CHECK needed (UNKNOWN)
 *   6. SkipNoProducts                            → PRE-ONBOARDING CHECK, checked against ingestion:
 *        no_products (processed 0) ⇒ CONFIRMED · other merchant-side ⇒ that reason ·
 *        Product Ingestion Success ⇒ RE-RUN SAFETY CHECK (stale) · unread ⇒ UNCONFIRMED
 *      SitescrapeFailed                          → PRE-ONBOARDING CHECK
 *   7. Inconclusive                               → RE-RUN SAFETY CHECK
 *   8. blank verdict (readiness read)             → RETRIGGER — Safety Check Not Run
 *   9. Unsafe                                     → STAYS blocked (a real Unsafe)
 *  10. anything else                              → REVIEW (verbatim)
 */

// ════════════════════════════════════════════════════════════════════════════
// Blocked on Merchant — JS enabled ⇒ Processing, unless a block reason is on record
// (2026-12-09, ops: "if Blocked on Merchant appears as JS enabled, it needs to go to
// Processing as well — but if Onboarding Status Details or the Discussion shows a block
// reason, it remains").
//
// Two block-reason sources, both read by the index run (the merchant is carved out of every
// other sheet):
//   • onboarding payload — the merchant-side rules (`merchantBlockedReason`: §1 ingest rules +
//     the WooCommerce credential subset). The caller passes the reason, "" = none matched.
//   • Discussion — the reason on the CURRENT Blocked on Merchant episode (`blockedStay`).
// A Discussion reason that is ONLY about JavaScript is the thing JS-enabled overturns, so it
// does not keep the merchant blocked — but the move is CONFIRM-first, not automatic.
//
// First match:
//   IsJSEnabled false                       → STAYS (JS disabled — Script email)
//   IsJSEnabled blank                       → UNKNOWN
//   onboarding payload not read             → UNKNOWN
//   onboarding block reason                 → REMAINS (reason)
//   Discussion not read                     → UNKNOWN
//   Discussion reason, not JS-only          → REMAINS (reason)
//   Discussion reason JS-only               → MOVE, confirm first
//   no reason anywhere                      → MOVE to Processing
// ════════════════════════════════════════════════════════════════════════════

export const MB_ACTIONS = ["move_processing", "move_processing_confirm", "remains_onboarding", "remains_discussion", "unknown", "stays_js_off", "no_move_not_onboarded"] as const;
export type MbAction = typeof MB_ACTIONS[number];
export const MB_ACTION_LABEL: Record<MbAction, string> = {
  move_processing:         "MOVE to Processing — JS enabled, no block reason",
  move_processing_confirm: "MOVE to Processing — CONFIRM (block reason was JS only)",
  remains_onboarding:      "REMAINS — block reason in Onboarding Status Details",
  remains_discussion:      "REMAINS — block reason in the Discussion",
  unknown:                 "UNKNOWN — not enough read to decide",
  stays_js_off:            "STAYS — JS disabled (Script email)",
  no_move_not_onboarded:   "NO MOVE — not Onboarded in Cosmos (cannot onboard)",
};
/** A block reason that is only about JavaScript being off. */
export const MB_JS_ONLY_RE = /^\W*(no\s*-?\s*js|js\s*(is\s*)?(disabled|off|not\s*enabled)|javascript\s*(is\s*)?(disabled|off|not\s*enabled)|no\s*javascript)\W*$/i;

export interface MbInput {
  /** `portalJsFlag()` — "true" | "false" | "". */
  js: string;
  /** Onboarding payload read? false = no PiRow / summary unread. */
  onboardingRead: boolean;
  /** `merchantBlockedReason()` — "" = no merchant-side rule matched. */
  onboardingReason: string;
  /** Discussion read? */
  discussionRead: boolean;
  /** Reason on the current Blocked on Merchant episode ("" = none stated / no episode found). */
  discussionReason: string;
  /** CosmosMetadata `status` verbatim ("" = blank / no column = UNKNOWN). Gates the MOVE only. */
  cosmosStatus: string;
}

export function merchantBlockAction(x: MbInput): { action: MbAction; why: string } {
  const d = mbDecide(x);
  if (d.action !== "move_processing" && d.action !== "move_processing_confirm") return d;
  // 2026-12-09, ops: "not onboarded ⇒ cannot onboard, out of scope" — the same rule as Blocked
  // on Safety. It gates only a MOVE: a reason to stay / an UNKNOWN is reported as it is.
  const cosmos = x.cosmosStatus.trim();
  if (!cosmos) return { action: "unknown", why: `${d.why} — but Cosmos status is blank: whether it was ever onboarded is UNKNOWN` };
  if (!/^onboarded$/i.test(cosmos)) return { action: "no_move_not_onboarded", why: `Would move (${d.why}), but Cosmos status = ${cosmos} — never onboarded, so there is nothing to re-onboard` };
  return d;
}
function mbDecide(x: MbInput): { action: MbAction; why: string } {
  if (x.js === "false") return { action: "stays_js_off", why: "Portal IsJSEnabled = false" };
  // A merchant-side reason in the onboarding payload keeps it blocked WHATEVER the JS flag says
  // (2026-12-10, anchor bd5044: JS blank, Product Ingestion "must re-authenticate").
  if (x.onboardingRead && x.onboardingReason) return { action: "remains_onboarding", why: x.onboardingReason };
  if (x.js !== "true")  return { action: "unknown", why: "IsJSEnabled is blank — JS enabled is UNKNOWN, never assumed" };
  if (!x.onboardingRead) return { action: "unknown", why: "JS enabled, but the onboarding payload was not read — a block reason cannot be ruled out" };
  if (!x.discussionRead) return { action: "unknown", why: "JS enabled, onboarding clean, but the Discussion was not read — a block reason cannot be ruled out" };
  const dr = x.discussionReason.trim();
  if (dr && !MB_JS_ONLY_RE.test(dr)) return { action: "remains_discussion", why: dr };
  if (dr) return { action: "move_processing_confirm", why: `Blocked for '${dr}', and the portal now says JS enabled` };
  return { action: "move_processing", why: "JS enabled · no merchant-side rule in the onboarding payload · no reason on the Discussion's block entry" };
}

/** Every action, worklist order (the order the sheet sorts by). */
export const SB_ACTIONS = [
  "move_processing",        // safe + onboarded + eligible
  "move_processing_confirm",// Unsafe automated, but Cosmos Onboarded + eligible
  "pre_onboarding",         // Closed* confirmed down/walled by the browser, or SitescrapeFailed / SkipNoProducts
  "storefront_check",       // Closed* not probed yet
  "confirm_storefront",     // Closed* — browser said REVIEW
  "safety_rerun",           // Closed* but the storefront is UP · Inconclusive
  "safety_not_run",         // blank verdict on a READ payload
  "hold_eligibility",       // safe + onboarded, isEligible ≠ Eligible
  "unknown",                // something could not be read
  "review",                 // a verdict nobody has a rule for
  "stays_blocked",          // real Unsafe
  "no_move_not_onboarded",  // safe, but never Onboarded in Cosmos — cannot onboard (2026-12-09, ops)
] as const;
export type SbAction = typeof SB_ACTIONS[number];

/** The printed Action cell. */
export const SB_ACTION_LABEL: Record<SbAction, string> = {
  move_processing:         "MOVE to Processing — re-onboard",
  move_processing_confirm: "MOVE to Processing — CONFIRM first (safe by Cosmos status only)",
  pre_onboarding:          "PRE-ONBOARDING CHECK",
  storefront_check:        "STOREFRONT CHECK — not probed (UNKNOWN)",
  confirm_storefront:      "CONFIRM by hand — browser could not decide",
  safety_rerun:            "RE-RUN SAFETY CHECK",
  safety_not_run:          "RETRIGGER SAFETY CHECK — Not Run",
  hold_eligibility:        "HOLD — not Eligible",
  no_move_not_onboarded:   "NO MOVE — not Onboarded in Cosmos (cannot onboard)",
  unknown:                 "UNKNOWN — not enough read to decide",
  review:                  "REVIEW — no rule for this verdict",
  stays_blocked:           "STAYS in Blocked on Safety — real Unsafe",
};

/** Closed* — the safety check said the shop is closed; only a browser may confirm it (§7B). */
export const SB_CLOSED_RE = /^closed(unavailable|password|other)$/i;
/** Verdicts that are a pre-onboarding question by themselves (no probe asked for). */
export const SB_PRE_ONBOARDING_RE = /^(sitescrapefailed|skipnoproducts)$/i;

/** What the caller has read for one Blocked on Safety merchant. */
export interface SbInput {
  /** Automated SafetyCheckStatus, verbatim ("" = Not Run on a read payload). */
  safety: string;
  /** "Yes" / "No" from the live pull; "" = not stated (an upload) — the column is trusted. */
  readinessRead: string;
  /** `safetyOverrideOf(cosmos).state`. */
  override: "found" | "none" | "unknown";
  /** CosmosMetadata `status`, verbatim ("" = absent / unreadable). */
  cosmosStatus: string;
  /** `eligibilityBucket(...)`. */
  eligibility: "Eligible" | "Not Eligible" | "In Progress" | "Unknown" | "Other";
  /** Storefront probe for this adID: undefined = not probed. */
  probe?: { verdict: string; reason: string };
  /**
   * The onboarding payload's ingestion answer (SkipNoProducts only, 2026-12-09). undefined =
   * not read. `blockerKind` = `merchantIngestBlocker().kind` ("" none) · `ingested` = a
   * ProductIngestion step reads Success.
   */
  ingestion?: { blockerKind: string; blockerLabel: string; ingested: boolean };
}

export interface SbDecision { action: SbAction; why: string; safeBy: string }

export function safetyBlockAction(x: SbInput): SbDecision {
  const sf = String(x.safety ?? "").trim();
  const cosmos = String(x.cosmosStatus ?? "").trim();
  const onboarded = /^onboarded$/i.test(cosmos);
  const d = (action: SbAction, why: string, safeBy = ""): SbDecision => ({ action, why, safeBy });

  if (x.readinessRead === "No")
    return d("unknown", "Readiness payload could not be read — the safety verdict is UNKNOWN, never Not Run");

  const safeBy = /^safe$/i.test(sf) ? "SafetyCheckStatus Safe"
    : x.override === "found" ? `ATS override (automated: ${sf || "Not Run"})` : "";
  if (safeBy) {
    if (onboarded) {
      if (x.eligibility === "Eligible")
        return d("move_processing", "Safe + Cosmos Onboarded + Eligible — the block no longer applies", safeBy);
      if (x.eligibility === "Unknown")
        return d("unknown", "Safe + Cosmos Onboarded, but isEligible could not be read", safeBy);
      return d("hold_eligibility", `Safe + Cosmos Onboarded, but isEligible = ${x.eligibility} — see 'Not Eligible - Safe Onboarded'`, safeBy);
    }
    if (!cosmos) return d("unknown", "Safe, but Cosmos status is blank / unreadable — onboarded is UNKNOWN", safeBy);
    // 2026-12-09, ops: "a not-onboarded merchant is most likely Blocked because it cannot
    // onboard — out of scope". Nothing to re-onboard, so no move is offered.
    return d("no_move_not_onboarded", `Safe, but Cosmos status = ${cosmos} — never onboarded, so there is nothing to re-onboard`, safeBy);
  }

  // Not Safe from here. An unreadable override could be hiding a clearance of ANY verdict.
  if (x.override === "unknown")
    return d("unknown", `Automated ${sf || "Not Run"}, but CosmosMetadata is unreadable — an ATS override cannot be ruled out`);

  // 2026-12-10, ops (live test, mndpx0-ag): Cosmos Onboarded does NOT clear a Readiness Unsafe for a
  // move — only the ATS override does (rule 2). It falls through to rule 9: STAYS, never offered.

  if (SB_CLOSED_RE.test(sf)) {
    const p = x.probe;
    if (!p) return d("storefront_check", `${sf} — the storefront was not probed; tick 'Probe Closed* storefronts' and run it`);
    if (p.verdict === "INACCESSIBLE") return d("pre_onboarding", `${sf} — browser CONFIRMED: ${p.reason || "inaccessible"}`);
    if (p.verdict === "ACCESSIBLE")   return d("safety_rerun", `${sf}, but the browser found the storefront UP — the Closed verdict looks stale; do NOT pre-onboard`);
    return d("confirm_storefront", `${sf} — browser verdict ${p.verdict}${p.reason ? `: ${p.reason}` : ""}`);
  }
  if (/^skipnoproducts$/i.test(sf)) {
    // Confirmed against product ingestion (2026-12-09, ops: "for SkipNoProducts, yes go for it").
    const g = x.ingestion;
    if (!g) return d("pre_onboarding", "SkipNoProducts — UNCONFIRMED: the ingestion result was not read");
    if (g.blockerKind === "no_products") return d("pre_onboarding", "SkipNoProducts — CONFIRMED by ingestion: no products were uploaded (processed 0)");
    if (g.blockerKind) return d("pre_onboarding", `SkipNoProducts — ingestion is merchant-side blocked: ${g.blockerLabel}`);
    if (g.ingested) return d("safety_rerun", "SkipNoProducts, but Product Ingestion SUCCEEDED — the store has products; the verdict looks stale");
    return d("pre_onboarding", "SkipNoProducts — ingestion read, but it neither confirms nor refutes an empty catalogue");
  }
  if (SB_PRE_ONBOARDING_RE.test(sf))
    return d("pre_onboarding", "SitescrapeFailed — the safety check could not scrape the storefront");
  if (/^inconclusive$/i.test(sf)) return d("safety_rerun", "Inconclusive — the check ran and could not decide");
  if (!sf) return d("safety_not_run", "Safety Check Not Run (blank verdict on a read payload)");
  if (/^unsafe$/i.test(sf)) return d("stays_blocked", onboarded
    ? `Readiness Unsafe, no ATS override — Cosmos Onboarded${x.eligibility === "Eligible" ? " + Eligible" : `, isEligible = ${x.eligibility}`} does not clear it; only an ATS override does`
    : "Unsafe, no ATS override");
  return d("review", `Verdict '${sf}' — no rule for it yet`);
}
