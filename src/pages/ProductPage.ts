/**
 * ProductPage.ts
 *
 * Page object for product card interactions inside the AI chat widget (Shopping Agent).
 * Operates on the chat log frame context — always call `setContext(chatAgent.root)`
 * after `openChat()` to ensure this object is scoped to the correct frame.
 *
 * Product cards appear inside `role="log" name=/chat/i` and are identified by:
 *   - `role="group"` container (one per card)
 *   - `role="heading" level=3` for the product name
 *   - `role="button" name=ADD_TO_CART_REGEX` for the add-to-cart action
 *
 * add-to-cart handles 4 real-world scenarios seen across 8000+ Shopify stores:
 *   1. Direct add — /cart/add.js fires within 3 s of the click
 *   2. Variant picker modal — clicking the card opens a <dialog>; click the picker's button
 *   3. PDP navigation — clicking card navigates to /products/*; click Add to Cart on PDP
 *   4. Silent add — cart count increases without a /cart/add.js request
 *
 * Cart count uses a 3-tier fallback:
 *   1. /cart.js API (always accurate, theme-independent)
 *   2. aria-label on the cart link ("Shopping cart with N items")
 *   3. DOM badge selectors (.cart-count-bubble etc.)
 *
 * Key methods:
 *   setContext(root)              – Re-bind chatLog to correct frame after openChat()
 *   addToCartByPosition(pos)      – Add left / middle / right product; handles all 4 scenarios
 *   verifyCartCount(expected)     – Assert cart count in header (with drawer-close fallback)
 *   getCurrentCartCount()         – Read cart count via /cart.js → aria-label → DOM
 *   verifyCardIntegrity()         – Check every card: image, name, price, add-to-cart button
 *   diagnoseBrokenImage(src)      – HTTP-fetch image URL; classify as AI Agent / Site / Unknown
 *   scrollProductCarousel()       – Click scroll-right if visible and enabled
 *
 * Where it sits: the `productPage` fixture (src/fixtures/index.ts), used by
 * tests/sanity.spec.ts (S3–S5) and tests/shopping-agent.spec.ts (TC2–TC5).
 * It reads only the storefront: the chat DOM plus Shopify's public
 * `/cart.js` / `/cart/add.js` endpoints — no hub, no MerchantPortal portal.
 *
 * Gotchas:
 *   - "Card index" everywhere = index among add-to-cart BUTTONS in the log;
 *     names are read from the N-th <h3>. The two lists line up only when every
 *     card has exactly one of each — a card missing its heading shifts names.
 *   - Card-level locators are built as `chatLog.getByRole("group").filter({ has:
 *     this.page.getByRole(...) })`; the `has` locator is rooted at the PAGE, not
 *     the chat frame. Playwright requires `has` to be in the same frame, so in
 *     an iframe-hosted widget these card filters may throw or match nothing.
 *
 * No caller in the repo today: getProductCardScreenshotPath,
 * openCartAndVerifyItems, verifyProductPreview, clickProductImage,
 * addToCartFromPreview, removeFirstItemFromCart (kept for ad-hoc specs).
 *
 * Reading order: setContext → getCardCount → addToCartByPosition (the long one,
 * four scenarios) → getCurrentCartCount / verifyCartCount → verifyCardIntegrity.
 */
import { Page, expect, Locator, FrameLocator, Frame } from "@playwright/test";
import { BasePage } from "./BasePage";
import { ADD_TO_CART_REGEX } from "../helpers/constants";

/**
 * Page object for product cards in the chat and the storefront cart.
 * Holds only `chatLog`; everything else is looked up per call.
 */
export class ProductPage extends BasePage {
  /** Chat log the cards live in; main-page default until setContext/setChatLog re-points it. */
  private chatLog: Locator;
  /** Shared add-to-cart label regex (src/helpers/constants.ts). */
  private readonly addToCartRegex = ADD_TO_CART_REGEX;

  /** @param page - The test's Page; the chat log defaults to the main document. */
  constructor(page: Page) {
    super(page, "ProductPage");
    this.chatLog = this.page
      .getByRole("log", { name: /chat/i })
      .first();
  }

  /**
   * Re-scope to the frame ChatAgent found the chat in (call after openChat()).
   * Rebuilds the NAMED role=log locator — if ChatAgent fell back to an
   * unnamed log or a CSS container, use `setChatLog(chatAgent.resolvedChatLog)`
   * instead, or this object will look for a log that is not there.
   */
  setContext(root: Locator | Page | FrameLocator | Frame) {
    this.log.info("Updating ProductPage context");
    this.chatLog = root.getByRole("log", { name: /chat/i }).first();
  }

  /** Sync to the exact chat-log locator resolved by ChatAgent (avoids re-build divergence). */
  setChatLog(chatLog: Locator) {
    this.log.info("Syncing ProductPage chatLog directly from ChatAgent");
    this.chatLog = chatLog;
  }

  /**
   * Number of product cards = number of add-to-cart buttons in the chat log.
   * Waits up to 15 s for the first one and THROWS if none appear (a card-less
   * response is a failure for every caller).
   */
  async getCardCount(): Promise<number> {
    const addBtns = this.chatLog.getByRole("button", {
      name: this.addToCartRegex,
    });
    this.log.info("Waiting for product cards to appear...");
    await this.waitForElement(addBtns.first(), 15_000);
    return await addBtns.count();
  }

  /**
   * Product name = trimmed text of the index-th <h3> in the chat log.
   * Out-of-range indexes clamp to the last heading. Throws if no heading
   * appears in 10 s.
   */
  async getProductNameByIndex(index: number): Promise<string> {
    const headings = this.chatLog.getByRole("heading", { level: 3 });
    await this.waitForElement(headings.first(), 10_000);
    const count = await headings.count();
    if (index >= count) index = count - 1;
    return (await headings.nth(index).innerText()).trim();
  }

  // ── Broken image diagnosis ──────────────────────────────────────────────────
  // Returns "ai-agent" if the URL is missing/malformed/not a product image,
  // "site"     if the URL is valid but the server returns a non-200 response,
  // "unknown"  if the request itself failed (network / CORS).
  /**
   * Classify WHY a rendered image is broken — whose bug it is.
   *   "ai-agent" — the widget returned a bad URL (empty, unparsable, non-http,
   *                or a 200 that is not an image);
   *   "site"     — a well-formed URL the store's CDN answers 4xx/5xx;
   *   "unknown"  — the URL serves a real image (so the breakage is a render
   *                glitch) or the check itself failed. Unknown is a separate
   *                answer, never folded into either owner (OPERATING-RULES.md §0).
   * Uses `page.request` (shares the browser context's cookies, no CORS).
   *
   * @param src - The <img> src attribute, or null when it could not be read.
   */
  async diagnoseBrokenImage(src: string | null): Promise<"ai-agent" | "site" | "unknown"> {
    if (!src || src.trim() === "") {
      this.log.info("Broken image diagnosis: empty src → AI Agent issue");
      return "ai-agent";
    }

    // Malformed or non-http URL → agent returned bad data
    let url: URL;
    try {
      url = new URL(src);
    } catch {
      this.log.info(`Broken image diagnosis: invalid URL "${src}" → AI Agent issue`);
      return "ai-agent";
    }

    if (!["http:", "https:"].includes(url.protocol)) {
      this.log.info(`Broken image diagnosis: non-http protocol "${url.protocol}" → AI Agent issue`);
      return "ai-agent";
    }

    // Fetch the image URL to check HTTP status
    try {
      const response = await this.page.request.get(src, { timeout: 10_000 });
      const status = response.status();
      const contentType = response.headers()["content-type"] ?? "";

      if (status === 200 && contentType.startsWith("image/")) {
        // Browser says broken but server says OK — likely a rendering glitch
        this.log.info(`Broken image diagnosis: HTTP 200 image/* but rendered broken → unknown`);
        return "unknown";
      }

      if (status === 200) {
        // URL exists but isn't actually an image (wrong content type) → agent issue
        this.log.info(`Broken image diagnosis: HTTP 200 but content-type="${contentType}" → AI Agent issue`);
        return "ai-agent";
      }

      // 4xx / 5xx → the URL is well-formed but the server can't serve it → site issue
      this.log.info(`Broken image diagnosis: HTTP ${status} → Site issue`);
      return "site";

    } catch (e) {
      this.log.info(`Broken image diagnosis: request failed (${e}) → unknown`);
      return "unknown";
    }
  }

  /**
   * S4 / TC5 card check: every card must have a loaded image, a non-empty
   * <h3> name, a price and an add-to-cart button.
   *
   * @returns `total` cards checked and `broken` = one "<name>: issue, issue"
   *          string per failing card (empty array ⇒ every card passed). Each
   *          card's full observation line is logged either way, so a failure
   *          in CI shows what WAS seen, not just what was missing.
   */
  async verifyCardIntegrity(): Promise<{ total: number; broken: string[] }> {
    this.log.info("Waiting for cards to verify integrity...");
    const total = await this.getCardCount();
    const broken: string[] = [];

    // A "card" = a role=group in the chat that contains an add-to-cart button
    // (excludes the suggestion-chip groups). See header note on `has` + frames.
    const cards = this.chatLog.getByRole("group").filter({
      has: this.page.getByRole("button", {
        name: this.addToCartRegex,
      }),
    });

    for (let i = 0; i < total; i++) {
      const card = cards.nth(i);
      const issues: string[] = [];
      const seen: string[] = [];

      // ── Image ──────────────────────────────────────────────────────────────
      const imgs = card.getByRole("img");
      const imgEl = imgs.first();
      if ((await imgs.count()) === 0) {
        issues.push("missing image");
        seen.push("image: none");
      } else {
        const src = await imgEl.getAttribute("src").catch(() => null);
        const alt = await imgEl.getAttribute("alt").catch(() => null);

        // Check if the image is broken in the browser: not finished loading,
        // or loaded with zero intrinsic width (404 / decode error). A lazy
        // image not yet scrolled into view can also read !complete here.
        // An evaluate error reads as NOT broken.
        const isBroken = await imgEl.evaluate((node: HTMLImageElement) =>
          !node.complete || node.naturalWidth === 0,
        ).catch(() => false);

        if (isBroken) {
          const cause = await this.diagnoseBrokenImage(src);
          const label = cause === "ai-agent" ? "broken image [AI Agent issue]"
                      : cause === "site"     ? "broken image [Site issue]"
                                             : "broken image [unknown cause]";
          issues.push(label);
          seen.push(`image: BROKEN src="${src ?? "null"}" alt="${alt ?? ""}"`);
        } else {
          seen.push(`image: OK src="${src ?? "null"}" alt="${alt ?? ""}"`);
        }
      }

      // ── Name ───────────────────────────────────────────────────────────────
      const h3 = card.getByRole("heading", { level: 3 });
      if ((await h3.count()) === 0) {
        issues.push("missing name");
        seen.push("name: none");
      } else {
        const nameText = (await h3.first().innerText()).trim();
        if (nameText.length === 0) {
          issues.push("empty name");
          seen.push("name: (empty)");
        } else {
          seen.push(`name: "${nameText}"`);
        }
      }

      // ── Price ──────────────────────────────────────────────────────────────
      const cardText = await card.innerText();
      // Currency symbol FIRST, then digits: matches "$19.99", "€ 1,200",
      // "₩15000". Does NOT match suffix formats ("19,99 €", "120 kr",
      // "CHF 20") — such stores report "missing price".
      const priceMatch = cardText.match(/[\$€£¥₩]\s?[\d,]+\.?\d*/);
      if (!priceMatch) {
        issues.push("missing price");
        seen.push("price: none");
      } else {
        seen.push(`price: "${priceMatch[0]}"`);
      }

      // ── Add-to-cart button ─────────────────────────────────────────────────
      const addBtn = card.getByRole("button", { name: this.addToCartRegex });
      if ((await addBtn.count()) === 0) {
        issues.push("missing Add to cart");
        seen.push("button: none");
      } else {
        const btnText = (await addBtn.first().innerText()).trim();
        seen.push(`button: "${btnText}"`);
      }

      // ── Log what we saw ────────────────────────────────────────────────────
      if (issues.length > 0) {
        // Name by heading index i (see header gotcha); "card N" if unreadable.
        const name = await this.getProductNameByIndex(i).catch(() => `card ${i + 1}`);
        broken.push(`${name}: ${issues.join(", ")}`);
        this.log.info(`Card ${i + 1} FAIL | ${seen.join(" | ")} | issues: ${issues.join(", ")}`);
      } else {
        this.log.info(`Card ${i + 1} OK   | ${seen.join(" | ")}`);
      }
    }

    return { total, broken };
  }

  /**
   * Heuristic "does the image belong to this product?" check: a card passes
   * when its title and image alt share at least one word longer than 2 chars.
   * An EMPTY alt is logged as "NO ALT" and NOT counted as a mismatch (no
   * evidence either way). Cards missing a title or image are skipped.
   *
   * @returns `total` cards and `mismatched` human-readable lines.
   */
  async verifyProductImageTextMatch(): Promise<{
    total: number;
    mismatched: string[];
  }> {
    this.log.info("Waiting for cards to check text-image match...");
    const total = await this.getCardCount();
    const mismatched: string[] = [];

    const cards = this.chatLog.getByRole("group").filter({
      has: this.page.getByRole("button", {
        name: this.addToCartRegex,
      }),
    });

    for (let i = 0; i < total; i++) {
      const card = cards.nth(i);
      const titleElement = card.locator("h3").first();
      const imgElement = card.getByRole("img").first();

      if ((await titleElement.count()) > 0 && (await imgElement.count()) > 0) {
        const title = (await titleElement.innerText()).trim();
        const altText = (await imgElement.getAttribute("alt")) || "";

        // Compare text logic: Look for overlapping keywords longer than 2 characters
        const titleWords = title
          .toLowerCase()
          .split(/[\s,.-]+/)
          .filter((w) => w.length > 2);
        const altWords = altText
          .toLowerCase()
          .split(/[\s,.-]+/)
          .filter((w) => w.length > 2);

        const matchedWords = titleWords.filter((w) => altWords.includes(w));
        const hasMatch = matchedWords.length > 0;

        if (!hasMatch && altText !== "") {
          const src = (await imgElement.getAttribute("src")) || "";
          mismatched.push(
            `Card ${i + 1} ("${title}") image alt text ("${altText}") does not match the product text.`,
          );
          this.log.error(
            `Card ${i + 1} MISMATCH | title: "${title}" | alt: "${altText}" | src: "${src}"`,
          );
        } else if (altText === "") {
          const src = (await imgElement.getAttribute("src")) || "";
          this.log.info(
            `Card ${i + 1} NO ALT  | title: "${title}" | alt: (empty) | src: "${src}"`,
          );
        } else {
          this.log.info(
            `Card ${i + 1} MATCH   | title: "${title}" | alt: "${altText}" | matched: [${matchedWords.join(", ")}]`,
          );
        }
      } else {
        this.log.info(`Card ${i + 1} SKIP | title or image element not found`);
      }
    }

    return { total, mismatched };
  }

  /**
   * Screenshot one card to test-results/screenshots/<name>_card_<index>.png
   * and return that path (index clamped to the last card).
   */
  async getProductCardScreenshotPath(
    index: number,
    name: string,
  ): Promise<string> {
    const total = await this.getCardCount();
    if (index >= total) index = total - 1;

    const cards = this.chatLog.getByRole("group").filter({
      has: this.page.getByRole("button", {
        name: this.addToCartRegex,
      }),
    });

    const path = `test-results/screenshots/${name}_card_${index}.png`;
    await cards.nth(index).screenshot({ path });
    this.log.info(`Saved product card screenshot to ${path}`);
    return path;
  }

  /**
   * Add a product to the cart by its position in the chat carousel.
   *
   * Position mapping (N = total cards):
   *   left   → index 0           (first card)
   *   middle → index floor(N/2)  (centre card)
   *   right  → index N-1 (last visible card, scanned from the right)
   *
   * Retry loop (max 3 attempts):
   *   - Attempt 1: safeClick with force:true
   *   - Attempt 2+: CSS button locator (bypasses aria-hidden from previous modal)
   *
   * The method checks 4 outcome scenarios on each attempt and returns early
   * on the first success. See ProductPage.ts class-level doc for scenario details.
   *
   * @param position - Which card to add: 'left', 'middle', or 'right'.
   * @returns          Product name of the added item (from h3 heading).
   */
  async addToCartByPosition(
    position: "left" | "middle" | "right",
  ): Promise<string> {
    const totalCards = await this.getCardCount();
    let index = 0;
    if (position === "left") {
      index = 0;
    } else if (position === "middle") {
      index = Math.floor(totalCards / 2);
    } else {
      // "right" = the right-most card that is actually VISIBLE in the
      // carousel (cards past the scroll edge are in the DOM but hidden);
      // defaults to the last card if none reports visible.
      index = totalCards - 1;
      for (let i = totalCards - 1; i >= 0; i--) {
        const cardBtn = this.chatLog
          .getByRole("button", {
            name: this.addToCartRegex,
          })
          .nth(i);
        if (await cardBtn.isVisible().catch(() => false)) {
          index = i;
          break;
        }
      }
    }

    const name = await this.getProductNameByIndex(index);
    this.log.info(`Position: ${position} (card ${index + 1}/${totalCards})`);
    this.log.info(`Product: "${name}"`);

    const cardBtn = this.chatLog
      .getByRole("button", {
        name: this.addToCartRegex,
      })
      .nth(index);

    // Remember the URL so scenario 3 (navigated to a product page) can be
    // detected and undone.
    const currentUrl = this.page.url();
    let added = false;

    for (let attempt = 1; attempt <= 3; attempt++) {
      this.log.info(`Clicking Add to Cart (Attempt ${attempt}/3)...`);

      // On retry: press Escape to close any open modal picker from the previous attempt.
      // When a modal <dialog> is open it makes outside elements aria-hidden; closing it
      // first ensures the card button is accessible again.
      if (attempt > 1) {
        await this.page.keyboard.press("Escape");
      }

      // Each attempt tests the four scenarios in order; the first that holds
      // sets `added` and breaks. NOTE: `added` is never read afterwards — the
      // method returns the name even when all 3 attempts failed, so callers
      // must verify the cart themselves (verifyCartCount / getCurrentCartCount).

      // Register /cart/add.js listener BEFORE clicking.
      // If the click directly adds to cart (no picker), the request fires within ~3 s.
      // If a variant picker opens instead, no /cart/add.js request is made at this point.
      const cartDirectPromise = this.page
        .waitForResponse(
          (resp) =>
            resp.url().includes("/cart/add.js") && resp.status() === 200,
          { timeout: 3000 },
        )
        .catch(() => null);

      if (attempt === 1) {
        await this.safeClick(cardBtn, 15000, true);
      } else {
        // Use CSS locator (not getByRole) in case aria-hidden is still in effect.
        // English-only text filter (/add to/i), so on a localised widget this
        // misses and the .catch falls back to the role locator.
        const cardBtnCss = this.chatLog
          .locator("button")
          .filter({ hasText: /add to/i })
          .nth(index);
        await cardBtnCss
          .click({ timeout: 10000 })
          .catch(() => this.safeClick(cardBtn, 10000, true));
      }

      // Scenario 1: Direct add to cart (no picker opened).
      if ((await cartDirectPromise) !== null) {
        this.log.info("Direct add to cart confirmed via /cart/add.js");
        added = true;
        break;
      }

      // Scenario 2: Variant picker opened as a modal <dialog>.
      // When a modal is open, getByRole() is scoped ONLY to elements inside the modal
      // (everything outside is aria-hidden). The first accessible add-to-cart button
      // IS the picker's button — use this to locate and click it.
      // Caveat: with NO modal open, this page-level locator can match an
      // ordinary add-to-cart button on the storefront (or in the chat, when
      // the chat is not in an iframe), so "picker detected" can be a false
      // positive. The add.js wait after the click is best-effort (no check).
      const pickerBtn = this.page
        .getByRole("button", { name: this.addToCartRegex })
        .first();
      if (await pickerBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
        this.log.info("Variant picker modal detected. Clicking picker add...");
        // force: true bypasses the chat widget's backdrop overlay that intercepts pointer events
        await pickerBtn.click({ force: true });
        await this.page
          .waitForResponse(
            (resp) =>
              resp.url().includes("/cart/add.js") && resp.status() === 200,
            { timeout: 8000 },
          )
          .catch(() => {});
        added = true;
        break;
      }

      // Scenario 3: Navigated to a full Product Detail Page (PDP).
      // The theme's product form posts to /cart/add, so the button is scoped
      // to that form to avoid "Buy it now" / upsell buttons. The page is
      // left ON the PDP — the caller decides whether to go back.
      if (
        this.page.url() !== currentUrl &&
        this.page.url().includes("/products/")
      ) {
        this.log.info("Navigated to PDP. Clicking Add to cart on product page...");
        const pdpAddButton = this.page
          .locator('form[action*="/cart/add"]')
          .getByRole("button", { name: /add to cart/i })
          .first();
        await this.safeClick(pdpAddButton, 10000);
        added = true;
        break;
      }

      // Scenario 4: Check if cart count increased directly (some stores skip /cart/add.js).
      // Caveat: it checks `> 0`, not "greater than before the click", so on
      // the 2nd/3rd add of a run (cart already non-empty) this always passes.
      const currentCount = await this.getCurrentCartCount();
      if (currentCount > 0) {
        this.log.info(`Item added directly (cart count: ${currentCount}).`);
        added = true;
        break;
      }

      this.log.info("Item did not seem to be added. Retrying...");
    }

    return name;
  }

  /**
   * Assert the header shows a non-empty cart (badge text 1–9 or a
   * "cart … N item" link). Waits 5 s, presses Escape to close a cart drawer
   * that may cover the header, then waits 10 s more and THROWS on failure.
   *
   * @param expectedCount - Currently UNUSED: the check is "≥ 1 item", not an
   *                        exact count (see OPERATING-RULES.md "Conventions":
   *                        exact first, fall back to ≥ 1 — only the fallback
   *                        is implemented here; S5 compares exact counts via
   *                        getCurrentCartCount instead).
   */
  async verifyCartCount(expectedCount: number) {
    // Use a flexible locator to match cart indicators with at least 1 item.
    // `/[1-9]/` = any non-zero digit in the badge text (so "10" matches, "0" does not).
    const cartIndicators = this.page
      .locator(".cart-count-bubble, #cart-icon-bubble, [data-cart-count]")
      .filter({ hasText: /[1-9]/ })
      .or(this.page.getByRole("link", { name: /cart.*[1-9].*item/i }))
      .filter({ visible: true });

    this.log.info("Waiting for cart count indicator to appear...");
    try {
      await expect(cartIndicators.first()).toBeVisible({ timeout: 5000 });
      this.log.info(`Cart verified early: found items in cart`);
    } catch (e) {
      // Press Escape to dismiss any slide-out cart drawer that may obscure the header
      this.log.info(
        "Cart count not visible yet. Pressing Escape to close any drawers...",
      );
      await this.page.keyboard.press("Escape");
      await expect(cartIndicators.first()).toBeVisible({ timeout: 10_000 });
      this.log.info(`Cart verified after escape: found items in cart`);
    }
  }

  /**
   * Read the current cart item count using a 3-tier fallback chain.
   *
   * Tier 1 — /cart.js API (most reliable):
   *   Fetches the Shopify cart JSON endpoint in the page context.
   *   Works regardless of theme, viewport, or UI state (drawer open/closed).
   *
   * Tier 2 — Accessible cart link aria-label:
   *   "Shopping cart with N items" — Dawn / Retro Game theme pattern.
   *
   * Tier 3 — DOM badge selectors:
   *   .cart-count-bubble, #cart-icon-bubble, [data-cart-count], cart link text.
   *
   * @returns Cart item count (0 if cart is empty or all tiers fail).
   *
   * Caveat (OPERATING-RULES.md §0): "could not read the cart" and "the cart is
   * empty" both come back as 0 — callers cannot tell them apart. Tier 1 runs
   * `fetch("/cart.js")` relative to the CURRENT page, so on a non-Shopify
   * storefront it fails (non-JSON) and drops to the DOM tiers.
   */
  async getCurrentCartCount(): Promise<number> {
    // Primary: Shopify cart API — always accurate regardless of UI state
    try {
      const apiCount = await this.page.evaluate(async () => {
        const resp = await fetch("/cart.js");
        const data = await resp.json() as { item_count: number };
        return data.item_count;
      });
      if (typeof apiCount === "number") {
        this.log.info(`Cart count via /cart.js: ${apiCount}`);
        return apiCount;
      }
    } catch {
      this.log.info("Cart API unavailable — falling back to DOM");
    }

    // Fallback 1: Accessible cart link — aria-label "Shopping cart with N items"
    // (Shopify Dawn / Retro Game theme pattern recorded via Playwright codegen)
    try {
      const cartLink = this.page.getByRole("link", { name: /shopping cart with \d+/i });
      if (await cartLink.isVisible({ timeout: 2000 }).catch(() => false)) {
        const label = (await cartLink.getAttribute("aria-label")) || (await cartLink.textContent()) || "";
        const match = label.match(/(\d+)/);
        if (match) {
          this.log.info(`Cart count via aria-label: ${match[1]}`);
          return parseInt(match[1], 10);
        }
      }
    } catch { /* continue to next fallback */ }

    // Fallback 2: DOM indicators (header badge or generic cart link).
    // Badge class names are Dawn-family theme conventions (last-resort CSS).
    // The first number found in text + aria-label is taken as the count.
    const cartIndicators = this.page
      .locator(".cart-count-bubble, #cart-icon-bubble, [data-cart-count]")
      .or(this.page.getByRole("link", { name: /cart.*item/i }))
      .filter({ visible: true });

    try {
      await cartIndicators.first().waitFor({ state: "visible", timeout: 5000 });
      const text  = (await cartIndicators.first().textContent()) || "";
      const label = (await cartIndicators.first().getAttribute("aria-label")) || "";
      const match = (text + " " + label).match(/(\d+)/);
      return match ? parseInt(match[1], 10) : 0;
    } catch {
      return 0;
    }
  }

  /**
   * Open the cart page and assert each expected product name appears in it
   * (case-insensitive substring of the cart form's text). Throws on the
   * first missing item.
   *
   * @param expectedItems - Product names as returned by addToCartByPosition().
   */
  async openCartAndVerifyItems(expectedItems: string[]) {
    // A more robust way to find and click the cart link.
    // `.last()` — headers often have two /cart links (mobile + desktop); the
    // last one is usually the visible header icon. Positional, so theme-dependent.
    const cartLink = this.page.locator('a[href*="/cart"]').last();
    await this.safeClick(cartLink, 10_000);

    // Wait for the cart page to load by checking for a heading
    await expect(
      this.page.getByRole("heading", { name: /cart|your cart/i }).first(),
    ).toBeVisible({ timeout: 10_000 });

    // Locate the main container for cart items for a more targeted and reliable check.
    const cartItemsContainer = this.page.locator(
      '[data-cart-item-list], form[action*="/cart"]',
    );
    await expect(cartItemsContainer).toBeVisible({ timeout: 10000 });
    const allCartText = (await cartItemsContainer.innerText()).toLowerCase();

    for (const item of expectedItems) {
      const normalizedItem = item.toLowerCase();
      this.log.info(`Verifying cart contains: "${item}"`);
      expect(allCartText, `Cart should contain: "${item}"`).toContain(
        normalizedItem,
      );
    }
    this.log.info(`All ${expectedItems.length} items verified`);
  }

  /**
   * Click the carousel's "scroll right" control if it is visible and enabled
   * (TC4); otherwise log and do nothing — a carousel that fits on screen has
   * no arrow, which is not a failure. Ladder: test id → role → CSS for common
   * carousel libraries (Splide, Swiper).
   */
  async scrollProductCarousel() {
    const scrollRightBtn = this.chatLog
      .getByTestId("scroll-right")
      .or(this.chatLog.getByRole("button", { name: /scroll right|next/i }))
      .or(
        this.chatLog.locator(
          '.carousel-next, .splide__arrow--next, .swiper-button-next, [aria-label*="Next" i], [aria-label*="Scroll right" i]',
        ),
      );

    const btn = scrollRightBtn.first();
    const visible  = await btn.isVisible({ timeout: 2000 }).catch(() => false);
    const enabled  = visible && await btn.isEnabled().catch(() => false);

    if (visible && enabled) {
      this.log.info("Scrolling product carousel to the right...");
      await btn.click();
      // Fixed 300 ms settle — a banned waitForTimeout (OPERATING-RULES.md "Waits").
      await this.page.waitForTimeout(300); // Allow smooth scrolling animation to finish
    } else {
      this.log.info(`Scroll button not ${visible ? "enabled" : "visible"} — skipping carousel scroll`);
    }
  }

  /**
   * After a card/image click, assert the opened preview (dialog, drawer or
   * PDP `<main>`) shows a heading containing `expectedName`, then close it:
   * browser Back on a /products/ page, Escape otherwise.
   */
  async verifyProductPreview(expectedName: string) {
    this.log.info(`Verifying product preview for: "${expectedName}"`);

    // The preview can be a dialog, a drawer, or the main content on a new page.
    const previewContainer = this.page
      .locator('dialog, [data-testid="drawer-content"], [role="dialog"], main')
      .filter({ visible: true })
      .last();

    // The title is usually a heading. Let's wait for it to be visible.
    const previewTitle = previewContainer.locator("h1, h2, h3").first();
    await expect(previewTitle).toBeVisible({ timeout: 15000 });

    const actualName = await previewTitle.innerText();

    // Use `toContain` for a more robust comparison.
    const normalize = (str: string) => str.trim().toLowerCase();

    this.log.info(
      `Found preview title: "${actualName}". Expecting to contain: "${expectedName}"`,
    );
    expect(normalize(actualName)).toContain(normalize(expectedName));

    this.log.info("Preview verified successfully. Closing preview.");
    // Check if we are on a product page and need to go back, otherwise press escape for a dialog/drawer
    if (this.page.url().includes("/products/")) {
      await this.page.goBack();
    } else {
      await this.page.keyboard.press("Escape");
    }
    // Wait for the page to be ready after closing the preview
    await this.page.waitForLoadState("domcontentloaded");
  }

  /**
   * Click the image of card `index` (clamped). A broken image is logged and
   * screenshotted but does NOT fail here — the click still happens. Unlike
   * verifyCardIntegrity, an evaluate error here counts AS broken.
   */
  async clickProductImage(index: number) {
    const total = await this.getCardCount();
    if (index >= total) index = total - 1;

    // Locate all product cards (groups containing an 'add to cart' button)
    const cards = this.chatLog.getByRole("group").filter({
      has: this.page.getByRole("button", {
        name: this.addToCartRegex,
      }),
    });
    const card = cards.nth(index);
    const img = card.getByRole("img").first();

    await this.waitForElement(img, 10_000);

    // TC5: Check if image is broken
    const isBroken = await img
      .evaluate((node: HTMLImageElement) => {
        return !node.complete || node.naturalWidth === 0;
      })
      .catch(() => true);

    if (isBroken) {
      this.log.error(`Image for card ${index + 1} is broken`);
      await this.screenshot(`broken_image_card_${index + 1}`);
    }

    await img.click();
    this.log.info(`Clicked image for card ${index + 1}`);
  }

  /**
   * Click the LAST visible add-to-cart button on the page, on the assumption
   * that the preview overlay renders after (on top of) everything else.
   * The "TC6" label below predates the current TC numbering (TC6 is now the
   * mobile widget check).
   */
  async addToCartFromPreview() {
    // TC6: Click Add to Cart from Product preview (dialog or side panel)
    // We look for the last visible 'Add to cart' button which is likely the one in the preview overlay
    const btn = this.page
      .getByRole("button", {
        name: this.addToCartRegex,
      })
      .filter({ visible: true })
      .last();
    await this.safeClick(btn, 10_000);
    this.log.info("Clicked Add to Cart from preview");
  }

  /**
   * On the cart page, click the first "remove" control and wait for Shopify's
   * /cart/change call (or, failing that, a DOM reload). Selectors cover the
   * quantity=0 link, aria-label "Remove", Dawn's <cart-remove-button> custom
   * element and common class names.
   */
  async removeFirstItemFromCart() {
    this.log.info("Removing the first item from the cart...");

    // Common Shopify cart remove selectors
    const removeLocator = this.page
      .locator(
        'a[href*="quantity=0"], button[aria-label*="Remove" i], cart-remove-button, .cart-remove, .cart__remove',
      )
      .first();
    await this.safeClick(removeLocator, 10_000);

    // Give the UI/network a moment to update the cart quantity after clicking remove
    await this.page
      .waitForResponse(
        (resp) => resp.url().includes("/cart/change") && resp.status() === 200,
        { timeout: 10000 },
      )
      .catch(() => {
        this.log.info(
          "Did not detect a /cart/change network request. Relying on DOM update.",
        );
        return this.page.waitForLoadState("domcontentloaded", {
          timeout: 5000,
        });
      });
  }
}
