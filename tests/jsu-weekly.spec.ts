/**
 * tests/jsu-weekly.spec.ts — 2026-12-30, ops: "Any JS Unknown case, need to run dbonboarding > Product Ingestion 1 per week to
 * see if status changes — I do not want this appeared every time" · "if JS unknown still no change after retrigger then we need
 * send this to Blocked on Merchant as JS unknown".
 */
import { test, expect } from "@playwright/test";
import { jsuWeeklyNext, JSU_WEEKLY_DAYS, JSU_WEEKLY_LEDGER, MANUAL_KEY, MANUAL_LEDGER, MANUAL_STEP_ACTIONS, isManualAction } from "../tools/modules/fix-manual-rules";
import { fireLedgerAction } from "../tools/modules/fix-history";
import type { PiRow } from "../tools/modules/product-index";

const NOW = Date.parse("2026-12-30T18:00:00Z"), H = 3_600_000, D = 24 * H;
const at = (ms: number) => new Date(ms).toISOString();
const pi = (steps: { status: string; endAt?: string }[] = []): PiRow =>
  ({ adID: "sample-store.example", verdict: "ok", allSteps: steps.map(s => ({ stepName: "ProductIngestion", ...s })) } as unknown as PiRow);

test("once a week: All Advertiser Configs, then Product Ingestion; hidden while it runs", () => {
  expect(jsuWeeklyNext(pi(), "", "", 0, NOW)).toMatchObject({ kind: "due", key: "CosmosDBOnboarding", why: expect.stringMatching(/no weekly retrigger on record/) });
  expect(jsuWeeklyNext(pi(), at(NOW - (JSU_WEEKLY_DAYS + 1) * D), at(NOW - JSU_WEEKLY_DAYS * D), 0, NOW)).toMatchObject({ kind: "due", key: "CosmosDBOnboarding" });
  const started = at(NOW - 2 * H);
  expect(jsuWeeklyNext(pi(), started, at(NOW - 3 * D), 0, NOW)).toMatchObject({ kind: "due", key: "ProductIngestion" });
  const ing = at(NOW - H);
  expect(jsuWeeklyNext(pi([{ status: "Completed", endAt: at(NOW - 2 * D) }]), started, ing, 0, NOW).kind).toBe("waiting");
  expect(jsuWeeklyNext(pi([{ status: "Failed", endAt: at(NOW - 30 * 60_000) }]), started, ing, 0, NOW).kind).toBe("failed");
});

test("no change after the cycle ⇒ Blocked on Merchant — only when the pull read the flag AFTER Product Ingestion completed", () => {
  const started = at(NOW - 2 * D), ing = at(NOW - 2 * D + H), done = NOW - 2 * D + 2 * H;
  const r = pi([{ status: "Completed", endAt: at(done) }]);
  expect(jsuWeeklyNext(r, started, ing, done - H, NOW)).toMatchObject({ kind: "waiting", why: expect.stringMatching(/judged on the next pull/) });
  expect(jsuWeeklyNext(r, started, ing, 0, NOW).kind).toBe("waiting");   // pull time unknown: never a move
  expect(jsuWeeklyNext(r, started, ing, NOW - H, NOW)).toMatchObject({ kind: "move", why: expect.stringMatching(/^JS Unknown — IsJSEnabled still blank/) });
});

test("unread ⇒ UNKNOWN, nothing offered; ledger and key wiring", () => {
  expect(jsuWeeklyNext(undefined, "", "", 0, NOW).kind).toBe("unknown");
  expect(jsuWeeklyNext({ adID: "x", verdict: "unknown" } as unknown as PiRow, "", "", 0, NOW).kind).toBe("unknown");
  expect(isManualAction("jsu_weekly")).toBe(true);
  expect(MANUAL_STEP_ACTIONS).toContain("jsu_weekly");
  expect(MANUAL_KEY.jsu_weekly).toBe("CosmosDBOnboarding");
  expect(MANUAL_LEDGER.jsu_weekly).toBe(JSU_WEEKLY_LEDGER);
  expect(fireLedgerAction({ action: "jsu_weekly", key: "ProductIngestion" } as never)).toBe("onboarding:ProductIngestion");
});
