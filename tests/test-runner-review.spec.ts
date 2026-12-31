/**
 * tests/test-runner-review.spec.ts
 *
 * The Test Runner revisit (2026-11-12, ops: "it was built long ago — find every issue").
 * Pinned here, one test per defect fixed or rule added:
 *
 *   1. gui-reporter parsed every Sanity result as site "Sanity", tc "TC?" — one hub row total;
 *   2. the spec follows the TCs (S* → sanity, TC* → shopping) — ticking S1 with the Shopping
 *      toggle used to grep the wrong file and run nothing;
 *   3. portal vs ours / change vs last run never read UNKNOWN or NOT RUN as a verdict;
 *   4. the classifier's new rungs: TC6 is the API's verdict, agent network failures and CSP
 *      blocks outrank DOM text, a Screenshot API "live" disputes a local "absent",
 *      relevance / card quality are not "empty catalogue", JS disabled is not testable.
 */

// Pins: OPERATING-RULES.md §7h (Test Runner — the second, independent test verdict, behind
// Testing Tools). Modules: tools/gui-reporter.js (Playwright reporter emitting PW_EVENT lines for
// the hub's 'tr' namespace), tools/modules/test-runner.ts (specsFor, portalAgreement, runChange),
// tools/modules/tr-diagnose.ts (classifyTestFailure, jsDisabledDiagnosis, GATE_TEXT_CLAIM_RE) and
// tests/helpers.ts (reportFailure). Pure logic; the reporter is driven with hand-built test/result
// objects shaped like Playwright's.
import { test, expect } from "@playwright/test";
import { classifyTestFailure, jsDisabledDiagnosis, GATE_TEXT_CLAIM_RE, WidgetProbe, AgentNetSummary } from "../tools/modules/tr-diagnose";
import { specsFor, portalAgreement, runChange } from "../tools/modules/test-runner";
import { reportFailure } from "./helpers";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const GuiReporter = require("../tools/gui-reporter.js");

// Fixture: a widget probe of a HEALTHY page (agent host, script, chat log, suggestions, cards).
// Tests zero out the parts they want missing.
const probe = (over: Partial<WidgetProbe> = {}): WidgetProbe => ({
  hostEls: 1, hostButtons: 1, visibleLaunchers: 1, agentScripts: ["https://example.invalid"],
  scriptTotal: 12, chatLogs: 1, chatIframes: 0, suggestions: 3, productCards: 3,
  shopifyGlobal: true, readyState: "complete", ...over,
});
// Fixture: agent network summary with no errors/failures unless overridden.
const net = (over: Partial<AgentNetSummary> = {}): AgentNetSummary => ({ requests: 4, errors: [], failed: [], slowestMs: 300, ...over });

// Scenario: title parsing for both suites and the metric annotation reader.
// Guards: every sanity result collapsing into one hub row (site 'Sanity', tc 'TC?').
test("reporter: sanity titles parse to the merchant and the S-case, shopping titles unchanged", () => {
  const r = new GuiReporter();
  expect(r._parse({ parent: { title: "[Sanity] sample-store.example" }, title: "S3: Suggestions respond" }))
    .toEqual({ site: "sample-store.example", tc: "S3" });
  expect(r._parse({ parent: { title: "[sample-store.example] AI Agent Shopping" }, title: "TC2: Left Suggestion" }))
    .toEqual({ site: "sample-store.example", tc: "TC2" });
  expect(r._metrics({ annotations: [{ type: "metric", description: "chatOpenMs=1840" }, { type: "skip" }] }, {}))
    .toEqual({ chatOpenMs: "1840" });
});

// Scenario: a 2-test serial group where S2 fails and S1 is skipped behind it, then both re-run.
// Guards: progress counting attempts instead of DISTINCT tests (a live run read 22/12), a
// retry-pending skip being final, and ANSI colour codes leaking into error text. An intentional
// test.skip (has a 'skip' annotation) is final on the first attempt.
test("reporter: a serial group's re-run never pushes progress past the test count", () => {
  const r = new GuiReporter();
  const out: Array<Record<string, unknown>> = [];
  r._emit = (d: Record<string, unknown>) => out.push(d);
  r.onBegin({}, { allTests: () => [1, 2] });
  const t = (id: string, title: string, annotations: Array<{ type: string }> = []) =>
    ({ id, title, retries: 1, annotations, parent: { title: "[Sanity] sample-store.example" } });
  const end = (test: unknown, status: string, retry: number) =>
    r.onTestEnd(test, { status, retry, duration: 1, attachments: [], errors: [{ message: "x" }] });
  const s1 = t("1", "S1: open"), s2 = t("2", "S2: count");
  end(s2, "failed", 0);            // fails → the whole group re-runs
  end(s1, "skipped", 0);           // skipped behind it, no annotation → not final
  expect(out.at(-1)).toMatchObject({ kind: "skip", willRetry: true, done: 0 });
  end(s1, "passed", 1);
  r.onTestEnd(s2, { status: "failed", retry: 1, duration: 1, attachments: [], errors: [{ message: "\u001b[31mTest timeout of 120000ms exceeded.\u001b[39m" }] });
  expect(out.at(-1)).toMatchObject({ done: 2, total: 2, error: "Test timeout of 120000ms exceeded." });
  // An intentional test.skip() (gate) carries the annotation and is final on attempt 1.
  const r2 = new GuiReporter(); const o2: Array<Record<string, unknown>> = [];
  r2._emit = (d: Record<string, unknown>) => o2.push(d);
  r2.onBegin({}, { allTests: () => [1] });
  r2.onTestEnd(t("9", "S1: open", [{ type: "skip" }]), { status: "skipped", retry: 0, duration: 1, attachments: [] });
  expect(o2.at(-1)).toMatchObject({ willRetry: false, done: 1 });
});

// Scenario: a plain TestInfoError object (not an Error instance). Guards: '[object Object]' in
// the attached report, which starved the classifier.
test("reportFailure reads a plain TestInfoError's message, never '[object Object]'", async () => {
  const attached: string[] = [];
  const info = { attach: async (_n: string, o: { body?: Buffer }) => { if (o.body) attached.push(o.body.toString()); } };
  const d = await reportFailure(null, { name: "a", url: "https://example.invalid" } as never, "S2", info as never,
    { message: "Error: Expected at least 3 initial suggestions", stack: "…" });
  expect(d?.error).toBe("Error: Expected at least 3 initial suggestions");
  expect(attached.join()).not.toContain("[object Object]");
});

// Scenario: which spec files a run greps. Guards: S* cases with the Shopping toggle grepping
// the wrong file ('No tests found').
test("the spec follows the TCs; the Suite toggle only decides when none is ticked", () => {
  expect(specsFor(["S1", "S2"], "shopping")).toEqual(["tests/sanity.spec.ts"]);
  expect(specsFor(["TC1"], "sanity")).toEqual(["tests/shopping-agent.spec.ts"]);
  expect(specsFor(["TC1", "S1"], "shopping")).toEqual(["tests/shopping-agent.spec.ts", "tests/sanity.spec.ts"]);
  expect(specsFor([], "sanity")).toEqual(["tests/sanity.spec.ts"]);
});

// Scenario: Portal vs Ours and Change vs Last Run cells. Guards §0: blank portal TestsPassed
// reading as a verdict, and our NOT RUN 'agreeing' with anything.
test("portal vs ours: blank TestsPassed is UNKNOWN, NOT RUN agrees with nothing", () => {
  expect(portalAgreement("true", "PASSED")).toMatch(/^AGREE/);
  expect(portalAgreement("false", "PASSED")).toMatch(/^DISAGREE — portal FAIL, we PASS/);
  expect(portalAgreement("", "FAILED")).toMatch(/^UNKNOWN/);
  expect(portalAgreement("false", "NOT RUN")).toMatch(/not run/);
  expect(runChange(undefined, "PASSED")).toMatch(/^NEW/);
  expect(runChange("FAILED", "PASSED")).toMatch(/^FIXED/);
  expect(runChange("PASSED", "FAILED")).toMatch(/^REGRESSED/);
});

// Scenario: TC6 failures are classified from the Screenshot API's own message (chatFound false =>
// mobile_widget; a timeout => unknown), never from the desktop page probe.
test("TC6 is judged on the Screenshot API's answer, never on the desktop page", () => {
  expect(classifyTestFailure({ tc: "TC6", error: "Mobile widget not detected: chatFound false", widget: probe() }).category).toBe("mobile_widget");
  expect(classifyTestFailure({ tc: "TC6", error: "Mobile widget not detected: timeout after 120000ms", widget: probe() }).category).toBe("unknown");
});

// Scenario: agent API 5xx and CSP-blocked agent script outrank DOM symptoms; a clean network
// changes nothing. Guards: blaming suggestions/locators for an agent-side failure.
test("agent network evidence outranks DOM text; a CSP refusal is the merchant's", () => {
  const v = classifyTestFailure({ error: "Missing Suggestion: none", widget: probe({ suggestions: 0 }), net: net({ errors: ["503 https://example.invalid"] }) });
  expect(v.category).toBe("agent_api_error");
  const c = classifyTestFailure({ error: "Timeout", widget: probe({ hostEls: 0, agentScripts: [] }), net: net({ failed: ["net::ERR_BLOCKED_BY_CSP https://example.invalid"] }) });
  expect(c).toMatchObject({ category: "agent_blocked_csp", actionable: "merchant" });
  // A clean network changes nothing.
  expect(classifyTestFailure({ error: "Timeout 10000ms exceeded.", widget: probe(), live: true, net: net() }).category).toBe("test_locator");
});

// Scenario: local probe says absent, Screenshot API says live => 'disputed'. Guards: either source
// silently winning; JS disabled still makes it the merchant's.
test("a Screenshot API 'live' disputes a local 'widget absent' — neither source wins", () => {
  const absent = probe({ hostEls: 0, agentScripts: [] });
  expect(classifyTestFailure({ error: "x", widget: absent, apiSecondOpinion: "live" }).category).toBe("disputed");
  expect(classifyTestFailure({ error: "x", widget: absent, apiSecondOpinion: "absent" }).category).toBe("widget_absent");
  expect(classifyTestFailure({ error: "x", widget: absent, apiSecondOpinion: "unknown" }).category).toBe("widget_absent");
  // JS disabled stays the merchant's even when the API saw something.
  expect(classifyTestFailure({ error: "x", widget: absent, apiSecondOpinion: "live", jsEnabled: "false" }).actionable).toBe("merchant");
});

// Scenario: answer-quality failures (relevance, card quality) and 'no products returned' are
// distinct from an agent error. Guards: misrouting them to catalogue or agent owners.
test("relevance and card quality are answer quality, not an empty catalogue", () => {
  expect(classifyTestFailure({ error: 'No product matched keywords from: "Summer dresses"', widget: probe() }).category).toBe("relevance_mismatch");
  expect(classifyTestFailure({ error: "Broken cards: card 2 missing price", widget: probe() }).category).toBe("card_quality");
  expect(classifyTestFailure({ error: "Mismatches: card 1 alt=shoe name=hat", widget: probe() }).category).toBe("card_quality");
  // "Suggestion Error: No products returned" is an empty answer, not an agent error surface.
  expect(classifyTestFailure({ error: "Suggestion Error: No products returned after suggestion click", widget: probe() }).category).toBe("no_products");
  expect(classifyTestFailure({ error: 'Suggestion Error: "Something went wrong"', widget: probe() }).category).toBe("agent_error");
});

// Scenario: JS disabled => NOT TESTABLE (merchant); gate TEXT claims are re-checked structurally
// (§7A) while structural/transport claims (404, missing entry point) are not.
test("JS disabled is NOT TESTABLE, merchant-side, and the gate's text claims are re-checked structurally", () => {
  const d = jsDisabledDiagnosis("sample-store.example", "sample-store.example");
  expect(d).toMatchObject({ category: "js_disabled", actionable: "merchant" });
  expect(d.explanation).toMatch(/not a test failure/);
  for (const r of ["Store shows a coming soon / launching soon page", "Bot protection / Cloudflare challenge — browser automation blocked", "Store is closed or unavailable"])
    expect(GATE_TEXT_CLAIM_RE.test(r)).toBe(true);
  // Structural / transport claims are NOT re-checked — they are not text guesses.
  expect(GATE_TEXT_CLAIM_RE.test("HTTP 404 - Store not found")).toBe(false);
  expect(GATE_TEXT_CLAIM_RE.test("Chat entry point not found — widget may be disabled or not deployed on this store")).toBe(false);
});
