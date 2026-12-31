/**
 * probe-reuse.ts — reuse a recent storefront verdict instead of opening the store again (2026-12-29, ops: "Blocked on
 * Safety take long … can we minimize"). Live: the Closed* Blocked on Safety check opened ~1,100 stores per part, 4 at a
 * time, and ran 167 in an hour on a low-memory PC — every pull re-opened every store although a closed store rarely
 * changes from one day to the next.
 *
 * Used by every AUTOMATIC storefront check after a pull (Closed* · Store suspects · JS Unknown); a check a person starts
 * by ticking stores always opens them.
 *
 * Rule: a store checked in the last `STORE_CHECK_REUSE_DAYS` (default 7; 0 = off) with a DECIDED verdict (ACCESSIBLE ·
 * INACCESSIBLE) for the SAME url keeps that verdict and its original `probedAt` (so every age stays honest). REVIEW is
 * never reused — it is UNKNOWN, and only a new look can settle it. Reused rows say so in `reason`. PURE except
 * `loadProbeCache` / `saveProbeCache`, which read and write one JSON file on THIS PC (never the shared folder).
 */
import * as fs from "fs";
import * as path from "path";
import type { StorefrontProbe } from "./accessibility";

export const PROBE_REUSE_DAYS_DEFAULT = 7;
export const REUSED_PREFIX = "Reused — checked";

/** `STORE_CHECK_REUSE_DAYS` from hub.env: a whole number ≥ 0; blank / unreadable ⇒ the default. */
export function probeReuseDays(raw: string | undefined = process.env.STORE_CHECK_REUSE_DAYS): number {
  const n = Number(String(raw ?? "").trim());
  return String(raw ?? "").trim() !== "" && Number.isFinite(n) && n >= 0 ? Math.floor(n) : PROBE_REUSE_DAYS_DEFAULT;
}

export type ProbeCache = Record<string, StorefrontProbe>;   // adID (lower case) → last decided verdict

const ageDays = (iso: string, now: Date): number => {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? (now.getTime() - t) / 86_400_000 : Infinity;   // undated ⇒ never fresh
};

/** Which targets keep a recent verdict and which must be opened again. */
export function splitByCache(targets: { adID: string; url: string }[], cache: ProbeCache, days: number, now = new Date()):
  { reused: Map<string, StorefrontProbe>; toProbe: { adID: string; url: string }[] } {
  const reused = new Map<string, StorefrontProbe>();
  const toProbe: { adID: string; url: string }[] = [];
  for (const t of targets) {
    const c = days > 0 ? cache[t.adID.toLowerCase()] : undefined;
    const fresh = c && (c.verdict === "ACCESSIBLE" || c.verdict === "INACCESSIBLE") && c.url === t.url
      && ageDays(c.probedAt, now) >= 0 && ageDays(c.probedAt, now) <= days;
    if (fresh) {
      const why = c.reason.startsWith(REUSED_PREFIX) ? c.reason : `${REUSED_PREFIX} ${c.probedAt.slice(0, 10)} (within ${days} d, not opened again)${c.reason ? ` — ${c.reason}` : ""}`;
      reused.set(t.adID, { ...c, adID: t.adID, reason: why });
    } else toProbe.push(t);
  }
  return { reused, toProbe };
}

/** The cache after a check: new DECIDED verdicts replace old ones; REVIEW drops the entry; entries past `days` go. */
export function updateCache(cache: ProbeCache, got: Map<string, StorefrontProbe>, days: number, now = new Date()): ProbeCache {
  const next: ProbeCache = {};
  for (const [k, v] of Object.entries(cache)) if (ageDays(v.probedAt, now) <= Math.max(days, 1)) next[k] = v;
  for (const [ad, p] of got) {
    if (p.reason.startsWith(REUSED_PREFIX)) continue;            // a reused row is already in the cache, unchanged
    if (p.verdict === "ACCESSIBLE" || p.verdict === "INACCESSIBLE") next[ad.toLowerCase()] = p;
    else delete next[ad.toLowerCase()];
  }
  return next;
}

export function loadProbeCache(file: string): ProbeCache {
  try { const j = JSON.parse(fs.readFileSync(file, "utf8")); return j && typeof j === "object" ? j as ProbeCache : {}; }
  catch { return {}; }
}

export function saveProbeCache(file: string, cache: ProbeCache): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(cache));
  fs.renameSync(tmp, file);
}
