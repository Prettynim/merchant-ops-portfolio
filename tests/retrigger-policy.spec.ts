/**
 * tests/retrigger-policy.spec.ts
 *
 * Unit tests for THE retrigger guardrail (2026-09-03):
 *   - priority per state, and what the default scope is cut from,
 *   - a step is fired only when it is MISSING and has NEVER been triggered,
 *   - enrichment that is already triggered/queued is left alone — backlog is expected;
 *     only a Failed or a stalled enrichment is fired,
 *   - UNKNOWN never becomes an invitation to write.
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 */

// Pins: OPERATING-RULES.md §2b (priority bands P1-P5 + Unknown; default P1/P2/P3) and §2c (the
// retrigger guardrail: MISSING + never triggered only; enrichment backlog vs stall; G1 upstream
// hold; G2 state block). Module: retrigger-policy.ts (statePriority, priorityTag, parsePriorities,
// priorityBreakdown, inPriorityScope, stepRetriggerDecision, decisionCell). Both the Merchant
// Fixer write path and the 'Missing Steps (Action)' sheet call stepRetriggerDecision, so a change
// here changes what is actually POSTed to the portal.
import { test, expect } from "@playwright/test";
import {
  statePriority, priorityTag, priorityBreakdown, parsePriorities, inPriorityScope,
  stepRetriggerDecision, decisionCell, enrichmentStallHours,
  STATE_BANDS, UNKNOWN_BAND, DEFAULT_PRIORITIES,
  type TriggerRecord, type EnrichmentState, type StepDecisionInput,
} from "../tools/modules/retrigger-policy";

// Fixed clock: every age below is relative to NOW so tests do not depend on the wall clock.
const HOUR = 3600_000;
const NOW  = Date.parse("2026-09-03T12:00:00Z");
const hoursAgo = (h: number) => new Date(NOW - h * HOUR).toISOString();

/** A clean, fully-verified history — the only shape that clears the gate. */
const never = (over: Partial<TriggerRecord> = {}): TriggerRecord =>
  ({ last: "", count: 0, source: "", discussionRead: true, ...over });

// Baseline decision input: a MISSING ProductIngestion step on a P3 Processing merchant with a
// pristine, fully-read history — the one shape that should be allowed. Tests override one field.
const decide = (over: Partial<StepDecisionInput> = {}) => stepRetriggerDecision({
  stepKey: "ProductIngestion", kind: "missing", state: "Processing",
  history: never(), now: NOW, ...over,
});

// ── Priority per state ────────────────────────────────────────────────────────

// Scenario: state name -> priority band, default selection, and the breakdown text.
// Guards: a state silently landing in P1 or out of scope, and unknown states disappearing.
test.describe("priority per state", () => {
  // The exact band per known state, as ops defined them (§2b table).
  test("the bands are the ones ops asked for", () => {
    expect(priorityTag("Shipped")).toBe("P1");
    expect(priorityTag("Flighting")).toBe("P1");
    expect(priorityTag("Merchant Testing")).toBe("P2");
    expect(priorityTag("Processing")).toBe("P3");
    expect(priorityTag("Blocked on Merchant")).toBe("P4");
    expect(priorityTag("Blocked on Safety")).toBe("P4");
  });

  // P5 states (including the unprefixed 'Uninstalled' spelling) are never in scope.
  test("Bug Fixing / Pending / Uninstalled / Store Unavailable / Waitlisted / Ready for Merchant / Waiting On Enrichment are P5 — out of scope", () => {
    for (const s of ["Bug Fixing", "Pending", "Pending Analysis", "Merchant Uninstalled",
                     "Uninstalled", "Store Unavailable", "Waitlisted", "Ready for Merchant", "Waiting On Enrichment"]) {
      expect(priorityTag(s), s).toBe("P5");
      expect(statePriority(s).inScope, s).toBe(false);
    }
  });

  // Default selection is exactly [1,2,3], in the policy constant AND the band table.
  test("only P1, P2 and P3 are on by default", () => {
    expect(DEFAULT_PRIORITIES).toEqual([1, 2, 3]);
    expect(STATE_BANDS.filter(b => b.byDefault).map(b => b.pri)).toEqual([1, 2, 3]);
    expect(statePriority("Blocked on Safety").byDefault).toBe(false);
    expect(statePriority("Waitlisted").byDefault).toBe(false);
  });

  // The portal spells states inconsistently (case, underscores, hyphens); all normalise.
  test("matching is robust to spacing and case — the portal is not consistent", () => {
    expect(priorityTag("merchant testing")).toBe("P2");
    expect(priorityTag("MERCHANT_TESTING")).toBe("P2");
    expect(priorityTag("Blocked-on-Safety")).toBe("P4");
  });

  // A state the table does not know is its own UNKNOWN band (pri null), never P1.
  test("an unrecognised state is UNKNOWN — never P1, never quietly out of scope", () => {
    const b = statePriority("Some New Lifecycle State");
    expect(b).toBe(UNKNOWN_BAND);
    expect(b.pri).toBeNull();
    expect(priorityTag("")).toBe("—");
    expect(b.byDefault).toBe(false);
    expect(b.note).toMatch(/no priority/i);
  });

  // Priority selection parsing: empty or all-invalid input falls back to default, never to nothing.
  test("an empty selection falls back to the default, an explicit one is honoured", () => {
    expect(parsePriorities(undefined)).toEqual([1, 2, 3]);
    expect(parsePriorities([])).toEqual([1, 2, 3]);
    expect(parsePriorities([1, 4])).toEqual([1, 4]);
    expect(parsePriorities("p2,p5")).toEqual([2, 5]);
    expect(parsePriorities([9, 0, "x"])).toEqual([1, 2, 3]);   // nothing valid ⇒ default
  });

  // Breakdown lists every band present, including unselected and Unknown — removed, never dropped.
  test("the breakdown counts EVERY band, and says which were not selected", () => {
    const out = priorityBreakdown(
      ["Shipped", "Shipped", "Processing", "Waitlisted", "Nonsense"], [1, 2, 3]);
    expect(out).toContain("P1 2");
    expect(out).toContain("P3 1");
    expect(out).toContain("P5 1 (not selected)");
    expect(out).toContain("Unknown 1 (not selected)");
  });

  // Membership follows the selected bands; UNKNOWN belongs to no band even when all are ticked.
  test("scope membership follows the selection, not the band's default", () => {
    expect(inPriorityScope("Blocked on Safety", [1, 2, 3])).toBe(false);
    expect(inPriorityScope("Blocked on Safety", [4])).toBe(true);
    expect(inPriorityScope("Nonsense", [1, 2, 3, 4, 5])).toBe(false);   // UNKNOWN is in no band
  });
});

// ── MISSING + never triggered ─────────────────────────────────────────────────

// Scenario: the core one-shot rule. Guards: re-firing a step that already ran (failed) or was
// already triggered — the 6h cooldown was replaced by an absolute 'never twice' (§2c).
test.describe("only MISSING and never triggered is ever fired", () => {
  // The happy path: missing + never triggered + in scope => allowed, verified.
  test("a missing, never-triggered step in scope is cleared", () => {
    const d = decide();
    expect(d.allow).toBe(true);
    expect(d.code).toBe("never_triggered");
    expect(d.unverified).toBe(false);
    expect(decisionCell(d)).toBe("Yes — never triggered");
  });

  // FAILED already ran: read its error instead (and the failure map is sticky, §3).
  test("a FAILED step is never fired — it already ran", () => {
    const d = decide({ kind: "failed" });
    expect(d.allow).toBe(false);
    expect(d.code).toBe("not_missing");
    expect(d.reason).toMatch(/already ran/i);
  });

  // Other non-missing kinds are refused with the same not_missing code.
  test("skipped / no-status / N-A timing are not retrigger candidates either", () => {
    for (const kind of ["skipped", "no_status", "na_timing"] as const) {
      const d = decide({ kind });
      expect(d.allow, kind).toBe(false);
      expect(d.code, kind).toBe("not_missing");
    }
  });

  // VectorIndex / Enrichment only (ops, 2026-12-16): any recorded trigger at any age holds the step; it stays on the human list.
  test("VectorIndex: ANY trigger on record holds the step back — at any age", () => {
    for (const h of [1, 7, 72, 24 * 30]) {
      const d = decide({ stepKey: "MilvusProductIndexCreation", history: never({ last: hoursAgo(h), count: 1, source: "hub ledger" }) });
      expect(d.allow, `${h}h`).toBe(false);
      expect(d.code, `${h}h`).toBe("already_triggered");
      // …but it stays on a human's list. Held is not the same as hidden.
      expect(d.retryable, `${h}h`).toBe(true);
    }
  });

  // Every other step: held only while its last result can't be in yet (STEP_RESULT_WAIT_MIN, 2026-12-16: 30 min,
  // was 24h — a 2-second "Success" left the step missing), then sent again.
  test("not VectorIndex / Enrichment: under 30 min ⇒ awaiting_result; after it ⇒ retry_allowed", () => {
    for (const h of [0.05, 0.25, 0.45]) {
      const d = decide({ history: never({ last: hoursAgo(h), count: 1, source: "hub ledger" }) });
      expect(d.allow, `${h}h`).toBe(false);
      expect(d.code, `${h}h`).toBe("awaiting_result");
      expect(d.retryable, `${h}h`).toBe(true);
    }
    for (const h of [0.55, 1, 25, 72, 24 * 30]) {
      const d = decide({ history: never({ last: hoursAgo(h), count: 1, source: "hub ledger" }) });
      expect(d.allow, `${h}h`).toBe(true);
      expect(d.code, `${h}h`).toBe("retry_allowed");
    }
  });

  // NEG: a trigger time that cannot be parsed is not treated as old — nothing sent.
  test("NEG: an unparseable last-trigger time ⇒ awaiting_result, never a send", () => {
    const d = decide({ history: never({ last: "not a date", count: 1, source: "hub ledger" }) });
    expect(d.allow).toBe(false);
    expect(d.code).toBe("awaiting_result");
  });

  // NEG: an unread Discussion still flags the retry as single-source.
  test("NEG: a retry with the Discussion unread is allowed but flagged", () => {
    const d = decide({ history: { last: hoursAgo(48), count: 1, source: "hub ledger", discussionRead: false } });
    expect(d.code).toBe("retry_allowed");
    expect(d.unverified).toBe(true);
  });

  // The refusal text is self-explanatory: count, age and source of the earlier trigger.
  test("the reason names the source and the age, so the row is readable without the ledger", () => {
    const d = decide({ history: never({ last: hoursAgo(50), count: 3, source: "discussion (manual)" }) });
    expect(d.reason).toContain("3×");
    expect(d.reason).toContain("2d");
    expect(d.reason).toContain("discussion (manual)");
  });

  // Empty stepKey (portal name with no known key) is refused by name, never POSTed blind.
  test("a step with no valid retrigger key is never posted blind", () => {
    const d = decide({ stepKey: "" });
    expect(d.allow).toBe(false);
    expect(d.code).toBe("not_retriggerable");
  });
});

// ── UNKNOWN never authorises a write ──────────────────────────────────────────

// Scenario: history that is incomplete or unreadable. Guards: UNKNOWN turning into a write.
test.describe("unknown history", () => {
  // Ledger only (Discussion unread): allowed but flagged '(unverified)', citing the 2026-08-21
  // date before which the ledger recorded nothing.
  test("an unread Discussion still fires, but the verdict is flagged single-source", () => {
    const d = decide({ history: never({ discussionRead: false }) });
    expect(d.allow).toBe(true);
    expect(d.code).toBe("never_triggered_unverified");
    expect(d.unverified).toBe(true);
    expect(d.reason).toMatch(/2026-08-21/);
    expect(decisionCell(d)).toBe("Yes (unverified) — never triggered unverified");
  });

  // History that could not be read at all (unreadable: true) => deny with history_unknown.
  test("a history that could NOT be read denies — an unread history is not a clean one", () => {
    const d = decide({ history: never({ discussionRead: false, unreadable: true }) });
    expect(d.allow).toBe(false);
    expect(d.code).toBe("history_unknown");
    expect(d.reason).toMatch(/UNKNOWN is never an invitation to write/);
  });

  // Unknown and blank states are out_of_priority — no band means no write.
  test("an unknown STATE is out of every band, so nothing is fired on it", () => {
    const d = decide({ state: "Brand New State" });
    expect(d.allow).toBe(false);
    expect(d.code).toBe("out_of_priority");
    expect(d.reason).toMatch(/no priority band/);
  });

  test("a blank state is UNKNOWN, not P1", () => {
    expect(decide({ state: "" }).code).toBe("out_of_priority");
  });
});

// ── Priority gate ─────────────────────────────────────────────────────────────

// Scenario: the band selection gates writes before anything else.
// Guards: P4/P5 merchants being fired by default, and step checks running on out-of-scope merchants.
test.describe("priority gate", () => {
  // Default scope refuses P4/P5 even with a perfect history.
  test("P4 and P5 are refused under the default scope, however clean their history", () => {
    for (const s of ["Blocked on Safety", "Blocked on Merchant", "Waitlisted", "Bug Fixing"]) {
      const d = decide({ state: s });
      expect(d.allow, s).toBe(false);
      expect(d.code, s).toBe("out_of_priority");
    }
  });

  // Ticking the band (P4) deliberately makes the same merchant writable.
  test("…and are worked when they are deliberately selected", () => {
    const d = decide({ state: "Blocked on Safety", priorities: [4] });
    expect(d.allow).toBe(true);
    expect(d.code).toBe("never_triggered");
  });

  // Narrowing the selection removes an otherwise-allowed P3 merchant.
  test("narrowing the scope removes a merchant that would otherwise be fired", () => {
    expect(decide({ state: "Processing", priorities: [1] }).code).toBe("out_of_priority");
    expect(decide({ state: "Processing", priorities: [1, 2, 3] }).allow).toBe(true);
  });

  // Gate order: out_of_priority is reported even when the step is also failed and keyless.
  test("scope is checked FIRST — an out-of-scope merchant is not judged on its steps", () => {
    const d = decide({ state: "Waitlisted", kind: "failed", stepKey: "" });
    expect(d.code).toBe("out_of_priority");   // not not_missing, not not_retriggerable
  });
});

// ── Enrichment: backlog vs stall ──────────────────────────────────────────────

// Scenario: the enrichment branch, which outranks never-triggered (§2c table).
// Guards: firing a queued job (backlog is expected), or leaving a stalled/failed one alone.
test.describe("enrichment — a backlog is not a fault", () => {
  // Enrichment decision on a Shipped (Live) merchant unless a test overrides the state. The Discussion is NOT read
  // here: with it read and clean, these rules are not applied at all (ops, 2026-12-16 23:14 — tested below).
  const enrDecide = (enrichment: EnrichmentState | undefined, over: Partial<StepDecisionInput> = {}) =>
    decide({ stepKey: "Enrichment", state: "Shipped", enrichment, history: never({ discussionRead: false }), ...over });

  // Queued 3h ago => running, left alone.
  test("queued / in progress is LEFT ALONE — retriggering does not make it faster", () => {
    const d = enrDecide({ verdict: "InProgress", status: "Queued", at: hoursAgo(3) });
    expect(d.allow).toBe(false);
    expect(d.code).toBe("enrichment_running");
    expect(d.reason).toMatch(/will NOT make it happen faster/);
    expect(d.reason).toMatch(/backlog/);
  });

  // Still inside the stall window (ENRICHMENT_STALL_HOURS - 1) => running.
  test("…for as long as it keeps moving inside the stall window", () => {
    const stall = enrichmentStallHours();
    expect(enrDecide({ verdict: "InProgress", status: "Started", at: hoursAgo(stall - 1) }).code)
      .toBe("enrichment_running");
  });

  // Past the stall window => stalled, fired.
  test("a STALLED enrichment is fired — it has stopped moving", () => {
    const stall = enrichmentStallHours();
    const d = enrDecide({ verdict: "InProgress", status: "Started", at: hoursAgo(stall + 1) });
    expect(d.allow).toBe(true);
    expect(d.code).toBe("enrichment_stalled");
    expect(d.reason).toMatch(/no longer backlog/);
  });

  // Failed => fired in P1, P2 and P3 alike (Failed is never expected, §4).
  test("a FAILED enrichment is fired in any state — it is not processing at all", () => {
    for (const state of ["Shipped", "Merchant Testing", "Processing"]) {
      const d = enrDecide({ verdict: "Failed", status: "Failed", at: hoursAgo(1) }, { state });
      expect(d.allow, state).toBe(true);
      expect(d.code, state).toBe("enrichment_not_processing");
    }
  });

  // In progress with no timestamp => age UNKNOWN, not fired.
  test("an in-progress enrichment with NO timestamp is UNKNOWN — backlog cannot be told from stall", () => {
    const d = enrDecide({ verdict: "InProgress", status: "Started", at: "" });
    expect(d.allow).toBe(false);
    expect(d.code).toBe("enrichment_age_unknown");
  });

  // Completed => nothing to do.
  test("a completed enrichment has nothing to retrigger", () => {
    expect(enrDecide({ verdict: "Completed", status: "Completed", at: hoursAgo(2) }).code)
      .toBe("enrichment_completed");
  });

  // Missing below Live (P2/P3) => by design, not fired.
  test("missing enrichment below Live is by design — it does not run until the merchant ships", () => {
    for (const state of ["Merchant Testing", "Processing"]) {
      const d = enrDecide({ verdict: "Missing", status: "", at: "" }, { state });
      expect(d.allow, state).toBe(false);
      expect(d.code, state).toBe("enrichment_by_design");
    }
  });

  // Missing on Shipped => falls through to the normal never-triggered rule and is fired.
  test("…but missing enrichment on a LIVE merchant is real work", () => {
    const d = enrDecide({ verdict: "Missing", status: "", at: "" }, { state: "Shipped", history: never() });
    expect(d.allow).toBe(true);
    expect(d.code).toBe("never_triggered");
  });

  // Precedence: with a trigger on record, a queued job is still left alone.
  test("the enrichment rule OUTRANKS the history rule — a queued job with a trigger on record is not fired", () => {
    const d = enrDecide({ verdict: "InProgress", status: "Queued", at: hoursAgo(1) },
                        { history: never({ last: hoursAgo(2), count: 1, source: "discussion" }) });
    expect(d.allow).toBe(false);
    expect(d.code).toBe("enrichment_running");
  });

  // No enrichment state at all on a Live merchant => UNKNOWN, not a green light.
  test("no enrichment state read on a Live merchant is UNKNOWN, not a green light", () => {
    const d = enrDecide(undefined, { state: "Shipped" });
    expect(d.allow).toBe(false);
    expect(d.code).toBe("enrichment_age_unknown");
  });

  // Every enrichment-flavoured step key takes the enrichment branch.
  test("the rule keys off the step name, so every enrichment spelling is covered", () => {
    for (const key of ["Enrichment", "EnrichmentCompletion", "TriggerIndexerFromEnrichment"]) {
      const d = decide({ stepKey: key, state: "Shipped", history: never({ discussionRead: false }),
                         enrichment: { verdict: "InProgress", status: "Queued", at: hoursAgo(1) } });
      expect(d.code, key).toBe("enrichment_running");
    }
  });
});

// ── The guardrail's own shape ─────────────────────────────────────────────────

// Scenario: shape invariants across a spread of inputs. Guards: a silent refusal with no
// reason (how a held step once got re-fired the next run, §2c).
test.describe("every refusal is named", () => {
  // Every case returns a code and a substantive reason (> 20 chars).
  test("no decision is ever returned without a reason", () => {
    const cases: Partial<StepDecisionInput>[] = [
      {}, { kind: "failed" }, { stepKey: "" }, { state: "Waitlisted" }, { state: "???" },
      { history: never({ last: hoursAgo(9) }) },
      { history: never({ unreadable: true }) },
      { stepKey: "Enrichment", state: "Shipped", enrichment: { verdict: "InProgress", status: "Queued", at: hoursAgo(1) } },
      { stepKey: "Enrichment", state: "Processing", enrichment: { verdict: "Missing", status: "", at: "" } },
    ];
    for (const c of cases) {
      const d = decide(c);
      expect(d.reason.length, JSON.stringify(c)).toBeGreaterThan(20);
      expect(d.code, JSON.stringify(c)).toBeTruthy();
    }
  });

  // A deny never carries the unverified flag (which only qualifies an allow).
  test("a denial is never also an allow — the two flags cannot both be set", () => {
    const d = decide({ history: never({ last: hoursAgo(0.2) }) });
    expect(d.allow).toBe(false);
    expect(d.unverified).toBe(false);
  });
});

// ── G1 / G2 (2026-12-07, readiness review §4.5) ────────────────────────────────

// Scenario (G1): VectorIndex index creation reads what ingestion writes, so it waits while an
// ingestion step is MISSING. Guards: firing downstream before upstream, or inventing a hold.
test.describe("G1 — upstream first: VectorIndex is held while ingestion is MISSING", () => {
  // Decision for the VectorIndex step with the merchant's full MISSING list (absent = not supplied).
  const vectorindex = (missingKeys?: string[]) => decide({ stepKey: "MilvusProductIndexCreation", missingKeys });

  test("held, named, with the step to fire first", () => {
    const d = vectorindex(["ProductIngestion", "MilvusProductIndexCreation"]);
    expect(d.allow).toBe(false);
    expect(d.code).toBe("upstream_missing");
    expect(d.reason).toContain("ProductIngestion");
  });

  test("both ingestion steps missing are both named", () => {
    expect(vectorindex(["ProductIngestion", "CollectionIngestion", "MilvusProductIndexCreation"]).reason)
      .toMatch(/ProductIngestion and CollectionIngestion are still MISSING/);
  });

  test("ingestion already ran ⇒ VectorIndex clears as before; ingestion itself is never held", () => {
    expect(vectorindex(["MilvusProductIndexCreation"]).allow).toBe(true);
    expect(decide({ stepKey: "ProductIngestion", missingKeys: ["ProductIngestion", "MilvusProductIndexCreation"] }).allow).toBe(true);
  });

  test("siblings not passed ⇒ the pre-existing behaviour, no invented hold", () => {
    expect(vectorindex(undefined).allow).toBe(true);
  });
});

// Scenario (G2): STEP_STATE_BLOCKS — Client Config cannot be retriggered while Waitlisted.
// Guards: the block leaking to other states or other steps.
test.describe("G2 — Client Config is held while Waitlisted", () => {
  test("Waitlisted (P5 ticked) ⇒ not_in_state, never fired", () => {
    const d = decide({ stepKey: "AdvertiserClientConfig", state: "Waitlisted", priorities: [5] });
    expect(d.allow).toBe(false);
    expect(d.code).toBe("not_in_state");
    expect(d.reason).toMatch(/Waitlisted/);
  });

  test("any other state, and any other step in Waitlisted, are unchanged", () => {
    expect(decide({ stepKey: "AdvertiserClientConfig", state: "Processing" }).allow).toBe(true);
    expect(decide({ stepKey: "ProductIngestion", state: "Waitlisted", priorities: [5] }).allow).toBe(true);
  });
});

test("a caller that gives no step kind is refused as UNKNOWN, never thrown (2026-12-16)", () => {
  const d = stepRetriggerDecision({ stepKey: "MetadataUpdate", kind: undefined as any, state: "Processing", history: { last: "", count: 0, source: "", discussionRead: true } } as any);
  expect(d.allow).toBe(false);
  expect(d.code).toBe("kind_unknown");
});

// ── A reviewed Today card with its own rule (ops, 2026-12-16) ────────────────────
// Product Ingestion after a 404, Metadata Update for an unclassified error, the 30-day refresh and Enrichment
// skip-live each check their own history at the send (fix-walk.ts). In card mode the guardrail drops only the
// MISSING-only and fire-once-ever rules; scope, state holds and the enrichment running / age rules still decide.
test.describe("card mode: the card's own rule replaces fire-once-ever, nothing else", () => {
  const old = never({ last: hoursAgo(24 * 60), count: 1, source: "hub ledger" });
  test("a VectorIndex step fired 60 days ago: refused without the card, allowed with it", () => {
    expect(decide({ stepKey: "MilvusProductIndexCreation", history: old }).code).toBe("already_triggered");
    const d = decide({ stepKey: "MilvusProductIndexCreation", history: old, cardRule: true });
    expect(d.allow).toBe(true);
    expect(d.code).toBe("card_rule");
  });
  test("a FAILED step (Metadata Update with an unclassified error) passes in card mode only", () => {
    expect(decide({ stepKey: "MetadataUpdate", kind: "failed" }).code).toBe("not_missing");
    expect(decide({ stepKey: "MetadataUpdate", kind: "failed", cardRule: true }).code).toBe("card_rule");
  });
  test("scope still decides: a state outside the ticked bands is refused, card or not", () => {
    const d = decide({ state: "Processing", priorities: [1], cardRule: true });
    expect(d.allow).toBe(false);
    expect(d.code).not.toBe("card_rule");
  });
  // 2026-12-17 (test report): the Pending Analysis Enrichment card (#110) was refused here every time, so its move to
  // Waitlisted never ran. Card mode on Pending Analysis skips the below-Live carve-out; nowhere else does.
  // 2026-12-17 (ops, #111 merged): with NO Enrichment trigger on record (Discussion read, ledger empty) one send goes in
  // EVERY state — the below-Live carve-out applies only once a trigger is on record (or the Discussion is unread).
  test("Enrichment below Live: no trigger on record ⇒ one send (every state); a trigger on record ⇒ by design, except the Pending card", () => {
    const pend = { stepKey: "Enrichment", state: "Pending Analysis", priorities: [1, 2, 3, 5] };
    expect(decide(pend).code).toBe("never_triggered");
    expect(decide({ stepKey: "Enrichment", state: "Processing" }).code).toBe("never_triggered");
    const tried = never({ last: hoursAgo(24 * 3), count: 1, source: "hub ledger" });
    expect(decide({ ...pend, history: tried }).code).toBe("enrichment_by_design");
    expect(decide({ ...pend, history: tried, cardRule: true }).code).not.toBe("enrichment_by_design");
    expect(decide({ stepKey: "Enrichment", state: "Processing", cardRule: true, history: tried }).code).toBe("enrichment_by_design");
    // An unread Discussion keeps every rule.
    expect(decide({ stepKey: "Enrichment", state: "Processing", history: never({ discussionRead: false }) }).code).toBe("enrichment_by_design");
  });
  test("Enrichment queued under the stall threshold is still left alone in card mode", () => {
    const d = decide({ stepKey: "Enrichment", state: "Shipped", cardRule: true, history: never({ discussionRead: false }),
                       enrichment: { verdict: "InProgress", status: "NotStarted", at: hoursAgo(2) } });
    expect(d.code).toBe("enrichment_running");
  });
  test("Enrichment Missing on a Live merchant, retriggered 40 days ago: the card decides, not fire-once-ever", () => {
    const enr = { verdict: "Missing", status: "", at: "" } as EnrichmentState;
    const h = never({ last: hoursAgo(24 * 40), count: 1, source: "hub ledger" });
    expect(decide({ stepKey: "Enrichment", state: "Shipped", enrichment: enr, history: h }).code).toBe("already_triggered");
    expect(decide({ stepKey: "Enrichment", state: "Shipped", enrichment: enr, history: h, cardRule: true }).code).toBe("card_rule");
  });
});

// ── Enrichment once-only and its skip reason (ops, 2026-12-16) ───────────────────
test.describe("Enrichment: already tried or skipped with a reason ⇒ not sent; not_live does not block", () => {
  const failed = { verdict: "Failed", status: "Failed", at: hoursAgo(5) } as const;
  const shipped = (over: Partial<StepDecisionInput> = {}) => decide({ stepKey: "Enrichment", state: "Shipped", enrichment: failed, ...over });
  test("FAILED and never sent ⇒ allowed", () => {
    expect(shipped().allow).toBe(true);
  });
  test("NEG: FAILED but sent before (60 days ago) ⇒ already_triggered", () => {
    const d = shipped({ history: never({ last: hoursAgo(24 * 60), count: 1, source: "hub ledger" }) });
    expect(d.allow).toBe(false);
    expect(d.code).toBe("already_triggered");
  });
  test("NEG: the newest skip has a blocking reason ⇒ enrichment_skipped", () => {
    for (const reason of ["already_triggered", "enrichment_already_in_summary", "(unspecified)"]) {
      const d = shipped({ enrichSkipReason: reason });
      expect(d.allow, reason).toBe(false);
      expect(d.code, reason).toBe("enrichment_skipped");
    }
  });
  test("not_live is non-blocking (the skip-live card handles it)", () => {
    expect(shipped({ enrichSkipReason: "not_live" }).allow).toBe(true);
    expect(shipped({ enrichSkipReason: "" }).allow).toBe(true);
  });
});

// ── No Enrichment trigger in the Discussion: the guardrail is not applied (ops, 2026-12-16 23:14, every state) ──
// "I think we should not using guardrail if there is no record enrichment trigger on discussion" · "this apply all state."
test.describe("enrichment — no trigger on record ⇒ the guardrail is not applied", () => {
  const states = ["Pending Analysis", "Pending", "Shipped", "Merchant Testing", "Processing"];
  const enrs: EnrichmentState[] = [
    { verdict: "Missing", status: "", at: "" },
    { verdict: "InProgress", status: "NotStarted", at: hoursAgo(1) },
    { verdict: "InProgress", status: "Started", at: "" },
    { verdict: "Failed", status: "Failed", at: hoursAgo(1) },
  ];
  const all = [1, 2, 3, 4, 5];
  test("Discussion read and clean, nothing in the ledger ⇒ sent, in every state and every non-Completed enrichment state", () => {
    for (const state of states) for (const enrichment of [...enrs, undefined]) {
      const d = decide({ stepKey: "Enrichment", state, priorities: all, enrichment, history: never() });
      expect(d.allow, `${state} ${enrichment?.status}`).toBe(true);
      expect(d.code, `${state} ${enrichment?.status}`).toBe("never_triggered");
    }
  });
  test("a trigger on record (Discussion or ledger) keeps the guardrail: once only", () => {
    const h = never({ last: hoursAgo(30), count: 1, source: "discussion" });
    for (const state of states) {
      const d = decide({ stepKey: "Enrichment", state, priorities: all, history: h,
        enrichment: { verdict: "Failed", status: "Failed", at: hoursAgo(1) } });
      expect(d.allow, state).toBe(false);
      expect(d.code, state).toBe("already_triggered");
    }
  });
  test("NEG: an unread Discussion keeps every rule (not-Live by design, still running)", () => {
    const h = never({ discussionRead: false });
    expect(decide({ stepKey: "Enrichment", state: "Pending Analysis", priorities: all, history: h,
      enrichment: { verdict: "Missing", status: "", at: "" } }).code).toBe("enrichment_by_design");
    expect(decide({ stepKey: "Enrichment", state: "Shipped", history: h,
      enrichment: { verdict: "InProgress", status: "Queued", at: hoursAgo(1) } }).code).toBe("enrichment_running");
  });
  test("NEG: Completed, a blocking skip, Unsafe and the priority scope still hold", () => {
    expect(decide({ stepKey: "Enrichment", state: "Shipped", history: never(),
      enrichment: { verdict: "Completed", status: "Completed", at: hoursAgo(1) } }).code).toBe("enrichment_completed");
    const skip = decide({ stepKey: "Enrichment", state: "Pending Analysis", priorities: all, history: never(),
      enrichSkipReason: "already_triggered", enrichment: { verdict: "Missing", status: "", at: "" } });
    expect(skip.code).toBe("enrichment_skipped");
    expect(decide({ stepKey: "Enrichment", state: "Pending Analysis", priorities: all, history: never(), safety: "Unsafe",
      enrichment: { verdict: "Missing", status: "", at: "" } }).allow).toBe(false);
    expect(decide({ stepKey: "Enrichment", state: "Processing", priorities: [1], history: never(),
      enrichment: { verdict: "Missing", status: "", at: "" } }).code).toBe("out_of_priority");
  });
});
