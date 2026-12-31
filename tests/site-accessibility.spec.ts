/**
 * Site Accessibility Check
 *
 * Scans every site in sites.json and flags stores with genuine access barriers.
 * A site is ACCESSIBLE if it loads normally — even if the chat widget is absent.
 * Only genuine access/loading failures are flagged as non-accessible:
 *
 *   ✖ NON-ACCESSIBLE:
 *     - Store currently unavailable (HTTP 402)
 *     - Connection not private / not secure (SSL/TLS error)
 *     - Password Protected / Opening Soon
 *     - Cloudflare block (HTTP 409)
 *     - Other HTTP errors (HTTP 423, 403, 404, etc.)
 *     - Store unavailable / not found (DNS / connection error)
 *
 *   ✔ ACCESSIBLE (pass — skip):
 *     - Chat entry point found
 *     - Site loads normally but chat widget is not deployed
 *
 * Output:
 *   - Playwright HTML report
 *   - reports/YYYY-MM-DD_Site-Accessibility.csv
 *   - screenshots/accessibility/YYYY-MM-DD/<site-name>.png  (non-accessible sites only)
 *
 * Run:
 *   npm run test:accessibility
 *
 * Caution — this spec predates OPERATING-RULES.md §7 and does NOT follow it:
 *   - it judges a store from ChatAgent.checkSiteStatus()'s TEXT labels, so a
 *     "coming soon" phrase (banned barrier signal) or a bot challenge (should
 *     be REVIEW, never inaccessible) marks a site NON-ACCESSIBLE;
 *   - any label that matches no barrier pattern (incl. "Unknown" and
 *     "No JavaScript …") counts as ACCESSIBLE — UNKNOWN folded into a verdict.
 * The authoritative classifier is tools/modules/site-verdict.ts (used by the
 * hub's 🔍 Accessibility tool and tests/site-verdict-browser.spec.ts).
 * With several workers every worker's afterAll writes the SAME CSV path, so
 * the file holds only the last worker's sites.
 */

import { test, expect } from "@playwright/test";
import { ChatAgent }    from "../src/pages/ChatAgent";
import { Logger }       from "../src/helpers/Logger";
import { attachScreenshot, loadSites } from "./helpers";
import * as fs          from "fs";
import * as path        from "path";

const sites = loadSites();

const log         = new Logger("SiteAccessibility");
const urlParams   = process.env.URL_PARAMS ?? "setflight=test_traffic%2Caichat";
const TODAY       = new Date().toISOString().slice(0, 10);
const REPORT      = path.join("reports", `${TODAY}_Site-Accessibility.csv`);
const SHOT_DIR    = path.join("screenshots", "accessibility", TODAY);

// Created at module load (i.e. in every worker, even if no site fails).
fs.mkdirSync(SHOT_DIR, { recursive: true });

// ── Access barrier categories ─────────────────────────────────────────────────
// If errorDetail matches one of these, the site is non-accessible.
// "Chat entry point not found" means the site loaded fine — not an access issue.
// Matched against checkSiteStatus()'s errorDetail strings, e.g.
// "HTTP 403 - Access forbidden", "DNS resolution failed - domain does not exist".
// HTTP 400/401 are deliberately absent (40[2-9] starts at 402).
const ACCESS_BARRIER_PATTERNS = [
  /HTTP 40[2-9]/i,
  /HTTP 4[1-9]\d/i,
  /HTTP 5\d\d/i,
  /connection not private/i,
  /ssl\/tls/i,
  /dns resolution failed/i,
  /password wall/i,
  /coming soon/i,
  /launching soon/i,
  /cloudflare/i,
  /store is closed/i,
  /store.*unavailable/i,
  /store.*not found/i,
  /domain.*expired/i,
  /bot protection/i,
  /access forbidden/i,
];

/** True if the status label names an access barrier; "" or an unmatched label ⇒ false (treated as accessible). */
function isAccessBarrier(errorDetail: string): boolean {
  return ACCESS_BARRIER_PATTERNS.some(re => re.test(errorDetail));
}

// ── Result store ──────────────────────────────────────────────────────────────
/** One CSV row; collected per worker and written in afterAll. */
interface AccessResult {
  name:       string;
  url:        string;
  accessible: boolean;
  reason:     string;
}
const results: AccessResult[] = [];

// ── Spec ──────────────────────────────────────────────────────────────────────
// No retries: a retry would push a second result row for the same site.
test.describe.configure({ retries: 0 });

test.describe("Site Accessibility Check", () => {

  for (const site of sites) {
    const siteUrl = `${site.url.split("?")[0]}?${urlParams}`;

    // One test per site: classify, annotate, screenshot; soft-fail when
    // non-accessible so every site still runs.
    test(`[ACCESSIBILITY] ${site.name}`, async ({ page }, testInfo) => {
      const chatAgent = new ChatAgent(page);
      const status    = await chatAgent.checkSiteStatus(siteUrl);

      // ACCESSIBLE: chat found, OR site loaded but widget not deployed
      const accessible = status.found ||
        !isAccessBarrier(status.errorDetail ?? "");

      const reason = status.found
        ? "Chat entry found"
        : (status.errorDetail ?? "Unknown");

      results.push({ name: site.name, url: site.url, accessible, reason });

      testInfo.annotations.push({
        type:        accessible ? "ACCESSIBLE" : "NON_ACCESSIBLE",
        description: `${site.name}: ${reason}`,
      });

      // Always attach to HTML report
      await attachScreenshot(page, `${site.name} – accessibility`, testInfo);

      // Save to disk for non-accessible sites so you can review without opening the report
      if (!accessible) {
        const safeName = site.name.replace(/[^a-z0-9_\-]/gi, "_");
        const shotPath = path.join(SHOT_DIR, `${safeName}.png`);
        await page.screenshot({ path: shotPath, fullPage: true }).catch(() => {});
        log.info(`📸 Saved: ${shotPath}  reason: ${reason}`);
      }

      expect
        .soft(accessible, `${site.name}: ${reason}`)
        .toBe(true);
    });
  }

  // ── Teardown: summary table + CSV export ──────────────────────────────────
  test.afterAll(() => {
    const accessible    = results.filter(r => r.accessible);
    const nonAccessible = results.filter(r => !r.accessible);

    // ── Group non-accessible by category ──────────────────────────────────
    const categories = new Map<string, string[]>();
    for (const r of nonAccessible) {
      const key = r.reason;
      if (!categories.has(key)) categories.set(key, []);
      categories.get(key)!.push(r.name);
    }

    // ── Console table ──────────────────────────────────────────────────────
    const W   = 60;
    const SEP = "─".repeat(W);
    log.info("");
    log.info(`┌${SEP}┐`);
    log.info(`│ ${"Site Accessibility Report".padEnd(W - 2)} │`);
    log.info(`│ ${`Scanned: ${results.length}  Accessible: ${accessible.length}  Blocked: ${nonAccessible.length}`.padEnd(W - 2)} │`);
    log.info(`├${SEP}┤`);

    if (nonAccessible.length === 0) {
      log.info(`│ ${"✔ All sites accessible — no access barriers detected.".padEnd(W - 2)} │`);
    } else {
      log.info(`│ ${"NON-ACCESSIBLE SITES".padEnd(W - 2)} │`);
      log.info(`├${SEP}┤`);
      for (const r of nonAccessible) {
        log.info(`│  \x1b[31m✖\x1b[0m ${r.name.padEnd(38)} ${r.reason.slice(0, W - 44)} │`);
      }
      log.info(`├${SEP}┤`);
      log.info(`│ ${"BREAKDOWN BY REASON".padEnd(W - 2)} │`);
      log.info(`├${SEP}┤`);
      for (const [reason, names] of [...categories.entries()].sort((a, b) => b[1].length - a[1].length)) {
        log.info(`│  ${String(names.length).padStart(3)}x  ${reason.slice(0, W - 9).padEnd(W - 9)} │`);
      }
    }
    log.info(`└${SEP}┘`);

    // ── CSV export ─────────────────────────────────────────────────────────
    // Every value double-quoted with embedded quotes doubled (RFC 4180);
    // CRLF line endings so Excel opens it cleanly. Overwrites today's file.
    fs.mkdirSync("reports", { recursive: true });
    const rows = [
      ["Site", "URL", "Accessible", "Reason"],
      ...results.map(r => [r.name, r.url, r.accessible ? "YES" : "NO", r.reason]),
    ];
    const csv = rows.map(r => r.map(v => `"${String(v).replace(/"/g, '""')}"`).join(",")).join("\r\n");
    fs.writeFileSync(REPORT, csv, "utf-8");
    log.info(`📊 CSV report saved: ${REPORT}`);
  });
});
