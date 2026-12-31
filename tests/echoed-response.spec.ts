/**
 * tests/echoed-response.spec.ts
 *
 * The portal appends the storefront's WHOLE reply to an ingestion error:
 *
 *   Content fetch failed for store https://example.invalid (page 1). Status: Forbidden.
 *   Response: <!DOCTYPE html> … ~75,000 chars of a WordPress 403 page …
 *
 * On the 2026-09-11 Processing · BA + MCP run (3,677 merchants) that one shape:
 *   · crashed the hub's xlsx export (a cell > 32,767 chars, copied into ~20 columns);
 *   · gave each merchant its own Error Catalog row (the host and the page are per-merchant);
 *   · classified off the page's markup — full text → Merchant/forbidden, the 200-char
 *     errorDetails copy of the SAME error → REVIEW, listed side by side;
 *   · named no Storefront Host, although the URL is in the sentence.
 *
 * Heads below are verbatim from that run; the page body is synthetic but shaped like the real
 * one (title past the preview, a Cloudflare-hosted stylesheet and a "coming soon" line inside).
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 *
 * Rule: OPERATING-RULES.md §6, the last two footguns ("the portal echoes the storefront's whole
 * reply" and the SheetJS 32,767-char cell limit), plus §1's classifier (Merchant / REVIEW /
 * JSON / Ours). Module: tools/modules/product-index.ts — boundErrorText / splitEchoedResponse
 * (the cut), classifyIngestError (verdict/kind), errorSignature + catalogErrors (Error Catalog
 * grouping), merchantIngestBlocker (Storefront Host); the workbook via mcp-validation.ts.
 * Fixture builders: HEAD = the portal's sentence, PAGE = a ~75k synthetic HTML body whose
 * <title> sits past the preview and whose markup contains decoy words (Cloudflare, "coming
 * soon") that must NOT classify; ERR = HEAD + " Response: " + PAGE.
 */
import { test, expect } from "@playwright/test";
import * as XLSX from "xlsx";
import {
  analyzeSteps, classify, classifyIngestError, errorSignature, catalogErrors, merchantIngestBlocker,
  boundErrorText, splitEchoedResponse, ECHO_PREVIEW_CHARS, type PiRow,
} from "../tools/modules/product-index";
import { buildOutputExcel, categorize } from "../tools/modules/mcp-validation";
import { partSheet, mergedSheetOf } from "../tools/modules/mcp-validation";

const HEAD = (host: string, status = "Forbidden") => `Content fetch failed for store https://example.invalid (page 1). Status: ${status}.`;
const PAGE = (host: string, title = "403 - Forbidden", reps = 1100) =>
  `<!DOCTYPE html> <html lang="en"> <head> <meta charset="utf-8" /> ` +
  `<link rel="stylesheet" href="https://example.invalid"> ` +
  `${"<style>.a{color:#fff}</style> ".repeat(40)}<title>${title}</title></head>` +
  `<body><p>Coming soon to ${host}</p>${'<svg><polygon points="125.268 6 72.95 75.064" fill="#fff"/></svg>'.repeat(reps)}</body></html>`;
const ERR = (host: string, status = "Forbidden", title = "403 - Forbidden", reps = 1100) =>
  `${HEAD(host, status)} Response: ${PAGE(host, title, reps)}`;

// Minimal onboarding-summary payload: one failed productIngestion step carrying `err`, echoed in
// the rollup the same way the portal does.
const payload = (err: string) => ({
  onboardingSummary: { steps: { productIngestion: { stepName: "Product Ingestion", success: false, errorMessage: err } } },
  onboardingOverallStatus: { failedSteps: [`ProductIngestion: ${err}`] },
});
// A PiRow built through the real classify + analyzeSteps, so the bounding at entry is exercised.
const piRow = (adID: string, err: string): PiRow => {
  const p = payload(err);
  return { adID, ...classify(p), ...analyzeSteps(p), readinessEnrichmentStatus: "", discussionRead: true } as unknown as PiRow;
};
// Compact "verdict/kind" string for one ingestion error, e.g. "Merchant/forbidden".
const verdict = (t: string) => { const c = classifyIngestError("productIngestion", t); return `${c.verdict}/${c.kind}`; };

// ── 1. Stored text is bounded where it enters ───────────────────────────────────

// The cut happens once, where error text enters a PiRow; guards the 2026-09-11 export crash.
test.describe("boundErrorText — the one place an echoed reply is cut", () => {
  test("the portal's sentence is kept verbatim; the body is cut and the cut says so", () => {
    const full = ERR("appetitalia.it");
    expect(full.length).toBeGreaterThan(70_000);
    const b = boundErrorText(full);
    expect(b.startsWith(HEAD("appetitalia.it") + " Response: <!DOCTYPE html>")).toBe(true);
    expect(b.length).toBeLessThan(ECHO_PREVIEW_CHARS + 400);
    expect(b).toMatch(/…\[echoed response cut at source — [\d,]+ chars; page <title>: "403 - Forbidden"\]$/);
  });

  // Short previews ("Payload starts: …") are already small and must pass through unchanged.
  test("a short reply — the anchor 'Payload starts:' previews — is untouched", () => {
    const short = "Storefront for 'someshop.example' returned a non-JSON payload (HTTP 200, content-type: none). " +
                  "Payload starts: <!DOCTYPE html> <html> <head> <title>Welcome</title>";
    expect(boundErrorText(short)).toBe(short);
  });

  test("idempotent — bounding a bounded message changes nothing, and the title survives the cut", () => {
    const once = boundErrorText(ERR("appetitalia.it"));
    expect(boundErrorText(once)).toBe(once);
    expect(splitEchoedResponse(once).title).toBe("403 - Forbidden");
  });

  // Every stored copy (each step, the rollup, errorDetails) is bounded, and the cut never falls
  // inside the portal's own sentence.
  test("analyzeSteps and classify store the bounded copy — step, rollup and errorDetails alike", () => {
    const r = piRow("appetitalia-it", ERR("appetitalia.it"));
    for (const s of r.failedSteps ?? []) expect(s.errorMessage.length).toBeLessThan(1_500);
    expect(r.errorDetails.length).toBeLessThan(1_500);
    // never cut mid-sentence: the whole head is in the errorDetails copy
    expect(r.errorDetails).toContain(HEAD("appetitalia.it"));
  });
});

// ── 2. The verdict does not depend on how much page survived ────────────────────

// The same error must get the same verdict whatever length of page survived. Guards the bug where
// the full text read Merchant but its 200-char errorDetails copy read REVIEW, side by side.
test.describe("classification reads the portal's sentence and the page <title>, not the markup", () => {
  const full = ERR("appetitalia.it");
  const forms: Array<[string, string]> = [
    ["the full 75k message", full],
    ["the bounded copy", boundErrorText(full)],
    ["the head alone", HEAD("appetitalia.it")],
    ["the head + 300 chars of page", `${HEAD("appetitalia.it")} Response: ${PAGE("appetitalia.it").slice(0, 300)}`],
    ["the not_reached errorDetails copy", piRow("appetitalia-it", full).errorDetails],
  ];
  // One generated test per text form above.
  for (const [name, text] of forms) {
    test(`Status: Forbidden → Merchant/forbidden from ${name}`, () => {
      expect(verdict(text)).toBe("Merchant/forbidden");
    });
  }

  // §7A spirit: words inside the page body are not structure. BadRequest is a 4xx with no own rule,
  // so it must fall to REVIEW (§1 "4xx one rule at a time").
  test("a Cloudflare-hosted stylesheet or a 'coming soon' line INSIDE the page never files bot_protection / maintenance", () => {
    expect(verdict(ERR("x.example"))).not.toMatch(/bot_protection|maintenance/);
    expect(verdict(`${HEAD("x.example", "BadRequest")} Response: ${PAGE("x.example", "Oops")}`)).toBe("REVIEW/");
  });

  // NotFound from the storefront = store_gone, even when the page with the 404 was cut away.
  test("Status: NotFound → store_gone, whether or not the 404 is visible", () => {
    const nf = ERR("efeitocamaleao.com", "NotFound", "404 - Page not found - My Blog");
    expect(verdict(nf)).toBe("Merchant/store_gone");
    expect(verdict(HEAD("efeitocamaleao.com", "NotFound"))).toBe("Merchant/store_gone");
  });

  // Regression guard: the new "Status: X" parsing must not steal the WooCommerce client's wording.
  test("the WooCommerce client's 'status code NotFound' is still rest_route — the colon form did not swallow it", () => {
    expect(verdict("Failed to fetch products from WooCommerce API: Request failed with status code NotFound"))
      .toBe("Merchant/rest_route");
  });

  // A small JSON reply is not cut, and its body still feeds the auth rule.
  test("Status: Unauthorized with a JSON reply → auth; the JSON body is still read", () => {
    const t = `${HEAD("aiseedfund.com", "Unauthorized")} Response: {"success":false,"data":{"message":"Invalid signature"}}`;
    expect(verdict(t)).toBe("Merchant/auth");
    expect(boundErrorText(t)).toBe(t);
  });

  // The suspended-host anchor: a <title> is structural evidence and still wins.
  test("the anchor Account Suspended title still decides — a title is structure", () => {
    const s = "Storefront for 'moshaverfroshgah.ir' returned a non-JSON payload (HTTP 200, content-type: none). " +
              "The cause is undetermined: it may be a maintenance page, redirect, missing REST route or origin error. " +
              "Payload starts: <!DOCTYPE html> <html> <head> <title>Account Suspended</title> <link rel=\"stylesheet\">";
    expect(verdict(s)).toBe("Merchant/account_suspended");
  });
});

// ── 3. Grouping and host ────────────────────────────────────────────────────────

// Error Catalog grouping: host and page body are stripped from the signature so one error = one row.
test.describe("one error, one catalog row", () => {
  test("two merchants, two hosts, two different pages → one signature", () => {
    const a = errorSignature(ERR("appetitalia.it"), "appetitalia-it");
    const b = errorSignature(ERR("24hourspartyrental.com", "Forbidden", "403 - Forbidden", 900), "24hourspartyrental-com");
    expect(a).toBe(b);
    expect(a).not.toContain("appetitalia");
    expect(a).not.toContain("<!DOCTYPE");
    expect(errorSignature(boundErrorText(ERR("appetitalia.it")), "appetitalia-it")).toBe(a);
  });

  test("…but Forbidden and NotFound stay apart, and a JSON reply's message is kept", () => {
    expect(errorSignature(ERR("a.example"))).not.toBe(errorSignature(ERR("a.example", "NotFound", "404")));
    const j = errorSignature(`${HEAD("aiseedfund.com", "Unauthorized")} Response: {"success":false,"data":{"message":"Invalid signature"}}`);
    expect(j).toContain("Invalid signature");
  });

  // Two merchants with the same failure produce ONE catalog entry, and the derived not_reached copy
  // in errorDetails is not counted as a second error.
  test("the not_reached copy is not catalogued beside the step it was derived from", () => {
    const cat = catalogErrors([piRow("appetitalia-it", ERR("appetitalia.it")), piRow("avtec-ai", ERR("avtec.ai"))]);
    expect(cat).toHaveLength(1);
    expect(cat[0].merchants).toBe(2);
    expect(cat[0].occurrences).toBe(2);
    expect(cat[0].cls.verdict).toBe("Merchant");
  });

  // The host is parsed from the portal's sentence, so the sheet can name it.
  test("Storefront Host is named from 'for store https://example.invalid'", () => {
    expect(merchantIngestBlocker(piRow("appetitalia-it", ERR("appetitalia.it")))!.host).toBe("appetitalia.it");
  });
});

// ── 4. The workbook ─────────────────────────────────────────────────────────────

// End-to-end: no `[xlsx]` clip warning (the writeXlsx backstop never had to act), one Error
// Catalog row for three merchants, and each host on Merchant-Side Ingestion. console.warn is
// captured to detect the backstop.
test("the export: one Error Catalog row, a named host, and nothing left for the xlsx backstop to clip", async () => {
  const hosts = ["appetitalia.it", "avtec.ai", "cosmetique.au"];
  const pis = hosts.map(h => piRow(h.replace(/\./g, "-"), ERR(h)));
  const rows = pis.map(p => ({
    AdID: p.adID, Status: "Processing", Experience: "BA", Platform: "WooCommerce", CosmosMetadata: '{"isEligible":"Eligible"}',
    SafetyCheckStatus: "Safe", EnrichmentStage2Status: "NotStarted", IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True",
  }));
  const clipped: string[] = [];
  const warn = console.warn;
  console.warn = (m: string) => { clipped.push(String(m)); };
  let wb: XLSX.WorkBook;
  try {
    wb = XLSX.read(await buildOutputExcel(categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false }), pis, null), { type: "buffer" });
  } finally { console.warn = warn; }
  expect(clipped.filter(m => m.includes("[xlsx]"))).toEqual([]);
  const ec = XLSX.utils.sheet_to_json<Record<string, string | number>>(partSheet(wb, "Error Catalog"));
  expect(ec).toHaveLength(1);
  expect(ec[0]["Merchants"]).toBe(3);
  const mi = XLSX.utils.sheet_to_json<Record<string, string>>(partSheet(wb, "Merchant-Side Ingestion"));
  expect(mi.map(r => r["Storefront Host"]).sort()).toEqual([...hosts].sort());
  expect(mi.every(r => r["Blocker Kind"] === "forbidden")).toBe(true);
});
