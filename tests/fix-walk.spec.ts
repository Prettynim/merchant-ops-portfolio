/**
 * tests/fix-walk.spec.ts — PR C: SEND the approved walk steps, VERIFY by re-reading.
 * A fake portal is injected (FireDeps), so the order of checks is pinned without a browser.
 */
import { test, expect } from "@playwright/test";
import { fireWalk, verifyFired, RETRIGGER_STEP_API, WEBHOOKS_API, FIRE_BATCH_MAX, VERIFY_AFTER_SEC, VERIFY_FIRST_SEC, nextVerifyInSec, isFinalVerify, type FireDeps, type FireRow } from "../tools/modules/fix-walk";
import { nextWalkStep, walkFireGate, verifyWalkFire, guardKeyFor, type WalkPlan } from "../tools/modules/retrigger-plan";
import { STEP_KEYS, stepCandidates } from "../tools/modules/retrigger-guard";
import type { PiRow } from "../tools/modules/product-index";

/** A summary payload whose onboarding step table lists `missing` as MISSING (rollup). */
const payload = (missing: string[]) => ({
  onboardingSummary: { steps: {} },
  onboardingOverallStatus: { isCompletedSuccessfully: missing.length === 0, failedSteps: [], missingSteps: missing },
});
const plan = (missing: string[], o: { milvusFired?: number } = {}): WalkPlan => nextWalkStep({
  read: true, gaps: stepCandidates(missing, []), state: "Shipped", webhookMissingTopics: 0,
  history: () => "never", milvusFiredToday: o.milvusFired ?? 0,
});

function fakeDeps(summaries: Record<string, unknown[]>, o: Partial<FireDeps> = {}) {
  const posts: { url: string; body: any }[] = [];
  const recorded: string[] = [];
  const rows = new Map<string, PiRow>();
  for (const ad of Object.keys(summaries)) rows.set(ad, { adID: ad, verdict: "failed", manualTriggers: [] } as unknown as PiRow);
  const deps: FireDeps = {
    readSummary: async ad => (summaries[ad] ?? []).shift() ?? null,
    post: async (url, body) => { posts.push({ url, body }); return { ok: true, status: 200, json: {} }; },
    rowFor: ad => rows.get(ad),
    planFor: r => Array.isArray(r.missingRequired)
      ? plan(r.missingRequired)
      : nextWalkStep({ read: false, gaps: [], state: "Shipped", history: () => "never", milvusFiredToday: 0 }),
    inPriority: () => ({ ok: true, label: "P1" }),
    guardFor: () => null,
    milvusFiredToday: () => 0,
    record: (ad, a) => recorded.push(`${ad}|${a}`),
    log: () => {}, sleep: async () => {},
    ...o,
  };
  return { deps, posts, recorded };
}

test("gate: the walk must still pick the SAME step on the fresh read", () => {
  const approved = { adID: "a", key: "ProductIngestion", action: "retrigger_step" as const };
  const base = { approved, inPriority: true, bandLabel: "P1", milvusApproved: false, milvusUsed: 0, guard: null };
  expect(walkFireGate({ ...base, fresh: plan(["ProductIngestion"]) }).allow).toBe(true);
  expect(walkFireGate({ ...base, fresh: plan(["CollectionIngestion"]) })).toMatchObject({ allow: false, code: "plan_changed" });
  expect(walkFireGate({ ...base, fresh: plan([]) })).toMatchObject({ allow: false, code: "stopped_now" });
  expect(walkFireGate({ ...base, fresh: plan(["ProductIngestion"]), inPriority: false })).toMatchObject({ code: "out_of_priority" });
  expect(walkFireGate({ ...base, fresh: plan(["ProductIngestion"]), guard: { allow: false, code: "already_triggered", reason: "x" } }))
    .toMatchObject({ code: "guardrail" });
  expect(walkFireGate({ ...base, approved: { ...approved, key: "Made Up" }, fresh: plan(["ProductIngestion"]) })).toMatchObject({ code: "not_tool_key" });
});

test("gate: VectorIndex needs its own approval and the daily cap", () => {
  const approved = { adID: "a", key: "MilvusProductIndexCreation", action: "retrigger_step" as const };
  const base = { approved, inPriority: true, bandLabel: "P1", guard: null, fresh: plan(["MilvusProductIndexCreation"]) };
  expect(walkFireGate({ ...base, milvusApproved: false, milvusUsed: 0 })).toMatchObject({ code: "milvus_not_approved" });
  expect(walkFireGate({ ...base, milvusApproved: true, milvusUsed: 50 })).toMatchObject({ code: "milvus_cap" });
  expect(walkFireGate({ ...base, milvusApproved: true, milvusUsed: 49 }).allow).toBe(true);
});

test("guard alias: tool-page config keys map onto the Onboarding tab's; keys with no alias are walk-only", () => {
  expect(guardKeyFor("ClientConfig", STEP_KEYS)).toBe("AdvertiserClientConfig");
  expect(guardKeyFor("ProductIngestion", STEP_KEYS)).toBe("ProductIngestion");
  expect(guardKeyFor("CosmosDBOnboarding", STEP_KEYS)).toBe("");
  expect(guardKeyFor("MilvusCollectionIndexCreation", STEP_KEYS)).toBe("");
});

test("fire: re-reads first, sends only what still leads, records the ledger", async () => {
  const { deps, posts, recorded } = fakeDeps({
    "a": [payload(["ProductIngestion", "CollectionIngestion"])],
    "b": [payload(["CollectionIngestion"])],          // approved ProductIngestion, but it is done now
    "c": [],                                          // summary unreadable
  });
  const rows = await fireWalk([
    { adID: "a", key: "ProductIngestion", action: "retrigger_step" },
    { adID: "b", key: "ProductIngestion", action: "retrigger_step" },
    { adID: "c", key: "ProductIngestion", action: "retrigger_step" },
  ], new Set(), deps);
  expect(rows.map(r => r.outcome)).toEqual(["sent", "refused", "unread"]);
  expect(rows[1].why).toMatch(/plan_changed/);
  expect(posts).toEqual([{ url: RETRIGGER_STEP_API, body: { advertiserId: "a", stepKey: "ProductIngestion" } }]);
  expect(recorded).toEqual(["a|onboarding:ProductIngestion"]);
});

test("fire: a 429 stops the batch — the rest is skipped, never sent", async () => {
  const { deps, posts } = fakeDeps({ a: [payload(["ProductIngestion"])], b: [payload(["ProductIngestion"])] },
    { post: async () => ({ ok: false, status: 429, json: { error: "Daily skip-live-check limit reached" } }) });
  const rows = await fireWalk([
    { adID: "a", key: "ProductIngestion", action: "retrigger_step" },
    { adID: "b", key: "ProductIngestion", action: "retrigger_step" },
  ], new Set(), deps);
  expect(rows.map(r => r.outcome)).toEqual(["throttled", "skipped"]);
  expect(posts.length).toBe(0);   // the fake 429 post records nothing; b never reached post
});

test("verify: cleared reveals the next step; still missing; unread is UNKNOWN", async () => {
  const { deps } = fakeDeps({
    a: [payload(["ProductIngestion", "CollectionIngestion"]), payload(["CollectionIngestion"])],
    b: [payload(["ProductIngestion"]), payload(["ProductIngestion"])],
    c: [payload(["ProductIngestion"])],             // second read fails
  });
  const rows = await fireWalk(["a", "b", "c"].map(adID => ({ adID, key: "ProductIngestion", action: "retrigger_step" as const })), new Set(), deps);
  await verifyFired(rows, deps);
  expect(rows.map(r => r.verify?.verdict)).toEqual(["cleared", "still_missing", "unknown"]);
  expect(rows[0].verify?.revealed).toMatch(/CollectionIngestion/);
});

test("verify: enrichment still missing is PENDING, never judged as a failure", () => {
  const p = plan(["Enrichment"]);
  expect(verifyWalkFire("Enrichment", "retrigger_step", p).verdict).toBe("pending_enrichment");
  expect(verifyWalkFire("x", "register_webhooks", plan([]), 0).verdict).toBe("cleared");
  expect(verifyWalkFire("x", "register_webhooks", plan([]), undefined).verdict).toBe("unknown");
});

// ── Coverage added 2026-12-10 (test/fix-queue-coverage) ──────────────────────────────

const PI = { adID: "a", key: "ProductIngestion", action: "retrigger_step" as const };
const gateBase = { approved: PI, inPriority: true, bandLabel: "P1", milvusApproved: false, milvusUsed: 0, guard: null };
/** A walk with webhook topics missing (and optional step gaps). */
const hookPlan = (topics: number | undefined, missing: string[] = []): WalkPlan => nextWalkStep({
  read: true, gaps: stepCandidates(missing, []), state: "Shipped", webhookMissingTopics: topics,
  history: () => "never", milvusFiredToday: 0,
});

test("gate NEG: every stop on the fresh read refuses as stopped_now — UNKNOWN included", () => {
  const unread = nextWalkStep({ read: false, gaps: [], state: "Shipped", history: () => "never", milvusFiredToday: 0 });
  const g = walkFireGate({ ...gateBase, fresh: unread });
  expect(g).toMatchObject({ allow: false, code: "stopped_now" });
  expect(g.why).toMatch(/unread/);
  const histUnknown = nextWalkStep({ read: true, gaps: stepCandidates(["ProductIngestion"], []), state: "Shipped",
    webhookMissingTopics: 0, history: () => "unknown", milvusFiredToday: 0 });
  expect(walkFireGate({ ...gateBase, fresh: histUnknown })).toMatchObject({ allow: false, code: "stopped_now" });
});

test("gate NEG: not_tool_key wins first — before the fresh walk is even consulted", () => {
  // The Onboarding tab's name is a valid guard key, but not on the tool page's dropdown.
  const g = walkFireGate({ ...gateBase, approved: { ...PI, key: "AdvertiserClientConfig" }, fresh: plan([]) });
  expect(g).toMatchObject({ allow: false, code: "not_tool_key" });
});

test("gate: register_webhooks vs the WebhookRegistration STEP are different approvals (plan_changed)", () => {
  const reg = { adID: "a", key: "WebhookRegistration", action: "register_webhooks" as const };
  expect(walkFireGate({ ...gateBase, approved: reg, fresh: hookPlan(3) }).allow).toBe(true);                 // POS
  expect(walkFireGate({ ...gateBase, approved: reg, fresh: hookPlan(3, ["WebhookRegistration"]) }))
    .toMatchObject({ allow: false, code: "plan_changed" });
  expect(walkFireGate({ ...gateBase, approved: { ...reg, action: "retrigger_step" }, fresh: hookPlan(3) }))
    .toMatchObject({ allow: false, code: "plan_changed" });
});

test("gate: FAILED VectorIndex fires only with its own approval; guard allow/null passes; milvusCap override", () => {
  const failed = nextWalkStep({ read: true, gaps: stepCandidates([], ["MilvusProductIndexCreation"]), state: "Shipped",
    webhookMissingTopics: 0, history: () => "never", milvusFiredToday: 0 });
  const mv = { ...gateBase, approved: { ...PI, key: "MilvusProductIndexCreation" }, fresh: failed };
  expect(walkFireGate(mv)).toMatchObject({ allow: false, code: "milvus_not_approved" });
  expect(walkFireGate({ ...mv, milvusApproved: true }).allow).toBe(true);
  expect(walkFireGate({ ...mv, milvusApproved: true, milvusCap: 3, milvusUsed: 3 })).toMatchObject({ code: "milvus_cap" });
  expect(walkFireGate({ ...gateBase, fresh: plan(["ProductIngestion"]), guard: { allow: true, code: "never_triggered", reason: "" } }).allow).toBe(true);
  // out_of_priority outranks the VectorIndex checks (no approval asked for a merchant nobody is working)
  expect(walkFireGate({ ...mv, inPriority: false })).toMatchObject({ code: "out_of_priority" });
});

test("fire NEG: HTTP error ⇒ failed, not ledgered, batch continues; no answer (status 0) ⇒ UNKNOWN, ledgered", async () => {
  let n = 0;
  const { deps, recorded } = fakeDeps({ a: [payload(["ProductIngestion"])], b: [payload(["ProductIngestion"])], c: [payload(["ProductIngestion"])] }, {
    post: async () => {
      n++;
      if (n === 1) return { ok: false, status: 500, json: { error: "boom" } };
      if (n === 2) throw new Error("socket hang up");
      return { ok: true, status: 200, json: {} };
    },
  });
  const rows = await fireWalk(["a", "b", "c"].map(adID => ({ ...PI, adID })), new Set(), deps);
  expect(rows.map(r => r.outcome)).toEqual(["failed", "unread", "sent"]);
  expect(rows[0].why).toMatch(/HTTP 500 — boom/);
  // No answer: the POST may have landed — never "failed"/"not sent", and recorded so it is never sent twice.
  expect(rows[1].why).toMatch(/no answer — .*socket hang up.*MAY have reached the portal/);
  expect(recorded).toEqual(["b|onboarding:ProductIngestion", "c|onboarding:ProductIngestion"]);
});

test("fire NEG: Client Config times out (2026-12-28 live, www-castleshop-ir) ⇒ UNKNOWN + ledgered, never 'failed'", async () => {
  const { deps, recorded } = fakeDeps({ a: [payload(["ClientConfig"])] }, {
    post: async () => ({ ok: false, status: 0, json: { error: "Error: timed out after 35 s" } }),
  });
  const [row] = await fireWalk([{ adID: "a", key: "ClientConfig", action: "retrigger_step" }], new Set(), deps);
  expect(row.outcome).toBe("unread");
  expect(row.why).toMatch(/timed out after 35 s — it MAY have reached the portal; recorded as triggered/);
  expect(recorded).toEqual(["a|onboarding:ClientConfig"]);
});

test("fire NEG: 429 — exactly one POST, nothing ledgered, every later item skipped (never read, never sent)", async () => {
  const posts: string[] = [];
  const reads: string[] = [];
  const { deps, recorded } = fakeDeps({ a: [payload(["ProductIngestion"])], b: [payload(["ProductIngestion"])], c: [payload(["ProductIngestion"])] }, {
    post: async (_u, body: any) => { posts.push(body.advertiserId); return { ok: false, status: 429, json: {} }; },
  });
  const read0 = deps.readSummary;
  deps.readSummary = async ad => { reads.push(ad); return read0(ad); };
  const rows = await fireWalk(["a", "b", "c"].map(adID => ({ ...PI, adID })), new Set(), deps);
  expect(rows.map(r => r.outcome)).toEqual(["throttled", "skipped", "skipped"]);
  expect(rows[2].why).toMatch(/429/);
  expect(posts).toEqual(["a"]);
  expect(reads).toEqual(["a"]);
  expect(recorded).toEqual([]);
});

test("fire NEG: over FIRE_BATCH_MAX — the overflow is reported skipped, never silently dropped, never sent", async () => {
  // Bug: items.slice(0, FIRE_BATCH_MAX) returned no row at all for item 51+, and the route does not cap.
  const ids = Array.from({ length: FIRE_BATCH_MAX + 3 }, (_, i) => `m${i}`);
  const { deps, posts } = fakeDeps(Object.fromEntries(ids.map(ad => [ad, [payload(["ProductIngestion"])]])));
  const rows = await fireWalk(ids.map(adID => ({ ...PI, adID })), new Set(), deps);
  expect(rows).toHaveLength(ids.length);
  expect(posts).toHaveLength(FIRE_BATCH_MAX);
  expect(rows.slice(FIRE_BATCH_MAX).map(r => r.outcome)).toEqual(["skipped", "skipped", "skipped"]);
  expect(rows[FIRE_BATCH_MAX].why).toMatch(/batch cap/);
  expect(posts.some(p => p.body.advertiserId === `m${FIRE_BATCH_MAX}`)).toBe(false);
});

test("fire NEG: not in the index run ⇒ refused (no read, no send); cancelled ⇒ skipped", async () => {
  const { deps, posts } = fakeDeps({ a: [payload(["ProductIngestion"])] });
  const rows = await fireWalk([{ ...PI, adID: "ghost" }], new Set(), deps);
  expect(rows[0]).toMatchObject({ outcome: "refused" });
  expect(rows[0].why).toMatch(/Not in the loaded index run/);
  const c = fakeDeps({ a: [payload(["ProductIngestion"])] }, { isCancelled: () => true });
  expect((await fireWalk([PI], new Set(), c.deps)).map(r => [r.outcome, r.why])).toEqual([["skipped", "cancelled"]]);
  expect([...posts, ...c.posts]).toEqual([]);
});

test("fire NEG: a summary answering {error} is UNREAD — nothing sent", async () => {
  const { deps, posts } = fakeDeps({ a: [{ error: "Not found" }] });
  const rows = await fireWalk([PI], new Set(), deps);
  expect(rows[0].outcome).toBe("unread");
  expect(posts).toEqual([]);
});

test("fire NEG: out of the ticked bands / guardrail refusal ⇒ refused, nothing sent", async () => {
  const a = fakeDeps({ a: [payload(["ProductIngestion"])] }, { inPriority: () => ({ ok: false, label: "P4 · Blocked" }) });
  const r1 = await fireWalk([PI], new Set(), a.deps);
  expect(r1[0].outcome).toBe("refused");
  expect(r1[0].why).toMatch(/^out_of_priority/);
  const b = fakeDeps({ a: [payload(["ProductIngestion"])] }, { guardFor: () => ({ allow: false, code: "already_triggered", reason: "ledger" }) });
  const r2 = await fireWalk([PI], new Set(), b.deps);
  expect(r2[0].why).toMatch(/^guardrail: already_triggered/);
  expect([...a.posts, ...b.posts]).toEqual([]);
});

test("fire: VectorIndex — unticked refused; ticked sent; the cap counts this batch's own sends", async () => {
  const MV = (adID: string) => ({ adID, key: "MilvusProductIndexCreation", action: "retrigger_step" as const });
  const { deps, posts, recorded } = fakeDeps({
    a: [payload(["MilvusProductIndexCreation"])], b: [payload(["MilvusProductIndexCreation"])], c: [payload(["MilvusProductIndexCreation"])],
  }, { milvusFiredToday: () => 48 });
  const rows = await fireWalk([MV("a"), MV("b"), MV("c")].concat([]), new Set(["a", "b", "c"]), deps);
  // 48 already today: a → 49, b → 50, c refused at the cap (50/day).
  expect(rows.map(r => r.outcome)).toEqual(["sent", "sent", "refused"]);
  expect(rows[2].why).toMatch(/^milvus_cap/);
  expect(posts).toHaveLength(2);
  expect(recorded).toEqual(["a|onboarding:MilvusProductIndexCreation", "b|onboarding:MilvusProductIndexCreation"]);
  const u = fakeDeps({ a: [payload(["MilvusProductIndexCreation"])] });
  const r = await fireWalk([MV("a")], new Set(), u.deps);
  expect(r[0].why).toMatch(/^milvus_not_approved/);
  expect(u.posts).toEqual([]);
});

test("fire POS: register_webhooks POSTs the Readiness webhooks API and ledgers 'webhooks'", async () => {
  const { deps, posts, recorded } = fakeDeps({ a: [payload([])] }, {
    planFor: r => hookPlan(3, Array.isArray(r.missingRequired) ? r.missingRequired : []),
  });
  const rows = await fireWalk([{ adID: "a", key: "WebhookRegistration", action: "register_webhooks" }], new Set(), deps);
  expect(rows[0].outcome).toBe("sent");
  expect(posts).toEqual([{ url: WEBHOOKS_API, body: { advertiserIds: ["a"], operation: "register", webhookType: "All" } }]);
  expect(recorded).toEqual(["a|webhooks"]);
});

test("verify: FAILED after the write ⇒ failed_now; unsent rows are never judged", async () => {
  const failedPayload = {
    onboardingSummary: { steps: {} },
    onboardingOverallStatus: { isCompletedSuccessfully: false, failedSteps: ["ProductIngestion"], missingSteps: [] },
  };
  const { deps } = fakeDeps({ a: [failedPayload] }, {
    planFor: r => nextWalkStep({ read: Array.isArray(r.missingRequired), gaps: stepCandidates(r.missingRequired ?? [], (r.failedSteps ?? []).map((f: any) => f.stepName ?? f)),
      state: "Shipped", webhookMissingTopics: 0, history: () => "never", milvusFiredToday: 0 }),
  });
  const rows: FireRow[] = [
    { ...PI, outcome: "sent", why: "", at: "" },
    { ...PI, adID: "b", outcome: "refused", why: "", at: "" },
  ];
  await verifyFired(rows, deps);
  expect(rows[0].verify?.verdict).toBe("failed_now");
  expect(rows[1].verify).toBeUndefined();
  // pure form
  const after = nextWalkStep({ read: true, gaps: stepCandidates([], ["ProductIngestion"]), state: "Shipped",
    webhookMissingTopics: 0, history: () => "never", milvusFiredToday: 0 });
  expect(verifyWalkFire("ProductIngestion", "retrigger_step", after).verdict).toBe("failed_now");
});

test("verify NEG: UNKNOWN is never cleared — null plan, {error} summary, row gone, webhooks unread/throwing/'unknown'", async () => {
  expect(verifyWalkFire("ProductIngestion", "retrigger_step", null).verdict).toBe("unknown");
  const sent = (adID: string, action: FireRow["action"] = "retrigger_step"): FireRow =>
    ({ adID, key: action === "register_webhooks" ? "WebhookRegistration" : "ProductIngestion", action, outcome: "sent", why: "", at: "" });

  // {error} on the re-read, and a row no longer in the index run
  const e = fakeDeps({ a: [{ error: "x" }] });
  const r1 = [sent("a"), sent("ghost")];
  await verifyFired(r1, e.deps);
  expect(r1.map(r => r.verify?.verdict)).toEqual(["unknown", "unknown"]);

  // webhooks: registered ⇒ cleared · "3 missing" ⇒ still_missing · 'unknown' / absent ⇒ unknown
  const w = fakeDeps({ a: [payload([])], b: [payload([])], c: [payload([])], d: [payload([])] }, {
    readWebhooks: async () => new Map([
      ["a", { verdict: "registered" as const, detail: "" }],
      ["b", { verdict: "missing" as const, detail: "3 missing: orders/create, …" }],
      ["c", { verdict: "unknown" as const, detail: "HTTP 504" }],
    ]),
  });
  const r2 = ["a", "b", "c", "d"].map(ad => sent(ad, "register_webhooks"));
  await verifyFired(r2, w.deps);
  expect(r2.map(r => r.verify?.verdict)).toEqual(["cleared", "still_missing", "unknown", "unknown"]);

  // the webhook re-read throws, or no reader at all ⇒ UNKNOWN, never cleared
  const t = fakeDeps({ a: [payload([])] }, { readWebhooks: async () => { throw new Error("504"); } });
  const r3 = [sent("a", "register_webhooks")];
  await verifyFired(r3, t.deps);
  expect(r3[0].verify?.verdict).toBe("unknown");
  const n = fakeDeps({ a: [payload([])] });
  const r4 = [sent("a", "register_webhooks")];
  await verifyFired(r4, n.deps);
  expect(r4[0].verify?.verdict).toBe("unknown");
});

// 2026-12-17, ops: "no unnecessary long wait". The first re-read comes at VERIFY_FIRST_SEC; only rows that are not
// final then (still missing · UNKNOWN) are read again at VERIFY_AFTER_SEC. An early STILL MISSING is never the last word.
test("re-check: first read early, a second only for rows not final yet", () => {
  const sent = (verdict?: string) => ({ outcome: "sent", ...(verdict ? { verify: { verdict } } : {}) });
  expect(nextVerifyInSec([], 0)).toBeNull();
  expect(nextVerifyInSec([{ outcome: "skipped" }], 0)).toBeNull();
  expect(nextVerifyInSec([sent()], 0)).toBe(VERIFY_FIRST_SEC);
  expect(VERIFY_FIRST_SEC).toBeLessThanOrEqual(VERIFY_AFTER_SEC);
  expect(nextVerifyInSec([sent("cleared"), sent("failed_now"), sent("pending_enrichment")], 61)).toBeNull();
  expect(nextVerifyInSec([sent("cleared"), sent("still_missing")], 61)).toBe(VERIFY_AFTER_SEC - 61);
  expect(nextVerifyInSec([sent("unknown")], VERIFY_AFTER_SEC)).toBeNull();   // the long read is the last one
  expect(isFinalVerify({ verdict: "still_missing" })).toBe(false);
  expect(isFinalVerify(undefined)).toBe(false);
});

// 2026-12-28, ops: "i would like to see what exactly retrigger steps responsed. if retrigger failed then it need to reflect
// to see what is causing issue."
test("the portal's answer is on the row — message field first, else the body; none is said", async () => {
  const { portalMessage, portalAnswer } = await import("../tools/modules/fix-walk");
  expect(portalMessage({ message: "Retrigger accepted for ProductIngestion" })).toBe("Retrigger accepted for ProductIngestion");
  expect(portalMessage({ error: "AdvertiserSearchConfig: No regional search clients", traceId: "abc", detail: 1 }))
    .toMatch(/^AdvertiserSearchConfig: No regional search clients — \{.*traceId/);
  expect(portalMessage({ ok: true, stepKey: "ClientConfig" })).toBe('{"ok":true,"stepKey":"ClientConfig"}');
  expect(portalMessage(undefined)).toBe("(no body)");
  expect(portalMessage("x".repeat(500)).length).toBe(300);
  expect(portalAnswer({ status: 400, json: { title: "Bad Request" } })).toBe("portal answered HTTP 400: Bad Request");
});

// 2026-12-29 (ops "B"): a 504 from the portal's gateway is "no answer" — recorded as triggered, never "failed".
import { isNoAnswer, noAnswerRow } from "../tools/modules/fix-walk";
test("B: HTTP 504 is no answer (UNKNOWN, ledgered), like a timeout; 500 / 400 stay failed", () => {
  expect(isNoAnswer(0)).toBe(true); expect(isNoAnswer(504)).toBe(true);
  expect(isNoAnswer(500)).toBe(false); expect(isNoAnswer(400)).toBe(false);
  const rec: string[] = [];
  const row = noAnswerRow({ adID: "a", key: "ProductIngestion", action: "retrigger_step" } as any, { status: 504, json: "<html>" }, "t", { record: (_a: string, k: string) => rec.push(k), log: () => {} } as any, ["onboarding:ProductIngestion"]);
  expect(row.outcome).toBe("unread"); expect(row.why).toMatch(/HTTP 504 — the portal's gateway timed out/); expect(rec).toEqual(["onboarding:ProductIngestion"]);
});
