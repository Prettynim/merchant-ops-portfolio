/**
 * tools/modules/retrigger-outcomes.ts
 *
 * "How many merchants did I retrigger, and did it fix them?" — per day (2026-11-09, ops).
 *
 * Two sources, never mixed:
 *   WRITES   — the retrigger ledger (`retrigger-ledger.json`): who was fired, when, for what.
 *   READINGS — `webhook-verify.json`: the latest webhook verdict per merchant, written by EVERY
 *              webhook check the hub makes (the after-register re-read, a pasted-list check,
 *              and Verify on the Report). A reading only counts for a trigger it POSTDATES.
 *
 *   resolved      — webhooks verified `registered` after the retrigger (register only ever fires
 *                   `missing`, so this is missing → registered)
 *   still missing — verified `missing` after the retrigger
 *   not verified  — no reading after the retrigger, or the reading was UNKNOWN (§0: never
 *                   rounded into resolved). BrandVoice / Safety writes have no reader here, so
 *                   they are ALWAYS not verified and say so.
 *
 * THE NEXT RUN OUTRANKS BOTH (2026-11-11, ops: "after I retrigger I want to see it gone on the
 * next run"). `issue-tracker.ts` snapshots every complete live run; the first run after the
 * trigger that READ the merchant answers: the targeted issue gone ⇒ resolved, still there ⇒
 * still missing, merchant gone from that dataset's pull ⇒ `left` (confirm — never resolved).
 * Only with no run since does the webhook re-check speak.
 *
 * ── Where it sits ────────────────────────────────────────────────────────────────
 * Called by `merchant-fixer.ts` (hub 🛠 Merchant Fixer tab, routes under `/mf/…`, SSE ns
 * "mf"): `recordWebhookReadings` after every webhook check, `retriggerOutcomes` for the
 * `/mf/retrigger-outcomes` report the MCP tab's Overview / Report card shows, `idsToVerify`
 * for the Verify button. Inputs: the retrigger ledger rows (retrigger-guard.ts), the webhook
 * reading store below, and every issue snapshot (issue-tracker.ts `allIssueSnaps`).
 * Writes: tools/data/webhook-verify.json only. Rules: OPERATING-RULES.md §0 (UNKNOWN never
 * reads resolved), §4 ("a retrigger is judged by the NEXT RUN").
 *
 * Reading order: Outcome → retriggerOutcomes (the per-day roll-up) → outcomeOf (webhook
 * fallback) → the store helpers.
 */

import * as fs   from "fs";
import * as path from "path";
import { isoNow, DATA_DIR } from "./shared";
import type { LedgerEntry } from "./retrigger-guard";
import type { WhRow } from "./webhook-list";
import { judgeByRuns, type IssueSnap } from "./issue-tracker";

import { sharedOn, storeRead, storeWrite } from "./shared-store";
const VERIFY_FILE = path.join(DATA_DIR, "webhook-verify.json");

/**
 * One webhook check result for one merchant: `verdict` is the webhook-list verdict word
 * (`registered` · `missing` · `unknown` …), `at` the ISO time of the check, `detail` the
 * first 200 chars of the check's explanation.
 */
export interface WhReading { verdict: string; at: string; detail?: string }
/** The on-disk store: only the LATEST reading per merchant is kept (no history). */
export type VerifyStore = Record<string, WhReading>;   // adID (lower) → latest reading

/**
 * Per-merchant result of a retrigger. `left` = the merchant dropped out of the pull that
 * used to contain it (confirm; never counted as resolved). `not_verified` = no evidence
 * after the trigger, or only UNKNOWN evidence.
 */
export type Outcome = "resolved" | "still_missing" | "left" | "not_verified";

// ── Store ─────────────────────────────────────────────────────────────────────
// tools/data/webhook-verify.json — the latest webhook reading per merchant.

/**
 * Read the webhook reading store. Missing file or corrupt JSON ⇒ `{}` (no readings), which
 * every caller renders as "not verified" — never as resolved.
 */
export function loadVerify(file = VERIFY_FILE): VerifyStore {
  if (sharedOn()) { try { return (storeRead(file, "map", t => JSON.parse(t)) ?? {}) as VerifyStore; } catch { return {}; } }
  if (!fs.existsSync(file)) return {};
  try { return JSON.parse(fs.readFileSync(file, "utf-8")) as VerifyStore; } catch { return {}; }
}

/**
 * Fold one webhook check into the store. UNKNOWN is recorded too — it is a reading that failed.
 *
 * @param rows the check's per-merchant rows (only adID / verdict / detail are used)
 * @param at   the time to stamp every reading with (default now)
 * @param file store path (injectable for tests)
 * @returns how many readings were written.
 * The file is written via a .tmp + rename so a crash mid-write cannot leave half a JSON.
 */
export function recordWebhookReadings(rows: Pick<WhRow, "adID" | "verdict" | "detail">[], at = new Date().toISOString(), file = VERIFY_FILE): number {
  const store = loadVerify(file);
  let n = 0;
  for (const r of rows) {
    // "na" = webhooks do not apply to this merchant (e.g. non-Shopify) — not a reading at all.
    if (r.verdict === "na") continue;
    const k = r.adID.toLowerCase();
    // An UNKNOWN never overwrites a real verdict — it says nothing about the merchant.
    if (r.verdict === "unknown" && store[k] && store[k].verdict !== "unknown") continue;
    store[k] = { verdict: r.verdict, at, ...(r.detail ? { detail: r.detail.slice(0, 200) } : {}) };
    n++;
  }
  if (sharedOn()) { storeWrite(file, "map", store, t => JSON.parse(t)); return n; }   // own shard only
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(store), "utf-8");
  fs.renameSync(tmp, file);
  return n;
}

// ── Pure logic (pinned by tests/retrigger-outcomes.spec.ts) ───────────────────
// No I/O below: everything is passed in, so the report is reproducible in tests.

/** The action's kind = the part before ":" ("onboarding:ProductIngestion" → "onboarding"). */
const kindOf = (action: string) => action.split(":")[0];   // webhooks · brandvoice · safety · onboarding
/** "YYYY-MM-DD" of an ISO timestamp in the hub's LOCAL time (isoNow is local-offset ISO). */
const localDay = (ts: string) => isoNow(new Date(ts)).slice(0, 10);

/**
 * One trigger's outcome, judged only by a reading taken AFTER it.
 * Only webhook triggers can be read back this way; every other kind, a missing reading, a
 * reading older than the trigger, or an UNKNOWN verdict ⇒ `not_verified`.
 */
export function outcomeOf(kind: string, triggeredAt: string, reading: WhReading | undefined): Outcome {
  if (kind !== "webhooks" || !reading) return "not_verified";
  // A check that predates the trigger says nothing about it.
  if (Date.parse(reading.at) < Date.parse(triggeredAt)) return "not_verified";
  if (reading.verdict === "registered") return "resolved";
  if (reading.verdict === "missing")    return "still_missing";
  return "not_verified";
}

/** One day's row of the report: how many merchants were fired and how they came out. */
export interface DayOutcome {
  day: string;
  merchants: number;                        // unique merchants retriggered that day
  writes: number;
  byKind: Record<string, number>;           // unique merchants per kind
  resolved: number; stillMissing: number; left: number; notVerified: number;
}

/**
 * One (day, merchant) row. `verdict` is "run: <RunVerdict>" when a later run judged it, else
 * the raw webhook verdict, else "". `verifiedAt` is when that evidence was taken ("" = none).
 * `detail` is the human sentence explaining which evidence was used.
 */
export interface MerchantOutcome {
  adID: string; day: string; kinds: string[]; lastTriggered: string;
  outcome: Outcome; verdict: string; verifiedAt: string; detail: string;
}

/** The whole report served to the hub. `total` is de-duplicated per merchant (latest day wins). */
export interface OutcomeReport {
  days: DayOutcome[];                       // newest first; a day with no write is absent, not 0
  total: { merchants: number; writes: number; resolved: number; stillMissing: number; left: number; notVerified: number };
  merchants: MerchantOutcome[];             // one row per (day, merchant)
  lastVerifiedAt: string;                   // newest reading in the store, "" = never verified
  from: string; to: string;
}

/**
 * A merchant fired twice in one day is ONE merchant that day, judged by its LAST trigger.
 * A merchant fired on two days is counted on both days; the window total is de-duplicated
 * and judged by its most recent trigger.
 *
 * @param ledger every ledger submission (retrigger-guard.ts `loadLedger()`)
 * @param verify the webhook reading store (`loadVerify()`)
 * @param days   window length in days, inclusive of `today` (default 14)
 * @param today  "YYYY-MM-DD" local day the window ends on
 * @param snaps  every issue snapshot, oldest first (issue-tracker.ts `allIssueSnaps()`);
 *               empty ⇒ only the webhook fallback can judge
 * @returns per-day rows (newest first; days with no write are absent, not 0), per-merchant
 *          rows, and window totals.
 *
 * Evidence precedence per merchant-day: (1) the first later run that READ the merchant, per
 * action (issue-tracker `judgeByRuns`); (2) if no run since, the latest webhook reading, only
 * for a webhook write; (3) otherwise `not_verified`.
 */
export function retriggerOutcomes(ledger: LedgerEntry[], verify: VerifyStore, days = 14, today = isoNow().slice(0, 10), snaps: IssueSnap[] = []): OutcomeReport {
  // Window start = today − (days − 1), computed at local midnight.
  const fromD = new Date(`${today}T00:00:00`); fromD.setDate(fromD.getDate() - (days - 1));
  const from = isoNow(fromD).slice(0, 10);

  // day → adID → { kinds, last ts, writes }
  //   whLast = newest webhook write that day ("" = none); acts = action → its newest ts that day.
  const grid = new Map<string, Map<string, { kinds: Set<string>; last: string; whLast: string; writes: number; acts: Map<string, string> }>>();
  for (const e of ledger) {
    // Malformed ledger rows (no adID / no ts) are skipped.
    if (!e?.adID || !e.ts) continue;
    // A status move or an email is not a retrigger (2026-12-18 audit: "status:*" moves were counted as retriggers).
    if (/^status:|^email|^script|^rfm/i.test(e.action ?? "")) continue;
    const day = localDay(e.ts);
    // Outside the window (string compare works on "YYYY-MM-DD").
    if (day < from || day > today) continue;
    const ad = e.adID.toLowerCase();
    const m = grid.get(day) ?? new Map(); grid.set(day, m);
    const r = m.get(ad) ?? { kinds: new Set<string>(), last: "", whLast: "", writes: 0, acts: new Map<string, string>() }; m.set(ad, r);
    if (e.ts > (r.acts.get(e.action) ?? "")) r.acts.set(e.action, e.ts);
    const k = kindOf(e.action);
    r.kinds.add(k); r.writes++;
    if (e.ts > r.last) r.last = e.ts;
    if (k === "webhooks" && e.ts > r.whLast) r.whLast = e.ts;
  }

  const out: DayOutcome[] = [];
  const merchants: MerchantOutcome[] = [];
  // adID → its newest row in the window, for the de-duplicated totals.
  const latest = new Map<string, MerchantOutcome>();
  // Walk days newest → oldest.
  for (const day of [...grid.keys()].sort().reverse()) {
    const d: DayOutcome = { day, merchants: 0, writes: 0, byKind: {}, resolved: 0, stillMissing: 0, left: 0, notVerified: 0 };
    for (const [ad, r] of grid.get(day)!) {
      const rd = verify[ad];
      // The next run first: every action that day, judged by the first run that read the merchant after it.
      const runs = [...r.acts].map(([action, ts]) => ({ action, ...judgeByRuns(ad, action, ts, snaps) }))
        .filter(j => j.verdict !== "no_run_since" && j.verdict !== "not_judged");   // not_judged: no issue it targets (or none before it)
      // Combine the per-action run verdicts: any still_there wins; all resolved ⇒ resolved;
      // otherwise a `left` ⇒ left. (judgeByRuns only returns resolved / still_there / left
      // once no_run_since is filtered, so the trailing "resolved" is unreachable.) null = no
      // run has read the merchant since → fall back to the webhook reading.
      const byRun: Outcome | null = !runs.length ? null
        : runs.some(j => j.verdict === "still_there") ? "still_missing"
        : runs.every(j => j.verdict === "resolved") ? "resolved"
        : runs.some(j => j.verdict === "left") ? "left" : "resolved";
      // No run since — the webhook re-check, the only kind we can read back on demand.
      const o = byRun ?? (r.whLast ? outcomeOf("webhooks", r.whLast, rd) : "not_verified");
      // run0 = the LATEST of the judging runs (sort ascending, take the last) — named on the row.
      const run0 = runs.sort((a, b) => a.at.localeCompare(b.at)).pop();
      d.merchants++; d.writes += r.writes;
      for (const k of r.kinds) d.byKind[k] = (d.byKind[k] ?? 0) + 1;
      if (o === "resolved") d.resolved++; else if (o === "still_missing") d.stillMissing++; else if (o === "left") d.left++; else d.notVerified++;
      // The detail sentence names the evidence actually used, in the same precedence as `o`.
      const row: MerchantOutcome = {
        adID: ad, day, kinds: [...r.kinds].sort(), lastTriggered: r.last, outcome: o,
        verdict: run0 ? `run: ${run0.verdict}` : rd?.verdict ?? "", verifiedAt: run0 ? run0.at : rd?.at ?? "",
        detail: run0 ? `judged by the run of "${run0.dataset}" at ${run0.at.slice(0, 16).replace("T", " ")} UTC — `
            + (o === "resolved" ? "the issue is gone" : o === "still_missing" ? "the issue is STILL THERE" : "the merchant left that pull — confirm it moved forward")
          : !r.whLast ? `${[...r.kinds].join(", ")} — no run has read this merchant since; NOT verified`
          : !rd ? "no webhook check since the retrigger — NOT verified"
          : Date.parse(rd.at) < Date.parse(r.whLast) ? "last check predates the retrigger — NOT verified"
          : rd.detail ?? rd.verdict,
      };
      merchants.push(row);
      if (!latest.has(ad)) latest.set(ad, row);   // days walk newest first
    }
    out.push(d);
  }
  // Totals are over each merchant's latest row only, so a merchant fired on 3 days counts once.
  const lat = [...latest.values()];
  // Newest reading across the whole store (ISO strings compare chronologically); "" = never.
  const lastVerifiedAt = Object.values(verify).reduce((m, r) => (r.at > m ? r.at : m), "");
  return {
    days: out, merchants, lastVerifiedAt, from, to: today,
    total: {
      merchants: lat.length, writes: out.reduce((n, d) => n + d.writes, 0),
      resolved: lat.filter(r => r.outcome === "resolved").length,
      stillMissing: lat.filter(r => r.outcome === "still_missing").length,
      left: lat.filter(r => r.outcome === "left").length,
      notVerified: lat.filter(r => r.outcome === "not_verified").length,
    },
  };
}

/**
 * Every webhook-retriggered merchant in the window — what Verify re-reads (read-only).
 * Reuses retriggerOutcomes with an empty store and no snapshots purely for its windowing /
 * grouping; the outcomes themselves are ignored. Returns lower-cased adIDs, de-duplicated.
 */
export function idsToVerify(ledger: LedgerEntry[], days = 14, today = isoNow().slice(0, 10)): string[] {
  return [...new Set(retriggerOutcomes(ledger, {}, days, today).merchants
    .filter(m => m.kinds.includes("webhooks")).map(m => m.adID))];
}
