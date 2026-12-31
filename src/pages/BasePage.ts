/**
 * BasePage.ts
 *
 * Abstract base class for all page objects in this framework.
 * Provides shared, reusable navigation, interaction, and screenshot utilities
 * so that ChatAgent and ProductPage can focus on domain-specific logic.
 *
 * Inheritance:
 *   BasePage
 *     ├── ChatAgent   (chat widget detection, suggestions, reset)
 *     └── ProductPage (product cards, add-to-cart, cart verification)
 *
 * Every subclass inherits:
 *   - this.page  — the Playwright Page instance
 *   - this.log   — a Logger scoped to the subclass name
 *
 * Locator strategy (enforced by OPERATING-RULES.md):
 *   1. getByRole()       — always first choice
 *   2. getByTestId()     — second choice
 *   3. getByLabel() / getByPlaceholder() — for forms
 *   4. locator('[data-*]')               — data attributes only
 *   5. getByText(/pattern/i)             — last resort
 *   ❌ No nth-child, no XPath with class names
 * (The canonical ladder lives in OPERATING-RULES.md "Critical Rules → Locators";
 * this copy is a reminder, not the source.)
 *
 * Note that the CSS-string helpers below (`click`, `fill`, `getText`,
 * `isVisible`) predate the ladder and take raw selectors; prefer building a
 * role/test-id Locator in the subclass and calling `safeClick(locator)`.
 * AdminPage also extends this class (Shopify admin login flow).
 */
import { Page, Locator } from "@playwright/test";
import { Logger } from "../helpers/Logger";

/**
 * Base for every page object: holds the Page and a module-scoped Logger and
 * offers thin wrappers that add logging / scroll-into-view to Playwright calls.
 * Not declared `abstract` in TS, but never instantiated directly.
 */
export class BasePage {
  /** The Playwright page under test. */
  protected page: Page;
  /** Namespaced logger for the concrete subclass. */
  protected log: Logger;

  /**
   * @param page    - Playwright Page instance from the test fixture.
   * @param logName - Label used in log output, e.g. "ChatAgent". Defaults to "BasePage".
   */
  constructor(page: Page, logName: string = "BasePage") {
    this.page = page;
    this.log = new Logger(logName);
  }

  /**
   * Navigate to a URL and wait for the DOM to finish parsing.
   * Uses `waitUntil: "domcontentloaded"` rather than `"load"` or `"networkidle"`
   * because Shopify stores often have long-running network requests that are
   * unrelated to the visible page content.
   *
   * @param url - Fully qualified URL, e.g. "https://example.invalid"
   */
  async navigate(url: string) {
    this.log.info(`Navigating to ${url}`);
    await this.page.goto(url, { waitUntil: "domcontentloaded" });
  }

  /**
   * Wait for a locator or CSS selector to become VISIBLE (Playwright's default
   * `waitFor` state is "visible", so "attached" alone is not enough).
   * Accepts either a Locator (preferred) or a raw CSS selector string.
   * Throws early with "Page already closed" so a closed page fails fast
   * instead of burning the whole timeout.
   *
   * @param element - Playwright Locator or CSS selector string.
   * @param timeout - Maximum wait in milliseconds. Default: 30 000.
   * @throws        Throws if element is not found within the timeout.
   */
  async waitForElement(element: Locator | string, timeout: number = 30000) {
    // Normalise a CSS string into a Locator (only strings are logged — a
    // Locator has no readable selector to print).
    if (typeof element === "string") {
      this.log.info(`Waiting for selector: ${element}`);
      element = this.page.locator(element);
    }
    if (this.page.isClosed()) throw new Error("Page already closed");
    await element.waitFor({ timeout });
  }

  /**
   * Click an element identified by a CSS selector.
   * Prefer `safeClick(locator)` for most interactions — this method is kept
   * for simple cases where a Locator is not pre-built.
   *
   * @param selector - CSS selector string.
   */
  async click(selector: string) {
    this.log.info(`Clicking element: ${selector}`);
    await this.page.locator(selector).click();
  }

  /**
   * Robustly click a Locator with scroll-into-view before clicking.
   *
   * Steps:
   *   1. Wait for the element to be visible (waitForElement).
   *   2. Scroll it to the center of the viewport — prevents sticky headers or
   *      cart drawers from intercepting the click.
   *   3. Click with the specified timeout.
   *
   * @param locator - Playwright Locator to click.
   * @param timeout - Max wait in milliseconds. Default: 15 000.
   * @param force   - If true, bypasses actionability checks (use for aria-hidden elements).
   * @throws        Re-throws the Playwright error with a descriptive log message.
   */
  async safeClick(
    locator: Locator,
    timeout: number = 15000,
    force: boolean = false,
  ) {
    try {
      // 1. Visible first — fails with a clear timeout instead of a vague click error.
      await this.waitForElement(locator, timeout);
      // Scroll into view — Playwright-native first, JS fallback for cross-frame elements.
      // Both are best-effort (errors swallowed): a failed scroll must not fail
      // the click, which does its own scrolling anyway.
      await locator.scrollIntoViewIfNeeded({ timeout: 3_000 }).catch(() => {});
      // `block: "center"` (not Playwright's edge-aligned scroll) keeps the
      // target clear of sticky headers / bottom bars that would intercept it.
      await locator
        .evaluate((node) => node.scrollIntoView({ block: "center" }))
        .catch(() => {});
      await locator.click({ timeout, force });
    } catch (e) {
      this.log.error(`Failed to click: ${e}`);
      throw e;
    }
  }

  /**
   * Fill a text input identified by a CSS selector.
   *
   * @param selector - CSS selector targeting an `<input>` or `<textarea>`.
   * @param text     - Value to type into the field.
   */
  async fill(selector: string, text: string) {
    this.log.info(`Filling ${selector} with text: ${text}`);
    await this.page.locator(selector).fill(text);
  }

  /**
   * Get the text content of the first element matching a CSS selector.
   * Returns an empty string if the element has no text content.
   *
   * @param selector - CSS selector.
   * @returns        Text content, or "" if empty/null. NOT trimmed despite
   *                 earlier docs — callers trim. Throws (strict mode) if the
   *                 selector matches more than one element.
   */
  async getText(selector: string): Promise<string> {
    const text = await this.page.locator(selector).textContent();
    return text || "";
  }

  /**
   * Check whether an element is currently visible on the page.
   * Uses a 5-second timeout — returns false on timeout rather than throwing.
   * (Playwright ignores `timeout` on `isVisible()` — it checks once and
   * returns immediately; it does NOT wait 5 s. Use `waitForElement` to wait.)
   *
   * @param selector - CSS selector.
   * @returns        true if the element is visible; false if not found or hidden.
   */
  async isVisible(selector: string): Promise<boolean> {
    try {
      return await this.page.locator(selector).isVisible({ timeout: 5000 });
    } catch {
      return false;
    }
  }

  /**
   * Take a screenshot and save it to the specified folder.
   * (Viewport only — `fullPage` is not set, despite the original wording.)
   * Playwright creates the folder if it does not exist.
   * Filename format: `<name>_<ISO-timestamp>.png` with colons replaced by dashes.
   *
   * @param name   - Base filename (no extension), e.g. "TC2_after_add".
   * @param folder - Output directory. Default: "screenshots" (relative to cwd).
   */
  async screenshot(name: string, folder: string = "screenshots") {
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const screenshotPath = `${folder}/${name}_${timestamp}.png`;
    this.log.info(`Taking screenshot: ${screenshotPath}`);
    await this.page.screenshot({ path: screenshotPath });
  }
}
