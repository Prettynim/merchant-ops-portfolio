/**
 * tests/midnight-reset.spec.ts — ops, 2026-12-17: "each card should reset daily — not carry over last day's data …
 * reset on midnight". rollDay keeps only work in flight; chains end; a pull from another day drives no card.
 */
import { test, expect } from "@playwright/test";
import * as fs from "fs";
import path from "path";
import { rollDay, staleLoadedDay, localDay } from "../tools/modules/fix-history";

test("at midnight only work in flight survives; finished work leaves Today; active chains end", () => {
  const r = rollDay({
    run: { id: "done", running: false }, runs: [{ id: "a" }, { id: "b" }] as { id: string; running?: boolean }[],
    moves: [{ id: "m1", running: false, verifying: false }, { id: "m2", running: false, verifying: true }],
    preJobs: [{ id: "p1", phase: "submitted" }, { id: "p2", phase: "uploading" }],
    chains: [{ id: "c1", status: "waiting" }, { id: "c2", status: "done" }],
    runBusy: x => !!x.running, moveBusy: m => !!(m.running || m.verifying),
    preBusy: p => p.phase === "uploading" || p.phase === "submitting", chainActive: c => c.status === "waiting",
  });
  expect(r.run).toBeNull();
  expect(r.runs).toEqual([]);
  expect(r.moves.map(m => m.id)).toEqual(["m2"]);
  expect(r.preJobs.map(p => p.id)).toEqual(["p2"]);
  expect(r.chainsEnded.map(c => c.id)).toEqual(["c1"]);
  expect(r.carried).toBe(2);
  const busy = rollDay({ run: { running: true }, runs: [], moves: [], preJobs: [], chains: [],
    runBusy: x => x.running, moveBusy: () => false, preBusy: () => false, chainActive: () => false });
  expect(busy.run).toEqual({ running: true });          // a send in flight is never cut off
});

test("a pull loaded on another local day is stale; today's or none is not", () => {
  const now = Date.parse("2026-12-18T09:00:00");
  expect(staleLoadedDay(0, now)).toBe("");
  expect(staleLoadedDay(Date.parse("2026-12-18T00:05:00"), now)).toBe("");
  expect(staleLoadedDay(Date.parse("2026-12-17T23:50:00"), now)).toBe(localDay(Date.parse("2026-12-17T23:50:00")));
});

test("the server wires it: a minute tick, Today and the review refuse yesterday's pull", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "tools", "modules", "mcp-validation.ts"), "utf8");
  expect(src).toMatch(/setInterval\(\(\) => \{ try \{ fqMidnightCheck\(\); \}/);
  expect(src).toMatch(/if \(stale\) \{ jsonRes\(res, 200, \{ loaded: false, staleDay: stale/);
  expect(src).toMatch(/if \(staleLoadedDay\(lastParsedAt\)\) \{ jsonRes\(res, 409,/);
});
