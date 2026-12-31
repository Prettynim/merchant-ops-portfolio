/**
 * tests/split-runs.spec.ts
 *
 * Split live runs (2026-10-12). A 15k non-MCP pull took 30+ min at the portal's measured
 * ceiling, with nothing exportable until the end. `?parts=N&part=k` pulls one FIXED hash
 * slice and merges it with the parts already loaded.
 *
 * What this pins:
 *   - every adID lands in exactly ONE part, and always the SAME one — membership of the
 *     rest of the population cannot move it (a list-position slice would);
 *   - parts are roughly even, so "part 1 of 5" is ~1/5 of the work;
 *   - the population line names what is loaded AND what is not — a missing part is
 *     UNKNOWN, never "nobody there" (Domain Rule 2d).
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 */

// Pins: OPERATING-RULES.md §2d ('A big pull is SPLIT, never waited out' and '…it is ONE rule for
// every tool'). Modules: product-index.ts (partOf — FNV-1a hash slice), mcp-validation.ts
// (partPopulation, MAX_PARTS), split-run.ts (SPLIT_SIZE, partsFor, chunk, chunkNote,
// prependRunStatus). Why: a list-position slice moves merchants between parts as the population
// changes, and a partial export must say what it has NOT checked.
import { test, expect } from "@playwright/test";
import { partOf } from "../tools/modules/product-index";
import { partPopulation, MAX_PARTS } from "../tools/modules/mcp-validation";

// Fixture: 15,000 synthetic adIDs (base-36 index + a scrambled suffix) — enough for the
// evenness bound to be meaningful.
const ids = Array.from({ length: 15000 }, (_, i) => `store-${i.toString(36)}-${(i * 7919) % 1000}.myshopify.com`);

// Scenario: partOf is total, in range, stable, and ignores case/surrounding spaces; n=1 => part 1.
// Guards: a merchant landing in different parts on different runs.
test("each adID is in exactly one part, deterministically, case/space-insensitive", () => {
  for (const n of [2, 3, 5, 8, 10, MAX_PARTS]) {
    for (const a of ids.slice(0, 2000)) {
      const k = partOf(a, n);
      expect(k).toBeGreaterThanOrEqual(1);
      expect(k).toBeLessThanOrEqual(n);
      expect(partOf(a, n)).toBe(k);
      expect(partOf(`  ${a.toUpperCase()} `, n)).toBe(k);
    }
  }
  expect(partOf("anything", 1)).toBe(1);
});

// Scenario: the 5 parts partition the population exactly (no loss, no overlap).
test("the union of all parts is the population, with no merchant in two parts", () => {
  const n = 5;
  const buckets = Array.from({ length: n }, (_, i) => ids.filter(a => partOf(a, n) === i + 1));
  expect(buckets.reduce((s, b) => s + b.length, 0)).toBe(ids.length);
  expect(new Set(buckets.flat()).size).toBe(ids.length);
});

// Scenario: each part within 10% of N-th. Guards: a skewed hash making 'part 1 of 5' meaningless.
test("parts are roughly even (within 10% of N-th)", () => {
  for (const n of [3, 5, 10]) {
    const counts = Array.from({ length: n }, (_, i) => ids.filter(a => partOf(a, n) === i + 1).length);
    for (const c of counts) expect(Math.abs(c - ids.length / n)).toBeLessThan(ids.length / n * 0.1);
  }
});

// Scenario: drop 100 merchants and add one. Guards: a position-based slice that re-buckets
// everyone when the population changes.
test("a merchant joining or leaving the population moves nobody else", () => {
  const before = new Map(ids.map(a => [a, partOf(a, 5)]));
  const after  = [...ids.slice(100), "sample-store.example"];
  for (const a of after) if (before.has(a)) expect(partOf(a, 5)).toBe(before.get(a));
});

// Scenario: 1 done, 3 cancelled mid-way, 2/4/5 never run. The population line must name all
// three groups. Guards: a missing part reading as 'nobody there' (UNKNOWN, §2d).
test("population: PARTIAL names loaded, incomplete and NOT loaded parts", () => {
  const st = new Map([[1, "done"], [3, "incomplete — cancelled after 900 of 3000"]]);
  const at = new Map([[1, "2026-10-12T18:01:00Z"], [3, "2026-10-12T18:09:00Z"]]);
  const p = partPopulation("Status ∈ {Processing, Merchant Testing}", 5, st, at);
  expect(p).toMatch(/^Status ∈ \{Processing, Merchant Testing\} — PARTIAL — 1 of 5 parts loaded/);
  expect(p).toContain("INCOMPLETE: 3 (incomplete — cancelled after 900 of 3000)");
  expect(p).toContain("NOT loaded: 2, 4, 5");
  expect(p).toContain("covers ONLY the loaded parts");
});

// Scenario: every part done => states the full population and when each part ran.
test("population: all parts done says the full population, pulled in N runs", () => {
  const st = new Map([[1, "done"], [2, "done"]]);
  const at = new Map([[1, "2026-10-12T18:01:00Z"], [2, "2026-10-12T18:06:00Z"]]);
  expect(partPopulation("X", 2, st, at)).toBe("X — ALL 2 parts loaded — the full population, pulled in 2 runs (1 @ 18:01, 2 @ 18:06 UTC).");
});

// Tests below cover the shared input-list splitter used by the Merchant Fixer, Step Matrix,
// Status & JS and Accessibility (lists chunked inside ONE run).
// ── The shared rule (split-run.ts) — every tool over SPLIT_SIZE ───────────────
import * as XLSX from "xlsx";
import { SPLIT_SIZE, partsFor, chunk, chunkNote, prependRunStatus } from "../tools/modules/split-run";

// 3,000 is one part; 3,001 is two. The two real-world sizes in comments are the populations the
// rule was sized for.
test("the threshold is 3,000 and 3,000 itself is still one part", () => {
  expect(SPLIT_SIZE).toBe(3000);
  expect(partsFor(0)).toBe(1);
  expect(partsFor(3000)).toBe(1);
  expect(partsFor(3001)).toBe(2);
  expect(partsFor(13591)).toBe(5);   // Merchant Fixer · Merchant Testing BA
  expect(partsFor(15483)).toBe(6);   // MCP tab · Processing + MT, both experiences
});

// chunk preserves order and every element; [] is one empty part (callers loop at least once).
test("chunk keeps order, loses nothing, and never exceeds the size", () => {
  const xs = Array.from({ length: 7001 }, (_, i) => i);
  const parts = chunk(xs);
  expect(parts.map(p => p.length)).toEqual([3000, 3000, 1001]);
  expect(parts.flat()).toEqual(xs);
  expect(chunk([])).toEqual([[]]);   // an empty input is still one (empty) part, not zero
});

// The progress note: empty for an unsplit run; PARTIAL with the unchecked count otherwise;
// 'all N checked' when complete.
test("the note says PARTIAL with what is NOT checked, and is silent for an unsplit run", () => {
  expect(chunkNote(1, 1, 50, 50)).toBe("");
  const p = chunkNote(2, 5, 6000, 13591);
  expect(p).toMatch(/^PARTIAL — part 2 of 5 done: 6,000 of 13,591 merchants checked/);
  expect(p).toContain("7,591 are NOT checked yet — UNKNOWN, not clean");
  expect(chunkNote(5, 5, 13591, 13591)).toMatch(/all 13,591 merchants checked/);
});

// Mid-run export: Run Status becomes sheet 1 and lists every unchecked input. An empty note
// adds nothing. Guards: a partial workbook that looks complete.
test("a mid-run export opens on Run Status, listing every input not checked yet", () => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["x"]]), "Results");
  prependRunStatus(wb, chunkNote(1, 2, 3000, 3002), ["sample-store.example", "sample-store.example"]);
  expect(wb.SheetNames[0]).toBe("Run Status");
  const cells = (XLSX.utils.sheet_to_json(wb.Sheets["Run Status"], { header: 1 }) as string[][]).flat();
  expect(cells[0]).toMatch(/^PARTIAL/);
  expect(cells).toContain("Not checked yet (2)");
  expect(cells).toEqual(expect.arrayContaining(["sample-store.example", "sample-store.example"]));
  const untouched = XLSX.utils.book_new();
  prependRunStatus(untouched, "", ["a"]);
  expect(untouched.SheetNames).toEqual([]);
});
