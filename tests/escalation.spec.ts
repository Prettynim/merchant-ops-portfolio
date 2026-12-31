/**
 * tests/escalation.spec.ts — an Engineering error from Who Fixes It, escalated to ADO + Teams (escalation.ts, 2026-12-24,
 * ops: "esclation to create the ADO or update on specific Team Channel"). Review then send; the same error again is a
 * COMMENT on the existing work item, never a duplicate; a merchant not read in this pull is never "cleared".
 * No network: fetch is a fake, the store is a temp file.
 */
import { test, expect } from "@playwright/test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { escalationConfig, escalationDrafts, escalationKey, adoRequest, teamsRequest, sendEscalation,
  loadEscalations, saveEscalations, type EscalationStore } from "../tools/modules/escalation";
import type { WhoRow } from "../tools/modules/who-fixes";

const row = (adIDs: string[], o: Partial<WhoRow> = {}): WhoRow => ({ who: "engineering", whoLabel: "ENGINEERING — Rayhan Shikder (Enrichment)",
  contact: "Rayhan Shikder (Enrichment)", help: "VectorIndex storage validation failed — engineering checks the storage config",
  signature: "VectorIndex request failed. Status code: BadRequest, Response: Failed to validate storage resources",
  sample: "VectorIndex request failed. Status code: BadRequest, Response: Failed to validate storage resources",
  steps: ["Trigger Indexer From Enrichment"], merchants: adIDs.length, onToday: 0, byState: { "Merchant Testing": adIDs.length },
  adIDs, verdict: "Ours", kind: "VectorIndex storage validation failed", ...o });
const ENV = { ESCALATE_ADO_ORG: "org", ESCALATE_ADO_PROJECT: "Proj X", ESCALATE_ADO_PAT: "pat", ESCALATE_TEAMS_WEBHOOK: "https://example.invalid" };
const read = (...a: string[]) => new Set(a.map(x => x.toLowerCase()));

function fakeFetch(answers: Array<{ ok: boolean; status: number; body: string }>) {
  const calls: Array<{ url: string; init: { method: string; headers: Record<string, string>; body: string } }> = [];
  const f = async (url: string, init: { method: string; headers: Record<string, string>; body: string }) => {
    calls.push({ url, init }); const a = answers.shift() ?? { ok: true, status: 200, body: "{}" };
    return { ok: a.ok, status: a.status, text: async () => a.body };
  };
  return { f, calls };
}

test("config: a half-set target is OFF and named; nothing read from hub.env is guessed", () => {
  expect(escalationConfig({}).missing).toEqual(["ESCALATE_ADO_ORG", "ESCALATE_ADO_PROJECT", "ESCALATE_ADO_PAT", "ESCALATE_TEAMS_WEBHOOK"]);
  const c = escalationConfig({ ESCALATE_ADO_ORG: "org", ESCALATE_TEAMS_WEBHOOK: "https://example.invalid" });
  expect(c.ado).toBeNull();
  expect(c.teams).toEqual({ url: "https://example.invalid" });
  expect(escalationConfig(ENV).ado).toMatchObject({ type: "Bug", tags: "Merchant Issue Detection" });
});

test("drafts: Engineering rows only; first time = create with every adID", () => {
  const ds = escalationDrafts([row(["sample-store.example", "sample-store.example"]), row(["c"], { who: "undecided" })], {}, read("sample-store.example"), "All Processing / MT — part 1 of 7");
  expect(ds).toHaveLength(1);
  expect(ds[0]).toMatchObject({ mode: "create", merchants: 2, unchanged: false });
  expect(ds[0].title).toMatch(/^\[Merchant Issue Detection\] Trigger Indexer From Enrichment: VectorIndex request failed/);
  expect(ds[0].body).toMatch(/part 1 of 7/);
  expect(ds[0].body).toMatch(/a\.myshopify\.com\nb\.myshopify\.com/);
});

test("the same error again: an UPDATE — new, cleared (read this pull) and not read (UNKNOWN, never cleared)", () => {
  const r = row(["a", "c"]);
  const store: EscalationStore = { [escalationKey(r)]: { key: escalationKey(r), title: "t", contact: r.contact, signature: r.signature,
    adoId: 42, adoUrl: "https://example.invalid", firstAt: "2026-12-23T00:00:00Z", lastAt: "2026-12-23T00:00:00Z", sends: 1, adIDs: ["a", "b", "z"] } };
  const [d] = escalationDrafts([r], store, read("a", "b", "c"), "p");
  expect(d).toMatchObject({ mode: "update", adoId: 42, added: ["c"], cleared: ["b"], notRead: ["z"], unchanged: false });
  expect(d.body).toMatch(/not read in this pull \(UNKNOWN, not resolved\): 1/);
  // Nothing changed ⇒ unchanged (the review refuses it).
  const [same] = escalationDrafts([row(["a", "b", "z"])], store, read("a"), "p");
  expect(same.unchanged).toBe(true);
});

test("ADO request: create a Bug with Repro Steps (json-patch, PAT basic auth); update = a comment on the same item", () => {
  const cfg = escalationConfig(ENV).ado!;
  const [d] = escalationDrafts([row(["a<b>"])], {}, read(), "p");
  const q = adoRequest(d, cfg);
  expect(q.url).toBe("https://example.invalid");
  expect(q.headers["Content-Type"]).toBe("application/json-patch+json");
  expect(q.headers.Authorization).toBe("Basic " + Buffer.from(":pat").toString("base64"));
  const ops = JSON.parse(q.body) as Array<{ path: string; value: string }>;
  expect(ops.map(o => o.path)).toEqual(["/fields/System.Title", "/fields/System.Description", "/fields/System.Tags", "/fields/.VSTS.TCM.ReproSteps"]);
  expect(ops[1].value).toContain("a&lt;b&gt;");           // escaped, never raw HTML from an error text
  // A Task has no Repro Steps field.
  expect(JSON.parse(adoRequest(d, { ...cfg, type: "Task" }).body).map((o: { path: string }) => o.path)).not.toContain("/fields/.VSTS.TCM.ReproSteps");
  const u = adoRequest({ ...d, mode: "update", adoId: 42 }, cfg);
  expect(u.url).toBe("https://example.invalid");
});

test("Teams request: one Adaptive Card linking the work item", () => {
  const [d] = escalationDrafts([row(["a"])], {}, read(), "p");
  const b = JSON.parse(teamsRequest(d, "https://example.invalid", "https://example.invalid").body);
  expect(b.attachments[0].contentType).toBe("application/vnd..card.adaptive");
  expect(b.attachments[0].content.actions[0]).toMatchObject({ type: "Action.OpenUrl", url: "https://example.invalid" });
});

test("send: ADO first, its link in the Teams post, recorded so the next pull comments; a failed ADO sends no Teams post", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "esc-"));
  const file = path.join(dir, "escalations-ado.json");
  const cfg = escalationConfig(ENV);
  const [d] = escalationDrafts([row(["a", "b"])], loadEscalations(file), read(), "p");
  const ok = fakeFetch([{ ok: true, status: 200, body: JSON.stringify({ id: 77, _links: { html: { href: "https://example.invalid" } } }) }, { ok: true, status: 202, body: "" }]);
  const store = loadEscalations(file);
  const r = await sendEscalation(d, cfg, store, ok.f);
  expect(r).toMatchObject({ ok: true, ado: "created #77", teams: "posted", adoId: 77 });
  expect(ok.calls[1].init.body).toContain("https://example.invalid");
  saveEscalations(file, store);
  // Next pull: one more merchant ⇒ an update on #77, not a new item.
  const [d2] = escalationDrafts([row(["a", "b", "c"])], loadEscalations(file), read("a", "b", "c"), "p");
  expect(d2).toMatchObject({ mode: "update", adoId: 77, added: ["c"] });

  const bad = fakeFetch([{ ok: false, status: 401, body: "unauthorized" }]);
  const r2 = await sendEscalation(d2, cfg, {}, bad.f);
  expect(r2.ok).toBe(false);
  expect(r2.ado).toMatch(/^FAILED — HTTP 401/);
  expect(r2.teams).toMatch(/^NOT SENT — the ADO work item was not filed/);
  expect(bad.calls).toHaveLength(1);
  // Not set up at all ⇒ both NOT SENT with the key to set, and no request made.
  const none = fakeFetch([]);
  const r3 = await sendEscalation(d2, escalationConfig({}), {}, none.f);
  expect([r3.ado, r3.teams].every(t => /^NOT SENT — set ESCALATE_/.test(t))).toBe(true);
  expect(none.calls).toHaveLength(0);
});

test("the escalation send is review-gated and refused with writes off / sample data (route source pinned)", () => {
  const src = fs.readFileSync(path.join(__dirname, "../tools/modules/mcp-validation.ts"), "utf8");
  const send = src.slice(src.indexOf(`pathname === "/mcp/escalate/send")`), src.indexOf(`pathname === "/mcp/who-fixes"`));
  const iOff = send.indexOf("portalWritesOff()"), iDemo = send.indexOf("demoOn()"), iTake = send.indexOf(`takeReview(esReviews, body.reviewToken, "escalate", keys)`);
  const iFetch = send.indexOf("sendEscalation(");
  expect([iOff, iDemo, iTake, iFetch].every(i => i > 0)).toBe(true);
  expect(iOff < iFetch && iDemo < iFetch && iTake < iFetch).toBe(true);
  // The drafts sent are the ones the person reviewed, never rebuilt.
  expect(send).toMatch(/esReviewed\.get\(token\)/);
});
