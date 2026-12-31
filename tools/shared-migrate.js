#!/usr/bin/env node
/**
 * One-time copy of this PC's hub data into the team's SHARED folder (OneDrive — shared-store.ts):
 *
 *   npm run shared:migrate -- "C:\Users\you\OneDrive - \Merchant-Issue-Data"   [--days 45] [--dry-run]
 *
 * Copies only what the team shares (ledgers, snapshots, journals, Fix Queue state, escalations, webhook readings).
 * Never copies what stays on each PC (screenshots, test runs, the skip list, logs, scratch lists). Dated files
 * older than --days are left behind as this PC's archive (nothing reads back further than ~40 days). A file that
 * already exists in the shared folder is NEVER overwritten. tools/data itself is not changed — it stays as a backup.
 */
const fs = require("fs"), path = require("path");

const args = process.argv.slice(2);
const dest = args.find((a, i) => !a.startsWith("--") && args[i - 1] !== "--days");
const di = args.indexOf("--days");
const days = di >= 0 && Number(args[di + 1]) > 0 ? Number(args[di + 1]) : 45;
const dry  = args.includes("--dry-run");
const SRC  = path.join(__dirname, "data");

if (!dest) { console.error('  Usage: npm run shared:migrate -- "<shared folder>" [--days 45] [--dry-run]'); process.exit(2); }
const DEST = path.resolve(dest);
if (!fs.existsSync(DEST)) { console.error(`  The shared folder does not exist: ${DEST}`); process.exit(2); }
if (path.relative(SRC, DEST) === "" ) { console.error("  The shared folder is tools/data itself."); process.exit(2); }
if (fs.existsSync(path.join(SRC, ".demo"))) { console.error("  tools/data was written by sample-data mode — not copying made-up data to the team."); process.exit(2); }

/** What stays on this PC — never shared. */
const LOCAL_DIRS  = new Set(["access-shots", "tr-shots", "tr-runs", "runs", "analytics-debug"]);
const LOCAL_FILE  = n => n === "skip-list.json" || n === ".demo" || /\.(log|err|txt|tsv|csv|jsonl|xlsx|tmp)$/i.test(n)
                      || /\.corrupt-\d+$/.test(n) || /\.backup-/.test(n) || /^analytics-/.test(n) || /^\.write-check/.test(n);
const cutoff = (() => { const d = new Date(); d.setDate(d.getDate() - days); return d.toISOString().slice(0, 10); })();
const tooOld = n => { const m = /^(\d{4}-\d{2}-\d{2})/.exec(n); return !!m && m[1] < cutoff; };

const out = { copied: 0, bytes: 0, exists: 0, old: 0, local: 0 };
function walk(rel) {
  for (const e of fs.readdirSync(path.join(SRC, rel), { withFileTypes: true })) {
    const r = path.join(rel, e.name);
    if (e.isDirectory()) {
      if (!rel && LOCAL_DIRS.has(e.name)) { out.local++; continue; }
      if (tooOld(e.name)) { out.old++; continue; }          // e.g. run-journal/<day>/
      walk(r); continue;
    }
    if (LOCAL_FILE(e.name)) { out.local++; continue; }
    if (tooOld(e.name)) { out.old++; continue; }
    const to = path.join(DEST, r);
    if (fs.existsSync(to)) { out.exists++; continue; }      // never overwrite the team's copy
    const size = fs.statSync(path.join(SRC, r)).size;
    if (!dry) { fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(path.join(SRC, r), to); }
    out.copied++; out.bytes += size;
  }
}
walk("");
console.log(`\n  ${dry ? "DRY RUN — would copy" : "Copied"} ${out.copied} file(s), ${(out.bytes / 1048576).toFixed(1)} MB → ${DEST}`);
console.log(`  Left on this PC: ${out.old} item(s) older than ${cutoff} (archive) · ${out.local} local-only item(s) (screenshots, logs, lists)`);
if (out.exists) console.log(`  Skipped ${out.exists} file(s) already in the shared folder (never overwritten).`);
console.log(`  tools/data is unchanged (your backup). Next: set HUB_DATA_DIR and HUB_OPERATOR in hub.env, then restart the hub.\n`);
