/**
 * flow-lock.ts — two operators, two workflows, never the same merchant (2026-12-14, ops).
 *
 * Only in shared mode (HUB_OPERATOR set, shared-store.ts). Two rules, checked at every send
 * (fix-review.ts `takeReview`, the one gate every portal / Analytics write already passes):
 *
 * 1. ONE OWNER PER MERCHANT — `ownerFlow()` (agreed with Nada / Alex 2026-12-14). A merchant
 *    is sent for only under its own workflow's lock:
 *      Waitlisted state → `waitlisted` · Pending Analysis → `pending` · any other MCP → `mcp`
 *      (Bug Fixing MCP included) · any other non-MCP → `processing-ba`.
 *    The Merchant emails and Off-waitlist email are BA tools (Analytics) with their own lock.
 *    A merchant whose experience or state is unread has NO provable owner — refused, named.
 *
 *    2026-12-19 (function test): the lock claimed is each MERCHANT's workflow, not the loaded pull's. Since the pull
 *    split (2026-12-17) the MCP Only pull no longer reads Processing / Merchant Testing, and the Blocked pulls
 *    (2026-12-18) had no workflow — so an MCP Merchant Testing merchant, and every Blocked merchant, could be sent
 *    from NO pull. Whoever sends a merchant now claims that merchant's workflow; another holder still refuses it.
 *
 * 2. ONE OPERATOR PER WORKFLOW — a lock. Sending a workflow's merchant claims it: this operator
 *    writes `locks/<flow>@<operator>.json` (their own file — OneDrive never merges two edits)
 *    and refreshes it while the hub runs. The holder is the OLDEST live claim; a claim not
 *    refreshed for `LOCK_STALE_MIN` is a hub that stopped, and is ignored. Anyone can still
 *    LOOK at a held workflow — only sends are refused, naming who holds it and since when.
 *
 * OneDrive takes seconds to a minute to sync, so two claims made in that window can both
 * think they won. The backstop is unchanged: every send re-reads the merchant in the portal
 * first (the Discussion logs every manual trigger), and the team's ledgers are read merged.
 */
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { DATA_DIR } from "./shared";
import { OPERATOR, OPERATOR_NAME, sharedOn } from "./shared-store";

export type Flow = "mcp" | "processing-ba" | "waitlisted" | "pending" | "email" | "offwaitlist";
export const FLOW_LABEL: Record<Flow, string> = {
  "mcp": "MCP", "processing-ba": "Processing / Merchant Testing (BA)", "waitlisted": "Waitlisted",
  "pending": "Pending Analysis", "email": "Merchant emails", "offwaitlist": "Off-waitlist email",
};
export const LOCK_STALE_MIN = Number(process.env.FLOW_LOCK_STALE_MIN) > 0 ? Number(process.env.FLOW_LOCK_STALE_MIN) : 10;
const LOCK_DIR = () => path.join(DATA_DIR, "locks");

/** The workflow that owns a merchant; null = experience or state unread (no provable owner). */
export function ownerFlow(experience: string | undefined, state: string | undefined): Flow | null {
  const st = String(state ?? "").trim().toLowerCase(), ex = String(experience ?? "").trim().toLowerCase();
  // 2026-12-28 (ops): MCP Only reads every MCP state — an MCP merchant is the MCP workflow's, whatever its state.
  if (ex === "mcp" && st) return "mcp";
  if (st === "waitlisted") return "waitlisted";
  if (st === "pending analysis") return "pending";
  if (!st || !ex) return null;
  return "processing-ba";
}

/** The workflow a loaded dataset is worked as (its write scope) — null for a dataset with no workflow. */
export function flowOfDataset(key: string | undefined): Flow | null {
  switch (key) {
    case "mcp": case "bugfixing_mcp": return "mcp";
    case "processing_all": case "nonmcp_processing": case "nonmcp_merchanttesting": case "bugfixing_nonmcp": return "processing-ba";
    case "waitlisted_retrigger": case "waitlisted_nonmcp": return "waitlisted";
    case "pending_all": case "pending_nonmcp": return "pending";
    default: return null;
  }
}
/** The workflow a Merchant Fixer segment writes for (its merchants are still checked one by one). */
export function flowOfSegment(seg: string): Flow | null {
  if (seg === "waitlisted") return "waitlisted";
  if (seg === "pending_analysis") return "pending";
  if (/(^|_)mcp$/.test(seg)) return "mcp";
  if (/_ba$/.test(seg)) return "processing-ba";
  return null;
}

export interface Claim { flow: Flow; operator: string; name: string; pc: string; since: string; heartbeat: string }

function readClaims(flow: Flow, dir = LOCK_DIR()): Claim[] {
  let names: string[] = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out: Claim[] = [];
  for (const n of names.filter(n => n.startsWith(`${flow}@`) && n.endsWith(".json"))) {
    try { const c = JSON.parse(fs.readFileSync(path.join(dir, n), "utf8")) as Claim; if (c && c.operator) out.push(c); } catch { /* half-synced — skipped */ }
  }
  return out;
}
const live = (c: Claim, now: number) => now - Date.parse(c.heartbeat) <= LOCK_STALE_MIN * 60_000;

/** Who holds `flow` now (the oldest live claim), or null. */
export function lockHolder(flow: Flow, now = Date.now(), dir = LOCK_DIR()): Claim | null {
  const c = readClaims(flow, dir).filter(x => live(x, now))
    .sort((a, b) => a.since.localeCompare(b.since) || a.operator.localeCompare(b.operator));
  return c[0] ?? null;
}

const held = new Set<Flow>();
function writeClaim(flow: Flow, since: string, now: number, dir = LOCK_DIR(), op = OPERATOR) {
  if (!/^[a-z0-9-]+$/.test(op)) throw new Error(`not a file-safe operator name: ${op}`);
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, `${flow}@${op}.json`), tmp = `${f}.tmp`;
  const c: Claim = { flow, operator: op, name: OPERATOR_NAME || op, pc: os.hostname(), since, heartbeat: new Date(now).toISOString() };
  fs.writeFileSync(tmp, JSON.stringify(c)); fs.renameSync(tmp, f);
}

/**
 * Claim `flow` for this operator, or say who holds it. "" = yours (claimed or already held).
 * Never throws: an unwritable lock folder refuses the send (an unprovable claim is not a claim).
 */
export function claimFlow(flow: Flow, now = Date.now(), dir = LOCK_DIR(), op = OPERATOR): string {
  if (!sharedOn(op)) return "";
  try {
    const h = lockHolder(flow, now, dir);
    if (h && h.operator !== op) return `${FLOW_LABEL[flow]} is being worked by ${h.name} (since ${h.since.slice(11, 16)} UTC, ${h.pc}) — you can look, but sends stay with them until they stop (or ${LOCK_STALE_MIN} min after their hub closes)`;
    writeClaim(flow, h?.since ?? new Date(now).toISOString(), now, dir, op);
    const after = lockHolder(flow, now, dir);   // two claims in one sync window: the older wins
    if (after && after.operator !== op) { releaseFlow(flow, dir, op); return `${FLOW_LABEL[flow]} was just claimed by ${after.name} — sends stay with them`; }
    held.add(flow);
    return "";
  } catch (e) {
    return `Cannot claim ${FLOW_LABEL[flow]} — the shared lock folder is not writable (${(e as Error).message})`;
  }
}

export function releaseFlow(flow: Flow, dir = LOCK_DIR(), op = OPERATOR): void {
  held.delete(flow);
  try { fs.rmSync(path.join(dir, `${flow}@${op}.json`), { force: true }); } catch { /* gone */ }
}

/** Keep this hub's claims alive (hub-server calls it every minute) and drop them when the hub stops. */
export function heartbeat(now = Date.now()): void {
  for (const f of held) {
    try {
      const mine = readClaims(f).find(c => c.operator === OPERATOR);
      writeClaim(f, mine?.since ?? new Date(now).toISOString(), now);
    } catch { /* next beat */ }
  }
}
export function releaseAll(): void { for (const f of [...held]) releaseFlow(f); }

/** Every workflow's holder, for the page. */
export function lockStatus(now = Date.now()): { flow: Flow; label: string; holder: string | null; since: string | null; mine: boolean }[] {
  return (Object.keys(FLOW_LABEL) as Flow[]).map(flow => {
    const h = lockHolder(flow, now);
    return { flow, label: FLOW_LABEL[flow], holder: h ? h.name : null, since: h ? h.since : null, mine: !!h && h.operator === OPERATOR };
  });
}

/**
 * The send gate (shared mode only): claim the workflow, then check every merchant belongs to it.
 * `infoOf` gives a merchant's experience and state from the loaded data; undefined = unread.
 * Returns null = send; else the refusal sentence.
 */
export function flowSendGate(flow: Flow | null, ids: string[], infoOf?: (adID: string) => { experience?: string; state?: string } | undefined,
                             op = OPERATOR, dir = LOCK_DIR(), now = Date.now()): string | null {
  if (!sharedOn(op)) return null;
  // A tool with its own lock (Merchant emails · Off-waitlist email): `flow` given, no per-merchant owner.
  if (!infoOf) {
    if (!flow) return "This send belongs to no workflow — with several operators it cannot be locked; send it from a pull";
    return claimFlow(flow, now, dir, op) || null;
  }
  // Merchants: each one's OWN workflow (ownerFlow) is the lock claimed — whatever pull it was sent from.
  const flows = new Set<Flow>(), unknown: string[] = [];
  for (const id of ids) {
    const i = infoOf(id);
    const o = i ? ownerFlow(i.experience, i.state) : null;
    if (!o) unknown.push(id); else flows.add(o);
  }
  if (unknown.length) return `Owner UNKNOWN — experience or state not read for ${unknown.slice(0, 5).join(", ")}${unknown.length > 5 ? " …" : ""}: cannot prove which workflow they belong to. Untick them and review again`;
  if (!flows.size) return "Nothing to send — no merchant named";
  for (const f of flows) { const busy = claimFlow(f, now, dir, op); if (busy) return busy; }
  return null;
}
