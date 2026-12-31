/**
 * tests/pending-rules.spec.ts — 2026-12-16 (ops, Pending Analysis flow). Pending comes after an uninstall and a
 * reinstall, not after an ATS review, and its job is to PRE-TRIGGER steps that help onboarding later.
 *   1. Safety Check: Unsafe (no ATS override) ⇒ move to Blocked on Safety; nothing is sent to the merchant
 *      (no walk, readiness, Merchant Fixer or guardrail send).
 *   2. Webhooks "N Missing" ⇒ Register Webhooks is the FIRST step, on a review card, with no ≥12 store stop.
 *   3. Only "Advertiser eligibility check: InProgress" left (Unsafe and missing webhooks clear first) ⇒
 *      Waitlisted. A step already triggered does not hold the move; one never triggered does.
 */
import { test, expect } from "@playwright/test";
import { buildFixQueue, categorize, missingStepRows, pendingWorklistAoa, pendingEnrichSentToMove, pendingEnrichConfigGap, LIVE_DATASETS, REAL_UNSAFE_REVIEW, type ParsedResult } from "../tools/modules/mcp-validation";
import { unsafeHold, stepRetriggerDecision, isPendingState, isUnsafeReviewState } from "../tools/modules/retrigger-policy";
import { realUnsafeTodo, skipLiveDue } from "../tools/modules/fix-manual-rules";
import { waitlistDecision, onlyEligibilityLeft, WAITLIST_SOURCE } from "../tools/modules/fix-waitlist";
import { nextWalkStep } from "../tools/modules/retrigger-plan";
import { stepCandidates, retriggerHistory } from "../tools/modules/retrigger-guard";
import type { PiRow } from "../tools/modules/portal-inspect";

type Row = Record<string, string>;
const ds = LIVE_DATASETS.pending_all;
const row = (o: Partial<Row> & { AdID: string }): Row => ({
  Status: "Pending Analysis", Experience: "MCP", Platform: "Shopify", ReadinessRead: "Yes",
  CosmosMetadata: JSON.stringify({ isEligible: "Eligible", status: "Onboarded" }), SafetyCheckStatus: "Safe",
  EnrichmentStage2Status: "Completed", IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True", IsJSEnabled: "True", ...o,
});
// The live Pending run: retrigger-only, so the safety gate does not take Unsafe rows out of scope.
const parse = (rows: Row[], extraStates: string[] = []): ParsedResult => categorize(rows, {
  sheetName: "Index", sheetNames: ["Index"], reupload: false, population: ds.population, datasetLabel: ds.label,
  retriggerStates: [...(ds.statuses ?? []), ...extraStates], workbook: ds.workbook,
});
const pi = (adID: string, o: Partial<PiRow> = {}): PiRow => ({
  adID, verdict: "pass", statusLabel: "", errorDetails: "", failedSteps: [], skippedSteps: [],
  missingRequired: [], allSteps: [], readinessEnrichmentStatus: "Completed", discussionRead: true,
  manualTriggers: [], webhookVerdict: "registered", ...o,
} as unknown as PiRow);
const elig = (status = "InProgress") => ({ stepName: "Advertiser eligibility check", status, errorMessage: "" });
const green = { read: true, safety: "Safe", enrichment: "Completed", brandVoice: "True", clientConfig: "True", webhookVerdict: "registered" };
const UNSAFE = "sample-store.example";
// A reinstalled merchant: Cosmos no longer says Onboarded.
const unsafeRow = (o: Partial<Row> = {}) => row({ AdID: UNSAFE, SafetyCheckStatus: "Unsafe",
  CosmosMetadata: JSON.stringify({ isEligible: "Eligible", status: "Pending" }), ...o });

// ── 1. Safety Check: Unsafe ──

test("Pending + Unsafe with no ATS override ⇒ Blocked on Safety, whatever the JS flag", () => {
  for (const st of ["Pending Analysis", "Pending", " pending analysis "]) {
    expect(isPendingState(st)).toBe(true);
    for (const js of ["", "true", "false"]) expect(realUnsafeTodo(st, js), `${st}/${js}`).toBe("move_bos");
  }
  expect(isPendingState("Pending Review")).toBe(false);
});

test("guardrail: Unsafe is never sent in Pending or the four review states; Safe and other states are not held", () => {
  expect(unsafeHold("Pending Analysis", "Unsafe")?.code).toBe("pending_unsafe");
  for (const st of ["Processing", "Merchant Testing", "Waitlisted", "Bug Fixing"]) {
    expect(isUnsafeReviewState(st), st).toBe(true);
    expect(unsafeHold(st, "Unsafe")?.code, st).toBe("unsafe_hold");
    expect(unsafeHold(st, "Unsafe")?.why, st).toMatch(/waits for your review/);
  }
  expect(unsafeHold("Pending Analysis", "Safe")).toBeNull();
  expect(unsafeHold("Pending Analysis", undefined)).toBeNull();
  expect(unsafeHold("Shipped", "Unsafe")).toBeNull();
  const base = { stepKey: "ProductIngestion", kind: "missing" as const, history: { count: 0 } as any, now: Date.parse("2026-12-16T12:00:00Z") };
  expect(stepRetriggerDecision({ ...base, state: "Pending Analysis", safety: "Unsafe" }).code).toBe("pending_unsafe");
  expect(stepRetriggerDecision({ ...base, state: "Processing", safety: "Unsafe" }).code).toBe("unsafe_hold");
  expect(stepRetriggerDecision({ ...base, state: "Pending Analysis", safety: "Safe" }).code).not.toMatch(/unsafe/);
});

test("queue: a Pending Unsafe merchant gets ONE Blocked on Safety move and nothing sent; Safe neighbours are untouched", () => {
  const P = parse([
    unsafeRow(),
    row({ AdID: "sample-store.example" }),
  ]);
  expect(P.inScopeAdIds).toContain(UNSAFE);
  const gaps = { missingRequired: ["ProductIngestion"], webhookVerdict: "missing", webhookDetail: "12 missing: orders/create" } as Partial<PiRow>;
  const q = buildFixQueue(P, [pi(UNSAFE, { ...gaps, allSteps: [elig()] } as Partial<PiRow>), pi("sample-store.example", gaps)]);
  const mine = q.move.filter(m => m.adID === UNSAFE);
  expect(mine.map(m => m.target)).toEqual(["Blocked on Safety"]);
  expect(q.walk.filter(w => w.adID === UNSAFE)).toEqual([]);
  for (const k of ["preOnboarding", "retest", "manual", "notices", "afterRetry", "testTriggerWaiting"] as const) {
    const list = (q as any)[k];
    if (Array.isArray(list)) expect(list.filter((x: any) => x.adID === UNSAFE), k).toEqual([]);
  }
  expect(q.walk.some(w => w.adID === "sample-store.example")).toBe(true);
  expect(q.move.filter(m => m.adID === "sample-store.example" && m.target === "Blocked on Safety")).toEqual([]);
});

test("NEG queue: Pending + Unsafe WITH an ATS override is not moved", () => {
  const P = parse([row({ AdID: UNSAFE, SafetyCheckStatus: "Unsafe",
    CosmosMetadata: JSON.stringify({ isEligible: "Eligible", status: "Onboarded", safetyOverride: { by: "ats", at: "2026-12-10" } }) })]);
  const q = buildFixQueue(P, [pi(UNSAFE)]);
  expect(q.move.filter(m => m.adID === UNSAFE && m.target === "Blocked on Safety")).toEqual([]);
});

test("sheets: the Pending Worklist says BLOCKED ON SAFETY, and the missing-step row is not auto-eligible", () => {
  const raw = unsafeRow();
  const P = parse([raw]);
  const PI = [pi(UNSAFE, { missingRequired: ["ProductIngestion"] } as Partial<PiRow>)];
  const ms = missingStepRows(P, PI, retriggerHistory(), 6);
  expect(ms.length).toBeGreaterThan(0);
  for (const m of ms) { expect(m.autoEligible).toBe(false); expect(m.guardCode).toBe("pending_unsafe"); }
  const { aoa } = pendingWorklistAoa(P, PI, ms, new Map([[UNSAFE, raw]]));
  const line = aoa.find(r => r.includes(UNSAFE));
  expect(line).toBeDefined();
  expect(line!.join(" | ")).toMatch(/BLOCKED ON SAFETY/);
});

test("Pending + Unsafe with Cosmos still Onboarded (left from before the reinstall) ⇒ Blocked on Safety, nothing sent", () => {
  const P = parse([unsafeRow({ CosmosMetadata: JSON.stringify({ isEligible: "Eligible", status: "Onboarded" }) })]);
  const q = buildFixQueue(P, [pi(UNSAFE, { missingRequired: ["ProductIngestion"], allSteps: [elig()], webhookVerdict: "missing",
    webhookDetail: "12 missing: orders/create" } as Partial<PiRow>)]);
  const mine = q.move.filter(m => m.adID === UNSAFE);
  expect(mine.map(m => m.target)).toEqual(["Blocked on Safety"]);
  expect(mine[0].reason).toMatch(/full re-onboarding/);
  expect(q.walk.filter(w => w.adID === UNSAFE)).toEqual([]);
});

test("Unsafe in Processing / Waitlisted ⇒ a Blocked on Safety move for review (unticked), nothing sent", () => {
  const ids = { Processing: "sample-store.example", Waitlisted: "sample-store.example" } as const;
  const P = parse(Object.entries(ids).map(([st, id]) => unsafeRow({ AdID: id, Status: st })), ["Processing", "Waitlisted"]);
  const q = buildFixQueue(P, Object.values(ids).map(id => pi(id, { missingRequired: ["ProductIngestion"] } as Partial<PiRow>)));
  for (const [st, id] of Object.entries(ids)) {
    expect(realUnsafeTodo(st, "true"), st).toBe("review_move_bos");
    const mine = q.move.filter(m => m.adID === id);
    expect(mine.map(m => m.target), st).toEqual(["Blocked on Safety"]);
    expect(mine[0].source, st).toBe(REAL_UNSAFE_REVIEW);
    expect(mine[0].confirm, st).toBe(true);
    expect(q.walk.filter(w => w.adID === id), st).toEqual([]);
  }
});

test("NEG: Processing + Unsafe WITH an ATS override ⇒ no move, not held", () => {
  const P = parse([row({ AdID: "sample-store.example", Status: "Processing", SafetyCheckStatus: "Unsafe",
    CosmosMetadata: JSON.stringify({ isEligible: "Eligible", status: "Onboarded", safetyOverride: { by: "ats", at: "2026-12-10" } }) })], ["Processing"]);
  const q = buildFixQueue(P, [pi("sample-store.example")]);
  expect(q.move.filter(m => m.adID === "sample-store.example" && m.target === "Blocked on Safety")).toEqual([]);
});

// ── 2. Webhooks N Missing ──

test("walk: Pending with 12 or 14 missing topics ⇒ Register Webhooks first, ahead of earlier gaps, no store stop", () => {
  for (const topics of [12, 14]) {
    const p = nextWalkStep({ read: true, gaps: stepCandidates(["ProductIngestion"], []), state: "Pending Analysis",
      webhookMissingTopics: topics, history: () => "never", milvusFiredToday: 0 });
    expect(p.stop, String(topics)).toBeUndefined();
    expect(p.next).toMatchObject({ action: "register_webhooks" });
  }
});

test("NEG walk: Processing with 12+ topics still stops at the store check", () => {
  const p = nextWalkStep({ read: true, gaps: [], state: "Processing", webhookMissingTopics: 14, history: () => "never", milvusFiredToday: 0 });
  expect(p.stop?.code).toBe("webhooks_store_suspect");
});

test("queue: a Pending 12-missing row is offered Register Webhooks as a review card (no store check needed)", () => {
  const P = parse([row({ AdID: "sample-store.example" })]);
  const q = buildFixQueue(P, [pi("sample-store.example", { missingRequired: ["ProductIngestion"], webhookVerdict: "missing",
    webhookDetail: "12 missing: orders/create, products/update" } as Partial<PiRow>)]);
  const w = q.walk.find(x => x.adID === "sample-store.example")!;
  expect(w.stop).toBeUndefined();
  expect(w.afterLead ?? w.next).toMatchObject({ action: "register_webhooks", approval: "batch" });   // sent only after a person approves the card
});

// ── 3. Waitlisted ──

test("waitlist: only eligibility InProgress left ⇒ move; an untriggered missing step or a failed step holds it", () => {
  const r = (o: object = {}) => ({ verdict: "pass", allSteps: [elig()], missingRequired: [] as string[], ...o });
  expect(waitlistDecision("Pending Analysis", r(), green)).toMatchObject({ move: true, source: WAITLIST_SOURCE });
  const miss = r({ missingRequired: ["ProductIngestion"] });
  expect(waitlistDecision("Pending Analysis", miss, green).move).toBe(false);
  expect(waitlistDecision("Pending Analysis", miss, green).why).toMatch(/ProductIngestion MISSING, not triggered yet/);
  // Already triggered (Pending pre-triggers; it does not wait for the result) ⇒ does not hold the move.
  expect(waitlistDecision("Pending Analysis", miss, green, undefined, s => s === "ProductIngestion").move).toBe(true);
  // A fleet-wide missing step is a stale expectation, not this merchant's gap.
  expect(waitlistDecision("Pending Analysis", miss, green, new Set(["ProductIngestion"])).move).toBe(true);
  const failed = r({ failedSteps: [{ stepName: "BrandVoiceGeneration", status: "Failed", errorMessage: "x" }] });
  expect(waitlistDecision("Pending Analysis", failed, green).why).toMatch(/BrandVoiceGeneration FAILED/);
  expect(onlyEligibilityLeft({ verdict: "pass", allSteps: [elig()] } as any).ok).toBe(false);   // not read ⇒ UNKNOWN
  // The eligibility check itself showing as failed/missing is not "other open work".
  expect(onlyEligibilityLeft(r({ missingRequired: ["AdvertiserEligibilityCheck"],
    failedSteps: [{ stepName: "Advertiser eligibility check", status: "Failed", errorMessage: "InProgress" }] }) as any).ok).toBe(true);
});

test("waitlist: Enrichment need not be Completed, only triggered once; never triggered holds the move", () => {
  const r = { verdict: "pass", allSteps: [elig()], missingRequired: [] as string[] };
  for (const enr of ["NotStarted", "InProgress", "Failed"]) {
    const no = waitlistDecision("Pending Analysis", r, { ...green, enrichment: enr });
    expect(no.move, enr).toBe(false);
    expect(no.why, enr).toMatch(/trigger Enrichment once first/);
    const yes = waitlistDecision("Pending Analysis", r, { ...green, enrichment: enr }, undefined, undefined, true);
    expect(yes.move, enr).toBe(true);
    expect(yes.why, enr).toMatch(/checked later in Waitlisted/);
  }
  expect(waitlistDecision("Pending Analysis", r, green).move).toBe(true);   // Completed needs no trigger
});

test("skip-live: Pending with a not_live Enrichment skip ⇒ the skip-live send is due (not by design)", () => {
  const notLive = { adID: "s1", enrichSkips: [{ reason: "not_live", ts: "2026-12-10T00:00:00Z" }], enrichSkipReason: "not_live" } as any;
  for (const st of ["Pending Analysis", "Pending"]) expect(skipLiveDue(notLive, st), st).not.toBeNull();
  expect(skipLiveDue(notLive, "Processing")).toBeNull();
});

test("NEG waitlist: Unsafe or webhooks missing never go to Waitlisted (they clear first)", () => {
  const r = { verdict: "pass", allSteps: [elig()], missingRequired: [] };
  expect(waitlistDecision("Pending Analysis", r, { ...green, safety: "Unsafe" }).move).toBe(false);
  expect(waitlistDecision("Pending Analysis", r, { ...green, webhookVerdict: "missing" }).move).toBe(false);
  const P = parse([unsafeRow(), row({ AdID: "sample-store.example" })]);
  const q = buildFixQueue(P, [pi(UNSAFE, { allSteps: [elig()] } as Partial<PiRow>),
    pi("sample-store.example", { allSteps: [elig()], webhookVerdict: "missing", webhookDetail: "12 missing: orders/create" } as Partial<PiRow>)]);
  expect(q.move.filter(m => m.target === "Waitlisted")).toEqual([]);
});

test("queue: a step already triggered on record does not hold the Waitlisted move; an untriggered one does", () => {
  const P = parse([row({ AdID: "sample-store.example" }), row({ AdID: "sample-store.example" })]);
  const at = "2026-12-16T09:00:00Z";
  const q = buildFixQueue(P, [
    pi("sample-store.example", { allSteps: [elig()], missingRequired: ["ProductIngestion"],
      manualTriggers: [{ step: "ProductIngestion", at, text: "", user: "" }] } as unknown as Partial<PiRow>),
    pi("sample-store.example", { allSteps: [elig()], missingRequired: ["ProductIngestion"] } as Partial<PiRow>),
  ], new Date("2026-12-16T12:00:00Z"));
  const w = q.move.filter(m => m.target === "Waitlisted").map(m => m.adID);
  expect(w).toEqual(["sample-store.example"]);
});

test("ATS: only Unsafe never cleared by ATS review goes to Blocked on Safety; an override, or a stale Onboarded outside Pending, does not", () => {
  const ats = JSON.stringify({ isEligible: "Eligible", status: "Pending", safetyOverride: { by: "ats", at: "2026-12-10" } });
  const P = parse([
    unsafeRow({ AdID: "sample-store.example", CosmosMetadata: ats }),
    unsafeRow({ AdID: "sample-store.example", Status: "Waitlisted", CosmosMetadata: ats }),
    unsafeRow({ AdID: "sample-store.example", Status: "Processing", CosmosMetadata: JSON.stringify({ isEligible: "Eligible", status: "Onboarded" }) }),
  ], ["Processing", "Waitlisted"]);
  const q = buildFixQueue(P, ["p-ats", "w-ats", "proc-onb"].map(a => pi(`${a}.myshopify.com`)));
  expect(q.move.filter(m => m.target === "Blocked on Safety")).toEqual([]);
});

// ── 4. Only AdvertiserEnrichmentConfig missing (ops, 2026-12-16 21:54) ──
// "In Progress / Partially Onboarded, Missing Steps (1) AdvertiserEnrichmentConfig … I want them to have an Enrichment
// trigger card and move them to Waitlisted." The config has no Retrigger Step option of its own; Enrichment makes it.

const ENR = "sample-store.example";
const enrPi = (o: Partial<PiRow> = {}) => pi(ENR, { verdict: "partial", statusLabel: "Partially Onboarded",
  allSteps: [elig()], missingRequired: ["AdvertiserEnrichmentConfig"], ...o } as Partial<PiRow>);

test("queue: Pending with only AdvertiserEnrichmentConfig missing ⇒ an Enrichment card (not a by-design stop)", () => {
  const P = parse([row({ AdID: ENR, EnrichmentStage2Status: "NotStarted" })]);
  const q = buildFixQueue(P, [enrPi()], new Date("2026-12-16T12:00:00Z"));
  const w = q.walk.find(x => x.adID === ENR)!;
  expect(w.stop).toBeUndefined();
  expect(w.next).toMatchObject({ action: "retrigger_step" });
  expect(String((w.afterLead ?? w.next)?.key)).toMatch(/enrich/i);
  expect(q.move.filter(m => m.target === "Waitlisted").map(m => m.adID)).toEqual([]);   // not before the trigger
});

test("queue: once Enrichment was triggered, the same merchant is not a person's card and goes on the Waitlisted move", () => {
  const P = parse([row({ AdID: ENR, EnrichmentStage2Status: "NotStarted" })]);
  const q = buildFixQueue(P, [enrPi({ manualTriggers: [{ step: "Enrichment", at: "2026-12-16T09:00:00Z", text: "", user: "" }] } as unknown as Partial<PiRow>)],
    new Date("2026-12-16T12:00:00Z"));
  const w = q.walk.find(x => x.adID === ENR);
  expect(w?.next).toBeUndefined();
  expect(w?.stop?.code ?? "done").toBe("done");
  expect(q.move.filter(m => m.target === "Waitlisted").map(m => m.adID)).toEqual([ENR]);
});

test("NEG queue: Processing with only AdvertiserEnrichmentConfig missing keeps the by-design stop (no card)", () => {
  const P = parse([row({ AdID: ENR, Status: "Processing" })], ["Processing"]);
  const q = buildFixQueue(P, [enrPi()], new Date("2026-12-16T12:00:00Z"));
  const w = q.walk.find(x => x.adID === ENR);
  expect(w?.next).toBeUndefined();
});

test("walk: Pending with Enrichment already triggered ⇒ done (not tried once for a person); Processing unchanged", () => {
  const gaps = stepCandidates(["Enrichment"], []);
  for (const h of ["triggered", "recent", "repeated"] as const) {
    const p = nextWalkStep({ read: true, gaps, state: "Pending Analysis", webhookMissingTopics: 0, history: () => h, milvusFiredToday: 0 });
    expect(p.next, h).toBeUndefined();
    expect(p.stop?.code, h).toBe("done");
  }
  const first = nextWalkStep({ read: true, gaps, state: "Pending Analysis", webhookMissingTopics: 0, history: () => "never", milvusFiredToday: 0 });
  expect(first.next).toMatchObject({ action: "retrigger_step" });
});

test("move cue: only a SENT Enrichment on Pending Analysis moves; other steps, outcomes and states do not", () => {
  const sent = { outcome: "sent", action: "retrigger_step", key: "EnrichmentPipeline" };
  expect(pendingEnrichSentToMove(sent, "Pending Analysis")).toBe(true);
  expect(pendingEnrichSentToMove({ ...sent, outcome: "failed" }, "Pending Analysis")).toBe(false);
  expect(pendingEnrichSentToMove({ ...sent, key: "ProductIngestion" }, "Pending Analysis")).toBe(false);
  expect(pendingEnrichSentToMove(sent, "Processing")).toBe(false);
  // The Pending card sends Enrichment through the skip-live form — the same move follows (2026-12-17).
  expect(pendingEnrichSentToMove({ outcome: "sent", action: "enrich_skip_live", key: "Enrichment" }, "Pending Analysis")).toBe(true);
  expect(pendingEnrichConfigGap(["AdvertiserEnrichmentConfig"])).toBe(true);
  expect(pendingEnrichConfigGap(["ProductIngestion"])).toBe(false);
  expect(pendingEnrichConfigGap(undefined)).toBe(false);
});
