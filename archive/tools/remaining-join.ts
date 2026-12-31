/*
 * tools/remaining-join.ts — final status for the 17 rows that survived the first re-check.
 * Analytics project → Website URL + myShopifyDomain → MerchantPortal (the myshopify form is what
 * MerchantPortal actually indexes, so a storefront domain alone often misses).
 *   npx tsx tools/remaining-join.ts
 */
import * as fs from "fs";
import * as path from "path";
import * as XLSX from "xlsx";

const ROOT = process.cwd(), DATE = "2026-08-04";
const read = (p: string): Record<string, string>[] => {
  const wb = XLSX.read(fs.readFileSync(p), { type: "buffer" });
  return XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: "" });
};

const REMAINING: [string, string][] = [
  ["modouge.shop", "v6uka2d0xl"], ["za", "xkt8i09c0j"], ["(not captured)", "wwn04zkoay"],
  ["(not captured)", "xfknr1env3"], ["asmellbt.com", "xbx1yraqgs"], ["atlance.in", "x8t5dzgkgy"],
  ["(not captured)", "x35qel309z"], ["(not captured)", "vjfmenmwnj"], ["canadapooch.com", "x0r4kribfa"],
  ["(not captured)", "x8gzlu83j3"], ["ivyusa.com", "u846trknqs"], ["esrtech.com", "wswulojelj"],
  ["esrtech.com", "wtwswf0tfq"], ["shopifypreview.com", "x8imf1sn8l"], ["maakaaachar.com", "x3ftwpc0tr"],
  ["simykebaby.com", "xnmodcsr2a"], ["therevenuesystemslab.com", "xioz1d3j5s"],
];

const clarity = new Map<string, Record<string, string>>();
for (const r of read(path.join(ROOT, `${DATE}_Clarity-Remaining.csv`))) clarity.set(String(r["Project ID"]).trim(), r);
const sem = new Map<string, Record<string, string>>();
for (const r of read(path.join(ROOT, `${DATE}_MerchantPortal-Remaining.csv`))) sem.set(String(r["Input (as provided)"]).trim().toLowerCase(), r);

const header = ["Merchant Domain (as given)", "Project ID", "Analytics Website URL", "myShopifyDomain",
  "MerchantPortal AdId", "MerchantPortal Status", "JS Enabled", "Script Injection", "Tests Passed",
  "Platform", "Domain Was Wrong?", "Outcome"];

const rows: (string | number)[][] = REMAINING.map(([given, pid]) => {
  const c = clarity.get(pid);
  if (!c || c.Status !== "OK")
    return [given, pid, "", "", "", "", "", "", "", "", "", `UNRESOLVED — Analytics ${c?.Status ?? "not looked up"}`];

  const site = String(c["Domain (for MerchantPortal)"] ?? ""), shop = String(c.myShopifyDomain ?? "");
  // MerchantPortal indexes the myshopify domain; the storefront domain frequently misses.
  const hit = (shop && sem.get(shop.toLowerCase())?.["Found in MerchantPortal"] === "Yes" ? sem.get(shop.toLowerCase()) : undefined)
           ?? (site && sem.get(site.toLowerCase())?.["Found in MerchantPortal"] === "Yes" ? sem.get(site.toLowerCase()) : undefined);

  const givenBad = given === "(not captured)" || given === "za";
  const wrong = givenBad ? "was blank/invalid"
    : (site && !site.includes(given.replace(/^www\./, "")) && !given.includes(site)) ? `YES — given "${given}"` : "no";

  return [given, pid, site, shop,
    hit?.["AdId (resolved)"] ?? "", hit?.Status ?? "NOT FOUND", hit?.["JS Enabled"] ?? "",
    hit?.["Script Injection Enabled"] ?? "", hit?.["Tests Passed"] ?? "", hit?.Platform ?? "",
    wrong, hit ? "RESOLVED" : "domain resolved but not in MerchantPortal"];
});

const wb = XLSX.utils.book_new();
const ws = XLSX.utils.aoa_to_sheet([header, ...rows]);
ws["!cols"] = [{ wch: 26 }, { wch: 13 }, { wch: 28 }, { wch: 34 }, { wch: 34 }, { wch: 20 },
               { wch: 11 }, { wch: 16 }, { wch: 13 }, { wch: 12 }, { wch: 26 }, { wch: 38 }];
ws["!autofilter"] = { ref: ws["!ref"] as string };
XLSX.utils.book_append_sheet(wb, ws, "Remaining");

const out = path.join(ROOT, `${DATE}_Remaining-Resolved.xlsx`);
const safe = (t: string, w: (p: string) => void) => {
  for (const p of [t, t.replace(/(\.[^.]+)$/, " (2)$1")]) {
    try { w(p); return p; } catch (e: any) { if (!["EBUSY", "EPERM", "EACCES"].includes(e?.code)) throw e; }
  }
  return null;
};
console.log("Wrote", safe(out, p => XLSX.writeFile(wb, p)));
console.log("      ", safe(out.replace(/\.xlsx$/, ".csv"), p => fs.writeFileSync(p, XLSX.utils.sheet_to_csv(ws))));
const t = new Map<string, number>();
for (const r of rows) t.set(String(r[11]), (t.get(String(r[11])) ?? 0) + 1);
console.log("");
for (const [k, v] of [...t.entries()].sort((a, b) => b[1] - a[1])) console.log(`  ${k.padEnd(46)} ${v}`);
