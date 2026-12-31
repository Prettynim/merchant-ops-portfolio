/**
 * tools/modules/site-verdict.ts
 *
 * Single source of truth for "is this merchant storefront reachable?".
 *
 * Written after a false-positive audit (2026-08-12) of the Blocked-on-Safety scan,
 * where 14 of 15 sampled merchants were reported inaccessible but were verified live:
 *
 *   1. "Coming soon — not yet launched"  ← the body regex matched `be the first to know`,
 *      which is the DEFAULT SHOPIFY DAWN newsletter footer copy ("Be the first to know
 *      about new collections and exclusive offers."). Every Dawn-based live store hit it.
 *      Verified live with 24–101 product links, a cart, and 10–28 Shopify sections.
 *   2. "DNS resolution failed"           ← the input was an adID SLUG (`vehillanos-com-co`),
 *      never de-slugged to a hostname. `vehillanos.com.co` resolves and returns HTTP 200.
 *   3. "HTTP 500" / "Password protected" ← terminal PHASE-1 verdicts from a bare Node
 *      request. Shopify bot-throttles that client (every sampled host answers 429
 *      "Verifying your connection..." to plain HTTP), yet a real browser gets HTTP 200
 *      and a full storefront.
 *
 * Two rules follow from that, and this module enforces both:
 *
 *   A. TEXT NEVER OUTVOTES STRUCTURE. A page carrying products / a cart / Shopify
 *      sections is a live storefront no matter what marketing copy it contains.
 *      Barriers are detected structurally (password form, `/password` URL,
 *      `template-password` body class), not by phrase-matching.
 *   B. ONLY A BROWSER CAN CONDEMN A SITE. Phase 1 (bare HTTP) is a pre-filter that
 *      may only report a hint; the sole terminal phase-1 verdict is a hard network
 *      failure on every candidate hostname.
 *
 * These are OPERATING-RULES.md §7A/§7B. Also banned as barrier signals (§7): `be the first
 * to know`, `coming soon` in RAW HTML, `store.*is.*private`. A bot challenge, a browser 5xx
 * or an empty render ⇒ REVIEW, never INACCESSIBLE. Interstitials are accept-and-continue
 * only (NEVER_CLICK_RE).
 *
 * Who calls it: every scanner delegates here — accessibility.ts (🔍 Accessibility tab and
 * probeStorefronts(), which the MCP index run uses to CONFIRM a dead store before
 * recommending Store Unavailable, §7d), tr-diagnose.ts (Test Runner gate checks),
 * tools/verify-access-fix.ts (regression replay). No routes, no SSE — pure library.
 *
 * Main exports: candidateHosts / resolveHost (adID → hostname) · preFilter (phase 1, hint
 * only) · dismissInterstitials · waitForContent · waitOutChallenge · collectEvidence ·
 * classifyRendered (THE verdict) · readVisible / describePage / captureShot (receipts).
 *
 * Reading order: Verdict types → classifyRendered (near the bottom) → collectEvidence /
 * probe → the waiting helpers → preFilter → candidateHosts.
 */

import * as dns from "dns";
import { URL as NodeURL } from "url";

// ── Tunables (env-overridable) ────────────────────────────────────────────────

/** Bare-HTTP pre-filter budget. Phase 1 is advisory, so it stays short. */
export const HTTP_TIMEOUT_MS = Number(process.env.SITE_HTTP_TIMEOUT_MS ?? 30_000);
/** Browser navigation budget — this is the authoritative check, so it is generous. */
export const NAV_TIMEOUT_MS  = Number(process.env.SITE_NAV_TIMEOUT_MS  ?? 120_000);
/** Budget for the single retry after a timeout or an unresolved bot challenge. */
export const NAV_RETRY_MS    = Number(process.env.SITE_NAV_RETRY_MS    ?? 60_000);
/** Pause before re-loading a page that answered with a bot/CDN challenge. */
export const CHALLENGE_WAIT_MS = Number(process.env.SITE_CHALLENGE_WAIT_MS ?? 8_000);
/**
 * How long to keep waiting for a page that rendered nothing yet. `domcontentloaded`
 * fires before a JS storefront paints, and an empty body is exactly what makes a live
 * store look dead — so a blank page earns the full budget before we judge it.
 */
export const CONTENT_WAIT_MS = Number(process.env.SITE_CONTENT_WAIT_MS ?? 120_000);
/** Minimum rendered characters that count as "this page painted something". */
export const CONTENT_MIN_CHARS = Number(process.env.SITE_CONTENT_MIN_CHARS ?? 40);
/**
 * Hard ceiling for ONE site, end to end. `page.evaluate()` and `page.title()` accept
 * no timeout in Playwright: on a page whose main thread is wedged (busy JS, an
 * infinite loop) they never resolve, so a single bad store used to hang its worker
 * forever — `Promise.all` never settled and the whole scan stalled with the run latch
 * stuck on. Nothing may outlive this budget.
 */
export const SITE_BUDGET_MS = Number(process.env.SITE_BUDGET_MS ?? 300_000);
/** Ceiling for a single in-page call (evaluate / title). */
export const EVAL_TIMEOUT_MS = Number(process.env.SITE_EVAL_TIMEOUT_MS ?? 15_000);

/**
 * Races a promise against a deadline. Playwright's in-page calls cannot be cancelled,
 * so the abandoned promise keeps running — it is left unhandled deliberately, and the
 * page/context is closed by the caller's `finally`, which tears it down.
 */
export function withDeadline<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>(resolve => {
    let settled = false;
    const timer = setTimeout(() => { if (!settled) { settled = true; resolve(fallback); } }, ms);
    p.then(
      v => { if (!settled) { settled = true; clearTimeout(timer); resolve(v); } },
      () => { if (!settled) { settled = true; clearTimeout(timer); resolve(fallback); } },
    );
  });
}

// ── Verdict ───────────────────────────────────────────────────────────────────

/**
 * The three verdicts. REVIEW is a real answer ("a human must look"), never rounded to
 * either side (§7). Only a browser render may produce INACCESSIBLE, apart from DNS.
 */
export type Verdict = "ACCESSIBLE" | "INACCESSIBLE" | "REVIEW";

/** A verdict plus its human reason and the evidence string carried into exports. */
export interface VerdictResult {
  verdict: Verdict;
  /** Human-readable barrier. Empty when ACCESSIBLE with nothing worth noting. */
  reason:  string;
  /** Why the classifier decided that — carried into exports so a verdict is auditable. */
  evidence: string;
}

// ── adID slug → hostname ──────────────────────────────────────────────────────

/**
 * Non-myshopify adIDs are stored dot-slugged: `vehillanos-com-co` is really
 * `vehillanos.com.co`. Feeding the slug to DNS reports a live store as dead.
 *
 * We cannot know where the dots go, so we generate candidates and let DNS decide.
 * Only a candidate that actually resolves is ever used.
 */
// Slug segments that may be a TLD/second-level label when turned back into dots.
// ("co1" looks like a typo but is harmless — it only adds a candidate that will not resolve.)
const TLD_SEGMENTS = new Set([
  "com","net","org","co","io","shop","store","app","biz","info","online","site","xyz",
  "de","fr","es","it","nl","pl","pt","se","no","dk","fi","ch","at","be","cz","sk","hu",
  "ro","gr","tr","ru","ua","ie","is","lt","lv","ee","bg","hr","si","rs",
  "uk","ca","au","nz","za","in","jp","kr","cn","tw","hk","sg","my","th","vn","ph","id",
  "mx","br","ar","cl","pe","co1","uy","ve","ec","cr","pa","do","gt",
  "ae","sa","il","eg","ma","ng","ke","pk","bd","lk","np",
]);

/** Ordered hostname candidates for a raw adID / domain input (most likely first). */
export function candidateHosts(input: string): string[] {
  const raw = String(input ?? "").trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/.*$/, "")
    .toLowerCase();
  if (!raw) return [];

  const out = [raw];
  // Already a hostname (has a dot) — nothing to de-slug.
  if (raw.includes(".")) return out;

  const parts = raw.split("-").filter(Boolean);
  if (parts.length < 2) return out;

  // Convert the trailing 1..3 segments to dots when they look like a TLD chain,
  // longest chain first (`a-com-co` → `a.com.co` before `a-com.co`).
  for (let k = Math.min(3, parts.length - 1); k >= 1; k--) {
    const tail = parts.slice(parts.length - k);
    if (!tail.every(seg => TLD_SEGMENTS.has(seg))) continue;
    const host = parts.slice(0, parts.length - k).join("-") + "." + tail.join(".");
    if (!out.includes(host)) out.push(host);
  }
  // Last resort: every hyphen becomes a dot.
  const full = parts.join(".");
  if (!out.includes(full)) out.push(full);
  return out;
}

/** True when the OS resolver finds any address for `host` (any lookup error ⇒ false). */
/** DNS answers within DNS_TIMEOUT_MS or the host counts as NOT resolved for this candidate (2026-12-19: an unbounded
 *  lookup could hold a storefront-check worker forever). A slow DNS never makes a store "dead" on its own: resolveHost
 *  only calls a store dead when EVERY candidate fails, and a timeout is logged by the caller as a timeout. */
export const DNS_TIMEOUT_MS = Number(process.env.SITE_DNS_TIMEOUT_MS ?? 15_000);
type Lookup = "yes" | "no" | "timeout";
function resolves(host: string, lookup: typeof dns.lookup = dns.lookup, ms = DNS_TIMEOUT_MS): Promise<Lookup> {
  return new Promise(res => {
    let settled = false;
    const t = setTimeout(() => { if (!settled) { settled = true; res("timeout"); } }, ms);
    lookup(host, (err: unknown) => { if (!settled) { settled = true; clearTimeout(t); res(err ? "no" : "yes"); } });
  });
}

/**
 * First candidate hostname that resolves in DNS, or `null` when none do
 * (only then is "domain does not exist" a truthful verdict).
 */
export async function resolveHost(input: string, lookup: typeof dns.lookup = dns.lookup, ms = DNS_TIMEOUT_MS): Promise<string | null> {
  let timedOut = "";
  for (const host of candidateHosts(input)) {
    const r = await resolves(host, lookup, ms);
    if (r === "yes") return host;
    if (r === "timeout" && !timedOut) timedOut = host;
  }
  // A DNS that did not ANSWER is not a domain that does not exist (§7B): hand the first timed-out candidate to the
  // browser, which decides. Only every candidate answering "no such host" is null (dead).
  return timedOut || null;
}

// ── Signals ───────────────────────────────────────────────────────────────────

/**
 * Bot / CDN interstitial. NOT a store barrier — a real shopper passes it — so it
 * resolves to REVIEW after a retry, never to INACCESSIBLE.
 * `verifying your connection` is Shopify's own 429 challenge page.
 */
export const BOT_CHALLENGE_RE =
  /just a moment|checking your browser|verifying your connection|verify you are human|attention required|ddos protection|cf-browser-verification|enable javascript and cookies/i;

/**
 * Pre-launch wording. Deliberately narrow: it must describe the STORE's own launch.
 * `be the first to know` alone is banned — it is Dawn's newsletter copy and was the
 * single largest source of false positives in the 2026-08-12 audit.
 */
export const COMING_SOON_HEADING_RE = /\b(coming soon|launching soon|opening soon)\b/i;
export const COMING_SOON_BODY_RE =
  /this store will be coming soon|be the first to know about our launch|notify me when we launch|we(?:'re| are) (?:launching|opening) soon|(?:store|site|shop) (?:is )?(?:launching|opening) soon/i;

/** Shopify system copy for a disabled/closed store. */
export const STORE_CLOSED_RE =
  /this store is (?:currently )?unavailable|this shop is currently unavailable|this store is closed|store is temporarily closed/i;

/** Hosting/parking copy for a domain that no longer points at a store. */
export const DOMAIN_DEAD_RE =
  /this domain is no longer|we couldn.t find this store|sorry, this shop is currently unavailable/i;

// ── Rendered-page evidence ────────────────────────────────────────────────────

/**
 * Counts of commerce STRUCTURE found in the DOM — the evidence that outvotes any text (§7A).
 * Produced by probe() inside the page.
 */
export interface StorefrontStructure {
  productLinks:    number;
  collectionLinks: number;
  cartRefs:        number;
  shopifySections: number;
  /** WooCommerce/WordPress commerce markers — a third of the population is not Shopify. */
  wooMarkers:      number;
  passwordForms:   number;
  bodyClass:       string;
  /**
   * Commerce elements that are actually rendered (non-zero client rects).
   * Diagnostic only — it deliberately does NOT gate the live-storefront override,
   * because lazy/zero-size markup would undercount and re-create false negatives.
   * A large gap vs `productLinks` means the storefront is behind an overlay; the
   * callers dismiss interstitials before classifying, so that gap should be rare.
   */
  visibleCommerce: number;
}

/** Everything classifyRendered() reads about one rendered page. */
export interface PageEvidence {
  httpStatus: number;
  finalUrl:   string;
  title:      string;
  h1:         string;
  bodyText:   string;
  structure:  StorefrontStructure;
}

/** All-zero structure — used when the in-page probe could not run (deadline / closed page). */
export const EMPTY_STRUCTURE: StorefrontStructure = {
  productLinks: 0, collectionLinks: 0, cartRefs: 0,
  shopifySections: 0, wooMarkers: 0, passwordForms: 0, bodyClass: "",
  visibleCommerce: 0,
};

/**
 * Runs in the page. Kept dependency-free so every caller can reuse it verbatim.
 * Covers Shopify AND WooCommerce — the three de-slugged merchants in the audit
 * (`vehillanos.com.co`, `artesagrado.com.mx`, `handmadebyblueberry.pl`) are all
 * live WooCommerce stores that score zero on Shopify-only selectors.
 */
function probe(): StorefrontStructure {
  const n = (sel: string) => document.querySelectorAll(sel).length;
  const COMMERCE = 'a[href*="/products/"],a[href*="/product/"],a[href*="add-to-cart"],a[href*="/cart"]';
  return {
    // Rendered (non-zero rect) commerce elements — diagnostic, see the type doc.
    visibleCommerce: Array.from(document.querySelectorAll(COMMERCE))
      .filter(e => e.getClientRects().length > 0).length,
    // Shopify /products/ · WooCommerce /product/ and ?add-to-cart=
    productLinks:    n('a[href*="/products/"],a[href*="/product/"],a[href*="add-to-cart"]'),
    // Shopify /collections/ · WooCommerce /product-category/ and /shop/
    collectionLinks: n('a[href*="/collections/"],a[href*="/product-category/"],a[href*="/shop/"]'),
    // `[class~="cart"]` = an element whose class list contains exactly the word "cart".
    cartRefs:        n('a[href*="/cart"],form[action*="/cart"],.woocommerce-cart,[class~="cart"]'),
    shopifySections: n('[id^="shopify-section"]'),
    wooMarkers:      n('.woocommerce,[class*="woocommerce-"],[class*="wc-block"]'),
    passwordForms:   n('form[action="/password"],form[action$="/password"]'),
    bodyClass:       document.body ? document.body.className : "",
  };
}

/** Minimal Playwright surface — avoids a hard type dependency on the caller's import. */
export interface ProbablyPage {
  url(): string;
  title(): Promise<string>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  evaluate(fn: any, arg?: any): Promise<any>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  locator(sel: string): any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  waitForFunction?(fn: any, arg?: any, opts?: any): Promise<any>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  waitForLoadState?(state?: any, opts?: any): Promise<void>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  screenshot?(opts?: any): Promise<Buffer>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  getByRole?(role: any, opts?: any): any;
}

// ── Interstitials: consent / region / age gates ───────────────────────────────

/**
 * Overlays that must be accepted before the page can be judged. A GDPR banner or a
 * "you appear to be outside the US" region modal covers the storefront, blanks the
 * readable body text, and makes a live store look empty or pre-launch.
 *
 * These are ACCEPT-and-continue only. Nothing here declines, rejects, or leaves the
 * site — a wrong click there would itself manufacture a false barrier.
 */
const ACCEPT_PATTERNS: Array<{ label: string; re: RegExp; modalOnly: boolean }> = [
  // Cookie / privacy consent — usually a page-level banner, not a dialog.
  { label: "consent",  re: /^\s*(accept all|accept all cookies|accept cookies|accept|allow all|allow cookies|i agree|agree|got it|understood|ok|okay)\s*!?\s*$/i, modalOnly: false },
  // Region / country / currency / language switchers — "accept and continue".
  { label: "region",   re: /^\s*(continue|continue shopping|continue to site|continue anyway|shop in .{0,30}|go to .{0,30}|stay on .{0,30}|yes,? .{0,30}|confirm|enter site|enter store|select)\s*$/i, modalOnly: true },
  // Region switchers that render page-level with unambiguous wording.
  { label: "region",   re: /^\s*(shop in [a-z ]{2,25}|continue to (the )?[a-z ]{2,25} (site|store)|stay on (the )?[a-z ]{2,25} (site|store))\s*$/i, modalOnly: false },
  // Age gates.
  { label: "age",      re: /^\s*(i am (over )?\d{2}\+?|i'?m (over )?\d{2}\+?|yes,? i am (over )?\d{2}|\d{2}\+|enter)\s*$/i, modalOnly: true },
  // Newsletter / promo — dismiss rather than accept.
  { label: "dismiss",  re: /^\s*(no,? thanks|no thank you|close|dismiss|maybe later|not now|skip|×|✕|x)\s*$/i, modalOnly: false },
];

/** Never click these — declining or leaving would fabricate a barrier. */
// e.g. "Decline", "Reject all", "Leave site", "Don't allow" — always skipped even when an
// accept pattern would also match (checked before ACCEPT_PATTERNS).
const NEVER_CLICK_RE = /decline|reject|opt.?out|do not|don'?t allow|leave|exit site|log ?out|sign ?out|delete|unsubscribe/i;

// Containers treated as overlays for the modalOnly patterns. Broad on purpose (class
// substrings like "popup", "cookie", "region"), because themes name modals freely.
const MODAL_SELECTOR =
  '[role="dialog"],[aria-modal="true"],dialog,.modal,[class*="modal"],[class*="popup"],[class*="Popup"],[id*="popup"],[class*="drawer"],[class*="overlay"],[class*="consent"],[id*="consent"],[class*="cookie"],[id*="cookie"],[class*="gdpr"],[class*="country"],[class*="region"],[class*="localization"],[class*="age-"]';

/** What dismissInterstitials() clicked — shown on the receipt so a verdict is auditable. */
export interface DismissResult {
  /** Short labels of what was accepted, e.g. ["consent", "region"]. */
  accepted: string[];
}

/**
 * Accepts consent / region / age interstitials so the real storefront is visible.
 * Runs twice — accepting a cookie banner often reveals a region modal underneath.
 */
export async function dismissInterstitials(page: ProbablyPage): Promise<DismissResult> {
  const accepted: string[] = [];

  for (let pass = 0; pass < 2; pass++) {
    let clickedThisPass = false;

    for (const { label, re, modalOnly } of ACCEPT_PATTERNS) {
      const scope = modalOnly ? page.locator(`${MODAL_SELECTOR}`) : page;
      // Buttons and links both serve as accept controls in the wild.
      const cands = modalOnly
        ? (scope as { locator(s: string): unknown }).locator('button,[role="button"],a[href="#"],input[type="submit"]')
        : page.locator('button,[role="button"],input[type="submit"]');

      const n: number = await (cands as { count(): Promise<number> }).count().catch(() => 0);
      // Only the first handful — a storefront has hundreds of buttons.
      for (let i = 0; i < Math.min(n, 40); i++) {
        const el = (cands as { nth(i: number): unknown }).nth(i) as {
          isVisible(o?: unknown): Promise<boolean>;
          innerText(o?: unknown): Promise<string>;
          getAttribute(a: string, o?: unknown): Promise<string | null>;
          click(o?: unknown): Promise<void>;
        };
        if (!(await el.isVisible({ timeout: 200 }).catch(() => false))) continue;

        const text = (
          (await el.innerText({ timeout: 200 }).catch(() => "")) ||
          (await el.getAttribute("aria-label", { timeout: 200 }).catch(() => "")) ||
          (await el.getAttribute("value",      { timeout: 200 }).catch(() => "")) ||
          ""
        ).trim();
        // Accept controls have short labels; long text is content, not a button to click.
        if (!text || text.length > 40) continue;
        if (NEVER_CLICK_RE.test(text)) continue;
        if (!re.test(text)) continue;

        await el.click({ timeout: 2_000 }).catch(() => {});
        accepted.push(`${label}: "${text.slice(0, 30)}"`);
        clickedThisPass = true;
        break; // re-evaluate the DOM after every accept
      }
    }
    if (!clickedThisPass) break;
  }

  return { accepted };
}

// ── Waiting for a page that has not painted yet ───────────────────────────────

/** Result of waitForContent(): how long it waited and whether anything painted. */
export interface ContentWait {
  waitedMs: number;
  /** True when the page produced readable text or commerce structure in time. */
  painted:  boolean;
}

/**
 * `domcontentloaded` fires long before a JS storefront paints. An empty body is
 * exactly what makes a live store look dead, so a blank page gets the full budget
 * (default 120 s) before it is judged.
 */
export async function waitForContent(
  page: ProbablyPage,
  budgetMs = CONTENT_WAIT_MS,
): Promise<ContentWait> {
  const t0 = Date.now();

  // Bounded: a wedged main thread must not hang the poll forever.
  // "Painted" = ≥ CONTENT_MIN_CHARS of visible text OR any commerce/password markup
  // (a lazy theme can ship product links with no text yet). Same test is repeated below
  // inside waitForFunction because in-page functions cannot close over this one.
  const painted = () => withDeadline(
    page.evaluate((min: number) => {
      const txt = (document.body && document.body.innerText ? document.body.innerText : "").trim();
      if (txt.length >= min) return true;
      return document.querySelectorAll(
        'a[href*="/products/"],a[href*="/product/"],a[href*="/cart"],[id^="shopify-section"],.woocommerce,form[action$="/password"]',
      ).length > 0;
    }, CONTENT_MIN_CHARS) as Promise<boolean>,
    EVAL_TIMEOUT_MS,
    false,
  );

  if (await painted()) return { waitedMs: Date.now() - t0, painted: true };

  // Give the network a chance to settle first — cheapest path to a painted page.
  if (page.waitForLoadState) {
    await page.waitForLoadState("networkidle", { timeout: Math.min(budgetMs, 30_000) }).catch(() => {});
    if (await painted()) return { waitedMs: Date.now() - t0, painted: true };
  }

  // Then poll the DOM for the remainder of the budget (no fixed sleeps).
  const left = budgetMs - (Date.now() - t0);
  if (left > 0 && page.waitForFunction) {
    await page.waitForFunction(
      (min: number) => {
        const txt = (document.body && document.body.innerText ? document.body.innerText : "").trim();
        if (txt.length >= min) return true;
        return document.querySelectorAll(
          'a[href*="/products/"],a[href*="/product/"],a[href*="/cart"],[id^="shopify-section"],.woocommerce,form[action$="/password"]',
        ).length > 0;
      },
      CONTENT_MIN_CHARS,
      { timeout: left, polling: 1_000 },
    ).catch(() => {});
  }

  return { waitedMs: Date.now() - t0, painted: await painted() };
}

/**
 * Cloudflare's "Just a moment…" / Shopify's "Verifying your connection…" interstitial
 * clears itself once the JS check passes — usually in 5–15 s. Giving up after one
 * fixed sleep sent ~13% of a live sample to REVIEW on a good day, so wait it out.
 * Returns as soon as the challenge markers are gone.
 */
export async function waitOutChallenge(
  page: ProbablyPage,
  budgetMs = CONTENT_WAIT_MS,
): Promise<{ cleared: boolean; waitedMs: number }> {
  const t0 = Date.now();

  /** True while the title or body still carries challenge wording (BOT_CHALLENGE_RE). */
  const stillChallenged = async () => {
    // Bounded: `title()` and `evaluate()` never resolve on a wedged main thread.
    const [title, body] = await Promise.all([
      withDeadline(page.title(), EVAL_TIMEOUT_MS, ""),
      withDeadline(
        page.evaluate(() => (document.body && document.body.innerText ? document.body.innerText : "")) as Promise<string>,
        EVAL_TIMEOUT_MS, ""),
    ]);
    return BOT_CHALLENGE_RE.test(title) || BOT_CHALLENGE_RE.test(body);
  };

  if (!(await stillChallenged())) return { cleared: true, waitedMs: Date.now() - t0 };

    // Poll in the page every 1s until the wording is gone. The regex travels as its
    // .source string because a RegExp cannot be passed into the page.
  if (page.waitForFunction) {
    await page.waitForFunction(
      (src: string) => {
        const re = new RegExp(src, "i");
        const t  = document.title || "";
        const b  = document.body && document.body.innerText ? document.body.innerText : "";
        return !re.test(t) && !re.test(b);
      },
      BOT_CHALLENGE_RE.source,
      { timeout: budgetMs, polling: 1_000 },
    ).catch(() => {});
  }

  return { cleared: !(await stillChallenged()), waitedMs: Date.now() - t0 };
}

// ── Screenshots + "what I am seeing" ──────────────────────────────────────────

/**
 * Screenshot of a page we are about to call inaccessible. A verdict on a store the
 * reviewer cannot see is unfalsifiable — this is the receipt.
 * Returns the written path, or "" when the capture failed (never throws).
 */
export async function captureShot(
  page: ProbablyPage,
  dir:  string,
  name: string,
): Promise<string> {
  // Viewport-only shot (not fullPage) — what a shopper sees first. The file name is the
  // host with unsafe characters replaced, so receipts are easy to find by store.
  if (!page.screenshot) return "";
  try {
    const fs   = await import("fs");
    const path = await import("path");
    fs.mkdirSync(dir, { recursive: true });
    const safe = name.replace(/[^a-z0-9._-]+/gi, "_").slice(0, 80) || "site";
    const file = path.join(dir, `${safe}.png`);
    const buf  = await page.screenshot({ fullPage: false, timeout: 20_000 });
    fs.writeFileSync(file, buf);
    return file;
  } catch { return ""; }
}

/** The visible headings/buttons on screen — what a human would read at a glance. */
export interface VisibleSummary {
  headings: string[];
  buttons:  string[];
  text:     string;
}

/**
 * Read up to 4 visible h1/h2s, 6 visible buttons and the first 300 chars of body text.
 * "Visible" = non-zero box and not hidden by CSS. Falls back to empty lists when the page
 * does not answer within EVAL_TIMEOUT_MS (so a receipt never hangs the scan).
 */
export async function readVisible(page: ProbablyPage): Promise<VisibleSummary> {
  // Bounded — this runs on pages we already suspect are broken.
  return withDeadline((async () => {
    return await page.evaluate(() => {
      const vis = (el: Element) => {
        const r = el.getBoundingClientRect();
        const s = window.getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none";
      };
      const take = (sel: string, max: number) =>
        Array.from(document.querySelectorAll(sel))
          .filter(vis)
          .map(e => (e.textContent || "").replace(/\s+/g, " ").trim())
          .filter(t => t && t.length <= 80)
          .slice(0, max);
      return {
        headings: take("h1,h2", 4),
        buttons:  take('button,[role="button"],a.btn,input[type="submit"]', 6),
        text:     (document.body && document.body.innerText ? document.body.innerText : "")
                    .replace(/\s+/g, " ").trim().slice(0, 300),
      };
    }) as Promise<VisibleSummary>;
  })(), EVAL_TIMEOUT_MS, { headings: [], buttons: [], text: "" });
}

/** One-line, human-readable account of what the page actually showed. */
export function describePage(ev: PageEvidence, vis: VisibleSummary, wait?: ContentWait): string {
  const bits: string[] = [];
  bits.push(`HTTP ${ev.httpStatus}`);
  bits.push(`title="${(ev.title || "(none)").slice(0, 70)}"`);
  if (vis.headings.length) bits.push(`headings=[${vis.headings.map(h => `"${h}"`).join(", ")}]`);
  if (vis.buttons.length)  bits.push(`buttons=[${vis.buttons.map(b => `"${b}"`).join(", ")}]`);
  bits.push(`structure(${structureSummary(ev.structure)})`);
  if (wait && !wait.painted) bits.push(`NOTHING PAINTED after ${Math.round(wait.waitedMs / 1000)}s`);
  bits.push(`text="${(vis.text || ev.bodyText.replace(/\s+/g, " ").trim()).slice(0, 200) || "(empty)"}"`);
  return bits.join(" · ");
}

/** Collects everything `classifyRendered` needs from an already-navigated page. */
export async function collectEvidence(
  page: ProbablyPage,
  httpStatus: number,
): Promise<PageEvidence> {
  // Every in-page call is bounded: `title()` and `evaluate()` take no timeout of their
  // own and never resolve on a page whose main thread is wedged.
  const title = await withDeadline(page.title(), EVAL_TIMEOUT_MS, "");

  // Prefer Playwright's innerText (visible text only); if it is empty, fall back to the
  // DOM's body.innerText — some themes defeat the locator but still have readable text.
  let bodyText = await withDeadline(
    page.locator("body").innerText({ timeout: 5_000 }) as Promise<string>, EVAL_TIMEOUT_MS, "");
  if (!bodyText) {
    bodyText = await withDeadline(
      page.evaluate(() => (document.body ? document.body.innerText : "")) as Promise<string>,
      EVAL_TIMEOUT_MS, "");
  }

  const h1 = await withDeadline(
    page.locator("h1").first().innerText({ timeout: 2_000 }) as Promise<string>, EVAL_TIMEOUT_MS, "");

  // Probe timed out ⇒ EMPTY_STRUCTURE. That can only push a page toward REVIEW/wording
  // rules, never toward the live override — the safer direction for an unreadable page.
  const structure = await withDeadline(
    page.evaluate(probe) as Promise<StorefrontStructure>, EVAL_TIMEOUT_MS, EMPTY_STRUCTURE);

  return { httpStatus, finalUrl: page.url(), title, h1, bodyText: bodyText ?? "", structure };
}

/**
 * A page carrying real commerce structure is a live storefront — this is the
 * override that stops marketing copy from condemning a working store.
 * Note the OR on `productLinks`: `x4eizk-ki` renders zero body text (lazy theme)
 * but ships 66 product links, and is live.
 */
// Thresholds: one product link or cart ref is enough; collections need 3 (a footer can
// link one or two); bare Shopify/Woo markup needs 300+ chars of text too, because an
// empty pre-launch theme still has sections.
export function isLiveStorefront(s: StorefrontStructure, bodyText = ""): boolean {
  const len = bodyText.trim().length;
  return s.productLinks    >= 1
      || s.cartRefs        >= 1
      || s.collectionLinks >= 3
      || (s.shopifySections >= 3 && len >= 300)
      || (s.wooMarkers      >= 3 && len >= 300);
}

/** Compact evidence string, e.g. "products=24 collections=8 cart=2 sections=12 woo=0 visible=30". */
function structureSummary(s: StorefrontStructure): string {
  const base = `products=${s.productLinks} collections=${s.collectionLinks} cart=${s.cartRefs} `
             + `sections=${s.shopifySections} woo=${s.wooMarkers}`;
  // Flag the overlay case: commerce markup present but nothing of it rendered.
  const gated = s.visibleCommerce === 0 && (s.productLinks + s.cartRefs) > 0
    ? " ⚠ none of it visible (still behind an overlay?)"
    : "";
  return `${base} visible=${s.visibleCommerce}${gated}`;
}

// ── The classifier ────────────────────────────────────────────────────────────

/**
 * Verdict for a rendered page. Order matters:
 * barrier → HTTP error → live-storefront override → wording → emptiness.
 */
export function classifyRendered(ev: PageEvidence): VerdictResult {
  const body    = (ev.bodyText || "").toLowerCase();
  const heading = `${ev.title} ${ev.h1}`.toLowerCase();
  const s       = ev.structure;
  const live    = isLiveStorefront(s, ev.bodyText);

  // 1. Bot/CDN interstitial — the caller has already retried; a shopper gets through,
  //    so this is unverified, not inaccessible.
  if (BOT_CHALLENGE_RE.test(body) || BOT_CHALLENGE_RE.test(heading)) {
    return {
      verdict: "REVIEW",
      reason:  "Bot/CDN challenge — could not verify",
      evidence: `challenge page after retry; HTTP ${ev.httpStatus}`,
    };
  }

  // 2. Password wall — structural only. A live storefront never renders one.
  let pwPath = false;
  try { pwPath = /^\/password\/?$/.test(new NodeURL(ev.finalUrl).pathname); } catch { /* ignore */ }
  if (s.passwordForms > 0 || pwPath || /\btemplate-password\b/.test(s.bodyClass)) {
    return {
      verdict: "INACCESSIBLE",
      reason:  "Password protected",
      evidence: `passwordForm=${s.passwordForms} urlIsPasswordPage=${pwPath} bodyClass="${s.bodyClass.slice(0, 60)}"`,
    };
  }

  // Note: every browser 4xx (403/429 included) becomes INACCESSIBLE here; only 5xx is REVIEW.
  // A CDN 403 that shows no challenge wording would therefore condemn the store, which is
  // stricter than §7d's "a CDN judging OUR request is REVIEW" rule.
  // 3. HTTP error from the browser itself (authoritative — unlike bare-HTTP codes).
  if (ev.httpStatus >= 400) {
    return {
      verdict:  ev.httpStatus >= 500 ? "REVIEW" : "INACCESSIBLE",
      reason:   `HTTP ${ev.httpStatus} — ${ev.httpStatus >= 500 ? "server error" : "error page"}`,
      evidence: `browser status ${ev.httpStatus}; ${structureSummary(s)}`,
    };
  }

  // 4. LIVE STOREFRONT OVERRIDE — structure beats text.
  if (live) {
    // The note is deliberately looser than the verdict rule: if ANY pre-launch
    // wording appears on a page we are calling live, say so, so a reviewer can
    // spot-check the override instead of taking it on trust.
    const misleading = COMING_SOON_HEADING_RE.test(heading) || COMING_SOON_HEADING_RE.test(body)
                    || COMING_SOON_BODY_RE.test(body);
    return {
      verdict:  "ACCESSIBLE",
      reason:   "",
      evidence: misleading
        ? `live storefront (${structureSummary(s)}) — pre-launch wording present but overridden`
        : `live storefront (${structureSummary(s)})`,
    };
  }

  // 5. No commerce structure — now the wording is allowed to speak.
  if (COMING_SOON_HEADING_RE.test(heading) || COMING_SOON_BODY_RE.test(body)) {
    return {
      verdict:  "INACCESSIBLE",
      reason:   "Coming soon — not yet launched",
      evidence: `no storefront structure (${structureSummary(s)}); pre-launch wording in ${COMING_SOON_HEADING_RE.test(heading) ? "title/h1" : "body"}`,
    };
  }
  if (STORE_CLOSED_RE.test(body)) {
    return { verdict: "INACCESSIBLE", reason: "Store closed or unavailable", evidence: `no storefront structure; closed-store copy` };
  }
  if (DOMAIN_DEAD_RE.test(body)) {
    return { verdict: "INACCESSIBLE", reason: "Domain expired or store not found", evidence: `no storefront structure; dead-domain copy` };
  }

  // (40 here is the literal default of CONTENT_MIN_CHARS; it does not follow the env override.)
  // 6. Nothing rendered and nothing to read — never call this ACCESSIBLE.
  if (ev.bodyText.trim().length < 40 && s.shopifySections === 0) {
    return {
      verdict:  "REVIEW",
      reason:   "Page rendered empty — manual review",
      evidence: `bodyTextLen=${ev.bodyText.trim().length}; ${structureSummary(s)}`,
    };
  }

  return { verdict: "ACCESSIBLE", reason: "", evidence: `page rendered, no barrier (${structureSummary(s)})` };
}

// ── Phase 1 (bare HTTP) — advisory only ───────────────────────────────────────

/**
 * Raw result of the bare-HTTP request in accessibility.ts phase 1: a status + body, or
 * which kind of network failure happened. All fields optional — absent = did not happen.
 */
export interface HttpProbe {
  code?: number;
  body?: string;
  sslError?: boolean;
  dnsError?: boolean;
  connectError?: boolean;
  timedOut?: boolean;
}

/** Phase-1 decision: whether the browser should look at all, plus an advisory hint. */
export interface PreFilter {
  /** false ONLY for a hard network failure a browser cannot beat. */
  pass: boolean;
  reason: string;
  httpStatus: string;
  /** Non-terminal observation from the bare-HTTP hop, carried into the report. */
  hint: string;
}

/**
 * Turns a bare-HTTP probe into a pre-filter decision.
 *
 * Everything that returned bytes — including 4xx, 5xx and any page wording —
 * passes through to the browser. Shopify answers this client with 429 challenges
 * and transient 500s; condemning a store on that evidence is what produced the
 * `sabaku-parts` false positive (bare HTTP 500, browser HTTP 200 + live store).
 */
export function preFilter(r: HttpProbe, hostResolved: boolean): PreFilter {
  // Terminal only when NO candidate host resolved (resolveHost returned null) — §7B.
  if (r.dnsError && !hostResolved)
    return { pass: false, reason: "DNS resolution failed — domain does not exist", httpStatus: "", hint: "" };
  // Connection refused / unreachable: treated as a hard network failure the browser could
  // not beat either. (This is the one bare-HTTP result that condemns without a render.)
  if (r.connectError)
    return { pass: false, reason: "Connection refused or store unreachable", httpStatus: "", hint: "" };

  // Everything below passes to the browser; the bare-HTTP observation rides along as a hint.
  if (r.sslError)  return { pass: true, reason: "", httpStatus: "", hint: "bare-HTTP SSL/TLS error" };
  if (r.timedOut)  return { pass: true, reason: "", httpStatus: "", hint: `bare-HTTP timeout (${HTTP_TIMEOUT_MS / 1000}s)` };
  if (r.dnsError)  return { pass: true, reason: "", httpStatus: "", hint: "bare-HTTP DNS error (host resolves on another candidate)" };

  const code = r.code ?? 0;
  const hint = code >= 400 ? `bare-HTTP ${code}` : "";
  return { pass: true, reason: "", httpStatus: String(code), hint };
}
