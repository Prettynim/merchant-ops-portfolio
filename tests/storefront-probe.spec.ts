/**
 * tests/storefront-probe.spec.ts
 *
 * "Move this merchant to Store Unavailable" (2026-09-24, ops) — the MCP index run can now
 * browser-CONFIRM the blockers that claim a merchant's shop is gone.
 *
 * What this pins is `storefrontSuspectKind()`: WHO gets probed. Getting it wrong is the
 * expensive direction in both senses —
 *   · too wide  → we park a merchant whose shop is up and selling, off an API-token error,
 *   · too narrow → a genuinely dead store never reaches the confirmation list at all.
 *
 * The verdict itself is `site-verdict.ts`'s and is tested there; nothing here re-derives it.
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 */

// Pins: OPERATING-RULES.md §7d ('Only blockers that CLAIM the shop does not exist are probed').
// Module: product-index.ts (storefrontSuspectKind, merchantIngestBlocker). The probe itself
// (accessibility.ts probeStorefronts -> site-verdict.ts) is tested in site-verdict specs.
import { test, expect } from "@playwright/test";
import { storefrontSuspectKind, merchantIngestBlocker, type PiRow, type StepIssue } from "../tools/modules/product-index";

/** A PiRow whose ProductIngestion failed with `err` — the shape every blocker rule reads. */
const failing = (err: string): PiRow => ({
  adID: "sample-store.example", verdict: "not_reached", statusLabel: "", errorDetails: "",
  skippedSteps: [], missingRequired: [],
  failedSteps: [{ stepName: "ProductIngestion", status: "Failed", errorMessage: err } as StepIssue],
} as PiRow);

/** Guard: the fixture has to actually trip a merchant-side rule, or the test proves nothing. */
const assertBlocked = (err: string) =>
  expect(merchantIngestBlocker(failing(err)), `fixture must trip a merchant-side rule: ${err}`).toBeDefined();

// ── Probed: the blocker is a claim about the shop's EXISTENCE ─────────────────

// Scenario: each existence-claiming blocker kind returns its kind (=> probed). Guards: a dead
// store never reaching the browser confirmation list.
test.describe("probed — the blocker says the storefront itself is gone", () => {
  const cases: [string, string][] = [
    ["account_suspended", "This account has been suspended"],
    ["dns",               "getaddrinfo ENOTFOUND shop.example.com"],
    ["tls",               "The SSL connection could not be established: ERR_CERT_DATE_INVALID"],
    ["store_gone",        "Storefront for https://example.invalid returned Status code Gone"],
    ["maintenance",       "The site is under maintenance mode"],
  ];
  for (const [kind, err] of cases) {
    test(`${kind} earns a browser look`, () => {
      assertBlocked(err);
      expect(storefrontSuspectKind(failing(err))).toBe(kind);
    });
  }
});

// ── NOT probed: the blocker is about something other than the shop existing ───

// Scenario: merchant-side blockers that say nothing about the shop existing return ''.
// Guards: parking a live, selling shop in Store Unavailable off an API/auth/catalogue error.
test.describe("not probed — each exclusion has its own reason", () => {
  test("credentials — an API token problem; the shop is usually up and selling", () => {
    const err = "WooCommerce credentials not found for advertiser x";
    assertBlocked(err);
    expect(storefrontSuspectKind(failing(err))).toBe("");
  });

  test("rest_route — the REST API is off; the storefront in front of it is fine", () => {
    const err = "rest_no_route: No route was found matching the URL";
    assertBlocked(err);
    expect(storefrontSuspectKind(failing(err))).toBe("");
  });

  test("auth — 401 is their server judging OUR request, not the shop being down", () => {
    const err = "WooCommerce API returned 401 Unauthorized — invalid consumer key";
    assertBlocked(err);
    expect(storefrontSuspectKind(failing(err))).toBe("");
  });

  test("empty catalogue — the store ANSWERED; it is up", () => {
    // §1: "we never read the store" and "we read it and it was empty" are different classes.
    const err = "No products were uploaded for advertiser sample-store.example (processed 0). "
              + "Verify the store has ACTIVE products published to the sales channel used by the app, "
              + "and that the Storefront and Admin API credentials grant access to them";
    assertBlocked(err);
    expect(storefrontSuspectKind(failing(err))).toBe("");
  });

  test("a merchant with NO blocker at all is never probed", () => {
    expect(storefrontSuspectKind({ adID: "x", failedSteps: [] } as unknown as PiRow)).toBe("");
    expect(storefrontSuspectKind(undefined)).toBe("");
  });
});

// ── The shape of the answer ───────────────────────────────────────────────────

// Scenario: the return value carries the reason, and rule precedence is respected
// (525 => tls, probed; bot challenge outranks 403, neither probed).
test.describe("the predicate names WHY, not just yes/no", () => {
  test("it returns the blocker kind so the sheet can say what earned the probe", () => {
    const k = storefrontSuspectKind(failing("This account has been suspended"));
    expect(k).toBe("account_suspended");
    expect(k).not.toBe("true");   // a bare boolean would lose the reason on the row
  });

  test("a more specific rule still wins — 525 stays TLS, and TLS is probed", () => {
    const err = "Storefront request failed with status code 525";
    assertBlocked(err);
    expect(storefrontSuspectKind(failing(err))).toBe("tls");
  });

  test("bot_protection outranks a bare 403, and neither is probed", () => {
    // §7A: a challenge is REVIEW, never INACCESSIBLE — a CDN judging our request says
    // nothing about whether the shop is open.
    const err = "Content fetch failed. Status: Forbidden. Response: Checking your browser before accessing";
    assertBlocked(err);
    expect(storefrontSuspectKind(failing(err))).toBe("");
  });
});
