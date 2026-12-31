/**
 * tests/step-candidates.spec.ts
 *
 * ONE rule, two surfaces (2026-09-23). `stepCandidates()` is the single canonicaliser from
 * the portal's rollup step names to retrigger candidates, and BOTH the "Missing Steps
 * (Action)" sheet (`missingStepRows`) and the Merchant Fixer's write path read it.
 *
 * What this pins:
 *   - a step name outside STEP_KEYS is KEPT with `stepKey: ""`, never dropped. The fixer
 *     used to map-and-filter, so a merchant whose missing steps were ALL unmappable
 *     produced no row, no held entry and no log line — UNKNOWN rendered as clean.
 *   - the drop was platform-skewed: `ProductIndexCreation` is the non-Shopify name
 *     (35 non-Shopify vs 1 Shopify on the 2026-09-08 Processing pull) and it maps to
 *     nothing, so WooCommerce / WordPress merchants were the ones that vanished.
 *   - the sheet and the fixer see the SAME step list for the same payload.
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 */

// Pins: OPERATING-RULES.md §2c ('…and a step the gate never SAW is not a refusal';
// 'The guardrail is platform-BLIND') and §5/§6 (platformLabel is the one platform rule).
// Modules: retrigger-guard.ts (stepCandidates), mcp-validation.ts (missingStepRows — the
// 'Missing Steps (Action)' sheet), product-index.ts (platformLabel, isShopifyAdId, PLATFORM_UNKNOWN).
import { test, expect } from "@playwright/test";
import { categorize, missingStepRows, type ParsedResult } from "../tools/modules/mcp-validation";
import { stepCandidates, type TriggerHistory } from "../tools/modules/retrigger-guard";
import { platformLabel, isShopifyAdId, PLATFORM_UNKNOWN, type PiRow } from "../tools/modules/product-index";

type Row = Record<string, string>;

// Default row: in-scope P3 Processing MCP merchant, Eligible + Safe, no Platform column — so the
// platform has to come from the adID fallback.
const row = (over: Partial<Row> & { AdID: string }): Row => ({
  Status: "Processing", Experience: "MCP", CosmosMetadata: '{"isEligible":"Eligible"}', SafetyCheckStatus: "Safe",
  EnrichmentStage2Status: "", IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True",
  ...over,
});

// A read-and-clean PiRow; tests set missingRequired (the rollup's MISSING list).
const pi = (over: Partial<PiRow> & { adID: string }): PiRow => ({
  verdict: "pass", statusLabel: "Success", errorDetails: "",
  failedSteps: [], skippedSteps: [], missingRequired: [],
  ...over,
} as PiRow);

const parse = (rows: Row[]): ParsedResult =>
  categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });

// A trigger history with nothing recorded for any step/action/merchant (never triggered),
// so the guardrail's verdict depends only on the step itself.
const emptyHistory = () => {
  const none: TriggerHistory = { last: "", count: 0, hoursAgo: null };
  return {
    forStep: () => none, forAction: () => none, forMerchant: () => none,
    since: new Date(0).toISOString(), size: 0,
  };
};

// ── The canonicaliser ─────────────────────────────────────────────────────────

// Scenario: canonicalising portal rollup names to candidates. Guards the 2026-09-23 bug where
// unmappable names were filtered out locally and whole merchants vanished from Step Retrigger.
test.describe("stepCandidates — an unmappable name is kept, never dropped", () => {
  // A known name maps to its retrigger key as a MISSING candidate.
  test("a valid portal name resolves to its retrigger key", () => {
    expect(stepCandidates(["ProductIngestion"], [])).toEqual([
      { step: "ProductIngestion", stepKey: "ProductIngestion", kind: "missing" },
    ]);
  });

  test("the parenthetical detail is stripped, and stripping is idempotent", () => {
    // Raw rollup entry vs one already cleaned by analyzeSteps().missingRequired — the two
    // callers hand this function different shapes and must get the same answer.
    const raw   = stepCandidates(["ProductIngestion (Shopify StoreFront API error 401)"], []);
    const clean = stepCandidates(["ProductIngestion"], []);
    expect(raw).toEqual(clean);
  });

  test("ProductIndexCreation — the non-Shopify name — survives with no key", () => {
    // 35 non-Shopify merchants vs 1 Shopify one (2026-09-08). The old extractStepKeys
    // deleted it here, before the guardrail could refuse it by name.
    const out = stepCandidates(["ProductIndexCreation", "MilvusProductIndexCreation"], []);
    expect(out.map(c => c.step)).toEqual(["ProductIndexCreation", "MilvusProductIndexCreation"]);
    expect(out[0].stepKey).toBe("");
    expect(out[1].stepKey).toBe("MilvusProductIndexCreation");
  });

  test("a merchant whose EVERY missing step is unmappable still produces candidates", () => {
    // This is the whole bug: length 0 here is what made the fixer skip the merchant.
    const out = stepCandidates(["ProductIndexCreation", "AdvertiserEnrichmentConfig", "CosmosDBOnboarding"], []);
    expect(out).toHaveLength(3);
    expect(out.every(c => c.stepKey === "")).toBe(true);
  });

  // Same step in both lists => one MISSING candidate; other failed names remain 'failed'.
  test("MISSING outranks FAILED for the same step — a step cannot be both", () => {
    const out = stepCandidates(["ProductIngestion"], ["ProductIngestion", "MetadataUpdate"]);
    expect(out).toEqual([
      { step: "ProductIngestion", stepKey: "ProductIngestion", kind: "missing" },
      { step: "MetadataUpdate",   stepKey: "MetadataUpdate",   kind: "failed"  },
    ]);
  });

  // Names differing only in case collapse to one candidate (fire once).
  test("deduped per name, case-insensitively", () => {
    expect(stepCandidates(["MetadataUpdate", "metadataupdate"], [])).toHaveLength(1);
  });

  // Non-array inputs => [] without throwing (the caller treats an absent rollup as UNKNOWN).
  test("a non-array rollup is no candidates, not a throw — an absent rollup is UNKNOWN upstream", () => {
    expect(stepCandidates(undefined, null)).toEqual([]);
    expect(stepCandidates("ProductIngestion", 7)).toEqual([]);
  });

  // Blank, whitespace and detail-only entries are not steps.
  test("blank and whitespace entries are not candidates", () => {
    expect(stepCandidates(["", "   ", "(detail only)"], [])).toEqual([]);
  });
});

// ── The pair: the sheet and the fixer read the same function ──────────────────

// Scenario: the sheet (missingStepRows) and the fixer (stepCandidates) see the same steps for a
// non-Shopify merchant ('precisionwp.net' is a non-Shopify adID). The trailing 6 is
// stepCooldownHours (the legacy 6h step cooldown). Guards: §5 drift between the two surfaces.
test.describe("one rule, two surfaces", () => {
  // The exact shape a WooCommerce / WordPress merchant comes back with.
  const MISSING = ["ProductIndexCreation", "MilvusProductIndexCreation"];

  test("every candidate the fixer sees has a row on Missing Steps (Action)", () => {
    const parsed = parse([row({ AdID: "precisionwp.net" })]);
    const rows = missingStepRows(parsed, [pi({ adID: "precisionwp.net", missingRequired: MISSING })],
                                 emptyHistory(), 6);
    // The fixer's candidate list, from the same function it now calls. Compared as SETS:
    // the sheet re-sorts by band then actionability (never-triggered first), which is its
    // own rule — what must not differ is WHICH steps the two surfaces see.
    const cands = stepCandidates(MISSING, []);
    expect(new Set(rows.map(r => r.step))).toEqual(new Set(cands.map(c => c.step)));
    expect(new Set(rows.map(r => r.stepKey))).toEqual(new Set(cands.map(c => c.stepKey)));
  });

  test("the unmappable half of the pair is named on the sheet, not silently absent", () => {
    const parsed = parse([row({ AdID: "precisionwp.net" })]);
    const rows = missingStepRows(parsed, [pi({ adID: "precisionwp.net", missingRequired: MISSING })],
                                 emptyHistory(), 6);
    const pic = rows.find(r => r.step === "ProductIndexCreation");
    expect(pic).toBeDefined();
    expect(pic!.stepKey).toBe("");
    expect(pic!.action).toContain("not retriggerable");
    // …and the automated gate refuses it BY NAME rather than never seeing it.
    expect(pic!.autoEligible).toBe(false);
    expect(pic!.guard).toContain("not retriggerable");
  });

  test("the mappable half is still cleared to fire — the fix does not suppress real work", () => {
    const parsed = parse([row({ AdID: "precisionwp.net" })]);
    const rows = missingStepRows(parsed, [pi({ adID: "precisionwp.net", missingRequired: MISSING })],
                                 emptyHistory(), 6);
    const vectorindex = rows.find(r => r.step === "MilvusProductIndexCreation");
    expect(vectorindex!.stepKey).toBe("MilvusProductIndexCreation");
    expect(vectorindex!.autoEligible).toBe(true);
  });

  test("the guardrail stays platform-BLIND — the label is reported, never a filter", () => {
    // Scenario: identical Shopify and non-Shopify inputs get identical verdicts. Guards: any
    // platform filter creeping into the retrigger path.
    const parsed = parse([row({ AdID: "sample-store.example" }), row({ AdID: "precisionwp.net" })]);
    const rows = missingStepRows(parsed, [
      pi({ adID: "sample-store.example", missingRequired: ["MetadataUpdate"] }),
      pi({ adID: "precisionwp.net",    missingRequired: ["MetadataUpdate"] }),
    ], emptyHistory(), 6);
    // Same step, same state, same history ⇒ the same verdict on both platforms.
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map(r => r.autoEligible))).toEqual(new Set([true]));
  });
});

// ── Platform, said once ───────────────────────────────────────────────────────

// Scenario: platformLabel precedence — portal value > Shopify-provable adID > UNKNOWN.
// Guards: guessing WooCommerce for every non-Shopify adID (it relabelled WordPress merchants).
test.describe("platformLabel is the one platform rule", () => {
  // Only *.myshopify.com proves a platform.
  test("only Shopify is provable from an adID", () => {
    expect(isShopifyAdId("sample-store.example")).toBe(true);
    expect(isShopifyAdId("precisionwp.net")).toBe(false);
    expect(platformLabel("sample-store.example")).toBe("Shopify");
  });

  test("a non-Shopify adID is UNKNOWN, never guessed into WooCommerce", () => {
    // WooCommerce and WordPress share the slug shape. An earlier copy answered
    // "WooCommerce" for both and silently relabelled every WordPress advertiser.
    expect(platformLabel("precisionwp.net")).toBe(PLATFORM_UNKNOWN);
    expect(platformLabel("vehillanos-com-co")).toBe(PLATFORM_UNKNOWN);
  });

  // The portal's Platform wins even when it disagrees with the adID.
  test("the PORTAL's own value always wins over the adID fallback", () => {
    expect(platformLabel("precisionwp.net", "WordPress")).toBe("WordPress");
    expect(platformLabel("precisionwp.net", "WooCommerce")).toBe("WooCommerce");
    // …including when it disagrees with the host: the portal read it, we inferred it.
    expect(platformLabel("sample-store.example", "WooCommerce")).toBe("WooCommerce");
  });

  // A blank portal value falls back to the adID rule.
  test("a blank portal value falls back rather than blanking the cell", () => {
    expect(platformLabel("sample-store.example", "   ")).toBe("Shopify");
    expect(platformLabel("precisionwp.net", "")).toBe(PLATFORM_UNKNOWN);
  });

  // No adID => '' (nothing to label), distinct from UNKNOWN platform.
  test("no adID is the empty string — there is nothing to label", () => {
    expect(platformLabel("")).toBe("");
    expect(platformLabel("   ")).toBe("");
  });

  // The value the sheet's Platform column will print for a non-Shopify row.
  test("the export's Platform column reads through the same function", () => {
    const parsed = parse([row({ AdID: "precisionwp.net" })]);
    const rows = missingStepRows(parsed, [pi({ adID: "precisionwp.net", missingRequired: ["MetadataUpdate"] })],
                                 emptyHistory(), 6);
    // `missingStepRows` carries the adID; the sheet derives Platform from it with
    // `platformOf` → `platformLabel`. Pin the value the sheet will print.
    expect(platformLabel(rows[0].adID)).toBe(PLATFORM_UNKNOWN);
  });
});
