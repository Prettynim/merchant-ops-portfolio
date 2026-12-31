/**
 * tools/watchdog.js
 *
 * Monitors the Merchant Issue Detection Tool Hub (tools/hub-server.ts).
 * - Auto-restarts on crash (up to MAX_RESTARTS within WINDOW_MS)
 * - Emits structured WATCHDOG:{json} lines for monitoring
 * - Backs off exponentially after repeated crashes
 *
 * Where it sits: `npm run hub:watch` runs this file; it spawns `npm run hub` (which runs
 * tools/hub-server.ts on localhost:3336) as a child and pipes its output through with a
 * timestamp. It owns no state on disk — everything is in the process.
 *
 * Restart policy: each exit of the child (ANY exit code, including 0) counts as a crash.
 * More than MAX_RESTARTS exits inside one WINDOW_MS window ⇒ the watchdog gives up and
 * exits 1, so a hub that dies on start-up does not spin forever. Delay before the Nth
 * restart = 2s · 2^(N-1), capped at 30s.
 *
 * WATCHDOG:{json} lines on stdout are machine-readable events (start · crash · hub_error ·
 * hub_stderr · give_up · spawn_error · stopped · heartbeat · watchdog_start) for whatever
 * monitors this process; the human-readable lines are interleaved with them.
 */

const cp   = require("child_process");
const path = require("path");

const ROOT          = path.join(__dirname, "..");
// Crash budget: more than 5 exits within 60s ⇒ give up (see the close handler).
const MAX_RESTARTS  = 5;
const WINDOW_MS     = 60_000;   // 1 minute
const BASE_DELAY_MS = 2_000;

// Mutable supervisor state: the current child, exits counted in the current window,
// when that window began, and whether a shutdown signal has been received (then no restart).
let proc         = null;
let restarts     = 0;
let windowStart  = Date.now();
let stopped      = false;

/** Write one machine-readable `WATCHDOG:{json}` event line to stdout. */
function emit(event) {
  process.stdout.write("WATCHDOG:" + JSON.stringify(event) + "\n");
}

/** Human-readable log line prefixed with HH:MM:SS (UTC — toISOString). */
function log(msg) {
  const ts = new Date().toISOString().slice(11, 19);
  process.stdout.write(`[${ts}] ${msg}\n`);
}

/**
 * Schedule a (re)launch of the hub.
 * @param attempt 0 = first start, launch now; N>0 = restart number N, wait
 *        min(2s·2^(N-1), 30s) first so a crash loop does not hammer the machine.
 */
function start(attempt = 0) {
  if (stopped) return;

  const delay = attempt === 0 ? 0 : Math.min(BASE_DELAY_MS * Math.pow(2, attempt - 1), 30_000);
  if (delay > 0) {
    log(`Waiting ${delay}ms before restart #${restarts}…`);
    setTimeout(() => launch(), delay);
  } else {
    launch();
  }
}

/**
 * Spawn `npm run hub` and wire its output and exit handlers.
 * `shell: true` is needed on Windows to resolve `npm` (npm.cmd). FORCE_COLOR=0 keeps
 * ANSI colour codes out of the logged lines.
 */
function launch() {
  if (stopped) return;

  emit({ event: "start", restarts, ts: Date.now() });
  log(`Starting hub (restart #${restarts})`);

  proc = cp.spawn("npm", ["run", "hub"], {
    cwd:         ROOT,
    shell:       true,
    windowsHide: true,
    env:         { ...process.env, FORCE_COLOR: "0" },
    stdio:       ["ignore", "pipe", "pipe"],
  });

  // stdout: echo each line; lines that LOOK like errors (keyword match, so a log line
  // that merely mentions "failed" also fires) are surfaced as hub_error events.
  proc.stdout.on("data", (buf) => {
    const lines = buf.toString().split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      log(`[hub] ${line}`);
      // Surface errors to monitor
      if (/error|exception|failed|crash/i.test(line)) {
        emit({ event: "hub_error", line, ts: Date.now() });
      }
    }
  });

  // stderr: every line is echoed and emitted — stderr is not filtered by keyword.
  proc.stderr.on("data", (buf) => {
    const lines = buf.toString().split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      log(`[hub:err] ${line}`);
      emit({ event: "hub_stderr", line, ts: Date.now() });
    }
  });

  // Child exited. If we are shutting down this is expected; otherwise treat as a crash.
  proc.on("close", (code) => {
    if (stopped) { emit({ event: "stopped", ts: Date.now() }); return; }

    emit({ event: "crash", code, restarts, ts: Date.now() });
    log(`Hub exited (code ${code})`);

    // Reset window counter if outside the window
    if (Date.now() - windowStart > WINDOW_MS) {
      restarts   = 0;
      windowStart = Date.now();
    }

    // Count this crash; past the budget, stop supervising so the error is fixed by hand.
    restarts++;
    if (restarts > MAX_RESTARTS) {
      emit({ event: "give_up", restarts, ts: Date.now() });
      log(`ERROR: Hub crashed ${restarts} times in ${WINDOW_MS / 1000}s — giving up. Fix the error and restart watchdog.`);
      process.exit(1);
    }

    start(restarts);
  });

  // Spawn itself failed (e.g. npm not on PATH). Only logged — no restart is scheduled
  // here; a "close" event may or may not follow depending on how the spawn failed.
  proc.on("error", (err) => {
    emit({ event: "spawn_error", message: err.message, ts: Date.now() });
    log(`Spawn error: ${err.message}`);
  });
}

// Graceful shutdown
// Note: on Windows with shell:true, SIGTERM reaches the shell, not necessarily the
// node grandchild — the hub can outlive the watchdog in that case.
process.on("SIGINT",  () => { stopped = true; proc?.kill("SIGTERM"); process.exit(0); });
process.on("SIGTERM", () => { stopped = true; proc?.kill("SIGTERM"); process.exit(0); });

// Health check ping every 30s
setInterval(() => {
  emit({ event: "heartbeat", uptime: process.uptime(), restarts, ts: Date.now() });
}, 30_000);

log("Watchdog started");
emit({ event: "watchdog_start", ts: Date.now() });
start(0);
