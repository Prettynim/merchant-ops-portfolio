#!/usr/bin/env node
/**
 * tools/verify-report.js — turn the last test run into a failure report a human (or the
 * /verify-change skill) can act on.
 *
 *   node tools/verify-report.js [reports/report.json] [typecheck.log]
 *
 * Reads Playwright's JSON reporter output (reports/report.json — see playwright.config.ts) and,
 * optionally, a `tsc` log. Writes `reports/YYYY-MM-DD_Verify-Report.md`:
 *   - verdict line: PASS · FAIL · UNKNOWN (no/unreadable report — never read as PASS, §0)
 *   - typecheck errors (file:line · code · message)
 *   - one block per failed / timed-out / flaky test: spec file:line, project, title path,
 *     the first error line, the first stack frame inside the repo, retries
 *   - counts per status
 * Exit code: 0 = PASS · 1 = FAIL · 2 = UNKNOWN. Prints the report path last.
 */
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const reportFile = path.resolve(ROOT, process.argv[2] || "reports/report.json");
const tscLog = process.argv[3] ? path.resolve(ROOT, process.argv[3]) : "";
const day = (() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; })();
const out = path.join(ROOT, "reports", `${day}_Verify-Report.md`);
// Strip ANSI colour codes from Playwright error text.
const ESC = String.fromCharCode(27);
const stripAnsi = s => String(s ?? "").split(ESC).map((p, i) => i === 0 ? p : p.replace(/^\[[0-9;]*m/, "")).join("");

/** tsc lines: path(line,col): error TSxxxx: message */
function readTsc(file) {
  if (!file) return { read: false, errors: [] };
  if (!fs.existsSync(file)) return { read: false, errors: [] };
  const errors = fs.readFileSync(file, "utf8").split(/\r?\n/)
    .map(l => /^(.+?)\((\d+),(\d+)\): error (TS\d+): (.*)$/.exec(l.trim()))
    .filter(Boolean).map(m => ({ file: m[1], line: +m[2], code: m[4], msg: m[5] }));
  return { read: true, errors };
}

/** Walk the JSON report's nested suites → one entry per test. */
function collect(suites, trail, acc) {
  for (const s of suites || []) {
    const t = s.title ? [...trail, s.title] : trail;
    for (const spec of s.specs || [])
      for (const test of spec.tests || []) {
        const results = test.results || [];
        const last = results[results.length - 1] || {};
        const firstErr = results.map(r => r.error || (r.errors || [])[0]).find(Boolean);
        acc.push({
          file: spec.file || s.file || "", line: spec.line, title: [...t, spec.title].join(" › "),
          project: test.projectName || "", status: test.status || last.status || "unknown",
          lastStatus: last.status, retries: Math.max(0, results.length - 1), error: firstErr,
        });
      }
    collect(s.suites, t, acc);
  }
  return acc;
}

function firstRepoFrame(stack) {
  for (const l of stripAnsi(stack).split(/\r?\n/)) {
    const m = /\(?([A-Za-z]:[\\/][^():]+|\/[^():]+):(\d+):(\d+)\)?\s*$/.exec(l.trim());
    if (m && !/node_modules/.test(m[1]) && path.resolve(m[1]).startsWith(ROOT)) return `${path.relative(ROOT, m[1]).replace(/\\/g, "/")}:${m[2]}`;
  }
  return "";
}

const lines = [];
let verdict = "PASS";
const tsc = readTsc(tscLog);
let tests = null;
try { tests = collect(JSON.parse(fs.readFileSync(reportFile, "utf8")).suites, [], []); }
catch (e) { verdict = "UNKNOWN"; lines.push(`> Test report unreadable (${path.relative(ROOT, reportFile)}): ${String(e.message).split("\n")[0]} — UNKNOWN, not a pass.`); }

if (tsc.errors.length) verdict = "FAIL";
const bad = (tests || []).filter(t => t.status === "unexpected" || t.status === "flaky" || ["failed", "timedOut", "interrupted"].includes(t.lastStatus));
if (bad.some(t => t.status !== "flaky")) verdict = verdict === "UNKNOWN" ? "UNKNOWN" : "FAIL";
if (tests && !tests.length && verdict === "PASS") { verdict = "UNKNOWN"; lines.push("> The report lists ZERO tests — nothing ran, which is not a pass."); }

const counts = {};
for (const t of tests || []) counts[t.status] = (counts[t.status] || 0) + 1;
const head = [
  `# Verify report — ${day}`, "",
  `**Verdict: ${verdict}**`, "",
  `- Typecheck: ${!tscLog ? "not given" : !tsc.read ? "log missing — UNKNOWN" : tsc.errors.length ? `${tsc.errors.length} error(s)` : "clean"}`,
  `- Tests: ${tests ? Object.entries(counts).map(([k, n]) => `${k} ${n}`).join(" · ") || "none" : "UNKNOWN"}  (expected = passed, unexpected = failed, flaky = passed on retry)`,
  "",
];
if (tsc.errors.length) {
  lines.push("## Typecheck errors", "", "| File:line | Code | Message |", "|---|---|---|",
    ...tsc.errors.map(e => `| ${e.file}:${e.line} | ${e.code} | ${e.msg.replace(/\|/g, "\\|")} |`), "");
}
if (bad.length) {
  lines.push("## Failed tests", "");
  for (const t of bad) {
    const msg = stripAnsi(t.error?.message || "").split(/\r?\n/).find(l => l.trim()) || "(no error message)";
    lines.push(`### ${t.status === "flaky" ? "FLAKY" : "FAIL"} — ${t.title}`, "",
      `- Spec: \`${t.file}${t.line ? ":" + t.line : ""}\` · project \`${t.project}\` · retries ${t.retries}`,
      `- Error: ${msg.trim().slice(0, 400)}`,
      `- First repo frame: ${firstRepoFrame(t.error?.stack || "") || "(none — the failure is inside the assertion)"}`, "");
  }
}
if (verdict === "PASS") lines.push("Nothing failed.");
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, [...head, ...lines].join("\n") + "\n");
console.log(`${verdict} — ${path.relative(ROOT, out)}`);
process.exit(verdict === "PASS" ? 0 : verdict === "FAIL" ? 1 : 2);
