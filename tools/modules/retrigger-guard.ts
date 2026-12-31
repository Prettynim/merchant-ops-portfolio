/**
 * tools/modules/retrigger-guard.ts
 *
 * Shared Shopify-rate-limit guardrail + audit ledger for every per-advertiser
 * retrigger WRITE in the Hub (brand voice, safety). Shopify began 429-throttling
 * us suddenly (suspected Shopify-side change), so every write path now funnels
 * through here to protect newly-onboarded merchants' SLAs.
 *
 * Guardrails (all env-overridable):
 *   RETRIGGER_MAX_RUNS_PER_DAY  (1)    — real write-runs per calendar day, per tool
 *   RETRIGGER_COOLDOWN_HOURS    (2)    — min gap between submissions for one advertiser+action
 *   RETRIGGER_HOURLY_CAP        (15)   — max advertiser submissions per rolling hour (all actions)
 *   RETRIGGER_MIN_DELAY_MS      (1500) — min spacing between write calls
 *   RETRIGGER_GUARDED_KINDS     ("brandvoice,safety") — issue kinds subject to the guard
 *   RETRIGGER_STEP_COOLDOWN_HOURS (6)  — min gap before re-firing the SAME onboarding step
 *
 * ── 2026-08-21: every write is recorded, not just the guarded ones ────────────────────
 * Onboarding-step and webhook retriggers used to leave NO ledger entry, so "did I already
 * trigger this missing step, and when?" was unanswerable and the same step got re-fired run
 * after run. They are now recorded as `onboarding:<StepKey>` / `webhooks` with
 * `guarded:false`, which keeps them out of the hourly-cap arithmetic (unchanged since
 * 2026-07-16) while making the history readable — see `retriggerHistory()`.
 *
 * Persistence (tools/data/):
 *   retrigger-ledger.json — every submission { adID, action, ts, runId, tool }
 *   hub-runs.json         — every Hub run     { runId, tool, ts, dateKey, dryRun, … }
 *
 * A 429 from Shopify/portal is surfaced by the callers; on 429 the write phase
 * stops immediately (retries paused) and the run is recorded `throttled:true`.
 *
 * ── Where it sits ────────────────────────────────────────────────────────────────
 * Callers: `merchant-fixer.ts` (the hub's 🛠 Merchant Fixer tab, SSE ns "mf" — the only
 * tool that writes retriggers) creates one `createRunGuard()` per run; `mcp-validation.ts`
 * reads `retriggerHistory()` / `loadLedger()` to answer "was this ever fired?" and hands
 * ledger rows to `issue-tracker.ts` / `retrigger-outcomes.ts` (which import only the
 * `LedgerEntry` type and `toStepKey`); `product-index.ts` imports `STEP_KEYS`.
 * `stepCandidates()` feeds both the Merchant Fixer and the export's `Missing Steps
 * (Action)` sheet (OPERATING-RULES.md §2c, §5 one-rule-two-surfaces).
 *
 * Relationship to retrigger-policy.ts: THIS file is the throughput guard (how often, how
 * fast — the Shopify 429 budget, §6) plus the persistent history; retrigger-policy.ts is
 * the WHETHER guard (MISSING + never triggered). Both must pass before a write.
 *
 * Vocabulary: adID = advertiser ID, the merchant's key (usually the store domain); the
 * "portal" is MerchantPortal, the internal onboarding portal; a "step" is one row of its
 * onboarding step table.
 *
 * Reading order: STEP_KEYS / toStepKey / stepCandidates (what may be fired) →
 * retriggerHistory (what was fired) → createRunGuard (per-run throttle state).
 */

import * as fs   from "fs";
import * as path from "path";

import { DATA_DIR } from "./shared";
import { sharedOn, storeRead, storeWrite, OPERATOR } from "./shared-store";
// Both JSON files live in tools/data/ (two levels up from this compiled module's folder).
const LEDGER_FILE = path.join(DATA_DIR, "retrigger-ledger.json");
const RUNS_FILE   = path.join(DATA_DIR, "hub-runs.json");

/** One recorded write (submission) to the portal for one advertiser — a ledger row. */
export interface LedgerEntry {
  /** The operator who sent it (HUB_OPERATOR) — absent in single-operator mode and on older entries. */
  by?: string;
  /** The merchant's advertiser ID, as the caller passed it (compared case-insensitively). */
  adID: string;
  /** `brandvoice` · `safety` · `webhooks` · `onboarding:<StepKey>` — see `stepAction()`. */
  action: string;
  /** ISO time of the submission. */
  ts: string;
  /** `<tool>-<epoch ms>` of the run that made it (see createRunGuard). */
  runId: string;
  /** Which hub tool wrote it (e.g. the Merchant Fixer). */
  tool: string;
  /**
   * Whether this write counts against the Shopify throttle quota.
   *
   * Only the guarded kinds (brandvoice / safety) do. Onboarding-step and webhook writes are
   * recorded for HISTORY — "when did I last trigger this?" — without changing the quota
   * arithmetic that has been in force since 2026-07-16. **Entries written before this field
   * existed have no flag**; they are all brandvoice/safety, so an absent flag is read as
   * guarded (see `isQuota`) rather than silently dropping historical usage out of the cap.
   */
  guarded?: boolean;
  /**
   * The merchant's portal state when the write went out, as the run that sent it read it (2026-12-18 — the Daily Report
   * counts sends per state). Absent on older entries and when the sender could not read it: UNKNOWN, never guessed.
   */
  state?: string;
  /** The population the send came from: a daily pull's dataset key (Fix Queue) or `fixer:<segment>`. Absent = UNKNOWN. */
  dataset?: string;
}

/** Where a send came from — stamped on each ledger entry by the run guard. */
export interface LedgerCtx { state?: string; dataset?: string }
/** An entry's state / dataset in words: absent ⇒ "UNKNOWN (not recorded)", never blank. */
export const ledgerStateOf = (e: LedgerEntry) => (e.state ? e.state : "UNKNOWN (not recorded)");
export const ledgerDatasetOf = (e: LedgerEntry) => (e.dataset ? e.dataset : "UNKNOWN (not recorded)");

/** Valid onboarding step keys — verbatim from the portal bundle's retrigger guard.
 *  `POST /portal-api/merchants/retrigger-onboarding-step` accepts nothing else as `stepKey`. */
export const STEP_KEYS = [
  "ProductIngestion", "CollectionIngestion", "MilvusProductIndexCreation",
  "WebhookRegistration", "Enrichment", "EntryPoint", "EnableScriptInjection",
  "MetadataUpdate", "AdvertiserBrandVoiceConfig", "AdvertiserShopPoliciesConfig",
  "AdvertiserClientConfig",
];
/** lower-case key → the exact casing the API expects. */
const STEP_KEY_BY_NORM = new Map(STEP_KEYS.map(k => [k.toLowerCase(), k]));

/**
 * Portal step names → a valid `stepKey`.
 * `onboardingOverallStatus.missingSteps` / `failedSteps` entries look like
 * `ProductIngestion (Shopify StoreFront API error…)` or
 * `Advertiser eligibility check: NotEligible/InProgress` — strip the parenthetical/suffix and
 * match case-insensitively. **A name that is not a valid key returns `""`**: it is not
 * retriggerable, and POSTing a made-up stepKey is how a fix run quietly does nothing.
 */
export function toStepKey(name: unknown): string {
  // Cut at the first "(" or ":" — "ProductIngestion (detail)" and "X: NotEligible" both keep
  // only the leading name. Exact match only: no fuzzy / alias mapping, by design (§2c
  // "naming a step is not the same as being able to fire it").
  const raw =String(name ?? "").split(/[(:]/)[0].trim().toLowerCase();
  return STEP_KEY_BY_NORM.get(raw) ?? "";
}

/** Ledger action for one onboarding step, so history is per step, not per merchant. */
export const stepAction = (stepKey: string): string => `onboarding:${stepKey}`;

/** One step the portal reported, as the retrigger surfaces see it. */
export interface StepCandidate {
  /** The portal's OWN name, verbatim minus the "(detail)" suffix. Never "". */
  step:    string;
  /** The retrigger API's key — **"" when the portal's name is not one it accepts**. */
  stepKey: string;
  /** Which rollup list it came from. Only "missing" can ever be fired (§2c). */
  kind:    "missing" | "failed";
}

/**
 * THE canonicaliser: the portal's rollup step lists → retrigger candidates.
 *
 * ONE function, two surfaces (per the one-rule-two-surfaces rule) — the `Missing Steps
 * (Action)` sheet and the Merchant Fixer's write path both read it, so a step the sheet
 * lists can never be a step the fixer silently never saw.
 *
 * **A name outside `STEP_KEYS` is KEPT with `stepKey: ""`, never dropped.** The Merchant
 * Fixer used to map-and-filter here, which deleted the candidate before the guardrail ever
 * saw it: a merchant whose missing steps were ALL unmappable produced no row, no held
 * entry and no log line, and read exactly like a clean merchant. That is UNKNOWN rendered
 * as a verdict. Those names now reach `stepRetriggerDecision`, which refuses them by name
 * as `not_retriggerable` — visible on the row, in the log and on `Held by Guardrail`.
 *
 * This is not hypothetical and it is not evenly spread: on the 2026-09-08 Processing pull
 * the portal named `ProductIndexCreation` (no such key) on 35 non-Shopify merchants against
 * 1 Shopify one, and `AdvertiserEnrichmentConfig` (no such key) on 355 Shopify merchants.
 *
 * MISSING wins over FAILED for the same step — a step cannot be both, and only MISSING is
 * ever fired. Deduped per kind on the cleaned name, case-insensitively.
 *
 * @param missing the rollup's `missingSteps` (any non-array — e.g. unread — is treated as none)
 * @param failed  the rollup's `failedSteps`
 * @returns missing candidates first, then failed ones, in input order.
 *
 * Note for reviewers: `clean` strips only "(…)", while toStepKey also cuts at ":" — so two
 * distinct cleaned names ("ProductIngestion" and "ProductIngestion: x") would both be kept
 * as MISSING with the same stepKey. Dedupe-by-key is only applied to FAILED entries here.
 */
export function stepCandidates(missing: unknown, failed: unknown): StepCandidate[] {
  // `analyzeSteps().missingRequired` has already stripped the parenthetical; a portal
  // rollup read raw has not. Strip again — it is idempotent — so both callers agree.
  const clean = (s: unknown): string => String(s ?? "").split("(")[0].trim();
  const out: StepCandidate[] = [];
  const seen = new Map<string, string>();   // cleaned name (lc) → stepKey
  // Curried pusher: push("missing") returns a forEach callback tagged with its kind.
  const push = (kind: "missing" | "failed") => (raw: unknown): void => {
    const step = clean(raw);
    // Blank / whitespace-only entries carry no name — skipped (not a candidate to report).
    if (!step) return;
    const lc = step.toLowerCase();
    // Same name already seen (either list) — one candidate per name.
    if (seen.has(lc)) return;
    const stepKey = toStepKey(step);
    // A FAILED entry naming the same KEY as a MISSING one is the same step: missing wins.
    if (kind === "failed" && stepKey && [...seen.values()].includes(stepKey)) return;
    seen.set(lc, stepKey);
    out.push({ step, stepKey, kind });
  };
  // MISSING first: that ordering is what makes "missing wins over failed" work above.
  (Array.isArray(missing) ? missing : []).forEach(push("missing"));
  (Array.isArray(failed)  ? failed  : []).forEach(push("failed"));
  return out;
}

/**
 * One row of hub-runs.json — a summary of one Merchant Fixer run (dry or real). The
 * per-day run cap (`precheckDay`) counts these rows, so a run that wrote nothing
 * (`submitted === 0`) does not use up the day.
 */
export interface RunEntry {
  /** The operator who ran it (HUB_OPERATOR); absent = single-operator mode / older entry. */
  by?: string;
  runId: string;
  tool: string;
  /** ISO time the summary row was written (end of run). */
  ts: string;
  dateKey: string;                // YYYY-MM-DD (local) — the calendar day of the run
  dryRun: boolean;
  segment?: string;
  audited: number;                // merchants examined
  eligible: number;               // merchants with a guarded issue
  submitted: number;              // real writes made
  newSubmitted: number;           // of `submitted`, first-ever for that advertiser
  skippedCooldown: number;
  deferredHourly: number;
  deferredDaily: number;          // >0 when the daily run guard blocked all writes
  throttled: boolean;             // a 429 stopped the run
  note?: string;
}

/** Parse a positive numeric env value; anything missing / non-numeric / ≤ 0 → default `d`. */
function num(v: string | undefined, d: number): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : d;
}

/**
 * The guard's limits, read fresh from the environment on every call (see the header for
 * each variable and its default). `guardedKinds` is the set of action prefixes that count
 * against the hourly cap — by default only brandvoice and safety.
 */
export function guardConfig() {
  const kinds = String(process.env.RETRIGGER_GUARDED_KINDS ?? "brandvoice,safety")
    .split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
  return {
    maxRunsPerDay: num(process.env.RETRIGGER_MAX_RUNS_PER_DAY, 1),
    cooldownHours: num(process.env.RETRIGGER_COOLDOWN_HOURS, 2),
    /** An onboarding step needs time to actually run before re-firing means anything.
     *  Longer than the brandvoice/safety cooldown for that reason. */
    stepCooldownHours: num(process.env.RETRIGGER_STEP_COOLDOWN_HOURS, 6),
    hourlyCap:     num(process.env.RETRIGGER_HOURLY_CAP, 15),
    minDelayMs:    num(process.env.RETRIGGER_MIN_DELAY_MS, 1500),
    guardedKinds:  new Set(kinds),
  };
}

/**
 * Read a JSON array file. A missing file, a parse error or a non-array all return `[]`.
 * Caution: that collapses "no ledger yet" and "ledger unreadable" into the same empty
 * history — the callers cannot tell them apart (see the report on UNKNOWN vs empty).
 */
const lenientArr = (t: string): unknown[] => { try { const j = JSON.parse(t); return Array.isArray(j) ? j : []; } catch { return []; } };
function readJsonArr<T>(fp: string): T[] {
  // Several operators (shared-store.ts): every operator's entries, merged — the guard counts the TEAM.
  if (sharedOn()) { try { return (storeRead(fp, "array", lenientArr) ?? []) as T[]; } catch { return []; } }
  try { const j = JSON.parse(fs.readFileSync(fp, "utf8")); return Array.isArray(j) ? j : []; }
  catch { return []; }
}
/** Rewrite a whole JSON array file (pretty-printed). Failures are swallowed on purpose. */
function writeJsonArr(fp: string, arr: unknown[]): void {
  try {
    if (sharedOn()) { storeWrite(fp, "array", arr, lenientArr); return; }   // only this operator's own shard is written
    // Temp file + rename: a reader never sees a half-written file.
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    const tmp = `${fp}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(arr, null, 2)); fs.renameSync(tmp, fp);
  }
  catch { /* best-effort — a lost ledger write must not crash a run */ }
}

/** All run-summary rows from hub-runs.json (oldest first, as appended). */
export function loadRuns(): RunEntry[]     { return readJsonArr<RunEntry>(RUNS_FILE); }
/** Every ledger submission from retrigger-ledger.json (oldest first, as appended). */
/** Union of two ledger copies, one row per entry (adID · action · ts · runId), oldest first. */
export function mergeLedger(a: LedgerEntry[], b: LedgerEntry[]): LedgerEntry[] {
  const seen = new Set<string>(), out: LedgerEntry[] = [];
  for (const e of [...a, ...b]) {
    const k = `${e.adID}|${e.action}|${e.ts}|${e.runId}`;
    if (!seen.has(k)) { seen.add(k); out.push(e); }
  }
  return out.sort((x, y) => String(x.ts).localeCompare(String(y.ts)));
}
export function loadLedger(): LedgerEntry[] { return readJsonArr<LedgerEntry>(LEDGER_FILE); }

/** Does this entry consume the Shopify throttle quota? Absent flag ⇒ yes (legacy entries). */
const isQuota = (e: LedgerEntry): boolean => e.guarded !== false;

// ── Retrigger history: "did I already trigger this, and when?" ────────────────

/** Ledger history for one key (merchant, merchant+action or merchant+step). */
export interface TriggerHistory {
  /** Most recent submission (ISO), "" when never. */
  last:  string;
  /** How many submissions the ledger holds for this key. */
  count: number;
  /** Whole hours since `last`; `null` when never triggered — NOT 0, which reads as "just now". */
  hoursAgo: number | null;
}

/** Shared "no entry in the ledger" answer (no record — which is not proof of never). */
const NEVER: TriggerHistory = { last: "", count: 0, hoursAgo: null };

/**
 * Every submission in the ledger, indexed by `adID|action` and by `adID`.
 *
 * This is what stops the same missing step being retriggered every run: a step already
 * submitted an hour ago has not had time to complete, and firing it again only burns the
 * Shopify budget the guard exists to protect.
 *
 * **A blank history means "no record", not "never triggered"** — writes made before a
 * kind was recorded at all (onboarding steps and webhooks, until 2026-08-21) left no entry.
 * Callers must render that as unknown rather than as an invitation to fire again.
 *
 * @param now epoch ms used for `hoursAgo` (injectable for tests)
 * @returns lookup functions over a one-time snapshot of the ledger (taken at call time —
 *          writes made after this call are not seen; createRunGuard is the live view).
 *          adIDs are lower-cased on both sides; action strings are matched exactly.
 */
export function retriggerHistory(now = Date.now()): {
  forStep(adID: string, stepKey: string): TriggerHistory;
  forAction(adID: string, action: string): TriggerHistory;
  forMerchant(adID: string): TriggerHistory;
  /** Ledger sends of one step at or after `sinceMs` (2026-12-16: a step sent twice a day and still missing goes to a person). */
  sentSince(adID: string, stepKey: string, sinceMs: number): number;
  /** Earliest entry in the ledger — before this, nothing was recorded for anyone. */
  since: string;
  size: number;
} {
  const ledger = loadLedger();
  // Two kinds of key share one map: "adid|action" (per action) and "adid" (per merchant).
  const byKey  = new Map<string, { last: number; count: number }>();
  const times  = new Map<string, number[]>();
  /** Count one submission under key `k` and keep the newest time. */
  const bump = (k: string, t: number) => {
    const cur = byKey.get(k);
    if (!cur) byKey.set(k, { last: t, count: 1 });
    else { cur.count++; if (t > cur.last) cur.last = t; }
  };
  let since = Infinity;
  for (const e of ledger) {
    const t = Date.parse(e.ts);
    // An entry with an unparseable timestamp is skipped entirely (not counted).
    if (!Number.isFinite(t)) continue;
    if (t < since) since = t;
    const ad = e.adID.toLowerCase();
    bump(`${ad}|${e.action}`, t);
    (times.get(`${ad}|${e.action}`) ?? times.set(`${ad}|${e.action}`, []).get(`${ad}|${e.action}`)!).push(t);
    bump(ad, t);
  }
  /** Materialise one key; absent ⇒ NEVER (no record). */
  const read = (k: string): TriggerHistory => {
    const v = byKey.get(k);
    if (!v) return NEVER;
    return { last: new Date(v.last).toISOString(), count: v.count, hoursAgo: Math.floor((now - v.last) / 3600_000) };
  };
  return {
    forStep:     (adID, stepKey) => read(`${adID.toLowerCase()}|${stepAction(stepKey)}`),
    forAction:   (adID, action)  => read(`${adID.toLowerCase()}|${action}`),
    forMerchant: (adID)          => read(adID.toLowerCase()),
    sentSince:   (adID, stepKey, sinceMs) => (times.get(`${adID.toLowerCase()}|${stepAction(stepKey)}`) ?? []).filter(t => t >= sinceMs).length,
    // "" when the ledger is empty (since stayed Infinity).
    since: Number.isFinite(since) ? new Date(since).toISOString() : "",
    size:  ledger.length,
  };
}

/**
 * "3d 4h ago" / "42m ago" / "" — how long since a submission. "" for an unparseable ISO.
 * Same output as the private `ago()` in retrigger-policy.ts (kept separate there so that
 * module has no imports).
 */
export function agoLabel(iso: string, now = Date.now()): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  const mins = Math.max(0, Math.round((now - t) / 60000));
  if (mins < 60) return `${mins}m ago`;
  const h = Math.floor(mins / 60), m = mins % 60;
  if (h < 24) return `${h}h ${m}m ago`;
  return `${Math.floor(h / 24)}d ${h % 24}h ago`;
}

/**
 * "YYYY-MM-DD" in the hub machine's LOCAL time zone — the calendar day the per-day run cap
 * is counted against (not UTC, so "today" matches the operator's day).
 */
export function dateKeyOf(d = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** The per-run throttle guard handed to a write path. See createRunGuard. */
export interface RunGuard {
  runId: string;
  config: ReturnType<typeof guardConfig>;
  /** True if this issue kind is subject to the throttle guard. */
  isGuarded(kind: string): boolean;
  /** Gate a real write run against the per-day run cap. Dry-runs are always allowed. */
  precheckDay(dryRun: boolean): { allowed: boolean; reason: string; priorToday: number };
  /** First time this advertiser has EVER been submitted (any action) → "new". */
  isNew(adID: string): boolean;
  /** Cooldown state for one advertiser+action. */
  cooldown(adID: string, action: string): { blocked: boolean; minsAgo: number };
  /** Advertiser submissions in the last rolling hour (ledger, incl. this run). */
  hourlyUsed(): number;
  /** `hourlyCap − hourlyUsed`, floored at 0. */
  hourlyRemaining(): number;
  /** Unguarded writes (onboarding steps / webhooks) in the last hour — reported, not capped. */
  hourlyUnguarded(): number;
  /** Record a real submission (appends to in-memory + on-disk ledger). */
  record(adID: string, action: string): void;
  /** History for one advertiser+action across ALL past runs — "when did I last fire this?" */
  lastTriggered(adID: string, action: string): TriggerHistory;
  /** Persist a run-summary row to the run log. */
  recordRun(entry: Omit<RunEntry, "runId" | "tool" | "ts" | "dateKey">): RunEntry;
}

/**
 * Create a run-scoped guard. Loads the ledger once into memory; `record()` appends
 * to both memory and disk so cooldown / hourly checks reflect writes made earlier
 * in the same run.
 *
 * @param tool the calling tool's name; scopes the per-day run cap and is stamped on every
 *             ledger / run row.
 * Concurrency note: the ledger is loaded once and rewritten whole on each `record()`, so two
 * guards alive at the same time (two tools writing in parallel) would overwrite each other's
 * entries — last writer wins.
 */
export function createRunGuard(tool: string, ctxOf: (adID: string) => LedgerCtx = () => ({})): RunGuard {
  const config  = guardConfig();
  const ledger  = loadLedger();
  const runId   = `${tool}-${Date.now()}`;
  // The run's calendar day is fixed at creation; a run crossing midnight stays on its start day.
  const nowKey  = dateKeyOf();
  // Every advertiser ever submitted (any action) — drives isNew() / the "New Only" export.
  const everSub = new Set(ledger.map(e => e.adID.toLowerCase()));

  return {
    runId,
    config,

    isGuarded(kind) { return config.guardedKinds.has(String(kind).toLowerCase()); },

    precheckDay(dryRun) {
      // Dry runs never write, so they never consume (or are limited by) the daily cap.
      if (dryRun) return { allowed: true, reason: "", priorToday: 0 };
      // Count today's real runs of THIS tool that actually wrote something.
      const priorToday = loadRuns().filter(
        r => r.tool === tool && !r.dryRun && r.dateKey === nowKey && r.submitted > 0,
      ).length;
      if (priorToday >= config.maxRunsPerDay) {
        return {
          allowed: false, priorToday,
          reason: `Daily limit reached — ${priorToday} write-run(s) already today for "${tool}" `
                + `(max ${config.maxRunsPerDay}/day). Shopify throttle guard — audit/dry-run only until tomorrow `
                + `(override with RETRIGGER_MAX_RUNS_PER_DAY).`,
        };
      }
      return { allowed: true, reason: "", priorToday };
    },

    isNew(adID) { return !everSub.has(adID.toLowerCase()); },

    // Uses the brandvoice/safety `cooldownHours` (2h). The 6h `stepCooldownHours` is not
    // applied here — callers that want it read `config.stepCooldownHours` themselves.
    cooldown(adID, action) {
      const key = adID.toLowerCase();
      let latest = 0;
      for (const e of ledger) {
        if (e.adID.toLowerCase() === key && e.action === action) {
          const t = Date.parse(e.ts);
          if (t > latest) latest = t;
        }
      }
      // No prior submission (or only unparseable timestamps — NaN > 0 is false): not blocked.
      if (!latest) return { blocked: false, minsAgo: Infinity };
      const minsAgo = (Date.now() - latest) / 60000;
      return { blocked: minsAgo < config.cooldownHours * 60, minsAgo };
    },

    // Only guarded writes count against the cap. Onboarding-step and webhook writes are now
    // recorded too (they were invisible before 2026-08-21), and counting them here would
    // silently tighten a throttle budget that has been tuned against brandvoice/safety
    // traffic alone — so they are reported separately instead of changing the arithmetic.
    hourlyUsed() {
      const cutoff = Date.now() - 3600_000;
      return ledger.filter(e => isQuota(e) && Date.parse(e.ts) >= cutoff).length;
    },
    hourlyUnguarded() {
      const cutoff = Date.now() - 3600_000;
      return ledger.filter(e => !isQuota(e) && Date.parse(e.ts) >= cutoff).length;
    },
    hourlyRemaining() { return Math.max(0, config.hourlyCap - this.hourlyUsed()); },

    record(adID, action) {
      // The kind is the part before ":" — `onboarding:ProductIngestion` is an onboarding
      // write. Guarded-ness is derived, never passed in, so a caller cannot mislabel a
      // throttled write as free.
      const kind = String(action).split(":")[0].toLowerCase();
      // State / dataset: whatever the sender knows, blank ones left out (UNKNOWN is absence, never "").
      let c: LedgerCtx = {};
      try { c = ctxOf(adID) ?? {}; } catch { c = {}; }   // a context read never stops the record
      const entry: LedgerEntry = { adID, action, ts: new Date().toISOString(), runId, tool, guarded: config.guardedKinds.has(kind), ...(OPERATOR ? { by: OPERATOR } : {}),
        ...(c.state ? { state: c.state } : {}), ...(c.dataset ? { dataset: c.dataset } : {}) };
      ledger.push(entry);
      everSub.add(adID.toLowerCase());
      // Re-read the file and append (2026-12-29, live): several guards run at once (the step chain checks 4 merchants in
      // parallel, each with its own guard); writing THIS guard's start-of-run copy erased the others' entries, so a send
      // read as never sent and went out again (gheisar-com: All Advertiser Configs ×4, Product Ingestion ×4 in 15 min).
      // The file and this guard's own copy are MERGED (never one replacing the other): a file caught mid-write reads [] and
      // must not wipe the ledger, and this guard's entries are never dropped. Read + write are synchronous in this process.
      // Another PROCESS (a second hub, a test worker) can read-merge-write at the same moment and drop this entry: read back,
      // write again while it is missing (2026-12-30, the ledger-state test lost one entry under parallel workers).
      const k = (e: LedgerEntry) => `${e.adID}|${e.action}|${e.ts}|${e.runId}`;
      for (let i = 0; i < 3; i++) {
        writeJsonArr(LEDGER_FILE, mergeLedger(loadLedger(), ledger));
        if (loadLedger().some(e => k(e) === k(entry))) break;
      }
    },

    // Same answer as retriggerHistory().forAction, but over the live in-run ledger.
    // Unlike retriggerHistory it counts an entry with an unparseable ts (count++ but `last`
    // stays 0), so such an entry would report last = 1970-01-01.
    lastTriggered(adID, action) {
      const key = adID.toLowerCase();
      let last = 0, count = 0;
      for (const e of ledger) {
        if (e.adID.toLowerCase() !== key || e.action !== action) continue;
        count++;
        const t = Date.parse(e.ts);
        if (t > last) last = t;
      }
      if (!count) return { last: "", count: 0, hoursAgo: null };
      return { last: new Date(last).toISOString(), count, hoursAgo: Math.floor((Date.now() - last) / 3600_000) };
    },

    // Re-reads hub-runs.json before appending, so runs from other tools are not lost.
    recordRun(entry) {
      const full: RunEntry = { runId, tool, ts: new Date().toISOString(), dateKey: nowKey, ...entry, ...(OPERATOR ? { by: OPERATOR } : {}) };
      const runs = loadRuns();
      runs.push(full);
      writeJsonArr(RUNS_FILE, runs);
      return full;
    },
  };
}
