#!/usr/bin/env ts-node
/**
 * tools/bulk-accessibility-excel.ts
 *
 * Bulk site accessibility scanner — outputs a detailed Excel report.
 *
 * Phase 1 — HTTP health check (10 concurrent, no browser)
 *   Detects: DNS failures, SSL errors, HTTP 4xx/5xx,
 *            password walls, coming-soon pages, store-closed pages.
 *
 * Phase 2 — Playwright browser check (5 concurrent)
 *   For Phase-1 survivors: loads page, checks page title/content,
 *   detects Cloudflare/bot challenges, confirms real accessibility.
 *   Also detects Shopping Agent chat widget presence.
 *
 * Output: reports/accessibility-<YYYY-MM-DD>.xlsx
 *   Sheet 1 "Results"  — full per-site detail
 *   Sheet 2 "Summary"  — counts + category breakdown
 *   Sheet 3 "Errors"   — only inaccessible sites
 *
 * Usage:
 *   npx ts-node --project tools/tsconfig.json tools/bulk-accessibility-excel.ts
 *   npx ts-node --project tools/tsconfig.json tools/bulk-accessibility-excel.ts --list test-data/bulk-scan-list.json
 */

import * as https  from "https";
import * as http   from "http";
import * as fs     from "fs";
import * as path   from "path";
import { URL as NodeURL } from "url";
import { chromium } from "@playwright/test";
import type { Browser, Page } from "playwright-core";
import * as XLSX from "xlsx";
import {
  NAV_RETRY_MS, CHALLENGE_WAIT_MS, BOT_CHALLENGE_RE,
  resolveHost, preFilter, collectEvidence, classifyRendered,
  dismissInterstitials, waitForContent, waitOutChallenge, captureShot, readVisible, describePage,
  type PreFilter,
} from "./modules/site-verdict";

// ── Config ────────────────────────────────────────────────────────────────────

const PHASE1_CONCURRENCY = 10;
const PHASE2_CONCURRENCY = 5;
const HTTP_TIMEOUT_MS    = 15_000;
const BROWSER_TIMEOUT_MS = 30_000;
const MAX_BODY_BYTES     = 80_000;
const MAX_REDIRECTS      = 5;
const TODAY              = new Date().toISOString().slice(0, 10);

// ── Types ─────────────────────────────────────────────────────────────────────

type Verdict = "ACCESSIBLE" | "INACCESSIBLE" | "REVIEW";

interface SiteResult {
  num:           number;
  domain:        string;
  fullUrl:       string;
  verdict:       Verdict;
  chatWidget:    "YES" | "NO" | "N/A" | "SKIPPED";
  httpStatus:    string;
  loadTimeMs:    number | string;
  accessReason:  string;   // why it's inaccessible (empty if accessible)
  finalUrl:      string;
  pageTitle:     string;
  scanDate:      string;
  /** Why the classifier decided this — makes every verdict auditable. */
  evidence:      string;
  /** What was actually on screen — title, headings, buttons, visible text. */
  observed:      string;
  /** Path to the screenshot captured for every non-ACCESSIBLE verdict. */
  screenshot:    string;
}

/** Screenshots of every site this run calls inaccessible. */
const SHOT_DIR = path.join(__dirname, "..", "reports", "access-shots", TODAY);

// ── Helpers ───────────────────────────────────────────────────────────────────

function getDomain(url: string): string {
  try { return new NodeURL(url).hostname.replace(/^www\./, ""); }
  catch { return url; }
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

/** Strip query string for HTTP checks — setflight params don't affect Phase 1 */
function stripQuery(url: string): string {
  try { const u = new NodeURL(url); u.search = ""; return u.toString(); }
  catch { return url; }
}

const C = {
  reset:  "\x1b[0m",
  green:  "\x1b[32m",
  red:    "\x1b[31m",
  yellow: "\x1b[33m",
  gray:   "\x1b[90m",
  bold:   "\x1b[1m",
  cyan:   "\x1b[36m",
};

function pad(n: number, w: number): string { return String(n).padStart(w, " "); }

// ── Phase 1 — HTTP check ──────────────────────────────────────────────────────

interface HttpResult {
  code?:         number;
  body?:         string;
  sslError?:     boolean;
  dnsError?:     boolean;
  connectError?: boolean;
  timedOut?:     boolean;
}

function httpGet(urlStr: string, redirectsLeft = MAX_REDIRECTS): Promise<HttpResult> {
  return new Promise((resolve) => {
    let parsed: NodeURL;
    try { parsed = new NodeURL(urlStr); }
    catch { return resolve({ connectError: true }); }

    const isHttps = parsed.protocol === "https:";
    const mod     = isHttps ? https : http;

    const options: https.RequestOptions = {
      hostname: parsed.hostname,
      port:     parsed.port || (isHttps ? "443" : "80"),
      path:     (parsed.pathname || "/") + (parsed.search || ""),
      method:   "GET",
      timeout:  HTTP_TIMEOUT_MS,
      headers: {
        "User-Agent":      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36",
        "Accept":          "text/html,application/xhtml+xml,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.5",
        "Connection":      "close",
      },
      rejectUnauthorized: true,
    };

    const req = (mod as typeof https).request(options, (res) => {
      const status = res.statusCode ?? 0;

      if (status >= 300 && status < 400 && res.headers.location && redirectsLeft > 0) {
        res.resume();
        try {
          const next = new NodeURL(res.headers.location, urlStr).toString();
          httpGet(next, redirectsLeft - 1).then(resolve);
        } catch { resolve({ code: status }); }
        return;
      }

      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        body += chunk;
        if (body.length >= MAX_BODY_BYTES) {
          req.destroy();
          resolve({ code: status, body: body.slice(0, MAX_BODY_BYTES) });
        }
      });
      res.on("end", () => resolve({ code: status, body }));
    });

    req.on("timeout", () => { req.destroy(); resolve({ timedOut: true }); });
    req.on("error",   (err: NodeJS.ErrnoException) => {
      const code = err.code ?? "";
      const msg  = (err.message ?? "").toLowerCase();

      const SSL_CODES = [
        "DEPTH_ZERO_SELF_SIGNED_CERT", "CERT_HAS_EXPIRED",
        "ERR_TLS_CERT_ALTNAME_INVALID", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
        "CERT_UNTRUSTED", "SELF_SIGNED_CERT_IN_CHAIN",
        "ERR_CERT_AUTHORITY_INVALID", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
        "ERR_SSL_WRONG_VERSION_NUMBER",
      ];
      const DNS_CODES = ["ENOTFOUND", "EAI_AGAIN", "EAI_NONAME"];

      if (SSL_CODES.includes(code) || msg.includes("certificate") || msg.includes("ssl") || msg.includes("tls"))
        resolve({ sslError: true });
      else if (DNS_CODES.includes(code))
        resolve({ dnsError: true });
      else
        resolve({ connectError: true });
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
  const r = await httpGet(stripQuery(url));
  return preFilter(r, hostResolved);
}

// ── Phase 2 — Playwright check ────────────────────────────────────────────────

async function dismissPopups(page: Page): Promise<void> {
  const targets = [
    page.getByRole("button", { name: /close/i }).first(),
    page.getByRole("button", { name: /no,?\s*thanks/i }).first(),
    page.getByRole("button", { name: /i decline/i }).first(),
    page.getByLabel("Close").first(),
  ];
  for (const t of targets) {
    if (await t.isVisible({ timeout: 1_000 }).catch(() => false))
      await t.click({ timeout: 2_000 }).catch(() => {});
  }
}

interface Phase2Result {
  verdict:     Verdict;
  reason:      string;
  evidence:    string;
  observed:    string;
  screenshot:  string;
  pageTitle:   string;
  finalUrl:    string;
  chatWidget:  "YES" | "NO" | "N/A";
  loadTimeMs:  number;
}

/** Authoritative check — structural evidence, classified by ./modules/site-verdict. */
async function phase2(page: Page, url: string, isRetry = false): Promise<Phase2Result> {
  const t0 = Date.now();
  try {
    const resp = await page.goto(url, {
      waitUntil: "domcontentloaded",
      timeout:   isRetry ? NAV_RETRY_MS : BROWSER_TIMEOUT_MS,
    });

    let httpCode = resp?.status() ?? 0;

    // A JS storefront paints well after domcontentloaded — a blank page gets the
    // full budget before it is judged, not an instant "empty render" verdict.
    let wait = await waitForContent(page);

    // Accept cookie / region / age overlays; they blank the readable body text and
    // make a live store look empty. Accept-and-continue only, never decline.
    const dismissed = await dismissInterstitials(page);
    if (dismissed.accepted.length && !wait.painted) wait = await waitForContent(page);

    let ev = await collectEvidence(page, httpCode);

    // A bot/CDN interstitial clears itself once its JS check passes — wait it
    // out, and only then fall back to one reload.
    if (!isRetry && (BOT_CHALLENGE_RE.test(ev.bodyText) || BOT_CHALLENGE_RE.test(ev.title))) {
      const ch = await waitOutChallenge(page);
      if (!ch.cleared) {
        await page.waitForTimeout(CHALLENGE_WAIT_MS);
        const again = await page.reload({ waitUntil: "domcontentloaded", timeout: NAV_RETRY_MS }).catch(() => null);
        httpCode    = again?.status() ?? httpCode;
        await waitOutChallenge(page);
      }
      wait        = await waitForContent(page);
      await dismissInterstitials(page);
      ev          = await collectEvidence(page, httpCode);
    }

    const loadTimeMs = Date.now() - t0;
    const pageTitle  = ev.title;
    const finalUrl   = ev.finalUrl;
    const cls        = classifyRendered(ev);
    const acc        = dismissed.accepted.length ? `accepted ${dismissed.accepted.join(", ")}; ` : "";
    const wt         = wait.painted ? "" : `no paint after ${Math.round(wait.waitedMs / 1000)}s; `;

    if (cls.verdict !== "ACCESSIBLE") {
      // Receipt for every negative verdict: a screenshot plus what was on screen.
      const vis  = await readVisible(page);
      const shot = await captureShot(page, SHOT_DIR, getDomain(url));
      return { verdict: cls.verdict, reason: cls.reason, evidence: `${acc}${wt}${cls.evidence}`,
               observed: describePage(ev, vis, wait), screenshot: shot,
               pageTitle, finalUrl, chatWidget: "N/A", loadTimeMs };
    }

    // Dismiss popups then check for chat widget
    await dismissPopups(page);

    const chatCandidates = [
      page.getByRole("group", { name: /shopping.?agent/i }).getByRole("button").first(),
      page.locator("#ads-agent-host button").first(),
      page.locator("[id*='ads-agent'] button, [class*='ads-agent'] button").first(),
      page.getByRole("button", { name: /ask me anything|shop with ai/i }).first(),
      page.getByRole("button", { name: /ai icon/i }).first(),
      page.getByTestId("entrypoint-text").first(),
      page.locator('.agent-button, [class*="chat-launcher"]').first(),
    ];
    const combined  = chatCandidates.reduce((acc, loc) => acc.or(loc));
    let chatFound   = false;
    try {
      await combined.waitFor({ state: "visible", timeout: 8_000 });
      for (const c of chatCandidates) {
        if (await c.isVisible({ timeout: 300 }).catch(() => false)) { chatFound = true; break; }
      }
    } catch { /* not found */ }

    return {
      verdict:    "ACCESSIBLE",
      reason:     "",
      evidence:   `${acc}${cls.evidence}`,
      observed:   "",
      screenshot: "",
      pageTitle,
      finalUrl,
      chatWidget: chatFound ? "YES" : "NO",
      loadTimeMs,
    };

  } catch (err) {
    const msg   = err instanceof Error ? err.message : String(err);
    const lower = msg.toLowerCase();

    if (!isRetry && /timeout|exceeded|err_network|err_connection_reset/i.test(lower)) return phase2(page, url, true);

    const loadTimeMs = Date.now() - t0;
    // Only a name/cert failure is a real barrier; anything else stays REVIEW so a
    // flaky load never mints an INACCESSIBLE.
    let verdict: Verdict = "REVIEW";
    let reason  = `Browser error: ${msg.split("\n")[0]}`;
    if (/err_name_not_resolved/i.test(lower))     { verdict = "INACCESSIBLE"; reason = "DNS resolution failed"; }
    else if (/ssl|certificate|tls/i.test(lower))  { verdict = "INACCESSIBLE"; reason = "SSL/TLS error"; }
    else if (/timeout|exceeded/i.test(lower))     { reason = `Page load timed out (${NAV_RETRY_MS/1000}s, after retry)`; }

    // Even a failed load gets a receipt — often the tab shows a real error page.
    const vis  = await readVisible(page);
    const shot = await captureShot(page, SHOT_DIR, getDomain(url));
    return { verdict, reason, evidence: `navigation failed: ${msg.split("\n")[0]}`,
             observed: `navigation threw: ${msg.split("\n")[0]} · on-screen: ${vis.text.slice(0, 160) || "(nothing)"}`,
             screenshot: shot, pageTitle: "", finalUrl: page.url() || url, chatWidget: "N/A", loadTimeMs };
  }
}

// ── Concurrency runner ────────────────────────────────────────────────────────

async function runConcurrent<T, R>(
  items: T[],
  fn:    (item: T, index: number) => Promise<R>,
  concurrency: number,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

// ── Excel export ──────────────────────────────────────────────────────────────

function buildExcel(results: SiteResult[], outPath: string): void {
  const wb = XLSX.utils.book_new();

  // ── Sheet 1: Results ───────────────────────────────────────────────────────
  const headers = [
    "#", "Domain", "Full URL", "Verdict", "Chat Widget",
    "HTTP Status", "Load Time (ms)", "Access Reason / Error",
    "Final URL", "Page Title", "Scan Date", "Evidence", "What Was On Screen", "Screenshot",
  ];

  const rows = results.map(r => [
    r.num, r.domain, r.fullUrl, r.verdict, r.chatWidget,
    r.httpStatus, r.loadTimeMs, r.accessReason,
    r.finalUrl, r.pageTitle, r.scanDate, r.evidence, r.observed, r.screenshot,
  ]);

  const ws1 = XLSX.utils.aoa_to_sheet([headers, ...rows]);

  // Column widths
  ws1["!cols"] = [
    { wch: 5 },   // #
    { wch: 38 },  // domain
    { wch: 55 },  // full url
    { wch: 14 },  // verdict
    { wch: 12 },  // chat
    { wch: 11 },  // http
    { wch: 14 },  // load time
    { wch: 55 },  // reason
    { wch: 55 },  // final url
    { wch: 40 },  // title
    { wch: 11 },  // date
    { wch: 70 },  // evidence
    { wch: 90 },  // what was on screen
    { wch: 60 },  // screenshot
  ];

  XLSX.utils.book_append_sheet(wb, ws1, "Results");

  // ── Sheet 2: Summary ───────────────────────────────────────────────────────
  const accessible   = results.filter(r => r.verdict === "ACCESSIBLE").length;
  const inaccessible = results.filter(r => r.verdict === "INACCESSIBLE").length;
  const review       = results.filter(r => r.verdict === "REVIEW").length;
  const chatYes      = results.filter(r => r.chatWidget === "YES").length;
  const chatNo       = results.filter(r => r.chatWidget === "NO").length;

  const cats = new Map<string, number>();
  for (const r of results.filter(r => r.verdict !== "ACCESSIBLE")) {
    const cat = r.accessReason || "Unknown";
    cats.set(cat, (cats.get(cat) ?? 0) + 1);
  }
  const catRows = [...cats.entries()].sort((a, b) => b[1] - a[1]);

  const summaryData = [
    ["Shopping Agent — Bulk Site Accessibility Report"],
    ["Scan Date", TODAY],
    [""],
    ["OVERVIEW", "Count", "Percent"],
    ["Total sites scanned",  results.length,   "100%"],
    ["ACCESSIBLE",           accessible,        `${((accessible / results.length) * 100).toFixed(1)}%`],
    ["INACCESSIBLE",         inaccessible,      `${((inaccessible / results.length) * 100).toFixed(1)}%`],
    ["REVIEW",               review,            `${((review / results.length) * 100).toFixed(1)}%`],
    [""],
    ["CHAT WIDGET", "Count"],
    ["Found (YES)",  chatYes],
    ["Not found (NO)", chatNo],
    ["Not checked (N/A / SKIPPED)", results.length - chatYes - chatNo],
    [""],
    ["INACCESSIBILITY BREAKDOWN", "Count"],
    ...catRows.map(([cat, n]) => [cat, n]),
  ];

  const ws2 = XLSX.utils.aoa_to_sheet(summaryData);
  ws2["!cols"] = [{ wch: 55 }, { wch: 10 }, { wch: 10 }];
  XLSX.utils.book_append_sheet(wb, ws2, "Summary");

  // ── Sheet 3: Errors only ──────────────────────────────────────────────────
  const errorRows = results.filter(r => r.verdict !== "ACCESSIBLE");
  const errData = [
    ["#", "Domain", "Verdict", "HTTP Status", "Access Reason / Error", "Final URL", "Scan Date", "Evidence", "What Was On Screen", "Screenshot"],
    ...errorRows.map(r => [
      r.num, r.domain, r.verdict, r.httpStatus, r.accessReason, r.finalUrl, r.scanDate, r.evidence, r.observed, r.screenshot,
    ]),
  ];
  const ws3 = XLSX.utils.aoa_to_sheet(errData);
  ws3["!cols"] = [
    { wch: 5 }, { wch: 38 }, { wch: 14 }, { wch: 11 },
    { wch: 55 }, { wch: 55 }, { wch: 11 }, { wch: 70 }, { wch: 90 }, { wch: 60 },
  ];
  XLSX.utils.book_append_sheet(wb, ws3, "Inaccessible Sites");

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  XLSX.writeFile(wb, outPath);
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  const listArg  = process.argv.indexOf("--list");
  const listFile = listArg !== -1
    ? path.resolve(process.argv[listArg + 1])
    : path.join(__dirname, "..", "test-data", "bulk-scan-list.json");

  if (!fs.existsSync(listFile)) {
    console.error(`\n  ✖ File not found: ${listFile}`);
    process.exit(1);
  }

  const INPUT_URLS: string[] = JSON.parse(fs.readFileSync(listFile, "utf8"));
  const outFile = path.join(
    __dirname, "..", "reports",
    `accessibility-${TODAY}.xlsx`,
  );

  console.log(`\n${C.bold}Shopping Agent — Bulk Site Accessibility Scanner${C.reset}`);
  console.log(`  Sites   : ${INPUT_URLS.length}`);
  console.log(`  List    : ${listFile}`);
  console.log(`  Output  : ${outFile}`);
  console.log(`  Started : ${new Date().toLocaleString()}\n`);

  // ── Phase 0 — adID slugs (`vehillanos-com-co`) are not hostnames ───────────
  const targets = await runConcurrent(INPUT_URLS, async raw => {
    const t = await resolveTarget(raw);
    if (t.note) console.log(`  ${C.gray}↻ ${t.note}${C.reset}`);
    return { raw, ...t };
  }, PHASE1_CONCURRENCY);

  const deslugNote = new Map(targets.map(t => [t.url, t.note]));
  const rawOf      = new Map(targets.map(t => [t.url, t.raw]));
  const URLS       = targets.map(t => t.url);
  const deadHosts  = new Set(targets.filter(t => t.dead).map(t => t.url));

  // ── Phase 1 ──────────────────────────────────────────────────────────────
  console.log(`${C.bold}Phase 1${C.reset}  HTTP pre-filter  (${PHASE1_CONCURRENCY} concurrent)\n`);

  const p1Results = await runConcurrent(URLS, async (url, i) => {
    const r = deadHosts.has(url)
      ? { pass: false, reason: "DNS resolution failed — domain does not exist", httpStatus: "", hint: "" }
      : await phase1(url);
    const icon = r.pass ? `${C.green}✓${C.reset}` : `${C.red}✗${C.reset}`;
    const note = r.pass ? "" : `  ${C.gray}→ ${r.reason}${C.reset}`;
    process.stdout.write(`  [${pad(i + 1, 3)}/${URLS.length}] ${icon} ${getDomain(url).padEnd(42)}${note}\n`);
    return { url, ...r };
  }, PHASE1_CONCURRENCY);

  const p1Pass = p1Results.filter(r => r.pass);
  const p1Fail = p1Results.filter(r => !r.pass);
  console.log(`\n  ${C.green}✓ ${p1Pass.length} pass${C.reset}   ${C.red}✗ ${p1Fail.length} fail${C.reset}\n`);

  // ── Phase 2 ──────────────────────────────────────────────────────────────
  console.log(`${C.bold}Phase 2${C.reset}  Browser accessibility check  (${PHASE2_CONCURRENCY} concurrent, ${p1Pass.length} sites)\n`);

  const browser = await chromium.launch({ headless: true }) as unknown as Browser;
  let p2Done = 0;

  const p2Results = await runConcurrent(p1Pass, async (site) => {
    const ctx  = await browser.newContext({
      userAgent:         "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36",
      viewport:          { width: 1280, height: 720 },
      ignoreHTTPSErrors: true,
    });
    const page = await ctx.newPage() as unknown as Page;
    try {
      const result = await phase2(page, site.url);
      p2Done++;
      const ok    = result.verdict === "ACCESSIBLE";
      const icon  = ok ? `${C.green}✓${C.reset}` : result.verdict === "REVIEW" ? `${C.gray}?${C.reset}` : `${C.red}✗${C.reset}`;
      const chat  = result.chatWidget === "YES" ? ` ${C.cyan}[chat✓]${C.reset}` : "";
      const note  = ok ? chat : `  ${C.gray}→ ${result.reason}${C.reset}`;
      process.stdout.write(`  [${pad(p2Done, 3)}/${p1Pass.length}] ${icon} ${getDomain(site.url).padEnd(42)}${note}\n`);
      return { url: site.url, ...result };
    } finally {
      await ctx.close().catch(() => {});
    }
  }, PHASE2_CONCURRENCY);

  await (browser as any).close();

  // ── Assemble results ──────────────────────────────────────────────────────
  const p1Map = new Map(p1Results.map(r => [r.url, r]));
  const p2Map = new Map(p2Results.map(r => [r.url, r]));

  const results: SiteResult[] = URLS.map((url, i) => {
    const p1   = p1Map.get(url)!;
    const p2   = p2Map.get(url);
    const base = { num: i + 1, domain: getDomain(url), fullUrl: rawOf.get(url) ?? url, scanDate: TODAY };
    // Prefix the evidence with the de-slug and bare-HTTP hint so a verdict can be
    // reconciled against the portal without re-running the scan.
    const pre  = [deslugNote.get(url), p1.hint].filter(Boolean).join("; ");
    const ev   = (s: string) => (pre ? `${pre}; ${s}` : s);

    if (!p1.pass) {
      return {
        ...base,
        verdict:      "INACCESSIBLE" as Verdict,
        chatWidget:   "N/A",
        httpStatus:   p1.httpStatus,
        loadTimeMs:   "",
        accessReason: p1.reason,
        finalUrl:     "",
        pageTitle:    "",
        evidence:     ev("no candidate hostname resolves"),
        observed:     "not reachable — no browser page to show",
        screenshot:   "",
      };
    }

    if (!p2) {
      // Phase 2 not reached (shouldn't happen, but guard)
      return {
        ...base,
        verdict: "REVIEW" as Verdict, chatWidget: "SKIPPED",
        httpStatus: p1.httpStatus, loadTimeMs: "",
        accessReason: "Phase 2 skipped", finalUrl: "", pageTitle: "",
        evidence: ev("browser phase did not run"), observed: "", screenshot: "",
      };
    }

    return {
      ...base,
      verdict:      p2.verdict,
      chatWidget:   p2.chatWidget,
      httpStatus:   p1.httpStatus || "200",
      loadTimeMs:   p2.loadTimeMs,
      accessReason: p2.reason,
      finalUrl:     p2.finalUrl,
      pageTitle:    p2.pageTitle,
      evidence:     ev(p2.evidence),
      observed:     p2.observed,
      screenshot:   p2.screenshot,
    };
  });

  // ── Console summary ───────────────────────────────────────────────────────
  const accessible   = results.filter(r => r.verdict === "ACCESSIBLE").length;
  const inaccessible = results.filter(r => r.verdict === "INACCESSIBLE").length;
  const review       = results.filter(r => r.verdict === "REVIEW").length;
  const chatYes      = results.filter(r => r.chatWidget === "YES").length;
  const chatNo       = results.filter(r => r.chatWidget === "NO").length;

  const cats = new Map<string, number>();
  for (const r of results.filter(r => r.verdict !== "ACCESSIBLE")) {
    const cat = r.accessReason || "Unknown";
    cats.set(cat, (cats.get(cat) ?? 0) + 1);
  }

  console.log(`\n${"═".repeat(60)}`);
  console.log(`  Total scanned  : ${results.length}`);
  console.log(`  ${C.green}ACCESSIBLE     : ${accessible}  (${((accessible / results.length) * 100).toFixed(1)}%)${C.reset}`);
  console.log(`  ${C.red}INACCESSIBLE   : ${inaccessible}  (${((inaccessible / results.length) * 100).toFixed(1)}%)${C.reset}`);
  console.log(`  ${C.yellow}REVIEW         : ${review}${C.reset}`);
  console.log(`  ${C.cyan}Chat widget ✓  : ${chatYes}  (of accessible sites)${C.reset}`);
  console.log(`  Chat widget ✗  : ${chatNo}`);
  console.log("─".repeat(60));
  console.log("  INACCESSIBILITY BREAKDOWN:");
  for (const [cat, n] of [...cats.entries()].sort((a, b) => b[1] - a[1]))
    console.log(`    ${String(n).padStart(4)}x  ${cat}`);
  console.log("═".repeat(60));

  // ── Write Excel ───────────────────────────────────────────────────────────
  buildExcel(results, outFile);
  console.log(`\n${C.green}✓${C.reset} Saved: ${outFile}`);
  console.log(`  Finished: ${new Date().toLocaleString()}\n`);
}

main().catch(err => {
  console.error("\nFatal:", err);
  process.exit(1);
});
