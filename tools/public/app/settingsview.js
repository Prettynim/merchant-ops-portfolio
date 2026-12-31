// Settings (#/settings) — the hub's options on one page (2026-12-23, plan "Shopping Agent hub: toggles and Settings menu").
// One row per option: name · what it does · control · default · where the value comes from · when it applies · Reset.
// Saved per PC (hub-settings.json in this PC's data folder); a saved value wins over hub.env. Sends options need Hold.
// READS through the getJson it is given; the one POST is saveSetting in writes.mjs.
import { h } from "preact";
import { useState, useEffect } from "preact/hooks";
import htm from "htm";
import { saveSetting } from "/next/writes.mjs";

const html = htm.bind(h);
const APPLIES = { now: "Now", next: "Next run", restart: "After restart" };
const SRC = { default: "Default", "hub.env": "hub.env", saved: "Saved" };
const shown = (r, v) => r.type === "choice" ? ((r.choices || []).find(([c]) => c === v)?.[1] ?? (v || "(blank)"))
  : r.type === "bool" ? (v === r.choices?.[0]?.[0] ? "On" : "Off") : (v === "" ? "(blank)" : v);

export function Settings({ getJson, mode, say, Hold }) {
  const [d, setD] = useState(null), [err, setErr] = useState(""), [g, setG] = useState("A"), [draft, setDraft] = useState({}), [busy, setBusy] = useState("");
  const load = () => getJson("/settings", { timeoutMs: 10000 }).then(r => r.ok ? setD(r.body) : setErr(`Settings could not be read — HTTP ${r.status}`), e => setErr(String(e?.message ?? e)));
  useEffect(() => { load(); }, []);
  const ro = !!mode?.readOnly;
  if (err) return html`<section class="card"><h2>Settings</h2><p class="bad">${err}</p></section>`;
  if (!d) return html`<section class="card"><h2>Settings</h2><p>Reading…</p></section>`;
  const save = async (r, value, confirmed) => {
    setBusy(r.key);
    const x = await saveSetting(r.key, value, confirmed).catch(e => ({ ok: false, body: { error: String(e?.message ?? e) } }));
    setBusy("");
    if (!x.ok) { say(`Settings: ${x.body?.error || `HTTP ${x.status}`}`); return; }
    setDraft(o => { const n = { ...o }; delete n[r.key]; return n; });
    say(`${r.label} ${value === null ? "reset" : "saved"}${r.applies === "restart" ? " — applies after the hub restarts" : ""}`);
    load();
  };
  const rows = d.rows.filter(r => r.group === g);
  const control = r => {
    const v = draft[r.key] ?? r.value;
    const set = x => setDraft(o => ({ ...o, [r.key]: x }));
    if (r.type === "bool") { const [on, off] = r.choices[0]; return html`<label class="sw"><input type="checkbox" disabled=${ro} checked=${v === on} onChange=${e => set(e.target.checked ? on : off)} /> ${v === on ? "On" : "Off"}</label>`; }
    if (r.type === "choice") return html`<select disabled=${ro} value=${v} onChange=${e => set(e.target.value)}>${r.choices.map(([c, l]) => html`<option value=${c}>${l}</option>`)}</select>`;
    return html`<input type=${r.type === "number" ? "number" : "text"} disabled=${ro} value=${v} min=${r.min} max=${r.max} style="width:${r.type === "number" ? 7 : 16}em"
      onInput=${e => set(e.target.value)} />`;
  };
  return html`<section class="card settings">
    <h2>Settings</h2>
    <p class="sub">Saved on this PC only (${d.file}). A saved value wins over hub.env. ${ro ? "This view is read-only — nothing can be changed here." : "Sends options need Hold to confirm."}</p>
    <div class="settings-grid">
      <nav class="settings-groups" aria-label="Settings groups">
        ${Object.entries(d.groups).map(([k, l]) => html`<button class=${`btn${g === k ? " p" : ""}`} aria-current=${g === k ? "page" : null} onClick=${() => setG(k)}>${k}. ${l}</button>`)}
        <button class=${`btn${g === "RO" ? " p" : ""}`} onClick=${() => setG("RO")}>Not toggles (hub.env only)</button>
      </nav>
      <div>
      ${g === "RO" ? html`<table class="tbl"><thead><tr><th>Key</th><th>Value in force</th><th>Why it is not a toggle</th></tr></thead><tbody>
          ${d.readOnly.map(x => html`<tr><td><code>${x.key}</code></td><td>${x.value || "(not set)"}</td><td>${x.why}</td></tr>`)}</tbody></table>`
        : html`<table class="tbl"><thead><tr><th>Option</th><th>Value</th><th>Default</th><th>From</th><th>Applies</th><th></th></tr></thead><tbody>
          ${rows.map(r => {
            const dirty = draft[r.key] !== undefined && draft[r.key] !== r.value;
            return html`<tr key=${r.key}>
              <td><b>${r.label}</b><div class="sub">${r.what}${r.env ? html` · <code>${r.env}</code>` : ""}${r.source === "saved" && r.envValue !== undefined && r.envValue !== r.value ? html` · hub.env says ${shown(r, r.envValue)}` : ""}</div></td>
              <td>${control(r)}</td>
              <td>${shown(r, r.def)}</td>
              <td><span class=${`chip${r.source === "saved" ? " warn" : ""}`}>${SRC[r.source]}</span>${r.changedBy ? html`<div class="sub">${r.changedBy}</div>` : ""}</td>
              <td>${APPLIES[r.applies]}</td>
              <td style="white-space:nowrap">${ro ? null : r.guarded
                  ? html`<${Hold} label=${busy === r.key ? "Saving…" : "Hold to save"} disabled=${!dirty || !!busy} onDone=${() => save(r, draft[r.key], true)} />`
                  : html`<button class="btn p" disabled=${!dirty || !!busy} onClick=${() => save(r, draft[r.key], false)}>Save</button>`}
                ${!ro && r.source === "saved" ? (r.guarded
                  ? html` <${Hold} label="Hold to reset" disabled=${!!busy} onDone=${() => save(r, null, true)} />`
                  : html` <button class="btn" disabled=${!!busy} onClick=${() => save(r, null, false)}>Reset</button>`) : null}</td>
            </tr>`; })}</tbody></table>`}
      </div>
    </div>
  </section>`;
}
