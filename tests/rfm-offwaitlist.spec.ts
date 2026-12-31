// tests/rfm-offwaitlist.spec.ts
//
// Pins the send gate of the Ready for Merchant tab (rfm-offwaitlist.ts, hub namespace 'rfm';
// see the OPERATING-RULES.md Architecture entry). judgePreview decides whether Analytics's Preview
// panel allows a Send; judgeSend decides whether the Send actually went out. Both must be about
// THIS adID and nothing else — a wrong-merchant or unverified send is reported, never SENT.
// Pure logic over a parsed result panel — no browser. Run with: npm run test:unit
import { test, expect } from "@playwright/test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { judgePreview, judgeSend, offwaitlistFormGate, rfmSendGate, loadLedger, loadWaitlisted, CLARITY_WAITLISTED_RE, type ResultPanel } from "../tools/modules/rfm-offwaitlist";

// Ready for Merchant → Analytics /admin/ba/offwaitlist. Send only on a 1/1 preview for THIS
// adID; SENT only when Analytics's own sentence names THIS adID. Anything else is reported.
const AD = "fraggidoupharmacy-gr";
// Fixture builder: a Analytics result panel with one item (title / status / body) and its flattened text.
const panel = (summary: string, title: string, status: string, body: string): ResultPanel =>
  ({ summary, items: [{ title, status, body }], text: `${summary}\n${title}\n${status}\n${body}` });

// Scenario: Preview and Send verdicts for one adID. Guards: sending after a preview for another
// merchant or a failed/0-succeeded preview, and logging SENT without Analytics's own success sentence.
test.describe("off-waitlist gate", () => {
  // 1/1 Success for this adID => ok, and the recipient list is read from the panel body.
  test("preview 1/1 Success for the adID passes and reads recipients", () => {
    const v = judgePreview(panel("Processed 1 request · 1 succeeded", `Advertiser ID: ${AD}`, "Success",
      "Emails:\sample@example.invalid\nSubject: your shopping agent is ready to go live!"), AD);
    expect(v.ok).toBe(true);
    expect(v.recipients).toBe("sample@example.invalid");
  });

  // Wrong adID, 0 succeeded, a non-Success status, or an empty panel => not ok.
  test("preview for a different adID, a failure, or 0 succeeded is not sent", () => {
    expect(judgePreview(panel("Processed 1 request · 1 succeeded", "Advertiser ID: other-x", "Success", ""), AD).ok).toBe(false);
    expect(judgePreview(panel("Processed 1 request · 0 succeeded", `Advertiser ID: ${AD}`, "Failed", "No project"), AD).ok).toBe(false);
    expect(judgePreview(panel("Processed 1 request · 1 succeeded", `Advertiser ID: ${AD}`, "Error", ""), AD).ok).toBe(false);
    expect(judgePreview({ summary: "", items: [], text: "" }, AD).ok).toBe(false);
  });

  // Analytics's verbatim success sentence verifies the send and yields project + partner name.
  test("send: the verbatim success sentence verifies and parses project + partner", () => {
    const v = judgeSend(panel("Processed 1 request · 1 succeeded", `Advertiser ID: ${AD}`, "Success",
      `Emails sent successfully to project admins of project zeq9zndvyt, with shopify partner name Fraggidou Pharmacy and advertiserId: ${AD}`), AD);
    expect(v).toMatchObject({ ok: true, project: "zeq9zndvyt", partner: "Fraggidou Pharmacy" });
  });

  // Success without the sentence, or the sentence naming another advertiser => NOT sent.
  test("send: Success without the sentence, or a sentence for another adID, is NOT sent", () => {
    expect(judgeSend(panel("Processed 1 request · 1 succeeded", `Advertiser ID: ${AD}`, "Success", "Emails:\sample@example.invalid"), AD).ok).toBe(false);
    expect(judgeSend(panel("Processed 1 request · 1 succeeded", `Advertiser ID: ${AD}`, "Success",
      "Emails sent successfully to project admins of project p1, with shopify partner name X and advertiserId: other-x"), AD).ok).toBe(false);
  });
});

// PR F — the ✅ Fix Queue's Send is approved against a fresh PREVIEW OK, and never re-sends.
test.describe("fix queue send gate (rfmSendGate)", () => {
  const now = Date.parse("2026-12-10T12:00:00Z");
  const ago = (min: number) => new Date(now - min * 60_000).toISOString();

  test("only a fresh PREVIEW OK passes; no preview / stale preview are refused by name", () => {
    const g = rfmSendGate(["A", "b", "c"], {}, new Map([["a", ago(5)], ["c", ago(90)]]), now, 60);
    expect(g.send).toEqual(["a"]);
    expect(g.refused).toEqual([
      { adId: "b", why: expect.stringMatching(/preview it first/) },
      { adId: "c", why: expect.stringMatching(/90 min old/) },
    ]);
  });

  test("SENT and UNKNOWN in the ledger are never re-sent, even with a fresh preview", () => {
    const ledger = { a: { outcome: "SENT" as const, at: ago(600), message: "" }, b: { outcome: "UNKNOWN" as const, at: ago(30), message: "" } };
    const g = rfmSendGate(["a", "b"], ledger, new Map([["a", ago(1)], ["b", ago(1)]]), now, 60);
    expect(g.send).toEqual([]);
    expect(g.refused.map(r => r.why)).toEqual([expect.stringMatching(/SENT.*never re-sent/), expect.stringMatching(/UNKNOWN.*never re-sent/)]);
  });

  test("an unparseable preview time is refused, never treated as fresh", () => {
    expect(rfmSendGate(["a"], {}, new Map([["a", "garbage"]]), now, 60).refused[0].why).toMatch(/unknown age/);
  });

  // NEGATIVE + POSITIVE: the freshness boundary — exactly freshMin passes, one second over fails.
  test("freshness boundary: a preview exactly freshMin old passes; just over is refused", () => {
    const exact = new Date(now - 60 * 60_000).toISOString();
    const over = new Date(now - 60 * 60_000 - 1_000).toISOString();
    expect(rfmSendGate(["a"], {}, new Map([["a", exact]]), now, 60)).toEqual({ send: ["a"], refused: [] });
    const g = rfmSendGate(["a"], {}, new Map([["a", over]]), now, 60);
    expect(g.send).toEqual([]);
    expect(g.refused[0].why).toMatch(/preview again/);
  });

  // NEGATIVE: a preview stamped in the future has no knowable age — never fresh.
  test("a preview time in the future is refused as unknown age", () => {
    const g = rfmSendGate(["a"], {}, new Map([["a", new Date(now + 5 * 60_000).toISOString()]]), now, 60);
    expect(g.send).toEqual([]);
    expect(g.refused).toEqual([{ adId: "a", why: expect.stringMatching(/unknown age/) }]);
  });

  // NEGATIVE: duplicates / mixed case / zero-width + BOM are ONE adID — one decision, never two sends.
  test("duplicate, mixed-case and zero-width ids canonicalise to one send", () => {
    const g = rfmSendGate(["Shop-A", "shop-a", "​shop-a‍", "﻿ SHOP-A "], {}, new Map([["shop-a", ago(1)]]), now, 60);
    expect(g).toEqual({ send: ["shop-a"], refused: [] });
    // the same for a refused one: one refusal, not four
    const r = rfmSendGate(["X", "x", "⁠x"], {}, new Map(), now, 60);
    expect(r.send).toEqual([]);
    expect(r.refused).toHaveLength(1);
  });

  // NEGATIVE: a mixed-case pasted id still meets its ledgered SENT (key = canonId).
  test("a ledgered id pasted in mixed case with zero-width chars is still never re-sent", () => {
    const g = rfmSendGate(["​A-Shop"], { "a-shop": { outcome: "SENT", at: ago(10), message: "" } }, new Map([["a-shop", ago(1)]]), now, 60);
    expect(g.send).toEqual([]);
    expect(g.refused[0].why).toMatch(/SENT.*never re-sent/);
  });

  // NEGATIVE: nothing in ⇒ nothing out; a blank token is not an adID.
  test("empty id list (or only blanks) sends nothing and refuses nothing", () => {
    expect(rfmSendGate([], {}, new Map(), now, 60)).toEqual({ send: [], refused: [] });
    expect(rfmSendGate(["", "  ", "​"], {}, new Map(), now, 60)).toEqual({ send: [], refused: [] });
  });

  // POSITIVE: a mixed batch keeps input order and names each refusal.
  test("mixed batch: the fresh ones are sent in order, the rest refused by name", () => {
    const g = rfmSendGate(["c", "a", "b"], { b: { outcome: "UNKNOWN", at: ago(5), message: "" } },
      new Map([["a", ago(2)], ["b", ago(2)], ["c", ago(3)]]), now, 60);
    expect(g.send).toEqual(["c", "a"]);
    expect(g.refused).toEqual([{ adId: "b", why: expect.stringMatching(/UNKNOWN/) }]);
  });
});

test.describe("off-waitlist verdicts — more refusals", () => {
  // NEGATIVE: Success + 1/1 but the sentence names another adID (in the body) is NOT sent.
  test("judgeSend: Success with a sentence naming another adID is not sent, and names it", () => {
    const v = judgeSend(panel("Processed 1 request · 1 succeeded", `Advertiser ID: ${AD}`, "Success",
      `Emails sent successfully to project admins of project p9, with shopify partner name Y and advertiserId: ${AD}-2`), AD);
    expect(v.ok).toBe(false);
    expect(v.reason).toMatch(new RegExp(`${AD}-2`));
  });

  // NEGATIVE: a summary with 2 requests (even both succeeded) is not one send for THIS adID.
  test("summary with 2 requests is refused by preview and send", () => {
    const two: ResultPanel = {
      summary: "Processed 2 requests · 2 succeeded",
      items: [{ title: `Advertiser ID: ${AD}`, status: "Success", body: "" }, { title: "Advertiser ID: other-x", status: "Success", body: "" }],
      text: "",
    };
    expect(judgePreview(two, AD)).toMatchObject({ ok: false, reason: expect.stringMatching(/summary/) });
    expect(judgeSend(two, AD).ok).toBe(false);
    // 1/1 summary but two cards is still refused
    expect(judgePreview({ ...two, summary: "Processed 1 request · 1 succeeded" }, AD)).toMatchObject({ ok: false, reason: expect.stringMatching(/2 result items/) });
  });

  // NEGATIVE: the sentence only in the panel text, wrong adID, while the body has none.
  test("judgeSend: a sentence elsewhere in the panel naming another adID is not sent", () => {
    const p = panel("Processed 1 request · 1 succeeded", `Advertiser ID: ${AD}`, "Success", "Emails:\sample@example.invalid");
    p.text += "\nEmails sent successfully to project admins of project p1, with shopify partner name X and advertiserId: other-x";
    expect(judgeSend(p, AD).ok).toBe(false);
  });

  // POSITIVE: the title is matched canonically (case + zero-width), and recipients may be absent.
  test("preview: a mixed-case / zero-width title for the same adID passes; no Emails: ⇒ recipients undefined", () => {
    const v = judgePreview(panel("Processed 1 request • 1 succeeded", `Advertiser ID: ​${AD.toUpperCase()}`, "success", "no list"), AD);
    expect(v.ok).toBe(true);
    expect(v.recipients).toBeUndefined();
  });

  // NEGATIVE: a blank status is not Success.
  test("preview: blank status is refused and says (blank)", () => {
    expect(judgePreview(panel("Processed 1 request · 1 succeeded", `Advertiser ID: ${AD}`, "", ""), AD).reason).toMatch(/\(blank\)/);
  });
});

test.describe("off-waitlist ledger read (loadLedger)", () => {
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "rfm-led-"));

  // POSITIVE: a missing file is the one case that means "nobody mailed".
  test("missing file ⇒ {}", () => {
    expect(loadLedger(path.join(tmp(), "nope.json"))).toEqual({});
  });

  // POSITIVE: a valid ledger round-trips.
  test("a valid ledger is read as written", () => {
    const f = path.join(tmp(), "l.json");
    fs.writeFileSync(f, JSON.stringify({ a: { outcome: "SENT", at: "2026-12-10T10:00:00Z", message: "" } }));
    expect(loadLedger(f)).toEqual({ a: { outcome: "SENT", at: "2026-12-10T10:00:00Z", message: "" } });
  });

  // NEGATIVE: an unreadable ledger THROWS — never read as "nobody mailed".
  test("corrupt file throws", () => {
    const f = path.join(tmp(), "l.json");
    fs.writeFileSync(f, "{not json");
    expect(() => loadLedger(f)).toThrow();
  });

  // NEGATIVE: valid JSON of the wrong shape is just as unread — `[]` must not read as {}.
  test("valid JSON that is not an object ([] / null / string) throws", () => {
    for (const body of ["[]", "null", "\"x\"", "42"]) {
      const f = path.join(tmp(), "l.json");
      fs.writeFileSync(f, body);
      expect(() => loadLedger(f), body).toThrow();
    }
  });
});

// Live test 2026-12-10: preview PASSED, Send → "Error (400): Project is still waitlisted. Cannot send
// off-waitlist email." MerchantPortal said Ready for Merchant; Analytics still had the project waitlisted.
test.describe("Analytics still waitlisted — hold the send", () => {
  const now = Date.parse("2026-12-10T12:00:00Z");
  const ago = (h: number) => new Date(now - h * 3_600_000).toISOString();
  const fresh = new Map([["a", new Date(now - 60_000).toISOString()]]);
  const LIVE = "Processed 1 request · 0 succeeded · 1 failed\n\nAdvertiser ID: saddhofood-xyz\nERROR\n\nError (400): Project is still waitlisted. Cannot send off-waitlist email.";

  test("POSITIVE: the live Analytics refusal is recognised; a real send sentence is not", () => {
    expect(CLARITY_WAITLISTED_RE.test(LIVE)).toBe(true);
    expect(CLARITY_WAITLISTED_RE.test("Emails sent successfully to project admins of project p1, with shopify partner name X and advertiserId: a")).toBe(false);
    // The send verdict on that panel is NOT a send.
    const p: ResultPanel = { summary: "Processed 1 request · 0 succeeded · 1 failed", items: [{ title: "Advertiser ID: saddhofood-xyz", status: "ERROR", body: "Error (400): Project is still waitlisted. Cannot send off-waitlist email." }], text: LIVE };
    expect(judgeSend(p, "saddhofood-xyz").ok).toBe(false);
  });
  test("NEGATIVE: a waitlist refusal inside the hold blocks the send even with a fresh preview", () => {
    const g = rfmSendGate(["a"], {}, fresh, now, 60, { a: { at: ago(2), message: "" } }, 24);
    expect(g.send).toEqual([]);
    expect(g.refused[0].why).toMatch(/still waitlisted.*un-waitlist it in Analytics first/);
  });
  test("NEGATIVE: an undatable or future-dated refusal holds (unknown age is not old)", () => {
    expect(rfmSendGate(["a"], {}, fresh, now, 60, { a: { at: "garbage", message: "" } }, 24).send).toEqual([]);
    expect(rfmSendGate(["a"], {}, fresh, now, 60, { a: { at: ago(-5), message: "" } }, 24).send).toEqual([]);
  });
  test("POSITIVE: past the hold, a fresh preview may send again (Analytics may have un-waitlisted it)", () => {
    expect(rfmSendGate(["a"], {}, fresh, now, 60, { a: { at: ago(25), message: "" } }, 24).send).toEqual(["a"]);
  });
  test("NEGATIVE: the sent ledger still wins over an expired hold", () => {
    const g = rfmSendGate(["a"], { a: { outcome: "SENT", at: ago(30), message: "" } }, fresh, now, 60, { a: { at: ago(30), message: "" } }, 24);
    expect(g.send).toEqual([]);
    expect(g.refused[0].why).toMatch(/ledger: SENT/);
  });
  test("NEGATIVE: the waitlisted log — missing reads {}, corrupt or wrong shape THROWS", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rfm-wl-"));
    expect(loadWaitlisted(path.join(dir, "none.json"))).toEqual({});
    fs.writeFileSync(path.join(dir, "bad.json"), "{not json");
    expect(() => loadWaitlisted(path.join(dir, "bad.json"))).toThrow();
    fs.writeFileSync(path.join(dir, "arr.json"), "[]");
    expect(() => loadWaitlisted(path.join(dir, "arr.json"))).toThrow(/not an object/);
  });
});

// 2026-12-11, ops: "Ready for Merchant isn't working". Load Live listed the brands, then the Discussion
// read died "Chrome not reachable": it drove the debug Chrome's FIRST tab (a New Tab page) to the portal
// and the navigation aborted (net::ERR_ABORTED), while two MerchantPortal tabs were open.
test("Discussion read reuses a MerchantPortal tab, never the user's first tab; a portal failure is not 'Chrome not reachable'", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "tools", "modules", "discussion-scraper.ts"), "utf8");
  const at = src.indexOf("const connect = async () =>");
  const fn = src.slice(at, src.indexOf("// GET one merchant's Discussion", at));
  expect(fn).toContain("ctx.pages().find((pg: { url: () => string }) => pg.url().includes(PORTAL_HOST)) ?? await ctx.newPage()");
  expect(fn).not.toMatch(/ctx\.pages\(\)\[0\]/);
  expect(fn).toContain("the MerchantPortal portal tab could not be opened");
});

// …and no module may fall back to the user's first tab: no portal tab ⇒ a NEW tab (2026-12-11).
test("no tool drives the user's first Chrome tab — every attach reuses a portal tab or opens a new one", () => {
  const dir = path.join(__dirname, "..", "tools", "modules");
  const offenders = fs.readdirSync(dir).filter(f => f.endsWith(".ts"))
    .filter(f => /pages\(\)\[0\]/.test(fs.readFileSync(path.join(dir, f), "utf8")));
  expect(offenders).toEqual([]);
});

// 2026-12-16, ops: "the Off-Waitlist action sent the Script Email". The form gate looks at EVERY tick box
// (a renamed Script box is still caught) and the exact page; the preview subject must not be the Script email.
test.describe("off-waitlist is never the Script email", () => {
  const OK_PATH = "/admin/ba/offwaitlist";
  test("plain form on the off-waitlist page passes", () => {
    expect(offwaitlistFormGate({ path: OK_PATH, boxes: [{ id: "isScriptEmail", label: "Script", checked: false }] })).toBe("");
    expect(offwaitlistFormGate({ path: OK_PATH + "/", boxes: [] })).toBe("");
  });
  test("any ticked box stops it, whatever its id", () => {
    const r = offwaitlistFormGate({ path: OK_PATH, boxes: [{ id: "sendScriptTemplateV2", label: "Script email", checked: true }] });
    expect(r).toMatch(/tick box still on: Script email/);
  });
  test("another Analytics page (the Script email page) stops it", () => {
    expect(offwaitlistFormGate({ path: "/admin/ba/baEmailScript", boxes: [] })).toMatch(/not the off-waitlist page/);
  });
  test("a preview whose subject is the Script email is not passed", () => {
    const v = judgePreview(panel("Processed 1 request · 1 succeeded", `Advertiser ID: ${AD}`, "Success",
      "Emails:\sample@example.invalid\nSubject: Action needed: enable JavaScript on your store"), AD);
    expect(v.ok).toBe(false);
    expect(v.reason).toMatch(/not the off-waitlist email/);
  });
});
