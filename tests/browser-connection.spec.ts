/**
 * tests/browser-connection.spec.ts — "the browser is not opening and losing connection" (2026-12-23, ops).
 *
 * Pins:
 *   1. cdp-resilient.ts — a long portal read reconnects when the debug Chrome connection drops (one reconnect shared by
 *      every worker, capped), and anything that is NOT a lost connection is thrown exactly as before.
 *   2. debug-chrome.ts holdChrome / chromeInUse — shadow mode sees a running pull as "in use" and never closes Chrome
 *      under it (before, only the hub's own tab counted, so a 20-min pull read 0).
 *   3. accessibility.ts — the storefront-check browser: visible or headless (hub.env + the Run dialog switch), started
 *      with Playwright's Chromium, then the installed Chrome / Edge; started again when it goes away mid-check.
 *
 * Pure logic + one local HTTP server — no browser, no portal.
 */
import { test, expect } from "@playwright/test";
import * as http from "http";
import { resilientPage, isConnectionLost } from "../tools/modules/cdp-resilient";
import { holdChrome, chromeInUse, portalCallsInFlight } from "../tools/modules/debug-chrome";
import {
  probeLaunchPlan, launchProbeBrowser, storeCheckVisible, setStoreCheckVisible, probeStorefronts, browserGone,
  type ProbeLaunch,
} from "../tools/modules/accessibility";

/* eslint-disable @typescript-eslint/no-explicit-any */
const CLOSED = "apiRequestContext.fetch: Target page, context or browser has been closed";

/** A fake Playwright page: `fetch` answers from `answer`, or throws `dead` once the page is marked dead. */
function fakePage(name: string) {
  const p = {
    name, dead: false, calls: 0,
    url: () => "https://example.invalid",
    goto: async () => null, waitForLoadState: async () => {},
    evaluate: async () => name,
    request: { fetch: async (u: string) => { p.calls++; if (p.dead) throw new Error(CLOSED); return { url: u, from: name }; } },
  };
  return p;
}

test.describe("a long portal read survives a dropped debug-Chrome connection", () => {
  test("the words for a lost connection — and only those", () => {
    expect(isConnectionLost(new Error(CLOSED))).toBe(true);
    expect(isConnectionLost(new Error("browserType.connectOverCDP: Browser has been closed"))).toBe(true);
    expect(isConnectionLost(new Error("Protocol error (Runtime.callFunctionOn): Target closed."))).toBe(true);
    expect(isConnectionLost(new Error("TimeoutError: apiRequestContext.fetch: Timeout 20000ms exceeded"))).toBe(false);
    expect(isConnectionLost(new Error("HTTP 500"))).toBe(false);
  });

  test("a dead page reconnects once and the call is tried again on the new page", async () => {
    const a = fakePage("a"), b = fakePage("b"), logs: string[] = [];
    let reconnects = 0;
    const r = resilientPage(a, async () => { reconnects++; return b; }, { log: m => logs.push(m), label: "Index run" });
    expect(await r.page.request.fetch("/1")).toEqual({ url: "/1", from: "a" });
    a.dead = true;
    expect(await r.page.request.fetch("/2")).toEqual({ url: "/2", from: "b" });
    expect(await r.page.evaluate(() => 0)).toBe("b");
    expect(reconnects).toBe(1); expect(r.reconnects()).toBe(1);
    expect(logs.join("\n")).toMatch(/Index run: lost the debug Chrome connection .*reconnecting \(1\/5\)/);
    expect(logs.join("\n")).toMatch(/reconnected/);
  });

  test("twenty workers on a dead page share ONE reconnect", async () => {
    const a = fakePage("a"), b = fakePage("b");
    a.dead = true;
    let reconnects = 0;
    const r = resilientPage(a, async () => { reconnects++; await new Promise(res => setTimeout(res, 30)); return b; });
    const got = await Promise.all(Array.from({ length: 20 }, (_, i) => r.page.request.fetch(`/${i}`)));
    expect(got.every((g: any) => g.from === "b")).toBe(true);
    expect(reconnects).toBe(1);
  });

  test("not a lost connection (a timeout, an HTTP error) is thrown as before — no reconnect", async () => {
    const a = fakePage("a");
    a.request.fetch = async () => { throw new Error("TimeoutError: Timeout 20000ms exceeded"); };
    let reconnects = 0;
    const r = resilientPage(a, async () => { reconnects++; return fakePage("b"); });
    await expect(r.page.request.fetch("/x")).rejects.toThrow(/Timeout/);
    expect(reconnects).toBe(0);
  });

  test("reconnects are capped; past the cap the original error is thrown (the row reads UNKNOWN as before)", async () => {
    const logs: string[] = [];
    const dead = () => { const p = fakePage("dead"); p.dead = true; return p; };
    const r = resilientPage(dead(), async () => dead(), { maxReconnects: 2, log: m => logs.push(m) });
    for (let i = 0; i < 4; i++) await expect(r.page.request.fetch("/x")).rejects.toThrow(/has been closed/);
    expect(r.reconnects()).toBe(2);
    expect(logs.join("\n")).toMatch(/2 reconnects used, the rest of this run reads UNKNOWN/);
  });

  test("a reconnect that fails throws the original error, and the next lost call may try again", async () => {
    const a = fakePage("a"); a.dead = true;
    let n = 0;
    const r = resilientPage(a, async () => { if (++n === 1) throw new Error("Could not attach"); return fakePage("b"); });
    await expect(r.page.request.fetch("/1")).rejects.toThrow(/has been closed/);
    expect(await r.page.request.fetch("/2")).toEqual({ url: "/2", from: "b" });
  });
});

test.describe("shadow mode sees a running pull as Chrome in use", () => {
  test("holdChrome counts until released; releasing twice is harmless", () => {
    const before = chromeInUse();
    const r1 = holdChrome(), r2 = holdChrome();
    expect(chromeInUse()).toBe(before + 2);
    expect(portalCallsInFlight()).toBe(0);   // the hub's tab alone still reads idle — the form attach is not slowed
    r1(); r1();
    expect(chromeInUse()).toBe(before + 1);
    r2();
    expect(chromeInUse()).toBe(before);
  });
});

test.describe("the storefront-check browser: visible or headless, and how it starts", () => {
  test.afterEach(() => { setStoreCheckVisible(null); delete process.env.HUB_STORE_CHECK_BROWSER; });

  test("default headless; HUB_STORE_CHECK_BROWSER=visible shows it; the Run switch overrides until reset", () => {
    delete process.env.HUB_STORE_CHECK_BROWSER;
    expect(storeCheckVisible()).toBe(false);
    process.env.HUB_STORE_CHECK_BROWSER = "visible";
    expect(storeCheckVisible()).toBe(true);
    setStoreCheckVisible(false);
    expect(storeCheckVisible()).toBe(false);
    setStoreCheckVisible(null);
    expect(storeCheckVisible()).toBe(true);
  });

  test("the plan: Playwright Chromium twice, then installed Chrome, then Edge — all with the same visibility", () => {
    const hidden = probeLaunchPlan(false), shown = probeLaunchPlan(true);
    expect(hidden.map(p => p.channel ?? "bundled")).toEqual(["bundled", "bundled", "chrome", "msedge"]);
    expect(hidden.every(p => p.headless)).toBe(true);
    expect(shown.every(p => !p.headless)).toBe(true);
    expect(shown[0].label).toMatch(/visible/);
  });

  test("Playwright's Chromium refused twice → the installed Chrome is used, and the log says so", async () => {
    const tried: ProbeLaunch[] = [], logs: string[] = [];
    const b = await launchProbeBrowser(m => logs.push(m), async o => {
      tried.push(o);
      if (!o.channel) throw new Error("browserType.launch: Target page, context or browser has been closed");
      return { via: o.channel } as any;
    }, 1, probeLaunchPlan(true));
    expect(b).toEqual({ via: "chrome" });
    expect(tried.map(t => t.headless)).toEqual([false, false, false]);
    expect(logs.at(-1)).toMatch(/started with installed Google Chrome \(visible\)/);
  });

  test("browserGone: a closed browser is not the store's fault", () => {
    expect(browserGone(new Error("browser.newContext: Target page, context or browser has been closed"))).toBe(true);
    expect(browserGone(new Error("page.goto: net::ERR_NAME_NOT_RESOLVED"))).toBe(false);
  });

  test("the check browser goes away mid-check → started again, the store is checked on the new one", async () => {
    // A local storefront so the HTTP pre-filter passes; the fake browser decides the rest.
    const srv = http.createServer((_, res) => { res.writeHead(200, { "content-type": "text/html" }); res.end("<html><title>Shop</title><body>Products</body></html>"); });
    await new Promise<void>(r => srv.listen(0, "127.0.0.1", () => r()));
    const port = (srv.address() as any).port;
    try {
      let launches = 0;
      const browserN = (n: number) => ({
        newContext: async () => {
          if (n === 1) throw new Error("browser.newContext: Target page, context or browser has been closed");
          return { newPage: async () => ({ goto: async () => { throw new Error("page.goto: boom from the new browser"); } }), close: async () => {} };
        },
        close: async () => {},
      });
      const logs: string[] = [];
      const got = await probeStorefronts([{ adID: "local-shop", url: `https://example.invalid` }], {
        concurrency: 1, log: m => logs.push(m), launch: async () => browserN(++launches) as any,
      });
      expect(launches).toBe(2);
      const r = got.get("local-shop")!;
      expect(r.verdict).toBe("REVIEW");                       // never a verdict about the store from a broken browser
      expect(r.reason).not.toMatch(/has been closed/);         // the store WAS tried on the new browser
      expect(logs.join("\n")).toMatch(/the browser went away .*starting it again \(1\/3\)/);
      expect(logs.join("\n")).toMatch(/started again 1×/);
    } finally { srv.close(); }
  });
});

// ── Manual tools never run in a hidden Chrome (2026-12-23, ops: "Final Email and Script Email send is not working …
//    all manual tools should not be headless") ──
import * as fs from "fs";
import * as path from "path";
import { markShownForManual, shadowStatus, _resetShadow } from "../tools/modules/chrome-shadow";
test.describe("manual tools put the debug Chrome on screen before their first Analytics page", () => {
  const src = (f: string) => fs.readFileSync(path.join(__dirname, "..", "tools", "modules", f), "utf8");
  test("Email Tools (Final / Script / Follow-up): ensureVisibleChrome before the Analytics tab is attached", () => {
    const s = src("email-ledger.ts"), body = s.slice(s.indexOf("async function autoClean("));
    expect(body.indexOf("ensureVisibleChrome(")).toBeGreaterThan(0);
    expect(body.indexOf("ensureVisibleChrome(")).toBeLessThan(body.indexOf("attachClarityTab()"));
  });
  test("the Script send: ensureVisibleChrome before the first Script page; not shown ⇒ NOT SENT, nothing clicked", () => {
    const s = src("mcp-validation.ts"), at = s.indexOf('ensureVisibleChrome("Script email"');
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(s.indexOf("sendScriptOne(a, { openPage: openScriptPage"));
    expect(s.slice(at, at + 400)).toMatch(/NOT SENT", detail: `nothing clicked/);
  });
  test("Ready for Merchant: ensureVisibleChrome before its own tab opens", () => {
    const s = src("rfm-offwaitlist.ts"), at = s.indexOf('ensureVisibleChrome("Ready for Merchant"');
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(s.indexOf('CdpTab.open("about:blank")'));
  });
  test("shadow mode says the window is on screen for a manual tool (only when shadow mode is on)", () => {
    _resetShadow();
    delete process.env.HUB_CHROME_HIDDEN;
    markShownForManual("Final Email");
    expect(shadowStatus().state).toBe("off");
    process.env.HUB_CHROME_HIDDEN = "headless";
    try {
      markShownForManual("Final Email");
      expect(shadowStatus().state).toBe("manual");
      expect(shadowStatus().why).toMatch(/manual tools never run hidden.*\(Final Email\)/);
    } finally { delete process.env.HUB_CHROME_HIDDEN; _resetShadow(); }
  });
});

// 2026-12-24 (live): "Chrome is auto-launched with --remote-debugging-port=9222, but the debug browser is not opening" —
// an old process that still owns the debug profile swallows every new start. Only DEBUG-profile top-level processes count.
import { parseDebugChromeProcesses } from "../tools/modules/product-index";
test.describe("the processes that own the debug profile", () => {
  const P = "C:\\Users\\yk\\AppData\\Local\\Temp\\chrome-debug-rfm";
  test("a hidden (headless) debug Chrome and a windowed one are found; renderers and the person's own Chrome are not", () => {
    const json = JSON.stringify([
      { ProcessId: 11, Name: "chrome.exe", CommandLine: `"chrome.exe" --remote-debugging-port=9222 --headless=new --user-data-dir=${P} https://example.invalid` },
      { ProcessId: 12, Name: "chrome.exe", CommandLine: `"chrome.exe" --type=renderer --user-data-dir=${P}` },
      { ProcessId: 13, Name: "msedge.exe", CommandLine: `"msedge.exe" --remote-debugging-port=9222 --user-data-dir=${P}` },
      { ProcessId: 14, Name: "chrome.exe", CommandLine: `"chrome.exe" --profile-directory=Default` },
    ]);
    expect(parseDebugChromeProcesses(json)).toEqual([
      { pid: 11, headless: true, port9222: true, exe: "chrome.exe" },
      { pid: 13, headless: false, port9222: true, exe: "msedge.exe" },
    ]);
  });
  test("one process (PowerShell answers an object, not an array) and unreadable output", () => {
    expect(parseDebugChromeProcesses(JSON.stringify({ ProcessId: 7, Name: "chrome.exe", CommandLine: `chrome.exe --user-data-dir=${P}` })))
      .toEqual([{ pid: 7, headless: false, port9222: false, exe: "chrome.exe" }]);
    expect(parseDebugChromeProcesses("")).toEqual([]);
    expect(parseDebugChromeProcesses("not json")).toEqual([]);
  });
});
