/**
 * tests/no-walk-waitlisted.spec.ts — ops, 2026-12-17: a step chain offered 26 WAITLISTED merchants all 9 onboarding
 * steps (nothing went out: the guardrail refused Client Config in Waitlisted). "No walk/chain for Waitlisted": Today
 * retriggers only in P1–P3, Bug Fixing and Pending / Pending Analysis (isTodayWalkState) — cards and the send alike.
 * 2026-12-29 (ops: "yes add Waitlisted to Today"): Waitlisted IS a walk state now (the MCP Only export listed its
 * never-triggered steps); the guardrail still refuses Client Config there. The rest of P5 stays off.
 */
import { test, expect } from "@playwright/test";
import { buildFixQueue, categorize, type ParsedResult } from "../tools/modules/mcp-validation";
import { isTodayWalkState } from "../tools/modules/retrigger-policy";
import type { PiRow } from "../tools/modules/product-index";

test("isTodayWalkState: P1–P3 · Bug Fixing · Pending · Waitlisted — never the rest of P5, Blocked or blank", () => {
  for (const s of ["Shipped", "Flighting", "Merchant Testing", "Processing", "Bug Fixing", "Pending Analysis", "Pending", "Waitlisted"]) expect(isTodayWalkState(s), s).toBe(true);
  for (const s of ["Ready for Merchant", "Store Unavailable", "Merchant Uninstalled", "Waiting On Enrichment",
    "Blocked on Merchant", "Blocked on Safety", "", "Something New"]) expect(isTodayWalkState(s), s || "(blank)").toBe(false);
});

test("a Ready for Merchant merchant missing every step gets no walk; Waitlisted and Processing do", () => {
  type Row = Record<string, string>;
  const row = (o: Partial<Row> & { AdID: string }): Row => ({ Experience: "MCP", Platform: "Shopify", ReadinessRead: "Yes",
    CosmosMetadata: JSON.stringify({ isEligible: "Eligible", status: "Onboarded", clarityProjectId: "p1" }), SafetyCheckStatus: "",
    EnrichmentStage2Status: "NotStarted", IsBrandVoiceEnabled: "False", IsClientConfigEnabled: "False", IsJSEnabled: "True", ...o } as Row);
  const P: ParsedResult = categorize([row({ AdID: "sample-store.example", Status: "Waitlisted" }), row({ AdID: "sample-store.example", Status: "Processing" }), row({ AdID: "sample-store.example", Status: "Ready for Merchant" })],
    { sheetName: "Index", sheetNames: ["Index"], reupload: false });
  const pi = (adID: string): PiRow => ({ adID, verdict: "failed", statusLabel: "Partial", errorDetails: "", skippedSteps: [], failedSteps: [],
    missingRequired: ["Client Configuration", "ProductIngestion", "CollectionIngestion"], allSteps: [], readinessEnrichmentStatus: "",
    discussionRead: true, manualTriggers: [], webhookVerdict: "registered" } as unknown as PiRow);
  const q = buildFixQueue(P, [pi("sample-store.example"), pi("sample-store.example"), pi("sample-store.example")], new Date());
  expect(q.walk.map(w => w.adID).sort()).toEqual(["sample-store.example", "sample-store.example"]);
  expect(q.walk.some(w => w.adID === "sample-store.example")).toBe(false);
});

// 2026-12-18 (ops): "Retrigger Metadata Update — 50 refused: out_of_priority: Waitlisted — Today does not retrigger
// onboarding steps in this state". The unclassified-error card skipped only the Blocked states while its send goes through
// the walk's state gate. ONE rule now (todayStateRefusal): the card offers only what the send accepts; the rest is counted.
test("the unclassified-error Metadata Update card offers only states the send accepts; Ready for Merchant is counted, not offered", async () => {
  const { todayStateRefusal } = await import("../tools/modules/retrigger-policy");
  expect(todayStateRefusal("Processing")).toBeNull();
  expect(todayStateRefusal("Pending Analysis")).toBeNull();
  expect(todayStateRefusal("Waitlisted")).toBeNull();
  expect(todayStateRefusal("Ready for Merchant")).toMatch(/Today does not retrigger onboarding steps in this state/);
  expect(todayStateRefusal("Blocked on Safety")).toMatch(/never retriggered/);
  expect(todayStateRefusal("")).toMatch(/\(state blank\)/);
  type Row = Record<string, string>;
  const row = (o: Partial<Row> & { AdID: string }): Row => ({ Experience: "MCP", Platform: "Shopify", ReadinessRead: "Yes",
    CosmosMetadata: JSON.stringify({ isEligible: "Eligible", status: "Onboarded", clarityProjectId: "p1" }), SafetyCheckStatus: "Safe",
    EnrichmentStage2Status: "Completed", IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True", IsJSEnabled: "True", ...o } as Row);
  const P: ParsedResult = categorize([row({ AdID: "sample-store.example", Status: "Waitlisted" }), row({ AdID: "sample-store.example", Status: "Processing" }), row({ AdID: "sample-store.example", Status: "Ready for Merchant" })],
    { sheetName: "Index", sheetNames: ["Index"], reupload: false });
  const NEW_WORDING = "Lifecycle commit rejected: revision token mismatch after 3 attempts";
  const pi = (adID: string): PiRow => ({ adID, verdict: "failed", statusLabel: "Partial", errorDetails: "", skippedSteps: [], missingRequired: [],
    failedSteps: [{ stepName: "Metadata Update", status: "Failed", errorMessage: NEW_WORDING }], allSteps: [], readinessEnrichmentStatus: "",
    discussionRead: true, manualTriggers: [], webhookVerdict: "registered" } as unknown as PiRow);
  const q = buildFixQueue(P, [pi("sample-store.example"), pi("sample-store.example"), pi("sample-store.example")], new Date());
  const md = q.manual.filter(m => m.action === "metadata_unclassified").map(m => m.adID).sort();
  expect(md).toEqual(["sample-store.example", "sample-store.example"]);
  expect(q.manualStateHidden).toEqual({ "Ready for Merchant": 1 });
  expect(q.manualStateNote).toMatch(/Not offered for a retrigger .* Ready for Merchant 1/);
});

// 2026-12-29 (ops: "while waitlisted, BV and CC can be skip, it will fix automatically when they move to Processing. this also
// applied on Export as well").
import { stepSelfFixesIn, stepRetriggerDecision as srd } from "../tools/modules/retrigger-policy";
import { nextWalkStep as nws } from "../tools/modules/retrigger-plan";
import { stepCandidates as sc } from "../tools/modules/retrigger-guard";
test("Waitlisted: Brand Voice and Client Config fix themselves in Processing — skipped by the walk, refused by the guardrail", () => {
  expect(stepSelfFixesIn("AdvertiserBrandVoiceConfig", "Waitlisted")).toMatch(/moves to Processing/);
  expect(stepSelfFixesIn("AdvertiserClientConfig", " waitlisted ")).toMatch(/moves to Processing/);
  expect(stepSelfFixesIn("AdvertiserBrandVoiceConfig", "Processing")).toBe("");
  const p = nws({ read: true, gaps: sc(["AdvertiserBrandVoiceConfig", "AdvertiserClientConfig", "ProductIngestion"], []), state: "Waitlisted",
    webhookMissingTopics: 0, history: () => "never", milvusFiredToday: 0 } as any);
  expect(p.next?.key).toBe("ProductIngestion");
  expect((p.stateBlocked ?? []).map(s => s.group).sort()).toEqual(["Brand Voice Config", "Client Config"]);
  const d = srd({ stepKey: "AdvertiserBrandVoiceConfig", kind: "missing", state: "Waitlisted", priorities: [1, 2, 3, 5],
    history: { last: "", count: 0, source: "", discussionRead: true } } as any);
  expect(d.code).toBe("not_in_state");
});

// 2026-12-29 (ops: "looks like waitlist still sending Brand Voice?"): the approved chain LIST showed Brand Voice / Client
// Config for Waitlisted merchants although the send skips them — the list now matches what is sent.
import { chainStepsFor } from "../tools/modules/fix-chain";
test("a Waitlisted chain list never shows Brand Voice / Client Config; Processing still does", () => {
  const plan = { next: { action: "retrigger_step", key: "ProductIngestion", group: "Product Ingestion", tier: "safe", kind: "missing", approval: "batch", why: "" },
    ordered: [{ key: "BrandVoiceConfig" }, { key: "ProductIngestion" }] } as any;
  const wl = chainStepsFor(plan, "Waitlisted");
  expect(wl).not.toContain("BrandVoiceConfig"); expect(wl).not.toContain("ClientConfig");
  expect(wl.slice(0, 2)).toEqual(["CosmosDBOnboarding", "ProductIngestion"]);
  expect(chainStepsFor(plan, "Processing")).toContain("BrandVoiceConfig");
  expect(chainStepsFor(plan)).toContain("BrandVoiceConfig");   // no state given ⇒ nothing dropped
});
