/**
 * tests/check-progress.spec.ts — the progress-card leftovers of the second UX review (2026-12-18):
 *  · Re-read, DONE check and the storefront checks said their answer only in the Log → a CheckTask on the dock
 *  · a single send waiting for its re-check was on no card → its own Running card with the time it turns UNKNOWN
 *  · "cleared" vs Resolved was unexplained → Today says what Resolved is not
 */
import { test, expect } from "@playwright/test";
import { checkStart, checkEnd, checkLine, dockSource } from "../tools/modules/activity";
import { todayModel } from "../tools/public/app/triage.mjs";   // static, as redesign-board.spec.ts loads it
import path from "path";
import { pathToFileURL } from "url";

// Loaded the way the other board specs load them (a static import of board.mjs breaks their dynamic import in the same worker).
const importEsm = new Function("u", "return import(u)") as (u: string) => Promise<any>;
const APP = path.join(__dirname, "..", "tools", "public", "app");
const mod = (f: string) => importEsm(pathToFileURL(path.join(APP, f)).href);

const T0 = Date.parse("2026-12-18T10:00:00Z");

test("a check says it is running, then what it found; a failure says why and what to do", () => {
  const t = checkStart("js_unknown", 12, T0);
  expect(checkLine(t)).toMatch(/^Storefront check — JS Unknown \(reads only\) · 12 · running since \d\d:\d\d — the answer shows here when it ends$/);
  const done = checkEnd(t, true, "2 down · 9 up · 1 to review", "the DOWN ones are on Today", T0 + 60_000);
  expect(checkLine(done)).toBe("Storefront check — JS Unknown: 2 down · 9 up · 1 to review — the DOWN ones are on Today");
  const bad = checkEnd(checkStart("done_check", 3, T0), false, "not run — debug Chrome not reachable", "start it from Run", T0);
  expect(bad.state).toBe("failed");
  expect(checkLine(bad)).toContain("DONE check: not run — debug Chrome not reachable — start it from Run");
});

test("the dock: a running run wins, then a running check, then whichever ENDED last — the run's summary is never lost", () => {
  const run = { state: "done" as const, endedAt: T0 };
  expect(dockSource({ state: "running" }, { state: "running" })).toBe("activity");
  expect(dockSource(run, { state: "running" })).toBe("check");
  expect(dockSource(run, { state: "done", endedAt: T0 + 1 })).toBe("check");
  expect(dockSource({ state: "done", endedAt: T0 + 2 }, { state: "done", endedAt: T0 + 1 })).toBe("activity");   // a newer run comes back
  expect(dockSource(null, null)).toBeNull();
});

test("Running: a send with no re-check and no card of its own gets one, with the time it turns into 'couldn't tell'", async () => {
  const { laneModel, RUNNING_GRACE_MIN } = await mod("board.mjs");
  const now = Date.now(), at = new Date(now - 5 * 60_000).toISOString();
  const lm = laneModel({ b: { review: [], person: [] }, other: null, fails: null, run: { chains: [] }, now,
    hist: { rows: [{ kind: "walk", adID: "sample-store.example", what: "Retrigger MetadataUpdate", verify: "", at }] } });
  const card = lm.lanes.running.find((c: { id: string }) => c.id === "waiting");
  expect(card.title).toBe("1 sent — waiting for the re-check");
  const until = new Date(Date.parse(at) + RUNNING_GRACE_MIN * 60_000);
  expect(card.items[0].text).toContain(`couldn't tell after ${until.toTimeString().slice(0, 5)}`);
  expect(lm.counts.running).toBe(1);
  // Covered by a sending card already ⇒ not twice.
  const run = { chains: [], run: { id: "r", running: false, verifying: false, verifyAt: at, rows: [{ adID: "sample-store.example", outcome: "sent", why: "", key: "MetadataUpdate" }] } };
  const lm2 = laneModel({ b: { review: [], person: [] }, other: null, fails: null, run, now, hist: { rows: [{ kind: "walk", adID: "sample-store.example", what: "x", verify: "", at }] } });
  expect(lm2.lanes.running.some((c: { id: string }) => c.id === "waiting")).toBe(false);
});

test("Today says what Resolved is NOT: left the pull, now by design, no longer merchant-side", () => {
  const m = todayModel({ ready: true, baselineKnown: true, baselineDay: "2026-12-17", asOf: "2026-12-18", newToday: [], carried: [], resolved: [],
    left: [{}, {}, {}], byDesignNow: 4, fireNow: [], held: [], notIndexed: 0, merchantBlocked: { newToday: 0, carried: 1, resolved: 2 } });
  expect(m.notResolved).toBe("Resolved = blocked at the baseline, read today in scope and clean. Not counted: 3 not in today's in-scope list (left the pull or out of scope)"
    + " · 4 Enrichment Stage 2 below Live (by design now — nothing was fixed) · 2 no longer merchant-side (above).");
  expect(m.mb).toContain("2 no longer merchant-side (not in Resolved)");
  expect(m.kpis[0].label).toBe("New since the baseline");
  expect(todayModel({ ready: true, baselineKnown: false, asOf: "x", newToday: [], carried: [], resolved: [], fireNow: [], held: [], notIndexed: 0 }).notResolved).toBe("");
});
