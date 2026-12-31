/**
 * tests/blocked-off-today.spec.ts — ops, 2026-12-17: "too much noise with Blocked on Merchant and Blocked on Safety —
 * make them out of scope for now, I will add them later". HUB_BLOCKED_SCOPE is OFF by default: no Today card for a
 * merchant in either Blocked state (counted, said in words), their storefronts are not opened by the automatic
 * checks, and the export is unchanged. HUB_BLOCKED_SCOPE=on brings everything back (the rest of the suite runs ON).
 */
import { test, expect } from "@playwright/test";
import { buildFixQueue, categorize, storeSuspectTargets, type ParsedResult } from "../tools/modules/mcp-validation";
import { blockedOnToday } from "../tools/modules/retrigger-policy";
import type { PiRow } from "../tools/modules/product-index";

type Row = Record<string, string>;
const row = (o: Partial<Row> & { AdID: string }): Row => ({
  Status: "Shipped", Experience: "MCP", Platform: "Shopify", ReadinessRead: "Yes",
  CosmosMetadata: JSON.stringify({ isEligible: "Eligible", status: "Onboarded", clarityProjectId: "p1" }), SafetyCheckStatus: "Safe",
  EnrichmentStage2Status: "Completed", IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True", IsJSEnabled: "True", ...o,
});
const parse = (rows: Row[]): ParsedResult => categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });
const pi = (adID: string, o: Partial<PiRow> = {}): PiRow => ({ adID, verdict: "pass", statusLabel: "", errorDetails: "", failedSteps: [], skippedSteps: [],
  missingRequired: [], allSteps: [], readinessEnrichmentStatus: "Completed", discussionRead: true, manualTriggers: [], webhookVerdict: "registered", ...o } as unknown as PiRow);

const P = () => parse([
  row({ AdID: "sample-store.example", Status: "Blocked on Safety" }),                                         // → Processing move
  row({ AdID: "sample-store.example", Status: "Blocked on Safety", SafetyCheckStatus: "SitescrapeFailed" }), // → safety re-run
  row({ AdID: "sample-store.example", Status: "Blocked on Merchant", IsJSEnabled: "false" }),                 // → Script email
  row({ AdID: "sample-store.example", Status: "Blocked on Merchant", IsJSEnabled: "" }),                     // → BoM UNKNOWN
  row({ AdID: "sample-store.example", Status: "Blocked on Merchant" }),                                           // webhook suspect
  row({ AdID: "sample-store.example", Status: "Bug Fixing", IsJSEnabled: "false" }),                                // not Blocked: stays
]);
const PI = () => [pi("sample-store.example"), pi("sample-store.example"), pi("sample-store.example"), pi("sample-store.example"),
  pi("sample-store.example", { webhookVerdict: "missing", webhookDetail: "3 missing" } as Partial<PiRow>), pi("sample-store.example")];
const ids = (q: ReturnType<typeof buildFixQueue>) => new Set([...q.move, ...q.manual, ...q.notices, ...q.preOnboarding, ...q.retest, ...q.afterRetry].map(x => x.adID));
const BLOCKED = ["sample-store.example", "sample-store.example", "sample-store.example", "sample-store.example", "sample-store.example"];

test("default OFF: no Today card for a Blocked merchant, counted and said; storefront checks skip them", () => {
  const was = process.env.HUB_BLOCKED_SCOPE;
  delete process.env.HUB_BLOCKED_SCOPE;
  try {
    expect(blockedOnToday()).toBe(false);
    const q = buildFixQueue(P(), PI(), new Date());
    const on = ids(q);
    for (const a of BLOCKED) expect(on.has(a), a).toBe(false);
    expect(q.blockedHidden).toBeGreaterThan(0);
    expect(q.scopeNote).toMatch(/^\d+ Blocked merchant\(s\) not shown — Blocked on Safety \/ Blocked on Merchant are shown only on their own pull \(MCP Only for MCP · Non-MCP Blocked on Safety · Non-MCP Blocked on Merchant\)\.$/);
    expect(storeSuspectTargets(P(), PI()).map(t => t.adID)).not.toContain("sample-store.example");
  } finally { if (was === undefined) delete process.env.HUB_BLOCKED_SCOPE; else process.env.HUB_BLOCKED_SCOPE = was; }
});

test("ON (HUB_BLOCKED_SCOPE=on): the Blocked cards are back exactly as before", () => {
  const was = process.env.HUB_BLOCKED_SCOPE;
  process.env.HUB_BLOCKED_SCOPE = "on";
  try {
    const q = buildFixQueue(P(), PI(), new Date());
    const on = ids(q);
    expect(on.has("sample-store.example")).toBe(true);     // move to Processing
    expect(on.has("sample-store.example")).toBe(true);   // safety re-run
    expect(on.has("sample-store.example")).toBe(true);    // Script email
    expect(on.has("sample-store.example")).toBe(true);  // BoM UNKNOWN
    expect(q.blockedHidden).toBe(0);
    expect(q.scopeNote).toBe("");
  } finally { if (was === undefined) delete process.env.HUB_BLOCKED_SCOPE; else process.env.HUB_BLOCKED_SCOPE = was; }
});
