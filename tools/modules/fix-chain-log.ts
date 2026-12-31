/**
 * tools/modules/fix-chain-log.ts — 2026-12-16 (ops): "keep a log of what the tool did".
 *
 * One line per thing a step chain did for a merchant, kept on disk so it outlives a hub restart and the day:
 * the approval (with its step list), each step sent or not sent (with the portal's answer), each wait and stop,
 * the end of the chain, and the Waitlisted move (sent, or why not). Read back on the hub, per merchant or all.
 *
 * Append-only JSON lines in `tools/data/fix-queue/chain-log.jsonl` (one file per operator when several share the
 * folder). A line that cannot be parsed is skipped on read and counted — the rest of the record still shows.
 */
import * as fs from "fs";
import * as path from "path";
import { FQ_STATE_DIR } from "./fix-history";
import { OPERATOR } from "./shared-store";
import { redactSecrets } from "./shared";

export type ChainLogKind = "approved" | "sent" | "completed" | "failed" | "not_sent" | "wait" | "stopped" | "done" | "expired" | "moved" | "not_moved" | "checked";
export interface ChainLogEntry {
  at: string;
  adID: string;
  kind: ChainLogKind;
  /** The tool key of the step, when the line is about one. */
  step?: string;
  text: string;
}

export const chainLogFile = (dir = FQ_STATE_DIR, op = OPERATOR): string => path.join(dir, `chain-log${op ? `@${op}` : ""}.jsonl`);

/**
 * The chains themselves (2026-12-16: a hub restart dropped a running chain — it had sent Product Ingestion and
 * nothing after). Rewritten whole on every change; read once at start so a running chain picks up where it was.
 */
export const chainStateFile = (dir = FQ_STATE_DIR, op = OPERATOR): string => path.join(dir, `chains${op ? `@${op}` : ""}.json`);
export function saveChains<T>(chains: readonly T[], file = chainStateFile()): boolean {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file + ".tmp", redactSecrets(JSON.stringify(chains)));
    fs.renameSync(file + ".tmp", file);
    return true;
  } catch { return false; }
}
/** The saved chains, or [] when there are none or the file cannot be read (counted as unreadable). */
export function loadChains<T>(file = chainStateFile()): { chains: T[]; unreadable: boolean } {
  let text = "";
  try { text = fs.readFileSync(file, "utf8"); } catch { return { chains: [], unreadable: false }; }
  try { const v = JSON.parse(text); return Array.isArray(v) ? { chains: v as T[], unreadable: false } : { chains: [], unreadable: true }; }
  catch { return { chains: [], unreadable: true }; }
}

/** Append one line. Never throws: a log that cannot be written is reported by the caller's own log line. */
export function appendChainLog(e: ChainLogEntry, file = chainLogFile()): boolean {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, redactSecrets(JSON.stringify(e)) + "\n");
    return true;
  } catch { return false; }
}

/**
 * The log, newest first. `adID` filters to one merchant (case-insensitive); `limit` caps the lines returned.
 * `unreadable` counts lines that were not valid JSON.
 */
export function readChainLog(opts: { adID?: string; limit?: number } = {}, file = chainLogFile()): { entries: ChainLogEntry[]; unreadable: number } {
  let text = "";
  try { text = fs.readFileSync(file, "utf8"); } catch { return { entries: [], unreadable: 0 }; }
  const want = opts.adID?.trim().toLowerCase();
  const entries: ChainLogEntry[] = [];
  let unreadable = 0;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let e: ChainLogEntry;
    try { e = JSON.parse(line); } catch { unreadable++; continue; }
    if (!e || typeof e.adID !== "string") { unreadable++; continue; }
    if (want && e.adID.toLowerCase() !== want) continue;
    entries.push(e);
  }
  entries.reverse();
  return { entries: opts.limit ? entries.slice(0, opts.limit) : entries, unreadable };
}

/**
 * The chain log as a page a person reads (2026-12-18, ops: "logs easy to read … instead of one long line").
 * Newest day first; inside a day, one block per merchant (newest activity first) with one row per event:
 * time · what happened (badge) · step · the sentence. The guardrail's code word is dropped from the sentence (the
 * sentence itself stays verbatim). PURE — no file read. `?view=html` on GET /mcp/fix-queue/chain/log.
 */
export function chainLogHtml(entries: readonly ChainLogEntry[], unreadable = 0): string {
  const esc = (s: string) => String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c] as string));
  const plain = (t: string) => redactSecrets(String(t ?? "")).replace(/^[A-Z][A-Z ]*[A-Z]:\s*/, "").replace(/\b(?:refused: )?guardrail: [a-z_]+: /gi, "").replace(/\s+/g, " ").trim();
  const TONE: Record<string, string> = { approved: "ok", sent: "acc", completed: "ok", done: "ok", moved: "ok", checked: "acc",
    failed: "bad", not_sent: "bad", stopped: "bad", not_moved: "bad", wait: "unk", expired: "unk" };
  const day = (iso: string) => { const d = new Date(iso); return isNaN(+d) ? "Undated" : d.toDateString(); };
  const time = (iso: string) => { const d = new Date(iso); return isNaN(+d) ? "—" : d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }); };
  const days = new Map<string, Map<string, ChainLogEntry[]>>();
  for (const e of entries) {               // entries arrive newest first; Map keeps first-seen order
    const d = day(e.at);
    if (!days.has(d)) days.set(d, new Map());
    const m = days.get(d)!;
    if (!m.has(e.adID)) m.set(e.adID, []);
    m.get(e.adID)!.push(e);
  }
  const body = [...days].map(([d, merchants]) => `<section><h2>${esc(d)} <small>${merchants.size} merchant${merchants.size === 1 ? "" : "s"}</small></h2>` +
    [...merchants].map(([ad, evs]) => {
      const last = evs[0];
      return `<details><summary><code>${esc(ad)}</code> <span class="b ${TONE[last.kind] ?? "unk"}">${esc(last.kind.replace("_", " "))}</span> <span class="s">${esc(plain(last.text)).slice(0, 160)}</span></summary><table>` +
        [...evs].reverse().map(e => `<tr><td class="t">${time(e.at)}</td><td><span class="b ${TONE[e.kind] ?? "unk"}">${esc(e.kind.replace("_", " "))}</span></td><td class="st">${esc(e.step ?? "")}</td><td>${esc(plain(e.text))}</td></tr>`).join("") +
        `</table></details>`;
    }).join("") + `</section>`).join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Step chain log</title><style>
:root{color-scheme:light dark;--bg:light-dark(#f7f7fb,#14141a);--fg:light-dark(#1d1d27,#e8e8f0);--mut:light-dark(#667,#99a);--line:light-dark(#e3e3ec,#2a2a35);--card:light-dark(#fff,#1c1c24);
--ok:light-dark(#067647,#6ce9a6);--bad:light-dark(#b42318,#ff8a80);--acc:light-dark(#4338ca,#a5b4fc);--unk:light-dark(#6b6b80,#b0b0c0)}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.45 Inter,system-ui,sans-serif;padding:16px}main{max-width:1100px;margin:0 auto}
h1{font-size:20px;margin:0 0 4px}p.n{color:var(--mut);margin:0 0 16px}h2{font-size:15px;margin:20px 0 8px}h2 small{color:var(--mut);font-weight:400}
details{background:var(--card);border:1px solid var(--line);border-radius:8px;margin:6px 0;padding:6px 10px}summary{cursor:pointer}
code{font:12.5px ui-monospace,Consolas,monospace}.s{color:var(--mut)}table{border-collapse:collapse;width:100%;margin:8px 0 2px}
td{border-top:1px solid var(--line);padding:4px 8px 4px 0;vertical-align:top;overflow-wrap:anywhere}td.t{white-space:nowrap;font:12px ui-monospace,Consolas,monospace;color:var(--mut)}
td.st{white-space:nowrap;color:var(--mut);font-size:12px}.b{font-size:11px;font-weight:600;padding:1px 7px;border-radius:9px;background:var(--line);white-space:nowrap;text-transform:uppercase}
.b.ok{color:var(--ok)}.b.bad{color:var(--bad)}.b.acc{color:var(--acc)}.b.unk{color:var(--unk)}
</style></head><body><main><h1>Step chain log</h1><p class="n">Newest first. Open a merchant to see every step: approved, sent, re-read, waited, stopped.${unreadable ? ` ${unreadable} line(s) could not be read and are not shown.` : ""} <a href="?">Raw JSON</a></p>${body || "<p>No chain has run yet.</p>"}</main></body></html>`;
}
