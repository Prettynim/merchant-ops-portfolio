/**
 * tests/next-auto-actions.spec.ts — ops, 2026-12-17 ("more automated action"):
 *   1. After an index run the storefront checks start by themselves: Webhook suspects → JS Unknown → Closed* Blocked on
 *      Safety (JS Unknown skipped when the index run's tick box already checked it). READ ONLY. FIX_QUEUE_AUTO_PROBE=off.
 *   2. After a walk re-check, the merchants it CLEARED get a DONE check by themselves — never ahead of a queued send.
 *      FIX_QUEUE_AUTO_DONE=off.
 *   3. Green on every readiness signal, never tested (Green - Test Not Run, tier 1) → "Trigger the first test" card, the
 *      Trigger Tests page, the `test_trigger` ledger shared with RE-RUN TEST (72h wait). ONE gate for card and send.
 */
import { test, expect } from "@playwright/test";
import * as fs from "fs";
import path from "path";
import { pathToFileURL } from "url";
import { firstTestGate, autoFlagOn, autoSweepSteps, autoDoneTargets, AUTO_SWEEP_STEPS, MANUAL_KEY, MANUAL_LEDGER,
  TEST_TRIGGER_WAIT_HOURS, isManualAction } from "../tools/modules/fix-manual-rules";
import { fireWalk, verifyFired, type FireDeps, type FireRow } from "../tools/modules/fix-walk";
import { buildFixQueue, categorize, type ParsedResult } from "../tools/modules/mcp-validation";
import type { PiRow, StepIssue } from "../tools/modules/product-index";
import type { ToolFormSpec } from "../tools/modules/portal-forms";

const HOUR = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();
const NOW = Date.parse("2026-12-17T12:00:00Z");

// ── 3. the first-test gate: one rule for the card and the send ─────────────────

test.describe("firstTestGate", () => {
  test("POSITIVE: a worked state, no verdict, no trigger on record → offered", () => {
    for (const st of ["Shipped", "Flighting", "Merchant Testing", "Processing"])
      expect(firstTestGate(st, "not_run", "", "", NOW).code, st).toBe("ok");
  });
  test("NEGATIVE: Blocked / Bug Fixing are not a first test; a verdict on record is tested", () => {
    expect(firstTestGate("Blocked on Merchant", "not_run", "", "", NOW).code).toBe("moved");
    expect(firstTestGate("Blocked on Safety", undefined, "", "", NOW).code).toBe("moved");
    expect(firstTestGate("Bug Fixing", "not_run", "", "", NOW).code).toBe("moved");
    expect(firstTestGate("Shipped", "pass", "", "", NOW).code).toBe("tested");
    expect(firstTestGate("Shipped", "fail", "", "", NOW).code).toBe("tested");
  });
  test("UNKNOWN: a blank state (or greenTestNotRun's '(none)') is never offered", () => {
    expect(firstTestGate("", "not_run", "", "", NOW).code).toBe("unread");
    expect(firstTestGate("(none)", "not_run", "", "", NOW).code).toBe("unread");
    expect(firstTestGate("  ", "not_run", "", "", NOW).code).toBe("unread");
  });
  test("the 72h wait on the shared ledger: waiting, then due again; a newer result makes it due at once", () => {
    expect(TEST_TRIGGER_WAIT_HOURS).toBe(72);
    expect(firstTestGate("Shipped", "not_run", iso(NOW - 2 * HOUR), "", NOW).code).toBe("waiting");
    expect(firstTestGate("Shipped", "not_run", iso(NOW - 73 * HOUR), "", NOW).code).toBe("ok");
    expect(firstTestGate("Shipped", "not_run", "garbage", "", NOW).code).toBe("waiting");   // unreadable time — UNKNOWN, not offered
  });
  test("first_test shares the Trigger Tests key and the test_trigger ledger with RE-RUN TEST", () => {
    expect(isManualAction("first_test")).toBe(true);
    expect(MANUAL_KEY.first_test).toBe(MANUAL_KEY.rerun_test);
    expect(MANUAL_LEDGER.first_test).toBe(MANUAL_LEDGER.rerun_test);
  });
});

// ── 1. the storefront sweep order and the switches ──────────────────────────────

test("autoSweepSteps: Webhook suspects → JS Unknown → Closed*; JS Unknown left out when the index run already checked it", () => {
  expect(autoSweepSteps(false)).toEqual(["Store suspects (webhooks · failed steps)", "JS Unknown", "Closed* Blocked on Safety"]);
  expect(autoSweepSteps(true)).toEqual(["Store suspects (webhooks · failed steps)", "Closed* Blocked on Safety"]);
  expect([...AUTO_SWEEP_STEPS]).toEqual(autoSweepSteps(false));
});

test("autoFlagOn: on unless the setting says off", () => {
  for (const v of [undefined, "", "on", "1", "yes", "true"]) expect(autoFlagOn(v), String(v)).toBe(true);
  for (const v of ["off", "OFF", "0", "false", "no", " off "]) expect(autoFlagOn(v), v).toBe(false);
});

test("the sweep is wired after the index run, read only, cancellable — and the routes call the same start functions", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "tools", "modules", "mcp-validation.ts"), "utf8");
  expect(src).toMatch(/AUTO_PROBE_AFTER_INDEX = autoFlagOn\(process\.env\.FIX_QUEUE_AUTO_PROBE\)/);
  expect(src).toMatch(/!piCancelFlag && AUTO_PROBE_AFTER_INDEX && !partsLeft && parsedAtLaunch && lastParsed === parsedAtLaunch && piResults\)\s*void autoStorefrontSweep/);
  // A cancel or a new dataset ends the sweep; nothing else in it may write.
  const sweep = src.slice(src.indexOf("async function autoStorefrontSweep"), src.indexOf("function startDoneCheck"));
  expect(sweep).toMatch(/lastParsed !== target/);
  expect(sweep).toMatch(/piCancelFlag/);
  expect(sweep).not.toMatch(/takeReview|fireWalk|fireMoveBatch|RETRIGGER_STEP_API|bulk-status-change/);
  for (const f of ["startBomWhProbe", "startJsuProbe", "startSafetyProbe"])
    expect(src.match(new RegExp(`const r = ${f}\\(lastParsed\\); jsonRes`, "g")), `${f} is the route's own body`).toHaveLength(1);
});

// ── 2. the DONE check after a clearing re-check ─────────────────────────────────

test.describe("autoDoneTargets", () => {
  const rows = [
    { adID: "a", verify: { verdict: "cleared" } }, { adID: "b", verify: { verdict: "still_missing" } },
    { adID: "c", verify: { verdict: "cleared" } }, { adID: "c", verify: { verdict: "cleared" } }, { adID: "d" },
  ];
  test("POSITIVE: only the CLEARED merchants, once each", () => {
    expect(autoDoneTargets(rows, 0, true)).toEqual({ ids: ["a", "c"], skip: "" });
  });
  test("NEGATIVE: a send waiting in the queue, the switch off, or nothing cleared → no check, and why", () => {
    expect(autoDoneTargets(rows, 2, true)).toMatchObject({ ids: [], skip: expect.stringMatching(/2 send\(s\) waiting in the queue/) });
    expect(autoDoneTargets(rows, 0, false)).toMatchObject({ ids: [], skip: expect.stringMatching(/FIX_QUEUE_AUTO_DONE=off/) });
    expect(autoDoneTargets([{ adID: "b", verify: { verdict: "pending_result" } }], 0, true)).toEqual({ ids: [], skip: "nothing cleared" });
  });
  test("capped like the DONE route (200)", () => {
    const many = Array.from({ length: 250 }, (_, i) => ({ adID: `m${i}`, verify: { verdict: "cleared" } }));
    expect(autoDoneTargets(many, 0, true).ids).toHaveLength(200);
  });
  test("wired: the walk's last re-check hands its rows over; the DONE check runs without the batch check", () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "tools", "modules", "mcp-validation.ts"), "utf8");
    expect(src).toMatch(/autoDoneCheck\(run\.rows\)/);
    expect(src).toMatch(/autoDoneTargets\(rows, fqJobs\.length, AUTO_DONE_AFTER_VERIFY\)/);
    expect(src).toMatch(/startDoneCheck\(t\.ids, false,/);
  });
});

// ── 3. the send: re-decided right before the Trigger Tests form is filled ───────

const piRow = (o: Partial<PiRow>): PiRow => ({ adID: "m1", verdict: "pass", failedSteps: [], allSteps: [], manualTriggers: [], testStatus: "not_run", ...o } as unknown as PiRow);
function deps(o: { r?: PiRow; state?: string; last?: string; form?: boolean } = {}) {
  const forms: ToolFormSpec[] = [], recorded: string[] = [];
  const r = o.r ?? piRow({});
  const d: FireDeps = {
    readSummary: async () => ({ onboardingSummary: { steps: {} }, onboardingOverallStatus: { isCompletedSuccessfully: true, missingSteps: [], failedSteps: [] } }),
    post: async () => ({ ok: true, status: 200, json: {} }),
    rowFor: () => r,
    planFor: () => ({ stop: { code: "done", why: "" } }) as any,
    inPriority: () => ({ ok: true, label: "P1" }),
    guardFor: () => null,
    milvusFiredToday: () => 0,
    historyFor: (_ad, a) => (a === MANUAL_LEDGER.first_test && o.last ? { count: 1, last: o.last } : { count: 0, last: "" }),
    stateOf: () => o.state ?? "Shipped",
    record: (ad, a) => recorded.push(`${ad}|${a}`),
    log: () => {}, sleep: async () => {},
    ...(o.form === false ? {} : { submitForm: async (spec: ToolFormSpec) => { forms.push(spec); return { kind: "sent" as const, status: 200, json: {}, why: "the page answered 200" }; } }),
  };
  return { d, forms, recorded };
}
const first = { adID: "m1", key: MANUAL_KEY.first_test, action: "first_test" as const };

test.describe("fireWalk — FIRST TEST", () => {
  test("POSITIVE: still green-not-tested → the Trigger Tests form with the adID only, recorded on test_trigger", async () => {
    const { d, forms, recorded } = deps();
    const [out] = await fireWalk([first], new Set(), d);
    expect(out.outcome).toBe("sent");
    expect(out.why).toMatch(/^FIRST TEST/);
    expect(forms).toEqual([{ page: "trigger_tests", adID: "m1" }]);
    expect(recorded).toEqual([`m1|${MANUAL_LEDGER.first_test}`]);
  });
  test("NEGATIVE: moved to Bug Fixing / Blocked, tested since, or a trigger still waiting → refused, nothing filled", async () => {
    const cases = [deps({ state: "Bug Fixing" }), deps({ state: "Blocked on Merchant" }), deps({ r: piRow({ testStatus: "pass" } as Partial<PiRow>) }),
      deps({ last: iso(Date.now() - HOUR) })];
    const why = [];
    for (const c of cases) {
      const [out] = await fireWalk([first], new Set(), c.d);
      expect(out.outcome).toBe("refused");
      why.push(out.why.split(":")[0]);
      expect(c.forms).toEqual([]);
      expect(c.recorded).toEqual([]);
    }
    expect(why).toEqual(["moved", "moved", "tested", "waiting"]);
  });
  test("UNKNOWN: state unread, or no tool page here → unread, nothing filled", async () => {
    const a = deps({ state: "" });
    expect((await fireWalk([first], new Set(), a.d))[0].outcome).toBe("unread");
    const b = deps({ form: false });
    expect((await fireWalk([first], new Set(), b.d))[0].outcome).toBe("unread");
    expect([...a.forms, ...b.forms]).toEqual([]);
  });
  test("verify: a newer pass clears, a newer fail is failed_now, nothing newer is PENDING RESULT — never still missing", async () => {
    const sentAt = iso(Date.now() - HOUR);
    const row = (): FireRow => ({ adID: "m1", key: MANUAL_KEY.first_test, action: "first_test", outcome: "sent", why: "", at: sentAt } as unknown as FireRow);
    const run = async (r: PiRow) => {
      const rows = [row()];
      await verifyFired(rows, { readSummary: async () => ({}), rowFor: () => r } as any);
      return rows[0].verify?.verdict;
    };
    expect(await run(piRow({ testStatus: "pass", testFinishedAt: iso(Date.now()) } as Partial<PiRow>))).toBe("cleared");
    expect(await run(piRow({ testStatus: "fail", testFinishedAt: iso(Date.now()) } as Partial<PiRow>))).toBe("failed_now");
    expect(await run(piRow({}))).toBe("pending_result");
  });
});

// ── 3. the card: built by buildFixQueue, drawn in Needs your review ─────────────

type Row = Record<string, string>;
const row = (o: Partial<Row> & { AdID: string }): Row => ({
  Status: "Shipped", Experience: "MCP", Platform: "Shopify", ReadinessRead: "Yes",
  CosmosMetadata: '{"isEligible":"Eligible","status":"Onboarded","clarityProjectId":"p1"}', SafetyCheckStatus: "Safe",
  EnrichmentStage2Status: "Completed", IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True", IsJSEnabled: "True", ...o,
});
const parse = (rows: Row[]): ParsedResult => categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });
const pi = (adID: string, o: Partial<PiRow> = {}): PiRow => ({
  adID, verdict: "pass", statusLabel: "Completed", errorDetails: "", failedSteps: [] as StepIssue[], skippedSteps: [], missingRequired: [],
  allSteps: [], readinessEnrichmentStatus: "Completed", enrichmentStage2Status: "Completed", readinessEnrichmentAt: "2026-12-01T00:00:00Z",
  discussionRead: true, manualTriggers: [], webhookVerdict: "registered", testStatus: "not_run", ...o,
} as PiRow);

test("buildFixQueue: tier-1 green-not-tested → the first_test card; tested, JS off, Bug Fixing are not", async () => {
  const P = parse([
    row({ AdID: "sample-store.example" }),
    row({ AdID: "sample-store.example", Status: "Processing" }),
    row({ AdID: "sample-store.example" }),
    row({ AdID: "sample-store.example", IsJSEnabled: "false" }),
    row({ AdID: "sample-store.example" }),
  ]);
  const q = buildFixQueue(P, [
    pi("sample-store.example"), pi("sample-store.example"),
    pi("sample-store.example", { testStatus: "pass" }),
    pi("sample-store.example"),
    pi("sample-store.example", { testUnavailable: "discussion HTTP 500" } as Partial<PiRow>),
  ]);
  const firsts = q.manual.filter(m => m.action === "first_test");
  expect(firsts.map(m => m.adID).sort()).toEqual(["sample-store.example", "sample-store.example"]);
  expect(firsts.every(m => m.key === "TriggerTests" && /^FIRST TEST/.test(m.why))).toBe(true);
  // Never two Trigger Tests cards for one merchant.
  const ids = q.manual.filter(m => m.action === "first_test" || m.action === "rerun_test").map(m => m.adID);
  expect(new Set(ids).size).toBe(ids.length);

  const importEsm = new Function("u", "return import(u)") as (u: string) => Promise<any>;
  const APP = path.join(__dirname, "..", "tools", "public", "app");
  const b = (await importEsm(pathToFileURL(path.join(APP, "board.mjs")).href)).boardFrom(q);
  const card = b.review.find((c: { id: string }) => c.id === "manual:first_test");
  expect(card, "the card is in Needs your review").toBeTruthy();
  expect(b.person.map((c: { id: string }) => c.id)).not.toContain("manual:first_test");
  const w = await importEsm(pathToFileURL(path.join(APP, "writes.mjs")).href);
  expect(w.planFor("manual:first_test", { ...q, loaded: true })).toMatchObject({ kind: "manual", label: "Trigger the first test" });
});
