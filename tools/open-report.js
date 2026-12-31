#!/usr/bin/env node
/**
 * tools/open-report.js
 * Starts `playwright show-report` on an available port and opens the browser.
 *
 * Where it sits: `npm run report` runs this. playwright.config.ts sets the html reporter to
 * `open: "never"`, so this script (and table-reporter.ts) is what opens the report.
 * Reads reports/html/ (written by Playwright's html reporter); writes nothing.
 *
 * How it finds the URL: Playwright picks its own port and prints "Serving HTML report at
 * https://example.invalid Press Ctrl+C to quit." — we scan BOTH stdout and stderr for the
 * first http(s) URL, strip sentence punctuation, and open it. If a previous report server
 * still holds the port, Playwright fails with EADDRINUSE; we then open that existing
 * server's port instead. The process stays alive as long as the report server does.
 */

const cp   = require("child_process");
const path = require("path");

const REPORT_DIR = path.join(__dirname, "..", "reports", "html");

/**
 * Open a URL in the default browser, per OS.
 * Windows: `cmd /c start "" <url>` — the empty "" is the window title argument `start`
 * requires when the first quoted arg would otherwise be taken as the title.
 */
function openUrl(url) {
  if (process.platform === "win32") {
    cp.spawn("cmd", ["/c", "start", "", url], { windowsHide: true });
  } else if (process.platform === "darwin") {
    cp.exec(`open "${url}"`);
  } else {
    cp.exec(`xdg-open "${url}"`);
  }
}

// Run the report server through the shell so `npx` resolves on Windows; pipe its output
// so we can read the URL out of it.
const proc = cp.spawn(
  `npx playwright show-report "${REPORT_DIR}"`,
  [],
  { shell: true, stdio: ["ignore", "pipe", "pipe"], windowsHide: true }
);

// Open the browser at most once, even though the URL may be printed more than once.
let opened = false;
/**
 * Echo a chunk to our own stdout/stderr and, the first time a URL appears, open it.
 * @param chunk raw Buffer from the child stream
 * @param out   the stream to echo to (keeps stdout/stderr separate)
 */
function scanForUrl(chunk, out) {
  const line = chunk.toString();
  try { out.write(line); } catch {}
  if (!opened) {
    const m = line.match(/https?:\/\/[^\s]+/);
    if (m) {
      opened = true;
      // Strip trailing punctuation that sentence context can append (e.g. "...9400. Press")
      openUrl(m[0].replace(/[.,;:!]+$/, ""));
    }
  }
}

proc.stdout.on("data", (chunk) => scanForUrl(chunk, process.stdout));
proc.stderr.on("data", (chunk) => {
  const text = chunk.toString();
  // Port already in use — a prior show-report server is still running.
  // Extract the port and open the browser against the existing server.
  if (!opened) {
    const m = text.match(/EADDRINUSE.*:(\d+)/);
    if (m) {
      opened = true;
      openUrl(`https://example.invalid]}`);
      return;
    }
  }
  scanForUrl(chunk, process.stderr);
});
// Spawn failure ⇒ exit 1; otherwise mirror the server's exit code.
proc.on("error", (e) => { console.error("Failed to start report server:", e.message); process.exit(1); });
proc.on("close",  (code) => process.exit(code ?? 0));
