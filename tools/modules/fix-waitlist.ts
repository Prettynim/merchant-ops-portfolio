/**
 * tools/modules/fix-waitlist.ts — 2026-12-15 (ops): a Pending merchant whose Readiness is all green
 * and whose Onboarding tab reads "Advertiser eligibility check: InProgress" goes to Waitlisted.
 * "Product Index: Skipped" does NOT hold the move: it is moved now and FLAGGED (its own card and
 * its own portal comment) so Product Index is handled later.
 *
 * Pure rules only. The move itself is the existing Status move lane (fix-move.ts): reviewed on a
 * card, each state re-read right before ONE bulk-status-change request, then re-checked.
 * Anything not READ is never green and never InProgress — an unread merchant is not offered (§0).
 */

/** States this rule moves FROM. "Pending Analysis" is the MerchantPortal status (ops, 2026-12-16); "Pending" is read as the same
 *  status (an alias for the short name), never written. */
export const WAITLIST_FROM: readonly string[] = ["Pending", "Pending Analysis"];
export const WAITLIST_TARGET = "Waitlisted";
export const WAITLIST_SOURCE = "Pending - eligibility InProgress";
export const WAITLIST_SOURCE_PI_SKIPPED = "Pending - eligibility InProgress - Product Index Skipped";

const squash = (s: unknown) => String(s ?? "").toLowerCase().replace(/[\s_\-]/g, "");

export const isWaitlistFrom = (state: string): boolean => WAITLIST_FROM.some(s => squash(s) === squash(state));

interface StepLike { stepName?: string; status?: string; errorMessage?: string }
interface RowLike { verdict?: string; allSteps?: StepLike[]; failedSteps?: StepLike[]; skippedSteps?: StepLike[]; webhookVerdict?: string; missingRequired?: string[] }

const stepsOf = (r: RowLike): StepLike[] => [...(r.allSteps ?? []), ...(r.failedSteps ?? []), ...(r.skippedSteps ?? [])];

/** "Advertiser eligibility check: InProgress" on the Onboarding tab (step row or the portal's rollup text). */
export function eligibilityInProgress(r: RowLike): boolean {
  return stepsOf(r).some(s => squash(String(s.stepName ?? "").split(/[(:]/)[0]) === "advertisereligibilitycheck"
    && /in\s*_?progress/i.test(`${s.status ?? ""} ${s.errorMessage ?? ""} ${s.stepName ?? ""}`));
}

/** "Product Index: Skipped" — the Product Index step itself (not the VectorIndex index steps). */
export function productIndexSkipped(r: RowLike): boolean {
  return stepsOf(r).some(s => squash(String(s.stepName ?? "").split(/[(:]/)[0]) === "productindex"
    && /skip/i.test(`${s.status ?? ""} ${s.errorMessage ?? ""}`));
}

/** The eligibility check's own row ("Advertiser eligibility check" / AdvertiserEligibilityCheck). */
const isEligibilityStep = (name: unknown) => squash(String(name ?? "").split(/[(:]/)[0]).includes("eligibilitycheck");

/**
 * "Only InProgress is left" (2026-12-16, ops: "after the Pending work, if only Advertiser eligibility check:
 * InProgress shows, it is safe to send to Waitlisted"): no onboarding step MISSING and none FAILED besides the
 * eligibility check itself. A step list that was not read is UNKNOWN — never "nothing left" (§0).
 * Product Index: Skipped is not open work here (the 2026-12-15 rule moves it and flags it).
 * Pending's job is to PRE-TRIGGER steps, not to finish onboarding (ops, 2026-12-16: "eligibility InProgress
 * takes time — move it, finish later"), so a MISSING step already triggered is done Pending work: it does not
 * hold the move. A MISSING step never triggered (or whose history is unread) is Pending work still to do.
 * @param ignoreMissing steps missing for (nearly) the whole fleet — a stale expectation, not this merchant's gap
 * @param triggered     a missing step already retriggered on record (hub ledger or Discussion); absent ⇒ none count
 */
export function onlyEligibilityLeft(r: RowLike, ignoreMissing?: Set<string>, triggered?: (step: string) => boolean): { ok: boolean; why: string } {
  if (!Array.isArray(r.missingRequired)) return { ok: false, why: "Missing steps not read — UNKNOWN" };
  const missing = r.missingRequired.filter(s => !isEligibilityStep(s) && !ignoreMissing?.has(s) && !triggered?.(s));
  const failed = (r.failedSteps ?? []).filter(s => !isEligibilityStep(s.stepName)).map(s => String(s.stepName ?? "?"));
  const open = [...missing.map(s => `${s} MISSING, not triggered yet`), ...[...new Set(failed)].map(s => `${s} FAILED`)];
  return open.length ? { ok: false, why: `still open besides the eligibility check: ${open.join(" · ")}` } : { ok: true, why: "" };
}

/** The Readiness cells the merchant view shows; undefined = the column was not there. */
export interface ReadinessCells {
  read: boolean;
  safety?: string; enrichment?: string; brandVoice?: string; clientConfig?: string; webhookVerdict?: string;
}

/** All green = every Readiness chip reads OK. Any unread, blank or other value is not green (§0). */
export function readinessGreen(c: ReadinessCells, opts: { enrichmentTriggered?: boolean } = {}): { green: boolean; why: string } {
  if (!c.read) return { green: false, why: "Readiness not read — UNKNOWN" };
  // Pending → Waitlisted (ops, 2026-12-16): Enrichment need not be Completed once it was triggered — it takes
  // time, and the Waitlisted work checks it later. Never triggered still holds the move.
  const enrichOk = opts.enrichmentTriggered ? /./ : /^completed$/i;
  const checks: [string, string | undefined, RegExp][] = [
    ["Safety check", c.safety, /^safe$|ATS override/i],
    ["Enrichment", opts.enrichmentTriggered ? (String(c.enrichment ?? "").trim() || "triggered") : c.enrichment, enrichOk],
    ["Brand Voice", c.brandVoice, /^true$/i],
    ["Client config", c.clientConfig, /^true$/i],
    ["Webhooks", c.webhookVerdict, /^registered$/i],
  ];
  const bad = checks.filter(([, v, ok]) => v === undefined || !ok.test(String(v).trim()));
  return bad.length
    ? { green: false, why: `not green: ${bad.map(([l, v]) => `${l} ${v === undefined ? "UNKNOWN" : String(v).trim() || "(blank)"}`).join(" · ")}` }
    : { green: true, why: "Readiness all green" };
}

export interface WaitlistDecision { move: boolean; source: string; why: string }

/** One merchant: move to Waitlisted? Only on a READ row in a Pending state, all green, eligibility InProgress,
 *  and nothing else open on the Onboarding tab (onlyEligibilityLeft). */
export function waitlistDecision(state: string, r: RowLike | undefined, cells: ReadinessCells, ignoreMissing?: Set<string>,
                                 triggered?: (step: string) => boolean, enrichmentTriggered?: boolean): WaitlistDecision {
  const no = (why: string): WaitlistDecision => ({ move: false, source: "", why });
  if (!isWaitlistFrom(state)) return no(`state ${state || "(blank)"} is not Pending Analysis`);
  if (!r || r.verdict === "unknown" || r.verdict === "fetch_error") return no("Onboarding tab not read — UNKNOWN");
  if (!eligibilityInProgress(r)) return no("Advertiser eligibility check is not InProgress");
  const enrichDone = /^completed$/i.test(String(cells.enrichment ?? "").trim());
  const g = readinessGreen(cells, { enrichmentTriggered });
  if (!g.green) return no(!enrichDone && !enrichmentTriggered && /Enrichment/.test(g.why)
    ? `${g.why} — trigger Enrichment once first (it need not finish before the move)` : g.why);
  const left = onlyEligibilityLeft(r, ignoreMissing, triggered);
  if (!left.ok) return no(left.why);
  const pi = productIndexSkipped(r);
  return { move: true, source: pi ? WAITLIST_SOURCE_PI_SKIPPED : WAITLIST_SOURCE,
    why: `Readiness all green${enrichDone ? "" : ` (Enrichment ${String(cells.enrichment ?? "").trim() || "not Completed"}, triggered — checked later in Waitlisted)`} · Advertiser eligibility check: InProgress${pi ? " · ⚑ Product Index: Skipped — moved now, handle Product Index later" : ""}` };
}

/** The comment written to the portal with the move (one per card). */
export function waitlistReason(source: string, day: string): string {
  return source === WAITLIST_SOURCE_PI_SKIPPED
    ? `Pending review ${day}: Readiness all green + Advertiser eligibility check InProgress — waitlist; Product Index Skipped, to handle later`
    : `Pending review ${day}: Readiness all green + Advertiser eligibility check InProgress — waitlist`;
}
