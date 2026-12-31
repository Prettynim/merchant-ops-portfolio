/**
 * tests/run-journal.spec.ts
 *
 * "I want all of day work including non-MCP as well." (2026-10-14, ops.) Every finished run
 * journals its numbers; the Report lists them per run. Populations OVERLAP, so the only
 * day-level number is the de-duplicated union of in-scope merchants.
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 */

// Pins: OPERATING-RULES.md §2d ('The day's work is a JOURNAL, not the last dataset').
// Module: run-journal.ts (journalView over tools/data/run-journal/<day>.json entries).
// Per-run numbers are never summed; the day total is the de-duplicated union by experience.
import { test, expect } from "@playwright/test";
import { journalView, type JournalEntry } from "../tools/modules/run-journal";

// Fixture builder: a journal entry whose experience counts are derived from the given id lists;
// the triage numbers are placeholders (no baseline) because only the union is under test.
const entry = (dataset: string, ts: string, ids: JournalEntry["ids"]): JournalEntry => ({
  ts, dataset, population: dataset, runs: 1,
  experience: { mcp: ids!.mcp.length, nonMcp: ids!.nonMcp.length, unknown: ids!.unknown.length },
  n: {} as JournalEntry["n"], today: { baselineKnown: false, newToday: null, carried: 0, resolved: null, fireNow: 0, held: 0, notIndexed: 0 },
  ids,
});

// Scenario: four overlapping runs on one day (m2/n2 appear twice; 'm1' is unknown-experience in
// an upload but proven MCP by another run). Expect 7 unique (3 MCP, 3 non-MCP, 1 unknown),
// entries in time order, and no raw id lists served. Guards: summing overlapping populations and
// leaking adIDs to the Report UI.
test("overlapping runs are de-duplicated for the day count, and ids are never served", () => {
  const v = journalView([
    entry("Processing · MCP + non-MCP", "2026-10-14T12:00:00Z", { mcp: ["m2"], nonMcp: ["n1", "n2"], unknown: [] }),
    entry("MCP Experience", "2026-10-14T07:00:00Z", { mcp: ["m1", "m2", "m3"], nonMcp: [], unknown: [] }),
    entry("Merchant Testing · non-MCP", "2026-10-14T14:00:00Z", { mcp: [], nonMcp: ["n2", "n3"], unknown: [] }),
    // An uploaded workbook with no Experience column — UNVERIFIED, unless another run proved it.
    entry("upload", "2026-10-14T15:00:00Z", { mcp: [], nonMcp: [], unknown: ["m1", "u1"] }),
  ]);
  expect(v.uniqueMerchants).toEqual({ total: 7, mcp: 3, nonMcp: 3, unknown: 1 });
  expect(v.entries.map(e => e.dataset)).toEqual(["MCP Experience", "Processing · MCP + non-MCP", "Merchant Testing · non-MCP", "upload"]);
  expect(v.entries.every(e => !("ids" in e))).toBe(true);
});
