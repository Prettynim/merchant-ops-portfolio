// Parity 4d — the Details view: everything the classic MCP › 📊 All Details showed. The number tiles are the Report's
// (report.mjs tilesFrom, the same cards); details.mjs adds the tables, lists and notes. READS only.
import { h } from "preact";
import { useState, useEffect } from "preact/hooks";
import htm from "htm";
import { tilesFrom, shippedFlighting, txt } from "/next/report.mjs";
import { CardGrid, Rows } from "/next/reportview.js";
import { movement, baReadyTip, failuresModel, clarityModel, overnightModel, stateReadiness, statNotes, kStrip, LEGEND } from "/next/details.mjs";

const html = htm.bind(h);
const C = { bad: "var(--bad)", warn: "var(--warn)", ok: "var(--ok)", acc: "var(--acc)", pur: "var(--rp-purple)", mute: "var(--mute)" };
const f = v => (v === null || v === undefined ? "–" : typeof v === "number" ? v.toLocaleString() : String(v));
const GETS = [["last", "/mcp/last"], ["today", "/mcp/today"], ["ba", "/mcp/ba-upgrade"], ["sc", "/mcp/state-compare"], ["od", "/mcp/overnight-diff"],
  ["analytics", "/mcp/analytics-gaps?limit=200"], ["failures", "/mcp/failures"]];

const Tiles = ({ list }) => html`<div class="dt-k">${list.map(k => html`<div class=${`rp-kpi${k.v === null ? " unk" : ""}`} style=${`--c:${C[k.c] || C.mute}`} title=${k.tip || ""}>
  <div class="k-num">${f(k.v)}</div><div class="k-lbl">${k.label}</div>${k.sub ? html`<div class="rp-ksub">${k.sub}</div>` : null}</div>`)}</div>`;
// 2026-12-19 UX review ("too much wall of text"): each section is ONE line until opened — its title and its one-line answer.
const Sec = ({ title, sub, children }) => html`<details class="panel dt-s"><summary><h3>${title} ${sub ? html`<span class="sample">${sub}</span>` : null}</h3></summary>${children}</details>`;
const T2 = ({ head, rows, empty, cols }) => html`<div class="scroll"><table class="rp-t rp-wide dt-t"><thead><tr>${head.map(x => html`<th>${x}</th>`)}</tr></thead>
  <tbody>${rows.length ? rows : html`<tr><td colspan=${cols || head.length} class="sample">${empty}</td></tr>`}</tbody></table></div>`;

export function Details({ getJson, status, open }) {
  const [src, setSrc] = useState({}), [sel, setSel] = useState("__sf__"), [jsOpen, setJsOpen] = useState(true);
  const load = () => { for (const [k, u] of GETS) getJson(u).then(r => setSrc(s => ({ ...s, [k]: r.ok ? r.body : null })), () => setSrc(s => ({ ...s, [k]: null }))); };
  useEffect(load, [status?.loadedAt, status?.hasIndex]);
  const T = tilesFrom(src), ix = src.last?.index?.stats ?? null;
  const mv = movement(src.sc, src.ba), fx = failuresModel(src.failures), cl = clarityModel(src.analytics), od = overnightModel(src.od);
  const sr = stateReadiness(ix?.stateReadiness, sel, shippedFlighting), notes = statNotes(ix), ks = kStrip(src.last);
  const ba = src.ba;
  return html`<section class="view dt">
    <div class="bar"><h2>Run statistics (advanced)</h2><span class="sample" title="The loaded run, every panel of the classic 📊 All Details — UNKNOWN until a run is loaded">Every number of the loaded run — open a section
      <button class="btn sm" style="margin-left:8px" onClick=${load}>Refresh</button> <a class="btn sm" href="/mcp/export">Workbook</a></span></div>
    ${!src.last?.parsed ? html`<div class="verdict unk">No dataset loaded — run a pull or upload a workbook. Nothing below is a verdict yet.</div>` : null}
    ${ks ? html`<${Tiles} list=${ks} />` : null}
    <${Sec} title="Since yesterday" sub=${od.caption}>
      <${Tiles} list=${[["Live enrichment missing/failed", "warn"], ["…new since yesterday", "bad"], ["…cleared", "ok"], [od.label, "pur"]].map(([label, c], i) => ({ label, c, v: od.vals[i] }))} /></${Sec}>
    <${Sec} title="All counts" sub="the classic cards"><div class="rp-grid"><${CardGrid} T=${T} /></div></${Sec}>
    <${Sec} title="Reading the colours"><div class="dt-leg"><b>${LEGEND.title}</b>${LEGEND.rows.map(([c, h1, body]) => html`<div><span class="rp-dot" style=${`background:${C[c]}`}></span><b>${h1}</b> ${body}</div>`)}</div></${Sec}>
    <${Sec} title="Readiness by state" sub=${sr ? "test verdict · not run split by enrichment" : "index run only — UNKNOWN until one has run"}>
      ${sr ? html`<div class="row"><label class="sample">State <select value=${sel} onChange=${e => setSel(e.target.value)}><option value="__sf__">Shipped + Flighting</option><option value="__all__">All merchants</option>
          ${sr.states.map(s => html`<option value=${s}>${s}</option>`)}</select></label></div>
        <${Tiles} list=${[{ label: "Total", v: sr.total, c: "acc" }, { label: "Test Passed", v: sr.pass, c: "ok" }, { label: "Test Failed", v: sr.fail, c: "bad", sub: sr.js }, { label: "Not Run", v: sr.notRun, c: "warn" }]} />
        <div class="sample">Not Run — Enrichment</div><${Tiles} list=${sr.enr.map(([label, v, c]) => ({ label, v, c }))} />` : null}</${Sec}>
    <${Sec} title="Test Failed — notes and the JS-disabled list" sub=${notes.tf ?? "not reported by this run (UNKNOWN)"}>
      ${notes.jsRows ? html`<button class="btn sm" onClick=${() => setJsOpen(o => !o)}>${jsOpen ? "Hide" : "Show"} ${notes.jsRows.length} JS-disabled merchant(s)</button>
        ${jsOpen ? html`<div class="dt-scroll"><${T2} head=${["adID", "State", "Last test", "Why (failure timeline)"]} empty="No Test Failed merchant has JS disabled."
          rows=${notes.jsRows.map(r => html`<tr><td><button class="lnk mono" onClick=${() => open(r.adID)}>${r.adID}</button></td><td>${r.state}</td><td>${r.at}</td><td class="sample">${r.why}</td></tr>`)} /></div>` : null}` : null}
      <div class="sample" style="margin-top:6px"><b>Missing steps:</b> ${notes.ms ?? "not reported (UNKNOWN)"}<br /><b>Safety cleared, not progressed:</b> ${notes.sc ?? "not reported (UNKNOWN)"}</div></${Sec}>
    <${Sec} title="📦 Shipped on MCP → BA upgrade" sub=${mv.when}>
      ${mv.unverified ? html`<div class="verdict warn">Experience column missing — MCP membership UNVERIFIED for these counts.</div>` : null}
      <${Tiles} list=${[{ label: "Shipped on MCP", v: txt(T, "mcp-sc-shipped") === "–" ? null : txt(T, "mcp-sc-shipped"), c: "acc", sub: txt(T, "mcp-sc-shipped-d") === "–" ? "" : txt(T, "mcp-sc-shipped-d") },
        { label: "Ready to upgrade", v: ba?.hasRun ? (ba.ready ? ba.ready.actionable : ba.readyToUpgrade) : null, c: "ok", sub: ba?.hasRun && ba.ready ? "actionable only" : "all gates green", tip: baReadyTip(ba?.hasRun ? ba.ready : null, ba?.readyToUpgrade) },
        { label: "Blocked", v: ba?.hasRun ? ba.blocked : null, c: "bad", sub: ba?.hasRun ? `🔧 ${ba.blockedOurs} ours · ⛔ ${ba.blockedClient} client` : "run the index" }]} />
      <${T2} head=${["Shipped movement since yesterday", ""]} empty=${mv.when} rows=${mv.rows.map(r => html`<tr title=${r.hint}><td>${r.l}</td><td class="n">${f(r.v)}</td></tr>`)
        .concat(mv.rows.length ? [html`<tr style="font-weight:600"><td>Shipped now (per snapshot)</td><td class="n">${f(mv.total)}</td></tr>`] : [])} /></${Sec}>
    <${Sec} title="🚧 What's preventing the BA upgrade" sub=${fx.when}>
      <${Rows} rows=${T.rows.gates} cols="5" />
      <div class="dt-two"><div><div class="sample">By owner — who unblocks it</div><${T2} head=${["Owner", "Stores", "Failures", "Action"]} empty=${fx.ran ? "No step failures in the last run." : "Run the index to populate."}
          rows=${fx.owners.map(o => html`<tr><td style=${`color:${o.ours ? C.acc : C.pur}`}>${o.ours ? "🔧 " : "⛔ "}${o.owner}</td><td class="n">${f(o.merchants)}</td><td class="n sample">${f(o.failures)}</td><td class="sample">${o.action}</td></tr>`)
            .concat(fx.overlap ? [html`<tr><td colspan="4" class="sample">${fx.overlap}</td></tr>`] : [])} /></div>
        <div><div class="sample">By step — biggest blast radius first</div><${T2} head=${["Step", "Merchants", "Top error"]} empty=${fx.ran ? "No step failures in the last run." : "Run the index to populate."}
          rows=${fx.steps.map(s => html`<tr title=${s.sample}><td>${s.step}</td><td class="n">${f(s.merchants)}</td><td class="sample">${s.top}${s.more ? html` <span style="color:var(--warn)">(+${s.more} other)</span>` : null}</td></tr>`)} /></div></div>
      <div class="sample">Top errors — exact text, with counts</div><${T2} head=${["Merchants", "Step", "Error", "Owner"]} empty=${fx.ran ? "No errors in the last run." : "Run the index to populate."}
        rows=${fx.errors.map(e => html`<tr title=${e.sample}><td class="n">${f(e.merchants)}</td><td>${e.step}</td><td class="sample">${e.error}</td><td class="sample">${e.owner}</td></tr>`)} /></${Sec}>
    <${Sec} title="Analytics project link" sub=${cl.note}>
      <${Tiles} list=${[["No Analytics project (in scope)", "warn"], ["Carved-out gaps (counted)", "mute"], ["Link UNKNOWN", "mute"], ["Linked", "ok"]].map(([label, c], i) => ({ label, c, v: cl.kpis[i] }))} />
      ${cl.ready ? html`<${T2} head=${["adID", "Link", "Band", "Status"]} empty="Every in-scope merchant in this dataset carries a Analytics project."
        rows=${cl.rows.map(r => html`<tr title=${r.reason}><td><button class="lnk mono" onClick=${() => open(r.adID)}>${r.adID}</button></td><td style=${r.state === "MISSING" ? "color:var(--warn)" : ""}>${r.state}</td><td class="sample">${r.band}</td><td class="sample">${r.status}</td></tr>`)} />` : null}</${Sec}>
  </section>`;
}
