/**
 * tools/modules/script-send.ts — the Script Email, SENT BY THE HUB after a human review (2026-12-17, ops: item 10,
 * "Hub sends after review"). Before this, Today's Script Email card only opened Tools › Merchant emails and a person
 * pressed Send in Analytics.
 *
 * The Analytics page (read live 2026-12-17, nothing clicked):
 *   analytics..com/admin/ba/baEmailScript?adIds=<adID>
 *     "Script email candidates" table — header `#selectAll`; per row `input.row-checkbox[data-advertiser-id]`,
 *        #, ADVERTISER ID, PROJECT ID, PLATFORM, Status, Preview
 *     `#sendEmailBtn` "Send Script Email" — DISABLED until a row is ticked; it sends every ticked row
 *     "Include images" (`#includeImagesToggle`, ticked by default — left as Analytics sets it, recorded on the row)
 *     "Script email send failures" table (Advertiser ID · Time · Reason)
 *     "Sent script emails" table (Advertiser ID · Time · Response)
 *     banners: "Script email already sent for: <ids>" · "No project found for: <ids>"
 *
 * Rules:
 *  - ONE merchant per page, strictly serial: the URL names exactly that adID, so a click can only ever reach it.
 *  - The page must be exactly that form (`scriptPageGate`): the path, one candidate row for THIS adID, one Send button.
 *    Anything else ⇒ nothing is clicked. A banner answers without a click ("already sent" ⇒ sent · "no project" ⇒ rejected).
 *  - SENT only when Analytics says so: the adID in "Sent script emails", or — re-opened — "already sent for: <adID>".
 *    In "send failures" ⇒ FAILED with the verbatim reason. Otherwise UNKNOWN: kept in script-send-unknown.json and
 *    NEVER re-sent automatically (it may have gone out) — a person clears it.
 *  - Re-decided right before each send (`scriptSendGate`): the fresh list row must still say IsJSEnabled = false and the
 *    same state as the loaded run; the email ledger and the UNKNOWN file must have nothing for the merchant.
 * Where it sits: mcp-validation.ts `POST /mcp/fix-queue/script` (review token kind `script_send`, flow "email").
 * Tests: tests/script-send.spec.ts.
 */
import * as path from "path";
import * as fs from "fs";
import { DATA_DIR } from "./shared";
import { sharedOn, storeRead, storeWrite } from "./shared-store";
import { EMAIL_BASE } from "./email-ledger";

export const SCRIPT_PAGE_PATH = "/admin/ba/baEmailScript";
export const SCRIPT_SEND_LABEL = "Send Script Email";
/** At most this many merchants per reviewed send (one page each). */
export const SCRIPT_SEND_MAX = Number(process.env.FIX_QUEUE_SCRIPT_SEND_MAX) || 50;
export const scriptUrlFor = (adID: string) => `${EMAIL_BASE.script}?adIds=${adID}`;

const lc = (s: string) => String(s ?? "").trim().toLowerCase();

/** What the page shows, read in the browser (`SNAPSHOT_JS`). */
export interface ScriptPageSnap {
  url: string;
  /** Visible buttons' text. */
  buttons: string[];
  /** The Send button, if found by id: its text and whether it is disabled. */
  send: { text: string; disabled: boolean } | null;
  /** Candidate rows: the tick box's data-advertiser-id, checked, the row's Status cell. */
  rows: { adID: string; checked: boolean; status: string }[];
  /** The two result tables, as [adID, time, text] rows. */
  sent: string[][];
  failed: string[][];
  /** "Include images": true / false / null (not found). */
  includeImages: boolean | null;
  text: string;
}

/** The banners the page shows above the table (the Merchant emails auto-clean reads the same two). */
const bannerNames = (text: string, re: RegExp, adID: string) => {
  const m = String(text ?? "").match(re);
  return !!m && m[1].split(/[,\s]+/).some(x => lc(x) === lc(adID));
};
const ALREADY_RE = /script email already sent for:([^\n]*)/i;
const NO_PROJECT_RE = /no project found for:([^\n]*)/i;

export type PageGate = { kind: "ok" } | { kind: "already_sent"; why: string } | { kind: "no_project"; why: string } | { kind: "not_form"; why: string };
/** Is this exactly the Script page for THIS one adID, ready to tick and send? */
export function scriptPageGate(s: ScriptPageSnap | null, adID: string): PageGate {
  if (!s) return { kind: "not_form", why: "the page could not be read" };
  let u: URL | null = null;
  try { u = new URL(s.url); } catch { u = null; }
  if (!u || u.hostname !== "analytics..com" || u.pathname !== SCRIPT_PAGE_PATH)
    return { kind: "not_form", why: `not the Script email page (${s.url.slice(0, 120)})` };
  if (lc(u.searchParams.get("adIds") ?? "") !== lc(adID)) return { kind: "not_form", why: "the page is not for exactly this one adID" };
  if (/sign in to your account|login\.online\.com/i.test(s.text) || /login\.online/i.test(s.url))
    return { kind: "not_form", why: "Analytics is not signed in in the debug Chrome" };
  if (bannerNames(s.text, ALREADY_RE, adID)) return { kind: "already_sent", why: "Analytics: Script email already sent for this adID" };
  if (bannerNames(s.text, NO_PROJECT_RE, adID)) return { kind: "no_project", why: "Analytics: No project found for this adID" };
  if (s.rows.length !== 1) return { kind: "not_form", why: `${s.rows.length} candidate rows — expected exactly this one` };
  if (lc(s.rows[0].adID) !== lc(adID)) return { kind: "not_form", why: `the candidate row is ${s.rows[0].adID}, not this adID` };
  if (s.rows[0].checked) return { kind: "not_form", why: "the row was already ticked before the hub touched it" };
  if (!s.send || s.send.text.trim() !== SCRIPT_SEND_LABEL) return { kind: "not_form", why: `no "${SCRIPT_SEND_LABEL}" button` };
  if (s.buttons.filter(b => b.trim() === SCRIPT_SEND_LABEL).length !== 1) return { kind: "not_form", why: `not exactly one "${SCRIPT_SEND_LABEL}" button` };
  return { kind: "ok" };
}

/** After the tick: only this row ticked, and the Send button enabled. */
export function scriptTickGate(s: ScriptPageSnap | null, adID: string): { ok: boolean; why: string } {
  if (!s) return { ok: false, why: "the page could not be read after the tick" };
  const ticked = s.rows.filter(r => r.checked);
  if (ticked.length !== 1 || lc(ticked[0].adID) !== lc(adID)) return { ok: false, why: `${ticked.length} row(s) ticked — expected only this adID` };
  if (!s.send || s.send.disabled) return { ok: false, why: "the Send button stayed disabled after the tick" };
  return { ok: true, why: "" };
}

export type ScriptOutcome = "SENT" | "FAILED" | "UNKNOWN";
/** After the click: Analytics's own tables answer. undefined = no answer yet (keep polling / re-open). */
export function judgeScriptResult(s: ScriptPageSnap | null, adID: string): { outcome: ScriptOutcome; why: string } | undefined {
  if (!s) return undefined;
  const sent = s.sent.find(r => lc(r[0]) === lc(adID));
  if (sent) return { outcome: "SENT", why: `Analytics "Sent script emails": ${sent.slice(1).join(" · ").slice(0, 300)}` };
  const failed = s.failed.find(r => lc(r[0]) === lc(adID));
  if (failed) return { outcome: "FAILED", why: `Analytics "Script email send failures": ${failed.slice(1).join(" · ").slice(0, 300)}` };
  return undefined;
}
/** The re-opened page: "already sent for: <adID>" is Analytics's record of the send; anything else stays UNKNOWN. */
export function judgeReopened(s: ScriptPageSnap | null, adID: string): { outcome: ScriptOutcome; why: string } {
  if (s && bannerNames(s.text, ALREADY_RE, adID)) return { outcome: "SENT", why: "re-opened: Analytics says Script email already sent for this adID" };
  return { outcome: "UNKNOWN", why: s ? "Analytics named the adID in neither result table, and the re-opened page does not say it was sent — it MAY have gone out; never re-sent automatically" : "the result could not be read — it MAY have gone out; never re-sent automatically" };
}

/** Re-decided right before each merchant (a fresh list read). */
export function scriptSendGate(x: { loadedState: string; freshState: string | undefined; freshJs: string | undefined;
  ledgered: string | undefined; unknownAt: string | undefined }): { ok: true } | { ok: false; code: "unread" | "refused"; why: string } {
  if (x.unknownAt) return { ok: false, code: "refused", why: `an earlier send is UNKNOWN (${x.unknownAt.slice(0, 16)}) — it may have gone out; clear it by hand first` };
  if (x.ledgered) return { ok: false, code: "refused", why: `already on the Script ledger: ${x.ledgered}` };
  if (x.freshState === undefined || x.freshJs === undefined) return { ok: false, code: "unread", why: "the list row could not be re-read — UNKNOWN, nothing sent" };
  if (x.freshJs !== "false") return { ok: false, code: "refused", why: `IsJSEnabled is ${x.freshJs || "blank (UNKNOWN)"} now — only an explicit false is mailed` };
  if (lc(x.freshState) !== lc(x.loadedState)) return { ok: false, code: "refused", why: `state changed ${x.loadedState || "(blank)"} → ${x.freshState || "(blank)"} — rebuild the queue` };
  return { ok: true };
}

// ── The UNKNOWN file: a click whose result was not read is never sent again by the hub ──
export const SCRIPT_UNKNOWN_FILE = path.join(DATA_DIR, "script-send-unknown.json");
export type ScriptUnknownLog = Record<string, { at: string; why: string }>;
const objOnly = (t: string): unknown => {
  const v: unknown = JSON.parse(t);
  if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error("Script-send UNKNOWN log is not an object");
  return v;
};
/** Missing ⇒ {} · corrupt ⇒ throws (never read as "nothing unknown"). */
export function loadScriptUnknown(file = SCRIPT_UNKNOWN_FILE): ScriptUnknownLog {
  if (sharedOn()) return (storeRead(file, "map", objOnly) ?? {}) as ScriptUnknownLog;
  if (!fs.existsSync(file)) return {};
  return objOnly(fs.readFileSync(file, "utf8")) as ScriptUnknownLog;
}
export function saveScriptUnknown(l: ScriptUnknownLog, file = SCRIPT_UNKNOWN_FILE): void {
  if (sharedOn()) { storeWrite(file, "map", l, objOnly); return; }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + ".tmp", JSON.stringify(l, null, 1));
  fs.renameSync(file + ".tmp", file);
}

// ── The browser side: one page per merchant ──

/** The page operations a send needs. The real one is a CdpTab (cdp-raw.ts); tests pass a fake. */
export interface ScriptPage {
  snap(): Promise<ScriptPageSnap | null>;
  /** Tick the ONE row whose data-advertiser-id is adID. */
  tick(adID: string): Promise<void>;
  /** Click #sendEmailBtn, accepting a dialog; returns the dialog text if any. */
  clickSend(): Promise<string>;
  close(): Promise<void>;
}
export interface ScriptDeps {
  openPage(url: string): Promise<ScriptPage>;
  sleep(ms: number): Promise<void>;
  /** How long to wait for the page / the result (ms). */
  loadMs?: number; resultMs?: number;
}
export interface ScriptRow { adId: string; outcome: ScriptOutcome | "ALREADY SENT" | "NO PROJECT" | "NOT SENT"; detail: string; at: string; includeImages?: boolean | null }

async function waitSnap(p: ScriptPage, d: ScriptDeps, until: (s: ScriptPageSnap) => boolean, ms: number): Promise<ScriptPageSnap | null> {
  let last: ScriptPageSnap | null = null;
  for (let t = 0; t <= ms; t += 1000) {
    last = await p.snap().catch(() => null);
    if (last && until(last)) return last;
    await d.sleep(1000);
  }
  return last;
}
/** A new tab reads about:blank until Analytics's page starts loading (2026-12-28, live: 50 of 50 NOT SENT — "not the Script
 *  email page (about:blank)" — the check gave up on the blank tab at once). Blank is still loading, never a verdict. */
const stillBlank = (s: ScriptPageSnap) => /^(about:blank|chrome:\/\/newtab\/?)?$/i.test(String(s.url ?? "").trim());
const loaded = (adID: string) => (s: ScriptPageSnap) => !stillBlank(s) && (
  s.rows.length > 0 || ALREADY_RE.test(s.text) || NO_PROJECT_RE.test(s.text) || /please provide adids/i.test(s.text) || !s.url.includes(SCRIPT_PAGE_PATH) || !adID);

/** One merchant: open → gate → tick → gate → send → read Analytics's answer (re-open if needed). Never throws. */
export async function sendScriptOne(adID: string, d: ScriptDeps): Promise<ScriptRow> {
  const at = new Date().toISOString();
  const loadMs = d.loadMs ?? 30_000, resultMs = d.resultMs ?? 30_000;
  let page: ScriptPage | null = null;
  let clicked = false;
  try {
    page = await d.openPage(scriptUrlFor(adID));
    const s0 = await waitSnap(page, d, loaded(adID), loadMs);
    const g = scriptPageGate(s0, adID);
    if (g.kind === "already_sent") return { adId: adID, outcome: "ALREADY SENT", detail: g.why, at };
    if (g.kind === "no_project") return { adId: adID, outcome: "NO PROJECT", detail: g.why, at };
    if (g.kind === "not_form") return { adId: adID, outcome: "NOT SENT", detail: `nothing clicked — ${g.why}`, at };
    await page.tick(adID);
    const s1 = await waitSnap(page, d, s => scriptTickGate(s, adID).ok, 3000);
    const tg = scriptTickGate(s1, adID);
    if (!tg.ok) return { adId: adID, outcome: "NOT SENT", detail: `not sent — ${tg.why}`, at, includeImages: s0?.includeImages ?? null };
    clicked = true;
    const dialog = await page.clickSend();
    const s2 = await waitSnap(page, d, s => !!judgeScriptResult(s, adID), resultMs);
    const j = judgeScriptResult(s2, adID);
    if (j) return { adId: adID, outcome: j.outcome, detail: `${j.why}${dialog ? ` (dialog accepted: ${dialog})` : ""}`, at, includeImages: s0?.includeImages ?? null };
    await page.close().catch(() => {}); page = null;
    page = await d.openPage(scriptUrlFor(adID));
    const s3 = await waitSnap(page, d, loaded(adID), loadMs);
    const r = judgeReopened(s3, adID);
    return { adId: adID, outcome: r.outcome, detail: `${r.why}${dialog ? ` (dialog accepted: ${dialog})` : ""}`, at, includeImages: s0?.includeImages ?? null };
  } catch (e) {
    const msg = String(e).split("\n")[0].slice(0, 200);
    return clicked
      ? { adId: adID, outcome: "UNKNOWN", detail: `error after the click — ${msg} — it MAY have gone out; never re-sent automatically`, at }
      : { adId: adID, outcome: "NOT SENT", detail: `nothing clicked — ${msg}`, at };
  } finally {
    if (page) await page.close().catch(() => {});
  }
}

/** The snapshot, run inside the page (no clicks). */
export const SNAPSHOT_JS = `(() => {
  const vis = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const heading = el => { let n = el; for (let i = 0; i < 6 && n; i++) { let p = n.previousElementSibling; while (p) { const t = p.innerText && p.innerText.trim(); if (t) return t; p = p.previousElementSibling; } n = n.parentElement; } return ""; };
  const tableRows = re => { const t = [...document.querySelectorAll("table")].find(x => re.test(heading(x))); if (!t) return [];
    return [...t.querySelectorAll("tbody tr")].map(r => [...r.children].map(c => c.innerText.trim())).filter(r => r.length && r[0]); };
  const btn = document.getElementById("sendEmailBtn");
  const cb = document.getElementById("includeImagesToggle");
  return {
    url: location.href,
    buttons: [...document.querySelectorAll("button")].filter(vis).map(b => b.innerText.trim()).filter(Boolean),
    send: btn ? { text: btn.innerText.trim(), disabled: !!btn.disabled } : null,
    rows: [...document.querySelectorAll("input.row-checkbox")].map(c => ({ adID: c.getAttribute("data-advertiser-id") || "", checked: !!c.checked,
      status: (c.closest("tr") && c.closest("tr").children[5] ? c.closest("tr").children[5].innerText.trim() : "") })),
    sent: tableRows(/^sent script emails/i),
    failed: tableRows(/^script email send failures/i),
    includeImages: cb ? !!cb.checked : null,
    text: document.body ? document.body.innerText.slice(0, 6000) : "",
  };
})()`;
