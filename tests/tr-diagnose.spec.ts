/**
 * Unit tests for the Test Runner's failure classifier (`tools/modules/tr-diagnose.ts`).
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 *
 * These lock the two rules the classifier exists to keep:
 *   A. the cascade — the EARLIEST failing gate is the verdict, because everything after it
 *      is a consequence (an unreachable store cannot have a widget verdict);
 *   B. UNKNOWN is never downgraded into a finding — a page that could not be probed must
 *      not read as "widget absent", which would invent a regression out of a capture gap.
 */

// Pins: OPERATING-RULES.md §0 ('a page that could not be probed lands in triage, never
// widget_absent'), §7 (A: text never outvotes structure; REVIEW for bot challenges) and §8
// ('The earliest failure is the blocker'). Module: tr-diagnose.ts (classifyTestFailure), with
// site-verdict.ts's VerdictResult as the store-level input.
import { test, expect } from "@playwright/test";
import { classifyTestFailure, WidgetProbe } from "../tools/modules/tr-diagnose";
import { VerdictResult } from "../tools/modules/site-verdict";

// Fixture: a widget probe of a HEALTHY page; tests zero out fields to simulate absence.
const probe = (over: Partial<WidgetProbe> = {}): WidgetProbe => ({
  hostEls: 1, hostButtons: 1, visibleLaunchers: 1, agentScripts: ["https://example.invalid"],
  scriptTotal: 12, chatLogs: 1, chatIframes: 0, suggestions: 3, productCards: 3,
  shopifyGlobal: true, readyState: "complete", ...over,
});

// Fixture builder for a site-verdict result (ACCESSIBLE / INACCESSIBLE / REVIEW).
const verdict = (v: VerdictResult["verdict"], reason: string, evidence = "e"): VerdictResult =>
  ({ verdict: v, reason, evidence });

// ── The cascade ───────────────────────────────────────────────────────────────

// Scenario: DNS failure with an absent widget. Guards: reporting widget_absent (ours) for a store
// that does not resolve (merchant).
test("a dead domain is store_unreachable, whatever else is true", () => {
  const v = classifyTestFailure({
    error: "page.goto: net::ERR_NAME_NOT_RESOLVED at https://example.invalid",
    widget: probe({ hostEls: 0, agentScripts: [] }),   // would otherwise read widget_absent
  });
  expect(v.category).toBe("store_unreachable");
  expect(v.actionable).toBe("merchant");
});

// Scenario: browser verdict INACCESSIBLE (password) plus a timeout. The barrier is the cause,
// the missing widget a symptom.
test("a store barrier outranks the widget verdict", () => {
  const v = classifyTestFailure({
    error: "Timeout 20000ms exceeded waiting for entry point",
    site: verdict("INACCESSIBLE", "Password protected"),
    widget: probe({ hostEls: 0, agentScripts: [] }),
  });
  expect(v.category).toBe("store_barrier");
  expect(v.label).toContain("Password protected");
  expect(v.explanation).toMatch(/symptom, not the cause/i);
});

// Scenario: REVIEW (bot/CDN challenge) => environment, never a widget regression.
test("a bot challenge is an environment problem, never a widget regression", () => {
  const v = classifyTestFailure({
    error: "Timeout waiting for chat log",
    site: verdict("REVIEW", "Bot/CDN challenge — could not verify"),
    widget: probe({ hostEls: 0, agentScripts: [] }),
  });
  expect(v.category).toBe("bot_challenge");
  expect(v.actionable).toBe("environment");
  expect(v.explanation).toMatch(/NOT evidence of a widget regression/);
});

// ── The availability gate is cross-checked, not trusted ───────────────────────

// Scenario: the test's gate said 'coming soon' but the store is structurally live => OUR false
// positive (the merchant was never tested). Guards: trusting gate text over structure (§7A).
test('a gate "coming soon" on a structurally live store is OUR false positive', () => {
  const v = classifyTestFailure({
    error: "Store shows a coming soon / launching soon page",
    gateReason: "Store shows a coming soon / launching soon page",
    site: verdict("ACCESSIBLE", "", "live storefront (products=52 cart=22)"),
    live: true,
    widget: probe({ hostEls: 0, agentScripts: [] }),   // would otherwise read widget_absent
  });
  expect(v.category).toBe("gate_false_positive");
  expect(v.actionable).toBe("ours");
  expect(v.explanation).toMatch(/NEVER ACTUALLY TESTED/);
});

// Scenario: the browser agrees with the gate (password) => still a merchant barrier.
test("a gate barrier the structure AGREES with stays a merchant barrier", () => {
  const v = classifyTestFailure({
    error: "Store is behind a password wall",
    gateReason: "Store is behind a password wall (not publicly accessible)",
    site: verdict("INACCESSIBLE", "Password protected"),
    live: false,
  });
  expect(v.category).toBe("store_barrier");
});

// Scenario: a gate reason that is not a store-state claim (entry point missing) does not trigger
// the false-positive rule; it stays widget_absent.
test("a gate reason that is not a store-state claim never triggers the false-positive rule", () => {
  const v = classifyTestFailure({
    error: "Chat entry point not found — widget may be disabled or not deployed",
    gateReason: "Chat entry point not found — widget may be disabled or not deployed on this store",
    site: verdict("ACCESSIBLE", ""),
    live: true,
    widget: probe({ hostEls: 0, hostButtons: 0, visibleLaunchers: 0, agentScripts: [], chatLogs: 0 }),
  });
  expect(v.category).toBe("widget_absent");
});

// ── Rule B: unknown stays unknown ─────────────────────────────────────────────

// Scenario: no probe (page closed) => unknown, explicitly 'not absent'.
test("a page that could not be probed is UNKNOWN, never widget_absent", () => {
  const v = classifyTestFailure({ error: "Target page, context or browser has been closed", widget: null });
  expect(v.category).toBe("unknown");
  expect(v.category).not.toBe("widget_absent");
  expect(v.explanation).toMatch(/UNKNOWN — not absent/);
});

// Scenario: no probe but site accessible and unmatched error => owned by SDET triage.
test("an empty probe result is not silently treated as a healthy page", () => {
  const v = classifyTestFailure({ error: "something odd", widget: null, site: verdict("ACCESSIBLE", "") });
  expect(v.owner).toBe("SDET triage");
});

// ── Widget gates ──────────────────────────────────────────────────────────────

// Scenario: no agent host and no agent script => widget never injected (ours, injection owner).
test("no agent host and no agent script means the widget was never injected", () => {
  const v = classifyTestFailure({
    error: "Timeout 20000ms exceeded waiting for entry point",
    widget: probe({ hostEls: 0, hostButtons: 0, visibleLaunchers: 0, agentScripts: [], chatLogs: 0 }),
  });
  expect(v.category).toBe("widget_absent");
  expect(v.actionable).toBe("ours");
  expect(v.owner).toMatch(/injection/i);
});

// Scenario: same absence with IsJSEnabled 'false' => merchant-side.
test("IsJSEnabled=false reassigns the absent widget to the merchant", () => {
  const v = classifyTestFailure({
    error: "Timeout waiting for entry point",
    widget: probe({ hostEls: 0, hostButtons: 0, visibleLaunchers: 0, agentScripts: [], chatLogs: 0 }),
    jsEnabled: "false",
  });
  expect(v.category).toBe("widget_absent");
  expect(v.actionable).toBe("merchant");
  expect(v.explanation).toMatch(/IsJSEnabled = false/);
});

// Scenario: blank IsJSEnabled is UNKNOWN, not false — stays ours. Guards §0.
test("a blank IsJSEnabled is NOT read as false", () => {
  const v = classifyTestFailure({
    error: "Timeout waiting for entry point",
    widget: probe({ hostEls: 0, hostButtons: 0, visibleLaunchers: 0, agentScripts: [], chatLogs: 0 }),
    jsEnabled: "",
  });
  expect(v.actionable).toBe("ours");
  expect(v.explanation).not.toMatch(/IsJSEnabled = false/);
});

// Scenario: host element present but nothing visible rendered => widget_not_opening (ours).
test("host present but nothing rendered is the widget failing to mount", () => {
  const v = classifyTestFailure({
    error: "Timeout waiting for entry point to be visible",
    widget: probe({ visibleLaunchers: 0, chatLogs: 0, chatIframes: 0, suggestions: 0 }),
  });
  expect(v.category).toBe("widget_not_opening");
  expect(v.actionable).toBe("ours");
});

// ── Flow gates ────────────────────────────────────────────────────────────────

// Scenario: an agent 'Something went wrong' surface outranks the generic suggestion rule.
test("an agent error surface beats the generic suggestion rule", () => {
  const v = classifyTestFailure({ error: 'Suggestion Error: "Something went wrong"', widget: probe() });
  expect(v.category).toBe("agent_error");
});

// Scenario: no suggestion buttons on a healthy widget => no_suggestions, pointing at Product Index
// and EnrichmentStage2 (catalogue side), not a widget bug.
test("missing suggestions are reported as a catalogue-side lead, not a widget bug", () => {
  const v = classifyTestFailure({
    error: "Missing Suggestion: No suggestion buttons found in chat",
    widget: probe({ suggestions: 0 }),
  });
  expect(v.category).toBe("no_suggestions");
  expect(v.explanation).toMatch(/Product Index and EnrichmentStage2/);
});

// Scenario: zero product cards => no_products (catalogue/enrichment).
test("no product cards routes to catalogue/enrichment", () => {
  const v = classifyTestFailure({ error: "Expected product cards, got 0 — no products appeared", widget: probe() });
  expect(v.category).toBe("no_products");
});

// Scenario: add-to-cart with an unchanged count => cart_not_updated.
test("a cart that does not move is the narrowest failure of the set", () => {
  const v = classifyTestFailure({ error: 'Product added (left): "Shoe" — cart 0→0', widget: probe() });
  expect(v.category).toBe("cart_not_updated");
});

// Scenario: healthy page, live store, bare timeout => our locator issue (test framework).
test("a healthy page with a bare timeout is ours as a locator issue", () => {
  const v = classifyTestFailure({ error: "Timeout 10000ms exceeded.", widget: probe(), live: true });
  expect(v.category).toBe("test_locator");
  expect(v.owner).toMatch(/Test framework/);
});

// ── Nothing is ever guessed ───────────────────────────────────────────────────

// Scenario: novel error on a half-rendered, non-live page => unknown / SDET triage. Guards:
// assigning a plausible but unproven owner.
test("an unmatched failure on an unreadable page goes to triage, not a plausible owner", () => {
  const v = classifyTestFailure({
    error: "Some novel failure nobody has seen",
    widget: probe({ visibleLaunchers: 0, chatLogs: 0, chatIframes: 0, hostEls: 0, agentScripts: ["x/ads-agent.js"] }),
    live: false,
  });
  expect(v.category).toBe("unknown");
  expect(v.owner).toBe("SDET triage");
});

// Scenario: invariant — every verdict carries a label, an owner and an explanation > 40 chars.
test("every verdict carries a non-empty explanation", () => {
  const cases = [
    { error: "net::ERR_CERT_DATE_INVALID" },
    { error: "x", site: verdict("INACCESSIBLE", "Store closed") },
    { error: "x", widget: probe({ hostEls: 0, agentScripts: [] }) },
    { error: "x", widget: null },
  ];
  for (const c of cases) {
    const v = classifyTestFailure(c);
    expect(v.explanation.length).toBeGreaterThan(40);
    expect(v.label).not.toBe("");
    expect(v.owner).not.toBe("");
  }
});
