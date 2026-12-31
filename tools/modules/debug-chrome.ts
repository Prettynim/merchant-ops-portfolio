/**
 * tools/modules/debug-chrome.ts — THE way the hub talks to the debug Chrome, when HUB_CHROME=v2 (2026-12-18, ops: "Can we
 * redesign the calling debug mechanism? sometimes the process is stuck due to debug and reload").
 *
 * Why. Eleven callers each attached with Playwright's connectOverCDP: each with its own time limits (two with none), each
 * hanging in target discovery when Gemini (chrome://glic) or an address-bar popup target is open, and each looking for the
 * user's MerchantPortal tab and NAVIGATING it when it was not on the portal ("reload"). The raw per-tab websocket (cdp-raw.ts)
 * never touches other targets, so it does not hang there.
 *
 * What v2 does (every MerchantPortal caller: list pull, index run, sizes, Step Matrix, Status & JS, connectPortal users incl. the Fix Queue POSTs, Merchant Fixer, Email Tools' MerchantPortal read):
 *   1. chromeHealth() — Chrome's own HTTP endpoint (/json/version + /json/list), 3 s limit, NO attach: ready · not running ·
 *      not answering, and whether a Gemini target is open. Answers before anything waits on Chrome.
 *   2. ONE hub-owned tab on the portal (CdpTab.open — never one of the user's tabs, never navigates them), reused by every
 *      call, re-opened when it dies.
 *   3. Every call has a DEADLINE. In-page fetch (the portal authorises through the SPA; the browser adds Referer to POSTs),
 *      bounded by its own timeout + a margin; past it the call fails ("timed out" — UNKNOWN to every caller, never empty),
 *      the tab is dropped and the next call opens a fresh one. A socket that closes fails everything in flight at once.
 *   4. hubBrowser() — a stand-in for the Playwright Browser those callers already use (contexts()[0].pages() /
 *      page.request.fetch / page.evaluate / page.url / page.goto), so each caller changes in ONE line.
 *
 * Off (default) = the old connectOverCDP path, byte for byte. Demo mode (HUB_DEMO=1) always keeps the old path: the demo
 * portal answers through a patched connectOverCDP. Classic on purpose: the Analytics email tab and the storefront checker.
 */
import { cdpUrl, PORTAL_URL, BRANDS_API } from "./portal";
import { CdpTab } from "./cdp-raw";
import { PORTAL_HOST } from "./portal-host";

/* eslint-disable @typescript-eslint/no-explicit-any */

/** v2 on? Set by a person in hub.env (HUB_CHROME=v2); demo mode never. Read on every call so a test can flip it. */
export const chromeV2 = (): boolean => /^v2$/i.test(String(process.env.HUB_CHROME ?? "").trim()) && process.env.HUB_DEMO !== "1";

export type ChromeState = "ready" | "not_running" | "not_answering";
export interface ChromeHealth {
  state: ChromeState;
  /** A Gemini (chrome://glic) target is open — harmless for v2, the reason the old attach hung. null = not read. */
  glic: boolean | null;
  browser?: string;
  /** One sentence for the dock / dialogs. */
  why: string;
  hubTab: { open: boolean; url: string; opened: string; calls: number; timeouts: number; reopened: number };
}

const base = () => cdpUrl().replace(/\/$/, "");

/** Chrome's own HTTP endpoints only — no websocket, no attach. `fetchImpl` is a seam for the unit tests. */
export async function chromeHealth(timeoutMs = 3000, fetchImpl: typeof fetch = fetch): Promise<ChromeHealth> {
  const hubTab = { open: !!tab, url: tabUrl, opened: tabOpenedAt, calls: stats.calls, timeouts: stats.timeouts, reopened: stats.reopened, refreshed: stats.refreshed, lastRefresh };
  try {
    const v = await fetchImpl(`${base()}/json/version`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!v.ok) return { state: "not_answering", glic: null, why: `The debug Chrome answered HTTP ${v.status} — restart it from Run`, hubTab };
    const ver = await v.json().catch(() => ({})) as any;
    let glic: boolean | null = null;
    try {
      const l = await fetchImpl(`${base()}/json/list`, { signal: AbortSignal.timeout(timeoutMs) });
      const list = await l.json() as any[];
      glic = list.some(t => /gemini\.google\.com\/glic|chrome:\/\/glic/i.test(String(t?.url ?? "")));
    } catch { glic = null; }
    return { state: "ready", glic, browser: String(ver?.Browser ?? ""), why: "The debug Chrome is ready", hubTab };
  } catch (e) {
    const msg = String((e as any)?.cause?.code ?? (e as any)?.name ?? e);
    return /ECONNREFUSED|ENOTFOUND|fetch failed/i.test(msg + String((e as any)?.message ?? ""))
      ? { state: "not_running", glic: null, why: "The debug Chrome is not running — start it from Run", hubTab }
      : { state: "not_answering", glic: null, why: `The debug Chrome did not answer in ${Math.round(timeoutMs / 1000)} s — it may be hung; restart it from Run`, hubTab };
  }
}

// ── The hub's own tab ────────────────────────────────────────────────────────────────────────────────────────────────
let tab: CdpTab | null = null, opening: Promise<CdpTab> | null = null;
let tabUrl = "", tabOpenedAt = "";
const stats = { calls: 0, timeouts: 0, reopened: 0, refreshed: 0 };
/** Portal calls in flight through the hub's tab (shadow mode hides Chrome only when this is 0). */
let inFlight = 0;
export const portalCallsInFlight = (): number => inFlight;
/**
 * Long reads that hold the debug Chrome for their whole run (2026-12-23): the list pull and the index run attach once and
 * read for 20–30 min through Playwright's own page, so `inFlight` (the hub's tab only) reads 0 under them. Shadow mode
 * asked only `inFlight` before it closed Chrome to hide it again — and could close Chrome under a running pull.
 */
let runHolds = 0;
/** Mark the debug Chrome as in use; call the returned function once to let go. */
export function holdChrome(): () => void {
  runHolds++;
  let done = false;
  return () => { if (!done) { done = true; runHolds = Math.max(0, runHolds - 1); } };
}
/** Anything using the debug Chrome now — the hub's tab calls plus every held run. Shadow mode waits for 0. */
export const chromeInUse = (): number => inFlight + runHolds;
/** Margin on top of a call's own timeout before the watchdog gives up on the tab. */
const DEADLINE_MARGIN_MS = 5000;

/** Open (or reuse) the hub's tab on the portal. One opener at a time; a dead tab is replaced. */
async function hubTab(): Promise<CdpTab> {
  if (tab && tab.alive) return tab;
  if (opening) return opening;
  opening = (async () => {
    if (tab) { stats.reopened++; await tab.close().catch(() => {}); tab = null; }
    const h = await chromeHealth();
    if (h.state !== "ready") throw new Error(h.why);
    const t = await CdpTab.open(PORTAL_URL);
    // In-page fetch carries the portal cookie only once the page is on the portal origin.
    for (let i = 0; i < 50; i++) {
      const href = await t.eval<string>("location.href", 3000).catch(() => "");
      if (href.includes(PORTAL_HOST) && (await t.eval<string>("document.readyState", 3000).catch(() => "")) !== "loading") { tabUrl = href; break; }
      await new Promise(r => setTimeout(r, 300));
    }
    tab = t; tabOpenedAt = new Date().toISOString();
    return t;
  })().finally(() => { opening = null; });
  return opening;
}

/**
 * The portal answered 401 (2026-12-23, ops: "sign in usually never expired. sometimes i had to refresh it without re-sign
 * in"): the hub's tab holds a stale session, and a reload renews it silently. ONE reload of the HUB's tab (never a user's
 * tab), shared by every call that saw the 401, then the brand list is asked until it answers 200 (≤ REFRESH_MS). Not
 * repeated within REFRESH_COOLDOWN_MS: a 401 right after a good refresh is a real sign-out, said in words by the caller.
 * Deps injected for the test.
 */
const REFRESH_MS = Number(process.env.HUB_SESSION_REFRESH_MS || 45_000);
const REFRESH_COOLDOWN_MS = 60_000;
let refreshing: Promise<boolean> | null = null, lastRefreshAt = 0, lastRefreshOk = false;
let lastRefresh: { at: string; ok: boolean } | null = null;
export interface RefreshDeps { tab: () => Promise<{ eval<T>(e: string, ms: number): Promise<T> }>; now?: () => number; sleep?: (ms: number) => Promise<void>; limitMs?: number }
export function refreshHubSession(d?: RefreshDeps): Promise<boolean> {
  if (refreshing) return refreshing;
  const now = d?.now ?? Date.now;
  if (lastRefreshAt && now() - lastRefreshAt < REFRESH_COOLDOWN_MS) return Promise.resolve(lastRefreshOk);
  const sleep = d?.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
  refreshing = (async () => {
    stats.refreshed++;
    const t = await (d?.tab ?? hubTab)();
    await t.eval("location.reload()", 3000).catch(() => {});
    const end = now() + (d?.limitMs ?? REFRESH_MS);
    while (now() < end) {
      await sleep(1000);
      const href = await t.eval<string>("location.href", 3000).catch(() => "");
      if (!href.includes(PORTAL_HOST)) continue;
      const st = await t.eval<number>(`fetch(${JSON.stringify(BRANDS_API + "?page=1&pageSize=1")}, { credentials: "include" }).then(r => r.status).catch(() => 0)`, 10_000).catch(() => 0);
      if (st === 200) return true;
    }
    return false;
  })().then(ok => { lastRefreshAt = now(); lastRefreshOk = ok; lastRefresh = { at: new Date().toISOString(), ok }; return ok; },
    () => { lastRefreshAt = now(); lastRefreshOk = false; lastRefresh = { at: new Date().toISOString(), ok: false }; return false; })
    .finally(() => { refreshing = null; });
  return refreshing;
}
/** A refresh in progress (calls wait for it rather than fail against a reloading page). */
export const sessionRefreshing = (): Promise<boolean> | null => refreshing;
/** Test seam. */
export function resetSessionRefresh(): void { refreshing = null; lastRefreshAt = 0; lastRefreshOk = false; lastRefresh = null; }

/** Drop the hub's tab (a stuck call, or Reopen from the dock). The next call opens a new one. */
export async function dropHubTab(): Promise<void> {
  const t = tab; tab = null; tabUrl = "";
  if (t) await t.close().catch(() => {});
}

export interface PortalReply { status: number; text: string; headers: Record<string, string> }

/**
 * One request from INSIDE the hub's tab, bounded by `timeoutMs` (the page's own AbortSignal) and a watchdog. Past the
 * watchdog the tab is dropped, so one stuck call never stalls the rest. Throws "timed out after Ns" / the page error.
 */
export async function portalFetch(url: string, opts: { method?: string; body?: string; headers?: Record<string, string>; timeoutMs?: number } = {}): Promise<PortalReply> {
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const first = await portalFetchOnce(url, opts, timeoutMs);
  // A 401 is a stale session, not an answer: the tab is reloaded once and the request asked again (it was not carried out).
  if (first.status === 401 && await refreshHubSession()) return portalFetchOnce(url, opts, timeoutMs);
  return first;
}
async function portalFetchOnce(url: string, opts: { method?: string; body?: string; headers?: Record<string, string> }, timeoutMs: number): Promise<PortalReply> {
  if (refreshing) await refreshing;
  const t = await hubTab();
  stats.calls++;
  const init = { method: opts.method ?? "GET", headers: opts.headers ?? {}, body: opts.body, credentials: "include" };
  const expr = `(async () => {
    const init = ${JSON.stringify(init)}; init.signal = AbortSignal.timeout(${timeoutMs});
    try { const r = await fetch(${JSON.stringify(url)}, init); const h = {}; r.headers.forEach((v, k) => { h[k] = v; });
      return { status: r.status, text: await r.text(), headers: h }; }
    catch (e) { return { error: String(e && e.name === "TimeoutError" ? "timed out after ${Math.round(timeoutMs / 1000)} s" : (e && e.message) || e) }; }
  })()`;
  let r: any;
  inFlight++;
  try { r = await t.eval<any>(expr, timeoutMs + DEADLINE_MARGIN_MS); }
  catch (e) {
    // The page did not answer within the deadline (or the socket died): this tab is not trusted any more.
    stats.timeouts++;
    if (tab === t) await dropHubTab();
    throw new Error(/timed out/i.test(String(e)) ? `timed out after ${Math.round(timeoutMs / 1000)} s (the hub's Chrome tab was reset)` : String((e as any)?.message ?? e));
  } finally { inFlight--; }
  if (!r || r.error) throw new Error(String(r?.error ?? "no answer from the page"));
  return r as PortalReply;
}

/**
 * Is the debug Chrome signed in to MerchantPortal? (shadow mode, chrome-shadow.ts.) No tab is opened while nobody is on the
 * portal (a person signing in is never interrupted by a new tab): only once a page is ON the portal host is the hub's tab
 * (re)opened and the brand list asked. true = 200 JSON with items · false = not on the portal / refused · null = UNKNOWN.
 */
export async function portalSignedIn(): Promise<boolean | null> {
  try {
    const list = await (await fetch(`${base()}/json/list`, { signal: AbortSignal.timeout(3000) })).json() as any[];
    const onPortal = list.some(t => t?.type === "page" && (() => { try { return new URL(String(t.url)).host === PORTAL_HOST; } catch { return false; } })());
    if (!onPortal) return false;
  } catch { return null; }
  await dropHubTab();   // a tab opened before the sign-in sits on the login page — start fresh
  try {
    const r = await portalFetch(`${PORTAL_URL.replace(/\/portal\/brands$/, "")}/portal-api/merchants?page=1&pageSize=1`, { timeoutMs: 15_000 });
    if (r.status !== 200) return false;
    try { return Array.isArray(JSON.parse(r.text)?.items); } catch { return false; }
  } catch { return null; }
}

// ── A stand-in for the Playwright Browser the read callers already use ──────────────────────────────────────────────
/** The Playwright APIResponse subset the callers read. */
function apiResponse(r: PortalReply) {
  return { status: () => r.status, ok: () => r.status >= 200 && r.status < 300, text: async () => r.text,
    json: async () => JSON.parse(r.text), headers: () => r.headers };
}
/** Playwright's `data` → a body string (objects as JSON, as Playwright sends them). */
const bodyOf = (d: unknown): string | undefined => d == null ? undefined : typeof d === "string" ? d : JSON.stringify(d);

/**
 * The portal FORM pages (portal-forms.ts) click a real page, so they need real Playwright: `context().newPage()` makes
 * ONE classic attach, bounded by FORM_ATTACH_MS (an attach that hangs fails in words, never waits forever), and opens
 * a NEW tab — never one of the user's. The form closes that tab after each submit.
 */
const FORM_ATTACH_MS = 20_000;
/** How long the form waits for the hub's own tab to go quiet before attaching (2026-12-19). */
const FORM_QUIET_MS = 45_000;
/**
 * 2026-12-19 (live, function test): every "Trigger the tests" send failed "did not attach in 20 s". Reproduced on a
 * private headless Chrome: Playwright's attach waits on EVERY tab, and a tab whose page is BUSY (JavaScript running
 * without a break) holds it past any limit — a tab merely awaiting a network call does not. At the send the hub's own
 * tab was busy re-checking the other sends. So: wait (bounded) for the hub's portal calls to drain, attach, and on a
 * timeout wait and attach ONCE more. Still nothing is sent when both fail — the row reads "nothing sent".
 */
export async function attachWithRetry<T>(attach: () => Promise<T>, o: { busy?: () => number; quietMs?: number; pauseMs?: number;
    sleep?: (ms: number) => Promise<void>; now?: () => number } = {}): Promise<T> {
  const sleep = o.sleep ?? (ms => new Promise<void>(r => setTimeout(r, ms))), now = o.now ?? Date.now;
  const busy = o.busy ?? portalCallsInFlight, quiet = o.quietMs ?? FORM_QUIET_MS;
  const waitQuiet = async () => { const end = now() + quiet; while (busy() > 0 && now() < end) await sleep(250); };
  await waitQuiet();
  try { return await attach(); }
  catch (first) {
    await sleep(o.pauseMs ?? 3000);
    await waitQuiet();
    try { return await attach(); }
    catch (e) { throw new Error(`${String((e as Error)?.message ?? e)} (tried twice; the first: ${String((first as Error)?.message ?? first).slice(0, 120)})`); }
  }
}
async function formTab(): Promise<any> {
  let pw: any;
  try { pw = require("playwright-core"); } catch { pw = require("@playwright/test"); }
  return attachWithRetry(async () => {
    let timer: NodeJS.Timeout | undefined;
    const hang = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(`the debug Chrome did not attach in ${FORM_ATTACH_MS / 1000} s for the form page — a busy tab (the hub's own, or one you opened), Gemini or an address-bar popup holds it; wait for the hub to finish what it is reading, or restart Chrome from Run`)), FORM_ATTACH_MS + 1000); });
    try {
      const browser: any = await Promise.race([pw.chromium.connectOverCDP(cdpUrl(), { timeout: FORM_ATTACH_MS }), hang]);
      const ctx = browser.contexts()[0] ?? await browser.newContext();
      return await ctx.newPage();
    } finally { clearTimeout(timer); }
  });
}

export function hubPage() {
  const page = {
    /** Only for the portal form pages: a real Playwright tab of its own (see formTab). */
    context: () => ({ newPage: formTab }),
    url: () => tabUrl || PORTAL_URL,
    /** The hub's tab is already on the portal: a goto to the portal is a no-op; anything else is refused (never navigate). */
    goto: async (u: string) => { if (!String(u).includes(PORTAL_HOST)) throw new Error(`v2 never navigates the hub's tab off the portal (${u})`); await hubTab(); return null; },
    waitForLoadState: async () => {},
    /** fn must be self-contained (as for Playwright); its argument travels as JSON. */
    /** portal.ts's in-page reads call these on a 401 / before each try (a refresh reloads this tab). */
    refreshSession: () => refreshHubSession(),
    sessionReady: async () => { if (refreshing) await refreshing; },
    evaluate: async (fn: unknown, arg?: unknown) => {
      if (refreshing) await refreshing;
      const t = await hubTab();
      const src = typeof fn === "function" ? `(${fn.toString()})(${arg === undefined ? "" : JSON.stringify(arg)})` : String(fn);
      return t.eval(src, 60_000 + DEADLINE_MARGIN_MS);
    },
    request: {
      fetch: async (url: string, o: { method?: string; data?: unknown; headers?: Record<string, string>; timeout?: number } = {}) =>
        apiResponse(await portalFetch(url, { method: o.method, body: bodyOf(o.data), headers: { ...(o.data != null && typeof o.data !== "string" ? { "content-type": "application/json" } : {}), ...(o.headers ?? {}) }, timeoutMs: o.timeout })),
    },
  };
  return page;
}

/** contexts()[0].pages() holds the hub's page; close() leaves the tab for the next caller (it is the HUB's, not the run's). */
export function hubBrowser() {
  const page = hubPage();
  const ctx = { pages: () => [page], newPage: async () => page };
  return { contexts: () => [ctx], newContext: async () => ctx, close: async () => {}, isConnected: () => true };
}

/**
 * THE attach for the read callers: v2 ⇒ the hub's tab (checked first, so a dead Chrome fails in ≤ 3 s with words);
 * off ⇒ Playwright's connectOverCDP exactly as before.
 */
export async function attachDebugChrome(pw: any, timeoutMs?: number, url = cdpUrl()): Promise<any> {
  if (!chromeV2()) return timeoutMs ? pw.chromium.connectOverCDP(url, { timeout: timeoutMs }) : pw.chromium.connectOverCDP(url);
  await hubTab();
  return hubBrowser();
}
