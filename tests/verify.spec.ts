/**
 * tests/verify.spec.ts
 *
 * Unit tests for the DOUBLE VERIFICATION layer (2026-08-21).
 *
 * A failure needs TWO agreeing sources. The live anchor case is `babeereshinee-com`,
 * whose "Step Failure Reasons" block carries two entries while "Failed Steps" reads (1):
 * one of the two is real (its own row reads Failed) and one is a FALSE ERROR (the
 * milestone's sibling step succeeded, so the portal shows it green).
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 */

// Pins: OPERATING-RULES.md §3 (Double verification — confirmed / stale (FALSE ERROR) / disputed /
// unverified; 'stale NEVER removes a row from failedSteps'; attempt integrity with a 6h gap) and
// §0. Modules: verify.ts (verifyFailures, attemptEvidence, isFalseError, claimFor, claimList,
// verificationCell), product-index.ts (analyzeSteps wiring, stepToFix, stepHealth,
// primaryFailedStep, verifiedFailedSteps, falseErrorSteps, verificationVerdict) and
// mcp-validation.ts (Verification sheet, Failure Rollup, shared onboarding columns).
// Reading order: the anchor payload, then the rule describes, then the wiring and workbook.
import { test, expect } from "@playwright/test";
import * as XLSX from "xlsx";
import {
  verifyFailures, attemptEvidence, isFalseError, claimFor, claimList, verificationCell,
  type VerifyStep, type VerifyInput,
} from "../tools/modules/verify";
import {
  analyzeSteps, stepToFix, stepHealth, primaryFailedStep, verifiedFailedSteps,
  falseErrorSteps, verificationVerdict, type PiRow, type StepIssue,
} from "../tools/modules/product-index";
import { categorize, buildOutputExcel, type ParsedResult } from "../tools/modules/mcp-validation";
import { partSheet, mergedSheetOf, readSheetPart } from "../tools/modules/mcp-validation";

// Fixture builder for one step-table row as verify.ts sees it (status, success flag, error
// text from the sticky 'Step Failure Reasons' map, timings).
const step = (over: Partial<VerifyStep> & { name: string }): VerifyStep => ({
  key: over.key ?? over.name, status: "Success", error: "", ...over,
});

// Fixture builder for a verifyFailures input; rollupFailed = the portal's 'Failed Steps' list.
const run = (over: Partial<VerifyInput> & { steps: VerifyStep[] }): VerifyInput =>
  ({ rollupFailed: [], ...over });

// ── The live payload: babeereshinee-com, read off the portal 2026-08-21 ─────────
//
//   Step Failure Reasons          collectionIngestion  · productIndexCreation
//   Failed Steps (1)              Enrichment Stage 2 status: Failed
//   Overall Time Elapsed          8.56 mins   (the step table sums 4.90)
//   Onboarding Start Time         Jun 24, 2026   (the earliest step ran Aug 20)

// Day prefix for the latest attempt's timestamps. The anchor payload below mixes three
// attempts (June header start, a July enrichment step, Aug 20/21 steps) on purpose.
const AUG20 = "2026-08-20T";
const babeereshinee = (): VerifyInput => run({
  headerStartAt: "2026-06-24T15:09:00Z",
  readinessEnrichment: "Failed",
  rollupFailed: [{ name: "Enrichment Stage 2 status", text: "Enrichment Stage 2 status: Failed" }],
  steps: [
    step({ name: "Webhook Registration", key: "webhookRegistration", elapsedSec: 0.036,
           startAt: `${AUG20}13:05:53Z`, endAt: `${AUG20}13:05:53Z` }),
    step({ name: "Product Ingestion", key: "productIngestion", elapsedSec: 232.808,
           startAt: `${AUG20}13:01:27Z`, endAt: `${AUG20}13:05:20Z` }),
    step({ name: "Collection Ingestion", key: "collectionIngestion", status: "Failed",
           success: false, error: "Value cannot be null. (Parameter 'source')", elapsedSec: 3.479,
           startAt: "2026-08-21T12:28:47Z", endAt: "2026-08-21T12:28:51Z" }),
    // The reason map still carries June's index failure; the vectorindex sibling has since
    // succeeded, so the portal's Product Index pill is GREEN.
    step({ name: "Product Index Creation", key: "productIndexCreation", status: "Failed",
           success: false,
           error: "Index creation failed for advertiser babeereshinee-com: no available index resources in any region. Exhausted regions: westus2, eastus2, northeurope." }),
    step({ name: "VectorIndex Product Index Creation", key: "milvusProductIndexCreation", success: true,
           elapsedSec: 0.595, startAt: `${AUG20}13:05:24Z`, endAt: `${AUG20}13:05:24Z` }),
    step({ name: "VectorIndex Collection Index Creation", key: "milvusCollectionIndexCreation", success: true,
           elapsedSec: 0.203, startAt: `${AUG20}13:05:24Z`, endAt: `${AUG20}13:05:25Z` }),
    step({ name: "Search Configuration", key: "searchConfig", elapsedSec: 0.036,
           startAt: `${AUG20}13:05:25Z`, endAt: `${AUG20}13:05:25Z` }),
    step({ name: "Brand Voice Configuration", key: "brandVoiceConfig",
           startAt: `${AUG20}13:05:25Z`, endAt: `${AUG20}13:05:25Z` }),
    step({ name: "Shop Policies Configuration", key: "shopPoliciesConfig", elapsedSec: 27.840,
           startAt: `${AUG20}13:05:25Z`, endAt: `${AUG20}13:05:53Z` }),
    step({ name: "Client Configuration", key: "clientConfig", elapsedSec: 0.051,
           startAt: `${AUG20}13:05:53Z`, endAt: `${AUG20}13:05:53Z` }),
    step({ name: "Set Configs on CosmosDB", key: "cosmosDBOnboarding", elapsedSec: 28.687,
           startAt: `${AUG20}13:05:25Z`, endAt: `${AUG20}13:05:53Z` }),
    // Ran a MONTH before the rest of the run — its Success is from an older attempt.
    step({ name: "Enrichment Pipeline", key: "enrichment", elapsedSec: 0.076,
           startAt: "2026-07-16T10:48:16Z", endAt: "2026-07-16T10:48:16Z" }),
    step({ name: "Entry Point Creation", key: "entryPointCreation", status: "Skipped" }),
    step({ name: "Metadata Update", key: "metadataUpdate", elapsedSec: 0.047,
           startAt: `${AUG20}13:05:54Z`, endAt: `${AUG20}13:05:54Z` }),
  ],
});

// ── The anchor case ────────────────────────────────────────────────────────────

// Scenario: the anchor payload end to end. Guards: the sticky reason map turning a superseded
// failure into a reported blocker, and the header's start time/elapsed being read as one run.
test.describe("babeereshinee-com — the two Step Failure Reasons are NOT both real", () => {
  // Reason + own Failed status agree => confirmed.
  test("Collection Ingestion is CONFIRMED — its own row reads Failed", () => {
    const c = claimFor(verifyFailures(babeereshinee()), "Collection Ingestion");
    expect(c?.verdict).toBe("confirmed");
    expect(c?.sources).toContain("reason");
    expect(c?.sources).toContain("status");
    expect(c?.text).toContain("Value cannot be null");
  });

  // Reason contradicted by the VectorIndex sibling's success => stale (FALSE ERROR), sibling named.
  test("Product Index Creation is a FALSE ERROR — the vectorindex sibling succeeded", () => {
    const c = claimFor(verifyFailures(babeereshinee()), "Product Index Creation");
    expect(c?.verdict).toBe("stale");
    expect(c?.evidence).toMatch(/FALSE ERROR/);
    expect(c?.evidence).toContain("VectorIndex Product Index Creation");
  });

  // Rollup entry backed by Readiness 'Failed' => confirmed (single step source, readiness evidence).
  test("the Enrichment Stage 2 rollup entry is CONFIRMED by the Readiness tab", () => {
    const c = claimFor(verifyFailures(babeereshinee()), "Enrichment Stage 2 status");
    expect(c?.verdict).toBe("confirmed");
    expect(c?.sources).toEqual(["rollup"]);
    expect(c?.evidence).toContain("readiness");
  });

  // Totals: 2 confirmed, 1 false, 0 disputed, reflected in the verdict text.
  test("one real blocker, one false error — the counts say so", () => {
    const r = verifyFailures(babeereshinee());
    expect(r.confirmed).toBe(2);      // Collection Ingestion + Enrichment Stage 2
    expect(r.stale).toBe(1);          // Product Index Creation
    expect(r.disputed).toBe(0);
    expect(r.verdict).toMatch(/2 confirmed/);
    expect(r.verdict).toMatch(/1 FALSE/);
  });

  // Timestamps cluster into >1 attempt; the July enrichment step is flagged as from an older attempt.
  test("the payload is reported as multi-attempt, not as one run", () => {
    const a = verifyFailures(babeereshinee()).attempt;
    expect(a.attempts).toBeGreaterThan(1);
    expect(a.staleSteps.map(s => s.step)).toContain("Enrichment Pipeline");
    expect(a.note).toMatch(/attempt windows/);
  });

  // The header's Onboarding Start Time (June) dates attempt 1, not this run.
  test('the header "Onboarding Start Time" is flagged as dating an earlier attempt', () => {
    const a = verifyFailures(babeereshinee()).attempt;
    expect(a.headerStartStale).toBe(true);
    expect(a.note).toMatch(/dates attempt 1/);
  });

  // elapsedAllSecs sums every step; elapsedLatestSecs is only the newest attempt.
  test("Overall Time Elapsed sums every attempt — the newest one alone is smaller", () => {
    const a = verifyFailures(babeereshinee()).attempt;
    // 4.90 mins across all steps; the lone Aug-21 Collection Ingestion retry is 3.479s.
    expect(a.elapsedAllSecs).toBeCloseTo(293.782, 2);
    expect(a.elapsedLatestSecs).toBeCloseTo(3.479, 2);
    expect(a.note).toMatch(/Overall Time Elapsed/);
  });
});

// ── The rule, in both directions ───────────────────────────────────────────────

// Scenario: a reason vs the step's own current status. Guards: a leftover reason on a step that
// now succeeds being chased, and a still-failing step ever being called stale.
test.describe("a reason contradicted by the step's own status is a FALSE ERROR", () => {
  // success:true + leftover reason => stale.
  test('"Product Ingestion Success" makes its leftover reason stale — the user rule', () => {
    const r = verifyFailures(run({ steps: [
      step({ name: "Product Ingestion", key: "productIngestion", success: true,
             error: "Shopify StoreFront API error: 401 UNAUTHORIZED" }),
    ] }));
    expect(r.stale).toBe(1);
    expect(r.confirmed).toBe(0);
    expect(isFalseError(r, "Product Ingestion")).toBe(true);
    expect(claimFor(r, "Product Ingestion")?.evidence).toMatch(/current status is Success/);
  });

  // Reason on a step still Failed => confirmed.
  test("a reason on a step that still reads Failed is NEVER called stale", () => {
    const r = verifyFailures(run({ steps: [
      step({ name: "Product Ingestion", key: "productIngestion", status: "Failed", success: false,
             error: "Shopify StoreFront API error: 401 UNAUTHORIZED" }),
    ] }));
    expect(r.confirmed).toBe(1);
    expect(r.stale).toBe(0);
    expect(isFalseError(r, "Product Ingestion")).toBe(false);
  });

  // No reasons and clean statuses => no claims; verdict says so in words.
  test("a clean step with no reason makes no claim at all", () => {
    const r = verifyFailures(run({ steps: [
      step({ name: "Metadata Update", key: "metadataUpdate", success: true }),
      step({ name: "Client Configuration", key: "clientConfig" }),
    ] }));
    expect(r.claims).toHaveLength(0);
    expect(r.verdict).toBe("No failure claims");
  });
});

// Scenario: the rollup and the step table disagree. Guards: a disputed claim being reported as a
// FALSE ERROR (the 2026-08-17 bug of dropping real failures); the tie goes to a human.
test.describe("rollup vs step status — DISPUTED, and the count is left alone", () => {
  // Rollup Failed + step Success => disputed, not stale.
  test("rollup says Failed while the step reads Success → disputed, not stale", () => {
    const r = verifyFailures(run({
      rollupFailed: [{ name: "ProductIngestion", text: "ProductIngestion (Shopify 401)" }],
      steps: [step({ name: "Product Ingestion", key: "productIngestion", success: true })],
    }));
    expect(r.disputed).toBe(1);
    expect(r.stale).toBe(0);
    // A disputed claim must NOT be reported as a false error — that is what would
    // re-open the 2026-08-17 bug of silently dropping real failures.
    expect(isFalseError(r, "Product Ingestion")).toBe(false);
    expect(claimFor(r, "Product Ingestion")?.evidence).toMatch(/DISPUTED/);
  });

  // Rollup + step status both Failed => confirmed.
  test("rollup + status agreeing is confirmed", () => {
    const r = verifyFailures(run({
      rollupFailed: [{ name: "CollectionIngestion", text: "CollectionIngestion (null source)" }],
      steps: [step({ name: "Collection Ingestion", key: "collectionIngestion", status: "Failed" })],
    }));
    expect(r.confirmed).toBe(1);
  });

  // Rollup entry with no step row to check => unverified (kept, not dropped).
  test("a rollup entry with no step row is UNVERIFIED — never confirmed, never dropped", () => {
    const r = verifyFailures(run({
      rollupFailed: [{ name: "Advertiser eligibility check", text: "Advertiser eligibility check: NotEligible" }],
      steps: [step({ name: "Metadata Update", key: "metadataUpdate" })],
    }));
    expect(r.unverified).toBe(1);
    expect(r.confirmed).toBe(0);
    expect(claimList(r, "unverified")).toContain("Advertiser eligibility check");
  });
});

// Scenario: supersede pairs (productIndexCreation <-> milvusProductIndexCreation).
// Guards: sibling logic firing in only one direction, when both fail, or across unrelated steps.
test.describe("supersede pairs — either sibling succeeding makes the other's error history", () => {
  test("vectorindex success supersedes a productIndexCreation failure", () => {
    const r = verifyFailures(run({ steps: [
      step({ name: "Product Index Creation", key: "productIndexCreation", status: "Failed",
             success: false, error: "no available index resources" }),
      step({ name: "VectorIndex Product Index Creation", key: "milvusProductIndexCreation", success: true }),
    ] }));
    expect(r.stale).toBe(1);
    expect(r.confirmed).toBe(0);
  });

  test("it works the other way round too", () => {
    const r = verifyFailures(run({ steps: [
      step({ name: "Product Index Creation", key: "productIndexCreation", success: true }),
      step({ name: "VectorIndex Product Index Creation", key: "milvusProductIndexCreation",
             status: "Failed", success: false, error: "failed to validate storage resources" }),
    ] }));
    expect(r.stale).toBe(1);
  });

  test("BOTH failing stays a real, confirmed failure — no sibling to supersede it", () => {
    const r = verifyFailures(run({ steps: [
      step({ name: "Product Index Creation", key: "productIndexCreation", status: "Failed",
             success: false, error: "no available index resources" }),
      step({ name: "VectorIndex Product Index Creation", key: "milvusProductIndexCreation",
             status: "Failed", success: false, error: "failed to validate storage resources" }),
    ] }));
    expect(r.stale).toBe(0);
    expect(r.confirmed).toBe(2);
  });

  test("unrelated steps never supersede each other", () => {
    const r = verifyFailures(run({ steps: [
      step({ name: "Product Ingestion", key: "productIngestion", status: "Failed",
             success: false, error: "Shopify 401" }),
      step({ name: "Metadata Update", key: "metadataUpdate", success: true }),
    ] }));
    expect(r.stale).toBe(0);
    expect(r.confirmed).toBe(1);
  });
});

// Scenario: the Enrichment Stage 2 rollup entry cross-checked against the Readiness tab (the
// authority for enrichment, §4).
test.describe("Enrichment Stage 2 — cross-checked against the Readiness tab", () => {
  // Input: a Stage 2 rollup failure with the given Readiness enrichment value.
  const e2 = (readinessEnrichment: string) => verifyFailures(run({
    readinessEnrichment,
    rollupFailed: [{ name: "Enrichment Stage 2 status", text: "Enrichment Stage 2 status: Failed" }],
    steps: [step({ name: "Metadata Update", key: "metadataUpdate" })],
  }));

  // Readiness Failed => confirmed.
  test("Readiness also says Failed → confirmed", () => {
    expect(e2("Failed").confirmed).toBe(1);
  });

  // Readiness Completed => disputed, Readiness named as authority.
  test("Readiness says Completed → disputed, and the Readiness tab is named as the authority", () => {
    const r = e2("Completed");
    expect(r.disputed).toBe(1);
    expect(claimFor(r, "Enrichment Stage 2 status")?.evidence).toMatch(/Readiness tab is the authority/);
  });

  // Readiness blank => unverified, 'UNKNOWN, not fine'.
  test("Readiness returned nothing → UNVERIFIED, explicitly not \"fine\"", () => {
    const r = e2("");
    expect(r.unverified).toBe(1);
    expect(claimFor(r, "Enrichment Stage 2 status")?.evidence).toMatch(/UNKNOWN, not/);
  });
});

// Scenario: states where only one source can speak. Guards §0: a Skipped / in-progress step
// with a leftover reason, or a status-only failure, resolved into confirmed or stale; missing
// timestamps read as 'single attempt'.
test.describe("UNKNOWN is never resolved into a verdict", () => {
  test("a Skipped step with a leftover reason is unverified, not stale and not failed", () => {
    const r = verifyFailures(run({ steps: [
      step({ name: "Entry Point Creation", key: "entryPointCreation", status: "Skipped",
             error: "entry point template missing" }),
    ] }));
    expect(r.unverified).toBe(1);
    expect(r.stale).toBe(0);
    expect(r.confirmed).toBe(0);
  });

  test("an in-progress step with a leftover reason is unverified", () => {
    const r = verifyFailures(run({ steps: [
      step({ name: "Enrichment Completion", key: "enrichmentCompletion", status: "Started",
             error: "previous run timed out" }),
    ] }));
    expect(r.unverified).toBe(1);
  });

  test("a status-only failure with no reason text is unverified — one source is a claim", () => {
    const r = verifyFailures(run({ steps: [
      step({ name: "Search Configuration", key: "searchConfig", status: "Failed" }),
    ] }));
    expect(r.unverified).toBe(1);
    expect(r.confirmed).toBe(0);
    expect(claimFor(r, "Search Configuration")?.evidence).toMatch(/only the step's own status/);
  });

  test("no timestamps anywhere reports attempt history as UNKNOWN, not single-attempt", () => {
    const a = attemptEvidence([step({ name: "Metadata Update", key: "metadataUpdate" })]);
    expect(a.attempts).toBe(0);
    expect(a.note).toMatch(/UNKNOWN, not single-attempt/);
    expect(a.staleSteps).toHaveLength(0);
  });
});

// Scenario: attempt clustering by time gap. Guards: false 'older attempt' flags inside one
// burst, and older steps not being aged / named when the gap exceeds the window.
test.describe("attempt clustering", () => {
  test("one burst of steps is ONE attempt with nothing stale", () => {
    const a = attemptEvidence([
      step({ name: "A", startAt: `${AUG20}13:00:00Z`, endAt: `${AUG20}13:00:10Z` }),
      step({ name: "B", startAt: `${AUG20}13:00:10Z`, endAt: `${AUG20}13:01:00Z` }),
    ], `${AUG20}13:00:00Z`);
    expect(a.attempts).toBe(1);
    expect(a.staleSteps).toHaveLength(0);
    expect(a.headerStartStale).toBe(false);
    expect(a.note).toBe("");
  });

  test("a gap larger than the window starts a new attempt and ages the older step", () => {
    const a = attemptEvidence([
      step({ name: "Old", startAt: "2026-07-16T10:48:16Z", endAt: "2026-07-16T10:48:16Z" }),
      step({ name: "New", startAt: `${AUG20}13:00:00Z`, endAt: `${AUG20}13:00:10Z` }),
    ]);
    expect(a.attempts).toBe(2);
    expect(a.staleSteps).toHaveLength(1);
    expect(a.staleSteps[0].step).toBe("Old");
    expect(a.staleSteps[0].ageHours).toBeGreaterThan(24 * 30);
  });

  test("a step from an older attempt has that named in its claim evidence", () => {
    const r = verifyFailures(run({ steps: [
      step({ name: "Old Failure", key: "oldFailure", status: "Failed", success: false,
             error: "boom", startAt: "2026-07-16T10:48:16Z", endAt: "2026-07-16T10:48:16Z" }),
      step({ name: "New", key: "new", startAt: `${AUG20}13:00:00Z`, endAt: `${AUG20}13:00:10Z` }),
    ] }));
    expect(claimFor(r, "Old Failure")?.evidence).toMatch(/from an earlier attempt/);
    expect(claimFor(r, "Old Failure")?.ageHours).toBeGreaterThan(24 * 30);
  });
});

// Scenario: the audit cell text. Guards: an empty report reading as a pass.
test.describe("read-out helpers", () => {
  test("the audit cell names every claim, its sources and the evidence", () => {
    const cell = verificationCell(verifyFailures(babeereshinee()));
    expect(cell).toMatch(/CONFIRMED · Collection Ingestion/);
    expect(cell).toMatch(/STALE · Product Index Creation/);
    expect(cell).toMatch(/ATTEMPTS ·/);
  });

  test("an empty report reads as nothing to verify, not as a pass", () => {
    expect(verificationCell(verifyFailures(run({ steps: [] })))).toBe("No failure claims — nothing to verify");
  });
});

// ── Wiring: analyzeSteps must attach the report without moving any count ───────

// Scenario: analyzeSteps attaches the verify report without moving counts. Fixture: the anchor
// merchant's relevant steps as raw onboarding-summary JSON.
test.describe("analyzeSteps wiring", () => {
  const payload = {
    onboardingSummary: {
      steps: {
        productIngestion: { stepName: "Product Ingestion", success: true, elapsedTimeSeconds: 232.808,
                            startTimestamp: `${AUG20}13:01:27Z`, endTimestamp: `${AUG20}13:05:20Z` },
        collectionIngestion: { stepName: "Collection Ingestion", success: false,
                               errorMessage: "Value cannot be null. (Parameter 'source')",
                               elapsedTimeSeconds: 3.479,
                               startTimestamp: "2026-08-21T12:28:47Z", endTimestamp: "2026-08-21T12:28:51Z" },
        productIndexCreation: { stepName: "Product Index Creation", success: false,
                                errorMessage: "Index creation failed for advertiser babeereshinee-com: no available index resources in any region." },
        milvusProductIndexCreation: { stepName: "VectorIndex Product Index Creation", success: true,
                                      elapsedTimeSeconds: 0.595,
                                      startTimestamp: `${AUG20}13:05:24Z`, endTimestamp: `${AUG20}13:05:24Z` },
      },
    },
    onboardingOverallStatus: { failedSteps: ["Enrichment Stage 2 status: Failed"], missingSteps: [] },
  };

  // The report rides on the analysis and marks Product Index Creation stale.
  test("the report rides along on the analysis", () => {
    const a = analyzeSteps(payload, "Failed");
    expect(a.verify).toBeTruthy();
    expect(a.verify!.stale).toBe(1);
    expect(claimFor(a.verify, "Product Index Creation")?.verdict).toBe("stale");
  });

  // failedSteps keeps all three entries; each carries its verified label (§3: stale never removes).
  test("failedSteps is UNCHANGED — a stale claim is labelled, never dropped from the list", () => {
    const a = analyzeSteps(payload, "Failed");
    const names = a.failedSteps.map(s => s.stepName).sort();
    expect(names).toEqual(["Collection Ingestion", "Enrichment Stage 2 status", "Product Index Creation"]);
    expect(a.failedSteps.find(s => s.stepName === "Product Index Creation")?.verified).toBe("stale");
    expect(a.failedSteps.find(s => s.stepName === "Collection Ingestion")?.verified).toBe("confirmed");
  });
});

// ── What the merchant is told to go fix ───────────────────────────────────────

// A PiRow for a Fully Onboarded, green merchant whose test failed (the fix-step helpers read it).
const piRow = (over: Partial<PiRow> & { adID: string }): PiRow => ({
  verdict: "pass", statusLabel: "Success", errorDetails: "",
  failedSteps: [], skippedSteps: [], missingRequired: [], allSteps: [],
  readinessEnrichmentStatus: "Completed", testStatus: "fail",
  onboardingFully: true, onboardingStatusDetail: "status: Fully Onboarded",
  ...over,
} as PiRow);

// Fixture builder: a failed StepIssue with an optional verification label.
const failed = (stepName: string, verified?: StepIssue["verified"], errorMessage = "boom"): StepIssue =>
  ({ stepName, status: "Failed", errorMessage, verified });

// Scenario: 'Step to Fix' and 'Step Health' with one false and one real failure.
// Guards: a false error presented as the step to fix, or a false-only merchant reading 'Clean'.
test.describe("a FALSE error is never presented as the step to fix", () => {
  const r = piRow({
    adID: "x",
    failedSteps: [failed("Product Index Creation", "stale", "no index resources"),
                  failed("Collection Ingestion", "confirmed", "Value cannot be null")],
  });

  // The real failure is the step to fix; the excluded false error is mentioned, not counted as 'more'.
  test("Step to Fix points at the real failure and says what it excluded", () => {
    expect(primaryFailedStep(r)?.stepName).toBe("Collection Ingestion");
    expect(stepToFix(r)).toContain("Collection Ingestion");
    expect(stepToFix(r)).toContain("1 false error excluded");
    expect(stepToFix(r)).not.toContain("+1 more failed");
  });

  // Health text separates verified and false; no verify report attached => 'Not verified'.
  test("Step Health separates verified failures from false ones", () => {
    expect(stepHealth(r)).toBe("1 failed · 1 false");
    expect(verifiedFailedSteps(r)).toHaveLength(1);
    expect(falseErrorSteps(r)).toHaveLength(1);
    expect(verificationVerdict(r)).toBe("Not verified");   // no report attached on this fixture
  });

  // Only false errors => says so, and still names the step (the portal shows it red).
  test("a merchant whose ONLY failure is false still says so — never 'Clean'", () => {
    const only = piRow({ adID: "y", failedSteps: [failed("Product Index Creation", "stale")] });
    expect(stepHealth(only)).toBe("1 false (no real failure)");
    // …and it must still name a step to fix rather than reading empty on a merchant the
    // portal shows red.
    expect(stepToFix(only)).toContain("Product Index Creation");
  });

  // Disputed stays the step to fix — the tie is not broken silently.
  test("a DISPUTED failure is still the step to fix — the tie is not silently broken", () => {
    const d = piRow({ adID: "z", failedSteps: [failed("Product Ingestion", "disputed", "Shopify 401")] });
    expect(primaryFailedStep(d)?.stepName).toBe("Product Ingestion");
    expect(stepHealth(d)).toBe("1 failed");
    expect(stepToFix(d)).not.toContain("false error");
  });
});

// ── The workbook ──────────────────────────────────────────────────────────────

// Scenario: the workbook. Fixture: 'mixed' carries one confirmed and one false failure from a real
// analyzeSteps payload (completion UNKNOWN so it stays on the Failure Rollup); 'clean' has none.
test.describe("Verification sheet", () => {
  // Default row: in-scope Shipped MCP merchant, all readiness green.
  const mkRow = (AdID: string) => ({
    AdID, Status: "Shipped", Experience: "MCP", CosmosMetadata: '{"isEligible":"Eligible"}', SafetyCheckStatus: "Safe",
    EnrichmentStage2Status: "Completed", IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True",
  });
  const parse = (rows: Record<string, string>[]): ParsedResult =>
    categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });

  // Builds the workbook for the two-merchant fixture.
  const build = async () => {
    const a = analyzeSteps({
      onboardingSummary: {
        steps: {
          collectionIngestion: { stepName: "Collection Ingestion", success: false,
                                 errorMessage: "Value cannot be null. (Parameter 'source')" },
          productIndexCreation: { stepName: "Product Index Creation", success: false,
                                  errorMessage: "no available index resources in any region" },
          milvusProductIndexCreation: { stepName: "VectorIndex Product Index Creation", success: true },
        },
      },
      onboardingOverallStatus: { failedSteps: [], missingSteps: [] },
    });
    const rows = [mkRow("mixed"), mkRow("clean")];
    const piRows: PiRow[] = [
      // The verdict comes from its own payload (no isCompletedSuccessfully ⇒ UNKNOWN), not the
      // helper's Fully-Onboarded default: since 2026-09-11 a completed merchant's failed steps
      // leave the Failure Rollup's blast radius, and this test is about verified vs false.
      piRow({ adID: "mixed", verdict: "failed", statusLabel: "Failed",
              failedSteps: a.failedSteps, allSteps: a.allSteps, verify: a.verify,
              onboardingFully: a.onboardingFully, onboardingStatusDetail: a.onboardingStatusDetail }),
      piRow({ adID: "clean" }),
    ];
    return XLSX.read(await buildOutputExcel(parse(rows), piRows, null), { type: "buffer" });
  };

  // Verification lists disagreements only (FALSE ERROR here); confirmed claims are counted, not listed.
  test("the sheet lists the disagreements; a CONFIRMED claim is counted, not listed (2026-12-02)", async () => {
    const wb = await build();
    expect(wb.SheetNames).toContain(mergedSheetOf("Verification"));
    expect(readSheetPart(wb, "Verification")[0]?.length, "its header survives the merge").toBeGreaterThan(0);
    const rows = XLSX.utils.sheet_to_json<Record<string, string>>(partSheet(wb, "Verification"));
    const pic = rows.find(r => r.Step === "Product Index Creation")!;
    expect(pic.Verdict).toBe("FALSE ERROR");
    expect(pic.Evidence).toContain("VectorIndex Product Index Creation");
    expect(rows.find(r => r.Step === "Collection Ingestion"), "a confirmed claim is not a disagreement").toBeUndefined();
  });

  // A merchant with no claims still has a 'NOT VERIFIED — UNKNOWN, not clean' row.
  test("a merchant with no claims still gets a row — absence is never ambiguous", async () => {
    const wb = await build();
    const rows = XLSX.utils.sheet_to_json<Record<string, string>>(partSheet(wb, "Verification"));
    const clean = rows.find(r => r.adID === "clean")!;
    expect(clean.Verdict).toBe("NOT VERIFIED");
    expect(clean.Evidence).toContain("UNKNOWN, not clean");
  });

  // Failure Rollup: verified count, false errors excluded, and the portal's raw count side by side.
  test("the Failure Rollup counts verified failures and keeps the portal's raw number", async () => {
    const wb = await build();
    const rows = XLSX.utils.sheet_to_json<Record<string, number | string>>(partSheet(wb, "Failure Rollup"));
    const pic = rows.find(r => r["Step Name"] === "Product Index Creation")!;
    expect(pic["Merchants Failing (verified)"]).toBe(0);
    expect(pic["False Errors (excluded)"]).toBe(1);
    expect(pic["Reported by portal"]).toBe(1);
    const ci = rows.find(r => r["Step Name"] === "Collection Ingestion")!;
    expect(ci["Merchants Failing (verified)"]).toBe(1);
    expect(ci["False Errors (excluded)"]).toBe(0);
  });

  // The shared onboarding block (Verification, False Errors, Attempt Integrity) is on other sheets.
  test("the verification columns ride on the shared onboarding block of every sheet", async () => {
    const wb = await build();
    for (const name of ["Test Failed", "Product_Index_Failures_List"]) {
      const aoa = XLSX.utils.sheet_to_json<string[]>(partSheet(wb, name), { header: 1, blankrows: false });
      expect(aoa[0], `${name} is missing the verification columns`).toContain("Verification");
      expect(aoa[0]).toContain("False Errors (verified stale)");
      expect(aoa[0]).toContain("Attempt Integrity");
    }
  });

  // No header duplication or row overflow on the sheets that gained the block.
  test("no column drifted on the sheets the new block was added to", async () => {
    const wb = await build();
    for (const name of ["Verification", "Onboarding Failures", "Failure Rollup", "Test Failed"]) {
      const aoa = XLSX.utils.sheet_to_json<string[]>(partSheet(wb, name), { header: 1, blankrows: false });
      const width = aoa[0].length;
      for (const r of aoa.slice(1))
        expect(r.length, `${name}: row ${r[0]} has ${r.length} cells, header has ${width}`).toBeLessThanOrEqual(width);
      expect(new Set(aoa[0]).size, `${name} has a duplicated column label`).toBe(width);
    }
  });
});
