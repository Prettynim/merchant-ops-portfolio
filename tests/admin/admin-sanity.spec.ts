/**
 * Shopify Admin Sanity Suite
 *
 * A1 – Admin login and dashboard loads
 * A2 – Products list is accessible and has items
 * A3 – Orders list is accessible
 * A4 – AI Agent app is installed
 *
 * Checks a merchant's Shopify ADMIN (not the storefront) via
 * src/pages/AdminPage.ts, one serial block per entry in
 * test-data/admin-sites.json ({ name, adminUrl, email?, password? }).
 * Auth: reuses auth/admin.json (saved by auth/setup.ts) when it exists,
 * otherwise logs in with the JSON's credentials. That JSON holds real admin
 * passwords when filled in — keep it out of version control.
 *
 * NOTE: no project in playwright.config.ts lists this file in its
 * `testMatch`, so `npm test` never runs it; it only runs if a project is
 * added for it (or the config is overridden).
 */

import { test, expect } from "@playwright/test";
import { AdminPage } from "../../src/pages/AdminPage";
import { Logger } from "../../src/helpers/Logger";
import { Page } from "@playwright/test";
import * as fs from "fs";
import * as path from "path";
// Credentials are LOCAL ONLY (2026-12-10: the file is gitignored so a filled-in login can never be
// committed; the tracked copy only ever held empty fields). Copy test-data/admin-sites.example.json to
// admin-sites.json and fill it in. Absent ⇒ no admin tests, never a crash.
type AdminSite = { name: string; adminUrl: string; email?: string; password?: string };
const adminFile = path.join(__dirname, "../../test-data/admin-sites.json");
const adminSites: AdminSite[] = fs.existsSync(adminFile) ? JSON.parse(fs.readFileSync(adminFile, "utf8")) : [];

// Saved session if present; otherwise a fresh, signed-out context. One
// session file is shared by every store in admin-sites.json, so it only
// helps when all stores belong to the same Shopify account.
const authFile = path.join(__dirname, "../../auth/admin.json");
const authState = fs.existsSync(authFile) ? { storageState: authFile } : {};

const log = new Logger("AdminSanity");

for (const site of adminSites) {
  test.describe.serial(`[Admin] ${site.name}`, () => {
    let page: Page;
    let admin: AdminPage;

    // One page shared by A1–A4 (serial); A2–A4 assume A1 left it logged in.
    test.beforeAll(async ({ browser }) => {
      const context = await browser.newContext(authState);
      page  = await context.newPage();
      admin = new AdminPage(page);
    });

    test.afterAll(async () => {
      await page.close();
    });

    // ── A1: Login and dashboard ───────────────────────────────────────────────
    // Reach the admin (logging in only if the saved session did not), then
    // assert the dashboard chrome rendered. Missing credentials fail loudly
    // with a how-to-fix message instead of a login-form timeout.
    test("A1: Admin login and dashboard loads", async () => {
      await test.step("Navigate to admin", async () => {
        await admin.navigate(site.adminUrl);
      });

      await test.step("Login if not already authenticated", async () => {
        if (!(await admin.isLoggedIn())) {
          if (!site.email || !site.password) {
            throw new Error(
              `Admin credentials missing for "${site.name}". Set email/password in test-data/admin-sites.json or use auth/setup.ts to save a session.`,
            );
          }
          await admin.login(site.email, site.password);
        }
      });

      await test.step("Dashboard is loaded", async () => {
        await admin.verifyDashboardLoaded();
        const title = await admin.getDashboardTitle();
        log.info(`Dashboard title: "${title}"`);
      });
    });

    // ── A2: Products list ─────────────────────────────────────────────────────
    // ≥ 1 product. getProductCount returns 0 for "unreadable" too, so a UI
    // change in the products summary fails this as "no products".
    test("A2: Products list is accessible and has items", async () => {
      await test.step("Navigate to products", async () => {
        await admin.navigateTo("products");
      });

      await test.step("At least 1 product exists", async () => {
        const count = await admin.getProductCount();
        log.info(`Product count: ${count}`);
        expect(count, "Expected at least 1 product in the store").toBeGreaterThan(0);
      });
    });

    // ── A3: Orders list ───────────────────────────────────────────────────────
    // Reachability only (URL contains /orders) — no count is asserted.
    test("A3: Orders list is accessible", async () => {
      await test.step("Navigate to orders", async () => {
        await admin.navigateTo("orders");
      });

      await test.step("Orders page loaded", async () => {
        await expect(page).toHaveURL(/\/orders/, { timeout: 15_000 });
        log.info("Orders page loaded");
      });
    });

    // ── A4: AI Agent app installed ────────────────────────────────────────────
    // Substring "ai" (case-insensitive) against installed app names — loose:
    // any app whose name contains "ai" (e.g. "Mailchimp") satisfies it.
    test("A4: AI Agent app is installed", async () => {
      await test.step("Check installed apps", async () => {
        const installed = await admin.isAppInstalled("ai");
        log.info(`AI Agent app installed: ${installed}`);
        expect(installed, "AI Agent app should be installed in Shopify admin").toBe(true);
      });
    });
  });
}
