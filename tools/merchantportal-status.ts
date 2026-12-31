/*
 * tools/merchantportal-status.ts
 *
 * Check the CURRENT MerchantPortal lifecycle status for a list of advertiser IDs and export it
 * — built to answer "are these merchants still uninstalled / not installed?".
 *
 * For each adID it reads the brand from MerchantPortal `GET /portal-api/merchants?search=<adID>` and reports
 * Status (Merchant Uninstalled / Shipped / Processing / …), Platform, **IsJSEnabled**, the two
 * Cosmos script-injection flags, TestsPassed, IsAgentInstalled, IsAgentEnabled, the Cosmos
 * onboarding status, and a derived "Not Installed?" flag. Batched + gentle (one search call
 * per ~25 adIDs) so it never trips the brands-API rate limit.
 *
 * The input may be a DOMAIN rather than an adID (`precisionwp.net` → `precisionwp-net`);
 * the export keeps both plus a Match column recording how the brand was resolved.
 *
 * Reuses the shared CDP debug Chrome (localhost:9222) — sign into MerchantPortal in that window.
 *
 * ── Usage ─────────────────────────────────────────────────────────────────────
 *   npm run merchantportal:status -- --file=tools/data/uninstall-check.txt
 *   npm run merchantportal:status -- --adids=sample-store.example,sample-store.example
 *   npm run merchantportal:status -- --file=ids.csv --out=Uninstall-Check.xlsx
 *
 * ── Flags ─────────────────────────────────────────────────────────────────────
 *   --adids=a,b,c   Advertiser IDs (comma-separated).
 *   --file=PATH     Read adIDs from .csv/.xlsx (auto-detects an AdId/Advertiser column) or .txt.
 *   --out=PATH      Output .xlsx (default MerchantPortal-Status_<date>.xlsx in cwd). A .csv is written too.
 *
 * Env: CDP_PORT (9222), MERCHANTPORTAL_STATUS_CHUNK (25).
 *
 * Where it sits: standalone CLI (`npm run merchantportal:status`); the hub's 🔦 Status & JS tab
 * (tools/modules/status-check.ts) is the richer in-hub version of the same question.
 * Reads the MerchantPortal portal (the internal onboarding portal; host from portal-host.ts /
 * MERCHANTPORTAL_BASE_URL) through the signed-in debug Chrome — fetches run INSIDE the page so
 * they carry the SPA's auth. Writes <out>.xlsx + <out>.csv. Never writes to the portal.
 *
 * Rules it honours: OPERATING-RULES.md §6 — `?search=` answers with whatever it likes when
 * it does not understand the query, so every hit is matched back to the adID asked for
 * (exact adID) or flagged as a heuristic (single search hit). §0 — a blank IsJSEnabled is
 * printed blank/"(blank)", never "false"; a not-found adID reads NOT FOUND, never a status.
 *
 * Reading order: Row / MatchVia types → main(): input → CDP attach → fetchJson → chunked
 * search with per-adID fallback → row mapping → export → console summary.
 */

import * as fs   from "fs";
import * as path from "path";
import * as XLSX from "xlsx";
import { PORTAL_BASE, PORTAL_HOST } from "./modules/portal-host";

// ── Config ── debug-Chrome port, portal base URL, adIDs per search call.
const CDP_PORT = process.env.CDP_PORT || "9222";
const CDP_URL  = `https://example.invalid`;
const BASE     = PORTAL_BASE;
const CHUNK    = Number(process.env.MERCHANTPORTAL_STATUS_CHUNK || 25);

/**
 * Read a CLI flag. `--name=value` → value; bare `--name` → "" (present, no value);
 * absent → undefined.
 */
function arg(name: string): string | undefined {
  const p = process.argv.find(a => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!p) return undefined;
  const eq = p.indexOf("="); return eq === -1 ? "" : p.slice(eq + 1);
}
/** JSON.parse that returns null instead of throwing (CosmosMetadata is a JSON string that may be malformed). */
const safeParse = (s: string): any => { try { return JSON.parse(s); } catch { return null; } };

/**
 * Load adIDs from a file. .txt = one per line. Anything else is opened with SheetJS (csv,
 * xlsx) and the first sheet's id column is picked by header name (advertiser id / ad id /
 * id / domain), else the FIRST column. Blank cells are dropped.
 * @returns raw strings — not canonicalised (URLs/BOMs are not stripped here).
 */
function readIdsFromFile(file: string): string[] {
  const buf = fs.readFileSync(file);
  if (path.extname(file).toLowerCase() === ".txt")
    return buf.toString("utf8").split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const wb = XLSX.read(buf, { type: "buffer" });
  const rows = XLSX.utils.sheet_to_json<Record<string, string>>(wb.Sheets[wb.SheetNames[0]], { defval: "" });
  if (rows.length === 0) return [];
  const headers = Object.keys(rows[0]);
  const idKey = headers.find(h => /advertiser.?id|ad.?id|\bid\b|domain/i.test(h)) ?? headers[0];
  return rows.map(r => String(r[idKey] ?? "").trim()).filter(Boolean);
}

/** One output row; every field is a display string ("" = not read / not applicable). */
interface Row {
  input: string;   // exactly what was passed in (may be a domain, not the adID)
  adID: string; status: string; agentInstalled: string; agentEnabled: string;
  cosmosStatus: string; notInstalled: string; found: string;
  via: string;     // how the brand was matched — see MatchVia
  platform: string; url: string;
  // JavaScript signals. `IsJSEnabled` is the brand-level verdict and can read
  // "Unknown" when MerchantPortal has not determined it. The two Cosmos flags describe
  // whether OUR script is injected, which is a different question from whether the
  // storefront runs JS at all — keep all three so a JS-disabled store is not confused
  // with one that merely has script injection turned off.
  jsEnabled: string; scriptInjectionEnabled: string; forceScriptInjection: string;
  testsPassed: string;
}

/**
 * How a brand was matched to the input. A domain input (`precisionwp.net`) does NOT equal
 * its adID (`precisionwp-net`), so most domain lookups land on "single search hit": the
 * search returned exactly ONE brand and we take it. That is almost always right but is a
 * heuristic, so it is recorded per row rather than hidden.
 */
type MatchVia = "exact adID" | "single search hit";
interface Hit { item: any; via: MatchVia }

/**
 * Entry point: gather adIDs, attach to debug Chrome, look each one up, write xlsx + csv.
 * Exits 1 if no adIDs or Chrome is unreachable.
 */
async function main(): Promise<void> {
  // Inputs from --adids and --file, de-duplicated (case-sensitive; lookups lowercase later).
  const ids: string[] = [];
  const a = arg("adids"); if (a) ids.push(...a.split(",").map(s => s.trim()).filter(Boolean));
  const f = arg("file");  if (f) ids.push(...readIdsFromFile(f));
  const adIds = [...new Set(ids)];
  if (adIds.length === 0) { console.error("No adIDs. Pass --adids=a,b or --file=path.(txt|csv|xlsx)."); process.exit(1); }

  // Attach to the user's signed-in debug Chrome (not a fresh browser — it would have no session).
  let pw: any;
  try { pw = require("playwright-core"); } catch { try { pw = require("@playwright/test"); } catch (e) { throw new Error("Playwright not available: " + String(e)); } }
  let browser: any;
  try { browser = await pw.chromium.connectOverCDP(CDP_URL); }
  catch (e) { console.error(`Cannot reach debug Chrome on ${CDP_URL}: ${String(e).split("\n")[0]}`); console.error("Open it and sign into MerchantPortal first."); process.exit(1); }

  // Reuse a tab already on the portal so fetches are same-origin; otherwise navigate one there.
  const ctx = browser.contexts()[0] ?? await browser.newContext();
  const page = ctx.pages().find((p: any) => p.url().includes(PORTAL_HOST)) ?? ctx.pages()[0] ?? await ctx.newPage();
  if (!page.url().includes(PORTAL_HOST)) {
    await page.goto(`${BASE}/portal/brands`, { timeout: 25000, waitUntil: "domcontentloaded" }).catch(() => {});
    await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {});
  }

  // In-page fetch (SPA-authorized) with retry/backoff.
  const fetchJson = async (url: string): Promise<any | null> => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await page.evaluate(async (u: string) => {
        try { const r = await fetch(u, { credentials: "include" }); const t = await r.text(); let j: any = null; try { j = JSON.parse(t); } catch { /**/ } return { status: r.status, json: j }; }
        catch (e) { return { status: -1, err: String(e) }; }
      }, url).catch(() => ({ status: -2 }));
      // Only a 200 with parseable JSON counts; anything else retries after 1s, 2s, 3s.
      // After 3 failures → null, which the caller treats as "not read" (rows end NOT FOUND).
      if (res && res.status === 200 && res.json) return res.json;
      await page.waitForTimeout(1000 * (attempt + 1));
    }
    return null;
  };

  // byAd: lowercase adID → matched brand. Inputs are searched CHUNK at a time with a
  // comma-joined ?search= (one call per ~25 adIDs keeps clear of the brands-API rate limit).
  const byAd = new Map<string, Hit>();
  const chunks: string[][] = [];
  for (let i = 0; i < adIds.length; i += CHUNK) chunks.push(adIds.slice(i, i + CHUNK));

  let processed = 0;
  for (const chunk of chunks) {
    const j = await fetchJson(`${BASE}/portal-api/merchants?search=${encodeURIComponent(chunk.join(","))}&page=1&pageSize=200`);
    let matched = 0;
    // Keep every returned brand keyed by its own adID — only ones we asked for are read later,
    // so a search that returned unrelated brands cannot leak into the output (§6).
    if (j && Array.isArray(j.items)) {
      for (const it of j.items) { const ad = String(it.AdID ?? it.adID ?? "").toLowerCase(); if (ad) byAd.set(ad, { item: it, via: "exact adID" }); }
      matched = chunk.filter(x => byAd.has(x.toLowerCase())).length;
    }
    // Fallback: the comma search matched NONE of the chunk (typical for domain inputs, whose
    // adID differs) ⇒ search each input alone. Prefer an exact adID; otherwise accept the
    // result only if the search returned exactly ONE brand (recorded as a heuristic match).
    // Note: a chunk where only SOME inputs matched does not fall back, so its domain-style
    // inputs end up NOT FOUND.
    if (j && Array.isArray(j.items) && matched === 0 && chunk.length > 1) {
      for (const ad of chunk) {
        const jr = await fetchJson(`${BASE}/portal-api/merchants?search=${encodeURIComponent(ad)}&page=1&pageSize=5`);
        if (jr && Array.isArray(jr.items)) {
          const exact = jr.items.find((x: any) => String(x.AdID ?? x.adID ?? "").toLowerCase() === ad.toLowerCase());
          const it    = exact ?? (jr.items.length === 1 ? jr.items[0] : null);
          if (it) byAd.set(ad.toLowerCase(), { item: it, via: exact ? "exact adID" : "single search hit" });
        }
        // Pacing between single lookups (rate-limit courtesy). Note: waitForTimeout is banned
        // in tests by the operating rules; here it is deliberate throttling, not a wait-for-UI.
        await page.waitForTimeout(250);
      }
    }
    processed += chunk.length;
    process.stdout.write(`\r  checked ${processed}/${adIds.length}   `);
    await page.waitForTimeout(400);
  }
  process.stdout.write("\n");
  await browser.close().catch(() => {});

  // ── Map each input to a row ── unmatched ⇒ NOT FOUND with every other cell blank.
  const rows: Row[] = adIds.map(ad => {
    const hit = byAd.get(ad.toLowerCase());
    if (!hit) return {
      input: ad, adID: "", status: "NOT FOUND", agentInstalled: "", agentEnabled: "",
      cosmosStatus: "", notInstalled: "", found: "No", via: "", platform: "", url: "",
      jsEnabled: "", scriptInjectionEnabled: "", forceScriptInjection: "", testsPassed: "",
    };
    const it = hit.item;
    const cm = typeof it.CosmosMetadata === "string" ? safeParse(it.CosmosMetadata) : it.CosmosMetadata;
    const status = String(it.Status ?? "");
    const installed = it.IsAgentInstalled;
    // "Not Installed?" = Yes if the status says Uninstalled OR the portal says the agent is
    // explicitly not installed. A missing IsAgentInstalled (undefined) reads "No" here —
    // i.e. unknown install state is reported as installed; the raw flag is in its own column.
    const notInstalled = /uninstall/i.test(status) || installed === false ? "Yes" : "No";
    return {
      input: ad, adID: String(it.AdID ?? ad), status, agentInstalled: String(installed), agentEnabled: String(it.IsAgentEnabled),
      cosmosStatus: String(cm?.status ?? ""), notInstalled, found: "Yes", via: hit.via,
      platform: String(it.Platform ?? ""), url: String(it.URL ?? ""),
      jsEnabled: String(it.IsJSEnabled ?? ""),
      scriptInjectionEnabled: cm?.isScriptInjectionEnabled === undefined ? "" : String(cm.isScriptInjectionEnabled),
      forceScriptInjection:   cm?.forceScriptInjection   === undefined ? "" : String(cm.forceScriptInjection),
      testsPassed: String(it.TestsPassed ?? ""),
    };
  });

  // Export
  const date = new Date().toISOString().slice(0, 10);
  const outXlsx = arg("out") || `MerchantPortal-Status_${date}.xlsx`;
  const outCsv  = outXlsx.replace(/\.xlsx?$/i, "") + ".csv";
  const header = [
    "Input (as provided)", "AdId (resolved)", "Match", "Status", "Platform",
    "JS Enabled", "Script Injection Enabled", "Force Script Injection", "Tests Passed",
    "IsAgentInstalled", "IsAgentEnabled", "Cosmos Status", "Not Installed?", "Found in MerchantPortal", "URL",
  ];
  const aoa: (string | number)[][] = [header, ...rows.map(r => [
    r.input, r.adID, r.via, r.status, r.platform,
    r.jsEnabled, r.scriptInjectionEnabled, r.forceScriptInjection, r.testsPassed,
    r.agentInstalled, r.agentEnabled, r.cosmosStatus, r.notInstalled, r.found, r.url,
  ])];
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws["!cols"] = [{ wch: 34 }, { wch: 34 }, { wch: 18 }, { wch: 22 }, { wch: 14 },
                 { wch: 12 }, { wch: 22 }, { wch: 20 }, { wch: 13 },
                 { wch: 16 }, { wch: 16 }, { wch: 20 }, { wch: 14 }, { wch: 16 }, { wch: 40 }];
  ws["!autofilter"] = { ref: ws["!ref"] as string };
  XLSX.utils.book_append_sheet(wb, ws, "Status");

  // The previous output is often still open in Excel, which locks the file on Windows
  // (EBUSY). A whole live run must not be thrown away over that — fall back to a
  // "<name> (2).ext" sibling and say so, rather than crashing after all the fetching.
  const writeSafe = (target: string, write: (p: string) => void): string | null => {
    for (const p of [target, target.replace(/(\.[^.]+)$/, " (2)$1")]) {
      try { write(p); return p; } catch (e: any) {
        if (e?.code !== "EBUSY" && e?.code !== "EPERM" && e?.code !== "EACCES") throw e;
        console.warn(`  ⚠ ${path.basename(p)} is locked (open in Excel?) — trying another name`);
      }
    }
    return null;
  };
  const wroteXlsx = writeSafe(outXlsx, p => XLSX.writeFile(wb, p));
  const wroteCsv  = writeSafe(outCsv,  p => fs.writeFileSync(p, XLSX.utils.sheet_to_csv(ws)));

  // ── Console summary ── counts by status / JS flag; heuristic matches are called out.
  const notInst = rows.filter(r => r.notInstalled === "Yes").length;
  const notFound = rows.filter(r => r.found === "No").length;
  const byStatus: Record<string, number> = {};
  for (const r of rows) if (r.found === "Yes") byStatus[r.status] = (byStatus[r.status] || 0) + 1;
  const fuzzy = rows.filter(r => r.via === "single search hit").length;
  console.log(`\nDone. ${adIds.length} adID(s) · ${notInst} still Not Installed · ${notFound} not found in MerchantPortal.`);
  console.log(`  by status: ${Object.entries(byStatus).map(([k, v]) => `${k}=${v}`).join(", ") || "(none)"}`);
  if (fuzzy) console.log(`  ⚠ ${fuzzy} matched by "single search hit" (input was not the adID; search returned exactly one brand) — check the Match column.`);
  const js: Record<string, number> = {};
  for (const r of rows) if (r.found === "Yes") js[r.jsEnabled || "(blank)"] = (js[r.jsEnabled || "(blank)"] || 0) + 1;
  console.log(`  JS Enabled: ${Object.entries(js).map(([k, v]) => `${k}=${v}`).join(", ") || "(none)"}`);
  console.log(`  xlsx: ${wroteXlsx ? path.resolve(wroteXlsx) : "NOT WRITTEN — file locked, close it and re-run"}`);
  console.log(`  csv:  ${wroteCsv  ? path.resolve(wroteCsv)  : "NOT WRITTEN — file locked, close it and re-run"}`);
}

main().catch(e => { console.error(e); process.exit(1); });
