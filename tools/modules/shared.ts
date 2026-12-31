/**
 * tools/modules/shared.ts
 *
 * Shared utilities for hub-server modules:
 *   - BroadcastFn type (SSE broadcaster)
 *   - stripAnsi()  — remove ANSI escape codes from Playwright/Logger output
 *   - readBody()   — parse JSON POST body
 *   - serveFile()  — serve a static file with Content-Type
 *   - jsonRes()    — send a JSON response with status code
 *   - writeXlsx()  — the ONE workbook writer for hub exports (clamps Excel's cell limit)
 *
 * Imported by every hub module (tools/modules) and by hub-server.ts. No module state,
 * no portal access — pure helpers. Enforces OPERATING-RULES.md §6 "SheetJS throws on a cell
 * > 32,767 chars": every export must go through writeXlsx(), which clips with a visible
 * TRUNCATED marker instead of throwing.
 */

import * as http from "http";
import * as fs   from "fs";
import * as os   from "os";
import * as path from "path";
import * as XLSX from "xlsx";

const IS_DEMO = /^(1|on|true|yes)$/i.test(String(process.env.HUB_DEMO ?? "").trim());
/**
 * This PC's own data folder — screenshots, test runs, the skip list, logs. Never shared.
 *  · sample-data mode (HUB_DEMO=1): HUB_DEMO_DATA_DIR, else `%LOCALAPPDATA%\Merchant-Issue-Detection\demo`;
 *  · `HUB_LOCAL_DIR` set: that folder;
 *  · a shared folder in use (HUB_DATA_DIR): `%LOCALAPPDATA%\Merchant-Issue-Detection` (2026-12-17, ops: "it should
 *    not write anything on the repo data folder" — the team's data is on OneDrive, this PC's stays off the repo too);
 *  · otherwise (a hand-over copy with no shared folder): tools/data, as before.
 */
const SHARED_ON = !IS_DEMO && !!process.env.HUB_DATA_DIR;
const PC_DIR = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), ".local", "share"), "Merchant-Issue-Detection");
export const LOCAL_DATA_DIR: string = IS_DEMO ? (process.env.HUB_DEMO_DATA_DIR ? path.resolve(process.env.HUB_DEMO_DATA_DIR) : path.join(PC_DIR, "demo"))
  : process.env.HUB_LOCAL_DIR ? path.resolve(process.env.HUB_LOCAL_DIR)
  : SHARED_ON ? PC_DIR
  : path.join(__dirname, "..", "data");
/**
 * THE hub data folder that a TEAM shares (ledgers, snapshots, journals, Fix Queue state): `HUB_DATA_DIR` — e.g. a
 * OneDrive folder the operators sync (shared-store.ts) — else the local folder. Sample-data mode never uses
 * HUB_DATA_DIR (a sample run must never reach the team's folder). Read once at load: the environment decides it.
 */
export const DATA_DIR: string = !IS_DEMO && process.env.HUB_DATA_DIR ? path.resolve(process.env.HUB_DATA_DIR) : LOCAL_DATA_DIR;
/** True when the data folder is a shared one (HUB_DATA_DIR in effect). */
export const DATA_SHARED: boolean = DATA_DIR !== LOCAL_DATA_DIR;

/** Function signature for broadcasting namespaced SSE events to all connected clients. */
export type BroadcastFn = (ns: string, payload: object) => void;

/**
 * Strip ANSI escape codes from a string.
 * Covers colour codes (\x1B[…m), cursor movement, and other CSI sequences
 * emitted by Playwright reporters and the Logger helper.
 */
/**
 * Never keep a credential in text that is shown, logged or saved (2026-12-18: a Playwright timeout's "Call log:"
 * copied the MerchantPortal session cookie into the step-chain log on the SHARED OneDrive folder).
 * Redacts Cookie / Set-Cookie / Authorization header values and any App Service / bearer token. Idempotent.
 */
export function redactSecrets(s: string): string {
  return s
    .replace(/((?:set-)?cookie\s*:\s*)[^\n"\\]*/gi, "$1[redacted]")
    .replace(/(authorization\s*:\s*)[^\n"\\]*/gi, "$1[redacted]")
    .replace(/(AppServiceAuthSession|ARRAffinity\w*|\.AspNetCore\.\w+|_clck)=[^;\s"\\]+/gi, "$1=[redacted]")
    .replace(/(bearer\s+)[A-Za-z0-9._~+\/=-]{12,}/gi, "$1[redacted]");
}
/**
 * The text of a thrown error, safe to show and keep: ANSI stripped, Playwright's "Call log:" (request headers,
 * cookies) cut off, secrets redacted, one line.
 */
export function errorText(e: unknown): string {
  const raw = stripAnsi(String(e));   // "TypeError: …" keeps its name
  return redactSecrets(raw.split(/\s*Call log:/)[0]).replace(/\s+/g, " ").trim();
}

export function stripAnsi(s: string): string {
  return s
    // 1) CSI sequences, e.g. ESC "[31m" (red) or ESC "[2K" (clear line).
    .replace(/\x1B\[[0-9;]*[A-Za-z]/g, "")
    // 2) Remaining ESC-prefixed forms (charset / cursor / private sequences) the first pass misses.
    .replace(/\x1B[[\]()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><~]/g, "");
}

/**
 * Parse the JSON body of an incoming HTTP request.
 * Rejects on malformed JSON — including an EMPTY body (`JSON.parse("")` throws), so a
 * caller that accepts a body-less POST must catch and default. Resolves to `unknown`:
 * callers validate the shape themselves. No size limit is applied.
 */
export function readBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data",  c  => chunks.push(c as Buffer));
    req.on("end",   () => {
      try   { resolve(JSON.parse(Buffer.concat(chunks).toString())); }
      catch (e) { reject(e); }
    });
    req.on("error", reject);
  });
}

/**
 * Serve a file from disk, returning 404 if it does not exist.
 * Reads synchronously and whole (the files are small static pages). `fp` is trusted —
 * callers pass fixed paths, never a user-supplied one.
 */
export function serveFile(fp: string, ct: string, res: http.ServerResponse): void {
  try {
    // no-store: this is a localhost dev tool — always serve fresh HTML/JS so UI
    // edits show up on reload instead of the browser caching a stale page.
    res.writeHead(200, { "Content-Type": ct, "Cache-Control": "no-store, must-revalidate" });
    res.end(fs.readFileSync(fp));
  } catch {
    // NB: writeHead(200) ran before readFileSync threw, so on a missing file this second
    // writeHead may itself throw (headers already set); hub-server's wrapper then answers/ends.
    res.writeHead(404);
    res.end("Not found");
  }
}

/** Send a JSON response with the given HTTP status. Ends the response (call once per request). */
export function jsonRes(res: http.ServerResponse, status: number, body: object): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(redactSecrets(JSON.stringify(body)));   // a credential never leaves the hub (2026-12-18)
}

/**
 * Excel's hard per-cell text limit. SheetJS does not clip past it — it THROWS
 * ("Text length must not exceed 32767 characters"), and an unguarded export route took the
 * whole hub down with it (2026-09-11, MCP export over Processing · BA + MCP). The carrier is a
 * VERBATIM portal error — a storefront answering with an HTML page — which the workbook copies
 * uncut into ~20 columns on 13 sheets. Clipping here covers every one of them at once.
 */
export const EXCEL_CELL_MAX = 32767;

/**
 * Clip every over-limit string cell, in place. A clipped cell says so in its own text and
 * is logged with its sheet + address — shortened, never silently. Returns how many.
 */
export function clampWorkbookCells(wb: XLSX.WorkBook): number {
  let clipped = 0;
  for (const name of wb.SheetNames) {
    const ws = wb.Sheets[name];
    if (!ws) continue;
    for (const addr of Object.keys(ws)) {
      if (addr[0] === "!") continue;   // "!ref", "!cols", "!merges" … are sheet metadata, not cells
      // Only string cells can exceed the limit; numbers/dates/booleans are untouched.
      const cell = ws[addr] as XLSX.CellObject;
      if (typeof cell.v !== "string" || cell.v.length <= EXCEL_CELL_MAX) continue;
      const total = cell.v.length;
      const note  = ` …[TRUNCATED — ${total.toLocaleString("en-US")} chars; Excel caps a cell at 32,767]`;
      let keep = EXCEL_CELL_MAX - note.length;   // the marker must fit under the cap too
      const last = cell.v.charCodeAt(keep - 1);
      if (last >= 0xd800 && last <= 0xdbff) keep--;   // never split a surrogate pair
      cell.v = cell.v.slice(0, keep) + note;
      delete cell.w;                              // drop SheetJS's cached formatted text (still the long one)
      clipped++;
      console.warn(`  [xlsx] ${name}!${addr} truncated — ${total} chars exceeds Excel's cell limit`);
    }
  }
  return clipped;
}

/**
 * Write a workbook to an xlsx Buffer. Every hub export goes through here — never XLSX.write directly.
 *
 * `compression: true` is NOT SheetJS's default: without it every sheet is STORED, not deflated.
 * The 2026-09-11 Processing · BA + MCP export was 50 MB with zipped size == XML size on every
 * entry; the same Step Gaps sheet deflates 4.4× (its per-merchant onboarding block repeats on
 * each step row, which is exactly what DEFLATE removes).
 */
export function writeXlsx(wb: XLSX.WorkBook): Buffer {
  clampWorkbookCells(wb);   // mutates wb in place — the caller's workbook is clipped too
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx", compression: true }) as Buffer;
}

/**
 * Local-time ISO 8601 without milliseconds/offset: YYYY-MM-DDThh:mm:ss.
 * No "Z": `new Date(isoNow())` parses it back as LOCAL time. Its first 10 chars are the
 * local calendar day used to name every per-day file in the hub. (Moved here from the retired
 * case-log.ts, 2026-12-11.)
 */
export function isoNow(d: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}` +
         `T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
