/**
 * tools/modules/form-tab.ts — the portal tool pages driven in the hub's OWN work tab over its own CDP websocket
 * (2026-12-24, live: "Trigger the tests" failed twice "browserType.connectOverCDP: Timeout 20000ms exceeded" with the hub
 * idle). Playwright's connectOverCDP attaches to EVERY target of the debug Chrome and waits on each; one busy or odd tab
 * (a user's tab, Gemini, an address-bar popup) holds it. A single page target's websocket (cdp-raw.ts) never touches the
 * other tabs — the hub's reads already go that way (debug-chrome.ts v2).
 *
 * ONE work tab, opened by the hub on the portal, kept open, reused for every form send and brought to the front so a
 * person can watch (ops 2026-12-23: "use the same window for all of the work"). A tab closed by hand is replaced.
 *
 * Implements portal-forms.ts's FormUi with the same checks (one ID box, the named step, the named box, one send button);
 * submitToolForm still decides everything. The page's own POST is captured from the Network domain.
 */
import { CdpTab } from "./cdp-raw";
import type { FormUi } from "./portal-forms";

let work: CdpTab | null = null;
let opening: Promise<CdpTab> | null = null;

/** The hub's work tab, (re)opened on `url` when it is gone. */
async function workTab(url: string): Promise<CdpTab> {
  if (work && work.alive) return work;
  if (opening) return opening;
  opening = (async () => {
    const t = await CdpTab.open(url);
    await t.send("Network.enable").catch(() => {});
    work = t;
    return t;
  })().finally(() => { opening = null; });
  return opening;
}
/** Drop the work tab (a test, or a reset from the dock). */
export async function dropWorkTab(): Promise<void> { const t = work; work = null; if (t) await t.close().catch(() => {}); }

/** In-page helpers, injected with every call (the page reloads between sends). Visible = has a box on screen. */
const HELPERS = `
  const vis = e => { if (!e) return false; const r = e.getBoundingClientRect(); const cs = getComputedStyle(e);
    return r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && cs.display !== "none"; };
  const txt = e => String(e?.textContent ?? "").replace(/\\s+/g, " ").trim();
  const nameOf = e => {
    const al = e.getAttribute("aria-label"); if (al) return al.trim();
    const lb = e.getAttribute("aria-labelledby");
    if (lb) { const t = lb.split(/\\s+/).map(id => txt(document.getElementById(id))).filter(Boolean).join(" "); if (t) return t; }
    if (e.id) { const l = document.querySelector('label[for="' + CSS.escape(e.id) + '"]'); if (l) return txt(l); }
    const wrap = e.closest("label"); if (wrap) return txt(wrap);
    return "";
  };
  const boxes = re => [...document.querySelectorAll('input[type=checkbox],[role=checkbox]')].filter(e => {
    const n = nameOf(e) || txt(e.closest("label") || e.parentElement); return new RegExp(re.s, re.f).test(n); });
  const combos = re => [...document.querySelectorAll('[role=combobox],select')].filter(e => vis(e) && new RegExp(re.s, re.f).test(nameOf(e)));
  const buttons = () => [...document.querySelectorAll('button,[role=button]')].filter(vis);
  const center = e => { e.scrollIntoView({ block: "center" }); const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; };
`;
const reArg = (re: RegExp) => JSON.stringify({ s: re.source, f: re.flags.replace("g", "") });
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function mouseClick(t: CdpTab, at: { x: number; y: number } | null | undefined): Promise<boolean> {
  if (!at) return false;
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"])
    await t.send("Input.dispatchMouseEvent", { type, x: at.x, y: at.y, button: "left", clickCount: 1 });
  return true;
}

/** A FormUi on the hub's work tab. `waitMs` bounds every wait (form load, option list, the page's request). */
export async function cdpFormUi(url0: string, waitMs = 20000): Promise<FormUi> {
  const t = await workTab(url0);
  const ev = <T>(body: string, ms = 15000) => t.eval<T>(`(() => { ${HELPERS} ${body} })()`, ms);
  return {
    async open(url) {
      await t.bringToFront();
      await t.navigate(url);
      await sleep(500);
      const end = Date.now() + waitMs;
      while (Date.now() < end) {
        const ok = await ev<boolean>(`return document.readyState !== "loading" && [...document.querySelectorAll("textarea")].some(vis);`, 5000).catch(() => false);
        if (ok) return;
        await sleep(400);
      }
    },
    textareaCount: () => ev<number>(`return [...document.querySelectorAll("textarea")].filter(vis).length;`),
    async fillTextarea(text) {
      // React reads the native setter + an input event (what Playwright's fill() does).
      await ev(`const e = [...document.querySelectorAll("textarea")].filter(vis)[0];
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(e, ${JSON.stringify(text)});
        e.dispatchEvent(new Event("input", { bubbles: true })); e.dispatchEvent(new Event("change", { bubbles: true })); return true;`);
    },
    async pick(label, option) {
      const at = await ev<{ x: number; y: number } | null>(`const c = combos(${reArg(label)}); return c.length === 1 ? center(c[0]) : null;`);
      if (!at) return { ok: false, shown: "" };
      await mouseClick(t, at);   // a MUI select opens on mousedown — a real mouse event, not el.click()
      const end = Date.now() + 5000;
      let opt: { x: number; y: number } | null = null;
      while (Date.now() < end && !opt) {
        opt = await ev<{ x: number; y: number } | null>(`const o = [...document.querySelectorAll('[role=option]')].filter(e => vis(e) && txt(e) === ${JSON.stringify(option)});
          return o.length === 1 ? center(o[0]) : null;`).catch(() => null);
        if (!opt) await sleep(200);
      }
      if (!opt) { await t.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }).catch(() => {}); return { ok: false, shown: "" }; }
      await mouseClick(t, opt);
      await sleep(300);
      const shown = await ev<string>(`const c = combos(${reArg(label)}); return c.length === 1 ? (c[0].tagName === "SELECT" ? c[0].selectedOptions[0]?.text ?? "" : txt(c[0])) : "";`).catch(() => "");
      return { ok: true, shown: String(shown ?? "").trim() };
    },
    checkboxCount: label => ev<number>(`return boxes(${reArg(label)}).length;`),
    async setChecked(label, on) {
      await ev(`const b = boxes(${reArg(label)})[0]; if (!b) return false;
        const cur = b.tagName === "INPUT" ? b.checked : b.getAttribute("aria-checked") === "true";
        if (cur !== ${on ? "true" : "false"}) b.click(); return true;`);
      await sleep(150);
    },
    isChecked: label => ev<boolean>(`const b = boxes(${reArg(label)})[0]; return !!b && (b.tagName === "INPUT" ? b.checked : b.getAttribute("aria-checked") === "true");`),
    buttons: () => ev<string[]>(`return buttons().map(b => (b.getAttribute("aria-label") || txt(b)).trim()).filter(Boolean);`),
    async clickAndCapture(name) {
      let reqId = "", reqUrl = "", body = "", status = 0;
      let done!: (v: boolean) => void;
      const finished = new Promise<boolean>(r => { done = r; });
      const offs = [
        t.on("Network.requestWillBeSent", p => {
          if (reqId || p?.request?.method !== "POST" || !/\/api\//.test(String(p?.request?.url ?? ""))) return;
          reqId = p.requestId; reqUrl = String(p.request.url); body = String(p.request.postData ?? "");
        }),
        t.on("Network.responseReceived", p => { if (p?.requestId === reqId) status = Number(p.response?.status ?? 0); }),
        t.on("Network.loadingFinished", p => { if (p?.requestId === reqId) done(true); }),
        t.on("Network.loadingFailed", p => { if (p?.requestId === reqId) done(true); }),
      ];
      try {
        const exact = name.trim();
        const at = await ev<{ x: number; y: number } | null>(`const b = buttons().filter(b => (b.getAttribute("aria-label") || txt(b)).trim().toLowerCase() === ${JSON.stringify(exact.toLowerCase())});
          return b.length === 1 ? center(b[0]) : null;`);
        if (!at) return null;
        await mouseClick(t, at);
        const ok = await Promise.race([finished, sleep(waitMs).then(() => false)]);
        if (!ok || !reqId) return null;
        let text = "";
        try { const r = await t.send("Network.getResponseBody", { requestId: reqId }, 10000);
          text = r?.base64Encoded ? Buffer.from(String(r.body), "base64").toString("utf8") : String(r?.body ?? ""); } catch { /* no body */ }
        let json: unknown = text;
        try { json = JSON.parse(text); } catch { /* non-JSON */ }
        return { status, url: reqUrl, body, json };
      } finally { for (const off of offs) off(); }
    },
    // Kept open: the next send reuses it.
    close: async () => {},
  };
}
