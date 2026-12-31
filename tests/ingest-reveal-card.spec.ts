/**
 * tests/ingest-reveal-card.spec.ts — the Product Ingestion re-run card (2026-12-24, ops: "we need ignore if Onboarding tab
 * showing fully onboarded otherwise we need to run product ingestion to reveal the real error" · "build the Product
 * Ingestion re-run card"). An index-trigger step error on a merchant NOT Fully Onboarded ⇒ one Product Ingestion run.
 */
import { test, expect } from "@playwright/test";
import { buildFixQueue, categorize, type ParsedResult } from "../tools/modules/mcp-validation";
import { EXPECTED_STEPS, type PiRow } from "../tools/modules/product-index";
import { fireWalk, RETRIGGER_STEP_API, type FireDeps } from "../tools/modules/fix-walk";
import { indexTriggerFailures, reindexCase, lastDiscIngest, MANUAL_KEY, MANUAL_LEDGER, INDEX_TRIGGER_STEP_RE } from "../tools/modules/fix-manual-rules";

type Row = Record<string, string>;
const row = (o: Partial<Row> & { AdID: string }): Row => ({ Experience: "MCP", Platform: "Shopify", ReadinessRead: "Yes",
  CosmosMetadata: JSON.stringify({ isEligible: "Eligible", status: "Onboarded", clarityProjectId: "p1" }), SafetyCheckStatus: "Safe",
  EnrichmentStage2Status: "NotStarted", IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True", IsJSEnabled: "True", ...o } as Row);
const ERR = "VectorIndex request failed. Status code: BadRequest, Response: Failed to validate storage resources";
const STEP = "Trigger Indexer From Enrichment";
const pi = (adID: string, o: Partial<PiRow> = {}): PiRow => ({ adID, verdict: "fail", statusLabel: "Partial", errorDetails: "",
  skippedSteps: [], failedSteps: [{ stepName: STEP, errorMessage: ERR, status: "Failed" }], missingRequired: [], readinessEnrichmentStatus: "",
  allSteps: [...EXPECTED_STEPS.map(e => ({ stepName: e.label, status: "Success", errorMessage: "" })), { stepName: STEP, status: "Failed", errorMessage: ERR }],
  discussionRead: true, manualTriggers: [], webhookVerdict: "registered", onboardingFully: false, ...o } as unknown as PiRow);
const P = (ids: string[], status = "Merchant Testing"): ParsedResult => categorize(ids.map(AdID => row({ AdID, Status: status })),
  { sheetName: "Index", sheetNames: ["Index"], reupload: false });
const cards = (q: ReturnType<typeof buildFixQueue>) => q.manual.filter(m => m.action === "ingest_reveal");

test("index-trigger error, not Fully Onboarded, Discussion read ⇒ the RE-INDEX chain (2026-12-29), not the single re-run card", () => {
  const q = buildFixQueue(P(["sample-store.example"]), [pi("sample-store.example")], new Date());
  expect(cards(q)).toEqual([]);
  const rx = q.manual.filter(m => m.action === "refresh_chain");
  expect(rx.map(m => m.adID)).toEqual(["sample-store.example"]);
  expect(rx[0].key).toBe("ProductIngestion");
  expect(rx[0].why).toMatch(/^Index error \(Trigger Indexer From Enrichment: VectorIndex request failed.*\) · re-index · 30-day refresh step 1 of \d — Product Ingestion/);
  // Its owner is not asked while the chain runs.
  expect(q.notices.filter(n => n.card === "failed_ours" && n.adID === "sample-store.example")).toEqual([]);
  expect(MANUAL_KEY.ingest_reveal).toBe("ProductIngestion");
  expect(MANUAL_LEDGER.ingest_reveal).toBe(MANUAL_LEDGER.ingest_after_404);   // one ledger for every Product Ingestion card
});

test("no card: Fully Onboarded · Discussion unread (counted UNKNOWN) · Product Ingestion in the last 30 days (counted) · Waitlisted", () => {
  const recent = new Date(Date.now() - 3 * 86_400_000).toISOString();
  const ids = ["sample-store.example", "sample-store.example", "sample-store.example"];
  const q = buildFixQueue(P(ids), [pi(ids[0], { onboardingFully: true } as any), pi(ids[1], { manualTriggers: undefined } as any),
    pi(ids[2], { manualTriggers: [{ step: "ProductIngestion", at: recent, by: "x" }] } as any)], new Date());
  expect(cards(q)).toEqual([]);
  expect(q.matrixNote).toMatch(/Product Ingestion re-run — not offered: .*history unread \(UNKNOWN\) 1/);
  expect(q.matrixNote).toMatch(/Product Ingestion sent in the last 30 days — read its result 1/);
  expect(cards(buildFixQueue(P(["sample-store.example"], "Waitlisted"), [pi("sample-store.example")], new Date()))).toEqual([]);
});

test("the shared rule: step names and the Discussion read", () => {
  expect(["Enrichment Trigger Index", "Trigger Indexer From Enrichment"].every(s => INDEX_TRIGGER_STEP_RE.test(s))).toBe(true);
  expect(INDEX_TRIGGER_STEP_RE.test("Product Index Creation")).toBe(false);
  expect(indexTriggerFailures(pi("x"))).toEqual([{ step: STEP, error: ERR }]);
  expect(lastDiscIngest(pi("x", { manualTriggers: undefined } as any))).toBeUndefined();
  expect(lastDiscIngest(pi("x"))).toBe("");
});

// ── The send ──
const failedPayload = { onboardingSummary: { steps: { triggerIndexer: { stepName: STEP, success: false, errorMessage: ERR } } } };
function deps(o: { summary?: unknown; count?: number; last?: string } = {}) {
  const posts: { url: string; body: any }[] = [], recorded: string[] = [];
  const r = pi("m1");
  const d: FireDeps = {
    readSummary: async () => (o.summary === undefined ? failedPayload : o.summary),
    post: async (url, body) => { posts.push({ url, body }); return { ok: true, status: 200, json: {} }; },
    rowFor: () => r, planFor: () => ({ stop: { code: "done", why: "" } }) as any,
    inPriority: () => ({ ok: true, label: "P2" }), guardFor: () => null as any, milvusFiredToday: () => 0,
    historyFor: () => ({ count: o.count ?? 0, last: o.last ?? "" }),
    record: (ad, a) => recorded.push(`${ad}|${a}`), log: () => {}, sleep: async () => {},
  };
  return { d, posts, recorded };
}
const card = { adID: "m1", key: MANUAL_KEY.ingest_reveal, action: "ingest_reveal" as const };

test("send: still the index-trigger error, nothing recent → one Product Ingestion, recorded", async () => {
  const { d, posts, recorded } = deps();
  const [out] = await fireWalk([card], new Set(), d);
  expect(out.outcome).toBe("sent");
  expect(posts).toEqual([{ url: RETRIGGER_STEP_API, body: { advertiserId: "m1", stepKey: "ProductIngestion" } }]);
  expect(recorded).toEqual(["m1|onboarding:ProductIngestion"]);
});

test("send refused: sent 3 days ago (tried_once) · the error is gone (resolved) — nothing posted", async () => {
  const a = deps({ count: 1, last: new Date(Date.now() - 3 * 86_400_000).toISOString() });
  expect((await fireWalk([card], new Set(), a.d))[0].why).toMatch(/^tried_once/);
  expect(a.posts).toEqual([]);
  const b = deps({ summary: { onboardingSummary: { steps: { triggerIndexer: { stepName: STEP, success: true } } } } });
  const [out] = await fireWalk([card], new Set(), b.d);
  expect(out.why).toMatch(/^resolved/);
  expect(b.posts).toEqual([]);
});

test("re-index chain: not for Fully Onboarded or an unread Discussion; the failed-step owner card stays for those", () => {
  const ids = ["sample-store.example", "sample-store.example"];
  const q = buildFixQueue(P(ids), [pi(ids[0], { onboardingFully: true } as any), pi(ids[1], { manualTriggers: undefined } as any)], new Date());
  expect(q.manual.filter(m => m.action === "refresh_chain")).toEqual([]);
  expect(reindexCase(pi("x"), false)).toEqual({ step: STEP, error: ERR });
  expect(reindexCase(pi("x"), true)).toBeUndefined();
  expect(reindexCase(pi("x", { manualTriggers: undefined } as any), false)).toBeUndefined();
});
