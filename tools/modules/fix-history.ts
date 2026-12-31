/**
 * tools/modules/fix-history.ts — PR G (2026-12-10): the ✅ Fix Queue's DAY, read back.
 *
 * Two things the queue lost on a hub restart:
 *   1. The send / verify state (walk run · move batches · pre-onboarding jobs) — held in memory.
 *      `saveFqState` writes it to `tools/data/fix-queue/<day>.json` on every change and
 *      `loadFqState` restores TODAY's at start-up. A run that was in flight when the hub stopped
 *      is restored as stopped, with a note — its verify verdict is UNKNOWN until re-checked.
 *   2. One list of what was written today. `fqDayHistory` reads it from the LEDGERS, which were
 *      already durable: the retrigger ledger's `tool = "fix-queue"` rows (walk steps · webhooks ·
 *      status moves · pre-onboarding) and the off-waitlist ledger (SENT / UNKNOWN, either tab).
 *      Each row is joined to the latest verify verdict the persisted state holds; none ⇒ "not
 *      re-checked", never a pass.
 *
 * Pure except `saveFqState` / `loadFqState`.
 */
import * as fs from "fs";
import * as path from "path";
import type { LedgerEntry } from "./retrigger-guard";
import { rfmSourceLabel, type Ledger as RfmLedger } from "./rfm-offwaitlist";
import type { FireRow } from "./fix-walk";
import type { MoveRow } from "./fix-move";
import type { PreJob } from "./fix-preonb";
import { READINESS_LEDGER } from "./fix-readiness";
import { MANUAL_LEDGER } from "./fix-manual-rules";
import { chainSendVerdict, type Chain } from "./fix-chain";

import { DATA_DIR, redactSecrets } from "./shared";
import { OPERATOR } from "./shared-store";
export const FQ_STATE_DIR = path.join(DATA_DIR, "fix-queue");

export interface FqRunState { id: string; startedAt: string; running: boolean; verifying: boolean; verifyAt: string; rows: FireRow[]; note: string;
  /** The send-queue job this run came from (2026-12-17) — how the review sheet follows ITS send to the end. */
  jobId?: string;
  /** Sent by the automatic quick-step send (FIX_QUEUE_AUTO_SEND=on, 2026-12-18), not by a person holding the button. */
  auto?: boolean;
  /** How many items this send carries — the progress total. */
  total?: number;
  /** The pull this send was made from (its dataset key, "upload" for an uploaded file) — 2026-12-28, ops: "it is bit
   *  confusing for these error came from MCP or other runs". Absent on older runs = not recorded (shown, never hidden). */
  dataset?: string }
export interface FqMoveState { jobId?: string; id: string; at: string; target: string; source: string; reason: string; running: boolean; verifying: boolean; verifyAt: string; rows: MoveRow[]; note: string;
  /** The pull this move was made from (see FqRunState.dataset). */
  dataset?: string }
export interface FqState { day: string; savedAt: string; run: FqRunState | null; moves: FqMoveState[]; preJobs: PreJob[];
  /** Earlier walk / readiness / manual runs of the day, newest first (2026-12-17: a new send used to REPLACE the run,
   *  and every earlier verdict read "not re-checked" on Done today). Absent in older files. */
  runs?: FqRunState[] }

/** Local calendar day YYYY-MM-DD (the ops day, not UTC). */
/**
 * What was sent today and did NOT go through stays off the action lists until tomorrow (2026-12-29, ops: "anything triggered
 * today and it failed to retrigger will not appear again in action lists, but it will appear the next day — to avoid keep
 * retriggering if it keeps appearing even failed"). Failed = the send's outcome failed / refused / throttled / unread, or a sent
 * step whose re-check read FAILED now; a move that failed / was refused / throttled / unread, or sent and not moved. Keys:
 * `<adID lower>|<step key>` and `<adID lower>|move:<target>`. It is still on Needs your review (the day's batches).
 * The day's runs reset at midnight, so tomorrow it is offered again.
 */
export function failedTodayKeys(
  runs: readonly ({ rows: readonly { adID: string; key?: string; outcome: string; why?: string; verify?: { verdict?: string } }[] } | null | undefined)[],
  moves: readonly ({ target: string; rows: readonly { adID: string; outcome: string; why?: string; verify?: { verdict?: string } }[] } | null | undefined)[],
): Map<string, string> {
  const out = new Map<string, string>();
  const BAD = new Set(["failed", "refused", "throttled", "unread"]);
  for (const run of runs) for (const r of run?.rows ?? []) {
    if (!r.key) continue;
    const bad = BAD.has(r.outcome) ? `${r.outcome}: ${r.why ?? ""}` : r.outcome === "sent" && r.verify?.verdict === "failed_now" ? "sent, then the step read FAILED" : "";
    if (bad) out.set(`${r.adID.toLowerCase()}|${r.key}`, bad.slice(0, 160));
  }
  for (const m of moves) for (const r of m?.rows ?? []) {
    const bad = BAD.has(r.outcome) ? `${r.outcome}: ${r.why ?? ""}` : r.outcome === "sent" && r.verify?.verdict === "not_moved" ? "sent, the state did not move" : "";
    if (bad) out.set(`${r.adID.toLowerCase()}|move:${m!.target}`, bad.slice(0, 160));
  }
  return out;
}

export function localDay(t: number | string | Date = Date.now()): string {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

const STOPPED = "hub restarted while this was in flight — re-check before trusting it";
const RECHECK_LOST = "hub restarted before the automatic re-check — run the index, then 🔁 Re-check now (until then: not re-checked, UNKNOWN)";
/** A restored state: nothing can still be running after a restart. */
export function settleRestored(s: FqState): FqState {
  for (const r of [s.run, ...(s.runs ?? [])]) {
    if (!r) continue;
    if (r.running || r.verifying) Object.assign(r, { running: false, verifying: false, verifyAt: "", note: STOPPED });
    else {
      // The timer died with the old process. A sent row with no re-check says so (2026-12-17 test report: it came back
      // as a plain "sent" with no note, contrary to "comes back STOPPED").
      if (r.verifyAt && r.rows.some(x => x.outcome === "sent" && !x.verify)) r.note = r.note || RECHECK_LOST;
      r.verifyAt = "";
    }
  }
  for (const m of s.moves) {
    if (m.running || m.verifying) Object.assign(m, { running: false, verifying: false, note: STOPPED });
    m.verifyAt = "";
  }
  for (const j of s.preJobs)
    if (j.phase === "uploading" || j.phase === "submitting") { j.note = STOPPED; j.phase = j.phase === "uploading" ? "failed" : "uploaded"; }
  return s;
}

/** This hub's state file for `day`: `<day>.json`, or `<day>@<operator>.json` when several operators share the folder. */
export const fqStateFile = (day: string, dir = FQ_STATE_DIR, op = OPERATOR) => path.join(dir, `${day}${op ? `@${op}` : ""}.json`);

export function saveFqState(s: Omit<FqState, "day" | "savedAt">, now = Date.now(), dir = FQ_STATE_DIR, op = OPERATOR): void {
  const day = localDay(now);
  fs.mkdirSync(dir, { recursive: true });
  const file = fqStateFile(day, dir, op), tmp = file + ".tmp";
  fs.writeFileSync(tmp, redactSecrets(JSON.stringify({ day, savedAt: new Date(now).toISOString(), ...s })));
  fs.renameSync(tmp, file);
}

/** Today's (or `day`'s) saved state; null = none saved. A corrupt file throws — never read as empty. */
export function loadFqState(day = localDay(), dir = FQ_STATE_DIR, op = OPERATOR): FqState | null {
  const file = fqStateFile(day, dir, op);
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, "utf8")) as FqState;
}

/** A corrupt day file is set aside (never overwritten — it is the record), so the queue can start empty. */
export function quarantineFqState(day = localDay(), dir = FQ_STATE_DIR, op = OPERATOR): void {
  const file = fqStateFile(day, dir, op);
  try { fs.renameSync(file, `${file}.corrupt-${Date.now()}`); } catch { /* already gone */ }
}

/**
 * The OTHER operators' saved states for `day` (read-only — only for 📒 Today's re-check column, so a send made
 * by a teammate shows their re-check instead of "not re-checked"). An unreadable file is named in `unread`.
 */
export function teamFqStates(day: string, dir = FQ_STATE_DIR, op = OPERATOR): { states: FqState[]; unread: string[] } {
  const own = path.basename(fqStateFile(day, dir, op));
  let names: string[] = [];
  try { names = fs.readdirSync(dir); } catch { return { states: [], unread: [] }; }
  const states: FqState[] = [], unread: string[] = [];
  for (const n of names.filter(n => (n === `${day}.json` || new RegExp(`^${day}@[a-z0-9-]+\\.json$`).test(n)) && n !== own).sort()) {
    try { states.push(JSON.parse(fs.readFileSync(path.join(dir, n), "utf8")) as FqState); } catch { unread.push(n); }
  }
  return { states, unread };
}

/** One view over several states (this hub's first): every run's rows, every move batch, every pre-onboarding job. */
export function mergeFqStates(day: string, states: (FqState | null)[]): FqState | null {
  const got = states.filter((x): x is FqState => !!x);
  if (got.length <= 1) return got[0] ?? null;
  const rows = got.flatMap(x => [...[...(x.runs ?? [])].reverse(), ...(x.run ? [x.run] : [])].flatMap(r => r.rows));
  return {
    day, savedAt: "",
    run: rows.length ? { id: "team", startedAt: "", running: false, verifying: false, verifyAt: "", rows, note: "" } : null,
    moves: got.flatMap(x => x.moves ?? []), preJobs: got.flatMap(x => x.preJobs ?? []),
  };
}

export type FqKind = "walk" | "webhooks" | "move" | "pre_onboarding" | "email";
export interface FqHistoryRow {
  at: string; adID: string; kind: FqKind; what: string;
  /** The latest re-check the saved state holds; "" = not re-checked (UNKNOWN, never a pass). */
  verify: string;
  /** The merchant's state / the dataset when it was sent (ledger, 2026-12-18). Absent = not recorded (UNKNOWN). */
  state?: string; dataset?: string;
}
export interface FqHistory { day: string; rows: FqHistoryRow[]; counts: Record<FqKind, number>; stateRead: boolean; rfmLedgerRead: boolean }

const lc = (s: string) => String(s ?? "").trim().toLowerCase();

/** The ledger action a sent row was recorded under — the key Done today joins its re-check on. */
export function fireLedgerAction(r: Pick<FireRow, "action" | "key">): string {
  if (r.action === "register_webhooks") return "webhooks";
  if (r.action in READINESS_LEDGER) return READINESS_LEDGER[r.action as keyof typeof READINESS_LEDGER];
  if (r.action === "refresh_chain" || r.action === "jsu_weekly") return `onboarding:${r.key}`;
  if (r.action in MANUAL_LEDGER) return MANUAL_LEDGER[r.action as keyof typeof MANUAL_LEDGER];
  return `onboarding:${r.key}`;
}

/** One list of what the Fix Queue (and the off-waitlist sender) wrote on `day`, newest first. */
export function fqDayHistory(day: string, ledger: LedgerEntry[], rfm: RfmLedger | null, state: FqState | null,
    chains: readonly Pick<Chain, "adID" | "approvedAt" | "fired" | "confirmed" | "failed" | "status" | "why">[] = []): FqHistory {
  // A step a CHAIN sent has no run row: its re-check is the chain's own (the latest chain approved before the send).
  const chainV = (adID: string, key: string, ts: string): string => {
    const c = chains.filter(x => lc(x.adID) === lc(adID) && x.approvedAt <= ts && x.fired.includes(key))
      .sort((a, b) => b.approvedAt.localeCompare(a.approvedAt))[0];
    return c ? chainSendVerdict(c, key) : "";
  };
  const rows: FqHistoryRow[] = [];
  // Latest verify per (adID, action) from the saved state.
  const walkV = new Map<string, string>();
  // Every run of the day, oldest first, so the newest re-check of a (merchant, action) wins.
  const allRuns = [...[...(state?.runs ?? [])].reverse(), ...(state?.run ? [state.run] : [])];
  for (const r of allRuns.flatMap(x => x.rows))
    if (r.outcome === "sent")
      walkV.set(`${lc(r.adID)}|${fireLedgerAction(r)}`,
        r.verify ? `${r.verify.verdict.replace(/_/g, " ").toUpperCase()} — ${r.verify.why}` : "");
  const moveV = new Map<string, string>();
  for (const m of [...(state?.moves ?? [])].reverse())   // oldest first, so the newest batch wins
    for (const r of m.rows)
      if (r.outcome === "sent")
        moveV.set(`${lc(r.adID)}|status:${r.target}`, r.verify ? `${r.verify.verdict.replace(/_/g, " ").toUpperCase()}${r.verify.state ? ` — now ${r.verify.state}` : ""}` : "");
  const preV = new Map<string, string>();
  for (const j of [...(state?.preJobs ?? [])].reverse())
    for (const r of j.rows)
      if (r.included && j.phase === "submitted")
        preV.set(lc(r.adID), `job ${j.jobId || "(id unknown)"}${j.jobStatus ? ` · ${j.jobStatus}` : ""}${r.result ? " · result in" : j.resultsAt ? " · PENDING" : ""}`);

  for (const e of ledger) {
    if (e.tool !== "fix-queue" || localDay(e.ts) !== day) continue;
    const k = `${lc(e.adID)}|${e.action}`;
    if (e.action.startsWith("onboarding:")) rows.push({ ...(e.state ? { state: e.state } : {}), ...(e.dataset ? { dataset: e.dataset } : {}), at: e.ts, adID: e.adID, kind: "walk", what: `Retrigger ${e.action.slice(11)}`, verify: walkV.get(k) || chainV(e.adID, e.action.slice(11), e.ts) });
    else if (e.action === "webhooks") rows.push({ ...(e.state ? { state: e.state } : {}), ...(e.dataset ? { dataset: e.dataset } : {}), at: e.ts, adID: e.adID, kind: "webhooks", what: "Register webhooks", verify: walkV.get(k) ?? "" });
    else if (e.action.startsWith("status:")) rows.push({ ...(e.state ? { state: e.state } : {}), ...(e.dataset ? { dataset: e.dataset } : {}), at: e.ts, adID: e.adID, kind: "move", what: `Status → ${e.action.slice(7)}`, verify: moveV.get(k) ?? "" });
    else if (e.action === "brandvoice") rows.push({ ...(e.state ? { state: e.state } : {}), ...(e.dataset ? { dataset: e.dataset } : {}), at: e.ts, adID: e.adID, kind: "walk", what: "Retrigger Brand Voice (Readiness)", verify: walkV.get(k) ?? "" });
    else if (e.action === "safety") rows.push({ ...(e.state ? { state: e.state } : {}), ...(e.dataset ? { dataset: e.dataset } : {}), at: e.ts, adID: e.adID, kind: "walk", what: "Safety check re-run", verify: walkV.get(k) ?? "" });
    else if (e.action === "test_trigger") rows.push({ ...(e.state ? { state: e.state } : {}), ...(e.dataset ? { dataset: e.dataset } : {}), at: e.ts, adID: e.adID, kind: "walk", what: "Trigger the tests", verify: walkV.get(k) ?? "" });
    else if (e.action === "pre_onboarding_check") rows.push({ ...(e.state ? { state: e.state } : {}), ...(e.dataset ? { dataset: e.dataset } : {}), at: e.ts, adID: e.adID, kind: "pre_onboarding", what: "Pre-onboarding check submitted", verify: preV.get(lc(e.adID)) ?? "" });
  }
  for (const [adID, e] of Object.entries(rfm ?? {})) {
    if (localDay(e.at) !== day) continue;
    rows.push({ at: e.at, adID, kind: "email", what: `Off-waitlist email · started from: ${rfmSourceLabel(e.source)}`,
      verify: e.outcome === "SENT" ? `SENT — Analytics confirmed${e.project ? ` (project ${e.project})` : ""}` : "UNKNOWN — may have gone out; check Analytics" });
  }
  rows.sort((a, b) => b.at.localeCompare(a.at) || a.adID.localeCompare(b.adID));
  const counts = { walk: 0, webhooks: 0, move: 0, pre_onboarding: 0, email: 0 } as Record<FqKind, number>;
  for (const r of rows) counts[r.kind]++;
  return { day, rows, counts, stateRead: state !== null, rfmLedgerRead: rfm !== null };
}

/**
 * Today resets at MIDNIGHT (2026-12-17, ops: "each card should reset daily — not carry over last day's data").
 * What survives the day change: only work still IN FLIGHT (a send / re-check running, a pre-onboarding upload or
 * submit mid-call) — it finishes and is cleared by the next check. Everything finished is yesterday's and is kept
 * only in yesterday's day file (📒 Today ?day=). Active chains END (re-approve today): a chain never carries
 * yesterday's approval into a new day.
 */
export interface DayRollInput<R, M, P, C> {
  run: R | null; runs: R[]; moves: M[]; preJobs: P[]; chains: C[];
  runBusy: (r: R) => boolean; moveBusy: (m: M) => boolean; preBusy: (p: P) => boolean; chainActive: (c: C) => boolean;
}
export function rollDay<R, M, P, C>(i: DayRollInput<R, M, P, C>):
    { run: R | null; runs: R[]; moves: M[]; preJobs: P[]; chainsEnded: C[]; carried: number } {
  const run = i.run && i.runBusy(i.run) ? i.run : null;
  const moves = i.moves.filter(i.moveBusy);
  const preJobs = i.preJobs.filter(i.preBusy);
  return { run, runs: [], moves, preJobs, chainsEnded: i.chains.filter(i.chainActive),
           carried: (run ? 1 : 0) + moves.length + preJobs.length };
}
/** The loaded pull is from another local day ⇒ it no longer drives Today. "" = today's (or nothing loaded). */
/**
 * The saved step chains a starting hub may show (2026-12-18, ops: yesterday's 29 stopped chains were on Today's
 * Failed column after a restart past midnight — the midnight tick only runs while the hub is up). Only chains
 * approved TODAY (`day`, Date#toDateString) are kept; an older one still active is returned to be logged as
 * stopped; an older finished one is just dropped (its record stays in the chain log). A chain with no `day` is old.
 */
export function chainsForToday<C extends { day?: string }>(chains: readonly C[], chainActive: (c: C) => boolean, now = Date.now()): { keep: C[]; endedActive: C[]; dropped: number } {
  const today = new Date(now).toDateString();
  const keep: C[] = [], endedActive: C[] = [];
  let dropped = 0;
  for (const c of chains) {
    if (c.day === today) keep.push(c);
    else { dropped++; if (chainActive(c)) endedActive.push(c); }
  }
  return { keep, endedActive, dropped };
}

export function staleLoadedDay(loadedAt: number, now = Date.now()): string {
  if (!loadedAt) return "";
  const d = localDay(loadedAt);
  return d === localDay(now) ? "" : d;
}
