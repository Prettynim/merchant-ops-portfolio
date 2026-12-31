#!/usr/bin/env ts-node
/**
 * tools/scan-sites.ts
 *
 * Bulk Shopping Agent chat-widget presence scanner.
 *
 * Phase 1 — HTTP health check (no browser, 10 concurrent)
 *   Detects: SSL errors, DNS failures, HTTP 4xx/5xx,
 *            coming-soon pages, password walls, store-closed pages.
 *
 * Phase 2 — Playwright chat-widget detection (5 concurrent)
 *   Checks entry-point candidates for sites that passed Phase 1.
 *
 * Output: reports/chat-presence-YYYY-MM-DD.csv  (opens directly in Excel)
 *
 * Usage:
 *   npx ts-node --project tools/tsconfig.json tools/scan-sites.ts
 *   npx ts-node --project tools/tsconfig.json tools/scan-sites.ts --list test-data/scan-list.json
 */

import * as https from "https";
import * as http from "http";
import * as fs from "fs";
import * as path from "path";
import { URL as NodeURL } from "url";
import { chromium } from "@playwright/test";
import type { Browser, Page } from "playwright-core";
import {
  NAV_RETRY_MS, CHALLENGE_WAIT_MS, BOT_CHALLENGE_RE,
  resolveHost, preFilter, collectEvidence, classifyRendered,
  dismissInterstitials, waitForContent, waitOutChallenge, captureShot, readVisible, describePage,
} from "./modules/site-verdict";

// ─────────────────────────────────────────────────────────────────────────────
// CONFIG
// ─────────────────────────────────────────────────────────────────────────────

const PHASE1_CONCURRENCY = 10;
const PHASE2_CONCURRENCY = 5;
const HTTP_TIMEOUT_MS    = 15_000;
const BROWSER_TIMEOUT_MS = 30_000;
const MAX_BODY_BYTES     = 80_000;
const MAX_REDIRECTS      = 4;

// ─────────────────────────────────────────────────────────────────────────────
// TYPES
// ─────────────────────────────────────────────────────────────────────────────

interface ScanResult {
  rowNum:      number;
  domain:      string;
  url:         string;
  status:      "ACTIVE" | "ABSENT" | "STORE_ERROR";
  chatWidget:  "YES" | "NO" | "N/A";
  errorDetail: string;
  httpCode:    string;
  scanDate:    string;
  observed:    string;
  screenshot:  string;
}

// ─────────────────────────────────────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────────────────────────────────────

const TODAY = new Date().toISOString().slice(0, 10);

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

function pad(n: number, w: number): string { return String(n).padStart(w, " "); }

const C = {
  reset:  "\x1b[0m",
  green:  "\x1b[32m",
  red:    "\x1b[31m",
  yellow: "\x1b[33m",
  gray:   "\x1b[90m",
  bold:   "\x1b[1m",
};

// ─────────────────────────────────────────────────────────────────────────────
// PHASE 1 — HTTP CHECK
// ─────────────────────────────────────────────────────────────────────────────

interface HttpResult {
  code?:         number;
  body?:         string;
  sslError?:     boolean;
  dnsError?:     boolean;
  connectError?: boolean;
}

function httpGet(urlStr: string, redirectsLeft = MAX_REDIRECTS): Promise<HttpResult> {
  return new Promise((resolve) => {
    let parsed: NodeURL;
    try { parsed = new NodeURL(urlStr); }
    catch { return resolve({ connectError: true }); }

    const isHttps = parsed.protocol === "https:";
    const mod = isHttps ? https : http;

    const options: https.RequestOptions = {
      hostname: parsed.hostname,
      port:     parsed.port || (isHttps ? "443" : "80"),
      path:     (parsed.pathname || "/") + parsed.search,
      method:   "GET",
      timeout:  HTTP_TIMEOUT_MS,
      headers: {
        "User-Agent":      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/124.0",
        "Accept":          "text/html,application/xhtml+xml,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.5",
        "Connection":      "close",
      },
      rejectUnauthorized: true,
    };

    const req = (mod as typeof https).request(options, (res) => {
      const status = res.statusCode ?? 0;

      // Follow redirects
      if (status >= 300 && status < 400 && res.headers.location && redirectsLeft > 0) {
        res.resume();
        try {
          const next = new NodeURL(res.headers.location, urlStr).toString();
          httpGet(next, redirectsLeft - 1).then(resolve);
        } catch {
          resolve({ code: status });
        }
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

    req.on("timeout", () => { req.destroy(); resolve({ connectError: true }); });

    req.on("error", (err: NodeJS.ErrnoException) => {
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

interface Phase1Result {
  pass:        boolean;
  errorDetail: string;
  httpCode:    string;
  /** Non-terminal observation from the bare-HTTP hop. */
  hint:        string;
}

/**
 * ADVISORY pre-filter — it never reads page wording and never condemns a store on
 * a status code. Shopify answers this client with 429 challenges and transient 5xx
 * while a real browser gets HTTP 200 and a full storefront. See the 2026-08-12
 * false-positive audit in tools/modules/site-verdict.ts.
 */
async function phase1(url: string, hostResolved = true): Promise<Phase1Result> {
  const r  = await httpGet(url);
  const pf = preFilter(r, hostResolved);
  return { pass: pf.pass, errorDetail: pf.reason, httpCode: pf.httpStatus, hint: pf.hint };
}

// ─────────────────────────────────────────────────────────────────────────────
// PHASE 2 — PLAYWRIGHT CHAT WIDGET CHECK
// ─────────────────────────────────────────────────────────────────────────────

async function dismissPopups(page: Page): Promise<void> {
  const targets = [
    page.getByRole("button", { name: "Close" }).first(),
    page.getByRole("button", { name: /no,?\s*thanks/i }).first(),
    page.getByRole("link",   { name: /no,?\s*thanks/i }).first(),
    page.getByRole("button", { name: /i decline/i }).first(),
    page.getByLabel("Close").first(),
  ];
  for (const t of targets) {
    if (await t.isVisible({ timeout: 1_200 }).catch(() => false)) {
      await t.click({ timeout: 2_000 }).catch(() => {});
    }
  }
}

interface Phase2Result {
  /** Chat entry point visible. */
  found:   boolean;
  /** Non-empty when the browser confirmed a real barrier (password wall, dead page). */
  barrier: string;
  /** True when the barrier is only "unverified" (bot challenge, empty render). */
  review:  boolean;
  /** What was actually on screen (barrier rows only). */
  observed?:   string;
  /** Screenshot path (barrier rows only). */
  screenshot?: string;
}

/** Screenshots of every site this run reports as a store error. */
const SHOT_DIR = path.join(__dirname, "..", "reports", "access-shots", TODAY);

async function phase2(page: Page, url: string, isRetry = false): Promise<Phase2Result> {
  try {
    const resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: isRetry ? NAV_RETRY_MS : BROWSER_TIMEOUT_MS });
    let code   = resp?.status() ?? 0;

    // A JS storefront paints well after domcontentloaded — a blank page gets the
    // full budget before it is judged, not an instant "empty render" verdict.
    let wait = await waitForContent(page);

    // Accept cookie / region / age overlays; they cover the storefront and hide the
    // chat entry point. Accept-and-continue only, never decline.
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

    // A barrier is only real once the browser has confirmed it structurally.
    const cls = classifyRendered(ev);
    if (cls.verdict !== "ACCESSIBLE") {
      // Receipt for every negative verdict: a screenshot plus what was on screen.
      const vis  = await readVisible(page);
      const shot = await captureShot(page, SHOT_DIR, getDomain(url));
      return {
        found: false,
        barrier: `${cls.reason} (${cls.evidence})`,
        review: cls.verdict === "REVIEW",
        observed: describePage(ev, vis, wait),
        screenshot: shot,
      };
    }

    await dismissPopups(page);

    const candidates = [
      page.getByRole("group", { name: /shopping.?agent/i }).getByRole("button").first(),
      page.locator("#ads-agent-host button").first(),
      page.locator("[id*='ads-agent'] button, [class*='ads-agent'] button").first(),
      page.getByRole("button", { name: /ask me anything|shop with ai/i }).first(),
      page.getByRole("button", { name: /ai icon/i }).first(),
      page.getByTestId("entrypoint-text").first(),
      page.locator('.agent-button, [class*="chat-launcher"]').first(),
    ];

    const combined = candidates.reduce((acc, loc) => acc.or(loc));
    try {
      await combined.waitFor({ state: "visible", timeout: 9_000 });
      for (const c of candidates) {
        if (await c.isVisible({ timeout: 300 }).catch(() => false))
          return { found: true, barrier: "", review: false };
      }
    } catch { /* no candidate visible */ }

    return { found: false, barrier: "", review: false };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!isRetry && /timeout|exceeded|err_network|err_connection_reset/i.test(msg))
      return phase2(page, url, true);

    // Even a failed load gets a receipt — often the tab shows a real error page.
    const vis  = await readVisible(page);
    const shot = await captureShot(page, SHOT_DIR, getDomain(url));
    // A failed load is unverified, not a store error — don't mint a false barrier.
    return {
      found: false, barrier: `Browser error: ${msg.split("\n")[0]}`, review: true,
      observed: `navigation threw: ${msg.split("\n")[0]} · on-screen: ${vis.text.slice(0, 160) || "(nothing)"}`,
      screenshot: shot,
    };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// CONCURRENCY RUNNER
// ─────────────────────────────────────────────────────────────────────────────

async function runConcurrent<T, R>(
  items:       T[],
  fn:          (item: T, index: number) => Promise<R>,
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

// ─────────────────────────────────────────────────────────────────────────────
// CSV OUTPUT
// ─────────────────────────────────────────────────────────────────────────────

function csvCell(v: string): string {
  if (/[",\n\r]/.test(v)) return `"${v.replace(/"/g, '""')}"`;
  return v;
}

function writeCSV(results: ScanResult[], filePath: string): void {
  const HEADERS = ["#", "Domain", "URL", "Status", "Chat Widget", "Error Detail", "HTTP Code", "Scan Date", "What Was On Screen", "Screenshot"];

  const dataRows = results.map(r =>
    [r.rowNum, r.domain, r.url, r.status, r.chatWidget, r.errorDetail, r.httpCode, r.scanDate, r.observed, r.screenshot]
      .map(String).map(csvCell).join(",")
  );

  // Summary
  const active  = results.filter(r => r.status === "ACTIVE").length;
  const absent  = results.filter(r => r.status === "ABSENT").length;
  const errors  = results.filter(r => r.status === "STORE_ERROR").length;

  const cats = new Map<string, number>();
  for (const r of results.filter(r => r.status !== "ACTIVE")) {
    cats.set(r.errorDetail, (cats.get(r.errorDetail) ?? 0) + 1);
  }
  const catRows = [...cats.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([cat, n]) => `${csvCell(cat)},${n}`);

  const summary = [
    "",
    "SUMMARY",
    `Total Scanned,${results.length}`,
    `Active (Chat Found),${active}`,
    `Absent (No Chat),${absent}`,
    `Store Errors,${errors}`,
    "",
    "ERROR / ABSENCE BREAKDOWN",
    ...catRows,
  ];

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(
    filePath,
    [HEADERS.join(","), ...dataRows, ...summary].join("\r\n"),
    "utf8",
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// MAIN
// ─────────────────────────────────────────────────────────────────────────────

async function main() {
  // Resolve URL list (default: test-data/scan-list.json, override via --list)
  const listArg  = process.argv.indexOf("--list");
  const listFile = listArg !== -1
    ? path.resolve(process.argv[listArg + 1])
    : path.join(__dirname, "..", "test-data", "scan-list.json");

  const INPUT_URLS: string[] = JSON.parse(fs.readFileSync(listFile, "utf8"));
  const outFile = path.join(__dirname, "..", "reports", `chat-presence-${TODAY}.csv`);

  console.log(`\n${C.bold}Shopping Agent — Bulk Site Scanner${C.reset}`);
  console.log(`  Sites : ${INPUT_URLS.length}`);
  console.log(`  List  : ${listFile}`);
  console.log(`  Output: ${outFile}\n`);

  // ── Phase 0 — adID slugs (`vehillanos-com-co`) are not hostnames ───────────
  const targets = await runConcurrent(INPUT_URLS, async raw => {
    const t = await resolveTarget(raw);
    if (t.note) console.log(`  ${C.gray}↻ ${t.note}${C.reset}`);
    return { raw, ...t };
  }, PHASE1_CONCURRENCY);

  const URLS      = targets.map(t => t.url);
  const rawOf     = new Map(targets.map(t => [t.url, t.raw]));
  const deadHosts = new Set(targets.filter(t => t.dead).map(t => t.url));

  // ── Phase 1 ────────────────────────────────────────────────────────────────
  console.log(`${C.bold}Phase 1${C.reset}  HTTP pre-filter  (${PHASE1_CONCURRENCY} concurrent)\n`);

  const p1Results = await runConcurrent(URLS, async (url, i) => {
    const r = deadHosts.has(url)
      ? { pass: false, errorDetail: "DNS resolution failed - domain does not exist", httpCode: "", hint: "" }
      : await phase1(url);
    const icon = r.pass
      ? `${C.green}✓${C.reset}`
      : `${C.red}✗${C.reset}`;
    const detail = r.pass ? "" : `  ${C.gray}→ ${r.errorDetail}${C.reset}`;
    console.log(`  [${pad(i + 1, 3)}/${URLS.length}] ${icon} ${getDomain(url)}${detail}`);
    return { url, ...r };
  }, PHASE1_CONCURRENCY);

  const p1Pass = p1Results.filter(r => r.pass);
  const p1Fail = p1Results.filter(r => !r.pass);
  console.log(`\n  Done: ${C.green}${p1Pass.length} pass${C.reset} / ${C.red}${p1Fail.length} fail${C.reset}\n`);

  // ── Phase 2 ────────────────────────────────────────────────────────────────
  console.log(`${C.bold}Phase 2${C.reset}  Chat widget detection  (${PHASE2_CONCURRENCY} concurrent, ${p1Pass.length} sites)\n`);

  const browser = await chromium.launch({ headless: true }) as unknown as Browser;
  let p2Done = 0;

  const p2Results = await runConcurrent(p1Pass, async (site) => {
    const ctx  = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const page = await ctx.newPage() as unknown as Page;
    try {
      const r2 = await phase2(page, site.url);
      p2Done++;
      const icon = r2.found
        ? `${C.green}✓${C.reset}`
        : r2.barrier ? `${C.red}✗${C.reset}` : `${C.yellow}—${C.reset}`;
      const label = r2.found ? "CHAT FOUND" : (r2.barrier || "no chat");
      console.log(`  [${pad(p2Done, 3)}/${p1Pass.length}] ${icon} ${getDomain(site.url)}  ${C.gray}${label}${C.reset}`);
      return { url: site.url, ...r2, httpCode: site.httpCode };
    } finally {
      await ctx.close().catch(() => {});
    }
  }, PHASE2_CONCURRENCY);

  await (browser as any).close();

  // ── Assemble results ───────────────────────────────────────────────────────
  const p2Map = new Map(p2Results.map(r => [r.url, r]));

  const results: ScanResult[] = URLS.map((url, i) => {
    const p1     = p1Results[i];
    const domain = getDomain(url);
    const shown  = rawOf.get(url) ?? url;

    if (!p1.pass) {
      return { rowNum: i + 1, domain, url: shown, status: "STORE_ERROR", chatWidget: "N/A",
               errorDetail: p1.errorDetail, httpCode: p1.httpCode, scanDate: TODAY,
               observed: "not reachable — no browser page to show", screenshot: "" };
    }

    const p2    = p2Map.get(url);
    const found = p2?.found ?? false;

    // A browser-confirmed barrier is the only thing that makes a store an error.
    if (!found && p2?.barrier) {
      return {
        rowNum: i + 1, domain, url: shown,
        status:      "STORE_ERROR",
        chatWidget:  "N/A",
        errorDetail: p2.review ? `Unverified — ${p2.barrier}` : p2.barrier,
        httpCode:    p1.httpCode,
        scanDate:    TODAY,
        observed:    p2.observed ?? "",
        screenshot:  p2.screenshot ?? "",
      };
    }

    return {
      rowNum: i + 1, domain, url: shown,
      status:      found ? "ACTIVE"  : "ABSENT",
      chatWidget:  found ? "YES"     : "NO",
      errorDetail: found ? ""        : "Chat entry point not detected",
      httpCode:    p1.httpCode,
      scanDate:    TODAY,
      observed:    p2?.observed ?? "",
      screenshot:  p2?.screenshot ?? "",
    };
  });

  // ── Summary ────────────────────────────────────────────────────────────────
  const active = results.filter(r => r.status === "ACTIVE").length;
  const absent = results.filter(r => r.status === "ABSENT").length;
  const errors = results.filter(r => r.status === "STORE_ERROR").length;

  const cats = new Map<string, number>();
  for (const r of results.filter(r => r.status !== "ACTIVE")) {
    cats.set(r.errorDetail, (cats.get(r.errorDetail) ?? 0) + 1);
  }

  console.log(`\n${"═".repeat(56)}`);
  console.log(
    `  Total ${URLS.length}  |  ` +
    `${C.green}Active ${active}${C.reset}  |  ` +
    `${C.yellow}Absent ${absent}${C.reset}  |  ` +
    `${C.red}Store errors ${errors}${C.reset}`
  );
  console.log("─".repeat(56));
  for (const [cat, n] of [...cats.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${String(n).padStart(4)}x  ${cat}`);
  }
  console.log("═".repeat(56));

  // ── Write CSV ──────────────────────────────────────────────────────────────
  writeCSV(results, outFile);
  console.log(`\n${C.green}✓${C.reset} Saved: ${outFile}\n`);
}

main().catch(err => {
  console.error("\nFatal:", err);
  process.exit(1);
});
