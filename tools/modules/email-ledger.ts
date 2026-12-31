/**
 * tools/modules/email-ledger.ts — MODULE em
 *
 * The Email Tools tab's memory of who was already mailed, per email type.
 * Location: tools/data/email-sent.json
 *
 * The tab used to hold one pasted list and nothing else, so working 13k merchants
 * 250 at a time meant re-pasting the "already sent" ids by hand every batch. The
 * ledger makes the batch a DERIVED thing: the next batch is always the first N ids
 * of the pasted list that the ledger has no entry for. Paste the whole fleet once;
 * re-paste it any day — what was sent stays out.
 *
 * Two outcomes, never folded together:
 *   sent      — the Analytics page accepted the batch (or an imported history says so)
 *   rejected  — Analytics refused the id (e.g. "already sent"); the verbatim error is kept.
 *               Excluded from later batches, and releasable — a rejection is not a send.
 *
 * Where it sits: hub-server.ts delegates `/em/*` here (tab "📧 Email Tools"; SSE ns "em" for
 * live-pull progress). The email itself is sent by a HUMAN on a Analytics admin page; this
 * module only (a) pulls who should get it from MerchantPortal (list pages only), (b) builds the
 * next batch URL from what the ledger has not seen, (c) optionally opens that URL in the
 * debug Chrome and files the ids Analytics's banners name ("auto-clean") — never clicking Send.
 *
 * Routes: GET /em/ledger · GET /em/export (CSV) · GET /em/streams · POST /em/live ·
 * POST /em/auto · POST /em/mark · POST /em/unmark.
 * Rules: §0 (unknown JS flag is listed, never mailed; an unreadable ledger is an error, not
 * "empty"), §6 (list filters re-asserted client-side; a filter answering > LIVE_SANITY_MAX
 * rows was ignored; page.evaluate raced with withDeadline).
 *
 * Reading order: EMAIL_STREAMS → pure logic (partitionQueue · buildBatch · clarityBanners ·
 * markIds) → autoClean → pullLive / selectStream → routes.
 */

import * as fs   from "fs";
import * as path from "path";
import * as http from "http";
import { readBody, jsonRes, DATA_DIR } from "./shared";
import type { BroadcastFn } from "./shared";
import { cdpUrl, BRANDS_API, PORTAL_URL } from "./portal";
import { pool, ensureVisibleChrome } from "./product-index";
import { PORTAL_HOST } from "./portal-host";

import { sharedOn, storeRead, storeWrite } from "./shared-store";
import { claimFlow } from "./flow-lock";
import { attachDebugChrome } from "./debug-chrome";
/** The emails (= ledgers). final: go-live email · script: "enable JS / install script" email · followup: not live yet. */
export const EMAIL_TYPES = ["final", "script", "followup"] as const;
export type EmailType    = typeof EMAIL_TYPES[number];
export type EmailOutcome = "sent" | "rejected";

/** One ledger entry — the LAST known outcome for (type, adId). */
export interface EmailEntry {
  adId:    string;
  type:    EmailType;
  outcome: EmailOutcome;
  at:      string;   // ISO timestamp
  note?:   string;   // verbatim Analytics error (clipped) for a rejection
}

export type Ledger = Record<string, EmailEntry>;   // key = `${type}|${adId}`

const LEDGER_FILE = path.join(DATA_DIR, "email-sent.json");
const NOTE_MAX    = 500;   // chars kept of a rejection's verbatim note

/** The Analytics admin page per email type; the batch is appended as `?adIds=a,b,c` (raw commas). */
export const EMAIL_BASE: Record<EmailType, string> = {
  final:    "https://example.invalid",
  script:   "https://example.invalid",
  followup: "https://example.invalid",
};

/**
 * Who each email goes to — the LIVE population pulled from MerchantPortal (2026-10-07, ops).
 * Script is NOT every Blocked on Merchant merchant: that state also holds suspended hosts,
 * CDN blocks, empty catalogues… Only an EXPLICIT IsJSEnabled = false is mailed; a blank /
 * unknown JS flag is listed beside it and never mailed (UNKNOWN is never a verdict).
 */
/**
 * A STREAM is who is pulled; its `type` is which email (endpoint + ledger) they get. Two
 * streams can share one email: both Script streams write the SAME `script` ledger, so a
 * merchant mailed from one is never mailed again from the other.
 */
export interface EmailStream {
  id:          string;
  type:        EmailType;
  label:       string;
  enabled:     boolean;
  status?:     string;     // the portal Status the stream is pulled by (re-asserted client-side)
  experience?: string;     // e.g. "MCP" — re-asserted client-side; the list API ignores what it does not understand (§6)
  jsFalseOnly: boolean;
  population:  string;     // said in words on the tab, above every count
}

/** Every stream, keyed by id. Served by GET /em/streams so hub.html keeps no copy. */
export const EMAIL_STREAMS: Record<string, EmailStream> = {
  final:    { id: "final", type: "final", label: "Final Email", enabled: true, status: "Merchant Testing", jsFalseOnly: false,
              population: "Every merchant in Merchant Testing — MCP and non-MCP." },
  script:   { id: "script", type: "script", label: "Script Email", enabled: true, status: "Blocked on Merchant", jsFalseOnly: true,
              population: "Blocked on Merchant AND IsJSEnabled = false. A blank / unknown JS flag is listed, never mailed." },
  // MCP Shipped with JS off (2026-10-07, ops): a Shipped merchant cannot be moved to Blocked
  // on Merchant, and cannot be tested while JS is off — so they are asked to enable it.
  // Same Script email, same ledger as the Blocked-on-Merchant stream.
  script_mcp_shipped: { id: "script_mcp_shipped", type: "script", label: "Script Email · MCP Shipped", enabled: true,
              status: "Shipped", experience: "MCP", jsFalseOnly: true,
              population: "MCP merchants in Shipped AND IsJSEnabled = false — asked to enable JS (they cannot be moved or tested). Shares the Script ledger. Blank / unknown JS is listed, never mailed." },
  followup: { id: "followup", type: "followup", label: "Final Follow-up", enabled: false, jsFalseOnly: false,
              population: "Coming soon — the follow-up criteria are not defined yet." },
};

/** Type guard for request input. */
export function isEmailType(t: unknown): t is EmailType {
  return typeof t === "string" && (EMAIL_TYPES as readonly string[]).includes(t);
}

/** Ledger key, e.g. "script|sample-store.example". */
const keyOf = (type: EmailType, adId: string) => `${type}|${adId}`;
/** Canonical adID: zero-width chars (U+200B–U+200D, U+2060) and BOM removed, trimmed, lower-cased (§6 paste junk). */
const canon = (s: string) => String(s ?? "").replace(/[​-‍⁠﻿]/g, "").trim().toLowerCase();

// ── Pure logic (pinned by tests/email-ledger.spec.ts) ──────────────────────────

/** The pasted list split by what the ledger knows. Order of `pending` = paste order.
 *  Duplicates and blanks are dropped; ids are canonicalised before lookup. */
export function partitionQueue(queue: string[], ledger: Ledger, type: EmailType) {
  const pending: string[] = [], sent: string[] = [], rejected: string[] = [];
  const seen = new Set<string>();
  for (const raw of queue) {
    const id = canon(raw);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const e = ledger[keyOf(type, id)];
    if (!e) pending.push(id);
    else (e.outcome === "sent" ? sent : rejected).push(id);
  }
  return { pending, sent, rejected };
}

/**
 * Which ids of `batch` a pasted Analytics error names. Only ids IN THE BATCH can match,
 * so the prose around them ("already", "sent", a URL) can never become an id, and a
 * shorter id is never matched inside a longer one (`sample-store.example` vs `sample-store.example`).
 */
export function idsNamedInError(errorText: string, batch: string[]): string[] {
  // Tokenise on anything that cannot be in an adID, then trim edge punctuation
  // ("sample-store.example," → "sample-store.example"). Matching is exact token equality.
  const tokens = new Set(
    canon(errorText)
      .split(/[^a-z0-9._-]+/)
      .map(t => t.replace(/^[._-]+|[._-]+$/g, ""))
      .filter(Boolean),
  );
  return batch.map(canon).filter(id => tokens.has(id));
}

/**
 * The batch: up to `size` pending ids, never past `maxUrl` characters of URL — the
 * browser limit is on LENGTH, so a batch of long adIDs is cut short. Same rule as
 * emCurrentBatch() in hub.html (pinned together by the spec).
 */
export function buildBatch(pending: string[], base: string, size: number, maxUrl: number): string[] {
  const batch: string[] = [];
  let len = (base + "?adIds=").length;
  // Greedy, in order; stops at the FIRST id that would overflow (no skipping ahead to a shorter one).
  for (const d of pending) {
    if (batch.length >= size) break;
    const add = d.length + (batch.length ? 1 : 0);   // +1 for the joining comma
    if (len + add > maxUrl) break;
    batch.push(d); len += add;
  }
  return batch;
}

/**
 * Analytics answers 431 (empty body → Chrome: net::ERR_HTTP_RESPONSE_CODE_FAILURE) once the
 * request HEADERS pass ~8 KB — URL + cookies (~1.5 KB) + the rest. Measured 2026-11-09: a
 * 6,252-char URL loads, 6,278 does not. The old 8,000 default failed every full Script wave.
 * Same cap in hub.html (EM_MAX_URL_CAP); a larger stored/posted value is clamped down to it.
 */
export const CLARITY_MAX_URL = 6000;

/** The Analytics URL for a batch. Commas are deliberately NOT %2C-encoded — the admin page splits on raw commas. */
export const batchUrl =(type: EmailType, batch: string[]) => `${EMAIL_BASE[type]}?adIds=${batch.join(",")}`;

/**
 * Analytics's red banners — each one blocks the send until its ids leave the URL:
 *   "Final email already sent for: sample-store.example, b-com, …"  → SENT (Analytics says so)
 *   "No project found for: sample-store.example"                     → REJECTED (never mailed)
 * A banner Analytics adds later is NOT guessed at: it is not in this list, so the run stops
 * on a page it cannot clear and says so, rather than filing ids under a wording nobody read.
 */
export const CLARITY_BANNERS: ReadonlyArray<{ re: RegExp; outcome: EmailOutcome; label: string }> = [
  { re: /already sent for:([^\n]*)/gi,     outcome: "sent",     label: "already sent" },
  { re: /no project found for:([^\n]*)/gi, outcome: "rejected", label: "no Analytics project" },
];
/** Quick "is any known banner on the page?" test (non-global, so safe to reuse with .test()). */
export const CLARITY_BANNER_RE = /already sent for:|no project found for:/i;

/** One banner found on the page: which kind, how to file its ids, the batch ids it names, and its own line verbatim. */
export interface BannerHit { label: string; outcome: EmailOutcome; ids: string[]; line: string }

/**
 * Every known banner on the page and the batch ids it names. Only each banner's OWN LINE
 * is read — the page may list the whole batch elsewhere, and reading past the line would
 * file every id. `undefined` = no banner on the page; a hit with `ids: []` = a banner that
 * names nobody in this batch.
 */
export function clarityBanners(pageText: string, batch: string[]): BannerHit[] | undefined {
  const text = String(pageText ?? "");
  const hits: BannerHit[] = [];
  for (const b of CLARITY_BANNERS) {
    // matchAll needs the /g flag (present); m[1] = the rest of that banner's line.
    for (const m of text.matchAll(b.re)) {
      hits.push({ label: b.label, outcome: b.outcome, ids: idsNamedInError(m[1], batch), line: m[0].trim() });
    }
  }
  return hits.length ? hits : undefined;
}

/**
 * Record ids; an existing `sent` is never downgraded to `rejected`.
 * Mutates `ledger` in place (caller saves). A `rejected` entry IS upgraded to `sent`.
 * Returns how many entries were written vs left as they were.
 */
export function markIds(ledger: Ledger, type: EmailType, ids: string[], outcome: EmailOutcome, note?: string, at = new Date().toISOString()) {
  let added = 0, kept = 0;
  for (const raw of ids) {
    const id = canon(raw);
    if (!id) continue;
    const k = keyOf(type, id);
    const prev = ledger[k];
    if (prev && (prev.outcome === "sent" || prev.outcome === outcome)) { kept++; continue; }
    ledger[k] = { adId: id, type, outcome, at, ...(note ? { note: note.slice(0, NOTE_MAX) } : {}) };
    added++;
  }
  return { added, kept };
}

/** Remove entries (undo / release). `outcome` limits it to one kind. Mutates `ledger`; "all" = every id of this type. */
export function unmarkIds(ledger: Ledger, type: EmailType, ids: string[] | "all", outcome?: EmailOutcome) {
  let removed = 0;
  const targets = ids === "all"
    ? Object.values(ledger).filter(e => e.type === type).map(e => e.adId)
    : ids.map(canon);
  for (const id of targets) {
    const k = keyOf(type, id);
    const e = ledger[k];
    if (e && (!outcome || e.outcome === outcome)) { delete ledger[k]; removed++; }
  }
  return { removed };
}

// ── File I/O ───────────────────────────────────────────────────────────────────
// Read-modify-write of one JSON file; no locking. Every route re-reads it from disk.

/**
 * Load the ledger. Missing file ⇒ {} (nobody mailed yet — a real answer). A corrupt file
 * THROWS (no catch on purpose): reading it as {} would re-mail everyone.
 */
export function loadLedger(file = LEDGER_FILE): Ledger {
  if (sharedOn()) return (storeRead(file, "map", t => JSON.parse(t)) ?? {}) as Ledger;   // every operator's, merged
  if (!fs.existsSync(file)) return {};
  // An unreadable ledger must NOT read as "nobody was mailed" — that re-mails everyone.
  return JSON.parse(fs.readFileSync(file, "utf-8")) as Ledger;
}

/** Atomic save: write a .tmp then rename over the real file, so a crash mid-write never leaves half a ledger. */
function saveLedger(ledger: Ledger): void {
  if (sharedOn()) { storeWrite(LEDGER_FILE, "map", ledger, t => JSON.parse(t)); return; }   // own shard only
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = LEDGER_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(ledger), "utf-8");
  fs.renameSync(tmp, LEDGER_FILE);
}

/**
 * Record outcomes for one email type from outside this module (2026-12-17: the hub's reviewed Script Email send).
 * Same rules as /em/mark: load (an unreadable ledger THROWS — never read as empty), mark, atomic save.
 */
export function recordEmail(type: EmailType, ids: string[], outcome: EmailOutcome, note?: string): { added: number; kept: number } {
  const l = loadLedger();
  const r = markIds(l, type, ids, outcome, note);
  saveLedger(l);
  return r;
}

/** RFC-4180 quoting: wrap in quotes (doubling inner quotes) only when the value has a quote, comma or newline. */
function csvCell(s: string): string {
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// ── Auto-clean: let the debug Chrome read Analytics's banner instead of a human ──
//
// Opens the batch URL in the signed-in debug Chrome (the same one Team Map uses),
// files the ids Analytics names as "already sent" as SENT, refills the batch, reopens —
// until the page shows no banner. It NEVER clicks Send: it stops on the clean page and
// brings that tab to the front, so the send stays a human's click.

// The page (URL or text) shows a  sign-in wall rather than the email page.
const LOGIN_RE = /login\.online\.com|sign in to your account|please sign (back )?in|sign in to continue/i;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** page.evaluate() takes no timeout (§6) — race it. */
function withDeadline<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  let t: NodeJS.Timeout;
  return Promise.race([
    p.then(v => { clearTimeout(t); return v; }, () => { clearTimeout(t); return fallback; }),
    new Promise<T>(r => { t = setTimeout(() => r(fallback), ms); }),
  ]);
}

/**
 * Attach to the debug Chrome and return the email tab (an existing /admin/ba/baEmail tab, or a
 * new one). Never throws; failure ⇒ `{ tab: null, fatal }` with what to do.
 */
async function attachClarityTab(): Promise<{ tab: any; fatal?: string }> {
  let pw: any;
  try { pw = require("playwright-core"); } catch {
    try { pw = require("@playwright/test"); } catch (e) { return { tab: null, fatal: "Playwright not available: " + String(e) }; }
  }
  try {
    const browser = await pw.chromium.connectOverCDP(cdpUrl(), { timeout: 15_000 });
    const ctx = browser.contexts()[0] ?? await browser.newContext();
    // Reuse our own email tab across runs; never navigate one of the user's other tabs.
    const tab = ctx.pages().find((p: any) => p.url().includes("/admin/ba/baEmail")) ?? await ctx.newPage();
    return { tab };
  } catch (e) {
    return { tab: null, fatal: `Could not attach to the debug Chrome on ${cdpUrl()} — launch it with the Launch Chrome button `
      + `(MCP tab) and sign into analytics..com there. (${String(e).split("\n")[0].slice(0, 120)})` };
  }
}

/** What readEmailPage saw: the page text, plus a sign-in wall flag or "never stopped changing". */
type PageRead = { text: string; login?: boolean; unsettled?: boolean };

// The tab is reused, so a plain goto sends the PREVIOUS batch URL as Referer — doubling the
// header size against the same ~8 KB limit (see CLARITY_MAX_URL). Pin it to the origin.
const CLARITY_REFERER = "https://example.invalid";
const HEADER_TOO_LARGE_RE = /ERR_HTTP_RESPONSE_CODE_FAILURE/;

/**
 * Load a batch URL and read the page text once it has a banner, a sign-in wall, or has been
 * unchanged for 3 consecutive polls (~1.5 s). Gives up after 30 polls (~15 s + evaluate time)
 * with `unsettled` — which the caller must NOT treat as clean. Throws if goto fails (e.g. the
 * 431 header-size failure, handled by autoClean).
 */
async function readEmailPage(tab: any, url: string): Promise<PageRead> {
  await tab.goto(url, { timeout: 45_000, waitUntil: "domcontentloaded", referer: CLARITY_REFERER });
  await tab.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});
  // The banner can render after the page's own data call: poll until it shows, or the
  // page text has stopped changing — a page still loading must not read as "clean".
  let last = "", stable = 0;
  for (let i = 0; i < 30; i++) {
    const text: string = await withDeadline(tab.evaluate(() => document.body?.innerText ?? ""), 5_000, "");
    if (CLARITY_BANNER_RE.test(text)) return { text };
    if (LOGIN_RE.test(tab.url() + " " + text)) return { text, login: true };
    stable = text && text === last ? stable + 1 : 0;
    last = text;
    if (stable >= 3) return { text };
    await sleep(500);
  }
  return { text: last, unsettled: true };
}

/** One auto-clean round: batch size, ids filed as already-sent / no-project, a few sample ids. */
export interface AutoRound { round: number; batch: number; alreadySent: number; noProject: number; sample: string[] }
/**
 * Auto-clean result. Only `clean` means "ready to send"; `unsettled` / `unmatched` /
 * `max_rounds` all mean a human must look at the Analytics tab.
 */
export interface AutoResult {
  status: "clean" | "empty" | "login" | "unsettled" | "unmatched" | "max_rounds" | "fatal";
  message: string;
  rounds: AutoRound[];
  url?: string;
  batch?: number;
}

/**
 * Loop: derive the next batch from the ledger → open it in Analytics → file the ids each banner
 * names → save → repeat, until a page with no banner (stop, tab to front, human sends), or a
 * stop condition (login, unsettled page, banner naming nobody in the batch, maxRounds).
 * Writes the ledger each round. NB the ledger is loaded at the start of a round and saved at
 * its end, so a /em/mark made during that window would be overwritten.
 */
async function autoClean(type: EmailType, queue: string[], size: number, maxUrl: number, maxRounds: number): Promise<AutoResult> {
  // The person presses Send on this Analytics page: it must be ON SCREEN, never in a hidden (headless) Chrome (2026-12-23).
  const shown = await ensureVisibleChrome(EMAIL_STREAMS[type]?.label ?? `${type} email`);
  if (!shown.ok) return { status: "fatal", message: `Not opened — ${shown.why}`, rounds: [] };
  const { tab, fatal } = await attachClarityTab();
  if (fatal) return { status: "fatal", message: fatal, rounds: [] };
  const rounds: AutoRound[] = [];
  const filed = () => rounds.reduce((n, r) => n + r.alreadySent + r.noProject, 0);
  let shrinks = 0;

  for (let round = 1; round <= maxRounds; round++) {
    const ledger = loadLedger();
    const batch  = buildBatch(partitionQueue(queue, ledger, type).pending, EMAIL_BASE[type], size, maxUrl);
    if (!batch.length) return { status: "empty", message: "Nothing pending — every pasted id is in the ledger.", rounds };
    const url  = batchUrl(type, batch);
    let page: PageRead;
    try { page = await readEmailPage(tab, url); }
    catch (e) {
      // Headers still too large (cookies grew): cut the wave and retry, never die on it.
      if (!HEADER_TOO_LARGE_RE.test(String(e)) || batch.length <= 1 || shrinks >= 4) throw e;
      // Shrink the URL budget by 20% (at most 4 times); round-- so the retry does not use up a round.
      maxUrl = Math.floor(url.length * 0.8); shrinks++; round--;
      continue;
    }
    if (page.login) return { status: "login", message: "Analytics is not signed in — sign into analytics..com in the debug Chrome, then retry.", rounds, url };

    const hits = clarityBanners(page.text, batch);
    // No banner ⇒ the batch is sendable (unless the page never settled).
    if (hits === undefined) {
      await tab.bringToFront().catch(() => {});
      if (page.unsettled) {
        return { status: "unsettled", url, batch: batch.length, rounds,
          message: "The page never settled, so a clean result is NOT confirmed — look at the Analytics tab before sending." };
      }
      return { status: "clean", url, batch: batch.length, rounds,
        message: `Clean: ${batch.length} ids, no Analytics banner. The Analytics tab is open on it — send from there, then mark the batch sent.`
          + (shrinks ? ` (Analytics refused longer URLs — wave cut to ${url.length} chars; lower Max URL to match.)` : "") };
    }
    // A banner naming nobody in the batch cannot be cleared by refilling — stop, never loop.
    const blind = hits.filter(h => !h.ids.length);
    if (blind.length) {
      await tab.bringToFront().catch(() => {});
      return { status: "unmatched", url, rounds,
        message: `Analytics shows a banner none of whose ids are in this batch — stopped; check the tab by hand: "${blind[0].line.slice(0, 160)}"` };
    }
    // File every named id with its banner's outcome; the next round's batch excludes them.
    let alreadySent = 0, noProject = 0;
    for (const h of hits) {
      markIds(ledger, type, h.ids, h.outcome, `Analytics: ${h.line.slice(0, 120)} (auto-clean)`);
      if (h.outcome === "sent") alreadySent += h.ids.length; else noProject += h.ids.length;
    }
    saveLedger(ledger);
    rounds.push({ round, batch: batch.length, alreadySent, noProject, sample: hits.flatMap(h => h.ids).slice(0, 3) });
  }
  return { status: "max_rounds", rounds,
    message: `Stopped after ${maxRounds} rounds (${filed()} ids filed) without reaching a clean batch — run it again to continue.` };
}

// ── Live pull from MerchantPortal ────────────────────────────────────────────────────
//
// LIST PAGES ONLY. The MCP pull (`fetchMcpBrands`) also fetches readiness per merchant —
// 12k extra requests nobody needs to address an email. Status + IsJSEnabled + AdID are on
// the list row. The WHOLE segment is pulled (≈25 pages at 500): the ledger can only say
// what is pending if it sees everyone, and a partial pull would read as a small segment.

const LIVE_PAGE_SIZE   = 500;   // the list endpoint's measured cost knee (Domain Rule 2d)
const LIVE_CONCURRENCY = 4;      // parallel list pages
const LIVE_SANITY_MAX  = 40_000; // a status filter answering more than this was IGNORED (§6)

/** selectStream's answer: who is mailable, who is listed-not-mailed, and every row dropped, counted by why. */
export interface StreamSelection {
  ids:         string[];   // mailable, in portal order
  jsUnknown:   string[];   // script only: blank / unreadable IsJSEnabled — listed, never mailed
  jsTrue:      number;     // script only: JS is on, so the script email does not apply
  wrongStatus: number;     // rows the server returned outside the status (filter ignored)
  wrongExperience: number; // rows outside the stream's experience (e.g. non-MCP in an MCP stream)
  noId:        number;
}

/** The ONE rule for who a stream mails, applied to raw `/portal-api/merchants` list rows. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function selectStream(items: any[], s: EmailStream): StreamSelection {
  const out: StreamSelection = { ids: [], jsUnknown: [], jsTrue: 0, wrongStatus: 0, wrongExperience: 0, noId: 0 };
  const want    = String(s.status ?? "").trim().toLowerCase();
  const wantExp = String(s.experience ?? "").trim().toUpperCase();
  const seen = new Set<string>();
  for (const it of items) {
    const id = canon(String(it?.AdID ?? it?.adID ?? ""));
    if (!id) { out.noId++; continue; }
    if (seen.has(id)) continue;   // duplicate rows (page overlap) are not counted anywhere
    seen.add(id);
    // Status re-asserted client-side (§6). A stream with no status matches nobody.
    if (!want || String(it?.Status ?? it?.status ?? "").trim().toLowerCase() !== want) { out.wrongStatus++; continue; }
    // A blank Experience is NOT the stream's experience — unknown is never a match.
    if (wantExp && String(it?.Experience ?? it?.experience ?? "").trim().toUpperCase() !== wantExp) { out.wrongExperience++; continue; }
    if (!s.jsFalseOnly) { out.ids.push(id); continue; }
    // Script streams: only an explicit "false" is mailed; "true" is counted; anything else
    // (blank, null, "Unknown") is UNKNOWN — listed, never mailed (§0).
    const js = it?.IsJSEnabled === undefined || it?.IsJSEnabled === null ? "" : String(it.IsJSEnabled).trim();
    if (/^false$/i.test(js))     out.ids.push(id);
    else if (/^true$/i.test(js)) out.jsTrue++;
    else                         out.jsUnknown.push(id);
  }
  return out;
}

/** POST /em/live's answer: the selection plus how the pull went (server count, failed pages, when). */
export interface LivePull extends StreamSelection {
  stream: string; type: EmailType; population: string; serverTotal: number; pagesFailed: number; pages: number; fetchedAt: string;
}

/**
 * Pull the stream's whole population from MerchantPortal list pages and apply selectStream.
 * Returns `{ fatal }` (never throws for expected failures): stream disabled, no debug Chrome,
 * page 1 unreadable, or a filter the portal ignored. Pages that fail every retry are counted
 * in `pagesFailed` — the caller must show the pull as incomplete.
 */
async function pullLive(s: EmailStream, broadcast: BroadcastFn): Promise<LivePull | { fatal: string }> {
  if (!s.enabled || !s.status) return { fatal: `${s.label} is not available yet.` };
  let pw: any;
  try { pw = require("playwright-core"); } catch {
    try { pw = require("@playwright/test"); } catch (e) { return { fatal: "Playwright not available: " + String(e) }; }
  }
  let page: any;
  try {
    const browser = await attachDebugChrome(pw, 15_000);   // HUB_CHROME=v2 ⇒ the hub's own MerchantPortal tab (debug-chrome.ts)
    const ctx = browser.contexts()[0] ?? await browser.newContext();
    // Use the MerchantPortal tab if there is one; never navigate the Analytics email tab away.
    page = ctx.pages().find((p: any) => p.url().includes(PORTAL_HOST));
    if (!page) {
      page = await ctx.newPage();
      await page.goto(PORTAL_URL, { timeout: 25_000, waitUntil: "domcontentloaded" });
      await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => {});
    }
  } catch (e) {
    return { fatal: `Could not attach to the debug Chrome on ${cdpUrl()} — launch it with the Launch Chrome button `
      + `(MCP tab) and sign into MerchantPortal there. (${String(e).split("\n")[0].slice(0, 120)})` };
  }
  // GET through the page's request context (shares cookies). null = not 200 JSON.
  const getJson = async (url: string): Promise<any | null> => {
    try {
      const r = await page.request.fetch(url, { timeout: 60_000 });
      if (r.status() !== 200) return null;
      return JSON.parse(await r.text());
    } catch { return null; }
  };
  const qs = [`status=${encodeURIComponent(s.status)}`, s.experience ? `experience=${encodeURIComponent(s.experience)}` : ""]
    .filter(Boolean).join("&");
  const listUrl = (p: number) => `${BRANDS_API}?${qs}&page=${p}&pageSize=${LIVE_PAGE_SIZE}`;

  const first = await getJson(listUrl(1));
  if (!first || !Array.isArray(first.items)) return { fatal: "Brand list fetch failed — sign into MerchantPortal in the debug Chrome, then retry." };
  const serverTotal = Number(first.totalCount) || first.items.length;
  if (serverTotal > LIVE_SANITY_MAX) {
    return { fatal: `MerchantPortal answered ${serverTotal.toLocaleString()} rows for ${qs} — it ignored the filter. Refusing to pull the whole fleet.` };
  }
  const pages = Math.max(1, Math.ceil(serverTotal / LIVE_PAGE_SIZE));
  // Kept BY PAGE so the order is the portal's, whatever order the pool finishes in.
  const byPage: any[][] = [first.items];
  let pagesFailed = 0, loaded = first.items.length;
  broadcast("em", { type: "live_progress", loaded, total: serverTotal });
  // A failed page is retried with backoff, then once more serially — a dropped page would
  // read as "nobody pending" for those merchants (same fix as fetchMcpBrands, 2026-10-08).
  const BACKOFF = [2_000, 5_000, 15_000];
  const fetchPage = async (p: number): Promise<any[] | null> => {
    for (let a = 0; a <= BACKOFF.length; a++) {
      if (a > 0) await sleep(BACKOFF[a - 1]);
      const j = await getJson(listUrl(p));
      if (j && Array.isArray(j.items)) return j.items;
    }
    return null;
  };
  const missing: number[] = [];
  // Pass 1: pages 2..N in the pool (k is 0-based ⇒ page k+2, stored at byPage[k+1]).
  await pool(pages - 1, LIVE_CONCURRENCY, () => false, async (k) => {
    const got = await fetchPage(k + 2);
    if (got) { byPage[k + 1] = got; loaded += got.length; } else missing.push(k + 2);
    broadcast("em", { type: "live_progress", loaded, total: serverTotal });
  });
  // Pass 2: whatever failed, once more, serially.
  for (const p of missing.sort((a, b) => a - b)) {
    const got = await fetchPage(p);
    if (got) { byPage[p - 1] = got; loaded += got.length; } else pagesFailed++;
    broadcast("em", { type: "live_progress", loaded, total: serverTotal });
  }
  // Failed pages leave holes in byPage; flat() skips them.
  const sel = selectStream(byPage.flat().filter(Boolean), s);
  return { ...sel, stream: s.id, type: s.type, population: s.population, serverTotal, pagesFailed, pages, fetchedAt: new Date().toISOString() };
}

// ── Routes ─────────────────────────────────────────────────────────────────────

/**
 * Build the Email Tools module (called once by hub-server.ts). Auto-clean and the live pull
 * each have their own busy flag; both answer the HTTP request only when done (synchronous).
 */
export function createEmModule(broadcast: BroadcastFn = () => {}) {
  let autoRunning = false;
  let livePulling = false;

  /** JSON body, or {} when empty / malformed (each route validates its own fields). */
  async function body(req: http.IncomingMessage): Promise<Record<string, unknown>> {
    try { return (await readBody(req)) as Record<string, unknown>; } catch { return {}; }
  }

  return {
    async handleRoute(method: string, pathname: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
      const url  = new URL(req.url ?? "/", "https://example.invalid");
      const type = url.searchParams.get("type");

      // Loaded for EVERY /em/* request (even ones that do not use it), so a corrupt ledger
      // makes every route — /em/streams included — answer 500 until the file is fixed.
      let ledger: Ledger;
      try { ledger = loadLedger(); }
      catch (e) {
        jsonRes(res, 500, { error: `email-sent.json could not be read — refusing to treat it as empty: ${(e as Error).message}` });
        return true;
      }

      // GET /em/ledger?type=… — sent ids + rejected entries (with their notes) for one email type.
      if (method === "GET" && pathname === "/em/ledger") {
        if (!isEmailType(type)) { jsonRes(res, 400, { error: `unknown type: ${type}` }); return true; }
        const rows = Object.values(ledger).filter(e => e.type === type);
        jsonRes(res, 200, {
          type,
          sent:     rows.filter(e => e.outcome === "sent").map(e => e.adId),
          rejected: rows.filter(e => e.outcome === "rejected").map(e => ({ adId: e.adId, at: e.at, note: e.note ?? "" })),
        });
        return true;
      }

      // GET /em/export[?type=…] — the ledger as CSV, oldest first; a UTF-8 BOM is prepended so Excel reads it as UTF-8.
      if (method === "GET" && pathname === "/em/export") {
        const rows = Object.values(ledger).filter(e => !isEmailType(type) || e.type === type)
          .sort((a, b) => a.at.localeCompare(b.at));
        const csv = "adId,type,outcome,at,note\n"
          + rows.map(e => [e.adId, e.type, e.outcome, e.at, e.note ?? ""].map(csvCell).join(",")).join("\n");
        res.writeHead(200, {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="${new Date().toISOString().slice(0, 10)}_email-ledger${isEmailType(type) ? "-" + type : ""}.csv"`,
        });
        res.end("﻿" + csv);
        return true;
      }

      // The stream cards are rendered from this, so the tab keeps no second copy of who gets what.
      if (method === "GET" && pathname === "/em/streams") {
        jsonRes(res, 200, { streams: Object.values(EMAIL_STREAMS).map(s => ({ ...s, base: EMAIL_BASE[s.type] })) });
        return true;
      }

      // POST /em/live { stream } — pull the stream's population now (accepts `type` as an alias).
      if (method === "POST" && pathname === "/em/live") {
        if (livePulling) { jsonRes(res, 409, { error: "A live pull is already running" }); return true; }
        const b = await body(req);
        const stream = EMAIL_STREAMS[String(b.stream ?? b.type ?? "")];
        if (!stream) { jsonRes(res, 400, { error: `unknown stream: ${String(b.stream ?? b.type)}` }); return true; }
        livePulling = true;
        try {
          const r = await pullLive(stream, broadcast);
          if ("fatal" in r) jsonRes(res, 502, { error: r.fatal });
          else jsonRes(res, 200, r);
        } catch (e) {
          jsonRes(res, 500, { error: String((e as Error).message ?? e).split("\n")[0] });
        } finally {
          livePulling = false;
        }
        return true;
      }

      // POST /em/auto { type, queue, batchSize?, maxUrl?, maxRounds? } — run auto-clean.
      // Clamps: batch 1..1000 (250) · URL 500..CLARITY_MAX_URL · rounds 1..50 (20).
      if (method === "POST" && pathname === "/em/auto") {
        if (autoRunning) { jsonRes(res, 409, { error: "Auto-clean is already running" }); return true; }
        const b = await body(req);
        if (!isEmailType(b.type)) { jsonRes(res, 400, { error: `unknown type: ${String(b.type)}` }); return true; }
        if (!EMAIL_STREAMS[b.type].enabled) { jsonRes(res, 400, { error: `${EMAIL_STREAMS[b.type].label} is coming soon — not enabled` }); return true; }
        // Several operators (flow-lock.ts): two people would derive the SAME next wave — one emailer at a time.
        { const busy = claimFlow("email"); if (busy) { jsonRes(res, 409, { error: busy }); return true; } }
        const queue = Array.isArray(b.queue) ? (b.queue as unknown[]).map(String) : [];
        if (!queue.length) { jsonRes(res, 400, { error: "no adIds — paste the list and Apply first" }); return true; }
        const clamp = (v: unknown, lo: number, hi: number, d: number) => Math.max(lo, Math.min(hi, Number(v) || d));
        autoRunning = true;
        try {
          jsonRes(res, 200, await autoClean(b.type, queue,
            clamp(b.batchSize, 1, 1000, 250), clamp(b.maxUrl, 500, CLARITY_MAX_URL, CLARITY_MAX_URL),clamp(b.maxRounds, 1, 50, 20)));
        } catch (e) {
          jsonRes(res, 500, { error: String((e as Error).message ?? e).split("\n")[0] });
        } finally {
          autoRunning = false;
        }
        return true;
      }

      // POST /em/mark { type, ids, outcome?, note? } — record a human's send (default "sent").
      // POST /em/unmark { type, ids | "all", outcome? } — undo / release; "all" requires an outcome.
      if (method === "POST" && (pathname === "/em/mark" || pathname === "/em/unmark")) {
        const b = await body(req);
        if (!isEmailType(b.type)) { jsonRes(res, 400, { error: `unknown type: ${String(b.type)}` }); return true; }
        const ids = b.ids === "all" ? "all" as const
                  : Array.isArray(b.ids) ? (b.ids as unknown[]).map(String) : [];
        if (pathname === "/em/mark") {
          const outcome: EmailOutcome = b.outcome === "rejected" ? "rejected" : "sent";
          if (ids === "all") { jsonRes(res, 400, { error: "mark needs an explicit id list" }); return true; }
          const r = markIds(ledger, b.type, ids, outcome, b.note ? String(b.note) : undefined);
          saveLedger(ledger);
          jsonRes(res, 200, r);
        } else {
          const outcome = b.outcome === "rejected" || b.outcome === "sent" ? b.outcome : undefined;
          if (ids === "all" && !outcome) { jsonRes(res, 400, { error: "clearing a whole type needs an outcome" }); return true; }
          const r = unmarkIds(ledger, b.type, ids, outcome);
          saveLedger(ledger);
          jsonRes(res, 200, r);
        }
        return true;
      }
      return false;
    },
  };
}
