/**
 * tools/modules/chrome-shadow.ts — SHADOW mode for the debug Chrome (2026-12-18, ops: "is it possible to run the debug
 * browser in silent mode — a hidden way, when retrigger — so we avoid the debug browser issue with reload it" · "if signed in
 * checked then shadow mode?").
 *
 * `HUB_CHROME_HIDDEN` in hub.env (set by a person; unset = off, the visible Chrome as before; never in demo mode):
 *   headless  — Chrome with no window at all (`--headless=new`), same dedicated profile, same port.
 *   offscreen — a normal Chrome window placed off the screen (the safer choice if the sign-in refuses a headless browser).
 *
 * The rule — a hidden Chrome cannot show the  sign-in page, so the sign-in is CHECKED, never assumed:
 *   1. Launch hidden. 2. Ask the portal (`/portal-api/merchants?page=1&pageSize=1` from the hub's own tab, debug-chrome.ts):
 *      200 JSON = signed in ⇒ stays hidden. 3. Anything else ⇒ close the hidden Chrome (only one the HUB started) and open
 *      it VISIBLE on the same profile — "sign in there". 4. Every 10 s (up to 15 min) the sign-in is checked again; once
 *      signed in, and no portal call is in flight, the visible window is closed and Chrome starts hidden again.
 *   5. Signed in visibly but the HIDDEN one is refused ⇒ stop, visible, and say so (try offscreen) — never a loop.
 * A Chrome the hub did not start is never closed. Unread (Chrome not answering) is never "signed in".
 */

/* eslint-disable @typescript-eslint/no-explicit-any */
export type HiddenMode = "headless" | "offscreen";
export const hiddenMode = (): HiddenMode | null => {
  if (process.env.HUB_DEMO === "1") return null;
  const v = String(process.env.HUB_CHROME_HIDDEN ?? "").trim().toLowerCase();
  return v === "headless" || v === "offscreen" ? v : null;
};
/** Extra Chrome flags for the hidden window (none when visible). */
export function hiddenFlags(mode: HiddenMode | null): string[] {
  if (mode === "headless") return ["--headless=new", "--window-size=1366,900"];
  if (mode === "offscreen") return ["--window-position=-32000,-32000", "--window-size=1366,900"];
  return [];
}

export type ShadowState = "off" | "idle" | "starting" | "hidden" | "signing_in" | "hidden_refused" | "failed" | "manual";
export interface ShadowStatus { mode: HiddenMode | null; state: ShadowState; why: string; at: string }

export interface ShadowDeps {
  /** Is Chrome answering on its port (no attach)? */
  ready(): Promise<boolean>;
  /** true = the portal answered 200 JSON · false = it did not (sign-in wall) · null = could not ask (UNKNOWN). */
  signedIn(): Promise<boolean | null>;
  launch(hidden: boolean): void;
  /** Close a Chrome the HUB started (Browser.close). */
  close(): Promise<void>;
  /** Portal calls in flight through the hub's tab — the hidden relaunch waits for 0. */
  busy(): number;
  sleep(ms: number): Promise<void>;
  now(): number;
}

const msg: Record<ShadowState, string> = {
  off: "Shadow mode is off — the debug Chrome opens as a normal window",
  idle: "Shadow mode is on — the debug Chrome starts hidden at the next Launch Chrome (or pull)",
  starting: "Starting the debug Chrome hidden and checking the sign-in…",
  hidden: "The debug Chrome runs hidden (shadow mode) — signed in to MerchantPortal",
  signing_in: "Not signed in — the debug Chrome is open on screen: sign in to MerchantPortal there; it hides itself once signed in",
  hidden_refused: "Signed in on screen, but the portal refused the HIDDEN Chrome — it stays on screen. Try HUB_CHROME_HIDDEN=offscreen in hub.env",
  failed: "The debug Chrome did not start",
  manual: "On screen for a manual tool — manual tools never run hidden; Launch Chrome hides it again",
};

let status: ShadowStatus = { mode: null, state: "off", why: msg.off, at: "" };
let running: Promise<void> | null = null;
const set = (state: ShadowState, mode: HiddenMode | null, extra = "") => { status = { mode, state, why: msg[state] + extra, at: new Date().toISOString() }; };
// Live-checked 2026-12-19: before the first launch the status read "off" with the mode ON — now "idle", with the mode.
export const shadowStatus = (): ShadowStatus => {
  const m = hiddenMode();
  if (!m) return { mode: null, state: "off", why: msg.off, at: "" };
  return status.state === "off" ? { mode: m, state: "idle", why: msg.idle, at: "" } : status;
};

async function waitReady(d: ShadowDeps, ms: number): Promise<boolean> {
  const end = d.now() + ms;
  while (d.now() < end) { if (await d.ready()) return true; await d.sleep(500); }
  return false;
}

/**
 * Start (or keep) the debug Chrome in shadow mode. One at a time; a second call while one runs joins it.
 * `opts.watchMs` bounds the wait for a sign-in on screen (default 15 min); `pollMs` its interval (10 s).
 */
export function shadowLaunch(d: ShadowDeps, mode: HiddenMode, opts: { watchMs?: number; pollMs?: number } = {}): Promise<void> {
  if (running) return running;
  // Said at once, so the route's reply (sent before this finishes) already reads "starting", never the old state.
  set("starting", mode);
  running = (async () => {
    const watchMs = opts.watchMs ?? 15 * 60_000, pollMs = opts.pollMs ?? 10_000;
    if (await d.ready()) {
      // Already running (started earlier, maybe by a person) — never closed; only its sign-in is reported.
      const s = await d.signedIn();
      set(s === true ? "hidden" : "signing_in", mode, s === true ? " (already running)" : s === null ? " — the sign-in could not be read (UNKNOWN)" : "");
      if (s !== false) return;
      // A Chrome the hub did not start, signed out: it is the person's window — nothing is closed or relaunched.
      return;
    }
    set("starting", mode);
    d.launch(true);
    if (!(await waitReady(d, 20_000))) { set("failed", mode, " (no answer on its port in 20 s)"); return; }
    if ((await d.signedIn()) === true) { set("hidden", mode); return; }
    // Not signed in (or unreadable): show it so a person can sign in.
    await d.close();
    await waitGone(d);
    d.launch(false);
    if (!(await waitReady(d, 20_000))) { set("failed", mode, " (the visible window did not answer in 20 s)"); return; }
    set("signing_in", mode);
    const end = d.now() + watchMs;
    while (d.now() < end) {
      await d.sleep(pollMs);
      if ((await d.signedIn()) !== true) continue;
      // Signed in: wait until no portal call is in flight, then hide it.
      while (d.busy() > 0) await d.sleep(1000);
      await d.close();
      await waitGone(d);
      d.launch(true);
      if ((await waitReady(d, 20_000)) && (await d.signedIn()) === true) { set("hidden", mode); return; }
      // The hidden one is refused although the visible one was signed in: back on screen, and stop.
      await d.close(); await waitGone(d); d.launch(false); await waitReady(d, 20_000);
      set("hidden_refused", mode);
      return;
    }
    set("signing_in", mode, ` — still not signed in after ${Math.round(watchMs / 60000)} min; launch again once signed in`);
  })().catch(e => { set("failed", mode, ` (${String((e as any)?.message ?? e).slice(0, 160)})`); }).finally(() => { running = null; });
  return running;
}

async function waitGone(d: ShadowDeps): Promise<void> {
  for (let i = 0; i < 20; i++) { if (!(await d.ready())) return; await d.sleep(500); }
}

/**
 * A manual tool (Final / Script / Follow-up email, Ready for Merchant, the Script send) put the debug Chrome ON SCREEN
 * (2026-12-23, ops: "Final Email and Script Email send is not working … all manual tools should not be headless").
 * Only the status changes here; nothing re-hides Chrome until a person presses Launch Chrome.
 */
export function markShownForManual(tool: string): void {
  const m = hiddenMode();
  if (m) set("manual", m, ` (${tool})`);
}

/** For the unit tests only. */
export function _resetShadow(): void { status = { mode: null, state: "off", why: msg.off, at: "" }; running = null; }
