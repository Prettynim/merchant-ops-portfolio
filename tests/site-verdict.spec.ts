/**
 * tests/site-verdict.spec.ts
 *
 * Unit tests for the accessibility classifier (tools/modules/site-verdict.ts).
 *
 * Locks in the 2026-08-12 false-positive fix in both directions: a live storefront
 * must never be condemned by marketing copy, AND a genuine barrier must still be
 * caught. The "live storefront" fixtures are the real DOM shapes measured on the
 * merchants that the Blocked-on-Safety scan wrongly reported as inaccessible.
 */

// Pins: OPERATING-RULES.md §7 (store classification — A: text never outvotes structure,
// B: only a browser can condemn a site; banned barrier phrases; REVIEW for challenges/5xx/empty).
// Modules: site-verdict.ts (classifyRendered, isLiveStorefront, candidateHosts) and
// accessibility.ts (createAcModule scan latch). Pure logic; the ac-module tests never reach a
// browser because the injected broadcast throws during the HTTP pre-filter phase.
import { test, expect } from "@playwright/test";
import {
  candidateHosts, classifyRendered, isLiveStorefront,
  EMPTY_STRUCTURE, type PageEvidence, type StorefrontStructure,
} from "../tools/modules/site-verdict";
import { createAcModule } from "../tools/modules/accessibility";

// Builds PageEvidence as the browser phase would collect it: 200 OK, empty text, no commerce
// structure unless the test supplies some (merged over EMPTY_STRUCTURE).
function evidence(over: Partial<PageEvidence> & { structure?: Partial<StorefrontStructure> }): PageEvidence {
  return {
    httpStatus: 200,
    finalUrl:   "https://example.invalid",
    title:      "",
    h1:         "",
    bodyText:   "",
    ...over,
    structure:  { ...EMPTY_STRUCTURE, ...(over.structure ?? {}) },
  };
}

/** Shopify Dawn's default newsletter footer — the phrase that caused the outage. */
const DAWN_FOOTER =
  "Subscribe to our emails. Be the first to know about new collections and exclusive offers. Email";

// Scenario: live stores whose COPY looks like a barrier. Guards the 2026-08-12 false positives
// (Dawn footer 'be the first to know', 'coming soon' in marketing text, WooCommerce, empty text).
test.describe("classifyRendered — live storefronts are never condemned by wording", () => {
  // Dawn footer copy + real product/collection/cart counts => ACCESSIBLE, no reason.
  test("Dawn newsletter copy on a live Shopify store stays ACCESSIBLE", () => {
    // honeyburnbooks.com: reported "Coming soon", actually 12 products / 236 collections.
    const r = classifyRendered(evidence({
      title:    "Honeyburn Books - Worldwide Shipping – Honeyburn Books (UK)",
      bodyText: `Vintage books, carefully packed. ${DAWN_FOOTER}`,
      structure: { productLinks: 12, collectionLinks: 236, cartRefs: 3, shopifySections: 16 },
    }));
    expect(r.verdict).toBe("ACCESSIBLE");
    expect(r.reason).toBe("");
  });

  // Literal 'coming soon' in copy is overridden by commerce structure (evidence says so).
  test("a live store whose copy literally says 'coming soon' is still ACCESSIBLE", () => {
    const r = classifyRendered(evidence({
      title:    "Mila Rose Boutique, LLC",
      bodyText: "New arrivals coming soon! Shop denim & bottoms.",
      structure: { productLinks: 28, collectionLinks: 52, cartRefs: 6, shopifySections: 21 },
    }));
    expect(r.verdict).toBe("ACCESSIBLE");
    expect(r.evidence).toContain("overridden");
  });

  // WooCommerce markers alone count as a live storefront.
  test("a live WooCommerce store with no Shopify markers is ACCESSIBLE", () => {
    // handmadebyblueberry.pl: 287 woo markers, zero Shopify selectors.
    const r = classifyRendered(evidence({
      title:    "Biżuteria handmade z kamieniami naturalnymi",
      bodyText: "Darmowa dostawa do paczkomatu od 150zł. ".repeat(12),
      structure: { wooMarkers: 287 },
    }));
    expect(r.verdict).toBe("ACCESSIBLE");
  });

  // No body text but many product links (lazy theme) => ACCESSIBLE.
  test("a lazy theme that renders no body text but ships products is ACCESSIBLE", () => {
    // x4eizk-ki / paradiseitems.com: bodyText length 0, 66 product links.
    const r = classifyRendered(evidence({
      title: "Paradise Items", bodyText: "",
      structure: { productLinks: 66, collectionLinks: 41, cartRefs: 9, shopifySections: 10 },
    }));
    expect(r.verdict).toBe("ACCESSIBLE");
  });
});

// Scenario: real barriers detected structurally. Guards: the false-positive fix going too far.
test.describe("classifyRendered — genuine barriers are still caught", () => {
  // Password form + sections => INACCESSIBLE 'Password protected'.
  test("Shopify password page (structural form) is INACCESSIBLE", () => {
    const r = classifyRendered(evidence({
      title: "Opening Soon", bodyText: "Enter store using password",
      structure: { passwordForms: 1, shopifySections: 4 },
    }));
    expect(r.verdict).toBe("INACCESSIBLE");
    expect(r.reason).toBe("Password protected");
  });

  // The /password URL alone is enough.
  test("password page detected by URL alone", () => {
    const r = classifyRendered(evidence({ finalUrl: "https://example.invalid" }));
    expect(r.reason).toBe("Password protected");
  });

  // The theme's template-password body class is enough.
  test("password page detected by template-password body class", () => {
    const r = classifyRendered(evidence({
      bodyText: "This shop will be available soon.",
      structure: { bodyClass: "gradient template-password" },
    }));
    expect(r.reason).toBe("Password protected");
  });

  // Pre-launch wording with NO commerce structure => INACCESSIBLE 'Coming soon'.
  test("a genuine pre-launch page with no commerce structure is INACCESSIBLE", () => {
    const r = classifyRendered(evidence({
      title:    "Coming Soon",
      bodyText: "This store will be coming soon. Notify me when we launch.",
    }));
    expect(r.verdict).toBe("INACCESSIBLE");
    expect(r.reason).toBe("Coming soon — not yet launched");
  });

  // Closed-store wording with no structure => INACCESSIBLE.
  test("a closed store is INACCESSIBLE", () => {
    const r = classifyRendered(evidence({ bodyText: "Sorry, this store is currently unavailable." }));
    expect(r.verdict).toBe("INACCESSIBLE");
    expect(r.reason).toBe("Store closed or unavailable");
  });

  // JS Unknown, 2026-12-15 (ops): Shopify's own "store unavailable" page, with its "Something went wrong" heading.
  test("Shopify's 'This store is unavailable' page (with 'Something went wrong') is INACCESSIBLE", () => {
    const r = classifyRendered(evidence({ title: "Something went wrong",
      bodyText: "Something went wrong. What happened? This store is unavailable. What can I do?" }));
    expect(r.verdict).toBe("INACCESSIBLE");
    expect(r.reason).toBe("Store closed or unavailable");
  });

  // A browser-observed 404 => INACCESSIBLE.
  test("browser HTTP 404 is INACCESSIBLE", () => {
    const r = classifyRendered(evidence({ httpStatus: 404 }));
    expect(r.verdict).toBe("INACCESSIBLE");
  });
});

// Scenario: signals that cannot prove a site is down. Guards: condemning a store on a bot
// challenge, a 5xx, or an empty render (§7: REVIEW, never INACCESSIBLE).
test.describe("classifyRendered — unverifiable is REVIEW, never INACCESSIBLE", () => {
  // Shopify 429 'Verifying your connection' interstitial => REVIEW.
  test("a bot/CDN challenge that survived the retry is REVIEW", () => {
    // Shopify's own 429 interstitial — every sampled host served this to bare HTTP.
    const r = classifyRendered(evidence({
      title: "Verifying your connection...", bodyText: "Verifying your connection...",
    }));
    expect(r.verdict).toBe("REVIEW");
  });

  // HTTP 500 in the browser => REVIEW.
  test("HTTP 500 is REVIEW, not INACCESSIBLE", () => {
    // sabaku-parts answered bare HTTP with 500 but renders a live store in a browser.
    const r = classifyRendered(evidence({ httpStatus: 500 }));
    expect(r.verdict).toBe("REVIEW");
  });

  // Whitespace-only render => REVIEW, not ACCESSIBLE either.
  test("an empty render is REVIEW, not ACCESSIBLE", () => {
    const r = classifyRendered(evidence({ bodyText: "  " }));
    expect(r.verdict).toBe("REVIEW");
  });
});

// Scenario: the structural 'is it a live storefront' predicate on its own.
test.describe("isLiveStorefront", () => {
  // One product link or one cart reference is enough.
  test("any single product link or cart reference counts as live", () => {
    expect(isLiveStorefront({ ...EMPTY_STRUCTURE, productLinks: 1 })).toBe(true);
    expect(isLiveStorefront({ ...EMPTY_STRUCTURE, cartRefs: 1 })).toBe(true);
  });

  // EMPTY_STRUCTURE is not live.
  test("an empty page is not live", () => {
    expect(isLiveStorefront(EMPTY_STRUCTURE)).toBe(false);
  });

  // Shopify sections without rendered text (>= some length) do not count; with 400 chars they do.
  test("Shopify sections alone need rendered text to count", () => {
    expect(isLiveStorefront({ ...EMPTY_STRUCTURE, shopifySections: 8 }, "")).toBe(false);
    expect(isLiveStorefront({ ...EMPTY_STRUCTURE, shopifySections: 8 }, "x".repeat(400))).toBe(true);
  });
});

// Scenario: the Accessibility tab's 'already running' latch. Guards: a throw before the browser
// phase leaving `running` stuck so every later scan is refused until a hub restart.
test.describe("ac module — the scan latch always releases", () => {
  /**
   * A stuck `running` flag refuses every later scan with "Scan already running" and
   * can only be cleared by restarting the hub. The latch used to be released inside a
   * `finally` that wrapped only the browser phase, so a throw in hostname resolution
   * or the HTTP pre-filter wedged the tab.
   */
  /** Blows up during the HTTP pre-filter — i.e. before Chromium is ever launched. */
  const throwingBroadcast = () => (_ns: string, payload: Record<string, unknown>) => {
    if ((payload as { type?: string }).type === "p1") throw new Error("SSE write failed");
  };

  // A scan that throws in phase 1 rejects, and the latch is clear afterwards.
  test("releases after a scan that throws before the browser phase", async () => {
    const ac = createAcModule(throwingBroadcast());
    expect(ac.isRunning()).toBe(false);

    await expect(ac.runScan(["example.com"])).rejects.toThrow("SSE write failed");

    // The throw escaped ahead of the browser phase — the latch must still be clear.
    expect(ac.isRunning()).toBe(false);
  });

  // A second scan after a failed one is not refused with 'Scan already running'.
  test("a later scan is not refused after an earlier one blew up", async () => {
    let failNext = true;
    const msgs: string[] = [];
    const ac = createAcModule((_ns, payload) => {
      const p = payload as { type?: string; msg?: string };
      if (failNext && p.type === "p1") throw new Error("SSE write failed");
      if (p.type === "error" && p.msg) msgs.push(p.msg);
    });

    await ac.runScan(["example.com"]).catch(() => {});
    failNext = false;
    await ac.runScan(["example.com"]).catch(() => {});

    expect(msgs).not.toContain("Scan already running");
    expect(ac.isRunning()).toBe(false);
  });
});

// Scenario: adID slug -> candidate hostnames. Guards: slugged adIDs (dots replaced by hyphens)
// being probed as-is and misread as dead domains.
test.describe("candidateHosts — adID slugs are real domains", () => {
  // Two-part TLDs (com-co, com-mx) de-slug to .com.co / .com.mx.
  test("a two-part TLD slug de-slugs", () => {
    // vehillanos-com-co → vehillanos.com.co (verified live, HTTP 200)
    expect(candidateHosts("vehillanos-com-co")).toContain("vehillanos.com.co");
    expect(candidateHosts("artesagrado-com-mx")).toContain("artesagrado.com.mx");
  });

  // Single TLD de-slugs.
  test("a single TLD slug de-slugs", () => {
    expect(candidateHosts("handmadebyblueberry-pl")).toContain("handmadebyblueberry.pl");
  });

  // Hyphens inside the brand name survive; only the TLD hyphen becomes a dot.
  test("a hyphenated brand keeps its hyphen ahead of the TLD", () => {
    expect(candidateHosts("my-cool-shop-com")).toContain("my-cool-shop.com");
  });

  // A real hostname is returned unchanged and alone.
  test("a real hostname is left alone", () => {
    expect(candidateHosts("sample-store.example")).toEqual(["sample-store.example"]);
  });

  // The raw input is always the first candidate.
  test("the raw input is always tried first", () => {
    expect(candidateHosts("vehillanos-com-co")[0]).toBe("vehillanos-com-co");
  });
});

// 2026-12-19 (live): a storefront check sat 35+ min with every worker waiting on calls that had no limit (DNS among them).
import { resolveHost as resolveHostT } from "../tools/modules/site-verdict";
test.describe("DNS is bounded, and a DNS that does not answer never condemns a store (§7B)", () => {
  const never = ((_h: string, _cb: unknown) => { /* never calls back */ }) as any;
  const noSuch = ((_h: string, cb: (e: unknown) => void) => cb(Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" }))) as any;
  const okFor = (ok: string) => ((h: string, cb: (e: unknown) => void) => cb(h === ok ? null : new Error("ENOTFOUND"))) as any;
  test("a lookup that never answers times out and is handed to the browser — never null (dead)", async () => {
    const t0 = Date.now();
    expect(await resolveHostT("sample-store.example", never, 50)).toBe("sample-store.example");
    expect(Date.now() - t0).toBeLessThan(2000);
  });
  test("only every candidate answering 'no such host' is dead", async () => {
    expect(await resolveHostT("sample-store.example", noSuch, 50)).toBeNull();
    expect(await resolveHostT("shop.example.com", okFor("shop.example.com"), 50)).toBe("shop.example.com");
  });
});

// 2026-12-19 (live): the hub's browser launch failed twice; only the first line was logged.
// 2026-12-23: after Playwright's Chromium twice, the installed Chrome and Edge are tried (probeLaunchPlan).
import { launchProbeBrowser } from "../tools/modules/accessibility";
test.describe("storefront-check browser start: retried, then installed Chrome / Edge, then the WHOLE error", () => {
  test("a first failure is retried; a second success is used", async () => {
    const logs: string[] = []; let n = 0;
    const b = await launchProbeBrowser(m => logs.push(m), async () => { if (++n === 1) throw new Error("Target page, context or browser has been closed"); return { ok: true } as any; }, 1);
    expect(b).toEqual({ ok: true }); expect(n).toBe(2);
    expect(logs[0]).toMatch(/did not start .*trying Playwright Chromium .*second try/);
  });
  test("every way fails → null (the caller reads NOT CHECKED, UNKNOWN) and every full message is logged", async () => {
    const logs: string[] = [];
    const b = await launchProbeBrowser(m => logs.push(m), async () => { throw new Error("launch: closed\nBrowser logs:\n<launching> chrome.exe\n[pid=1] <process did exit: exitCode=3221225477>"); }, 1);
    expect(b).toBeNull();
    expect(logs.at(-1)).toMatch(/4 tries/); expect(logs.at(-1)).toMatch(/exitCode=3221225477/);
    expect(logs.at(-1)).toMatch(/installed Google Chrome/); expect(logs.at(-1)).toMatch(/installed  Edge/);
  });
});
