import { test, expect } from "@playwright/test";
import { sendStep, RETRIGGER_STEP_API, type FireDeps } from "../tools/modules/fix-walk";
import { serialForm } from "../tools/modules/portal-forms";

// 2026-12-23 (ops: "single/bulk retrigger that i can monitor … use the same window for all of the work").
const deps = (o: Partial<FireDeps>): FireDeps => ({ post: async () => ({ ok: true, status: 200, json: {} }), ...o } as unknown as FireDeps);

test("sendStep: off ⇒ the API; on ⇒ the Retrigger Step page with the dropdown's own label", async () => {
  const posted: unknown[] = [], forms: unknown[] = [];
  const submitForm = async (spec: unknown) => { forms.push(spec); return { kind: "sent" as const, status: 200, json: {}, why: "ok" }; };
  const post = async (url: string, body: object) => { posted.push([url, body]); return { ok: true, status: 200, json: {} }; };
  await sendStep(deps({ post, submitForm }), "sample-store.example", "MetadataUpdate");
  expect(posted).toEqual([[RETRIGGER_STEP_API, { advertiserId: "sample-store.example", stepKey: "MetadataUpdate" }]]);
  expect(forms).toHaveLength(0);
  const r = await sendStep(deps({ post, submitForm, viaToolPage: true }), "sample-store.example", "MetadataUpdate");
  expect(forms).toEqual([{ page: "retrigger_step", adID: "sample-store.example", stepLabel: "Metadata Update" }]);
  expect(r).toMatchObject({ ok: true, status: 200, via: "tool page" });
  expect(posted).toHaveLength(1);
});

test("sendStep on the tool page: HTTP answers kept; no request ⇒ 0 (MAY have landed); not the form ⇒ -1, nothing clicked", async () => {
  const f = (x: any) => deps({ viaToolPage: true, submitForm: async () => x });
  expect(await sendStep(f({ kind: "http", status: 429, json: { e: 1 }, why: "" }), "a", "ClientConfig")).toMatchObject({ ok: false, status: 429 });
  expect(await sendStep(f({ kind: "no_request", status: 0, json: null, why: "clicked" }), "a", "ClientConfig")).toMatchObject({ ok: false, status: 0 });
  expect(await sendStep(f({ kind: "not_form", status: 0, json: null, why: "2 boxes" }), "a", "ClientConfig")).toMatchObject({ ok: false, status: -1 });
  // A key the page has no option for still goes by the API.
  let api = 0;
  await sendStep(deps({ viaToolPage: true, submitForm: async () => { throw new Error("no"); }, post: async () => { api++; return { ok: true, status: 200, json: {} }; } }), "a", "NotAStep");
  expect(api).toBe(1);
});

test("serialForm: one form at a time in the shared work tab, in order, a failure never blocks the next", async () => {
  const log: string[] = [];
  const job = (n: string, ms: number, fail = false) => serialForm(async () => { log.push(`start ${n}`); await new Promise(r => setTimeout(r, ms)); log.push(`end ${n}`); if (fail) throw new Error(n); return n; });
  const all = await Promise.allSettled([job("a", 20, true), job("b", 5), job("c", 1)]);
  expect(log).toEqual(["start a", "end a", "start b", "end b", "start c", "end c"]);
  expect(all.map(x => x.status)).toEqual(["rejected", "fulfilled", "fulfilled"]);
});
