// Parity 4b — the classic MCP › 📅 Today sub-tab, under the Today board: TODAY triage · Real Unsafe · Blocked → Processing.
// triage.mjs decides what is printed; this file draws it. READS only (getJson); the one POST (the Closed* storefront
// probe — a browser check, no portal write) goes through writes.mjs.
import { h } from "preact";
import { useState, useEffect } from "preact/hooks";
import htm from "htm";
import { todayModel, realUnsafeModel, blockedModel, prevDayLine, prevDays, provisional } from "/next/triage.mjs";
import { startProbe } from "/next/writes.mjs";

const html = htm.bind(h);
const C = { bad: "var(--bad)", warn: "var(--warn)", ok: "var(--ok)", acc: "var(--acc)", pur: "var(--rp-purple)", mute: "var(--mute)" };
const show = v => (v === null || v === undefined ? "–" : v === "?" ? "?" : Number(v).toLocaleString());

const Kpis = ({ kpis }) => html`<div class="tg-kpis">${kpis.map(k => html`<div class=${`tg-kpi${k.v === null || k.v === "?" ? " unk" : ""}`} style=${`--c:${C[k.c] || C.mute}`} title=${k.why || ""}>
  <b>${show(k.v)}</b><span>${k.label}</span></div>`)}</div>`;

function List({ title, rows, more, empty, open, ids, say }) {
  const copy = () => navigator.clipboard?.writeText(ids.join("\n")).then(() => say(`Copied ${ids.length} adIDs`), () => say("Could not copy — the browser blocked the clipboard"));
  return html`<div class="tg-list"><div class="tg-lh">${title}${ids.length ? html`<button class="btn sm" onClick=${copy}>Copy ${ids.length} adIDs</button>` : null}</div>
    <div class="tg-lb">${rows.length ? rows.map(r => html`<div class="tg-row" key=${r.adID}>
      <button class="lnk mono" onClick=${() => open(r.adID)} title="Open this merchant">${r.adID}</button> <span class="sample">${r.platform || ""}</span>
      ${r.blocker ? html`<div class="sample">${r.blocker}</div>` : null}
      ${r.right ? html`<div class="sample sm">${r.right}${r.action ? ` — ${r.action}` : ""}</div>` : null}
      ${r.tail ? html`<div class="sample sm">${r.tail}</div>` : null}</div>`) : html`<div class="sample" style="padding:10px">${empty}</div>`}
    ${more ? html`<div class="sample" style="padding:6px 10px">… ${more} more — Copy gives all of them; the export's sheet lists every one.</div>` : null}</div></div>`;
}

export function Triage({ getJson, status, mode, open, say }) {
  const [t, setT] = useState(), [ru, setRu] = useState(), [sb, setSb] = useState(), [pj, setPj] = useState(null), [err, setErr] = useState({}), [probeMsg, setProbeMsg] = useState("");
  const get = (u, set, k) => getJson(u).then(r => { if (r.ok) { set(r.body); setErr(e => ({ ...e, [k]: "" })); } else setErr(e => ({ ...e, [k]: r.body?.error || `HTTP ${r.status}` })); },
    e => setErr(x => ({ ...x, [k]: String(e) })));
  const load = () => {
    get("/mcp/today", setT, "t"); get("/mcp/real-unsafe", setRu, "ru"); get("/mcp/safety-block", setSb, "sb");
    (async () => { for (const d of prevDays()) { try { const r = await getJson(`/mcp/journal?date=${d}`); if (r.ok && (r.body?.entries || []).length) { setPj(r.body); return; } if (!r.ok) break; } catch { break; } } setPj(null); })();
  };
  useEffect(load, [status?.loadedAt, status?.hasIndex, status?.running]);
  const T = todayModel(t), R = realUnsafeModel(ru), B = blockedModel(sb), Y = prevDayLine(pj), prov = provisional(status);
  const probe = async () => { const r = await startProbe("closed").catch(e => ({ body: { error: String(e) } })); const b = r.body || {};
    setProbeMsg(b.error ? `⚠ ${b.error}` : b.started ? `Probing ${b.targets} storefront(s)… refresh when it finishes.` : b.note || ""); get("/mcp/safety-block", setSb, "sb"); };
  const w = mode && !mode.readOnly;
  return html`<section class="view tg">
    <div class="bar"><h2>Daily triage</h2><span class="sample">What is new, carried over and resolved since the last run-day
      <button class="btn sm" onClick=${load} style="margin-left:8px">Refresh</button></span></div>
    ${prov ? html`<div class="verdict unk">⟳ ${prov}</div>` : null}
    <div class="panel tg-p" style="--c:var(--acc)"><h3>📅 Today <span class="sample">${err.t ? `could not be read (UNKNOWN) — ${err.t}` : T.ready ? T.base : ""}</span></h3>
      ${!T.ready ? html`<div class="verdict unk">${T.note} → run a pull.</div>` : null}
      ${T.warn ? html`<div class="verdict warn">${T.warn}</div>` : null}
      <${Kpis} kpis=${T.kpis} />
      ${T.ready ? html`<div class="sample tg-why">${T.held.length ? html`Held: ${T.held.map((h, i) => html`${i ? " · " : ""}<span title=${h.why} class="tg-tip">${h.code} <b>${h.count}</b></span>`)}` : "Nothing held by the guardrail."}<br />
        <span title="Out of our worklist — their storefront, credentials or host is the cause. Counted here, worked on the Merchant-Side sheet.">${T.mb}</span>${T.notResolved ? html`<br />${T.notResolved}` : null}</div>` : null}
      ${Y ? html`<div class="tg-yday"><b>${Y.day}</b> (previous run-day, last run of the day): ${Y.runs.join("  |  ")}</div>` : null}
      ${T.ready ? html`<div class="tg-two">
        <${List} title="NEW today — worst blocker per merchant" rows=${T.newList} more=${T.newMore} empty=${T.newEmpty} open=${open} ids=${T.allNew} say=${say} />
        <${List} title="CARRIED OVER — oldest first" rows=${T.carryList} more=${T.carryMore} empty=${T.carryEmpty} open=${open} ids=${T.allCarried} say=${say} /></div>` : null}
    </div>
    <div class="panel tg-p" style="--c:var(--bad)"><h3>🛑 Real Unsafe <span class="sample">${err.ru ? `could not be read (UNKNOWN) — ${err.ru}` : R.base}</span></h3>
      <${Kpis} kpis=${R.kpis} />
      ${R.byState ? html`<div class="sample tg-why">${R.byState}</div>` : null}
      ${R.ready ? html`<${List} title="REAL UNSAFE — band first (full list on the export's 'Real Unsafe' sheet)" more=${R.more} open=${open} ids=${R.all} say=${say}
        rows=${R.rows.map(x => ({ adID: x.adID, platform: "", right: `${x.pri} · ${x.state} · ${x.experience} · ${x.platform}`, tail: x.isNew === true ? "NEW since last day" : "" }))}
        empty="No real-unsafe merchant outside Blocked on Safety in this pull." />` : null}
    </div>
    <div class="panel tg-p" style="--c:var(--warn)"><h3>🚧 Blocked → Processing <span class="sample">${err.sb ? `could not be read (UNKNOWN) — ${err.sb}` : B.base}</span></h3>
      <div class="sample">Recommendations only — the moves are sent from the Today board's review cards. Full lists: the export's two '… - Action' sheets.</div>
      ${B.ready ? html`<div class="tg-bh">Blocked on Safety</div><div class="tg-chips">${B.safety.length ? B.safety.map(a => html`<span><b>${a.n}</b> ${a.label}</span>`) : html`<span class="sample">none in this pull</span>`}</div>
        <div class="tg-bh">Blocked on Merchant</div><div class="tg-chips">${B.merchant.length ? B.merchant.map(a => html`<span><b>${a.n}</b> ${a.label}</span>`) : html`<span class="sample">none in this pull</span>`}
          ${B.merchantNote ? html`<span class="sample">${B.merchantNote}</span>` : null}</div>
        ${w ? html`<div class="tg-chips"><button class="btn sm" disabled=${!B.canProbe} onClick=${probe} title="Opt-in browser check of the Closed* Blocked on Safety storefronts — no portal write">Check Closed* storefronts</button>
          <span class="sample">${probeMsg}</span></div>` : null}` : null}
    </div>
  </section>`;
}
