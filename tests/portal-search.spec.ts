// 2026-12-19 (live): `?search=a,b` answers NOTHING for 2+ adIDs, so every Fix Queue move batch of 2+ read
// "Current state could not be re-read — UNKNOWN, not sent". searchBrands asks ONE adID per request.
import { test, expect } from "@playwright/test";
import { searchBrands, SEARCH_CHUNK } from "../tools/modules/portal";

/** A fake signed-in page whose portal answers like the live one: a comma list finds nothing. */
function fakePage(state: Record<string, string>) {
  const asked: string[] = [];
  return { asked, evaluate: async (_fn: unknown, url: string) => {
    const q = decodeURIComponent(new URL(url, "https://example.invalid").searchParams.get("search") ?? "");
    asked.push(q);
    const items = q.includes(",") ? [] : Object.entries(state).filter(([ad]) => ad.includes(q.toLowerCase()))
      .map(([AdID, Status]) => ({ AdID, Status }));
    return { status: 200, json: { items } };
  } };
}

test("searchBrands: one adID per request — a batch of moves reads every merchant's state", async () => {
  expect(SEARCH_CHUNK).toBe(1);
  const page = fakePage({ "inkayperu-com": "Bug Fixing", "miacademiabim-com": "Bug Fixing", "sample-store.example": "Merchant Testing", "sample-store.example": "Processing" });
  const got = await searchBrands(page, ["inkayperu-com", "MiAcademiaBim-com", "sample-store.example", "gone-com"]);
  expect(page.asked.every(q => !q.includes(","))).toBe(true);
  expect(page.asked.length).toBe(5);   // 4 + one retry of the merchant not in the portal
  expect(got.get("inkayperu-com")?.Status).toBe("Bug Fixing");
  expect(got.get("miacademiabim-com")?.Status).toBe("Bug Fixing");
  // A text search also matches "sample-store.example": only the exact adID asked for is kept.
  expect(got.get("sample-store.example")?.Status).toBe("Merchant Testing");
  expect(got.has("sample-store.example")).toBe(false);
  // Not in the portal ⇒ absent (the caller reads UNKNOWN), never a guess.
  expect(got.has("gone-com")).toBe(false);
});

// 2026-12-19 (live): every "Trigger the tests" send failed "did not attach in 20 s" — a busy tab holds Playwright's
// attach (reproduced on a private headless Chrome). The form waits for the hub's calls to drain, then tries twice.
import { attachWithRetry } from "../tools/modules/debug-chrome";
test("form attach: waits for the hub's tab to go quiet, retries once, then fails in words", async () => {
  let t = 0, inflight = 3, tries = 0;
  const o = { busy: () => inflight, quietMs: 10_000, pauseMs: 100, now: () => t, sleep: async (ms: number) => { t += ms; if (t >= 1000) inflight = 0; } };
  const ok = await attachWithRetry(async () => { tries++; if (inflight) throw new Error("attached while busy"); if (tries === 1) throw new Error("did not attach in 20 s"); return "page"; }, o);
  expect(ok).toBe("page"); expect(tries).toBe(2); expect(t).toBeGreaterThanOrEqual(1000);
  t = 0; inflight = 0; tries = 0;
  await expect(attachWithRetry(async () => { tries++; throw new Error("did not attach in 20 s"); }, o)).rejects.toThrow(/tried twice/);
  expect(tries).toBe(2);
  // A tab that never goes quiet: the wait is bounded, the attach is still tried.
  t = 0; inflight = 5; tries = 0;
  const o2 = { ...o, sleep: async (ms: number) => { t += ms; } };
  expect(await attachWithRetry(async () => { tries++; return "p"; }, o2)).toBe("p");
  expect(t).toBeGreaterThanOrEqual(10_000);
});

// 2026-12-19 (live, after the one-adID fix): 14 move merchants searched 8 at once all timed out → all UNKNOWN.
test("searchBrands: at most 3 searches in flight, and a miss is searched once more on its own", async () => {
  const state: Record<string, string> = {};
  for (let i = 0; i < 14; i++) state[`m${i}.myshopify.com`] = "Merchant Testing";
  let inFlight = 0, peak = 0; const seen = new Map<string, number>();
  const page = { evaluate: async (_f: unknown, url: string) => {
    const q = decodeURIComponent(new URL(url, "https://example.invalid").searchParams.get("search") ?? "");
    inFlight++; peak = Math.max(peak, inFlight);
    await new Promise(r => setTimeout(r, 5));
    inFlight--;
    seen.set(q, (seen.get(q) ?? 0) + 1);
    // The crowd's victim: m7 fails every try of its first search (3 tries), answers when asked again alone.
    if (q === "sample-store.example" && seen.get(q)! <= 3) return { status: 504, json: null };
    return { status: 200, json: { items: state[q] ? [{ AdID: q, Status: state[q] }] : [] } };
  } };
  const got = await searchBrands(page, Object.keys(state));
  expect(peak).toBeLessThanOrEqual(3);
  expect(got.size).toBe(14);
  expect(got.get("sample-store.example")?.Status).toBe("Merchant Testing");
});
