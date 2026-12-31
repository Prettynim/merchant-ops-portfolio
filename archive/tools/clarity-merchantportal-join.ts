/*
 * tools/clarity-merchantportal-join.ts
 *
 * Join the three pieces of the follow-up re-check into one sheet:
 *   1. the merchant-domain ↔ Analytics Project ID map (input, with "(not captured)" gaps)
 *   2. Analytics project → Website URL  (tools/clarity-domain-lookup.ts)
 *   3. MerchantPortal current state per domain (tools/merchantportal-status.ts)
 *
 *   npx tsx tools/clarity-merchantportal-join.ts
 */
import * as fs from "fs";
import * as path from "path";
import * as XLSX from "xlsx";

const ROOT = process.cwd();
const DATE = "2026-08-04";
const MAP  = path.join(ROOT, "tools", "data", `clarity-domain-map-${DATE}.tsv`);
const CLAR = path.join(ROOT, `${DATE}_Clarity-Resolved-Domains.csv`);
const SEM  = path.join(ROOT, `${DATE}_MerchantPortal-Recheck.csv`);

const csv = (p: string): Record<string, string>[] =>
  XLSX.utils.sheet_to_json(XLSX.read(fs.readFileSync(p), { type: "buffer" }).Sheets.Sheet1
    ?? XLSX.read(fs.readFileSync(p), { type: "buffer" }).Sheets[XLSX.read(fs.readFileSync(p), { type: "buffer" }).SheetNames[0]], { defval: "" });

// 1. map — dedupe on domain+projectId, keeping first-seen order
const seen = new Set<string>();
const map: { domain: string; pid: string }[] = [];
for (const line of fs.readFileSync(MAP, "utf8").split(/\r?\n/).slice(1)) {
  if (!line.trim()) continue;
  const [domain, pid] = line.split("\t").map(s => s.trim());
  const key = `${domain}|${pid}`;
  if (seen.has(key)) continue;
  seen.add(key);
  map.push({ domain, pid });
}

// 2. Analytics resolutions, keyed by project ID
const clarity = new Map<string, Record<string, string>>();
for (const r of csv(CLAR)) clarity.set(String(r["Project ID"]).trim(), r);

// 3. MerchantPortal results, keyed by the domain that was searched
const sem = new Map<string, Record<string, string>>();
for (const r of csv(SEM)) sem.set(String(r["Input (as provided)"]).trim().toLowerCase(), r);

const MISSING = new Set(["(not captured)", "za"]);   // values that are not usable domains

const header = [
  "Merchant Domain (input)", "Project ID", "Domain Resolved From Analytics", "Effective Domain",
  "Analytics Lookup", "MerchantPortal Status", "AdId (resolved)", "JS Enabled",
  "Script Injection Enabled", "Tests Passed", "Platform", "IsAgentInstalled", "Found in MerchantPortal", "Action",
];

const rows: (string | number)[][] = [];
for (const m of map) {
  const cl       = clarity.get(m.pid);
  const resolved = cl?.Status === "OK" ? String(cl["Domain (for MerchantPortal)"]) : "";
  const usable   = !MISSING.has(m.domain) && m.domain;
  const effective = usable ? m.domain : resolved;
  const s        = effective ? sem.get(effective.toLowerCase()) : undefined;

  const clarityNote = !usable
    ? (cl ? (cl.Status === "OK" ? `resolved → ${resolved}` : String(cl.Status)) : "not looked up")
    : "not needed";

  const action =
    !effective                            ? "BLOCKED — no domain (Analytics access needed)"
    : !s                                  ? "not checked"
    : s["Found in MerchantPortal"] === "No"     ? "NOT IN SEMANTIQ — verify domain"
    : s["JS Enabled"] === "False"         ? "JS disabled"
    : s["JS Enabled"] === "Unknown"       ? "JS unknown (usually uninstalled)"
    : "OK";

  rows.push([
    m.domain, m.pid, resolved, effective, clarityNote,
    s?.Status ?? "", s?.["AdId (resolved)"] ?? "", s?.["JS Enabled"] ?? "",
    s?.["Script Injection Enabled"] ?? "", s?.["Tests Passed"] ?? "", s?.Platform ?? "",
    s?.IsAgentInstalled ?? "", s?.["Found in MerchantPortal"] ?? "", action,
  ]);
}

const wb = XLSX.utils.book_new();
const ws = XLSX.utils.aoa_to_sheet([header, ...rows]);
ws["!cols"] = [{ wch: 32 }, { wch: 14 }, { wch: 28 }, { wch: 30 }, { wch: 24 }, { wch: 20 },
               { wch: 34 }, { wch: 12 }, { wch: 22 }, { wch: 13 }, { wch: 13 }, { wch: 16 }, { wch: 16 }, { wch: 40 }];
ws["!autofilter"] = { ref: ws["!ref"] as string };
XLSX.utils.book_append_sheet(wb, ws, "Recheck");

const tally = (v: string[]) => { const m = new Map<string, number>(); for (const x of v) m.set(x, (m.get(x) ?? 0) + 1); return [...m.entries()].sort((a, b) => b[1] - a[1]); };
const sum: (string | number)[][] = [["Metric", "Count"], ["Rows (deduped domain+project)", rows.length], [], ["── Action ──", ""]];
for (const [k, v] of tally(rows.map(r => String(r[13])))) sum.push([k, v]);
sum.push([], ["── MerchantPortal status ──", ""]);
for (const [k, v] of tally(rows.map(r => String(r[5] || "(not checked)")))) sum.push([k, v]);
sum.push([], ["── JS Enabled ──", ""]);
for (const [k, v] of tally(rows.map(r => String(r[7] || "(none)")))) sum.push([k, v]);
const wsS = XLSX.utils.aoa_to_sheet(sum);
wsS["!cols"] = [{ wch: 46 }, { wch: 10 }];
XLSX.utils.book_append_sheet(wb, wsS, "Summary");

const out = path.join(ROOT, `${DATE}_Clarity-MerchantPortal-Recheck.xlsx`);
const writeSafe = (t: string, w: (p: string) => void) => {
  for (const p of [t, t.replace(/(\.[^.]+)$/, " (2)$1")]) {
    try { w(p); return p; } catch (e: any) { if (!["EBUSY", "EPERM", "EACCES"].includes(e?.code)) throw e; }
  }
  return null;
};
const wx = writeSafe(out, p => XLSX.writeFile(wb, p));
const wc = writeSafe(out.replace(/\.xlsx$/, ".csv"), p => fs.writeFileSync(p, XLSX.utils.sheet_to_csv(ws)));

console.log(`Wrote ${wx}\n      ${wc}\n`);
console.log(`Rows: ${rows.length}`);
for (const [k, v] of tally(rows.map(r => String(r[13])))) console.log(`  ${k.padEnd(46)} ${v}`);
