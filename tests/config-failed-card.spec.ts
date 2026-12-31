/**
 * tests/config-failed-card.spec.ts — a FAILED advertiser config on Today (2026-12-24, ops: "why this is not show up in card?"
 * — 9 merchants with AdvertiserSearchConfig FAILED had no card; the walk stops on a failed step for a person).
 * One CosmosDBOnboarding retrigger when it was never sent (hub ledger + Discussion); sent before ⇒ its owner; Discussion
 * unread ⇒ UNKNOWN, no card; Fully Onboarded ⇒ a leftover, no card. The verify reads the tab again.
 */
import { test, expect } from "@playwright/test";
import { buildFixQueue, categorize, type ParsedResult } from "../tools/modules/mcp-validation";
import { EXPECTED_STEPS, type PiRow } from "../tools/modules/product-index";
import { fireWalk, RETRIGGER_STEP_API, type FireDeps } from "../tools/modules/fix-walk";
import { configFailures, verifyConfigRetry, isConfigTrigger, MANUAL_KEY, MANUAL_LEDGER } from "../tools/modules/fix-manual-rules";

type Row = Record<string, string>;
const row = (o: Partial<Row> & { AdID: string }): Row => ({ Experience: "MCP", Platform: "Shopify", ReadinessRead: "Yes",
  CosmosMetadata: JSON.stringify({ isEligible: "Eligible", status: "Onboarded", clarityProjectId: "p1" }), SafetyCheckStatus: "Safe",
  EnrichmentStage2Status: "NotStarted", IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True", IsJSEnabled: "True", ...o } as Row);
const ERR = "AdvertiserSearchConfig: No regional search clients or VectorIndex collection names configured";
const pi = (adID: string, o: Partial<PiRow> = {}): PiRow => ({ adID, verdict: "fail", statusLabel: "Partial", errorDetails: "",
  skippedSteps: [], failedSteps: [{ stepName: "AdvertiserSearchConfig", errorMessage: ERR, status: "Failed" }], missingRequired: [],
  readinessEnrichmentStatus: "",
  allSteps: [...EXPECTED_STEPS.map(e => ({ stepName: e.label, status: "Success", errorMessage: "" })),
    { stepName: "AdvertiserSearchConfig", status: "Failed", errorMessage: ERR }],
  discussionRead: true, manualTriggers: [], webhookVerdict: "registered", onboardingFully: false, ...o } as unknown as PiRow);
const P = (ids: string[], status = "Processing"): ParsedResult => categorize(ids.map(AdID => row({ AdID, Status: status })),
  { sheetName: "Index", sheetNames: ["Index"], reupload: false });

test("a FAILED AdvertiserSearchConfig never retriggered ⇒ one CosmosDBOnboarding card", () => {
  const q = buildFixQueue(P(["sample-store.example"]), [pi("sample-store.example")], new Date());
  const m = q.manual.filter(x => x.action === "config_failed");
  expect(m.map(x => x.adID)).toEqual(["sample-store.example"]);
  expect(m[0].key).toBe("CosmosDBOnboarding");
  expect(m[0].why).toMatch(/AdvertiserSearchConfig FAILED — AdvertiserSearchConfig: No regional search clients/);
  expect(MANUAL_KEY.config_failed).toBe("CosmosDBOnboarding");
  expect(MANUAL_LEDGER.config_failed).toBe("onboarding:CosmosDBOnboarding");   // the walk's own ledger string
});

test("retriggered before (Discussion) ⇒ its owner, no card; Discussion unread ⇒ UNKNOWN, no card; both counted on the note", () => {
  const ids = ["sample-store.example", "sample-store.example"];
  const q = buildFixQueue(P(ids), [
    pi(ids[0], { manualTriggers: [{ step: "CosmosDBOnboarding", at: "2026-12-20T00:00:00Z", by: "x" }] } as any),
    pi(ids[1], { manualTriggers: undefined } as any)], new Date());
  expect(q.manual.some(x => x.action === "config_failed")).toBe(false);
  expect(q.matrixNote).toMatch(/Failed advertiser config — not offered: .*retriggered before — goes to its owner 1/);
  expect(q.matrixNote).toMatch(/history unread \(UNKNOWN\) 1/);
});

test("Fully Onboarded ⇒ a leftover (§4), no card; Waitlisted is a Today walk state since 2026-12-29 (#235) ⇒ a card", () => {
  const q1 = buildFixQueue(P(["sample-store.example"]), [pi("sample-store.example", { onboardingFully: true } as any)], new Date());
  expect(q1.manual.some(x => x.action === "config_failed")).toBe(false);
  const q2 = buildFixQueue(P(["sample-store.example"], "Waitlisted"), [pi("sample-store.example")], new Date());
  expect(q2.manual.some(x => x.action === "config_failed")).toBe(true);
});

test("config step names, Discussion triggers and the verify after the send", () => {
  expect(configFailures(pi("x"))).toEqual([{ step: "AdvertiserSearchConfig", error: ERR }]);
  expect(isConfigTrigger("CosmosDBOnboarding")).toBe(true);
  expect(isConfigTrigger("All Advertiser Configs")).toBe(true);
  expect(isConfigTrigger("MetadataUpdate")).toBe(false);
  expect(verifyConfigRetry(null).verdict).toBe("unknown");
  expect(verifyConfigRetry(pi("x")).verdict).toBe("failed_now");
  expect(verifyConfigRetry(pi("x", { failedSteps: [] } as any)).verdict).toBe("cleared");
});

// ── The send: re-read the tab and the history right before it ──
const failedCfg = { onboardingSummary: { steps: { advertiserSearchConfig: { stepName: "AdvertiserSearchConfig", success: false, errorMessage: ERR } } } };
function deps(o: { summary?: unknown; count?: number } = {}) {
  const posts: { url: string; body: any }[] = [], recorded: string[] = [];
  const r = pi("m1");
  const d: FireDeps = {
    readSummary: async () => (o.summary === undefined ? failedCfg : o.summary),
    post: async (url, body) => { posts.push({ url, body }); return { ok: true, status: 200, json: {} }; },
    rowFor: () => r,
    planFor: () => ({ stop: { code: "done", why: "" } }) as any,
    inPriority: () => ({ ok: true, label: "P3" }),
    guardFor: () => null as any,
    milvusFiredToday: () => 0,
    historyFor: () => ({ count: o.count ?? 0, last: o.count ? "2026-12-14T00:00:00Z" : "" }),
    record: (ad, a) => recorded.push(`${ad}|${a}`),
    log: () => {}, sleep: async () => {},
  };
  return { d, posts, recorded };
}
const card = { adID: "m1", key: MANUAL_KEY.config_failed, action: "config_failed" as const };

test("send: never retriggered and still FAILED → one CosmosDBOnboarding, recorded on the walk's ledger", async () => {
  const { d, posts, recorded } = deps();
  const [out] = await fireWalk([card], new Set(), d);
  expect(out.outcome).toBe("sent");
  expect(posts).toEqual([{ url: RETRIGGER_STEP_API, body: { advertiserId: "m1", stepKey: "CosmosDBOnboarding" } }]);
  expect(recorded).toEqual(["m1|onboarding:CosmosDBOnboarding"]);
});

test("send: retriggered before → tried_once (its owner), nothing posted; no longer failed → resolved, nothing posted", async () => {
  const a = deps({ count: 1 });
  expect((await fireWalk([card], new Set(), a.d))[0].why).toMatch(/^tried_once/);
  expect(a.posts).toEqual([]);
  const b = deps({ summary: { onboardingSummary: { steps: { advertiserSearchConfig: { stepName: "AdvertiserSearchConfig", success: true } } } } });
  const [out] = await fireWalk([card], new Set(), b.d);
  expect(out.outcome).toBe("refused");
  expect(out.why).toMatch(/^resolved/);
  expect(b.posts).toEqual([]);
});

// 2026-12-28, live (cwgev4-0d): "CosmosDBOnboarding triggered manually" on Sep 30 and Dec 8 read as NO step, so the card
// offered a third retrigger as if none was ever sent — and it failed the same way.
test("a Discussion trigger names every tool-page step, longest first; a Config retrigger sent by hand holds the card", async () => {
  const { parseManualTriggers, DISCUSSION_TOOL_KEYS } = await import("../tools/modules/product-index");
  const { TOOL_STEP_KEYS } = await import("../tools/modules/retrigger-plan");
  expect([...DISCUSSION_TOOL_KEYS].sort()).toEqual([...TOOL_STEP_KEYS].sort());   // the two lists never drift
  const t = (text: string) => parseManualTriggers([{ timestamp: "2026-12-08T18:23:09Z", user: "x", text }])[0]?.step;
  expect(t("CosmosDBOnboarding triggered manually")).toBe("CosmosDBOnboarding");
  expect(t("Triggered manually: MilvusCollectionIndexCreation")).toBe("MilvusCollectionIndexCreation");
  expect(t("Triggered manually: CollectionEnrichment")).toBe("CollectionEnrichment");   // never Enrichment
  expect(t("Triggered manually: Enrichment")).toBe("Enrichment");
  expect(t("Triggered manually: ProductIngestion")).toBe("ProductIngestion");
  expect(t("Triggered manually: AdvertiserClientConfig")).toBe("AdvertiserClientConfig");

  const ad = "sample-store.example";
  const trig = parseManualTriggers([{ timestamp: "2026-12-08T18:23:09Z", user: "x", text: "CosmosDBOnboarding triggered manually" }]);
  const q = buildFixQueue(P([ad]), [pi(ad, { manualTriggers: trig } as any)], new Date());
  expect(q.manual.some(x => x.action === "config_failed")).toBe(false);
  expect(q.matrixNote).toMatch(/retriggered before — goes to its owner 1/);
});

// 2026-12-28, live: 7 merchants (cwgev4-0d, eden-flawless, b3a6ff-96, revixs-rt, www-ulaula-it, 5k0par-xd, qhzu4x-m1)
// read FAILED NOW after Retrigger All Advertiser Configs, while the step table showed Search Configuration and Set Configs
// on CosmosDB = Success. Ops: "that error fixed by all advertiser config. so we can fixed by retrigger".
test("the sticky AdvertiserSearchConfig text with every config row Success ⇒ CLEARED; a config row not Success, or none, still counts", () => {
  const green = EXPECTED_STEPS.map(e => ({ stepName: e.label, status: "Success", errorMessage: "", success: true }));
  const live = pi("x", { allSteps: green } as any);   // the rollup text, no AdvertiserSearchConfig row on the table
  expect(green.some(s => /Search Configuration|Set Configs on CosmosDB/.test(s.stepName))).toBe(true);
  expect(configFailures(live)).toEqual([]);
  expect(verifyConfigRetry(live).verdict).toBe("cleared");
  const stillBad = pi("x", { allSteps: green.map(s => s.stepName === "Search Configuration" ? { ...s, status: "Failed", success: false } : s) } as any);
  expect(verifyConfigRetry(stillBad).verdict).toBe("failed_now");
  const noTable = pi("x", { allSteps: [{ stepName: "Product Ingestion", status: "Success", errorMessage: "" }] } as any);
  expect(verifyConfigRetry(noTable).verdict).toBe("failed_now");   // no config row read ⇒ the text is not dated, it counts
  const stale = pi("x", { failedSteps: [{ stepName: "AdvertiserSearchConfig", errorMessage: ERR, status: "Failed", verified: "stale" }] } as any);
  expect(configFailures(stale)).toEqual([]);
  // …and no card is offered for a merchant whose config rows are green
  const q = buildFixQueue(P(["sample-store.example"]), [pi("sample-store.example", { allSteps: green } as any)], new Date());
  expect(q.manual.some(x => x.action === "config_failed")).toBe(false);
});
