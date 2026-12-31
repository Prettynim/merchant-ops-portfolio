/**
 * tools/modules/case-log.ts
 *
 * Daily merchant case-resolution collector for the MCP Hub.
 *
 * Each in-scope MCP merchant is modelled as a support "case". On every live
 * enrichment run, snapshotCaseLog() diffs the current per-merchant verdict
 * against the last state recorded in tools/data/case-log.csv and appends only
 * lifecycle *changes* — so the log is an append-only history, not a per-run dump.
 *
 * Verdict → Current_Status map (confirmed with ops):
 *   pass                   → Resolved
 *   failed                 → Open
 *   not_reached            → Not Started   (index not attempted — portal "Skipped")
 *   fetch_error | unknown  → In Progress   (indeterminate — could not read state)
 *
 * Case_Created_Timestamp is the moment a merchant FIRST entered a non-resolved
 * state (the readiness API has no per-merchant case-open time). It carries
 * forward across status changes until the case resolves. A merchant that is
 * already `pass` with no prior open case is not logged (nothing to resolve).
 *
 * Schema: Merchant_ID,Case_Created_Timestamp,Case_Status_Timestamp,Current_Status
 *
 * ── Where it sits ────────────────────────────────────────────────────────────────
 * `mcp-validation.ts` (hub MCP tab, SSE ns "mcp") calls `snapshotCaseLog` after a live MCP
 * index run (with `inRun` for a split run — §2d) and serves `dailyStats` /
 * `buildDailyReportCsv` to the GUI; the `npm run case-report` CLI prints `buildDailyReport`.
 * `isoNow` (local-time ISO) is also the timestamp helper for index-snapshot.ts and
 * retrigger-outcomes.ts. The verdict here is the PiRow's Product Index verdict
 * (`product-index.ts`). Rules: OPERATING-RULES.md §2 (a merchant still in the pull but out
 * of scope closes as `Deferred`, never `Upgraded to BA`; the case log stays MCP-only, §7f),
 * §2d (split runs close only their own population).
 * Vocabulary: adID = advertiser ID (the merchant key); "BA" = Shopping Agent, the experience
 * a merchant graduates to when it leaves the MCP pull.
 *
 * Reading order: CaseStatus / TERMINAL → snapshotCaseLog (the writer) → collectDailyData
 * (the shared reader behind the three report formats).
 */

import * as fs   from "fs";
import * as path from "path";
import { isClientBlocked, type PiRow, type Verdict } from "../../../tools/modules/product-index";

// Resolved per call, not at load: `CASE_LOG_PATH` lets a test write a temp file even when
// another spec in the same worker already loaded this module.
const logPath = (): string => process.env.CASE_LOG_PATH || path.join(__dirname, "..", "data", "case-log.csv");
/** The CSV header line (written once, when the file is new or empty). */
const HEADER   = "Merchant_ID,Case_Created_Timestamp,Case_Status_Timestamp,Current_Status";

/** Every status a case can be in. Terminal ones are listed in TERMINAL below. */
export type CaseStatus = "Open" | "In Progress" | "Not Started" | "Resolved" | "Upgraded to BA" | "Deferred" | "Client Blocked";

/** One CSV row. Timestamps are local-time `isoNow()` strings (so they sort lexically). */
export interface CaseLogRow { merchant: string; created: string; statusTs: string; status: CaseStatus; }

/**
 * Terminal (closed) case statuses. A case leaves the active backlog by a manual pass
 * (`Resolved`), by graduating out of MCP scope — it stops appearing in the MerchantPortal
 * pull entirely (`Upgraded to BA`) — by being `Deferred`: the merchant is not live
 * (rollout 0%, not Shipped/Flighting) so enrichment is not expected yet and it is not a
 * case to work — or by being `Client Blocked`: its ProductIngestion failed on a
 * credential error only the merchant can fix by re-authorizing (re-OAuth) their store
 * ("WooCommerce credentials not found"), which we cannot resolve from our side. A
 * Deferred/Client-Blocked merchant that later ships / re-oauths and hits a problem
 * reopens as a fresh case (terminal ⇒ `activeOpen` is false).
 */
const TERMINAL = new Set<CaseStatus>(["Resolved", "Upgraded to BA", "Deferred", "Client Blocked"]);
/** Closed case? (An unrecognised status string read from the CSV counts as active.) */
const isTerminal = (s: CaseStatus): boolean => TERMINAL.has(s);

/**
 * MerchantPortal verdict → operational case status.
 * Note: an UNREAD merchant (`fetch_error` / `unknown`) maps to "In Progress", i.e. it opens
 * or keeps an active case — the log has no separate UNKNOWN status.
 */
function mapVerdict(v: Verdict): CaseStatus {
  if (v === "pass")        return "Resolved";
  if (v === "failed")      return "Open";
  if (v === "not_reached") return "Not Started";   // index not attempted (portal "Skipped")
  return "In Progress";                            // fetch_error | unknown — indeterminate
}

/**
 * Merchant states in which enrichment is EXPECTED to have run (merchant has gone
 * live). Enrichment only triggers once a merchant ships — they own their rollout %,
 * and at 0% they simply have not shipped, which is not a case to work. So we only
 * OPEN a case for a live (Shipped/Flighting) merchant. Kept in sync with the same
 * CASE_LOG_LIVE_STATES gate in index-snapshot.ts (local copy avoids a circular import).
 */
const LIVE_STATES = new Set(
  (process.env.CASE_LOG_LIVE_STATES || "shipped,flighting")
    .split(",").map(s => s.trim().toLowerCase().replace(/[\s_-]/g, "")).filter(Boolean),
);
/** Shipped / Flighting? (case, spaces, "_" and "-" ignored; blank ⇒ false = not live). */
const isLiveState = (state: string): boolean =>
  LIVE_STATES.has(String(state ?? "").toLowerCase().replace(/[\s_-]/g, ""));

/**
 * Local-time ISO 8601 without milliseconds/offset: YYYY-MM-DDThh:mm:ss.
 * No "Z": `new Date(isoNow())` parses it back as LOCAL time. Its first 10 chars are the
 * local calendar day used to name every per-day file in the hub.
 */
export function isoNow(d: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}` +
         `T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/**
 * Read + parse the full append-only case log (chronological order).
 * No file ⇒ []. A naive comma split (no CSV quoting) — safe because the writer never
 * quotes and adIDs / timestamps / statuses contain no comma. Throws only on a read error.
 */
export function loadCaseLog(): CaseLogRow[] {
  if (!fs.existsSync(logPath())) return [];
  return fs.readFileSync(logPath(), "utf8")
    .split(/\r?\n/)
    // Skip blank lines and the header line.
    .filter(l => l.trim() && !l.startsWith("Merchant_ID"))
    .map(l => {
      const [merchant, created, statusTs, status] = l.split(",");
      return { merchant, created, statusTs, status: status as CaseStatus };
    });
}

/** Latest row per merchant. Log is append-only chronological → last write wins. */
export function latestByMerchant(rows: CaseLogRow[]): Map<string, CaseLogRow> {
  const m = new Map<string, CaseLogRow>();
  for (const r of rows) m.set(r.merchant, r);
  return m;
}

/**
 * Minutes since the most recent status update in the log, or null if empty.
 * Used to throttle auto-collection (block crash/watchdog restart-loops) while
 * still allowing intentional re-runs through the day.
 */
export function minutesSinceLastSnapshot(now: Date = new Date()): number | null {
  const rows = loadCaseLog();
  if (rows.length === 0) return null;
  // Max by string compare — works because isoNow strings sort chronologically.
  const last = rows.reduce((mx, r) => (r.statusTs > mx ? r.statusTs : mx), rows[0].statusTs);
  const t = new Date(last).getTime();
  if (Number.isNaN(t)) return null;
  return (now.getTime() - t) / 60000;
}

// ── Daily operational report ──────────────────────────────────────────────────
// Three output formats (Markdown, GUI stats, CSV) over ONE computation: collectDailyData.

/** The Markdown report plus its headline numbers (`npm run case-report`). */
export interface DailyReport {
  day:            string;   // YYYY-MM-DD the report covers
  markdown:       string;   // full report body
  resolvedToday:  number;   // manual passes (→ Resolved)
  graduatedToday: number;   // dropped out of the pull (→ Upgraded to BA)
  backlog:        number;
  openedToday:    number;
}

/** Hours from `a` to `b` (signed); `null` when either timestamp does not parse. */
const hoursBetween = (a: string, b: string): number | null => {
  const t0 = new Date(a).getTime(), t1 = new Date(b).getTime();
  return Number.isNaN(t0) || Number.isNaN(t1) ? null : (t1 - t0) / 3_600_000;
};

/** Human-friendly resolution duration, or "—" when timestamps don't parse. */
function durLabel(created: string, statusTs: string): string {
  const h = hoursBetween(created, statusTs);
  return h === null ? "—" : h < 1 ? `${Math.round(h * 60)} min` : `${h.toFixed(1)} h`;
}

/** The shared per-day computation (see collectDailyData). */
interface DailyData {
  day:         string;
  /** false = the log is empty — every count is a placeholder 0, not a finding. */
  hasData:     boolean;
  resolved:    CaseLogRow[];   // distinct merchants manually resolved on the day (sorted by resolved time)
  graduated:   CaseLogRow[];   // distinct merchants that dropped out of the pull → Upgraded to BA
  backlog:     CaseLogRow[];   // latest active-status per merchant (sorted by opened time)
  openCount:   number;
  progCount:   number;
  notStartedCount: number;
  openedToday: number;
}

/**
 * Shared computation for the daily report — the single source of truth both the
 * Markdown and CSV formatters read from.
 *
 *   Resolved today  — distinct merchants that reached "Resolved" on the day.
 *   Current backlog — merchants whose LATEST status is Open or In Progress.
 *   Opened today    — distinct merchants first opened on the day.
 *
 * (The backlog also includes "Not Started".) "On the day" = the timestamp string starts
 * with `day` — i.e. the LOCAL calendar day, since timestamps are isoNow().
 */
function collectDailyData(day: string): DailyData {
  const rows = loadCaseLog();
  if (rows.length === 0) {
    return { day, hasData: false, resolved: [], graduated: [], backlog: [], openCount: 0, progCount: 0, notStartedCount: 0, openedToday: 0 };
  }

  // Resolved on the target day — distinct merchants with a Resolved row stamped that day.
  const resolvedByMerchant = new Map<string, CaseLogRow>();
  for (const r of rows.filter(r => r.status === "Resolved" && r.statusTs.startsWith(day))) {
    resolvedByMerchant.set(r.merchant, r);   // last wins
  }

  // Upgraded to BA on the target day — merchants that vanished from the pull that day.
  const graduatedByMerchant = new Map<string, CaseLogRow>();
  for (const r of rows.filter(r => r.status === "Upgraded to BA" && r.statusTs.startsWith(day))) {
    graduatedByMerchant.set(r.merchant, r);   // last wins
  }

  // Cases opened on the target day (first row for that merchant lands with created===statusTs).
  const openedToday = new Set(
    rows.filter(r => r.created === r.statusTs && r.created.startsWith(day) && r.status !== "Resolved")
        .map(r => r.merchant),
  ).size;

  // Current backlog from latest state per merchant (any non-resolved case).
  const latest   = [...latestByMerchant(rows).values()];
  const openNow  = latest.filter(r => r.status === "Open");
  const progNow  = latest.filter(r => r.status === "In Progress");
  const notStart = latest.filter(r => r.status === "Not Started");

  return {
    day,
    hasData:         true,
    resolved:        [...resolvedByMerchant.values()].sort((a, b) => a.statusTs.localeCompare(b.statusTs)),
    graduated:       [...graduatedByMerchant.values()].sort((a, b) => a.statusTs.localeCompare(b.statusTs)),
    backlog:         [...openNow, ...progNow, ...notStart].sort((a, b) => a.created.localeCompare(b.created)),
    openCount:       openNow.length,
    progCount:       progNow.length,
    notStartedCount: notStart.length,
    openedToday,
  };
}

/**
 * Build the MCP Hub Daily Operational Summary (Markdown) for a target day.
 * `day` defaults to today (local, YYYY-MM-DD).
 */
export function buildDailyReport(day: string = isoNow().slice(0, 10)): DailyReport {
  const d = collectDailyData(day);
  const backlog = d.openCount + d.progCount + d.notStartedCount;

  // Empty log: say so in words instead of printing a table of zeros.
  if (!d.hasData) {
    return {
      day, resolvedToday: 0, graduatedToday: 0, backlog: 0, openedToday: 0,
      markdown: `## MCP Hub Daily Operational Summary: ${day}\n\n` +
                `_No case data yet — run the hub at least once to collect a snapshot._\n`,
    };
  }

  // "Manually resolved" = passes + graduations, the ops metric (§ index-snapshot header).
  const manuallyResolved = d.resolved.length + d.graduated.length;

  // Build the Markdown line by line: headline bullets, then one table per section.
  const L: string[] = [];
  L.push(`## MCP Hub Daily Operational Summary: ${day}`);
  L.push("");
  L.push(`* **Today Manually Resolved (${day}):** ${manuallyResolved}  (${d.resolved.length} Resolved · ${d.graduated.length} Upgraded to BA)`);
  L.push(`* **Current Open Backlog:** ${backlog}  (${d.openCount} Open · ${d.progCount} In Progress · ${d.notStartedCount} Not Started)`);
  L.push(`* **New Cases Opened (${day}):** ${d.openedToday}`);
  L.push("");
  L.push("---");
  L.push("");

  if (d.resolved.length > 0) {
    L.push(`### Resolved Today (${d.resolved.length})`);
    L.push("");
    L.push("| Merchant ID | Opened | Resolved At | Resolved In |");
    L.push("|-------------|--------|-------------|-------------|");
    for (const r of d.resolved) {
      L.push(`| ${r.merchant} | ${r.created} | ${r.statusTs} | ${durLabel(r.created, r.statusTs)} |`);
    }
    L.push("");
  } else {
    L.push(`_No merchants resolved on ${day} yet._`);
    L.push("");
  }

  if (d.graduated.length > 0) {
    L.push(`### Upgraded to BA (${d.graduated.length})`);
    L.push("");
    L.push("_Dropped out of the MerchantPortal pull — no longer in MCP scope._");
    L.push("");
    L.push("| Merchant ID | Opened | Graduated At | Open For |");
    L.push("|-------------|--------|--------------|----------|");
    for (const r of d.graduated) {
      L.push(`| ${r.merchant} | ${r.created} | ${r.statusTs} | ${durLabel(r.created, r.statusTs)} |`);
    }
    L.push("");
  }

  if (backlog > 0) {
    L.push(`### Open Backlog (${backlog})`);
    L.push("");
    L.push("| Merchant ID | Opened | Current Status |");
    L.push("|-------------|--------|----------------|");
    for (const r of d.backlog) {
      L.push(`| ${r.merchant} | ${r.created} | ${r.status} |`);
    }
    L.push("");
  }

  return {
    day,
    markdown:       L.join("\n"),
    resolvedToday:  d.resolved.length,
    graduatedToday: d.graduated.length,
    backlog,
    openedToday:    d.openedToday,
  };
}

/** Compact daily numbers for the hub GUI (no markdown/CSV body). */
export interface DailyStats {
  day:              string;
  manuallyResolved: number;   // resolvedToday + graduatedToday
  resolvedToday:    number;
  graduatedToday:   number;
  backlog:          number;
  open:             number;
  inProgress:       number;
  notStarted:       number;
  openedToday:      number;
}

/**
 * Daily numbers as a plain object — powers the GUI case-resolution tiles.
 * Note: unlike buildDailyReport there is no `hasData` flag, so an empty log reads as all zeros.
 */
export function dailyStats(day: string = isoNow().slice(0, 10)): DailyStats {
  const d = collectDailyData(day);
  return {
    day,
    manuallyResolved: d.resolved.length + d.graduated.length,
    resolvedToday:    d.resolved.length,
    graduatedToday:   d.graduated.length,
    backlog:          d.openCount + d.progCount + d.notStartedCount,
    open:             d.openCount,
    inProgress:       d.progCount,
    notStarted:       d.notStartedCount,
    openedToday:      d.openedToday,
  };
}

/** The CSV form of the daily report (downloaded from the hub) plus its headline numbers. */
export interface DailyReportCsv {
  day:            string;
  csv:            string;
  resolvedToday:  number;
  graduatedToday: number;
  backlog:        number;
  openedToday:    number;
}

/** Escape a CSV field (RFC 4180): quote when it contains comma, quote, or newline. */
function csvCell(v: string): string {
  return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

/**
 * Build the daily report as a flat, spreadsheet-friendly CSV for a target day.
 * One row per merchant relevant to the day (resolved or still in backlog).
 *
 * Columns: Category, Merchant_ID, Opened, Last_Update, Status, Resolved_In, Opened_Today
 */
export function buildDailyReportCsv(day: string = isoNow().slice(0, 10)): DailyReportCsv {
  const d = collectDailyData(day);
  const backlog = d.openCount + d.progCount + d.notStartedCount;
  const header  = "Category,Merchant_ID,Opened,Last_Update,Status,Resolved_In,Opened_Today";

  // Sections in order: Resolved Today, Upgraded to BA, Open Backlog. CRLF line endings
  // (below) so Excel opens it cleanly.
  const lines = [header];
  for (const r of d.resolved) {
    lines.push([
      "Resolved Today", r.merchant, r.created, r.statusTs, "Resolved",
      durLabel(r.created, r.statusTs), r.created.startsWith(day) ? "Yes" : "No",
    ].map(csvCell).join(","));
  }
  for (const r of d.graduated) {
    lines.push([
      "Upgraded to BA", r.merchant, r.created, r.statusTs, "Upgraded to BA",
      durLabel(r.created, r.statusTs), r.created.startsWith(day) ? "Yes" : "No",
    ].map(csvCell).join(","));
  }
  for (const r of d.backlog) {
    lines.push([
      "Open Backlog", r.merchant, r.created, r.statusTs, r.status,
      "", r.created.startsWith(day) ? "Yes" : "No",
    ].map(csvCell).join(","));
  }

  return {
    day,
    csv:            lines.join("\r\n") + "\r\n",
    resolvedToday:  d.resolved.length,
    graduatedToday: d.graduated.length,
    backlog,
    openedToday:    d.openedToday,
  };
}

/** What one snapshotCaseLog call did — printed to the run log. */
export interface SnapshotSummary {
  scanned:   number;   // merchants evaluated this run
  newCases:  number;   // fresh non-resolved cases opened
  resolved:  number;   // active cases closed (→ Resolved)
  graduated: number;   // active cases that dropped out of the pull (→ Upgraded to BA)
  deferred:  number;   // active cases closed because the merchant is not live (→ Deferred)
  clientBlocked: number; // active cases closed because ingestion is client-blocked (→ Client Blocked, re-OAuth)
  changed:   number;   // rows appended (newCases + resolved + graduated + deferred + clientBlocked + status transitions)
}

/**
 * Guard for disappearance ⇒ BA-graduation detection. The enrichment run covers
 * the *in-scope* adIDs only (tens of merchants), NOT the full ~990 pull — so an
 * absolute floor is wrong here. Instead we require the pull to still cover a sane
 * fraction of the previously-known active backlog: if a run suddenly retains less
 * than CASE_LOG_MIN_COVERAGE of the open cases, it's treated as a partial/failed
 * pull and graduation is skipped (so one bad fetch can't mass-close every case).
 * Default 0.5 (pull must keep ≥50% of known active merchants). Set 0 to disable.
 * False positives self-heal: a merchant that reappears reopens as a fresh case.
 */
// Read once at module load; an out-of-range or non-numeric value falls back to 0.5.
const MIN_COVERAGE = (() => {
  const v = Number(process.env.CASE_LOG_MIN_COVERAGE);
  return Number.isFinite(v) && v >= 0 && v <= 1 ? v : 0.5;
})();

/**
 * Diff `results` against the recorded log and append lifecycle changes.
 * Returns a summary for logging. Never throws on empty input.
 *
 * Two passes:
 *   1. Merchants present in this pull — open / transition / resolve as before.
 *   2. Merchants ABSENT from this pull that still had an active case — they have
 *      left MCP scope (graduated to Shopping Agent) → close as "Upgraded to BA".
 *
 * `stateOf` (adID → merchant Status) scopes case-opening to live (Shipped/Flighting)
 * merchants: a non-live merchant's missing/failed enrichment is expected (not shipped
 * yet), so no case is opened for it. Omit to disable the gate (open for every merchant).
 */
export function snapshotCaseLog(
  results: PiRow[], now: Date = new Date(), stateOf?: (adID: string) => string,
  /**
   * A lighter split run (2026-10-14) reads only some states. `inRun` = the merchant is in
   * THIS run's population (its current state is covered, or it is gone from the complete
   * MCP list). Pass 2 leaves every other active case alone — a Processing case is not
   * "Deferred" because the Shipped run did not see it. Omit for the full MCP pull.
   */
  inRun?: (adID: string) => boolean,
): SnapshotSummary {
  // Each merchant's current case = its last row in the log.
  const latest = latestByMerchant(loadCaseLog());
  // One timestamp for every row this call appends.
  const ts      = isoNow(now);
  const appended: CaseLogRow[] = [];
  // Every adID present in this pull (Pass 2 treats absence as "left the pull").
  const seen    = new Set<string>();
  let newCases = 0, resolved = 0, graduated = 0, deferred = 0, clientBlocked = 0;

  // ── Pass 1: merchants in this pull ──
  for (const r of results) {
    const merchant = r.adID;
    // A row without an adID cannot be logged (and is not counted as seen).
    if (!merchant) continue;
    seen.add(merchant);   // always mark seen (before any gate) so Pass-2 graduation is not misfired
    const status     = mapVerdict(r.verdict);
    const prev       = latest.get(merchant);
    const activeOpen = !!prev && !isTerminal(prev.status);   // Open | In Progress | Not Started
    // No stateOf ⇒ gate disabled (everyone treated as live).
    const live       = !stateOf || isLiveState(stateOf(merchant));

    // Order of the gates below matters: pass → client-blocked → not-live → open/transition.
    if (status === "Resolved") {
      if (activeOpen) {                                   // close the open case (a pass is a pass)
        appended.push({ merchant, created: prev!.created, statusTs: ts, status });
        resolved++;
      }
      continue;                                           // no prior case → nothing to log
    }

    // Client-blocked (WooCommerce credentials not found → merchant re-OAuth): not fixable
    // on our side, so it is NOT a case to work. Close any lingering active case as Client
    // Blocked (terminal); never open a new one. Reopens as a fresh case if the client
    // re-oauths and it later hits a real problem. Takes priority over the not-live gate.
    if (isClientBlocked(r)) {
      if (activeOpen) {
        appended.push({ merchant, created: prev!.created, statusTs: ts, status: "Client Blocked" });
        clientBlocked++;
      }
      continue;
    }

    // Non-live merchant (rollout 0%, not shipped): enrichment is not expected yet, so a
    // missing/failed status is NOT a case. Close any lingering active case as Deferred
    // (drains cases opened before this gate existed); never open a new one.
    if (!live) {
      if (activeOpen) {
        appended.push({ merchant, created: prev!.created, statusTs: ts, status: "Deferred" });
        deferred++;
      }
      continue;
    }

    // status is Open | In Progress | Not Started
    if (!prev || isTerminal(prev.status)) {               // fresh case (or reopened after close)
      appended.push({ merchant, created: ts, statusTs: ts, status });
      newCases++;
    } else if (prev.status !== status) {                  // transition within an active case
      appended.push({ merchant, created: prev.created, statusTs: ts, status });
    }
    // else: unchanged status → no row (keeps the log from growing every run)
  }

  // Pass 2 — active cases that vanished from a healthy pull have graduated to BA.
  // Only run when the pull still covers ≥ MIN_COVERAGE of the known active backlog,
  // so a truncated/failed pull can't mass-close every open case at once.
  // Coverage is measured over the active cases of THIS run's population only. An empty
  // pull (seen.size 0) never closes anything.
  const prevActive    = [...latest.values()].filter(r => !isTerminal(r.status) && (!inRun || inRun(r.merchant)));
  const stillPresent  = prevActive.filter(r => seen.has(r.merchant)).length;
  const coverage      = prevActive.length === 0 ? 1 : stillPresent / prevActive.length;
  if (seen.size > 0 && coverage >= MIN_COVERAGE) {
    for (const [merchant, prev] of latest) {
      if (isTerminal(prev.status) || seen.has(merchant)) continue;
      if (inRun && !inRun(merchant)) continue;   // another run's population — not ours to close
      // Still IN the pull, just not scanned — its state left the export's main scope (Bug
      // Fixing · Blocked · Pending …), its isEligible is not "Eligible", or it is not Safe
      // (2026-09-11). None of those is an upgrade to BA, which by definition means the merchant
      // stopped appearing in the pull. Close it as Deferred: not a case to work in this scope.
      // stateOf answers "" for an adID that is not in the pull at all (or when omitted, in
      // which case every absent merchant is treated as graduated).
      const pulledState = stateOf ? stateOf(merchant) : "";
      if (pulledState) {
        appended.push({ merchant, created: prev.created, statusTs: ts, status: "Deferred" });
        deferred++;
        continue;
      }
      appended.push({ merchant, created: prev.created, statusTs: ts, status: "Upgraded to BA" });
      graduated++;
    }
  }

  // Append-only write: header only for a new / empty file; rows are not CSV-escaped.
  if (appended.length) {
    const needHeader = !fs.existsSync(logPath()) || fs.readFileSync(logPath(), "utf8").trim() === "";
    const csv = appended
      .map(r => `${r.merchant},${r.created},${r.statusTs},${r.status}`)
      .join("\r\n") + "\r\n";
    fs.appendFileSync(logPath(), (needHeader ? HEADER + "\r\n" : "") + csv);
  }

  return { scanned: results.length, newCases, resolved, graduated, deferred, clientBlocked, changed: appended.length };
}
