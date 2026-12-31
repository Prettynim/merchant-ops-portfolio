/**
 * Merchant Accessibility Check
 *
 * Reads sites from the Merchant Testing CSV on OneDrive Desktop.
 * For every site:
 *   - Navigates and classifies the access status
 *   - Saves a full-page screenshot to disk when NOT accessible
 *   - Attaches screenshot to the HTML report for every site
 *
 * Output:
 *   - screenshots/merchant-accessibility/YYYY-MM-DD/<site>.png  (non-accessible only)
 *   - reports/YYYY-MM-DD_Merchant-Accessibility.csv
 *
 * Run:
 *   npm run test:merchant-accessibility
 *
 * Purpose: re-check a hand-maintained "is this merchant accessible?" CSV
 * against a live browser and put the new verdict beside the original one
 * (Original_is_accessible vs Test_Result) for review.
 *
 * Caution:
 *   - The CSV is read at MODULE LOAD from a per-user OneDrive path
 *     (override: MERCHANT_ACCESSIBILITY_CSV). If it is missing the spec does
 *     NOT throw — the "Chrome" project matches this file, so a throw would
 *     break `npm test` on every machine without it. Instead it registers ONE
 *     skipped test naming the path: a missing input is reported, never read
 *     as "zero merchants" (OPERATING-RULES.md §0).
 *   - Column 0 is the adID (advertiser ID — the merchant's key), used AS the
 *     domain. That only holds for adIDs that are real hostnames; dot-slugged
 *     non-Shopify adIDs are not URLs (OPERATING-RULES.md §6).
 *   - The classification is an inline copy of ChatAgent.checkSiteStatus()'s
 *     text rules and predates §7: "coming soon" and bot challenges are marked
 *     NOT_ACCESSIBLE (§7 bans the first and makes the second REVIEW).
 *     The authoritative classifier is tools/modules/site-verdict.ts.
 *   - `ACCESS_BARRIER_PATTERNS` / `isAccessBarrier` below are never called.
 */

import { test, expect } from "@playwright/test";
import { Logger }       from "../src/helpers/Logger";
import { attachScreenshot } from "./helpers";
import * as fs   from "fs";
import * as path from "path";
import * as os   from "os";

const log     = new Logger("MerchantAccessibility");
const TODAY   = new Date().toISOString().slice(0, 10);
const SHOT_DIR = path.join("screenshots", "merchant-accessibility", TODAY);
const REPORT   = path.join("reports", `${TODAY}_Merchant-Accessibility.csv`);

fs.mkdirSync(SHOT_DIR,   { recursive: true });
fs.mkdirSync("reports",  { recursive: true });

// ── CSV source ────────────────────────────────────────────────────────────────
// MERCHANT_ACCESSIBILITY_CSV overrides the default per-user OneDrive location.
const CSV_PATH = process.env.MERCHANT_ACCESSIBILITY_CSV || path.join(
  os.homedir(),
  "OneDrive - ",
  "Desktop",
  "Merchant Testing_is_accessible.csv",
);
// Checked once at load: a missing file skips the spec (see header), never throws.
const CSV_FOUND = fs.existsSync(CSV_PATH);

// ── Parse CSV ─────────────────────────────────────────────────────────────────
// Columns: AdID(0), Brand(1), Status(2), is_accessible(3), Note(4), …
/** One CSV row: the host to visit plus the original verdict/note to echo back. */
interface SiteEntry {
  domain:           string;
  originalResult:   string;   // True / False
  originalNote:     string;
}

/**
 * Minimal CSV reader: skips the header and blank lines, splits on bare
 * commas (no quote handling — a quoted value containing a comma would shift
 * every later column). Rows with an empty column 0 are dropped. Throws if
 * the file cannot be read (see header).
 */
function parseCsv(filePath: string): SiteEntry[] {
  const lines = fs.readFileSync(filePath, "utf-8")
    .replace(/\r\n/g, "\n")
    .split("\n");

  const entries: SiteEntry[] = [];
  for (let i = 1; i < lines.length; i++) {          // skip header
    const line = lines[i].trim();
    if (!line) continue;

    // Split on commas — values never contain quotes in this file
    const cols = line.split(",");
    const domain = cols[0]?.trim();
    if (!domain) continue;

    entries.push({
      domain,
      originalResult: cols[3]?.trim() ?? "",
      originalNote:   cols[4]?.trim() ?? "",
    });
  }
  return entries;
}

const sites = CSV_FOUND ? parseCsv(CSV_PATH) : [];
if (CSV_FOUND) log.info(`Loaded ${sites.length} sites from CSV`);

// ── Access barrier classification ────────────────────────────────────────────
// Dead code: copied from site-accessibility.spec.ts but never used — the test
// body below assigns `accessible` / `reason` directly.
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

/** Unused (see above). */
function isAccessBarrier(detail: string): boolean {
  return ACCESS_BARRIER_PATTERNS.some(re => re.test(detail));
}

// ── Result store ──────────────────────────────────────────────────────────────
/** One output CSV row: original verdict beside the re-test. */
interface Result {
  domain:         string;
  originalResult: string;
  originalNote:   string;
  testResult:     "ACCESSIBLE" | "NOT_ACCESSIBLE";
  testReason:     string;
  screenshotPath: string;
}
const results: Result[] = [];

// ── Spec ──────────────────────────────────────────────────────────────────────
const urlParams = process.env.URL_PARAMS ?? "setflight=test_traffic%2Caichat";

// Independent per-site tests, spread across workers (`--workers=4` in the npm
// script). No retries — a retry would duplicate a CSV row. As in the other
// accessibility spec, `results` is per worker, so each worker's afterAll
// overwrites the same CSV with only its own sites.
test.describe.configure({ retries: 0, mode: "parallel" });

test.describe("Merchant Accessibility Check", () => {

  // No CSV ⇒ one visible skip that names the path, instead of a collection
  // error (breaks every project run) or zero tests (reads as "nothing to check").
  if (!CSV_FOUND) {
    test("merchant CSV present", () => {
      test.skip(true, `Merchant CSV not found: ${CSV_PATH} — set MERCHANT_ACCESSIBILITY_CSV to run this spec`);
    });
  }

  for (const site of sites) {
    const siteUrl = `https://example.invalid`;

    // Same ladder as checkSiteStatus: navigation error → HTTP status → body
    // text; the first barrier found sets `accessible = false` and later
    // stages are skipped. Default is ACCESSIBLE — note an empty / unreadable
    // body (innerText failed → "") also ends as "Site loads normally".
    test(`[MERCHANT] ${site.domain}`, async ({ page }, testInfo) => {
      let accessible = true;
      let reason     = "Site loads normally";

      // ── Navigate ────────────────────────────────────────────────────────────
      let response: import("@playwright/test").Response | null = null;
      try {
        response = await page.goto(siteUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
      } catch (err: unknown) {
        const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
        accessible = false;
        if (/err_cert_|certificate|ssl|tls/i.test(msg))
          reason = "Connection not private / SSL error";
        else if (/err_name_not_resolved|getaddrinfo/i.test(msg))
          reason = "DNS resolution failed";
        else
          reason = "Connection error / store unavailable";
      }

      // ── HTTP status ─────────────────────────────────────────────────────────
      if (accessible) {
        const status = response?.status() ?? 0;
        if (status === 402) { accessible = false; reason = "Store currently unavailable (HTTP 402)"; }
        else if (status === 403) { accessible = false; reason = "HTTP 403 - Access forbidden"; }
        else if (status === 404) { accessible = false; reason = "HTTP 404 - Store not found"; }
        else if (status === 409) { accessible = false; reason = "Cloudflare block (HTTP 409)"; }
        else if (status === 423) { accessible = false; reason = "Store locked (HTTP 423)"; }
        else if (status >= 400)  { accessible = false; reason = `HTTP ${status} - Store unavailable`; }
      }

      // ── Page content analysis ───────────────────────────────────────────────
      if (accessible) {
        const bodyText = await page.locator("body").innerText({ timeout: 5_000 }).catch(() => "");
        const lower = bodyText.toLowerCase();

        const hasPasswordForm = await page.locator('form[action="/password"]')
          .isVisible({ timeout: 1_500 }).catch(() => false);

        if (hasPasswordForm || /enter.*using.*password|this store is password protected/i.test(lower))
          { accessible = false; reason = "Password Protected"; }
        else if (/coming soon|launching soon|opening soon/i.test(lower))
          { accessible = false; reason = "Coming Soon / Not yet open"; }
        else if (/this store is (currently )?unavailable|store.*is closed|temporarily closed/i.test(lower))
          { accessible = false; reason = "Store is closed or unavailable"; }
        else if (/this domain is no longer|we couldn.t find this store/i.test(lower))
          { accessible = false; reason = "Domain expired or misconfigured"; }
        else if (/just a moment|checking your browser|ddos protection|verify you are human/i.test(lower))
          { accessible = false; reason = "Bot protection / Cloudflare challenge"; }
      }

      let screenshotPath = "";

      // Evidence on disk only for blocked sites; file name = domain with
      // anything outside [A-Za-z0-9_-] replaced by "_".
      if (!accessible) {
        const safeName = site.domain.replace(/[^a-z0-9_\-]/gi, "_");
        screenshotPath = path.join(SHOT_DIR, `${safeName}.png`);
        await page.screenshot({ path: screenshotPath, fullPage: true }).catch(() => {
          screenshotPath = "(screenshot failed)";
        });
        log.info(`📸 ${site.domain}  →  ${reason}`);
        log.info(`   Saved: ${screenshotPath}`);
      }

      // Always attach to HTML report
      await attachScreenshot(page, `${site.domain}`, testInfo);

      results.push({
        domain:         site.domain,
        originalResult: site.originalResult,
        originalNote:   site.originalNote,
        testResult:     accessible ? "ACCESSIBLE" : "NOT_ACCESSIBLE",
        testReason:     reason,
        screenshotPath,
      });

      testInfo.annotations.push({
        type:        accessible ? "ACCESSIBLE" : "NOT_ACCESSIBLE",
        description: `${site.domain}: ${reason}`,
      });

      expect
        .soft(accessible, `${site.domain}: ${reason}`)
        .toBe(true);
    });
  }

  // ── Teardown: summary + CSV export ───────────────────────────────────────
  test.afterAll(() => {
    // Nothing was checked: write no report rather than an empty one.
    if (!CSV_FOUND) return;
    const accessible    = results.filter(r => r.testResult === "ACCESSIBLE");
    const nonAccessible = results.filter(r => r.testResult === "NOT_ACCESSIBLE");

    // Group non-accessible by reason
    const byReason = new Map<string, number>();
    for (const r of nonAccessible) {
      byReason.set(r.testReason, (byReason.get(r.testReason) ?? 0) + 1);
    }

    const W   = 70;
    const SEP = "─".repeat(W);
    log.info(`\n┌${SEP}┐`);
    log.info(`│ ${"Merchant Accessibility Report".padEnd(W - 2)} │`);
    log.info(`│ ${`Scanned: ${results.length}  Accessible: ${accessible.length}  Blocked: ${nonAccessible.length}`.padEnd(W - 2)} │`);
    log.info(`├${SEP}┤`);

    if (nonAccessible.length === 0) {
      log.info(`│ ${"✔ All sites accessible.".padEnd(W - 2)} │`);
    } else {
      log.info(`│ ${"BREAKDOWN BY REASON".padEnd(W - 2)} │`);
      log.info(`├${SEP}┤`);
      for (const [reason, count] of [...byReason.entries()].sort((a, b) => b[1] - a[1])) {
        log.info(`│  ${String(count).padStart(4)}x  ${reason.slice(0, W - 10).padEnd(W - 10)} │`);
      }
    }
    log.info(`└${SEP}┘`);

    // CSV export
    const rows: string[][] = [
      ["Domain", "Original_is_accessible", "Original_Note", "Test_Result", "Test_Reason", "Screenshot_Path"],
      ...results.map(r => [
        r.domain,
        r.originalResult,
        r.originalNote,
        r.testResult,
        r.testReason,
        r.screenshotPath,
      ]),
    ];
    const csv = rows.map(r =>
      r.map(v => `"${String(v).replace(/"/g, '""')}"`).join(",")
    ).join("\r\n");

    fs.writeFileSync(REPORT, csv, "utf-8");
    log.info(`📊 CSV saved: ${REPORT}`);
    log.info(`📸 Screenshots: ${SHOT_DIR}`);
  });
});
