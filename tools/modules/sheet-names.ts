/**
 * sheet-names.ts — short TAB names for the downloaded workbook (2026-12-11, ops: "report text too
 * long … make a short report name on export"). Long tabs (20–29 chars) were cut off in Excel's tab bar.
 *
 * A DISPLAY rename, applied once at the very end of the export (`shortSheetNames`). Every builder,
 * `readSheetPart`, FOCUS, MERGED_SHEETS and the test suite keep the internal names. Only the tab
 * names change, plus the references to them in the guide sheets (Visual Summary · Summary · Run
 * Status), so the WHERE TO LOOK guide names the tabs as they now read. A `↳ Kind = …` line is a merged
 * PART name (the value of the Kind column), not a tab, and is never rewritten — filtering by it must still work.
 * Cell data on every other sheet is untouched.
 */
import * as XLSX from "xlsx";

/** Internal sheet name → the tab name the user sees. Absent = unchanged. */
export const SHORT_SHEET_NAMES: Record<string, string> = {
  "Not Eligible (Out of Scope)": "Not Eligible",
  "No Analytics Project": "No Analytics",
  "Enrichment Issues": "Enrichment",
  "Resolved Since Last Run": "Since Last Run",
  "Portal Disagreements": "Portal Mismatch",
  "Product Index Issues": "Product Index",
  "Webhook Issues": "Webhooks",
  "Safety Cleared Not Progressed": "Safety Cleared",
  "Not Eligible - Safe Onboarded": "NE Safe Onboarded",
  "Blocked on Safety - Action": "BoS Action",
  "Blocked on Merchant - Action": "BoM Action",
  "Bug Fixing Worklist": "Bug Fixing",
  "Onboarding Failures": "Onboarding",
  "Shipped - Why Not BA": "Shipped Not BA",
  "Missing Steps (Action)": "Missing Steps",
  "Merchant-Side Ingestion": "Merchant-Side",
  "Green - Test Not Run": "Green Not Tested",
  // The retrigger-only workbooks' long tabs (2026-12-18 UX review).
  "Onboarding Partial-In Progress": "Onboarding Partial",
  "ProductIngestion Errors": "Ingestion Errors",
  "Held by Guardrail": "Held",
};

/** The sheets whose text names other tabs. */
const GUIDE_SHEETS = ["Visual Summary", "Summary", "Run Status"];

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// Longest first, one pass: "Not Eligible - Safe Onboarded" is never half-matched as "Not Eligible …".
const OLD_RE = new RegExp(Object.keys(SHORT_SHEET_NAMES).sort((a, b) => b.length - a.length).map(esc).join("|"), "g");

/**
 * Renames the workbook's tabs in place (order kept) and rewrites the guide sheets' references, then
 * adds a `TAB NAMES` block to the Visual Summary (new ← old), so a reader who knows the old names
 * finds every tab. Returns the same workbook.
 */
export function shortSheetNames(wb: XLSX.WorkBook): XLSX.WorkBook {
  const present = wb.SheetNames.filter(n => SHORT_SHEET_NAMES[n]);
  for (const n of wb.SheetNames) {
    const to = SHORT_SHEET_NAMES[n];
    if (to && wb.SheetNames.includes(to)) throw new Error(`short tab name "${to}" already used — cannot rename "${n}"`);
  }
  for (const g of GUIDE_SHEETS) {
    const ws = wb.Sheets[g];
    if (!ws) continue;
    for (const addr of Object.keys(ws)) {
      if (addr[0] === "!") continue;
      const c = ws[addr] as XLSX.CellObject;
      if (c.t !== "s" || typeof c.v !== "string" || /^\s*↳ Kind =/.test(c.v)) continue;
      // "<tab> — combined: <Kind> · <Kind>": the Kinds are part names (filter values), so only the tab is renamed.
      const cut = c.v.indexOf(" — combined: ");
      const head = cut < 0 ? c.v : c.v.slice(0, cut), tail = cut < 0 ? "" : c.v.slice(cut);
      const v = head.replace(OLD_RE, m => SHORT_SHEET_NAMES[m]) + tail;
      if (v !== c.v) { c.v = v; delete c.w; delete (c as { h?: string }).h; }
    }
  }
  wb.SheetNames = wb.SheetNames.map(n => {
    const to = SHORT_SHEET_NAMES[n];
    if (!to) return n;
    wb.Sheets[to] = wb.Sheets[n];
    delete wb.Sheets[n];
    return to;
  });
  const vs = wb.Sheets["Visual Summary"];
  if (vs && present.length) XLSX.utils.sheet_add_aoa(vs, [
    [""],
    ["TAB NAMES — shortened 2026-12-11 (same sheets, same data)", "", ""],
    ...present.map(n => [`  ${SHORT_SHEET_NAMES[n]}  ←  ${n}`, "", ""]),
  ], { origin: -1 });
  return wb;
}
