/**
 * fix-auto-send.ts — the QUICK STEPS the hub may send by itself (2026-12-18, ops: "start with auto off first day").
 *
 * Only Metadata Update and Webhook Registration — the two quick, cheap, repeatable steps. Never VectorIndex (its own approval
 * and daily cap), never a chain, never a merchant another card answers for (store check · configs · a failed step), and
 * only the default write bands P1–P3.
 *
 * `FIX_QUEUE_AUTO_SEND` (hub.env), read at call time:
 *   off (default, anything but "on") — the card lists what WOULD be sent; the person reviews and holds to send, as any card.
 *   on  — after an index run, a countdown (AUTO_SEND_COUNTDOWN_SEC) with Start now / Skip, then ONE walk send through the
 *         same path as a reviewed one (fqWalkBegin): each merchant re-read and re-decided, the guardrail, the flow lock,
 *         the 429 stop, the ledger, the re-check. What it changes is only that nobody holds the button.
 * `HUB_WRITES=off` and a pull from another day stop it whatever the switch says.
 * PURE — the server holds the countdown.
 */
import type { FireItem } from "./fix-walk";

export const AUTO_SEND_KEYS: ReadonlySet<string> = new Set(["MetadataUpdate", "WebhookRegistration"]);
export const AUTO_SEND_LABEL: Record<string, string> = { MetadataUpdate: "Metadata Update", WebhookRegistration: "Webhook Registration" };
/** Settings (hub-settings.ts) can lower / raise these; read once at start. */
export const AUTO_SEND_MAX = Math.max(1, Number(process.env.FIX_QUEUE_AUTO_SEND_MAX) || 50);
export const AUTO_SEND_COUNTDOWN_SEC = Math.max(30, Number(process.env.FIX_QUEUE_AUTO_SEND_COUNTDOWN_SEC) || 120);
export type AutoSendMode = "off" | "on";

/** The switch. Anything but an explicit "on" is OFF. */
export const autoSendMode = (v: string | undefined = process.env.FIX_QUEUE_AUTO_SEND): AutoSendMode =>
  String(v ?? "").trim().toLowerCase() === "on" ? "on" : "off";

/** The fields of a walk row this reads (FixWalkRow in mcp-validation.ts). */
export interface AutoWalkRow {
  adID: string; band: string;
  next?: { action: string; key: string; approval: string };
  chainSteps?: string[]; storeCheck?: unknown; configs?: unknown; failed?: { side: string };
}
/** Band "P1" … from a FixWalkRow's band text ("P1 · Live", "P3", …); "" when none. */
const bandNo = (b: string) => Number((/^P(\d)/.exec(String(b ?? "").trim()) ?? [])[1] ?? 0);

/** Is this walk row one the hub may send by itself? */
export function isAutoSendRow(w: AutoWalkRow): boolean {
  if (!w.next || w.next.approval !== "batch") return false;
  if (!AUTO_SEND_KEYS.has(w.next.key)) return false;
  if (w.next.action !== "retrigger_step" && w.next.action !== "register_webhooks") return false;
  if ((w.chainSteps ?? []).length || w.storeCheck || w.configs || (w.failed && w.failed.side !== "unclassified")) return false;
  const b = bandNo(w.band);
  return b >= 1 && b <= 3;
}

/** The items one automatic send carries (at most AUTO_SEND_MAX), and what is left for the next one. */
export function autoSendItems(walk: readonly AutoWalkRow[], max = AUTO_SEND_MAX): { items: FireItem[]; more: number; byKey: Record<string, number> } {
  const rows = walk.filter(isAutoSendRow);
  const byKey: Record<string, number> = {};
  for (const r of rows) byKey[r.next!.key] = (byKey[r.next!.key] ?? 0) + 1;
  return {
    items: rows.slice(0, max).map(r => ({ adID: r.adID, key: r.next!.key, action: r.next!.action as FireItem["action"] })),
    more: Math.max(0, rows.length - max), byKey,
  };
}

/** What the server tells Today about the automatic send. */
export interface AutoSendState {
  mode: AutoSendMode;
  /** countdown: will send at `at` · sending · done (ran today) · skipped · idle (nothing scheduled) · blocked (writes off / stale pull). */
  phase: "idle" | "countdown" | "sending" | "done" | "skipped" | "blocked";
  at?: string;
  note?: string;
}

/** Can an automatic send start now? A reason in words when it cannot — never a silent no. */
export function autoSendGate(o: { mode: AutoSendMode; writesOff: boolean; staleDay: string | null; indexed: boolean; items: number }): string | null {
  if (o.mode !== "on") return "the automatic send is OFF (FIX_QUEUE_AUTO_SEND) — review and send the card by hand";
  if (o.writesOff) return "portal writes are off on this copy (HUB_WRITES=off)";
  if (o.staleDay) return `the loaded pull is from ${o.staleDay} — run today's pull first`;
  if (!o.indexed) return "no index run yet — the walk is UNKNOWN";
  if (!o.items) return "nothing to send — no merchant's next step is Metadata Update or Webhook Registration";
  return null;
}
