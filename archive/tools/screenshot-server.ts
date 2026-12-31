/**
 * tools/screenshot-server.ts
 *
 * Screenshot Tool server — proxies to Shopify Chat Screenshot Azure API.
 * No local Playwright. All browser work runs remotely on the Azure Function.
 *
 * Run:  npm run screenshot:tool
 * UI:   https://example.invalid
 *
 * API:  https://example.invalid
 */
import * as http from "http";
import * as fs   from "fs";
import * as path from "path";
import * as cp   from "child_process";
import * as os   from "os";
import {
  ScreenshotApi,
  ApiCheckOptions,
  buildApiUrl,
  extractFailReason,
} from "../src/helpers/ScreenshotApi";

const PORT        = 3333;
const PUBLIC      = path.join(__dirname, "public");
const CONCURRENCY = 4;
const DESKTOP     = path.join(os.homedir(), "Desktop");
const TODAY       = new Date().toISOString().slice(0, 10); // YYYY-MM-DD

/** True if Desktop/<today>/<shopId>/after.png already exists */
function screenshotExists(shopId: string): boolean {
  return fs.existsSync(path.join(DESKTOP, TODAY, shopId, "after.png"));
}

// ── Types ─────────────────────────────────────────────────────────────────────

/** Re-export so callers can reference the server's option type directly. */
export type { ApiCheckOptions as ApiOptions };

export interface SiteResult {
  shopId:       string;
  ok:           boolean;
  skipped?:     boolean;
  data?:        Record<string, unknown>;
  error?:       string;
  failReason?:  string;   // specific API-level failure (e.g. "No JavaScript detected")
  htmlUrl:      string;
  durationMs?:  number;
}

export interface ManualResult {
  shopId:  string;
  success: boolean;
  reason?: string;
}

// ── SSE broadcast ─────────────────────────────────────────────────────────────

type SSEClient = http.ServerResponse;
const clients: SSEClient[] = [];
let jobRunning = false;

// In-memory caches (cleared on each new run)
const resultCache: SiteResult[]   = [];
const manualCache: ManualResult[] = [];

function broadcast(payload: object) {
  const msg = `data: ${JSON.stringify(payload)}\n\n`;
  for (const c of [...clients]) {
    try { c.write(msg); } catch { /* disconnected */ }
  }
}

// ── HTTP helpers ──────────────────────────────────────────────────────────────

function readBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", c => chunks.push(c));
    req.on("end",  () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString())); }
      catch (e) { reject(e); }
    });
    req.on("error", reject);
  });
}

function serveFile(filePath: string, contentType: string, res: http.ServerResponse) {
  try {
    res.writeHead(200, { "Content-Type": contentType });
    res.end(fs.readFileSync(filePath));
  } catch {
    res.writeHead(404); res.end("Not found");
  }
}

function json(res: http.ServerResponse, status: number, body: object) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

// ── Concurrent worker pool ────────────────────────────────────────────────────

async function worker(
  queue:    string[],
  opts:     ApiCheckOptions,
  counters: { done: number; errors: number; total: number },
) {
  while (queue.length > 0) {
    const shopId  = queue.shift()!;
    // Build HTML report URL using the shared helper (same logic as ScreenshotApi)
    const htmlUrl = buildApiUrl(shopId, {
      autoQuery:    opts.autoQuery    ?? true,
      forceRefresh: opts.emailAssets  ? true : (opts.forceRefresh ?? false),
      screenshot:   opts.screenshot   ?? true,
      device:       opts.device       ?? "desktop",
      emailAssets:  opts.emailAssets  ?? false,
      headless:     opts.headless     ?? true,
    }, "html");
    const t0 = Date.now();

    broadcast({ line: `[→] ${shopId}`, site: shopId, status: "running" });

    // Delegate all API logic (fetch, resolveOk, extractFailReason) to ScreenshotApi
    const apiResult = await ScreenshotApi.fetchResult(shopId, opts);
    const ms = Date.now() - t0;

    counters.done++;
    if (!apiResult.ok) counters.errors++;

    const result: SiteResult = {
      shopId,
      ok:         apiResult.ok,
      data:       apiResult.data,
      error:      apiResult.error,
      failReason: apiResult.failReason,
      htmlUrl,
      durationMs: ms,
    };
    resultCache.push(result);

    if (apiResult.ok) {
      broadcast({
        line:     `[✔] ${shopId} — ${(ms / 1000).toFixed(1)}s`,
        site:     shopId,
        status:   "done",
        result,
        progress: { done: counters.done, total: counters.total },
      });
    } else {
      const reason = apiResult.failReason ?? apiResult.error ?? "Unknown error";
      broadcast({
        line:     `[✖] ${shopId} — ${reason}`,
        site:     shopId,
        status:   "error",
        result,
        progress: { done: counters.done, total: counters.total },
      });
    }
  }
}

// ── Job runner ────────────────────────────────────────────────────────────────

async function runJob(shopIds: string[], opts: ApiCheckOptions) {
  if (jobRunning) {
    broadcast({ line: "[Tool] Job already running — please wait." });
    return;
  }

  jobRunning = true;
  resultCache.length = 0;
  manualCache.length = 0;

  // Filter out sites that already have a screenshot today
  const skipped  = shopIds.filter(id => screenshotExists(id));
  const toRun    = shopIds.filter(id => !screenshotExists(id));

  if (skipped.length > 0) {
    broadcast({ line: `[Tool] Skipping ${skipped.length} already-captured site(s): ${skipped.join(", ")}` });
    // Emit synthetic skip results so the gallery shows them
    for (const shopId of skipped) {
      const result = { shopId, ok: true, skipped: true, htmlUrl: "", data: { skipped: true } };
      resultCache.push(result);
      broadcast({ line: `[⏭] ${shopId} — already captured today`, site: shopId, status: "skipped", result });
    }
  }

  if (toRun.length === 0) {
    broadcast({ line: "[Tool] All sites already captured today — nothing to do.", done: true, success: true, summary: { total: shopIds.length, passed: 0, failed: 0, skipped: skipped.length } });
    jobRunning = false;
    return;
  }

  broadcast({
    line: `[Tool] Starting ${toRun.length} site(s) · ${CONCURRENCY} workers · emailAssets=${opts.emailAssets} · device=${opts.device}`,
  });

  const queue    = [...toRun];
  const counters = { done: 0, errors: 0, total: toRun.length };

  const workers = Array.from(
    { length: Math.min(CONCURRENCY, shopIds.length) },
    () => worker(queue, opts, counters),
  );

  try {
    await Promise.all(workers);
  } catch (e: unknown) {
    broadcast({ line: `[Tool] Worker error: ${e}` });
  } finally {
    jobRunning = false;
  }
  const ok = counters.errors === 0;
  broadcast({
    line:    `[Tool] Finished — ${counters.done - counters.errors} passed · ${counters.errors} failed`,
    done:    true,
    success: ok,
    summary: { total: counters.total, passed: counters.done - counters.errors, failed: counters.errors },
  });
}

// ── HTML Report Generator ─────────────────────────────────────────────────────

function generateReport(): string {
  const esc = (s: string) => String(s ?? "")
    .replace(/&/g,"&amp;").replace(/</g,"&lt;")
    .replace(/>/g,"&gt;").replace(/"/g,"&quot;");

  const skipped  = resultCache.filter(r => r.skipped);
  const apiOk    = resultCache.filter(r => r.ok && !r.skipped);
  const apiFail  = resultCache.filter(r => !r.ok && !r.skipped);
  const manOk    = manualCache.filter(r => r.success);
  const manFail  = manualCache.filter(r => !r.success);
  const total    = resultCache.length;
  const captured = apiOk.length + manOk.length;
  const failed   = manFail.length;

  const cardHtml = (shopId: string, status: "api" | "manual" | "skip" | "fail", reason?: string, screenshotUrl?: string) => {
    const imgSrc    = screenshotUrl ?? (status !== "fail" && status !== "skip" ? `/screenshot/${encodeURIComponent(shopId)}` : "");
    const hasImg    = imgSrc && (screenshotExists(shopId) || screenshotUrl);
    const badgeMap  = {
      api:    `<span class="badge b-api">✔ API</span>`,
      manual: `<span class="badge b-manual">✔ Manual</span>`,
      skip:   `<span class="badge b-skip">⏭ Skipped</span>`,
      fail:   `<span class="badge b-fail">✖ Failed</span>`,
    };
    return `
    <div class="card ${status === "fail" ? "card-fail" : ""}">
      ${hasImg
        ? `<a href="${esc(imgSrc)}" target="_blank"><img src="${esc(imgSrc)}" alt="${esc(shopId)}" /></a>`
        : `<div class="no-img">${status === "fail" ? "✖" : status === "skip" ? "⏭" : "🌐"}</div>`}
      <div class="card-body">
        <div class="shop-name">${esc(shopId)}</div>
        ${badgeMap[status]}
        ${reason ? `<div class="reason">${esc(reason)}</div>` : ""}
      </div>
    </div>`;
  };

  const allCards = [
    ...apiOk.map(r   => cardHtml(r.shopId, "api", undefined, (r.data?.screenshotUrl ?? r.data?.imageUrl) as string | undefined)),
    ...manOk.map(r   => cardHtml(r.shopId, "manual")),
    ...skipped.map(r => cardHtml(r.shopId, "skip")),
    ...manFail.map(r => cardHtml(r.shopId, "fail", r.reason)),
    ...apiFail.filter(r => !manualCache.find(m => m.shopId === r.shopId))
              .map(r => cardHtml(r.shopId, "fail", r.error)),
  ].join("");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Screenshot Run — ${TODAY}</title>
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#0d1117;color:#e6edf3;padding:24px}
  h1{font-size:20px;margin-bottom:4px}
  .sub{font-size:13px;color:#8b949e;margin-bottom:20px}
  .stats{display:flex;gap:12px;margin-bottom:24px;flex-wrap:wrap}
  .stat{background:#161b22;border:1px solid #30363d;border-radius:8px;padding:10px 18px;text-align:center}
  .stat .num{font-size:24px;font-weight:700}
  .stat .lbl{font-size:11px;color:#8b949e;margin-top:2px}
  .stat.s-ok .num{color:#3fb950}
  .stat.s-fail .num{color:#f85149}
  .stat.s-skip .num{color:#79c0ff}
  .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:14px}
  .card{background:#161b22;border:1px solid #30363d;border-radius:8px;overflow:hidden;transition:border-color .15s}
  .card:hover{border-color:#2f81f7}
  .card.card-fail{border-color:rgba(248,81,73,.4)}
  .card img{width:100%;height:130px;object-fit:cover;display:block;background:#010409}
  .no-img{width:100%;height:130px;display:flex;align-items:center;justify-content:center;font-size:28px;background:#010409;color:#30363d}
  .card-body{padding:8px 10px;display:flex;flex-direction:column;gap:5px}
  .shop-name{font-size:11px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .badge{font-size:9px;font-weight:700;text-transform:uppercase;letter-spacing:.5px;padding:1px 5px;border-radius:3px;display:inline-block}
  .b-api   {background:rgba(63,185,80,.15);color:#3fb950;border:1px solid rgba(63,185,80,.3)}
  .b-manual{background:rgba(63,185,80,.1);color:#56d364;border:1px solid rgba(63,185,80,.2)}
  .b-skip  {background:rgba(121,192,255,.12);color:#79c0ff;border:1px solid rgba(121,192,255,.25)}
  .b-fail  {background:rgba(248,81,73,.12);color:#f85149;border:1px solid rgba(248,81,73,.25)}
  .reason{font-size:10px;color:#f85149;line-height:1.4;word-break:break-word}
</style>
</head>
<body>
<h1>📸 Screenshot Run</h1>
<div class="sub">${TODAY} · ${total} site(s) processed</div>
<div class="stats">
  <div class="stat s-ok"><div class="num">${captured}</div><div class="lbl">Captured</div></div>
  <div class="stat s-skip"><div class="num">${skipped.length}</div><div class="lbl">Skipped</div></div>
  <div class="stat s-fail"><div class="num">${failed}</div><div class="lbl">Failed</div></div>
  <div class="stat"><div class="num">${total}</div><div class="lbl">Total</div></div>
</div>
<div class="grid">${allCards}</div>
</body>
</html>`;
}

// ── Manual Playwright capture ─────────────────────────────────────────────────

let manualRunning = false;

/** Extract site name from a Logger line: "HH:MM:SS [Module] [site-name] message" */
function parseSiteName(line: string): string | null {
  // Matches both info lines: [ScreenshotFallback] [site]
  // and error lines:         [ScreenshotFallback] ERROR: [site]
  const m = line.match(/\[ScreenshotFallback\](?:\s+ERROR:)?\s+\[([^\]]+)\]/);
  return m ? m[1] : null;
}

function runManualCapture(shopIds: string[], headless = true) {
  if (manualRunning) {
    broadcast({ line: "[Manual] Already running — please wait." });
    return;
  }

  manualRunning = true;

  // Reset result cache so a page reload after a manual-only run shows only these sites
  resultCache.length = 0;
  manualCache.length = 0;

  const siteNames = shopIds; // pass full shopIds — spec builds site objects directly from GREP_SITES

  broadcast({ line: `[Manual] Starting Playwright for ${shopIds.length} site(s)…` });

  // Pass target sites via env var instead of --grep to avoid Windows cmd.exe
  // treating the "|" separator as a pipe operator when shell:true is used.
  const cmd = `npx playwright test tests/screenshot-fallback.spec.ts --project=Chrome${headless ? "" : " --headed"}`;
  const proc = cp.spawn(cmd, [], {
    env: { ...process.env, SKIP_API: "true", GREP_SITES: siteNames.join(",") },
    cwd: path.join(__dirname, ".."),
    shell: true,
  });

  const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

  const handleLine = (raw: string) => {
    const line = stripAnsi(raw).trim();
    if (!line) return;

    broadcast({ line: `[Manual] ${line}` });

    const site = parseSiteName(line);
    if (!site) return;

    // ── Parse success ──────────────────────────────────────────────────────────
    // Tier 2 success: add-to-cart worked
    if (/✔ (left|middle|right) — cart:/.test(line)) {
      const result: ManualResult = { shopId: site, success: true };
      if (!manualCache.find(r => r.shopId === result.shopId)) {
        manualCache.push(result);
        broadcast({ manualResult: result });
      }
      return;
    }

    // Tier 3 success: suggestions screenshot captured (add-to-cart failed but widget is live)
    if (/✔ \d+ suggestion\(s\) visible — capturing suggestions screenshot/.test(line)) {
      const result: ManualResult = { shopId: site, success: true };
      if (!manualCache.find(r => r.shopId === result.shopId)) {
        manualCache.push(result);
        broadcast({ manualResult: result });
      }
      return;
    }

    // ── Parse failure reasons ──────────────────────────────────────────────────
    const failPatterns: [RegExp, string][] = [
      [/Site check failed:\s*(.+)/,   "$1"],
      [/Capture failed:\s*(.+)/,      "$1"],  // enriched reason: JS errors + HTTP status
      [/Failed to open chat:\s*(.+)/, "Failed to open chat: $1"],
    ];

    for (const [re, template] of failPatterns) {
      const m = line.match(re);
      if (m) {
        const reason = template.startsWith("$1") ? m[1]?.trim() ?? template.replace("$1","") : template;
        const result: ManualResult = { shopId: site, success: false, reason };
        manualCache.push(result);
        broadcast({ manualResult: result });
        return;
      }
    }
  };

  proc.stdout.on("data", (chunk: Buffer) => chunk.toString().split(/\r?\n/).forEach(handleLine));
  proc.stderr.on("data", (chunk: Buffer) => chunk.toString().split(/\r?\n/).forEach(handleLine));

  proc.on("close", (code) => {
    manualRunning = false;

    // Fill in success for any site whose after.png now exists (not yet in cache)
    for (const id of shopIds) {
      if (!manualCache.find(r => r.shopId === id)) {
        const success = screenshotExists(id);
        const result: ManualResult = {
          shopId: id, success,
          reason: success ? undefined : "No result recorded — check Playwright log",
        };
        manualCache.push(result);
        broadcast({ manualResult: result });
      }
    }

    const ok = code === 0;
    broadcast({
      line:          ok ? "[Manual] ✔ All manual captures complete." : `[Manual] ✖ Finished with errors (exit ${code})`,
      manualDone:    true,
      manualSuccess: ok,
      reportReady:   "/report",
    });
  });
}

// ── HTTP server ───────────────────────────────────────────────────────────────

const server = http.createServer(async (req, res) => {
  const urlObj   = new URL(req.url ?? "/", `https://example.invalid`);
  const pathname = urlObj.pathname;

  res.setHeader("Access-Control-Allow-Origin", "*");

  // GET /  — UI
  if (req.method === "GET" && pathname === "/") {
    serveFile(path.join(PUBLIC, "index.html"), "text/html; charset=utf-8", res);
    return;
  }

  // GET /events  — SSE stream
  if (req.method === "GET" && pathname === "/events") {
    res.writeHead(200, {
      "Content-Type":  "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection":    "keep-alive",
    });
    res.write(`data: ${JSON.stringify({ connected: true })}\n\n`);
    clients.push(res);
    req.on("close", () => {
      const i = clients.indexOf(res);
      if (i >= 0) clients.splice(i, 1);
    });
    return;
  }

  // POST /run  — start job
  if (req.method === "POST" && pathname === "/run") {
    try {
      const body = await readBody(req) as { shopIds?: string[]; options?: ApiCheckOptions };
      const shopIds = body.shopIds ?? [];
      const opts    = body.options  ?? {} as ApiCheckOptions;

      if (!shopIds.length) { json(res, 400, { error: "No shop IDs provided" }); return; }

      json(res, 200, { ok: true, count: shopIds.length });
      runJob(shopIds, opts).catch(e =>
        broadcast({ line: `[Tool] Fatal: ${e}`, done: true, success: false }),
      );
    } catch (e: unknown) {
      json(res, 500, { error: String(e) });
    }
    return;
  }

  // GET /results  — cached results from last run
  if (req.method === "GET" && pathname === "/results") {
    json(res, 200, resultCache);
    return;
  }

  // GET /status
  if (req.method === "GET" && pathname === "/status") {
    json(res, 200, { running: jobRunning, count: resultCache.length });
    return;
  }

  // POST /reset  — force-clear stuck jobRunning state
  if (req.method === "POST" && pathname === "/reset") {
    jobRunning = false;
    resultCache.length = 0;
    broadcast({ line: "[Tool] State reset by client.", done: false });
    json(res, 200, { ok: true });
    return;
  }

  // GET /screenshot/:site  — serve Desktop/<today>/<site>/after.png
  if (req.method === "GET" && pathname.startsWith("/screenshot/")) {
    const site = decodeURIComponent(pathname.replace("/screenshot/", ""));
    const file = path.join(DESKTOP, TODAY, site, "after.png");
    if (fs.existsSync(file)) {
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(fs.readFileSync(file));
    } else {
      res.writeHead(404); res.end("Not found");
    }
    return;
  }

  // GET /report  — full HTML summary of the completed run
  if (req.method === "GET" && pathname === "/report") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(generateReport());
    return;
  }

  // POST /run-manual  — trigger Playwright manual capture for failed sites
  if (req.method === "POST" && pathname === "/run-manual") {
    try {
      const body    = await readBody(req) as { shopIds?: string[]; headless?: boolean };
      const shopIds = body.shopIds ?? [];
      const headless = body.headless ?? true;

      if (!shopIds.length) { json(res, 400, { error: "No shop IDs provided" }); return; }

      json(res, 200, { ok: true, count: shopIds.length });
      runManualCapture(shopIds, headless);
    } catch (e: unknown) {
      json(res, 500, { error: String(e) });
    }
    return;
  }

  res.writeHead(404); res.end("Not found");
});

server.listen(PORT, () => {
  const url = `https://example.invalid`;
  console.log(`\n  Screenshot Tool  →  ${url}\n`);
  // Skip auto-open when the Electron wrapper is managing the window
  if (!process.env.ELECTRON_RUN) {
    const open = process.platform === "win32" ? "start"
               : process.platform === "darwin" ? "open"
               : "xdg-open";
    cp.exec(`${open} ${url}`);
  }
});
