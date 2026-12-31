/**
 * tools/modules/step-matrix.ts  (ns = "sm")
 *
 * Step Matrix — paste adIDs, get the onboarding step table for each one as a grid:
 * ONE ROW PER MERCHANT, ONE COLUMN PER STEP. The ad-hoc form of the export's "Step Matrix"
 * sheet, for when you have a list of merchants in hand and do not want to run the whole
 * MCP pipeline to look at them.
 *
 * Same rules as the export, from the same code — `EXPECTED_STEPS` / `stepGaps()` in
 * product-index.ts — so a cell here and a cell there can never disagree:
 *
 *   Success · Success (N/A) · Failed · Skipped · MISSING · (no status) · n/a (Shopify only)
 *
 * A CLOSED set of values, one dropdown entry each, so the copy-out workflow is: filter a
 * step column → select the adID column → paste.
 *
 * ── Merchant-side blocked merchants are REMOVED from the matrix ───────────────
 * An ingest only the MERCHANT can unblock — credentials not found (re-OAuth), a suspended
 * host, a CDN/WAF blocking our egress, a missing REST route, DNS/TLS, a refused connection,
 * a page where the API should be — makes every step below ingestion fail for that one
 * reason. Same `isMerchantBlocked` rule the MCP export applies since 2026-08-31 (and the
 * credential case since 2026-07-27), read from the same code so the two cannot disagree.
 * Removed — never dropped: their own filter option, KPI tile, log line and export sheet.
 *
 * ⚠ A 429 / 5xx / OutOfMemory / index-capacity failure on the same step is OURS and stays
 * on the matrix — see OURS_INGEST_RE in product-index.ts.
 *
 * ── Why it does NOT reuse enrichProductIndex ──────────────────────────────────
 * That function is the fleet pipeline: it also pulls readiness, the Discussion, webhooks
 * and the case log for every adID. Here the question is only "what does the step table
 * say", so this fetches ONE endpoint per merchant (onboarding-summary) plus one batched
 * brand search for Status/Platform. A 50-id lookup costs ~52 calls instead of ~200.
 *
 * Routes:
 *   POST /sm/lookup  — { ids: string[] | "a,b,c" }
 *   POST /sm/cancel  — cancel an in-progress lookup
 *   GET  /sm/export  — xlsx of the last lookup (Step Matrix · Step Gaps · Error Catalog ·
 *                      Merchant-Side Blocked)
 *
 * SSE events (ns = "sm"):
 *   { type:"log",  text, cls }
 *   { type:"row",  index, total, row }
 *   { type:"done", summary }
 *   { type:"error", message, fatal? }
 *
 * Requires the shared CDP debug Chrome (localhost:9222) signed into MerchantPortal. Reuses
 * /ds/launch-chrome + /ds/check-cdp like the other portal-backed tabs.
 *
 * Rules: §5 "one rule, two surfaces" — `smCell` ↔ the export's `matrixCell`, and the
 * merchant-side carve-out ↔ `merchantBlockedReason()` (pinned together by test); §0 — an
 * unread summary is a BLANK row with a note, never a clean one; §6 — `?search=` rows are
 * matched back to the ids asked for; §2d split-run — inputs over SPLIT_SIZE are worked in
 * parts, exportable after each. Unlike the MCP export's Step Matrix sheet, this ad-hoc tab
 * applies no eligibility/state scope: it shows exactly the merchants pasted.
 *
 * Reading order: SmRow + smCell → createSmModule.run (lookup loop) → buildWorkbook → routes.
 */

import * as http from "http";
import * as XLSX from "xlsx";
import { BroadcastFn, jsonRes, readBody, writeXlsx } from "./shared";
import { chunk, chunkNote, prependRunStatus, SPLIT_SIZE } from "./split-run";
import { fetchMcpBrands } from "./product-index";

/**
 * Load a whole GROUP instead of a pasted list (2026-12-17, ops: "when I select MCP only it loads the merchants with any
 * missing step; if nothing is missed we do not need them — same for Processing / Merchant Testing and Waitlisted").
 * The list is pulled read-only (list pages only), then each merchant's step table is read as for a pasted list, and
 * ONLY merchants with at least one MISSING step are listed — the complete ones are counted, never listed. An unread row
 * stays listed (UNKNOWN is never "complete"). Each group re-asserts its filter client-side (§6).
 */
export const SM_GROUPS = {
  mcp:        { label: "MCP Only (every state)", pulls: [{ experience: "MCP" }] },
  processing: { label: "Processing / Merchant Testing (every experience)",
                pulls: [{ filter: "status=Processing", requireStatus: "Processing" }, { filter: "status=Merchant%20Testing", requireStatus: "Merchant Testing" }] },
  waitlisted: { label: "Waitlisted (every experience)", pulls: [{ filter: "status=Waitlisted", requireStatus: "Waitlisted" }] },
} as const;
export type SmGroup = keyof typeof SM_GROUPS;
/** Is this row hidden in a group load? Found, not merchant-side blocked, and no MISSING step. */
export const smCompleteHidden = (r: { found: boolean; clientBlocked: boolean; missing: number }): boolean =>
  r.found && !r.clientBlocked && r.missing === 0;
import { PORTAL_BASE, PORTAL_HOST } from "./portal-host";
import { stepPriorityTable, priorityMissing, STEP_TIER_LABEL } from "./step-priority";
import { autoSendMode } from "./fix-auto-send";
/** Who sends each step column (step-priority.ts) — the Step Matrix's priority row, sent with every start and done. */
export const smPriority = () => ({ steps: stepPriorityTable(EXPECTED_STEPS.map(e => e.label)), autoSend: autoSendMode() });
import { attachDebugChrome } from "./debug-chrome";
import {
  analyzeSteps, stepGaps, EXPECTED_STEPS, stepMatches, isSkippedStatus, merchantBlockedReason,
  catalogErrors, jsonReviewRows, platformLabel,
  type PiRow, type StepGap,
} from "./product-index";

const BASE        = PORTAL_BASE;
const PORTAL_URL  = `${BASE}/portal/brands`;
const BRANDS_API  = `${BASE}/portal-api/merchants`;
const SUMMARY_API = `${BASE}/portal-api/merchants/onboarding-summary?advertiserId=`;
// Hardcoded debug-Chrome endpoint (does not follow PORTAL_CDP_URL).
const CDP_URL     = "https://example.invalid";

// 3000 → 60000 (2026-10-12): past SPLIT_SIZE the run is worked in parts (split-run.ts) and
// exportable after each one, instead of checking 3,000 and dropping the rest. This is now a
// memory ceiling only.
const MAX_INPUTS  = Number(process.env.SM_MAX_INPUTS     || 60000);
const ATTACH_MS   = Number(process.env.SM_ATTACH_TIMEOUT || 20000);   // wall clock for the whole CDP attach
const EVAL_MS     = Number(process.env.SM_EVAL_TIMEOUT   || 20000);   // wall clock per in-page fetch (page.evaluate has no timeout — §6)
const CONCURRENCY = Number(process.env.SM_CONCURRENCY    || 5);       // parallel onboarding-summary reads
// ids per brand search: ONE (2026-12-19 — a comma list now answers nothing; see SEARCH_CHUNK in portal.ts)
const SEARCH_CHUNK = 1;

/** The cell vocabulary. Exported so the GUI and the tests key off ONE list. */
export const SM_CELLS = [
  "Success", "Success (N/A)", "Failed", "Skipped", "MISSING", "(no status)", "n/a (Shopify only)",
  "n/a (content agent)",
] as const;
export type SmCell = typeof SM_CELLS[number];

/** One pasted merchant: its counts, the per-step cells and the gap detail. Streamed as `row` events. */
export interface SmRow {
  input:    string;     // as pasted (trimmed)
  adID:     string;     // same as input — no canonicalisation beyond trim
  found:    boolean;   // the onboarding-summary payload was read
  note:     string;    // why not, when found === false
  state:    string;    // lifecycle Status ("" = the brand search did not answer)
  platform: string;    // Shopify | WooCommerce  (actually platformLabel(): also WordPress / "Non-Shopify (unknown)")
  failed:   number;
  missing:  number;
  skipped:  number;
  na:       number;    // N/A timing + no-status
  total:    number;
  portalMissing: string;              // onboardingOverallStatus.missingSteps — a DIFFERENT source
  cells:    Record<string, SmCell | "">;   // step label → cell
  gaps:     StepGap[];
  /**
   * MERCHANT-SIDE BLOCKED — the ingest can only be cleared by the merchant (re-OAuth,
   * suspended host, CDN/WAF, missing REST route, DNS, TLS, refused connection, a page where
   * the API should be). Every step downstream of ingestion then reads Failed/MISSING for
   * that one reason, so the row is REMOVED from the matrix, its counts and the export's
   * Step Matrix / Step Gaps sheets — the same fully-out-of-scope rule the MCP export
   * applies. Never dropped: it keeps its own filter option, KPI tile and export sheet.
   */
  clientBlocked: boolean;
  blocker:  string;   // the ingestion error verbatim; "" unless clientBlocked
}

/** Promise delay for retry backoff. */
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/**
 * Race `p` against `ms`; resolve `fallback` on timeout OR rejection (never throws).
 * `fallback` is a sentinel meaning "did not answer". `p` keeps running in the background.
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
 * One cell. Mirrors the export's `matrixCell` exactly — if this drifts, the ad-hoc view
 * and the workbook start telling different stories about the same merchant.
 *
 * @param r         the analysed payload (only `allSteps` is read)
 * @param e         one EXPECTED_STEPS entry (the portal's 15-step table)
 * @param isShopify false ⇒ Shopify-only steps read "n/a (Shopify only)"
 * @param isContent true  ⇒ commerce-only steps read "n/a (content agent)" (WordPress / AgentKind=content)
 * Order matters: platform N/A → no row (MISSING) → Failed → Skipped (checked before success,
 * since a skipped step can carry success:false — §4) → blank status → Success, with
 * "Success (N/A)" when the step has no timing (not an error — §4).
 */
export function smCell(
  r: PiRow, e: typeof EXPECTED_STEPS[number], isShopify: boolean, isContent = false,
): SmCell {
  if (e.shopifyOnly && !isShopify) return "n/a (Shopify only)";
  // The content agent runs Brand Voice Config + Product Ingestion and nothing else; the
  // other twelve are absent BY DESIGN, so a blank cell here is not a MISSING step.
  if (e.commerceOnly && isContent) return "n/a (content agent)";
  const s = (r.allSteps ?? []).find(x => stepMatches(e, x.stepName, x.stepName));
  if (!s) return "MISSING";
  const st = (s.status || "").trim();
  if (/fail|error/i.test(st)) return "Failed";
  if (isSkippedStatus(st))    return "Skipped";
  if (!st)                    return "(no status)";
  return s.elapsedSec == null ? "Success (N/A)" : "Success";
}

/**
 * Build the Step Matrix module (called once by hub-server.ts; routes under `/sm/*`).
 * One lookup at a time; results kept in memory for /sm/export until the next lookup.
 */
export function createSmModule(broadcast: BroadcastFn) {
  let running    = false;
  let cancelFlag = false;
  let lastRows: SmRow[] = [];
  /** Split-run status for the export ("" = not split) and the inputs not checked yet. */
  let lastSplit: { note: string; unchecked: string[] } = { note: "", unchecked: [] };
  // The analysed payloads behind `lastRows`, kept for the Error Catalog sheet: SmRow holds
  // gaps and cells, not the raw step errors the catalogue groups. Cleared with every run.
  let lastPi: PiRow[] = [];
  /** Bumped per lookup AND on cancel, so a wedged run can never pin `running`. */
  let runSeq = 0;
  let runStartedAt = 0;

  const log = (text: string, cls: "ok" | "err" | "info" | "warn" = "info") =>
    broadcast("sm", { type: "log", text, cls });

  /**
   * Attach to the debug Chrome; return a page on the portal origin, or `{ page: null, fatal }`.
   * Same shape as portal.ts's connectPortal (kept local). Never throws.
   */
  /* eslint-disable @typescript-eslint/no-explicit-any */
  async function connectPage(): Promise<{ page: any; fatal?: string }> {
    let pw: any;
    try { pw = require("playwright-core"); } catch {
      try { pw = require("@playwright/test"); } catch (e) {
        return { page: null, fatal: "Playwright not available: " + String(e) };
      }
    }
    try {
      // connectOverCDP's own `timeout` bounds the handshake only — target discovery after
      // it can hang forever on a busy debug Chrome. Race the whole attach on a wall clock.
      const attached = await withTimeout((async () => {
        const browser = await attachDebugChrome(pw, ATTACH_MS, CDP_URL);   // HUB_CHROME=v2 ⇒ the hub's own tab
        const ctx  = browser.contexts()[0] ?? await browser.newContext();
        const page = ctx.pages().find((p: any) => p.url().includes(PORTAL_HOST))
                  ?? await ctx.newPage();   // never the user's first tab (2026-12-11)
        return { page };
      })(), ATTACH_MS, null as null | { page: any });
      if (!attached) {
        return { page: null,
          fatal: `Attach to the debug Chrome timed out after ${Math.round(ATTACH_MS / 1000)}s — close the extra debug Chrome windows (or restart it) and retry.` };
      }
      const { page } = attached;
      if (!page.url().includes(PORTAL_HOST)) {
        await page.goto(PORTAL_URL, { timeout: 25000, waitUntil: "domcontentloaded" }).catch(() => {});
        await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {});
      }
      return { page };
    } catch (e) {
      return { page: null, fatal: "Chrome not reachable on port 9222: " + String(e).split("\n")[0].slice(0, 140) };
    }
  }

  /**
   * MerchantPortal authorizes its API through the SPA — issue every call from inside the page.
   * Up to 3 attempts (backoff 0.6s, 1.2s, 1.8s). Returns the HTTP status alongside the body
   * so callers can tell 404 ("never onboarded") from a failure. Negative statuses are
   * sentinels: -1 fetch threw in the page · -2 evaluate rejected · -3 timeout / out of retries.
   */
  const fetchJson = async (page: any, url: string): Promise<{ status: number; json: any }> => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await withTimeout(page.evaluate(async (u: string) => {
        try {
          const r = await fetch(u, { credentials: "include" });
          const t = await r.text();
          let j: any = null; try { j = JSON.parse(t); } catch { /* non-JSON */ }
          return { status: r.status, json: j };
        } catch (e) { return { status: -1, json: null, err: String(e) }; }
      }, url).catch(() => ({ status: -2, json: null })), EVAL_MS, { status: -3, json: null } as any);
      if (res && res.status === 200) return res;
      // A 404 is a real answer (never onboarded) — do not burn retries on it.
      if (res && res.status === 404) return res;
      await sleep(600 * (attempt + 1));
    }
    return { status: -3, json: null };
  };

  /**
   * Status + Platform for the pasted ids, batched. Best-effort: the matrix does not need
   * it, so a failure degrades to a BLANK state and the adID-derived platform rather than
   * failing the run. `/portal-api/merchants?search=` answers 200 with the ENTIRE list when it does
   * not understand the query, so rows are matched back to the ids we asked for.
   */
  async function fetchMeta(page: any, ids: string[]): Promise<Map<string, { state: string; platform: string; agentKind: string }>> {
    const out = new Map<string, { state: string; platform: string; agentKind: string }>();
    for (let i = 0; i < ids.length; i += SEARCH_CHUNK) {
      if (cancelFlag) break;
      const chunk = ids.slice(i, i + SEARCH_CHUNK);
      // pageSize = 4× the chunk: headroom for fuzzy search hits beyond the exact ids.
      const url = `${BRANDS_API}?search=${encodeURIComponent(chunk.join(","))}&page=1&pageSize=50`;   // a one-adID search can still match other brands by text
      const { json } = await fetchJson(page, url);
      const items: any[] = Array.isArray(json?.items) ? json.items : Array.isArray(json) ? json : [];
      const want = new Set(chunk.map(c => c.toLowerCase()));
      for (const it of items) {
        const ad = String(it?.AdID ?? it?.adID ?? "").toLowerCase();
        if (!ad || !want.has(ad)) continue;      // never attach "whatever came back"
        out.set(ad, {
          state: String(it?.Status ?? ""), platform: String(it?.Platform ?? ""),
          agentKind: String(it?.AgentKind ?? ""),
        });
      }
    }
    return out;
  }

  /**
   * One lookup: attach → per part: batched meta search → onboarding-summary per id (CONCURRENCY
   * workers, strided) → row events → summary logs (blocked carve-out, error catalogue, JSON
   * review, unread count) → `done`. `seq` identifies this run; once a cancel or a newer run
   * bumps runSeq, `stale()` turns true and this run stops emitting.
   */
  async function run(ids: string[], seq: number, onlyMissing = false): Promise<void> {
    let hiddenComplete = 0;
    const stale = () => seq !== runSeq;
    log(`Attaching to the debug Chrome on port 9222…`);
    const { page, fatal } = await connectPage();
    if (stale()) return;
    if (!page) {
      broadcast("sm", { type: "error", fatal: true, message: fatal ?? "Could not attach to Chrome" });
      return;
    }
    log(`Connected. Reading the onboarding step table for ${ids.length} merchant(s)…`, "ok");

    // Past SPLIT_SIZE: parts of ≤ SPLIT_SIZE, back to back, exportable after each one.
    const parts = chunk(ids);
    if (parts.length > 1) log(`${ids.length} merchant(s) — over ${SPLIT_SIZE}, so worked in ${parts.length} parts; the export is ready after each part.`, "info");
    const meta = new Map<string, { state: string; platform: string; agentKind: string }>();
    const rows: SmRow[] = new Array(ids.length);   // indexed like `ids`; empty slot = not checked
    // notFound = summary unreadable · noHit = no brand-search row (State blank) · offset = part start
    let done = 0, notFound = 0, offset = 0, noHit = 0;
    lastSplit = { note: "", unchecked: [] };

    // Per-part loop (body not re-indented).
    for (let p = 0; p < parts.length; p++) {
    const lo = offset, hi = offset + parts[p].length;
    offset = hi;
    log(`${parts.length > 1 ? `Part ${p + 1}/${parts.length} — ` : ""}Looking up Status / Platform (batched, ${Math.ceil(parts[p].length / SEARCH_CHUNK)} call(s))…`);
    const partMeta = await fetchMeta(page, parts[p]);
    if (stale()) return;
    for (const [k, v] of partMeta) meta.set(k, v);
    noHit += parts[p].length - partMeta.size;

    // Worker k handles indices lo+k, lo+k+CONCURRENCY, … (strided, no shared cursor).
    const worker = async (start: number) => {
      for (let i = lo + start; i < hi; i += CONCURRENCY) {
        if (cancelFlag || stale()) return;
        const input = ids[i];
        const m = meta.get(input.toLowerCase());
        const platform = platformLabel(input, m?.platform ?? "");
        const isShopify = /shopify/i.test(platform);
        // KNOWN content agent only — a blank AgentKind keeps the full commerce expectations.
        const isContent = /^\s*content\s*$/i.test(m?.agentKind ?? "") || /wordpress/i.test(platform);
        const base: SmRow = {
          input, adID: input, found: false, note: "", state: m?.state ?? "",
          platform, failed: 0, missing: 0, skipped: 0, na: 0, total: 0,
          portalMissing: "", cells: {}, gaps: [], clientBlocked: false, blocker: "",
        };

        const { status, json } = await fetchJson(page, SUMMARY_API + encodeURIComponent(input));
        if (cancelFlag || stale()) return;

        if (status !== 200 || !json || json?.error !== undefined) {
          // UNKNOWN, never "clean". An unreadable payload and a merchant with a perfect
          // step table must never render the same way.
          base.note = status === 404
            ? "no onboarding-summary (never onboarded)"
            : status === 200 ? "onboarding-summary returned a non-JSON / error payload"
            : `onboarding-summary HTTP ${status}`;
          for (const e of EXPECTED_STEPS) base.cells[e.label] = "";
          notFound++;
        } else {
          // Read: analyse with THE shared derivation, then wrap it as a minimal PiRow so the
          // export's functions (stepGaps / merchantBlockedReason / catalogErrors) apply unchanged.
          // `verdict: "pass"` is a placeholder — no Product Index verdict is read by this tool.
          const a = analyzeSteps(json);
          const pr = { adID: input, verdict: "pass", statusLabel: "", errorDetails: "",
                       failedSteps: a.failedSteps, skippedSteps: a.skippedSteps,
                       missingRequired: a.missingRequired, allSteps: a.allSteps,
                       verify: a.verify } as unknown as PiRow;
          // stepGaps answers undefined only with no PiRow; here we always have one, so `?? []` is safe.
          const gaps = stepGaps(pr, platform, m?.agentKind ?? "") ?? [];
          lastPi.push(pr);
          base.found = true;
          base.gaps  = gaps;
          // Only the failed-ingestion-step branch can fire here: this tool reads the
          // onboarding-summary alone, so there is no Product Index verdict for the
          // "not reached" branch to test. That branch is the primary signal anyway.
          base.blocker = merchantBlockedReason(pr);
          base.clientBlocked = base.blocker !== "";
          base.portalMissing = (a.missingRequired ?? []).join(", ");
          base.failed  = gaps.filter(g => g.kind === "failed").length;
          base.missing = gaps.filter(g => g.kind === "missing").length;
          base.skipped = gaps.filter(g => g.kind === "skipped").length;
          base.na      = gaps.filter(g => g.kind === "na_timing" || g.kind === "no_status").length;
          base.total   = gaps.length;
          for (const e of EXPECTED_STEPS) base.cells[e.label] = smCell(pr, e, isShopify, isContent);
        }

        done++;
        // A group load lists only merchants with a MISSING step; the complete ones are counted (never listed).
        if (onlyMissing && smCompleteHidden(base)) { hiddenComplete++; continue; }
        rows[i] = base;
        broadcast("sm", { type: "row", index: done, total: ids.length, row: base });
      }
    };

    // NB: workers stride by CONCURRENCY, so starting fewer than CONCURRENCY workers (a part
    // smaller than CONCURRENCY) is still complete — each index lo..hi-1 belongs to one worker k < hi-lo.
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, hi - lo) }, (_, k) => worker(k)));
    if (stale()) return;
    // Publish what is done so far — the export works after every part.
    lastRows = rows.filter(Boolean);
    if (parts.length > 1) {
      lastSplit = { note: chunkNote(p + 1, parts.length, hi, ids.length),
                    unchecked: cancelFlag ? ids.filter((_, i) => !rows[i]) : ids.slice(hi) };
      log(lastSplit.note, p + 1 < parts.length ? "warn" : "ok");
      broadcast("sm", { type: "part", part: p + 1, parts: parts.length, checked: hi, total: ids.length });
    }
    if (cancelFlag) break;
    }
    if (noHit > 0) {
      // Blank state is UNKNOWN, not "no state" — say how many so a blank column is never
      // mistaken for the portal reporting nothing.
      log(`${noHit} merchant(s) had no brand-search hit — their State column stays BLANK (unknown), and Platform falls back to the adID.`, "warn");
    }

    // The matrix population = everything pasted MINUS the merchant-side blocked merchants.
    // Every headline below is counted off `matrix`, so one of them can never sit at the top
    // of a "with a failed step" count for a failure only the merchant can clear.
    const blocked  = lastRows.filter(r => r.clientBlocked);
    const matrix   = lastRows.filter(r => !r.clientBlocked);
    const withFail = matrix.filter(r => r.failed > 0).length;
    const withMiss = matrix.filter(r => r.missing > 0).length;
    const clean    = matrix.filter(r => r.found && r.total === 0).length;
    log(`Done — ${matrix.length} merchant(s) on the matrix: ${withFail} with a failed step · ${withMiss} with a missing step · ${clean} fully clean · ${notFound} not read.`,
        withFail > 0 ? "warn" : "ok");
    if (blocked.length > 0) {
      log(`  ↳ ${blocked.length} merchant(s) REMOVED from the matrix — MERCHANT-SIDE BLOCKED (re-OAuth · suspended host · ` +
          `CDN/WAF · REST route · DNS · TLS · refused connection · non-JSON page). Only the merchant can clear it, so every ` +
          `step below ingestion fails for one reason that is not ours. Filter "Merchant-side blocked (excluded)" to see them; ` +
          `they keep their own export sheet. A 429 / 5xx / OutOfMemory / index-capacity failure is OURS and stays on the matrix.`, "warn");
      for (const b of blocked.slice(0, 8)) log(`     ${b.adID} — ${b.blocker.slice(0, 110)}`, "warn");
      if (blocked.length > 8) log(`     …+${blocked.length - 8} more`, "warn");
    }
    // The unique-error rollup — the answer to "what distinct things are going wrong here".
    {
      const cat = catalogErrors(lastPi);
      if (cat.length > 0) {
        const rev = cat.filter(e => e.cls.verdict === "REVIEW");
        log(`  ↳ ${cat.length} unique error(s) across every failed step — ` +
            `${rev.length} REVIEW · ${cat.filter(e => e.cls.verdict === "Merchant").length} merchant-side · ` +
            `${cat.filter(e => e.cls.verdict === "Ours").length} ours. Sheet: "Error Catalog".`,
            rev.length > 0 ? "warn" : "info");
        for (const e of rev.slice(0, 6)) {
          log(`     REVIEW · ${e.merchants} merchant(s) · ${e.signature.slice(0, 120)}`, "warn");
        }
        if (rev.length > 6) log(`     …+${rev.length - 6} more REVIEW error(s) on the sheet`, "warn");
      }
    }
    // JSON parse failures — their own line, because they are NOT attributed to anyone.
    {
      const jr = jsonReviewRows(lastPi);
      if (jr.length > 0) {
        const ads = new Set(jr.map(j => j.adID));
        const fields = [...jr.reduce((m, j) => m.set(j.field, (m.get(j.field) ?? 0) + 1), new Map<string, number>())]
          .sort((a, b) => b[1] - a[1]).slice(0, 4).map(([f, n]) => `${f} ×${n}`).join(" · ");
        log(`  ↳ ${jr.length} JSON parse/deserialize failure(s) on ${ads.size} merchant(s) — ${fields}. ` +
            `NOT attributed: the store may be serving non-JSON, or OUR model may be wrong for a valid payload. ` +
            `They stay on the matrix. Sheet: "JSON - Review".`, "warn");
      }
    }
    if (onlyMissing) log(`Group load: ${ids.length} read · ${lastRows.length} listed (a missing step, merchant-side blocked, or not read) · ${hiddenComplete} complete — not listed.`, "ok");
    if (notFound > 0) {
      log(`  ↳ ${notFound} merchant(s) could NOT be read — their row is blank, which means UNKNOWN, not "no gaps".`, "warn");
    }
    broadcast("sm", {
      type: "done",
      summary: {
        total: matrix.length, found: matrix.length - notFound, notFound, withFail, withMiss, clean,
        clientBlocked: blocked.length, pasted: lastRows.length,
        ...(onlyMissing ? { group: true, read: ids.length, hiddenComplete } : {}),
        // MISSING cells per priority over the matrix (merchant-side blocked rows are off it; an unread cell never counts).
        missingByTier: priorityMissing(matrix, EXPECTED_STEPS.map(e => e.label)),
      },
      priority: smPriority(),
    });
  }

  /**
   * The export: [Run Status if PARTIAL] · Step Matrix · Step Gaps · Error Catalog ·
   * JSON - Review · Merchant-Side Blocked. Every sheet is written even when empty (§8).
   */
  function buildWorkbook(): XLSX.WorkBook {
    const wb = XLSX.utils.book_new();
    prependRunStatus(wb, lastSplit.note.startsWith("PARTIAL") ? lastSplit.note : "", lastSplit.unchecked);
    // Client-blocked merchants are OFF the matrix and off the gap detail — a re-OAuth is
    // not step work — and onto their own sheet, so the workbook still accounts for every
    // adID that was pasted.
    const blocked = lastRows.filter(r => r.clientBlocked);
    const matrix  = lastRows.filter(r => !r.clientBlocked);
    const head = ["adID", "Platform", "State", "Failed", "Missing", "Skipped", "N/A", "Total Gaps",
                  "Portal Missing Steps", "Note", ...EXPECTED_STEPS.map(e => e.label)];
    const aoa: (string | number)[][] = [head];
    for (const r of matrix) {
      aoa.push([r.adID, r.platform, r.state, r.failed, r.missing, r.skipped, r.na, r.total,
                r.portalMissing, r.note, ...EXPECTED_STEPS.map(e => r.cells[e.label] ?? "")]);
    }
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    ws["!cols"] = [{ wch: 42 }, { wch: 14 }, { wch: 18 }, { wch: 9 }, { wch: 9 }, { wch: 9 }, { wch: 9 },
                   { wch: 11 }, { wch: 40 }, { wch: 46 }, ...EXPECTED_STEPS.map(() => ({ wch: 20 }))];
    // Freeze the header row and the 10 summary columns (A–J) so step columns scroll under them.
    ws["!freeze"] = { xSplit: 10, ySplit: 1 };
    ws["!panes"]  = [{ state: "frozen", xSplit: 10, ySplit: 1, topLeftCell: "K2", activePane: "bottomRight" }];
    ws["!autofilter"] = { ref: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: Math.max(aoa.length - 1, 1), c: head.length - 1 } }) };
    XLSX.utils.book_append_sheet(wb, ws, "Step Matrix");

    // The detail behind any cell that is not a clean Success — same shape as the export's
    // "Step Gaps" sheet, so the error text is one tab away rather than crammed into a cell.
    const gHead = ["adID", "State", "Step Name", "Gap", "Step Status", "Time Elapsed (secs)", "Severity", "Why"];
    const gAoa: (string | number)[][] = [gHead];
    const flat = matrix.flatMap(r => r.gaps.map(g => ({ r, g })));
    // Worst first (lower severity number = worse: failed → missing → …, §8), then by adID.
    flat.sort((a, b) => a.g.severity - b.g.severity || a.r.adID.localeCompare(b.r.adID));
    for (const { r, g } of flat) {
      gAoa.push([r.adID, r.state, g.step, g.kindLabel, g.status || "(no row)", g.elapsed, g.severity, g.detail]);
    }
    const wsG = XLSX.utils.aoa_to_sheet(gAoa);
    wsG["!cols"] = [{ wch: 42 }, { wch: 18 }, { wch: 30 }, { wch: 34 }, { wch: 16 }, { wch: 20 }, { wch: 10 }, { wch: 90 }];
    wsG["!autofilter"] = { ref: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: Math.max(gAoa.length - 1, 1), c: gHead.length - 1 } }) };
    XLSX.utils.book_append_sheet(wb, wsG, "Step Gaps");

    // Error Catalog — every UNIQUE error in this lookup, REVIEW first.
    // One row per NORMALISED signature, so the same failure across many merchants is one
    // row. Includes the merchants removed from the matrix: the catalogue is about the
    // ERRORS, not about who is in scope. Written even when empty.
    const ecHead = ["Verdict", "Blocker Kind", "Cause", "Merchants", "Occurrences",
                    "Excluded From The Matrix?", "What To Do", "Steps Affected",
                    "Error (normalised signature)", "Error (verbatim sample)", "Sample adIDs"];
    const ecAoa: (string | number)[][] = [ecHead];
    for (const e of catalogErrors(lastPi)) {
      ecAoa.push([
        e.cls.verdict === "REVIEW" ? "REVIEW — unclassified" : e.cls.verdict,
        e.cls.kind || "(none)", e.cls.label, e.merchants, e.occurrences,
        e.cls.excludes
          ? (e.cls.determined ? "Yes — merchant-side" : "Yes — merchant-side (CAUSE UNDETERMINED)")
          : "No — still on the matrix",
        e.cls.action, e.steps.join(" · "), e.signature, e.sample, e.adIDs.join(" · "),
      ]);
    }
    const wsE = XLSX.utils.aoa_to_sheet(ecAoa);
    wsE["!cols"] = [{ wch: 22 }, { wch: 18 }, { wch: 46 }, { wch: 11 }, { wch: 12 }, { wch: 30 },
                    { wch: 70 }, { wch: 40 }, { wch: 90 }, { wch: 90 }, { wch: 60 }];
    wsE["!autofilter"] = { ref: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: Math.max(ecAoa.length - 1, 1), c: ecHead.length - 1 } }) };
    XLSX.utils.book_append_sheet(wb, wsE, "Error Catalog");


    // JSON - Review — parse/deserialize failures, unattributed. Same rule and same shape as
    // the MCP export's sheet, from the same code. Written even when empty.
    const jrHead = ["adID", "Field (model property)", "JSON Path", "Step", "Found On", "Position", "Error (verbatim)"];
    const jrAoa: (string | number)[][] = [jrHead];
    for (const j of jsonReviewRows(lastPi)) {
      jrAoa.push([j.adID, j.field, j.path, j.step, j.source, j.detail, j.error]);
    }
    const wsJr = XLSX.utils.aoa_to_sheet(jrAoa);
    wsJr["!cols"] = [{ wch: 42 }, { wch: 24 }, { wch: 26 }, { wch: 26 }, { wch: 34 }, { wch: 46 }, { wch: 110 }];
    wsJr["!autofilter"] = { ref: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: Math.max(jrAoa.length - 1, 1), c: jrHead.length - 1 } }) };
    XLSX.utils.book_append_sheet(wb, wsJr, "JSON - Review");

    // Merchant-Side Blocked — the merchants removed above, with the reason verbatim.
    // The sheet is written even when EMPTY, so "no rows here" reads as "none were blocked"
    // rather than "the carve-out did not run".
    const cHead = ["adID", "Platform", "State", "Blocker (client re-OAuth required)", "Failed Steps", "Missing Steps"];
    const cAoa: (string | number)[][] = [cHead];
    for (const r of blocked) {
      cAoa.push([r.adID, r.platform, r.state, r.blocker, r.failed, r.missing]);
    }
    const wsC = XLSX.utils.aoa_to_sheet(cAoa);
    wsC["!cols"] = [{ wch: 42 }, { wch: 14 }, { wch: 18 }, { wch: 100 }, { wch: 12 }, { wch: 12 }];
    wsC["!autofilter"] = { ref: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: Math.max(cAoa.length - 1, 1), c: cHead.length - 1 } }) };
    XLSX.utils.book_append_sheet(wb, wsC, "Merchant-Side Blocked");
    // Step Priority (2026-12-18): who sends each step, and how many merchants of this lookup miss it.
    const pr = smPriority();
    const pAoa: (string | number)[][] = [["Step", "Priority", "Walk key", "Merchants MISSING it", "Why"]];
    for (const p of pr.steps) pAoa.push([p.label, STEP_TIER_LABEL[p.tier], p.key || "(none — by hand)", matrix.filter(r => r.cells?.[p.label] === "MISSING").length, p.why]);
    pAoa.push([], [`FIX_QUEUE_AUTO_SEND=${pr.autoSend} — ${pr.autoSend === "on" ? "Auto steps go by themselves after the index run (P1–P3)" : "OFF: Auto steps wait on the Quick steps card for a review"}. A blank (unread) cell is UNKNOWN and is never counted as missing.`]);
    const wsP = XLSX.utils.aoa_to_sheet(pAoa);
    wsP["!cols"] = [{ wch: 34 }, { wch: 10 }, { wch: 30 }, { wch: 20 }, { wch: 120 }];
    XLSX.utils.book_append_sheet(wb, wsP, "Step Priority");
    return wb;
  }

  return {
    /** `/sm/*` routes: lookup · cancel · export. Returns true when handled. */
    async handleRoute(method: string, pathname: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
      // POST /sm/lookup { ids } — answers at once; rows stream over SSE.
      if (method === "POST" && pathname === "/sm/lookup") {
        if (running) {
          const secs = Math.round((Date.now() - runStartedAt) / 1000);
          jsonRes(res, 409, { error: `A lookup is already in progress (${secs}s) — press Cancel to release it`, runningSec: secs });
          return true;
        }
        let body: Record<string, unknown> = {};
        try { body = (await readBody(req)) as Record<string, unknown>; } catch { /* empty body ok */ }
        // Simple split + trim + exact de-dup. NB not the §6 canonicaliser (parseAdIdList in
        // webhook-list.ts): URLs, BOM / zero-width chars and case variants are NOT cleaned here.
        const raw = Array.isArray(body.ids) ? (body.ids as unknown[]).map(String)
                  : String(body.ids ?? "").split(/[\s,;]+/);
        const uniq = [...new Set(raw.map(s => s.trim()).filter(Boolean))];
        const ids  = uniq.slice(0, MAX_INPUTS);
        if (ids.length === 0) { jsonRes(res, 400, { error: "No adIDs supplied" }); return true; }
        if (uniq.length > ids.length) {
          log(`⚠ ${uniq.length} ids supplied — capped to ${MAX_INPUTS} for this run; ${uniq.length - ids.length} NOT checked. Raise SM_MAX_INPUTS to lift the cap.`, "warn");
        }
        const seq = ++runSeq;
        running = true; cancelFlag = false; runStartedAt = Date.now();
        lastPi = [];   // a fresh run catalogues ITS errors, never the previous run's
        jsonRes(res, 200, { started: true, count: ids.length, priority: smPriority() });
        run(ids, seq)
          .catch(e => { if (seq === runSeq) broadcast("sm", { type: "error", message: String(e).split("\n")[0] }); })
          .finally(() => { if (seq === runSeq) running = false; });
        return true;
      }

      // POST /sm/group { group } — pull the group's list (read only), then read every step table; list only the
      // merchants with a MISSING step (2026-12-17).
      if (method === "POST" && pathname === "/sm/group") {
        if (running) { jsonRes(res, 409, { error: "A lookup is already in progress — press Cancel to release it" }); return true; }
        let body: Record<string, unknown> = {};
        try { body = (await readBody(req)) as Record<string, unknown>; } catch { /* empty */ }
        const key = String(body.group ?? "") as SmGroup;
        const g = SM_GROUPS[key];
        if (!g) { jsonRes(res, 400, { error: `group must be one of ${Object.keys(SM_GROUPS).join(", ")}` }); return true; }
        const seq = ++runSeq;
        running = true; cancelFlag = false; runStartedAt = Date.now();
        lastPi = [];
        jsonRes(res, 200, { started: true, group: key, label: g.label, priority: smPriority() });
        (async () => {
          log(`Loading ${g.label}: the list first (list pages only), then each merchant's step table…`);
          const ids = new Set<string>();
          for (const pl of g.pulls) {
            const r = await fetchMcpBrands({ broadcast, ns: "sm", isCancelled: () => cancelFlag || seq !== runSeq, listOnly: true,
              label: g.label, ...pl, tuning: { pageSize: 500, listConcurrency: 4 } });
            if (seq !== runSeq) return;
            if (r.fatal || r.incomplete) {
              broadcast("sm", { type: "error", fatal: true, message: `${g.label}: the list ${r.fatal ? `failed — ${r.fatal}` : "came back INCOMPLETE"} — nothing loaded (a short list would read as "no missing steps")` });
              return;
            }
            for (const b of r.rows) if (b.adID) ids.add(b.adID);
          }
          const list = [...ids].slice(0, MAX_INPUTS);
          if (!list.length) { broadcast("sm", { type: "error", fatal: true, message: `${g.label}: the list is empty — nothing to read` }); return; }
          if (ids.size > list.length) log(`⚠ ${ids.size} merchants — capped to ${MAX_INPUTS} for this run; ${ids.size - list.length} NOT checked.`, "warn");
          log(`${g.label}: ${list.length} merchant(s) — reading their step tables; only those with a MISSING step are listed.`, "ok");
          await run(list, seq, true);
        })()
          .catch(e => { if (seq === runSeq) broadcast("sm", { type: "error", message: String(e).split("\n")[0] }); })
          .finally(() => { if (seq === runSeq) running = false; });
        return true;
      }

      // POST /sm/cancel — releases the tool immediately (runSeq++ makes the old run stale, so
      // it stops emitting even if a request inside it is wedged). Partial rows stay exportable.
      if (method === "POST" && pathname === "/sm/cancel") {
        cancelFlag = true; runSeq++; running = false;
        log("Cancel requested — run released", "warn");
        broadcast("sm", { type: "error", fatal: true, message: "Cancelled — the tool is free again." });
        jsonRes(res, 200, { cancelled: true });
        return true;
      }

      // GET /sm/export — xlsx of the last lookup (MMDDYYYY_Step-Matrix.xlsx).
      if (method === "GET" && pathname === "/sm/export") {
        if (lastRows.length === 0) { jsonRes(res, 400, { error: "Nothing to export — run a lookup first" }); return true; }
        const buf = writeXlsx(buildWorkbook());
        const d = new Date();
        const name = `${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}${d.getFullYear()}_Step-Matrix.xlsx`;
        res.writeHead(200, {
          "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          "Content-Disposition": `attachment; filename="${name}"`,
        });
        res.end(buf);
        return true;
      }

      return false;
    },
  };
}
