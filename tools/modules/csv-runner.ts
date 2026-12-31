/**
 * tools/modules/csv-runner.ts  (ns = "csv")
 *
 * Bulk screenshot runner driven by an advertiser CSV.
 *
 * CSV columns: #, Advertiser ID, Project ID, Platform, Screenshot
 *
 * Processing rule:
 *   Run screenshot for rows where Screenshot == "No" AND domain NOT in skip list.
 *
 * Live-reload:
 *   After the initial queue drains, the loop polls for newly appended rows
 *   (added via POST /ss/csv/append while running) and keeps processing until
 *   no eligible items remain or the user stops the run.
 *
 * Skip-list auto-detection:
 *   If the API returns an "already flighting" error, the domain is automatically
 *   upserted into the persistent skip list and marked as skipped_new.
 *
 * Where it sits: hub module behind 🧰 Testing Tools (Screenshot tab's CSV mode). hub-server.ts
 * creates it with createCsvModule(broadcast) and routes /ss/csv/* to it; progress streams over
 * SSE namespace "csv" (fields: line · domain · rowStatus · progress · done · skipAdded —
 * handled by handleCsvEvent in hub.html). Calls the Azure Screenshot API through
 * src/helpers/ScreenshotApi.ts; reads/writes tools/data/skip-list.json via skip-list.ts.
 * The CLI twin is tools/screenshot-csv.ts.
 *
 * State is in memory (one CSV + one run at a time); a hub restart forgets it. "Captured
 * today" = ~/Desktop/<YYYY-MM-DD>/<domain>/after.png exists.
 *
 * Reading order: types → createCsvModule: helpers → parseCsv → runOne → runLoop → runJob →
 * handleRoute (the HTTP surface, at the bottom).
 */

import * as http from "http";
import * as fs   from "fs";
import * as path from "path";
import * as os   from "os";
import {
  ScreenshotApi,
  ApiCheckOptions,
} from "../../src/helpers/ScreenshotApi";
import * as skipList from "./skip-list";
import { BroadcastFn, readBody, jsonRes } from "./shared";

// ── Types ─────────────────────────────────────────────────────────────────────

/** One input row. `domain` is the skip-list key derived from the advertiser ID. */
export interface CsvRow {
  no:           string;
  advertiserId: string;   // raw column value from CSV
  projectId:    string;
  platform:     string;
  screenshot:   string;   // "Yes" | "No" (raw, case-insensitive)
  domain:       string;   // normalized advertiserId
}

/** Lifecycle of a row in the UI; pending/running are transient, the rest are final. */
export type RowStatus =
  | "pending"
  | "running"
  | "done"
  | "failed"
  | "skipped_existing"  // in skip list before run started
  | "skipped_new"       // auto-added to skip list during run (already flighting)
  | "skipped_today";    // screenshot file already on disk for today

/** A row plus its outcome; failReason is the API's text (verbatim) when not ok. */
export interface RowResult extends CsvRow {
  status:      RowStatus;
  error?:      string;
  failReason?: string;
  durationMs?: number;
}

/** Counts returned by the summary endpoint and shown at the end of a run. */
export interface RunSummary {
  total:           number;  // all CSV rows
  screenshotNo:    number;  // rows with Screenshot == No
  skippedExisting: number;  // filtered by skip list before run
  skippedNew:      number;  // auto-added during run
  skippedToday:    number;  // already captured today
  succeeded:       number;
  failedOther:     number;
}

// ── "Already flighting" detection ────────────────────────────────────────────

// API failure texts meaning "merchant already live, stop screenshotting it" — e.g.
// "Merchant is already flighting" / "Cannot send off-waitlist email". The third pattern is
// broader (any mention of an off-waitlist email), so it also catches rephrasings.
const FLIGHTING_PATTERNS = [
  /already\s+flighting/i,
  /cannot\s+send\s+off.waitlist\s+email/i,
  /off.waitlist\s+email/i,
];

/** True when an API failure reason means the domain belongs on the skip list. */
function isAlreadyFlighting(msg: string): boolean {
  return FLIGHTING_PATTERNS.some(re => re.test(msg));
}

// ── Factory ───────────────────────────────────────────────────────────────────

/**
 * Build the CSV bulk-run module. All run state lives in this closure.
 * @param broadcast SSE sender; every event goes out under namespace "csv".
 * @returns { handleRoute } (see the bottom of the factory).
 */
export function createCsvModule(broadcast: BroadcastFn) {
  const DESKTOP     = path.join(os.homedir(), "Desktop");
  const CONCURRENCY = 4;
  const POLL_MS     = 2_000;   // ms to wait after queue drain before declaring done

  // ── In-memory state ────────────────────────────────────────────────────────
  let csvRows:        CsvRow[]    = [];
  let results:        RowResult[] = [];
  let running         = false;
  let stopRequested   = false;
  let skipExistCount  = 0;
  let skipNewCount    = 0;
  let platformFilter: string | null = null;  // null = all platforms

  // ── Platform normalisation ─────────────────────────────────────────────────

  /**
   * Platform bucket for the UI's platform filter. Shopify is also inferred from a
   * myshopify.com domain; otherwise the CSV's Platform text decides. Blank ⇒ "Unknown"
   * (never guessed). Note: /wp/ matches any value containing "wp".
   */
  function normalizePlatform(row: CsvRow): string {
    const pl = (row.platform ?? "").trim().toLowerCase();
    if (pl.includes("shopify") || row.domain.includes("myshopify.com")) return "Shopify";
    // Three platforms, not two. WordPress is NOT WooCommerce: it runs the content agent,
    // WooCommerce runs commerce. Check "woo" FIRST — "woocommerce" also contains neither
    // "wordpress" nor "wp", but a value like "WordPress + WooCommerce" is a Woo store.
    if (pl.includes("woo")) return "WooCommerce";
    if (pl.includes("wordpress") || /wp/.test(pl)) return "WordPress";
    if (row.platform.trim()) return row.platform.trim();
    return "Unknown";
  }

  // ── Helpers ────────────────────────────────────────────────────────────────

  /** True when today's after.png for this domain is already on the Desktop (UTC date). */
  function existsToday(domain: string): boolean {
    const today = new Date().toISOString().slice(0, 10);
    return fs.existsSync(path.join(DESKTOP, today, domain, "after.png"));
  }

  /** Domains with ANY result this run (done, failed or skipped) — never re-queued. */
  function getProcessedDomains(): Set<string> {
    return new Set(results.map(r => r.domain));
  }

  /** Returns rows eligible for this run: Screenshot=No, not processed, not in skip list, matching platform filter. */
  function getEligible(): CsvRow[] {
    const processed = getProcessedDomains();
    const skip      = new Set(skipList.getAll().map(e => e.domain));
    return csvRows.filter(row =>
      row.screenshot.toLowerCase() === "no" &&
      !processed.has(row.domain) &&
      !skip.has(row.domain) &&
      (platformFilter === null || normalizePlatform(row) === platformFilter)
    );
  }

  /**
   * Send done/total counters. `total` counts every Screenshot=No row regardless of the
   * platform filter, so with a filter set the bar cannot reach 100%.
   */
  function broadcastProgress(): void {
    const noCount = csvRows.filter(r => r.screenshot.toLowerCase() === "no").length;
    broadcast("csv", {
      progress: {
        done:  results.length,
        total: noCount,
        skipExist: skipExistCount,
        skipNew:   skipNewCount,
      },
    });
  }

  // ── CSV parser ─────────────────────────────────────────────────────────────

  /**
   * Parse the advertiser CSV (same rules as tools/screenshot-csv.ts): sniff the delimiter,
   * match headers loosely, require an advertiser column (throws otherwise), drop rows with a
   * blank advertiser cell. Returns [] for a header-only file.
   */
  function parseCsv(raw: string): CsvRow[] {
    const lines = raw.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (lines.length < 2) return [];

    // Detect delimiter
    const header = lines[0];
    const delim  = header.includes("\t") ? "\t" : header.includes(";") ? ";" : ",";

    // Map column names to indices (normalise: lowercase, letters only)
    const cols  = splitLine(header, delim).map(c => c.toLowerCase().replace(/[^a-z]/g, ""));
    const colIdx = (pred: (c: string) => boolean) => cols.findIndex(pred);

    const noIdx   = colIdx(c => c === "" || c === "no" || c === "num");
    const adIdx   = colIdx(c => c.includes("advertiser"));
    const prIdx   = colIdx(c => c.includes("project"));
    const plIdx   = colIdx(c => c.includes("platform"));
    const ssIdx   = colIdx(c => c.includes("screenshot"));

    if (adIdx < 0) throw new Error('CSV missing "Advertiser ID" column');

    const rows: CsvRow[] = [];
    for (let i = 1; i < lines.length; i++) {
      const cells = splitLine(lines[i], delim);
      const ad    = cells[adIdx]?.trim() ?? "";
      if (!ad) continue;
      rows.push({
        no:           noIdx >= 0 ? (cells[noIdx]?.trim() ?? String(i)) : String(i),
        advertiserId: ad,
        projectId:    prIdx  >= 0 ? (cells[prIdx]?.trim()  ?? "") : "",
        platform:     plIdx  >= 0 ? (cells[plIdx]?.trim()  ?? "") : "",
        screenshot:   ssIdx  >= 0 ? (cells[ssIdx]?.trim()  ?? "") : "",
        domain:       skipList.normalizeDomain(ad),
      });
    }
    return rows;
  }

  /** Split one CSV line on `delim`, honouring quotes and `""` escapes (no multi-line fields). */
  function splitLine(line: string, delim: string): string[] {
    const result: string[] = [];
    let cur = ""; let inQ = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (inQ && line[i + 1] === '"') { cur += '"'; i++; }
        else inQ = !inQ;
      } else if (ch === delim && !inQ) {
        result.push(cur); cur = "";
      } else {
        cur += ch;
      }
    }
    result.push(cur);
    return result;
  }

  // ── Single-site worker ─────────────────────────────────────────────────────

  /**
   * Capture one domain through the Screenshot API and classify the outcome:
   * ok ⇒ done · "already flighting" ⇒ skipped_new + skip-list upsert · else ⇒ failed
   * (reason kept verbatim; no reason ⇒ "Unknown"). Broadcasts a log line for each.
   */
  async function runOne(row: CsvRow, opts: ApiCheckOptions): Promise<RowResult> {
    broadcast("csv", {
      line:      `[→] ${row.domain}`,
      domain:    row.domain,
      rowStatus: "running",
    });
    const t0 = Date.now();
    const r  = await ScreenshotApi.fetchResult(row.domain, opts);
    const ms = Date.now() - t0;

    const result: RowResult = { ...row, durationMs: ms, status: "pending" };

    if (r.ok) {
      result.status = "done";
      broadcast("csv", {
        line:      `[✔] ${row.domain} — ${(ms / 1000).toFixed(1)}s`,
        domain:    row.domain,
        rowStatus: "done",
      });
    } else {
      const reason = r.failReason ?? r.error ?? "Unknown";
      result.failReason = reason;

      if (isAlreadyFlighting(reason)) {
        result.status = "skipped_new";
        skipNewCount++;
        await skipList.upsert(row.domain, reason, "auto_detected", {
          projectId: row.projectId || undefined,
          platform:  row.platform  || undefined,
        });
        broadcast("csv", {
          line:      `[⚡] ${row.domain} — skip-listed: ${reason}`,
          domain:    row.domain,
          rowStatus: "skipped_new",
          skipAdded: { domain: row.domain, reason },
        });
      } else {
        result.status = "failed";
        broadcast("csv", {
          line:      `[✖] ${row.domain} — ${reason}`,
          domain:    row.domain,
          rowStatus: "failed",
        });
      }
    }

    return result;
  }

  // ── Run loop ───────────────────────────────────────────────────────────────

  /**
   * Drain eligible rows in waves until none are left or Stop is pressed. Each wave:
   * re-read eligibility (picks up rows appended mid-run and skip-list changes), mark
   * already-captured-today rows, then run the rest with CONCURRENCY workers.
   * On an empty wave it waits POLL_MS once more for appended rows before ending.
   */
  async function runLoop(opts: ApiCheckOptions): Promise<void> {
    while (!stopRequested) {
      const eligible = getEligible();

      if (!eligible.length) {
        // Poll once: wait POLL_MS then check again for newly appended rows
        await sleep(POLL_MS);
        if (stopRequested || !getEligible().length) break;
        continue;
      }

      // Filter out already-captured-today (fast local disk check)
      const toRun: CsvRow[] = [];
      for (const row of eligible) {
        if (existsToday(row.domain)) {
          results.push({ ...row, status: "skipped_today" });
          broadcast("csv", {
            line:      `[⏭] ${row.domain} — captured today`,
            domain:    row.domain,
            rowStatus: "skipped_today",
          });
        } else {
          toRun.push(row);
        }
      }

      // Everything this wave was already captured — loop to re-check (those rows now have
      // results, so they drop out of eligibility and the loop makes progress).
      if (!toRun.length) continue;

      // Run concurrent workers
      const queue = [...toRun];
      await Promise.all(
        Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
          while (queue.length > 0 && !stopRequested) {
            const row = queue.shift()!;
            const res = await runOne(row, opts);
            results.push(res);
            broadcastProgress();
          }
        })
      );
    }
  }

  // ── Public run entry point ─────────────────────────────────────────────────

  /**
   * Start a run (one at a time — a second call only logs). Resets results/counters,
   * records skip-listed rows as skipped_existing up front, runs the loop, then emits a
   * final summary.
   */
  async function runJob(opts: ApiCheckOptions): Promise<void> {
    if (running) {
      broadcast("csv", { line: "[CSV] Already running — please wait." });
      return;
    }
    running = true; stopRequested = false;
    results.length = 0; skipExistCount = 0; skipNewCount = 0;

    // Pre-classify skip-list matches before the run (respects platform filter)
    const skip    = new Set(skipList.getAll().map(e => e.domain));
    const noRows  = csvRows.filter(r =>
      r.screenshot.toLowerCase() === "no" &&
      (platformFilter === null || normalizePlatform(r) === platformFilter)
    );
    const preSkip = noRows.filter(r => skip.has(r.domain));

    for (const row of preSkip) {
      results.push({ ...row, status: "skipped_existing" });
      skipExistCount++;
      broadcast("csv", {
        line:      `[⊘] ${row.domain} — in skip list`,
        domain:    row.domain,
        rowStatus: "skipped_existing",
      });
    }

    // Announce the planned size; the loop itself re-derives eligibility each wave.
    const eligibleCount = noRows.length - preSkip.length;
    broadcast("csv", {
      line:     `[CSV] Starting — ${eligibleCount} eligible of ${csvRows.length} rows (${preSkip.length} pre-skipped)`,
      eligible: eligibleCount,
    });

    // A crash inside the loop is reported but still falls through to the summary below,
    // so the UI always receives a `done` event.
    try {
      await runLoop(opts);
    } catch (e) {
      broadcast("csv", { line: `[CSV] Fatal error: ${e}` });
    } finally {
      running = false;
    }

    const s = buildSummary();
    broadcast("csv", {
      line:    `[CSV] Done — ${s.succeeded} captured · ${s.failedOther} failed · ${s.skippedExisting + s.skippedNew} skipped`,
      done:    true,
      success: s.failedOther === 0,
      summary: s,
    });
  }

  // ── Summary & export ───────────────────────────────────────────────────────

  /** Recount the summary from `results` (never from running counters, so it cannot drift). */
  function buildSummary(): RunSummary {
    return {
      total:           csvRows.length,
      screenshotNo:    csvRows.filter(r => r.screenshot.toLowerCase() === "no").length,
      skippedExisting: results.filter(r => r.status === "skipped_existing").length,
      skippedNew:      results.filter(r => r.status === "skipped_new").length,
      skippedToday:    results.filter(r => r.status === "skipped_today").length,
      succeeded:       results.filter(r => r.status === "done").length,
      failedOther:     results.filter(r => r.status === "failed").length,
    };
  }

  /** Results as CSV in completion order (same columns as the CLI's output). TODAY_LOCAL is unused. */
  function exportResultsCsv(): string {
    const header = "#,domain,advertiserId,projectId,platform,status,failReason,durationMs";
    const rows   = results.map((r, i) =>
      [
        String(i + 1),
        cell(r.domain),
        cell(r.advertiserId),
        cell(r.projectId),
        cell(r.platform),
        cell(r.status),
        cell(r.failReason  ?? ""),
        String(r.durationMs ?? ""),
      ].join(",")
    );
    return [header, ...rows].join("\r\n");
  }

  /** Quote a CSV cell only when needed (RFC 4180). */
  function cell(v: string): string {
    if (/[",\r\n]/.test(v)) return `"${v.replace(/"/g, '""')}"`;
    return v;
  }

  // ── Route handler ──────────────────────────────────────────────────────────

  /**
   * HTTP surface (all under /ss/csv/* and /ss/skiplist/*). Returns false for any path that is
   * not ours so hub-server.ts can try the next module.
   *   POST /ss/csv/upload    raw CSV body → replace the loaded CSV, return counts + preview
   *   POST /ss/csv/append    raw CSV body → add rows whose domain is new (live-reload)
   *   POST /ss/csv/run       {options, platformFilter} → start runJob in the background
   *   POST /ss/csv/stop      ask the loop to stop after in-flight requests finish
   *   GET  /ss/csv/results   results + summary (polling fallback for the SSE stream)
   *   GET  /ss/csv/export    results CSV download
   *   GET/POST /ss/skiplist[/add|/remove|/export|/import]  skip-list CRUD
   */
  async function handleRoute(
    method:   string,
    pathname: string,
    req:      http.IncomingMessage,
    res:      http.ServerResponse,
  ): Promise<boolean> {

    // ── CSV upload ────────────────────────────────────────────────────────────

    if (method === "POST" && pathname === "/ss/csv/upload") {
      try {
        // Uploading replaces everything — including the results of a run still in progress
        // (there is no "running" guard here).
        const raw    = await readRawBody(req);
        const parsed = parseCsv(raw);
        csvRows        = parsed;
        results.length = 0;
        skipExistCount = 0; skipNewCount = 0;
        platformFilter = null;  // reset on new upload

        const skip      = new Set(skipList.getAll().map(e => e.domain));
        const noRows    = parsed.filter(r => r.screenshot.toLowerCase() === "no");
        const eligible  = noRows.filter(r => !skip.has(r.domain));

        // Platform counts across ALL rows
        const platforms: Record<string, number> = {};
        for (const r of parsed) {
          const label = normalizePlatform(r);
          platforms[label] = (platforms[label] ?? 0) + 1;
        }

        // Eligible counts per platform (Screenshot=No and not in skip list)
        const platformEligible: Record<string, number> = {};
        for (const r of eligible) {
          const label = normalizePlatform(r);
          platformEligible[label] = (platformEligible[label] ?? 0) + 1;
        }

        jsonRes(res, 200, {
          ok:              true,
          total:           parsed.length,
          screenshotNo:    noRows.length,
          skippedExisting: noRows.length - eligible.length,
          eligible:        eligible.length,
          platforms,
          platformEligible,
          preview:         parsed.slice(0, 300),
        });
      } catch (e) { jsonRes(res, 400, { error: String(e) }); }
      return true;
    }

    // ── Append more rows while running ────────────────────────────────────────

    if (method === "POST" && pathname === "/ss/csv/append") {
      try {
        const raw    = await readRawBody(req);
        const parsed = parseCsv(raw);

        // De-dupe by domain against what is loaded; runLoop picks the new rows up on its next wave.
        const existing = new Set(csvRows.map(r => r.domain));
        const newRows  = parsed.filter(r => !existing.has(r.domain));
        csvRows.push(...newRows);

        const skip     = new Set(skipList.getAll().map(e => e.domain));
        const noRows   = newRows.filter(r => r.screenshot.toLowerCase() === "no");
        const eligible = noRows.filter(r => !skip.has(r.domain));

        broadcast("csv", {
          line:     `[CSV] Appended ${newRows.length} rows — ${eligible.length} newly eligible`,
          appended: { total: newRows.length, eligible: eligible.length },
        });
        jsonRes(res, 200, { ok: true, appended: newRows.length, eligible: eligible.length });
      } catch (e) { jsonRes(res, 400, { error: String(e) }); }
      return true;
    }

    // ── Start run ─────────────────────────────────────────────────────────────

    if (method === "POST" && pathname === "/ss/csv/run") {
      try {
        if (!csvRows.length) { jsonRes(res, 400, { error: "No CSV uploaded" }); return true; }
        const b = await readBody(req) as { options?: ApiCheckOptions; platformFilter?: string };
        platformFilter = b.platformFilter ?? null;
        // Answer immediately; the run reports through SSE. Not awaited on purpose.
        jsonRes(res, 200, { ok: true });
        runJob(b.options ?? {}).catch(e =>
          broadcast("csv", { line: `[CSV] Fatal: ${e}`, done: true, success: false })
        );
      } catch (e) { jsonRes(res, 400, { error: String(e) }); }
      return true;
    }

    // ── Stop run ──────────────────────────────────────────────────────────────

    if (method === "POST" && pathname === "/ss/csv/stop") {
      stopRequested = true;
      jsonRes(res, 200, { ok: true });
      return true;
    }

    // ── Results ───────────────────────────────────────────────────────────────

    if (method === "GET" && pathname === "/ss/csv/results") {
      jsonRes(res, 200, {
        results,
        summary: buildSummary(),
        running,
        csvRows: csvRows.length,
      } as unknown as object);
      return true;
    }

    if (method === "GET" && pathname === "/ss/csv/export") {
      const csv = exportResultsCsv();
      const ts  = new Date().toISOString().slice(0, 10);
      res.writeHead(200, {
        "Content-Type":        "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="screenshot-results-${ts}.csv"`,
      });
      res.end(csv);
      return true;
    }

    // ── Skip list CRUD ────────────────────────────────────────────────────────

    if (method === "GET" && pathname === "/ss/skiplist") {
      jsonRes(res, 200, { entries: skipList.getAll() } as object);
      return true;
    }

    if (method === "POST" && pathname === "/ss/skiplist/add") {
      try {
        const b = await readBody(req) as Partial<import("./skip-list").SkipEntry> & { domain: string };
        if (!b.domain) { jsonRes(res, 400, { error: "domain required" }); return true; }
        await skipList.upsert(
          b.domain,
          b.reason    ?? "Manual entry",
          (b.source as import("./skip-list").SkipEntry["source"]) ?? "manual",
          { notes: b.notes, projectId: b.projectId, platform: b.platform },
        );
        jsonRes(res, 200, { ok: true, entries: skipList.getAll() });
      } catch (e) { jsonRes(res, 400, { error: String(e) }); }
      return true;
    }

    if (method === "POST" && pathname === "/ss/skiplist/remove") {
      try {
        const b = await readBody(req) as { domain: string };
        if (!b.domain) { jsonRes(res, 400, { error: "domain required" }); return true; }
        await skipList.remove(b.domain);
        jsonRes(res, 200, { ok: true, entries: skipList.getAll() });
      } catch (e) { jsonRes(res, 400, { error: String(e) }); }
      return true;
    }

    if (method === "GET" && pathname === "/ss/skiplist/export") {
      const csv = skipList.exportCsv();
      const ts  = new Date().toISOString().slice(0, 10);
      res.writeHead(200, {
        "Content-Type":        "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="skip-list-${ts}.csv"`,
      });
      res.end(csv);
      return true;
    }

    if (method === "POST" && pathname === "/ss/skiplist/import") {
      try {
        const raw  = await readRawBody(req);
        const rows = parseSkipCsv(raw);
        const r    = await skipList.importEntries(rows);
        jsonRes(res, 200, { ok: true, added: r.added, updated: r.updated, entries: skipList.getAll() });
      } catch (e) { jsonRes(res, 400, { error: String(e) }); }
      return true;
    }

    return false;
  }

  // ── Skip list CSV parser ───────────────────────────────────────────────────

  /**
   * Parse a skip-list CSV (comma only) into partial entries keyed by LOWERCASED header.
   * Caveat: headers are lowercased, so camelCase fields from exportCsv() (addedAt, projectId,
   * lastSeen, countSeen) arrive as addedat/projectid/… and are ignored by importEntries —
   * only domain, reason, source, platform and notes survive an export→import round trip.
   */
  function parseSkipCsv(raw: string): Array<Partial<import("./skip-list").SkipEntry>> {
    const lines  = raw.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (lines.length < 2) return [];
    const header = splitLine(lines[0], ",").map(c => c.toLowerCase().trim());
    return lines.slice(1).map(line => {
      const cells = splitLine(line, ",");
      const obj: Record<string, string> = {};
      header.forEach((h, i) => { obj[h] = cells[i]?.trim() ?? ""; });
      return obj as unknown as Partial<import("./skip-list").SkipEntry>;
    }).filter(r => (r as any).domain);
  }

  // parseCsv is exposed for reuse/tests; handleRoute is what hub-server.ts calls.
  return { handleRoute, parseCsv };
}

// ── Utilities ──────────────────────────────────────────────────────────────────

/** Promise delay (the run loop's poll interval). */
function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** Read the whole request body as UTF-8 text (CSV uploads are not JSON, so readBody does not fit). */
function readRawBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data",  c  => chunks.push(c as Buffer));
    req.on("end",   () => resolve(Buffer.concat(chunks).toString("utf-8")));
    req.on("error", reject);
  });
}
