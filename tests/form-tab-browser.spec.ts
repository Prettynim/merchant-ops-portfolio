/**
 * tests/form-tab-browser.spec.ts — the tool-page sends in the hub's OWN work tab (form-tab.ts), end to end, hermetic.
 * 2026-12-24 (live): "Trigger the tests" failed "browserType.connectOverCDP: Timeout 20000ms exceeded" with the hub idle.
 * A fake portal with the two tool pages (an MUI-like dropdown that opens on mouse-down, the skip-live box, the send
 * button) + a headless Chromium on its OWN debug port (never 9222). A user's tab spinning JavaScript must not hold a send.
 */
import { test, expect, chromium, type Browser } from "@playwright/test";
import * as http from "http";
import type { AddressInfo } from "net";

const DEBUG_PORT = 9341;
let server: http.Server, browser: Browser, portal = "";
const posts: { url: string; body: string }[] = [];

const PAGE = (kind: "step" | "tests") => `<!doctype html><html><body>
<h1>${kind === "step" ? "Retrigger Onboarding Step" : "Trigger Tests"}</h1>
<label>Advertiser IDs<textarea id="ids"></textarea></label>
${kind === "step" ? `<span id="lbl">Onboarding Step</span><div id="cb" role="combobox" aria-labelledby="lbl" tabindex="0" style="border:1px solid;padding:4px;width:200px">Select…</div>
<ul id="menu" role="listbox" style="display:none"><li role="option">Metadata Update</li><li role="option">Client Config</li><li role="option">Enrichment Pipeline</li></ul>
<label><input type="checkbox" id="skip"> Non-MCP merchant (skip live check) — subject to daily limit</label>` : ""}
<button id="reset">Reset</button><button id="go">${kind === "step" ? "Retrigger Step" : "Trigger Tests"}</button>
<script>
  let step = "";
  const cb = document.getElementById("cb"), menu = document.getElementById("menu");
  if (cb) {
    cb.addEventListener("mousedown", () => { menu.style.display = "block"; });   // MUI opens on mousedown, not click
    for (const li of menu.children) li.addEventListener("click", () => { step = li.textContent; cb.textContent = step; menu.style.display = "none"; });
  }
  document.getElementById("go").addEventListener("click", async () => {
    const ids = document.getElementById("ids").value.split(/\\n/).filter(Boolean);
    const r = await fetch("/portal-api/${kind === "step" ? "brands/retrigger-onboarding-step" : "brands/trigger-tests"}", { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ ids, step, skip: !!document.getElementById("skip")?.checked }) });
    await r.text();
  });
</script></body></html>`;

test.describe.configure({ mode: "serial" });
// The tool-page URL is fixed when portal-forms first loads (another spec in this worker may have set another portal):
// every open() is pointed at THIS fake portal.
async function ui(url: string) {
  const { cdpFormUi } = require("../tools/modules/form-tab") as typeof import("../tools/modules/form-tab");
  const at = (u: string) => u.replace(/^https?:\/\/[^/]+/, portal);
  const f = await cdpFormUi(at(url), 8000);
  return { ...f, open: (u: string) => f.open(at(u)) };
}
test.beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = ""; req.on("data", c => body += c);
    req.on("end", () => {
      const u = new URL(req.url ?? "/", "https://example.invalid");
      if (u.pathname === "/app/tools/onboarding-retrigger-step") { res.writeHead(200, { "content-type": "text/html" }); res.end(PAGE("step")); return; }
      if (u.pathname === "/app/tools/onboarding-trigger-tests") { res.writeHead(200, { "content-type": "text/html" }); res.end(PAGE("tests")); return; }
      if (req.method === "POST" && u.pathname.startsWith("/portal-api/")) { posts.push({ url: u.pathname, body }); res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true })); return; }
      res.writeHead(404); res.end();
    });
  });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  portal = `https://example.invalid) as AddressInfo).port}`;
  process.env.MERCHANTPORTAL_BASE_URL = portal;
  process.env.PORTAL_CDP_URL = `https://example.invalid`;
  browser = await chromium.launch({ args: [`--remote-debugging-port=${DEBUG_PORT}`] });
});
test.afterAll(async () => {
  const ft = require("../tools/modules/form-tab") as typeof import("../tools/modules/form-tab");
  await ft.dropWorkTab();
  await browser?.close();
  server?.close();
});

test("Retrigger Step page: the step picked from the dropdown, the box unticked, one POST captured — in ONE reused tab", async () => {
  const { submitToolForm, RETRIGGER_STEP_PAGE } = require("../tools/modules/portal-forms") as typeof import("../tools/modules/portal-forms");
  const { cdpFormUi } = require("../tools/modules/form-tab") as typeof import("../tools/modules/form-tab");
  const before = (await (await fetch(`https://example.invalid`)).json() as any[]).filter(t => t.type === "page").length;
  const r1 = await submitToolForm(await ui(RETRIGGER_STEP_PAGE), { page: "retrigger_step", adID: "sample-store.example", stepLabel: "Metadata Update" });
  expect(r1).toMatchObject({ kind: "sent", status: 200 });
  expect(JSON.parse(posts.at(-1)!.body)).toEqual({ ids: ["sample-store.example"], step: "Metadata Update", skip: false });
  // Skip-live on Enrichment Pipeline: the box ticked.
  const r2 = await submitToolForm(await ui(RETRIGGER_STEP_PAGE), { page: "retrigger_step", adID: "sample-store.example", stepLabel: "Enrichment Pipeline", skipLive: true });
  expect(r2.kind).toBe("sent");
  expect(JSON.parse(posts.at(-1)!.body)).toEqual({ ids: ["sample-store.example"], step: "Enrichment Pipeline", skip: true });
  const after = (await (await fetch(`https://example.invalid`)).json() as any[]).filter(t => t.type === "page").length;
  expect(after).toBe(before + 1);   // one work tab, reused
});

test("Trigger Tests while a user's tab spins JavaScript: the send still goes (no global attach)", async () => {
  const user = await (await browser.newContext()).newPage();
  void user.evaluate(() => { const end = Date.now() + 20000; while (Date.now() < end) { /* busy */ } }).catch(() => {});
  const { submitToolForm, TRIGGER_TESTS_PAGE } = require("../tools/modules/portal-forms") as typeof import("../tools/modules/portal-forms");
  const { cdpFormUi } = require("../tools/modules/form-tab") as typeof import("../tools/modules/form-tab");
  const t0 = Date.now();
  const r = await submitToolForm(await ui(TRIGGER_TESTS_PAGE), { page: "trigger_tests", adID: "sample-store.example" });
  expect(r).toMatchObject({ kind: "sent", status: 200 });
  expect(posts.at(-1)!.url).toBe("/portal-api/merchants/trigger-tests");
  expect(Date.now() - t0).toBeLessThan(15000);
});

test("a step the dropdown does not offer: nothing clicked", async () => {
  const { submitToolForm, RETRIGGER_STEP_PAGE } = require("../tools/modules/portal-forms") as typeof import("../tools/modules/portal-forms");
  const { cdpFormUi } = require("../tools/modules/form-tab") as typeof import("../tools/modules/form-tab");
  const n = posts.length;
  const r = await submitToolForm(await ui(RETRIGGER_STEP_PAGE), { page: "retrigger_step", adID: "sample-store.example", stepLabel: "Not A Step" });
  expect(r.kind).toBe("not_form");
  expect(posts.length).toBe(n);
});
