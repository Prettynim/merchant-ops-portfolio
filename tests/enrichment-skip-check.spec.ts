/**
 * Enrichment Skipped — is the skip hiding an INDEX block or an Enrichment-tab Stage failure?
 * (2026-11-23, ops). `enrichSkipCheck()` reads the onboarding payload (`indexBlockOf`, the same
 * rule `enrichmentStallOf` uses) and the MerchantPortal Enrichment tab
 * (`/portal-api/merchants/enrichment-config`). Fixtures are trimmed from live payloads read 2026-11-23.
 *
 * Rule: OPERATING-RULES.md §4 "Enrichment Skipped — index block or a Stage failure?". Module:
 * tools/modules/product-index.ts — parseEnrichmentTab (the per-merchant Enrichment tab payload),
 * enrichSkipCheck (first match: UNKNOWN payload → INDEX BLOCKED → UNKNOWN tab → NO CONFIG →
 * STAGE FAILED → RUNNING → COMPLETED → NOT STARTED), indexBlockOf (the one index-side rule,
 * shared with enrichmentStallOf), enrichmentTabLabel / enrichmentFailureReasonCell (cells).
 * Enrichment tab convention: `undefined` = not read (UNKNOWN), `null` = read, 404 "no config"
 * (NO CONFIG), an object = the stages. The adIDs in the fixtures come from those live payloads.
 */
import { test, expect } from "@playwright/test";
import * as XLSX from "xlsx";
import { buildOutputExcel, categorize, partSheet } from "../tools/modules/mcp-validation";
import {
  enrichSkipCheck, enrichmentTabLabel, parseEnrichmentTab, enrichStageFailures, enrichRecoveredFailures,
  indexBlockOf, enrichmentStallOf, enrichmentFailureReasonCell, type PiRow,
} from "../tools/modules/product-index";

// One stage entry of overallStatusJson; counts default to zero.
const stage = (currentStatus: string, extra: Record<string, unknown> = {}) =>
  ({ currentStatus, completedCount: 0, failedCount: 0, timingMetrics: { valueKind: "Object" }, ...extra });

// sample-store.example — overall Failed, Stage 2 Failed, Stage 1/3 NotStarted.
// Fixture A: overall Failed, Stage 2 Failed with no reason text (Stage 2/3 never carry one).
const EDB294 = {
  adId: "sample-store.example", stage1Status: "NotStarted", stage1FailureReason: null,
  stage2Status: "Failed", stage3Status: "NotStarted", overallEnrichmentStatus: "Failed", currentEnrichmentStage: "Stage 2",
  overallStatusJson: {
    "stage 1": stage("NotStarted"),
    "stage 2": stage("Failed", { failedCount: 1, lastFailedAt: "2026-11-04T11:02:22.794583", enrichedProductCount: 0 }),
    "stage 3": stage("NotStarted"),
    "collections Enrichment": stage("NotStarted"),
    categorization: stage("Completed", { completedCount: 2, enrichedProductCount: 28 }),
  },
  updatedAt: "2026-11-23T15:15:39.297527",
};
// sample-store.example — the portal's OVERALL reads Completed while Stage 2 is Failed.
// Fixture B: same Stage 2 failure, but the portal's OVERALL reads Completed — the disagreement
// the check must not hide.
const JNJC6J = {
  ...EDB294, adId: "sample-store.example", stage1Status: "Completed", overallEnrichmentStatus: "Completed",
  overallStatusJson: { ...EDB294.overallStatusJson, "stage 1": stage("Completed", { completedCount: 1, enrichedProductCount: 4 }) },
};
// All stages Completed; Stage 2 failed once before and recovered (failedCount 1).
const DONE = {
  adId: "www-threemagazine-com", stage1Status: "Completed", stage2Status: "Completed", stage3Status: "Completed",
  overallEnrichmentStatus: "Completed", currentEnrichmentStage: null,
  overallStatusJson: {
    "stage 1": stage("Completed"), "stage 2": stage("Completed", { failedCount: 1 }), "stage 3": stage("Completed"),
    categorization: stage("Completed"),
  },
};

// Default PiRow: index clean, Discussion read, one already_triggered skip; no Enrichment tab yet.
const pi = (o: Partial<PiRow> = {}): PiRow => ({
  adID: "sample-store.example", verdict: "pass", statusLabel: "", errorDetails: "",
  failedSteps: [], missingRequired: [], discussionRead: true,
  enrichSkips: [{ reason: "already_triggered", ts: "2026-11-20T10:00:00Z", text: "Enrichment was skipped (reason: already_triggered)" }],
  ...o,
});

// Stages are read per stage from overallStatusJson; null / error payloads parse to undefined
// (unread); flat stageN fields alone are enough to find a failure.
test("parse: per-stage status off overallStatusJson; overall is kept verbatim", () => {
  const t = parseEnrichmentTab(JNJC6J)!;
  expect(t.overall).toBe("Completed");
  expect(t.stages.map(s => `${s.name}=${s.status}`)).toEqual(
    ["Categorization=Completed", "Stage 1=Completed", "Stage 2=Failed", "Stage 3=NotStarted", "Collections Enrichment=NotStarted"]);
  expect(enrichStageFailures(t).map(s => s.name)).toEqual(["Stage 2"]);
  expect(parseEnrichmentTab(null)).toBeUndefined();
  expect(parseEnrichmentTab({ error: "x" })).toBeUndefined();
  // flat fields alone still read
  expect(parseEnrichmentTab({ stage2Status: "Failed", overallEnrichmentStatus: "Failed" })!.stages.map(s => s.name)).toEqual(["Stage 1", "Stage 2", "Stage 3"].filter(n => n === "Stage 2"));
});

// A stage failure is named even when the overall says Completed (portal contradicts itself).
test("STAGE FAILED: a Stage 2 failure under an already_triggered skip is named, even when overall says Completed", () => {
  const c = enrichSkipCheck(pi({ enrichTab: parseEnrichmentTab(JNJC6J) }));
  expect(c.verdict).toBe("STAGE FAILED");
  expect(c.indexBlocked).toMatch(/^No/);
  expect(c.stageFailure).toMatch(/^Stage 2 ×1 @/);
  expect(c.why).toMatch(/overall still reads Completed/);
  expect(enrichmentTabLabel(pi({ enrichTab: parseEnrichmentTab(JNJC6J) }))).toMatch(/⚠ portal overall reads Completed while Stage 2 FAILED/);
  expect(enrichSkipCheck(pi({ enrichTab: parseEnrichmentTab(EDB294) })).verdict).toBe("STAGE FAILED");
});

// Index-side problems outrank the tab (the index is upstream), but the stage failure still
// rides in its own column.
test("INDEX BLOCKED outranks the Enrichment tab — the index is upstream", () => {
  const failed = pi({ verdict: "failed", errorDetails: "VectorIndex capacity", enrichTab: parseEnrichmentTab(EDB294) });
  const c = enrichSkipCheck(failed);
  expect(c.verdict).toBe("INDEX BLOCKED");
  expect(c.indexBlocked).toMatch(/^Yes — Product index NOT built/);
  expect(c.why).toMatch(/ALSO shows Stage 2 failed/);
  expect(c.stageFailure).toMatch(/Stage 2/);   // still reported on its own column
  expect(enrichSkipCheck(pi({ missingRequired: ["ProductIndexCreation"] })).verdict).toBe("INDEX BLOCKED");
  expect(enrichSkipCheck(pi({ verdict: "not_reached" })).verdict).toBe("INDEX BLOCKED");
});

// §5 one rule, two surfaces: enrichmentStallOf's INDEX side must equal indexBlockOf for every case.
test("one index rule: enrichmentStallOf's INDEX side and indexBlockOf agree", () => {
  for (const r of [pi({ verdict: "failed" }), pi({ verdict: "not_reached" }), pi({ missingRequired: ["ProductIndexCreation"] }), pi()]) {
    const st = enrichmentStallOf({ ...r, readinessEnrichmentStatus: "NotStarted" }, "Missing", "Shipped");
    expect(st?.side === "INDEX").toBe(!!indexBlockOf(r));
  }
});

// Unread payload / unread tab ⇒ UNKNOWN, with the HTTP error carried in the text.
test("UNKNOWN is never clean: unread payload, unread Enrichment tab", () => {
  expect(enrichSkipCheck(undefined).verdict).toBe("UNKNOWN");
  expect(enrichSkipCheck(pi({ verdict: "unknown" })).indexBlocked).toMatch(/^UNKNOWN/);
  const u = enrichSkipCheck(pi({ enrichTab: undefined, enrichTabError: "HTTP 500" }));
  expect(u.verdict).toBe("UNKNOWN");
  expect(u.stageFailure).toBe("UNKNOWN — Enrichment tab not read (HTTP 500)");
  expect(enrichmentTabLabel(pi())).toMatch(/^UNKNOWN/);
});

// sample-store.example (2026-11-23, ops): Stage 1 failed "No catalog source" at 09:40, the
// index was rebuilt that evening, every enrichment trigger since → skipped already_triggered.
const Q68 = {
  adId: "sample-store.example", stage1Status: "Failed", stage1FailureReason: "No catalog source (Azure Search or VectorIndex) found",
  stage2Status: "NotStarted", stage3Status: "NotStarted", overallEnrichmentStatus: "Completed", currentEnrichmentStage: "Stage 1",
  overallStatusJson: {
    "stage 1": stage("Failed", { failedCount: 1, lastFailedAt: "2026-11-13T09:40:04.361031", failureReason: "No catalog source (Azure Search or VectorIndex) found" }),
    "stage 2": stage("NotStarted"), "stage 3": stage("NotStarted"), categorization: stage("Completed"),
  },
};
// An index-step row ending at `endAt`; `as never` skips the full StepIssue shape.
const idxStep = (endAt: string) => ({ stepName: "VectorIndex Product Index Creation", status: "Completed", errorMessage: "", endAt }) as never;

// STALE rule: a stage failure dated BEFORE the index last completed cannot be fixed by a
// retrigger (it is discarded as already_triggered) — the config must be reset. An index that
// finished before the failure, or an undated one, must NOT be called stale (never guessed).
test("68qerr-s0: a Stage 1 'No catalog source' failure that PREDATES the index rebuild is STALE — reset, not retrigger", () => {
  const r = pi({ enrichTab: parseEnrichmentTab(Q68), allSteps: [idxStep("2026-11-13T19:59:58Z")] });
  const c = enrichSkipCheck(r);
  expect(c.verdict).toBe("STAGE FAILED");
  expect(c.stageFailure).toMatch(/^Stage 1 ×1 @ .* — No catalog source \(Azure Search or VectorIndex\) found$/);
  expect(c.why).toMatch(/STALE: it failed .* BEFORE VectorIndex Product Index Creation completed .* RESET the enrichment config/);
  expect(c.why).toMatch(/portal overall still reads Completed/);
  expect(enrichmentTabLabel(r)).toMatch(/Stage 1: ✖ FAILED ×1 @ /);
  expect(enrichmentTabLabel(r)).not.toMatch(/No catalog source/);   // the reason has its own column
  // the column holds the portal's text ALONE — filterable verbatim
  expect(enrichmentFailureReasonCell(r)).toBe("No catalog source (Azure Search or VectorIndex) found");
  // Enrichment Not Started says the same sentence (one function, two sheets)
  const st = enrichmentStallOf({ ...r, readinessEnrichmentStatus: "NotStarted" }, "Missing", "Shipped")!;
  expect(st.side).toBe("ENRICHMENT");
  expect(st.why).toMatch(/STALE: .*RESET the enrichment config/);
  expect(st.evidence).toBe("No catalog source (Azure Search or VectorIndex) found");
  // index finished BEFORE the failure, or no date at all ⇒ not stale (never guessed)
  expect(enrichSkipCheck(pi({ enrichTab: parseEnrichmentTab(Q68), allSteps: [idxStep("2026-11-13T09:00:00Z")] })).why).not.toMatch(/STALE/);
  expect(enrichSkipCheck(pi({ enrichTab: parseEnrichmentTab(Q68), allSteps: [idxStep("")] })).why).not.toMatch(/STALE/);
});

// The reason cell: portal text verbatim; a placeholder naming the stage when the portal gave
// none; blank when nothing failed or no config; UNKNOWN when unread.
test("Enrichment Failure Reason: verbatim reason · blank when none · UNKNOWN unread · named when the portal gave none", () => {
  expect(enrichmentFailureReasonCell(pi({ enrichTab: parseEnrichmentTab(EDB294) }))).toBe("(no reason given — Stage 2 failed)");
  expect(enrichmentFailureReasonCell(pi({ enrichTab: parseEnrichmentTab(DONE) }))).toBe("");
  expect(enrichmentFailureReasonCell(pi({ enrichTab: null }))).toBe("");
  expect(enrichmentFailureReasonCell(pi({ enrichTabError: "HTTP 500" }))).toBe("UNKNOWN — Enrichment tab not read (HTTP 500)");
});

// The remaining rungs; a recovered failure (failed once, now Completed) is reported in the label,
// never as a blocker.
test("NO CONFIG (404) · RUNNING · COMPLETED · NOT STARTED", () => {
  expect(enrichSkipCheck(pi({ enrichTab: null })).verdict).toBe("NO CONFIG");
  expect(enrichmentTabLabel(pi({ enrichTab: null }))).toMatch(/^NO CONFIG/);
  const running = { ...DONE, overallStatusJson: { ...DONE.overallStatusJson, "stage 3": stage("InProgress") } };
  expect(enrichSkipCheck(pi({ enrichTab: parseEnrichmentTab(running) })).verdict).toBe("RUNNING");
  const done = parseEnrichmentTab(DONE)!;
  expect(enrichSkipCheck(pi({ enrichTab: done })).verdict).toBe("COMPLETED");
  // a recovered failure is reported, never a blocker
  expect(enrichRecoveredFailures(done).map(s => s.name)).toEqual(["Stage 2"]);
  expect(enrichmentTabLabel(pi({ enrichTab: done }))).toMatch(/Stage 2: Completed \(failed ×1 before\)/);
  const ns = { ...DONE, overallStatusJson: { "stage 1": stage("NotStarted"), "stage 2": stage("NotStarted"), "stage 3": stage("NotStarted") } };
  expect(enrichSkipCheck(pi({ enrichTab: parseEnrichmentTab(ns) })).verdict).toBe("NOT STARTED");
});

// Summary block counts over four merchants: stale, fresh failure, unread tab, no config. The
// unread one is counted as UNKNOWN, never folded into a clean count.
test("Summary counts Enrichment-tab stage failures — STALE separately, UNKNOWN never as clean", async () => {
  const exportRow = (AdID: string) => ({
    AdID, Status: "Shipped", Experience: "MCP", CosmosMetadata: '{"isEligible":"Eligible"}', SafetyCheckStatus: "Safe",
    EnrichmentStage2Status: "NotStarted", IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True",
  });
  const ads = ["sample-store.example", "sample-store.example", "sample-store.example", "sample-store.example"];
  const result = categorize(ads.map(exportRow), { sheetName: "Index", sheetNames: ["Index"], reupload: false });
  const pis: PiRow[] = [
    pi({ adID: ads[0], enrichTab: parseEnrichmentTab(Q68), allSteps: [idxStep("2026-11-13T19:59:58Z")] }),
    pi({ adID: ads[1], enrichTab: parseEnrichmentTab(EDB294), enrichSkips: [] }),
    pi({ adID: ads[2], enrichTab: undefined, enrichTabError: "HTTP 500" }),
    pi({ adID: ads[3], enrichTab: null }),
  ];
  const wb = XLSX.read(await buildOutputExcel(result, pis, null), { type: "buffer" });
  const rows = XLSX.utils.sheet_to_json(partSheet(wb, "Summary"), { header: 1, blankrows: false }) as unknown[][];
  const val = (re: RegExp) => rows.find(r => re.test(String(r[0] ?? "")))?.[1];
  expect(val(/^ENRICHMENT TAB — Stage failures/)).toBe("");
  expect(val(/^\s+Enrichment tab read$/)).toBe(3);
  expect(val(/^\s+UNKNOWN — Enrichment tab NOT read/)).toBe(1);
  expect(val(/^\s+NO CONFIG — no AdvertiserEnrichmentConfig/)).toBe(1);
  expect(val(/^\s+Merchants with a stage FAILED now/)).toBe(2);
  expect(val(/^\s+↳ Stage 1 failed$/)).toBe(1);
  expect(val(/^\s+↳ Stage 2 failed$/)).toBe(1);
  expect(val(/^\s+STALE — the stage failed BEFORE/)).toBe(1);
  expect(val(/^\s+↳ of which enrichment triggers were skipped/)).toBe(1);
  expect(val(/^\s+↳ Stage 1: No catalog source \(Azure Search or VectorIndex\) found$/)).toBe(1);
  // the reason is its own column, carrying the portal's text verbatim, on every enrichment sheet
  // "Enrichment Not Started" folded into "EnrichmentStage2 Issues" on 2026-12-02.
  for (const sheet of ["Enrichment Skipped (Discussion)", "EnrichmentStage2 Issues"]) {
    const aoa = XLSX.utils.sheet_to_json(partSheet(wb, sheet), { header: 1, blankrows: false }) as unknown[][];
    const col = aoa[0].indexOf("Enrichment Failure Reason");
    expect(col, sheet).toBeGreaterThan(-1);
    const stale = aoa.find(r => r.includes(ads[0]));
    if (stale) expect(stale[col], sheet).toBe("No catalog source (Azure Search or VectorIndex) found");
  }
});
