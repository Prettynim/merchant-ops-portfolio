/**
 * tools/modules/report.ts  (ns = "rp")
 *
 * Unified Report Viewer — routes under /report/*
 *
 *   GET /report/viewer                — serve report-viewer.html
 *   GET /report/runs                  — list manifests (newest first)
 *   GET /report/runs/:runId           — single manifest JSON
 *   GET /report/screenshot/:runId/:shopId — serve PNG from Desktop/<date>/<shopId>/after.png
 *   GET /report/html/:runId/:shopId   — raw HTML fragment (safe for <pre> / srcdoc)
 *   GET /report/pw/*                  — proxy playwright-report/ assets
 *   GET /report/full/:runId           — merged single-page HTML report
 *
 * What it is for: browsing the results of Screenshot runs (📸 Screenshot / CSV bulk run,
 * 🧰 Testing Tools). Each run writes tools/data/runs/<runId>/manifest.json (+ html-fragments/)
 * — the writer is screenshot.ts / csv-runner.ts; this module only READS them. Screenshots
 * themselves live outside the repo at ~/Desktop/<YYYY-MM-DD>/<shopId>/after.png, the folder
 * the manual-fallback spec writes to; the date is taken from the first 10 chars of the runId.
 *
 * Where it sits: hub-server.ts calls createReportModule(...).handleRoute for every request;
 * returning false means "not mine". No SSE events (the "rp" namespace is never broadcast).
 * The front end is tools/public/report-viewer.html.
 *
 * Security notes: IDs are checked by safeId() before they touch the filesystem. Captured
 * HTML is untrusted storefront markup, so it is either served with a no-script CSP (/html)
 * or pattern-stripped of scripts/handlers before inlining (/full).
 *
 * Reading order: Manifest types → buildFullReport → createReportModule.handleRoute.
 */

import * as http from "http";
import * as fs   from "fs";
import * as path from "path";
import * as os   from "os";
import { BroadcastFn, serveFile, jsonRes, LOCAL_DATA_DIR } from "./shared";

// Run manifests (tools/data/runs/), repo root (for playwright-report/), static pages, and the
// user's Desktop where screenshots are saved.
const RUNS_DIR  = path.join(LOCAL_DATA_DIR, "runs");
const ROOT      = path.join(__dirname, "..", "..");
const PUBLIC    = path.join(__dirname, "..", "public");
const DESKTOP   = path.join(os.homedir(), "Desktop");

// ── Manifest types ────────────────────────────────────────────────────────────

/** Why a site ended where it did: a class (passed · site-issue · test-issue · skipped · unknown) + raw signals. */
interface TriageResult {
  classification: string;
  signals:        string[];
}

/**
 * One site in a run. `outcome` is the final verdict (passed_api · passed_manual · failed ·
 * skipped · pending); apiOutcome/manualOutcome record each phase separately — the manual
 * Playwright fallback only runs when the API capture failed.
 */
export interface ManifestSite {
  shopId:         string;
  outcome:        string;
  apiOutcome:     string;
  manualOutcome?: string;
  apiReason?:     string;
  manualReason?:  string;
  apiDurationMs?: number;
  apiHtmlUrl?:    string;
  startedAt:      string;
  completedAt?:   string;
  screenshotPath: string;
  apiHtmlPath?:   string;
  triage:         TriageResult;
}

/** A whole run, as written to tools/data/runs/<runId>/manifest.json. runId starts with YYYY-MM-DD. */
export interface Manifest {
  runId:       string;
  date:        string;
  completedAt: string;
  summary: {
    total:        number;
    passedApi:    number;
    passedManual: number;
    failed:       number;
    skipped:      number;
  };
  sites: ManifestSite[];
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Reject IDs containing path-traversal characters. */
function safeId(id: string): boolean {
  return id.length > 0 && !id.includes("/") && !id.includes("\\") && !id.includes("..");
}

/** Parse one manifest; null when missing or unparseable (callers answer 404). */
function readManifest(runId: string): Manifest | null {
  try {
    const p = path.join(RUNS_DIR, runId, "manifest.json");
    return JSON.parse(fs.readFileSync(p, "utf8")) as Manifest;
  } catch { return null; }
}

/**
 * Every run folder that has a manifest.json, newest first (runIds sort chronologically
 * because they start with an ISO date). Caveat: one unparseable manifest makes
 * readManifest return null, `m.date` throws, and the catch returns [] — the WHOLE list
 * reads empty, not just that run.
 */
function listRuns(): Array<{ runId: string; date: string; completedAt: string; summary: Manifest["summary"] }> {
  try {
    if (!fs.existsSync(RUNS_DIR)) return [];
    return fs.readdirSync(RUNS_DIR)
      .filter(d => {
        const mp = path.join(RUNS_DIR, d, "manifest.json");
        return fs.existsSync(mp);
      })
      .sort((a, b) => b.localeCompare(a))   // newest first
      .map(runId => {
        const m = readManifest(runId)!;
        return { runId, date: m.date, completedAt: m.completedAt, summary: m.summary };
      });
  } catch { return []; }
}

/**
 * Strip script tags and inline event handlers from HTML (server-side, no DOM).
 * Regex-based, so best-effort: removes <script>…</script>, quoted on*="…" / on*='…'
 * handlers and <meta http-equiv> (blocks refresh redirects). Unquoted handlers
 * (onload=x) and javascript: URLs are NOT removed — do not treat this as a sanitizer.
 */
function stripScripts(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, "<!-- script removed -->")
    .replace(/\s+on\w+="[^"]*"/gi, "")
    .replace(/\s+on\w+='[^']*'/gi, "")
    .replace(/<meta[^>]+http-equiv[^>]*>/gi, "");
}

/** Outcome → glyph for the TOC and section headers; unknown outcome → "?". */
function statusIcon(outcome: string): string {
  const map: Record<string, string> = {
    passed_api:    "✔",
    passed_manual: "✔",
    failed:        "✖",
    skipped:       "⏭",
    pending:       "⏳",
  };
  return map[outcome] ?? "?";
}

/** Outcome → CSS class suffix (pass · fail · skip · pending); anything unrecognised reads pending. */
function statusClass(outcome: string): string {
  if (outcome === "passed_api" || outcome === "passed_manual") return "pass";
  if (outcome === "failed") return "fail";
  if (outcome === "skipped") return "skip";
  return "pending";
}

// ── Full merged HTML report ───────────────────────────────────────────────────

/**
 * Render one run as a single self-contained HTML page: a header with counts and a search
 * box, a table of contents, then one section per site (screenshot · API/manual step log ·
 * the captured API HTML, script-stripped). Everything from the manifest is HTML-escaped
 * except the fragment itself, which is inlined after stripScripts().
 * The client-side search (inside the returned template) highlights matches with <mark>.
 */
function buildFullReport(runId: string, manifest: Manifest): string {
  const esc = (s: string) => String(s ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");

  // Table of contents: one chip per site, coloured by outcome, linking to its section.
  const toc = manifest.sites.map(s =>
    `<li class="toc-${statusClass(s.outcome)}">
       <a href="#site-${esc(s.shopId)}">${statusIcon(s.outcome)} ${esc(s.shopId)}</a>
       <span class="toc-badge">${esc(s.triage.classification)}</span>
     </li>`
  ).join("");

  const sections = manifest.sites.map(s => {
    const imgSrc = `/report/screenshot/${encodeURIComponent(runId)}/${encodeURIComponent(s.shopId)}`;
    const hasImg  = fs.existsSync(s.screenshotPath);

    // Inline the API's HTML capture when it exists on disk; otherwise a "not captured" note.
    let htmlSection = `<p class="no-data">HTML fragment not captured for this run.</p>`;
    if (s.apiHtmlPath && fs.existsSync(s.apiHtmlPath)) {
      try {
        const raw   = fs.readFileSync(s.apiHtmlPath, "utf8");
        const clean = stripScripts(raw);
        htmlSection = `<div class="html-fragment">${clean}</div>`;
      } catch { /* leave default */ }
    }

    // Step log: API row always when apiOutcome is set; manual row only if the fallback ran.
    const stepRows = [
      s.apiOutcome   ? `<tr><td>API capture</td><td class="st-${esc(s.apiOutcome)}">${esc(s.apiOutcome)}</td><td>${s.apiDurationMs ? (s.apiDurationMs/1000).toFixed(1)+"s" : "—"}</td><td>${esc(s.apiReason ?? "")}</td></tr>` : "",
      s.manualOutcome ? `<tr><td>Manual fallback</td><td class="st-${esc(s.manualOutcome)}">${esc(s.manualOutcome)}</td><td>—</td><td>${esc(s.manualReason ?? "")}</td></tr>` : "",
    ].filter(Boolean).join("");

    const triageClass = s.triage.classification;
    const signals     = s.triage.signals.join(", ") || "—";

    return `
<section id="site-${esc(s.shopId)}" class="site-section sc-${statusClass(s.outcome)}">
  <div class="site-header">
    <span class="site-status-icon">${statusIcon(s.outcome)}</span>
    <h2>${esc(s.shopId)}</h2>
    <span class="triage-badge tc-${esc(triageClass)}">${esc(triageClass)}</span>
    <span class="signals">${esc(signals)}</span>
    <a class="back-top" href="#toc">↑ top</a>
  </div>

  <div class="site-body">
    <div class="col-screenshot">
      ${hasImg
        ? `<a href="${imgSrc}" target="_blank"><img src="${imgSrc}" loading="lazy" alt="${esc(s.shopId)}"/></a>`
        : `<div class="no-img">No screenshot</div>`}
    </div>

    <div class="col-detail">
      <details open class="detail-block">
        <summary>Step Log</summary>
        <table class="step-table">
          <thead><tr><th>Phase</th><th>Status</th><th>Duration</th><th>Reason</th></tr></thead>
          <tbody>${stepRows || "<tr><td colspan='4'>No data</td></tr>"}</tbody>
        </table>
      </details>

      <details class="detail-block">
        <summary>API HTML Output</summary>
        ${htmlSection}
      </details>
    </div>
  </div>
</section>`;
  }).join("\n");

  // Page shell (styles + header + TOC + sections + search script) — one template literal.
  const { summary } = manifest;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8"/>
  <meta name="viewport" content="width=device-width,initial-scale=1"/>
  <title>Full Report — ${esc(runId)}</title>
  <style>
    *{box-sizing:border-box;margin:0;padding:0}
    :root{--bg:#0d1117;--surface:#161b22;--border:#30363d;--text:#e6edf3;--muted:#8b949e;
          --green:#3fb950;--red:#f85149;--accent:#2f81f7;--yellow:#d29922;--cyan:#79c0ff}
    body{font-family:-apple-system,sans-serif;background:var(--bg);color:var(--text);padding:0}
    a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}

    /* Header */
    .rp-header{background:var(--surface);border-bottom:1px solid var(--border);
      padding:14px 24px;display:flex;align-items:center;gap:12px;position:sticky;top:0;z-index:100}
    .rp-header h1{font-size:15px;font-weight:700}
    .rp-header .sub{font-size:11px;color:var(--muted)}
    .rp-header .stats{margin-left:auto;display:flex;gap:10px;font-size:11px}
    .stat-ok{color:var(--green)}.stat-fail{color:var(--red)}.stat-skip{color:var(--cyan)}
    .search-wrap{margin-left:16px}
    #search{background:#1c2128;border:1px solid var(--border);border-radius:5px;
      color:var(--text);font-size:12px;padding:4px 9px;outline:none;width:200px}
    #search:focus{border-color:var(--accent)}

    /* TOC */
    #toc{background:var(--surface);border-bottom:1px solid var(--border);padding:16px 24px}
    #toc h2{font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:1px;
      color:var(--muted);margin-bottom:10px}
    #toc ul{display:flex;flex-wrap:wrap;gap:5px;list-style:none}
    #toc li a{font-size:11px;background:#1c2128;border:1px solid var(--border);
      border-radius:4px;padding:2px 7px;display:inline-flex;align-items:center;gap:4px}
    .toc-pass a{border-color:rgba(63,185,80,.3);color:var(--green)}
    .toc-fail a{border-color:rgba(248,81,73,.3);color:var(--red)}
    .toc-skip a{border-color:rgba(121,192,255,.2);color:var(--cyan)}
    .toc-badge{font-size:9px;color:var(--muted);margin-left:3px}

    /* Sections */
    .site-section{border-bottom:1px solid var(--border);padding:20px 24px}
    .sc-fail{border-left:3px solid var(--red)}
    .sc-pass{border-left:3px solid var(--green)}
    .sc-skip{border-left:3px solid var(--muted)}
    .sc-pending{border-left:3px solid var(--yellow)}

    .site-header{display:flex;align-items:center;gap:10px;margin-bottom:14px;flex-wrap:wrap}
    .site-status-icon{font-size:14px}
    .site-header h2{font-size:14px;font-weight:700}
    .triage-badge{font-size:9px;font-weight:700;text-transform:uppercase;padding:2px 6px;border-radius:3px}
    .tc-passed{background:rgba(63,185,80,.15);color:var(--green);border:1px solid rgba(63,185,80,.3)}
    .tc-site-issue{background:rgba(248,81,73,.12);color:var(--red);border:1px solid rgba(248,81,73,.25)}
    .tc-test-issue{background:rgba(210,153,34,.12);color:var(--yellow);border:1px solid rgba(210,153,34,.25)}
    .tc-skipped{background:rgba(121,192,255,.1);color:var(--cyan);border:1px solid rgba(121,192,255,.2)}
    .tc-unknown{background:#1c2128;color:var(--muted);border:1px solid var(--border)}
    .signals{font-size:10px;color:var(--muted)}
    .back-top{font-size:10px;margin-left:auto;color:var(--muted)}

    .site-body{display:grid;grid-template-columns:240px 1fr;gap:16px;align-items:start}
    @media(max-width:800px){.site-body{grid-template-columns:1fr}}

    .col-screenshot img{width:100%;border-radius:6px;border:1px solid var(--border);display:block}
    .no-img{height:140px;background:#1c2128;border:1px solid var(--border);border-radius:6px;
      display:flex;align-items:center;justify-content:center;color:var(--muted);font-size:12px}

    /* Step table */
    .detail-block{margin-bottom:10px}
    .detail-block summary{font-size:11px;font-weight:700;text-transform:uppercase;
      letter-spacing:.6px;color:var(--muted);cursor:pointer;padding:6px 0;user-select:none}
    .step-table{width:100%;border-collapse:collapse;font-size:11px;margin-top:6px}
    .step-table th{font-size:9px;text-transform:uppercase;letter-spacing:.6px;color:var(--muted);
      text-align:left;padding:4px 8px;border-bottom:1px solid var(--border)}
    .step-table td{padding:4px 8px;border-bottom:1px solid rgba(48,54,61,.5);vertical-align:top}
    .st-success{color:var(--green)}.st-failed{color:var(--red)}.st-skipped{color:var(--cyan)}

    /* HTML fragment */
    .html-fragment{font-size:11px;line-height:1.5;overflow:auto;max-height:400px;
      border:1px solid var(--border);border-radius:5px;padding:10px;background:#1c2128;margin-top:6px}
    .no-data{font-size:11px;color:var(--muted);margin-top:6px}

    /* Search highlight */
    mark{background:rgba(210,153,34,.4);color:inherit;border-radius:2px}
  </style>
</head>
<body>
  <header class="rp-header">
    <h1>Full Report</h1>
    <span class="sub">${esc(runId)} · ${summary.total} sites</span>
    <div class="stats">
      <span class="stat-ok">✔ ${summary.passedApi + summary.passedManual} passed</span>
      <span class="stat-fail">✖ ${summary.failed} failed</span>
      <span class="stat-skip">⏭ ${summary.skipped} skipped</span>
    </div>
    <div class="search-wrap">
      <input id="search" type="text" placeholder="Search… (Ctrl+F also works)"/>
    </div>
  </header>

  <nav id="toc">
    <h2>Table of Contents</h2>
    <ul>${toc}</ul>
  </nav>

  <main id="main">${sections}</main>

  <script>
    (function(){
      const search = document.getElementById('search');
      let debounce;
      search.addEventListener('input', () => {
        clearTimeout(debounce);
        debounce = setTimeout(() => highlight(search.value.trim()), 200);
      });

      function highlight(term) {
        // Remove existing marks
        document.querySelectorAll('mark').forEach(m => {
          m.replaceWith(document.createTextNode(m.textContent));
        });
        if (!term) return;
        const re = new RegExp(term.replace(/[.*+?^{}()[\]\\\\$|]/g, '\\\\$&'), 'gi');
        walk(document.getElementById('main'), re);
      }

      function walk(node, re) {
        if (node.nodeType === 3) {
          const val = node.nodeValue;
          if (!re.test(val)) return;
          re.lastIndex = 0;
          const frag = document.createDocumentFragment();
          let last = 0, m;
          while ((m = re.exec(val)) !== null) {
            frag.appendChild(document.createTextNode(val.slice(last, m.index)));
            const mk = document.createElement('mark');
            mk.textContent = m[0];
            frag.appendChild(mk);
            last = m.index + m[0].length;
          }
          frag.appendChild(document.createTextNode(val.slice(last)));
          node.parentNode.replaceChild(frag, node);
        } else if (node.nodeType === 1 && !['SCRIPT','STYLE','MARK'].includes(node.tagName)) {
          [...node.childNodes].forEach(c => walk(c, re));
        }
      }
    })();
  </script>
</body>
</html>`;
}

// ── Route handler ─────────────────────────────────────────────────────────────

/**
 * Build the /report/* route handler. `_broadcast` is unused (no live events) but kept so
 * every module has the same factory signature in hub-server.ts.
 * @returns { handleRoute } — resolves true when the request was handled here.
 */
export function createReportModule(_broadcast: BroadcastFn) {

  async function handleRoute(
    method:   string,
    pathname: string,
    _req:     http.IncomingMessage,
    res:      http.ServerResponse,
  ): Promise<boolean> {

    if (!pathname.startsWith("/report/")) return false;
    const sub = pathname.slice("/report/".length);

    // ── Viewer SPA ─────────────────────────────────────────────────────────────
    if (method === "GET" && (sub === "viewer" || sub === "viewer/")) {
      serveFile(path.join(PUBLIC, "report-viewer.html"), "text/html; charset=utf-8", res);
      return true;
    }

    // ── Run list ───────────────────────────────────────────────────────────────
    if (method === "GET" && sub === "runs") {
      jsonRes(res, 200, listRuns() as unknown as object);
      return true;
    }

    // ── Single manifest ────────────────────────────────────────────────────────
    const manifestMatch = sub.match(/^runs\/([^/]+)$/);
    if (method === "GET" && manifestMatch) {
      const runId = manifestMatch[1];
      if (!safeId(runId)) { res.writeHead(400); res.end("Invalid ID"); return true; }
      const m = readManifest(runId);
      if (!m) { res.writeHead(404); res.end("Not found"); return true; }
      jsonRes(res, 200, m as unknown as object);
      return true;
    }

    // ── Screenshot ─────────────────────────────────────────────────────────────
    const ssMatch = sub.match(/^screenshot\/([^/]+)\/(.+)$/);
    if (method === "GET" && ssMatch) {
      const [, runId, rawShopId] = ssMatch;
      // shopId is decoded BEFORE the traversal check, so "%2F.." cannot sneak past safeId.
      const shopId = decodeURIComponent(rawShopId);
      if (!safeId(runId) || !safeId(shopId)) { res.writeHead(400); res.end("Invalid ID"); return true; }
      const date = runId.slice(0, 10);                             // "2026-04-16"
      const file = path.join(DESKTOP, date, shopId, "after.png");
      if (fs.existsSync(file)) {
        res.writeHead(200, { "Content-Type": "image/png" });
        res.end(fs.readFileSync(file));
      } else {
        res.writeHead(404); res.end("Screenshot not found");
      }
      return true;
    }

    // ── HTML fragment (raw) ────────────────────────────────────────────────────
    const htmlMatch = sub.match(/^html\/([^/]+)\/(.+)$/);
    if (method === "GET" && htmlMatch) {
      const [, runId, rawShopId] = htmlMatch;
      const shopId = decodeURIComponent(rawShopId);
      if (!safeId(runId) || !safeId(shopId)) { res.writeHead(400); res.end("Invalid ID"); return true; }
      const file = path.join(RUNS_DIR, runId, "html-fragments", `${shopId}.html`);
      if (fs.existsSync(file)) {
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "X-Content-Type-Options": "nosniff",
          // Storefront HTML is untrusted: the browser is told never to run its scripts.
          "Content-Security-Policy": "script-src 'none'; object-src 'none'",
        });
        res.end(fs.readFileSync(file));
      } else {
        res.writeHead(404); res.end("Fragment not found");
      }
      return true;
    }

    // ── Playwright report proxy ────────────────────────────────────────────────
    if (method === "GET" && sub.startsWith("pw/")) {
      // Serves files from <repo>/playwright-report/. Note: relPath is NOT passed through
      // safeId (it legitimately contains "/"), and Playwright's html reporter in this repo
      // writes to reports/html/, so this proxy may point at a folder that no longer exists.
      const relPath = sub.slice("pw/".length) || "index.html";
      const file    = path.join(ROOT, "playwright-report", relPath);
      if (fs.existsSync(file)) {
        const ext = path.extname(file).toLowerCase();
        const ct  = ext === ".html" ? "text/html; charset=utf-8"
                  : ext === ".js"   ? "application/javascript"
                  : ext === ".css"  ? "text/css"
                  : ext === ".png"  ? "image/png"
                  : ext === ".svg"  ? "image/svg+xml"
                  : "application/octet-stream";
        // Allow the viewer to embed the Playwright report in an iframe.
        res.removeHeader("X-Frame-Options");
        res.writeHead(200, { "Content-Type": ct });
        res.end(fs.readFileSync(file));
      } else {
        res.writeHead(404); res.end("Not found");
      }
      return true;
    }

    // ── Full merged one-page report ────────────────────────────────────────────
    const fullMatch = sub.match(/^full\/([^/]+)$/);
    if (method === "GET" && fullMatch) {
      const runId = fullMatch[1];
      if (!safeId(runId)) { res.writeHead(400); res.end("Invalid ID"); return true; }
      const m = readManifest(runId);
      if (!m) { res.writeHead(404); res.end("Run not found"); return true; }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(buildFullReport(runId, m));
      return true;
    }

    return false;
  }

  return { handleRoute };
}
