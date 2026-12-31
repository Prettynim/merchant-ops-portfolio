/**
 * tests/site-verdict-browser.spec.ts
 *
 * Browser-backed tests for the three behaviours added on 2026-08-13:
 *   1. consent / region / age interstitials are ACCEPTED so the storefront is visible
 *   2. a page that paints late is waited for, not judged blank
 *   3. every non-ACCESSIBLE verdict produces a screenshot + a description
 *
 * Fixtures are served via `page.setContent`, so these are hermetic — no network.
 *
 * Module under test: tools/modules/site-verdict.ts — THE store classifier
 * (OPERATING-RULES.md §7) shared by the hub's 🔍 Accessibility tool and the
 * MCP index run's storefront probe (§7d). Rules pinned here:
 *   §7A "text never outvotes structure" — a page with visible commerce
 *       markup is ACCESSIBLE whatever its copy says;
 *   §7  interstitials are accept-and-continue only (NEVER_CLICK_RE blocks
 *       decline / reject / leave / opt out);
 *   §7  a bot challenge / empty render is REVIEW, never INACCESSIBLE;
 *   §6  `page.evaluate()` takes no timeout → every in-page call is bounded
 *       by `withDeadline`.
 * Runs in the "unit-browser" project (playwright.config.ts): real Chromium,
 * no network, no retries.
 *
 * Fixture note: STORE_HTML is the minimal "live storefront" — Shopify section
 * ids, a /cart link and /products + /collections links are exactly the
 * structural signals site-verdict counts as commerce.
 */

import { test, expect } from "@playwright/test";
import * as fs   from "fs";
import * as os   from "os";
import * as path from "path";
import {
  dismissInterstitials, waitForContent, waitOutChallenge, collectEvidence, classifyRendered,
  captureShot, readVisible, describePage, withDeadline, EMPTY_STRUCTURE,
} from "../tools/modules/site-verdict";

/** A real storefront body, hidden behind whatever overlay the test adds. */
const STORE_HTML = `
  <div id="shopify-section-header"><a href="/cart">Cart</a></div>
  <div id="shopify-section-featured">
    <a href="/products/ring">Silver Ring</a>
    <a href="/products/chain">Chain</a>
    <a href="/collections/new">New in</a>
  </div>
  <p>Handmade jewellery, shipped worldwide. Free returns within 30 days on every order.</p>
`;

// Overlays that hide a live store must be ACCEPTED (and only accepted) before
// classifying — otherwise a live store is judged by its banner.
test.describe("dismissInterstitials — accept and continue", () => {
  // Full-screen consent banner with Accept + Reject: Accept is clicked and the
  // banner is gone. Guards: a cookie wall being read as the page itself.
  test("a cookie banner covering the store is accepted", async ({ page }) => {
    await page.setContent(`
      <body>
        <div id="cookie-banner" style="position:fixed;inset:0;background:#fff;z-index:9">
          <p>We use cookies to improve your experience.</p>
          <button onclick="document.getElementById('cookie-banner').remove()">Accept All</button>
          <button>Reject</button>
        </div>
        <main>${STORE_HTML}</main>
      </body>`);

    const r = await dismissInterstitials(page);
    expect(r.accepted.join(" ")).toContain("consent");
    await expect(page.locator("#cookie-banner")).toHaveCount(0);
  });

  test("a non-US region gate that replaces the store is accepted, and the store returns", async ({ page }) => {
    // The real failure mode: the gate is the only thing rendered and its own copy
    // reads as pre-launch. Judged without accepting it, a live store is condemned.
    await page.setContent(`
      <body>
        <div role="dialog" class="region-modal">
          <h2>Opening soon in your country</h2>
          <p>You appear to be outside the United States.</p>
          <button onclick="
            document.querySelector('.region-modal').remove();
            document.querySelector('main').style.display='block';
          ">Continue</button>
        </div>
        <main style="display:none">${STORE_HTML}</main>
      </body>`);

    // Before accepting, nothing of the storefront is rendered — the evidence flags it.
    const before = await collectEvidence(page, 200);
    expect(before.structure.visibleCommerce).toBe(0);
    expect(classifyRendered(before).evidence).toContain("none of it visible");

    const r = await dismissInterstitials(page);
    expect(r.accepted.join(" ")).toContain("region");

    // After accepting — which is what every caller does before classifying — the
    // storefront is genuinely on screen.
    const after = await collectEvidence(page, 200);
    expect(after.structure.visibleCommerce).toBeGreaterThan(0);
    const cls = classifyRendered(after);
    expect(cls.verdict).toBe("ACCESSIBLE");
    expect(cls.evidence).not.toContain("none of it visible");
  });

  // Age-verification dialog ("I am over 18") is accepted like consent.
  test("an age gate is accepted", async ({ page }) => {
    await page.setContent(`
      <body>
        <div role="dialog" class="age-gate" style="position:fixed;inset:0;background:#fff">
          <h2>Are you over 18?</h2>
          <button onclick="document.querySelector('.age-gate').remove()">I am over 18</button>
        </div>
        <main>${STORE_HTML}</main>
      </body>`);

    const r = await dismissInterstitials(page);
    expect(r.accepted.join(" ")).toContain("age");
    await expect(page.locator(".age-gate")).toHaveCount(0);
  });

  // Banner offering ONLY negative choices: nothing may be clicked (each button
  // would set window.__clicked). Guards the NEVER_CLICK_RE deny-list.
  test("never clicks Decline / Reject / Leave", async ({ page }) => {
    await page.setContent(`
      <body>
        <div id="banner" style="position:fixed;inset:0;background:#fff">
          <button onclick="window.__clicked='decline'">Decline</button>
          <button onclick="window.__clicked='reject'">Reject All</button>
          <button onclick="window.__clicked='leave'">Leave site</button>
          <button onclick="window.__clicked='optout'">Opt out</button>
        </div>
        <main>${STORE_HTML}</main>
      </body>`);

    await dismissInterstitials(page);
    expect(await page.evaluate(() => (window as unknown as { __clicked?: string }).__clicked)).toBeUndefined();
  });

  // No interstitial at all: "Add to cart" / "Checkout" must not be mistaken
  // for an accept button (a scan must never mutate a merchant's cart).
  test("does not click ordinary storefront buttons", async ({ page }) => {
    await page.setContent(`
      <body>
        <main>
          ${STORE_HTML}
          <button onclick="window.__clicked='atc'">Add to cart</button>
          <button onclick="window.__clicked='checkout'">Checkout</button>
        </main>
      </body>`);

    await dismissInterstitials(page);
    expect(await page.evaluate(() => (window as unknown as { __clicked?: string }).__clicked)).toBeUndefined();
  });
});

// Slow themes paint after DOMContentLoaded; an early read would see a blank
// page. waitForContent polls for real content within a budget.
test.describe("waitForContent — a late-painting page is waited for", () => {
  // Store markup injected 2.5 s after load: REVIEW if judged at once,
  // ACCESSIBLE after waiting. Guards against "blank" verdicts on slow stores.
  test("content injected after load is picked up, not judged blank", async ({ page }) => {
    await page.setContent(`
      <body>
        <script>
          setTimeout(() => {
            document.body.insertAdjacentHTML("beforeend", ${JSON.stringify(STORE_HTML)});
          }, 2500);
        </script>
      </body>`);

    // Judged immediately, this page is empty → REVIEW.
    expect(classifyRendered(await collectEvidence(page, 200)).verdict).toBe("REVIEW");

    const wait = await waitForContent(page, 30_000);
    expect(wait.painted).toBe(true);
    expect(classifyRendered(await collectEvidence(page, 200)).verdict).toBe("ACCESSIBLE");
  });

  // Empty body with a 3 s budget: painted=false, and it really waited (≥ 2 s)
  // rather than giving up immediately.
  test("a page that never paints reports painted=false within budget", async ({ page }) => {
    await page.setContent("<body></body>");
    const wait = await waitForContent(page, 3_000);
    expect(wait.painted).toBe(false);
    expect(wait.waitedMs).toBeGreaterThanOrEqual(2_000);
  });
});

// §7: a bot challenge is REVIEW, never INACCESSIBLE — and often clears itself.
test.describe("waitOutChallenge — a CDN interstitial is waited out, not condemned", () => {
  // "Just a moment..." page (HTTP 429 passed as the status) replaced by the
  // store after 3 s: REVIEW at first, ACCESSIBLE once cleared.
  test("a challenge that clears itself is picked up", async ({ page }) => {
    // Shopify/Cloudflare replace the interstitial once their JS check passes.
    await page.setContent(`
      <body>
        <div id="cf"><h1>Just a moment...</h1><p>Verifying your connection...</p></div>
        <script>
          setTimeout(() => {
            document.getElementById("cf").remove();
            document.body.insertAdjacentHTML("beforeend", ${JSON.stringify(STORE_HTML)});
          }, 3000);
        </script>
      </body>`);

    // Judged immediately, this is a bot challenge → REVIEW, not a store verdict.
    expect(classifyRendered(await collectEvidence(page, 429)).verdict).toBe("REVIEW");

    const ch = await waitOutChallenge(page, 30_000);
    expect(ch.cleared).toBe(true);
    expect(classifyRendered(await collectEvidence(page, 200)).verdict).toBe("ACCESSIBLE");
  });

  // A challenge that never clears stays REVIEW — guards against "could not
  // verify" being rounded down to INACCESSIBLE.
  test("a challenge that never clears reports cleared=false", async ({ page }) => {
    await page.setContent(`<body><h1>Just a moment...</h1></body>`);
    const ch = await waitOutChallenge(page, 3_000);
    expect(ch.cleared).toBe(false);
    // Still REVIEW — an unverifiable page is never called inaccessible.
    expect(classifyRendered(await collectEvidence(page, 429)).verdict).toBe("REVIEW");
  });
});

test.describe("a wedged page cannot hang the scan", () => {
  /**
   * `page.evaluate()` / `page.title()` take no timeout in Playwright. On a page whose
   * main thread is blocked they never resolve, so one bad store used to hang its
   * worker forever — `runConcurrent` never settled and the run latch stayed on until
   * the hub was restarted. Every in-page call is now bounded.
   */
  test("collectEvidence returns even when the main thread is blocked", async ({ page }) => {
    await page.setContent(`<body><h1>Busy</h1></body>`);
    // Block the main thread hard, without awaiting it — evaluate can never respond.
    page.evaluate(() => { const end = Date.now() + 60_000; while (Date.now() < end) { /* spin */ } })
        .catch(() => { /* abandoned by design */ });

    const t0 = Date.now();
    const ev = await collectEvidence(page, 200);
    const elapsed = Date.now() - t0;

    // Bounded by EVAL_TIMEOUT_MS per call, not by the 60s spin.
    expect(elapsed).toBeLessThan(55_000);
    expect(ev.structure).toEqual(EMPTY_STRUCTURE);
    // And it still yields a usable verdict rather than hanging.
    expect(["REVIEW", "INACCESSIBLE", "ACCESSIBLE"]).toContain(classifyRendered(ev).verdict);
  });

  // Pure helper check (no page): a never-settling promise and a rejecting one
  // both resolve to the fallback.
  test("withDeadline resolves with the fallback and does not throw", async () => {
    const never = new Promise<string>(() => { /* never settles */ });
    const t0 = Date.now();
    await expect(withDeadline(never, 300, "fallback")).resolves.toBe("fallback");
    expect(Date.now() - t0).toBeLessThan(5_000);

    // A rejecting promise also yields the fallback rather than propagating.
    await expect(withDeadline(Promise.reject(new Error("boom")), 1_000, "fallback")).resolves.toBe("fallback");
  });
});

// Every non-ACCESSIBLE verdict must carry evidence a human can check.
test.describe("receipts for negative verdicts", () => {
  // A genuine pre-launch page — NO commerce structure, only "Opening Soon"
  // copy — so here text may decide (§7A only forbids text outvoting
  // structure): INACCESSIBLE, a real PNG on disk (magic bytes "PNG"), and a
  // description quoting what was visible plus the structure counts.
  test("captureShot writes a PNG and describePage says what was on screen", async ({ page }) => {
    await page.setContent(`
      <body>
        <h1>Opening Soon</h1>
        <p>This store will be coming soon. Notify me when we launch.</p>
        <button>Notify me</button>
      </body>`);

    const ev  = await collectEvidence(page, 200);
    const cls = classifyRendered(ev);
    expect(cls.verdict).toBe("INACCESSIBLE");

    const dir  = fs.mkdtempSync(path.join(os.tmpdir(), "ba-shot-"));
    const file = await captureShot(page, dir, "example.com");
    expect(file).toBeTruthy();
    expect(fs.existsSync(file)).toBe(true);
    // A real PNG, not an empty file.
    expect(fs.statSync(file).size).toBeGreaterThan(500);
    expect(fs.readFileSync(file).subarray(1, 4).toString()).toBe("PNG");

    const observed = describePage(ev, await readVisible(page));
    expect(observed).toContain("Opening Soon");
    expect(observed).toContain("Notify me");
    expect(observed).toContain("structure(");

    fs.rmSync(dir, { recursive: true, force: true });
  });
});
