/*
 * tools/clarity-team-map.ts
 *
 * Map  Analytics Advertiser IDs → their Team Member emails, in two stages:
 *
 *   Stage 1 (resolve)  adID → Analytics Project ID
 *     MerchantPortal `GET /portal-api/brands?search=<adID>` → item.CosmosMetadata.clarityProjectId.
 *   Stage 2 (scrape)   Analytics Project ID → team emails
 *     Navigate  https://example.invalid<PID>/settings#team
 *     and extract every member email (+ role/status).
 *
 * ── This file is the CLI shell only ───────────────────────────────────────────
 * Both stages, the status vocabulary and the workbook live in
 * `tools/modules/team-map.ts`, which the Hub's **Team Map** tab (ns "tm") also calls.
 * One rule, two surfaces (Domain Rule 5) — a cell here and a cell on the tab cannot
 * disagree, because there is only one implementation. Do not re-derive anything below.
 *
 * Both stages run through the SAME CDP debug Chrome (localhost:9222, profile
 * "chrome-debug-rfm") the Hub tools use, so they inherit your sign-ins. NOTE the two
 * portals authenticate separately: MerchantPortal (see portal-host.ts) AND clarity.microsoft.com
 * must each be signed in in that window (see --launch).
 *
 * ── Usage ─────────────────────────────────────────────────────────────────────
 *   npm run clarity:team -- --launch                       # open browser to sign in
 *   npm run clarity:team -- --adid-file=tools/data/clarity-ids.txt     # adIDs → emails
 *   npm run clarity:team -- --adids=35smhome-com,9purple-com
 *   npm run clarity:team -- --adid-file=ids.txt --resolve-only         # adID → projectId map only
 *   npm run clarity:team -- --ids=xiwyomlz2q,x57crwrpi5                 # skip resolve (already project IDs)
 *
 * ── Flags ─────────────────────────────────────────────────────────────────────
 *   --adids=a,b,c     Advertiser IDs (resolved to Analytics project IDs via MerchantPortal).
 *   --adid-file=PATH  Read advertiser IDs from .csv/.xlsx (auto-detects id col) or .txt.
 *   --ids / --file    Same, but inputs are ALREADY Analytics project IDs (no resolve).
 *   --resolve-only    Stage 1 only: write the adID → Analytics project ID map and stop.
 *   --launch          Open the debug Chrome (sign into BOTH MerchantPortal and Analytics).
 *   --out=PATH        Output .xlsx path (default Analytics-Team-Map_<date>.xlsx in cwd).
 *   --debug           On zero-result IDs dump tools/data/clarity-debug/<id>.{html,png}.
 *   --timeout=MS      Per-page render wait (default 20000).
 *   --force           Scrape even if the first Analytics page looks logged-out.
 *
 * Env: CDP_PORT (9222), CLARITY_ROLE_WORDS (extra role keywords, comma-sep).
 */

import * as fs   from "fs";
import * as os   from "os";
import * as path from "path";
import * as cp   from "child_process";
import * as XLSX from "xlsx";
import { connectPortal } from "./modules/portal";
import {
  TeamRow,
  attachTeamSink,
  buildTeamMapWorkbook,
  resolveClarityProjectIds,
  resolveNoteToStatus,
  scrapeProject,
  teamMapCsv,
} from "./modules/team-map";

/* eslint-disable @typescript-eslint/no-explicit-any */

const CDP_PORT = process.env.CDP_PORT || "9222";

// ── CLI parsing ────────────────────────────────────────────────────────────────

function arg(name: string): string | undefined {
  const p = process.argv.find(a => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!p) return undefined;
  const eq = p.indexOf("=");
  return eq === -1 ? "" : p.slice(eq + 1);
}
const hasFlag = (name: string) => arg(name) !== undefined;

function readIdsFromFile(file: string): string[] {
  const buf = fs.readFileSync(file);
  if (path.extname(file).toLowerCase() === ".txt")
    return buf.toString("utf8").split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const wb = XLSX.read(buf, { type: "buffer" });
  const rows = XLSX.utils.sheet_to_json<Record<string, string>>(wb.Sheets[wb.SheetNames[0]], { defval: "" });
  if (rows.length === 0) return [];
  const headers = Object.keys(rows[0]);
  const idKey = headers.find(h => /project.?id|advertiser.?id|clarity.?id|ad.?id|\bid\b/i.test(h)) ?? headers[0];
  return rows.map(r => String(r[idKey] ?? "").trim()).filter(Boolean);
}
function collect(idsFlag: string, fileFlag: string): string[] {
  const out: string[] = [];
  const a = arg(idsFlag);   if (a) out.push(...a.split(",").map(s => s.trim()).filter(Boolean));
  const f = arg(fileFlag);  if (f) out.push(...readIdsFromFile(f));
  return [...new Set(out)];
}

// ── Browser launch (sign-in helper) ────────────────────────────────────────────

function launchDebugBrowser(): void {
  const debugProfileDir = path.join(os.tmpdir(), "chrome-debug-rfm");   // shared with the Hub tools
  const url = "https://example.invalid";
  const paths = [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    path.join(process.env.LOCALAPPDATA ?? "", "Google", "Chrome", "Application", "chrome.exe"),
    "C:\\Program Files (x86)\\\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\\\Edge\\Application\\msedge.exe",
  ];
  for (const bp of paths) {
    if (bp && fs.existsSync(bp)) {
      cp.spawn(bp, [`--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${debugProfileDir}`, url],
        { detached: true, stdio: "ignore", windowsHide: false }).unref();
      return;
    }
  }
  cp.exec(`start chrome "--remote-debugging-port=${CDP_PORT}" "--user-data-dir=${debugProfileDir}" "${url}"`, { windowsHide: false });
}

// ── Main ────────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  if (hasFlag("launch")) {
    launchDebugBrowser();
    console.log("Opened the debug Chrome (profile: chrome-debug-rfm).");
    console.log(`Sign into BOTH MerchantPortal (${require("./modules/portal-host").PORTAL_HOST}) and clarity.microsoft.com, then re-run.`);
    return;
  }

  const adIds       = collect("adids", "adid-file");   // need MerchantPortal resolve
  const projectIds  = collect("ids", "file");          // already Analytics project ids
  const resolveOnly = hasFlag("resolve-only");
  if (adIds.length === 0 && projectIds.length === 0) {
    console.error("No input. Pass --adid-file=path (advertiser IDs) or --ids=a,b (Analytics project IDs). --launch to sign in.");
    process.exit(1);
  }

  const perTimeout = Number(arg("timeout") || 20000);
  const debug = hasFlag("debug");
  const force = hasFlag("force");
  const debugDir = path.join(__dirname, "data", "clarity-debug");
  if (debug) fs.mkdirSync(debugDir, { recursive: true });

  // Same attach the Hub uses: a page parked on the MerchantPortal origin, inside the signed-in
  // debug Chrome. The browser is deliberately NOT closed on exit — it is the user's own
  // debug window, shared with every other tool.
  const { page, ctx, fatal } = await connectPortal();
  if (fatal) {
    console.error(fatal);
    console.error("Start it (and sign in) with:  npm run clarity:team -- --launch");
    process.exit(1);
  }

  const rows: TeamRow[] = [];
  const targets: { projectId: string; advertiserId: string }[] = [];

  if (adIds.length) {
    console.log(`Stage 1 — resolving ${adIds.length} advertiser ID(s) → Analytics project IDs via MerchantPortal …`);
    const resolved = await resolveClarityProjectIds(page, adIds, done => {
      process.stdout.write(`\r  resolved ${done}/${adIds.length}   `);
    });
    process.stdout.write("\n");
    for (const r of resolved) {
      if (r.projectId) targets.push({ projectId: r.projectId, advertiserId: r.advertiserId });
      // An adID with no project is a RESULT, not a dropped row — it keeps the reason why.
      else rows.push({ advertiserId: r.advertiserId, projectId: "", status: resolveNoteToStatus(r.note), detail: r.note, members: [] });
    }
    console.log(`  → ${targets.length}/${adIds.length} resolved to a Analytics project; ${adIds.length - targets.length} without one.`);
  }
  for (const pid of projectIds) targets.push({ projectId: pid, advertiserId: "" });

  if (resolveOnly) {
    for (const t of targets) rows.push({
      advertiserId: t.advertiserId, projectId: t.projectId,
      status: "Not Attempted", detail: "resolve-only — the Analytics team page was not opened", members: [],
    });
    exportResults(rows);
    return;
  }

  // Analytics gets its own tab so the MerchantPortal page (and its SPA-authorized fetch) is never
  // navigated away from.
  const tab: any = await ctx.newPage();
  const sinkRef = attachTeamSink(tab);

  if (targets.length) {
    console.log(`\nStage 2 — scraping team members for ${targets.length} Analytics project(s) …`);
    for (let i = 0; i < targets.length; i++) {
      const { projectId, advertiserId } = targets[i];
      process.stdout.write(`[${i + 1}/${targets.length}] ${advertiserId || projectId} (${projectId}) … `);
      const r = await scrapeProject(tab, projectId, sinkRef, { timeoutMs: perTimeout, debugDir: debug ? debugDir : undefined });
      rows.push({ advertiserId, projectId, status: r.status, detail: r.detail, members: r.members });
      console.log(r.status === "OK" ? `${r.members.length} email(s)` : r.status);

      // Logged out of Analytics: every remaining project would report a fake empty team.
      // Stop, and mark the rest Not Attempted rather than manufacturing hundreds of them.
      if (r.status === "Login Required" && !force) {
        console.log("\n⚠ Analytics is not signed in. Sign into clarity.microsoft.com in the debug window (--launch), then re-run.");
        for (let j = i + 1; j < targets.length; j++)
          rows.push({ advertiserId: targets[j].advertiserId, projectId: targets[j].projectId,
            status: "Not Attempted", detail: "aborted after Analytics login required", members: [] });
        break;
      }
    }
  }

  await tab.close().catch(() => {});
  exportResults(rows);
}

// ── Export ───────────────────────────────────────────────────────────────────────

function exportResults(rows: TeamRow[]): void {
  const date = new Date().toISOString().slice(0, 10);
  const outXlsx = arg("out") || `Analytics-Team-Map_${date}.xlsx`;
  const outCsv  = outXlsx.replace(/\.xlsx?$/i, "") + ".csv";

  const wb = buildTeamMapWorkbook(rows);   // the same workbook the hub's /tm/export serves
  XLSX.writeFile(wb, outXlsx);
  fs.writeFileSync(outCsv, teamMapCsv(wb));

  const emailRows  = rows.reduce((n, r) => n + r.members.length, 0);
  const withEmails = rows.filter(r => r.members.length).length;
  const noProject  = rows.filter(r => r.status === "No Analytics Project" || r.status === "AdID Not Found").length;
  console.log(`\nDone. ${emailRows} email row(s) across ${withEmails} project(s) · ${noProject} without a Analytics project · ${rows.length} total.`);
  console.log("  Every other outcome (Access Denied · Not Found · Login Required · Lookup Failed · Not Attempted) is counted on the 'Counts' sheet — none of them means 'no team'.");
  console.log(`  xlsx: ${path.resolve(outXlsx)}`);
  console.log(`  csv:  ${path.resolve(outCsv)}`);
}

main().catch(e => { console.error(e); process.exit(1); });
