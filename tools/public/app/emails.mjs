// Redesign Phase 3b-3 — Merchant emails (classic 📧 Email Tools), the PURE part: paste hygiene, the derived wave,
// and filing a pasted Analytics error. The same rules as hub.html's emCanonId / emParseIds / emCutBatch /
// emExcludeFromError and email-ledger.ts (§6 paste footgun · raw commas, never %2C). No DOM, no fetch.

const HEADER_RE = /^(ad ?ids?|advertiser ?ids?|domains?|stores?|urls?|brands?)$/;
/** One pasted token → a canonical adID ('' when it is not one). `https-` is a legal adID prefix, not a scheme. */
export function canonId(tok) {
  let s = String(tok ?? "")
    .replace(/[​-‍⁠﻿]/g, "")
    .replace(/^\s*(?:[-*•>]+\s+|\d{1,3}[.)]\s+)/, "")
    .trim()
    .replace(/^["'<([]+/, "").replace(/["'>)\]]+$/, "")
    .replace(/[.,;:|]+$/, "")
    .trim()
    .toLowerCase();
  if (!s) return "";
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/^www\./, "").split(/[/?#]/)[0];
  if (!s || !/[a-z]/.test(s) || HEADER_RE.test(s)) return "";
  return s;
}
/** Raw paste → de-duplicated canonical adIDs; a pasted tool URL is unwrapped through its ?adIds= list. */
export function parseIds(raw) {
  const text = String(raw ?? "").replace(/https?:\/\/[^\s,;|]+/gi, u => {
    const m = /[?&]adids=([^&#]*)/i.exec(u);
    return m ? ` ${decodeURIComponent(m[1].replace(/\+/g, " "))} ` : u;
  });
  return [...new Set(text.split(/[\s,;|]+/).map(canonId).filter(Boolean))];
}

/** The listed ids the ledger has NO entry for. An unread ledger answers null — UNKNOWN, never "everyone". */
export function pendingOf(queue, ledger) {
  if (!ledger?.ok) return null;
  return queue.filter(d => !ledger.sent.has(d) && !ledger.rejected.has(d));
}
/** Up to `size` ids, never past `maxUrl` characters of URL (Analytics 431s on long headers). */
export function cutBatch(list, base, size, maxUrl) {
  const out = [];
  let len = `${base}?adIds=`.length;
  for (const d of list) {
    if (out.length >= size) break;
    const add = d.length + (out.length ? 1 : 0);
    if (len + add > maxUrl) break;
    out.push(d); len += add;
  }
  return out;
}
/** Every remaining wave (first one = the current batch). [] when the ledger is unread. */
export function wavesOf(queue, ledger, base, size, maxUrl) {
  let rest = pendingOf(queue, ledger);
  if (!rest) return [];
  const out = [];
  while (rest.length && out.length < 1000) {
    const b = cutBatch(rest, base, size, maxUrl);
    if (!b.length) break;
    out.push(b); rest = rest.slice(b.length);
  }
  return out;
}
/** Raw commas — Analytics does not accept %2C-encoded separators. */
export const urlOf = (base, batch) => `${base}?adIds=${batch.join(",")}`;

/**
 * Files a pasted Analytics error: only ids of THIS batch can match (whole token). A line saying
 * "already sent for:" ⇒ sent; any other line naming them ("No project found for:" …) ⇒ rejected.
 */
export function fileError(text, batch) {
  const toks = s => new Set(String(s).replace(/[​-‍⁠﻿]/g, "").toLowerCase().split(/[^a-z0-9._-]+/).map(t => t.replace(/^[._-]+|[._-]+$/g, "")).filter(Boolean));
  const all = toks(text);
  const named = batch.filter(d => all.has(d));
  const sentIds = new Set();
  for (const line of String(text).split(/\n/).filter(l => /already sent for:/i.test(l))) {
    const t = toks(line);
    named.forEach(d => { if (t.has(d)) sentIds.add(d); });
  }
  return { sent: named.filter(d => sentIds.has(d)), rejected: named.filter(d => !sentIds.has(d)) };
}
