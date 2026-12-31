/**
 * The "still to develop (ours)" items of the open pain points. P1 (docs/MERCHANTPORTAL-GAPS-AND-HUB.md): "days failing per merchant on the Test Failed sheet". parseTestStreak reads the
 * run's own "Tests finished:" comments, newest first; the status-change line is a mirror (a FAIL there is not counted
 * twice, a PASS there ends the streak). An unreadable result ends it as a LOWER bound; nothing read is UNKNOWN.
 */
import { test, expect } from "@playwright/test";
import { parseTestStreak, testStreakLabel } from "../tools/modules/product-index";

const fin = (verdict: string, at: string) => ({ user: "tests_finished_notification_processor", text: `Tests finished: ${verdict} (session: 1a2b3c4d-0000)`, timestamp: at });
const mirror = (verdict: string, at: string) => ({ user: "tests_finished_notification_processor", text: `Status changed from "Processing" to "Bug Fixing" (tests_finished_${verdict})`, timestamp: at });
const other = (at: string) => ({ user: "someone", text: "Enrichment triggered manually", timestamp: at });
const NOW = Date.parse("2026-12-18T12:00:00Z");

test("three fails after a pass: since the oldest fail, last pass named; the mirror line is not counted twice", () => {
  const s = parseTestStreak([fin("fail", "2026-12-17T10:00:00Z"), mirror("fail", "2026-12-17T10:00:01Z"), other("2026-12-12T00:00:00Z"),
    fin("fail", "2026-12-10T10:00:00Z"), fin("FAIL", "2026-12-01T10:00:00Z"), fin("pass", "2026-11-30T10:00:00Z"), fin("fail", "2026-11-01T00:00:00Z")]);
  expect(s).toEqual({ fails: 3, since: "2026-12-01T10:00:00Z", lastPassAt: "2026-11-30T10:00:00Z", endedBy: "pass" });
  expect(testStreakLabel(s, NOW)).toBe("2026-12-01 · 17 d · 3 failed in a row · last pass 2026-11-30");
});

test("never passed; an unreadable older result makes it a lower bound; a mirror PASS ends the streak", () => {
  const never = parseTestStreak([fin("fail", "2026-12-15T00:00:00Z"), fin("fail", "2026-12-05T00:00:00Z")]);
  expect(testStreakLabel(never, NOW)).toBe("2026-12-05 · 13 d · 2 failed in a row · never passed (as far as the Discussion shows)");
  const lower = parseTestStreak([fin("fail", "2026-12-15T00:00:00Z"),
    { user: "tests_finished_notification_processor", text: "Tests finished: error (timeout)", timestamp: "2026-12-10T00:00:00Z" }]);
  expect(lower?.endedBy).toBe("unreadable");
  expect(testStreakLabel(lower, NOW)).toMatch(/≥ 3 d · ≥ 1 failed in a row · an older result is unreadable — may be longer/);
  expect(parseTestStreak([fin("fail", "2026-12-15T00:00:00Z"), mirror("pass", "2026-12-14T00:00:00Z"), fin("fail", "2026-12-01T00:00:00Z")]))
    .toMatchObject({ fails: 1, endedBy: "pass", lastPassAt: "2026-12-14T00:00:00Z" });
});

test("UNKNOWN, never 0: unread Discussion, newest run a pass, or no test at all", () => {
  expect(parseTestStreak(null)).toBeUndefined();
  expect(parseTestStreak([fin("pass", "2026-12-15T00:00:00Z"), fin("fail", "2026-12-01T00:00:00Z")])).toBeUndefined();
  expect(parseTestStreak([mirror("pass", "2026-12-16T00:00:00Z"), fin("fail", "2026-12-15T00:00:00Z")])).toBeUndefined();   // a newer pass wins
  expect(parseTestStreak([other("2026-12-01T00:00:00Z")])).toBeUndefined();
  expect(testStreakLabel(undefined, NOW)).toBe("UNKNOWN — no failed run read in the Discussion");
});

// P2 (same doc): "attribute each discarded trigger to its source". Grouped by the Discussion poster; a trigger the hub's
// ledger shows it sent (within the discard window) is counted as the hub's; *_processor is automation; no poster is UNKNOWN.
test("discarded triggers by sender: person / hub / automation / UNKNOWN, most first", async () => {
  const { discardedBySender } = await import("../tools/modules/product-index");
  const d = (user: string, at: string) => ({ at, user, step: "Enrichment", reason: "already_triggered", skipAt: at });
  const s = discardedBySender([d("jdoe", "2026-12-10T10:00:00Z"), d("jdoe", "2026-12-11T10:00:00Z"), d("jdoe", "2026-12-12T10:00:00Z"),
    d("enrichment_processor", "2026-12-13T10:00:00Z"), d("", "2026-12-14T10:00:00Z")],
    ["2026-12-11T10:01:00Z", "2026-12-20T00:00:00Z"]);   // one hub send 60 s after a trigger; one far away
  expect(s).toBe("jdoe ×3 (1 from the hub) · enrichment_processor ×1 (automation) · UNKNOWN (no poster) ×1");
  expect(discardedBySender([], [])).toBe("");
});

// P3 (same doc): "Live-without-enrichment count with age" + "Ready list for Engineering". Age from the last enrichment
// status time (Readiness first, then the onboarding step); no time is UNKNOWN, never "< 1 d".
test("Live Without Enrichment: age in whole days and its bucket; no timestamp is UNKNOWN", async () => {
  const { enrichmentAgeDays, enrichAgeBucket } = await import("../tools/modules/product-index");
  const now = Date.parse("2026-12-18T12:00:00Z");
  const row = (o: Record<string, string>) => o as never;
  expect(enrichmentAgeDays(row({ readinessEnrichmentAt: "2026-12-10T12:00:00Z", enrichmentStage2At: "2026-01-01T00:00:00Z" }), now)).toBe(8);
  expect(enrichmentAgeDays(row({ enrichmentStage2At: "2026-12-18T06:00:00Z" }), now)).toBe(0);
  expect(enrichmentAgeDays(row({}), now)).toBeUndefined();
  expect(enrichmentAgeDays(undefined, now)).toBeUndefined();
  expect([0, 1, 6, 7, 29, 30, undefined].map(enrichAgeBucket))
    .toEqual(["< 1 d", "1–7 d", "1–7 d", "7–30 d", "7–30 d", "> 30 d", "UNKNOWN (no timestamp)"]);
});

// P1 "evidence beside each failure" (2026-12-19): did a fix land AFTER the failing test? newestFix is the Bug Fixing
// worklist's own rule (one rule, two surfaces); a test run is not a fix; an unread Discussion is UNKNOWN, never "no fix".
test("Changed After Last Test?: a later fix ⇒ re-run; an older fix or none ⇒ investigate; no test time or unread ⇒ UNKNOWN", async () => {
  const { newestFix, changedAfterTestLabel } = await import("../tools/modules/bug-fixing");
  const led = [{ ts: "2026-12-10T08:00:00Z", action: "onboarding:MetadataUpdate" }];
  const man = [{ at: "2026-12-16T09:00:00Z", user: "ops", step: "", text: "Validation tests triggered manually" },
    { at: "2026-12-12T09:00:00Z", user: "ops", step: "WebhookRegistration", text: "WebhookRegistration triggered manually" }];
  const fix = newestFix(led, man);
  expect(fix).toEqual({ at: "2026-12-12T09:00:00Z", what: "WebhookRegistration (Discussion, ops)" });   // the test run is skipped
  expect(changedAfterTestLabel("2026-12-11T00:00:00Z", fix, true)).toMatch(/^YES — 2026-12-12 09:00 WebhookRegistration .* re-run the test first$/);
  expect(changedAfterTestLabel("2026-12-13T00:00:00Z", fix, true)).toMatch(/^No — last fix 2026-12-12 09:00 .* investigate$/);
  expect(changedAfterTestLabel("2026-12-13T00:00:00Z", undefined, true)).toBe("No — no fix on record → investigate");
  expect(changedAfterTestLabel("2026-12-13T00:00:00Z", undefined, false)).toMatch(/^UNKNOWN — Discussion not read/);
  expect(changedAfterTestLabel("", fix, true)).toBe("UNKNOWN — the test has no time");
  expect(newestFix([], undefined)).toBeUndefined();
  // The hub's own Trigger tests send is a test run too — never a fix (it would make a failing test read "re-run").
  expect(newestFix([{ ts: "2026-12-18T00:00:00Z", action: "test_trigger" }], man)).toEqual(fix);
});
