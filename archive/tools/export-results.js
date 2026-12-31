/**
 * Export Playwright report.json → Excel-compatible CSV
 * Usage: node tools/export-results.js
 */
const fs   = require("fs");
const path = require("path");

const reportPath = path.join(__dirname, "../reports/report.json");
const report     = JSON.parse(fs.readFileSync(reportPath, "utf8"));

// ── Walk the suite tree and collect leaf specs ────────────────────────────────
function walkSpecs(suites, ancestors = []) {
  const specs = [];
  for (const suite of suites || []) {
    const chain = [...ancestors, suite.title].filter(Boolean);
    for (const spec of suite.specs || []) {
      specs.push({ suite: chain, spec });
    }
    specs.push(...walkSpecs(suite.suites, chain));
  }
  return specs;
}

const allSpecs = walkSpecs(report.suites);

// ── Parse each spec into a flat row ──────────────────────────────────────────
const rows = allSpecs.map(({ suite, spec }) => {
  const test    = spec.tests?.[0] ?? {};
  const results = test.results ?? [];

  // Final result (last attempt)
  const last    = results[results.length - 1] ?? {};
  const first   = results[0] ?? {};

  const attempts = results.length;
  const finalStatus =
    last.status === "passed"   ? "PASS"
    : last.status === "skipped" ? "SKIP"
    : last.status === "failed"  ? "FAIL"
    : last.status ?? "UNKNOWN";

  const isFlaky    = attempts > 1 && last.status === "passed";
  const displayStatus = isFlaky ? "FLAKY" : finalStatus;

  // Duration: use first attempt (most representative)
  const durationMs  = first.duration ?? 0;
  const durationSec = (durationMs / 1000).toFixed(1);

  // Error message (first attempt if failed)
  const errorMsg = first.status === "failed"
    ? (first.error?.message ?? "").replace(/\r?\n/g, " ").replace(/\x1b\[[0-9;]*m/g, "").slice(0, 200)
    : "";

  // Test type
  const testTitle   = spec.title;

  // Site name: from suite title (sanity/shopping) or from spec title (presence)
  const suiteTitle  = suite[suite.length - 1] ?? "";
  const siteMatch   = suiteTitle.match(/\[(?:Sanity|Shopping Agent|[\w\s]+)\]\s*(.+)/);
  const presenceMatch = testTitle.match(/\[PRESENCE\]\s*(.+)/);
  const siteName    = siteMatch
    ? siteMatch[1].trim()
    : presenceMatch
      ? presenceMatch[1].trim()
      : suiteTitle;
  const testType    =
    testTitle.startsWith("S1")        ? "S1 – Site Open"
    : testTitle.startsWith("S2")      ? "S2 – Suggestions"
    : testTitle.startsWith("S3")      ? "S3 – Add to Cart"
    : testTitle.startsWith("S4")      ? "S4 – Card Integrity"
    : testTitle.startsWith("S5")      ? "S5 – Cart Count"
    : testTitle.startsWith("S6")      ? "S6 – Language"
    : testTitle.includes("PRESENCE")  ? "Presence Check"
    : testTitle;

  // File / spec group
  const file = suite[0] ?? "";
  const group =
    file.includes("sanity")   ? "Sanity"
    : file.includes("presence") ? "Presence"
    : file.includes("shopping") ? "Shopping"
    : "Other";

  return { group, siteName, testType, displayStatus, durationSec, attempts, errorMsg };
});

// ── Sort: group → site → test ─────────────────────────────────────────────────
const GROUP_ORDER = { Presence: 0, Sanity: 1, Shopping: 2, Other: 3 };
rows.sort((a, b) => {
  const gd = (GROUP_ORDER[a.group] ?? 9) - (GROUP_ORDER[b.group] ?? 9);
  if (gd !== 0) return gd;
  const sd = a.siteName.localeCompare(b.siteName);
  if (sd !== 0) return sd;
  return a.testType.localeCompare(b.testType);
});

// ── CSV helpers ───────────────────────────────────────────────────────────────
function csvCell(v) {
  const s = String(v ?? "");
  return s.includes(",") || s.includes('"') || s.includes("\n")
    ? `"${s.replace(/"/g, '""')}"`
    : s;
}
function csvRow(...vals) {
  return vals.map(csvCell).join(",");
}

// ── Build CSV ─────────────────────────────────────────────────────────────────
const runDate  = new Date(report.stats.startTime).toISOString().slice(0, 10);
const duration = (report.stats.duration / 60000).toFixed(1);
const lines    = ["\uFEFF"]; // BOM for Excel UTF-8 detection

lines.push(csvRow("Shopping Agent — Test Results"));
lines.push(csvRow("Run Date", runDate));
lines.push(csvRow("Total Duration (min)", duration));
lines.push(csvRow("Passed", report.stats.expected));
lines.push(csvRow("Failed", report.stats.unexpected));
lines.push(csvRow("Flaky",  report.stats.flaky));
lines.push(csvRow("Skipped", report.stats.skipped));
lines.push("");
lines.push(csvRow("Group", "Site", "Test", "Status", "Duration (s)", "Attempts", "Error"));

for (const r of rows) {
  lines.push(csvRow(r.group, r.siteName, r.testType, r.displayStatus, r.durationSec, r.attempts, r.errorMsg));
}

// ── Per-site summary ──────────────────────────────────────────────────────────
lines.push("");
lines.push(csvRow("Site Summary"));
lines.push(csvRow("Site", "Total", "PASS", "FAIL", "FLAKY", "SKIP", "Overall"));

const bysite = {};
for (const r of rows) {
  const k = r.siteName;
  if (!bysite[k]) bysite[k] = { pass: 0, fail: 0, flaky: 0, skip: 0 };
  if (r.displayStatus === "PASS")  bysite[k].pass++;
  if (r.displayStatus === "FAIL")  bysite[k].fail++;
  if (r.displayStatus === "FLAKY") bysite[k].flaky++;
  if (r.displayStatus === "SKIP")  bysite[k].skip++;
}

for (const [site, counts] of Object.entries(bysite).sort()) {
  const total   = counts.pass + counts.fail + counts.flaky + counts.skip;
  const overall = counts.fail > 0 ? "FAIL" : counts.flaky > 0 ? "FLAKY" : "PASS";
  lines.push(csvRow(site, total, counts.pass, counts.fail, counts.flaky, counts.skip, overall));
}

// ── Write file ────────────────────────────────────────────────────────────────
const outDate = runDate;
const ts = new Date().toISOString().slice(11,19).replace(/:/g,"");
const outPath = path.join(__dirname, `../reports/merchant-issue-detection-results-${outDate}-${ts}.csv`);
fs.writeFileSync(outPath, lines.join("\r\n"), "utf8");
console.log(`✔ Exported → ${outPath}  (${rows.length} rows)`);
