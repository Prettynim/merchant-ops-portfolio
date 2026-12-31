/**
 * tests/nonmcp-datasets.spec.ts
 *
 * "In MCP i would like to cover the Non MCP that missing steps as well. I have tried with
 * Non MCP option. but it seems stall due to numbers high. because it is 10k merchant to
 * create the lists. … maybe Each State?" (2026-09-29, ops.)
 *
 * Measured against the live portal that day: MCP is ~3.4k merchants and finishes; the
 * combined non-MCP work dataset is ~11.4k (Merchant Testing alone ~10.1k, Shipped
 * ~20.1k), and the whole fleet is ~69.2k. The non-MCP run did not stall on a bug — it was
 * walking four times the population through two phases that had no concurrency pool at
 * all (list paging, and the webhook batches).
 *
 * So there are two halves to this, and this file pins both:
 *
 *   1. A **per-state non-MCP dataset**, so the worklist can be built one state at a time.
 *      Derived from `STATE_BANDS`, never typed out, so a renamed state cannot leave a
 *      slice behind while the dropdown keeps looking complete.
 *
 *   2. The POPULATION is declared **in the workbook**. A single-state pull is narrower
 *      than the export's main scope on purpose — which is exactly the shape Domain Rule
 *      2d was written about ("a sheet reading empty is a claim about the POPULATION as
 *      much as the classifier"). The answer is not to refuse the slice but to name it, on
 *      the two sheets where the counts are actually read.
 *
 * And the constraint the whole change is built around: **MCP is untouched.** Its dataset
 * carries no throughput tuning, so the one pull that works issues exactly the requests it
 * always did.
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 */

// Pins: OPERATING-RULES.md §2d (population is part of the scope; a slice is legal when it says so)
// and §7c (a baseline about a different population is no baseline). Modules under test:
// mcp-validation.ts (LIVE_DATASETS, datasetFilters, categorize, buildOutputExcel) and
// daily-triage.ts (dailyTriage). If these fail, either the dataset dropdown has drifted from
// STATE_BANDS, or a narrower pull is printing counts without naming what it pulled.
import { test, expect } from "@playwright/test";
import * as XLSX from "xlsx";
import {
  buildOutputExcel, categorize, LIVE_DATASETS, datasetFilters,
  type ParsedResult,
} from "../tools/modules/mcp-validation";
import { STATE_BANDS, WORK_STATUSES } from "../tools/modules/retrigger-policy";
import { dailyTriage } from "../tools/modules/daily-triage";

type Row = Record<string, string>;

// Fixture: a BA-experience Processing Shopify row that passes every scope gate (Eligible, Safe,
// BrandVoice/ClientConfig on) so a test only moves the one field it overrides. Fake adIDs.
const row = (over: Partial<Row> & { AdID: string }): Row => ({
  Status: "Processing", Experience: "BA", Platform: "Shopify",
  CosmosMetadata: '{"isEligible":"Eligible","clarityProjectId":"p1"}',
  SafetyCheckStatus: "Safe", EnrichmentStage2Status: "NotStarted",
  IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True",
  ...over,
});

// categorize() exactly as a live pull calls it; `meta` carries what a LiveDataset would pass
// (population sentence + dropdown label). Omitting it models an UPLOADED workbook.
const parse = (rows: Row[], meta?: { population?: string; datasetLabel?: string }): ParsedResult =>
  categorize(rows, {
    sheetName: "Index", sheetNames: ["Index"], reupload: false, ...meta,
  });

/** Every cell of a sheet as one lowercased blob — the population is prose, not a column. */
const sheetText = (wb: XLSX.WorkBook, name: string): string =>
  ((XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, blankrows: false }) as unknown[][]) ?? [])
    .flat().map(c => String(c ?? "")).join(" \u0001 ").toLowerCase();

// ── 1. The slices exist, and they are DERIVED ─────────────────────────────────

// Scenario: every P1-P3 state gets its own one-state non-MCP dataset, derived from STATE_BANDS.
// Guards: a hand-typed dataset list that silently stops covering a renamed/added state.
test.describe("per-state non-MCP datasets", () => {
  const sliceStates = STATE_BANDS
    .filter(b => b.pri !== null && (b.pri as number) <= 3)
    .flatMap(b => b.states);

  // Each P1-P3 state maps to exactly one non-MCP slice with one status and excludeMcp on.
  test("every P1-P3 state has its own non-MCP dataset", () => {
    // The point of deriving from STATE_BANDS: renaming a state, or adding one to P1/P2/P3,
    // moves the dropdown with it. A hardcoded list would silently stop covering it.
    expect(sliceStates.length).toBeGreaterThanOrEqual(4);
    for (const st of sliceStates) {
      const hit = Object.values(LIVE_DATASETS).find(
        d => d.group === "non-MCP · one state" && d.statuses?.length === 1 && d.statuses[0] === st,
      );
      expect(hit, `no non-MCP dataset covers state "${st}"`).toBeTruthy();
      // One status per slice is the whole point — a slice that quietly pulled two states
      // would be the combined dataset again, under a name that promises one.
      expect(hit!.statuses).toEqual([st]);
      expect(hit!.excludeMcp, `"${st}" slice must exclude MCP`).toBe(true);
    }
  });

  // Regression: before the slices, no non-MCP route reached a Shipped/Flighting merchant at all.
  test("Shipped and Flighting are reachable — the combined work dataset covers neither", () => {
    // WORK_STATUSES is P2+P3 by definition, so before the slices there was NO non-MCP
    // route to a Shipped merchant's missing steps at all. That is the actual coverage gap.
    expect(WORK_STATUSES).not.toContain("Shipped");
    expect(WORK_STATUSES).not.toContain("Flighting");
    for (const st of ["Shipped", "Flighting"]) {
      expect(Object.values(LIVE_DATASETS).some(d => d.statuses?.length === 1 && d.statuses[0] === st)).toBe(true);
    }
  });

  // Each status becomes its own list request (the portal list API has no OR; §6 footgun).
  test("one list filter per status, and each names its status", () => {
    for (const [key, d] of Object.entries(LIVE_DATASETS)) {
      const fs = datasetFilters(d);
      // Sheet-only `sideStatuses` (2026-12-09) are pulled one request each too, after the scope ones.
      const all = d.statuses ? [...d.statuses, ...(d.sideStatuses ?? [])] : null;
      expect(fs.length, key).toBe(all ? all.length : 1);
      if (all) {
        // The list API has no OR (Domain Rule 2d) — one request each, or the server
        // answers 200 with the whole fleet for a filter it did not understand.
        all.forEach((st, i) => expect(decodeURIComponent(fs[i])).toContain(`status=${st}`));
      }
    }
  });

  // A partial (status-sliced) pull must never write the full roster / case log.
  test("no non-MCP dataset persists the roster or the case log", () => {
    // A status-sliced population is a PARTIAL view. Snapshotting it would read as a mass
    // drop-off in the next MCP daily diff.
    for (const [key, d] of Object.entries(LIVE_DATASETS)) {
      if (key === "mcp") continue;
      expect(d.persist, `${key} must not persist`).toBe(false);
    }
  });
});

// ── 1b. The lighter split runs (2026-10-14, ops) ──────────────────────────────
//
// "I am trying to less loading on MCP. 1. MCP Merchant Testing/Shipped 2. MCP/Non-MCP
// Processing 3. Non-MCP Merchant testing."

// Scenario: the three lighter split runs requested 2026-10-14 keep their exact state lists,
// experience filters and roster-merge/baseline wiring. Guards a silent widening or rename.
test.describe("lighter split runs", () => {
  // Split run 1: MCP only, Merchant Testing + both P1 states, one filter per state, in order.
  test("1 · MCP Merchant Testing + Shipped + Flighting — MCP only, one filter each", () => {
    // Flighting is the same condition as Shipped (P1 · Live) — 2026-10-14, ops.
    const d = LIVE_DATASETS.mcp_mt_live;
    expect(d.statuses).toEqual(["Merchant Testing", "Shipped", "Flighting"]);   // a renamed state fails here
    expect(d.experience).toBe("MCP");
    expect(d.excludeMcp).toBeFalsy();
    expect(datasetFilters(d).map(decodeURIComponent)).toEqual([
      "status=Merchant Testing&experience=MCP", "status=Shipped&experience=MCP",
      "status=Flighting&experience=MCP",
    ]);
  });

  // Split run 2: Processing for both experiences (no experience filter, nothing excluded).
  test("2 · Processing — BOTH experiences, Processing only", () => {
    const d = LIVE_DATASETS.processing_mcp_nonmcp;
    expect(d.statuses).toEqual(["Processing"]);
    expect(d.experience).toBeUndefined();
    expect(d.excludeMcp).toBeFalsy();
    expect(datasetFilters(d).map(decodeURIComponent)).toEqual(["status=Processing"]);
  });

  // Split run 3: the pre-existing non-MCP Merchant Testing slice is unchanged.
  test("3 · non-MCP Merchant Testing — the existing one-state slice", () => {
    const d = LIVE_DATASETS.nonmcp_merchanttesting;
    expect(d.statuses).toEqual(["Merchant Testing"]);
    expect(d.excludeMcp).toBe(true);
  });

  // Runs 1 and 2 merge their states into the MCP daily roster; run 3 has no baseline at all.
  test("1 + 2 MERGE their MCP states into the daily roster; 3 keeps no baseline; none is a full persist", () => {
    // `persist` = writes the WHOLE roster — still the full MCP pull only. A merge run writes
    // only its states and carries the rest (split-roster-merge.spec.ts).
    for (const k of ["mcp_mt_live", "processing_mcp_nonmcp", "nonmcp_merchanttesting"]) {
      expect(LIVE_DATASETS[k].persist, k).toBe(false);
    }
    expect(LIVE_DATASETS.mcp_mt_live.rosterMerge?.states).toEqual(["Merchant Testing", "Shipped", "Flighting"]);
    expect(LIVE_DATASETS.processing_mcp_nonmcp.rosterMerge?.states).toEqual(["Processing"]);
    expect(LIVE_DATASETS.mcp_mt_live.baseline).toBe("mcp-daily");
    expect(LIVE_DATASETS.processing_mcp_nonmcp.baseline).toBe("mcp-daily");
    expect(LIVE_DATASETS.nonmcp_merchanttesting.rosterMerge).toBeUndefined();
    expect(LIVE_DATASETS.nonmcp_merchanttesting.baseline).toBe("own");   // a daily pull with its own baseline since 2026-12-28
  });
});

// ── 2. MCP is untouched ───────────────────────────────────────────────────────

// Scenario: the MCP daily pull is byte-for-byte the request profile it always was.
// Guards: tuning added for non-MCP throughput leaking into the one pull that already worked.
test.describe("the MCP dataset is unchanged", () => {
  test("it carries NO throughput tuning — the pull that works issues the same requests", () => {
    // Every FetchTuning default reproduces the pre-tuning behaviour, so "no tuning" is the
    // guarantee that the daily MCP pull was not quietly re-rated to fix the non-MCP ones.
    expect(LIVE_DATASETS.mcp.tuning).toBeUndefined();
    expect(LIVE_DATASETS.mcp.persist).toBe(true);
    expect(LIVE_DATASETS.mcp.experience).toBe("MCP");
    expect(LIVE_DATASETS.mcp.statuses).toBeUndefined();   // every state, as before
    expect(datasetFilters(LIVE_DATASETS.mcp)).toEqual(["experience=MCP"]);
  });

  // Every non-MCP dataset opts into the bulk concurrency profile (the fix for the 'stall').
  test("every large non-MCP dataset DOES carry tuning", () => {
    for (const [key, d] of Object.entries(LIVE_DATASETS)) {
      if (key === "mcp") continue;
      expect(d.tuning, `${key} should run the bulk profile`).toBeTruthy();
      // Concurrency above the default is the point; a pool of 1 would be the old serial run.
      expect((d.tuning!.concurrency ?? 0)).toBeGreaterThan(5);
      expect((d.tuning!.webhookConcurrency ?? 1)).toBeGreaterThan(1);
    }
  });
});

// ── 3. The population is declared where the counts are read ───────────────────

// Scenario: the dataset's population sentence is printed inside the workbook (Summary and
// Visual Summary). Guards: a one-state export whose empty sheet reads as 'nobody matched'.
test.describe("POPULATION is stated in the workbook", () => {
  // Two clean fake merchants: content does not matter here, only what the header prose says.
  const rows = [row({ AdID: "sample-store.example" }), row({ AdID: "sample-store.example" })];

  // Every dataset has a substantive population sentence; a one-state slice says it is a limit.
  test("every dataset states its population, and a one-state slice says it is one state", () => {
    for (const [key, d] of Object.entries(LIVE_DATASETS)) {
      expect(d.population, `${key} has no population`).toBeTruthy();
      expect(d.population.length, `${key}'s population is too terse to be useful`).toBeGreaterThan(30);
    }
    const shipped = LIVE_DATASETS.nonmcp_shipped;
    expect(shipped).toBeTruthy();
    // It must be readable as a limit, not just as a name.
    expect(shipped.population).toMatch(/one state/i);
    expect(shipped.population).toMatch(/never/i);
  });

  // Both summary sheets carry the label and the spelled-out population, not just the filename.
  test("Summary AND Visual Summary both print it — a filename is not where counts are read", async () => {
    const pop = "Status = Shipped (P1 · Live) AND Experience != MCP — ONE state only.";
    const wb = XLSX.read(
      await buildOutputExcel(parse(rows, { population: pop, datasetLabel: "Shipped · non-MCP" }), null, null),
      { type: "buffer" },
    );
    for (const sheet of ["Summary", "Visual Summary"]) {
      const txt = sheetText(wb, sheet);
      expect(txt, `${sheet} does not name the population`).toContain("population");
      expect(txt, `${sheet} does not carry the dataset label`).toContain("shipped · non-mcp");
      expect(txt, `${sheet} does not spell the population out`).toContain("one state only");
    }
  });

  // No population supplied (upload) => 'unstated', never a guessed MCP/every-state claim (§0).
  test("an UPLOADED workbook says UNKNOWN — never that it was the MCP fleet", async () => {
    // Domain Rule 0: a signal that could not be read says so. A file somebody exported by
    // hand states no population, and guessing "MCP, every state" would be the exact
    // false-clean this rule exists to stop.
    const wb = XLSX.read(await buildOutputExcel(parse(rows), null, null), { type: "buffer" });
    for (const sheet of ["Summary", "Visual Summary"]) {
      const txt = sheetText(wb, sheet);
      expect(txt, `${sheet}`).toContain("unstated (uploaded workbook)");
      expect(txt, `${sheet} must warn against reading 0 as "nobody"`).toContain("nobody matched");
    }
  });

  // ParsedResult exposes population/label; absent => empty string, never a default population.
  test("the population rides on ParsedResult, so every surface can reach it", () => {
    const p = parse(rows, { population: "P", datasetLabel: "L" });
    expect(p.population).toBe("P");
    expect(p.datasetLabel).toBe("L");
    // Absent ⇒ "" (unstated), never a default that asserts a population.
    const q = parse(rows);
    expect(q.population).toBe("");
    expect(q.datasetLabel).toBe("");
  });

  // Two slices exported the same day get different filenames (slug), so neither overwrites.
  test("the workbook is named for its dataset, so two slices never collide on disk", () => {
    const a = categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false, datasetSlug: "Shipped-nonMCP" });
    const b = categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false, datasetSlug: "Processing-nonMCP" });
    expect(a.filename).not.toBe(b.filename);
    expect(a.filename).toContain("Shipped-nonMCP");
    expect(LIVE_DATASETS.nonmcp_shipped.slug).toBe("Shipped-nonMCP");
  });
});

// ── 4. The TODAY baseline belongs to the population that WRITES it ────────────
//
// Caught on the first real slice run (2026-09-29): a Flighting non-MCP pull reported 20
// merchants as NEW. They were not new — they had simply never been in the MCP population,
// which is the only one `RosterSnap.issues` covers. Left alone it would also have called
// every MCP merchant absent from the narrower pull RESOLVED, i.e. "gone from the pull".

// Scenario: only populations that WRITE the MCP snapshot may READ it as TODAY's baseline.
// Guards the 2026-09-29 bug: a Flighting non-MCP slice reported 20 false NEW merchants.
test.describe("TODAY's baseline is population-scoped", () => {
  // Baseline kind per dataset: mcp-daily for MCP and roster-merge runs, own for the daily
  // non-MCP populations, none for everything else.
  test("only the MCP daily pull — or a run that WRITES its states into it — claims the MCP baseline", () => {
    expect(LIVE_DATASETS.mcp.baseline).toBe("mcp-daily");
    // 2026-10-23, ops: the two daily non-MCP populations keep their OWN baseline — written
    // to and read from their own folder, never the MCP one.
    const OWN = ["processing_all", "waitlisted_retrigger", "bugfixing_mcp", "pending_all", "blocked_safety_all", "blocked_merchant_all",
      // the daily non-MCP pulls, one per state (2026-12-28)
      "nonmcp_processing", "nonmcp_merchanttesting", "waitlisted_nonmcp", "bugfixing_nonmcp", "pending_nonmcp", "blocked_safety_nonmcp", "blocked_merchant_nonmcp"];
    for (const [key, d] of Object.entries(LIVE_DATASETS)) {
      if (key === "mcp" || d.rosterMerge) continue;
      expect(d.baseline, `${key} must not diff against the MCP snapshot`).toBe(OWN.includes(key) ? "own" : "none");
    }
  });

  // baselineEligible defaults true so uploaded MCP exports keep diffing as before.
  test("categorize carries it, and an UPLOADED workbook still diffs as it always did", () => {
    const rows = [row({ AdID: "sample-store.example" })];
    expect(parse(rows).baselineEligible, "uploads must be unchanged").toBe(true);
    expect(categorize(rows, {
      sheetName: "Index", sheetNames: ["Index"], reupload: false, baselineEligible: false,
    }).baselineEligible).toBe(false);
  });

  // Fixture: a snapshot naming a merchant from ANOTHER population ('someone-elses-fleet') and a
  // current pull holding only 'mine'. Scoped => UNKNOWN; unscoped reproduces the false RESOLVED.
  test("with no applicable baseline, NEW and RESOLVED are UNKNOWN — never 0, never intake", () => {
    // A snapshot EXISTS on disk and names a blocked merchant this population never held.
    // The old code read it: that merchant resolved, and ours arrived "new".
    const snap = { "sample-store.example": "missing:Collection Ingestion" };
    const input = {
      merchants: [{ adID: "sample-store.example", state: "Flighting", platform: "Shopify", agentKind: "" }],
      piByAd: new Map(), fleetWide: new Set<string>(), msRows: [], today: "2026-09-29",
    };
    const deps = {
      readIssueSnapshot: () => snap as Record<string, string>,
      issueHistoryDays:  () => ({ days: 1, capped: false }),
    };

    const scoped = dailyTriage({ ...input, baselineAvailable: false }, deps);
    expect(scoped.baselineKnown).toBe(false);
    expect(scoped.newToday).toHaveLength(0);       // rendered as the WORD, not a count
    expect(scoped.resolved).toHaveLength(0);       // the other fleet is never "resolved" here
    expect(scoped.baselineNote).toMatch(/not a claim that nothing arrived today/i);

    // The bug, pinned: left unscoped, the same inputs invent a resolved merchant.
    const unscoped = dailyTriage(input, deps);
    expect(unscoped.baselineKnown).toBe(true);
    expect(unscoped.left.map(r => r.adID)).toContain("sample-store.example");   // now LEFT, never resolved (2026-12-17)
  });

  // A dataset-specific note is surfaced verbatim so the sheet explains WHY the delta is UNKNOWN.
  test("a custom note names the population, so the sheet says WHY it is unknown", () => {
    const t = dailyTriage({
      merchants: [], piByAd: new Map(), fleetWide: new Set<string>(), msRows: [],
      today: "2026-09-29", baselineAvailable: false,
      baselineUnavailableNote: "\"Flighting · non-MCP\" keeps no day-over-day baseline.",
    }, { readIssueSnapshot: () => undefined, issueHistoryDays: () => ({ days: 0, capped: false }) });
    expect(t.baselineNote).toContain("Flighting · non-MCP");
  });
});

// "MCP Only · All Processing/Merchant Testing · All Waitlisted. All other drop down we may
// remove it." (2026-10-20, ops.) The dropdown is exactly these three; the rest stay defined.
test("dropdown = MCP Only + one non-MCP pull per state; the other datasets stay defined", () => {
  expect(Object.entries(LIVE_DATASETS).filter(([, d]) => d.daily).map(([k]) => k).sort())
    .toEqual(["blocked_merchant_nonmcp", "blocked_safety_nonmcp", "bugfixing_nonmcp", "mcp", "nonmcp_merchanttesting", "nonmcp_processing", "pending_nonmcp", "waitlisted_nonmcp"]);   // 2026-12-28, ops   // + the two Blocked pulls 2026-12-17   // + MCP Bug Fixing 2026-11-12, + MCP Pending Analysis 2026-11-18, ops
  // + the three main-scope extras as SCOPE (2026-12-09, ops), not as a side slice.
  // Blocked on Merchant / Safety left on 2026-12-18 — each read only by its own pull.
  expect(LIVE_DATASETS.processing_all.statuses).toEqual([...WORK_STATUSES, "Bug Fixing"]);
  expect(LIVE_DATASETS.processing_all.sideStatuses).toBeUndefined();
  expect(LIVE_DATASETS.processing_all.excludeMcp).toBeFalsy();
  expect(Object.keys(LIVE_DATASETS).length).toBeGreaterThan(3);
});
