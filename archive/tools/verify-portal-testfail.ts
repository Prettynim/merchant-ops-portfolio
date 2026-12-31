/**
 * One-off verification: reconcile the portal's "Not Upgraded — Tests Status: Fail" list
 * against our roster snapshot, to find which merchants our Test Failed counts can never
 * see (and why). Run: npx tsx tools/verify-portal-testfail.ts
 */
import * as fs from "fs";
import * as path from "path";

const TSV  = path.join(__dirname, "data", "portal-test-fail-2026-08-04.tsv");
const SNAP = path.join(__dirname, "data", "index-snapshots", "2026-08-04-EOD.json");

interface Portal { adID: string; platform: string; status: string }

const lines = fs.readFileSync(TSV, "utf8").split(/\r?\n/).filter(Boolean).slice(1);
const rows: Portal[] = lines.map(l => {
  const [adID, platform, status] = l.split("\t");
  return { adID: adID.trim(), platform: platform.trim(), status: status.trim() };
});

const snap  = JSON.parse(fs.readFileSync(SNAP, "utf8"));
const roster: Record<string, string> = snap.rows   ?? {};
const states: Record<string, string> = snap.states ?? {};

const tally = (vals: string[]) => {
  const m = new Map<string, number>();
  for (const v of vals) m.set(v, (m.get(v) ?? 0) + 1);
  return [...m.entries()].sort((a, b) => b[1] - a[1]);
};
const pad = (s: string, n: number) => s.padEnd(n);
const norm = (s: string) => s.toLowerCase().replace(/[\s_\-]/g, "");
const isLive = (s: string) => norm(s) === "shipped" || norm(s) === "flighting";

console.log(`\n=== PORTAL LIST ===`);
console.log(`rows parsed          : ${rows.length}`);
const uniq = new Set(rows.map(r => r.adID));
console.log(`distinct adIDs       : ${uniq.size}${uniq.size !== rows.length ? "  ⚠ DUPLICATES" : ""}`);

console.log(`\nBy Status:`);
for (const [k, v] of tally(rows.map(r => r.status))) console.log(`  ${pad(k, 14)} ${v}`);
console.log(`\nBy Platform:`);
for (const [k, v] of tally(rows.map(r => r.platform))) console.log(`  ${pad(k, 14)} ${v}`);

const live = rows.filter(r => isLive(r.status));
console.log(`\nShipped/Flighting (our default tile scope): ${live.length}`);
console.log(`NOT live (never on the default tile)      : ${rows.length - live.length}`);

console.log(`\n=== ROSTER COVERAGE (${path.basename(SNAP)}: ${Object.keys(roster).length} adIDs, states=${Object.keys(states).length}) ===`);
const absent: Portal[] = [], emptyE2: Portal[] = [], present: Portal[] = [];
for (const r of rows) {
  if (!(r.adID in roster)) absent.push(r);
  else if (!String(roster[r.adID] ?? "").trim()) emptyE2.push(r);
  else present.push(r);
}
console.log(`present with a non-empty EnrichmentStage2 (in-scope, CAN be counted): ${present.length}`);
console.log(`present but EMPTY EnrichmentStage2 (inIndex() drops → out of scope)  : ${emptyE2.length}`);
console.log(`absent from our roster entirely                                      : ${absent.length}`);

const show = (label: string, list: Portal[]) => {
  if (!list.length) return;
  console.log(`\n--- ${label} (${list.length}) ---`);
  for (const [k, v] of tally(list.map(r => `${r.platform} / ${r.status}`))) console.log(`  ${pad(k, 30)} ${v}`);
  console.log(`  e.g. ${list.slice(0, 8).map(r => r.adID).join(", ")}${list.length > 8 ? " …" : ""}`);
};
show("EMPTY e2 — dropped by inIndex()", emptyE2);
show("ABSENT from roster", absent);

// What the in-scope + live intersection would be — the theoretical max for the default tile.
const countable = present.filter(r => isLive(r.status));
console.log(`\n=== CEILING FOR EACH SURFACE ===`);
console.log(`portal total                                   : ${rows.length}`);
console.log(`in our roster & in-scope (any state)           : ${present.length}`);
console.log(`in-scope AND Shipped/Flighting (default tile)  : ${countable.length}`);

// EnrichmentStage2 values our roster holds for these 184 — any synthetic overlay status
// (ClientBlocked / IngestionBlocked) would be carved out of State Readiness entirely.
console.log(`\n=== ROSTER EnrichmentStage2 VALUES for the 184 ===`);
for (const [k, v] of tally(rows.map(r => roster[r.adID] || "(empty)"))) console.log(`  ${pad(k, 20)} ${v}`);

// Is "BugFixing" effectively a post-test-failure state? Compare the whole population.
console.log(`\n=== WHOLE ROSTER by state (${Object.keys(states).length} merchants) ===`);
const failSet = new Set(rows.map(r => r.adID));
const byState = new Map<string, { total: number; fail: number }>();
for (const [ad, st] of Object.entries(states)) {
  const k = st || "(none)";
  const e = byState.get(k) ?? { total: 0, fail: 0 };
  e.total++; if (failSet.has(ad)) e.fail++;
  byState.set(k, e);
}
console.log(`  ${pad("state", 18)} ${pad("total", 8)} ${pad("test-fail", 10)} share`);
for (const [k, e] of [...byState.entries()].sort((a, b) => b[1].total - a[1].total)) {
  console.log(`  ${pad(k, 18)} ${pad(String(e.total), 8)} ${pad(String(e.fail), 10)} ${(100 * e.fail / e.total).toFixed(1)}%`);
}

// State disagreements: portal Status vs the Status our extract recorded.
if (Object.keys(states).length) {
  const diff = rows.filter(r => states[r.adID] && norm(states[r.adID]) !== norm(r.status));
  console.log(`\n=== STATE DISAGREEMENTS (portal vs our extract): ${diff.length} ===`);
  for (const r of diff.slice(0, 20)) console.log(`  ${pad(r.adID, 44)} portal="${r.status}" ours="${states[r.adID]}"`);
  if (diff.length > 20) console.log(`  …+${diff.length - 20} more`);
}
