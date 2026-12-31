/**
 * tools/portal-tool-discovery.ts — READ-ONLY map of the MerchantPortal ops tool pages (2026-12-10, PR A).
 *
 * For each /app/tools/<page>: opens it in the debug Chrome (its own tab), reads the rendered
 * form (headings · labels · inputs · <select> options · buttons) and greps the page's own JS
 * bundles for `/portal-api/...` paths and step-key-like string arrays. It NEVER clicks, types or
 * submits — the output is what the queue UI (PR B–E) will be built against.
 *
 *   npx ts-node --transpile-only --project tools/tsconfig.json tools/portal-tool-discovery.ts [outFile]
 */
import * as fs from "fs";
import { CdpTab } from "./modules/cdp-raw";
import { PORTAL_BASE } from "./modules/portal-host";

const PAGES = [
  "onboarding-retrigger-step",
  "bulk-status-change",
  "pre-onboarding-check",
  "onboarding-summary-batch-check",
  // Bug Fixing RE-RUN TEST (ops, 2026-12-15): Today links to it; its API is still to be read from the form.
  "onboarding-trigger-tests",
];

// Runs inside the page: the visible form, nothing else.
const READ_FORM = `(() => {
  const vis = el => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
  const txt = el => (el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('placeholder') || '').trim().slice(0, 200);
  return {
    title: document.title,
    url: location.href,
    headings: [...document.querySelectorAll('h1,h2,h3,h4,legend')].filter(vis).map(txt),
    labels: [...document.querySelectorAll('label')].filter(vis).map(txt),
    inputs: [...document.querySelectorAll('input,textarea')].filter(vis).map(e => ({ tag: e.tagName, type: e.type, name: e.name, id: e.id,
      placeholder: e.placeholder, accept: e.accept || '', aria: e.getAttribute('aria-label') || '' })),
    selects: [...document.querySelectorAll('select')].map(s => ({ name: s.name, id: s.id, aria: s.getAttribute('aria-label') || '',
      options: [...s.options].map(o => ({ value: o.value, text: o.text.trim() })) })),
    comboboxes: [...document.querySelectorAll('[role=combobox],[role=listbox],[aria-haspopup=listbox]')].filter(vis).map(txt),
    buttons: [...document.querySelectorAll('button,[role=button],input[type=submit]')].filter(vis).map(txt).filter(Boolean),
    text: document.body.innerText.slice(0, 4000),
    scripts: [...document.scripts].map(s => s.src).filter(Boolean),
  };
})()`;

// Endpoints whose request shape the queues need (PR B–E).
const CONTEXT_TERMS = [
  "/portal-api/bulk-status-change", "/portal-api/merchants/retrigger-onboarding-step", "/portal-api/merchants/batch-onboarding-summaries",
  "/portal-api/submit_job", "/portal-api/upload_dataset", "/portal-api/store-analyzer/pre-onboarding/results",
  "/portal-api/store-analyzer/job-status", "/portal-api/merchants/clear-safety-block", "/portal-api/merchants/retrigger-client-config",
];

// Runs inside the page (same origin): pull each bundle and grep it. Read-only GETs of static JS.
const GREP_BUNDLES = (srcs: string[]) => `(async () => {
  const out = { api: {}, stepArrays: [], statuses: [], context: {} };
  for (const src of ${JSON.stringify(srcs)}) {
    let js = ''; try { js = await (await fetch(src)).text(); } catch { continue; }
    // The code around each endpoint the queues will call — its request shape.
    for (const term of ${JSON.stringify(CONTEXT_TERMS)}) {
      let i = -1, n = 0;
      while ((i = js.indexOf(term, i + 1)) >= 0 && n++ < 3)
        (out.context[term] = out.context[term] || []).push(js.slice(Math.max(0, i - 700), i + 900));
    }
    for (const m of js.matchAll(/["'\`](\\/api\\/[A-Za-z0-9_\\-\\/{}$.]+)["'\`]/g)) out.api[m[1]] = (out.api[m[1]] || 0) + 1;
    // Arrays / objects that mention onboarding step keys — the retrigger dropdown's likely source.
    for (const m of js.matchAll(/[\\[{][^\\[\\]{}]{0,1500}(ProductIngestion|MilvusProductIndexCreation|CollectionIngestion)[^\\[\\]{}]{0,1500}[\\]}]/g))
      if (out.stepArrays.length < 30) out.stepArrays.push(m[0].slice(0, 3000));
    for (const m of js.matchAll(/[\\[{][^\\[\\]{}]{0,800}"Blocked on Merchant"[^\\[\\]{}]{0,800}[\\]}]/g))
      if (out.statuses.length < 10) out.statuses.push(m[0].slice(0, 2000));
  }
  return out;
})()`;

async function main() {
  const outFile = process.argv[2] || "portal-tools.json";
  const result: Record<string, unknown> = {};
  let bundlesDone = false;
  for (const page of PAGES) {
    const url = `${PORTAL_BASE.replace(/\/$/, "")}/app/tools/${page}`;
    const tab = await CdpTab.open(url);
    try {
      // SPA: wait until the route renders something beyond the shell (max ~30s).
      let form: any = null;
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 1000));
        form = await tab.eval<any>(READ_FORM).catch(() => null);
        if (form && (form.buttons.length > 2 || form.inputs.length || form.selects.length) && form.text.length > 200) break;
      }
      // Give lazy dropdown data a moment, then read again.
      await new Promise(r => setTimeout(r, 3000));
      form = await tab.eval<any>(READ_FORM).catch(() => form);
      result[page] = form;
      // The bundles are shared by every route — grep them once.
      if (!bundlesDone && form?.scripts?.length) {
        result["_bundles"] = await tab.eval<any>(GREP_BUNDLES(form.scripts), 120_000).catch(e => ({ error: String(e) }));
        bundlesDone = true;
      }
      console.log(`${page}: ${form?.title ?? "?"} · ${form?.inputs?.length ?? 0} inputs · ${form?.selects?.length ?? 0} selects · ${form?.buttons?.length ?? 0} buttons`);
    } finally {
      await tab.close();
    }
  }
  fs.writeFileSync(outFile, JSON.stringify(result, null, 2));
  console.log(`→ ${outFile}`);
}

main().catch(e => { console.error(e); process.exit(1); });
