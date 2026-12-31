/**
 * tests/no-products-ingest.spec.ts
 *
 * "Product Ingestion: No products were uploaded for advertiser … (processed 0)" — the
 * Onboarding tab's new (2026-09-21, Shopify) ingestion error, and the rule that files it.
 *
 * WHY THIS IS ITS OWN CLASS. Every other merchant-side rule means "we never read the
 * store" (suspended · WAF · DNS · TLS · 4xx · 5xx). This one means we DID read it and it
 * returned zero products — which is precisely why everything downstream (Collection
 * Ingestion · Enrichment · Entry Point · Metadata Update) reads Skipped, and why the
 * merchant never leaves Processing or upgrades to BA. Before the rule existed the wording
 * matched nothing and the real blocker was shown as an unclassified REVIEW error.
 *
 * The cause stays UNDETERMINED: the portal names two and chooses neither.
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 */

// Pins: OPERATING-RULES.md §1 ('we never read the store' vs 'we read it and it was empty' —
// the no_products rule, UNDETERMINED, ranked below transport rules, vetoed by OURS_INGEST_RE)
// and §2 (merchant-side blocked is out of scope in ANY state, Shipped included).
// Modules: product-index.ts (merchantIngestBlocker, isMerchantBlocked, classifyIngestError,
// classifyBlocker) and mcp-validation.ts (Merchant-Side Ingestion part, Summary subtraction).
import { test, expect } from "@playwright/test";
import * as XLSX from "xlsx";
import { buildOutputExcel, categorize, type ParsedResult } from "../tools/modules/mcp-validation";
import { partSheet, mergedSheetOf } from "../tools/modules/mcp-validation";
import {
  merchantIngestBlocker, isMerchantBlocked, classifyIngestError, classifyBlocker,
  type PiRow, type StepIssue,
} from "../tools/modules/product-index";

type Row = Record<string, string>;

// Fixture: a Shipped (P1) MCP Shopify row that is otherwise fully in scope — so any exclusion
// seen in the workbook can only come from the ingestion blocker on its PiRow.
const row = (over: Partial<Row> & { AdID: string }): Row => ({
  Status: "Shipped", Experience: "MCP", Platform: "Shopify", CosmosMetadata: '{"isEligible":"Eligible"}',
  SafetyCheckStatus: "Safe", EnrichmentStage2Status: "NotStarted",
  IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True",
  ...over,
});

const parse = (rows: Row[]): ParsedResult =>
  categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });

// Builds the per-merchant index-run row (PiRow) with the given failed steps as
// [stepName, errorMessage] pairs; everything else read-and-empty (discussionRead: true).
const piRow = (adID: string, steps: Array<[string, string]>, over: Partial<PiRow> = {}): PiRow => ({
  adID,
  verdict: "failed",
  statusLabel: "Blocked on ProductIngestion",
  errorDetails: "",
  failedSteps: steps.map(([stepName, errorMessage]): StepIssue =>
    ({ stepName, status: "Failed", errorMessage })),
  skippedSteps: [], missingRequired: [], allSteps: [],
  readinessEnrichmentStatus: "", discussionRead: true,
  ...over,
} as PiRow);

// ── The anchor error, verbatim from the live Onboarding tab ──────────────────

// Fixture: the anchor error text copied from the portal's Onboarding tab (two named causes:
// no ACTIVE products on the sales channel, or credentials that cannot see them).
const NO_PRODUCTS =
  "No products were uploaded for advertiser sample-store.example (processed 0). " +
  "Verify the store has ACTIVE products published to the sales channel used by the app, " +
  "and that the Storefront and Admin API credentials grant access to them.";

/** The same message as the tab prints it, with the step name in front. */
const NO_PRODUCTS_TAB = `Product Ingestion: ${NO_PRODUCTS}`;

// Fixture: a determined transport failure (host suspended page served as HTML) used to prove
// the transport rule outranks the empty catalogue.
const SUSPENDED =
  "Storefront for 'moshaverfroshgah.ir' returned a non-JSON payload (HTTP 200, content-type: none). " +
  'Payload starts: <!DOCTYPE html> <html> <head> <title>Account Suspended</title>';

// Classify one error text as if it were the only failure on the given step.
const blockerOf = (text: string, step = "productIngestion") =>
  merchantIngestBlocker(piRow("c1zcbi-k3", [[step, text]]));

// ── 1. The rule ───────────────────────────────────────────────────────────────

// Scenario: the anchor error is classified as no_products, merchant-side, cause UNDETERMINED.
// Guards: the pre-rule behaviour where it matched nothing and showed as an unclassified REVIEW.
test.describe("no_products — the store answered with an empty catalogue", () => {
  // Kind, determined=false, label/action wording, and the verbatim reason are all asserted.
  test("the anchor error is filed merchant-side as no_products, cause UNDETERMINED", () => {
    const b = blockerOf(NO_PRODUCTS)!;
    expect(b.kind).toBe("no_products");
    expect(b.determined, "the portal names TWO causes and picks neither").toBe(false);
    expect(b.label).toMatch(/CAUSE UNDETERMINED/);
    expect(b.label).toMatch(/processed 0/);
    expect(b.action).toMatch(/ACTIVE products/i);
    expect(b.action).toMatch(/sales channel/i);
    expect(b.reason, "the portal's sentence is carried verbatim").toBe(NO_PRODUCTS);
  });

  // The tab prefixes the step name ('Product Ingestion: ...'); the rule must still match.
  test("the step-prefixed form the tab prints classifies identically", () => {
    expect(blockerOf(NO_PRODUCTS_TAB)!.kind).toBe("no_products");
  });

  // Host extraction handles the UNQUOTED advertiser host this producer emits.
  test("the advertiser the message names lands in the Storefront Host column", () => {
    // Named UNQUOTED by this producer — the quoted/URL patterns never saw it.
    expect(blockerOf(NO_PRODUCTS)!.host).toBe("sample-store.example");
  });

  // A bare slug is an identifier, not a host — the Storefront Host column stays blank.
  test("a bare adID slug is NOT reported as a storefront host", () => {
    const b = blockerOf("No products were uploaded for advertiser someshopslug (processed 0).")!;
    expect(b.kind).toBe("no_products");
    expect(b.host, "an identifier is not a host — the column must not invent one").toBe("");
  });

  // The credential branch could be an app-scope bug of ours; that hint must ride on the row.
  test("the credential branch rides along as an ours-hint, so a scope bug cannot hide in the carve-out", () => {
    const b = blockerOf(NO_PRODUCTS)!;
    expect(b.oursAlso).toMatch(/app scope/i);
    expect(b.oursAlso).toMatch(/confirm before mailing/i);
  });

  // no_products makes the merchant merchant-side blocked (off every work sheet).
  test("the merchant is merchant-side blocked — a retrigger cannot create a product", () => {
    expect(isMerchantBlocked(piRow("c1zcbi-k3", [["productIngestion", NO_PRODUCTS]]))).toBe(true);
  });

  // The per-error classifier gives the same answer as the merchant-level one (§5 one rule).
  test("classifyIngestError agrees: Merchant / no_products / excludes, and NOT determined", () => {
    const c = classifyIngestError("productIngestion", NO_PRODUCTS);
    expect(c.verdict).toBe("Merchant");
    expect(c.kind).toBe("no_products");
    expect(c.excludes).toBe(true);
    expect(c.determined).toBe(false);
  });

  // classifyBlocker names the merchant and must NOT fall to the generic auth/re-OAuth advice.
  test("classifyBlocker names the merchant instead of dropping the error into triage", () => {
    const c = classifyBlocker("productIngestion", NO_PRODUCTS);
    expect(c.owner).toBe("Merchant (client)");
    expect(c.owner).not.toMatch(/triage/i);
    expect(c.actionable, "nothing here is an engineering action").toBe(false);
    // ⚠ The sentence mentions credentials. The generic auth rule would have sent the
    // merchant to re-authorize a credential that may be working perfectly.
    expect(c.action).not.toMatch(/auth expired|reconnect the app/i);
    expect(c.action).toMatch(/sales channel/i);
  });
});

// ── 2. What the rule must NOT swallow ────────────────────────────────────────

// Scenario: texts that look like an empty catalogue but are OUR failures (OOM, index capacity,
// our deserializer). Guards: the OURS_INGEST_RE veto being lost, billing our outage to merchants.
test.describe("no_products never files one of OUR failures as the merchant's", () => {
  const OURS: Array<[string, string]> = [
    ["OutOfMemory", "Exception of type 'System.OutOfMemoryException' was thrown. No products were uploaded (processed 0)."],
    ["index capacity", "Index creation failed for advertiser c1zcbi-k3: no available index resources in any region. Processed 0 products."],
    ["our deserializer", "The JSON value could not be converted to System.String. Path: $[0].image.src | 0 products ingested."],
  ];
  for (const [why, text] of OURS) {
    test(`OURS — ${why}: stays on every work sheet`, () => {
      expect(blockerOf(text), `${why} must not carve the merchant out`).toBeUndefined();
      expect(isMerchantBlocked(piRow("m", [["productIngestion", text]]))).toBe(false);
    });
  }

  // Two errors on one merchant: the determined transport cause (sibling step) wins the kind,
  // but the empty-catalogue text is still carried in allReasons.
  test("a determined transport cause on a sibling step still outranks the empty catalogue", () => {
    // The store never answered at all — that is the deeper cause, and it is determined.
    const b = merchantIngestBlocker(piRow("mixed", [
      ["productIngestion", NO_PRODUCTS],
      ["collectionIngestion", SUSPENDED],
    ]))!;
    expect(b.kind).toBe("account_suspended");
    expect(b.determined).toBe(true);
    expect(b.allReasons, "the empty-catalogue error is still carried on the row").toContain("processed 0");
  });

  // §1: merchant wordings are only trusted on ingestion steps.
  test("the same wording on a NON-ingestion step is not filed merchant-side", () => {
    // Domain rule 1: the merchant rules were only ever validated against ingestion steps.
    expect(blockerOf(NO_PRODUCTS, "searchConfiguration")).toBeUndefined();
  });
});

// ── 3. The workbook ──────────────────────────────────────────────────────────

// Scenario: end-to-end workbook — where a no_products merchant appears and where it must not.
// Guards: the merchant leaking onto 'Shipped - Why Not BA' or reading 'In scope'.
test.describe("the export", () => {
  // Listed on Merchant-Side Ingestion with kind, two-cause note, ours-hint and verbatim text.
  test("the merchant is on Merchant-Side Ingestion, named, and off the BA worklist", async () => {
    const rows = [row({ AdID: "c1zcbi-k3" })];
    const pis  = [piRow("c1zcbi-k3", [["productIngestion", NO_PRODUCTS]])];
    const wb   = XLSX.read(await buildOutputExcel(parse(rows), pis, null), { type: "buffer" });

    const mi = XLSX.utils.sheet_to_json(partSheet(wb, "Merchant-Side Ingestion"), { header: 1 }) as (string | number)[][];
    const head = mi[0].map(String);
    const body = mi.slice(1).find(r => String(r[0]) === "c1zcbi-k3")!;
    expect(body, "the merchant must be listed on their own worklist").toBeTruthy();
    expect(String(body[head.indexOf("Blocker Kind")])).toBe("no_products");
    // The UNDETERMINED cell says WHICH kind of unknown this is — two named causes, not none.
    expect(String(body[head.indexOf("Cause Determined?")])).toMatch(/TWO causes/);
    expect(String(body[head.indexOf("⚠ Also OURS (not the merchant's)")])).toMatch(/app scope/i);
    expect(String(body[head.indexOf("Blocker (verbatim)")])).toContain("processed 0");

    // …and off the sheet that asks why a Shipped merchant has not upgraded: the answer is
    // the merchant, and it is spelled out above rather than repeated as an open question.
    const why = XLSX.utils.sheet_to_json(partSheet(wb, "Shipped - Why Not BA"), { header: 1 }) as (string | number)[][];
    expect(why.slice(1).some(r => String(r[0]) === "c1zcbi-k3")).toBe(false);
  });

  // A blocker outranks the state: Shipped + blocked reads 'Out of scope' and the Summary
  // prints the subtraction (1 before carve-out, 1 blocked, 0 workable).
  test("a BLOCKER OUTRANKS THE STATE — a Shipped merchant with one is never called in scope", async () => {
    // 2026-09-21, ops: "even shipped, if any of blocked reason, it is out of scope."
    const rows = [row({ AdID: "c1zcbi-k3" })];               // Status: Shipped → P1
    const pis  = [piRow("c1zcbi-k3", [["productIngestion", NO_PRODUCTS]])];
    const wb   = XLSX.read(await buildOutputExcel(parse(rows), pis, null), { type: "buffer" });

    const mi   = XLSX.utils.sheet_to_json(partSheet(wb, "Merchant-Side Ingestion"), { header: 1 }) as (string | number)[][];
    const iScope = mi[0].map(String).findIndex(h => h.startsWith("Scope"));
    expect(String(mi[1][iScope]), "Shipped does not make a blocked merchant workable").toMatch(/^Out of scope/);

    // The Summary prints the subtraction rather than applying it silently, so the roster
    // figure still reconciles: state + eligibility − blocked = workable.
    const sum = (XLSX.utils.sheet_to_json(partSheet(wb, "Summary"), { header: 1 }) as (string | number)[][])
      .map(r => [String(r[0] ?? ""), r[1]] as [string, unknown]);
    const find = (needle: string) => sum.find(([k]) => k.includes(needle));
    expect(find("BEFORE the blocked carve-out")?.[1]).toBe(1);
    expect(find("Merchant-side BLOCKED (out of scope in ANY state, Shipped included)")?.[1]).toBe(1);
    expect(find("In scope — WORKABLE")?.[1]).toBe(0);
  });
});
