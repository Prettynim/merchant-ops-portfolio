/**
 * THE tab order of the full export (2026-12-18, export UX review): START HERE → WORK → REFERENCE → DIAGNOSTICS, and the
 * WHERE TO LOOK guide grouped the same way. Diagnostics stay VISIBLE, last (ops). A tab nobody placed fails here.
 */
import { test, expect } from "@playwright/test";
import * as XLSX from "xlsx";
import { categorize, buildOutputExcel, EXPORT_TAB_GROUPS, exportTabGroup, orderExportTabs, type PiRow } from "../tools/modules/mcp-validation";

const row = (o: Record<string, string>) => ({ Experience: "MCP", Platform: "Shopify", ReadinessRead: "Yes", Status: "Shipped",
  CosmosMetadata: JSON.stringify({ isEligible: "Eligible", status: "Onboarded" }), SafetyCheckStatus: "Safe", IsJSEnabled: "True", ...o });
const pi = (adID: string) => ({ adID, verdict: "ok", statusLabel: "", errorDetails: "", failedSteps: [], skippedSteps: [], missingRequired: [],
  allSteps: [], readinessEnrichmentStatus: "", discussionRead: true } as unknown as PiRow);
const GROUPS = ["start", "work", "reference", "diagnostics"];

test("the full export runs START → WORK → REFERENCE → DIAGNOSTICS, and every tab it writes is placed by name", async () => {
  const p = categorize([row({ AdID: "sample-store.example" }), row({ AdID: "sample-store.example", Status: "Bug Fixing" })],
    { sheetName: "Index", sheetNames: ["Index"], reupload: false } as never);
  for (const ix of [null, [pi("sample-store.example"), pi("sample-store.example")]]) {
    const names = XLSX.read(await buildOutputExcel(p, ix), { type: "buffer" }).SheetNames;
    const listed = new Set(EXPORT_TAB_GROUPS.flatMap(g => g.tabs));
    expect(names.filter(n => !listed.has(n))).toEqual([]);   // a new tab must be placed in EXPORT_TAB_GROUPS
    const g = names.map(n => GROUPS.indexOf(exportTabGroup(n)));
    expect(g).toEqual([...g].sort((x, y) => x - y));
    expect(names.slice(0, 2)).toEqual(["Visual Summary", "Summary"]);
    if (ix) {
      expect(names.indexOf("Missing Steps (Action)")).toBe(2);   // the first worklist right after the summaries
      const diag = EXPORT_TAB_GROUPS.find(x => x.group === "diagnostics")!.tabs.filter(n => names.includes(n));
      expect(diag.length).toBeGreaterThan(0);
      expect(names.slice(-diag.length)).toEqual(diag);   // visible, last, in the listed order
    }
  }
});

test("orderExportTabs: an unlisted tab is REFERENCE, after the listed ones; never first, never lost", () => {
  expect(orderExportTabs(["Error Catalog", "Brand New Tab", "Index", "Summary", "Test Failed", "Visual Summary"]))
    .toEqual(["Visual Summary", "Summary", "Test Failed", "Index", "Brand New Tab", "Error Catalog"]);
});

test("WHERE TO LOOK is grouped under the same four titles, in order", async () => {
  const p = categorize([row({ AdID: "sample-store.example" })], { sheetName: "Index", sheetNames: ["Index"], reupload: false } as never);
  const vs = XLSX.utils.sheet_to_json<unknown[]>(XLSX.read(await buildOutputExcel(p, [pi("sample-store.example")]), { type: "buffer" }).Sheets["Visual Summary"], { header: 1 });
  const col = vs.map(r => String(r[0] ?? ""));
  const at = (t: string) => col.indexOf(t);
  const titles = EXPORT_TAB_GROUPS.filter(g => g.group !== "start").map(g => g.title);
  for (const t of titles) expect(at(t)).toBeGreaterThan(at("WHERE TO LOOK"));
  expect(titles.map(at)).toEqual([...titles.map(at)].sort((a, b) => a - b));
  expect(col.findIndex(c => c.startsWith("Missing Steps (Action)"))).toBeGreaterThan(at(titles[0]));
  expect(col.findIndex(c => c.startsWith("Error Catalog"))).toBeGreaterThan(at(titles[2]));
});

// The retrigger-only workbooks (Waitlisted · Pending · Bug Fixing · the two Blocked pulls) had no order rule, no column
// trimming and no guide (2026-12-18 UX review). Same four groups now; a Blocked pull's Action tab before Retrigger Now.
test("retrigger-only workbooks: same four groups, every tab placed, a WHERE TO LOOK guide on the Summary", async () => {
  const { LIVE_DATASETS, RETRIGGER_TAB_GROUPS } = await import("../tools/modules/mcp-validation");
  const listed = new Set(RETRIGGER_TAB_GROUPS.flatMap(g => g.tabs));
  for (const key of ["waitlisted_retrigger", "pending_all", "bugfixing_mcp", "blocked_safety_all", "blocked_merchant_all"] as const) {
    const ds = LIVE_DATASETS[key];
    const st = ds.statuses![0];
    const p = categorize([row({ AdID: "sample-store.example", Status: st })],
      { sheetName: "Index", sheetNames: ["Index"], reupload: false, population: ds.population, datasetLabel: ds.label, retriggerStates: ds.statuses,
        retriggerOnly: { workbook: ds.workbook } } as never);
    const wb = XLSX.read(await buildOutputExcel(p, [pi("sample-store.example")]), { type: "buffer" });
    const names = wb.SheetNames;
    expect(names.filter(n => !listed.has(n)), key).toEqual([]);
    const g = names.map(n => GROUPS.indexOf(exportTabGroup(n, RETRIGGER_TAB_GROUPS)));
    expect(g, key).toEqual([...g].sort((x, y) => x - y));
    expect(names[0]).toBe("Summary");
    const sum = (XLSX.utils.sheet_to_json(wb.Sheets["Summary"], { header: 1 }) as unknown[][]).map(r => String(r[0] ?? ""));
    expect(sum, key).toContain("WHERE TO LOOK");
    expect(sum).toContain("WORK — one action per merchant");
    if (key.startsWith("blocked_")) {
      const own = key === "blocked_safety_all" ? "Blocked on Safety - Action" : "Blocked on Merchant - Action";
      expect(names[1], key).toBe(own);
      expect(names.indexOf(own)).toBeLessThan(names.indexOf("Retrigger Now"));
    }
  }
});
