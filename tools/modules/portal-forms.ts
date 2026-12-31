/**
 * tools/modules/portal-forms.ts — the two portal tool pages Today drives as a person would (2026-12-16, ops):
 *
 *   · /app/tools/onboarding-retrigger-step — Advertiser IDs · Onboarding Step · "Non-MCP merchant (skip live
 *     check) — subject to daily limit" · RETRIGGER STEP. The box exists only for that page and is ticked only for
 *     Enrichment Pipeline (ops: "체크박스는 Enrichment만 존재함").
 *   · /app/tools/onboarding-trigger-tests — Advertiser IDs · the trigger button. No checkbox.
 *
 * The hub does not know the request field behind the skip-live box, so it does not guess one: it fills the page's
 * own form and clicks its own button, after the review. Everything is checked first; if the page is not exactly
 * the expected form (one ID box, the named step, the named box, one send button), nothing is clicked.
 * The request the page sends is captured, so 429 (the portal's daily skip-live limit) stops the batch as any 429 does.
 * One adID per submit, so each merchant is re-decided on its own.
 */
import { PORTAL_BASE } from "./portal-host";

const BASE = PORTAL_BASE.replace(/\/$/, "");
export const RETRIGGER_STEP_PAGE = `${BASE}/app/tools/onboarding-retrigger-step`;
export const TRIGGER_TESTS_PAGE = `${BASE}/app/tools/onboarding-trigger-tests`;
/** The box on the Retrigger Step page, as the page labels it. */
export const SKIP_LIVE_RE = /skip live check/i;
/** Buttons that never send. */
const NOT_SEND_RE = /^(reset|cancel|clear|close|back)$/i;

/** What a page does — the few things Today needs from the browser. A fake in the tests; Playwright in the hub. */
export interface FormUi {
  open(url: string): Promise<void>;
  /** Visible multi-line text boxes on the page. */
  textareaCount(): Promise<number>;
  fillTextarea(text: string): Promise<void>;
  /** Pick `option` in the combobox whose name matches `label`; false when either is not there. Returns the shown value. */
  pick(label: RegExp, option: string): Promise<{ ok: boolean; shown: string }>;
  checkboxCount(label: RegExp): Promise<number>;
  setChecked(label: RegExp, on: boolean): Promise<void>;
  isChecked(label: RegExp): Promise<boolean>;
  /** Names of the visible buttons, in page order. */
  buttons(): Promise<string[]>;
  /** Click the button with this exact name and return the first POST the page sends to /portal-api/ (null = none within the wait). */
  clickAndCapture(name: string): Promise<{ status: number; url: string; body: string; json: unknown } | null>;
  close?(): Promise<void>;
}

export interface ToolFormSpec {
  page: "retrigger_step" | "trigger_tests";
  adID: string;
  /** retrigger_step only: the dropdown's label, e.g. "Enrichment Pipeline". */
  stepLabel?: string;
  /** retrigger_step only: tick the skip-live box. Refused unless stepLabel is the Enrichment Pipeline. */
  skipLive?: boolean;
}
export interface ToolFormResult {
  /** sent = the page's request answered 2xx · http = it answered otherwise · not_form = nothing clicked · no_request = clicked, no request seen */
  kind: "sent" | "http" | "not_form" | "no_request";
  status: number;
  json: unknown;
  why: string;
  /** What the page sent (for the run's evidence). */
  request?: string;
}

const isEnrichment = (label = "") => /^enrichment( pipeline)?$/i.test(label.trim());

/** The trigger button: exactly one visible button that names the page's send, never Reset / Cancel / Clear. */
export function sendButtonOf(names: string[], page: ToolFormSpec["page"]): string | null {
  const want = page === "retrigger_step" ? /^retrigger step$/i : /trigger|run|start|submit/i;
  const c = names.map(n => n.trim()).filter(n => n && !NOT_SEND_RE.test(n) && want.test(n));
  return c.length === 1 ? c[0] : null;
}

/** Fill the page and send — or say exactly why nothing was clicked. */
export async function submitToolForm(ui: FormUi, spec: ToolFormSpec): Promise<ToolFormResult> {
  const no = (why: string): ToolFormResult => ({ kind: "not_form", status: 0, json: null, why: `form not as expected: ${why} — nothing clicked` });
  if (!spec.adID.trim()) return no("no adID");
  if (spec.page === "trigger_tests" && (spec.stepLabel || spec.skipLive)) return no("the Trigger Tests page takes the IDs only");
  if (spec.page === "retrigger_step" && !spec.stepLabel) return no("no step named");
  if (spec.skipLive && !isEnrichment(spec.stepLabel)) return no(`the skip-live box is for Enrichment Pipeline only, not ${spec.stepLabel}`);
  try {
    await ui.open(spec.page === "retrigger_step" ? RETRIGGER_STEP_PAGE : TRIGGER_TESTS_PAGE);
    const boxes = await ui.textareaCount();
    if (boxes !== 1) return no(`${boxes} Advertiser ID boxes on the page, expected 1`);
    await ui.fillTextarea(spec.adID);
    if (spec.page === "retrigger_step") {
      const p = await ui.pick(/onboarding step/i, spec.stepLabel!);
      if (!p.ok || p.shown.trim().toLowerCase() !== spec.stepLabel!.trim().toLowerCase())
        return no(`the Onboarding Step list did not take "${spec.stepLabel}"${p.shown ? ` (shows "${p.shown}")` : ""}`);
    }
    const nBox = await ui.checkboxCount(SKIP_LIVE_RE);
    if (spec.skipLive) {
      if (nBox !== 1) return no(`${nBox} "skip live check" boxes, expected 1`);
      await ui.setChecked(SKIP_LIVE_RE, true);
      if (!(await ui.isChecked(SKIP_LIVE_RE))) return no(`the "skip live check" box did not stay ticked`);
    } else if (nBox) {
      // Never send a skip-live request that was not reviewed as one.
      await ui.setChecked(SKIP_LIVE_RE, false);
      if (await ui.isChecked(SKIP_LIVE_RE)) return no(`the "skip live check" box could not be unticked`);
    }
    const btn = sendButtonOf(await ui.buttons(), spec.page);
    if (!btn) return no("no single send button");
    const got = await ui.clickAndCapture(btn);
    if (!got) return { kind: "no_request", status: 0, json: null, why: `clicked ${btn}, but the page sent no request — UNKNOWN; it may be asking to confirm (nothing more clicked). Check the portal before sending again` };
    const ok = got.status >= 200 && got.status < 300;
    return { kind: ok ? "sent" : "http", status: got.status, json: got.json, request: `${got.url.replace(BASE, "")} ${got.body}`.slice(0, 300),
      why: ok ? `${btn} on the tool page — HTTP ${got.status}` : `HTTP ${got.status} from the tool page` };
  } finally { await ui.close?.().catch(() => {}); }
}

/** One form at a time: the sends share ONE work tab (2026-12-23), so two batches never fill it at once. */
let formChain: Promise<unknown> = Promise.resolve();
export function serialForm<T>(fn: () => Promise<T>): Promise<T> {
  const run = formChain.then(fn, fn);
  formChain = run.catch(() => {});
  return run;
}

/**
 * The Playwright side. Since 2026-12-23 (ops: "minimize the new windows, use the same window for all of the work") ONE
 * work tab is kept and reused for every submit — brought to the front so a person can watch — and never closed by a
 * send. A tab that was closed (by hand, or Chrome restarted) is replaced at the next send.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let workTab: any = null;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function playwrightFormUi(portalPage: any, waitMs = 20000): Promise<FormUi> {
  if (!workTab || workTab.isClosed?.()) workTab = await portalPage.context().newPage();
  const page = workTab;
  await page.bringToFront?.().catch(() => {});
  const ta = () => page.locator("textarea:visible");
  const box = (label: RegExp) => page.getByRole("checkbox", { name: label });
  return {
    async open(url) {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
      await ta().first().waitFor({ state: "visible", timeout: waitMs }).catch(() => {});
    },
    textareaCount: () => ta().count(),
    fillTextarea: text => ta().first().fill(text),
    async pick(label, option) {
      const cb = page.getByRole("combobox", { name: label });
      if ((await cb.count()) !== 1) return { ok: false, shown: "" };
      await cb.click();
      const opt = page.getByRole("option", { name: option, exact: true });   // the list's own label, e.g. "Enrichment Pipeline"
      if ((await opt.count()) !== 1) { await page.keyboard.press("Escape").catch(() => {}); return { ok: false, shown: "" }; }
      await opt.click();
      return { ok: true, shown: String(await cb.textContent() ?? "").trim() };
    },
    checkboxCount: label => box(label).count(),
    setChecked: (label, on) => box(label).setChecked(on),
    isChecked: label => box(label).isChecked(),
    buttons: async () => (await page.getByRole("button").all().then((bs: any[]) =>
      Promise.all(bs.map(async b => (await b.isVisible()) ? String(await b.getAttribute("aria-label") || await b.textContent() || "").replace(/\s+/g, " ").trim() : "")))).filter(Boolean),
    async clickAndCapture(name) {
      const resP = page.waitForResponse((r: any) => r.request().method() === "POST" && /\/api\//.test(r.url()), { timeout: waitMs }).catch(() => null);
      const exact = new RegExp(`^\\s*${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "i");
      await page.getByRole("button", { name: exact }).click();
      const r = await resP;
      if (!r) return null;
      const text = await r.text().catch(() => "");
      let json: unknown = text;
      try { json = JSON.parse(text); } catch { /* non-JSON */ }
      return { status: r.status(), url: r.url(), body: String(r.request().postData() ?? ""), json };
    },
    // Kept open: the next send reuses it (a person watches the work in one window).
    close: async () => {},
  };
}
