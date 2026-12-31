/**
 * tests/portal-forms.spec.ts — ops, 2026-12-16:
 *   · Enrichment not Live on Shipped / Flighting: the Onboarding Retrigger Step page's own form, after the review —
 *     Enrichment Pipeline, the "Non-MCP merchant (skip live check)" box ticked, RETRIGGER STEP. The box exists on
 *     that page only; it is never ticked for another step.
 *   · Bug Fixing RE-RUN TEST: the Onboarding Trigger Tests page's own form — the adID only, no box.
 *   · Every card ops pointed out sits in "Needs your review" (the leftmost column), never "Needs a person".
 * A fake form (no browser, no network) + fireWalk's manual branch + buildFixQueue + boardFrom.
 */
import { test, expect } from "@playwright/test";
import path from "path";
import { pathToFileURL } from "url";
import * as fs from "fs";
import { submitToolForm, sendButtonOf, SKIP_LIVE_RE, type FormUi, type ToolFormSpec, type ToolFormResult } from "../tools/modules/portal-forms";
import { rerunTestDue, verifyTestTrigger, MANUAL_KEY, MANUAL_LEDGER, SKIP_LIVE_DAILY_CAP, SKIP_LIVE_LEDGER, TEST_TRIGGER_WAIT_HOURS, FAILED_MS_SOURCE } from "../tools/modules/fix-manual-rules";
import { ENRICH_S2_STEP } from "../tools/modules/fix-coverage";
import { fireWalk, type FireDeps } from "../tools/modules/fix-walk";
import { buildFixQueue, categorize, type ParsedResult } from "../tools/modules/mcp-validation";
import type { PiRow, StepIssue } from "../tools/modules/product-index";

const HOUR = 3_600_000, DAY = 24 * HOUR;
const iso = (ms: number) => new Date(ms).toISOString();

// ── The form, driven through a fake page ───────────────────────────────────────

const RETRIGGER_BUTTONS = ["RESET", "CANCEL", "RETRIGGER STEP"];
function fakeUi(o: { textareas?: number; boxes?: number; buttons?: string[]; pickShows?: string; boxSticks?: boolean;
                     response?: { status: number; json: unknown } | null } = {}) {
  const log: string[] = [];
  let ticked = false, picked = "";
  const ui: FormUi = {
    open: async url => { log.push(`open ${/trigger-tests/.test(url) ? "trigger_tests" : /retrigger-step/.test(url) ? "retrigger_step" : url}`); },
    textareaCount: async () => o.textareas ?? 1,
    fillTextarea: async v => { log.push(`fill ${v}`); },
    pick: async (_label, option) => { picked = o.pickShows ?? option; log.push(`pick ${option}`); return { ok: true, shown: picked }; },
    checkboxCount: async () => o.boxes ?? 1,
    setChecked: async (_l, on) => { if (o.boxSticks !== false) ticked = on; log.push(`box ${on}`); },
    isChecked: async () => ticked,
    buttons: async () => o.buttons ?? RETRIGGER_BUTTONS,
    clickAndCapture: async name => { log.push(`click ${name}`); return o.response === undefined ? { status: 200, json: { ok: true }, url: "/portal-api/x", body: "" } : o.response && { url: "/portal-api/x", body: "", ...o.response }; },
    close: async () => { log.push("close"); },
  };
  return { ui, log, isTicked: () => ticked };
}
const SKIP: ToolFormSpec = { page: "retrigger_step", adID: "sample-store.example", stepLabel: "Enrichment Pipeline", skipLive: true };
const TESTS: ToolFormSpec = { page: "trigger_tests", adID: "sample-store.example" };

test.describe("portal tool pages — the form is filled only when it is exactly the expected form", () => {
  test("POSITIVE: skip-live — adID, Enrichment Pipeline, the box ticked, RETRIGGER STEP pressed once", async () => {
    const f = fakeUi();
    const r = await submitToolForm(f.ui, SKIP);
    expect(r.kind).toBe("sent");
    expect(f.isTicked()).toBe(true);
    expect(f.log).toEqual(["open retrigger_step", "fill sample-store.example", "pick Enrichment Pipeline", "box true", "click RETRIGGER STEP", "close"]);
  });
  test("POSITIVE: Trigger Tests — the adID only, no step and no box", async () => {
    const f = fakeUi({ boxes: 0, buttons: ["RESET", "TRIGGER TESTS"] });
    const r = await submitToolForm(f.ui, TESTS);
    expect(r.kind).toBe("sent");
    expect(f.log).toEqual(["open trigger_tests", "fill sample-store.example", "click TRIGGER TESTS", "close"]);
  });
  test("NEGATIVE: the box is never asked for on Trigger Tests, or for a step other than Enrichment", async () => {
    for (const spec of [{ ...TESTS, skipLive: true }, { ...TESTS, stepLabel: "Enrichment Pipeline" },
                        { ...SKIP, stepLabel: "Product Ingestion" }] as ToolFormSpec[]) {
      const f = fakeUi();
      const r = await submitToolForm(f.ui, spec);
      expect(r.kind).toBe("not_form");
      expect(f.log.filter(l => l.startsWith("click"))).toEqual([]);
    }
  });
  test("NEGATIVE: a page that is not that form → nothing clicked", async () => {
    const cases = [
      fakeUi({ textareas: 0 }), fakeUi({ textareas: 2 }), fakeUi({ pickShows: "Product Ingestion" }),
      fakeUi({ boxes: 0 }), fakeUi({ boxes: 2 }), fakeUi({ boxSticks: false }),
      fakeUi({ buttons: ["RESET", "CANCEL"] }), fakeUi({ buttons: ["RETRIGGER STEP", "Retrigger step"] }),
    ];
    for (const f of cases) {
      const r = await submitToolForm(f.ui, SKIP);
      expect(r.kind).toBe("not_form");
      expect(r.why).toMatch(/nothing clicked/);
      expect(f.log.filter(l => l.startsWith("click"))).toEqual([]);
      expect(f.log).toContain("close");
    }
    expect((await submitToolForm(fakeUi().ui, { ...SKIP, adID: " " })).kind).toBe("not_form");
  });
  test("the daily skip-live limit (429) and other answers are reported as the portal gave them", async () => {
    const lim = await submitToolForm(fakeUi({ response: { status: 429, json: { error: "Daily skip-live-check limit reached" } } }).ui, SKIP);
    expect(lim).toMatchObject({ kind: "http", status: 429 });
    expect((await submitToolForm(fakeUi({ response: { status: 500, json: {} } }).ui, SKIP)).kind).toBe("http");
    expect((await submitToolForm(fakeUi({ response: null }).ui, SKIP)).kind).toBe("no_request");
  });
  test("the send button: exact on Retrigger Step; reset / cancel never count", () => {
    expect(sendButtonOf(RETRIGGER_BUTTONS, "retrigger_step")).toBe("RETRIGGER STEP");
    expect(sendButtonOf(["RETRIGGER", "RESET"], "retrigger_step")).toBeNull();
    expect(sendButtonOf(["RESET", "CANCEL", "TRIGGER TESTS"], "trigger_tests")).toBe("TRIGGER TESTS");
    expect(sendButtonOf(["Reset", "Cancel", "Clear"], "trigger_tests")).toBeNull();
    expect(sendButtonOf(["TRIGGER TESTS", "RUN"], "trigger_tests")).toBeNull();   // two candidates: none
    expect(SKIP_LIVE_RE.test("Non-MCP merchant (skip live check) — subject to daily limit")).toBe(true);
  });
});

// ── RE-RUN TEST timing ──────────────────────────────────────────────────────────

test.describe("RE-RUN TEST — due, waiting, and its verify", () => {
  const NOW = Date.parse("2026-12-16T10:00:00Z");
  test("no trigger → due; a newer result → due; waiting inside the window; due again after it", () => {
    expect(rerunTestDue("", "", NOW).due).toBe(true);
    expect(rerunTestDue(iso(NOW - HOUR), iso(NOW - HOUR / 2), NOW).due).toBe(true);
    const w = rerunTestDue(iso(NOW - HOUR), "", NOW);
    expect(w).toMatchObject({ due: false });
    expect(w.why).toMatch(/waiting for a newer test result/);
    expect(rerunTestDue(iso(NOW - (TEST_TRIGGER_WAIT_HOURS + 1) * HOUR), "", NOW).due).toBe(true);
  });
  test("UNKNOWN: an unreadable trigger time is never offered", () => {
    expect(rerunTestDue("sometime", "", NOW).due).toBe(false);
  });
  test("verify: a result after the send clears or fails it; none yet is still running", () => {
    const sent = "2026-12-16T10:00:00Z";
    expect(verifyTestTrigger("2026-12-16T11:00:00Z", "pass", sent).verdict).toBe("cleared");
    expect(verifyTestTrigger("2026-12-16T11:00:00Z", "fail", sent).verdict).toBe("failed_now");
    expect(verifyTestTrigger("2026-12-15T11:00:00Z", "fail", sent).verdict).toBe("pending_result");   // triggered, result later — never a failed retrigger (2026-12-17)
    expect(verifyTestTrigger("", "", "x").verdict).toBe("unknown");
  });
});

// ── fireWalk: both are re-decided right before the form is filled ─────────────

const s2 = (status: string): StepIssue => ({ stepName: ENRICH_S2_STEP, status: "Failed", errorMessage: `Enrichment Stage 2 status: ${status}` } as StepIssue);
const piRow = (o: Partial<PiRow>): PiRow => ({ adID: "m1", verdict: "failed", failedSteps: [], allSteps: [], manualTriggers: [], ...o } as unknown as PiRow);
/** A summary whose Enrichment Stage 2 is still Not Live. */
const notLive = { onboardingSummary: { steps: {} }, onboardingOverallStatus: { isCompletedSuccessfully: false, missingSteps: [], failedSteps: ["Enrichment Stage 2 status: NotStarted"] } };

function deps(o: { r?: PiRow; state?: string; history?: Record<string, { count: number; last: string }>;
                   form?: ToolFormResult | null; guard?: { allow: boolean; reason: string } | null; skipUsed?: number | null } = {}) {
  const forms: ToolFormSpec[] = [], posts: unknown[] = [], recorded: string[] = [];
  const r = o.r ?? piRow({ adID: "m1", failedSteps: [s2("NotStarted")] });
  const d: FireDeps = {
    readSummary: async () => notLive,
    post: async (url, body) => { posts.push({ url, body }); return { ok: true, status: 200, json: {} }; },
    rowFor: () => r,
    planFor: () => ({ stop: { code: "done", why: "" } }) as any,
    inPriority: () => ({ ok: true, label: "P1" }),
    guardFor: () => (o.guard === undefined ? null : o.guard) as any,
    milvusFiredToday: () => 0,
    ...(o.skipUsed === null ? {} : { skipLiveUsedToday: () => o.skipUsed ?? 0 }),
    historyFor: (_ad, a) => o.history?.[a] ?? { count: 0, last: "" },
    stateOf: () => o.state ?? "Shipped",
    record: (ad, a) => recorded.push(`${ad}|${a}`),
    log: () => {}, sleep: async () => {},
    ...(o.form === null ? {} : { submitForm: async spec => { forms.push(spec); return o.form ?? { kind: "sent", status: 200, json: {}, why: "the page answered 200" }; } }),
  };
  return { d, forms, posts, recorded };
}
const skip = { adID: "m1", key: MANUAL_KEY.enrich_skip_live, action: "enrich_skip_live" as const };
const rerun = { adID: "m1", key: MANUAL_KEY.rerun_test, action: "rerun_test" as const };

test.describe("fireWalk — Enrichment skip-live retrigger", () => {
  test("POSITIVE: still Not Live, never retriggered → the Retrigger Step form with the box, recorded once", async () => {
    const { d, forms, posts, recorded } = deps();
    const [out] = await fireWalk([skip], new Set(), d);
    expect(out.outcome).toBe("sent");
    expect(forms).toEqual([{ page: "retrigger_step", adID: "m1", stepLabel: "Enrichment Pipeline", skipLive: true }]);
    expect(posts).toEqual([]);   // the page sends its own request; nothing is posted to the API directly
    expect(recorded).toEqual([`m1|${MANUAL_LEDGER.enrich_skip_live}`, `m1|${SKIP_LIVE_LEDGER}`]);
  });
  test("NEGATIVE: an Enrichment retrigger in the last 30 days (ours or the Discussion) → refused, form untouched", async () => {
    const a = deps({ history: { [MANUAL_LEDGER.enrich_skip_live]: { count: 1, last: iso(Date.now() - 3 * DAY) } } });
    expect((await fireWalk([skip], new Set(), a.d))[0].why).toMatch(/^tried_once/);
    expect(a.forms).toEqual([]);
    const b = deps({ r: piRow({ adID: "m1", failedSteps: [s2("NotStarted")], manualTriggers: [{ at: iso(Date.now() - DAY), step: "enrichment", text: "" }] as any }) });
    expect((await fireWalk([skip], new Set(), b.d))[0].why).toMatch(/^tried_once/);
    expect(b.forms).toEqual([]);
  });
  test("NEGATIVE: no longer Not Live, or the merchant is below Shipped → resolved, nothing filled", async () => {
    const { d, forms } = deps({ state: "Merchant Testing" });
    expect((await fireWalk([skip], new Set(), d))[0].why).toMatch(/^resolved/);
    expect(forms).toEqual([]);
  });
  test("UNKNOWN: Discussion unread, or no tool page here → unread, nothing filled", async () => {
    const a = deps({ r: { ...piRow({ adID: "m1", failedSteps: [s2("NotStarted")] }), manualTriggers: undefined } as unknown as PiRow });
    expect((await fireWalk([skip], new Set(), a.d))[0]).toMatchObject({ outcome: "unread" });
    expect(a.forms).toEqual([]);
    const b = deps({ form: null });
    expect((await fireWalk([skip], new Set(), b.d))[0]).toMatchObject({ outcome: "unread" });
  });
  test("the guardrail still decides; the daily limit (429) stops the batch", async () => {
    const g = deps({ guard: { allow: false, reason: "cooldown" } });
    expect((await fireWalk([skip], new Set(), g.d))[0].why).toMatch(/^guardrail: cooldown/);
    expect(g.forms).toEqual([]);
    const t = deps({ form: { kind: "http", status: 429, json: { error: "Daily skip-live-check limit reached" }, why: "" } });
    const rows = await fireWalk([skip, { ...skip, adID: "m2" }], new Set(), t.d);
    expect(rows.map(r => r.outcome)).toEqual(["throttled", "skipped"]);
    expect(t.forms).toHaveLength(1);
    expect(t.recorded).toEqual([]);
  });
  test("a form that is not as expected is never counted as sent; a press with no request seen is held as triggered", async () => {
    const a = deps({ form: { kind: "not_form", status: 0, json: null, why: "form not as expected — nothing clicked" } });
    expect((await fireWalk([skip], new Set(), a.d))[0].outcome).toBe("unread");
    expect(a.recorded).toEqual([]);
    // The click may have reached the portal: UNKNOWN on the row, but on the ledger so the once-only rule cannot send it twice.
    const b = deps({ form: { kind: "no_request", status: 0, json: null, why: "no request seen" } });
    const [row] = await fireWalk([skip], new Set(), b.d);
    expect(row.outcome).toBe("unread");
    expect(row.why).toMatch(/MAY have reached the portal/);
    expect(b.recorded).toEqual([`m1|${MANUAL_LEDGER.enrich_skip_live}`, `m1|${SKIP_LIVE_LEDGER}`]);
  });
  test("the hub counts skip-live sends itself: stops at 50 a day before the portal does; an unread count sends nothing", async () => {
    expect(SKIP_LIVE_DAILY_CAP).toBe(50);
    // 49 used: the first goes (50 of 50), the second is refused here — no 429 needed.
    const a = deps({ skipUsed: 49 });
    const rows = await fireWalk([skip, { ...skip, adID: "m2" }], new Set(), a.d);
    expect(rows.map(r => r.outcome)).toEqual(["sent", "refused"]);
    expect(rows[0].why).toMatch(/50 of 50 today/);
    expect(rows[1].why).toMatch(/^skip_live_cap: 50 of 50/);
    expect(a.forms).toHaveLength(1);
    const b = deps({ skipUsed: 50 });
    expect((await fireWalk([skip], new Set(), b.d))[0].why).toMatch(/^skip_live_cap/);
    expect(b.forms).toEqual([]);
    const c = deps({ skipUsed: null });
    expect((await fireWalk([skip], new Set(), c.d))[0]).toMatchObject({ outcome: "unread" });
    expect(c.forms).toEqual([]);
  });
});

test("the selectors match the live Retrigger Step form's exact labels (portal screenshot, 2026-12-16)", () => {
  expect(SKIP_LIVE_RE.test("Non-MCP merchant (skip live check) — subject to daily limit")).toBe(true);
  expect(/onboarding step/i.test("Onboarding Step")).toBe(true);
  expect(sendButtonOf(["RESET", "CANCEL", "RETRIGGER STEP"], "retrigger_step")).toBe("RETRIGGER STEP");
  expect(sendButtonOf(["RESET", "CANCEL"], "retrigger_step")).toBeNull();
});

test.describe("fireWalk — Bug Fixing RE-RUN TEST", () => {
  test("POSITIVE: still Bug Fixing, no trigger on record → the Trigger Tests form with the adID only", async () => {
    const { d, forms, recorded } = deps({ state: "Bug Fixing" });
    const [out] = await fireWalk([rerun], new Set(), d);
    expect(out.outcome).toBe("sent");
    expect(forms).toEqual([{ page: "trigger_tests", adID: "m1" }]);
    expect(recorded).toEqual([`m1|${MANUAL_LEDGER.rerun_test}`]);
  });
  test("2026-12-17: any state but Blocked — a Merchant Testing RE-RUN TEST is sent too", async () => {
    const { d, forms } = deps({ state: "Merchant Testing" });
    expect((await fireWalk([rerun], new Set(), d))[0].outcome).toBe("sent");
    expect(forms).toEqual([{ page: "trigger_tests", adID: "m1" }]);
    const u = deps({ state: "" });
    expect((await fireWalk([rerun], new Set(), u.d))[0].outcome).toBe("unread");
  });
  test("NEGATIVE: moved into a Blocked state, or a trigger still waiting for its result → refused", async () => {
    const a = deps({ state: "Blocked on Merchant" });
    expect((await fireWalk([rerun], new Set(), a.d))[0].why).toMatch(/^moved/);
    const b = deps({ state: "Bug Fixing", history: { [MANUAL_LEDGER.rerun_test]: { count: 1, last: iso(Date.now() - HOUR) } } });
    expect((await fireWalk([rerun], new Set(), b.d))[0].why).toMatch(/^waiting/);
    expect([...a.forms, ...b.forms]).toEqual([]);
  });
});

// ── Today: what ops pointed out lands in "Needs your review" (the leftmost column) ───

type Row = Record<string, string>;
const cosmos = (o: Record<string, unknown>) => JSON.stringify(o);
const row = (o: Partial<Row> & { AdID: string }): Row => ({
  Status: "Shipped", Experience: "MCP", Platform: "Shopify", ReadinessRead: "Yes",
  CosmosMetadata: cosmos({ isEligible: "Eligible", status: "Onboarded" }), SafetyCheckStatus: "Safe",
  EnrichmentStage2Status: "NotStarted", IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True", IsJSEnabled: "True", ...o,
});
const parse = (rows: Row[]): ParsedResult => categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });
const pi = (o: Partial<PiRow> & { adID: string }): PiRow => ({
  verdict: "pass", statusLabel: "", errorDetails: "", skippedSteps: [], failedSteps: [], missingRequired: [], allSteps: [],
  readinessEnrichmentStatus: "", discussionRead: true, manualTriggers: [], webhookVerdict: "registered", ...o,
} as unknown as PiRow);

const importEsm = new Function("u", "return import(u)") as (u: string) => Promise<any>;
const APP = path.join(__dirname, "..", "tools", "public", "app");
const board = async (q: unknown) => (await importEsm(pathToFileURL(path.join(APP, "board.mjs")).href)).boardFrom(q);

test("buildFixQueue: Not Live on Shipped → the skip-live review card; Bug Fixing RE-RUN TEST → the Trigger Tests review card", async () => {
  const LIVE = "sample-store.example", BF = "sample-store.example";
  const P = parse([row({ AdID: LIVE }), row({ AdID: BF, Status: "Bug Fixing", EnrichmentStage2Status: "Completed" })]);
  const q = buildFixQueue(P, [
    pi({ adID: LIVE, verdict: "failed", failedSteps: [s2("NotStarted")] }),
    pi({ adID: BF, testStatus: "not_run" } as Partial<PiRow> & { adID: string }),
  ]);
  const by = (a: string) => q.manual.filter(m => m.action === a).map(m => m.adID);
  expect(by("enrich_skip_live")).toEqual([LIVE]);
  expect(by("rerun_test")).toEqual([BF]);
  expect(q.notices.map(n => n.card)).not.toContain("enrich_skip_live");
  expect(q.notices.map(n => n.card)).not.toContain("bug_rerun_test");
  const b = await board(q);
  const ids = (cs: { id: string }[]) => cs.map(c => c.id);
  expect(ids(b.review)).toEqual(expect.arrayContaining(["manual:enrich_skip_live", "manual:rerun_test"]));
  expect(ids(b.person)).not.toContain("retest");
});

test("Today columns: every card ops pointed out on Dec 16 is in Needs your review, none in Needs a person", async () => {
  const q = {
    loaded: true,
    // Metadata Status Update retrigger rides the walk card.
    walk: [{ adID: "w1", platform: "Shopify", state: "Processing", next: { group: "Metadata Update", key: "MetadataUpdate", approval: "batch" } }],
    move: [
      { adID: "woo1", from: "Processing", target: "Blocked on Merchant", source: "Merchant-Side", why: "WooCommerce request timed out", confirm: false },
      { adID: "ms1", from: "Processing", target: "Blocked on Merchant", source: FAILED_MS_SOURCE, why: "401", confirm: false },
      { adID: "ru1", from: "Blocked on Merchant", target: "Blocked on Safety", source: "Real Unsafe", why: "JS disabled", confirm: false },
    ],
    manual: [
      { adID: "u1", platform: "Shopify", state: "Processing", band: "P3", action: "metadata_unclassified", key: "MetadataUpdate", why: "x" },
      { adID: "e1", platform: "Shopify", state: "Shipped", band: "P1", action: "enrich_skip_live", key: "Enrichment", why: "Stage 2: NotStarted" },
      { adID: "t1", platform: "Shopify", state: "Bug Fixing", band: "P2", action: "rerun_test", key: "TriggerTests", why: "RE-RUN TEST" },
    ],
    notices: [
      { adID: "c1", card: "bug_fix_config", text: "FIX CONFIG" },
      { adID: "k1", card: "bug_unknown", text: "UNKNOWN" },
      { adID: "e2", card: "enrich_escalate", text: "still not Live" },
      { adID: "u2", card: "unclassified_escalate", text: "still" },
      { adID: "j1", card: "script_email", text: "JS off, no Script Email" },
    ],
  };
  const b = await board(q);
  const review = new Set(b.review.map((c: { id: string }) => c.id)), person = new Set(b.person.map((c: { id: string }) => c.id));
  const pointedOut = [
    "walk",                                                          // Metadata Status Update retrigger
    "move:Blocked on Merchant\u0000Merchant-Side",                   // WooCommerce / store connection failures
    `move:Blocked on Merchant\u0000${FAILED_MS_SOURCE}`,
    "move:Blocked on Safety\u0000Real Unsafe",                       // Real Unsafe, JS disabled
    "manual:metadata_unclassified", "manual:enrich_skip_live", "manual:rerun_test",
    "note:bug_fix_config", "note:bug_unknown", "note:enrich_escalate", "note:unclassified_escalate", "note:script_email",
  ];
  for (const id of pointedOut) {
    expect(review.has(id), `${id} in Needs your review`).toBe(true);
    expect(person.has(id), `${id} not in Needs a person`).toBe(false);
  }
  // Script Email opens the Mail tool on its stream, with the list.
  expect(b.review.find((c: { id: string }) => c.id === "note:script_email")).toMatchObject({ mail: "script_mcp_shipped", action: "Open in Merchant emails" });
  // 2026-12-17 (ops): four status columns — Not run · Running · Failed · Completed. The cards ops pointed out are in
  // Not run › To send (the leftmost column), the person lists in Not run › To decide, the bulk-send failures in Failed.
  const { laneModel, LANE_DEFS } = await importEsm(pathToFileURL(path.join(APP, "board.mjs")).href);
  expect(LANE_DEFS.map((l: string[]) => l[1])).toEqual(["Not run", "Running", "Failed", "Completed"]);
  const fails = { id: "failures", tone: "bad", count: 1, title: "1 send failed", items: [{ adID: "f1", text: "HTTP 500" }] };
  const lm = laneModel({ b, other: null, fails, run: { chains: [] }, hist: { rows: [] } });
  const where = (id: string) => Object.entries(lm.lanes).find(([, cs]) => (cs as { id: string }[]).some(c => c.id === id))?.[0];
  for (const id of pointedOut) expect(where(id), id).toBe("notrun");
  expect(lm.lanes.notrun.filter((c: { src: string }) => c.src === "review").map((c: { id: string }) => c.id)).toEqual(expect.arrayContaining(pointedOut));
  expect(where("failures")).toBe("failed");
  const app = fs.readFileSync(path.join(APP, "app.js"), "utf8");
  expect(app).toMatch(/const lm = laneModel\(\{ b, other, fails, run, hist, expected \}\);/);
});

// 2026-12-18 (P2: "11 Live stuck on already triggered"). The pipeline's newest answer a BLOCKING skip
// (already_triggered …): the guardrail refuses any send, so no skip-live card — the merchant goes to the Enrichment team —
// and the send refuses it again on the fresh read. ONE rule (skipLiveHeldBySkip) for the card and the send.
test("Not Live on Shipped but the newest skip is already_triggered → no skip-live card, escalated; the send refuses it too", async () => {
  const HELD = "sample-store.example", LIVE = "sample-store.example";
  const P = parse([row({ AdID: HELD }), row({ AdID: LIVE })]);
  const q = buildFixQueue(P, [
    pi({ adID: HELD, verdict: "failed", failedSteps: [s2("NotStarted")], enrichSkipReason: "already_triggered" } as Partial<PiRow> & { adID: string }),
    pi({ adID: LIVE, verdict: "failed", failedSteps: [s2("NotStarted")], enrichSkipReason: "not_live" } as Partial<PiRow> & { adID: string }),
  ]);
  expect(q.manual.filter(m => m.action === "enrich_skip_live").map(m => m.adID)).toEqual([LIVE]);
  const n = q.notices.find(x => x.adID === HELD && x.card === "enrich_escalate");
  expect(n?.text).toMatch(/Enrichment skipped \(reason: already_triggered\) — the pipeline already holds a trigger/);
  const a = deps({ r: { ...piRow({ adID: "m1", failedSteps: [s2("NotStarted")] }), enrichSkipReason: "already_triggered" } as unknown as PiRow });
  expect((await fireWalk([skip], new Set(), a.d))[0].why).toMatch(/^enrichment_skipped: Enrichment skipped \(reason: already_triggered\)/);
  expect(a.forms).toEqual([]);
});
