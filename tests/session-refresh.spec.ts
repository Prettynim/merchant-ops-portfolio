import { test, expect } from "@playwright/test";
import { refreshHubSession, resetSessionRefresh } from "../tools/modules/debug-chrome";
import { portalFetchJson } from "../tools/modules/portal";

// 2026-12-23 (ops): "sign in usually never expired. sometimes i had to refresh it without re-sign in" — a pull failed
// "Brand list fetch failed (HTTP 401)", and the same pull worked a minute later. The hub reloads ITS tab once and asks again.

test.beforeEach(() => resetSessionRefresh());

const fakeTab = (afterReload: number[]) => {
  const log: string[] = []; let reloaded = false, i = 0;
  return { log, tab: async () => ({ eval: async <T,>(e: string): Promise<T> => {
    if (e === "location.reload()") { reloaded = true; log.push("reload"); return undefined as T; }
    if (e === "location.href") return "https://example.invalid" as T;
    log.push("probe"); return (reloaded ? afterReload[Math.min(i++, afterReload.length - 1)] : 401) as T;
  } }) };
};
const clock = () => { let t = 0; return { now: () => t, sleep: async (ms: number) => { t += ms; } }; };

test("refreshHubSession: one reload, then the brand list is asked until it answers 200", async () => {
  const f = fakeTab([401, 200]); const c = clock();
  expect(await refreshHubSession({ tab: f.tab, ...c, limitMs: 10_000 })).toBe(true);
  expect(f.log.filter(x => x === "reload")).toHaveLength(1);
});

test("refreshHubSession: still 401 after the limit ⇒ false; not repeated inside the cool-down", async () => {
  const f = fakeTab([401]); const c = clock();
  expect(await refreshHubSession({ tab: f.tab, ...c, limitMs: 5000 })).toBe(false);
  const g = fakeTab([200]);
  expect(await refreshHubSession({ tab: g.tab, now: () => c.now() + 1000, sleep: c.sleep })).toBe(false);
  expect(g.log).toHaveLength(0);
});

test("portalFetchJson: a 401 refreshes the HUB's tab once and asks again; a page without refreshSession is never reloaded", async () => {
  let n = 0, refreshes = 0;
  const hub = { evaluate: async () => (n++ === 0 ? { status: 401, json: null } : { status: 200, json: { items: [1] } }),
    refreshSession: async () => { refreshes++; return true; } };
  expect(await portalFetchJson(hub, "https://example.invalid")).toEqual({ items: [1] });
  expect(refreshes).toBe(1);
  // A user's tab (classic attach): no refreshSession ⇒ nothing reloaded, the 401 stays a failure.
  const user = { evaluate: async () => ({ status: 401, json: null }) };
  expect(await portalFetchJson(user, "https://example.invalid")).toBeNull();
});
