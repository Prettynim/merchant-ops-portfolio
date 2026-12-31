/*
 * tools/js-disabled-report.ts — who has JavaScript disabled.
 *
 * Resolution order per merchant (the storefront domain alone is NOT enough: MerchantPortal
 * indexes the myShopifyDomain, so a direct domain search silently misses many stores):
 *   1. MerchantPortal search on the given merchant domain
 *   2. MerchantPortal search on the Analytics-resolved website URL / myShopifyDomain
 * Deduped to one row per Analytics project. Emits a JS Disabled sheet, an All Merchants
 * sheet, and an Unresolved sheet so nothing is silently dropped.
 *
 *   npx tsx tools/js-disabled-report.ts
 */
import * as fs from "fs";
import * as path from "path";
import * as XLSX from "xlsx";

const ROOT = process.cwd(), DATE = "2026-08-05";
const read = (p: string): Record<string, string>[] => {
  if (!fs.existsSync(p)) return [];
  const wb = XLSX.read(fs.readFileSync(p), { type: "buffer" });
  return XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: "" });
};

// ── Inputs ─────────────────────────────────────────────────────────────────────
const map: { domain: string; pid: string }[] = [];
const seenPair = new Set<string>();
for (const line of fs.readFileSync(path.join(ROOT, "tools", "data", `clarity-domain-map-${DATE}.tsv`), "utf8").split(/\r?\n/).slice(1)) {
  if (!line.trim()) continue;
  const [domain, pid] = line.split("\t").map(s => s.trim());
  const key = `${domain}|${pid}`;
  if (seenPair.has(key)) continue;
  seenPair.add(key);
  map.push({ domain, pid });
}

const clarity = new Map<string, Record<string, string>>();
for (const f of [`2026-08-04_Clarity-Remaining.csv`, `2026-08-04_Clarity-Resolved-Domains.csv`, `${DATE}_Clarity-Retry.csv`])
  for (const r of read(path.join(ROOT, f))) {
    const pid = String(r["Project ID"]).trim();
    if (!clarity.has(pid) || r.Status === "OK") clarity.set(pid, r);
  }

const sem = new Map<string, Record<string, string>>();
for (const f of [`${DATE}_MerchantPortal-JS.csv`, `${DATE}_MerchantPortal-JS-Round2.csv`])
  for (const r of read(path.join(ROOT, f))) {
    const k = String(r["Input (as provided)"]).trim().toLowerCase();
    if (!k) continue;
    if (!sem.has(k) || r["Found in MerchantPortal"] === "Yes") sem.set(k, r);
  }

const lookup = (d: string) => {
  if (!d) return undefined;
  const r = sem.get(d.trim().toLowerCase());
  return r && r["Found in MerchantPortal"] === "Yes" ? r : undefined;
};
const BAD = new Set(["(not captured)", "za"]);

// ── Resolve one row per project ────────────────────────────────────────────────
interface Out {
  domain: string; pid: string; clarityUrl: string; shopDomain: string;
  adID: string; status: string; js: string; inject: string; tests: string;
  platform: string; installed: string; via: string;
}
const byPid = new Map<string, Out>();
for (const m of map) {
  const c        = clarity.get(m.pid);
  const cOk      = c?.Status === "OK";
  const clarityUrl = cOk ? String(c!["Domain (for MerchantPortal)"] ?? "") : "";
  const shop       = cOk ? String(c!.myShopifyDomain ?? "") : "";
  const given      = BAD.has(m.domain) ? "" : m.domain;

  let hit = lookup(given), via = "merchant domain";
  if (!hit) { hit = lookup(shop);       via = "Analytics myShopifyDomain"; }
  if (!hit) { hit = lookup(clarityUrl); via = "Analytics website URL"; }
  if (!hit) via = cOk ? "unresolved — not in MerchantPortal" : `unresolved — Analytics ${c?.Status ?? "not looked up"}`;

  const row: Out = {
    domain: m.domain, pid: m.pid, clarityUrl, shopDomain: shop,
    adID: hit?.["AdId (resolved)"] ?? "", status: hit?.Status ?? "",
    js: hit?.["JS Enabled"] ?? "", inject: hit?.["Script Injection Enabled"] ?? "",
    tests: hit?.["Tests Passed"] ?? "", platform: hit?.Platform ?? "",
    installed: hit?.IsAgentInstalled ?? "", via,
  };
  const prev = byPid.get(m.pid);
  if (!prev || (!prev.adID && row.adID)) byPid.set(m.pid, row);
}
const all = [...byPid.values()];

// ── Sheets ─────────────────────────────────────────────────────────────────────
const HEAD = ["Merchant Domain", "Project ID", "AdId (MerchantPortal)", "JS Enabled", "Script Injection Enabled",
              "Status", "Tests Passed", "Platform", "Analytics Website URL", "myShopifyDomain", "Resolved Via"];
const toRow = (r: Out) => [r.domain, r.pid, r.adID, r.js, r.inject, r.status, r.tests, r.platform, r.clarityUrl, r.shopDomain, r.via];
const WIDTHS = [{ wch: 32 }, { wch: 13 }, { wch: 34 }, { wch: 11 }, { wch: 22 }, { wch: 20 }, { wch: 13 }, { wch: 12 }, { wch: 28 }, { wch: 32 }, { wch: 30 }];

const disabled  = all.filter(r => r.js === "False").sort((a, b) => a.domain.localeCompare(b.domain));
const unresolved = all.filter(r => !r.adID).sort((a, b) => a.via.localeCompare(b.via));

const wb = XLSX.utils.book_new();
for (const [name, rows] of [["JS Disabled", disabled], ["All Merchants", all], ["Unresolved", unresolved]] as [string, Out[]][]) {
  const ws = XLSX.utils.aoa_to_sheet([HEAD, ...rows.map(toRow)]);
  ws["!cols"] = WIDTHS;
  ws["!autofilter"] = { ref: ws["!ref"] as string };
  XLSX.utils.book_append_sheet(wb, ws, name);
}

const out = path.join(ROOT, `${DATE}_JS-Disabled-Merchants.xlsx`);
const safe = (t: string, w: (p: string) => void) => {
  for (const p of [t, t.replace(/(\.[^.]+)$/, " (2)$1")]) {
    try { w(p); return p; } catch (e: any) { if (!["EBUSY", "EPERM", "EACCES"].includes(e?.code)) throw e; }
  }
  return null;
};
console.log("Wrote", safe(out, p => XLSX.writeFile(wb, p)));
console.log("      ", safe(out.replace(/\.xlsx$/, ".csv"),
  p => fs.writeFileSync(p, XLSX.utils.sheet_to_csv(XLSX.utils.aoa_to_sheet([HEAD, ...disabled.map(toRow)])))));

const t = (v: string[]) => { const m = new Map<string, number>(); for (const x of v) m.set(x, (m.get(x) ?? 0) + 1); return [...m.entries()].sort((a, b) => b[1] - a[1]); };
console.log(`\nprojects: ${all.length} · resolved: ${all.length - unresolved.length} · unresolved: ${unresolved.length}`);
console.log(`\nJS Enabled:`);
for (const [k, v] of t(all.map(r => r.js || "(unresolved)"))) console.log(`  ${k.padEnd(14)} ${v}`);
console.log(`\n=== JS DISABLED (${disabled.length}) ===`);
for (const r of disabled) console.log(`  ${(r.domain || r.clarityUrl).padEnd(32)} ${r.adID.padEnd(34)} ${r.status}`);
if (unresolved.length) {
  console.log(`\n=== UNRESOLVED (${unresolved.length}) — JS unknown ===`);
  for (const r of unresolved) console.log(`  ${(r.domain || "(no domain)").padEnd(32)} pid=${r.pid.padEnd(12)} ${r.via}`);
}
