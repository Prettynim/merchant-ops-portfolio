/**
 * Sample-data mode (HUB_DEMO=1, tools/modules/demo-portal.ts) — pure and hermetic: no hub, no network, and
 * installDemoPortal() is never called here (it patches Playwright process-wide).
 */
import { test, expect } from "@playwright/test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { demoOn, demoDataGuard, markDemoData, DEMO_MARKER, demoFleet, demoRespond, resetDemoFleet, demoBrowser, demoRefusal,
  demoFormUi, demoStorefront } from "../tools/modules/demo-portal";
import { analyzeSteps } from "../tools/modules/product-index";
import { submitToolForm } from "../tools/modules/portal-forms";
import { probeStorefronts } from "../tools/modules/accessibility";

const BASE = "https://example.invalid";
const get = (u: string) => demoRespond("GET", `${BASE}${u}`);
const post = (u: string, body: unknown) => demoRespond("POST", `${BASE}${u}`, body);

test.beforeEach(() => resetDemoFleet());

test.describe("sample-data mode — switch and data safety", () => {
  test("HUB_DEMO: only an explicit on-word turns it on", () => {
    for (const v of ["1", "on", "TRUE", "yes"]) expect(demoOn({ HUB_DEMO: v })).toBe(true);
    for (const v of [undefined, "", "0", "off", "demo"]) expect(demoOn({ HUB_DEMO: v })).toBe(false);
  });

  test("GUARD: a tools/data with REAL files is refused by name; empty / absent / marked is allowed", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "demo-guard-"));
    expect(demoDataGuard(path.join(dir, "absent")).ok).toBe(true);
    expect(demoDataGuard(dir).ok).toBe(true);
    fs.writeFileSync(path.join(dir, "retrigger-ledger.json"), "[]");
    const g = demoDataGuard(dir);
    expect(g.ok).toBe(false);
    expect(g.ok ? "" : g.why).toContain("retrigger-ledger.json");
    fs.rmSync(path.join(dir, "retrigger-ledger.json"));
    markDemoData(dir);
    expect(fs.existsSync(path.join(dir, DEMO_MARKER))).toBe(true);
    fs.writeFileSync(path.join(dir, "retrigger-ledger.json"), "[]");
    expect(demoDataGuard(dir).ok).toBe(true);   // sample mode's own folder
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("INVENTED: every sample adID is a demo name — no real store in the fleet", () => {
    const f = demoFleet();
    expect(f.length).toBeGreaterThan(40);
    for (const s of f) expect(s.adID).toMatch(/(-demo\.myshopify\.com|-demo-example-com)$/);
    expect(new Set(f.map(s => s.adID)).size).toBe(f.length);
  });

  test("CLARITY: the Analytics-driving routes are refused in words; everything else passes", () => {
    for (const p of ["/rfm/run", "/rfm/review", "/em/auto", "/mcp/fix-queue/rfm"]) expect(demoRefusal("POST", p)).toContain("Analytics is not simulated");
    expect(demoRefusal("GET", "/rfm/run")).toBeNull();
    expect(demoRefusal("POST", "/mcp/fix-queue/fire")).toBeNull();
  });
});

test.describe("sample-data mode — the sample portal answers like the live one", () => {
  test("LIST: filters re-asserted, paging and totalCount; pageSize=1 is a count", () => {
    const all = get("/portal-api/merchants?experience=MCP&page=1&pageSize=500").json as any;
    expect(all.totalCount).toBe(all.items.length);
    expect(all.items.every((i: any) => i.Experience === "MCP")).toBe(true);
    const mt = get(`/portal-api/merchants?status=${encodeURIComponent("Merchant Testing")}&experience=MCP&page=1&pageSize=1`).json as any;
    expect(mt.items).toHaveLength(1);
    expect(mt.totalCount).toBeGreaterThan(5);
    expect(typeof mt.items[0].CosmosMetadata).toBe("string");
    expect(JSON.parse(mt.items[0].CosmosMetadata).isEligible).toBeTruthy();
  });

  test("PAYLOADS: readiness · summary · discussion · enrichment tab, and the unreadable ones answer 500 / 404", () => {
    const ship = demoFleet().find(s => s.status === "Shipped")!;
    const a = encodeURIComponent(ship.adID);
    expect(get(`/portal-api/merchants/readiness?advertiserId=${a}`).json).toMatchObject({ safetyCheckStatus: "Safe", enrichmentStage2Status: "Completed" });
    const sum = get(`/portal-api/merchants/onboarding-summary?advertiserId=${a}`).json as any;
    expect(sum.onboardingOverallStatus).toEqual({ isCompletedSuccessfully: true, missingSteps: [], failedSteps: [] });
    expect(sum.onboardingSummary.steps.productIngestion).toMatchObject({ stepName: "Product Ingestion", success: true });
    expect(Array.isArray(get(`/portal-api/merchants/discussion?advertiserId=${a}`).json)).toBe(true);
    const mt = demoFleet().find(s => s.status === "Merchant Testing")!;
    expect(get(`/portal-api/merchants/enrichment-config?advertiserId=${encodeURIComponent(mt.adID)}`).status).toBe(404);
    const broken = demoFleet().find(s => s.broken === "readiness")!;
    expect(get(`/portal-api/merchants/readiness?advertiserId=${encodeURIComponent(broken.adID)}`).status).toBe(500);
    expect(get("/portal-api/not-a-route").status).toBe(404);
  });

  test("RULES: the real step analysis reads every sample summary, and the cases are there", () => {
    let failed = 0, missing = 0;
    for (const s of demoFleet()) {
      const r = get(`/portal-api/merchants/onboarding-summary?advertiserId=${encodeURIComponent(s.adID)}`);
      if (r.status !== 200) continue;
      const a = analyzeSteps(r.json as any) as any;
      failed += (a.failedSteps ?? []).length;
      missing += ((r.json as any).onboardingOverallStatus.missingSteps ?? []).length;
    }
    expect(failed).toBeGreaterThan(3);
    expect(missing).toBeGreaterThan(1);
  });
});

test.describe("sample-data mode — writes change the SAMPLE portal, so the re-check reads cleared", () => {
  test("RETRIGGER a missing step → the next read has it", () => {
    const s = demoFleet().find(x => x.rollupMissing.includes("CollectionIngestion"))!;
    const a = encodeURIComponent(s.adID);
    expect((get(`/portal-api/merchants/onboarding-summary?advertiserId=${a}`).json as any).onboardingOverallStatus.missingSteps).toContain("CollectionIngestion");
    expect(post("/portal-api/merchants/retrigger-onboarding-step", { advertiserId: s.adID, stepKey: "CollectionIngestion" }).status).toBe(200);
    expect((get(`/portal-api/merchants/onboarding-summary?advertiserId=${a}`).json as any).onboardingOverallStatus.missingSteps).not.toContain("CollectionIngestion");
    const disc = get(`/portal-api/merchants/discussion?advertiserId=${a}`).json as any[];
    expect(disc[0].text).toBe("CollectionIngestion triggered manually");
    expect(post("/portal-api/merchants/retrigger-onboarding-step", { advertiserId: s.adID, stepKey: "MadeUpStep" }).status).toBe(400);
  });

  test("WEBHOOKS: check lists the missing topics; register clears them", () => {
    const s = demoFleet().find(x => typeof x.webhooks === "object" && "missing" in x.webhooks && x.webhooks.missing.length === 3)!;
    const check = post("/portal-api/merchants/webhooks", { advertiserIds: [s.adID], operation: "missing", webhookType: "All" }).json as any;
    expect(check.results[0]).toMatchObject({ status: "missing_webhooks", message: "3 webhook(s) missing." });
    post("/portal-api/merchants/webhooks", { advertiserIds: [s.adID], operation: "register", webhookType: "All" });
    const again = post("/portal-api/merchants/webhooks", { advertiserIds: [s.adID], operation: "missing", webhookType: "All" }).json as any;
    expect(again.results[0].status).toBe("all_registered");
  });

  test("MOVE: bulk-status-change changes the state the list reads; Brand Voice retrigger turns it on", () => {
    const s = demoFleet().find(x => x.status === "Blocked on Safety" && x.override)!;
    post("/portal-api/bulk-status-change", { advertiser_ids: [s.adID], status: "Processing", comment: "sample move" });
    const row = (get(`/portal-api/merchants?search=${encodeURIComponent(s.adID)}&page=1&pageSize=5`).json as any).items[0];
    expect(row.Status).toBe("Processing");
    const bv = demoFleet().find(x => !x.bv)!;
    post("/portal-api/merchants/retrigger-brand-voice", { advertiserId: bv.adID });
    expect((get(`/portal-api/merchants/readiness?advertiserId=${encodeURIComponent(bv.adID)}`).json as any).isBrandVoiceEnabled).toBe(true);
  });
});

test.describe("sample-data mode — the fake browser", () => {
  test("PAGE: request.fetch and an in-page fetch (page.evaluate) both answer from the sample portal", async () => {
    const page = demoBrowser().contexts()[0].pages()[0];
    const r = await page.request.fetch(`${BASE}/portal-api/merchants?page=1&pageSize=1`);
    expect(r.status()).toBe(200);
    expect(JSON.parse(await r.text()).totalCount).toBeGreaterThan(40);
    const viaPage = await page.evaluate(async (u: string) => {
      const res = await fetch(u, { credentials: "include" });
      return { status: res.status, json: JSON.parse(await res.text()) };
    }, `${BASE}/portal-api/merchants?experience=MCP&page=1&pageSize=2`);
    expect(viaPage.status).toBe(200);
    expect(viaPage.json.items).toHaveLength(2);
  });
});

test.describe("sample-data mode — the 2026-12-16 Today cards have a sample each", () => {
  test("CASES: one sample for every new card, all with demo names", () => {
    const f = demoFleet();
    const fails = (s: (typeof f)[number]) => Object.values(s.steps).flatMap(v => typeof v === "object" && "fail" in v ? [v.fail] : []).join(" ");
    expect(f.some(s => s.platform === "WooCommerce" && /did not properly respond/.test(fails(s)))).toBe(true);           // Woo unreachable → BoM
    expect(f.some(s => s.status === "Blocked on Merchant" && s.safety === "Unsafe" && s.js === "False" && s.cosmosStatus !== "Onboarded")).toBe(true); // Real Unsafe → BoS
    expect(f.some(s => s.status === "Blocked on Merchant" && s.safety === "Unsafe" && s.js === "")).toBe(true);           // JS blank → a person
    expect(f.filter(s => s.status === "Bug Fixing" && s.tests === "False").length).toBeGreaterThanOrEqual(3);             // FIX TEST · RE-RUN TEST · UNKNOWN
    expect(f.some(s => typeof s.webhooks === "object" && "error" in s.webhooks && /404/.test(s.webhooks.error) && s.store === "down")).toBe(true);
    expect(f.some(s => typeof s.webhooks === "object" && "error" in s.webhooks && /Token for shop/.test(s.webhooks.error))).toBe(true);
    expect(f.some(s => s.safety === "SitescrapeFailed" && (s.safetyAgo ?? 0) > 30)).toBe(true);
    expect(f.some(s => s.broken === "nopayload")).toBe(true);
    expect(f.some(s => s.status === "Pending Analysis" && typeof s.steps.advertiserEligibilityCheck === "object")).toBe(true);
    expect(f.some(s => s.status === "Shipped" && s.e2 === "NotStarted")).toBe(true);                                      // Enrichment skip-live
    expect(f.some(s => s.status === "Shipped" && s.cc === false && s.bv)).toBe(true);                                     // Client Config → a person
  });

  test("NO PAYLOAD: the summary answers 404 until All Advertiser Configs (CosmosDBOnboarding) runs", () => {
    const s = demoFleet().find(x => x.broken === "nopayload")!;
    const a = encodeURIComponent(s.adID);
    expect(get(`/portal-api/merchants/onboarding-summary?advertiserId=${a}`).status).toBe(404);
    expect(post("/portal-api/merchants/retrigger-onboarding-step", { advertiserId: s.adID, stepKey: "CosmosDBOnboarding" }).status).toBe(200);
    expect(get(`/portal-api/merchants/onboarding-summary?advertiserId=${a}`).status).toBe(200);
  });

  test("TRIGGER TESTS: the sample records a passing test; an unknown advertiser is refused", () => {
    const s = demoFleet().find(x => x.status === "Bug Fixing" && x.tests === "False")!;
    expect(post("/portal-api/merchants/trigger-tests", { advertiserIds: [s.adID] }).status).toBe(200);
    expect((get(`/portal-api/merchants/discussion?advertiserId=${encodeURIComponent(s.adID)}`).json as any[])[0].text).toBe("Tests finished: pass (session: demo)");
    expect(post("/portal-api/merchants/trigger-tests", { advertiserIds: ["not-a-merchant.example"] }).status).toBe(404);
  });
});

test.describe("sample-data mode — the tool-page forms and the storefront check stay inside the sample", () => {
  test("FORM: Trigger Tests and Retrigger Step (Enrichment Pipeline + skip live) go through every form check and change the sample", async () => {
    const bf = demoFleet().find(x => x.status === "Bug Fixing" && x.tests === "False")!;
    const t = await submitToolForm(demoFormUi(), { page: "trigger_tests", adID: bf.adID });
    expect(t.kind).toBe("sent");
    expect((get(`/portal-api/merchants/discussion?advertiserId=${encodeURIComponent(bf.adID)}`).json as any[])[0].text).toBe("Tests finished: pass (session: demo)");
    const en = demoFleet().find(x => x.status === "Shipped" && x.e2 === "NotStarted")!;
    const r = await submitToolForm(demoFormUi(), { page: "retrigger_step", adID: en.adID, stepLabel: "Enrichment Pipeline", skipLive: true });
    expect(r.kind).toBe("sent");
    expect(r.request).toContain('"skipLiveCheck":true');
    expect((get(`/portal-api/merchants/readiness?advertiserId=${encodeURIComponent(en.adID)}`).json as any).enrichmentStage2Status).toBe("Completed");
  });

  test("FORM: the skip-live box is refused for any other step, and an unknown step is never picked", async () => {
    const s = demoFleet().find(x => x.status === "Shipped")!;
    expect((await submitToolForm(demoFormUi(), { page: "retrigger_step", adID: s.adID, stepLabel: "Metadata Update", skipLive: true })).kind).toBe("not_form");
    expect((await submitToolForm(demoFormUi(), { page: "retrigger_step", adID: s.adID, stepLabel: "Made Up Step" })).kind).toBe("not_form");
  });

  test("STOREFRONT: the sample answers up / down without a browser; a store outside the sample is never INACCESSIBLE", async () => {
    const down = demoFleet().find(x => x.store === "down")!, up = demoFleet().find(x => x.status === "Shipped")!;
    expect(demoStorefront(down.adID, `https://example.invalid`).verdict).toBe("INACCESSIBLE");
    expect(demoStorefront(up.adID, `https://example.invalid`).verdict).toBe("ACCESSIBLE");
    expect(demoStorefront("real-store.example", "https://example.invalid").verdict).toBe("REVIEW");
    const was = process.env.HUB_DEMO;
    process.env.HUB_DEMO = "1";
    try {
      const m = await probeStorefronts([{ adID: down.adID, url: `https://example.invalid` }, { adID: up.adID, url: `https://example.invalid` }]);
      expect(m.get(down.adID)?.verdict).toBe("INACCESSIBLE");
      expect(m.get(up.adID)?.verdict).toBe("ACCESSIBLE");
    } finally { if (was === undefined) delete process.env.HUB_DEMO; else process.env.HUB_DEMO = was; }
  });
});
