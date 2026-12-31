/**
 * archive/tests/case-log.spec.ts — the case log's own rules, moved out of tests/export-scope.spec.ts
 * when the case log was retired (2026-12-11, archive/README.md). Not run by `npm run test:unit`.
 * Rule kept for the record: a merchant still in the pull but out of scope closed as Deferred,
 * never Upgraded to BA.
 */
import { test, expect } from "@playwright/test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { PiRow } from "../../tools/modules/product-index";
import { snapshotCaseLog, loadCaseLog, latestByMerchant } from "../tools/modules/case-log";

// Uses a temp CASE_LOG_PATH per test so the real tools/data/case-log.csv is never written.
test.describe("case log — leaving the main scope is NOT an upgrade to BA", () => {
  let file = "";
  const prev = process.env.CASE_LOG_PATH;
  test.beforeEach(() => {
    file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "case-log-")), "case-log.csv");
    process.env.CASE_LOG_PATH = file;
  });
  test.afterEach(() => {
    if (prev === undefined) delete process.env.CASE_LOG_PATH; else process.env.CASE_LOG_PATH = prev;
  });

  // PiRows for the merchants the index run actually scanned.
  const piRow = (adID: string): PiRow => ({ adID, verdict: "failed", statusLabel: "Failed", errorDetails: "", failedSteps: [] } as PiRow);

  // now-bug-fixing is still in the pull (has a state) but was not scanned ⇒ Deferred;
  // left-the-pull has no state at all ⇒ the only one that may read Upgraded to BA.
  test("still in the pull but now Bug Fixing → Deferred; gone from the pull → Upgraded to BA", () => {
    const open = (m: string) => `${m},2026-09-01T10:00:00,2026-09-01T10:00:00,Open`;
    fs.writeFileSync(file, ["Merchant_ID,Case_Created_Timestamp,Case_Status_Timestamp,Current_Status",
      open("live-1"), open("live-2"), open("live-3"), open("now-bug-fixing"), open("left-the-pull")].join("\r\n") + "\r\n");
    const state: Record<string, string> = { "live-1": "Shipped", "live-2": "Shipped", "live-3": "Flighting", "now-bug-fixing": "Bug Fixing" };

    // The index run only scans the main scope now — the Bug Fixing merchant is not in `results`.
    const s = snapshotCaseLog(["live-1", "live-2", "live-3"].map(piRow), new Date("2026-09-11T12:00:00"), ad => state[ad] ?? "");

    const latest = latestByMerchant(loadCaseLog());
    expect(latest.get("now-bug-fixing")!.status).toBe("Deferred");
    expect(latest.get("left-the-pull")!.status).toBe("Upgraded to BA");
    expect(latest.get("live-1")!.status).toBe("Open");
    expect(s.deferred).toBe(1);
    expect(s.graduated).toBe(1);
  });

  // Same for a Shipped merchant dropped from the scan by eligibility: Deferred, not graduated.
  test("a LIVE merchant still in the pull but no longer scanned (now NotEligible) is Deferred, never Upgraded to BA", () => {
    const open = (m: string) => `${m},2026-09-01T10:00:00,2026-09-01T10:00:00,Open`;
    fs.writeFileSync(file, ["Merchant_ID,Case_Created_Timestamp,Case_Status_Timestamp,Current_Status",
      open("live-1"), open("live-2"), open("live-3"), open("shipped-now-not-eligible")].join("\r\n") + "\r\n");
    const state: Record<string, string> = { "live-1": "Shipped", "live-2": "Shipped", "live-3": "Flighting", "shipped-now-not-eligible": "Shipped" };
    const s = snapshotCaseLog(["live-1", "live-2", "live-3"].map(piRow), new Date("2026-09-11T12:00:00"), ad => state[ad] ?? "");
    expect(latestByMerchant(loadCaseLog()).get("shipped-now-not-eligible")!.status).toBe("Deferred");
    expect(s.graduated).toBe(0);
  });

  // Guard on the guard: the env override really points away from tools/data.
  test("the real case log is never touched by this spec", () => {
    expect(process.env.CASE_LOG_PATH).toBe(file);
    expect(file).not.toContain(path.join("tools", "data"));
  });
});
