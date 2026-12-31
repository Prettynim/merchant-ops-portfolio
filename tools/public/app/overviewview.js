// Parity 4c-2 — the Overview view: one screen, numbers in boxes, top-5 lists. overview.mjs decides; this draws. READS only.
import { h } from "preact";
import { useState, useEffect } from "preact/hooks";
import htm from "htm";
import { overviewModel } from "/next/overview.mjs";
import { clock } from "/next/fmt.mjs";
import { prevDays, provisional } from "/next/triage.mjs";

const html = htm.bind(h);
const C = { bad: "var(--bad)", warn: "var(--warn)", ok: "var(--ok)", acc: "var(--acc)", pur: "var(--rp-purple)", mute: "var(--mute)" };
const f = v => (v === null || v === undefined ? "–" : typeof v === "number" ? v.toLocaleString() : String(v));
const GETS = [["t", "/mcp/today"], ["j", "/mcp/journal"], ["f", "/mcp/failures"], ["ba", "/mcp/ba-upgrade"], ["ru", "/mcp/real-unsafe"],
  ["ro", "/mf/retrigger-outcomes?days=14"], ["cv", "/mcp/fix-queue/coverage?summary=1"]];

const Top = ({ rows, color, empty }) => {
  if (!rows.length) return html`<div class="sample ov-e">${empty}</div>`;
  const max = Math.max(1, ...rows.map(r => r.n));
  return rows.map(r => html`<div class="ov-r" title=${r.tip || r.lbl}><div class="ov-l">${r.chip ? html`<span class="ov-c">${r.chip}</span>` : null}${r.lbl}</div>
    <div class="ov-n">${f(r.n)}</div><div class="ov-b"><i style=${`width:${Math.max(3, Math.round(100 * r.n / max))}%;background:${C[color]}`}></i></div></div>`);
};
const Runs = ({ rows }) => html`<table class="rp-t rp-day"><thead><tr><th>Run</th><th>In scope</th><th>New</th><th>Resolved</th><th>Fire</th><th>Held</th></tr></thead>
  <tbody>${rows.map(r => html`<tr title=${r.population}><td>${r.dataset}</td><td class="n">${f(r.inScope)}</td><td class="n">${f(r.newT)}</td><td class="n">${f(r.resolved)}</td><td class="n">${f(r.fire)}</td><td class="n">${f(r.held)}</td></tr>`)}</tbody></table>`;
// 2026-12-19 UX review: a static explanation is `hint` (hover text); `sub` is only for a number or an UNKNOWN.
const Card = ({ title, sub, hint, href, link, children }) => html`<div class="rp-card ov-card"><div class="ov-h"><b title=${hint ?? ""}>${title}</b><span class=${/^UNKNOWN/.test(String(sub ?? "")) ? "chip unk" : "sample"}>${sub}</span>${href ? html`<a href=${href}>${link}</a>` : null}</div>${children}</div>`;

export function Overview({ getJson, status, open }) {
  const [src, setSrc] = useState({}), [at, setAt] = useState("");
  const load = () => {
    Promise.all(GETS.map(([k, u]) => getJson(u).then(r => [k, r.ok ? r.body : null], () => [k, null]))).then(async kv => {
      let pj = null;
      for (const d of prevDays()) { try { const r = await getJson(`/mcp/journal?date=${d}`); if (r.ok && (r.body?.entries || []).length) { pj = r.body; break; } if (!r.ok) break; } catch { break; } }
      setSrc({ ...Object.fromEntries(kv), pj }); setAt(clock(new Date()));
    });
  };
  useEffect(load, [status?.loadedAt, status?.hasIndex, status?.running]);
  const m = overviewModel(src), prov = provisional(status);
  return html`<section class="view ov">
    <div class="bar"><h2>Overview</h2><span class="sample">${m.dsName || "No run loaded"}${m.head ? ` · ${m.head}` : ""}${at ? ` · updated ${at}` : ""}
      <button class="btn sm" style="margin-left:8px" onClick=${load}>Refresh</button> <a class="btn sm" href="/mcp/export">Workbook</a></span></div>
    ${prov ? html`<div class="verdict unk">⟳ ${prov}</div>` : null}
    ${m.groups.map(g => html`<div class="ov-g"><div class="ov-gl"><b title=${g.sub ?? ""}>${g.label}</b></div><div class="ov-k">
      ${g.kpis.map(k => html`<a class=${`rp-kpi ov-kpi${k.v === null || k.v === "UNKNOWN" ? " unk" : ""}`} href=${k.go} style=${`--c:${C[k.c]}`}
        title=${(k.v === null ? "Not available — no run / index loaded for this number. " : "") + (k.tip || "")}>
        <div class="k-num">${k.v === "UNKNOWN" ? html`<span style="font-size:15px">UNKNOWN</span>` : f(k.v)}</div><div class="k-lbl">${k.label}</div>
        <div class=${`rp-ksub${k.alarm ? " ov-alarm" : ""}`}>${k.sub}</div></a>`)}</div></div>`)}
    <div class="rp-grid ov-3">
      <${Card} title="🔥 Top blockers" sub=${m.blockedN === null ? "" : `${f(m.blockedN)} merchants`} href="#/today" link="all →"><${Top} rows=${m.blockers} color="bad" empty=${m.blockEmpty} /></${Card}>
      <${Card} title="⚠ Top errors" sub=${m.errScope} href="#/report" link="all →"><${Top} rows=${m.errors} color="warn" empty=${m.errEmpty} /></${Card}>
      <${Card} title="🚧 What holds them" hint="BA gates · guardrail" href="#/today" link="fix →"><${Top} rows=${m.holds} color="pur" empty="Nothing held." /></${Card}>
    </div>
    <div class="rp-grid ov-2">
      <${Card} title="🆕 New today" hint="Worst blocker per merchant" href="#/today" link="Today →">
        ${m.newRows.length ? html`<table class="rp-t rp-wide"><tr><th>Merchant</th><th>State</th><th>Worst blocker</th><th>Pri</th></tr>${m.newRows.map(r => html`<tr title=${r.blocker}>
          <td><button class="lnk mono" onClick=${() => open(r.adID)}>${r.adID}</button></td><td>${r.state}</td><td>${r.step}</td><td>${r.pri}</td></tr>`)}</table>
          ${m.newMore ? html`<div class="sample">+${m.newMore} more — <a href="#/today">Today</a></div>` : null}` : html`<div class="sample ov-e">${m.newEmpty}</div>`}</${Card}>
      <${Card} title="🏃 Runs — today & previous day" hint="From the run journal · runs overlap — not summed" href="#/report" link="Report →">
        ${m.runs.length ? html`<${Runs} rows=${m.runs} />` : html`<div class="sample ov-e">No run finished today.</div>`}
        ${m.prevDay ? html`<div class="sample" style="margin-top:10px"><b>${m.prevDay}</b> — previous run-day, last run of the day</div><${Runs} rows=${m.prevRuns} />` : null}
        <div class="sample" style="margin-top:6px">${m.runsFoot}</div></${Card}>
      <${Card} title="🧭 Fix Queue coverage" sub=${m.cov.head} href="#/tools/cov" link="Coverage →">
        ${m.cov.ok ? html`<${Top} rows=${m.cov.top} color="bad" empty="✅ Every issue in the export is in a Fix Queue lane or named." />` : html`<div class="sample ov-e">Load and index a run to check coverage.</div>`}</${Card}>
      <${Card} title="🔬 Investigating" hint="Not routed yet — Stage 2 below Live is by design" href="#/tools/cov" link="Coverage →">
        ${m.cov.ok ? html`<${Top} rows=${m.cov.inv} color="pur" empty="Nothing under investigation." />` : html`<div class="sample ov-e">–</div>`}</${Card}>
    </div>
  </section>`;
}
