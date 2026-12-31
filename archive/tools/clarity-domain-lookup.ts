/*
 * tools/clarity-domain-lookup.ts
 *
 * Resolve a  Analytics **Project ID → the merchant's Website URL**, for rows where
 * the merchant domain was never captured.
 *
 * For each project ID it drives the shared CDP debug Chrome (localhost:9222, profile
 * `chrome-debug-rfm`) to
 *     https://example.invalid<PID>/settings
 * and reads the answer from Analytics's own GraphQL traffic rather than the DOM: the
 * settings page issues `POST /portal-api/v2` calls whose payloads carry
 *     data.project.projectSummary.hostname                        ← authoritative
 *     data.project.integrationsInfo.integrations[].extraInfo.siteUrl / myShopifyDomain
 * The DOM renders the same value into an input whose `value` is not in innerText, so the
 * network sink is both simpler and more reliable. A DOM sweep runs only as a fallback.
 *
 * ── Usage ─────────────────────────────────────────────────────────────────────
 *   npm run clarity:domain -- --ids=xk9zrd8lap,wwn04zkoay
 *   npm run clarity:domain -- --file=tools/data/clarity-unresolved.txt
 *   npm run clarity:domain -- --file=map.csv --out=Resolved.xlsx
 *
 * ── Flags ─────────────────────────────────────────────────────────────────────
 *   --ids=a,b,c   Analytics project IDs (comma-separated).
 *   --file=PATH   .txt (one per line) or .csv/.xlsx (auto-detects a *project*id* column).
 *   --out=PATH    Output .xlsx (default Analytics-Domains_<date>.xlsx). A .csv is written too.
 *   --timeout=MS  Per-project budget (default 25000).
 *
 * Requires the debug Chrome signed into Analytics — reuse `npm run clarity:team -- --launch`.
 *
 * Env: CDP_PORT (9222), CLARITY_DOMAIN_TIMEOUT (25000).
 */

import * as fs   from "fs";
import * as path from "path";
import * as XLSX from "xlsx";

const CDP_PORT = process.env.CDP_PORT || "9222";
const CDP_URL  = `https://example.invalid`;
const settingsUrl = (id: string) => `https://example.invalid)}/settings`;

function arg(name: string): string | undefined {
  const p = process.argv.find(a => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!p) return undefined;
  const eq = p.indexOf("="); return eq === -1 ? "" : p.slice(eq + 1);
}

function readIdsFromFile(file: string): string[] {
  const buf = fs.readFileSync(file);
  if (path.extname(file).toLowerCase() === ".txt")
    return buf.toString("utf8").split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const wb = XLSX.read(buf, { type: "buffer" });
  const rows = XLSX.utils.sheet_to_json<Record<string, string>>(wb.Sheets[wb.SheetNames[0]], { defval: "" });
  if (rows.length === 0) return [];
  const headers = Object.keys(rows[0]);
  const key = headers.find(h => /project.?id/i.test(h)) ?? headers.find(h => /\bid\b/i.test(h)) ?? headers[0];
  return rows.map(r => String(r[key] ?? "").trim()).filter(Boolean);
}

/** Strip protocol/path so the value can be fed straight into a MerchantPortal brand search. */
function toDomain(url: string): string {
  if (!url) return "";
  return url.replace(/^https?:\/\//i, "").replace(/^www\./i, "").replace(/[/?#].*$/, "").trim().toLowerCase();
}

type Status = "OK" | "No Website URL" | "Access Denied" | "Not Found" | "Login Required" | "Error";

interface Result {
  projectId: string; status: Status; websiteUrl: string; domain: string;
  friendlyName: string; referrer: string; myShopifyDomain: string; detail: string;
}

/** Deep-scan any Analytics JSON payload for the project's site fields. */
function harvest(json: any, out: { hostname?: string; siteUrl?: string; shopify?: string; name?: string; referrer?: string }): void {
  const walk = (n: any, depth: number): void => {
    if (!n || typeof n !== "object" || depth > 12) return;
    if (Array.isArray(n)) { for (const v of n) walk(v, depth + 1); return; }
    for (const [k, v] of Object.entries(n)) {
      if (typeof v === "string" && v.trim()) {
        const key = k.toLowerCase();
        if (key === "hostname"        && !out.hostname) out.hostname = v;
        else if (key === "siteurl"    && !out.siteUrl)  out.siteUrl  = v;
        else if (key === "myshopifydomain" && !out.shopify) out.shopify = v;
        else if (key === "friendlyname"    && !out.name)    out.name    = v;
        else if (key === "referrer"        && !out.referrer) out.referrer = v;
      } else walk(v, depth + 1);
    }
  };
  walk(json, 0);
}

async function lookupOne(page: any, projectId: string, perTimeout: number,
                         sinkRef: { sink: any | null }): Promise<Result> {
  const found: { hostname?: string; siteUrl?: string; shopify?: string; name?: string; referrer?: string } = {};
  sinkRef.sink = found;
  const base: Result = {
    projectId, status: "Error", websiteUrl: "", domain: "",
    friendlyName: "", referrer: "", myShopifyDomain: "", detail: "",
  };
  try {
    await page.goto(settingsUrl(projectId), { timeout: perTimeout, waitUntil: "domcontentloaded" });
    await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {});

    // Poll until the settings GraphQL lands (or the page reports an error/login).
    const deadline = Date.now() + perTimeout;
    let page404 = "", login = false;
    while (Date.now() < deadline) {
      const probe = await page.evaluate(() => {
        const t = (document.body.innerText || "").toLowerCase();
        // The Website URL renders into an <input value=...>, which innerText never shows.
        const inputs = Array.from(document.querySelectorAll("input"))
          .map(i => (i as HTMLInputElement).value || "").filter(v => /^https?:\/\/|\./.test(v));
        return {
          domHit: inputs.find(v => /^https?:\/\//i.test(v)) || "",
          err: /you (don't|do not) have (access|permission)|access denied|not authorized|forbidden/.test(t) ? "access"
             : /doesn't exist|does not exist|not found|page not found|no project/.test(t) ? "notfound" : "",
          login: /login\.microsoftonline\.com|sign in to your account|session has expired/i.test(location.href + " " + t),
        };
      }).catch(() => ({ domHit: "", err: "", login: false }));
      if (probe.domHit && !found.hostname) found.hostname = probe.domHit;   // DOM fallback
      page404 = probe.err; login = probe.login;
      if (found.hostname || found.siteUrl || found.shopify || page404 || login) break;
      await page.waitForTimeout(500);
    }

    if (login || /login\.microsoftonline\.com/i.test(page.url()))
      return { ...base, status: "Login Required", detail: "Analytics session expired — sign in in the debug window." };
    if (page404 === "access")   return { ...base, status: "Access Denied",  detail: "No access to this project." };
    if (page404 === "notfound") return { ...base, status: "Not Found",      detail: "Project does not exist." };

    const websiteUrl = found.hostname || found.siteUrl || (found.shopify ? `https://example.invalid` : "");
    if (!websiteUrl) return { ...base, status: "No Website URL", detail: "Settings loaded but no hostname/siteUrl field." };

    return {
      projectId, status: "OK", websiteUrl, domain: toDomain(websiteUrl),
      friendlyName: found.name ?? "", referrer: found.referrer ?? "",
      myShopifyDomain: found.shopify ?? "", detail: "",
    };
  } catch (e) {
    return { ...base, status: "Error", detail: String(e).split("\n")[0].slice(0, 160) };
  }
}

async function main(): Promise<void> {
  const ids: string[] = [];
  const a = arg("ids");  if (a) ids.push(...a.split(",").map(s => s.trim()).filter(Boolean));
  const f = arg("file"); if (f) ids.push(...readIdsFromFile(f));
  const projectIds = [...new Set(ids)];
  if (projectIds.length === 0) { console.error("No project IDs. Pass --ids=a,b or --file=path.(txt|csv|xlsx)."); process.exit(1); }

  const perTimeout = Number(arg("timeout") || process.env.CLARITY_DOMAIN_TIMEOUT || 25000);

  let pw: any;
  try { pw = require("playwright-core"); } catch { try { pw = require("@playwright/test"); } catch (e) { throw new Error("Playwright not available: " + String(e)); } }
  let browser: any;
  try { browser = await pw.chromium.connectOverCDP(CDP_URL); }
  catch (e) {
    console.error(`Cannot reach debug Chrome on ${CDP_URL}: ${String(e).split("\n")[0]}`);
    console.error("Start it (and sign into Analytics) with:  npm run clarity:team -- --launch");
    process.exit(1);
  }

  const ctx  = browser.contexts()[0] ?? await browser.newContext();
  const page = await ctx.newPage();

  // One live sink for the whole run; lookupOne re-points it per project.
  const sinkRef: { sink: any | null } = { sink: null };
  page.on("response", async (res: any) => {
    try {
      const u = res.url();
      if (!/clarity\.microsoft\.com/i.test(u)) return;
      if (!/json/i.test(res.headers()["content-type"] || "")) return;
      const t = await res.text();
      if (!/hostname|siteUrl|myShopifyDomain/i.test(t)) return;
      if (sinkRef.sink) harvest(JSON.parse(t), sinkRef.sink);
    } catch { /* ignore non-JSON / detached responses */ }
  });

  const results: Result[] = [];
  for (let i = 0; i < projectIds.length; i++) {
    const r = await lookupOne(page, projectIds[i], perTimeout, sinkRef);
    results.push(r);
    console.log(`[${i + 1}/${projectIds.length}] ${r.projectId} → ${r.status === "OK" ? r.domain : r.status}${r.detail ? ` (${r.detail})` : ""}`);
    if (r.status === "Login Required") { console.error("\n⚠ Analytics is not signed in — aborting."); break; }
  }
  await page.close().catch(() => {});
  await browser.close().catch(() => {});

  const date = new Date().toISOString().slice(0, 10);
  const outXlsx = arg("out") || `Analytics-Domains_${date}.xlsx`;
  const header = ["Project ID", "Status", "Website URL", "Domain (for MerchantPortal)", "Friendly Name", "Referrer/Platform", "myShopifyDomain", "Detail"];
  const aoa: (string | number)[][] = [header, ...results.map(r =>
    [r.projectId, r.status, r.websiteUrl, r.domain, r.friendlyName, r.referrer, r.myShopifyDomain, r.detail])];
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws["!cols"] = [{ wch: 16 }, { wch: 16 }, { wch: 40 }, { wch: 34 }, { wch: 24 }, { wch: 18 }, { wch: 30 }, { wch: 44 }];
  ws["!autofilter"] = { ref: ws["!ref"] as string };
  XLSX.utils.book_append_sheet(wb, ws, "Domains");

  const writeSafe = (target: string, write: (p: string) => void): string | null => {
    for (const p of [target, target.replace(/(\.[^.]+)$/, " (2)$1")]) {
      try { write(p); return p; } catch (e: any) {
        if (e?.code !== "EBUSY" && e?.code !== "EPERM" && e?.code !== "EACCES") throw e;
        console.warn(`  ⚠ ${path.basename(p)} is locked (open in Excel?) — trying another name`);
      }
    }
    return null;
  };
  const wx = writeSafe(outXlsx, p => XLSX.writeFile(wb, p));
  const wc = writeSafe(outXlsx.replace(/\.xlsx?$/i, "") + ".csv", p => fs.writeFileSync(p, XLSX.utils.sheet_to_csv(ws)));

  const ok = results.filter(r => r.status === "OK");
  const by: Record<string, number> = {};
  for (const r of results) by[r.status] = (by[r.status] || 0) + 1;
  console.log(`\nDone. ${results.length} project(s) — ${ok.length} resolved.`);
  console.log(`  ${Object.entries(by).map(([k, v]) => `${k}=${v}`).join(" · ")}`);
  console.log(`  xlsx: ${wx ? path.resolve(wx) : "NOT WRITTEN — locked"}`);
  console.log(`  csv:  ${wc ? path.resolve(wc) : "NOT WRITTEN — locked"}`);
  if (ok.length) console.log(`\n  domains → feed to MerchantPortal:\n    ${ok.map(r => r.domain).join("\n    ")}`);
}

main().catch(e => { console.error(e); process.exit(1); });
