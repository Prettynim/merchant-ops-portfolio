/**
 * tools/modules/status-check.ts  (ns = "sc")
 *
 * Status & JS Check — paste an adID (or a domain, or a Analytics Project ID) and read the
 * merchant's CURRENT MerchantPortal state: lifecycle Status, the JavaScript signals, and the
 * Analytics Project ID. The GUI form of `tools/merchantportal-status.ts`, with the Analytics
 * project-ID resolution from `tools/analytics-domain-lookup.ts` wired in as the fallback
 * for when an adID is not available.
 *
 * ── Resolution ladder ─────────────────────────────────────────────────────────
 *   1. MerchantPortal batch search  GET /portal-api/merchants?search=<up to 25 comma-joined ids>
 *        exact AdID match                      → "exact adID"
 *        one-and-only-one hit (domain input)   → "single search hit"  (heuristic — recorded)
 *   2. Per-id retry for anything the batch missed (search returns 5, take exact-or-single).
 *   3. Analytics fallback (opt-in, default ON) for inputs still unresolved AND for inputs that
 *      look like a Analytics Project ID: open analytics..com/projects/view/<id>/settings
 *      in a SEPARATE tab, harvest hostname / siteUrl / myShopifyDomain from Analytics's own
 *      GraphQL traffic, then re-search MerchantPortal by that domain → "via Analytics project".
 *   4. Readiness (opt-in, default ON) GET /portal-api/merchants/readiness?advertiserId= for the
 *      safety verdict + enrichment stage — these are NOT on the brand-list payload.
 *
 * The Analytics step runs in its own tab so the MerchantPortal page (and its SPA-authorized
 * in-page fetch) is never navigated away from.
 *
 * Routes:
 *   POST /sc/lookup  — { ids: string[] | "a,b,c", useClarity?: bool, readiness?: bool }
 *   POST /sc/cancel  — cancel an in-progress lookup
 *   GET  /sc/export  — xlsx of the last completed lookup
 *
 * SSE events (ns = "sc"):
 *   { type:"log",  text, cls }
 *   { type:"row",  index, total, row }
 *   { type:"done", summary }
 *   { type:"error", message, fatal? }
 *
 * Requires the shared CDP debug Chrome (localhost:9222) signed into MerchantPortal — and into
 * Analytics too if the project-ID fallback is used. Reuses /ds/launch-chrome + /ds/check-cdp.
 *
 * Where it sits: hub-server.ts delegates `/sc/*` here (tab "🔦 Status & JS"). Read-only —
 * no portal writes. Rules: §0 (a blank field is "absent", never false — see notInstalled and
 * the Cosmos columns), §6 (`?search=` rows are matched back to the input; a bad filter
 * answers with the whole list), §2d split-run (inputs over SPLIT_SIZE run in parts).
 * Vocabulary: adID = merchant key; Cosmos = the `CosmosMetadata` JSON blob on each brand
 * row (eligibility, Analytics project id, script-injection flags).
 *
 * Reading order: ScRow → buildScExcel → createScModule.run (the four-step ladder) → routes.
 */

import * as http from "http";
import * as XLSX from "xlsx";
import { BroadcastFn, jsonRes, readBody, writeXlsx } from "./shared";
import { isProjectIdLike } from "./portal";
import { chunk as splitParts, chunkNote, prependRunStatus, SPLIT_SIZE } from "./split-run";
import { PORTAL_BASE, PORTAL_HOST } from "./portal-host";
import { attachDebugChrome } from "./debug-chrome";

// ── Constants ─────────────────────────────────────────────────────────────────

const BASE       = PORTAL_BASE;
const PORTAL_URL = `${BASE}/portal/brands`;
const BRANDS_API = `${BASE}/portal-api/merchants`;
const READINESS  = `${BASE}/portal-api/merchants/readiness?advertiserId=`;
// Hardcoded debug-Chrome endpoint (does not follow PORTAL_CDP_URL).
const CDP_URL    = "https://example.invalid";

/** Analytics project settings page — loading it makes Analytics fetch the project's site metadata. */
const claritySettingsUrl = (id: string) =>
  `https://example.invalid)}/settings`;

/** Playwright's own `timeout` on connectOverCDP bounds the socket handshake, NOT the target
 *  discovery that follows — a busy debug Chrome can hang the attach indefinitely (observed:
 *  >5 min, no page ever created). Every browser step is therefore raced against a wall clock. */
const ATTACH_MS      = Number(process.env.SC_ATTACH_TIMEOUT || 20000);
const EVAL_MS        = Number(process.env.SC_EVAL_TIMEOUT   || 20000);

const CHUNK          = 1;   // ids per search call: ONE (2026-12-19 — a comma list now answers nothing; see portal.ts)
const CLARITY_BUDGET = Number(process.env.SC_CLARITY_TIMEOUT || 25000);  // ms per Analytics project (load + harvest)
// → 60000 (2026-10-12): past SPLIT_SIZE the run is worked in parts (split-run.ts), exportable
// after each, instead of checking 3,000 and dropping the rest. A memory ceiling only now.
const MAX_INPUTS     = Number(process.env.SC_MAX_INPUTS      || 60000);  // 500 → 1000 → 3000 → 60000

/** Shared with the Team Map tab — one definition, so an input routed to the Analytics
 *  fallback here and there can never be classified two different ways. */
// (Orphaned note: it describes `isProjectIdLike`, now imported from portal.ts above; Team Map is archived.)

/** Promise delay — pacing between portal calls and backoff. */
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** Resolve to `fallback` if `p` has not settled within `ms` — a hung await can never wedge the run. */
function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  let t: NodeJS.Timeout;
  return Promise.race([
    p.then(v => { clearTimeout(t); return v; }, () => { clearTimeout(t); return fallback; }),
    new Promise<T>(r => { t = setTimeout(() => r(fallback), ms); }),
  ]);
}
/** JSON.parse that answers null on bad input — CosmosMetadata arrives as a JSON STRING on list rows. */
const safeParse = (s: string): any => { try { return JSON.parse(s); } catch { return null; } };

/** Strip protocol/path/www so a URL can be fed straight into a brand search.
 *  e.g. "https://example.invalid" → "example-store.com". */
function toDomain(url: string): string {
  if (!url) return "";
  return url.replace(/^https?:\/\//i, "").replace(/^www\./i, "").replace(/[/?#].*$/, "").trim().toLowerCase();
}

// ── Types ─────────────────────────────────────────────────────────────────────

/**
 * One looked-up input. Every field is the portal's value as a STRING; "" means the field was
 * absent / not read (never false). A NOT FOUND row has adID "" and the reason in `detail`.
 */
export interface ScRow {
  input:            string;
  adID:             string;   // "" = not resolved
  brand:            string;
  match:            string;   // exact adID | single search hit | via Analytics project | NOT FOUND
  status:           string;
  cosmosStatus:     string;   // CosmosMetadata.status — ClarityAppInstalled lives ONLY here
  // Cosmos tab fields. Read for EVERY row (they ride along on the brand-list payload, so
  // they cost nothing), but they exist for the Unsafe workflow: when safety says Unsafe,
  // the Cosmos status + isEligible are what say whether the merchant is still eligible to
  // serve. "" = the field was absent from the payload — NOT false.
  cosmosIsEligible: string;   // CosmosMetadata.isEligible ("true"/"false"/"")
  cosmosRaw:        string;   // whole CosmosMetadata JSON (trimmed) — the audit trail
  experience:       string;
  batch:            string;
  platform:         string;
  jsEnabled:        string;   // IsJSEnabled — brand-level verdict ("Unknown" is possible)
  scriptInjection:  string;   // CosmosMetadata.isScriptInjectionEnabled
  forceInjection:   string;   // CosmosMetadata.forceScriptInjection
  agentInstalled:   string;
  agentEnabled:     string;
  testsPassed:      string;
  // NB "" here also results when readiness was NOT read (unticked, or the fetch failed);
  // the export and the Not Run count do not tell those apart from a real Not Run.
  safety:           string;   // readiness.safetyCheckStatus ("" = Not Run)
  enrichment:       string;   // readiness.enrichmentStage2Status
  brandVoice:       string;
  clientConfig:     string;
  clarityProjectId: string;
  url:              string;
  detail:           string;   // how it resolved / why it did not
}

/** Options of one POST /sc/lookup: the inputs, and whether to run ladder steps 3 and 4. */
interface LookupOpts { ids: string[]; useClarity: boolean; readiness: boolean; }

/** Yes/No/Unknown — blank is NOT "not installed", it is "the field never came back". Collapsing
 *  the two is how a fetch gap turns into a fake finding (cf. the BrandVoice/ClientConfig tiles). */
// (Inverted on purpose: the column asks "NOT installed?", so IsAgentInstalled=true ⇒ "No".)
const notInstalled = (r: ScRow): string =>
  !r.adID ? "" : /^true$/i.test(r.agentInstalled) ? "No"
  : /^false$/i.test(r.agentInstalled) ? "Yes" : "Unknown";

// ── Excel ─────────────────────────────────────────────────────────────────────

/**
 * Workbook: [Run Status if PARTIAL] · Status Check (one row per input) · Unsafe (Cosmos) ·
 * Summary. `split` is passed only while a split run is incomplete.
 */
function buildScExcel(rows: ScRow[], split?: { note: string; unchecked: string[] }): Buffer {
  const wb = XLSX.utils.book_new();
  if (split) prependRunStatus(wb, split.note, split.unchecked);
  const head = [
    "Input", "AdID (resolved)", "Found in MerchantPortal", "Match", "Brand",
    "Status", "Cosmos Status", "Cosmos isEligible", "Experience", "Batch", "Platform",
    "IsJSEnabled", "ScriptInjectionEnabled", "ForceScriptInjection",
    "IsAgentInstalled", "IsAgentEnabled", "Not Installed?", "TestsPassed",
    "SafetyCheckStatus", "EnrichmentStage2", "BrandVoice", "ClientConfig",
    "Analytics Project ID", "URL", "Detail", "Cosmos (raw)",
  ];
  const aoa = [head, ...rows.map(r => [
    r.input, r.adID, r.adID ? "Yes" : "No", r.match, r.brand,
    r.status, r.cosmosStatus, r.cosmosIsEligible, r.experience, r.batch, r.platform,
    r.jsEnabled, r.scriptInjection, r.forceInjection,
    r.agentInstalled, r.agentEnabled, notInstalled(r), r.testsPassed,
    // Blank safety on a resolved row prints "Not Run" — including when readiness was not read.
    r.safety || (r.adID ? "Not Run" : ""), r.enrichment, r.brandVoice, r.clientConfig,
    r.clarityProjectId, r.url, r.detail, r.cosmosRaw,
  ])];
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws["!cols"] = [40, 40, 18, 20, 26, 20, 20, 18, 12, 16, 12, 13, 20, 20, 16, 16, 15, 12, 18, 18, 12, 12, 20, 40, 46, 70].map(w => ({ wch: w }));
  ws["!autofilter"] = { ref: XLSX.utils.encode_range({ s: { c: 0, r: 0 }, e: { c: head.length - 1, r: aoa.length - 1 } }) };
  XLSX.utils.book_append_sheet(wb, ws, "Status Check");

  // ── Unsafe sheet ────────────────────────────────────────────────────────────
  // The Unsafe workflow: for a merchant the safety check called Unsafe, what matters next
  // is whether Cosmos still has it eligible/serving. Those two facts live on different
  // tabs in the portal, so this sheet puts them side by side, one row per Unsafe merchant.
  // "" in a Cosmos cell means the field was ABSENT from the payload — not `false`.
  const isUnsafe = (r: ScRow) => /unsafe/i.test(r.safety);
  const unsafeRows = rows.filter(isUnsafe);
  const uHead = [
    "AdID", "Brand", "Status", "SafetyCheckStatus",
    "Cosmos Status", "Cosmos isEligible", "Still eligible?",
    "IsJSEnabled", "IsAgentInstalled", "IsAgentEnabled", "Experience", "Platform",
    "Analytics Project ID", "URL", "Cosmos (raw)",
  ];
  const uAoa = [uHead, ...unsafeRows.map(r => [
    r.adID, r.brand, r.status, r.safety,
    r.cosmosStatus, r.cosmosIsEligible,
    // Spelled out rather than leaving a bare true/false: an Unsafe merchant Cosmos still
    // considers eligible is the case worth chasing.
    /^true$/i.test(r.cosmosIsEligible)  ? "YES — Unsafe but Cosmos says eligible"
      : /^false$/i.test(r.cosmosIsEligible) ? "No — Cosmos marked ineligible"
      : "Unknown — isEligible absent from Cosmos",
    r.jsEnabled, r.agentInstalled, r.agentEnabled, r.experience, r.platform,
    r.clarityProjectId, r.url, r.cosmosRaw,
  ])];
  const wsU = XLSX.utils.aoa_to_sheet(uAoa);
  wsU["!cols"] = [40, 26, 20, 20, 22, 18, 40, 13, 16, 16, 12, 12, 20, 40, 70].map(w => ({ wch: w }));
  wsU["!autofilter"] = { ref: XLSX.utils.encode_range({ s: { c: 0, r: 0 }, e: { c: uHead.length - 1, r: uAoa.length - 1 } }) };
  XLSX.utils.book_append_sheet(wb, wsU, "Unsafe (Cosmos)");

  // ── Summary ── counts that reconcile to Inputs; every tri-state counts its Unknown bucket.
  const found = rows.filter(r => r.adID).length;
  const sum = [
    ["Metric", "Value"],
    ["Inputs", rows.length],
    ["Resolved", found],
    ["Not found", rows.length - found],
    ["  ↳ resolved via Analytics project", rows.filter(r => r.match === "via Analytics project").length],
    ["  ↳ resolved by single search hit (heuristic)", rows.filter(r => r.match === "single search hit").length],
    [],
    ["JS enabled — True",  rows.filter(r => /^true$/i.test(r.jsEnabled)).length],
    ["JS enabled — False", rows.filter(r => /^false$/i.test(r.jsEnabled)).length],
    ["JS enabled — Unknown/blank", rows.filter(r => r.adID && !/^(true|false)$/i.test(r.jsEnabled)).length],
    [],
    ["Agent NOT installed (IsAgentInstalled False)", rows.filter(r => notInstalled(r) === "Yes").length],
    ["Agent installed",                              rows.filter(r => notInstalled(r) === "No").length],
    ["  ↳ installed but NOT enabled",                rows.filter(r => notInstalled(r) === "No" && /^false$/i.test(r.agentEnabled)).length],
    ["Install state Unknown (field absent)",         rows.filter(r => notInstalled(r) === "Unknown").length],
    [],
    ["Safety check — Not Run", rows.filter(r => r.adID && !r.safety).length],
    [],
    ["UNSAFE (see the 'Unsafe (Cosmos)' sheet)", unsafeRows.length],
    ["  ↳ Cosmos isEligible = true (still eligible while Unsafe)", unsafeRows.filter(r => /^true$/i.test(r.cosmosIsEligible)).length],
    ["  ↳ Cosmos isEligible = false",                              unsafeRows.filter(r => /^false$/i.test(r.cosmosIsEligible)).length],
    ["  ↳ Cosmos isEligible absent (unknown, NOT false)",          unsafeRows.filter(r => !r.cosmosIsEligible).length],
    ["Generated", new Date().toISOString()],
  ];
  const ws2 = XLSX.utils.aoa_to_sheet(sum);
  ws2["!cols"] = [{ wch: 44 }, { wch: 26 }];
  XLSX.utils.book_append_sheet(wb, ws2, "Summary");
  return writeXlsx(wb);
}

// ── Module ────────────────────────────────────────────────────────────────────

/**
 * Build the Status & JS module (called once by hub-server.ts; routes `/sc/*`, SSE ns "sc").
 * One lookup at a time; results kept in memory for /sc/export.
 */
export function createScModule(broadcast: BroadcastFn) {
  let running    = false;
  let cancelFlag = false;
  let lastRows: ScRow[] = [];
  /** Split-run status for the export ("" = not split) and the inputs not checked yet. */
  let lastSplit: { note: string; unchecked: string[] } = { note: "", unchecked: [] };
  /** Bumped per lookup AND on cancel. A run whose seq is stale is abandoned: it stops
   *  emitting and bails at its next checkpoint, so one hung run (a wedged CDP attach, a
   *  Analytics tab that never settles) can never pin `running` and 409 every later Check. */
  let runSeq = 0;
  let runStartedAt = 0;

  const log = (text: string, cls: "ok" | "err" | "info" | "warn" = "info") =>
    broadcast("sc", { type: "log", text, cls });

  /**
   * Attach to the debug Chrome; return the portal page AND its context (the Analytics fallback
   * opens a second tab in the same context, sharing the user's Analytics sign-in). Never throws.
   */
  /* eslint-disable @typescript-eslint/no-explicit-any */
  async function connectPage(): Promise<{ page: any; ctx: any; fatal?: string }> {
    let pw: any;
    try { pw = require("playwright-core"); } catch {
      try { pw = require("@playwright/test"); } catch (e) {
        return { page: null, ctx: null, fatal: "Playwright not available: " + String(e) };
      }
    }
    try {
      // Time-box the WHOLE attach on a wall clock — connectOverCDP's own `timeout` bounds the
      // handshake only, so a busy debug Chrome can still hang here forever with no event ever
      // reaching the GUI (and, pre-fix, the run lock pinned until the hub was restarted).
      const attached = await withTimeout((async () => {
        const browser = await attachDebugChrome(pw, ATTACH_MS, CDP_URL);   // HUB_CHROME=v2 ⇒ the hub's own tab
        const ctx  = browser.contexts()[0] ?? await browser.newContext();
        const page = ctx.pages().find((p: any) => p.url().includes(PORTAL_HOST))
                  ?? await ctx.newPage();   // never the user's first tab (2026-12-11)
        return { page, ctx };
      })(), ATTACH_MS, null as null | { page: any; ctx: any });

      if (!attached) {
        return { page: null, ctx: null,
          fatal: `Attach to the debug Chrome timed out after ${Math.round(ATTACH_MS / 1000)}s — close the extra debug Chrome windows (or restart it) and retry.` };
      }
      const { page, ctx } = attached;
      if (!page.url().includes(PORTAL_HOST)) {
        await page.goto(PORTAL_URL, { timeout: 25000, waitUntil: "domcontentloaded" }).catch(() => {});
        await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {});
      }
      return { page, ctx };
    } catch (e) {
      return { page: null, ctx: null, fatal: "Chrome not reachable on port 9222: " + String(e).split("\n")[0].slice(0, 140) };
    }
  }

  /**
   * MerchantPortal authorizes its API through the SPA — issue the call from inside the page.
   * Same contract as portal.ts's portalFetchJson: 3 attempts, `null` = never 200 JSON (UNKNOWN).
   */
  const fetchJson = async (page: any, url: string): Promise<any | null> => {
    for (let attempt = 0; attempt < 3; attempt++) {
      // An in-page fetch on a navigating/wedged tab can never settle — bound every attempt.
      const res = await withTimeout(page.evaluate(async (u: string) => {
        try {
          const r = await fetch(u, { credentials: "include" });
          const t = await r.text();
          let j: any = null; try { j = JSON.parse(t); } catch { /* non-JSON */ }
          return { status: r.status, json: j };
        } catch (e) { return { status: -1, err: String(e) }; }
      }, url).catch(() => ({ status: -2 })), EVAL_MS, { status: -3 } as any);
      if (res && res.status === 200 && res.json) return res.json;
      await sleep(700 * (attempt + 1));
    }
    return null;
  };

  /**
   * Map one brand-list item to an ScRow. Readiness fields start blank (filled by step 4).
   * CosmosMetadata may be a JSON string or an object; an unparseable string ⇒ every Cosmos
   * cell "" (absent). `cosmosRaw` is cut to 900 chars.
   */
  const rowFromItem = (input: string, it: any, match: string, detail = ""): ScRow => {
    const cm = typeof it.CosmosMetadata === "string" ? safeParse(it.CosmosMetadata) : it.CosmosMetadata;
    return {
      input,
      adID:   String(it.AdID ?? it.adID ?? ""),
      brand:  String(it.Brand ?? ""),
      match, detail,
      status:       String(it.Status ?? ""),
      // ClarityAppInstalled (and friends) exist ONLY in the Cosmos-nested status — the
      // top-level Status column never carries them.
      cosmosStatus: String(cm?.status ?? ""),
      cosmosIsEligible: cm?.isEligible === undefined || cm?.isEligible === null ? "" : String(cm.isEligible),
      cosmosRaw: cm ? JSON.stringify(cm).slice(0, 900) : "",
      experience: String(it.Experience ?? ""),
      batch:      String(it.Batch ?? ""),
      platform:   String(it.Platform ?? ""),
      jsEnabled:  String(it.IsJSEnabled ?? ""),
      scriptInjection: cm?.isScriptInjectionEnabled === undefined ? "" : String(cm.isScriptInjectionEnabled),
      forceInjection:  cm?.forceScriptInjection   === undefined ? "" : String(cm.forceScriptInjection),
      agentInstalled:  String(it.IsAgentInstalled ?? ""),
      agentEnabled:    String(it.IsAgentEnabled ?? ""),
      testsPassed:     String(it.TestsPassed ?? ""),
      safety: "", enrichment: "", brandVoice: "", clientConfig: "",
      clarityProjectId: String(cm?.clarityProjectId ?? ""),
      url: String(it.URL ?? ""),
    };
  };

  /** An unresolved input: every field blank, match "NOT FOUND", the reason in `detail`. */
  const notFound = (input: string, detail: string): ScRow => ({
    input, adID: "", brand: "", match: "NOT FOUND", status: "", cosmosStatus: "",
    cosmosIsEligible: "", cosmosRaw: "", experience: "", batch: "",
    platform: "", jsEnabled: "", scriptInjection: "", forceInjection: "", agentInstalled: "",
    agentEnabled: "", testsPassed: "", safety: "", enrichment: "", brandVoice: "",
    clientConfig: "", clarityProjectId: "", url: "", detail,
  });

  /**
   * Analytics settings → every usable search term for the project, best-first, read from
   * Analytics's own GraphQL traffic.
   *
   * Analytics's stored values are not clean. A real observed project returns
   *   hostname          "https://example.invalid"   ← double-prefixed; de-protocols to a slug
   *   siteUrl           "sample-store.example"   ← IS the MerchantPortal adID
   * so a single "hostname wins" pick lands on the mangled value and finds nothing. Return
   * ALL candidates instead and let the caller try each: a `*.myshopify.com` value is the
   * adID itself and therefore ranks first, and a `https-`/`http-` slug prefix (an artifact
   * of a double-prefixed hostname — NOT part of a real adID like
   * `sample-store.example`) is offered stripped as a last resort.
   */
  async function clarityCandidates(ctx: any, projectId: string): Promise<{ candidates: string[]; detail: string }> {
    const tab = await withTimeout(ctx.newPage(), ATTACH_MS, null as any);
    if (!tab) return { candidates: [], detail: "Analytics tab could not be opened (debug Chrome unresponsive)." };
    // First value seen for each key wins (hostname / siteUrl / shopify).
    const found: Record<string, string> = {};
    // Walk any JSON response (depth-capped at 12) and pick up the three keys wherever they sit.
    const harvest = (json: any, depth = 0): void => {
      if (!json || typeof json !== "object" || depth > 12) return;
      if (Array.isArray(json)) { for (const v of json) harvest(v, depth + 1); return; }
      for (const [k, v] of Object.entries(json)) {
        if (typeof v === "string" && v.trim()) {
          const key = k.toLowerCase();
          if (key === "hostname" && !found.hostname) found.hostname = v;
          else if (key === "siteurl" && !found.siteUrl) found.siteUrl = v;
          else if (key === "myshopifydomain" && !found.shopify) found.shopify = v;
        } else harvest(v, depth + 1);
      }
    };
    // Passive network listener: every JSON response from Analytics's own origin is harvested.
    tab.on("response", async (resp: any) => {
      try {
        if (!/analytics\.\.com/i.test(resp.url())) return;
        const ct = String(resp.headers()["content-type"] ?? "");
        if (!/json/i.test(ct)) return;
        harvest(await resp.json());
      } catch { /* body already consumed / not json */ }
    });

    try {
      await tab.goto(claritySettingsUrl(projectId), { timeout: CLARITY_BUDGET, waitUntil: "domcontentloaded" });
      await tab.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {});
      // Poll every 500 ms until a value is harvested, the page shows an access / not-found
      // error or a sign-in wall, or the budget runs out.
      const deadline = Date.now() + CLARITY_BUDGET;
      let err = "", login = false;
      while (Date.now() < deadline && !cancelFlag) {
        const probe = await withTimeout(tab.evaluate(() => {
          const t = (document.body.innerText || "").toLowerCase();
          // The Website URL renders into an <input value=…>, which innerText never shows.
          const vals = Array.from(document.querySelectorAll("input"))
            .map(i => (i as HTMLInputElement).value || "").filter(v => /^https?:\/\//i.test(v));
          return {
            domHit: vals[0] || "",
            err: /you (don't|do not) have (access|permission)|access denied|not authorized|forbidden/.test(t) ? "access"
               : /doesn't exist|does not exist|not found|page not found|no project/.test(t) ? "notfound" : "",
            login: /login\.online\.com|sign in to your account|session has expired/i.test(location.href + " " + t),
          };
        }).catch(() => ({ domHit: "", err: "", login: false })), 8000, { domHit: "", err: "", login: false });
        if (probe.domHit && !found.hostname) found.hostname = probe.domHit;   // DOM fallback
        err = probe.err; login = probe.login;
        if (found.hostname || found.siteUrl || found.shopify || err || login) break;
        await sleep(500);
      }
      if (login) return { candidates: [], detail: "Analytics not signed in — sign into analytics..com in the debug window." };
      if (err === "access")   return { candidates: [], detail: "Analytics: no access to that project." };
      if (err === "notfound") return { candidates: [], detail: "Analytics: project does not exist." };

      // Candidate order before sorting: myShopifyDomain, siteUrl, hostname (all de-protocolled).
      const raw = [found.shopify, found.siteUrl, found.hostname].filter(Boolean).map(toDomain).filter(Boolean);
      // A slug artifact only — never strip it from a genuine `https-…myshopify.com` adID.
      const deslugged = raw
        .filter(d => /^https?-/i.test(d) && !d.endsWith(".myshopify.com"))
        .map(d => d.replace(/^https?-/i, ""));
      const isAdIdLike = (d: string) => d.endsWith(".myshopify.com");
      const candidates = [...new Set([...raw, ...deslugged])]
        .sort((a, b) => Number(isAdIdLike(b)) - Number(isAdIdLike(a)));   // adID-shaped first

      if (candidates.length === 0) return { candidates: [], detail: "Analytics settings loaded but carried no hostname/siteUrl." };
      return { candidates, detail: "" };
    } catch (e) {
      return { candidates: [], detail: "Analytics lookup failed: " + String(e).split("\n")[0].slice(0, 120) };
    } finally {
      await tab.close().catch(() => {});
    }
  }

  /**
   * One lookup: attach → auth probe → per part: ladder steps 1–4 → row events; then the
   * summary. `seq` identifies the run — a cancel or newer run makes it stale, after which it
   * neither logs, emits nor overwrites `lastRows` (see alive / slog / emit).
   */
  async function run(opts: LookupOpts, seq: number): Promise<void> {
    const allInputs = opts.ids;
    const alive  = () => seq === runSeq;                 // false once cancelled/superseded
    const stop   = () => cancelFlag || !alive();
    const slog   = (t: string, c: "ok" | "err" | "info" | "warn" = "info") => { if (alive()) log(t, c); };
    const emit   = (payload: Record<string, unknown>) => { if (alive()) broadcast("sc", payload); };
    slog(`Attaching to the debug Chrome on ${CDP_URL}…`, "info");
    const { page, ctx, fatal } = await connectPage();
    if (fatal) {
      slog(fatal, "err");
      slog("Start it (and sign in) with the Launch Chrome button on the MerchantPortal tab.", "warn");
      emit({ type: "error", fatal: true, message: fatal });
      return;
    }
    slog(`Connected — resolving ${allInputs.length} input(s)`, "ok");

    // Verify the session is really signed in rather than sitting on an SSO redirect.
    const probe = await fetchJson(page, `${BRANDS_API}?page=1&pageSize=1`);
    if (!probe) {
      const m = "MerchantPortal session not authenticated — sign in in the Chrome window, then re-run.";
      slog(m, "err"); emit({ type: "error", fatal: true, message: m });
      return;
    }

    // Past SPLIT_SIZE: every stage below runs per part of ≤ SPLIT_SIZE, and the export is
    // ready after each part instead of after the last input.
    const parts = splitParts(allInputs);
    if (parts.length > 1) slog(`${allInputs.length} input(s) — over ${SPLIT_SIZE}, so worked in ${parts.length} parts; the export is ready after each part.`, "info");
    const rows: ScRow[] = [];   // appended in input order across parts
    lastSplit = { note: "", unchecked: [] };
    // Per-part loop (body not re-indented).
    for (let p = 0; p < parts.length && !stop(); p++) {
    const inputs = parts[p];
    if (parts.length > 1) slog(`Part ${p + 1}/${parts.length} — ${inputs.length} input(s)`, "info");
    // input(lc) → hit. `item: null` + `detail` = a decided miss (ambiguous, Analytics failed, …).
    const hit = new Map<string, { item: any; via: string; detail?: string }>();   // input(lc) → hit
    const direct  = inputs.filter(s => !isProjectIdLike(s));
    const pidOnly = inputs.filter(s => isProjectIdLike(s));
    if (pidOnly.length) slog(`${pidOnly.length} input(s) look like Analytics Project IDs — routing to the Analytics fallback`, "info");

    // ── 1. Batch search ──
    for (let i = 0; i < direct.length && !stop(); i += CHUNK) {
      const chunk = direct.slice(i, i + CHUNK);
      const j = await fetchJson(page, `${BRANDS_API}?search=${encodeURIComponent(chunk.join(","))}&page=1&pageSize=200`);
      // Only EXACT adID matches are taken from the batch (§6 — the rest of the reply is ignored).
      // An unreadable batch just leaves its inputs for the per-id retry below.
      if (j && Array.isArray(j.items)) {
        const byAd = new Map<string, any>();
        for (const it of j.items) {
          const ad = String(it.AdID ?? it.adID ?? "").toLowerCase();
          if (ad) byAd.set(ad, it);
        }
        for (const s of chunk) {
          const it = byAd.get(s.toLowerCase());
          if (it) hit.set(s.toLowerCase(), { item: it, via: "exact adID" });
        }
      }
      slog(`Searched ${Math.min(i + chunk.length, direct.length)}/${direct.length}`, "info");
      await sleep(300);
    }

    // ── 2. Per-id retry for the misses (a domain input rarely equals its adID) ──
    const missed = direct.filter(s => !hit.has(s.toLowerCase()));
    for (const s of missed) {
      if (stop()) break;
      const jr = await fetchJson(page, `${BRANDS_API}?search=${encodeURIComponent(s)}&page=1&pageSize=5`);
      if (jr && Array.isArray(jr.items) && jr.items.length) {
        // Exact adID, else accept a lone hit (labelled heuristic); several hits = ambiguous, not guessed.
        // NB if the portal ignored the search and returned the whole list, pageSize=5 caps it at 5 rows ⇒ "ambiguous".
        const exact = jr.items.find((x: any) => String(x.AdID ?? x.adID ?? "").toLowerCase() === s.toLowerCase());
        const it    = exact ?? (jr.items.length === 1 ? jr.items[0] : null);
        if (it) hit.set(s.toLowerCase(), { item: it, via: exact ? "exact adID" : "single search hit" });
        else if (jr.items.length > 1) hit.set(s.toLowerCase(), { item: null, via: "", detail: `${jr.items.length} brands matched — ambiguous, refine the input` });
      }
      await sleep(250);
    }

    // ── 3. Analytics project-ID fallback ──
    const stillMissing = inputs.filter(s => !hit.get(s.toLowerCase())?.item);
    if (opts.useClarity && stillMissing.length && !stop()) {
      slog(`Analytics fallback for ${stillMissing.length} unresolved input(s)…`, "info");
      const resolvedCands = new Map<string, string[]>();   // input(lc) → ordered candidates
      for (const s of stillMissing) {
        if (stop()) break;
        if (!isProjectIdLike(s)) {
          // Not a project ID and MerchantPortal has never heard of it — Analytics cannot help.
          hit.set(s.toLowerCase(), { item: null, via: "", detail: hit.get(s.toLowerCase())?.detail ?? "Not in MerchantPortal (and not a Analytics Project ID)" });
          continue;
        }
        const { candidates, detail } = await clarityCandidates(ctx, s);
        if (candidates.length) { resolvedCands.set(s.toLowerCase(), candidates); slog(`Analytics ${s} → ${candidates.join(" · ")}`, "ok"); }
        else { hit.set(s.toLowerCase(), { item: null, via: "", detail }); slog(`Analytics ${s} — ${detail}`, "warn"); }
      }

      // Re-search MerchantPortal with each candidate Analytics gave us, best-first, until one lands.
      for (const [inp, candidates] of resolvedCands) {
        if (stop()) break;
        let landed = false;
        for (const cand of candidates) {
          if (stop()) break;
          const jr = await fetchJson(page, `${BRANDS_API}?search=${encodeURIComponent(cand)}&page=1&pageSize=5`);
          const items = jr && Array.isArray(jr.items) ? jr.items : [];
          // Match ladder per candidate: exact adID → brand URL's domain → a lone hit.
          const it = items.find((x: any) => String(x.AdID ?? x.adID ?? "").toLowerCase() === cand)
                  ?? items.find((x: any) => toDomain(String(x.URL ?? "")) === cand)
                  ?? (items.length === 1 ? items[0] : null);
          await sleep(250);
          if (it) {
            hit.set(inp, { item: it, via: "via Analytics project", detail: `Analytics project → ${cand}` });
            landed = true;
            break;
          }
        }
        if (!landed) hit.set(inp, { item: null, via: "", detail: `Analytics gave ${candidates.join(" / ")}, but MerchantPortal has no brand for any of them` });
      }
    } else if (stillMissing.length) {
      // Analytics fallback off (or cancelled): give each miss its reason, keeping any earlier one.
      for (const s of stillMissing) {
        if (!hit.get(s.toLowerCase())?.detail) {
          hit.set(s.toLowerCase(), { item: null, via: "", detail: isProjectIdLike(s) ? "Looks like a Analytics Project ID — enable the Analytics fallback" : "Not found in MerchantPortal" });
        }
      }
    }

    // ── 4. Readiness (safety / enrichment are NOT on the brand-list payload) ──
    for (let i = 0; i < inputs.length; i++) {
      if (stop()) break;
      const s = inputs[i];
      const h = hit.get(s.toLowerCase());
      let row = h?.item ? rowFromItem(s, h.item, h.via, h.detail ?? "") : notFound(s, h?.detail ?? "Not found in MerchantPortal");

      if (opts.readiness && row.adID) {
        const rd = await fetchJson(page, READINESS + encodeURIComponent(row.adID));
        if (rd) {
          // A null safetyCheckStatus is the portal's "Not Run" — keep it distinct from a
          // failed fetch, which must not masquerade as a verdict.
          row = {
            ...row,
            safety:       String(rd.safetyCheckStatus ?? ""),
            enrichment:   String(rd.enrichmentStage2Status ?? ""),
            brandVoice:   rd.isBrandVoiceEnabled   === undefined ? "" : String(rd.isBrandVoiceEnabled),
            clientConfig: rd.isClientConfigEnabled === undefined ? "" : String(rd.isClientConfigEnabled),
          };
        } else {
          // Unread readiness: safety etc. stay "" and the detail says why (see the ScRow.safety note).
          row = { ...row, detail: (row.detail ? row.detail + " · " : "") + "readiness unavailable" };
        }
        await sleep(150);
      }

      rows.push(row);
      emit({ type: "row", index: rows.length, total: allInputs.length, row });
    }

    if (!alive()) return;          // superseded/cancelled — do not clobber the live results
    lastRows = [...rows];
    if (parts.length > 1) {
      lastSplit = { note: chunkNote(p + 1, parts.length, rows.length, allInputs.length, "inputs"),
                    unchecked: allInputs.slice(rows.length) };
      slog(lastSplit.note, p + 1 < parts.length ? "warn" : "ok");
      emit({ type: "part", part: p + 1, parts: parts.length, checked: rows.length, total: allInputs.length });
    }
    }

    if (!alive()) return;
    lastRows = rows;
    // `done` summary — the tab's KPI tiles. safetyNotRun counts every blank safety on a
    // resolved row, i.e. also unread readiness.
    const found = rows.filter(r => r.adID).length;
    const summary = {
      inputs: rows.length,
      resolved: found,
      notFound: rows.length - found,
      viaClarity: rows.filter(r => r.match === "via Analytics project").length,
      heuristic: rows.filter(r => r.match === "single search hit").length,
      jsTrue:  rows.filter(r => /^true$/i.test(r.jsEnabled)).length,
      jsFalse: rows.filter(r => /^false$/i.test(r.jsEnabled)).length,
      safetyNotRun: rows.filter(r => r.adID && !r.safety).length,
      unsafe:            rows.filter(r => /unsafe/i.test(r.safety)).length,
      unsafeEligible:    rows.filter(r => /unsafe/i.test(r.safety) && /^true$/i.test(r.cosmosIsEligible)).length,
      unsafeIneligible:  rows.filter(r => /unsafe/i.test(r.safety) && /^false$/i.test(r.cosmosIsEligible)).length,
      unsafeUnknownElig: rows.filter(r => /unsafe/i.test(r.safety) && !r.cosmosIsEligible).length,
      cancelled: cancelFlag,
    };
    slog(`Done — ${found}/${rows.length} resolved · ${summary.jsFalse} with JS disabled`
      + (summary.viaClarity ? ` · ${summary.viaClarity} via Analytics` : "")
      + (summary.heuristic ? ` · ${summary.heuristic} matched heuristically` : ""), "ok");
    if (summary.unsafe > 0) {
      slog(`Unsafe — ${summary.unsafe} merchant(s): Cosmos isEligible true ${summary.unsafeEligible} · false ${summary.unsafeIneligible} · absent ${summary.unsafeUnknownElig}`
        + (summary.unsafeEligible > 0 ? ` — ⚠ ${summary.unsafeEligible} are Unsafe but STILL eligible in Cosmos` : ""),
        summary.unsafeEligible > 0 ? "warn" : "info");
    } else if (!opts.readiness) {
      slog(`Unsafe tracking needs the readiness lookup — tick "readiness" to populate SafetyCheckStatus (and the Unsafe/Cosmos sheet).`, "warn");
    }
    emit({ type: "done", summary });
  }
  /* eslint-enable @typescript-eslint/no-explicit-any */

  return {
    /** `/sc/*` routes: lookup · cancel · export. Returns true when handled. */
    async handleRoute(method: string, pathname: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
      // POST /sc/lookup { ids, useClarity?, readiness? } — answers at once; rows stream over SSE.
      if (method === "POST" && pathname === "/sc/lookup") {
        if (running) {
          const secs = Math.round((Date.now() - runStartedAt) / 1000);
          jsonRes(res, 409, { error: `A lookup is already in progress (${secs}s) — press Cancel to release it`, runningSec: secs });
          return true;
        }
        let body: Record<string, unknown> = {};
        try { body = (await readBody(req)) as Record<string, unknown>; } catch { /* empty body ok */ }

        // Split + trim + exact de-dup only (not the §6 canonicaliser parseAdIdList).
        const raw = Array.isArray(body.ids) ? (body.ids as unknown[]).map(String)
                  : String(body.ids ?? "").split(/[\s,;]+/);
        const uniq = [...new Set(raw.map(s => s.trim()).filter(Boolean))];
        const ids  = uniq.slice(0, MAX_INPUTS);
        if (ids.length === 0) { jsonRes(res, 400, { error: "No ids supplied" }); return true; }
        // The cap used to truncate in silence — paste 1200, get 1000 checked, no notice.
        // Say it, with the env var that raises it, so a short result is never a mystery.
        if (uniq.length > ids.length) {
          log(`⚠ ${uniq.length} ids supplied — capped to ${MAX_INPUTS} for this run; ${uniq.length - ids.length} NOT checked. Raise SC_MAX_INPUTS to lift the cap.`, "warn");
        }

        const opts: LookupOpts = {
          ids,
          useClarity: body.useClarity !== false,   // default ON
          readiness:  body.readiness  !== false,   // default ON
        };
        const seq = ++runSeq;
        running = true; cancelFlag = false; runStartedAt = Date.now();
        jsonRes(res, 200, { started: true, count: ids.length });
        run(opts, seq)
          .catch(e => { if (seq === runSeq) broadcast("sc", { type: "error", message: String(e).split("\n")[0] }); })
          .finally(() => { if (seq === runSeq) running = false; });   // a superseded run never clears the new one
        return true;
      }

      if (method === "POST" && pathname === "/sc/cancel") {
        // Bumping runSeq abandons the in-flight run outright — a run wedged inside an await
        // would otherwise never observe cancelFlag and would keep the tool locked forever.
        cancelFlag = true; runSeq++; running = false;
        log("Cancel requested — run released", "warn");
        // `error{fatal}` re-enables the Check button without zeroing the KPI tiles the way a
        // synthetic empty `done` summary would.
        broadcast("sc", { type: "error", fatal: true, message: "Cancelled — the tool is free again." });
        jsonRes(res, 200, { cancelled: true });
        return true;
      }

      // GET /sc/export — YYYY-MM-DD_Status-JS-Check.xlsx of the last lookup (UTC date).
      if (method === "GET" && pathname === "/sc/export") {
        if (lastRows.length === 0) { jsonRes(res, 404, { error: "No results to export — run a lookup first" }); return true; }
        const buf = buildScExcel(lastRows, lastSplit.note.startsWith("PARTIAL") ? lastSplit : undefined);
        res.writeHead(200, {
          "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          "Content-Disposition": `attachment; filename="${new Date().toISOString().slice(0, 10)}_Status-JS-Check.xlsx"`,
          "Content-Length": buf.length,
        });
        res.end(buf);
        return true;
      }

      return false;
    },
  };
}
