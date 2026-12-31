// Redesign Phase 2 (docs/redesign/SPEC.md §2.3) — the review sheet in a real browser, HERMETIC: the /next
// files are served from disk and every hub route is a fixture (page.route), so nothing reaches a hub,
// a portal or Analytics. Pins: a write needs the server's review first; only the ticked merchants are
// sent; the token sent is the one the review returned; a short press sends nothing; the server's
// refusal is shown verbatim; a read-only viewer gets no write button.
import { test, expect, type Page } from "@playwright/test";
import * as fs from "fs";
import * as path from "path";

const APP = path.join(__dirname, "..", "tools", "public", "app");
const BASE = "https://example.invalid";
const TYPES: Record<string, string> = { ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".woff2": "font/woff2", ".html": "text/html" };

const walk = (adID: string, next: object) => ({ adID, platform: "Shopify", state: "Shipped", band: "P1", ordered: [], outside: [], next });
const QUEUE = { loaded: true, indexed: true, milvusFiredToday: 0, milvusCap: 20,
  walk: [walk("a1", { group: "Product Ingestion", key: "ProductIngestion", action: "retrigger_step", approval: "batch", kind: "missing" }),
         walk("a6", { group: "Collection Ingestion", key: "CollectionIngestion", action: "retrigger_step", approval: "batch", kind: "missing" }),
         walk("a2", { group: "VectorIndex Product Index", key: "MilvusProductIndexCreation", action: "retrigger_step", approval: "single", kind: "failed" }),
         { adID: "s1", platform: "Shopify", state: "Shipped", band: "P1", ordered: [], outside: [], stop: { code: "no_key", why: "IndexingVerified has no key" } }],
  readiness: [], move: [], preOnboarding: [], readyForMerchant: [], retest: [] };
const item = (adID: string) => ({ adID, issue: `Product Ingestion — never triggered (${adID})`, evidence: ["MerchantPortal state: Shipped"], request: `POST /portal-api/merchants/retrigger-onboarding-step {advertiserId:"${adID}"}` });

interface Hub { today?: object; ru?: object; sb?: object; last?: object; queue?: object; hist?: object; done?: object[]; probe?: object; posts: { url: string; body: any }[]; mode: object; fire: { status: number; body: object }; events?: object[]; eventsAfter?: string[]; wh?: object; emSent?: string[]; emLedgerBroken?: boolean; acRows?: object[]; trSites?: object[]; guard?: object | null; dayReport?: object; shadow?: object }

async function open(page: Page, hub: Hub) {
  await page.route(`${BASE}/**`, async route => {
    const req = route.request(), u = new URL(req.url()), p = u.pathname;
    const json = (body: object, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (req.method() === "POST") {
      let body: any = {}; try { body = JSON.parse(req.postData() || "{}"); } catch { body = { raw: true }; }
      hub.posts.push({ url: p, body });
      if (p === "/mcp/fix-queue/review") return json({ token: "tok-1", kind: body.kind, items: body.items.map(item), expiresAt: "2026-12-12T10:15:00Z" });
      if (p === "/mcp/fix-queue/fire") return json(hub.fire.body, hub.fire.status);
      // Parity 4e: the two classic write paths' own reviews (the server builds the list).
      if (p === "/mf/review") return json({ token: "tok-mf", kind: "mf_run", items: [item("b1")], expiresAt: "2026-12-14T10:15:00Z", segment: "Bug Fixing · MCP" });
      if (p === "/rfm/review") return json({ token: "tok-rfm", kind: "rfm_list", items: body.adIds.map(item), refused: [], expiresAt: "2026-12-14T10:15:00Z" });
      if (p === "/mcp/live") return json({ started: true });
      if (p === "/mcp/fix-queue/move") return json({ started: true });
      if (p === "/mcp/fix-queue/done-check") return json({ started: true, count: body.items.length });
      if (p.endsWith("-probe")) return json(hub.probe ?? { started: true, targets: 3 });
      if (p === "/mcp/skip-webhooks") return json({ ok: true, running: true });
      if (p === "/mcp/fix-queue/escalations/record") return json({ recorded: body.keys, skipped: [] });
      if (["/sc/lookup", "/sm/lookup", "/mf/run", "/rfm/run"].includes(p)) return json({ started: true });
      if (["/tr/run", "/tr/resolve", "/tr/sites", "/ss/run", "/ss/manual"].includes(p)) return json({ ok: true });
      if (p === "/ac/scan") return json({ ok: true, count: body.urls.length, flight: body.flight });
      if (p === "/em/auto") return json({ status: "clean", message: "Clean: the Analytics tab is open on it", rounds: [] });
      if (p === "/em/mark") { (hub.emSent ??= []).push(...body.ids); return json({ added: body.ids.length, kept: 0 }); }
      if (p === "/mf/webhooks/check" || p === "/mf/webhooks/register") return json(hub.wh ?? {}, 200);
      return json({ error: "not in this fixture" }, 404);
    }
    if (p === "/classic") return route.fulfill({ contentType: "text/html", body: fs.readFileSync(path.join(APP, "..", "hub.html")) });
    if (p === "/" || p === "/next" || p === "/next/") return route.fulfill({ contentType: "text/html", body: fs.readFileSync(path.join(APP, "index.html")) });
    if (p.startsWith("/next/")) return route.fulfill({ contentType: TYPES[path.extname(p)] ?? "text/plain", body: fs.readFileSync(path.join(APP, p.slice(6))) });
    if (p === "/hub/mode") return json(hub.mode);
    // The SSE stream: held until the lookup is POSTed, then the fixture's events (no reconnect).
    if (p === "/events") {
      for (let i = 0; i < 100 && !hub.posts.some(x => (hub.eventsAfter ?? ["/sc/lookup"]).includes(x.url)); i++) await new Promise(r => setTimeout(r, 50));
      return route.fulfill({ contentType: "text/event-stream", body: "retry: 999999\n\n" + (hub.events ?? []).map(e => `data: ${JSON.stringify(e)}\n\n`).join("") });
    }
    if (p === "/mcp/status") return json({ dataset: "mcp", loadedAt: "2026-12-12T07:45:00", hasIndex: true, running: false, ...(hub.shadow ? { chromeShadow: hub.shadow } : {}) });
    if (p === "/mcp/fix-queue") return json(hub.queue ?? QUEUE);
    if (p === "/mcp/last") return json(hub.last ?? { parsed: null, index: null });
    if (p === "/mcp/daily-report" && hub.dayReport) return json(hub.dayReport);
    if (p === "/mcp/today") return json(hub.today ?? { ready: false, note: "No dataset loaded." });
    if (p === "/mcp/real-unsafe") return json(hub.ru ?? { ready: false });
    if (p === "/mcp/safety-block") return json(hub.sb ?? { loaded: false });
    if (p === "/mcp/fix-queue/run") return json({ run: null, moves: [], preJobs: [], rfm: null });
    if (p === "/mcp/fix-queue/history") return json(hub.hist ?? { day: "2026-12-12", rows: [], counts: {}, stateRead: true, rfmLedgerRead: true });
    if (p === "/mcp/merchants") return json({ loaded: true, indexed: true, pulled: 3, rows: [] });
    if (p === "/mcp/check-cdp") return json({ ready: true });
    if (p === "/ss/skiplist") return json({ entries: [{ domain: "skip.com", reason: "flighting", source: "manual" }] });
    if (p === "/tr/sites") return json(hub.trSites ?? []);
    if (p === "/tr/status") return json({ running: false, rows: 0, sites: (hub.trSites ?? []).length });
    if (p === "/ac/results") return json({ running: false, results: hub.acRows ?? [] });
    if (p === "/em/streams") return json({ streams: [{ id: "final", type: "final", label: "Final Email", enabled: true, status: "Merchant Testing", population: "Every merchant in Merchant Testing", base: "https://example.invalid" }] });
    if (p === "/em/ledger") return hub.emLedgerBroken ? json({ error: "email-sent.json could not be read" }, 500) : json({ type: "final", sent: ["a.com", ...(hub.emSent ?? [])], rejected: [] });
    if (p === "/guard/status") return hub.guard === null ? json({ error: "ledger unreadable" }, 500)
      : json(hub.guard ?? { config: { maxRunsPerDay: 1, hourlyCap: 15, cooldownHours: 2, minDelayMs: 4000 }, hourlyUsed: 3, writeRunsToday: { "merchant-fixer": 1 } });
    if (p === "/mf/segments") return json({ segments: [{ key: "mcp", label: "MCP — all states", band: null }, { key: "bug_fixing_mcp", label: "Bug Fixing · MCP", band: 5 }] });
    if (p === "/mf/segment-count") return json({ upperBound: u.searchParams.get("segment") === "mcp" ? 3412 : null, bulk: false });
    if (p === "/mcp/datasets" && hub.dsFail && hub.dsFail-- > 0) return json({ error: "hub busy" }, 503);
    if (p === "/mcp/live-count" && hub.cdpDown) { (hub.counts ??= []).push(u.searchParams.get("dataset")); return json({ dataset: u.searchParams.get("dataset"), upperBound: null, note: "Error: browserType.connectOverCDP: connect ECONNREFUSED 127.0.0.1:9222" }); }
    if (p === "/mcp/datasets") return json({ datasets: [{ key: "mcp", label: "MCP Only", daily: true, persist: true }, { key: "x", label: "Not daily", daily: false }] });
    if (p === "/mcp/live-count") return json({ dataset: "mcp", upperBound: 3412, suggestedParts: 1 });
    if (p === "/mcp/parts") return json({ dataset: null, parts: 1, done: [], incomplete: [], running: [], notLoaded: [] });
    if (p === "/mcp/fix-queue/escalations") return json({ done: hub.done ?? [], recordReadable: true, recorded: [], candidates: [
      { key: "s1|no_key|IndexingVerified", adID: "s1", platform: "Shopify", owner: "Nada Kamel", team: "Shopify", kind: "no_key", issue: "No portal key", step: "IndexingVerified", evidence: "x" }] });
    return route.fulfill({ status: 404, body: "" });
  });
  await page.goto(`${BASE}/next`);
}
const newHub = (over: Partial<Hub> = {}): Hub => ({ posts: [], mode: { readOnly: false, writesOff: false }, fire: { status: 200, body: { started: true, items: 1 } }, ...over });
const hold = async (page: Page) => {
  const b = page.locator(".sheet .hold").boundingBox().then(x => x!);
  const box = await b;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
};

test.describe("redesign Phase 2 — review sheet (hermetic browser)", () => {
  test("POSITIVE: review first, then hold sends ONLY the ticked merchants with the review's token", async ({ page }) => {
    const hub = newHub();
    await open(page, hub);
    await page.getByRole("button", { name: "Retrigger next steps", exact: true }).click();
    const sheet = page.getByRole("dialog", { name: "Review" });
    await expect(sheet).toBeVisible();
    expect(hub.posts).toEqual([{ url: "/mcp/fix-queue/review", body: { kind: "walk", items: ["a1", "a6"] } }]);
    await expect(sheet).toContainText("Product Ingestion — never triggered (a6)");   // the SERVER's words
    await sheet.locator(".rr", { hasText: "a6" }).locator("input").uncheck();
    await hold(page);
    await expect(sheet.getByRole("status")).toBeVisible({ timeout: 4000 });   // 2026-12-17: the sheet stays and follows the send
    await page.mouse.up();
    await expect.poll(() => hub.posts.length).toBe(2);
    expect(hub.posts[1]).toEqual({ url: "/mcp/fix-queue/fire", body: { confirm: "SEND", reviewToken: "tok-1", priorities: [1, 2, 3],
      items: [{ adID: "a1", key: "ProductIngestion", action: "retrigger_step" }], milvusApproved: [] } });
  });

  // VectorIndex rows start TICKED since 2026-12-16 (ops, #106: the card is the review; each build counts toward the cap).
  test("NEGATIVE: a short press sends nothing; a VectorIndex sheet with its row unticked cannot send", async ({ page }) => {
    const hub = newHub();
    await open(page, hub);
    await page.getByRole("button", { name: "Retrigger next steps", exact: true }).click();
    await page.locator(".sheet .hold").click();   // press + release at once
    await expect(page.getByRole("dialog", { name: "Review" })).toBeVisible();
    await page.getByRole("button", { name: "Not now" }).click();
    expect(hub.posts.map(p => p.url)).toEqual(["/mcp/fix-queue/review"]);
    await page.getByRole("button", { name: "Rebuild indexes" }).click();
    await expect(page.locator(".sheet .hold")).toHaveText("Hold to rebuild search indexes");
    for (const box of await page.locator(".sheet .rr input").all()) await box.uncheck();
    await expect(page.locator(".sheet .hold")).toBeDisabled();
    await expect(page.locator(".sheet .hold")).toHaveText("Nothing ticked");
  });

  test("SHADOW: the header says whether the debug Chrome is hidden or waiting for a sign-in — only when shadow mode is on", async ({ page }) => {
    const off = newHub();
    await open(page, off);
    await expect(page.locator(".pill.shadow")).toHaveCount(0);
    const hub = newHub(); hub.shadow = { mode: "headless", state: "signing_in", why: "Not signed in — the debug Chrome is open on screen: sign in to MerchantPortal there; it hides itself once signed in" };
    await open(page, hub);
    const chip = page.locator(".pill.shadow");
    await expect(chip).toHaveText("Sign in to MerchantPortal — Chrome is on screen");
    expect(await chip.getAttribute("title")).toContain("it hides itself once signed in");
    hub.shadow = { mode: "headless", state: "hidden", why: "The debug Chrome runs hidden (shadow mode) — signed in to MerchantPortal" };
    await page.reload();
    await expect(page.locator(".pill.shadow")).toHaveText("Chrome hidden · signed in");
  });

  test("SIMPLE: a card shows title + buttons (its rules folded); the review says one sentence, the rules and request folded (2026-12-19)", async ({ page }) => {
    const hub = newHub();
    await open(page, hub);
    const how = page.locator(".card details.how").first();
    await expect(how).toBeVisible();
    await expect(how).not.toHaveAttribute("open", "");
    await expect(how.locator("p")).toBeHidden();
    await page.getByRole("button", { name: "Retrigger next steps", exact: true }).click();
    const sheet = page.getByRole("dialog", { name: "Review" });
    await expect(sheet.locator(".will .brief")).toHaveText("Each merchant is checked again right before sending — anything that changed is skipped.");
    const tech = sheet.locator(".will details.tech");
    await expect(tech).not.toHaveAttribute("open", "");
    await expect(tech.locator("pre")).toBeHidden();
    await tech.locator("summary").click();
    await expect(tech.locator("pre")).toContainText("POST ");                // the exact request is one click away
    expect(hub.posts.map(p => p.url)).toEqual(["/mcp/fix-queue/review"]);    // nothing sent
  });

  test("SIMPLE 2: Report opens on its numbers (report text + what the run read folded); Overview's explanations are hover text", async ({ page }) => {
    const text = "Merchant Issue Detection — DAILY report · 2026-12-18 (one day — not a week)\n\nMCP census\n• 4,300 MCP merchants";
    const hub = newHub({ dayReport: { title: "DAILY report · 2026-12-18 (one day — not a week)", text, html: "<div></div>" } });
    await open(page, hub);
    await page.getByRole("link", { name: "Report" }).click();
    await expect(page.locator(".rp-kpis")).toBeVisible();
    // The tiles come before the long report text, and the text is one click away (Copy still works without opening it).
    const order = await page.evaluate(() => { const k = document.querySelector(".rp-kpis")!, d = document.querySelector(".rp-dayrep")!;
      return !!(k.compareDocumentPosition(d) & Node.DOCUMENT_POSITION_FOLLOWING); });
    expect(order).toBe(true);
    await expect(page.locator(".rp-daytext")).toBeHidden();
    await page.locator("details.rp-textd > summary").click();
    await expect(page.locator(".rp-daytext")).toBeVisible();
    await expect(page.getByText("cards below the day table")).toHaveCount(0);
    await expect(page.getByText(/ROSE since its last run-day/)).toHaveCount(0);                    // alert rule: hover only
    await page.getByRole("link", { name: "Overview" }).click();
    await expect(page.getByText("worst blocker per merchant", { exact: false })).toHaveCount(0);   // on screen: gone
    await expect(page.locator(".ov-h b[title='Worst blocker per merchant']")).toHaveCount(1);       // …on hover instead
  });

  test("HEADER: nothing in the top bar is clipped or overlaps, at 1920 · 1366 · 1100 · 700 px, with the Chrome chip shown", async ({ page }) => {
    // 2026-12-19, ops: "the top bar truncates … make sure it does not overlap the bubble button".
    const hub = newHub({ shadow: { mode: "headless", state: "hidden", why: "signed in", at: "" } });
    await open(page, hub);
    for (const w of [1920, 1366, 1100, 700]) {
      await page.setViewportSize({ width: w, height: 600 });
      await expect(page.locator("header nav")).toBeVisible();
      const r = await page.evaluate(() => {
        const els = [...document.querySelectorAll("header .logo, header nav a, header .kbtn, header .pill, header #runbtn, header .clink, header .tbtn")]
          .filter(e => getComputedStyle(e).display !== "none" && (e as HTMLElement).offsetParent);
        const cut = els.filter(e => e.scrollWidth > e.clientWidth + 1).map(e => e.className || e.tagName);
        const over: string[] = [];
        for (let i = 0; i < els.length; i++) for (let j = i + 1; j < els.length; j++) {
          const a = els[i].getBoundingClientRect(), c = els[j].getBoundingClientRect();
          if (a.left < c.right - 1 && c.left < a.right - 1 && a.top < c.bottom - 1 && c.top < a.bottom - 1) over.push(`${els[i].className}|${els[j].className}`);
        }
        const h = document.querySelector("header")!;
        return { cut, over, hscroll: h.scrollWidth > h.clientWidth };
      });
      expect(r, `at ${w}px`).toEqual({ cut: [], over: [], hscroll: false });
    }
  });

  test("PHASE D: the glossary opens from Today and Ctrl K; Tools say Read only or Sends; Merchants filter by whose move", async ({ page }) => {
    const hub = newHub({});
    await open(page, hub);
    await expect(page.getByRole("region", { name: "Fleet today" })).toContainText("Merchant Issue Detection");
    await page.getByRole("button", { name: "What the words mean" }).click();
    const g = page.getByRole("dialog", { name: "What the words mean" });
    await expect(g).toContainText("UNKNOWN");
    await expect(g).toContainText("False error");
    await page.keyboard.press("Escape");
    await expect(g).toHaveCount(0);
    await page.keyboard.press("Control+k");
    await page.getByRole("textbox", { name: "Command" }).fill("glossary");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog", { name: "What the words mean" })).toBeVisible();
    await page.keyboard.press("Escape");
    await page.goto("https://example.invalid");
    await expect(page.locator(".tool", { hasText: "Check a list of merchants" })).toContainText("Read only");
    await expect(page.locator(".tool", { hasText: "Off-waitlist email" })).toContainText("Sends");
    await page.goto("https://example.invalid");
    await expect(page.getByRole("group", { name: "Whose move" }).getByRole("button", { name: /^Another team/ })).toBeVisible();
    expect(hub.posts).toEqual([]);
  });

  test("PHASE C: the hero is on Today only; empty lanes are narrow; History steps day by day; Details is Run statistics", async ({ page }) => {
    const hub = newHub({});
    await open(page, hub);
    await expect(page.getByRole("region", { name: "Fleet today" })).toBeVisible();
    const widths = await page.locator(".lane").evaluateAll(ls => ls.map(l => l.getBoundingClientRect().width));
    const empties = await page.locator(".lane.lane-empty").count();
    if (empties && empties < widths.length) expect(Math.max(...widths)).toBeGreaterThan(Math.min(...widths) * 1.5);
    for (const v of ["overview", "merchants", "details", "report", "history"]) {
      await page.goto(`https://example.invalid`);
      await expect(page.locator("main")).toBeVisible();
      await expect(page.getByRole("region", { name: "Fleet today" })).toHaveCount(0);
    }
    await page.goto("https://example.invalid");
    const dayBox = page.getByRole("textbox", { name: "Day" }).or(page.locator("input[aria-label=Day]"));
    const before = await dayBox.inputValue();
    await page.getByRole("button", { name: "Previous day" }).click();
    await expect.poll(() => dayBox.inputValue()).not.toBe(before);                      // one day back
    await page.goto("https://example.invalid");
    await expect(page.getByRole("heading", { name: "Run statistics (advanced)" })).toBeVisible();
    expect(hub.posts).toEqual([]);
  });

  test("PHASE A: Tab stays inside the Run dialog; Ctrl K starts on pages, never on a send; dark Start strip is readable; the bar shrinks after a run", async ({ page }) => {
    const hub = newHub({});
    await open(page, hub);
    // Focus trap — 20 Tabs never leave the dialog.
    await page.getByRole("button", { name: "Run a pull" }).click();
    const dlg = page.getByRole("dialog", { name: "Run a pull" });
    for (let i = 0; i < 20; i++) { await page.keyboard.press("Tab"); expect(await dlg.evaluate(d => d.contains(document.activeElement))).toBe(true); }
    await page.keyboard.press("Escape");
    // Ctrl K: the highlighted first item is a page, and a review action says it sends nothing yet.
    await page.keyboard.press("Control+k");
    const first = page.getByRole("option").first();
    await expect(first).toContainText("Go to Today");
    await page.keyboard.press("Escape");
    // Dark mode: the Start here strip text contrasts with its background (it was ~1.1:1).
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    const ratio = await page.getByRole("region", { name: "Start here" }).evaluate(el => {
      const rgb = (c: string) => (c.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
      const lum = ([r, g, b]: number[]) => { const f = (v: number) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
      let bgEl: Element | null = el, bg = "rgba(0, 0, 0, 0)";
      while (bgEl) { const c = getComputedStyle(bgEl).backgroundColor; if (!/rgba\(0, 0, 0, 0\)|transparent/.test(c) && !/, 0\.0?\d+\)$/.test(c)) { bg = c; break; } bgEl = bgEl.parentElement; }
      const a = lum(rgb(getComputedStyle(el.querySelector("li span")!).color)), b = lum(rgb(bg));
      return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    });
    expect(ratio).toBeGreaterThan(4.5);
    // The bar shrinks to its icon ~5 s after the run is done (nothing running in this fake hub).
    await expect(page.locator(".dock-min")).toBeVisible({ timeout: 9000 });
    expect(hub.posts).toEqual([]);
  });

  test("START HERE: a first visit shows three steps (pull done ✓); 'Got it' hides it for good; read-only viewers never see it", async ({ page }) => {
    const hub = newHub();
    await open(page, hub);
    const s = page.getByRole("region", { name: "Start here" });
    await expect(s).toBeVisible();
    await expect(s.locator("li").first()).toHaveClass(/ok/);                 // a pull is loaded in the fixture
    await expect(s.locator("li").nth(2)).toContainText("Hold the button to send");
    await s.getByRole("button", { name: "Got it" }).click();
    await expect(s).toBeHidden();
    await page.reload();
    await expect(page.getByRole("region", { name: "Start here" })).toHaveCount(0);
    expect(hub.posts).toEqual([]);
  });

  test("DOCK: minimize to a small icon and back, move it to a side — remembered across a reload (2026-12-18)", async ({ page }) => {
    const hub = newHub();
    await open(page, hub);
    const dock = page.locator(".dock");
    await expect(dock).toBeVisible();
    await page.getByRole("button", { name: "Minimize the progress bar" }).click();
    await expect(dock).toBeHidden();
    const icon = page.locator(".dock-min");
    await expect(icon).toBeVisible();
    { const b = await icon.boundingBox(); expect(b!.width).toBeLessThanOrEqual(56); expect(b!.height).toBeLessThanOrEqual(56); }
    expect(await icon.getAttribute("title")).toContain("click to open");   // the whole line is still there, on hover
    await page.reload();
    await expect(page.locator(".dock-min")).toBeVisible();                  // remembered
    await page.locator(".dock-min").click();
    await expect(dock).toBeVisible();
    // Move: centre → right → left → centre; a side dock is narrower and leaves the middle of the page free.
    const vw = page.viewportSize()!.width;
    await page.getByRole("button", { name: "Move the progress bar" }).click();
    { const b = (await dock.boundingBox())!; expect(b.x + b.width).toBeGreaterThan(vw - 30); expect(b.x).toBeGreaterThan(vw / 3); }
    await page.getByRole("button", { name: "Move the progress bar" }).click();
    { const b = (await dock.boundingBox())!; expect(b.x).toBeLessThan(30); expect(b.x + b.width).toBeLessThan(vw * 2 / 3); }
    await page.reload();
    { const b = (await page.locator(".dock").boundingBox())!; expect(b.x).toBeLessThan(30); }   // still on the left
    // Minimized from the left, the icon stays on the left; open puts the bar back where it was.
    await page.getByRole("button", { name: "Minimize the progress bar" }).click();
    { const b = (await page.locator(".dock-min").boundingBox())!; expect(b.x).toBeLessThan(30); }
    await page.locator(".dock-min").click();
    { const b = (await page.locator(".dock").boundingBox())!; expect(b.x).toBeLessThan(30); }
    await page.getByRole("button", { name: "Move the progress bar" }).click();
    { const b = (await page.locator(".dock").boundingBox())!; expect(Math.abs(b.x + b.width / 2 - vw / 2)).toBeLessThan(4); }
  });

  test("REFUSAL: the server's 403 sentence is shown verbatim, never hidden", async ({ page }) => {
    const hub = newHub({ fire: { status: 403, body: { error: "Portal writes are OFF in this copy (HUB_WRITES=off)" } } });
    await open(page, hub);
    await page.getByRole("button", { name: "Retrigger next steps", exact: true }).click();
    await hold(page);
    // The refusal is shown IN the sheet (it no longer closes on the hold), verbatim, and the sheet is closable.
    const sheet = page.getByRole("dialog", { name: "Review" });
    await expect(sheet.getByRole("status")).toContainText("Not sent — Portal writes are OFF in this copy (HUB_WRITES=off)", { timeout: 4000 });
    // 2026-12-17 (ops): the status line is a sentence — it wraps, never cut off on one line.
    { const st = await sheet.getByRole("status").evaluate(e => ({ ws: getComputedStyle(e).whiteSpace, over: e.scrollWidth - e.clientWidth }));
      expect(st.ws).toBe("normal"); expect(st.over).toBeLessThanOrEqual(1); }
    { const dock = await page.locator(".dock .t").evaluate(e => ({ ws: getComputedStyle(e).whiteSpace, clamp: getComputedStyle(e).webkitLineClamp }));
      // 2026-12-19 UX review: ONE line; the whole text on hover (title) and every field in Details.
      expect(dock.ws).toBe("normal"); expect(dock.clamp).toBe("1");
      expect((await page.locator(".dock .dock-text").getAttribute("title"))?.length ?? 0).toBeGreaterThan(0); }
    // 2026-12-18 (ops: "Progress bar can truncate all of texts — check / Log / Ctrl K"): the buttons are on their own row
    // under the text, so they never take its width.
    { const g = await page.locator(".dock").evaluate(d => {
        const t = d.querySelector(".dock-text")!.getBoundingClientRect(), b = [...d.querySelectorAll("button")].map(x => x.getBoundingClientRect());
        return { textBottom: t.bottom, buttonsTop: Math.min(...b.map(r => r.top)), textW: t.width, dockW: d.getBoundingClientRect().width };
      });
      expect(g.buttonsTop).toBeGreaterThanOrEqual(g.textBottom - 1);
      expect(g.textW).toBeGreaterThan(g.dockW * 0.85); }
    await page.mouse.up();
    await expect(sheet.getByRole("button", { name: "Back to the review" })).toBeVisible();
    await sheet.getByRole("button", { name: "Close" }).click();
    await expect(sheet).toBeHidden();
  });

  // 2026-12-17, ops (later): "minimize, auto-close when completed, and if failed then remain — keep adding work".
  const followHub = async (page: import("@playwright/test").Page, verdict: () => string | null) => {
    const hub = newHub({ fire: { status: 200, body: { started: true, queued: false, id: "job-9", items: 1 } } });
    await open(page, hub);
    await page.route(`${BASE}/mcp/fix-queue/run`, r => { const v = verdict(); r.fulfill({ contentType: "application/json", body: JSON.stringify({ moves: [], preJobs: [], rfm: null, queue: [],
      run: { id: "fq-1", jobId: "job-9", running: false, verifying: false, verifyAt: v ? "" : new Date(Date.now() + 60000).toISOString(), total: 1, note: "",
        rows: [{ adID: "a1", key: "ProductIngestion", action: "retrigger_step", outcome: "sent", why: "never triggered", ...(v ? { verify: { verdict: v, why: v === "cleared" ? "no longer missing" : "still listed" } } : {}) }] } }) }); });
  };
  test("FOLLOW: once accepted the sheet can be minimized; a CLEAN finish closes it by itself with one line", async ({ page }) => {
    let v: string | null = null;
    await followHub(page, () => v);
    await page.getByRole("button", { name: "Retrigger next steps", exact: true }).click();
    const sheet = page.getByRole("dialog", { name: "Review" });
    await hold(page);
    await expect(sheet.getByRole("status")).toContainText("re-read at", { timeout: 6000 });
    await page.mouse.up();
    await expect(sheet.getByRole("button", { name: "Minimize" })).toBeEnabled();
    await expect(sheet).toContainText("closes by itself");
    // The result row uses the full width (it sat in the 28px tick-box column, the rest empty).
    { const row = await sheet.locator(".rr.solo").first().boundingBox(), text = await sheet.locator(".rr.solo > span").first().boundingBox();
      expect(text!.width).toBeGreaterThan(row!.width * 0.8); }
    v = "cleared";
    await expect(sheet).toBeHidden({ timeout: 8000 });
    await expect(page.locator(".dock")).toContainText("Finished: Retrigger next steps — 1 sent · 1 cleared");
  });
  test("MINIMIZE: the send follows as a chip; a failure STAYS red and reopens the sheet on click", async ({ page }) => {
    let v: string | null = null;
    await followHub(page, () => v);
    await page.getByRole("button", { name: "Retrigger next steps", exact: true }).click();
    const sheet = page.getByRole("dialog", { name: "Review" });
    await hold(page);
    await expect(sheet.getByRole("status")).toContainText("re-read at", { timeout: 6000 });
    await page.mouse.up();
    await sheet.getByRole("button", { name: "Minimize" }).click();
    await expect(sheet).toBeHidden();
    const pill = page.locator(".tray .sendchip");
    await expect(pill).toHaveCount(1);
    await expect(pill).toHaveClass(/running/);
    // The board is free again: another card's review can be opened while the first one is sending.
    await expect(page.getByRole("button", { name: "Retrigger next steps", exact: true })).toBeEnabled();
    v = "still_missing";
    await expect(pill).toHaveClass(/attention/, { timeout: 8000 });
    await page.waitForTimeout(2500);
    await expect(pill).toHaveCount(1);                                   // a failure never leaves by itself
    await pill.click();
    await expect(sheet).toBeVisible();
    await expect(sheet).toContainText("STILL MISSING");
    await sheet.getByRole("button", { name: "Close" }).click();
    await expect(sheet).toBeHidden();
  });

  test("READ-ONLY: a read-only viewer gets no write button and sends nothing", async ({ page }) => {
    const hub = newHub({ mode: { readOnly: true, writesOff: false } });
    await open(page, hub);
    await expect(page.locator(".card").first()).toBeVisible();
    await expect(page.locator(".btn.wr, button.hold")).toHaveCount(0);
    await expect(page.getByText("READ-ONLY for you")).toBeVisible();
    expect(hub.posts).toEqual([]);
  });
});

test.describe("redesign Phase 3a — Run a pull, escalation, Ctrl K (hermetic browser)", () => {
  test("RUN: the modal lists only the daily datasets with their size, and Start is POST /mcp/live for the picked one", async ({ page }) => {
    const hub = newHub();
    await open(page, hub);
    await page.getByRole("button", { name: "Run a pull" }).click();
    const m = page.getByRole("dialog", { name: "Run a pull" });
    await expect(m).toContainText("about 3,412 merchants");
    await expect(m).not.toContainText("Not daily");
    await m.getByText("Check webhooks").click();   // off ⇒ skipWebhooks=1
    await m.getByRole("button", { name: "Start" }).click();
    await expect(m).toBeHidden();
    expect(hub.posts.map(p => p.url)).toEqual(["/mcp/live"]);
    expect(page.url()).toContain("/next");
  });

  // 2026-12-18 (ops: "infinite Reading the datasets…"). A list that cannot be read says so with a Retry — never an endless
  // "Reading…" nor an empty list; with the debug Chrome down the sizes say why and only ONE size request is made.
  test("RUN: an unread list says why and offers Retry; Chrome down → one size read, every size says why", async ({ page }) => {
    const hub = newHub();
    Object.assign(hub, { dsFail: 1, cdpDown: true });
    await open(page, hub);
    await page.getByRole("button", { name: "Run a pull" }).click();
    const m = page.getByRole("dialog", { name: "Run a pull" });
    await expect(m.getByRole("alert")).toContainText("Could not read the list of pulls — hub busy");
    await m.getByRole("button", { name: "Retry" }).click();
    await expect(m).toContainText("size UNKNOWN — not zero (the debug Chrome is not running — start it from Run)");
    expect(hub.counts).toEqual(["mcp"]);
  });

  test("ESCALATION: Record escalation lists the server's candidates and posts confirm:RECORD with their keys — never a review token, never the portal", async ({ page }) => {
    const hub = newHub();
    await open(page, hub);
    await page.locator(".card", { hasText: "no retrigger key" }).getByRole("button", { name: "Record escalation" }).click();
    const s = page.getByRole("dialog", { name: "Record escalation" });
    await expect(s).toContainText("Nada Kamel");
    await s.getByRole("button", { name: "Record 1 for Nada Kamel" }).click();
    await expect.poll(() => hub.posts.length).toBe(1);
    expect(hub.posts[0]).toEqual({ url: "/mcp/fix-queue/escalations/record", body: { confirm: "RECORD", keys: ["s1|no_key|IndexingVerified"] } });
    await expect(page.locator(".dock")).toContainText("Nothing was emailed");
  });

  test("CTRL K: pasting two adIDs finds them on Merchants; one not in the run reads UNKNOWN", async ({ page }) => {
    const hub = newHub();
    await open(page, hub);
    await expect(page.locator(".card").first()).toBeVisible();
    await page.keyboard.press("Control+k");
    await page.getByRole("textbox", { name: "Command" }).fill("sample-store.example\nzz.example.com");
    await expect(page.getByRole("option").first()).toContainText("Check 2 pasted merchants");   // Tools › Check a list first (SPEC §5)
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await expect(page.getByText("2 pasted · 0 in the loaded run")).toBeVisible();
    await expect(page.locator(".verdict.unk")).toContainText("UNKNOWN");
    expect(hub.posts).toEqual([]);
  });

  test("READ-ONLY: no Run a pull, no Record escalation, no Cancel", async ({ page }) => {
    const hub = newHub({ mode: { readOnly: true } });
    await open(page, hub);
    await expect(page.locator(".card").first()).toBeVisible();
    await expect(page.getByRole("button", { name: /Run a pull|Record escalation|Cancel/ })).toHaveCount(0);
  });
});

test.describe("redesign Phase 3b — Tools panels (hermetic browser)", () => {
  test("CHECK A LIST: Status & JS first, then Step Matrix on the adIDs it RESOLVED; an unresolved input stays as Not found", async ({ page }) => {
    const hub = newHub({ events: [
      { ns: "sc", type: "row", index: 1, total: 2, row: { input: "shop.com", adID: "sample-store.example", match: "single search hit", status: "Shipped", jsEnabled: "false", safety: "Safe" } },
      { ns: "sc", type: "row", index: 2, total: 2, row: { input: "gone.com", adID: "", match: "not found" } },
      { ns: "sc", type: "done", summary: { inputs: 2, resolved: 1 } },
      { ns: "sm", type: "row", index: 1, total: 1, row: { adID: "sample-store.example", found: true, failed: 1, missing: 0, cells: { "Product Ingestion": "Failed" } } },
      { ns: "sm", type: "done", summary: {} }] });
    await open(page, hub);
    await page.getByRole("link", { name: "Tools" }).click();
    await page.getByRole("textbox", { name: "Merchants to check" }).fill("shop.com\ngone.com");
    await page.getByRole("button", { name: "Check 2" }).click();
    await expect(page.locator(".grid")).toContainText("Not found in MerchantPortal");
    await expect(page.locator(".grid")).toContainText("JS OFF");
    await expect(page.locator(".grid td.c i.f")).toHaveCount(1);
    expect(hub.posts).toEqual([
      { url: "/sc/lookup", body: { ids: ["shop.com", "gone.com"], useClarity: true, readiness: true } },
      { url: "/sm/lookup", body: { ids: "sample-store.example" } }]);
  });

  test("WEBHOOKS: Register sends ONLY the MISSING ids, after the sheet and a held confirm", async ({ page }) => {
    const hub = newHub({ wh: { rows: [{ adID: "m1", verdict: "missing", detail: "3 topics missing" }, { adID: "u1", verdict: "unknown", detail: "504" }],
      counts: { registered: 0, missing: 1, unknown: 1, na: 0 } } });
    await open(page, hub);
    await page.goto(`${BASE}/next#/tools/hooks`);
    await page.getByRole("textbox", { name: "Merchants" }).fill("m1\nu1");
    await page.getByRole("button", { name: "Check", exact: true }).click();
    await page.getByRole("button", { name: "Register 1 missing" }).click();
    const s = page.getByRole("dialog", { name: "Register webhooks" });
    await expect(s).toContainText("m1");
    await expect(s).not.toContainText("u1");
    expect(hub.posts.map(x => x.url)).toEqual(["/mf/webhooks/check"]);
    await hold(page);
    await expect.poll(() => hub.posts.length, { timeout: 4000 }).toBe(2);
    expect(hub.posts[1]).toEqual({ url: "/mf/webhooks/register", body: { ids: "m1" } });
  });

  test("READ-ONLY: Tools offer no Register and no Upload", async ({ page }) => {
    const hub = newHub({ mode: { readOnly: true } });
    await open(page, hub);
    await page.goto(`${BASE}/next#/tools/hooks`);
    await expect(page.getByRole("button", { name: "Check", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: /Register/ })).toHaveCount(0);
    await page.goto(`${BASE}/next#/tools/pre`);
    await expect(page.getByRole("button", { name: /^Upload list/ })).toHaveCount(0);
  });
});

test.describe("redesign Phase 3b-2 — Audit a segment, Off-waitlist (hermetic browser)", () => {
  test("AUDIT: a wholly-P5 segment works P5 too; Run is a DRY RUN; rows show what the guardrail holds", async ({ page }) => {
    const hub = newHub({ eventsAfter: ["/mf/run"], events: [
      { ns: "mf", type: "merchant", index: 1, adID: "b1", pri: "P5", state: "Bug Fixing", platform: "Shopify", dryRun: true,
        issues: [{ kind: "onboarding" }], held: [{ step: "Metadata Update", code: "already_triggered", reason: "fired 2026-12-01" }] },
      { ns: "mf", type: "done", summary: { segment: "Bug Fixing · MCP", dryRun: true, targeted: 1, cap: 50, total: 1, withIssues: 1, stepsCleared: 0, stepsHeld: 1 } }] });
    await open(page, hub);
    await page.goto(`${BASE}/next#/tools/audit`);
    await expect(page.getByText("≤ 3,412 merchants to audit")).toBeVisible();
    await page.getByRole("button", { name: "Bug Fixing · MCP" }).click();
    await expect(page.getByText("size UNKNOWN")).toBeVisible();
    await page.getByRole("button", { name: "Run audit (dry run)" }).click();
    await expect(page.getByText("Metadata Update (already triggered)")).toBeVisible();
    expect(hub.posts).toEqual([{ url: "/mf/run", body: { segment: "bug_fixing_mcp", dryRun: true, cap: 50,
      actions: { webhooks: true, brandVoice: true, onboarding: true, safety: false }, safetyOnlyNotRun: true, priorities: [1, 2, 3, 5], verifyHistory: true } }]);
    // 4e: the real run is a second step — the server's review of the dry run, then the hold, with that token.
    await page.getByRole("button", { name: "Send the 1 fix(es) — review first" }).click();
    const sheet = page.getByRole("dialog", { name: "Review" });
    await expect(sheet).toContainText("never triggered (b1)");
    expect(hub.posts[1]).toEqual({ url: "/mf/review", body: {} });
    await hold(page);
    await expect(sheet.getByRole("status")).toBeVisible({ timeout: 4000 });   // 2026-12-17: the sheet stays and follows the send
    await page.mouse.up();
    await expect.poll(() => hub.posts.length).toBe(3);
    expect(hub.posts[2]).toEqual({ url: "/mf/run", body: { dryRun: false, reviewToken: "tok-mf", adIds: ["b1"] } });
  });

  test("OFF-WAITLIST: Preview posts dryRun:true; the pasted list's previewed ids are sent ONLY through the review (4e)", async ({ page }) => {
    const hub = newHub({ eventsAfter: ["/rfm/run"], events: [
      { ns: "rfm", type: "row", total: 1, row: { index: 1, adId: "r1", outcome: "PREVIEW OK", detail: "Processed 1 request · 1 succeeded" } },
      { ns: "rfm", type: "done", counts: { "PREVIEW OK": 1 }, total: 1, processed: 1 }] });
    await open(page, hub);
    await page.goto(`${BASE}/next#/tools/rfm`);
    await page.getByRole("textbox", { name: "adIDs to preview" }).fill("r1");
    await page.getByRole("button", { name: "Preview 1 (no email)" }).click();
    await expect(page.getByText("PREVIEW OK", { exact: true })).toBeVisible();
    expect(hub.posts).toEqual([{ url: "/rfm/run", body: { adIds: ["r1"], dryRun: true, limit: 0 } }]);
    await expect(page.getByRole("button", { name: "Send 1 previewed — review first" })).toHaveCount(0);   // r1 is not in the loaded run
    await page.getByRole("button", { name: "Send 1 previewed from this list — review first" }).click();
    const sheet = page.getByRole("dialog", { name: "Review" });
    await expect(sheet).toContainText("never triggered (r1)");
    expect(hub.posts[1]).toEqual({ url: "/rfm/review", body: { adIds: ["r1"] } });
    await hold(page);
    await expect(sheet.getByRole("status")).toBeVisible({ timeout: 4000 });   // 2026-12-17: the sheet stays and follows the send
    await page.mouse.up();
    await expect.poll(() => hub.posts.length).toBe(3);
    expect(hub.posts[2]).toEqual({ url: "/rfm/run", body: { adIds: ["r1"], dryRun: false, reviewToken: "tok-rfm" } });
  });
});

test.describe("redesign Phase 3b-3 — Merchant emails (hermetic browser)", () => {
  test("EMAILS: the ledger skips a sent id; Fetch & open asks the server to open the wave; Sent → next records THAT wave", async ({ page }) => {
    const hub = newHub();
    await open(page, hub);
    await page.goto(`${BASE}/next#/tools/mail`);
    await page.getByRole("button", { name: "Paste a list" }).click();
    await page.getByRole("textbox", { name: "adIDs to email" }).fill("a.com\nb.com\nc.com");
    await expect(page.locator(".rep")).toContainText("Still owed the email2");
    await page.getByRole("button", { name: "Fetch & open next 2" }).click();
    await expect.poll(() => hub.posts.length).toBe(1);
    expect(hub.posts[0]).toEqual({ url: "/em/auto", body: { type: "final", queue: ["a.com", "b.com", "c.com"], batchSize: 250, maxUrl: 6000 } });
    await page.getByRole("button", { name: "Sent → next" }).click();
    await expect.poll(() => hub.posts.length).toBe(3);
    expect(hub.posts[1]).toEqual({ url: "/em/mark", body: { type: "final", ids: ["b.com", "c.com"], outcome: "sent" } });
  });

  test("UNKNOWN: an unreadable ledger builds no URL and opens nothing", async ({ page }) => {
    const hub = newHub({ emLedgerBroken: true });
    await open(page, hub);
    await page.goto(`${BASE}/next#/tools/mail`);
    await page.getByRole("button", { name: "Paste a list" }).click();
    await page.getByRole("textbox", { name: "adIDs to email" }).fill("b.com");
    await expect(page.getByText("The sent ledger could not be read")).toBeVisible();
    await expect(page.locator(".rep")).toContainText("Still owed the emailUNKNOWN");
    await expect(page.getByRole("button", { name: /Fetch & open/ })).toBeDisabled();
  });
});

test.describe("redesign Phase 3b-3b — Storefront testing (hermetic browser)", () => {
  test("STOREFRONT: all three panels are native — nothing is framed", async ({ page }) => {
    await open(page, newHub());
    await page.goto(`${BASE}/next#/tools/test`);
    const frame = page.locator("iframe");
    await expect(frame).toHaveCount(0);   // Test Runner native since 3d-2
    await page.getByRole("tab", { name: "Screenshot" }).click();
    await expect(frame).toHaveCount(0);   // Screenshot native since 3d-3
    await page.getByRole("tab", { name: "Accessibility" }).click();
    await expect(frame).toHaveCount(0);   // native since 3d-1
  });


});

test.describe("redesign — / is the app, /classic the classic page, and each links to the other (2026-12-14)", () => {
  test("ROOT: / opens the app; its header links to /classic; the classic page links back to /", async ({ page }) => {
    const hub = newHub();
    await open(page, hub);
    // The switch opens the other view in a new tab: the same fixtures answer there too (context-wide routes).
    await open({ route: (u: string, h: any) => page.context().route(u, h), goto: async () => {} } as unknown as Page, hub);
    await page.goto(`${BASE}/`);
    await expect(page.getByRole("button", { name: "Retrigger next steps" })).toBeVisible();
    const classic = page.getByRole("link", { name: "Classic view" });
    await expect(classic).toHaveAttribute("href", "/classic");
    // 2026-12-18 (ops): "switch between classic and NEXT without losing any progress or data". The switch stays in THIS
    // tab and keeps BOTH pages alive (view-switch.js): the other view opens once in a full-screen frame, then is only
    // shown / hidden. A value held only in each page survives every switch — neither page reloads.
    const pages = page.context().pages().length;
    await page.evaluate(() => { (window as any).__kept = "next-progress"; });
    await classic.click();
    const frame = page.locator("#hub-other-view");
    await expect(frame).toBeVisible();
    await expect(frame).toHaveAttribute("src", "/classic?embed=1");
    const cls = page.frameLocator("#hub-other-view");
    await expect(cls.locator("#tab-mcp")).toBeVisible();
    const clsFrame = page.frames().find(f => f.url().includes("/classic"))!;
    await clsFrame.evaluate(() => { (window as any).__kept = "classic-progress"; });
    const back = cls.getByRole("link", { name: /New view/ });
    await expect(back).toHaveAttribute("href", "/");
    for (let i = 0; i < 2; i++) {
      await back.click();                                                    // back to NEXT: the frame hides
      await expect(frame).toBeHidden();
      await expect(page.getByRole("button", { name: "Retrigger next steps" })).toBeVisible();
      expect(await page.evaluate(() => (window as any).__kept)).toBe("next-progress");
      await classic.click();                                                 // and to Classic again: the SAME frame
      await expect(frame).toBeVisible();
      expect(await clsFrame.evaluate(() => (window as any).__kept)).toBe("classic-progress");
    }
    await expect(page.locator("iframe")).toHaveCount(1);                     // loaded once, never nested
    await expect(page).toHaveURL(`${BASE}/`);
    expect(page.context().pages().length).toBe(pages);                       // still one tab
    expect(hub.posts.filter(x => /\/mcp\/(live|index-run)/.test(x.url))).toEqual([]);   // never a pull
    // Opened on its own, the classic page hosts the new view the same way (one script, both pages).
    await page.goto(`${BASE}/classic`);
    await page.getByRole("link", { name: /New view/ }).click();
    await expect(page.locator("#hub-other-view")).toHaveAttribute("src", "/?embed=1");
    await expect(page.frameLocator("#hub-other-view").getByRole("button", { name: "Retrigger next steps" })).toBeVisible();
    await page.frameLocator("#hub-other-view").getByRole("link", { name: "Classic view" }).click();
    await expect(page.locator("#hub-other-view")).toBeHidden();
    await expect(page.locator("#tab-mcp")).toBeVisible();
  });
});

test.describe("redesign Phase 3d-1 — Accessibility, native (hermetic browser)", () => {
  test("ACCESSIBILITY: Scan posts the URLs + flight; REVIEW is its own count, never rounded; a non-accessible row links its screenshot", async ({ page }) => {
    const hub = newHub({ events: [{ ns: "ac", type: "done", accessible: 1, inaccessible: 1, review: 1, chatYes: 1, total: 3 }], eventsAfter: ["/ac/scan"],
      acRows: [
        { num: 1, domain: "up.com", verdict: "ACCESSIBLE", chatWidget: "YES", httpStatus: "200" },
        { num: 2, domain: "down.com", verdict: "INACCESSIBLE", chatWidget: "NO", reason: "DNS", screenshot: "C:\\shots\\down.png", scanDate: "2026-12-12" },
        { num: 3, domain: "bot.com", verdict: "REVIEW", chatWidget: "NO", reason: "bot challenge" }] });
    await open(page, hub);
    await page.goto(`${BASE}/next#/tools/test`);
    await page.getByRole("tab", { name: "Accessibility" }).click();
    await page.getByRole("textbox", { name: "URLs to scan" }).fill(["up.com", "down.com", "bot.com"].join("\n"));
    await page.getByRole("button", { name: "Scan 3" }).click();
    await expect.poll(() => hub.posts.length).toBe(1);
    expect(hub.posts[0]).toEqual({ url: "/ac/scan", body: { urls: ["up.com", "down.com", "bot.com"], flight: true } });
    await expect(page.locator(".rep")).toContainText("Review (by hand)1");
    await expect(page.getByRole("link", { name: "view", exact: true })).toHaveAttribute("href", "/ac/shot?f=down.png&d=2026-12-12");
  });
});

test.describe("redesign Phase 3d-2 — Test Runner, native (hermetic browser)", () => {
  test("TEST RUNNER: an unresolved merchant cannot be ticked; Run posts the ticked TCs + sites; a retried failure is not counted", async ({ page }) => {
    const diag = { label: "Widget absent", owner: "Ours", actionable: "ours", explanation: "no chat entry", onScreen: "home page", shot: "C:\\s\\a.png" };
    const hub = newHub({ eventsAfter: ["/tr/run"], trSites: [{ name: "a.com", url: "https://example.invalid", status: "Shipped" }, { name: "dead.com", url: "", note: "no storefront" }],
      events: [
        { ns: "tr", testEvent: { site: "a.com", tc: "S1", kind: "fail", willRetry: true, retry: 0 } },
        { ns: "tr", testEvent: { site: "a.com", tc: "S1", kind: "pass", retry: 1 } },
        { ns: "tr", testEvent: { site: "a.com", tc: "S2", kind: "fail", diag } },
        { ns: "tr", done: true, success: false }] });
    await open(page, hub);
    await page.goto(`${BASE}/next#/tools/test`);
    await expect(page.getByRole("checkbox", { name: "dead.com" })).toBeDisabled();
    await page.getByRole("checkbox", { name: "S1" }).check();
    await page.getByRole("checkbox", { name: "S2" }).check();
    await page.getByRole("button", { name: "Run 2 TCs on 1" }).click();
    await expect.poll(() => hub.posts.length).toBe(1);
    expect(hub.posts[0]).toEqual({ url: "/tr/run", body: { tcs: ["S1", "S2"], project: "Chrome", headed: false, suite: "shopping", sites: ["a.com"], workers: 4 } });
    await expect(page.locator(".rep")).toContainText("Pass1Fail1");
    await expect(page.getByText("✔ S1 (flaky)")).toBeVisible();
    await page.getByRole("button", { name: /^Why it failed/ }).click();
    await expect(page.getByRole("link", { name: "view", exact: true })).toHaveAttribute("href", "/tr/shot?f=a.png");
  });
});

test.describe("redesign Phase 3d-3 — Screenshot, native (hermetic browser)", () => {
  test("SCREENSHOT: Run posts the ids + options; an API failure is queued and the manual fallback runs ONCE, automatically", async ({ page }) => {
    const hub = newHub({ eventsAfter: ["/ss/run"], events: [
      { ns: "ss", type: "site_update", run: { shopId: "a.com", apiOutcome: "success", outcome: "passed_api" }, progress: { done: 1, total: 2 } },
      { ns: "ss", type: "site_update", run: { shopId: "b.com", apiOutcome: "failed", apiReason: "timeout", outcome: "pending" }, progress: { done: 2, total: 2 } },
      { ns: "ss", type: "api_done", success: false, summary: { passedApi: 1, failed: 1 } }] });
    await open(page, hub);
    await page.goto(`${BASE}/next#/tools/test`);
    await page.getByRole("tab", { name: "Screenshot" }).click();
    await page.getByRole("textbox", { name: "Shop IDs" }).fill(["a.com", "b.com"].join("\n"));
    await page.getByRole("button", { name: "Run 2" }).click();
    await expect.poll(() => hub.posts.length).toBe(2);
    expect(hub.posts[0]).toEqual({ url: "/ss/run", body: { shopIds: ["a.com", "b.com"], skipIfExists: true,
      options: { autoQuery: true, forceRefresh: true, screenshot: true, emailAssets: true, device: "desktop", headless: true } } });
    expect(hub.posts[1]).toEqual({ url: "/ss/manual", body: { shopIds: ["b.com"], headless: true } });
    await expect(page.locator(".rep")).toContainText("API1");
    await expect(page.locator(".rep")).toContainText("Manual queued1");
  });
});

test.describe("redesign parity 4a — the classic gaps (hermetic browser)", () => {
  test("P5: the review sheet's 'Include P5' tick adds band 5 to the fire body; unticked stays P1–P3", async ({ page }) => {
    const hub = newHub();
    await open(page, hub);
    await page.getByRole("button", { name: "Retrigger next steps", exact: true }).click();
    const sheet = page.getByRole("dialog", { name: "Review" });
    await sheet.getByLabel(/Include Waitlisted \/ Pending/).check();
    await hold(page);
    await expect(sheet.getByRole("status")).toBeVisible({ timeout: 4000 });   // 2026-12-17: the sheet stays and follows the send
    await page.mouse.up();
    await expect.poll(() => hub.posts.find(x => x.url === "/mcp/fix-queue/fire")?.body.priorities).toEqual([1, 2, 3, 5]);
  });

  test("MOVE COMMENT: an edited comment blocks the hold until it is REVIEWED AGAIN; the send carries the new comment", async ({ page }) => {
    const mv = (adID: string) => ({ adID, target: "Store Unavailable", source: "JS Unknown", reason: "Browser confirmed the storefront is down", from: "Shipped", why: "down", confirm: false });
    const hub = newHub({ queue: { ...QUEUE, walk: [], move: [mv("m1"), mv("m2")] } });
    await open(page, hub);
    await page.getByRole("button", { name: "Move to Store Unavailable" }).click();
    const sheet = page.getByRole("dialog", { name: "Review" });
    await sheet.getByLabel("Comment").fill("short");
    await expect(sheet.locator(".hold")).toBeDisabled();
    await expect(sheet.getByRole("button", { name: "Review again with this comment" })).toBeDisabled();   // < 10 characters
    await sheet.getByLabel("Comment").fill("Down in the browser on 12-12, moved by ops");
    await sheet.getByRole("button", { name: "Review again with this comment" }).click();
    await expect.poll(() => hub.posts.filter(x => x.url === "/mcp/fix-queue/review").length).toBe(2);
    expect(hub.posts.filter(x => x.url === "/mcp/fix-queue/review")[1].body.reason).toBe("Down in the browser on 12-12, moved by ops");
    const again = page.getByRole("dialog", { name: "Review" });
    await expect(again.locator(".hold")).toBeEnabled();
    await hold(page);
    await expect(again.getByRole("status")).toBeVisible({ timeout: 4000 });   // the sheet stays and follows the send
    await page.mouse.up();
    await expect.poll(() => hub.posts.find(x => x.url === "/mcp/fix-queue/move")?.body.reason).toBe("Down in the browser on 12-12, moved by ops");
  });

  test("DONE: History checks the day's written merchants (read only) and shows the server's verdict; unread is UNKNOWN", async ({ page }) => {
    const hub = newHub({ hist: { day: "2026-12-12", rows: [{ at: "2026-12-12T09:00:00Z", adID: "a1", kind: "walk", what: "ProductIngestion" }], counts: { walk: 1 }, stateRead: true, rfmLedgerRead: true },
      done: [{ adID: "a1", platform: "Shopify", at: "2026-12-12T09:30:00Z", check: { verdict: "UNKNOWN", why: "Readiness could not be read", unread: ["Readiness"], baUpgrade: "UNKNOWN", notGreen: [], onboarding: "UNKNOWN", batch: "not run", enrichmentOnly: false } }] });
    await open(page, hub);
    await page.getByRole("link", { name: "History" }).click();
    await expect(page.locator(".chip", { hasText: "UNKNOWN" })).toBeVisible();
    await page.getByRole("button", { name: /Check DONE — 1 written merchant/ }).click();
    await expect.poll(() => hub.posts.find(x => x.url === "/mcp/fix-queue/done-check")?.body).toEqual({ items: ["a1"], batch: true });
  });

  test("PROBES: Run a pull › Check storefronts posts the chosen browser check and shows the server's answer", async ({ page }) => {
    const hub = newHub({ probe: { started: false, note: "No JS Unknown merchant in this pull" } });
    await open(page, hub);
    await page.getByRole("button", { name: "Run a pull" }).click();
    const dlg = page.getByRole("dialog", { name: "Run a pull" });
    await dlg.getByRole("button", { name: "Check storefronts" }).click();
    await dlg.getByRole("radio", { name: "Check JS Unknown" }).check();
    expect(hub.posts.map(x => x.url)).not.toContain("/mcp/js-unknown-probe");   // picking is not starting (2026-12-19)
    await dlg.getByRole("button", { name: "Start" }).click();
    await expect(dlg).toContainText("No JS Unknown merchant in this pull");
    expect(hub.posts.map(x => x.url)).toContain("/mcp/js-unknown-probe");
  });
});

test.describe("redesign 4c-1 — Daily Report (hermetic browser)", () => {
  test("REPORT: numbers come from the server's answers; Copy for Teams fills the clipboard and sends nothing", async ({ page }) => {
    // https://example.invalid is not a secure context, so the browser hides the clipboard; capture what the Report writes.
    await page.addInitScript(() => {
      const w = window as any; w.__clip = { html: "", text: "" };
      w.ClipboardItem = class { constructor(public items: Record<string, Blob>) {} };
      Object.defineProperty(navigator, "clipboard", { value: {
        write: async (list: any[]) => { const it = list[0].items; w.__clip = { html: await it["text/html"].text(), text: await it["text/plain"].text() }; },
        writeText: async (t: string) => { w.__clip = { html: "", text: t }; } } });
    });
    const hub = newHub({ last: { parsed: { stats: { total: 100, inScope: 60, outOfScope: 30, safetyExcluded: 10 } }, index: null } });
    await open(page, hub);
    await page.getByRole("link", { name: "Report" }).click();
    const kpi = page.locator(".rp-kpi", { hasText: "In scope" });
    await expect(kpi).toContainText("60");
    await expect(kpi).toContainText("60% of 100 pulled");
    await expect(page.locator(".rp-kpi", { hasText: "Shipped on MCP" })).toContainText("UNKNOWN");   // ba-upgrade not answered ⇒ UNKNOWN, never 0
    await page.getByRole("button", { name: "Copy for Teams" }).click();
    await expect.poll(() => page.evaluate(() => (window as any).__clip.text)).toContain("• In scope: 60 of 100 pulled (60%)");
    const clip = await page.evaluate(() => (window as any).__clip);
    expect(clip.text).toContain("Merchant-side blocked (theirs to fix): UNKNOWN");
    expect(clip.html).toContain("<li><b>In scope:</b> 60 of 100 pulled (60%)</li>");   // the rich copy Teams keeps
    expect(hub.posts).toEqual([]);
  });

  test("DAY REPORT: the server's text is shown as is; Copy day report fills the clipboard and sends nothing", async ({ page }) => {
    await page.addInitScript(() => {
      const w = window as any; w.__clip = { html: "", text: "" };
      w.ClipboardItem = class { constructor(public items: Record<string, Blob>) {} };
      Object.defineProperty(navigator, "clipboard", { value: {
        write: async (list: any[]) => { const it = list[0].items; w.__clip = { html: await it["text/html"].text(), text: await it["text/plain"].text() }; },
        writeText: async (t: string) => { w.__clip = { html: "", text: t }; } } });
    });
    const text = "Merchant Issue Detection — DAILY report · 2026-12-18 (one day — not a week)\n\nMCP census\n• 4,300 MCP merchants";
    const hub = newHub({ dayReport: { title: "DAILY report · 2026-12-18 (one day — not a week)", text, html: "<div><b>DAILY</b></div>" } });
    await open(page, hub);
    await page.getByRole("link", { name: "Report" }).click();
    await expect(page.locator(".rp-daytext")).toContainText("4,300 MCP merchants");
    await page.getByRole("button", { name: "Copy day report" }).click();
    await expect.poll(() => page.evaluate(() => (window as any).__clip.text)).toBe(text);
    await expect(page.getByRole("link", { name: "Excel" })).toHaveAttribute("href", "/mcp/daily-report.xlsx");
    expect(hub.posts).toEqual([]);
  });
});

test.describe("redesign 4b — Daily triage (hermetic browser)", () => {
  test("TRIAGE: today's counts, Real Unsafe and Blocked chips render under the board; no baseline reads '?'; nothing is sent", async ({ page }) => {
    const r = { adID: "sample-store.example", platform: "Shopify", blocker: "MISSING: Client Configuration", action: "Retrigger", pri: "P1", state: "Shipped", since: "2d" };
    const hub = newHub({
      today: { ready: true, baselineKnown: false, asOf: "2026-12-12", newToday: [r], carried: [r, { ...r, adID: "n2" }], resolved: [], fireNow: [], held: [], notIndexed: 0 },
      ru: { ready: true, dataset: "MCP", comparedPopulation: "MCP", baselineDay: "2026-12-11", inBlockedOnSafety: 0, real: 1, newCount: 1, goneCount: 0, cleared: 3, unknown: 0,
        rows: [{ adID: "sample-store.example", kind: "real_unsafe", pri: "P1", state: "Shipped", experience: "MCP", platform: "Shopify", isNew: true }] },
      sb: { loaded: true, dataset: "MCP", probeNote: "not run", closed: 0, byAction: [{ n: 4, label: "PRE-ONBOARDING CHECK" }], merchant: { byAction: [{ n: 2, label: "REMAINS" }], indexed: true } },
    });
    await open(page, hub);
    // 2026-12-19 UX review: the block is folded under the board (Overview / Report say the same) — closed, one click away.
    const more = page.locator("details.triage-more");
    await expect(more).not.toHaveAttribute("open", "");
    await more.locator("summary").click();
    const tiles = page.locator(".tg-kpi b");
    await expect(tiles.first()).toHaveText("?");                          // new — no baseline
    await expect(tiles.nth(1)).toHaveText("2");                           // carried
    await expect(page.getByText("sample-store.example")).toBeVisible();
    await expect(page.locator(".tg-row", { hasText: "sample-store.example" })).toContainText("NEW since last day");
    await expect(page.locator(".tg-chips").first()).toContainText("4 PRE-ONBOARDING CHECK");
    await expect(page.getByRole("button", { name: "Check Closed* storefronts" })).toBeDisabled();   // no Closed* rows
    expect(hub.posts).toEqual([]);
  });
});

test.describe("redesign 4c-2 — Overview (hermetic browser)", () => {
  test("OVERVIEW: boxes from the server's answers; no baseline reads UNKNOWN; a box links to where it is worked; nothing is sent", async ({ page }) => {
    const hub = newHub({ today: { ready: true, baselineKnown: false, asOf: "2026-12-12", newToday: [], carried: [{ adID: "c1", signature: "failed:Product Ingestion" }], resolved: [], fireNow: [], held: [], notIndexed: 0 } });
    await open(page, hub);
    await page.getByRole("link", { name: "Overview" }).click();
    const box = page.locator(".ov-kpi", { hasText: "New today" });
    await expect(box).toContainText("UNKNOWN");
    await expect(page.locator(".ov-r", { hasText: "Product Ingestion" })).toContainText("1");
    await box.click();
    await expect(page).toHaveURL(/#\/today$/);
    expect(hub.posts).toEqual([]);
  });
});

test.describe("redesign 4d — All details (hermetic browser)", () => {
  test("DETAILS: nothing loaded reads UNKNOWN in words; the legend is there; nothing is sent", async ({ page }) => {
    const hub = newHub({});
    await open(page, hub);
    await page.getByRole("link", { name: "Details" }).click();
    await expect(page.locator(".dt .verdict.unk").first()).toContainText("No dataset loaded");
    // 2026-12-19 UX review: every section is one closed line until opened.
    expect(await page.locator("details.dt-s[open]").count()).toBe(0);
    await page.locator("details.dt-s", { hasText: "Reading the colours" }).locator("summary").click();
    await expect(page.getByText("Reading the colours (2026-09-03 — expected, not an incident)")).toBeVisible();
    await expect(page.locator(".dt-s", { hasText: "Analytics project link" })).toContainText("UNKNOWN");
    expect(hub.posts).toEqual([]);
  });
});

test.describe("redesign 4e — Merchant Fixer options (hermetic browser)", () => {
  test("CAP / P4 / P5: the dry run carries them; read-only viewers get no Send", async ({ page }) => {
    const hub = newHub({ eventsAfter: ["/mf/run"] });
    await open(page, hub);
    await page.goto(`${BASE}/next#/tools/audit`);
    // The classic 🛡 guard line (function-parity check): the server's own numbers; the daily cap reached is said in words.
    await expect(page.locator("[data-guard]")).toHaveText("🛡 Shopify guard — write-runs today: 1/1 (cap reached — a real run is refused today) · hourly used 3/15 · 2h per-advertiser cooldown · 4000ms spacing");
    await page.getByRole("spinbutton", { name: "Cap" }).fill("7");
    await page.getByText("Include P4").click();
    await page.getByText("Include P5").click();
    await page.getByRole("button", { name: "Run audit (dry run)" }).click();
    await expect.poll(() => hub.posts.length).toBe(1);
    expect(hub.posts[0].body).toMatchObject({ segment: "mcp", dryRun: true, cap: 7, priorities: [1, 2, 3, 4, 5] });
  });
});

test.describe("function parity — Shopify guard line (hermetic browser)", () => {
  test("GUARD: an unreadable guard reads UNKNOWN in words, never 0/0", async ({ page }) => {
    await open(page, newHub({ guard: null }));
    await page.goto(`${BASE}/next#/tools/audit`);
    await expect(page.locator("[data-guard]")).toContainText("🛡 Shopify guard — UNKNOWN (could not read:");
  });
});

test.describe("prototype comparison (/redesign 4) — layout fixes (hermetic browser)", () => {
  test("390 px: the tab row scrolls inside itself and the page never scrolls sideways", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 900 });
    await open(page, newHub());
    await page.goto(`${BASE}/next#/today`);
    await expect(page.getByRole("link", { name: "History" })).toBeAttached();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
    const nav = await page.evaluate(() => { const n = document.querySelector("nav"); return { ox: getComputedStyle(n).overflowX }; });
    expect(nav.ox).toBe("auto");
    // Tabs keep their own width (no squeezed, overlapping labels).
    const overlap = await page.evaluate(() => { const r = [...document.querySelectorAll("nav a")].map(a => a.getBoundingClientRect()); return r.some((x, i) => i && x.left < r[i - 1].right - 0.5); });
    expect(overlap).toBe(false);
  });
  test("UNKNOWN text values carry the hatched style (Overview coverage note)", async ({ page }) => {
    const src = fs.readFileSync(path.join(__dirname, "..", "tools", "public", "app", "overviewview.js"), "utf8");
    expect(src).toContain('/^UNKNOWN\b/.test(String(sub ?? "")) ? "chip unk" : "sample"');
    const rv = fs.readFileSync(path.join(__dirname, "..", "tools", "public", "app", "reportview.js"), "utf8");
    expect(rv).not.toMatch(/class="rp-m"[^>]*>UNKNOWN</);
  });
});
