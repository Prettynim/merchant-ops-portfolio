/**
 * tests/missing-steps.spec.ts
 *
 * Unit tests for the Processing / Merchant Testing work list (2026-08-21):
 *   - which missing steps actually need taking care of,
 *   - whether one was already retriggered and WHEN (so it is not fired every run),
 *   - enrichment: Missing before Live is BY DESIGN, but Failed is tracked in every state.
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 *
 * Rules: OPERATING-RULES.md §2c (Missing Steps (Action) and the trigger history), §4
 * "Enrichment before Live" (Missing is by design below P1; Failed is tracked in every state),
 * and §2's client-blocked carve-out. Modules: mcp-validation.ts (missingStepRows,
 * enrichmentFailedRows, stateGroup, enrichmentExpectedMissing), retrigger-guard.ts (toStepKey,
 * stepAction, agoLabel, TriggerHistory), product-index.ts (parseManualTriggers).
 * NOTE for reviewers: the `action` column asserted here still reflects the 6h step-cooldown
 * wording ("Yes — last triggered 3d ago"); §2c's absolute one-shot guardrail is a separate verdict
 * on the same rows (`guard` / `autoEligible`, see daily-triage.spec.ts), not asserted in this file.
 */

import { test, expect } from "@playwright/test";
import {
  categorize, missingStepRows, enrichmentFailedRows, stateGroup, enrichmentExpectedMissing,
  type ParsedResult,
} from "../tools/modules/mcp-validation";
import { toStepKey, stepAction, agoLabel, type TriggerHistory } from "../tools/modules/retrigger-guard";
import { parseManualTriggers, type PiRow } from "../tools/modules/product-index";

type Row = Record<string, string>;

// Default row: in-scope Processing MCP merchant.
const row = (over: Partial<Row> & { AdID: string }): Row => ({
  Status: "Processing", Experience: "MCP", CosmosMetadata: '{"isEligible":"Eligible"}', SafetyCheckStatus: "Safe",
  EnrichmentStage2Status: "", IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True",
  ...over,
});

// Minimal PiRow; `manualTriggers` absent = Discussion NOT read (UNKNOWN).
const pi = (over: Partial<PiRow> & { adID: string }): PiRow => ({
  verdict: "pass", statusLabel: "Success", errorDetails: "",
  failedSteps: [], skippedSteps: [], missingRequired: [],
  ...over,
} as PiRow);

// Runs the real categorizer (scope rules applied).
const parse = (rows: Row[]): ParsedResult =>
  categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });

const HOUR = 3600_000;

/** A stub ledger: `{ "adID|StepKey": hoursAgo }`. */
function history(entries: Record<string, number>, count = 1) {
  const mk = (h: number | undefined): TriggerHistory =>
    h === undefined ? { last: "", count: 0, hoursAgo: null }
                    : { last: new Date(Date.now() - h * HOUR).toISOString(), count, hoursAgo: Math.floor(h) };
  return {
    forStep:     (adID: string, stepKey: string) => mk(entries[`${adID}|${stepKey}`]),
    forAction:   (adID: string, action: string)  => mk(entries[`${adID}|${action}`]),
    forMerchant: (adID: string)                  => mk(Object.entries(entries).find(([k]) => k.startsWith(adID + "|"))?.[1]),
    since: new Date(Date.now() - 30 * 24 * HOUR).toISOString(),
    size: Object.keys(entries).length,
  };
}

// missingStepRows for a {adID: state} roster, {adID: missing steps} PiRows, a stub ledger and a
// cooldown in hours.
const rowsFor = (
  states: Record<string, string>,
  missing: Record<string, string[]>,
  hist: Record<string, number> = {},
  cooldown = 6,
) => {
  const parsed = parse(Object.entries(states).map(([AdID, Status]) => row({ AdID, Status })));
  const piRows = Object.entries(missing).map(([adID, missingRequired]) => pi({ adID, missingRequired }));
  return missingStepRows(parsed, piRows, history(hist), cooldown);
};

// ── State grouping ────────────────────────────────────────────────────────────

// stateGroup buckets and whether a Missing enrichment is expected (only not before Live).
test.describe("state groups", () => {
  test("Processing is its own group now, not lumped into Other", () => {
    expect(stateGroup("Processing")).toBe("processing");
    expect(stateGroup("Merchant Testing")).toBe("merchant_testing");
    expect(stateGroup("Shipped")).toBe("shipped_flighting");
    expect(stateGroup("Bug Fixing")).toBe("other");
  });

  test("enrichment is only owed once the merchant is live", () => {
    expect(enrichmentExpectedMissing("shipped_flighting")).toBe(false);
    expect(enrichmentExpectedMissing("merchant_testing")).toBe(true);
    expect(enrichmentExpectedMissing("processing")).toBe(true);
    expect(enrichmentExpectedMissing("other")).toBe(true);
  });
});

// ── What needs taking care of ─────────────────────────────────────────────────

// The action text per ledger history: never, inside cooldown, long ago, boundary, no step key.
test.describe("missing steps — what to trigger", () => {
  test("a never-triggered step is the top of the work list", () => {
    const [m] = rowsFor({ a: "Processing" }, { a: ["ProductIngestion"] });
    expect(m.action).toBe("Yes — never triggered");
    expect(m.stepKey).toBe("ProductIngestion");
    expect(m.expected).toBe(false);
    expect(m.lastTriggered).toBe("");
  });

  test("a step fired inside the cooldown is NOT to be fired again", () => {
    const [m] = rowsFor({ a: "Processing" }, { a: ["ProductIngestion"] }, { "a|ProductIngestion": 2 }, 6);
    expect(m.action).toMatch(/^No — triggered/);
    expect(m.action).toContain("6h step cooldown");
    expect(m.why).toMatch(/still running/);
  });

  test("a step fired long ago and STILL missing comes back onto the list, with its history", () => {
    const [m] = rowsFor({ a: "Processing" }, { a: ["ProductIngestion"] }, { "a|ProductIngestion": 72 }, 6);
    expect(m.action).toMatch(/^Yes — last triggered/);
    expect(m.action).toContain("3d");
    expect(m.triggerCount).toBe(1);
  });

  // Exactly 6h ago with a 6h cooldown is fireable (the boundary is exclusive).
  test("the cooldown boundary is exclusive — exactly at the limit it is fireable again", () => {
    const [m] = rowsFor({ a: "Processing" }, { a: ["ProductIngestion"] }, { "a|ProductIngestion": 6 }, 6);
    expect(m.action).toMatch(/^Yes/);
  });

  // "Advertiser eligibility check" maps to no STEP_KEYS entry ⇒ stepKey "" and never posted.
  test("a step with no valid retrigger key is never posted blind", () => {
    const [m] = rowsFor({ a: "Processing" }, { a: ["Advertiser eligibility check"] });
    expect(m.stepKey).toBe("");
    expect(m.action).toMatch(/not retriggerable/i);
  });

  // Ordering: b never triggered, d retry after 500h, c cooling (1h ago), a by design (Enrichment).
  test("work list is ordered: never-triggered, then retry, then cooling, then by-design", () => {
    const rows = rowsFor(
      { a: "Processing", b: "Processing", c: "Processing", d: "Processing" },
      { a: ["Enrichment"], b: ["ProductIngestion"], c: ["MetadataUpdate"], d: ["EntryPoint"] },
      { "c|MetadataUpdate": 1, "d|EntryPoint": 500 },
      6,
    );
    expect(rows.map(r => r.adID)).toEqual(["b", "d", "c", "a"]);
  });
});

// ── Enrichment before Live ────────────────────────────────────────────────────

// Enrichment Missing below Live is labelled expected; on Shipped it is real work.
test.describe("enrichment before Live", () => {
  test("missing enrichment on Processing is by design — not work", () => {
    const [m] = rowsFor({ a: "Processing" }, { a: ["Enrichment"] });
    expect(m.expected).toBe(true);
    expect(m.action).toBe("No — by design until Live");
    expect(m.why).toContain("does not run until the merchant is Live");
  });

  test("…and on Merchant Testing", () => {
    const [m] = rowsFor({ a: "Merchant Testing" }, { a: ["Enrichment"] });
    expect(m.expected).toBe(true);
  });

  test("but on Shipped it IS work — enrichment is owed there", () => {
    const [m] = rowsFor({ a: "Shipped" }, { a: ["Enrichment"] });
    expect(m.expected).toBe(false);
    expect(m.action).toBe("Yes — never triggered");
  });

  // Only the Enrichment row is by design; the other two steps on the same merchant are still work.
  test("the carve-out is enrichment-only — other steps on Processing are still work", () => {
    const rows = rowsFor({ a: "Processing" }, { a: ["Enrichment", "ProductIngestion", "EntryPoint"] });
    expect(rows.filter(r => r.expected).map(r => r.step)).toEqual(["Enrichment"]);
    expect(rows.filter(r => !r.expected).length).toBe(2);
  });
});

// ── Enrichment FAILED is tracked everywhere ───────────────────────────────────

// enrichmentFailedRows: Failed is reported in any state, Missing is not, client-blocked excluded.
test.describe("enrichment failed", () => {
  // A Failed-enrichment merchant in the given state, plus its PiRow.
  const failed = (adID: string, Status: string) => ({
    parsed: parse([row({ AdID: adID, Status, EnrichmentStage2Status: "Failed" })]),
    pi: [pi({ adID, readinessEnrichmentStatus: "Failed" })],
  });

  test("a failure on Processing is reported — a failure is never 'by design'", () => {
    const f = failed("a", "Processing");
    const out = enrichmentFailedRows(f.parsed, f.pi);
    expect(out.map(o => o.adID)).toEqual(["a"]);
    expect(out[0].group).toBe("processing");
  });

  test("a failure on Merchant Testing is reported", () => {
    const f = failed("a", "Merchant Testing");
    expect(enrichmentFailedRows(f.parsed, f.pi)[0].group).toBe("merchant_testing");
  });

  test("a MISSING enrichment is not a failure — it stays off this list", () => {
    const parsed = parse([row({ AdID: "a", Status: "Processing", EnrichmentStage2Status: "" })]);
    expect(enrichmentFailedRows(parsed, [pi({ adID: "a" })])).toEqual([]);
  });

  // WooCommerce credentials ⇒ client-blocked (re-OAuth) ⇒ out of scope everywhere (§2).
  test("client-blocked merchants stay excluded — they are out of scope everywhere", () => {
    const parsed = parse([row({ AdID: "a", Status: "Processing", EnrichmentStage2Status: "Failed" })]);
    const blocked = pi({
      adID: "a", readinessEnrichmentStatus: "Failed", verdict: "not_reached",
      failedSteps: [{ stepName: "ProductIngestion", status: "Failed", errorMessage: "WooCommerce credentials not found for advertiser a" }],
    });
    expect(enrichmentFailedRows(parsed, [blocked])).toEqual([]);
  });
});

// ── Manual triggers read from the Discussion ──────────────────────────────────

// Discussion parsing: "triggered manually" posts, with or without a step name.
test.describe("manual triggers (Discussion)", () => {
  // One Discussion comment `hoursAgo` hours old by a fake user.
  const disc = (text: string, hoursAgo = 1, user = "someone@.com") =>
    ({ timestamp: new Date(Date.now() - hoursAgo * HOUR).toISOString(), user, type: "comment", text });

  test('a "triggered manually" post is picked up, with its step', () => {
    const [m] = parseManualTriggers([disc("ProductIngestion triggered manually by ops")]);
    expect(m.step).toBe("ProductIngestion");
    expect(m.user).toContain("@");
  });

  test("prose spelling of the step name still resolves", () => {
    const [m] = parseManualTriggers([disc("Product Ingestion was manually triggered")]);
    expect(m.step).toBe("ProductIngestion");
  });

  test("a post naming no step is kept, not dropped — it is still evidence", () => {
    const [m] = parseManualTriggers([disc("Onboarding triggered manually")]);
    expect(m.step).toBe("");
    expect(m.text).toContain("triggered manually");
  });

  test("unrelated discussion posts are ignored", () => {
    expect(parseManualTriggers([disc("Tests finished: fail (session: abc)")])).toEqual([]);
  });

  test("newest first", () => {
    const out = parseManualTriggers([
      disc("EntryPoint triggered manually", 50),
      disc("MetadataUpdate triggered manually", 2),
    ]);
    expect(out.map(o => o.step)).toEqual(["MetadataUpdate", "EntryPoint"]);
  });

  // The ledger recorded nothing before 2026-08-21, so a Discussion trigger alone must suppress.
  test("a manual trigger suppresses a step our ledger never saw", () => {
    const parsed = parse([row({ AdID: "a", Status: "Processing" })]);
    const piRows = [pi({
      adID: "a", missingRequired: ["ProductIngestion"],
      manualTriggers: parseManualTriggers([disc("ProductIngestion triggered manually", 1)]),
    })];
    const [m] = missingStepRows(parsed, piRows, history({}), 6);
    expect(m.action).toMatch(/^No — triggered/);
    expect(m.triggerSource).toBe("discussion (manual)");
    expect(m.manualNote).toContain("manual trigger");
  });

  // Both sources present: the newest one decides, both are named, counts add up.
  test("the more recent source wins, and is named", () => {
    const parsed = parse([row({ AdID: "a", Status: "Processing" })]);
    // ledger 2h ago, discussion 40h ago → ledger is newer
    const piRows = [pi({
      adID: "a", missingRequired: ["ProductIngestion"],
      manualTriggers: parseManualTriggers([disc("ProductIngestion triggered manually", 40)]),
    })];
    const [m] = missingStepRows(parsed, piRows, history({ "a|ProductIngestion": 2 }), 6);
    expect(m.triggerSource).toBe("hub ledger + discussion (manual)");
    expect(m.action).toMatch(/^No — triggered/);
    expect(m.triggerCount).toBe(2);
  });

  // "Onboarding triggered manually" names no step, so it cannot suppress ProductIngestion — it is
  // reported as context only.
  test("an unattributed manual trigger NEVER suppresses a specific step", () => {
    const parsed = parse([row({ AdID: "a", Status: "Processing" })]);
    const piRows = [pi({
      adID: "a", missingRequired: ["ProductIngestion"],
      manualTriggers: parseManualTriggers([disc("Onboarding triggered manually", 1)]),
    })];
    const [m] = missingStepRows(parsed, piRows, history({}), 6);
    expect(m.action).toBe("Yes — never triggered");     // still actionable
    expect(m.merchantNote).toContain("naming no step");  // …but the context is reported
  });

  // PiRow without manualTriggers = Discussion unread: the verdict says so (UNKNOWN), not "clean".
  test("an unread Discussion is stated as such, not reported as a clean slate", () => {
    const parsed = parse([row({ AdID: "a", Status: "Processing" })]);
    const [m] = missingStepRows(parsed, [pi({ adID: "a", missingRequired: ["ProductIngestion"] })], history({}), 6);
    expect(m.action).toBe("Yes — never triggered");
    expect(m.why).toMatch(/Discussion was not read/);
  });

  // manualTriggers: [] = read and empty ⇒ "both clean".
  test("a read-but-empty Discussion says the opposite — both sources clean", () => {
    const parsed = parse([row({ AdID: "a", Status: "Processing" })]);
    const [m] = missingStepRows(parsed, [pi({ adID: "a", missingRequired: ["ProductIngestion"], manualTriggers: [] })], history({}), 6);
    expect(m.why).toMatch(/both clean/);
  });
});

// ── The ledger keys ───────────────────────────────────────────────────────────

// Ledger keys: canonical step key from a portal name; history keyed per step.
test.describe("retrigger ledger keys", () => {
  test("portal step names map to the API's own step keys", () => {
    expect(toStepKey("ProductIngestion (Shopify StoreFront API error)")).toBe("ProductIngestion");
    expect(toStepKey("productingestion")).toBe("ProductIngestion");
    expect(toStepKey("Advertiser eligibility check: NotEligible")).toBe("");
    expect(toStepKey(undefined)).toBe("");
  });

  test("history is keyed per STEP, not per merchant", () => {
    expect(stepAction("ProductIngestion")).toBe("onboarding:ProductIngestion");
    expect(stepAction("EntryPoint")).not.toBe(stepAction("ProductIngestion"));
  });

  test("agoLabel reads as elapsed time, and is blank for a non-date", () => {
    expect(agoLabel(new Date(Date.now() - 30 * 60_000).toISOString())).toBe("30m ago");
    expect(agoLabel(new Date(Date.now() - 50 * HOUR).toISOString())).toMatch(/^2d /);
    expect(agoLabel("")).toBe("");
  });
});
