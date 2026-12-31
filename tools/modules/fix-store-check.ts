/**
 * tools/modules/fix-store-check.ts — two walk stops the tool could not fire become REVIEW items
 * (2026-12-15, ops). Pure: no I/O. The routes and fireWalk call these.
 *
 * 1. `webhooks_store_suspect` (≥12 webhook topics missing — "the store may be down").
 *    "Check stores, then register" opens each ticked storefront in the browser (READ ONLY). An UP
 *    store unlocks the walk's webhook registration, which is then reviewed and sent like any other
 *    walk step. A DOWN or unclear store stays a person's call (escalate by owner).
 *    The check never MOVES a merchant: a Pending / Waitlisted merchant is never probed into a Store
 *    Unavailable move (bomWebhookProbeTargets' review fix stands) — this check only unlocks a register.
 *    At the send, a ≥12-topic register opens the storefront AGAIN first; only ACCESSIBLE sends.
 *
 * 2. `unread` because the portal ANSWERED "no onboarding payload" (HTTP 404, or a JSON payload with no
 *    step table). The payload appears only after "All Advertiser Configs (CosmosDBOnboarding)" has run
 *    (ops). That one fire is offered as its own review item, and sent only when a fresh read still
 *    answers "no payload", CosmosDBOnboarding was never triggered (ledger + Discussion read) and the
 *    band is in scope. Any other unread (a timeout, 5xx, 401/403, 429, a non-JSON page that could be a
 *    sign-in page) stays UNKNOWN — re-read, never written.
 */
import type { StorefrontProbe } from "./accessibility";

/** Most storefronts one "Check stores" may open (a browser per store — the probe's own pace). */
export const STORE_CHECK_MAX = 50;

/** The walk stop this check answers. */
export const STORE_SUSPECT_STOP = "webhooks_store_suspect";

export interface StoreCheckRow {
  adID: string;
  verdict: "ACCESSIBLE" | "INACCESSIBLE" | "REVIEW";
  reason: string;
  probedAt: string;
}

/**
 * Which ticked merchants may be store-checked: only walk rows the ≥12 stop holds right now.
 * Anything else is named in `notIn` (the route refuses the whole request — rebuild the queue).
 */
export function storeCheckTargets(walk: readonly { adID: string; stop?: { code: string } | null }[], ids: readonly string[]):
    { targets: { adID: string; url: string }[]; notIn: string[] } {
  const held = new Map(walk.filter(w => w.stop?.code === STORE_SUSPECT_STOP).map(w => [w.adID.toLowerCase(), w.adID]));
  const targets: { adID: string; url: string }[] = [], notIn: string[] = [];
  for (const raw of new Set(ids.map(a => String(a).trim()).filter(Boolean))) {
    const adID = held.get(raw.toLowerCase());
    if (!adID) { notIn.push(raw); continue; }
    if (!targets.some(t => t.adID === adID)) targets.push({ adID, url: /^https?:\/\//i.test(adID) ? adID : `https://example.invalid` });
  }
  return { targets, notIn };
}

export type StoreGate =
  | { allow: true; why: string }
  | { allow: false; code: "store_unread" | "store_down_now" | "store_unclear_now"; why: string };

/** The storefront, opened again right before a ≥12-topic register. Only ACCESSIBLE sends. */
export function storeRecheckGate(p: StorefrontProbe | null | undefined): StoreGate {
  if (!p) return { allow: false, code: "store_unread", why: "The storefront could not be opened right before the send — UNKNOWN, nothing sent" };
  if (p.verdict === "ACCESSIBLE") return { allow: true, why: `storefront re-opened just now: UP${p.reason ? ` (${p.reason})` : ""}` };
  if (p.verdict === "INACCESSIBLE") return { allow: false, code: "store_down_now", why: `The storefront is DOWN right now — ${p.reason || "not accessible"}; registering webhooks on a dead store is never sent` };
  return { allow: false, code: "store_unclear_now", why: `The storefront needs a person's look right now — ${p.reason || "unclear"}; nothing sent` };
}

// ── 2. The payload is missing until "All Advertiser Configs" runs ──

/** The portal tool's key for "All Advertiser Configs (CosmosDBOnboarding)". */
export const CONFIGS_KEY = "CosmosDBOnboarding";
export const CONFIGS_LABEL = "All Advertiser Configs (CosmosDBOnboarding)";

/**
 * Sending All Advertiser Configs from the hub (2026-12-17 ops: "no onboarding payload ⇒ trigger the DB onboarding BEFORE
 * Product / Collection Ingestion"). It goes through the Retrigger Step API (stepKey CosmosDBOnboarding — one of the tool
 * page's 13 keys), NOT the Advertiser Onboarding page. UNCONFIRMED: whether that call alone creates the payload, or the
 * Status + Batch the onboarding page asks for (ops 2026-12-16) are needed — so it starts OFF, then a PILOT of one merchant
 * per send, re-checked, before ON. Set by a person in hub.env (FIX_QUEUE_CONFIGS_SEND), never by the agent.
 *   off   (default; anything unrecognised) — a person runs it on the Advertiser Onboarding page; the card lists them.
 *   pilot — reviewed sends of ONE merchant at a time.
 *   on    — reviewed sends of up to the walk's batch limit.
 */
export type ConfigsSendMode = "off" | "pilot" | "on";
export const configsSendMode = (v: string | undefined = process.env.FIX_QUEUE_CONFIGS_SEND): ConfigsSendMode => {
  const s = String(v ?? "").trim().toLowerCase();
  return s === "pilot" ? "pilot" : s === "on" ? "on" : "off";
};
/** Most merchants one configs send may carry: 0 = not sent from the hub; pilot = 1; on = the walk's batch limit. */
export const configsSendMax = (mode: ConfigsSendMode, batchMax: number): number => mode === "off" ? 0 : mode === "pilot" ? 1 : batchMax;

/** What the Onboarding tab shows for a merchant with no step recorded (ops, 2026-12-15). */
export const NO_STATUS_TEXT = "No onboarding status has been recorded for this site.";

export type PayloadAnswer =
  | { kind: "readable" }
  | { kind: "absent"; why: string }
  | { kind: "unread"; why: string };

/**
 * What the portal said when the onboarding summary was asked for.
 * @param status HTTP status; 0 = the request threw (timeout / network)
 * @param json   the parsed body; null = not JSON
 */
export function payloadAnswer(status: number, json: unknown): PayloadAnswer {
  if (status === 0) return { kind: "unread", why: "onboarding-summary did not answer (network / timeout) — UNKNOWN" };
  if (status === 404) return { kind: "absent", why: "onboarding-summary answered HTTP 404 — no onboarding record yet" };
  if (status !== 200) return { kind: "unread", why: `onboarding-summary answered HTTP ${status} — not an answer about the payload; UNKNOWN` };
  if (json === null || typeof json !== "object") return { kind: "unread", why: "onboarding-summary answered with a page that is not JSON — UNKNOWN (could be a sign-in page)" };
  if ((json as { error?: unknown }).error !== undefined) return { kind: "unread", why: `onboarding-summary answered an error — ${String((json as { error?: unknown }).error).slice(0, 160)}; UNKNOWN` };
  const steps = (json as { onboardingSummary?: { steps?: unknown } }).onboardingSummary?.steps;
  if (steps == null || typeof steps !== "object") return { kind: "absent", why: "onboarding-summary answered with no step table — the payload is not there yet" };
  const other = (json as { onboardingStepsStatus?: { steps?: unknown } }).onboardingStepsStatus?.steps;
  if (!Object.keys(steps).length && !(other && typeof other === "object" && Object.keys(other).length))
    return { kind: "absent", why: `onboarding-summary answered an EMPTY step table — the Onboarding tab reads "${NO_STATUS_TEXT}"` };
  return { kind: "readable" };
}

/**
 * The same answer, read back from what the index run stored on the row (`errorDetails`).
 * Only the two wordings product-index.ts writes for an ANSWERED absence count; anything else is unread.
 */
export function payloadAnswerOfIndex(errorDetails: string | undefined): PayloadAnswer {
  const e = String(errorDetails ?? "");
  if (/^onboarding-summary HTTP 404\b/.test(e)) return { kind: "absent", why: "the index run read HTTP 404 — no onboarding record yet" };
  if (/^No onboardingSummary\.steps in payload\b/.test(e)) return { kind: "absent", why: "the index run read a payload with no step table" };
  return { kind: "unread", why: e ? `${e} — UNKNOWN; re-read` : "the onboarding payload was not read — UNKNOWN; re-read" };
}

/**
 * The row's payload, as the index run stored it. Only an UNKNOWN row is asked about: its stored
 * errorDetails say whether the portal ANSWERED "no payload" (absent) or did not answer (unread).
 */
export function payloadAnswerOfRow(r: { verdict?: string; errorDetails?: string }): PayloadAnswer {
  // Only an UNKNOWN row is asked about: a read row walks (an empty table with no rollup already lists
  // CosmosDBOnboarding missing via the REQUIRED_STEPS fallback, so the walk's slot 1 fires it).
  if (r.verdict === "unknown" || r.verdict === "fetch_error") return payloadAnswerOfIndex(r.errorDetails);
  return { kind: "readable" };
}

export type ConfigsGate =
  | { allow: true; why: string }
  | { allow: false; code: "unread" | "plan_changed" | "out_of_priority" | "awaiting_result" | "history_unknown"; why: string };

/**
 * Decided at the WRITE, on a fresh read. First refusal wins.
 * @param answer   payloadAnswer() of the fresh read
 * @param history  CosmosDBOnboarding triggered before? (ledger ∪ Discussion; "recent" = inside RESULT_WAIT_HOURS;
 *                 "unknown" = Discussion unread). Not once-only (ops, 2026-12-16): sent again once the result is in.
 */
export function configsGate(answer: PayloadAnswer, inPriority: { ok: boolean; label: string },
                            history: "never" | "triggered" | "recent" | "repeated" | "unknown"): ConfigsGate {
  if (answer.kind === "readable")
    return { allow: false, code: "plan_changed", why: "Re-read: the onboarding payload is readable now — the walk decides the next step; rebuild the queue" };
  if (answer.kind === "unread") return { allow: false, code: "unread", why: answer.why };
  if (!inPriority.ok) return { allow: false, code: "out_of_priority", why: `${inPriority.label} is not in the ticked scope` };
  if (history === "unknown") return { allow: false, code: "history_unknown", why: `${CONFIGS_KEY}: trigger history unread (Discussion) — UNKNOWN never writes` };
  if (history === "recent") return { allow: false, code: "awaiting_result", why: `${CONFIGS_KEY} went out within the last day — its result is not in yet` };
  return { allow: true, why: `${answer.why} — ${CONFIGS_LABEL} runs first so the payload appears${history === "triggered" ? " (sent before; still missing)" : ""}` };
}
