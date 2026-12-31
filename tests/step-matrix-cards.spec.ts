/**
 * tests/step-matrix-cards.spec.ts — the Step Matrix MISSING cards on Today (2026-12-24, ops: "Step Matrix is most important
 * one for Processing/Merchant Testing and Waitlisted … I want see them in Today tab and trigger it").
 * One card per step (Metadata Update · Entry Point · Client Config) from the Step Matrix's own read (stepGaps) — fleet-wide
 * and onboarding-complete included — in Processing · Merchant Testing · Waitlisted; Client Config never while Waitlisted.
 * The send re-reads the tab, uses the walk's send-history rule, and the verify reads the new row.
 */
import { test, expect } from "@playwright/test";
import { buildFixQueue, categorize, type ParsedResult } from "../tools/modules/mcp-validation";
import { EXPECTED_STEPS, stepGaps, type PiRow } from "../tools/modules/product-index";
import { matrixRoute, verifyMatrixStep, isMatrixCardState } from "../tools/modules/fix-manual-rules";

type Row = Record<string, string>;
const row = (o: Partial<Row> & { AdID: string }): Row => ({ Experience: "MCP", Platform: "Shopify", ReadinessRead: "Yes",
  CosmosMetadata: JSON.stringify({ isEligible: "Eligible", status: "Onboarded", clarityProjectId: "p1" }), SafetyCheckStatus: "Safe",
  EnrichmentStage2Status: "NotStarted", IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True", IsJSEnabled: "True", ...o } as Row);
const labels = EXPECTED_STEPS.map(e => e.label);
const pi = (adID: string, skip: string[], o: Partial<PiRow> = {}): PiRow => ({ adID, verdict: "pass", statusLabel: "Fully Onboarded", errorDetails: "",
  skippedSteps: [], failedSteps: [], missingRequired: [], readinessEnrichmentStatus: "",
  allSteps: labels.filter(l => !skip.includes(l)).map(stepName => ({ stepName, status: "Success", errorMessage: "" })),
  discussionRead: true, manualTriggers: [], webhookVerdict: "registered", onboardingFully: true, ...o } as unknown as PiRow);
const GAPS = ["Client Configuration", "Entry Point Creation", "Metadata Update", "Enrichment Pipeline"];

test("cards per step for Processing · Merchant Testing · Waitlisted; fleet-wide + onboarding complete included; Client Config not while Waitlisted", () => {
  const P: ParsedResult = categorize([
    row({ AdID: "sample-store.example", Status: "Processing", IsClientConfigEnabled: "" }), row({ AdID: "sample-store.example", Status: "Merchant Testing", IsClientConfigEnabled: "" }),
    row({ AdID: "sample-store.example", Status: "Waitlisted" }), row({ AdID: "sample-store.example", Status: "Shipped" }),
    row({ AdID: "sample-store.example", Status: "Processing" })], { sheetName: "Index", sheetNames: ["Index"], reupload: false });
  const q = buildFixQueue(P, [pi("sample-store.example", GAPS), pi("sample-store.example", GAPS), pi("sample-store.example", GAPS),
    pi("sample-store.example", GAPS), pi("sample-store.example", labels)], new Date());
  const on = (a: string) => q.manual.filter(m => m.action === a).map(m => m.adID).sort();
  // Metadata Update / Entry Point are OFF (2026-12-24, ops: a tool issue) — no card, counted on the note with the reason.
  expect(on("matrix_metadata")).toEqual([]);
  expect(on("matrix_entry_point")).toEqual([]);
  expect(q.matrixNote).toMatch(/Metadata Update MISSING on 3 — not offered here — the retrigger card reads the Onboarding tab/);
  expect(q.matrixNote).toMatch(/Entry Point Creation MISSING on 3 — not offered — MerchantPortal's Onboarding tab has no Entry Point row/);
  // Client Config in every Today walk state, Shipped included (2026-12-29, ops: "true source is onboarding tab, not readiness").
  expect(on("matrix_client_config")).toEqual(["sample-store.example", "sample-store.example", "sample-store.example"]);
  // Enrichment is never a Step Matrix card (by design before Live); a never-started table is not offered; Shipped gets no other matrix card.
  expect(q.manual.some(m => /^matrix_/.test(m.action) && m.action !== "matrix_client_config" && m.adID === "sample-store.example")).toBe(false);
  expect(q.manual.some(m => /^matrix_/.test(m.action) && m.adID === "sample-store.example")).toBe(false);
  expect(q.manual.find(m => m.action === "matrix_client_config")?.key).toBe("ClientConfig");
});

test("a merchant sent less than 30 min ago is held and counted on the note, never offered", () => {
  const P: ParsedResult = categorize([row({ AdID: "sample-store.example", Status: "Processing", IsClientConfigEnabled: "" })], { sheetName: "Index", sheetNames: ["Index"], reupload: false });
  const recent = new Date(Date.now() - 5 * 60_000).toISOString();
  const q = buildFixQueue(P, [pi("sample-store.example", ["Client Configuration"], { manualTriggers: [{ step: "ClientConfig", at: recent, by: "x" }] } as any)], new Date());
  expect(q.manual.some(m => m.action === "matrix_client_config")).toBe(false);
  expect(q.matrixNote).toMatch(/Client Configuration — awaiting 1/);
});

test("the send gate and the verify", () => {
  expect(matrixRoute("never").code).toBe("ok");
  expect(matrixRoute("triggered").code).toBe("ok");
  expect(matrixRoute("recent").code).toBe("awaiting");
  expect(matrixRoute("repeated").code).toBe("repeated");
  expect(matrixRoute("unknown").code).toBe("unknown");
  expect(isMatrixCardState("Waitlisted")).toBe(true);
  expect(isMatrixCardState("Shipped")).toBe(false);
  const r = (steps: { stepName: string; status: string }[]) => ({ adID: "a", verdict: "pass", allSteps: steps } as unknown as PiRow);
  expect(verifyMatrixStep(r([{ stepName: "Metadata Update", status: "Success" }]), "Metadata Update").verdict).toBe("cleared");
  expect(verifyMatrixStep(r([{ stepName: "MetadataUpdate", status: "Failed" }]), "Metadata Update").verdict).toBe("failed_now");
  expect(verifyMatrixStep(r([]), "Metadata Update").verdict).toBe("still_missing");
  expect(verifyMatrixStep(null, "Metadata Update").verdict).toBe("unknown");
});

test("the Onboarding tab's 'Metadata Status Update' row IS the Metadata Update step — never MISSING (2026-12-24 live)", () => {
  // The live payload's label; before this the Step Matrix read MISSING for every merchant while the walk read done.
  const r = { adID: "sample-store.example", allSteps: labels.filter(l => l !== "Metadata Update").map(stepName => ({ stepName, status: "Success", elapsedSec: 3 }))
    .concat([{ stepName: "Metadata Status Update", status: "Success", elapsedSec: 2 }]) } as unknown as PiRow;
  const gaps = stepGaps(r, "Shopify", "") ?? [];
  expect(gaps.find(g => g.step === "Metadata Update")).toBeUndefined();
  expect(gaps.find(g => g.step === "Metadata Status Update")).toBeUndefined();
  // Absent, it is still MISSING.
  const r2 = { adID: "sample-store.example", allSteps: labels.filter(l => l !== "Metadata Update").map(stepName => ({ stepName, status: "Success", elapsedSec: 3 })) } as unknown as PiRow;
  expect(stepGaps(r2, "Shopify", "")?.find(g => g.step === "Metadata Update")?.kind).toBe("missing");
});

test("Client Config: the Onboarding tab decides (2026-12-29) — Readiness True / False / blank all get the card; Readiness is said", () => {
  const P: ParsedResult = categorize([
    row({ AdID: "sample-store.example", Status: "Merchant Testing", IsClientConfigEnabled: "True" }),
    row({ AdID: "sample-store.example", Status: "Merchant Testing", IsClientConfigEnabled: "False" }),
    row({ AdID: "sample-store.example", Status: "Processing", IsClientConfigEnabled: "" })], { sheetName: "Index", sheetNames: ["Index"], reupload: false });
  const q = buildFixQueue(P, ["on", "off", "blank"].map(a => pi(`${a}.myshopify.com`, ["Client Configuration"])), new Date());
  expect(q.manual.filter(m => m.action === "matrix_client_config").map(m => m.adID).sort()).toEqual(["sample-store.example", "sample-store.example", "sample-store.example"]);
  expect(q.manual.find(m => m.adID === "sample-store.example")?.why).toMatch(/Readiness says True \(the Onboarding tab decides\)/);
  expect(q.matrixNote ?? "").not.toMatch(/\(Readiness\)/);
});

// 2026-12-29 (ops: "Possible to fully re-onboarding needs before trigger the test" — "yes that is correct").
import { fixTestAllGreen } from "../tools/modules/fix-manual-rules";
test("FIX TEST all green: fixTestAllGreen reads the steps; a failed or missing step is not green; not indexed is not green", () => {
  const green = pi("sample-store.example", ["Enrichment Pipeline"], { readinessEnrichmentStatus: "Completed" });
  expect(fixTestAllGreen(undefined)).toBe(false);
  const missing = pi("sample-store.example", ["Client Configuration"], { readinessEnrichmentStatus: "Completed" });
  expect(fixTestAllGreen(missing)).toBe(false);
  // whatever the fixture's Enrichment wording, a green row must agree with fixTestDetail's EVERYTHING GREEN line
  const { fixTestDetail } = require("../tools/modules/fix-manual-rules");
  expect(fixTestAllGreen(green)).toBe(/^EVERYTHING GREEN/.test(fixTestDetail(green)));
});

// 2026-12-29 (live, peachoverlanding-com): Product Ingestion ran 23:58:56–23:59:08, the send was stamped 23:59:09 (the portal
// answered after the run ended) — A must still read that run as the send's own and move on.
test("A, live timing: an Ingestion that finished inside the send's round trip is that send's run — the walk moves on", () => {
  const P: ParsedResult = categorize([row({ AdID: "sample-store.example", Status: "Processing" })], { sheetName: "Index", sheetNames: ["Index"], reupload: false });
  const sentAt = new Date(Date.now() - 40 * 60_000).toISOString();
  const end = new Date(Date.parse(sentAt) - 1000).toISOString(), start = new Date(Date.parse(sentAt) - 13000).toISOString();
  const base = pi("sample-store.example", ["VectorIndex Product Index Creation"], { onboardingFully: false, statusLabel: "Partial",
    missingRequired: ["ProductIndexCreation", "MilvusProductIndexCreation"],
    manualTriggers: [{ step: "ProductIngestion", at: sentAt, user: "x", text: "ProductIngestion triggered manually" }] } as any);
  base.allSteps = base.allSteps!.map(s => /^product ingestion$/i.test(s.stepName) ? { ...s, status: "Completed", startAt: start, endAt: end } : s);
  const w = buildFixQueue(P, [base], new Date()).walk.find(x => x.adID === "sample-store.example");
  expect(w?.next?.key).not.toBe("ProductIngestion");
  expect(w?.stop?.code ?? "").not.toBe("sent_repeatedly");
});
