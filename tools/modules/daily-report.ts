/**
 * daily-report.ts — THE Daily Report (2026-12-18, build order step 4; ops 2026-12-17: "retriggers per state, merchants
 * resolved, upgraded to BA, still blocked by reason" — as TEXT, the period always stated).
 *
 * PURE: every input is read by the route (`GET /mcp/daily-report`) and passed in, so the tests need no files.
 * Rules it keeps (OPERATING-RULES §0, §7c, report-numbers):
 *  - ONE DAY. The title says DAILY and the day; every comparison names the baseline day it used.
 *  - UNKNOWN is never 0: a number that could not be read is null and prints "UNKNOWN".
 *  - Runs are NOT summed — populations overlap. Each run's line is about its own population; the day count of merchants
 *    is the journal's de-duplicated union.
 *  - Resolved = read today in scope AND clean. LEFT is its own number, never resolved.
 *  - Sends per state come from the ledger's own `state` (recorded at the send); an entry without one is "UNKNOWN (not recorded)".
 *  - A Weekly report is NOT this report with 7 days summed — it counts distinct merchants: weekly-report.ts.
 */
import type { LedgerEntry } from "./retrigger-guard";
import type { OutcomeReport } from "./retrigger-outcomes";
import type { CoverageRow, McpCensus } from "./mcp-census";

/** A journal entry as `journalView` serves it (no id lists). Only the fields the report reads. */
export interface ReportRun {
  ts: string; dataset: string; population: string; readStates?: string[];
  n: { pulled: number | null; inScope: number | null; merchantBlocked: number | null; testPass: number | null; testFail: number | null; testNotRun: number | null; stepsToFire: number | null };
  today: {
    baselineKnown: boolean; baselineDay?: string; baselineGapDays?: number;
    newToday: number | null; carried: number | null; resolved: number | null; left?: number | null; byDesignNow?: number | null;
    /** Still blocked (new + carried) by the triage's worst-blocker kind. Absent on entries before 2026-12-18. */
    blockedByKind?: Record<string, number>;
    merchantBlockedCarried?: number | null;
  };
}

export interface DailyReportInput {
  day: string;                                   // YYYY-MM-DD the report is about
  runs: ReportRun[];
  uniqueMerchants: { total: number; mcp: number; nonMcp: number; unknown: number } | null;
  ledger: LedgerEntry[];                         // every entry; filtered to the day here
  /** retriggerOutcomes(…, days = 1, day) — null = could not be read. */
  outcomes: OutcomeReport | null;
  census: McpCensus | null;
  coverage: CoverageRow[] | null;
  /** MCP roster: merchants gone from the MCP list since the baseline day. null = no baseline (UNKNOWN). */
  upgraded: { count: number; fromDay: string } | null;
  /** The daily pulls (dropdown labels): one with no run today is named "not run yet", never read as clean. */
  expected?: string[];
  /** localDay(ts) — injected so the tests are not timezone-bound. */
  localDay: (ts: string) => string;
}

export const KIND_LABEL: Record<string, string> = {
  step_failed: "A step failed", step_missing: "A step is missing", enrichment_failed: "Enrichment failed",
  merchant_blocked: "Merchant-side (theirs to fix)", unknown: "Not indexed (UNKNOWN)",
};

/** What a ledger action is, in words — the Sends table's columns. */
export function sendKind(action: string): string {
  if (action.startsWith("onboarding:")) return "Step retrigger";
  if (action === "webhooks") return "Webhooks";
  if (action === "brandvoice") return "Brand Voice";
  if (action === "safety") return "Safety re-run";
  if (action === "test_trigger") return "Test trigger";
  if (action.startsWith("status:")) return "Status move";
  if (action === "pre_onboarding_check") return "Pre-onboarding";
  return "Other";
}

const UNREC = "UNKNOWN (not recorded)";
/** Ledger MARKERS recorded beside a real send (2026-12-29: 38 of 138 "sends" were these — "Other 31" in Bug Fixing was
 *  one `skiplive` per skip-live Enrichment retrigger). Not a send: never counted; skip-live is shown on its state's row. */
export const LEDGER_MARKERS: ReadonlySet<string> = new Set(["skiplive", "refresh30"]);

export interface DailyReport {
  title: string; day: string;
  census: { total: number | null; at: string; rows: CoverageRow[]; notRead: CoverageRow[]; read: CoverageRow[]; outOfScope: CoverageRow[]; gaps: CoverageRow[] };
  notRunYet: string[];
  runs: Array<ReportRun & { baseline: string }>;
  uniqueMerchants: DailyReportInput["uniqueMerchants"];
  sends: { total: number; kinds: string[]; byState: Array<{ state: string; total: number; byKind: Record<string, number>; skipLive: number }> };
  outcomes: { merchants: number; resolved: number; stillMissing: number; left: number; notVerified: number } | null;
  upgraded: DailyReportInput["upgraded"];
  blocked: Array<{ kind: string; label: string; count: number }>;
  blockedKnown: boolean;
}

export function buildDailyReport(i: DailyReportInput): DailyReport {
  const today = i.ledger.filter(e => e?.adID && e.ts && i.localDay(e.ts) === i.day && (e.tool === "fix-queue" || e.tool === "merchant-fixer" || e.tool === "webhook-list"));
  const sent = today.filter(e => !LEDGER_MARKERS.has(e.action));
  const skipLive = new Map<string, number>();
  for (const e of today) if (e.action === "skiplive") skipLive.set(e.state || UNREC, (skipLive.get(e.state || UNREC) ?? 0) + 1);
  const kinds = [...new Set(sent.map(e => sendKind(e.action)))].sort();
  const byState = new Map<string, Map<string, number>>();
  for (const e of sent) {
    const st = e.state || UNREC, m = byState.get(st) ?? new Map<string, number>();
    m.set(sendKind(e.action), (m.get(sendKind(e.action)) ?? 0) + 1); byState.set(st, m);
  }
  // Still blocked by reason — summed ONLY where every run carries it; one run without ⇒ UNKNOWN (an older entry).
  const blockedKnown = i.runs.length > 0 && i.runs.every(r => r.today.blockedByKind);
  const bk = new Map<string, number>();
  if (blockedKnown) for (const r of i.runs) for (const [k, n] of Object.entries(r.today.blockedByKind!)) bk.set(k, (bk.get(k) ?? 0) + n);
  return {
    title: `DAILY report · ${i.day} (one day — not a week)`, day: i.day,
    census: { total: i.census?.total ?? null, at: i.census?.at ?? "", rows: i.coverage ?? [], notRead: (i.coverage ?? []).filter(r => r.status !== "read"),
      read: (i.coverage ?? []).filter(r => r.status === "read"),
      outOfScope: (i.coverage ?? []).filter(r => r.status === "not_read" && r.skippedBy),
      gaps: (i.coverage ?? []).filter(r => r.status !== "read" && !r.skippedBy) },
    notRunYet: (i.expected ?? []).filter(l => !i.runs.some(r => r.dataset === l)),
    runs: [...i.runs].sort((a, b) => a.ts.localeCompare(b.ts)).map(r => ({
      ...r,
      baseline: !r.today.baselineKnown ? "first run — nothing to compare (new / resolved UNKNOWN)"
        : r.today.baselineDay ? `vs ${r.today.baselineDay}${(r.today.baselineGapDays ?? 0) > 1 ? ` (${r.today.baselineGapDays} days back)` : ""}` : "baseline day not recorded",
    })),
    uniqueMerchants: i.uniqueMerchants,
    sends: {
      total: sent.length, kinds,
      byState: [...byState].map(([state, m]) => ({ state, total: [...m.values()].reduce((a, b) => a + b, 0), byKind: Object.fromEntries(m), skipLive: skipLive.get(state) ?? 0 }))
        .sort((a, b) => (a.state === UNREC ? 1 : 0) - (b.state === UNREC ? 1 : 0) || b.total - a.total || a.state.localeCompare(b.state)),
    },
    outcomes: i.outcomes ? { merchants: i.outcomes.total.merchants, resolved: i.outcomes.total.resolved, stillMissing: i.outcomes.total.stillMissing,
      left: i.outcomes.total.left, notVerified: i.outcomes.total.notVerified } : null,
    upgraded: i.upgraded,
    blocked: [...bk].map(([kind, count]) => ({ kind, label: KIND_LABEL[kind] ?? kind, count })).sort((a, b) => b.count - a.count),
    blockedKnown,
  };
}

const f = (x: number | null | undefined) => (x === null || x === undefined ? "UNKNOWN" : Number(x).toLocaleString("en-US"));

/** The report as text and as HTML TABLES (2026-12-29, ops: "table view … more visual … I cannot use in team chat"). The
 *  HTML is what Teams pastes (tables, bold, emoji survive; colours may not, so nothing rests on colour). No adIDs. */
export interface ReportTable { title: string; head: string[]; rows: string[][]; notes?: string[]; empty?: string }
export function dailyReportText(r: DailyReport): { text: string; html: string; tables: ReportTable[] } {
  const H = (s: string) => s.replace(/[&<>]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]!));
  const bk = (x: DailyReport["runs"][number], k: string) => (x.today.blockedByKind ? f(x.today.blockedByKind[k] ?? 0) : "UNKNOWN");
  const known = (x: DailyReport["runs"][number], v: number | null | undefined) => (x.today.baselineKnown ? f(v) : "—");
  const bar = (n: number, max: number) => "🟦".repeat(Math.max(1, Math.round((n / Math.max(1, max)) * 10)));
  const sentKinds = r.sends.kinds;

  type T = ReportTable;
  const tables: T[] = [];
  tables.push({ title: "📊 At a glance", head: ["MCP merchants", "In scope today (distinct)", "Sends", "Retriggers resolved", "Upgraded to BA"],
    rows: [[r.census.total === null ? "UNKNOWN" : f(r.census.total),
      r.uniqueMerchants ? f(r.uniqueMerchants.total) : "UNKNOWN",
      f(r.sends.total),
      // Never a sum of the runs' Resolved (populations overlap): the retriggers judged by the next run.
      !r.outcomes ? "UNKNOWN" : r.outcomes.merchants ? `${f(r.outcomes.resolved)} of ${f(r.outcomes.merchants)}` : "none sent",
      r.upgraded ? `${f(r.upgraded.count)} (since ${r.upgraded.fromDay})` : "UNKNOWN"]] });
  tables.push({ title: "🧭 Pulls today (each about its own population — never summed)",
    head: ["Pull", "UTC", "In scope", "Compared with", "🆕 New", "✅ Resolved", "↪ Left", "⏳ Carried", "🔴 Step failed", "🟠 Step missing", "Tests ✅ / ❌ / ⚪ not run"],
    rows: r.runs.map(x => [x.dataset, x.ts.slice(11, 16), f(x.n.inScope),
      x.today.baselineKnown ? x.baseline.replace(/^vs /, "") : "first run — nothing to compare",
      known(x, x.today.newToday), known(x, x.today.resolved), known(x, x.today.left), f(x.today.carried),
      bk(x, "step_failed"), bk(x, "step_missing"), `${f(x.n.testPass)} / ${f(x.n.testFail)} / ${f(x.n.testNotRun)}`]),
    empty: "No pull finished today.",
    notes: [...(r.notRunYet.length ? [`⚪ Not run yet today: ${r.notRunYet.join(" · ")} — its numbers are UNKNOWN, not zero.`] : []),
      ...(r.runs.some(x => !x.today.baselineKnown) ? ["“—” = first run of that pull: nothing earlier to compare, so new / resolved are UNKNOWN."] : [])] });
  const max = Math.max(0, ...r.census.read.map(c => c.count));
  tables.push({ title: `📦 MCP merchants by state${r.census.at ? ` (list read ${r.census.at.slice(11, 16)} UTC)` : ""}`, head: ["State", "Merchants", "", "Read by"],
    rows: r.census.read.map(c => [c.state, f(c.count), bar(c.count, max), c.owner ?? ""]),
    empty: r.census.total === null ? "UNKNOWN — no MCP list was read today." : "No MCP state is read by a pull.",
    notes: [
      ...(r.census.outOfScope.length ? [`Out of scope (by design, not worked): ${r.census.outOfScope.map(c => `${c.state} ${f(c.count)}`).join(" · ")} — ${[...new Set(r.census.outOfScope.map(c => c.skippedBy))].join(", ")} leaves them out.`] : []),
      ...(r.census.gaps.length ? [`⚠ NOT READ by any pull: ${r.census.gaps.map(c => `${c.status === "unknown_state" ? "state blank" : c.state} ${f(c.count)}`).join(" · ")} — no pull covers them (UNKNOWN).`] : [])] });
  tables.push({ title: "🛠 Sends today, by state at the send", head: ["State", "Total", ...sentKinds],
    rows: r.sends.byState.map(s => [s.state, f(s.total), ...sentKinds.map(k => {
      const n = s.byKind[k] ?? 0; return k === "Step retrigger" && s.skipLive ? `${f(n)} (${f(s.skipLive)} skip-live)` : n ? f(n) : "—"; })]),
    empty: "No send today." });
  tables.push({ title: "🔁 Retriggers judged by the next run", head: ["Merchants sent to", "✅ Resolved", "Still there", "Left the pull", "⏳ Not verified yet"],
    rows: r.outcomes && r.outcomes.merchants ? [[f(r.outcomes.merchants), f(r.outcomes.resolved), f(r.outcomes.stillMissing), f(r.outcomes.left), f(r.outcomes.notVerified)]] : [],
    empty: !r.outcomes ? "UNKNOWN — could not be read." : "No retrigger sent today." });

  const head = `Merchant Issue Detection — ${r.title}`;
  const foot = "UNKNOWN = not read, never 0.";
  // Plain text: each table as aligned columns.
  const textTable = (t: T) => {
    if (!t.rows.length) return [t.title, `  ${t.empty ?? ""}`, ...(t.notes ?? []).map(n => `  ${n}`)];
    const w = t.head.map((h, i) => Math.max(h.length, ...t.rows.map(row => (row[i] ?? "").length)));
    const line = (c: string[]) => "  " + c.map((x, i) => (x ?? "").padEnd(w[i])).join("  ").trimEnd();
    return [t.title, line(t.head), ...t.rows.map(line), ...(t.notes ?? []).map(n => `  ${n}`)];
  };
  const text = [head, "", ...tables.flatMap(t => [...textTable(t), ""]), foot].join("\n");
  const td = "border:1px solid #c8c8d0;padding:4px 8px", th = `${td};background:#eef0fb;text-align:left`;
  const num = (x: string) => /^[\d,]+( |$)|^UNKNOWN|^—$/.test(x);
  const htmlTable = (t: T) => `<p><b>${H(t.title)}</b></p>`
    + (t.rows.length ? `<table style="border-collapse:collapse" border="1" cellpadding="4"><tr>${t.head.map(h => `<th style="${th}">${H(h)}</th>`).join("")}</tr>`
      + t.rows.map(row => `<tr>${row.map((c, i) => `<td style="${td}${i && num(c) ? ";text-align:right" : ""}">${i === 0 ? `<b>${H(c)}</b>` : H(c)}</td>`).join("")}</tr>`).join("") + `</table>`
      : `<p>${H(t.empty ?? "")}</p>`)
    + (t.notes ?? []).map(n => `<p style="margin:2px 0"><i>${H(n)}</i></p>`).join("");
  const html = `<div><p><b>📋 ${H(head)}</b></p>${tables.map(htmlTable).join("")}<p><i>${H(foot)}</i></p></div>`;
  return { text, html, tables };
}

/** The Excel version — sheets as arrays of rows (the route writes them with writeXlsx). */
export function dailyReportSheets(r: DailyReport): Array<[string, unknown[][]]> {
  const u = (x: number | null | undefined) => (x === null || x === undefined ? "UNKNOWN" : x);
  return [
    ["Report", dailyReportText(r).text.split("\n").map(l => [l])],
    ["MCP Census", [["State", "MCP merchants", "Read by", "Also read by", "Status"],
      ...r.census.rows.map(c => [c.state, c.count, c.owner ?? "NOT READ", c.alsoReadBy.join(", "), c.status])]],
    ["Runs", [["Run", "Time (UTC)", "Population", "In scope", "Baseline", "New", "Resolved", "Left (not resolved)", "Carried", "Now by design", "Tests pass", "Tests fail", "Tests not run", "Steps to fire"],
      ...r.runs.map(x => [x.dataset, x.ts.slice(11, 16), x.population, u(x.n.inScope), x.baseline,
        x.today.baselineKnown ? u(x.today.newToday) : "UNKNOWN", x.today.baselineKnown ? u(x.today.resolved) : "UNKNOWN",
        x.today.baselineKnown ? u(x.today.left) : "UNKNOWN", u(x.today.carried), u(x.today.byDesignNow), u(x.n.testPass), u(x.n.testFail), u(x.n.testNotRun), u(x.n.stepsToFire)])]],
    ["Sends by State", [["State at send", "Total", ...r.sends.kinds], ...r.sends.byState.map(s => [s.state, s.total, ...r.sends.kinds.map(k => s.byKind[k] ?? 0)])]],
    ["Still Blocked", r.blockedKnown ? [["Reason", "Merchants (summed over runs)"], ...r.blocked.map(b => [b.label, b.count])] : [["UNKNOWN — a run today did not record its reasons"]]],
  ];
}
