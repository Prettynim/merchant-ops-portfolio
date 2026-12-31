/**
 * tools/modules/cdp-raw.ts — talk to ONE tab of the shared debug Chrome over its own websocket.
 *
 * Why not Playwright's connectOverCDP: the debug Chrome carries Gemini (`chrome://glic`)
 * targets, and connectOverCDP hangs in target discovery against them (measured 2026-11-18:
 * 30 s and 90 s timeouts after "ws connected" — Load Live on the Ready for Merchant tab
 * loaded nothing). A single page target's websocket never touches the other targets.
 * Needs Node 22+ (global WebSocket).
 *
 * Uses the debug Chrome's HTTP endpoints (`/json/list`, `/json/new`, `/json/close/<id>`) to
 * find/open a page target, then speaks the Chrome DevTools Protocol (CDP) JSON-RPC over that
 * one target's websocket. Callers: rfm-offwaitlist.ts (Ready for Merchant — Analytics admin
 * page) and discussion-scraper.ts (its live MerchantPortal pull), i.e. the tools that hung on
 * connectOverCDP.
 * Exports: CdpTab (open · attachOrOpen · send · eval · fetchJson · navigate · insertText · close).
 */

import { cdpUrl } from "./portal";

/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * One page target of the debug Chrome, driven over its own CDP websocket.
 * `owned` = we opened the tab (close() removes it) vs attached to the user's tab (close()
 * only drops the socket). Native JS dialogs (alert/confirm) are auto-answered with
 * `acceptDialogs` — default false = dismiss — and the last dialog text is kept in `lastDialog`
 * so a caller can read what the page said (e.g. a confirm before a send).
 */
export class CdpTab {
  private ws: any; private seq = 0;   // seq = CDP request id counter
  /** In-flight requests: CDP id → resolver. Responses are matched back by id. */
  private pending = new Map<number, (d: any) => void>();
  private closed = false;
  /** Event listeners by CDP method (on()). */
  private listeners = new Map<string, Set<(p: any) => void>>();
  /** false once the websocket closed or errored — a caller (debug-chrome.ts) then opens a new tab. */
  get alive(): boolean { return !this.closed; }
  acceptDialogs = false;
  lastDialog = "";
  private constructor(private base: string, private targetId: string, readonly owned: boolean) {}

  /**
   * Open the websocket for target `t`, wire the message router, enable the Page domain
   * (needed for dialog events). Rejects after 15s if the socket never opens.
   */
  private static async connect(base: string, t: { id: string; webSocketDebuggerUrl: string }, owned: boolean): Promise<CdpTab> {
    const WS = (globalThis as any).WebSocket;
    if (!WS) throw new Error(`this Node (${process.version}) has no global WebSocket — Node 22+ is required`);
    const tab = new CdpTab(base, t.id, owned);
    tab.ws = new WS(t.webSocketDebuggerUrl);
    await new Promise<void>((res, rej) => {
      const to = setTimeout(() => rej(new Error("tab websocket did not open in 15s")), 15_000);
      tab.ws.onopen = () => { clearTimeout(to); res(); };
      tab.ws.onerror = (e: any) => { clearTimeout(to); rej(new Error("tab websocket error: " + (e?.message ?? e))); };
    });
    // A socket that closes fails everything in flight AT ONCE (2026-12-18) — each used to wait out its own timeout.
    const die = () => { tab.closed = true; for (const [, f] of tab.pending) f({ error: { message: "the Chrome tab closed (socket gone)" } }); tab.pending.clear(); };
    tab.ws.onclose = die;
    tab.ws.onerror = die;
    // Router: a message with an `id` is a reply to send(); one with a `method` is an event.
    tab.ws.onmessage = (m: any) => {
      const d = JSON.parse(String(m.data));
      if (d.id && tab.pending.has(d.id)) { tab.pending.get(d.id)!(d); tab.pending.delete(d.id); return; }
      if (d.method) for (const f of tab.listeners.get(d.method) ?? []) { try { f(d.params); } catch { /* a listener never breaks the router */ } }
      // A dialog blocks the page's JS until answered — answer it at once, or every later
      // Runtime.evaluate would hang until its timeout.
      if (d.method === "Page.javascriptDialogOpening") {
        tab.lastDialog = String(d.params?.message ?? "");
        tab.send("Page.handleJavaScriptDialog", { accept: tab.acceptDialogs }).catch(() => {});
      }
    };
    await tab.send("Page.enable");
    return tab;
  }

  /** Open a NEW tab of our own on `url`. close() removes it. */
  static async open(url: string): Promise<CdpTab> {
    const base = cdpUrl().replace(/\/$/, "");
    // Recent Chrome requires PUT for /json/new (GET is refused).
    const r = await fetch(`${base}/json/new?${encodeURI(url)}`, { method: "PUT" });
    if (!r.ok) throw new Error(`debug Chrome refused a new tab: HTTP ${r.status}`);
    return CdpTab.connect(base, await r.json() as any, true);
  }

  /** Attach to an existing page whose URL contains `urlPart`, else open one on `fallbackUrl`.
   *  An attached (not owned) tab is never navigated away or closed by close(). */
  static async attachOrOpen(urlPart: string, fallbackUrl: string): Promise<CdpTab> {
    const base = cdpUrl().replace(/\/$/, "");
    const list = await (await fetch(`${base}/json/list`)).json() as any[];
    // Only real pages with a free debugger socket (a target already attached elsewhere has none).
    const t = list.find(x => x.type === "page" && String(x.url).includes(urlPart) && x.webSocketDebuggerUrl);
    return t ? CdpTab.connect(base, t, false) : CdpTab.open(fallbackUrl);
  }

  /**
   * One CDP command. Resolves with `result`, rejects with the protocol error message or
   * "<method> timed out" after `ms` (the pending entry is dropped, so a late reply is ignored).
   */
  send(method: string, params: object = {}, ms = 30_000): Promise<any> {
    return new Promise((res, rej) => {
      if (this.closed) { rej(new Error(`${method}: the Chrome tab closed (socket gone)`)); return; }
      const id = ++this.seq;
      const to = setTimeout(() => { this.pending.delete(id); rej(new Error(`${method} timed out`)); }, ms);
      this.pending.set(id, d => { clearTimeout(to); d.error ? rej(new Error(d.error.message)) : res(d.result); });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  /**
   * Evaluate a JS expression in the page and return its value (JSON-serialisable values only —
   * returnByValue). Promises are awaited. A page-side exception throws "page script failed: …";
   * `undefined` comes back when the expression yields nothing serialisable.
   */
  async eval<T>(expr: string, ms = 30_000): Promise<T> {
    const r = await this.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }, ms);
    if (r?.exceptionDetails) throw new Error("page script failed: " + (r.exceptionDetails.exception?.description ?? r.exceptionDetails.text));
    return r?.result?.value as T;
  }

  /** GET a same-origin JSON URL from INSIDE the page (the portal authorises through the SPA).
   *  `null` = not 200 JSON. */
  async fetchJson(url: string, ms = 30_000): Promise<any | null> {
    // JSON.stringify(url) embeds the URL as a safe JS string literal in the evaluated source.
    // Every failure (non-200, bad JSON, timeout, page error) collapses to null — UNKNOWN.
    return this.eval(`(async () => {
      try { const r = await fetch(${JSON.stringify(url)}, { credentials: "include" });
        if (r.status !== 200) return null; return await r.json(); } catch { return null; }
    })()`, ms).catch(() => null);
  }

  /** Listen for a CDP event (e.g. "Network.requestWillBeSent"); returns the unsubscribe. */
  on(method: string, f: (params: any) => void): () => void {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method)!.add(f);
    return () => { this.listeners.get(method)?.delete(f); };
  }
  /** Bring this tab to the front of its window (a person can watch it work). */
  bringToFront() { return this.send("Page.bringToFront").catch(() => {}); }

  /** Start a navigation; resolves when Chrome accepts it, NOT when the page has loaded. */
  navigate(url: string) { return this.send("Page.navigate", { url }); }
  /** Type text into whatever element has focus (as an IME commit — no key events per char). */
  insertText(text: string) { return this.send("Input.insertText", { text }); }

  /** Close the socket; also close the tab when we opened it (`owned`). Never throws. */
  async close() {
    this.closed = true;
    try { this.ws.close(); } catch { /* gone */ }
    if (this.owned) await fetch(`${this.base}/json/close/${this.targetId}`).catch(() => {});
  }
}
