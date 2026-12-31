/**
 * tools/modules/discussion-scraper.ts  (ns = "ds")
 *
 * MerchantPortal Discussion Scraper
 *
 * Accepts a CSV/XLSX upload, auto-detects the adID column, then connects to
 * an already-open Chrome instance via CDP (localhost:9222) and scrapes each
 * brand's Discussion tab on the portal to determine:
 *   - Whether mcp_to_ba_upgrade_processor was triggered
 *   - If not, what text in the discussion might explain the stuck email
 *
 * Routes:
 *   POST /ds/upload   — upload CSV/XLSX, detect adIDs, return preview
 *   POST /ds/run      — start scraping (brands list in body, or from last upload)
 *   POST /ds/cancel   — cancel in-progress run
 *   GET  /ds/export   — download Excel of last completed run
 *
 * SSE events (ns = "ds"):
 *   { type:"log",      text, cls }
 *   { type:"row",      index, total, brand, mcp, status, processors, reason }
 *   { type:"done",     stats }
 *   { type:"error",    message }
 *   { type:"cancelled" }
 *
 * (The full route list — including the live pull — is in `handleRoute` at the bottom.)
 *
 * Two roles, for a first-time reader:
 *   1. The hub tab (`/ds/*`, wired by hub-server.ts): read each merchant's portal
 *      **Discussion** (the per-merchant activity log — status changes, triggers, emails sent)
 *      over the debug Chrome and summarise it into one DsRow per merchant + an xlsx.
 *   2. A library of PURE Discussion parsers used by other modules: parseStatusChanges ·
 *      merchantTestingStay · blockedStay / stateStay (Bug Fixing reads it — §7g) ·
 *      reversions / regressions · blockedCells / reversionCells · formatDuration. The MCP
 *      workbook's Block Reverted sheet uses `blockedStay` as THE rule (§7e).
 *
 * Rules applied: "blocked" / "progressed" come from `statePriority()` (§2b — one rule, two
 * surfaces, §5); "never blocked" vs "Discussion not read" are different answers (§0);
 * sync flips (`flighting_sync`, `brand_data_sql_sync`) are reconciliation noise, never moves.
 *
 * Reading order: the Discussion parsers (parseStatusChanges → stays → reversions → cells),
 * then categorisation / row building, then the CDP scrape loop and handleRoute.
 */

import * as http from "http";
import * as cp   from "child_process";
import * as fs   from "fs";
import * as os   from "os";
import * as path from "path";
import * as XLSX from "xlsx";
import { BroadcastFn, jsonRes, writeXlsx } from "./shared";
import { statePriority } from "./retrigger-policy";
import { CdpTab } from "./cdp-raw";
import { PORTAL_BASE, PORTAL_HOST, DEBUG_CHROME_FLAGS } from "./portal-host";
import { demoOn } from "./demo-portal";
import { attachDebugChrome } from "./debug-chrome";
import { hiddenMode } from "./chrome-shadow";

// ── Constants ─────────────────────────────────────────────────────────────────

const BASE       = PORTAL_BASE;
const PORTAL_URL = `${BASE}/portal/brands`;
const DISC_API   = `${BASE}/portal-api/merchants/discussion?advertiserId=`;
const BRANDS_API = `${BASE}/portal-api/merchants`;

// Hardcoded debug-Chrome endpoint (does not follow PORTAL_CDP_URL).
const CDP_URL = "https://example.invalid";

/**
 * Header names recognised as the adID column of an uploaded sheet, compared after norm()
 * (case / space / underscore / dash insensitive). First matching header wins; none ⇒ column 1.
 */
const AD_ID_CANDIDATES = [
  "adid", "adID", "Ad ID", "advertiserid", "Advertiser ID", "AdvertiserId",
  "shop", "shopdomain", "Shop Domain", "ShopDomain", "brand", "Brand",
  "store", "Store", "domain", "Domain", "myshopify",
];

// ── Types ─────────────────────────────────────────────────────────────────────

/** One Discussion entry as the portal's discussion API returns it (newest first). */
interface DiscItem {
  id:        number;
  text:      string;
  user:      string;
  timestamp: string;
  type:      "comment" | "status_change";
}

/** One merchant's summarised Discussion — one tab row / one export row. */
export interface DsRow {
  brand:       string;   // the adID
  /** Was `mcp_to_ba_upgrade_processor` seen? "Error" = the Discussion could not be read. */
  mcp:         "Yes" | "No" | "Error";
  category:    string;   // bucket from categorise() — why the merchant is where it is
  goLive:      string;  // "Email sent: go_live" timestamp, or ""
  agentReady:  string;  // "Email sent: agent_ready" timestamp, or ""
  baReady:     string;  // "Notification Sent: ba_ready" timestamp, or ""
  processors:  string;
  reason:      string;
  context:     string;
  stateTimeline: string;  // "From→To (when)" for every status_change, oldest-first
  mtEnteredAt:   string;  // when the brand entered "Merchant Testing" (last entry), or ""
  mtDwell:       string;  // how long it stayed there — "2d 4h (current)" / "5h 12m → Flighting"
  blockState:    string;  // the P4 block it last entered — "Blocked on Merchant" / "never blocked"
  blockedAt:     string;  // when it entered that block
  unblockedAt:   string;  // when it came back OUT — the Blocked→Shipped timestamp, or "still blocked"
  blockedDwell:  string;  // "3d 4h (still blocked)" / "5h 12m → Shipped"
  blockedReason: string;  // WHY — "No JS" / "ProductIngestion (WooCommerce credentials not found…)"
  revertCount:     number | string;  // EVERY fall into a block; "unknown" if not read
  regressionCount: number | string;  // …of which had reached P1/P2 first — the worklist
  lastRevertAt:  string;  // newest reversion timestamp
  lastRevert:    string;  // "Shipped→Blocked on Merchant [regression] — No JS"
  reversionList: Reversion[];  // every reversion — the State Reversions sheet, one row each
}

// ── Module state ──────────────────────────────────────────────────────────────
// Module-level (not closure) state: one scrape at a time per process.

let dsRunning    = false;     // a run is in progress
let dsCancelFlag = false;     // set by /ds/cancel; polled between merchants
let dsResults:   DsRow[] = [];   // last run's rows, for /ds/export
let dsBrands:    string[] = [];  // adIDs from the last upload (used when /ds/run sends none)

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Lower-case and drop spaces, underscores and dashes: "Merchant Testing" → "merchanttesting". */
function norm(s: string): string {
  return String(s ?? "").toLowerCase().replace(/[\s_\-]/g, "");
}

/** Read a raw (binary) request body — the uploaded CSV/XLSX file. No size limit. */
function readBodyBuffer(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data",  (c: Buffer) => chunks.push(c));
    req.on("end",   () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/** Pick the adID column from a sheet's headers (see AD_ID_CANDIDATES); falls back to the first column, "" if none. */
function findAdIdKey(headers: string[]): string {
  const normCandidates = AD_ID_CANDIDATES.map(norm);
  for (const h of headers) {
    if (normCandidates.includes(norm(h))) return h;
  }
  return headers[0] ?? "";
}

/**
 * Long local timestamp "M/D/YYYY, h:mm:ss AM" (the portal UI's format) in the hub machine's
 * time zone. NB `new Date(bad)` does not throw, so an unparseable input yields "NaN/NaN/NaN…"
 * rather than reaching the catch — callers guard with tsOrUnknown().
 */
function fmtTs(isoTs: string): string {
  try {
    const dt = new Date(isoTs);
    const m  = dt.getMonth() + 1;
    const d  = dt.getDate();
    const y  = dt.getFullYear();
    const h  = dt.getHours() % 12 || 12;
    const mi = String(dt.getMinutes()).padStart(2, "0");
    const s  = String(dt.getSeconds()).padStart(2, "0");
    const ap = dt.getHours() < 12 ? "AM" : "PM";
    return `${m}/${d}/${y}, ${h}:${mi}:${s} ${ap}`;
  } catch {
    return isoTs;
  }
}

/** Compact timestamp for the state timeline: "M/D h:mmAM". "" if unparseable. */
function fmtShort(isoTs: string): string {
  const dt = new Date(isoTs);
  if (isNaN(dt.getTime())) return "";
  const h  = dt.getHours() % 12 || 12;
  const mi = String(dt.getMinutes()).padStart(2, "0");
  const ap = dt.getHours() < 12 ? "AM" : "PM";
  return `${dt.getMonth() + 1}/${dt.getDate()} ${h}:${mi}${ap}`;
}

/** One parsed "Status changed from X to Y" Discussion entry. */
export interface StateChange {
  from:   string;
  to:     string;
  /** The trigger in parentheses — "rai_callback", "flighting_sync", "manual" — "" when none. */
  via:    string;
  /** The em-dash explanation the portal appends — "No JS", "ProductIngestion (…)". */
  reason: string;
  user:   string;
  ts:     string;
}

/**
 * Structured status-change events from a Discussion, oldest-first. The API tags these
 * as `type:"status_change"`, and the portal writes the SAME event four ways:
 *
 *   Status changed from "Processing" to "Merchant Testing" (via rai_callback)
 *   Status changed from "Processing" to "Merchant Testing" (rai_callback_received)
 *   Status changed from ReadyForMerchant to MerchantTesting                  ← unquoted, no trigger
 *   Status changed from "Shipped" to "Blocked on Merchant" — ProductIngestion (…)
 *
 * The fourth form is the one that matters and the one that used to be LOST. The old
 * pattern anchored the destination state to end-of-string, so anything trailing an
 * em-dash reason failed to match and the event was dropped by the `.filter` below —
 * silently, with no count anywhere. Every interesting transition carries a reason
 * ("— No JS", "— ProductIngestion (WooCommerce credentials not found…)", "— Unsafe"),
 * so a merchant's Discussion would show the exits from Blocked on Merchant while
 * every entry into it was invisible. That is not a narrower timeline; it is a false one.
 *
 * Parsed positionally instead: find `from X to Y` wherever it sits, then read whatever
 * follows as the trigger and/or the reason. The reason is NEVER stripped as if it were
 * a trigger — "— ProductIngestion (WooCommerce credentials not found for advertiser)"
 * ends in a paren and used to be read as `via`.
 */
export function parseStatusChanges(items: DiscItem[]): StateChange[] {
  return [...(items ?? [])]
    .filter(it => it?.type === "status_change")
    .reverse()                                   // API is newest-first → chronological
    .map(it => {
      const raw = String(it.text ?? "");
      // Quoted form first; the portal also writes bare CamelCase states with no quotes.
      const m = /from\s+"([^"]*)"\s+to\s+"([^"]*)"/i.exec(raw)
             ?? /from\s+([A-Za-z][A-Za-z ]*?)\s+to\s+([A-Za-z][A-Za-z ]*?)\s*$/i.exec(raw);
      // No from/to found ⇒ placeholder with empty `to`, removed by the final filter.
      if (!m) return { from: "", to: "", via: "", reason: "", user: String(it.user ?? ""), ts: String(it.timestamp ?? "") };

      // Everything after "to Y": optional "(trigger)" then optional "— reason".
      let tail = raw.slice(m.index + m[0].length).trim();
      // "(via flighting_sync)" / "(rai_callback_received)" — only when it leads the tail.
      const paren = /^\(([^)]*)\)/.exec(tail);
      const via   = paren ? paren[1].replace(/^via\s+/i, "").trim() : "";
      if (paren) tail = tail.slice(paren[0].length).trim();
      // "— No JS" / "— ProductIngestion (…)". Em/en dash only: a plain hyphen appears
      // INSIDE reasons ("Enrichment Stage 2: Completed - Sanity Passed").
      const dash   = /^[—–]\s*([\s\S]+)$/.exec(tail);
      const reason = dash ? dash[1].trim() : "";

      return {
        from: m[1].trim(),
        to:   m[2].trim(),
        via,
        reason,
        user: String(it.user ?? ""),
        ts:   String(it.timestamp ?? ""),
      };
    })
    .filter(sc => sc.to);                         // drop anything unparseable
}

/** Human duration from ms: "2d 4h" / "5h 12m" / "34m" / "0m". "" if invalid. */
export function formatDuration(ms: number): string {
  if (!isFinite(ms) || ms < 0) return "";
  const mins = Math.floor(ms / 60000);
  const d = Math.floor(mins / 1440);
  const h = Math.floor((mins % 1440) / 60);
  const m = mins % 60;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

/** A merchant's stay in Merchant Testing, from merchantTestingStay(). */
export interface MtStay {
  enteredAt:  string;   // ISO ts of the transition INTO Merchant Testing
  via:        string;   // trigger, e.g. "rai_callback_received"
  leftAt:     string;   // ISO ts of the next transition out (or "" if still there)
  toState:    string;   // state it moved to (or "" if still there)
  durationMs: number;   // enteredAt → (leftAt | now)
  ongoing:    boolean;  // true = still in Merchant Testing
}

/** Matches both "Merchant Testing" and the unquoted "MerchantTesting" spelling. */
const isMerchantTesting = (s: string) => norm(s) === "merchanttesting";
/** A `brand_data_sql_sync` / `flighting_sync` reconciliation, not a real move. `via`
 *  is "flighting_sync" for both the Shipped↔Merchant-Testing bounce directions. */
const isSyncVia = (via: string) => /sync/i.test(via);

/**
 * The brand's stay in "Merchant Testing":
 *  - entered = the FIRST *genuine* transition into Merchant Testing (rai_callback /
 *    manual / bulk) — `flighting_sync` / `brand_data_sql_sync` re-entries are ignored
 *    (a merchant that already Shipped and got flipped back is reconciliation noise,
 *    not a fresh testing cycle).
 *  - still there = the most recent status change still lands on Merchant Testing →
 *    dwell runs to `nowMs`; otherwise dwell runs to the final departure FROM Merchant
 *    Testing (last MT→non-MT transition), so sync bounces in between don't end it.
 * Returns null if it never genuinely entered.
 */
export function merchantTestingStay(changes: StateChange[], nowMs: number = Date.now()): MtStay | null {
  const entry = changes.find(c => isMerchantTesting(c.to) && !isSyncVia(c.via));   // earliest genuine entry
  if (!entry) return null;
  const enteredMs = new Date(entry.ts).getTime();
  // NB an unreadable entry timestamp also returns null, i.e. reads the same as "never entered".
  if (isNaN(enteredMs)) return null;

  // Current state = destination of the newest status change (sync flips included, so
  // a sync bounce back to Merchant Testing still reads as "currently in testing").
  const last = changes[changes.length - 1];
  if (last && isMerchantTesting(last.to)) {
    return { enteredAt: entry.ts, via: entry.via, leftAt: "", toState: "", durationMs: nowMs - enteredMs, ongoing: true };
  }

  // Left Merchant Testing — anchor the end at the final MT→non-MT transition.
  let leftAt = "", toState = "", leftMs = nowMs;
  for (let i = changes.length - 1; i >= 0; i--) {
    const c = changes[i];
    if (isMerchantTesting(c.from) && !isMerchantTesting(c.to)) {
      const t = new Date(c.ts).getTime();
      if (!isNaN(t)) { leftAt = c.ts; toState = c.to; leftMs = t; break; }
    }
  }
  return { enteredAt: entry.ts, via: entry.via, leftAt, toState, durationMs: leftMs - enteredMs, ongoing: false };
}

/** "2d 4h (current)" while still in Merchant Testing, else "5h 12m → Flighting". "" if never entered. */
export function formatMtDwell(stay: MtStay | null): string {
  if (!stay) return "";
  const dur = formatDuration(stay.durationMs) || "0m";
  return stay.ongoing ? `${dur} (current)` : `${dur}${stay.toState ? ` → ${stay.toState}` : ""}`;
}

// ── Blocked-on-* episodes and reversions ──────────────────────────────────────
//
// The Discussion is the ONLY place a state transition carries a timestamp — the
// portal's list payload has just the *current* status, so "when did this merchant
// come back out of Blocked on Merchant, and when did it fall back in" cannot be
// answered anywhere else.
//
// What counts as "blocked" and what counts as "progressed" is NOT re-declared here:
// both go through `statePriority()`, the single definition of the bands, so this
// module cannot drift from the retrigger scope (one rule, two surfaces).

/** P4 — Blocked on Merchant · Blocked on Safety. */
const isBlockedState = (s: string): boolean => statePriority(s).key === "p4";

/**
 * Every fall into a block is KEPT and classified (see `reversionKind`) rather than
 * filtered: on a live sample of 80 blocked merchants only 1 came straight from P1/P2,
 * so a regression-only list reads as "nothing happened" while 2,844 merchants sit
 * blocked. The distinction is named on the row instead of deciding what to show.
 */

export interface BlockedStay {
  blockState:  string;   // the P4 state it is (or was) in — "Blocked on Merchant"
  fromState:   string;   // what it was immediately before the block
  enteredAt:   string;   // ISO ts of the transition INTO the block
  via:         string;   // trigger, e.g. "manual" / "rai_callback_received"
  reason:      string;   // WHY — "No JS" / "ProductIngestion (WooCommerce credentials not found…)"
  unblockedAt: string;   // ISO ts of the transition back OUT ("" = still blocked)
  toState:     string;   // where it went — "Shipped" ("" = still blocked)
  durationMs:  number;   // enteredAt → (unblockedAt | now). NaN = a ts could not be read
  ongoing:     boolean;  // true = still blocked
  blockedBy:   string;   // who moved it IN — "v-youngki" / a processor name ("" = not stated)
  unblockedBy: string;   // who moved it OUT ("" = still blocked / not stated)
  unblockVia:  string;   // trigger on the way out — "tests_finished_pass"
}

/**
 * The merchant's LAST blocked episode — the one ops is working.
 *
 *  - entered = the most recent genuine transition from a non-blocked state INTO a P4
 *    state. `flighting_sync` / `brand_data_sql_sync` flips are reconciliation noise
 *    and never open an episode (same rule as `merchantTestingStay`).
 *  - a Blocked-on-Merchant→Blocked-on-Safety hop does not end the episode; it only
 *    updates which block it is sitting in.
 *  - left = the first transition out of a blocked state after that. None ⇒ still
 *    blocked and the dwell runs to `nowMs`.
 *
 * Returns null when the merchant has never been blocked — which is NOT the same as
 * "blocked for 0m", and the caller must render it as its own answer.
 */
export function blockedStay(changes: StateChange[], nowMs: number = Date.now()): BlockedStay | null {
  return stateStay(changes, isBlockedState, nowMs);
}

/**
 * The LAST stay in the states `isState` names — `blockedStay`'s rule for any state set
 * (2026-11-12: Bug Fixing reads its entry / mover / dwell with it). Sync flips never open a
 * stay; a hop between two member states continues it. null = never entered (NOT "0m").
 */
export function stateStay(changes: StateChange[], isState: (s: string) => boolean, nowMs: number = Date.now()): BlockedStay | null {
  const list = changes ?? [];
  // Walk newest → oldest to find the LAST genuine entry (non-member → member, not a sync flip).
  let i = -1;
  for (let k = list.length - 1; k >= 0; k--) {
    const c = list[k];
    if (isState(c.to) && !isState(c.from) && !isSyncVia(c.via)) { i = k; break; }
  }
  if (i < 0) return null;

  const entry     = list[i];
  const enteredMs = new Date(entry.ts).getTime();   // may be NaN ⇒ durationMs NaN ⇒ "unknown" downstream
  let blockState  = entry.to;

  // Walk forward from the entry: member→member hops update the state; the first exit ends the stay.
  // An exit here can be a sync flip — only ENTRIES ignore sync, exits do not.
  for (let k = i + 1; k < list.length; k++) {
    const c = list[k];
    if (isState(c.to)) { blockState = c.to; continue; }   // member → member, still in
    if (isState(c.from)) {
      const leftMs = new Date(c.ts).getTime();
      return {
        blockState, fromState: entry.from, enteredAt: entry.ts, via: entry.via, reason: entry.reason,
        unblockedAt: c.ts, toState: c.to, durationMs: leftMs - enteredMs, ongoing: false,
        blockedBy: entry.user, unblockedBy: c.user, unblockVia: c.via,
      };
    }
  }
  // No exit found ⇒ still in the state set; dwell runs to now.
  return {
    blockState, fromState: entry.from, enteredAt: entry.ts, via: entry.via, reason: entry.reason,
    unblockedAt: "", toState: "", durationMs: nowMs - enteredMs, ongoing: true,
    blockedBy: entry.user, unblockedBy: "", unblockVia: "",
  };
}

/** One fall into a P4 block: when, from/to, trigger, the portal's reason, who, and its kind. */
export interface Reversion { at: string; from: string; to: string; via: string; reason: string; user: string; kind: ReversionKind; }

/**
 * Not every fall into a block is the same event, and collapsing them loses the one
 * ops actually chases. Named on the row rather than filtered out (§8: worst first,
 * and the ordering is stated).
 */
export type ReversionKind = "regression" | "demotion" | "pre-onboarding";

/** Worst-first sort order for reversion rows (§8). */
export const REVERSION_KIND_ORDER: ReversionKind[] = ["regression", "demotion", "pre-onboarding"];

/**
 * P1/P2 fell back = regression · P3 = demotion mid-onboarding · anything else = never progressed.
 * An unknown / blank `from` state (pri null) lands in "pre-onboarding".
 */
function reversionKind(from: string): ReversionKind {
  const p = statePriority(from).pri;
  if (p !== null && p <= 2) return "regression";
  if (p === 3)              return "demotion";
  return "pre-onboarding";
}

/**
 * Every REGRESSION — a progressed merchant (P1/P2) falling back into a P4 block —
 * oldest-first. A sync bounce is not a reversion, and neither is a first block out
 * of Processing; both would report a regression that never happened.
 *
 * (Annotation: as written this returns EVERY non-sync fall into a block — all three
 * ReversionKinds, each tagged with its `kind` — not only regressions; use `regressions()`
 * for the P1/P2 subset. A Blocked→Blocked hop is excluded.)
 */
export function reversions(changes: StateChange[]): Reversion[] {
  return (changes ?? [])
    .filter(c => isBlockedState(c.to) && !isBlockedState(c.from) && !isSyncVia(c.via))
    .map(c => ({ at: c.ts, from: c.from, to: c.to, via: c.via, reason: c.reason, user: c.user, kind: reversionKind(c.from) }));
}

/** Only the true regressions — a merchant that had reached P1/P2 and fell back. */
export const regressions = (revs: Reversion[]): Reversion[] => revs.filter(r => r.kind === "regression");

/** A timestamp, or the reason it is not one. Never silently blank. */
function tsOrUnknown(iso: string): string {
  if (!iso) return "unknown — no timestamp";
  const t = new Date(iso).getTime();
  return isNaN(t) ? "unknown — timestamp unreadable" : fmtTs(iso);
}

/** "3d 4h (still blocked)" / "5h 12m → Shipped" / the reason there is no number. */
export function formatBlockedDwell(stay: BlockedStay | null): string {
  if (!stay) return "n/a — never blocked";
  const dur = formatDuration(stay.durationMs);
  if (!dur) return "unknown — timestamp unreadable";
  return stay.ongoing ? `${dur} (still blocked)` : `${dur} → ${stay.toState || "?"}`;
}

/** The five block-related DsRow columns, as rendered strings. */
export type BlockedCells = Pick<DsRow, "blockState" | "blockedAt" | "unblockedAt" | "blockedDwell" | "blockedReason">;

/** The five block columns. "Never blocked" and "not read" are different answers. */
export function blockedCells(stay: BlockedStay | null, read: boolean = true): BlockedCells {
  // read=false ⇒ UNKNOWN in words; stay=null ⇒ read and never blocked; else render the stay.
  if (!read) return {
    blockState: "unknown — Discussion not read", blockedAt: "unknown",
    unblockedAt: "unknown", blockedDwell: "unknown — Discussion not read",
    blockedReason: "unknown — Discussion not read",
  };
  if (!stay) return {
    blockState: "never blocked", blockedAt: "n/a — never blocked",
    unblockedAt: "n/a — never blocked", blockedDwell: "n/a — never blocked",
    blockedReason: "n/a — never blocked",
  };
  return {
    blockState:   stay.blockState,
    blockedAt:    tsOrUnknown(stay.enteredAt),
    unblockedAt:  stay.ongoing ? "still blocked" : tsOrUnknown(stay.unblockedAt),
    blockedDwell: formatBlockedDwell(stay),
    // The portal states the reason two ways; neither is guaranteed, so say which is missing.
    blockedReason: stay.reason || (stay.via ? `(no reason given; via ${stay.via})` : "none stated"),
  };
}

/** The four reversion-related DsRow columns. */
export type ReversionCells = Pick<DsRow, "revertCount" | "regressionCount" | "lastRevertAt" | "lastRevert">;

/**
 * The reversion columns. Two counts, because they answer different questions:
 * `revertCount` is every fall into a block; `regressionCount` is only the ones that
 * had already reached P1/P2 — the worklist. An unread Discussion is UNKNOWN in both,
 * never a count of 0.
 */
export function reversionCells(revs: Reversion[], read: boolean = true): ReversionCells {
  if (!read) return {
    revertCount: "unknown", regressionCount: "unknown", lastRevertAt: "unknown",
    lastRevert: "unknown — Discussion not read",
  };
  if (!revs.length) return {
    revertCount: 0, regressionCount: 0, lastRevertAt: "n/a — never blocked",
    lastRevert: "n/a — never blocked",
  };
  const last = revs[revs.length - 1];   // revs is oldest-first ⇒ last = newest
  return {
    revertCount:     revs.length,
    regressionCount: regressions(revs).length,
    lastRevertAt:    tsOrUnknown(last.at),
    lastRevert:      `${last.from || "?"}→${last.to} [${last.kind}]`
                   + (last.via ? ` (via ${last.via})` : "")
                   + (last.reason ? ` — ${last.reason}` : ""),
  };
}

/**
 * A row for a brand whose Discussion could not be read. Every derived column says
 * UNKNOWN in words — an unread Discussion is not a clean slate, and a 0 in the
 * reversion count would read as "never reverted".
 */
function errorRow(brand: string, err: string): DsRow {
  return {
    brand, mcp: "Error", category: "Error", goLive: "", agentReady: "", baReady: "",
    processors: "", reason: err, context: "", stateTimeline: "", mtEnteredAt: "", mtDwell: "",
    ...blockedCells(null, false), ...reversionCells([], false), reversionList: [],
  };
}

/** Render the state changes as "From→To (M/D h:mmAM)" segments joined by "  |  ". */
export function formatStateTimeline(changes: StateChange[]): string {
  return changes
    .map(c => `${c.from || "?"}→${c.to}${c.ts && fmtShort(c.ts) ? ` (${fmtShort(c.ts)})` : ""}`)
    .join("  |  ");
}

// ── Email / notification timestamps ──────────────────────────────────────────
// Each scans the Discussion oldest-first ([...items].reverse()) and returns the FIRST matching
// send, formatted with fmtTs; "" = no such send in the Discussion. Matching is by the posting
// processor (`user`) plus a keyword in the text.

/** First "go_live" email sent by email_sent_notification_processor. */
function goLiveSentAt(items: DiscItem[]): string {
  for (const item of [...items].reverse()) {
    if (item.user === "email_sent_notification_processor" &&
        item.text.toLowerCase().includes("go_live") && item.timestamp) {
      return fmtTs(item.timestamp);
    }
  }
  return "";
}

/** First "agent_ready" email sent by email_sent_notification_processor. */
function agentReadySentAt(items: DiscItem[]): string {
  for (const item of [...items].reverse()) {
    if (item.user === "email_sent_notification_processor" &&
        item.text.toLowerCase().includes("agent_ready") && item.timestamp) {
      return fmtTs(item.timestamp);
    }
  }
  return "";
}

/** First "ba_ready" notification posted by notification_service. */
function baReadySentAt(items: DiscItem[]): string {
  for (const item of [...items].reverse()) {
    if (item.user === "notification_service" &&
        item.text.toLowerCase().includes("ba_ready") && item.timestamp) {
      return fmtTs(item.timestamp);
    }
  }
  return "";
}

/**
 * Derive category from structured API items (newest-first array).
 *
 * Answers the tab's original question — "did the MCP → BA upgrade processor fire, and if
 * not, what in the Discussion explains it?" — with one category + a sentence. First match
 * wins, in this order: MCP triggered → email sent × uninstall/reinstall combinations →
 * email sent without uninstall (bulk move / reached MT-Flighting-Shipped / other) →
 * uninstall without email → automation-only variants (tests passed, bulk move) → nothing.
 * Keyed on processor user names, which are the portal's automation identities.
 * An empty list reads "No Activity Found" — the caller has already decided it was READ.
 */
function deriveCategory(items: DiscItem[]): { mcp: "Yes" | "No"; category: string; reason: string } {
  if (!items.length) {
    return { mcp: "No", category: "No Activity Found", reason: "Discussion is empty — no entries found." };
  }

  const uniqueUsers   = new Set(items.map(it => it.user));
  const hasMcp        = uniqueUsers.has("mcp_to_ba_upgrade_processor");
  const hasEmailSent  = uniqueUsers.has("email_sent_notification_processor");

  // Status changes in chronological order (items are newest-first)
  const statusChanges = items.filter(it => it.type === "status_change").reverse();
  // Destination of the newest status change. Only the QUOTED form is read here
  // (`to "Shipped"`); the unquoted CamelCase form yields "" (parseStatusChanges handles both).
  const currentStatus = (() => {
    if (!statusChanges.length) return "";
    const m = statusChanges[statusChanges.length - 1].text.match(/to "([^"]+)"/);
    return m ? m[1] : "";
  })();

  const wasUninstalled = items.some(
    it => it.type === "status_change" && /merchant uninstalled/i.test(it.text),
  );
  const wasReinstalled = items.some(it => /reinstall_check/i.test(it.text));

  // Unique processors list (preserving first-seen order, oldest-first = reversed)
  const seen = new Set<string>();
  const processors: string[] = [];
  for (const it of [...items].reverse()) {
    if (it.user && !seen.has(it.user)) { seen.add(it.user); processors.push(it.user); }
  }


  // ── Categories, first match wins ──
  if (hasMcp) {
    return { mcp: "Yes", category: "MCP Triggered",
      reason: `mcp_to_ba_upgrade_processor was triggered. Current status: "${currentStatus}".` };
  }

  if (hasEmailSent && wasUninstalled && wasReinstalled) {
    return { mcp: "No", category: "Sent → Uninstalled → Reinstalled, No Re-trigger",
      reason: `Email sent (email_sent_notification_processor), then merchant uninstalled, then reinstalled via reinstall_check. ` +
              `mcp_to_ba_upgrade_processor was NOT re-triggered. Current status: "${currentStatus}".` };
  }

  if (hasEmailSent && wasUninstalled && !wasReinstalled) {
    return { mcp: "No", category: "Sent → Uninstalled (No Reinstall)",
      reason: `Email sent, then merchant uninstalled. No reinstall detected. Current status: "${currentStatus}".` };
  }

  if (hasEmailSent && !wasUninstalled) {
    const hasBulkChange = statusChanges.some(it => /bulk_status_change/i.test(it.text));
    if (hasBulkChange) {
      return { mcp: "No", category: "go_live Sent → Bulk Status Change (No MCP)",
        reason: `go_live email was sent (email_sent_notification_processor), then brand was manually moved ` +
                `to Merchant Testing via bulk_status_change, bypassing mcp_to_ba_upgrade_processor. ` +
                `Current status: "${currentStatus}".` };
    }
    if (["Merchant Testing", "Flighting", "Shipped"].includes(currentStatus)) {
      return { mcp: "No", category: `go_live Sent → ${currentStatus} (No MCP)`,
        reason: `go_live email was sent (email_sent_notification_processor). Brand reached "${currentStatus}" ` +
                `but mcp_to_ba_upgrade_processor was never triggered.` };
    }
    const sentBy = processors.filter(p => p.includes("email_sent"));
    return { mcp: "No", category: `go_live Sent, No MCP (Status: ${currentStatus || "?"})`,
      reason: `Email sent by: ${sentBy.join(", ")}. mcp_to_ba_upgrade_processor not triggered. Current status: "${currentStatus}".` };
  }

  if (wasUninstalled && wasReinstalled && !hasEmailSent) {
    return { mcp: "No", category: "Reinstalled, No Email Sent",
      reason: `Merchant reinstalled (reinstall_check) but no email was ever sent. Current status: "${currentStatus}".` };
  }

  if (wasUninstalled && !wasReinstalled) {
    return { mcp: "No", category: "App Uninstalled",
      reason: `Merchant uninstalled and has not reinstalled. Current status: "${currentStatus}".` };
  }

  if (processors.length > 0) {
    const hasTestsPass  = statusChanges.some(it => /tests_finished_pass/i.test(it.text));
    const hasBulkChange = statusChanges.some(it => /bulk_status_change/i.test(it.text));
    if (hasTestsPass && hasBulkChange) {
      return { mcp: "No", category: "Tests Passed → Bulk Status Change (No Email)",
        reason: `Tests passed (tests_finished_pass) but no email was ever sent. ` +
                `Brand was manually moved via bulk_status_change. Current status: "${currentStatus}".` };
    }
    if (hasTestsPass) {
      return { mcp: "No", category: "Tests Passed, No Email Sent",
        reason: `Tests passed (tests_finished_pass) but no email_sent_notification_processor found — ` +
                `email was never sent. Current status: "${currentStatus}".` };
    }
    if (hasBulkChange) {
      return { mcp: "No", category: "Bulk Status Change Only (No Email, No MCP)",
        reason: `Brand was manually moved via bulk_status_change. No email sent and MCP not triggered. ` +
                `Current status: "${currentStatus}".` };
    }
    return { mcp: "No", category: `Automation Only, No Email/MCP (Status: ${currentStatus || "?"})`,
      reason: `Processors fired but no email sent and no MCP triggered. ` +
              `Processors: ${processors.slice(0, 5).join(", ")}. Current status: "${currentStatus}".` };
  }

  return { mcp: "No", category: "No Activity Found",
    reason: `No recognizable automation in discussion. Current status: "${currentStatus}".` };
}

/**
 * Read the FIRST sheet of an uploaded CSV/XLSX (SheetJS sniffs the format from the bytes).
 * Headers come from the first data row's keys; blank cells become "" (defval).
 */
function parseCsvOrXlsx(buf: Buffer): { headers: string[]; rows: Record<string, string>[] } {
  const wb = XLSX.read(buf, { type: "buffer" });
  const ws = wb.Sheets[wb.SheetNames[0]];
  const rows = XLSX.utils.sheet_to_json<Record<string, string>>(ws, { defval: "" });
  return { headers: rows.length ? Object.keys(rows[0]) : [], rows };
}

// ── Scraper core ──────────────────────────────────────────────────────────────
// The uploaded-list run: attach to the debug Chrome, read each adID's Discussion through
// the page's request context (cookies shared), build a DsRow, stream it over SSE.

/**
 * Scrape the Discussion of each adID in `brands`, sequentially. Stores the rows in
 * `dsResults` for /ds/export and emits row / log / done (or error / cancelled) events.
 * A merchant whose Discussion cannot be read gets errorRow() — UNKNOWN in every column.
 */
async function runScraper(
  brands:    string[],
  broadcast: BroadcastFn,
): Promise<void> {
  const log = (text: string, cls: "ok" | "err" | "info" | "warn" = "info") =>
    broadcast("ds", { type: "log", text, cls });

  // Use `any` for Playwright types to avoid version-mismatch TS errors
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let pw: any;
  try { pw = require("playwright-core"); } catch {
    try { pw = require("@playwright/test"); } catch (e) {
      throw new Error("Playwright not available: " + String(e));
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let browser: any = null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let page: any    = null;

  // (Re)attach to the debug Chrome and park the first tab on the portal. Throws on failure.
  const connect = async () => {
    browser = await attachDebugChrome(pw, undefined, CDP_URL);   // HUB_CHROME=v2 ⇒ the hub's own tab (debug-chrome.ts)
    const ctx = browser.contexts()[0];
    if (!ctx) throw new Error("no browser context");
    // 2026-12-11: reuse a tab already on the portal (the index run's rule). Taking the FIRST tab
    // drove whatever the user had there — a New Tab page aborts the navigation (net::ERR_ABORTED),
    // and the run died reading "Chrome not reachable". No portal tab ⇒ a NEW tab, never one of theirs.
    page = ctx.pages().find((pg: { url: () => string }) => pg.url().includes(PORTAL_HOST)) ?? await ctx.newPage();
    if (!page.url().includes(PORTAL_HOST)) {
      await page.goto(PORTAL_URL, { timeout: 20000, waitUntil: "domcontentloaded" });
      await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {});
    }
    log("Connected to Chrome (session ready)", "ok");
  };

  try {
    await connect();
  } catch (e) {
    const msg = String(e).split("\n")[0].slice(0, 200);
    // Say which step failed: attaching to Chrome, or opening the portal in it.
    const attached = !!browser;
    log(attached ? `Chrome is reachable, but the MerchantPortal portal tab could not be opened: ${msg}`
                 : `Cannot connect to Chrome: ${msg}`, "err");
    log(attached ? "Open MerchantPortal in the debug Chrome (and sign in), then try again"
                 : "Start Chrome with --remote-debugging-port=9222 and try again", "warn");
    broadcast("ds", { type: "error", message: attached ? "MerchantPortal portal tab could not be opened in the debug Chrome" : "Chrome not reachable on port 9222" });
    return;
  }

  // GET one merchant's Discussion. 200 ⇒ items (newest first); any other status throws and
  // the caller writes an UNKNOWN errorRow. NB the adID is not URL-encoded here.
  const fetchDiscussion = async (brand: string): Promise<DiscItem[]> => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const resp: any = await page.request.fetch(DISC_API + brand, { timeout: 15000 });
    if (resp.status() === 200) return resp.json() as Promise<DiscItem[]>;
    // 404 is read as "no Discussion" (empty, i.e. READ) — it then renders as
    // "No Activity Found" / "never blocked", not as UNKNOWN.
    if (resp.status() === 404) return [];
    throw new Error(`API ${resp.status()} for ${brand}`);
  };

  const results: DsRow[] = [];
  const total = brands.length;

  // Sequential on purpose (one request at a time against the portal); cancel is checked per merchant.
  for (let i = 0; i < brands.length; i++) {
    if (dsCancelFlag) {
      log("Run cancelled by user", "warn");
      broadcast("ds", { type: "cancelled" });
      break;
    }

    const brand = brands[i];
    log(`[${i + 1}/${total}] ${brand}`);

    // Reconnect if page dropped
    try {
      if (!page || page.isClosed()) throw new Error("page closed");
    } catch {
      try {
        log("Page closed — reconnecting…", "warn");
        await connect();
      } catch (e) {
        const err = String(e).split("\n")[0].slice(0, 120);
        log(`Reconnect failed: ${err}`, "err");
        const row = errorRow(brand, err);
        results.push(row);
        broadcast("ds", { type: "row", index: i + 1, total, ...row });
        continue;
      }
    }

    try {
      const items = await fetchDiscussion(brand);
      const { mcp, category, reason } = deriveCategory(items);
      const goLive     = goLiveSentAt(items);
      const agentReady = agentReadySentAt(items);
      const baReady    = baReadySentAt(items);

      // Build processors list (unique users, chronological order)
      const seen = new Set<string>();
      const procs: string[] = [];
      for (const it of [...items].reverse()) {
        if (it.user && !seen.has(it.user)) { seen.add(it.user); procs.push(it.user); }
      }

      // Raw verbose timeline (context) + clean From→To (when) state timeline
      const timeline = items
        .filter(it => it.type === "status_change")
        .reverse()
        .map(it => it.text)
        .join(" | ");
      // All derived columns come from the ONE parsed change list (the shared parsers above).
      const changes       = parseStatusChanges(items);
      const stateTimeline = formatStateTimeline(changes);
      const mt            = merchantTestingStay(changes);
      const blocked       = blockedStay(changes);
      const revs          = reversions(changes);

      const row: DsRow = {
        brand,
        mcp,
        category,
        goLive,
        agentReady,
        baReady,
        processors: procs.length > 0 ? procs.join(", ") : "none",
        reason,
        context:    timeline.slice(0, 500) || "none",
        stateTimeline: stateTimeline || "none",
        mtEnteredAt:   mt ? fmtTs(mt.enteredAt) : "",
        mtDwell:       formatMtDwell(mt),
        ...blockedCells(blocked),
        ...reversionCells(revs),
        reversionList: revs,
      };
      results.push(row);
      broadcast("ds", { type: "row", index: i + 1, total, ...row });
      log(`  [${category}]`, mcp === "Yes" ? "ok" : "warn");

    } catch (e) {
      const err = String(e).split("\n")[0].slice(0, 120);
      log(`  ERROR: ${err}`, "err");
      const row = errorRow(brand, err);
      results.push(row);
      broadcast("ds", { type: "row", index: i + 1, total, ...row });
    }
  }

  // Kept for /ds/export (also after a cancel — partial results are exportable).
  dsResults = results;

  // NB `total` is the input size; after a cancel mcp + noMcp + errors < total.
  const stats = {
    total,
    mcp:    results.filter(r => r.mcp === "Yes").length,
    noMcp:  results.filter(r => r.mcp === "No").length,
    errors: results.filter(r => r.mcp === "Error").length,
  };

  log(`Done — ${stats.mcp} MCP  |  ${stats.noMcp} No MCP  |  ${stats.errors} Errors`, "ok");
  broadcast("ds", { type: "done", stats });
}

// ── Excel builder ─────────────────────────────────────────────────────────────

/**
 * Build the Discussion workbook: All Results · No MCP · (further sheets below — reversions,
 * categories). `fields` and `headers` are parallel arrays — keep them in step when adding a column.
 */
export function buildDsExcel(results: DsRow[]): Buffer {
  const wb = XLSX.utils.book_new();

  // ── Sheet 1: All results ───────────────────────────────────────────────────
  const fields: (keyof DsRow)[] = ["brand", "mcp", "category", "stateTimeline", "mtEnteredAt", "mtDwell",
    "blockState", "blockedAt", "unblockedAt", "blockedDwell", "blockedReason",
    "revertCount", "regressionCount", "lastRevertAt", "lastRevert",
    "goLive", "agentReady", "baReady", "processors", "reason", "context"];
  const headers = ["Brand", "MCP", "Category", "State Timeline", "Merchant Testing Since", "Time in Merchant Testing",
    "Block State", "Blocked Since", "Unblocked At", "Time Blocked", "Why Blocked",
    "Blocks (all)", "…of which regressions", "Last Blocked At", "Last Block Event",
    "Email Sent (go_live)", "Email Sent (agent_ready)", "BA Ready Notif.", "Processors Found", "Root Cause / Reason", "Processor Context"];

  const aoa = [
    headers,
    ...results.map(r => fields.map(f => r[f])),
  ];
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws["!cols"] = [{ wch: 45 }, { wch: 6 }, { wch: 28 }, { wch: 70 }, { wch: 24 }, { wch: 24 },
    { wch: 26 }, { wch: 24 }, { wch: 24 }, { wch: 24 }, { wch: 55 },
    { wch: 12 }, { wch: 20 }, { wch: 24 }, { wch: 60 },
    { wch: 22 }, { wch: 22 }, { wch: 22 }, { wch: 45 }, { wch: 70 }, { wch: 80 }];
  XLSX.utils.book_append_sheet(wb, ws, "All Results");

  // ── Sheet 2: No MCP only (the stuck ones) ─────────────────────────────────
  const noMcpRows = results.filter(r => r.mcp === "No");
  const ws2 = XLSX.utils.aoa_to_sheet([
    headers,
    ...noMcpRows.map(r => fields.map(f => r[f])),
  ]);
  ws2["!cols"] = ws["!cols"] as XLSX.ColInfo[];
  XLSX.utils.book_append_sheet(wb, ws2, "Stuck (No MCP)");


  // ── Sheet 3: State Reversions ─────────────────────────────────────────────
  // One row per fall into a P4 block, with its timestamp and the portal's own reason.
  // Written even when EMPTY, so "no rows" reads as *nothing was blocked*, not *the
  // scan never ran*.
  //
  // Every event is LISTED and CLASSIFIED rather than filtered (§8: worst first, and
  // the ordering is stated). Filtering to regressions only was measured against 80
  // live blocked merchants and showed 1 row — a sheet that reads "nothing happened"
  // while 2,844 merchants sit blocked is worse than no sheet.
  //   regression     — had reached Shipped / Flighting / Merchant Testing (P1/P2)
  //   demotion       — was mid-onboarding in Processing (P3)
  //   pre-onboarding — never progressed (Waitlisted · Pending Analysis · Bug Fixing …)
  const kindRank = (k: ReversionKind) => REVERSION_KIND_ORDER.indexOf(k);
  const revHeaders = ["Brand", "Kind", "#", "Blocked From", "Blocked Into", "When", "Why (portal)", "Via", "By",
                      "Block State (now)", "Blocked Since", "Unblocked At", "Time Blocked", "Blocks (all)", "…regressions"];
  const revRows: (string | number)[][] = [];
  for (const r of results) {
    (r.reversionList ?? []).forEach((rv, idx) => {
      revRows.push([
        r.brand, rv.kind, idx + 1, rv.from || "?", rv.to, fmtTs(rv.at),
        rv.reason || (rv.via ? `(no reason given; via ${rv.via})` : "none stated"), rv.via || "—", rv.user || "—",
        r.blockState, r.blockedAt, r.unblockedAt, r.blockedDwell, r.revertCount, r.regressionCount,
      ]);
    });
  }
  // Worst first: regression → demotion → pre-onboarding, then newest event first.
  // NB the tie-break compares the FORMATTED "M/D/YYYY, h:mm:ss AM" strings lexically, which is
  // not chronological across months/years (e.g. "9/1/…" sorts after "12/1/…").
  revRows.sort((a, b) =>
    kindRank(a[1] as ReversionKind) - kindRank(b[1] as ReversionKind) ||
    String(b[5]).localeCompare(String(a[5])));

  // Footer reconciliation: events per kind, brands with events, brands in a block with no
  // parseable entry event, and brands whose Discussion was not read (UNKNOWN, counted apart).
  const byKind = (k: ReversionKind) => revRows.filter(x => x[1] === k).length;
  const blockedBrands = results.filter(r => (r.reversionList ?? []).length > 0).length;
  const blockedNoEvent = results.filter(
    r => (r.reversionList ?? []).length === 0 && r.blockState !== "never blocked" && !/^unknown/.test(r.blockState),
  ).length;
  const notRead = results.filter(r => /^unknown/.test(r.blockState)).length;

  const ws3 = XLSX.utils.aoa_to_sheet([
    revHeaders,
    ...revRows,
    [],
    [`${revRows.length} block event(s) across ${blockedBrands} brand(s) — ${byKind("regression")} regression, ${byKind("demotion")} demotion, ${byKind("pre-onboarding")} pre-onboarding.`],
    [`Kind = the band the merchant was in BEFORE the block. "regression" (was Shipped / Flighting / Merchant Testing) is the worklist; the other two are listed so a count is never silently dropped.`],
    [`A flighting_sync / brand_data_sql_sync flip into a block is reconciliation noise, NOT a block event, and is excluded. The exit back out is never filtered — a merchant is routinely un-blocked by flighting_sync.`],
    [`${blockedNoEvent} brand(s) show a block state with no parseable transition — see All Results → Block State. Their Discussion recorded no status_change for it.`],
    [`${notRead} brand(s) had an unreadable Discussion — UNKNOWN, not "never blocked". They are on All Results with the reason.`],
  ]);
  ws3["!cols"] = [{ wch: 45 }, { wch: 16 }, { wch: 4 }, { wch: 20 }, { wch: 22 }, { wch: 24 }, { wch: 60 }, { wch: 26 }, { wch: 30 },
                  { wch: 26 }, { wch: 24 }, { wch: 24 }, { wch: 24 }, { wch: 12 }, { wch: 14 }];
  XLSX.utils.book_append_sheet(wb, ws3, "State Reversions");

  // ── Sheet 4: Category breakdown ────────────────────────────────────────────
  const categoryCounts: Record<string, number> = {};
  for (const r of results) {
    categoryCounts[r.category] = (categoryCounts[r.category] ?? 0) + 1;
  }
  const now     = new Date();
  const dateStr = `${String(now.getMonth() + 1).padStart(2,"0")}${String(now.getDate()).padStart(2,"0")}${now.getFullYear()}`;
  const mcp     = results.filter(r => r.mcp === "Yes").length;
  const noMcp   = results.filter(r => r.mcp === "No").length;
  const errors  = results.filter(r => r.mcp === "Error").length;

  const ws4 = XLSX.utils.aoa_to_sheet([
    ["MerchantPortal Discussion Scraper — Summary"],
    ["Generated", dateStr],
    [],
    ["Total brands",   results.length],
    ["MCP triggered",  mcp],
    ["No MCP (stuck)", noMcp],
    ["Errors",         errors],
    [],
    ["Root Cause Category", "Count"],
    ...Object.entries(categoryCounts).sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, v]),
  ]);
  ws4["!cols"] = [{ wch: 40 }, { wch: 10 }];
  XLSX.utils.book_append_sheet(wb, ws4, "Summary");

  return writeXlsx(wb);
}

// ── Realtime brand list (Ready for Merchant, optional Self Serve) ─────────────
// Pages /portal-api/merchants?status=Ready for Merchant[&batch=Self Serve] over the
// authenticated CDP session — same rule as the MCP live load.

/**
 * Pull every Ready-for-Merchant adID (optionally Self Serve batch only) from the live portal.
 * Uses CdpTab (raw CDP) rather than connectOverCDP. Re-asserts status/batch client-side (§6).
 * @returns `{ brands }` (de-duplicated adIDs) or `{ brands: [], fatal }` after broadcasting
 *   the error. Failed list pages are logged as INCOMPLETE but the partial list is still returned.
 *   The tab is always closed (only actually closed if we opened it).
 */
async function fetchRfmBrands(
  selfServe: boolean,
  broadcast: BroadcastFn,
): Promise<{ brands: string[]; fatal?: string }> {
  const log = (text: string, cls: "ok" | "err" | "info" | "warn" = "info") =>
    broadcast("ds", { type: "log", text, cls });

  // Raw CDP into the signed-in portal tab — Playwright's connectOverCDP hangs on this
  // Chrome's Gemini targets (cdp-raw.ts), which is how Load Live came back with nothing.
  let tab: CdpTab;
  try {
    tab = await CdpTab.attachOrOpen(PORTAL_HOST, PORTAL_URL);
    if (tab.owned) {   // a fresh tab: let the SPA establish its session first
      // Poll readyState for up to ~15s (30 × 500 ms); proceed either way.
      for (let i = 0; i < 30; i++) {
        if (await tab.eval<boolean>(`document.readyState === "complete"`).catch(() => false)) break;
        await new Promise(r => setTimeout(r, 500));
      }
    }
    log("Connected to authenticated Chrome session (port 9222)", "ok");
  } catch (e) {
    const msg = "Authentication/Debugging Port Connection Failed";
    log(`${msg}: ${String(e).split("\n")[0].slice(0, 160)}`, "err");
    broadcast("ds", { type: "error", message: msg });
    return { brands: [], fatal: msg };
  }
  // try/finally (body not re-indented) guarantees tab.close() on every exit below.
  try {

  // In-page fetch through the signed-in tab; null = not 200 JSON (UNKNOWN).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const getJson = (url: string): Promise<any | null> => tab.fetchJson(url);

  const PAGE_SIZE = 100;
  const filter = `status=${encodeURIComponent("Ready for Merchant")}${selfServe ? `&batch=${encodeURIComponent("Self Serve")}` : ""}`;
  const listUrl = (p: number) => `${BRANDS_API}?${filter}&page=${p}&pageSize=${PAGE_SIZE}`;

  const first = await getJson(listUrl(1));
  if (!first || !Array.isArray(first.items)) {
    const msg = "Brand list fetch failed — sign in to SemanticIQ in the Chrome window, then re-run.";
    log(msg, "err");
    broadcast("ds", { type: "error", message: msg });
    return { brands: [], fatal: msg };
  }
  const totalCount = Number(first.totalCount) || first.items.length;
  const pages = Math.max(1, Math.ceil(totalCount / PAGE_SIZE));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const items: any[] = [...first.items];
  broadcast("ds", { type: "live_list", loaded: items.length, total: totalCount });
  // Remaining pages sequentially; a failed page is remembered and reported, never silent.
  const failedPages: number[] = [];
  for (let p = 2; p <= pages; p++) {
    const j = await getJson(listUrl(p));
    if (j && Array.isArray(j.items)) items.push(...j.items); else failedPages.push(p);
    broadcast("ds", { type: "live_list", loaded: items.length, total: totalCount });
  }
  // §6: a filter the portal did not understand answers 200 with the whole fleet — re-assert.
  const norm2 = (s: unknown) => String(s ?? "").replace(/\s+/g, "").toLowerCase();
  const kept = items.filter(it => norm2(it.Status ?? it.status) === "readyformerchant"
    && (!selfServe || norm2(it.Batch ?? it.batch) === "selfserve"));
  if (kept.length < items.length) log(`Dropped ${items.length - kept.length} row(s) outside Ready for Merchant${selfServe ? " / Self Serve" : ""} — the portal ignored part of the filter`, "warn");
  const brands = [...new Set(kept.map(it => String(it.AdID ?? it.adID ?? "").trim()).filter(Boolean))];
  if (failedPages.length) log(`INCOMPLETE: ${failedPages.length} page(s) failed (${failedPages.join(", ")}) — ${brands.length} of ${totalCount} loaded`, "err");
  log(`Loaded ${brands.length} of ${totalCount} Ready for Merchant brands${selfServe ? " (Self Serve)" : ""}`, brands.length === totalCount ? "ok" : "warn");
  return { brands };
  } finally { await tab.close(); }
}

// ── Module factory ────────────────────────────────────────────────────────────

/**
 * Build the Discussion Scraper module (called once by hub-server.ts). State lives at module
 * level (dsRunning / dsResults / dsBrands) rather than in this closure.
 */
export function createDsModule(broadcast: BroadcastFn) {

  /**
   * `/ds/*` routes: upload · live · run · cancel · export · status · check-cdp · launch-chrome.
   * Returns true when handled. Long work (live pull, scrape) answers immediately and streams
   * over SSE (ns "ds").
   */
  async function handleRoute(
    method:   string,
    pathname: string,
    req:      http.IncomingMessage,
    res:      http.ServerResponse,
  ): Promise<boolean> {

    // POST /ds/upload — parse CSV/XLSX, detect adID column, return brand list.
    // ?selfServe=1 filters to rows whose Batch column == "Self Serve".
    if (method === "POST" && pathname === "/ds/upload") {
      try {
        // Matches "?selfServe=1" / "&selfServe=1" (not "selfServe=10").
        const selfServe = /[?&]selfServe=1(\b|&|$)/.test(req.url ?? "");
        const buf = await readBodyBuffer(req);
        const { headers, rows } = parseCsvOrXlsx(buf);
        if (rows.length === 0) { jsonRes(res, 400, { error: "File has no data rows" }); return true; }

        const adIdKey  = findAdIdKey(headers);
        const batchKey = headers.find(h => norm(h) === "batch") ?? "";
        const total    = rows.length;
        const selfServeCount = batchKey
          ? rows.filter(r => norm(String(r[batchKey] ?? "")) === "selfserve").length
          : 0;

        // Self Serve filter only applies when the sheet HAS a Batch column; otherwise every row
        // is used and the response says so (`selfServeOnly: false`).
        const used = (selfServe && batchKey)
          ? rows.filter(r => norm(String(r[batchKey] ?? "")) === "selfserve")
          : rows;

        const brands = used
          .map(r => String(r[adIdKey] ?? "").trim())
          .filter(Boolean);

        dsBrands = brands;
        jsonRes(res, 200, {
          headers, adIdKey, batchKey, brands, count: brands.length,
          total, selfServeCount,
          hasBatchCol:  !!batchKey,
          selfServeOnly: selfServe && !!batchKey,
        });
      } catch (e) {
        jsonRes(res, 400, { error: String(e instanceof Error ? e.message : e) });
      }
      return true;
    }

    // POST /ds/live — pull Ready-for-Merchant brands live from the API.
    // ?selfServe=1 adds the Self Serve batch filter. Sets dsBrands (the scraper
    // then runs over them, same as an uploaded list).
    if (method === "POST" && pathname === "/ds/live") {
      if (dsRunning) { jsonRes(res, 409, { error: "Run already in progress" }); return true; }
      const selfServe = /[?&]selfServe=1(\b|&|$)/.test(req.url ?? "");
      jsonRes(res, 200, { started: true });

      // NB dsRunning is checked above but not set here, so two live pulls can overlap.
      fetchRfmBrands(selfServe, broadcast)
        .then(({ brands, fatal }) => {
          if (fatal) return;   // error already broadcast
          dsBrands = brands;
          broadcast("ds", { type: "live_done", brands, count: brands.length, selfServe });
        })
        .catch(e => broadcast("ds", { type: "error", message: String(e).split("\n")[0] }));
      return true;
    }

    // POST /ds/run — start scraping
    if (method === "POST" && pathname === "/ds/run") {
      if (dsRunning) { jsonRes(res, 409, { error: "Run already in progress" }); return true; }

      // Body `{ brands: [...] }` overrides the last upload / live pull; an empty or non-JSON
      // body is tolerated (resolves {}), falling back to dsBrands.
      let brands = dsBrands;
      try {
        const body = await new Promise<unknown>((resolve, reject) => {
          const chunks: Buffer[] = [];
          req.on("data", c => chunks.push(c as Buffer));
          req.on("end",  () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString())); } catch { resolve({}); }});
          req.on("error", reject);
        }) as { brands?: string[] };
        if (body.brands && Array.isArray(body.brands)) brands = body.brands;
      } catch { /* use dsBrands */ }

      if (brands.length === 0) { jsonRes(res, 400, { error: "No brands to scan" }); return true; }

      dsRunning    = true;
      dsCancelFlag = false;
      dsResults    = [];
      jsonRes(res, 200, { started: true, count: brands.length });

      runScraper(brands, broadcast)
        .catch(e => broadcast("ds", { type: "error", message: String(e).split("\n")[0] }))
        .finally(() => { dsRunning = false; });
      return true;
    }

    // POST /ds/cancel
    if (method === "POST" && pathname === "/ds/cancel") {
      dsCancelFlag = true;
      jsonRes(res, 200, { cancelled: true });
      return true;
    }

    // GET /ds/export — return Excel
    if (method === "GET" && pathname === "/ds/export") {
      if (dsResults.length === 0) { jsonRes(res, 404, { error: "No results to export" }); return true; }
      const now = new Date();
      const fn  = `${String(now.getMonth()+1).padStart(2,"0")}${String(now.getDate()).padStart(2,"0")}${now.getFullYear()}_MerchantPortal_Discussion.xlsx`;
      const buf = buildDsExcel(dsResults);
      res.writeHead(200, {
        "Content-Type":        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="${fn}"`,
        "Content-Length":      buf.length,
      });
      res.end(buf);
      return true;
    }

    // GET /ds/status
    if (method === "GET" && pathname === "/ds/status") {
      jsonRes(res, 200, { running: dsRunning, count: dsResults.length });
      return true;
    }

    // GET /ds/check-cdp — returns { ready: bool }
    // ready = the debug Chrome answers /json/version (says nothing about the MerchantPortal sign-in).
    if (method === "GET" && pathname === "/ds/check-cdp") {
      if (demoOn()) { jsonRes(res, 200, { ready: true }); return true; }   // sample-data mode: no debug Chrome needed
      const ready = await new Promise<boolean>(resolve => {
        http.get("https://example.invalid", r => {
          resolve(r.statusCode === 200);
          r.resume();
        }).on("error", () => resolve(false));
      });
      jsonRes(res, 200, { ready });
      return true;
    }

    // POST /ds/launch-chrome — open Chrome with --remote-debugging-port=9222
    if (method === "POST" && pathname === "/ds/launch-chrome") {
      if (demoOn()) { jsonRes(res, 200, { launched: false, reason: "sample_data_mode" }); return true; }
      // No shadow mode: the same window-on-screen launch as /mcp/launch-chrome (2026-12-23 — start it, replace a leftover
      // headless one, or bring a hidden / minimized one forward). Lazy: product-index imports this module.
      if (!hiddenMode()) {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { openDebugChrome } = require("./product-index") as typeof import("./product-index");
        jsonRes(res, 200, await openDebugChrome());
        return true;
      }
      // Check if CDP is already available
      const cdpReady = await new Promise<boolean>(resolve => {
        http.get("https://example.invalid", r => {
          resolve(r.statusCode === 200);
          r.resume();
        }).on("error", () => resolve(false));
      });

      if (cdpReady) {
        jsonRes(res, 200, { launched: false, reason: "already_running" });
        return true;
      }

      // Windows install locations tried in order: Chrome (64/32-bit), then Edge (also Chromium).
      const chromePaths = [
        "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
        "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
        "C:\\Program Files (x86)\\\\Edge\\Application\\msedge.exe",
        "C:\\Program Files\\\\Edge\\Application\\msedge.exe",
      ];

      // Dedicated profile dir so this instance is separate from the user's running Chrome
      const debugProfileDir = path.join(os.tmpdir(), "chrome-debug-rfm");

      let launched = false;
      for (const chromePath of chromePaths) {
        if (fs.existsSync(chromePath)) {
          cp.spawn(chromePath, [
            ...DEBUG_CHROME_FLAGS,
            `--user-data-dir=${debugProfileDir}`,
            PORTAL_URL,
          ], {
            detached: true,
            stdio: "ignore",
            windowsHide: false,
          }).unref();
          launched = true;
          break;
        }
      }

      // None found on disk ⇒ let the Windows shell resolve "chrome" from the registry/PATH.
      // `launched` is then reported true without knowing whether it started.
      if (!launched) {
        cp.exec(
          `start chrome ${DEBUG_CHROME_FLAGS.map(f => `"${f}"`).join(" ")} "--user-data-dir=${debugProfileDir}" "${PORTAL_URL}"`,
          { windowsHide: false },
        );
        launched = true;
      }

      jsonRes(res, 200, { launched });
      return true;
    }

    return false;
  }

  return { handleRoute };
}
