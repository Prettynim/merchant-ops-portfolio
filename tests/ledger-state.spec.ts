/**
 * tests/ledger-state.spec.ts — every ledger send records the merchant's STATE and the DATASET it came from (2026-12-18,
 * build order step 3: the Daily Report counts sends per state). Absent = UNKNOWN (not recorded), never guessed or blank.
 * The guard writes the test run's own temp DATA_DIR (playwright.config.ts) — never OneDrive, never the repo.
 */
import { test, expect } from "@playwright/test";
import { createRunGuard, loadLedger, mergeLedger, ledgerStateOf, ledgerDatasetOf, type LedgerEntry } from "../tools/modules/retrigger-guard";
import { fqDayHistory } from "../tools/modules/fix-history";

test("the run guard stamps state + dataset from its context; a blank or throwing context records neither", () => {
  const ad = `ledger-state-${Date.now()}.myshopify.com`;
  createRunGuard("fix-queue", a => ({ state: a === ad ? "Shipped" : undefined, dataset: "mcp" })).record(ad, "onboarding:MetadataUpdate");
  createRunGuard("fix-queue", () => ({ state: "", dataset: "" })).record(ad, "webhooks");
  createRunGuard("fix-queue", () => { throw new Error("no run loaded"); }).record(ad, "brandvoice");
  const mine = loadLedger().filter(e => e.adID === ad);
  expect(mine.map(e => [e.action, e.state, e.dataset])).toEqual([
    ["onboarding:MetadataUpdate", "Shipped", "mcp"],
    ["webhooks", undefined, undefined],
    ["brandvoice", undefined, undefined],
  ]);
  expect(mine.map(ledgerStateOf)).toEqual(["Shipped", "UNKNOWN (not recorded)", "UNKNOWN (not recorded)"]);
  expect(ledgerDatasetOf(mine[1])).toBe("UNKNOWN (not recorded)");
});

test("📒 Today carries the recorded state / dataset; an older entry has none (UNKNOWN), never a guess", () => {
  const ts = new Date().toISOString(), day = new Date().toLocaleDateString("en-CA");
  const ledger: LedgerEntry[] = [
    { adID: "a", action: "onboarding:ProductIngestion", ts, runId: "r", tool: "fix-queue", state: "Processing", dataset: "processing_all" },
    { adID: "b", action: "status:Blocked on Merchant", ts, runId: "r", tool: "fix-queue" },
  ];
  const h = fqDayHistory(day, ledger, {}, null);
  const by = Object.fromEntries(h.rows.map(r => [r.adID, r]));
  expect([by.a.state, by.a.dataset]).toEqual(["Processing", "processing_all"]);
  expect(by.b.state).toBeUndefined();
});

// 2026-12-29 (live): the step chain checks 4 merchants at once, each with its own guard. A guard wrote its start-of-run copy
// of the ledger over the file, erasing what the others had recorded — so a send read as never sent and went out again
// (gheisar-com: All Advertiser Configs ×4 in 6 min). A record now writes the file MERGED with its own copy.
test("mergeLedger: a guard's start-of-run copy never erases what another guard recorded; a [] read never wipes the ledger", () => {
  const e = (adID: string, action: string, ts: string, runId = "r") => ({ adID, action, ts, runId, tool: "fix-queue" }) as LedgerEntry;
  const old = e("x", "webhooks", "2026-12-29T00:00:00Z");
  const a1 = e("a", "onboarding:CosmosDBOnboarding", "2026-12-30T01:37:39Z", "A");
  const b1 = e("b", "onboarding:ProductIngestion", "2026-12-30T01:37:40Z", "B");
  // Guard A opened with [old]; guard B recorded b1 to the file; A now records a1.
  const diskAfterB = [old, b1], guardA = [old, a1];
  expect(mergeLedger(diskAfterB, guardA)).toEqual([old, a1, b1]);
  // A file caught mid-write reads [] — the guard's own copy keeps everything it knew.
  expect(mergeLedger([], guardA)).toEqual([old, a1]);
  // One row per entry, whichever side has it.
  expect(mergeLedger([old, a1, b1], [old, a1])).toHaveLength(3);
});
