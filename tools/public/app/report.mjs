// The Daily Report (parity 4c-1, docs/redesign/PARITY.md) — PURE: no DOM, no fetch.
// The classic 📸 Report read ~70 tiles off the classic MCP tab's DOM; each tile was filled by one of
// ten server answers. tilesFrom() fills the SAME tiles, by the SAME rules, from those answers, so the
// numbers cannot drift from the classic page; reportModel() is mcpRenderReport()'s arithmetic and
// teamsReport() is mcpTeamsReport() — the Copy for Teams text, field for field.
// Only change from the classic page (the UNKNOWN rule): an enrichment-by-state tile the run never
// reported reads "—" (UNKNOWN), where the classic HTML started it at 0.

const D = "—";
const isN = v => typeof v === "number" && Number.isFinite(v);
const S = v => (v === null || v === undefined ? D : String(v));

/** The P1 (Shipped + Flighting) bucket of stateReadiness — the classic mcpShippedFlighting(). */
const SUM_KEYS = ["total", "testPassed", "testFailed", "testFailedJsDisabled", "notRunEnrFailed", "notRunEnrInProg", "notRunEnrMissing", "notRunEnrOk"];
export function shippedFlighting(data) {
  const sum = bs => { const o = {}; SUM_KEYS.forEach(k => { o[k] = 0; }); for (const b of bs) SUM_KEYS.forEach(k => { o[k] += b[k] || 0; }); return o; };
  if (!data) return sum([]);
  if (data.shippedFlighting) return data.shippedFlighting;
  const bs = data.byState || {};
  return sum(Object.keys(bs).filter(st => ["shipped", "flighting"].includes(String(st).toLowerCase().replace(/[\s_-]/g, ""))).map(st => bs[st]));
}
const delta = d => (!d ? "±0" : d > 0 ? `▲ +${d}` : `▼ ${d}`);
const coverageNote = d => (!d || !d.readStates ? "" : ` · read today: ${d.readStates.join(", ")} — other states carried from ${(d.carriedFrom || "?").replace("T", " ").slice(0, 16)} (not re-read)`);

const ONB = [["shipped_flighting", "Shipped + Flighting"], ["merchant_testing", "Merchant Testing"], ["processing", "Processing"], ["other", "Other states"]];

/**
 * Every tile the classic Report read, as its text. src = the server answers (any may be null = not read):
 * last (/mcp/last) · today (/mcp/today) · ba (/mcp/ba-upgrade) · sc (/mcp/state-compare) · od (/mcp/overnight-diff)
 * · analytics (/mcp/analytics-gaps) · failures (/mcp/failures). An unread answer leaves its tiles at "—" (UNKNOWN).
 */
export function tilesFrom({ last = null, today = null, ba = null, sc = null, od = null, analytics = null, failures = null } = {}) {
  const T = {}, set = (id, v) => { T[id] = S(v); };
  const p = last?.parsed?.stats ?? null, ix = last?.index?.stats ?? null;
  const e2 = g => {
    if (!g) return;
    for (const [k, key] of [["sf", "shipped_flighting"], ["mt", "merchant_testing"], ["pr", "processing"], ["ot", "other"]]) {
      const x = g[key] || {};
      set(`mcp-e2g-${k}-fail`, x.failed ?? 0); set(`mcp-e2g-${k}-prog`, x.inProgress ?? 0); set(`mcp-e2g-${k}-miss`, x.missing ?? 0);
    }
  };
  // 'parsed' (mcpApplyParsed)
  if (p) {
    set("mcp-s-total", p.total); set("mcp-s-oos", p.outOfScope); set("mcp-s-safety", p.safetyExcluded); set("mcp-s-scope", p.inScope);
    set("mcp-s-e2", p.enrichmentIssues); e2(p.e2ByGroup); set("mcp-s-bv", p.brandVoiceMissing); set("mcp-s-cc", p.clientConfigMissing);
  }
  // 'index_done'
  if (ix) {
    set("mcp-s-pi", ix.failed || 0);
    const miss = ix.webhookMissing || 0, unk = ix.webhookUnknown || 0, nc = ix.webhookNotChecked || 0;
    set("mcp-s-wh", nc > 0 && miss + unk === 0 ? "?" : miss + unk === 0 ? "✓" : miss + unk);
    if (isN(ix.enrichmentIssues)) { set("mcp-s-e2", ix.enrichmentIssues); e2(ix.e2ByGroup); }
    if (isN(ix.e2ClientBlocked) || isN(ix.clientBlocked)) set("mcp-k-clientblocked", ix.e2ClientBlocked ?? ix.clientBlocked ?? 0);
    if (isN(ix.baUpgradeReady)) set("mcp-s-ba", ix.baReady ? ix.baReady.actionable : ix.baUpgradeReady);
    if (isN(ix.tfV1) && isN(ix.tfV2)) {
      set("mcp-tf-v1", ix.tfV1); set("mcp-tf-v2", ix.tfV2);
      set("mcp-tf-js", Array.isArray(ix.tfJsDisabledRows) ? ix.tfJsDisabledRows.length : null);
    }
    if (isN(ix.msActionable)) { set("mcp-ms-todo", ix.msActionable); set("mcp-ms-cool", ix.msCooling ?? 0); set("mcp-ms-enrfail", ix.enrFailedTotal ?? 0); }
    if (isN(ix.safetyCleared)) { set("mcp-sc-total", ix.safetyCleared); set("mcp-sc-aged", ix.safetyClearedAged ?? 0); set("mcp-sc-open", ix.safetyClearanceOpen ?? 0); }
    if (ix.onbByGroup) T["mcp-onb-row"] = ONB.filter(([k]) => (ix.onbByGroup[k] || {}).total > 0).map(([k, l]) => `${ix.onbByGroup[k].merchants} ${l}`).join(" ") || D;
    if (isN(ix.vClaims)) { set("mcp-vf-ok", ix.vConfirmed ?? 0); set("mcp-vf-false", ix.vFalse ?? 0); set("mcp-vf-disp", ix.vDisputed ?? 0); set("mcp-vf-unv", ix.vUnverified ?? 0); }
    if (ix.stateReadiness) {
      const c = shippedFlighting(ix.stateReadiness);
      set("mcp-ship-pass", c.testPassed ?? 0); set("mcp-ship-fail", c.testFailed ?? 0);
      set("mcp-ship-notrun", (c.notRunEnrFailed || 0) + (c.notRunEnrInProg || 0) + (c.notRunEnrMissing || 0) + (c.notRunEnrOk || 0));
    }
  }
  // /mcp/today — the Report loads it on open, dataset or not.
  if (today) {
    if (!today.ready) ["new", "carried", "resolved", "fire", "held", "unread"].forEach(k => set(`mcp-t-${k}`, "–"));
    else {
      const unk = v => (today.baselineKnown ? v : "?");
      set("mcp-t-new", unk(today.newToday.length)); set("mcp-t-carried", today.carried.length); set("mcp-t-resolved", unk(today.resolved.length));
      set("mcp-t-fire", today.fireNow.length); set("mcp-t-held", today.held.reduce((n, h) => n + h.count, 0)); set("mcp-t-unread", today.notIndexed);
      // The baseline is NAMED, never "yesterday" by default (2026-12-18 audit: a 6-day-old baseline read "since yesterday").
      T.todayBase = today.baselineKnown ? `vs ${today.baselineDay}${today.baselineGapDays > 1 ? ` (${today.baselineGapDays} days back)` : ""}` : "no baseline — UNKNOWN";
    }
  }
  // mcpRenderDash — runs only once a dataset is parsed.
  const rows = { gates: [], errors: [] };
  if (p) {
    set("mcp-k-ba", ix ? (ix.baReady ? ix.baReady.actionable : (ix.baUpgradeReady ?? 0)) : "–");
    set("mcp-k-clientblocked", ix ? (ix.e2ClientBlocked ?? ix.clientBlocked ?? 0) : "–");
    if (od) {
      // No prior day ⇒ UNKNOWN, never 0 (2026-12-18 audit: "Upgraded to BA 0" with no baseline).
      const k = v => (od.hasData && isN(v) ? v : "?");
      set("mcp-c-resolved", k(od.problemsToday)); set("mcp-c-changed", k(od.newProblems)); set("mcp-c-unch", k(od.clearedProblems)); set("mcp-c-ba", k(od.baUpgrade));
      T.sinceBa = od.hasData ? `since ${od.fromDay}` : "no prior day — UNKNOWN";
      T.baLabel = od.snapshotNs ? "Left this population" : "Upgraded to BA";
      const who = od.snapshotNs ? `[${od.comparedPopulation} vs its own last day] ` : "";
      T.covered = !od.hasData ? `${who}${od.day} · no prior-day run to compare against yet — run once more after a new day to enable`
        : `${who}since last run ${od.fromDay} ${String(od.fromTs).slice(11)} → ${String(od.toTs).slice(11)} · roster ${od.fromCount}→${od.toCount} · new AdIDs ${od.onlyInToday}`
          + `${(od.newProblemBreakdown || []).length ? " · new: " + od.newProblemBreakdown.map(b => `${b.status}:${b.count}`).join(" · ") : ""}${coverageNote(od)}`;
    }
    let shippedNow = null;
    if (ba?.hasData) {
      shippedNow = ba.shippedTotal;
      set("mcp-sc-shipped", ba.shippedTotal);
      if (ba.hasRun) set("mcp-sc-inscope", ba.inScope);   // Shipped the index run read (in scope) — Overview's "of N Shipped in scope"
      set("mcp-sc-ready", ba.hasRun ? (ba.ready ? ba.ready.actionable : ba.readyToUpgrade) : "–");
      set("mcp-sc-blocked", ba.hasRun ? ba.blocked : "–"); set("mcp-fx-merchants", ba.hasRun ? ba.blocked : "–");
      set("mcp-ba-notidx", ba.hasRun ? ba.notIndexed : "–"); set("mcp-ba-split", ba.hasRun ? `${ba.blockedOurs} / ${ba.blockedClient}` : "–");
      const g = ba.gates || [];
      rows.gates = !ba.hasRun ? [{ note: "Run the index to populate." }]
        : g.length ? [...g.map(x => ({ cells: [`${x.actionable ? "🔧" : "⛔"} ${x.label}`, x.primary, x.total, String(x.topDetail ?? "").slice(0, 90), x.fix], tone: x.actionable ? "cyan" : "purple" })),
          { cells: ["Blocked total", ba.blocked, "", "", ""], total: true }]
        : [{ note: `No Shipped MCP merchant is blocked — all ${ba.readyToUpgrade} are ready to upgrade.`, tone: "green" }];
    }
    if (sc?.hasData) {
      const now = shippedNow == null ? sc.shippedToday : shippedNow;
      set("mcp-sc-shipped", now);
      // The change is read from ONE source — the end-of-day roster on both days (2026-12-18 audit: the loaded run's count
      // minus yesterday's roster read ▼-7 where the roster said -1).
      T["mcp-sc-shipped-d"] = isN(sc.shippedToday) && isN(sc.shippedYesterday)
        ? `${delta(sc.shippedToday - sc.shippedYesterday)} vs ${sc.shippedYesterday} on ${sc.fromDay} (end-of-day roster)` : "change UNKNOWN";
    }
    if (analytics?.hasData) { set("mcp-cl-missing", analytics.missingInScope); set("mcp-cl-unknown", analytics.unknown); set("mcp-cl-linked", analytics.linked); }
    if (failures) {
      if (!failures.hasRun) rows.errors = [{ note: "Run the index to populate." }];
      else {
        set("mcp-fx-failures", failures.totalFailures);
        rows.errors = (failures.errors || []).length ? failures.errors.map(e => ({ cells: [e.merchants, e.step, String(e.error ?? "").slice(0, 140), e.owner] }))
          : [{ note: "No errors in the last run.", tone: "green" }];
      }
    }
  }
  T.rows = rows;
  return T;
}

/** A tile as the classic txt(): "—" / blank ⇒ "–". */
export const txt = (T, id) => { const v = String(T[id] ?? "").replace(/\s+/g, " ").trim(); return v && v !== D ? v : "–"; };
/** A tile's leading integer, or null (UNKNOWN — never drawn as 0). The classic num(). */
export const num = (T, id) => { const m = txt(T, id).replace(/,/g, "").match(/-?\d+/); return m ? Number(m[0]) : null; };
export const pct = (a, b) => (a === null || b === null || !b ? null : Math.round(a / b * 100));

/** mcpRenderReport()'s arithmetic: the KPI strip, the highlights and the values Copy for Teams reads. */
/** `o.running`: a pull / index run is in progress — every not-yet-indexed merchant reads NEW, so the daily-change numbers
 *  are UNKNOWN until it ends (2026-12-29 UX review: the Report showed "3,542 New today" mid-run). */
export function reportModel(T, o = {}) {
  const n = id => num(T, id);
  const K = { scope: n("mcp-s-scope"), total: n("mcp-s-total"), shipped: n("mcp-sc-shipped"), ready: n("mcp-sc-ready"), blocked: n("mcp-sc-blocked"),
    upgraded: n("mcp-c-ba"), pass: n("mcp-ship-pass"), fail: n("mcp-ship-fail"), notrun: n("mcp-ship-notrun"),
    newT: o.running ? null : n("mcp-t-new"), resolved: o.running ? null : n("mcp-t-resolved"), carried: o.running ? null : n("mcp-t-carried"), fire: n("mcp-t-fire"), held: n("mcp-t-held"), mside: n("mcp-k-clientblocked") };
  const tested = [K.pass, K.fail, K.notrun].some(x => x === null) ? null : K.pass + K.fail + K.notrun;
  const passPct = pct(K.pass, tested), readyPct = pct(K.ready, K.shipped), scopePct = pct(K.scope, K.total), blockedPct = pct(K.blocked, K.shipped);
  const shipD = txt(T, "mcp-sc-shipped-d");
  const f = v => v.toLocaleString();
  const kpis = [
    { label: "In scope", v: K.scope, c: "accent", sub: K.total === null ? "of UNKNOWN pulled" : `${scopePct ?? "–"}% of ${f(K.total)} pulled`, share: scopePct },
    { label: "Shipped on MCP", v: K.shipped, c: "cyan", sub: `${shipD !== "–" ? shipD : "vs yesterday: UNKNOWN"}${n("mcp-sc-inscope") !== null && n("mcp-sc-inscope") !== K.shipped ? ` · ${f(n("mcp-sc-inscope"))} in scope` : ""}` },
    { label: "Ready to upgrade", v: K.ready, c: "green", sub: readyPct === null ? "share of Shipped UNKNOWN" : `${readyPct}% of ${f(K.shipped)} Shipped`, share: readyPct },
    { label: "Blocked (Shipped)", v: K.blocked, c: "red", sub: K.shipped === null || K.blocked === null ? "" : `${blockedPct}% of ${f(K.shipped)} Shipped`, share: blockedPct },
    { label: T.baLabel ?? "Upgraded to BA", v: K.upgraded, c: "purple", sub: T.sinceBa ?? "baseline UNKNOWN" },
    { label: "Test pass rate", v: passPct, c: "green", sub: tested === null ? "tests UNKNOWN" : `Shipped + Flighting: ${K.pass} of ${tested} passed · ${K.fail} failed · ${K.notrun} not run`, share: passPct, pctv: true },
    { label: "New today", v: K.newT, c: "red", sub: o.running ? "a pull is running — UNKNOWN until it ends" : K.newT === null ? "no baseline — UNKNOWN, not 0" : `${K.resolved ?? "?"} resolved · ${K.carried ?? "?"} carried · ${T.todayBase ?? ""}` },
    { label: "Steps to fire", v: K.fire, c: "cyan", sub: K.held === null ? "" : `${f(K.held)} held by guardrail` },
  ];
  // Highlights — only numbers > 0 speak, worst first, at most 5.
  const hl = [];
  const vs = T.todayBase && !/UNKNOWN/.test(T.todayBase) ? ` ${T.todayBase}` : "";
  if (K.newT) hl.push(["red", `${K.newT} new blocker(s)${vs}`]);
  if (K.blocked) hl.push(["red", `${K.blocked} Shipped merchant(s) blocked from BA${blockedPct !== null ? ` (${blockedPct}% of ${f(K.shipped)} Shipped)` : ""}`]);
  if (K.fail) hl.push(["orange", `${K.fail} test failure(s)${passPct !== null ? ` — pass rate ${passPct}%` : ""}`]);
  if (K.fire) hl.push(["cyan", `${K.fire} missing step(s) cleared to retrigger`]);
  if (K.ready) hl.push(["green", `${K.ready} Shipped merchant(s) ready to upgrade`]);
  if (K.resolved) hl.push(["green", `${K.resolved} resolved (read today and clean)${vs}`]);
  if (K.mside) hl.push(["muted", `${K.mside} merchant-side blocked (theirs to fix)`]);
  return { K, tested, passPct, readyPct, scopePct, shipD, kpis, hl: hl.slice(0, 5), sinceBa: T.sinceBa ?? null, todayBase: T.todayBase ?? null };
}

/** The table cards below the charts — [title, [[label, tile id, colour]], bars?, extra]. The classic layout, in order. */
export const CARDS = [
  ["Scope", [["Total", "mcp-s-total"], ["In scope", "mcp-s-scope", "green"], ["Removed", "mcp-s-oos", "red"], ["Not Safe", "mcp-s-safety", "orange"], ["Merchant-side blocked", "mcp-k-clientblocked", "red"]]],
  ["📦 Shipped → BA", [["Shipped on MCP", "mcp-sc-shipped"], ["vs yesterday", "mcp-sc-shipped-d"], ["Ready to upgrade", "mcp-sc-ready", "green"], ["Blocked", "mcp-sc-blocked", "red"],
    ["BA ready (actionable)", "mcp-k-ba", "cyan"], ["Upgraded to BA (since the previous run-day)", "mcp-c-ba", "purple"]]],
  ["📈 Daily change", [["Live enrichment missing/failed", "mcp-c-resolved", "orange"], ["…new since the previous run-day", "mcp-c-changed", "red"], ["…cleared", "mcp-c-unch", "green"]], true,
    ["📅 Today", [["New", "mcp-t-new", "red"], ["Carried", "mcp-t-carried", "orange"], ["Resolved", "mcp-t-resolved", "green"], ["Steps to fire", "mcp-t-fire", "cyan"],
      ["Held by guardrail", "mcp-t-held", "purple"], ["Not indexed", "mcp-t-unread"]]]],
  ["Readiness", [["Enrichment Stage 2", "mcp-s-e2", "orange"], ["BrandVoice missing", "mcp-s-bv"], ["ClientConfig missing", "mcp-s-cc"], ["Product Index", "mcp-s-pi", "red"],
    ["Webhooks", "mcp-s-wh", "orange"], ["BA Upgrade Ready", "mcp-s-ba", "green"]], true, "e2"],
  ["🧪 Tests", [["Passed", "mcp-ship-pass", "green"], ["Failed", "mcp-ship-fail", "red"], ["Not run", "mcp-ship-notrun", "orange"], ["V1 · Green + Onboarded", "mcp-tf-v1", "orange"],
    ["V2 · Incomplete", "mcp-tf-v2", "red"], ["JS disabled", "mcp-tf-js"]]],
  ["🛠 Steps & safety", [["Steps to trigger", "mcp-ms-todo", "orange"], ["In cooldown", "mcp-ms-cool", "cyan"], ["Enrichment failed", "mcp-ms-enrfail", "red"],
    ["Safety cleared, stuck", "mcp-sc-total", "red"], ["…> 7 days", "mcp-sc-aged", "orange"], ["Awaiting verdict", "mcp-sc-open", "cyan"]], true],
  ["✔ Verification · Analytics", [["Confirmed", "mcp-vf-ok", "green"], ["False errors", "mcp-vf-false", "orange"], ["Disputed", "mcp-vf-disp", "red"], ["Unverified", "mcp-vf-unv", "cyan"],
    ["No Analytics project", "mcp-cl-missing", "orange"], ["Analytics UNKNOWN", "mcp-cl-unknown"], ["Analytics linked", "mcp-cl-linked", "green"]], true],
  ["🚧 BA blockers", [["Blocked from BA", "mcp-fx-merchants", "red"], ["Step failures", "mcp-fx-failures", "orange"], ["Not indexed", "mcp-ba-notidx"], ["Ours / client's", "mcp-ba-split", "cyan"]], true, "onb"],
];
export const E2_ROWS = [["Shipped+Flighting", "sf"], ["Merchant Testing", "mt"], ["Processing", "pr"], ["Other", "ot"]];

/** "Not verified" is its own number, never folded into resolved. */
const ret = (r, days, f) => {
  if (!r) return "not loaded yet — UNKNOWN";
  if (r.error) return "could not be read — UNKNOWN";
  const t = r.total;
  return `${f(t.merchants)} merchants retriggered in the last ${days} days · ${f(t.resolved)} resolved${t.merchants ? ` (${Math.round(t.resolved / t.merchants * 100)}%)` : ""} · ${f(t.stillMissing)} still missing · ${f(t.left)} left the pull · ${f(t.notVerified)} not verified`;
};

/** 📋 Copy for Teams — the classic mcpTeamsReport(): rich HTML (bold, bullets, a small table) + the same as plain text. No adIDs. */
export function teamsReport(m, { journal = null, retrig = null, days = 14, dsLabel = "", now = new Date() } = {}) {
  const K = m.K, f = x => (x === null || x === undefined ? "UNKNOWN" : Number(x).toLocaleString());
  const day = now.toLocaleDateString([], { year: "numeric", month: "short", day: "numeric" });
  const H = s => String(s).replace(/[&<>]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
  const head = [
    ["In scope", K.scope === null ? "UNKNOWN" : `${f(K.scope)}${K.total !== null ? ` of ${f(K.total)} pulled (${m.scopePct}%)` : ""}`],
    ["Shipped on MCP", `${f(K.shipped)}${m.shipD && m.shipD !== "–" ? ` (${m.shipD})` : ""} · ready to upgrade ${f(K.ready)}${m.readyPct !== null ? ` (${m.readyPct}%)` : ""} · blocked ${f(K.blocked)}`],
    [`Upgraded to BA (${m.sinceBa ?? "baseline UNKNOWN"})`, f(K.upgraded)],
    ["Tests (Shipped + Flighting)", m.tested === null ? "UNKNOWN" : `${f(K.pass)} pass · ${f(K.fail)} fail · ${f(K.notrun)} not run (pass rate ${m.passPct}%)`],
    [`Today (${m.todayBase ?? "baseline UNKNOWN"})`, K.newT === null ? `new / resolved UNKNOWN (no baseline) · ${f(K.carried)} carried` : `${f(K.newT)} new · ${f(K.resolved)} resolved (read today and clean) · ${f(K.carried)} carried`],
    ["Steps cleared to retrigger", `${f(K.fire)}${K.held !== null ? ` · ${f(K.held)} held by the guardrail` : ""}`],
    ["Merchant-side blocked (theirs to fix)", f(K.mside)],
  ];
  const es = journal?.entries ?? [];
  const hhmm = ts => new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const runs = es.map(e => [e.dataset, hhmm(e.ts), f(e.n.inScope),
    [e.n.testPass, e.n.testFail, e.n.testNotRun].some(x => x === null || x === undefined) ? "UNKNOWN" : `${f(e.n.testPass)} / ${f(e.n.testFail)} / ${f(e.n.testNotRun)}`,
    f(e.today.fireNow), e.today.baselineKnown ? f(e.today.newToday) : "no baseline", e.today.baselineKnown ? f(e.today.resolved) : "no baseline",
    e.today.baselineKnown && e.today.left !== undefined && e.today.left !== null ? f(e.today.left) : "–"]);
  // Each run's tests are over its OWN in-scope population — never the Shipped + Flighting headline above.
  const runHead = ["Run", "When", "In scope", "Tests P / F / Not run (its scope)", "Steps to fire", "New", "Resolved", "Left (not resolved)"];
  const retrigLine = ret(retrig, days, f);
  const u = journal?.uniqueMerchants ?? {};
  // DAILY, said on its face (2026-12-18, ops: "Daily Report concept … extend to Weekly but clearly mentioned").
  const title = `Merchant Issue Detection — DAILY report · ${day} (one day)`;
  const runsHead = es.length ? ` — ${es.length} run(s), ${f(u.total)} unique merchants (runs overlap — not summed)` : " — no run finished today";
  const html = `<div><p><b>${H(title)}</b>${dsLabel ? `<br><i>Loaded dataset: ${H(dsLabel)}</i>` : ""}</p>`
    + `<ul>${head.map(([k, v]) => `<li><b>${H(k)}:</b> ${H(v)}</li>`).join("")}</ul>`
    + (m.hl.length ? `<p><b>⚡ Highlights</b></p><ul>${m.hl.map(([, s]) => `<li>${H(s)}</li>`).join("")}</ul>` : "")
    + `<p><b>🗓 Today's runs</b>${runsHead}</p>`
    + (es.length ? `<table border="1" cellpadding="4" style="border-collapse:collapse"><tr>${runHead.map(x => `<th>${x}</th>`).join("")}</tr>`
      + runs.map(rw => `<tr>${rw.map(c => `<td>${H(c)}</td>`).join("")}</tr>`).join("") + `</table>` : "")
    + `<p><b>🔁 Retriggers:</b> ${H(retrigLine)}</p><p><i>UNKNOWN = not read, never 0.</i></p></div>`;
  const text = [title, dsLabel ? `Loaded dataset: ${dsLabel}` : "", "", ...head.map(([k, v]) => `• ${k}: ${v}`),
    ...(m.hl.length ? ["", "⚡ Highlights", ...m.hl.map(([, s]) => "• " + s)] : []),
    "", `🗓 Today's runs${runsHead}`, ...runs.map(rw => "• " + rw.map((c, i) => (i < 2 ? c : `${runHead[i]} ${c}`)).join(" · ")),
    "", `🔁 Retriggers: ${retrigLine}`, "", "UNKNOWN = not read, never 0."].filter((x, i, a) => !(x === "" && a[i - 1] === "")).join("\n");
  return { html, text };
}

/** The image's file name — the classic one. */
export const pngName = (now = new Date()) => `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}_MCP-Daily-Report.png`;
