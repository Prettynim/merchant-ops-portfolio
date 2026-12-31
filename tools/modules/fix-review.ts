/**
 * tools/modules/fix-review.ts — 2026-12-10, ops: "I want verify before automatically performed. It
 * seems it ran without my review, so I was not [sure] exactly what was the issue".
 *
 * Every ✅ Fix Queue write needs a REVIEW first. The hub shows the human, per merchant, the ISSUE,
 * the EVIDENCE it rests on and the exact REQUEST; only then does the server hand out a one-time
 * token, valid for exactly the reviewed merchants of that one kind, for REVIEW_TTL_MIN. Each write
 * route takes the token (`takeReview`) BEFORE anything else happens — no token, a used one, an old
 * one, another kind, or one merchant the review did not show ⇒ nothing is sent.
 *
 * This is what makes a send that skips the screen (a script, a direct request) impossible, not
 * merely discouraged. Pure: the store is passed in, so the rules are testable without a server.
 */
import { randomBytes } from "crypto";

export type ReviewKind = "walk" | "readiness" | "move" | "pre_upload" | "pre_submit" | "rfm_send"
  // Parity 4e (2026-12-14): the two classic write paths that had no review — Merchant Fixer real run · off-waitlist to a pasted list.
  | "mf_run" | "rfm_list"
  // 2026-12-15 manual rules (fix-manual-rules.ts): safety re-run · Product Ingestion after a webhook 404.
  | "manual"
  // 2026-12-16 (fix-chain.ts): one approval per merchant for its missing steps, sent in order.
  | "chain"
  // 2026-12-17 (script-send.ts): the Script Email, sent by the hub on Analytics's page after the review.
  | "script_send"
  // 2026-12-24 (escalation.ts): an Engineering error to ADO + Teams. Its "adIDs" are escalation keys.
  | "escalate";
export const REVIEW_TTL_MIN = Number(process.env.FIX_QUEUE_REVIEW_TTL_MIN) || 15;

/** One reviewed merchant: what is wrong, what it rests on, what will be sent. */
export interface ReviewItem { adID: string; issue: string; evidence: string[]; request: string }
export interface ReviewEntry { token: string; kind: ReviewKind; ids: string[]; at: string; used: boolean; items: ReviewItem[] }
export type ReviewStore = Map<string, ReviewEntry>;

const norm = (s: string) => String(s ?? "").trim().toLowerCase();

/** Record a review the human is being shown; returns its token. Empty reviews get none. */
export function createReview(store: ReviewStore, kind: ReviewKind, items: ReviewItem[], now = Date.now()): ReviewEntry | null {
  const seen = new Set<string>();
  const uniq = items.filter(i => { const k = norm(i.adID); if (!k || seen.has(k)) return false; seen.add(k); return true; });
  if (!uniq.length) return null;
  // Old entries are dropped as new ones come in — the store never grows without bound.
  for (const [t, e] of store) if (now - Date.parse(e.at) > REVIEW_TTL_MIN * 60_000 * 4) store.delete(t);
  const token = randomBytes(16).toString("hex");
  const entry: ReviewEntry = { token, kind, ids: uniq.map(i => i.adID), at: new Date(now).toISOString(), used: false, items: uniq };
  store.set(token, entry);
  return entry;
}

/**
 * The gate every write route calls first. null = allowed (and the token is now USED);
 * otherwise the refusal, in words. A refused token is NOT consumed, so a typo can be retried.
 */
/**
 * An extra check a module attaches to its review store — the workflow lock and the one-owner-per-merchant rule
 * when several operators share the data (flow-lock.ts). Runs after the token checks, before the token is used;
 * a refusal keeps the token unused. null = send.
 */
const sendGates = new WeakMap<ReviewStore, (kind: ReviewKind, ids: string[]) => string | null>();
export function setSendGate(store: ReviewStore, gate: (kind: ReviewKind, ids: string[]) => string | null): void { sendGates.set(store, gate); }

export function takeReview(store: ReviewStore, token: unknown, kind: ReviewKind, ids: string[],
                           now = Date.now(), ttlMin = REVIEW_TTL_MIN): string | null {
  if (typeof token !== "string" || !token) return "Not reviewed — open 🔍 Review, check each merchant's issue, then send from there";
  const e = store.get(token);
  if (!e) return "Unknown review — review again (a hub restart forgets reviews)";
  if (e.kind !== kind) return `That review was for ${e.kind}, not ${kind} — review again`;
  if (e.used) return "That review was already used — review again before another send";
  const age = (now - Date.parse(e.at)) / 60_000;
  if (!(age >= 0 && age <= ttlMin)) return `That review is ${Number.isFinite(age) && age >= 0 ? Math.round(age) + " min" : "of unknown age"} old (> ${ttlMin}) — review again`;
  if (!ids.length) return "Nothing to send";
  const shown = new Set(e.ids.map(norm));
  const unseen = ids.filter(a => !shown.has(norm(a)));
  if (unseen.length) return `Not in the review: ${unseen.slice(0, 5).join(", ")}${unseen.length > 5 ? " …" : ""} — review again`;
  const gate = sendGates.get(store);
  const refused = gate ? gate(kind, ids) : null;
  if (refused) return refused;
  e.used = true;
  return null;
}
