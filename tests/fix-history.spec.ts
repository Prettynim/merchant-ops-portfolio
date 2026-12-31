/**
 * tests/fix-history.spec.ts — PR G: the Fix Queue's day survives a restart, and the day's writes
 * are read back from the ledgers. A re-check the state does not hold is "", never a pass.
 */
import { test, expect } from "@playwright/test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { fqDayHistory, settleRestored, saveFqState, loadFqState, quarantineFqState, localDay, type FqState } from "../tools/modules/fix-history";
import type { LedgerEntry } from "../tools/modules/retrigger-guard";

const T = "2026-12-10T15:00:00";   // local time
const day = localDay(T);
const led = (adID: string, action: string, tool = "fix-queue", ts = new Date(T).toISOString()): LedgerEntry =>
  ({ adID, action, ts, runId: `${tool}-1`, tool, guarded: false });
const empty = (): FqState => ({ day, savedAt: "", run: null, moves: [], preJobs: [] });

test("history: only fix-queue writes of THAT day, each kind named; other tools and days are left out", () => {
  const yesterday = new Date(new Date(T).getTime() - 86_400_000).toISOString();
  const h = fqDayHistory(day, [
    led("a", "onboarding:ProductIngestion"), led("b", "webhooks"), led("c", "status:Processing"),
    led("d", "pre_onboarding_check"), led("e", "onboarding:ProductIngestion", "merchant-fixer"),
    led("f", "status:Processing", "fix-queue", yesterday),
  ], { g: { outcome: "SENT", at: new Date(T).toISOString(), project: "p1", message: "" } }, null);
  expect(h.rows.map(r => `${r.adID}:${r.kind}`).sort()).toEqual(["a:walk", "b:webhooks", "c:move", "d:pre_onboarding", "g:email"]);
  expect(h.counts).toEqual({ walk: 1, webhooks: 1, move: 1, pre_onboarding: 1, email: 1 });
  expect(h.rows.find(r => r.adID === "g")!.verify).toMatch(/SENT.*p1/);
  expect(h.stateRead).toBe(false);
});

test("history: re-check joined from the saved state; none ⇒ '' (not re-checked), and an UNKNOWN email says so", () => {
  const st = empty();
  st.run = { id: "r", startedAt: T, running: false, verifying: false, verifyAt: "", note: "",
    rows: [{ adID: "A", key: "ProductIngestion", action: "retrigger_step", outcome: "sent", why: "", at: T,
      verify: { verdict: "cleared", why: "step now Success", revealed: "", at: T } as any }] };
  st.moves = [{ id: "m", at: T, target: "Processing", source: "s", reason: "r", running: false, verifying: false, verifyAt: "", note: "",
    rows: [{ adID: "c", from: "x", target: "Processing", outcome: "sent", why: "", stateBefore: "x" }] }];
  const h = fqDayHistory(day, [led("a", "onboarding:ProductIngestion"), led("c", "status:Processing")],
    { u: { outcome: "UNKNOWN", at: new Date(T).toISOString(), message: "" } }, st);
  expect(h.rows.find(r => r.adID === "a")!.verify).toMatch(/^CLEARED/);
  expect(h.rows.find(r => r.adID === "c")!.verify).toBe("");
  expect(h.rows.find(r => r.adID === "u")!.verify).toMatch(/UNKNOWN/);
});

test("restore: nothing is still running after a restart — in-flight work is stopped and says so", () => {
  const st = empty();
  st.run = { id: "r", startedAt: T, running: true, verifying: false, verifyAt: T, rows: [], note: "" };
  st.moves = [{ id: "m", at: T, target: "Processing", source: "s", reason: "r", running: false, verifying: true, verifyAt: T, rows: [], note: "" }];
  st.preJobs = [{ id: "p", at: T, fileName: "f", path: "x", rows: [], phase: "submitting", lightMode: false, jobId: "", jobStatus: "", note: "", resultsAt: "" }];
  settleRestored(st);
  expect(st.run).toMatchObject({ running: false, verifyAt: "", note: expect.stringMatching(/restarted/) });
  expect(st.moves[0]).toMatchObject({ verifying: false, verifyAt: "", note: expect.stringMatching(/restarted/) });
  expect(st.preJobs[0]).toMatchObject({ phase: "uploaded", note: expect.stringMatching(/restarted/) });
});

// ── Added: the refusal / UNKNOWN paths of the day history ─────────────────────────
const at = (min: number) => new Date(new Date(T).getTime() + min * 60_000).toISOString();
const mv = (id: string, rows: any[]): FqState["moves"][number] =>
  ({ id, at: T, target: "Processing", source: "s", reason: "r", running: false, verifying: false, verifyAt: "", note: "", rows });

// NEGATIVE: a fix-queue ledger row with an action no kind knows is ignored, never miscounted.
test("history: an unknown ledger action is ignored — no row, no count", () => {
  const h = fqDayHistory(day, [led("a", "brand_voice"), led("b", "mystery:thing"), led("c", "onboarding:X")], {}, null);
  expect(h.rows.map(r => r.adID)).toEqual(["c"]);
  expect(h.counts).toEqual({ walk: 1, webhooks: 0, move: 0, pre_onboarding: 0, email: 0 });
});

// NEGATIVE + POSITIVE: two batches moved the same merchant — the NEWEST batch (moves[0]) wins.
test("history: the newest move batch wins the re-check join", () => {
  const st = empty();
  st.moves = [   // newest first, as the hub keeps them
    mv("new", [{ adID: "c", from: "x", target: "Processing", outcome: "sent", why: "", stateBefore: "x", verify: { verdict: "not_moved", state: "Blocked on Safety", at: T } }]),
    mv("old", [{ adID: "c", from: "x", target: "Processing", outcome: "sent", why: "", stateBefore: "x", verify: { verdict: "moved", state: "Processing", at: T } }]),
  ];
  const h = fqDayHistory(day, [led("C", "status:Processing")], null, st);
  expect(h.rows[0].verify).toBe("NOT MOVED — now Blocked on Safety");
});

// NEGATIVE: a move row that was NOT sent never supplies a re-check, even with a verify on it.
test("history: a move row not sent never supplies a re-check", () => {
  const st = empty();
  st.moves = [mv("m", [{ adID: "c", from: "x", target: "Processing", outcome: "state_changed", why: "", stateBefore: "x", verify: { verdict: "moved", state: "Processing", at: T } }])];
  expect(fqDayHistory(day, [led("c", "status:Processing")], null, st).rows[0].verify).toBe("");
});

// NEGATIVE: a walk row with any outcome other than "sent" never supplies a re-check.
test("history: a walk row not 'sent' never supplies a re-check (refused / failed / throttled / skipped / unread)", () => {
  for (const outcome of ["refused", "failed", "throttled", "skipped", "unread"] as const) {
    const st = empty();
    st.run = { id: "r", startedAt: T, running: false, verifying: false, verifyAt: "", note: "",
      rows: [{ adID: "a", key: "ProductIngestion", action: "retrigger_step", outcome, why: "", at: T,
        verify: { verdict: "cleared", why: "x", at: T } as any }] };
    expect(fqDayHistory(day, [led("a", "onboarding:ProductIngestion")], null, st).rows[0].verify, outcome).toBe("");
  }
});

// NEGATIVE: a re-check that came back UNKNOWN reads UNKNOWN, never a pass.
test("history: an UNKNOWN re-check reads UNKNOWN, not cleared", () => {
  const st = empty();
  st.run = { id: "r", startedAt: T, running: false, verifying: false, verifyAt: "", note: "",
    rows: [{ adID: "a", key: "K", action: "retrigger_step", outcome: "sent", why: "", at: T, verify: { verdict: "unknown", why: "summary unread", at: T } as any }] };
  const v = fqDayHistory(day, [led("a", "onboarding:K")], null, st).rows[0].verify;
  expect(v).toMatch(/^UNKNOWN/);
  expect(v).not.toMatch(/CLEARED/);
});

// POSITIVE + NEGATIVE: webhooks rows join the walk's register_webhooks re-check, not a step's.
test("history: webhooks rows join the register_webhooks re-check only", () => {
  const st = empty();
  st.run = { id: "r", startedAt: T, running: false, verifying: false, verifyAt: "", note: "", rows: [
    { adID: "w", key: "", action: "register_webhooks", outcome: "sent", why: "", at: T, verify: { verdict: "cleared", why: "all topics", at: T } as any },
    { adID: "v", key: "WebhookRegistration", action: "retrigger_step", outcome: "sent", why: "", at: T, verify: { verdict: "cleared", why: "step", at: T } as any },
  ] };
  const h = fqDayHistory(day, [led("w", "webhooks"), led("v", "webhooks")], null, st);
  expect(h.rows.find(r => r.adID === "w")).toMatchObject({ kind: "webhooks", what: "Register webhooks", verify: expect.stringMatching(/^CLEARED/) });
  expect(h.rows.find(r => r.adID === "v")!.verify).toBe("");   // a STEP retrigger is not a webhook register
  expect(h.counts.webhooks).toBe(2);
});

// NEGATIVE + POSITIVE: pre-onboarding joins only a SUBMITTED job, only included rows.
test("history: pre-onboarding re-check comes only from a submitted job's included rows", () => {
  const base = { at: T, fileName: "f", path: "x", lightMode: false, note: "", resultsAt: "" };
  const st = empty();
  st.preJobs = [
    { ...base, id: "p2", phase: "uploaded", jobId: "", jobStatus: "", rows: [{ adID: "u", stateBefore: "", included: true, why: "" }] },
    { ...base, id: "p1", phase: "submitted", jobId: "J1", jobStatus: "Running", rows: [
      { adID: "d", stateBefore: "", included: true, why: "" }, { adID: "e", stateBefore: "", included: false, why: "" }] },
  ];
  const h = fqDayHistory(day, [led("d", "pre_onboarding_check"), led("e", "pre_onboarding_check"), led("u", "pre_onboarding_check")], null, st);
  expect(h.rows.find(r => r.adID === "d")!.verify).toBe("job J1 · Running");
  expect(h.rows.find(r => r.adID === "e")!.verify).toBe("");
  expect(h.rows.find(r => r.adID === "u")!.verify).toBe("");
});

// POSITIVE: newest first across ledgers; ties by adID.
test("history: rows are sorted newest first (ledger and email interleaved)", () => {
  const h = fqDayHistory(day, [led("a", "onboarding:K", "fix-queue", at(-30)), led("b", "webhooks", "fix-queue", at(10)), led("c", "status:P", "fix-queue", at(10))],
    { e: { outcome: "SENT", at: at(0), message: "" } }, null);
  expect(h.rows.map(r => r.adID)).toEqual(["b", "c", "e", "a"]);
});

// NEGATIVE: an unread off-waitlist ledger is NOT "nobody mailed" — it is flagged, and lists no emails.
test("history: rfm null ⇒ rfmLedgerRead false and no email rows; {} ⇒ read and empty", () => {
  const unread = fqDayHistory(day, [], null, null);
  expect(unread.rfmLedgerRead).toBe(false);
  expect(unread.rows.filter(r => r.kind === "email")).toEqual([]);
  const read = fqDayHistory(day, [], {}, empty());
  expect(read).toMatchObject({ rfmLedgerRead: true, stateRead: true });
});

// NEGATIVE: an email entry of another day is left out; an unexpected outcome never reads SENT.
test("history: email of another day is left out; a non-SENT outcome reads UNKNOWN", () => {
  const h = fqDayHistory(day, [], {
    old: { outcome: "SENT", at: at(-2 * 24 * 60), message: "" },
    odd: { outcome: "PREVIEW OK" as any, at: at(0), message: "" },
  }, null);
  expect(h.rows.map(r => r.adID)).toEqual(["odd"]);
  expect(h.rows[0].verify).toMatch(/^UNKNOWN/);
});

// NEGATIVE: a pre job caught mid-UPLOAD is failed (no file to submit); other phases untouched.
test("restore: a pre job in 'uploading' ⇒ failed; uploaded / submitted / failed are untouched", () => {
  const job = (id: string, phase: any) => ({ id, at: T, fileName: "f", path: "x", rows: [], phase, lightMode: false, jobId: "", jobStatus: "", note: "", resultsAt: "" });
  const st = empty();
  st.preJobs = [job("a", "uploading"), job("b", "uploaded"), job("c", "submitted"), job("d", "failed")];
  settleRestored(st);
  expect(st.preJobs.map(j => j.phase)).toEqual(["failed", "uploaded", "submitted", "failed"]);
  expect(st.preJobs[0].note).toMatch(/restarted/);
  expect(st.preJobs.slice(1).every(j => j.note === "")).toBe(true);
});

// POSITIVE: a settled (not in-flight) run keeps its note and rows; only its dead timer is cleared.
test("restore: a finished run / batch is not marked stopped, only its verify timer is cleared", () => {
  const st = empty();
  st.run = { id: "r", startedAt: T, running: false, verifying: false, verifyAt: T, rows: [], note: "done" };
  st.moves = [mv("m", [])]; st.moves[0].verifyAt = T;
  settleRestored(st);
  expect(st.run).toMatchObject({ verifyAt: "", note: "done" });
  expect(st.moves[0]).toMatchObject({ verifyAt: "", note: "" });
});

// POSITIVE: the ops day is the LOCAL calendar day.
test("localDay: local calendar date, zero-padded", () => {
  expect(localDay(new Date(2026, 0, 5, 23, 59))).toBe("2026-01-05");
  expect(localDay(new Date(2026, 11, 10, 0, 0))).toBe("2026-12-10");
});

// NEGATIVE: quarantining a day with no file is a no-op, never a throw; it never deletes a file.
test("quarantine: no file ⇒ no-op; a quarantined file keeps its bytes", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fq-q-"));
  expect(() => quarantineFqState(day, dir)).not.toThrow();
  fs.writeFileSync(path.join(dir, `${day}.json`), "{bad");
  quarantineFqState(day, dir);
  const f = fs.readdirSync(dir).find(x => x.includes(".corrupt-"))!;
  expect(fs.readFileSync(path.join(dir, f), "utf8")).toBe("{bad");
});

test("save → load round-trips per local day; a corrupt file throws (never read as empty) and is set aside", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fq-"));
  const now = new Date(T).getTime();
  saveFqState({ run: null, moves: [], preJobs: [] }, now, dir);
  expect(loadFqState(day, dir)).toMatchObject({ day, moves: [] });
  expect(loadFqState("2000-01-01", dir)).toBeNull();
  fs.writeFileSync(path.join(dir, `${day}.json`), "{not json");
  expect(() => loadFqState(day, dir)).toThrow();
  quarantineFqState(day, dir);
  expect(loadFqState(day, dir)).toBeNull();
  expect(fs.readdirSync(dir).some(f => f.includes(".corrupt-"))).toBe(true);
});

// 2026-12-10, ops: "was it done by the tool, or sent automatically?" — every email row says where
// the run was STARTED; an entry written before the field existed says so, never a guess.
test.describe("off-waitlist email — started from", () => {
  const day = localDay(new Date("2026-12-10T19:00:00Z"));
  const at = "2026-12-10T19:00:00Z";
  test("POSITIVE: the 🔎 Ready for Merchant tab and Fix Queue ④ are named", () => {
    const h = fqDayHistory(day, [], {
      a: { outcome: "SENT", at, message: "", source: "rfm-tab", runId: "rfm-1" },
      b: { outcome: "SENT", at, message: "", source: "fix-queue", runId: "rfm-2" },
    }, null);
    const what = new Map(h.rows.map(r => [r.adID, r.what]));
    expect(what.get("a")).toMatch(/started from: 🔎 Ready for Merchant tab/);
    expect(what.get("b")).toMatch(/started from: ✅ Fix Queue ④/);
  });
  test("NEGATIVE: no source (written before the field) or an unknown value ⇒ 'not recorded', never a tab", () => {
    const h = fqDayHistory(day, [], {
      old: { outcome: "SENT", at, message: "" },
      odd: { outcome: "SENT", at, message: "", source: "cron" as never },
    }, null);
    for (const r of h.rows) expect(r.what).toMatch(/not recorded/);
  });
});
