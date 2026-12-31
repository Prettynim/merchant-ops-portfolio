// Redesign Phase 3b (docs/redesign/SPEC.md §4) — the Tools view: a grid of 8 tool cards, the picked one's panel below.
// Each panel reuses the classic tab's routes and SSE namespace unchanged — only the markup moves. This file sends
// nothing itself: every POST is in writes.mjs; it READS through the getJson it is given and listens to /events.
import { h } from "preact";
import { useState, useEffect, useRef } from "preact/hooks";
import htm from "htm";
import { checkGrid, whView, coverageCsv, smPriorityView, SM_TIER } from "/next/board.mjs";
import { scLookup, scCancel, smLookup, smCancel, smGroup, SM_GROUPS, whCheck, whRegister, planFor, mfRun, mfCancel, MF_CAP, dsLive, dsUpload, dsRun, dsCancel, rfmPreviewList, rfmStop, emLive, emAuto, emMark, emUnmark, acScan, trSaveSites, trResolve, trRun, trStop,
  ssRun, ssManual, ssReset, csvUpload, csvRunAll, csvStop, skipAdd, skipRemove, skipImport, mfRealPlan, rfmListPlan } from "/next/writes.mjs";
import { OUTCOME, upsert, csvRun, countsOf, pendingOf as ssPendingOf, summaryOf, summaryText, parseSkipPaste, skipCsv } from "/next/shots.mjs";
import { TCS, emptyRun, trApply, shotOf } from "/next/testrun.mjs";
import { clock } from "/next/fmt.mjs";
import { parseIds, pendingOf, wavesOf, urlOf, fileError } from "/next/emails.mjs";

const html = htm.bind(h);
const num = n => (typeof n === "number" ? n.toLocaleString() : n);
const errText = r => r.body?.error || `HTTP ${r.status}`;
const idsOf = t => [...new Set(String(t ?? "").split(/[\s,;]+/).map(s => s.trim()).filter(Boolean))];
const fail = e => ({ ok: false, status: 0, body: { error: String(e) } });
const copy = (ids, say) => navigator.clipboard?.writeText(ids.join("\n")).then(() => say(`${ids.length} adID(s) copied`), () => say("Copy refused by the browser"));
const download = (name, text, type = "text/plain") => {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};
const today = () => new Date().toISOString().slice(0, 10);

export const TOOLS = [
  { id: "check", rw: "read", t: "Check a list of merchants", d: "Paste adIDs, domains or Analytics IDs. Get state, JS, and every onboarding step as a grid.", was: "Status & JS · Step Matrix" },
  { id: "hooks", rw: "sends", t: "Webhooks for a list", d: "Check a pasted list, register only the missing ones, then re-check.", was: "Merchant Fixer › Webhooks" },
  { id: "audit", rw: "read", t: "Audit a segment", d: "Pick a population and see what the guardrail would fire and what it holds.", was: "Merchant Fixer" },
  { id: "mail", rw: "sends", t: "Merchant emails", d: "Final, Script and Script · MCP Shipped emails in waves of 250, with a sent ledger.", was: "Email Tools" },
  { id: "rfm", rw: "sends", t: "Off-waitlist email", d: "Ready for Merchant → Analytics, one merchant at a time, preview first.", was: "Ready for Merchant" },
  { id: "pre", rw: "sends", t: "Pre-onboarding check", d: "Upload the list, then submit the job — two approvals. Results per merchant.", was: "Fix Queue ③" },
  { id: "cov", rw: "read", t: "Coverage", d: "Is every issue in the export in a lane? Lists the ones that are not.", was: "Fix Queue ⑦ · Overview" },
  { id: "test", rw: "read", t: "Storefront testing", d: "Screenshot, Test Runner (TC1–TC6, S1–S6) and Accessibility scans.", was: "Testing Tools" },
];

/** One shared /events stream; each panel listens to its own namespaces (the classic hub's rule). */
let es = null; const subs = new Set();
export function useEvents(nss, fn) {
  const ref = useRef(fn); ref.current = fn;
  useEffect(() => {
    if (!es && typeof EventSource !== "undefined") {
      es = new EventSource("/events");
      es.onmessage = e => { let d; try { d = JSON.parse(e.data); } catch { return; } if (d?.ns) subs.forEach(s => s(d)); };
    }
    const s = d => nss.includes(d.ns) && ref.current(d);
    subs.add(s);
    return () => subs.delete(s);
  }, []);
}

const CELL = { Success: "", "Success (N/A)": "", Failed: "f", MISSING: "m", "(no status)": "m", Skipped: "x", "n/a (Shopify only)": "x" };
const short = s => s.replace(/ (Configuration|Creation|Registration|Ingestion|Update|Pipeline|Completion)$/, "");
const jsText = v => /^true$/i.test(v) ? "JS on" : /^false$/i.test(v) ? "JS OFF" : "JS UNKNOWN";

/** Check a list = Status & JS, then Step Matrix on the adIDs it resolved (both read only). */
function CheckList({ seed, say, open }) {
  const [text, setText] = useState(seed?.join("\n") ?? "");
  const [sc, setSc] = useState([]), [sm, setSm] = useState([]), [phase, setP] = useState(""), [note, setNote] = useState(""), [prog, setProg] = useState("");
  // The classic 🔦 Status & JS ticks: Analytics Project ID fallback · Fetch readiness (safety / enrichment). Both on by default.
  const [useClarity, setClarity] = useState(true), [readiness, setReadiness] = useState(true), [readRan, setReadRan] = useState(true);
  const [group, setGroup] = useState("mcp");
  // Who sends each step (the server's step-priority.ts) and the priority filter (2026-12-18).
  const [prio, setPrio] = useState(null), [tier, setTier] = useState("");
  // The SSE handler reads the phase from the ref: events can land before the next render.
  const st = useRef({ sc: [], phase: "" });
  const setPhase = p => { st.current.phase = p; setP(p); };
  const startSm = async rows => {
    const ids = [...new Set(rows.filter(r => r.adID).map(r => r.adID))];
    if (!ids.length) { setPhase("done"); setNote("Nothing resolved — no step table to read."); return; }
    setPhase("sm");
    const r = await smLookup(ids).catch(fail);
    if (r.ok && r.body?.priority) setPrio(r.body.priority);
    if (!r.ok) { setPhase("done"); setNote(`Steps not read — ${errText(r)} (every step column is UNKNOWN)`); }
  };
  useEvents(["sc", "sm"], d => {
    if (d.ns === "sc") {
      if (d.type === "row") { st.current.sc = [...st.current.sc, d.row]; setSc(st.current.sc); setProg(`State & JS ${d.index} / ${d.total}`); }
      else if (d.type === "done" && st.current.phase === "sc") { setNote(d.summary?.cancelled ? "Cancelled." : ""); d.summary?.cancelled ? setPhase("done") : startSm(st.current.sc); }
      else if (d.type === "error" && d.fatal) { setPhase("done"); setNote(d.message); }
    } else {
      // A group load has no State & JS rows: each step row brings its own (state + platform, nothing else claimed).
      if (d.type === "row") { setSm(x => [...x, d.row]); setProg(`Steps ${d.index} / ${d.total}`);
        if (st.current.phase === "smgroup") setSc(x => [...x, { input: d.row.adID, adID: d.row.adID, status: d.row.state, platform: d.row.platform, group: true }]); }
      else if (d.type === "done" && (st.current.phase === "sm" || st.current.phase === "smgroup")) {
        if (d.priority) setPrio(d.priority);
        if (st.current.phase === "smgroup" && d.summary?.group) setNote(`${num(d.summary.read)} read · ${num(d.summary.pasted)} listed (a missing step, merchant-side blocked, or not read) · ${num(d.summary.hiddenComplete)} complete — not listed.`);
        setPhase("done"); setProg(""); }
      else if (d.type === "log" && st.current.phase === "smgroup") setProg(String(d.text).slice(0, 140));
      else if (d.type === "error") { setPhase("done"); setNote(d.message); }
    }
  });
  useEffect(() => { if (seed?.length) { setText(seed.join("\n")); } }, [seed]);
  const go = async () => {
    const ids = idsOf(text);
    if (!ids.length) { setNote("Paste at least one adID, domain or Analytics project ID."); return; }
    st.current.sc = []; setSc([]); setSm([]); setNote(""); setProg("Starting…"); setPhase("sc"); setReadRan(readiness);
    const r = await scLookup(ids, { useClarity, readiness }).catch(fail);
    if (!r.ok) { setPhase("done"); setProg(""); setNote(`Not started — ${errText(r)}${r.status === 409 ? " — press Cancel, then retry" : ""}`); }
  };
  const loadGroup = async () => {
    st.current.sc = []; setSc([]); setSm([]); setNote(""); setProg("Pulling the list…"); setPhase("smgroup");
    const r = await smGroup(group).catch(fail);
    if (r.ok && r.body?.priority) setPrio(r.body.priority);
    if (!r.ok) { setPhase("done"); setProg(""); setNote(`Not started — ${errText(r)}`); }
  };
  const cancel = async () => { await (phase === "sm" || phase === "smgroup" ? smCancel() : scCancel()).catch(() => {}); setPhase("done"); setProg(""); setNote("Cancelled — what was read is shown; the rest is UNKNOWN."); };
  const g0 = checkGrid(sc, sm);
  const pv = smPriorityView(g0.rows, prio, tier);
  const g = { ...g0, rows: pv.rows };
  const busy = phase === "sc" || phase === "sm" || phase === "smgroup";
  const n = idsOf(text).length;
  return html`
    <textarea aria-label="Merchants to check" placeholder="adIDs, domains or Analytics project IDs — one per line, or comma separated" value=${text} onInput=${e => setText(e.target.value)}></textarea>
    <div class="row">
      <button class="btn p" disabled=${busy || !n} onClick=${go}>Check${n ? ` ${num(n)}` : ""}</button>
      ${busy ? html`<button class="btn" onClick=${cancel}>Cancel</button>` : null}
      <a class="btn" href="/sc/export">Export state & JS</a><a class="btn" href="/sm/export">Export steps</a>
      <button class="btn" disabled=${!g.rows.length} onClick=${() => copy(g.rows.filter(r => r.adID).map(r => r.adID), say)}>Copy adIDs</button>
      <span class="sample">${prog || "Read only — nothing is sent"}</span>
    </div>
    <div class="row" style="gap:10px">
      <span class="sample">Or load a whole group — only merchants with a missing step are listed:</span>
      <select aria-label="Group to load" value=${group} disabled=${busy} onChange=${e => setGroup(e.target.value)}>${SM_GROUPS.map(([k, l]) => html`<option value=${k}>${l}</option>`)}</select>
      <button class="btn" disabled=${busy} onClick=${loadGroup}>Load group</button>
    </div>
    <div class="row" style="gap:16px">
      <label class="sample"><input type="checkbox" checked=${useClarity} disabled=${busy} onChange=${e => setClarity(e.target.checked)} /> Analytics Project ID fallback</label>
      <label class="sample"><input type="checkbox" checked=${readiness} disabled=${busy} onChange=${e => setReadiness(e.target.checked)} /> Fetch readiness (safety / enrichment)${readiness ? "" : " — off: safety reads UNKNOWN, not Not Run"}</label>
    </div>
    ${note ? html`<div class="verdict unk">${note}</div>` : null}
    ${prio && g0.rows.length ? html`<div class="row" style="gap:10px">
      <span class="sample">Merchants missing a step that is — <b>Auto</b> ${num(pv.counts.auto)} · <b>Review</b> ${num(pv.counts.review)} · <b>By hand</b> ${num(pv.counts.by_hand)}.
        ${prio.autoSend === "on" ? "Auto steps go by themselves after the index run (P1–P3)." : "Automatic send is OFF — Auto steps wait on Today's Quick steps card."} Unread rows are UNKNOWN, never counted.</span>
      <select aria-label="Filter by step priority" value=${tier} onChange=${e => setTier(e.target.value)}>
        <option value="">Every merchant</option>${Object.entries(SM_TIER).map(([k, l]) => html`<option value=${k}>Missing a ${l} step</option>`)}</select></div>` : null}
    ${g.rows.length ? html`<div class="scroll"><table class="grid"><thead>
      ${prio ? html`<tr class="prio"><th>Who sends it</th>${g.steps.map(s => { const p = prio.steps.find(x => x.label === s); return html`<th title=${p?.why ?? "UNKNOWN"} class=${`t-${p?.tier ?? "u"}`}>${p ? SM_TIER[p.tier] : "?"}</th>`; })}</tr>` : null}
      <tr><th>Merchant</th>${g.steps.map(s => html`<th title=${s}>${short(s)}</th>`)}</tr></thead>
      <tbody>${g.rows.map(r => html`<tr key=${r.input} onClick=${() => r.adID && open(r.adID)}>
        <td><b>${r.adID || r.input}</b><small>${r.group ? `${r.status || "state UNKNOWN"} · ${r.platform || ""}` : !r.adID ? `Not found in MerchantPortal — ${r.match}` : `${r.status || "state UNKNOWN"} · ${jsText(r.jsEnabled)}${r.safety ? ` · ${r.safety}` : !readRan ? " · safety UNKNOWN (readiness not fetched)" : " · safety Not Run"}${r.input !== r.adID ? ` · from ${r.input} (${r.match})` : ""}`}
          ${r.sm?.clientBlocked ? html`<br/>⛔ merchant-side: ${r.sm.blocker}` : r.adID && r.sm && !r.sm.found ? html`<br/>steps UNKNOWN — ${r.sm.note || "payload unread"}` : null}</small></td>
        ${g.steps.map(s => { const v = r.sm?.cells?.[s]; return html`<td class="c" title=${`${s}\n${v || "UNKNOWN — not read"}`}><i class=${v ? CELL[v] ?? "u" : "u"}></i></td>`; })}
      </tr>`)}</tbody></table></div>
      <div class="legend"><span style="color:var(--ok)">■ Done</span><span style="color:var(--bad)">■ Failed</span><span style="color:var(--warn)">■ Missing</span><span>▨ UNKNOWN</span><span>□ Skipped / N/A</span></div>` : null}`;
}

/** Webhooks for a pasted list. Register is a portal write: shown first (the missing ones), then held to confirm. */
function Webhooks({ say, w, Hold }) {
  const [text, setText] = useState(""), [d, setD] = useState(null), [busy, setBusy] = useState(""), [sheet, setSheet] = useState(false);
  const v = whView(d);
  const run = async write => {
    setSheet(false);
    const ids = write ? v.missing : idsOf(text);
    if (!ids.length) { say(write ? "Nothing is missing at the last check." : "Paste at least one adID."); return; }
    setBusy(write ? "Re-checking, registering the missing ones, then verifying…" : "Checking…");
    const r = await (write ? whRegister(ids) : whCheck(ids)).catch(fail);
    setBusy("");
    if (!r.ok) { say(`Webhooks: ${errText(r)}`); return; }
    setD(r.body);
  };
  const c = v.counts;
  const col = { registered: "var(--ok)", missing: "var(--warn)", unknown: "var(--unk)", na: "var(--mute)" };
  return html`
    <textarea aria-label="Merchants" placeholder="Paste adIDs — one per line, or comma separated. URLs are fine." value=${text} onInput=${e => setText(e.target.value)}></textarea>
    <div class="row">
      <button class="btn p" disabled=${!!busy} onClick=${() => run(false)}>Check</button>
      ${w ? html`<button class="btn wr" disabled=${!!busy || !v.missing.length} onClick=${() => setSheet(true)}>Register ${v.missing.length} missing</button>` : null}
      <button class="btn" disabled=${!v.missing.length} onClick=${() => copy(v.missing, say)}>Copy missing</button>
      <a class="btn" href="/mf/webhooks/export">Export</a>
      <span class="sample">${busy || "Shopify only (others are N/A). UNKNOWN is never registered."}</span>
    </div>
    ${c ? html`<div class="res" style="padding:10px 12px;background:var(--surf2);border-radius:10px">${num(v.rows.length)} checked${d.duplicates ? ` (${d.duplicates} duplicate dropped)` : ""} · ${c.registered} registered · ${c.missing} missing · ${c.unknown} UNKNOWN · ${c.na} N/A
      ${d.wrote ? ` · register OK ${v.rows.filter(x => x.register?.ok).length}/${v.rows.filter(x => x.register).length} · registered after re-check ${v.rows.filter(x => x.after === "registered").length}${d.throttled ? " · stopped on a 429" : ""}` : ""}</div>
      <div class="scroll" style="margin-top:10px"><table><thead><tr><th>Merchant</th><th>Webhooks</th><th>Detail</th><th>Register</th><th>Last registered</th></tr></thead>
        <tbody>${v.rows.map(x => html`<tr key=${x.adID}><td class="mono">${x.adID}</td><td><b style=${`color:${col[x.verdict]}`}>${x.verdict === "unknown" ? "UNKNOWN" : x.verdict}</b></td><td>${x.detail}</td>
          <td>${x.register ? `${x.register.detail}${x.after ? ` → ${x.after}` : ""}` : ""}</td><td>${x.lastRegistered ? x.lastRegistered.slice(0, 16).replace("T", " ") : "no record"}</td></tr>`)}</tbody></table></div>` : null}
    ${sheet ? html`<div class="scrim" onClick=${() => setSheet(false)}></div>
      <div class="sheet" role="dialog" aria-modal="true" aria-label="Register webhooks">
        <button class="x" onClick=${() => setSheet(false)} aria-label="Close">×</button>
        <h2>Register webhooks — ${v.missing.length} merchant${v.missing.length === 1 ? "" : "s"}</h2>
        <p style="color:var(--ink2);margin:8px 0 0">MISSING at your last check. Each is re-read right before the write: one that reads registered, N/A or UNKNOWN now is not written; one whose Onboarding tab says "No configurations found" is held. A 429 stops the run. Then each is re-checked.</p>
        <div class="rv">${v.rows.filter(x => x.verdict === "missing").map(x => html`<div class="rr solo" key=${x.adID}><span><b>${x.adID}</b><small>${x.detail}</small></span></div>`)}</div>
        <div class="will"><h3>What will happen</h3><pre>POST /mf/webhooks/register  { ids: ${v.missing.length} adID(s) }  →  POST /portal-api/merchants/webhooks { operation: "register", webhookType: "All" } per MISSING merchant</pre></div>
        <div class="sheetact"><small>A live write to the portal</small><button class="btn" onClick=${() => setSheet(false)}>Not now</button>
          <${Hold} label=${`Hold to register ${v.missing.length}`} disabled=${!v.missing.length} onDone=${() => run(true)} /></div>
      </div>` : null}`;
}

/** Coverage (Fix Queue ⑦): every export issue in a lane, or named. Read only. */
function Coverage({ getJson, say }) {
  const [d, setD] = useState(null), [busy, setBusy] = useState(false);
  const check = async () => { setBusy(true); const r = await getJson("/mcp/fix-queue/coverage").catch(fail); setBusy(false); setD(r.ok ? r.body : { error: errText(r) }); };
  useEffect(() => { check(); }, []);
  const ok = d && !d.error && d.loaded && d.indexed;
  const tbl = (head, rows) => html`<div class="scroll" style="margin-top:8px"><table><thead><tr>${head.map(x => html`<th>${x}</th>`)}</tr></thead><tbody>${rows}</tbody></table></div>`;
  return html`
    <div class="row"><button class="btn p" disabled=${busy} onClick=${check}>${busy ? "Checking…" : "Check coverage"}</button>
      <button class="btn" disabled=${!ok} onClick=${() => { download(`${today()}_Fix-Queue-Coverage.csv`, coverageCsv(d), "text/csv"); say("Coverage exported"); }}>Export</button>
      <button class="btn" disabled=${!ok || !d.uncovered.length} onClick=${() => copy(d.uncovered.map(r => r.adID), say)}>Copy UNCOVERED adIDs</button></div>
    ${!d ? html`<p class="sample">Reading…</p>` : d.error ? html`<div class="verdict unk">Could not check — ${d.error} (UNKNOWN)</div>`
      : !ok ? html`<div class="verdict unk">UNKNOWN — ${d.note}</div>`
      : html`<div class="res" style="padding:10px 12px;background:var(--surf2);border-radius:10px">${num(d.merchantsWithIssue)} with an issue · ${num(d.covered)} in a lane · <b>${num(d.uncovered.length)} UNCOVERED</b> · ${num(d.investigating.length)} investigating · ${num(d.unread)} unread (UNKNOWN) · ${num(d.byDesign ?? 0)} by design (not issues)</div>
        ${tbl(["Category", "Merchants", "In a lane", "Investigating", "UNCOVERED"], Object.entries(d.byCategory).map(([c, b]) => html`<tr><td>${c}</td><td>${b.merchants}</td><td>${b.covered}</td><td>${b.investigating}</td><td style=${b.uncovered ? "color:var(--bad);font-weight:700" : ""}>${b.uncovered}</td></tr>`))}
        ${d.uncoveredBySignature?.length ? tbl(["UNCOVERED — issue", "Merchants"], d.uncoveredBySignature.slice(0, 30).map(x => html`<tr><td>${x.issue}</td><td>${x.merchants}</td></tr>`)) : html`<div class="verdict ok" style="margin-top:8px">No uncovered issue.</div>`}
        ${d.byDesignSplit?.length ? tbl(["BY DESIGN — counted, not issues", "State", "Merchants"], d.byDesignSplit.map(x => html`<tr><td>${x.issue}</td><td>${x.state}</td><td>${x.merchants}</td></tr>`)) : null}
        ${d.investigatingSplit?.length ? tbl(["INVESTIGATING — issue", "State", "Merchants", "Evidence"], d.investigatingSplit.slice(0, 30).map(x => html`<tr><td>${x.issue}</td><td>${x.state}</td><td>${x.merchants}</td><td>${x.evidence}</td></tr>`)) : null}
        ${d.uncovered.length ? tbl([`UNCOVERED merchants${d.uncovered.length > 200 ? ` (first 200 of ${num(d.uncovered.length)} — Export has all)` : ""}`, "State", "Issues"],
          d.uncovered.slice(0, 200).map(r => html`<tr><td class="mono">${r.adID}</td><td>${r.state}</td><td>${r.issues.join(" · ")}</td></tr>`)) : null}`}`;
}

/** Pre-onboarding check (Fix Queue ③): the queue's rows, two approvals through the review sheet, the jobs with their results. */
function PreOnb({ q, run, w, review, act, say }) {
  const rows = q?.preOnboarding ?? [];
  const jobs = run?.preJobs ?? [];
  const confirmed = rows.filter(r => r.confirmed).map(r => r.adID);
  const resOf = (j, x) => x.result ? Object.entries(x.result).filter(([k]) => !/^(ad_?id|advertiser_?id|AdID)$/i.test(k)).slice(0, 4).map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v) : v}`).join(" · ")
    : x.status === "not accepted" ? "the portal did not accept this shop — not analysed" : j.phase === "submitted" && j.resultsAt ? "not in results yet — PENDING (never read as passed)" : "";
  return html`
    <div class="row">
      ${w ? html`<button class="btn wr" disabled=${!rows.length} onClick=${() => review("pre", planFor("pre", q, run))}>Upload list (approval 1)</button>` : null}
      <button class="btn" disabled=${!confirmed.length} onClick=${() => { download(`pre-onboarding-${today()}.txt`, confirmed.join("\n") + "\n"); say(`${confirmed.length} confirmed adID(s) written to a .txt — nothing was submitted`); }}>Download .txt (${confirmed.length} confirmed)</button>
      <span class="sample">${!q?.loaded ? "No pull loaded — UNKNOWN" : `${rows.length} recommended · ${confirmed.length} confirmed · unconfirmed start unticked in the review`}</span>
    </div>
    ${rows.length ? html`<div class="scroll"><table><thead><tr><th>Merchant</th><th>Safety</th><th>Why</th></tr></thead><tbody>${rows.map(r => html`<tr key=${r.adID}><td class="mono">${r.adID}<small>${r.confirmed ? "confirmed" : "UNCONFIRMED — check first"}</small></td><td>${r.safety}</td><td>${r.why}</td></tr>`)}</tbody></table></div>` : null}
    ${jobs.map(j => { const inc = j.rows.filter(x => x.included); return html`<div class="panel" key=${j.id}>
      <b>${j.fileName}</b> <span class="sample">${clock(j.at, true)} · ${j.phase.toUpperCase()} · ${inc.length} in file${j.rows.length > inc.length ? ` · ${j.rows.length - inc.length} left out` : ""}${j.lightMode ? " · light mode" : ""}${j.jobId ? ` · job ${j.jobId}` : ""}${j.jobStatus ? ` · ${j.jobStatus}` : ""}</span>
      ${j.note ? html`<div class="verdict bad" style="margin-top:6px">${j.note}</div>` : null}
      <div class="row">${j.phase === "uploaded" && w ? html`<button class="btn wr" onClick=${() => act("pre_submit", { job: j })}>Submit job (approval 2)</button>` : null}
        ${j.phase === "submitted" && w ? html`<button class="btn" onClick=${() => act("pre_results", { id: j.id })}>Refresh results</button>` : null}</div>
      <div class="scroll"><table><thead><tr><th>Merchant</th><th>State before</th><th>In file?</th><th>Result</th></tr></thead>
        <tbody>${j.rows.map(x => html`<tr key=${x.adID}><td class="mono">${x.adID}</td><td>${x.stateBefore}</td><td>${x.included ? "yes" : x.why}</td><td>${resOf(j, x)}</td></tr>`)}</tbody></table></div></div>`; })}`;
}

const PRI_COL = { P1: "var(--bad)", P2: "var(--warn)", P3: "var(--acc)", P4: "var(--unk)", P5: "var(--mute)" };

/** Audit a segment (Merchant Fixer) — DRY RUN only from here: the fixer's write run has no review token. */
/** The classic 🛡 Shopify guard line, word for word; unread ⇒ UNKNOWN, never 0/0. */
export function guardLine(g) {
  if (!g) return "🛡 Shopify guard — reading…";
  if (g.error || !g.config) return `🛡 Shopify guard — UNKNOWN (could not read: ${g.error ?? "no config"})`;
  const c = g.config, used = g.writeRunsToday?.["merchant-fixer"];
  return `🛡 Shopify guard — write-runs today: ${used ?? "UNKNOWN"}/${c.maxRunsPerDay}${used != null && used >= c.maxRunsPerDay ? " (cap reached — a real run is refused today)" : ""}`
    + ` · hourly used ${g.hourlyUsed ?? "UNKNOWN"}/${c.hourlyCap} · ${c.cooldownHours}h per-advertiser cooldown · ${c.minDelayMs}ms spacing`;
}

function Audit({ getJson, say, w, review }) {
  const [segs, setSegs] = useState(null), [key, setKey] = useState("mcp"), [size, setSize] = useState({});
  const [hist, setHist] = useState(true), [safety, setSafety] = useState(false), [cap, setCap] = useState(String(MF_CAP)), [p4, setP4] = useState(false), [p5, setP5] = useState(false);
  const [rows, setRows] = useState([]), [sum, setSum] = useState(null), [busy, setBusy] = useState(false), [prog, setProg] = useState("");
  useEffect(() => { getJson("/mf/segments").then(r => setSegs(r.ok ? r.body.segments ?? [] : []), () => setSegs([])); }, []);
  // The Shopify throttle guard (the classic 🛡 line, GET /guard/status): write-runs today vs the daily cap, hourly use, limits.
  const [guard, setGuard] = useState(null);
  const loadGuard = () => getJson("/guard/status").then(r => setGuard(r.ok ? r.body : { error: errText(r) }), e => setGuard({ error: String(e) }));
  useEffect(() => { loadGuard(); }, []);
  useEffect(() => {
    if (size[key]) return;
    getJson(`/mf/segment-count?segment=${encodeURIComponent(key)}`).then(r => setSize(o => ({ ...o, [key]: r.ok ? r.body : { upperBound: null, note: errText(r) } })), () => {});
  }, [key]);
  useEvents(["mf"], d => {
    if (d.type === "merchant") setRows(x => [...x, d]);
    else if (d.type === "list") setProg(`Loading segment — ${d.loaded}/${d.total}`);
    else if (d.type === "progress") setProg(`Auditing — ${d.done}/${d.total}`);
    else if (d.type === "part") setProg(`Part ${d.part}/${d.parts} audited — export ready (PARTIAL until the last part)`);
    else if (d.type === "done") { setSum(d.summary); setBusy(false); setProg(""); loadGuard(); }
    else if (d.type === "error") { setBusy(false); setProg(""); say(`Audit: ${d.message}`); }
  });
  const seg = segs?.find(x => x.key === key);
  // P4 / P5 are opt-in ticks (the classic page's); a segment wholly in one band adds it, as before.
  const priorities = [...new Set([1, 2, 3, ...(p4 ? [4] : []), ...(p5 ? [5] : []), ...(seg?.band ? [seg.band] : [])])].sort();
  const go = async () => {
    setRows([]); setSum(null); setBusy(true); setProg("Starting…");
    const r = await mfRun({ segment: key, priorities, verifyHistory: hist, actions: { safety }, cap }).catch(fail);
    if (!r.ok) { setBusy(false); setProg(""); say(`Audit not started — ${errText(r)}`); }
  };
  const sz = size[key];
  const szText = !sz ? "size: reading…" : sz.upperBound == null ? `size UNKNOWN — ${sz.note ?? "not zero"}` : `≤ ${num(sz.upperBound)} merchants to audit · ~${Math.max(1, Math.round(sz.upperBound / (sz.bulk ? 55 : 25) / 60))} min`;
  const result = d => d.error ? `error: ${d.error}` : !(d.issues ?? []).length ? "held — not fired" : d.capped ? `deferred (cap ${sum?.cap ?? cap})`
    : d.dryRun === false ? ((d.actions ?? []).length ? (d.actions ?? []).map(a => `${a.kind} ${a.ok ? "sent" : "NOT sent"}`).join(" · ") : "nothing sent") : "would fix";
  // The real run: only after a finished dry run, and only through the review (server-built list, one-time token).
  const canSend = w && sum && sum.dryRun && !sum.cancelled && (sum.targeted ?? 0) > 0 && !busy;
  return html`
    <div class="fil" style="margin:8px 0">${!segs ? html`<span class="sample">Reading the segments…</span>` : segs.map(x => html`<button key=${x.key} aria-pressed=${x.key === key} disabled=${busy} onClick=${() => setKey(x.key)}>${x.label}</button>`)}</div>
    <p class="sample">${szText}${seg?.band ? ` · this segment is wholly P${seg.band}, so P${seg.band} is worked too` : ""} · bands ${priorities.map(p => `P${p}`).join(", ")}</p>
    <div class="opt" style="grid-template-columns:repeat(auto-fill,minmax(260px,1fr))">
      <label><input type="checkbox" checked=${hist} onChange=${e => setHist(e.target.checked)} /><span><b>Verify history</b><small>Reads each Discussion before saying "never triggered". Off ⇒ every such verdict is labelled unverified.</small></span></label>
      <label><input type="checkbox" checked=${safety} onChange=${e => setSafety(e.target.checked)} /><span><b>Include Safety</b><small>Safety Check Not Run merchants — retriggered only if you send after the review.</small></span></label>
      <label><input type="checkbox" checked=${p4} disabled=${busy} onChange=${e => setP4(e.target.checked)} /><span><b>Include P4</b><small>Blocked on Merchant / Safety — off by default (§2b).</small></span></label>
      <label><input type="checkbox" checked=${p5} disabled=${busy} onChange=${e => setP5(e.target.checked)} /><span><b>Include P5</b><small>Waitlisted · Pending · Bug Fixing … — off by default.</small></span></label>
      <label><span><b>Cap</b><small>The most merchants a run may write (the dry run marks the rest "deferred").</small>
        <input aria-label="Cap" type="number" min="1" value=${cap} disabled=${busy} onInput=${e => setCap(e.target.value)} style="width:110px;min-height:34px;border:1px solid var(--line);border-radius:8px;padding:0 8px;margin-top:4px" /></span></label>
    </div>
    <div class="row">
      ${w ? html`<button class="btn p" disabled=${busy || !segs?.length} onClick=${go}>Run audit (dry run)</button>` : null}
      ${busy ? html`<button class="btn" onClick=${() => mfCancel().then(() => say("Cancel requested…"))}>Cancel</button>` : null}
      <a class="btn" href="/mf/export">Export</a>
      ${canSend ? html`<button class="btn wr" onClick=${() => review(null, mfRealPlan(sum.segment, sum.targeted))}>Send the ${num(sum.targeted)} fix(es) — review first</button>` : null}
      <span class="sample">${prog || "A dry run writes nothing. Sending is a second step: the review lists every merchant, its evidence and each request; nothing goes out until you hold to confirm."}</span>
    </div>
    <p class="sample" data-guard>${guardLine(guard)}</p>
    <details class="sample"><summary>What the guardrail allows</summary><p>A step is fired only when it is MISSING and has NEVER been triggered (ledger and Discussion). A failed step, a step tried once, a state that forbids it, an upstream step still missing, or a history that could not be read is HELD — each with its reason on the row. Enrichment that is queued and moving is left alone.</p></details>
    ${sum ? html`<div class="rep"><div><span>Audited</span><b>${num(sum.total)}</b></div><div><span>With an issue</span><b>${num(sum.withIssues)}</b></div><div><span>Steps the guardrail clears</span><b>${num(sum.stepsCleared ?? 0)}</b></div><div><span>Held back</span><b>${num(sum.stepsHeld ?? 0)}</b></div></div>
      <p class="sample">Priority scope ${sum.priorityScope ?? ""} — ${num(sum.loadedTotal ?? 0)} in segment · ${num(sum.removedByPriority ?? 0)} removed by priority · ${sum.priorityBreakdown ?? ""}${sum.cancelled ? " · CANCELLED" : ""}</p>` : null}
    ${rows.length ? html`<div class="scroll"><table><thead><tr><th>Merchant</th><th>Issues</th><th>Held by the guardrail</th><th>Result</th></tr></thead><tbody>
      ${rows.map(d => html`<tr key=${d.adID}><td class="mono">${d.adID}<small style=${`color:${PRI_COL[d.pri] ?? "var(--mute)"}`}>${d.pri || "—"} · ${d.state || "(no state)"} · ${d.platform || "platform UNKNOWN"}</small></td>
        <td>${(d.issues ?? []).map(i => i.kind === "safety" ? i.detail || "safety" : i.kind).join(", ") || "—"}${d.historyVerified === false && (d.issues ?? []).some(i => i.kind === "onboarding") ? " · unverified (Discussion unread)" : ""}</td>
        <td>${(d.held ?? []).map(x => html`<span class="g" tabindex="0" title=${x.reason}>${x.step} (${String(x.code).replace(/_/g, " ")})</span> `)}</td><td>${result(d)}</td></tr>`)}</tbody></table></div>` : null}`;
}

const RFM_COL = { SENT: "var(--ok)", "PREVIEW OK": "var(--acc)", SKIPPED: "var(--mute)", "PREVIEW FAILED": "var(--warn)", "SEND FAILED": "var(--bad)", UNKNOWN: "var(--unk)", ERROR: "var(--bad)" };

/** Off-waitlist email (Ready for Merchant) — list, Discussion check, PREVIEW. Send = the review sheet (Fix Queue ④). */
function OffWaitlist({ q, run, w, review, say, chromeReady }) {
  const [list, setList] = useState([]), [src, setSrc] = useState(""), [self, setSelf] = useState(false), [paste, setPaste] = useState(""), [limit, setLimit] = useState("");
  const [ds, setDs] = useState([]), [dsBusy, setDsBusy] = useState(""), [rf, setRf] = useState([]), [rfBusy, setRfBusy] = useState(false), [rfDone, setRfDone] = useState("");
  useEvents(["ds", "rfm"], d => {
    if (d.ns === "ds") {
      if (d.type === "live_list") setDsBusy(`Loading Ready for Merchant… ${d.loaded}/${d.total}`);
      else if (d.type === "live_done") { setList(d.brands ?? []); setSrc(`live · ${d.selfServe ? "Self Serve only" : "all batches"}`); setDsBusy(""); }
      else if (d.type === "row") { setDs(x => [...x, d]); setDsBusy(`Discussion ${d.index} / ${d.total}`); }
      else if (d.type === "done" || d.type === "cancelled") setDsBusy("");
      else if (d.type === "error") { setDsBusy(""); say(`Ready for Merchant: ${d.message}`); }
    } else {
      if (d.type === "row") { setRf(x => [...x, d.row]); setRfDone(`${d.row.index} / ${d.total}`); }
      else if (d.type === "done") { setRfBusy(false); setRfDone(`Done ${d.processed}/${d.total} — ${Object.entries(d.counts ?? {}).map(([k, v]) => `${k} ${v}`).join(" · ")}${d.stopped ? ` — STOPPED: ${d.stopped}` : ""}`); }
    }
  });
  const ids = idsOf(paste).length ? idsOf(paste) : list;
  const live = async () => {
    setDsBusy("Checking the signed-in Chrome…");
    if (!(await chromeReady())) { setDsBusy(""); say("Chrome on port 9222 is not reachable — sign in to MerchantPortal, then retry"); return; }
    setDsBusy("Loading Ready for Merchant…");
    const r = await dsLive(self).catch(fail);
    if (!r.ok) { setDsBusy(""); say(`Load: ${errText(r)}`); }
  };
  const upload = async f => {
    if (!f) return;
    const r = await dsUpload(await f.arrayBuffer(), f.name, self).catch(fail);
    if (!r.ok) { say(`Upload: ${errText(r)}`); return; }
    setList(r.body.brands ?? []);
    setSrc(`${f.name} · column "${r.body.adIdKey}"${!r.body.hasBatchCol ? " · no Batch column — all rows" : self ? " · Self Serve only" : ""}`);
  };
  const check = async () => {
    setDs([]); setDsBusy("Checking the signed-in Chrome…");
    if (!(await chromeReady())) { setDsBusy(""); say("Chrome on port 9222 is not reachable"); return; }
    const r = await dsRun(ids).catch(fail);
    if (!r.ok) { setDsBusy(""); say(`Discussion check: ${errText(r)}`); }
  };
  const preview = async () => {
    setRf([]); setRfDone(""); setRfBusy(true);
    const r = await rfmPreviewList(ids, Number(limit) || 0).catch(fail);
    if (!r.ok) { setRfBusy(false); say(`Preview: ${errText(r)}`); }
  };
  const plan = q?.loaded ? planFor("rfm", q, run) : null;
  // This list's own Preview OK rows (pasted / uploaded / live list) — the server still gates each on a fresh preview and the ledger.
  const listOk = [...new Set(rf.filter(r => r.outcome === "PREVIEW OK").map(r => r.adId))];
  const sendable = plan?.ids.length ?? 0;
  return html`
    <div class="row">
      ${w ? html`<button class="btn p" disabled=${!!dsBusy} onClick=${live}>Load live list</button>` : null}
      ${w ? html`<label class="btn">Upload a file<input type="file" accept=".csv,.xlsx,.xls" hidden onChange=${e => upload(e.target.files[0])} /></label>` : null}
      <label class="sample"><input type="checkbox" checked=${self} onChange=${e => setSelf(e.target.checked)} /> Self Serve only</label>
      <span class="sample">${dsBusy || (list.length ? `${num(list.length)} loaded — ${src}` : "No list loaded")}</span>
    </div>
    <textarea aria-label="adIDs to preview" placeholder="Or paste adIDs — a pasted list is used instead of the loaded one" value=${paste} onInput=${e => setPaste(e.target.value)}></textarea>
    <div class="row">
      ${w ? html`<button class="btn" disabled=${!ids.length || !!dsBusy} onClick=${check}>Check Discussions (${num(ids.length)})</button>` : null}
      ${dsBusy && ds.length ? html`<button class="btn" onClick=${() => dsCancel()}>Cancel check</button>` : null}
      <a class="btn" href="/ds/export">Export Discussions</a>
    </div>
    <div class="row">
      ${w ? html`<button class="btn p" disabled=${!ids.length || rfBusy} onClick=${preview}>Preview ${num(Number(limit) ? Math.min(Number(limit), ids.length) : ids.length)} (no email)</button>` : null}
      <input aria-label="Limit" type="number" min="0" placeholder="limit (0 = all)" value=${limit} onInput=${e => setLimit(e.target.value)} style="width:150px;min-height:40px;border:1px solid var(--line);border-radius:10px;padding:0 10px" />
      ${rfBusy ? html`<button class="btn" onClick=${() => rfmStop().then(() => say("Stopping after the current merchant…"))}>Stop</button>` : null}
      ${w && sendable ? html`<button class="btn wr" onClick=${() => review("rfm")}>Send ${sendable} previewed — review first</button>` : null}
      ${w && listOk.length && !rfBusy ? html`<button class="btn wr" onClick=${() => review(null, rfmListPlan(listOk))}>Send ${listOk.length} previewed from this list — review first</button>` : null}
      <a class="btn" href="/rfm/export">Export results</a>
      <span class="sample">${rfDone || "Preview sends nothing. Sending is one merchant at a time, only after the review, and only to merchants with a fresh Preview OK."}</span>
    </div>
    ${rf.length ? html`<div class="scroll"><table><thead><tr><th>Merchant</th><th>Outcome</th><th>Detail</th><th>Recipients</th><th>Project</th></tr></thead><tbody>
      ${rf.map(r => html`<tr key=${r.index}><td class="mono">${r.adId}</td><td><b style=${`color:${RFM_COL[r.outcome] ?? "var(--ink)"}`}>${r.outcome}</b></td><td>${r.detail || "—"}</td><td>${r.recipients || "—"}</td><td>${r.project || "—"}</td></tr>`)}</tbody></table></div>` : null}
    ${ds.length ? html`<details open style="margin-top:12px"><summary class="sample">Discussion check — ${ds.length} read</summary><div class="scroll"><table><thead><tr><th>Merchant</th><th>MCP</th><th>Category</th><th>Status timeline</th><th>Reason</th></tr></thead><tbody>
      ${ds.map(d => html`<tr key=${d.index}><td class="mono">${d.brand}</td><td>${d.mcp}</td><td>${d.category || "—"}</td><td>${d.stateTimeline || "—"}</td><td>${d.reason || "—"}</td></tr>`)}</tbody></table></div></details>` : null}`;
}

/** Merchant emails (classic 📧 Email Tools): waves of up to 250 Analytics admin URLs. The hub NEVER presses Send —
 *  a person sends from the Analytics tab, then records the wave. The local ledger decides who is still owed an email;
 *  an unread ledger builds no URL (UNKNOWN would re-mail everyone). */
function Emails({ getJson, say, w, mailSeed }) {
  // A Today card (Script Email, 2026-12-16) opens this tool on its stream with its list pasted; the flow below is unchanged.
  const [streams, setStreams] = useState(null), [sid, setSid] = useState(mailSeed?.stream ?? "final"), [mode, setMode] = useState(mailSeed ? "manual" : "live");
  const [paste, setPaste] = useState(mailSeed?.ids?.join("\n") ?? ""), [live, setLive] = useState({}), [ledgers, setLedgers] = useState({});
  useEffect(() => { if (mailSeed?.ids?.length) { setSid(mailSeed.stream); setMode("manual"); setPaste(mailSeed.ids.join("\n")); } }, [mailSeed]);
  const [size, setSize] = useState(250), [maxUrl, setMaxUrl] = useState(6000), [busy, setBusy] = useState(""), [prog, setProg] = useState(null);
  const [last, setLast] = useState(null), [errPaste, setErrPaste] = useState(""), [backfill, setBackfill] = useState("");
  const st = streams?.find(x => x.id === sid);
  const type = st?.type ?? "final";
  const loadLedger = t => getJson(`/em/ledger?type=${encodeURIComponent(t)}`).then(r => setLedgers(o => ({ ...o, [t]: r.ok
    ? { ok: true, sent: new Set(r.body.sent ?? []), rejected: new Map((r.body.rejected ?? []).map(x => [x.adId, x])) }
    : { ok: false, err: errText(r), sent: new Set(), rejected: new Map() } })), e => setLedgers(o => ({ ...o, [t]: { ok: false, err: String(e), sent: new Set(), rejected: new Map() } })));
  useEffect(() => { getJson("/em/streams").then(r => { const l = r.ok ? r.body.streams ?? [] : []; setStreams(l); [...new Set(l.map(x => x.type))].forEach(loadLedger); }, () => setStreams([])); }, []);
  useEvents(["em"], d => { if (d.type === "live_progress") setProg(d); });
  const queue = mode === "live" ? live[sid]?.ids ?? [] : parseIds(paste);
  const ledger = ledgers[type];
  const pending = pendingOf(queue, ledger);
  const waves = st ? wavesOf(queue, ledger, st.base, size, maxUrl) : [];
  const batch = waves[0] ?? [];
  const url = batch.length ? urlOf(st.base, batch) : "";
  const pull = async () => {
    setBusy("live"); setProg(null);
    const r = await emLive(sid).catch(fail);
    setBusy(""); setProg(null);
    if (!r.ok) { say(`Live pull failed — ${errText(r)}`); return false; }
    setLive(o => ({ ...o, [sid]: r.body })); loadLedger(type); return true;
  };
  const mark = async (ids, outcome, note) => {
    const r = await emMark(type, ids, outcome, note).catch(fail);
    if (!r.ok) { say(`Not recorded — ${errText(r)}`); return null; }
    setLast({ type, ids, outcome }); await loadLedger(type); return r.body;
  };
  const open = async () => {
    if (!batch.length) { say(queue.length ? "Nothing pending — every listed id is in the ledger for this email." : "No list loaded."); return; }
    setBusy("auto");
    const r = await emAuto(type, queue, size, maxUrl).catch(fail);
    setBusy(""); await loadLedger(type);
    if (!r.ok) { say(`Auto-clean failed — ${errText(r)}`); return; }
    const sum = k => (r.body.rounds ?? []).reduce((n, x) => n + (x[k] || 0), 0);
    say(`${r.body.message}${sum("alreadySent") + sum("noProject") ? ` · filed ${sum("alreadySent")} already sent, ${sum("noProject")} no Analytics project` : ""}`);
    if (sum("alreadySent") + sum("noProject")) setLast(null);
  };
  // Sent → next: record THIS wave as sent, then open the next one (the server derives it from the ledger it just wrote).
  const sentNext = async () => { const m = await mark(batch, "sent"); if (!m) return; const mk = { type, ids: batch, outcome: "sent" }; say(`${m.added} recorded as sent — opening the next wave…`); await open(); setLast(mk); };
  const undo = async () => { const r = await emUnmark(last.type, last.ids, last.outcome).catch(fail); setLast(null); await loadLedger(last.type); say(r.ok ? `${r.body.removed} ${last.outcome} entr${r.body.removed === 1 ? "y" : "ies"} undone` : `Undo failed — ${errText(r)}`); };
  const file = async () => {
    const f = fileError(errPaste, batch);
    if (!f.sent.length && !f.rejected.length) { say(`None of the ${batch.length} ids in this batch appear in that text — nothing changed`); return; }
    if (f.sent.length) await mark(f.sent, "sent", errPaste.trim());
    if (f.rejected.length) await mark(f.rejected, "rejected", errPaste.trim());
    if (f.sent.length && f.rejected.length) setLast(null);
    setErrPaste(""); say(`Excluded ${f.sent.length + f.rejected.length} (${f.sent.length} already sent · ${f.rejected.length} rejected) — the batch refilled`);
  };
  const backfillGo = async () => { const ids = parseIds(backfill); if (!ids.length) return; const r = await mark(ids, "sent"); if (r) { setBackfill(""); say(`${r.added} recorded as sent${r.kept ? ` · ${r.kept} already in the ledger` : ""}`); } };
  const release = async () => { const r = await emUnmark(type, "all", "rejected").catch(fail); await loadLedger(type); say(r.ok ? `${r.body.removed} rejected entr${r.body.removed === 1 ? "y" : "ies"} released` : `Release failed — ${errText(r)}`); };
  const lv = live[sid];
  const unk = v => ledger?.ok ? num(v) : "UNKNOWN";
  return html`
    <div class="waves">${(streams ?? []).map(x => { const lg = ledgers[x.type]; const n = live[x.id]?.ids?.length;
      return html`<button class="wave" key=${x.id} aria-pressed=${x.id === sid} style=${`text-align:left;${x.id === sid ? "border-color:var(--acc);box-shadow:0 0 0 3px var(--accs)" : ""}`} disabled=${!!busy} onClick=${() => setSid(x.id)}>
        <b>${x.label}</b><span class="sample">${x.enabled ? x.status + (x.experience ? ` · ${x.experience}` : "") + (x.jsFalseOnly ? " · JS off" : "") : "Coming soon"}</span>
        <div class="prog"><i style=${`width:${n && lg?.ok ? Math.min(100, [...live[x.id].ids].filter(d => lg.sent.has(d)).length / n * 100) : 0}%`}></i></div>
        <span class="res">${!x.enabled ? "Not enabled" : !lg ? "ledger: reading…" : !lg.ok ? "ledger UNKNOWN" : n != null ? `${num(live[x.id].ids.filter(d => lg.sent.has(d)).length)} of ${num(n)} sent` : `${num(lg.sent.size)} sent in the ledger · not pulled`}</span></button>`; })}</div>
    <p class="sample">${st?.population ?? ""}</p>
    ${ledger && !ledger.ok ? html`<div class="verdict unk">The sent ledger could not be read — no URL is built (UNKNOWN would re-mail everyone). ${ledger.err}</div>` : null}
    <div class="fil" style="margin:8px 0"><button aria-pressed=${mode === "live"} onClick=${() => setMode("live")}>Live from MerchantPortal</button><button aria-pressed=${mode === "manual"} onClick=${() => setMode("manual")}>Paste a list</button></div>
    ${mode === "manual" ? html`<textarea aria-label="adIDs to email" placeholder="Paste adIDs — a Analytics URL this tool built is unwrapped too" value=${paste} onInput=${e => setPaste(e.target.value)}></textarea>`
      : html`<p class="sample">${busy === "live" ? `Pulling ${st?.label}… ${prog ? `${num(prog.loaded)} / ${num(prog.total)}` : ""}` : lv ? `${num(lv.ids.length)} mailable · ${num(lv.serverTotal)} rows from MerchantPortal${st?.jsFalseOnly ? ` · ${num(lv.jsTrue ?? 0)} JS on (not applicable) · ${num(lv.jsUnknown?.length ?? 0)} JS UNKNOWN — not mailed` : ""}${lv.pagesFailed ? ` · ${lv.pagesFailed} of ${lv.pages} list pages FAILED — INCOMPLETE, reload before trusting "nothing pending"` : ""} · pulled ${new Date(lv.fetchedAt).toLocaleTimeString()}` : "Not pulled yet."}</p>`}
    <div class="rep"><div><span>Listed</span><b>${num(queue.length)}</b></div><div><span>Still owed the email</span><b>${pending ? num(pending.length) : "UNKNOWN"}</b></div>
      <div><span>Already sent</span><b>${unk(queue.filter(d => ledger?.sent.has(d)).length)}</b></div><div><span>Rejected by Analytics</span><b>${unk(queue.filter(d => ledger?.rejected.has(d)).length)}</b></div></div>
    <div class="row">
      ${w && mode === "live" ? html`<button class="btn" disabled=${!!busy || !st?.enabled} onClick=${pull}>${lv ? "Reload live list" : "Load live list"}</button>` : null}
      ${w ? html`<button class="btn p" disabled=${!!busy || !batch.length} onClick=${open}>${busy === "auto" ? "Opening in Analytics…" : `Fetch & open next ${num(batch.length || size)}`}</button>` : null}
      ${w ? html`<button class="btn" disabled=${!!busy || !batch.length} onClick=${sentNext}>Sent → next</button>` : null}
      ${w ? html`<button class="btn" disabled=${!!busy || !last || last.type !== type} onClick=${undo}>Undo</button>` : null}
      <button class="btn" disabled=${!url} onClick=${() => navigator.clipboard?.writeText(url).then(() => say("URL copied"))}>Copy URL</button>
      <button class="btn" disabled=${!batch.length} onClick=${() => copy(batch, say)}>Copy IDs</button>
      <button class="btn" disabled=${!batch.length} onClick=${() => download(`${today()}_${type}-batch.csv`, "\uFEFFadId\n" + batch.join("\n") + "\n", "text/csv")}>Export batch</button>
      <span class="sample">The hub opens the wave in your debug Chrome and never presses Send — you send in Analytics, then press Sent → next.</span>
    </div>
    <div class="opt" style="grid-template-columns:repeat(auto-fill,minmax(220px,1fr))">
      <label><span><b>Batch size</b><small><input type="number" min="1" max="1000" value=${size} onChange=${e => setSize(Math.max(1, Math.min(1000, parseInt(e.target.value, 10) || 250)))} aria-label="Batch size" style="width:90px" /> ids per wave</small></span></label>
      <label><span><b>Max URL</b><small><input type="number" min="500" max="6000" value=${maxUrl} onChange=${e => setMaxUrl(Math.max(500, Math.min(6000, parseInt(e.target.value, 10) || 6000)))} aria-label="Max URL" style="width:90px" /> characters (Analytics refuses longer)</small></span></label>
    </div>
    ${waves.length ? html`<p class="sample" style="margin-top:10px">${waves.length} wave${waves.length === 1 ? "" : "s"} left · this one: ${batch.length} ids, URL ${num(url.length)} / ${num(maxUrl)} chars</p>
      <div class="row">${waves.slice(0, 24).map((b, i) => html`<span class="chip" key=${i}>Wave ${i + 1} · ${b.length} <a href=${urlOf(st.base, b)} target="_blank" rel="noopener">Open</a></span>`)}${waves.length > 24 ? html`<span class="chip">+${waves.length - 24} more</span>` : null}</div>` : null}
    ${w ? html`<details style="margin-top:10px"><summary class="sample">Exclude & regenerate — paste Analytics's error for this wave</summary>
      <textarea aria-label="Analytics error" value=${errPaste} onInput=${e => setErrPaste(e.target.value)} placeholder="e.g. Email already sent for: sample-store.example · No project found for: b.com"></textarea>
      <div class="row"><button class="btn" disabled=${!errPaste.trim() || !batch.length} onClick=${file}>Exclude named ids</button><span class="sample">Only ids of this wave can match. "already sent for:" ⇒ sent; any other line ⇒ rejected (never mailed).</span></div></details>
    <details><summary class="sample">Ledger tools</summary>
      <textarea aria-label="Already sent adIDs" value=${backfill} onInput=${e => setBackfill(e.target.value)} placeholder="Backfill: paste adIDs that were mailed outside the hub"></textarea>
      <div class="row"><button class="btn" disabled=${!backfill.trim()} onClick=${backfillGo}>Record as sent</button>
        <button class="btn" disabled=${!ledger?.ok || !ledger.rejected.size} onClick=${release}>Release rejected (${ledger?.ok ? ledger.rejected.size : "UNKNOWN"})</button>
        <a class="btn" href=${`/em/export?type=${type}`}>Export ledger</a></div></details>` : null}`;
}

/** Storefront testing (classic 🧰 Testing Tools): Screenshot · Test Runner · Accessibility, native since 3d-1…3d-3 —
 *  the classic routes and SSE namespaces unchanged; the classifiers stay on the server. */
const STOREFRONT = [["ss", "Screenshot"], ["tr", "Test Runner"], ["ac", "Accessibility"]];
const AC_VERDICT = { ACCESSIBLE: "ok", INACCESSIBLE: "bad" };   // anything else (REVIEW) is a person's call — §7, never rounded
/** Every non-ACCESSIBLE verdict carries a screenshot — link it, so a verdict is never taken on trust. */
export const acShotUrl = r => r?.screenshot ? `/ac/shot?f=${encodeURIComponent(String(r.screenshot).split(/[\\/]/).pop())}&d=${encodeURIComponent(r.scanDate || "")}` : "";

/** Accessibility (native since 3d-1): the classic /ac routes + ns `ac`; site-verdict.ts decides, this only shows it. */
function Accessibility({ getJson, say, w }) {
  const [urls, setUrls] = useState(""), [flight, setFlight] = useState(true), [rows, setRows] = useState([]);
  const [busy, setBusy] = useState(false), [phase, setPhase] = useState(""), [prog, setProg] = useState(0), [log, setLog] = useState([]), [f, setF] = useState("all"), [done, setDone] = useState(null);
  const reload = () => getJson("/ac/results").then(r => { if (r.ok) { setRows(r.body.results ?? []); if (r.body.running) setBusy(true); } }, () => {});
  useEffect(() => { reload(); }, []);
  const add = m => setLog(l => [...l.slice(-199), m]);
  useEvents(["ac"], d => {
    if (d.type === "start") add(`Starting scan of ${d.total} sites…`);
    if (d.type === "phase") { setPhase(d.msg); add(d.msg); }
    if (d.type === "log") add(d.msg);
    if (d.type === "p1") add(`${d.pass ? "✓" : "✗"} ${d.domain}${d.pass ? "" : ` → ${d.reason} (HTTP hint only)`}`);
    if (d.type === "part") reload();
    if (d.type === "p2") { add(`${d.verdict === "ACCESSIBLE" ? "✓" : d.verdict === "REVIEW" ? "?" : "✗"} ${d.domain}${d.chatWidget === "YES" ? " [chat ✓]" : ""}${d.verdict === "ACCESSIBLE" ? "" : ` → ${d.reason}`}`); setProg(d.total ? d.done / d.total * 100 : 0); }
    if (d.type === "done") { setBusy(false); setPhase(""); setProg(100); setDone(d); add(`Complete — ${d.accessible} accessible / ${d.inaccessible} inaccessible / ${d.review || 0} review / ${d.chatYes} chat`); reload(); }
    if (d.type === "error") { setBusy(false); add(`Error: ${d.msg}`); }
  });
  const list = urls.split(/\r?\n/).map(x => x.trim()).filter(Boolean);
  const scan = async () => {
    setRows([]); setLog([]); setProg(0); setDone(null); setBusy(true);
    const r = await acScan(list, flight).catch(fail);
    if (!r.ok) { setBusy(false); say(`Scan not started — ${errText(r)}`); }
  };
  const count = v => rows.filter(r => r.verdict === v).length;
  const shown = f === "all" ? rows : f === "CHAT" ? rows.filter(r => r.chatWidget === "YES") : rows.filter(r => f === "REVIEW" ? !AC_VERDICT[r.verdict] : r.verdict === f);
  return html`
    <div>
      <textarea aria-label="URLs to scan" rows="8" placeholder="One storefront per line — sample-store.example" value=${urls} onInput=${e => setUrls(e.target.value)}></textarea>
      <div class="opt"><label><input type="checkbox" checked=${flight} onChange=${e => setFlight(e.target.checked)} /><span><b>Flight param</b><small>?setflight=test_traffic,aichat — needed for Chat ✓; off ⇒ Chat reads NO</small></span></label></div>
      <div class="row">${w ? html`<button class="btn p" disabled=${busy || !list.length} onClick=${scan}>${busy ? "Scanning…" : `Scan ${list.length || ""}`}</button>` : null}
        <a class="btn" href="/ac/export" aria-disabled=${!rows.length}>Export Excel</a>
        <span class="sample">${busy ? phase || "Running…" : list.length ? `${list.length} URL${list.length === 1 ? "" : "s"}` : ""}</span></div>
      ${busy || prog ? html`<div class="prog"><i style=${`width:${prog}%`}></i></div>` : null}
      ${log.length ? html`<pre aria-label="Scan log" style="max-height:200px">${log.join("\n")}</pre>` : null}
    </div><div style="margin-top:14px">
      <div class="rep"><div><span>Accessible</span><b>${num(count("ACCESSIBLE"))}</b></div><div><span>Inaccessible</span><b>${num(count("INACCESSIBLE"))}</b></div>
        <div><span>Review (by hand)</span><b>${num(rows.length - count("ACCESSIBLE") - count("INACCESSIBLE"))}</b></div><div><span>Chat ✓</span><b>${num(rows.filter(r => r.chatWidget === "YES").length)}</b></div></div>
      <div class="fil">${[["all", "All"], ["ACCESSIBLE", "Accessible"], ["INACCESSIBLE", "Inaccessible"], ["REVIEW", "Review"], ["CHAT", "Chat ✓"]].map(([k, l]) => html`<button key=${k} aria-pressed=${f === k} onClick=${() => setF(k)}>${l}</button>`)}</div>
      <div class="scroll"><table><thead><tr><th>Domain</th><th>Verdict</th><th>HTTP</th><th>Chat</th><th>Reason</th><th>What was on screen</th><th>Shot</th></tr></thead>
        <tbody>${shown.length ? shown.map(r => html`<tr key=${r.num ?? r.domain}><td title=${r.fullUrl}>${r.domain}</td>
          <td><span class=${`chip ${AC_VERDICT[r.verdict] ?? "warn"}`}>${r.verdict}</span></td><td>${r.httpStatus || "—"}</td><td>${r.chatWidget}</td>
          <td title=${r.reason}>${r.reason || "—"}</td><td title=${r.observed}>${(r.observed || "").slice(0, 160) || "—"}</td>
          <td>${acShotUrl(r) ? html`<a href=${acShotUrl(r)} target="_blank" rel="noopener">view</a>` : "—"}</td></tr>`)
          : html`<tr><td colspan="7" class="sample">${rows.length ? "No rows match" : "Paste URLs and scan"}</td></tr>`}</tbody></table></div>
    </div>`;
}

const TR_OWNER = { ours: "warn", merchant: "bad", environment: "unk", unknown: "unk" };
const TR_BADGE = { run: ["", "…"], pass: ["ok", "✔"], fail: ["bad", "✖"], retry: ["warn", "↻"], gate: ["unk", "gate"] };
/** Test Runner (native since 3d-2): adIDs → storefronts (resolve, reads MerchantPortal) → a local Playwright run
 *  (ns tr). Counting rules live in testrun.mjs; the classifier (tr-diagnose.ts) is the server's. */
function TestRunner({ getJson, say, w, chromeReady }) {
  const [sites, setSites] = useState(null), [off, setOff] = useState(new Set()), [ids, setIds] = useState(""), [portal, setPortal] = useState(true);
  const [tcs, setTcs] = useState(new Set()), [suite, setSuite] = useState("shopping"), [project, setProject] = useState("Chrome"), [headed, setHeaded] = useState(false), [workers, setWorkers] = useState(4);
  const [resolving, setResolving] = useState(false), [running, setRunning] = useState(false), [result, setResult] = useState(null), [runState, setRunState] = useState(emptyRun()), [log, setLog] = useState([]), [view, setView] = useState("cards");
  const add = m => setLog(l => [...l.slice(-499), m]);
  const loadSites = () => getJson("/tr/sites").then(r => setSites(r.ok && Array.isArray(r.body) ? r.body : []), () => setSites([]));
  useEffect(() => { loadSites(); getJson("/tr/status").then(r => { if (r.ok && r.body.running) { setRunning(true); add("Test run in progress — reconnecting…"); } }, () => {}); }, []);
  useEvents(["tr"], d => {
    if (d.line) add(d.line);
    if (d.resolveLog) add(`[Resolve] ${d.resolveLog}`);
    if (d.resolveRow) { const r = d.resolveRow; add(`[Resolve] ${r.index || ""}${r.total ? "/" + r.total : ""} ${r.adID || r.name} → ${r.url || "UNRESOLVED"}${r.status ? ` · ${r.status}` : ""}${/^false$/i.test(r.jsEnabled || "") ? " · JS false" : ""}`); }
    if (d.resolveDone) { setResolving(false); if (Array.isArray(d.sites)) setSites(d.sites); else loadSites(); if (!d.error) setIds(""); }
    if (d.started) setRunning(true);
    if (d.testEvent) setRunState(st => trApply(st, d.testEvent));
    if (d.done) { setRunning(false); setResult(d.success ? "Passed" : "Failed"); }
  });
  const list = sites ?? [];
  const picked = list.filter((x, i) => x.url && !off.has(i));
  const pasted = [...new Set(ids.split(/[\s,;]+/).map(x => x.trim()).filter(Boolean))];
  const save = async next => { const r = await trSaveSites(next).catch(fail); if (!r.ok) say(`Site list not saved — ${errText(r)}`); setSites(next); setOff(new Set()); };
  const resolve = async () => {
    setResolving(true); add(`[Resolve] ${pasted.length} input(s)…`);
    if (portal && !(await chromeReady())) add("[Resolve] Chrome on port 9222 is not reachable — resolving by DNS only; Status / JS stay BLANK (not looked up, never false).");
    const r = await trResolve(pasted, portal).catch(fail);
    if (!r.ok) { setResolving(false); say(`Resolve not started — ${errText(r)}`); }
  };
  const start = async () => {
    setRunState(emptyRun()); setResult(null); setLog([]); setRunning(true); setView("cards");
    const r = await trRun({ tcs: TCS.map(t => t[0]).filter(t => tcs.has(t)), project, headed, suite, sites: picked.map(x => x.name), workers }).catch(fail);
    if (!r.ok) { setRunning(false); say(`Run not started — ${errText(r)}`); }
  };
  const tick = (set, setter, v) => { const n = new Set(set); n.has(v) ? n.delete(v) : n.add(v); setter(n); };
  const rs = runState;
  const whyCell = x => x.diag ? html`<b>${x.diag.label}</b>` : html`<span class="sample">not diagnosed</span>`;
  return html`
    <div class="opt" style="grid-template-columns:repeat(auto-fill,minmax(300px,1fr));align-items:start">
      <div><b>Merchants</b> <span class="sample">${sites == null ? "reading…" : `${picked.length} of ${list.length} ticked`}</span>
        <div class="row"><button class="btn" onClick=${() => setOff(new Set())}>All</button><button class="btn" onClick=${() => setOff(new Set(list.map((_, i) => i)))}>None</button>
          ${w ? html`<button class="btn" disabled=${!list.length || running} onClick=${() => save([])}>Empty the list</button>` : null}</div>
        <div class="scroll" style="max-height:30vh">${list.length ? list.map((x, i) => html`<label key=${x.name} style=${`display:flex;gap:8px;align-items:flex-start;padding:4px 0;${x.url ? "" : "opacity:.6"}`}>
          <input type="checkbox" disabled=${!x.url} checked=${!!x.url && !off.has(i)} onChange=${() => tick(off, setOff, i)} aria-label=${x.name} />
          <span style="flex:1;min-width:0"><b class="mono">${x.name}</b><br /><span class="sample">${x.url || x.note || "unresolved — will not run"}</span>
            ${x.status ? html` <span class="chip">${x.status}</span>` : null}${/^false$/i.test(x.jsEnabled || "") ? html` <span class="chip bad" title="Portal IsJSEnabled = false — the widget can never render">JS false</span>` : null}</span>
          ${w ? html`<button class="btn" aria-label=${`Remove ${x.name}`} disabled=${running} onClick=${e => { e.preventDefault(); save(list.filter((_, j) => j !== i)); }}>✕</button>` : null}</label>`)
          : html`<p class="sample">No merchants — paste adIDs below.</p>`}</div>
        ${w ? html`<textarea aria-label="adIDs to test" rows="3" placeholder="adIDs, domains or URLs" value=${ids} onInput=${e => setIds(e.target.value)}></textarea>
          <label class="sample"><input type="checkbox" checked=${portal} onChange=${e => setPortal(e.target.checked)} /> Look up in MerchantPortal (Status · JS) — off ⇒ those stay blank, never false</label>
          <div class="row"><button class="btn" disabled=${!pasted.length || resolving} onClick=${resolve}>${resolving ? "Resolving…" : `Add ${pasted.length || ""} adID${pasted.length === 1 ? "" : "s"}`}</button></div>` : null}
      </div>
      <div><b>Test cases</b>
        <div class="row" style="flex-wrap:wrap">${TCS.map(([id, d]) => html`<label key=${id} class=${`chip ${tcs.has(id) ? "ok" : ""}`} title=${d}><input type="checkbox" checked=${tcs.has(id)} onChange=${() => tick(tcs, setTcs, id)} aria-label=${id} /> ${id}</label>`)}</div>
        <div class="row"><button class="btn" onClick=${() => setTcs(new Set(TCS.map(t => t[0])))}>All TCs</button><button class="btn" onClick=${() => setTcs(new Set())}>None</button><button class="btn" onClick=${() => setTcs(new Set(["S1", "S2", "S3"]))}>Sanity</button></div>
        <div class="fil" aria-label="Suite">${[["shopping", "Shopping"], ["sanity", "Sanity"]].map(([k, l]) => html`<button key=${k} aria-pressed=${suite === k} onClick=${() => setSuite(k)}>${l}</button>`)}</div>
        <div class="fil" aria-label="Browser">${[["Chrome", "Chrome"], ["Firefox", "Firefox"], ["Mobile Chrome", "Mobile"]].map(([k, l]) => html`<button key=${k} aria-pressed=${project === k} onClick=${() => setProject(k)}>${l}</button>`)}</div>
        <label class="sample"><input type="checkbox" checked=${headed} onChange=${e => setHeaded(e.target.checked)} /> Headed</label>
        <label class="sample"> · Parallel merchants <input type="number" min="1" max="8" value=${workers} aria-label="Parallel merchants" style="width:56px" onChange=${e => setWorkers(Math.max(1, Math.min(8, parseInt(e.target.value, 10) || 4)))} /></label>
        <p class="sample">The ticked TCs decide the suite: S1–S6 run Sanity, TC1–TC6 run Shopping, both when mixed.</p>
      </div>
    </div>
    <div class="row">
      ${w ? html`<button class="btn p" disabled=${running || !picked.length || !tcs.size} onClick=${start}>${running ? "Running…" : `Run ${tcs.size || ""} TC${tcs.size === 1 ? "" : "s"} on ${picked.length}`}</button>` : null}
      ${w && running ? html`<button class="btn" onClick=${() => trStop().then(() => add("Stop requested — partial results are kept."), () => {})}>Stop</button>` : null}
      <button class="btn" disabled=${running} onClick=${() => { setRunState(emptyRun()); setLog([]); setResult(null); }}>Clear</button>
      <a class="btn" href="/tr/export">Export</a>${result ? html`<a class="btn" href="/tr/report" target="_blank" rel="noopener">Report</a>` : null}
      <span class="sample">${running ? "Running…" : result ?? "Idle"}</span></div>
    <div class="rep"><div><span>Pass</span><b>${num(rs.pass)}</b></div><div><span>Fail</span><b>${num(rs.fail)}</b></div><div><span>Merchants</span><b>${num(rs.order.length)}</b></div><div><span>Why rows</span><b>${num(rs.why.length)}</b></div></div>
    <div class="fil">${[["cards", `Cards ${rs.order.length}`], ["why", `Why it failed ${rs.why.length}`], ["log", `Log ${log.length}`]].map(([k, l]) => html`<button key=${k} aria-pressed=${view === k} onClick=${() => setView(k)}>${l}</button>`)}</div>
    ${view === "cards" ? (rs.order.length ? rs.order.map(site => { const c = rs.cards[site]; return html`<details key=${site} open=${c.open} class="panel" style="margin-top:8px">
        <summary><b class="mono">${site}</b> ${Object.entries(c.tcs).map(([tc, t]) => html`<span key=${tc} class=${`chip ${TR_BADGE[t.st][0]}`} title=${t.title || ""}>${TR_BADGE[t.st][1]} ${tc}${t.flaky ? " (flaky)" : ""}</span> `)}</summary>
        ${c.steps.map(x => html`<div key=${x.name} class="sample">${x.state === "pass" ? "✔" : x.state === "fail" ? "✖" : "▶"} ${x.name}${x.duration ? ` · ${x.duration}` : ""}${x.error ? html`<pre>${x.error}</pre>` : null}</div>`)}
        ${c.why.map((x, i) => html`<div key=${i} class="verdict bad"><b>${x.tc} — ${x.diag.label}</b> · ${x.diag.owner}<br />${x.diag.explanation}${x.diag.onScreen ? html`<br /><span class="sample">seen: ${x.diag.onScreen}</span>` : null}${shotOf(x.diag) ? html` <a href=${shotOf(x.diag)} target="_blank" rel="noopener">screenshot</a>` : null}</div>`)}
      </details>`; }) : html`<p class="sample">Paste adIDs, pick TCs and run.</p>`)
    : view === "why" ? html`<p class="sample">One row per failed or gated TC. <b>Owner is a heuristic</b> over failure text and page state — confirm with the owning team before escalating.</p>
      <div class="scroll"><table><thead><tr><th>adID</th><th>Status</th><th>JS</th><th>TC</th><th>Why it failed</th><th>Owner</th><th>Explanation</th><th>On screen</th><th>Shot</th></tr></thead><tbody>
      ${rs.why.length ? rs.why.map((x, i) => { const site = list.find(y => y.name === x.site) ?? {}; return html`<tr key=${i}><td class="mono">${x.site}</td><td>${site.status || ""}</td><td>${site.jsEnabled || ""}</td><td>${x.tc}${x.kind === "skip" ? " (gate)" : ""}</td>
        <td>${whyCell(x)}</td><td>${x.diag ? html`<span class=${`chip ${TR_OWNER[x.diag.actionable] ?? "unk"}`}>${x.diag.owner}</span>` : ""}</td><td>${x.diag ? x.diag.explanation : x.error}</td><td class="mono">${x.diag?.onScreen || ""}</td>
        <td>${shotOf(x.diag) ? html`<a href=${shotOf(x.diag)} target="_blank" rel="noopener">view</a>` : "—"}</td></tr>`; }) : html`<tr><td colspan="9" class="sample">No failed TC.</td></tr>`}</tbody></table></div>`
    : html`<pre aria-label="Run log" style="max-height:50vh">${log.join("\n")}</pre>`}`;
}

/** Screenshot (native since 3d-3): the Screenshot API first, a local Playwright capture for what it misses (ns ss),
 *  or a CSV bulk run (ns csv) with the skip list. Outcome / summary rules live in shots.mjs. */
function Screenshot({ getJson, say, w }) {
  const [input, setInput] = useState("ids"), [ids, setIds] = useState(""), [opt, setOpt] = useState({ autoQuery: true, forceRefresh: true, screenshot: true, emailAssets: true, skip: true, autoManual: true });
  const [mode, setMode] = useState("both"), [device, setDevice] = useState("desktop"), [runs, setRuns] = useState(new Map()), [busy, setBusy] = useState(""), [prog, setProg] = useState(0);
  const [status, setStatus] = useState("Ready"), [log, setLog] = useState([]), [view, setView] = useState("cards"), [ended, setEnded] = useState(false), [csv, setCsv] = useState(null), [platform, setPlatform] = useState(null);
  const [skips, setSkips] = useState(null), [skipOpen, setSkipOpen] = useState(false), [skipQ, setSkipQ] = useState(""), [skipF, setSkipF] = useState({ domain: "", reason: "", notes: "" }), [skipPaste, setSkipPaste] = useState(""), [csvSkip, setCsvSkip] = useState({ skipped_existing: 0, skipped_new: 0 });
  // The auto-fallback decides from the runs as they ARE when api_done lands — a ref updated with every change, not on render.
  const runsRef = useRef(runs);
  const putRuns = f => { runsRef.current = typeof f === "function" ? f(runsRef.current) : f; setRuns(runsRef.current); };
  const fired = useRef(false), modeRef = useRef(mode); modeRef.current = mode;
  const optRef = useRef(opt); optRef.current = opt;
  const add = m => setLog(l => [...l.slice(-499), m]);
  const loadSkips = () => getJson("/ss/skiplist").then(r => setSkips(r.ok ? r.body.entries ?? [] : null), () => setSkips(null));
  useEffect(() => { loadSkips(); }, []);
  const set = (k, v) => setOpt(o => ({ ...o, [k]: v }));
  const manual = async list => {
    if (!list.length) return;
    fired.current = true; setBusy("manual"); setStatus(`Manual capture of ${list.length}…`);
    putRuns(rs => list.reduce((m, id) => upsert(m, { shopId: id, outcome: "pending", manualOutcome: undefined, manualReason: undefined }), rs));
    const r = await ssManual(list).catch(fail);
    if (!r.ok || r.body?.ok === false) { setBusy(""); add(`[Manual] Server rejected: ${errText(r)}`); }
  };
  // After the API phase (or a CSV run): API Only never runs Playwright; otherwise the fallback runs ONCE if ticked.
  const afterApi = () => {
    const pend = ssPendingOf(runsRef.current);
    if (modeRef.current !== "api" && pend.length && optRef.current.autoManual && !fired.current) { manual(pend); return; }
    setBusy(""); setEnded(true);
  };
  useEvents(["ss", "csv"], d => {
    if (d.ns === "ss") {
      if (d.type === "log") add(d.line || "");
      if (d.type === "site_update") { putRuns(rs => upsert(rs, d.run)); if (d.progress) setProg(d.progress.done / Math.max(1, d.progress.total) * 100); }
      if (d.type === "api_done") { setProg(100); setStatus(d.success ? `API complete — ${d.summary?.passedApi ?? 0} captured` : `API done — ${d.summary?.failed ?? 0} failure(s) → manual fallback`); afterApi(); }
      if (d.type === "manual_done") { const s = d.summary ?? {}; setBusy(""); setEnded(true); setProg(100); setStatus(`Complete — ${s.passedManual ?? 0} recovered · ${s.failedFinal ?? 0} failed`); }
    } else {
      if (d.line) add(d.line);
      const run = csvRun(d);
      if (run) { putRuns(rs => upsert(rs, run)); if (run.skipKind && run.skipKind !== "skipped_today") setCsvSkip(c => ({ ...c, [run.skipKind]: c[run.skipKind] + 1 })); }
      if (d.skipAdded) loadSkips();
      if (d.progress) setProg(d.progress.done / Math.max(1, d.progress.total) * 100);
      if (d.done) { const s = d.summary || {}; setProg(100); setStatus(`${d.success ? "Done" : "Stopped / failed"} — ${s.succeeded || 0} captured · ${s.failedOther || 0} failed · ${(s.skippedExisting || 0) + (s.skippedNew || 0)} skipped`); afterApi(); }
    }
  });
  const list = ids.split(/\r?\n/).map(x => x.trim()).filter(Boolean);
  const reset0 = () => { putRuns(new Map()); setLog([]); setProg(0); setEnded(false); fired.current = false; setCsvSkip({ skipped_existing: 0, skipped_new: 0 }); };
  const start = async () => {
    reset0(); setView("cards");
    if (input === "csv") {
      setBusy("csv"); setStatus("Running…");
      const r = await csvRunAll(platform, { ...opt, device }).catch(fail);
      if (!r.ok) { setBusy(""); say(`CSV run not started — ${errText(r)}`); }
      return;
    }
    if (mode === "manual") {
      add("[Runner] Manual Only — skipping the API");
      putRuns(list.reduce((m, id) => upsert(m, { shopId: id, apiOutcome: "failed", apiReason: "Manual Only mode", outcome: "pending" }), new Map()));
      manual(list); return;
    }
    setBusy("api"); setStatus("Running the Screenshot API…");
    const r = await ssRun(list, { ...opt, device }, opt.skip).catch(fail);
    if (!r.ok) { setBusy(""); say(`Run not started — ${errText(r)}`); }
  };
  const upload = async (file, append) => {
    if (!file) return;
    const r = await csvUpload(await file.text(), append).catch(fail);
    if (!r.ok || r.body?.ok === false) { say(`CSV error — ${errText(r)}`); return; }
    if (append) { add(`[CSV] Appended ${r.body.appended} rows — ${r.body.eligible} newly eligible`); return; }
    setCsv({ name: file.name, ...r.body }); setPlatform(null);
  };
  const skipDo = async p => { const r = await p.catch(fail); if (!r.ok || r.body?.ok === false) { say(`Skip list not changed — ${errText(r)}`); return false; } setSkips(r.body.entries ?? []); if (r.body.added != null) say(`Imported — +${r.body.added} new, ${r.body.updated} updated`); return true; };
  const c = countsOf(runs), sum = summaryOf(runs), shown = [...runs.values()].filter(r => r.outcome !== "skipped");
  const eligible = csv ? (platform == null ? Object.values(csv.platformEligible ?? {}).reduce((a, b) => a + b, 0) || csv.eligible : csv.platformEligible?.[platform] ?? 0) : 0;
  const pend = ssPendingOf(runs);
  const actions = r => r.outcome === "failed" ? html`<button class="btn" disabled=${!!busy} onClick=${() => manual([r.shopId])}>Retry</button> <a class="btn" href=${`https://example.invalid`} target="_blank" rel="noopener">Site</a>` : null;
  const skipRows = (skips ?? []).filter(e => !skipQ || [e.domain, e.reason, e.notes].some(x => String(x || "").toLowerCase().includes(skipQ.toLowerCase())));
  return html`
    <div class="fil" aria-label="Input"><button aria-pressed=${input === "ids"} onClick=${() => setInput("ids")}>Shop IDs</button><button aria-pressed=${input === "csv"} onClick=${() => setInput("csv")}>CSV upload</button></div>
    ${input === "ids" ? html`<textarea aria-label="Shop IDs" rows="5" placeholder="One shop id per line — sample-store.example" value=${ids} onInput=${e => setIds(e.target.value)}></textarea>`
      : html`<div class="row">${w ? html`<label class="btn">Upload advertiser CSV<input type="file" accept=".csv" hidden onChange=${e => { upload(e.target.files[0], false); e.target.value = ""; }} /></label>` : null}
          ${w && csv && busy === "csv" ? html`<label class="btn">Append CSV<input type="file" accept=".csv" hidden onChange=${e => { upload(e.target.files[0], true); e.target.value = ""; }} /></label>` : null}
          <button class="btn" onClick=${() => setSkipOpen(o => !o)}>Skip list (${skips ? num(skips.length) : "UNKNOWN"})</button></div>
        ${csv ? html`<p class="sample">${csv.name}: ${num(csv.total)} rows · ${num(csv.screenshotNo)} with Screenshot = No · ${num(csv.skippedExisting)} in the skip list · <b>${num(eligible)} eligible</b></p>
          <div class="fil" aria-label="Platform"><button aria-pressed=${platform == null} onClick=${() => setPlatform(null)}>All</button>${Object.entries(csv.platforms ?? {}).map(([p, n]) => html`<button key=${p} aria-pressed=${platform === p} disabled=${!(csv.platformEligible?.[p])} onClick=${() => setPlatform(p)}>${p} ${n} (${csv.platformEligible?.[p] ?? 0} eligible)</button>`)}</div>` : null}`}
    <div class="opt" style="grid-template-columns:repeat(auto-fill,minmax(220px,1fr))">${[["autoQuery", "Auto query", "Open chat with a localised query"], ["forceRefresh", "Force refresh", "Bypass the 24h server cache"], ["screenshot", "Screenshot", "Include the PNG in the response"], ["emailAssets", "Email assets", "Upload PNG + GIF to asset storage"], ["skip", "Skip if a local file exists", "Desktop/today/site/after.png on disk"], ["autoManual", "Auto manual fallback", mode === "both" ? "Run Playwright for API failures" : "Only with API + Manual"]]
      .map(([k, t, d]) => html`<label key=${k} style=${k === "autoManual" && mode !== "both" ? "opacity:.45" : ""}><input type="checkbox" checked=${opt[k]} disabled=${k === "autoManual" && mode !== "both"} onChange=${e => set(k, e.target.checked)} /><span><b>${t}</b><small>${d}</small></span></label>`)}</div>
    <div class="row"><div class="fil" aria-label="Run mode">${[["both", "API + Manual"], ["api", "API only"], ["manual", "Manual only"]].map(([k, l]) => html`<button key=${k} aria-pressed=${mode === k} onClick=${() => setMode(k)}>${l}</button>`)}</div>
      <div class="fil" aria-label="Device">${[["desktop", "Desktop"], ["phone", "Phone"]].map(([k, l]) => html`<button key=${k} aria-pressed=${device === k} onClick=${() => setDevice(k)}>${l}</button>`)}</div></div>
    <div class="row">
      ${w ? html`<button class="btn p" disabled=${!!busy || (input === "ids" ? !list.length : !eligible)} onClick=${start}>${busy ? "Running…" : input === "ids" ? `Run ${list.length || ""}` : `Run ${num(eligible)} eligible`}</button>` : null}
      ${w && busy === "csv" ? html`<button class="btn" onClick=${() => { csvStop(); setStatus("Stopping…"); }}>Stop</button>` : null}
      ${w ? html`<button class="btn" disabled=${!!busy} onClick=${async () => { const r = await ssReset().catch(fail); if (r.ok) { reset0(); setStatus("Ready"); } else say(`Reset failed — ${errText(r)}`); }}>Reset</button>` : null}
      <a class="btn" href="/ss/report" target="_blank" rel="noopener">Report</a>${input === "csv" ? html`<a class="btn" href="/ss/csv/export">Export CSV</a>` : null}
      <span class="sample">${status}</span></div>
    ${busy || prog ? html`<div class="prog"><i style=${`width:${prog}%`}></i></div>` : null}
    ${skipOpen ? html`<div class="panel" style="margin-top:10px"><b>Skip list</b> <span class="sample">— domains the CSV run never captures</span>
      ${w ? html`<div class="row"><input aria-label="Skip domain" placeholder="Domain" value=${skipF.domain} onInput=${e => setSkipF(f => ({ ...f, domain: e.target.value }))} />
        <input aria-label="Skip reason" placeholder="Reason" value=${skipF.reason} onInput=${e => setSkipF(f => ({ ...f, reason: e.target.value }))} />
        <input aria-label="Skip notes" placeholder="Notes (optional)" value=${skipF.notes} onInput=${e => setSkipF(f => ({ ...f, notes: e.target.value }))} />
        <button class="btn" disabled=${!skipF.domain.trim() || !skipF.reason.trim()} onClick=${async () => { if (await skipDo(skipAdd(skipF.domain.trim(), skipF.reason.trim(), skipF.notes.trim()))) setSkipF({ domain: "", reason: "", notes: "" }); }}>Save</button>
        <label class="btn">Import CSV<input type="file" accept=".csv" hidden onChange=${async e => { const f = e.target.files[0]; e.target.value = ""; if (f) skipDo(skipImport(await f.text())); }} /></label>
        <a class="btn" href="/ss/skiplist/export">Export</a></div>
        <details><summary class="sample">Paste rows from the email-failures table (domain · time · reason)</summary>
          <textarea aria-label="Skip rows" value=${skipPaste} onInput=${e => setSkipPaste(e.target.value)}></textarea>
          <div class="row"><button class="btn" disabled=${!parseSkipPaste(skipPaste).length} onClick=${async () => { if (await skipDo(skipImport(skipCsv(parseSkipPaste(skipPaste))))) setSkipPaste(""); }}>Import ${parseSkipPaste(skipPaste).length || ""} rows</button></div></details>` : null}
      <input aria-label="Search the skip list" placeholder="Search domain, reason, notes" value=${skipQ} onInput=${e => setSkipQ(e.target.value)} />
      ${skips == null ? html`<div class="verdict unk">The skip list could not be read — UNKNOWN.</div>` : html`<div class="scroll" style="max-height:40vh"><table><thead><tr><th>Domain</th><th>Reason</th><th>Source</th><th>Added</th><th>Seen</th><th>Notes</th><th></th></tr></thead><tbody>
        ${skipRows.length ? skipRows.map(e => html`<tr key=${e.domain}><td class="mono">${e.domain}</td><td>${e.reason || ""}</td><td>${e.source === "auto_detected" ? "Auto" : e.source === "csv_import" ? "Import" : "Manual"}</td><td>${(e.addedAt || "").slice(0, 10)}</td><td>${e.countSeen || 1}</td><td>${e.notes || ""}</td>
          <td>${w ? html`<button class="btn" onClick=${() => skipDo(skipRemove(e.domain))}>Remove</button>` : null}</td></tr>`) : html`<tr><td colspan="7" class="sample">${skips.length ? "No matches" : "The skip list is empty"}</td></tr>`}</tbody></table></div>`}</div>` : null}
    <div class="rep"><div><span>API</span><b>${num(c.passed_api)}</b></div><div><span>Recovered</span><b>${num(c.passed_manual)}</b></div><div><span>Failed</span><b>${num(c.failed)}</b></div>
      <div><span>Manual queued</span><b>${num(c.pending)}</b></div><div><span>Skipped</span><b>${num(c.skipped)}</b></div>${input === "csv" ? html`<div><span>Skip list · new</span><b>${num(csvSkip.skipped_existing)} · ${num(csvSkip.skipped_new)}</b></div>` : null}</div>
    ${ended ? html`<div class="row"><span class="sample">Success ${sum.success} · Failed ${sum.failed} (manual-queued counted as failed) · Skipped ${sum.skipped} · Rate ${sum.rate}</span><button class="btn" onClick=${() => navigator.clipboard?.writeText(summaryText(sum)).then(() => say("Summary copied"))}>Copy summary</button></div>` : null}
    ${pend.length && !busy && w ? html`<div class="verdict unk">${pend.length} need a manual capture (the API could not). <button class="btn wr" onClick=${() => manual(pend)}>Run manual capture</button></div>` : null}
    <div class="fil">${[["cards", `Results ${shown.length}`], ["table", `Table ${shown.length}`], ["log", `Log ${log.length}`]].map(([k, l]) => html`<button key=${k} aria-pressed=${view === k} onClick=${() => setView(k)}>${l}</button>`)}</div>
    ${view === "cards" ? html`<div class="waves">${shown.length ? shown.map(r => { const ok = r.outcome === "passed_api" || r.outcome === "passed_manual"; const src = `/ss/image/${encodeURIComponent(r.shopId)}`;
        return html`<div class="wave" key=${r.shopId}>${ok ? html`<a href=${src} target="_blank" rel="noopener"><img src=${src} alt=${r.shopId} loading="lazy" style="width:100%;border-radius:8px" onError=${e => { if (r.screenshotUrl && e.target.src !== r.screenshotUrl) e.target.src = r.screenshotUrl; else e.target.remove(); }} /></a>` : null}
          <b class="mono">${r.shopId}</b> <span class=${`chip ${OUTCOME[r.outcome]?.[0] ?? ""}`}>${OUTCOME[r.outcome]?.[1] ?? r.outcome}</span>
          ${r.apiReason ? html`<span class="sample">API: ${r.apiReason}</span>` : null}${r.manualReason ? html`<span class="sample">Manual: ${r.manualReason}</span>` : null}
          ${w ? actions(r) : null}</div>`; }) : html`<p class="sample">Run a screenshot job to see results.</p>`}</div>`
    : view === "table" ? html`<div class="scroll"><table><thead><tr><th>Shop</th><th>API</th><th>API failure</th><th>Manual</th><th>Manual failure</th><th>Outcome</th><th>Duration</th></tr></thead><tbody>
        ${shown.map(r => html`<tr key=${r.shopId}><td class="mono">${r.shopId}</td><td>${r.apiOutcome === "success" ? "✔" : r.apiOutcome === "failed" ? "✖" : "⏭"}</td><td>${r.apiReason || ""}</td>
          <td>${!r.manualOutcome ? "–" : r.manualOutcome === "success" ? "✔" : "✖"}</td><td>${r.manualReason || ""}</td><td><span class=${`chip ${OUTCOME[r.outcome]?.[0] ?? ""}`}>${OUTCOME[r.outcome]?.[1] ?? r.outcome}</span></td>
          <td>${r.apiDurationMs ? `${(r.apiDurationMs / 1000).toFixed(1)}s` : "–"}</td></tr>`)}</tbody></table></div>`
    : html`<pre aria-label="Screenshot log" style="max-height:50vh">${log.join("\n")}</pre>`}`;
}

function Storefront({ getJson, say, w, chromeReady }) {
  const [tab, setTab] = useState("tr");
  return html`
    <div class="fil" role="tablist" aria-label="Storefront testing">${STOREFRONT.map(([id, l]) => html`<button key=${id} role="tab" aria-selected=${tab === id} aria-pressed=${tab === id} onClick=${() => setTab(id)}>${l}</button>`)}
</div>
    <p class="sample">Local storefront QA — not part of MerchantPortal merchant issue detection.</p>
    ${tab === "ac" ? html`<${Accessibility} getJson=${getJson} say=${say} w=${w} />` : tab === "tr" ? html`<${TestRunner} getJson=${getJson} say=${say} w=${w} chromeReady=${chromeReady} />` : html`<${Screenshot} getJson=${getJson} say=${say} w=${w} />`}`;
}

export function Tools({ tool, setTool, seed, mailSeed, getJson, q, run, mode, say, review, act, open, Hold, chromeReady }) {
  const t = TOOLS.find(x => x.id === tool) ?? TOOLS[0];
  const w = !!mode && !mode.readOnly;
  const body = t.id === "check" ? html`<${CheckList} seed=${seed} say=${say} open=${open} />`
    : t.id === "hooks" ? html`<${Webhooks} say=${say} w=${w} Hold=${Hold} />`
    : t.id === "cov" ? html`<${Coverage} getJson=${getJson} say=${say} />`
    : t.id === "mail" ? html`<${Emails} getJson=${getJson} say=${say} w=${w} mailSeed=${mailSeed} />`
    : t.id === "audit" ? html`<${Audit} getJson=${getJson} say=${say} w=${w} review=${review} />`
    : t.id === "rfm" ? html`<${OffWaitlist} q=${q} run=${run} w=${w} review=${review} say=${say} chromeReady=${chromeReady} />`
    : t.id === "pre" ? html`<${PreOnb} q=${q} run=${run} w=${w} review=${review} act=${act} say=${say} />`
    : html`<${Storefront} getJson=${getJson} say=${say} w=${w} chromeReady=${chromeReady} />`;
  return html`<section class="view">
    <div class="bar"><h2>Tools</h2><span class="sample">Everything from the classic tabs, one click away</span></div>
    <div class="tools">${TOOLS.map(x => html`<button class="tool" key=${x.id} aria-pressed=${x.id === t.id} onClick=${() => setTool(x.id)} title=${`Classic tab: ${x.was}`}><b>${x.t} <span class=${`chip ${x.rw === "sends" ? "w" : "ok"}`} style="font-size:11px;margin-left:4px">${x.rw === "sends" ? "Sends" : "Read only"}</span></b><span>${x.d}</span></button>`)}</div>
    <div class="panel"><h3>${t.t}</h3><div class="sample">${t.d} Same rules and same routes as the classic “${t.was}”.</div>${body}</div>
  </section>`;
}
