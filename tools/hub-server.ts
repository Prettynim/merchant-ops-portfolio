/**
 * tools/hub-server.ts
 *
 * Merchant Issue Detection — https://example.invalid
 *
 * One server, one URL — Merchant Issue Detection on MerchantPortal data.
 * Each tool is a self-contained module in tools/modules/ behind its own route prefix:
 *
 *   📋  mcp-validation.ts     — daily runs, workbook, TODAY      (/mcp/*)
 *   🔎  discussion-scraper.ts — Ready for Merchant               (/ds/*)  + rfm-offwaitlist.ts (/rfm/*)
 *   🛠  merchant-fixer.ts     — guarded retriggers, webhooks     (/mf/*)
 *   🔦  status-check.ts       — Status & JS                      (/sc/*)
 *   🧩  step-matrix.ts        — Step Matrix                      (/sm/*)
 *   📧  email-ledger.ts       — Email Tools                      (/em/*)
 *
 * 🧰 Testing Tools (one muted entry at the far right of the tab bar, never a main tab):
 *   📸  screenshot.ts     — Screenshot API + Playwright fallback (/ss/*), csv-runner.ts +
 *                            skip-list.ts (/ss/csv/*, /ss/skiplist*), report.ts (/report/*)
 *   🧪  test-runner.ts    — Playwright storefront tests + failure classifier  (/tr/*)
 *   🔍  accessibility.ts  — two-phase storefront scan                         (/ac/*)
 * Team Map was archived on 2026-12-02 (archive/ — Analytics tooling, outside MerchantPortal).
 *
 * All modules share a single SSE channel (/events), events namespaced by { ns }.
 *
 * How it fits together (for a first-time reader):
 *   - The "hub" is a plain Node `http` server (no framework). Each module factory
 *     (`createXxxModule(broadcast)`) returns `{ handleRoute(method, pathname, req, res) }`;
 *     `handleRoute` answers `true` when it handled the request, `false` to let the next
 *     prefix try. Anything nobody claims is a 404.
 *   - Route prefix → module (the delegation block in `route()` below):
 *       /mcp/*            → mcp-validation.ts   (ns "mcp")
 *       /ss/csv/*, /ss/skiplist* → csv-runner.ts (ns "csv") — checked BEFORE /ss/
 *       /ss/*             → screenshot.ts       (ns "ss")
 *       /report/*         → report.ts           (screenshot run viewer)
 *       /tr/*             → test-runner.ts      (ns "tr")
 *       /ac/*             → accessibility.ts    (ns "ac")
 *       /ds/*             → discussion-scraper.ts (ns "ds")
 *       /mf/*             → merchant-fixer.ts   (ns "mf")
 *       /sc/*             → status-check.ts     (ns "sc")
 *       /sm/*             → step-matrix.ts      (ns "sm")
 *       /em/*             → email-ledger.ts     (email tools; ns "em")
 *       /rfm/*            → rfm-offwaitlist.ts  (ns "rfm")
 *     Routes owned by this file itself: `/` (app/index.html), `/classic` (hub.html), `/analytics` (analytics.html),
 *     `/events` (the shared SSE stream), `/guard/runs` and `/guard/status` (retrigger-guard
 *     read-outs — see OPERATING-RULES.md §6 "Shopify 429-throttles retrigger writes").
 *   - SSE: every module gets the same `broadcast(ns, payload)`; the app dispatches on `ns`
 *     to one handler per namespace (OPERATING-RULES.md, "SSE Event Namespacing" table).
 *     Events never cross namespaces.
 *   - The hub starts NO pull by itself: the case log and its start-up MCP pull were retired on
 *     2026-12-11 (archive/README.md) — the day's MCP pull is run from the MCP tab.
 *   - A throwing route answers 500 instead of killing the process (§6, SheetJS footgun):
 *     all tabs keep their in-memory results in this one process, so a crash loses them all.
 *
 * Reading order: `route()` (the whole routing table), then the server/startup block.
 *
 * Run:
 *   npm run hub
 *   npx ts-node --project tools/tsconfig.json tools/hub-server.ts
 */

import "./modules/hub-settings-boot";   // FIRST: saved Settings win over hub.env (hub-settings.ts)
import { createSettingsModule } from "./modules/hub-settings";
import * as http from "http";
import { readModeOf, requestIsReadOnly, readOnlyRefusal, portalWritesOff } from "./modules/hub-mode";
import * as path from "path";
import * as fs   from "fs";
import { demoOn, demoDataGuard, markDemoData, installDemoPortal, demoRefusal, DEMO_MARKER } from "./modules/demo-portal";
import * as cp   from "child_process";
import { serveFile, jsonRes, redactSecrets, DATA_DIR, DATA_SHARED, LOCAL_DATA_DIR } from "./modules/shared";
import { OPERATOR, OPERATOR_NAME, sharedFolderCheck, conflictCopies } from "./modules/shared-store";
import { heartbeat, releaseAll, lockStatus } from "./modules/flow-lock";
import { createMcpModule, attachFixQueueRfm } from "./modules/mcp-validation";
import { createSsModule }     from "./modules/screenshot";      // 🧰 Testing Tools
import { createCsvModule }    from "./modules/csv-runner";      // 🧰 Testing Tools
import { createReportModule } from "./modules/report";          // 🧰 Testing Tools
import { createTrModule }     from "./modules/test-runner";     // 🧰 Testing Tools
import { createAcModule }     from "./modules/accessibility";   // 🧰 Testing Tools
import { createDsModule }     from "./modules/discussion-scraper";
import { createMfModule }     from "./modules/merchant-fixer";
import { createScModule }     from "./modules/status-check";
import { createSmModule }     from "./modules/step-matrix";
import { createEmModule }     from "./modules/email-ledger";
import { createRfmModule }    from "./modules/rfm-offwaitlist";
import { loadRuns, loadLedger, guardConfig, dateKeyOf } from "./modules/retrigger-guard";

const PORT       = Number(process.env.HUB_PORT) || 3336;   // HUB_PORT: a second instance for testing
/** HUB_READONLY: 1 = every request read-only · remote = only tunnel/proxy requests (tools/modules/hub-mode.ts). Read once at start. */
const READ_MODE = readModeOf();
/**
 * HUB_DEMO=1 — SAMPLE-DATA MODE (tools/modules/demo-portal.ts): the MerchantPortal portal is replaced by a sample portal in
 * memory, so the hub can be tried with no sign-in. Refused on a tools/data that holds REAL data (a sample run must never
 * become a real baseline or ledger entry). Writes reach the SAMPLE portal only, so they are allowed; Analytics is not
 * simulated and its routes answer 409 (demoRefusal).
 */
const DEMO = demoOn();
{
  const dataDir = DATA_DIR;   // …\Merchant-Issue-Detection\demo in sample-data mode (shared.ts)
  if (DEMO) {
    const g = demoDataGuard(dataDir);
    if (!g.ok) { console.error(`
  [hub] SAMPLE-DATA MODE REFUSED — ${g.why}
`); process.exit(1); }
    markDemoData(dataDir);
    installDemoPortal();
    process.env.HUB_WRITES = "on";
  } else if (fs.existsSync(path.join(dataDir, DEMO_MARKER))) {
    console.warn(`  [hub] WARNING: ${dataDir} was written by sample-data mode (HUB_DEMO=1) — its snapshots and ledgers are made up.`);
  }
}
/**
 * SHARED DATA FOLDER (2026-12-14, ops: several operators, no server — shared-store.ts). With HUB_DATA_DIR set the folder
 * must exist, take a write, and HUB_OPERATOR must name you (your writes go to your own files). If not, the hub still
 * starts — pulls and reviews work — but every portal / Analytics send is OFF, and the page says why. Never a silent
 * fall-back to the local folder: that would split the team's "already sent" record in two.
 */
const SHARED_CHECK = sharedFolderCheck(DATA_DIR, DATA_SHARED);
// A shared folder with NO send history while this PC has one = the copy step was not run. Sending from it would read
// "never triggered" for steps already fired — so sends stay off until `npm run shared:migrate` has copied the history.
if (SHARED_CHECK.ok && DATA_SHARED) {
  const hasLedger = (d: string) => { try { return fs.readdirSync(d).some(n => /^retrigger-ledger(@[a-z0-9-]+)?\.json$/.test(n)); } catch { return false; } };
  // The old local copy is tools/data in the repo (LOCAL_DATA_DIR is outside the repo once a shared folder is in use).
  if (!hasLedger(DATA_DIR) && (hasLedger(LOCAL_DATA_DIR) || hasLedger(path.join(__dirname, "data")))) Object.assign(SHARED_CHECK, { ok: false,
    why: `the shared folder has no send history yet but this PC does — run  npm run shared:migrate -- "${DATA_DIR}"  first (stop the hub, copy, start again)` });
}
if (!SHARED_CHECK.ok) process.env.HUB_WRITES = "off";
// Workflow locks (flow-lock.ts): keep this hub's claims alive; let them go when the hub stops.
if (DATA_SHARED && SHARED_CHECK.ok) {
  setInterval(() => heartbeat(), 60_000).unref();
  const bye = () => { releaseAll(); process.exit(0); };
  process.once("SIGINT", bye); process.once("SIGTERM", bye); process.once("exit", () => releaseAll());
}
let conflictCache: { at: number; list: string[] } = { at: 0, list: [] };
const sharedConflicts = (): string[] => {
  if (!DATA_SHARED) return [];
  if (Date.now() - conflictCache.at > 60_000) conflictCache = { at: Date.now(), list: conflictCopies(DATA_DIR) };
  return conflictCache.list;
};
/** Static UI folder (app/, analytics.html, report-viewer.html). */
const PUBLIC     = path.join(__dirname, "public");
/** The Test Runner's site list; empty by default and filled from pasted adIDs (see test-runner.ts). */
const SITES_JSON = path.join(__dirname, "..", "test-data", "sites.json");

// ── Shared SSE ────────────────────────────────────────────────────────────────
// One Server-Sent-Events stream for the whole hub. Every open browser tab is a client.

/** Open SSE responses; a response is removed when its request closes. */
const clients: http.ServerResponse[] = [];

/**
 * Send one event to every connected SSE client.
 * @param ns      module namespace ("mcp", "mf", "ds", …) — the app routes the event by it.
 * @param payload module-specific fields, spread next to `ns` (so a payload must not carry its own `ns`).
 * Iterates a copy of `clients` so a disconnect during the loop cannot skip anyone;
 * a write to a dead socket is swallowed (the `close` handler will remove it).
 */
function broadcast(ns: string, payload: object): void {
  const msg = `data: ${redactSecrets(JSON.stringify({ ns, ...payload }))}\n\n`;   // never a cookie on the wire (2026-12-18)
  for (const client of [...clients]) {
    try { client.write(msg); } catch { /* client disconnected */ }
  }
}

// ── Modules ───────────────────────────────────────────────────────────────────
// Each factory is called once at startup; modules keep their run state in memory for the
// life of the process (a hub restart drops in-memory results, e.g. split-run parts).

const mcp   = createMcpModule(broadcast);
const ss     = createSsModule(broadcast);               // 🧰 Testing Tools
const csv    = createCsvModule(broadcast);              // 🧰 Testing Tools
const report = createReportModule(broadcast);           // 🧰 Testing Tools
const tr     = createTrModule(broadcast, SITES_JSON);   // 🧰 Testing Tools
const ac     = createAcModule(broadcast);               // 🧰 Testing Tools
const ds     = createDsModule(broadcast);
const mf     = createMfModule(broadcast);
const sc     = createScModule(broadcast);
const sm     = createSmModule(broadcast);
const em     = createEmModule(broadcast);
const rfm    = createRfmModule(broadcast);
attachFixQueueRfm(rfm);                                // ✅ Fix Queue ④ previews / sends through it

// ── HTTP Server ───────────────────────────────────────────────────────────────

/**
 * The hub's routing table. Order matters: hub-owned routes first, then module prefixes,
 * and within `/ss/` the csv sub-prefixes before the screenshot catch-all.
 * Every module's `handleRoute` may return false for a path under its prefix it does not
 * know, in which case routing falls through to the next prefix and finally to 404.
 * Exceptions propagate to the server wrapper below, which answers 500.
 */
/** Settings (#/settings): per-PC options, saved values win over hub.env (hub-settings.ts). */
const settingsModule = createSettingsModule(() => OPERATOR_NAME || OPERATOR);

async function route(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  // The base host only makes `new URL` parse a relative request path; it is never fetched.
  const url      = new URL(req.url ?? "/", `https://example.invalid`);
  const method   = req.method ?? "GET";
  const pathname = url.pathname;

  // Permissive CORS on every response (the hub is a local, single-user tool).
  res.setHeader("Access-Control-Allow-Origin", "*");

  // ── READ-ONLY switch (HUB_READONLY=1) — refuses every non-read, before any module sees it.
  // The hub writes as whoever runs it; a viewer through a shared link must never be able to.
  const readOnly  = requestIsReadOnly(READ_MODE, req.socket.remoteAddress, req.headers);
  const roRefusal = readOnlyRefusal(method, pathname, readOnly);
  if (roRefusal) { jsonRes(res, 403, roRefusal); return; }
  // Sample-data mode: Analytics is not simulated — say so instead of driving a page that is not there.
  const demoNo = DEMO ? demoRefusal(method, pathname) : null;
  if (demoNo) { jsonRes(res, 409, { error: demoNo }); return; }
  // GET /hub/mode — is THIS request read-only? (the page shows the banner; the owner checks the tunnel URL with it)
  if (method === "GET" && pathname === "/hub/mode") {
    jsonRes(res, 200, { readOnly, mode: READ_MODE, writesOff: portalWritesOff(), demo: DEMO,
      shared: DATA_SHARED ? { operator: OPERATOR_NAME || OPERATOR, ok: SHARED_CHECK.ok, why: SHARED_CHECK.why, conflicts: sharedConflicts(),
        locks: SHARED_CHECK.ok ? lockStatus().filter(l => l.holder) : [] } : null });
    return;
  }

  // ── Hub UI ─────────────────────────────────────────────────────────────────
  // ── "/" is the app (tools/public/app/, docs/redesign/). /next stays an alias. The classic page (hub.html) is
  // served at /classic again (2026-12-14, ops: "I need to keep the classic view to make sure I have everything in
  // NEXT") — the two pages link to each other, on the same routes and the same server. ──
  if (method === "GET" && pathname === "/classic") {
    serveFile(path.join(PUBLIC, "hub.html"), "text/html; charset=utf-8", res);
    return;
  }
  if (method === "GET" && (pathname === "/" || pathname === "/next" || pathname === "/next/")) {
    serveFile(path.join(PUBLIC, "app", "index.html"), "text/html; charset=utf-8", res);
    return;
  }
  if (method === "GET" && pathname.startsWith("/next/")) {
    // Static files of the new app only: a fixed folder, a fixed set of types, no "..".
    const rel = pathname.slice("/next/".length);
    const types: Record<string, string> = { ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
      ".woff2": "font/woff2", ".svg": "image/svg+xml" };
    const ext = path.extname(rel).toLowerCase();
    if (!rel || rel.includes("..") || !/^[\w./-]+$/.test(rel) || !types[ext]) { res.writeHead(404); res.end("Not found"); return; }
    serveFile(path.join(PUBLIC, "app", rel), types[ext], res);
    return;
  }

  // ── Analytics Email Admin ────────────────────────────────────────────────────
  if (method === "GET" && pathname === "/analytics") {
    serveFile(path.join(PUBLIC, "analytics.html"), "text/html; charset=utf-8", res);
    return;
  }

  // ── SSE endpoint (shared across all modules) ───────────────────────────────
  if (method === "GET" && pathname === "/events") {
    res.writeHead(200, {
      "Content-Type":  "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection":    "keep-alive",
    });
    // Hello frame (no `ns`) so the page knows the stream is open.
    res.write(`data: ${JSON.stringify({ connected: true })}\n\n`);
    clients.push(res);
    // Never `res.end()` here — the stream stays open until the browser goes away.
    req.on("close", () => {
      const i = clients.indexOf(res);
      if (i >= 0) clients.splice(i, 1);
    });
    return;
  }

  // ── Retrigger guard — run log + throttle status (tracks every Hub GUI run) ──
  // GET /guard/runs?tool=<name>&limit=<1..500> — newest-first run log (tools/data/hub-runs.json),
  // optionally filtered to one tool. A missing/garbage limit falls back to 100.
  if (method === "GET" && pathname === "/guard/runs") {
    const tool  = url.searchParams.get("tool") ?? "";
    const limit = Math.max(1, Math.min(500, Number(url.searchParams.get("limit")) || 100));
    const runs  = loadRuns().filter(r => !tool || r.tool === tool).slice(-limit).reverse();
    jsonRes(res, 200, { runs });
    return;
  }
  // GET /guard/status — the throttle's current budget: config, writes in the last hour
  // (vs the hourly cap), and how many WRITE runs the Merchant Fixer has used today
  // (vs the 1-write-run/day rule). Read-only; the guard itself is enforced in retrigger-guard.ts.
  if (method === "GET" && pathname === "/guard/status") {
    const cfg    = guardConfig();
    const runs   = loadRuns();
    const ledger = loadLedger();
    const today  = dateKeyOf();
    const cutoff = Date.now() - 3600_000;   // rolling 1-hour window for the hourly cap
    // A "write run" = not a dry run, today, and actually submitted at least one write.
    const writeRunsToday = (tool: string) =>
      runs.filter(r => r.tool === tool && !r.dryRun && r.dateKey === today && r.submitted > 0).length;
    jsonRes(res, 200, {
      config: { maxRunsPerDay: cfg.maxRunsPerDay, cooldownHours: cfg.cooldownHours, hourlyCap: cfg.hourlyCap, minDelayMs: cfg.minDelayMs, guardedKinds: [...cfg.guardedKinds] },
      today,
      hourlyUsed:   ledger.filter(e => Date.parse(e.ts) >= cutoff).length,
      writeRunsToday: { "merchant-fixer": writeRunsToday("merchant-fixer") },
      totalSubmissions: ledger.length,
    });
    return;
  }

  // ── Module route delegation ────────────────────────────────────────────────
  // Prefix match, then ask the module; `&& await …` means a module that answers false
  // lets the request fall through to the next line (and eventually to the 404 below).
  if (pathname === "/settings"        && await settingsModule.handleRoute(method, pathname, req, res)) return;
  if (pathname.startsWith("/mcp/")    && await mcp.handleRoute(method, pathname, req, res))    return;
  // 🧰 Testing Tools — csv shares the /ss/ prefix for skip-list + csv sub-routes, so it is checked first
  if (pathname.startsWith("/ss/csv/")     && await csv.handleRoute(method, pathname, req, res))    return;
  if (pathname.startsWith("/ss/skiplist") && await csv.handleRoute(method, pathname, req, res))    return;
  if (pathname.startsWith("/ss/")     && await ss.handleRoute(method, pathname, req, res))     return;
  if (pathname.startsWith("/report/") && await report.handleRoute(method, pathname, req, res)) return;
  if (pathname.startsWith("/tr/")     && await tr.handleRoute(method, pathname, req, res))     return;   // 🧰 Testing Tools
  if (pathname.startsWith("/ac/")     && await ac.handleRoute(method, pathname, req, res))     return;   // 🧰 Testing Tools
  if (pathname.startsWith("/ds/")     && await ds.handleRoute(method, pathname, req, res))     return;
  if (pathname.startsWith("/mf/")     && await mf.handleRoute(method, pathname, req, res))     return;
  if (pathname.startsWith("/sc/")     && await sc.handleRoute(method, pathname, req, res))     return;
  if (pathname.startsWith("/sm/")     && await sm.handleRoute(method, pathname, req, res))     return;
  if (pathname.startsWith("/em/")     && await em.handleRoute(method, pathname, req, res))     return;
  if (pathname.startsWith("/rfm/")    && await rfm.handleRoute(method, pathname, req, res))    return;

  // Nobody claimed it.
  res.writeHead(404);
  res.end("Not found");
}

// A route that throws answers 500 with the reason — it does NOT take the hub down. Before
// this, one bad export (an over-limit xlsx cell) became an unhandled rejection, Node exited
// with code 1, and every tab's in-memory results were lost with it.
const server = http.createServer(async (req, res) => {
  try {
    await route(req, res);
  } catch (e) {
    console.error(`  [hub] ${req.method} ${req.url} failed:\n${(e as Error)?.stack ?? e}`);
    // Headers already sent (e.g. a streamed download failed midway) ⇒ we can only close.
    if (!res.headersSent) jsonRes(res, 500, { error: String(e).split("\n")[0], route: req.url });
    else res.end();
  }
});

// Background work (index runs, fixer runs) is often fire-and-forget; a rejected promise
// there must be logged, not allowed to terminate the process (Node's default since v15).
process.on("unhandledRejection", e => {
  console.error(`  [hub] unhandled rejection (hub kept alive):\n${(e as Error)?.stack ?? e}`);
});

server.listen(PORT, () => {
  if (DATA_SHARED) console.log(SHARED_CHECK.ok
    ? `  [hub] SHARED DATA FOLDER ${DATA_DIR} — operator "${OPERATOR_NAME}" (your writes go to your own files; the team's are read too)`
    : `  [hub] SHARED DATA FOLDER NOT USABLE — ${SHARED_CHECK.why}. Sends are OFF until it is fixed.`);
  if (DATA_SHARED && sharedConflicts().length) console.warn(`  [hub] OneDrive conflict copies in the shared folder (not read — look at them): ${sharedConflicts().join(", ")}`);
  if (DEMO) console.log("  [hub] SAMPLE-DATA MODE (HUB_DEMO=1) — the MerchantPortal portal is a SAMPLE in memory; writes change the sample only; Analytics is not simulated");
  if (portalWritesOff()) console.log("  [hub] WRITES ARE OFF (HUB_WRITES=off) — portal / Analytics sends answer 403; Preview / Review / pulls work");
  if (READ_MODE !== "off") console.log(`  [hub] READ-ONLY mode: ${READ_MODE === "all" ? "every request" : "tunnel / proxy requests (this machine keeps full control)"} — non-GET answers 403`);
  console.log(`\n  ╔══════════════════════════════════════╗`);
  console.log(`  ║  Merchant Issue Detection            ║`);
  console.log(`  ║  https://example.invalid              ║`);
  console.log(`  ║                                      ║`);
  console.log(`  ║  MCP · Merchant Fixer · Step Matrix  ║`);
  console.log(`  ║  Status & JS · Ready for Merchant    ║`);
  console.log(`  ║  Email Tools · 🧰 Testing (SS·TR·AC)  ║`);
  console.log(`  ╚══════════════════════════════════════╝\n`);

  // Open the UI in the default browser, unless an Electron shell is hosting the hub.
  if (!process.env.ELECTRON_RUN) {
    const url = `https://example.invalid`;
    if (process.platform === "win32") {
      cp.exec(`start "" "${url}"`, { windowsHide: true });
    } else {
      cp.exec(process.platform === "darwin" ? `open "${url}"` : `xdg-open "${url}"`);
    }
  }

});
