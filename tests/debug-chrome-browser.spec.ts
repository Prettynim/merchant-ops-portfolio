/**
 * tests/debug-chrome-browser.spec.ts — HUB_CHROME=v2 (debug-chrome.ts), end to end, hermetic.
 *
 * 2026-12-18, ops: "Can we redesign the calling debug mechanism? sometimes the process is stuck due to debug and reload".
 * A local fake portal + a headless Chromium on its OWN debug port (never 9222, never the user's Chrome). Pins: the health
 * check answers without an attach · portal reads go through the hub's OWN tab and never touch or navigate another tab ·
 * a stuck call ends at its deadline and the next call works on a fresh tab · a POST carries Referer + its JSON body ·
 * off / demo keep the classic path.
 */
import { test, expect, chromium, type Browser } from "@playwright/test";
import * as http from "http";
import type { AddressInfo } from "net";

const DEBUG_PORT = 9339;
let server: http.Server, browser: Browser, portal = "";
const seen: { url: string; method: string; referer: string; body: string }[] = [];

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = ""; req.on("data", c => body += c);
    req.on("end", () => {
      seen.push({ url: req.url ?? "", method: req.method ?? "", referer: String(req.headers.referer ?? ""), body });
      const u = new URL(req.url ?? "/", "https://example.invalid");
      if (u.pathname === "/portal/brands") { res.writeHead(200, { "content-type": "text/html" }); res.end("<html><body>portal</body></html>"); return; }
      if (u.pathname === "/portal-api/merchants") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ totalCount: u.searchParams.get("status") === "Shipped" ? 155 : 7, items: [] })); return; }
      if (u.pathname === "/portal-api/slow") return;   // never answers
      if (u.pathname === "/portal-api/echo") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ got: body })); return; }
      res.writeHead(404); res.end();
    });
  });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  portal = `https://example.invalid) as AddressInfo).port}`;
  process.env.MERCHANTPORTAL_BASE_URL = portal;
  process.env.PORTAL_CDP_URL = `https://example.invalid`;
  process.env.HUB_CHROME = "v2";
  delete process.env.HUB_DEMO;
  browser = await chromium.launch({ args: [`--remote-debugging-port=${DEBUG_PORT}`] });
});
test.afterAll(async () => {
  const dc = require("../tools/modules/debug-chrome") as typeof import("../tools/modules/debug-chrome");
  await dc.dropHubTab();
  await browser?.close();
  server?.close();
  delete process.env.HUB_CHROME;
});

test("health: ready without an attach; a closed port is 'not running', in words", async () => {
  const dc = require("../tools/modules/debug-chrome") as typeof import("../tools/modules/debug-chrome");
  const h = await dc.chromeHealth();
  expect(h).toMatchObject({ state: "ready", glic: false });
  process.env.PORTAL_CDP_URL = "https://example.invalid";
  try { expect(await dc.chromeHealth(1000)).toMatchObject({ state: "not_running", why: "The debug Chrome is not running — start it from Run" }); }
  finally { process.env.PORTAL_CDP_URL = `https://example.invalid`; }
});

test("a read goes through the hub's OWN tab: the sizes come back and the user's tab is never touched", async () => {
  const userTab = await (await browser.newContext()).newPage();
  await userTab.goto(`${portal}/portal/brands?mine=1`);
  const { countBrandFilters } = require("../tools/modules/product-index") as typeof import("../tools/modules/product-index");
  const r = await countBrandFilters([{ key: "a", qs: "status=Shipped" }, { key: "b", qs: "status=Flighting" }]);
  expect(r).toEqual({ counts: { a: 155, b: 7 } });
  expect(userTab.url()).toBe(`${portal}/portal/brands?mine=1`);
  expect(seen.filter(s => s.url.startsWith("/portal/brands?mine=1"))).toHaveLength(1);   // loaded once by the test, never again
});

test("a stuck call ends at its deadline; the tab is reset and the next call works", async () => {
  const dc = require("../tools/modules/debug-chrome") as typeof import("../tools/modules/debug-chrome");
  const t0 = Date.now();
  await expect(dc.portalFetch(`${portal}/portal-api/slow`, { timeoutMs: 1500 })).rejects.toThrow(/timed out after 2 s|timed out after 1 s/);
  expect(Date.now() - t0).toBeLessThan(8000);
  const ok = await dc.portalFetch(`${portal}/portal-api/merchants?status=Shipped&page=1&pageSize=1`, { timeoutMs: 5000 });
  expect(JSON.parse(ok.text).totalCount).toBe(155);
});

test("a POST from the hub's page carries Referer (the portal refuses one without) and its JSON body", async () => {
  const dc = require("../tools/modules/debug-chrome") as typeof import("../tools/modules/debug-chrome");
  const r = await dc.hubPage().request.fetch(`${portal}/portal-api/echo`, { method: "POST", data: { advertiserIds: ["sample-store.example"] }, timeout: 5000 });
  expect(r.status()).toBe(200);
  const hit = seen.filter(s => s.url === "/portal-api/echo").pop()!;
  expect(hit.referer).toContain(portal);
  expect(JSON.parse(hit.body)).toEqual({ advertiserIds: ["sample-store.example"] });
});

test("the portal FORM pages still get a real Playwright tab of their own (playwrightFormUi), never the user's", async () => {
  const dc = require("../tools/modules/debug-chrome") as typeof import("../tools/modules/debug-chrome");
  const { playwrightFormUi } = require("../tools/modules/portal-forms") as typeof import("../tools/modules/portal-forms");
  const before = browser.contexts().flatMap(c => c.pages()).length;
  const ui = await playwrightFormUi(dc.hubPage(), 2000);
  await ui.open(`${portal}/portal/brands?form=1`);
  expect(await ui.textareaCount()).toBe(0);   // the fake page has no form — the point is that the tab opened and loaded
  expect(seen.some(s => s.url === "/portal/brands?form=1")).toBe(true);
  await ui.close?.();
  expect(browser.contexts().flatMap(c => c.pages()).length).toBe(before);   // closed after the submit, as before
});

test("the Merchant Fixer and the read callers no longer attach on their own", () => {
  const fs = require("fs") as typeof import("fs"), path = require("path") as typeof import("path");
  for (const f of ["merchant-fixer.ts", "email-ledger.ts"]) {
    const s = fs.readFileSync(path.join(__dirname, "..", "tools", "modules", f), "utf8");
    expect([f, (s.match(/attachDebugChrome\(/g) || []).length]).toEqual([f, 1]);
  }
  // The one classic attach left on purpose: Email Tools' Analytics tab (it navigates Analytics pages — a real page is needed).
  const el = fs.readFileSync(path.join(__dirname, "..", "tools", "modules", "email-ledger.ts"), "utf8");
  expect((el.match(/chromium\.connectOverCDP\(/g) || []).length).toBe(1);
});

test("off by default; demo mode always keeps the classic path", async () => {
  const dc = require("../tools/modules/debug-chrome") as typeof import("../tools/modules/debug-chrome");
  const keep = process.env.HUB_CHROME;
  try {
    delete process.env.HUB_CHROME; expect(dc.chromeV2()).toBe(false);
    process.env.HUB_CHROME = "v2"; process.env.HUB_DEMO = "1"; expect(dc.chromeV2()).toBe(false);
  } finally { process.env.HUB_CHROME = keep; delete process.env.HUB_DEMO; }
});
