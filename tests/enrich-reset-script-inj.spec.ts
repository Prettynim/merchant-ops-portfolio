/**
 * tests/enrich-reset-script-inj.spec.ts — two old open questions answered by ops (2026-12-24):
 *  · Reset config = "Link + checklist": a stale enrichment stage a retrigger will not clear (tried once, or Enrichment reads
 *    Completed) is the `enrich_reset` checklist card, not the "contact the Enrichment team" card.
 *  · Enable Script Injection (no portal key) = "Yes, Script email": a source of the Script email card — still mailed only
 *    when IsJSEnabled is explicitly false.
 */
import { test, expect } from "@playwright/test";
import { buildFixQueue, categorize, type ParsedResult } from "../tools/modules/mcp-validation";
import { EXPECTED_STEPS, parseEnrichmentTab, type PiRow } from "../tools/modules/product-index";

type Row = Record<string, string>;
const row = (o: Partial<Row> & { AdID: string }): Row => ({ Experience: "MCP", Platform: "Shopify", ReadinessRead: "Yes",
  CosmosMetadata: JSON.stringify({ isEligible: "Eligible", status: "Onboarded", clarityProjectId: "p1" }), SafetyCheckStatus: "Safe",
  EnrichmentStage2Status: "NotStarted", IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True", IsJSEnabled: "True", ...o } as Row);
const P = (rows: Row[]): ParsedResult => categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });
const base = (adID: string, o: Partial<PiRow> = {}): PiRow => ({ adID, verdict: "pass", statusLabel: "Partial", errorDetails: "",
  skippedSteps: [], failedSteps: [], missingRequired: [], readinessEnrichmentStatus: "",
  allSteps: EXPECTED_STEPS.map(e => ({ stepName: e.label, status: "Success", errorMessage: "" })),
  discussionRead: true, manualTriggers: [], webhookVerdict: "registered", onboardingFully: false, ...o } as unknown as PiRow);

// 68qerr-s0's shape: Stage 1 failed BEFORE the index last completed ⇒ stale.
const stage = (currentStatus: string, extra: Record<string, unknown> = {}) =>
  ({ currentStatus, completedCount: 0, failedCount: 0, timingMetrics: { valueKind: "Object" }, ...extra });
const STALE_TAB = (adId: string) => parseEnrichmentTab({ adId, stage1Status: "Failed", stage1FailureReason: "No catalog source (Azure Search or VectorIndex) found",
  stage2Status: "NotStarted", stage3Status: "NotStarted", overallEnrichmentStatus: "Failed", currentEnrichmentStage: "Stage 1",
  overallStatusJson: { "stage 1": stage("Failed", { failedCount: 1, lastFailedAt: "2026-11-13T09:40:04.361031", failureReason: "No catalog source (Azure Search or VectorIndex) found" }),
    "stage 2": stage("NotStarted"), "stage 3": stage("NotStarted") } });
const staleRow = (adID: string, o: Partial<PiRow> = {}) => base(adID, { enrichTab: STALE_TAB(adID),
  allSteps: [...EXPECTED_STEPS.map(e => ({ stepName: e.label, status: "Success", errorMessage: "" })),
    { stepName: "VectorIndex Product Index Creation", status: "Completed", errorMessage: "", endAt: "2026-11-13T19:59:58Z" }], ...o } as Partial<PiRow>);

test("stale enrichment: never retriggered ⇒ the one-retrigger card; retriggered before ⇒ the reset checklist card, not 'contact the team'", () => {
  const A = "sample-store.example", B = "sample-store.example";
  const q = buildFixQueue(P([row({ AdID: A, Status: "Shipped" }), row({ AdID: B, Status: "Shipped" })]), [
    staleRow(A), staleRow(B, { manualTriggers: [{ step: "Enrichment", at: "2026-12-01T00:00:00Z", by: "x" }] } as any)], new Date());
  expect(q.manual.filter(m => m.action === "enrich_stale").map(m => m.adID)).toEqual([A]);
  expect(q.notices.filter(n => n.card === "enrich_reset").map(n => n.adID)).toEqual([B]);
  expect(q.notices.some(n => n.adID === B && n.card === "enrich_escalate")).toBe(false);
  // Still recorded for the escalation list (the reset failing ⇒ the Enrichment team).
  expect(q.afterRetry.some(x => x.adID === B && x.step === "Enrichment")).toBe(true);
});

test("Enable Script Injection (no portal key) feeds the Script email — only when IsJSEnabled is explicitly false", () => {
  const OFF = "sample-store.example", ON = "sample-store.example";
  const gap = (adID: string) => base(adID, { verdict: "failed", missingRequired: ["Enable Script Injection"],
    allSteps: EXPECTED_STEPS.map(e => ({ stepName: e.label, status: "Success", errorMessage: "" })) } as Partial<PiRow>);
  const q = buildFixQueue(P([row({ AdID: OFF, Status: "Processing", IsJSEnabled: "False" }), row({ AdID: ON, Status: "Processing", IsJSEnabled: "True" })]),
    [gap(OFF), gap(ON)], new Date());
  const walkOutside = (a: string) => q.walk.find(w => w.adID === a)?.outside ?? [];
  expect(walkOutside(OFF).join(" ")).toMatch(/Enable Script Injection/);
  const notes = q.notices.filter(n => n.card === "script_email");
  expect(notes.map(n => n.adID)).toEqual([OFF]);
  expect(notes[0].text).toMatch(/Enable Script Injection \(no portal key\)/);
});
