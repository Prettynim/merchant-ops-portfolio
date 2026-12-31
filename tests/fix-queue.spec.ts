/**
 * tests/fix-queue.spec.ts — the ✅ Fix Queue DRY RUN (PR B, 2026-12-10). Pure over a fixture:
 * no portal call, and the builder itself has no way to send one.
 *
 * Each queue only re-reads an existing rule: walk = nextWalkStep · move = the Blocked "… - Action"
 * MOVE rows (+ browser-confirmed down storefronts) · pre-onboarding = the PRE-ONBOARDING CHECK rows ·
 * Ready for Merchant = that state, for the off-waitlist email.
 */
import { test, expect } from "@playwright/test";
import { buildFixQueue, categorize, type ParsedResult } from "../tools/modules/mcp-validation";
import type { PiRow } from "../tools/modules/product-index";

type Row = Record<string, string>;
const cosmos = (o: Record<string, unknown>) => JSON.stringify(o);
const row = (o: Partial<Row> & { AdID: string }): Row => ({
  Status: "Shipped", Experience: "MCP", Platform: "Shopify", ReadinessRead: "Yes",
  CosmosMetadata: cosmos({ isEligible: "Eligible", status: "Onboarded" }), SafetyCheckStatus: "Safe",
  EnrichmentStage2Status: "NotStarted", IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True", IsJSEnabled: "True", ...o,
});
const parse = (rows: Row[]): ParsedResult => categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });
const pi = (adID: string, missing: string[], o: Partial<PiRow> = {}): PiRow => ({
  adID, verdict: "failed", statusLabel: "", errorDetails: "", failedSteps: [], skippedSteps: [],
  missingRequired: missing, allSteps: [], readinessEnrichmentStatus: "", discussionRead: true,
  manualTriggers: [], webhookVerdict: "registered", ...o,
} as unknown as PiRow);

const P = parse([
  row({ AdID: "sample-store.example" }),
  row({ AdID: "sample-store.example" }),
  row({ AdID: "sample-store.example" }),
  row({ AdID: "sample-store.example", Status: "Blocked on Safety" }),
  row({ AdID: "sample-store.example", Status: "Blocked on Safety", SafetyCheckStatus: "SitescrapeFailed" }),
  row({ AdID: "sample-store.example", Status: "Ready for Merchant" }),
]);
const PI = [
  pi("sample-store.example", ["MilvusProductIndexCreation", "ProductIngestion"]),
  pi("sample-store.example", ["MilvusProductIndexCreation"], { allSteps: [{ stepName: "productIngestion", status: "Completed", errorMessage: "" }] }),
  pi("sample-store.example", []),
];

test("walk: one next step per merchant in the ops order; VectorIndex is its own approval; a clean merchant is not listed", () => {
  const q = buildFixQueue(P, PI);
  const by = new Map(q.walk.map(w => [w.adID, w]));
  expect(by.get("sample-store.example")!.next).toMatchObject({ key: "CosmosDBOnboarding", lead: true, approval: "batch" });   // configs first
  expect(by.get("sample-store.example")!.afterLead).toMatchObject({ key: "ProductIngestion", approval: "batch" });
  expect(by.get("sample-store.example")!.next).toMatchObject({ key: "MilvusProductIndexCreation", approval: "single" });
  expect(by.has("sample-store.example")).toBe(false);
  expect(q.walk[0].adID).toBe("sample-store.example");   // safe batch steps first, VectorIndex after
  expect(q.milvusCap).toBe(50);
});

test("walk: an unread Discussion is UNKNOWN history — it stops, never fires", () => {
  const q = buildFixQueue(P, [pi("sample-store.example", ["ProductIngestion"], { manualTriggers: undefined })]);
  expect(q.walk[0].stop?.code).toBe("history_unknown");
});

test("move / pre-onboarding / Ready for Merchant come from the existing rules — nothing decided here", () => {
  const q = buildFixQueue(P, PI);
  expect(q.move.map(m => [m.adID, m.target, m.source])).toEqual([["sample-store.example", "Processing", "Blocked on Safety - Action"]]);
  expect(q.move[0].reason).toMatch(/re-onboard/);
  // SitescrapeFailed is the 30-day safety re-run now (ops, 2026-12-15), not the pre-onboarding upload.
  expect(q.preOnboarding.map(p => p.adID)).toEqual([]);
  expect(q.manual.filter(m => m.action !== "matrix_client_config").map(m => [m.adID, m.action])).toEqual([["sample-store.example", "rerun_safety_bos"]]);
  expect(q.readyForMerchant).toEqual(["sample-store.example"]);
  expect(q.tools.move).toMatch(/advertiser_ids, status, comment/);
});

test("no index run: the walk is empty and the queue says so", () => {
  const q = buildFixQueue(P, null);
  expect(q.indexed).toBe(false);
  expect(q.walk).toEqual([]);
});

// ── Coverage (2026-12-10): one test per rule buildFixQueue re-reads ─────────────────

test("walk: no row carries stop 'done' — a merchant with nothing left is excluded, not listed as clean", () => {
  const q = buildFixQueue(P, PI);
  expect(q.walk.some(w => w.stop?.code === "done")).toBe(false);
  expect(q.walk.map(w => w.adID)).not.toContain("sample-store.example");
});

test("walk: ordering is batch → VectorIndex → stops, whatever the adID's alphabetical order", () => {
  const P2 = parse([
    row({ AdID: "sample-store.example" }),
    row({ AdID: "sample-store.example" }),
    row({ AdID: "sample-store.example" }),
  ]);
  const q = buildFixQueue(P2, [
    pi("sample-store.example", ["MilvusProductIndexCreation"], { allSteps: [{ stepName: "productIngestion", status: "Completed", errorMessage: "" }] }),
    pi("sample-store.example", ["ProductIngestion"], { manualTriggers: undefined }),
    pi("sample-store.example", ["ProductIngestion"]),
  ]);
  expect(q.walk.map(w => w.adID)).toEqual(["sample-store.example", "sample-store.example", "sample-store.example"]);
  expect(q.walk.map(w => w.next?.approval ?? "stop")).toEqual(["batch", "single", "stop"]);
});

test("move: only move_processing / move_processing_confirm rows; confirm flag set only for _confirm", () => {
  const P3 = parse([
    row({ AdID: "sample-store.example", Status: "Blocked on Safety" }),                                    // move_processing
    row({ AdID: "sample-store.example", Status: "Blocked on Safety", SafetyCheckStatus: "Unsafe" }), // stays_blocked (2026-12-10: Cosmos Onboarded no longer clears Unsafe)
    row({ AdID: "sample-store.example", Status: "Blocked on Safety", SafetyCheckStatus: "Unsafe",
      CosmosMetadata: cosmos({ isEligible: "Eligible", status: "Onboarding" }) }),                           // stays_blocked
    row({ AdID: "sample-store.example", Status: "Blocked on Safety",
      CosmosMetadata: cosmos({ isEligible: "Eligible", status: "Onboarding" }) }),                           // no_move_not_onboarded
    row({ AdID: "sample-store.example", Status: "Blocked on Safety", SafetyCheckStatus: "SitescrapeFailed" }), // pre_onboarding
    row({ AdID: "sample-store.example", Status: "Blocked on Safety", ReadinessRead: "No" }),             // unknown
  ]);
  const q = buildFixQueue(P3, []);
  const by = new Map(q.move.map(m => [m.adID, m]));
  // NEGATIVE (live 2026-12-10, mndpx0-ag reverted by ops): Readiness Unsafe + no ATS override is never
  // offered as a move, even with Cosmos Onboarded + Eligible.
  expect([...by.keys()].sort()).toEqual(["sample-store.example"]);
  expect(by.has("sample-store.example")).toBe(false);
  expect(by.get("sample-store.example")!.confirm).toBe(false);
  expect(q.move.every(m => m.target === "Processing" && m.from === "Blocked on Safety")).toBe(true);
});

test("pre-onboarding: an UNCONFIRMED row is listed with confirmed:false; a determined one with confirmed:true", () => {
  const P4 = parse([
    row({ AdID: "sample-store.example", Status: "Blocked on Safety", SafetyCheckStatus: "SkipNoProducts" }),
    row({ AdID: "sample-store.example", Status: "Blocked on Safety", SafetyCheckStatus: "SitescrapeFailed" }),
  ]);
  const q = buildFixQueue(P4, []);
  const by = new Map(q.preOnboarding.map(p => [p.adID, p]));
  expect(by.get("sample-store.example")).toMatchObject({ confirmed: false });
  expect(by.get("sample-store.example")!.why).toMatch(/UNCONFIRMED/);
  // SitescrapeFailed moved to the 30-day safety re-run card (ops, 2026-12-15).
  expect(by.has("sample-store.example")).toBe(false);
  expect(q.manual.find(m => m.adID === "sample-store.example")?.action).toBe("rerun_safety_bos");
});

test("Ready for Merchant: matched case- and space-insensitively; a look-alike state is not", () => {
  const P5 = parse([
    row({ AdID: "sample-store.example", Status: "READY FOR MERCHANT" }),
    row({ AdID: "sample-store.example", Status: "  ready   for  merchant " }),
    row({ AdID: "sample-store.example", Status: "Ready for Merchant Review" }),
    row({ AdID: "sample-store.example" }),
  ]);
  expect(buildFixQueue(P5, []).readyForMerchant).toEqual(["sample-store.example", "sample-store.example"]);
});

test("pi === null is UNKNOWN (indexed:false), never the same answer as an index run that found nothing", () => {
  const unindexed = buildFixQueue(P, null), ranEmpty = buildFixQueue(P, []);
  expect(unindexed).toMatchObject({ indexed: false, walk: [] });
  expect(ranEmpty).toMatchObject({ indexed: true, walk: [] });
  // The non-walk queues do not depend on the index run — they are still built.
  expect(unindexed.move.map(m => m.adID)).toEqual(["sample-store.example"]);
});

test("unclassified error (2026-12-15): one Metadata Update card; Blocked rows never get one", () => {
  const err = [{ stepName: "Metadata Update", status: "Failed", errorMessage: "Lifecycle commit rejected: revision token mismatch after 3 attempts" }];
  const P5 = parse([
    row({ AdID: "sample-store.example", Status: "Processing" }),
    row({ AdID: "sample-store.example", Status: "Blocked on Merchant" }),
  ]);
  const q = buildFixQueue(P5, [
    pi("sample-store.example", [], { failedSteps: err } as Partial<PiRow>),
    pi("sample-store.example", [], { failedSteps: err } as Partial<PiRow>),
  ]);
  expect(q.manual.filter(m => m.action === "metadata_unclassified").map(m => m.adID)).toEqual(["sample-store.example"]);
  expect(q.manual[0].why).toMatch(/Lifecycle commit rejected/);
  expect(q.afterRetry).toEqual([]);
});
