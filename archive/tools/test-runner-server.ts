/**
 * tools/test-runner-server.ts
 *
 * Test Runner GUI — local HTTP server for running shopping-agent.spec.ts
 * with configurable sites and TC toggles.
 *
 * Run:  npm run test:ui
 * UI:   https://example.invalid
 */
import * as http  from "http";
import * as fs    from "fs";
import * as path  from "path";
import * as cp    from "child_process";

const PORT      = 3334;
const PUBLIC    = path.join(__dirname, "public");
const SITES_JSON = path.join(__dirname, "..", "test-data", "sites.json");

// ── Types ──────────────────────────────────────────────────────────────────────

export interface Site {
  name: string;
  url:  string;
}

// ── SSE ────────────────────────────────────────────────────────────────────────

type SSEClient = http.ServerResponse;
const clients: SSEClient[] = [];
let   runningProc: cp.ChildProcess | null = null;

function broadcast(payload: object) {
  const msg = `data: ${JSON.stringify(payload)}\n\n`;
  for (const c of [...clients]) {
    try { c.write(msg); } catch { /* disconnected */ }
  }
}

// ── HTTP helpers ───────────────────────────────────────────────────────────────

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

// ── Sites helpers ──────────────────────────────────────────────────────────────

function readSites(): Site[] {
  try {
    const raw = fs.readFileSync(SITES_JSON, "utf8");
    return JSON.parse(raw) as Site[];
  } catch {
    return [];
  }
}

function writeSites(sites: Site[]) {
  fs.writeFileSync(SITES_JSON, JSON.stringify(sites, null, 2));
}

// ── Test runner ────────────────────────────────────────────────────────────────

interface RunOptions {
  tcs:     string[];       // ["TC1","TC2","TC3","TC4","TC5","TC6"]
  project: string;         // "Chrome" | "Firefox" | "Mobile Chrome"
  headed:  boolean;
  suite:   string;         // "shopping" | "sanity"
}

function escapeRegex(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function runTests(opts: RunOptions) {
  if (runningProc) {
    broadcast({ line: "[Runner] A job is already running. Stop it first.", type: "warn" });
    return;
  }

  const tcPattern = opts.tcs.map(tc => `${tc}:`).join("|");

  const specFile = opts.suite === "sanity"
    ? "tests/sanity.spec.ts"
    : "tests/shopping-agent.spec.ts";

  const args = [
    "playwright", "test", specFile,
    "--reporter=./tools/gui-reporter.js",
  ];

  if (opts.project) args.push(`--project=${opts.project}`);
  if (opts.headed)  args.push("--headed");
  if (tcPattern)    args.push(`--grep="${tcPattern}"`);

  broadcast({ line: `[Runner] npx ${args.join(" ")}`, type: "tool" });
  broadcast({ started: true });

  const proc = cp.spawn("npx", args, {
    cwd:   path.join(__dirname, ".."),
    shell: true,
    env:   { ...process.env },
  });

  runningProc = proc;

  function stripAnsi(s: string): string {
    return s.replace(/\x1B\[[0-9;]*[A-Za-z]/g, "").replace(/\x1B[[\]()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><~]/g, "");
  }

  // Track last active site/tc for step attribution
  let lastSite = "";
  let lastTc   = "";

  function emit(data: Buffer, type: "stdout" | "stderr") {
    const lines = data.toString().split(/\r?\n/);
    for (const raw of lines) {
      const line = stripAnsi(raw).trim();
      if (!line) continue;

      // Structured event from gui-reporter.js
      if (line.startsWith("PW_EVENT:")) {
        try {
          const ev = JSON.parse(line.slice(9));
          if (ev.site) { lastSite = ev.site; lastTc = ev.tc; }
          broadcast({ testEvent: ev });
        } catch { /* malformed — ignore */ }
        continue;
      }

      // Parse step lines emitted by tests/helpers.ts step()
      // "  ▶ Navigate to site"
      // "  ✔ Navigate to site  (1.2s)"
      // "  ✖ Navigate to site  (1.2s): Error..."
      if (lastSite) {
        const stepPass = line.match(/^✔\s+(.+?)\s{2,}\(?([\d.]+s)\)?/);
        const stepFail = line.match(/^✖\s+(.+?)\s{2,}\(?([\d.]+s)\)?(?::\s*(.+))?/);
        const stepRun  = line.match(/^▶\s+(.+)/);
        if (stepPass) {
          broadcast({ testEvent: { kind: "step-pass", site: lastSite, tc: lastTc, step: stepPass[1].trim(), duration: stepPass[2] } });
        } else if (stepFail) {
          broadcast({ testEvent: { kind: "step-fail", site: lastSite, tc: lastTc, step: stepFail[1].trim(), duration: stepFail[2], error: stepFail[3] ?? "" } });
        } else if (stepRun) {
          broadcast({ testEvent: { kind: "step-start", site: lastSite, tc: lastTc, step: stepRun[1].trim() } });
        }
      }

      broadcast({ line, type });
    }
  }

  proc.stdout?.on("data", d => emit(d, "stdout"));
  proc.stderr?.on("data", d => emit(d, "stderr"));

  proc.on("close", code => {
    runningProc = null;
    const success = code === 0;
    broadcast({
      done:    true,
      success,
      code,
      line: success
        ? `[Runner] ✔  All tests passed (exit ${code})`
        : `[Runner] ✖  Tests finished with failures (exit ${code})`,
      type: success ? "pass" : "fail",
    });
  });

  proc.on("error", e => {
    runningProc = null;
    broadcast({ done: true, success: false, line: `[Runner] Process error: ${e.message}`, type: "fail" });
  });
}

// ── HTTP server ────────────────────────────────────────────────────────────────

const server = http.createServer(async (req, res) => {
  const urlObj   = new URL(req.url ?? "/", `https://example.invalid`);
  const pathname = urlObj.pathname;

  res.setHeader("Access-Control-Allow-Origin", "*");

  // GET /  — UI
  if (req.method === "GET" && pathname === "/") {
    serveFile(path.join(PUBLIC, "test-runner.html"), "text/html; charset=utf-8", res);
    return;
  }

  // GET /events  — SSE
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

  // GET /sites  — read sites.json
  if (req.method === "GET" && pathname === "/sites") {
    json(res, 200, readSites());
    return;
  }

  // POST /sites  — save sites.json
  if (req.method === "POST" && pathname === "/sites") {
    try {
      const sites = await readBody(req) as Site[];
      writeSites(sites);
      json(res, 200, { ok: true, count: sites.length });
    } catch (e) {
      json(res, 400, { error: String(e) });
    }
    return;
  }

  // POST /run  — start tests
  if (req.method === "POST" && pathname === "/run") {
    try {
      const body = await readBody(req) as RunOptions;
      json(res, 200, { ok: true });
      runTests(body).catch(e => broadcast({ line: `[Runner] Fatal: ${e}`, type: "fail", done: true, success: false }));
    } catch (e) {
      json(res, 400, { error: String(e) });
    }
    return;
  }

  // POST /stop  — kill running process
  if (req.method === "POST" && pathname === "/stop") {
    if (runningProc) {
      runningProc.kill("SIGTERM");
      runningProc = null;
      broadcast({ line: "[Runner] Job stopped by user.", type: "warn", done: true, success: false });
      json(res, 200, { ok: true });
    } else {
      json(res, 200, { ok: false, message: "No job running" });
    }
    return;
  }

  // GET /status
  if (req.method === "GET" && pathname === "/status") {
    json(res, 200, { running: runningProc !== null });
    return;
  }

  res.writeHead(404); res.end("Not found");
});

server.listen(PORT, () => {
  const url = `https://example.invalid`;
  console.log(`\n  Test Runner UI  →  ${url}\n`);
  const open = process.platform === "win32" ? "start"
             : process.platform === "darwin" ? "open"
             : "xdg-open";
  cp.exec(`${open} ${url}`);
});
