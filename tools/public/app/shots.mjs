// Storefront testing — Screenshot, the PURE part. Same rules as hub.html's ssUpsertCard / handleCsvEvent /
// ssBuildSummary / skipParsePaste: one run per shopId; skipped is counted, never drawn; a CSV row that FAILED is
// queued for the manual fallback ('pending'); the end-of-run summary counts pending as FAILED (never recovered),
// and its success rate leaves skipped out of the denominator — no processed site reads '–', never 0%.

export const OUTCOME = {
  passed_api: ["ok", "API"], passed_manual: ["ok", "Recovered"], failed: ["bad", "Failed"],
  skipped: ["", "Skipped"], pending: ["warn", "Manual queued"], running: ["", "Running"],
};

/** A run object (from site_update, or built from a CSV row) upserted into the map; returns a NEW Map. */
export function upsert(runs, run) {
  const n = new Map(runs);
  n.set(run.shopId, { ...(runs.get(run.shopId) ?? {}), ...run });
  return n;
}

/** One ns `csv` row event → the run it means (null when the row says nothing about a site). */
export function csvRun(d) {
  if (!d?.domain) return null;
  if (d.rowStatus === "done") return { shopId: d.domain, apiOutcome: "success", outcome: "passed_api" };
  if (d.rowStatus === "failed") {
    const reason = String(d.line || "").replace(/^\[✖\]\s*\S+\s*—\s*/, "").trim() || d.line || "Failed";
    return { shopId: d.domain, apiOutcome: "failed", apiReason: reason, outcome: "pending" };
  }
  if (/^skipped_(existing|new|today)$/.test(d.rowStatus || "")) return { shopId: d.domain, apiOutcome: "skipped", outcome: "skipped", skipKind: d.rowStatus };
  return null;
}

export function countsOf(runs) {
  const c = { total: runs.size, passed_api: 0, passed_manual: 0, failed: 0, skipped: 0, pending: 0 };
  for (const r of runs.values()) if (c[r.outcome] !== undefined) c[r.outcome]++;
  return c;
}
export const pendingOf = runs => [...runs.values()].filter(r => r.outcome === "pending").map(r => r.shopId);

/** End-of-run summary: pending counts as FAILED; rate = success / (success + failed), '–' when nothing was processed. */
export function summaryOf(runs) {
  const c = countsOf(runs);
  const success = c.passed_api + c.passed_manual, failed = c.failed + c.pending, processed = success + failed;
  return { success, failed, skipped: c.skipped, processed, rate: processed ? `${(success / processed * 100).toFixed(1)}%` : "–" };
}
export const summaryText = s => ["Screenshot Run Summary", "──────────────────────", `Total processed : ${s.processed}`,
  `✅ Success       : ${s.success}`, `❌ Failed        : ${s.failed}`, `⏭  Skipped       : ${s.skipped}`, `📊 Success rate  : ${s.rate}`].join("\n");

/** Rows of `domain<TAB>timestamp<TAB>reason` (or 2+ spaces) pasted from the email-failures table; timestamp ignored. */
export function parseSkipPaste(text) {
  const rows = [];
  for (const raw of String(text ?? "").split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const parts = line.includes("\t") ? line.split("\t") : line.split(/ {2,}/);
    const domain = (parts[0] || "").trim();
    if (!domain) continue;
    const reason = parts.length >= 3 ? parts.slice(2).join(" ").trim() : parts.length === 2 ? parts[1].trim() : "";
    rows.push({ domain, reason: reason || "email failure import" });
  }
  return rows;
}
/** Those rows as the domain,reason,source CSV the skip-list import reads (RFC-4180 quoting). */
export function skipCsv(rows) {
  const cell = v => /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
  return ["domain,reason,source", ...rows.map(r => [cell(r.domain), cell(r.reason), "csv_import"].join(","))].join("\r\n");
}
