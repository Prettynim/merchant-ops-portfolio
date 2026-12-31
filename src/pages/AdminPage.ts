/**
 * AdminPage.ts
 *
 * Page object for Shopify Admin (admin.shopify.com).
 * Handles login, section navigation, product/order queries, and app checks.
 * Uses saved storage state (auth/admin.json) when available — run auth/setup.ts once to generate it.
 *
 * Key methods:
 *   login(email, password)       – Log in to Shopify admin
 *   navigateTo(section)          – Go to products / orders / customers / apps etc.
 *   getProductCount()            – Count products on the products index page
 *   searchProducts(query)        – Search and return matching product count
 *   isAppInstalled(appName)      – Check if a named app is installed
 *   verifyDashboardLoaded()      – Assert the admin dashboard is visible
 *
 * Where it sits: used only by tests/admin/admin-sanity.spec.ts (and the
 * login helper in auth/setup.ts follows the same flow). Credentials come from
 * test-data/admin-sites.json — never hard-code them here. Independent of the
 * hub and of the Shopping Agent chat.
 *
 * UNKNOWN caveat (OPERATING-RULES.md §0): the count readers (getProductCount,
 * getOrderCount) return 0 both for "zero items" and for "could not read the
 * summary text" — a 0 here is not proof of an empty store.
 */
import { Page, expect, Locator } from "@playwright/test";
import { BasePage } from "./BasePage";

/** Admin areas `navigateTo()` knows how to reach (mapped to URL paths there). */
export type AdminSection =
  | "products"
  | "orders"
  | "customers"
  | "apps"
  | "analytics"
  | "discounts";

/** Page object for one Shopify admin session (one store). */
export class AdminPage extends BasePage {
  /** @param page - A Page, ideally from a context loaded with the saved admin storage state. */
  constructor(page: Page) {
    super(page, "AdminPage");
  }

  // ── Auth ────────────────────────────────────────────────────────────────────
  // Shopify's login is a two-step form (email → Next → password); both steps
  // are handled, and the one-page variant works because "Next" is optional.

  /**
   * Log in with email + password and wait for an /admin URL (≤ 30 s).
   * Does not handle 2FA / captcha — those stall until the URL wait times out.
   * Logs the email (not the password).
   */
  async login(email: string, password: string) {
    this.log.info(`Logging in as ${email}`);

    // Fill email — label first (ladder tier 3), then Shopify's known input id.
    const emailInput = this.page.getByLabel(/email/i).or(this.page.locator("#account_email")).first();
    await this.waitForElement(emailInput, 15_000);
    await emailInput.fill(email);

    // Two-step variant: click "Next"/"Continue" only if present (instant check).
    const nextBtn = this.page.getByRole("button", { name: /next|continue/i }).first();
    if (await nextBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
      await nextBtn.click();
    }

    // Fill password
    const passwordInput = this.page.getByLabel(/password/i).or(this.page.locator("#account_password")).first();
    await this.waitForElement(passwordInput, 10_000);
    await passwordInput.fill(password);

    await this.page.getByRole("button", { name: /log in|sign in/i }).first().click();

    // Wait for dashboard
    await this.page.waitForURL(/\/admin/, { timeout: 30_000 });
    this.log.info("Login successful");
  }

  /** Cheap URL check — true when the current URL contains "/admin" (does not verify the session). */
  async isLoggedIn(): Promise<boolean> {
    return this.page.url().includes("/admin");
  }

  // ── Navigation ──────────────────────────────────────────────────────────────

  /**
   * Navigate to an admin section relative to the CURRENT admin base URL.
   * The base is taken from the current URL with `https://<host>/admin`
   * (legacy `<store>.myshopify.com/admin` form). On the newer
   * `admin.shopify.com/store/<name>/…` form that regex does not match, the
   * base is "" and the path resolves against `baseURL` instead — check this
   * if a navigation lands on the wrong host.
   */
  async navigateTo(section: AdminSection) {
    const paths: Record<AdminSection, string> = {
      products:  "/products",
      orders:    "/orders",
      customers: "/customers",
      apps:      "/apps",
      analytics: "/reports",
      discounts: "/discounts",
    };
    const base = this.page.url().match(/(https:\/\/[^/]+\/admin)/)?.[1] ?? "";
    await this.navigate(`${base}${paths[section]}`);
    this.log.info(`Navigated to admin section: ${section}`);
  }

  // ── Products ────────────────────────────────────────────────────────────────

  /**
   * Parse the product count from the Products index summary ("1,234 products").
   * Waits ≤ 15 s; returns 0 when no summary text is found (see header caveat).
   */
  async getProductCount(): Promise<number> {
    // Shopify shows "X products" in the index heading or pagination summary.
    // Polaris component attributes / classes are the CSS tier; the text match
    // is the last resort. Regex captures "1,234" in "1,234 products".
    const summary = this.page
      .locator("[data-polaris-component='IndexTable'] [role='status'], .Polaris-IndexTable__BulkActions")
      .or(this.page.getByText(/\d+ products/i))
      .first();

    await summary.waitFor({ timeout: 15_000 }).catch(() => {});
    const text = await summary.textContent().catch(() => "");
    const match = text?.match(/(\d[\d,]*)\s+product/i);
    return match ? parseInt(match[1].replace(/,/g, ""), 10) : 0;
  }

  /**
   * Type `query` in the products search box, submit, wait for network idle
   * (best-effort, ≤ 10 s) and return the resulting count via getProductCount.
   */
  async searchProducts(query: string): Promise<number> {
    this.log.info(`Searching products for: "${query}"`);
    const searchInput = this.page.getByPlaceholder(/search products/i).first();
    await this.waitForElement(searchInput, 10_000);
    await searchInput.fill(query);
    await this.page.keyboard.press("Enter");
    await this.page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => {});
    return await this.getProductCount();
  }

  /** True if a search for `name` returns ≥ 1 product (an unreadable count reads as false). */
  async productExists(name: string): Promise<boolean> {
    const count = await this.searchProducts(name);
    return count > 0;
  }

  // ── Apps ────────────────────────────────────────────────────────────────────

  /**
   * Names of installed apps from the Apps page (each list item's <h3>).
   * Returns [] if the list never renders — indistinguishable from "no apps".
   */
  async getInstalledApps(): Promise<string[]> {
    await this.navigateTo("apps");
    await this.page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => {});

    const appNames = this.page.locator(
      ".Polaris-ResourceItem__ItemWrapper h3, [data-polaris-component='ResourceItem'] h3",
    );
    await appNames.first().waitFor({ timeout: 10_000 }).catch(() => {});
    return await appNames.allInnerTexts().then(names => names.map(n => n.trim()));
  }

  /** Case-insensitive substring match of `appName` against getInstalledApps(). */
  async isAppInstalled(appName: string): Promise<boolean> {
    const apps = await this.getInstalledApps();
    const found = apps.some(a => a.toLowerCase().includes(appName.toLowerCase()));
    this.log.info(`App "${appName}" installed: ${found}`);
    return found;
  }

  // ── Orders ──────────────────────────────────────────────────────────────────

  /** Parse "N orders" from the current page text; 0 when not found (see header caveat). */
  async getOrderCount(): Promise<number> {
    const summary = this.page.getByText(/\d+ orders/i).first();
    await summary.waitFor({ timeout: 15_000 }).catch(() => {});
    const text = await summary.textContent().catch(() => "");
    const match = text?.match(/(\d[\d,]*)\s+order/i);
    return match ? parseInt(match[1].replace(/,/g, ""), 10) : 0;
  }

  // ── Dashboard ───────────────────────────────────────────────────────────────

  /** Text of the first <h1> (e.g. the store / page title); "" if none in 10 s. */
  async getDashboardTitle(): Promise<string> {
    const heading = this.page.getByRole("heading", { level: 1 }).first();
    await heading.waitFor({ timeout: 10_000 }).catch(() => {});
    return (await heading.innerText().catch(() => "")).trim();
  }

  /** Assert an /admin URL and a visible navigation landmark; throws otherwise. */
  async verifyDashboardLoaded() {
    await expect(this.page).toHaveURL(/\/admin/, { timeout: 20_000 });
    const nav = this.page.locator("nav, [role='navigation']").first();
    await expect(nav).toBeVisible({ timeout: 15_000 });
    this.log.info("Admin dashboard loaded");
  }
}
