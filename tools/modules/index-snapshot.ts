/**
 * tools/modules/index-snapshot.ts
 *
 * Same-day Index vs Index_EOD roster diff — the MCP daily "calculate" method.
 *
 * On every live MerchantPortal pull we snapshot the FULL extract roster (AdID →
 * EnrichmentStage2Status). The day's FIRST snapshot is the `Index` (start of day);
 * the LATEST snapshot is `Index_EOD` (end of day). Metrics are computed by diffing
 * those two — NOT against the immediately previous run:
 *
 *   Status Changed   — AdID in both, EnrichmentStage2Status differs
 *   Upgraded to BA    — AdID in Index but MISSING from Index_EOD (left MCP scope)
 *   Today Manually Resolved = Status Changed + Upgraded to BA
 *   Unchanged        — AdID in both, identical status
 *   Only in Index_EOD — AdID in Index_EOD but not in Index
 *
 * Storage: tools/data/index-snapshots/<YYYY-MM-DD>-{SOD,EOD}.json
 *   { ts: "YYYY-MM-DDThh:mm:ss", rows: { [adID]: status } }
 *
 * ── What else lives here (it grew) ───────────────────────────────────────────────
 * Besides the SOD/EOD roster this module owns every day-over-day file the MCP tab reads:
 *   <day>-seen.json      — every in-scope adID seen in ANY run today (BA-upgrade count)
 *   <day>-newsince.json  — monotonic "new missing/failed since yesterday" set
 *   RosterSnap.issues    — adID → daily-triage worstBlocker signature (the TODAY baseline, §7c)
 *   RosterSnap.unsafe    — the Real Unsafe adIDs (§7e NEW / GONE)
 *   RosterSnap.readStates / carriedFrom — split-run roster merge (§2d "1 + 2 MERGE")
 * and the readers on top: computeDailyDiff (SOD → latest), computeOvernightDiff
 * (yesterday EOD → today SOD), computeStateCompare, dailyTrend, findIssueBaseline,
 * issueHistoryDays, unsafeDelta.
 *
 * Callers: `mcp-validation.ts` (hub MCP tab, SSE ns "mcp": snapshots after every live
 * index run, serves /mcp/daily-diff and the trend), `daily-triage.ts` (baseline + age).
 * Imports only `isoNow` (local-time timestamps) from shared.ts. Per-population folders via
 * `withSnapshotNs` (§7f). Vocabulary: adID = advertiser ID (merchant key); "roster" =
 * adID → EnrichmentStage2Status for the MCP-experience pull; "BA" = Shopping Agent, the
 * other experience a merchant graduates to when it leaves MCP.
 *
 * Reading order: RosterSnap → snapshotIndexRoster (the writer) → computeDailyDiff →
 * the issue-baseline helpers (readIssueSnapshot / findIssueBaseline / issueHistoryDays).
 */

import * as fs   from "fs";
import * as path from "path";
import { isoNow, DATA_DIR } from "./shared";

/** tools/data/index-snapshots/ — the MCP daily pull's folder; other populations nest under it. */
const ROOT = path.join(DATA_DIR, "index-snapshots");

// ── Per-POPULATION snapshot namespace (2026-10-23, ops) ─────────────────────────
// The MCP daily pull owns the root folder, unchanged. A dataset that keeps its OWN
// day-over-day baseline (LiveDataset.baseline === "own" — All Processing / Merchant Testing,
// All Waitlisted) reads and writes `index-snapshots/<ns>/` instead, so its diff is always
// against ITS OWN yesterday and never against a different population (Domain Rule 7c:
// a baseline about another population is no baseline). Every function here is synchronous,
// so `withSnapshotNs` cannot interleave with another caller.
/** Module-level current namespace ("" = MCP root). Only changed inside withSnapshotNs. */
let NS = "";
/** A namespace is a dataset key: lower-case letters, digits, "_" — blocks "../" path escapes. */
const NS_RE = /^[a-z0-9_]+$/;
/**
 * Run `fn` against the snapshot folder of population `ns` ("" = the MCP root).
 * Restores the previous namespace in `finally`, so nesting and throws are safe. `fn` must be
 * synchronous — an async fn would return before its file I/O and run in the wrong folder.
 * Throws on a namespace that fails NS_RE.
 */
export function withSnapshotNs<T>(ns: string, fn: () => T): T {
  if (ns && !NS_RE.test(ns)) throw new Error(`Invalid snapshot namespace "${ns}"`);
  const prev = NS; NS = ns;
  try { return fn(); } finally { NS = prev; }
}
/** The folder every reader/writer below uses, resolved at call time from NS. */
const dir = (): string => NS ? path.join(ROOT, NS) : ROOT;

/** adID → one string value. Used for EnrichmentStage2Status, states, and signatures alike. */
export type Roster = Record<string, string>;   // adID → EnrichmentStage2Status
/** One SOD or EOD snapshot file. Optional fields were added over time: ABSENT ≠ empty. */
export interface RosterSnap {
  /** Local-offset ISO (shared isoNow) of the write. */
  ts:      string;
  rows:    Roster;             // adID → EnrichmentStage2Status
  states?: Roster;             // adID → merchant Status (Shipped/Flighting/…) — present since 2026-07-15
  /** adID → worst-blocker signature — present since 2026-09-24. ABSENT ≠ empty: an older
   *  snapshot has no key at all, and that is UNKNOWN, not "nobody was blocked". */
  issues?: Roster;
  /**
   * The merchant states whose rows + issues were actually READ today — present only when a
   * lighter split run wrote (part of) the snapshot (2026-10-14). ABSENT = the full MCP pull
   * read every state. Every other row was carried from `carriedFrom` and is not a reading.
   */
  readStates?: string[];
  /** ts of the snapshot the un-read rows were carried from. */
  carriedFrom?: string;
  /**
   * The REAL unsafe list (`realUnsafeRows` — Unsafe, no ATS override, not in Blocked on
   * Safety) as adIDs — present since 2026-10-23. ABSENT ≠ empty, exactly like `issues`.
   */
  unsafe?: string[];
}

/** Path of one day's SOD (first run) or EOD (latest run) snapshot in the current namespace. */
const snapPath = (day: string, which: "SOD" | "EOD") => path.join(dir(), `${day}-${which}.json`);

/** YYYY-MM-DD for the day before `day` (local calendar, DST-safe via setDate). */
function prevDay(day: string): string {
  const d = new Date(`${day}T00:00:00`);
  d.setDate(d.getDate() - 1);
  return isoNow(d).slice(0, 10);
}

/**
 * "Missing / failed enrichment" — EnrichmentStage2Status values that represent a
 * merchant needing manual work. `NotStarted` = enrichment not attempted (missing /
 * portal "Skipped"); `Failed` = enrichment errored. Empty = not enrolled in stage-2
 * (out of scope) — NOT a problem. Override the set with CASE_LOG_PROBLEM_STATUSES
 * (comma-separated) if the taxonomy changes.
 */
/**
 * Synthetic roster status for an in-scope store whose ProductIngestion FAILED. Such
 * stores carry an EMPTY EnrichmentStage2Status (enrichment never ran without a
 * catalog), so `inIndex()` would otherwise drop them and they'd be invisible to the
 * backlog. The Product Index run overlays this status onto the roster before
 * snapshotting so the ~130 ingestion-blocked stores are counted as active problems.
 */
export const INGESTION_BLOCKED_STATUS = "IngestionBlocked";

/**
 * Synthetic roster status for an in-scope store that is CLIENT-BLOCKED — its
 * ProductIngestion failed on a credential error only the merchant can fix by
 * re-authorizing (re-OAuth) their store (e.g. "WooCommerce credentials not found").
 * We cannot resolve it from our side, so it is DELIBERATELY excluded from the PROBLEM
 * set below: it never counts toward Missing/Failed, New Since Yesterday, or the case
 * backlog. It IS a non-empty status, so the store stays in the roster (tracked, not a
 * BA-graduation) and can flip back to an active problem if the client re-oauths.
 */
export const CLIENT_BLOCKED_STATUS = "ClientBlocked";

/**
 * Synthetic roster status for a merchant EXCLUDED by platform (WordPress, 2026-10-26, ops).
 * Kept in the roster (non-empty) so it never reads as an upgrade to BA, and skipped by the
 * problem diff on BOTH sides — its enrichment is not read, so "cleared" or "new" would be a
 * verdict on a signal nobody looked at (Domain Rule 0).
 */
export const PLATFORM_EXCLUDED_STATUS = "PlatformExcluded";

// The "Missing / failed enrichment" doc block that sits ABOVE INGESTION_BLOCKED_STATUS
// (it got separated from its constant) describes this PROBLEM set. Note ClientBlocked and
// PlatformExcluded are deliberately NOT in it. Matching is exact and case-sensitive.
const PROBLEM = new Set(
  (process.env.CASE_LOG_PROBLEM_STATUSES || "NotStarted,Failed,IngestionBlocked")
    .split(",").map(s => s.trim()).filter(Boolean),
);
/** Is this roster status one that needs manual work (ignores the merchant's state)? */
const isProblem = (s: string): boolean => PROBLEM.has(s);

/**
 * Merchant states in which enrichment is EXPECTED to have run — i.e. the merchant has
 * gone live. Per the onboarding flow, EnrichmentStage2 only triggers once a merchant
 * ships (they set their own rollout %; at 0% they simply have not shipped and we must
 * NOT set it for them). So a missing/failed enrichment status is only an actionable
 * PROBLEM for a Shipped/Flighting merchant — for anyone else it is expected, not a
 * problem. Override with CASE_LOG_LIVE_STATES (comma-separated) if the taxonomy shifts.
 */
const LIVE_STATES = new Set(
  (process.env.CASE_LOG_LIVE_STATES || "shipped,flighting")
    .split(",").map(s => s.trim().toLowerCase().replace(/[\s_-]/g, "")).filter(Boolean),
);
/** Is this portal state Shipped / Flighting (normalised: case, spaces, "_" and "-" ignored)? */
const isLiveState = (state: string): boolean =>
  LIVE_STATES.has(String(state ?? "").toLowerCase().replace(/[\s_-]/g, ""));

/**
 * The scoped problem test: a status counts as a problem only when it is a problem
 * status AND (when merchant states are known for this snapshot) the merchant is live
 * (Shipped/Flighting). Snapshots written before states were captured pass `scoped:false`
 * and fall back to the unscoped status-only rule so historical diffs are unaffected.
 */
const problemIn = (status: string, state: string | undefined, scoped: boolean): boolean =>
  isProblem(status) && (!scoped || isLiveState(state ?? ""));

/**
 * The "Index" is only merchants actually IN enrichment stage 2 — i.e. with a
 * non-empty EnrichmentStage2Status. Brands with an empty status are in the MCP
 * experience but not enrolled in enrichment (out of scope), and must NOT count as
 * BA upgrades when they churn out of the pull. All diffs run on this filtered view.
 */
function inIndex(rows: Roster): Roster {
  const out: Roster = {};
  // Strictly "" is dropped; a synthetic status (IngestionBlocked / ClientBlocked /
  // PlatformExcluded) is non-empty and so is kept — that is why those statuses exist.
  for (const k in rows) if (rows[k] !== "") out[k] = rows[k];
  return out;
}

/** Missing/failed-enrichment counts between a baseline roster and a later one. */
export interface ProblemDelta {
  problemsFrom:        number;   // missing/failed at the baseline
  problemsTo:          number;   // missing/failed now
  newProblems:         number;   // became missing/failed since baseline
  clearedProblems:     number;   // were missing/failed, now resolved or gone
  newProblemBreakdown: { status: string; count: number }[];
  newProblemIds:       string[];
}

/**
 * Missing/failed enrichment delta between two in-scope rosters (baseline → now).
 * Shared by the same-day diff (SOD → latest) and the overnight diff (yesterday-EOD
 * → today-SOD) so both windows report identical semantics. `stF`/`stT` are the
 * per-snapshot merchant-state maps (adID → Status); when present, "problem" is scoped
 * to live (Shipped/Flighting) merchants only — see problemIn / isLiveState.
 */
function problemDelta(F: Roster, T: Roster, stF?: Roster, stT?: Roster): ProblemDelta {
  // Scoped = this side carries a state map, so "problem" means problem AND live.
  const scF = !!stF, scT = !!stT;
  const pF = (ad: string) => problemIn(F[ad], stF?.[ad], scF);
  const pT = (ad: string) => problemIn(T[ad], stT?.[ad], scT);
  let problemsFrom = 0, problemsTo = 0, newProblems = 0, clearedProblems = 0;
  // status → count of new problems, for the breakdown chips.
  const nb = new Map<string, number>();
  const ids: string[] = [];
  /** Count one new problem; the id list is capped at 500 to keep the payload small. */
  const flag = (ad: string, st: string) => {
    newProblems++; nb.set(st, (nb.get(st) || 0) + 1);
    if (ids.length < 500) ids.push(ad);
  };
  // A platform-excluded merchant on EITHER side is skipped entirely (its signal was not read).
  const excl = (ad: string) => F[ad] === PLATFORM_EXCLUDED_STATUS || T[ad] === PLATFORM_EXCLUDED_STATUS;
  // Baseline side: count problems, and problems that left the roster (cleared by leaving).
  for (const ad in F) {
    if (excl(ad)) continue;
    if (pF(ad)) problemsFrom++;
    // "Cleared" = a problem that resolved by ANY means: it either left scope
    // (graduated — also counted as a BA upgrade; the overlap is intentional) or was
    // fixed in place (below). In this pipeline problems almost always resolve by
    // leaving, so without this line Cleared would sit at ~0.
    if (!(ad in T) && pF(ad)) clearedProblems++;   // resolved by leaving scope
  }
  // Current side: count problems, flag new ones, and count in-place clears.
  for (const ad in T) {
    if (excl(ad)) continue;
    const t = T[ad];
    if (pT(ad)) problemsTo++;
    if (!(ad in F)) { if (pT(ad)) flag(ad, t); }        // new AdID, already a problem
    else {
      if (pT(ad) && !pF(ad)) flag(ad, t);               // became a problem
      else if (!pT(ad) && pF(ad)) clearedProblems++;    // fixed in place (or left live scope)
    }
  }
  return {
    problemsFrom, problemsTo, newProblems, clearedProblems,
    newProblemBreakdown: [...nb.entries()].map(([status, count]) => ({ status, count })).sort((a, b) => b.count - a.count),
    newProblemIds: ids,
  };
}

// Parsed snapshots, keyed by path and invalidated on mtime + size (2026-10-23). The
// triage's `issueHistoryDays` walks back up to 30 EODs PER carried merchant — uncached
// that was ~1.5k merchants × 5 days × a 0.4 MB JSON.parse on the event loop, which froze
// the hub (every route, the run's own progress events) for minutes. Callers only read a
// snapshot; none may mutate what this returns.
const snapCache = new Map<string, { mtimeMs: number; size: number; snap: RosterSnap | null }>();

/**
 * Read one SOD/EOD snapshot (cached). `null` = no file, or a file that will not parse —
 * the two are not distinguished here; callers treat both as "no snapshot that day".
 * The returned object is shared with the cache: never mutate it.
 */
function readSnap(day: string, which: "SOD" | "EOD"): RosterSnap | null {
  const p = snapPath(day, which);
  let st: fs.Stats;
  // No file: drop any stale cache entry and answer null.
  try { st = fs.statSync(p); } catch { snapCache.delete(p); return null; }
  // Cache hit only when both mtime and size match (cheap invalidation on rewrite).
  const hit = snapCache.get(p);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.snap;
  let snap: RosterSnap | null;
  try { snap = JSON.parse(fs.readFileSync(p, "utf8")) as RosterSnap; }
  catch { snap = null; }
  snapCache.set(p, { mtimeMs: st.mtimeMs, size: st.size, snap });
  return snap;
}

// ── Cumulative "new since yesterday's last run" set (monotonic per day) ─────────
// Comparing against the LIVE current pull makes newProblems jitter downward: pull
// noise + enrichment progress drop AdIDs out of the current snapshot. Instead we
// accumulate the DISTINCT AdIDs that have appeared missing/failed at any pull today
// (vs the fixed yesterday baseline). It only ever grows through the day, so
// re-running never lowers it; the per-day filename resets it automatically.

/** <day>-newsince.json: the baseline day it was measured from + adID → first-seen status. */
interface NewSinceFile { fromDay: string; ids: Record<string, string>; }   // adID → first-seen status
const newSincePath = (day: string) => path.join(dir(), `${day}-newsince.json`);

/** The day's accumulated new-problem set; `null` = none yet (or unparseable). */
function readNewSince(day: string): NewSinceFile | null {
  const p = newSincePath(day);
  if (!fs.existsSync(p)) return null;
  try { return JSON.parse(fs.readFileSync(p, "utf8")) as NewSinceFile; }
  catch { return null; }
}

/** Union today's just-pulled new problems into the persisted daily set. State maps
 * (adID → Status) scope "problem" to live merchants; absent → unscoped fallback. */
function accumulateNewSince(
  day: string, fromDay: string, base: Roster, cur: Roster,
  baseStates?: Roster, curStates?: Roster,
): void {
  const scB = !!baseStates, scC = !!curStates;
  let acc = readNewSince(day);
  if (!acc || acc.fromDay !== fromDay) acc = { fromDay, ids: {} };   // reset if baseline day changed
  // Add every adID that is a problem now, was not one at the baseline, and is not yet
  // recorded. Never removes an entry — monotonic by design.
  for (const ad in cur) {
    if (problemIn(cur[ad], curStates?.[ad], scC)
        && (!(ad in base) || !problemIn(base[ad], baseStates?.[ad], scB))
        && !(ad in acc.ids)) {
      acc.ids[ad] = cur[ad];   // record the status it first appeared as
    }
  }
  fs.writeFileSync(newSincePath(day), JSON.stringify(acc));
}

// ── Cumulative "seen today" union (monotonic per day) ──────────────────────────
// Every IN-SCOPE AdID observed in ANY run today, mapped to its LAST-seen status.
// baUpgrade (BA graduations) = seen-today − latest run, so a merchant that appeared
// in run 2 and was gone by run 3 is still counted — SOD→latest alone would miss it
// (it was never in SOD). Grows through the day; resets next day via the filename.
/** <day>-seen.json — `states` absent in files written before the Shipped-only dashboard. */
interface SeenFile { rows: Roster; states?: Roster; }
const seenPath = (day: string) => path.join(dir(), `${day}-seen.json`);

/** adID → last-seen EnrichmentStage2Status for every in-scope adID seen today; {} = none / unreadable. */
export function readSeen(day: string): Roster {
  const p = seenPath(day);
  if (!fs.existsSync(p)) return {};
  try { return (JSON.parse(fs.readFileSync(p, "utf8")) as SeenFile).rows ?? {}; }
  catch { return {}; }
}

/**
 * adID → LAST-seen merchant Status for every in-scope adID observed today.
 *
 * Written since the Shipped-only dashboard: a merchant that appeared mid-day and left
 * before the latest run is only in `seen`, so without its state we cannot tell whether
 * the departure was a SHIPPED merchant upgrading to BA. Seen files written before this
 * carry no `states` — callers must treat an absent entry as UNKNOWN, never as "not
 * Shipped", or a Shipped-scoped count silently under-reports.
 */
export function readSeenStates(day: string): Roster {
  const p = seenPath(day);
  if (!fs.existsSync(p)) return {};
  try { return (JSON.parse(fs.readFileSync(p, "utf8")) as SeenFile).states ?? {}; }
  catch { return {}; }
}

/** Union today's in-scope roster into the persisted seen set (adID → latest status). */
function accumulateSeen(day: string, cur: Roster, curStates: Roster = {}): void {
  let seen: Roster, seenStates: Roster;
  if (fs.existsSync(seenPath(day))) {
    seen = readSeen(day); seenStates = readSeenStates(day);
  } else {
    // First accumulation of the day — seed from SOD so the morning roster is captured
    // even when this feature (or the hub) starts mid-day. Without this, merchants that
    // appeared at SOD and departed before the first accumulation would be missed.
    const sod = readSnap(day, "SOD");
    seen = sod ? inIndex(sod.rows) : {};
    seenStates = sod?.states ? { ...sod.states } : {};
  }
  for (const ad in cur) seen[ad] = cur[ad];   // record / refresh to latest status
  // A blank / missing state today never erases a state recorded earlier.
  for (const ad in cur) { const st = curStates[ad]; if (st) seenStates[ad] = st; }
  fs.writeFileSync(seenPath(day), JSON.stringify({ rows: seen, states: seenStates }));
}

/** What a snapshot write did: the day, whether it also created the day's SOD, and the roster size. */
export interface SnapshotResult { day: string; sodWritten: boolean; count: number; }

// ── Blocker signatures: the baseline the daily triage diffs against ───────────
//
// `rows`/`states` answer "what was this merchant's enrichment status / lifecycle state",
// which cannot tell a NEW blocker from one carried for a week. `issues` is one compact
// signature per merchant (see `daily-triage.worstBlocker`) and it is what makes
// "new today" a fact rather than an impression.
//
// OPTIONAL, exactly like `states` was: a snapshot written before this field existed has no
// `issues` key, and `readIssueSnapshot` answers `undefined` for it rather than `{}`. An
// absent baseline is UNKNOWN — never an empty one, which would read as "yesterday nothing
// was broken" and turn the whole fleet into today's intake.

/**
 * A day's blocker signatures, or `undefined` when that day has none to read.
 * Reads that day's EOD (= its LAST run) in the current namespace. `undefined` covers no
 * file, an unparseable file, and an older file with no `issues` key; `{}` is impossible
 * from the writer (an empty map is not written — see snapshotIndexRoster).
 */
export function readIssueSnapshot(day: string): Roster | undefined {
  const snap = readSnap(day, "EOD");
  if (!snap || !snap.issues) return undefined;
  return snap.issues;
}

/**
 * How many consecutive calendar days with NO run at all (a weekend, a holiday) the triage
 * baseline may step back over (2026-12-07, ops: Monday read UNKNOWN because nobody ran on
 * Sat/Sun). Beyond it there is no baseline — UNKNOWN, never a stale one passed off as fresh.
 */
export const TRIAGE_BASELINE_MAX_GAP_DAYS = Number(process.env.TRIAGE_BASELINE_MAX_GAP_DAYS) > 0
  ? Number(process.env.TRIAGE_BASELINE_MAX_GAP_DAYS) : 10;

/**
 * The triage baseline: the most recent EARLIER day whose last run recorded blocker
 * signatures — yesterday when there was a run, else the last run-day before a weekend /
 * holiday gap of at most `maxGap` days. Still the last run of a PREVIOUS day, never an
 * earlier run of today (the morning's intake must not shrink to 0 by lunchtime).
 * `undefined` ⇒ no baseline. `read` is injectable so the triage's test deps stay the seam.
 */
export function findIssueBaseline(
  today: string, read: (day: string) => Roster | undefined = readIssueSnapshot,
  maxGap = TRIAGE_BASELINE_MAX_GAP_DAYS,
): { day: string; issues: Roster; gapDays: number } | undefined {
  let day = today;
  // Checks up to maxGap + 1 earlier days (gap 0 = yesterday). A day whose EOD exists but
  // predates the `issues` field also reads undefined and is stepped over like a run-less day.
  for (let gap = 0; gap <= maxGap; gap++) {
    day = prevDay(day);
    const issues = read(day);
    if (issues !== undefined) return { day, issues, gapDays: gap };
  }
  return undefined;
}

/**
 * How many consecutive RUN-days back this merchant has carried this exact signature.
 * A day with NO run at all (no EOD file — a weekend, a holiday) is skipped, not counted:
 * nobody looked, so it neither extends nor breaks the chain. A day that DID run and did not
 * see this signature — or did not read this merchant — breaks it. More than
 * `TRIAGE_BASELINE_MAX_GAP_DAYS` run-less days in a row break it too.
 *
 * @returns `days` = run-days counted; `capped` = the walk hit `maxBack` calendar days
 *          without breaking, so the caller prints "≥N d". Uses the cached readSnap — this
 *          is called once per carried merchant, which is why that cache exists.
 */
export function issueHistoryDays(
  adID: string, signature: string, today: string, maxBack = ISSUE_HISTORY_MAX_DAYS,
): { days: number; capped: boolean } {
  let days = 0, day = today, gap = 0;
  // maxBack counts CALENDAR days walked (run-less days included), not run-days.
  for (let i = 0; i < maxBack; i++) {
    day = prevDay(day);
    const snap = readSnap(day, "EOD");
    // No run that day: skip it, but too many in a row ends the chain.
    if (!snap) {
      if (++gap > TRIAGE_BASELINE_MAX_GAP_DAYS) return { days, capped: false };
      continue;
    }
    gap = 0;
    // A run-day without the same signature (or an older file with no `issues`) breaks it.
    if (!snap.issues || snap.issues[adID] !== signature) return { days, capped: false };
    // A row CARRIED by a split run is not a reading — that day nobody looked at it.
    if (!wasRead(snap, adID)) return { days, capped: false };
    days++;
  }
  return { days, capped: true };
}

/** Same normalisation as retrigger-policy's norm (case, spaces, "_" and "-" ignored). */
const normState = (s: string): string => String(s ?? "").toLowerCase().replace(/[\s_-]/g, "");

/** Was this merchant's row READ for this snapshot, or carried? (Full pull ⇒ always read.) */
// Per-snapshot memo of its normalised readStates set (WeakMap: freed with the cached snap).
const readStateSets = new WeakMap<RosterSnap, Set<string>>();
/**
 * True when `adID`'s state on that snapshot is one of the states READ that day. A merchant
 * with no recorded state ("") is never in a read state ⇒ treated as carried (not a reading).
 */
function wasRead(snap: RosterSnap, adID: string): boolean {
  // No readStates = the full MCP pull wrote it = every row was read.
  if (!snap.readStates) return true;
  let read = readStateSets.get(snap);
  if (!read) { read = new Set(snap.readStates.map(normState)); readStateSets.set(snap, read); }
  return read.has(normState(snap.states?.[adID] ?? ""));
}

/**
 * The adIDs a day's last run READ (2026-12-28): every roster row but a carved-out one (PlatformExcluded - an excluded
 * platform, or a state left to another pull) and, on a merged roster, a carried one. undefined = no EOD that day.
 * Triage diffs only these against today: the MCP pull that read Shipped / Flighting / Ready for Merchant on Dec 23 read
 * every MCP state on Dec 28, and the 167 blockers of the newly read states came out NEW.
 */
export function baselineReadIds(day: string): Set<string> | undefined {
  const s = readSnap(day, "EOD");
  if (!s) return undefined;
  const out = new Set<string>();
  for (const ad in s.rows) if (s.rows[ad] !== PLATFORM_EXCLUDED_STATUS && wasRead(s, ad)) out.add(ad);
  return out;
}

/** A day's REAL unsafe adIDs from its EOD — `undefined` when no snapshot / an older one. */
export function readUnsafeSnapshot(day: string): string[] | undefined {
  return readSnap(day, "EOD")?.unsafe;
}

/**
 * Today's real-unsafe list against the LAST earlier EOD that recorded one (`findPrevEodDay`
 * — the same "last day" the overnight diff uses). No baseline ⇒ `baselineDay: null` and
 * NEW / GONE are UNKNOWN (null), never 0.
 */
export function unsafeDelta(today: string[], day: string = isoNow().slice(0, 10)): {
  baselineDay: string | null; newIds: string[] | null; goneIds: string[] | null; carried: number | null;
} {
  // Note: findPrevEodDay picks the last earlier EOD of ANY kind; if that EOD predates the
  // `unsafe` field the answer is UNKNOWN even if an older day had one (no further walk back).
  const fromDay = findPrevEodDay(day);
  const base = fromDay ? readUnsafeSnapshot(fromDay) : undefined;
  if (!fromDay || !base) return { baselineDay: null, newIds: null, goneIds: null, carried: null };
  const b = new Set(base), t = new Set(today);
  return {
    baselineDay: fromDay,
    newIds:  today.filter(a => !b.has(a)),
    goneIds: base.filter(a => !t.has(a)),
    carried: today.filter(a => b.has(a)).length,
  };
}

/** A day's roster adIDs (in the index) from its EOD, or `undefined` when there is none — the Weekly report's MCP list. */
export function eodRosterIds(day: string): string[] | undefined {
  const s = readSnap(day, "EOD");
  return s ? Object.keys(inIndex(s.rows)) : undefined;
}
/** The last day BEFORE `day` with an EOD (no gap cap), or null. */
export function lastEodDayBefore(day: string): string | null { return findPrevEodDay(day); }

/** A day's merchant states (adID → Status) from its EOD, or `undefined` when unreadable. */
export function readEodStates(day: string): Roster | undefined {
  return readSnap(day, "EOD")?.states;
}

/** How far back `issueHistoryDays` will walk before answering "≥N days". */
export const ISSUE_HISTORY_MAX_DAYS = Number(process.env.TRIAGE_HISTORY_MAX_DAYS) > 0
  ? Number(process.env.TRIAGE_HISTORY_MAX_DAYS) : 30;

/**
 * Persist this pull's roster. Writes the SOD file once (first pull of the day),
 * and overwrites the EOD file on every pull so it always holds the latest extract.
 *
 * `issues` (adID → blocker signature) rides along when the caller has run the index; an
 * empty map is NOT written, because an empty `issues` key and an absent one must stay
 * distinguishable — see `readIssueSnapshot`.
 */
export function snapshotIndexRoster(
  rows: Roster, states: Roster = {}, now: Date = new Date(), issues: Roster = {},
  meta: { readStates?: string[]; carriedFrom?: string; unsafe?: string[] } = {},
): SnapshotResult {
  fs.mkdirSync(dir(), { recursive: true });
  // The local calendar day of `now` names the files.
  const day  = isoNow(now).slice(0, 10);
  const snap: RosterSnap = { ts: isoNow(now), rows, states };
  // Caution: an index run that found NOBODY blocked also passes an empty map, so it is
  // indistinguishable on disk from "issues not computed" — the next day reads UNKNOWN.
  if (Object.keys(issues).length > 0) snap.issues = issues;
  // An EMPTY list is written: it is a reading ("nobody real-unsafe"), unlike absent.
  if (meta.unsafe) snap.unsafe = meta.unsafe;
  if (meta.readStates) {
    snap.readStates = meta.readStates;
    if (meta.carriedFrom) snap.carriedFrom = meta.carriedFrom;
  }

  // SOD is written once per day (first run); EOD is overwritten every run (latest run).
  const sodP = snapPath(day, "SOD");
  const sodWritten = !fs.existsSync(sodP);
  if (sodWritten) fs.writeFileSync(sodP, JSON.stringify(snap));
  fs.writeFileSync(snapPath(day, "EOD"), JSON.stringify(snap));

  // Accumulate "new missing/failed since yesterday's last run" so the count is
  // monotonic across re-runs (never drops on pull noise / resolved items).
  try {
    const fromDay = findPrevEodDay(day);
    const base = fromDay ? readSnap(fromDay, "EOD") : null;
    if (fromDay && base) accumulateNewSince(day, fromDay, inIndex(base.rows), inIndex(rows), base.states, states);
  } catch { /* non-fatal */ }

  // Accumulate the "seen today" union (in-scope) so BA-upgrade departures capture
  // merchants that appeared and left mid-day, not just SOD→latest.
  try { accumulateSeen(day, inIndex(rows), states); } catch { /* non-fatal */ }

  return { day, sodWritten, count: Object.keys(rows).length };
}

// ── Lighter split runs: MERGE into the MCP daily roster (2026-10-14, ops) ──────
//
// A split run reads only some states (e.g. MCP Merchant Testing + Shipped + Flighting). It
// may NOT write a roster of just those, or every MCP merchant in another state would read
// as "Upgraded to BA" in the daily diff. So:
//   • MEMBERSHIP comes from a list-only MCP pull (`mcpList`, adID → Status) — absent from
//     it is the only thing that means "left MCP";
//   • a merchant in a state this run COVERS takes the run's row + signature;
//   • every other MCP merchant keeps its row (and signature) from `base` — CARRIED, and
//     `readStates` says which states were actually read, so a carried row never extends a
//     blocker's age (`issueHistoryDays`).

/** What a split (partial-state) MCP run hands to mergeRoster. */
export interface MergeInput {
  /** This run's MCP rows only (adID → EnrichmentStage2Status, with the blocked overlays). */
  rows:     Roster;
  /** This run's worstBlocker signatures (adID → signature); absent key = clean. */
  issues:   Roster;
  /** States this run read. */
  coverage: string[];
  /** COMPLETE list-only MCP pull: adID → Status. */
  mcpList:  Roster;
}

/**
 * Pure: the snapshot a split run writes. `base` = today's EOD if any, else the last prior EOD.
 *
 * @param baseSameDay `base` is today's own EOD (so its readStates accumulate into today's)
 * @returns the merged rows / states / issues, the readStates to record (`undefined` = every
 *          state counts as read today), and how many rows were carried.
 * A merchant in `base` but in neither `mcpList` nor `rows` is dropped — that absence is what
 * the daily diff reads as "left MCP / Upgraded to BA".
 */
export function mergeRoster(base: RosterSnap | null, baseSameDay: boolean, m: MergeInput): {
  rows: Roster; states: Roster; issues: Roster; readStates: string[] | undefined; carried: number;
} {
  const cov = new Set(m.coverage.map(normState));
  const rows: Roster = {}, states: Roster = {}, issues: Roster = {};
  let carried = 0;
  // Membership = the list-only MCP pull ∪ this run's rows.
  const all = new Set([...Object.keys(m.mcpList), ...Object.keys(m.rows)]);
  for (const ad of all) {
    // State: today's list first, then yesterday's, else "" (unknown).
    const st = m.mcpList[ad] ?? base?.states?.[ad] ?? "";
    states[ad] = st;
    // Read by this run: take its row and signature.
    if (ad in m.rows) {
      rows[ad] = m.rows[ad];
      if (m.issues[ad]) issues[ad] = m.issues[ad];
      continue;
    }
    // Not read by this run: carry the enrichment status ("" if the base never had it).
    rows[ad] = base?.rows[ad] ?? "";
    // A covered-state merchant this run did not index (not eligible / not Safe) has no
    // blocker, exactly as on the full pull. Only an UNCOVERED one carries its signature.
    if (cov.has(normState(st))) continue;
    carried++;
    if (base?.issues?.[ad]) issues[ad] = base.issues[ad];
  }
  // Read states accumulate through the day; a same-day full pull (no readStates) read all.
  const readStates = baseSameDay && base && !base.readStates
    ? undefined
    : [...new Set([...(baseSameDay ? base?.readStates ?? [] : []), ...m.coverage])];
  return { rows, states, issues, readStates, carried };
}

/** snapshotIndexRoster's result plus what the merge carried and from which snapshot. */
export interface MergeResult extends SnapshotResult {
  carried: number; carriedFrom: string; readStates: string[] | undefined;
}

/**
 * Write a split run into the MCP daily roster. Refuses (`result: null` + why) when there is
 * no base to carry from — the first snapshot must come from the full MCP pull, or every
 * un-read state would start empty and read as a mass arrival next time it is read.
 */
export function snapshotMergedRoster(m: MergeInput, now: Date = new Date()): { result: MergeResult | null; why: string } {
  const day = isoNow(now).slice(0, 10);
  // Prefer today's EOD as the base (a second split run today); else the last earlier EOD.
  const today = readSnap(day, "EOD");
  const priorDay = today ? null : findPrevEodDay(day);
  const base = today ?? (priorDay ? readSnap(priorDay, "EOD") : null);
  if (!base) {
    return { result: null, why: "no earlier MCP roster snapshot to carry the other states from — run the full MCP pull once first" };
  }
  const mg = mergeRoster(base, !!today, m);
  // Rows carried from a same-day snapshot that was itself partly carried keep the ORIGINAL source.
  const carriedFrom = mg.readStates ? (today && base.carriedFrom ? base.carriedFrom : base.ts) : "";
  const r = snapshotIndexRoster(mg.rows, mg.states, now, mg.issues, { readStates: mg.readStates, carriedFrom });
  return { result: { ...r, carried: mg.carried, carriedFrom, readStates: mg.readStates }, why: "" };
}

/** One "status A → status B" transition and how many merchants made it. */
export interface ChangeBucket { from: string; to: string; count: number; }

/** The same-day SOD → latest metrics served at GET /mcp/daily-diff and shown as MCP-tab tiles. */
export interface DailyDiff {
  day:              string;
  hasData:          boolean;   // both SOD + EOD snapshots exist
  singlePull:       boolean;   // only one pull so far (SOD === EOD) → diff is trivially all-unchanged
  sodTs:            string;
  eodTs:            string;
  sodCount:         number;
  eodCount:         number;
  statusChanged:    number;
  baUpgrade:        number;    // ALL in-scope AdIDs seen today but gone from latest run (BA graduations)
  unchanged:        number;
  onlyInEod:        number;
  manuallyResolved: number;    // statusChanged + baUpgrade
  changedBreakdown: ChangeBucket[];
  baUpgradeIds:     string[];  // capped sample for display/export
  baUpgradeBreakdown: { status: string; count: number }[];  // departures grouped by last-seen status
  // missing/failed enrichment, SOD (start of day) → latest run
  problemsSod:         number;
  problemsNow:         number;
  newProblems:         number;
  clearedProblems:     number;
  newProblemBreakdown: { status: string; count: number }[];
  /** States READ today; `null` = the full MCP pull read every state. Every other state's
   *  rows were carried from `carriedFrom` — "unchanged" there means "not looked at". */
  readStates:  string[] | null;
  carriedFrom: string;
}

/**
 * The "no data" DailyDiff. Zeros here are NOT findings: `hasData: false` is what tells the
 * UI to print "no snapshot" instead of the numbers.
 */
const EMPTY = (day: string): DailyDiff => ({
  readStates: null, carriedFrom: "",
  day, hasData: false, singlePull: false, sodTs: "", eodTs: "",
  sodCount: 0, eodCount: 0, statusChanged: 0, baUpgrade: 0, unchanged: 0,
  onlyInEod: 0, manuallyResolved: 0, changedBreakdown: [], baUpgradeIds: [], baUpgradeBreakdown: [],
  problemsSod: 0, problemsNow: 0, newProblems: 0, clearedProblems: 0, newProblemBreakdown: [],
});

/**
 * Compute the same-day Index vs Index_EOD metrics for `day` (default today).
 * Reads SOD, EOD and the seen-today union of the current namespace. Either snapshot
 * missing ⇒ EMPTY (hasData false).
 */
export function computeDailyDiff(day: string = isoNow().slice(0, 10)): DailyDiff {
  const sod = readSnap(day, "SOD");
  const eod = readSnap(day, "EOD");
  if (!sod || !eod) return EMPTY(day);

  const S = inIndex(sod.rows), E = inIndex(eod.rows);
  // "Seen today" = union of every in-scope run today (adID → last-seen status). Falls
  // back to SOD for older days captured before the union file existed.
  const seen = readSeen(day);
  const baseSeen: Roster = Object.keys(seen).length ? seen : S;

  let statusChanged = 0, unchanged = 0, onlyInEod = 0;
  // "<from><NUL><to>" ("∅" for an empty status) → count; split back into ChangeBuckets below.
  const changed = new Map<string, number>();

  // Merchants present at SOD: changed vs unchanged (departures handled via baseSeen).
  for (const ad in S) {
    if (!(ad in E)) continue;   // departure — counted as BA upgrade from baseSeen below
    else if (E[ad] !== S[ad]) {
      statusChanged++;
      const key = `${S[ad] || "∅"} ${E[ad] || "∅"}`;
      changed.set(key, (changed.get(key) || 0) + 1);
    } else unchanged++;
  }
  for (const ad in E) if (!(ad in S)) onlyInEod++;

  // BA upgrade = EVERY in-scope AdID seen at any point today but gone from the latest
  // run — the merchant "no longer appears" because it graduated to BA. All statuses
  // count (a departing NotStarted left BECAUSE it upgraded); grouped by last status.
  let baUpgrade = 0;
  const baIds: string[] = [];
  const baBy = new Map<string, number>();
  // A departure is an adID NOT LISTED in the latest run at all - a listed merchant with a blank EnrichmentStage2 is
  // still in the pull (2026-12-28, live: 884 "Upgraded to BA" were MCP merchants the new MCP Only scope reads with a blank
  // Stage 2, where the morning roster had them as a carved-out state; every one was still on the MCP list).
  for (const ad in baseSeen) {
    if (!(ad in eod.rows)) {
      baUpgrade++;
      const st = baseSeen[ad] || "(empty)";
      baBy.set(st, (baBy.get(st) || 0) + 1);
      if (baIds.length < 500) baIds.push(ad);
    }
  }
  const baUpgradeBreakdown = [...baBy.entries()].map(([status, count]) => ({ status, count })).sort((a, b) => b.count - a.count);

  // The from/to separator in the `changed` key is a literal NUL character in the source (it
  // renders like a space) — chosen because it cannot occur in a status word.
  const changedBreakdown = [...changed.entries()]
    .map(([k, count]) => { const [from, to] = k.split(" "); return { from, to, count }; })
    .sort((a, b) => b.count - a.count);

  // Missing/failed enrichment, scoped to live merchants when both snapshots carry states.
  const pd = problemDelta(S, E, sod.states, eod.states);

  return {
    // singlePull: SOD and EOD were written by the same run (identical ts).
    day, hasData: true, singlePull: sod.ts === eod.ts,
    sodTs: sod.ts, eodTs: eod.ts,
    sodCount: Object.keys(S).length, eodCount: Object.keys(E).length,
    statusChanged, baUpgrade, unchanged, onlyInEod,
    manuallyResolved: statusChanged + baUpgrade,
    changedBreakdown, baUpgradeIds: baIds, baUpgradeBreakdown,
    problemsSod: pd.problemsFrom, problemsNow: pd.problemsTo,
    newProblems: pd.newProblems, clearedProblems: pd.clearedProblems,
    newProblemBreakdown: pd.newProblemBreakdown,
    readStates: eod.readStates ?? null, carriedFrom: eod.carriedFrom ?? "",
  };
}

// ── "Since yesterday's last run" diff — prior-day EOD vs the CURRENT run ────────
// The MCP tab's "since yesterday" tiles; baseline = the last earlier day with an EOD.

/** Last earlier run-day's EOD → today's latest run. Fields mirror DailyDiff. */
export interface OvernightDiff {
  day:                 string;
  hasData:             boolean;   // a prior-day EOD and today's EOD both exist
  fromDay:             string;    // the (prior) day the baseline run came from
  fromTs:              string;
  toTs:                string;
  fromCount:           number;
  toCount:             number;
  problemsYesterday:   number;    // missing/failed at yesterday's last run (baseline)
  problemsToday:       number;    // missing/failed at the current run (= now's workload)
  newProblems:         number;    // became missing/failed since yesterday's last run
  clearedProblems:     number;    // were missing/failed, now resolved or gone
  baUpgrade:           number;    // (yesterday-EOD ∪ seen-today) − latest run: every AdID that left scope = BA graduation
  onlyInToday:         number;    // brand-new AdIDs since yesterday (any status)
  baUpgradeBreakdown:  { status: string; count: number }[];   // departures grouped by last-seen status
  newProblemBreakdown: { status: string; count: number }[];   // Failed vs NotStarted among new
  newProblemIds:       string[];  // capped sample
  /** See DailyDiff.readStates — the CURRENT run's coverage. */
  readStates:  string[] | null;
  carriedFrom: string;
}

/** No-data OvernightDiff (`hasData: false` — the zeros are not findings). */
const EMPTY_OVN = (day: string, fromDay = prevDay(day)): OvernightDiff => ({
  readStates: null, carriedFrom: "",
  day, hasData: false, fromDay, fromTs: "", toTs: "",
  fromCount: 0, toCount: 0, problemsYesterday: 0, problemsToday: 0,
  newProblems: 0, clearedProblems: 0, baUpgrade: 0, onlyInToday: 0,
  baUpgradeBreakdown: [], newProblemBreakdown: [], newProblemIds: [],
});

/**
 * The most recent PRIOR day (< `day`) that has an EOD snapshot. Not strictly
 * yesterday — tolerates weekends / gaps where no run happened, so "yesterday's last
 * run" always resolves to the actual last day the hub ran. Null if none exists.
 */
function findPrevEodDay(day: string): string | null {
  if (!fs.existsSync(dir())) return null;
  // Lists the current namespace folder; matches "2026-12-07-EOD.json" → "2026-12-07".
  // Unlike findIssueBaseline there is NO gap cap: a months-old EOD still qualifies.
  const days = fs.readdirSync(dir())
    .map(f => /^(\d{4}-\d{2}-\d{2})-EOD\.json$/.exec(f)?.[1])
    .filter((d): d is string => !!d && d < day)
    .sort();
  return days.length ? days[days.length - 1] : null;
}

/**
 * Compare the CURRENT run against YESTERDAY's LAST run (the most recent prior-day
 * EOD) — always "last run from yesterday → now". Surfaces missing/failed enrichment
 * that accumulated since yesterday's cutoff and today's live workload. As the day
 * progresses the target follows the latest pull (EOD overwrites each run), so a
 * 5 PM run reads yesterday-6 PM → today-5 PM.
 */
export function computeOvernightDiff(day: string = isoNow().slice(0, 10)): OvernightDiff {
  const fromDay = findPrevEodDay(day);
  const from = fromDay ? readSnap(fromDay, "EOD") : null;   // yesterday's last run
  const to   = readSnap(day, "EOD");                        // the current (latest) run today
  if (!from || !to) return EMPTY_OVN(day, fromDay ?? prevDay(day));

  const F = inIndex(from.rows), T = inIndex(to.rows);
  // BA upgrade = every in-scope AdID present at yesterday's cutoff OR seen at any run
  // today, but gone from the latest run — it "no longer appears" because it graduated
  // to BA. ALL statuses count (a departing NotStarted left BECAUSE it upgraded). The
  // seen-today union also catches merchants added mid-day and gone by a later run
  // (never in yesterday's roster). Departures are NOT counted as clearedProblems.
  const seenToday = readSeen(day);
  // Spread order: seen-today wins, so a departure is grouped by its LAST status today.
  const base: Roster = { ...F, ...seenToday };   // yesterday-EOD ∪ everything seen today
  let baUpgrade = 0, onlyInToday = 0;
  const baBy = new Map<string, number>();
  // Departure = not LISTED in the latest run (any status, blank included) - see computeDailyDiff (2026-12-28).
  for (const ad in base) if (!(ad in to.rows)) { baUpgrade++; const st = base[ad] || "(empty)"; baBy.set(st, (baBy.get(st) || 0) + 1); }
  for (const ad in T) if (!(ad in F)) onlyInToday++; // brand-new AdID overnight
  const baUpgradeBreakdown = [...baBy.entries()].map(([status, count]) => ({ status, count })).sort((a, b) => b.count - a.count);

  const pd = problemDelta(F, T, from.states, to.states);

  // "New Since Yesterday" comes from the monotonic accumulated set (stable across
  // re-runs), not the volatile current-pull delta. Fall back to the live delta only
  // if no accumulation exists yet (e.g. querying before any pull today).
  const acc = readNewSince(day);
  // Only trust the accumulated set if it was measured against the SAME baseline day.
  const useAcc = !!acc && acc.fromDay === fromDay;
  let newProblems: number, newProblemBreakdown: { status: string; count: number }[], newProblemIds: string[];
  if (useAcc) {
    const nb = new Map<string, number>();
    for (const ad in acc!.ids) nb.set(acc!.ids[ad], (nb.get(acc!.ids[ad]) || 0) + 1);
    newProblems         = Object.keys(acc!.ids).length;
    newProblemBreakdown = [...nb.entries()].map(([status, count]) => ({ status, count })).sort((a, b) => b.count - a.count);
    newProblemIds       = Object.keys(acc!.ids).slice(0, 500);
  } else {
    newProblems = pd.newProblems; newProblemBreakdown = pd.newProblemBreakdown; newProblemIds = pd.newProblemIds;
  }

  return {
    day, hasData: true, fromDay: fromDay!,
    fromTs: from.ts, toTs: to.ts,
    fromCount: Object.keys(F).length, toCount: Object.keys(T).length,
    problemsYesterday: pd.problemsFrom, problemsToday: pd.problemsTo,
    newProblems, clearedProblems: pd.clearedProblems,
    baUpgrade, onlyInToday, baUpgradeBreakdown,
    newProblemBreakdown, newProblemIds,
    readStates: to.readStates ?? null, carriedFrom: to.carriedFrom ?? "",
  };
}

// ── Shipped-only comparison: today vs yesterday's last run ─────────────────────
// The Shipped panel: how many Shipped merchants are still on MCP, and how many left for BA.

/** Shipped-merchant comparison (see computeStateCompare for the identities between fields). */
export interface StateCompare {
  day:            string;
  fromDay:        string;
  fromTs:         string;
  toTs:           string;
  hasData:        boolean;   // both snapshots exist AND both carry the states map
  statesMissing:  boolean;   // a snapshot predates the `states` field (written < 2026-07-15)
  shippedToday:     number;  // Shipped and STILL ON MCP = shipped, not upgraded to BA
  shippedYesterday: number;
  shippedDelta:     number;  // today − yesterday
  baUpgrade:        number;  // was Shipped, gone from the latest run ⇒ upgraded to BA
  newShipped:       number;  // Shipped today, NOT Shipped at yesterday's cutoff
  leftShipped:      number;  // was Shipped, still on MCP, no longer Shipped (moved state)
  baUpgradeUnknownState: number; // departed adIDs whose last state is unknown — see below
  /** Shipped merchants counted above whose EnrichmentStage2Status came back BLANK — the
   *  readiness read failed or they are not enrolled. Normally a handful; a spike means a
   *  degraded pull, and the comparison against it should not be trusted blindly. */
  shippedUnreadYesterday: number;
  shippedUnreadToday:     number;
  /** See DailyDiff.readStates. Optional: the empty (no-data) shape carries none. */
  readStates?:  string[] | null;
  carriedFrom?: string;
}

/** No-data StateCompare; `statesMissing` says WHY there is no data (old snapshot format). */
const EMPTY_SC = (day: string, fromDay: string, statesMissing = false): StateCompare => ({
  day, fromDay, fromTs: "", toTs: "", hasData: false, statesMissing,
  shippedToday: 0, shippedYesterday: 0, shippedDelta: 0,
  baUpgrade: 0, newShipped: 0, leftShipped: 0, baUpgradeUnknownState: 0,
  shippedUnreadYesterday: 0, shippedUnreadToday: 0,
});

/** Exact "Shipped" (case/whitespace-insensitive). Flighting is NOT counted here. */
const isShipped = (s: string): boolean => String(s ?? "").trim().toLowerCase() === "shipped";

/**
 * Every adID IN THE PULL whose merchant Status reads Shipped — deliberately NOT narrowed
 * by `inIndex`. The state comes from the brand list; a blank EnrichmentStage2Status comes
 * from the readiness read, which is the half that fails. Filtering on it let a degraded
 * pull (2026-10-01 EOD: 86 Shipped merchants unread, 3 normally) report 486 Shipped
 * instead of 572 — and the next day "+86 New Shipped" that had been Shipped all along.
 */
function shippedSet(snap: RosterSnap): Set<string> {
  const out = new Set<string>();
  const states = snap.states ?? {};
  for (const ad in snap.rows) if (isShipped(states[ad])) out.add(ad);
  return out;
}

/** How many of `ads` have a BLANK EnrichmentStage2Status in `snap` (readiness unread / not enrolled). */
const unreadIn = (snap: RosterSnap, ads: Set<string>): number => {
  let n = 0;
  for (const ad of ads) if (snap.rows[ad] === "") n++;
  return n;
};

/**
 * Where SHIPPED merchants stand, today vs yesterday's last run.
 *
 * Every adID in this roster is still on the MCP experience — a merchant that upgraded to
 * Shopping Agent drops out of the pull entirely. So `shippedToday` means **shipped and NOT
 * yet upgraded to BA**, the number the dashboard leads with, and every other figure here
 * is scoped to merchants that were Shipped on one side of the comparison:
 *
 *   shippedYesterday = (still Shipped today) + leftShipped + baUpgrade
 *   shippedToday     = (still Shipped today) + newShipped
 *
 * Reads the same SOD/EOD roster snapshots as the overnight diff, so it needs no extra
 * portal calls. Snapshots written before 2026-07-15 carry no `states` map — those report
 * `statesMissing: true` rather than silently bucketing everything as "(unknown)".
 */
export function computeStateCompare(day: string = isoNow().slice(0, 10)): StateCompare {
  const fromDay = findPrevEodDay(day);
  const from = fromDay ? readSnap(fromDay, "EOD") : null;
  const to   = readSnap(day, "EOD");
  // No baseline or no today: no data. A snapshot without `states` cannot answer "Shipped".
  if (!from || !to) return EMPTY_SC(day, fromDay ?? prevDay(day));
  if (!from.states || !to.states) return EMPTY_SC(day, fromDay!, true);
  return {
    day, fromDay: fromDay!, fromTs: from.ts, toTs: to.ts, hasData: true, statesMissing: false,
    ...stateCompareOf(from, to, readSeen(day), readSeenStates(day)),
    readStates: to.readStates ?? null, carriedFrom: to.carriedFrom ?? "",
  };
}

/** The pure half of `computeStateCompare` — snapshots in, counts out (no filesystem). */
export function stateCompareOf(
  from: RosterSnap, to: RosterSnap, seen: Roster = {}, seenStates: Roster = {},
): Omit<StateCompare, "day" | "fromDay" | "fromTs" | "toTs" | "hasData" | "statesMissing"> {
  const FS = shippedSet(from), TS = shippedSet(to);
  const inTo = (ad: string) => ad in to.rows;      // still in the MCP pull, read or not

  // Shipped now, not Shipped at the baseline (moved in, or new to the pull).
  let newShipped = 0;
  for (const ad of TS) if (!FS.has(ad)) newShipped++;

  // A Shipped merchant that is GONE from the latest run left MCP scope ⇒ upgraded to BA.
  // One that is still present but no longer Shipped merely moved state — a very different
  // event, so the two are counted separately and never merged. One that left while its
  // stage-2 status was blank was never shown to be enrolled (see `inIndex`) — its
  // departure is UNKNOWN, never claimed as an upgrade.
  let baUpgrade = 0, leftShipped = 0, baUpgradeUnknownState = 0;
  for (const ad of FS) {
    if (!inTo(ad)) { if (from.rows[ad] === "") baUpgradeUnknownState++; else baUpgrade++; }
    else if (!TS.has(ad)) leftShipped++;
  }

  // Merchants that appeared AND departed between yesterday's cutoff and now exist only in
  // the seen-today union. Count the ones last seen Shipped; a seen file written before
  // states were recorded yields no state — reported separately as UNKNOWN rather than
  // assumed non-Shipped, which would silently under-count the upgrades.
  for (const ad in seen) {
    if (inTo(ad) || FS.has(ad)) continue;          // still here, or already counted above
    const st = seenStates[ad];
    if (st === undefined) baUpgradeUnknownState++;
    else if (isShipped(st)) baUpgrade++;
  }

  return {
    shippedToday: TS.size, shippedYesterday: FS.size, shippedDelta: TS.size - FS.size,
    baUpgrade, newShipped, leftShipped, baUpgradeUnknownState,
    shippedUnreadYesterday: unreadIn(from, FS), shippedUnreadToday: unreadIn(to, TS),
  };
}

// ── Trend — one point per day, read from each day's EOD (the Report sub-tab's charts) ──
//
// A day with no EOD is a GAP (`null`), never 0 — "nobody looked" is not "nobody blocked".
// Likewise `blocked` is null for a snapshot with no `issues` key and `shipped` for one with
// no `states`. `carried` = a split run wrote it, so some states were carried, not re-read.
/** One day of the trend chart; every count is `null` when that day could not answer it. */
export interface TrendPoint {
  day: string;
  mcp: number | null;       // merchants in the index (non-empty enrichment status)
  shipped: number | null;   // of them, Status = Shipped
  blocked: number | null;   // merchants with a blocker signature
  carried: boolean;
}

/**
 * The last `days` calendar days (clamped to 1..60) ending at `today`, oldest first, one
 * point per day from that day's EOD in the current namespace. Note `shipped` here counts
 * only Shipped merchants WITH a non-empty enrichment status (inIndex) — unlike shippedSet().
 */
export function dailyTrend(days = 14, today: string = isoNow().slice(0, 10)): TrendPoint[] {
  const out: TrendPoint[] = [];
  let day = today;
  // Walk backwards from today, then reverse at the end.
  for (let i = 0; i < Math.max(1, Math.min(days, 60)); i++) {
    const s = readSnap(day, "EOD");
    if (!s) out.push({ day, mcp: null, shipped: null, blocked: null, carried: false });
    else {
      const idx = inIndex(s.rows ?? {});
      out.push({
        day,
        mcp: Object.keys(idx).length,
        shipped: s.states ? Object.keys(idx).filter(a => normState(s.states![a] ?? "") === "shipped").length : null,
        blocked: s.issues ? Object.keys(s.issues).length : null,
        carried: !!s.readStates,
      });
    }
    day = prevDay(day);
  }
  return out.reverse();
}
