/**
 * tests/send-follow.spec.ts — ops, 2026-12-17: "minimize, auto-close when completed, and if failed then remain — so we
 * can keep adding work". finishOf / finishLine (board.mjs) decide it from sendProgress's answer only. And a send that
 * sent NOTHING (two Store Unavailable moves when the debug Chrome would not attach) reads "Not sent", in red — it read
 * "Finished — …" and looked done.
 */
import { test, expect } from "@playwright/test";
import path from "path";
import { pathToFileURL } from "url";

const importEsm = new Function("u", "return import(u)") as (u: string) => Promise<any>;
const B = () => importEsm(pathToFileURL(path.join(__dirname, "..", "tools", "public", "app", "board.mjs")).href);
const at = new Date(Date.now() - 5000).toISOString();

test("finishOf: running · clean · attention — and never 'clean' for a send the sheet does not follow", async () => {
  const { finishOf } = await B();
  const p = (final: boolean, rows: { outcome: string; verdict?: string }[], tone = "ok") => ({ final, tone, rows, headline: "" });
  expect(finishOf(p(false, []))).toBe("running");
  expect(finishOf(p(true, [{ outcome: "sent", verdict: "cleared" }, { outcome: "sent", verdict: "pending_result" }]))).toBe("clean");
  expect(finishOf(p(true, [{ outcome: "sent", verdict: "moved" }]))).toBe("clean");
  for (const bad of [{ outcome: "sent", verdict: "still_missing" }, { outcome: "sent", verdict: "failed_now" }, { outcome: "sent", verdict: "unknown" },
    { outcome: "refused", verdict: "" }, { outcome: "throttled", verdict: "" }, { outcome: "unread", verdict: "" }, { outcome: "UNKNOWN", verdict: "" },
    { outcome: "sent", verdict: "not_moved" }])
    expect(finishOf(p(true, [{ outcome: "sent", verdict: "cleared" }, bad])), JSON.stringify(bad)).toBe("attention");
  expect(finishOf(p(true, [], "bad"))).toBe("attention");
  expect(finishOf(p(true, []), "mf_run")).toBe("untracked");
  expect(finishOf(p(true, []), "rfm_list")).toBe("untracked");
});

test("a move or a walk send that sent NOTHING is 'Not sent — <reason>' in red (it read 'Finished')", async () => {
  const { sendProgress, finishOf } = await B();
  const why = "Could not attach to the debug Chrome on https://example.invalid within 20s (tried twice) — launch it";
  const mv = sendProgress({ kind: "move", at, moveId: "mv-1" }, { moves: [{ id: "mv-1", running: false, verifying: false, verifyAt: "", note: why, rows: [] }] });
  expect(mv).toMatchObject({ final: true, tone: "bad", headline: `Not sent — ${why}` });
  expect(finishOf(mv, "move")).toBe("attention");
  const run = sendProgress({ kind: "walk", at, jobId: "j1" }, { run: { jobId: "j1", running: false, verifying: false, verifyAt: "", note: why, rows: [] }, runs: [] });
  expect(run).toMatchObject({ final: true, tone: "bad" });
  expect(run.headline).toMatch(/^Not sent — Could not attach/);
  // A real move: MOVED is clean.
  const ok = sendProgress({ kind: "move", at, moveId: "mv-2" }, { moves: [{ id: "mv-2", running: false, verifying: false, verifyAt: "", note: "",
    rows: [{ adID: "a", outcome: "sent", why: "", verify: { verdict: "moved", state: "Store Unavailable", at } }] }] });
  expect(finishOf(ok, "move")).toBe("clean");
});

test("finishLine: one line with what happened", async () => {
  const { finishLine } = await B();
  expect(finishLine("Retrigger next steps", { rows: [{ outcome: "sent", verdict: "cleared" }, { outcome: "sent", verdict: "cleared" }] }))
    .toBe("Retrigger next steps — 2 sent · 2 cleared");
  expect(finishLine("Move to Store Unavailable", { rows: [{ outcome: "sent", verdict: "moved" }, { outcome: "sent", verdict: "not_moved" }] }))
    .toBe("Move to Store Unavailable — 2 sent · 1 cleared · 1 need a look");
});
