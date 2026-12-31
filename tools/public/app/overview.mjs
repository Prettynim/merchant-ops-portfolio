// Parity 4c-2 — the classic MCP › 🎯 Overview as data (the classic mcpLoadOverview, rule for rule).
// Pure: every number is a server answer (/mcp/today · /mcp/journal · /mcp/failures · /mcp/ba-upgrade · /mcp/real-unsafe ·
// /mf/retrigger-outcomes · /mcp/fix-queue/coverage?summary=1) or the previous run-day's journal; the one grouping done
// here — today's blockers by signature — is the classic page's own. Not loaded ⇒ null ('–'); loaded with no baseline ⇒ "UNKNOWN".

const isNum = v => v !== null && v !== undefined && v !== "";

/** The journal entry for the loaded dataset (classic: by Real Unsafe's dataset name, else MCP Only, else the first). */
export function journalEntry(j, dsName) {
  const es = (j && j.entries) || [];
  return es.find(e => e.dataset === dsName) || es.find(e => e.dataset === "MCP Only") || es[0] || null;
}

/** Top-5 rows: {lbl, chip, n, tip}. */
export function topBlockers(t) {
  if (!t || !t.ready) return { rows: [], n: null };
  const m = new Map(); let n = 0;
  for (const r of [...t.newToday, ...t.carried]) {
    const sig = String(r.signature || r.blocker || "unknown");
    const [kind, ...rest] = sig.split(":");
    const step = rest.join(":") || sig, k = `${kind}:${step}`;
    const e = m.get(k) || { lbl: step.length > 60 ? step.slice(0, 57) + "…" : step, chip: kind, n: 0, tip: sig };
    e.n++; m.set(k, e); n++;
  }
  return { rows: [...m.values()].sort((a, b) => b.n - a.n).slice(0, 5), n };
}
export const topErrors = f => (f && f.errors ? [...f.errors] : []).sort((a, b) => b.merchants - a.merchants).slice(0, 5)
  .map(e => ({ lbl: String(e.error || "").replace(/\s+/g, " ").slice(0, 70), chip: e.owner || "", n: e.merchants, tip: `${e.step}: ${e.error}` }));
export function whatHolds(ba, t) {
  const gates = (ba && ba.gates ? ba.gates : []).filter(g => g.primary > 0).map(g => ({ lbl: g.label, chip: "BA gate", n: g.primary, tip: g.topDetail || g.label }));
  const held = t && t.ready ? (t.held || []).map(h => ({ lbl: h.code, chip: "held", n: h.count, tip: h.why })) : [];
  return [...gates, ...held].sort((a, b) => b.n - a.n).slice(0, 5);
}

/** The ten KPI boxes, in the classic two groups. v: number | null ('–', nothing loaded) | "UNKNOWN" (loaded, no baseline). */
export function overviewModel({ t, j, f, ba, ru, ro, cv, pj } = {}) {
  const ready = !!(t && t.ready), known = ready && t.baselineKnown;
  const dsName = (ru && ru.ready && ru.dataset) || "";
  const je = journalEntry(j, dsName), n = (je && je.n) || {};
  const pe = pj && je ? (pj.entries || []).find(e => e.dataset === je.dataset) || null : null;
  const pn = (pe && pe.n) || {}, pt = (pe && pe.today) || {};
  const yd = v => (pe && isNum(v) ? ` · ${pj.day.slice(5)}: ${Number(v).toLocaleString()}` : "");
  const heldN = ready ? (t.held || []).reduce((a, h) => a + (h.count || 0), 0) : null;
  const f0 = v => (isNum(v) ? Number(v).toLocaleString() : "–");
  const tfRan = isNum(n.testFail) && isNum(n.tfJsDisabled) ? n.testFail - n.tfJsDisabled : null;
  const esc = j && j.enrichEscalateAt;
  const k = (key, c, v, label, sub, go, tip) => ({ key, c, v: isNum(v) ? v : v === "UNKNOWN" ? v : null, label, sub, go, tip });
  const box = {
    scope: k("scope", "acc", n.inScope, "In scope", (isNum(n.pulled) ? `of ${f0(n.pulled)} pulled` : "") + yd(pn.inScope), "#/report", "In-scope merchants of the loaded run"),
    newT: k("newT", "bad", known ? t.newToday.length : ready ? "UNKNOWN" : null, "New today", (known ? `${f0(t.carried.length)} carried` : "no baseline") + yd(pt.baselineKnown ? pt.newToday : null), "#/today", "A blocker that was not there at the baseline"),
    resolved: k("resolved", "ok", known ? t.resolved.length : ready ? "UNKNOWN" : null, "Resolved", (known ? `since ${t.baselineDay}` : "no baseline") + yd(pt.baselineKnown ? pt.resolved : null), "#/today", "Blocked at the baseline, not now"),
    fire: k("fire", "acc", ready ? t.fireNow.length : null, "Steps to fire", (ready ? `${f0(heldN)} held` : "") + yd(pt.fireNow), "#/today", "Cleared by the retrigger guardrail"),
    baReady: k("baReady", "ok", ba && ba.hasRun ? ba.readyToUpgrade : null, "Ready for BA", ba && ba.ready ? `${f0(ba.ready.actionable)} actionable` : "", "#/report", "Shipped MCP merchants with every gate green"),
    baBlocked: k("baBlocked", "bad", ba && ba.hasRun ? ba.blocked : null, "Blocked from BA", ba && ba.hasRun ? `of ${f0(ba.inScope)} Shipped in scope` : "", "#/report", "Shipped MCP merchants held by a gate"),
    tf: k("tf", "warn", tfRan, "Test failed (ran)", isNum(n.tfJsDisabled) ? `+${f0(n.tfJsDisabled)} JS off` : "", "#/report", "Tests that ran and failed — JS-disabled stores never ran and are counted apart"),
    enr: { ...k("enr", "warn", n.liveEnrIssues, "Live, enrichment issue", !isNum(n.enrFailed) ? "" : esc && n.enrFailed >= esc ? `⚠ ESCALATE — ${f0(n.enrFailed)} failed (≥ ${f0(esc)})` : `${f0(n.enrFailed)} enrichment failed`, "#/report",
      `Shipped / Flighting merchants whose enrichment is not completed. At ${esc || 10} failed it goes to the Enrichment team`), alarm: !!(esc && isNum(n.enrFailed) && n.enrFailed >= esc) },
    wh: k("wh", "pur", n.webhookMissing, "Webhooks missing", "", "#/tools/hooks", "Shopify merchants with webhooks MISSING"),
    ru: k("ru", "bad", ru && ru.ready ? ru.real : null, "Real unsafe", ru && ru.ready ? (ru.newCount == null ? "no baseline" : `+${f0(ru.newCount)} new`) : "", "#/today", "Unsafe, no ATS override, outside Blocked on Safety"),
  };
  const groups = [["Today's work", "what changed since the baseline, and what to do", ["scope", "newT", "resolved", "fire", "ru"]],
    ["Fleet health", "standing counts of the loaded run", ["baReady", "baBlocked", "tf", "enr", "wh"]]].map(([label, sub, keys]) => ({ label, sub, kpis: keys.map(x => box[x]) }));
  const tb = topBlockers(t);
  const newRows = known ? t.newToday.slice(0, 8).map(r => ({ adID: r.adID, state: r.state, pri: r.pri, blocker: r.blocker, step: String(r.signature || "").split(":").slice(1).join(":") || r.blocker || "" })) : [];
  const newEmpty = !ready ? "No run loaded yet — Run a pull." : !known ? "No baseline (no run in the previous days) — NEW is UNKNOWN, not zero."
    : !newRows.length ? `Nothing new since the last run of ${t.baselineDay}.` : "";
  const runRow = e => { const td = e.today || {}, bk = td.baselineKnown;
    return { dataset: e.dataset, population: e.population || "", inScope: n0(e.n && e.n.inScope), newT: bk ? n0(td.newToday) : null, resolved: bk ? n0(td.resolved) : null, fire: n0(td.fireNow), held: n0(td.held) }; };
  const tot = ro && ro.total, fixRate = tot && tot.merchants ? Math.round(100 * tot.resolved / tot.merchants) : null;
  const covOk = !!(cv && cv.loaded && cv.indexed && !cv.error);
  return {
    ready, dsName, head: ready ? `as of ${t.asOf} · vs ${t.baselineDay || "no baseline"}` : "",
    groups,
    blockers: tb.rows, blockedN: tb.n, blockEmpty: ready ? "No blocked merchant." : "No run loaded.",
    errors: topErrors(f), errScope: (f && f.scope) || "", errEmpty: f && f.hasRun ? "No failed step." : "No index run yet.",
    holds: whatHolds(ba, t),
    newRows, newMore: known ? Math.max(0, t.newToday.length - 8) : 0, newEmpty,
    runs: ((j && j.entries) || []).map(runRow), prevDay: pj ? pj.day : null, prevRuns: pj ? (pj.entries || []).map(runRow) : [],
    runsFoot: [j && j.uniqueMerchants ? `${f0(j.uniqueMerchants.total)} unique merchants checked today` : "",
      tot ? `Retriggers (14 d): ${f0(tot.merchants)} → ${f0(tot.resolved)} resolved${fixRate != null ? ` (${fixRate}%)` : ""}` : ""].filter(Boolean).join(" · "),
    cov: { ok: covOk,
      head: !cv ? "UNKNOWN — could not read" : !covOk ? `UNKNOWN — ${cv.note || cv.error || "not indexed"}`
        : `${f0(cv.covered)} of ${f0(cv.merchantsWithIssue)} in a lane · ${f0(cv.uncoveredCount)} UNCOVERED · ${f0(cv.unread)} unread · ${f0(cv.byDesign ?? 0)} by design`,
      uncovered: covOk ? cv.uncoveredCount : null,
      top: covOk ? (cv.uncoveredBySignature || []).slice(0, 5).map(x => { const [c, ...d] = String(x.issue).split("|"); return { lbl: d.join("|") || c, chip: c, n: x.merchants, tip: x.issue }; }) : [],
      inv: covOk ? (cv.investigatingSplit || []).slice(0, 5).map(x => ({ lbl: x.evidence, chip: x.state, n: x.merchants, tip: `${x.issue} · ${x.state} · ${x.evidence}` })) : [] },
  };
}
const n0 = v => (isNum(v) ? v : null);
