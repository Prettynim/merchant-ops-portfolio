// Parity 4d — the rest of the classic MCP › 📊 All Details as data: the tables, lists and notes the Report's tiles do not
// carry. Pure; every rule is the classic loader's (mcpLoadStateCompare · mcpLoadBaUpgrade · mcpLoadClarityGaps ·
// mcpLoadFailures · mcpLoadCaseStats · mcpRenderState · the index_done stats block). Not reported ⇒ null, never 0.

const isNum = v => typeof v === "number";

/** Shipped movement since yesterday (GET /mcp/state-compare; the headline is ba-upgrade's live count). */
export function movement(sc, ba) {
  if (!sc || !sc.hasData) return { when: sc && sc.statesMissing ? "snapshot predates per-state tracking — compare unavailable" : "no prior-day snapshot yet — comparison starts after the next day's run", rows: [], degraded: false };
  const uy = sc.shippedUnreadYesterday || 0, ut = sc.shippedUnreadToday || 0, bad = (n, of) => n > Math.max(10, 0.05 * of);
  const degraded = bad(uy, sc.shippedYesterday) || bad(ut, sc.shippedToday);
  const cov = !sc.readStates ? "" : ` · read today: ${sc.readStates.join(", ")} — other states carried from ${(sc.carriedFrom || "?").replace("T", " ").slice(0, 16)} (not re-read)`;
  return {
    when: `yesterday ${sc.fromTs || sc.fromDay}  →  now ${sc.toTs || ""}` + (degraded ? `  ⚠ degraded pull — readiness unread for ${uy} (yesterday) / ${ut} (now) Shipped merchants; treat movement with caution` : "") + cov,
    degraded,
    rows: [
      ["Shipped yesterday", sc.shippedYesterday, "Shipped at yesterday's last run"],
      ["New Shipped since yest.", sc.newShipped, "On MCP and Shipped now, but not Shipped at yesterday's cutoff"],
      ["Left Shipped (other state)", sc.leftShipped, "Still on MCP, no longer Shipped — moved state, NOT a BA upgrade"],
      ["Upgraded to BA", `${sc.baUpgrade}${sc.baUpgradeUnknownState ? ` +${sc.baUpgradeUnknownState} unknown` : ""}`, "Was Shipped, gone from the latest MCP pull. 'unknown' = departed with no recorded state, or while its readiness was unread — NOT counted as an upgrade."],
      ["Readiness unread (yest → now)", `${uy} → ${ut}`, "Shipped merchants counted above whose enrichment status came back blank. A spike means that pull was degraded."],
    ].map(([l, v, hint]) => ({ l, v, hint })),
    total: sc.shippedToday,
    unverified: !!(ba && ba.hasData && !ba.mcpVerified),
  };
}

/** BA ready box tooltip (the classic mcpBaReadyTip). */
export const baReadyTip = (r, green) => !r ? "Green on every BA readiness gate — Product Index · Enrichment Completed · BrandVoice · ClientConfig."
  : `Actionable: ${r.passed} test passed (upgrade) · ${r.jsDisabled} JS disabled (ask merchant to enable JS — Script Email)\nNot counted (${green} green in total): ${r.testFailing} test failing with readiness green (engineering) · ${r.notRun} no test verdict yet`;

/** What is blocking the BA upgrade — owners / steps / errors (GET /mcp/failures), all rows. */
export function failuresModel(f) {
  if (!f || !f.hasRun) return { ran: false, when: "no index run yet — blockers are only known after one", owners: [], steps: [], errors: [] };
  const carve = [f.nonShipped && `${f.nonShipped} not Shipped`, f.nonMcp && `${f.nonMcp} not MCP`, f.unknownState && `${f.unknownState} state unknown`].filter(Boolean);
  return { ran: true,
    when: `${f.queried} Shipped MCP merchant(s) in the last index run` + (carve.length ? `  ·  excluded: ${carve.join(" · ")} of ${f.queriedAll} queried` : "") + (f.mcpVerified ? "" : "  ·  ⚠ Experience unverified"),
    owners: (f.owners || []).map(o => ({ owner: o.owner, ours: !!o.actionable, merchants: isNum(o.merchants) ? o.merchants : null, failures: o.failures, action: o.action })),
    overlap: f.ownerOverlap > 0 ? `Stores sums to ${f.ownerMerchantSum} vs ${f.merchantsWithFailures} merchants with failures — ${f.ownerOverlap} are counted under more than one owner.` : "",
    steps: (f.steps || []).map(s => ({ step: s.step, merchants: s.merchants, top: String(s.topError ?? "").slice(0, 90), more: s.distinctErrors > 1 ? s.distinctErrors - 1 : 0, sample: (s.sampleAdIds || []).join(", ") })),
    errors: (f.errors || []).map(e => ({ merchants: e.merchants, step: e.step, error: String(e.error ?? "").slice(0, 140), owner: e.owner, sample: (e.sampleAdIds || []).join(", ") })) };
}

/** Analytics project link gaps (GET /mcp/analytics-gaps?limit=200). MISSING and UNKNOWN never summed. */
export function clarityModel(c) {
  if (!c || !c.hasData) return { ready: false, note: 'No dataset loaded — this is UNKNOWN, not "every merchant has a project".', rows: [], kpis: [null, null, null, null] };
  return { ready: true, kpis: [c.missingInScope, c.carvedOutMissing, c.unknown, c.linked],
    note: `${c.note} Scanned ${c.scanned} merchant(s); ${c.carvedOut} gap(s) on carved-out merchants are counted here and listed on no sheet.`
      + (c.truncated ? ` Showing the first ${(c.rows || []).length} — ${c.truncated} more in the export.` : ""),
    rows: (c.rows || []).map(r => ({ adID: r.adID, state: r.state, band: r.band, status: r.status, reason: r.reason })) };
}

/** Since yesterday (GET /mcp/overnight-diff): the classic tiles + caption; the BA label follows the population. */
export function overnightModel(d) {
  if (!d) return { label: "Upgraded to BA", caption: "", vals: [null, null, null, null] };
  const who = d.snapshotNs ? `[${d.comparedPopulation} vs its own last day] ` : "";
  const np = (d.newProblemBreakdown || []).map(b => `${b.status}:${b.count}`).join(" · ");
  const cov = !d.readStates ? "" : ` · read today: ${d.readStates.join(", ")} — other states carried from ${(d.carriedFrom || "?").replace("T", " ").slice(0, 16)} (not re-read)`;
  return { label: d.snapshotNs ? "Left this population" : "Upgraded to BA",
    // A run with no prior day has no diff: the classic page printed 0 there; here it is UNKNOWN.
    vals: d.hasData ? [d.problemsToday ?? null, d.newProblems ?? null, d.clearedProblems ?? null, d.baUpgrade ?? null] : [null, null, null, null],
    caption: who + (!d.hasData ? `${d.day} · no prior-day run to compare against yet — run once more after a new day to enable`
      : `since last run ${d.fromDay} ${String(d.fromTs).slice(11)} → ${String(d.toTs).slice(11)} · roster ${d.fromCount}→${d.toCount} · new AdIDs ${d.onlyInToday}${np ? ` · new: ${np}` : ""}` + cov) };
}

/** Shipped readiness for a chosen state ('__sf__' Shipped+Flighting · '__all__' · a state). */
export function stateReadiness(sr, sel, sumSF) {
  if (!sr) return null;
  const c = sel === "__sf__" ? sumSF(sr) : sel === "__all__" || !(sr.byState || {})[sel] ? sr.all : sr.byState[sel];
  if (!c) return null;
  const notRun = (c.notRunEnrFailed || 0) + (c.notRunEnrInProg || 0) + (c.notRunEnrMissing || 0) + (c.notRunEnrOk || 0);
  return { total: c.total ?? 0, pass: c.testPassed ?? 0, fail: c.testFailed ?? 0, notRun,
    js: isNum(c.testFailedJsDisabled) ? (c.testFailedJsDisabled ? `incl. ${c.testFailedJsDisabled} JS disabled` : "none JS disabled") : "",
    enr: [["Failed", c.notRunEnrFailed ?? 0, "bad"], ["In Progress", c.notRunEnrInProg ?? 0, "acc"], ["Missing", c.notRunEnrMissing ?? 0, "warn"], ["Completed", c.notRunEnrOk ?? 0, "ok"]],
    states: Object.keys(sr.byState || {}) };
}

/** The notes under Test Failed V1/V2, Missing steps and Safety cleared (index_done stats). null = the run did not report it. */
export function statNotes(s) {
  if (!s) return { tf: null, ms: null, sc: null, jsRows: null };
  const tf = isNum(s.tfV1) && isNum(s.tfV2) ? [
    s.tfV1ByIgnoring > 0 && `${s.tfV1ByIgnoring} of V1 qualify only because stale onboarding errors were ignored (portal says Fully Onboarded)`,
    s.onboardingUnknown > 0 && `${s.onboardingUnknown} merchant(s) published no onboarding rollup — counted V2 as UNKNOWN, never as onboarded`,
    Array.isArray(s.tfJsDisabledRows) && s.tfJsDisabledRows.length && `${s.tfJsDisabledRows.length} JS-disabled merchant(s) are NOT in V1/V2 — the test never ran; nothing to fix on our side`,
  ].filter(Boolean).join(" · ") : null;
  const ms = isNum(s.msActionable) ? [
    (s.msNever || s.msRetry) && `${s.msNever ?? 0} never triggered · ${s.msRetry ?? 0} tried before and still missing (${s.msMerchants ?? 0} merchants)`,
    s.msByDesign && `${s.msByDesign} missing enrichment step(s) on non-live merchants — by design, not counted`,
    s.enrFailedNonLive && `${s.enrFailedNonLive} enrichment failure(s) on NOT-live merchants — still real`,
  ].filter(Boolean).join(" · ") : null;
  const by = s.safetyClearedByState || {};
  const sc = isNum(s.safetyCleared) ? [
    Object.keys(by).length && `stuck in ${Object.keys(by).map(k => `${k} ${by[k]}`).join(" · ")}`,
    s.safetyClearedUnknownAge && `${s.safetyClearedUnknownAge} clearance(s) carry no timestamp — age UNKNOWN`,
    !s.safetyCleared && "none stuck — every confirmed false positive reached Merchant Testing or Shipped",
  ].filter(Boolean).join(" · ") : null;
  return { tf, ms, sc, jsRows: Array.isArray(s.tfJsDisabledRows) ? s.tfJsDisabledRows.map(r => ({ adID: r.adID, state: r.state, at: (r.finishedAt || "").slice(0, 16).replace("T", " ") || "—", why: r.reason })) : null };
}

/** The colour legend the classic All Details carried (ops, 2026-09-03 — "expected, not an incident"). */
export const LEGEND = {
  title: "Reading the colours (2026-09-03 — expected, not an incident)",
  rows: [["warn", "Orange — Missing enrichment on Shipped/Flighting, i.e. SLA overdue.", "Expected. These merchants sat in Blocked on Safety and were only just onboarded under the new safety-prompt standard, so their SLA clock started behind. The number is real; the alarm is not."],
    ["mute", "Grey — enrichment queued / not yet applied.", "Expected. The same influx put a backlog on enrichment. A backlog is the system working, not stalling — and retriggering does not make it faster. The retrigger guardrail fires enrichment only when it has Failed, or has stalled with no movement past the threshold."],
    ["bad", "Red — Failed.", "Never expected, in any state. This is the column to work."]],
};

/** The All Details KPI strip (the classic mcpRenderDash). In scope subtracts merchant-side blocked once an index run is known (§2). */
export function kStrip(last) {
  const p = last && last.parsed && last.parsed.stats, ix = last && last.index && last.index.stats;
  if (!p) return null;
  const pct = (n, d) => (d > 0 ? Math.round(n / d * 100) : 0);
  const cb = ix ? (ix.e2ClientBlocked ?? ix.clientBlocked ?? 0) : 0, inScope = Math.max(0, (p.inScope || 0) - cb);
  return [["In Scope", inScope, "acc"], ["BA Upgrade Ready (actionable)", ix ? (ix.baReady ? ix.baReady.actionable : (ix.baUpgradeReady ?? 0)) : null, "ok"],
    ["Product Index OK", ix ? `${pct(ix.passed || 0, ix.total || 0)}%` : null, "acc"], ["Enrichment Clean", inScope ? `${pct(inScope - (p.e2Failed || 0), inScope)}%` : null, "ok"],
    ["⛔ Merchant-side blocked (excluded)", ix ? (ix.e2ClientBlocked ?? ix.clientBlocked ?? 0) : null, "pur"]].map(([label, v, c]) => ({ label, v, c }));
}
