/**
 * shared-store.ts — several operators, one shared data folder, no server (2026-12-14, ops).
 *
 * The hub's data folder can live in a OneDrive folder that several operators sync
 * (`HUB_DATA_DIR`, shared.ts). OneDrive copies whole files and cannot merge two edits of one
 * file, so **no two operators ever write the same file**:
 *
 *  - Each operator (`HUB_OPERATOR`) writes only their OWN shard: `name@<operator>.json`
 *    beside `name.json`.
 *  - Every read MERGES all shards plus the old unsharded `name.json` (read-only once
 *    operators are on — it is where the data lived before the switch).
 *
 * So the "already done" records stay ONE record for the team — the retrigger ledger, the
 * daily / hourly send limits (team level, ops 2026-12-14), the sent-email ledgers and the
 * escalations — while the files never collide. With `HUB_OPERATOR` unset nothing here is
 * used and every module reads and writes its single file exactly as before.
 *
 * Two kinds of record:
 *  - `array` — an append-only log (ledger entries, runs, escalations). A shard holds the
 *    entries this operator added; merge = union (an identical entry counted once), sorted by
 *    its time. Nobody deletes from a log.
 *  - `map`   — key → entry (email ledgers, webhook readings). Merge = per key, the entry with
 *    the LATEST time wins (`at` · `ts` · `recordedAt`); equal or no time ⇒ this operator's
 *    shard wins. Removing a key someone else wrote leaves a dated tombstone in your shard.
 *
 * A file OneDrive could not merge shows up as a conflict copy (`name-PCNAME.json`):
 * `conflictCopies()` names them — they are reported, never read and never deleted.
 */
import * as fs from "fs";
import * as path from "path";

/** The operator name, as a file-safe slug; "" = single-operator mode (no shards). */
export function operatorSlug(raw: unknown): string {
  return String(raw ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
}
export const OPERATOR = operatorSlug(process.env.HUB_OPERATOR);
/** The name as typed (for labels), "" when unset. */
export const OPERATOR_NAME = String(process.env.HUB_OPERATOR ?? "").trim();
export const sharedOn = (op = OPERATOR): boolean => op !== "";

export type StoreKind = "array" | "map";
/** A module's own parser: validates the text and THROWS where the module treats a corrupt file as unread. */
export type StoreParse = (text: string, file: string) => unknown;

const TOMB = "__deleted";
const stemOf = (file: string) => path.basename(file).replace(/\.json$/i, "");

/** This operator's shard of `file`. */
export function shardPath(file: string, op = OPERATOR): string {
  return path.join(path.dirname(file), `${stemOf(file)}@${op}.json`);
}

/** Every file making up `file`: the old unsharded file (if any), other operators' shards (sorted), this operator's shard last. */
export function storeFiles(file: string, op = OPERATOR): string[] {
  const dir = path.dirname(file), stem = stemOf(file), own = shardPath(file, op);
  let names: string[] = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const re = new RegExp(`^${stem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}@[a-z0-9-]+\\.json$`);
  const others = names.filter(n => re.test(n)).map(n => path.join(dir, n)).filter(f => f !== own).sort();
  return [
    ...(fs.existsSync(file) ? [file] : []),
    ...others,
    ...(fs.existsSync(own) ? [own] : []),
  ];
}

function timeOf(v: unknown): number {
  if (!v || typeof v !== "object") return -Infinity;
  const o = v as Record<string, unknown>;
  const t = Date.parse(String(o.at ?? o.ts ?? o.recordedAt ?? o.startedAt ?? ""));
  return Number.isFinite(t) ? t : -Infinity;
}
const keyOfEntry = (v: unknown) => JSON.stringify(v);

/** Merge parsed shard values (in storeFiles order — the last one is this operator's). */
export function mergeValues(kind: StoreKind, values: unknown[]): unknown {
  if (kind === "array") {
    const seen = new Set<string>(); const out: unknown[] = [];
    for (const v of values) for (const e of (Array.isArray(v) ? v : [])) {
      const k = keyOfEntry(e); if (seen.has(k)) continue; seen.add(k); out.push(e);
    }
    // Stable sort by time; an undatable entry keeps its place relative to its neighbours.
    return out.map((e, i) => ({ e, i, t: timeOf(e) }))
      .sort((a, b) => (a.t === b.t || !Number.isFinite(a.t) || !Number.isFinite(b.t) ? a.i - b.i : a.t - b.t))
      .map(x => x.e);
  }
  const win: Record<string, unknown> = {};
  for (const v of values) {
    if (!v || typeof v !== "object" || Array.isArray(v)) continue;
    for (const [k, e] of Object.entries(v as Record<string, unknown>)) {
      if (!(k in win) || timeOf(e) >= timeOf(win[k])) win[k] = e;
    }
  }
  for (const k of Object.keys(win)) if (win[k] && typeof win[k] === "object" && (win[k] as Record<string, unknown>)[TOMB]) delete win[k];
  return win;
}

/**
 * Read `file` merged across every operator. `undefined` = no file exists yet (nothing
 * recorded — the caller's "missing" answer). A shard `parse` rejects makes the whole read
 * throw, exactly as the single file would have.
 */
export function storeRead(file: string, kind: StoreKind, parse: StoreParse, op = OPERATOR): unknown | undefined {
  const files = storeFiles(file, op);
  if (!files.length) return undefined;
  return mergeValues(kind, files.map(f => parse(fs.readFileSync(f, "utf8"), f)));
}

/**
 * Save `value` — the merged view the caller read and changed — by writing only what this
 * operator adds to it into their own shard (atomic: .tmp then rename). Other operators'
 * entries are never rewritten, so their files are never touched.
 */
export function storeWrite(file: string, kind: StoreKind, value: unknown, parse: StoreParse, op = OPERATOR, now = new Date()): void {
  const own = shardPath(file, op);
  const otherFiles = storeFiles(file, op).filter(f => f !== own);
  const others = mergeValues(kind, otherFiles.map(f => parse(fs.readFileSync(f, "utf8"), f)));
  let mine: unknown;
  if (kind === "array") {
    // Multiset difference: what `value` holds beyond the others' entries.
    const left = new Map<string, number>();
    for (const e of others as unknown[]) { const k = keyOfEntry(e); left.set(k, (left.get(k) ?? 0) + 1); }
    mine = (Array.isArray(value) ? value : []).filter(e => {
      const k = keyOfEntry(e), n = left.get(k) ?? 0;
      if (n > 0) { left.set(k, n - 1); return false; }
      return true;
    });
  } else {
    const v = (value && typeof value === "object" && !Array.isArray(value) ? value : {}) as Record<string, unknown>;
    const o = others as Record<string, unknown>;
    const m: Record<string, unknown> = {};
    for (const [k, e] of Object.entries(v)) if (keyOfEntry(e) !== keyOfEntry(o[k])) m[k] = e;
    // A key someone else wrote that the caller removed: a dated tombstone in MY shard.
    for (const k of Object.keys(o)) if (!(k in v)) m[k] = { [TOMB]: true, at: now.toISOString() };
    mine = m;
  }
  fs.mkdirSync(path.dirname(own), { recursive: true });
  const tmp = `${own}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(mine));
  fs.renameSync(tmp, own);
}

/**
 * OneDrive conflict copies in `dir` (and one level down): a file it could not merge is kept
 * as `name-<PC name>.json` / `name (1).json`. Reported so a person looks — never read, never deleted.
 */
export function conflictCopies(dir: string): string[] {
  const out: string[] = [];
  const scan = (d: string, depth: number) => {
    let ents: fs.Dirent[] = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    const names = new Set(ents.filter(e => e.isFile()).map(e => e.name));
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (depth < 2) scan(p, depth + 1); continue; }
      if (!/\.json$/i.test(e.name) || /@[a-z0-9-]+\.json$/.test(e.name)) continue;
      const m = /^(.+?)(?:-[A-Za-z0-9_]{2,}| \(\d+\))\.json$/.exec(e.name);
      // Only a name whose ORIGINAL sits beside it — a plain dated file (2026-12-14.json) is not a copy.
      if (m && (names.has(`${m[1]}.json`) || [...names].some(n => n.startsWith(`${m[1]}@`)))) out.push(path.relative(dir, p));
    }
  };
  scan(dir, 0);
  return out.sort();
}

/**
 * Is the shared folder usable? Checked once at start-up (hub-server): the folder must exist
 * and take a write, and an operator name is required — two unnamed hubs would write one file.
 */
export function sharedFolderCheck(dir: string, shared: boolean, op = OPERATOR): { ok: boolean; why: string } {
  if (!shared) return { ok: true, why: "" };
  if (!op) return { ok: false, why: "HUB_DATA_DIR is set but HUB_OPERATOR is not — set your name in hub.env so your writes go to your own files" };
  if (!fs.existsSync(dir)) return { ok: false, why: `the shared data folder does not exist: ${dir} (is OneDrive syncing it?)` };
  try {
    const probe = path.join(dir, `.write-check@${op}`);
    fs.writeFileSync(probe, new Date().toISOString()); fs.rmSync(probe, { force: true });
  } catch (e) { return { ok: false, why: `the shared data folder cannot be written: ${dir} (${(e as Error).message})` }; }
  return { ok: true, why: "" };
}
