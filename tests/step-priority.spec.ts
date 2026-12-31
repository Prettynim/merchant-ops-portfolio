/**
 * The Step Matrix priority row (2026-12-18): who sends each step — Auto · Review · By hand — derived from the walk and
 * the automatic send, never a second table (§5). Labels are words, never P0 / P1 (P1–P5 are the state bands).
 */
import { test, expect } from "@playwright/test";
import * as fs from "fs";
import path from "path";
import { pathToFileURL } from "url";
import { stepPriority, stepPriorityTable, priorityMissing, STEP_TIER_LABEL } from "../tools/modules/step-priority";
import { EXPECTED_STEPS } from "../tools/modules/product-index";
import { AUTO_SEND_KEYS } from "../tools/modules/fix-auto-send";
import { WALK_ORDER } from "../tools/modules/retrigger-plan";

const importEsm = new Function("u", "return import(u)") as (u: string) => Promise<any>;
const APP = path.join(__dirname, "..", "tools", "public", "app");
const mod = (f: string) => importEsm(pathToFileURL(path.join(APP, f)).href);

test("TABLE: every Step Matrix column has one priority, from the walk and the automatic send", () => {
  const t = Object.fromEntries(stepPriorityTable(EXPECTED_STEPS.map(e => e.label)).map(p => [p.label, p.tier]));
  expect(t).toEqual({
    "Webhook Registration": "auto", "Metadata Update": "auto",
    "Product Ingestion": "review", "Collection Ingestion": "review",
    "VectorIndex Product Index Creation": "review", "VectorIndex Collection Index Creation": "review",
    "Search Configuration": "review", "Set Configs on CosmosDB": "review",       // both are the All Advertiser Configs slot
    "Brand Voice Configuration": "review", "Client Configuration": "review", "Enrichment Pipeline": "review",
    "Shop Policies Configuration": "by_hand", "Entry Point Creation": "by_hand",
    "Enrichment Completion": "by_hand", "Enrichment Trigger Index": "by_hand",
  });
  expect(Object.values(STEP_TIER_LABEL)).toEqual(["Auto", "Review", "By hand"]);
});

test("ONE RULE: Auto = exactly the automatic send's keys; every walk slot is Auto or Review; a name off the walk is By hand", () => {
  for (const s of WALK_ORDER) for (const n of s.names) {
    const p = stepPriority(n);
    expect(p.tier, n).toBe(AUTO_SEND_KEYS.has(s.key) ? "auto" : "review");
    expect(p.key, n).toBe(s.key);
  }
  expect(stepPriority("Something New").tier).toBe("by_hand");
  expect(stepPriority("Something New").why).toMatch(/never sends it/);
  expect(stepPriority("VectorIndex Product Index Creation").why).toMatch(/daily cap/);
  expect(stepPriority("Set Configs on CosmosDB").why).toMatch(/FIX_QUEUE_CONFIGS_SEND/);
  expect(stepPriority("Metadata Update").why).toMatch(/only when FIX_QUEUE_AUTO_SEND=on/);
});

test("COUNTS: only an exact MISSING cell counts; Failed and an unread blank never do", () => {
  const labels = ["Metadata Update", "Product Ingestion", "Entry Point Creation"];
  const rows = [
    { cells: { "Metadata Update": "MISSING", "Product Ingestion": "MISSING", "Entry Point Creation": "MISSING" } },
    { cells: { "Metadata Update": "MISSING", "Product Ingestion": "Failed", "Entry Point Creation": "" } },
    { cells: {} },
  ];
  expect(priorityMissing(rows, labels)).toEqual({ auto: { cells: 2, merchants: 2 }, review: { cells: 1, merchants: 1 }, by_hand: { cells: 1, merchants: 1 } });
});

test("WIRING: the Step Matrix sends the priority with every start and done, and exports a Step Priority sheet", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "tools", "modules", "step-matrix.ts"), "utf8");
  expect(src).toContain("jsonRes(res, 200, { started: true, count: ids.length, priority: smPriority() });");
  expect(src).toContain("jsonRes(res, 200, { started: true, group: key, label: g.label, priority: smPriority() });");
  expect(src).toContain("missingByTier: priorityMissing(matrix,");
  expect(src).toContain('XLSX.utils.book_append_sheet(wb, wsP, "Step Priority");');
});

test("APP: the filter keeps merchants missing a step of that priority; unread rows are never filtered in", async () => {
  const { smPriorityView } = await mod("board.mjs");
  const priority = { steps: [{ label: "Metadata Update", tier: "auto" }, { label: "Product Ingestion", tier: "review" }, { label: "Entry Point Creation", tier: "by_hand" }] };
  const rows = [
    { adID: "a", sm: { cells: { "Metadata Update": "MISSING", "Product Ingestion": "Success" } } },
    { adID: "b", sm: { cells: { "Metadata Update": "Success", "Product Ingestion": "MISSING", "Entry Point Creation": "MISSING" } } },
    { adID: "c", sm: { cells: { "Product Ingestion": "Failed" } } },
    { adID: "d" },                                                    // not read — UNKNOWN
  ];
  const all = smPriorityView(rows, priority, "");
  expect(all.rows.map((r: any) => r.adID)).toEqual(["a", "b", "c", "d"]);
  expect(all.counts).toEqual({ auto: 1, review: 1, by_hand: 1 });
  expect(smPriorityView(rows, priority, "auto").rows.map((r: any) => r.adID)).toEqual(["a"]);
  expect(smPriorityView(rows, priority, "review").rows.map((r: any) => r.adID)).toEqual(["b"]);
  expect(smPriorityView(rows, priority, "by_hand").rows.map((r: any) => r.adID)).toEqual(["b"]);
  expect(smPriorityView(rows, null, "").counts).toEqual({ auto: 0, review: 0, by_hand: 0 });
});
