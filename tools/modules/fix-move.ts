/**
 * tools/modules/fix-move.ts — PR D (2026-12-10): SEND the status moves a human approved on the
 * ✅ Fix Queue tab through the portal's bulk-status-change tool, then VERIFY by re-reading.
 *
 * One approved batch = one (target, source) group with its edited reason:
 *   1. Gate the batch: target is one of the tool's statuses · reason is written · ≤ MOVE_TOTAL_MAX.
 *   2. RE-READ every adID's current state (`GET /portal-api/merchants?search=`, matched back per §6).
 *      Only ids still in the state the recommendation was made from are sent — a merchant
 *      someone else moved meanwhile is `state_changed`, an unread one `unread`, and one already
 *      in the target `already_there`. None of them is sent.
 *   3. `POST /portal-api/bulk-status-change {advertiser_ids, status, comment}` — at most MOVE_BATCH_MAX ids a request, one request
 *      after another (2026-12-29, ops: 754 ticked read "Not sent — At most 100 merchants per batch"); a request that is
 *      throttled / refused / unanswered stops the rest, which read "not sent". The per-id answer
 *      is read when the portal gives one, else every id reads `sent` and the verify decides.
 * Verify (on demand, or after MOVE_VERIFY_AFTER_SEC): re-read → MOVED / NOT MOVED / UNKNOWN.
 *
 * The portal calls are INJECTED (`MoveDeps`) so the order of checks is testable without a browser.
 */
import { PORTAL_BASE } from "./portal-host";
import { errorText } from "./shared";

export const BULK_STATUS_API = `${PORTAL_BASE.replace(/\/$/, "")}/portal-api/bulk-status-change`;
/** The tool page's Target Status list (docs/PORTAL-TOOLS.md, read 2026-12-10). */
export const BULK_STATUS_TARGETS: readonly string[] = [
  "Shipped", "Flighting", "Merchant Testing", "Blocked on Merchant", "Blocked on Safety", "Ready for Merchant",
  "Bug Fixing", "Waiting On Enrichment", "Pending Analysis", "Merchant Uninstalled", "Store Unavailable",
  "Processing", "Waitlisted",
];
/** Ids per bulk-status-change request (the portal tool's batch). */
export const MOVE_BATCH_MAX = 100;
/** Ids per approval — sent MOVE_BATCH_MAX at a time. */
export const MOVE_TOTAL_MAX = Number(process.env.FIX_QUEUE_MOVE_TOTAL_MAX) || 2000;
export const MOVE_REASON_MIN = 10;
export const MOVE_VERIFY_AFTER_SEC = Number(process.env.FIX_QUEUE_MOVE_VERIFY_AFTER_SEC) || 30;

export interface MoveBatch { target: string; source: string; reason: string; items: { adID: string; from: string }[] }

export interface MoveRow {
  adID: string; from: string; target: string;
  /** sent · failed (portal said no) · state_changed / already_there / unread (re-read, not sent) · throttled · refused (batch gate) */
  outcome: "sent" | "failed" | "state_changed" | "already_there" | "unread" | "throttled" | "refused";
  why: string;
  stateBefore: string;
  verify?: { verdict: "moved" | "not_moved" | "unknown"; state: string; at: string };
}

export interface MoveDeps {
  /** Current portal state per adID (lower-cased key); a missing key = not read. */
  /** `alsoIn`: states to ask within for a merchant the plain search does not find (the move's from / target state). */
  readStates(adIDs: string[], alsoIn?: string[]): Promise<Map<string, string>>;
  post(url: string, body: object): Promise<{ ok: boolean; status: number; json: unknown }>;
  record(adID: string, action: string): void;
  log(text: string, cls?: "ok" | "err" | "info" | "warn"): void;
}

const norm = (s: string) => String(s ?? "").trim().toLowerCase();

/** The batch-level gate. null = allowed. */
export function moveBatchRefusal(b: MoveBatch): string | null {
  if (!BULK_STATUS_TARGETS.some(t => norm(t) === norm(b.target))) return `"${b.target}" is not a status the bulk-status-change tool offers`;
  if (String(b.reason ?? "").trim().length < MOVE_REASON_MIN) return `A reason of at least ${MOVE_REASON_MIN} characters is required`;
  if (!b.items.length) return "No merchant ticked";
  if (b.items.length > MOVE_TOTAL_MAX) return `At most ${MOVE_TOTAL_MAX} merchants per approval (${b.items.length} ticked)`;
  return null;
}

/** Per-id reading of the portal's answer, when it gives one ({results:[{ad_id, success, error}]}).
 *  ok: true only on `success: true`, false on `success: false`, null (UNKNOWN) on anything else —
 *  a result with no success flag is not an acceptance (§0). */
function perIdResults(json: unknown): Map<string, { ok: boolean | null; error: string }> | null {
  const res = (json as { results?: unknown })?.results;
  if (!Array.isArray(res)) return null;
  const m = new Map<string, { ok: boolean | null; error: string }>();
  for (const r of res as { ad_id?: string; advertiser_id?: string; advertiserId?: string; success?: boolean; error?: string }[]) {
    const id = norm(r?.ad_id ?? r?.advertiser_id ?? r?.advertiserId ?? "");
    if (id) m.set(id, { ok: r.success === true ? true : r.success === false ? false : null, error: String(r.error ?? "") });
  }
  return m;
}

/** Send ONE approved batch. */
export async function fireMoveBatch(b: MoveBatch, d: MoveDeps): Promise<MoveRow[]> {
  // The gate matches the target case-insensitively; what is SENT is the tool's own spelling.
  const target = BULK_STATUS_TARGETS.find(t => norm(t) === norm(b.target)) ?? b.target;
  const base = (it: { adID: string; from: string }): Omit<MoveRow, "outcome" | "why"> =>
    ({ adID: it.adID, from: it.from, target, stateBefore: "" });
  const refusal = moveBatchRefusal(b);
  if (refusal) return b.items.map(it => ({ ...base(it), outcome: "refused", why: refusal }));

  const states = await d.readStates(b.items.map(i => i.adID), [...new Set(b.items.map(i => i.from).filter(Boolean))]);
  const rows: MoveRow[] = [];
  const send: MoveRow[] = [];
  for (const it of b.items) {
    const now = states.get(norm(it.adID));
    const row: MoveRow = { ...base(it), stateBefore: now ?? "", outcome: "sent", why: "" };
    if (now === undefined) Object.assign(row, { outcome: "unread", why: "Current state could not be re-read — UNKNOWN, not sent" });
    else if (norm(now) === norm(b.target)) Object.assign(row, { outcome: "already_there", why: `Already ${now} — not sent` });
    // A blank `from` is still a state to match: the recommendation was made on a blank state, so a
    // merchant that is now in ANY named state moved meanwhile (it used to be sent unchecked).
    else if (norm(now) !== norm(it.from)) Object.assign(row, { outcome: "state_changed", why: `Now ${now || "(blank)"}, not ${it.from || "(blank)"} — the recommendation is stale, not sent` });
    else send.push(row);
    rows.push(row);
  }
  if (!send.length) return rows;
  const parts = Math.ceil(send.length / MOVE_BATCH_MAX);
  for (let i = 0; i < send.length; i += MOVE_BATCH_MAX) {
    const part = send.slice(i, i + MOVE_BATCH_MAX);
    const ok = await postMovePart(part, target, b.reason, d, parts > 1 ? ` (part ${i / MOVE_BATCH_MAX + 1} of ${parts})` : "");
    if (!ok) {
      // Stop: the rest is not sent (a throttle or a refusal would answer them the same way).
      for (const x of send.slice(i + MOVE_BATCH_MAX))
        Object.assign(x, { outcome: "throttled", why: `Not sent — an earlier part of this approval (${i + 1}–${i + part.length}) did not go through; nothing after it was sent` });
      break;
    }
  }
  return rows;
}

/** One bulk-status-change request (≤ MOVE_BATCH_MAX ids). false = stop the approval (no answer · 429 · HTTP error). */
async function postMovePart(send: MoveRow[], target: string, reason: string, d: MoveDeps, label: string): Promise<boolean> {
  let thrown = "";
  const r = await d.post(BULK_STATUS_API, { advertiser_ids: send.map(x => x.adID), status: target, comment: reason.trim() })
    .catch(e => { thrown = errorText(e); return { ok: false, status: 0, json: { error: thrown } }; });
  if (thrown) {
    // No answer is not a "no": the request may have reached the portal. Kept as `sent` so the
    // re-check reads the real state (§0) — never ledgered, because nothing confirmed it.
    for (const x of send) x.why = `No answer (${thrown.split("\n")[0].slice(0, 120)}) — the request MAY have reached the portal; the re-check decides`;
    d.log(`bulk-status-change → ${target}${label}: no answer — UNKNOWN until re-checked`, "warn");
    return false;
  }
  if (r.status === 429) {
    for (const x of send) Object.assign(x, { outcome: "throttled", why: "HTTP 429 — nothing in this batch was changed" });
    d.log(`bulk-status-change → ${target}${label}: 429`, "err");
    return false;
  }
  if (!r.ok) {
    const err = (r.json as { error?: string })?.error ?? JSON.stringify(r.json ?? "").slice(0, 160);
    for (const x of send) Object.assign(x, { outcome: "failed", why: `HTTP ${r.status} — ${err}` });
    d.log(`bulk-status-change → ${target}${label}: HTTP ${r.status}`, "err");
    return false;
  }
  const per = perIdResults(r.json);
  for (const x of send) {
    const p = per?.get(norm(x.adID));
    if (p && p.ok === false) Object.assign(x, { outcome: "failed", why: `Portal refused: ${p.error || "no reason given"}` });
    else if (per && (!p || p.ok === null)) {
      // The portal answered per id but did not accept THIS one — UNKNOWN: left `sent` so the
      // re-check reads it, never ledgered as a move the portal confirmed.
      x.why = `${x.stateBefore} → ${target} (portal's per-id answer ${p ? "gives no success flag" : "omits this id"} — UNKNOWN, the re-check decides)`;
    } else {
      x.why = per ? `${x.stateBefore} → ${target} (portal: success)` : `${x.stateBefore} → ${target} (portal gave no per-id answer — the re-check decides)`;
      d.record(x.adID, `status:${target}`);
    }
  }
  d.log(`bulk-status-change → ${target}${label}: ${send.filter(x => x.outcome === "sent").length} sent`, "ok");
  return true;
}

/**
 * A merchant's CURRENT state, read with the portal's brand search. The plain search does not find a merchant in Blocked on
 * Merchant (2026-12-28, live: both moves there read UNKNOWN while 92 Store Unavailable moves read moved), so a miss is asked
 * again within each state in `alsoIn` (the move's from / target) and the two Blocked states. Still missing stays absent
 * (UNKNOWN); a search that throws is a miss, never a state.
 * @param search ids (+ one status) → rows keyed by lower-cased adID, already matched back to the ids asked for
 */
export async function readStatesWithin(search: (ids: string[], status?: string) => Promise<Map<string, any>>,
                                       ids: string[], alsoIn: string[] = []): Promise<Map<string, string>> {
  const got = new Map(await search(ids));
  for (const st of [...new Set([...alsoIn, "Blocked on Merchant", "Blocked on Safety"])]) {
    const miss = ids.filter(a => !got.has(a.toLowerCase()));
    if (!miss.length) break;
    for (const [k, it] of await search(miss, st).catch(() => new Map<string, any>())) if (!got.has(k)) got.set(k, it);
  }
  return new Map([...got].map(([k, it]) => [k, String(it?.Status ?? it?.status ?? "")]));
}

/** Re-read every SENT row's state. */
export async function verifyMoves(rows: MoveRow[], d: Pick<MoveDeps, "readStates">): Promise<MoveRow[]> {
  const sent = rows.filter(x => x.outcome === "sent");
  if (!sent.length) return rows;
  const states = await d.readStates(sent.map(x => x.adID), [...new Set(sent.map(x => x.target))]).catch(() => new Map<string, string>());
  const at = new Date().toISOString();
  for (const x of sent) {
    const s = states.get(norm(x.adID));
    x.verify = s === undefined ? { verdict: "unknown", state: "", at }
      : { verdict: norm(s) === norm(x.target) ? "moved" : "not_moved", state: s, at };
  }
  return rows;
}
