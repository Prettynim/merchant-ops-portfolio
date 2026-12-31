/**
 * tools/modules/fix-chain.ts — 2026-12-16 (ops): run a merchant's missing onboarding steps IN ORDER on ONE approval.
 *
 * The walk (retrigger-plan.ts nextWalkStep) still decides every step; this module only says what a chain does with
 * the walk's answer at each re-check. The order is WALK_ORDER, which is the ops order, minus the steps a person does
 * by hand (All Advertiser Configs — never sent, ops 2026-12-16):
 *   Brand Voice Config › Client Config › Product Ingestion › Collection Ingestion › VectorIndex Product Index ›
 *   VectorIndex Collection Index › Webhooks › Metadata Update › Enrichment
 * A merchant mid-chain starts at its first missing step. The approval covers the whole list shown up front, from that
 * first step to the end of the order, so a step the Onboarding tab only reveals later is covered.
 *
 * Per re-check, one step at most per merchant, and only when the step before it shows done:
 *  · the walk's next step is in the approved list ⇒ send it through fireWalk (fresh read, every gate: Safety/BoS,
 *    priority band, guardrail, VectorIndex daily cap, 24h result wait, store check, 429 stop);
 *  · the step the chain sent is still running (awaiting its result) ⇒ wait for the next re-check;
 *  · a step FAILED, or the walk stops for a person (merchant-side, a by-hand step, no key, store suspect, tried
 *    before) ⇒ the chain stops and the merchant goes to Human review;
 *  · nothing left, or Enrichment sent ⇒ done. A Pending Analysis merchant that is done is moved to Waitlisted when the
 *    Waitlisted rule (fix-waitlist.ts) passes on a fresh read — the approval card says so up front.
 * When it is checked (2026-12-16, ops: "when a trigger completes, go to the next one right away — 7 steps should not
 * take an hour"): the portal's trigger call answers only that it accepted the request — no run id, and no status
 * endpoint — so completion is read from the onboarding summary, the same read the walk uses. A chain is re-read soon
 * after each step it sends (CHAIN_FAST_FIRST_SEC), then less often (×1.5 a check, up to CHAIN_FAST_MAX_SEC); a step
 * still running after CHAIN_FAST_WINDOW_MIN falls back to the CHAIN_RECHECK_MIN cadence. The moment a read shows the
 * step done, the next one is sent in that same check. chainNextCheckAt is the whole rule.
 * A chain lives for the day it was approved: at midnight an unfinished chain expires and needs a new approval.
 * Every step sent, wait, stop, end and move is written to the chain log (fix-chain-log.ts), read on the hub.
 * PURE: no I/O. The route (mcp-validation.ts) reads, calls fireWalk and keeps the chains.
 */
import { QUICK_STEPS, WALK_ORDER, walkStepStateBlocked, type WalkNext, type WalkPlan } from "./retrigger-plan";
import { completionOf } from "./fix-verify";

/** Minutes between re-checks of the running chains (env FIX_QUEUE_CHAIN_RECHECK_MIN). */
export const CHAIN_RECHECK_MIN = Number(process.env.FIX_QUEUE_CHAIN_RECHECK_MIN) || 15;
/** First re-read after a step is sent or approved (env FIX_QUEUE_CHAIN_FAST_SEC). */
/** Quick steps sent back to back in one re-check (All Advertiser Configs · Webhook · Metadata, then the next step). */
export const CHAIN_QUICK_BURST = 4;
export const CHAIN_FAST_FIRST_SEC = Number(process.env.FIX_QUEUE_CHAIN_FAST_SEC) || 60;
/** Longest gap between re-reads while a step is fresh (env FIX_QUEUE_CHAIN_FAST_MAX_SEC). */
export const CHAIN_FAST_MAX_SEC = Number(process.env.FIX_QUEUE_CHAIN_FAST_MAX_SEC) || 300;
/** After this long with no step sent, a chain is re-read every CHAIN_RECHECK_MIN (env FIX_QUEUE_CHAIN_FAST_WINDOW_MIN). */
export const CHAIN_FAST_WINDOW_MIN = Number(process.env.FIX_QUEUE_CHAIN_FAST_WINDOW_MIN) || 120;
/** How often the hub looks for a chain that is due (a look with nothing due reads nothing). */
export const CHAIN_HEARTBEAT_SEC = 30;
/** Most merchants re-read in one check — the rest are due at the next heartbeat (keeps reads clear of 429s). */
export const CHAIN_READS_PER_CHECK = 20;
/** Merchants checked (read + at most one send) at once in a chain check (2026-12-29, ops "C"); a 429 still stops the check. */
export const CHAIN_PARALLEL = Number(process.env.FIX_QUEUE_CHAIN_PARALLEL) || 4;
/** Most merchants one chain approval may cover — the same ceiling as one walk send. */
export const CHAIN_MAX = 50;

export type ChainStatus = "running" | "waiting" | "done" | "stopped" | "expired";
export interface ChainEvent { at: string; text: string }
export interface Chain {
  adID: string;
  /** The approved steps, in order (tool keys, as WALK_ORDER names them). */
  steps: string[];
  /** Keys this chain sent, in order. */
  fired: string[];
  approvedAt: string;
  /** When it ended (done · stopped · expired) — with approvedAt, its time to finish (2026-12-29, ops). Unset = still live. */
  endedAt?: string;
  /** Local calendar day of the approval (Date#toDateString) — a chain never runs past it. */
  day: string;
  priorities: number[];
  status: ChainStatus;
  /** Why it is waiting / stopped / done. */
  why: string;
  /** Set when it stopped for a person: the failed or held step. */
  human?: boolean;
  /** Sent steps a fresh read has shown done (2026-12-16, ops: "know it succeeded, then go on"). */
  confirmed?: string[];
  /** The step that failed after it was triggered, with the portal's own error text — shown on the hub and logged. */
  failed?: { step: string; error: string; owner: string; key?: string };
  lastCheck?: string;
  /** When this chain last moved on: the approval, or its last step sent. */
  progressAt?: string;
  /** Re-reads since progressAt that sent nothing. */
  checksSince?: number;
  /** When it is due for its next re-read; unset = now. */
  nextCheckAt?: string;
  log: ChainEvent[];
}

/**
 * When a chain is next re-read. Fresh (within CHAIN_FAST_WINDOW_MIN of its last progress): CHAIN_FAST_FIRST_SEC, ×1.5
 * per re-read that sent nothing, capped at CHAIN_FAST_MAX_SEC. Past that window: every CHAIN_RECHECK_MIN.
 * `backoff` (a 429) pushes it to at least CHAIN_FAST_MAX_SEC.
 */
export function chainNextCheckAt(c: Pick<Chain, "progressAt" | "approvedAt" | "checksSince">, now = new Date(), backoff = false): Date {
  const since = now.getTime() - Date.parse(c.progressAt ?? c.approvedAt);
  const slow = CHAIN_RECHECK_MIN * 60;
  let sec = Number.isFinite(since) && since > CHAIN_FAST_WINDOW_MIN * 60_000 ? slow
    : Math.min(CHAIN_FAST_MAX_SEC, Math.round(CHAIN_FAST_FIRST_SEC * 1.5 ** Math.max(0, c.checksSince ?? 0)));
  if (backoff) sec = Math.max(sec, CHAIN_FAST_MAX_SEC);
  return new Date(now.getTime() + sec * 1000);
}

/**
 * The sent steps a fresh read now shows done: sent by this chain, not yet confirmed, and no longer a gap (missing or
 * failed) on the walk. Enrichment is never confirmed here — it is trigger-only and ends the chain when sent.
 */
export function chainNewlyDone(c: Pick<Chain, "fired" | "confirmed">, fresh: Pick<WalkPlan, "ordered" | "stop">): string[] {
  const open = new Set(fresh.ordered.map(o => o.key));
  const held = fresh.stop?.group ? KEY_OF_GROUP.get(fresh.stop.group) : undefined;
  return c.fired.filter(k => k !== "Enrichment" && !(c.confirmed ?? []).includes(k) && !open.has(k) && k !== held);
}

/** The stop line for a step that FAILED after this chain sent it: the step, the portal's own error text, Human review. */
export function chainFailedWhy(step: string, error: string): string {
  const e = String(error ?? "").replace(/\s+/g, " ").trim();
  return `${step} FAILED — ${e || "the portal gave no error text"} — Human review`;
}

/** Running and due for a re-read. */
export const chainDue = (c: Pick<Chain, "status" | "nextCheckAt">, now = new Date()): boolean =>
  (c.status === "running" || c.status === "waiting") && (!c.nextCheckAt || Date.parse(c.nextCheckAt) <= now.getTime());

/** Record one re-read: a step sent restarts the fast cadence; anything else backs off. Returns the new due time. */
export function chainAfterCheck(c: Chain, sent: boolean, now = new Date(), backoff = false): string {
  if (sent) { c.progressAt = now.toISOString(); c.checksSince = 0; }
  else c.checksSince = (c.checksSince ?? 0) + 1;
  c.nextCheckAt = chainNextCheckAt(c, now, backoff).toISOString();
  return c.nextCheckAt;
}

/** Group label per key, for the review sheet and the status line. */
export const CHAIN_LABEL: Record<string, string> = Object.fromEntries(WALK_ORDER.map(s => [s.key, s.group]));
/** The steps a chain may send — the order without any by-hand step. */
const CHAIN_ORDER = WALK_ORDER.filter(s => !s.manual);
const SLOT_OF = new Map(WALK_ORDER.map(s => [s.key, s.slot]));
const KEY_OF_GROUP = new Map(WALK_ORDER.map(s => [s.group, s.key]));

/**
 * The list a person approves: every sendable step of the order from the merchant's first open step to the end.
 * A step sent in the last 24h whose result is not in yet (awaiting_result) is still a chain (2026-12-16, ops): the
 * chain waits on that result, then goes on — it is not a person's item. Empty for any other stop (a by-hand step,
 * a failure, UNKNOWN).
 */
export function chainStepsFor(plan: Pick<WalkPlan, "next" | "ordered"> & { stop?: Pick<NonNullable<WalkPlan["stop"]>, "code" | "group"> }, state = ""): string[] {
  const awaiting = !plan.next && plan.stop?.code === "awaiting_result" ? KEY_OF_GROUP.get(plan.stop.group ?? "") : undefined;
  const first = plan.next?.key ?? awaiting;
  if (!first) return [];
  const slots = [SLOT_OF.get(first) ?? 99, ...plan.ordered.map(o => SLOT_OF.get(o.key) ?? 99)];
  const from = Math.min(...slots);
  // The quick steps are always on the list: they can show up again after VectorIndex (ops, 2026-12-16 21:19).
  // Listed after the rest when they sit before the first open step.
  const main = CHAIN_ORDER.filter(s => s.slot >= from).map(s => s.key);
  // All Advertiser Configs is always FIRST on the list (2026-12-29, ops: "Always All Advertiser configs first").
  // A step the portal does not run in this state (Brand Voice / Client Config while Waitlisted) is never on the list — the
  // send skips it anyway (2026-12-29, ops: "waitlist still sending Brand Voice?" — the list showed it, nothing was sent).
  return [...new Set(["CosmosDBOnboarding", ...main, ...CHAIN_ORDER.filter(s => QUICK_STEPS.has(s.key)).map(s => s.key)])]
    .filter(k => !walkStepStateBlocked(k, state));
}

/**
 * Card or chain (ops, 2026-12-16 21:22): a merchant with ONE missing step takes the one-step card; two or more go
 * through the chain, so the chain card and the one-step cards never show the same merchant.
 */
export function chainOpenSteps(plan: Pick<WalkPlan, "ordered"> & { next?: Pick<NonNullable<WalkPlan["next"]>, "lead"> }): number {
  // A lead All Advertiser Configs is a step to send too — one gap after it makes a chain.
  return new Set(plan.ordered.map(o => o.key)).size + (plan.next?.lead ? 1 : 0);
}
export const CHAIN_MIN_STEPS = 2;

/** The portal's missing-step names off a batch-check entry (rollup missingSteps, "(detail)" cut off). */
export function batchMissingOf(entry: unknown): string[] | undefined {
  if (!entry || typeof entry !== "object") return undefined;
  const e = entry as Record<string, any>;
  const roll = e.onboardingOverallStatus ?? e.onboardingSummary?.onboardingOverallStatus ?? e.summary?.onboardingOverallStatus;
  const m = roll?.missingSteps;
  if (!Array.isArray(m)) return undefined;
  return m.map((x: unknown) => String(typeof x === "string" ? x : (x as { stepName?: unknown; name?: unknown })?.stepName ?? (x as { name?: unknown })?.name ?? "").split("(")[0].trim()).filter(Boolean);
}

export type BatchVerdict = { kind: "clear" | "still_missing" | "unread"; steps: string[]; why: string };
/**
 * The second read before a chain is called done (ops, 2026-12-16 21:22): the portal's Onboarding Summary Batch
 * Check must agree. Enrichment left missing is by design (it runs for hours), so it never holds the chain.
 */
export function chainBatchVerdict(entry: unknown | null | undefined): BatchVerdict {
  if (entry === undefined || entry === null) return { kind: "unread", steps: [], why: "Batch Check could not be read — the Onboarding tab read is the check" };
  const listed = batchMissingOf(entry);
  // Enrichment and its config (AdvertiserEnrichmentConfig) are by design: Enrichment runs for hours.
  const open = (listed ?? []).filter(n => !/enrich/i.test(n));
  if (open.length) return { kind: "still_missing", steps: open, why: `Batch Check still lists ${open.join(", ")} missing — read again before the chain ends` };
  const fully = completionOf(entry);
  if (fully === true) return { kind: "clear", steps: [], why: "Batch Check: fully onboarded" };
  if (listed) return { kind: "clear", steps: [], why: listed.length ? `Batch Check: only ${listed.join(", ")} left (by design)` : "Batch Check lists no missing step" };
  if (fully === false) return { kind: "still_missing", steps: [], why: "Batch Check still says not fully onboarded — read again before the chain ends" };
  return { kind: "unread", steps: [], why: "Batch Check answered with no onboarding status — the Onboarding tab read is the check" };
}

export type ChainDecision =
  | { kind: "fire"; next: WalkNext }
  | { kind: "wait"; why: string }
  | { kind: "done"; why: string }
  | { kind: "stop"; why: string; human: boolean };

/** Stops that a person has to read — the merchant goes to Human review. */
const HUMAN_STOPS = new Set(["failed_needs_human", "merchant_side", "no_key", "webhooks_store_suspect", "manual_step", "sent_repeatedly"]);

/** What the chain does on this re-check, given the walk recomputed from a FRESH read. */
export function chainDecide(c: Pick<Chain, "steps" | "fired" | "day">, fresh: WalkPlan, now = new Date()): ChainDecision {
  if (now.toDateString() !== c.day) return { kind: "stop", why: `The approval was for ${c.day} — approve the chain again today`, human: false };
  if (fresh.next) {
    // A quick step (All Advertiser Configs · Webhook · Metadata) that shows up after VectorIndex is sent too, even when the
    // chain was approved from a later slot (ops, 2026-12-16 21:19/21:30).
    if (c.steps.includes(fresh.next.key) || QUICK_STEPS.has(fresh.next.key)) return { kind: "fire", next: fresh.next };
    return { kind: "stop", why: `The next step is now ${fresh.next.key}, which was not in the approved list — review the chain again`, human: false };
  }
  const st = fresh.stop;
  if (!st || st.code === "done") return { kind: "done", why: "Nothing in the order is missing or failed" };
  const key = st.group ? KEY_OF_GROUP.get(st.group) ?? "" : "";
  const gap = st.group ? fresh.ordered.find(o => o.group === st.group) : undefined;
  switch (st.code) {
    case "enrichment_by_design":
      return { kind: "done", why: `${st.why} — the rest of the chain is done` };
    case "awaiting_result":
      return { kind: "wait", why: st.why };
    case "tried_once":
      // Enrichment takes hours: sent by this chain is the end of it — triggered, not waited on (2026-12-16, ops).
      if (key === "Enrichment" && c.fired.includes(key)) return { kind: "done", why: "Enrichment sent — it runs for hours, so the chain does not wait on it" };
      // VectorIndex / Enrichment sent by THIS chain and still open: it is running. Shown FAILED, or sent before the chain: a person.
      if (gap?.kind !== "failed" && c.fired.includes(key)) return { kind: "wait", why: `${key} was sent by this chain and is still running` };
      return { kind: "stop", why: st.why, human: true };
    case "milvus_cap":
      return { kind: "stop", why: `${st.why} — approve the chain again tomorrow`, human: false };
    case "unread":
      // No onboarding payload: All Advertiser Configs is a person's step (2026-12-16) — the chain waits.
    case "history_unknown":
    case "webhook_unread":
    case "ingestion_unconfirmed":
      return { kind: "wait", why: `${st.why} — read again at the next re-check` };
    default:
      return { kind: "stop", why: st.why, human: HUMAN_STOPS.has(st.code) };
  }
}

/** A chain is still owed a re-check. */
export const chainActive = (c: Pick<Chain, "status">): boolean => c.status === "running" || c.status === "waiting";

/** A send refused because the send-time re-read found nothing left (2026-12-30, ops: 3 chains read "Client Config not sent —
 *  stopped_now … done" on Failed). That is the chain FINISHED, not stopped. */
export const ALREADY_DONE_WHY_RE = /stopped_now: Re-read: the walk stops now — done:/;
/** Ended with nothing left to send: done, or (chains saved before the fix) stopped on the "already done" refusal. */
export const chainEndedDone = (c: Pick<Chain, "status" | "why">): boolean =>
  c.status === "done" || (c.status === "stopped" && ALREADY_DONE_WHY_RE.test(c.why ?? ""));

/**
 * The re-check of a step a CHAIN sent, from the chain itself (2026-12-30, ops: "11 sent — waiting for the re-check … I want it
 * re-checked automatically, gone if correct, or what issue remains"). The chain re-reads every step it sends; its answer is the
 * step's re-check on Done today. "" = no answer yet (chain still live, or this chain did not send the key).
 */
export function chainSendVerdict(c: Pick<Chain, "fired" | "confirmed" | "failed" | "status" | "why">, key: string): string {
  if (!c.fired.includes(key)) return "";
  const confirmed = c.confirmed ?? [];
  const failedKey = c.failed ? (c.failed.key ?? (!confirmed.includes(c.fired[c.fired.length - 1]) ? c.fired[c.fired.length - 1] : "")) : "";
  if (c.failed && failedKey === key) return `FAILED NOW — ${c.failed.error} (the step chain's re-read)`;
  if (confirmed.includes(key)) return "CLEARED — the step chain's re-read shows it done";
  if (chainActive(c)) return "";
  if (chainEndedDone(c))
    return key === "Enrichment" ? "PENDING ENRICHMENT — sent by the step chain; it runs for hours"
      : "CLEARED — the step chain ended with nothing left to send";
  return `UNKNOWN — the step chain stopped before re-reading it: ${c.why}`;
}
