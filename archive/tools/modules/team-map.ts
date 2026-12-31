/**
 * tools/modules/team-map.ts  (ns = "tm")
 *
 * Team Map — adID → Analytics project → the merchant's TEAM MEMBER (admin) email addresses.
 * The GUI form of `tools/clarity-team-map.ts`; both surfaces call the functions in this
 * file, so a verdict shown on the tab and a cell in the CLI's workbook cannot disagree.
 *
 * ── Two stages ────────────────────────────────────────────────────────────────
 *   Stage 1 (resolve)  adID → Analytics project ID
 *     MerchantPortal `GET /portal-api/brands?search=<up to 25 comma-joined adIDs>`
 *       → `item.CosmosMetadata.clarityProjectId`.
 *     A chunk that matches NOTHING is retried one adID at a time (the search box
 *     AND-matches some inputs), so a batch quirk never reads as "adID not found".
 *   Stage 2 (scrape)   Analytics project ID → emails
 *     `clarity.microsoft.com/projects/view/<pid>/settings#team`, harvesting BOTH
 *     Analytics's own JSON traffic (`source: network`) and the rendered team list
 *     (`source: dom`) — either alone misses members.
 *
 * ── UNKNOWN is never rendered as a verdict (Domain Rule 0) ────────────────────
 * "No email came back" has several different causes and they are NOT interchangeable:
 *   No Analytics Project  the advertiser exists, Cosmos carries no clarityProjectId
 *   AdID Not Found      MerchantPortal has no such advertiser
 *   Lookup Failed       the MerchantPortal call itself never answered — say so, do not
 *                       file it as "no project"
 *   Access Denied       the project exists, we cannot see its team
 *   Not Found           Analytics says the project does not exist
 *   No Members Found    the team page rendered and carried no email at all
 *   Login Required      the Analytics session expired — NOT an empty team
 *   Not Attempted       the run stopped before this target was reached
 * Every one keeps its own status value, its own count and a Detail that says why.
 * None of them is ever collapsed into a blank cell.
 *
 * A `Login Required` aborts the remaining targets rather than grinding through hundreds
 * of navigations that would each report a fake empty team — the untouched ones are marked
 * `Not Attempted` (never `No Members Found`).
 *
 * Routes:
 *   POST /tm/lookup  — { ids: string[] | "a,b,c", force?: bool, resolveOnly?: bool }
 *   POST /tm/cancel  — cancel an in-progress run
 *   GET  /tm/export  — xlsx of the last run
 *
 * SSE events (ns = "tm"):
 *   { type:"log",     text, cls }
 *   { type:"resolve", done, total }
 *   { type:"row",     index, total, row }
 *   { type:"done",    summary }
 *   { type:"error",   message, fatal? }
 *
 * Requires the shared CDP debug Chrome (localhost:9222) signed into BOTH MerchantPortal and
 * clarity.microsoft.com — they authenticate separately. Reuses /ds/launch-chrome.
 */

import * as http from "http";
import * as fs   from "fs";
import * as path from "path";
import * as XLSX from "xlsx";
import { BroadcastFn, jsonRes, readBody, writeXlsx } from "./shared";
import { BRANDS_API, connectPortal, portalFetchJson, isProjectIdLike } from "./portal";

/* eslint-disable @typescript-eslint/no-explicit-any */

// ── Constants ─────────────────────────────────────────────────────────────────

export const teamUrl = (id: string) =>
  `https://example.invalid)}/settings#team`;

/** Two copies on purpose: `.match()` needs the /g form, `.test()` must stay stateless
 *  (a shared /g regex carries lastIndex between calls and skips every other hit). */
const EMAIL_RE   = /[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/g;
const EMAIL_TEST = /[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/;

export const ROLE_WORDS = [
  "owner", "admin", "administrator", "member", "viewer", "contributor", "editor",
  "read only", "read-only", "manager", "team", "guest", "pending", "invited", "active",
  ...(process.env.CLARITY_ROLE_WORDS ? process.env.CLARITY_ROLE_WORDS.split(",").map(s => s.trim()) : []),
].filter(Boolean);

const RESOLVE_CHUNK = Number(process.env.CLARITY_RESOLVE_CHUNK || 25);   // adIDs per search call
const SCRAPE_MS     = Number(process.env.TM_SCRAPE_TIMEOUT || 20_000);   // per Analytics project
/** Each target costs a full Analytics navigation, so the cap is small by design and the
 *  overflow is ANNOUNCED — a silently truncated run reads as "those merchants have no team". */
const MAX_INPUTS    = Number(process.env.TM_MAX_INPUTS || 600);

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const safeParse = (s: string): any => { try { return JSON.parse(s); } catch { return null; } };

// ── Types ─────────────────────────────────────────────────────────────────────

export type TeamAccessStatus =
  | "OK" | "No Members Found" | "Access Denied" | "Not Found" | "Login Required" | "Error"
  | "No Analytics Project" | "AdID Not Found" | "Lookup Failed" | "Not Attempted";

export interface TeamMember { email: string; role: string; source: "network" | "dom"; }

/** One row per TARGET (advertiser / project), members nested. The flat per-email rows the
 *  workbook needs are derived from this — deriving twice is how two sheets disagree. */
export interface TeamRow {
  advertiserId: string;
  projectId:    string;
  status:       TeamAccessStatus;
  detail:       string;
  members:      TeamMember[];
}

export interface Resolved { advertiserId: string; projectId: string; note: string; }

// ── Stage 1: adID → Analytics project id (MerchantPortal) ─────────────────────────────

/**
 * Resolve advertiser IDs to Analytics project IDs.
 *
 * An unresolved adID always carries the reason it is unresolved: "no project on the
 * advertiser" and "the lookup itself failed" are different facts, and only one of them
 * is about the merchant.
 */
export async function resolveClarityProjectIds(
  page: any,
  adIds: string[],
  onProgress?: (done: number, total: number) => void,
  shouldStop?: () => boolean,
): Promise<Resolved[]> {
  const pidByAd = new Map<string, string>();   // adID(lc) → pid ("" = brand found, no project)
  const seenAd  = new Set<string>();
  /** Per chunk: did the MerchantPortal call itself fail? `undefined` = never attempted. */
  const chunkFailed: (boolean | undefined)[] = [];

  const chunks: string[][] = [];
  for (let i = 0; i < adIds.length; i += RESOLVE_CHUNK) chunks.push(adIds.slice(i, i + RESOLVE_CHUNK));

  let processed = 0;
  for (const chunk of chunks) {
    if (shouldStop?.()) { chunkFailed.push(true); break; }
    const j = await portalFetchJson(
      page,
      `${BRANDS_API}?search=${encodeURIComponent(chunk.join(","))}&page=1&pageSize=200`,
    );
    let matched = 0;
    if (j && Array.isArray(j.items)) {
      for (const it of j.items) {
        const ad = String(it.AdID ?? it.adID ?? "").toLowerCase();
        if (!ad) continue;
        // The portal answers a query it did not understand with the WHOLE 51k list, so only
        // rows whose AdID was actually asked for may be believed (Domain Rule 6).
        if (!chunk.some(c => c.toLowerCase() === ad)) continue;
        const cm  = typeof it.CosmosMetadata === "string" ? safeParse(it.CosmosMetadata) : it.CosmosMetadata;
        const pid = String(cm?.clarityProjectId ?? "").trim();
        seenAd.add(ad);
        if (pid) pidByAd.set(ad, pid);
        else if (!pidByAd.has(ad)) pidByAd.set(ad, "");
      }
      matched = chunk.filter(a => seenAd.has(a.toLowerCase())).length;
    }

    // The batch answered but matched none of this chunk — the search box AND-matches some
    // terms. Retry one at a time before calling any of them missing.
    if (j && Array.isArray(j.items) && matched === 0 && chunk.length > 1) {
      for (const ad of chunk) {
        if (shouldStop?.()) break;
        const jr = await portalFetchJson(page, `${BRANDS_API}?search=${encodeURIComponent(ad)}&page=1&pageSize=5`);
        if (jr && Array.isArray(jr.items)) {
          const it = jr.items.find((x: any) => String(x.AdID ?? x.adID ?? "").toLowerCase() === ad.toLowerCase())
                  ?? (jr.items.length === 1 ? jr.items[0] : null);
          if (it) {
            const cm = typeof it.CosmosMetadata === "string" ? safeParse(it.CosmosMetadata) : it.CosmosMetadata;
            seenAd.add(ad.toLowerCase());
            pidByAd.set(ad.toLowerCase(), String(cm?.clarityProjectId ?? "").trim());
          }
        }
        await sleep(250);
      }
      chunkFailed.push(false);
    } else {
      chunkFailed.push(!j || !Array.isArray(j.items));
    }

    processed += chunk.length;
    onProgress?.(Math.min(processed, adIds.length), adIds.length);
    await sleep(400);
  }

  return adIds.map((ad, idx) => {
    const key = ad.toLowerCase();
    if (seenAd.has(key)) {
      const pid = pidByAd.get(key) || "";
      return { advertiserId: ad, projectId: pid, note: pid ? "" : "No Analytics project on advertiser" };
    }
    // A chunk that was never attempted (cancelled) is UNKNOWN too — not "not found".
    if (chunkFailed[Math.floor(idx / RESOLVE_CHUNK)] !== false) {
      return { advertiserId: ad, projectId: "", note: "MerchantPortal lookup failed" };
    }
    return { advertiserId: ad, projectId: "", note: "AdID not found in MerchantPortal" };
  });
}

/** The stage-1 note → its own status. Never "No Analytics Project" for a failed call. */
export function resolveNoteToStatus(note: string): TeamAccessStatus {
  return /lookup failed/i.test(note) ? "Lookup Failed"
       : /not found/i.test(note)     ? "AdID Not Found"
       : "No Analytics Project";
}

// ── Stage 2 helpers: email extraction ─────────────────────────────────────────

/** Harvest {email → role} out of arbitrary Analytics JSON. */
export function emailsFromJson(node: unknown, acc: Map<string, string>): void {
  if (node == null) return;
  if (Array.isArray(node)) { for (const v of node) emailsFromJson(v, acc); return; }
  if (typeof node !== "object") return;

  const obj = node as Record<string, unknown>;
  let email = "";
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === "string" && /mail|email|upn|user.?name|principal/i.test(k) && EMAIL_TEST.test(v)) {
      email = v.trim().toLowerCase(); break;
    }
  }
  if (!email) {
    for (const v of Object.values(obj)) {
      if (typeof v === "string") {
        const m = v.match(EMAIL_RE);
        if (m && m.length === 1 && v.trim() === m[0]) { email = m[0].toLowerCase(); break; }
      }
    }
  }
  if (email) {
    let role = "";
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === "string" && /role|access|permission|status|state|level|type/i.test(k) && !EMAIL_TEST.test(v)) {
        if (v && v.length < 40) { role = v.trim(); break; }
      }
    }
    const prev = acc.get(email);
    if (prev === undefined || (!prev && role)) acc.set(email, role);
  }
  for (const v of Object.values(obj)) emailsFromJson(v, acc);
}

export interface TeamSink { sink: Map<string, string> | null }

/**
 * Attach ONE response listener to the tab, feeding a swappable per-project sink.
 * (One listener re-pointed per project, rather than a fresh listener per project left
 * attached: hundreds of live listeners on one tab leak and start dropping bodies.)
 */
export function attachTeamSink(page: any): TeamSink {
  const sinkRef: TeamSink = { sink: null };
  page.on("response", async (resp: any) => {
    if (!sinkRef.sink) return;
    try {
      const url = resp.url();
      const ct  = String(resp.headers()["content-type"] || "").toLowerCase();
      if (resp.status() !== 200 || !ct.includes("json") || !/clarity\.microsoft\.com/i.test(url)) return;
      if (!/team|member|user|permission|access|share|invit|settings/i.test(url)) return;
      const body = await resp.json().catch(() => null);
      if (body) emailsFromJson(body, sinkRef.sink);
    } catch { /* body already consumed / not json */ }
  });
  return sinkRef;
}

export interface ScrapeOpts {
  timeoutMs?:  number;
  debugDir?:   string;            // dump html+png when a project renders no email at all
  shouldStop?: () => boolean;     // cancelled / superseded run — bail at the next poll
}

/** Scrape one Analytics project's team page. `page` is reused across projects. */
export async function scrapeProject(
  page: any,
  projectId: string,
  sinkRef: TeamSink,
  opts: ScrapeOpts = {},
): Promise<{ status: TeamAccessStatus; members: TeamMember[]; detail: string }> {
  const perTimeout = opts.timeoutMs ?? SCRAPE_MS;
  const sink = new Map<string, string>();
  sinkRef.sink = sink;
  try {
    await page.goto(teamUrl(projectId), { timeout: perTimeout, waitUntil: "domcontentloaded" });
    await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => {});

    const deadline = Date.now() + perTimeout;
    let domInfo = { emails: [] as { email: string; role: string }[], errorHint: "", loginRedirect: false };
    while (Date.now() < deadline) {
      if (opts.shouldStop?.()) break;
      domInfo = await page.evaluate((roleWords: string[]) => {
        const out: { email: string; role: string }[] = [];
        const seen = new Set<string>();
        const REG = /[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/g;
        const scopeSel = '[class*="team" i],[class*="member" i],[class*="people" i],[class*="settings" i],[data-testid*="team" i],table,[role="list"],[role="table"]';
        const scopes = Array.from(document.querySelectorAll(scopeSel));
        const roots: Element[] = scopes.length ? scopes : [document.body];
        const roleOf = (rowText: string, email: string): string => {
          const rest = rowText.replace(new RegExp(email, "ig"), " ").toLowerCase();
          for (const w of roleWords) if (rest.includes(w.toLowerCase())) return w;
          return "";
        };
        for (const root of roots) {
          const html = (root as HTMLElement).innerText || root.textContent || "";
          const matches = html.match(REG);
          if (!matches) continue;
          for (const raw of matches) {
            const email = raw.toLowerCase();
            if (seen.has(email)) continue;
            let rowText = "";
            const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
            let n: Node | null;
            while ((n = walker.nextNode())) {
              if (n.textContent && n.textContent.toLowerCase().includes(email)) {
                let el: HTMLElement | null = n.parentElement;
                for (let up = 0; el && up < 4; up++, el = el.parentElement) {
                  if (el.matches("tr,li,[role='row'],[role='listitem']") || el.children.length >= 2) break;
                }
                rowText = (el?.innerText || n.textContent || "").slice(0, 300);
                break;
              }
            }
            seen.add(email);
            out.push({ email, role: roleOf(rowText, email) });
          }
        }
        const bodyText = (document.body.innerText || "").toLowerCase();
        const errorHint =
          /you (don't|do not) have (access|permission)|no access|not authorized|access denied|forbidden/.test(bodyText) ? "access" :
          /doesn't exist|does not exist|not found|no project|couldn't find|page not found/.test(bodyText) ? "notfound" : "";
        const loginRedirect = /login\.microsoftonline\.com|\/login|sign in to your account|session has expired|please sign (back )?in|sign in to microsoft|sign in to continue/i.test(location.href + " " + bodyText);
        return { emails: out, errorHint, loginRedirect };
      }, ROLE_WORDS).catch(() => ({ emails: [] as { email: string; role: string }[], errorHint: "", loginRedirect: false }));
      if (sink.size > 0 || domInfo.emails.length > 0 || domInfo.errorHint || domInfo.loginRedirect) break;
      await sleep(600);
    }

    const loginRedirect = domInfo.loginRedirect || /login\.microsoftonline\.com|\/login/i.test(page.url());

    // Network first (it carries the role verbatim), DOM fills the gaps — either source
    // alone misses members, so both are merged and each email says where it came from.
    const merged = new Map<string, TeamMember>();
    for (const [email, role] of sink) merged.set(email, { email, role, source: "network" });
    for (const d of domInfo.emails) {
      const cur = merged.get(d.email);
      if (!cur) merged.set(d.email, { email: d.email, role: d.role, source: "dom" });
      else if (!cur.role && d.role) cur.role = d.role;
    }
    const members = [...merged.values()];

    if (loginRedirect)                    return { status: "Login Required", members, detail: "Analytics session expired — sign into clarity.microsoft.com in the debug window." };
    if (domInfo.errorHint === "access")   return { status: "Access Denied",  members, detail: "No access to this Analytics project." };
    if (domInfo.errorHint === "notfound") return { status: "Not Found",      members, detail: "Analytics says this project does not exist." };
    if (members.length === 0) {
      if (opts.debugDir) {
        try { fs.mkdirSync(opts.debugDir, { recursive: true }); } catch { /* ignore */ }
        await page.content().then((h: string) => fs.writeFileSync(path.join(opts.debugDir as string, `${projectId}.html`), h)).catch(() => {});
        await page.screenshot({ path: path.join(opts.debugDir as string, `${projectId}.png`), fullPage: true }).catch(() => {});
      }
      return { status: "No Members Found", members, detail: "The team list rendered but carried no email address." };
    }
    return { status: "OK", members, detail: "" };
  } catch (e) {
    return { status: "Error", members: [], detail: String(e).split("\n")[0].slice(0, 160) };
  } finally {
    sinkRef.sink = null;
  }
}

// ── Excel ─────────────────────────────────────────────────────────────────────

/** Flat per-email rows. A target with no member still gets ONE row carrying its status —
 *  a merchant that vanishes from the sheet reads as "handled", which it is not. */
export function flattenTeamRows(rows: TeamRow[]): (string | number)[][] {
  const out: (string | number)[][] = [];
  for (const r of rows) {
    if (r.members.length) {
      for (const m of r.members) out.push([r.advertiserId, r.projectId, m.email, m.role, r.status, m.source, r.detail]);
    } else {
      out.push([r.advertiserId, r.projectId, "", "", r.status, "", r.detail]);
    }
  }
  return out;
}

/**
 * The workbook — the ONE definition, used by the hub's /tm/export and by the CLI.
 * Every sheet is written even when it would be empty: "no rows" has to read as
 * *nothing matched*, never as *the export did not run* (Domain Rule 8).
 */
export function buildTeamMapWorkbook(rows: TeamRow[]): XLSX.WorkBook {
  const wb = XLSX.utils.book_new();

  // ── Summary — one row per advertiser / project ──
  const sumHead = ["Advertiser ID", "Analytics Project ID", "Access Status", "Member Count", "Emails", "Detail"];
  const sumAoa: (string | number)[][] = [sumHead, ...rows.map(r => [
    r.advertiserId, r.projectId, r.status, r.members.length,
    r.members.map(m => m.email).join(", "), r.detail,
  ])];
  const ws1 = XLSX.utils.aoa_to_sheet(sumAoa);
  ws1["!cols"] = [30, 16, 18, 12, 80, 50].map(w => ({ wch: w }));
  ws1["!autofilter"] = { ref: ws1["!ref"] as string };
  XLSX.utils.book_append_sheet(wb, ws1, "Summary");

  // ── Team Members — one row per email ──
  const memHead = ["Advertiser ID", "Analytics Project ID", "Email Address", "Role / Status", "Access Status", "Source", "Detail"];
  const memAoa  = [memHead, ...flattenTeamRows(rows)];
  const ws2 = XLSX.utils.aoa_to_sheet(memAoa);
  ws2["!cols"] = [30, 16, 40, 16, 18, 10, 50].map(w => ({ wch: w }));
  ws2["!autofilter"] = { ref: ws2["!ref"] as string };
  XLSX.utils.book_append_sheet(wb, ws2, "Team Members");

  // ── Counts — every status named, so a missing email is always attributable ──
  const by = (s: TeamAccessStatus) => rows.filter(r => r.status === s).length;
  const cntAoa: (string | number)[][] = [
    ["Metric", "Value"],
    ["Targets", rows.length],
    ["With at least one email", rows.filter(r => r.members.length).length],
    ["Email addresses (unique per target)", rows.reduce((n, r) => n + r.members.length, 0)],
    [],
    ["OK", by("OK")],
    ["No Members Found — team page rendered, no email on it", by("No Members Found")],
    ["Access Denied — project exists, we cannot see its team", by("Access Denied")],
    ["Not Found — Analytics has no such project", by("Not Found")],
    ["Login Required — Analytics session expired (NOT an empty team)", by("Login Required")],
    ["Error — navigation/scrape threw", by("Error")],
    ["No Analytics Project — advertiser carries no clarityProjectId", by("No Analytics Project")],
    ["AdID Not Found — MerchantPortal has no such advertiser", by("AdID Not Found")],
    ["Lookup Failed — the MerchantPortal call never answered (UNKNOWN, not 'no project')", by("Lookup Failed")],
    ["Not Attempted — the run stopped before this target", by("Not Attempted")],
    [],
    ["Generated", new Date().toISOString()],
  ];
  const ws3 = XLSX.utils.aoa_to_sheet(cntAoa);
  ws3["!cols"] = [{ wch: 62 }, { wch: 16 }];
  XLSX.utils.book_append_sheet(wb, ws3, "Counts");

  return wb;
}

/** The CSV companion the CLI writes — the Team Members sheet, same rows as the xlsx. */
export function teamMapCsv(wb: XLSX.WorkBook): string {
  return XLSX.utils.sheet_to_csv(wb.Sheets["Team Members"]);
}

// ── Module ────────────────────────────────────────────────────────────────────

interface TmOpts { ids: string[]; force: boolean; resolveOnly: boolean; }

export function createTmModule(broadcast: BroadcastFn) {
  let running    = false;
  let cancelFlag = false;
  let lastRows: TeamRow[] = [];
  /** Bumped per run AND on cancel. A run whose seq is stale stops emitting and bails at its
   *  next checkpoint, so one wedged run can never pin `running` and 409 every later lookup. */
  let runSeq = 0;
  let runStartedAt = 0;

  const log = (text: string, cls: "ok" | "err" | "info" | "warn" = "info") =>
    broadcast("tm", { type: "log", text, cls });

  async function run(opts: TmOpts, seq: number): Promise<void> {
    const alive = () => seq === runSeq;
    const stop  = () => cancelFlag || !alive();
    const slog  = (t: string, c: "ok" | "err" | "info" | "warn" = "info") => { if (alive()) log(t, c); };
    const emit  = (p: Record<string, unknown>) => { if (alive()) broadcast("tm", p); };

    slog("Attaching to the debug Chrome…", "info");
    const { page, ctx, fatal } = await connectPortal();
    if (fatal) {
      slog(fatal, "err");
      slog("Launch it with the Launch Chrome button, and sign into BOTH MerchantPortal and clarity.microsoft.com.", "warn");
      emit({ type: "error", fatal: true, message: fatal });
      return;
    }

    // An input with a dot is an adID/domain and needs MerchantPortal; a short opaque token IS a
    // Analytics project ID and skips stage 1 entirely.
    const adIds      = opts.ids.filter(s => !isProjectIdLike(s));
    const rawProject = opts.ids.filter(s =>  isProjectIdLike(s));
    const targets: { projectId: string; advertiserId: string; }[] = [];
    const rows: TeamRow[] = [];

    if (adIds.length) {
      // Stage 1 needs a signed-in MerchantPortal; a bare redirect answers HTML, not JSON.
      const probe = await portalFetchJson(page, `${BRANDS_API}?page=1&pageSize=1`);
      if (!probe) {
        const m = "MerchantPortal session not authenticated — sign in in the Chrome window, then re-run.";
        slog(m, "err"); emit({ type: "error", fatal: true, message: m });
        return;
      }
      slog(`Stage 1 — resolving ${adIds.length} advertiser ID(s) → Analytics project IDs…`, "info");
      const resolved = await resolveClarityProjectIds(
        page, adIds,
        (done, total) => emit({ type: "resolve", done, total }),
        stop,
      );
      for (const r of resolved) {
        if (r.projectId) targets.push({ projectId: r.projectId, advertiserId: r.advertiserId });
        else rows.push({
          advertiserId: r.advertiserId, projectId: "",
          status: resolveNoteToStatus(r.note), detail: r.note, members: [],
        });
      }
      slog(`  → ${targets.length}/${adIds.length} have a Analytics project · ${adIds.length - targets.length} do not`,
        targets.length ? "ok" : "warn");
    }
    for (const pid of rawProject) targets.push({ projectId: pid, advertiserId: "" });
    if (rawProject.length) slog(`${rawProject.length} input(s) are already Analytics project IDs — stage 1 skipped`, "info");

    const total = rows.length + targets.length;
    let index = 0;
    const push = (r: TeamRow) => { index++; emit({ type: "row", index, total, row: r }); };
    for (const r of rows) push(r);   // the unresolved ones are results too — show them first

    if (opts.resolveOnly) {
      for (const t of targets) {
        const r: TeamRow = { advertiserId: t.advertiserId, projectId: t.projectId,
          status: "Not Attempted", detail: "resolve-only — the Analytics team page was not opened", members: [] };
        rows.push(r); push(r);
      }
      lastRows = rows;
      slog(`Resolve-only — ${targets.length} project ID(s) resolved, no team page opened.`, "ok");
      emit({ type: "done", summary: summarize(rows, cancelFlag) });
      return;
    }

    // Analytics gets its OWN tab: the portal page is a real tab in the user's debug Chrome
    // and navigating it away would hijack their session (and stage 1's in-page fetch).
    let tab: any = null;
    try {
      tab = await ctx.newPage();
    } catch (e) {
      const m = "Could not open a Analytics tab in the debug Chrome: " + String(e).split("\n")[0].slice(0, 140);
      slog(m, "err"); emit({ type: "error", fatal: true, message: m });
      return;
    }
    const sinkRef = attachTeamSink(tab);

    try {
      if (targets.length) slog(`Stage 2 — reading the team page for ${targets.length} Analytics project(s)…`, "info");
      for (let i = 0; i < targets.length; i++) {
        const { projectId, advertiserId } = targets[i];
        if (stop()) {
          for (let j = i; j < targets.length; j++) {
            const r: TeamRow = { advertiserId: targets[j].advertiserId, projectId: targets[j].projectId,
              status: "Not Attempted", detail: "run cancelled before this target", members: [] };
            rows.push(r); push(r);
          }
          break;
        }
        if (tab.isClosed()) tab = await ctx.newPage();
        const res = await scrapeProject(tab, projectId, sinkRef, { shouldStop: stop });
        const row: TeamRow = { advertiserId, projectId, status: res.status, detail: res.detail, members: res.members };
        rows.push(row); push(row);

        // Logged out of Analytics: every remaining project would report a fake empty team.
        // Stop and mark the rest Not Attempted rather than manufacturing hundreds of them.
        if (res.status === "Login Required" && !opts.force) {
          slog("Analytics is not signed in — aborting. Sign into clarity.microsoft.com in the debug window, then re-run "
             + "(or tick Ignore login warning to push through).", "err");
          for (let j = i + 1; j < targets.length; j++) {
            const r: TeamRow = { advertiserId: targets[j].advertiserId, projectId: targets[j].projectId,
              status: "Not Attempted", detail: "aborted after Analytics login required", members: [] };
            rows.push(r); push(r);
          }
          break;
        }
        slog(`[${i + 1}/${targets.length}] ${advertiserId || projectId} — ${res.status}`
          + (res.members.length ? ` · ${res.members.length} email(s)` : ""),
          res.status === "OK" ? "ok" : res.status === "No Members Found" ? "warn" : "info");
      }
    } finally {
      await tab?.close().catch(() => {});
    }

    lastRows = rows;
    const summary = summarize(rows, cancelFlag);
    slog(`Done — ${summary.emails} email(s) across ${summary.withEmails}/${summary.targets} target(s)`
      + (summary.noProject ? ` · ${summary.noProject} without a Analytics project` : "")
      + (summary.unknown ? ` · ${summary.unknown} UNKNOWN (unreadable, not empty)` : ""), "ok");
    emit({ type: "done", summary });
  }

  function summarize(rows: TeamRow[], cancelled: boolean) {
    const by = (s: TeamAccessStatus) => rows.filter(r => r.status === s).length;
    return {
      targets:      rows.length,
      withEmails:   rows.filter(r => r.members.length).length,
      emails:       rows.reduce((n, r) => n + r.members.length, 0),
      ok:           by("OK"),
      noMembers:    by("No Members Found"),
      noProject:    by("No Analytics Project"),
      adIdNotFound: by("AdID Not Found"),
      // Everything we could NOT read, kept apart from "read and empty".
      unknown: by("Lookup Failed") + by("Access Denied") + by("Not Found")
             + by("Login Required") + by("Error") + by("Not Attempted"),
      loginRequired: by("Login Required"),
      notAttempted:  by("Not Attempted"),
      cancelled,
    };
  }

  return {
    async handleRoute(method: string, pathname: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
      if (method === "POST" && pathname === "/tm/lookup") {
        if (running) {
          const secs = Math.round((Date.now() - runStartedAt) / 1000);
          jsonRes(res, 409, { error: `A lookup is already in progress (${secs}s) — press Cancel to release it`, runningSec: secs });
          return true;
        }
        let body: Record<string, unknown> = {};
        try { body = (await readBody(req)) as Record<string, unknown>; } catch { /* empty body ok */ }

        const raw = Array.isArray(body.ids) ? (body.ids as unknown[]).map(String)
                  : String(body.ids ?? "").split(/[\s,;]+/);
        // A pasted list carries URLs, BOM, U+200B and bullets — all landing on the first
        // token. Canonicalise here, before anything is looked up (Domain Rule 6).
        const uniq = [...new Set(raw
          .map(s => s.replace(/[\uFEFF\u200B-\u200D]/g, "").replace(/^[\u2022\-*\s]+/, "").trim())
          .map(s => s.replace(/^https?:\/\//i, "").replace(/\/.*$/, ""))
          // Lower-cased before the de-dup: the portal matches AdIDs case-insensitively and
          // a Analytics project ID is a lowercase token, so two spellings of one merchant
          // would otherwise cost two Analytics navigations and print two rows.
          .map(s => s.toLowerCase())
          .filter(Boolean))];
        const ids = uniq.slice(0, MAX_INPUTS);
        if (ids.length === 0) { jsonRes(res, 400, { error: "No ids supplied" }); return true; }
        if (uniq.length > ids.length) {
          log(`⚠ ${uniq.length} ids supplied — capped to ${MAX_INPUTS} for this run; ${uniq.length - ids.length} NOT checked. `
            + "Raise TM_MAX_INPUTS to lift the cap.", "warn");
        }

        const opts: TmOpts = { ids, force: body.force === true, resolveOnly: body.resolveOnly === true };
        const seq = ++runSeq;
        running = true; cancelFlag = false; runStartedAt = Date.now();
        jsonRes(res, 200, { started: true, count: ids.length });
        run(opts, seq)
          .catch(e => { if (seq === runSeq) broadcast("tm", { type: "error", fatal: true, message: String(e).split("\n")[0] }); })
          .finally(() => { if (seq === runSeq) running = false; });   // a superseded run never clears the new one
        return true;
      }

      if (method === "POST" && pathname === "/tm/cancel") {
        cancelFlag = true; runSeq++; running = false;
        log("Cancel requested — run released", "warn");
        broadcast("tm", { type: "error", fatal: true, message: "Cancelled — the tool is free again." });
        jsonRes(res, 200, { cancelled: true });
        return true;
      }

      if (method === "GET" && pathname === "/tm/export") {
        if (lastRows.length === 0) { jsonRes(res, 404, { error: "No results to export — run a lookup first" }); return true; }
        const buf = writeXlsx(buildTeamMapWorkbook(lastRows));
        res.writeHead(200, {
          "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          "Content-Disposition": `attachment; filename="${new Date().toISOString().slice(0, 10)}_Clarity-Team-Map.xlsx"`,
          "Content-Length": buf.length,
        });
        res.end(buf);
        return true;
      }

      return false;
    },
  };
}
