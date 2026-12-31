/**
 * tools/modules/retrigger-policy.ts
 *
 * THE retrigger guardrail. One module answers both questions every write path asks:
 *
 *   1. "Is this merchant even in scope right now?"  → `statePriority()`
 *   2. "May I fire this step?"                      → `stepRetriggerDecision()`
 *
 * Defined ONCE and read by every surface (Merchant Fixer writes, the Missing Steps
 * (Action) sheet, the hub dashboard) — per the one-rule-two-surfaces rule, a verdict is
 * never re-implemented locally. Two copies of a retrigger rule is how the same step got
 * fired run after run.
 *
 * ── The rule (2026-09-03, per ops) ───────────────────────────────────────────────
 *
 * **A step is retriggerable only when it is MISSING and has NEVER been triggered.**
 * Everything else is a deny with a named reason:
 *
 *   - A FAILED step already ran. It has an error to read and an owner to bill, and firing
 *     it again re-runs the same broken thing. It is triage, not a retrigger candidate.
 *   - A step with ANY trigger on record — ledger or Discussion, at ANY age — is not fired
 *     again by this tool. The 6h step cooldown was a rate limit; this is stricter and
 *     deliberately so: "already tried once and still missing" is a human's call, not a
 *     loop's. The audit surfaces still LIST those rows — see `retryable`.
 *   - A step whose history could not be read is UNKNOWN, and UNKNOWN never becomes an
 *     invitation to write. `history_unknown` denies.
 *
 * ── Enrichment is its own rule ───────────────────────────────────────────────────
 *
 * Per ops (2026-09-03): "Please don't retrigger enrichment for a merchant whose enrichment
 * is already triggered/queued. Retriggering it will not make it happen faster. Enrichment
 * can have a backlog, that's fine. Unless they have stalled or is not processing."
 *
 * So an enrichment step that is Queued / In Progress is **left alone** — a backlog is the
 * expected shape of the system right now, not a fault. It becomes actionable only when it
 * has **stalled** (running longer than `ENRICHMENT_STALL_HOURS`, default 24) or is **not
 * processing at all** (Failed). An in-progress enrichment with no timestamp is UNKNOWN —
 * backlog cannot be told from stall, so nothing is written.
 *
 * The pre-existing carve-out stands: enrichment does not run until the merchant is Live,
 * so a MISSING enrichment below priority 1 is by design and is never work.
 *
 * ── Why this exists now ──────────────────────────────────────────────────────────
 *
 * Merchants previously judged Unsafe are safe under the new safety-prompt standard, so a
 * cohort of them onboarded at once. That influx is the single cause behind the SLA-overdue
 * (orange) and enrichment-backlog (grey) dashboard readings — both EXPECTED — and behind
 * the pressure to "just retrigger it", which is exactly what must not happen.
 *
 * ── Where it sits ────────────────────────────────────────────────────────────────
 *
 * Pure module: no I/O, no imports, reads only `process.env.ENRICHMENT_STALL_HOURS`. Callers:
 * `merchant-fixer.ts` (the write path, asked twice — at detection and again right before
 * each POST), `mcp-validation.ts` (the `Missing Steps (Action)` / `Held by Guardrail` /
 * `Retrigger Now` sheets, the export scope via `inMainScope`, the status-sliced live pull
 * via `WORK_STATUSES`), `daily-triage.ts` (band sort via `statePriority` / `priorityTag`)
 * and `discussion-scraper.ts` (`statePriority`).
 * Rules enforced: OPERATING-RULES.md §2b (priority bands), §2c (the guardrail and its
 * enrichment branch), §2 (export main scope = P1–P3 whitelist), §2d (WORK_STATUSES).
 *
 * Vocabulary: a "state" / "status" is the merchant's lifecycle state on the MerchantPortal portal
 * (the internal onboarding portal), e.g. Shipped, Processing. A "step" is one row of the
 * portal's onboarding step table (ProductIngestion, WebhookRegistration …). "Retrigger" =
 * asking the portal to re-run one step for one merchant (adID = advertiser ID, the
 * merchant's key). The "Discussion" is the merchant's per-merchant activity log on the portal.
 *
 * Reading order: STATE_BANDS → statePriority → stepRetriggerDecision (the numbered gate
 * steps 1–6) → historyDecision → enrichmentDecision.
 */

// ── Priority bands ────────────────────────────────────────────────────────────
//
// The work order, per ops. Priority is a property of the merchant's lifecycle STATE, and
// it is what the default scope is cut from — not a hand-maintained list of states in each
// tool.

/** 1 · 2 · 3 · 4 · 5, or `null` for a state we do not recognise (UNKNOWN — never a band). */
export type StatePriority = 1 | 2 | 3 | 4 | 5 | null;

/** One priority band: which portal states belong to it and how the UI / scope treats it. */
export interface StateBand {
  /** 1–5, or `null` for the Unknown band (a state nobody assigned). */
  pri:       StatePriority;
  /** Stable key for a checkbox / query param — `p1` … `p5`, `unknown`. */
  key:       string;
  /** Human label printed on tick boxes and in sheet cells ("P1 · Live (Shipped + Flighting)"). */
  label:     string;
  /** Ticked by default. Only P1-P3 are: they are the states where a retrigger can help. */
  byDefault: boolean;
  /** In scope for the readiness work at all (P1-P4). P5 is reported, never worked. */
  inScope:   boolean;
  /** Why this band sits where it does — shown on the tick box, not buried in a comment. */
  note:      string;
  /** The portal statuses that land in this band, in the portal's own wording. */
  states:    string[];
}

/**
 * Canonical comparison key for a portal state: lower-case with spaces, underscores and
 * hyphens removed, so "Merchant Testing", "merchant_testing" and "MerchantTesting" all
 * become "merchanttesting". `null` / `undefined` become "" (which matches no band ⇒ Unknown).
 */
const norm = (s: unknown): string => String(s ?? "").toLowerCase().replace(/[\s_\-]/g, "");

/**
 * The bands, worst-work-first. P4 and P5 are **shown with their data and never ticked** —
 * a state that is out of the default is still counted and named, never silently dropped.
 */
export const STATE_BANDS: StateBand[] = [
  {
    pri: 1, key: "p1", label: "P1 · Live (Shipped + Flighting)", byDefault: true, inScope: true,
    note: "Live merchants. Enrichment is expected here, an SLA is running, and a missing step is real work.",
    states: ["Shipped", "Flighting"],
  },
  {
    pri: 2, key: "p2", label: "P2 · Merchant Testing", byDefault: true, inScope: true,
    note: "In testing. Onboarding steps still gate them, but enrichment has not been triggered yet by design.",
    states: ["Merchant Testing"],
  },
  {
    pri: 3, key: "p3", label: "P3 · Processing", byDefault: true, inScope: true,
    note: "Still onboarding. A missing step is worth firing once; enrichment is not expected yet.",
    states: ["Processing"],
  },
  {
    pri: 4, key: "p4", label: "P4 · Blocked (Merchant / Safety)", byDefault: false, inScope: true,
    note: "Blocked on the merchant or on safety — the block is upstream of every step, so a retrigger cannot clear it. "
        + "Shown with its data; never in the default scope.",
    states: ["Blocked on Merchant", "Blocked on Safety"],
  },
  {
    pri: 5, key: "p5", label: "P5 · Out of scope", byDefault: false, inScope: false,
    note: "Not an onboarding population at all. Reported with its numbers so the counts reconcile, never worked.",
    // Ready for Merchant · Waiting On Enrichment (2026-12-10, ops): banded P5 — they read "Unknown"
    // before. Ready for Merchant is worked by the off-waitlist email (✅ Fix Queue ④), not retriggers.
    states: ["Bug Fixing", "Pending", "Pending Analysis", "Merchant Uninstalled", "Store Unavailable", "Waitlisted",
      "Ready for Merchant", "Waiting On Enrichment"],
  },
];

/**
 * UNKNOWN state — a status the band table does not know.
 *
 * It is NOT quietly filed under "out of scope" (that would read as a decision nobody made)
 * and NOT under P1 (that would put it in the default write scope). It gets its own band,
 * out of the default, and says so in words.
 */
export const UNKNOWN_BAND: StateBand = {
  pri: null, key: "unknown", label: "Unknown state", byDefault: false, inScope: false,
  note: "The portal reported a state this tool has no priority for. It is listed with its own count so a new "
      + "lifecycle state surfaces here instead of being folded into a band it was never assigned to.",
  states: [],
};

/**
 * The states a STATUS-SLICED live pull must cover: P2 (Merchant Testing) and P3
 * (Processing) — the main-scope bands whose merchants are still being onboarded, and the
 * two the Processing datasets used to miss half of (2026-09-22, ops).
 *
 * Derived from STATE_BANDS rather than typed out again, so a renamed or added state cannot
 * leave the pull behind while every sheet keeps calling the population complete.
 */
export const WORK_STATUSES: readonly string[] =
  STATE_BANDS.filter(b => b.pri === 2 || b.pri === 3).flatMap(b => b.states);

/**
 * Lookup table: normalised state name → its band. Built once at module load from
 * STATE_BANDS, plus two aliases the portal uses that are not in the printed band lists.
 */
const BAND_BY_STATE = new Map<string, StateBand>();
for (const b of STATE_BANDS) for (const s of b.states) BAND_BY_STATE.set(norm(s), b);
// Cosmos-only roster status; not an onboarding population either.
// (STATE_BANDS[4] is the P5 band — index-based, so reordering STATE_BANDS would silently
// re-band these two aliases.)
BAND_BY_STATE.set("clarityappinstalled", STATE_BANDS[4]);
// The portal writes "Uninstalled" as well as "Merchant Uninstalled".
BAND_BY_STATE.set("uninstalled", STATE_BANDS[4]);

/** The band for one portal Status. A blank status is UNKNOWN, never P1. */
export function statePriority(status: string): StateBand {
  return BAND_BY_STATE.get(norm(status)) ?? UNKNOWN_BAND;
}

/** "P1 · Live (Shipped + Flighting)" — the label alone, for a cell. */
export const priorityLabel = (status: string): string => statePriority(status).label;

/**
 * Pending / Pending Analysis (2026-12-16, ops): a merchant lands here after an uninstall and a
 * reinstall, not after an ATS review — so its readiness verdicts (Safety Unsafe, every webhook
 * topic missing) are the reinstall's, and each has a fixed answer (fix-manual-rules / retrigger-plan).
 */

/** "P1" / "P4" / "—" — the short cell a sheet sorts and filters on. */
export function priorityTag(status: string): string {
  const b = statePriority(status);
  return b.pri === null ? "—" : `P${b.pri}`;
}

/** The ticked-by-default bands: P1, P2, P3. */
export const DEFAULT_PRIORITIES: number[] = STATE_BANDS.filter(b => b.byDefault).map(b => b.pri as number);

/**
 * Normalise a caller's priority selection.
 *
 * `undefined` / an empty list ⇒ the default (P1-P3). An explicit list is honoured as given,
 * including P4/P5 — those bands are non-default, not forbidden; ops can opt into them
 * deliberately, which is a different thing from falling into them by accident.
 */
export function parsePriorities(raw: unknown): number[] {
  // Accept an array (JSON body) or a comma string (query param "p1,p4" / "1,4").
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : [];
  const valid = new Set(STATE_BANDS.map(b => b.pri as number));
  // Strip an optional "p"/"P" prefix, keep only real band numbers (1–5), de-duplicate.
  // Unknown is never selectable — it has no number. The default .sort() is lexicographic,
  // which is fine for single digits.
  const out = [...new Set(list.map(v => Number(String(v).replace(/^p/i, "").trim())).filter(n => valid.has(n)))];
  return out.length ? out.sort() : [...DEFAULT_PRIORITIES];
}

/** Is this merchant's state inside the selected priority scope? */
export function inPriorityScope(status: string, priorities: number[]): boolean {
  const b = statePriority(status);
  return b.pri !== null && priorities.includes(b.pri);
}

/**
 * THE EXPORT'S MAIN SCOPE (2026-09-11, per ops): P1-P3 — Shipped · Flighting · Merchant
 * Testing · Processing. Every other state (Blocked on Merchant / Safety · Bug Fixing · Pending ·
 * Pending Analysis · Waitlisted · Uninstalled · Store Unavailable) and an UNKNOWN state has no
 * row on any export sheet; it is counted by state in the Summary instead.
 *
 * Deliberately NOT `DEFAULT_PRIORITIES`: that is the Merchant Fixer's default tick-box set,
 * which ops may widen to P4/P5 for a run. The export scope is not a selection.
 */
export const MAIN_SCOPE_PRIORITIES: readonly number[] = [1, 2, 3];

/**
 * States OUTSIDE P1–P3 that are in the main scope anyway (2026-12-09, ops: "Blocked on
 * Merchant, Blocked on Safety, Bug Fixing should now be in scope"). Named one by one: the
 * rest of P5 (Pending · Pending Analysis · Waitlisted · Uninstalled · Store Unavailable) stays
 * out. In scope ≠ written: the guardrail's DEFAULT_PRIORITIES are still P1–P3, so their missing
 * steps read `out_of_priority` until P4 / P5 is ticked. Picked BY NAME out of STATE_BANDS, so a
 * renamed state drops out (and a test fails) instead of matching nothing silently.
 */
export const MAIN_SCOPE_EXTRA_STATES: readonly string[] = STATE_BANDS.flatMap(b => b.states)
  .filter(s => s === "Blocked on Merchant" || s === "Blocked on Safety" || s === "Bug Fixing");
const EXTRA_NORM = new Set(MAIN_SCOPE_EXTRA_STATES.map(norm));

/**
 * Blocked on Merchant / Blocked on Safety on TODAY (2026-12-17, ops: "too much noise — make them out of scope for now,
 * I will add them later; not high priority"). OFF unless HUB_BLOCKED_SCOPE=on: no Today card for a merchant in either
 * Blocked state, and the automatic storefront checks skip them. The export (main scope, the two '… - Action' sheets)
 * is unchanged. Read at call time, so hub.env / a test can switch it.
 */
export const blockedOnToday = (): boolean => /^(on|1|true|yes)$/i.test(String(process.env.HUB_BLOCKED_SCOPE ?? "").trim());

/**
 * The states Today retriggers onboarding steps / readiness in (2026-12-17, ops: a step chain offered 26 WAITLISTED
 * merchants all 9 steps — nothing went out, the guardrail refused Client Config — "No walk/chain for Waitlisted").
 * P1–P3 (Shipped · Flighting · Merchant Testing · Processing) + Bug Fixing + Pending / Pending Analysis (its documented
 * Enrichment card, then the move to Waitlisted). Every other P5 state (Waitlisted · Ready for Merchant · Store
 * Unavailable · Uninstalled · Waiting On Enrichment), the Blocked states, and a blank or unknown state: never walked —
 * Waitlisted retriggers stay in the All Waitlisted pull / Merchant Fixer. ONE predicate for the cards and the send.
 */
export const isTodayWalkState = (state: string): boolean => {
  const st = String(state ?? "").trim();
  if (!st) return false;
  const pri = statePriority(st).pri;
  return (pri !== null && pri >= 1 && pri <= 3) || /^bug\s*fixing$/i.test(st) || isPendingState(st) || isWaitlistedState(st);
};
/** Waitlisted is a Today walk state since 2026-12-29 (ops: "yes add Waitlisted to Today" — the MCP Only export listed ~100
 *  Waitlisted "Yes — never triggered" steps Today never offered). Like Bug Fixing, it is walked without ticking P5; every step
 *  still passes the guardrail (Client Config is refused there, STEP_STATE_BLOCKS) and VectorIndex keeps its daily cap. */
export const isWaitlistedState = (state: string): boolean => /^waitlisted$/i.test(String(state ?? "").trim());

/**
 * THE state rule a Today retrigger send applies (2026-12-18): a Blocked state is never retriggered (its answer is the
 * Blocked '… - Action' move); a state outside the walk's (Waitlisted, the rest of P5, blank) is not retriggered on Today.
 * null = the state allows it. ONE rule, two surfaces: the send's `inPriority` (fqDeps) and the cards that send through it
 * (buildFixQueue's manual lanes) — a card offered 50 Waitlisted merchants a Metadata Update the send refused, 50 of 50.
 * The band tick (P5 for Pending) is chosen at the send and is not part of this.
 */
export function todayStateRefusal(state: string): string | null {
  const st = String(state ?? "").trim();
  if (/^blocked\s*on\s*(safety|merchant)$/i.test(st)) return `${st} — never retriggered; its answer is the Blocked '… - Action' move`;
  if (!isTodayWalkState(st)) return `${st || "(state blank)"} — Today does not retrigger onboarding steps in this state`;
  return null;
}

/** Every main-scope state, worst-band first — for the Summary sentence and the docs. */
export const MAIN_SCOPE_STATES: readonly string[] = [
  ...STATE_BANDS.filter(b => b.pri !== null && MAIN_SCOPE_PRIORITIES.includes(b.pri)).flatMap(b => b.states),
  ...MAIN_SCOPE_EXTRA_STATES,
];

/** Is this state inside the export's main scope? A blank or unknown state is not. */
export const inMainScope = (status: string): boolean =>
  inPriorityScope(status, [...MAIN_SCOPE_PRIORITIES]) || EXTRA_NORM.has(norm(status));

/**
 * "P1 412 · P2 90 · P4 18 (not selected) · Unknown 2 (not selected)" — every band counted.
 *
 * @param statuses   one portal state per merchant (duplicates are the point — they are counted)
 * @param priorities the selected bands; others are still printed, tagged "(not selected)"
 * @returns the summary line, or "no merchants" for an empty list. Used in run logs and
 *          Summary sheets so a removed merchant is always named per band (§2b).
 */
export function priorityBreakdown(statuses: string[], priorities: number[]): string {
  // Unknown is appended so an unrecognised state is counted, never dropped.
  const bands = [...STATE_BANDS, UNKNOWN_BAND];
  const parts: string[] = [];
  for (const b of bands) {
    const c = statuses.filter(s => statePriority(s).key === b.key).length;
    // Empty bands are omitted to keep the line short; a zero is not a finding here.
    if (c === 0) continue;
    const on = b.pri !== null && priorities.includes(b.pri);
    parts.push(`${b.pri === null ? "Unknown" : `P${b.pri}`} ${c}${on ? "" : " (not selected)"}`);
  }
  return parts.join(" · ") || "no merchants";
}

// ── Enrichment: backlog vs stall ──────────────────────────────────────────────

/**
 * Pending enrichment split by age — THE backlog-vs-stall rule of the enrichment guardrail, counted (2026-12-18, alerts:
 * "stalled > 24 h"). `ats` = each pending merchant's last enrichment state change (the same `at` the guardrail reads).
 * No / unparseable timestamp ⇒ ageUnknown — never stalled, never running.
 */
export function enrichmentStallSplit(ats: readonly string[], now: number, stallHours = enrichmentStallHours()): { stalled: number; running: number; ageUnknown: number } {
  const out = { stalled: 0, running: 0, ageUnknown: 0 };
  for (const at of ats) {
    const t = Date.parse(String(at ?? ""));
    if (!Number.isFinite(t)) out.ageUnknown++;
    else if ((now - t) / 3600_000 >= stallHours) out.stalled++;
    else out.running++;
  }
  return out;
}

/**
 * How long an enrichment may sit Queued/In Progress before it reads as stalled.
 * Env `ENRICHMENT_STALL_HOURS` overrides; a missing, non-numeric, zero or negative value
 * falls back to 24h. Read on every call (not cached) so a test can change the env.
 */
export function enrichmentStallHours(): number {
  const n = Number(process.env.ENRICHMENT_STALL_HOURS);
  return Number.isFinite(n) && n > 0 ? n : 24;
}

/** The portal's enrichment verdict, as `onboardingEnrichmentVerdict` reports it. */
export type EnrichmentVerdict = "Completed" | "Failed" | "InProgress" | "Missing";

/**
 * What the caller read about the merchant's enrichment, for the enrichment branch of the
 * gate. Passing no EnrichmentState at all means "not read" — see `enrichmentDecision`.
 */
export interface EnrichmentState {
  /** The normalised verdict; "Missing" = the step has no row yet. */
  verdict: EnrichmentVerdict;
  /** The raw status word, for the reason line ("Started" / "Queued" / "" …). */
  status:  string;
  /** ISO of the last enrichment state change. "" = unknown, which is NOT "just started". */
  at:      string;
}

/**
 * Enrichment-family step names — the portal uses several spellings. Matches any key
 * containing "enrich" case-insensitively, e.g. "EnrichmentStage2", "AdvertiserEnrichmentConfig".
 * Note the breadth: every such key is routed to the enrichment branch of the gate.
 */
export const ENRICHMENT_STEP_RE = /enrich/i;

/**
 * The steps where "already tried" blocks a second send (ops, 2026-12-16): VectorIndex and Enrichment only.
 * Every other step may be sent again — a person reviews each send, and a step that was triggered and
 * then FAILED goes to Needs your review instead (fix-walk / the Today queue), never to a retry.
 */
export const ONCE_ONLY_STEP_RE = /vectorindex|enrich/i;
export const isOnceOnlyStep = (stepKey: string): boolean => ONCE_ONLY_STEP_RE.test(String(stepKey ?? ""));

/**
 * Hours a step that is not once-only waits after its last trigger before it may be sent again: the
 * result of that trigger is not in yet. Env RETRIGGER_RESULT_WAIT_HOURS.
 */
export const RESULT_WAIT_HOURS = Number(process.env.RETRIGGER_RESULT_WAIT_HOURS) || 24;

/**
 * Minutes an onboarding step (retrigger-onboarding-step) waits after its last trigger before it may be sent
 * again, when the portal does not show it running (2026-12-16, ops: ProductIngestion triggered by hand at
 * 11:50, still missing 30 min later — "this need to be retrigger"). The 24h wait (RESULT_WAIT_HOURS) stays for
 * readiness retriggers and the by-hand configs step. A step the portal shows InProgress / Queued still waits
 * (the walk reads its own status row). Env RETRIGGER_STEP_WAIT_MIN.
 */
export const STEP_RESULT_WAIT_MIN = Number(process.env.RETRIGGER_STEP_WAIT_MIN) || 30;
/**
 * Sends of one onboarding step in RESULT_WAIT_HOURS after which a step still missing goes to a person, not a
 * third send (2026-12-16: a run can read "Success" in 2 seconds and leave the step missing — resending forever
 * would hide that). Env RETRIGGER_STEP_MAX_SENDS.
 */
export const STEP_MAX_SENDS = Number(process.env.RETRIGGER_STEP_MAX_SENDS) || 2;

/**
 * Enrichment skip reasons (the Discussion's "Enrichment was skipped (reason: …)") that do NOT block a send.
 * not_live is the one the skip-live-check box answers on Shipped / Flighting (ops, 2026-12-16), so it never
 * blocks. Every other reason — already_triggered, enrichment_already_in_summary, none given — blocks.
 * Change this list to change the rule.
 */
export const NON_BLOCKING_SKIP_REASONS: readonly string[] = ["not_live"];
/** The newest skip reason, when it blocks; null when there is none or it does not block. */
export function blockingSkipReason(newestReason: string | undefined | null): string | null {
  const r = String(newestReason ?? "").trim();
  if (!r) return null;
  return NON_BLOCKING_SKIP_REASONS.includes(r.toLowerCase()) ? null : r;
}

// ── The decision ──────────────────────────────────────────────────────────────
// stepRetriggerDecision() and its two helpers: every verdict is a named code plus a
// sentence; `allow` codes are the only ones a write path may act on.

/**
 * Every verdict the gate can return. Codes are stable strings: they are counted in
 * `heldByCode`, printed (underscores → spaces) by `decisionCell`, and grouped by the
 * DO NOW / held buckets in daily-triage.ts — renaming one breaks those groupings.
 */
export type DecisionCode =
  // allow
  | "never_triggered"            // MISSING + no trigger on record from either source
  | "never_triggered_unverified" // …but only ONE source could speak. Allowed, flagged.
  | "enrichment_stalled"         // running longer than the stall threshold
  | "enrichment_not_processing"  // Failed — it is not in the queue at all
  | "card_rule"                  // a reviewed Today card whose own rule decided the history (cardRule)
  | "retry_allowed"              // triggered before, not VectorIndex / Enrichment, last trigger's result is in
  // deny
  | "not_missing"
  | "kind_unknown"               // the caller did not say how the step presents — UNKNOWN, refused
  | "awaiting_result"            // sent less than RESULT_WAIT_HOURS ago — its result is not in yet
  | "enrichment_skipped"         // the pipeline's newest answer was a skip with a blocking reason
  | "already_triggered"
  | "not_retriggerable"
  | "history_unknown"
  | "out_of_priority"
  | "upstream_missing"           // G1 — VectorIndex index while ingestion is still MISSING
  | "not_in_state"               // G2 — Client Config cannot be retriggered while Waitlisted
  | "enrichment_by_design"
  | "enrichment_running"
  | "enrichment_age_unknown"
  | "enrichment_completed"
  | "pending_unsafe"             // Pending + Safety Check Unsafe — Blocked on Safety, nothing sent (2026-12-16)
  | "unsafe_hold";               // Processing / MT / Waitlisted / Bug Fixing + Unsafe — nothing sent, BoS after review

/** The gate's answer for one merchant × step. */
export interface RetriggerDecision {
  /** May an automated run write this step, right now? */
  allow:   boolean;
  code:    DecisionCode;
  /** The sentence that goes on the row and in the log. It always says WHY. */
  reason:  string;
  /** Allowed on a SINGLE source — the caller must render the caveat, never silence it. */
  unverified: boolean;
  /**
   * Denied, but a human could reasonably fire it: tried before and still missing.
   * The audit sheets list these; no automated path writes them.
   */
  retryable: boolean;
}

/** Build a refusal. `retryable` = a human may still choose to fire it (listed, never auto-written). */
const deny = (code: DecisionCode, reason: string, retryable = false): RetriggerDecision =>
  ({ allow: false, code, reason, unverified: false, retryable });
/** Build a permission. Third arg is `unverified` (single-source history), NOT `retryable`. */
const allow = (code: DecisionCode, reason: string, unverified = false): RetriggerDecision =>
  ({ allow: true, code, reason, unverified, retryable: false });

/** What is known about past triggers for one merchant × step. */
export interface TriggerRecord {
  /** ISO of the most recent trigger from ANY source; "" when there is none on record. */
  last:   string;
  count:  number;
  /** `hub ledger` · `discussion (manual)` · both · "" — which source saw it. */
  source: string;
  /**
   * Was the merchant's Discussion actually read?
   *
   * `false` means the ledger was the only source that could speak, and the ledger recorded
   * NOTHING for onboarding steps before 2026-08-21 — so a clean ledger is not proof the
   * step was never fired. The decision is still allowed (otherwise nothing could ever be
   * fired), but it comes back `unverified` and must be shown that way.
   */
  discussionRead: boolean;
  /**
   * Did reading the history FAIL (a fetch error, as opposed to an empty result)? Then
   * nothing is known and nothing is fired — see `history_unknown`.
   */
  unreadable?: boolean;
}

/** Everything the gate needs about one merchant × step. All reads happen in the caller. */
export interface StepDecisionInput {
  /** The step as a valid retrigger-API key. "" when the step is not retriggerable. */
  stepKey:  string;
  /** How the step presents on the Onboarding tab. Only `missing` is ever retriggered. */
  kind:     "missing" | "failed" | "no_status" | "skipped" | "na_timing";
  /** The merchant's portal Status — drives the priority gate and the enrichment carve-out. */
  state:    string;
  /** The selected priority scope. Defaults to P1-P3. */
  priorities?: number[];
  history:  TriggerRecord;
  /** Required only for an enrichment step; ignored otherwise. */
  enrichment?: EnrichmentState;
  /**
   * Every step key MISSING on this merchant (this one included). Feeds the ordering rule
   * (G1). Absent ⇒ the siblings were not passed, and no ordering hold is applied — the
   * pre-existing behaviour, never an invented one.
   */
  missingKeys?: string[];
  /** Epoch ms "now" — injectable so tests are deterministic. Defaults to Date.now(). */
  now?: number;
  /**
   * A Today card with its own documented rule, reviewed by a person before every send (ops, 2026-12-16):
   * Product Ingestion after a webhook 404, Metadata Update for an unclassified error, the 30-day refresh
   * chain and Enrichment skip-live. The card's rule (once / once per 30 days / the chain order) replaces
   * the MISSING-only and the fire-once-ever history rules. Scope, retriggerability, the state and upstream
   * holds and the enrichment running / age rules still apply.
   */
  cardRule?: boolean;
  /** An Enrichment send on the portal's tool page with the skip-live box ticked (2026-12-29, ops: 12 ATS-cleared Processing
   *  merchants refused "Enrichment does not run until the merchant is Live" — "is this ATS reviewed merchant? then it should
   *  not block"). The box IS the way past not-Live, so the by-design rule is not applied; every other rule still is. */
  skipLive?: boolean;
  /** The newest Enrichment skip reason from the Discussion ("" / undefined = none). Enrichment steps only. */
  enrichSkipReason?: string;
  /**
   * The EFFECTIVE Safety Check verdict: "Unsafe" only when no ATS override is on record (or the override could not
   * be read), so a merchant the portal shows as "Cleared (ATS override)" is not held. undefined = not read.
   * Unsafe holds every step in the states unsafeHold names.
   */
  safety?: string;
}

/** Pending (2026-12-16, ops): an uninstall + reinstall. Unsafe here moves to Blocked on Safety on its own. */
export const isPendingState = (status: string): boolean => /^pending(\s*analysis)?$/i.test(String(status ?? "").trim());
/** Other work states where an Unsafe merchant gets nothing sent; its Blocked on Safety move is reviewed by a person (ops, 2026-12-16). */
export const isUnsafeReviewState = (status: string): boolean =>
  /^(processing|merchant\s*testing|waitlisted|bug\s*fixing)$/i.test(String(status ?? "").trim());

/**
 * Safety Check Unsafe with no ATS override (2026-12-16, ops): nothing is sent to the merchant.
 *   Pending / Pending Analysis → it moves to Blocked on Safety (code pending_unsafe).
 *   Processing · Merchant Testing · Waitlisted · Bug Fixing → its Blocked on Safety move waits for a person's
 *   review (code unsafe_hold).
 * @param safety the EFFECTIVE verdict (see StepDecisionInput.safety)
 */
export function unsafeHold(state: string, safety: string | undefined): { code: "pending_unsafe" | "unsafe_hold"; why: string } | null {
  if (!/^unsafe$/i.test(String(safety ?? "").trim())) return null;
  const st = String(state ?? "").trim();
  if (isPendingState(st))
    return { code: "pending_unsafe", why: `Safety Check: Unsafe in ${st} (after an uninstall and reinstall) — this merchant goes to Blocked on Safety; nothing is sent` };
  if (isUnsafeReviewState(st))
    return { code: "unsafe_hold", why: `Safety Check: Unsafe in ${st}, no ATS override — nothing is sent; its move to Blocked on Safety waits for your review` };
  return null;
}

/**
 * G1 (2026-12-07) — a step that READS what an earlier step writes. Firing it first asks the
 * earlier step for its data: the VectorIndex index retrigger asks for ingestion, so it is held
 * until ingestion has run. Upstream first, always.
 */
export const STEP_PREREQS: Record<string, string[]> = {
  MilvusProductIndexCreation: ["ProductIngestion", "CollectionIngestion"],
};

/** G2 (2026-12-07) — steps the portal will not retrigger in a given state. */
// Waitlisted: Brand Voice and Client Config set themselves when the merchant moves to Processing (2026-12-29, ops: "while
// waitlisted, BV and CC can be skip, it will fix automatically when they move to Processing. this also applied on Export").
export const STEP_STATE_BLOCKS: Record<string, { states: string[]; why: string }> = {
  AdvertiserClientConfig: {
    states: ["Waitlisted"],
    why: "Client Config is not retriggered while the merchant is Waitlisted — it is set automatically when the merchant moves to Processing.",
  },
  AdvertiserBrandVoiceConfig: {
    states: ["Waitlisted"],
    why: "Brand Voice is not retriggered while the merchant is Waitlisted — it is set automatically when the merchant moves to Processing.",
  },
};
/** A step that fixes itself on the next state (STEP_STATE_BLOCKS) — expected in this state, never work. */
export function stepSelfFixesIn(stepKey: string, state: string): string {
  const sb = STEP_STATE_BLOCKS[stepKey];
  return sb && sb.states.some(s => s.toLowerCase() === String(state ?? "").trim().toLowerCase()) ? sb.why : "";
}

/**
 * "3d 4h ago" / "42m ago" / "". Kept local so this module stays a pure, dependency-free rule.
 * An unparseable / empty ISO returns "" (the age is unknown — never "0m ago").
 */
function ago(iso: string, now: number): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  // Clamp to 0 so a timestamp slightly in the future (clock skew) does not read "-3m ago".
  const mins = Math.max(0, Math.round((now - t) / 60000));
  if (mins < 60) return `${mins}m ago`;
  const h = Math.floor(mins / 60);
  if (h < 24) return `${h}h ${mins % 60}m ago`;
  return `${Math.floor(h / 24)}d ${h % 24}h ago`;
}

/**
 * THE gate. Every retrigger write and every "Trigger Now?" cell reads this.
 *
 * Order matters and is deliberate: scope first (a merchant nobody is working is not a
 * candidate whatever its steps say), then retriggerability, then the enrichment rule
 * (which SUPERSEDES the generic never-triggered rule — a queued enrichment must not be
 * fired even if nobody ever fired it), then history.
 *
 * @param input the merchant's state, the step's key and kind, its trigger history and (for
 *              enrichment) the enrichment state — see StepDecisionInput.
 * @returns a RetriggerDecision; only `allow: true` may be written. Never throws.
 *
 * Caveat for reviewers: an enrichment step leaves at step 3, so the MISSING-only check (4)
 * and the G1/G2 holds (5) never apply to it — the enrichment branch decides on its own.
 */
export function stepRetriggerDecision(input: StepDecisionInput): RetriggerDecision {
  const now        = input.now ?? Date.now();
  // An empty selection means "the default" (P1–P3), mirroring parsePriorities().
  const priorities = input.priorities?.length ? input.priorities : DEFAULT_PRIORITIES;
  const band       = statePriority(input.state);

  // 0 — Safety Check Unsafe with no ATS override (Pending and four work states): never a retrigger (2026-12-16, ops). First, so the
  // reason reads "Unsafe" whatever priority scope the run uses.
  const unsafe = unsafeHold(input.state, input.safety);
  if (unsafe) return deny(unsafe.code, unsafe.why);

  // 1 — Scope. Out of the selected priorities is not "clean", it is "not being worked".
  if (band.pri === null || !priorities.includes(band.pri)) {
    return deny("out_of_priority",
      band.pri === null
        ? `State "${input.state || "(blank)"}" has no priority band — not written by an automated run. ${UNKNOWN_BAND.note}`
        : `${band.label} is not in the selected scope (${priorities.map(p => "P" + p).join(", ")}) — listed with its data, never fired.`);
  }

  // 2 — Retriggerable at all. POSTing a made-up stepKey is a fix run that quietly does nothing.
  if (!input.stepKey) {
    return deny("not_retriggerable",
      "The portal's retrigger API does not accept this step name — investigate by hand rather than firing a key it will reject.");
  }

  // 3 — Enrichment has its own rule, and it OUTRANKS the never-triggered rule below: a
  //     queued enrichment is left alone even when nobody has ever fired it.
  if (ENRICHMENT_STEP_RE.test(input.stepKey)) {
    return enrichmentDecision(input, band, now);
  }

  // 4 — MISSING only. A failed step already ran and has an error to read.
  //     A caller that did not say how the step presents is UNKNOWN — refused, never thrown (2026-12-16).
  if (!input.kind && !input.cardRule) {
    return deny("kind_unknown",
      "How this step shows on the Onboarding tab was not given to the guardrail — UNKNOWN, nothing sent.");
  }
  if (input.kind !== "missing" && !input.cardRule) {
    return deny("not_missing",
      input.kind === "failed"
        ? "The step FAILED — it already ran. Read its error and bill the owner; re-firing re-runs the same broken thing."
        : `The step is "${String(input.kind).replace("_", " ")}", not MISSING. Only a step with no row at all is retriggered.`);
  }

  // 5 — The state can rule the step out (G2), and an upstream step that is still MISSING
  //     holds a downstream one (G1). Both are named holds, never silent drops.
  // G2: exact, case-insensitive state-name match (not norm(): "Waitlisted" only).
  const sb = STEP_STATE_BLOCKS[input.stepKey];
  if (sb &&sb.states.some(s => s.toLowerCase() === String(input.state ?? "").trim().toLowerCase())) {
    return deny("not_in_state", `${sb.why} Held until the merchant leaves ${input.state}.`);
  }
  // G1: which of this step's prerequisites are themselves MISSING on this merchant.
  // missingKeys absent ⇒ `?.includes` is undefined ⇒ nothing is held (documented default).
  const up = (STEP_PREREQS[input.stepKey] ?? []).filter(k => input.missingKeys?.includes(k));
  if (up.length) {
    return deny("upstream_missing",
      `${up.join(" and ")} ${up.length > 1 ? "are" : "is"} still MISSING — fire ${up.length > 1 ? "them" : "it"} first. `
    + `${input.stepKey} reads what ingestion writes, so firing it now just asks for ingestion again. Held, not dropped.`);
  }

  // 6 — History. Unreadable ⇒ nothing is known ⇒ nothing is written.
  return input.cardRule ? cardRuleDecision() : historyDecision(input.history, now, input.stepKey);
}

/** A reviewed Today card: its own rule already decided the history at the send (fix-walk.ts). */
function cardRuleDecision(): RetriggerDecision {
  return allow("card_rule",
    "A reviewed Today card — its own rule (once, once per 30 days, or the refresh chain's order) decided the history right before this send.");
}

/**
 * The never-triggered rule (§2c), the last gate for a non-enrichment step and the fall-
 * through for a MISSING enrichment on a Live merchant.
 *
 * Three outcomes, in this order: unreadable history ⇒ `history_unknown` (deny) · any
 * trigger on record at any age ⇒ `already_triggered` (deny, retryable — a human may fire
 * it) · nothing on record ⇒ allow, flagged `unverified` when only the ledger was read.
 */
function historyDecision(h: TriggerRecord, now: number, stepKey = ""): RetriggerDecision {
  // Read FAILED — nothing is known, so nothing is written.
  if (h.unreadable) {
    return deny("history_unknown",
      'The retrigger history could not be read for this merchant, so "never triggered" cannot be established. '
    + "An unread history is UNKNOWN, and UNKNOWN is never an invitation to write.");
  }
  // Not VectorIndex / Enrichment (ops, 2026-12-16): sending again is allowed once the last trigger's result is in.
  // A step that was triggered and then FAILED never reaches here — it is not MISSING (rule 4).
  if (h.last && !isOnceOnlyStep(stepKey)) {
    const min = (now - Date.parse(h.last)) / 60_000;
    if (!Number.isFinite(min) || min < STEP_RESULT_WAIT_MIN)
      return deny("awaiting_result",
        `Triggered ${ago(h.last, now)}${h.source ? ` via ${h.source}` : ""} — its result is not in yet; `
      + `sent again only after ${STEP_RESULT_WAIT_MIN} min.`, true);
    return allow("retry_allowed",
      `Triggered ${h.count}× before (last ${ago(h.last, now)}${h.source ? ` via ${h.source}` : ""}) and still MISSING — not VectorIndex or Enrichment, so it may be sent again.`,
      !h.discussionRead);
  }
  // VectorIndex / Enrichment: any trigger at all, however old — a one-shot rule, not a cooldown.
  if (h.last) {
    return deny("already_triggered",
      `Already triggered ${h.count}× — last ${ago(h.last, now)}${h.source ? ` via ${h.source}` : ""}. `
    + "This guardrail fires a step ONCE; that it is still missing is a human's call, not a second automated write.",
      true);
  }
  // Clean history: two-source clean is verified; ledger-only clean is allowed but flagged.
  return h.discussionRead
    ? allow("never_triggered",
        "Never triggered — the hub ledger and the merchant's Discussion are both clean. Safe to fire once.")
    : allow("never_triggered_unverified",
        "No trigger in the hub ledger — but this merchant's Discussion was NOT read, and the ledger recorded nothing for "
      + "onboarding steps before 2026-08-21, so a hand-fired trigger would not show. Single-source: confirm before escalating.",
        true);
}

/**
 * Enrichment, per ops: a backlog is fine and must not be poked. Fire only when it has
 * stalled, or when it is not processing at all.
 *
 * Order: by-design (not Live) → not read → Completed → Failed (fire) → InProgress
 * (age unknown / running / stalled) → Missing on a Live merchant (history rule).
 * `input.enrichment === undefined` means NOT READ: below P1 it is treated as by-design,
 * on P1 it is `enrichment_age_unknown` — never a fire.
 */
function enrichmentDecision(input: StepDecisionInput, band: StateBand, now: number): RetriggerDecision {
  const enr   = input.enrichment;
  const stall = enrichmentStallHours();

  // No Enrichment trigger on record (ops, 2026-12-16 23:14, every state: "not using guardrail if there is no record
  // enrichment trigger on discussion"): with the Discussion READ and clean, and nothing in the hub's own ledger, the
  // not-Live, age and still-running rules are not applied — the walk's own rules decided the card. What still holds:
  // Completed (nothing to send) and a blocking pipeline skip (a skip is the pipeline's answer to a trigger). Unsafe and
  // the priority scope were checked before this. An unread Discussion keeps every rule below.
  const h = input.history;
  if (enr?.verdict !== "Completed" && !h.unreadable && h.discussionRead && !h.last) {
    const cskip = blockingSkipReason(input.enrichSkipReason);
    if (cskip) {
      return deny("enrichment_skipped",
        `The pipeline skipped the last Enrichment trigger (reason: ${cskip}) — another send is discarded the same way. `
      + "The Enrichment team reads it.");
    }
    return allow("never_triggered",
      "No Enrichment trigger in the merchant's Discussion or the hub ledger — sent once; the guardrail's not-Live, age and "
    + "still-running rules apply only after a trigger is on record.");
  }

  // Enrichment does not run until the merchant is Live — the pre-existing carve-out. One exception (2026-12-17): the
  // Pending Analysis card (#110: only AdvertiserEnrichmentConfig left → Enrichment, then Waitlisted) is a documented card
  // rule — the guardrail refused it every time, so the move to Waitlisted never ran.
  const pendingCard = !!input.cardRule && isPendingState(String(input.state ?? ""));
  if (band.pri !== 1 && (!enr || enr.verdict === "Missing") && !pendingCard && !input.skipLive) {
    return deny("enrichment_by_design",
      `Enrichment does not run until the merchant is Live — MISSING on ${band.label} is by design, not a backlog item. `
    + "Retriggering it does nothing until the merchant ships with a non-zero rollout %.");
  }

  // The pipeline's newest answer was a skip with a blocking reason (ops, 2026-12-16): not sent again.
  const skip = blockingSkipReason(input.enrichSkipReason);
  if (skip) {
    return deny("enrichment_skipped",
      `The pipeline skipped the last Enrichment trigger (reason: ${skip}) — another send is discarded the same way. `
    + "The Enrichment team reads it.");
  }

  // P1 with no enrichment state read: UNKNOWN, not written.
  if (!enr) {
    return deny("enrichment_age_unknown",
      "No enrichment state was read for this merchant, so backlog cannot be told from stall. Not written.");
  }

  if (enr.verdict === "Completed") {
    return deny("enrichment_completed", "Enrichment has already completed — there is nothing to retrigger.");
  }

  // Not processing at all. Something ran and broke: that is the one enrichment state a
  // retrigger can move, and it is never "expected", in any lifecycle state.
  // Enrichment is once-only (ops, 2026-12-16): an earlier trigger holds a FAILED or stalled one too.
  const tried = input.cardRule ? null : onceOnlyTried(input.history, now);
  if (enr.verdict === "Failed") {
    if (tried) return tried;
    return allow("enrichment_not_processing",
      `Enrichment is FAILED (${enr.status || "no status"}) — it is not in the queue at all, so this is not the backlog. Safe to fire.`);
  }

  // Queued / Started: backlog vs stall is decided purely by the age of the last state change.
  if (enr.verdict === "InProgress") {
    const t = Date.parse(enr.at);
    if (!Number.isFinite(t)) {
      return deny("enrichment_age_unknown",
        `Enrichment is ${enr.status || "in progress"} but carries NO timestamp — a queued job cannot be told from a stalled one. `
      + "Retriggering will not make it happen faster, so it is left alone until the age is known.");
    }
    const hours = (now - t) / 3600_000;
    if (hours < stall) {
      return deny("enrichment_running",
        `Enrichment is already triggered/queued (${enr.status || "in progress"}, ${ago(enr.at, now)}). `
      + "Retriggering will NOT make it happen faster — enrichment has a backlog and that is expected. "
      + `It becomes actionable only after ${stall}h without moving.`);
    }
    if (tried) return tried;
    return allow("enrichment_stalled",
      `Enrichment has been ${enr.status || "in progress"} for ${Math.floor(hours)}h — past the ${stall}h stall threshold. `
    + "This is no longer backlog; it has stopped moving.");
  }

  // Missing on a LIVE merchant — enrichment was expected and never appeared. Fall through
  // to the ordinary never-triggered rule.
  return input.cardRule ? cardRuleDecision() : historyDecision(input.history, now, input.stepKey);
}

/** VectorIndex / Enrichment: a refusal when the history is unread or shows any trigger; null when clean. */
function onceOnlyTried(h: TriggerRecord, now: number): RetriggerDecision | null {
  if (!h.unreadable && !h.last) return null;
  return historyDecision(h, now, "Enrichment");
}

/**
 * One-line cell for a sheet: "Yes — never triggered" / "No — already triggered".
 * An allowed-but-single-source decision prints "Yes (unverified)" so the caveat is never lost.
 */
export function decisionCell(d: RetriggerDecision): string {
  const head = d.allow ? (d.unverified ? "Yes (unverified)" : "Yes") : "No";
  return `${head} — ${d.code.replace(/_/g, " ")}`;
}
