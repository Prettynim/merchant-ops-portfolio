/**
 * tools/modules/skip-list.ts
 *
 * Persistent skip list backed by a JSON file.
 * Location: tools/data/skip-list.json
 *
 * Safe for single-process use via an async write queue (no concurrent writes).
 * Atomic writes: write to .tmp then rename to prevent corruption on crash.
 *
 * What it is for: domains the Screenshot tools must NOT capture — typically merchants that
 * are already flighting (the Screenshot API answers "already flighting / cannot send
 * off-waitlist email"). Readers/writers: tools/modules/csv-runner.ts (hub CSV bulk run,
 * 🧰 Testing Tools, ns "csv"), tools/screenshot-csv.ts (CLI), and the hub's skip-list routes.
 *
 * Caveats:
 *  - The lock serialises writes inside ONE process. The hub and the CLI are two processes,
 *    so running both at once can still lose an update (last rename wins).
 *  - load() reads an unparseable file as [] — the next write then replaces the whole list.
 *    A corrupt skip list is therefore treated as EMPTY, not as UNKNOWN.
 */

import * as fs   from "fs";
import * as path from "path";

import { LOCAL_DATA_DIR } from "./shared";
// ── Types ──────────────────────────────────────────────────────────────────────

/**
 * One skip-list row. `domain` is the key (always normalizeDomain'd). `source` says how it got
 * there: manual (hub UI) · auto_detected (an "already flighting" API answer) · csv_import.
 */
export interface SkipEntry {
  domain:     string;   // normalized, primary key
  addedAt:    string;   // ISO timestamp
  reason:     string;
  notes?:     string;
  source:     "manual" | "auto_detected" | "csv_import";
  projectId?: string;
  platform?:  string;
  lastSeen?:  string;   // ISO timestamp of last encounter
  countSeen:  number;   // how many times we've hit this domain
}

// ── Storage path ───────────────────────────────────────────────────────────────

const SKIP_FILE = path.join(LOCAL_DATA_DIR, "skip-list.json");

// ── Domain normalization ───────────────────────────────────────────────────────

/**
 * Canonical key for a domain or URL: lowercase, no scheme, no path/query, no whitespace.
 * e.g. " https://example.invalid " → "sample-store.example".
 * Does NOT strip "www." and does not de-slug an adID (`brand-com-co` stays as is).
 */
export function normalizeDomain(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//i, "")  // strip protocol
    .replace(/\/.*$/, "")           // strip path
    .replace(/\?.*$/, "")           // strip query
    .replace(/\s/g, "");            // strip spaces
}

// ── File I/O ───────────────────────────────────────────────────────────────────

/** Create tools/data/ if missing (first run on a fresh checkout). */
function ensureDir(): void {
  fs.mkdirSync(LOCAL_DATA_DIR, { recursive: true });
}

/**
 * Read the whole list from disk on every call (no cache — always current).
 * @returns [] when the file is absent OR fails to parse (see header caveat).
 */
function load(): SkipEntry[] {
  ensureDir();
  if (!fs.existsSync(SKIP_FILE)) return [];
  try {
    return JSON.parse(fs.readFileSync(SKIP_FILE, "utf-8")) as SkipEntry[];
  } catch {
    return [];
  }
}

/** Write via .tmp + rename so a crash mid-write never leaves half a JSON file. */
function save(entries: SkipEntry[]): void {
  ensureDir();
  const tmp = SKIP_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(entries, null, 2), "utf-8");
  fs.renameSync(tmp, SKIP_FILE);
}

// ── Async write lock (serializes writes in single-threaded Node.js) ────────────

let writeQueue: Promise<void> = Promise.resolve();

/**
 * Chain `fn` after every previously queued write so load→modify→save cycles never
 * interleave. The queue swallows a failed write's error (so one failure does not block
 * later writes) while the returned promise still rejects for the caller.
 */
function withLock<T>(fn: () => T): Promise<T> {
  const p = writeQueue.then(() => fn());
  writeQueue = p.then(() => undefined as void, () => {});
  return p;
}

// ── Public API ─────────────────────────────────────────────────────────────────

/** Return all skip entries (read-only snapshot). */
export function getAll(): SkipEntry[] {
  return load();
}

/** Return true if the domain is in the skip list. */
export function has(domain: string): boolean {
  const nd = normalizeDomain(domain);
  return load().some(e => e.domain === nd);
}

/**
 * Add or update a skip entry.
 * If the domain already exists: bumps lastSeen + countSeen, updates optional fields.
 * If new: inserts with addedAt = now.
 */
export function upsert(
  domain:  string,
  reason:  string,
  source:  SkipEntry["source"] = "manual",
  extra?:  Partial<Pick<SkipEntry, "notes" | "projectId" | "platform">>,
): Promise<void> {
  const nd  = normalizeDomain(domain);
  const now = new Date().toISOString();
  return withLock(() => {
    const entries = load();
    const idx     = entries.findIndex(e => e.domain === nd);
    // Existing domain: keep the original reason/addedAt/source; bump the seen counters and
    // overwrite only the optional fields the caller supplied.
    if (idx >= 0) {
      entries[idx].lastSeen  = now;
      entries[idx].countSeen = (entries[idx].countSeen ?? 1) + 1;
      if (extra?.notes     !== undefined) entries[idx].notes     = extra.notes;
      if (extra?.projectId !== undefined) entries[idx].projectId = extra.projectId;
      if (extra?.platform  !== undefined) entries[idx].platform  = extra.platform;
    } else {
      entries.push({
        domain:    nd,
        addedAt:   now,
        reason,
        source,
        countSeen: 1,
        ...(extra ?? {}),
      });
    }
    save(entries);
  });
}

/** Remove an entry by domain (no-op if not found). */
export function remove(domain: string): Promise<void> {
  const nd = normalizeDomain(domain);
  return withLock(() => {
    save(load().filter(e => e.domain !== nd));
  });
}

/** Import entries from parsed CSV rows. Returns counts of added/updated entries. */
export function importEntries(
  rows: Array<Partial<SkipEntry>>,
): Promise<{ added: number; updated: number }> {
  const counts = { added: 0, updated: 0 };
  return withLock(() => {
    const entries = load();
    for (const row of rows) {
      // Rows without a domain are ignored silently (not counted). Unlike upsert, an import
      // DOES replace the reason of an existing entry when the row carries one.
      if (!row.domain) continue;
      const nd  = normalizeDomain(row.domain);
      const now = new Date().toISOString();
      const idx = entries.findIndex(e => e.domain === nd);
      if (idx >= 0) {
        if (row.reason)    entries[idx].reason    = row.reason;
        if (row.notes)     entries[idx].notes     = row.notes;
        if (row.projectId) entries[idx].projectId = row.projectId;
        if (row.platform)  entries[idx].platform  = row.platform;
        entries[idx].lastSeen  = now;
        entries[idx].countSeen = (entries[idx].countSeen ?? 1) + 1;
        counts.updated++;
      } else {
        entries.push({
          domain:    nd,
          addedAt:   row.addedAt ?? now,
          reason:    row.reason  ?? "imported",
          source:    (row.source as SkipEntry["source"]) ?? "csv_import",
          countSeen: Number(row.countSeen) || 1,
          notes:     row.notes,
          projectId: row.projectId,
          platform:  row.platform,
        });
        counts.added++;
      }
    }
    save(entries);
  }).then(() => counts);
}

/** Export all entries as a CSV string. */
export function exportCsv(): string {
  const entries = load();
  const header  = "domain,addedAt,reason,source,projectId,platform,lastSeen,countSeen,notes";
  const rows    = entries.map(e =>
    [
      cell(e.domain),
      cell(e.addedAt),
      cell(e.reason),
      cell(e.source),
      cell(e.projectId  ?? ""),
      cell(e.platform   ?? ""),
      cell(e.lastSeen   ?? ""),
      String(e.countSeen ?? 1),
      cell(e.notes      ?? ""),
    ].join(",")
  );
  return [header, ...rows].join("\r\n");
}

/** Quote a CSV cell only when it contains a quote, comma or newline (RFC 4180). */
function cell(v: string): string {
  if (/[",\r\n]/.test(v)) return `"${v.replace(/"/g, '""')}"`;
  return v;
}
