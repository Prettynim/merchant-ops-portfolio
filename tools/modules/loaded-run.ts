/**
 * loaded-run.ts — the loaded run survives a hub restart (2026-12-18: the day's pull was lost three times — twice to the
 * memory clean-up, once to a restart — and an MCP pull plus its index run is ~30 min of portal reads).
 *
 * What is kept is the run's INPUT, never its verdicts: the pulled rows + the categorize options (or the uploaded file's
 * bytes), and the index run's per-merchant reads (PiRows) and storefront checks. On restore the hub rebuilds the dataset
 * with the SAME categorize() — so a restored run answers exactly what the loaded one did, and every rule change since
 * applies to it. Only TODAY's run comes back (Today resets at midnight, fix-history.ts); an older or unreadable file is
 * never loaded, and the reason is logged. A restore is not a run: no journal, no issue snapshot, no roster write.
 *
 * Per PC (LOCAL_DATA_DIR): the run belongs to whoever pulled it. Written to a temp file, then renamed.
 */
import * as fs from "fs";
import * as path from "path";
import { LOCAL_DATA_DIR } from "./shared";

export const LOADED_RUN_VERSION = 1;
export const LOADED_RUN_FILE = "loaded-run.json";
export const LOADED_UPLOAD_FILE = "loaded-run.upload.bin";

/** A storefront-check map as entries; null = that check did not run for this dataset (UNKNOWN, kept as such). */
export type ProbeEntries = [string, unknown][] | null;

export interface LoadedRunFile {
  version: number;
  savedAt: string;
  /** The local day of the PULL (not of the save): a run pulled yesterday is never restored today. */
  day: string;
  datasetKey: string;
  parsedAt: number;
  source: { kind: "live"; rows: Record<string, unknown>[]; opts: Record<string, unknown>; rosterMerge?: unknown }
        | { kind: "upload"; file: string };
  parsedEvent: Record<string, unknown> | null;
  indexEvent: Record<string, unknown> | null;
  pi: unknown[] | null;
  piBlocked: unknown[] | null;
  piOutOfScope: unknown[] | null;
  piBom: unknown[] | null;
  probes: { storefront: ProbeEntries; safety: ProbeEntries; jsu: ProbeEntries; bomWh: ProbeEntries; ws: ProbeEntries };
  /** A split pull (2026-12-30, ops: "keep split pulls across restarts" — MCP Only is split since 2026-12-28, so every restart lost
   *  the day's pull): each loaded part's rows, state and time, and every part's index reads. Absent = not a split pull. */
  parts?: SplitParts;
}
export interface SplitParts {
  dataset: string; parts: number;
  raw: [number, Record<string, unknown>[]][]; state: [number, string][]; at: [number, string][]; pi: unknown[];
}
/** A part that was still running when the run was kept did not finish: it reads incomplete after a restart, never done. */
export function restoredPartState(state: [number, string][]): [number, string][] {
  return state.map(([k, v]) => [k, v === "running" ? "incomplete — the hub restarted before this part finished; pull it again" : v]);
}

/** The local day (YYYY-MM-DD) of a time — the same day fix-history's midnight reset uses. */
export function localDayOf(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Write the run (and an upload's bytes). Atomic per file: temp, then rename. `clean` runs over the JSON text
 *  (the hub passes redactSecrets — no credential is ever written to a file). */
export function saveLoadedRun(f: LoadedRunFile, upload: Buffer | null, dir = LOCAL_DATA_DIR, clean: (s: string) => string = s => s): void {
  fs.mkdirSync(dir, { recursive: true });
  if (f.source.kind === "upload" && upload) {
    const up = path.join(dir, LOADED_UPLOAD_FILE);
    fs.writeFileSync(up + ".tmp", upload); fs.renameSync(up + ".tmp", up);
  }
  const p = path.join(dir, LOADED_RUN_FILE);
  fs.writeFileSync(p + ".tmp", clean(JSON.stringify(f))); fs.renameSync(p + ".tmp", p);
}

export type LoadAnswer =
  | { ok: true; file: LoadedRunFile; upload: Buffer | null }
  | { ok: false; why: string };

/** Read the kept run back — only today's, only a file this version wrote. Never throws. */
export function loadLoadedRun(dir = LOCAL_DATA_DIR, now = Date.now()): LoadAnswer {
  const p = path.join(dir, LOADED_RUN_FILE);
  if (!fs.existsSync(p)) return { ok: false, why: "no run kept on this PC" };
  let f: LoadedRunFile;
  try { f = JSON.parse(fs.readFileSync(p, "utf8")); }
  catch (e) {
    // Set aside, never read again; the next pull writes a fresh one.
    try { fs.renameSync(p, `${p}.corrupt-${Date.now()}`); } catch { /* keep going */ }
    return { ok: false, why: `the kept run could not be read (${String(e).split("\n")[0]}) — set aside` };
  }
  if (!f || f.version !== LOADED_RUN_VERSION) return { ok: false, why: `the kept run is format ${f?.version ?? "?"}, this hub reads ${LOADED_RUN_VERSION} — not restored` };
  const today = localDayOf(now);
  if (f.day !== today) return { ok: false, why: `the kept run was pulled on ${f.day} — Today resets at midnight; run today's pull` };
  if (!f.source || (f.source.kind === "live" && !Array.isArray(f.source.rows))) return { ok: false, why: "the kept run has no rows — not restored" };
  let upload: Buffer | null = null;
  if (f.source.kind === "upload") {
    const up = path.join(dir, LOADED_UPLOAD_FILE);
    try { upload = fs.readFileSync(up); } catch { return { ok: false, why: "the kept upload's file is missing — not restored" }; }
  }
  return { ok: true, file: f, upload };
}

/** Forget the kept run (a cancelled / failed pull must not come back after a restart). */
export function clearLoadedRun(dir = LOCAL_DATA_DIR): void {
  for (const n of [LOADED_RUN_FILE, LOADED_UPLOAD_FILE]) { try { fs.unlinkSync(path.join(dir, n)); } catch { /* none */ } }
}

export const mapToEntries = (m: Map<string, unknown> | null): ProbeEntries => (m ? [...m.entries()] : null);
export const entriesToMap = <T>(e: ProbeEntries): Map<string, T> | null => (e ? new Map(e as [string, T][]) : null);
