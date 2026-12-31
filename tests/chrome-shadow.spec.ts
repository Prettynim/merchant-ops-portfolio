/**
 * tests/chrome-shadow.spec.ts — shadow mode for the debug Chrome (chrome-shadow.ts), 2026-12-18.
 * Ops: "is it possible to run the debug browser hidden when retriggering…" · "if signed in checked then shadow mode?".
 * A fake Chrome (deps) — no browser, no portal. Pins: hidden only when the sign-in is CHECKED · not signed in ⇒ on screen ·
 * signed in later ⇒ hidden again, never during a portal call · the hidden one refused ⇒ on screen and STOP (no loop) ·
 * a Chrome the hub did not start is never closed · off by default, never in demo.
 */
import { test, expect } from "@playwright/test";
import { shadowLaunch, shadowStatus, hiddenMode, hiddenFlags, _resetShadow, type ShadowDeps } from "../tools/modules/chrome-shadow";

/** A fake Chrome: `signIn(visible)` decides what the portal answers for a hidden / visible window. */
function fakeChrome(o: { up?: boolean; signedHidden?: (n: number) => boolean | null; signedVisible?: (n: number) => boolean | null; busy?: number[] } = {}) {
  let up = !!o.up, hidden: boolean | null = up ? null : null, t = 0, checks = 0;
  const log: string[] = [];
  const busy = [...(o.busy ?? [])];
  const deps: ShadowDeps = {
    ready: async () => up,
    signedIn: async () => { checks++; const f = hidden ? o.signedHidden : o.signedVisible; const v = f ? f(checks) : null; log.push(`check:${hidden ? "hidden" : "visible"}=${v}`); return v; },
    launch: h => { up = true; hidden = h; log.push(h ? "launch:hidden" : "launch:visible"); },
    close: async () => { up = false; log.push("close"); },
    busy: () => (busy.length ? busy.shift()! : 0),
    sleep: async ms => { t += ms; },
    now: () => t,
  };
  return { deps, log };
}

test.beforeEach(() => { _resetShadow(); process.env.HUB_CHROME_HIDDEN = "headless"; delete process.env.HUB_DEMO; });
test.afterAll(() => { delete process.env.HUB_CHROME_HIDDEN; });

test("signed in ⇒ it stays hidden; nothing is shown", async () => {
  const c = fakeChrome({ signedHidden: () => true });
  await shadowLaunch(c.deps, "headless");
  expect(c.log).toEqual(["launch:hidden", "check:hidden=true"]);
  expect(shadowStatus().state).toBe("hidden");
});

test("not signed in ⇒ on screen to sign in; once signed in (and no portal call running) it hides itself", async () => {
  // Visible checks: 2nd and 3rd say no, 4th says yes; the hidden one after it is signed in.
  const c = fakeChrome({ signedHidden: n => n !== 1, signedVisible: n => n >= 4, busy: [2, 1] });
  // the very first hidden check (n = 1) is false — not signed in
  await shadowLaunch(c.deps, "headless", { pollMs: 10_000 });
  expect(c.log).toEqual(["launch:hidden", "check:hidden=false", "close", "launch:visible",
    "check:visible=false", "check:visible=false", "check:visible=true", "close", "launch:hidden", "check:hidden=true"]);
  expect(shadowStatus().state).toBe("hidden");
});

test("an UNREAD sign-in is never 'signed in' — it is shown on screen", async () => {
  const c = fakeChrome({ signedHidden: () => null, signedVisible: () => null });
  await shadowLaunch(c.deps, "headless", { watchMs: 30_000, pollMs: 10_000 });
  expect(c.log.slice(0, 4)).toEqual(["launch:hidden", "check:hidden=null", "close", "launch:visible"]);
  expect(shadowStatus()).toMatchObject({ state: "signing_in" });
  expect(shadowStatus().why).toContain("still not signed in after");
});

test("signed in on screen but the HIDDEN Chrome is refused ⇒ back on screen and STOP — never a loop", async () => {
  const c = fakeChrome({ signedHidden: () => false, signedVisible: () => true });
  await shadowLaunch(c.deps, "headless", { pollMs: 1000 });
  expect(c.log).toEqual(["launch:hidden", "check:hidden=false", "close", "launch:visible", "check:visible=true",
    "close", "launch:hidden", "check:hidden=false", "close", "launch:visible"]);
  expect(shadowStatus().state).toBe("hidden_refused");
  expect(shadowStatus().why).toContain("HUB_CHROME_HIDDEN=offscreen");
});

test("a Chrome already running (maybe the person's) is never closed or relaunched — only its sign-in is reported", async () => {
  const c = fakeChrome({ up: true, signedVisible: () => false });
  await shadowLaunch(c.deps, "headless");
  expect(c.log).toEqual(["check:visible=false"]);
  expect(shadowStatus().state).toBe("signing_in");
});

test("two launches at once run ONE shadow start", async () => {
  const c = fakeChrome({ signedHidden: () => true });
  await Promise.all([shadowLaunch(c.deps, "headless"), shadowLaunch(c.deps, "headless")]);
  expect(c.log.filter(l => l.startsWith("launch"))).toEqual(["launch:hidden"]);
});

test("on but not launched yet reads IDLE with its mode (never 'off'); a launch reads 'starting' at once", async () => {
  expect(shadowStatus()).toMatchObject({ mode: "headless", state: "idle" });
  const c = fakeChrome({ signedHidden: () => true });
  const p = shadowLaunch(c.deps, "headless");
  expect(shadowStatus().state).toBe("starting");
  await p;
  expect(shadowStatus().state).toBe("hidden");
});

test("off by default and in demo mode; the flags of each mode", () => {
  delete process.env.HUB_CHROME_HIDDEN; expect(hiddenMode()).toBeNull(); expect(shadowStatus().state).toBe("off");
  process.env.HUB_CHROME_HIDDEN = "offscreen"; expect(hiddenMode()).toBe("offscreen");
  process.env.HUB_DEMO = "1"; expect(hiddenMode()).toBeNull(); delete process.env.HUB_DEMO;
  process.env.HUB_CHROME_HIDDEN = "yes please"; expect(hiddenMode()).toBeNull();
  expect(hiddenFlags("headless")).toContain("--headless=new");
  expect(hiddenFlags("offscreen")).toContain("--window-position=-32000,-32000");
  expect(hiddenFlags(null)).toEqual([]);
});
