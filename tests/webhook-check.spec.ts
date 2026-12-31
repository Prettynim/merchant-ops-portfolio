/**
 * The webhook check (2026-11-30, ops: "it is just a simple check if webhook has issue or not —
 * not sure why it broke last week"). Measured against the live portal: the backend checks a
 * batch's merchants one after another, so 20 ids took 58.5s and 50 always overran the
 * gateway's 60s (504 → 50 merchants UNKNOWN). ~1 in 10 single requests also stalls, at
 * random — asked again, it answers in ~1s. So: ONE adID per request (as the portal's own
 * Readiness tab does), a short timeout, retries, one slow second pass. UNKNOWN never "missing".
 */
// Pins: OPERATING-RULES.md §6 (footgun row: 'POST /portal-api/merchants/webhooks checks a batch serially and
// stalls at random' — one adID per request, retries, a slow second pass, 4xx not retried,
// UNKNOWN never 'missing'). Module: product-index.ts (fetchWebhookStatuses, requestWebhookSkip).
// No network: a fake Playwright page answers each request from a script.
import { test, expect } from "@playwright/test";
import { fetchWebhookStatuses, requestWebhookSkip } from "../tools/modules/product-index";

// One scripted answer: an HTTP status with an optional result object, or a thrown timeout.
type Answer = { status: number; result?: Record<string, unknown> } | "timeout";
/** A fake portal page: `script(adID, attempt)` decides each answer. Records every request body. */
function fakePage(script: (ad: string, attempt: number) => Answer) {
  const bodies: string[][] = [];
  const attempts = new Map<string, number>();
  const page = { request: { fetch: async (_url: string, o: { data: string }) => {
    const ids: string[] = JSON.parse(o.data).advertiserIds;
    bodies.push(ids);
    const n = (attempts.get(ids[0]) ?? 0) + 1; attempts.set(ids[0], n);
    const a = script(ids[0], n);
    if (a === "timeout") throw new Error("apiRequestContext.fetch: Timeout 25000ms exceeded.");
    return { status: () => a.status, text: async () => JSON.stringify({ results: a.result ? [{ advertiserId: ids[0], ...a.result }] : [] }) };
  } } };
  return { page, bodies, attempts };
}
// A healthy answer: every webhook registered.
const ok = { status: 200, result: { status: "all_registered", missingWebhooks: [] } };
// fetchWebhookStatuses options with no cancellation and a silent log.
const opts = (o = {}) => ({ isCancelled: () => false, log: () => {}, ...o });

// Scenario: batching. Guards: multi-adID bodies (the 504 cause) and non-Shopify adIDs being
// sent instead of answered N/A locally.
test("one adID per request; non-Shopify is N/A and never sent", async () => {
  const { page, bodies } = fakePage(() => ok);
  const ids = ["sample-store.example", "sample-store.example", "sample-store.example", "shop.example.com"];
  const m = await fetchWebhookStatuses(page, ids, opts());
  expect(bodies.every(b => b.length === 1)).toBe(true);
  expect(bodies.flat().sort()).toEqual(ids.slice(0, 3));
  expect(m.get("shop.example.com")?.verdict).toBe("na");
  expect(m.get("sample-store.example")).toMatchObject({ verdict: "registered", raw: { advertiserId: "sample-store.example" } });
});

// Scenario: a first-attempt timeout recovers on retry; missing and a Shopify 401 error are read
// as the portal reads them (missing vs UNKNOWN with the reason).
test("a stall is retried and recovers; missing and Shopify errors are read as the portal reads them", async () => {
  const { page, attempts } = fakePage((ad, n) =>
    ad.startsWith("stall") && n === 1 ? "timeout"
    : ad.startsWith("miss") ? { status: 200, result: { status: "missing_webhooks", missingWebhooks: ["orders/create"] } }
    : ad.startsWith("auth") ? { status: 200, result: { status: "error", message: "Shopify API authentication error (401 Unauthorized)" } }
    : ok);
  const m = await fetchWebhookStatuses(page, ["sample-store.example", "sample-store.example", "sample-store.example"], opts());
  expect(attempts.get("sample-store.example")).toBe(2);
  expect(m.get("sample-store.example")?.verdict).toBe("registered");
  expect(m.get("sample-store.example")?.verdict).toBe("missing");
  expect(m.get("sample-store.example")).toMatchObject({ verdict: "unknown", detail: expect.stringContaining("401") });
});

// Scenario: 'late' times out 3x then answers in the second pass; 'dead' always 504s.
// Guards: a merchant that never answered being called missing, or carrying a raw result.
test("stalled through every retry → the second pass asks once more; still failing = UNKNOWN, never missing", async () => {
  const { page, attempts } = fakePage((ad, n) =>
    ad.startsWith("late") ? (n <= 3 ? "timeout" : ok)
    : ad.startsWith("dead") ? { status: 504 }
    : ok);
  const m = await fetchWebhookStatuses(page, ["sample-store.example", "sample-store.example"], opts());
  expect(attempts.get("sample-store.example")).toBe(4);   // 3 in the fast pass + 1 in the second
  expect(m.get("sample-store.example")?.verdict).toBe("registered");
  expect(m.get("sample-store.example")).toMatchObject({ verdict: "unknown", detail: expect.stringContaining("HTTP 504") });
  expect(m.get("sample-store.example")?.raw).toBeUndefined();
});

// Scenario: 403 => one attempt only, UNKNOWN with the status. Guards: retrying refused requests
// (e.g. the missing-Referer 403, §6).
test("a 4xx is the request refused — not retried, UNKNOWN with its status", async () => {
  const { page, attempts } = fakePage(() => ({ status: 403 }));
  const m = await fetchWebhookStatuses(page, ["sample-store.example"], opts());
  expect(attempts.get("sample-store.example")).toBe(1);
  expect(m.get("sample-store.example")).toMatchObject({ verdict: "unknown", detail: expect.stringContaining("HTTP 403") });
});

// Scenario: the MCP tab's mid-run 'skip webhooks' flag. Guards: the skip leaking into callers
// that did not opt in (the Merchant Fixer). A skip yields UNKNOWN with skipped: true.
test("the MCP tab's mid-run skip reaches only a caller that allows it (never the Merchant Fixer)", async () => {
  requestWebhookSkip();
  const fixer = fakePage(() => ok);
  const f = await fetchWebhookStatuses(fixer.page, ["sample-store.example"], opts());
  expect(f.get("sample-store.example")?.verdict).toBe("registered");
  const mcp = fakePage(() => ok);
  const s = await fetchWebhookStatuses(mcp.page, ["sample-store.example"], opts({ allowMidRunSkip: true }));
  expect(mcp.bodies.length).toBe(0);
  expect(s.get("sample-store.example")).toMatchObject({ verdict: "unknown", skipped: true });
});
