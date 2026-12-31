/**
 * step-priority.ts — WHO sends each onboarding step (2026-12-18, the Step Matrix priority row).
 *
 * Three answers, derived from the rules that already decide it — never a second table (§5):
 *   auto    — a quick step the automatic send may carry (fix-auto-send.ts AUTO_SEND_KEYS: Metadata Update, Webhook
 *             Registration). It only goes by itself when FIX_QUEUE_AUTO_SEND=on, for P1–P3, and never a 12+ topics store;
 *             otherwise it is on the Quick steps card for a review.
 *   review  — a step the walk sends (retrigger-plan.ts WALK_ORDER), after a person's review on Today.
 *   by_hand — the walk has no slot for it (or marks it manual): the hub never sends it; a person decides.
 * Labels are words, never "P0 / P1": P1–P5 are the state bands.
 */
import { walkSlotOf } from "./retrigger-plan";
import { AUTO_SEND_KEYS } from "./fix-auto-send";
import { CONFIGS_KEY } from "./fix-store-check";

export type StepTier = "auto" | "review" | "by_hand";
export const STEP_TIER_LABEL: Record<StepTier, string> = { auto: "Auto", review: "Review", by_hand: "By hand" };
export const STEP_TIERS: readonly StepTier[] = ["auto", "review", "by_hand"];

export interface StepPriority { label: string; tier: StepTier; key: string; why: string }

/** The priority of one step, by any of the portal's names for it. */
export function stepPriority(label: string): StepPriority {
  const s = walkSlotOf(label);
  if (!s || s.manual) return { label, tier: "by_hand", key: "", why: s?.manual ?? "The walk has no slot for this step — the hub never sends it; a person decides" };
  if (AUTO_SEND_KEYS.has(s.key))
    return { label, tier: "auto", key: s.key, why: `${s.group}: a quick step — sent by itself after the index run only when FIX_QUEUE_AUTO_SEND=on (P1–P3; never 12+ webhook topics); otherwise on the Quick steps card for a review` };
  if (s.key === CONFIGS_KEY)
    return { label, tier: "review", key: s.key, why: `${s.group}: reviewed on Today; with no onboarding payload it is by hand unless FIX_QUEUE_CONFIGS_SEND is pilot / on` };
  if (s.tier === "vectorindex") return { label, tier: "review", key: s.key, why: `${s.group}: its own approval per merchant and a daily cap — never sent by a chain or by itself` };
  if (s.tier === "enrichment") return { label, tier: "review", key: s.key, why: `${s.group}: reviewed, sent once — still not done ⇒ the Enrichment team; by design below Shipped` };
  return { label, tier: "review", key: s.key, why: `${s.group}: reviewed on Today, then re-read and re-decided just before the send` };
}

/** The table for a list of step labels (the Step Matrix columns), in their order. */
export const stepPriorityTable = (labels: readonly string[]): StepPriority[] => labels.map(stepPriority);

export interface TierCount { cells: number; merchants: number }
/**
 * MISSING step cells per tier over the rows a matrix shows, and how many merchants have at least one. Only a cell that
 * reads exactly "MISSING" counts: Failed is not a missing step, and a blank (unread) cell is UNKNOWN — never counted.
 */
export function priorityMissing(rows: readonly { cells: Record<string, string> }[], labels: readonly string[]): Record<StepTier, TierCount> {
  const table = stepPriorityTable(labels);
  const out = { auto: { cells: 0, merchants: 0 }, review: { cells: 0, merchants: 0 }, by_hand: { cells: 0, merchants: 0 } } as Record<StepTier, TierCount>;
  for (const r of rows) {
    const hit = new Set<StepTier>();
    for (const p of table) if (r.cells?.[p.label] === "MISSING") { out[p.tier].cells++; hit.add(p.tier); }
    for (const t of hit) out[t].merchants++;
  }
  return out;
}
