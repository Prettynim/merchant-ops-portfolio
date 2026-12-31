/**
 * tools/modules/portal.ts
 *
 * Minimal MerchantPortal portal access over the shared CDP debug Chrome (localhost:9222).
 *
 * The portal authorizes /portal-api/merchants through the SPA, so every call must be issued from
 * INSIDE a signed-in page — a bare Node request gets a redirect, not JSON. This module
 * is the smallest surface that does that: attach → verify the session → fetch JSON →
 * batch-search brands by adID.
 *
 * ── Why this is separate from status-check.ts's own copy ─────────────────────────────
 * `status-check.ts` carries the same attach/fetch logic, but bound to that module's
 * run-sequence + cancel machinery (a stale run must stop emitting mid-flight). This copy
 * has no run lifecycle: it attaches, answers one question, and returns. Callers that need
 * cancellation own it themselves.
 *
 * ── Portal footgun this module guards ───────────────────────────────────────────────
 * `GET /portal-api/merchants?search=` returns HTTP 200 with the WHOLE unfiltered list when it does
 * not understand the query (the same trap `loadSegment()` guards for `status=`). So the
 * caller never gets "the rows that came back" — it gets rows matched back to the adIDs it
 * asked for, and anything else is dropped. (OPERATING-RULES.md §6, "?search= likewise
 * answers with everything it did not understand".)
 *
 * ── Exports / callers ────────────────────────────────────────────────────────────────
 *   connectPortal() → PortalSession · portalFetchJson() · portalAuthenticated() ·
 *   searchBrands() · storefrontUrl() · isProjectIdLike() · cdpUrl() (also used by cdp-raw.ts).
 *   Callers: the Status & JS / Ready-for-Merchant tooling and CLIs that need "adID → portal
 *   row" or "adID → storefront URL". The debug Chrome is a separate Chrome started with
 *   --remote-debugging-port and signed into MerchantPortal by hand; this module never signs in.
 *
 * Reading order: connectPortal → portalFetchJson → searchBrands → storefrontUrl.
 */

import * as dns from "dns";
import { candidateHosts } from "./site-verdict";

/* eslint-disable @typescript-eslint/no-explicit-any */

import { PORTAL_BASE, PORTAL_HOST } from "./portal-host";
import { attachDebugChrome } from "./debug-chrome";
export { PORTAL_BASE };
/** The SPA's brand-list page — where an unattached tab is navigated so the session cookie applies. */
export const PORTAL_URL  = `${PORTAL_BASE}/portal/brands`;
/** The brand list JSON API (`?page=&pageSize=&search=` …). */
export const BRANDS_API  = `${PORTAL_BASE}/portal-api/merchants`;
/** Read at CALL time, not module load, so a test — or a second debug Chrome on another
 *  port — can point the attach elsewhere without restarting the process. */
export const cdpUrl = (): string => process.env.PORTAL_CDP_URL ?? "https://example.invalid";
/** Load-time snapshot of cdpUrl(), kept for older importers. Prefer cdpUrl() — this one does not follow env changes. */
export const CDP_URL     = cdpUrl();

/** connectOverCDP's own `timeout` bounds the socket handshake only — a busy debug Chrome
 *  can still hang target discovery forever. Every browser step races a wall clock. */
const ATTACH_MS = Number(process.env.PORTAL_ATTACH_TIMEOUT || 20_000);
const EVAL_MS   = Number(process.env.PORTAL_EVAL_TIMEOUT   || 20_000);
/** adIDs per `?search=` call — the same chunk the Status & JS Check uses. */
// 2026-12-19 (live, Fix Queue status moves): `?search=a,b` now answers NOTHING for two or more adIDs (one adID still
// answers) — every move batch of 2+ read "Current state could not be re-read — UNKNOWN, not sent", and a 2-merchant
// re-read read "not found in the portal list". ONE adID per search request.
export const SEARCH_CHUNK = 1;
/** Searches in flight at once (one adID each). 2026-12-19 live: a search takes ~3-10 s; 3 at once answered, 8 at once
 *  all ran past the 20 s limit — every one of 14 move merchants read UNKNOWN. A second pass retries the misses one at a time. */
export const SEARCH_CONCURRENCY = Number(process.env.PORTAL_SEARCH_CONCURRENCY || 3);

/**
 * Is this input a Analytics Project ID rather than an adID / domain?
 *
 * A Analytics Project ID is a short opaque token — no dots, no slashes. An adID or a domain
 * effectively always carries a dot (`sample-store.example`, `store.com`), so the two are
 * separable without asking the user which they pasted. Defined once here because both the
 * Status & JS Check and the Team Map route inputs on it.
 */
export const isProjectIdLike = (s: string): boolean =>
  // 6–20 alphanumerics, e.g. "k3x9abcd12"; the explicit dot check is redundant with the
  // character class but states the intent.
  /^[a-z0-9]{6,20}$/i.test(s) && !s.includes(".");

/** Promise-based delay used for retry backoff. */
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/**
 * Race `p` against a wall clock. Resolves to `fallback` on timeout OR on rejection — it never
 * throws, so callers must treat `fallback` as "did not answer" (a sentinel), not a result.
 * The timer is cleared when `p` settles first. `p` itself is not cancelled; it keeps running.
 */
function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  let t: NodeJS.Timeout;
  return Promise.race([
    p.then(v => { clearTimeout(t); return v; }, () => { clearTimeout(t); return fallback; }),
    new Promise<T>(r => { t = setTimeout(() => r(fallback), ms); }),
  ]);
}

/**
 * Result of connectPortal(). On success `page` is a Playwright Page on the portal origin and
 * `ctx` its BrowserContext; on failure both are null and `fatal` says why (shown to the user).
 */
export interface PortalSession {
  page:   any;
  ctx:    any;
  /** Set when the session could NOT be established — the caller must not proceed. */
  fatal?: string;
}

/**
 * Attach to the debug Chrome and return a page sitting on the portal origin.
 * Never throws: every failure comes back as `{ fatal }`. Does NOT check sign-in — call
 * portalAuthenticated() next. Reuses an existing portal tab when there is one (it may be
 * navigated within the portal); otherwise opens a NEW tab — never drives a non-portal tab of the user's.
 */
export async function connectPortal(): Promise<PortalSession> {
  let pw: any;
  // Lazy require: either package works; neither is needed until a portal call is made.
  try { pw = require("playwright-core"); } catch {
    try { pw = require("@playwright/test"); } catch (e) {
      return { page: null, ctx: null, fatal: "Playwright not available: " + String(e) };
    }
  }

  // The whole attach (handshake + target discovery + picking a page) races ATTACH_MS;
  // any throw inside becomes null. Note connectOverCDP can hang on chrome://glic targets —
  // see cdp-raw.ts for the raw-websocket alternative used where that bites.
  // One retry (2026-12-17): the attach hung once while Chrome showed its address-bar popup targets
  // (chrome://omnibox-popup, type browser_ui) and worked a minute later — two moves were not sent for it.
  const attachOnce = () => withTimeout((async () => {
    const browser = await attachDebugChrome(pw, ATTACH_MS);   // HUB_CHROME=v2 ⇒ the hub's own tab (debug-chrome.ts)
    // contexts()[0] is the user's default (signed-in) profile; a new context would have no cookies.
    const ctx     = browser.contexts()[0] ?? await browser.newContext();
    // Prefer a tab already on the portal; else open a NEW one — never drive one of the user's.
    const page    = ctx.pages().find((p: any) => p.url().includes(PORTAL_HOST))
                 ?? await ctx.newPage();   // never the user's first tab (2026-12-11)
    return { page, ctx };
  })().catch(() => null), ATTACH_MS, null as null | { page: any; ctx: any });
  const attached = (await attachOnce()) ?? (await sleep(1500), await attachOnce());

  if (!attached) {
    return {
      page: null, ctx: null,
      fatal: `Could not attach to the debug Chrome on ${cdpUrl()} within ${Math.round(ATTACH_MS / 1000)}s (tried twice) — `
           + "launch it (and sign into MerchantPortal) with the Launch Chrome button, then retry.",
    };
  }

  const { page, ctx } = attached;
  // In-page fetch() only carries the portal cookie when the page is on the portal origin.
  // Navigation errors are swallowed; a page that never got there fails portalAuthenticated().
  if (!page.url().includes(PORTAL_HOST)) {
    await page.goto(PORTAL_URL, { timeout: 25_000, waitUntil: "domcontentloaded" }).catch(() => {});
    await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => {});
  }
  return { page, ctx };
}

/**
 * Issue a portal API call from inside the SPA page. `null` = never came back as 200 JSON.
 * Up to 3 attempts with linear backoff (0.7s, 1.4s, 2.1s). `null` is UNKNOWN (unreadable),
 * never "empty" — callers must not treat it as "no rows". Status sentinels inside:
 * -1 fetch threw in the page · -2 page.evaluate rejected · -3 EVAL_MS wall clock hit
 * (page.evaluate accepts no timeout of its own — §6).
 */
export async function portalFetchJson(page: any, url: string): Promise<any | null> {
  let refreshed = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (typeof page?.sessionReady === "function") await page.sessionReady();
    const res = await withTimeout(page.evaluate(async (u: string) => {
      try {
        const r = await fetch(u, { credentials: "include" });
        const t = await r.text();
        let j: any = null; try { j = JSON.parse(t); } catch { /* non-JSON */ }
        return { status: r.status, json: j };
      } catch (e) { return { status: -1, err: String(e) }; }
    }, url).catch(() => ({ status: -2 })), EVAL_MS, { status: -3 } as any);
    // Success requires BOTH 200 and a parsed JSON body (an SSO redirect lands on 200 HTML).
    if (res && res.status === 200 && res.json) return res.json;
    // 401 = a stale session in the HUB's tab (2026-12-23, ops: "a refresh fixes it, no re-sign-in"): reload it once and
    // ask again. Only a page that offers refreshSession (the hub's own tab, v2) — a user's tab is never reloaded.
    if (res && res.status === 401 && !refreshed && typeof page?.refreshSession === "function") {
      refreshed = true;
      if (await page.refreshSession()) { attempt--; continue; }
    }
    // Retries every non-success, including 4xx that will never change (no early stop).
    await sleep(700 * (attempt + 1));
  }
  return null;
}

/**
 * Confirm the attached session is really signed in, rather than parked on an SSO redirect.
 * Cheapest possible probe: one row of the brand list. false also covers "portal down".
 */
export async function portalAuthenticated(page: any): Promise<boolean> {
  return Boolean(await portalFetchJson(page, `${BRANDS_API}?page=1&pageSize=1`));
}

/**
 * Batch-search the brand list for the given adIDs.
 *
 * Returns ONLY rows whose AdID matches something that was asked for (case-insensitive):
 * an unrecognised query makes the portal answer 200 with all 51k merchants, and taking
 * "whatever came back" would silently attach the wrong merchant to an input.
 */
export async function searchBrands(page: any, ids: string[],
  /** Ask within ONE status (`&status=`) — the plain search does not find a merchant in a Blocked state (2026-12-28, live). */
  opts: { status?: string } = {}): Promise<Map<string, any>> {
  const statusQ = opts.status ? `&status=${encodeURIComponent(opts.status)}` : "";
  // Keyed by lower-cased adID; the returned Map is keyed the same way (callers lower-case to look up).
  const want = new Map(ids.map(id => [id.toLowerCase(), id]));
  const out  = new Map<string, any>();

  // ONE adID per ?search= request (a comma list answers nothing — see SEARCH_CHUNK), SEARCH_CONCURRENCY in flight,
  // then the misses once more, one at a time (a slow portal answers a lone search it timed out on in a crowd).
  const pass = async (list: string[], conc: number): Promise<void> => {
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      if (i >= list.length) return;
      const j = await portalFetchJson(page, `${BRANDS_API}?search=${encodeURIComponent(list[i])}${statusQ}&page=1&pageSize=50`);
      // An unreadable search is skipped: its adID is simply absent from `out`. NB the caller
      // cannot tell "not in the portal" from "search unreadable" — both read as a missing key.
      if (!j || !Array.isArray(j.items)) continue;
      for (const it of j.items) {
        // The portal has shipped both casings of the key.
        const ad = String(it.AdID ?? it.adID ?? "").toLowerCase();
        // Keep only rows we asked for (the §6 whole-list trap); first match wins.
        if (ad && want.has(ad) && !out.has(ad)) out.set(ad, it);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(conc, list.length)) }, worker));
  };
  const uniq = [...want.values()];
  await pass(uniq, SEARCH_CONCURRENCY);
  const missed = uniq.filter(id => !out.has(id.toLowerCase()));
  if (missed.length) await pass(missed, 1);
  return out;
}

// ── adID → reachable hostname ─────────────────────────────────────────────────
// Turns an adID into a storefront URL without guessing: portal field → literal hostname →
// DNS-verified de-slug (candidateHosts() in site-verdict.ts owns the de-slug rule).

/** true when the OS resolver answers for `host` (any address). DNS only — says nothing about HTTP. */
const resolves = (host: string): Promise<boolean> =>
  new Promise(res => dns.lookup(host, err => res(!err)));

/**
 * The storefront URL for a merchant, best source first:
 *   1. the portal's own `URL` field   — authoritative
 *   2. the adID itself when it is already a hostname (`sample-store.example`)
 *   3. a DNS-verified de-slug of the adID (`vehillanos-com-co` → `vehillanos.com.co`)
 *
 * Returns `{ url: "" }` when nothing resolves — "we could not find a storefront for this
 * adID" is a reportable outcome, never a guessed hostname that then reads as a dead store.
 */
export async function storefrontUrl(
  adID: string,
  portalUrl?: string,
): Promise<{ url: string; via: string }> {
  const clean = String(portalUrl ?? "").trim();
  // 1. Portal URL: used as-is when it has a scheme, else prefixed with https:// when it looks
  //    like a host (contains a dot). Not DNS-checked — the portal is authoritative.
  if (/^https?:\/\//i.test(clean)) return { url: clean.replace(/\/+$/, ""), via: "portal URL" };
  if (clean && /\./.test(clean))   return { url: `https://example.invalid "")}`, via: "portal URL" };

  // 2./3. Candidate hosts from the adID, literal first then de-slugged variants.
  const hosts = candidateHosts(adID);
  if (hosts.length && hosts[0].includes(".")) {
    // Already a hostname — trust it without a DNS round-trip only when it is myshopify,
    // which always resolves; anything else is verified below.
    if (/\.myshopify\.com$/i.test(hosts[0])) return { url: `https://example.invalid]}`, via: "adID (myshopify)" };
  }
  // First candidate that resolves wins; `via` records which rung answered (shown in exports).
  for (const host of hosts) {
    if (await resolves(host)) {
      return { url: `https://example.invalid`, via: host === hosts[0] ? "adID hostname" : `de-slugged (${host})` };
    }
  }
  // Nothing resolved: empty URL, stated as such — never a guess.
  return { url: "", via: "unresolved" };
}
