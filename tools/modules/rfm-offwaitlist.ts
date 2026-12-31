/**
 * tools/modules/rfm-offwaitlist.ts — MODULE rfm
 *
 * Ready for Merchant → the Analytics "off the waitlist" email, ONE MERCHANT AT A TIME.
 *
 *   analytics..com/admin/ba/offwaitlist  ("Email by Id")
 *     ID Type = Advertiser ID · ID Value = <adID> · Preview
 *     → "Processed 1 request · 1 succeeded" / "Advertiser ID: <adID>" / Success
 *     → Send Email
 *     → "Processed 1 request · 1 succeeded" / Success /
 *       "Emails sent successfully to project admins of project <pid>, with shopify partner
 *        name <name> and advertiserId: <adID>"
 *
 * Rules:
 *  - The page takes one id per submit (ops: "cannot be bulk") — the run is strictly serial.
 *  - Send is clicked ONLY when the Preview is exactly 1 request · 1 succeeded for THIS adID.
 *    Anything else is filed with Analytics's verbatim text and never sent.
 *  - A send counts as SENT only when Analytics's own sentence names this adID. A send whose
 *    result could not be read is UNKNOWN — it may have gone out — so it is NEVER re-sent
 *    automatically; it stays in the ledger until a human clears it.
 *  - Every outcome other than SENT lands on the export with the message verbatim.
 *
 * Why raw CDP and not Playwright's connectOverCDP: the shared debug Chrome carries Gemini
 * (`chrome://glic`) targets, and connectOverCDP hangs in target discovery against them
 * (measured 2026-11-18: 90 s timeout after "ws connected"). Opening our own target via
 * /json/new and talking to ITS websocket never touches the other targets.
 *
 * Where it sits: hub-server.ts delegates `/rfm/*` here (the "🔎 Ready for Merchant" tab; its
 * merchant list comes from discussion-scraper.ts's /ds/live). SSE ns "rfm": log · row · done.
 * Routes: POST /rfm/run · POST /rfm/cancel · GET /rfm/status · GET /rfm/export ·
 * POST /rfm/ledger/clear. Ledger file: tools/data/rfm-offwaitlist-ledger.json
 * (adID → SENT | UNKNOWN). Dry run (Preview only) is the default.
 * Rule applied: §0 — an unread send result is UNKNOWN, recorded, and blocks any re-send.
 *
 * Reading order: judgePreview / judgeSend (pure verdicts) → processOne (drives one merchant)
 * → createRfmModule.run (the serial loop + ledger) → routes.
 */

import * as fs   from "fs";
import { portalWritesOff, writesOffBody } from "./hub-mode";
import * as path from "path";
import * as http from "http";
import * as XLSX from "xlsx";
import { readBody, jsonRes, writeXlsx, DATA_DIR } from "./shared";
import type { BroadcastFn } from "./shared";
import { cdpUrl } from "./portal";
import { CdpTab } from "./cdp-raw";
import { ensureVisibleChrome } from "./product-index";
import { createReview, takeReview, setSendGate, REVIEW_TTL_MIN, type ReviewItem, type ReviewStore } from "./fix-review";

import { sharedOn, storeRead, storeWrite } from "./shared-store";
import { flowSendGate } from "./flow-lock";
export const OFFWAITLIST_URL = "https://example.invalid";
const LEDGER_FILE = path.join(DATA_DIR, "rfm-offwaitlist-ledger.json");
/** Live test 2026-12-10: MerchantPortal said Ready for Merchant, Analytics answered "Error (400): Project is still
 *  waitlisted. Cannot send off-waitlist email." The preview had PASSED. Those refusals are kept here
 *  (NOT in the sent ledger — nothing went out) and hold further sends for RFM_WAITLISTED_HOLD_H. */
export const WAITLISTED_FILE = path.join(DATA_DIR, "rfm-analytics-waitlisted.json");
export const RFM_WAITLISTED_HOLD_H = Number(process.env.RFM_WAITLISTED_HOLD_H) || 24;
export const CLARITY_WAITLISTED_RE = /project is still waitlisted/i;
export type WaitlistedLog = Record<string, { at: string; message: string; source?: RfmSource }>;
/** Missing ⇒ {} · corrupt or wrong shape ⇒ throws (never read as "none refused"). */
const objOnly = (what: string) => (t: string, f: string): unknown => {
  const v: unknown = JSON.parse(t);
  if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error(`${what} is not an object (${f})`);
  return v;
};
export function loadWaitlisted(file = WAITLISTED_FILE): WaitlistedLog {
  if (sharedOn()) return (storeRead(file, "map", objOnly("Analytics-waitlisted log")) ?? {}) as WaitlistedLog;
  if (!fs.existsSync(file)) return {};
  const l: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
  if (l === null || typeof l !== "object" || Array.isArray(l)) throw new Error(`Analytics-waitlisted log is not an object (${file})`);
  return l as WaitlistedLog;
}
export function saveWaitlisted(l: WaitlistedLog, file = WAITLISTED_FILE) {
  if (sharedOn()) { storeWrite(file, "map", l, objOnly("Analytics-waitlisted log")); return; }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + ".tmp", JSON.stringify(l, null, 1));
  fs.renameSync(file + ".tmp", file);
}

const LOAD_MS    = 40_000;   // form must appear within this
const PREVIEW_MS = 40_000;   // Preview result must settle within this (else PREVIEW FAILED)
const SEND_MS    = 60_000;   // Send result must settle within this (else UNKNOWN)
const POLL_MS    = 500;      // poll interval for waitUntil
const GAP_MS     = 1_000;   // between merchants — one at a time, never a burst

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
/** Canonical adID: zero-width chars + BOM removed, trimmed, lower-cased (§6 paste junk). Ledger key. */
export const canonId = (s: string) => String(s ?? "").replace(/[​-‍⁠﻿]/g, "").trim().toLowerCase();

// ── Pure: read Analytics's result panel ──────────────────────────────────────────
// The page's #result panel, scraped by READ_PANEL into this shape, then judged. Pure, so the
// verdict rules are unit-testable without a browser.

/** One result card: title ("Advertiser ID: <adID>"), status ("Success"), and its body text. */
export interface ResultItem { title: string; status: string; body: string }
/** The whole panel: the summary line, every card, and the panel's full text (for change detection). */
export interface ResultPanel { summary: string; items: ResultItem[]; text: string }

// Exactly "Processed 1 request · 1 succeeded" (the separator may render as ·, •, . or -).
export const SUMMARY_OK_RE = /^Processed\s+1\s+request\s*[·•.-]\s*1\s+succeeded$/i;
// Analytics's confirmation sentence; captures [1] project id, [2] partner name, [3] advertiserId.
export const SENT_RE = /Emails sent successfully to project admins of project\s+(\S+?),\s*with shopify partner name\s+(.+?)\s+and advertiserId:\s*(\S+?)\.?\s*$/im;

export type Outcome =
  | "SENT"             // send verified by Analytics's own sentence for this adID
  | "PREVIEW OK"       // dry run: preview passed, nothing sent
  | "PREVIEW FAILED"   // preview not 1/1 success for this adID — NOT sent
  | "SEND FAILED"      // send clicked, Analytics answered with something else
  | "CLARITY WAITLISTED" // Analytics refused: the project is still waitlisted there — nothing sent
  | "UNKNOWN"          // send clicked, result unreadable — may have gone out; never auto re-sent
  | "SKIPPED"          // already in the ledger (sent or unknown)
  | "ERROR";           // the page could not be driven (load / form / input)

/** A preview subject that names the Script / JS email — never the off-waitlist one. */
export const SCRIPT_TEMPLATE_RE = /\bscript\b|javascript|\benable js\b/i;

/** What the page showed before the Preview: its path and every tick box on it (id or name, label, ticked). */
export interface FormState { path: string; boxes: { id: string; label: string; checked: boolean }[] }

/**
 * The form gate (2026-12-16): the page must be EXACTLY /admin/ba/offwaitlist and NO tick box on it may
 * be ticked — whatever its id. The old check named three ids (isDevApp · isReminderEmail · isScriptEmail);
 * a box Analytics renames is invisible to such a list, and a ticked Script box would turn this send into
 * the Script email. Returns the reason to stop, or "" when the form is the plain off-waitlist email.
 */
export function offwaitlistFormGate(f: FormState): string {
  const path = String(f.path ?? "").replace(/\/+$/, "").toLowerCase();
  if (path !== new URL(OFFWAITLIST_URL).pathname.toLowerCase()) return `not the off-waitlist page (${f.path || "no path"})`;
  const on = f.boxes.filter(b => b.checked);
  if (on.length) return `tick box still on: ${on.map(b => `${b.label || b.id || "(unnamed)"}`).join(", ")} — nothing sent`;
  return "";
}

/** A judged panel: ok, or the reason it is not; plus details read off a passing panel. */
export interface Verdict { ok: boolean; reason: string; project?: string; partner?: string; recipients?: string }

/** Collapse whitespace runs (incl. newlines) to one space. */
const norm = (s: string) => s.replace(/\s+/g, " ").trim();

/** Is this panel exactly ONE request, succeeded, about THIS adID? Shared by both phases. */
function oneSuccessFor(panel: ResultPanel, adId: string): Verdict {
  // Four checks, each with its own reason: summary present → summary is 1/1 → exactly one
  // card → the card is for THIS adID → its status is Success.
  const summary = norm(panel.summary);
  if (!summary) return { ok: false, reason: "no result summary on the page" };
  if (!SUMMARY_OK_RE.test(summary)) return { ok: false, reason: `summary: ${summary}` };
  if (panel.items.length !== 1) return { ok: false, reason: `${panel.items.length} result items, expected 1` };
  const it = panel.items[0];
  const titleId = canonId(norm(it.title).replace(/^Advertiser ID:\s*/i, ""));
  if (titleId !== canonId(adId)) return { ok: false, reason: `result is for "${norm(it.title)}", not ${adId}` };
  if (!/^success$/i.test(norm(it.status))) return { ok: false, reason: `status: ${norm(it.status) || "(blank)"}` };
  return { ok: true, reason: "" };
}

/**
 * The Preview gate: one success for this adID. On success also lifts the "Emails:" list
 * (the would-be recipients, up to "Subject:") for the export; undefined if absent.
 */
export function judgePreview(panel: ResultPanel, adId: string): Verdict {
  const v = oneSuccessFor(panel, adId);
  if (!v.ok) return v;
  // 2026-12-16, ops: "the Off-Waitlist action sent the Script Email". A preview whose subject is the
  // Script email is not this email, whatever its status says — never sent.
  const subj = /Subject:\s*(.*)/i.exec(panel.items[0].body)?.[1] ?? "";
  if (SCRIPT_TEMPLATE_RE.test(subj)) return { ok: false, reason: `preview is not the off-waitlist email (subject: ${norm(subj)})` };
  const m = /Emails:\s*([\s\S]*?)(?:\n\s*Subject:|$)/i.exec(panel.items[0].body);
  return { ...v, recipients: m ? norm(m[1].replace(/\n/g, ", ")) : undefined };
}

/**
 * The Send verdict: one success for this adID AND Analytics's "Emails sent successfully …"
 * sentence naming this same adID. A Success badge without that sentence is NOT a send.
 */
export function judgeSend(panel: ResultPanel, adId: string): Verdict {
  const v = oneSuccessFor(panel, adId);
  if (!v.ok) return v;
  // The sentence is looked for in the card body first, then anywhere in the panel.
  const m = SENT_RE.exec(panel.items[0].body) ?? SENT_RE.exec(panel.text);
  if (!m) return { ok: false, reason: "Success shown, but no \"Emails sent successfully …\" sentence" };
  if (canonId(m[3]) !== canonId(adId)) return { ok: false, reason: `sent sentence names advertiserId ${m[3]}, not ${adId}` };
  return { ok: true, reason: "", project: m[1], partner: m[2].trim() };
}

// ── Ledger — who has been mailed (or MAY have been) ─────────────────────────────

/** One ledgered merchant. Only SENT and UNKNOWN are recorded — both block any further send. */
/** Where a run was STARTED (2026-12-10, ops: "was it the tool, or automatic?"). The hub has no
 *  scheduler — every run is a button press in one of these two places. */
export type RfmSource = "rfm-tab" | "fix-queue";
export interface LedgerEntry {
  outcome: "SENT" | "UNKNOWN"; at: string; project?: string; partner?: string; message: string;
  /** Absent on entries written before 2026-12-10 evening — "not recorded", never guessed. */
  source?: RfmSource; runId?: string;
}
/** The one wording for "started from", read by the Fix Queue history and the exports. */
export function rfmSourceLabel(source: unknown): string {
  return source === "rfm-tab" ? "🔎 Ready for Merchant tab"
    : source === "fix-queue" ? "✅ Fix Queue ④"
    : "not recorded (sent before the field existed)";
}
/** Keyed by canonId(adID). */
export type Ledger = Record<string, LedgerEntry>;

// ── PR F: the ✅ Fix Queue's two approvals — Preview first, then Send only what previewed OK ──

/** A Send from the Fix Queue needs a PREVIEW OK for that adID no older than this. */
export const RFM_PREVIEW_FRESH_MIN = Number(process.env.RFM_PREVIEW_FRESH_MIN) || 60;

/**
 * Which ids a Fix Queue Send may take: never one in the ledger (SENT, or UNKNOWN = may have gone
 * out) · only one whose last Preview was OK · and that Preview fresh. Every refusal is named.
 * The send itself still re-previews each merchant (processOne) — this gate is the APPROVAL.
 */
export function rfmSendGate(ids: string[], ledger: Ledger, previewedAt: Map<string, string>,
                            now = Date.now(), freshMin = RFM_PREVIEW_FRESH_MIN,
                            waitlisted: WaitlistedLog = {}, holdH = RFM_WAITLISTED_HOLD_H): { send: string[]; refused: { adId: string; why: string }[] } {
  const send: string[] = [], refused: { adId: string; why: string }[] = [];
  const seen = new Set<string>();
  for (const raw of ids) {
    const adId = canonId(raw);
    // One decision per merchant: "A", "a" and "a​" are one adID — a duplicate must never
    // become a second send. A blank token is not an adID.
    if (!adId || seen.has(adId)) continue;
    seen.add(adId);
    const prior = Object.prototype.hasOwnProperty.call(ledger, adId) ? ledger[adId] : undefined;
    const at = previewedAt.get(adId);
    const age = at ? (now - Date.parse(at)) / 60_000 : NaN;
    const wl = Object.prototype.hasOwnProperty.call(waitlisted, adId) ? waitlisted[adId] : undefined;
    const wlAge = wl ? (now - Date.parse(wl.at)) / 3_600_000 : NaN;
    if (prior) refused.push({ adId, why: `ledger: ${prior.outcome} at ${prior.at} — never re-sent` });
    // Analytics said the project is still waitlisted: hold. An undatable refusal holds too (unknown age ≠ old).
    else if (wl && !(wlAge >= holdH)) refused.push({ adId, why: `Analytics said the project is still waitlisted (${wl.at}) — un-waitlist it in Analytics first; held ${holdH}h` });
    else if (!at) refused.push({ adId, why: "no PREVIEW OK — preview it first" });
    // A preview stamped in the FUTURE has no knowable age (clock / data error) — never fresh.
    else if (!(age >= 0 && age <= freshMin)) refused.push({ adId, why: `preview is ${Number.isFinite(age) && age >= 0 ? Math.round(age) + " min" : "of unknown age"} old (> ${freshMin}) — preview again` });
    else send.push(adId);
  }
  return { send, refused };
}

/** Load the ledger. Missing ⇒ {} (nobody mailed); corrupt ⇒ throws (never read as empty). */
export function loadLedger(file = LEDGER_FILE): Ledger {
  if (sharedOn()) return (storeRead(file, "map", objOnly("off-waitlist ledger")) ?? {}) as Ledger;   // every operator's, merged
  if (!fs.existsSync(file)) return {};
  const l: unknown = JSON.parse(fs.readFileSync(file, "utf8"));   // a corrupt file THROWS — never read as empty
  // Valid JSON of the wrong shape (`[]`, `null`, a string) is just as unread: `[]` would read as
  // "nobody mailed" and re-open every SENT / UNKNOWN merchant to a second send.
  if (l === null || typeof l !== "object" || Array.isArray(l)) throw new Error(`off-waitlist ledger is not an object (${file})`);
  return l as Ledger;
}
/** Atomic save (write .tmp, rename over). */
function saveLedger(l: Ledger, file = LEDGER_FILE) {
  if (sharedOn()) { storeWrite(file, "map", l, objOnly("off-waitlist ledger")); return; }   // own shard only
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(l, null, 1));
  fs.renameSync(tmp, file);
}

// The page (URL or text) shows a  sign-in wall.
const LOGIN_RE = /login\.online\.com|sign in to your account|please sign (back )?in|sign in to continue/i;

// Page-side script (evaluated via CdpTab.eval) that scrapes #result into a ResultPanel.
// Depends on the Analytics page's `email-by-id__*` class names — a page redesign breaks it, and
// then every merchant reads "no result summary" (PREVIEW FAILED), never a false SENT.
const READ_PANEL = `(() => {
  const r = document.getElementById("result");
  if (!r) return { summary: "", items: [], text: "" };
  const q = (el, s) => (el.querySelector(s)?.innerText ?? "").trim();
  return {
    summary: q(r, ".email-by-id__result-summary"),
    items: [...r.querySelectorAll(".email-by-id__batch-item")].map(it => ({
      title: q(it, ".email-by-id__batch-item-title"),
      status: q(it, ".email-by-id__batch-status"),
      body: q(it, ".email-by-id__batch-item-content"),
    })),
    text: (r.innerText ?? "").trim(),
  };
})()`;

/**
 * Poll `fn` every POLL_MS until it returns non-undefined or `ms` elapses (⇒ undefined).
 * A throwing `fn` counts as "not yet": every error is swallowed by the `.catch` — including a
 * FatalStop thrown inside `fn` (see processOne step 1: the sign-in FatalStop is caught here,
 * so it surfaces only as "form did not load" after LOAD_MS, not as a run stop).
 * Note: a single `fn` call can outlast `ms` (CdpTab.eval has its own 30s timeout).
 */
async function waitUntil<T>(fn: () => Promise<T | undefined>, ms: number): Promise<T | undefined> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn().catch(() => undefined);
    if (v !== undefined) return v;
    await sleep(POLL_MS);
  }
  return undefined;
}

/**
 * Poll the panel until it differs from `before` and has held still for 3 reads.
 * `before` = the panel text captured just before the click, so a stale panel from the
 * previous action is never mistaken for this one's answer. undefined = never settled.
 */
async function settledPanel(tab: CdpTab, before: string, ms: number): Promise<ResultPanel | undefined> {
  let last = "", stable = 0;
  return waitUntil(async () => {
    const p = await tab.eval<ResultPanel>(READ_PANEL);
    if (!p.text || p.text === before) { stable = 0; last = ""; return undefined; }
    stable = p.text === last ? stable + 1 : 0;
    last = p.text;
    return stable >= 2 ? p : undefined;
  }, ms);
}

// ── One merchant ────────────────────────────────────────────────────────────

/** One merchant's result — an SSE `row` and an export row. Blank fields = that phase did not happen. */
export interface RfmRow {
  index: number; adId: string; outcome: Outcome; detail: string;
  previewSummary: string; previewStatus: string; recipients: string;
  sendSummary: string; sendStatus: string; project: string; partner: string;
  message: string; at: string;
}

/** Thrown when continuing is pointless for EVERY merchant (e.g. Analytics signed out) — ends the run. */
class FatalStop extends Error {}

/**
 * Drive the off-waitlist page for ONE adID: load → fill form → Preview (gate) → [Send].
 * Returns the row (index/at added by the caller). Every early return names its reason in
 * `detail`. Throws on CDP failures (caller files them as ERROR) and FatalStop.
 * Outcome after the Send click is SENT / SEND FAILED / UNKNOWN only — never ERROR-and-retry.
 */
async function processOne(tab: CdpTab, adId: string, dryRun: boolean): Promise<Omit<RfmRow, "index" | "at">> {
  const row: Omit<RfmRow, "index" | "at"> = {
    adId, outcome: "ERROR", detail: "", previewSummary: "", previewStatus: "", recipients: "",
    sendSummary: "", sendStatus: "", project: "", partner: "", message: "",
  };

  // 1. Fresh page — an old #result must never be read as this merchant's.
  tab.acceptDialogs = false; tab.lastDialog = "";
  await tab.navigate(OFFWAITLIST_URL);
  const ready = await waitUntil(async () => {
    const s = await tab.eval<{ url: string; text: string; form: boolean }>(
      `({ url: location.href, text: (document.body?.innerText ?? "").slice(0, 2000),
          form: !!document.getElementById("idValue") && !!document.getElementById("previewBtn") && !!document.getElementById("sendEmail") })`);
    if (LOGIN_RE.test(s.url + " " + s.text)) throw new FatalStop("Analytics is not signed in — sign into analytics..com in the debug Chrome, then run again.");
    return s.form ? true : undefined;
  }, LOAD_MS);
  if (!ready) { row.detail = "the offwaitlist form did not load"; return row; }

  // 2. Form: Advertiser ID, every template checkbox OFF (default off-waitlist email), the adID typed.
  // The <select> is set through the native value setter + a bubbling "change" event so the
  // page's framework notices; then the id field is focused and selected so insertText replaces it.
  const form = await tab.eval<FormState & { type: string; value: string }>(`(() => {
    const sel = document.getElementById("idType");
    if (sel.value !== "adId") {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(sel, "adId");
      sel.dispatchEvent(new Event("change", { bubbles: true }));
    }
    // EVERY tick box on the page, not a list of known ids: the off-waitlist email is the one with none ticked.
    const all = [...document.querySelectorAll('input[type="checkbox"]')];
    for (const c of all) if (c.checked) c.click();
    const labelOf = c => ((c.id && document.querySelector('label[for="' + c.id + '"]')?.innerText) || c.closest("label")?.innerText || c.getAttribute("aria-label") || "").trim().slice(0, 80);
    const v = document.getElementById("idValue"); v.focus(); v.select();
    return { type: sel.value, path: location.pathname,
      boxes: all.map(c => ({ id: c.id || c.name || "", label: labelOf(c), checked: !!c.checked })), value: v.value };
  })()`);
  if (form.type !== "adId") { row.detail = `ID Type could not be set to Advertiser ID (reads "${form.type}")`; return row; }
  const stop = offwaitlistFormGate(form);
  if (stop) { row.detail = stop; return row; }
  // Real text input (CDP Input.insertText), then read back — the field must hold exactly this adID.
  await tab.insertText(adId);
  const typed = await tab.eval<string>(`document.getElementById("idValue").value`);
  if (canonId(typed) !== canonId(adId)) { row.detail = `ID Value reads "${typed}" after typing ${adId}`; return row; }

  // 3. Preview — the gate.
  const before = (await tab.eval<ResultPanel>(READ_PANEL)).text;
  await tab.eval(`document.getElementById("previewBtn").click()`);
  const prev = await settledPanel(tab, before, PREVIEW_MS);
  if (!prev) {
    row.outcome = "PREVIEW FAILED";
    row.detail = "no Preview result within " + PREVIEW_MS / 1000 + "s" + (tab.lastDialog ? ` (dialog: ${tab.lastDialog})` : "");
    return row;
  }
  row.previewSummary = norm(prev.summary);
  row.previewStatus  = prev.items.map(i => norm(i.status)).join(" | ");
  row.message        = prev.text;
  const pv = judgePreview(prev, adId);
  row.recipients = pv.recipients ?? "";
  if (!pv.ok) {
    const wl = CLARITY_WAITLISTED_RE.test(prev.text);
    row.outcome = wl ? "CLARITY WAITLISTED" : "PREVIEW FAILED";
    row.detail = wl ? "Analytics: project is still waitlisted — un-waitlist it in Analytics first (MerchantPortal and Analytics disagree)" : pv.reason;
    return row;
  }
  if (dryRun) { row.outcome = "PREVIEW OK"; row.detail = "dry run — Send Email not clicked"; return row; }

  // 3b. The form once more, right before Send: a box the page re-ticked after the Preview stops the send.
  const again = await tab.eval<FormState>(`({ path: location.pathname,
    boxes: [...document.querySelectorAll('input[type="checkbox"]')].map(c => ({ id: c.id || c.name || "", label: "", checked: !!c.checked })) })`);
  const stopNow = offwaitlistFormGate(again);
  if (stopNow) { row.outcome = "PREVIEW FAILED"; row.detail = `before Send: ${stopNow}`; return row; }

  // 4. Send — from here on, a missing answer is UNKNOWN, never a failure we may retry.
  // Dialogs are ACCEPTED only during the send (a confirm() before sending); dismissed otherwise.
  // NB if the click eval itself throws, processOne throws and the caller files ERROR (not
  // UNKNOWN), which is not ledgered — although the click may have landed.
  tab.acceptDialogs = true; tab.lastDialog = "";
  await tab.eval(`document.getElementById("sendEmail").click()`);
  const sent = await settledPanel(tab, prev.text, SEND_MS);
  tab.acceptDialogs = false;
  if (!sent) {
    row.outcome = "UNKNOWN";
    row.detail = `Send Email clicked; no new result within ${SEND_MS / 1000}s — it MAY have gone out. Check Analytics before resending.`
      + (tab.lastDialog ? ` (dialog accepted: ${tab.lastDialog})` : "");
    return row;
  }
  row.sendSummary = norm(sent.summary);
  row.sendStatus  = sent.items.map(i => norm(i.status)).join(" | ");
  row.message     = sent.text;
  const sv = judgeSend(sent, adId);
  if (!sv.ok) {
    // Only a refusal Analytics NAMED is a waitlist hold; any other answer stays SEND FAILED.
    const wl = CLARITY_WAITLISTED_RE.test(sent.text) && !SENT_RE.test(sent.text);
    row.outcome = wl ? "CLARITY WAITLISTED" : "SEND FAILED";
    row.detail = (wl ? "Analytics: project is still waitlisted — nothing sent; un-waitlist it in Analytics first (MerchantPortal and Analytics disagree)" : sv.reason)
      + (tab.lastDialog ? ` (dialog: ${tab.lastDialog})` : "");
    return row;
  }
  row.outcome = "SENT"; row.project = sv.project ?? ""; row.partner = sv.partner ?? "";
  row.detail = "verified: Analytics's sent sentence names this adID";
  return row;
}

// ── Export ──────────────────────────────────────────────────────────────────

/** Column headers for both result sheets; toAoa() must stay in the same order. */
const HEADERS = ["#", "adID", "Outcome", "Detail", "Preview Summary", "Preview Status", "Recipients (Preview)",
  "Send Summary", "Send Status", "Analytics Project", "Partner Name", "Analytics Message (verbatim)", "Time"];
const toAoa = (rows: RfmRow[]) => [HEADERS, ...rows.map(r => [r.index, r.adId, r.outcome, r.detail, r.previewSummary,
  r.previewStatus, r.recipients, r.sendSummary, r.sendStatus, r.project, r.partner, r.message, r.at])];

/**
 * Workbook: Summary (mode, timing, every outcome counted with its meaning, 0 included) ·
 * Not Sent - Review (everything but SENT / PREVIEW OK, written even when empty) · All Results.
 */
export function buildRfmExcel(rows: RfmRow[], meta: { dryRun: boolean; startedAt: string; finishedAt?: string; stopped?: string; source?: RfmSource; runId?: string }): Buffer {
  const wb = XLSX.utils.book_new();
  const count = (o: Outcome) => rows.filter(r => r.outcome === o).length;
  const outcomes: Outcome[] = ["SENT", "PREVIEW OK", "PREVIEW FAILED", "SEND FAILED", "CLARITY WAITLISTED", "UNKNOWN", "SKIPPED", "ERROR"];
  const summary: (string | number)[][] = [
    ["Ready for Merchant — Off-Waitlist Email"],
    ["Mode", meta.dryRun ? "DRY RUN — Preview only, nothing sent" : "SEND"],
    ["Started from", rfmSourceLabel(meta.source)], ["Run", meta.runId ?? ""],
    ["Started", meta.startedAt], ["Finished", meta.finishedAt ?? "NOT FINISHED — run still going or interrupted"],
    ...(meta.stopped ? [["Stopped", meta.stopped]] : []),
    [],
    ["Outcome", "Merchants", "Meaning"],
    ...outcomes.map(o => [o, count(o), ({
      "SENT": "Analytics confirmed: Emails sent successfully … advertiserId matches",
      "PREVIEW OK": "Dry run — preview was 1 request · 1 succeeded",
      "PREVIEW FAILED": "Preview was not 1/1 success for this adID — NOT sent",
      "SEND FAILED": "Send clicked; Analytics answered with something else",
      "CLARITY WAITLISTED": "Analytics refused: project still waitlisted there — nothing sent; un-waitlist in Analytics first",
      "UNKNOWN": "Send clicked, result not read — may have gone out; never auto re-sent",
      "SKIPPED": "Already in the ledger (sent, or an unresolved UNKNOWN)",
      "ERROR": "The page could not be driven — not sent",
    } as Record<Outcome, string>)[o]]),
    ["Total", rows.length],
  ];
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(summary), "Summary");
  const issues = rows.filter(r => r.outcome !== "SENT" && r.outcome !== "PREVIEW OK");
  const wsI = XLSX.utils.aoa_to_sheet(toAoa(issues));
  XLSX.utils.book_append_sheet(wb, wsI, "Not Sent - Review");     // written even when empty
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(toAoa(rows)), "All Results");
  for (const n of ["Not Sent - Review", "All Results"]) {
    wb.Sheets[n]["!cols"] = [6, 34, 16, 60, 32, 12, 34, 32, 12, 14, 28, 80, 22].map(wch => ({ wch }));
  }
  return writeXlsx(wb);
}

// ── Module ──────────────────────────────────────────────────────────────────

/** Build the Ready-for-Merchant off-waitlist module (called once by hub-server.ts). */
export function createRfmModule(broadcast: BroadcastFn) {
  let running = false, cancel = false;
  let rows: RfmRow[] = [];
  let meta: { dryRun: boolean; startedAt: string; finishedAt?: string; stopped?: string; source?: RfmSource; runId?: string } = { dryRun: true, startedAt: "" };
  const log = (text: string, cls: "ok" | "err" | "info" | "warn" = "info") => broadcast("rfm", { type: "log", text, cls });
  /** adID → time of its last PREVIEW OK (memory only — a hub restart means preview again). */
  const previewed = new Map<string, string>();
  // The Preview row each fresh preview came from — what the review shows as evidence (parity 4e). Memory only, like `previewed`.
  const previewRows = new Map<string, RfmRow>();
  const rfmReviews: ReviewStore = new Map();
  setSendGate(rfmReviews, (_k, ids) => flowSendGate("offwaitlist", ids));   // several operators: one sender at a time

  /**
   * Start a run (the route and the ✅ Fix Queue both call this). `onlyPreviewed` (a Send from the
   * Fix Queue) applies rfmSendGate first: the refused ids are returned, never run.
   */
  function start(rawIds: string[], dryRun: boolean, onlyPreviewed = false, source: RfmSource = "rfm-tab"):
      { ok: true; count: number; dryRun: boolean; refused: { adId: string; why: string }[] } | { ok: false; status: number; error: string; refused?: { adId: string; why: string }[] } {
    if (running) return { ok: false, status: 409, error: "An off-waitlist run is already in progress" };
    const seen = new Set<string>();
    let ids = rawIds.map(x => canonId(String(x))).filter(id => id && !seen.has(id) && (seen.add(id), true));
    if (!ids.length) return { ok: false, status: 400, error: "No adIDs — load Ready for Merchant or paste adIDs first" };
    let ledger: Ledger;
    try { ledger = loadLedger(); } catch (e) { return { ok: false, status: 500, error: `ledger unreadable — refusing to run: ${(e as Error).message}` }; }
    let refused: { adId: string; why: string }[] = [];
    if (onlyPreviewed && !dryRun) {
      let wl: WaitlistedLog;
      try { wl = loadWaitlisted(); } catch (e) { return { ok: false, status: 500, error: `Analytics-waitlisted log unreadable — refusing to send: ${(e as Error).message}` }; }
      const g = rfmSendGate(ids, ledger, previewed, Date.now(), RFM_PREVIEW_FRESH_MIN, wl);
      ids = g.send; refused = g.refused;
      if (!ids.length) return { ok: false, status: 400, error: "Nothing to send — every ticked merchant was refused", refused };
    }
    running = true; cancel = false;
    run(ids, dryRun, source).finally(() => { running = false; });
    return { ok: true, count: ids.length, dryRun, refused };
  }

  /** What the ✅ Fix Queue shows: run state, last rows, fresh previews, ledger (null = unreadable). */
  function snapshot() {
    let ledger: Ledger | null = null;
    try { ledger = loadLedger(); } catch { /* UNKNOWN — the UI says so */ }
    let waitlisted: WaitlistedLog | null = null;
    try { waitlisted = loadWaitlisted(); } catch { /* UNKNOWN — the UI says so */ }
    return { running, rows, meta, previewed: Object.fromEntries(previewed), ledger, waitlisted, freshMin: RFM_PREVIEW_FRESH_MIN };
  }

  /**
   * The serial run over `ids` in ONE tab we own. Per merchant: re-read the ledger (stop if
   * unreadable) → skip if ledgered → processOne → ledger SENT/UNKNOWN immediately → row event →
   * 1 s gap. Always ends with a `done` event and closes the tab.
   */
  async function run(ids: string[], dryRun: boolean, source: RfmSource) {
    const t0 = new Date();
    rows = []; meta = { dryRun, startedAt: t0.toISOString(), source, runId: `rfm-${t0.getTime()}` };
    let tab: CdpTab | null = null;
    try {
      // A manual tool: Analytics on screen, never in a hidden (headless) Chrome (2026-12-23, ops).
      const shown = await ensureVisibleChrome("Ready for Merchant", log);
      if (!shown.ok) throw new Error(`the debug Chrome is not on screen — ${shown.why}`);
      tab = await CdpTab.open("about:blank");
      log(`Attached to the debug Chrome — own tab, ${ids.length} merchant(s), ${dryRun ? "DRY RUN (Preview only)" : "SENDING"}, one at a time`, "ok");
      for (let i = 0; i < ids.length; i++) {
        if (cancel) { meta.stopped = `Stopped by user after ${i} of ${ids.length}`; log(meta.stopped, "warn"); break; }
        const adId = ids[i];
        let ledger: Ledger;
        try { ledger = loadLedger(); }
        catch (e) { meta.stopped = `ledger unreadable — refusing to send: ${(e as Error).message}`; log(meta.stopped, "err"); break; }

        let r: Omit<RfmRow, "index" | "at">;
        // Ledgered (SENT or UNKNOWN) ⇒ never touched again until a human clears it.
        const prior = ledger[adId];
        if (prior) {
          r = { adId, outcome: "SKIPPED", detail: `ledger: ${prior.outcome} at ${prior.at}${prior.project ? ` (project ${prior.project})` : ""}`,
            previewSummary: "", previewStatus: "", recipients: "", sendSummary: "", sendStatus: "",
            project: prior.project ?? "", partner: prior.partner ?? "", message: prior.message };
        } else {
          try { r = await processOne(tab, adId, dryRun); }
          catch (e) {
            if (e instanceof FatalStop) { meta.stopped = e.message; log(e.message, "err"); break; }
            r = { adId, outcome: "ERROR", detail: String((e as Error).message ?? e).split("\n")[0].slice(0, 300),
              previewSummary: "", previewStatus: "", recipients: "", sendSummary: "", sendStatus: "", project: "", partner: "", message: "" };
          }
          // Record right away, re-reading first so a concurrent /rfm/ledger/clear is not undone.
          // NB a load/save failure here throws to the outer catch: the run stops, and this
          // merchant's SENT/UNKNOWN is NOT recorded.
          // A Analytics waitlist refusal is not a send: kept in its own log (holds the next send),
          // cleared on a later SENT. A log failure is a warning — nothing went out either way.
          if (r.outcome === "CLARITY WAITLISTED" || r.outcome === "SENT") {
            try {
              const wl = loadWaitlisted();
              if (r.outcome === "SENT") delete wl[adId]; else wl[adId] = { at: new Date().toISOString(), message: r.message.slice(0, 1000), source };
              saveWaitlisted(wl);
            } catch (e) { log(`Analytics-waitlisted log not updated for ${adId}: ${(e as Error).message}`, "warn"); }
          }
          if (r.outcome === "SENT" || r.outcome === "UNKNOWN") {
            ledger = loadLedger();
            ledger[adId] = { outcome: r.outcome, at: new Date().toISOString(), project: r.project || undefined, partner: r.partner || undefined,
              message: r.message.slice(0, 2000), source, runId: meta.runId };
            saveLedger(ledger);
          }
        }
        const row: RfmRow = { ...r, index: i + 1, at: new Date().toISOString() };
        // PR F: a PREVIEW OK is what a later Fix Queue Send is approved against; anything else voids it.
        if (row.outcome === "PREVIEW OK") { previewed.set(adId, row.at); previewRows.set(adId, row); }
        else if (row.outcome !== "SKIPPED") previewed.delete(adId);
        rows.push(row);
        broadcast("rfm", { type: "row", row, total: ids.length });
        log(`${i + 1}/${ids.length} ${adId} — ${row.outcome}${row.detail ? ": " + row.detail : ""}`,
          row.outcome === "SENT" || row.outcome === "PREVIEW OK" ? "ok" : row.outcome === "SKIPPED" ? "info" : "err");
        if (row.outcome !== "SKIPPED") await sleep(GAP_MS);
      }
    } catch (e) {
      meta.stopped = `could not drive the debug Chrome on ${cdpUrl()}: ${String((e as Error).message ?? e).split("\n")[0]}`;
      log(meta.stopped, "err");
    } finally {
      if (tab) await tab.close();
      meta.finishedAt = new Date().toISOString();
      const by: Record<string, number> = {};
      for (const r of rows) by[r.outcome] = (by[r.outcome] ?? 0) + 1;
      broadcast("rfm", { type: "done", counts: by, total: ids.length, processed: rows.length, stopped: meta.stopped ?? "" });
    }
  }

  return {
    start, snapshot,
    async handleRoute(method: string, pathname: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
      // POST /rfm/review { adIds } — the REVIEW before sending to a pasted / uploaded list (parity 4e, 2026-12-14).
      // The same gate a send applies (rfmSendGate: fresh Preview, never ledgered, no Analytics waitlist hold); each merchant it
      // lets through is shown with its Preview's evidence. Sends nothing.
      if (method === "POST" && pathname === "/rfm/review") {
        let body: Record<string, unknown> = {};
        try { body = (await readBody(req)) as Record<string, unknown>; } catch { /* empty */ }
        const raw = Array.isArray(body.adIds) ? body.adIds.map(String) : [];
        let ledger: Ledger, wl: WaitlistedLog;
        try { ledger = loadLedger(); wl = loadWaitlisted(); } catch (e) { jsonRes(res, 500, { error: `ledger unreadable — nothing can be reviewed: ${(e as Error).message}` }); return true; }
        const g = rfmSendGate(raw, ledger, previewed, Date.now(), RFM_PREVIEW_FRESH_MIN, wl);
        const items = rfmReviewItems(g.send, previewRows);
        const e = createReview(rfmReviews, "rfm_list", items);
        jsonRes(res, e ? 200 : 400, e ? { token: e.token, kind: e.kind, items: e.items, refused: g.refused, expiresAt: new Date(Date.parse(e.at) + REVIEW_TTL_MIN * 60_000).toISOString() }
          : { error: "Nothing to review — no listed merchant has a fresh Preview OK that may be sent", refused: g.refused });
        return true;
      }
      // POST /rfm/run { adIds: string[], dryRun?: boolean (default TRUE), limit?: number, reviewToken? }
      if (method === "POST" && pathname === "/rfm/run") {
        let body: Record<string, unknown> = {};
        try { body = (await readBody(req)) as Record<string, unknown>; } catch { /* empty */ }
        const raw = Array.isArray(body.adIds) ? body.adIds.map(String) : [];
        // Canonicalise + de-dup happen in start(); the limit applies to the de-duplicated list.
        const seen = new Set<string>();
        let ids = raw.map(canonId).filter(id => id && !seen.has(id) && (seen.add(id), true));
        const limit = Number(body.limit);
        if (Number.isFinite(limit) && limit > 0) ids = ids.slice(0, Math.floor(limit));
        if (body.dryRun === false && portalWritesOff()) { jsonRes(res, 403, writesOffBody("The off-waitlist email (Preview works)")); return true; }
        // A SEND needs the review (parity 4e) and goes only to merchants with a fresh Preview — the Fix Queue ④ rule.
        if (body.dryRun === false) { const no = takeReview(rfmReviews, body.reviewToken, "rfm_list", ids); if (no) { jsonRes(res, 403, { error: no }); return true; } }
        const s = start(ids, body.dryRun !== false, body.dryRun === false);   // only an explicit false sends
        if (!s.ok) { jsonRes(res, s.status, { error: s.error }); return true; }
        jsonRes(res, 200, { started: true, count: s.count, dryRun: s.dryRun });
        return true;
      }
      // POST /rfm/cancel — cooperative; checked before each merchant.
      if (method === "POST" && pathname === "/rfm/cancel") {
        cancel = true;
        jsonRes(res, 200, { cancelling: running, note: "stops before the next merchant — the current one finishes" });
        return true;
      }
      // GET /rfm/status — lets a reloaded tab see an in-flight run.
      if (method === "GET" && pathname === "/rfm/status") {
        jsonRes(res, 200, { running, processed: rows.length, meta });
        return true;
      }
      // GET /rfm/export — YYYY-MM-DD_Ready-for-Merchant_OffWaitlist.xlsx (works mid-run too).
      if (method === "GET" && pathname === "/rfm/export") {
        if (!rows.length) { jsonRes(res, 404, { error: "No off-waitlist results to export" }); return true; }
        const d = new Date();
        const fn = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}_Ready-for-Merchant_OffWaitlist.xlsx`;
        const buf = buildRfmExcel(rows, meta);
        res.writeHead(200, {
          "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          "Content-Disposition": `attachment; filename="${fn}"`, "Content-Length": buf.length,
        });
        res.end(buf);
        return true;
      }
      // POST /rfm/ledger/clear { adIds } — a human resolved an UNKNOWN (or wants a re-send).
      if (method === "POST" && pathname === "/rfm/ledger/clear") {
        let body: Record<string, unknown> = {};
        try { body = (await readBody(req)) as Record<string, unknown>; } catch { /* empty */ }
        const ids = (Array.isArray(body.adIds) ? body.adIds : []).map(x => canonId(String(x))).filter(Boolean);
        let ledger: Ledger;
        try { ledger = loadLedger(); } catch (e) { jsonRes(res, 500, { error: (e as Error).message }); return true; }
        const cleared = ids.filter(id => id in ledger);
        for (const id of cleared) delete ledger[id];
        saveLedger(ledger);
        jsonRes(res, 200, { cleared });
        return true;
      }
      return false;
    },
  };
}

/** What the ✅ Fix Queue (mcp-validation.ts) is given by hub-server.ts. */
export type RfmApi = Pick<ReturnType<typeof createRfmModule>, "start" | "snapshot">;


/** Review items for an off-waitlist send (parity 4e): each merchant's last Preview, as Analytics answered it. */
export function rfmReviewItems(ids: string[], previewRows: Map<string, RfmRow>): ReviewItem[] {
  return ids.map(adId => { const p = previewRows.get(adId);
    return { adID: adId, issue: "Ready for Merchant — send the off-waitlist email to the Analytics project's admins",
      evidence: p ? [`Preview ${p.at}: ${p.previewSummary || p.outcome}${p.previewStatus ? ` (${p.previewStatus})` : ""}`,
        `recipients: ${p.recipients || "not shown by Analytics"}`, `project ${p.project || "?"}${p.partner ? ` · partner ${p.partner}` : ""}`]
        : ["Preview OK recorded, but its details are not in memory — UNKNOWN"],
      request: `Analytics /admin/ba/offwaitlist — Preview again for ${adId}, then Send Email only on "Processed 1 request · 1 succeeded"; SENT only on Analytics's own sentence for this adID` }; });
}
