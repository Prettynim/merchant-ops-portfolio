/**
 * tests/ba-upgrade.spec.ts
 *
 * Unit tests for the Shipped (MCP) → BA upgrade report
 * (`computeBaUpgradeReport` in tools/modules/mcp-validation.ts).
 *
 * The dashboard answers three questions off this function: how many merchants are
 * Shipped on MCP, how many of those are still not upgraded to BA (all of them — being
 * in the MCP pull IS not-upgraded), and which readiness gate is blocking each one.
 *
 * The failure this locks out is the one found on 2026-08-19: the panel filtered on
 * Status alone, so a non-MCP dataset (the MCP tab's `processing_nonmcp` selector, or any
 * uploaded export) had its merchants counted as Shipped MCP.
 *
 * Rules pinned: OPERATING-RULES.md §2 (export scope = state + eligibility + safety, so an
 * Unsafe Shipped merchant is a carve-out, not a blocker) and §0 (no PiRow = notIndexed =
 * UNKNOWN, never "ready"). The report feeds the hub's GET /mcp/ba-upgrade panel.
 * Vocabulary: adID = the merchant key; PiRow = one merchant's Product Index / onboarding read
 * from the index run; MCP / BA = the two merchant experiences.
 * Fixture defaults (`row`, `pi`) describe a fully green Shipped MCP merchant, so each test
 * overrides only the one field it is about. Pure logic — run with npm run test:unit.
 */

import { test, expect } from "@playwright/test";
import { categorize, computeBaUpgradeReport, type ParsedResult } from "../tools/modules/mcp-validation";
import type { PiRow } from "../tools/modules/product-index";

// One brand-list row as a header → cell map (the export / live pull shape).
type Row = Record<string, string>;

/** A brand-list row in the shape the live MCP pull produces. */
function row(over: Partial<Row> & { AdID: string }): Row {
  return {
    Status:                 "Shipped",
    Experience:             "MCP",
    CosmosMetadata:         '{"isEligible":"Eligible"}',
    SafetyCheckStatus:      "Safe",
    EnrichmentStage2Status: "Completed",
    IsBrandVoiceEnabled:    "True",
    IsClientConfigEnabled:  "True",
    ...over,
  };
}

/** A green PiRow — passes every Product Index gate. */
function pi(over: Partial<PiRow> & { adID: string }): PiRow {
  return {
    verdict: "pass", statusLabel: "Success", errorDetails: "",
    failedSteps: [], skippedSteps: [], missingRequired: [],
    readinessEnrichmentStatus: "Completed",
    ...over,
  } as PiRow;
}

// Runs the real categorizer so scope / eligibility / safety are applied exactly as in the hub.
const parse = (rows: Row[]): ParsedResult =>
  categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });

// Who counts as "Shipped MCP": both Status and Experience must match; guards the 2026-08-19
// bug where Status alone let a non-MCP dataset inflate the panel.
test.describe("Shipped MCP population", () => {
  test("counts only Status=Shipped AND Experience=MCP", () => {
    const r = parse([
      row({ AdID: "a" }),
      row({ AdID: "b" }),
      row({ AdID: "c", Status: "Merchant Testing" }),   // wrong state
      row({ AdID: "d", Experience: "BA" }),             // wrong experience
    ]);
    const out = computeBaUpgradeReport(r, [pi({ adID: "a" }), pi({ adID: "b" })]);
    expect(out.shippedTotal).toBe(2);
    expect(out.mcpVerified).toBe(true);
    expect(out.readyToUpgrade).toBe(2);
  });

  // Every row is BA or blank Experience — none may be counted as Shipped MCP.
  test("a non-MCP dataset yields ZERO Shipped MCP merchants — the 2026-08-19 bug", () => {
    const r = parse([
      row({ AdID: "a", Experience: "BA" }),
      row({ AdID: "b", Experience: "BA" }),
      row({ AdID: "c", Experience: "" }),
    ]);
    const out = computeBaUpgradeReport(r, [pi({ adID: "a" }), pi({ adID: "b" }), pi({ adID: "c" })]);
    expect(out.shippedTotal).toBe(0);
    expect(out.blocked).toBe(0);
    expect(out.readyToUpgrade).toBe(0);
  });

  // Experience column absent: the population is reported but flagged unverifiable, not assumed MCP.
  test("no Experience column ⇒ mcpVerified false (unverifiable, and says so)", () => {
    const rows = [row({ AdID: "a" }), row({ AdID: "b" })].map(({ Experience, ...rest }) => rest as Row);
    const out = computeBaUpgradeReport(parse(rows), [pi({ adID: "a" }), pi({ adID: "b" })]);
    expect(out.mcpVerified).toBe(false);
    expect(out.shippedTotal).toBe(2);   // still reported — the GUI shows the warning banner
  });

  // Duplicate rows in the export must not double-count a merchant.
  test("an adID appearing twice is counted once", () => {
    const r = parse([row({ AdID: "a" }), row({ AdID: "a" }), row({ AdID: "b" })]);
    expect(computeBaUpgradeReport(r, [pi({ adID: "a" }), pi({ adID: "b" })]).shippedTotal).toBe(2);
  });
});

// Readiness verdicts: ready / notIndexed / no index run / safety carve-out.
test.describe("upgrade readiness", () => {
  test("all gates green ⇒ ready to upgrade, nothing blocked", () => {
    const out = computeBaUpgradeReport(parse([row({ AdID: "a" })]), [pi({ adID: "a" })]);
    expect(out.readyToUpgrade).toBe(1);
    expect(out.blocked).toBe(0);
    expect(out.gates).toEqual([]);
  });

  // "b" has no PiRow — guards against an unread merchant being rounded into "ready" (§0).
  test("a merchant with no PiRow is notIndexed — UNKNOWN, never counted ready", () => {
    const out = computeBaUpgradeReport(parse([row({ AdID: "a" }), row({ AdID: "b" })]), [pi({ adID: "a" })]);
    expect(out.notIndexed).toBe(1);
    expect(out.readyToUpgrade).toBe(1);
    expect(out.blocked).toBe(0);
  });

  // PiRows = null means the index run has not happened; readiness must stay 0, not "all ready".
  test("no index run ⇒ population reported, readiness left at zero", () => {
    const out = computeBaUpgradeReport(parse([row({ AdID: "a" })]), null);
    expect(out.hasRun).toBe(false);
    expect(out.shippedTotal).toBe(1);
    expect(out.readyToUpgrade).toBe(0);
    expect(out.blocked).toBe(0);
  });

  // Unsafe is out of scope (§2) — it is counted as carvedOut, never as a readiness blocker.
  test("Shipped but not Safe is carved out of scope, not counted blocked", () => {
    const r = parse([row({ AdID: "a" }), row({ AdID: "b", SafetyCheckStatus: "Unsafe" })]);
    const out = computeBaUpgradeReport(r, [pi({ adID: "a" }), pi({ adID: "b" })]);
    expect(out.shippedTotal).toBe(2);
    expect(out.carvedOut).toBe(1);
    expect(out.inScope).toBe(1);
    expect(out.blocked).toBe(0);
  });
});

// Which gate blocks each merchant: one PRIMARY gate per merchant (earliest wins), plus a
// per-gate `total` that may overlap; reasons grouped by a normalised signature.
test.describe("blocking gates", () => {
  const gateOf = (out: ReturnType<typeof computeBaUpgradeReport>, g: string) =>
    out.gates.find(x => x.gate === g);

  // A failed index is the productIndex gate, and the reason text travels with it.
  test("a failed Product Index blocks, with the reason carried", () => {
    const out = computeBaUpgradeReport(parse([row({ AdID: "a" })]), [pi({ adID: "a", verdict: "failed" })]);
    expect(out.blocked).toBe(1);
    expect(gateOf(out, "productIndex")!.primary).toBe(1);
    expect(gateOf(out, "productIndex")!.topDetail).toContain("Product Index failed");
  });

  // Readiness enrichment NotStarted is reported as "Missing" on the enrichment gate.
  test("enrichment not Completed blocks and names the verdict", () => {
    const r = parse([row({ AdID: "a", EnrichmentStage2Status: "NotStarted" })]);
    const out = computeBaUpgradeReport(r, [pi({ adID: "a", readinessEnrichmentStatus: "NotStarted" })]);
    expect(gateOf(out, "enrichment")!.primary).toBe(1);
    expect(gateOf(out, "enrichment")!.topDetail).toContain("Missing");
  });

  // Blank BrandVoice / ClientConfig flags count as off — each is its own gate.
  test("BrandVoice / ClientConfig off each block", () => {
    const r = parse([
      row({ AdID: "a", IsBrandVoiceEnabled: "" }),
      row({ AdID: "b", IsClientConfigEnabled: "" }),
    ]);
    const out = computeBaUpgradeReport(r, [pi({ adID: "a" }), pi({ adID: "b" })]);
    expect(gateOf(out, "brandVoice")!.primary).toBe(1);
    expect(gateOf(out, "clientConfig")!.primary).toBe(1);
    expect(out.blocked).toBe(2);
  });

  // WooCommerce "credentials not found" is client-blocked (re-OAuth, §2); it must not ALSO bill
  // the same merchant to productIndex — one root cause, one row.
  test("client-blocked wins over Product Index — one root cause, not two", () => {
    const blocked = pi({
      adID: "a", verdict: "failed",
      failedSteps: [{ stepName: "ProductIngestion", status: "Failed",
                      errorMessage: "WooCommerce credentials not found for advertiser a" }] as PiRow["failedSteps"],
    });
    const out = computeBaUpgradeReport(parse([row({ AdID: "a" })]), [blocked]);
    expect(out.blocked).toBe(1);
    expect(gateOf(out, "clientBlocked")!.primary).toBe(1);
    expect(gateOf(out, "productIndex")).toBeUndefined();   // NOT also billed as a PI failure
    expect(gateOf(out, "clientBlocked")!.actionable).toBe(false);
  });

  // The portal embeds the adID in the error, so the grouping must strip it: three merchants with
  // the same error read as one reason ×3. The adIDs here are fixture strings.
  test("identical errors group even though the portal embeds each adID in them", () => {
    const woo = (id: string) => pi({
      adID: id, verdict: "failed",
      failedSteps: [{ stepName: "ProductIngestion", status: "Failed",
                      errorMessage: `WooCommerce credentials not found for advertiser ${id}` }] as PiRow["failedSteps"],
    });
    const r = parse([row({ AdID: "35smhome-com" }), row({ AdID: "9purple-com" }), row({ AdID: "alarmzone-pl" })]);
    const out = computeBaUpgradeReport(r, [woo("35smhome-com"), woo("9purple-com"), woo("alarmzone-pl")]);
    const g = gateOf(out, "clientBlocked")!;
    expect(g.primary).toBe(3);
    expect(g.topDetail).toContain("(×3)");        // one reason, not three ×1 rows
    expect(g.topDetail).not.toContain("35smhome-com");
  });

  // Regression: stripping the adID with a plain substring replace mangled reason text when the
  // adID was a single letter.
  test("a short adID never shreds the reason text", () => {
    // adID "a" as a plain substring turned "failed" into "f<id>iled".
    const out = computeBaUpgradeReport(parse([row({ AdID: "a" })]), [pi({ adID: "a", verdict: "failed" })]);
    expect(gateOf(out, "productIndex")!.topDetail).toBe("Product Index failed");
  });

  // A gate with 0 primary merchants (all attributed to an earlier gate) still needs a reason,
  // not a blank cell.
  test("a gate whose merchants are all attributed elsewhere still reports a reason", () => {
    // Enrichment can never be primary here — the dead catalog outranks it — but the row
    // must still render a reason rather than a blank cell.
    const r = parse([row({ AdID: "shop-one-com", EnrichmentStage2Status: "NotStarted" })]);
    const out = computeBaUpgradeReport(r, [
      pi({ adID: "shop-one-com", verdict: "failed", readinessEnrichmentStatus: "NotStarted" }),
    ]);
    const enr = gateOf(out, "enrichment")!;
    expect(enr.primary).toBe(0);
    expect(enr.total).toBe(1);
    expect(enr.topDetail).toContain("Enrichment");
    expect(enr.sampleAdIds).toContain("shop-one-com");
  });

  // Ours vs client split: client-blocked is the merchant's, the plain failures are ours; the two
  // must sum to `blocked` so the panel reconciles.
  test("blockedOurs / blockedClient split on the primary gate and sum to blocked", () => {
    const woo = pi({
      adID: "client-blocked-com", verdict: "failed",
      failedSteps: [{ stepName: "ProductIngestion", status: "Failed",
                      errorMessage: "WooCommerce credentials not found for advertiser client-blocked-com" }] as PiRow["failedSteps"],
    });
    const r = parse([
      row({ AdID: "client-blocked-com" }),
      row({ AdID: "ours-one-com" }),
      row({ AdID: "ours-two-com" }),
    ]);
    const out = computeBaUpgradeReport(r, [
      woo, pi({ adID: "ours-one-com", verdict: "failed" }), pi({ adID: "ours-two-com", verdict: "failed" }),
    ]);
    expect(out.blockedClient).toBe(1);
    expect(out.blockedOurs).toBe(2);
    expect(out.blockedOurs + out.blockedClient).toBe(out.blocked);
  });

  // Reconciliation invariant: Σ primary = blocked, while totals may exceed it because one merchant
  // can fail several gates.
  test("primary counts sum to blocked; `total` may exceed it (overlaps)", () => {
    const r = parse([
      // Fails Product Index AND enrichment AND brand voice — one merchant, three gates.
      row({ AdID: "a", EnrichmentStage2Status: "Failed", IsBrandVoiceEnabled: "" }),
      row({ AdID: "b", EnrichmentStage2Status: "Failed" }),
      row({ AdID: "c" }),
    ]);
    const out = computeBaUpgradeReport(r, [
      pi({ adID: "a", verdict: "failed", readinessEnrichmentStatus: "Failed" }),
      pi({ adID: "b", readinessEnrichmentStatus: "Failed" }),
      pi({ adID: "c" }),
    ]);
    expect(out.blocked).toBe(2);
    expect(out.gates.reduce((n, g) => n + g.primary, 0)).toBe(out.blocked);
    // "a" is attributed to Product Index (earliest gate) but still counts in enrichment's total.
    expect(gateOf(out, "productIndex")!.primary).toBe(1);
    expect(gateOf(out, "enrichment")!.primary).toBe(1);
    expect(gateOf(out, "enrichment")!.total).toBe(2);
    expect(gateOf(out, "brandVoice")!.primary).toBe(0);
    expect(gateOf(out, "brandVoice")!.total).toBe(1);
  });

  // not_reached (blocked on upstream ProductIngestion) is still the productIndex gate and outranks
  // enrichment — the index is upstream of enrichment.
  test("Product Index cascade: it outranks enrichment as the primary blocker", () => {
    const r = parse([row({ AdID: "a", EnrichmentStage2Status: "NotStarted" })]);
    const out = computeBaUpgradeReport(r, [
      pi({ adID: "a", verdict: "not_reached", statusLabel: "Blocked on ProductIngestion",
           readinessEnrichmentStatus: "NotStarted" }),
    ]);
    expect(gateOf(out, "productIndex")!.primary).toBe(1);
    expect(gateOf(out, "productIndex")!.topDetail).toContain("not reached");
    expect(gateOf(out, "enrichment")!.primary).toBe(0);
  });
});
