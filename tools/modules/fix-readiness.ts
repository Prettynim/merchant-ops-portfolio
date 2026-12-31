/**
 * tools/modules/fix-readiness.ts — ✅ Fix Queue ① readiness retriggers (2026-12-11, ops review: "export issue
 * merchants — can the Fix Queue fix them? if not, build it").
 *
 * Brand Voice missing and Safety Check "Not Run" are readiness gaps the ⑤ DONE check requires green, but
 * they are not onboarding steps, so the walk never offered them: only the Merchant Fixer could retrigger
 * them, without a 🔍 Review. They now ride the walk's send path (same Review token, re-read, ledger,
 * 429 stop, re-check) as two more item kinds. This module is the pure part: the gate decided on a FRESH
 * read before each POST, and the re-check verdict after it.
 *
 * Rules (first match wins):
 *   readiness unread                                  ⇒ unread — UNKNOWN, nothing sent (§0)
 *   tried within RESULT_WAIT_HOURS                    ⇒ awaiting_result — the result is not in yet
 *   tried before, and its step is FAILED now          ⇒ failed_after_trigger — Needs your review, no retry
 *   (tried before otherwise: sent again — not VectorIndex / Enrichment, ops 2026-12-16)
 *   Brand Voice: enabled now                          ⇒ already_ok
 *              : onboarding summary unread            ⇒ unread
 *              : brandVoiceConfig step succeeded but
 *                readiness still not enabled          ⇒ portal_disagrees — a human breaks the tie (§3)
 *   Safety: the check has a verdict now               ⇒ already_ran (only a real Not Run is fired, §7e)
 *   otherwise                                         ⇒ ok
 * ClientConfig is NOT here: the portal's retrigger-client-config body is unconfirmed (docs/PORTAL-TOOLS.md).
 */
import { safetyRunState } from "./product-index";
import { RESULT_WAIT_HOURS } from "./retrigger-policy";
import { PORTAL_BASE } from "./portal-host";
import type { WalkVerify } from "./retrigger-plan";

const BASE = PORTAL_BASE.replace(/\/$/, "");

export type ReadinessAction = "retrigger_brand_voice" | "retrigger_safety";
export const READINESS_ACTIONS: readonly ReadinessAction[] = ["retrigger_brand_voice", "retrigger_safety"];
export const isReadinessAction = (a: unknown): a is ReadinessAction => READINESS_ACTIONS.includes(a as ReadinessAction);

/** The key shown on the row / in the run (not a portal stepKey). */
export const READINESS_KEY: Record<ReadinessAction, string> = { retrigger_brand_voice: "BrandVoice", retrigger_safety: "SafetyCheck" };
/** Ledger action — the SAME strings the Merchant Fixer records, so each tool sees the other's sends. */
export const READINESS_LEDGER: Record<ReadinessAction, string> = { retrigger_brand_voice: "brandvoice", retrigger_safety: "safety" };
/** The portal endpoint per kind — both `{advertiserId}` (merchant-fixer.ts, confirmed in the portal bundle). */
export const READINESS_API: Record<ReadinessAction, string> = {
  retrigger_brand_voice: `${BASE}/portal-api/merchants/retrigger-brand-voice`,
  retrigger_safety:      `${BASE}/portal-api/merchants/retrigger-safety-check`,
};
export const READINESS_READ_API = `${BASE}/portal-api/merchants/readiness?advertiserId=`;

export type ReadinessCode = "ok" | "unread" | "failed_after_trigger" | "awaiting_result" | "already_ok" | "portal_disagrees" | "already_ran";
export interface ReadinessGate { allow: boolean; code: ReadinessCode; why: string }

const obj = (x: unknown): Record<string, unknown> | null => (x && typeof x === "object" && !Array.isArray(x) ? x as Record<string, unknown> : null);

/** The brandVoiceConfig step's `success` off an onboarding-summary payload; undefined = unread / absent. */
function brandVoiceStepOk(summary: unknown): boolean | undefined {
  const s = obj(obj(obj(obj(summary)?.onboardingSummary)?.steps)?.brandVoiceConfig);
  return s ? s.success === true : undefined;
}

/** The brandVoiceConfig step FAILED (success false with an error) on the summary. */
function brandVoiceStepFailed(summary: unknown): boolean {
  const s = obj(obj(obj(obj(summary)?.onboardingSummary)?.steps)?.brandVoiceConfig);
  return !!s && s.success === false && String(s.errorMessage ?? "").trim() !== "";
}

/**
 * THE decision for one readiness retrigger, on a fresh read.
 * @param rd       the Readiness payload; null = not read
 * @param summary  the onboarding summary (Brand Voice only); null = not read
 * @param tried    ledger submissions for this merchant + action (either tool)
 */
export function readinessGate(action: ReadinessAction, rd: unknown | null, summary: unknown | null | undefined,
                              tried: { count: number; last: string }): ReadinessGate {
  const r = obj(rd);
  if (!r) return { allow: false, code: "unread", why: "Readiness could not be read — UNKNOWN, nothing sent" };
  if (tried.count > 0) {
    const t = Date.parse(tried.last);
    if (!Number.isFinite(t) || Date.now() - t < RESULT_WAIT_HOURS * 3600_000)
      return { allow: false, code: "awaiting_result", why: `Retriggered ${tried.last ? tried.last.slice(0, 16) : "(time unknown)"} — its result is not in yet; sent again only after ${RESULT_WAIT_HOURS}h` };
    if (action === "retrigger_brand_voice" && brandVoiceStepFailed(summary))
      return { allow: false, code: "failed_after_trigger", why: `Retriggered ${tried.count}× (last ${tried.last || "time unknown"}) and the brandVoiceConfig step FAILED — a person reads the error; no retry` };
  }
  if (action === "retrigger_brand_voice") {
    if (r.isBrandVoiceEnabled === true) return { allow: false, code: "already_ok", why: "Brand Voice is enabled now — nothing to do" };
    const step = brandVoiceStepOk(summary);
    if (summary === null || summary === undefined) return { allow: false, code: "unread", why: "Onboarding summary could not be read — UNKNOWN, nothing sent" };
    if (step === true)
      return { allow: false, code: "portal_disagrees", why: "The brandVoiceConfig step succeeded but Readiness says not enabled — the portal disagrees with itself; check by hand" };
    return { allow: true, code: "ok", why: "Brand Voice not enabled (Readiness) and its onboarding step has not succeeded" };
  }
  const sr = safetyRunState(r.safetyCheckStatus, true);
  if (sr !== "not_run") return { allow: false, code: "already_ran", why: `The safety check has a verdict now (${String(r.safetyCheckStatus)}) — only a real Not Run is retriggered` };
  return { allow: true, code: "ok", why: "Safety Check: Not Run (no verdict on record)" };
}

/** Re-check after a send: CLEARED / STILL MISSING / UNKNOWN (a re-read that failed is never a pass). */
export function verifyReadiness(action: ReadinessAction, rd: unknown | null): WalkVerify {
  const r = obj(rd);
  if (!r) return { verdict: "unknown", why: "Readiness not read after the write — UNKNOWN, re-check" };
  if (action === "retrigger_brand_voice")
    return r.isBrandVoiceEnabled === true
      ? { verdict: "cleared", why: "Brand Voice enabled" }
      : { verdict: "still_missing", why: "Brand Voice still not enabled — generation can take a while; re-check later" };
  const st = String(r.safetyCheckStatus ?? "").trim();
  return st
    ? { verdict: "cleared", why: `Safety check ran — verdict ${st}` }
    : { verdict: "still_missing", why: "Safety check still Not Run — it can take a while; re-check later" };
}
