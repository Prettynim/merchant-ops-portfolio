/**
 * tests/store-fast-check.spec.ts
 *
 * The automatic store checks after a pull are FAST (2026-12-29, ops: "we need solution cannot use with 1 hours wait time …
 * better solution detect quickly"). Pins:
 *   · httpTriage decides only on STRUCTURAL answers (no name · refused · a redirect to /password · Shopify 402 Unavailable
 *     Shop · the store's own product list as JSON); 403 / 429 / 5xx / timeout / TLS / plain HTML go to the browser (null).
 *   · probeStorefronts({ httpFirst }) opens the browser only for the undecided — never when every store was decided.
 *   · a split pull runs the automatic checks once, after the last part.
 *   · the automatic checks use httpFirst + fast; a check a person ticks does not.
 *
 * No network, no real browser: the HTTP answers and the browser are fakes. Run with: npm run test:unit
 */
import { test, expect } from "@playwright/test";
import * as fs from "fs";
import * as path from "path";
import { httpTriage, type HttpOnce } from "../tools/modules/store-http-triage";
import { probeStorefronts, FAST_P2, FAST_SITE_BUDGET_MS, FAST_BLOCKED_TYPES } from "../tools/modules/accessibility";
import { sweepWaitsForParts } from "../tools/modules/mcp-validation";

/** A fake web: url → answer (no redirects followed by the fake itself). */
const web = (m: Record<string, HttpOnce>) => async (u: string): Promise<HttpOnce> => m[u] ?? { status: 404, body: "not found" };
const R = "https://example.invalid";

test.describe("httpTriage — structural answers only", () => {
  test("name does not resolve / connection refused ⇒ DOWN", async () => {
    expect((await httpTriage(R, web({ [R]: { error: "dns" } })))!.verdict).toBe("INACCESSIBLE");
    const r = await httpTriage(R, web({ [R]: { error: "refused" } }));
    expect(r!.verdict).toBe("INACCESSIBLE");
    expect(r!.reason).toBe("Connection refused");
    expect(r!.evidence).toMatch(/HTTP answer, no browser/);
  });

  test("a redirect to /password ⇒ 'Password protected' (the browser's own wording, so the 14-day safety rule still reads it)", async () => {
    const r = await httpTriage(R, web({ [R]: { status: 302, location: "/password" } }));
    expect(r!.verdict).toBe("INACCESSIBLE");
    expect(r!.reason).toBe("Password protected");
    expect(r!.finalUrl).toBe("https://example.invalid");
  });

  test("a redirect chain to a custom domain, then /password ⇒ password", async () => {
    const r = await httpTriage(R, web({
      [R]: { status: 301, location: "https://example.invalid" },
      "https://example.invalid": { status: 302, location: "https://example.invalid" },
    }));
    expect(r!.reason).toBe("Password protected");
  });

  test("the root answers 402 / 404 / 410 / 423 ⇒ DOWN, in any language (live: 'Tienda no disponible', 423 'This store is unavailable')", async () => {
    const r = await httpTriage(R, web({ [R]: { status: 402, body: "<title>Tienda no disponible</title>" } }));
    expect(r!.verdict).toBe("INACCESSIBLE");
    expect(r!.reason).toBe("HTTP 402 — Unavailable Shop");
    expect(r!.evidence).toContain('("Tienda no disponible")');
    for (const code of [404, 410, 423]) expect((await httpTriage(R, web({ [R]: { status: code, body: "" } })))!.httpStatus).toBe(String(code));
  });

  test("401 / 403 / 429 / 503 / timeout / TLS ⇒ the browser decides (null) — a wall judging OUR request is no verdict", async () => {
    for (const a of [{ status: 401, body: "" }, { status: 403, body: "Access denied" }, { status: 429, body: "" }, { status: 503, body: "" },
      { error: "timeout" as const }, { error: "tls" as const }, { error: "other" as const }])
      expect(await httpTriage(R, web({ [R]: a }))).toBeNull();
  });

  test("200 + the store's own product list ⇒ UP (Shopify and WooCommerce)", async () => {
    const shop = await httpTriage(R, web({ [R]: { status: 200, body: "<html>" },
      "https://example.invalid": { status: 200, body: JSON.stringify({ products: [{ id: 1 }] }) } }));
    expect(shop!.verdict).toBe("ACCESSIBLE");
    expect(shop!.evidence).toMatch(/products\.json, 1 on the first page/);
    const woo = await httpTriage(R, web({ [R]: { status: 200, body: "<html>" },
      "https://example.invalid": { status: 200, body: "[]" } }));
    expect(woo!.verdict).toBe("ACCESSIBLE");
    expect(woo!.evidence).toMatch(/WooCommerce/);
  });

  test("200 HTML with no product list, or a list that is not JSON ⇒ the browser", async () => {
    expect(await httpTriage(R, web({ [R]: { status: 200, body: "<html>" } }))).toBeNull();
    expect(await httpTriage(R, web({ [R]: { status: 200, body: "<html>" },
      "https://example.invalid": { status: 200, body: "<html>challenge</html>" } }))).toBeNull();
  });

  test("the product list redirects to /password ⇒ password", async () => {
    const r = await httpTriage(R, web({ [R]: { status: 200, body: "<html>" },
      "https://example.invalid": { status: 302, location: "/password" } }));
    expect(r!.reason).toBe("Password protected");
  });
});

test.describe("probeStorefronts({ httpFirst }) — the browser only for the undecided", () => {
  const T = (id: string) => ({ adID: id, url: "https://example.invalid" + id });

  test("every store decided by HTTP ⇒ the browser is never started", async () => {
    let launches = 0;
    const got = await probeStorefronts([T("a"), T("b")], {
      httpFirst: true, fast: true,
      triage: async u => u.endsWith("/a")
        ? { verdict: "INACCESSIBLE", reason: "Password protected", evidence: "HTTP answer, no browser: x", finalUrl: u, httpStatus: "302" }
        : { verdict: "ACCESSIBLE", reason: "", evidence: "HTTP answer, no browser: y", finalUrl: u, httpStatus: "200" },
      launch: async () => { launches++; throw new Error("must not start"); },
    });
    expect(launches).toBe(0);
    expect(got.get("a")!.verdict).toBe("INACCESSIBLE");
    expect(got.get("b")!.verdict).toBe("ACCESSIBLE");
    expect(got.get("a")!.probedAt).toMatch(/^\d{4}-/);
  });

  test("an undecided store goes to the browser; a browser that will not start leaves it NOT PROBED (absent)", async () => {
    let launches = 0;
    const progress: number[] = [];
    const got = await probeStorefronts([T("a"), T("b")], {
      httpFirst: true, fast: true,
      triage: async u => u.endsWith("/a")
        ? { verdict: "ACCESSIBLE", reason: "", evidence: "HTTP answer, no browser", finalUrl: u, httpStatus: "200" } : null,
      launch: async () => { launches++; throw new Error("no browser here"); },
      onProgress: d => progress.push(d),
    });
    expect(launches).toBeGreaterThan(0);
    expect(got.has("a")).toBe(true);
    expect(got.has("b")).toBe(false);                 // UNKNOWN, never a verdict
    expect(progress[0]).toBe(1);
  });

  test("fast settings: short waits, no chat-widget wait, images / video / fonts not loaded", () => {
    expect(FAST_P2.skipChat).toBe(true);
    expect(FAST_P2.navMs).toBeLessThanOrEqual(30_000);
    expect(FAST_P2.contentMs).toBeLessThanOrEqual(20_000);
    expect(FAST_SITE_BUDGET_MS).toBeLessThanOrEqual(75_000);
    expect(FAST_BLOCKED_TYPES).toEqual(["image", "media", "font"]);
  });
});

test.describe("split pulls do not wait for the store checks", () => {
  test("sweepWaitsForParts: no split ⇒ run now; parts still to come ⇒ wait; all in ⇒ run", () => {
    expect(sweepWaitsForParts({ dataset: null, notLoaded: [], running: [] })).toBe("");
    expect(sweepWaitsForParts({ dataset: "x", notLoaded: [2, 3], running: [] })).toBe("parts 2, 3 not loaded yet");
    expect(sweepWaitsForParts({ dataset: "x", notLoaded: [], running: [3] })).toBe("part 3 not loaded yet");
    expect(sweepWaitsForParts({ dataset: "x", notLoaded: [], running: [] })).toBe("");
  });

  test("wiring: the automatic checks are httpFirst + fast and wait for the last part; a ticked check is neither", () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "tools", "modules", "mcp-validation.ts"), "utf8");
    const reuse = src.slice(src.indexOf("async function probeWithReuse("), src.indexOf("function startBomWhProbe("));
    expect(reuse).toMatch(/httpFirst: true, fast: true/);
    const ws = src.slice(src.indexOf('lastCheck = checkStart("store_check"'));
    expect(ws.slice(0, 400)).toContain("await probeStorefronts(targets, { isCancelled: () => piCancelFlag, log, onProgress: checkProgress })");
    expect(src).toMatch(/!partsLeft && parsedAtLaunch && lastParsed === parsedAtLaunch && piResults\)\s*\n\s*void autoStorefrontSweep/);
  });
});
