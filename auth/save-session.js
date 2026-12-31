/**
 * save-session.js
 *
 * Connects to your existing Edge browser (with Windows SSO already working)
 * via Chrome DevTools Protocol, navigates to the MerchantPortal portal,
 * and saves the session to auth/merchantportal-session.json.
 *
 * Steps:
 *   1. Close all Edge windows
 *   2. Open Edge with remote debugging:
 *        "C:\Program Files (x86)\\Edge\Application\msedge.exe" --remote-debugging-port=9222
 *   3. Run this script:
 *        node auth/save-session.js
 *
 * Why CDP instead of a fresh browser: the MerchantPortal portal (the internal
 * onboarding portal the hub reads) sits behind corporate SSO/MFA, which only
 * a real signed-in browser can complete. Attaching to it and exporting its
 * storageState gives scripts a reusable session.
 * Output auth/merchantportal-session.json is a live credential — never commit it.
 *
 * Portal host: hard-coded in PORTAL_URL below — still the OLD azurestaticapps host
 * (it does not read portal-host.ts / SEMANTIQ_BASE_URL).
 * CAUTION: the success check below matches the portal's OLD host pattern
 * (`azurestaticapps.net/portal`). The portal moved hosts on 2026-11-20
 * (OPERATING-RULES.md §6, tools/modules/portal-host.ts), so against the new
 * host this loop never matches and the script times out without saving.
 * The hub itself no longer depends on this file — it attaches to the debug
 * browser directly (tools/modules/portal.ts).
 */

const { chromium } = require("@playwright/test");
const path         = require("path");

// Brands list URL on the portal's OLD host (see CAUTION above).
// CDP_URL: the Edge remote-debugging endpoint opened in step 2.
const PORTAL_URL   = "https://example.invalid";
const SESSION_FILE = path.join(__dirname, "merchantportal-session.json");
const CDP_URL      = "https://example.invalid";

(async () => {
  console.log("\n─────────────────────────────────────────────────────");
  console.log("  Connecting to Edge on localhost:9222...");
  console.log("─────────────────────────────────────────────────────\n");

  let browser;
  try {
    browser = await chromium.connectOverCDP(CDP_URL);
  } catch (e) {
    console.error("  ✖ Could not connect to Edge. Make sure Edge is running with:");
    console.error('    "C:\\Program Files (x86)\\\\Edge\\Application\\msedge.exe" --remote-debugging-port=9222\n');
    process.exit(1);
  }

  // Reuse the browser's DEFAULT context (contexts[0]) — that is the one holding
  // the user's SSO cookies. A new context would be signed out.
  const contexts = browser.contexts();
  const ctx      = contexts[0] ?? await browser.newContext();
  const page     = await ctx.newPage();

  console.log("  ✔ Connected. Navigating to portal...\n");
  await page.goto(PORTAL_URL, { waitUntil: "domcontentloaded", timeout: 60_000 });

  console.log("  Complete SSO / MFA if prompted. Waiting up to 3 minutes...\n");

  // Poll until portal URL appears (i.e. SSO redirects have finished), once a
  // second for up to 3 minutes. Exits the process directly on success/timeout
  // — the CDP connection to the user's Edge is not closed, so Edge stays open.
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const url = page.url();
    if (/azurestaticapps\.net\/portal/i.test(url)) {
      console.log("  ✔ Portal detected. Saving session...");
      await ctx.storageState({ path: SESSION_FILE });
      console.log(`  ✔ Session saved → ${SESSION_FILE}\n`);
      process.exit(0);
    }
    await new Promise(r => setTimeout(r, 1000));
  }

  console.error("  ✖ Timed out. Session not saved.\n");
  process.exit(1);
})();
