#!/usr/bin/env ts-node
/**
 * tools/screenshot-csv.ts — CLI bulk screenshot runner
 *
 * Usage:
 *   npm run screenshot:csv -- --file=batch.csv
 *   npm run screenshot:csv -- --file=batch.csv --force-refresh --email-assets
 *   npm run screenshot:csv -- --file=batch.csv --out=./reports/run-2026-04-15.csv
 *
 * Reads the same skip-list as the GUI (tools/data/skip-list.json).
 * Outputs a results CSV to --out (default: reports/screenshot-csv-<date>.csv).
 *
 * Flags:
 *   --file=<path>      Required. Path to the advertiser CSV.
 *   --force-refresh    Bypass 24h API cache.
 *   --email-assets     Upload PNG+GIF to email asset storage.
 *   --no-screenshot    Skip PNG capture (faster, presence-check only).
 *   --out=<path>       Output CSV path. Default: reports/screenshot-csv-<date>.csv
 *   --dry-run          Preview eligible rows without running.
 *   --skip-today       Skip sites already captured today (default: true).
 *                      (The flag the code actually reads is --no-skip-today, which turns
 *                      this OFF; --skip-today itself is accepted but has no effect.)
 *
 * Where it sits: the terminal twin of the hub's CSV bulk run (tools/modules/csv-runner.ts,
 * 🧰 Testing Tools, SSE ns "csv"). It shares the skip list (tools/modules/skip-list.ts) and
 * calls the Azure Screenshot API through src/helpers/ScreenshotApi.ts — no Playwright here.
 *
 * Flow: parse CSV → keep rows whose Screenshot column is "No" → drop skip-listed domains →
 * 4 workers call ScreenshotApi.fetchResult per domain → an "already flighting / cannot send
 * off-waitlist email" failure auto-adds the domain to the skip list → summary + results CSV.
 * "Captured today" = Desktop/<YYYY-MM-DD>/<domain>/after.png exists (the manual-fallback
 * spec's output folder).
 */

import * as fs   from "fs";
import * as path from "path";
import * as os   from "os";
import { ScreenshotApi, ApiCheckOptions } from "../src/helpers/ScreenshotApi";
import * as skipList from "./modules/skip-list";

// ── Parse CLI args ─────────────────────────────────────────────────────────────

const args = process.argv.slice(2);
/** True when the bare flag `--name` is present. */
function flag(name: string): boolean { return args.some(a => a === `--${name}`); }
/** Value of `--name=value` (keeps any `=` inside the value), or undefined. */
function opt(name: string): string | undefined {
  const a = args.find(a => a.startsWith(`--${name}=`));
  return a ? a.split("=").slice(1).join("=") : undefined;
}

const csvFile     = opt("file");
const outFile     = opt("out");
const dryRun      = flag("dry-run");
const forceRefresh = flag("force-refresh");
const emailAssets  = flag("email-assets");
const noScreenshot = flag("no-screenshot");
const skipToday    = !flag("no-skip-today");

if (!csvFile) {
  console.error("Usage: npm run screenshot:csv -- --file=batch.csv [--force-refresh] [--email-assets] [--out=report.csv]");
  process.exit(1);
}

// ── Types ──────────────────────────────────────────────────────────────────────

/** One advertiser row from the input CSV; `domain` is derived from the adID via normalizeDomain. */
interface CsvRow {
  no:           string;
  advertiserId: string;
  projectId:    string;
  platform:     string;
  screenshot:   string;
  domain:       string;
}

/**
 * Outcome per row: done · failed (API said no, reason kept) · skipped_existing (already in
 * the skip list before the run) · skipped_new (auto-skip-listed during this run) ·
 * skipped_today (a PNG for today already exists on the Desktop).
 */
type RowStatus = "done" | "failed" | "skipped_existing" | "skipped_new" | "skipped_today";

interface RowResult extends CsvRow {
  status:      RowStatus;
  failReason?: string;
  durationMs?: number;
}

// ── CSV parser ─────────────────────────────────────────────────────────────────

/**
 * Split one CSV line on `delim`, honouring double quotes and `""` escapes.
 * Does not handle a quoted field spanning multiple lines (lines were split beforehand).
 */
function splitLine(line: string, delim: string): string[] {
  const result: string[] = []; let cur = ""; let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQ && line[i + 1] === '"') { cur += '"'; i++; } else inQ = !inQ;
    } else if (ch === delim && !inQ) { result.push(cur); cur = ""; }
    else cur += ch;
  }
  result.push(cur); return result;
}

/**
 * Parse the advertiser CSV. Delimiter is sniffed from the header (tab, then `;`, else `,`).
 * Headers are matched loosely after lowercasing and stripping non-letters — e.g. "Advertiser
 * ID" → "advertiserid". Only the advertiser column is required; others default to "".
 * Rows with a blank advertiser cell are dropped. Throws if there is no advertiser column.
 */
function parseCsv(raw: string): CsvRow[] {
  const lines = raw.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (lines.length < 2) return [];
  const header = lines[0];
  const delim  = header.includes("\t") ? "\t" : header.includes(";") ? ";" : ",";
  const cols   = splitLine(header, delim).map(c => c.toLowerCase().replace(/[^a-z]/g, ""));
  const fi     = (pred: (c: string) => boolean) => cols.findIndex(pred);

  const noIdx = fi(c => c === "" || c === "no" || c === "num");
  const adIdx = fi(c => c.includes("advertiser"));
  const prIdx = fi(c => c.includes("project"));
  const plIdx = fi(c => c.includes("platform"));
  const ssIdx = fi(c => c.includes("screenshot"));
  if (adIdx < 0) throw new Error('CSV missing "Advertiser ID" column');

  return lines.slice(1).map((line, i) => {
    const cells = splitLine(line, delim);
    const ad    = cells[adIdx]?.trim() ?? "";
    if (!ad) return null;
    return {
      no:           noIdx >= 0 ? (cells[noIdx]?.trim() ?? String(i + 1)) : String(i + 1),
      advertiserId: ad,
      projectId:    prIdx >= 0 ? (cells[prIdx]?.trim() ?? "") : "",
      platform:     plIdx >= 0 ? (cells[plIdx]?.trim() ?? "") : "",
      screenshot:   ssIdx >= 0 ? (cells[ssIdx]?.trim() ?? "") : "",
      domain:       skipList.normalizeDomain(ad),
    };
  }).filter(Boolean) as CsvRow[];
}

// ── Already-flighting detection ────────────────────────────────────────────────

// API failure texts that mean "this merchant is already live — stop screenshotting it",
// e.g. "Merchant is already flighting" / "Cannot send off-waitlist email". Such a domain is
// added to the skip list (auto_detected) instead of counted as a failure.
const FLIGHTING_PATTERNS = [/already\s+flighting/i, /cannot\s+send\s+off.waitlist\s+email/i];
function isAlreadyFlighting(msg: string): boolean {
  return FLIGHTING_PATTERNS.some(re => re.test(msg));
}

// ── CSV cell helper ────────────────────────────────────────────────────────────

/** RFC-4180 quote a CSV cell only when it contains a quote, comma or newline. */
function cell(v: string): string {
  return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

// ── Main ───────────────────────────────────────────────────────────────────────

/**
 * Run the batch. Dry-run prints the eligible / pre-skipped domains and stops.
 * Writes reports/screenshot-csv-<date>.csv (or --out). Skip-list writes are the only other
 * side effect.
 */
async function main(): Promise<void> {
  const raw     = fs.readFileSync(path.resolve(csvFile!), "utf-8");
  const allRows = parseCsv(raw);
  const skip    = new Set(skipList.getAll().map(e => e.domain));
  const TODAY   = new Date().toISOString().slice(0, 10);
  const DESKTOP = path.join(os.homedir(), "Desktop");

  // Only rows marked Screenshot = "No" are work; any other value (Yes, blank) is ignored.
  const noRows      = allRows.filter(r => r.screenshot.toLowerCase() === "no");
  const preSkipped  = noRows.filter(r => skip.has(r.domain));
  const eligible    = noRows.filter(r => !skip.has(r.domain));

  console.log(`\n  Screenshot CSV Runner`);
  console.log(`  ─────────────────────`);
  console.log(`  Total rows      : ${allRows.length}`);
  console.log(`  Screenshot = No : ${noRows.length}`);
  console.log(`  Pre-skipped     : ${preSkipped.length}`);
  console.log(`  Eligible        : ${eligible.length}\n`);

  if (dryRun) {
    console.log("  [Dry run] Eligible domains:");
    eligible.forEach(r => console.log(`    • ${r.domain}`));
    console.log("\n  [Dry run] Pre-skipped domains:");
    preSkipped.forEach(r => console.log(`    • ${r.domain} — ${skip.has(r.domain) ? "in skip list" : ""}`));
    return;
  }

  if (!eligible.length) {
    console.log("  Nothing to run.\n");
    return;
  }

  const opts: ApiCheckOptions = {
    autoQuery:    true,
    forceRefresh: forceRefresh,
    screenshot:   !noScreenshot,
    emailAssets:  emailAssets,
    device:       "desktop",
    headless:     true,
  };

  const results: RowResult[] = [
    ...preSkipped.map(r => ({ ...r, status: "skipped_existing" as RowStatus })),
  ];

  // Simple worker pool: 4 async workers shift from one shared queue (safe — JS is single-threaded
  // between awaits). Results land in completion order, not input order.
  const CONCURRENCY = 4;
  const queue       = [...eligible];
  let done = 0;

  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
      while (queue.length > 0) {
        const row = queue.shift()!;

        // Skip if already captured today
        if (skipToday && fs.existsSync(path.join(DESKTOP, TODAY, row.domain, "after.png"))) {
          results.push({ ...row, status: "skipped_today" });
          done++;
          process.stdout.write(`  [⏭] ${row.domain} — today\n`);
          continue;
        }

        process.stdout.write(`  [→] ${row.domain}\n`);
        const t0 = Date.now();
        const r  = await ScreenshotApi.fetchResult(row.domain, opts);
        const ms = Date.now() - t0;
        done++;

        if (r.ok) {
          results.push({ ...row, status: "done", durationMs: ms });
          process.stdout.write(`  [✔] ${row.domain} — ${(ms / 1000).toFixed(1)}s\n`);
        } else {
          // No reason from the API ⇒ the literal "Unknown" (a failure with no explanation).
          const reason = r.failReason ?? r.error ?? "Unknown";
          if (isAlreadyFlighting(reason)) {
            results.push({ ...row, status: "skipped_new", failReason: reason, durationMs: ms });
            await skipList.upsert(row.domain, reason, "auto_detected", {
              projectId: row.projectId || undefined,
              platform:  row.platform  || undefined,
            });
            process.stdout.write(`  [⚡] ${row.domain} — skip-listed: ${reason}\n`);
          } else {
            results.push({ ...row, status: "failed", failReason: reason, durationMs: ms });
            process.stdout.write(`  [✖] ${row.domain} — ${reason}\n`);
          }
        }

        // Note: the % is of eligible rows, which includes ones later skipped as "today".
        const pct = Math.round((done / eligible.length) * 100);
        process.stdout.write(`  Progress: ${done}/${eligible.length} (${pct}%)\r`);
      }
    })
  );

  // ── Summary ──────────────────────────────────────────────────────────────────
  const succeeded     = results.filter(r => r.status === "done").length;
  const failed        = results.filter(r => r.status === "failed").length;
  const skipExist     = results.filter(r => r.status === "skipped_existing").length;
  const skipNew       = results.filter(r => r.status === "skipped_new").length;
  const skipToday_cnt = results.filter(r => r.status === "skipped_today").length;

  console.log(`\n\n  ── Results ────────────────`);
  console.log(`  Succeeded    : ${succeeded}`);
  console.log(`  Failed       : ${failed}`);
  console.log(`  Skip (list)  : ${skipExist}`);
  console.log(`  Skip (new)   : ${skipNew}`);
  console.log(`  Skip (today) : ${skipToday_cnt}`);
  console.log(`  ───────────────────────────`);
  console.log(`  Total        : ${results.length}\n`);

  // ── Write output CSV ──────────────────────────────────────────────────────────
  const ts      = new Date().toISOString().slice(0, 10);
  const outPath = outFile
    ? path.resolve(outFile)
    : path.join(process.cwd(), "reports", `screenshot-csv-${ts}.csv`);

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const csvOut = [
    "#,domain,advertiserId,projectId,platform,status,failReason,durationMs",
    ...results.map((r, i) =>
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
    ),
  ].join("\r\n");
  fs.writeFileSync(outPath, csvOut, "utf-8");
  console.log(`  Report saved: ${outPath}\n`);
}

main().catch(e => { console.error("Fatal:", e); process.exit(1); });
