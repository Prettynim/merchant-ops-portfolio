/**
 * tests/bugfixing-mcp.spec.ts
 *
 * "Bug Fixing as MCP. These usually test failed and other issues might have. I may need to
 * retrigger or validate the test run." (2026-11-12, ops.) Pinned here:
 *
 *   1. the dataset pulls Bug Fixing · MCP only, retrigger-only, own baseline, the bugfix workbook;
 *   2. the ladder — one fixture per rung, first match wins, UNKNOWN never a verdict;
 *   3. test freshness: a fix AFTER the failing test makes it STALE (re-run), no time is UNKNOWN;
 *   4. JS disabled never reads FIX TEST; MOVE only after a pass newer than the Bug Fixing entry;
 *   5. the workbook carries the worklist (the Test Runner Queue was archived with the Test Runner, 2026-12-02);
 *   6. `stateStay` is `blockedStay`'s rule; the fixer segment is band 5;
 *   7. issue-tracker's Test category is never NEW against a snapshot that did not track it.
 *
 * Rule: OPERATING-RULES.md §7g (MCP Bug Fixing — one action per merchant). Modules:
 * bug-fixing.ts (bugFixAction / testFreshness), mcp-validation.ts (LIVE_DATASETS.bugfixing_mcp,
 * the bugfix workbook), discussion-scraper.ts (stateStay), merchant-fixer.ts (segment),
 * issue-tracker.ts (Test category). Pure logic plus an in-memory workbook build.
 */

import { test, expect } from "@playwright/test";
import * as XLSX from "xlsx";
import { buildOutputExcel, categorize, LIVE_DATASETS, msPrioritiesOf } from "../tools/modules/mcp-validation";
import { bugFixAction, testFreshness, missingStepResolution, type BugFixInput } from "../tools/modules/bug-fixing";
import { stateStay, blockedStay, type StateChange } from "../tools/modules/discussion-scraper";
import { MF_SEG_BAND, SEGMENTS } from "../tools/modules/merchant-fixer";
import { buildIssueSnap, diffIssueSnaps, type IssueSnap } from "../tools/modules/issue-tracker";
import { isTestRunTrigger, type PiRow } from "../tools/modules/product-index";
import { ENRICH_S2_STEP } from "../tools/modules/fix-coverage";

// Baseline input = a merchant whose test RAN and failed, everything else green and read, no fix
// since, entered Bug Fixing one minute after the test. Each rung test overrides one field.
const base: BugFixInput = {
  read: true, discussionRead: true, jsDisabled: "", missing: [], enrichment: "Completed",
  test: { status: "fail", finishedAt: "2026-11-10T10:00:00Z", unavailable: "" },
  lastFixAt: "", lastFixWhat: "", enteredAt: "2026-11-10T10:01:00Z", green: true, notGreen: "",
};
const act = (o: Partial<BugFixInput>) => bugFixAction({ ...base, ...o }).action;

// Dataset shape: only Bug Fixing · MCP is in scope (the Merchant Testing row is dropped) and the
// guardrail band is P5 — guards against the dataset quietly widening or using the default bands.
test("dataset: Bug Fixing · MCP only, retrigger-only, own baseline, bugfix workbook, P5", () => {
  const ds = LIVE_DATASETS.bugfixing_mcp;
  expect(ds.statuses).toEqual(["Bug Fixing"]);
  expect(ds.experience).toBe("MCP");
  expect(ds).toMatchObject({ retriggerOnly: true, workbook: "bugfix", baseline: "own", persist: false });
  expect(ds.daily).toBeFalsy();   // off the dropdown since 2026-12-28 (MCP Only reads MCP Bug Fixing); reachable by key
  expect(LIVE_DATASETS.bugfixing_nonmcp).toMatchObject({ statuses: ["Bug Fixing"], excludeMcp: true, retriggerOnly: true, workbook: "bugfix", baseline: "own", daily: true });
  const r = categorize([
    { AdID: "sample-store.example", Status: "Bug Fixing", Experience: "MCP", CosmosMetadata: "{}" },
    { AdID: "sample-store.example", Status: "Merchant Testing", Experience: "MCP", CosmosMetadata: "{}" },
  ], { sheetName: "Index", sheetNames: ["Index"], reupload: false, population: ds.population, datasetLabel: ds.label,
       retriggerStates: ds.statuses, workbook: "bugfix" });
  expect(r.inScopeAdIds).toEqual(["sample-store.example"]);
  expect(r.retriggerOnly).toMatchObject({ priorities: [5], workbook: "bugfix" });
  expect(msPrioritiesOf(r)).toEqual([5]);
});

// The action ladder in priority order; each line flips one input so the rung above it does not
// fire. Guards against reordering the rungs (e.g. FIX TEST outranking a merchant-side block).
test("ladder: each rung, first match wins", () => {
  expect(act({ read: false })).toBe("UNKNOWN — re-pull");
  expect(act({ merchantSide: { label: "Store gone", determined: true, action: "x" } })).toBe("MOVE to Blocked on Merchant");
  expect(act({ merchantSide: { label: "Non-JSON page", determined: false, action: "x" } })).toBe("MERCHANT-SIDE — confirm first");
  expect(act({ discussionRead: false })).toBe("UNKNOWN — re-pull");
  expect(act({ jsDisabled: "Portal IsJSEnabled = false" })).toBe("SCRIPT EMAIL — JS disabled");
  expect(act({ failedStep: { name: "ProductIngestion", error: "boom" } })).toBe("FIX STEP");
  expect(act({ missing: [{ step: "WebhookRegistration", stepKey: "WebhookRegistration", fire: true, guard: "Yes", why: "" }] })).toBe("RETRIGGER STEP");
  expect(act({ missing: [{ step: "EntryPoint", stepKey: "EntryPoint", fire: false, guard: "No — already triggered", why: "" }] })).toBe("INVESTIGATE STEP — held");
  expect(act({ enrichment: "Failed" })).toBe("RETRIGGER ENRICHMENT");
  expect(act({ enrichment: "InProgress" })).toBe("WAIT — enrichment running");
  expect(act({ test: { status: undefined, finishedAt: "", unavailable: "" } })).toBe("UNKNOWN — re-pull");
  expect(act({ test: { status: "not_run", finishedAt: "", unavailable: "" } })).toBe("RE-RUN TEST");
  expect(act({})).toBe("FIX TEST — real failure");
  expect(act({ green: false, notGreen: "Enrichment Missing" })).toBe("FIX CONFIG — not green");
});

// Freshness is judged against FIXES, not the entry; a missing test time is UNKNOWN and the
// `why` text must say so even when the action still reads FIX TEST.
test("freshness: a fix after the failing test is STALE → re-run; no test time is UNKNOWN, never fresh", () => {
  expect(testFreshness({ test: base.test, lastFixAt: "" })).toBe("FRESH");
  expect(testFreshness({ test: base.test, lastFixAt: "2026-11-11T00:00:00Z" })).toBe("STALE");
  expect(testFreshness({ test: { ...base.test, finishedAt: "" }, lastFixAt: "" })).toBe("UNKNOWN");
  expect(act({ lastFixAt: "2026-11-11T00:00:00Z", lastFixWhat: "onboarding:ProductIngestion (hub ledger)" })).toBe("RE-RUN TEST");
  const unknown = bugFixAction({ ...base, test: { ...base.test, finishedAt: "" } });
  expect(unknown.action).toBe("FIX TEST — real failure");
  expect(unknown.why).toMatch(/UNKNOWN/);
});

// A pass only earns MOVE when newer than the Bug Fixing entry; an older pass means re-run; a
// missing entry time is UNKNOWN in the `why`.
test("pass: MOVE only when the pass is newer than the Bug Fixing entry; not green waits", () => {
  const pass = { status: "pass" as const, finishedAt: "2026-11-11T10:00:00Z", unavailable: "" };
  expect(act({ test: pass })).toBe("MOVE to Merchant Testing");
  expect(act({ test: pass, enteredAt: "2026-11-12T00:00:00Z" })).toBe("RE-RUN TEST");
  expect(act({ test: pass, green: false, notGreen: "BrandVoice not enabled" })).toBe("WAIT — not green");
  expect(bugFixAction({ ...base, test: pass, enteredAt: undefined }).why).toMatch(/UNKNOWN/);
});

// stateStay with the "blocked" predicate must equal blockedStay (one rule, two names); a
// Bug Fixing entry with no exit reads ongoing.
test("stateStay is blockedStay's rule; the fixer can reach Bug Fixing · MCP at band 5", () => {
  const ch: StateChange[] = [
    { from: "Merchant Testing", to: "Blocked on Merchant", via: "manual", reason: "No JS", user: "ops", ts: "2026-11-01T00:00:00Z" },
    { from: "Blocked on Merchant", to: "Merchant Testing", via: "tests_finished_pass", reason: "", user: "tests_finished_notification_processor", ts: "2026-11-02T00:00:00Z" },
  ];
  expect(stateStay(ch, s => /^blocked on/i.test(s), 0)).toEqual(blockedStay(ch, 0));
  const bf: StateChange[] = [{ from: "Merchant Testing", to: "Bug Fixing", via: "tests_finished_fail", reason: "", user: "tests_finished_notification_processor", ts: "2026-11-05T00:00:00Z" }];
  expect(stateStay(bf, s => s === "Bug Fixing", 0)).toMatchObject({ enteredAt: "2026-11-05T00:00:00Z", fromState: "Merchant Testing", ongoing: true });
  expect(MF_SEG_BAND.bug_fixing_mcp).toBe(5);
  expect(SEGMENTS.bug_fixing_mcp.requireExperience).toBe("MCP");
});

// How to resolve a missing step (2026-12-09) — keyed on the guardrail's CODE, so it can never
// promise a write the gate refuses; a DISCARDED trigger says reset, never "retrigger again".
test("missingStepResolution: one sentence per guardrail code", () => {
  const m = (code: string, o: Partial<Parameters<typeof missingStepResolution>[0]> = {}) => missingStepResolution({
    step: "Product Ingestion", stepKey: "productIngestion", code, guardWhy: "why", lastTriggered: "2026-12-01T10:00:00Z",
    triggerCount: 0, triggerSource: "", discardedNote: "", ...o });
  expect(m("never_triggered")).toMatch(/^RETRIGGER productIngestion — Merchant Fixer/);
  expect(m("never_triggered_unverified")).toMatch(/check the Discussion/);
  expect(m("already_triggered", { triggerCount: 2, triggerSource: "discussion (manual)" })).toMatch(/^INVESTIGATE — tried 2× \(last 2026-12-01 10:00, discussion \(manual\)\)/);
  expect(m("already_triggered", { discardedNote: "skipped: already_triggered" })).toMatch(/^RESET, don't retrigger/);
  expect(m("upstream_missing")).toBe("FIX UPSTREAM FIRST — why");
  expect(m("not_retriggerable")).toMatch(/^NO RETRIGGER KEY/);
  expect(m("history_unknown")).toMatch(/^RE-PULL/);
  expect(m("out_of_priority")).toMatch(/^TICK P5/);
  expect(m("enrichment_running")).toMatch(/^WAIT/);
  expect(m("something_new")).toMatch(/^REVIEW/);
});

// End-to-end workbook: Summary then Bug Fixing Worklist; unread = no PiRow ⇒ UNKNOWN action.
// Also checks the Waitlisted workbook did not inherit the worklist.
test("workbook: Summary + Bug Fixing Worklist; no Test Runner Queue since the Test Runner was archived", async () => {
  const ds = LIVE_DATASETS.bugfixing_mcp;
  const r = categorize([
    { AdID: "sample-store.example", Status: "Bug Fixing", Experience: "MCP", CosmosMetadata: "{}", EnrichmentStage2Status: "Completed", IsBrandVoiceEnabled: "true", IsClientConfigEnabled: "true", Platform: "Shopify" },
    { AdID: "sample-store.example", Status: "Bug Fixing", Experience: "MCP", CosmosMetadata: "{}", EnrichmentStage2Status: "Completed", IsBrandVoiceEnabled: "true", IsClientConfigEnabled: "true", Platform: "Shopify" },
    { AdID: "sample-store.example", Status: "Bug Fixing", Experience: "MCP", CosmosMetadata: "{}", EnrichmentStage2Status: "Completed", Platform: "Shopify" },
  ], { sheetName: "Index", sheetNames: ["Index"], reupload: false, population: ds.population, datasetLabel: ds.label,
       retriggerStates: ds.statuses, workbook: "bugfix" });
  const p = (o: Partial<PiRow> & { adID: string }): PiRow => ({ verdict: "pass", statusLabel: "", errorDetails: "", failedSteps: [], missingRequired: [],
    manualTriggers: [], discussionRead: true, readinessEnrichmentStatus: "Completed", ...o } as PiRow);
  const buf = await buildOutputExcel(r, [
    p({ adID: "sample-store.example", testStatus: "fail", testFinishedAt: "2026-11-10T10:00:00Z" }),
    p({ adID: "sample-store.example", testStatus: "not_run" }),
  ]);
  const wb = XLSX.read(buf, { type: "buffer" });
  expect(wb.SheetNames.slice(0, 2)).toEqual(["Summary", "Bug Fixing Worklist"]);
  expect(wb.SheetNames).not.toContain("Test Runner Queue");
  const wl = XLSX.utils.sheet_to_json<Record<string, string>>(wb.Sheets["Bug Fixing Worklist"], { defval: "" });
  expect(Object.fromEntries(wl.map(x => [x.adID, x.Action]))).toEqual({
    "sample-store.example": "FIX TEST — real failure", "sample-store.example": "RE-RUN TEST", "sample-store.example": "UNKNOWN — re-pull",
  });
  // 2026-12-09: onboarding, Discussion and readiness detail ride on every row; an unread
  // merchant says UNKNOWN in words, never a blank verdict.
  const fix = wl.find(x => x.adID === "sample-store.example")!;
  expect(fix["Readiness — EnrichmentStage2"]).toBe("Completed");
  expect(fix["Readiness — BrandVoice"]).toBe("Enabled");
  expect(fix["Readiness — IsJSEnabled"]).toMatch(/UNKNOWN/);
  expect(fix["Failed Steps (verified, verbatim error)"]).toBe("none");
  expect(wl.find(x => x.adID === "sample-store.example")!["Onboarding Status (portal)"]).toBe("UNKNOWN — not indexed");
  // The Waitlisted workbook is unchanged — no worklist there.
  const w = LIVE_DATASETS.waitlisted_retrigger;
  const rw = categorize([{ AdID: "sample-store.example", Status: "Waitlisted", Experience: "MCP", CosmosMetadata: "{}" }],
    { sheetName: "Index", sheetNames: ["Index"], reupload: false, population: w.population, datasetLabel: w.label, retriggerStates: w.statuses });
  const wbw = XLSX.read(await buildOutputExcel(rw, []), { type: "buffer" });
  expect(wbw.SheetNames).not.toContain("Bug Fixing Worklist");
});

// 2026-12-12 (ops review of the retest list): the portal logs "Validation tests triggered manually"
// a second AFTER the run's own "Tests finished", so read as a fix it turned every failing test into
// RE-RUN. And Enrichment Stage 2 NotStarted below Live is by design (enrichS2Route), never FIX STEP.
test("retest: a validation-test trigger is not a fix; Stage 2 NotStarted below Live is not FIX STEP", async () => {
  expect(isTestRunTrigger({ step: "", text: "Validation tests triggered manually" })).toBe(true);
  expect(isTestRunTrigger({ step: "productIngestion", text: "ProductIngestion triggered manually" })).toBe(false);
  expect(isTestRunTrigger({ step: "", text: "Something triggered manually" })).toBe(false);
  const ds = LIVE_DATASETS.bugfixing_mcp;
  const green = { Status: "Bug Fixing", Experience: "MCP", CosmosMetadata: "{}", EnrichmentStage2Status: "Completed", IsBrandVoiceEnabled: "true", IsClientConfigEnabled: "true", Platform: "Shopify" };
  const ids = ["val", "fix", "s2wait", "s2failed"].map(x => `${x}.myshopify.com`);
  const r = categorize(ids.map(AdID => ({ AdID, ...green })),
    { sheetName: "Index", sheetNames: ["Index"], reupload: false, population: ds.population, datasetLabel: ds.label,
      retriggerStates: ds.statuses, workbook: "bugfix" });
  const fail = { testStatus: "fail" as const, testFinishedAt: "2026-12-09T20:16:29Z" };
  const p = (o: Partial<PiRow> & { adID: string }): PiRow => ({ verdict: "pass", statusLabel: "", errorDetails: "", failedSteps: [], missingRequired: [],
    manualTriggers: [], discussionRead: true, readinessEnrichmentStatus: "Completed", ...fail, ...o } as PiRow);
  const s2 = (status: string) => [{ stepName: ENRICH_S2_STEP, errorMessage: `Enrichment Stage 2 status: ${status}` }] as unknown as PiRow["failedSteps"];
  const buf = await buildOutputExcel(r, [
    p({ adID: ids[0], manualTriggers: [{ at: "2026-12-09T20:16:30Z", user: "u", step: "", text: "Validation tests triggered manually" }] }),
    p({ adID: ids[1], manualTriggers: [{ at: "2026-12-09T20:30:00Z", user: "u", step: "productIngestion", text: "ProductIngestion triggered manually" }] }),
    p({ adID: ids[2], failedSteps: s2("NotStarted") }),
    p({ adID: ids[3], failedSteps: s2("Failed") }),
  ]);
  const wl = XLSX.utils.sheet_to_json<Record<string, string>>(XLSX.read(buf, { type: "buffer" }).Sheets["Bug Fixing Worklist"], { defval: "" });
  const act = Object.fromEntries(wl.map(x => [x.adID, x.Action]));
  expect(act[ids[0]]).toBe("FIX TEST — real failure");   // was RE-RUN TEST: the "fix" was the test itself
  expect(act[ids[1]]).toBe("RE-RUN TEST");                // a real fix after the test still makes it stale
  expect(act[ids[2]]).not.toBe("FIX STEP");               // by design below Live
  expect(act[ids[3]]).toBe("FIX STEP");                   // Failed is never expected
});

// "b" is passed in the JS-disabled set, so its failed test is not an issue. An old snapshot
// with no `cats` (did not track Test) is no baseline — the diff must not invent NEW rows.
test("issue-tracker: a failed test is tracked, JS-disabled is not, and an older snapshot never makes it NEW", () => {
  const pr = (adID: string, o: Partial<PiRow> = {}): PiRow => ({ adID, verdict: "pass", statusLabel: "", errorDetails: "", missingRequired: [], ...o } as PiRow);
  const cur = buildIssueSnap("ds", "", { a: "Bug Fixing", b: "Bug Fixing" }, ["a", "b"],
    [pr("a", { testStatus: "fail" }), pr("b", { testStatus: "fail" })], "2026-11-12T00:00:00.000Z", new Set(["b"]));
  expect(cur.issues).toEqual({ a: ["Test|failed"] });
  const old: IssueSnap = { ts: "2026-11-11T00:00:00.000Z", dataset: "ds", population: "", pulled: { a: "Bug Fixing" }, read: ["a"], unread: [], issues: {} };
  expect(diffIssueSnaps(old, cur, []).rows).toEqual([]);
  expect(diffIssueSnaps({ ...old, cats: cur.cats }, cur, []).rows.map(r => r.outcome)).toEqual(["NEW"]);
});
