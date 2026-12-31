/**
 * tests/next-export.spec.ts — ops, 2026-12-16: "NEXT supports the Export option as well? make it so I can pull the
 * data as an export" → .xlsx Export on Today (the full workbook since 2026-12-16 — the same GET /mcp/export as
 * Classic) and on Merchants (the filtered list, not cut at 300).
 * The writer (tools/public/app/xlsx.mjs) is read back with the same xlsx library the server's exports use.
 */
import { test, expect } from "@playwright/test";
import path from "path";
import * as fs from "fs";
import { pathToFileURL } from "url";
import * as XLSX from "xlsx";

const importEsm = new Function("u", "return import(u)") as (u: string) => Promise<any>;
const APP = path.join(__dirname, "..", "tools", "public", "app");
const mod = () => importEsm(pathToFileURL(path.join(APP, "xlsx.mjs")).href);
const read = (bytes: Uint8Array) => XLSX.read(Buffer.from(bytes), { type: "buffer" });
const aoa = (wb: XLSX.WorkBook, name: string) => XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[name], { header: 1, defval: "" });

test("the writer: a valid workbook — sheets, numbers, Korean and XML-special text, long text cut at Excel's limit", async () => {
  const { xlsxBytes, crc32 } = await mod();
  expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);   // the standard CRC-32 check value
  const long = "x".repeat(40_000);
  const wb = read(xlsxBytes([
    { name: "A", rows: [["Name", "Count"], ["가맹점 <a&b> \"q\"", 3], ["", null], ["ctl\u0001char", long]] },
    { name: "B", rows: [["only"]], header: false },
  ]));
  expect(wb.SheetNames).toEqual(["A", "B"]);
  const a = aoa(wb, "A");
  expect(a[0]).toEqual(["Name", "Count"]);
  expect(a[1]).toEqual(["가맹점 <a&b> \"q\"", 3]);
  expect(a[3][0]).toBe("ctlchar");
  expect(String(a[3][1]).length).toBe(32767);
  expect(aoa(wb, "B")).toEqual([["only"]]);
});

test("sheet names are made safe and unique", async () => {
  const { sheetNames, colName } = await mod();
  expect(sheetNames(["a/b", "A/B", "", "x".repeat(40)])).toEqual(["a_b", "A_B_2", "Sheet3", "x".repeat(31)]);
  expect([0, 25, 26, 27, 701, 702].map(colName)).toEqual(["A", "Z", "AA", "AB", "ZZ", "AAA"]);
});

test("Merchants: every row the filter shows (not cut at 300), in screen order, with the filter written down", async () => {
  const { xlsxBytes, merchantSheets, merchantsFile } = await mod();
  const shown = Array.from({ length: 350 }, (_, i) => ({ adID: `m${i}.myshopify.com`, platform: "Shopify", state: i ? "Processing" : "",
    band: "P3", kind: "warn", sentence: "Missing Product Ingestion", action: i % 2 ? "Retrigger" : "", tag: "Missing a step" }));
  const wb = read(xlsxBytes(merchantSheets(shown, { filter: "Missing a step", search: "shop", pasted: 0, total: 2747, indexed: true,
    kindLabel: (k: string) => ({ warn: "Missing a step" } as Record<string, string>)[k] ?? k })));
  const m = aoa(wb, "Merchants");
  expect(m).toHaveLength(351);
  expect(m[0]).toEqual(["adID", "Platform", "State", "Band", "Verdict", "What is wrong", "Next move", "Tag"]);
  expect(m[1]).toEqual(["sample-store.example", "Shopify", "(blank)", "P3", "Missing a step", "Missing Product Ingestion", "Missing a step", "Missing a step"]);
  expect(m[2][6]).toBe("Retrigger");
  expect(m[350][0]).toBe("sample-store.example");
  const f = aoa(wb, "Filter");
  expect(f).toContainEqual(["Filter", "Missing a step"]);
  expect(f).toContainEqual(["Search", "shop"]);
  expect(f).toContainEqual(["Rows exported", 350]);
  expect(merchantsFile("Missing a step", "2026-12-16")).toBe("2026-12-16_Merchants-Missing-a-step.xlsx");
  expect(merchantsFile("All", "2026-12-16")).toBe("2026-12-16_Merchants.xlsx");
  expect(merchantsFile("UNKNOWN", "2026-12-16")).toBe("2026-12-16_Merchants-UNKNOWN.xlsx");
});

test("Today exports the full workbook; Merchants exports what the screen holds; both work read-only", () => {
  const app = fs.readFileSync(path.join(APP, "app.js"), "utf8");
  expect(app).toContain('from "/next/xlsx.mjs"');
  // Today's Export is the server's workbook (2026-12-16, ops), not a board list: lean (?lean=1, 2026-12-24) or Full (the Classic file).
  expect(app).toContain('"/mcp/export?lean=1"');
  expect(app).toContain('"/mcp/export"');
  expect(app).toContain("fetch(exportUrl)");
  expect(app).not.toMatch(/todaySheets|todayFile/);
  expect(app).toMatch(/merchantSheets\(shown,/);                                                  // the filtered rows, not shown.slice(0, 300)
  // No POST: the file is built in the browser, so the read-only view can export too.
  const x = fs.readFileSync(path.join(APP, "xlsx.mjs"), "utf8");
  expect(x).not.toMatch(/fetch\(|XMLHttpRequest/);
});
