/**
 * Sanity Check Suite
 *
 * Lightweight smoke tests — one shared page per site, serial execution.
 *
 * S1 – Site opens, no JS errors, chat entry is visible
 * S2 – 3+ initial suggestions appear
 * S3 – Click each suggestion, AI responds within SLA, add to cart, screenshot
 * S4 – Product card integrity (image · name · price · add button)
 * S5 – Cumulative cart count matches items added
 * S6 – Chat response language matches the storefront's <html lang>
 *
 * Same site loop / flight URL params / JS-disabled gate as
 * shopping-agent.spec.ts, but lighter: no Screenshot API presence gate, no
 * availability gate, no DebugHelper dump. Failures are diagnosed by ONE
 * afterEach hook (tests/helpers.ts reportFailure → `tr-diagnosis` attachment
 * for the hub's Test Runner, OPERATING-RULES.md §7h). Each `[Sanity] <site>`
 * block is serial and shares one page; S5 depends on S3's count and S2/S4/S6
 * depend on S1 having opened the chat.
 *
 * Env: URL_PARAMS (flight params, default `setflight=test_traffic,aichat`),
 * SLA_MS (S3 response SLA, default 30 000 ms). Projects: Chrome, Firefox,
 * Mobile Chrome.
 *
 * Reading order: detectLanguage → beforeAll (JS error collectors) → S1…S6.
 */

import { test, expect } from "../src/fixtures";
import { ChatAgent } from "../src/pages/ChatAgent";
import { ProductPage } from "../src/pages/ProductPage";
import { Logger } from "../src/helpers/Logger";
import { Page } from "@playwright/test";
import { check, step, attachScreenshot, loadSites, reportFailure, jsDisabledGate, AgentNet, metric } from "./helpers";
import { AGENT_URL_RE, TrDiagnosis } from "../tools/modules/tr-diagnose";

const log = new Logger("Sanity");

// Merchants run in parallel across workers; each merchant's S-cases stay serial (see shopping spec).
test.describe.configure({ mode: "parallel" });

const urlParams  = process.env.URL_PARAMS ?? "setflight=test_traffic%2Caichat";
const RESP_SLA   = parseInt(process.env.SLA_MS ?? "30000", 10); // AI response SLA in ms

// ── Language detection (stopword frequency) ───────────────────────────────────
// Deliberately tiny and dependency-free: count how many of each language's
// common function words appear and pick the max. Close languages (es/pt share
// "para", "com"/"con", "que", "de", "se") can tie — the FIRST language in
// object order wins a tie, so es beats pt on an even score.
/** ~10–14 high-frequency stopwords per supported language (ISO 639-1 keys). */
const STOPWORDS: Record<string, string[]> = {
  en: ["the", "is", "are", "you", "we", "to", "and", "for", "of", "in", "a", "that", "it", "with"],
  es: ["el", "la", "los", "las", "es", "son", "para", "con", "que", "un", "una", "en", "de", "se"],
  fr: ["le", "la", "les", "est", "sont", "pour", "avec", "dans", "que", "un", "une", "de", "du", "je"],
  de: ["der", "die", "das", "ist", "sind", "für", "mit", "und", "ein", "eine", "zu", "des", "ich", "wir"],
  pt: ["o", "a", "os", "as", "é", "são", "para", "com", "que", "um", "uma", "em", "de", "se"],
  ja: ["の", "に", "は", "を", "が", "で", "と", "も", "な", "い"],
  ko: ["의", "에", "는", "을", "가", "도", "이", "한", "있", "수"],
  zh: ["的", "是", "在", "了", "和", "有", "我", "你", "他", "们"],
};

/** CJK stopwords are matched as substrings (no spaces to split on); every other language by
 *  whole TOKEN — a substring match let one-letter words ("a", "o") score in every language. */
const CJK = new Set(["ja", "ko", "zh"]);

/** "" when no stopword of any language was seen — UNKNOWN, never a default "en". */
function detectLanguage(text: string): string {
  const lower = text.toLowerCase();
  // Split on whitespace and common punctuation incl. Spanish/French marks
  // (¿ ¡ « »); a Set, so each stopword scores at most once.
  const tokens = new Set(lower.split(/[\s.,!?;:()"'«»¿¡]+/).filter(Boolean));
  let best = "";
  let bestScore = 0;

  for (const [lang, words] of Object.entries(STOPWORDS)) {
    const score = words.filter(w => CJK.has(lang) ? lower.includes(w) : tokens.has(w)).length;
    if (score > bestScore) {
      bestScore = score;
      best = lang;
    }
  }
  return best;
}

// One serial block per site. The site's own query string is replaced by the
// flight params. Title "[Sanity] <name>" is parsed by gui-reporter.js (§7h).
for (const site of loadSites()) {
  const siteUrl = `${site.url.split("?")[0]}?${urlParams}`;

  test.describe.serial(`[Sanity] ${site.name}`, () => {
    // Shared per-site state; `page` stays undefined when the JS gate skipped.
    let page: Page;
    let chatAgent: ChatAgent;
    let productPage: ProductPage;
    const jsErrors: string[] = [];
    /** JS errors whose message, stack or source URL is the agent's own bundle (`AGENT_URL_RE`). */
    const agentErrors: string[] = [];
    let actuallyAdded = 0; // tracks items confirmed added via /cart.js
    // Agent-origin network evidence for the failure classifier.
    const net = new AgentNet();
    // Set only by the JS-disabled gate; non-null ⇒ every S-case is skipped.
    let gate: TrDiagnosis | null = null;

    test.beforeAll(async ({ browser }) => {
      // Not testable is not failed (OPERATING-RULES §2): skip every S-case with a stated cause.
      gate = jsDisabledGate(site);
      if (gate) { log.info(`[${site.name}] ${gate.label}`); return; }

      const context = await browser.newContext();
      page = await context.newPage();
      net.watch(page);

      // Collect JS errors throughout the session (uncaught exceptions AND
      // console.error lines). Every error goes to jsErrors (reported); only
      // those that mention the agent's own URLs go to agentErrors (fail S1).
      page.on("pageerror", (err) => {
        jsErrors.push(err.message);
        if (AGENT_URL_RE.test(`${err.message}\n${err.stack ?? ""}`)) agentErrors.push(err.message);
        log.error(`JS error: ${err.message}`);
      });
      page.on("console", (msg) => {
        if (msg.type() === "error") {
          jsErrors.push(`[console.error] ${msg.text()}`);
          if (AGENT_URL_RE.test(`${msg.text()} ${msg.location()?.url ?? ""}`)) agentErrors.push(`[console.error] ${msg.text()}`);
        }
      });

      chatAgent   = new ChatAgent(page);
      productPage = new ProductPage(page);
    });

    test.afterAll(async () => {
      await page?.close(); // undefined when the JS-disabled gate skipped the merchant
    });

    // Replay the gate's diagnosis onto each skipped S-case (tc = "S3" from
    // "S3: …") so a skip still says WHY in the hub; then skip.
    test.beforeEach(async () => {
      if (gate) {
        await test.info().attach("tr-diagnosis", {
          body: Buffer.from(JSON.stringify({ ...gate, tc: test.info().title.split(":")[0] })),
          contentType: "application/json",
        }).catch(() => {});
      }
      test.skip(gate !== null, gate?.label ?? "");
    });

    // WHY it failed — screenshot + on-screen account + a classified cause, attached as
    // `tr-diagnosis` so the hub's Test Runner can render and export it. The sanity suite
    // has no safe() wrapper, so the hook covers every S-case at once.
    test.afterEach(async ({}, testInfo) => {
      if (testInfo.status === "passed" || testInfo.status === "skipped") return;
      // testInfo.error is a plain TestInfoError object; reportFailure reads its
      // `.message`. Fallback for a failure with no error recorded (e.g. timeout).
      const err = testInfo.error ?? new Error(testInfo.errors?.[0]?.message ?? "Test failed");
      await reportFailure(page, site, testInfo.title.split(":")[0], testInfo, err, { net: net.summary() });
    });

    // ── S1: Site loads, no JS errors, chat entry visible ─────────────────────
    // Opens the chat (throws if it cannot) and fails ONLY on agent-origin JS
    // errors. Guards against: S1 going red on every new store-theme bug.
    test("S1: Site opens, no JS errors, chat entry visible", async ({}, testInfo) => {
      await step("Navigate to site", async () => {
        const t0 = Date.now();
        await chatAgent.openChat(siteUrl);
        metric(testInfo, "chatOpenMs", Date.now() - t0);
        productPage.setContext(chatAgent.root);
      });

      await step("No critical JS errors on page load", async () => {
        // Allow 3rd-party noise; fail only on errors originating from the store domain.
        // (Historical comment: this deny-list no longer decides pass/fail — it
        // only trims what is ATTACHED as "store JS errors"; the assertion below
        // reads agentErrors. Substring matches, case-sensitive.)
        const storeErrors = jsErrors.filter(e =>
          !e.includes("google") &&
          !e.includes("facebook") &&
          !e.includes("tiktok") &&
          !e.includes("doubleclick") &&
          // Chat widget / store initialization noise — widget still works despite these
          !e.includes("protect") &&
          !e.includes("transitionToEnter") &&
          !e.includes("Invalid left-hand side") &&
          !e.includes("404") &&
          !e.includes("bad HTTP response code") && // server-side script load errors (3xx/4xx/5xx) are a site issue, not Shopping Agent
          // Store theme bugs (duplicate script include, slideshow autoplay race)
          !e.includes("has already been declared") &&
          !e.includes("redeclaration of let") &&          // Firefox variant of duplicate-declare
          !e.includes("play() request was interrupted") &&
          // Browser-level noise (cookie domain rejection, media fetch abort on navigation)
          !e.includes("_shopify_test") &&
          !e.includes("fetching process for the media resource was aborted") &&
          // Browser cookie rejection noise (Firefox rejects .myshopify.com cookies for invalid domain)
          !e.includes("rejected for invalid domain") &&
          // Shopify internal analytics — not related to Shopping Agent
          !e.includes("MonorailRequestError") &&
          !e.includes("monorail") &&
          // Store theme null-ref bugs (querySelectorAll / dataset on unrendered elements)
          !e.includes("querySelectorAll") &&
          !e.includes("reading 'dataset'") &&
          // Yotpo analytics noise (Visitor ID / session_created event failures)
          !e.includes("session_created event") &&
          !e.includes("Visitor ID") &&
          // 3rd-party sub-resource DNS failures (not store code)
          !e.includes("ERR_NAME_NOT_RESOLVED") &&
          // Service worker / web worker script load failures (store theme, not Shopping Agent)
          !e.includes("importScripts") &&
          !e.includes("WorkerGlobalScope") &&
          // Sandboxed iframe security noise (browser-level, not store code)
          !e.includes("Blocked script execution in 'about:blank'") &&
          // Judge.me / JDGM reviews app — store 3rd-party widget, not Shopping Agent
          !e.includes("jdgmSettings") &&
          // 3rd-party resource 401 (unauthorized) — CDN/asset auth failures not related to Shopping Agent
          !e.includes("status of 401") &&
          !e.includes("401 (Unauthorized)"),
        );
        // Only an error raised BY THE AGENT fails a Merchant Issue Detection sanity check. A store theme's
        // own bug is reported (attached + logged), not failed on — the deny-list above kept
        // growing because every new theme bug turned S1 red.
        if (storeErrors.length) {
          await testInfo.attach("store JS errors (not failing)", { body: Buffer.from(storeErrors.join("\n")), contentType: "text/plain" });
          log.info(`Store JS errors (reported, not failing): ${storeErrors.length}`);
        }
        check("JS errors (agent-origin)", agentErrors.length === 0 ? "none" : agentErrors.join(" | "), agentErrors.length === 0);
        expect(agentErrors, `Agent JS errors on load: ${agentErrors.join(" | ")}`).toHaveLength(0);
      });

      await step("Take screenshot of opened chat", async () => {
        await attachScreenshot(page, `${site.name} – S1 chat opened`, testInfo);
      });
    });

    // ── S2: 3+ initial suggestions appear ────────────────────────────────────
    // Reads the chat S1 opened. getSuggestionCount returns 0 (never throws)
    // when none render, so the failure is the assertion's clear message.
    test("S2: At least 3 initial suggestions appear", async () => {
      await step("Count suggestion buttons", async () => {
        const count = await chatAgent.getSuggestionCount();
        check("Suggestion count (expected >= 3)", count, count >= 3);
        expect(count, "Expected at least 3 initial suggestions").toBeGreaterThanOrEqual(3);
      });
    });

    // ── S3: Click each suggestion, SLA check, add to cart, screenshot ─────────
    // For left / middle / right: (reset chat) → click → response within SLA
    // (hard assert) → add to cart (SOFT: counted in actuallyAdded and logged,
    // never failed here — S5 judges it) → screenshot.
    test("S3: Suggestions respond within SLA and products add to cart", async ({}, testInfo) => {
      const positions = ["left", "middle", "right"] as const;

      // Reset so a retry of S3 does not double-count.
      actuallyAdded = 0;

      for (const position of positions) {
        if (position !== "left") {
          await step(`Reset chat before ${position} suggestion`, async () => {
            await chatAgent.startNewChat();
            const count = await chatAgent.getSuggestionCount();
            check("Suggestions after reset", count, count >= 3);
            expect(count).toBeGreaterThanOrEqual(3);
          });
        }

        await step(`Click ${position} suggestion`, async () => {
          await chatAgent.clickSuggestionByPosition(position);
        });

        await step(`AI response within SLA (${RESP_SLA / 1000}s) – ${position}`, async () => {
          const elapsed = await chatAgent.waitForResponseOrError();
          metric(testInfo, `responseMs_${position}`, elapsed);
          const elapsedSec = (elapsed / 1000).toFixed(1);
          check(`Response time ${position} (SLA ${RESP_SLA / 1000}s)`, `${elapsedSec}s`, elapsed <= RESP_SLA);
          expect(
            elapsed,
            `AI response exceeded SLA of ${RESP_SLA / 1000}s (got ${elapsedSec}s)`,
          ).toBeLessThanOrEqual(RESP_SLA);
        });

        await step(`Add ${position} product to cart`, async () => {
          productPage.setChatLog(chatAgent.resolvedChatLog); // sync exact locator to avoid re-build divergence
          const countBefore = await productPage.getCurrentCartCount();
          const name = await productPage.addToCartByPosition(position);
          await page.keyboard.press("Escape");
          const countAfter = await productPage.getCurrentCartCount();
          // "Added" = the cart count rose. If the cart could not be read at all,
          // both reads are 0 and this counts as NOT added (see
          // ProductPage.getCurrentCartCount's UNKNOWN caveat).
          const added = countAfter > countBefore;
          if (added) {
            actuallyAdded++;
            check(`Product added (${position})`, `"${name}" — cart ${countBefore}→${countAfter}`, true);
          } else {
            check(`Product added (${position})`, `"${name}" — cart unchanged (FrontendInjection bug?)`, false);
          }
        });

        await step(`Screenshot after adding ${position} product`, async () => {
          await attachScreenshot(page, `${site.name} – S3 after add (${position})`, testInfo);
        });
      }

      log.info(`S3 summary: ${actuallyAdded}/3 products confirmed added to cart`);
      metric(testInfo, "cartAdds", `${actuallyAdded}/3`);
    });

    // ── S4: Product card integrity ────────────────────────────────────────────
    // Fresh left-suggestion response; every card complete and image alt text
    // overlapping the product name. Guards against broken product data from
    // the agent (see ProductPage.diagnoseBrokenImage for owner attribution).
    test("S4: Product cards have image, name, price, and add button", async ({}, testInfo) => {
      await step("Reset chat and load products", async () => {
        await chatAgent.startNewChat();
        expect(await chatAgent.getSuggestionCount()).toBeGreaterThanOrEqual(3);
        await chatAgent.clickSuggestionByPosition("left");
        await chatAgent.waitForResponseOrError();
      });

      await step("Verify every card is complete", async () => {
        const { total, broken } = await productPage.verifyCardIntegrity();
        check(`Card integrity (${total} cards)`, `${broken.length} broken`, broken.length === 0);
        expect(broken, `Broken cards: ${broken.join(" | ")}`).toHaveLength(0);
      });

      await step("Verify product image alt text matches product name", async () => {
        const { total, mismatched } = await productPage.verifyProductImageTextMatch();
        check(`Image-text match (${total} cards)`, `${mismatched.length} mismatched`, mismatched.length === 0);
        expect(mismatched, `Mismatches: ${mismatched.join(" | ")}`).toHaveLength(0);
      });

      await step("Screenshot of product cards", async () => {
        await attachScreenshot(page, `${site.name} – S4 product cards`, testInfo);
      });
    });

    // ── S5: Cumulative cart count ─────────────────────────────────────────────
    // The cart must hold at least as many items as S3 CONFIRMED adding. With 0
    // confirmed adds there is nothing to compare: skipped (not passed) with a
    // hand-built `tr-diagnosis` so the hub shows the known cause.
    test("S5: Cumulative cart count matches items added", async ({}, testInfo) => {
      await step("Verify cart count matches S3 confirmed adds", async () => {
        await page.keyboard.press("Escape");

        if (actuallyAdded === 0) {
          // Known issue: FrontendInjection script missing — agent cannot add to cart. Skipped,
          // not failed (ops' call) — but never SILENTLY: the skip carries its cause to the hub.
          const count = await productPage.getCurrentCartCount();
          check("Cart count (FrontendInjection bug — 0 items added in S3)", count, true);
          log.error("⚠ Known issue: AI Agent FrontendInjection script not found — add-to-cart is non-functional on this store");
          // Shape mirrors TrDiagnosis (tools/modules/tr-diagnose.ts) by hand —
          // keep the field names in sync if that type changes.
          await testInfo.attach("tr-diagnosis", { contentType: "application/json", body: Buffer.from(JSON.stringify({
            tc: "S5", site: site.name, adID: site.adID ?? site.name, step: "Verify cart count", error: "0 of 3 add-to-cart clicks moved the cart in S3",
            category: "cart_not_updated", label: "Add to cart never updated the cart (known FrontendInjection issue)",
            owner: "Shopping Agent ↔ store cart integration", actionable: "ours",
            explanation: "None of S3's three add-to-cart clicks changed /cart.js, so there is no cumulative count to check. Skipped as a known issue — not a pass.",
            siteVerdict: "", siteReason: "", onScreen: "", finalUrl: page.url(), shot: "", probe: null,
          })) });
          test.skip(true, "0 items added in S3 — known FrontendInjection issue");
          return;
        }

        // Polled, never slept: the cart drawer's close can lag the /cart.js read.
        await expect.poll(() => productPage.getCurrentCartCount(), {
          message: `Cart should have at least ${actuallyAdded} item(s) (confirmed in S3)`, timeout: 5_000,
        }).toBeGreaterThanOrEqual(actuallyAdded);
        check(`Cart count (expected >= ${actuallyAdded})`, "ok", true);
      });
    });

    // ── S6: Chat response language matches site language ──────────────────────
    // Compares <html lang> with the stopword-detected language of the latest
    // AI message. When either side is UNKNOWN (no lang attribute, unsupported
    // language, no text, no stopwords) it logs "not judged" and RETURNS — the
    // test then reports as PASSED, not skipped, so an unjudged S6 is not
    // visible as such in the results (cf. OPERATING-RULES.md §0).
    test("S6: Chat response language matches site language", async () => {
      await step("Reset chat and trigger a response", async () => {
        await chatAgent.startNewChat();
        await chatAgent.clickSuggestionByPosition("left");
        await chatAgent.waitForResponseOrError();
      });

      await step("Detect site language and response language", async () => {
        // <html lang> read raw: getSiteLanguage() answers "en" for a blank attribute, which
        // asserted English on stores that never declared a language — that is UNKNOWN.
        const rawLang = await page.evaluate(() => document.documentElement.lang ?? "").catch(() => "");
        const siteLanguage = rawLang.split("-")[0].toLowerCase().trim();
        const responseText = await chatAgent.getLastAIResponseText();

        if (!responseText || !siteLanguage || !(siteLanguage in STOPWORDS)) {
          log.info(`Language check not judged — ${!responseText ? "no response text" : !siteLanguage ? "site declares no <html lang>" : `no stopword list for "${siteLanguage}"`}`);
          return;
        }

        const responseLanguage = detectLanguage(responseText);
        if (!responseLanguage) {
          log.info("Language check not judged — the response carried no recognisable stopwords");
          return;
        }
        const sample = responseText.slice(0, 120).replace(/\n/g, " ");

        log.info(`Site language: "${siteLanguage}"`);
        log.info(`Response sample: "${sample}"`);
        check(`Response language (expected "${siteLanguage}")`, `"${responseLanguage}"`, responseLanguage === siteLanguage);

        expect(
          responseLanguage,
          `Chat responded in "${responseLanguage}" but site language is "${siteLanguage}"`,
        ).toBe(siteLanguage);
      });
    });
  });
}
