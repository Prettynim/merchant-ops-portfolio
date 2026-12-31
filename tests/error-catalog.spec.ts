/**
 * tests/error-catalog.spec.ts
 *
 * The unique-error catalogue behind the "Error Catalog" sheet.
 *
 * Two things are load-bearing and both are locked here:
 *   1. GROUPING — raw errors carry a host, a cf-ray, an adID, a byte offset, an array
 *      index. Ungrouped, every occurrence is "unique" and the list is worthless. But
 *      over-normalising is just as bad: a 403 and a 404 are different failures and must
 *      never collapse into one row.
 *   2. REVIEW — an error no rule matches is reported as REVIEW, never guessed into
 *      Merchant (which would exclude the merchant) or Ours (which would bury it).
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 *
 * Rules: OPERATING-RULES.md §1 (ownership: JSON is checked first and never excludes; Merchant
 * only on an ingestion step; anything unmatched is REVIEW) and §8 ("carry both the normalised
 * signature and a verbatim sample"; worst first: REVIEW → JSON → Merchant → Ours). Module:
 * tools/modules/product-index.ts — errorSignature, classifyIngestError, catalogErrors,
 * jsonReviewRows, isJsonError, isMerchantBlocked; sheets `Error Catalog` and `JSON - Review`
 * via mcp-validation.ts buildOutputExcel.
 */

import { test, expect } from "@playwright/test";
import * as XLSX from "xlsx";
import { buildOutputExcel, categorize, type ParsedResult } from "../tools/modules/mcp-validation";
import {
  errorSignature, classifyIngestError, catalogErrors, jsonReviewRows, isJsonError,
  isMerchantBlocked,
  type PiRow, type StepIssue,
} from "../tools/modules/product-index";

type Row = Record<string, string>;
// Default row: in-scope Shipped MCP WooCommerce merchant.
const row = (AdID: string): Row => ({
  AdID, Status: "Shipped", Experience: "MCP", Platform: "WooCommerce", CosmosMetadata: '{"isEligible":"Eligible"}',
  SafetyCheckStatus: "Safe", EnrichmentStage2Status: "NotStarted",
  IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True",
});
// Runs the real categorizer (scope rules applied).
const parse = (rows: Row[]): ParsedResult =>
  categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });

// A failed PiRow carrying the given [step, error] pairs.
const pi = (adID: string, steps: Array<[string, string]>, over: Partial<PiRow> = {}): PiRow => ({
  adID, verdict: "failed", statusLabel: "Blocked on ProductIngestion", errorDetails: "",
  failedSteps: steps.map(([stepName, errorMessage]): StepIssue => ({ stepName, status: "Failed", errorMessage })),
  skippedSteps: [], missingRequired: [], allSteps: [],
  readinessEnrichmentStatus: "", discussionRead: true,
  ...over,
} as PiRow);

// The reported anchor, verbatim.
const JSON_CONV = "The JSON value could not be converted to System.String. Path: $[9].image.src | LineNumber: 0 | BytePositionInLine: 4013.";

// ── 1. Signature: what must collapse ─────────────────────────────────────────

// Variable parts that must be normalised away: array index, byte offset, host, cf-ray, adID,
// host:port, GUID, payload preview.
test.describe("errorSignature groups what varies per merchant", () => {
  // Asserts two error texts (each with its merchant's adID) produce one signature.
  const same = (a: string, b: string, adA = "", adB = "") =>
    expect(errorSignature(a, adA)).toBe(errorSignature(b, adB));

  test("the anchor error groups across different array index and byte offset", () => {
    same(JSON_CONV,
         "The JSON value could not be converted to System.String. Path: $[142].image.src | LineNumber: 0 | BytePositionInLine: 91.");
  });

  test("a quoted host is blanked", () => {
    same("Storefront for 'moshaverfroshgah.ir' returned a non-JSON payload",
         "Storefront for 'other-store.co.uk' returned a non-JSON payload");
  });

  test("a cf-ray is blanked — every request has its own", () => {
    same("blocked by Cloudflare bot protection (HTTP 403, reason: cf-mitigated=challenge, cf-ray: a3157de1da29b9aa-SEA)",
         "blocked by Cloudflare bot protection (HTTP 403, reason: cf-mitigated=challenge, cf-ray: b9911ee2fa38c1bb-LAX)");
  });

  test("the merchant's own adID is blanked", () => {
    same("Index creation failed for advertiser alpha-com: no available index resources",
         "Index creation failed for advertiser beta-org: no available index resources",
         "alpha-com", "beta-org");
  });

  test("a host:port in parentheses is blanked", () => {
    same("No such host is known. (nutritax.dk:443)", "No such host is known. (other.example:8443)");
  });

  test("a GUID is blanked", () => {
    same("Run 1b4e28ba-2fa1-11d2-883f-0016d3cca427 failed",
         "Run 7c9e6679-7425-40de-944b-e07fc1f90ae7 failed");
  });

  test("the per-merchant payload preview is truncated away", () => {
    same("returned a non-JSON payload. Payload starts: <!DOCTYPE html><title>Account Suspended</title>",
         "returned a non-JSON payload. Payload starts: <html><body>totally different markup</body>");
  });

  // Whitespace-only text yields "" so it never becomes a catalog row.
  test("an empty message yields an empty signature, never a row", () => {
    expect(errorSignature("")).toBe("");
    expect(errorSignature("   ")).toBe("");
  });
});

// ── 2. Signature: what must NOT collapse ─────────────────────────────────────

// Over-normalising guard: status codes and distinct causes must keep separate rows.
test.describe("errorSignature keeps what distinguishes failures", () => {
  const differ = (a: string, b: string) =>
    expect(errorSignature(a)).not.toBe(errorSignature(b));

  test("HTTP status codes survive — 403, 404 and 525 are different failures", () => {
    const f = (c: string) => `Failed to fetch products from WooCommerce API: Request failed with status code ${c}`;
    differ(f("403"), f("404"));
    differ(f("525"), f("403"));
    expect(errorSignature(f("525"))).toContain("525");
  });

  test("different causes never merge just because both are WooCommerce failures", () => {
    differ("Failed to fetch products from WooCommerce API: No such host is known. (a.dk:443)",
           "Failed to fetch products from WooCommerce API: The SSL connection could not be established, see inner exception");
  });

  // A dotted-vs-undotted split tore ONE error into TWO rows on the live run (Cloudflare
  // bot protection came out as 76 + 70 merchants, because the portal quotes the host on
  // one step and the adID slug on the other). One placeholder for every quoted value.
  test("a quoted host and a quoted slug for the SAME store group together", () => {
    expect(errorSignature("Storefront request for 'checklist.praia.online' was blocked"))
      .toBe(errorSignature("Storefront request for 'checklist-praia-online' was blocked"));
  });

  // The placeholder for any quoted value is neutral (`'<x>'`), never labelled as a host.
  test("the placeholder never claims to know what the quoted value is", () => {
    // 'System.OutOfMemoryException' is dotted but is not a host.
    expect(errorSignature("Exception of type 'System.OutOfMemoryException' was thrown."))
      .not.toContain("host");
    expect(errorSignature("Policy sync aborted: unexpected state 'PARTIAL'")).toContain("'<x>'");
  });
});

// ── 3. The verdict, and REVIEW ───────────────────────────────────────────────

// Verdicts per OPERATING-RULES.md §1.
test.describe("classifyIngestError", () => {
  test("a merchant-side ingest wording is Merchant, and it excludes", () => {
    const c = classifyIngestError("productIngestion", "Failed to fetch products from WooCommerce API: No such host is known. (a.dk:443)");
    expect(c.verdict).toBe("Merchant");
    expect(c.kind).toBe("dns");
    expect(c.excludes).toBe(true);
  });

  // Reclassified 2026-09-02: a JSON parser trace is produced by two OPPOSITE causes and the
  // text does not say which, so it is not attributed to anyone.
  test("a JSON parser trace is its own verdict — not ours, not theirs", () => {
    const c = classifyIngestError("collectionIngestion", JSON_CONV);
    expect(c.verdict).toBe("JSON");
    expect(c.kind).toBe("json_parse");
    expect(c.determined, "nothing about it is determined").toBe(false);
    expect(c.excludes, "an unattributed error must never take a merchant off the sheets").toBe(false);
    expect(c.action).toMatch(/our model may be wrong/i);
  });

  test("an unrecognised wording is REVIEW — never guessed into Merchant or Ours", () => {
    const c = classifyIngestError("shopPoliciesConfig", "Policy sync aborted: unexpected state 'PARTIAL' after 3 attempts");
    expect(c.verdict).toBe("REVIEW");
    expect(c.excludes).toBe(false);
    expect(c.action).toMatch(/add a rule/i);
    expect(c.action, "the owner heuristic must be labelled unconfirmed").toMatch(/unconfirmed/i);
  });

  // milvusProductIndexCreation is not an ingestion step, so a merchant wording there is not Merchant.
  test("a merchant wording on a NON-ingestion step is not filed as merchant-side", () => {
    // The merchant rules were written against ingestion steps; firing them elsewhere would
    // exclude a merchant off a step the rule was never validated on.
    const c = classifyIngestError("milvusProductIndexCreation", "Request failed with status code NotFound");
    expect(c.verdict).not.toBe("Merchant");
  });
});

// ── 4. The catalogue ─────────────────────────────────────────────────────────

// Fixture: two JSON traces on different steps (group to one row), one DNS failure (Merchant),
// two REVIEW wordings that differ only in the attempt count (group to one row).
test.describe("catalogErrors", () => {
  const ROWS = [
    pi("opulentbypamela-ro", [["collectionIngestion", JSON_CONV]]),
    pi("othershop-com", [["productIngestion", "The JSON value could not be converted to System.String. Path: $[142].image.src | LineNumber: 0 | BytePositionInLine: 91."]]),
    pi("dns-one", [["productIngestion", "Failed to fetch products from WooCommerce API: No such host is known. (a.dk:443)"]]),
    pi("weird-one", [["shopPoliciesConfig", "Policy sync aborted: unexpected state 'PARTIAL' after 3 attempts"]]),
    pi("weird-two", [["shopPoliciesConfig", "Policy sync aborted: unexpected state 'PARTIAL' after 9 attempts"]]),
  ];

  test("one row per signature — the same failure on many merchants is ONE entry", () => {
    const cat = catalogErrors(ROWS);
    const conv = cat.find(e => e.signature.includes("could not be converted"))!;
    expect(conv.merchants).toBe(2);
    expect(conv.occurrences).toBe(2);
    expect(conv.adIDs.sort()).toEqual(["opulentbypamela-ro", "othershop-com"]);
    // …and it names every step the wording showed up on.
    expect(conv.steps.sort()).toEqual(["collectionIngestion", "productIngestion"]);
  });

  // Sort order: REVIEW first, then by merchant count within a verdict.
  test("REVIEW sorts first — the un-triaged wordings are the top of the list", () => {
    const cat = catalogErrors(ROWS);
    expect(cat[0].cls.verdict).toBe("REVIEW");
    expect(cat[0].merchants, "…and within REVIEW, by blast radius").toBe(2);
  });

  test("a verbatim sample rides along, because the signature is lossy on purpose", () => {
    const conv = catalogErrors(ROWS).find(e => e.signature.includes("could not be converted"))!;
    expect(conv.sample).toContain("BytePositionInLine");
    expect(conv.signature).not.toContain("4013");
  });

  // A not_reached merchant's errorDetails (the upstream failure) is catalogued and marked upstream.
  test("the upstream not_reached errorDetails is catalogued too", () => {
    const cat = catalogErrors([pi("nr", [], {
      verdict: "not_reached", errorDetails: "Blocked on ProductIngestion: Request failed with status code Forbidden",
    } as Partial<PiRow>)]);
    expect(cat).toHaveLength(1);
    expect(cat[0].steps[0]).toContain("upstream");
  });

  test("a merchant with no failures contributes nothing — no empty rows", () => {
    expect(catalogErrors([pi("clean", [])])).toEqual([]);
  });
});

// ── 5. The sheet ─────────────────────────────────────────────────────────────

// Sheet-level checks over three merchants: one JSON, one Merchant (dns), one REVIEW.
test.describe("Error Catalog sheet", () => {
  const build = async () => {
    const pis = [
      pi("opulentbypamela-ro", [["collectionIngestion", JSON_CONV]]),
      pi("dns-one", [["productIngestion", "Failed to fetch products from WooCommerce API: No such host is known. (a.dk:443)"]]),
      pi("weird-one", [["shopPoliciesConfig", "Policy sync aborted: unexpected state 'PARTIAL' after 3 attempts"]]),
    ];
    const rows = pis.map(p => row(p.adID));
    return XLSX.read(await buildOutputExcel(parse(rows), pis, null), { type: "buffer" });
  };

  test("the sheet exists and carries one row per unique error", async () => {
    const wb = await build();
    expect(wb.SheetNames).toContain("Error Catalog");
    const rows = XLSX.utils.sheet_to_json<Record<string, string>>(wb.Sheets["Error Catalog"]);
    expect(rows).toHaveLength(3);
  });

  // No blank cell in the decisive columns (§0 "no cell is blank without saying why").
  test("every row states a verdict, an action and both forms of the error", async () => {
    const rows = XLSX.utils.sheet_to_json<Record<string, string>>((await build()).Sheets["Error Catalog"]);
    for (const r of rows) {
      for (const col of ["Verdict", "Cause", "What To Do", "Error (normalised signature)",
                         "Error (verbatim sample)", "Excluded From Sheets?", "Sample adIDs"]) {
        expect(String(r[col] ?? "").trim(), `${r["Sample adIDs"]} / ${col}`).not.toBe("");
      }
    }
  });

  test("REVIEW is spelled out, and says the merchant is still on the work sheets", async () => {
    const rows = XLSX.utils.sheet_to_json<Record<string, string>>((await build()).Sheets["Error Catalog"]);
    const rev = rows.find(r => String(r.Verdict).startsWith("REVIEW"))!;
    expect(rev["Verdict"]).toContain("unclassified");
    expect(rev["Excluded From Sheets?"]).toMatch(/^No/);
    expect(rev["Sample adIDs"]).toContain("weird-one");
  });

  // Excluded From Sheets?: only Merchant says Yes.
  test("only the merchant-side verdict excludes — JSON and REVIEW never do", async () => {
    const rows = XLSX.utils.sheet_to_json<Record<string, string>>((await build()).Sheets["Error Catalog"]);
    expect(rows.find(r => r.Verdict === "Merchant")!["Excluded From Sheets?"]).toMatch(/^Yes/);
    expect(rows.find(r => r.Verdict === "JSON")!["Excluded From Sheets?"]).toMatch(/^No/);
    expect(rows.find(r => String(r.Verdict).startsWith("REVIEW"))!["Excluded From Sheets?"]).toMatch(/^No/);
  });

  // Summary reconciliation: catalog size and the REVIEW count.
  test("the Summary reports the catalogue and counts the REVIEW bucket", async () => {
    const sum = (XLSX.utils.sheet_to_json((await build()).Sheets["Summary"], { header: 1 }) as unknown[][])
      .map(r => [String(r[0] ?? ""), r[1]] as [string, unknown]);
    expect(sum.find(([k]) => k.includes("ERROR CATALOG"))?.[1]).toBe(3);
    expect(sum.find(([k]) => k.includes("REVIEW"))?.[1]).toBe(1);
  });
});

// ── 6. JSON — Review ─────────────────────────────────────────────────────────
//
// Reported 2026-09-02 off the Step Matrix: a wall of `The JSON value could not be converted
// to System.String. Path: $[N].image.src`. A parser trace is produced by two OPPOSITE
// causes and the message does not say which — the store served something other than the
// JSON we asked for, OR the payload is valid and our model types `image.src` as a string
// when that store sends an object. So it is bucketed unattributed, and NOBODY is excluded.

// JSON - Review: every .NET parser wording is the JSON verdict, never excludes, and is listed
// with the model field so ops can tell "store sent HTML" from "our model type is wrong".
test.describe("JSON - Review", () => {
  const CONV  = (i: number, b: number) =>
    `The JSON value could not be converted to System.String. Path: $[${i}].image.src | LineNumber: 0 | BytePositionInLine: ${b}.`;
  const ANGLE = "'<' is an invalid start of a value. Path: $ | LineNumber: 0 | BytePositionInLine: 0.";
  const NOTOK = "The input does not contain any JSON tokens. Expected the input to start with a valid JSON token, when isFinalBlock is true.";

  test("every JSON parser wording lands in the JSON bucket", () => {
    for (const t of [CONV(9, 4013), CONV(21, 241750), ANGLE, NOTOK]) {
      expect(isJsonError(t), t.slice(0, 50)).toBe(true);
      expect(classifyIngestError("collectionIngestion", t).verdict).toBe("JSON");
    }
  });

  test("a JSON error NEVER excludes the merchant — that is the whole point", () => {
    for (const t of [CONV(1, 608), ANGLE, NOTOK]) {
      expect(isMerchantBlocked(pi("m", [["collectionIngestion", t]])), t.slice(0, 40)).toBe(false);
    }
  });

  // The portal's own "non-JSON payload (HTTP 200…)" diagnosis is NOT a parser trace — it keeps its
  // merchant-side kind.
  test("the portal's OWN storefront verdict is still merchant-side — it is not a parser trace", () => {
    // "returned a non-JSON payload (HTTP 200, content-type: none)" is a diagnosis with HTTP
    // evidence attached, not a stack trace. It keeps its merchant-side kind.
    const probe = "Storefront for 'shop.example' returned a non-JSON payload (HTTP 200, content-type: none).";
    expect(isJsonError(probe)).toBe(false);
    expect(classifyIngestError("productIngestion", probe).verdict).toBe("Merchant");
  });

  // Three sources: a step error, a not_reached errorDetails, and the rollup's
  // onboardingStatusDetail; each row names where it was found.
  test("rows carry the field, the path and the position, from BOTH surfaces", () => {
    const rows = jsonReviewRows([
      pi("universodosapato-com", [["collectionIngestion", CONV(1, 7843)]]),
      pi("nr", [], { verdict: "not_reached", errorDetails: CONV(3, 2909) } as Partial<PiRow>),
      pi("roll", [], { onboardingStatusDetail: CONV(21, 82271) } as Partial<PiRow>),
    ]);
    expect(rows).toHaveLength(3);
    for (const r of rows) {
      expect(r.field, "the array index is stripped so the property is filterable").toBe("image.src");
      expect(r.path).toMatch(/^\$\[\d+\]\.image\.src$/);
      expect(r.detail).toContain("BytePositionInLine");
      expect(r.error).toContain("could not be converted");
    }
    // …and each names WHERE it was found.
    expect(rows.map(r => r.source).sort()).toEqual([
      "Onboarding Status Detail (rollup)", "Onboarding Status Detail (rollup)",
      "Onboarding Summary — step error",
    ]);
  });

  // De-dup: the same trace on a step and in errorDetails is one row.
  test("the same trace on two surfaces is ONE row, not two", () => {
    const rows = jsonReviewRows([pi("dup", [["collectionIngestion", CONV(2, 1232)]], {
      errorDetails: CONV(2, 1232),
    } as Partial<PiRow>)]);
    expect(rows.filter(r => r.step === "collectionIngestion")).toHaveLength(1);
  });

  test("a merchant with no JSON error contributes no rows", () => {
    expect(jsonReviewRows([pi("clean", [["productIngestion", "Shopify API error: 502 Bad Gateway"]])])).toEqual([]);
  });

  // Sheet presence, including when there are no JSON errors (§8 written even when empty).
  test("the sheet exists, is written even when empty, and names the field", async () => {
    const pis = [pi("universodosapato-com", [["collectionIngestion", CONV(1, 7843)]])];
    const wb = XLSX.read(await buildOutputExcel(parse(pis.map(p => row(p.adID))), pis, null), { type: "buffer" });
    expect(wb.SheetNames).toContain("JSON - Review");
    const rows = XLSX.utils.sheet_to_json<Record<string, string>>(wb.Sheets["JSON - Review"]);
    expect(rows).toHaveLength(1);
    expect(rows[0]["Field (model property)"]).toBe("image.src");
    expect(rows[0]["Found On"]).toContain("Onboarding Summary");

    const empty = XLSX.read(await buildOutputExcel(parse([row("none")]), [pi("none", [])], null), { type: "buffer" });
    expect(empty.SheetNames, "an empty sheet still says the check RAN").toContain("JSON - Review");
  });

  // A JSON merchant must still appear on the work sheets — it was never attributed to anyone.
  test("a JSON merchant stays on the work sheets — it was never attributed", async () => {
    const pis = [pi("jsonshop", [["collectionIngestion", CONV(9, 4013)]])];
    const wb = XLSX.read(await buildOutputExcel(parse(pis.map(p => row(p.adID))), pis, null), { type: "buffer" });
    for (const name of ["Index", "Readiness", "Step Matrix"]) {
      const text = (XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, blankrows: false }) as unknown[][])
        .flat().map(v => String(v ?? "")).join("\n");
      expect(text, `jsonshop must still be on "${name}"`).toContain("jsonshop");
    }
  });
});
