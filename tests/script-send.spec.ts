/**
 * tests/script-send.spec.ts — ops, 2026-12-17 (item 10 of the UX review: "Hub sends after review"). The Script Email is
 * sent by the hub on Analytics's Script email page, one merchant per page, after the review — script-send.ts.
 * A fake page (no browser, no Analytics): the gates, the verdicts, and that nothing is clicked unless the page is exactly
 * the form for that one adID. SENT only on Analytics's own answer; UNKNOWN is kept and never re-sent.
 */
import { test, expect } from "@playwright/test";
import * as fs from "fs";
import * as os from "os";
import path from "path";
import { scriptPageGate, scriptTickGate, judgeScriptResult, judgeReopened, scriptSendGate, sendScriptOne, scriptUrlFor,
  loadScriptUnknown, saveScriptUnknown, SCRIPT_SEND_MAX, type ScriptPageSnap, type ScriptPage } from "../tools/modules/script-send";
import { demoRefusal } from "../tools/modules/demo-portal";
import { buildFixQueue, categorize } from "../tools/modules/mcp-validation";

const AD = "sample-store.example";
const snap = (o: Partial<ScriptPageSnap> = {}): ScriptPageSnap => ({
  url: scriptUrlFor(AD), buttons: ["All Platforms", "Export CSV", "Send Script Email", "Preview"],
  send: { text: "Send Script Email", disabled: true }, rows: [{ adID: AD, checked: false, status: "-" }],
  sent: [], failed: [], includeImages: true, text: "Script email candidates", ...o,
});

test.describe("scriptPageGate — exactly the form for this one adID, or nothing is clicked", () => {
  test("POSITIVE: the page as read live on 2026-12-17", () => {
    expect(scriptPageGate(snap(), AD)).toEqual({ kind: "ok" });
  });
  test("banners answer without a click", () => {
    expect(scriptPageGate(snap({ rows: [], text: `Script email already sent for: ${AD}` }), AD).kind).toBe("already_sent");
    expect(scriptPageGate(snap({ rows: [], text: `No project found for: ${AD}` }), AD).kind).toBe("no_project");
    // A banner naming SOMEONE ELSE is not this merchant's answer.
    expect(scriptPageGate(snap({ text: "Script email already sent for: sample-store.example" }), AD).kind).toBe("ok");
  });
  test("NEGATIVE: wrong page, wrong / extra adID, two rows, a row ticked already, no button, signed out → not_form", () => {
    const nf = (o: Partial<ScriptPageSnap>) => scriptPageGate(snap(o), AD).kind;
    expect(nf({ url: "https://example.invalid" + AD })).toBe("not_form");
    expect(nf({ url: "https://example.invalid" + AD })).toBe("not_form");
    expect(nf({ url: scriptUrlFor(`${AD},sample-store.example`) })).toBe("not_form");
    expect(nf({ rows: [] })).toBe("not_form");
    expect(nf({ rows: [{ adID: AD, checked: false, status: "-" }, { adID: "sample-store.example", checked: false, status: "-" }] })).toBe("not_form");
    expect(nf({ rows: [{ adID: "sample-store.example", checked: false, status: "-" }] })).toBe("not_form");
    expect(nf({ rows: [{ adID: AD, checked: true, status: "-" }] })).toBe("not_form");
    expect(nf({ send: null })).toBe("not_form");
    expect(nf({ buttons: ["Send Script Email", "Send Script Email"] })).toBe("not_form");
    expect(nf({ text: "Sign in to your account" })).toBe("not_form");
    expect(scriptPageGate(null, AD).kind).toBe("not_form");
  });
});

test("scriptTickGate: only this row ticked, and the button enabled", () => {
  expect(scriptTickGate(snap({ rows: [{ adID: AD, checked: true, status: "-" }], send: { text: "Send Script Email", disabled: false } }), AD).ok).toBe(true);
  expect(scriptTickGate(snap({ rows: [{ adID: AD, checked: true, status: "-" }] }), AD).ok).toBe(false);   // still disabled
  expect(scriptTickGate(snap({ send: { text: "Send Script Email", disabled: false } }), AD).ok).toBe(false); // not ticked
});

test("verdicts: Analytics's tables, then the re-opened page; anything else is UNKNOWN", () => {
  expect(judgeScriptResult(snap({ sent: [[AD, "12:01", "OK"]] }), AD)?.outcome).toBe("SENT");
  expect(judgeScriptResult(snap({ failed: [[AD, "12:01", "No admin email"]] }), AD)).toMatchObject({ outcome: "FAILED", why: expect.stringMatching(/No admin email/) });
  expect(judgeScriptResult(snap({ sent: [["sample-store.example", "12:01", "OK"]] }), AD)).toBeUndefined();
  expect(judgeReopened(snap({ rows: [], text: `Script email already sent for: ${AD}` }), AD).outcome).toBe("SENT");
  expect(judgeReopened(snap(), AD).outcome).toBe("UNKNOWN");
  expect(judgeReopened(null, AD).outcome).toBe("UNKNOWN");
});

test("scriptSendGate: re-read JS false + same state, nothing on the ledger or the UNKNOWN list", () => {
  const ok = { loadedState: "Shipped", freshState: "Shipped", freshJs: "false", ledgered: undefined, unknownAt: undefined };
  expect(scriptSendGate(ok)).toEqual({ ok: true });
  expect(scriptSendGate({ ...ok, freshJs: "true" })).toMatchObject({ ok: false, code: "refused" });
  expect(scriptSendGate({ ...ok, freshJs: "" })).toMatchObject({ ok: false, code: "refused", why: expect.stringMatching(/blank \(UNKNOWN\)/) });
  expect(scriptSendGate({ ...ok, freshState: "Blocked on Merchant" })).toMatchObject({ ok: false, code: "refused", why: expect.stringMatching(/state changed/) });
  expect(scriptSendGate({ ...ok, freshState: undefined, freshJs: undefined })).toMatchObject({ ok: false, code: "unread" });
  expect(scriptSendGate({ ...ok, ledgered: "sent at x" })).toMatchObject({ ok: false, code: "refused" });
  expect(scriptSendGate({ ...ok, unknownAt: "2026-12-17T10:00:00Z" })).toMatchObject({ ok: false, code: "refused", why: expect.stringMatching(/UNKNOWN/) });
});

// ── the driver, over a fake page ─────────────────────────────────────────────

function fakePages(script: { first: ScriptPageSnap | null; afterTick?: ScriptPageSnap; afterSend?: ScriptPageSnap | null; reopened?: ScriptPageSnap | null; throwOnSend?: boolean }) {
  const log: string[] = [];
  let opened = 0;
  const openPage = async (url: string): Promise<ScriptPage> => {
    const n = ++opened;
    log.push(`open ${url}`);
    let state: "first" | "ticked" | "sent" = "first";
    return {
      snap: async () => n > 1 ? (script.reopened ?? null) : state === "first" ? script.first : state === "ticked" ? (script.afterTick ?? null) : (script.afterSend ?? null),
      tick: async (a: string) => { log.push(`tick ${a}`); state = "ticked"; },
      clickSend: async () => { log.push("click send"); if (script.throwOnSend) throw new Error("socket closed"); state = "sent"; return ""; },
      close: async () => { log.push("close"); },
    };
  };
  return { deps: { openPage, sleep: async () => {}, loadMs: 2000, resultMs: 2000 }, log };
}
const ticked = snap({ rows: [{ adID: AD, checked: true, status: "-" }], send: { text: "Send Script Email", disabled: false } });

test.describe("sendScriptOne", () => {
  test("POSITIVE: open → tick this row → Send → Analytics lists it under Sent script emails ⇒ SENT", async () => {
    const f = fakePages({ first: snap(), afterTick: ticked, afterSend: snap({ ...ticked, sent: [[AD, "12:01", "OK"]] }) });
    const r = await sendScriptOne(AD, f.deps);
    expect(r).toMatchObject({ adId: AD, outcome: "SENT", includeImages: true });
    expect(f.log).toEqual([`open ${scriptUrlFor(AD)}`, `tick ${AD}`, "click send", "close"]);
  });
  test("a send failure keeps Analytics's reason ⇒ FAILED", async () => {
    const f = fakePages({ first: snap(), afterTick: ticked, afterSend: snap({ ...ticked, failed: [[AD, "12:01", "Project has no admins"]] }) });
    expect(await sendScriptOne(AD, f.deps)).toMatchObject({ outcome: "FAILED", detail: expect.stringMatching(/Project has no admins/) });
  });
  test("no answer in the tables → re-opened: 'already sent for' ⇒ SENT; otherwise UNKNOWN", async () => {
    const a = fakePages({ first: snap(), afterTick: ticked, afterSend: ticked, reopened: snap({ rows: [], text: `Script email already sent for: ${AD}` }) });
    expect((await sendScriptOne(AD, a.deps)).outcome).toBe("SENT");
    expect(a.log.filter(l => l.startsWith("open"))).toHaveLength(2);
    const b = fakePages({ first: snap(), afterTick: ticked, afterSend: ticked, reopened: snap() });
    expect(await sendScriptOne(AD, b.deps)).toMatchObject({ outcome: "UNKNOWN", detail: expect.stringMatching(/MAY have gone out/) });
  });
  test("NEGATIVE: not the form / already sent / no project ⇒ nothing ticked, nothing clicked", async () => {
    for (const [first, outcome] of [[snap({ rows: [] }), "NOT SENT"], [snap({ rows: [], text: `Script email already sent for: ${AD}` }), "ALREADY SENT"],
      [snap({ rows: [], text: `No project found for: ${AD}` }), "NO PROJECT"], [null, "NOT SENT"]] as const) {
      const f = fakePages({ first });
      expect((await sendScriptOne(AD, f.deps)).outcome).toBe(outcome);
      expect(f.log.some(l => l.startsWith("tick") || l === "click send")).toBe(false);
    }
  });
  test("NEGATIVE: the button stays disabled after the tick ⇒ NOT SENT, never clicked", async () => {
    const f = fakePages({ first: snap(), afterTick: snap({ rows: [{ adID: AD, checked: true, status: "-" }] }) });
    expect((await sendScriptOne(AD, f.deps)).outcome).toBe("NOT SENT");
    expect(f.log).not.toContain("click send");
  });
  test("an error AFTER the click is UNKNOWN (it may have gone out), never NOT SENT", async () => {
    const f = fakePages({ first: snap(), afterTick: ticked, throwOnSend: true });
    expect(await sendScriptOne(AD, f.deps)).toMatchObject({ outcome: "UNKNOWN" });
  });
});

test("the UNKNOWN list: missing ⇒ empty, saved ⇒ read back, corrupt ⇒ throws (never 'nothing unknown')", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "script-unknown-"));
  const f = path.join(dir, "u.json");
  expect(loadScriptUnknown(f)).toEqual({});
  saveScriptUnknown({ [AD]: { at: "2026-12-17T10:00:00Z", why: "x" } }, f);
  expect(loadScriptUnknown(f)[AD].why).toBe("x");
  fs.writeFileSync(f, "[1,2");
  expect(() => loadScriptUnknown(f)).toThrow();
});

test("wired: review token, writes-off, sample mode refuses, the card offers the reviewed send", () => {
  expect(SCRIPT_SEND_MAX).toBe(50);
  const src = fs.readFileSync(path.join(__dirname, "..", "tools", "modules", "mcp-validation.ts"), "utf8");
  const route = src.slice(src.indexOf('pathname === "/mcp/fix-queue/script"'), src.indexOf("// ── PR E: PRE-ONBOARDING CHECK"));
  expect(route).toMatch(/portalWritesOff\(\)/);
  expect(route).toMatch(/takeReview\(fqReviews, body\.reviewToken, "script_send", ids\)/);
  expect(route).toMatch(/Not on the Script Email card now/);
  expect(route.indexOf("takeReview")).toBeLessThan(route.indexOf("sendScriptOne"));
  expect(src).toMatch(/if \(kind === "script_send"\) return flowSendGate\("email", ids\);/);
  expect(demoRefusal("POST", "/mcp/fix-queue/script")).toMatch(/Analytics is not simulated/);
  const app = fs.readFileSync(path.join(__dirname, "..", "tools", "public", "app", "app.js"), "utf8");
  expect(app).toMatch(/c\.id === "note:script_email" && w\) return \[\{ label: `Send/);
  const w = fs.readFileSync(path.join(__dirname, "..", "tools", "public", "app", "writes.mjs"), "utf8");
  expect(w).toMatch(/case "script_send": return \{ confirm: "SEND", reviewToken: token, items: ids \};/);
});

// 2026-12-17 (ops: fords-jewelers — on the export, no action on Today): a Blocked on Merchant merchant with JS OFF is
// "STAYS — JS disabled (Script email)" on its sheet; the Script email is its action, so it is on the Script Email card.
test("Blocked on Merchant + IsJSEnabled false ⇒ the Script Email card; blank JS ⇒ never (UNKNOWN is not mailed)", () => {
  const row = (o: Record<string, string>) => ({ Status: "Blocked on Merchant", Experience: "MCP", Platform: "Shopify", ReadinessRead: "Yes",
    CosmosMetadata: JSON.stringify({ isEligible: "Eligible", status: "Onboarded", clarityProjectId: "p1" }), SafetyCheckStatus: "Safe",
    EnrichmentStage2Status: "NotStarted", IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True", ...o });
  const P = categorize([row({ AdID: "sample-store.example", IsJSEnabled: "false" }), row({ AdID: "sample-store.example", IsJSEnabled: "" })],
    { sheetName: "Index", sheetNames: ["Index"], reupload: false });
  const pi = (adID: string) => ({ adID, verdict: "failed", statusLabel: "", errorDetails: "", skippedSteps: [], missingRequired: [], allSteps: [],
    failedSteps: [{ stepName: "milvusProductIndexCreation", status: "Failed", errorMessage: "VectorIndex collection 'x_v1_0_products' does not exist" }],
    readinessEnrichmentStatus: "", discussionRead: true, manualTriggers: [], webhookVerdict: "registered" });
  const q = buildFixQueue(P, [pi("sample-store.example"), pi("sample-store.example")] as never, new Date());
  const script = q.notices.filter(n => n.card === "script_email");
  expect(script.map(n => n.adID)).toEqual(["sample-store.example"]);
  expect(script[0].text).toMatch(/Blocked on Merchant, JS off/);
  // Still no step retrigger for a Blocked merchant (ops rule): the Script email is its one action.
  expect(q.walk.some(w => w.adID === "sample-store.example")).toBe(false);
});

// 2026-12-28, live: 50 of 50 NOT SENT — "not the Script email page (about:blank)": a new tab reads about:blank until the
// page starts loading, and the load check gave up on it at once. Blank is still loading; still blank at the end ⇒ NOT SENT.
test("a new tab that is still about:blank is waited on, then sent; blank to the end ⇒ NOT SENT, nothing clicked", async () => {
  let snaps = 0;
  const log: string[] = [];
  let state: "first" | "ticked" | "sent" = "first";
  const page: ScriptPage = {
    snap: async () => { snaps++; return state === "first" ? (snaps <= 2 ? snap({ url: "about:blank", rows: [], text: "" }) : snap())
      : state === "ticked" ? ticked : snap({ ...ticked, sent: [[AD, "12:01", "OK"]] }); },
    tick: async a => { log.push(`tick ${a}`); state = "ticked"; },
    clickSend: async () => { log.push("click send"); state = "sent"; return ""; },
    close: async () => {},
  };
  const r = await sendScriptOne(AD, { openPage: async () => page, sleep: async () => {}, loadMs: 5000, resultMs: 2000 });
  expect(r.outcome).toBe("SENT");
  expect(log).toEqual([`tick ${AD}`, "click send"]);

  const blank = fakePages({ first: snap({ url: "about:blank", rows: [], text: "" }) });
  const b = await sendScriptOne(AD, blank.deps);
  expect(b).toMatchObject({ outcome: "NOT SENT", detail: expect.stringMatching(/nothing clicked — not the Script email page \(about:blank\)/) });
  expect(blank.log.some(l => /tick|click/.test(l))).toBe(false);
});
