/**
 * ChatAgent.ts
 *
 * Page object for the AI shopping chat widget (Shopping Agent) embedded in Shopify stores.
 *
 * Responsibilities:
 *   - Entry point detection: finds the chat icon/button across 8000+ store themes
 *     using a prioritised 4-tier fallback chain (primary → fallback → named iframe → dynamic frames)
 *   - Context switching: after opening chat, detects whether the widget renders in
 *     the main page or inside an iframe and updates `this.root` accordingly
 *   - Suggestion interaction: clicks left / middle / right initial suggestions,
 *     handles nested sub-suggestions transparently
 *   - Chat reset: restarts the chat session via the menu; retries up to 5× with
 *     linear backoff (5s, 10s, 15s…) on rate-limit errors
 *   - Site status check: pre-flight inspection that classifies exactly WHY a store
 *     is inaccessible (Coming Soon, password wall, HTTP 4xx, DNS, SSL, chat absent)
 *
 * Frame context model:
 *   this.root     – Points to the context (Page or FrameLocator/Frame) where the
 *                   chat log lives. Set by detectChatContext() after openChat().
 *                   ProductPage.setContext(chatAgent.root) must be called after
 *                   openChat() so both page objects share the same frame reference.
 *   this.chatLog  – Locator for the chat log element (role="log" name=/chat/i).
 *                   Always relative to this.root.
 *
 * Key methods:
 *   openChat(url)                    – Navigate, dismiss popups, open chat, detect context
 *   checkSiteStatus(url)             – Classify store accessibility before opening chat
 *   clickSuggestionByPosition(pos)   – Click left / middle / right initial suggestion
 *   clickDynamicSubSuggestion(index) – Click a sub-suggestion by index
 *   waitForResponseOrError(minCards) – Wait for AI response; auto-clicks sub-suggestions
 *   startNewChat()                   – Reset chat with retry + linear backoff
 *   getSiteLanguage()                – Read <html lang> for language detection
 *   getLastAIResponseText()          – Extract last AI message (role-based + fallback)
 *
 * Where it sits: injected as the `chatAgent` fixture (src/fixtures/index.ts) into
 * tests/sanity.spec.ts and tests/shopping-agent.spec.ts; also constructed
 * directly by other storefront specs. It talks only to the live storefront DOM
 * (no hub, no MerchantPortal portal).
 *
 * Rules it follows (OPERATING-RULES.md "Critical Rules"):
 *   - Locator ladder: role → test id → label → data-* → text; the CSS
 *     `[class*=…]` entries below are explicit LAST-resort fallbacks for themes
 *     that ship no accessible markup — they are tried only after the ladder misses.
 *   - Shopify multi-site: themes differ, so every lookup is a fallback CHAIN,
 *     never one selector, and the DOM shape is never assumed.
 *   - Note on `isVisible({ timeout })`: Playwright ignores that option — the
 *     call checks once and returns immediately. The polling loops below get
 *     their waiting from the surrounding `while (Date.now() - start < N)`,
 *     not from those per-call timeouts.
 *
 * Reading order: constructor → openChat() → findEntrypointWithFallback() →
 * detectChatContext() → clickSuggestionByPosition() → waitForResponseOrError()
 * → startNewChat(); checkSiteStatus() is a self-contained pre-flight.
 */
import {
  Page,
  Locator,
  FrameLocator,
  Frame,
  expect,
  TestInfo,
} from "@playwright/test";
import { BasePage } from "./BasePage";
import { ADD_TO_CART_REGEX } from "../helpers/constants";

/**
 * Page object for the Shopping Agent chat widget on one storefront tab.
 * Stateful: `root` / `chatLog` are re-pointed by `detectChatContext()` once the
 * widget is open, so the same instance must be reused across serial TCs.
 */
export class ChatAgent extends BasePage {
  /** Last-resort entry point returned when every fallback tier misses. */
  private entrypoint: Locator;
  /** The chat log (role="log" name=/chat/i, or a CSS fallback) inside `root`. */
  private chatLog: Locator;
  /** Page, iframe FrameLocator or Frame that contains the chat — see header "Frame context model". */
  public root: Page | FrameLocator | Frame;
  /** Expose the resolved chat-log locator so ProductPage can sync to the exact same reference. */
  get resolvedChatLog(): Locator { return this.chatLog; }
  /** Shared add-to-cart label regex (src/helpers/constants.ts). */
  private readonly addToCartRegex = ADD_TO_CART_REGEX;
  /** Cap on chained sub-suggestion clicks in one response wait — stops an endless clarification loop. */
  private readonly MAX_SUB_CLICKS = 3;

  /**
   * @param page - The test's Playwright Page. `root` starts as the page itself
   *               and is narrowed to an iframe later by `detectChatContext()`.
   */
  constructor(page: Page) {
    super(page, "ChatAgent");
    this.root = page;
    this.entrypoint = this.page.getByTestId("entrypoint-text").first();
    this.chatLog = this.root
      .getByRole("log", { name: /chat/i })
      .first();
  }

  /**
   * Intercept a network request matching `urlPattern` and return a mocked JSON response.
   * Useful for unit-testing UI behaviour without hitting the real Shopping Agent backend.
   * (No caller in the repo today; the same is true of sendMessage,
   * getChatProductCount, clickSubSuggestion, hasError, getVisibleMessages and
   * screenshotChat below — kept as a toolbox for ad-hoc specs.)
   *
   * @param urlPattern   - URL string or regex to match, e.g. /\/api\/chat/
   * @param mockResponse - Object that will be JSON-serialised and returned as the response body.
   */
  async mockAIResponse(urlPattern: string | RegExp, mockResponse: any) {
    await this.page.route(urlPattern, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(mockResponse),
      });
    });
  }

  /**
   * Dismiss any modal popup that may obscure the chat entry point.
   *
   * Iterates up to 3 times to handle multiple stacked popups (e.g. a newsletter
   * modal followed by a cookie consent banner). Catches and ignores click errors
   * so a transient overlay never blocks the test.
   *
   * Covers common Shopify popup patterns:
   *   - Generic close/dismiss buttons (various aria-labels)
   *   - "No thanks" / "I decline" / "Rather pay full price" links and buttons
   *   - GDPR / Cookiebot consent banners (must accept before Shopping Agent renders)
   *
   * Order matters: close/decline buttons are tried before consent "accept"
   * buttons, so a newsletter modal is dismissed rather than accepted. The
   * consent regexes anchor only their FIRST alternative: `/^agree|consent|got it/i`
   * means "starts with agree" OR "contains consent" OR "contains got it".
   */
  async closePopupIfPresent() {
    const closeSelectors = [
      this.page.getByRole("button", { name: "Close" }),
      this.page.getByRole("button", { name: "Close dialog" }),
      this.page.getByLabel("Close"),
      this.page.getByLabel("close"),
      this.page.getByLabel("Dismiss"),
      this.page.getByRole("button", { name: /no thanks/i }),
      this.page.getByRole("link",   { name: /no,?\s*thanks/i }),   // some popups use <a> not <button>
      this.page.getByRole("button", { name: /i decline/i }),
      this.page.getByRole("button", { name: /rather pay full price/i }),
      // CSS fallback for themes whose close "X" has no accessible name.
      this.page.locator("button[class*='close'], [aria-label*='close']"),
      this.page.locator("a").filter({ hasText: /no,?\s*thanks/i }), // fallback: plain anchor
      // GDPR / Cookiebot consent banners — must accept before Shopping Agent widget renders
      this.page.locator("#CybotCookiebotDialogBodyButtonAccept").first(),   // Cookiebot "Allow all"
      this.page.getByRole("button", { name: /^allow all|accept all|accept cookies/i }).first(),
      this.page.getByRole("button", { name: /^agree|consent|got it/i }).first(),
    ];

    // Loop up to 3 times to handle multiple stacked popups
    for (let i = 0; i < 3; i++) {
      if (this.page.isClosed()) return;
      let closedAny = false;
      for (const selector of closeSelectors) {
        if (this.page.isClosed()) return;
        const target = selector.first(); // Use .first() to avoid strict mode violations
        // Instant visibility probe; errors (detached frame, closed page) read as "not there".
        if (await target.isVisible({ timeout: 300 }).catch(() => false)) {
          this.log.info("Closing a popup...");
          // Best-effort click: a popup that animates away mid-click is fine.
          await target.click({ timeout: 2000 }).catch(() => {});
          // Short settle so the next probe does not see the closing popup again.
          await target.waitFor({ state: "hidden", timeout: 500 }).catch(() => {});
          closedAny = true;
          break; // one popup per outer iteration — avoids re-clicking the same element
        }
      }
      // Nothing visible this pass ⇒ no (more) popups; stop early.
      if (!closedAny) break;
    }
  }

  /** Log which kind of entry point was found ("[ICON]" floating button vs "[NAVIGATION]" header/nav item vs "[IFRAME]"). */
  private logEntrypoint(type: "icon" | "navigation" | "iframe", label: string) {
    const tag = type === "icon"       ? "[ICON]"
              : type === "navigation" ? "[NAVIGATION]"
                                      : "[IFRAME]";
    this.log.info(`Entrypoint found ${tag} ${label}`);
  }

  /**
   * Find the button that opens the chat, across themes, in four tiers:
   *   1. primary  — Shopping Agent's own markup (Shopping Agent group, #ads-agent-host,
   *                 "Ask me anything", entrypoint-text test id) — waits up to 15 s;
   *   2. fallback — generic chat/agent labels and test ids — waits up to 5 s;
   *   3. known chat iframes by title/name/id;
   *   4. every other child frame (except Google/YouTube embeds).
   * Within a tier the list ORDER is the priority: the first visible candidate wins.
   *
   * @returns The Locator to click. Never throws: when every tier misses it
   *          returns `this.entrypoint` (the entrypoint-text test id), so the
   *          caller's click is what fails — with a timeout on a known locator.
   */
  private async findEntrypointWithFallback(): Promise<Locator> {
    type Candidate = { locator: Locator; type: "icon" | "navigation"; label: string };

    const primaryCandidates: Candidate[] = [
      // Shopping Agent widget — matches the "group[name*=shopping agent]" pattern used by the AI widget
      { locator: this.page.getByRole("group", { name: /shopping.?agent/i }).getByRole("button").first(), type: "navigation", label: "Shopping Agent group button" },
      { locator: this.page.locator("#ads-agent-host button").first(),                          type: "icon",       label: "ads-agent-host button"     },
      { locator: this.page.locator("[id*='ads-agent'] button, [class*='ads-agent'] button").first(), type: "icon", label: "ads-agent button variant"  },
      { locator: this.page.getByRole("button", { name: /ask me anything|shop with ai/i }).first(), type: "navigation", label: "Ask me anything / Shop with AI button" },
      { locator: this.page.getByRole("button", { name: /ai icon/i }).first(),                  type: "icon",       label: "AI icon button"            },
      { locator: this.page.getByTestId("entrypoint-text").first(),                             type: "icon",       label: "entrypoint-text testid"    },
      { locator: this.page.locator(".agent-button, [class*='chat-launcher']").first(),         type: "icon",       label: ".agent-button / chat-launcher" },
    ];

    const fallbackCandidates: Candidate[] = [
      { locator: this.page.getByLabel(/chat|message|agent|support|help/i).first(),             type: "navigation", label: "aria-label chat/message/agent" },
      { locator: this.page.getByRole("button", { name: /start.*chat|ask agent|message/i }).first(), type: "navigation", label: "Start chat / Ask agent button" },
      { locator: this.page.locator("[data-testid*='chat'], [data-testid*='agent']").first(),   type: "icon",       label: "data-testid chat/agent"    },
      // Exclude Shopify Inbox ("Shopify online store chat") and support widgets from the aria-label/title fallback
      { locator: this.page.locator('[aria-label*="chat" i]:not([aria-label*="shopify" i]):not([aria-label*="support" i]) button, [title*="chat" i]:not([title*="shopify" i]) button').first(), type: "navigation", label: "aria-label/title chat button" },
      { locator: this.page.locator(".chat-button, [id*='chat-widget'], [id*='chat-icon']").first(), type: "icon",  label: ".chat-button / chat-widget / chat-icon" },
    ];

    // Try primary candidates first.
    // `.or()`-combine them so ONE waitFor covers all of them (instead of 7 × 15 s
    // sequential waits); then re-check each in list order to pick the
    // highest-priority one that is actually visible. A timeout falls through
    // silently to the next tier.
    const primaryCombined = primaryCandidates.map(c => c.locator).reduce((acc, loc) => acc.or(loc));
    try {
      await primaryCombined.waitFor({ state: "visible", timeout: 15_000 });
      for (const candidate of primaryCandidates) {
        if (await candidate.locator.isVisible()) {
          this.logEntrypoint(candidate.type, candidate.label);
          return candidate.locator;
        }
      }
    } catch (e) {}

    // Try fallback candidates (same combine-then-pick pattern, shorter 5 s budget
    // because the page has already had 15 s to render).
    const fallbackCombined = fallbackCandidates.map(c => c.locator).reduce((acc, loc) => acc.or(loc));
    try {
      await fallbackCombined.waitFor({ state: "visible", timeout: 5_000 });
      for (const candidate of fallbackCandidates) {
        if (await candidate.locator.isVisible()) {
          this.logEntrypoint(candidate.type, candidate.label);
          return candidate.locator;
        }
      }
    } catch (e) {}

    // Check iframe fallback separately — `.or()` cannot span frames, so each
    // known chat iframe is probed on its own for its first button-like element.
    // Title/name variants are listed in both cases because CSS attribute
    // substring matches are case-sensitive.
    const iframeSelectors = [
      "iframe[title*='chat']",
      "iframe[title*='Chat']",
      "iframe[title*='support']",
      "iframe[title*='help']",
      "iframe[name*='chat']",
      "iframe[name*='Chat']",
      "iframe[id*='launcher']",
      "iframe[id*='shopify-chat']",
    ];

    for (const selector of iframeSelectors) {
      const btn = this.page
        .frameLocator(selector)
        .locator("button, [role='button'], [data-testid*='launcher']")
        .first();
      try {
        if (await btn.isVisible({ timeout: 5000 })) {
          this.logEntrypoint("iframe", `iframe selector: ${selector}`);
          return btn;
        }
      } catch (e) {}
    }

    // Scan all frames dynamically — catches widgets in iframes with generated
    // names. Skips the main frame (already searched), detached frames, and
    // Google/YouTube embeds (maps, video players) whose own buttons would be a
    // false entry point.
    for (const frame of this.page.frames()) {
      if (frame === this.page.mainFrame() || frame.isDetached()) continue;
      if (frame.url().includes("google.com") || frame.url().includes("youtube.com")) continue;

      const btn = frame
        .locator("button, [role='button'], [data-testid*='launcher']")
        .first();
      try {
        if (await btn.isVisible({ timeout: 500 })) {
          this.logEntrypoint("iframe", `dynamic frame: ${frame.url()}`);
          return btn;
        }
      } catch (e) {}
    }

    // Nothing found: hand back the default so the caller fails on a click
    // timeout rather than on a null.
    return this.entrypoint;
  }

  /**
   * After the chat is opened, find WHERE its log rendered and point
   * `this.root` / `this.chatLog` at it. Polls for up to 12 s, each pass trying:
   *   1. role=log name=/chat/i on the main page;
   *   2. each known chat iframe — named log, then any role=log;
   *   3. every other frame — named log, any role=log, then CSS containers.
   * Returns silently on timeout, leaving `root` = page and `chatLog` = the
   * main-page locator, so later waits fail with a clear "log not visible".
   */
  private async detectChatContext() {
    // /chat/i matches EN "Chat conversation", PT "Conversa de chat", ES "Conversación de chat", etc.
    const CHAT_LOG = /chat/i;

    // Reset to main page context
    this.root = this.page;
    this.chatLog = this.root.getByRole("log", { name: CHAT_LOG }).first();

    // Total budget for the poll loop below (the widget iframe can load late).
    const startTime = Date.now();
    const timeout = 12000;

    // Expanded: covers non-standard titles used by Shopping Agent /  AI widgets
    const iframeSelectors = [
      "iframe[title*='chat']",
      "iframe[title*='Chat']",
      "iframe[name*='chat']",
      "iframe[name*='Chat']",
      "iframe[id*='launcher']",
      "iframe[id*='web-messenger']",
      "iframe[id*='shopify-chat']",
      "iframe[title*='assistant']",
      "iframe[title*='Assistant']",
      "iframe[title*='brand']",
      "iframe[title*='Brand']",
      "iframe[title*='shopping']",
      "iframe[title*='Shopping']",
      "iframe[title*='widget']",
      "iframe[title*='Widget']",
      "iframe[title*='support']",
      "iframe[title*='Support']",
      "iframe[src*='']",
      "iframe[src*='shopify']",
    ];

    // CSS selectors used as fallback when role="log" is absent.
    // Only tried inside child frames (step 3), never on the main page — on the
    // storefront itself `[class*='messages']` etc. would match unrelated UI.
    const chatContainerSelectors = [
      "[class*='chat-log']",
      "[class*='chatlog']",
      "[class*='chat_log']",
      "[class*='conversation']",
      "[class*='messages']",
      "[data-testid*='chat']",
      "[aria-label*='chat' i]",
      "[aria-label*='assistant' i]",
      "[aria-label*='conversation' i]",
    ];

    while (Date.now() - startTime < timeout) {
      // 1. Check if chat is on the main page
      if (await this.chatLog.isVisible({ timeout: 500 }).catch(() => false)) {
        return;
      }

      // 2. Check named iframes by selector
      for (const selector of iframeSelectors) {
        const frame = this.page.frameLocator(selector);
        const logInFrame = frame.getByRole("log", { name: CHAT_LOG }).first();
        if (await logInFrame.isVisible({ timeout: 300 }).catch(() => false)) {
          this.log.info(`Chat detected in iframe: ${selector}`);
          this.root = frame;
          this.chatLog = logInFrame;
          return;
        }
        // Also try broad role=log (no name filter) in case accessible name differs
        const broadInFrame = frame.getByRole("log").first();
        if (await broadInFrame.isVisible({ timeout: 200 }).catch(() => false)) {
          this.log.info(`Chat detected (broad role=log) in iframe: ${selector}`);
          this.root = frame;
          this.chatLog = broadInFrame;
          return;
        }
      }

      // 3. Scan all frames dynamically (handles dynamic IDs/names and  CDN iframes)
      for (const frame of this.page.frames()) {
        if (frame === this.page.mainFrame() || frame.isDetached()) continue;
        if (frame.url().includes("google.com") || frame.url().includes("youtube.com")) continue;

        // Try named role first, then broad role, then CSS containers
        const logInFrame = frame.getByRole("log", { name: CHAT_LOG }).first();
        if (await logInFrame.isVisible({ timeout: 500 }).catch(() => false)) {
          this.log.info(`Chat detected in dynamic frame: ${frame.url()}`);
          this.root = frame;
          this.chatLog = logInFrame;
          return;
        }

        const broadLogInFrame = frame.getByRole("log").first();
        if (await broadLogInFrame.isVisible({ timeout: 300 }).catch(() => false)) {
          this.log.info(`Chat detected (broad role=log) in dynamic frame: ${frame.url()}`);
          this.root = frame;
          this.chatLog = broadLogInFrame;
          return;
        }

        for (const css of chatContainerSelectors) {
          const el = frame.locator(css).first();
          if (await el.isVisible({ timeout: 200 }).catch(() => false)) {
            this.log.info(`Chat detected via CSS "${css}" in frame: ${frame.url()}`);
            this.root = frame;
            this.chatLog = el;
            return;
          }
        }
      }

      // 4. CSS container fallback on main page
      for (const css of chatContainerSelectors) {
        const el = this.page.locator(css).first();
        if (await el.isVisible({ timeout: 200 }).catch(() => false)) {
          this.log.info(`Chat detected via CSS "${css}" on main page`);
          this.chatLog = el;
          return;
        }
      }

      // Pause between polling passes. NOTE: `waitForTimeout` is banned by
      // OPERATING-RULES.md "Waits"; it survives here as the poll interval of a
      // multi-frame search that no single `waitFor` can express. If it throws
      // (page closed), stop polling.
      try {
        await this.page.waitForTimeout(500);
      } catch (e) {
        break;
      }
    }

    // Final fallback: broader role="log" without name restriction (Firefox/Mobile may compute
    // accessible names differently, so the /chat/i name filter fails even though the element exists).
    const broadLog = this.page.getByRole("log").first();
    if (await broadLog.isVisible({ timeout: 1000 }).catch(() => false)) {
      this.log.info("Chat detected via broad role=log fallback (main page)");
      this.chatLog = broadLog;
      return;
    }

    // Same broad check across child frames (Google/YouTube are NOT skipped here).
    // Falling out of this loop leaves root = page and the named main-page
    // locator; openChat()'s toBeVisible then fails with the real reason.
    for (const frame of this.page.frames()) {
      if (frame === this.page.mainFrame() || frame.isDetached()) continue;
      const broadLogInFrame = frame.getByRole("log").first();
      if (await broadLogInFrame.isVisible({ timeout: 500 }).catch(() => false)) {
        this.log.info(`Chat detected via broad role=log fallback in frame: ${frame.url()}`);
        this.root = frame;
        this.chatLog = broadLogInFrame;
        return;
      }
    }
  }

  /**
   * Full chat-open sequence:
   *   1. Navigate to the store URL
   *   2. Dismiss any popups / cookie banners
   *   3. Find the chat entry point (icon, nav button, or iframe button)
   *   4. Click to open the chat widget
   *   5. Detect whether the chat renders in the main page or an iframe (detectChatContext)
   *   6. Assert the chat log is visible before returning
   *
   * After calling openChat(), always call `productPage.setContext(chatAgent.root)` so
   * ProductPage operates in the same frame context as ChatAgent.
   *
   * @param siteUrl - Full store URL including query params, e.g. "https://example.invalid"
   * @throws        If the chat log is not visible within 15 s after clicking the entry point.
   */
  async openChat(siteUrl: string) {
    await this.navigate(siteUrl);
    // Popups first: a newsletter modal / consent banner covers the launcher,
    // and some consent tools block the widget script until accepted.
    await this.closePopupIfPresent();
    const entrypoint = await this.findEntrypointWithFallback();
    await this.waitForElement(entrypoint, 20_000);
    // force: true — the launcher is often aria-hidden or partially covered
    // by a theme's floating element; actionability checks would refuse it.
    await this.safeClick(entrypoint, 15_000, true);
    await this.detectChatContext();
    await expect(this.chatLog).toBeVisible({ timeout: 15_000 });
  }

  /**
   * Click one of the initial suggestion chips in the chat.
   *
   * Position mapping (N = total suggestions):
   *   left   → index 0           (first chip)
   *   middle → index floor(N/2)  (centre chip)
   *   right  → index N-1         (last chip)
   *
   * @param position - Which suggestion to click.
   * @returns          The inner text of the clicked suggestion (for logging/assertions).
   * @throws           If no suggestion buttons are found within 10 s.
   */
  async clickSuggestionByPosition(
    position: "left" | "middle" | "right",
  ): Promise<string> {
    // Suggestion chips = non-empty buttons inside a role="group" in the chat log
    // (`/.+/` drops icon-only buttons with no text).
    const suggestions = this.chatLog
      .locator("[role='group'] button")
      .filter({ hasText: /.+/ });
    this.log.info("Waiting for suggestion buttons to appear...");
    await this.waitForElement(suggestions.first(), 10_000);
    const count = await suggestions.count();

    if (count === 0) {
      throw new Error(
        "Missing Suggestion: No suggestion buttons found in chat",
      );
    }

    // Map position → index; with fewer than 3 chips middle/right collapse
    // onto the same chip (e.g. N=2: middle = right = index 1).
    let index = 0;
    if (position === "left") index = 0;
    else if (position === "middle") index = Math.floor(count / 2);
    else index = count - 1;
    if (index >= count) index = count - 1;

    const text = await suggestions.nth(index).innerText();
    this.log.info(`Suggestion ${position} (${index + 1}/${count}): "${text}"`);
    await suggestions.nth(index).click();
    return text;
  }

  /**
   * Wait for the AI to finish responding and product cards to appear.
   *
   * The Shopping Agent sometimes returns sub-suggestions instead of product cards
   * on the first response (e.g. "Men's shoes" → "Running" / "Casual" / "Dress").
   * This method automatically clicks the first sub-suggestion and waits again,
   * up to MAX_SUB_CLICKS (3) levels deep.
   *
   * Waits for:
   *   - "Thinking this through" / "Loading response" indicators to disappear
   *   - At least `minCards` add-to-cart buttons to appear
   *
   * @param minCards - Minimum number of product cards to wait for. Default: 3.
   *                   Pass 0 to only wait for the response without requiring cards.
   * @returns          Elapsed time in milliseconds from call start to cards appearing
   *                   (used by the S3 response-SLA check); 0 when minCards = 0
   *                   and nothing was found.
   * @throws           If no products appear after MAX_SUB_CLICKS attempts.
   *
   * Note: success needs only ONE add-to-cart button (`cardCount >= 1`), not
   * `minCards` — `minCards` only decides how long to wait for more. With
   * `minCards = 0` the first pass always succeeds (`cardCount >= 0`).
   */
  async waitForResponseOrError(minCards = 3): Promise<number> {
    const start = Date.now();

    // The widget's English "busy" indicators (text match — ladder tier 5;
    // on a non-English widget these never match and the hidden-wait is a no-op).
    const typing  = this.root.getByText("Thinking this through").first();
    const loading = this.root.getByText("Loading response").first();

    // An error banner already on screen fails fast with its text, which the
    // Test Runner's failure classifier (tools/modules/tr-diagnose.ts) keys on
    // ("Suggestion Error: …") — keep the prefix stable.
    const error = this.root
      .locator("[role='alert'], .error, [data-testid='error']")
      .first();
    if (await error.isVisible({ timeout: 2_000 }).catch(() => false)) {
      const errorText = await error.innerText();
      throw new Error(`Suggestion Error: "${errorText}"`);
    }

    // Wait for cards or sub-suggestions — loop up to MAX_SUB_CLICKS levels deep
    for (let attempt = 0; attempt <= this.MAX_SUB_CLICKS; attempt++) {
      // Wait for AI to finish responding
      await Promise.all([
        typing.waitFor({ state: "hidden", timeout: 10_000 }).catch(() => {}),
        loading.waitFor({ state: "hidden", timeout: 10_000 }).catch(() => {}),
      ]);

      // Wait (≤10 s) for the minCards-th add-to-cart button; a timeout is
      // swallowed and the count below decides.
      if (minCards > 0) {
        this.log.info(`Waiting for at least ${minCards} product card(s)... (attempt ${attempt + 1})`);
        await this.chatLog
          .getByRole("button", { name: this.addToCartRegex })
          .nth(minCards - 1)
          .waitFor({ timeout: 10_000 })
          .catch(() => {});
      }

      const cardCount = await this.chatLog
        .getByRole("button", { name: this.addToCartRegex })
        .count();

      if (cardCount >= (minCards > 0 ? 1 : 0)) {
        // Do NOT wait for networkidle here — it triggers lazy-image fetches that cause
        // the widget to briefly remove add-to-cart buttons, breaking callers.
        this.log.info(`Response OK: ${cardCount} cards loaded (${((Date.now() - start) / 1000).toFixed(1)}s)`);
        return Date.now() - start;
      }

      // Out of sub-click budget: stop and report no products.
      if (attempt === this.MAX_SUB_CLICKS) break;

      // No cards yet — look for sub-suggestions and click the first one
      // (chips in a role="group" that are not add-to-cart and carry text).
      const subBtns = this.chatLog
        .locator("[role='group'] button")
        .filter({ hasNotText: this.addToCartRegex })
        .filter({ hasText: /.+/ });
      const subCount = await subBtns.count();

      if (subCount === 0) break; // No cards, no sub-suggestions — give up

      const subText = await subBtns.first().innerText();
      this.log.info(`No cards — clicking sub-suggestion (${attempt + 1}/${this.MAX_SUB_CLICKS}): "${subText}"`);
      await subBtns.first().click();
    }

    // Cards were required and never came: fail with a classifiable message.
    // With minCards = 0 this is unreachable in practice (see note above).
    if (minCards > 0) {
      throw new Error(
        "Suggestion Error: No products returned after suggestion click",
      );
    }
    return 0;
  }

  /**
   * Click a sub-suggestion by its exact-ish accessible name (substring match,
   * case-sensitive string `name`). Throws via safeClick if not visible in 10 s.
   */
  async clickSubSuggestion(text: string) {
    this.log.info(`Clicking sub-suggestion: "${text}"`);
    const subSuggestionBtn = this.chatLog
      .getByRole("button", { name: text })
      .first();
    await this.safeClick(subSuggestionBtn, 10000);
  }

  /**
   * Click a sub-suggestion button by index, filtering out non-suggestion buttons.
   *
   * Filters out: "View details", "Copy message", "Like message", "Dislike message",
   * and any add-to-cart buttons — leaving only the content suggestion chips.
   *
   * @param index - Zero-based index of the sub-suggestion to click. Clamped to valid range.
   * @returns       Inner text of the clicked sub-suggestion.
   * @throws        If no sub-suggestions are found within 10 s.
   */
  async clickDynamicSubSuggestion(index: number = 0): Promise<string> {
    this.log.info(`Clicking dynamic sub-suggestion at index: ${index}`);

    // Find buttons and filter out standard product card / chat action buttons
    const suggestions = this.chatLog
      .locator("button")
      .filter({
        hasNotText:
          /view details|copy message|like message|dislike message/i,
      })
      .filter({ hasNotText: this.addToCartRegex })
      .filter({ hasText: /[a-zA-Z]/ });

    await this.waitForElement(suggestions.first(), 10_000);
    const count = await suggestions.count();
    // Clamp an out-of-range index to the last chip rather than throwing.
    const targetIndex = Math.min(index, count - 1);
    const text = await suggestions.nth(targetIndex).innerText();

    await this.safeClick(suggestions.nth(targetIndex), 10_000);
    return text;
  }

  /**
   * Type a free-text message and press Enter. Finds the input by its
   * placeholder (ladder tier 3); the English "Message Customer Support"
   * placeholder is the widget's default — a localised widget will not match.
   */
  async sendMessage(message: string) {
    const input = this.root
      .getByPlaceholder(/Message Customer Support/i)
      .first();
    await this.waitForElement(input, 10_000);
    await input.fill(message);
    await input.press("Enter");
    this.log.info(`Sent message: "${message}"`);
  }

  /** Count product cards in the chat by their <h3> title headings (no wait). */
  async getChatProductCount(): Promise<number> {
    return await this.chatLog.getByRole("heading", { level: 3 }).count();
  }

  /**
   * Count initial suggestion chips (used by S2: ≥ 3 expected). Waits up to
   * 5 s for the first one; returns 0 — never throws — when none appear, so
   * the caller's assertion produces the failure.
   */
  async getSuggestionCount(): Promise<number> {
    const suggestions = this.chatLog
      .locator("[role='group'] button")
      .filter({ hasText: /.+/ });
    // Wait for at least one suggestion to appear before counting
    await suggestions
      .first()
      .waitFor({ timeout: 5000 })
      .catch(() => {});
    return await suggestions.count().catch(() => 0);
  }

  /**
   * Reset the chat to its initial welcome state (clears conversation history).
   *
   * Sequence per attempt:
   *   1. Dismiss any lingering popups
   *   2. Ensure chat is open (re-open if drawer was closed)
   *   3. Click the menu button → "Start new chat" / "Restart" button
   *   4. Wait for the welcome heading to appear (chat fully reset)
   *   5. Wait for suggestion chips to reappear
   *
   * On rate-limit error ("too many retries"): reload the page and retry with
   * linear backoff (attempt × 5 s) to let the session token expire.
   *
   * @throws If the chat fails to reset after 5 attempts.
   */
  async startNewChat() {
    const maxRetries = 5;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      // Close any lingering popups or dialogs before interacting with the menu
      await this.closePopupIfPresent();

      // Ensure the chat window is open before trying to reset it
      if (!(await this.chatLog.isVisible().catch(() => false))) {
        this.log.info("Chat is not open, clicking entry point first.");
        const entrypoint = await this.findEntrypointWithFallback();
        await this.safeClick(entrypoint, 15000, true);
        await this.detectChatContext(); // Re-detect context after opening
        await expect(this.chatLog).toBeVisible({ timeout: 10000 });
      }

      // Try to find the menu button with multiple selectors
      const menuBtn = this.root
        .locator(
          "[data-testid='menu-button'], button[aria-label*='Menu'], button[aria-label*='Options']",
        )
        .first();

      // Some widget builds show "Start new chat" directly, others hide it
      // behind a menu — open the menu only if one is there.
      if (await menuBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
        await menuBtn.click();
      }

      // e.g. "Start a new chat", "Restart", "Reset conversation". Not guarded:
      // if it is missing this click throws and the whole call fails (no retry).
      const restartBtn = this.root
        .getByRole("button", {
          name: /start.*new.*chat|restart|reset/i,
        })
        .first();
      await restartBtn.click();
      // Wait for the welcome message to ensure the chat has fully reset
      this.log.info("Waiting for chat welcome message after reset...");
      await expect(
        this.root.getByRole("heading", { name: /welcome/i }).first(),
      ).toBeVisible({ timeout: 10000 });

      // Wait for the initial suggestions to reappear after reset
      const suggestions = this.chatLog
        .locator("[role='group'] button")
        .filter({ hasText: /.+/ });
      // Rate-limit / generic error text the widget shows instead of chips.
      // Broad on purpose (`error` anywhere in the log) — a product literally
      // named "…error…" would also trip it.
      const errorMessage = this.chatLog.getByText(/too many retries|error/i);

      // Wait for either the suggestions to load or an error to appear
      try {
        await expect(suggestions.first().or(errorMessage.first())).toBeVisible({
          timeout: 20_000,
        });
      } catch (e) {
        // Neither chips nor an error in 20 s: reload and try again (no
        // backoff — this is a stuck widget, not a rate limit); last attempt rethrows.
        if (attempt < maxRetries) {
          this.log.info(
            `Timeout waiting for chat reset (Attempt ${attempt}/${maxRetries}). Reloading page to retry...`,
          );
          await this.page.reload({ waitUntil: "domcontentloaded" });
          continue;
        }
        throw e;
      }

      // The error won the race: back off, reload for a fresh session, retry.
      if (await errorMessage.first().isVisible()) {
        const text = await errorMessage.first().innerText();
        if (attempt < maxRetries) {
          const backoffDelay = attempt * 5000; // Linear backoff: 5s, 10s, 15s...
          // A deliberate fixed sleep (not a wait-for-condition) — the
          // OPERATING-RULES.md "Waits" ban has no alternative for a backoff.
          this.log.info(
            `Error hit: "${text}". Retrying startNewChat in ${backoffDelay / 1000}s (Attempt ${attempt}/${maxRetries})...`,
          );
          await this.page.waitForTimeout(backoffDelay);
          this.log.info(
            "Reloading page to clear rate limits and get a fresh session...",
          );
          await this.page.reload({ waitUntil: "domcontentloaded" });
          continue;
        }
        throw new Error(`Chat Agent Error: ${text}`);
      }
      break; // Success, exit the loop
    }
  }

  /**
   * Navigate to `url` and return a structured result describing whether the
   * Shopping Agent chat entry point is present and, if not, WHY the store is
   * inaccessible.  Never throws.
   *
   * Returned `errorDetail` strings match the categories produced by the
   * bulk-scan tool so results are directly comparable.
   *
   * Checks, first match wins: navigation error (SSL / DNS / other) → HTTP
   * status ≥ 400 → body-TEXT patterns (password, coming soon, closed, error
   * page, bot challenge) → missing `window.Shopify` on *.myshopify.com →
   * entry point not found.
   *
   * Caution: this is an OLDER, text-based classifier used by the storefront
   * specs. It does NOT follow OPERATING-RULES.md §7 ("text never outvotes
   * structure"; `be the first to know` / `coming soon` are banned barrier
   * signals; a bot challenge is REVIEW, never inaccessible). The hub's
   * authoritative store classifier is tools/modules/site-verdict.ts — do not
   * treat a `found: false` from here as a verdict about the store.
   *
   * @returns `{ found: true }` when the chat launcher is visible, otherwise
   *          `{ found: false, errorDetail }` with a human-readable reason.
   */
  async checkSiteStatus(url: string): Promise<{ found: boolean; errorDetail?: string }> {
    // ── Step 1: Navigate — catch SSL / DNS / connection errors ───────────────
    let response: import("@playwright/test").Response | null = null;
    try {
      response = await this.page.goto(url, {
        waitUntil: "domcontentloaded",
        timeout: 30_000,
      });
    } catch (err: unknown) {
      const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
      // Chromium net errors: e.g. "net::ERR_CERT_DATE_INVALID" → SSL;
      // "net::ERR_NAME_NOT_RESOLVED" / Node "getaddrinfo ENOTFOUND" → DNS.
      // Everything else (timeout, refused, reset) is lumped as "closed".
      if (/err_cert_|certificate|ssl|tls/i.test(msg))
        return { found: false, errorDetail: "Connection not private / not secure (SSL/TLS error)" };
      if (/err_name_not_resolved|getaddrinfo|nodename nor servname/i.test(msg))
        return { found: false, errorDetail: "DNS resolution failed - domain does not exist" };
      return { found: false, errorDetail: "Store is closed or unavailable" };
    }

    // ── Step 2: HTTP status ───────────────────────────────────────────────────
    // A null response (e.g. same-document navigation) reads as status 0 and
    // falls through to the content checks. 402 is Shopify's "store
    // unavailable / unpaid plan"; 409/423 are CDN / lock pages.
    const status = response?.status() ?? 0;
    if (status === 402) return { found: false, errorDetail: "Store currently unavailable (HTTP 402)" };
    if (status === 403) return { found: false, errorDetail: "HTTP 403 - Access forbidden" };
    if (status === 404) return { found: false, errorDetail: "HTTP 404 - Store not found" };
    if (status === 409) return { found: false, errorDetail: "Cloudflare block (HTTP 409)" };
    if (status === 423) return { found: false, errorDetail: "Store locked (HTTP 423)" };
    if (status >= 400) return { found: false, errorDetail: `HTTP ${status} - Store unavailable` };

    // ── Step 3: Page content analysis (HTTP 200 but store not usable) ─────────
    await this.closePopupIfPresent();

    // Visible text only (innerText), lower-cased once; "" if unreadable in 5 s,
    // in which case every text rule below simply does not fire.
    const bodyText = await this.page
      .locator("body")
      .innerText({ timeout: 5_000 })
      .catch(() => "");
    const lower = bodyText.toLowerCase();

    // Password wall — Shopify renders /password page for protected stores
    const hasPasswordForm = await this.page
      .locator('form[action="/password"]')
      .isVisible({ timeout: 1_500 })
      .catch(() => false);
    if (
      hasPasswordForm ||
      /enter.*using.*password|this store is password|protected by a password/i.test(lower)
    )
      return { found: false, errorDetail: "Store is behind a password wall (not publicly accessible)" };

    // Coming soon / pre-launch page.
    // NOTE: "be the first to know" is the stock Shopify Dawn footer and
    // "coming soon" appears in ordinary marketing copy — both are banned as
    // barrier signals in site-verdict.ts (§7). Here they can false-positive.
    if (/coming soon|launching soon|opening soon|be the first to know|notify me when/i.test(lower))
      return { found: false, errorDetail: "Store shows a coming soon / launching soon page" };

    // Closed / unavailable
    if (/this store is (currently )?unavailable|store.*is closed|we.*are closed|temporarily closed|closed for/i.test(lower))
      return { found: false, errorDetail: "Store is closed or unavailable" };

    // Generic Shopify-served error pages (200 but error content).
    // `couldn.t` — the dot matches a straight or curly apostrophe.
    if (
      /this domain is no longer|we couldn.t find this store|page not found|something went wrong|internal server error/i.test(
        lower,
      )
    )
      return { found: false, errorDetail: "Store page contains error content (domain expired or misconfigured)" };

    // Bot protection / Cloudflare challenge page
    if (
      /just a moment|checking your browser|enable javascript and cookies|ddos protection|attention required|verify you are human|captcha|cf-browser-verification/i.test(
        lower,
      )
    )
      return { found: false, errorDetail: "Bot protection / Cloudflare challenge — browser automation blocked" };

    // ── Step 3.5: JS environment check (myshopify.com only) ──────────────────
    // window.Shopify is only present on Shopify stores. For custom-domain or
    // non-Shopify sites, skip this check entirely — Shopping Agent may still be
    // deployed there via a different integration path.
    // If the Shopify global never appears in 3 s, the page's scripts did not
    // run — reported as "No JavaScript" with the script count and readyState
    // as evidence.
    if (this.page.url().includes('myshopify.com')) {
      const hasShopifyGlobal = await this.page.waitForFunction(
        () => typeof (window as any).Shopify !== 'undefined',
        { timeout: 3_000 }
      ).then(() => true).catch(() => false);
      if (!hasShopifyGlobal) {
        const details = await this.page.evaluate(() => ({
          scripts: document.querySelectorAll('script[src]').length,
          readyState: document.readyState,
        })).catch(() => ({ scripts: 0, readyState: 'unknown' }));
        return {
          found: false,
          errorDetail: `No JavaScript — Shopify globals missing (scripts: ${details.scripts}, readyState: ${details.readyState})`,
        };
      }
    }

    // ── Step 4: Entry point detection ────────────────────────────────────────
    // Same 4-tier search openChat() uses (up to ~20 s+), then one instant check.
    const entrypoint = await this.findEntrypointWithFallback();
    const found = await entrypoint.isVisible({ timeout: 3_000 }).catch(() => false);

    if (!found)
      return { found: false, errorDetail: "Chat entry point not found — widget may be disabled or not deployed on this store" };

    return { found: true };
  }

  /**
   * Screenshot the chat for evidence and (optionally) attach it to the report.
   * Preference: the chat's enclosing <dialog> → the chat log itself → the
   * whole page (fullPage) when the chat is not visible.
   *
   * @param siteName - Used in the file name under screenshots/.
   * @param label    - Step label, e.g. "TC2_after_add"; also the attachment name.
   * @param testInfo - When given, the PNG is attached to the Playwright report.
   */
  async screenshotChat(siteName: string, label: string, testInfo?: TestInfo) {
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    const filePath = `screenshots/${siteName}_${label}_${ts}.png`;
    let buf: any;

    if (await this.chatLog.isVisible().catch(() => false)) {
      // Scroll the log to the top so the shot starts at the welcome/suggestions.
      await this.chatLog.evaluate((el) => (el.scrollTop = 0));
      // Fixed 1 s settle for smooth-scroll / lazy images (a banned
      // waitForTimeout, OPERATING-RULES.md "Waits").
      await this.page.waitForTimeout(1000);

      // Structural XPath (no class names) — the nearest <dialog> ancestor
      // frames the whole widget including header and input.
      const parent = this.chatLog.locator("xpath=ancestor::dialog");
      if (await parent.isVisible().catch(() => false)) {
        buf = await parent.screenshot({ path: filePath });
      } else {
        buf = await this.chatLog.screenshot({ path: filePath });
      }
    } else {
      buf = await this.page.screenshot({ path: filePath, fullPage: true });
    }

    if (testInfo && buf) {
      await testInfo.attach(label, { body: buf, contentType: "image/png" });
    }
  }

  /** True if an error banner/alert is visible in the chat root right now (instant check; never throws). */
  async hasError(): Promise<boolean> {
    const error = this.root.locator(
      "[role='alert'], .error, [data-testid='error']",
    );
    return await error.isVisible({ timeout: 2000 }).catch(() => false);
  }

  /** innerText of every element matched by the chat-log locator (normally one: the whole log). */
  async getVisibleMessages(): Promise<string[]> {
    return await this.chatLog.allInnerTexts();
  }

  /**
   * Primary language subtag of the storefront's `<html lang>` (S6), e.g.
   * "fr-CA" → "fr". Defaults to "en" when the attribute is missing — so a
   * store with no lang is assumed English, not reported as unknown.
   */
  async getSiteLanguage(): Promise<string> {
    const lang = await this.page.evaluate(() => document.documentElement.lang ?? "");
    return lang.split("-")[0].toLowerCase().trim() || "en";
  }

  /**
   * Text of the latest assistant message, for the S6 language check.
   * Tries message-role attributes, then aria-label, then class-name fallbacks
   * (last-resort CSS); the first selector with any match wins and its LAST
   * element is returned. If none match, returns the first 500 chars of the
   * whole log (which may include the welcome text and suggestion chips).
   * Returns "" when the log is unreadable.
   */
  async getLastAIResponseText(): Promise<string> {
    // Try role-based selectors first (most reliable)
    const roleSelectors = [
      '[data-message-role="assistant"]',
      '[data-role="assistant"]',
      '[aria-label*="assistant" i]',
      '[class*="assistant"]',
      '[class*="ai-message"]',
      '[class*="bot-message"]',
      '[class*="agent-message"]',
    ];

    for (const sel of roleSelectors) {
      const els = this.chatLog.locator(sel);
      const count = await els.count().catch(() => 0);
      if (count > 0) {
        return (await els.last().innerText()).trim();
      }
    }

    // Fallback: grab all text from the chat log, strip suggestion button text
    const full = await this.chatLog.innerText().catch(() => "");
    // Take first 500 chars — enough for language detection, before product cards
    return full.slice(0, 500).trim();
  }
}
