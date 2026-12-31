/**
 * BA Ship Analysis — "MCP → BA Upgrade" vs "Non-MCP" cohort extraction.
 *
 *   npm run ba:ship                       # reads ./BA Shipped.csv, resumes from cache
 *   npm run ba:ship -- --launch           # open the debug Chrome to sign into MerchantPortal
 *   npm run ba:ship -- --file=input.xlsx --limit=200
 *   npm run ba:ship -- --offline          # re-analyse the cache only, fetch nothing
 *
 * ── Data source ───────────────────────────────────────────────────────────────
 * There is no log warehouse to query here: the per-merchant log history lives behind
 * the MerchantPortal portal at
 *     GET /portal-api/brands/discussion?advertiserId=<adID>
 * returning `{ id, text, user, timestamp, type }[]` newest-first, where `type` is
 * "status_change" | "comment" and `user` is the actor — a processor name
 * (`mcp_to_ba_upgrade_processor`, `flighting_sync_processor`, …) or `internal_trigger`.
 * Calls are issued INSIDE an authenticated page (CDP debug Chrome on :9222) because the
 * portal cookies are SameSite-scoped — same pattern as the Hub tools.
 *
 * Every fetched discussion is cached verbatim to tools/data/ba-ship-cache.jsonl, so the
 * expensive pull happens once and re-analysis (`--offline`) is instant.
 *
 * ── The extraction, as a query ────────────────────────────────────────────────
 * If these logs are ever mirrored into a real table (Kusto/SQL), this is the same logic:
 *
 *   -- 1. ship event: first status change into Shipped
 *   ship AS (
 *     SELECT merchant_id, MIN(timestamp) AS shipped_datetime
 *     FROM   brand_discussion
 *     WHERE  type = 'status_change' AND text LIKE '%to "Shipped"%'
 *     GROUP BY merchant_id )
 *   -- 2. MCP upgrade flag: processor AND message. NOTE the timing caveat below — the
 *   --    `AND d.timestamp <= s.shipped_datetime` clause is only applied with
 *   --    --mcp-window=before-ship, because in the live logs the upgrade lands AFTER the
 *   --    ship event for effectively every merchant.
 *   mcp AS (
 *     SELECT d.merchant_id, MIN(d.timestamp) AS mcp_datetime
 *     FROM   brand_discussion d JOIN ship s ON s.merchant_id = d.merchant_id
 *     WHERE  d.user = 'mcp_to_ba_upgrade_processor'
 *       AND  d.text LIKE '%Experience set to BA via mcp_to_ba_upgrade%'
 *     GROUP BY d.merchant_id )
 *   -- 3. pre-ship log history for the non-MCP cohort
 *   SELECT s.merchant_id,
 *          IIF(m.merchant_id IS NULL, 'FALSE', 'TRUE')      AS is_mcp_upgrade,
 *          s.shipped_datetime,
 *          IIF(m.merchant_id IS NULL,
 *              STRING_AGG(d.timestamp + ' | ' + d.user + ' | ' + d.text, char(10))
 *                WITHIN GROUP (ORDER BY d.timestamp), '')   AS pre_ship_log_history
 *   FROM ship s LEFT JOIN mcp m ON m.merchant_id = s.merchant_id
 *   LEFT JOIN brand_discussion d
 *          ON d.merchant_id = s.merchant_id AND d.timestamp < s.shipped_datetime
 *         AND (d.type = 'status_change' OR d.user LIKE '%\_processor' OR d.user = 'internal_trigger')
 *   GROUP BY s.merchant_id, s.shipped_datetime, m.merchant_id;
 *
 * ── Flags ─────────────────────────────────────────────────────────────────────
 *   --file=<csv|xlsx|txt>  Merchant list (default "BA Shipped.csv"). AdID column auto-detected.
 *   --all                  Keep every row; default keeps Status=Shipped + Experience=BA when
 *                          those columns exist.
 *   --limit=N              Only the first N merchants (smoke test).
 *   --ship=first|last      Which Shipped transition is Shipped_Datetime (default first —
 *                          sync bounces re-enter Shipped repeatedly).
 *   --tz=utc|local         Date bucketing for the daily aggregation (default utc).
 *   --mcp-match=strict|processor|message
 *                          strict (default) = processor AND message, per spec.
 *   --mcp-window=any|before-ship
 *                          any (default) = the upgrade log counts wherever it appears.
 *                          before-ship = the literal spec rule. ⚠ In the live logs the
 *                          `mcp_to_ba_upgrade` line lands AFTER the Status→Shipped change
 *                          for effectively every merchant (status and experience are
 *                          independent axes, and no second Shipped transition follows the
 *                          flip), so before-ship labels real MCP upgrades as Non-MCP.
 *                          Column MCP_Vs_Ship reports the ordering either way.
 *   --concurrency=N        In-page parallel fetches per batch (default 8).
 *   --delay=MS             Pause between batches (default 250).
 *   --full-history         Pre_Ship_Log_History keeps EVERY pre-ship log, including comments
 *                          by human actors (e.g. someone@microsoft.com); default keeps
 *                          status changes + processor / internal_trigger logs only.
 *   --offline              Analyse the cache only; never open Chrome.
 *   --no-cache             Ignore the cache and refetch everything.
 *   --cache=<path>         Cache file (default tools/data/ba-ship-cache.jsonl).
 *   --out=<path.xlsx>      Output workbook (default <date>_BA-Ship-Analysis.xlsx in cwd).
 *   --launch               Open the debug Chrome (profile chrome-debug-rfm) and exit.
 *
 * Env overrides: BA_MCP_PROCESSOR_RE · BA_MCP_MESSAGE_RE · BA_LOG_ACTOR_RE · CDP_PORT
 */

import * as fs   from "fs";
import * as os   from "os";
import * as path from "path";
import * as cp   from "child_process";
import * as XLSX from "xlsx";
import { PORTAL_BASE, PORTAL_HOST } from "./modules/portal-host";

// ── Constants ─────────────────────────────────────────────────────────────────

const CDP_PORT   = process.env.CDP_PORT || "9222";
const CDP_URL    = `https://example.invalid`;
const BASE       = PORTAL_BASE;
const PORTAL_URL = `${BASE}/portal/brands`;
const DISC_API   = `${BASE}/portal-api/brands/discussion?advertiserId=`;

const CACHE_DEFAULT = path.join(__dirname, "data", "ba-ship-cache.jsonl");

/** Actor of the `mcp_to_ba_upgrade` log line. */
const MCP_PROCESSOR_RE = new RegExp(process.env.BA_MCP_PROCESSOR_RE || "^mcp_to_ba_upgrade_processor$", "i");
/** Message body of the same line. */
const MCP_MESSAGE_RE   = new RegExp(process.env.BA_MCP_MESSAGE_RE   || "experience set to BA via mcp_to_ba_upgrade", "i");
/** Which actors count as "processor / internal_trigger" logs for the history column. */
const LOG_ACTOR_RE     = new RegExp(process.env.BA_LOG_ACTOR_RE     || "_processor$|internal_trigger|_sync$|_callback", "i");

const EXCEL_CELL_MAX = 32000;   // hard limit is 32767

// ── Types ─────────────────────────────────────────────────────────────────────

interface DiscItem { id?: number; text?: string; user?: string; timestamp?: string; type?: string; }

interface CacheRec  { adID: string; ok: boolean; status: number; items: DiscItem[]; err?: string; at: string; }

interface Row {
  merchantId:      string;
  isMcpUpgrade:    boolean;
  shippedIso:      string;
  shippedDisplay:  string;
  shippedDate:     string;   // YYYY-MM-DD (tz-bucketed)
  shipFrom:        string;
  shipVia:         string;
  shipActor:       string;
  shipCount:       number;
  lastShippedIso:  string;
  mcpMatch:        "strict" | "processor-only" | "message-only" | "none";
  mcpIso:          string;
  mcpVsShip:       string;   // "before ship" | "after ship" | ""
  mcpAfterShipOnly: boolean;
  baEffectiveIso:  string;   // when the merchant was both Shipped AND on BA
  baEffectiveDate: string;
  preShipHistory:  string;
  firstLog:        string;
  firstActor:      string;
  triggerPath:     string;
  logCount:        number;
  fetchStatus:     string;   // "" = clean
  platform:        string;
  brand:           string;
}

// ── CLI parsing ───────────────────────────────────────────────────────────────

function arg(name: string): string | undefined {
  const p = process.argv.find(a => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!p) return undefined;
  const eq = p.indexOf("=");
  return eq === -1 ? "" : p.slice(eq + 1);
}
const hasFlag = (name: string) => arg(name) !== undefined;
const num = (name: string, dflt: number) => {
  const v = arg(name);
  const n = v === undefined || v === "" ? NaN : Number(v);
  return Number.isFinite(n) ? n : dflt;
};

const OPT = {
  file:        arg("file") || "BA Shipped.csv",
  all:         hasFlag("all"),
  limit:       num("limit", 0),
  ship:        (arg("ship") || "first").toLowerCase() === "last" ? "last" : "first",
  tz:          (arg("tz") || "utc").toLowerCase() === "local" ? "local" : "utc",
  mcpMatch:    (arg("mcp-match") || "strict").toLowerCase(),
  mcpWindow:   (arg("mcp-window") || "any").toLowerCase() === "before-ship" ? "before-ship" : "any",
  concurrency: Math.max(1, num("concurrency", 8)),
  delay:       Math.max(0, num("delay", 250)),
  fullHistory: hasFlag("full-history"),
  offline:     hasFlag("offline"),
  noCache:     hasFlag("no-cache"),
  cache:       arg("cache") || CACHE_DEFAULT,
  out:         arg("out") || "",
};

// ── Input list ────────────────────────────────────────────────────────────────

interface Merchant { adID: string; brand: string; platform: string; }

function readMerchants(file: string): Merchant[] {
  if (!fs.existsSync(file)) throw new Error(`Input not found: ${file}`);
  if (path.extname(file).toLowerCase() === ".txt") {
    return fs.readFileSync(file, "utf8").split(/\r?\n/).map(s => s.trim()).filter(Boolean)
      .map(adID => ({ adID, brand: "", platform: "" }));
  }
  const wb   = XLSX.read(fs.readFileSync(file), { type: "buffer", raw: true });
  const rows = XLSX.utils.sheet_to_json<Record<string, string>>(wb.Sheets[wb.SheetNames[0]], { defval: "" });
  if (rows.length === 0) return [];

  const headers = Object.keys(rows[0]);
  const key = (re: RegExp) => headers.find(h => re.test(h));
  const idKey    = key(/^ad\s*id$|advertiser\s*id|merchant\s*id|^id$|shop|domain|brand\s*id/i) ?? headers[0];
  const brandKey = key(/^brand$|^name$/i);
  const platKey  = key(/^platform$/i);
  const statKey  = key(/^status$/i);
  const expKey   = key(/^experience$/i);

  const seen = new Set<string>();
  const out: Merchant[] = [];
  for (const r of rows) {
    if (!OPT.all) {
      if (statKey && !/shipped/i.test(String(r[statKey]))) continue;
      if (expKey  && !/^ba$/i.test(String(r[expKey]).trim())) continue;
    }
    const adID = String(r[idKey] ?? "").trim();
    if (!adID) continue;
    const k = adID.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({
      adID,
      brand:    brandKey ? String(r[brandKey] ?? "").trim() : "",
      platform: platKey  ? String(r[platKey]  ?? "").trim() : "",
    });
  }
  return out;
}

// ── Cache (JSONL, append-only) ────────────────────────────────────────────────

function loadCache(file: string): Map<string, CacheRec> {
  const m = new Map<string, CacheRec>();
  if (OPT.noCache || !fs.existsSync(file)) return m;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line) as CacheRec;
      if (rec?.adID) m.set(rec.adID.toLowerCase(), rec);   // later line wins
    } catch { /* skip a torn line */ }
  }
  return m;
}

function appendCache(file: string, rec: CacheRec): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(rec) + "\n");
}

// ── Browser ───────────────────────────────────────────────────────────────────

function launchDebugBrowser(): void {
  const profile = path.join(os.tmpdir(), "chrome-debug-rfm");   // shared with the Hub tools
  const paths = [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    path.join(process.env.LOCALAPPDATA ?? "", "Google", "Chrome", "Application", "chrome.exe"),
    "C:\\Program Files (x86)\\\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\\\Edge\\Application\\msedge.exe",
  ];
  for (const bp of paths) {
    if (bp && fs.existsSync(bp)) {
      cp.spawn(bp, [`--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${profile}`, PORTAL_URL],
        { detached: true, stdio: "ignore", windowsHide: false }).unref();
      return;
    }
  }
  cp.exec(`start chrome "--remote-debugging-port=${CDP_PORT}" "--user-data-dir=${profile}" "${PORTAL_URL}"`, { windowsHide: false });
}

/* eslint-disable @typescript-eslint/no-explicit-any */
async function connectPage(): Promise<any> {
  let pw: any;
  try { pw = require("playwright-core"); } catch {
    try { pw = require("@playwright/test"); } catch (e) { throw new Error("Playwright not available: " + String(e)); }
  }
  const browser = await pw.chromium.connectOverCDP(CDP_URL);
  const ctx  = browser.contexts()[0];
  const page = ctx.pages()[0] ?? await ctx.newPage();
  if (!page.url().includes(PORTAL_HOST)) {
    await page.goto(PORTAL_URL, { timeout: 25000, waitUntil: "domcontentloaded" });
    await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {});
  }
  return page;
}

/**
 * Fetch a batch of discussions from inside the authenticated page. Portal cookies are
 * SameSite-scoped, so the call must originate from the portal origin.
 */
async function fetchBatch(page: any, adIDs: string[]): Promise<Array<{ status: number; json: DiscItem[] | null; err?: string }>> {
  const urls = adIDs.map(id => DISC_API + encodeURIComponent(id));
  return page.evaluate(async (list: string[]) => Promise.all(list.map(async u => {
    try {
      const r = await fetch(u, { credentials: "include" });
      const t = await r.text();
      let j: any = null;
      try { j = JSON.parse(t); } catch { /* non-JSON body */ }
      return { status: r.status, json: Array.isArray(j) ? j : (Array.isArray(j?.items) ? j.items : null) };
    } catch (e) {
      return { status: -1, json: null, err: String(e) };
    }
  })), urls);
}
/* eslint-enable @typescript-eslint/no-explicit-any */

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

// ── Log parsing ───────────────────────────────────────────────────────────────

const normState = (s: string) => String(s ?? "").toLowerCase().replace(/[\s_\-"]/g, "");

interface StateChange { from: string; to: string; via: string; actor: string; ts: string; }

/**
 * Status-change events, chronological. Text looks like
 *   Status changed from "Merchant Testing" to "Shipped" (via flighting_sync)
 * and the trailing "(trigger)" / "via " prefix are both optional.
 */
function parseStatusChanges(items: DiscItem[]): StateChange[] {
  return items
    .filter(it => it?.type === "status_change")
    .map(it => {
      const raw   = String(it.text ?? "");
      const paren = /\(([^)]*)\)\s*$/.exec(raw);
      const via   = paren ? paren[1].replace(/^via\s+/i, "").trim() : "";
      const body  = raw.replace(/\([^)]*\)\s*$/, "").trim();
      const m     = /from\s+"?([^"]+?)"?\s+to\s+"?([^"]+?)"?\s*$/i.exec(body);
      return {
        from:  m ? m[1].trim() : "",
        to:    m ? m[2].trim() : "",
        via,
        actor: String(it.user ?? ""),
        ts:    String(it.timestamp ?? ""),
      };
    })
    .filter(sc => sc.to);
}

/** Sort oldest-first; the API returns newest-first but never rely on it. */
function chronological(items: DiscItem[]): DiscItem[] {
  return [...items].sort((a, b) => Date.parse(String(a.timestamp ?? "")) - Date.parse(String(b.timestamp ?? "")));
}

function fmtDateTime(iso: string, tz: "utc" | "local"): string {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "";
  const p = (n: number) => String(n).padStart(2, "0");
  return tz === "utc"
    ? `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`
    : `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
const fmtDate = (iso: string, tz: "utc" | "local") => fmtDateTime(iso, tz).slice(0, 10);

function truncate(s: string, max = EXCEL_CELL_MAX): string {
  return s.length <= max ? s : s.slice(0, max - 40) + `\n… truncated (${s.length - max + 40} more chars)`;
}

// ── Analysis ──────────────────────────────────────────────────────────────────

function analyse(m: Merchant, rec: CacheRec | undefined): Row {
  const base: Row = {
    merchantId: m.adID, isMcpUpgrade: false, shippedIso: "", shippedDisplay: "", shippedDate: "",
    shipFrom: "", shipVia: "", shipActor: "", shipCount: 0, lastShippedIso: "",
    mcpMatch: "none", mcpIso: "", mcpVsShip: "", mcpAfterShipOnly: false,
    baEffectiveIso: "", baEffectiveDate: "",
    preShipHistory: "", firstLog: "", firstActor: "", triggerPath: "", logCount: 0,
    fetchStatus: "", platform: m.platform, brand: m.brand,
  };

  if (!rec)      return { ...base, fetchStatus: "not fetched" };
  if (!rec.ok)   return { ...base, fetchStatus: rec.err || `discussion HTTP ${rec.status}` };

  const items = chronological(rec.items ?? []);
  base.logCount = items.length;
  if (items.length === 0) return { ...base, fetchStatus: rec.status === 404 ? "no discussion (404)" : "empty discussion" };

  // ── Shipped event ──
  const changes = parseStatusChanges(items);
  const ships   = changes.filter(c => normState(c.to) === "shipped");
  base.shipCount = ships.length;
  if (ships.length > 0) {
    const pick = OPT.ship === "last" ? ships[ships.length - 1] : ships[0];
    base.shippedIso     = pick.ts;
    base.shippedDisplay = fmtDateTime(pick.ts, OPT.tz as "utc" | "local");
    base.shippedDate    = fmtDate(pick.ts, OPT.tz as "utc" | "local");
    base.shipFrom       = pick.from;
    base.shipVia        = pick.via;
    base.shipActor      = pick.actor;
    base.lastShippedIso = ships[ships.length - 1].ts;
  } else {
    base.fetchStatus = "no Shipped status-change in log";
  }

  // ── MCP → BA upgrade flag ──
  const shipMs = base.shippedIso ? Date.parse(base.shippedIso) : Infinity;
  const isStrict = (it: DiscItem) => MCP_PROCESSOR_RE.test(String(it.user ?? "")) && MCP_MESSAGE_RE.test(String(it.text ?? ""));
  const matcher =
    OPT.mcpMatch === "processor" ? (it: DiscItem) => MCP_PROCESSOR_RE.test(String(it.user ?? "")) :
    OPT.mcpMatch === "message"   ? (it: DiscItem) => MCP_MESSAGE_RE.test(String(it.text ?? "")) :
                                   isStrict;

  const hits   = items.filter(matcher);
  const before = hits.filter(it => Date.parse(String(it.timestamp ?? "")) <= shipMs);
  // Observed in the live logs: the upgrade almost always fires AFTER the Status→Shipped
  // change (status and experience are independent axes, and no second Shipped transition
  // follows the flip). A before-ship-only window therefore mislabels real MCP upgrades as
  // Non-MCP, so the default window is order-agnostic; --mcp-window=before-ship is the
  // literal reading.
  if (hits.length > 0) base.mcpIso = String((before[0] ?? hits[0]).timestamp ?? "");
  base.mcpAfterShipOnly = hits.length > 0 && before.length === 0 && !!base.shippedIso;
  base.isMcpUpgrade = OPT.mcpWindow === "before-ship" ? before.length > 0 : hits.length > 0;
  base.mcpVsShip = hits.length === 0 || !base.shippedIso ? "" : before.length > 0 ? "before ship" : "after ship";

  // Partial signals matter: a template change must not silently mint a Non-MCP merchant.
  const procHit = items.some(it => MCP_PROCESSOR_RE.test(String(it.user ?? "")));
  const msgHit  = items.some(it => MCP_MESSAGE_RE.test(String(it.text ?? "")));
  base.mcpMatch = items.some(isStrict) ? "strict" : procHit ? "processor-only" : msgHit ? "message-only" : "none";

  // ── Pre-ship log history (non-MCP root cause) ──
  const preShip = items.filter(it => {
    const ts = Date.parse(String(it.timestamp ?? ""));
    if (!(ts < shipMs)) return false;                      // strictly before the ship event
    if (OPT.fullHistory) return true;                      // includes human actors' comments
    return it.type === "status_change" || LOG_ACTOR_RE.test(String(it.user ?? ""));
  });

  const line = (it: DiscItem) =>
    `${fmtDateTime(String(it.timestamp ?? ""), OPT.tz as "utc" | "local")} | ${it.user || "(no actor)"} | ${String(it.text ?? "").replace(/\s+/g, " ").trim()}`;

  if (preShip.length > 0) {
    base.firstLog   = line(preShip[0]);
    base.firstActor = String(preShip[0].user ?? "");
  }
  // Only the non-MCP cohort carries the history, per spec.
  if (!base.isMcpUpgrade) base.preShipHistory = truncate(preShip.map(line).join("\n"));

  // "Shipped AND on BA" — for an MCP upgrade that landed after shipping, the ship date alone
  // credits the merchant to a day when it was still MCP.
  if (base.shippedIso) {
    const effMs = base.isMcpUpgrade && base.mcpIso
      ? Math.max(Date.parse(base.shippedIso), Date.parse(base.mcpIso))
      : Date.parse(base.shippedIso);
    base.baEffectiveIso  = new Date(effMs).toISOString();
    base.baEffectiveDate = fmtDate(base.baEffectiveIso, OPT.tz as "utc" | "local");
  }

  base.triggerPath = changes
    .filter(c => !base.shippedIso || Date.parse(c.ts) <= shipMs)
    .map(c => `${c.from || "?"}→${c.to}${c.via ? ` (${c.via})` : ""}`)
    .join("  |  ");

  return base;
}

// ── Export ────────────────────────────────────────────────────────────────────

function sheet(aoa: unknown[][], widths: number[]): XLSX.WorkSheet {
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws["!cols"] = widths.map(w => ({ wch: w }));
  if (aoa.length > 1) {
    ws["!autofilter"] = { ref: XLSX.utils.encode_range({ s: { c: 0, r: 0 }, e: { c: aoa[0].length - 1, r: aoa.length - 1 } }) };
  }
  return ws;
}

function exportResults(rows: Row[], outPath: string, meta: string[][]): void {
  const wb = XLSX.utils.book_new();

  // ── Output 1: Detailed Merchant Level Data ──
  const detailHead = [
    "Merchant_ID", "Is_MCP_Upgrade", "Shipped_Datetime", "Pre_Ship_Log_History",
    "Shipped_Date", "Ship_From_State", "Ship_Trigger", "Ship_Actor", "Ship_Event_Count",
    "MCP_Match", "MCP_Log_Datetime", "MCP_Vs_Ship", "MCP_After_Ship_Only",
    "BA_Effective_Datetime", "BA_Effective_Date",
    "First_Initiating_Log", "First_Actor", "Status_Trigger_Path",
    "Brand", "Platform", "Log_Count", "Data_Note",
  ];
  const detail = [detailHead, ...rows.map(r => [
    r.merchantId, r.isMcpUpgrade ? "TRUE" : "FALSE", r.shippedDisplay, r.preShipHistory,
    r.shippedDate, r.shipFrom, r.shipVia, r.shipActor, r.shipCount,
    r.mcpMatch, r.mcpIso ? fmtDateTime(r.mcpIso, OPT.tz as "utc" | "local") : "", r.mcpVsShip, r.mcpAfterShipOnly ? "TRUE" : "",
    r.baEffectiveIso ? fmtDateTime(r.baEffectiveIso, OPT.tz as "utc" | "local") : "", r.baEffectiveDate,
    r.firstLog, r.firstActor, r.triggerPath,
    r.brand, r.platform, r.logCount, r.fetchStatus,
  ])];
  const wsDetail = sheet(detail, [42, 14, 20, 90, 12, 18, 24, 28, 16, 16, 20, 14, 18, 22, 16, 60, 28, 60, 26, 12, 10, 30]);
  XLSX.utils.book_append_sheet(wb, wsDetail, "Merchant Detail");

  // ── Output 2: Daily Aggregation ──
  const dailyAoa = (dateOf: (r: Row) => string, label: string): unknown[][] => {
    const byDate = new Map<string, { total: number; mcp: number }>();
    for (const r of rows) {
      const d = dateOf(r);
      if (!d) continue;                                  // no ship event → not a shipped day
      const b = byDate.get(d) ?? { total: 0, mcp: 0 };
      b.total++;
      if (r.isMcpUpgrade) b.mcp++;
      byDate.set(d, b);
    }
    const body = [...byDate.keys()].sort().map(d => {
      const b   = byDate.get(d)!;
      const non = b.total - b.mcp;
      return [d, b.total, b.mcp, non, Number(((non / b.total) * 100).toFixed(2))];
    });
    const tot    = body.reduce((s, r) => s + (r[1] as number), 0);
    const totMcp = body.reduce((s, r) => s + (r[2] as number), 0);
    return [
      [label, "Total_Shipped", "MCP_Upgrade_Count", "Non_MCP_Count", "Non_MCP_Percentage"],
      ...body,
      ...(tot > 0 ? [["TOTAL", tot, totMcp, tot - totMcp, Number((((tot - totMcp) / tot) * 100).toFixed(2))]] : []),
    ];
  };
  const wsDaily = sheet(dailyAoa(r => r.shippedDate, "Shipped_Date"), [16, 15, 20, 16, 20]);
  XLSX.utils.book_append_sheet(wb, wsDaily, "Daily Aggregation");
  // Same cohorts keyed on the day the merchant was both Shipped AND on BA — the ship date
  // alone credits a post-ship MCP upgrade to a day the merchant was still MCP.
  XLSX.utils.book_append_sheet(wb, sheet(dailyAoa(r => r.baEffectiveDate, "BA_Effective_Date"), [18, 15, 20, 16, 20]),
    "Daily Agg (BA Effective)");

  // ── Non-MCP root-cause rollup ──
  const nonMcp = rows.filter(r => !r.isMcpUpgrade && r.shippedDate);
  const group = (dim: string, keyOf: (r: Row) => string) => {
    const m = new Map<string, { n: number; sample: string }>();
    for (const r of nonMcp) {
      const k = keyOf(r) || "(none)";
      const g = m.get(k) ?? { n: 0, sample: r.merchantId };
      g.n++;
      m.set(k, g);
    }
    return [...m.entries()].sort((a, b) => b[1].n - a[1].n)
      .map(([k, g]) => [dim, k, g.n, nonMcp.length ? Number(((g.n / nonMcp.length) * 100).toFixed(2)) : 0, g.sample]);
  };
  const rootCause = [
    ["Dimension", "Value", "Non_MCP_Merchants", "Pct_Of_Non_MCP", "Sample_Merchant_ID"],
    ...group("Ship trigger (via)", r => r.shipVia),
    ...group("Ship actor",          r => r.shipActor),
    ...group("First initiating log actor", r => r.firstActor),
    ...group("MCP match signal",    r => r.mcpMatch),
    ...group("Status trigger path", r => r.triggerPath.slice(0, 240)),
  ];
  XLSX.utils.book_append_sheet(wb, sheet(rootCause, [26, 80, 20, 18, 42]), "Non-MCP Root Cause");

  // ── Summary ──
  const noShip   = rows.filter(r => !r.shippedDate).length;
  const errors   = rows.filter(r => r.fetchStatus && !/no Shipped status-change/.test(r.fetchStatus)).length;
  const afterShip = rows.filter(r => r.mcpAfterShipOnly).length;
  const partial   = rows.filter(r => r.mcpMatch === "processor-only" || r.mcpMatch === "message-only").length;
  // Headline rates use the shipped population only, so they tie out with the Daily TOTAL row.
  const shipped    = rows.filter(r => r.shippedDate);
  const shippedMcp = shipped.filter(r => r.isMcpUpgrade).length;
  const summary = [
    ["Metric", "Value"],
    ["Merchants in input",                       rows.length],
    ["With a Shipped status-change",             shipped.length],
    ["MCP → BA Upgrade (TRUE) — of shipped",     shippedMcp],
    ["Non-MCP (FALSE) — of shipped",             shipped.length - shippedMcp],
    ["Non-MCP % — of shipped",                   shipped.length ? Number((((shipped.length - shippedMcp) / shipped.length) * 100).toFixed(2)) : 0],
    ["", ""],
    ["MCP → BA Upgrade (TRUE) — whole input",    rows.filter(r => r.isMcpUpgrade).length],
    ["Non-MCP (FALSE) — whole input",            rows.filter(r => !r.isMcpUpgrade).length],
    ["", ""],
    ["MCP upgrade logged BEFORE the ship event", rows.filter(r => r.mcpVsShip === "before ship").length],
    ["MCP upgrade logged AFTER the ship event",  rows.filter(r => r.mcpVsShip === "after ship").length],
    ["", ""],
    ["⚠ No Shipped status-change in log",        noShip],
    ["⚠ Discussion unavailable / fetch error",   errors],
    ["⚠ MCP log found only AFTER shipping",      afterShip],
    ["⚠ Partial MCP signature (processor XOR message)", partial],
    ["", ""],
    ...meta,
  ];
  XLSX.utils.book_append_sheet(wb, sheet(summary, [46, 60]), "Summary");

  XLSX.writeFile(wb, outPath);

  const stem = outPath.replace(/\.xlsx$/i, "");
  fs.writeFileSync(`${stem}.csv`,       XLSX.utils.sheet_to_csv(wsDetail));
  fs.writeFileSync(`${stem}_Daily.csv`, XLSX.utils.sheet_to_csv(wb.Sheets["Daily Aggregation"]));

  console.log(`\n✔ ${outPath}`);
  console.log(`✔ ${stem}.csv`);
  console.log(`✔ ${stem}_Daily.csv`);
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  if (hasFlag("launch")) {
    launchDebugBrowser();
    console.log("Opened the debug Chrome (profile: chrome-debug-rfm). Sign into MerchantPortal, then re-run without --launch.");
    return;
  }

  let merchants = readMerchants(OPT.file);
  if (OPT.limit > 0) merchants = merchants.slice(0, OPT.limit);
  console.log(`Input: ${OPT.file} → ${merchants.length} merchants${OPT.all ? "" : " (Status=Shipped, Experience=BA)"}`);

  const cache = loadCache(OPT.cache);
  const todo  = merchants.filter(m => !cache.has(m.adID.toLowerCase()));
  console.log(`Cache: ${cache.size} discussions on disk · ${todo.length} to fetch${OPT.offline ? " (offline — skipping)" : ""}`);

  if (todo.length > 0 && !OPT.offline) {
    let page: any;
    try {
      page = await connectPage();
      console.log(`Connected to Chrome on ${CDP_URL}`);
    } catch (e) {
      console.error(`Cannot reach the debug Chrome: ${String(e).split("\n")[0]}`);
      console.error(`Start it (and sign in) with:  npm run ba:ship -- --launch`);
      process.exitCode = 1;
      return;
    }

    const t0 = Date.now();
    let done = 0, failed = 0;
    for (let i = 0; i < todo.length; i += OPT.concurrency) {
      const batch = todo.slice(i, i + OPT.concurrency);
      let res: Array<{ status: number; json: DiscItem[] | null; err?: string }>;
      try {
        res = await fetchBatch(page, batch.map(m => m.adID));
      } catch (e) {
        res = batch.map(() => ({ status: -1, json: null, err: String(e).split("\n")[0].slice(0, 160) }));
      }

      let throttled = false;
      for (let k = 0; k < batch.length; k++) {
        const r = res[k] ?? { status: -1, json: null, err: "no response" };
        if (r.status === 429) throttled = true;
        const ok  = r.status === 200 || r.status === 404;
        const rec: CacheRec = {
          adID:   batch[k].adID,
          ok,
          status: r.status,
          items:  ok ? (r.json ?? []) : [],
          at:     new Date().toISOString(),
          ...(ok ? {} : { err: r.err || `discussion HTTP ${r.status}` }),
        };
        appendCache(OPT.cache, rec);
        cache.set(batch[k].adID.toLowerCase(), rec);
        if (!ok) failed++;
      }

      done += batch.length;
      if (done % 200 < OPT.concurrency || done === todo.length) {
        const rate = done / Math.max(1, (Date.now() - t0) / 1000);
        const eta  = Math.round((todo.length - done) / Math.max(0.01, rate));
        console.log(`  ${done}/${todo.length} fetched · ${failed} failed · ${rate.toFixed(1)}/s · ETA ${Math.floor(eta / 60)}m${eta % 60}s`);
      }
      if (throttled) {
        console.log("  429 throttled — backing off 30s");
        await sleep(30_000);
      } else if (OPT.delay) {
        await sleep(OPT.delay);
      }
    }
    if (failed > 0) console.log(`⚠ ${failed} discussions could not be read — see Data_Note; re-run to retry only those.`);
  }

  const rows = merchants.map(m => analyse(m, cache.get(m.adID.toLowerCase())));

  const date = new Date().toISOString().slice(0, 10);
  const out  = OPT.out || path.resolve(process.cwd(), `${date}_BA-Ship-Analysis.xlsx`);
  exportResults(rows, out, [
    ["Run at",                new Date().toISOString()],
    ["Input file",            path.resolve(OPT.file)],
    ["Shipped event picked",  OPT.ship === "last" ? "last transition into Shipped" : "first transition into Shipped"],
    ["Date bucketing",        OPT.tz.toUpperCase()],
    ["MCP match mode",        OPT.mcpMatch],
    ["MCP window",            OPT.mcpWindow === "before-ship" ? "upgrade log must precede the ship event" : "upgrade log anywhere in the log (order-agnostic)"],
    ["Pre-ship history scope", OPT.fullHistory ? "every pre-ship log" : "status changes + processor / internal_trigger"],
    ["MCP processor regex",   MCP_PROCESSOR_RE.source],
    ["MCP message regex",     MCP_MESSAGE_RE.source],
    ["Pre-ship actor regex",  LOG_ACTOR_RE.source],
    ["Cache",                 path.resolve(OPT.cache)],
  ]);

  const shipped = rows.filter(r => r.shippedDate);
  const mcp     = shipped.filter(r => r.isMcpUpgrade).length;
  console.log(`\n${rows.length} merchants · ${shipped.length} with a Shipped log event → ${mcp} MCP upgrade · ${shipped.length - mcp} non-MCP · ${rows.length - shipped.length} without a Shipped log event`);
}

main().catch(e => { console.error(e); process.exit(1); });
