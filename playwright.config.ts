/**
 * playwright.config.ts — the ONE Playwright configuration for the whole repo.
 *
 * It drives two very different kinds of spec from the same `tests/` folder:
 *   1. Storefront E2E suites (sanity S1–S6, shopping-agent TC1–TC6, presence,
 *      screenshot fallback, accessibility) that open real merchant storefronts
 *      and talk to the Shopping Agent chat widget — the "Chrome" / "Firefox" /
 *      "Mobile Chrome" projects.
 *   2. Pure-logic / hermetic specs that pin the hub's verdict rules
 *      (OPERATING-RULES.md §0–§8) — the "unit" and "unit-browser" projects.
 * Which project a file belongs to is decided ONLY by each project's `testMatch`
 * list, so a new spec that is not added to a list is silently never run.
 *
 * Callers: `npm test` / `npm run test:*` scripts, the hub's Test Runner
 * (tools/modules/test-runner.ts, which adds `--reporter` and `SITES_FILE`),
 * and `npm run test:unit` (`--project=unit --project=unit-browser`). A bare
 * `npm test` runs EVERY project, unit ones included.
 *
 * Gotchas:
 *   - Repeated `--reporter` CLI flags do NOT stack in Playwright — the last one
 *     wins and replaces the `reporter` list below (OPERATING-RULES.md §6); pass
 *     one comma-joined flag.
 *   - The values here differ from the "Configuration" table in
 *     OPERATING-RULES.md (that table says 240 s / 15 s / 1 worker / WebKit);
 *     this file is what actually runs.
 */
import { defineConfig, devices } from "@playwright/test";
import dotenv from "dotenv";
import * as os from "os";
import * as path from "path";

// Load `.env` (BASE_URL, SCREENSHOT_API_*, FAST, PRESENCE …) before anything
// below reads process.env. `quiet` suppresses dotenv's own startup banner.
dotenv.config({ quiet: true });

// Tests NEVER touch the team's shared data folder, nor the repo's tools/data (2026-12-17, ops). HUB_DATA_DIR /
// HUB_OPERATOR may be machine environment variables for the hub; a test run inherited them, so fixtures were
// written into the shared OneDrive folder (index-snapshots/zz_unit_real_unsafe) and synced to the team. Cleared
// here, before any worker starts, and every module's data folder (DATA_DIR = LOCAL_DATA_DIR) is a scratch folder
// in the OS temp dir. A spec that tests the shared folder sets its own. Specs read the folder from shared.ts.
delete process.env.HUB_DATA_DIR;
delete process.env.HUB_OPERATOR;
process.env.HUB_LOCAL_DIR = path.join(os.tmpdir(), "merchant-issue-detection-test-data");
// The Blocked states are OFF on Today by default (2026-12-17, ops); the suites keep testing their rules, so they run
// with the switch ON. tests/blocked-off-today.spec.ts turns it off to pin the default.
process.env.HUB_BLOCKED_SCOPE = "on";
// A hub started by a test never keeps or restores a loaded run (loaded-run.ts): the temp folder is shared by every spec.
process.env.HUB_KEEP_RUN = "off";

export default defineConfig({
  // Every spec lives under tests/ (incl. tests/admin/); projects narrow it down.
  testDir: "./tests",
  // Per-test artefacts (traces, videos, failure screenshots) land here.
  outputDir: "./test-results",

  // Per-test budget. FAST=1 (`npm run test:fast`) trims it to 90 s and turns retries
  // off; otherwise 120 s — a full TC waiting on AI responses can take a minute.
  timeout:  process.env.FAST ? 90_000 : 120_000,
  // Default timeout for every `expect(...)` web-first assertion.
  expect:  { timeout: 10_000 },
  // One retry absorbs a flaky storefront / slow AI answer; the hub's
  // gui-reporter reports a fail-then-pass as FLAKY, not as a clean pass.
  retries:   process.env.FAST ? 0 : 1,

  // Each browser project runs on its own worker in parallel.
  // test.describe.serial() keeps TC1→TC5 ordered within each project.
  // PRESENCE=1 (meant for the chat-presence bulk check, whose per-site tests
  // are independent) gets one extra worker; 4 otherwise. No npm script sets
  // PRESENCE today — it must be exported by hand. CLI `--workers` overrides.
  workers: process.env.PRESENCE ? 5 : 4,
  // Tests inside one file run in order on one worker (TCs share a page); only
  // files/projects are spread over workers. The unit projects override this.
  fullyParallel: false,

  // Three reporters run together:
  //   html  → reports/html (open "never" — table-reporter opens it itself),
  //   json  → reports/report.json (machine-readable results),
  //   table-reporter.ts → the colourised per-site console table.
  reporter: [
    ["html", { open: "never", outputFolder: "reports/html" }],
    ["json", { outputFile: "reports/report.json" }],
    ["./table-reporter.ts"],
  ],

  use: {
    // Only used by a `page.goto()` with a relative path; storefront suites
    // navigate to absolute URLs from sites.json. Overridable with BASE_URL.
    baseURL: process.env.BASE_URL || "https://example.invalid",
    // Screenshot after EVERY test (pass or fail) — the HTML report doubles as
    // visual evidence of what the widget looked like.
    screenshot: "on",
    // A trace only when a test is retried, i.e. only for failures (cheap).
    trace: "on-first-retry",
    // Keep the video only for failed tests.
    video: "retain-on-failure",
    // Per-action (click/fill …) and per-navigation budgets.
    actionTimeout: 10_000,
    navigationTimeout: 30_000,
    // Headless by default; `npm run test:headed` passes --headed.
    headless: true,
  },

  projects: [
    // ── Unit ─────────────────────────────────────────────────────────────────
    // Pure-logic specs — no browser, no network. Run with: --project=unit
    // Each entry pins a hub rule (the spec name matches the rule, e.g.
    // step-candidates.spec.ts ↔ OPERATING-RULES.md §2c). A spec missing from
    // this list never runs — add new rule specs here. fullyParallel and
    // retries: 0 because the tests are deterministic: a retry would only hide
    // a real regression.
    {
      name: "unit",
      testMatch: ["**/site-verdict.spec.ts", "**/config-failed-card.spec.ts", "**/ingest-reveal-card.spec.ts", "**/enrich-reset-script-inj.spec.ts", "**/password-safety.spec.ts", "**/probe-reuse.spec.ts", "**/store-fast-check.spec.ts", "**/enrich-no-action.spec.ts", "**/jsu-enrich.spec.ts", "**/escalation.spec.ts", "**/lean-export.spec.ts", "**/who-fixes.spec.ts", "**/step-matrix-cards.spec.ts", "**/portal-search.spec.ts", "**/session-refresh.spec.ts", "**/hub-settings.spec.ts", "**/tool-page-send.spec.ts", "**/demo-portal.spec.ts", "**/shared-state.spec.ts", "**/ba-upgrade.spec.ts", "**/tr-diagnose.spec.ts", "**/test-runner-review.spec.ts", "**/test-failed-variations.spec.ts", "**/missing-steps.spec.ts", "**/verify.spec.ts", "**/enrichment-blocker.spec.ts", "**/step-gaps.spec.ts", "**/email-adids.spec.ts", "**/merchant-ingest.spec.ts", "**/error-catalog.spec.ts", "**/retrigger-policy.spec.ts", "**/safety-cleared.spec.ts", "**/xlsx-cell-limit.spec.ts", "**/echoed-response.spec.ts", "**/onboarding-complete.spec.ts", "**/export-scope.spec.ts", "**/enrichment-skipped.spec.ts", "**/state-reversions.spec.ts", "**/merchant-ingest-all-states.spec.ts", "**/no-products-ingest.spec.ts", "**/analytics-project-gap.spec.ts", "**/focus-columns.spec.ts", "**/test-failed-js-disabled.spec.ts", "**/missing-except-enrichment.spec.ts", "**/step-candidates.spec.ts", "**/daily-triage.spec.ts", "**/storefront-probe.spec.ts", "**/failure-units.spec.ts", "**/nonmcp-datasets.spec.ts", "**/mf-merchant-testing.spec.ts", "**/state-compare.spec.ts", "**/split-roster-merge.spec.ts", "**/email-ledger.spec.ts", "**/retrigger-outcomes.spec.ts", "**/enrichment-not-started.spec.ts", "**/issue-tracker.spec.ts", "**/bugfixing-mcp.spec.ts", "**/rollout.spec.ts", "**/ui-mismatch.spec.ts", "**/split-runs.spec.ts", "**/webhook-list.spec.ts", "**/webhook-no-config.spec.ts", "**/green-test-not-run.spec.ts", "**/merged-sheets.spec.ts", "**/short-sheet-names.spec.ts", "**/waitlisted-readiness.spec.ts", "**/run-journal.spec.ts", "**/waitlisted-retrigger.spec.ts", "**/real-unsafe.spec.ts", "**/exclude-wordpress.spec.ts", "**/real-unsafe-repair.spec.ts", "**/block-revert.spec.ts", "**/not-eligible-safe.spec.ts", "**/blocked-to-processing.spec.ts", "**/retrigger-plan.spec.ts", "**/fix-queue.spec.ts", "**/fix-walk.spec.ts", "**/fix-move.spec.ts", "**/fix-preonb.spec.ts", "**/fix-history.spec.ts", "**/fix-verify.spec.ts",
      "**/fix-review.spec.ts", "**/fix-coverage.spec.ts", "**/fix-store-check.spec.ts", "**/hub-readonly.spec.ts", "**/redesign-board.spec.ts", "**/ux-phase-d.spec.ts", "**/hub-package.spec.ts", "**/hub-frame.spec.ts", "**/cdp-attach-retry.spec.ts", "**/chrome-shadow.spec.ts", "**/ux-brief.spec.ts", "**/enrichment-only.spec.ts", "**/test-failed-states.spec.ts", "**/safety-shown.spec.ts", "**/waitlisted-ingestion.spec.ts", "**/rfm-offwaitlist.spec.ts", "**/pending-all.spec.ts", "**/pending-rules.spec.ts", "**/enrichment-skip-check.spec.ts", "**/skip-webhooks.spec.ts", "**/webhook-check.spec.ts", "**/webhook-store-signal.spec.ts", "**/fix-manual-rules.spec.ts", "**/fix-readiness.spec.ts", "**/fix-enrich-refresh.spec.ts", "**/today-coverage.spec.ts", "**/failed-step-reason.spec.ts", "**/portal-forms.spec.ts", "**/next-auto-actions.spec.ts", "**/bos-safety-rerun.spec.ts", "**/failed-store-check.spec.ts", "**/next-reread-rerun.spec.ts", "**/woo-credentials-move.spec.ts", "**/script-send.spec.ts", "**/today-one-answer.spec.ts", "**/send-follow.spec.ts", "**/blocked-off-today.spec.ts", "**/test-agent-fixes.spec.ts", "**/no-walk-waitlisted.spec.ts", "**/step-matrix-group.spec.ts", "**/status-lanes.spec.ts", "**/pull-split.spec.ts", "**/midnight-reset.spec.ts", "**/readable-logs.spec.ts", "**/mcp-census.spec.ts", "**/activity.spec.ts", "**/report-numbers.spec.ts", "**/ledger-state.spec.ts", "**/daily-report.spec.ts", "**/check-progress.spec.ts", "**/auto-send.spec.ts", "**/configs-send.spec.ts", "**/step-priority.spec.ts", "**/loaded-run.spec.ts", "**/weekly-report.spec.ts", "**/today-cache.spec.ts", "**/daily-alerts.spec.ts", "**/export-tab-order.spec.ts", "**/pain-points.spec.ts", "**/next-export.spec.ts", "**/fix-chain.spec.ts", "**/browser-connection.spec.ts"],
      fullyParallel: true,
      retries: 0,
    },
    // Browser-backed but hermetic — fixtures via page.setContent, no network.
    // Exercises tools/modules/site-verdict.ts's DOM probes (§7) in a real
    // Chromium against hand-written HTML, so it needs a browser but never a
    // live store. Desktop Chrome at the same 1280×720 the scanners use.
    {
      name: "unit-browser",
      testMatch: ["**/site-verdict-browser.spec.ts", "**/redesign-review-browser.spec.ts", "**/debug-chrome-browser.spec.ts", "**/form-tab-browser.spec.ts"],
      use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 720 } },
      fullyParallel: true,
      retries: 0,
    },
    // ── Desktop ──────────────────────────────────────────────────────────────
    // "Chrome" is the main live-storefront project and the only one that runs
    // presence, screenshot-fallback and the accessibility scans. `--incognito`
    // keeps each launch free of cookies / consent state from earlier runs so
    // popups behave like a first-time shopper's.
    {
      name: "Chrome",
      testMatch: ["**/sanity.spec.ts", "**/shopping-agent.spec.ts", "**/chat-presence.spec.ts", "**/screenshot-fallback.spec.ts", "**/site-accessibility.spec.ts", "**/merchant-accessibility.spec.ts"],
      use: {
        ...devices["Desktop Chrome"],
        viewport: { width: 1280, height: 720 },
        launchOptions: { args: ["--incognito"] },
      },
    },
    // Cross-browser check of the two chat flows only (sanity + full flow).
    {
      name: "Firefox",
      testMatch: ["**/sanity.spec.ts", "**/shopping-agent.spec.ts"],
      use: {
        ...devices["Desktop Firefox"],
        viewport: { width: 1280, height: 720 },
      },
    },
    // ── Mobile ───────────────────────────────────────────────────────────────
    // Pixel 7 emulation (viewport, touch, mobile UA) — themes render a
    // different header/drawer on mobile, so the chat entry point and cart
    // locators take different fallback branches here.
    {
      name: "Mobile Chrome",
      testMatch: ["**/sanity.spec.ts", "**/shopping-agent.spec.ts"],
      use: {
        ...devices["Pixel 7"],
        launchOptions: { args: ["--incognito"] },
      },
    },
  ],
});
