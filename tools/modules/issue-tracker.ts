/**
 * tools/modules/issue-tracker.ts
 *
 * "Did my retrigger work?" — judged by the NEXT RUN (2026-11-11, ops): "if there is a
 * missing / failed step, a Product Index or ProductIngestion block, or a webhook issue, then
 * after I retrigger I want to see it GONE on the next run. If the merchant no longer appears
 * in the export, I expect I retriggered or it resolved."
 *
 * Every finished, complete live run writes one snapshot per dataset:
 *
 *   tools/data/issue-snapshots/<dataset-slug>/<ts>.json   IssueSnap
 *
 * and the run is diffed against the PREVIOUS run of the SAME dataset (§7f: a baseline about
 * another population is no baseline). Each (merchant, issue) of the previous run lands in
 * exactly one bucket:
 *
 *   RESOLVED       — merchant read this run, the issue is gone
 *   STILL THERE    — the same issue again
 *   LEFT SCOPE     — still in the pull, no longer in scope (state moved) — confirm
 *   LEFT THE PULL  — not in the pull at all (upgraded / moved state) — confirm, never "resolved"
 *   UNKNOWN        — in scope but its payload was not read this run (§0: never resolved) —
 *                    or the issue's CATEGORY was not read for it (webhook check skipped /
 *                    timed out: `unreadCats`)
 *
 * plus NEW — an issue this run that the previous run did not have on a merchant it READ.
 * Every row says whether it was retriggered BETWEEN the two runs — the hub ledger and the
 * merchant's own Discussion ("… triggered manually"), matched to the issue's step.
 *
 * ── Where it sits ────────────────────────────────────────────────────────────────
 * Called by `mcp-validation.ts` (the hub's MCP tab, SSE ns "mcp"): after a complete live
 * index run it calls `buildIssueSnap` + `writeIssueSnap`, then `previousIssueSnap` +
 * `diffIssueSnaps` to build the `Resolved Since Last Run` sheet and Summary block. Called
 * by `merchant-fixer.ts` via `allIssueSnaps` and by `retrigger-outcomes.ts` via
 * `judgeByRuns` (the Report's 🔁 retrigger card). Reads `PiRow`s — the per-merchant
 * result of the index run, built in `product-index.ts` — and ledger rows from
 * `retrigger-guard.ts`. Rules: OPERATING-RULES.md §4 ("a retrigger is judged by the NEXT
 * RUN"), §0 (LEFT / UNKNOWN never count as resolved), §7f (own-baseline per dataset), §3 /
 * §4 / §4b (what counts as an issue mirrors the sheets' gates).
 *
 * Vocabulary: adID = advertiser ID (the merchant's key); "dataset" = one selectable live
 * population (e.g. MCP only, All Processing / Merchant Testing); "in scope" = the export's
 * worked set (P1–P3 · Eligible · safety-cleared, §2).
 *
 * Reading order: IssueSnap → issueKeysOf (what is an issue) → buildIssueSnap → diffIssueSnaps
 * (the bucket rule) → judgeByRuns (per-trigger verdict for the Report).
 */

import * as fs   from "fs";
import * as path from "path";
import type { PiRow } from "./product-index";
import {
  verifiedFailedSteps, isFullyOnboarded, isMerchantBlocked, merchantIngestLabel, FLEET_WIDE_MISSING_PCT, isNotTestable, webhookRead, isTestRunTrigger,
} from "./product-index";
import { toStepKey, type LedgerEntry } from "./retrigger-guard";

import { DATA_DIR } from "./shared";
/** tools/data/issue-snapshots/ — one sub-folder per dataset slug. */
const ROOT = path.join(DATA_DIR, "issue-snapshots");
const KEEP = 40;   // snapshots kept per dataset

/**
 * The issue categories a snapshot tracks, in sheet order (the diff sorts by this index).
 * Adding one is safe for old snapshots: `cats` / CATS_V1 stop it reading as NEW.
 */
export const ISSUE_CATS =["Missing Step", "Failed Step", "Product Index", "Merchant-Side Ingestion", "Webhook", "Enrichment", "Test", "Readiness"] as const;
/** What a snapshot written before `cats` existed tracked — "Test" arrived 2026-11-12. */
const CATS_V1: readonly string[] = ISSUE_CATS.filter(c => c !== "Test" && c !== "Readiness");
export type IssueCat = typeof ISSUE_CATS[number];

/**
 * One run's issue snapshot for one dataset (the JSON file on disk). The three membership
 * sets matter: `pulled` ⊇ in-scope = `read` ∪ `unread`. A merchant in `pulled` but in
 * neither read nor unread was out of scope that run.
 */
export interface IssueSnap {
  /** ISO time of the run; also the file name (":" and "." replaced by "-"). */
  ts: string;
  /** The dataset label; slugged into the folder name. */
  dataset: string;
  /** The human sentence describing the pull (LiveDataset.population). */
  population: string;
  /** adID → state, every merchant in the pull (in scope or not). */
  pulled: Record<string, string>;
  /** In-scope adIDs whose onboarding payload was READ — only these can be judged. */
  read: string[];
  /** In-scope adIDs that were NOT read (no PiRow / unreadable) — UNKNOWN. */
  unread: string[];
  /** adID → issue keys `<cat>|<detail>`; a read merchant with no issue has no key. */
  issues: Record<string, string[]>;
  /** The categories this snapshot tracked. Absent = an older snapshot (CATS_V1): a category it
   *  did not track is no baseline for NEW. */
  cats?: string[];
  /** adID → categories NOT read for that (otherwise read) merchant this run — e.g. Webhook
   *  when the check was skipped / timed out. An issue in such a category is UNKNOWN, never
   *  RESOLVED, and is no baseline for NEW. Absent = an older snapshot (every category read). */
  unreadCats?: Record<string, string[]>;
}

/**
 * Folder-safe dataset name: lower-case, runs of non-alphanumerics → "-", trimmed of
 * leading/trailing "-" ("All Processing / Merchant Testing" → "all-processing-merchant-testing").
 * Two labels that slug the same would share a folder (and a baseline).
 */
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "dataset";
/** The snapshot folder for one dataset. */
const dirOf = (dataset: string, root = ROOT) => path.join(root, slug(dataset));
/** Build an issue key "<cat>|<detail>", e.g. "Missing Step|ProductIngestion". */
export const issueKey = (cat: IssueCat, detail: string) => `${cat}|${detail}`;
/** Inverse of issueKey: split at the FIRST "|" (a detail may itself contain "|"). */
export const splitKey = (k: string): { cat: IssueCat; detail: string } => {
  const i = k.indexOf("|");
  return { cat: k.slice(0, i) as IssueCat, detail: k.slice(i + 1) };
};

// ── What counts as an issue ───────────────────────────────────────────────────
// Turns one PiRow into issue keys. Every gate here is a copy of a sheet's gate (by calling
// the same product-index.ts helper), so the tracker never disagrees with the workbook.

/**
 * Rollup missing-step names MISSING for ≥ FLEET_WIDE_MISSING_PCT of the read merchants — a
 * stale expectation (§4b), not anybody's issue. Computed over THIS vocabulary (the portal's
 * rollup names), which is not `stepGaps`' EXPECTED_STEPS labels.
 */
export function fleetWideRollupMissing(rows: PiRow[]): Set<string> {
  // Only merchants whose missing list was READ form the denominator (`undefined` = unread).
  const read = rows.filter(r => Array.isArray(r.missingRequired));
  // step name → how many merchants list it (Set: one merchant counts once per step).
  const n = new Map<string, number>();
  for (const r of read) for (const s of new Set(r.missingRequired)) n.set(s, (n.get(s) ?? 0) + 1);
  const out = new Set<string>();
  if (read.length < 20) return out;   // too few to call anything fleet-wide
  for (const [s, c] of n) if (c / read.length >= FLEET_WIDE_MISSING_PCT) out.add(s);
  return out;
}

/** Issue keys for one READ merchant. Mirrors the sheets' gates: Fully Onboarded makes
 *  onboarding errors stale (§4), verified-FALSE failures do not count (§3), enrichment
 *  Missing is by design (§4) — only enrichment FAILED is an issue.
 *
 *  @param r          the merchant's index-run row (must be a READ row — see isRead)
 *  @param fleetWide  rollup step names to ignore (fleetWideRollupMissing)
 *  @param jsDisabled the portal says JS is off ⇒ the test never ran ⇒ no Test issue
 *  @returns sorted, de-duplicated issue keys; [] = read and clean. */
export function issueKeysOf(r: PiRow, fleetWide: ReadonlySet<string>, jsDisabled = false): string[] {
  const out = new Set<string>();
  // A test that RAN and failed. JS disabled never ran (§2); Not Run is never Test Failed.
  if (r.testStatus === "fail" && !r.testUnavailable && !jsDisabled && !isNotTestable(r)) out.add(issueKey("Test", "failed"));
  // Product Index: r.verdict is the index run's productIndexCreation verdict.
  if (r.verdict === "failed")      out.add(issueKey("Product Index", "failed"));
  if (r.verdict === "not_reached") out.add(issueKey("Product Index", "not reached — ingestion blocked"));
  if (isMerchantBlocked(r))        out.add(issueKey("Merchant-Side Ingestion", merchantIngestLabel(r) || "blocked"));
  // Only a definite "missing" is an issue; an unread webhook is handled via unreadCats.
  if (r.webhookVerdict === "missing") out.add(issueKey("Webhook", "missing"));
  // Readiness enrichment status containing "fail" (e.g. "Failed") — Missing is by design.
  if (/fail/i.test(r.readinessEnrichmentStatus ?? "")) out.add(issueKey("Enrichment", "Failed"));
  // Onboarding-derived issues only count when the portal does NOT call it Fully Onboarded (§4).
  if (!isFullyOnboarded(r)) {
    // A failure contradicted by the step's current status ("stale", §3) is not an issue.
    for (const s of verifiedFailedSteps(r)) if (s.verified !== "stale") out.add(issueKey("Failed Step", s.stepName));
    for (const m of r.missingRequired ?? []) {
      // Skip fleet-wide-missing names (§4b) and enrichment-family names ("Enrichment Stage 2
      // status" → whitespace-stripped "EnrichmentStage2status" starts with "enrichment").
      if (fleetWide.has(m) || /^enrichment/i.test(m.replace(/\s/g, ""))) continue;
      out.add(issueKey("Missing Step", m));
    }
  }
  return [...out].sort();
}

/**
 * Was this merchant's onboarding payload actually read this run? No PiRow (not indexed),
 * or a PiRow whose verdict is `unknown` / `fetch_error`, is UNREAD — it can be neither
 * clean nor issue-bearing.
 */
const isRead = (r: PiRow | undefined) => !!r && r.verdict !== "unknown" && r.verdict !== "fetch_error";

/**
 * Build this run's snapshot. `inScope` = the export's in-scope adIDs; `pulled` = every adID → state.
 *
 * @param pi every PiRow the index run produced (merchants without one are UNREAD)
 * @param ts the run's ISO time — the file name and the diff's ordering key
 * @returns the snapshot; `issues` only has keys for read merchants WITH an issue (absent =
 *          clean if in `read`, UNKNOWN if in `unread`).
 */
/** The export's readiness buckets for one run, by adID. */
export interface ReadinessGaps { brandVoice: ReadonlySet<string>; clientConfig: ReadonlySet<string>; unread: ReadonlySet<string> }
export const READINESS_CC = "ClientConfig not enabled";
export const READINESS_BV = "BrandVoice not enabled";

export function buildIssueSnap(
  dataset: string, population: string, pulled: Record<string, string>, inScope: string[], pi: PiRow[], ts = new Date().toISOString(),
  /** The portal's IsJSEnabled=false merchants (`jsDisabledReason` needs the export row). */
  jsDisabled: ReadonlySet<string> = new Set(),
  /**
   * The export's own readiness buckets (2026-12-16, ops: "NEXT missed a Client Config issue"). `categorize`
   * lists BrandVoice / ClientConfig not enabled (`brandVoiceMissing` / `clientConfigMissing`, Waitlisted left
   * out), but no issue key was derived from them, so the Fix Queue, coverage ⑦ and Today never saw them.
   * `unread` = merchants whose readiness payload was NOT read: the category is UNKNOWN for them, never clean.
   */
  readiness: ReadinessGaps = { brandVoice: new Set(), clientConfig: new Set(), unread: new Set() },
): IssueSnap {
  // Keyed by exact adID (case-sensitive) — inScope and pi come from the same run.
  const byAd = new Map(pi.map(r => [r.adID, r]));
  // Fleet-wide is computed over the READ in-scope merchants only.
  const fw = fleetWideRollupMissing(inScope.map(a => byAd.get(a)).filter(isRead) as PiRow[]);
  const read: string[] = [], unread: string[] = [];
  const issues: Record<string, string[]> = {};
  const unreadCats: Record<string, string[]> = {};
  for (const ad of new Set(inScope)) {
    const r = byAd.get(ad);
    // Unread ⇒ UNKNOWN bucket; no issue keys are derived from nothing.
    if (!isRead(r)) { unread.push(ad); continue; }
    read.push(ad);
    const k = issueKeysOf(r!, fw, jsDisabled.has(ad));
    if (readiness.unread.has(ad)) (unreadCats[ad] ??= []).push("Readiness");
    else {
      if (readiness.clientConfig.has(ad)) k.push(issueKey("Readiness", READINESS_CC));
      if (readiness.brandVoice.has(ad))   k.push(issueKey("Readiness", READINESS_BV));
    }
    if (k.length) issues[ad] = [...new Set(k)].sort();
    // Webhook check skipped / timed out for this merchant: its Webhook issue is UNKNOWN.
    if (!webhookRead(r)) (unreadCats[ad] ??= []).push("Webhook");
  }
  return { ts, dataset, population, pulled, read, unread, issues, cats: [...ISSUE_CATS], unreadCats };
}

// ── Store ─────────────────────────────────────────────────────────────────────
// tools/data/issue-snapshots/<dataset-slug>/<ts>.json, newest KEEP (40) per dataset.

/**
 * Persist one snapshot (tmp file + rename, so a reader never sees half a file), then prune
 * the dataset folder to the newest KEEP files. File names sort chronologically because the
 * ISO timestamp is used with ":" / "." replaced by "-". Throws on a write error (caller decides).
 */
export function writeIssueSnap(s: IssueSnap, root = ROOT): void {
  const d = dirOf(s.dataset, root);
  fs.mkdirSync(d, { recursive: true });
  const f = path.join(d, `${s.ts.replace(/[:.]/g, "-")}.json`);
  fs.writeFileSync(f + ".tmp", JSON.stringify(s));
  fs.renameSync(f + ".tmp", f);
  // Prune: delete the oldest files beyond KEEP. A failed delete is ignored.
  const old =fs.readdirSync(d).filter(n => n.endsWith(".json")).sort();
  for (const n of old.slice(0, Math.max(0, old.length - KEEP))) { try { fs.unlinkSync(path.join(d, n)); } catch { /* keep going */ } }
}

/**
 * Every snapshot of one dataset, oldest first. No folder ⇒ []. A file that will not parse
 * is skipped silently (it is simply not a baseline).
 */
export function listIssueSnaps(dataset: string, root = ROOT): IssueSnap[] {
  const d = dirOf(dataset, root);
  if (!fs.existsSync(d)) return [];
  return fs.readdirSync(d).filter(n => n.endsWith(".json")).sort().flatMap(n => {
    try { return [JSON.parse(fs.readFileSync(path.join(d, n), "utf8")) as IssueSnap]; } catch { return []; }
  });
}

/**
 * Every snapshot of EVERY dataset, oldest first — what the Report judges a retrigger with.
 * Loads and parses every file (up to KEEP × datasets) on each call; sorted by `ts` across
 * datasets so judgeByRuns can walk them in time order.
 */
export function allIssueSnaps(root = ROOT): IssueSnap[] {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root).flatMap(d => {
    const full = path.join(root, d);
    // Stray files at the root (not dataset folders) are ignored.
    if (!fs.statSync(full).isDirectory()) return [];
    return fs.readdirSync(full).filter(n => n.endsWith(".json")).flatMap(n => {
      try { return [JSON.parse(fs.readFileSync(path.join(full, n), "utf8")) as IssueSnap]; } catch { return []; }
    });
  }).sort((a, b) => a.ts.localeCompare(b.ts));
}

/**
 * The newest snapshot of `dataset` strictly before `ts` — the baseline for a diff.
 * `undefined` = no baseline (first run of this dataset); callers must print that, never 0.
 */
export function previousIssueSnap(dataset: string, ts: string, root = ROOT): IssueSnap | undefined {
  return listIssueSnaps(dataset, root).filter(s => s.ts < ts).pop();
}

// ── Retriggers between two runs ───────────────────────────────────────────────
// Matches ledger writes and Discussion manual triggers to the issue they were aimed at, so
// each diff row can say "retriggered: YES — this step" / "other step only" / "no".

/**
 * One trigger found in the window: `what` = the ledger action or the Discussion's step
 * name, `by` = the Discussion user (Discussion source only).
 */
export interface Trigger { at: string; what: string; source: "hub ledger" | "Discussion"; by?: string }

/**
 * Step keys a retrigger of this issue would carry.
 * Returns [] when no step can target the issue (a Test, or a step name toStepKey does not
 * know) — [] matches nothing. (The older note "'' = matches any step" no longer describes
 * the code: nothing returns "".)
 * Product Index and Merchant-Side Ingestion both count ingestion OR the VectorIndex index as
 * aimed at them — firing either is a reasonable attempt at that issue.
 */
function stepKeysFor(cat: IssueCat, detail: string): string[] {
  switch (cat) {
    case "Missing Step": case "Failed Step": { const k = toStepKey(detail); return k ? [k] : []; }
    case "Product Index": case "Merchant-Side Ingestion": return ["ProductIngestion", "MilvusProductIndexCreation"];
    case "Webhook": return ["WebhookRegistration"];
    case "Enrichment": return ["Enrichment"];
    case "Test": return [];   // the portal test is re-run by hand — no ledger action targets it
    case "Readiness": return [];   // not an onboarding step: Brand Voice matches the `brandvoice` action (actionMatches)
  }
}

/**
 * Ledger action ↔ issue: `webhooks` and `onboarding:<StepKey>`.
 * Any other action (brandvoice, safety) matches no issue category.
 */
export function actionMatches(action: string, cat: IssueCat, detail: string): boolean {
  if (cat === "Webhook" && action === "webhooks") return true;
  if (cat === "Readiness" && action === "brandvoice" && /brand\s*voice/i.test(detail)) return true;
  // 2026-12-18 (Test agent audit): the walk's Client Config step targets the Readiness ClientConfig gap, and a test trigger
  // targets the Test issue — both used to match nothing, so the next run read them "resolved" whatever it showed.
  if (cat === "Readiness" && /client\s*config/i.test(detail) && /^onboarding:(advertiser)?client\s*config/i.test(action)) return true;
  if (cat === "Test" && action === "test_trigger") return true;
  // "onboarding:ProductIngestion" → m[1] = "ProductIngestion"; compared case-insensitively.
  const m = /^onboarding:(.+)$/.exec(action);
  return !!m && stepKeysFor(cat, detail).some(k => k.toLowerCase() === m[1].toLowerCase());
}

/**
 * Triggers for one merchant in (from, to]: the hub ledger plus the Discussion's manual triggers.
 * `matched` = aimed at THIS issue's step; `other` = something else on the same merchant.
 */
export function triggersBetween(
  adID: string, cat: IssueCat, detail: string, from: string, to: string, ledger: LedgerEntry[], pr: PiRow | undefined,
): { matched: Trigger[]; other: Trigger[] } {
  const ad = adID.toLowerCase();
  // Window is (from, to] compared as ISO strings — both sides must be UTC "Z" ISO for the
  // string compare to be chronological (ledger ts and snapshot ts are toISOString()).
  const inWin = (t: string) => t > from && t <= to;
  const matched: Trigger[] = [], other: Trigger[] = [];
  // 1 — hub ledger writes for this merchant in the window.
  for (const e of ledger) {
    if (e.adID?.toLowerCase() !== ad || !inWin(e.ts)) continue;
    (actionMatches(e.action, cat, detail) ? matched : other).push({ at: e.ts, what: e.action, source: "hub ledger" });
  }
  // 2 — manual triggers parsed from the merchant's Discussion (only if the PiRow carries them;
  //     no PiRow ⇒ this source is silent, not "no triggers").
  for (const t of pr?.manualTriggers ?? []) {
    // Unparseable Discussion time — cannot be placed in the window, skipped.
    if (!Number.isFinite(Date.parse(t.at))) continue;
    // Normalise to UTC ISO so the string window compare works.
    const at = new Date(t.at).toISOString();
    if (!inWin(at)) continue;
    // A "Validation tests triggered manually" entry is a TEST RUN, not a step retrigger (§7g,
    // 2026-12-12): it re-runs THIS issue only when the issue is the failed test; on any other
    // category it is no trigger at all — counting it as "other step only" claimed a fix attempt.
    if (isTestRunTrigger(t)) {
      if (cat === "Test") matched.push({ at, what: "validation tests (re-run)", source: "Discussion", by: t.user });
      continue;
    }
    const hit = t.step && stepKeysFor(cat, detail).some(k => k.toLowerCase() === t.step.toLowerCase());
    (hit ? matched : other).push({ at, what: t.step || "(step not named)", source: "Discussion", by: t.user });
  }
  return { matched, other };
}

// ── The diff ──────────────────────────────────────────────────────────────────
// Previous run vs this run of the same dataset → one row per (merchant, issue) with a bucket.

/** The bucket a (merchant, issue) pair lands in — see the file header for each meaning. */
export type IssueOutcome = "RESOLVED" | "STILL THERE" | "LEFT SCOPE" | "LEFT THE PULL" | "UNKNOWN" | "NEW";
/** Row order on the `Resolved Since Last Run` sheet (and the hub's breakdown). */
export const OUTCOME_ORDER: IssueOutcome[] = ["RESOLVED", "LEFT THE PULL", "LEFT SCOPE", "STILL THERE", "UNKNOWN", "NEW"];

/** One row of the `Resolved Since Last Run` sheet. */
export interface IssueDiffRow {
  adID: string; cat: IssueCat; detail: string; outcome: IssueOutcome;
  /** Portal state at the previous run ("" if not in that pull) / now ("(not in pull)"). */
  stateBefore: string; stateNow: string;
  retriggered: "YES — this step" | "other step only" | "no";
  triggers: string;   // human-readable list
  meaning: string;
}

/** The full diff result: rows plus per-category counts and the two retrigger headline numbers. */
export interface IssueDiff {
  dataset: string; prevTs: string; curTs: string;
  rows: IssueDiffRow[];
  /** cat → outcome → count */
  counts: Record<string, Partial<Record<IssueOutcome, number>>>;
  resolvedAfterRetrigger: number;
  stillAfterRetrigger: number;
}

/** The plain-English "Meaning" cell for each bucket. */
const MEANING: Record<IssueOutcome, string> = {
  "RESOLVED":      "Gone — merchant read this run and the issue is no longer there",
  "STILL THERE":   "Same issue on this run",
  "LEFT SCOPE":    "Still in the pull but out of scope now (state moved) — confirm it moved forward, not back",
  "LEFT THE PULL": "Not in this run's pull at all — upgraded or moved state; confirm, never counted as resolved",
  "UNKNOWN":       "In scope but NOT read this run — UNKNOWN, never counted as resolved",
  "NEW":           "Not on the previous run (merchant was read then) — arrived since",
};

/**
 * Diff two snapshots of the SAME dataset (caller guarantees; §7f).
 *
 * @param prev   the baseline (previousIssueSnap)
 * @param cur    this run's snapshot
 * @param ledger every ledger entry — for the "retriggered between runs" column
 * @param pi     this run's PiRows — for the Discussion manual triggers (optional)
 * @returns rows sorted by OUTCOME_ORDER, then category, then adID.
 *
 * Two passes: (1) every issue the PREVIOUS run had is placed in a bucket; (2) every issue
 * this run has that the previous one did not is NEW — but only on merchants the previous
 * run READ, in categories it tracked and read for them. adIDs are matched case-sensitively.
 */
export function diffIssueSnaps(prev: IssueSnap, cur: IssueSnap, ledger: LedgerEntry[], pi: PiRow[] = []): IssueDiff {
  const byAd = new Map(pi.map(r => [r.adID, r]));
  const curRead = new Set(cur.read), curUnread = new Set(cur.unread), prevRead = new Set(prev.read);
  const rows: IssueDiffRow[] = [];
  /** Add one row, looking up the triggers in (prev.ts, cur.ts]. */
  const push = (adID: string, key: string, outcome: IssueOutcome) => {
    const { cat, detail } = splitKey(key);
    const t = triggersBetween(adID, cat, detail, prev.ts, cur.ts, ledger, byAd.get(adID));
    const fmt = (x: Trigger) => `${x.at.slice(0, 16).replace("T", " ")} ${x.what} (${x.source}${x.by ? `, ${x.by}` : ""})`;
    rows.push({
      adID, cat, detail, outcome,
      stateBefore: prev.pulled[adID] ?? "", stateNow: cur.pulled[adID] ?? "(not in pull)",
      retriggered: t.matched.length ? "YES — this step" : t.other.length ? "other step only" : "no",
      triggers: [...t.matched, ...t.other].map(fmt).join("\n"),
      meaning: MEANING[outcome],
    });
  };
  /** Was issue key k's category unread for merchant ad in snapshot s? */
  const catUnread = (s: IssueSnap, ad: string, k: string) => (s.unreadCats?.[ad] ?? []).includes(splitKey(k).cat);
  // Pass 1 — every previous issue. The ternary order IS the rule: same key again → STILL
  // THERE; gone from the pull → LEFT THE PULL; read but that category unread → UNKNOWN;
  // read → RESOLVED; in scope but unread → UNKNOWN; else (pulled, out of scope) → LEFT SCOPE.
  for (const [ad, keys] of Object.entries(prev.issues)) {
    const now = new Set(cur.issues[ad] ?? []);
    for (const k of keys) {
      const o: IssueOutcome = now.has(k) ? "STILL THERE"
        : !(ad in cur.pulled) ? "LEFT THE PULL"
        : curRead.has(ad) && catUnread(cur, ad, k) ? "UNKNOWN"
        : curRead.has(ad) ? "RESOLVED"
        : curUnread.has(ad) ? "UNKNOWN"
        : "LEFT SCOPE";
      push(ad, k, o);
    }
  }
  // Pass 2 — NEW issues. An older snapshot without `cats` is assumed to have tracked CATS_V1.
  const prevCats = new Set(prev.cats ?? CATS_V1);
  for (const [ad, keys] of Object.entries(cur.issues)) {
    if (!prevRead.has(ad)) continue;   // not read last run — nothing to call "new" against
    const before = new Set(prev.issues[ad] ?? []);
    // A category the previous run did not track is no baseline — not NEW.
    for (const k of keys) if (!before.has(k) && prevCats.has(splitKey(k).cat) && !catUnread(prev, ad, k)) push(ad, k, "NEW");
  }
  rows.sort((a, b) => OUTCOME_ORDER.indexOf(a.outcome) - OUTCOME_ORDER.indexOf(b.outcome)
    || ISSUE_CATS.indexOf(a.cat) - ISSUE_CATS.indexOf(b.cat) || a.adID.localeCompare(b.adID));
  // cat → outcome → count, for the Summary block.
  const counts: IssueDiff["counts"] = {};
  for (const r of rows) { const c = (counts[r.cat] ??= {}); c[r.outcome] = (c[r.outcome] ?? 0) + 1; }
  return {
    dataset: cur.dataset, prevTs: prev.ts, curTs: cur.ts, rows, counts,
    resolvedAfterRetrigger: rows.filter(r => r.outcome === "RESOLVED" && r.retriggered === "YES — this step").length,
    stillAfterRetrigger:    rows.filter(r => r.outcome === "STILL THERE" && r.retriggered === "YES — this step").length,
  };
}

// ── A retrigger judged by the runs after it (the Report's card) ──────────────
// Per ledger action, not per issue: "did the thing I fired go away on the next run?"

/** `no_run_since` = no later run has read the merchant (UNKNOWN; the caller falls back). */
export type RunVerdict = "resolved" | "still_there" | "left" | "no_run_since" | "not_judged";

/**
 * Can a run judge this ledger action at all? Only actions aimed at a tracked issue (webhooks · Brand Voice · an onboarding
 * step · a test trigger). A status move, an email, a safety re-run, a refresh-chain link targets no issue category, so "the
 * issue is gone" says nothing about it — it was read as RESOLVED (2026-12-18 audit: "45 resolved" was inflated).
 */
export function actionJudgeable(action: string): boolean {
  return action === "webhooks" || action === "brandvoice" || action === "test_trigger" || /^onboarding:./.test(action);
}

/**
 * The first run (any dataset) AFTER `triggeredAt` that READ this merchant: was the issue this
 * action targets gone? Only issues the ledger action can target are asked about.
 * `left` = absent from the pull of a run that read the same dataset before the trigger.
 *
 * @param adID        merchant (matched case-insensitively against each snapshot's pull)
 * @param action      the ledger action, e.g. "webhooks" or "onboarding:ProductIngestion"
 * @param triggeredAt ISO time of the trigger; only snapshots strictly after it are considered
 * @param snaps       every snapshot of every dataset, oldest first (allIssueSnaps)
 *
 * Caution for reviewers: for an action that matches NO issue category (brandvoice, safety,
 * or an onboarding step the tracker never models), `hit` is always false, so the first
 * later run that read the merchant returns "resolved" — not "untracked".
 */
export function judgeByRuns(adID: string, action: string, triggeredAt: string, snaps: IssueSnap[]): { verdict: RunVerdict; at: string; dataset: string } {
  const ad = adID.toLowerCase();
  if (!actionJudgeable(action)) return { verdict: "not_judged", at: "", dataset: "" };
  /** The snapshot's own spelling of this adID, or undefined if it was not in that pull. */
  const find = (s: IssueSnap) => Object.keys(s.pulled).find(k => k.toLowerCase() === ad);
  const carries = (s: IssueSnap, key: string) => (s.issues[key] ?? []).some(k => { const { cat, detail } = splitKey(k); return actionMatches(action, cat, detail); });
  // Nothing to resolve (2026-12-18): the last run BEFORE the trigger read the merchant and the targeted issue was not there.
  // No such run ⇒ the after-run alone judges, as before.
  {
    const prior = snaps.filter(s => s.ts <= triggeredAt).reverse().find(s => { const k = find(s); return !!k && s.read.includes(k); });
    const pk = prior && find(prior);
    if (prior && pk && !(prior.unreadCats?.[pk] ?? []).length && !carries(prior, pk)) return { verdict: "not_judged", at: prior.ts, dataset: prior.dataset };
  }
  // Walk forward in time: the FIRST qualifying run after the trigger is the judge.
  for (const s of snaps) {
    if (s.ts <= triggeredAt) continue;
    const key = find(s);
    if (!key) continue;
    if (!s.read.includes(key)) continue;   // in the pull but not read (or out of scope) — try a later run
    // The category this action targets was not read for the merchant this run — try a later run.
    if ((s.unreadCats?.[key] ?? []).some(c => ISSUE_CATS.some(ic => ic === c && actionMatches(action, ic, "")))) continue;
    // Does this run still carry an issue the action targets?
    const hit = (s.issues[key] ?? []).some(k => { const { cat, detail } = splitKey(k); return actionMatches(action, cat, detail); });
    return { verdict: hit ? "still_there" : "resolved", at: s.ts, dataset: s.dataset };
  }
  // A dataset that had the merchant before the trigger and no longer has it after.
  const before = snaps.filter(s => s.ts <= triggeredAt && find(s)).pop();
  const after  = before && snaps.find(s => s.ts > triggeredAt && s.dataset === before.dataset);
  if (after && !find(after)) return { verdict: "left", at: after.ts, dataset: after.dataset };
  // Nothing after the trigger read the merchant, and it did not visibly leave: UNKNOWN.
  return { verdict: "no_run_since", at: "", dataset: "" };
}
