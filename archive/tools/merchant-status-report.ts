/**
 * Per-merchant status for the portal's "Not Upgraded — Tests Status: Fail" list.
 * Joins every signal we hold on disk:
 *   portal Status · our roster Status · EnrichmentStage2 · tile visibility (+ why not)
 *   · case-log Current_Status (latest row) · SOD→EOD movement today.
 * Writes YYYY-MM-DD_Test-Fail-Merchant-Status.{xlsx,csv}.
 *
 *   npx tsx tools/merchant-status-report.ts
 */
import * as fs from "fs";
import * as path from "path";
import * as XLSX from "xlsx";

const DATA = path.join(__dirname, "data");
const DATE = "2026-08-04";
const TSV  = path.join(DATA, `portal-test-fail-${DATE}.tsv`);
const SNAP = (kind: "SOD" | "EOD") => path.join(DATA, "index-snapshots", `${DATE}-${kind}.json`);
const CASES = path.join(DATA, "case-log.csv");

const norm = (s: string) => String(s ?? "").toLowerCase().replace(/[\s_\-]/g, "");
const isLive = (s: string) => norm(s) === "shipped" || norm(s) === "flighting";

// ── Portal list ────────────────────────────────────────────────────────────────
const portal = fs.readFileSync(TSV, "utf8").split(/\r?\n/).filter(Boolean).slice(1)
  .map(l => { const [adID, platform, status] = l.split("\t"); return { adID: adID.trim(), platform: platform.trim(), status: status.trim() }; });

// ── Roster snapshots ───────────────────────────────────────────────────────────
const load = (p: string) => fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : null;
const eod = load(SNAP("EOD")), sod = load(SNAP("SOD"));
const eodRows: Record<string, string> = eod?.rows ?? {}, eodStates: Record<string, string> = eod?.states ?? {};
const sodRows: Record<string, string> = sod?.rows ?? {}, sodStates: Record<string, string> = sod?.states ?? {};

// ── Case log — latest row per merchant (append-only; last wins) ────────────────
interface Case { created: string; updated: string; status: string }
const caseByAd = new Map<string, Case>();
if (fs.existsSync(CASES)) {
  for (const line of fs.readFileSync(CASES, "utf8").split(/\r?\n/).slice(1)) {
    if (!line.trim()) continue;
    const [id, created, updated, status] = line.split(",");
    if (id) caseByAd.set(id.trim(), { created: created?.trim() ?? "", updated: updated?.trim() ?? "", status: status?.trim() ?? "" });
  }
}

// ── Why a row is (or is not) on the default Shipped/Flighting tile ─────────────
function visibility(portalStatus: string, ourStatus: string, e2: string) {
  if (!e2.trim())              return { on: "No", why: "Empty EnrichmentStage2 — dropped by inIndex() as out of scope" };
  if (isLive(ourStatus))       return { on: "Yes", why: "" };
  return { on: "No", why: `State "${ourStatus || portalStatus}" → stateGroup "other" (tile counts Shipped/Flighting only)` };
}

const header = [
  "adID", "Platform", "Portal Status", "Our Status (roster)", "Status Match",
  "EnrichmentStage2", "On Default Tile", "Excluded Because",
  "Case Log Status", "Case Opened", "Case Last Change", "Changed Today (SOD→EOD)",
];

const aoa: (string | number)[][] = [header];
for (const p of portal) {
  const ourStatus = eodStates[p.adID] ?? "";
  const e2        = eodRows[p.adID] ?? "";
  const v         = visibility(p.status, ourStatus, e2);
  const c         = caseByAd.get(p.adID);
  const sodE2     = sodRows[p.adID], sodSt = sodStates[p.adID];
  const moved: string[] = [];
  if (sodE2 !== undefined && sodE2 !== e2)      moved.push(`enrichment ${sodE2 || "(empty)"}→${e2 || "(empty)"}`);
  if (sodSt !== undefined && sodSt !== ourStatus) moved.push(`state ${sodSt || "(none)"}→${ourStatus || "(none)"}`);
  if (sodE2 === undefined)                       moved.push("not in SOD (appeared today)");

  aoa.push([
    p.adID, p.platform, p.status, ourStatus || "(not in roster)",
    !ourStatus ? "—" : norm(ourStatus) === norm(p.status) ? "match" : "MISMATCH",
    e2 || "(empty)", v.on, v.why,
    c?.status ?? "(no case)", c?.created ?? "", c?.updated ?? "",
    moved.join(" · ") || "no change",
  ]);
}

// Tile-visible rows first, then the hidden ones — the split is the whole story.
const body = aoa.slice(1).sort((a, b) => String(b[6]).localeCompare(String(a[6])) || String(a[2]).localeCompare(String(b[2])));
const sheet = [header, ...body];

const wb = XLSX.utils.book_new();
const ws = XLSX.utils.aoa_to_sheet(sheet);
ws["!cols"] = [{ wch: 44 }, { wch: 12 }, { wch: 14 }, { wch: 20 }, { wch: 12 }, { wch: 18 }, { wch: 15 }, { wch: 62 }, { wch: 16 }, { wch: 20 }, { wch: 20 }, { wch: 40 }];
ws["!autofilter"] = { ref: XLSX.utils.encode_range({ s: { c: 0, r: 0 }, e: { c: header.length - 1, r: sheet.length - 1 } }) };
XLSX.utils.book_append_sheet(wb, ws, "Merchant Status");

// Summary sheet
const tally = (vals: string[]) => { const m = new Map<string, number>(); for (const v of vals) m.set(v, (m.get(v) ?? 0) + 1); return [...m.entries()].sort((a, b) => b[1] - a[1]); };
// Provenance matters: the hub overwrites the EOD snapshot on EVERY live pull, so these
// numbers are a point-in-time read. A portal export taken at a different hour will drift.
const sum: (string | number)[][] = [
  ["Metric", "Count"],
  ["Merchants in portal list", portal.length],
  ["Roster snapshot (EOD) taken at", eod?.ts ?? "(unknown)"],
  ["Roster snapshot (SOD) taken at", sod?.ts ?? "(unknown)"],
  ["Report generated at", new Date().toISOString().slice(0, 19)],
  [], ["── By portal status ──", ""],
];
for (const [k, v] of tally(portal.map(p => p.status))) sum.push([k, v]);
sum.push([], ["── Tile visibility ──", ""]);
for (const [k, v] of tally(body.map(r => String(r[6])))) sum.push([`On default tile: ${k}`, v]);
sum.push([], ["── Case log status ──", ""]);
for (const [k, v] of tally(body.map(r => String(r[8])))) sum.push([k, v]);
const wsS = XLSX.utils.aoa_to_sheet(sum);
wsS["!cols"] = [{ wch: 44 }, { wch: 10 }];
XLSX.utils.book_append_sheet(wb, wsS, "Summary");

const out = path.join(process.cwd(), `${DATE}_Test-Fail-Merchant-Status.xlsx`);
XLSX.writeFile(wb, out);
fs.writeFileSync(out.replace(/\.xlsx$/, ".csv"), sheet.map(r => r.map(c => { const s = String(c ?? ""); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; }).join(",")).join("\n"), "utf8");

console.log(`Wrote ${out}`);
console.log(`       ${out.replace(/\.xlsx$/, ".csv")}`);
console.log(`\nRows: ${body.length}`);
for (const [k, v] of tally(body.map(r => String(r[6])))) console.log(`  on default tile ${k}: ${v}`);
console.log(`\nCase log status:`);
for (const [k, v] of tally(body.map(r => String(r[8])))) console.log(`  ${k.padEnd(16)} ${v}`);
console.log(`\nStatus mismatches (portal vs roster): ${body.filter(r => r[4] === "MISMATCH").length}`);
console.log(`Moved since SOD: ${body.filter(r => r[11] !== "no change").length}`);
