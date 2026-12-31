/**
 * tests/step-matrix-group.spec.ts — ops, 2026-12-17:
 *   · Step Matrix loads a whole group (MCP Only · Processing / Merchant Testing · Waitlisted) and lists only merchants
 *     with a MISSING step; the complete ones are counted, an unread one is never "complete".
 *   · The walk retriggers Product / Collection Ingestion when the Step Matrix shows them MISSING, even when the portal's
 *     missing rollup does not name them (still through the guardrail).
 */
import { test, expect } from "@playwright/test";
import { SM_GROUPS, smCompleteHidden } from "../tools/modules/step-matrix";
import { walkPlanFor } from "../tools/modules/mcp-validation";
import { retriggerHistory } from "../tools/modules/retrigger-guard";
import type { PiRow } from "../tools/modules/product-index";

test("the three groups, each re-asserted client-side", () => {
  expect(Object.keys(SM_GROUPS)).toEqual(["mcp", "processing", "waitlisted"]);
  expect(SM_GROUPS.mcp.pulls).toEqual([{ experience: "MCP" }]);
  expect(SM_GROUPS.processing.pulls.map(p => p.requireStatus)).toEqual(["Processing", "Merchant Testing"]);
  expect(SM_GROUPS.waitlisted.pulls.map(p => p.requireStatus)).toEqual(["Waitlisted"]);
});

test("only a READ, non-blocked row with no MISSING step is hidden — unread and merchant-side rows stay listed", () => {
  expect(smCompleteHidden({ found: true, clientBlocked: false, missing: 0 })).toBe(true);
  expect(smCompleteHidden({ found: true, clientBlocked: false, missing: 2 })).toBe(false);
  expect(smCompleteHidden({ found: false, clientBlocked: false, missing: 0 })).toBe(false);   // UNKNOWN is never complete
  expect(smCompleteHidden({ found: true, clientBlocked: true, missing: 0 })).toBe(false);
});

test("the walk sends Product Ingestion when the Step Matrix shows it MISSING and the portal rollup does not", () => {
  // The step table has Client Config etc. done but NO Product Ingestion row; the portal's missing list is empty.
  const ok = (stepName: string) => ({ stepName, status: "Completed", success: true, errorMessage: "" });
  const r = { adID: "sample-store.example", verdict: "pass", statusLabel: "Partial", errorDetails: "", skippedSteps: [], failedSteps: [],
    missingRequired: [], discussionRead: true, manualTriggers: [], webhookVerdict: "registered", readinessEnrichmentStatus: "",
    allSteps: [ok("brandVoiceConfig"), ok("clientConfig"), ok("advertiserConfig")] } as unknown as PiRow;
  const plan = walkPlanFor(r, "Processing", new Set(), retriggerHistory(), 0);
  expect((plan.afterLead ?? plan.next)?.key).toBe("ProductIngestion");   // after All Advertiser Configs (configs first)
});
