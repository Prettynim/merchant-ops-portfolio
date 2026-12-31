/**
 * tools/modules/run-journal.ts
 *
 * The day's work, ACROSS datasets (2026-10-14, ops): "I want all of day work including
 * non-MCP as well." The hub holds ONE dataset in memory — every pull replaces the last — so
 * the Report could only ever show whichever run finished most recently. Every finished index
 * run now appends its headline numbers here, one file per day:
 *
 *   tools/data/run-journal/<YYYY-MM-DD>.json   { entries: JournalEntry[] }
 *
 * One entry per DATASET per day — a re-run of the same dataset replaces its earlier entry
 * (the numbers describe the latest reading, `runs` counts how many there were).
 *
 * Numbers are COPIED from what the run already computed (`summarize` · the index-run stats ·
 * `buildTriage`) — this module derives no verdict (§5). A number the run could not answer is
 * `null` and renders as UNKNOWN, never 0 (§0).
 *
 * Populations OVERLAP (the full MCP pull covers what the MCP split runs cover), so per-run
 * numbers are NEVER summed into a day total. The one day-level count is `uniqueMerchants`:
 * the de-duplicated union of every run's in-scope adIDs, split by experience.
 *
 * Where it sits: `mcp-validation.ts` (hub MCP tab, SSE ns "mcp") calls `recordJournal` at
 * the end of every finished, non-cancelled LIVE index run, and serves `GET /mcp/journal`
 * via `readJournal` + `journalView`; the MCP tab's 📸 Report lists one row per entry.
 * Rules: OPERATING-RULES.md §2d ("The day's work is a JOURNAL"), §0, §5.
 * Vocabulary: adID = advertiser ID (merchant key); MCP / non-MCP = the merchant
 * "experience" (MCP vs Shopping Agent); a "dataset" = one selectable live population.
 */

import * as fs from "fs";
import * as path from "path";

import { DATA_DIR } from "./shared";
/** tools/data/run-journal/ — one JSON file per local day. */
const DIR = path.join(DATA_DIR, "run-journal");
/** The OLD journal file for one "YYYY-MM-DD" day (every dataset in one file) — still read, never written. */
const fileOf = (day: string, dir = DIR) => path.join(dir, `${day}.json`);
/**
 * Since 2026-12-14 (several operators, one shared folder): ONE file per workflow per day —
 * `run-journal/<day>/<dataset>.json` — so two operators on two workflows never write the same file.
 */
const flowSlug = (dataset: string) => String(dataset).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "dataset";
const flowFileOf = (day: string, dataset: string, dir = DIR) => path.join(dir, day, `${flowSlug(dataset)}.json`);

/**
 * The run's headline counts, copied from the run's own Summary / stats. `null` = the run
 * could not answer (e.g. no index run, or the figure does not apply to this dataset).
 * Abbreviations: tfV1 / tfV2 = Test Failed split (V1 green + onboarded, V2 incomplete) ·
 * enr = enrichment · pi = Product Index · vFalse / vDisputed = §3 verification verdicts.
 */
export interface JournalNumbers {
  pulled: number | null; inScope: number | null; removed: number | null; merchantBlocked: number | null;
  testPass: number | null; testFail: number | null; testNotRun: number | null;
  tfV1: number | null; tfV2: number | null; tfJsDisabled: number | null;
  enrFailed: number | null; liveEnrIssues: number | null; piFailed: number | null;
  stepFailures: number | null; missingStepMerchants: number | null; stepsToFire: number | null;
  baReady: number | null; webhookMissing: number | null; vFalse: number | null; vDisputed: number | null;
  safetyCleared: number | null;
  /** Queued + in progress enrichment, and Product Ingestion never started (not reached − ingestion failed) — the alert
   *  counts (alerts.ts, 2026-12-18). Absent on older entries = UNKNOWN. */
  enrPending?: number | null; neverRanIngestion?: number | null;
  /** Of enrPending: past ENRICHMENT_STALL_HOURS without moving, and with no timestamp (age UNKNOWN) — enrichmentStallSplit. */
  enrStalled?: number | null; enrAgeUnknown?: number | null;
}

/** The TODAY triage numbers for the run (copied from buildTriage / daily-triage.ts). */
export interface JournalToday {
  /** False ⇒ this population keeps no baseline: NEW / RESOLVED are null (UNKNOWN), never 0. */
  baselineKnown: boolean;
  newToday: number | null; carried: number | null; resolved: number | null; left?: number | null;
  fireNow: number | null; held: number | null; notIndexed: number | null;
  /** The baseline day the triage compared with, and the run-less days stepped over (2026-12-18). Absent on older entries. */
  baselineDay?: string; baselineGapDays?: number;
  /** Baseline Stage 2 signatures now by design (neither carried nor resolved). */
  byDesignNow?: number | null;
  /** Still blocked (new + carried) by worst-blocker kind — the Daily Report's "by reason". */
  blockedByKind?: Record<string, number>;
  merchantBlockedCarried?: number | null;
}

/** One dataset's latest finished run of the day. */
export interface JournalEntry {
  /** ISO time of the latest run (the sort key in journalView). */
  ts: string;
  dataset: string;          // the dataset label — the key
  population: string;       // what was pulled, in words (incl. a part run's loaded/unloaded parts)
  /** Experience mix of the in-scope rows; `unknown` = no Experience column (UNVERIFIABLE). */
  experience: { mcp: number; nonMcp: number; unknown: number };
  runs: number;             // how many times this dataset finished today
  n: JournalNumbers;
  today: JournalToday;
  /** In-scope adIDs by experience — kept for the de-duplicated day count, never served raw. */
  ids?: { mcp: string[]; nonMcp: string[]; unknown: string[] };
  /** The states this run READ (its dataset's onlyStates / statuses). Absent on entries before 2026-12-18. */
  readStates?: string[];
  /** The MCP census the run ran with (mcp-census.ts) — null = none taken today (UNKNOWN). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  census?: any;
}

/**
 * Every entry for `day`. No file, an unparseable file or a missing `entries` key all
 * return [] — note recordJournal then rewrites the file from that [], so a corrupt journal
 * is silently replaced by just the newest entry.
 */
export function readJournal(day: string, dir = DIR): JournalEntry[] {
  let old: JournalEntry[] = [];
  try { old = (JSON.parse(fs.readFileSync(fileOf(day, dir), "utf8")).entries ?? []) as JournalEntry[]; } catch { /* none / unreadable */ }
  const flows: JournalEntry[] = [];
  let names: string[] = [];
  try { names = fs.readdirSync(path.join(dir, day)).filter(n => /\.json$/.test(n)); } catch { /* no per-workflow files yet */ }
  for (const n of names) {
    try { const e = JSON.parse(fs.readFileSync(path.join(dir, day, n), "utf8")).entry; if (e && e.dataset) flows.push(e as JournalEntry); }
    catch { /* unreadable — that workflow reads as not run */ }
  }
  // One entry per dataset: a per-workflow file outranks the old single file; between two, the later run wins.
  const by = new Map<string, JournalEntry>();
  for (const e of [...old, ...flows]) {
    const p = by.get(e.dataset);
    if (!p || flows.includes(e) && (!flows.includes(p) || String(e.ts) >= String(p.ts))) by.set(e.dataset, e);
  }
  return [...by.values()];
}

/** Add or replace this dataset's entry for the day. Never throws — a journal is a report. */
export function recordJournal(day: string, e: Omit<JournalEntry, "runs">, dir = DIR): void {
  try {
    // Keyed by the exact dataset label; bump the run counter (an old entry without `runs` counts as 1).
    const prev = readJournal(day, dir).find(x => x.dataset === e.dataset);
    const runs = prev ? (prev.runs ?? 1) + 1 : 1;
    const file = flowFileOf(day, e.dataset, dir), tmp = `${file}.tmp`;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify({ entry: { ...e, runs } }));
    fs.renameSync(tmp, file);
  } catch { /* the run itself already succeeded; a failed journal write must not undo it */ }
}

/** What `/mcp/journal` serves: the entries without their id lists, plus the de-duplicated day count. */
export function journalView(entries: JournalEntry[]) {
  // Union every run's in-scope adIDs per experience bucket.
  const mcp = new Set<string>(), non = new Set<string>(), unk = new Set<string>();
  for (const e of entries) {
    e.ids?.mcp.forEach(a => mcp.add(a));
    e.ids?.nonMcp.forEach(a => non.add(a));
    e.ids?.unknown.forEach(a => unk.add(a));
  }
  // One adID counts once: a known experience beats unknown, and MCP beats non-MCP if two
  // runs disagree. adIDs are compared exactly (case-sensitive).
  for (const a of mcp) { non.delete(a); unk.delete(a); }
  for (const a of non) unk.delete(a);
  return {
    // Strip the id lists (large; "never served raw"), oldest run first.
    entries: entries.map(({ ids: _ids, ...rest }) => rest)
      .sort((a, b) => a.ts.localeCompare(b.ts)),
    uniqueMerchants: { total: mcp.size + non.size + unk.size, mcp: mcp.size, nonMcp: non.size, unknown: unk.size },
  };
}
