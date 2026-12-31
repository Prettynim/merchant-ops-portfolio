/**
 * Chat Entry Point Presence Check
 *
 * Scans every site in sites.json and reports whether the Shopping Agent
 * chat widget entry point is detectable — without opening the chat.
 *
 * Each test is annotated with one of:
 *   CHAT_FOUND          — entry point visible
 *   SSL/TLS certificate error
 *   DNS resolution failed - domain does not exist
 *   HTTP 403 / 404 / status code: NNN
 *   Store is behind a password wall (not publicly accessible)
 *   Store shows a coming soon / launching soon page
 *   Store is closed or unavailable
 *   Store returned 200 but page contains error content
 *
 * Uses expect.soft() so every site runs even when some fail.
 * A categorised summary table is printed to the console at the end.
 *
 * Classification is ChatAgent.checkSiteStatus() — the older text-based
 * check, NOT the hub's structural classifier (tools/modules/site-verdict.ts,
 * OPERATING-RULES.md §7). Its "coming soon" / "password" / bot-challenge
 * labels are hints, not verdicts: e.g. a live Dawn-theme store whose footer
 * says "be the first to know" is reported as a coming-soon page. Use the hub's
 * 🔍 Accessibility tool to condemn a site.
 *
 * Run: `npm run test:presence` (Chrome only). Site list via loadSites()
 * (sites.json / SITES_FILE).
 */

import { test, expect } from "@playwright/test";
import { ChatAgent } from "../src/pages/ChatAgent";
import { Logger } from "../src/helpers/Logger";
import { attachScreenshot, loadSites } from "./helpers";

const sites = loadSites();

const log = new Logger("ChatPresence");
const urlParams = process.env.URL_PARAMS ?? "setflight=test_traffic%2Caichat";

// Accumulated per-site results (safe: workers = 1)
// NOTE: the config runs 4–5 workers, not 1 — each worker process has its own
// copy of this array, so with several workers each afterAll prints only the
// sites that worker ran (no single combined summary).
const summary: { name: string; found: boolean; errorDetail?: string }[] = [];

test.describe("Chat Entry Point — Presence Check", () => {
  for (const site of sites) {
    const siteUrl = `${site.url.split("?")[0]}?${urlParams}`;

    // One independent test per site: navigate, classify, annotate, screenshot.
    // Never opens the chat — presence of the launcher is the whole check.
    test(`[PRESENCE] ${site.name}`, async ({ page }, testInfo) => {
      const chatAgent = new ChatAgent(page);
      const result = await chatAgent.checkSiteStatus(siteUrl);

      summary.push({ name: site.name, ...result });

      // Annotate in Playwright HTML report
      testInfo.annotations.push({
        type: result.found ? "CHAT_FOUND" : "CHAT_NOT_FOUND",
        description: result.found
          ? `${site.name}: Chat entry point FOUND ✓`
          : `${site.name}: ${result.errorDetail ?? "Chat entry point not detected"}`,
      });

      // Screenshot — useful to verify result manually
      await attachScreenshot(page, `${site.name} – presence check`, testInfo);

      // Soft assertion: marks test failed but continues to next site
      expect
        .soft(
          result.found,
          `${site.name}: ${result.errorDetail ?? "Chat entry point not detected"}`,
        )
        .toBe(true);
    });
  }

  // ── Summary table ──────────────────────────────────────────────────────────
  // Per-site FOUND/ABSENT rows, totals, then absent sites grouped by their
  // errorDetail, most frequent first. A missing errorDetail is grouped as
  // "Unknown" (never folded into a named cause).
  test.afterAll(() => {
    const found = summary.filter((r) => r.found);
    const absent = summary.filter((r) => !r.found);

    // Group absent by category
    const categories = new Map<string, number>();
    for (const r of absent) {
      const key = r.errorDetail ?? "Unknown";
      categories.set(key, (categories.get(key) ?? 0) + 1);
    }

    // Fixed-width box; `col` truncates then pads so long site names cannot
    // break the frame (the ANSI codes in `status` are accounted for by hand).
    const W = 56;
    const SEP = "─".repeat(W);
    const col = (v: string, w: number) => v.slice(0, w).padEnd(w);

    log.info("");
    log.info(`┌${SEP}┐`);
    log.info(`│ ${col("Chat Entry Point — Presence Summary", W - 2)} │`);
    log.info(`├${SEP}┤`);
    log.info(`│ ${col("Site", 42)} ${"Status".padEnd(W - 44)} │`);
    log.info(`├${SEP}┤`);

    for (const r of summary) {
      const status = r.found
        ? "\x1b[32mFOUND  \x1b[0m"
        : "\x1b[31mABSENT \x1b[0m";
      log.info(`│ ${col(r.name, 42)} ${status} │`);
    }

    log.info(`├${SEP}┤`);
    log.info(`│ ${col(`Total: ${summary.length}  Found: ${found.length}  Absent: ${absent.length}`, W - 2)} │`);

    if (categories.size > 0) {
      log.info(`├${SEP}┤`);
      log.info(`│ ${col("Error Breakdown", W - 2)} │`);
      log.info(`├${SEP}┤`);
      for (const [cat, count] of [...categories.entries()].sort((a, b) => b[1] - a[1])) {
        log.info(`│  ${col(`${String(count).padStart(3)}x  ${cat}`, W - 3)} │`);
      }
    }

    log.info(`└${SEP}┘`);
    log.info("");
  });
});
