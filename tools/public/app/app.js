// Redesign (docs/redesign/SPEC.md §8), drawn on the prototype's own markup and stylesheet
// (docs/redesign/hub-redesign-prototype.html) so it matches docs/redesign/images/new-*.png.
// Phase 2: a card's action opens the REVIEW SHEET — the server's own issue + evidence + request per
// merchant, and a one-time token — and hold-to-confirm sends to the classic route with that token.
// Every POST lives in writes.mjs; this file only reads. Preact + htm are vendored (offline); Preact escapes all text.
import { h, render } from "preact";
import { useState, useEffect, useMemo, useRef } from "preact/hooks";
import htm from "htm";
import { Tools, TOOLS, useEvents } from "/next/tools.js";
import { when, clock } from "/next/fmt.mjs";
import { Report } from "/next/reportview.js";
import { Settings } from "/next/settingsview.js";
import { Triage } from "/next/triage.js";
import { Overview } from "/next/overviewview.js";
import { Details } from "/next/detailsview.js";
import { saveXlsx, merchantSheets, merchantsFile } from "/next/xlsx.mjs";
import { boardFrom, groupItems, sendingCards, sendProgress, finishOf, finishLine, laneModel, LANE_DEFS, batchFailureCard, pullName, doneCards, doneCount, historyGroups, escalationsFor, escalationGroups, otherEscalationCard } from "/next/board.mjs";
import { autoSendStart, autoSendSkip, briefIssue, reviewEscalation, sendEscalation } from "./writes.mjs";
import { planFor, preSubmitPlan, rfmPreviewable, openReview, sendReviewed, recheckRun, recheckMove, recheckChains, stopChains, cancelSends, refreshPre, previewRfm,
  nextPart, launchChrome, setStoreCheckBrowser, startPull, startIndexRun, cancelRun, recordEscalations,
  skipWebhooksNow, uploadWorkbook, doneCheck, DONE_MAX, PROBES, startProbe, MOVE_REASON_MIN, storeCheck, storeUnchecked, rereadMerchants, REREAD_MAX } from "/next/writes.mjs";

const html = htm.bind(h);
/** The classic page, kept beside the app so every feature can be compared (2026-12-14, ops). */
const CLASSIC = "/classic";
/**
 * Classic ↔ NEXT without losing either (2026-12-16, ops: "toggle repeatedly to compare, without re-fetching or
 * losing my place"). Each view lives in its own named tab: the switch FOCUSES the other tab when it is already
 * open — no reload, so its loaded data, filters and scroll stay — and opens it once when it is not. Both read
 * the same server, so neither re-runs anything. Shared with hub.html (same names, same rule).
 */
export const VIEW_TAB = { next: "hub-next", classic: "hub-classic" };
// 2026-12-17 (ops, later): "Classic view still opens a new tab" — the switch stays in THIS tab.
// 2026-12-18 (ops): "switch between classic and NEXT without losing any progress or data" — /next/view-switch.js keeps
// the other view open in a full-screen frame (loaded once, then shown / hidden), so neither page reloads.
export function switchView(e, _name, url) {
  e?.preventDefault?.();
  if (typeof window.hubSwitchView === "function") { window.hubSwitchView(e); return; }
  location.href = url;   // the script did not load — fall back to a plain page change
}
try { if (!window.name) window.name = VIEW_TAB.next; } catch { /* sandboxed */ }

// opts.signal cancels it; opts.timeoutMs gives up (an Error "timed out after Ns") — a read never hangs a view forever.
async function getJson(url, opts = {}) {
  const ac = new AbortController(), stop = () => ac.abort();
  opts.signal?.addEventListener("abort", stop);
  const t = opts.timeoutMs ? setTimeout(stop, opts.timeoutMs) : 0;
  let r;
  try { r = await fetch(url, { headers: { accept: "application/json" }, signal: ac.signal }); }
  catch (e) { throw opts.signal?.aborted ? e : ac.signal.aborted ? new Error(`timed out after ${Math.round(opts.timeoutMs / 1000)} s`) : e; }
  finally { clearTimeout(t); opts.signal?.removeEventListener("abort", stop); }
  const body = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, body };
}

function useRoute() {
  const [hash, setHash] = useState(location.hash || "#/today");
  useEffect(() => { const f = () => setHash(location.hash || "#/today"); addEventListener("hashchange", f); return () => removeEventListener("hashchange", f); }, []);
  return hash;
}

const fmtTime = s => when(s);   // one time format (fmt.mjs, Phase D)
const hhmm = s => clock(s);
const num = n => (typeof n === "number" ? n.toLocaleString() : n);
const errText = r => r.body?.error || `HTTP ${r.status}`;
/** Writes are offered unless THIS request is read-only (the server refuses them anyway). Mode unread ⇒ none. */
const canWrite = mode => !!mode && !mode.readOnly;

// MvStation → the prototype's station classes (done = none, f, m, u, n; d = by design — our addition).
const ST = { done: "", failed: "f", missing: "m", unknown: "u", next: "n", by_design: "d" };
const ST_LABEL = { done: "Done", failed: "Failed", missing: "Missing", unknown: "UNKNOWN", next: "Next safe step", by_design: "By design (before Live)" };
// MvKind → the prototype's verdict / chip classes.
const VERDICT = { bad: "bad", ok: "ok", unk: "unk", warn: "", neutral: "" };
const BAND = { P1: "Priority band 1 — Shipped or Flighting, worked first", P2: "Priority band 2 — Merchant Testing", P3: "Priority band 3 — Processing",
  P4: "Band 4 — Blocked on Merchant / Safety", P5: "Band 5 — not an onboarding population (Bug Fixing works without ticking it)" };
const CHIP = { bad: "bad", ok: "ok", unk: "unk", warn: "warn", neutral: "" };
// Glossary (§5): a term in GL renders dotted-underlined; hover or focus shows the sentence.
const GL = { ...BAND,
  MCP: "Merchants on the MCP experience — the smaller, closely watched fleet.", BA: "Shopping Agent — the experience an MCP merchant upgrades to.",
  UNKNOWN: "We could not read this. It is never treated as fine or as broken — re-read it.",
  VectorIndex: "The product search index. Rebuilds are capped per day and each is approved one by one.",
  "ATS override": "A person cleared this merchant's safety verdict by hand in the portal.",
  "one-shot": "A step is retriggered at most once, ever. If it is still missing after that, a person decides.",
  "Store Unavailable": "Portal state for stores that are down. Only a real browser check puts a merchant here.",
  "by design": "Expected, not a problem — e.g. enrichment does not start until a merchant is Live." };
const G = ({ t }) => GL[t] ? html`<span class="g" tabindex="0" title=${GL[t]}>${t}</span>` : t;
const copy = (ids, say) => navigator.clipboard?.writeText(ids.join("\n")).then(() => say(`${ids.length} adID(s) copied`), () => say("Copy refused by the browser — use Who? and select the list"));

const Logo = () => html`<svg width="26" height="26" viewBox="0 0 26 26" aria-hidden="true"><rect width="26" height="26" rx="7" fill="#4f46e5"/><path d="M7 14l4 4 8-9" stroke="#fff" stroke-width="2.6" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const Moon = () => html`<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path d="M21 13.2A9 9 0 1 1 10.8 3a7 7 0 0 0 10.2 10.2z" fill="currentColor"/></svg>`;

/** A pull loaded on another local day — Today reset at midnight, so it drives nothing (2026-12-17). */
const loadedOtherDay = t => !!t && new Date(t).toDateString() !== new Date().toDateString();

/** Shadow mode's chip (2026-12-18): drawn only when HUB_CHROME_HIDDEN is on. Words from the server; colour by state. */
const SHADOW_CHIP = { idle: ["Chrome: hidden mode on", "--unk"], starting: ["Chrome starting hidden…", "--unk"], hidden: ["Chrome hidden · signed in", "--ok"],
  signing_in: ["Sign in to MerchantPortal — Chrome is on screen", "--warn"], hidden_refused: ["Chrome on screen — hidden refused", "--warn"],
  failed: ["Chrome did not start", "--bad"], manual: ["Chrome on screen for a manual tool", "--ok"] };
function ShadowChip({ s }) {
  const c = s && s.state !== "off" ? SHADOW_CHIP[s.state] : null;
  return c ? html`<span class="pill shadow" title=${s.why} aria-label=${`Debug Chrome: ${s.why}`}><i class="dot" style=${`background:var(${c[1]})`}></i>${c[0]}</span>` : null;
}

function Header({ route, status, mode, onRun, onPal }) {
  const tab = (href, label) => html`<a href=${href} aria-current=${route.startsWith(href) ? "page" : null}>${label}</a>`;
  const loaded = status?.dataset;
  // The pill names the dataset SHORT (full name on hover) so the bar fits one row at 1366 px (2026-12-19, ops: truncation).
  const shortDs = s => String(s).replace(/^All /, "").replace("Merchant Testing", "MT");
  const pill = !status ? "Reading…" : status.running ? "Pull running" : loaded && loadedOtherDay(status.loadedAt) ? `Yesterday's pull — run today's` : loaded ? `${shortDs(loaded)} · ${hhmm(status.loadedAt)}` : "No pull loaded";
  const toggleTheme = () => {
    const cur = document.documentElement.dataset.theme || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
    const next = cur === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next; try { localStorage.setItem("next-theme", next); } catch { /* private mode */ }
  };
  return html`<header>
    <div class="logo"><${Logo} /><span class="lt">Merchant Issue Detection</span></div>
    <nav aria-label="Main">${tab("#/today", "Today")}${tab("#/overview", "Overview")}${tab("#/merchants", "Merchants")}${tab("#/tools", "Tools")}${tab("#/details", "Details")}${tab("#/report", "Report")}${tab("#/history", "History")}</nav>
    <div class="hright">
    <button class="kbtn" aria-label="Search or paste adIDs" onClick=${onPal}><span class="kl">Search or paste adIDs</span><span class="ks">Search</span> <kbd>Ctrl K</kbd></button>
    <span class="pill" title=${loaded ? `The loaded run: ${loaded}` : "The loaded run"}><i class="dot" style=${`background:var(${loaded ? "--ok" : "--unk"})`}></i>${pill}</span>
    <${ShadowChip} s=${status?.chromeShadow} />
    ${canWrite(mode) ? html`<button class="btn p" id="runbtn" onClick=${onRun}>Run a pull</button>` : null}
    <a class="clink" aria-label="Classic view" href=${CLASSIC} onClick=${e => switchView(e, VIEW_TAB.classic, CLASSIC)} title="The classic hub page, in this tab — kept open beside this one, so switching back and forth loses nothing (same server, nothing re-pulled)"><span class="kl">Classic view</span><span class="ks">Classic</span></a>
    <a class="tbtn" aria-label="Settings" title="Settings" href="#/settings" aria-current=${route === "#/settings" ? "page" : null}>⚙</a>
    <button class="tbtn" aria-label="Switch light or dark" onClick=${toggleTheme}><${Moon} /></button>
    </div>
  </header>`;
}

/**
 * The words the hub uses, said once in plain English (2026-12-19 UX review, Phase D). Open from Today's ⓘ or Ctrl K.
 * Definitions only — each names the rule's home; no rule is stated differently here than in OPERATING-RULES.md.
 */
export const GLOSSARY = [
  ["In scope", "The merchants this pull works on: their state, eligibility and safety let the hub act on them. Everyone else is counted, never dropped."],
  ["UNKNOWN", "The hub could not read it. Never the same as fine, zero or 'not there' — it stays visible until someone reads it."],
  ["Pull", "Reading MerchantPortal for one population (MCP Only, All Processing / MT…). Read only."],
  ["Index run", "The second half of a pull: reads each merchant's onboarding steps, readiness and Discussion. Until it runs, steps are UNKNOWN."],
  ["Walk", "The retrigger order of onboarding steps. The hub offers only the first open step per merchant."],
  ["Chain", "One approval that sends a merchant's missing steps one by one, re-checking between them. It stops at a failure and before any VectorIndex build."],
  ["VectorIndex build", "Building the product / collection index. Costly, so it has its own card and a daily limit."],
  ["Guardrail", "The check every send passes: a step is sent only if it is missing and allowed. A refusal is always named."],
  ["Merchant-side", "The merchant must fix it (credentials, a blocked store, an empty catalogue). The merchant is moved, not retriggered."],
  ["False error", "The portal's failure list still names a step whose own status is not Failed. Confirm on the portal; it is never fixed by a send."],
  ["Re-check / DONE", "After a send the hub reads the merchant again. DONE = readiness all green and onboarding completed, in the portal's own words."],
  ["P1 – P5", "Priority by state: P1 Shipped / Flighting · P2 Merchant Testing · P3 Processing · P4 Blocked · P5 the rest. P1–P3 are worked by default."],
  ["By design", "Expected for this state (e.g. enrichment not run before a merchant is Live). Nothing to do."],
  ["Test failing", "The onboarding steps are fine, but the storefront test ran and failed. The Test Failed sheet says whether anything changed after it (re-run first) or not (investigate)."],
  ["Fine", "Nothing holds the onboarding steps and no storefront test is failing. A test that never ran is not a failure."],
  ["Another team", "The fix is not on this hub: an enrichment or platform failure that goes to its owner, named on the row."],
];
function Glossary({ close }) {
  const x = useRef(null);
  useEffect(() => { x.current?.focus(); const f = e => e.key === "Escape" && close(); addEventListener("keydown", f); return () => removeEventListener("keydown", f); }, []);
  return html`<div class="scrim" onClick=${close}></div>
  <div class="sheet" role="dialog" aria-modal="true" aria-labelledby="gl-h">
    <button class="x" ref=${x} onClick=${close} aria-label="Close">×</button>
    <h2 id="gl-h">What the words mean</h2>
    <dl class="gloss">${GLOSSARY.map(([t, d]) => html`<dt>${t}</dt><dd>${d}</dd>`)}</dl>
  </div>`;
}

/**
 * A running pull at a glance (2026-12-29, ops: "instead of single line … easy to view … understand within 1 sec"): what
 * runs, the step as a segmented bar (done · now · to go), the count and time left big, the next step small. From the
 * server's own activity fields — nothing computed here but the widths.
 */
export function PullProgress({ ac, compact }) {
  if (!ac) return null;
  const n = Math.max(1, ac.steps || 1), cur = Math.min(n, Math.max(1, ac.stepNo || 1));
  const pct = Number.isFinite(ac.pct) ? Math.max(0, Math.min(100, ac.pct)) : null;
  const eta = !Number.isFinite(ac.etaSec) ? "" : ac.etaSec < 60 ? "under a minute left" : `about ${Math.round(ac.etaSec / 60)} min left`;
  return html`<div class=${`pp${compact ? " compact" : ""}`} role="status" aria-label=${ac.line ?? "A pull is running"}>
    <div class="pp-top"><span class="pp-run">${ac.title ?? "A pull"}</span>${ac.writes === false ? html`<span class="pp-ro">reads only</span>` : null}
      <b class="pp-step">Step ${cur} of ${n}</b></div>
    <div class="pp-segs" aria-hidden="true">${Array.from({ length: n }, (_, i) => html`<span class=${`pp-seg${i + 1 < cur ? " done" : i + 1 === cur ? " now" : ""}`}>
      ${i + 1 === cur ? html`<i style=${`width:${pct ?? 0}%`}></i>` : null}</span>`)}</div>
    <div class="pp-now">${ac.label ?? ""}</div>
    <div class="pp-meta">${ac.total ? html`<b>${num(ac.done ?? 0)} / ${num(ac.total)}</b>${pct === null ? "" : ` (${pct}% of this step)`}` : null}${eta ? html`<span>⏱ ${eta}</span>` : null}
      ${ac.next ? html`<span class="pp-next">Next: ${ac.next}</span>` : null}</div>
  </div>`;
}

function Hero({ status, q, ms, hist, mode, onGloss }) {
  const b = q?.loaded ? boardFrom(q) : null;
  const rows = ms?.loaded ? ms.rows : null;
  const issue = rows ? rows.filter(r => r.kind === "bad" || r.kind === "warn").length : null;
  const done = hist?.rows ? doneCount(hist) : null;
  const flow = [["Pulled today", ms?.loaded ? ms.pulled : null], ["In scope", rows ? rows.length : null], ["Has an issue", issue],
    ["Waiting for review", b ? b.totals.review : null], ["Done today", done]];
  const max = flow[0][1] || 1;
  const ac = status?.activity;
  const head = !status ? "Reading the hub…" : status.running ? (ac?.state === "running" ? "A pull is running" : "A pull is running — the numbers will change")
    : ac?.state === "failed" && !q?.loaded ? "The pull did not finish"
    : q?.staleDay ? "Today reset at midnight — run today's pull" : !q?.loaded ? "No pull loaded yet" : b.totals.review ? `${num(b.totals.review)} fixes are waiting for your review` : "Nothing is waiting for your review";
  const sub = status?.running && ac?.state === "running" ? "The numbers on the right change when it ends."
    : ac?.state === "failed" && !q?.loaded ? `${ac.summary} ${ac.action ?? ""}`
    : q?.staleDay ? `The loaded pull is from ${q.staleDay}. Today starts empty each day, so yesterday's cards and sends never carry over (they stay in History).`
    : !q?.loaded ? "Run the day's MCP pull (Run a pull, top right). The live pull starts the index run by itself."
    : `From the ${status?.dataset ?? ""} pull loaded ${fmtTime(status?.loadedAt)}. Each card says what is wrong in plain words and what will happen if you approve it. `
      + (canWrite(mode) ? "Nothing is sent until you hold to confirm." : "This view is read-only — nothing can be sent from it.");
  const why = { "Has an issue": "Any open problem or missing step (Merchants › not Fine). The triage’s carried / new count blockers only, so it can be lower.", "In scope": "Merchants this pull works on (state, eligibility and safety gates passed)", "Done today": "Written today AND the re-check said cleared / moved / sent — a write alone is not done" };
  return html`<section class="hero" aria-label="Fleet today"><div class="in">
    <div><div class="eyebrow">Merchant Issue Detection · Today <button class="gl-btn" onClick=${onGloss} aria-label="What the words mean">ⓘ What the words mean</button></div><h1>${head}</h1>${status?.running && ac?.state === "running" ? html`<${PullProgress} ac=${ac} />` : null}<p>${sub}</p></div>
    <div class="flow" aria-label="Where the fleet stands">${flow.map(([k, v]) => html`<div class="fr" title=${v == null ? "Not read — UNKNOWN" : why[k] ?? ""}>
      <span>${k}</span><span class="ft"><span class="fb" style=${`width:${v == null ? 0 : Math.max(1.5, v / max * 100)}%;display:block`}></span></span><b>${v == null ? "—" : num(v)}</b></div>`)}</div>
  </div></section>`;
}

/**
 * Who? for cards that carry a timeline (step chains, 2026-12-18 ops: "logs easy to read"): merchants with the same
 * reason are ONE group (reason said once), each merchant opens to its steps — one line per event, time + badge.
 */
function WhoGrouped({ items, open }) {
  const t = s => clock(s);
  return html`<div class="whog">${groupItems(items).map(([why, its]) => html`<details class="wg" open=${its.length === items.length || undefined}>
    <summary><b>${its.length} merchant${its.length === 1 ? "" : "s"}</b> — ${why}</summary>
    ${its.map(i => html`<details class="wm"><summary><a href="#" onClick=${e => { e.preventDefault(); open(i.adID); }}>${i.adID}</a> <span class="wh">${i.head}</span></summary>
      <ol class="tl">${i.lines.map(l => html`<li><time>${t(l.at)}</time><span class=${`ev ${l.tone}`}>${l.icon} ${l.word}</span><span class="tx">${l.text}</span></li>`)}</ol>
    </details>`)}
  </details>`)}</div>`;
}

/** One Today card. `act` = { label, write, run() } — magenta when it writes (after the review), indigo when it only reads. */
function Card({ c, open, acts, lane }) {
  const [who, setWho] = useState(false);
  return html`<article class="card">
    <h4>${c.title}</h4>
    ${c.detail ? html`<details class="how"><summary>How this works</summary><p>${c.detail}</p></details>` : null}
    ${c.chips?.length && lane !== "run" ? html`<div class="meta">${c.chips.map(([k, t]) => html`<span class=${`chip ${k}`}><${G} t=${t} /></span>`)}</div>` : null}
    ${lane === "run" ? html`<div class="prog"><i style=${`width:${c.pct ?? 0}%`}></i></div>` : null}
    ${lane === "run" || lane === "done" ? html`<div class="res">${c.status}</div>` : null}
    <div style="display:flex;gap:8px;flex-wrap:wrap">
      ${acts.map(a => a.href
        ? html`<a class=${`btn ${a.write ? "wr" : ""}`} href=${a.href} title=${a.title ?? ""}>${a.label}</a>`
        : html`<button class=${`btn ${a.write ? "wr" : "p"}`} disabled=${a.busy} onClick=${a.run}>${a.label}</button>`)}
      <button class="btn" aria-expanded=${who} onClick=${() => setWho(!who)}>Who?</button>
    </div>
    ${who ? (c.items.some(i => i.lines) ? html`<${WhoGrouped} items=${c.items} open=${open} />`
      : html`<ul class="who">${c.items.map(i => html`<li><a href="#" onClick=${e => { e.preventDefault(); open(i.adID); }}>${i.adID}</a> — ${i.text}</li>`)}</ul>`) : null}
  </article>`;
}

/** Person cards whose answer is a fresher read — a blank IsJSEnabled / an unread source (2026-12-17). */
const REREAD_CARDS = new Set(["note:bom_unknown", "note:bom_js_unknown", "note:real_unsafe_review", "note:jsu_review"]);
const LANES = [["review", "Needs your review", "var(--write)"], ["run", "Sending & re-checking", "var(--acc)"], ["done", "Done today", "var(--ok)"], ["person", "Needs a person", "var(--unk)"]];

/**
 * First visit (2026-12-19 UX review: "simple for who used this tool first time"): three steps, ✓ as each is done, hidden
 * for good with "Got it" (kept per browser). Writers only — a read-only viewer has nothing to send.
 */
/** Merchants › Next move (2026-12-19 UX review): the move itself; the reason after " — " is on hover. */
function nextMoveShort(s) { const t = String(s ?? ""); const i = t.indexOf(" — "); return i > 0 ? t.slice(0, i) : t; }

function StartHere({ loaded, reviewed, sent }) {
  const [hide, setHideS] = useState(() => { try { return localStorage.getItem("next-start-done") === "1"; } catch { return false; } });
  // All three done ⇒ the strip has nothing left to teach (2026-12-29 UX review: three struck-through lines stayed all day).
  if (hide || (loaded && reviewed && sent > 0)) return null;
  const done = () => { setHideS(true); try { localStorage.setItem("next-start-done", "1"); } catch { /* private mode */ } };
  const step = (n, ok, text) => html`<li class=${ok ? "ok" : ""}><b>${ok ? "✓" : n}</b><span>${text}</span></li>`;
  return html`<div class="start" role="region" aria-label="Start here"><strong>Start here</strong><ol>
    ${step(1, loaded, "Run today's pull (top right)")}
    ${step(2, reviewed, "Open a card and review it")}
    ${step(3, sent > 0, "Hold the button to send — nothing goes before that")}</ol>
    <button class="btn sm" onClick=${done}>Got it</button></div>`;
}

/** The pulls a history batch was sent from, by name (2026-12-28) — shown as a chip, never a filter. */
const pullsOfWith = d => rows => [...new Set(rows.map(r => pullName(r.dataset, d)))];
function Today({ q, err, mode, open, run, hist, histErr, expected, review, act, esc, onEsc, onRun, onMail, say, status }) {
  const b = q?.loaded ? boardFrom(q) : null;
  const other = q?.loaded ? otherEscalationCard(esc, q) : null;
  // The escalations card sits in Needs your review too (ops, 2026-12-16): a person picks each owner there.
  const fails = batchFailureCard(run);
  // Four status columns (2026-12-17, ops): Not run · Running · Failed · Completed — laneModel only sorts existing cards.
  const lm = laneModel({ b, other, fails, run, hist, expected });
  const lane = lm.lanes;
  const count = k => lm.counts[k];
  const w = canWrite(mode);
  const note = !mode ? "Reading the hub's mode…" : mode.readOnly ? "READ-ONLY for you — look, do not send"
    : mode.demo ? "Nothing is sent until you review and hold to confirm (made-up portal)"
    : mode.writesOff ? "DEMO COPY — the server refuses every write and says so" : "Nothing is sent until you review and hold to confirm";
  // Card → its buttons. Review cards open the review sheet; person cards copy / record / re-read.
  // A list card (no portal write from the card itself): it records, re-reads, opens a tool, or copies.
  const listActs = c => {
    const ids = c.items.map(i => i.adID);
    // Record escalation: a list kept by the hub, never a portal write or an email. Re-read: an index run (reads only).
    if (c.action === "Record escalation") return w ? [{ label: "Record escalation", run: () => onEsc(c.title, ids) }] : [];
    // Re-read (2026-12-17): just this card's merchants — reads only; a card over REREAD_MAX keeps the full index run.
    const reread = ids.length && ids.length <= REREAD_MAX
      ? { label: `Re-read ${ids.length} merchant${ids.length === 1 ? "" : "s"}`, run: () => rereadMerchants(ids).then(r => say(r.ok ? `Re-reading ${ids.length} merchant(s) — Today updates when it ends` : `Re-read: ${errText(r)}`), e => say(`Re-read: ${e}`)) }
      : { label: "Re-read (index run)", run: () => onRun("index") };
    if (c.action === "Re-read") return w ? [reread, { label: "Copy adIDs", run: () => copy(ids, say) }] : [{ label: "Copy adIDs", run: () => copy(ids, say) }];
    // A blank JS flag (2026-12-17, item 8): a fresh read is the only way to learn it — never assumed.
    if (w && REREAD_CARDS.has(c.id)) return [reread, { label: "Copy adIDs", run: () => copy(ids, say) }];
    // Not checked yet (2026-12-16): the browser check is the Run modal's Check storefronts tab (reads only).
    if (c.action === "Check storefronts") return [...(w ? [{ label: "Check storefronts", run: () => onRun("probe") }] : []), { label: "Copy adIDs", run: () => copy(ids, say) }];
    // Script Email (2026-12-16): Tools › Merchant emails on its stream, the list pasted; you send there as usual.
    // The Script Email (2026-12-17, item 10): the hub sends it after the review; Merchant emails stays as the by-hand way.
    if (c.id === "note:script_email" && w) return [{ label: `Send ${Math.min(ids.length, 50)} Script email${ids.length === 1 ? "" : "s"}`, write: true, run: () => review("script") },
      { label: c.action, run: () => onMail(c.mail, ids) }, { label: "Copy adIDs", run: () => copy(ids, say) }];
    if (c.mail) return [{ label: c.action, run: () => onMail(c.mail, ids) }, { label: "Copy adIDs", run: () => copy(ids, say) }];
    return [{ label: "Copy adIDs", run: () => copy(ids, say) }, ...(c.id === "retest" ? [{ label: "Open the Test Runner", href: "#/tools/test" }] : []),
      ...(c.href ? [{ label: c.action, href: c.href }] : [])];
  };
  const actsOf = (k, c) => {
    if (k === "review" && (c.id.startsWith("note:") || c.id.startsWith("esc:"))) return listActs(c);
    if (k === "review") {
      if (!w) return [];
      if (c.id === "rfm") {
        const plan = planFor("rfm", q, run);
        const pv = rfmPreviewable(q, run?.rfm);
        // No dead button (2026-12-16, ops): "Preview 0" used to sit there disabled. Preview shows only when there is
        // something to preview; while one runs it says so; with nothing left, the card still offers Copy adIDs.
        const ids = c.items.map(i => i.adID);
        return [...(run?.rfm?.running ? [{ label: "Previewing…", busy: true, run: () => {} }]
            : pv.length ? [{ label: `Preview ${pv.length} (no email)`, run: () => act("rfm_preview", pv) }] : []),
          ...(plan?.ids.length ? [{ label: `Send ${plan.ids.length} previewed`, write: true, run: () => review("rfm") }] : []),
          ...(!pv.length && !plan?.ids.length && !run?.rfm?.running ? [{ label: "Copy adIDs", run: () => copy(ids, say) }] : [])];
      }
      // 12+ webhook topics (2026-12-15): check the stores (read only), then register the ones found UP — after the review.
      if (c.id === "store") {
        const todo = storeUnchecked(q), ready = planFor("store", q, run)?.ids ?? [];
        const stops = c.items.map(i => i.adID).filter(a => todo.includes(a));
        return [...(todo.length ? [{ label: `Check ${todo.length} store${todo.length === 1 ? "" : "s"}, then register`, run: () => act("store_check", todo) }] : []),
          ...(ready.length ? [{ label: `Register webhooks for ${ready.length}`, write: true, run: () => review("store") }] : []),
          ...(stops.length ? [{ label: "Escalate by owner", run: () => onEsc(c.title, stops) }] : [])];
      }
      // Quick steps (2026-12-18): OFF = review and send by hand. ON with a countdown = Start now / Skip as well.
      if (c.id === "quick" && c.auto?.mode === "on" && c.auto.phase === "countdown")
        return [{ label: "Start now", write: true, run: () => act("auto_start") }, { label: "Skip", run: () => act("auto_skip") },
          { label: c.action, write: true, run: () => review(c.id) }];
      return [{ label: c.action, write: true, run: () => review(c.id) }];
    }
    if (k === "run") return [...(c.act && w ? [{ label: c.act.label, write: !!c.act.write, run: () => act(c.act.what, c.act) }] : []),
      ...(c.stop && w ? [{ label: c.stop.label, run: () => act(c.stop.what, c.stop) }] : []),
      ...(c.log ? [{ label: c.log.label, run: () => window.open(c.log.href, "_blank", "noopener") }] : [])];
    if (k === "person") return listActs(c);
    return [];
  };
  // Export (2026-12-16, ops): the board as it is now, one row per merchant on a card. Read only — built in the browser.
  // Export = the FULL workbook (2026-12-16, ops): the same GET /mcp/export the Classic page downloads, built by the
  // server from the loaded run — every sheet, column and value of the Classic export. A GET, so read-only viewers can too.
  const [exporting, setExporting] = useState(0);
  const exportToday = async full => {
    if (exporting) return;
    const t0 = Date.now(); setExporting(1);
    const tick = setInterval(() => setExporting(1 + Math.round((Date.now() - t0) / 1000)), 1000);
    try {
      // Export = lean (?lean=1, 2026-12-24); Full export = every row, the Classic file.
      const exportUrl = full === true ? "/mcp/export" : "/mcp/export?lean=1";
      const r = await fetch(exportUrl);
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`);
      const name = (/filename="([^"]+)"/.exec(r.headers.get("Content-Disposition") || "") || [])[1] || "export.xlsx";
      const a = document.createElement("a");
      a.href = URL.createObjectURL(await r.blob()); a.download = name;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
      say(`Workbook downloaded — ${name}`);
    } catch (e) { say(`Export failed: ${e?.message || e}`); }
    finally { clearInterval(tick); setExporting(0); }
  };
  const empty = k => !q ? "Reading…" : k === "done" && histErr ? `Today's writes could not be read (UNKNOWN) — ${histErr}` : "Nothing here";
  // The four columns (2026-12-17): "Reading…" until the queue answers — never "nothing" while the run is still read.
  const emptyOf = k => !q ? "Reading the loaded run…" : (k === "completed" || k === "failed") && histErr ? `Today's writes could not be read (UNKNOWN) — ${histErr}`
    : ({ notrun: "Nothing to send or decide", running: "Nothing is being sent", failed: "Nothing failed today", completed: "Nothing re-checked good yet today" })[k];
  return html`<section class="view">
    ${w ? html`<${StartHere} loaded=${!!q?.loaded} reviewed=${(count("running") + count("failed") + count("completed")) > 0} sent=${count("completed") + count("running")} />` : null}
    <div class="bar"><h2>Today's work</h2><span class="sample">${note}
      <button class="btn sm" style="margin-left:8px" disabled=${!q?.loaded || !!exporting} title="The workbook of the loaded run, lean: evidence-only rows are counted on the Visual Summary, not listed (.xlsx)" onClick=${() => exportToday(false)}>${exporting ? `Building workbook… ${exporting - 1}s` : "Export"}</button>
      <button class="btn sm ghost" style="margin-left:4px" disabled=${!q?.loaded || !!exporting} title="Every row — the same file as the Classic export (.xlsx)" onClick=${() => exportToday(true)}>Full export</button></span></div>
    ${q?.scopeNote ? html`<p class="sample" style="margin:0 0 8px">${q.scopeNote}</p>` : null}
    ${q?.manualStateNote ? html`<p class="sample" style="margin:0 0 8px">${q.manualStateNote}</p>` : null}
    ${err ? html`<div class="verdict unk">The Fix Queue could not be read (UNKNOWN) — ${err}</div>` : null}
    ${q && !q.loaded && !err && status?.activity?.state === "running" ? html`<div class="verdict"><b>Today fills when the pull ends</b> — its progress is at the top of the page.</div>`
      : q && !q.loaded && !err && status?.activity?.state === "failed" ? html`<div class="verdict bad"><b>${status.activity.summary}</b><br />${status.activity.action}
      ${w ? html` <button class="btn" onClick=${() => onRun("pull")}>Run a pull</button>` : null}</div>`
      : q && !q.loaded && !err ? html`<div class="verdict unk">${q.staleDay ? html`Today reset at midnight. The loaded pull is from ${q.staleDay}, so it no longer drives any card — the board is empty, not "nothing to do". Yesterday's sends and re-checks are in History.`
      : html`No run is loaded in this hub, so the board is empty — not "nothing to do".
      The hub keeps the loaded run in memory only: a restart clears it, even right after a pull.`} Run a pull, or upload today's export.
      ${w ? html` <button class="btn" onClick=${() => onRun("pull")}>Run a pull</button> <button class="btn" onClick=${() => onRun("upload")}>Upload a workbook</button>` : null}</div>` : null}
    ${q?.loaded && !q.indexed && status?.running ? html`<div class="verdict unk"><b>The index run is part of the pull running now.</b> Until it ends the steps are not read, so nothing below is a verdict yet — the cards fill in by themselves.</div>`
      : q?.loaded && !q.indexed ? html`<div class="verdict unk">No index run yet — the steps were not read, so nothing below is a verdict.
      Only the lists the pull alone decides are shown (safety re-run, Real Unsafe, No Analytics, Blocked on Merchant UNKNOWN, moves);
      the walk, retriggers, Bug Fixing, enrichment, Script Email and the 30-day refresh appear after the index run.
      ${w ? html` <button class="btn" onClick=${() => onRun("index")}>Start the index run</button>` : null}</div>` : null}
    <div class="board" style=${`--cols:${LANE_DEFS.map(([k]) => lane[k].length ? (k === "notrun" ? "minmax(0,1.6fr)" : "minmax(0,1fr)") : "minmax(150px,.45fr)").join(" ")}`}>${LANE_DEFS.map(([k, label, col]) => html`<div class=${`lane${lane[k].length ? "" : " lane-empty"}`}>
      <h3><i class="dot" style=${`background:${col}`}></i>${label}<span title=${!q ? "Reading…" : ""}>${!q ? "…" : (k === "completed" || k === "failed") && histErr ? "—" : count(k)}</span></h3>
      ${k === "notrun" && lane[k].length ? html`<div class="lsub">To send · ${lm.counts.toSend}  ·  To decide · ${lm.counts.toDecide}</div>` : null}
      ${lane[k].length ? lane[k].map((c, i) => html`${k === "notrun" && c.src === "person" && lane[k][i - 1]?.src !== "person"
            ? html`<div class="lsub">To decide — the hub sends nothing</div>` : null}
          <${Card} key=${c.id} c=${c} open=${open} lane=${c.src} acts=${actsOf(c.src, c)} />`)
        : html`<div class=${`empty ${(k === "completed" || k === "failed") && histErr ? "unkfill" : ""}`}>${emptyOf(k)}</div>`}
    </div>`)}</div>
    ${b?.notes.length ? html`<div class="notes">${b.notes.map(n => html`<span class="sample">${n}</span>`)}</div>` : null}
    ${q?.loaded && q.indexed ? html`<${WhoFixes} say=${say} />` : null}
  </section>`;
}

/** Every error in the loaded run, who fixes it and the help needed (GET /mcp/who-fixes, 2026-12-24). Read only; asked on open. */
const WHO_GROUPS = [["undecided", "Undecided — no rule says whose it is"], ["engineering", "An engineer"], ["rerun_ingestion", "You — re-run Product Ingestion to see the real error"], ["reset_enrichment", "You — reset the enrichment config"], ["retrigger_config", "You — Retrigger All Advertiser Configs"], ["you_today", "You — already on Today"],
  ["merchant", "The merchant"], ["by_design", "Not an error — by design"], ["step_green", "Not an error — the step reads Success now"], ["ignored_complete", "Not an error — onboarding complete"]];
function WhoFixes({ say }) {
  const [d, setD] = useState(null), [err, setErr] = useState(""), [esc, setEsc] = useState(null), [rv, setRv] = useState(null);
  const loadEsc = () => getJson("/mcp/escalate").then(r => r.ok && setEsc(r.body), () => {});
  const load = () => { if (d) return; getJson("/mcp/who-fixes").then(r => r.ok ? setD(r.body) : setErr(r.body?.error || `HTTP ${r.status}`), e => setErr(String(e?.message || e))); loadEsc(); };
  const draftOf = r => esc?.drafts?.find(x => x.contact === r.contact && x.signature === r.signature);
  const review = async x => { const r = await reviewEscalation([x.key]); r.ok ? setRv({ ...r.body, result: null }) : say(`Escalation not reviewed — ${r.body?.error || "HTTP " + r.status}`); };
  const send = async () => { const r = await sendEscalation(rv.token, rv.drafts.map(x => x.key));
    if (!r.ok) { say(`Not sent — ${r.body?.error || "HTTP " + r.status}`); setRv(null); return; }
    setRv({ ...rv, result: r.body.results }); loadEsc(); };
  return html`<details class="whofix" onToggle=${e => e.target.open && load()}>
    <summary><b>Who fixes the errors</b> <span class="sample">every error in this run — you, an engineer, the merchant, or not an error</span></summary>
    ${err ? html`<div class="verdict unk">Could not be read (UNKNOWN) — ${err}</div>` : !d ? html`<p class="sample">Reading…</p>`
      : !d.ready ? html`<div class="verdict unk">${d.note}</div>`
      : WHO_GROUPS.map(([k, title]) => { const rows = d.rows.filter(r => r.who === k); return rows.length ? html`<div class="wgroup">
        <h4>${title} <span class="sample">${rows.length} error${rows.length === 1 ? "" : "s"} · ${d.totals[k].merchants} merchant rows</span></h4>
        ${rows.map(r => html`<div class="wrow">
          <div><b>${r.merchants}</b> merchant${r.merchants === 1 ? "" : "s"}${r.onToday ? html` · <span class="sample">${r.onToday} on Today</span>` : null} · <span class="sample">${r.steps.join(" · ")}</span></div>
          <div class="sample">${r.signature}</div>
          <div><b>Help:</b> ${r.help}${r.contact ? html` · <b>Who:</b> ${r.contact}` : null}</div>
          <button class="btn sm" onClick=${() => copy(r.adIDs, say)}>Copy adIDs</button>${r.more ? html` <span class="sample">first 200 of ${r.adIDs.length + r.more}</span>` : null}
          ${r.who === "engineering" && draftOf(r) ? (x => html` <button class="btn sm write" disabled=${x.unchanged} title=${x.unchanged ? "Nothing changed since the last send" : ""}
            onClick=${() => review(x)}>${x.mode === "update" ? `Update #${x.adoId ?? ""} (+${x.added.length} / −${x.cleared.length})` : "Escalate…"}</button>
            ${x.adoUrl ? html` <a class="sample" href=${x.adoUrl} target="_blank" rel="noopener">work item</a>` : null}`)(draftOf(r)) : null}
        </div>`)}</div>` : null; })}
    ${d?.ready && esc?.config && (esc.config.missing.length) ? html`<p class="sample">Escalation: ${esc.config.ado ? `ADO ${esc.config.ado}` : "ADO not set up"} · ${esc.config.teams ? "Teams set up" : "Teams not set up"} — add to hub.env: ${esc.config.missing.join(", ")}</p>` : null}
    ${rv ? html`<div class="scrim" onClick=${() => setRv(null)}></div>
    <div class="sheet" role="dialog" aria-modal="true" aria-label="Review the escalation">
      <button class="x" onClick=${() => setRv(null)} aria-label="Close">×</button>
      <h2>Escalate — exactly what will be sent</h2>
      ${rv.items.map(it => html`<div class="rv"><b>${it.issue}</b><p class="sample">${it.request}</p><pre style="white-space:pre-wrap;max-height:40vh;overflow:auto">${rv.drafts.find(x => x.key === it.adID)?.body}</pre></div>`)}
      ${rv.result ? html`<div class="rv">${rv.result.map(x => html`<div><b>ADO:</b> ${x.ado} · <b>Teams:</b> ${x.teams}${x.adoUrl ? html` · <a href=${x.adoUrl} target="_blank" rel="noopener">open</a>` : null}</div>`)}</div>`
        : html`<${Hold} label="Hold to send to ADO + Teams" onDone=${send} />`}
    </div>` : null}
  </details>`;
}

/** Hold-to-confirm (§2.3): 1.1 s fill (0.4 s with reduced motion); pointer or held Enter / Space. */
function Hold({ label, disabled, onDone }) {
  const bar = useRef(null), raf = useRef(0);
  const ms = matchMedia("(prefers-reduced-motion: reduce)").matches ? 400 : 1100;
  const stop = () => { cancelAnimationFrame(raf.current); raf.current = 0; if (bar.current) bar.current.style.transform = "scaleX(0)"; };
  const start = e => {
    if (disabled || raf.current) return;
    if (e.type === "keydown" && (e.repeat || !["Enter", " "].includes(e.key))) return;
    e.preventDefault();
    let t0 = 0;
    const step = ts => { if (!t0) t0 = ts; const p = Math.min(1, (ts - t0) / ms); if (bar.current) bar.current.style.transform = `scaleX(${p})`;
      if (p < 1) raf.current = requestAnimationFrame(step); else { stop(); onDone(); } };
    raf.current = requestAnimationFrame(step);
  };
  useEffect(() => stop, []);
  return html`<button class="hold" disabled=${disabled} onPointerDown=${start} onKeyDown=${start} onPointerUp=${stop} onPointerLeave=${stop} onKeyUp=${stop} onBlur=${stop}>
    <i ref=${bar}></i><span>${label}</span></button>`;
}

/** The review sheet: what the SERVER returned for this review, ticked rows, and the hold that sends them. */
function Sheet({ sv, close, confirm, reReview }) {
  const { plan, items, expiresAt } = sv;
  const [on, setOn] = useState(() => items.map(i => plan.on(i.adID)));
  const [light, setLight] = useState(false), [all, setAll] = useState(items.length <= 5), [p5, setP5] = useState(!!plan.p5);
  // A changed status-move comment is a different request: the review must show it, so it is reviewed again before any send.
  const [reason, setReason] = useState(plan.extra?.reason ?? ""), edited = plan.kind === "move" && reason.trim() !== (plan.extra?.reason ?? "");
  const x = useRef(null);
  useEffect(() => { x.current?.focus(); const f = e => e.key === "Escape" && close(); addEventListener("keydown", f); return () => removeEventListener("keydown", f); }, []);
  const ids = [...new Set(items.filter((_, i) => on[i]).map(i => i.adID))];
  const n = plan.kind === "pre_submit" ? 1 : ids.length;
  const merchants = new Set(items.map(i => i.adID)).size;
  const req = items[0]?.request ?? "";
  const more = items.length > 1 ? (plan.kind === "move" ? `\n— ONE bulk request for the ${ids.length} ticked` : `\n… and ${items.length - 1} more, one request each`) : "";
  return html`<div class="scrim" onClick=${close}></div>
  <div class="sheet" role="dialog" aria-modal="true" aria-label="Review">
    <button class="x" ref=${x} onClick=${close} aria-label="Close">×</button>
    <h2>${plan.label} — ${plan.kind === "pre_submit" ? "one job" : `${merchants} merchant${merchants === 1 ? "" : "s"}`}</h2>
    <p style="color:var(--ink2);margin:8px 0 0">The server built this list from its own queue. Untick anyone you are not sure about.</p>
    <div class="rv">${items.slice(0, all ? items.length : 3).map((it, i) => html`<label class="rr" key=${i}>
      <input type="checkbox" checked=${on[i]} disabled=${plan.kind === "pre_submit"} onChange=${e => setOn(on.map((v, j) => j === i ? e.target.checked : v))} />
      <span><b>${it.adID}</b><small title=${it.issue}>${briefIssue(it.issue)}</small>
        <details><summary>Evidence</summary><pre>${[it.issue, "", ...it.evidence, "", `Request: ${it.request}`].join("\n")}</pre></details></span></label>`)}
      ${all ? null : html`<button class="sample" style="border:0;background:none;text-align:left;padding:4px 2px;cursor:pointer" onClick=${() => setAll(true)}>+ ${items.length - 3} more (${on.slice(3).filter(Boolean).length} ticked) — show them to change any</button>`}</div>
    ${plan.kind === "move" ? html`<label class="sample" style="display:block;margin-top:10px">Comment written on each merchant (at least ${MOVE_REASON_MIN} characters)
      <textarea aria-label="Comment" style="min-height:54px;margin-top:4px" value=${reason} onInput=${e => setReason(e.target.value)}></textarea></label>
      ${edited ? html`<div class="row" style="display:flex;gap:8px;align-items:center;margin-top:6px"><button class="btn" disabled=${reason.trim().length < MOVE_REASON_MIN}
        onClick=${() => reReview({ ...plan, extra: { ...plan.extra, reason: reason.trim() } })}>Review again with this comment</button>
        <span class="sample">The request shown below still carries the old comment — nothing is sent until it is reviewed again.</span></div>` : null}` : null}
    ${plan.kind === "walk" || plan.kind === "readiness" ? html`<label class="sample" style="display:block;margin-top:10px"
      title=${`P5 = Waitlisted · Pending. ${plan.p5 ? "Ticked because merchants on this card are P5" : "Off by default"}; a P5 merchant left unticked here is refused by the server, never sent.`}><input type="checkbox" checked=${p5} onChange=${e => setP5(e.target.checked)} />
      Include Waitlisted / Pending merchants</label>` : null}
    ${plan.kind === "pre_upload" ? html`<label class="sample" style="display:block;margin-top:10px"><input type="checkbox" checked=${light} onChange=${e => setLight(e.target.checked)} /> Light mode</label>` : null}
    <div class="will"><h3>What will happen</h3><p class="brief">${plan.brief ?? plan.will}</p>
      ${plan.brief ? html`<details class="tech"><summary>Technical details</summary><div class="res">${plan.will}</div><pre>${req + more}</pre></details>` : html`<pre>${req + more}</pre>`}</div>
    <div class="sheetact"><small>${n} selected · this review expires at ${hhmm(expiresAt)}</small>
      <button class="btn" onClick=${close}>Not now</button>
      <${Hold} label=${edited ? "Review the new comment first" : n ? `Hold to ${plan.label.charAt(0).toLowerCase()}${plan.label.slice(1)}` : "Nothing ticked"} disabled=${!n || edited}
        onDone=${() => confirm(plan.kind === "pre_submit" ? [] : ids, { lightMode: light, p5 })} /></div>
  </div>`;
}

/** The sheet after the hold: live per-merchant progress. 2026-12-17 (ops, later: "waiting until the whole batch is decided
 *  is a problem"): once the server has ACCEPTED the send it runs in the background — the sheet can be closed (button,
 *  Esc, outside) and the send goes on, one merchant at a time, on the "Sending & re-checking" card. Before the server
 *  answers (a moment) it stays, so a send is never left without its accept / refusal. */
function Progress({ sv, run, close, back, minimize }) {
  const p = sv.phase === "sending" ? { final: false, tone: "unk", headline: "Sending the request…", rows: [] } : sendProgress(sv.sent, run);
  const accepted = sv.phase !== "sending" && !sv.sent?.error;
  const canClose = p.final || accepted;
  const x = useRef(null);
  // Esc / outside: close a final sheet, minimize a running one (2026-12-17) — the send never stops for the sheet.
  const away = () => p.final ? close() : accepted && minimize();
  useEffect(() => { x.current?.focus(); const f = e => e.key === "Escape" && canClose && away(); addEventListener("keydown", f); return () => removeEventListener("keydown", f); }, [canClose, p.final]);
  const n = k => p.rows.filter(r => String(r.outcome).toLowerCase() === k).length;
  return html`<div class="scrim" onClick=${() => canClose && away()}></div>
  <div class="sheet" role="dialog" aria-modal="true" aria-label="Review" aria-busy=${!p.final}>
    <h2>${sv.plan.label}</h2>
    <p class=${`chip headline ${p.tone}`} role="status" aria-live="polite">${p.headline}</p>
    ${p.summary ? html`<small class="sample">${p.summary}</small>` : p.rows.length ? html`<small class="sample">${n("sent")} sent · ${p.rows.length - n("sent")} not sent</small>` : null}
    <div class="rv">${p.rows.map((r, i) => html`<div class="rr solo" key=${i}><span><b>${r.adID}</b><small>${r.text}</small></span></div>`)}</div>
    <div class="sheetact"><small>${p.final ? "Final — the result is also on Done today." : accepted ? "Runs in the background — minimize it and keep working. It closes by itself when every merchant is done; if anything fails it stays, in red." : "Waiting for the hub to accept the send…"}</small>
      ${sv.sent?.error && back ? html`<button class="btn" onClick=${back}>Back to the review</button>` : null}
      <button class="btn" ref=${x} disabled=${!canClose} onClick=${p.final ? close : minimize} title=${p.final ? "" : accepted ? "The send goes on; a chip above the bottom bar follows it" : "Waiting for the hub to accept it"}>${p.final ? "Close" : accepted ? "Minimize" : "Working…"}</button></div>
  </div>`;
}

const WORST = { bad: 0, warn: 1, unk: 2, neutral: 3, ok: 4 };
const FILTERS = [["All", null], ["Blocked", "bad"], ["Missing a step", "warn"], ["UNKNOWN", "unk"], ["By design", "neutral"], ["Nothing holds", "ok"]];
/** Whose move (server `who`, mvWhoOf — Phase D): what a person on this hub does vs another team vs unread vs fine. */
const WHO = [["Anyone", null], ["Needs you", "you"], ["Another team", "team"], ["Test failing", "test"], ["UNKNOWN", "unknown"], ["Fine", "fine"]];

function Mini({ line }) {
  return html`<div class="mini">${(line ?? []).map(s => html`<i class=${ST[s] ?? "u"} title=${ST_LABEL[s] ?? s}></i>`)}</div>`;
}

function Merchants({ ms, open, pasted, clearPasted, onCheck, say }) {
  const [text, setText] = useState(""), [fil, setFil] = useState("All"), [whoF, setWhoF] = useState("Anyone");
  const who = WHO.find(f => f[0] === whoF)?.[1];
  const rows = ms?.rows ?? [];
  const kind = FILTERS.find(f => f[0] === fil)?.[1];
  const want = useMemo(() => pasted?.length ? new Set(pasted.map(a => a.toLowerCase())) : null, [pasted]);
  const shown = useMemo(() => {
    const t = text.trim().toLowerCase();
    // Worst first (§8) — an ORDER over the server's verdicts, never a new one.
    return rows.filter(r => (!want || want.has(r.adID.toLowerCase())) && (!kind || r.kind === kind) && (!who || r.who === who) && (!t || (r.adID + r.state + r.sentence + r.tag).toLowerCase().includes(t)))
      .sort((a, b) => (WORST[a.kind] ?? 9) - (WORST[b.kind] ?? 9) || String(a.band).localeCompare(String(b.band)));
  }, [rows, text, kind, who, want]);
  // A pasted adID the loaded run does not hold is UNKNOWN here — never "fine": it was not read in this run.
  const missing = want ? [...want].filter(a => !rows.some(r => r.adID.toLowerCase() === a)) : [];
  // Export (2026-12-16, ops): every row the filter and search show, in this order — the screen's cut at 300 does not apply.
  const exportList = () => {
    saveXlsx(merchantsFile(fil), merchantSheets(shown, { filter: fil, search: text.trim(), pasted: pasted?.length ?? 0, total: rows.length,
      indexed: !!ms?.indexed, kindLabel: k => (FILTERS.find(f => f[1] === k)?.[0] ?? k ?? "UNKNOWN") }));
    say?.(`${shown.length} merchant(s) exported (.xlsx)`);
  };
  const sample = !ms ? "Reading…" : ms.error ? "Merchants could not be read (UNKNOWN)" : !ms.loaded ? "No pull loaded"
    : `${num(shown.length)} of ${num(rows.length)} in-scope merchants${ms.indexed ? "" : " — no index run yet, every verdict is UNKNOWN"}${shown.length > 300 ? " · showing the first 300" : ""}`;
  return html`<section class="view">
    ${want ? html`<div class="verdict ${missing.length ? "unk" : ""}" style="margin-bottom:12px">${pasted.length} pasted · ${pasted.length - missing.length} in the loaded run${missing.length
      ? ` · ${missing.length} not in it (UNKNOWN — out of scope or not pulled; check them live with Check a list): ${missing.slice(0, 5).join(", ")}${missing.length > 5 ? "…" : ""}` : ""}
      ${missing.length ? html`<button class="btn" style="margin-left:10px" onClick=${() => onCheck(missing)}>Check ${missing.length} live</button>` : null}
      <button class="btn" style="margin-left:10px" onClick=${clearPasted}>Show everyone</button></div>` : null}
    <div class="bar"><h2>Merchants</h2><span class="sample">${sample}
      <button class="btn sm" style="margin-left:8px" disabled=${!ms?.loaded || !shown.length} title="Every merchant this filter shows, not only the first 300 (.xlsx)" onClick=${exportList}>Export</button></span></div>
    <div class="search">
      <input id="q" type="search" placeholder="Search store, adID or problem" aria-label="Search merchants" value=${text} onInput=${e => setText(e.target.value)} />
      <div class="fil">${FILTERS.map(([f]) => html`<button aria-pressed=${f === fil} onClick=${() => setFil(f)}>${f}</button>`)}</div>
      <div class="fil" role="group" aria-label="Whose move"><span class="sample" style="align-self:center;margin-right:4px">Whose move</span>${WHO.map(([f, k]) => html`<button aria-pressed=${f === whoF} onClick=${() => setWhoF(f)}>${f}${k ? ` · ${num(rows.filter(r => r.who === k).length)}` : ""}</button>`)}</div>
    </div>
    <div class="scroll"><table class="stack m4"><thead><tr><th>Merchant</th><th>State</th><th>What is wrong</th><th>Next move</th></tr></thead><tbody>
      ${shown.slice(0, 300).map(r => html`<tr key=${r.adID} tabindex="0" onClick=${() => open(r.adID)} onKeyDown=${e => e.key === "Enter" && open(r.adID)}>
        <td data-l="Merchant"><b>${r.adID}</b><small>${r.tag}</small><${Mini} line=${r.line} /></td>
        <td data-l="State">${r.state || "(blank)"}<small><span class="g" title=${BAND[r.band] ?? "Priority band"}>${r.band}</span> · ${r.platform}</small></td>
        <td data-l="What is wrong">${r.sentence}</td>
        <td data-l="Next move"><span class=${`chip ${r.kind === "unk" ? "unk" : r.kind === "ok" ? "ok" : r.action ? "w" : ""}`} title=${r.action || r.tag}>${nextMoveShort(r.action || r.tag)}</span>${r.who === "team" && r.owner ? html`<small>→ ${r.owner}</small>` : null}</td></tr>`)}
      ${ms?.loaded && !shown.length ? html`<tr><td colspan="4"><div class="empty">${text ? `No merchant matches “${text}”.` : "No merchant in this filter."}</div></td></tr>` : null}
    </tbody></table></div>
  </section>`;
}

/** History (§5): the daily figures + what was written on a day, from the ledgers (fqDayHistory). */
/** ⑤ Check DONE (fix-verify.ts doneCheck): the day's written merchants, re-read live. DONE is the portal's word; an
 *  unread source is UNKNOWN, never DONE. Results land in /mcp/fix-queue/escalations (`done`), reloaded on fq_update. */
const DONE_TONE = { DONE: "ok", "NOT DONE": "warn", DISPUTED: "bad", UNKNOWN: "unk" };
function DoneCheck({ hist, esc, mode, say }) {
  const [batch, setBatch] = useState(true), [busy, setBusy] = useState(false);
  const ids = [...new Set((hist?.rows ?? []).map(r => r.adID))];
  const want = new Set(ids.map(a => a.toLowerCase()));
  const rows = (esc?.done ?? []).filter(d => want.has(d.adID.toLowerCase()));
  const go = async () => {
    setBusy(true);
    const r = await doneCheck(ids, batch).catch(e => ({ ok: false, status: 0, body: { error: String(e) } }));
    setBusy(false);
    say(r.ok ? `DONE check started for ${r.body.count} — read only; results appear below when it finishes` : `DONE check: ${errText(r)}`);
  };
  return html`<div class="panel" style="margin:18px 0 0">
    <div class="bar" style="margin:0"><h3>Check DONE</h3><span class="sample">Readiness all green + onboarding completed — the portal's word, re-read live. Read only.</span></div>
    <div class="row" style="display:flex;gap:12px;flex-wrap:wrap;align-items:center;margin-top:8px">
      ${canWrite(mode) ? html`<button class="btn p" disabled=${busy || !ids.length} onClick=${go}>Check DONE — ${Math.min(ids.length, DONE_MAX)} written merchant${ids.length === 1 ? "" : "s"}</button>` : null}
      <label class="sample"><input type="checkbox" checked=${batch} onChange=${e => setBatch(e.target.checked)} /> + Onboarding Summary Batch Check</label>
      ${ids.length > DONE_MAX ? html`<span class="sample">Only the first ${DONE_MAX} are checked per run.</span>` : null}
      ${!ids.length ? html`<span class="sample">Nothing written on this day — no merchant to check.</span>` : null}</div>
    ${rows.length ? html`<div class="scroll" style="margin-top:10px"><table class="stack"><thead><tr><th>Merchant</th><th>Verdict</th><th>Why</th><th>BA upgrade</th><th>Checked</th></tr></thead><tbody>
      ${rows.map(d => html`<tr key=${d.adID}><td data-l="Merchant"><b>${d.adID}</b><small>${d.platform}</small></td>
        <td data-l="Verdict"><span class=${`chip ${DONE_TONE[d.check.verdict] ?? "unk"}`}>${d.check.verdict}</span></td>
        <td data-l="Why">${d.check.why}${d.check.unread?.length ? html`<small>Unread: ${d.check.unread.join(", ")}</small>` : null}</td>
        <td data-l="BA upgrade">${d.check.baUpgrade}</td><td data-l="Checked">${fmtTime(d.at)}</td></tr>`)}</tbody></table></div>`
      : ids.length ? html`<p class="sample" style="margin-top:8px">Not checked yet this session — DONE is UNKNOWN until it is.</p>` : null}
  </div>`;
}

function History({ q, ms, hist, histErr, day, setDay, esc, mode, say }) {
  const b = q?.loaded ? boardFrom(q) : null;
  const rows = ms?.loaded ? ms.rows : null;
  const rep = [[rows ? rows.length : null, "in scope"], [rows ? rows.filter(r => r.kind === "bad" || r.kind === "warn").length : null, "with an issue"],
    [hist?.rows ? doneCount(hist) : null, "fixed today (re-check passed)"], [b ? b.totals.review : null, "waiting for review"]];
  const groups = historyGroups(hist);
  const notes = [...(hist && !hist.stateRead ? ["No saved send state for this day — re-checks are not shown (UNKNOWN, never a pass)."] : []),
    ...(hist && !hist.rfmLedgerRead ? ["The off-waitlist ledger could not be read — emails are missing from this list (UNKNOWN)."] : [])];
  const cur = day || hist?.day || localDay();
  const shift = n => { const d = new Date(`${cur}T12:00:00`); d.setDate(d.getDate() + n); const s = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; if (s <= localDay()) setDay(s); };
  const sent = groups.reduce((a, g) => a + g.n, 0), verified = hist?.rows ? doneCount(hist) : null;
  return html`<section class="view">
    <div class="bar"><h2>What was sent ${hist?.day && hist.day !== localDay() ? `on ${hist.day}` : "today"}</h2>
      <span class="sample" style="display:flex;gap:8px;align-items:center">
        <button class="btn sm" aria-label="Previous day" onClick=${() => shift(-1)}>‹</button>
        <input type="date" aria-label="Day" value=${day || hist?.day || ""} onChange=${e => setDay(e.target.value)} />
        <button class="btn sm" aria-label="Next day" disabled=${cur >= localDay()} onClick=${() => shift(1)}>›</button>
        <a class="btn" href=${`/mcp/fix-queue/history.xlsx?day=${encodeURIComponent(day || hist?.day || "")}`}>Export day</a></span></div>
    ${hist?.rows && groups.length ? html`<p class="sample" style="margin:0 0 10px"><b>${num(sent)}</b> merchant sends in ${groups.length} batch${groups.length === 1 ? "" : "es"} · <b>${verified == null ? "UNKNOWN" : num(verified)}</b> verified fixed by the re-check${hist.stateRead ? "" : " (re-checks not readable — UNKNOWN)"}</p>` : null}
    ${histErr ? html`<div class="verdict unk">The day's writes could not be read (UNKNOWN) — ${histErr}</div>` : null}
    ${notes.map(n => html`<div class="verdict unk" style="margin-bottom:10px">${n}</div>`)}
    <div class="hist">${!hist && !histErr ? html`<p class="sample">Reading…</p>`
      : groups.length ? groups.map(g => html`<div class="hi" key=${g.id}><time>${g.at}</time>
          <div class="hi-body"><b>${g.what}</b><span class="res">${g.res}</span>
            <details class="hi-who"><summary>${g.n} merchant${g.n === 1 ? "" : "s"}</summary><ul class="who">${g.rows.map(r => html`<li>${r.adID} — ${r.verify || "not re-checked (UNKNOWN)"}</li>`)}</ul></details></div>
          <span class="hi-chips">${pullsOfWith(hist)(g.rows).map(n => html`<span class="chip" title="The pull this was sent from">${n}</span>`)}</span></div>`)
      : hist ? html`<div class="empty">Nothing was written by the Fix Queue on ${hist.day}.</div>` : null}</div>
    <${DoneCheck} hist=${hist} esc=${esc} mode=${mode} say=${say} />
    <details class="panel dt-s" style="margin-top:18px"><summary><h3>Today's figures</h3><span class="sample">same numbers as the board · no adIDs</span></summary>
      <div class="rep">${rep.map(([v, k]) => html`<div class=${v == null ? "unkfill" : ""}><b>${v == null ? "UNKNOWN" : num(v)}</b><span>${k}</span></div>`)}</div>
      <div class="row" style="display:flex;gap:8px;flex-wrap:wrap">
        <a class="btn p" href="#/report" title="The full daily report — Copy for Teams and Save as image">Open the daily report</a>
        <a class="btn" href="/mcp/export">Download workbook</a></div></details>
  </section>`;
}
const localDay = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };

function Drawer({ adId, close, onCheck }) {
  const [v, setV] = useState(null);
  const x = useRef(null);
  useEffect(() => { setV(null); getJson(`/mcp/merchant?adId=${encodeURIComponent(adId)}`).then(r => setV(r.ok ? r.body : { error: r.body?.error || `HTTP ${r.status}` })).catch(e => setV({ error: String(e) })); }, [adId]);
  useEffect(() => { x.current?.focus(); const f = e => e.key === "Escape" && close(); addEventListener("keydown", f); return () => removeEventListener("keydown", f); }, []);
  const onReview = v?.cards?.some(c => c.lane === "review");
  return html`<div class="scrim" onClick=${close}></div>
  <aside class="drawer" role="dialog" aria-modal="true" aria-label=${`Merchant ${adId}`}>
    <div class="dh"><div><h2>${adId}</h2>${v?.loaded ? html`<div class="sample">${v.platform} · ${v.state || "(blank)"} (${v.band})</div>` : null}</div>
      <button class="x" ref=${x} onClick=${close} aria-label="Close">×</button></div>
    ${!v ? html`<p class="sample">Reading…</p>`
    : v.error ? html`<div class="verdict unk">Not shown — ${v.error}</div>`
    : !v.loaded ? html`<div class="verdict unk">No pull loaded.</div>`
    : html`
      <div class=${`verdict ${VERDICT[v.verdict.kind] ?? ""}`}>${v.verdict.sentence}</div>
      <div class="sec"><h3>Onboarding line</h3>
        <div class="metro" style=${`grid-template-columns:repeat(${v.line.length},minmax(0,1fr))`}>${v.line.map(s => html`<div class=${`st ${ST[s.status] ?? "u"}`} title=${`${s.group}: ${ST_LABEL[s.status] ?? s.status}`}><b></b>${s.group}</div>`)}</div>
        <div class="legend"><span style="color:var(--ok)">● Done</span><span style="color:var(--bad)">● Failed</span><span style="color:var(--warn)">○ Missing</span><span style="color:var(--acc)">● Next safe step</span><span>◌ By design</span><span>◌ UNKNOWN</span></div></div>
      <div class="sec"><h3>Readiness</h3><div class="rd">${v.readiness.map(c => html`<div class=${c.kind === "unk" ? "unkfill" : ""}><b>${c.label}</b><span class=${`chip ${CHIP[c.kind] ?? ""}`}>${c.value}</span></div>`)}</div></div>
      <div class="sec"><h3>On today's board</h3>${v.cards.length
        ? html`<ul class="tl">${v.cards.map(c => html`<li><time>${c.lane === "person" ? "Needs a person" : "Needs your review"}</time>${c.what}</li>`)}</ul>`
        : html`<p class="sample">Not on any Fix Queue list.</p>`}</div>
      <div class="sec"><h3>What happened <small class="sample">(partial)</small></h3>
        ${v.timeline.length ? html`<ul class="tl">${v.timeline.map(t => html`<li><time>${fmtTime(t.at)}</time>${t.text}</li>`)}</ul>` : null}
        <p class="sample">${v.timelineNote}</p>
        <details><summary>Why we think so — portal's own words</summary>${v.evidence.length ? v.evidence.map(e => html`<pre>${e}</pre>`) : html`<pre>No failed step on record.</pre>`}</details></div>
      <div class="act"><span>${onReview ? "Review it from its card on the Today board — the review covers the whole card." : v.verdict.kind === "ok" ? "No action needed." : v.verdict.action || "Needs a person — read it live, or escalate it from its Today card."}${!onReview && v.verdict.who === "team" && v.verdict.owner ? html` <b>Owner: ${v.verdict.owner}</b>` : null}</span>
        ${v.verdict.kind === "ok" ? null : onReview ? html`<a class="btn wr" href="#/today" onClick=${close}>Go to its card</a>` : html`<button class="btn" onClick=${() => { close(); onCheck([adId]); }}>Check it live</button>`}</div>`}
  </aside>`;
}

/** Record escalations for a person card (§2.2): the server's own candidates, one owner at a time (2026-12-16).
 *  Each item's owner can be changed (a role from the server's list, never free text); each group records on its own. */
function EscSheet({ es, esc, close, record }) {
  const { rows, open, unreadable } = escalationsFor(esc, es.ids);
  const owners = esc?.owners ?? [];
  const [off, setOff] = useState({}), [picks, setPicks] = useState({});
  const ticked = r => off[r.key] === undefined ? r.owner !== "UNKNOWN" || !!picks[r.key] : !off[r.key];   // an UNKNOWN owner starts unticked until a person picks one
  const groups = escalationGroups(rows, picks, owners);
  const roleOf = name => owners.find(o => o.owner === name)?.role ?? "";
  const pickAll = (g, role) => setPicks({ ...picks, ...Object.fromEntries(g.rows.map(r => [r.key, role])) });
  const send = g => {
    const keys = g.rows.filter(ticked).map(r => r.key);
    record(keys, Object.fromEntries(keys.filter(k => picks[k]).map(k => [k, picks[k]])));
  };
  const x = useRef(null);
  useEffect(() => { x.current?.focus(); const f = e => e.key === "Escape" && close(); addEventListener("keydown", f); return () => removeEventListener("keydown", f); }, []);
  const pickSel = (value, onChange, label) => html`<select aria-label=${label} value=${value} onChange=${e => onChange(e.target.value)}>
    <option value="">Its own owner</option>${owners.map(o => html`<option value=${o.role}>${o.owner} (${o.team})</option>`)}</select>`;
  return html`<div class="scrim" onClick=${close}></div>
  <div class="sheet" role="dialog" aria-modal="true" aria-label="Record escalation">
    <button class="x" ref=${x} onClick=${close} aria-label="Close">×</button>
    <h2>Record escalation — ${rows.length} problem${rows.length === 1 ? "" : "s"}, ${groups.length} owner${groups.length === 1 ? "" : "s"}</h2>
    <p style="color:var(--ink2);margin:8px 0 0">${es.title}. Pick who each one goes to, then record one owner at a time. Recording puts each on the escalation list with that owner. Nothing is emailed and nothing is sent to the portal.</p>
    ${!esc ? html`<p class="sample">Reading…</p>` : unreadable ? html`<div class="verdict unk" style="margin-top:12px">The escalation record could not be read — nothing can be recorded (UNKNOWN). ${esc.note ?? ""}</div>` : null}
    ${esc && !rows.length ? html`<div class="empty">No escalation candidate for these merchants${open ? ` — ${open} already OPEN` : ""}.</div>` : null}
    ${groups.map(g => { const n = g.rows.filter(ticked).length; return html`<div class="rv" key=${g.owner} style="margin-top:14px">
      <div class="bar"><h3><b class=${g.owner === "UNKNOWN" ? "chip unk" : ""}>${g.owner}</b> ${g.teams.length ? html`<span class="sample">${g.teams.join(" · ")}</span>` : null} · ${g.rows.length}</h3>
        <span>${pickSel(roleOf(g.owner), role => pickAll(g, role), `Send all of ${g.owner}'s to`)}
          <button class="btn p" disabled=${!n || unreadable || g.owner === "UNKNOWN"} onClick=${() => send(g)}>Record ${n} for ${g.owner}</button></span></div>
      ${g.rows.map(r => html`<label class="rr" key=${r.key}>
        <input type="checkbox" checked=${ticked(r)} onChange=${e => setOff({ ...off, [r.key]: !e.target.checked })} />
        <span><b>${r.adID}</b> <span class="sample">${r.platform}</span><small>${r.issue}${r.step ? ` — ${r.step}` : ""}</small>
          <small>Send to ${pickSel(picks[r.key] ?? "", role => setPicks({ ...picks, [r.key]: role }), `Owner for ${r.adID}`)}</small>
          <details><summary>Evidence</summary><pre>${String(r.evidence ?? "")}</pre></details></span></label>`)}</div>`; })}
    ${open ? html`<p class="sample" style="margin-top:8px">${open} already OPEN on the record — not listed again.</p>` : null}
    <div class="sheetact"><small>${rows.filter(ticked).length} selected</small>
      <a class="btn" href="/mcp/fix-queue/escalations.xlsx">Export OPEN (a sheet per owner)</a>
      <button class="btn" onClick=${close}>Close</button></div>
  </div>`;
}

/** Wait for the signed-in debug Chrome (the classic hub's rule): check, launch once, poll 12 × 1 s. */
async function chromeReady() {
  const ready = () => getJson("/mcp/check-cdp").then(r => !!r.body?.ready, () => false);
  if (await ready()) return true;
  await launchChrome().catch(() => {});
  for (let i = 0; i < 12; i++) { await new Promise(r => setTimeout(r, 1000)); if (await ready()) return true; }
  return false;
}

/** Run a pull (§5): the daily datasets with their size, the classic options; an index re-read with the opt-in checks; the
 *  three storefront browser checks (Fix Queue ② / ③); or an exported workbook. Everything here READS MerchantPortal or a file. */
const partLabel = (k, st) => st?.done?.includes(k) ? "loaded" : st?.running?.includes(k) ? "running" : st?.incomplete?.some(x => x.part === k) ? "INCOMPLETE" : "not loaded";
function RunModal({ status, initial, close, say, onChain }) {
  const [tab, setTab] = useState(initial || "pull");
  const [ds, setDs] = useState(null), [dsErr, setDsErr] = useState(""), [dsTry, setDsTry] = useState(0), [counts, setCounts] = useState({}), [parts, setParts] = useState(null);
  const [key, setKey] = useState("mcp"), [hooks, setHooks] = useState(true), [sf, setSf] = useState(false), [oos, setOos] = useState(false), [busy, setBusy] = useState("");
  const [pick, setPick] = useState(null), [chain, setChainOn] = useState(false), [probe, setProbe] = useState({}), [file, setFile] = useState(null);
  // Check storefronts: pick one, then Start — like every other tab (2026-12-19 UX review: one click started a browser sweep).
  const [probeKey, setProbeKey] = useState(null);
  // 2026-12-23 (ops: "Processing / Merchant Testing as a whole, no longer headless or make it an option"):
  // whole = one pull even when the size suggests parts; shown = the storefront-check browser opens as a window.
  const [whole, setWhole] = useState(false), [shown, setShown] = useState(null);
  const x = useRef(null);
  useEffect(() => { getJson("/mcp/store-check-browser", { timeoutMs: 8000 }).then(r => r.ok && setShown(!!r.body?.visible), () => {}); }, []);
  // Settings › Run defaults (2026-12-23): the dialog opens with what this PC saved; each stays changeable for this run.
  useEffect(() => { getJson("/settings", { timeoutMs: 8000 }).then(r => {
    if (!r.ok) return;
    const v = k => r.body?.rows?.find(x => x.key === k)?.value;
    if (v("runDataset")) setKey(v("runDataset"));
    setHooks(v("runWebhooks") !== "off"); setSf(v("runProbe") === "on"); setOos(v("runOutOfScope") === "on");
    setWhole(v("runWhole") === "on"); setChainOn(v("runRest") === "on");
  }, () => {}); }, []);
  const pickShown = v => { setShown(v); setStoreCheckBrowser(v).catch(() => {}); };
  useEffect(() => { x.current?.focus(); const f = e => e.key === "Escape" && close(); addEventListener("keydown", f); return () => removeEventListener("keydown", f); }, []);
  // 2026-12-18 (ops: "infinite Reading the datasets…"): the 7 size reads went out at once, each through the debug Chrome,
  // with no time limit and no cancel on close — a hung Chrome kept them open, the browser's 6 connections to the hub ran
  // out, and the NEXT open's /mcp/datasets waited forever. Now: the list has a time limit and a Retry; sizes are read ONE
  // at a time, cancelled when the dialog closes, and once Chrome is not reachable the rest say so without asking again.
  useEffect(() => {
    const ac = new AbortController();
    setDs(null); setDsErr("");
    getJson("/mcp/datasets", { signal: ac.signal, timeoutMs: 15000 }).then(async r => {
      if (!r.ok) { setDsErr(errText(r)); return; }
      const list = (r.body?.datasets ?? []).filter(d => d.daily);
      setDs(list);
      let down = "";
      for (const d of list) {
        if (ac.signal.aborted) return;
        if (down) { setCounts(o => ({ ...o, [d.key]: { upperBound: null, note: down } })); continue; }
        const c = await getJson(`/mcp/live-count?dataset=${encodeURIComponent(d.key)}`, { signal: ac.signal, timeoutMs: 45000 })
          .catch(e => ({ ok: false, status: 0, body: { error: String(e?.message ?? e) } }));
        if (ac.signal.aborted) return;
        const body = c.ok ? c.body : { upperBound: null, note: errText(c) };
        if (/ECONNREFUSED|9222|timed out|Chrome/i.test(String(body.note ?? "")) && body.upperBound == null)
          down = `not read — ${String(body.note).replace(/^Error:\s*/, "").split("\n")[0].slice(0, 140)}`;
        setCounts(o => ({ ...o, [d.key]: body }));
      }
    }, e => { if (!ac.signal.aborted) setDsErr(String(e?.message ?? e)); });
    getJson("/mcp/parts", { signal: ac.signal, timeoutMs: 15000 }).then(r => r.ok && setParts(r.body), () => {});
    return () => ac.abort();
  }, [dsTry]);
  const running = !!status?.running;
  const cnt = counts[key], split = cnt?.suggestedParts > 1 ? cnt.suggestedParts : 1, n = whole ? 1 : split, auto = n > 1 ? nextPart(n, parts, key) : 1;
  // A chosen part wins (the classic "re-run a part"); otherwise the next one not loaded.
  const part = n > 1 ? (pick ?? auto) : 1;
  const st = parts?.dataset === key && parts?.parts === n ? parts : null;
  const go = async () => {
    setBusy("Checking the signed-in Chrome…");
    if (!(await chromeReady())) { setBusy(""); say("Chrome on port 9222 is not reachable — sign in to MerchantPortal in the debug Chrome, then start again"); return; }
    const r = tab === "pull" ? await startPull({ dataset: key, checkWebhooks: hooks, parts: n, part })
      : await startIndexRun({ probeStorefront: sf, probeOutOfScope: oos, checkWebhooks: hooks });
    setBusy("");
    if (!r.ok) { say(`Not started — ${errText(r)}`); return; }
    if (tab === "pull" && n > 1 && chain) onChain({ dataset: key, parts: n, hooks });
    say(tab === "pull" ? `Pull started${n > 1 ? ` — part ${part} of ${n}${chain ? "; the parts not loaded follow one after another" : ""}` : split > 1 ? " — whole, in one run" : ""}. The index run follows by itself.` : "Index run started.");
    close();
  };
  const runProbe = async k => {
    setProbe(o => ({ ...o, [k]: "Starting…" }));
    if (!(await chromeReady())) { setProbe(o => ({ ...o, [k]: "Chrome on port 9222 is not reachable — not started" })); return; }
    const r = await startProbe(k).catch(e => ({ ok: false, status: 0, body: { error: String(e) } }));
    const b = r.body ?? {};
    setProbe(o => ({ ...o, [k]: !r.ok || b.error ? `Not started — ${b.error || errText(r)}` : b.started ? `Checking ${b.targets} storefront(s)… the board reloads when it finishes.` : b.note || "Nothing to check" }));
  };
  const upload = async () => {
    if (!file) return;
    setBusy(`Reading ${file.name}…`);
    const r = await uploadWorkbook(await file.arrayBuffer(), file.name).catch(e => ({ ok: false, status: 0, body: { error: String(e) } }));
    if (!r.ok) { setBusy(""); say(`Not loaded — ${errText(r)}`); return; }
    const inScope = r.body.stats?.inScope ?? 0;
    // The classic drop zone chains straight into the index run when anyone is in scope.
    if (inScope > 0 && (await chromeReady())) {
      const ix = await startIndexRun({ probeStorefront: false, probeOutOfScope: false, checkWebhooks: hooks });
      say(`${r.body.filename} loaded — ${num(inScope)} in scope.${ix.ok ? " Index run started." : ` Index run not started — ${errText(ix)}`}`);
    } else say(`${r.body.filename} loaded — ${inScope ? `${num(inScope)} in scope; the debug Chrome is not reachable, so no index run (every verdict stays UNKNOWN)` : "no in-scope adIDs to check"}.`);
    setBusy(""); close();
  };
  const size = k => { const c = counts[k]; return !c ? "size: reading…" : c.upperBound == null ? `size UNKNOWN — not zero${/ECONNREFUSED|9222/.test(String(c.note ?? "")) ? " (the debug Chrome is not running — start it from Run)" : /timed out/i.test(String(c.note ?? "")) ? " (the size read timed out)" : ""}` : `about ${num(c.upperBound)} merchant${c.upperBound === 1 ? "" : "s"}${c.suggestedParts > 1 ? ` · split into ${c.suggestedParts} parts` : ""}`; };
  const opt = (on, set, label, sub) => html`<label><input type="checkbox" checked=${on} onChange=${e => set(e.target.checked)} /><span><b>${label}</b><small>${sub}</small></span></label>`;
  const TITLE = { pull: "Run today's pull", index: "Re-read the loaded run", probe: "Check storefronts in a browser", upload: "Load an exported workbook" };
  const startable = tab === "pull" ? !!ds?.length && part != null : tab === "index";
  return html`<div class="scrim" onClick=${close}></div>
  <div class="sheet" role="dialog" aria-modal="true" aria-label="Run a pull">
    <button class="x" ref=${x} onClick=${close} aria-label="Close">×</button>
    <h2>${TITLE[tab]}</h2>
    <p class="sample" style="margin:6px 0 0">${tab === "upload" ? "Reads the file you pick. Nothing is written to the portal." : "Reads MerchantPortal as you, through your signed-in debug Chrome. Read only — nothing is written to the portal."}</p>
    <div class="fil" style="margin-top:12px">${[["pull", "New pull"], ["index", "Re-read loaded run"], ["probe", "Check storefronts"], ["upload", "Upload a workbook"]]
      .map(([k, l]) => html`<button aria-pressed=${tab === k} onClick=${() => setTab(k)}>${l}</button>`)}</div>
    ${tab === "pull" ? html`<div class="opt">${dsErr ? html`<p class="sample" role="alert">Could not read the list of pulls — ${dsErr}. <button class="btn" onClick=${() => setDsTry(n => n + 1)}>Retry</button></p>`
      : !ds ? html`<p class="sample">Reading the datasets…</p>` : !ds.length ? html`<p class="sample">The hub listed no daily pull.</p>` : ds.map(d => html`<label key=${d.key}>
        <input type="radio" name="ds" checked=${d.key === key} onChange=${() => { setKey(d.key); setPick(null); }} /><span><b>${d.label}</b><small>${size(d.key)}${d.persist ? " · writes the daily roster" : ""}</small></span></label>`)}</div>
      ${split > 1 ? html`<div class="opt" style="margin-top:8px">${opt(whole, v => { setWhole(v); setPick(null); }, "Run it whole — one pull, no parts",
        `About ${num(cnt?.upperBound ?? 0)} merchants in one run instead of ${split} parts. Longer, and nothing is exportable until it ends; a dropped Chrome connection reconnects.`)}</div>` : null}
      ${n > 1 ? html`<div class="opt" style="margin-top:8px">
        <label><span><b>Part</b><small>Each part is exportable; parts not loaded stay UNKNOWN, never “nobody there”.</small></span>
          <select aria-label="Part" value=${part ?? ""} onChange=${e => setPick(Number(e.target.value))}>
            ${part == null ? html`<option value="">All ${n} loaded — pick one to re-run</option>` : null}
            ${Array.from({ length: n }, (_, i) => i + 1).map(k => html`<option value=${k}>Part ${k} of ${n} — ${partLabel(k, st)}</option>`)}</select></label>
        ${opt(chain, setChainOn, "Then run the parts not loaded yet", "One after another, as each finishes. Cancel stops the chain.")}</div>` : null}`
    : tab === "index" ? html`<p class="sample" style="margin-top:10px">Re-reads the onboarding payloads of the loaded ${status?.dataset ?? ""} run — the UNKNOWN cards' answer. Takes several minutes.</p>`
    : tab === "probe" ? html`<p class="sample" style="margin-top:10px">Opens each suspect storefront in a browser (${shown ? "a window you can watch" : "headless"} — the switch below) — the same check as Tools › Accessibility. Only the browser may call a store down; up, review or not checked moves nobody.</p>
      <div class="opt">${Object.entries(PROBES).map(([k, p]) => html`<label key=${k}><input type="radio" name="probe" checked=${probeKey === k} onChange=${() => setProbeKey(k)} aria-label=${`Check ${p.label}`} />
        <span><b>${p.label}</b><small>${p.sub}</small>${probe[k] ? html`<small class="pn">${probe[k]}</small>` : null}</span></label>`)}</div>`
    : html`<div class="opt"><label><span><b>Workbook (.xlsx / .csv)</b><small>Needs these columns: Status · EnrichmentStage2Status · IsBrandVoiceEnabled · IsClientConfigEnabled. Replaces the loaded run; the index run follows by itself.</small></span>
        <input type="file" accept=".xlsx,.xls,.csv" aria-label="Workbook" onChange=${e => setFile(e.target.files?.[0] ?? null)} /></label></div>`}
    ${tab === "pull" || tab === "index" || tab === "upload" ? html`<h3 style="font-size:14px;margin:16px 0 0;color:var(--mute)">Options</h3>
    <div class="opt">
      ${opt(hooks, setHooks, "Check webhooks", "Turn off to save several minutes; Shopify rows then read NOT CHECKED (UNKNOWN), never clean.")}
      ${tab === "index" ? opt(sf, setSf, "Check storefronts in a browser", "Confirms dead stores before any move. Slower.") : null}
      ${tab === "index" ? opt(oos, setOos, "Also scan out-of-scope merchants", "Only for Merchant-Side Ingestion. About doubles the run.") : null}
    </div>` : null}
    ${tab !== "upload" && shown !== null ? html`<div class="opt" style="margin-top:8px">${opt(shown, pickShown, "Show the store-check browser (not headless)",
      "The storefront check opens real windows you can watch. Leave them open until it ends; a closed one is started again. Kept until the hub restarts (default: HUB_STORE_CHECK_BROWSER in hub.env).")}</div>` : null}
    <div class="sheetact"><small>${running ? "A run is in progress — cancel it from the bar at the bottom first." : busy || "Progress shows in the bar at the bottom; you can keep working."}</small>
      <button class="btn" onClick=${close}>${tab === "probe" ? "Close" : "Cancel"}</button>
      ${tab === "upload" ? html`<button class="btn p" disabled=${running || !!busy || !file} onClick=${upload}>Load</button>`
        : tab === "probe" ? html`<button class="btn p" disabled=${running || !probeKey || probe[probeKey] === "Starting…"} onClick=${() => runProbe(probeKey)}>Start</button>`
        : html`<button class="btn p" disabled=${running || !!busy || !startable} onClick=${go}>Start</button>`}</div>
  </div>`;
}

/** Ctrl K (§5): one textarea. ≥2 pasted ids ⇒ find them; typing ⇒ merchants, review cards, views. ↑ ↓ Enter, Esc. */
function Palette({ q, ms, mode, close, open, review, onRun, onPaste, onCheck, onGloss }) {
  const [v, setV] = useState(""), [sel, setSel] = useState(0);
  const ta = useRef(null);
  useEffect(() => { ta.current?.focus(); }, []);
  const t = v.trim().toLowerCase(), ids = v.split(/[\s,;]+/).map(s => s.trim()).filter(s => /\./.test(s));
  const items = [];
  if (ids.length > 1) items.push({ l: `Check ${ids.length} pasted merchants`, s: "read only · Tools › Check a list", f: () => onCheck(ids) },
    { l: `Find ${ids.length} pasted in the loaded run`, s: "read only · Merchants", f: () => onPaste(ids) });
  // Order (2026-12-19 UX review: Enter on the first, highlighted item opened a SEND review): merchants you typed · pages ·
  // a state's merchants · tools · Run a pull · and LAST the review actions, which only open a review (nothing is sent).
  if (t && ms?.rows) ms.rows.filter(r => r.adID.toLowerCase().includes(t)).slice(0, 5).forEach(r => items.push({ l: r.adID, s: `${r.state} · ${r.tag}`, f: () => open(r.adID) }));
  [["Today", "#/today"], ["Overview", "#/overview"], ["Merchants", "#/merchants"], ["Tools", "#/tools"], ["Details", "#/details"], ["Report", "#/report"], ["History", "#/history"], ["Settings", "#/settings"]].filter(([l]) => !t || l.toLowerCase().includes(t))
    .forEach(([l, h]) => items.push({ l: `Go to ${l}`, s: "page", f: () => { location.hash = h; } }));
  if (t.length >= 3 && ms?.rows) {
    const byState = new Map(); for (const r of ms.rows) if (String(r.state).toLowerCase().includes(t)) (byState.get(r.state) ?? byState.set(r.state, []).get(r.state)).push(r.adID);
    for (const [st, list] of byState) items.push({ l: `Show the ${list.length} ${st} merchant${list.length === 1 ? "" : "s"}`, s: "Merchants", f: () => onPaste(list) });
  }
  TOOLS.filter(x => t && x.t.toLowerCase().includes(t)).forEach(x => items.push({ l: x.t, s: "tool", f: () => { location.hash = `#/tools/${x.id}`; } }));
  if (!t || "what the words mean glossary".includes(t)) items.push({ l: "What the words mean", s: "glossary", f: () => onGloss() });
  if (canWrite(mode) && (!t || "run a pull".includes(t))) items.push({ l: "Run a pull", s: "reads MerchantPortal", f: () => onRun("pull") });
  if (canWrite(mode) && q?.loaded) boardFrom(q).review.filter(c => !c.id.startsWith("note:") && (!t || `${c.action} ${c.title}`.toLowerCase().includes(t)))
    .forEach(c => items.push({ l: `Review: ${c.action} (${c.count})`, s: "opens the review — nothing is sent yet", f: () => (c.id === "rfm" ? (location.hash = "#/today") : review(c.id)) }));
  const cur = Math.min(sel, Math.max(0, items.length - 1));
  const pick = i => { const it = items[i]; if (!it) return; close(); it.f(); };
  const key = e => {
    if (e.key === "Escape") { e.preventDefault(); close(); }
    else if (e.key === "ArrowDown") { e.preventDefault(); setSel(Math.min(items.length - 1, cur + 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setSel(Math.max(0, cur - 1)); }
    else if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); pick(cur); }
  };
  return html`<div class="scrim" onClick=${close}></div>
  <div class="pal" role="dialog" aria-modal="true" aria-label="Command palette">
    <textarea ref=${ta} placeholder="Type a store, an action — or paste a list of adIDs" aria-label="Command" value=${v} onInput=${e => { setV(e.target.value); setSel(0); }} onKeyDown=${key}></textarea>
    <ul role="listbox">${items.length ? items.map((it, i) => html`<li key=${i}><button role="option" aria-selected=${i === cur} onClick=${() => pick(i)}>${it.l}<small>${it.s}</small></button></li>`)
      : html`<li class="empty">No match — try a store name, a state (Shipped), a page (Report), a tool, or paste adIDs</li>`}</ul>
  </div>`;
}

/** The classic run log (ns `mcp` log events), newest last. Kept in memory for this page only. */
function LogPanel({ log, close }) {
  const box = useRef(null);
  useEffect(() => { if (box.current) box.current.scrollTop = box.current.scrollHeight; }, [log.length]);
  return html`<div class="logp" role="log" aria-label="Run log"><div class="bar" style="margin:0"><b>Run log</b><span class="sample">${log.length} line${log.length === 1 ? "" : "s"} since this page opened</span>
    <button class="btn" onClick=${close}>Close</button></div>
    <div class="logb" ref=${box}>${log.length ? log.map((l, i) => html`<div key=${i} class=${`ll ${l.cls}`}><time>${l.t}</time> ${l.text}</div>`) : html`<p class="sample">Nothing logged yet.</p>`}</div></div>`;
}

function Dock({ status, ms, msg, run, mode, onPal, say, onLog, chain, onCancelChain }) {
  const active = sendingCards(run).find(c => c.pct < 100);
  // A check a person started (Re-read · DONE · storefronts) when it is newer than the run's card (activity.ts dockSource).
  const ck = status?.dockSource === "check" ? status.check : null;
  const t = msg || (active ? `${active.title} ${active.status ? `· ${active.status}` : ""}`
    : !status ? "Reading the hub…"
    : ck ? ck.line
    // Step k of N · n / N · ETA · Next while it runs; the summary stays once it ends (activity.ts, 2026-12-18 UX review)
    : status.activity && (status.running || status.autoProbe?.running || status.activity.state !== "running") && !(status.dataset && loadedOtherDay(status.loadedAt)) ? `${status.activity.line}${status.activity.action ? ` — ${status.activity.action}` : ""}`
    : status.running ? `A pull is running — ${status.lastEventType ?? "working"}`
    : status.autoProbe?.running ? `Checking storefronts by itself (read only) — ${status.autoProbe.step || "starting"}${status.autoProbe.done?.length ? ` · done: ${status.autoProbe.done.join(" · ")}` : ""}`
    : status.dataset && loadedOtherDay(status.loadedAt) ? `The ${status.dataset} pull is from ${when(status.loadedAt)} — Today reset at midnight; finished sends moved to History. Run today's pull.`
    : status.dataset ? `${status.dataset} pull loaded ${hhmm(status.loadedAt)}${status.restored ? " (restored after a hub restart — data as of then)" : ""}${ms?.loaded ? ` · ${num(ms.pulled)} merchants read` : ""}` : "No pull loaded");
  const ac = status?.activity;
  // A step with no count shows an empty bar that moves (.indet) — never a made-up percentage (§0).
  const pct = active ? active.pct : ck ? (ck.state === "running" ? 0 : 100) : ac?.state === "running" ? (ac.pct ?? 0) : status?.dataset && !status.running ? 100 : 0;
  const indet = !active && (ck ? ck.state === "running" : ac?.state === "running" && ac.pct == null);
  const bad = !active && !msg && (ck ? ck.state === "failed" : ac?.state === "failed");
  const cancel = () => { onCancelChain(); cancelRun().then(r => say(r.ok ? "Cancelling…" : `Cancel: ${errText(r)}`), e => say(`Cancel: ${e}`)); };
  const skip = () => skipWebhooksNow().then(r => say(r.ok ? "Webhook check skipped for this run — batches not yet sent read NOT CHECKED (UNKNOWN)" : `Skip webhooks: ${errText(r)}`), e => say(`Skip webhooks: ${e}`));
  const full = `${t}${chain ? ` · then the parts not loaded (${chain.dataset})` : ""}`;
  // 2026-12-18 (ops: "Progress bar can truncate all of texts — check / Log / Ctrl K"): the buttons sat BESIDE the text and
  // took its width. Now the text has the whole first row (head + sub, from the server's activityParts / checkParts when the
  // run or a check is what is shown); the bar and the buttons share the second row. "Details" opens every field in full.
  const parts = msg || active ? null : ck ? ck.parts : t === (status?.activity ? `${status.activity.line}${status.activity.action ? ` — ${status.activity.action}` : ""}` : null) ? status.activity.parts : null;
  const [open, setOpen] = useState(false);
  // 2026-12-18 (ops: "bottom log thing can be movable or minimize to small icon or hide — some element can be blocked"):
  // where the dock sits — centre · left · right — or minimized to a small icon. Kept per browser (localStorage).
  const [place, setPlaceS] = useState(() => { try { return localStorage.getItem("next-dock") || "center"; } catch { return "center"; } });
  const setPlace = p => { setPlaceS(p); try { localStorage.setItem("next-dock", p); } catch { /* private mode */ } };
  const [side, setSide] = useState(() => { try { return localStorage.getItem("next-dock-side") || "center"; } catch { return "center"; } });
  const move = () => { const n = { center: "right", right: "left", left: "center" }[place === "min" ? side : place] || "center";
    setSide(n); try { localStorage.setItem("next-dock-side", n); } catch { /* private mode */ } setPlace(n); };
  const head = parts ? parts.head : full;   // one line (2026-12-19 UX review); the sub line and every field are in Details
  const busy = !!(active || status?.running || status?.autoProbe?.running || ck?.state === "running");
  // 2026-12-19 UX review ("the bar covers content after the run is done"): 5 s after a run or check ends, the bar shrinks
  // to its icon by itself — never while something runs, never over a failure, and not again once a person opened it
  // (until the next run). Not saved: the person's own place (centre · left · right · minimized) is unchanged.
  const [auto, setAuto] = useState(false), [pinned, setPinned] = useState(false);
  useEffect(() => {
    if (busy || msg || bad) { setAuto(false); if (busy) setPinned(false); return; }
    if (pinned || place === "min") return;
    const id = setTimeout(() => setAuto(true), 5000); return () => clearTimeout(id);
  }, [busy, !!msg, bad, pinned, place]);
  if (place === "min" || auto) {
    // The icon still says what matters: running (moving ring + %), failed (red), done; the whole text on hover / to a reader.
    return html`<button class=${`dock-min${bad ? " bad" : ""}${busy ? " busy" : ""}${side === "left" ? " left" : ""}`} role="status" aria-live="polite"
      title=${`${parts ? [parts.head, parts.sub].filter(Boolean).join(" — ") : full} — click to open`} aria-label=${`Progress (minimized): ${head}. Open`}
      onClick=${() => { if (auto) { setAuto(false); setPinned(true); } else setPlace(side); }}>${busy ? (indet ? "…" : `${Math.round(pct)}%`) : bad ? "!" : "✓"}</button>`;
  }
  return html`<div class=${`dock${bad ? " bad" : ""}${place === "left" ? " left" : place === "right" ? " right" : ""}`} role="status" aria-live="polite">
    ${open && parts ? html`<div class="dock-more" role="dialog" aria-label="Progress details"><dl>${parts.rows.map(([k, v]) => html`<dt>${k}</dt><dd>${v}</dd>`)}</dl>
      ${chain ? html`<p>Then the parts not loaded (${chain.dataset}).</p>` : null}<button onClick=${() => setOpen(false)}>Close</button></div>` : null}
    <div class="dock-text" title=${parts ? [parts.head, parts.sub].filter(Boolean).join(" — ") : full}><b class="t">${head}</b></div>
    <div class="dock-row"><span class=${`prog${indet ? " indet" : ""}`}><i style=${`width:${pct}%`}></i></span>
    ${parts ? html`<button onClick=${() => setOpen(o => !o)} aria-expanded=${open}>${open ? "Hide" : "Details"}</button>` : null}
    ${status?.autoProbe?.running && !status?.running && canWrite(mode) ? html`<button onClick=${cancel} title="What is not checked stays NOT PROBED (UNKNOWN)">Stop checks</button>` : null}
    ${status?.running && canWrite(mode) ? html`<button onClick=${skip} title="Batches not yet sent read NOT CHECKED (UNKNOWN), never clean">Skip webhooks</button><button onClick=${cancel}>Cancel</button>` : null}
    <button onClick=${onLog}>Log</button>
    <button onClick=${onPal} title="Command palette (Ctrl K)">Ctrl K</button>
    <button class="dock-ico" onClick=${move} title=${`Move the bar (${{ center: "to the right", right: "to the left", left: "back to the centre" }[place] || "to the right"})`} aria-label="Move the progress bar">⇄</button>
    <button class="dock-ico" onClick=${() => { setOpen(false); setSide(place); setPlace("min"); }} title="Minimize to a small icon — the run goes on; click the icon to open it again" aria-label="Minimize the progress bar">–</button></div></div>`;
}

/**
 * Keyboard focus stays inside the open dialog (2026-12-19 UX review: Tab after Start went to the page behind the Run
 * dialog). ONE listener for every sheet / drawer / palette: Tab and Shift+Tab wrap inside the topmost aria-modal dialog.
 */
function trapFocus(e) {
  if (e.key !== "Tab") return;
  const dlgs = [...document.querySelectorAll('[role="dialog"][aria-modal="true"]')];
  const m = dlgs[dlgs.length - 1]; if (!m) return;
  const f = [...m.querySelectorAll('a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),summary,[tabindex]:not([tabindex="-1"])')]
    .filter(el => el.offsetParent !== null || el === document.activeElement);
  if (!f.length) return;
  const first = f[0], last = f[f.length - 1], inside = m.contains(document.activeElement);
  if (!inside || (e.shiftKey && document.activeElement === first)) { e.preventDefault(); (e.shiftKey ? last : first).focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
}

function App() {
  useEffect(() => { addEventListener("keydown", trapFocus); return () => removeEventListener("keydown", trapFocus); }, []);
  const route = useRoute();
  const [gloss, setGloss] = useState(false);
  const [status, setStatus] = useState(null), [mode, setMode] = useState(null), [adId, setAdId] = useState("");
  const [q, setQ] = useState(null), [qErr, setQErr] = useState(""), [ms, setMs] = useState(null);
  const [run, setRun] = useState(null), [hist, setHist] = useState(null), [histErr, setHistErr] = useState(""), [day, setDay] = useState("");
  const [sv, setSv] = useState(null), [msg, setMsg] = useState(""), [expected, setExpected] = useState({});
  // Minimized sends (2026-12-17): each followed to its end as a chip; a clean finish leaves by itself, a failure stays red.
  const [bg, setBg] = useState([]);
  const [esc, setEsc] = useState(null), [es, setEs] = useState(null), [runOpen, setRunOpen] = useState(""), [pal, setPal] = useState(false), [pasted, setPasted] = useState(null), [seed, setSeed] = useState(null), [mailSeed, setMailSeed] = useState(null);
  const [log, setLog] = useState([]), [logOpen, setLogOpen] = useState(false), [chain, setChain] = useState(null);
  const sayT = useRef(0), storeAsked = useRef(false);
  // Every message also goes to the Log (2026-12-17): the bottom bar shows two lines at most, the Log keeps all of it.
  const say = t => { setMsg(t); setLog(l => [...l.slice(-499), { t: clock(new Date(), true), text: String(t), cls: /^(Not sent|.*: HTTP|.*failed|.*refused)/i.test(String(t)) ? "warn" : "info" }]);
    clearTimeout(sayT.current); sayT.current = setTimeout(() => setMsg(""), 8000); };

  const loadQueue = () => getJson("/mcp/fix-queue").then(r => { if (r.ok) { setQ(r.body); setQErr(""); } else setQErr(`HTTP ${r.status}`); }).catch(e => setQErr(String(e)));
  const loadRun = () => getJson("/mcp/fix-queue/run").then(r => r.ok && setRun(r.body)).catch(() => {});
  // While a sheet follows its send, read the run every 2 s as well as on fq_update (a missed event never strands it).
  const following = [sv, ...bg].some(x => x?.phase && !sendProgress(x.sent, run)?.final);
  useEffect(() => { if (!following) return; const t = setInterval(loadRun, 2000); return () => clearInterval(t); }, [following]);
  const loadHist = d => getJson(`/mcp/fix-queue/history${d ? `?day=${encodeURIComponent(d)}` : ""}`)
    .then(r => { if (r.ok) { setHist(r.body); setHistErr(""); } else setHistErr(errText(r)); }).catch(e => setHistErr(String(e)));
  const pollStatus = () => getJson("/mcp/status").then(r => setStatus(r.body)).catch(() => {});
  const loadEsc =() => getJson("/mcp/fix-queue/escalations").then(r => setEsc(r.ok ? r.body : { candidates: [], recorded: [], recordReadable: false, note: errText(r) }), () => {});

  useEffect(() => {
    try { const t = localStorage.getItem("next-theme"); if (t) document.documentElement.dataset.theme = t; } catch { /* private mode */ }
    getJson("/hub/mode").then(r => setMode(r.body)).catch(() => {});
    pollStatus(); const t = setInterval(pollStatus, 15000);
    const k = e => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") { e.preventDefault(); setPal(p => !p); } };
    addEventListener("keydown", k);
    return () => { clearInterval(t); removeEventListener("keydown", k); };
  }, []);
  useEffect(() => {
    if (!status) return;
    loadQueue(); loadRun(); loadEsc();
    getJson("/mcp/merchants").then(r => setMs(r.body)).catch(() => setMs({ error: true }));
  }, [status?.loadedAt, status?.hasIndex, status?.running]);
  // A pull in progress: the bar follows it every 4 s (status only — the board reloads when it ends).
  const checking = status?.check?.state === "running";
  useEffect(() => {
    if (!status?.running && !checking) return;
    const t = setInterval(pollStatus, 4000);
    return () => clearInterval(t);
  }, [status?.running, checking]);
  useEffect(() => { loadHist(day); }, [day]);
  // The classic MCP tab's stream: the run log, and fq_update (a probe / DONE check / send finished) reloads the board.
  useEvents(["mcp"], d => {
    if (d.type === "log") setLog(l => [...l.slice(-499), { t: clock(new Date(), true), text: String(d.text ?? ""), cls: d.cls || "info" }]);
    // Done today reloads too (2026-12-17: a quick move finished between polls and Done stayed stale until a reload).
    // …and the dock: a check that just ended shows its answer there (2026-12-18).
    else if (d.type === "fq_update") { loadQueue(); loadRun(); loadEsc(); loadHist(day); pollStatus(); }
    // A re-read of a card's merchants ended (2026-12-17): what changed, in one line; the details are in the Log.
    else if (d.type === "reread_done") {
      const n = Array.isArray(d.notes) ? d.notes : [];
      const js = n.filter(x => /→/.test(x.js)).length, st = n.filter(x => /state changed/.test(x.list)).length;
      say(`Re-read ${n.length} merchant(s): ${js} JS flag(s) changed · ${st} state(s) changed (run a pull to re-scope) — details in the Log`);
    }
    // The storefront checks an index run starts by itself (2026-12-17) — the dock names the one running.
    else if (d.type === "auto_probe") setStatus(st => st ? { ...st, autoProbe: { running: d.running, step: d.step, done: d.done ?? [] } } : st);
    // "Check stores, then register": when the check THIS page started ends, the review of the stores found UP opens.
    else if (d.type === "store_check_done" && storeAsked.current) {
      storeAsked.current = false;
      getJson("/mcp/fix-queue").then(r => {
        if (!r.ok) { say(`Store check done — the queue could not be read (UNKNOWN): HTTP ${r.status}`); return; }
        setQ(r.body);
        const plan = planFor("store", r.body, run);
        if (plan?.ids.length) review("store", plan);
        else say("Store check done — no store was UP, so nothing to register. Those merchants are under Needs a person.");
      }).catch(e => say(`Store check done — the queue could not be read (UNKNOWN): ${e}`));
    }
  });
  // "Then run the parts not loaded": when a part's pull + index run ends, start the next part NOT LOADED (never an
  // incomplete one again — a failing part would loop). Cancel clears the chain.
  const wasRunning = useRef(false);
  useEffect(() => {
    const now = !!status?.running, ended = wasRunning.current && !now;
    wasRunning.current = now;
    if (!ended || !chain) return;
    getJson("/mcp/parts").then(async r => {
      const st = r.body, k = st?.dataset === chain.dataset && st?.parts === chain.parts ? st.notLoaded?.[0] : null;
      if (k == null) { setChain(null); say(`Split pull: no part of ${chain.dataset} left to load`); return; }
      const p = await startPull({ dataset: chain.dataset, checkWebhooks: chain.hooks, parts: chain.parts, part: k }).catch(e => ({ ok: false, status: 0, body: { error: String(e) } }));
      if (!p.ok) { setChain(null); say(`Split pull stopped — part ${k} not started: ${errText(p)}`); } else { say(`Split pull: part ${k} of ${chain.parts} started`); pollStatus(); }
    }, () => { setChain(null); say("Split pull stopped — the parts could not be read (UNKNOWN)"); });
  }, [status?.running]);
  // Work in flight is polled every 4 s; when it settles the queue is rebuilt (sent rows leave their card)
  // and today's history re-read.
  const busy = !!run && (run.run?.running || run.run?.verifying || (run.moves ?? []).some(m => m.running || m.verifying)
    || (run.preJobs ?? []).some(j => /ing$/.test(j.phase)) || !!run.rfm?.running);
  const wasBusy = useRef(false);
  useEffect(() => {
    if (wasBusy.current && !busy) { loadQueue(); loadHist(day); }
    wasBusy.current = busy;
    if (!busy) return;
    const t = setInterval(loadRun, 4000);
    return () => clearInterval(t);
  }, [busy]);

  // Step 1 — the server's review of this card (issue · evidence · request) and its one-time token.
  const review = async (cardId, plan = planFor(cardId, q, run)) => {
    if (!plan || (!plan.ids.length && !["pre_submit", "mf_run"].includes(plan.kind))) { say("Nothing on this card can be sent right now."); return; }
    const r = await openReview(plan, plan.ids).catch(e => ({ ok: false, status: 0, body: { error: String(e) } }));
    if (!r.ok) { say(`Review: ${errText(r)}`); return; }
    if (r.body.refused?.length) say(`${r.body.refused.length} not offered — ${r.body.refused.slice(0, 3).map(x => `${x.adId}: ${x.why}`).join(" · ")}${r.body.refused.length > 3 ? " …" : ""}`);
    // A send still being followed is minimized, never dropped — so more work can be added while it runs (2026-12-17).
    if (sv?.phase && sv.phase !== "sending" && !sv.sent?.error) setBg(b => [...b.filter(x => x.token !== sv.token), sv]);
    setSv({ plan, token: r.body.token, items: r.body.items ?? [], expiresAt: r.body.expiresAt });
  };
  const minimize = () => { if (sv?.phase) setBg(b => [...b.filter(x => x.token !== sv.token), sv]); setSv(null); };
  const restore = it => { setBg(b => [...b.filter(x => x.token !== it.token), ...(sv?.phase && sv.phase !== "sending" ? [sv] : [])]); setSv(it); };
  // Auto-close on a CLEAN finish (open sheet or chip), with one line; anything else stays for a person.
  useEffect(() => {
    const done = x => x?.phase === "follow" && finishOf(sendProgress(x.sent, run), x.sent?.kind) === "clean";
    if (done(sv)) { say(`Finished: ${finishLine(sv.plan.label, sendProgress(sv.sent, run))}`); setSv(null); }
    const fin = bg.filter(done);
    if (fin.length) { say(`Finished: ${fin.map(x => finishLine(x.plan.label, sendProgress(x.sent, run))).join(" · ")}`); setBg(b => b.filter(x => !fin.includes(x))); }
  }, [run]);
  // Step 2 — the held confirm: the classic route, the token, the ticked merchants. The server re-reads and re-decides.
  const confirm = async (ids, opts) => {
    const cur = sv;
    const at = new Date().toISOString();
    setSv({ ...cur, phase: "sending", sent: { kind: cur.plan.kind, at } });
    const r = await sendReviewed(cur.plan, cur.token, ids, opts).catch(e => ({ ok: false, status: 0, body: { error: String(e) } }));
    if (!r.ok) { setSv({ ...cur, phase: "follow", sent: { kind: cur.plan.kind, at, error: errText(r) }, prev: cur }); return; }
    setSv({ ...cur, phase: "follow", sent: { kind: cur.plan.kind, at, jobId: r.body?.id, moveId: r.body?.id } });
    if (cur.plan.kind === "walk" || cur.plan.kind === "readiness") setExpected({ run: ids.length });
    say(r.body?.queued
      ? `${cur.plan.label}: queued (#${r.body.position}) for ${ids.length || 1} — it starts by itself when the current send / re-check ends, and each merchant is re-read then`
      : `${cur.plan.label}: started for ${ids.length || 1} — each is re-read before it is sent`);
    loadRun(); setTimeout(loadRun, 1500);
  };
  // Read-only follow-ups (POST routes that write nothing to the portal), and the pre-onboarding second approval.
  const act = async (what, a) => {
    if (what === "pre_submit") return review(null, preSubmitPlan(a.job));
    if (what === "auto_start" || what === "auto_skip") {
      const r = await (what === "auto_start" ? autoSendStart() : autoSendSkip()).catch(e => ({ ok: false, status: 0, body: { error: String(e) } }));
      say(r.ok ? (what === "auto_start" ? `Sending ${r.body.items ?? ""} quick step(s) — each re-read first` : "Automatic send skipped for this run") : `Quick steps: ${errText(r)}`);
      loadRun(); return;
    }
    if (what === "store_check") {
      const r = await storeCheck(a).catch(e => ({ ok: false, status: 0, body: { error: String(e) } }));
      if (!r.ok) { say(`Store check: ${errText(r)}`); return; }
      storeAsked.current = true;
      say(`Opening ${a.length} storefront${a.length === 1 ? "" : "s"} (read only) — the review opens when the check is done`);
      return;
    }
    const r = await (what === "recheck_run" ? recheckRun() : what === "recheck_chains" ? recheckChains() : what === "stop_chains" ? stopChains() : what === "cancel_sends" ? cancelSends(a.id)
      : what === "recheck_move" ? recheckMove(a.id) : what === "pre_results" ? refreshPre(a.id)
      : what === "rfm_preview" ? previewRfm(a) : Promise.resolve({ ok: false, status: 0, body: { error: "unknown action" } })).catch(e => ({ ok: false, status: 0, body: { error: String(e) } }));
    say(r.ok ? (what === "rfm_preview" ? `Previewing ${a.length} — nothing is emailed` : what === "cancel_sends" ? `Cancelled — ${r.body?.dropped ?? 0} queued dropped${r.body?.stopping ? "; the running send stops before its next merchant" : ""}` : what === "stop_chains" ? "Stopping the chains…" : "Re-checking…") : `${what.replace(/_/g, " ")}: ${errText(r)}`);
    loadRun(); setTimeout(loadRun, 1500);
  };

  // One owner group at a time: the sheet stays open for the next group, and the record reloads under it.
  const record = async (keys, owners) => {
    const r = await recordEscalations(keys, owners).catch(e => ({ ok: false, status: 0, body: { error: String(e) } }));
    say(r.ok ? `${r.body.recorded?.length ?? 0} escalation(s) recorded${r.body.skipped?.length ? ` · ${r.body.skipped.length} already OPEN` : ""}. Nothing was emailed.` : `Not recorded — ${errText(r)}`);
    loadEsc();
  };
  const onPaste = ids => { setPasted(ids); location.hash = "#/merchants"; };
  const onCheck = ids => { setSeed(ids); location.hash = "#/tools/check"; };
  const onMail = (stream, ids) => { setMailSeed({ stream, ids, at: Date.now() }); location.hash = "#/tools/mail"; };

  // Today counts only TODAY's writes, whatever day History is showing.
  const todays = hist?.day === localDay() ? hist : null;
  const view = route.startsWith("#/merchants") ? "merchants" : route.startsWith("#/history") ? "history" : route.startsWith("#/settings") ? "settings" : route.startsWith("#/tools") ? "tools" : route.startsWith("#/report") ? "report" : route.startsWith("#/overview") ? "overview" : route.startsWith("#/details") ? "details" : "today";
  const tool = route.startsWith("#/tools/") ? route.slice(8) : "check";
  return html`
    <${Header} route=${route} status=${status} mode=${mode} onRun=${() => setRunOpen("pull")} onPal=${() => setPal(true)} />
    ${mode?.shared ? (mode.shared.ok
      ? html`<div class="sharedb" role="note">👥 Shared team folder — you are <b>${mode.shared.operator}</b>. Your sends are recorded in your own files; everyone's "already sent" records and the daily send limit are read together.${(mode.shared.locks ?? []).length ? html` · In use: ${mode.shared.locks.map(l => `${l.label} — ${l.mine ? "you" : l.holder}`).join(" · ")}` : ""}</div>`
      : html`<div class="sharedb bad" role="alert">⚠ Shared team folder not usable — ${mode.shared.why}. Sends are OFF until it is fixed (hub.env).</div>`) : null}
    ${mode?.shared?.conflicts?.length ? html`<div class="sharedb bad" role="alert">⚠ OneDrive could not merge ${mode.shared.conflicts.length} file(s) and kept a conflict copy — they are NOT read. Ask the team who changed them, then remove the copy: ${mode.shared.conflicts.join(" · ")}</div>` : null}
    ${mode?.demo ? html`<div class="demob" role="note">🧪 SAMPLE DATA — this hub runs on a made-up portal (HUB_DEMO=1). Pulls, checks and fixes all work, but every merchant and number is invented, and nothing reaches MerchantPortal or Analytics.</div>` : null}
    ${view === "today" ? html`<${Hero} status=${status} q=${q} ms=${ms} hist=${todays} mode=${mode} onGloss=${() => setGloss(true)} />` : null}
    <main>${view === "merchants" ? html`<${Merchants} ms=${ms} open=${setAdId} pasted=${pasted} clearPasted=${() => setPasted(null)} onCheck=${onCheck} say=${say} />`
      : view === "tools" ? html`<${Tools} tool=${tool} setTool=${id => { location.hash = `#/tools/${id}`; }} seed=${seed} mailSeed=${mailSeed} getJson=${getJson} q=${q} run=${run} mode=${mode}
          say=${say} review=${review} act=${act} open=${setAdId} Hold=${Hold} chromeReady=${chromeReady} />`
      : view === "overview" ? html`<${Overview} getJson=${getJson} status=${status} open=${setAdId} />`
      : view === "details" ? html`<${Details} getJson=${getJson} status=${status} open=${setAdId} />`
      : view === "settings" ? html`<${Settings} getJson=${getJson} mode=${mode} say=${say} Hold=${Hold} />`
      : view === "report" ? html`<${Report} getJson=${getJson} status=${status} mode=${mode} say=${say} />`
      : view === "history" ? html`<${History} q=${q} ms=${ms} hist=${hist} histErr=${histErr} day=${day} setDay=${setDay} esc=${esc} mode=${mode} say=${say} />`
      : html`<${Today} status=${status} q=${q} err=${qErr} mode=${mode} open=${setAdId} run=${run} hist=${todays} histErr=${histErr} expected=${expected} review=${review} act=${act}
          esc=${esc} onEsc=${(title, ids) => { setEs({ title, ids }); loadEsc(); }} onRun=${setRunOpen} onMail=${onMail} say=${say} />
        <details class="triage-more"><summary>Daily triage — new · carried over · resolved since the last run-day</summary>
          <${Triage} getJson=${getJson} status=${status} mode=${mode} open=${setAdId} say=${say} /></details>`}</main>
    <${Dock} status=${status} ms=${ms} msg=${msg} run=${run} mode=${mode} onPal=${() => setPal(true)} say=${say} onLog=${() => setLogOpen(o => !o)}
      chain=${chain} onCancelChain=${() => setChain(null)} />
    ${logOpen ? html`<${LogPanel} log=${log} close=${() => setLogOpen(false)} />` : null}
    ${adId ? html`<${Drawer} adId=${adId} close=${() => setAdId("")} onCheck=${onCheck} />` : null}
    ${gloss ? html`<${Glossary} close=${() => setGloss(false)} />` : null}
    ${bg.length ? html`<div class="tray" role="status" aria-label="Sends in the background">${bg.map(x => { const p = sendProgress(x.sent, run), f = finishOf(p, x.sent?.kind);
      return html`<button class=${`sendchip ${f}`} key=${x.token} onClick=${() => restore(x)} title=${`Open — ${x.plan.label}: ${p?.headline ?? ""}`}>${f === "attention" ? "⚠ " : f === "running" ? "⏳ " : f === "clean" ? "✓ " : "• "}${x.plan.label} · ${p?.rows?.length ?? 0}${p?.final ? "" : "…"}</button>`; })}</div>` : null}
    ${sv?.phase ? html`<${Progress} key=${`p-${sv.token}`} sv=${sv} run=${run} back=${sv.prev ? () => setSv(sv.prev) : null} close=${() => setSv(null)} minimize=${minimize} />` : null}
    ${sv && !sv.phase ? html`<${Sheet} key=${sv.token} sv=${sv} close=${() => setSv(null)} confirm=${confirm} reReview=${p => { setSv(null); review(p.cardId, p); }} />` : null}
    ${es ? html`<${EscSheet} es=${es} esc=${esc} close=${() => setEs(null)} record=${record} />` : null}
    ${runOpen ? html`<${RunModal} status=${status} initial=${runOpen} close=${() => setRunOpen("")} say=${say} onChain=${setChain} />` : null}
    ${pal ? html`<${Palette} q=${q} ms=${ms} mode=${mode} close=${() => setPal(false)} open=${setAdId} review=${review} onRun=${setRunOpen} onPaste=${onPaste} onCheck=${onCheck} onGloss=${() => setGloss(true)} />` : null}`;
}

const root = document.getElementById("app");
root.textContent = "";   // Preact 11 appends; drop the "Loading…" placeholder first
render(html`<${App} />`, root);
