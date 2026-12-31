// Parity 4b — the classic MCP › 📅 Today sub-tab as data: TODAY (dailyTriage), Real Unsafe, Blocked → Processing.
// Pure: every verdict is the SERVER's (/mcp/today · /mcp/real-unsafe · /mcp/safety-block); this file only shapes
// what the classic page printed. No baseline ⇒ NEW / RESOLVED are UNKNOWN ('?'), never 0.

export const LIST_MAX = 25;          // the classic NEW / CARRIED lists showed the first 25
export const RU_MAX = 200;           // the classic Real Unsafe list showed the first 200

/** GET /mcp/today → the TODAY panel. */
export function todayModel(t) {
  if (!t || !t.ready) return { ready: false, note: (t && t.note) || "No dataset loaded.", kpis: KPI.map(([label, , c]) => ({ label, v: null, c })) };
  const known = !!t.baselineKnown, unk = n => (known ? n : "?");
  const held = (t.held || []).reduce((n, h) => n + h.count, 0);
  const vals = [unk(t.newToday.length), t.carried.length, unk(t.resolved.length), t.fireNow.length, held, t.notIndexed];
  const base = (t.comparedPopulation ? `${t.comparedPopulation} · ` : "") + (known
    ? `baseline: ${t.baselineGapDays ? `last run of ${t.baselineDay} (no run in the ${t.baselineGapDays} day(s) after)` : `yesterday's last run (${t.baselineDay})`} · as of ${t.asOf}`
    : `as of ${t.asOf} · no baseline`);
  const mb = t.merchantBlocked || { newToday: 0, carried: 0, resolved: 0 };
  const mbu = v => (v === null || v === undefined ? "?" : v);
  return {
    ready: true, base, warn: t.baselineNote || "",
    kpis: KPI.map(([label, why, c], i) => ({ label, why, c, v: vals[i] })),
    held: (t.held || []).map(h => ({ code: h.code, count: h.count, why: h.why })),
    mb: `Merchant-side blocked (not listed here): ${mbu(mb.newToday)} new · ${mb.carried} carried · ${mbu(mb.resolved)} no longer merchant-side (not in Resolved)`,
    // What Resolved is NOT (2026-12-18 UX review: "cleared" vs Resolved was unexplained).
    notResolved: !known ? "" : `Resolved = blocked at the baseline, read today in scope and clean. Not counted: ${Array.isArray(t.left) ? t.left.length : "?"} not in today's in-scope list (left the pull or out of scope)`
      + (t.byDesignNow ? ` · ${t.byDesignNow} Enrichment Stage 2 below Live (by design now — nothing was fixed)` : "")
      + ` · ${mbu(mb.resolved)} no longer merchant-side (above).`,
    newList: t.newToday.slice(0, LIST_MAX).map(r => ({ ...r, right: `${r.pri} · ${r.state}` })),
    newMore: Math.max(0, t.newToday.length - LIST_MAX),
    newEmpty: known ? `Nothing new since the last run of ${t.baselineDay}.` : "UNKNOWN — no baseline to compare against.",
    carryList: t.carried.slice(0, LIST_MAX).map(r => ({ ...r, right: `${r.since} · ${r.pri} · ${r.state}` })),
    carryMore: Math.max(0, t.carried.length - LIST_MAX),
    carryEmpty: "Nothing carried over.",
    allNew: t.newToday.map(r => r.adID), allCarried: t.carried.map(r => r.adID),
  };
}
const KPI = [
  ["New since the baseline", "Not blocked at the baseline day named above, blocked now (or blocked by something else)", "bad"], ["Carried over", "", "warn"],
  ["Resolved", "Blocked at the baseline, read today in scope and clean. Left the pull / out of scope is NOT resolved.", "ok"],
  ["Steps to fire now", "Steps the retrigger guardrail will actually fire: MISSING and never triggered.", "acc"],
  ["Held by guardrail", "Refused by the guardrail, grouped by the reason it gave. Never a silent drop.", "pur"],
  ["Not indexed", "No onboarding summary was read for these — neither blocked nor clean. UNKNOWN stays visible.", "mute"],
];

/** The previous RUN-day's journal line (the classic mcpLoadYday). null ⇒ not drawn, never 0. */
export function prevDayLine(pj) {
  if (!pj || !(pj.entries || []).length) return null;
  const f = v => (v === null || v === undefined ? "–" : Number(v).toLocaleString());
  return { day: pj.day, runs: pj.entries.map(e => { const td = e.today || {};
    return `${e.dataset} ${f(e.n && e.n.inScope)} in scope · ` + (td.baselineKnown ? `${f(td.newToday)} new · ${f(td.resolved)} resolved` : "new / resolved UNKNOWN (no baseline)")
      + ` · ${f(td.fireNow)} to fire · ${f(td.held)} held`; }) };
}
/** Days to try for the previous run-day: yesterday back 10 (the triage baseline's gap cap). */
export function prevDays(now = new Date(), n = 10) {
  const d = new Date(now), out = [], p = x => String(x).padStart(2, "0");
  for (let i = 0; i < n; i++) { d.setDate(d.getDate() - 1); out.push(`${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`); }
  return out;
}
/** The run-in-progress banner: numbers are provisional while a pull / index run is going. */
export const provisional = st => (st && st.running ? `${st.liveRunning ? "Pull" : "Index run"} in progress — until it finishes every merchant reads not indexed and is counted as NEW, so these numbers are provisional.` : "");

/** GET /mcp/real-unsafe → the Real Unsafe panel. Only kind real_unsafe is LISTED (2026-12-11); the rest are counted. */
export function realUnsafeModel(r) {
  const LBL = [["Real unsafe (not in Blocked on Safety)", "bad"], ["New since last day", "warn"], ["Gone since last day", "ok"], ["Export Unsafe — ATS-cleared", "acc"], ["Override UNKNOWN", "mute"]];
  if (!r || !r.ready || r.noSafetyColumn) return { ready: false,
    base: r && r.noSafetyColumn ? "UNKNOWN — this dataset has no SafetyCheckStatus column" : ((r && r.note) || "No dataset loaded."),
    kpis: LBL.map(([label, c]) => ({ label, c, v: null })), rows: [], byState: "" };
  const unk = v => (v === null || v === undefined ? "?" : v);
  const vals = [r.real, unk(r.newCount), unk(r.goneCount), r.cleared, r.unknown];
  const rows = (r.rows || []).filter(x => x.kind === "real_unsafe");
  return { ready: true,
    base: `${r.dataset} · ` + (r.baselineDay ? `vs ${r.comparedPopulation}'s last day (${r.baselineDay})` : `no earlier snapshot of ${r.comparedPopulation} — NEW / GONE are UNKNOWN, not 0`)
      + ` · ${r.inBlockedOnSafety} Unsafe already in Blocked on Safety (not listed)`,
    kpis: LBL.map(([label, c], i) => ({ label, c, v: vals[i] })),
    byState: (r.byState || []).map(s => `${s.state}: ${s.real} real · ${s.cleared} ATS-cleared${s.repaired ? ` · ${s.repaired} status-repaired` : ""}${s.unknown ? ` · ${s.unknown} unknown` : ""}`).join("  |  "),
    rows: rows.slice(0, RU_MAX), more: Math.max(0, rows.length - RU_MAX), all: rows.map(x => x.adID) };
}

/** GET /mcp/safety-block → Blocked → Processing (counts; the lists are the export's two '… - Action' sheets). */
export function blockedModel(r) {
  if (!r || !r.loaded) return { ready: false, base: "No dataset loaded.", safety: [], merchant: [] };
  const chips = list => (list || []).filter(a => a.n > 0).map(a => ({ n: a.n, label: a.label }));
  return { ready: true, base: `${r.dataset} · probe: ${r.probeRunning ? "RUNNING…" : r.probeNote}`,
    safety: chips(r.byAction), merchant: chips(r.merchant && r.merchant.byAction),
    merchantNote: r.merchant && r.merchant.indexed ? "" : "(no index run — JS-enabled rows are UNKNOWN)",
    canProbe: !r.probeRunning && !!r.closed };
}
