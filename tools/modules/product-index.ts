/**
 * tools/modules/product-index.ts
 *
 * Product Index enrichment — SHARED LIBRARY (no own routes).
 *
 * The product-index health is NOT present in the standard MCP export, so this
 * library cross-references in-scope adIDs against the live Onboarding Summary
 * API to surface index-creation failures. It is consumed by the MCP Validation
 * module (tools/modules/mcp-validation.ts) so EnrichmentStage2, BrandVoice,
 * ClientConfig and Product Index all live under one MCP tab.
 *
 * Reuses the already-authenticated Chrome session over CDP (localhost:9222) —
 * same pattern as discussion-scraper.ts. Calls
 *   GET /portal-api/merchants/onboarding-summary?advertiserId={adID}
 * and classifies EXACTLY as the portal's Readiness "Product Index" pill does — from
 * the STEP flags (the readiness API has no product-index field, so the portal reads
 * onboardingSummary.steps). See classify() for the verbatim rule:
 *   - productIndexCreation.success===true OR milvusProductIndexCreation.success===true → pass
 *   - both steps absent                                                                → Skipped (not_reached)
 *   - ≥1 step present, neither succeeded                                               → Product Index Failed
 *   - no onboardingSummary.steps in payload                                            → Unknown
 * The vectorindex OR-success fallback is load-bearing: a vectorindex-only FAILURE (productIndexCreation
 * absent) is Failed on the portal — the previous onboardingOverallStatus-rollup logic
 * mis-bucketed it as "not_reached" and hid it. Step-level failures (incl.
 * productIndexCreation + vectorindex) also appear in the "Steps (Failed-Skipped)" sheet via analyzeSteps().
 *
 * In addition to productIndexCreation, analyzeSteps() scans ALL onboarding steps:
 *   - skippedSteps   — status Skipped (checked FIRST — a skipped step can carry
 *                      success===false, and a skip is "did not run", not "broke")
 *   - failedSteps    — any step with success===false / status Failed|Error,
 *                      EXCLUDING in-progress statuses (Queued / InProgress / …)
 *   - missingRequired — REQUIRED_STEPS absent from the summary entirely
 * Each carries the portal's "Time Elapsed (secs)" as StepIssue.elapsedSec.
 *
 * Emits SSE events under the caller-supplied namespace `ns`:
 *   { type:"log",        text, cls }
 *   { type:"index_row",  index, total, adID, verdict, statusLabel, errorDetails }
 *   { type:"error",      message, fatal? }
 *
 * ── For the reviewer (added for code review) ────────────────────────────────────
 * WHAT IT IS: the VERDICT LAYER of the Merchant Issue Detection hub. Almost every rule
 * in OPERATING-RULES.md that answers "is this merchant broken, why, and whose fault is it"
 * has its single definition here; mcp-validation.ts (the MCP tab + the Excel workbook),
 * merchant-fixer.ts (guarded retrigger writes), step-matrix.ts, daily-triage.ts,
 * issue-tracker.ts, case-log.ts and webhook-list.ts all import from it instead of re-deriving (§5 "one
 * rule, two surfaces"). It has NO hub routes of its own and no SSE namespace of its own:
 * it broadcasts under whatever `ns` the caller passes (in practice "mcp").
 *
 * VOCABULARY: adID = advertiser ID, the merchant's key (usually its dot-slugged store
 * domain, e.g. sample-store.example). MerchantPortal portal = the internal onboarding
 * portal (host from portal-host.ts / MERCHANTPORTAL_BASE_URL). MCP / BA = the two merchant
 * "experiences". Discussion = the per-merchant activity log on the portal. UNKNOWN = a
 * signal that could not be read; per OPERATING-RULES.md §0 it is NEVER rendered as a clean
 * or false verdict — throughout this file `undefined` means "not read", `[]` / `null`
 * mean "read and empty", and the two are never collapsed.
 *
 * I/O: talks to the portal through the signed-in CDP debug Chrome (localhost:9222):
 *   GET  /portal-api/merchants                          list pages (fetchMcpBrands / countBrandFilters)
 *   GET  /portal-api/merchants/onboarding-summary       per-merchant step table (enrichProductIndex)
 *   GET  /portal-api/merchants/readiness                Readiness tab (safety, enrichment, test flags)
 *   GET  /portal-api/merchants/discussion               activity log (tests, triggers, skips, rollout)
 *   GET  /portal-api/merchants/enrichment-config        Enrichment tab (per-stage status)
 *   POST /portal-api/merchants/webhooks                 live webhook check, ONE adID per request (§6)
 * Writes no files itself; returns PiRow per merchant + PiStats to the caller.
 *
 * RULES ENFORCED HERE (OPERATING-RULES.md): §0 UNKNOWN never a verdict · §1 ownership
 * (JSON → Merchant → Ours → REVIEW; "whose server answered") via MERCHANT_INGEST_RULES /
 * OURS_INGEST_RE / classifyIngestError · §2 the merchant-side scope gate isMerchantBlocked ·
 * §3 double verification (with verify.ts) · §4 portal verdicts outrank ours (Fully Onboarded,
 * Readiness gates enrichment) · §4b fleet-wide MISSING · §6 portal footguns (unknown filter
 * answers 200 with the whole fleet; webhook stalls; 32k-char error bodies → boundErrorText) ·
 * §7d storefrontSuspectKind (which blockers earn a browser probe) · §7e safety override /
 * real-unsafe / block revert.
 *
 * READING ORDER: (1) Types (PiRow is the per-merchant record everything reads) ·
 * (2) classify + analyzeSteps (how a payload becomes step verdicts) · (3) the merchant-side
 * ingestion rule table + classifyIngestError (ownership) · (4) the enrichment / safety
 * checks · (5) the fetchers (fetchMcpBrands, enrichProductIndex) last — they are plumbing.
 * The FILE MAP just below gives each section's start line (sections begin at "── " banners).
 *
 * FILE MAP (line numbers as of this annotation; each starts at a "── …" banner):
 *    131  Constants · FetchTuning · webhook-skip helpers · pool()
 *    264  Platform, said once — platformLabel · WordPress / Wix exclusion · EXPECTED_STEPS
 *    448  Types — Verdict · StepIssue · PiRow (the per-merchant record) · PiStats
 *    663  CDP helpers — cdpReady · launchChrome
 *    718  Classification — classify (Product Index pill) · webhook check · timestamp pickers
 *   1088  Onboarding rollup ("Fully Onboarded") · analyzeSteps (+ double verification)
 *   1424  Discussion parsers — tests · enrichment skips · discarded triggers
 *   1612  Safety block clearance (FALSE_POSITIVE_CONFIRMED)
 *   1719  Rollout % (applied / pre-authorized / revoked)
 *   1800  Block reverted · Bug Fixing stay · rollout owner
 *   1886  Manual retriggers · timeline
 *   1978  Ownership: client-blocked (re-OAuth)
 *   2026  Merchant-side ingestion rule table · OURS_INGEST_RE · boundErrorText ·
 *           merchantIngestBlocker · isMerchantBlocked
 *   2623  Storefront-suspect kinds (§7d) · webhook store signal
 *   2713  Error catalogue — errorSignature · JSON review · classifyIngestError (§1 verdict)
 *   3025  Test helpers (JS disabled = not testable)
 *   3075  Enrichment Stage 2, onboarding-tab view
 *   3092  MerchantPortal UI mismatches (portal contradicting itself)
 *   3243  Display helpers (timing, Onboarding tab in one cell)
 *   3358  The one step to fix (earliest failure)
 *   3405  Verification read-outs · classifyBlocker (owner HINT table)
 *   3515  Step gaps vs EXPECTED_STEPS
 *   3637  Fleet-wide MISSING (§4b) · enrichmentOnlyCheck
 *   3749  Enrichment Not Started — indexBlockOf
 *   3800  Enrichment tab stages · enrichSkipCheck · enrichmentStallOf · stepHealth · summarize
 *   4195  Index run — enrichProductIndex (builds every PiRow)
 *   4540  Live pull — LiveBrandRow · safety run state / ATS override / real unsafe ·
 *           countBrandFilters · fetchMcpBrands
 */

import * as http from "http";
import * as cp   from "child_process";
import * as fs   from "fs";
import * as os   from "os";
import * as path from "path";
import { BroadcastFn } from "./shared";
// The retrigger API's own step keys — the same list the ledger keys history by, so a step
// name read out of a Discussion post and one read out of the ledger cannot disagree.
import { STEP_KEYS } from "./retrigger-guard";
import { blockedStay, stateStay, parseStatusChanges } from "./discussion-scraper";
// Double verification — every failure claim cross-checked against the other surfaces
// the portal publishes, so a sticky "Step Failure Reasons" entry on a step that has
// since succeeded stops being reported as a current blocker. See verify.ts.
import { verifyFailures, type Corroboration, type VerifyReport, type VerifyStep } from "./verify";
import { PORTAL_BASE, PORTAL_HOST, PORTAL_POST_HEADERS, DEBUG_CHROME_FLAGS, GLIC_TARGET_RE, GLIC_HINT } from "./portal-host";
import { demoOn } from "./demo-portal";
import { attachDebugChrome, holdChrome, chromeInUse } from "./debug-chrome";
import { markShownForManual } from "./chrome-shadow";
import { resilientPage } from "./cdp-resilient";

// Portal endpoints are all built off ONE host (portal-host.ts) — the portal moved hosts on
// 2026-11-20 and the old one answered 401 HTML, which read as "sign in" (§6).
// ── Constants ─────────────────────────────────────────────────────────────────

const BASE        = PORTAL_BASE;
const PORTAL_URL  = `${BASE}/portal/brands`;
const SUMMARY_API = `${BASE}/portal-api/merchants/onboarding-summary?advertiserId=`;
const DISC_API    = `${BASE}/portal-api/merchants/discussion?advertiserId=`;
const READINESS_API = `${BASE}/portal-api/merchants/readiness?advertiserId=`;   // Readiness tab source
const ENRICH_TAB_API = `${BASE}/portal-api/merchants/enrichment-config?advertiserId=`;   // Enrichment tab source
const WEBHOOKS_API = `${BASE}/portal-api/merchants/webhooks`;   // POST — same source as the portal Readiness tab
// Single-adID webhook POSTs in flight. Measured 2026-11-30 against the live portal:
// 8 → 1.5 merchants/s · 16 → 1.9/s · 32 → 3.3/s (1.3% stalled through every retry → second pass).
// (The FetchTuning doc below still says "default WH_CONCURRENCY = 8" — the measured value
// is now 32; the comment predates the 2026-11-30 re-measure.)
const WH_CONCURRENCY = 32;
// The debug Chrome every portal read goes through (launchChrome binds it).
const CDP_URL     = "https://example.invalid";
// Attaching to the debug Chrome can time out right after a hub / Chrome restart (2026-12-10: two start-up
// auto-pulls failed with `connectOverCDP: Timeout 30000ms exceeded`, the same pull pressed by hand minutes
// later attached at once). So: CDP_ATTACH_TRIES attempts, each bounded, a pause between, every failed
// attempt logged. The last error is re-thrown — the caller's fatal path is unchanged.
export const CDP_ATTACH_TRIES = 3;
export const CDP_ATTACH_TIMEOUT_MS = 30_000;
export const CDP_ATTACH_PAUSE_MS = 10_000;
/** How many Gemini (glic) targets the debug Chrome has open; null = /json/list unreadable (UNKNOWN). */
export async function glicTargetsOpen(): Promise<number | null> {
  try {
    const r = await fetch(`${CDP_URL}/json/list`, { signal: AbortSignal.timeout(5000) });
    const t = await r.json() as Array<{ url?: string }>;
    return t.filter(x => GLIC_TARGET_RE.test(x.url ?? "")).length;
  } catch { return null; }
}
/** The fatal message for a failed attach — names Gemini when that is what is open (2026-12-12). */
export function cdpFailMessage(e: unknown): string {
  return String(e).includes(GLIC_HINT)
    ? `Authentication/Debugging Port Connection Failed — ${GLIC_HINT}`
    : "Authentication/Debugging Port Connection Failed";
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function connectCdpRetry(pw: any, log: (t: string, c?: "ok" | "err" | "info" | "warn") => void,
    tries = CDP_ATTACH_TRIES, pauseMs = CDP_ATTACH_PAUSE_MS,
    glic: () => Promise<number | null> = glicTargetsOpen): Promise<any> {   // eslint-disable-line @typescript-eslint/no-explicit-any
  let last: unknown;
  for (let i = 1; i <= tries; i++) {
    try { return await attachDebugChrome(pw, CDP_ATTACH_TIMEOUT_MS, CDP_URL); }   // HUB_CHROME=v2 ⇒ the hub's own tab (debug-chrome.ts)
    catch (e) {
      last = e;
      if (i < tries) {
        log(`Chrome attach attempt ${i}/${tries} failed (${String(e).split("\n")[0].slice(0, 120)}) — retrying in ${Math.round(pauseMs / 1000)}s`, "warn");
        await new Promise(r => setTimeout(r, pauseMs));
      }
    }
  }
  // Every attempt failed: if a Gemini target is open, that is the known cause — say so, not a bare timeout.
  if (await glic().catch(() => null)) throw new Error(`${GLIC_HINT} (${String(last).split("\n")[0].slice(0, 100)})`);
  throw last;
}

/**
 * Attach (connectCdpRetry) and return a page ON the portal: a tab already there, else a NEW tab — never one of the
 * user's. Shared by the list pull and the index run, and by their reconnect (cdp-resilient.ts, 2026-12-23).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function openPortalPage(pw: any, log: (t: string, c?: "ok" | "err" | "info" | "warn") => void): Promise<any> {
  const browser = await connectCdpRetry(pw, log);
  const ctx = browser.contexts()[0];
  if (!ctx) throw new Error("no browser context");
  const page = ctx.pages().find((pg: { url: () => string }) => pg.url().includes(PORTAL_HOST))
      ?? await ctx.newPage();   // never the user's first tab (2026-12-11)
  if (!page.url().includes(PORTAL_HOST)) {
    await page.goto(PORTAL_URL, { timeout: 20000, waitUntil: "domcontentloaded" });
    await page.waitForLoadState("networkidle", { timeout: 10000 }).catch(() => {});
  }
  return page;
}
/** The page a long read uses: reconnects when the debug Chrome connection drops (the run itself holds Chrome — holdChrome). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function longReadPage(first: any, pw: any, log: (t: string, c?: "ok" | "err" | "info" | "warn") => void, label: string) {
  return resilientPage(first, () => openPortalPage(pw, log), { log, label });
}
// Default in-flight per-merchant reads for the MCP daily pull — kept as-is on purpose so
// that pull's load profile never changes (see FetchTuning).
const CONCURRENCY = 5;
const LIST_PAGE_SIZE = 100;                            // brands per /portal-api/merchants page
// A list page that fails is retried this many MORE times, waiting LIST_RETRY_BACKOFF_MS
// between tries (or the server's Retry-After) — see fetchMcpBrands (2026-10-08).
const LIST_PAGE_RETRIES     = 3;
const LIST_RETRY_BACKOFF_MS = [2_000, 5_000, 15_000];

/**
 * Per-run throughput tuning. **Every default here reproduces the behaviour this module
 * had before tuning existed**, so a caller that passes nothing — the MCP daily pull —
 * runs byte-for-byte the same requests it always did. Only a caller that opts in goes
 * faster.
 *
 * Why this is an option and not a new constant (2026-09-29, ops): the MCP population is
 * ~3.4k and finishes comfortably; the non-MCP states are 0.6k–20k and did not. Raising
 * the shared constants would have changed the load profile of the one pull that works,
 * to fix the ones that do not. Measured on 2026-09-29 against the live portal:
 * `pageSize=500` costs 3.6 ms/brand vs 6.8 at 100 (and 5.3 at 1000 — 500 is the knee),
 * readiness ~93 ms, onboarding-summary ~290 ms, discussion ~137 ms, and a webhook batch
 * ~2.3 s at 50 ids / ~3.1 s at 100.
 */
export interface FetchTuning {
  /** brands per list page (default 100). */
  pageSize?:    number;
  /** in-flight per-merchant requests (default 5). */
  concurrency?: number;
  /** in-flight LIST pages (default = `concurrency`). Split out 2026-10-08: a 500-row list
   *  page is far heavier than a per-merchant readiness call — served one at a time the
   *  13k Merchant Testing list already took 4–6 s/page on some stretches, and 10 at once
   *  pushed pages past the 60 s timeout. */
  listConcurrency?: number;
  /** in-flight single-adID webhook POSTs (default WH_CONCURRENCY = 8). There is no batch
   *  size any more: the backend checks a batch serially and 50 always overran the gateway's
   *  60s (2026-11-30), so every request carries one adID, as the portal's own tab does. */
  webhookConcurrency?: number;
  /** Do NOT run the live webhook check (2026-11-25, ops: the endpoint stalls 60s+ and the
   *  run sits on "Webhook processing"). Shopify rows read NOT CHECKED — UNKNOWN, counted on
   *  their own line, never Registered, never Missing, never a reason to "resolve" an issue. */
  skipWebhooks?: boolean;
}

// UNKNOWN text for a skipped webhook check; the boolean PiRow.webhookSkipped is the real flag.
/** Detail text a skipped webhook check writes — `webhookNotChecked` keys off the flag, not this. */
export const WEBHOOK_NOT_CHECKED = "NOT CHECKED — webhook check skipped this run (UNKNOWN, not a verdict)";

/** The webhook check did not run for this merchant (skipped) — not the same as a check that
 *  ran and could not tell (401/502/timeout), though both are UNKNOWN. */
export function webhookNotChecked(r: { webhookSkipped?: boolean } | undefined): boolean {
  return !!r?.webhookSkipped;
}

// Used by issue-tracker / triage so an unread webhook state is UNKNOWN, never "resolved".
/** Was the merchant's webhook state READ this run? `na` (non-Shopify) is a read answer. */
export function webhookRead(r: { webhookVerdict?: WebhookVerdict } | undefined): boolean {
  return r?.webhookVerdict === "registered" || r?.webhookVerdict === "missing" || r?.webhookVerdict === "na";
}

/**
 * Run `n` workers over `[0, total)`, awaiting `job(i)` for each index.
 *
 * The bounded pool three phases used to hand-roll, written once. `fetchWebhookStatuses`
 * had no pool at all — it was a plain serial `for`, which is what made a 10k-merchant run
 * spend ~7 minutes in a phase that reports no progress bar (2026-09-29, ops).
 */
/** Moved to split-run.ts (the one split rule); re-exported so existing imports keep working. */
export { partOf } from "./split-run";

/**
 * (pool) Claim the next index from a shared cursor until `total` is reached or
 * `isCancelled()` turns true. Safe without locks because JS is single-threaded: `cursor++`
 * happens synchronously between awaits. Workers = clamp(n, 1, total). Cancellation stops
 * NEW jobs only; in-flight jobs finish. Errors thrown by `job` reject the whole pool.
 */
export async function pool(total: number, n: number, isCancelled: () => boolean, job: (i: number) => Promise<void>): Promise<void> {
  let cursor = 0;
  const worker = async () => {
    while (cursor < total) {
      if (isCancelled()) break;
      await job(cursor++);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(n, total)) }, worker));
}

// Product-index status labels shown on the MCP tab / workbook: failed, fetch problem, and
// "payload had no step table" (UNKNOWN — never treated as pass).
export const STATUS_FAILED  = "Product Index Failed";
export const STATUS_PENDING = "Fetch Pending / Error";
export const STATUS_UNKNOWN = "Product Index Unknown";

/**
 * Known out-of-scope statuses.
 *
 * ⚠ NOT the export gate since 2026-09-11. `categorize` keeps only `inMainScope()` states
 * (retrigger-policy: Shipped · Flighting · Merchant Testing · Processing) — a whitelist, because
 * this blacklist let Bug Fixing, Pending and every unnamed state through. Kept for reference.
 * Stored normalized (lowercase, spaces/underscores/hyphens stripped) so matching
 * is robust to spacing variants — compare with norm() on both sides.
 *
 * "waitlisted" is BACK in this set (2026-08-24, per request) — a Waitlisted merchant has
 * not entered onboarding, so every readiness signal on it is absent BY DESIGN and reads as
 * a problem it is not. It was removed on 2026-06-18 and that is now reversed: Waitlisted is
 * out of scope for the product-index run, the enrichment buckets, State Readiness, the
 * roster/case log and the BA-upgrade roster, exactly like the other statuses here.
 * Checked against BOTH the top-level Status and the CosmosMetadata-nested status.
 */
export const OUT_OF_SCOPE_STATUSES = new Set([
  "blockedonmerchant",
  "blockedonsafety",
  "merchantuninstalled",
  "storeunavailable",
  "clarityappinstalled",
  "waitlisted",
]);

// ── Platform, said once ───────────────────────────────────────────────────────
//
// THREE platforms exist — Shopify · WooCommerce · WordPress — and **only Shopify is
// provable from an adID**: WooCommerce and WordPress advertisers share the same dot-slugged
// slug shape, so nothing in the id tells them apart. `platformLabel` therefore refuses to
// choose between them and says UNKNOWN, which is a different claim from "WooCommerce".
// An earlier copy returned "WooCommerce" for every non-Shopify adID and silently relabelled
// every WordPress advertiser — an UNKNOWN rendered as a verdict.
//
// It lived in three places (`mcp-validation.platformOf`, `step-matrix.platformOf`, and
// nowhere at all in the Merchant Fixer, which is why that tab could not show a platform).
// One function now, per the one-rule-two-surfaces rule; the PORTAL's own value always wins
// when the caller has one, and the adID is only the fallback.

// Example: "sample-store.example" → true; "example-store.com" → false (Woo OR WordPress).
/** The one thing an adID proves about its platform. */
export const isShopifyAdId = (adID: string): boolean =>
  adID.toLowerCase().includes("myshopify.com");

/** Not Shopify, and the id cannot say which of the other two. Never a blank cell. */
export const PLATFORM_UNKNOWN = "Non-Shopify (unknown)";

/**
 * Platform for reporting. `portalPlatform` is whatever the portal reported for this
 * merchant (the list API's `Platform`, the export's Platform column) — "" when the caller
 * has none, in which case only Shopify can be proved and everything else is UNKNOWN.
 */
// Examples: ("sample-store.example", "") → "Shopify" · ("example.com", "") →
// "Non-Shopify (unknown)" · ("example.com", "WooCommerce") → "WooCommerce" (portal wins) ·
// ("", anything) → "" (no adID, nothing to label).
export function platformLabel(adID: string, portalPlatform = ""): string {
  const a = (adID || "").trim();
  if (!a) return "";
  const known = (portalPlatform || "").trim();
  if (known) return known;
  return isShopifyAdId(a) ? "Shopify" : PLATFORM_UNKNOWN;
}

/**
 * WordPress is OUT of every live export (2026-10-26, ops: "I do not need any WordPress
 * merchant data"). THE predicate — the fetch (skips the per-merchant reads) and `categorize`
 * (carves the row out) both read it, so an upload and a live pull agree.
 *
 * Read off the PORTAL's own fields, never the adID (which cannot tell WordPress from
 * WooCommerce): `Platform` names WordPress, or `AgentKind = content` (every WordPress
 * advertiser runs the content agent). "woo" is checked FIRST — "WordPress + WooCommerce" is
 * a Woo store. Both blank ⇒ UNKNOWN ⇒ false: an unidentified merchant is KEPT, never
 * guessed out (Domain Rule 0).
 */
// Examples: ("WordPress", "") → true · ("WordPress + WooCommerce", "content") → false (Woo) ·
// ("", "content") → true · ("Wix", "content") → false · ("", "") → false (UNKNOWN is kept).
export function isWordPressMerchant(platform: string, agentKind: string): boolean {
  const pl = (platform || "").trim().toLowerCase();
  if (pl.includes("woo")) return false;
  if (pl.includes("wordpress")) return true;
  if (isWixMerchant(platform)) return false;   // a Wix content agent is Wix, not WordPress
  return /^\s*content\s*$/i.test(agentKind || "");
}

/**
 * Wix is OUT under the same rule as WordPress (2026-11-03, ops). Only the portal's own
 * `Platform` naming Wix counts; blank is UNKNOWN and KEPT.
 */
// `\bwix\b` — matches "Wix" / "wix " but not words that merely contain the letters.
export function isWixMerchant(platform: string): boolean {
  return /\bwix\b/i.test(platform || "");
}

/**
 * THE excluded-platform rule: "WordPress" · "Wix" · "" (kept). The fetch and `categorize`
 * both read it, and the value is what the row's `PlatformExcluded` carries.
 */
export function excludedPlatformOf(platform: string, agentKind: string): "WordPress" | "Wix" | "" {
  if (isWixMerchant(platform)) return "Wix";
  return isWordPressMerchant(platform, agentKind) ? "WordPress" : "";
}

/**
 * The FULL onboarding step table a completed merchant carries, in the portal's own order
 * and wording (confirmed against a live all-Success merchant, 2026-08-24).
 *
 * `REQUIRED_STEPS` below is a much narrower list feeding the legacy Missing Steps sheet;
 * this is the yardstick the Step Gaps sheet measures against, so a step the payload never
 * carried is reported instead of being invisible.
 *
 * Matching is by NORMALIZED LABEL **or** any listed key alias — the payload's `stepName`
 * is the reliable field, and the camelCase keys are only partly confirmed live. A payload
 * step matching nothing here is reported as "extra", never dropped.
 *
 * `shopifyOnly` — webhooks do not exist on WooCommerce (POST /portal-api/merchants/webhooks answers
 * "The advertiser is on a non-Shopify platform"), so the step is absent BY DESIGN there and
 * must not be reported missing. Override the whole list with MCP_EXPECTED_STEPS
 * ("Label|key1;key2, Label2|key3" — comma-separated, `*` suffix on a label = Shopify only).
 *
 * `commerceOnly` — the CONTENT agent (AgentKind=content, i.e. every WordPress advertiser)
 * runs a two-step pipeline: Brand Voice Configuration + Product Ingestion. Measured
 * 2026-09-09 across 6 WordPress and 6 WooCommerce advertisers: the WordPress payloads
 * carried ONLY those two step keys, and the portal's own `missingSteps` named nothing but
 * ProductIndexCreation / MilvusProductIndexCreation. Expecting the other twelve there
 * manufactured 12 MISSING gaps on every WordPress merchant.
 *
 * Gating is on a KNOWN content agent only. A blank AgentKind keeps the full commerce set —
 * it is the superset, so an unreadable kind can hide no gap (the upload path has no
 * AgentKind column at all, and must not silently lose its commerce expectations).
 */
export interface ExpectedStep { label: string; keys: string[]; shopifyOnly?: boolean; commerceOnly?: boolean }

// Built once at module load. MCP_EXPECTED_STEPS (env) replaces the built-in list entirely;
// a malformed / empty env value falls back to `base` so the yardstick can never be empty.
// NOTE: the env form can mark `shopifyOnly` (`*`) but has no syntax for `commerceOnly`.
export const EXPECTED_STEPS: ExpectedStep[] = (() => {
  const base: ExpectedStep[] = [
    { label: "Webhook Registration",             keys: ["webhookRegistration"], shopifyOnly: true },
    { label: "Product Ingestion",                keys: ["productIngestion"] },
    { label: "Collection Ingestion",             keys: ["collectionIngestion"], commerceOnly: true },
    { label: "VectorIndex Product Index Creation",    keys: ["milvusProductIndexCreation"], commerceOnly: true },
    { label: "VectorIndex Collection Index Creation", keys: ["milvusCollectionIndexCreation"], commerceOnly: true },
    { label: "Search Configuration",             keys: ["searchConfig", "searchConfiguration"], commerceOnly: true },
    { label: "Brand Voice Configuration",        keys: ["brandVoiceConfig", "brandVoiceConfiguration"] },
    { label: "Shop Policies Configuration",      keys: ["shopPoliciesConfig", "advertiserShopPoliciesConfig"], commerceOnly: true },
    { label: "Client Configuration",             keys: ["clientConfig", "clientConfiguration"], commerceOnly: true },
    { label: "Set Configs on CosmosDB",          keys: ["cosmosDBOnboarding", "setConfigsOnCosmosDB"], commerceOnly: true },
    { label: "Enrichment Pipeline",              keys: ["enrichment", "enrichmentPipeline"], commerceOnly: true },
    { label: "Entry Point Creation",             keys: ["entryPointCreation"], commerceOnly: true },
    // 2026-12-24 (ops: "step matrix Metadata … not matched with what MerchantPortal appeared"): the Onboarding tab names the row
    // "Metadata Status Update" (the walk always read it so — retrigger-plan.ts). Without this key every merchant read MISSING
    // and §4b filed it fleet-wide; 100 live sends "added no row" because the row was there all along.
    { label: "Metadata Update",                  keys: ["metadataUpdate", "metadataStatusUpdate"], commerceOnly: true },
    { label: "Enrichment Completion",            keys: ["enrichmentCompletion"], commerceOnly: true },
    { label: "Enrichment Trigger Index",         keys: ["triggerIndexerFromEnrichment", "enrichmentTriggerIndex"], commerceOnly: true },
  ];
  // Env override, format "Label|key1;key2, Label2*|key3" (`*` = Shopify only).
  const env = process.env.MCP_EXPECTED_STEPS;
  if (!env) return base;
  const out: ExpectedStep[] = [];
  for (const entry of env.split(",")) {
    const [rawLabel, keys = ""] = entry.split("|");
    const label = rawLabel.trim().replace(/\*$/, "").trim();
    if (!label) continue;
    out.push({ label, keys: keys.split(";").map(k => k.trim()).filter(Boolean), shopifyOnly: /\*\s*$/.test(rawLabel) });
  }
  return out.length ? out : base;
})();

/** Does this payload step correspond to the expected step `e`? Label first, then key aliases. */
// Comparison is on norm() (lowercase, spaces/underscores/hyphens removed), so
// "Product Ingestion", "product_ingestion" and "productIngestion" all match.
export function stepMatches(e: ExpectedStep, stepName: string, stepKey = ""): boolean {
  const n = norm(stepName), k = norm(stepKey);
  if (n && n === norm(e.label)) return true;
  return e.keys.some(key => norm(key) === n || norm(key) === k);
}

/**
 * Required onboarding steps — absence of any lands the adID on the Missing Steps
 * sheet. `label` is the display name; `key` is the actual onboarding-summary step
 * key (confirmed live — note AdvertiserShopPoliciesConfig → `shopPoliciesConfig`).
 */
export const REQUIRED_STEPS: { label: string; key: string }[] = [
  { label: "WebhookRegistration",          key: "webhookRegistration" },
  { label: "CosmosDBOnboarding",           key: "cosmosDBOnboarding" },
  { label: "MetadataUpdate",               key: "metadataUpdate" },
  { label: "AdvertiserShopPoliciesConfig", key: "shopPoliciesConfig" },
];

// Compared after norm(), so "In Progress" / "in_progress" / "InProgress" all hit "inprogress".
// "notstarted" is in here: a Not Started step is pending, not failed.
/** Statuses that mean the step is still running — never counted as a failure. */
const IN_PROGRESS_STATUSES = new Set([
  "queued", "inprogress", "running", "processing", "pending", "started", "notstarted",
]);

/**
 * Normalized key for the "Enrichment Stage 2" step. Confirmed live: this is the
 * `enrichmentCompletion` step (stage 2), whose in-progress status is "Started".
 * NOT the plain `enrichment` step (stage 1 — always Completed in practice).
 */
const E2_KEY = "enrichmentcompletion";

/** Normalise a label/key for comparison: lowercase, strip whitespace, `_` and `-`. null/undefined → "". */
const norm = (s: unknown): string => String(s ?? "").toLowerCase().replace(/[\s_\-]/g, "");

/** True when a status string means the step is still in progress (Queued / InProgress / …). */
export function isInProgressStatus(status: string): boolean {
  return IN_PROGRESS_STATUSES.has(norm(status));
}

// ── Types ─────────────────────────────────────────────────────────────────────

/** Product-index verdict per merchant (see classify): `not_reached` = both index steps
 *  absent; `fetch_error` = the summary call failed; `unknown` = payload had no step table. */
export type Verdict = "failed" | "pass" | "not_reached" | "fetch_error" | "unknown";

/**
 * Webhook readiness verdict — mirrors the portal's Readiness-tab "Webhooks"
 * indicator, sourced from the LIVE check `POST /portal-api/merchants/webhooks` (NOT the
 * onboarding-summary rollup, which is stale). Webhooks are a SHOPIFY-only concept:
 *   registered → status all_registered (no missing webhook topics)
 *   missing    → status missing_webhooks / missingWebhooks[] non-empty (N topics)
 *   unknown    → status error (e.g. Shopify 401/502 — cannot determine; NOT a failure)
 *   na         → non-Shopify platform (WooCommerce) — webhooks do not apply
 */
export type WebhookVerdict = "registered" | "missing" | "unknown" | "na";

/** Discussion-derived test outcome (tests_finished_notification_processor). */
export type TestStatus = "pass" | "fail" | "not_run";

/** A single Discussion event, normalized for the failure timeline. */
export interface TimelineEntry {
  timestamp: string;
  user:      string;
  type:      string;
  text:      string;
}

/**
 * Last test run derived from the Discussion: the newest tests_finished pair.
 * `startedAt`/`durationSec` come from the matching tests_started just before it.
 */
export interface TestResult {
  status:       TestStatus;
  finishedAt?:  string;   // ISO timestamp of "Tests finished: …"
  startedAt?:   string;   // ISO timestamp of the matching "Tests started"
  session?:     string;   // session UUID from the finished comment
  durationSec?: number;   // finishedAt − startedAt (whole seconds)
  unparsed?:    string;   // newest tests_finished text we could NOT read a pass/fail from
}

/** One onboarding step as read from the summary payload — the unit analyzeSteps emits into
 *  failedSteps / skippedSteps / enrichmentSteps / allSteps. */
export interface StepIssue {
  stepName:     string;
  status:       string;
  errorMessage: string;
  elapsedSec?:  number;   // portal "Time Elapsed (secs)"; undefined when the portal shows N/A
  startAt?:     string;   // Onboarding tab "Step Timestamps" — Start ("" when the portal shows N/A)
  endAt?:       string;   // Onboarding tab "Step Timestamps" — End   ("" when the portal shows N/A)
  /**
   * Double-verification verdict for this step's failure claim (see verify.ts).
   * `stale` = a FALSE error: the step's own current status contradicts the text, or a
   * sibling step satisfied the same milestone. **A stale row is still listed here** —
   * it is labelled, never dropped, so no count moves. `undefined` = not verified
   * (older payloads / rows built before the verifier ran).
   */
  verified?:    Corroboration;
  evidence?:    string;   // plain-language WHY that verdict was reached
  /** `onboardingSummary.steps[k].success` — what the Onboarding tab's step table renders. Only on `allSteps`. */
  success?:     boolean;
  /** `onboardingStepsStatus.steps[k].status` verbatim — the OTHER container ("" = absent). Only on `allSteps`. */
  tableStatus?: string;
  /** The summary container's own timestamp (ISO; "" = none). Only on `allSteps`. */
  summaryAt?:   string;
}

/**
 * THE per-merchant record. One PiRow per adID read by enrichProductIndex; every sheet,
 * the triage, the issue tracker and the Merchant Fixer read it. Optional fields follow the
 * file-wide convention: `undefined` = this source was NOT read (UNKNOWN), an empty value
 * (`[]`, `""`, `null` where documented) = read and empty. A missing PiRow for an adID
 * (pi === null / no row) means "not indexed" — its own bucket, never clean (§0).
 */
export interface PiRow {
  adID:            string;
  verdict:         Verdict;
  statusLabel:     string;
  errorDetails:    string;
  failedSteps?:    StepIssue[];   // any failed step (in-progress AND skipped excluded)
  skippedSteps?:   StepIssue[];   // steps the portal reports as Skipped — NOT failures, but not done either
  enrichmentSteps?: StepIssue[];  // every enrichment-named onboarding step + its "Time Elapsed (secs)"
  allSteps?:       StepIssue[];   // the Onboarding tab's step table verbatim (Success rows included)
  onboardingSecsNoEnrichment?: number; // tab header "Overall Time Elapsed - Without Enrichment"
  onboardingStartAt?: string;     // tab header "Onboarding Start Time"
  onboardingComplete?: boolean;   // false ⇒ "Onboarding incomplete - awaiting completion of all steps"
  /**
   * The PORTAL'S OWN verdict from `onboardingOverallStatus` — "Fully Onboarded" / "All
   * onboarding steps completed successfully".
   *
   * `true` / `false` are the portal's claim; **`undefined` means the payload carried no
   * rollup verdict at all — UNKNOWN, never "not onboarded"**. Distinct from
   * `onboardingComplete`, which is OUR derivation (every step reads Success). The two can
   * disagree, and where they do the portal is the authority.
   */
  onboardingFully?: boolean;
  onboardingStatusDetail?: string; // the rollup's own text, verbatim — the receipt
  /**
   * DOUBLE VERIFICATION — every failure claim on this merchant cross-checked against the
   * other surfaces the portal publishes (step status · the "Failed Steps" rollup · the
   * "Step Failure Reasons" map · the Readiness tab · attempt timestamps).
   *
   * `verify.stale > 0` means at least one reported error is a FALSE error. Undefined =
   * the payload was never analysed (fetch error) — UNKNOWN, not "verified clean".
   */
  verify?:         VerifyReport;
  missingRequired?: string[];     // REQUIRED_STEPS absent from the summary
  enrichmentStage2Status?: string; // onboarding `enrichmentCompletion` step status (dashboard reconcile)
  enrichmentStage2At?: string;    // when the onboarding enrichmentCompletion step last moved (ISO; "" if the payload carries no date)
  readinessEnrichmentStatus?: string; // Readiness-tab enrichmentStage2Status (authoritative for buckets)
  readinessEnrichmentAt?: string; // Readiness-tab enrichment date (ISO; "" if the payload carries none)
  webhookVerdict?: WebhookVerdict; // Webhooks readiness (rollup-derived)
  webhookDetail?:  string;        // rollup entry / reason when not registered
  /** webhookStoreSignal() over the webhook result — "" when none. A HINT that the store itself is
   *  unavailable (402 Unavailable Shop · DNS · …) or that every topic is missing. Never a verdict. */
  webhookStoreSignal?: string;
  webhookSkipped?: boolean;       // the live check was SKIPPED this run (verdict "unknown")
  testStatus?:     TestStatus;    // discussion test result — only fetched for requested adIDs
  testFinishedAt?: string;        // ISO timestamp of the last "Tests finished"
  testStartedAt?:  string;        // ISO timestamp of the matching "Tests started"
  testSession?:    string;        // session UUID of the last test run
  testDurationSec?: number;       // last run duration (s)
  testTimeline?:   TimelineEntry[]; // event timeline — only captured when the last test FAILED
  testStreak?:     TestStreak;    // the run of failures the last test is part of — only when the last test FAILED
  testUnavailable?: string;       // why testStatus is NOT authoritative (fetch failed / unreadable
                                  //   verdict). Such a row is bucketed "Not Run" but is really
                                  //   UNKNOWN — it under-counts Test Failed. "" / undefined = fine.
  /** "… triggered manually …" entries from the Discussion, newest first. Undefined = the
   *  discussion was not fetched for this merchant — UNKNOWN, not "never triggered". */
  manualTriggers?: ManualTrigger[];
  /**
   * Safety-block clearance entries from the Discussion, newest first — including
   * `FALSE_POSITIVE_CONFIRMED`, the verdict that says the block was wrong.
   *
   * Undefined = the discussion was not read, which is UNKNOWN and NOT "no clearance was
   * ever raised". `[]` is the read-and-clean case. The two must stay distinguishable:
   * a merchant wrongly reported as never-cleared is one nobody goes back for.
   */
  safetyClearance?: SafetyClearance[];
  /** The last ENDED block episode (`blockRevertOf`). Undefined = Discussion not read
   *  (UNKNOWN); null = read, never blocked or still blocked. */
  blockRevert?: BlockRevert | null;
  /** The LAST stay in Bug Fixing (`bugFixStayOf`). Undefined = Discussion not read (UNKNOWN);
   *  null = read, no transition into Bug Fixing on record. */
  bugFixStay?: BugFixStay | null;
  /** The CURRENT block episode (`currentBlockOf`). Undefined = Discussion not read (UNKNOWN);
   *  null = read, no ongoing block entry on record. */
  currentBlock?: CurrentBlock | null;
  /** Rollout events from the Discussion, newest first. Undefined = not read (UNKNOWN). */
  rollout?: RolloutEvent[];
  enrichSkipReason?: string;     // enrichment_skipped discussion reason (e.g. "not_live"); "" if none
  enrichSkipAt?:   string;        // ISO of the latest enrichment-skipped event
  /**
   * EVERY enrichment-skipped event, newest first — `enrichSkipReason`/`enrichSkipAt` are only
   * the newest one. 15 skips on one merchant read as a single event without this
   * (sample-store.example, 2026-09-14). Undefined = the Discussion was not read.
   */
  enrichSkips?:    EnrichmentSkip[];
  /**
   * The MerchantPortal ENRICHMENT tab (`/portal-api/merchants/enrichment-config`) — per-stage status.
   * undefined = not read (UNKNOWN; `enrichTabError` says why) · null = read, HTTP 404
   * "No enrichment config found" (the AdvertiserEnrichmentConfig does not exist) · object = read.
   */
  enrichTab?:      EnrichmentTab | null;
  enrichTabError?: string;
  /**
   * Whether this merchant's Discussion was actually READ (HTTP 200, parseable).
   *
   * Load-bearing for the enrichment blocker: an absent `enrichSkipReason` means either
   * "read it, there was no skip event" or "never fetched it" — and those are opposite
   * conclusions. `false`/undefined ⇒ a skip reason could NOT have shown, so the absence
   * of a blocker is UNKNOWN rather than a finding.
   */
  discussionRead?: boolean;
}

/** Run-level counters returned with the rows — feed the run log, the MCP tab tiles and the
 *  Summary reconciliation ("portal ≈ sheet + excluded", §8). UNKNOWN classes have their own
 *  counters (unknown, webhookUnknown, webhookNotChecked, testUnavailable, vUnverified…). */
export interface PiStats {
  total:             number;
  failed:            number;   // productIndexCreation failures (Readiness tab; menu count)
  fetchErrors:       number;
  passed:            number;
  notReached:        number;   // both index steps absent (portal "Skipped") — total
  ingestionBlocked:  number;   // subset of notReached blocked by a failed ProductIngestion
  unknown:           number;   // portal-indeterminate (not failed/missing, not confirmed pass)
  stepFailures:      number;   // total failed steps across all rows
  stepSkips:         number;   // total SKIPPED steps across all rows (not failures — reported only)
  adIdsWithSkips:    number;   // rows with ≥1 skipped step
  adIdsMissingSteps: number;   // rows missing ≥1 required step
  webhookRegistered: number;   // Shopify — all webhooks registered
  webhookMissing:    number;   // Shopify — N webhook topics missing
  webhookUnknown:    number;   // Shopify — error/401/502 (indeterminate)
  webhookNa:         number;   // non-Shopify (WooCommerce) — not applicable
  webhookNotChecked: number;   // Shopify — check SKIPPED this run (UNKNOWN, own count)
  clientBlocked:     number;   // ProductIngestion failed with a credential error only the client can fix (re-OAuth)
  merchantBlocked:   number;   // the credential case PLUS every other merchant-side ingest blocker (isMerchantBlocked)
  merchantIngest:    number;   // merchant-side ingest blockers only (the Merchant-Side Ingestion sheet)
  merchantIngestUndetermined: number;  // …of which the portal names NO cause (non_json · no_products) — UNKNOWN, not a cause
  // Raw discussion test outcome across ALL queried rows — no state/scope filter, no
  // client-blocked carve-out. The reconciliation baseline for the portal's own count.
  testPass:          number;
  testFail:          number;
  testNotRun:        number;   // fetched, genuinely no tests_finished comment
  testUnavailable:   number;   // fetched but indeterminate (HTTP error / unreadable verdict)
  testNotFetched:    number;   // no discussion fetch requested for this adID at all
  // ── Double verification (verify.ts) ──────────────────────────────────────────
  vClaims:           number;   // total failure claims made across all rows
  vConfirmed:        number;   // ≥2 agreeing sources
  vFalse:            number;   // proved FALSE — a stale/superseded error, still listed but labelled
  vDisputed:         number;   // the portal's rollup and its own step table contradict each other
  vUnverified:       number;   // only one source could speak — UNKNOWN, never "fine"
  adIdsWithFalse:    number;   // merchants carrying ≥1 false error
  adIdsWithDisputed: number;   // merchants needing a human to break the tie
  adIdsMultiAttempt: number;   // merchants whose payload mixes >1 onboarding attempt
  adIdsNotVerified:  number;   // rows with no verification report at all (fetch error)
}

// ── CDP helpers ─────────────────────────────────────────────────────────────────
//
// Every portal read goes through a Chrome instance started with --remote-debugging-port=9222
// that the user has signed into; we attach over CDP and reuse its cookies.

/** Is a debug Chrome answering on localhost:9222? Resolves false on any network error. */
export function cdpReady(): Promise<boolean> {
  if (demoOn()) return Promise.resolve(true);   // sample-data mode: the portal is in memory (demo-portal.ts)
  // Bounded (2026-12-18): a Chrome that accepts the socket and never answers left "Checking the signed-in Chrome…" forever.
  return new Promise(resolve => {
    const req = http.get(`${CDP_URL}/json/version`, r => { resolve(r.statusCode === 200); r.resume(); });
    req.setTimeout(3000, () => { req.destroy(); resolve(false); });
    req.on("error", () => resolve(false));
  });
}

/**
 * Launch a browser on the debug port using a DEDICATED debug profile.
 *
 * Must NOT reuse the everyday `User Data\Default` profile: if the user's normal
 * browser is already running on it, a second launch just opens a tab in the
 * existing window and silently ignores --remote-debugging-port (9222 never
 * binds). The dedicated profile cold-starts and binds the port reliably.
 *
 * Shares the exact profile dir the MerchantPortal (discussion-scraper) tab uses, so
 * both tools reuse one signed-in debug window. Prefers Chrome, falls back to
 * Edge (the user's authenticated session may be in either).
 */
// Windows-only paths; the hub runs on the user's Windows box.
/** true once the HUB started the debug Chrome (shadow mode may close only that one — chrome-shadow.ts). */
export let hubStartedChrome = false;
/** Close the debug Chrome — ONLY one the hub started (Browser.close over its own endpoint). Never throws. */
export async function closeHubChrome(): Promise<void> {
  if (!hubStartedChrome) return;
  try {
    const v = await (await fetch(`${CDP_URL}/json/version`, { signal: AbortSignal.timeout(3000) })).json() as any;
    const WS = (globalThis as any).WebSocket;
    await new Promise<void>(res => {
      const ws = new WS(v.webSocketDebuggerUrl);
      const done = () => { try { ws.close(); } catch { /* gone */ } res(); };
      ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Browser.close" }));
      ws.onclose = done; ws.onerror = done; setTimeout(done, 5000);
    });
  } catch { /* not running */ }
  hubStartedChrome = false;
}

/** One CDP command on the debug Chrome's BROWSER socket (no Playwright attach). Rejects in `ms`. */
async function browserCdp(method: string, params: Record<string, unknown> = {}, ms = 5000): Promise<any> {   // eslint-disable-line @typescript-eslint/no-explicit-any
  const v = await (await fetch(`${CDP_URL}/json/version`, { signal: AbortSignal.timeout(3000) })).json() as any;   // eslint-disable-line @typescript-eslint/no-explicit-any
  const WS = (globalThis as any).WebSocket;   // eslint-disable-line @typescript-eslint/no-explicit-any
  return new Promise((resolve, reject) => {
    const ws = new WS(v.webSocketDebuggerUrl);
    const t = setTimeout(() => { try { ws.close(); } catch { /* gone */ } reject(new Error(`${method}: no answer in ${ms / 1000} s`)); }, ms);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method, params }));
    ws.onmessage = (m: { data: string }) => {
      const d = JSON.parse(String(m.data));
      if (d.id !== 1) return;
      clearTimeout(t); try { ws.close(); } catch { /* gone */ }
      if (d.error) reject(new Error(`${method}: ${d.error.message ?? JSON.stringify(d.error)}`)); else resolve(d.result);
    };
    ws.onerror = () => { clearTimeout(t); reject(new Error(`${method}: the socket failed`)); };
  });
}

/**
 * What is on the debug port (2026-12-23, ops: "not opening browser"): `headless` = a Chrome with NO window (shadow mode
 * started it with --headless=new) — Launch Chrome used to answer "already running" and nothing appeared. null = UNKNOWN.
 */
export async function debugChromeKind(): Promise<"headless" | "windowed" | null> {
  try {
    const v = await (await fetch(`${CDP_URL}/json/version`, { signal: AbortSignal.timeout(3000) })).json() as any;   // eslint-disable-line @typescript-eslint/no-explicit-any
    return /HeadlessChrome/i.test(String(v?.Browser ?? "") + " " + String(v?.["User-Agent"] ?? "")) ? "headless" : "windowed";
  } catch { return null; }
}

/**
 * Bring the running debug Chrome's window onto the screen: normal state, at the top-left. Shadow mode's "offscreen" parks
 * it at -32000,-32000 and a minimized one looks like "Launch Chrome did nothing". Touches the window only — no tab, no
 * navigation. Returns false when there is no page target or Chrome refused (the caller says so).
 */
export async function showDebugChrome(): Promise<boolean> {
  try {
    const list = await (await fetch(`${CDP_URL}/json/list`, { signal: AbortSignal.timeout(3000) })).json() as Array<{ id: string; type: string }>;
    const target = list.find(t => t.type === "page");
    if (!target) return false;
    const { windowId } = await browserCdp("Browser.getWindowForTarget", { targetId: target.id });
    await browserCdp("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
    await browserCdp("Browser.setWindowBounds", { windowId, bounds: { left: 40, top: 40, width: 1366, height: 900 } });
    return true;
  } catch { return false; }
}

/** Close a debug Chrome that has NO window (only shadow mode starts one; a person cannot use it). Never throws. */
export async function closeHeadlessDebugChrome(): Promise<boolean> {
  if ((await debugChromeKind()) !== "headless") return false;
  try { await browserCdp("Browser.close"); } catch { /* the socket closes as Chrome exits */ }
  for (let i = 0; i < 20; i++) { if (!(await cdpReady())) break; await new Promise(r => setTimeout(r, 500)); }
  hubStartedChrome = false;
  return !(await cdpReady());
}

/** The dedicated debug profile folder (launchChrome's --user-data-dir). Chrome lets ONE process own a profile. */
export const DEBUG_PROFILE_DIR = path.join(os.tmpdir(), "chrome-debug-rfm");

/** One browser process that owns the debug profile (Windows only; read from the process list, nothing attached). */
export interface DebugChromeProcess { pid: number; headless: boolean; port9222: boolean; exe: string }
/**
 * The top-level Chrome / Edge processes started on the DEBUG profile (`--user-data-dir=…chrome-debug-rfm`). Never the
 * person's own browser: their everyday profile does not carry that folder. null = not Windows or the list could not be read.
 * `parse` is the seam for the unit tests (PowerShell's JSON → rows).
 */
export function parseDebugChromeProcesses(json: string): DebugChromeProcess[] {
  let rows: any[] = [];   // eslint-disable-line @typescript-eslint/no-explicit-any
  try { const j = JSON.parse(json || "[]"); rows = Array.isArray(j) ? j : j ? [j] : []; } catch { return []; }
  return rows
    .map(r => ({ pid: Number(r?.ProcessId), cmd: String(r?.CommandLine ?? ""), exe: String(r?.Name ?? "") }))
    .filter(r => r.pid > 0 && /chrome-debug-rfm/i.test(r.cmd) && !/\s--type=/.test(r.cmd))   // --type= = a renderer / GPU child
    .map(r => ({ pid: r.pid, headless: /--headless\b/i.test(r.cmd), port9222: /--remote-debugging-port=9222\b/.test(r.cmd), exe: r.exe }));
}
export async function debugChromeProcesses(): Promise<DebugChromeProcess[] | null> {
  if (process.platform !== "win32") return null;
  const ps = "Get-CimInstance Win32_Process -Filter \"Name='chrome.exe' OR Name='msedge.exe'\" | "
    + "Where-Object { $_.CommandLine -like '*chrome-debug-rfm*' } | Select-Object ProcessId,Name,CommandLine | ConvertTo-Json -Compress";
  return new Promise(resolve => {
    // -EncodedCommand (UTF-16LE base64): no quoting of the filter's quotes through the Windows command line.
    cp.execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(ps, "utf16le").toString("base64")], { windowsHide: true, timeout: 15_000 },
      (err, out) => resolve(err ? null : parseDebugChromeProcesses(String(out ?? "").trim())));
  });
}
/** End the debug-profile processes (the whole tree of each). Only ever the debug profile — see debugChromeProcesses. */
async function endDebugChromeProcesses(list: DebugChromeProcess[]): Promise<void> {
  for (const p of list) await new Promise<void>(r => cp.execFile("taskkill", ["/PID", String(p.pid), "/T", "/F"], { windowsHide: true, timeout: 10_000 }, () => r()));
}
const waitCdp = async (ms: number): Promise<boolean> => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await cdpReady()) return true; await new Promise(r => setTimeout(r, 500)); }
  return false;
};

/**
 * Start the debug Chrome WITH A WINDOW and wait for port 9222 (2026-12-24, ops: "Chrome is auto-launched with
 * --remote-debugging-port=9222, but the debug browser is not opening").
 * Why it did not open: Chrome lets one process own a profile. When an earlier debug Chrome still owned
 * `chrome-debug-rfm` — a hidden (headless) one from shadow mode, or one hung without its port — a new start only handed
 * its command line to that process and quit: no window, no port, and every later Launch did the same.
 * So: start · port answers within 15 s ⇒ done · else end the debug-profile processes that are not answering (never the
 * person's own Chrome) and start once more · still no port ⇒ say why in words (spawn error, or a company policy that turns
 * remote debugging off — chrome://policy › RemoteDebuggingAllowed).
 */
export async function startDebugChromeWindowed(log: (m: string, c?: "ok" | "err" | "info" | "warn") => void = () => {}):
    Promise<{ ok: boolean; why: string; ended?: number }> {
  launchChrome();
  if (await waitCdp(15_000)) return { ok: true, why: "started with a window" };
  const procs = await debugChromeProcesses();
  if (procs && procs.length) {
    log(`The debug Chrome did not answer on port 9222 — ${procs.length} old debug-profile process(es) hold the profile${procs.some(p => p.headless) ? " (hidden / headless)" : ""}; ending them and starting again`, "warn");
    await endDebugChromeProcesses(procs);
    await new Promise(r => setTimeout(r, 2000));
    launchChrome();
    if (await waitCdp(20_000)) return { ok: true, why: `an old debug Chrome held the profile (${procs.length} process(es)${procs.some(p => p.headless) ? ", hidden" : ""}) — ended it and started a new one with a window`, ended: procs.length };
  }
  const spawnErr = lastChromeLaunch?.error ? ` — the start failed: ${lastChromeLaunch.error}` : "";
  return { ok: false, why: spawnErr
    ? `the debug Chrome did not start${spawnErr}`
    : "Chrome started but port 9222 never answered. If a Chrome window opened, a company policy may turn remote debugging off (open chrome://policy and look for RemoteDebuggingAllowed); otherwise end every chrome.exe whose command line has chrome-debug-rfm and Launch again" };
}

/**
 * Launch Chrome as a person expects it (no shadow mode): a WINDOW on the screen, signed in or ready to sign in.
 *   not running            ⇒ start it (launchChrome)
 *   running with no window ⇒ a leftover shadow-mode Chrome (--headless=new): closed, then started with a window
 *   running with a window  ⇒ its window is brought on screen (it may be minimized or parked off screen)
 * 2026-12-23 (ops: "not opening browser"): every one of these used to answer "already running" and show nothing.
 */
export async function openDebugChrome(): Promise<{ launched: boolean; reason?: string; shown?: boolean; replacedHeadless?: boolean; note?: string }> {
  if (demoOn()) return { launched: false, reason: "sample_data_mode" };
  if (!(await cdpReady())) {
    const r = await startDebugChromeWindowed();
    return r.ok ? { launched: true, note: r.why } : { launched: false, reason: "did_not_start", note: r.why };
  }
  const kind = await debugChromeKind();
  if (kind === "headless") {
    if (await closeHeadlessDebugChrome()) {
      const r = await startDebugChromeWindowed();
      return r.ok ? { launched: true, replacedHeadless: true, note: "A hidden (headless) debug Chrome was on the port — closed it and opened one with a window" }
        : { launched: false, reason: "did_not_start", note: `closed the hidden (headless) debug Chrome, but ${r.why}` };
    }
    return { launched: false, reason: "headless_running", note: "A hidden (headless) debug Chrome is on port 9222 and did not close — end chrome.exe in Task Manager, then Launch Chrome again" };
  }
  const shown = await showDebugChrome();
  return { launched: false, reason: "already_running", shown, note: shown ? "The debug Chrome was already running — its window is now on screen" : "The debug Chrome is running but its window could not be brought forward" };
}

/**
 * MANUAL tools never run in a hidden Chrome (2026-12-23, ops: "Final Email and Script Email send is not working, I suspect
 * headless mode. All manual tools should not be headless"). A headless Chrome cannot show the Analytics page a person sends
 * from, Analytics's sign-in is never checked by shadow mode (only MerchantPortal's), and a window parked off screen is treated by
 * Chrome as hidden, so Analytics's page may never render its table. Called by Email Tools (Final / Script / Follow-up), the
 * Script send and Ready for Merchant BEFORE their first Analytics page:
 *   not running ⇒ start it with a window · headless ⇒ wait (≤ 60 s) for the hub's own reads to finish, close it, start it
 *   with a window (same profile, so the sign-in stays; a running pull reconnects) · windowed ⇒ bring it on screen.
 * Returns ok=false with words when Chrome did not come up on screen — the caller sends nothing.
 */
export async function ensureVisibleChrome(tool: string, log: (m: string, c?: "ok" | "err" | "info" | "warn") => void = () => {}): Promise<{ ok: boolean; why: string }> {
  if (demoOn()) return { ok: true, why: "sample data" };
  if (!(await cdpReady())) {
    log(`${tool}: the debug Chrome is not running — starting it with a window`, "info");
    const r = await startDebugChromeWindowed(log);
    if (!r.ok) return { ok: false, why: `${r.why} — then sign in to Analytics and try again` };
    markShownForManual(tool);
    return { ok: true, why: r.why };
  }
  if ((await debugChromeKind()) === "headless") {
    log(`${tool}: the debug Chrome runs HIDDEN (headless) — manual tools need a window; reopening it on screen`, "warn");
    for (let i = 0; i < 120 && chromeInUse() > 0; i++) await new Promise(r => setTimeout(r, 500));
    if (!(await closeHeadlessDebugChrome())) return { ok: false, why: "the hidden (headless) debug Chrome did not close — end chrome.exe in Task Manager, Launch Chrome, then try again" };
    const r = await startDebugChromeWindowed(log);
    if (!r.ok) return { ok: false, why: `the hidden Chrome was closed, but ${r.why}` };
    markShownForManual(tool);
    return { ok: true, why: "reopened with a window" };
  }
  await showDebugChrome();
  markShownForManual(tool);
  return { ok: true, why: "on screen" };
}

/** The last start of the debug Chrome — which browser, and the spawn error if it would not start (null = none yet). */
export let lastChromeLaunch: { at: string; browser: string; error: string } | null = null;

export function launchChrome(extraFlags: readonly string[] = []): void {
  if (demoOn()) return;   // sample-data mode: no debug Chrome to start
  hubStartedChrome = true;
  const debugProfileDir = DEBUG_PROFILE_DIR;
  const browserPaths = [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    path.join(process.env.LOCALAPPDATA ?? "", "Google", "Chrome", "Application", "chrome.exe"),
    "C:\\Program Files (x86)\\\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\\\Edge\\Application\\msedge.exe",
  ];

  // First installed browser wins; spawned detached so it outlives the hub process.
  for (const browserPath of browserPaths) {
    if (browserPath && fs.existsSync(browserPath)) {
      lastChromeLaunch = { at: new Date().toISOString(), browser: browserPath, error: "" };
      const child = cp.spawn(browserPath, [
        ...DEBUG_CHROME_FLAGS,
        ...extraFlags,
        `--user-data-dir=${debugProfileDir}`,
        PORTAL_URL,
      ], { detached: true, stdio: "ignore", windowsHide: false });
      // A spawn that fails (blocked by policy, file locked) used to vanish without a word (2026-12-23).
      child.on("error", e => { lastChromeLaunch = { at: new Date().toISOString(), browser: browserPath, error: String((e as Error)?.message ?? e) }; });
      child.unref();
      return;
    }
  }

  // Last resort: let the shell resolve Chrome from PATH.
  cp.exec(
    `start chrome ${[...DEBUG_CHROME_FLAGS, ...extraFlags].map(f => `"${f}"`).join(" ")} "--user-data-dir=${debugProfileDir}" "${PORTAL_URL}"`,
    { windowsHide: false },
  );
}

// ── Classification ───────────────────────────────────────────────────────────────
//
// Payload → verdict functions that do NOT fetch: classify (Product Index pill),
// classifyWebhookResult (Webhooks pill), then date helpers used by analyzeSteps.

/**
 * Classify product-index health EXACTLY as the portal's Readiness "Product Index"
 * pill does. The readiness API (/portal-api/merchants/readiness) has NO product-index field,
 * so the portal derives the pill from two onboarding-summary STEP flags — confirmed
 * verbatim from the portal bundle:
 *
 *   ze = onboardingSummary.steps.productIndexCreation
 *   $t = onboardingSummary.steps.milvusProductIndexCreation
 *   ze == null && $t == null                    → "Skipped"  (index not attempted)
 *   ze.success === true || $t.success === true  → "Success"  (green)
 *   otherwise (≥1 present, neither succeeded)   → "Failed"   (red)
 *
 * The vectorindex OR-success fallback is essential and was the missing piece: a brand
 * whose `productIndexCreation` is absent/false but whose `milvusProductIndexCreation`
 * SUCCEEDED is GREEN on the portal. Mirror it exactly.
 *
 * We do NOT use onboardingOverallStatus (failedSteps/missingSteps) here — that rollup
 * lists ProductIndexCreation under missingSteps while a real VectorIndex failure sits under
 * failedSteps, so the old rollup logic mis-bucketed vectorindex-only failures as
 * "not_reached" and HID them (e.g. sample-store.example — vectorindex "Failed to
 * validate storage resources", productIndexCreation absent → portal Failed, tool
 * showed not_reached and it never reached the failures list / hub card). An earlier
 * step-based attempt over-counted (~292) precisely because it keyed on
 * productIndexCreation.success===false ALONE and ignored the vectorindex OR-success — the
 * portal counts those vectorindex-success brands green. This mirrors the full portal rule.
 * Step-level failures also still appear in the "Steps (Failed-Skipped)" sheet via analyzeSteps().
 */
export function classify(payload: unknown): { verdict: Verdict; statusLabel: string; errorDetails: string } {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const p = payload as any;
  const steps = p?.onboardingSummary?.steps;
  // No step table at all → UNKNOWN (§0), never pass and never fail.
  if (steps == null || typeof steps !== "object") {
    return {
      verdict: "unknown",
      statusLabel: STATUS_UNKNOWN,
      errorDetails: "No onboardingSummary.steps in payload — Product Index state cannot be determined",
    };
  }

  const pic    = steps.productIndexCreation;        // ze
  const vectorindex = steps.milvusProductIndexCreation;  // $t

  // Neither step present → the portal shows "Skipped" (index not attempted). Not a
  // failure of index creation itself, but in practice it is almost always BLOCKED
  // by a failed upstream step: productIndexCreation only runs after ProductIngestion
  // succeeds. A failed ingestion (Shopify StoreFront 401/UNAUTHORIZED, WooCommerce
  // Forbidden, or a non-JSON error page) leaves both index steps absent → "Skipped".
  // Surface that root cause so "Not reached" is explained, not mistaken for benign.
  if (pic == null && vectorindex == null) {
    const ingestion = steps.productIngestion;   // canonical upstream gate
    const blocked   = ingestion?.success === false;
    // Bounded, never cut at a fixed width: a 200-char cut landed mid-sentence at a different
    // point for every host length, so one Cloudflare error became 17 catalog rows, and a cut
    // through the words that classify it filed the copy REVIEW beside a Merchant original.
    const reason    = boundErrorText(String(ingestion?.errorMessage ?? ""));
    return {
      verdict: "not_reached",
      statusLabel: blocked ? "Product Index: Blocked (ProductIngestion failed)" : "Product Index: Skipped",
      errorDetails: blocked
        ? `Index not attempted — blocked by failed ProductIngestion${reason ? ": " + reason : " (product catalog ingestion did not succeed)"}`
        : "Neither productIndexCreation nor milvusProductIndexCreation step present (index not attempted)",
    };
  }

  // Either step succeeded → green.
  if (pic?.success === true || vectorindex?.success === true) {
    return { verdict: "pass", statusLabel: "OK", errorDetails: "" };
  }

  // ≥1 step present and neither succeeded → the portal shows Failed. Surface whichever
  // step carries an errorMessage (productIndexCreation first, then vectorindex).
  const detail = boundErrorText(String(
    pic?.errorMessage ?? vectorindex?.errorMessage ??
    "Product index creation did not succeed (no step reported success)",
  ));
  return { verdict: "failed", statusLabel: STATUS_FAILED, errorDetails: detail };
}

/**
 * Classify Webhooks readiness from ONE result row of `POST /portal-api/merchants/webhooks`
 * (operation "missing", webhookType "All") — the portal's Readiness-tab rule. Applied
 * to SHOPIFY only (WooCommerce is skipped upstream as N/A, since the API returns
 * "non-Shopify platform" → Unknown for them, which is noise):
 *
 *   status === "error"        → unknown   (Shopify 401/502 — indeterminate)
 *   missingWebhooks.length > 0 → missing
 *   else                       → registered (all_registered)
 */
// Inputs/outputs: one `results[]` row → verdict + human detail. A null row is UNKNOWN.
// Example: { status:"missing_webhooks", missingWebhooks:["orders/create","app/uninstalled"] }
//   → { verdict:"missing", detail:"2 missing: orders/create, app/uninstalled" }.
export function classifyWebhookResult(result: unknown): { verdict: WebhookVerdict; detail: string } {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const r = result as any;
  if (!r) return { verdict: "unknown", detail: "no webhook result for advertiser" };
  const status  = String(r.status ?? "");
  const message = String(r.message ?? "");
  const missing = Array.isArray(r.missingWebhooks) ? (r.missingWebhooks as unknown[]).map(String) : [];
  if (status === "error") return { verdict: "unknown", detail: message || "webhook status error" };
  if (missing.length > 0)  return { verdict: "missing", detail: `${missing.length} missing: ${missing.join(", ")}` };
  return { verdict: "registered", detail: "" };
}

/** One merchant's webhook reading. `raw` = the portal's own result row (absent when the check
 *  failed or was skipped); `skipped` = NOT CHECKED. */
export interface WebhookStatus { verdict: WebhookVerdict; detail: string; skipped?: boolean; raw?: unknown }

/**
 * Skip the webhook check of the run that is ALREADY going (2026-11-25, ops). The hub's
 * launch auto-collect starts an MCP run with no options, so a run with the box ticked was
 * refused 409 and the auto-run sat on 504s. Ticking the box mid-run sets this; every batch
 * not yet sent reads NOT CHECKED. A batch already in flight finishes (≤ 75s). Reset at the
 * start of every index run.
 */
let webhookSkipNow = false;
// Called by the hub route behind the MCP tab's "Skip webhook check" box.
export function requestWebhookSkip(): void { webhookSkipNow = true; }

/*
 * (fetchWebhookStatuses — the doc below predates 2026-11-30: there are no WH_CHUNK chunks
 * any more, one adID per request.) Contract today:
 *   - non-Shopify adIDs → "na" without a request (the endpoint answers "non-Shopify" noise);
 *   - every Shopify adID gets an entry: registered / missing / unknown (with the HTTP status
 *     or timeout in `detail`), or unknown+skipped when the skip box is ticked;
 *   - cancellation (isCancelled) returns early and leaves the remaining adIDs ABSENT from the
 *     map — callers must treat absent as UNKNOWN.
 * Called by enrichProductIndex (MCP index run) and by merchant-fixer.ts's two webhook checks.
 */
/**
 * Batch the live webhook check over adIDs (chunks of WH_CHUNK) on the shared,
 * authenticated portal page. Returns adID → {verdict, detail}. A failed chunk
 * leaves its adIDs absent from the map (caller treats as unknown).
 */
export async function fetchWebhookStatuses(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  page: any,
  adIds: string[],
  opts: {
    isCancelled: () => boolean;
    log: (t: string, c?: "ok" | "err" | "info" | "warn") => void;
    /** Progress for the phase — it used to be a silent multi-minute tail on a big run. */
    onProgress?: (done: number, total: number) => void;
    concurrency?: number;
    /** Honour the MCP tab's mid-run "Skip webhook check" (the MCP index run only — the
     *  Merchant Fixer's check must never be skipped by a box on another tab). */
    allowMidRunSkip?: boolean;
  },
): Promise<Map<string, WebhookStatus>> {
  const skipNow = () => !!opts.allowMidRunSkip && webhookSkipNow;
  const out = new Map<string, WebhookStatus>();
  let skipLogged = false;
  // Marks one or more adIDs NOT CHECKED (UNKNOWN + skipped) and logs the skip once.
  const skipChunk = (chunk: string[]) => {
    for (const ad of chunk) out.set(ad, { verdict: "unknown", detail: WEBHOOK_NOT_CHECKED, skipped: true });
    if (!skipLogged) { skipLogged = true; opts.log("Webhook check SKIPPED mid-run (box ticked) — every batch not yet sent reads NOT CHECKED", "warn"); }
  };

  // Webhooks are a Shopify concept — the API returns "non-Shopify platform" (→ Unknown)
  // for every WooCommerce merchant, which is pure noise. So SKIP non-Shopify: mark them
  // N/A and only run the live check for Shopify.
  const shopify: string[] = [];
  for (const a of adIds) {
    // Same test as isShopifyAdId — the adID, not the portal Platform, decides here.
    if (a.toLowerCase().includes("myshopify.com")) shopify.push(a);
    else out.set(a, { verdict: "na", detail: "Non-Shopify platform — webhooks N/A" });
  }
  const naCount = adIds.length - shopify.length;
  // A one-merchant re-read (before each send) does not log it (2026-12-29, ops read the per-merchant line as "retrigger
  // skipped"); the N/A stays on the row.
  if (naCount > 0 && adIds.length > 1) opts.log(`Webhooks: ${naCount} non-Shopify (WooCommerce) → N/A — webhooks are Shopify-only (not a retrigger skip)`, "info");

  // ONE adID PER REQUEST, as the portal's own Readiness tab does (`sw([AdID], …)`).
  // Measured 2026-11-30: the backend checks a batch's merchants one after another against
  // Shopify, so a batch of 20 took 58.5s (single median 0.66s) and 50 always overran the
  // gateway's 60s → 504 → 50 merchants UNKNOWN, and a retry re-ran the same overrun. ~1 in
  // 10 single requests also stalls to 60s — at RANDOM: every stalled adID answered in ~1s
  // when asked again. So: a SHORT per-request timeout (a healthy answer is ~1s, the slowest
  // seen 11s), then retry. A 4xx judges the request itself (403 = no Referer) — no retry.
  // WH_BREAKER merchants in a row failing every attempt ⇒ the endpoint is down: the rest
  // read UNKNOWN at once instead of waiting out every timeout.
  const WH_TIMEOUT_MS     = 25_000;
  const WH_RETRY_PAUSE_MS = [1_000, 5_000];
  const WH_BREAKER        = 25;
  let failStreak = 0, retried = 0, recovered = 0, failed = 0, doneIds = 0;
  /** Stalled / 5xx after every retry in the fast pass — asked once more, slowly, at the end. */
  const secondPass: string[] = [];
  // One adID: up to 3 attempts (initial + 2 retries after 1s / 5s), each with a 25s timeout.
  const checkOne = async (ad: string): Promise<void> => {
    let fail = "";
    for (let attempt = 0; attempt <= WH_RETRY_PAUSE_MS.length; attempt++) {
      if (opts.isCancelled()) return;
      if (skipNow()) { skipChunk([ad]); return; }
      // Circuit breaker tripped: do not even send; recorded as UNKNOWN below.
      if (failStreak >= WH_BREAKER) { fail = `not sent — ${WH_BREAKER} merchants in a row failed every retry (endpoint unresponsive)`; break; }
      if (attempt > 0) {
        if (attempt === 1) retried++;
        await new Promise(r => setTimeout(r, WH_RETRY_PAUSE_MS[attempt - 1]));
        if (skipNow()) { skipChunk([ad]); return; }
      }
      try {
        // PORTAL_POST_HEADERS carries the Referer — without it the new host answers 403 (§6).
        const resp = await page.request.fetch(WEBHOOKS_API, {
          method: "POST",
          headers: PORTAL_POST_HEADERS,
          data: JSON.stringify({ advertiserIds: [ad], operation: "missing", webhookType: "All" }),
          timeout: WH_TIMEOUT_MS,
        });
        if (resp.status() === 200) {
          const j = JSON.parse(await resp.text());
          // Prefer the result row for THIS adID; fall back to the first row (single-id request).
          const r = (j?.results ?? []).find((x: { advertiserId?: string; advertiser_id?: string }) =>
            String(x?.advertiserId ?? x?.advertiser_id ?? "").toLowerCase() === ad.toLowerCase()) ?? j?.results?.[0];
          out.set(ad, r ? { ...classifyWebhookResult(r), raw: r } : { verdict: "unknown", detail: "webhook check answered, but not for this adID" });
          failStreak = 0;
          if (attempt > 0) recovered++;
          return;
        }
        fail = `HTTP ${resp.status()}${resp.status() === 504 ? " (gateway timeout)" : ""}`;
        // 4xx (except 429 rate-limit) = the portal refused the request itself → stop retrying.
        if (resp.status() < 500 && resp.status() !== 429) break;   // the request itself was refused — retrying will not help
      } catch (e) {
        fail = /timeout/i.test(String(e)) ? `no answer in ${WH_TIMEOUT_MS / 1000}s` : String(e).split("\n")[0].slice(0, 100);
      }
    }
    // Every path that reaches here failed. Breaker-skipped ones do not extend the streak.
    if (!fail.startsWith("not sent")) failStreak++;
    failed++;
    // Regex /^HTTP 4(?!29)/ = "HTTP 4xx but not 429" — refused requests are NOT re-asked in the
    // second pass; timeouts / 5xx / 429 are.
    if (!fail.startsWith("not sent") && !/^HTTP 4(?!29)/.test(fail)) secondPass.push(ad);
    // UNKNOWN, never "missing" — and the WHY rides on the row, not only in the run log.
    out.set(ad, { verdict: "unknown", detail: `webhook check failed: ${fail} (not a verdict)` });
    if (failStreak === WH_BREAKER) opts.log(`Webhook endpoint unresponsive — ${WH_BREAKER} merchants in a row failed every retry; the rest read UNKNOWN`, "warn");
  };
  // Log every ~10% (min every 100 merchants).
  const step = Math.max(100, Math.ceil(shopify.length / 10));
  await pool(shopify.length, opts.concurrency ?? WH_CONCURRENCY, opts.isCancelled, async (i) => {
    await checkOne(shopify[i]);
    doneIds++;
    opts.onProgress?.(doneIds, shopify.length);
    // A cadence, not a line per merchant; the progress callback carries the live number.
    if (doneIds % step === 0 || doneIds === shopify.length)
      opts.log(`Webhooks checked ${doneIds}/${shopify.length} Shopify · ${retried} retried (${recovered} recovered) · ${failed} UNKNOWN`, "info");
  });
  // Measured 2026-11-30: at 32 in flight ~1.3% still stall through every retry (0.3% at 16).
  // One slow pass over just those keeps the fast pass's speed without its UNKNOWNs.
  // Second pass: undo the fast pass's count for these ids (they are re-tried), reset the
  // breaker, and ask 4 at a time. A merchant that fails again is re-counted by checkOne.
  if (secondPass.length && failStreak < WH_BREAKER && !opts.isCancelled() && !skipNow()) {
    const n = secondPass.length;
    failed -= n;
    failStreak = 0;
    const before = failed;
    opts.log(`Webhooks: second pass over ${n} merchant(s) that stalled every retry (4 at a time)…`, "info");
    await pool(n, 4, opts.isCancelled, async (i) => { await checkOne(secondPass[i]); });
    opts.log(`Webhooks second pass: ${n - (failed - before)} of ${n} answered · ${failed} UNKNOWN in total`, failed ? "warn" : "ok");
  }
  return out;
}

/** A value that reads as a real date: ISO-ish, or /Date(…)/ , or an epoch-ms number. */
// Matches "2026-09-21", "2026-09-21T10:00", "2026-09-21 10:00:00" — not "21/09/2026".
const ISO_LIKE = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}|$)/;

/** Normalize a date-ish value to an ISO string; "" when it is not a date. */
// Accepts epoch-ms numbers (between 2001 and 2096), ISO-ish strings and .NET "/Date(1700000000000)/".
// Anything else (seconds epoch, free text, "N/A") → "" — never a guessed date.
function asTimestamp(v: unknown): string {
  if (typeof v === "number" && v > 1e12 && v < 4e12) return new Date(v).toISOString();  // epoch ms
  if (typeof v !== "string" || !v) return "";
  if (ISO_LIKE.test(v)) { const d = new Date(v); return isNaN(d.getTime()) ? "" : d.toISOString(); }
  const ms = /^\/Date\((\d+)\)\/$/.exec(v);                                             // .NET
  return ms ? new Date(Number(ms[1])).toISOString() : "";
}

/**
 * Pull "when did this happen" off an object whose timestamp FIELD NAME is unknown.
 * The portal payloads are undocumented and the naming differs per container, so instead
 * of guessing one key we take every date-valued key and rank by wording: a
 * completed/finished/end/updated field beats a created/start one (we want the completion
 * time, not the kick-off). Returns "" when the object carries no date at all.
 */
export function pickTimestamp(obj: unknown, keyFilter?: RegExp): string {
  if (!obj || typeof obj !== "object") return "";
  let best = "", bestRank = -1;
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (keyFilter && !keyFilter.test(k)) continue;
    const ts = asTimestamp(v);
    if (!ts) continue;
    // Rank by key wording: "completedAt"/"endTime" (3) > "updatedAt"/"lastModified" (2) >
    // unrecognised keys (1) > "createdAt"/"startTime"/"queuedAt" (0). Ties keep the FIRST key seen.
    const rank = /complet|finish|success|end/i.test(k) ? 3
               : /updat|modif|last/i.test(k)           ? 2
               : /creat|start|queue|begin/i.test(k)    ? 0
               : 1;
    if (rank > bestRank) { best = ts; bestRank = rank; }
  }
  return best;
}

/** Statuses the portal's onboarding step table renders as **Skipped** — not run, not failed. */
// Compared on norm(): "Not Applicable" → "notapplicable", "Not_Required" → "notrequired".
// Note "N/A" normalises to "n/a" (norm keeps "/"), so it is NOT treated as skipped.
const SKIPPED_STATUSES = new Set(["skipped", "skip", "notapplicable", "na", "notrequired"]);

/** True when a step status means the portal shows it as Skipped. */
export function isSkippedStatus(status: string): boolean {
  return SKIPPED_STATUSES.has(norm(status));
}

/**
 * "Time Elapsed (secs)" off a step object. The portal column shows `N/A` for steps that
 * report no duration, so an absent/unparseable value is `undefined` (rendered "N/A"),
 * NOT 0 — a step that took no measurable time and a step with no timing are different.
 */
export function pickElapsed(obj: unknown): number | undefined {
  if (!obj || typeof obj !== "object") return undefined;
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    // Key wording that means a duration: "elapsedSecs", "duration", "timeTakenMs", "runtime"…
    if (!/elaps|duration|seconds|secs|timetaken|runtime/i.test(k)) continue;
    const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
    // A key ending in "ms" / containing "millis" is converted to seconds. Negative / NaN skipped.
    if (!isNaN(n) && isFinite(n) && n >= 0) return /ms$|millis/i.test(k) ? n / 1000 : n;
  }
  return undefined;
}

/**
 * One step in the Onboarding tab's own shape:
 *   "Enrichment Trigger Index | Failed | 0.165s | Start: Aug 17, 2026, 12:52:25 PM | End: …"
 * Used everywhere a step is shown so the wording never diverges between sheets.
 */
// Joined with " | "; a sticky error on a now-Success step is prefixed "⚠ FALSE ERROR
// (superseded)" and a rollup-vs-table conflict "⚠ DISPUTED" (§3), so a stale reason can
// never read as a live failure on any sheet.
export function stepTabLine(s: StepIssue): string {
  return [
    s.stepName,
    s.status || "?",
    s.elapsedSec != null ? `${s.elapsedSec}s` : "N/A",
    `Start: ${fmtPortalTs(s.startAt) || "N/A"}`,
    `End: ${fmtPortalTs(s.endAt) || "N/A"}`,
  ].join(" | ") + (s.errorMessage
    // A "Step Failure Reasons" entry is sticky: it survives a later success, so printing
    // it bare next to a Success status reads like a live failure. Say which it is.
    ? ` | ${s.verified === "stale" ? "⚠ FALSE ERROR (superseded): " : s.verified === "disputed" ? "⚠ DISPUTED: " : ""}${s.errorMessage.replace(/\s+/g, " ").trim()}`
    : "");
}

/** "Enrichment Trigger Index (Failed, 0.165s)" — one step rendered for an Excel cell. */
export function stepIssueLabel(s: StepIssue): string {
  const t = s.elapsedSec != null ? `, ${s.elapsedSec}s` : "";
  return `${s.stepName} (${s.status || "?"}${t})`;
}

/**
 * Enrichment Stage 2 completion time from a `/portal-api/merchants/readiness` payload. The field
 * name is not confirmed live, so scan every key MENTIONING enrichment for a date value
 * (`enrichmentStage2At`, `enrichmentStage2CompletedAt`, … all match). "" when the payload
 * carries no enrichment date — the caller renders that as "(no timestamp)" rather than
 * pretending the enrichment never completed.
 */
export function readinessEnrichmentAt(payload: unknown): string {
  return pickTimestamp(payload, /enrich/i);
}

// ── "Onboarding Status Details" — the portal's own onboarding verdict ─────────
// Reads `onboardingOverallStatus` → PiRow.onboardingFully (true / false / undefined).
// OPERATING-RULES.md §4: Fully Onboarded makes leftover onboarding errors stale, and an
// onboarding failure is tracked only while the portal says NOT completed.
//
// The Onboarding tab prints a rollup line of its own: **"Fully Onboarded"** / **"All
// onboarding steps completed successfully"**, or a partial/incomplete wording. When it says
// fully onboarded, the step-level errors still sitting in the payload are STALE — the run
// they belong to was superseded by one that finished — and treating them as live blockers
// puts a finished merchant on the blocked list.
//
// Two independent signals are read, because neither is guaranteed to be present:
//   1. `isCompletedSuccessfully` — the boolean the portal ships (already relied on by
//      merchant-fixer's onboarding fix).
//   2. any string-valued key on the rollup, matched against the wording below.

/** Portal wording for a finished onboarding. Override: `MCP_FULLY_ONBOARDED_RE`. */
// Default matches e.g. "Fully Onboarded", "fully-onboarded", "All onboarding steps completed
// successfully" → fully: true.
export const FULLY_ONBOARDED_RE = new RegExp(
  process.env.MCP_FULLY_ONBOARDED_RE
    ?? "fully.?onboarded|all onboarding steps completed successfully|all steps completed successfully",
  "i",
);

/** Portal wording that explicitly denies it. Only these turn the verdict to `false`. */
// Matches e.g. "Onboarding incomplete - awaiting completion…", "Partial", "In Progress",
// "Not onboarded", "failed" → fully: false. Anything that matches NEITHER regex → UNKNOWN.
const NOT_FULLY_RE = /partial|incomplete|awaiting|pending|in ?progress|not (?:fully )?onboarded|failed/i;

/**
 * Read the rollup's verdict.
 *
 * Returns `fully: undefined` — **UNKNOWN** — when the payload carries no rollup, or carries
 * one that neither confirms nor denies completion. Unknown is never collapsed into `false`:
 * "the portal did not say" and "the portal said no" lead to different work, and only the
 * second is a finding.
 */
export function readOnboardingRollupStatus(rollup: unknown): { fully?: boolean; detail: string } {
  if (!rollup || typeof rollup !== "object") return { fully: undefined, detail: "" };
  const r = rollup as Record<string, unknown>;

  // Every string the rollup carries, keyed — this is the audit trail that goes in the sheet.
  const detail = Object.entries(r)
    .filter(([, v]) => typeof v === "string" && v.trim())
    .map(([k, v]) => `${k}: ${String(v).trim()}`)
    .join(" · ")
    .slice(0, 400);

  // Order matters: the explicit boolean `true` wins; then the "fully onboarded" wording
  // (checked before NOT_FULLY_RE because a rollup can carry both a success sentence and a
  // leftover "failedSteps" text); then the explicit `false`; then the denial wording.
  const flag = typeof r.isCompletedSuccessfully === "boolean" ? r.isCompletedSuccessfully : undefined;
  if (flag === true)                 return { fully: true,  detail: detail || "isCompletedSuccessfully: true" };
  if (FULLY_ONBOARDED_RE.test(detail)) return { fully: true, detail };
  if (flag === false)                return { fully: false, detail: detail || "isCompletedSuccessfully: false" };
  if (NOT_FULLY_RE.test(detail))     return { fully: false, detail };
  return { fully: undefined, detail };
}

/** The portal says this merchant finished onboarding. Unknown ⇒ false (never assumed). */
export const isFullyOnboarded = (pr?: PiRow): boolean => pr?.onboardingFully === true;

/** Human-readable state of that verdict — the three cases stay three. */
export function onboardingRollupLabel(pr?: PiRow): string {
  if (!pr)                            return "";
  if (pr.onboardingFully === true)    return "Fully Onboarded";
  if (pr.onboardingFully === false)   return "Not fully onboarded";
  return "Unknown — portal published no rollup verdict";
}

/**
 * The Onboarding tab's NOT-finished verdict, named (2026-10-20, ops: "easily check if the
 * onboarding message appeared as partial onboarding … only Partial or In Progress").
 *   "In Progress" — the rollup's own wording says in progress
 *   "Partial"     — the portal says NOT completed (isCompletedSuccessfully false, or a
 *                   partial / incomplete / failed wording) and is not in progress
 *   undefined     — Fully Onboarded, or UNKNOWN (no rollup verdict). UNKNOWN is never
 *                   rounded into Partial: the portal did not say.
 */
export function onboardingProgress(pr?: PiRow): "Partial" | "In Progress" | undefined {
  // Only an explicit portal `false` is a not-finished verdict; true / UNKNOWN → undefined.
  if (!pr || pr.onboardingFully !== false) return undefined;
  return /in ?progress/i.test(pr.onboardingStatusDetail ?? "") ? "In Progress" : "Partial";
}

/**
 * Onboarding-derived errors that a "Fully Onboarded" verdict makes stale — listed so the
 * sheet can say WHAT it ignored rather than just that it ignored something.
 */
export function staleOnboardingErrors(pr?: PiRow): string[] {
  // Not fully onboarded (or UNKNOWN) → nothing is ignored; the errors stay live.
  if (!isFullyOnboarded(pr)) return [];
  const out: string[] = [];
  for (const s of pr?.failedSteps ?? []) {
    out.push(`${s.stepName}${s.errorMessage ? ` — ${s.errorMessage.replace(/\s+/g, " ").trim().slice(0, 160)}` : ` (${s.status})`}`);
  }
  for (const m of pr?.missingRequired ?? []) out.push(`${m} (missing step)`);
  if (pr && pr.verdict !== "pass") out.push(`Product Index ${pr.verdict === "not_reached" ? "not reached" : pr.verdict} — ${pr.statusLabel}`);
  return out;
}

/*
 * (analyzeSteps — expanded for review.) Input: one onboarding-summary payload, plus the
 * Readiness tab's enrichment status (used by verify.ts as a cross-check). Output, all from
 * the same merged step map:
 *   failedSteps      rollup-listed failures FIRST (portal verdict wins), then per-step
 *                    success===false / Failed|Error (not while in progress), then rollup
 *                    entries with no step object. Skipped steps never land here.
 *   skippedSteps     status Skipped / N.A. / Not required.
 *   missingRequired  the portal's own onboardingOverallStatus.missingSteps ("(detail)"
 *                    stripped); only if that rollup is ABSENT, the REQUIRED_STEPS diff.
 *   enrichmentSteps  every step whose key/name contains "enrich".
 *   allSteps         every step verbatim (Success rows too) — the Onboarding tab table.
 *   header fields    elapsed w/o enrichment, start time, complete?, Fully Onboarded?.
 *   verify           the double-verification report (§3); each StepIssue is stamped with
 *                    `verified` / `evidence` — NO row is removed by it.
 * An unreadable payload yields empty lists here; callers distinguish "not read" by the
 * absence of the PiRow / fetch_error verdict, not by these lists.
 */
/**
 * Scan ALL onboarding steps (merged from onboardingSummary.steps and
 * onboardingStepsStatus.steps, normalized keys):
 *   - failedSteps:     steps with success===false / status Failed|Error, with
 *                      in-progress statuses (Queued, InProgress, …) excluded.
 *   - missingRequired: REQUIRED_STEPS not present in the payload at all.
 */
export function analyzeSteps(payload: unknown, readinessEnrichment = ""): {
  failedSteps: StepIssue[]; skippedSteps: StepIssue[]; missingRequired: string[];
  enrichmentSteps: StepIssue[]; allSteps: StepIssue[];
  onboardingSecsNoEnrichment?: number; onboardingStartAt: string; onboardingComplete: boolean;
  onboardingFully?: boolean; onboardingStatusDetail: string;
  enrichmentStage2Status: string; enrichmentStage2At: string;
  verify?: VerifyReport;
} {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const p = payload as any;
  // The two containers the portal publishes for the step table; either can be absent.
  const sumSteps:  Record<string, unknown> = p?.onboardingSummary?.steps      ?? {};
  const statSteps: Record<string, unknown> = p?.onboardingStepsStatus?.steps  ?? {};

  interface Merged { name: string; success?: boolean; status: string; error: string; at: string; elapsed?: number; startAt: string; endAt: string; tableStatus: string; summaryAt: string }
  const present = new Map<string, Merged>();

  // Merge one container into `present` (keyed by norm(key)). Called for the summary first,
  // then the status container, so the status container's `status` overwrites the summary's.
  const ingest = (steps: Record<string, unknown>, isSummary: boolean) => {
    for (const [key, raw] of Object.entries(steps || {})) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const v = raw as any;
      const nk = norm(key);
      const cur = present.get(nk) ?? { name: key, success: undefined, status: "", error: "", at: "", startAt: "", endAt: "", tableStatus: "", summaryAt: "" };
      if (isSummary) {
        if (typeof v?.success === "boolean") cur.success = v.success;
        if (v?.stepName) cur.name = String(v.stepName);
        cur.summaryAt = pickTimestamp(v) || "";
      }
      // Status can live on either container under several field names — capture
      // whichever is present (status step wins since it is ingested last).
      const st = v?.status ?? v?.state ?? v?.stepStatus ?? v?.Status;
      if (st !== undefined && st !== null && String(st) !== "") cur.status = String(st);
      // Kept apart: the merge above lets this container overwrite the status, which hid a
      // step the tab renders Success while this side reads InProgress/Failed (uiMismatches).
      if (!isSummary && st !== undefined && st !== null) cur.tableStatus = String(st);
      // Bounded HERE, where portal error text enters a PiRow — every sheet, both surfaces,
      // the SSE stream and the hub's memory read this copy (see boundErrorText).
      if (v?.errorMessage && !cur.error) cur.error = boundErrorText(String(v.errorMessage));
      // When the step last moved. The field name is not documented and differs between
      // the two containers, so take any date-valued key on the step object (preferring
      // a completed/end/updated wording over a start wording) — see pickTimestamp.
      const ts = pickTimestamp(v);
      if (ts) cur.at = ts;
      // The Onboarding tab's "Step Timestamps" block — Start / End per step. Field names
      // are undocumented, so match by wording (startTime/beginAt vs endTime/completedAt).
      const st0 = pickTimestamp(v, /start|begin/i);
      if (st0) cur.startAt = st0;
      const en0 = pickTimestamp(v, /end|complet|finish/i);
      if (en0) cur.endAt = en0;
      const el = pickElapsed(v);
      if (el !== undefined) cur.elapsed = el;
      present.set(nk, cur);
    }
  };
  // Order is load-bearing: summary first (success flag + display name), status second.
  ingest(sumSteps, true);
  ingest(statSteps, false);

  // The PORTAL'S OWN failure list (onboardingOverallStatus.failedSteps). Reading only the
  // per-step objects MISSES failures: the portal can report a step as failed in this
  // rollup while the step object itself carries no failure flag (and the
  // onboardingStepsStatus ingest can overwrite the status), which produced sheets with
  // zero Failed rows. Entries look like "ProductIngestion (Shopify StoreFront API error…)"
  // or "Advertiser eligibility check: NotEligible/InProgress" — key on the name before the
  // "(" / ":" and keep the whole entry as the detail.
  const rollupFailedRaw = (p as { onboardingOverallStatus?: { failedSteps?: unknown } })?.onboardingOverallStatus?.failedSteps;
  const rollupFailed = new Map<string, string>();   // normalized step name → full entry text
  const rollupList: { name: string; text: string }[] = [];   // same, in payload order, for verify()
  if (Array.isArray(rollupFailedRaw)) {
    for (const e of rollupFailedRaw) {
      const text = boundErrorText(String(e));   // the rollup repeats the step's whole echoed page
      // "ProductIngestion (Shopify StoreFront API error…)" → "ProductIngestion";
      // "Advertiser eligibility check: NotEligible" → "Advertiser eligibility check".
      const name = text.split(/[(:]/)[0].trim();
      if (name) { rollupFailed.set(norm(name), text); rollupList.push({ name, text }); }
    }
  }

  const failedSteps: StepIssue[] = [];
  const skippedSteps: StepIssue[] = [];
  // EVERY step in payload order — the Onboarding tab's table verbatim (Success rows
  // included). failedSteps/skippedSteps are subsets of this; keeping the full list lets
  // the export reproduce the tab instead of paraphrasing it.
  const allSteps: StepIssue[] = [];
  const rollupMatched = new Set<string>();
  // Classify each present step. First matching rule wins: rollup-failed → skipped → failed.
  for (const [nk, s] of present) {
    const issue = (status: string, error = s.error): StepIssue =>
      ({ stepName: s.name, status, errorMessage: error, elapsedSec: s.elapsed, startAt: s.startAt, endAt: s.endAt });
    allSteps.push({ ...issue(s.status || (s.success === true ? "Success" : s.success === false ? "Failed" : "")),
                    success: s.success, tableStatus: s.tableStatus, summaryAt: s.summaryAt });

    // 1. The rollup wins. It is the portal's own verdict, so a step it lists as failed is
    //    failed even when the step object looks clean or reads Skipped. The status cell
    //    says where the verdict came from when the step's own status does not admit it.
    const rollupDetail = rollupFailed.get(nk) ?? rollupFailed.get(norm(s.name));
    if (rollupDetail) {
      rollupMatched.add(nk);
      rollupMatched.add(norm(s.name));
      // Keep the step's own status if it already says fail/error; otherwise label the source.
      const own = /fail|error/i.test(s.status) ? s.status : `Failed (portal rollup${s.status ? ` — step reads ${s.status}` : ""})`;
      failedSteps.push(issue(own, s.error || rollupDetail));
      continue;
    }
    // 2. SKIPPED next, and it wins over the per-step failure test: the portal renders
    //    Skipped as its own status, and a skipped step can carry success===false — the
    //    old order mis-filed those as real failures. A skip is "did not run", not "broke".
    if (isSkippedStatus(s.status)) { skippedSteps.push(issue(s.status)); continue; }
    // "Queued" / "Started" etc. — a status-only "error" wording is not a failure yet.
    const inProgress = IN_PROGRESS_STATUSES.has(norm(s.status));
    const isFailed   = s.success === false || /fail|error/i.test(s.status);
    // success===false is always a real failure; status-only failures are ignored
    // while the step is still in progress (Queued etc.).
    if (isFailed && (s.success === false || !inProgress)) {
      failedSteps.push(issue(s.status || (s.success === false ? "Failed" : "")));
    }
  }
  // 3. Rollup entries with no matching step object at all — the step never appears in the
  //    tab, so without this they would vanish entirely.
  for (const [k, text] of rollupFailed) {
    if (rollupMatched.has(k)) continue;
    failedSteps.push({ stepName: text.split(/[(:]/)[0].trim() || text, status: "Failed (portal rollup — step absent)", errorMessage: text });
  }

  // Missing steps = the PORTAL's OWN rollup (onboardingOverallStatus.missingSteps) —
  // the authoritative list the portal displays, which includes ProductIndexCreation /
  // MilvusProductIndexCreation etc., not just the fixed REQUIRED_STEPS. Entries may
  // carry a "(detail)" suffix — strip it to the clean step name. Falls back to the
  // REQUIRED_STEPS diff only when the rollup is absent from the payload.
  const rollupMissing = (p as { onboardingOverallStatus?: { missingSteps?: unknown } })?.onboardingOverallStatus?.missingSteps;
  const missingRequired = Array.isArray(rollupMissing)
    // "MilvusProductIndexCreation (detail)" → "MilvusProductIndexCreation"; de-duplicated.
    ? [...new Set(rollupMissing.map(s => String(s).split("(")[0].trim()).filter(Boolean))]
    // Rollup absent → fall back to the narrow REQUIRED_STEPS list (legacy Missing Steps sheet).
    : REQUIRED_STEPS.filter(req => !present.has(norm(req.key))).map(req => req.label);

  // Enrichment Stage 2 = the enrichmentCompletion step (status "Started" = in-progress).
  const e2Status = present.get(E2_KEY)?.status ?? "";
  const e2At     = present.get(E2_KEY)?.at ?? "";

  // EVERY enrichment-named step with its own status + "Time Elapsed (secs)", in payload
  // order — how long enrichment actually took. Enrichment is several steps (Enrichment
  // Pipeline · Enrichment Trigger Index · EnrichmentCompletion), so one number would hide
  // which part was slow; callers sum these for a total and print the breakdown.
  const enrichmentSteps: StepIssue[] = [];
  for (const [nk, s] of present) {
    if (!/enrich/i.test(nk) && !/enrich/i.test(s.name)) continue;
    enrichmentSteps.push({ stepName: s.name, status: s.status, errorMessage: s.error, elapsedSec: s.elapsed });
  }

  // ── Onboarding tab header block ───────────────────────────────────────────────
  // "Overall Time Elapsed - Without Enrichment": the portal sums the step elapsed times
  // EXCLUDING the enrichment steps and shows minutes. Verified against a live tab —
  // ten non-enrichment steps summing 19.506s render as "0.33 mins".
  const noEnrich = allSteps.filter(s => !/enrich/i.test(s.stepName));
  const timed    = noEnrich.filter(s => s.elapsedSec != null);
  const onboardingSecsNoEnrichment = timed.length
    ? Math.round(timed.reduce((n, s) => n + (s.elapsedSec ?? 0), 0) * 1000) / 1000
    : undefined;

  // "Onboarding Start Time" — an explicit payload field when present, else the earliest
  // step Start. "" when nothing dates the run.
  const explicitStart = pickTimestamp(p, /onboard.*(start|begin)|(start|begin).*onboard/i);
  const stepStarts    = allSteps.map(s => s.startAt).filter(Boolean).sort();
  const onboardingStartAt = explicitStart || stepStarts[0] || "";

  // "Onboarding incomplete - awaiting completion of all steps" — the tab says this
  // whenever any step is not Success. Skipped counts as not-complete here (it is what the
  // portal is still awaiting), even though it is never treated as a failure.
  // Exact-word statuses only; a step with no status ("") makes the run read incomplete.
  const onboardingComplete = allSteps.length > 0 && allSteps.every(s => /^(success|completed|complete|succeeded)$/i.test(s.status.trim()));

  // "Onboarding Status Details" — the portal's OWN rollup verdict, which outranks our
  // step-by-step derivation above (see PiRow.onboardingFully).
  const { fully: onboardingFully, detail: onboardingStatusDetail } =
    readOnboardingRollupStatus((p as { onboardingOverallStatus?: unknown })?.onboardingOverallStatus);

  // ── DOUBLE VERIFICATION ───────────────────────────────────────────────────────
  // Every failure claim above is cross-checked against the other surfaces before it is
  // reported as a current blocker. Nothing here CHANGES the lists — `failedSteps` keeps
  // exactly the rows it already had (the 2026-08-17 rollup-wins rule is untouched) — the
  // verifier only stamps each row with its verdict so a FALSE error can be filtered
  // instead of chased. See verify.ts for the rule and why `disputed` is not `stale`.
  const verifySteps: VerifyStep[] = [...present].map(([nk, s]) => ({
    name: s.name, key: nk, status: s.status, error: s.error, success: s.success,
    startAt: s.startAt, endAt: s.endAt, elapsedSec: s.elapsed,
  }));
  const verify = verifyFailures({
    steps: verifySteps, rollupFailed: rollupList,
    headerStartAt: onboardingStartAt, readinessEnrichment,
  });
  // verify.ts claims are matched back to step rows by normalised step name; a row with no
  // claim keeps `verified` undefined (= not verified, never "confirmed clean").
  const byStep = new Map(verify.claims.map(c => [norm(c.step), c]));
  for (const s of [...failedSteps, ...skippedSteps, ...allSteps, ...enrichmentSteps]) {
    const c = byStep.get(norm(s.stepName));
    if (c) { s.verified = c.verdict; s.evidence = c.evidence; }
  }

  return {
    failedSteps, skippedSteps, missingRequired, enrichmentSteps, allSteps,
    onboardingSecsNoEnrichment, onboardingStartAt, onboardingComplete,
    onboardingFully, onboardingStatusDetail,
    enrichmentStage2Status: e2Status, enrichmentStage2At: e2At, verify,
  };
}

// ── Discussion parsers ────────────────────────────────────────────────────────
// Pure functions over the Discussion items array (newest first) the portal returns:
// test results, enrichment skips, discarded triggers. A non-array input means "not read".
/**
 * Derive the LAST test run from a brand's Discussion items (newest-first array).
 * The outcome is posted by `tests_finished_notification_processor` as a comment
 * like: `Tests finished: pass (session: …)` / `Tests finished: fail (session: …)`.
 * The newest such entry wins; absence ⇒ status "not_run". The matching
 * `tests_started_notification_processor` (next-older item) gives startedAt/duration.
 */
export function parseTestResult(items: unknown): TestResult {
  // Not an array (unread / malformed) → not_run. Callers flag the UNKNOWN via
  // PiRow.testUnavailable / discussionRead; this function alone cannot tell them apart.
  if (!Array.isArray(items)) return { status: "not_run" };
  // A tests_finished comment whose text we could not read a pass/fail out of (e.g. the
  // notification template changed, or the run ended "error"/"timeout"/"cancelled"). The
  // brand DID run a test, so silently falling through to "not_run" would under-count
  // Test Failed — carry the text out so the caller can flag it instead.
  let unparsed: string | undefined;
  // The status change the run itself made — 'Status changed from "Processing" to "Bug Fixing" (tests_finished_fail)'.
  // It names the verdict in its trigger, so it is never "unreadable" (2026-12-16, ops: 5 Bug Fixing merchants read
  // UNKNOWN on it). The run's own "Tests finished:" comment, when it follows, still gives the session and start time.
  let byStatus: { status: TestStatus; at?: string } | undefined;
  for (let i = 0; i < items.length; i++) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const o = items[i] as any;
    if (String(o?.user) !== "tests_finished_notification_processor") continue;
    // Matches "Tests finished: pass (session: 1a2b3c4d-…)" / "Tests finished: FAIL …".
    const m = /tests finished:\s*(pass|fail)/i.exec(String(o?.text ?? ""));
    if (!m) {
      const sc = /\(tests_finished_(pass|fail)\)/i.exec(String(o?.text ?? ""));
      if (sc) { if (!byStatus && !unparsed) byStatus = { status: sc[1].toLowerCase() === "pass" ? "pass" : "fail", at: String(o?.timestamp ?? "") || undefined }; continue; }
      unparsed ??= String(o?.text ?? "").slice(0, 160); continue;
    }
    const status: TestStatus = m[1].toLowerCase() === "pass" ? "pass" : "fail";
    // A NEWER status change with the other verdict is a newer run whose comment is missing: it wins.
    if (byStatus && byStatus.status !== status) return { status: byStatus.status, finishedAt: byStatus.at, unparsed };
    // Session UUID: hex + dashes, at least 8 chars, after "session:".
    const session = (/session:\s*([0-9a-f-]{8,})/i.exec(String(o?.text ?? "")) || [])[1];
    const finishedAt = String(o?.timestamp ?? "") || undefined;

    // Matching "Tests started" = first tests_started item OLDER than this one
    // (newest-first array ⇒ scan forward from i+1).
    let startedAt: string | undefined;
    for (let j = i + 1; j < items.length; j++) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const s = items[j] as any;
      if (String(s?.user) === "tests_started_notification_processor") { startedAt = String(s?.timestamp ?? "") || undefined; break; }
    }
    let durationSec: number | undefined;
    if (finishedAt && startedAt) {
      const d = (Date.parse(finishedAt) - Date.parse(startedAt)) / 1000;
      if (Number.isFinite(d) && d >= 0) durationSec = Math.round(d);
    }
    // `unparsed` set ⇒ a NEWER tests_finished existed that we could not read, so this
    // verdict is STALE. Carry the flag out with it — otherwise an unreadable "error"
    // run silently reports the previous "pass" and Test Failed under-counts.
    return { status, finishedAt, startedAt, session, durationSec, unparsed };
  }
  return byStatus ? { status: byStatus.status, finishedAt: byStatus.at, unparsed } : { status: "not_run", unparsed };
}

/** The failing streak the newest test belongs to (parseTestStreak). */
export interface TestStreak {
  /** Failed runs in a row, newest first, until a pass / an unreadable result / the start of the Discussion. */
  fails: number;
  /** Finish time of the OLDEST failed run of the streak ("" = that run carried no time). */
  since: string;
  /** The pass that came before the streak ("" = none in the Discussion — never passed as far as it shows). */
  lastPassAt: string;
  /** "pass" = a pass ends it · "start" = the Discussion's oldest test · "unreadable" = an unreadable result ends it, so
   *  the streak may be LONGER — since is a lower bound. */
  endedBy: "pass" | "start" | "unreadable";
}

/**
 * How long a merchant has been failing (2026-12-18, P1 "days failing per merchant on the Test Failed sheet"). Reads the
 * run's own "Tests finished: pass|fail" comments only (the status-change line mirrors the same run; counting both would
 * double it). Undefined when the newest readable run is not a fail, or nothing was read.
 */
export function parseTestStreak(items: unknown): TestStreak | undefined {
  if (!Array.isArray(items)) return undefined;
  let fails = 0, since = "";
  for (const it of items) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const o = it as any;
    if (String(o?.user) !== "tests_finished_notification_processor") continue;
    const text = String(o?.text ?? "");
    // The status-change line ('… to Bug Fixing (tests_finished_fail)') mirrors a run's comment: a FAIL there is not counted
    // again; a PASS there ends the streak even when the run's own comment is missing (parseTestResult's "newer wins").
    const mirror = /\(tests_finished_(pass|fail)\)/i.exec(text);
    if (mirror && !/tests finished:/i.test(text)) {
      if (mirror[1].toLowerCase() === "pass") return fails ? { fails, since, lastPassAt: String(o?.timestamp ?? ""), endedBy: "pass" } : undefined;
      continue;
    }
    const m = /tests finished:\s*(pass|fail)/i.exec(text);
    if (!m) return fails ? { fails, since, lastPassAt: "", endedBy: "unreadable" } : undefined;
    if (m[1].toLowerCase() === "pass") return fails ? { fails, since, lastPassAt: String(o?.timestamp ?? ""), endedBy: "pass" } : undefined;
    fails++; since = String(o?.timestamp ?? "");
  }
  return fails ? { fails, since, lastPassAt: "", endedBy: "start" } : undefined;
}

/** One cell for the streak: "2026-12-01 · 17 d · 4 failed in a row · last pass 2026-11-30". UNKNOWN in words. */
export function testStreakLabel(s: TestStreak | undefined, now: number): string {
  if (!s) return "UNKNOWN — no failed run read in the Discussion";
  const t = Date.parse(s.since);
  const age = Number.isFinite(t) ? `${Math.max(0, Math.floor((now - t) / 86_400_000))} d` : "age UNKNOWN";
  const lower = s.endedBy === "unreadable" ? "≥ " : "";
  const tail = s.endedBy === "pass" ? `last pass ${s.lastPassAt.slice(0, 10) || "(no time)"}`
    : s.endedBy === "start" ? "never passed (as far as the Discussion shows)" : "an older result is unreadable — may be longer";
  return `${s.since.slice(0, 10) || "(no time)"} · ${lower}${age} · ${lower}${s.fails} failed in a row · ${tail}`;
}

/** Back-compat thin wrapper — just the pass/fail/not_run verdict. */
export function parseTestStatus(items: unknown): TestStatus {
  return parseTestResult(items).status;
}

// (The doc comment just below belongs to parseEnrichmentSkipped further down; it sits
// above the EnrichmentSkip interface for historical reasons.)
/**
 * Latest enrichment-skipped event from a Discussion. `enrichment_skipped_notification_processor`
 * posts "Enrichment was skipped (reason: X)" (e.g. reason: not_live). Returns the most-recent
 * {reason, ts}, or null if enrichment was never skipped for this merchant.
 */
export interface EnrichmentSkip {
  /** The reason token, verbatim — `already_triggered` · `not_live` · `enrichment_already_in_summary`. */
  reason: string;
  ts:     string;
  /** The entry verbatim — the receipt, and how the regex gets tightened. */
  text:   string;
}

/**
 * EVERY enrichment-skipped event in a Discussion, newest first.
 *
 * Wording (verbatim, 2026-09-14): "Enrichment was skipped (reason: already_triggered)" and
 * "Enrichment was skipped (reason: already_triggered) when enrichment pipeline triggered."
 * Across the 1,490-merchant fleet on 2026-09-15: 4,869 events — `not_live` 3,331 ·
 * `already_triggered` 1,425 · `enrichment_already_in_summary` 113.
 */
export function parseEnrichmentSkips(items: unknown): EnrichmentSkip[] {
  // Not read → []. NOTE: indistinguishable from "read, never skipped" here — callers that
  // care use PiRow.enrichSkips === undefined / discussionRead.
  if (!Array.isArray(items)) return [];
  const out: EnrichmentSkip[] = [];
  for (const it of items) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const o = it as any;
    const text = String(o?.text ?? "");
    const isSkip = String(o?.user) === "enrichment_skipped_notification_processor"
                || /enrichment was skipped/i.test(text);
    if (!isSkip) continue;
    // "(reason: already_triggered)" → "already_triggered". No reason → "(unspecified)".
    const m = /reason:\s*([^)]+)\)/i.exec(text);
    out.push({ reason: m ? m[1].trim() : "(unspecified)", ts: String(o?.timestamp ?? ""), text });
  }
  // Newest first; an undated event sorts as epoch 0 (last).
  return out.sort((a, b) => Date.parse(b.ts || "0") - Date.parse(a.ts || "0"));
}

/** The NEWEST enrichment-skipped event, or null. The history is `parseEnrichmentSkips`. */
export function parseEnrichmentSkipped(items: unknown): { reason: string; ts: string } | null {
  const [newest] = parseEnrichmentSkips(items);
  return newest ? { reason: newest.reason, ts: newest.ts } : null;
}

/**
 * How close a skip has to sit to a manual trigger to BE the pipeline's answer to it. The
 * processor posts within the same second in practice. Override: `MCP_TRIGGER_DISCARD_WINDOW_SEC`.
 */
// 180 s default: a skip within ±3 min of a manual trigger is treated as the pipeline's answer.
export const TRIGGER_DISCARD_WINDOW_SEC = Number(process.env.MCP_TRIGGER_DISCARD_WINDOW_SEC || 180);

/** One manual trigger the enrichment pipeline answered with a skip (see discardedTriggers). */
export interface DiscardedTrigger {
  at:     string;   // when the human fired it
  user:   string;   // who fired it
  step:   string;   // the step the entry named ("" = unattributed)
  reason: string;   // the skip reason that answered it
  skipAt: string;   // when the processor answered
}

/**
 * Manual triggers the pipeline DISCARDED — a "… triggered manually" entry answered by an
 * "Enrichment was skipped (reason: …)" within the window.
 *
 * Asked for 2026-09-15: a retrigger that the pipeline drops is invisible on every surface, so
 * the same merchant gets fired again and again (27 of 31 triggers on one merchant) and the work
 * list still reads "trigger it". `not_live` pairs are kept too — a trigger on a merchant that
 * is not live is just as wasted; the reason is on the row so the two can be told apart.
 */
export function discardedTriggers(r: PiRow | undefined): DiscardedTrigger[] {
  // Either list absent → []. Callers must check PiRow.discussionRead before reading an empty
  // result as "no discarded triggers" (unread Discussion would also give []).
  const skips = r?.enrichSkips ?? [];
  const manual = r?.manualTriggers ?? [];
  if (!skips.length || !manual.length) return [];
  const out: DiscardedTrigger[] = [];
  for (const m of manual) {
    const t = Date.parse(m.at || "");
    if (!Number.isFinite(t)) continue;
    // Pairs by time only (±window, either side) — the first skip in the window wins, and one
    // skip may pair with several triggers that fired close together.
    const hit = skips.find(s => {
      const st = Date.parse(s.ts || "");
      return Number.isFinite(st) && Math.abs(st - t) <= TRIGGER_DISCARD_WINDOW_SEC * 1000;
    });
    if (hit) out.push({ at: m.at, user: m.user, step: m.step, reason: hit.reason, skipAt: hit.ts });
  }
  return out.sort((a, b) => Date.parse(b.at || "0") - Date.parse(a.at || "0"));
}

/**
 * WHO sent the discarded triggers (2026-12-18, P2 "attribute each discarded trigger to its source"). Grouped by the
 * Discussion's poster; a trigger the hub's own ledger shows it sent (an enrichment send for this merchant within
 * TRIGGER_DISCARD_WINDOW_SEC) is counted as the hub's. A poster ending in `_processor` is automation. No poster ⇒ UNKNOWN.
 * e.g. "jdoe ×12 (3 from the hub) · enrichment_processor ×2 (automation) · UNKNOWN (no poster) ×1". "" when none.
 */
export function discardedBySender(discarded: readonly DiscardedTrigger[], hubSendTimes: readonly string[]): string {
  const hub = hubSendTimes.map(t => Date.parse(t)).filter(Number.isFinite);
  const by = new Map<string, { n: number; hub: number }>();
  for (const d of discarded) {
    const who = String(d.user ?? "").trim() || "UNKNOWN (no poster)";
    const t = Date.parse(d.at || "");
    const fromHub = Number.isFinite(t) && hub.some(h => Math.abs(h - t) <= TRIGGER_DISCARD_WINDOW_SEC * 1000);
    const c = by.get(who) ?? { n: 0, hub: 0 };
    c.n++; if (fromHub) c.hub++;
    by.set(who, c);
  }
  return [...by].sort((a, b) => b[1].n - a[1].n || a[0].localeCompare(b[0]))
    .map(([who, c]) => `${who} ×${c.n}${/_processor$/i.test(who) ? " (automation)" : ""}${c.hub ? ` (${c.hub} from the hub)` : ""}`).join(" · ");
}

/** Age buckets of "Live Without Enrichment" (P3, 2026-12-18). UNKNOWN = no timestamp — never counted as new. */
export const ENRICH_AGE_BUCKETS = ["< 1 d", "1–7 d", "7–30 d", "> 30 d", "UNKNOWN (no timestamp)"] as const;
export type EnrichAgeBucket = typeof ENRICH_AGE_BUCKETS[number];
/** Whole days since the last enrichment status time (Readiness first, then the onboarding step); undefined = no time. */
export function enrichmentAgeDays(r: PiRow | undefined, now: number): number | undefined {
  const t = Date.parse(r?.readinessEnrichmentAt || r?.enrichmentStage2At || "");
  return Number.isFinite(t) ? Math.max(0, Math.floor((now - t) / 86_400_000)) : undefined;
}
export function enrichAgeBucket(days: number | undefined): EnrichAgeBucket {
  return days === undefined ? "UNKNOWN (no timestamp)" : days < 1 ? "< 1 d" : days < 7 ? "1–7 d" : days < 30 ? "7–30 d" : "> 30 d";
}

/**
 * A skip reason that means a (re)trigger DID NOTHING and another will do nothing either.
 * `not_live` is excluded: that one is the expected "has not shipped yet" case, reported by the
 * Enrichment Blocker's own by-design branch.
 */
// Examples: "already_triggered" → true · "enrichment_already_in_summary" → true ·
// "not_live" → false · "" → false (no reason is not a no-op claim).
export const isNoOpSkipReason = (reason: string): boolean => !!reason.trim() && !/not_live/i.test(reason);

/**
 * The skip signal ON the merchant's enrichment row (2026-11-04, ops: "these merchants are
 * either enrichment skipped or not live — why is there no indication?"). The skips lived only
 * on their own `Enrichment Skipped (Discussion)` rows, so the EnrichmentStage2 row beside them
 * read "Enrichment Stage 2 status failed" with nothing saying the pipeline had DISCARDED every
 * trigger. Same `enrichSkips` the skipped list reads — never a second parse.
 *   undefined ⇒ UNKNOWN (Discussion not read) · [] ⇒ "none" · else count, latest reason, and
 *   what it means. `not_live` on a Shipped / Flighting merchant is flagged: the state says live,
 *   the pipeline says not.
 */
export function enrichmentSkipLabel(pr: Pick<PiRow, "enrichSkips"> | undefined, state: string): string {
  // undefined (Discussion unread) → the word UNKNOWN; [] → "none" (read, never skipped).
  const skips = pr?.enrichSkips;
  if (!skips) return "UNKNOWN — Discussion not read";
  if (skips.length === 0) return "none";
  const latest = skips[0];
  // Count per reason, most frequent first: e.g. "already_triggered ×12 · not_live ×3".
  const byReason = [...skips.reduce((m, s) => m.set(s.reason, (m.get(s.reason) ?? 0) + 1), new Map<string, number>())]
    .sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ×${n}`).join(" · ");
  // P1 states — where enrichment is expected to run.
  const live = /^(shipped|flighting)$/i.test(String(state ?? "").trim());
  const what = /not_live/i.test(latest.reason)
    ? (live ? `⚠ pipeline says NOT LIVE while the state is ${state.trim()} — check the rollout` : "not live yet — expected before ship")
    : "RETRIGGER IS A NO-OP — the pipeline discards it; work the underlying step";
  return `SKIPPED ×${skips.length} (${byReason}) — latest ${latest.reason} @ ${fmtPortalTs(latest.ts) || latest.ts} — ${what}`;
}

// ── Safety block clearance, read from the Discussion ──────────────────────────
//
// When a merchant is Blocked on Safety and the block is disputed, a clearance is raised and
// the safety side answers with a verdict. `FALSE_POSITIVE_CONFIRMED` is the answer that says
// the block was WRONG — the merchant was never unsafe and should resume onboarding.
//
// The whole point of reading it is the merchants where that answer landed and NOTHING
// HAPPENED: cleared on paper, still sitting outside Merchant Testing / Shipped. Those are
// invisible on every other surface, because their readiness signals look like any other
// blocked merchant's — the fact that a human already ruled in their favour lives only here.

/** Discussion wording for a safety-block clearance request/verdict. Override: `MCP_SAFETY_CLEARANCE_RE`. */
// Matches e.g. "FALSE_POSITIVE_CONFIRMED", "Safety block clearance requested", "clearance
// request op=…", "unblocked from safety", "safe to onboard". Any match → a SafetyClearance
// row (verdict may still be "" = a request with no answer yet).
export const SAFETY_CLEARANCE_RE = new RegExp(
  process.env.MCP_SAFETY_CLEARANCE_RE
    ?? "false[_\\s-]?positive|safety[_\\s-]?(?:block[_\\s-]?)?clearance|clearance[_\\s-]?request"
     + "|unblock(?:ed)?[_\\s-]?from[_\\s-]?safety|safe to onboard",
  "i",
);

/**
 * The verdict token specifically meaning "the block was a false positive, confirmed".
 * Override: `MCP_FALSE_POSITIVE_RE`. Matched on a normalised copy of the text so
 * `FALSE_POSITIVE_CONFIRMED`, `False Positive Confirmed` and `false-positive confirmed`
 * all resolve — the portal is not consistent about casing or separators.
 */
// Matches "FALSE_POSITIVE_CONFIRMED", "False Positive Confirmed", "false-positive confirmed".
export const FALSE_POSITIVE_RE = new RegExp(
  process.env.MCP_FALSE_POSITIVE_RE ?? "false[_\\s-]?positive[_\\s-]?confirmed",
  "i",
);

/** One clearance-related Discussion entry (see parseSafetyClearance). Feeds the
 *  `Safety Cleared Not Progressed` sheet (§2c bottom). */
export interface SafetyClearance {
  at:   string;   // ISO timestamp of the discussion entry
  user: string;   // who/what posted it
  /**
   * The verdict token as written, e.g. `FALSE_POSITIVE_CONFIRMED`. "" when the entry is
   * clearance-related but names no verdict — a REQUEST with no answer yet, which is a
   * different thing from a rejection and is never collapsed into one.
   */
  verdict: string;
  /** Does this entry confirm a false positive? */
  falsePositive: boolean;
  /**
   * The clearance operation id — `op=csb-7c9e4826…` in the entry. "" when absent.
   *
   * This is the HANDLE for the request: it is what identifies the clearance to the safety
   * side, so a row without it cannot be chased without going back to the Discussion.
   */
  opId: string;
  /**
   * The safety version the merchant was cleared under — `Safe under safety version 4.1`.
   * "" when the entry does not name one.
   *
   * Worth carrying because the whole cohort exists BECAUSE the standard changed: a merchant
   * cleared under 4.1 and a merchant cleared under an older version are not the same claim.
   */
  safetyVersion: string;
  text: string;   // the entry verbatim — the receipt that goes in a ticket
}

/** An UPPER_SNAKE verdict token, if the entry carries one. "" otherwise. */
function verdictToken(text: string): string {
  // First UPPER_SNAKE token with at least one underscore, e.g. "FALSE_POSITIVE_CONFIRMED" or
  // "REJECTED_UNSAFE"; a lone "SAFE" (no underscore) is not a token.
  const m = /\b[A-Z][A-Z0-9]+(?:_[A-Z0-9]+)+\b/.exec(text);
  if (m) return m[0];
  // Prose spelling — normalise it to the token form so one column holds one vocabulary.
  return FALSE_POSITIVE_RE.test(text) ? "FALSE_POSITIVE_CONFIRMED" : "";
}

/**
 * Every safety-block clearance entry in a brand's Discussion, newest first.
 *
 * An entry that matches the clearance wording but names no verdict is STILL returned, with
 * `verdict: ""` — a request awaiting an answer is real information, and dropping it would
 * make "no clearance was ever raised" and "raised, still unanswered" read identically.
 */
export function parseSafetyClearance(items: unknown): SafetyClearance[] {
  // Not an array → []. Callers keep PiRow.safetyClearance UNDEFINED when the Discussion was
  // not read, so [] here only ever reaches a PiRow for a read Discussion.
  if (!Array.isArray(items)) return [];
  const out: SafetyClearance[] = [];
  for (const it of items) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const o = it as any;
    const text = String(o?.text ?? "");
    if (!SAFETY_CLEARANCE_RE.test(text)) continue;
    out.push({
      at:   String(o?.timestamp ?? ""),
      user: String(o?.user ?? ""),
      verdict: verdictToken(text),
      falsePositive: FALSE_POSITIVE_RE.test(text),
      // "op=csb-7c9e4826…" — the id the safety side knows this clearance by.
      opId: (/\bop=([A-Za-z0-9_-]+)/.exec(text)?.[1] ?? ""),
      // "…returned Safe under safety version 4.1." — the standard it was cleared against.
      safetyVersion: (/safety version\s*([0-9]+(?:\.[0-9]+)*)/i.exec(text)?.[1] ?? ""),
      text: text.replace(/\s+/g, " ").trim().slice(0, 300),
    });
  }
  return out.sort((a, b) => Date.parse(b.at || "0") - Date.parse(a.at || "0"));
}

// ── Rollout %, read from the Discussion ───────────────────────────────────────
//
// The merchant owns their rollout %. No list/readiness field carries it; the Discussion does,
// in three wordings (766 brands sampled 2026-10-09):
//   "Merchant pre-authorized going live (pending default percentage: 100)"   → PENDING
//   "Merchant revoked pre-authorization for going live (pending default percentage: 0|None)"
//   "Pre-publish applied (default percentage: 100)"                           → APPLIED = live
// Only APPLIED is the live rollout. A pre-authorization with no later APPLIED has not gone
// live; 100% applied is the one value at which enrichment is expected.

/** Discussion wording for a rollout event. Override: `MCP_ROLLOUT_RE`. */
// Captures the percent: "default percentage: 100" → "100", "default percentage: None" → "None".
export const ROLLOUT_RE = new RegExp(
  process.env.MCP_ROLLOUT_RE ?? "default percentage:\\s*(\\d+|none)",
  "i",
);

/** One rollout event from the Discussion — which of the three wordings, and the percent. */
export interface RolloutEvent {
  at:   string;
  kind: "applied" | "preauthorized" | "revoked";
  /** null = the portal wrote `None`. */
  percent: number | null;
  text: string;
}

/** Every rollout event in a brand's Discussion, newest first. */
export function parseRollout(items: unknown): RolloutEvent[] {
  if (!Array.isArray(items)) return [];
  const out: RolloutEvent[] = [];
  for (const it of items) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const o = it as any;
    const text = String(o?.text ?? "");
    // Not a rollout entry → skip. Kind is decided by wording, revoked checked first because a
    // revocation text also contains "pre-authorization".
    const m = ROLLOUT_RE.exec(text);
    if (!m) continue;
    const kind = /revoked/i.test(text) ? "revoked"
               : /pre-?authori[sz]ed/i.test(text) ? "preauthorized"
               : "applied";
    out.push({
      at: String(o?.timestamp ?? ""),
      kind,
      // "None" → null (the portal wrote None), never 0 — 0 is a real applied value.
      percent: /^\d+$/.test(m[1]) ? Number(m[1]) : null,
      text: text.replace(/\s+/g, " ").trim().slice(0, 200),
    });
  }
  return out.sort((a, b) => Date.parse(b.at || "0") - Date.parse(a.at || "0"));
}

/**
 * The live rollout % — the newest APPLIED event. `undefined` = Discussion not read (UNKNOWN);
 * `null` = read, nothing applied yet. Never 0 for "no record": 0 is a value the portal applies.
 */
export function rolloutPercent(r: PiRow | undefined): number | null | undefined {
  if (!r?.rollout) return undefined;
  return r.rollout.find(e => e.kind === "applied")?.percent ?? null;
}

/** One cell explaining the rollout, never blank. */
export function rolloutLabel(r: PiRow | undefined): string {
  // Never blank: unread → UNKNOWN; read, no events → "not set"; otherwise the applied %
  // plus anything pending/revoked since.
  if (!r?.rollout) return "UNKNOWN — Discussion not read";
  const day = (iso: string) => iso.slice(0, 10) || "date unknown";
  const pct = (e: RolloutEvent) => e.percent === null ? "None" : `${e.percent}%`;
  const applied = r.rollout.find(e => e.kind === "applied");
  const latest  = r.rollout[0];
  if (!latest) return "No rollout event in Discussion — not set";
  const pending = latest.kind === "preauthorized" ? `pending ${pct(latest)} (pre-authorized ${day(latest.at)})`
                : latest.kind === "revoked"       ? `pre-authorization revoked ${day(latest.at)}`
                : "";
  if (!applied) return `Not live — ${pending}, never applied`;
  const base = applied.percent === 100 ? `100% applied ${day(applied.at)} — ready for enrichment`
             : applied.percent === 0   ? `0% applied ${day(applied.at)} — not live`
             : `${pct(applied)} applied ${day(applied.at)} — partial rollout`;
  return latest === applied ? base : `${base} · since then: ${pending}`;
}

// ── Block reverted, read from the Discussion (2026-10-27, ops) ────────────────
//
// "Some merchants I moved to Blocked revert back to Merchant Testing — track it, I will
// review again and the rollout needs changing." Anchor:
//   v-youngki · 7/29/2026 — Status changed from "Merchant Testing" to "Blocked on Safety" — Unsafe
//   tests_finished_notification_processor · 10/11/2026 — Status changed from "Blocked on
//   Safety" to "Merchant Testing" (tests_finished_pass)
// The LAST block episode (`blockedStay`, the Discussion scraper's one definition) has ENDED
// and the move out was made by automation, not a person deciding it. A human unblock is a
// decision and is only counted.

/** Who changes a SHOPIFY merchant's rollout. She manages Shopify only. Env: MCP_ROLLOUT_OWNER_SHOPIFY. */
// Default is the Shopify rollout owner by name; MCP_ROLLOUT_OWNER_SHOPIFY overrides it.
export const ROLLOUT_OWNER_SHOPIFY = process.env.MCP_ROLLOUT_OWNER_SHOPIFY ?? "Nada Kamel";

/** The rollout owner cell — never a guess for a non-Shopify merchant. `platform` = `platformLabel()`. */
export function rolloutOwner(platform: string): string {
  // Only an explicit "Shopify" platform gets the owner; every other value (incl.
  // "Non-Shopify (unknown)") says the owner is UNKNOWN rather than guessing.
  return /^shopify$/i.test((platform || "").trim())
    ? `${ROLLOUT_OWNER_SHOPIFY} (Shopify)`
    : `NOT ${ROLLOUT_OWNER_SHOPIFY} (Shopify only) — ${platform || "platform unknown"}: owner UNKNOWN`;
}

// User names that read as automation: "tests_finished_notification_processor",
// "status-sync", "*_callback", "system", "bot", "*service". Anything else = a person.
const AUTOMATION_USER_RE = /processor|sync|callback|system|automation|\bbot\b|service/i;

/** The last ENDED block episode (Blocked on Safety / Merchant) — feeds `Block Reverted` (§7e). */
export interface BlockRevert {
  blockState: string; fromState: string; blockedAt: string; blockedBy: string; reason: string;
  unblockedAt: string; unblockedBy: string; unblockVia: string; toState: string;
  /** true = automation moved it out · false = a person did · null = no user stated (UNKNOWN). */
  automated: boolean | null;
}

/** The last ENDED block episode, or null (never blocked / still blocked). Not an array ⇒ null. */
export function blockRevertOf(items: unknown): BlockRevert | null {
  // Not read → null here; the CALLER keeps PiRow.blockRevert undefined for an unread
  // Discussion (that is where UNKNOWN is preserved).
  if (!Array.isArray(items)) return null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const stay = blockedStay(parseStatusChanges(items as any));
  // No block episode, or still blocked now → nothing reverted.
  if (!stay || stay.ongoing) return null;
  const by = (stay.unblockedBy || "").trim();
  return {
    blockState: stay.blockState, fromState: stay.fromState, blockedAt: stay.enteredAt,
    blockedBy: stay.blockedBy, reason: stay.reason,
    unblockedAt: stay.unblockedAt, unblockedBy: by, unblockVia: stay.unblockVia, toState: stay.toState,
    // No user named on the unblock → null (UNKNOWN), listed — never assumed to be a person.
    automated: by ? AUTOMATION_USER_RE.test(by) : null,
  };
}

/** The last stay in Bug Fixing — when, from where, by whom, via what (2026-11-12, ops). */
export interface BugFixStay {
  enteredAt: string; fromState: string; by: string; via: string; reason: string;
  /** true = automation moved it in · false = a person · null = no user stated (UNKNOWN). */
  automated: boolean | null;
  ongoing: boolean; leftAt: string; toState: string;
}

/** `stateStay` (the scraper's one rule) over Bug Fixing. Not an array ⇒ undefined (UNKNOWN). */
export function bugFixStayOf(items: unknown): BugFixStay | null | undefined {
  if (!Array.isArray(items)) return undefined;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  // stateStay with a predicate for the Bug Fixing state (norm("Bug Fixing") === "bugfixing").
  const st = stateStay(parseStatusChanges(items as any), s => norm(s) === "bugfixing");
  // Read, but the merchant never entered Bug Fixing → null.
  if (!st) return null;
  const by = (st.blockedBy || "").trim();
  return {
    enteredAt: st.enteredAt, fromState: st.fromState, by, via: st.via, reason: st.reason,
    automated: by ? AUTOMATION_USER_RE.test(by) : null,
    ongoing: st.ongoing, leftAt: st.unblockedAt, toState: st.toState,
  };
}

/** The CURRENT (ongoing) block episode — Blocked on Merchant / Safety (2026-12-09, ops). */
export interface CurrentBlock { blockState: string; fromState: string; enteredAt: string; by: string; via: string; reason: string }

/** `blockedStay` (the scraper's one rule), ongoing only. Not an array ⇒ undefined (UNKNOWN);
 *  read but not blocked now ⇒ null (no entry INTO the block found — not "no reason"). */
export function currentBlockOf(items: unknown): CurrentBlock | null | undefined {
  if (!Array.isArray(items)) return undefined;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const st = blockedStay(parseStatusChanges(items as any));
  if (!st || !st.ongoing) return null;
  return { blockState: st.blockState, fromState: st.fromState, enteredAt: st.enteredAt, by: st.blockedBy, via: st.via, reason: (st.reason || "").trim() };
}

/** The newest FALSE_POSITIVE_CONFIRMED entry for a brand, or null. */
export function lastFalsePositiveClearance(r: PiRow | undefined): SafetyClearance | null {
  // Unread (undefined) and read-clean ([]) both give null here — callers check
  // safetyClearance === undefined first when that difference matters.
  return (r?.safetyClearance ?? []).find(c => c.falsePositive) ?? null;
}

// ── Manual retriggers, read from the Discussion ───────────────────────────────
//
// The portal posts a Discussion entry when a step is retriggered by hand ("… triggered
// manually …"). That is a BETTER source than our own ledger for "has this already been
// fired?": it covers triggers made by ANYONE — a teammate clicking the portal, an ops
// escalation — not just writes this hub made, and it reaches back further than the ledger
// (which recorded nothing for onboarding steps before 2026-08-21).

/** Discussion wording for a hand-fired retrigger. Override: `MCP_MANUAL_TRIGGER_RE`. */
// Matches e.g. "Product Ingestion triggered manually by …", "Manually triggered webhook
// registration", "manual retrigger of …". Step is identified separately (stepKeyFromText).
export const MANUAL_TRIGGER_RE = new RegExp(
  process.env.MCP_MANUAL_TRIGGER_RE
    ?? "triggered manually|manually triggered|manual (?:re)?trigger|retriggered manually",
  "i",
);

export interface ManualTrigger {
  at:   string;   // ISO timestamp of the discussion entry
  user: string;   // who/what posted it
  /** The step it names, as a valid retrigger key — "" when the text does not identify one. */
  step: string;
  text: string;   // the entry verbatim — the receipt, and how the regex gets tightened
}

/** Step names as they appear in prose ("Product Ingestion") as well as in key form. */
/** The Retrigger Step tool page's keys (retrigger-plan.ts TOOL_STEP_KEYS — kept here to avoid an import cycle; a test pins
 *  the two equal). A Discussion trigger naming one of them must read as that step (2026-12-28, live: "CosmosDBOnboarding
 *  triggered manually" on Sep 30 and Dec 8 read as no step, so the Config card offered a THIRD retrigger as if never sent). */
export const DISCUSSION_TOOL_KEYS: readonly string[] = ["WebhookRegistration", "ProductIngestion", "CollectionIngestion", "CollectionEnrichment",
  "MilvusProductIndexCreation", "MilvusCollectionIndexCreation", "Enrichment", "CosmosDBOnboarding", "BrandVoiceConfig", "ClientConfig",
  "ShopPoliciesConfig", "EntryPoint", "MetadataUpdate"];
/** Every key a Discussion trigger may name, LONGEST first — so CollectionEnrichment is never read as Enrichment, nor
 *  AdvertiserClientConfig as ClientConfig. */
const DISCUSSION_KEYS: readonly string[] = [...new Set([...STEP_KEYS, ...DISCUSSION_TOOL_KEYS])].sort((a, b) => b.length - a.length);
function stepKeyFromText(text: string): string {
  // Flatten to letters only: "Product Ingestion" → "productingestion", which then matches the
  // key "productIngestion" lower-cased. The LONGEST key contained in the text wins (a shorter key that is part of a
  // longer one never shadows it).
  const flat = text.toLowerCase().replace(/[^a-z]/g, "");
  for (const key of DISCUSSION_KEYS) {
    if (flat.includes(key.toLowerCase())) return key;
  }
  return "";
}

/**
 * Every "triggered manually" entry in a brand's Discussion, newest first.
 *
 * A match whose step cannot be identified is still returned with `step: ""` — it is real
 * evidence that SOMETHING was fired on this merchant, and dropping it would hide that. The
 * caller must not let an unattributed trigger suppress a specific step, though: see
 * `missingStepRows`.
 */
export function parseManualTriggers(items: unknown): ManualTrigger[] {
  if (!Array.isArray(items)) return [];
  const out: ManualTrigger[] = [];
  for (const it of items) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const o = it as any;
    const text = String(o?.text ?? "");
    if (!MANUAL_TRIGGER_RE.test(text)) continue;
    out.push({
      at:   String(o?.timestamp ?? ""),
      user: String(o?.user ?? ""),
      step: stepKeyFromText(text),
      text: text.replace(/\s+/g, " ").trim().slice(0, 300),
    });
  }
  return out.sort((a, b) => Date.parse(b.at || "0") - Date.parse(a.at || "0"));
}

/**
 * A Discussion "Validation tests triggered manually" entry: it STARTS A TEST, it fixes nothing
 * (2026-12-12, ops review of the retest list). The portal logs it a second after the run's own
 * "Tests finished", so read as a fix it made every such failing test look OLDER than its "fix"
 * and the retest list said RE-RUN instead of FIX TEST. Kept in `manualTriggers` (it is real
 * evidence of activity); only the "last fix" reading skips it.
 */
export const TEST_RUN_TRIGGER_RE = /\bvalidation tests?\b/i;
export function isTestRunTrigger(m: Pick<ManualTrigger, "step" | "text">): boolean {
  return !m.step && TEST_RUN_TRIGGER_RE.test(m.text || "");
}

/** The newest manual trigger for one step ("" step = any), or null. */
// stepKey "" = any step. An unread Discussion gives null, same as "never triggered" —
// the retrigger guardrail (§2c) checks discussionRead separately (history_unknown).
export function lastManualTrigger(r: PiRow | undefined, stepKey = ""): ManualTrigger | null {
  const list = (r?.manualTriggers ?? []).filter(m => !stepKey || m.step === stepKey);
  return list[0] ?? null;
}

/**
 * Normalize a Discussion items array into a chronological (oldest-first) timeline
 * of events — used to trace what led to a test FAILURE. Capped to the most recent
 * `limit` events to keep the export sheet manageable.
 */
export function extractTimeline(items: unknown, limit = 60): TimelineEntry[] {
  if (!Array.isArray(items)) return [];
  // The input is newest-first, so slice(0, limit) keeps the NEWEST `limit` events; reversed below.
  const out: TimelineEntry[] = items.slice(0, limit).map(it => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const o = it as any;
    return {
      timestamp: String(o?.timestamp ?? ""),
      user:      String(o?.user ?? ""),
      type:      String(o?.type ?? ""),
      text:      String(o?.text ?? ""),
    };
  });
  return out.reverse();   // oldest-first
}

// ── Ownership: client-blocked + merchant-side ingestion rules (§1, §2) ──────────
// Who is billed for an ingestion failure. isClientBlocked (re-OAuth) ∪ merchantIngestBlocker
// (MERCHANT_INGEST_RULES) = isMerchantBlocked, the export's out-of-scope gate.
/**
 * Signature of a ProductIngestion failure that ONLY the merchant (client) can resolve
 * by re-authorizing (re-OAuth) their store — we cannot fix it from our side. Currently
 * the WooCommerce case ("WooCommerce credentials not found for advertiser <adID>"):
 * the stored OAuth credential is gone, so the catalog can never ingest until the
 * merchant reconnects. Override the pattern with MCP_CLIENT_BLOCKED_RE if the taxonomy
 * grows (e.g. a Shopify equivalent).
 */
// Matches "WooCommerce credentials not found for advertiser example-store.com" → client-blocked.
const CLIENT_BLOCKED_RE = new RegExp(
  process.env.MCP_CLIENT_BLOCKED_RE || "woocommerce credentials not found",
  "i",
);

/**
 * True when a brand is CLIENT-BLOCKED: its ProductIngestion failed with a credential
 * error only the merchant can fix (see CLIENT_BLOCKED_RE). Enrichment/Product Index can
 * never proceed without a re-OAuth, so these are NOT an actionable problem on our side —
 * callers exclude them from the missing/failed problem set and track them separately.
 * Reversible: once the client re-oauths and ingestion succeeds, the row stops matching.
 */
export function isClientBlocked(r: PiRow | undefined): boolean {
  // No PiRow → false (not indexed is its own bucket, never "client-blocked").
  if (!r) return false;
  // Any failed step whose name mentions "ingest" (ProductIngestion / CollectionIngestion).
  const ing = (r.failedSteps ?? []).find(s => /ingest/i.test(s.stepName));
  if (ing?.errorMessage && CLIENT_BLOCKED_RE.test(ing.errorMessage)) return true;
  // "Not reached" carries the upstream ProductIngestion reason in errorDetails when blocked.
  if (r.verdict === "not_reached" && /blocked/i.test(r.statusLabel) && CLIENT_BLOCKED_RE.test(r.errorDetails)) return true;
  return false;
}

/**
 * The blocker text behind `isClientBlocked` — the failed ingestion step's own error,
 * verbatim. "" when the merchant is NOT client-blocked, so it doubles as the test.
 * A blocked merchant never renders blank: with no error text it falls back to the
 * pattern's own wording rather than reading like "no cause".
 */
export function clientBlockedReason(r: PiRow | undefined): string {
  if (!isClientBlocked(r)) return "";
  const ing = (r!.failedSteps ?? []).find(s => /ingest/i.test(s.stepName));
  return (ing?.errorMessage || r!.errorDetails || "WooCommerce credentials not found")
    .replace(/\s+/g, " ").trim();
}

// ── Merchant-side ingestion blockers (the storefront, not our pipeline) ───────
//
// A second, WIDER family than CLIENT_BLOCKED_RE. That one is scoped to the single
// credential error ("WooCommerce credentials not found"); these are every other way a
// merchant's own storefront stops the WooCommerce ingest, all of which need the MERCHANT
// to act and none of which an engineer here can fix:
//
//   productIngestion: Storefront for 'x.ir' returned a non-JSON payload (HTTP 200,
//   content-type: none) … Payload starts: <!DOCTYPE html> … <title>Account Suspended</title>
//
//   productIngestion: Storefront request for 'y.online' was blocked by Cloudflare bot
//   protection (HTTP 403, reason: cf-mitigated=challenge, cf-ray: …). The request did not
//   reach WooCommerce, so merchant API credentials are not implicated; the merchant must
//   allowlist our egress.
//
// ⚠ SCOPED TO THE INGESTION STEPS AND TO THESE SIGNATURES. A `Shopify 502`, a timeout, a
// 429 or a VectorIndex failure on the same step is OURS and must never land here — hiding those
// would bury the blockers we can actually fix. Anything unmatched stays unmatched.

/** Machine kind of a merchant-side blocker — one per MERCHANT_INGEST_RULES entry. */
export type MerchantIngestKind =
  | "account_suspended" | "shop_unavailable" | "bot_protection" | "credentials" | "shopify_reauth" | "rest_route"
  | "maintenance" | "dns" | "tls" | "refused" | "forbidden" | "store_gone" | "auth"
  | "origin_error" | "rate_limited" | "unreachable" | "no_products" | "non_json";

/** One row of the merchant-side rule table: kind, matcher, human label, the merchant's
 *  action, and whether the wording actually names a cause (`determined`). */
interface MerchantIngestRule {
  kind: MerchantIngestKind;
  re: RegExp;
  label: string;
  action: string;
  /** false when the message itself declines to name a cause — reported, never guessed. */
  determined: boolean;
  /**
   * A veto: the rule does NOT match when this also matches. Written for `no_products`,
   * whose wording ("processed 0") can ride along with one of OUR failures — an OOM that
   * ingested nothing is not a merchant with an empty catalogue, and filing it merchant-side
   * would carve the merchant out for a bug we can fix.
   */
  unless?: RegExp;
}

/**
 * The first merchant-side rule this text matches — order is specificity, and a rule's
 * `unless` veto is applied here so every call site (both `merchantIngestBlocker` reads and
 * `classifyIngestError`) applies the same one. Pass text that has been through
 * `scannable()`.
 */
function matchMerchantIngestRule(scan: string): MerchantIngestRule | undefined {
  // Array order = priority: the first rule whose regex matches and whose veto does not wins.
  return MERCHANT_INGEST_RULES.find(x => x.re.test(scan) && !(x.unless && x.unless.test(scan)));
}

/**
 * OURS — signatures on an ingestion step that are NOT the merchant's problem.
 *
 * They read like an ingest failure but every one is a platform/service failure on our side:
 * our capacity, our throttle budget, our deserializer. Mailing a merchant about any of them
 * is wrong, and — now that a merchant-side verdict EXCLUDES the merchant from every sheet —
 * filing one as theirs would hide a bug we can fix.
 *
 *   OutOfMemoryException                         our service           → OURS
 *   "JSON value could not be converted to <T>"   our deserializer      → OURS, a real bug:
 *                                                the payload is valid, our model is not
 *   no available index resources / exhausted regions / VectorIndex          → index infra
 *
 * ⚠ This list does NOT veto a merchant-side verdict, and it deliberately never could:
 * NONE of these wordings matches any rule below, so a purely-ours step already yields no
 * verdict and the merchant stays in scope. What it does is report the MIXED case — a step
 * carrying a merchant-side cause AND one of ours (a WooCommerce 404 whose index step also
 * reads "no available index resources"). The merchant-side cause genuinely blocks the
 * ingest, so it still decides; the ours-signature rides along on the row as `oursAlso` so
 * the platform failure is not lost when the merchant leaves the work sheets.
 */
/**
 * ⚠ WHOSE SERVER ANSWERED? — the discriminator a 5xx or a 429 turns on.
 *
 * "Failed to fetch products from WooCommerce API: Request failed with status code
 * InternalServerError" is the MERCHANT'S OWN SERVER answering us with a 500. WooCommerce is
 * self-hosted: that origin is theirs, and only they can bring it back. The same 429 is their
 * host or security plugin rate-limiting us, and only they can raise it.
 *
 * A **Shopify** 502 or 429 is NOT the same thing and stays OURS: Shopify is a platform the
 * merchant does not run and cannot fix, so it is a retrigger on our side.
 *
 * Corrected 2026-09-01 — the first cut read every 5xx/429 as "transient platform, retrigger"
 * by carrying a rule written for Shopify over onto the merchant's own origin, and so left
 * four merchants (ekwear-com-au · jaypeedent-com · registeredoffice-agency ·
 * verdoranaturals-com) on every work sheet for a failure no engineer here can clear.
 */
// Matches "Failed to fetch products from WooCommerce API: …" and "Storefront for 'x' …" /
// "Storefront request for 'x' …" — i.e. the answer came from the MERCHANT's own origin.
// A Shopify error text never matches, so a Shopify 5xx/429 stays OURS.
const MERCHANT_ORIGIN_RE = /woocommerce api|storefront (?:for|request)/i;

/**
 * The .NET client writes the HttpStatusCode ENUM NAME, not the number — "status code
 * ServiceUnavailable", "status code LoopDetected". Chasing those one at a time cost three
 * separate misses (ServiceUnavailable · Gone · LoopDetected, each reported live as an
 * unclassified merchant), so the whole 5xx CLASS is matched instead of individual spellings.
 *
 * ⚠ 5xx ONLY. A 5xx is the merchant's server failing — unambiguously theirs. A **4xx** is
 * their server passing judgement on the REQUEST, which may well be ours (a 400 BadRequest
 * is the live example), so 4xx codes are matched one at a time by the rules that know what
 * they mean — 401 auth · 403 forbidden · 404 rest_route · 410 store_gone · 429 rate_limited
 * — and anything else 4xx falls to REVIEW for a human rather than being assumed.
 */
// Lower-cased .NET HttpStatusCode enum names for every 5xx, joined into a regex alternation
// used by the `origin_error` rule ("status code ServiceUnavailable" → match).
const HTTP_5XX_NAMES = [
  "internalservererror", "notimplemented", "badgateway", "serviceunavailable",
  "gatewaytimeout", "httpversionnotsupported", "variantalsonegotiates",
  "insufficientstorage", "loopdetected", "notextended", "networkauthenticationrequired",
].join("|");

/**
 * The unambiguous ours-signatures — failures inside OUR process, where no server of the
 * merchant's ever answered. The 5xx/429 cases are NOT here: those depend on who responded,
 * so they live in `oursSignatures` behind the MERCHANT_ORIGIN_RE gate.
 */
// Examples → OURS (merchant stays on every work sheet): "System.OutOfMemoryException" ·
// "no available index resources in region …" · "VectorIndex collection create failed" ·
// "The JSON value could not be converted to System.Decimal". Also used as the `unless`
// veto on `no_products`, and by classifyIngestError's Ours branch.
export const OURS_INGEST_RE =
  /outofmemory|no available index resources|no index resource with sufficient capacity|exhausted regions|vectorindex|failed to determine indexer state|json value could not be converted|no regional endpoints configured|analytics token service configuration is invalid/i;

/**
 * Every ours-signature present in a message, for the `oursAlso` note.
 *
 * The 5xx and 429 entries are gated on the response NOT having come from the merchant's own
 * storefront — see MERCHANT_ORIGIN_RE. Without that gate a WooCommerce origin 500 would be
 * labelled ours on the very row that correctly files it as the merchant's.
 */
function oursSignatures(text: string): string {
  // true when the text came from the merchant's own origin (WooCommerce API / Storefront for …).
  const fromMerchant = MERCHANT_ORIGIN_RE.test(text);
  const hits = new Set<string>();
  // [label, regex, merchantOwned]: merchantOwned rows (429 / 5xx) are only "ours" when the
  // answer did NOT come from the merchant's origin. Example: "Shopify StoreFront API error:
  // 502 Bad Gateway" → "platform 5xx" (ours); "Failed to fetch products from WooCommerce API:
  // … status code InternalServerError" → skipped here (the merchant's server — origin_error).
  for (const [label, re, merchantOwned] of [
    ["throttled (429)",            /too\s*many\s*requests|\b429\b/i, true],
    // Spaced AND unspaced: the portal writes "502 Bad Gateway" and the .NET client writes
    // "status code InternalServerError". Missing the spaced form sent a Shopify 502 to
    // REVIEW, which is not unknown at all — it is ours.
    ["platform 5xx",               /\b(?:500|502|503|504)\b|internal ?server ?error|bad ?gateway|service ?unavailable|gateway ?timeout/i, true],
    ["OutOfMemoryException",       /outofmemory/i, false],
    ["our deserializer",           /json value could not be converted/i, false],
    ["index capacity exhausted",   /no available index resources|no index resource with sufficient capacity|exhausted regions/i, false],
    // 2026-12-24 (live, part 1): three different VectorIndex failures all read "index capacity exhausted" because the row
    // matched the bare word "vectorindex". Each now has its own label; the bare word is the fallback after the loop.
    ["VectorIndex storage validation failed", /failed to validate storage resources/i, false],
    ["enrichment blob missing",    /blob\b[^|]{0,300}does not exist in container/i, false],
    ["regional search config missing", /no regional search clients|vectorindex collection names configured/i, false],
    // 2026-12-24 (ops: "No regional endpoints is ours, assign to Rayhan"): 86 Merchant Testing merchants on Trigger Indexer
    // From Enrichment — "No regional endpoints configured for version '1-0' of advertiser x, index type Collections|Products".
    ["regional endpoints missing", /no regional endpoints configured/i, false],
    // 2026-12-24 (ops "go"): "Token for shop x is temporarily unavailable: Analytics token service configuration is invalid" — our token service.
    ["Analytics token service config invalid", /analytics token service configuration is invalid/i, false],
    // 2026-12-19 (live, All Processing / MT): 236 merchants, ONE shared shard ("shard-products-v1-e7bcfcdb"), the
    // same text on Shard Index Creation and on Metadata Update; a Metadata Update retrigger did not clear it (26 sent).
    // It names OUR index shard — never the merchant's — so it is ours, not an "unclassified" retrigger candidate.
    ["index shard state unreadable", /failed to determine indexer state/i, false],
  ] as Array<[string, RegExp, boolean]>) {
    if (merchantOwned && fromMerchant) continue;   // their server answered — not ours
    if (re.test(text)) hits.add(label);
  }
  // Ours by OURS_INGEST_RE's "vectorindex", but none of the named VectorIndex failures above.
  if (!hits.size && /vectorindex/i.test(text)) hits.add("VectorIndex request failed");
  return [...hits].join(" · ");
}

/**
 * Order matters: the most specific signature wins. `non_json` is LAST on purpose — a
 * suspended account and a maintenance page both arrive AS a non-JSON payload, and the
 * generic wording would otherwise mask the specific cause the payload preview reveals.
 *
 * TWO producers, both matched: the storefront-probe messages ("Storefront for 'x' returned
 * a non-JSON payload …") and the .NET WooCommerce client's own exception text ("Failed to
 * fetch products from WooCommerce API: Request failed with status code NotFound",
 * "No such host is known. (host:443)").
 */
// ── THE MERCHANT-SIDE RULE TABLE (§1 / §2) ──
// A match on an INGESTION step's error ⇒ verdict MERCHANT ⇒ isMerchantBlocked ⇒ the merchant
// leaves every work sheet and appears only on Merchant-Side Ingestion + Summary. No match ⇒
// undefined (stays in scope; classifyIngestError then decides JSON / Ours / REVIEW).
// One example per rule is given above each entry; the array order is the priority order.
const MERCHANT_INGEST_RULES: MerchantIngestRule[] = [
  // account_suspended — e.g. "…Payload starts: <title>Account Suspended</title>" or
  // "This site suspended" → MERCHANT (determined; storefront-existence ⇒ probe-worthy, §7d).
  { kind: "account_suspended", re: /account (?:has been |is )?suspended|site suspended|suspended account/i,
    label: "Hosting account suspended",
    action: "Host has suspended the merchant account — the merchant must settle it with their host and bring the site back up",
    determined: true },
  // Shopify Admin API "402 PaymentRequired: {"errors":"Unavailable Shop"}" (2026-12-03, ops) —
  // Shopify's answer for a shop that is frozen, unpaid or closed. A 4xx matched on its own
  // wording (§1: 4xx one rule at a time); it claims the shop is not there, so it may be probed.
  { kind: "shop_unavailable", re: /unavailable shop|\b402\b[^|]{0,40}payment ?required|paymentrequired/i,
    label: "Shopify shop unavailable (402)",
    action: "Shopify reports the shop as unavailable (frozen, unpaid or closed) — the merchant must reactivate the store; confirm in a browser before Store Unavailable",
    determined: true },
  // bot_protection — e.g. "…blocked by Cloudflare bot protection (HTTP 403, cf-mitigated=
  // challenge)", "Just a moment…", "Imperva" → MERCHANT (must allowlist our egress). Placed
  // BEFORE `forbidden` so a CDN 403 is filed as a WAF, not a bare refusal. NOT probed (§7A).
  { kind: "bot_protection", re: /cloudflare|cf-mitigated|cf-ray|bot protection|bot management|captcha|just a moment|akamai|imperva|incapsula|sucuri|perimeterx|datadome|allowlist our egress/i,
    label: "Bot / CDN protection blocked the request",
    action: "The request never reached WooCommerce — the merchant must allowlist our egress in their CDN/WAF",
    determined: true },
  // credentials — e.g. "WooCommerce credentials not found for advertiser example-store.com"
  // → MERCHANT (re-OAuth; also the isClientBlocked case).
  // shopify_reauth (2026-12-10, ops) — "Refresh token expired or revoked for shop sample-store.example.
  // Merchant must re-authenticate." on Product Ingestion / Shop Policies (anchor bd5044, Blocked on
  // Merchant). Webhook-only until now (§1); ops confirmed it on the ingestion steps. The app lost
  // its grant; the shop is usually UP, so it is never probed (not a storefront-existence kind).
  { kind: "shopify_reauth", re: /refresh token (?:has )?(?:expired|been revoked|was revoked|revoked)|must re-?authenticate/i,
    label: "Shopify app token expired or revoked",
    action: "The merchant must re-authenticate (reconnect the app) — Blocked on Merchant, not Store Unavailable",
    determined: true },
  { kind: "credentials", re: /credentials not found/i,
    label: "WooCommerce credentials not found",
    action: "The merchant must re-authorize (re-OAuth) the store — also on the Client Blocked (Re-OAuth) sheet",
    determined: true },
  // "Request failed with status code NotFound" from the WooCommerce client is the WC REST
  // endpoint answering 404 — the API is not exposed (plugin inactive, permalinks unset), or
  // the storefront URL on record is wrong. Both are the merchant's to fix.
  // rest_route — e.g. "rest_no_route", "No route was found matching the URL",
  // "Failed to fetch products from WooCommerce API: Request failed with status code NotFound"
  // → MERCHANT (404 from the WC client).
  { kind: "rest_route", re: /rest[_ ]no[_ ]route|no route was found|missing rest route|rest route|rest api (?:is )?(?:disabled|not enabled|unavailable)|status code notfound/i,
    label: "WooCommerce REST API not found (404)",
    action: "The WC REST API did not answer — the merchant must expose it (plugin active, permalinks set) or correct the storefront URL on record",
    determined: true },
  // maintenance — e.g. "Site is under maintenance", "Coming soon" in the portal SENTENCE.
  // (An echoed HTML body only contributes its <title> — see scannable — so a stock theme
  // footer saying "coming soon" cannot trigger this.)
  { kind: "maintenance", re: /maintenance mode|under maintenance|scheduled maintenance|under construction|coming soon/i,
    label: "Storefront in maintenance mode",
    action: "The merchant must take the store out of maintenance mode",
    determined: true },
  // "No such host is known." = NXDOMAIN. "The requested name is valid, but no data of the
  // requested type was found." = the name exists but carries no A/AAAA record. Both DNS.
  // dns — e.g. "No such host is known. (example-store.com:443)", "getaddrinfo ENOTFOUND".
  { kind: "dns", re: /enotfound|nxdomain|getaddrinfo|dns (?:lookup |resolution )?fail|could not resolve|name not resolved|no such host is known|requested name is valid, but no data of the requested type/i,
    label: "Domain does not resolve",
    action: "The domain does not resolve — the merchant must fix their DNS",
    determined: true },
  // HTTP 525 is Cloudflare's own code for "SSL handshake with the ORIGIN failed" — the
  // merchant's origin certificate, not ours.
  // tls — e.g. "The SSL connection could not be established", "certificate has expired",
  // "status code 525". Checked before `store_gone`/`origin_error`, so a 525 stays tls (§1).
  { kind: "tls", re: /certificate|ssl (?:error|handshake)|ssl connection could not be established|tls handshake|self.signed|cert_|err_cert|status code 525/i,
    label: "TLS / certificate failure",
    action: "The TLS connection to the storefront failed (invalid, expired or mis-served certificate) — the merchant must fix it",
    determined: true },

  // The TCP connection itself was refused — nothing listening, or a firewall dropped us.
  // refused — e.g. "No connection could be made because the target machine actively refused it".
  { kind: "refused", re: /actively refused it|connection refused|econnrefused|connection was forcibly closed/i,
    label: "Storefront refused the connection",
    action: "Nothing accepted our connection on that host and port — the merchant must confirm the store is up and that their firewall accepts our requests",
    determined: true },

  // A bare 403 with no CDN marker (bot_protection above catches Cloudflare / Akamai / …):
  // the store or its WAF is refusing us outright.
  // "Status: Forbidden" is the content-fetch producer's spelling of the same enum name
  // (2026-09-11). Without it the verdict came from the echoed page's markup, not the portal.
  // forbidden — e.g. "Content fetch failed for store https://example.invalid (page 1).
  // Status: Forbidden." or a bare "403" → MERCHANT. Note `\b403\b` is NOT origin-gated: any
  // 403 on an ingestion step that bot_protection did not claim lands here.
  { kind: "forbidden", re: /status(?: code)?:?\s*forbidden|\b403\b/i,
    label: "Storefront refused the request (403)",
    action: "The store or its WAF / security plugin is blocking us — the merchant must allow our requests",
    determined: true },
  // HTTP 410 Gone: the endpoint is not merely missing, the server says it has been removed.
  // "Content fetch failed for store … (page 1). Status: NotFound" — the storefront's own page
  // answered 404. The colon form only; "status code NotFound" from the WC client is rest_route.
  // store_gone — e.g. "Status: NotFound", "status code Gone", "410", "store not found".
  // Note `\b404\b` / `\b410\b` are not origin-gated either (any 404 on an ingestion step).
  { kind: "store_gone", re: /\b404\b|\b410\b|status code gone|status:\s*(?:notfound|gone)|store not found|shop not found|storefront not found|does not exist/i,
    label: "Storefront not found",
    action: "Store is gone or moved — the merchant must confirm the storefront URL is live",
    determined: true },
  // auth — e.g. "woocommerce_rest_authentication_error", "Invalid consumer key", "401
  // Unauthorized" → MERCHANT. Its label says "WooCommerce" but `\b401\b|unauthori[sz]` also
  // matches a Shopify StoreFront 401 text (see the reviewer note in the final report).
  { kind: "auth", re: /woocommerce_rest_(?:authentication|cannot)|invalid (?:consumer )?(?:key|secret)|consumer key|\b401\b|unauthori[sz]/i,
    label: "WooCommerce API auth rejected",
    action: "The store rejected our API key — the merchant must reconnect / re-issue credentials",
    determined: true },
  // The merchant's OWN origin answered with a 5xx. Gated on the storefront marker so a
  // Shopify 502 — a platform the merchant cannot fix — never lands here.
  // The merchant's own origin returned a 5xx — the whole class, by number OR by .NET enum
  // name (see HTTP_5XX_NAMES), plus the portal probe's spaced phrasings.
  // origin_error — e.g. "Failed to fetch products from WooCommerce API: Request failed with
  // status code ServiceUnavailable" or "Storefront for 'example-store.com' … 502 bad gateway"
  // → MERCHANT. Requires the origin marker first; "Shopify … 502" never matches (stays OURS).
  { kind: "origin_error", re: new RegExp(
      `(?:woocommerce api|storefront (?:for|request))[^|]*?(?:status code (?:5\\d\\d|${HTTP_5XX_NAMES})` +
      `|internal server error|bad gateway|service unavailable|gateway timeout|loop detected)`, "i"),
    label: "Storefront returned a server error (5xx)",
    action: "The merchant's own server is erroring — they must check their host and error logs and bring the WooCommerce API back",
    determined: true },

  // The merchant's own host or security plugin is rate-limiting US. Same gate: a Shopify
  // 429 is our own throttle budget and stays ours.
  // rate_limited — e.g. "WooCommerce API: … status code 429" / "Storefront request … Too Many
  // Requests" → MERCHANT; a Shopify 429 has no origin marker and stays OURS.
  { kind: "rate_limited", re: /(?:woocommerce api|storefront (?:for|request))[^|]*?(?:too\s*many\s*requests|status code 429|rate limit)/i,
    label: "Storefront rate-limited our requests (429)",
    action: "The merchant's host or security plugin is throttling us — they must raise the limit or allowlist our egress",
    determined: true },

  // The merchant's own origin never answered, or dropped the answer half-way (2026-12-16, ops: "that is a
  // blocker by merchant message"). Same origin gate: a Shopify API timeout is not the merchant's.
  // unreachable — e.g. "Failed to fetch products from WooCommerce API: A connection attempt failed because the
  // connected party did not properly respond after a period of time, or established connection failed because
  // connected host has failed to respond." · "Failed to fetch categories from WooCommerce API for 'x': A
  // connection attempt failed …" · "Failed to fetch products from WooCommerce API: Error while copying content
  // to a stream." → MERCHANT. A WooCommerce 400 BadRequest / 406 NotAcceptable is NOT here (no rule yet).
  { kind: "unreachable", re: /(?:woocommerce api|storefront (?:for|request))[^|]*?(?:did not properly respond|has failed to respond|connection attempt failed|timed out|error while copying content to a stream|unable to read data from the transport connection|connection reset|connection (?:was )?closed)/i,
    label: "Storefront did not respond (connection timed out or dropped)",
    action: "The merchant's server did not answer our WooCommerce API request, or cut it off — they must check their host, firewall or security plugin and confirm the WooCommerce API is reachable",
    determined: true },

  // ── The store ANSWERED, and the catalogue came back empty ────────────────────
  // "Product Ingestion: No products were uploaded for advertiser sample-store.example
  //  (processed 0). Verify the store has ACTIVE products published to the sales channel
  //  used by the app, and that the Storefront and Admin API credentials grant access to
  //  them." — new on the Onboarding tab, 2026-09-21 (Shopify).
  //
  // ⚠ It is a DIFFERENT class from every rule above. Those all mean "we never read the
  // store" (suspended · WAF · DNS · TLS · 4xx · 5xx); this one means we read it and it
  // returned zero products. Until this rule existed the wording matched nothing, so the
  // merchant fell to REVIEW and the Onboarding tab's real blocker showed up on the sheets
  // as an unclassified error beside a wall of Skipped steps — the ingestion failure is
  // exactly WHY the rest of the pipeline (Collection · Enrichment · Entry Point · Metadata)
  // reads Skipped, and why such a merchant never leaves Processing or upgrades to BA.
  //
  // determined:false — the portal names TWO causes and chooses neither: no ACTIVE product
  // published to the app's sales channel, or credentials that do not reach them. Both are
  // the merchant's to do, so the merchant owns the row; but the credential branch is also
  // how an app-scope regression OF OURS would read, and that hint is carried on the row
  // (see `oursAlso`) rather than assumed away.
  // no_products — e.g. "No products were uploaded for advertiser sample-store.example
  // (processed 0)" → MERCHANT, UNDETERMINED; vetoed (no match) when OURS_INGEST_RE also matches,
  // e.g. "processed 0 … OutOfMemoryException" stays OURS.
  { kind: "no_products",
    re: /no products were (?:uploaded|ingested|imported|found|returned)|\bprocessed 0\b|\b0 products\b/i,
    // Our own failure can also end with nothing ingested. OURS_INGEST_RE wins there and the
    // merchant stays on every work sheet.
    unless: OURS_INGEST_RE,
    label: "No products ingested — the store returned an empty catalogue (processed 0) — CAUSE UNDETERMINED",
    action: "The storefront answered but produced zero products. The merchant must publish ACTIVE products to the sales channel the app uses, and confirm the Storefront/Admin API credentials reach them — check our app's scopes before mailing them, the portal does not say which of the two it is",
    determined: false },

  // The PORTAL'S OWN storefront diagnosis — "returned a non-JSON payload (HTTP 200,
  // content-type: none)", a verdict with HTTP evidence attached. That is a statement about
  // the merchant's storefront and stays merchant-side.
  //
  // ⚠ The .NET PARSER EXCEPTIONS that used to be matched here ("does not contain any JSON
  // tokens", "expected the input to start with a valid JSON token", "unexpected token") have
  // MOVED OUT to the JSON — Review bucket (see JSON_ERROR_RE). A parser trace is not a
  // storefront verdict: it does not say whether the body was the merchant's error page or
  // our model reading a valid payload wrongly, so filing it as the merchant's excluded
  // merchants off a guess.
  // non_json — e.g. "Storefront for 'example-store.com' returned a non-JSON payload (HTTP 200,
  // content-type: none)" → MERCHANT, UNDETERMINED. LAST so any specific cause in the payload
  // preview (<title>Account Suspended</title>) wins first.
  { kind: "non_json", re: /non-?json payload|returned a non-?json/i,
    label: "Storefront returned a non-JSON payload — CAUSE UNDETERMINED",
    action: "The storefront answered with a page, not the API. The portal names no cause (maintenance page, redirect, missing REST route or origin error) — the merchant must make the WC REST API answer",
    determined: false },
];

/** The merchant-side verdict for one merchant, as merchantIngestBlocker returns it — what
 *  the Merchant-Side Ingestion sheet prints per row. */
export interface MerchantIngestBlocker {
  kind:       MerchantIngestKind;
  label:      string;
  action:     string;
  determined: boolean;
  /** Every ingestion step carrying this family of error, in payload order. */
  steps:      string[];
  /** The headline step's error text, verbatim (whitespace collapsed). */
  reason:     string;
  /** Every matching step, one "<step>: <error>" line each — verbatim. */
  allReasons: string;
  /** Storefront host the portal named ("" when the message does not carry one). */
  host:       string;
  /** HTTP code / content-type / cf-ray / reason, as the message reported them. */
  evidence:   string;
  /**
   * Ours-signatures found in the SAME text ("" when none) — e.g. a WooCommerce 404 on a
   * merchant whose index step also reads "no available index resources". The merchant-side
   * cause still decides (it blocks the ingest), but this merchant is now excluded from every
   * work sheet, so the platform failure is carried here rather than lost with them.
   */
  oursAlso:   string;
}

// Which failed steps count as "ingestion": ProductIngestion, CollectionIngestion, …
const ING_STEP_RE = /ingest/i;

/**
 * ⚠ The portal's non-JSON message ENUMERATES the causes it could not distinguish:
 *
 *   "The cause is undetermined: it may be a maintenance page, redirect, missing REST
 *    route or origin error. Payload starts: <!DOCTYPE html> …"
 *
 * Matching rules against that sentence reads "missing REST route" as a FINDING and files
 * the merchant under a cause the portal explicitly declined to name. The sentence is cut
 * out before classification — the payload preview after it is kept, because a
 * "<title>Account Suspended</title>" in there IS evidence.
 */
// Removes "The cause is undetermined: … " up to (not including) "Payload starts:" or the end.
const UNDETERMINED_ENUM_RE = /the cause is undetermined:.*?(?=payload starts:|$)/is;

// Collapse every whitespace run to one space and trim; null-safe.
const collapseWs = (s: string): string => (s || "").replace(/\s+/g, " ").trim();

/**
 * How much of an ECHOED response body is stored. The portal appends the storefront's whole
 * reply to an error — "Content fetch failed for store https://example.invalid (page 1). Status: Forbidden.
 * Response: <!DOCTYPE html> …" — and a WordPress 403 page is ~75,000 chars (2026-09-11, 12
 * Processing merchants). Kept whole, it was copied into ~20 export columns and crashed the
 * xlsx writer, gave every merchant its own Error Catalog row, and let the VERDICT depend on
 * how much of the page survived each cut.
 */
export const ECHO_PREVIEW_CHARS = 600;

// Where the portal's own sentence ends and the echoed body begins: "Response:" or
// "Payload starts:" (case-insensitive).
const ECHO_MARKER_RE = /\s*\b(Response|Payload starts):\s*/i;
/** The words a cut carries. Its presence is also how an already-bounded message is recognised. */
const ECHO_CUT_NOTE    = "…[echoed response cut at source";
const ECHO_CUT_NOTE_RE = /…\[echoed response cut at source — /;

/**
 * Split an error into the portal's own sentence (head) and the reply it echoed (body).
 * `title` is the page's <title> — read from the markup, or from a boundErrorText note when the
 * tag itself was past the cut.
 */
export function splitEchoedResponse(text: string): { head: string; marker: string; body: string; title: string } {
  // No marker → the whole text is the head.
  const t = collapseWs(text);
  const m = ECHO_MARKER_RE.exec(t);
  if (!m) return { head: t, marker: "", body: "", title: "" };
  const body  = t.slice(m.index + m[0].length);
  // Title from a real <title> tag, else from a previous boundErrorText note ('page <title>: "…"').
  const title = (/<title[^>]*>([^<]{0,200})<\/title>/i.exec(body) ?? /page <title>: "([^"]{0,200})"/.exec(body) ?? [])[1] ?? "";
  return { head: t.slice(0, m.index), marker: m[1], body, title: collapseWs(title) };
}

/**
 * An error message as it is STORED — applied where portal error text enters a PiRow
 * (analyzeSteps · classify), so every sheet, both surfaces and the SSE stream read the same
 * copy. The head is kept verbatim; an echoed body past ECHO_PREVIEW_CHARS is cut, and the cut
 * says so in words with the original length and the page's <title>. Idempotent.
 */
export function boundErrorText(text: string): string {
  // Example: "Content fetch failed … Status: Forbidden. Response: <!DOCTYPE html>… (75k chars)"
  // → head + first 600 chars of body + "…[echoed response cut at source — 75,000 chars;
  // page <title>: "403 Forbidden"]". Short or already-cut text is returned unchanged.
  const t = collapseWs(text);
  const { head, marker, body, title } = splitEchoedResponse(t);
  if (!marker || body.length <= ECHO_PREVIEW_CHARS || ECHO_CUT_NOTE_RE.test(body)) return t;   // already bounded
  return `${head} ${marker}: ${body.slice(0, ECHO_PREVIEW_CHARS)} ${ECHO_CUT_NOTE} — ` +
         `${body.length.toLocaleString("en-US")} chars${title ? `; page <title>: "${title}"` : ""}]`;
}

/**
 * The text the RULES see; the verbatim message is what the sheet still shows.
 *
 * An echoed HTML page contributes its <title> and nothing else. Its markup, scripts and footer
 * are not the portal's verdict — a stylesheet on cdnjs.cloudflare.com or a "coming soon" footer
 * would otherwise file bot_protection / maintenance — and reading them made one error classify
 * differently depending on how much page survived a cut (Domain Rule 7: text never outvotes
 * structure). A JSON body is kept whole: it is the server's own message ("Invalid signature").
 */
const scannable = (text: string): string => {
  // 1) drop the portal's "cause is undetermined: maintenance page, redirect, missing REST
  // route…" enumeration; 2) replace an HTML body with just its <title> (or "<page>").
  const t = text.replace(UNDETERMINED_ENUM_RE, " ");
  const { head, marker, body, title } = splitEchoedResponse(t);
  // No echo, or a non-HTML body (e.g. JSON) → scan the whole text.
  if (!marker || !body.startsWith("<")) return t;
  return `${head} ${marker}: ${title ? `<title>${title}</title>` : "<page>"}`;
};

/** Pull the portal's own receipt out of the message — never inferred, only quoted. */
// Example: "(HTTP 403, reason: cf-mitigated=challenge, cf-ray: 8abc…)" →
// "HTTP 403 · reason: cf-mitigated=challenge · cf-ray: 8abc…".
function ingestEvidence(text: string): string {
  const bits: string[] = [];
  const http = /\(?HTTP (\d{3})/i.exec(text);
  if (http) bits.push(`HTTP ${http[1]}`);
  const ct = /content-type:\s*([^,)]+)/i.exec(text);
  if (ct) bits.push(`content-type: ${collapseWs(ct[1])}`);
  const reason = /reason:\s*([^,)]+)/i.exec(text);
  if (reason) bits.push(`reason: ${collapseWs(reason[1])}`);
  const ray = /cf-ray:\s*([^,)\s]+)/i.exec(text);
  if (ray) bits.push(`cf-ray: ${collapseWs(ray[1])}`);
  return bits.join(" · ");
}

// \x27 is the apostrophe the portal wraps the host in: "Storefront for 'shop.ir' returned".
const INGEST_HOST_RE = /(?:storefront(?: request)? for|for)\s+[\x27"]([^\x27"]{2,120})[\x27"]/i;
// The content-fetch producer names a URL instead: "Content fetch failed for store https://example.invalid (page 1)".
const INGEST_URL_HOST_RE = /\bfor store\s+https?:\/\/([^\s/)\x27"]{2,120})/i;
// The product-ingestion producer names the advertiser UNQUOTED: "No products were uploaded
// for advertiser sample-store.example (processed 0)". Only a DOTTED value is taken — a
// bare adID slug is an identifier, not a storefront host, and printing one in the Storefront
// Host column would assert something the message never said.
const INGEST_ADVERTISER_HOST_RE = /\bfor advertiser\s+([a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,})/i;

/** The storefront host the message named ("" when it named none). */
// First of: quoted "for 'host'", "for store https://example.invalid", "for advertiser dotted.host".
function ingestHost(text: string): string {
  const m = INGEST_HOST_RE.exec(text) ?? INGEST_URL_HOST_RE.exec(text) ?? INGEST_ADVERTISER_HOST_RE.exec(text);
  return m ? collapseWs(m[1]) : "";
}

/**
 * The merchant-side blocker on a brand's INGESTION steps, or undefined when there is
 * none. Undefined is NOT "healthy" — it only means no rule matched; an ingestion failure
 * that is ours (Shopify 502, timeout, VectorIndex) deliberately returns undefined and stays on
 * every work sheet.
 *
 * Reads the failed ingestion steps, and the `not_reached` errorDetails that carries the
 * upstream ingestion reason when the Product Index never ran — the same two places
 * `isClientBlocked` looks, so the two verdicts cannot disagree about where they read.
 */
export function merchantIngestBlocker(r: PiRow | undefined): MerchantIngestBlocker | undefined {
  // No PiRow → undefined (not indexed — UNKNOWN, never "not merchant-side").
  if (!r) return undefined;
  // ⚠ A JSON parser exception NEVER excludes a merchant. It is unattributed by design (see
  // JSON_ERROR_RE), so treating it as a merchant-side blocker would carve a merchant out of
  // every work sheet off a trace that may well be OUR model failing on a valid payload.
  const jsonOnly = (text: string) => JSON_ERROR_RE.test(scannable(collapseWs(text)));
  const found: Array<{ step: string; text: string; rule: MerchantIngestRule }> = [];
  // Each failed INGESTION step: skip empty text and JSON-parser traces, then match the rules.
  for (const s of r.failedSteps ?? []) {
    if (!ING_STEP_RE.test(s.stepName)) continue;
    const text = collapseWs(s.errorMessage || "");
    if (!text || jsonOnly(text)) continue;
    const rule = matchMerchantIngestRule(scannable(text));
    if (rule) found.push({ step: s.stepName, text, rule });
  }
  // Fallback: the Product Index was not reached and its errorDetails carries the upstream
  // ingestion reason (see classify) — only read when no failed step matched.
  if (!found.length && r.verdict === "not_reached" && r.errorDetails && !jsonOnly(r.errorDetails)) {
    const text = collapseWs(r.errorDetails);
    const rule = matchMerchantIngestRule(scannable(text));
    // Only when the upstream reason is an ingestion one — same gate as isClientBlocked.
    if (rule && /blocked|ingest/i.test(`${r.statusLabel} ${text}`)) {
      found.push({ step: "productIngestion (upstream — Product Index not reached)", text, rule });
    }
  }
  if (!found.length) return undefined;
  // The most specific rule across every affected step wins the headline, so a merchant
  // whose collectionIngestion reads "non-JSON" while productIngestion names the suspension
  // is filed under the cause that was actually determined.
  // Lowest index in MERCHANT_INGEST_RULES = most specific = headline.
  const best = found.reduce((a, b) =>
    MERCHANT_INGEST_RULES.indexOf(a.rule) <= MERCHANT_INGEST_RULES.indexOf(b.rule) ? a : b);
  // `no_products` carries a second branch the portal names but does not choose: credentials
  // that do not reach the products. That is ALSO what an app-scope regression of ours looks
  // like, and this merchant is about to leave every work sheet — so the hint travels on the
  // row (⚠ Also OURS on "Merchant-Side Ingestion") instead of leaving with them.
  const scopeHint = found.some(f => f.rule.kind === "no_products")
    ? "app scope? Storefront/Admin API may not reach the products — confirm before mailing the merchant"
    : "";
  return {
    kind: best.rule.kind,
    label: best.rule.label,
    action: best.rule.action,
    determined: best.rule.determined,
    steps: found.map(f => f.step),
    reason: best.text,
    allReasons: found.map(f => `${f.step}: ${f.text}`).join("\n"),
    host: found.map(f => ingestHost(f.text)).find(Boolean) || "",
    evidence: found.map(f => ingestEvidence(f.text)).find(Boolean) || "",
    // oursAlso: every ours-signature found in any matching step + the no_products scope hint.
    oursAlso: [...new Set([...found.flatMap(f => oursSignatures(f.text).split(" · ")), scopeHint].filter(Boolean))].join(" · "),
  };
}

/** Label for the sheet/summary, e.g. "Bot / CDN protection blocked the request". */
// "" when not merchant-side blocked. Recomputes merchantIngestBlocker (no cache).
export function merchantIngestLabel(r: PiRow | undefined): string {
  return merchantIngestBlocker(r)?.label ?? "";
}

/**
 * MERCHANT-SIDE BLOCKED — the ingest can only be unblocked by the MERCHANT.
 *
 * The union of the two merchant-side verdicts:
 *   · `isClientBlocked`        — WooCommerce credentials not found → re-OAuth
 *   · `merchantIngestBlocker`  — suspended host · CDN/WAF · REST route · maintenance ·
 *                                DNS · TLS · store gone · API auth · non-JSON page
 *
 * ⚠ THIS IS THE EXPORT'S OUT-OF-SCOPE GATE (2026-08-31, per request). Every workbook
 * surface excludes this population, the same way readiness has excluded the credential
 * case since 2026-07-27 — an engineer cannot action any of it, and a fleet of these at the
 * top of every work sheet buries the blockers we CAN fix.
 *
 * ⚠ SCOPED TO THE MERCHANT-SIDE SIGNATURES. A Shopify 502, a timeout, a 429 or a VectorIndex
 * failure on the very same ingestion step returns FALSE here and stays on every sheet.
 * `undefined`/false is NOT "healthy" — it only means no merchant-side rule matched.
 *
 * ⚠ Includes `non_json`, whose cause the portal explicitly declines to name. Those rows
 * are excluded like the rest but counted separately everywhere they are reported, so an
 * UNDETERMINED cause is never presented as a determined one.
 */
export function isMerchantBlocked(r: PiRow | undefined): boolean {
  // Both halves recompute from the PiRow; no PiRow → false (callers treat not-indexed separately).
  return isClientBlocked(r) || merchantIngestBlocker(r) !== undefined;
}

/**
 * Why this merchant is merchant-side blocked, verbatim from the portal ("" when it is
 * not) — so it doubles as the test, exactly like `clientBlockedReason`.
 */
export function merchantBlockedReason(r: PiRow | undefined): string {
  // Rule-table verdict first; the credential case only if no rule matched.
  const mb = merchantIngestBlocker(r);
  if (mb) return `${mb.label} — ${mb.reason}`;
  return clientBlockedReason(r);
}

// ── "Is the STOREFRONT itself down?" — who is worth a browser probe ───────────
//
// A merchant-side blocker says the merchant must fix something; it does not say their
// shop is GONE. Only some of these kinds are claims about the storefront's existence,
// and those are the ones where "move them to Store Unavailable" is even a question:
//
//   account_suspended · dns · tls · store_gone · maintenance · refused
//
// DELIBERATELY EXCLUDED, and each for its own reason:
//   credentials / auth  — an API token problem. The shop is usually up and selling.
//   rest_route          — the REST API is off; the storefront in front of it is fine.
//   bot_protection /
//   forbidden           — a CDN judging OUR request, not the shop being down. §7A: a
//                         challenge is REVIEW, never INACCESSIBLE.
//   no_products         — the store answered; the catalogue was empty. It is up.
//   non_json            — the portal declines to name the cause; probing on an
//                         UNDETERMINED cause invites a MOVE built on a guess.
//
// A probe is only ever CONFIRMATION. The portal's wording is the hint that earns a
// merchant a look; the browser is what may condemn the site (§7B).
// Kinds whose wording claims the storefront does not exist → storefrontSuspectKind returns
// the kind and the index run may browser-probe it (accessibility.ts probeStorefronts).
const STOREFRONT_SUSPECT_KINDS = new Set([
  "account_suspended", "shop_unavailable", "dns", "tls", "store_gone", "maintenance", "refused",
]);

/** Kinds that, on a WEBHOOK error, mean the store itself is not reachable — registration
 *  cannot work. The same rules (and regexes) as ingestion; only the storefront-existence kinds. */
// Webhook variant = the suspect set minus `maintenance` (not treated as "store gone" for webhooks).
const WEBHOOK_STORE_KINDS = new Set(["account_suspended", "shop_unavailable", "dns", "tls", "store_gone", "refused"]);
/** Every topic missing — ops (2026-12-03): "when there are 12 missing, chances are the site is
 *  not accessible; normally ~3 missing can be retriggered". */
// ≥ 12 missing webhook topics is read as "probably the whole store is unreachable".
export const WEBHOOK_ALL_MISSING = 12;

/**
 * Shopify app token expired / revoked on a WEBHOOK check (2026-12-04, ops):
 *   "Unexpected error: Refresh token expired or revoked for shop sample-store.example. Merchant must re-authenticate."
 * The shop is usually UP — our app lost its grant — so this is Blocked on Merchant (re-auth), never
 * Store Unavailable, and never probed. WEBHOOK-ONLY on purpose: §1 — a merchant wording is filed
 * merchant-side on ingestion only once it has been validated there, and this one has not.
 */
// Matches "Refresh token expired or revoked for shop sample-store.example. Merchant
// must re-authenticate." / "refresh token has been revoked" → WEBHOOK_REAUTH_SIGNAL.
const WEBHOOK_REAUTH_RE = /refresh token (?:has )?(?:expired|been revoked|was revoked|revoked)|must re-?authenticate/i;
export const WEBHOOK_REAUTH_SIGNAL =
  "Shopify app token expired or revoked — the merchant must re-authenticate (reconnect the app); the shop is usually up, so Blocked on Merchant, not Store Unavailable";

/**
 * Webhook store signal (G3, 2026-12-03, ops): the webhook check answers e.g.
 * "Unexpected error: Shopify Admin API error (402 PaymentRequired): {"errors":"Unavailable Shop"}"
 * or "Unexpected error: No such host is known." — the store is gone, not the webhooks. Those used
 * to read as a bare webhook UNKNOWN. Returns a HINT, never a verdict: the webhook verdict is
 * unchanged (an UNKNOWN is still never registered), and §1's rule that merchant wordings are
 * filed merchant-side only on INGESTION steps still holds — this rides on the webhook row and
 * recommends a browser check, it does not move the merchant out of scope.
 */
export function webhookStoreSignal(verdict: WebhookVerdict | undefined, detail: string | undefined): string {
  // Example: ("unknown", "Unexpected error: No such host is known.") → "Domain does not
  // resolve — …"; ("missing", "12 missing: orders/create, …") → "12 webhook topics missing —
  // check the storefront…"; ("missing", "3 missing: …") → "" (normally retriggerable).
  const d = String(detail ?? "");
  if (verdict === "unknown" && d) {
    // Store-existence rules only (raw detail text, no scannable()/veto — none of these kinds has one).
    const rule = MERCHANT_INGEST_RULES.find(x => WEBHOOK_STORE_KINDS.has(x.kind) && x.re.test(d));
    if (rule) return `${rule.label} — ${rule.action}`;
    const only = WEBHOOK_ONLY_STORE_RULES.find(x => x.re.test(d));
    if (only) return `${only.label} — check the storefront (not accessible → Store Unavailable)`;
    // After the store-existence rules: a gone store is the deeper cause.
    if (WEBHOOK_REAUTH_RE.test(d)) return WEBHOOK_REAUTH_SIGNAL;
  }
  if (verdict === "missing") {
    // classifyWebhookResult's detail starts "N missing: …".
    const n = Number((/^(\d+) missing/.exec(d) ?? [])[1] ?? NaN);
    if (n >= WEBHOOK_ALL_MISSING)
      return `${n} webhook topics missing — check the storefront is accessible before registering (a few missing is normally retriggerable)`;
  }
  return "";
}

/**
 * Should this merchant's storefront be browser-probed? `""` when not; otherwise the
 * blocker kind that earned it a look, so the sheet can say WHY it was probed.
 */
/**
 * The webhook check's own claim that the store is gone (2026-12-10, ops: "402 Unavailable Shop is
 * hit and miss — make sure the page is open"). Same store-existence rules as webhookStoreSignal;
 * "" when the webhook verdict is not UNKNOWN or no such rule matches.
 */
export function webhookStoreKind(r: PiRow | undefined): string {
  if (!r || r.webhookVerdict !== "unknown" || !r.webhookDetail) return "";
  return MERCHANT_INGEST_RULES.find(x => WEBHOOK_STORE_KINDS.has(x.kind) && x.re.test(r.webhookDetail!))?.kind
    ?? WEBHOOK_ONLY_STORE_RULES.find(x => x.re.test(r.webhookDetail!))?.kind ?? "";
}

/**
 * WEBHOOK-ONLY store suspects (2026-12-15, ops). Never ingestion rules (§1: not validated there) and never
 * verdicts — they only earn the storefront a browser look:
 *   shop_not_found     "Shopify Admin API error (404 NotFound)" — ops saw four stores gone (→ Store
 *                      Unavailable) and one UP (7e9db7: → Product Ingestion, then a person reviews).
 *   token_unavailable  "Token for shop … is temporarily unavailable: Analytics token service configuration is
 *                      invalid" — p0yyrx-5y: the store showed Shopify's "This store is unavailable" page.
 * A 401 "Invalid API key" and an expired refresh token are NOT here: the shop is usually up, the merchant
 * must re-authorise (Blocked on Merchant — `webhookAuthReason`).
 */
export const WEBHOOK_ONLY_STORE_RULES: readonly { kind: "shop_not_found" | "token_unavailable"; re: RegExp; label: string }[] = [
  { kind: "shop_not_found", re: /\(404\s*not\s*found\)|\b404\b[^|]{0,40}not\s*found/i, label: "Shopify Admin API 404 NotFound — the shop may be gone" },
  { kind: "token_unavailable", re: /token for shop .{0,120}temporarily unavailable|token service configuration is invalid/i, label: "Shop token temporarily unavailable — the shop may be gone" },
];

/**
 * The webhook check says the merchant must re-authorise (401 Invalid API key · refresh token expired or
 * revoked). "" when not. Blocked on Merchant reads it as a block reason: no move, no store check (ops,
 * 2026-12-15: "already Blocked on Merchant — no action, don't check").
 */
const WEBHOOK_401_RE = /\b401\b[^|]{0,60}invalid api key|invalid api key[^|]{0,40}\b401\b|\(401 Unauthorized\)[^|]{0,80}invalid api key/i;
export function webhookAuthReason(r: PiRow | undefined): string {
  const d = String(r?.webhookDetail ?? "");
  if (!d) return "";
  if (WEBHOOK_401_RE.test(d)) return "Webhook check: 401 Invalid API key — the merchant must reconnect the app";
  if (WEBHOOK_REAUTH_RE.test(d)) return "Webhook check: Shopify refresh token expired or revoked — the merchant must re-authenticate";
  return "";
}

/**
 * Who the opt-in storefront probe opens (§7d): an ingestion blocker that claims the shop is gone,
 * else a webhook error that does (named `webhook: <kind>`). THE rule — the index run's probe list
 * and the `Store Unavailable (Confirmed)` sheet both read it.
 */
export function storefrontProbeKind(r: PiRow | undefined): string {
  const k = storefrontSuspectKind(r);
  if (k) return k;
  const w = webhookStoreKind(r);
  return w ? `webhook: ${w}` : "";
}

/**
 * The onboarding-summary GET, retried ONCE on a timeout (2026-12-15, ops: sample-store.example read
 * "TimeoutError: apiRequestContext.fetch: Timeout 20000ms exceeded" while the page loaded by hand).
 * Only a TimeoutError is retried, with a longer limit; any other failure throws as before, and a
 * second timeout throws too — the row then reads UNKNOWN, never a verdict.
 */
export const SUMMARY_TIMEOUT_MS = 20000;
export const SUMMARY_RETRY_TIMEOUT_MS = Number(process.env.PI_SUMMARY_RETRY_TIMEOUT_MS) || 45000;
export const isFetchTimeout = (e: unknown): boolean => /TimeoutError|Timeout \d+ms exceeded/i.test(String((e as Error)?.name ?? "") + " " + String((e as Error)?.message ?? e));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function fetchSummaryRetrying(page: any, url: string, first = SUMMARY_TIMEOUT_MS, second = SUMMARY_RETRY_TIMEOUT_MS): Promise<any> {
  try { return await page.request.fetch(url, { timeout: first }); }
  catch (e) {
    if (!isFetchTimeout(e)) throw e;
    try { return await page.request.fetch(url, { timeout: second }); }
    catch (e2) { throw isFetchTimeout(e2) ? new Error(`${String((e2 as Error)?.message ?? e2).split("\n")[0]} (after a retry at ${second}ms — the first try timed out at ${first}ms)`) : e2; }
  }
}

export function storefrontSuspectKind(r: PiRow | undefined): string {
  // Not merchant-side blocked (or not indexed) → "" — never probed. Called by the MCP index
  // run (with probeStorefront=1) to pick which merchants accessibility.ts browser-checks (§7d).
  const mb = merchantIngestBlocker(r);
  if (!mb) return "";
  return STOREFRONT_SUSPECT_KINDS.has(mb.kind) ? mb.kind : "";
}

// ── Error catalogue — every UNIQUE error the onboarding check produced ────────
//
// The question this answers: "what distinct things are actually going wrong, and which of
// them has nobody classified yet?" Rules only exist for wordings somebody has already seen,
// so the value here is the REVIEW bucket — errors matching no rule, which is where the next
// rule comes from. Nothing is ever guessed into Merchant or Ours to make the list tidy.
//
// Grouping is by SIGNATURE, not by text: raw errors carry per-merchant specifics (a host, a
// cf-ray, an adID, a byte offset, an array index), so ungrouped they are all "unique" and
// the list is useless. `errorSignature` strips exactly those.

/**
 * The grouping key for an error message.
 *
 * Removes what varies merchant to merchant and keeps what identifies the failure:
 *   'shop.example' -> '<host>'        the quoted storefront
 *   cf-ray: abc123-SEA -> <ray>       every request has its own
 *   a GUID / the adID -> <id>         per merchant
 *   $[9] . LineNumber: 0 . 4013 -> N  offsets, indices, counts, durations
 *   Payload starts: <!DOCTYPE ...>    truncated — the preview is per-merchant HTML
 * ...but HTTP status codes are KEPT, because 403 and 404 and 525 are different failures.
 */
export function errorSignature(text: string, adID = ""): string {
  // Example: "Storefront for 'shop.example' was blocked by Cloudflare (HTTP 403, cf-ray:
  // 8abc123-SEA)" → "Storefront for '<x>' was blocked by Cloudflare (http 403, cf-ray: <ray>)"
  // (status codes kept, case of the keyword follows the match, everything else numeric → N).
  let t = collapseWs(text);
  if (!t) return "";
  // The payload preview is per-merchant HTML — keep the marker, drop the body.
  t = t.replace(/payload starts:.*$/i, "payload starts: <page>");
  // Same for the content-fetch producer's "Response: <!DOCTYPE html> …". A JSON reply is kept:
  // {"message":"Invalid signature"} names the failure, the markup of a 403 page does not.
  t = t.replace(/\bresponse:\s*<.*$/i, "Response: <page>");
  // "for store https://example.invalid (page 1)" — the host varies per merchant, the path does not.
  // Before the number pass, so a digit in a hostname (24hourspartyrental) is not rewritten either.
  t = t.replace(/\bhttps?:\/\/[^\s/)'"]+/gi, "<url>");
  // Literal replacement of this merchant's own adID (split/join avoids regex escaping).
  if (adID) t = t.split(adID).join("<id>");                       // literal, not a regex
  t = t.replace(/\bcf-ray:\s*[0-9a-f]+-[a-z]{2,4}\b/gi, "cf-ray: <ray>");
  t = t.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<guid>");
  // ONE placeholder for every quoted value. A dotted-vs-undotted split ('shop.example' vs
  // the slug 'shop-example', both the same storefront) tore ONE error into TWO rows — the
  // live run split Cloudflare bot-protection into 76 + 70 merchants — which is exactly the
  // fragmentation this function exists to prevent. The placeholder also never claims to
  // know WHAT the quoted thing is, so 'System.OutOfMemoryException' is not called a host.
  t = t.replace(/'[^']{2,120}'/g, "'<x>'");
  t = t.replace(/\(([a-z0-9.-]+\.[a-z]{2,}):\d+\)/gi, "(<host>:N)");
  t = t.replace(/\b[a-z0-9-]+\.myshopify\.com\b/gi, "<id>");
  // ONE pass: an HTTP status code keeps its digits, every other number becomes N. A single
  // alternation rather than protect-blank-restore, so there are no markers that can leak.
  // "status code 404" / "HTTP 403" / "code: 525" keep their 3 digits; every other digit run → N.
  t = t.replace(/(status code|http|code:?)\s*(\d{3})|\d+/gi,
                (_m, kw, code) => (kw ? kw + " " + code : "N"));
  return t.replace(/\s+/g, " ").trim().slice(0, 400);
}

/**
 * A .NET JSON parser / deserializer exception, from either surface — the per-step error map
 * on the Onboarding Summary, or the Onboarding Status Detail rollup.
 *
 *   The JSON value could not be converted to System.String. Path: $[1].image.src …
 *   '<' is an invalid start of a value. Path: $ | LineNumber: 0 …
 *   The input does not contain any JSON tokens. Expected the input to start with …
 *
 * ⚠ THESE ARE NOT ATTRIBUTED, and that is the point. The same trace is produced by two
 * opposite causes and the text does not say which:
 *   · the merchant's store served something that is not the JSON we asked for, OR
 *   · the payload is perfectly valid and OUR MODEL is wrong — `image.src` is typed as a
 *     string and that store sends an object, which is a bug on our side.
 * So they get their own bucket, they are NOT excluded from any work sheet, and a human
 * decides. Filing them either way would hide a real defect.
 */
// Examples → verdict JSON (not attributed, merchant stays in scope): "The JSON value could
// not be converted to System.String. Path: $[1].image.src" · "'<' is an invalid start of a
// value" · "The input does not contain any JSON tokens". Checked FIRST in classifyIngestError
// and vetoes merchantIngestBlocker (a JSON trace never excludes a merchant).
const JSON_ERROR_RE =
  /json value could not be converted|could not be converted to system\.|is an invalid start of a value|does not contain any json tokens|expected the input to start with a valid json token|unexpected character encountered while parsing|unterminated string|jsonreaderexception|jsonexception|is not a valid json/i;

/** Does this message carry a JSON parse/deserialize failure? */
export function isJsonError(text: string): boolean {
  return JSON_ERROR_RE.test(collapseWs(text));
}

/** The four ownership verdicts of §1, in the order they are decided: JSON → Merchant → Ours → REVIEW. */
export type ErrorVerdict = "Merchant" | "Ours" | "JSON" | "REVIEW";

/** One error's ownership verdict, as shown on Error Catalog / ProductIngestion Errors. */
export interface ErrorClass {
  verdict:    ErrorVerdict;
  kind:       string;   // the merchant rule's kind, the ours-signature, or "" for REVIEW
  label:      string;
  action:     string;
  determined: boolean;  // false for a merchant cause the portal declined to name
  excludes:   boolean;  // does this error currently take the merchant off every sheet?
}

/**
 * One error's verdict.
 *
 * ⚠ REVIEW is a real answer, not a fallback to be tidied away. It means no rule has been
 * written for this wording, so nobody has decided whose problem it is — and until somebody
 * does, the merchant stays visible on every sheet. Guessing here would either hide a bug of
 * ours or send a merchant an email about our own outage.
 */
// Decision order (§1): JSON parser trace → Merchant rule (ingestion steps only) → Ours
// signature → REVIEW (with classifyBlocker's owner as an UNCONFIRMED hint). Examples:
//   ("productIngestion", "…WooCommerce API: status code ServiceUnavailable") → Merchant/origin_error
//   ("productIngestion", "Shopify StoreFront API error: 502 Bad Gateway")    → Ours/platform 5xx
//   ("brandVoiceConfig", "… blocked by Cloudflare …")                         → REVIEW (merchant
//      wording on a NON-ingestion step is never filed merchant-side, and no ours signature)
//   ("productIngestion", "some brand-new wording")                            → REVIEW
export function classifyIngestError(stepName: string, text: string): ErrorClass {
  const scan = scannable(collapseWs(text));
  // FIRST, before any ownership rule: a JSON parser exception is not evidence of whose
  // fault it is. It goes to its own bucket unattributed, and the merchant stays in scope.
  if (JSON_ERROR_RE.test(scan)) {
    return {
      verdict: "JSON", kind: "json_parse",
      label: "JSON parse / deserialize failure — REVIEW, not attributed",
      action: "Investigate before assigning: the store may be serving something other than the JSON we asked for, OR our model may be wrong for a valid payload (image.src is typed as a string and some stores send an object). Not the merchant's until checked.",
      determined: false, excludes: false,
    };
  }
  // Merchant-side rules apply to INGESTION steps only — that is the gate they were written
  // against, and the gate `merchantIngestBlocker` reads.
  if (ING_STEP_RE.test(stepName)) {
    const rule = matchMerchantIngestRule(scan);
    if (rule) {
      return { verdict: "Merchant", kind: rule.kind, label: rule.label, action: rule.action,
               determined: rule.determined, excludes: true };
    }
  }
  const ours = oursSignatures(scan);
  if (ours) {
    return { verdict: "Ours", kind: ours, label: "Ours — " + ours,
             action: "Not the merchant's: fix or retry on our side", determined: true, excludes: false };
  }
  const hint = classifyBlocker(stepName, text);
  return {
    verdict: "REVIEW", kind: "", label: "UNCLASSIFIED — no rule matches this wording",
    action: "Decide whose it is, then add a rule. Owner heuristic (unconfirmed): " + hint.owner,
    determined: false, excludes: false,
  };
}

/**
 * Whose is a FAILED onboarding step (2026-12-16, ops: "it depends on the failed reason — merchant side →
 * Blocked on Merchant, our side → escalate"). Read from the step's own error on the Onboarding tab.
 *   merchant      a merchant-side cause the merchant must fix (re-authorise, CDN / WAF block, REST route off…)
 *   store         the error says the shop itself may be gone (402 Unavailable Shop, 404, DNS, token
 *                 unavailable) — the storefront is checked first, never moved on the wording alone
 *   ours          our service failed (429 / 5xx from the platform, OutOfMemory, index capacity, our deserializer)
 *   review        no text, a JSON parser trace, or a merchant cause the portal declined to name — a person reads it
 *   unclassified  no rule matches the wording (Error Catalog REVIEW) — one Metadata Update, then the owner
 * Unlike classifyIngestError, the merchant wordings are read on EVERY step: a failed step is not left
 * out of any sheet by this verdict, it only picks the Today card a person reviews.
 */
export type FailedStepSide = "merchant" | "store" | "ours" | "review" | "unclassified";
/** "Failed to retrieve store data for <shop>" (2026-12-28, ops, ev0tcu-in): the shop may be gone — the browser decides:
 *  DOWN ⇒ Store Unavailable · UP ⇒ Blocked on Merchant (the store is there but its data cannot be read). */
export const STORE_DATA_RE = /failed to retrieve store data/i;
export const STORE_DATA_LABEL = "store data could not be retrieved — the shop may be gone";
export function failedStepOwner(stepName: string, text: string): { side: FailedStepSide; label: string } {
  const raw = collapseWs(String(text ?? ""));
  if (!raw) return { side: "review", label: "the portal gave no error text" };
  const scan = scannable(raw);
  if (JSON_ERROR_RE.test(scan)) return { side: "review", label: "JSON parse / deserialize failure — not attributed" };
  // Re-authorisation first: the shop is usually up, the merchant reconnects (webhookAuthReason's rules).
  if (WEBHOOK_401_RE.test(raw)) return { side: "merchant", label: "401 Invalid API key — the merchant must reconnect the app" };
  if (WEBHOOK_REAUTH_RE.test(raw)) return { side: "merchant", label: "refresh token expired or revoked — the merchant must re-authenticate" };
  if (CLIENT_BLOCKED_RE.test(raw)) return { side: "merchant", label: "WooCommerce credentials not found — the merchant must re-authorise" };
  const only = WEBHOOK_ONLY_STORE_RULES.find(x => x.re.test(raw));
  const rule = matchMerchantIngestRule(scan);
  if (rule && WEBHOOK_STORE_KINDS.has(rule.kind)) return { side: "store", label: rule.label };
  // A named merchant rule outranks the bare webhook 404 wording (a WooCommerce REST route 404 is the merchant's).
  if (rule && rule.determined) return { side: "merchant", label: rule.label };
  if (only) return { side: "store", label: only.label };
  if (STORE_DATA_RE.test(raw)) return { side: "store", label: STORE_DATA_LABEL };
  if (rule) return { side: "review", label: `${rule.label} (cause not named)` };
  const ours = oursSignatures(scan);
  if (ours) return { side: "ours", label: ours };
  return { side: "unclassified", label: `no rule matches this wording (${stepName || "step"})` };
}

/**
 * Every ingestion-step error, one row per (merchant, step), with its owner verdict
 * (2026-11-05, ops: "for the Waitlisted run I want to see the ProductIngestion error, to
 * see if it is blocked by merchant"). The verdict is `classifyIngestError` — the Error
 * Catalog's rule — and the merchant-level answer is `merchantIngestBlocker`, so this list
 * cannot disagree with `Merchant-Side Ingestion`. It differs from that sheet on purpose:
 * Ours / JSON / REVIEW errors are LISTED too, because "not the merchant's" is the other
 * half of the question. A stale (verified FALSE) failure is kept and labelled, never
 * dropped. Reads the same two places as `merchantIngestBlocker`: failed ingestion steps,
 * and the `not_reached` upstream reason when the Product Index never ran.
 */
/** One row of the `ProductIngestion Errors` sheet: merchant × ingestion step × owner verdict. */
export interface IngestionErrorRow {
  adID: string; step: string; stepStatus: string; verified: string;
  cls: ErrorClass; error: string;
}
// Input: PiRows of the run. Output: one row per failed ingestion step (all owners), plus the
// not_reached upstream reason when no ingestion step was listed. Merchants with neither → no row.
export function ingestionErrorRows(rows: PiRow[]): IngestionErrorRow[] {
  const out: IngestionErrorRow[] = [];
  for (const r of rows) {
    let any = false;
    for (const s of r.failedSteps ?? []) {
      if (!ING_STEP_RE.test(s.stepName)) continue;
      const error = collapseWs(s.errorMessage || "");
      any = true;
      out.push({
        adID: r.adID, step: s.stepName, stepStatus: s.status || "",
        verified: s.verified === "stale" ? `FALSE — ${s.evidence || "the step's current status contradicts it"}`
          : s.verified ?? "not verified",
        // No text is not a verdict: REVIEW, and the cell says the portal gave none.
        cls: classifyIngestError(s.stepName, error), error: error || "(the portal reported no error text)",
      });
    }
    // Same "blocked|ingest" gate as merchantIngestBlocker's fallback.
    if (!any && r.verdict === "not_reached" && r.errorDetails && /blocked|ingest/i.test(`${r.statusLabel} ${r.errorDetails}`)) {
      const error = collapseWs(r.errorDetails);
      out.push({
        adID: r.adID, step: "productIngestion (upstream — Product Index not reached)", stepStatus: r.statusLabel,
        verified: "not verified", cls: classifyIngestError("productIngestion", error), error,
      });
    }
  }
  return out;
}

/** One row of the `JSON - Review` sheet — a parser trace with the JSON Path that failed. */
export interface JsonReviewRow {
  adID:    string;
  step:    string;   // the step the trace was attached to ("—" when it came off the rollup)
  source:  string;   // WHICH surface it was found on
  path:    string;   // the JSON Path the parser named, e.g. $[21].image.src
  field:   string;   // …and the field alone, e.g. image.src — the thing to look at
  detail:  string;   // LineNumber / BytePositionInLine, verbatim
  error:   string;   // the whole message, verbatim
}

/** `Path: $[21].image.src` → `{ path: "$[21].image.src", field: "image.src" }` */
function jsonPathOf(text: string): { path: string; field: string } {
  // Captures the JSON Path after "Path:", e.g. "Path: $[21].image.src | LineNumber: 0" → "$[21].image.src".
  const m = /Path:\s*(\$[^\s|]*)/i.exec(text);
  const path = m ? m[1] : "";
  // Strip the array indices so every $[N].image.src collapses to the field being read —
  // that is what tells you WHICH property of the model is wrong.
  const field = path.replace(/^\$\.?/, "").replace(/\[\d*\]/g, "").replace(/^\./, "");
  return { path, field };
}

/**
 * Every JSON parse/deserialize failure, from BOTH surfaces the portal shows them on:
 * the per-step error map on the **Onboarding Summary**, and the **Onboarding Status Detail**
 * rollup (`onboardingOverallStatus`, whose entries carry the same traces).
 *
 * One row per merchant × occurrence — these are not grouped, because the JSON Path and byte
 * offset differ per merchant and each is a separate thing to look at.
 */
export function jsonReviewRows(rows: PiRow[]): JsonReviewRow[] {
  const out: JsonReviewRow[] = [];
  const seen = new Set<string>();
  // Adds one occurrence if the text is a JSON parser trace; de-duplicated per adID+step+text.
  const add = (adID: string, step: string, source: string, raw: string) => {
    const error = collapseWs(raw);
    if (!error || !JSON_ERROR_RE.test(error)) return;
    const key = `${adID}|${step}|${error}`;
    if (seen.has(key)) return;                 // the same trace on two surfaces is one row
    seen.add(key);
    const { path, field } = jsonPathOf(error);
    // The parser's position receipt, e.g. "LineNumber: 0 | BytePositionInLine: 4013".
    const d = /LineNumber:\s*\d+\s*\|\s*BytePositionInLine:\s*\d+/i.exec(error);
    out.push({ adID, step, source, path: path || "(none named)",
               field: field || "(none named)", detail: d ? d[0] : "", error });
  };
  // Both surfaces: failed steps AND every step (a Success step can still carry a sticky
  // trace), then the product-index errorDetails and the rollup text.
  for (const r of rows) {
    for (const s of r.failedSteps ?? []) add(r.adID, s.stepName, "Onboarding Summary — step error", s.errorMessage || "");
    for (const s of r.allSteps ?? [])    add(r.adID, s.stepName, "Onboarding Summary — step error", s.errorMessage || "");
    add(r.adID, "—", "Onboarding Status Detail (rollup)", r.errorDetails || "");
    add(r.adID, "—", "Onboarding Status Detail (rollup)", r.onboardingStatusDetail || "");
  }
  return out.sort((a, b) => a.field.localeCompare(b.field) || a.adID.localeCompare(b.adID));
}

/** One unique error signature on the `Error Catalog` sheet, with its blast radius. */
export interface ErrorCatalogEntry {
  signature:   string;
  sample:      string;    // one occurrence verbatim — the signature is lossy on purpose
  merchants:   number;
  occurrences: number;
  steps:       string[];
  adIDs:       string[];  // up to 12, for reproducing
  cls:         ErrorClass;
}

/**
 * Every unique error across the analysed merchants, worst-unknown first.
 *
 * Scans EVERY failed step (not only ingestion) plus the `not_reached` errorDetails, so an
 * index-capacity or enrichment failure is catalogued beside a storefront one. Ordered
 * REVIEW -> Merchant -> Ours, then by blast radius, so un-triaged wordings sit at the top.
 */
export function catalogErrors(rows: PiRow[]): ErrorCatalogEntry[] {
  type Acc = ErrorCatalogEntry & { adSet: Set<string>; stepSet: Set<string> };
  const by = new Map<string, Acc>();
  // Group one occurrence under its signature; the first occurrence's text is the verbatim
  // sample and decides the verdict (classified once per signature, with ITS step name).
  const add = (adID: string, stepName: string, text: string) => {
    const t = collapseWs(text);
    if (!t) return;
    const sig = errorSignature(t, adID);
    if (!sig) return;
    let e = by.get(sig);
    if (!e) {
      e = { signature: sig, sample: t, merchants: 0, occurrences: 0, steps: [], adIDs: [],
            cls: classifyIngestError(stepName, t), adSet: new Set(), stepSet: new Set() };
      by.set(sig, e);
    }
    e.occurrences++;
    e.adSet.add(adID);
    e.stepSet.add(stepName);
  };
  for (const r of rows) {
    for (const st of r.failedSteps ?? []) add(r.adID, st.stepName, st.errorMessage || "");
    // The not_reached errorDetails is DERIVED from the productIngestion step's own error.
    // Cataloguing both counted one failure twice — 36 of 162 rows on the 2026-09-11
    // Processing run. Only when no failed ingestion step carries text, the same gate
    // merchantIngestBlocker applies.
    const ingestCarried = (r.failedSteps ?? []).some(st => ING_STEP_RE.test(st.stepName) && collapseWs(st.errorMessage || ""));
    if (r.verdict === "not_reached" && r.errorDetails && !ingestCarried) {
      add(r.adID, "productIngestion (upstream — Product Index not reached)", r.errorDetails);
    }
  }
  // REVIEW and JSON first: both are waiting on a human, and that is the actionable top.
  const ORDER: Record<ErrorVerdict, number> = { REVIEW: 0, JSON: 1, Merchant: 2, Ours: 3 };
  return [...by.values()]
    .map(e => ({
      signature: e.signature, sample: e.sample, occurrences: e.occurrences, cls: e.cls,
      merchants: e.adSet.size, steps: [...e.stepSet].sort(), adIDs: [...e.adSet].slice(0, 12),
    }))
    .sort((a, b) =>
      ORDER[a.cls.verdict] - ORDER[b.cls.verdict] ||
      b.merchants - a.merchants ||
      a.signature.localeCompare(b.signature));
}


// ── Test-result helpers (JS disabled = not testable) ──────────────────────────
/**
 * Signature of a test FAILURE that is NOT actually testable — the storefront has
 * JavaScript disabled, so the test harness can never run and the "fail" is not a real
 * regression. Matched against the captured failure timeline text (which includes the
 * tests_finished comment). Override the pattern with MCP_NOT_TESTABLE_RE.
 */
// Matches timeline text like "JavaScript is disabled", "javascript not enabled",
// "JS disabled", "This store requires JavaScript" → not testable.
const NOT_TESTABLE_RE = new RegExp(
  process.env.MCP_NOT_TESTABLE_RE || "javascript.{0,12}(disabled|not enabled)|js disabled|requires javascript",
  "i",
);

/**
 * True when a brand's last test FAILED for a not-testable reason (JS disabled). Only
 * meaningful for a failed test; scans the failure timeline (capped, newest events).
 * Not a real failure, so callers carve it out of the actionable retest list.
 */
export function isNotTestable(r: PiRow | undefined): boolean {
  // Only a FAILED test can be not-testable; pass / not_run / unread → false.
  if (!r || r.testStatus !== "fail") return false;
  return (r.testTimeline ?? []).some(e => NOT_TESTABLE_RE.test(e.text));
}

/** First failure-timeline line that flagged the store as not testable ("" if none). */
export function notTestableReason(r: PiRow | undefined): string {
  // Note: unlike isNotTestable, this does not require testStatus === "fail".
  if (!r) return "";
  const hit = (r.testTimeline ?? []).find(e => NOT_TESTABLE_RE.test(e.text));
  return hit ? hit.text.replace(/\s+/g, " ").trim() : "";
}

/**
 * Enrichment verdict as reported by the ONBOARDING tab — the `enrichmentCompletion`
 * step status from onboarding-summary (PiRow.enrichmentStage2Status), NOT the Readiness
 * tab. A SECOND, independent view of the same milestone: the Readiness tab exposes a
 * rollup field (`enrichmentStage2Status`) while the onboarding tab exposes the step the
 * pipeline actually writes, and the two can disagree (see enrichmentVerdictFor in
 * mcp-validation.ts — the onboarding step reads "Started" for hundreds of brands whose
 * Readiness value is null). Callers must NOT substitute this for the Readiness verdict;
 * use it to CROSS-CHECK a Readiness "Completed".
 *
 * STRICT reading — only a literal Completed/Succeeded/Success counts as complete:
 *   Completed / Succeeded / Success        → "Completed"
 *   Failed / Error                         → "Failed"
 *   Started / Queued / InProgress / …      → "InProgress"
 *   blank — step absent from the payload   → "Missing"
 */
export type OnboardingEnrVerdict = "Completed" | "Failed" | "InProgress" | "Missing";
// ── Enrichment Stage 2 — the onboarding-tab view ──────────────────────────────

export function onboardingEnrichmentVerdict(r: PiRow | undefined): OnboardingEnrVerdict {
  // norm() of the status; undefined / "" → Missing. Examples: "Completed" → Completed ·
  // "Failed" → Failed · "Started" / "NotStarted" / "Queued" → InProgress.
  const raw = norm(r?.enrichmentStage2Status);
  if (!raw) return "Missing";
  if (/^(completed|complete|succeeded|success)$/.test(raw)) return "Completed";
  if (/fail|error/.test(raw)) return "Failed";
  return "InProgress";   // started / queued / inprogress / notstarted / anything else
}

/** Raw onboarding `enrichmentCompletion` status for display ("(no step)" when absent). */
export function onboardingEnrichmentStatus(r: PiRow | undefined): string {
  return String(r?.enrichmentStage2Status ?? "").trim() || "(no step)";
}

// ── MerchantPortal UI mismatches — the portal contradicting itself ──────────────────
//
// One merchant, two surfaces of the SAME portal, opposite answers. Anchor case
// (2026-10-12): sample-store.example — Onboarding tab "Enrichment Pipeline: Success"
// while the Readiness tab and the Failed-Steps rollup say "Enrichment Stage 2 status:
// NotStarted". Every check reads payloads the index run already holds; no extra call.
// A mismatch is a REPORT about the portal, never a verdict on the merchant: no count moves.

/** The seven self-contradictions `uiMismatches` can report (sheet `MerchantPortal UI Mismatch`, §4). */
export type UiMismatchCheck =
  | "pipeline_success_e2_not_started"   // Enrichment Pipeline Success · Stage 2 NotStarted
  | "pipeline_success_e2_blank"         // Enrichment Pipeline Success · Stage 2 null (portal pill: Missing)
  | "readiness_vs_onboarding_e2"        // Readiness Completed ↔ enrichmentCompletion not, or vice versa
  | "step_summary_vs_status"            // one step: summary success ↔ status table Failed / Completed
  | "rollup_failed_step_success"        // Failed-Steps rollup names a step its own row reads Success
  | "stale_failure_reason"              // a sticky Step Failure Reason the step's status contradicts
  | "fully_onboarded_with_failures";    // "Completed Successfully: Yes" + a non-empty failed/missing list

/** Display label per check — the sheet's "Check" column. */
export const UI_MISMATCH_LABEL: Record<UiMismatchCheck, string> = {
  pipeline_success_e2_not_started: "Enrichment Pipeline Success · Stage 2 NotStarted",
  pipeline_success_e2_blank:       "Enrichment Pipeline Success · Stage 2 blank (pill: Missing)",
  readiness_vs_onboarding_e2:      "Readiness Enrichment ↔ Onboarding enrichmentCompletion",
  step_summary_vs_status:          "Step table Success/Failed ↔ status container",
  rollup_failed_step_success:      "Failed Steps rollup ↔ step row Success",
  stale_failure_reason:            "Step Failure Reason ↔ step's current status (FALSE ERROR)",
  fully_onboarded_with_failures:   "Completed Successfully: Yes ↔ failed/missing steps listed",
};

/** Worst-first order for sorting and for the Summary. */
export const UI_MISMATCH_ORDER: UiMismatchCheck[] = [
  "pipeline_success_e2_not_started", "pipeline_success_e2_blank", "readiness_vs_onboarding_e2",
  "fully_onboarded_with_failures", "rollup_failed_step_success", "step_summary_vs_status", "stale_failure_reason",
];

/** One self-contradiction: which check, which step, what each surface shows. */
export interface UiMismatch {
  check:    UiMismatchCheck;
  step:     string;
  /** What one surface shows, verbatim-ish ("Onboarding tab · Enrichment Pipeline: Success"). */
  shows:    string;
  /** What the other surface shows. */
  butShows: string;
  /** The newest timestamp either side carries ("" = none) — a fresh mismatch may be in flight. */
  at:       string;
  detail:   string;
}

// Rollup text naming Stage 2, e.g. "Enrichment Stage 2 status: NotStarted".
const isE2RollupText = (t: string) => /enrichment\s*stage\s*2/i.test(t);
// Exact-word "done" statuses (case-insensitive).
const OK_STATUS_RE   = /^(completed|complete|success|succeeded)$/i;

/**
 * Every place the portal contradicts itself for one merchant. `undefined` = the onboarding
 * payload was never analysed (UNKNOWN — not "no mismatch"); `[]` = analysed and consistent.
 */
export function uiMismatches(r: PiRow | undefined): UiMismatch[] | undefined {
  // No allSteps ⇒ payload never analysed ⇒ UNKNOWN (undefined), not "consistent".
  if (!r?.allSteps) return undefined;
  const out: UiMismatch[] = [];
  const claims = r.verify?.claims ?? [];
  const e2Rollup = claims.find(c => c.sources.includes("rollup") && isE2RollupText(c.text))?.text ?? "";
  const rd = r.readinessEnrichmentStatus;            // undefined = not read · "" = read, null
  const rdShown = rd === undefined ? "(Readiness not read)" : rd || "null";

  // 1/2. Enrichment Pipeline Success while Stage 2 never started.
  // The "Enrichment" / "Enrichment Pipeline" step (Stage 1 pipeline), by name.
  const pipe = r.allSteps.find(s => /^enrichment(\s*pipeline)?$/i.test(s.stepName.trim()));
  if (pipe?.success === true) {
    const notStarted = /^notstarted$/i.test(rd ?? "") || /:\s*notstarted\b/i.test(e2Rollup);
    // "blank" only when Readiness was READ and empty (""); undefined (unread) is not blank.
    const blank      = !notStarted && rd === "";
    if (notStarted || blank) {
      out.push({
        check: notStarted ? "pipeline_success_e2_not_started" : "pipeline_success_e2_blank",
        step: pipe.stepName,
        shows: `Onboarding tab · ${pipe.stepName}: Success${pipe.summaryAt ? ` (${pipe.summaryAt.slice(0, 16)})` : ""}`,
        butShows: `Readiness · Enrichment Stage 2: ${rdShown}${e2Rollup ? ` · rollup: "${e2Rollup}"` : ""}`,
        at: [pipe.summaryAt ?? "", r.readinessEnrichmentAt ?? ""].sort().pop() ?? "",
        detail: [
          pipe.tableStatus ? `status container now reads ${pipe.tableStatus}` : "",
          r.enrichmentStage2Status ? `Enrichment Complete Callback: ${r.enrichmentStage2Status}` : "Enrichment Complete Callback: (no step)",
        ].filter(Boolean).join(" · "),
      });
    }
  }

  // 3. The two enrichment-completion surfaces disagree about Completed.
  // Only when Readiness was read; otherwise there is nothing to disagree with.
  if (rd !== undefined) {
    const rdDone = OK_STATUS_RE.test(rd);
    const obDone = onboardingEnrichmentVerdict(r) === "Completed";
    if (rdDone !== obDone) {
      out.push({
        check: "readiness_vs_onboarding_e2", step: "Enrichment Stage 2",
        shows: `Readiness · Enrichment Stage 2: ${rdShown}`,
        butShows: `Onboarding · Enrichment Complete Callback: ${onboardingEnrichmentStatus(r)}`,
        at: [r.readinessEnrichmentAt ?? "", r.enrichmentStage2At ?? ""].sort().pop() ?? "",
        detail: rdDone ? "Readiness says Completed; the callback step never reported completion"
                       : "the callback step reports Completed; Readiness does not",
      });
    }
  }

  // 4. One step, two containers, opposite answers.
  for (const s of r.allSteps) {
    const ts = (s.tableStatus ?? "").trim();
    // A hard contradiction only: summary success=true vs table Failed/Error, or success=false
    // vs table Completed/Success. Softer pairs (Success vs InProgress) are not listed.
    const hard = (s.success === true && /fail|error/i.test(ts)) || (s.success === false && OK_STATUS_RE.test(ts));
    if (!hard) continue;
    out.push({
      check: "step_summary_vs_status", step: s.stepName,
      shows: `Onboarding tab · ${s.stepName}: ${s.success ? "Success" : "Failed"}`,
      butShows: `status container · ${s.stepName}: ${ts}`,
      at: s.summaryAt ?? "", detail: s.errorMessage ? `error: ${s.errorMessage.slice(0, 200)}` : "",
    });
  }

  // 5/6. The verifier's own contradictions — reported, not re-derived. The Stage 2 rollup
  // entry is checked against Readiness by 1-3 above; repeating it here double-lists it.
  for (const c of claims) {
    if (c.verdict !== "disputed" && c.verdict !== "stale") continue;
    if (isE2RollupText(c.text) || isE2RollupText(c.step)) continue;
    out.push({
      check: c.verdict === "disputed" ? "rollup_failed_step_success" : "stale_failure_reason",
      step: c.step,
      shows: `${c.sources.join(" + ")}: ${c.text ? `"${c.text.slice(0, 160)}"` : "Failed"}`,
      butShows: `step row: ${c.ownStatus || "(absent)"}`,
      at: c.ranAt, detail: c.evidence,
    });
  }

  // 7. The portal's "fully onboarded" while its own lists are not empty.
  // Every verifier claim that the Failed-Steps rollup made (stale or not).
  const rollupFailed = claims.filter(c => c.sources.includes("rollup"));
  if (r.onboardingFully === true && (rollupFailed.length > 0 || (r.missingRequired?.length ?? 0) > 0)) {
    out.push({
      check: "fully_onboarded_with_failures", step: "Overall",
      shows: "Onboarding · Completed Successfully: Yes",
      butShows: [rollupFailed.length ? `Failed Steps (${rollupFailed.length}): ${rollupFailed.map(c => c.step).join(", ")}` : "",
                 r.missingRequired?.length ? `Missing Steps (${r.missingRequired.length}): ${r.missingRequired.join(", ")}` : ""]
                .filter(Boolean).join(" · "),
      at: "", detail: r.onboardingStatusDetail ?? "",
    });
  }
  // Worst first (UI_MISMATCH_ORDER).
  return out.sort((a, b) => UI_MISMATCH_ORDER.indexOf(a.check) - UI_MISMATCH_ORDER.indexOf(b.check));
}

// ── Display helpers: enrichment time, step labels, the Onboarding tab in one cell ──
/**
 * Enrichment completion TIME for display. Prefers the Readiness-tab date (same source as
 * the gating status), falls back to the onboarding step's date. "(no timestamp)" when
 * NEITHER payload carries one — an unknown time, NOT evidence that enrichment never ran.
 */
export function enrichmentAtFor(r: PiRow | undefined, source: "readiness" | "onboarding" | "any" = "any"): string {
  // "" = the payload carried no date for that source.
  const rd = r?.readinessEnrichmentAt ?? "";
  const ob = r?.enrichmentStage2At ?? "";
  const pick = source === "readiness" ? rd : source === "onboarding" ? ob : (rd || ob);
  return pick || "(no timestamp)";
}

/**
 * How long enrichment took, in seconds — the SUM of every enrichment step's portal
 * "Time Elapsed (secs)". `undefined` when no enrichment step reports a duration (the
 * portal shows N/A), which is NOT the same as "took 0s". Rounded to 3dp because the
 * portal reports ms precision (0.076 · 0.165).
 */
export function enrichmentDurationSec(r: PiRow | undefined): number | undefined {
  const timed = (r?.enrichmentSteps ?? []).filter(s => s.elapsedSec != null);
  if (timed.length === 0) return undefined;
  return Math.round(timed.reduce((n, s) => n + (s.elapsedSec ?? 0), 0) * 1000) / 1000;
}

/**
 * Per-step enrichment timing breakdown for an Excel cell:
 *   "Enrichment Pipeline 0.076s (Success) · Enrichment Trigger Index 0.165s (Failed)"
 * A total alone would hide WHICH part of enrichment was slow or broke. "(no enrichment
 * steps)" when the payload has none at all.
 */
export function enrichmentTimingLabel(r: PiRow | undefined): string {
  const steps = r?.enrichmentSteps ?? [];
  if (steps.length === 0) return "(no enrichment steps)";
  return steps
    .map(s => `${s.stepName} ${s.elapsedSec != null ? `${s.elapsedSec}s` : "N/A"}${s.status ? ` (${s.status})` : ""}`)
    .join(" · ");
}

/**
 * Order the last test run against enrichment completion — the reason the times are worth
 * exporting. A test that ran BEFORE enrichment finished was testing an un-enriched store,
 * so its failure is STALE and a retest is warranted; a test that ran after is a real
 * regression. "" when either timestamp is unknown (never guess an ordering).
 */
export function enrichmentVsTest(r: PiRow | undefined): string {
  // Readiness date first (it is the gating source, §4), onboarding step date second.
  const enr = r?.readinessEnrichmentAt || r?.enrichmentStage2At || "";
  const tst = r?.testFinishedAt || "";
  if (!enr || !tst) return "";
  const e = new Date(enr).getTime(), t = new Date(tst).getTime();
  if (isNaN(e) || isNaN(t)) return "";
  // Rendered as "45m" / "3h 5m" / "2d 4h".
  const mins = Math.round(Math.abs(t - e) / 60000);
  const span = mins < 60 ? `${mins}m`
             : mins < 1440 ? `${Math.floor(mins / 60)}h ${mins % 60}m`
             : `${Math.floor(mins / 1440)}d ${Math.floor((mins % 1440) / 60)}h`;
  return t >= e
    ? `test ran ${span} AFTER enrichment — real regression`
    : `test ran ${span} BEFORE enrichment completed — STALE failure, retest`;
}

/**
 * Every onboarding step that is NOT Success — the portal's step table filtered to
 * `Failed` + `Skipped`. Failed first, then skipped. [] when the brand is clean.
 // Note: [] also when no PiRow — this helper is display-only and does not carry UNKNOWN;
 // callers that need to tell "not read" use stepGaps (undefined) instead.
 */
export function notOkSteps(r: PiRow | undefined): StepIssue[] {
  return [...(r?.failedSteps ?? []), ...(r?.skippedSteps ?? [])];
}

/** Portal-style local timestamp: "Aug 17, 2026, 12:52:25 PM". "" stays "". */
// Unparseable input is returned as-is (never blanked) so the cell still shows what the portal sent.
// Formatted in the HUB's local timezone, which is also what the portal tab shows the user.
export function fmtPortalTs(iso: string | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso);
  return d.toLocaleString("en-US", {
    month: "short", day: "numeric", year: "numeric",
    hour: "numeric", minute: "2-digit", second: "2-digit", hour12: true,
  });
}

/** Tab header "Overall Time Elapsed - Without Enrichment", in minutes: "0.33 mins" / "N/A". */
export function onboardingOverallLabel(r: PiRow | undefined): string {
  const s = r?.onboardingSecsNoEnrichment;
  return s == null ? "N/A" : `${(s / 60).toFixed(2)} mins`;
}

/**
 * The merchant's Onboarding tab reproduced in ONE Excel cell (multi-line — toggle Wrap
 * Text). Same order and wording as the portal so a row can be read without opening it:
 *
 *   Overall Time Elapsed - Without Enrichment: 0.33 mins
 *   Onboarding Start Time: Aug 17, 2026, 12:52:25 PM
 *   Onboarding incomplete - awaiting completion of all steps
 *   Webhook Registration | Success | 5.725s | Start: … | End: …
 *   Enrichment Pipeline  | Skipped | N/A
 *
 * `N/A` mirrors the portal exactly: no reported duration / no timestamp — never 0.
 */
export function onboardingTabView(r: PiRow | undefined): string {
  const steps = r?.allSteps ?? [];
  if (steps.length === 0) return "(no onboarding steps in payload)";
  const head = [
    `Overall Time Elapsed - Without Enrichment: ${onboardingOverallLabel(r)}`,
    `Onboarding Start Time: ${fmtPortalTs(r?.onboardingStartAt) || "N/A"}`,
    r?.onboardingComplete ? "Onboarding complete" : "Onboarding incomplete - awaiting completion of all steps",
  ];
  return [...head, ...steps.map(stepTabLine)].join("\n");
}

// ── The one step to fix (§8: the earliest failure is the blocker) ──────────────
/**
 * The ONE step to go fix. When several steps failed, the earliest in the onboarding
 * sequence wins: later failures are usually cascades of it (no ingestion ⇒ no index ⇒ no
 * enrichment), so fixing the first is what actually unblocks the merchant. Order is taken
 * from the payload's own step order (which is the order the Onboarding tab renders), and
 * a start timestamp overrides it when both steps carry one. `undefined` when nothing failed.
 */
export function primaryFailedStep(r: PiRow | undefined): StepIssue | undefined {
  const all = r?.failedSteps ?? [];
  if (all.length === 0) return undefined;
  // A verified-FALSE error is never the step to go fix. Drop them here only — the list
  // itself keeps every row (see StepIssue.verified) so no count moves; this picks WHICH
  // failure is presented as the blocker. If every failure is false, fall back to the raw
  // list rather than reporting "nothing to fix" on a merchant the portal shows red.
  const real   = all.filter(s => s.verified !== "stale");
  const failed = real.length ? real : all;
  if (failed.length === 1) return failed[0];
  // Payload order = the Onboarding tab's order; a start timestamp (ISO strings compare
  // lexically) overrides it when both steps have one. Unknown steps sort last (999).
  const order = new Map((r?.allSteps ?? []).map((s, i) => [s.stepName, i]));
  return [...failed].sort((a, b) => {
    if (a.startAt && b.startAt && a.startAt !== b.startAt) return a.startAt < b.startAt ? -1 : 1;
    return (order.get(a.stepName) ?? 999) - (order.get(b.stepName) ?? 999);
  })[0];
}

/**
 * "Enrichment Trigger Index — VectorIndex timeout after 30s (+2 more failed)" — the single
 * actionable cell: which step to resolve, why, and whether more failures sit behind it.
 * "" when the merchant has no failed step.
 */
export function stepToFix(r: PiRow | undefined): string {
  const s = primaryFailedStep(r);
  if (!s) return "";
  const all   = r?.failedSteps ?? [];
  // `extra` counts the remaining REAL failures (stale ones are reported separately).
  const false_ = all.filter(x => x.verified === "stale").length;
  const extra = all.length - false_ - 1;
  const why = (s.errorMessage ?? "").replace(/\s+/g, " ").trim();
  return `${s.stepName}${why ? ` — ${why}` : ` (${s.status || "Failed"})`}` +
    (extra > 0 ? ` (+${extra} more failed)` : "") +
    // Say how many of the reported errors were verified false, so the shrunken count
    // explains itself instead of looking like a step went missing.
    (false_ > 0 ? ` (${false_} false error${false_ > 1 ? "s" : ""} excluded)` : "");
}

// ── Double-verification read-outs (used by the export, the run log and the GUI) ──

/** Failures that survived double verification — `stale` (false) errors dropped. */
export function verifiedFailedSteps(r: PiRow | undefined): StepIssue[] {
  return (r?.failedSteps ?? []).filter(s => s.verified !== "stale");
}

/** Failures the verifier proved FALSE — reported so they can be filtered, never hidden. */
export function falseErrorSteps(r: PiRow | undefined): StepIssue[] {
  return (r?.failedSteps ?? []).filter(s => s.verified === "stale");
}

/**
 * The merchant's verification verdict for a filterable Excel column:
 *   "Verified — 2 confirmed" · "1 FALSE error excluded" · "1 disputed — needs a human"
 *   "Not verified" = the payload never analysed (fetch error) — UNKNOWN, not clean.
 */
export function verificationVerdict(r: PiRow | undefined): string {
  const v = r?.verify;
  // No report = payload never analysed → "Not verified" (UNKNOWN), never "Clean".
  if (!v) return "Not verified";
  if (v.claims.length === 0) return "Clean — no failure claims";
  const bits: string[] = [];
  if (v.confirmed)  bits.push(`${v.confirmed} confirmed`);
  if (v.stale)      bits.push(`${v.stale} FALSE`);
  if (v.disputed)   bits.push(`${v.disputed} disputed`);
  if (v.unverified) bits.push(`${v.unverified} unverified`);
  return bits.join(" · ");
}

/** "3 attempts · 2 stale step statuses" — "" when the payload describes one clean run. */
export function attemptNote(r: PiRow | undefined): string {
  return r?.verify?.attempt.note ?? "";
}

/**
 * Who has to act on a failure, and what the action is.
 *
 * ⚠ HEURISTIC, and deliberately visible as one. It is pattern-matching on the portal's
 * error text, which is not a documented taxonomy — the point is to turn a wall of raw
 * errors into "these N merchants are blocked on X, and X is owned by Y" so the blocked
 * work can be routed. Anything unmatched lands in `MerchantPortal Ops — triage` rather than
 * being guessed at. Order matters: the most specific pattern wins.
 */
/* (The doc above describes classifyBlocker below; BlockerOwner is its return shape.) */
export interface BlockerOwner { owner: string; action: string; actionable: boolean }

// ── classifyBlocker's rule table — an OWNER HINT, not the §1 ownership verdict ──
// Used as the "unconfirmed hint" on REVIEW rows (classifyIngestError) and the Owner column.
// First match wins; the haystack is "<stepName> <scannable error>". Examples:
//   "WooCommerce credentials not found"        → Merchant (client), re-OAuth
//   "blocked by Cloudflare … 403"              → Merchant (client), allowlist egress (CDN rule is
//                                                ABOVE the 401/403 rule on purpose)
//   "No products were uploaded … (processed 0)" → Merchant (client), publish products
//   "401 Unauthorized" / "invalid token"       → Merchant (client), reconnect the app
//   "Failed to validate storage resources"     → Index / Platform infra
//   "429 Too Many Requests"                    → Platform (throttling)
//   "timed out" / "502"                        → Platform (transient)
//   step "EnrichmentCompletion", no text match → Enrichment pipeline (the step NAME matches /enrich/)
//   anything else                              → "MerchantPortal Ops — triage"
// Unlike MERCHANT_INGEST_RULES this table is NOT origin-gated (a WooCommerce origin 502 reads
// "Platform (transient)" here) and is not restricted to ingestion steps — hence "hint".
const BLOCKER_RULES: Array<{ re: RegExp; owner: string; action: string; actionable: boolean }> = [
  { re: /woocommerce credentials not found|credentials not found/i,
    owner: "Merchant (client)", action: "Merchant must re-authorize (re-OAuth) the store — not fixable our side", actionable: false },
  // ⚠ ABOVE the 401/403 rule on purpose. A CDN challenge answers 403, but the request never
  // reached WooCommerce — the portal's own text says "merchant API credentials are not
  // implicated". Routing it to "reconnect the app" sends the merchant to fix a working
  // credential while the WAF keeps blocking us.
  { re: /cloudflare|cf-mitigated|cf-ray|bot protection|bot management|captcha|akamai|imperva|incapsula|sucuri|perimeterx|datadome|allowlist our egress/i,
    owner: "Merchant (client)", action: "CDN/WAF blocked the request before WooCommerce saw it — merchant must allowlist our egress", actionable: false },
  { re: /account (?:has been |is )?suspended|site suspended/i,
    owner: "Merchant (client)", action: "Hosting account suspended — merchant must restore the site with their host", actionable: false },
  { re: /non-?json payload|returned a non-?json/i,
    owner: "Merchant (client)", action: "Storefront answered with a page, not the WC REST API — cause UNDETERMINED; merchant must make the API answer", actionable: false },
  // "No products were uploaded for advertiser … (processed 0)". ⚠ ABOVE the 401/403 rule:
  // the sentence mentions credentials, and the auth rule's "store auth expired — reconnect
  // the app" would send a merchant to re-authorize a credential that may be working, when
  // the likely fix is publishing ACTIVE products to the app's sales channel.
  { re: /no products were (?:uploaded|ingested|imported|found|returned)|\(processed 0\)/i,
    owner: "Merchant (client)", action: "Store returned ZERO products — merchant must publish ACTIVE products to the app's sales channel; cause UNDETERMINED (the portal also names API access) — confirm our scopes before mailing", actionable: false },
  { re: /\b401\b|unauthor|\b403\b|forbidden|invalid[_ ]?token|access token/i,
    owner: "Merchant (client)", action: "Store auth expired/revoked — merchant reconnects the app", actionable: false },
  { re: /\b404\b|store not found|shop not found|does not exist|unavailable/i,
    owner: "Merchant (client)", action: "Store gone or unreachable — confirm the store is live", actionable: false },
  { re: /vectorindex|vector|storage resources|index creation/i,
    owner: "Index / Platform infra", action: "Index-infra failure — raise with the VectorIndex/index owners", actionable: true },
  { re: /\b429\b|rate.?limit|throttl/i,
    owner: "Platform (throttling)", action: "Throttled — back off and retrigger later", actionable: true },
  { re: /timeout|timed out|\b50[023]\b|internal server|service unavailable/i,
    owner: "Platform (transient)", action: "Transient/service error — retrigger the step", actionable: true },
  { re: /eligib/i,
    owner: "Advertiser Ops", action: "Advertiser eligibility — not a pipeline bug; Ops to confirm eligibility", actionable: true },
  { re: /enrich/i,
    owner: "Enrichment pipeline", action: "Enrichment step failed — retrigger; escalate to the enrichment owners if it repeats", actionable: true },
  { re: /webhook/i,
    owner: "MerchantPortal Ops", action: "Webhook registration — re-register via Merchant Fixer", actionable: true },
];

// Returns the first matching rule's owner/action; no match → "MerchantPortal Ops — triage".
export function classifyBlocker(stepName: string, errorText: string): BlockerOwner {
  // scannable(): the portal enumerates the causes it could NOT distinguish; matching on
  // that list would assign an owner off a possibility the portal never asserted.
  const hay = `${stepName} ${scannable(errorText)}`;
  for (const r of BLOCKER_RULES) {
    if (r.re.test(hay)) return { owner: r.owner, action: r.action, actionable: r.actionable };
  }
  return { owner: "MerchantPortal Ops — triage", action: "Unrecognised error — needs a human look (then add a rule)", actionable: true };
}

// ── Step gaps: every expected step that is not a clean Success ────────────────
//
// Measured against EXPECTED_STEPS (the portal's full step table). Per the 2026-08-24
// decision, EVERY non-Success state is a gap — including Skipped and a Success step whose
// Time Elapsed reads N/A. That is deliberately the widest net, so `severity` carries the
// triage order and the sheet stays workable: a Failed step and a cosmetic missing timing
// are both listed, but they never sort together.

/** Gap classes, most to least actionable (GAP_SEVERITY). `missing` = expected step with no row. */
export type StepGapKind = "failed" | "missing" | "no_status" | "skipped" | "na_timing";

/** Triage order — 1 is the most actionable. Drives the sheet's row order. */
export const GAP_SEVERITY: Record<StepGapKind, number> = {
  failed: 1, missing: 2, no_status: 3, skipped: 4, na_timing: 5,
};

// Human labels for the Step Gaps / Step Matrix "Kind" column.
const GAP_LABEL: Record<StepGapKind, string> = {
  failed:    "Failed",
  missing:   "MISSING (no row in the Onboarding tab)",
  no_status: "N/A — present but no status reported",
  skipped:   "Skipped (did not run)",
  na_timing: "Success, but Time Elapsed is N/A",
};

/** One non-clean expected step (or an unknown extra step) for one merchant. */
export interface StepGap {
  step:     string;       // the expected step's label, or the payload's own name for an extra
  kind:     StepGapKind;
  kindLabel: string;
  severity: number;
  status:   string;       // the step's own Status ("" when the step is missing entirely)
  elapsed:  string;       // the portal's own cell — a number or "N/A"
  detail:   string;       // error text, or why this is a gap
  extra:    boolean;      // in the payload but NOT in EXPECTED_STEPS
}

/**
 * Every expected step that is not a clean Success, plus any payload step the expected list
 * does not know about.
 *
 * `platform` gates the Shopify-only steps: WooCommerce merchants have no webhook
 * registration step, so reporting it missing there would manufacture a gap on every single
 * one of them. An EMPTY platform is treated as "cannot tell" and the Shopify-only steps are
 * skipped rather than assumed present — the same UNKNOWN rule used everywhere else.
 *
 * `undefined` (not `[]`) when there is no PiRow: nothing was read, so "no gaps" would be a
 * claim the data does not support.
 */
export function stepGaps(r: PiRow | undefined, platform = "", agentKind = ""): StepGap[] | undefined {
  // No PiRow, or a PiRow without a step table (fetch error) → UNKNOWN (undefined).
  // NB: an EMPTY allSteps array ([]) is "read, nothing there" → every expected step MISSING.
  if (!r || !r.allSteps) return undefined;
  const steps = r.allSteps;
  // Platform text from platformLabel(); "Non-Shopify (unknown)" / "" → Shopify-only steps skipped.
  const isShopify = /shopify/i.test(platform);
  // KNOWN content agent only. Blank ⇒ commerce expectations (the superset) so nothing hides.
  const isContent = /^\s*content\s*$/i.test(agentKind) || /wordpress/i.test(platform);
  const gaps: StepGap[] = [];
  const matched = new Set<StepIssue>();

  for (const e of EXPECTED_STEPS) {
    if (e.shopifyOnly && !isShopify) continue;   // absent by design (or platform unknown)
    if (e.commerceOnly && isContent) continue;   // content agent: 2-step pipeline by design
    // stepName is passed as both name and key, so a key-shaped stepName ("productIngestion") matches too.
    const s = steps.find(x => stepMatches(e, x.stepName, x.stepName));
    if (!s) {
      gaps.push({
        step: e.label, kind: "missing", kindLabel: GAP_LABEL.missing, severity: GAP_SEVERITY.missing,
        status: "", elapsed: "N/A", extra: false,
        detail: "the step has no row on the Onboarding tab at all — it never ran and never failed",
      });
      continue;
    }
    matched.add(s);
    const push = (kind: StepGapKind, detail: string) => gaps.push({
      step: e.label, kind, kindLabel: GAP_LABEL[kind], severity: GAP_SEVERITY[kind],
      status: s.status || "", elapsed: s.elapsedSec != null ? String(s.elapsedSec) : "N/A",
      detail, extra: false,
    });
    const st = (s.status || "").trim();
    const err = (s.errorMessage || "").replace(/\s+/g, " ").trim();

    // Present step: Failed → skipped → no status → Success-without-timing. A clean Success
    // with a duration produces no gap.
    if (/fail|error/i.test(st)) {
      // A verified-FALSE error is still listed (the portal shows it) but says so, so it is
      // not chased as a live failure. See verify.ts.
      push("failed", s.verified === "stale"
        ? `⚠ verified FALSE (superseded) — ${err || "no error text"}`
        : err || "no error text reported");
    } else if (isSkippedStatus(st)) {
      push("skipped", "the portal reports this step as Skipped — it did not run");
    } else if (!st) {
      push("no_status", "the payload carries this step but reports no status for it");
    } else if (s.elapsedSec == null) {
      // Success with no duration. Cosmetic on some steps (Brand Voice Configuration is
      // routinely N/A) — reported at the lowest severity, never mixed with real failures.
      push("na_timing", "the step reports Success but no Time Elapsed — the portal shows N/A");
    }
  }

  // Steps the payload carries that EXPECTED_STEPS does not know about. Reported so a
  // pipeline change surfaces here instead of silently widening "clean".
  // Second pass: payload steps EXPECTED_STEPS does not know ("extra"). Clean ones are not listed.
  for (const s of steps) {
    if (matched.has(s)) continue;
    if (EXPECTED_STEPS.some(e => stepMatches(e, s.stepName, s.stepName))) continue;
    const st = (s.status || "").trim();
    if (/^(success|succeeded|completed|complete)$/i.test(st) && s.elapsedSec != null) continue;
    const kind: StepGapKind = /fail|error/i.test(st) ? "failed"
      : isSkippedStatus(st) ? "skipped" : !st ? "no_status" : "na_timing";
    gaps.push({
      step: s.stepName, kind, kindLabel: GAP_LABEL[kind], severity: GAP_SEVERITY[kind],
      status: st, elapsed: s.elapsedSec != null ? String(s.elapsedSec) : "N/A", extra: true,
      detail: `not in the expected step list — ${(s.errorMessage || "").replace(/\s+/g, " ").trim() || "reported by the payload only"}`,
    });
  }

  return gaps.sort((a, b) => a.severity - b.severity || a.step.localeCompare(b.step));
}

// ── "Is there a missing step that is NOT enrichment?" ────────────────────────
//
// 2026-09-22, ops: *"need to figure if there is any missing steps except Enrichment"*.
// Two things drown that question out on a Merchant Testing worklist:
//
//   1. ENRICHMENT — Missing before Live is by design (the merchant sets their own rollout
//      %), so it is on almost every non-Live merchant and says nothing.
//   2. A step MISSING for the WHOLE FLEET. On the 2026-09-22 run, `Entry Point Creation`
//      and `Metadata Update` were MISSING for 1,267 of 1,267 merchants — including every
//      Shipped one. A step absent from EVERY payload is not 1,267 per-merchant gaps: it is
//      a step this pipeline no longer reports, and EXPECTED_STEPS is out of date.
//
// ⚠ It is DERIVED PER RUN, never hardcoded: the day the pipeline starts reporting that step
// again, it stops being fleet-wide on its own. And it is never silently dropped — the share
// is reported ("1267/1267, 100%") so a stale expectation surfaces instead of hiding.

/** A step whose MISSING is a property of the run, not of a merchant. */
export interface FleetWideMissingStep { step: string; missing: number; scanned: number; pct: number }

/**
 * Share of merchants ≥ which a MISSING step is treated as fleet-wide rather than as a
 * per-merchant gap. Deliberately just under 1: one merchant whose payload could not be read
 * must not keep a fleet-wide step out of the list.
 */
// 0.98 by default: a step MISSING for ≥98% of the merchants whose table was read.
export const FLEET_WIDE_MISSING_PCT = Number(process.env.MCP_FLEET_WIDE_MISSING_PCT || 0.98);

/** Enrichment-family steps — "Missing before Live is by design" applies to all of them. */
// Matches "Enrichment Pipeline", "EnrichmentCompletion", "Enrichment Trigger Index", …
export const ENRICHMENT_STEP_RE = /enrich/i;

/**
 * The steps that are MISSING for (almost) every merchant scanned. `scanned` counts only
 * merchants whose step table could be READ — a merchant with no gap list contributes
 * nothing either way, because "we could not look" is not evidence a step is present.
 */
export function fleetWideMissingSteps(
  perMerchantGaps: Array<StepGap[] | undefined>,
  minPct = FLEET_WIDE_MISSING_PCT,
): FleetWideMissingStep[] {
  // Only merchants whose gaps were computed (array, possibly []) count; undefined = unread.
  const read = perMerchantGaps.filter((g): g is StepGap[] => Array.isArray(g));
  if (read.length === 0) return [];
  const missingBy = new Map<string, number>();
  for (const gaps of read) {
    for (const g of gaps) if (g.kind === "missing") missingBy.set(g.step, (missingBy.get(g.step) ?? 0) + 1);
  }
  return [...missingBy.entries()]
    .map(([step, missing]) => ({ step, missing, scanned: read.length, pct: missing / read.length }))
    .filter(x => x.pct >= minPct)
    .sort((a, b) => b.pct - a.pct || a.step.localeCompare(b.step));
}

/**
 * One merchant's MISSING steps that are worth a human's time: not enrichment (by design
 * before Live) and not fleet-wide (a stale expectation, not this merchant's problem).
 *
 * `undefined` in ⇒ `undefined` out: no step table was read, so "no missing steps" would be
 * a claim the data does not support.
 */
export function missingStepsExcludingEnrichment(
  gaps: StepGap[] | undefined,
  fleetWide: ReadonlySet<string> = new Set(),
): StepGap[] | undefined {
  if (!gaps) return undefined;
  return gaps.filter(g =>
    g.kind === "missing" && !ENRICHMENT_STEP_RE.test(g.step) && !fleetWide.has(g.step));
}

/**
 * "Is enrichment this merchant's ONLY issue — and if not, what else remains?" One line per
 * remaining issue, using the same gates as `worstBlocker`: Fully Onboarded makes leftover
 * onboarding errors stale, verified-FALSE errors do not count, and Skipped is not a failure.
 * BrandVoice / ClientConfig and a test that really RAN and failed are other surfaces, so the
 * caller passes them in.
 *
 * Unread is never "Enrichment only": no PiRow or an unread step table answers UNKNOWN, and
 * an unread test verdict is named on the verdict itself.
 */
export function enrichmentOnlyCheck(
  r: PiRow | undefined,
  gaps: StepGap[] | undefined,
  fleetWide: ReadonlySet<string>,
  other: { brandVoiceMissing: boolean; clientConfigMissing: boolean; testFailed: boolean },
): { verdict: string; issues: string[] } {
  const issues: string[] = [];
  // Fully Onboarded (§4) → onboarding-derived failures/missing are not counted as issues.
  const trusted = isFullyOnboarded(r);
  if (!trusted) {
    for (const s of verifiedFailedSteps(r)) {
      if (ENRICHMENT_STEP_RE.test(s.stepName)) continue;
      const err = (s.errorMessage || "").replace(/\s+/g, " ").trim().slice(0, 180);
      issues.push(`Failed step: ${s.stepName}${s.verified === "disputed" ? " (disputed)" : ""}${err ? ` — ${err}` : ""}`);
    }
    const missing = missingStepsExcludingEnrichment(gaps, fleetWide) ?? [];
    if (missing.length) issues.push(`Missing steps: ${missing.map(g => g.step).join(" · ")}`);
  }
  if (other.brandVoiceMissing)   issues.push("BrandVoice not enabled");
  if (other.clientConfigMissing) issues.push("ClientConfig not enabled");
  if (other.testFailed)          issues.push("Test failed");

  // Any issue wins over UNKNOWN: the issues listed are real whatever else was unread.
  if (issues.length) return { verdict: "Other issues too", issues };
  if (!r) return { verdict: "UNKNOWN — not indexed", issues };
  if (!trusted && !gaps) return { verdict: "UNKNOWN — step table not read", issues };
  if (r.testUnavailable) return { verdict: "Enrichment only — test verdict UNKNOWN", issues };
  return { verdict: "Enrichment only", issues };
}

/** "2 failed · 1 missing · 1 skipped" — "" when every expected step is a clean Success. */
// (Orphaned doc line above: its function — the "2 failed · 1 missing" summary — is not
// directly below it; the Enrichment Not Started section was inserted in between.)
// ── Enrichment Not Started — index or enrichment? (2026-11-10, ops) ──────────────────────
//
// "Enrichment Not Started / Missing AdvertiserEnrichmentConfig is the next big issue. It is
// either an index or an enrichment issue, and the two teams blame each other. They may show
// Skipped / already in summary but readiness is not green." One row per merchant, with the
// evidence of BOTH sides side by side, so the row says whose it is instead of a person.

/** Whose side an Enrichment-Not-Started merchant is stuck on (enrichmentStallOf). UNKNOWN is never a side. */
export type EnrichmentStallSide = "INDEX" | "ENRICHMENT" | "EXPECTED" | "UNKNOWN";

/** One row of the `EnrichmentStage2 Issues` "Not Started — Whose Side?" columns. */
export interface EnrichmentStall {
  side: EnrichmentStallSide;
  why: string;          // one sentence, never blank
  evidence: string;     // verbatim error / skip text the verdict rests on ("" = none to quote)
  aec: string;          // AdvertiserEnrichmentConfig: MISSING · not missing · UNKNOWN
  index: string;        // the product-index verdict + its steps, as the portal shows them
  enrichSteps: string;  // every enrichment-named step, status verbatim
  inSummarySkips: number;
}

// Normalised rollup name of the AdvertiserEnrichmentConfig step (norm("AdvertiserEnrichmentConfig")).
const AEC_RE         = /^advertiserenrichmentconfig$/;
// Normalised names of the index-side steps: ingestion + both index-creation steps.
const INDEX_STEP_RE  = /productingestion|productindexcreation|milvusproductindexcreation/;

/**
 * Is the PRODUCT INDEX blocking enrichment? THE index-side rule — `enrichmentStallOf` and
 * `enrichSkipCheck` both read it, so "index blocked" cannot mean two things.
 * `undefined` = could not be judged (no PiRow / onboarding payload unreadable — §0: never
 * "not blocked") · `null` = index built, not blocking · object = blocked, and why.
 */
export function indexBlockOf(r: PiRow | undefined): { why: string; evidence: string } | null | undefined {
  // Payload unread (no row / unknown / fetch_error) → UNKNOWN.
  if (!r || r.verdict === "unknown" || r.verdict === "fetch_error") return undefined;
  // A verified (non-stale) failure on an ingestion/index step counts as an index block.
  const idxFailed = verifiedFailedSteps(r).find(s => INDEX_STEP_RE.test(norm(s.stepName)) && s.verified !== "stale");
  if (r.verdict === "failed" || r.verdict === "not_reached" || idxFailed) {
    const step = idxFailed?.stepName ?? (r.verdict === "not_reached" ? "ProductIngestion (upstream)" : "productIndexCreation");
    return { why: `Product index NOT built — ${step} ${r.verdict === "not_reached" ? "never reached" : "failed"}; enrichment has nothing to run on`,
             evidence: (idxFailed?.errorMessage || r.errorDetails || "").replace(/\s+/g, " ").trim() };
  }
  // Index step listed in the portal's missing-steps rollup → never ran.
  const idxMissing = (r.missingRequired ?? []).filter(m => INDEX_STEP_RE.test(norm(m)));
  if (idxMissing.length) {
    return { why: `Index step MISSING (never ran): ${idxMissing.join(", ")} — enrichment has nothing to run on`, evidence: "" };
  }
  // null = index built (or at least nothing says otherwise) → not the blocker.
  return null;
}

// ── The Enrichment tab (Stage 1 / 2 / 3) ───────────────────────────────────────
// Functions here read PiRow.enrichTab: undefined = tab not read (UNKNOWN), null = HTTP 404
// "No enrichment config found" (NO CONFIG — a real answer), object = per-stage status.
//
// 2026-11-23 (ops: "make sure Enrichment Skipped merchants are not blocked by an index issue,
// and check the Enrichment tab for a Stage 2 or 3 failure"). Source: the portal's own
// Enrichment tab call, `GET /portal-api/merchants/enrichment-config?advertiserId=` — 404 "No enrichment
// config found for advertiser" when the AdvertiserEnrichmentConfig does not exist. The
// fleet-wide `/portal-api/enrichment-configs/list` answers 504 ENRICHMENT_QUERY_TIMEOUT, so it is
// read per merchant. Stage 2 / 3 carry NO failure reason — only failedCount + lastFailedAt;
// `stage1FailureReason` is the only reason field. And the portal's `overallEnrichmentStatus`
// can read "Completed" with Stage 2 Failed (jnjc6j-xp, 2026-11-23) — so stages are judged
// one by one and the overall field is reported, never trusted.

/** One stage row of the Enrichment tab (Stage 1/2/3, Categorization, Collections Enrichment). */
export interface EnrichStage {
  name:          string;   // "Stage 1" · "Stage 2" · "Stage 3" · "Categorization" · "Collections Enrichment"
  status:        string;   // verbatim currentStatus ("" = absent)
  failedCount:   number;
  lastFailedAt:  string;
  lastCompletedAt: string;
  products?:     number;
  /** The stage's own failureReason (overallStatusJson), else the top-level stage1FailureReason for Stage 1; "" = none given. */
  reason:        string;
}
/** The parsed Enrichment tab for one merchant (see parseEnrichmentTab). */
export interface EnrichmentTab {
  overall:  string;   // overallEnrichmentStatus, verbatim — reported, not trusted
  current:  string;   // currentEnrichmentStage
  stage1FailureReason: string;
  stages:   EnrichStage[];
  updatedAt: string;
}

// [lower-cased key in overallStatusJson, display name] — also the display order.
const ENRICH_STAGE_NAMES: [string, string][] = [
  ["categorization", "Categorization"], ["stage 1", "Stage 1"], ["stage 2", "Stage 2"],
  ["stage 3", "Stage 3"], ["collections enrichment", "Collections Enrichment"],
];

/** The enrichment-config payload → `EnrichmentTab`. `undefined` for a shape it cannot read. */
export function parseEnrichmentTab(json: unknown): EnrichmentTab | undefined {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const o = json as any;
  // Not an object → undefined (caller records enrichTabError; the tab stays UNKNOWN).
  if (!o || typeof o !== "object" || Array.isArray(o)) return undefined;
  // Per-stage detail lives in overallStatusJson (or rawConfig.overallStatus); keys are matched
  // case-insensitively. The flat stageNStatus fields are a fallback for Stage 1-3 status only.
  const os_ = o.overallStatusJson ?? o.rawConfig?.overallStatus ?? {};
  const byKey = new Map<string, any>(Object.entries(os_).map(([k, v]) => [k.toLowerCase().trim(), v])); // eslint-disable-line @typescript-eslint/no-explicit-any
  const flat: Record<string, string> = { "stage 1": o.stage1Status, "stage 2": o.stage2Status, "stage 3": o.stage3Status };
  const stages: EnrichStage[] = [];
  for (const [key, name] of ENRICH_STAGE_NAMES) {
    const s = byKey.get(key);
    const status = String(s?.currentStatus ?? flat[key] ?? "").trim();
    // Stage absent from both shapes → not listed (never an invented "blank" stage).
    if (!s && !status) continue;
    const n = Number(s?.enrichedProductCount);
    stages.push({
      name, status,
      // Missing / non-numeric failedCount reads 0.
      failedCount: Number(s?.failedCount) || 0,
      lastFailedAt: String(s?.lastFailedAt ?? ""),
      lastCompletedAt: String(s?.lastCompletedAt ?? ""),
      products: Number.isFinite(n) ? n : undefined,
      reason: String(s?.failureReason ?? (key === "stage 1" ? o.stage1FailureReason ?? "" : "") ?? "").trim(),
    });
  }
  // Object with no stages and no overall field → shape not recognised → UNKNOWN.
  if (!stages.length && o.overallEnrichmentStatus === undefined) return undefined;
  return {
    overall: String(o.overallEnrichmentStatus ?? ""), current: String(o.currentEnrichmentStage ?? ""),
    stage1FailureReason: String(o.stage1FailureReason ?? ""), stages, updatedAt: String(o.updatedAt ?? o.lastEnrichmentUpdatedAt ?? ""),
  };
}

// Exact-word status tests: "Failed" only; queued/in progress/started/running; "Completed" only.
const isFailedStatus  = (s: string) => /^failed$/i.test(s.trim());
const isRunningStatus = (s: string) => /^(queued|inprogress|in progress|started|running)$/i.test(s.trim());
const isDoneStatus    = (s: string) => /^completed$/i.test(s.trim());
// "Stage 1" / "Stage 2" / "Stage 3" (not Categorization / Collections Enrichment).
const CORE_STAGE_RE   = /^stage [123]$/i;

/** Stages that read Failed RIGHT NOW (Stage 1/2/3 first). A recovered failure is not here — see `enrichRecoveredFailures`. */
export function enrichStageFailures(t: EnrichmentTab | null | undefined): EnrichStage[] {
  return (t?.stages ?? []).filter(s => isFailedStatus(s.status))
    // Core stages (1-3) sort before Categorization / Collections.
    .sort((a, b) => Number(!CORE_STAGE_RE.test(a.name)) - Number(!CORE_STAGE_RE.test(b.name)));
}
/** Stages that failed before and have since moved on (failedCount > 0, not Failed now). Reported, not a blocker. */
export function enrichRecoveredFailures(t: EnrichmentTab | null | undefined): EnrichStage[] {
  return (t?.stages ?? []).filter(s => s.failedCount > 0 && !isFailedStatus(s.status));
}

/**
 * Did this stage fail BEFORE the product index was last (re)built? 2026-11-23, ops sample
 * 68qerr-s0: Stage 1 failed 09:40 "No catalog source (Azure Search or VectorIndex) found"; the index
 * was rebuilt that evening; every enrichment trigger since is discarded `already_triggered`
 * because the config's overall reads Completed. The failure is STALE — the index it could not
 * find exists now — and a retrigger cannot clear it: the config needs a reset.
 * Returns the index step + its end time when it ended after the failure; null when it did not
 * (or nothing is dated — never guessed).
 */
export function enrichFailurePredatesIndex(r: PiRow | undefined, st: EnrichStage): { step: string; at: string } | null {
  // Undated failure → null (never guessed as stale).
  const failedAt = Date.parse(st.lastFailedAt || "");
  if (!Number.isFinite(failedAt)) return null;
  let best: { step: string; at: string; t: number } | null = null;
  // Latest Completed/Success index step whose END is after the failure.
  for (const s of r?.allSteps ?? []) {
    if (!INDEX_STEP_RE.test(norm(s.stepName)) || !/^(completed|success)$/i.test(String(s.status ?? "").trim())) continue;
    const t = Date.parse(s.endAt || "");
    if (Number.isFinite(t) && t > failedAt && (!best || t > best.t)) best = { step: s.stepName, at: s.endAt!, t };
  }
  return best ? { step: best.step, at: best.at } : null;
}

/** Stages failing NOW that failed before the index last completed — the "reset, don't retrigger" set. */
export function enrichStaleFailures(r: PiRow | undefined): EnrichStage[] {
  return enrichStageFailures(r?.enrichTab).filter(s => enrichFailurePredatesIndex(r, s) !== null);
}

/** The STAGE FAILED sentence — shared by `enrichSkipCheck` and `enrichmentStallOf`, so both sheets say the same thing. */
export function enrichStageFailureWhy(r: PiRow | undefined, t: EnrichmentTab, fails: EnrichStage[]): string {
  const parts = fails.map(s => {
    const pre = enrichFailurePredatesIndex(r, s);
    return `${s.name} FAILED${s.reason ? ` ("${s.reason}")` : ""}`
      + (pre ? ` — STALE: it failed ${fmtPortalTs(s.lastFailedAt) || s.lastFailedAt}, BEFORE ${pre.step} completed ${fmtPortalTs(pre.at) || pre.at}; the catalog exists now, but the pipeline will not re-run the stage — RESET the enrichment config (a retrigger is discarded)` : "");
  });
  return `Index is built; Enrichment tab shows ${parts.join("; ")}`
    + (isDoneStatus(t.overall) ? ` (portal overall still reads ${t.overall})` : "");
}

/**
 * The `Enrichment Failure Reason` column — the portal's verbatim reason per stage FAILED now,
 * kept out of the Stages cell so it can be filtered on its own. UNKNOWN when the tab was not
 * read; "" when read and nothing failed; "(no reason given — Stage N failed)" for a failed stage the portal left
 * blank (Stage 2 / 3 usually carry none).
 */
export function enrichmentFailureReasonCell(r: Pick<PiRow, "enrichTab" | "enrichTabError"> | undefined): string {
  // Unread → UNKNOWN (with the read error); null (NO CONFIG) and no failures → "".
  if (!r || r.enrichTab === undefined) return `UNKNOWN — Enrichment tab not read${r?.enrichTabError ? ` (${r.enrichTabError})` : ""}`;
  // The reason ALONE — verbatim, so a filter on the text finds it. Which stage is in the Stages cell.
  const reasons = enrichStageFailures(r.enrichTab).map(s => s.reason || `(no reason given — ${s.name} failed)`);
  return [...new Set(reasons)].join(" · ");
}

/** One cell: every stage's status, failures flagged, the portal's own overall beside it. */
export function enrichmentTabLabel(r: Pick<PiRow, "enrichTab" | "enrichTabError"> | undefined): string {
  // Three readings kept apart: UNKNOWN (not read) · NO CONFIG (404) · stage list.
  if (!r || r.enrichTab === undefined) return `UNKNOWN — Enrichment tab not read${r?.enrichTabError ? ` (${r.enrichTabError})` : ""}`;
  if (r.enrichTab === null) return "NO CONFIG — the Enrichment tab has no AdvertiserEnrichmentConfig";
  const t = r.enrichTab;
  const st = t.stages.map(s => {
    const f = isFailedStatus(s.status) ? `✖ FAILED${s.failedCount ? ` ×${s.failedCount}` : ""}${s.lastFailedAt ? ` @ ${fmtPortalTs(s.lastFailedAt) || s.lastFailedAt}` : ""}`
      : `${s.status || "(blank)"}${s.failedCount ? ` (failed ×${s.failedCount} before)` : ""}`;
    return `${s.name}: ${f}`;
  }).join(" · ");
  const fails = enrichStageFailures(t);
  const contradict = fails.length && isDoneStatus(t.overall) ? ` ⚠ portal overall reads ${t.overall} while ${fails.map(s => s.name).join(", ")} FAILED` : "";
  return `${st} — overall ${t.overall || "(blank)"}${t.current ? `, current ${t.current}` : ""}${contradict}`;
}

/** enrichSkipCheck verdicts — first match wins, in the order documented on enrichSkipCheck. */
export type EnrichSkipCheckVerdict =
  "INDEX BLOCKED" | "STAGE FAILED" | "NO CONFIG" | "RUNNING" | "COMPLETED" | "NOT STARTED" | "UNKNOWN";
/** The `Enrichment Skipped (Discussion)` sheet's check columns for one merchant. */
export interface EnrichSkipCheck {
  verdict:      EnrichSkipCheckVerdict;
  why:          string;
  /** "Yes — …" · "No — index built" · "UNKNOWN — …" — the index answer on its own, whatever the verdict. */
  indexBlocked: string;
  /** Stages failing now, e.g. "Stage 2 (×1 @ …)"; "" = none; UNKNOWN when the tab was not read. */
  stageFailure: string;
}

/**
 * For a merchant whose enrichment trigger was SKIPPED: is it actually blocked by the INDEX,
 * and does the Enrichment tab show a Stage failure? First match wins — the index is upstream:
 *   UNKNOWN        — onboarding payload not read (index cannot be judged), or the index is
 *                    built but the Enrichment tab could not be read. Never a verdict (§0).
 *   INDEX BLOCKED  — `indexBlockOf` — the skip is a symptom; fix the index first.
 *   NO CONFIG      — Enrichment tab 404: no AdvertiserEnrichmentConfig exists.
 *   STAGE FAILED   — a stage reads Failed now (Stage 2 / 3 named). A skip reason like
 *                    `already_triggered` is then HIDING a failure — a retrigger is discarded.
 *   RUNNING        — a stage is Queued / In Progress: the skip is the pipeline saying "busy".
 *   COMPLETED      — Stage 1-3 all Completed: the skip is harmless (it was already done).
 *   NOT STARTED    — nothing ran and nothing failed.
 */
export function enrichSkipCheck(r: PiRow | undefined): EnrichSkipCheck {
  const ib = indexBlockOf(r);
  // The index answer is computed for every merchant, whatever the final verdict.
  const indexBlocked = ib === undefined ? `UNKNOWN — ${!r ? "not indexed" : "onboarding payload not read"}`
    : ib ? `Yes — ${ib.why}` : "No — index built";
  const t = r?.enrichTab;
  const fails = enrichStageFailures(t);
  const stageFailure = t === undefined ? `UNKNOWN — Enrichment tab not read${r?.enrichTabError ? ` (${r.enrichTabError})` : ""}`
    : fails.map(s => `${s.name}${s.failedCount ? ` ×${s.failedCount}` : ""}${s.lastFailedAt ? ` @ ${fmtPortalTs(s.lastFailedAt) || s.lastFailedAt}` : ""}`
        + (s.reason ? ` — ${s.reason}` : "")).join(" · ");
  const out = (verdict: EnrichSkipCheckVerdict, why: string): EnrichSkipCheck => ({ verdict, why, indexBlocked, stageFailure });

  // Decision ladder (first match wins) — matches the doc comment above.
  if (ib === undefined) return out("UNKNOWN", "The onboarding payload was not read — cannot tell whether the index is blocking");
  if (ib) return out("INDEX BLOCKED", `${ib.why}. The skip is a symptom — fix the index first${fails.length ? ` (the Enrichment tab ALSO shows ${fails.map(s => s.name).join(", ")} failed)` : ""}`);
  if (t === undefined) return out("UNKNOWN", "Index is built, but the Enrichment tab could not be read — a Stage failure could not show here");
  if (t === null) return out("NO CONFIG", "Index is built, but the Enrichment tab has no AdvertiserEnrichmentConfig — enrichment cannot run; a retrigger is discarded");
  if (fails.length) {
    const core = fails.filter(s => CORE_STAGE_RE.test(s.name)).map(s => s.name);
    return out("STAGE FAILED", `${enrichStageFailureWhy(r, t, fails)}`
      + ` — the skip is hiding a real failure${core.length ? "" : " outside Stage 1-3"}; escalate the stage, a retrigger is discarded`);
  }
  const running = t.stages.filter(s => isRunningStatus(s.status));
  if (running.length) return out("RUNNING", `Index is built; ${running.map(s => `${s.name} ${s.status}`).join(", ")} — the skip means the pipeline is already on it`);
  const core = t.stages.filter(s => CORE_STAGE_RE.test(s.name));
  // COMPLETED needs all three core stages present AND Completed; fewer stages → NOT STARTED.
  if (core.length === 3 && core.every(s => isDoneStatus(s.status))) {
    return out("COMPLETED", "Index is built; Stage 1-3 all Completed — the skip is harmless (enrichment already done)");
  }
  return out("NOT STARTED", `Index is built; no stage failed, none running (${core.map(s => `${s.name} ${s.status || "blank"}`).join(", ") || "no stages"}) — enrichment has not run`);
}

/**
 * Is this merchant stuck before enrichment, and on WHICH side? `null` = not a member.
 *
 * Member = Readiness is NOT green (`readiness` ≠ Completed — the caller passes the export's
 * one enrichment verdict, `enrichmentVerdictFor`) AND any of: Readiness Missing (null /
 * NotStarted) · `AdvertiserEnrichmentConfig` in the portal's missing-steps rollup · the
 * pipeline answered a trigger with `enrichment_already_in_summary`.
 *
 * Side, first match wins — the index is upstream, so it is judged first:
 *   UNKNOWN    — no PiRow, or the onboarding payload was unreadable (§0: never a side)
 *   INDEX      — the product index failed / was not reached, or an index step is MISSING
 *   ENRICHMENT — the index is BUILT and: AEC missing · "already in summary" while Readiness
 *                is not green · an enrichment step failed · triggers discarded · or nothing
 *                at all explains it (Discussion read) → never started
 *   EXPECTED   — index built, nothing else wrong, merchant not live (no rollout applied > 0)
 */
export function enrichmentStallOf(
  r: PiRow | undefined, readiness: "Completed" | "Failed" | "InProgress" | "Missing", state: string,
): EnrichmentStall | null {
  // Readiness green → not a stalled merchant (null = not a member, not "clean").
  if (readiness === "Completed") return null;
  const missing   = (r?.missingRequired ?? []).map(norm);
  const aecMiss   = missing.some(m => AEC_RE.test(m));
  const skips     = r?.enrichSkips ?? [];
  const inSummary = skips.filter(s => /already_in_summary/i.test(s.reason));
  // Membership: Readiness Missing, OR AEC missing in the rollup, OR an already-in-summary skip.
  if (readiness !== "Missing" && !aecMiss && !inSummary.length) return null;

  const clean = (s: string) => s.replace(/\s+/g, " ").trim();
  const stepLine = (s: StepIssue) =>
    `${s.stepName}: ${s.status || "?"}${s.errorMessage ? ` — ${clean(s.errorMessage).slice(0, 160)}` : ""}`;
  // missingRequired undefined = rollup not read → UNKNOWN (never "not missing").
  const aec = !r || r.missingRequired === undefined ? "UNKNOWN — rollup not read"
    : aecMiss ? "MISSING" : "not missing";
  const idxSteps = (r?.allSteps ?? []).filter(s => INDEX_STEP_RE.test(norm(s.stepName)));
  const idxMissing = (r?.missingRequired ?? []).filter(m => INDEX_STEP_RE.test(norm(m)));
  const index = !r ? "UNKNOWN — not indexed"
    : [`${r.verdict}${r.statusLabel ? ` (${clean(r.statusLabel)})` : ""}`,
       ...idxSteps.map(stepLine), ...idxMissing.map(m => `${m}: MISSING`)].join("\n");
  const enrichSteps = (r?.enrichmentSteps ?? []).map(stepLine).join("\n")
    || (r ? "no enrichment step in the payload" : "UNKNOWN — not indexed");
  const base = { aec, index, enrichSteps, inSummarySkips: inSummary.length };
  const out = (side: EnrichmentStallSide, why: string, evidence = ""): EnrichmentStall =>
    ({ side, why, evidence: clean(evidence), ...base });

  // Side ladder (first match wins): UNKNOWN → INDEX → ENRICHMENT (AEC / in-summary / tab stage
  // failed / step failed / discarded triggers) → EXPECTED (not live) → UNKNOWN (Discussion
  // unread) → ENRICHMENT (never started).
  if (!r) return out("UNKNOWN", "Not covered by the index run — neither side's evidence was read");
  if (r.verdict === "unknown" || r.verdict === "fetch_error") {
    return out("UNKNOWN", "Onboarding payload could not be read — neither side can be judged", r.errorDetails || r.statusLabel);
  }

  // INDEX — upstream of enrichment: no index, nothing to enrich.
  const ib = indexBlockOf(r);
  if (ib) return out("INDEX", ib.why, ib.evidence);

  // The index is built (verdict pass) — from here on it is the enrichment side.
  const rd = r.readinessEnrichmentStatus === undefined ? "(Readiness not read)" : (r.readinessEnrichmentStatus || "null");
  const lastSkip = inSummary[0];
  if (aecMiss) {
    return out("ENRICHMENT",
      `Index is BUILT but AdvertiserEnrichmentConfig was never created (MISSING in the portal rollup) — enrichment cannot start without it`
        + (inSummary.length ? `; the pipeline also answered ${inSummary.length} trigger(s) with "already in summary" while Readiness reads ${rd}` : ""),
      lastSkip?.text ?? "");
  }
  if (inSummary.length) {
    return out("ENRICHMENT",
      `Pipeline says "enrichment_already_in_summary" (×${inSummary.length}, latest ${fmtPortalTs(lastSkip.ts) || lastSkip.ts}) but Readiness reads ${rd} — the two disagree; a retrigger is discarded`,
      lastSkip.text);
  }
  // The Enrichment tab's own per-stage status (2026-11-23) — a failed stage is the most specific
  // answer there is, and the onboarding steps can read InProgress/Started over it (68qerr-s0).
  const tabFails = enrichStageFailures(r.enrichTab);
  if (r.enrichTab && tabFails.length) {
    return out("ENRICHMENT", enrichStageFailureWhy(r, r.enrichTab, tabFails),
      tabFails.map(s => s.reason).filter(Boolean).join(" · "));
  }
  const enrFailed = (r.enrichmentSteps ?? []).find(s => /fail/i.test(s.status));
  if (enrFailed) {
    return out("ENRICHMENT", `Index is BUILT; enrichment step ${enrFailed.stepName} reads ${enrFailed.status}`, enrFailed.errorMessage);
  }
  const noOp = skips.find(s => isNoOpSkipReason(s.reason));
  if (noOp) {
    return out("ENRICHMENT", `Index is BUILT; triggers are discarded (reason: ${noOp.reason}) while Readiness reads ${rd}`, noOp.text);
  }
  const live = /^(shipped|flighting)$/i.test(String(state ?? "").trim());
  const pct = rolloutPercent(r);
  // Not live AND no rollout > 0 applied → by design (§4: enrichment Missing before Live).
  // rollout undefined (Discussion unread) also lands here and the text says UNKNOWN.
  if (!live && !(typeof pct === "number" && pct > 0)) {
    return out("EXPECTED", `Index is BUILT; not live (${String(state ?? "").trim() || "state blank"}, rollout ${pct === undefined ? "UNKNOWN" : pct === null ? "not applied" : `${pct}%`}) — enrichment runs once the merchant ships`);
  }
  if (!r.discussionRead) {
    return out("UNKNOWN", `Index is BUILT, Readiness reads ${rd}, but the Discussion was NOT read — a skip reason could not show here`);
  }
  return out("ENRICHMENT", `Index is BUILT, merchant is live, nothing blocks — enrichment was simply never started (Readiness ${rd}): RETRIGGER enrichment`);
}

/** "2 failed · 1 missing · 1 skipped" for a merchant's gaps — "not indexed" when undefined
 *  (UNKNOWN), "" when read and clean. (Its original doc line sits above the Enrichment Not
 *  Started banner, further up.) */
export function stepGapSummary(gaps: StepGap[] | undefined): string {
  if (gaps === undefined) return "not indexed";
  if (gaps.length === 0) return "";
  const order: StepGapKind[] = ["failed", "missing", "no_status", "skipped", "na_timing"];
  const n = (k: StepGapKind) => gaps.filter(g => g.kind === k).length;
  return order.filter(k => n(k) > 0).map(k => `${n(k)} ${k.replace("_", " ")}`).join(" · ");
}

/** Filter value for "does this brand have any failed/skipped step?" — Clean / N failed · M skipped. */
// Stale (verified-FALSE) failures are subtracted from "failed" but reported on their own.
// Note: no PiRow also reads "Clean" here — display-only; UNKNOWN is carried by other columns.
export function stepHealth(r: PiRow | undefined): string {
  const s     = r?.skippedSteps?.length ?? 0;
  const false_ = falseErrorSteps(r).length;
  const f      = (r?.failedSteps?.length ?? 0) - false_;   // failures that survived verification
  if (f === 0 && s === 0 && false_ === 0) return "Clean";
  return [
    f ? `${f} failed` : "",
    // Never folded into "Clean": the portal still shows these, and a reader who sees the
    // error on the tab needs the row to say WHY the tool is not counting it.
    false_ ? `${false_} false${f === 0 ? " (no real failure)" : ""}` : "",
    s ? `${s} skipped` : "",
  ].filter(Boolean).join(" · ");
}

/**
 * Run-level counts over the PiRows (→ PiStats). Each UNKNOWN class is counted on its own
 * line: webhookUnknown excludes skipped checks (webhookNotChecked), testNotRun excludes
 * unreadable verdicts (testUnavailable), adIdsNotVerified counts rows with no verify report.
 * merchantIngestBlocker is recomputed per counter (3× per row) — fine at fleet size.
 */
export function summarize(results: PiRow[]): PiStats {
  return {
    total:             results.length,
    failed:            results.filter(r => r.verdict === "failed").length,
    fetchErrors:       results.filter(r => r.verdict === "fetch_error").length,
    passed:            results.filter(r => r.verdict === "pass").length,
    notReached:        results.filter(r => r.verdict === "not_reached").length,
    ingestionBlocked:  results.filter(r => r.verdict === "not_reached" && (r.failedSteps ?? []).some(s => /ingest/i.test(s.stepName))).length,
    unknown:           results.filter(r => r.verdict === "unknown").length,
    stepFailures:      results.reduce((n, r) => n + (r.failedSteps?.length ?? 0), 0),
    stepSkips:         results.reduce((n, r) => n + (r.skippedSteps?.length ?? 0), 0),
    adIdsWithSkips:    results.filter(r => (r.skippedSteps?.length ?? 0) > 0).length,
    adIdsMissingSteps: results.filter(r => (r.missingRequired?.length ?? 0) > 0).length,
    webhookRegistered: results.filter(r => r.webhookVerdict === "registered").length,
    webhookMissing:    results.filter(r => r.webhookVerdict === "missing").length,
    webhookUnknown:    results.filter(r => r.webhookVerdict === "unknown" && !r.webhookSkipped).length,
    webhookNa:         results.filter(r => r.webhookVerdict === "na").length,
    webhookNotChecked: results.filter(r => r.webhookSkipped).length,
    clientBlocked:     results.filter(isClientBlocked).length,
    merchantBlocked:   results.filter(isMerchantBlocked).length,
    merchantIngest:    results.filter(r => merchantIngestBlocker(r) !== undefined).length,
    merchantIngestUndetermined: results.filter(r => merchantIngestBlocker(r)?.determined === false).length,
    testPass:          results.filter(r => r.testStatus === "pass").length,
    testFail:          results.filter(r => r.testStatus === "fail").length,
    testNotRun:        results.filter(r => r.testStatus === "not_run" && !r.testUnavailable).length,
    testUnavailable:   results.filter(r => !!r.testUnavailable).length,
    testNotFetched:    results.filter(r => r.testStatus === undefined).length,
    vClaims:           results.reduce((n, r) => n + (r.verify?.claims.length ?? 0), 0),
    vConfirmed:        results.reduce((n, r) => n + (r.verify?.confirmed  ?? 0), 0),
    vFalse:            results.reduce((n, r) => n + (r.verify?.stale      ?? 0), 0),
    vDisputed:         results.reduce((n, r) => n + (r.verify?.disputed   ?? 0), 0),
    vUnverified:       results.reduce((n, r) => n + (r.verify?.unverified ?? 0), 0),
    adIdsWithFalse:    results.filter(r => (r.verify?.stale    ?? 0) > 0).length,
    adIdsWithDisputed: results.filter(r => (r.verify?.disputed ?? 0) > 0).length,
    adIdsMultiAttempt: results.filter(r => (r.verify?.attempt.attempts ?? 0) > 1).length,
    // A row with NO report is UNKNOWN, not verified-clean — counted so the run log can
    // say how much of the population the verification actually covered.
    adIdsNotVerified:  results.filter(r => !r.verify).length,
  };
}

// ── Enrichment ───────────────────────────────────────────────────────────────────
// The index run: per-merchant fetch of onboarding-summary (+ readiness, discussion,
// enrichment tab), then the webhook phase. This is the only place PiRows are built.

/**
 * Connect over CDP and fetch+classify onboarding summaries for each adID.
 * Emits per-row progress under `ns`. Returns the full row set (or a fatal reason
 * if the authenticated session is unreachable).
 */
/*
 * (enrichProductIndex — expanded for review.) Called by mcp-validation.ts launchIndexRun
 * for the in-scope adIDs of a dataset. Per adID: onboarding-summary → classify +
 * analyzeSteps; readiness → enrichment status/date (and the verify re-run for Stage 2);
 * discussion (for testStatusFor and whatever else needs history) → tests, triggers, skips,
 * clearance, rollout, block revert, bug-fix stay; enrichment-config → enrichTab. Then
 * fetchWebhookStatuses over every adID (unless tuning.skipWebhooks). Rows are written into
 * `results[idx]` so the order matches `adIds`; a cancelled run returns what it has.
 * `fatal` is set only when the CDP session cannot be reached / is not signed in.
 */
/** The index run, holding the debug Chrome for its whole life so shadow mode never closes it underneath (2026-12-23). */
export async function enrichProductIndex(opts: Parameters<typeof enrichProductIndexRun>[0]): ReturnType<typeof enrichProductIndexRun> {
  const release = holdChrome();
  try { return await enrichProductIndexRun(opts); } finally { release(); }
}
async function enrichProductIndexRun(opts: {
  adIds:       string[];
  broadcast:   BroadcastFn;
  ns:          string;
  isCancelled: () => boolean;
  testStatusFor?: Set<string>;   // adIDs to ALSO fetch discussion test status for (e.g. Shipped)
  /** Throughput only — no verdict, no population and no per-merchant request changes. */
  tuning?:     FetchTuning;
}): Promise<{ results: PiRow[]; fatal?: string }> {
  const { adIds, broadcast, ns, isCancelled, testStatusFor } = opts;
  const tune = opts.tuning ?? {};
  webhookSkipNow = false;   // a mid-run skip belongs to the run it was asked for, not the next one
  const log = (text: string, cls: "ok" | "err" | "info" | "warn" = "info") =>
    broadcast(ns, { type: "log", text, cls });

  // One-shot diagnostic: dump the Readiness payload's keys the first time a Completed
  // enrichment yields no timestamp, so an undocumented field name surfaces once instead
  // of on every row (or never).
  let enrKeysDumped = false;
  /** Dump the first matched "triggered manually" entry once, so the real portal wording can
   *  be confirmed (and the regex tightened) instead of the column silently reading empty. */
  let manualDumped  = false;
  let clearanceDumped = false;   // log ONE sample of the safety-clearance wording per run
  /** Discussions pulled purely for the retrigger history — reported so the extra API cost
   *  of covering Processing / Merchant Testing is visible, not hidden. */
  let discExtra     = 0;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let pw: any;
  // playwright-core preferred; @playwright/test as fallback (either exposes chromium.connectOverCDP).
  try { pw = require("playwright-core"); } catch {
    try { pw = require("@playwright/test"); } catch (e) {
      throw new Error("Playwright not available: " + String(e));
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let page: any    = null;

  // ── Connect (fatal on failure per spec) ─────────────────────────────────────
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let held: ReturnType<typeof longReadPage> | null = null;
  try {
    // A tab already on the portal host, else a NEW tab — never one of the user's. Wrapped so a dropped connection
    // reconnects instead of turning every later merchant UNKNOWN (cdp-resilient.ts, 2026-12-23).
    held = longReadPage(await openPortalPage(pw, log), pw, log, "Index run");
    page = held.page;
    log("Connected to authenticated Chrome session (port 9222)", "ok");
  } catch (e) {
    const msg = cdpFailMessage(e);
    log(`${msg}: ${String(e).split("\n")[0].slice(0, 160)}`, "err");
    broadcast(ns, { type: "error", fatal: true, message: msg });
    return { results: [], fatal: msg };
  }

  // Verify the session is actually authenticated (not an SSO redirect page).
  try {
    // Cheap 1-row list call: a signed-out session answers HTML (SSO page), not JSON.
    const probe = await page.request.fetch(`${BASE}/portal-api/merchants?page=1&pageSize=1`, { timeout: 15000 });
    const txt   = (await probe.text()).trim();
    if (!txt.startsWith("{") && !txt.startsWith("[")) {
      const msg = "Authentication/Debugging Port Connection Failed (session not signed in)";
      log("Session not authenticated — API returned a sign-in redirect. Sign in to SemanticIQ in the Chrome window, then re-run.", "err");
      broadcast(ns, { type: "error", fatal: true, message: msg });
      return { results: [], fatal: msg };
    }
  // Network error on the probe is not fatal — each per-merchant fetch reports its own failure.
  } catch {
    log("Could not verify session — proceeding, individual fetches may fail.", "warn");
  }

  const total = adIds.length;
  // Pre-sized so concurrent workers write by index and the output order = input order.
  const results: PiRow[] = new Array(total);
  let completed = 0;

  // One merchant: build its PiRow from up to four portal reads; never throws (errors become rows).
  const fetchOne = async (adID: string, idx: number): Promise<void> => {
    if (isCancelled()) return;
    let row: PiRow;
    // Kept in scope past the try: the Enrichment Stage 2 rollup entry can only be
    // double-verified once the Readiness tab has answered, which happens below.
    let summaryJson: unknown = null;
    try {
      const resp = await fetchSummaryRetrying(page, SUMMARY_API + encodeURIComponent(adID));
      const txt  = await resp.text();
      let json: unknown = null;
      try { json = JSON.parse(txt); } catch { /* non-JSON */ }
      summaryJson = json;

      // Non-200, non-JSON, or an { error } body → the Product Index state is UNKNOWN for this merchant.
      if (resp.status() !== 200 || json === null || (json as { error?: unknown })?.error !== undefined) {
        // The brand is in-scope (readiness present) but its Product Index state
        // cannot be determined (onboarding-summary 5xx/404/error/non-JSON). Per
        // rule: indeterminate Product Index on an in-scope brand = UNKNOWN, not a
        // transient "fetch pending" — surface it in the Unknown card + sheet.
        const detail = resp.status() !== 200
          ? `onboarding-summary HTTP ${resp.status()}${(json as { error?: string })?.error ? " — " + (json as { error?: string }).error : ""}`
          : "onboarding-summary non-JSON / unreadable payload";
        row = { adID, verdict: "unknown", statusLabel: STATUS_UNKNOWN, errorDetails: detail };
      } else {
        // Readable payload: classify (Product Index pill) + analyzeSteps (the whole step table).
        const { verdict, statusLabel, errorDetails }                                       = classify(json);
        const a = analyzeSteps(json);
        // Webhooks readiness is filled later by a batched live check (fetchWebhookStatuses).
        row = {
          adID, verdict, statusLabel, errorDetails,
          failedSteps: a.failedSteps, skippedSteps: a.skippedSteps, missingRequired: a.missingRequired,
          enrichmentSteps: a.enrichmentSteps, allSteps: a.allSteps,
          onboardingSecsNoEnrichment: a.onboardingSecsNoEnrichment,
          onboardingStartAt: a.onboardingStartAt, onboardingComplete: a.onboardingComplete,
          onboardingFully: a.onboardingFully, onboardingStatusDetail: a.onboardingStatusDetail,
          enrichmentStage2Status: a.enrichmentStage2Status, enrichmentStage2At: a.enrichmentStage2At,
          verify: a.verify,
        };
      }
    } catch (e) {
      // Network throw/timeout — still an in-scope brand we can't determine → Unknown.
      row = { adID, verdict: "unknown", statusLabel: STATUS_UNKNOWN, errorDetails: "onboarding-summary fetch failed: " + String(e).split("\n")[0].slice(0, 140) };
    }

    // Enrichment Stage 2 readiness — read the LIVE Readiness-tab source
    // (/portal-api/merchants/readiness → enrichmentStage2Status). This is authoritative for the
    // State Readiness buckets; the onboarding `enrichmentCompletion` step is NOT (it can
    // read "Started" while the readiness signal is null → the portal shows "Missing").
    // Readiness read #2. Failure leaves readinessEnrichmentStatus UNDEFINED (= "Readiness not
    // read"); a 200 with a null field becomes "" (= read, null). The two are kept apart downstream.
    try {
      const rResp = await page.request.fetch(READINESS_API + encodeURIComponent(adID), { timeout: 15000 });
      if (rResp.status() === 200) {
        const rd = JSON.parse(await rResp.text());
        row.readinessEnrichmentStatus = String(rd?.enrichmentStage2Status ?? "");
        // Completion TIME. The field name is not documented — readinessEnrichmentAt scans
        // every enrichment-named key for a date. If a Completed brand yields nothing, the
        // payload genuinely carries no enrichment date: dump its key list ONCE per run so
        // the real field can be wired instead of the column silently reading blank.
        row.readinessEnrichmentAt = readinessEnrichmentAt(rd);
        if (!row.readinessEnrichmentAt && !enrKeysDumped && /complete/i.test(row.readinessEnrichmentStatus)) {
          enrKeysDumped = true;
          log(`Enrichment timestamp not found on the Readiness payload for ${adID} (status=${row.readinessEnrichmentStatus}). Keys present: ${Object.keys(rd ?? {}).join(", ")}`, "warn");
        }
      }
    } catch { /* leave undefined → caller falls back to the export snapshot */ }

    // The Enrichment tab — Stage 1 / 2 / 3 status. 404 = no AdvertiserEnrichmentConfig (a
    // READ answer, `null`); anything else unreadable stays undefined = UNKNOWN, with the why.
    // Enrichment tab read #3 → enrichTab: object / null (404 NO CONFIG) / undefined + enrichTabError.
    try {
      const eResp = await page.request.fetch(ENRICH_TAB_API + encodeURIComponent(adID), { timeout: 15000 });
      const eTxt  = await eResp.text();
      let ej: unknown = null;
      try { ej = JSON.parse(eTxt); } catch { /* non-JSON */ }
      if (eResp.status() === 404 && /no enrichment config/i.test(String((ej as { error?: string })?.error ?? ""))) {
        row.enrichTab = null;
      } else if (eResp.status() === 200) {
        const t = parseEnrichmentTab(ej);
        if (t) row.enrichTab = t; else row.enrichTabError = "unreadable payload";
      } else {
        row.enrichTabError = `HTTP ${eResp.status()}`;
      }
    } catch (e) { row.enrichTabError = `request error: ${String(e).split("\n")[0].slice(0, 80)}`; }

    // The rollup entry "Enrichment Stage 2 status: Failed" has no step row in the
    // Onboarding tab, so the ONLY independent source for it is the Readiness tab — which
    // has just answered. Re-verify so that claim stops reading UNVERIFIED when a second
    // source exists. Pure CPU on an already-fetched payload; no extra network call.
    // Re-run analyzeSteps only when a Stage 2 rollup claim is still unverified AND Readiness
    // answered with a non-empty status — replaces the step lists with the re-verified copies.
    if (summaryJson && row.readinessEnrichmentStatus &&
        row.verify?.claims.some(c => c.verdict === "unverified" && /enrichment\s*stage\s*2/i.test(c.text))) {
      const a2 = analyzeSteps(summaryJson, row.readinessEnrichmentStatus);
      row.verify          = a2.verify;
      row.failedSteps     = a2.failedSteps;
      row.skippedSteps    = a2.skippedSteps;
      row.allSteps        = a2.allSteps;
      row.enrichmentSteps = a2.enrichmentSteps;
    }

    // Shipped-only: also pull the discussion to derive the last test outcome
    // (status + timestamp + session + duration). On a FAILED last run, also keep
    // the event timeline so the failure can be traced.
    // The discussion is pulled when we were asked for the test outcome, AND for any
    // merchant with a missing/failed step — those are the ones with a "was this already
    // retriggered?" question, and the answer is in the same payload for no extra call.
    const wantsTest = Boolean(testStatusFor && testStatusFor.has(adID));
    const hasWork   = (row.missingRequired?.length ?? 0) > 0 || (row.failedSteps?.length ?? 0) > 0;
    // NOTE: launchIndexRun puts EVERY in-scope adID in `testStatusFor`, so in practice
    // every in-scope merchant is fetched here. `discussionRead` below records whether the
    // fetch actually SUCCEEDED — a 401/429/5xx yields no skip reason, which must not read
    // the same as "read it, there was no skip event".
    // Discussion read #4 — only for adIDs asked about (wantsTest) or with step work (hasWork).
    if (wantsTest || hasWork) {
      // Counted so the run log can show how many Discussion reads were "extra" (history only).
      if (!wantsTest) discExtra++;
      try {
        const dResp = await page.request.fetch(DISC_API + encodeURIComponent(adID), { timeout: 15000 });
        // A non-200 discussion (401 session expiry, 429, 5xx) tells us NOTHING about the
        // test. Bucketing it "not_run" silently under-counts Test Failed, so record why.
        const items = dResp.status() === 200 ? await dResp.json() : null;
        // Test fields are set ONLY for the adIDs we were asked about — writing them for
        // everyone would turn "not fetched" into a verdict and move the Test Failed floor.
        if (wantsTest) {
          // Non-200 → items null → test is UNKNOWN (testUnavailable), bucketed not_run by parseTestResult.
          if (items === null) row.testUnavailable = `discussion HTTP ${dResp.status()}`;
          const tr = parseTestResult(items);
          row.testStatus      = tr.status;
          row.testFinishedAt  = tr.finishedAt;
          row.testStartedAt   = tr.startedAt;
          row.testSession     = tr.session;
          row.testDurationSec = tr.durationSec;
          if (tr.unparsed) row.testUnavailable = `unreadable verdict: ${tr.unparsed}`;
          if (tr.status === "fail") { row.testTimeline = extractTimeline(items); row.testStreak = parseTestStreak(items); }
        }
        // Enrichment-skipped (e.g. reason: not_live) — from the same discussion.
        // `discussionRead` separates "read it, no skip event" from "never fetched it":
        // without it an empty enrichSkipReason reads the same either way, and the
        // enrichment blocker cannot tell a finding from a gap.
        row.discussionRead = items !== null;
        // EVERY skip event, not just the newest: a merchant retriggered 15 times shows 15
        // here and one in `enrichSkipReason`. Left undefined on a failed fetch: UNKNOWN.
        if (items !== null) row.enrichSkips = parseEnrichmentSkips(items);
        const es = (row.enrichSkips ?? [])[0] ?? null;
        if (es) { row.enrichSkipReason = es.reason; row.enrichSkipAt = es.ts; }
        // "… triggered manually …" — the authoritative retrigger history, covering hand
        // triggers our ledger never saw. Left undefined on a failed fetch: UNKNOWN.
        // Every Discussion-derived field is set only on a successful read; on failure they stay
        // undefined (UNKNOWN) — which is how sheets tell "never triggered" from "could not look".
        if (items !== null) {
          // Safety-block clearance verdicts (FALSE_POSITIVE_CONFIRMED and friends) live in
          // the same payload — no extra call. Left undefined on a failed fetch: UNKNOWN.
          row.safetyClearance = parseSafetyClearance(items);
          row.rollout = parseRollout(items);
          row.blockRevert = blockRevertOf(items);
          row.bugFixStay = bugFixStayOf(items);
          row.currentBlock = currentBlockOf(items);
          // Log ONE sample per run so a wording change in the portal is visible in the run log.
          if (!clearanceDumped && row.safetyClearance.length) {
            clearanceDumped = true;
            const c = row.safetyClearance[0];
            log(`Safety clearance entries detected — sample for ${adID}: "${c.text.slice(0, 160)}"`
              + ` (verdict read as: ${c.verdict || "NONE — request with no answer"}).`
              + ` Tighten with MCP_SAFETY_CLEARANCE_RE / MCP_FALSE_POSITIVE_RE if the wording differs.`, "info");
          }
          row.manualTriggers = parseManualTriggers(items);
          if (!manualDumped && row.manualTriggers.length) {
            manualDumped = true;
            log(`Manual retrigger entries detected — sample for ${adID}: "${row.manualTriggers[0].text.slice(0, 160)}"`
              + ` (step read as: ${row.manualTriggers[0].step || "UNIDENTIFIED"}). Tighten with MCP_MANUAL_TRIGGER_RE if the wording differs.`, "info");
          }
        }
      } catch (e) {
        // Network throw: only the test fields are written (as UNKNOWN); discussionRead stays undefined.
        if (wantsTest) {
          row.testStatus = "not_run";
          row.testUnavailable = "discussion fetch failed: " + String(e).split("\n")[0].slice(0, 120);
        }
      }
    }

    results[idx] = row;
    completed++;
    // Per-row log line + SSE row event (the MCP tab's live table listens for "index_row").
    const cls = row.verdict === "failed" ? "err"
              : (row.verdict === "fetch_error" || row.verdict === "unknown") ? "warn" : "ok";
    const extras =
      (row.failedSteps?.length    ? ` · failed steps: ${row.failedSteps.map(s => s.stepName).join(", ")}` : "") +
      (row.missingRequired?.length ? ` · missing: ${row.missingRequired.join(", ")}` : "") +
      (row.testStatus === "fail" ? ` · test FAIL${row.testFinishedAt ? " @ " + row.testFinishedAt : ""}${row.testSession ? " (session " + row.testSession.slice(0, 8) + "…)" : ""}` : "") +
      (row.testUnavailable ? ` · ⚠ test status UNAVAILABLE (${row.testUnavailable})` : "");
    log(`[${completed}/${total}] ${adID} — ${row.statusLabel}${row.errorDetails ? ": " + row.errorDetails.slice(0, 80) : ""}${extras}`, cls);
    broadcast(ns, { type: "index_row", index: completed, total, adID, verdict: row.verdict, statusLabel: row.statusLabel, errorDetails: row.errorDetails });
  };

  // Bounded-concurrency pool
  await pool(total, tune.concurrency ?? CONCURRENCY, isCancelled, i => fetchOne(adIds[i], i));

  // A summary read that THREW (a lost tab / socket, a reset tab, a timeout) says nothing about the merchant — asked once
  // more, 4 at a time, after the rest (2026-12-29, ops: "the Chrome tab closed (socket gone)" left 4 merchants UNKNOWN that
  // load fine by hand). An HTTP error or an unreadable payload is an answer and is not asked again. Still failing ⇒ UNKNOWN.
  const rereadIdx = isCancelled() ? [] : results.map((r, i) => r && r.verdict === "unknown" && /^onboarding-summary fetch failed/.test(r.errorDetails ?? "") ? i : -1).filter(i => i >= 0);
  if (rereadIdx.length) {
    log(`Onboarding summary: asking ${rereadIdx.length} merchant(s) once more — the first read failed on the connection, not on an answer…`, "info");
    completed -= rereadIdx.length;
    await pool(rereadIdx.length, 4, isCancelled, k => fetchOne(adIds[rereadIdx[k]], rereadIdx[k]));
    const still = rereadIdx.filter(i => results[i]?.verdict === "unknown").length;
    log(`Onboarding summary second read: ${rereadIdx.length - still} of ${rereadIdx.length} answered · ${still} still UNKNOWN`, still ? "warn" : "ok");
  }

  // ── Webhooks readiness — Shopify only (portal rule); WooCommerce skipped = N/A ──
  // The webhook API is Shopify-only (returns "non-Shopify platform" → Unknown for Woo),
  // so we skip WooCommerce (N/A) and run the live check + portal-rule classify only for
  // Shopify (registered / missing / unknown 401-502).
  // Skip box ticked BEFORE the run: no webhook request at all. Shopify → NOT CHECKED
  // (UNKNOWN + webhookSkipped), everything else → N/A. Same adID test as fetchWebhookStatuses.
  if (!isCancelled() && tune.skipWebhooks) {
    let skipped = 0, na = 0;
    for (const row of results) {
      if (!row) continue;
      if (row.adID.toLowerCase().includes("myshopify.com")) {
        row.webhookVerdict = "unknown"; row.webhookDetail = WEBHOOK_NOT_CHECKED; row.webhookSkipped = true; skipped++;
      } else { row.webhookVerdict = "na"; row.webhookDetail = "Non-Shopify platform — webhooks N/A"; na++; }
    }
    log(`Webhooks SKIPPED (option ticked) — ${skipped} Shopify NOT CHECKED (UNKNOWN, not a verdict) · ${na} N/A (WooCommerce)`, "warn");
  } else if (!isCancelled()) {
    log(`Checking Webhooks (Shopify only; WooCommerce → N/A)…`, "info");
    const whMap = await fetchWebhookStatuses(page, adIds, {
      isCancelled, log, allowMidRunSkip: true,
      concurrency: tune.webhookConcurrency,
      // The phase runs AFTER the per-merchant loop has already driven the bar to 100%,
      // so without this it reads as a finished run that will not finish.
      onProgress: (done, tot) => broadcast(ns, { type: "webhook_progress", done, total: tot }),
    });
    let reg = 0, miss = 0, unk = 0, na = 0, nc = 0;
    for (const row of results) {
      if (!row) continue;
      const wh = whMap.get(row.adID);
      // An adID absent from the map (cancelled mid-phase) → "unknown", "no webhook result".
      row.webhookVerdict = wh ? wh.verdict : "unknown";
      row.webhookDetail  = wh ? wh.detail  : "no webhook result";
      row.webhookStoreSignal = webhookStoreSignal(row.webhookVerdict, row.webhookDetail);
      if (wh?.skipped) { row.webhookSkipped = true; nc++; continue; }
      // Count by verdict via a lookup table of increment closures.
      ({ registered: () => reg++, missing: () => miss++, unknown: () => unk++, na: () => na++ }[row.webhookVerdict]?.());
    }
    log(`Webhooks (Shopify) — ${reg} Registered · ${miss} Missing · ${unk} Unknown (401/502)`
      + `${nc ? ` · ${nc} NOT CHECKED (skipped mid-run)` : ""} · ${na} N/A (WooCommerce)`, miss > 0 ? "warn" : "ok");
  }

  // Drop holes left by cancellation (fetchOne returned before writing results[idx]).
  return { results: results.filter(Boolean) };
}

// ── Realtime MCP dataset (Option 2 — direct API read) ─────────────────────────
// The live pull: list pages (+ per-brand readiness) straight from the portal API, replacing
// the uploaded export. Also the safety rules that read the list/readiness fields (§7e).

/** One merchant from the live list pull (fetchMcpBrands), shaped like a row of the brands
 *  export so `categorize` in mcp-validation.ts can treat an upload and a live pull alike. */
export interface LiveBrandRow {
  adID:                   string;
  status:                 string;
  experience:             string;   // "MCP" / "BA" / "" — carried so downstream can VERIFY the slice
  /** Portal `Platform`: "Shopify" | "WooCommerce" | "WordPress". Read, never inferred —
   *  an adID can prove Shopify but cannot tell WooCommerce from WordPress. */
  platform:               string;
  /** Portal `AgentKind`: "commerce" | "content". WordPress runs the CONTENT agent, which
   *  has a 2-step pipeline; expecting the commerce steps there invents gaps. */
  agentKind:              string;
  cosmosMetadata:         string;
  safetyCheckStatus:      string;
  enrichmentStage2Status: string;
  isBrandVoiceEnabled:    boolean | null;
  isClientConfigEnabled:  boolean | null;
  /** Portal `IsJSEnabled`, verbatim ("true" / "false"), "" when absent — UNKNOWN, never false. */
  isJSEnabled:            string;
  /** Was `/portal-api/merchants/readiness` actually read? A failed read leaves every readiness field
   *  blank, which is NOT the portal's "Not Run" (a null status on a payload that came back). */
  readinessRead?:         boolean;
  /** Readiness `safetyCheckAt`, verbatim — "" when the payload carries none. */
  safetyCheckAt?:         string;
  /** "WordPress" / "Wix" when `excludePlatforms` kept this row at LIST level only — no readiness read. */
  platformExcluded?:      string;
  /** Real Unsafe candidates only: was the Discussion read? Undefined = not asked. */
  safetyRepairRead?:      boolean;
  /** The status-repair comment that clears it (`safetyRepairOf`), "" when read and none. */
  safetyRepair?:          string;
  /** Same Discussion read: the last ended block episode (`blockRevertOf`) and the rollout. */
  blockRevert?:           BlockRevert | null;
  rollout?:               RolloutEvent[];
}

/**
 * THE "Safety Check: Not Run" rule (2026-10-22, ops: "retrigger the Safety Check: Not Run
 * specifically"). Not Run is a NULL / blank `safetyCheckStatus` on a readiness payload that
 * WAS read — the portal has no literal "Not Run" value. An unread payload is UNKNOWN and is
 * never Not Run, so it is never a retrigger. Read by the Merchant Fixer's safety write path
 * and the retrigger-only export's `Safety Check` sheet, so the two cannot disagree.
 */
// ran / not_run are READ answers; unknown = the payload never came back.
export type SafetyRunState = "not_run" | "ran" | "unknown";
// Examples: (null, true) → "not_run" (retrigger-eligible) · ("Unsafe", true) → "ran" ·
// (anything, false) → "unknown" (never fired — §2c history_unknown spirit).
export function safetyRunState(status: unknown, readinessRead: boolean): SafetyRunState {
  if (!readinessRead) return "unknown";
  return String(status ?? "").trim() ? "ran" : "not_run";
}

/**
 * THE ATS safety-override rule (2026-10-23, ops: "MerchantPortal export says Unsafe, the portal
 * says Safety Check: Cleared (ATS override)"). Read off the portal's own bundle: the chip is
 * `CosmosMetadata.safetyOverride` — a non-null, non-array OBJECT — and it WINS over
 * `safetyCheckStatus`, which stays at the automated verdict ("Unsafe") and is all the
 * brands export carries. Fields: by · at · reasonCode · reason · overrideId.
 *
 *   found   — an override object is on the record ⇒ the portal shows Cleared
 *   none    — the blob was READ and has no override
 *   unknown — no CosmosMetadata / a blob that will not parse ⇒ UNKNOWN, never "not cleared"
 */
/** Parsed `CosmosMetadata.safetyOverride` with its three-way state (found / none / unknown). */
export interface SafetyOverride {
  state: "found" | "none" | "unknown";
  by: string; at: string; reasonCode: string; reason: string; overrideId: string;
}
// Accepts the parsed object, a JSON string, or a DOUBLE-encoded JSON string (the export
// sometimes stores CosmosMetadata as a quoted JSON string inside a cell). Empty / '""' /
// unparseable → unknown.
export function safetyOverrideOf(cosmos: unknown): SafetyOverride {
  const blank = { by: "", at: "", reasonCode: "", reason: "", overrideId: "" };
  let o: unknown = cosmos;
  if (typeof o === "string") {
    const t = o.trim();
    if (!t || t === '""') return { state: "unknown", ...blank };
    try { o = JSON.parse(t); } catch { return { state: "unknown", ...blank }; }
    if (typeof o === "string") { try { o = JSON.parse(o); } catch { return { state: "unknown", ...blank }; } }
  }
  if (!o || typeof o !== "object" || Array.isArray(o)) return { state: "unknown", ...blank };
  const v = (o as Record<string, unknown>).safetyOverride;
  // Exactly the portal's test: anything but a plain object is "no override".
  // Blob read, no override object (absent, null, string, array) → none.
  if (!v || typeof v !== "object" || Array.isArray(v)) return { state: "none", ...blank };
  const f = v as Record<string, unknown>;
  const s = (k: string) => (f[k] === undefined || f[k] === null ? "" : String(f[k]));
  return { state: "found", by: s("by"), at: s("at"), reasonCode: s("reasonCode"), reason: s("reason"), overrideId: s("overrideId") };
}

/** What the portal's Readiness chip says — same branches, same order, as the portal. */
export function portalSafetyLabel(status: string, ov: SafetyOverride): string {
  // Branch order mirrors the portal bundle: override first, blank status = Not Run, else the
  // verdict — with an UNKNOWN note when the override could not be read.
  if (ov.state === "found") return "Cleared (ATS override)";
  const st = String(status ?? "").trim();
  if (!st) return "Not Run";
  return ov.state === "unknown" ? `${st} (override UNKNOWN — CosmosMetadata unreadable)` : st;
}

/**
 * THE safety cell every export sheet prints (2026-11-05, ops: "export shows Inconclusive but
 * the portal says Cleared (ATS override)"). The override applies to ANY non-Safe verdict —
 * Inconclusive · SitescrapeFailed · ClosedPassword · SkipNoProducts · … — not just Unsafe,
 * and MerchantPortal's own chip does not always render it. A found override reads Cleared and keeps
 * the automated verdict beside it; anything else is the verdict verbatim ("" stays "", so
 * each caller keeps its own Not Run wording).
 */
export function safetyShown(status: unknown, cosmos: unknown): string {
  const st = String(status ?? "").trim();
  // Examples: ("Inconclusive", {safetyOverride:{…}}) → "Cleared (ATS override) — automated:
  // Inconclusive" · ("Unsafe", {}) → "Unsafe" · ("", {}) → "" (caller words Not Run itself).
  return safetyOverrideOf(cosmos).state === "found" ? `Cleared (ATS override) — automated: ${st || "Not Run"}` : st;
}

/**
 * REAL unsafe: the automated verdict is `Unsafe` AND no ATS override cleared it AND the
 * merchant is NOT already in Blocked on Safety (that state is where they belong — the list is
 * the ones that escaped it). An unreadable override is never real-unsafe: it is its own
 * `unknown` kind, listed, so a cleared merchant is never chased off a blob we could not read.
 */
export type RealUnsafeKind = "real_unsafe" | "ats_cleared" | "override_unknown" | "repair_cleared" | "cosmos_onboarded";

/** CosmosMetadata `status`, verbatim — "" when absent or unreadable. */
export function cosmosStatusOf(cosmos: unknown): string {
  // Object → its status; string → JSON.parse, else a regex rescue for a truncated blob
  // ('"status":"Onboarded"' → "Onboarded").
  if (cosmos && typeof cosmos === "object") return String((cosmos as { status?: unknown }).status ?? "");
  const s = String(cosmos ?? "");
  if (!s) return "";
  try { const o = JSON.parse(s); if (o && typeof o === "object" && o.status != null) return String(o.status); } catch { /* regex below */ }
  return /"status"\s*:\s*"([^"]*)"/i.exec(s)?.[1] ?? "";
}

/**
 * `repaired` = a `safetyRepairOf` comment was FOUND in the Discussion ⇒ `repair_cleared`.
 * Absent / false (not read, or read and none) changes nothing — an unread Discussion is
 * never a clearance (Domain Rule 0); the caller labels it UNREAD.
 *
 * CosmosMetadata `status = "Onboarded"` ⇒ `cosmos_onboarded` (2026-10-26, ops: "readiness
 * says Unsafe but Cosmos status is Onboarded — this is a safe merchant"). Cosmos is the
 * source the status repair itself cites, so it applies INSIDE Blocked on Safety too: such a
 * merchant's MerchantPortal state is stale and it is listed, not just counted. A blank / unread
 * Cosmos status changes nothing.
 */
// Returns null when the automated verdict is not Unsafe (nothing to explain). Order:
//   in Blocked on Safety  → cosmos_onboarded if Cosmos says Onboarded (listed: stale state), else null
//   override found        → ats_cleared
//   Cosmos Onboarded      → cosmos_onboarded
//   repair comment found  → repair_cleared
//   override read, none   → real_unsafe
//   override unreadable   → override_unknown (listed, never called real)
export function realUnsafeKind(status: string, safety: string, cosmos: unknown, repaired = false): RealUnsafeKind | null {
  if (!/^unsafe$/i.test(String(safety ?? "").trim())) return null;
  const onboarded = /^onboarded$/i.test(cosmosStatusOf(cosmos).trim());
  if (/^blocked\s*on\s*safety$/i.test(String(status ?? "").trim())) return onboarded ? "cosmos_onboarded" : null;
  const ov = safetyOverrideOf(cosmos);
  if (ov.state === "found") return "ats_cleared";
  if (onboarded) return "cosmos_onboarded";
  if (repaired) return "repair_cleared";
  return ov.state === "none" ? "real_unsafe" : "override_unknown";
}

/**
 * Who clears a safety block by a STATUS REPAIR in the Discussion (2026-10-26, ops: "if
 * alkalomo made the comment, this is not a real unsafe"). Anchor:
 *   alkalomo · 8/25/2026 — Status changed from "Blocked on Safety" to "Processing" —
 *   Projection repair: merchant is onboarded and healthy in Cosmos with no active safety
 *   block; the MerchantPortal status was stale. …
 * The portal moves the state but leaves SafetyCheckStatus = Unsafe, so the export keeps
 * calling them unsafe. Override the author list: `MCP_SAFETY_REPAIR_USERS` (comma list).
 */
// Default author is alkalomo; MCP_SAFETY_REPAIR_USERS (comma list) overrides it.
export const SAFETY_REPAIR_USERS: string[] = (process.env.MCP_SAFETY_REPAIR_USERS ?? "alkalomo")
  .split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
// Matches 'Status changed from "Blocked on Safety" to "Processing"' (straight or curly quote).
const SAFETY_REPAIR_RE = /status changed from\s*["“]?\s*blocked\s*on\s*safety/i;

/** The newest status-repair entry out of Blocked on Safety by a repair author, or null. */
export function safetyRepairOf(items: unknown): { at: string; user: string; text: string } | null {
  if (!Array.isArray(items)) return null;
  let best: { at: string; user: string; text: string } | null = null;
  for (const it of items) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const o = it as any;
    const user = String(o?.user ?? "").trim();
    const text = String(o?.text ?? "");
    // Author match is case-insensitive and ignores an email domain ("name@corp" → "name").
    if (!SAFETY_REPAIR_USERS.includes(user.toLowerCase().replace(/@.*$/, ""))) continue;
    if (!SAFETY_REPAIR_RE.test(text)) continue;
    const at = String(o?.timestamp ?? "");
    if (!best || Date.parse(at || "0") > Date.parse(best.at || "0"))
      best = { at, user, text: text.replace(/\s+/g, " ").trim().slice(0, 300) };
  }
  return best;
}

/* (The doc just below belongs to fetchMcpBrands, further down; countBrandFilters' own doc follows it.) */
/**
 * Realtime MCP dataset: pages `/portal-api/merchants?experience=MCP`, then fetches per-brand
 * `/portal-api/merchants/readiness` to fill SafetyCheck / EnrichmentStage2 / BrandVoice /
 * ClientConfig (these are NOT on the brand list). Reuses the authenticated CDP
 * session — same connect/auth handling as enrichProductIndex.
 */
/**
 * PRE-FLIGHT: how big is this population, before anything commits to walking it.
 *
 * One `pageSize=1` request per filter — the list endpoint returns `totalCount` for the
 * whole filter, so the size of a 20k pull costs the same as a 600 one. Added because the
 * non-MCP run's only failure mode was a surprise: nobody knew a slice was 10k until it
 * had been grinding for twenty minutes (2026-09-29, ops).
 *
 * The count is the SERVER's, before the client-side re-filters (`excludeMcp`,
 * `requireStatus`) that `fetchMcpBrands` applies — so it is an UPPER BOUND and is
 * labelled as one everywhere it is shown, never as the row count of the coming run.
 * A filter the server does not understand answers with the whole fleet (Domain Rule 6),
 * and that shows up here as an absurdly large number rather than as a silent full pull.
 */
export async function countBrandFilters(
  filters: ReadonlyArray<{ key: string; qs: string }>,
): Promise<{ counts: Record<string, number | null>; fatal?: string }> {
  // Same CDP attach as enrichProductIndex, but failures return { fatal } instead of throwing.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let pw: any;
  try { pw = require("playwright-core"); } catch {
    try { pw = require("@playwright/test"); } catch (e) { return { counts: {}, fatal: "Playwright not available: " + String(e) }; }
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let browser: any = null;
  try {
    browser = await connectCdpRetry(pw, () => { /* a pre-flight count: one try, no log */ }, 1);
    const ctx = browser.contexts()[0];
    if (!ctx) throw new Error("no browser context");
    const page = ctx.pages().find((pg: { url: () => string }) => pg.url().includes(PORTAL_HOST))
      ?? await ctx.newPage();   // never the user's first tab (2026-12-11)
    if (!page.url().includes(PORTAL_HOST)) {
      await page.goto(PORTAL_URL, { timeout: 20000, waitUntil: "domcontentloaded" });
    }
    const counts: Record<string, number | null> = {};
    // `null` = we could not read it. Never 0 — "we did not ask" and "there are none" are
    // different answers and the UI prints them differently (Domain Rule 0).
    // 4 filters at a time; no cancellation (a handful of 1-row requests).
    await pool(filters.length, 4, () => false, async (i) => {
      const f = filters[i];
      try {
        const r = await page.request.fetch(`${BASE}/portal-api/merchants?${f.qs}&page=1&pageSize=1`, { timeout: 30000 });
        // Non-200 / unparseable / non-numeric totalCount → null (UNKNOWN), never 0.
        if (r.status() !== 200) { counts[f.key] = null; return; }
        const j = JSON.parse(await r.text());
        const n = Number(j?.totalCount);
        counts[f.key] = Number.isFinite(n) ? n : null;
      } catch { counts[f.key] = null; }
    });
    return { counts };
  } catch (e) {
    return { counts: {}, fatal: String(e).split("\n")[0].slice(0, 160) };
  }
}

/*
 * (fetchMcpBrands — summary for review; the original doc sits above countBrandFilters.)
 * Steps: 1) attach to the CDP Chrome; 2) page `/portal-api/merchants?<filter>` (pool + retries + a
 * serial last sweep; or reuse `listCache`); 3) client-side re-filters — excludeMcp,
 * requireStatus, experience — because the server answers 200 with the whole fleet for a
 * filter it does not understand (§6); 4) listOnly → return list fields only; 5) keep()
 * slice; 6) excludePlatforms → WordPress/Wix kept aside with no reads; 7) per-brand
 * readiness; 8) a Discussion read for Unsafe merchants outside Blocked on Safety (§7e).
 * Returns rows (+ the excluded-platform rows), `listed` (after re-filters) and, on the
 * listOnly path only, `incomplete`. `fatal` = connection / sign-in / wrong-population stop.
 */
/** The list pull, holding the debug Chrome for its whole life so shadow mode never closes it underneath (2026-12-23). */
export async function fetchMcpBrands(opts: Parameters<typeof fetchMcpBrandsRun>[0]): ReturnType<typeof fetchMcpBrandsRun> {
  const release = holdChrome();
  try { return await fetchMcpBrandsRun(opts); } finally { release(); }
}
async function fetchMcpBrandsRun(opts: {
  broadcast:   BroadcastFn;
  ns:          string;
  isCancelled: () => boolean;
  experience?: string;
  filter?:     string;    // raw brand-list query (overrides experience=…), e.g. "status=Processing&batch=Self Serve"
  excludeMcp?: boolean;   // drop items whose Experience is MCP (for a non-MCP slice)
  /**
   * Re-assert `status=` CLIENT-SIDE — the list API ignores filters it does not understand
   * and answers 200 with the WHOLE fleet (Domain Rule 6). Pass an ARRAY to accept any of
   * several statuses (e.g. Processing + Merchant Testing).
   */
  requireStatus?: string | string[];
  /**
   * When the re-filter matches NOTHING, log loudly and return an empty set instead of
   * failing the whole run. Used by a multi-status pull, where one status legitimately
   * having no merchants must not kill the other. A connection / auth failure is fatal
   * either way — this only softens the "none matched" guard.
   */
  softFail?:   boolean;
  label?:      string;    // human label for logs
  /** Throughput only — the population and every client-side re-filter are unchanged. */
  tuning?:     FetchTuning;
  /**
   * Keep only these adIDs — applied AFTER every re-filter and BEFORE the per-merchant
   * readiness calls, so a part run pays for its own slice only. `keepLabel` names it in the log.
   */
  keep?:       (adID: string) => boolean;
  keepLabel?:  string;
  /**
   * The raw list pages, reused across the parts of one split run. In: `items` set ⇒ the
   * list is NOT re-paged (every client-side re-filter still runs on it). Out: filled after
   * a COMPLETE paging — a list with a failed page is never cached, so a short list cannot
   * be carried into the next part.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  listCache?:  { items?: any[]; at?: string };
  /**
   * Stop after the list + every client-side re-filter: NO readiness call per merchant. The
   * rows carry adID / status / experience / platform only. Used for the MCP MEMBERSHIP check
   * a lighter split run makes before it touches the daily roster — a few list pages instead
   * of ~3.4k readiness reads. Check `incomplete` before trusting an absence.
   */
  listOnly?:   boolean;
  /**
   * WordPress and Wix merchants (`excludedPlatformOf`) get NO readiness call — and the index run
   * never reaches them, because `categorize` carves them out. They are still RETURNED, list
   * fields only, flagged `platformExcluded`: the roster and the case log need to know they are
   * still in the pull, or every one would read "Upgraded to BA" tomorrow. Ignored by `listOnly`.
   */
  excludePlatforms?: boolean;
}): Promise<{ rows: LiveBrandRow[]; fatal?: string; listed?: number; incomplete?: boolean }> {
  // Defaults: the MCP population (experience=MCP) unless a raw `filter` is given.
  const { broadcast, ns, isCancelled } = opts;
  const tune = opts.tuning ?? {};
  const experience = opts.experience ?? "MCP";
  const filterQs   = opts.filter ?? `experience=${encodeURIComponent(experience)}`;
  const label      = opts.label ?? experience;
  const log = (text: string, cls: "ok" | "err" | "info" | "warn" = "info") =>
    broadcast(ns, { type: "log", text, cls });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let pw: any;
  try { pw = require("playwright-core"); } catch {
    try { pw = require("@playwright/test"); } catch (e) { throw new Error("Playwright not available: " + String(e)); }
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let page: any = null;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let held: ReturnType<typeof longReadPage> | null = null;
  try {
    held = longReadPage(await openPortalPage(pw, log), pw, log, "List pull");   // reconnects on a dropped connection (2026-12-23)
    page = held.page;
    log("Connected to authenticated Chrome session (port 9222)", "ok");
  } catch (e) {
    const msg = cdpFailMessage(e);
    log(`${msg}: ${String(e).split("\n")[0].slice(0, 160)}`, "err");
    broadcast(ns, { type: "error", fatal: true, message: msg });
    return { rows: [], fatal: msg };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  // Why the last request failed — "sign in" is only ONE of the causes (2026-11-20: a portal
  // host move answered 401 to a signed-in session, and the message sent ops to re-sign-in).
  let lastFail = "";
  // Returns parsed JSON or null; sets `lastFail` so the fatal message can say WHY (HTTP code,
  // non-JSON, request error) instead of always blaming sign-in.
  const getJson = async (url: string, timeout = 20000): Promise<any | null> => {
    try {
      const r = await page.request.fetch(url, { timeout });
      if (r.status() !== 200) { lastFail = `HTTP ${r.status()} from ${new URL(url).host}`; return null; }
      const t = await r.text();
      try { return JSON.parse(t); } catch { lastFail = `non-JSON reply from ${new URL(url).host}`; return null; }
    } catch (e) { lastFail = `request error: ${String(e).split("\n")[0].slice(0, 120)}`; return null; }
  };

  // 1) Page the brand list (MCP experience by default, or a custom filter).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let items: any[];
  // A list page that failed even after retries. The population is then SHORT, and an
  // absent merchant proves nothing — callers that read absence as an event must check it.
  let listIncomplete = false;
  // Split run: later parts reuse the first part's complete list (never a short one).
  if (opts.listCache?.items) {
    items = opts.listCache.items;
    log(`${label}: reusing the brand list pulled at ${(opts.listCache.at ?? "").slice(11, 16)} UTC for this split run `
      + `(${items.length} rows) — readiness, onboarding and Discussion below are still read LIVE.`, "info");
  } else {
  const PAGE_SIZE = Math.max(1, tune.pageSize ?? LIST_PAGE_SIZE);
  const listUrl = (p: number) =>
    `${BASE}/portal-api/merchants?${filterQs}&page=${p}&pageSize=${PAGE_SIZE}`;
  // Page 1 is fetched alone (60s timeout) to learn totalCount; a failure here is fatal.
  const first = await getJson(listUrl(1), 60000);
  if (!first || !Array.isArray(first.items)) {
    const msg = `Brand list fetch failed (${lastFail || "no items in reply"}) — sign in to SemanticIQ at ${PORTAL_BASE} `
      + `in the Chrome window, then re-run. If you ARE signed in, the portal host may have moved: set MERCHANTPORTAL_BASE_URL.`;
    log(msg, "err");
    broadcast(ns, { type: "error", fatal: true, message: msg });
    return { rows: [], fatal: msg };
  }
  const totalCount = Number(first.totalCount) || first.items.length;
  const pages = Math.max(1, Math.ceil(totalCount / PAGE_SIZE));
  items = [...first.items];
  broadcast(ns, { type: "live_list", loaded: items.length, total: totalCount });
  // Pages 2..N in a bounded pool. They were fetched one after another, which on a 20k
  // population is 200 round trips of dead time before the run even starts. The pages are
  // independent reads, so order does not matter — and it never did: every row is
  // re-filtered client-side below and then keyed by adID.
  // A page that FAILS is counted and reported: a short list must not read as a small
  // population (Domain Rule 2d — a sheet reading empty is a claim about the population).
  //
  // A failed page is RETRIED (2026-10-08). On the 13k Processing + Merchant Testing pull,
  // 7 of 27 pages came back empty-handed at 10-way concurrency and were simply dropped —
  // with the reason thrown away, so the log could not say throttling from timeout. Now:
  // up to LIST_PAGE_RETRIES more tries per page with backoff (honouring Retry-After), then
  // one last SERIAL sweep of whatever is still missing, and every failure is logged with
  // its reason. A page that survives all of it still marks the population INCOMPLETE.
  const listPage = async (url: string): Promise<{ items?: any[]; why?: string }> => {
    try {
      const r = await page.request.fetch(url, { timeout: 60000 });
      if (r.status() !== 200) {
        // Surface the server's Retry-After so fetchWithRetry can honour it.
        const ra = Number(r.headers()["retry-after"]);
        return { why: `HTTP ${r.status()}${Number.isFinite(ra) && ra > 0 ? ` (retry-after ${ra}s)` : ""}` };
      }
      const j = JSON.parse(await r.text());
      return Array.isArray(j?.items) ? { items: j.items } : { why: "200 but no items[] in the body" };
    } catch (e) {
      return { why: /timeout/i.test(String(e)) ? "timeout (60s)" : String(e).split("\n")[0].slice(0, 80) };
    }
  };
  const fetchWithRetry = async (p: number): Promise<{ items?: any[]; why?: string }> => {
    let last: { items?: any[]; why?: string } = {};
    for (let attempt = 0; attempt <= LIST_PAGE_RETRIES; attempt++) {
      if (attempt > 0) {
        // Wait Retry-After seconds if the server gave one, else the fixed backoff (2s / 5s / 15s).
        const ra = Number(/retry-after (\d+)s/.exec(last.why ?? "")?.[1]);
        await new Promise(res => setTimeout(res, Number.isFinite(ra) && ra > 0 ? ra * 1000 : LIST_RETRY_BACKOFF_MS[attempt - 1]));
      }
      if (isCancelled()) return { why: "cancelled" };
      last = await listPage(listUrl(p));
      if (last.items) return last;
    }
    return last;
  };
  const failedPages = new Map<number, string>();   // page → last failure reason
  const listConc = tune.listConcurrency ?? tune.concurrency ?? CONCURRENCY;
  // Pages 2..N; `k` is 0-based, so page = k + 2.
  await pool(Math.max(0, pages - 1), listConc, isCancelled, async (k) => {
    const r = await fetchWithRetry(k + 2);
    if (r.items) items.push(...r.items);
    else failedPages.set(k + 2, r.why ?? "unknown");
    broadcast(ns, { type: "live_list", loaded: items.length, total: totalCount });
  });
  // Last chance, one page at a time — load, not the page, is the usual reason a page fails.
  if (failedPages.size > 0 && !isCancelled()) {
    log(`↻ ${failedPages.size} list page(s) failed after retries at ${listConc}-way concurrency `
      + `(${[...new Set(failedPages.values())].join(" · ")}) — retrying them one at a time…`, "warn");
    for (const p of [...failedPages.keys()].sort((a, b) => a - b)) {
      const r = await fetchWithRetry(p);
      if (r.items) { items.push(...r.items); failedPages.delete(p); }
      else failedPages.set(p, r.why ?? "unknown");
      broadcast(ns, { type: "live_list", loaded: items.length, total: totalCount });
    }
  }
  const pageFails = failedPages.size;
  // A cancelled pull is also INCOMPLETE (pages were skipped, not empty).
  if (pageFails > 0 || isCancelled()) listIncomplete = true;
  if (pageFails > 0) {
    const reasons = new Map<string, number>();
    for (const w of failedPages.values()) reasons.set(w, (reasons.get(w) ?? 0) + 1);
    log(`⚠ ${pageFails} of ${pages} list page(s) FAILED to load even after retries — this population is INCOMPLETE `
      + `(${items.length} of ${totalCount} rows). Why: ${[...reasons].map(([w, n]) => `${w} ×${n}`).join(" · ")}. `
      + `Treat every "none found" below as unverified and re-run.`, "err");
  // Cache the list only after a COMPLETE paging.
  } else if (opts.listCache) {
    opts.listCache.items = items;
    opts.listCache.at = new Date().toISOString();
  }
  }
  // Optionally drop MCP-experience items (for a non-MCP slice — the list API has no
  // "not" filter, so we filter client-side on the Experience field).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let finalItems: any[] = items;
  if (opts.excludeMcp) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    // Experience read from either casing; anything not "MCP" (including blank) is kept as non-MCP.
    finalItems = items.filter((it: any) => String(it.Experience ?? it.experience ?? "").toUpperCase() !== "MCP");
    log(`Excluded ${items.length - finalItems.length} MCP-experience → ${finalItems.length} non-MCP`, "info");
  }

  // ⚠ ENFORCE the experience filter client-side. `/portal-api/merchants` returns HTTP 200 with the
  // ENTIRE unfiltered list when it does not understand a filter (the same footgun the
  // Merchant Fixer's loadSegment() guards against for `status=`). Trusting
  // `experience=MCP` blindly would silently mix BA merchants into every MCP count, so
  // re-filter on the field and say loudly when the server's rows disagree.
  // ⚠ ENFORCE `status=` client-side for the same reason. A raw `filter` skipped the
  // experience guard below entirely, so a filter the server did not understand would load
  // the ENTIRE fleet and every row would be validated as if it were in the segment.
  if (opts.requireStatus) {
    const wanted  = (Array.isArray(opts.requireStatus) ? opts.requireStatus : [opts.requireStatus])
      .map(s => s.trim()).filter(Boolean);
    const wantSet = new Set(wanted.map(s => s.toLowerCase()));
    const wantLbl = wanted.join(" / ");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const readSt = (it: any) => String(it.Status ?? it.status ?? "").trim().toLowerCase();
    // Three-way split: matching / no Status field (UNKNOWN → excluded and said) / wrong status
    // (server ignored the filter → dropped and said).
    const matching = finalItems.filter(it => wantSet.has(readSt(it)));
    const missing  = finalItems.filter(it => readSt(it) === "").length;
    const wrong    = finalItems.length - matching.length - missing;
    if (wrong > 0) {
      log(`⚠ Brand list returned ${wrong} row(s) whose Status is NOT ${wantLbl} — the server IGNORED the filter. Dropping them; every count below is the re-filtered set.`, "warn");
    }
    if (missing > 0) {
      log(`⚠ ${missing} row(s) carry no Status field — EXCLUDED (unknown ≠ ${wantLbl}).`, "warn");
    }
    if (matching.length === 0) {
      const msg = `Brand list returned ${finalItems.length} row(s) and NONE are Status=${wantLbl} — refusing to run on the wrong population.`;
      // softFail: one status of a multi-status pull contributing nothing is not a reason to
      // fail the others. It is still said out loud — silence here would read as "there are
      // none", which is exactly what this guard exists to prevent.
      if (opts.softFail) { log(`${msg} (continuing — this is one slice of a multi-status pull)`, "warn"); return { rows: [] }; }
      log(msg, "err");
      broadcast(ns, { type: "error", fatal: true, message: msg });
      return { rows: [], fatal: msg };
    }
    finalItems = matching;
  }

  // Runs with a raw `filter` too: a status-sliced MCP dataset passes both, and the server
  // ignoring `experience=` there would mix BA merchants in just the same.
  // Same three-way re-filter for Experience whenever an experience was asked for.
  if (opts.experience) {
    const want = opts.experience.toUpperCase();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const readExp = (it: any) => String(it.Experience ?? it.experience ?? "").toUpperCase();
    const matching = finalItems.filter(it => readExp(it) === want);
    const missing  = finalItems.filter(it => readExp(it) === "").length;
    const wrong    = finalItems.length - matching.length - missing;
    if (wrong > 0) {
      log(`⚠ Brand list returned ${wrong} row(s) whose Experience is NOT ${want} — the server IGNORED the filter. Dropping them; every ${want} count below is the re-filtered set.`, "warn");
    }
    if (missing > 0) {
      log(`⚠ ${missing} row(s) carry no Experience field — EXCLUDED (unknown ≠ ${want}).`, "warn");
    }
    if (matching.length === 0) {
      const msg = `Brand list returned ${finalItems.length} row(s) and NONE are Experience=${want} — refusing to run on the wrong population.`;
      if (opts.softFail) { log(`${msg} (continuing — this is one slice of a multi-status pull)`, "warn"); return { rows: [] }; }
      log(msg, "err");
      broadcast(ns, { type: "error", fatal: true, message: msg });
      return { rows: [], fatal: msg };
    }
    finalItems = matching;
  }
  const listed = finalItems.length;
  // Membership check only: list fields, no readiness. `incomplete` tells the caller whether an
  // ABSENCE can be trusted (a short list must not read as "Upgraded to BA").
  if (opts.listOnly) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rowsOnly: LiveBrandRow[] = finalItems.map((it: any) => ({
      adID:       String(it.AdID ?? it.adID ?? ""),
      status:     String(it.Status ?? ""),
      experience: String(it.Experience ?? it.experience ?? ""),
      platform:   String(it.Platform ?? it.platform ?? ""),
    } as LiveBrandRow));
    log(`${label}: ${rowsOnly.length} brands listed (list only — no readiness reads)${listIncomplete ? " — INCOMPLETE" : ""}`,
        listIncomplete ? "warn" : "ok");
    return { rows: rowsOnly, listed, incomplete: listIncomplete };
  }
  // Hash-slice of a split run (partOf) — applied after every re-filter so the slice is stable.
  if (opts.keep) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    finalItems = finalItems.filter((it: any) => opts.keep!(String(it.AdID ?? it.adID ?? "")));
    log(`${opts.keepLabel ?? "Slice"}: ${finalItems.length} of ${listed} ${label} brands`, "info");
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let wpItems: any[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const exclOf = (it: any) => excludedPlatformOf(String(it.Platform ?? it.platform ?? ""), String(it.AgentKind ?? it.agentKind ?? ""));
  // WordPress / Wix (§2 platform carve-out): pulled aside BEFORE the readiness reads.
  if (opts.excludePlatforms) {
    wpItems    = finalItems.filter(exclOf);
    finalItems = finalItems.filter(it => !exclOf(it));
    const nWp  = wpItems.filter(it => exclOf(it) === "WordPress").length;
    log(`${label}: ${wpItems.length} merchant(s) EXCLUDED (WordPress ${nWp} · Wix ${wpItems.length - nWp}) — `
      + `no readiness / onboarding / Discussion read; counted in the Summary, on no sheet.`, wpItems.length > 0 ? "warn" : "info");
  }
  log(`Loaded ${finalItems.length} ${label} brands — fetching readiness…`, "ok");

  // 2) Per-brand readiness (concurrent) — fills the columns absent from the list.
  const READ_API = `${BASE}/portal-api/merchants/readiness?advertiserId=`;
  const rows: LiveBrandRow[] = new Array(finalItems.length);
  let done = 0;
  const one = async (i: number) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const it: any = finalItems[i];
    const adID = String(it.AdID ?? it.adID ?? "");
    // readiness: null on any failure → every readiness field blank AND readinessRead false, so
    // a blank safetyCheckStatus is never mistaken for the portal's Not Run (see safetyRunState).
    const rd = adID ? await getJson(READ_API + encodeURIComponent(adID), 15000) : null;
    rows[i] = {
      adID,
      status:                 String(it.Status ?? ""),
      experience:             String(it.Experience ?? it.experience ?? ""),
      platform:               String(it.Platform ?? it.platform ?? ""),
      agentKind:              String(it.AgentKind ?? it.agentKind ?? ""),
      // CosmosMetadata kept as a JSON string (export-cell shape); safetyOverrideOf / cosmosStatusOf parse it.
      cosmosMetadata:         typeof it.CosmosMetadata === "string" ? it.CosmosMetadata : JSON.stringify(it.CosmosMetadata ?? ""),
      safetyCheckStatus:      rd ? String(rd.safetyCheckStatus ?? "") : "",
      enrichmentStage2Status: rd ? String(rd.enrichmentStage2Status ?? "") : "",
      isBrandVoiceEnabled:    rd ? (rd.isBrandVoiceEnabled  ?? null) : null,
      isClientConfigEnabled:  rd ? (rd.isClientConfigEnabled ?? null) : null,
      // IsJSEnabled verbatim; absent → "" = UNKNOWN (never false, §2).
      isJSEnabled:            it.IsJSEnabled === undefined || it.IsJSEnabled === null ? "" : String(it.IsJSEnabled),
      readinessRead:          !!rd && typeof rd === "object",
      safetyCheckAt:          rd ? String(rd.safetyCheckAt ?? "") : "",
    };
    done++;
    if (done % 25 === 0 || done === finalItems.length)
      broadcast(ns, { type: "live_progress", done, total: finalItems.length });
  };
  await pool(finalItems.length, tune.concurrency ?? CONCURRENCY, isCancelled, one);

  // Real Unsafe candidates only: read the Discussion for a status repair out of Blocked on
  // Safety (`safetyRepairOf`). A handful of merchants, not the fleet. A failed read is
  // UNREAD — the merchant stays on the list, labelled, never cleared on a guess.
  // Every Unsafe merchant outside Blocked on Safety — the safety gate keeps them out of the
  // index run, so this is the only Discussion read they get (status repair · block revert ·
  // rollout). Inside Blocked on Safety a revert cannot have happened yet.
  // Indexes of Unsafe merchants NOT in Blocked on Safety — the Real Unsafe candidates.
  const ruIdx = rows.map((r, i) => (r && /^unsafe$/i.test(r.safetyCheckStatus.trim())
    && !/^blocked\s*on\s*safety$/i.test(r.status.trim()) ? i : -1)).filter(i => i >= 0);
  if (ruIdx.length > 0 && !isCancelled()) {
    let repaired = 0, unread = 0;
    await pool(ruIdx.length, tune.concurrency ?? CONCURRENCY, isCancelled, async (k) => {
      const r = rows[ruIdx[k]];
      const d = await getJson(DISC_API + encodeURIComponent(r.adID), 15000);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      // The Discussion endpoint answers either a bare array or { items: [...] }.
      const items = Array.isArray(d) ? d : Array.isArray((d as any)?.items) ? (d as any).items : null;
      if (!items) { r.safetyRepairRead = false; unread++; return; }
      const rep = safetyRepairOf(items);
      r.safetyRepairRead = true;
      r.safetyRepair = rep ? `${rep.user} · ${rep.at} · ${rep.text}` : "";
      r.blockRevert = blockRevertOf(items);
      r.rollout = parseRollout(items);
      if (rep) repaired++;
    });
    log(`${label}: Real Unsafe check — ${ruIdx.length} Unsafe merchant(s) outside Blocked on Safety · `
      + `${repaired} cleared by a status repair (${SAFETY_REPAIR_USERS.join(", ")}) · ${unread} Discussion UNREAD`,
      unread > 0 ? "warn" : "info");
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  // Excluded-platform rows: list fields only, readiness fields blank, flagged platformExcluded,
  // so the roster still sees them in the pull (they must never read "Upgraded to BA").
  const wpRows: LiveBrandRow[] = wpItems.map((it: any) => ({
    adID:                   String(it.AdID ?? it.adID ?? ""),
    status:                 String(it.Status ?? ""),
    experience:             String(it.Experience ?? it.experience ?? ""),
    platform:               String(it.Platform ?? it.platform ?? ""),
    agentKind:              String(it.AgentKind ?? it.agentKind ?? ""),
    cosmosMetadata:         "",
    safetyCheckStatus:      "",
    enrichmentStage2Status: "",
    isBrandVoiceEnabled:    null,
    isClientConfigEnabled:  null,
    isJSEnabled:            "",
    platformExcluded:       exclOf(it),
  }));
  // NOTE: `incomplete` is not returned on this (full) path — only logged above.
  return { rows: [...rows.filter(Boolean), ...wpRows], listed };
}
