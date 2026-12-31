/**
 * tests/enrichment-skipped.spec.ts
 *
 * A manual retrigger the pipeline THREW AWAY (2026-09-15, reported by ops).
 *
 * The Discussion carries the pair, seconds apart:
 *
 *   v-youngki@.com                        9/14/2026, 11:04:54 AM
 *     Enrichment triggered manually
 *   enrichment_skipped_notification_processor      9/14/2026, 11:04:54 AM
 *     Enrichment was skipped (reason: already_triggered) when enrichment pipeline triggered.
 *
 * The export missed it twice over:
 *   1. the reason was printed ONLY in the "Enrichment Blocker" cell, and a merchant whose
 *      readiness reads Completed has no row on that sheet at all — 174 merchants with
 *      `already_triggered` on the 2026-09-15 fleet, sample-store.example among them;
 *   2. even on that sheet a failed or MISSING step outranks the skip reason, and only the
 *      NEWEST skip was ever stored, so 15 discarded triggers read as one event.
 *
 * Meanwhile "Missing Steps (Action)" said "Yes — never triggered" for a step fired 36 times.
 * Fleet scan: 3,348 discarded triggers across 656 merchants; worst 27 of 31 on one merchant.
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 *
 * Rules: OPERATING-RULES.md §2c "A trigger the pipeline DISCARDED is not a trigger that ran"
 * (enrichSkips keeps every event; discardedTriggers pairs a trigger with a skip within
 * TRIGGER_DISCARD_WINDOW_SEC), the 2026-11-04 `Enrichment Skipped` column on the enrichment
 * row, §8 ONE_ROW_PER_MERCHANT on Enrichment Issues (2026-12-07), the no-blank trigger cells on
 * Missing Steps (§0), and the G4 escalation threshold for Enrichment FAILED. Modules:
 * product-index.ts (parsers, labels) and mcp-validation.ts (sheets, missingStepRows,
 * msTriggerCells, enrichmentEscalation).
 */
import { test, expect } from "@playwright/test";
import * as XLSX from "xlsx";
import { buildOutputExcel, categorize, missingStepRows, msTriggerCells, enrichmentEscalation, ENRICHMENT_ESCALATE_AT, type MissingStepRow, type ParsedResult } from "../tools/modules/mcp-validation";
import { partSheet, mergedSheetOf, readSheetPart } from "../tools/modules/mcp-validation";
import {
  parseEnrichmentSkips, parseEnrichmentSkipped, parseManualTriggers, discardedTriggers,
  isNoOpSkipReason, enrichmentSkipLabel, TRIGGER_DISCARD_WINDOW_SEC, type PiRow,
} from "../tools/modules/product-index";
import { retriggerHistory } from "../tools/modules/retrigger-guard";

// The two entries, verbatim.
const SKIP_TEXT   = "Enrichment was skipped (reason: already_triggered) when enrichment pipeline triggered.";
const SKIP_SHORT  = "Enrichment was skipped (reason: already_triggered)";
const MANUAL_TEXT = "Enrichment triggered manually";
const SKIPPER     = "enrichment_skipped_notification_processor";
const HUMAN       = "v-youngki@.com";

// Discussion item builders: a processor skip comment and a human manual trigger at `iso`.
const at = (iso: string) => new Date(iso).toISOString();
const skipItem   = (iso: string, text = SKIP_SHORT) => ({ timestamp: at(iso), user: SKIPPER, type: "comment", text });
const manualItem = (iso: string, text = MANUAL_TEXT) => ({ timestamp: at(iso), user: HUMAN, type: "comment", text });

type Row = Record<string, string>;
// Default row: in-scope Shipped MCP merchant whose readiness enrichment reads Completed.
const row = (over: Partial<Row> & { AdID: string }): Row => ({
  Status: "Shipped", Experience: "MCP", CosmosMetadata: '{"isEligible":"Eligible"}', SafetyCheckStatus: "Safe",
  EnrichmentStage2Status: "Completed", IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True",
  ...over,
});
// Runs the real categorizer (scope rules applied).
const parse = (rows: Row[]): ParsedResult =>
  categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });

/** ded0ct-2c's real shape: readiness Completed, one MISSING step, skips + manual triggers. */
const piRow = (over: Partial<PiRow> & { adID: string }): PiRow => ({
  verdict: "pass", statusLabel: "OK", errorDetails: "",
  failedSteps: [], skippedSteps: [], missingRequired: ["AdvertiserEnrichmentConfig"], allSteps: [],
  readinessEnrichmentStatus: "Completed", discussionRead: true,
  ...over,
} as PiRow);

// Newest-first Discussion: three trigger/skip pairs at the same second, plus one older trigger
// with no skip (fired, never answered) that must NOT count as discarded.
const DISCUSSION = [
  manualItem("2026-09-14T17:53:21Z"), skipItem("2026-09-14T17:53:21Z", SKIP_TEXT),
  manualItem("2026-09-12T00:32:43Z"), skipItem("2026-09-12T00:32:43Z"),
  manualItem("2026-09-11T18:25:00Z"), skipItem("2026-09-11T18:25:00Z"),
  manualItem("2026-08-01T10:00:00Z"),                       // fired, never answered
];
// FULL = the anchor merchant: parsed skips + triggers from DISCUSSION, MISSING AEC.
const FULL = piRow({
  adID: "sample-store.example",
  enrichSkips: parseEnrichmentSkips(DISCUSSION),
  manualTriggers: parseManualTriggers(DISCUSSION),
  enrichSkipReason: "already_triggered", enrichSkipAt: at("2026-09-14T17:53:21Z"),
});

// ── Parsing ───────────────────────────────────────────────────────────────────

// Parsing the processor's comments: all events kept, both wordings, every reason, no drops.
test.describe("the Discussion pair, verbatim", () => {
  test("every skip event is kept, newest first — not just the newest", () => {
    const skips = parseEnrichmentSkips(DISCUSSION);
    expect(skips).toHaveLength(3);
    expect(skips.map(s => s.reason)).toEqual(["already_triggered", "already_triggered", "already_triggered"]);
    expect(skips[0].ts).toBe(at("2026-09-14T17:53:21Z"));
    expect(skips[0].text).toBe(SKIP_TEXT);
  });

  test("the reason survives the longer wording — '(reason: X) when enrichment pipeline triggered.'", () => {
    expect(parseEnrichmentSkips([skipItem("2026-09-14T17:53:21Z", SKIP_TEXT)])[0].reason).toBe("already_triggered");
  });

  // isNoOpSkipReason: already_triggered / already_in_summary mean a retrigger does nothing;
  // not_live is a different situation (by design before ship).
  test("the other live reasons parse too, and not_live is not a no-op", () => {
    const reasons = ["not_live", "enrichment_already_in_summary"].map(r =>
      parseEnrichmentSkips([skipItem("2026-09-01T00:00:00Z", `Enrichment was skipped (reason: ${r})`)])[0].reason);
    expect(reasons).toEqual(["not_live", "enrichment_already_in_summary"]);
    expect(isNoOpSkipReason("already_triggered")).toBe(true);
    expect(isNoOpSkipReason("enrichment_already_in_summary")).toBe(true);
    expect(isNoOpSkipReason("not_live")).toBe(false);
    expect(isNoOpSkipReason("")).toBe(false);
  });

  test("an entry posted by the processor with no reason token is '(unspecified)', never dropped", () => {
    expect(parseEnrichmentSkips([{ timestamp: at("2026-09-01T00:00:00Z"), user: SKIPPER, text: "Enrichment was skipped" }])[0].reason)
      .toBe("(unspecified)");
  });

  // Backward compatibility: the single-event helper still returns the newest skip; null in ⇒ null.
  test("the old single-event helper still answers with the newest — nothing that read it moved", () => {
    expect(parseEnrichmentSkipped(DISCUSSION)).toEqual({ reason: "already_triggered", ts: at("2026-09-14T17:53:21Z") });
    expect(parseEnrichmentSkipped([])).toBeNull();
    expect(parseEnrichmentSkipped(null)).toBeNull();
  });
});

// ── Pairing a trigger with the skip that answered it ──────────────────────────

// Pairing rule: a skip within the window after a trigger marks that trigger DISCARDED.
test.describe("discardedTriggers", () => {
  test("a trigger answered within the window is DISCARDED, and says by whom and why", () => {
    const d = discardedTriggers(FULL);
    expect(d).toHaveLength(3);
    expect(d[0]).toMatchObject({ user: HUMAN, reason: "already_triggered", at: at("2026-09-14T17:53:21Z") });
  });

  test("a trigger nobody answered is NOT called discarded", () => {
    expect(discardedTriggers(FULL).map(x => x.at)).not.toContain(at("2026-08-01T10:00:00Z"));
  });

  // Two hours apart is outside the window — no pairing.
  test("a skip far from any trigger is not paired to it", () => {
    const items = [manualItem("2026-09-01T00:00:00Z"), skipItem("2026-09-01T02:00:00Z")];
    const r = piRow({ adID: "far", enrichSkips: parseEnrichmentSkips(items), manualTriggers: parseManualTriggers(items) });
    expect(discardedTriggers(r)).toEqual([]);
    expect(TRIGGER_DISCARD_WINDOW_SEC).toBeGreaterThan(0);
  });

  // Missing inputs return [] (nothing to pair) rather than throwing.
  test("no skips, no triggers, or an unread Discussion yields nothing rather than throwing", () => {
    expect(discardedTriggers(piRow({ adID: "a" }))).toEqual([]);
    expect(discardedTriggers(undefined)).toEqual([]);
  });
});

// ── The sheet — keyed by MERCHANT, so a Completed readiness cannot mask it ────

// The sheet is keyed by merchant, so a Completed readiness (off EnrichmentStage2 Issues) cannot
// hide the discards — the original miss.
test.describe("the 'Enrichment Skipped (Discussion)' sheet", () => {
  const build = async (pis: PiRow[] | null, rows: Row[] = [row({ AdID: "sample-store.example" })]) =>
    XLSX.read(await buildOutputExcel(parse(rows), pis, null), { type: "buffer" });
  const sheetRows = async (pis: PiRow[] | null, rows?: Row[]) =>
    XLSX.utils.sheet_to_json<Record<string, string | number>>(partSheet(await build(pis, rows), "Enrichment Skipped (Discussion)"));

  test("a merchant whose readiness is Completed is NOT on EnrichmentStage2 Issues — and IS here", async () => {
    const wb = await build([FULL]);
    const e2 = XLSX.utils.sheet_to_json<Record<string, string>>(partSheet(wb, "EnrichmentStage2 Issues"));
    expect(e2.find(r => r.AdID === FULL.adID), "Completed enrichment keeps it off the issues sheet").toBeUndefined();
    const here = (await sheetRows([FULL]))[0];
    expect(here.adID).toBe(FULL.adID);
    expect(here.Skips).toBe(3);
    expect(here["Triggers DISCARDED"]).toBe(3);
    expect(String(here["Latest Reason"])).toBe("already_triggered");
    expect(String(here["Verdict"])).toMatch(/RETRIGGER IS A NO-OP/);
    expect(String(here["Latest Discarded Trigger"])).toContain(HUMAN);
    expect(String(here["Reasons (all, counted)"])).toContain("already_triggered ×3");
    expect(String(here["Latest Skip (verbatim)"])).toBe(SKIP_TEXT);
  });

  // not_live with no discarded trigger is by design and stays off.
  test("a not_live-only merchant with nothing discarded stays off it — that case is by design", async () => {
    const items = [skipItem("2026-09-01T00:00:00Z", "Enrichment was skipped (reason: not_live)")];
    const quiet = piRow({ adID: "q", enrichSkips: parseEnrichmentSkips(items), manualTriggers: [] });
    expect(await sheetRows([quiet], [row({ AdID: "q" })])).toEqual([]);
  });

  // A manual trigger answered with not_live was still wasted, so it is listed.
  test("…but a trigger discarded as not_live IS listed — a wasted trigger either way", async () => {
    const items = [manualItem("2026-09-01T00:00:00Z"), skipItem("2026-09-01T00:00:05Z", "Enrichment was skipped (reason: not_live)")];
    const r = piRow({ adID: "q", enrichSkips: parseEnrichmentSkips(items), manualTriggers: parseManualTriggers(items) });
    const [only] = await sheetRows([r], [row({ AdID: "q" })]);
    expect(only["Triggers DISCARDED"]).toBe(1);
    expect(String(only["Verdict"])).toMatch(/not live/i);
  });

  // §8 written even when empty: the part's header survives the merge, with zero data rows.
  test("it is written even when EMPTY — no rows must read as 'no trigger was ever discarded'", async () => {
    const wb = await build([piRow({ adID: "sample-store.example" })]);
    expect(wb.SheetNames).toContain(mergedSheetOf("Enrichment Skipped (Discussion)"));
    expect(readSheetPart(wb, "Enrichment Skipped (Discussion)")[0]?.length, "its header survives the merge").toBeGreaterThan(0);
    expect(XLSX.utils.sheet_to_json(partSheet(wb, "Enrichment Skipped (Discussion)"))).toEqual([]);
  });

  // The discards are also reported in the Summary text.
  test("the Summary reports the discarded retriggers — not left on one sheet nobody opens", async () => {
    const text = (XLSX.utils.sheet_to_json(partSheet(await build([FULL]), "Summary"), { header: 1, blankrows: false }) as unknown[][])
      .flat().map(v => String(v ?? "")).join("\n");
    expect(text).toContain("ENRICHMENT SKIPPED (Discussion)");
    expect(text).toContain("Manual retriggers DISCARDED by the pipeline");
  });
});

// ── The work list stops telling you to fire a no-op ──────────────────────────

// Missing Steps (Action) must not say "never triggered" for a step whose triggers were discarded
// (the sheet said so for a step fired 36 times).
test.describe("Missing Steps (Action)", () => {
  // Runs missingStepRows with an empty retrigger ledger and a 6h cooldown argument.
  const rowsFor = (r: PiRow) =>
    missingStepRows(parse([row({ AdID: r.adID })]), [r], retriggerHistory(), 6);

  test("a step whose triggers are DISCARDED never reads 'never triggered'", () => {
    const [m] = rowsFor(FULL);
    expect(m.step).toBe("AdvertiserEnrichmentConfig");
    expect(m.action).not.toMatch(/never triggered/i);
    expect(m.action).toMatch(/DISCARDED \(already_triggered\)/);
    expect(m.why).toMatch(/Another retrigger is a no-op/);
  });

  test("the row names the discard — how many, when, by whom, and the pipeline's reason", () => {
    const [m] = rowsFor(FULL);
    expect(m.discardedNote).toMatch(/3 manual trigger\(s\) DISCARDED/);
    expect(m.discardedNote).toContain(HUMAN);
    expect(m.discardedNote).toContain("already_triggered");
  });

  // No discards ⇒ the note is empty and the guardrail's own Yes/No verdict is untouched.
  test("a merchant with no discards is unchanged — the old verdict still stands", () => {
    const [m] = rowsFor(piRow({ adID: "clean-one" }));
    expect(m.discardedNote).toBe("");
    expect(m.action).toMatch(/^(Yes|No)/);
  });

  // Column presence; no data row is wider than its header.
  test("the sheet carries the column", async () => {
    const wb = XLSX.read(await buildOutputExcel(parse([row({ AdID: FULL.adID })]), [FULL], null), { type: "buffer" });
    const aoa = XLSX.utils.sheet_to_json<string[]>(partSheet(wb, "Missing Steps (Action)"), { header: 1, blankrows: false });
    expect(aoa[0]).toContain("Trigger DISCARDED (Discussion)");
    for (const r of aoa.slice(1)) expect(r.length).toBeLessThanOrEqual(aoa[0].length);
  });
});

// ── The skip ON the enrichment row (2026-11-04, ops) ──────────────────────────
// "These merchants are either enrichment skipped or not live — why is there no indication?"
// The EnrichmentStage2 Issues row read "Enrichment Stage 2 status failed" while the skips sat
// on a separate Kind row of the merged sheet. The row now says it itself.

test.describe("'Enrichment Skipped' on the EnrichmentStage2 Issues row", () => {
  // enrichmentSkipLabel: unread ⇒ UNKNOWN, read+empty ⇒ "none", else counts + meaning; not_live
  // on a Shipped merchant is flagged as a contradiction.
  test("label: UNKNOWN when unread, none when read and clean, counted + meaning otherwise", () => {
    expect(enrichmentSkipLabel(undefined, "Shipped")).toBe("UNKNOWN — Discussion not read");
    expect(enrichmentSkipLabel({ enrichSkips: [] }, "Shipped")).toBe("none");
    expect(enrichmentSkipLabel(FULL, "Shipped")).toMatch(/^SKIPPED ×3 \(already_triggered ×3\) — latest already_triggered @ .* — RETRIGGER IS A NO-OP/);
    const nl = { enrichSkips: [{ reason: "not_live", ts: at("2026-11-03T14:30:03Z"), text: "Enrichment was skipped (reason: not_live)" }] };
    expect(enrichmentSkipLabel(nl, "Shipped")).toMatch(/⚠ pipeline says NOT LIVE while the state is Shipped/);
    expect(enrichmentSkipLabel(nl, "Merchant Testing")).toMatch(/not live yet — expected before ship/);
  });

  // Column placement: right after Enrichment Blocker on the same row.
  test("the row carries it, next to Enrichment Blocker", async () => {
    const pi = { ...FULL, readinessEnrichmentStatus: "NotStarted" } as PiRow;
    const wb = XLSX.read(await buildOutputExcel(parse([row({ AdID: FULL.adID, EnrichmentStage2Status: "NotStarted" })]), [pi], null), { type: "buffer" });
    const aoa = XLSX.utils.sheet_to_json<string[]>(partSheet(wb, "EnrichmentStage2 Issues"), { header: 1, blankrows: false });
    const head = aoa[0];
    expect(head.indexOf("Enrichment Skipped")).toBe(head.indexOf("Enrichment Blocker") + 1);
    const r = aoa.find(x => x[head.indexOf("AdID")] === FULL.adID)!;
    expect(r[head.indexOf("Enrichment Skipped")]).toMatch(/^SKIPPED ×3/);
  });
});

// ── One row per merchant on "Enrichment Issues" (2026-12-07, ops: "enrichment has some duplicate") ──

// BOTH is on both parts (NotStarted + discards), ONLY on Stage 2 only, FULL on Skipped only
// (readiness Completed). Guards the 2026-12-07 duplicate-row complaint.
test.describe("a merchant on BOTH parts is ONE row on Enrichment Issues", () => {
  const BOTH = { ...FULL, adID: "sample-store.example", readinessEnrichmentStatus: "NotStarted" } as PiRow;
  const ONLY = piRow({ adID: "sample-store.example", readinessEnrichmentStatus: "NotStarted" });
  const rows = [row({ AdID: BOTH.adID, EnrichmentStage2Status: "NotStarted" }),
                row({ AdID: ONLY.adID, EnrichmentStage2Status: "NotStarted" }),
                row({ AdID: FULL.adID })];
  const build = async () => XLSX.read(await buildOutputExcel(parse(rows), [BOTH, ONLY, FULL], null), { type: "buffer" });

  test("one row, Kind names both parts, both parts' columns filled", async () => {
    const wb = await build();
    const merged = XLSX.utils.sheet_to_json<Record<string, string | number>>(wb.Sheets["Enrichment Issues"]);
    const mine = merged.filter(r => r.adID === BOTH.adID);
    expect(mine, "no duplicate row").toHaveLength(1);
    expect(mine[0].Kind).toBe("EnrichmentStage2 Issues + Enrichment Skipped (Discussion)");
    expect(mine[0].EnrichmentStage2).toBe("Missing");          // Stage 2 part
    expect(mine[0]["Triggers DISCARDED"]).toBe(3);             // Skipped part
    // A merchant on one part only keeps its plain Kind.
    expect(merged.find(r => r.adID === ONLY.adID)?.Kind).toBe("EnrichmentStage2 Issues");
    expect(merged.find(r => r.adID === FULL.adID)?.Kind).toBe("Enrichment Skipped (Discussion)");
  });

  // readSheetPart must still return each old sheet whole, so BOTH appears in both reads.
  test("each old sheet still reads back whole — the folded merchant is on both", async () => {
    const wb = await build();
    const ids = (name: string) => readSheetPart(wb, name).slice(1).map(r => String(r[0]));
    expect(ids("EnrichmentStage2 Issues").sort()).toEqual([BOTH.adID, ONLY.adID].sort());
    expect(ids("Enrichment Skipped (Discussion)").sort()).toEqual([BOTH.adID, FULL.adID].sort());
  });

  // The WHERE TO LOOK guide on Visual Summary announces the fold count.
  test("the guide says how many were folded", async () => {
    const wb = await build();
    const vs = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets["Visual Summary"], { header: 1 }).map(r => (r ?? []).map(String));
    expect(vs.some(r => /1 merchant\(s\) are on more than one Kind/.test(r[0] ?? ""))).toBe(true);
  });
});

// ── No blank trigger cell on Missing Steps (2026-12-07, export review) ─────────────────────

// msTriggerCells: every cell on Missing Steps explains an empty value. Base row = a P1
// AdvertiserEnrichmentConfig row with no stepKey (not retriggerable) and the Discussion read.
test.describe("msTriggerCells — every trigger cell says why it is empty", () => {
  const base = {
    adID: "a", state: "Shipped", group: "shipped", step: "AdvertiserEnrichmentConfig", stepKey: "",
    expected: false, why: "", lastTriggered: "", triggerCount: 0, triggerSource: "",
    manualNote: "", merchantNote: "", discardedNote: "", action: "", discussionRead: true,
    pri: "P1", priLabel: "", guard: "", guardWhy: "", autoEligible: false,
  } as unknown as MissingStepRow;

  test("never fired + discarded enrichment triggers: says the discards were not THIS step", () => {
    const c = msTriggerCells({ ...base, discardedNote: "3 manual trigger(s) DISCARDED by the pipeline" });
    expect(c.last).toMatch(/this step never fired.*enrichment triggers/);
    expect(c.source).toBe("— never triggered");
    expect(c.manual).toBe("n/a — not a retriggerable step key");
    expect(c.discarded).toContain("3 manual trigger(s) DISCARDED");
  });

  test("read and clean ⇒ 'none'; NOT read ⇒ UNKNOWN, never 'none'", () => {
    const read = msTriggerCells({ ...base, stepKey: "ProductIngestion" });
    expect(read.manual).toMatch(/^none — /);
    expect(read.discarded).toMatch(/^none — /);
    expect(read.last).toBe("(no record)");
    const unread = msTriggerCells({ ...base, stepKey: "ProductIngestion", discussionRead: false });
    expect(unread.manual).toBe("UNKNOWN — Discussion not read");
    expect(unread.discarded).toBe("UNKNOWN — Discussion not read");
  });

  test("a real note is printed as-is", () => {
    const c = msTriggerCells({ ...base, stepKey: "ProductIngestion", manualNote: "1 manual trigger(s): latest 2h ago",
      lastTriggered: "2026-12-07T10:00:00Z", triggerSource: "discussion (manual)" });
    expect(c.manual).toBe("1 manual trigger(s): latest 2h ago");
    expect(c.source).toBe("discussion (manual)");
  });
});

// ── G4 — the escalation point for Enrichment FAILED (2026-12-07, §4.5) ─────────────────────

// G4: below ENRICHMENT_ESCALATE_AT merchants with Enrichment FAILED it is a count; at the
// threshold it says ESCALATE and lists every adID, also on the Visual Summary.
test.describe("G4 — Enrichment FAILED escalates at the threshold, with the adIDs ready", () => {
  test("below the threshold: a count, no list", () => {
    const e = enrichmentEscalation(Array.from({ length: ENRICHMENT_ESCALATE_AT - 1 }, (_, i) => `m${i}`));
    expect(e.escalate).toBe(false);
    expect(e.list).toBe("");
    expect(e.line).toMatch(/below the escalation point/);
  });

  test("at the threshold: ESCALATE, and every adID in the list", () => {
    const ids = Array.from({ length: ENRICHMENT_ESCALATE_AT }, (_, i) => `m${i}.myshopify.com`);
    const e = enrichmentEscalation(ids);
    expect(e.escalate).toBe(true);
    expect(e.line).toMatch(/ESCALATE to the Enrichment team/);
    expect(e.list.split(", ")).toEqual(ids);
  });

  test("the Visual Summary carries the line under ENRICHMENT FAILED", async () => {
    const rows = Array.from({ length: ENRICHMENT_ESCALATE_AT }, (_, i) =>
      row({ AdID: `f${i}.myshopify.com`, EnrichmentStage2Status: "Failed" }));
    const pis = rows.map(r => piRow({ adID: r.AdID, readinessEnrichmentStatus: "Failed" }));
    const wb = XLSX.read(await buildOutputExcel(parse(rows), pis, null), { type: "buffer" });
    const vs = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets["Visual Summary"], { header: 1 }).map(r => (r ?? []).map(String));
    const at = vs.findIndex(r => (r[0] ?? "").startsWith("ENRICHMENT FAILED"));
    expect(vs[at][1]).toBe(String(ENRICHMENT_ESCALATE_AT));
    expect(vs[at + 1][0]).toMatch(/ESCALATE/);
    expect(vs[at + 1][2]).toContain("sample-store.example");
  });
});
