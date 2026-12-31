/**
 * tools/case-report.ts
 *
 * MCP Hub Daily Operational Report — reads tools/data/case-log.csv and reports
 * merchant case resolution for a target operational day (default: today).
 *
 * Run:
 *   npm run case-report              # today
 *   npm run case-report -- --date=2026-07-08   # a specific day
 *
 * Metrics:
 *   Resolved today  — distinct merchants that reached "Resolved" on the target day.
 *   Current backlog — merchants whose LATEST status is Open or In Progress.
 *   Opened today    — distinct merchants whose case was first opened on the target day.
 *
 * Where it sits: a thin CLI wrapper. All logic (CSV parsing, status mapping, the markdown
 * table) lives in tools/modules/case-log.ts, which the hub also uses to APPEND rows once a
 * day (see the Case Log memory / OPERATING-RULES.md Architecture). This file only picks the
 * day and prints. Output is markdown on stdout — nothing is written to disk.
 */

import { buildDailyReport, isoNow } from "./modules/case-log";

/**
 * Read a `--name=value` CLI flag.
 * @returns the text after the first `=`, or `undefined` when the flag is absent
 *          (the caller then falls back to today). Note: `split("=")[1]` drops anything
 *          after a second `=`, which is fine for a YYYY-MM-DD date.
 */
function arg(name: string): string | undefined {
  const hit = process.argv.find(a => a.startsWith(`--${name}=`));
  return hit ? hit.split("=")[1] : undefined;
}

// Target day: --date wins; otherwise today's date taken from isoNow() (an ISO
// timestamp, so the first 10 chars are the date). No validation — a malformed date
// simply matches no rows and the report reads empty for that day.
const day = arg("date") ?? isoNow().slice(0, 10);   // YYYY-MM-DD

// Print the report's markdown; the structured counts are also on the returned object.
console.log(buildDailyReport(day).markdown);
