/**
 * alerts.ts — alerts on the daily counts (2026-12-18; docs/MERCHANTPORTAL-GAPS-AND-HUB.md, priority 1 "Alerts on the daily
 * counts … pending enrichment first": problems surface at a threshold, not when someone looks).
 *
 * PURE: the route (`GET /mcp/alerts`) reads the run journal and passes it in.
 * Rules (OPERATING-RULES §0):
 *  - Each dataset is compared with ITS OWN last earlier run-day (populations overlap — never summed, never mixed).
 *  - An alert fires when a count ROSE since that day, or when it reaches a limit a person set (`ALERT_<KEY>` in hub.env).
 *    No limit is invented: unset ⇒ only the rise rule.
 *  - A count the run did not record is UNKNOWN, never 0 and never "no alert". No earlier run-day ⇒ the rise is UNKNOWN.
 *  - Stalled > 24 h (2026-12-18, later): counted by the index run from the timestamps it already reads
 *    (enrichmentStallSplit — the guardrail's own rule); pending with NO timestamp is said beside it, never counted as 0.
 *  - A count the run does not take at all is NAMED in NOT_COUNTED, so its absence is never read as "none".
 *  - Nothing is sent anywhere: alerts are shown in the hub (Report tab) and served read-only.
 */

export interface AlertMetric { key: string; label: string; field: string; env: string;
  /** A journal field counting rows this metric could NOT judge (e.g. no timestamp) — said in the row's why. */
  unknownField?: string }

/** The counts the backlog asked for, as the journal records them (run-journal.ts JournalNumbers). */
export const ALERT_METRICS: AlertMetric[] = [
  { key: "enrPending",        label: "Pending enrichment (queued + in progress)",  field: "enrPending",        env: "ALERT_ENR_PENDING" },
  { key: "enrStalled",        label: "Enrichment stalled > 24 h (pending, not moving)", field: "enrStalled",  env: "ALERT_ENR_STALLED", unknownField: "enrAgeUnknown" },
  { key: "liveEnrIssues",     label: "Live without enrichment (Shipped / Flighting, failed + missing)", field: "liveEnrIssues", env: "ALERT_LIVE_ENRICHMENT" },
  { key: "enrFailed",         label: "Enrichment failed (any state)",              field: "enrFailed",         env: "ALERT_ENR_FAILED" },
  { key: "neverRanIngestion", label: "Never-run ingestion (Product Ingestion not started)", field: "neverRanIngestion", env: "ALERT_NEVER_RAN_INGESTION" },
  { key: "webhookMissing",    label: "Webhooks missing",                           field: "webhookMissing",    env: "ALERT_WEBHOOKS_MISSING" },
];

/** Asked for, not counted by the index run — named so an empty list never reads as "none". */
export const NOT_COUNTED: { label: string; why: string }[] = [];

/** A person's limit from hub.env; unset / not a non-negative number ⇒ null (only the rise rule applies). */
export function alertLimit(env: string, read: (k: string) => string | undefined = k => process.env[k]): number | null {
  const v = read(env);
  if (v === undefined || String(v).trim() === "") return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export interface JournalLike { dataset: string; ts: string; n: Record<string, number | null | undefined> }

export interface AlertRow {
  dataset: string; metric: string; label: string;
  value: number | null; prev: number | null; prevDay: string | null; limit: number | null;
  /** "rose" · "limit" · "rose+limit" · "ok" · "unknown" */
  state: "rose" | "limit" | "rose+limit" | "ok" | "unknown";
  why: string;
}

export interface AlertReport {
  day: string; prevDay: string | null; rows: AlertRow[]; firing: number; unknown: number;
  notCounted: typeof NOT_COUNTED; noRun: boolean;
}

const num = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) ? x : null);

/**
 * @param today   today's journal entries (one per dataset)
 * @param prev    the last earlier run-day's entries (null = none found)
 */
export function evaluateAlerts(day: string, today: JournalLike[], prev: { day: string; entries: JournalLike[] } | null,
  limitOf: (env: string) => number | null = e => alertLimit(e)): AlertReport {
  const rows: AlertRow[] = [];
  for (const e of [...today].sort((a, b) => a.dataset.localeCompare(b.dataset))) {
    const p = prev?.entries.find(x => x.dataset === e.dataset) ?? null;
    for (const m of ALERT_METRICS) {
      const value = num(e.n?.[m.field]), pv = p ? num(p.n?.[m.field]) : null, limit = limitOf(m.env);
      let state: AlertRow["state"], why: string;
      if (value === null) { state = "unknown"; why = "not recorded by this run (an older run, or the count was not read) — UNKNOWN"; }
      else {
        const rose = pv !== null && value > pv, over = limit !== null && value >= limit;
        state = rose && over ? "rose+limit" : rose ? "rose" : over ? "limit" : "ok";
        const since = !p ? `no earlier run of this dataset to compare (rise UNKNOWN)` : pv === null ? `not recorded on ${prev!.day} (rise UNKNOWN)`
          : rose ? `up ${value - pv} since ${prev!.day} (${pv} → ${value})` : `not up since ${prev!.day} (${pv} → ${value})`;
        const unk = m.unknownField ? num(e.n?.[m.unknownField]) : null;
        why = `${since}${limit !== null ? ` · limit ${limit}${over ? " — REACHED" : ""}` : " · no limit set"}`
          + (unk ? ` · ${unk} more with no timestamp — age UNKNOWN, not counted` : "");
      }
      rows.push({ dataset: e.dataset, metric: m.key, label: m.label, value, prev: pv, prevDay: p ? prev!.day : null, limit, state, why });
    }
  }
  // Firing first, then UNKNOWN, then quiet; within a state, dataset then metric order.
  const ord = { "rose+limit": 0, limit: 1, rose: 2, unknown: 3, ok: 4 } as const;
  rows.sort((a, b) => ord[a.state] - ord[b.state]);
  return {
    day, prevDay: prev?.day ?? null, rows,
    firing: rows.filter(r => r.state !== "ok" && r.state !== "unknown").length,
    unknown: rows.filter(r => r.state === "unknown").length,
    notCounted: NOT_COUNTED, noRun: today.length === 0,
  };
}

/** One line per firing alert (Teams / the card). No adIDs. */
export function alertsText(r: AlertReport): string {
  if (r.noRun) return `No run today (${r.day}) — alerts UNKNOWN, not "quiet". Run today's pull.`;
  const fire = r.rows.filter(x => x.state !== "ok" && x.state !== "unknown");
  const head = fire.length ? `🔔 ${fire.length} alert(s) — ${r.day}` : `No alert — ${r.day}${r.unknown ? ` (${r.unknown} count(s) UNKNOWN)` : ""}`;
  return [head, ...fire.map(x => `• ${x.dataset} · ${x.label}: ${x.value} — ${x.why}`),
    ...r.notCounted.map(n => `• ${n.label}: NOT COUNTED — ${n.why}`)].join("\n");
}
