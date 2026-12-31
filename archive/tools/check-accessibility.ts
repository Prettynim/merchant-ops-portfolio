#!/usr/bin/env ts-node
/**
 * tools/check-accessibility.ts
 *
 * Opens each site in a real Chromium browser and checks if it is accessible.
 * No chat widget detection — pure site load + content analysis.
 *
 * Output columns (written back to CSV):
 *   AdID, Brand, is_accessible, reason, http_status, final_url, load_time_ms, checked_at
 *
 * Usage:
 *   npm run check:accessibility
 *   npx ts-node --project tools/tsconfig.json tools/check-accessibility.ts
 *   npx ts-node --project tools/tsconfig.json tools/check-accessibility.ts --input "C:\path\to\file.csv" --output "C:\path\to\out.csv"
 */

import * as fs   from "fs";
import * as path from "path";
import { chromium } from "@playwright/test";
import {
  NAV_TIMEOUT_MS, NAV_RETRY_MS, CHALLENGE_WAIT_MS,
  BOT_CHALLENGE_RE, resolveHost, collectEvidence, classifyRendered,
  dismissInterstitials, waitForContent, waitOutChallenge, captureShot, readVisible, describePage,
} from "./modules/site-verdict";

// ── Config ────────────────────────────────────────────────────────────────────

const CONCURRENCY       = 4;
const NAV_TIMEOUT       = NAV_TIMEOUT_MS;  // authoritative check — generous by default
const NAV_TIMEOUT_RETRY = NAV_RETRY_MS;    // one retry for timed-out sites

const DEFAULT_INPUT  = "c:/Users/v-youngki/OneDrive - /Desktop/Merchant Testing_is_accessible.csv";
const DEFAULT_OUTPUT = "c:/Users/v-youngki/OneDrive - /Desktop/Merchant Testing_is_accessible.csv";
const CHECKPOINT_FILE = "reports/accessibility-checkpoint.csv";

// ── CLI args ──────────────────────────────────────────────────────────────────

const args   = process.argv.slice(2);
const argMap = new Map<string, string>();
for (let i = 0; i < args.length - 1; i += 2) argMap.set(args[i], args[i + 1]);

const INPUT_FILE  = argMap.get("--input")  ?? DEFAULT_INPUT;
const OUTPUT_FILE = argMap.get("--output") ?? DEFAULT_OUTPUT;

// ── Result type ───────────────────────────────────────────────────────────────

type Verdict = "True" | "False" | "Review";

interface CheckResult {
  verdict:    Verdict;
  reason:     string;
  httpStatus: number;
  finalUrl:   string;
  loadTimeMs: number;
  /** What was actually on screen (negative verdicts only). */
  observed?:  string;
  /** Screenshot path (negative verdicts only). */
  screenshot?: string;
}

/** Screenshots of every site this run calls inaccessible. */
const SHOT_DIR = path.join("reports", "access-shots", new Date().toISOString().slice(0, 10));

// ── Site check ────────────────────────────────────────────────────────────────

async function checkSite(
  page: import("playwright-core").Page,
  url:  string,
  isRetry = false,
): Promise<CheckResult> {
  let httpStatus = 0;
  let finalUrl   = url;
  const t0       = Date.now();

  try {
    const response = await page.goto(url, {
      waitUntil: "domcontentloaded",
      timeout:   isRetry ? NAV_TIMEOUT_RETRY : NAV_TIMEOUT,
    });

    httpStatus = response?.status() ?? 0;

    // A JS storefront paints well after domcontentloaded — a blank page gets the
    // full budget before it is judged, not an instant "empty render" verdict.
    let wait = await waitForContent(page);

    // Accept cookie / region / age overlays; they blank the readable body text and
    // make a live store look empty. Accept-and-continue only, never decline.
    const dismissed = await dismissInterstitials(page);
    if (dismissed.accepted.length && !wait.painted) wait = await waitForContent(page);

    let ev = await collectEvidence(page, httpStatus);

    // A bot/CDN interstitial clears itself once its JS check passes — wait it
    // out, and only then fall back to one reload.
    if (!isRetry && (BOT_CHALLENGE_RE.test(ev.bodyText) || BOT_CHALLENGE_RE.test(ev.title))) {
      const ch = await waitOutChallenge(page);
      if (!ch.cleared) {
        await page.waitForTimeout(CHALLENGE_WAIT_MS);
        const again = await page.reload({ waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_RETRY }).catch(() => null);
        httpStatus  = again?.status() ?? httpStatus;
        await waitOutChallenge(page);
      }
      wait        = await waitForContent(page);
      await dismissInterstitials(page);
      ev          = await collectEvidence(page, httpStatus);
    }

    finalUrl = ev.finalUrl;
    const loadTimeMs = Date.now() - t0;

    // All classification lives in ./modules/site-verdict — structure beats wording,
    // so a live storefront is never condemned by marketing copy.
    const cls = classifyRendered(ev);
    const verdict: Verdict = cls.verdict === "ACCESSIBLE" ? "True"
                           : cls.verdict === "REVIEW"     ? "Review"
                           : "False";

    if (verdict === "True") return { verdict, reason: cls.reason, httpStatus, finalUrl, loadTimeMs };

    // Receipt for every negative verdict: a screenshot plus what was on screen.
    const vis  = await readVisible(page);
    const shot = await captureShot(page, SHOT_DIR, new URL(url).hostname);
    return {
      verdict, reason: cls.reason, httpStatus, finalUrl, loadTimeMs,
      observed: describePage(ev, vis, wait), screenshot: shot,
    };

  } catch (err: unknown) {
    const loadTimeMs = Date.now() - t0;
    const msg   = (err instanceof Error ? err.message : String(err));
    const lower = msg.toLowerCase();

    // Redirect mid-navigation — follow the final URL to verify it's a real page
    if (/interrupted by another navigation|err_aborted/i.test(msg)) {
      const redirectedTo = page.url();
      if (redirectedTo && redirectedTo !== url && redirectedTo !== "about:blank") {
        try {
          const res2  = await page.goto(redirectedTo, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT });
          const st2   = res2?.status() ?? 0;
          const load2 = Date.now() - t0;
          if (st2 >= 400)
            return { verdict: "Review", reason: `Redirect target unavailable (HTTP ${st2})`, httpStatus: st2, finalUrl: redirectedTo, loadTimeMs: load2 };
          return { verdict: "True", reason: "Redirected to custom domain", httpStatus: st2, finalUrl: redirectedTo, loadTimeMs: load2 };
        } catch {
          // redirect target also failed
        }
      }
      return { verdict: "Review", reason: "Redirect target unreachable", httpStatus, finalUrl: page.url() ?? url, loadTimeMs };
    }
    if (/cert|ssl|tls|certificate/i.test(lower))
      return { verdict: "False",  reason: "SSL/TLS error - Connection not private",  httpStatus, finalUrl, loadTimeMs };
    if (/err_name_not_resolved|getaddrinfo|dns/i.test(lower))
      return { verdict: "False",  reason: "DNS resolution failed - Store not found", httpStatus, finalUrl, loadTimeMs };
    if (/err_connection_refused/i.test(lower))
      return { verdict: "Review", reason: "Connection refused",                      httpStatus, finalUrl, loadTimeMs };
    if (/err_network_io_suspended/i.test(lower)) {
      if (!isRetry) {
        console.log(`  ⏱  Network suspended — retrying: ${url}`);
        await new Promise(r => setTimeout(r, 2000));
        return checkSite(page, url, true);
      }
      return { verdict: "Review", reason: "Network IO suspended",                   httpStatus, finalUrl, loadTimeMs };
    }
    if (/timeout|exceeded/i.test(lower)) {
      if (!isRetry) {
        console.log(`  ⏱  Timeout — retrying: ${url}`);
        return checkSite(page, url, true);
      }
      return { verdict: "Review", reason: "Connection timeout",                     httpStatus, finalUrl, loadTimeMs };
    }

    return { verdict: "Review", reason: `Connection error: ${msg.split("\n")[0] ?? "unknown"}`, httpStatus, finalUrl, loadTimeMs };
  }
}

// ── CSV helpers ───────────────────────────────────────────────────────────────

interface CsvRow {
  adId:  string;
  brand: string;
}

function parseCsv(raw: string): CsvRow[] {
  return raw
    .split(/\r?\n/)
    .slice(1)                           // skip header
    .map(line => {
      const cols = line.match(/("(?:[^"]|"")*"|[^,]*)/g)
        ?.map(v => v.replace(/^"|"$/g, "").replace(/""/g, '"')) ?? [];
      return {
        adId:  (cols[0] ?? "").trim(),
        brand: (cols[1] ?? "").trim(),
      };
    })
    .filter(r => r.adId.length > 0);
}

const CSV_HEADER = "AdID,Brand,is_accessible,reason,http_status,final_url,load_time_ms,checked_at,what_was_on_screen,screenshot";

interface OutputRow extends CsvRow {
  isAccessible: string;
  reason:       string;
  httpStatus:   number;
  finalUrl:     string;
  loadTimeMs:   number;
  checkedAt:    string;
  observed:     string;
  screenshot:   string;
}

function toLine(r: OutputRow): string {
  const cols = [
    r.adId,
    r.brand,
    r.isAccessible,
    r.reason,
    String(r.httpStatus),
    r.finalUrl,
    String(r.loadTimeMs),
    r.checkedAt,
    r.observed,
    r.screenshot,
  ];
  return cols
    .map(v => (v.includes(",") || v.includes('"') || v.includes("\n"))
      ? `"${v.replace(/"/g, '""')}"` : v)
    .join(",");
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  console.log(`\n  Site Accessibility Check  ·  ${new Date().toLocaleString()}`);
  console.log(`  Input : ${INPUT_FILE}`);
  console.log(`  Output: ${OUTPUT_FILE}\n`);

  if (!fs.existsSync(INPUT_FILE)) {
    console.error(`  ✖ File not found: ${INPUT_FILE}`);
    process.exit(1);
  }

  const raw  = fs.readFileSync(INPUT_FILE, "utf-8");
  const rows = parseCsv(raw);

  console.log(`  Sites   : ${rows.length}`);
  console.log(`  Workers : ${CONCURRENCY}\n`);

  const browser = await chromium.launch({ headless: true });

  const workerContexts = await Promise.all(
    Array.from({ length: CONCURRENCY }, () =>
      browser.newContext({
        userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36",
        viewport:  { width: 1280, height: 720 },
        ignoreHTTPSErrors: true,
      })
    )
  );
  const workerPages = await Promise.all(workerContexts.map(ctx => ctx.newPage()));

  const output: OutputRow[] = new Array(rows.length);
  let done = 0, accessible = 0, blocked = 0;
  const queue = rows.map((r, i) => ({ row: r, idx: i }));

  await Promise.all(workerPages.map(async (page, workerIdx) => {
    await new Promise(r => setTimeout(r, workerIdx * 1500));
    while (true) {
      const item = queue.shift();
      if (!item) break;

      const { row, idx } = item;
      // A non-myshopify adID is a dot-slug (`vehillanos-com-co` = `vehillanos.com.co`);
      // navigating the slug verbatim reports live stores as DNS failures.
      const host   = await resolveHost(row.adId);
      const result = host
        ? await checkSite(page, `https://example.invalid`)
        : { verdict: "False" as Verdict, reason: "DNS resolution failed - no candidate hostname resolves", httpStatus: 0, finalUrl: "", loadTimeMs: 0 };
      const now    = new Date().toISOString();

      output[idx] = {
        adId:         row.adId,
        brand:        row.brand,
        isAccessible: result.verdict,
        reason:       result.reason,
        httpStatus:   result.httpStatus,
        finalUrl:     result.finalUrl,
        loadTimeMs:   result.loadTimeMs,
        checkedAt:    now,
        observed:     result.observed ?? "",
        screenshot:   result.screenshot ?? "",
      };

      done++;
      if (result.verdict === "True") {
        accessible++;
      } else {
        blocked++;
        const icon = result.verdict === "Review" ? "  ?" : "  ✖";
        console.log(`${icon} [${String(done).padStart(4)}/${rows.length}] ${row.adId.padEnd(45)} ${result.reason}`);
        // Print what was on screen so a wrong verdict is obvious in the run log.
        if (result.observed)   console.log(`        seen: ${result.observed}`);
        if (result.screenshot) console.log(`        shot: ${result.screenshot}`);
      }

      // Progress + checkpoint every 50 sites
      if (done % 50 === 0) {
        const review  = output.filter(r => r?.isAccessible === "Review").length;
        const pct     = ((done / rows.length) * 100).toFixed(1);
        console.log(`  ── ${done}/${rows.length} (${pct}%)  ✔ ${accessible}  ? ${review}  ✖ ${blocked - review}`);
        try {
          fs.mkdirSync("reports", { recursive: true });
          const completed = output.filter(Boolean);
          fs.writeFileSync(
            CHECKPOINT_FILE,
            [CSV_HEADER, ...completed.map(toLine)].join("\r\n"),
            "utf-8",
          );
        } catch { /* non-fatal */ }
      }
    }
  }));

  await Promise.all(workerContexts.map(ctx => ctx.close()));
  await browser.close();

  // ── Final save ────────────────────────────────────────────────────────────
  const csv = [CSV_HEADER, ...output.map(toLine)].join("\r\n");
  fs.writeFileSync(OUTPUT_FILE, csv, "utf-8");

  const review   = output.filter(r => r?.isAccessible === "Review").length;
  const falseCount = output.filter(r => r?.isAccessible === "False").length;
  const pct      = rows.length > 0 ? ((accessible / rows.length) * 100).toFixed(1) : "0.0";
  console.log(`\n  ─────────────────────────────────────────────────`);
  console.log(`  Total      : ${rows.length}`);
  console.log(`  True       : ${accessible}  (${pct}%)`);
  console.log(`  Review     : ${review}`);
  console.log(`  False      : ${falseCount}`);
  console.log(`  ─────────────────────────────────────────────────`);
  console.log(`  ✔ Saved: ${OUTPUT_FILE}\n`);
}

main().catch(err => {
  console.error("Fatal:", err);
  process.exit(1);
});
