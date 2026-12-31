/**
 * tools/woo-error-report.ts   —   npm run woo:errors
 *
 * "What WooCommerce API errors are we actually seeing, and on how many merchants?"
 *
 * Pulls the merchant roster, reads each one's onboarding-summary, and groups every error on
 * every failed step by NORMALISED SIGNATURE (errorSignature) — so the same failure across 40
 * merchants is ONE line carrying 40, not 40 lines. Classification is `classifyIngestError`,
 * the same code the export's "Error Catalog" sheet uses, so this and the workbook can never
 * disagree.
 *
 * Read-only: one GET per merchant (`onboarding-summary`) plus the batched brand list.
 * Nothing is written to the portal.
 *
 * Requires the shared CDP debug Chrome (localhost:9222) signed into MerchantPortal — the same
 * session the hub tabs use. MerchantPortal authorizes through the SPA, so every call is issued
 * from inside the page.
 *
 *   npm run woo:errors                    # experience=MCP, WooCommerce merchants only
 *   npm run woo:errors -- --all-platforms # include Shopify merchants too
 *   npm run woo:errors -- --experience=   # every experience, not just MCP
 *   npm run woo:errors -- --status=Shipped
 *   npm run woo:errors -- --ids=a,b,c     # just these adIDs (skips the roster pull)
 *   npm run woo:errors -- --limit=200 --concurrency=6
 *   npm run woo:errors -- --out=woo-errors.xlsx
 *
 * Rules (OPERATING-RULES.md §1): REVIEW is an answer — an unmatched wording is printed as
 * REVIEW and says the merchant stays on every work sheet; JSON parse failures are their own
 * unattributed section (§1 "JSON is checked FIRST"). §6: the roster filter is re-checked
 * client-side and an empty match aborts. §0: unreadable merchants are counted and the totals
 * are labelled a FLOOR.
 *
 * Output: console tables + <date>_WooCommerce-Errors.xlsx with sheets Error Catalog ·
 * Per Merchant · JSON - Review.
 *
 * Reading order: loadRoster → the main IIFE (read summaries → catalogErrors → print → workbook).
 */

import * as path from "path";
import * as XLSX from "xlsx";
import { PORTAL_BASE, PORTAL_HOST } from "./modules/portal-host";
import {
  analyzeSteps, catalogErrors, classifyIngestError, jsonReviewRows,
  type PiRow, type ErrorCatalogEntry,
} from "./modules/product-index";

// ── Config ── portal endpoints (host from portal-host.ts) and CLI options.
const BASE        = PORTAL_BASE;
const PORTAL_URL  = `${BASE}/portal/brands`;
const BRANDS_API  = `${BASE}/portal-api/merchants`;
const SUMMARY_API = `${BASE}/portal-api/merchants/onboarding-summary?advertiserId=`;
const CDP_URL     = "https://example.invalid";

/** `--name=value` → value; absent → `dflt`. `--experience=` (empty) is a real value: no filter. */
const arg = (name: string, dflt = ""): string => {
  const hit = process.argv.find(a => a.startsWith(`--${name}=`));
  return hit === undefined ? dflt : hit.slice(name.length + 3);
};
/** True when the bare `--name` flag is present. */
const flag = (name: string) => process.argv.includes(`--${name}`);

const EXPERIENCE  = arg("experience", "MCP");
const STATUS      = arg("status", "");
const IDS_ARG     = arg("ids", "");
const LIMIT       = Number(arg("limit", "0")) || 0;
const CONCURRENCY = Number(arg("concurrency", "5")) || 5;
const ALL_PLATFORMS = flag("all-platforms");
const OUT         = arg("out", "");

/** Delay between retries. */
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
/**
 * Shopify test by adID shape. Only Shopify is provable from an adID (§6); this script then
 * labels every NON-Shopify adID "WooCommerce" (Per Merchant sheet), which is the shortcut
 * §6 warns about — a WordPress merchant would be mislabelled. platformLabel() is the shared rule.
 */
const isShopify = (adID: string) => adID.toLowerCase().includes("myshopify.com");

/**
 * Resolve `p`, or `fallback` after `ms` — whichever first. A rejection also yields
 * `fallback`. Needed because page.evaluate() accepts no timeout (§6 footgun).
 */
function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>(resolve => {
    let done = false;
    const t = setTimeout(() => { if (!done) { done = true; resolve(fallback); } }, ms);
    p.then(v => { if (!done) { done = true; clearTimeout(t); resolve(v); } })
     .catch(() => { if (!done) { done = true; clearTimeout(t); resolve(fallback); } });
  });
}

/**
 * Attach to the signed-in debug Chrome over CDP and return a tab on the portal origin
 * (reused if one is open, otherwise the first tab is navigated there).
 */
async function connectPage(): Promise<any> {
  let pw: any;
  try { pw = require("playwright-core"); } catch { pw = require("@playwright/test"); }
  const browser = await pw.chromium.connectOverCDP(CDP_URL, { timeout: 20000 });
  const ctx  = browser.contexts()[0] ?? await browser.newContext();
  const page = ctx.pages().find((p: any) => p.url().includes(PORTAL_HOST))
            ?? ctx.pages()[0] ?? await ctx.newPage();
  if (!page.url().includes(PORTAL_HOST)) {
    await page.goto(PORTAL_URL, { timeout: 25000, waitUntil: "domcontentloaded" }).catch(() => {});
  }
  return page;
}

/** MerchantPortal authorizes its API through the SPA — issue every call from inside the page. */
async function fetchJson(page: any, url: string): Promise<{ status: number; json: any }> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await withTimeout(page.evaluate(async (u: string) => {
      try {
        const r = await fetch(u, { credentials: "include" });
        const t = await r.text();
        let j: any = null; try { j = JSON.parse(t); } catch { /* non-JSON */ }
        return { status: r.status, json: j };
      } catch (e) { return { status: -1, json: null }; }
    }, url).catch(() => ({ status: -2, json: null })), 25000, { status: -3, json: null } as any);
    // 200 and 404 are ANSWERS (404 = no onboarding summary exists) — returned as-is.
    // Anything else (5xx, network, timeout = -1/-2/-3) retries after 0.6s, 1.2s, 1.8s; after
    // three attempts the caller gets status -3, which it counts as "unreadable".
    if (res && (res.status === 200 || res.status === 404)) return res;   // 404 = never onboarded
    await sleep(600 * (attempt + 1));
  }
  return { status: -3, json: null };
}

/**
 * The roster. `/portal-api/merchants` answers HTTP 200 with the ENTIRE unfiltered list when it does
 * not understand a filter, so the requested experience/status is re-checked client-side —
 * the same footgun `loadSegment` and `fetchMcpBrands` guard.
 */
async function loadRoster(page: any): Promise<string[]> {
  const out: string[] = [];
  const norm = (v: unknown) => String(v ?? "").toLowerCase().replace(/[\s_-]/g, "");
  let mismatched = 0;
  for (let pageNo = 1; pageNo <= 200; pageNo++) {
    const q = new URLSearchParams({ page: String(pageNo), pageSize: "500" });
    if (EXPERIENCE) q.set("experience", EXPERIENCE);
    if (STATUS)     q.set("status", STATUS);
    const { status, json } = await fetchJson(page, `${BRANDS_API}?${q}`);
    if (status !== 200) throw new Error(`brand list HTTP ${status} on page ${pageNo}`);
    const items: any[] = Array.isArray(json?.items) ? json.items : Array.isArray(json) ? json : [];
    // Empty page ⇒ end of list. pageSize 500 (the list endpoint's cost knee, §2d); 200 pages max.
    if (!items.length) break;
    for (const it of items) {
      const ad = String(it?.AdID ?? it?.adID ?? "");
      if (!ad) continue;
      // Client-side re-filter (§6). norm() ignores case/space/_/- so "Merchant Testing" matches "MerchantTesting".
      if (EXPERIENCE && norm(it?.Experience) !== norm(EXPERIENCE)) { mismatched++; continue; }
      if (STATUS     && norm(it?.Status)     !== norm(STATUS))     { mismatched++; continue; }
      out.push(ad);
    }
    process.stdout.write(`\r  roster: ${out.length} adIDs…`);
    if (items.length < 500) break;
  }
  process.stdout.write("\n");
  if (mismatched) {
    console.log(`  ⚠ ${mismatched} row(s) did not match the requested filter and were DROPPED ` +
                `(the portal returns the whole list when it does not understand a filter).`);
  }
  if (!out.length) throw new Error("no rows matched the filter — refusing to run against the wrong population");
  return [...new Set(out)];
}

// ── Main ─────────────────────────────────────────────────────────────────────
// Roster (or --ids) → platform filter → limit → read every onboarding-summary with a pool
// of CONCURRENCY workers → catalogue → console report → workbook.
(async () => {
  console.log("\nWooCommerce API error report");
  console.log("────────────────────────────────────────────────────────");

  const page = await connectPage();
  console.log("  attached to the debug Chrome on 9222");

  let ids = IDS_ARG
    ? IDS_ARG.split(/[\s,]+/).map(s => s.trim()).filter(Boolean)
    : await loadRoster(page);

  const beforePlatform = ids.length;
  if (!ALL_PLATFORMS) ids = ids.filter(a => !isShopify(a));
  if (beforePlatform !== ids.length) {
    console.log(`  ${beforePlatform - ids.length} Shopify merchant(s) skipped (--all-platforms to include them)`);
  }
  if (LIMIT && ids.length > LIMIT) {
    console.log(`  ⚠ limited to the first ${LIMIT} of ${ids.length}`);
    ids = ids.slice(0, LIMIT);
  }
  console.log(`  reading onboarding-summary for ${ids.length} merchant(s), ${CONCURRENCY} at a time…\n`);

  // Each worker takes every CONCURRENCY-th adID (striding) — no shared queue needed.
  // Only failed-step fields of PiRow are filled; the rest are placeholders (cast through
  // unknown) because catalogErrors / jsonReviewRows read nothing else. 404 and unreadable
  // merchants produce no row at all — they are counted, not catalogued.
  const rows: PiRow[] = [];
  let done = 0, notFound = 0, unread = 0;
  const worker = async (start: number) => {
    for (let i = start; i < ids.length; i += CONCURRENCY) {
      const adID = ids[i];
      const { status, json } = await fetchJson(page, SUMMARY_API + encodeURIComponent(adID));
      if (status === 200 && json) {
        const a = analyzeSteps(json);
        rows.push({
          adID, verdict: "pass", statusLabel: "", errorDetails: "",
          failedSteps: a.failedSteps, skippedSteps: a.skippedSteps,
          missingRequired: a.missingRequired, allSteps: a.allSteps,
        } as unknown as PiRow);
      } else if (status === 404) notFound++;
      else unread++;
      done++;
      if (done % 10 === 0 || done === ids.length) {
        process.stdout.write(`\r  ${done}/${ids.length} read · ${notFound} never onboarded · ${unread} unreadable`);
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, (_, k) => worker(k)));
  process.stdout.write("\n\n");

  if (unread) {
    console.log(`⚠ ${unread} merchant(s) could NOT be read — they contribute nothing here, ` +
                `so every count below is a FLOOR, not an exact total.\n`);
  }

  const catalog: ErrorCatalogEntry[] = catalogErrors(rows);
  // "WooCommerce API" errors specifically — the family the question is about. Everything
  // else is still catalogued and printed separately, so nothing is silently dropped.
  const isWoo = (e: ErrorCatalogEntry) => /woocommerce api/i.test(e.sample);
  const woo   = catalog.filter(isWoo);
  const other = catalog.filter(e => !isWoo(e));

  /** One console table line. Note: any verdict other than REVIEW/Merchant (incl. "JSON") prints as OURS. */
  const line = (e: ErrorCatalogEntry) => {
    const v = e.cls.verdict === "REVIEW" ? "REVIEW  " : e.cls.verdict === "Merchant" ? "MERCHANT" : "OURS    ";
    return `  ${String(e.merchants).padStart(5)}  ${v}  ${(e.cls.kind || "-").padEnd(15)}  ${e.signature.slice(0, 96)}`;
  };

  const header = "  merch  verdict   kind             error (normalised)";
  // Merchant-hits double-count: one merchant fails productIngestion AND collectionIngestion
  // with the same cause, so the column sums well above the number of merchants affected.
  // Both numbers are reported rather than picking whichever reads better.
  const distinct = (list: ErrorCatalogEntry[]) => {
    const s = new Set<string>();
    for (const e of list) for (const a of e.adIDs) s.add(a);
    return s.size;
  };
  console.log(`WooCommerce API errors — ${woo.length} unique wordings · ` +
              `${woo.reduce((n, e) => n + e.merchants, 0)} merchant-hits ` +
              `(a merchant hitting the same cause on products AND categories counts twice; ` +
              `≥${distinct(woo)} distinct merchants in the samples)`);
  console.log("────────────────────────────────────────────────────────");
  console.log(header);
  for (const e of woo) console.log(line(e));

  if (other.length) {
    console.log(`\nEverything else on a failed step — ${other.length} unique`);
    console.log("────────────────────────────────────────────────────────");
    console.log(header);
    for (const e of other) console.log(line(e));
  }

  // JSON parse failures get their own section — they are not attributed to anyone, and the
  // field being read ("image.src") is what says whether this is ONE bug of ours or many
  // merchants with bad data.
  const jr = jsonReviewRows(rows);
  if (jr.length) {
    const byField = [...jr.reduce((m, j) => m.set(j.field, (m.get(j.field) ?? 0) + 1), new Map<string, number>())]
      .sort((a, b) => b[1] - a[1]);
    console.log(`\nJSON - REVIEW — ${jr.length} parse/deserialize failure(s) on ` +
                `${new Set(jr.map(j => j.adID)).size} merchant(s), NOT attributed`);
    console.log("────────────────────────────────────────────────────────");
    console.log("  merch  field (model property)");
    for (const [f, n] of byField) console.log(`  ${String(n).padStart(5)}  ${f}`);
    console.log("  ↳ the store may be serving non-JSON, OR our model may be wrong for a valid");
    console.log("    payload. These merchants stay on every work sheet until someone decides.");
  }

  // Rollup + REVIEW call-out: wordings no rule claims are listed by name (§1 REVIEW is an answer).
  const rev = catalog.filter(e => e.cls.verdict === "REVIEW");
  console.log(`\nRollup — ${rows.length} merchants read · ${catalog.length} unique errors · ` +
              `${catalog.filter(e => e.cls.verdict === "Merchant").length} merchant-side · ` +
              `${catalog.filter(e => e.cls.verdict === "Ours").length} ours · ${rev.length} REVIEW`);
  if (rev.length) {
    console.log(`⚠ ${rev.length} wording(s) match NO rule — nobody has decided whose they are, ` +
                `so those merchants stay on every work sheet:`);
    for (const e of rev) console.log(`   ${e.merchants}× ${e.signature.slice(0, 110)}`);
  }

  // ── Workbook ───────────────────────────────────────────────────────────────
  // Error Catalog sheet: one row per normalised signature, with a verbatim sample for tickets
  // (§8 "carry both the signature and a verbatim sample"). "Excluded From Sheets?" mirrors
  // the export's scope gate: merchant-side ⇒ out; undetermined cause is labelled so.
  const wb = XLSX.utils.book_new();
  const aoa: (string | number)[][] = [[
    "Verdict", "Blocker Kind", "Cause", "Merchants", "Occurrences", "Excluded From Sheets?",
    "What To Do", "Steps Affected", "Error (normalised signature)", "Error (verbatim sample)",
    "Sample adIDs",
  ]];
  for (const e of catalog) {
    aoa.push([
      e.cls.verdict === "REVIEW" ? "REVIEW — unclassified" : e.cls.verdict,
      e.cls.kind || "(none)", e.cls.label, e.merchants, e.occurrences,
      e.cls.excludes
        ? (e.cls.determined ? "Yes — merchant-side" : "Yes — merchant-side (CAUSE UNDETERMINED)")
        : "No — still on every work sheet",
      e.cls.action, e.steps.join(" · "), e.signature, e.sample, e.adIDs.join(" · "),
    ]);
  }
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws["!cols"] = [{ wch: 22 }, { wch: 16 }, { wch: 46 }, { wch: 11 }, { wch: 12 }, { wch: 32 },
                 { wch: 70 }, { wch: 36 }, { wch: 90 }, { wch: 90 }, { wch: 60 }];
  ws["!autofilter"] = { ref: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: Math.max(aoa.length - 1, 1), c: 10 } }) };
  XLSX.utils.book_append_sheet(wb, ws, "Error Catalog");

  // One row per merchant × error, so an adID can be filtered out of the grouped view.
  const dAoa: (string | number)[][] = [["adID", "Platform", "Step", "Verdict", "Kind", "Error (verbatim)"]];
  for (const r of rows) {
    for (const st of r.failedSteps ?? []) {
      const t = (st.errorMessage || "").replace(/\s+/g, " ").trim();
      if (!t) continue;
      const c = classifyIngestError(st.stepName, t);
      dAoa.push([r.adID, isShopify(r.adID) ? "Shopify" : "WooCommerce", st.stepName,
                 c.verdict, c.kind || "(none)", t]);
    }
  }
  const wsD = XLSX.utils.aoa_to_sheet(dAoa);
  wsD["!cols"] = [{ wch: 42 }, { wch: 14 }, { wch: 30 }, { wch: 12 }, { wch: 16 }, { wch: 110 }];
  wsD["!autofilter"] = { ref: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: Math.max(dAoa.length - 1, 1), c: 5 } }) };
  XLSX.utils.book_append_sheet(wb, wsD, "Per Merchant");

  // JSON - Review sheet — the same rows both exports carry.
  const jAoa: (string | number)[][] = [[
    "adID", "Field (model property)", "JSON Path", "Step", "Found On", "Position", "Error (verbatim)",
  ]];
  for (const j of jr) jAoa.push([j.adID, j.field, j.path, j.step, j.source, j.detail, j.error]);
  const wsJ = XLSX.utils.aoa_to_sheet(jAoa);
  wsJ["!cols"] = [{ wch: 42 }, { wch: 24 }, { wch: 26 }, { wch: 26 }, { wch: 34 }, { wch: 46 }, { wch: 110 }];
  wsJ["!autofilter"] = { ref: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: Math.max(jAoa.length - 1, 1), c: 6 } }) };
  XLSX.utils.book_append_sheet(wb, wsJ, "JSON - Review");

  const stamp = new Date().toISOString().slice(0, 10);
  // Note: plain XLSX.writeFile, not the hub's writeXlsx() — a verbatim error over 32,767
  // chars would make SheetJS throw here (§6). boundErrorText upstream normally prevents it.
  const out = OUT || path.resolve(process.cwd(), `${stamp}_WooCommerce-Errors.xlsx`);
  XLSX.writeFile(wb, out);
  console.log(`\nWorkbook: ${out}`);
  console.log(`  · Error Catalog — one row per unique error`);
  console.log(`  · Per Merchant  — one row per merchant × error, for filtering to an adID\n`);
  process.exit(0);
})().catch(e => {
  console.error("\n✖ " + String(e?.message ?? e).split("\n")[0]);
  console.error("  The debug Chrome must be running on port 9222 and signed into MerchantPortal.");
  process.exit(1);
});
