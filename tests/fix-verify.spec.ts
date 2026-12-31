/**
 * tests/fix-verify.spec.ts — PR H: DONE = Readiness all green + Onboarding completed (+ the batch
 * check), and who a tool-unfixable failure is escalated to (ops, 2026-12-10).
 */
import { test, expect } from "@playwright/test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { doneCheck, completionOf, escalationOwner, escalationCandidates, recordEscalations, loadEscalations,
  ESCALATION_OWNERS, batchEntries, runDoneChecks, type DoneInput, type DoneDeps } from "../tools/modules/fix-verify";

const GREEN = { safetyCheckStatus: "Safe", enrichmentStage2Status: "Completed", isBrandVoiceEnabled: true, isClientConfigEnabled: true };
const DONE_SUMMARY = { onboardingOverallStatus: { isCompletedSuccessfully: true } };
const NOT_DONE_SUMMARY = { onboardingOverallStatus: { isCompletedSuccessfully: false } };
const base = (o: Partial<DoneInput> = {}): DoneInput => ({ readiness: GREEN, webhooks: "registered", summary: DONE_SUMMARY, ...o });

test.describe("doneCheck — POSITIVE", () => {
  test("all green + onboarding completed ⇒ DONE (batch not run is said so)", () => {
    const d = doneCheck(base());
    expect(d).toMatchObject({ verdict: "DONE", onboarding: "completed", batch: "not run", notGreen: [], unread: [] });
    expect(d.why).toMatch(/batch check not run/);
  });
  test("batch agrees ⇒ DONE; non-Shopify webhooks n/a are green; ATS override clears Unsafe", () => {
    expect(doneCheck(base({ batch: DONE_SUMMARY })).batch).toBe("agrees");
    expect(doneCheck(base({ webhooks: "n/a" })).verdict).toBe("DONE");
    expect(doneCheck(base({ readiness: { ...GREEN, safetyCheckStatus: "Unsafe" }, safetyOverrideFound: true })).verdict).toBe("DONE");
  });
  test("batch entry shapes: top-level, onboardingSummary-nested, summary-nested", () => {
    for (const b of [DONE_SUMMARY, { onboardingSummary: DONE_SUMMARY }, { summary: DONE_SUMMARY }]) expect(completionOf(b)).toBe(true);
  });
  test("MCP to BA Upgraded = processor in the Discussion AND onboarding completed", () => {
    expect(doneCheck(base({ discussionUsers: ["alice", "MCP_TO_BA_UPGRADE_PROCESSOR"] })).baUpgrade).toBe("MCP to BA Upgraded");
    expect(doneCheck(base({ discussionUsers: ["alice"] })).baUpgrade).toBe("no");
  });
});

test.describe("doneCheck — NEGATIVE (never DONE on a gap or an unread source)", () => {
  test("each not-green readiness signal is named ⇒ NOT DONE", () => {
    const d = doneCheck(base({ readiness: { safetyCheckStatus: "", enrichmentStage2Status: "Failed", isBrandVoiceEnabled: false, isClientConfigEnabled: null }, webhooks: "missing" }));
    expect(d.verdict).toBe("NOT DONE");
    expect(d.notGreen).toEqual(["Safety: Not Run", "EnrichmentStage2: Failed", "BrandVoice: not enabled", "ClientConfig: (blank)", "Webhooks: missing"]);
    expect(d.enrichmentOnly).toBe(false);
  });
  test("onboarding NOT completed ⇒ NOT DONE even when readiness is green", () => {
    expect(doneCheck(base({ summary: NOT_DONE_SUMMARY }))).toMatchObject({ verdict: "NOT DONE", onboarding: "not completed" });
  });
  test("unread readiness / unread onboarding / unknown webhooks ⇒ UNKNOWN, never DONE", () => {
    expect(doneCheck(base({ readiness: null })).verdict).toBe("UNKNOWN");
    expect(doneCheck(base({ summary: null })).verdict).toBe("UNKNOWN");
    expect(doneCheck(base({ summary: { onboardingOverallStatus: {} } })).verdict).toBe("UNKNOWN");
    expect(doneCheck(base({ webhooks: "unknown" })).verdict).toBe("UNKNOWN");
  });
  test("a known gap outranks an unread source: NOT DONE, and the unread one is still named", () => {
    const d = doneCheck(base({ readiness: { ...GREEN, isBrandVoiceEnabled: false }, summary: null }));
    expect(d.verdict).toBe("NOT DONE");
    expect(d.why).toMatch(/also unread: Onboarding tab/);
  });
  test("batch disagrees ⇒ DISPUTED; batch unread ⇒ UNKNOWN batch (not 'agrees'), verdict still from the tabs", () => {
    expect(doneCheck(base({ batch: NOT_DONE_SUMMARY })).verdict).toBe("DISPUTED");
    expect(doneCheck(base({ batch: null }))).toMatchObject({ verdict: "DONE", batch: "UNKNOWN" });
  });
  test("BA upgrade: Discussion unread ⇒ UNKNOWN; processor seen without completed onboarding is not 'upgraded'", () => {
    expect(doneCheck(base()).baUpgrade).toBe("UNKNOWN");
    expect(doneCheck(base({ summary: NOT_DONE_SUMMARY, discussionUsers: ["mcp_to_ba_upgrade_processor"] })).baUpgrade)
      .toBe("processor seen, onboarding not completed");
  });
  test("enrichmentOnly only when every remaining gap is enrichment and onboarding is not the problem", () => {
    expect(doneCheck(base({ readiness: { ...GREEN, enrichmentStage2Status: "NotStarted" } })).enrichmentOnly).toBe(true);
    expect(doneCheck(base({ readiness: { ...GREEN, enrichmentStage2Status: "NotStarted" }, summary: NOT_DONE_SUMMARY })).enrichmentOnly).toBe(false);
  });
});

test.describe("escalation owner (ops map)", () => {
  test("POSITIVE: Shopify → Nada Kamel, WooCommerce → Richie Piyasirisilp, enrichment → Rayhan Shikder (wins over platform)", () => {
    expect(escalationOwner("Shopify", false).owner).toBe("Nada Kamel");
    expect(escalationOwner("woocommerce", false).owner).toBe("Richie Piyasirisilp");
    expect(escalationOwner("Shopify", true).owner).toBe("Rayhan Shikder");
    expect(escalationOwner("WooCommerce", true).owner).toBe(ESCALATION_OWNERS.enrichment);
  });
  test("NEGATIVE: an unknown / other platform is never guessed", () => {
    for (const p of ["", "Non-Shopify (unknown)", "WordPress", "Wix"]) expect(escalationOwner(p, false).owner, p).toBe("UNKNOWN");
  });
});

test.describe("escalation candidates", () => {
  const walk = [
    { adID: "s1", platform: "Shopify", stop: { code: "failed_needs_human", why: "Product Ingestion FAILED: 500", group: "Product Ingestion" } },
    { adID: "w1", platform: "WooCommerce", stop: { code: "tried_once", why: "retriggered 11-30, still missing", group: "Collection Ingestion" } },
    { adID: "s2", platform: "Shopify", stop: { code: "no_key", why: "no portal key", group: "Search Config" } },
    { adID: "m1", platform: "Shopify", stop: { code: "merchant_side", why: "store gone" } },
    { adID: "u1", platform: "Shopify", stop: { code: "unread", why: "payload unread" } },
    { adID: "h1", platform: "Shopify", stop: { code: "history_unknown", why: "Discussion unread" } },
    { adID: "e1", platform: "Shopify", stop: { code: "failed_needs_human", why: "Enrichment Pipeline FAILED", group: "Enrichment Pipeline" } },
    { adID: "ok", platform: "Shopify", stop: null },
  ];
  test("POSITIVE: only what the tools cannot fix, each with the ops owner", () => {
    const c = escalationCandidates({ walk });
    expect(c.map(x => `${x.adID}:${x.kind}:${x.owner}`).sort()).toEqual([
      "e1:step_failed:Rayhan Shikder", "s1:step_failed:Nada Kamel", "s2:no_key:Nada Kamel", "w1:tried_once:Richie Piyasirisilp"]);
    expect(c.find(x => x.adID === "s1")!.evidence).toMatch(/500/);
  });
  test("NEGATIVE: merchant-side, unread and unknown-history stops are never escalated", () => {
    const ids = escalationCandidates({ walk }).map(x => x.adID);
    for (const id of ["m1", "u1", "h1", "ok"]) expect(ids).not.toContain(id);
  });
  test("a retrigger the re-check found still missing / failed is escalated; cleared / unknown is not", () => {
    const c = escalationCandidates({ walk: [{ adID: "a", platform: "WooCommerce" }], fired: [
      { adID: "a", key: "ProductIngestion", outcome: "sent", verify: { verdict: "still_missing", why: "still MISSING" } },
      { adID: "a", key: "CollectionIngestion", outcome: "sent", verify: { verdict: "cleared", why: "" } },
      { adID: "a", key: "MetadataUpdate", outcome: "sent", verify: { verdict: "unknown", why: "unread" } },
      { adID: "a", key: "Enrichment", outcome: "refused", verify: { verdict: "failed_now", why: "" } },
    ] });
    expect(c.map(x => `${x.step}:${x.owner}`)).toEqual(["ProductIngestion:Richie Piyasirisilp"]);
  });
  test("enrichment failures and enrichment-only NOT DONE go to the enrichment owner; one record per (adID, kind, step)", () => {
    const nd = doneCheck(base({ readiness: { ...GREEN, enrichmentStage2Status: "Failed" } }));
    const c = escalationCandidates({ walk: [], enrichment: [{ adID: "x", platform: "Shopify", verdict: "STAGE FAILED", why: "Stage 2 failed" }],
      done: [{ adID: "x", platform: "Shopify", check: nd }, { adID: "y", platform: "Shopify", check: doneCheck(base()) }] });
    expect(c.map(x => `${x.adID}:${x.owner}`)).toEqual(["x:Rayhan Shikder"]);
  });
});

test.describe("escalation record", () => {
  const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "esc-")), "escalations.json");
  const cand = escalationCandidates({ walk: [{ adID: "s1", platform: "Shopify", stop: { code: "failed_needs_human", why: "x", group: "Product Ingestion" } }] });
  test("POSITIVE: records OPEN with time; a repeat while OPEN is skipped and named", () => {
    const f = tmp();
    expect(recordEscalations(cand, new Date("2026-12-10T12:00:00Z"), f).recorded[0]).toMatchObject({ status: "OPEN", owner: "Nada Kamel" });
    const again = recordEscalations(cand, new Date(), f);
    expect(again.recorded.length).toBe(0);
    expect(again.skipped[0].why).toMatch(/still OPEN/);
    expect(loadEscalations(f).length).toBe(1);
  });
  test("NEGATIVE: missing file ⇒ []; corrupt or wrong shape THROWS (never 'nothing escalated')", () => {
    const f = tmp();
    expect(loadEscalations(f)).toEqual([]);
    fs.writeFileSync(f, "{bad"); expect(() => loadEscalations(f)).toThrow();
    fs.writeFileSync(f, "{}"); expect(() => loadEscalations(f)).toThrow(/not a list/);
    expect(() => recordEscalations(cand, new Date(), f)).toThrow();
  });
});

test.describe("runDoneChecks + batch answer", () => {
  const deps = (o: Partial<DoneDeps> = {}): DoneDeps => ({
    readReadiness: async () => GREEN,
    readSummary: async () => DONE_SUMMARY,
    readWebhooks: async ids => new Map(ids.map(i => [i, { verdict: "registered" }])),
    readDiscussionUsers: async () => [],
    platformOf: a => a.startsWith("s") ? "Shopify" : "WooCommerce",
    safetyOverrideFound: () => false,
    ...o,
  });
  test("POSITIVE: batch answer shapes — array, {results}, keyed object; ids matched case-insensitively", () => {
    const e = DONE_SUMMARY;
    expect(batchEntries([{ advertiserId: "S1", ...e }], ["s1"]).get("s1")).toBeTruthy();
    expect(batchEntries({ results: [{ advertiser_id: "s1", ...e }] }, ["s1"]).get("s1")).toBeTruthy();
    expect(batchEntries({ S1: e }, ["s1"]).get("s1")).toBe(e);
  });
  test("NEGATIVE: an absent / unreadable batch answer is null (UNKNOWN) per id, never 'agrees'", () => {
    expect(batchEntries(null, ["a"]).get("a")).toBeNull();
    expect(batchEntries({ results: [{ advertiserId: "other" }] }, ["a"]).get("a")).toBeNull();
  });
  test("POSITIVE: all green ⇒ DONE; webhooks read only for Shopify; duplicates checked once", async () => {
    const asked: string[][] = [];
    const rows = await runDoneChecks(["s1", "S1", "w1"], deps({ readWebhooks: async ids => { asked.push(ids); return new Map(ids.map(i => [i, { verdict: "registered" }])); } }));
    expect(rows.map(r => `${r.adID}:${r.check.verdict}`)).toEqual(["s1:DONE", "w1:DONE"]);
    expect(asked).toEqual([["s1"]]);
  });
  test("NEGATIVE: throwing reads ⇒ UNKNOWN (never DONE); webhook read throwing ⇒ Shopify UNKNOWN; batch failure ⇒ batch UNKNOWN", async () => {
    const rows = await runDoneChecks(["s1", "w1"], deps({
      readReadiness: async a => { if (a === "w1") throw new Error("x"); return GREEN; },
      readWebhooks: async () => { throw new Error("504"); },
      readBatch: async () => { throw new Error("boom"); },
    }));
    expect(rows.map(r => r.check.verdict)).toEqual(["UNKNOWN", "UNKNOWN"]);
    expect(rows[0].check.unread).toContain("Webhooks");
    expect(rows[1].check.unread).toContain("Readiness tab");
    expect(rows[0].check.batch).toBe("UNKNOWN");
  });
});

// 2026-12-17 (test report): a batch check that was ASKED for and could not be read must say so — never "not run".
// The verdict still comes from the tabs (the pinned rule above); only the wording was wrong.
test("DONE check: an unread batch check is named UNREAD, not 'not run'", () => {
  const d = doneCheck(base({ batch: null }));
  expect(d.why).toMatch(/UNREAD/);
  expect(d.why).not.toMatch(/not run/);
  expect(doneCheck(base()).verdict).toBe("DONE");   // a batch check not asked for at all stays "not run"
});
