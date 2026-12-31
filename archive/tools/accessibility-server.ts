/**
 * tools/accessibility-server.ts
 *
 * Shopping Agent Accessibility Tool — https://example.invalid
 *
 * Tab 1  Site Accessibility  — paste URLs, run Phase1 HTTP + Phase2 Playwright scan,
 *                               stream results live, export Excel.
 * Tab 2  Final Email List    — enter adIds, build & open baEmailFinal URL.
 * Tab 3  Script Email        — enter adIds, build & open baEmailScript URL.
 *
 * Run:  npx ts-node --project tools/tsconfig.json tools/accessibility-server.ts
 *       npm run accessibility:tool
 */

import * as http  from "http";
import * as https from "https";
import * as httpM from "http";
import * as fs    from "fs";
import * as path  from "path";
import * as os    from "os";
import { URL as NodeURL } from "url";
import { chromium } from "@playwright/test";
import type { Browser, Page } from "playwright-core";
import * as XLSX  from "xlsx";
import {
  HTTP_TIMEOUT_MS, NAV_TIMEOUT_MS, NAV_RETRY_MS, CHALLENGE_WAIT_MS,
  BOT_CHALLENGE_RE, resolveHost, preFilter, collectEvidence, classifyRendered,
  dismissInterstitials, waitForContent, waitOutChallenge, captureShot, readVisible, describePage,
  type Verdict, type PreFilter,
} from "./modules/site-verdict";

const PORT    = 3335;
const PUBLIC  = path.join(__dirname, "public");
const TODAY   = new Date().toISOString().slice(0, 10);

// ── SSE ───────────────────────────────────────────────────────────────────────

type SSEClient = http.ServerResponse;
const clients: SSEClient[] = [];
let   scanRunning = false;

interface ScanRow {
  num:         number;
  domain:      string;
  fullUrl:     string;
  verdict:     Verdict;
  chatWidget:  "YES" | "NO" | "N/A" | "SKIPPED";
  httpStatus:  string;
  loadTimeMs:  number | string;
  reason:      string;
  finalUrl:    string;
  pageTitle:   string;
  scanDate:    string;
  /** Why the classifier decided this — makes every verdict auditable. */
  evidence:    string;
  /** What was actually on screen — title, headings, buttons, visible text. */
  observed:    string;
  /** Path to the screenshot captured for every non-ACCESSIBLE verdict. */
  screenshot:  string;
}

const resultStore: ScanRow[] = [];

function broadcast(payload: object) {
  const msg = `data: ${JSON.stringify(payload)}\n\n`;
  for (const c of [...clients]) {
    try { c.write(msg); } catch { /* disconnected */ }
  }
}

// ── HTTP helpers ──────────────────────────────────────────────────────────────

function readBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", c => chunks.push(c));
    req.on("end",  () => {
      try   { resolve(JSON.parse(Buffer.concat(chunks).toString())); }
      catch (e) { reject(e); }
    });
    req.on("error", reject);
  });
}

function serveFile(fp: string, ct: string, res: http.ServerResponse) {
  try { res.writeHead(200, { "Content-Type": ct }); res.end(fs.readFileSync(fp)); }
  catch { res.writeHead(404); res.end("Not found"); }
}

function json(res: http.ServerResponse, status: number, body: object) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

// ── Phase 1 — HTTP check ──────────────────────────────────────────────────────

const HTTP_TIMEOUT = HTTP_TIMEOUT_MS;
const MAX_BODY     = 80_000;
const MAX_REDIRECTS = 5;

interface HttpR { code?: number; body?: string; sslError?: boolean; dnsError?: boolean; connectError?: boolean; timedOut?: boolean; }

function httpGet(urlStr: string, left = MAX_REDIRECTS): Promise<HttpR> {
  return new Promise(resolve => {
    let parsed: NodeURL;
    try { parsed = new NodeURL(urlStr); } catch { return resolve({ connectError: true }); }

    const isHttps = parsed.protocol === "https:";
    const mod     = isHttps ? https : httpM;
    const opts: https.RequestOptions = {
      hostname: parsed.hostname,
      port:     parsed.port || (isHttps ? "443" : "80"),
      path:     (parsed.pathname || "/") + (parsed.search || ""),
      method:   "GET",
      timeout:  HTTP_TIMEOUT,
      headers: {
        "User-Agent":      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36",
        "Accept":          "text/html,application/xhtml+xml,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.5",
        "Connection":      "close",
      },
      rejectUnauthorized: true,
    };

    const req = (mod as typeof https).request(opts, res => {
      const st = res.statusCode ?? 0;
      if (st >= 300 && st < 400 && res.headers.location && left > 0) {
        res.resume();
        try { httpGet(new NodeURL(res.headers.location, urlStr).toString(), left - 1).then(resolve); }
        catch { resolve({ code: st }); }
        return;
      }
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => { body += c; if (body.length >= MAX_BODY) { req.destroy(); resolve({ code: st, body: body.slice(0, MAX_BODY) }); } });
      res.on("end",  () => resolve({ code: st, body }));
    });
    req.on("timeout", () => { req.destroy(); resolve({ timedOut: true }); });
    req.on("error", (e: NodeJS.ErrnoException) => {
      const code = e.code ?? "";
      const msg  = (e.message ?? "").toLowerCase();
      const SSL  = ["DEPTH_ZERO_SELF_SIGNED_CERT","CERT_HAS_EXPIRED","ERR_TLS_CERT_ALTNAME_INVALID","UNABLE_TO_VERIFY_LEAF_SIGNATURE","CERT_UNTRUSTED","SELF_SIGNED_CERT_IN_CHAIN","ERR_CERT_AUTHORITY_INVALID","UNABLE_TO_GET_ISSUER_CERT_LOCALLY","ERR_SSL_WRONG_VERSION_NUMBER"];
      const DNS  = ["ENOTFOUND","EAI_AGAIN","EAI_NONAME"];
      if (SSL.includes(code) || msg.includes("certificate") || msg.includes("ssl") || msg.includes("tls")) resolve({ sslError: true });
      else if (DNS.includes(code)) resolve({ dnsError: true });
      else resolve({ connectError: true });
    });
    req.end();
  });
}

/**
 * Bare HTTP is an ADVISORY pre-filter — it never reads page wording and never
 * condemns a store on a status code. See tools/modules/site-verdict.ts for the
 * 2026-08-12 false-positive audit that forced this.
 */
async function phase1(url: string, hostResolved = true): Promise<PreFilter> {
  const clean = (() => { try { const u = new NodeURL(url); u.search = ""; return u.toString(); } catch { return url; } })();
  const r     = await httpGet(clean);
  return preFilter(r, hostResolved);
}

// ── Phase 2 — Playwright ──────────────────────────────────────────────────────

interface P2Result { verdict: Verdict; reason: string; evidence: string; observed: string; screenshot: string; pageTitle: string; finalUrl: string; chatWidget: "YES"|"NO"|"N/A"; loadTimeMs: number; }

/** Screenshots of every site this run calls inaccessible. */
const SHOT_DIR = path.join(__dirname, "data", "access-shots", TODAY);

/** Authoritative check — structural evidence, classified by ./modules/site-verdict. */
async function phase2(page: Page, url: string, isRetry = false): Promise<P2Result> {
  const t0 = Date.now();
  try {
    const resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: isRetry ? NAV_RETRY_MS : NAV_TIMEOUT_MS });
    let code = resp?.status() ?? 0;

    // A JS storefront paints well after domcontentloaded — a blank page gets the
    // full budget before it is judged, not an instant "empty render" verdict.
    let wait = await waitForContent(page);

    // Accept cookie / region / age overlays; they blank the readable body text and
    // make a live store look empty. Accept-and-continue only, never decline.
    const dismissed = await dismissInterstitials(page);
    if (dismissed.accepted.length && !wait.painted) wait = await waitForContent(page);

    let ev = await collectEvidence(page, code);

    // A bot/CDN interstitial clears itself once its JS check passes — wait it
    // out, and only then fall back to one reload.
    if (!isRetry && (BOT_CHALLENGE_RE.test(ev.bodyText) || BOT_CHALLENGE_RE.test(ev.title))) {
      const ch = await waitOutChallenge(page);
      if (!ch.cleared) {
        await page.waitForTimeout(CHALLENGE_WAIT_MS);
        const again = await page.reload({ waitUntil: "domcontentloaded", timeout: NAV_RETRY_MS }).catch(() => null);
        code = again?.status() ?? code;
        await waitOutChallenge(page);
      }
      wait = await waitForContent(page);
      await dismissInterstitials(page);
      ev   = await collectEvidence(page, code);
    }

    const ms  = Date.now() - t0;
    const cls = classifyRendered(ev);
    const ttl = ev.title;
    const fin = ev.finalUrl;
    const acc = dismissed.accepted.length ? `accepted ${dismissed.accepted.join(", ")}; ` : "";
    const wt  = wait.painted ? "" : `no paint after ${Math.round(wait.waitedMs/1000)}s; `;

    if (cls.verdict !== "ACCESSIBLE") {
      // Receipt for every negative verdict: a screenshot plus what was on screen.
      const vis  = await readVisible(page);
      const shot = await captureShot(page, SHOT_DIR, getDomain(url));
      return { verdict: cls.verdict, reason: cls.reason, evidence: `${acc}${wt}${cls.evidence}`,
               observed: describePage(ev, vis, wait), screenshot: shot,
               pageTitle: ttl, finalUrl: fin, chatWidget: "N/A", loadTimeMs: ms };
    }

    // Chat widget
    const cc = [
      page.getByRole("group",{name:/shopping.?agent/i}).getByRole("button").first(),
      page.locator("#ads-agent-host button").first(),
      page.locator("[id*='ads-agent'] button,[class*='ads-agent'] button").first(),
      page.getByRole("button",{name:/ask me anything|shop with ai/i}).first(),
      page.getByRole("button",{name:/ai icon/i}).first(),
      page.getByTestId("entrypoint-text").first(),
      page.locator('.agent-button,[class*="chat-launcher"]').first(),
    ];
    let chatFound = false;
    try {
      await cc.reduce((a,b)=>a.or(b)).waitFor({state:"visible",timeout:7_000});
      for (const c of cc) if (await c.isVisible({timeout:250}).catch(()=>false)) { chatFound=true; break; }
    } catch { /* not found */ }

    return { verdict: "ACCESSIBLE", reason: "", evidence: `${acc}${cls.evidence}`, observed: "", screenshot: "", pageTitle: ttl, finalUrl: fin, chatWidget: chatFound?"YES":"NO", loadTimeMs: ms };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const lo  = msg.toLowerCase();

    if (!isRetry && /timeout|exceeded|err_network|err_connection_reset/i.test(lo)) return phase2(page, url, true);

    const ms = Date.now() - t0;
    // Only a name/cert failure is a real barrier; anything else stays REVIEW so a
    // flaky load never mints an INACCESSIBLE.
    let verdict: Verdict = "REVIEW";
    let reason = `Browser error: ${msg.split("\n")[0]}`;
    if (/err_name_not_resolved/i.test(lo))    { verdict = "INACCESSIBLE"; reason = "DNS resolution failed"; }
    else if (/ssl|certificate|tls/i.test(lo)) { verdict = "INACCESSIBLE"; reason = "SSL/TLS error"; }
    else if (/timeout|exceeded/i.test(lo))    { reason = `Page load timed out (${NAV_RETRY_MS/1000}s, after retry)`; }

    // Even a failed load gets a receipt — often the tab shows a real error page.
    const vis  = await readVisible(page);
    const shot = await captureShot(page, SHOT_DIR, getDomain(url));
    return { verdict, reason, evidence: `navigation failed: ${msg.split("\n")[0]}`,
             observed: `navigation threw: ${msg.split("\n")[0]} · on-screen: ${vis.text.slice(0,160) || "(nothing)"}`,
             screenshot: shot, pageTitle: "", finalUrl: page.url()||url, chatWidget: "N/A", loadTimeMs: ms };
  }
}

// ── Concurrency runner ────────────────────────────────────────────────────────

async function runConcurrent<T,R>(items: T[], fn: (item: T, i: number)=>Promise<R>, c: number): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  async function w() { while (next < items.length) { const i=next++; results[i]=await fn(items[i],i); } }
  await Promise.all(Array.from({length: Math.min(c, items.length)}, w));
  return results;
}

function getDomain(url: string): string {
  try { return new NodeURL(url).hostname.replace(/^www\./,""); } catch { return url; }
}

/**
 * Non-myshopify adIDs arrive dot-slugged (`vehillanos-com-co` = `vehillanos.com.co`).
 * Feeding the slug straight to DNS reports a live store as "domain does not exist".
 */
async function resolveTarget(url: string): Promise<{ url: string; dead: boolean; note: string }> {
  let host = "";
  try { host = new NodeURL(url).hostname; } catch { return { url, dead: false, note: "" }; }

  const resolved = await resolveHost(host);
  if (!resolved) return { url, dead: true, note: "" };
  if (resolved === host.toLowerCase()) return { url, dead: false, note: "" };

  const u = new NodeURL(url);
  u.hostname = resolved;
  return { url: u.toString(), dead: false, note: `adID slug de-slugged: ${host} → ${resolved}` };
}

// ── Scan runner ───────────────────────────────────────────────────────────────

/**
 * Public entry point. The `scanRunning` latch is released in a `finally` that wraps the
 * WHOLE scan — hostname resolution and the HTTP pre-filter included. It used to guard
 * only the browser phase, so a throw in an earlier phase left the latch stuck and every
 * later scan was refused with "Scan already running" until the server restarted.
 */
async function runScan(inputUrls: string[]) {
  if (scanRunning) { broadcast({ type:"error", msg:"Scan already running" }); return; }
  scanRunning = true;
  try { await doScan(inputUrls); }
  finally { scanRunning = false; }
}

async function doScan(inputUrls: string[]) {
  resultStore.length = 0;

  broadcast({ type:"start", total: inputUrls.length });

  // Phase 0 — adID slugs (`vehillanos-com-co`) are not hostnames. Resolve first.
  broadcast({ type:"phase", phase: 0, msg: `Resolving ${inputUrls.length} hostnames (adID slugs → domains)` });
  const targets = await runConcurrent(inputUrls, async raw => {
    const t = await resolveTarget(raw);
    if (t.note) broadcast({ type:"log", msg: `↻ ${t.note}` });
    return { raw, ...t };
  }, 10);

  const deslugNote = new Map(targets.map(t => [t.url, t.note]));
  const rawOf      = new Map(targets.map(t => [t.url, t.raw]));
  const urls       = targets.map(t => t.url);
  const deadHosts  = new Set(targets.filter(t => t.dead).map(t => t.url));

  // Phase 1
  broadcast({ type:"phase", phase: 1, msg: `Phase 1 — HTTP pre-filter (${urls.length} sites)` });
  const p1 = await runConcurrent(urls, async (url, i) => {
    const r = deadHosts.has(url)
      ? { pass: false, reason: "DNS resolution failed — domain does not exist", httpStatus: "", hint: "" }
      : await phase1(url);
    broadcast({ type:"p1", i, domain: getDomain(url), url, pass: r.pass, reason: r.reason, httpStatus: r.httpStatus });
    return { url, ...r };
  }, 10);

  const pass = p1.filter(r => r.pass);
  const fail = p1.filter(r => !r.pass);
  broadcast({ type:"p1done", pass: pass.length, fail: fail.length });

  // Phase 2
  broadcast({ type:"phase", phase: 2, msg: `Phase 2 — Browser check (${pass.length} sites)` });
  let browser: Browser | null = null;
  try {
    browser = await chromium.launch({ headless: true }) as unknown as Browser;
    let done = 0;
    const p2 = await runConcurrent(pass, async (site) => {
      const ctx  = await (browser as Browser).newContext({ userAgent:"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36", viewport:{width:1280,height:720}, ignoreHTTPSErrors:true });
      const page = await ctx.newPage() as unknown as Page;
      try {
        const r = await phase2(page, site.url);
        done++;
        broadcast({ type:"p2", domain: getDomain(site.url), url: site.url, ...r, done, total: pass.length });
        return { url: site.url, p1: site, p2: r };
      } finally { await ctx.close().catch(()=>{}); }
    }, 5);

    // Assemble final rows
    const p1Map = new Map(p1.map(r=>[r.url,r]));
    const p2Map = new Map(p2.map(r=>[r.url,r]));

    urls.forEach((url, i) => {
      const r1   = p1Map.get(url)!;
      const r2   = p2Map.get(url);
      const base = { num:i+1, domain:getDomain(url), fullUrl:rawOf.get(url) ?? url, scanDate:TODAY };
      const pre  = [deslugNote.get(url), r1.hint].filter(Boolean).join("; ");
      const ev   = (s: string) => (pre ? `${pre}; ${s}` : s);
      let row: ScanRow;
      if (!r1.pass) {
        row = { ...base, verdict:"INACCESSIBLE", chatWidget:"N/A", httpStatus:r1.httpStatus, loadTimeMs:"", reason:r1.reason, finalUrl:"", pageTitle:"", evidence:ev("no candidate hostname resolves"), observed:"not reachable — no browser page to show", screenshot:"" };
      } else if (!r2) {
        row = { ...base, verdict:"REVIEW", chatWidget:"SKIPPED", httpStatus:r1.httpStatus, loadTimeMs:"", reason:"Phase 2 skipped", finalUrl:"", pageTitle:"", evidence:ev("browser phase did not run"), observed:"", screenshot:"" };
      } else {
        row = { ...base, verdict:r2.p2.verdict, chatWidget:r2.p2.chatWidget, httpStatus:r1.httpStatus||"200", loadTimeMs:r2.p2.loadTimeMs, reason:r2.p2.reason, finalUrl:r2.p2.finalUrl, pageTitle:r2.p2.pageTitle, evidence:ev(r2.p2.evidence), observed:r2.p2.observed, screenshot:r2.p2.screenshot };
      }
      resultStore.push(row);
    });

  } finally {
    if (browser) await (browser as any).close().catch(()=>{});
  }

  const accessible   = resultStore.filter(r=>r.verdict==="ACCESSIBLE").length;
  const inaccessible = resultStore.filter(r=>r.verdict==="INACCESSIBLE").length;
  const review       = resultStore.filter(r=>r.verdict==="REVIEW").length;
  const chatYes      = resultStore.filter(r=>r.chatWidget==="YES").length;
  broadcast({ type:"done", accessible, inaccessible, review, chatYes, total: urls.length });
}

// ── Excel export ──────────────────────────────────────────────────────────────

function buildExcel(): Buffer {
  const wb = XLSX.utils.book_new();

  const h = ["#","Domain","Full URL","Verdict","Chat Widget","HTTP Status","Load Time (ms)","Reason / Error","Final URL","Page Title","Scan Date","Evidence","What Was On Screen","Screenshot"];
  const rows = resultStore.map(r=>[r.num,r.domain,r.fullUrl,r.verdict,r.chatWidget,r.httpStatus,r.loadTimeMs,r.reason,r.finalUrl,r.pageTitle,r.scanDate,r.evidence,r.observed,r.screenshot]);
  const ws1  = XLSX.utils.aoa_to_sheet([h,...rows]);
  ws1["!cols"] = [{wch:5},{wch:38},{wch:55},{wch:14},{wch:12},{wch:11},{wch:14},{wch:55},{wch:55},{wch:40},{wch:11},{wch:70},{wch:90},{wch:60}];
  XLSX.utils.book_append_sheet(wb, ws1, "Results");

  const accessible   = resultStore.filter(r=>r.verdict==="ACCESSIBLE").length;
  const inaccessible = resultStore.filter(r=>r.verdict==="INACCESSIBLE").length;
  const review       = resultStore.filter(r=>r.verdict==="REVIEW").length;
  const chatYes      = resultStore.filter(r=>r.chatWidget==="YES").length;
  const chatNo       = resultStore.filter(r=>r.chatWidget==="NO").length;

  const cats = new Map<string,number>();
  for (const r of resultStore.filter(r=>r.verdict!=="ACCESSIBLE")) cats.set(r.reason||"Unknown",(cats.get(r.reason||"Unknown")??0)+1);
  const catRows = [...cats.entries()].sort((a,b)=>b[1]-a[1]).map(([c,n])=>[c,n]);

  const pct = (n:number) => resultStore.length ? `${((n/resultStore.length)*100).toFixed(1)}%` : "0%";
  const ws2 = XLSX.utils.aoa_to_sheet([
    ["Shopping Agent — Site Accessibility Report"],
    ["Scan Date", TODAY],[""],
    ["OVERVIEW","Count","Percent"],
    ["Total sites",resultStore.length,"100%"],
    ["ACCESSIBLE",accessible,pct(accessible)],
    ["INACCESSIBLE",inaccessible,pct(inaccessible)],
    ["REVIEW",review,pct(review)],[""],
    ["CHAT WIDGET","Count"],
    ["Found (YES)",chatYes],["Not found (NO)",chatNo],["Not checked (N/A)",resultStore.length-chatYes-chatNo],[""],
    ["INACCESSIBILITY BREAKDOWN","Count"],
    ...catRows,
  ]);
  ws2["!cols"]=[{wch:55},{wch:10},{wch:10}];
  XLSX.utils.book_append_sheet(wb, ws2, "Summary");

  const errRows = resultStore.filter(r=>r.verdict!=="ACCESSIBLE");
  const ws3 = XLSX.utils.aoa_to_sheet([
    ["#","Domain","Verdict","HTTP Status","Reason / Error","Final URL","Scan Date","Evidence","What Was On Screen","Screenshot"],
    ...errRows.map(r=>[r.num,r.domain,r.verdict,r.httpStatus,r.reason,r.finalUrl,r.scanDate,r.evidence,r.observed,r.screenshot]),
  ]);
  ws3["!cols"]=[{wch:5},{wch:38},{wch:14},{wch:11},{wch:55},{wch:55},{wch:11},{wch:70},{wch:90},{wch:60}];
  XLSX.utils.book_append_sheet(wb, ws3, "Inaccessible Sites");

  return XLSX.write(wb, { type:"buffer", bookType:"xlsx" }) as Buffer;
}

// ── HTTP server ───────────────────────────────────────────────────────────────

const server = http.createServer(async (req, res) => {
  const u  = new URL(req.url ?? "/", `https://example.invalid`);
  const p  = u.pathname;
  res.setHeader("Access-Control-Allow-Origin", "*");

  if (req.method === "GET" && p === "/") {
    serveFile(path.join(PUBLIC, "accessibility.html"), "text/html; charset=utf-8", res); return;
  }

  if (req.method === "GET" && p === "/events") {
    res.writeHead(200, { "Content-Type":"text/event-stream", "Cache-Control":"no-cache", "Connection":"keep-alive" });
    res.write(`data: ${JSON.stringify({ connected:true })}\n\n`);
    clients.push(res);
    req.on("close", () => { const i=clients.indexOf(res); if(i>=0) clients.splice(i,1); });
    return;
  }

  if (req.method === "POST" && p === "/scan") {
    try {
      const body = await readBody(req) as { urls?: string[] };
      const urls = (body.urls ?? []).map((u:string)=>u.trim()).filter(Boolean);
      if (!urls.length) { json(res, 400, { error:"No URLs provided" }); return; }
      json(res, 200, { ok:true, count:urls.length });
      runScan(urls).catch(e => broadcast({ type:"error", msg:String(e) }));
    } catch (e) { json(res, 400, { error: String(e) }); }
    return;
  }

  if (req.method === "GET" && p === "/results") {
    json(res, 200, { results: resultStore, running: scanRunning }); return;
  }

  if (req.method === "GET" && p === "/export") {
    if (!resultStore.length) { json(res, 400, { error:"No results to export" }); return; }
    try {
      const buf = buildExcel();
      res.writeHead(200, {
        "Content-Type":        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="accessibility-${TODAY}.xlsx"`,
        "Content-Length":      String(buf.length),
      });
      res.end(buf);
    } catch (e) { json(res, 500, { error: String(e) }); }
    return;
  }

  res.writeHead(404); res.end("Not found");
});

server.listen(PORT, () => {
  console.log(`\n  Shopping Agent Accessibility Tool`);
  console.log(`  https://example.invalid`);
  // Auto-open
  const open = process.platform === "win32" ? "start" : process.platform === "darwin" ? "open" : "xdg-open";
  require("child_process").exec(`${open} https://example.invalid`);
});
