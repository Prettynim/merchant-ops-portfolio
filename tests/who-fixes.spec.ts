/**
 * tests/who-fixes.spec.ts — every error in the run: who fixes it and what help is needed (who-fixes.ts, 2026-12-24, ops:
 * "if that is something not triggerable or action, i still want see what error we getting and what help need").
 * The verdict is the Error Catalog's (classifyIngestError); on top: by design below Live, onboarding complete, on Today.
 */
import { test, expect } from "@playwright/test";
import { whoFixesIt, whoTotals, whoFixesAoa } from "../tools/modules/who-fixes";
import type { PiRow } from "../tools/modules/product-index";

const row = (adID: string, steps: [string, string][], o: Partial<PiRow> = {}): PiRow => ({ adID, verdict: "fail", statusLabel: "Partial",
  errorDetails: "", skippedSteps: [], missingRequired: [], allSteps: [],
  failedSteps: steps.map(([stepName, errorMessage]) => ({ stepName, errorMessage, status: "Failed" })), ...o } as unknown as PiRow);
const CAP = "Index creation failed for advertiser x: no available index resources in any region.";
const states: Record<string, string> = { "sample-store.example": "Processing", "sample-store.example": "Processing", "sample-store.example": "Shipped",
  "sample-store.example": "Merchant Testing", "sample-store.example": "Processing", "sample-store.example": "Processing" };
const run = (pi: PiRow[], today: string[] = []) => whoFixesIt(pi, { stateOf: a => states[a] ?? "", platformOf: () => "Shopify", onToday: new Set(today) });

test("owners: capacity → engineering with the platform contact; a new wording → undecided; Stage 2 NotStarted below Live → by design", () => {
  const rows = run([
    row("sample-store.example", [["Product Index Creation", CAP]]),
    row("sample-store.example", [["Product Index Creation", CAP]]),
    row("sample-store.example", [["Enrichment Stage 2 status", "Enrichment Stage 2 status: NotStarted"]]),
    row("sample-store.example", [["Enrichment Stage 2 status", "Enrichment Stage 2 status: NotStarted"]]),
    row("sample-store.example", [["Metadata Status Update", "The advertiser lifecycle changed before its metadata update committed."]]),
  ]);
  const cap = rows.find(r => /index resources/.test(r.signature))!;
  expect(cap).toMatchObject({ who: "engineering", merchants: 2, onToday: 0 });
  expect(cap.whoLabel).toMatch(/^ENGINEERING — Nada Kamel \(Shopify\)/);
  expect(cap.help).toMatch(/a retrigger fails the same way/);
  // Same wording, two answers (enrichS2Route): below Live by design, on Shipped Live without enrichment ⇒ the Enrichment owner.
  const s2 = rows.filter(r => /NotStarted/i.test(r.sample));
  expect(s2.map(r => [r.who, r.adIDs.join()]).sort()).toEqual([["by_design", "sample-store.example"], ["engineering", "sample-store.example"]]);
  expect(rows.find(r => /lifecycle/.test(r.signature))?.who).toBe("undecided");
  // Worst first.
  expect(rows[0].who).toBe("undecided");
  expect(rows.at(-1)!.who).toBe("by_design");
});

test("onboarding complete: a leftover onboarding error is not an error; an enrichment one still counts", () => {
  const rows = run([row("sample-store.example", [["Product Index Creation", CAP], ["Enrichment Stage 2", "Enrichment Stage Failed"]], { onboardingFully: true } as any)]);
  expect(rows.find(r => /index resources/.test(r.signature))?.who).toBe("ignored_complete");
  expect(rows.find(r => /Stage Failed/.test(r.signature))?.who).not.toBe("ignored_complete");
});

test("every merchant already on a Today card ⇒ YOU — on Today; some ⇒ the owner stays, the count says how many", () => {
  const all = run([row("sample-store.example", [["Product Index Creation", CAP]]), row("sample-store.example", [["Product Index Creation", CAP]])],
    ["sample-store.example", "sample-store.example"]);
  expect(all[0]).toMatchObject({ who: "you_today", onToday: 2 });
  const some = run([row("sample-store.example", [["Product Index Creation", CAP]]), row("sample-store.example", [["Product Index Creation", CAP]])], ["sample-store.example"]);
  expect(some[0]).toMatchObject({ who: "engineering", onToday: 1 });
});

test("the sheet and the totals; no error text is no row", () => {
  const rows = run([row("sample-store.example", [["Product Index Creation", CAP], ["Webhook Registration", ""]])]);
  expect(rows).toHaveLength(1);
  expect(whoTotals(rows).engineering).toEqual({ errors: 1, merchants: 1 });
  const aoa = whoFixesAoa(rows);
  expect(aoa[0].slice(0, 4)).toEqual(["Who Fixes It", "Help Needed", "Merchants", "On Today"]);
  expect(aoa[1][4]).toBe("Processing 1");
});

test("on Today = a card that can clear an error: Step Matrix cards and test re-runs never make an error YOURS", () => {
  // 2026-12-24 live: 2,257 Metadata Update Matrix cards put nearly every merchant "on Today", so every error, the ours
  // index-shard one included, read YOU — Engineering 0. whoFixesFor builds the set; pin what it reads.
  const src = require("fs").readFileSync(require("path").join(__dirname, "../tools/modules/mcp-validation.ts"), "utf8") as string;
  const body = src.slice(src.indexOf("export function whoFixesFor"), src.indexOf("export function buildFixQueue"));
  const set = body.slice(body.indexOf("const onToday"), body.indexOf("]);", body.indexOf("const onToday")));
  expect(set).toMatch(/q\.manual\.filter\(m => !isMatrixAction\(m\.action\) && m\.action !== "jsu_weekly"\)/);
  expect(set).not.toMatch(/q\.retest/);
  // And the per-row rule: a merchant not in the set leaves the error with its owner.
  const rows = run([row("sample-store.example", [["Product Index Creation", CAP]])], []);
  expect(rows[0].who).toBe("engineering");
});

test("each ours error names its own cause and help — the bare word 'vectorindex' no longer reads 'index capacity exhausted'", () => {
  // 2026-12-24 live part 1: storage validation (259), a missing blob (7) and a missing search config (1) all read capacity.
  const cases: Array<[string, string, RegExp, RegExp]> = [
    ["VectorIndex Product Index Creation", "VectorIndex request failed. Status code: BadRequest, Response: Failed to validate storage resources",
      /VectorIndex storage validation failed/, /storage config/],
    ["VectorIndex Product Index Creation", "VectorIndex request failed. Status code: BadRequest, Response: Blob 'x/data/1-0/products/enriched_products/2026-22-11_13:33:38/New_blob_1_products.json' does not exist in container 'shopify-products'",
      /enrichment blob missing/, /not in storage/],
    ["AdvertiserSearchConfig", "AdvertiserSearchConfig: No regional search clients or VectorIndex collection names configured",
      /regional search config missing/, /adds the config/],
    ["Product Index Creation", CAP, /index capacity exhausted/, /adds capacity/],
    ["Shard Index Creation", "Failed to determine indexer state for shard 'shard-products-v1-e7bcfcdb'.", /index shard state unreadable/, /repairs the shard/],
    ["VectorIndex Product Index Creation", "VectorIndex request failed. Status code: BadRequest, Response: something new", /VectorIndex request failed/, /verbatim error/],
  ];
  for (const [step, err, label, help] of cases) {
    const [r] = run([row("sample-store.example", [[step, err]])]);
    expect(r.who, err).toBe("engineering");
    expect(r.help, err).toMatch(label);
    expect(r.help, err).toMatch(help);
    if (!/index resources/.test(err)) expect(r.help, err).not.toMatch(/capacity exhausted/);
  }
});

test("'No regional endpoints configured' is ours and goes to the Enrichment owner on any step (2026-12-24, ops)", () => {
  const err = (t: string) => `No regional endpoints configured for version '1-0' of advertiser sample-store.example, index type ${t}`;
  for (const [step, t] of [["Product Index Creation", "Collections"], ["Shard Index Creation", "Products"]]) {
    const rows = whoFixesIt([row("sample-store.example", [[step, err(t)]]), row("shop-woo-com", [[step, err(t)]])],
      { stateOf: () => "Merchant Testing", platformOf: a => /myshopify/.test(a) ? "Shopify" : "WooCommerce", onToday: new Set() });
    expect(rows, step).toHaveLength(1);
    expect(rows[0].who).toBe("engineering");
    expect(rows[0].contact).toMatch(/Rayhan Shikder/);
    expect(rows[0].help).toMatch(/regional endpoints missing/);
  }
});

test("an index-trigger step error: ignored when Fully Onboarded, otherwise re-run Product Ingestion to reveal the real error (2026-12-24, ops)", () => {
  const regional = "No regional endpoints configured for version '1-0' of advertiser sample-store.example, index type Collections";
  const vectorindex = "VectorIndex request failed. Status code: BadRequest, Response: Failed to validate storage resources";
  const done = run([row("sample-store.example", [["Enrichment Trigger Index", regional], ["Trigger Indexer From Enrichment", vectorindex]], { onboardingFully: true } as any)]);
  expect(done.map(r => r.who)).toEqual(["ignored_complete", "ignored_complete"]);
  const open = run([row("sample-store.example", [["Enrichment Trigger Index", regional], ["Trigger Indexer From Enrichment", vectorindex]])]);
  expect(open.map(r => r.who)).toEqual(["rerun_ingestion", "rerun_ingestion"]);
  expect(open[0].help).toMatch(/re-run Product Ingestion/);
  expect(run([row("sample-store.example", [["Trigger Indexer From Enrichment", vectorindex]])], ["sample-store.example"])[0].who).toBe("you_today");
});

test("an ours error on two platforms is two rows, one owner each — never 'UNKNOWN — mixed platforms'", () => {
  const rows = whoFixesIt([row("sample-store.example", [["Product Index Creation", CAP]]), row("shop-woo-com", [["Product Index Creation", CAP]])],
    { stateOf: () => "Processing", platformOf: a => /myshopify/.test(a) ? "Shopify" : "WooCommerce", onToday: new Set() });
  const eng = rows.filter(r => r.who === "engineering");
  expect(eng).toHaveLength(2);
  expect(eng.map(r => r.contact).sort()).toEqual(["Nada Kamel (Shopify)", "Richie Piyasirisilp (WooCommerce)"]);
  expect(eng.every(r => r.merchants === 1)).toBe(true);
});

test("Stage 2 status reads enrichS2Route: stale ⇒ YOU reset the config · Failed ⇒ the Enrichment owner · running below Live ⇒ by design (2026-12-24, ops)", () => {
  const S2 = "Enrichment Stage 2 status";
  const rows = whoFixesIt([
    row("sample-store.example", [[S2, "Enrichment Stage 2 status: completed before current product index creation (live index not enriched)"]]),
    row("sample-store.example", [[S2, "Enrichment Stage 2 status: Failed"]]),
    row("sample-store.example", [[S2, "Enrichment Stage 2 status: Queued"]]),
  ], { stateOf: () => "Merchant Testing", platformOf: () => "Shopify", onToday: new Set() });
  const by = (a: string) => rows.find(r => r.adIDs.includes(a))!;
  expect(by("sample-store.example").who).toBe("reset_enrichment");
  expect(by("sample-store.example").help).toMatch(/reset the enrichment config/);
  expect(by("sample-store.example")).toMatchObject({ who: "engineering", contact: expect.stringMatching(/Rayhan Shikder/) });
  expect(by("sample-store.example").help).toMatch(/Failed is never expected/);
  expect(by("sample-store.example").who).toBe("by_design");
});

test("'Analytics token service configuration is invalid' is ours — the platform owner (2026-12-24, ops)", () => {
  const [r] = run([row("sample-store.example", [["Product Ingestion", "Token for shop sample-store.example is temporarily unavailable: Analytics token service configuration is invalid"]])]);
  expect(r.who).toBe("engineering");
  expect(r.contact).toMatch(/Nada Kamel/);
  expect(r.help).toMatch(/Analytics token service config invalid — our Analytics token service/);
});

// 2026-12-28, ops: "that error fixed by all advertiser config. so we can fixed by retrigger" — live: 7 of 7 merchants with
// "AdvertiserSearchConfig: No regional search clients or VectorIndex collection names configured" read Success after it.
test("advertiser config error: never retriggered ⇒ YOU retrigger · config rows all Success ⇒ not an error · retriggered and still failing / unread ⇒ engineering", () => {
  const ERR = "AdvertiserSearchConfig: No regional search clients or VectorIndex collection names configured";
  const fail = [{ stepName: "Search Configuration", status: "Failed", errorMessage: ERR }];
  const green = [{ stepName: "Search Configuration", status: "Success", errorMessage: "", success: true }, { stepName: "Set Configs on CosmosDB", status: "Success", errorMessage: "", success: true }];
  const rows = run([
    row("sample-store.example", [["AdvertiserSearchConfig", ERR]], { allSteps: fail, manualTriggers: [] } as any),
    row("sample-store.example", [["AdvertiserSearchConfig", ERR]], { allSteps: green, manualTriggers: [] } as any),
    row("sample-store.example", [["AdvertiserSearchConfig", ERR]], { allSteps: fail, manualTriggers: [{ step: "CosmosDBOnboarding", at: "2026-12-28T19:38:00Z" }] } as any),
    row("sample-store.example", [["AdvertiserSearchConfig", ERR]], { allSteps: fail } as any),   // Discussion unread
  ]);
  const by = Object.fromEntries(rows.map(r => [r.adIDs.join(), r]));
  expect(by["sample-store.example"]).toMatchObject({ who: "retrigger_config", whoLabel: "YOU — Retrigger All Advertiser Configs" });
  expect(by["sample-store.example"]).toMatchObject({ who: "step_green", whoLabel: "NOT AN ERROR — the step reads Success now" });
  expect(by["sample-store.example,sample-store.example"].who).toBe("engineering");
  expect(by["sample-store.example,sample-store.example"].help).toMatch(/Retrigger All Advertiser Configs usually sets it/);
  expect(whoTotals(rows).retrigger_config).toEqual({ errors: 1, merchants: 1 });
  // A Today card for it ⇒ on Today
  expect(run([row("sample-store.example", [["AdvertiserSearchConfig", ERR]], { allSteps: fail, manualTriggers: [] } as any)], ["sample-store.example"])[0].who).toBe("you_today");
});
