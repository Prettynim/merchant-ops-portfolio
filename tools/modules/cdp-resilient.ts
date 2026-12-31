/**
 * tools/modules/cdp-resilient.ts — a long portal read that SURVIVES a dropped debug-Chrome connection (2026-12-23, ops:
 * "the browser is not opening and losing connection").
 *
 * Why. The list pull (fetchMcpBrands) and the index run (enrichProductIndex) attach ONCE and then read through that one
 * page for 20–30 minutes. When the debug Chrome's tab is closed or reloaded, Chrome is restarted, or the CDP socket
 * drops, Playwright throws "Target page, context or browser has been closed" on EVERY later request — every merchant after
 * the drop read UNKNOWN, and nothing reconnected.
 *
 * What this does. `resilientPage(first, reconnect)` hands the caller a stand-in for the Playwright Page with the members
 * those two callers use (request.fetch · evaluate · url · goto · waitForLoadState). A call that fails because the
 * CONNECTION is gone (`isConnectionLost`) attaches again — ONE reconnect at a time, shared by every worker that hit the same
 * dead page — and is tried once more on the new page. Anything else (a timeout, HTTP 4xx/5xx, a page error) is thrown
 * exactly as before. Reconnects are capped (`maxReconnects`); past the cap the original error is thrown and the row reads
 * UNKNOWN as it always did — never a verdict.
 *
 * `holdChrome()` (debug-chrome.ts) is taken for the life of the page so shadow mode never closes Chrome under a run.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

/** Playwright's words for "the browser / tab / socket under this call is gone" — a reconnect can help. */
// + HUB_CHROME=v2's own words (cdp-raw.ts / debug-chrome.ts, 2026-12-29: 4 merchants read UNKNOWN on these and were never asked again).
export const CONNECTION_LOST_RE =
  /Target page, context or browser has been closed|Target closed|Browser has been closed|browser has disconnected|Session closed|Protocol error.*(?:closed|detached)|WebSocket is not open|socket hang up|Connection closed|has been closed|the Chrome tab closed|socket gone|the hub's Chrome tab was reset/i;
export const isConnectionLost = (e: unknown): boolean =>
  CONNECTION_LOST_RE.test(String((e as Error)?.message ?? e));

export interface ResilientOpts {
  /** Reconnects allowed over the page's life (default 5). */
  maxReconnects?: number;
  log?: (msg: string, cls?: "ok" | "err" | "info" | "warn") => void;
  /** What this page is for, for the log line ("Index run", "List pull"). */
  label?: string;
}

/** The stand-in plus a way to read how often it reconnected and to let go of the shadow-mode hold. */
export interface ResilientPage {
  page: any;
  reconnects(): number;
  release(): void;
}

/**
 * Wrap `first` so a lost connection reconnects (via `reconnect`, which returns a NEW page on the portal) and the call
 * is tried once more. `hold`/`unhold` mark Chrome as in use for shadow mode (default: no-op, for the unit tests).
 */
export function resilientPage(first: any, reconnect: () => Promise<any>, opts: ResilientOpts & { hold?: () => () => void } = {}): ResilientPage {
  const max = opts.maxReconnects ?? 5, log = opts.log ?? (() => { /* silent */ }), label = opts.label ?? "Portal read";
  let cur = first, gen = 0, count = 0, pending: Promise<void> | null = null, gaveUp = false;
  const release = opts.hold ? opts.hold() : () => { /* nothing held */ };
  let released = false;

  /** Reconnect once for generation `seen`; a worker that failed on an OLD page just waits for the new one. */
  const renew = async (seen: number, why: unknown): Promise<boolean> => {
    if (gen !== seen) return true;              // someone already reconnected after this call started
    if (pending) { await pending.catch(() => {}); return gen !== seen; }
    if (gaveUp || count >= max) {
      if (!gaveUp) log(`${label}: the debug Chrome connection was lost again — ${max} reconnects used, the rest of this run reads UNKNOWN`, "err");
      gaveUp = true;
      return false;
    }
    count++;
    log(`${label}: lost the debug Chrome connection (${String((why as Error)?.message ?? why).split("\n")[0].slice(0, 120)}) — reconnecting (${count}/${max})…`, "warn");
    pending = (async () => {
      cur = await reconnect();
      gen++;
      log(`${label}: reconnected to the debug Chrome — carrying on`, "ok");
    })();
    try { await pending; return true; }
    catch (e) { log(`${label}: reconnect failed — ${String((e as Error)?.message ?? e).split("\n")[0].slice(0, 160)}`, "err"); return false; }
    finally { pending = null; }
  };

  /** Run `fn` on the current page; on a lost connection reconnect once and run it again on the new page. */
  const call = async <T>(fn: (p: any) => Promise<T>): Promise<T> => {
    if (pending) await pending.catch(() => {});
    const seen = gen;
    try { return await fn(cur); }
    catch (e) {
      if (!isConnectionLost(e)) throw e;
      if (!(await renew(seen, e))) throw e;
      return fn(cur);
    }
  };

  const page = {
    url: () => cur.url(),
    goto: (u: string, o?: any) => call(p => p.goto(u, o)),
    waitForLoadState: (s?: any, o?: any) => call(p => p.waitForLoadState(s, o)),
    evaluate: (fn: any, arg?: any) => call(p => p.evaluate(fn, arg)),
    request: { fetch: (u: string, o?: any) => call(p => p.request.fetch(u, o)) },
  };
  return {
    page,
    reconnects: () => count,
    release: () => { if (!released) { released = true; release(); } },
  };
}
