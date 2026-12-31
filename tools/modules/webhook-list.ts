/**
 * tools/modules/webhook-list.ts
 *
 * Webhooks for a PASTED adID list (2026-10-14, ops): "copy and paste the lists and check the
 * webhook and trigger". The Merchant Fixer could only reach webhooks through a whole segment
 * audit; this answers the same question for exactly the merchants pasted.
 *
 * Pure logic — the portal calls live in merchant-fixer.ts (`/mf/webhooks/*`), which owns the
 * CDP session and the ledger. The verdict per merchant is `classifyWebhookResult()`, the SAME
 * function the MCP tab and the fixer's segment audit read (§5).
 *
 *   registered · missing · unknown · na
 *
 * UNKNOWN is never folded into either side (§0): a batch that failed, an adID the portal did
 * not answer for, or a Shopify 401/502 is `unknown` — and is NEVER registered. Only `missing`,
 * re-read immediately before the write, is fired.
 *
 * Flow (driven by merchant-fixer.ts): parseAdIdList(pasted text) → portal check →
 * webhookRows() (one row per id) → registerPlan() (who fires, who is skipped and why) →
 * noConfigGate() per merchant before each POST (§2c "No configurations found…") →
 * register → re-check (WhRow.after). webhookCounts() feeds the tab's tiles.
 * Pinned by tests/webhook-no-config.spec.ts and tests/webhook-store-signal.spec.ts.
 */

import { classifyWebhookResult, webhookStoreSignal, type WebhookVerdict } from "./product-index";

/**
 * Webhooks are Shopify-only — the portal answers "non-Shopify platform" for everything else.
 * Reads the adID alone (substring "myshopify.com"), which is the one platform an adID CAN
 * prove (§6); a Shopify store whose adID is a custom domain therefore reads non-Shopify here.
 */
export const isShopifyAd = (adID: string) => adID.toLowerCase().includes("myshopify.com");

/**
 * Canonicalise a pasted list (§6): URLs, BOM, U+200B, bullets and table junk all land on the
 * first token. `https-` is a legal adID PREFIX, not a scheme, so only `https://` is stripped.
 * Lower-cased before the de-dup — the portal matches adIDs case-insensitively.
 */
export function parseAdIdList(text: string): { ids: string[]; duplicates: number } {
  // Split on whitespace, commas, semicolons and pipes (pasted table rows / CSV).
  const raw = String(text ?? "").split(/[\s,;|]+/)
    // Remove invisible BOM / zero-width chars, then leading bullets/dashes/quotes and trailing quotes.
    .map(s => s.replace(/[﻿​-‍]/g, "").replace(/^[•\-*"'\s]+|["'\s]+$/g, "").trim())
    // "https://example.invalid" → "sample-store.example" (scheme + path cut).
    .map(s => s.replace(/^https?:\/\//i, "").replace(/\/.*$/, "").toLowerCase())
    .filter(Boolean);
  // Set keeps first-seen order; `duplicates` is reported so the UI can say "N duplicates removed".
  const ids = [...new Set(raw)];
  return { ids, duplicates: raw.length - ids.length };
}

/** One pasted merchant's webhook state, as shown on the fixer's webhook list and its export. */
export interface WhRow {
  adID: string;
  /** registered · missing · unknown · na (non-Shopify). Only `missing` is ever written. */
  verdict: WebhookVerdict;
  /** Why — the missing webhook names, the portal's error, or why it is UNKNOWN. Never blank. */
  detail: string;
  /** Last time the hub registered webhooks for this merchant (ledger) — "" = no record. */
  lastRegistered: string;
  /** Outcome of a register call, when one was made. */
  register?: { ok: boolean; detail: string };
  /** Verdict re-read AFTER the register call — the proof it took. */
  after?: WebhookVerdict;
  /** webhookStoreSignal() — "" when none. A hint that the store is gone, never a verdict. */
  storeSignal?: string;
}

/**
 * Turn the portal's `operation:"missing"` results for the asked ids into one row per id.
 * An id with no result row is UNKNOWN with the reason — never registered, never clean.
 * `failed` = ids whose batch errored (HTTP / timeout), named so the row says so.
 */
export function webhookRows(
  ids: string[],
  results: unknown[],
  failed: Map<string, string>,
  lastRegistered: (adID: string) => string = () => "",
): WhRow[] {
  // Index the portal's results by lower-cased adID (both key spellings seen in the wild).
  // Results for ids nobody asked for are harmless: only `ids` are looked up below.
  const byAd = new Map<string, unknown>();
  for (const r of results) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ad = String((r as any)?.advertiserId ?? (r as any)?.advertiser_id ?? "").toLowerCase();
    if (ad) byAd.set(ad, r);
  }
  // Order of checks matters: N/A first (never asked), then a failed request (UNKNOWN with the
  // HTTP reason), then "no result row" (UNKNOWN), and only then the portal's own answer.
  return ids.map(adID => {
    const base = { adID, lastRegistered: lastRegistered(adID) };
    if (!isShopifyAd(adID)) return { ...base, verdict: "na" as const, detail: "Non-Shopify (unknown) — webhooks are Shopify-only, not checked" };
    if (failed.has(adID))   return { ...base, verdict: "unknown" as const, detail: `UNKNOWN — check failed: ${failed.get(adID)}` };
    const r = byAd.get(adID);
    if (!r) return { ...base, verdict: "unknown" as const, detail: "UNKNOWN — the portal returned no result for this adID (typo, or not a MerchantPortal merchant?)" };
    // THE shared verdict (§5) — never re-derived here.
    const c = classifyWebhookResult(r);
    // "Never blank": fall back to a sentence, or to the verdict word itself.
    const detail = c.detail || (c.verdict === "registered" ? "all webhooks registered" : c.verdict);
    // Store-gone / re-auth HINT read off the error text (§2c "A webhook error can say the STORE
    // is gone"); appended to the detail with ⚠, the verdict is unchanged.
    const storeSignal = webhookStoreSignal(c.verdict, detail);
    return { ...base, verdict: c.verdict, detail: storeSignal ? `${detail} — ⚠ ${storeSignal}` : detail, storeSignal };
  });
}

/**
 * Who a register run fires: `missing` only. Everything else is named, never dropped.
 * Returns `fire` (adIDs to POST) and `skip` (adID + reason). The no-config gate and the
 * pre-write re-read happen later in merchant-fixer.ts, so `fire` is a candidate list, not a promise.
 */
export function registerPlan(rows: WhRow[]): { fire: string[]; skip: { adID: string; reason: string }[] } {
  const fire: string[] = [], skip: { adID: string; reason: string }[] = [];
  for (const r of rows) {
    if (r.verdict === "missing") fire.push(r.adID);
    else skip.push({ adID: r.adID, reason:
      r.verdict === "registered" ? "already registered"
      : r.verdict === "na" ? "non-Shopify — webhooks N/A"
      : `UNKNOWN is never written — ${r.detail}` });
  }
  return { fire, skip };
}

/**
 * "No configurations found for the advertiser" on the Onboarding tab (2026-10-20, ops) — the
 * portal holds no config for this merchant, so a webhook register has nothing to bind to.
 * Webhooks are NEVER fired for it; the merchant is held and reported, by name, with the
 * portal's sentence verbatim.
 *
 *   found   — the sentence is somewhere in the onboarding-summary payload → hold
 *   clean   — the payload was READ and does not carry it
 *   unknown — the payload could not be read. UNKNOWN is never an invitation to write (§0).
 */
// Matches e.g. `No configurations found for the advertiser sample-store.example` and the
// singular / "were" / "this" variants; captures up to 160 trailing chars, stopping at a quote,
// backslash or newline so the match stays inside one JSON string value of the stringified payload.
export const NO_CONFIG_RE = /No configurations? (?:were )?found for (?:the |this )?advertiser[^"\\\n]{0,160}/i;

/** Tri-state result of noConfigGate(): found (hold, with the verbatim sentence) · clean · unknown. */
export type NoConfigGate = { state: "found"; text: string } | { state: "clean" } | { state: "unknown" };

/**
 * Scan an onboarding-summary payload for the "no configurations" sentence, anywhere in it
 * (the whole object is stringified, so no field path is assumed).
 * @param summary the parsed payload; null / undefined / a primitive = not read ⇒ `unknown`.
 */
export function noConfigGate(summary: unknown): NoConfigGate {
  // Not an object ⇒ we did not read a payload ⇒ UNKNOWN, which holds the write.
  if (summary === null || summary === undefined || typeof summary !== "object") return { state: "unknown" };
  let s: string;
  try { s = JSON.stringify(summary); } catch { return { state: "unknown" }; }
  const m = NO_CONFIG_RE.exec(s);
  return m ? { state: "found", text: m[0].trim() } : { state: "clean" };
}

/** Count rows per verdict; every verdict key is present (0 included) so a tile never reads blank. */
export function webhookCounts(rows: WhRow[]): Record<WebhookVerdict, number> {
  const c: Record<WebhookVerdict, number> = { registered: 0, missing: 0, unknown: 0, na: 0 };
  for (const r of rows) c[r.verdict]++;
  return c;
}
