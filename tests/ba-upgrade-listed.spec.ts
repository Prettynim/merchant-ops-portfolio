/**
 * tests/ba-upgrade-listed.spec.ts — "Upgraded to BA" counts only adIDs NOT LISTED in the latest run (2026-12-28, live:
 * the Daily Report said 887 upgraded; 876 were MCP merchants the new MCP Only scope reads with a blank EnrichmentStage2,
 * where the morning roster had them as a carved-out state — every one was still on the MCP list).
 */
import { test, expect } from "@playwright/test";
import * as fs from "fs";
import * as path from "path";
import { DATA_DIR } from "../tools/modules/shared";
import { withSnapshotNs, snapshotIndexRoster, computeDailyDiff, computeOvernightDiff } from "../tools/modules/index-snapshot";

const NS = `__test_ba_listed_${process.pid}`;
const dir = path.join(DATA_DIR, "index-snapshots", NS);

test("a listed merchant with a blank Stage 2 is not an upgrade; an adID gone from the list is", () => {
  fs.rmSync(dir, { recursive: true, force: true });
  try {
    withSnapshotNs(NS, () => {
      // Yesterday: a carved-out state (PlatformExcluded), a read merchant, one that will really leave.
      snapshotIndexRoster({ kept: "PlatformExcluded", read: "Completed", gone: "NotStarted" }, {}, new Date("2020-03-01T18:00:00"));
      // Today, morning: the same roster; evening: the new scope reads "kept" with a blank Stage 2, "gone" is not listed.
      snapshotIndexRoster({ kept: "PlatformExcluded", read: "Completed", gone: "NotStarted" }, {}, new Date("2020-03-02T08:00:00"));
      snapshotIndexRoster({ kept: "", read: "Completed" }, {}, new Date("2020-03-02T18:00:00"));
      const od = computeOvernightDiff("2020-03-02");
      expect(od.hasData).toBe(true);
      expect(od.baUpgrade).toBe(1);
      const dd = computeDailyDiff("2020-03-02");
      expect(dd.baUpgrade).toBe(1);
      expect(dd.baUpgradeIds).toEqual(["gone"]);
    });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("baselineReadIds: a carved-out row (PlatformExcluded) was not read; a blank Stage 2 row was", async () => {
  const { baselineReadIds } = await import("../tools/modules/index-snapshot");
  fs.rmSync(dir, { recursive: true, force: true });
  try {
    withSnapshotNs(NS, () => {
      expect(baselineReadIds("2020-04-01")).toBeUndefined();
      snapshotIndexRoster({ carved: "PlatformExcluded", blank: "", read: "Completed" }, {}, new Date("2020-04-01T18:00:00"));
      expect([...baselineReadIds("2020-04-01")!].sort()).toEqual(["blank", "read"]);
    });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
