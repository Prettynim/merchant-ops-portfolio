/**
 * tests/probe-reuse.spec.ts
 *
 * The Closed* Blocked on Safety storefront check reuses a verdict from the last STORE_CHECK_REUSE_DAYS (2026-12-29, ops:
 * "Blocked on Safety take long … can we minimize"). Pins: only DECIDED verdicts for the same url are reused, REVIEW and
 * stale / undated ones are opened again, the original date is kept, and the cache file round-trips in a temp dir.
 *
 * Pure logic + a temp dir — no browser, no network. Run with: npm run test:unit
 */
import { test, expect } from "@playwright/test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { probeReuseDays, splitByCache, updateCache, loadProbeCache, saveProbeCache, REUSED_PREFIX,
  PROBE_REUSE_DAYS_DEFAULT, type ProbeCache } from "../tools/modules/probe-reuse";
import type { StorefrontProbe } from "../tools/modules/accessibility";

const NOW = new Date("2026-12-29T12:00:00Z");
const probe = (adID: string, verdict: StorefrontProbe["verdict"], probedAt: string, url = `https://example.invalid`): StorefrontProbe => ({
  adID, url, verdict, reason: `${verdict} reason`, evidence: "", observed: "", screenshot: "", finalUrl: "", pageTitle: "",
  httpStatus: "", probedAt });
const t = (adID: string, url = `https://example.invalid`) => ({ adID, url });

test.describe("store check reuse", () => {
  test("days: default 7, 0 turns it off, junk is the default", () => {
    expect(probeReuseDays(undefined)).toBe(PROBE_REUSE_DAYS_DEFAULT);
    expect(probeReuseDays("")).toBe(7);
    expect(probeReuseDays("0")).toBe(0);
    expect(probeReuseDays("3")).toBe(3);
    expect(probeReuseDays("-1")).toBe(7);
    expect(probeReuseDays("abc")).toBe(7);
  });

  test("only a decided verdict for the same url within the window is reused", () => {
    const cache: ProbeCache = {
      a: probe("a", "INACCESSIBLE", "2026-12-27T10:00:00Z"),
      b: probe("b", "ACCESSIBLE", "2026-12-28T10:00:00Z"),
      c: probe("c", "REVIEW", "2026-12-28T10:00:00Z"),          // UNKNOWN — always opened again
      d: probe("d", "INACCESSIBLE", "2026-12-10T10:00:00Z"),    // too old
      e: probe("e", "INACCESSIBLE", "2026-12-28T10:00:00Z", "https://example.invalid"),
      f: probe("f", "INACCESSIBLE", ""),                        // undated — never fresh
    };
    const { reused, toProbe } = splitByCache(["a", "b", "c", "d", "e", "f", "g"].map(x => t(x)), cache, 7, NOW);
    expect([...reused.keys()].sort()).toEqual(["a", "b"]);
    expect(toProbe.map(x => x.adID)).toEqual(["c", "d", "e", "f", "g"]);
    const a = reused.get("a")!;
    expect(a.verdict).toBe("INACCESSIBLE");
    expect(a.probedAt).toBe("2026-12-27T10:00:00Z");           // the original date, so ages stay honest
    expect(a.reason.startsWith(REUSED_PREFIX)).toBe(true);
    expect(a.reason).toContain("2026-12-27");
  });

  test("0 days reuses nothing", () => {
    const cache: ProbeCache = { a: probe("a", "INACCESSIBLE", "2026-12-29T10:00:00Z") };
    expect(splitByCache([t("a")], cache, 0, NOW).toProbe).toHaveLength(1);
  });

  test("adID match is case-insensitive", () => {
    const cache: ProbeCache = { abc: probe("abc", "ACCESSIBLE", "2026-12-28T10:00:00Z", "https://example.invalid") };
    expect(splitByCache([t("ABC", "https://example.invalid")], cache, 7, NOW).reused.size).toBe(1);
  });

  test("update: new decided verdicts in, REVIEW drops the entry, old ones pruned, reused rows unchanged", () => {
    const cache: ProbeCache = {
      old: probe("old", "INACCESSIBLE", "2026-12-01T10:00:00Z"),
      keep: probe("keep", "ACCESSIBLE", "2026-12-27T10:00:00Z"),
      gone: probe("gone", "ACCESSIBLE", "2026-12-27T10:00:00Z"),
    };
    const reusedKeep = { ...cache.keep, reason: `${REUSED_PREFIX} 2026-12-27 — x` };
    const got = new Map<string, StorefrontProbe>([
      ["keep", reusedKeep],
      ["gone", probe("gone", "REVIEW", "2026-12-29T11:00:00Z")],
      ["New", probe("New", "INACCESSIBLE", "2026-12-29T11:00:00Z")],
    ]);
    const next = updateCache(cache, got, 7, NOW);
    expect(Object.keys(next).sort()).toEqual(["keep", "new"]);
    expect(next.keep.reason).toBe("ACCESSIBLE reason");
  });

  test("cache file round-trips; a missing or broken file reads empty", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "probe-reuse-"));
    try {
      const file = path.join(dir, "sub", "store-check-cache.json");
      expect(loadProbeCache(file)).toEqual({});
      const c: ProbeCache = { a: probe("a", "ACCESSIBLE", "2026-12-28T10:00:00Z") };
      saveProbeCache(file, c);
      expect(loadProbeCache(file)).toEqual(c);
      fs.writeFileSync(file, "{not json");
      expect(loadProbeCache(file)).toEqual({});
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

test("wiring: the three automatic checks reuse; a check a person ticks always opens the store", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "tools", "modules", "mcp-validation.ts"), "utf8");
  for (const what of ["Closed* Blocked on Safety", "Store suspects", "JS Unknown"])
    expect(src).toContain(`probeWithReuse(`.concat(what === "Closed* Blocked on Safety" ? "closedTargets" : "targets", `, "${what}")`));
  const ws = src.slice(src.indexOf('lastCheck = checkStart("store_check"'));
  expect(ws.slice(0, 400)).toContain("await probeStorefronts(targets");
});
