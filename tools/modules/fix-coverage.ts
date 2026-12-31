/**
 * fix-coverage.ts — does every issue in the export reach a ✅ Fix Queue lane? (2026-12-11, ops)
 *
 * "Make sure our queue system works with all of the errors that appear in the export." Measured on
 * the 2026-12-11 MCP pull before this existed: 2,640 in-scope merchants carried an issue and 1,767
 * of them were in NO lane — not the walk, a move, pre-onboarding, off-waitlist or escalation. The
 * queue was silent about them, which reads exactly like "nothing to do" (§0).
 *
 * This module is PURE: it decides nothing about a merchant. The issues come from the export's own
 * `issueKeysOf()` (via the run's issue snapshot), the lanes from `buildFixQueue()` and
 * `escalationCandidates()`. It only answers, per merchant with an issue: which lane(s) hold it,
 * or that NONE does — by name, never as a smaller number.
 *
 * Enrichment Stage 2 is ROUTED since 2026-12-11 (ops, after the investigation: 1,535 of 1,557 read
 * NotStarted / Queued below Live — the export's own verdict for them is EXPECTED): `enrichS2Route()`.
 *
 * Coverage is per MERCHANT (is it in at least one lane, and which), with per-category counts
 * beside it. A merchant held by a lane for one issue is counted covered for all of its issues —
 * the lane names say which, so a reader can see when a lane is about a different problem.
 */

import { statePriority } from "./retrigger-policy";

/** The lanes a merchant can be in. `investigating` is not a lane: it is an issue ops has not routed yet. */
export type CoverLane =
  | "walk_next" | "walk_stop" | "move" | "pre_onboarding" | "off_waitlist" | "escalation" | "retest" | "blocked_action"
  | "manual" | "readiness" | "client_config";

export const LANE_LABEL: Record<CoverLane, string> = {
  walk_next: "① Retrigger walk — next step",
  walk_stop: "① Retrigger walk — stopped (named)",
  move: "② Status move",
  pre_onboarding: "③ Pre-onboarding check",
  off_waitlist: "④ Off-waitlist email",
  escalation: "⑤ Escalation",
  retest: "⑥ Re-run test",
  blocked_action: "Blocked '… - Action' verdict (stay / hold / UNKNOWN — never retriggered)",
  manual: "⑦ One-off write (safety re-run · Product Ingestion · Metadata Update · Enrichment retry)",
  readiness: "① Readiness retrigger (Brand Voice · Safety Not Run)",
  client_config: "Client Config not enabled — a person (the hub does not send this retrigger)",
};

/**
 * Issues ops has deliberately NOT routed yet (2026-12-11, ops: "investigate first"). Each entry is
 * listed on its own, with state and verbatim evidence, so the decision can be made from data —
 * never counted as covered, never counted as a silent gap. Remove an entry once it is routed.
 */
export const INVESTIGATING: { match: RegExp; since: string; why: string }[] = [
  // Failed AND Missing forms: the walk's `outside` list carries a missing step under the same name.
  { match: /^(Failed|Missing) Step\|Enrichment Stage 2 status$/i, since: "2026-12-11",
    why: "Routed by enrichS2Route() since 2026-12-11 — only rows it cannot read (no status text, a status it does " +
         "not know, state blank) are left here. By-design rows are dropped before this check; the rest are escalated." },
];

/**
 * Enrichment Stage 2 routing (2026-12-11, ops: "by design below Live"). The portal lists
 * `Enrichment Stage 2 status: <X>` as a FAILED step whatever X is, so the status word decides:
 *   NotStarted / Queued / InProgress below P1 ⇒ BY DESIGN — enrichment does not run until the
 *     merchant is Live (§4, the same rule as enrichment MISSING before Live): counted, not an issue
 *   NotStarted / Queued on Shipped / Flighting ⇒ ESCALATE — Live and enrichment has not run
 *   Failed ⇒ ESCALATE — Failed is never expected, in any state
 *   "completed before current product index creation" ⇒ STALE — reset the enrichment config
 *   anything else, or no text ⇒ UNKNOWN — stays under investigation, never by design
 * Pure: the caller passes the state and the step's verbatim error.
 */
export type EnrichS2Route = "by_design" | "escalate" | "stale" | "unknown";
export const ENRICH_S2_STEP = "Enrichment Stage 2 status";
export function enrichS2Route(state: string, evidence: string): { route: EnrichS2Route; status: string; why: string } {
  const t = (evidence || "").replace(/\s+/g, " ").trim();
  const status = (t.match(/Enrichment Stage 2 status:\s*(.+)$/i)?.[1] ?? "").trim();
  const live = statePriority(state).pri === 1;
  if (!status) return { route: "unknown", status: "", why: "no Stage 2 status text on record — routing UNKNOWN" };
  if (/before current product index/i.test(status))
    return { route: "stale", status, why: `Stage 2 ${status} — the live index was never enriched: reset the enrichment config (a retrigger is discarded)` };
  if (/^failed\b/i.test(status)) return { route: "escalate", status, why: `Stage 2 Failed (${state || "state blank"}) — Failed is never expected` };
  // Queued / In Progress is RUNNING in every state (2026-12-28, ops: "If Enrichment status appeared as Queued or in
  // progress, should be excluded, since it takes time. normally these never failed, but it take the time."): left alone,
  // never escalated. Only NotStarted on a Live merchant is escalated.
  if (/^(queued|in ?progress)\b/i.test(status))
    return { route: "by_design", status, why: `Stage 2 ${status}${state ? ` while ${state}` : ""} — enrichment is running; it takes time and does not fail (left alone)` };
  if (/^(notstarted|not started)\b/i.test(status)) {
    if (!state) return { route: "unknown", status, why: `Stage 2 ${status}, state blank — Live or not is UNKNOWN` };
    return live
      ? { route: "escalate", status, why: `Stage 2 ${status} while ${state} — Live and enrichment has not run` }
      : { route: "by_design", status, why: `Stage 2 ${status} while ${state} — enrichment does not run before Live (by design)` };
  }
  return { route: "unknown", status, why: `Stage 2 status "${status}" is not one the routing knows — UNKNOWN` };
}

export const isInvestigating = (issue: string) => INVESTIGATING.some(i => i.match.test(issue));
/** Step names (not issue keys) under investigation — the walk / escalation skip these, and only these. */
export const isInvestigatingStep = (step: string) =>
  INVESTIGATING.some(i => i.match.test(`Failed Step|${step}`) || i.match.test(`Missing Step|${step}`));

export interface CoverLaneHit { lane: CoverLane; detail: string }

export interface CoverRow {
  adID: string;
  state: string;
  /** The merchant's issue keys ("Category|detail"), as the export's snapshot has them. */
  issues: string[];
  /** Lanes holding it ([] = NOT covered). */
  lanes: CoverLaneHit[];
  /** Verbatim evidence per issue key, when the caller has it ("" = none). */
  evidence: Record<string, string>;
}

export interface CoverageInput {
  /** adID → issue keys (the run's IssueSnap.issues — only merchants WITH an issue). */
  issues: Record<string, string[]>;
  /** In-scope merchants whose payload was not read — UNKNOWN, never covered or uncovered. */
  unread: string[];
  /** adID → portal state. */
  stateOf: (adID: string) => string;
  /** adID (any case) → lanes holding it. */
  lanes: Map<string, CoverLaneHit[]>;
  /** adID → issue key → verbatim evidence (optional). */
  evidenceOf?: (adID: string, issue: string) => string;
  /** adID, issue → a reason when the issue is BY DESIGN (not an issue at all); undefined = a real issue. */
  byDesignOf?: (adID: string, issue: string) => string | undefined;
}

export interface Coverage {
  merchantsWithIssue: number;
  covered: number;
  /** In no lane, and not every issue is under investigation — the gaps this module exists to name. */
  uncovered: CoverRow[];
  /** In no lane, and every issue is one ops is investigating (INVESTIGATING). */
  investigating: CoverRow[];
  unread: number;
  /** Per issue category: merchants carrying it · how many are in a lane · investigating · uncovered. */
  byCategory: Record<string, { merchants: number; covered: number; investigating: number; uncovered: number }>;
  /** Uncovered issue signatures, most merchants first. */
  uncoveredBySignature: { issue: string; merchants: number }[];
  /** Lane → merchants it holds (a merchant can be in several). */
  byLane: Partial<Record<CoverLane, number>>;
  /** Issues dropped as BY DESIGN (counted, never listed as a gap): merchants whose EVERY issue is by design. */
  byDesign: number;
  /** By-design issues per (issue, state) — what was dropped, so the count can be checked. */
  byDesignSplit: { issue: string; state: string; merchants: number }[];
  /** Investigating issues split by state and evidence, for the decision. */
  investigatingSplit: { issue: string; state: string; evidence: string; merchants: number }[];
}

const catOf = (issue: string) => issue.split("|")[0];

/** THE coverage answer. Pure — every input is read by the caller. */
export function coverageOf(x: CoverageInput): Coverage {
  const lanesOf = (ad: string) => x.lanes.get(ad.toLowerCase()) ?? x.lanes.get(ad) ?? [];
  // By design first: such an issue is not an issue, so it neither needs a lane nor counts as a gap.
  const ds = new Map<string, { issue: string; state: string; merchants: number }>();
  let byDesign = 0;
  const real = Object.entries(x.issues).filter(([, iss]) => Array.isArray(iss) && iss.length > 0).map(([adID, iss]) => {
    const keep = iss.filter(i => {
      if (!x.byDesignOf?.(adID, i)) return true;
      const st = x.stateOf(adID) || "(blank)", k = `${i}\u0000${st}`;
      (ds.get(k) ?? ds.set(k, { issue: i, state: st, merchants: 0 }).get(k)!).merchants++;
      return false;
    });
    if (!keep.length) byDesign++;
    return [adID, keep] as [string, string[]];
  });
  const rows: CoverRow[] = real
    .filter(([, iss]) => iss.length > 0)
    .map(([adID, issues]) => ({
      adID, state: x.stateOf(adID) || "", issues: [...issues].sort(), lanes: lanesOf(adID),
      evidence: Object.fromEntries(issues.map(i => [i, x.evidenceOf?.(adID, i) ?? ""])),
    }));

  const covered = rows.filter(r => r.lanes.length > 0);
  const none = rows.filter(r => r.lanes.length === 0);
  const investigating = none.filter(r => r.issues.every(isInvestigating));
  const uncovered = none.filter(r => !r.issues.every(isInvestigating));

  const byCategory: Coverage["byCategory"] = {};
  for (const r of rows) {
    const kind = r.lanes.length ? "covered" : r.issues.every(isInvestigating) ? "investigating" : "uncovered";
    for (const c of new Set(r.issues.map(catOf))) {
      const b = byCategory[c] ??= { merchants: 0, covered: 0, investigating: 0, uncovered: 0 };
      b.merchants++; b[kind]++;
    }
  }

  const sig = new Map<string, number>();
  for (const r of uncovered) for (const i of r.issues) if (!isInvestigating(i)) sig.set(i, (sig.get(i) ?? 0) + 1);

  const byLane: Coverage["byLane"] = {};
  for (const r of covered) for (const l of new Set(r.lanes.map(h => h.lane))) byLane[l] = (byLane[l] ?? 0) + 1;

  const split = new Map<string, { issue: string; state: string; evidence: string; merchants: number }>();
  for (const r of investigating) for (const i of r.issues) {
    const ev = (r.evidence[i] || "no error text on record").replace(/\s+/g, " ").trim().slice(0, 160);
    const k = `${i}\u0000${r.state}\u0000${ev}`;
    const e = split.get(k) ?? split.set(k, { issue: i, state: r.state || "(blank)", evidence: ev, merchants: 0 }).get(k)!;
    e.merchants++;
  }

  return {
    merchantsWithIssue: rows.length, covered: covered.length,
    uncovered: uncovered.sort((a, b) => a.adID.localeCompare(b.adID)),
    investigating: investigating.sort((a, b) => a.state.localeCompare(b.state) || a.adID.localeCompare(b.adID)),
    unread: x.unread.length, byCategory,
    uncoveredBySignature: [...sig].map(([issue, merchants]) => ({ issue, merchants })).sort((a, b) => b.merchants - a.merchants || a.issue.localeCompare(b.issue)),
    byLane, byDesign,
    byDesignSplit: [...ds.values()].sort((a, b) => b.merchants - a.merchants),
    investigatingSplit: [...split.values()].sort((a, b) => b.merchants - a.merchants),
  };
}
