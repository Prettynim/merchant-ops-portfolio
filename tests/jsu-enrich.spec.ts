/**
 * tests/jsu-enrich.spec.ts — JS Unknown + storefront UP (2026-12-29, ops): "If discussion does not have any data regarding
 * enrichment trigger then we need to retrigger if it has Not Live in discussion then skip enrichment" · "JS unknown case need
 * to be report to Nada Kamel" · the onboarding line printed "Enrichment Stage 2 status FAILED: … NotStarted".
 */
import { test, expect } from "@playwright/test";
import { jsuEnrichDecision, onboardingMessageOf, isEnrichS2StatusRow, MANUAL_KEY, MANUAL_LEDGER, MANUAL_STEP_ACTIONS } from "../tools/modules/fix-manual-rules";
import { escalationCandidates, ESCALATION_OWNERS } from "../tools/modules/fix-verify";
import { splitByCache } from "../tools/modules/probe-reuse";
import type { PiRow } from "../tools/modules/product-index";

const pi = (o: Partial<PiRow> = {}): PiRow => ({ adID: "sample-store.example", readinessEnrichmentStatus: "NotStarted", manualTriggers: [], enrichSkips: [],
  failedSteps: [{ stepName: "Enrichment Stage 2 status", errorMessage: "Enrichment Stage 2 status: NotStarted", status: "Failed" }], statusLabel: "OK", ...o } as unknown as PiRow);

test("Discussion decides: no trigger ⇒ send · not_live skip ⇒ no send · triggered ⇒ read result · unread ⇒ UNKNOWN", () => {
  expect(jsuEnrichDecision(pi()).kind).toBe("send");
  expect(jsuEnrichDecision(pi({ enrichSkips: [{ reason: "not_live", ts: "2026-12-05T19:05:36Z", text: "x" }] } as any))).toMatchObject({ kind: "not_live", why: expect.stringMatching(/skipped \(not_live\)" on 2026-12-05 — no Enrichment send/) });
  expect(jsuEnrichDecision(pi({ manualTriggers: [{ step: "Enrichment", at: "2026-12-20T00:00:00Z" }] } as any)).kind).toBe("triggered");
  expect(jsuEnrichDecision(pi({ manualTriggers: undefined } as any)).kind).toBe("unread");
  // Only NotStarted / Missing: Completed, running and Failed have their own rules.
  for (const s of ["Completed", "Queued", "In Progress", "Failed", ""]) expect(jsuEnrichDecision(pi({ readinessEnrichmentStatus: s } as any)).kind).toBe("none");
  expect(jsuEnrichDecision(pi({ readinessEnrichmentStatus: "Missing" } as any)).kind).toBe("send");
});

test("the card sends Enrichment on the shared Enrichment ledger, as a step action", () => {
  expect(MANUAL_KEY.jsu_enrich).toBe("Enrichment");
  expect(MANUAL_LEDGER.jsu_enrich).toBe("onboarding:Enrichment");
  expect(MANUAL_STEP_ACTIONS).toContain("jsu_enrich");
});

test("Enrichment Stage 2 NotStarted is a status, not FAILED, on the onboarding line", () => {
  expect(isEnrichS2StatusRow({ stepName: "Enrichment Stage 2 status", errorMessage: "Enrichment Stage 2 status: NotStarted" })).toBe(true);
  expect(isEnrichS2StatusRow({ stepName: "Enrichment Stage 2 status", errorMessage: "Stage failed: timeout" })).toBe(false);
  const m = onboardingMessageOf(pi());
  expect(m).toContain("Enrichment Stage 2: NotStarted (a status, not an error)");
  expect(m).not.toMatch(/FAILED/);
});

test("JS Unknown goes to Nada Kamel as an escalation candidate", () => {
  const c = escalationCandidates({ walk: [], jsUnknown: [{ adID: "sample-store.example", platform: "Shopify", why: "IsJSEnabled blank · storefront UP" }] } as any);
  expect(c).toEqual([expect.objectContaining({ kind: "js_unknown", step: "IsJSEnabled", owner: ESCALATION_OWNERS.jsUnknown })]);
  expect(ESCALATION_OWNERS.jsUnknown).toBe(process.env.ESCALATE_JS_UNKNOWN ?? "Nada Kamel");
});

test("a reused store result with no reason of its own has no dangling ' — )'", () => {
  const now = new Date("2026-12-29T20:00:00Z");
  const cache = { "sample-store.example": { adID: "sample-store.example", url: "https://example.invalid", verdict: "ACCESSIBLE", reason: "", probedAt: "2026-12-29T10:00:00Z" } } as any;
  const { reused } = splitByCache([{ adID: "sample-store.example", url: "https://example.invalid" }] as any, cache, 7, now);
  expect(reused.get("sample-store.example")!.reason).toBe("Reused — checked 2026-12-29 (within 7 d, not opened again)");
});

// Safety cleared, not moving (2026-12-29, ops): "review specifically if any step is missing and why stay there other than
// missing enrichment or with enrichment missing reason code".
import { safetyClearedReview } from "../tools/modules/fix-manual-rules";
const step = (stepName: string, status = "Success") => ({ stepName, status, success: status === "Success" });
test("safety cleared review: Stage 2 status is not the failed step; Enrichment carries its reason code", () => {
  const r = pi({ readinessEnrichmentStatus: "NotStarted", enrichSkips: [{ reason: "not_live", ts: "2026-12-05T19:05:36Z", text: "x" }] } as any);
  const v = safetyClearedReview(r);
  expect(v.failed).toBe("");
  expect(v.enrichment).toBe("Enrichment NotStarted · reason code not_live (2026-12-05)");
  expect(safetyClearedReview(pi({ manualTriggers: [], enrichSkips: undefined } as any)).enrichment).toMatch(/reason code UNKNOWN \(Discussion not read\)/);
  expect(safetyClearedReview(undefined).stays).toBe("not indexed — UNKNOWN");
});
test("safety cleared review: a real failed step wins; an unread step table is UNKNOWN, never 'none'", () => {
  const r = pi({ failedSteps: [{ stepName: "Enrichment Stage 2 status", errorMessage: "Enrichment Stage 2 status: NotStarted" }, { stepName: "Product Ingestion", errorMessage: "boom" }] } as any);
  expect(safetyClearedReview(r).stays).toBe("stays on a failed step — Product Ingestion");
  const u = safetyClearedReview(pi({ failedSteps: [], allSteps: undefined } as any));
  expect(u.stays).toBe("UNKNOWN — the step table was not read");
  expect(u.missing).toMatch(/^UNKNOWN/);
});

// Step Matrix sheet (2026-12-29, ops): no Blocked on Merchant / Safety; the pull's extra scope (Waitlisted) is listed.
import { stepMatrixSheetMerchants } from "../tools/modules/mcp-validation";
import { CONNECTION_LOST_RE } from "../tools/modules/cdp-resilient";
test("Step Matrix sheet: Blocked states out, Waitlisted in when the pull works it", () => {
  const st: Record<string, string> = { a: "Processing", b: "Blocked on Merchant", c: "Blocked on Safety", d: "Waitlisted", e: "Waitlisted", f: "Shipped" };
  const rows = Object.keys(st).map(adID => ({ adID } as unknown as PiRow));
  const got = stepMatrixSheetMerchants(rows, a => st[a], new Set(["d", "b"])).map(r => r.adID);
  expect(got).toEqual(["a", "d", "f"]);   // e: Waitlisted but not in this pull's scope
});
test("HUB_CHROME=v2's lost-tab words are a lost connection (reconnect + ask again)", () => {
  for (const m of ["onboarding: the Chrome tab closed (socket gone)", "timed out after 20 s (the hub's Chrome tab was reset)"]) expect(CONNECTION_LOST_RE.test(m), m).toBe(true);
  expect(CONNECTION_LOST_RE.test("HTTP 500")).toBe(false);
});

import { isBlankJsFlag } from "../tools/modules/fix-manual-rules";
test("a blank JS flag in any spelling is JS Unknown; true / false are not", () => {
  for (const v of ["", "(blank)", "blank", "Unknown", " ( blank ) ", undefined]) expect(isBlankJsFlag(v), String(v)).toBe(true);
  for (const v of ["true", "false", "True"]) expect(isBlankJsFlag(v), v).toBe(false);
});
test("board: a Blocked on Merchant JS Unknown merchant already on the storefront-UP card is shown once", async () => {
  const { boardFrom } = await import("../tools/public/app/board.mjs" as string);
  const q = { loaded: true, notices: [
    { adID: "sample-store.example", card: "bom_js_unknown", text: "IsJSEnabled (blank) · …" },
    { adID: "sample-store.example", card: "jsu_escalate", text: "Blocked on Merchant · IsJSEnabled blank · storefront UP" },
  ], walk: [], manual: [], move: [], preOnboarding: [], readyForMerchant: [], retest: [] };
  const b = boardFrom(q);
  const ids = [...b.review, ...b.person].map((c: any) => c.id ?? c.kind ?? c.title);
  expect(JSON.stringify(ids)).not.toMatch(/bom_js_unknown/);
  expect(JSON.stringify(ids)).toMatch(/jsu_escalate/);
});

// FIX TEST (2026-12-29, ops): "what steps is missing in these lists, or everything green but test failed".
import { fixTestDetail } from "../tools/modules/fix-manual-rules";
test("FIX TEST detail: a failed step is named; nothing read is UNKNOWN", () => {
  expect(fixTestDetail(undefined)).toBe("steps UNKNOWN (not indexed)");
  const r = pi({ readinessEnrichmentStatus: "Completed", failedSteps: [{ stepName: "Product Ingestion", errorMessage: "boom" }] } as any);
  expect(fixTestDetail(r)).toMatch(/^failed: Product Ingestion FAILED: boom · missing \(not Enrichment\): /);
});

// ATS-cleared Processing, only Enrichment left, skipped not_live ⇒ the skip-live card (2026-12-29, ops).
import { atsSkipLiveDue, skipLiveDue } from "../tools/modules/fix-manual-rules";
test("ATS-cleared Processing with only Enrichment (not_live) left is due a skip-live send; anything else is not", () => {
  const base = { readinessEnrichmentStatus: "NotStarted", enrichSkips: [{ reason: "not_live", ts: "2026-12-05T00:00:00Z", text: "x" }],
    safetyClearance: [{ at: "2026-08-25", user: "alkalomo", verdict: "FALSE_POSITIVE_CONFIRMED", falsePositive: true }] };
  const steps = (missing = false) => ({ allSteps: ["Product Ingestion", "Collection Ingestion"].map(n => ({ stepName: n, status: "Success", success: true })) , ...(missing ? {} : {}) });
  const r = pi({ ...base, ...steps() } as any);
  const { EXPECTED_STEPS } = require("../tools/modules/product-index");
  const all = new Set<string>(EXPECTED_STEPS.map((e: { label: string }) => e.label));   // every other step read as fleet-wide ⇒ nothing else missing
  const due = atsSkipLiveDue(r, "Processing", all);
  expect(due?.why).toMatch(/ATS-cleared Processing merchant with nothing else missing — retrigger Enrichment with/);
  expect(skipLiveDue(r, "Processing", all)).toEqual(due);
  expect(atsSkipLiveDue(r, "Processing")).toBeNull();                                                               // other steps missing
  expect(atsSkipLiveDue(pi({ ...base, safetyClearance: [] } as any), "Processing")).toBeNull();                       // not ATS-cleared
  expect(atsSkipLiveDue(r, "Merchant Testing")).toBeNull();                                                          // Processing only
  expect(atsSkipLiveDue(pi({ ...base, enrichSkips: [{ reason: "already_triggered", ts: "", text: "" }] } as any), "Processing")).toBeNull();
  expect(atsSkipLiveDue(pi({ ...base, failedSteps: [{ stepName: "Product Ingestion", errorMessage: "boom" }] } as any), "Processing")).toBeNull();
});

import { lastSkipLiveCountedTrigger } from "../tools/modules/fix-manual-rules";
test("skip-live once-rule: a hand trigger skipped as not_live is not counted; the hub's own send always is", () => {
  const r = pi({ enrichSkips: [{ reason: "not_live", ts: "2026-12-04T23:59:26Z", text: "" }],
    manualTriggers: [{ step: "Enrichment", at: "2026-12-04T23:59:26Z" }, { step: "Enrichment", at: "2026-11-01T00:00:00Z" }] } as any);
  expect(lastSkipLiveCountedTrigger(r, [])).toBe("2026-11-01T00:00:00Z");                 // the Dec 4 one was discarded
  expect(lastSkipLiveCountedTrigger(r, ["2026-12-05T00:00:00Z"])).toBe("2026-12-05T00:00:00Z");
  expect(lastSkipLiveCountedTrigger(pi({ manualTriggers: [], enrichSkips: [] } as any), [])).toBe("");
});

// 2026-12-29 (ops): a send that failed today stays off the action lists until tomorrow.
import { failedTodayKeys } from "../tools/modules/fix-history";
test("failed today: failed / refused / throttled / unread and a FAILED re-check are held; sent and cleared are not", () => {
  const run = { rows: [
    { adID: "A.myshopify.com", key: "ClientConfig", outcome: "refused", why: "guardrail" },
    { adID: "b", key: "ProductIngestion", outcome: "failed", why: "HTTP 500" },
    { adID: "c", key: "MilvusProductIndex", outcome: "throttled", why: "cap" },
    { adID: "d", key: "Enrichment", outcome: "unread", why: "no answer" },
    { adID: "e", key: "MetadataUpdate", outcome: "sent", verify: { verdict: "failed_now" } },
    { adID: "f", key: "MetadataUpdate", outcome: "sent", verify: { verdict: "cleared" } },
    { adID: "g", key: "MetadataUpdate", outcome: "sent" },
  ] };
  const moves = [{ target: "Store Unavailable", rows: [{ adID: "h", outcome: "sent", verify: { verdict: "not_moved" } }, { adID: "i", outcome: "sent", verify: { verdict: "moved" } }] }];
  const k = failedTodayKeys([run, null], moves);
  expect([...k.keys()].sort()).toEqual(["sample-store.example|ClientConfig", "b|ProductIngestion", "c|MilvusProductIndex", "d|Enrichment", "e|MetadataUpdate", "h|move:Store Unavailable"]);
  expect(failedTodayKeys([], []).size).toBe(0);
});

// 2026-12-29 (live): 12 ATS-cleared Processing skip-live sends refused "Enrichment does not run until the merchant is Live";
// 8 Shipped Client Config sends refused "out_of_scope". The card and the send must answer the same.
import { stepRetriggerDecision as srd2 } from "../tools/modules/retrigger-policy";
import { matrixCardStateRefusal } from "../tools/modules/fix-manual-rules";
test("skip-live send: the not-Live rule is lifted; without the box it still holds", () => {
  const base = { stepKey: "Enrichment", kind: "missing", state: "Processing", priorities: [1, 2, 3], cardRule: true, enrichSkipReason: "not_live",
    enrichment: { verdict: "Missing", status: "NotStarted", at: "" },
    history: { last: "2026-12-04T00:00:00Z", count: 1, source: "discussion (manual)", discussionRead: true } } as any;
  expect(srd2(base).code).toBe("enrichment_by_design");
  expect(srd2({ ...base, skipLive: true }).code).not.toBe("enrichment_by_design");
  expect(srd2({ ...base, skipLive: true, enrichment: { verdict: "Completed", status: "Completed", at: "" } }).code).toBe("enrichment_completed");
});
test("Client Config card state rule = its send's: Shipped / Flighting / Bug Fixing yes, Waitlisted / Blocked no", () => {
  for (const s of ["Shipped", "Flighting", "Bug Fixing", "Processing", "Merchant Testing"]) expect(matrixCardStateRefusal("matrix_client_config", s)).toBe("");
  expect(matrixCardStateRefusal("matrix_client_config", "Waitlisted")).toMatch(/^not_in_state/);
  expect(matrixCardStateRefusal("matrix_client_config", "Blocked on Merchant")).toMatch(/^out_of_scope/);
  expect(matrixCardStateRefusal("matrix_metadata", "Shipped")).toMatch(/^out_of_scope/);
});

// 2026-12-30 (ops, ijfi1v-wy): ATS-cleared Processing, nothing else missing, Readiness not read and no skip ⇒ the skip-live card too.
test("ATS-cleared Processing: an Enrichment that never ran (no skip, Readiness unread) is due; running / Completed / unread Discussion are not", () => {
  const { EXPECTED_STEPS } = require("../tools/modules/product-index");
  const all = new Set<string>(EXPECTED_STEPS.map((e: { label: string }) => e.label));
  const base = { readinessEnrichmentStatus: "", enrichSkips: [], failedSteps: [],
    allSteps: [{ stepName: "Product Ingestion", status: "Success", success: true }],
    safetyClearance: [{ at: "2026-12-01", user: "safety_judgment_processor", verdict: "FALSE_POSITIVE_CONFIRMED", falsePositive: true }] };
  expect(atsSkipLiveDue(pi(base as any), "Processing", all)?.exact).toMatch(/^Enrichment not read on Readiness .* no Enrichment skip in the Discussion$/);
  expect(atsSkipLiveDue(pi({ ...base, enrichSkips: undefined } as any), "Processing", all)).toBeNull();
  expect(atsSkipLiveDue(pi({ ...base, readinessEnrichmentStatus: "Queued" } as any), "Processing", all)).toBeNull();
  expect(atsSkipLiveDue(pi({ ...base, enrichmentStage2Status: "Completed" } as any), "Processing", all)).toBeNull();
  expect(atsSkipLiveDue(pi({ ...base, enrichSkips: [{ reason: "woocommerce_zero_publish", ts: "", text: "" }] } as any), "Processing", all)).toBeNull();
});
