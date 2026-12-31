/**
 * tests/fix-enrich-refresh.spec.ts — ops follow-up, 2026-12-15 (later):
 *   · Enrichment: the exact onboarding error. Skipped = enrichment already exists (no action); not Live is
 *     by design below Shipped / Flighting, and on Shipped / Flighting it is a skip-live-check retrigger card.
 *   · Script Email for the count-only sections: any Script ledger entry (Analytics "already sent" included) counts.
 *   · The 30-day refresh chain, only for a test that failed after one retrigger: Product Ingestion >
 *     (Collection Ingestion) > VectorIndex Product Index > (VectorIndex Collection Index) > Enrichment > Test Trigger.
 *   (Corrected 2026-12-16 from ops review.)
 * Pure rules + fireWalk's manual branch with a fake portal (no browser, no network).
 */
import { test, expect } from "@playwright/test";
import {
  enrichExactError, enrichSheetAction, refreshChainNext, refreshChainFor, refreshEligible, verifyRefreshStep,
  scriptEmailPending, isPublishedState, MANUAL_ACTIONS, REFRESH_LEDGER, REFRESH_CHAIN, SKIP_LIVE_BOX,
} from "../tools/modules/fix-manual-rules";
import { ENRICH_S2_STEP } from "../tools/modules/fix-coverage";
import { fireWalk, RETRIGGER_STEP_API, type FireDeps } from "../tools/modules/fix-walk";
import { MILVUS_DAILY_CAP } from "../tools/modules/retrigger-plan";
import type { PiRow, StepIssue } from "../tools/modules/product-index";

const DAY = 86_400_000;
const NOW = Date.parse("2026-12-15T20:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
const s2 = (status: string): StepIssue => ({ stepName: ENRICH_S2_STEP, status: "Failed", errorMessage: `Enrichment Stage 2 status: ${status}` } as StepIssue);
const tab = (stepName: string, status: string, endAt = "") => ({ stepName, status, endAt });
const row = (o: Partial<PiRow>): PiRow => ({ adID: "a", verdict: "failed", failedSteps: [], allSteps: [], manualTriggers: [], ...o } as unknown as PiRow);

test.describe("Enrichment — the exact onboarding error", () => {
  test("Published means Shipped or Flighting only", () => {
    expect(isPublishedState("Shipped")).toBe(true);
    expect(isPublishedState("flighting")).toBe(true);
    expect(isPublishedState("Merchant Testing")).toBe(false);
    expect(isPublishedState("Processing")).toBe(false);
  });
  test("NEGATIVE: Stage 2 NotStarted on Merchant Testing / Processing is by design", () => {
    for (const st of ["Merchant Testing", "Processing"]) {
      const e = enrichExactError(row({ failedSteps: [s2("NotStarted")] }), st);
      expect(e).toMatchObject({ exact: "Stage 2: NotStarted", route: "by_design" });
    }
  });
  test("NEGATIVE: Skipped is never an error, in any state — enrichment already exists", () => {
    for (const st of ["Shipped", "Flighting", "Merchant Testing", ""])
      expect(enrichExactError(row({ failedSteps: [s2("Skipped")] }), st)).toBeNull();
    expect(enrichExactError(row({ allSteps: [tab("Enrichment", "Skipped")] as any, enrichSkips: [{ at: "x" }] } as any), "Shipped")).toBeNull();
  });
  test("POSITIVE: not Live on Shipped / Flighting → the skip-live-check retrigger, naming the exact word", () => {
    const e = enrichExactError(row({ failedSteps: [s2("NotStarted")] }), "Shipped")!;
    expect(e).toMatchObject({ exact: "Stage 2: NotStarted", route: "skip_live" });
    expect(e.why).toContain(SKIP_LIVE_BOX);
    expect(enrichExactError(row({ failedSteps: [s2("Queued")] }), "Flighting")?.route).toBe("running");   // 2026-12-28: Queued is running — no card
  });
  test("the hub never sends the enrichment retrigger itself (the checkbox field is not known)", () => {
    expect(MANUAL_ACTIONS as readonly string[]).not.toContain("enrich_not_live");
  });
  test("InProgress on Published is running; Failed is flagged in any state; stale is its own route", () => {
    expect(enrichExactError(row({ failedSteps: [s2("InProgress")] }), "Shipped")?.route).toBe("running");
    expect(enrichExactError(row({ failedSteps: [s2("Failed")] }), "Merchant Testing")?.route).toBe("failed");
    expect(enrichExactError(row({ failedSteps: [s2("Completed before current product index")] }), "Shipped")?.route).toBe("stale");
  });
  test("UNKNOWN: blank state or an unknown word is never routed", () => {
    expect(enrichExactError(row({ failedSteps: [s2("NotStarted")] }), "")?.route).toBe("unknown");
    expect(enrichExactError(row({ failedSteps: [s2("Paused")] }), "Shipped")?.route).toBe("unknown");
    expect(enrichExactError(row({}), "Shipped")).toBeNull();
  });
});

test.describe("Enrichment — the sheets' Next Action agrees", () => {
  test("Merchant Testing NotStarted → by design, nothing to do (was: retrigger / escalate)", () => {
    const a = enrichSheetAction(ENRICH_S2_STEP, "Enrichment Stage 2 status: NotStarted", "Merchant Testing")!;
    expect(a.owner).toBe("(by design)");
    expect(a.action).toMatch(/by design/);
    expect(a.action).not.toMatch(/retrigger/i);
  });
  test("Skipped → no action in any state; Shipped not Live → tick the skip-live-check box, then the Enrichment team", () => {
    for (const st of ["Shipped", "Merchant Testing"]) {
      const a = enrichSheetAction(ENRICH_S2_STEP, "Enrichment Stage 2 status: Skipped", st)!;
      expect(a.owner).toBe("(no action)");
      expect(a.action).toMatch(/already exists/);
    }
    expect(enrichSheetAction("Enrichment", "Trigger skipped", "Flighting")!.owner).toBe("(no action)");
    expect(enrichSheetAction(ENRICH_S2_STEP, "Enrichment Stage 2 status: NotStarted", "Shipped")!.action)
      .toMatch(/NotStarted.*"non-MCP Merchant \(skip live check\)" ticked; if still NotStarted, contact the Enrichment team/);
  });
  test("Failed is flagged everywhere; a non-enrichment step is left to the generic owner hint", () => {
    expect(enrichSheetAction(ENRICH_S2_STEP, "Enrichment Stage 2 status: Failed", "Processing")!.action).toMatch(/Failed is never expected/);
    expect(enrichSheetAction("Product Ingestion", "boom", "Shipped")).toBeNull();
  });
});

test.describe("Script Email for the count-only sections", () => {
  test("only adIDs with no Script ledger entry (sent, Analytics \"already sent\", or no project); case-insensitive; unread ledger ⇒ null", () => {
    expect(scriptEmailPending(["A1", "b2", "b2", " "], new Set(["a1"]))).toEqual(["b2"]);
    expect(scriptEmailPending(["a1", "c3"], new Set(["a1", "c3"]))).toEqual([]);
    expect(scriptEmailPending(["a1"], null)).toBeNull();
  });
});

test.describe("30-day refresh chain", () => {
  const t0 = NOW - 3 * DAY;
  const sentAt: Record<string, string> = {};
  const lastSent = (k: string) => sentAt[k] ?? "";
  test.beforeEach(() => { for (const k of Object.keys(sentAt)) delete sentAt[k]; });

  test("order is fixed: each VectorIndex index after its own ingestion, then Enrichment, then Test Trigger", () => {
    expect(REFRESH_CHAIN.map(s => s.label)).toEqual(["Product Ingestion", "Collection Ingestion", "VectorIndex Product Index",
      "VectorIndex Collection Index", "Enrichment Pipeline", "Test Trigger"]);
  });
  test("the collection pair only where the Onboarding tab or missing steps show it", () => {
    expect(refreshChainFor(row({})).map(s => s.key)).toEqual(["ProductIngestion", "MilvusProductIndexCreation", "Enrichment", "TestTrigger"]);
    const tabbed = row({ allSteps: [tab("Collection Ingestion", "Completed"), tab("VectorIndex Collection Index Creation", "Failed")] as any });
    expect(refreshChainFor(tabbed).map(s => s.key)).toEqual(REFRESH_CHAIN.map(s => s.key));
    const missing = row({ missingRequired: ["CollectionIngestion"] } as any);
    expect(refreshChainFor(missing).map(s => s.key)).toContain("CollectionIngestion");
    expect(refreshChainFor(missing).map(s => s.key)).not.toContain("MilvusCollectionIndexCreation");
  });
  test("VectorIndex Collection Index waits for Collection Ingestion; the chain follows the merchant's own steps", () => {
    sentAt.ProductIngestion = iso(t0);
    sentAt.CollectionIngestion = iso(t0 + 2 * 3600_000);
    sentAt.MilvusProductIndexCreation = iso(t0 + 4 * 3600_000);
    const steps = [tab("ProductIngestion", "Completed", iso(t0 + 3600_000)), tab("CollectionIngestion", "InProgress"),
      tab("MilvusCollectionIndexCreation", "Completed", iso(t0 - DAY))];
    expect(refreshChainNext(row({ allSteps: steps as any }), iso(t0), lastSent, NOW))
      .toMatchObject({ kind: "waiting", step: { key: "MilvusProductIndexCreation" } });
    const ci = [steps[0], tab("CollectionIngestion", "Completed", iso(t0 + 3 * 3600_000)), tab("MilvusProductIndexCreation", "Completed", iso(t0 + 5 * 3600_000)), steps[2]];
    expect(refreshChainNext(row({ allSteps: ci as any }), iso(t0), lastSent, NOW))
      .toMatchObject({ kind: "due", step: { key: "MilvusCollectionIndexCreation" } });
  });
  test("eligible only when the test failed AFTER a single retrigger", () => {
    const failed = row({ testStatus: "fail", testFinishedAt: iso(NOW - DAY) } as any);
    expect(refreshEligible(failed, iso(NOW - 3 * DAY)).ok).toBe(true);
    expect(refreshEligible(failed, "").ok).toBe(false);                   // no retrigger yet: that comes first
    expect(refreshEligible(failed, iso(NOW - 3600_000)).ok).toBe(false);  // retriggered after the test: re-test first
    expect(refreshEligible(row({ testStatus: "pass", testFinishedAt: iso(NOW - DAY) } as any), iso(NOW - 3 * DAY)).ok).toBe(false);
    expect(refreshEligible(row({ testStatus: "fail" } as any), iso(NOW - 3 * DAY)).ok).toBe(false);
    expect(refreshEligible(undefined, iso(NOW)).ok).toBe(false);
  });
  test("no refresh on record, or the last one 30+ days ago → Product Ingestion due", () => {
    expect(refreshChainNext(row({}), "", lastSent, NOW)).toMatchObject({ kind: "due", index: 0 });
    expect(refreshChainNext(row({}), iso(NOW - 31 * DAY), lastSent, NOW)).toMatchObject({ kind: "due", index: 0 });
  });
  test("waits until the step before it completed AFTER our send", () => {
    sentAt.ProductIngestion = iso(t0);
    const old = row({ allSteps: [tab("ProductIngestion", "Completed", iso(t0 - DAY))] as any });
    expect(refreshChainNext(old, iso(t0), lastSent, NOW).kind).toBe("waiting");
    const fresh = row({ allSteps: [tab("ProductIngestion", "Completed", iso(t0 + 3600_000))] as any });
    expect(refreshChainNext(fresh, iso(t0), lastSent, NOW)).toMatchObject({ kind: "due", step: { key: "MilvusProductIndexCreation" } });
  });
  test("a failed step stops the chain for a person", () => {
    sentAt.ProductIngestion = iso(t0);
    const r = row({ allSteps: [tab("ProductIngestion", "Failed", iso(t0 + 1000))] as any });
    expect(refreshChainNext(r, iso(t0), lastSent, NOW).kind).toBe("stopped");
  });
  test("Enrichment after VectorIndex, then Test Trigger (link only) until a newer test result, then done", () => {
    sentAt.ProductIngestion = iso(t0);
    sentAt.MilvusProductIndexCreation = iso(t0 + 2 * 3600_000);
    sentAt.Enrichment = iso(t0 + 4 * 3600_000);
    const steps = [tab("ProductIngestion", "Completed", iso(t0 + 3600_000)),
                   tab("MilvusProductIndexCreation", "Success", iso(t0 + 3 * 3600_000))];
    expect(refreshChainNext(row({ allSteps: steps as any }), iso(t0), k => k === "Enrichment" ? "" : lastSent(k), NOW))
      .toMatchObject({ kind: "due", step: { key: "Enrichment" } });
    const all = [...steps, tab("Enrichment", "Completed", iso(t0 + 5 * 3600_000))];
    expect(refreshChainNext(row({ allSteps: all as any }), iso(t0), lastSent, NOW)).toMatchObject({ kind: "due", step: { linkOnly: true } });
    const tested = row({ allSteps: all as any, testFinishedAt: iso(t0 + 6 * 3600_000) } as any);
    expect(refreshChainNext(tested, iso(t0), lastSent, NOW).kind).toBe("done");
  });
  test("UNKNOWN: unread tab, or a step with no send since the chain started", () => {
    expect(refreshChainNext(row({ verdict: "unknown" } as any), "", lastSent, NOW).kind).toBe("unknown");
    expect(refreshChainNext(row({}), iso(t0), lastSent, NOW).kind).toBe("unknown");
  });
  test("verify: completed after the send clears; failed stops; otherwise still missing", () => {
    const at = iso(t0);
    expect(verifyRefreshStep(row({ allSteps: [tab("ProductIngestion", "Completed", iso(t0 + 1))] as any }), "ProductIngestion", at).verdict).toBe("cleared");
    expect(verifyRefreshStep(row({ allSteps: [tab("ProductIngestion", "Failed")] as any }), "ProductIngestion", at).verdict).toBe("failed_now");
    expect(verifyRefreshStep(row({ allSteps: [] as any }), "ProductIngestion", at).verdict).toBe("still_missing");
    expect(verifyRefreshStep(null, "ProductIngestion", at).verdict).toBe("unknown");
  });
});

// ── fireWalk: the new manual writes are re-decided at the send ─────────────────

/** A summary whose step table has the given steps (name → [success, endAt]). */
const summary = (steps: Record<string, { status: string; endAt?: string }>) => ({
  onboardingSummary: { steps: Object.fromEntries(Object.entries(steps).map(([k, v]) =>
    [k, { stepName: k, status: v.status, success: /completed|success/i.test(v.status), endTime: v.endAt }])) },
});

function deps(o: { r?: PiRow; summary?: unknown; history?: Record<string, { count: number; last: string }>; state?: string;
                   guard?: { allow: boolean; reason: string } | null; milvusToday?: number } = {}) {
  const posts: { url: string; body: any }[] = [], recorded: string[] = [];
  const r = o.r ?? row({ adID: "m1" });
  const d: FireDeps = {
    readSummary: async () => (o.summary === undefined ? summary({}) : o.summary),
    post: async (url, body) => { posts.push({ url, body }); return { ok: true, status: 200, json: {} }; },
    rowFor: () => r,
    planFor: () => ({ stop: { code: "done", why: "" } }) as any,
    inPriority: () => ({ ok: true, label: "P1" }),
    guardFor: () => (o.guard === undefined ? null : o.guard) as any,
    milvusFiredToday: () => o.milvusToday ?? 0,
    historyFor: (_ad, a) => o.history?.[a] ?? { count: 0, last: "" },
    stateOf: () => o.state ?? "Shipped",
    record: (ad, a) => recorded.push(`${ad}|${a}`),
    log: () => {}, sleep: async () => {},
  };
  return { d, posts, recorded, r };
}

test.describe("fireWalk — the 30-day refresh chain", () => {
  const pi = { adID: "m1", key: "ProductIngestion", action: "refresh_chain" as const };
  test("POSITIVE: no refresh on record → Product Ingestion sent, the chain start recorded", async () => {
    const { d, posts, recorded } = deps();
    const [out] = await fireWalk([pi], new Set(), d);
    expect(out.outcome).toBe("sent");
    expect(posts).toEqual([{ url: RETRIGGER_STEP_API, body: { advertiserId: "m1", stepKey: "ProductIngestion" } }]);
    expect(recorded).toEqual(["m1|onboarding:ProductIngestion", `m1|${REFRESH_LEDGER}`]);
  });
  test("UNKNOWN: a chain on record with no Product Ingestion send → nothing posted", async () => {
    const { d, posts } = deps({ history: { [REFRESH_LEDGER]: { count: 1, last: iso(Date.now() - DAY) } } });
    const [out] = await fireWalk([pi], new Set(), d);
    expect(out.why).toMatch(/^chain_unknown/);
    expect(posts).toEqual([]);
  });
  test("VectorIndex: needs its own tick and stays under the daily cap", async () => {
    const start = Date.now() - 2 * DAY;
    const history = { [REFRESH_LEDGER]: { count: 1, last: iso(start) }, "onboarding:ProductIngestion": { count: 1, last: iso(start) } };
    const done = summary({ ProductIngestion: { status: "Completed", endAt: iso(start + 3600_000) } });
    const mv = { adID: "m1", key: "MilvusProductIndexCreation", action: "refresh_chain" as const };
    const a = deps({ history, summary: done });
    const [noTick] = await fireWalk([mv], new Set(), a.d);
    expect(noTick.why).toMatch(/^milvus_not_approved/);
    expect(a.posts).toEqual([]);
    const b = deps({ history, summary: done, milvusToday: MILVUS_DAILY_CAP });
    const [capped] = await fireWalk([mv], new Set(["m1"]), b.d);
    expect(capped.why).toMatch(/^milvus_cap/);
    expect(b.posts).toEqual([]);
    const c = deps({ history, summary: done, milvusToday: MILVUS_DAILY_CAP - 1 });
    const [ok] = await fireWalk([mv], new Set(["m1"]), c.d);
    expect(ok.outcome).toBe("sent");
    expect(c.posts[0].body).toEqual({ advertiserId: "m1", stepKey: "MilvusProductIndexCreation" });
    expect(c.recorded).toEqual(["m1|onboarding:MilvusProductIndexCreation"]);
  });
  test("the retrigger guardrail still decides", async () => {
    const { d, posts } = deps({ guard: { allow: false, reason: "cooldown" } });
    expect((await fireWalk([pi], new Set(), d))[0].why).toMatch(/^guardrail: cooldown/);
    expect(posts).toEqual([]);
  });
});
