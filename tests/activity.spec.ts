/**
 * tests/activity.spec.ts — second UX review, 2026-12-18 (ops: "make sure it explained while run any progress or
 * processed"). The dock read "A pull is running — live_list" at a fixed 50%; nothing said what a finished run did.
 */
import { test, expect } from "@playwright/test";
import { nextActivity, activityLine, probeTally, etaOf, etaText, failureAction, RUN_STEPS, type Activity } from "../tools/modules/activity";

const T0 = Date.parse("2026-12-18T10:00:00Z");
const at = (s: number) => T0 + s * 1000;

test("a pull walks Step k of N with real counts, an ETA from its own rate, and says what comes next", () => {
  let a: Activity | null = null;
  a = nextActivity(a, { type: "live_list", loaded: 500, total: 4849 }, at(0), "MCP Only pull");
  expect(a).toMatchObject({ stepNo: 1, steps: RUN_STEPS.length, done: 500, total: 4849, pct: 10, state: "running", writes: false });
  a = nextActivity(a, { type: "live_progress", done: 0, total: 160 }, at(10));
  a = nextActivity(a, { type: "live_progress", done: 40, total: 160 }, at(30));
  expect(a).toMatchObject({ stepKey: "readiness", stepNo: 2, done: 40, pct: 25, etaSec: 60, startedAt: at(0), stepStartedAt: at(10) });
  expect(activityLine(a!)).toBe("MCP Only pull (reads only) · Step 2 of 6: Reading each merchant's readiness · 40 / 160 · about 1 min left · Next: sort the merchants into scope");
  a = nextActivity(a, { type: "parsed", inScope: 132 }, at(40));
  expect(activityLine(a!)).toContain("Step 3 of 6: Sorting into scope (state · eligibility · safety) — 132 in scope");
  a = nextActivity(a, { type: "index_row", index: 66, total: 132 }, at(60));
  expect(a).toMatchObject({ stepNo: 4, pct: 50, title: "MCP Only pull" });
  a = nextActivity(a, { type: "unrelated" }, at(61));
  expect(a!.stepNo).toBe(4);
});

test("finished: the summary stays, the storefront answers are added, and Next says what to do", () => {
  let a = nextActivity(null, { type: "index_row", index: 1, total: 2 }, at(0), "MCP Only pull");
  a = nextActivity(a, { type: "index_done", summary: "MCP Only — 132 in scope read · 3 Product Index failed" }, at(5));
  expect(a).toMatchObject({ state: "done", pct: 100, summary: "MCP Only — 132 in scope read · 3 Product Index failed" });
  a = nextActivity(a, { type: "auto_probe", running: true, step: "JS Unknown", done: [] }, at(6));
  expect(activityLine(a!)).toContain("Step 6 of 6: Checking storefronts in a browser (read only) — JS Unknown");
  expect(a!.pct).toBeNull();                                         // unknown count: no made-up percent
  a = nextActivity(a, { type: "auto_probe", running: false, done: ["JS Unknown: 1 down · 4 up · 0 to review"] }, at(9));
  expect(a!.state).toBe("done");
  expect(activityLine(a!)).toBe("MCP Only pull finished · storefronts: JS Unknown: 1 down · 4 up · 0 to review");
});

test("a failed run says why and the one thing to do; a cancel says what stays UNKNOWN", () => {
  const f = nextActivity(null, { type: "error", fatal: true, message: "Authentication/Debugging Port Connection Failed: TimeoutError: browserType.connectOverCDP" }, at(0), "MCP Only pull");
  expect(f).toMatchObject({ state: "failed" });
  expect(f!.action).toMatch(/debug Chrome is not running/);
  // any error ends a RUNNING run; outside a run only a fatal one counts
  const running = nextActivity(null, { type: "index_row", index: 1, total: 9 }, at(0), "Re-read");
  expect(nextActivity(running, { type: "error", message: "boom" }, at(1))!.state).toBe("failed");
  expect(nextActivity(null, { type: "error", message: "boom" }, at(1))).toBeNull();
  const c = nextActivity(running, { type: "index_cancelled" }, at(2));
  expect(c!.summary).toMatch(/cancelled — what was not read stays UNKNOWN/);
  expect(failureAction("whatever")).toMatch(/Open the Log/);
});

test("storefront tally names down / up / review and what was not checked; ETA only when there is a rate", () => {
  expect(probeTally(["INACCESSIBLE", "ACCESSIBLE", "ACCESSIBLE", "REVIEW"], 6)).toBe("1 down · 2 up · 1 to review · 2 not checked (UNKNOWN)");
  expect(probeTally(null, 3)).toBe("3 not checked (UNKNOWN)");
  expect(etaOf(2, 100, at(0), at(60))).toBeNull();
  expect(etaOf(50, 100, at(0), at(2))).toBeNull();
  expect(etaOf(50, 100, at(0), at(50))).toBe(50);
  expect([etaText(30), etaText(600), etaText(4000)]).toEqual(["under a minute", "about 10 min", "about 1 h 7 min"]);
});

// 2026-12-18 (ops: "Progress bar can truncate all of texts — check / Log / Ctrl K"). The dock is two short lines: the
// head says what runs and where; the sub puts the count and time left FIRST (they were the first thing cut); the
// Details panel lists every field in full. Same facts as activityLine.
test("dock parts: head = run + step; sub leads with count and ETA; rows carry every field, Next included", async () => {
  const { activityParts, checkParts, checkStart, checkEnd } = await import("../tools/modules/activity");
  let a = nextActivity(null, { type: "live_list", loaded: 500, total: 4849 }, at(0), "MCP Only pull");
  a = nextActivity(a, { type: "live_progress", done: 0, total: 160 }, at(10));
  a = nextActivity(a, { type: "live_progress", done: 40, total: 160 }, at(30));
  const p = activityParts(a!);
  expect(p.head).toBe("MCP Only pull · Step 2 of 6");
  expect(p.sub).toBe("40 / 160 · about 1 min left · Reading each merchant's readiness");
  expect(p.rows.map(r => r[0])).toEqual(["Run", "Step", "Progress", "Time left", "Next", "Started"]);
  expect(p.rows.find(r => r[0] === "Next")![1]).toBe("sort the merchants into scope");
  expect(p.rows.find(r => r[0] === "Run")![1]).toMatch(/reads only, nothing is written/);
  // no count yet: said in words, never a made-up percent
  const b = nextActivity(null, { type: "live_list" }, at(0), "MCP Only pull");
  expect(activityParts(b!).rows.find(r => r[0] === "Progress")![1]).toMatch(/count not known yet/);
  // finished: the summary is the head, the action (if any) the sub
  const d = nextActivity(nextActivity(null, { type: "index_row", index: 1, total: 2 }, at(0), "MCP Only pull"),
    { type: "index_done", summary: "MCP Only — 132 in scope read" }, at(5));
  expect(activityParts(d!)).toMatchObject({ head: "MCP Only — 132 in scope read" });
  expect(activityParts(d!).rows[1]).toEqual(["Result", "MCP Only — 132 in scope read"]);
  // a check
  const c = checkEnd(checkStart("reread", 3, at(0)), true, "3 re-read · 1 changed", "Reload Today", at(9));
  expect(checkParts(c)).toMatchObject({ head: "Re-read: 3 re-read · 1 changed", sub: "Reload Today" });
});

import { checkStart, checkLine, checkParts } from "../tools/modules/activity";
test("a running storefront check says N of M done once it has answered any (2026-12-19: 35 min of 'running · 59')", () => {
  const t = checkStart("store_suspects", 59, new Date(2026, 11, 19, 11, 59).getTime());
  expect(checkLine(t)).toContain("· 59 · running since 11:59");
  const p = { ...t, done: 23 };
  expect(checkLine(p)).toContain("· 23 of 59 done · running since 11:59");
  expect(checkParts(p).sub).toMatch(/^23 of 59 done · reads only/);
  expect(checkParts(p).rows).toContainEqual(["Done", "23"]);
});
