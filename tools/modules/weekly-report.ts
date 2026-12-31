/**
 * weekly-report.ts — THE Weekly report (2026-12-18; the Daily Report's rule, written down when it was built: "a Weekly
 * report is NOT this report with 7 days summed — it would count DISTINCT merchants").
 *
 * PURE: the route (`GET /mcp/weekly-report`) reads every input and passes it in, so the tests need no files.
 * Rules it keeps (OPERATING-RULES §0, §7c, the Daily Report):
 *  - SEVEN local days ending on `day`, named in the title. Every number is a count of DISTINCT merchants over the week
 *    (a merchant in five runs is one merchant), except where a line says "sends" — those are send counts, labelled so.
 *  - UNKNOWN is never 0: no baseline / nothing read ⇒ null ⇒ "UNKNOWN".
 *  - Cleared = had an issue at the week's baseline AND read at the week's last run with none. Left the pull / out of
 *    scope and not read are their own numbers, never cleared.
 *  - A day with no run is named, never read as a quiet day.
 */
import type { LedgerEntry } from "./retrigger-guard";
import type { OutcomeReport } from "./retrigger-outcomes";
import type { IssueSnap } from "./issue-tracker";
import { sendKind } from "./daily-report";

export const WEEK_DAYS = 7;

/** The seven local days ending on `day` (oldest first). Local calendar, DST-safe. */
export function weekDays(day: string, n = WEEK_DAYS): string[] {
  const out: string[] = [];
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(`${day}T00:00:00`); d.setDate(d.getDate() - i);
    out.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`);
  }
  return out;
}

/** One day's journal, with the id lists (the route reads them; never served raw). */
export interface WeekJournalDay {
  day: string;
  entries: Array<{ dataset: string; ids?: { mcp: string[]; nonMcp: string[]; unknown: string[] };
    today?: { blockedByKind?: Record<string, number> } }>;
}

export interface WeeklyReportInput {
  day: string;                                    // the week's LAST day
  journal: WeekJournalDay[];                      // one per day of the week (empty entries = no run that day)
  ledger: LedgerEntry[];                          // every entry; filtered to the week here
  outcomes: OutcomeReport | null;                 // retriggerOutcomes(…, 7, day) — its total is already per merchant
  /** Every issue snapshot (allIssueSnaps), oldest first. */
  snaps: IssueSnap[];
  /** MCP roster: the last EOD BEFORE the week (baseline) and each EOD inside it. null baseline ⇒ UNKNOWN. */
  roster: { baseline: { day: string; ids: string[] } | null; days: Array<{ day: string; ids: string[] }> };
  localDay: (ts: string) => string;
}

/** left = gone from the pull (and, when the MCP list is known, from the MCP list too) · out_of_scope = still pulled but out of
 *  its scope now, OR no longer pulled but still on the MCP list — a scope change, never "left" (2026-12-18: MCP Only reads
 *  fewer states since 12-17, and 2,550 merchants read as "left the pull" while still on the list). */
export type MerchantWeekOutcome = "cleared" | "still" | "left" | "out_of_scope" | "unknown";

export interface WeeklyDatasetLine {
  dataset: string; baselineTs: string; endTs: string; baselineDay: string; endDay: string;
  hadIssue: number; cleared: number; still: number; left: number; outOfScope: number; unknown: number; newIssue: number;
}

export interface WeeklyReport {
  title: string; from: string; to: string; days: string[];
  daysWithRun: string[]; daysWithoutRun: string[];
  inScope: { total: number; mcp: number; nonMcp: number; unknown: number } | null;
  sends: { sends: number; merchants: number; byState: Array<{ state: string; merchants: number }>; byKind: Array<{ kind: string; merchants: number }> };
  outcomes: { merchants: number; resolved: number; stillMissing: number; left: number; notVerified: number } | null;
  issues: { lines: WeeklyDatasetLine[]; merchants: { hadIssue: number; cleared: number; still: number; left: number; outOfScope: number; unknown: number; newIssue: number } | null; noBaseline: string[];
    /** "left" was checked against the week's last MCP list (false ⇒ some "left" may still be listed). */
    listChecked: boolean };
  roster: { fromDay: string; toDay: string; fromCount: number; toCount: number; left: number; joined: number } | null;
  blockedAsOf: { day: string; byKind: Record<string, number> } | null;
}

const UNREC = "UNKNOWN (not recorded)";

/** Per merchant over one dataset's week: baseline snap → end snap. */
export function merchantWeekOutcomes(base: IssueSnap, end: IssueSnap, stillListed: ReadonlySet<string> | null = null): { out: Map<string, MerchantWeekOutcome>; newIssue: Set<string> } {
  const out = new Map<string, MerchantWeekOutcome>();
  const read = new Set(end.read), unread = new Set(end.unread);
  for (const [ad, keys] of Object.entries(base.issues)) {
    if (!keys?.length) continue;
    const cats = new Set(keys.map(k => k.slice(0, k.indexOf("|"))));
    out.set(ad,
      !(ad in end.pulled) ? (stillListed?.has(ad) ? "out_of_scope" : "left")
      : read.has(ad) ? ((end.issues[ad] ?? []).length ? "still"
        : (end.unreadCats?.[ad] ?? []).some(c => cats.has(c)) ? "unknown" : "cleared")
      : unread.has(ad) ? "unknown"
      : "out_of_scope");                           // pulled, out of scope now
  }
  const baseRead = new Set(base.read), newIssue = new Set<string>();
  for (const [ad, keys] of Object.entries(end.issues)) if (keys?.length && baseRead.has(ad) && !(base.issues[ad] ?? []).length) newIssue.add(ad);
  return { out, newIssue };
}

/** Worst first when one merchant is in two datasets: still > UNKNOWN > out of scope > left > cleared. */
const RANK: Record<MerchantWeekOutcome, number> = { still: 4, unknown: 3, out_of_scope: 2, left: 1, cleared: 0 };

export function buildWeeklyReport(i: WeeklyReportInput): WeeklyReport {
  const days = weekDays(i.day), from = days[0], to = days[days.length - 1];
  const inWeek = (ts: string) => { const d = i.localDay(ts); return d >= from && d <= to; };

  // Distinct merchants in scope over the week — the union of every run's in-scope ids (MCP beats non-MCP beats unknown).
  const daysWithRun = days.filter(d => (i.journal.find(j => j.day === d)?.entries.length ?? 0) > 0);
  let inScope: WeeklyReport["inScope"] = null;
  if (daysWithRun.length) {
    const mcp = new Set<string>(), non = new Set<string>(), unk = new Set<string>();
    for (const j of i.journal) if (days.includes(j.day)) for (const e of j.entries) {
      e.ids?.mcp.forEach(a => mcp.add(a)); e.ids?.nonMcp.forEach(a => non.add(a)); e.ids?.unknown.forEach(a => unk.add(a));
    }
    for (const a of mcp) { non.delete(a); unk.delete(a); }
    for (const a of non) unk.delete(a);
    inScope = { total: mcp.size + non.size + unk.size, mcp: mcp.size, nonMcp: non.size, unknown: unk.size };
  }

  // Sends: a count of sends AND of distinct merchants; a merchant is filed under the state at its LAST send of the week.
  const sent = i.ledger.filter(e => e?.adID && e.ts && inWeek(e.ts) && (e.tool === "fix-queue" || e.tool === "merchant-fixer" || e.tool === "webhook-list"));
  const lastState = new Map<string, { ts: string; state: string }>(), kindAds = new Map<string, Set<string>>();
  for (const e of sent) {
    const p = lastState.get(e.adID);
    if (!p || e.ts >= p.ts) lastState.set(e.adID, { ts: e.ts, state: e.state || UNREC });
    const k = sendKind(e.action); (kindAds.get(k) ?? kindAds.set(k, new Set()).get(k)!).add(e.adID);
  }
  const st = new Map<string, number>();
  for (const { state } of lastState.values()) st.set(state, (st.get(state) ?? 0) + 1);

  // The week's last MCP list — a merchant a pull stopped reading but still listed is a scope change, not "left".
  const lastRoster = [...i.roster.days].filter(r => r.day >= from && r.day <= to).sort((a, b) => a.day.localeCompare(b.day)).pop();
  const stillListed = lastRoster ? new Set(lastRoster.ids) : null;
  // Issues: per dataset, the last snapshot BEFORE the week → the last one IN it. Merchants merged across datasets.
  const byDs = new Map<string, IssueSnap[]>();
  for (const s of i.snaps) (byDs.get(s.dataset) ?? byDs.set(s.dataset, []).get(s.dataset)!).push(s);
  const lines: WeeklyDatasetLine[] = [], noBaseline: string[] = [];
  const merged = new Map<string, MerchantWeekOutcome>(), newAll = new Set<string>();
  for (const [ds, list] of byDs) {
    const sorted = [...list].sort((a, b) => a.ts.localeCompare(b.ts));
    const end = [...sorted].reverse().find(s => inWeek(s.ts));
    if (!end) continue;                                            // no run of this dataset this week
    const base = [...sorted].reverse().find(s => i.localDay(s.ts) < from);
    if (!base) { noBaseline.push(ds); continue; }
    const { out, newIssue } = merchantWeekOutcomes(base, end, stillListed);
    const c = { cleared: 0, still: 0, left: 0, outOfScope: 0, unknown: 0 };
    for (const [ad, o] of out) { c[o === "out_of_scope" ? "outOfScope" : o]++; const p = merged.get(ad); if (!p || RANK[o] > RANK[p]) merged.set(ad, o); }
    newIssue.forEach(a => newAll.add(a));
    lines.push({ dataset: ds, baselineTs: base.ts, endTs: end.ts, baselineDay: i.localDay(base.ts), endDay: i.localDay(end.ts), hadIssue: out.size, ...c, newIssue: newIssue.size });
  }
  const mc = { hadIssue: merged.size, cleared: 0, still: 0, left: 0, outOfScope: 0, unknown: 0, newIssue: [...newAll].filter(a => !merged.has(a)).length };
  for (const o of merged.values()) mc[o === "out_of_scope" ? "outOfScope" : o]++;

  // MCP roster: left = in the baseline or any day of the week, gone from the week's last roster. Joined = the reverse.
  const rDays = i.roster.days.filter(r => r.day >= from && r.day <= to).sort((a, b) => a.day.localeCompare(b.day));
  let roster: WeeklyReport["roster"] = null;
  if (i.roster.baseline && rDays.length) {
    const last = rDays[rDays.length - 1], now = new Set(last.ids), seen = new Set(i.roster.baseline.ids);
    for (const r of rDays.slice(0, -1)) r.ids.forEach(a => seen.add(a));
    const base = new Set(i.roster.baseline.ids);
    roster = { fromDay: i.roster.baseline.day, toDay: last.day, fromCount: base.size, toCount: now.size,
      left: [...seen].filter(a => !now.has(a)).length, joined: last.ids.filter(a => !base.has(a)).length };
  }

  // Still blocked — a point in time, not a week: the last day with runs, only when every run of it recorded its reasons.
  let blockedAsOf: WeeklyReport["blockedAsOf"] = null;
  const lastRunDay = [...daysWithRun].reverse()[0];
  const lastEntries = lastRunDay ? i.journal.find(j => j.day === lastRunDay)!.entries : [];
  if (lastEntries.length && lastEntries.every(e => e.today?.blockedByKind)) {
    const bk: Record<string, number> = {};
    for (const e of lastEntries) for (const [k, n] of Object.entries(e.today!.blockedByKind!)) bk[k] = (bk[k] ?? 0) + n;
    blockedAsOf = { day: lastRunDay!, byKind: bk };
  }

  return {
    title: `WEEKLY report · ${from} → ${to} (7 days — distinct merchants, never a sum of days)`, from, to, days,
    daysWithRun, daysWithoutRun: days.filter(d => !daysWithRun.includes(d)), inScope,
    sends: {
      sends: sent.length, merchants: lastState.size,
      byState: [...st].map(([state, merchants]) => ({ state, merchants }))
        .sort((a, b) => (a.state === UNREC ? 1 : 0) - (b.state === UNREC ? 1 : 0) || b.merchants - a.merchants || a.state.localeCompare(b.state)),
      byKind: [...kindAds].map(([kind, s]) => ({ kind, merchants: s.size })).sort((a, b) => b.merchants - a.merchants || a.kind.localeCompare(b.kind)),
    },
    outcomes: i.outcomes ? { merchants: i.outcomes.total.merchants, resolved: i.outcomes.total.resolved, stillMissing: i.outcomes.total.stillMissing,
      left: i.outcomes.total.left, notVerified: i.outcomes.total.notVerified } : null,
    issues: { lines: lines.sort((a, b) => a.dataset.localeCompare(b.dataset)), merchants: lines.length ? mc : null, noBaseline: noBaseline.sort(), listChecked: !!stillListed },
    roster, blockedAsOf,
  };
}

const KIND_LABEL: Record<string, string> = {
  step_failed: "A step failed", step_missing: "A step is missing", enrichment_failed: "Enrichment failed",
  merchant_blocked: "Merchant-side (theirs to fix)", unknown: "Not indexed (UNKNOWN)",
};
/** Says when "left" could not be checked against the MCP list (no roster in the week). */
const stillListedNote = (r: WeeklyReport) => (r.issues.listChecked ? "" : " (MCP list not read this week — some may still be listed)");
const f = (x: number | null | undefined) => (x === null || x === undefined ? "UNKNOWN" : Number(x).toLocaleString("en-US"));

/** The report as text (Teams / email) and the same as simple HTML. No adIDs. */
export function weeklyReportText(r: WeeklyReport): { text: string; html: string } {
  const L: Array<[string, string[]]> = [];
  L.push(["Runs", [`${r.daysWithRun.length} of 7 days had a run${r.daysWithoutRun.length ? ` — no run on ${r.daysWithoutRun.join(", ")} (not a quiet day: not read)` : ""}`,
    r.inScope ? `Distinct merchants in scope over the week: ${f(r.inScope.total)} (MCP ${f(r.inScope.mcp)} · non-MCP ${f(r.inScope.nonMcp)}${r.inScope.unknown ? ` · experience UNKNOWN ${f(r.inScope.unknown)}` : ""})`
      : "Distinct merchants in scope: UNKNOWN — no run this week."]]);
  const m = r.issues.merchants;
  L.push(["Issues over the week (distinct merchants, each run against the last run before the week)", !m
    ? [r.issues.noBaseline.length ? `UNKNOWN — no run before ${r.from} to compare with (${r.issues.noBaseline.join(", ")}).` : "UNKNOWN — no run this week."]
    : [`${f(m.hadIssue)} merchant(s) had an issue at the start · ${f(m.cleared)} cleared · ${f(m.still)} still have one · ${f(m.left)} left the pull${stillListedNote(r)} · ${f(m.outOfScope)} out of the pull's scope now or no longer read by it (still on the MCP list — a scope change, not cleared) · ${f(m.unknown)} not read (UNKNOWN)`,
      `${f(m.newIssue)} merchant(s) got an issue during the week`,
      ...r.issues.lines.map(x => `${x.dataset}: ${x.baselineDay} → ${x.endDay} · had ${f(x.hadIssue)} · cleared ${f(x.cleared)} · still ${f(x.still)} · left ${f(x.left)} · out of scope ${f(x.outOfScope)} · UNKNOWN ${f(x.unknown)} · new ${f(x.newIssue)}`),
      ...(r.issues.noBaseline.length ? [`No baseline before ${r.from} (not counted): ${r.issues.noBaseline.join(", ")}`] : [])]]);
  L.push(["Sends this week", r.sends.sends ? [`${f(r.sends.sends)} send(s) to ${f(r.sends.merchants)} distinct merchant(s)`,
    `By state at the merchant's last send: ${r.sends.byState.map(s => `${s.state} ${f(s.merchants)}`).join(" · ")}`,
    `By kind (merchants): ${r.sends.byKind.map(k => `${k.kind} ${f(k.merchants)}`).join(" · ")}`] : ["No send this week."]]);
  L.push(["Retriggers judged by the runs after them", !r.outcomes ? ["UNKNOWN — could not be read."]
    : !r.outcomes.merchants ? ["No retrigger sent this week."]
    : [`${f(r.outcomes.merchants)} distinct merchant(s) · ${f(r.outcomes.resolved)} resolved · ${f(r.outcomes.stillMissing)} still there · ${f(r.outcomes.left)} left the pull · ${f(r.outcomes.notVerified)} not verified yet`]]);
  L.push(["MCP list (upgraded to BA = left the MCP list)", [r.roster
    ? `${f(r.roster.left)} left the MCP list · ${f(r.roster.joined)} joined — ${r.roster.fromDay} (${f(r.roster.fromCount)} on the list) → ${r.roster.toDay} (${f(r.roster.toCount)})`
    : "UNKNOWN — no MCP roster before the week, or none inside it, to compare."]]);
  L.push([r.blockedAsOf ? `Still blocked, by reason — as of ${r.blockedAsOf.day} (a point in time; summed over that day's runs)` : "Still blocked, by reason",
    !r.blockedAsOf ? ["UNKNOWN — the week's last run day did not record its reasons (or no run)."]
    : Object.keys(r.blockedAsOf.byKind).length ? Object.entries(r.blockedAsOf.byKind).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${KIND_LABEL[k] ?? k}: ${f(n)}`)
    : ["Nothing blocked in that day's runs."]]);
  const H = (s: string) => s.replace(/[&<>]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]!));
  const head = `Merchant Issue Detection — ${r.title}`;
  const text = [head, "", ...L.flatMap(([h, ls]) => [h, ...ls.map(l => `• ${l}`), ""]), "UNKNOWN = not read, never 0."].join("\n");
  const html = `<div><p><b>${H(head)}</b></p>${L.map(([h, ls]) => `<p><b>${H(h)}</b></p><ul>${ls.map(l => `<li>${H(l)}</li>`).join("")}</ul>`).join("")}<p><i>UNKNOWN = not read, never 0.</i></p></div>`;
  return { text, html };
}

/** The Excel version — sheets as arrays of rows. */
export function weeklyReportSheets(r: WeeklyReport): Array<[string, unknown[][]]> {
  return [
    ["Report", weeklyReportText(r).text.split("\n").map(l => [l])],
    ["Days", [["Day", "Run?"], ...r.days.map(d => [d, r.daysWithRun.includes(d) ? "yes" : "NO RUN — not read"])]],
    ["Issues by Dataset", [["Dataset", "Baseline (before the week)", "Last run in the week", "Had an issue", "Cleared", "Still", "Left the pull", "Out of scope now", "Not read (UNKNOWN)", "New"],
      ...r.issues.lines.map(x => [x.dataset, x.baselineDay, x.endDay, x.hadIssue, x.cleared, x.still, x.left, x.outOfScope, x.unknown, x.newIssue]),
      ...r.issues.noBaseline.map(d => [d, "NO BASELINE — not counted"])]],
    ["Sends", [["State at last send", "Distinct merchants"], ...r.sends.byState.map(s => [s.state, s.merchants]), [],
      ["Kind", "Distinct merchants"], ...r.sends.byKind.map(k => [k.kind, k.merchants]), [], ["Sends (count)", r.sends.sends]]],
  ];
}
