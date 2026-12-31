// The Daily Report view (parity 4c-1) — the classic 📸 Report, from the same server answers (report.mjs decides
// every number; this file only draws them). Copy for Teams and Save as image produce the classic output.
// READS only, through the getJson it is given; the one POST (Verify now, a read-only webhook re-check) is in writes.mjs.
import { h } from "preact";
import { useState, useEffect, useRef } from "preact/hooks";
import htm from "htm";
import { tilesFrom, txt, num, reportModel, teamsReport, CARDS, E2_ROWS, pngName } from "/next/report.mjs";
import { verifyRetrig } from "/next/writes.mjs";
import { when, clock } from "/next/fmt.mjs";

const html = htm.bind(h);
const C = { accent: "var(--acc)", green: "var(--ok)", red: "var(--bad)", orange: "var(--warn)", cyan: "var(--rp-cyan)", purple: "var(--rp-purple)", muted: "var(--mute)", unk: "var(--unk)" };
const col = c => C[c] || C.muted;
const v = x => (x === null || x === undefined ? "–" : Number(x).toLocaleString());

const Tbl = ({ T, rows, bars }) => {
  const vals = rows.map(([, id]) => num(T, id)), max = Math.max(1, ...vals.filter(x => x !== null).map(Math.abs));
  return html`<table class="rp-t">${rows.map(([l, id, c], i) => html`<tr key=${id}><td>${l}</td>
    ${bars ? html`<td class="rp-bc"><div class="rp-b" style=${`width:${vals[i] === null ? 0 : Math.round(Math.abs(vals[i]) / max * 100)}%;background:${col(c)}`}></div></td>` : null}
    <td class="n" style=${c ? `color:${col(c)}` : ""}>${txt(T, id)}</td></tr>`)}</table>`;
};
const Card = ({ title, span, children }) => html`<div class=${`rp-card${span ? " rp-span2" : ""}`}><div class="rp-h">${title}</div>${children}</div>`;
const NoData = ({ msg }) => html`<div class="rp-m" style="padding:14px 4px;text-align:center">${msg}</div>`;

/** Donut: any null part ⇒ UNKNOWN, never a partial ring. */
function Donut({ parts, center, sub }) {
  if (parts.some(p => p[1] === null)) return html`<${NoData} msg="Not loaded yet — fills in after the index run (needs the Shipped → BA numbers)." />`;
  const tot = parts.reduce((a, p) => a + p[1], 0);
  if (!tot) return html`<${NoData} msg="0 merchants" />`;
  const R = 34, L = 2 * Math.PI * R; let off = 0;
  return html`<div class="rp-donut"><svg viewBox="0 0 90 90" width="96" height="96"><circle r=${R} cx="45" cy="45" fill="none" stroke="var(--line)" stroke-width="13" />
    ${parts.map(([, x, c]) => { const len = x / tot * L, a = html`<circle r=${R} cx="45" cy="45" fill="none" stroke=${col(c)} stroke-width="13" stroke-dasharray=${`${len} ${L - len}`} stroke-dashoffset=${-off} transform="rotate(-90 45 45)" />`; off += len; return a; })}
    <text x="45" y="47" text-anchor="middle" font-size="15" font-weight="700" fill="var(--ink)">${center}</text><text x="45" y="59" text-anchor="middle" font-size="8" fill="var(--mute)">${sub}</text></svg>
    <div class="rp-leg">${parts.map(([l, x, c]) => html`<div><span class="rp-dot" style=${`background:${col(c)}`}></span>${l} <b>${x}</b> <span class="rp-m">${Math.round(x / tot * 100)}%</span></div>`)}</div></div>`;
}
/** One stacked bar per row; a null segment ⇒ that row is UNKNOWN. */
function Stacks({ rows, legend }) {
  const tots = rows.map(([, segs]) => (segs.some(x => x[1] === null) ? null : segs.reduce((a, x) => a + x[1], 0)));
  const max = Math.max(1, ...tots.filter(t => t !== null));
  return html`${rows.map(([l, segs], i) => html`<div class="rp-srow"><span class="rp-sl">${l}</span><div class=${`rp-st${tots[i] === null ? " unkfill" : ""}`} title=${tots[i] === null ? "Not read — UNKNOWN" : ""}>
      ${tots[i] === null ? null : segs.map(([sl, x, c]) => (x ? html`<div title=${`${sl}: ${x}`} style=${`width:${x / max * 100}%;background:${col(c)}`}></div>` : null))}
    </div><span class="rp-sn">${tots[i] === null ? "UNKNOWN" : tots[i]}</span></div>`)}
    <div class="rp-m" style="margin-top:3px">${legend.map(([l, c]) => html`<span><span class="rp-dot" style=${`background:${col(c)}`}></span>${l} </span>`)}</div>`;
}
/** 14-day trend — a day with no snapshot is a GAP in the line, never 0. */
function Trend({ pts }) {
  if (!pts) return html`<${NoData} msg="Loading the trend…" />`;
  if (!pts.length) return html`<${NoData} msg="No trend yet — no daily snapshots on disk." />`;
  const ok = x => x !== null && x !== undefined;
  const series = [["MCP blocked", "blocked", "red"], ["Shipped", "shipped", "cyan"]].filter(([, k]) => pts.some(p => ok(p[k])));
  if (!series.length) return html`<${NoData} msg=${`No readable snapshot in the last ${pts.length} days.`} />`;
  const W = 900, H = 120, Lp = 34, B = 16, Tp = 6;
  const max = Math.max(1, ...series.flatMap(([, k]) => pts.map(p => p[k] || 0)));
  const x = i => Lp + (pts.length === 1 ? (W - Lp) / 2 : i * (W - Lp - 6) / (pts.length - 1)), y = q => Tp + (H - Tp - B) * (1 - q / max);
  const step = Math.ceil(pts.length / 7), gaps = pts.filter(p => p.mcp === null).length;
  return html`<svg viewBox=${`0 0 ${W} ${H}`} width="100%" style="display:block;max-height:130px">
    ${[0, 0.5, 1].map(f => html`<line x1=${Lp} x2=${W} y1=${y(max * f)} y2=${y(max * f)} stroke="var(--line)" stroke-dasharray="2 3" /><text x=${Lp - 3} y=${y(max * f) + 3} text-anchor="end" font-size="10" fill="var(--mute)">${Math.round(max * f)}</text>`)}
    ${series.map(([, k, c]) => { let d = "", pen = false; pts.forEach((p, i) => { if (!ok(p[k])) { pen = false; return; } d += `${pen ? "L" : "M"}${x(i).toFixed(1)} ${y(p[k]).toFixed(1)} `; pen = true; });
      return html`<path d=${d} fill="none" stroke=${col(c)} stroke-width="1.6" />${pts.map((p, i) => (ok(p[k]) ? html`<circle cx=${x(i).toFixed(1)} cy=${y(p[k]).toFixed(1)} r="2" fill=${col(c)}><title>${p.day} · ${p[k]}</title></circle>` : null))}`; })}
    ${pts.map((p, i) => (i % step === 0 || i === pts.length - 1 ? html`<text x=${x(i)} y=${H - 3} text-anchor=${i === pts.length - 1 ? "end" : i === 0 ? "start" : "middle"} font-size="10" fill="var(--mute)">${p.day.slice(5)}${p.carried ? "*" : ""}</text>` : null))}</svg>
    <div class="rp-m">${series.map(([l, , c]) => html`<span><span class="rp-dot" style=${`background:${col(c)}`}></span>${l} </span>`)}${gaps ? ` · ${gaps} day(s) with no snapshot = gap, not 0` : ""}${pts.some(p => p.carried) ? " · * split run (some states carried)" : ""}</div>`;
}

/** Today's work — every dataset that finished today. Runs OVERLAP, so the columns are never summed. */
function DayWork({ j }) {
  if (!j) return html`<${NoData} msg="Loading today's runs…" />`;
  if (j.error) return html`<${NoData} msg=${`Today's runs could not be read — UNKNOWN (${j.error})`} />`;
  const es = j.entries || [];
  if (!es.length) return html`<${NoData} msg="No run has finished today yet — every finished run (MCP, split, non-MCP) is listed here." />`;
  const u = j.uniqueMerchants || {}, maxScope = Math.max(1, ...es.map(e => e.n.inScope || 0));
  const head = ["Run", "When", "Mix", "In scope", "Merch.-side", "Tests P / F / Not run", "Enrich failed", "PI failed", "Steps to fire", "Held", "BA ready", "Webhooks missing", "New", "Carried", "Resolved"];
  const tests = n => [n.testPass, n.testFail, n.testNotRun].some(x => x === null || x === undefined) ? html`<span class="chip unk">UNKNOWN</span>`
    : html`<span class="rp-st" style="height:9px;min-width:90px" title=${`Passed ${n.testPass} · Failed ${n.testFail} · Not run ${n.testNotRun}`}>${[[n.testPass, "green"], [n.testFail, "red"], [n.testNotRun, "orange"]]
      .map(([x, c]) => (x ? html`<div style=${`width:${x / Math.max(1, n.testPass + n.testFail + n.testNotRun) * 100}%;background:${col(c)}`}></div>` : null))}</span><span class="rp-m">${v(n.testPass)} / ${v(n.testFail)} / ${v(n.testNotRun)}</span>`;
  const mix = e => { const x = e.experience || {}; return x.unknown ? html`<span class="rp-m" title="No Experience column — membership UNVERIFIABLE">${v(x.unknown)} unverified</span>`
    : html`${x.mcp ? html`<span style=${`color:${col("cyan")}`}>MCP ${v(x.mcp)}</span>` : null}${x.mcp && x.nonMcp ? " · " : ""}${x.nonMcp ? html`<span style=${`color:${col("purple")}`}>non-MCP ${v(x.nonMcp)}</span>` : null}${!x.mcp && !x.nonMcp ? "–" : ""}`; };
  const nb = (x, ok) => (ok ? html`<td class="n">${v(x)}</td>` : html`<td class="n rp-m unkfill" title="This population keeps no day-over-day baseline — UNKNOWN, not 0">no baseline</td>`);
  const n = (x, c) => html`<td class="n" style=${c ? `color:${col(c)}` : ""}>${v(x)}</td>`;
  return html`<div class="rp-m" style="margin-bottom:3px" title="Runs overlap, so each row is its own run and the columns are NOT summed. Merchants = distinct across today's runs."><b>${es.length}</b> run(s) today · <b>${v(u.total)}</b> merchants
      (<span style=${`color:${col("cyan")}`}>MCP ${v(u.mcp)}</span> · <span style=${`color:${col("purple")}`}>non-MCP ${v(u.nonMcp)}</span>${u.unknown ? ` · unverified ${v(u.unknown)}` : ""})</div>
    <div class="scroll"><table class="rp-t rp-day"><thead><tr>${head.map(x => html`<th>${x}</th>`)}</tr></thead><tbody>${es.map(e => html`<tr key=${e.dataset} title=${e.population || ""}>
      <td>${e.dataset}${e.runs > 1 ? html` <span class="rp-m">×${e.runs}</span>` : null}</td><td class="rp-m">${clock(e.ts)}</td><td>${mix(e)}</td>
      <td class="n"><span class="rp-b" style=${`display:inline-block;width:${Math.round((e.n.inScope || 0) / maxScope * 60)}px;background:${col("accent")};margin-right:4px`}></span>${v(e.n.inScope)}</td>
      ${n(e.n.merchantBlocked, "red")}<td>${tests(e.n)}</td>${n(e.n.enrFailed, "red")}${n(e.n.piFailed, "red")}${n(e.today.fireNow, "cyan")}${n(e.today.held, "purple")}
      ${n(e.n.baReady, "green")}${n(e.n.webhookMissing, "orange")}${nb(e.today.newToday, e.today.baselineKnown)}${n(e.today.carried, "orange")}${nb(e.today.resolved, e.today.baselineKnown)}</tr>`)}</tbody></table></div>`;
}

/** Retriggers → resolved. "Not verified" is its own column, never folded into resolved. */
function Retrig({ r, days, setDays, verify, busy, canVerify }) {
  if (!r) return html`<${NoData} msg="Loading the retrigger ledger…" />`;
  if (r.error) return html`<${NoData} msg=${`Could not read retrigger outcomes: ${r.error}`} />`;
  const t = r.total, p = (a, b) => (b ? `${Math.round(a / b * 100)}%` : "–");
  const max = Math.max(1, ...r.days.map(d => d.merchants));
  const K = { webhooks: "WH", brandvoice: "BV", safety: "Safety", onboarding: "Steps" };
  return html`<div class="rp-m" style="margin-bottom:4px;display:flex;gap:10px;align-items:center;flex-wrap:wrap">
      <span><b>${v(t.merchants)}</b> merchants retriggered · <b style=${`color:${col("green")}`}>${v(t.resolved)}</b> resolved (${p(t.resolved, t.merchants)}) ·
        <b style=${`color:${col("red")}`}>${v(t.stillMissing)}</b> still missing · <b style=${`color:${col("orange")}`}>${v(t.left)}</b> left the pull · <b>${v(t.notVerified)}</b> not verified</span>
      <span>last check: ${r.lastVerifiedAt ? when(r.lastVerifiedAt) : "never"}</span>
      <span class="rp-tools" style="margin-left:auto;display:flex;gap:4px"><select aria-label="Days" value=${days} onChange=${e => setDays(Number(e.target.value))}>${[7, 14, 30, 60].map(n => html`<option value=${n}>${n} days</option>`)}</select>
        ${canVerify ? html`<button class="btn" disabled=${busy} onClick=${verify} title="Read-only: re-checks the webhooks of every merchant retriggered in this window">${busy ? "Checking…" : "Verify now"}</button>` : null}
        <a class="btn" href=${`/mf/retrigger-outcomes/export?days=${days}`}>Excel</a></span></div>
    ${r.days.length ? html`<div class="scroll"><table class="rp-t rp-day"><thead><tr>${["Day", "Outcome", "Kinds", "Retriggered", "Resolved", "Still missing", "Left pull", "Not verified", "Fix rate"].map(x => html`<th>${x}</th>`)}</tr></thead>
      <tbody>${r.days.map(d => html`<tr key=${d.day}><td>${d.day}</td><td><span class="rp-st" style=${`height:9px;width:${Math.max(4, d.merchants / max * 140)}px`}>${[[d.resolved, "green"], [d.stillMissing, "red"], [d.left, "orange"], [d.notVerified, "muted"]]
        .map(([x, c]) => (x ? html`<div style=${`width:${x / d.merchants * 100}%;background:${col(c)}`}></div>` : null))}</span></td>
        <td class="rp-m">${["webhooks", "brandvoice", "safety", "onboarding"].filter(k => d.byKind[k]).map(k => `${K[k]} ${v(d.byKind[k])}`).join(" · ")}</td>
        <td class="n">${v(d.merchants)}</td><td class="n" style=${`color:${col("green")}`}>${v(d.resolved)}</td><td class="n" style=${`color:${col("red")}`}>${v(d.stillMissing)}</td>
        <td class="n" style=${`color:${col("orange")}`}>${v(d.left)}</td><td class="n rp-m">${v(d.notVerified)}</td><td class="n">${p(d.resolved, d.resolved + d.stillMissing)}</td></tr>`)}</tbody></table></div>`
      : html`<${NoData} msg=${`No retrigger recorded in the last ${days} days.`} />`}`;
}

/** The eight table cards (Scope · Shipped → BA · Daily change · Readiness · Tests · Steps & safety · Verification · BA blockers) — shared with Details. */
export const CardGrid = ({ T }) => html`${CARDS.map(([title, rows, bars, extra]) => html`<${Card} key=${title} title=${title}><${Tbl} T=${T} rows=${rows} bars=${!!bars} />
        ${Array.isArray(extra) ? html`<div class="rp-h2">${extra[0]}</div><${Tbl} T=${T} rows=${extra[1]} bars />` : null}
        ${extra === "e2" ? html`<div class="rp-h2">Enrichment · Failed / In prog / Missing</div><table class="rp-t">${E2_ROWS.map(([l, k]) => html`<tr><td>${l}</td>
          <td class="n" style=${`color:${col("red")}`}>${txt(T, `mcp-e2g-${k}-fail`)}</td><td class="n" style=${`color:${col("cyan")}`}>${txt(T, `mcp-e2g-${k}-prog`)}</td><td class="n" style=${`color:${col("orange")}`}>${txt(T, `mcp-e2g-${k}-miss`)}</td></tr>`)}</table>` : null}
        ${extra === "onb" ? html`<div class="rp-h2">Onboarding errors by state</div><div class="rp-m">${txt(T, "mcp-onb-row")}</div>` : null}</${Card}>`)}`;

export const Rows = ({ rows, cols }) => html`<table class="rp-t rp-wide">${!rows.length ? html`<tr><td class="rp-m">Not loaded — no dataset parsed (UNKNOWN).</td></tr>`
  : rows.map((r, i) => (r.note ? html`<tr key=${i}><td colspan=${cols} style=${`color:${r.tone ? col(r.tone) : "var(--mute)"}`}>${r.note}</td></tr>`
    : html`<tr key=${i} style=${r.total ? "font-weight:600" : ""}>${r.cells.map((c, k) => html`<td class=${typeof c === "number" ? "n" : ""} style=${k === 0 && r.tone ? `color:${col(r.tone)}` : ""}>${c}</td>`)}</tr>`))}</table>`;

const GETS = [["last", "/mcp/last"], ["today", "/mcp/today"], ["ba", "/mcp/ba-upgrade"], ["sc", "/mcp/state-compare"], ["od", "/mcp/overnight-diff"],
  ["analytics", "/mcp/analytics-gaps?limit=1"], ["failures", "/mcp/failures"], ["journal", "/mcp/journal"]];

/** The image: the Report element + the page's own CSS in an SVG foreignObject → canvas at 2× → PNG (the classic reportPng). */
async function savePng(el, say) {
  const css = [...document.styleSheets].flatMap(s => { try { return [...s.cssRules].map(r => r.cssText); } catch { return []; } }).join("\n") + "*{animation:none!important;transition:none!important}";
  const clone = el.cloneNode(true);
  clone.querySelectorAll("button,input,select,textarea,.rp-tools").forEach(n => n.remove());
  const probe = document.createElement("div");
  probe.style.cssText = "position:fixed;left:-20000px;top:0;width:1000px"; probe.className = "rp-img"; probe.appendChild(clone); document.body.appendChild(probe);
  const w = Math.max(1000, Math.ceil(probe.scrollWidth)), hgt = Math.ceil(probe.scrollHeight);
  probe.remove();
  const xml = t => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const cs = getComputedStyle(document.documentElement);
  const vars = [...new Set(css.match(/--[\w-]+(?=\s*:)/g) || [])].map(k => [k, cs.getPropertyValue(k).trim()]).filter(([, x]) => x).map(([k, x]) => `${k}:${x}`).join(";");
  const svg = `<svg xmlns="https://example.invalid" width="${w}" height="${hgt}"><foreignObject width="100%" height="100%"><div xmlns="https://example.invalid" class="rp-img" style="${xml(vars).replace(/"/g, "&quot;")};color-scheme:${cs.colorScheme || "light"};background:var(--bg);color:var(--ink);font-family:Inter,system-ui,sans-serif;width:${w}px">`
    + `<style>${xml(css)}</style>${new XMLSerializer().serializeToString(clone)}</div></foreignObject></svg>`;
  const img = new Image();
  img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
  try { await img.decode(); } catch { say("Could not draw the report as an image in this browser."); return; }
  const cv = document.createElement("canvas"); cv.width = w * 2; cv.height = hgt * 2;
  const ctx = cv.getContext("2d"); ctx.fillStyle = getComputedStyle(document.body).backgroundColor || "#fff"; ctx.fillRect(0, 0, cv.width, cv.height); ctx.scale(2, 2); ctx.drawImage(img, 0, 0);
  cv.toBlob(b => {
    if (!b) { say("Could not save the image in this browser."); return; }
    const a = document.createElement("a"); a.href = URL.createObjectURL(b); a.download = pngName(); a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000); say(`Saved ${pngName()}`);
  }, "image/png");
}

/** 🔔 Alerts on the daily counts — GET /mcp/alerts (alerts.ts). The server decides every state; this only lists them.
 *  Firing rows first; UNKNOWN in words (striped); counts the run does not take are named. Nothing is sent anywhere. */
function Alerts({ getJson, tick }) {
  const [r, setR] = useState(null);
  useEffect(() => { getJson("/mcp/alerts").then(x => setR(x.ok ? x.body : { error: x.body?.error || `HTTP ${x.status}` }), e => setR({ error: String(e) })); }, [tick]);
  const fire = (r?.rows ?? []).filter(x => x.state !== "ok" && x.state !== "unknown"), unk = (r?.rows ?? []).filter(x => x.state === "unknown");
  return html`<div class="rp-card rp-daycard"><div class="rp-h" title=${`A count that ROSE since its last run-day, or reached a limit set in hub.env (ALERT_…; none set ⇒ the rise rule only)${r?.prevDay ? ` — each run vs its own run on ${r.prevDay}` : ""}`}>🔔 Alerts${r?.prevDay ? html` <span class="rp-m">vs ${r.prevDay}</span>` : ""}</div>
    ${!r ? html`<div class="rp-m">Reading the journal…</div>` : r.error ? html`<div class="rp-m">Alerts could not be read — UNKNOWN (${r.error})</div>`
      : r.noRun ? html`<div class="rp-m">No run today — alerts UNKNOWN, not "quiet". Run today's pull.</div>`
      // Folded (2026-12-29, ops: "Alert keep getting bigger … not important when we report"): one line with the counts —
      // UNKNOWN and NOT COUNTED still named there — the list opens on a click. Not part of the copied Teams text.
      : html`<details class="rp-alerts-d"><summary class="rp-m">${fire.length ? `${fire.length} alert(s)` : "No alert"}${unk.length ? ` · ${unk.length} UNKNOWN` : ""}${r.notCounted?.length ? ` · ${r.notCounted.length} not counted` : ""}${fire.length + unk.length + (r.notCounted?.length ?? 0) ? " — show" : ""}</summary>
        <ul class="rp-alerts">${fire.map(x => html`<li class="alert-fire"><b>${x.dataset}</b> · ${x.label}: <b>${x.value}</b> — ${x.why}</li>`)}
          ${unk.map(x => html`<li class="unk">${x.dataset} · ${x.label}: UNKNOWN — ${x.why}</li>`)}
          ${(r.notCounted ?? []).map(n => html`<li class="unk">${n.label}: NOT COUNTED — ${n.why}</li>`)}</ul></details>`}</div>`;
}

/** 📄 The day (or the week), in text — GET /mcp/daily-report | /mcp/weekly-report (daily-report.ts · weekly-report.ts).
 *  The server builds every number and both texts; this only shows them. The week counts DISTINCT merchants. */
function DayReport({ getJson, say, tick }) {
  const [r, setR] = useState(null), [span, setSpan] = useState("day");
  const url = span === "week" ? "/mcp/weekly-report" : "/mcp/daily-report";
  useEffect(() => { setR(null); (span === "week" ? getJson("/mcp/weekly-report") : getJson("/mcp/daily-report")).then(x => setR(x.ok ? x.body : { error: x.body?.error || `HTTP ${x.status}` }), e => setR({ error: String(e) })); }, [tick, span]);
  const what = span === "week" ? "Week" : "Day";
  const copy = async () => {
    if (!r?.text) return;
    try { await navigator.clipboard.write([new ClipboardItem({ "text/html": new Blob([r.html], { type: "text/html" }), "text/plain": new Blob([r.text], { type: "text/plain" }) })]); say(`${what} report copied — paste into Teams`); }
    catch { try { await navigator.clipboard.writeText(r.text); say(`${what} report copied as plain text`); } catch { say("Could not copy — the browser blocked the clipboard"); } }
  };
  return html`<div class="rp-card rp-daycard rp-dayrep"><div class="rp-h" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">📄 ${r?.title ? `Merchant Issue Detection — ${r.title}` : span === "week" ? "The week, in text" : "The day, in text"}
      <span style="margin-left:auto;display:flex;gap:6px">
        <select aria-label="Report period" value=${span} onChange=${e => setSpan(e.target.value)} title="Daily = one day. Weekly = the last 7 days, distinct merchants — never a sum of days">
          <option value="day">Daily</option><option value="week">Weekly</option></select>
        <button class="btn p" onClick=${copy} disabled=${!r?.text} title=${span === "week" ? "Runs · issues cleared · sends · retriggers · MCP list · still blocked — 7 days, distinct merchants, no adIDs" : "Census · runs · sends by state · retriggers · upgraded · still blocked — one day, no adIDs"}>${span === "week" ? "Copy week report" : "Copy day report"}</button>
        <a class="btn" href=${`${url}.xlsx`} title="The same report as Excel, one sheet per section">Excel</a></span></div>
    ${!r ? html`<div class="rp-m">Reading the ${span}…</div>` : r.error ? html`<div class="rp-m">${what} report could not be read — UNKNOWN (${r.error})</div>`
      // What Copy pastes into Teams, drawn from the server's own tables (2026-12-29) — built as elements, never as markup.
      : r.tables ? html`<details class="rp-textd" open><summary>The report, as it pastes into Teams</summary><div class="rp-dayhtml">
          ${r.tables.map(t => html`<p><b>${t.title}</b></p>${t.rows.length ? html`<table><thead><tr>${t.head.map(c => html`<th>${c}</th>`)}</tr></thead>
            <tbody>${t.rows.map(row => html`<tr>${row.map((c, i) => html`<td class=${i && /^[\d,]+( |$)|^UNKNOWN|^—$/.test(c) ? "n" : ""}>${i ? c : html`<b>${c}</b>`}</td>`)}</tr>`)}</tbody></table>`
            : html`<p>${t.empty ?? ""}</p>`}${(t.notes ?? []).map(x => html`<p class="rp-m"><i>${x}</i></p>`)}`)}</div>
        <details class="rp-textd"><summary>Plain text</summary><pre class="rp-daytext">${r.text}</pre></details></details>`
      : html`<details class="rp-textd"><summary>Show the report text</summary><pre class="rp-daytext">${r.text}</pre></details>`}</div>`;
}

export function Report({ getJson, status, mode, say }) {
  const [src, setSrc] = useState({}), [trend, setTrend] = useState(null), [retrig, setRetrig] = useState(null), [days, setDays] = useState(14), [busy, setBusy] = useState(false), [pop, setPop] = useState("");
  const box = useRef(null), [dayTick, setDayTick] = useState(0);
  const load = () => {
    setDayTick(t => t + 1);
    for (const [k, u] of GETS) getJson(u).then(r => setSrc(s => ({ ...s, [k]: r.ok ? r.body : (k === "journal" ? { error: `HTTP ${r.status}` } : null) })), () => setSrc(s => ({ ...s, [k]: null })));
    getJson("/mcp/trend?days=14").then(r => setTrend(r.ok ? r.body.points || [] : []), () => setTrend([]));
  };
  const loadRetrig = d => getJson(`/mf/retrigger-outcomes?days=${d}`).then(r => setRetrig(r.ok ? r.body : { error: r.body?.error || `HTTP ${r.status}` }), e => setRetrig({ error: String(e) }));
  useEffect(load, [status?.loadedAt, status?.hasIndex]);
  useEffect(() => { loadRetrig(days); }, [days]);
  useEffect(() => { getJson("/mcp/datasets").then(r => { const d = (r.body?.datasets ?? []).find(x => x.label === status?.dataset); setPop(d?.population ? `Population: ${d.population}` : ""); }, () => {}); }, [status?.dataset]);

  const T = tilesFrom(src), m = reportModel(T, { running: !!status?.running });
  const dsLabel = status?.dataset ?? "";
  const copy = async () => {
    const rep = teamsReport(m, { journal: src.journal?.error ? null : src.journal, retrig, days, dsLabel });
    try { await navigator.clipboard.write([new ClipboardItem({ "text/html": new Blob([rep.html], { type: "text/html" }), "text/plain": new Blob([rep.text], { type: "text/plain" }) })]); say("Copied — paste into the Teams chat"); }
    catch { try { await navigator.clipboard.writeText(rep.text); say("Copied as plain text — this browser refused the formatted copy"); } catch { say("Could not copy — the browser blocked the clipboard"); } }
  };
  const verify = async () => { setBusy(true); const r = await verifyRetrig(days).catch(e => ({ ok: false, status: 0, body: { error: String(e) } })); setBusy(false);
    if (r.ok) setRetrig(r.body); else say(`Verify failed: ${r.body?.error || r.status}`); };
  const K = m.K;
  return html`<section class="view">
    <div class="bar"><h2>Daily report</h2><span class="sample" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
      <button class="btn p" onClick=${copy} title="Headline numbers, highlights, today's runs, retriggers — no adIDs">Copy for Teams</button>
      <button class="btn" onClick=${() => box.current && savePng(box.current, say)} title="This report as a PNG — contains merchant numbers, team-internal">Save as image</button>
      <button class="btn" onClick=${() => { load(); loadRetrig(days); }}>Refresh</button></span></div>
    <div class="rp" ref=${box}>
      <div class="rp-top"><strong>📋 Daily Report</strong><span>${dsLabel || "none loaded"}</span><span class="rp-m">${new Date().toLocaleString()}</span>
        ${pop || T.covered ? html`<details class="rp-pop-d"><summary title="What this run read">ⓘ</summary><div class="rp-m rp-pop">${pop}${T.covered ? ` · ${T.covered}` : ""}</div></details>` : null}</div>
      <div class="rp-kpis" title="The loaded dataset (UNKNOWN until a run is loaded). The day table below = every run in today's journal.">${m.kpis.map(k => html`<div class=${`rp-kpi${k.v === null ? " unk" : ""}`} style=${`--c:${col(k.v === null ? "unk" : k.c)}`}>
        <div class="k-num">${k.v === null ? html`<span style="font-size:15px">UNKNOWN</span>` : k.v.toLocaleString()}${k.pctv && k.v !== null ? "%" : ""}</div><div class="k-lbl">${k.label}</div>
        ${k.share === null || k.share === undefined ? null : html`<div class="rp-kbar"><div style=${`width:${Math.min(100, k.share)}%;background:${col(k.c)}`}></div></div>`}
        <div class="rp-ksub">${k.sub}</div></div>`)}</div>
      ${m.hl.length ? html`<div class="rp-hl"><span class="rp-hl-h">⚡ Highlights</span>${m.hl.map(([c, s]) => html`<span class="rp-hl-i" style=${`--c:${col(c)}`}>${s}</span>`)}</div>`
        : html`<div class="rp-hl rp-m">⚡ Highlights fill in once the index run and TODAY have loaded.</div>`}
      <${Alerts} getJson=${getJson} tick=${dayTick} />
      <${DayReport} getJson=${getJson} say=${say} tick=${dayTick} />
      <div class="rp-card rp-daycard"><div class="rp-h">🗓 Today's work — all runs (MCP + non-MCP)</div><${DayWork} j=${src.journal} /></div>
      <div class="rp-card rp-daycard"><div class="rp-h">🔁 Retriggers → resolved — last ${days} days</div>
        <${Retrig} r=${retrig} days=${days} setDays=${setDays} verify=${verify} busy=${busy} canVerify=${!!mode && !mode.readOnly} /></div>
      <div class="rp-grid rp-charts">
        <${Card} title="📉 Last 14 days" span><${Trend} pts=${trend} /></${Card}>
        <${Card} title="📦 Shipped: ready vs blocked"><${Donut} parts=${[["Ready to upgrade", K.ready, "green"], ["Blocked", K.blocked, "red"]]} center=${txt(T, "mcp-sc-shipped")} sub="Shipped" /></${Card}>
        <${Card} title="🧪 Tests · Enrichment by state"><${Stacks} rows=${[["Tests", [["Passed", K.pass, "green"], ["Failed", K.fail, "red"], ["Not run", K.notrun, "orange"]]],
          ...[["Shipped+Fl", "sf"], ["Merch. Test", "mt"], ["Processing", "pr"]].map(([l, k]) => [l, [["Failed", num(T, `mcp-e2g-${k}-fail`), "red"], ["In prog", num(T, `mcp-e2g-${k}-prog`), "cyan"], ["Missing", num(T, `mcp-e2g-${k}-miss`), "orange"]]])]}
          legend=${[["Passed", "green"], ["Failed", "red"], ["In prog", "cyan"], ["Not run / Missing", "orange"]]} /></${Card}>
      </div>
      <details class="dt-s rp-all"><summary><h3>Every count, by area</h3><span class="sample">Shipped → BA · daily change · tests · readiness · blockers · errors</span></summary>
      <div class="rp-grid"><${CardGrid} T=${T} />
        <${Card} title="Blocking gate (Shipped · MCP)" span><${Rows} rows=${T.rows.gates.slice(0, 6)} cols="5" /></${Card}>
        <${Card} title="Top errors" span><${Rows} rows=${T.rows.errors.slice(0, 6)} cols="4" /></${Card}>
      </div></details>
    </div>
  </section>`;
}
