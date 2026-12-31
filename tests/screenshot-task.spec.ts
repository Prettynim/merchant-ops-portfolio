/**
 * Screenshot Task
 *
 * Quick per-site screenshots after adding an item to cart.
 * Saved to: screenshots/YYYY-MM-DD/<site-name>_<label>.png
 *
 * Usage:
 *   npm run screenshot                  ← all sites, left suggestion
 *   npm run screenshot:headed           ← visible browser
 *   SCREENSHOT_POS=right npm run screenshot  ← use right suggestion
 *
 * A lighter, local-only cousin of screenshot-fallback.spec.ts: no Screenshot
 * API, no fallbacks — open chat, click one suggestion, add one product, save.
 * The actual output path is screenshots/<site-name>/after.png (no date
 * folder, overwritten each run) — the "Saved to" line above is out of date.
 *
 * NOTE: the npm scripts pass `--project=Chrome`, but the Chrome project's
 * `testMatch` in playwright.config.ts does not list this file, so as
 * configured the scripts find no tests. Add it to a project to use it.
 * Uses `waitForTimeout(300)` (banned by OPERATING-RULES.md "Waits").
 */

import { test } from "@playwright/test";
import { ChatAgent } from "../src/pages/ChatAgent";
import { ProductPage } from "../src/pages/ProductPage";
import { Logger } from "../src/helpers/Logger";
import * as fs from "fs";
import * as path from "path";
import { loadSites } from "./helpers";

const sites = loadSites();

const log        = new Logger("ScreenshotTask");
const urlParams  = process.env.URL_PARAMS  ?? "setflight=test_traffic%2Caichat";
// Unvalidated cast: any other SCREENSHOT_POS value behaves like "right" in
// ChatAgent / ProductPage (their else-branch).
const position   = (process.env.SCREENSHOT_POS ?? "left") as "left" | "middle" | "right";

/** Save a viewport PNG to screenshots/<site>/after.png and attach it to the report. */
async function save(page: import("@playwright/test").Page, siteName: string, testInfo: import("@playwright/test").TestInfo) {
  const folder   = path.join("screenshots", siteName);
  fs.mkdirSync(folder, { recursive: true });
  const filePath = path.join(folder, "after.png");
  const buf      = await page.screenshot({ fullPage: false, path: filePath });
  await testInfo.attach("after", { body: buf, contentType: "image/png" });
  log.info(`Saved: ${filePath}`);
}

for (const site of sites) {
  // Site query string not stripped (cf. the other specs) — a url with "?"
  // gets a second "?".
  const siteUrl = `${site.url}?${urlParams}`;

  // One independent test per site. Any step failure fails the test and no
  // screenshot is saved; the cart is not verified — the shot is the evidence.
  test(`[Screenshot] ${site.name}`, async ({ page }, testInfo) => {
    const chatAgent   = new ChatAgent(page);
    const productPage = new ProductPage(page);

    // 1. Open site + chat
    await test.step("Open chat", async () => {
      await chatAgent.openChat(siteUrl);
      productPage.setContext(chatAgent.root);
    });

    // 2. Click suggestion
    await test.step(`Click ${position} suggestion`, async () => {
      await chatAgent.clickSuggestionByPosition(position);
      await chatAgent.waitForResponseOrError();
    });

    // 3. Add to cart
    await test.step("Add to cart", async () => {
      await productPage.addToCartByPosition(position);
      // Close the cart drawer, then a fixed settle so its slide-out animation
      // is not caught mid-way in the screenshot.
      await page.keyboard.press("Escape");
      await page.waitForTimeout(300);
    });

    await save(page, site.name, testInfo);
    log.info(`Done: ${site.name}`);
  });
}
