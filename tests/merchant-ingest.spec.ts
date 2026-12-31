/**
 * tests/merchant-ingest.spec.ts
 *
 * Merchant-side WooCommerce ingestion blockers — the failures no engineer here can fix,
 * and the "Merchant-Side Ingestion" export sheet that lists them.
 *
 * The two anchor errors are the portal's own text, verbatim from the live tab.
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 *
 * Rules: OPERATING-RULES.md §1 (ownership — "WHOSE SERVER ANSWERED": a 5xx/429 from the
 * merchant's self-hosted WooCommerce origin is theirs, the same code from Shopify is ours; 5xx as
 * a class, 4xx one rule at a time; merchant wordings only on ingestion steps) and §2 (the
 * carve-out: isMerchantBlocked = credentials ∪ merchantIngestBlocker, off every work sheet,
 * listed on Merchant-Side Ingestion and counted on the Summary). Module: product-index.ts —
 * merchantIngestBlocker (kind / determined / host / evidence / oursAlso), classifyBlocker (owner
 * + action), isClientBlocked, isMerchantBlocked; sheets via mcp-validation.ts.
 * Reading order: §1 classifier → §2 owner routing → §3 the sheet → §4 the .NET client wordings
 * → §5 the whole-workbook leak scan.
 */

import { test, expect } from "@playwright/test";
import * as XLSX from "xlsx";
import { buildOutputExcel, categorize, computeStateReadiness, type ParsedResult } from "../tools/modules/mcp-validation";
import { partSheet, mergedSheetOf } from "../tools/modules/mcp-validation";
import {
  merchantIngestBlocker, classifyBlocker, isClientBlocked, isMerchantBlocked,
  type PiRow, type StepIssue,
} from "../tools/modules/product-index";

type Row = Record<string, string>;

// Default row: in-scope Shipped MCP WooCommerce merchant.
const row = (over: Partial<Row> & { AdID: string }): Row => ({
  Status: "Shipped", Experience: "MCP", Platform: "WooCommerce", CosmosMetadata: '{"isEligible":"Eligible"}',
  SafetyCheckStatus: "Safe", EnrichmentStage2Status: "NotStarted",
  IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True",
  ...over,
});

// Runs the real categorizer (scope rules applied).
const parse = (rows: Row[]): ParsedResult =>
  categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });

// A failed PiRow carrying the given [step, error] pairs.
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

// ── The anchor errors, verbatim ──────────────────────────────────────────────

const SUSPENDED =
  "Storefront for 'moshaverfroshgah.ir' returned a non-JSON payload (HTTP 200, content-type: none). " +
  "The cause is undetermined: it may be a maintenance page, redirect, missing REST route or origin error. " +
  'Payload starts: <!DOCTYPE html> <html> <head> <meta http-equiv="Content-type" content="text/html; charset=utf-8"> ' +
  '<title>Account Suspended</title> <link rel="stylesheet" href="//use.fontawesome.com/releases/v5.0.6/css/all.css">';

// The collectionIngestion copy quotes the adID slug instead of the dotted host.
const SUSPENDED_COLL = SUSPENDED.replace("moshaverfroshgah.ir", "moshaverfroshgah-ir");

const CLOUDFLARE =
  "Storefront request for 'checklist.praia.online' was blocked by Cloudflare bot protection " +
  "(HTTP 403, reason: cf-mitigated=challenge, cf-ray: a3157de1da29b9aa-SEA). The request did not reach " +
  "WooCommerce, so merchant API credentials are not implicated; the merchant must allowlist our egress.";

// Same, with a different cf-ray — proves both verbatim errors are carried, not just one.
const CLOUDFLARE_COLL = CLOUDFLARE
  .replace("checklist.praia.online", "checklist-praia-online")
  .replace("a3157de1da29b9aa-SEA", "a3157e365cef753c-SEA");

/** A non-JSON page whose preview names NO cause — the genuinely undetermined case. */
const NON_JSON_ONLY =
  "Storefront for 'someshop.example' returned a non-JSON payload (HTTP 200, content-type: none). " +
  "The cause is undetermined: it may be a maintenance page, redirect, missing REST route or origin error. " +
  "Payload starts: <!DOCTYPE html> <html> <head> <title>Welcome</title>";

// ── 1. The classifier ─────────────────────────────────────────────────────────

test.describe("merchantIngestBlocker", () => {
  // Two ingestion steps, one blocker: kind, host, evidence and both verbatim errors on the row.
  test("Cloudflare bot protection on both ingestion steps — one verdict, both steps named", () => {
    const b = merchantIngestBlocker(piRow("checklist-praia-online", [
      ["productIngestion", CLOUDFLARE],
      ["collectionIngestion", CLOUDFLARE_COLL],
    ]))!;
    expect(b.kind).toBe("bot_protection");
    expect(b.determined).toBe(true);
    expect(b.action).toMatch(/allowlist our egress/i);
    expect(b.steps).toEqual(["productIngestion", "collectionIngestion"]);
    expect(b.host).toBe("checklist.praia.online");
    expect(b.evidence).toContain("HTTP 403");
    expect(b.evidence).toContain("cf-ray: a3157de1da29b9aa-SEA");
    // BOTH errors are carried verbatim, not just the headline one
    expect(b.allReasons).toContain("productIngestion: ");
    expect(b.allReasons).toContain("collectionIngestion: ");
    expect(b.allReasons).toContain("a3157e365cef753c-SEA");
  });

  // "Account Suspended" in the payload <title> is a determined cause and beats generic non_json.
  test("a suspended hosting account outranks the generic non-JSON wording", () => {
    const b = merchantIngestBlocker(piRow("moshaverfroshgah-ir", [
      ["productIngestion", SUSPENDED],
      ["collectionIngestion", SUSPENDED_COLL],
    ]))!;
    expect(b.kind).toBe("account_suspended");
    expect(b.determined).toBe(true);
    expect(b.host).toBe("moshaverfroshgah.ir");
    expect(b.evidence).toContain("HTTP 200");
    expect(b.evidence).toContain("content-type: none");
  });

  // No cause in the preview ⇒ non_json with determined=false (§2 "Confirm first", never MOVE).
  test("a non-JSON page with no cause in it is UNDETERMINED, never a guessed cause", () => {
    const b = merchantIngestBlocker(piRow("someshop", [["productIngestion", NON_JSON_ONLY]]))!;
    expect(b.kind).toBe("non_json");
    expect(b.determined).toBe(false);
    expect(b.label).toMatch(/CAUSE UNDETERMINED/);
  });

  // The most specific kind wins whichever step it is on.
  test("the most specific cause wins even when it sits on the SECOND step", () => {
    const b = merchantIngestBlocker(piRow("mixed", [
      ["collectionIngestion", NON_JSON_ONLY],
      ["productIngestion", SUSPENDED],
    ]))!;
    expect(b.kind).toBe("account_suspended");
    expect(b.steps).toHaveLength(2);
  });

  // WooCommerce credentials are part of the merchant-side union and still flagged client-blocked.
  test("the credential case is included here, and still reads as client-blocked", () => {
    const r = piRow("woo-creds", [
      ["productIngestion", "WooCommerce credentials not found for advertiser woo-creds"],
    ]);
    expect(merchantIngestBlocker(r)!.kind).toBe("credentials");
    expect(isClientBlocked(r)).toBe(true);
  });

  // ── the scope guard: OUR failures must never land here ──────────────────────

  // Shopify is a platform the merchant does not run, so its 5xx is ours (§1).
  test("a Shopify 502 on Product Ingestion is OURS — not a merchant-side blocker", () => {
    expect(merchantIngestBlocker(piRow("ours", [
      ["productIngestion", "Shopify API error: 502 Bad Gateway"],
    ]))).toBeUndefined();
  });

  test("a timeout, a 429 and a VectorIndex failure are all OURS", () => {
    for (const err of [
      "Request timed out after 30000ms",
      "429 Too Many Requests - rate limit exceeded",
      "Index creation failed: no available index resources in vectorindex",
    ]) {
      expect(merchantIngestBlocker(piRow("ours", [["productIngestion", err]])), err).toBeUndefined();
    }
  });

  // productIndexCreation is not an ingestion step, so even a Cloudflare wording is not filed here.
  test("a non-ingestion step is never scanned — this sheet is about ingestion", () => {
    expect(merchantIngestBlocker(piRow("elsewhere", [["productIndexCreation", CLOUDFLARE]])))
      .toBeUndefined();
  });

  // Missing inputs yield undefined (no blocker found), never a guessed kind.
  test("no PiRow, no failed steps, and an empty error all yield undefined", () => {
    expect(merchantIngestBlocker(undefined)).toBeUndefined();
    expect(merchantIngestBlocker(piRow("clean", []))).toBeUndefined();
    expect(merchantIngestBlocker(piRow("blank", [["productIngestion", ""]]))).toBeUndefined();
  });

  // not_reached: the upstream ingestion reason lives in errorDetails, and the step is labelled upstream.
  test("a 'not reached' Product Index carries the upstream ingestion reason", () => {
    const b = merchantIngestBlocker(piRow("notreached", [], {
      verdict: "not_reached",
      statusLabel: "Blocked on ProductIngestion",
      errorDetails: CLOUDFLARE,
    }))!;
    expect(b.kind).toBe("bot_protection");
    expect(b.steps[0]).toMatch(/upstream/);
  });

  test("the portal's OWN list of candidate causes is never read as a finding", () => {
    // "…it may be a maintenance page, redirect, missing REST route or origin error."
    // Every one of those phrases has a rule. None of them is an assertion.
    const b = merchantIngestBlocker(piRow("enum", [["productIngestion", NON_JSON_ONLY]]))!;
    expect(b.kind, "the enumeration must not mint rest_route/maintenance").toBe("non_json");
    expect(b.determined).toBe(false);
    // and the same guard on the owner router
    expect(classifyBlocker("productIngestion", NON_JSON_ONLY).action).toMatch(/UNDETERMINED/);
  });

  test("evidence AFTER the enumeration still counts — the payload preview is real", () => {
    // SUSPENDED carries the same boilerplate, but its preview names the actual cause.
    expect(merchantIngestBlocker(piRow("sus", [["productIngestion", SUSPENDED]]))!.kind)
      .toBe("account_suspended");
  });

  // No host in the text ⇒ empty string, not a host borrowed from elsewhere.
  test("a host the message never names reads as absent, not as a wrong host", () => {
    const b = merchantIngestBlocker(piRow("nohost", [
      ["productIngestion", "Storefront returned a non-JSON payload (HTTP 200)"],
    ]))!;
    expect(b.host).toBe("");
    expect(b.evidence).toBe("HTTP 200");
  });
});

// ── 2. Owner routing — the 403 that is NOT an auth problem ───────────────────

// classifyBlocker's owner / action text: a CDN 403 is a WAF allowlist ask, a bare 403 with a
// token error is the auth rule, and a Shopify 502 stays ours and actionable.
test.describe("classifyBlocker", () => {
  test("a Cloudflare challenge routes to the WAF allowlist, not 'reconnect the app'", () => {
    const o = classifyBlocker("productIngestion", CLOUDFLARE);
    expect(o.actionable).toBe(false);
    expect(o.action).toMatch(/allowlist our egress/i);
    expect(o.action).not.toMatch(/reconnects the app/i);
  });

  test("a real 403 with no CDN signature still routes to the auth rule", () => {
    expect(classifyBlocker("productIngestion", "HTTP 403 Forbidden - invalid_token").action)
      .toMatch(/reconnects the app/i);
  });

  test("a suspended account and a bare non-JSON page each get their own action", () => {
    expect(classifyBlocker("productIngestion", SUSPENDED).action).toMatch(/restore the site with their host/i);
    expect(classifyBlocker("productIngestion", NON_JSON_ONLY).action).toMatch(/UNDETERMINED/);
  });

  test("a Shopify 502 is still ours to retrigger", () => {
    const o = classifyBlocker("productIngestion", "Shopify API error: 502 Bad Gateway");
    expect(o.actionable).toBe(true);
    expect(o.owner).toMatch(/Platform/i);
  });
});

// ── 3. The export sheet ───────────────────────────────────────────────────────

// Sheet fixture: Cloudflare + suspended (determined), a Shopify 502 (ours) and a bare non-JSON
// page (undetermined).
test.describe("Merchant-Side Ingestion sheet", () => {
  const ROWS = [
    row({ AdID: "checklist-praia-online" }),
    row({ AdID: "moshaverfroshgah-ir" }),
    row({ AdID: "ours-502" }),
    row({ AdID: "someshop" }),
  ];
  const PI: PiRow[] = [
    piRow("checklist-praia-online", [["productIngestion", CLOUDFLARE], ["collectionIngestion", CLOUDFLARE_COLL]]),
    piRow("moshaverfroshgah-ir", [["productIngestion", SUSPENDED], ["collectionIngestion", SUSPENDED_COLL]]),
    piRow("ours-502", [["productIngestion", "Shopify API error: 502 Bad Gateway"]]),
    piRow("someshop", [["productIngestion", NON_JSON_ONLY]]),
  ];

  // Builds the workbook and reads a sheet (or merged-sheet part) as rows of cells.
  const build = async () => XLSX.read(await buildOutputExcel(parse(ROWS), PI, null), { type: "buffer" });
  const aoaOf = (wb: XLSX.WorkBook, n: string) =>
    XLSX.utils.sheet_to_json(partSheet(wb, n), { header: 1 }) as (string | number)[][];

  test("the sheet exists", async () => {
    expect((await build()).SheetNames).toContain("Merchant-Side Ingestion");
  });

  test("lists the merchant-side merchants and NOT the one that is ours", async () => {
    const ads = aoaOf(await build(), "Merchant-Side Ingestion").slice(1).map(r => String(r[0]));
    expect(ads).toContain("checklist-praia-online");
    expect(ads).toContain("moshaverfroshgah-ir");
    expect(ads).toContain("someshop");
    expect(ads, "a Shopify 502 is ours and must stay off this sheet").not.toContain("ours-502");
  });

  test("carries the cause, the merchant action, the host, the evidence and both errors", async () => {
    const aoa = aoaOf(await build(), "Merchant-Side Ingestion");
    const head = aoa[0].map(String);
    const r = aoa.slice(1).find(x => x[0] === "checklist-praia-online")!;
    const col = (h: string) => String(r[head.indexOf(h)] ?? "");
    expect(col("Blocker Kind")).toBe("bot_protection");
    expect(col("What The Merchant Must Do")).toMatch(/allowlist our egress/i);
    expect(col("Storefront Host")).toBe("checklist.praia.online");
    expect(col("Evidence (portal)")).toContain("HTTP 403");
    expect(col("Ingestion Steps Affected")).toBe("productIngestion · collectionIngestion");
    expect(col("Blocker (verbatim)")).toContain("Cloudflare bot protection");
    expect(col("All Ingestion Errors (verbatim)")).toContain("collectionIngestion:");
    expect(col("Cause Determined?")).toBe("Yes");
    expect(col("Also on Client Blocked?")).toBe("No");
  });

  // §0: an undetermined cause is labelled as such in both columns.
  test("an undetermined cause says so on the row — never rendered as a known cause", async () => {
    const aoa = aoaOf(await build(), "Merchant-Side Ingestion");
    const head = aoa[0].map(String);
    const r = aoa.slice(1).find(x => x[0] === "someshop")!;
    expect(String(r[head.indexOf("Cause Determined?")])).toMatch(/^NO —/);
    expect(String(r[head.indexOf("Cause")])).toMatch(/CAUSE UNDETERMINED/);
  });

  // Sort: determined first, so the undetermined one is last.
  test("determined causes sort above the undetermined ones", async () => {
    const ads = aoaOf(await build(), "Merchant-Side Ingestion").slice(1).map(r => String(r[0]));
    expect(ads[ads.length - 1]).toBe("someshop");
  });

  // No blank verdict cells on any row (§0).
  test("every row carries a kind, a cause and an action — no blank verdict cells", async () => {
    const aoa = aoaOf(await build(), "Merchant-Side Ingestion");
    const head = aoa[0].map(String);
    for (const r of aoa.slice(1)) {
      for (const h of ["Blocker Kind", "Cause", "What The Merchant Must Do",
                       "Cause Determined?", "Blocker (verbatim)", "Storefront Host", "Evidence (portal)"]) {
        expect(String(r[head.indexOf(h)] ?? "").trim(), `${r[0]} / ${h}`).not.toBe("");
      }
    }
  });

  test("the Platform column and the shared onboarding block ride along", async () => {
    const head = aoaOf(await build(), "Merchant-Side Ingestion")[0].map(String);
    expect(head).toContain("Platform");
    expect(head).toContain("Step to Fix");
    expect(head).toContain("Verification");
  });

  // Credential merchants are listed here and on the Client Blocked (Re-OAuth) part, flagged Yes.
  test("a credential merchant appears on BOTH sheets and says so", async () => {
    const rows = [...ROWS, row({ AdID: "woo-creds" })];
    const pis = [...PI, piRow("woo-creds", [
      ["productIngestion", "WooCommerce credentials not found for advertiser woo-creds"],
    ])];
    const wb = XLSX.read(await buildOutputExcel(parse(rows), pis, null), { type: "buffer" });
    const aoa = aoaOf(wb, "Merchant-Side Ingestion");
    const head = aoa[0].map(String);
    const r = aoa.slice(1).find(x => x[0] === "woo-creds")!;
    expect(String(r[head.indexOf("Also on Client Blocked?")])).toMatch(/^Yes/);
    expect(aoaOf(wb, "Client Blocked (Re-OAuth)").slice(1).map(x => String(x[0]))).toContain("woo-creds");
  });

  // §8 written even when empty.
  test("the sheet is written even when NOTHING matches — 'no rows' is a finding", async () => {
    const clean = [row({ AdID: "ours-502" })];
    const wb = XLSX.read(await buildOutputExcel(parse(clean), [PI[2]], null), { type: "buffer" });
    expect(wb.SheetNames).toContain("Merchant-Side Ingestion");
    expect(aoaOf(wb, "Merchant-Side Ingestion")).toHaveLength(1); // header only
  });

  // ── The carve-out (2026-08-31) ─────────────────────────────────────────────
  // This population USED to be a view that moved no count. It is now fully out of scope:
  // excluded from every sheet and every denominator, exactly like Client Blocked.

  // Summary reconciliation: the three merchant-side merchants are counted (§2 "reported, never silent").
  test("the population is EXCLUDED from every count, not merely listed", async () => {
    const wb = await build();
    const sum = aoaOf(wb, "Summary").map(r => [String(r[0] ?? ""), r[1]] as [string, unknown]);
    const find = (needle: string) => sum.find(([k]) => k.includes(needle));
    expect(find("Merchant-side blocked")?.[1], "the carve-out is reported, never silent").toBe(3);
    const mi = find("MERCHANT-SIDE INGESTION");
    expect(mi, "the Summary must report the sheet").toBeTruthy();
    expect(mi![1]).toBe(3);
  });

  test("isMerchantBlocked is the union — credentials AND the storefront causes", () => {
    expect(isMerchantBlocked(PI[0])).toBe(true);   // Cloudflare
    expect(isMerchantBlocked(PI[1])).toBe(true);   // suspended host
    expect(isMerchantBlocked(PI[3])).toBe(true);   // non-JSON, cause UNDETERMINED
    expect(isMerchantBlocked(piRow("woo-creds", [
      ["productIngestion", "WooCommerce credentials not found for advertiser woo-creds"],
    ]))).toBe(true);
    // …and a failure that is OURS is never swept up with them.
    expect(isMerchantBlocked(PI[2])).toBe(false);  // Shopify 502
    expect(isMerchantBlocked(undefined)).toBe(false);
  });

  // NOTE: several names in this list (State Readiness, Merchant Testing - Onb Errors, Step Gaps,
  // Shipped - Why Not BA) were retired or folded; if partSheet returns an empty sheet for a missing
  // name, those iterations pass vacuously. Section 5 below is the authoritative whole-book scan.
  test("the excluded adIDs appear on NO work sheet", async () => {
    const wb = await build();
    const blocked = ["checklist-praia-online", "moshaverfroshgah-ir", "someshop"];
    for (const name of ["Step Gaps", "Step Matrix", "EnrichmentStage2 Issues",
                        "State Readiness", "Test Failed", "Shipped - Why Not BA",
                        "Merchant Testing - Onb Errors"]) {
      const ads = aoaOf(wb, name).slice(1).map(r => String(r[0]));
      for (const b of blocked) expect(ads, `${b} must be off "${name}"`).not.toContain(b);
    }
  });

  // The carve-out did not overreach: ours-502 is still on the work sheets.
  test("REMOVED, never dropped — they keep their own sheet, and ours stays everywhere", async () => {
    const wb = await build();
    const mi = aoaOf(wb, "Merchant-Side Ingestion").slice(1).map(r => String(r[0]));
    expect(mi).toEqual(expect.arrayContaining(["checklist-praia-online", "moshaverfroshgah-ir", "someshop"]));
    // The Shopify 502 is ours: it stays in scope and on the work sheets.
    const e2 = aoaOf(wb, "EnrichmentStage2 Issues").slice(1).map(r => String(r[0]));
    expect(e2, "a Shopify 502 is OURS and must not be carved out").toContain("ours-502");
  });

  // computeStateReadiness (the Readiness totals) excludes the merchant-side rows too.
  test("State Readiness drops them from its total, and ours is still counted", () => {
    const rows = computeStateReadiness(parse(ROWS), PI);
    const ads = rows.map(r => r.adID);
    expect(ads).toEqual(["ours-502"]);
  });

  // Summary breakdown by cause, with the undetermined count named.
  test("the Summary breaks the population down by cause and names the undetermined ones", async () => {
    const sum = aoaOf(await build(), "Summary").map(r => [String(r[0] ?? ""), r[1]] as [string, unknown]);
    expect(sum.find(([k]) => k.includes("CAUSE UNDETERMINED"))?.[1]).toBe(1);
    expect(sum.some(([k]) => k.includes("Bot / CDN protection blocked the request"))).toBe(true);
    expect(sum.some(([k]) => k.includes("Hosting account suspended"))).toBe(true);
  });
});

// Module-level fixtures for the block below (the ones above are scoped to their describe).
const ROWS_X = [row({ AdID: "ours-502-x" })];
const PI_X: PiRow[] = [piRow("ours-502-x", [["productIngestion", "Shopify API error: 502 Bad Gateway"]])];

// ── 4. The .NET WooCommerce-client wordings (reported live 2026-08-31) ─────────
//
// A second producer, with completely different phrasing from the storefront probe. Every
// string below is verbatim from the portal. The point of this block is the SPLIT: which of
// them are the merchant's, and which are ours and must stay on the work sheets.

test.describe("the WooCommerce client's own error wordings", () => {
  // Kind of the merchant-side blocker for one productIngestion error, or undefined when it is not
  // merchant-side (ours or REVIEW).
  const kindOf = (text: string) =>
    merchantIngestBlocker(piRow("m", [["productIngestion", text]]))?.kind;

  // [expected kind, verbatim .NET client error] — each must be filed merchant-side.
  const MERCHANT: Array<[string, string]> = [
    ["rest_route", "Failed to fetch products from WooCommerce API: Request failed with status code NotFound"],
    ["rest_route", "Failed to fetch categories from WooCommerce API for 'agriculturenovel-co': Request failed with status code NotFound"],
    ["forbidden",  "Failed to fetch products from WooCommerce API: Request failed with status code Forbidden"],
    ["refused",    "Failed to fetch products from WooCommerce API: No connection could be made because the target machine actively refused it. (bestperfumeshopbd.com:443)"],
    ["dns",        "Failed to fetch products from WooCommerce API: No such host is known. (nutritax.dk:443)"],
    ["dns",        "Failed to fetch categories from WooCommerce API for 'phonescasely-com': The requested name is valid, but no data of the requested type was found. (phonescasely.com:443)"],
    ["tls",        "Failed to fetch products from WooCommerce API: The SSL connection could not be established, see inner exception."],
    ["tls",        "Failed to fetch products from WooCommerce API: Request failed with status code 525"],
    // "returned a non-JSON payload" is the portal's OWN storefront diagnosis, with HTTP
    // evidence attached — merchant-side. The .NET PARSER traces that used to sit here moved
    // to the JSON - Review bucket on 2026-09-02: a stack trace does not say whose fault it
    // is, so it must not exclude anybody. See tests/error-catalog.spec.ts.
    ["non_json",   "Storefront for 'shop.example' returned a non-JSON payload (HTTP 200, content-type: none)."],
    // Corrected 2026-09-01: the status code in a "from WooCommerce API" message was returned
    // by the MERCHANT'S OWN self-hosted origin, so a 5xx and a 429 there are theirs. They
    // were previously filed as ours off a rule written for Shopify.
    ["origin_error", "Failed to fetch products from WooCommerce API: Request failed with status code InternalServerError"],
    ["rate_limited", "Failed to fetch products from WooCommerce API: Request failed with status code TooManyRequests"],
  ];
  // One generated test per wording.
  for (const [kind, text] of MERCHANT) {
    test(`MERCHANT — ${kind}: ${text.slice(0, 62)}…`, () => {
      expect(kindOf(text)).toBe(kind);
    });
  }

  // The other half. Every one of these reads like an ingest failure and is OURS — filing
  // any of them as the merchant's would exclude the merchant AND hide a bug we can fix.
  // ⚠ WHOSE SERVER ANSWERED is the discriminator. Everything here failed inside OUR
  // process, or came from Shopify — a platform the merchant does not run and cannot fix.
  // A 5xx or 429 from the merchant's OWN WooCommerce origin is theirs and is above.
  const OURS: Array<[string, string]> = [
    ["our service",    "Exception of type 'System.OutOfMemoryException' was thrown."],
    ["our deserializer", "The JSON value could not be converted to System.String. Path: $[0].image.src | LineNumber: 0 | BytePositionInLine: 353."],
    ["index capacity", "Index creation failed for advertiser cisnewsstudio1s-com: no available index resources in any region. Exhausted regions: westus2, eastus2, northeurope."],
    ["Shopify 5xx",    "Shopify API error: 502 Bad Gateway"],
    ["Shopify 429",    "Shopify API error: 429 Too Many Requests"],
  ];
  for (const [why, text] of OURS) {
    test(`OURS — ${why}: ${text.slice(0, 62)}…`, () => {
      expect(kindOf(text), `${text} must NOT be filed as the merchant's`).toBeUndefined();
      expect(isMerchantBlocked(piRow("m", [["productIngestion", text]]))).toBe(false);
    });
  }

  test("a 403 carrying a Cloudflare marker is still bot_protection, not the bare 403 rule", () => {
    expect(kindOf(CLOUDFLARE)).toBe("bot_protection");
  });

  // ── The 5xx CLASS, not individual spellings ────────────────────────────────
  // The .NET client writes the HttpStatusCode ENUM NAME. Matching them one at a time cost
  // three separate live misses — ServiceUnavailable, Gone, then LoopDetected (onlyrow-com,
  // HTTP 508). The whole class is matched now, so the next unseen name is already covered.
  // Builds the .NET client sentence for a given status code / enum name.
  const woo = (c: string) =>
    `Failed to fetch products from WooCommerce API: Request failed with status code ${c}`;

  for (const name of ["InternalServerError", "NotImplemented", "BadGateway", "ServiceUnavailable",
                      "GatewayTimeout", "InsufficientStorage", "LoopDetected", "NotExtended",
                      "HttpVersionNotSupported", "NetworkAuthenticationRequired", "508", "599"]) {
    test(`a 5xx from the merchant's origin is origin_error — ${name}`, () => {
      expect(kindOf(woo(name))).toBe("origin_error");
    });
  }

  test("525 keeps its MORE SPECIFIC verdict — Cloudflare origin SSL, not a generic 5xx", () => {
    expect(kindOf(woo("525"))).toBe("tls");
  });

  // §1 "4xx one rule at a time": each named 4xx has its own kind.
  test("the 4xx codes keep their own meanings, one rule each", () => {
    expect(kindOf(woo("Unauthorized"))).toBe("auth");
    expect(kindOf(woo("Forbidden"))).toBe("forbidden");
    expect(kindOf(woo("NotFound"))).toBe("rest_route");
    expect(kindOf(woo("Gone"))).toBe("store_gone");
    expect(kindOf(woo("TooManyRequests"))).toBe("rate_limited");
  });

  test("a 400 is NOT assumed — their server judged the REQUEST, which may be ours", () => {
    // The one live 4xx with no rule: it stays REVIEW, and the merchant stays on the sheets.
    expect(kindOf(woo("BadRequest"))).toBeUndefined();
  });

  test("a SHOPIFY 5xx is never origin_error — that platform is not the merchant's to fix", () => {
    expect(kindOf("Shopify API error: 502 Bad Gateway")).toBeUndefined();
    expect(kindOf("Shopify API error: 503 Service Unavailable")).toBeUndefined();
  });

  // The merchant-side verdict decides, but our index-capacity failure in the same text rides along
  // in `oursAlso` so it is not hidden when the merchant leaves the work sheets.
  test("the mixed case — a merchant 404 whose step ALSO carries an index-capacity failure", () => {
    const text =
      "Failed to fetch products from WooCommerce API: Request failed with status code NotFound | " +
      "Failed to fetch categories from WooCommerce API for 'cisnewsstudio1s-com': Request failed with status code NotFound | " +
      "Index creation failed for advertiser cisnewsstudio1s-com: no available index resources in any region. " +
      "Exhausted regions: westus2, eastus2, northeurope.";
    const b = merchantIngestBlocker(piRow("cisnewsstudio1s-com", [["productIngestion", text]]))!;
    // The 404 genuinely blocks the ingest, so the merchant-side verdict decides…
    expect(b.kind).toBe("rest_route");
    // …but OUR failure rides along on the row instead of leaving with the merchant.
    expect(b.oursAlso).toContain("index capacity exhausted");
  });

  test("a merchant with no ours-signature reports an empty oursAlso, not a false one", () => {
    expect(merchantIngestBlocker(piRow("m", [["productIngestion", CLOUDFLARE]]))!.oursAlso).toBe("");
  });

  // End-to-end: the ⚠ Also OURS column on the sheet and its Summary count.
  test("the sheet carries the ⚠ Also OURS column and the Summary counts it", async () => {
    const mixedText =
      "Failed to fetch products from WooCommerce API: Request failed with status code NotFound | " +
      "Index creation failed: no available index resources in any region.";
    const rows = [...ROWS_X, row({ AdID: "mixed" })];
    const pis  = [...PI_X, piRow("mixed", [["productIngestion", mixedText]])];
    const wb   = XLSX.read(await buildOutputExcel(parse(rows), pis, null), { type: "buffer" });
    const aoa  = XLSX.utils.sheet_to_json(partSheet(wb, "Merchant-Side Ingestion"), { header: 1 }) as (string | number)[][];
    const head = aoa[0].map(String);
    expect(head).toContain("⚠ Also OURS (not the merchant's)");
    const r = aoa.slice(1).find(x => x[0] === "mixed")!;
    expect(String(r[head.indexOf("⚠ Also OURS (not the merchant's)")])).toContain("index capacity");
    const sum = (XLSX.utils.sheet_to_json(partSheet(wb, "Summary"), { header: 1 }) as (string | number)[][])
      .map(x => [String(x[0] ?? ""), x[1]] as [string, unknown]);
    expect(sum.find(([k]) => k.includes("ALSO carrying a failure that is OURS"))?.[1]).toBe(1);
  });
});

// ── 5. THE WHOLE WORKBOOK, sheet by sheet ─────────────────────────────────────
//
// The carve-out was first applied sheet-by-sheet and MISSED SIX SHEETS — the excluded
// merchants were off the work sheets but still on Index, Readiness,
// Product_Index_Failures_List, Onboarding Failures, Failure Rollup and Verification.
// Enumerating the sheets a reviewer remembers is exactly how that happened, so this
// enumerates EVERY sheet in the built workbook and scans EVERY CELL — a "Sample adIDs"
// cell on Failure Rollup or a line of Summary prose is a leak too.
//
// A NEW SHEET IS COVERED THE DAY IT IS ADDED: it must either exclude them or be named in
// ALLOWED below, deliberately.

test.describe("the carve-out holds across the whole workbook", () => {
  // The only places a merchant-side-blocked adID may appear, each for a stated reason.
  const ALLOWED = new Map<string, string>([
    ["Merchant-Side Ingestion", "their own sheet — the merchant-side worklist"],
    // "Client Blocked (Re-OAuth)" is now Kind = Client Blocked (Re-OAuth) on Merchant-Side Ingestion (2026-10-20).
    ["Summary", "the carve-out is REPORTED, never silent — it names the count and the adIDs"],
    // The catalogue is about the ERRORS, not about who is in scope: a merchant-side error
    // has to appear there with its cause, and each row names sample adIDs so the wording can
    // be reproduced. Excluding them would make the triage list lie about what is happening.
    ["Error Catalog", "one row per unique ERROR — sample adIDs are how you reproduce it"],
    // Same reasoning as the catalogue: this sheet is about a SIGNAL (a safety block ruled a
    // false positive whose merchant never moved), not about who is in scope. A merchant-side
    // blocked merchant is one of the MOST likely to be stuck, and the row labels it as theirs
    // in "Whose side is it on?" rather than dropping it and reporting a smaller problem.
    ["Safety Cleared Not Progressed", "a signal sheet — merchant-side rows are kept and labelled, not excluded"],
  ]);

  // One merchant per merchant-side kind (adIDs are invented labels: kind + region suffix).
  const CAUSES: Array<[string, string]> = [
    ["creds-woo",     "WooCommerce credentials not found for advertiser creds-woo"],
    ["ssl-uk",        "Failed to fetch products from WooCommerce API: The SSL connection could not be established, see inner exception"],
    ["dns-dk",        "Failed to fetch products from WooCommerce API: No such host is known. (nutritax.dk:443)"],
    ["notfound-co",   "Failed to fetch products from WooCommerce API: Request failed with status code NotFound"],
    ["forbidden-com", "Failed to fetch products from WooCommerce API: Request failed with status code Forbidden"],
    ["refused-bd",    "Failed to fetch products from WooCommerce API: No connection could be made because the target machine actively refused it. (x.com:443)"],
    ["cf-403",        CLOUDFLARE],
    ["suspended-ir",  SUSPENDED],
    ["nonjson-x",     NON_JSON_ONLY],
  ];
  // Every one of these reads like an ingest failure and is OURS — they must stay visible.
  const OURS: Array<[string, string]> = [
    ["ours-oom", "Exception of type 'System.OutOfMemoryException' was thrown."],
    ["ours-502", "Shopify API error: 502 Bad Gateway"],
    ["ours-429", "Shopify API error: 429 Too Many Requests"],
    ["ours-json", "The JSON value could not be converted to System.String. Path: $[0].image.src"],
  ];

  // Every merchant has a failed test too, so it would otherwise be on Test Failed.
  const wbOf = async () => {
    const all = [...CAUSES, ...OURS];
    const rows = all.map(([a]) => row({ AdID: a }));
    const pis  = all.map(([a, e]) => piRow(a, [["productIngestion", e]], { testStatus: "fail" } as Partial<PiRow>));
    return XLSX.read(await buildOutputExcel(parse(rows), pis, null), { type: "buffer" });
  };
  /** Every cell of a sheet as one string — headers, data, prose, sample-adID lists. */
  const textOf = (wb: XLSX.WorkBook, name: string) =>
    (XLSX.utils.sheet_to_json(partSheet(wb, name), { header: 1, blankrows: false }) as unknown[][])
      .flat().map(v => String(v ?? "")).join("\n");
  // Word-boundary match so "ours-502" does not match "ours-502-x" and similar.
  const mentions = (text: string, id: string) => new RegExp(`\\b${id}\\b`).test(text);

  // Leak scan over EVERY sheet and cell. (ALLOWED now holds four entries, not three.)
  test("no merchant-side-blocked adID appears on ANY sheet outside the allowed three", async () => {
    const wb = await wbOf();
    const leaks: string[] = [];
    for (const name of wb.SheetNames) {
      if (ALLOWED.has(name)) continue;
      const text = textOf(wb, name);
      for (const [id] of CAUSES) if (mentions(text, id)) leaks.push(`${name} → ${id}`);
    }
    expect(leaks, `these sheets still list an excluded merchant:\n  ${leaks.join("\n  ")}`).toEqual([]);
  });

  // Positive control: the excluded ids are on their own sheet, the Client Blocked part and Summary.
  test("…and they DO appear on the allowed sheets — removed, never dropped", async () => {
    const wb = await wbOf();
    const mi = textOf(wb, "Merchant-Side Ingestion");
    for (const [id] of CAUSES) expect(mentions(mi, id), `${id} must be ON its own sheet`).toBe(true);
    expect(mentions(textOf(wb, "Client Blocked (Re-OAuth)"), "creds-woo")).toBe(true);
    expect(mentions(textOf(wb, "Summary"), "ssl-uk"), "the Summary names who left").toBe(true);
  });

  test("a failure that is OURS stays on the work sheets — the carve-out did not overreach", async () => {
    const wb = await wbOf();
    // "Verification" lists disagreements only since 2026-12-02 — a confirmed OURS failure is
    // counted on the Summary, not listed there, so it is not a work sheet for this check.
    for (const sheet of ["Index", "Readiness", "EnrichmentStage2 Issues", "Onboarding Failures",
                         "Step Matrix", "Test Failed"]) {
      const text = textOf(wb, sheet);
      for (const [id] of OURS) {
        expect(mentions(text, id), `${id} is OURS and must still be on "${sheet}"`).toBe(true);
      }
    }
  });

  // Stale-exemption guard: every ALLOWED name must still exist in the workbook.
  test("every sheet in the workbook is either filtered or deliberately allowed", async () => {
    const wb = await wbOf();
    // Guards the list itself: an ALLOWED entry for a sheet that no longer exists is a stale
    // exemption, and a future reader would trust it.
    for (const name of ALLOWED.keys()) {
      expect(wb.SheetNames, `"${name}" is exempted but not in the workbook`).toContain(name);
    }
  });
});
