/**
 * auth/setup.ts
 *
 * Run once to save an authenticated Shopify admin session to auth/admin.json.
 * The admin test suite reuses this session so login doesn't run every test.
 *
 * Usage:
 *   npx ts-node auth/setup.ts
 *
 * Or set credentials via env vars and run:
 *   ADMIN_URL=https://example.invalid \
 *   ADMIN_EMAIL=you@example.com \
 *   ADMIN_PASSWORD=secret \
 *   npx ts-node auth/setup.ts
 *
 * The credential env vars are REQUIRED (the script exits 1 without them —
 * there is no interactive prompt despite "Usage" above). Output
 * auth/admin.json is a Playwright storageState (cookies + localStorage) — a
 * live admin session: treat it as a secret and never commit it.
 * The login steps mirror AdminPage.login() (src/pages/AdminPage.ts); keep the
 * two in step if Shopify changes its login form. Not part of the hub.
 */

import { chromium } from "@playwright/test";
import * as path from "path";
import * as fs from "fs";
import dotenv from "dotenv";

// `.env` may carry the ADMIN_* values; `as any` because older dotenv typings
// lack the `quiet` option.
dotenv.config({ quiet: true } as any);

// Inputs (all required) and the storage-state output path (next to this file).
const ADMIN_URL      = process.env.ADMIN_URL      ?? "";
const ADMIN_EMAIL    = process.env.ADMIN_EMAIL    ?? "";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? "";
const OUTPUT_PATH    = path.join(__dirname, "admin.json");

// Fail fast before opening a browser.
if (!ADMIN_URL || !ADMIN_EMAIL || !ADMIN_PASSWORD) {
  console.error(
    "Missing env vars. Set ADMIN_URL, ADMIN_EMAIL, and ADMIN_PASSWORD before running.",
  );
  process.exit(1);
}

// One-shot script: headed login → wait for /admin → save storage state → exit.
// No try/finally: on any failure the promise rejects (unhandled) and the
// browser window is left open.
(async () => {
  const browser = await chromium.launch({ headless: false }); // headless:false to handle 2FA if needed
  const context = await browser.newContext();
  const page    = await context.newPage();

  console.log(`Navigating to ${ADMIN_URL} ...`);
  await page.goto(ADMIN_URL, { waitUntil: "domcontentloaded" });

  // Fill email
  const emailInput = page.getByLabel(/email/i).or(page.locator("#account_email")).first();
  await emailInput.waitFor({ timeout: 15_000 });
  await emailInput.fill(ADMIN_EMAIL);

  // Two-step login form: click "Next"/"Continue" only if it is shown.
  const nextBtn = page.getByRole("button", { name: /next|continue/i }).first();
  if (await nextBtn.isVisible({ timeout: 2000 }).catch(() => false)) await nextBtn.click();

  // Fill password
  const passwordInput = page.getByLabel(/password/i).or(page.locator("#account_password")).first();
  await passwordInput.waitFor({ timeout: 10_000 });
  await passwordInput.fill(ADMIN_PASSWORD);
  await page.getByRole("button", { name: /log in|sign in/i }).first().click();

  // Wait for dashboard — if 2FA is required, the browser window stays open for manual completion
  console.log("Waiting for admin dashboard (complete 2FA manually if prompted)...");
  // 2 minutes — long enough for a human to type a 2FA code. Note ADMIN_URL
  // itself usually contains "/admin"; if the login page keeps that in its URL
  // this can resolve before login finishes.
  await page.waitForURL(/\/admin/, { timeout: 120_000 });

  await context.storageState({ path: OUTPUT_PATH });
  console.log(`Session saved to ${OUTPUT_PATH}`);

  await browser.close();
})();
