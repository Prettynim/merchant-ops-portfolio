/**
 * tests/enrich-no-action.spec.ts
 *
 * Two enrichment answers the hub read wrong (2026-12-29, ops):
 *   1. "Enrichment was skipped (reason: woocommerce_zero_publish)" after an Enrichment send on a Bug Fixing merchant —
 *      "since this is 0% meaning no action requested". The newest skip with that reason makes Enrichment Missing
 *      expected: the ladder answers NO ACTION (off every card), the after-send check answers `no_action`.
 *   2. rkj0tw-62 (Shipped): Readiness reads Enrichment FAILED, but the walk stopped on "AdvertiserEnrichmentConfig — the
 *      portal has no retrigger key" (the no-key card). The config gap becomes the Enrichment step.
 *
 * Pure logic. Run with: npm run test:unit
 */
import { test, expect } from "@playwright/test";
import { bugFixAction, type BugFixInput } from "../tools/modules/bug-fixing";
import { noActionSkipOf, noActionSkipLabel, isNoActionSkip, verifyEnrichRetry, ENRICH_SKIP_MEANING } from "../tools/modules/fix-manual-rules";
import { walkPlanFor, enrichFailedOnReadiness } from "../tools/modules/mcp-validation";
import { EXPECTED_STEPS, type PiRow } from "../tools/modules/product-index";

const ZERO = { reason: "woocommerce_zero_publish", ts: "2026-12-29T19:07:28Z", text: "Enrichment was skipped (reason: woocommerce_zero_publish)" };

test.describe("woocommerce_zero_publish — no action requested", () => {
  test("only the NEWEST skip decides; other reasons are not no-action", () => {
    expect(isNoActionSkip("woocommerce_zero_publish")).toBe(true);
    expect(isNoActionSkip("already_triggered")).toBe(false);
    expect(noActionSkipOf([{ reason: "already_triggered", ts: "2026-12-20T00:00:00Z", text: "" }, ZERO])).toEqual(ZERO);
    expect(noActionSkipOf([ZERO, { reason: "already_triggered", ts: "2026-12-29T20:00:00Z", text: "" }])).toBeUndefined();
    expect(noActionSkipOf(undefined)).toBeUndefined();
    expect(noActionSkipLabel(ZERO)).toMatch(/^Enrichment skipped \(reason: woocommerce_zero_publish\) 2026-12-29 19:07 — .*0%/);
    expect(ENRICH_SKIP_MEANING.woocommerce_zero_publish).toMatch(/NO ACTION/);
  });

  const base: BugFixInput = {
    read: true, discussionRead: true, jsDisabled: "", missing: [], enrichment: "Missing",
    test: { status: "fail", finishedAt: "2026-12-16T09:01:00Z", unavailable: "" }, lastFixAt: "", lastFixWhat: "",
    green: false, notGreen: "",
  } as unknown as BugFixInput;

  test("the ladder: zero publish and nothing else open ⇒ NO ACTION; something else open ⇒ FIX CONFIG names it", () => {
    const v = bugFixAction({ ...base, noActionSkip: noActionSkipLabel(ZERO) });
    expect(v.action).toBe("NO ACTION — publish 0%");
    expect(v.why).toMatch(/woocommerce_zero_publish/);
    const left = bugFixAction({ ...base, noActionSkip: noActionSkipLabel(ZERO), notGreen: "missing: AdvertiserEnrichmentConfig" });
    expect(left.action).toBe("FIX CONFIG — not green");
    expect(left.why).toMatch(/AdvertiserEnrichmentConfig/);
    // No skip on record: unchanged.
    expect(bugFixAction({ ...base, notGreen: "Enrichment Missing" }).action).toBe("FIX CONFIG — not green");
  });

  test("after the send: the Discussion's zero-publish answer is no_action, never 'failed'", () => {
    const v = verifyEnrichRetry(null, [ZERO]);
    expect(v.verdict).toBe("no_action");
    expect(v.why).toMatch(/0%/);
    expect(verifyEnrichRetry(null, [{ ...ZERO, reason: "already_triggered" }]).verdict).toBe("failed_now");
  });
});

test.describe("Readiness Enrichment FAILED is the Enrichment step, not a no-key config gap", () => {
  const labels = EXPECTED_STEPS.map(e => e.label);
  const steps = labels.map(stepName => ({ stepName, status: "Success", errorMessage: "" }));
  const hist = { forStep: () => ({ count: 0, last: "" }) } as any;
  const row = (o: Partial<PiRow> = {}) => ({ adID: "sample-store.example", verdict: "fail", statusLabel: "", errorDetails: "",
    failedSteps: [], skippedSteps: [], missingRequired: ["AdvertiserEnrichmentConfig"], allSteps: steps, manualTriggers: [],
    webhookVerdict: "registered", discussionRead: true, ...o } as unknown as PiRow);

  test("Failed on Readiness ⇒ the walk offers Enrichment; AdvertiserEnrichmentConfig is no longer the stop", () => {
    const r = row({ readinessEnrichmentStatus: "Failed" } as any);
    expect(enrichFailedOnReadiness(r)).toBe(true);
    const p = walkPlanFor(r, "Shipped", new Set(), hist, 0);
    expect((p.afterLead ?? p.next)?.key).toBe("Enrichment");   // after All Advertiser Configs (configs first, 2026-12-29)
    expect(p.outside.map(o => o.step)).not.toContain("AdvertiserEnrichmentConfig");
  });

  test("Readiness not read, or not Failed ⇒ unchanged (UNKNOWN changes nothing)", () => {
    expect(enrichFailedOnReadiness(row())).toBe(false);
    expect(enrichFailedOnReadiness(row({ readinessEnrichmentStatus: "Completed" } as any))).toBe(false);
    const p = walkPlanFor(row(), "Shipped", new Set(), hist, 0);
    expect(p.next?.key).not.toBe("Enrichment");
  });
});
