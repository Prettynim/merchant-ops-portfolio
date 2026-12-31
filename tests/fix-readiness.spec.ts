/**
 * tests/fix-readiness.spec.ts — ✅ Fix Queue ① readiness retriggers (Brand Voice · Safety Not Run, 2026-12-11).
 * The gate decides on a FRESH read; unread is UNKNOWN; tried once is a human's call; nothing is sent
 * without passing it. A fake portal is injected (FireDeps), as in fix-walk.spec.ts.
 */
import { test, expect } from "@playwright/test";
import { readinessGate, verifyReadiness, READINESS_API, READINESS_LEDGER } from "../tools/modules/fix-readiness";
import { fireWalk, verifyFired, type FireDeps } from "../tools/modules/fix-walk";

const never = { count: 0, last: "" };
const bvSummary = (ok: boolean) => ({ onboardingSummary: { steps: { brandVoiceConfig: { success: ok } } } });

test("brand voice: unread readiness / summary is UNKNOWN, never sent", () => {
  expect(readinessGate("retrigger_brand_voice", null, bvSummary(false), never)).toMatchObject({ allow: false, code: "unread" });
  expect(readinessGate("retrigger_brand_voice", { isBrandVoiceEnabled: false }, null, never)).toMatchObject({ allow: false, code: "unread" });
});

test("brand voice: enabled now ⇒ nothing to do; step success vs readiness off ⇒ portal disagrees", () => {
  expect(readinessGate("retrigger_brand_voice", { isBrandVoiceEnabled: true }, bvSummary(false), never).code).toBe("already_ok");
  expect(readinessGate("retrigger_brand_voice", { isBrandVoiceEnabled: false }, bvSummary(true), never).code).toBe("portal_disagrees");
  expect(readinessGate("retrigger_brand_voice", { isBrandVoiceEnabled: false }, bvSummary(false), never)).toMatchObject({ allow: true, code: "ok" });
});

// Not once-only (ops, 2026-12-16): a send waits RESULT_WAIT_HOURS for its result; a FAILED step after a send is a person's.
test("sent before (either tool): inside 24h ⇒ awaiting_result; step FAILED since ⇒ failed_after_trigger; otherwise sent again", () => {
  const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();
  const bvFailed = { onboardingSummary: { steps: { brandVoiceConfig: { success: false, errorMessage: "Config write rejected" } } } };
  expect(readinessGate("retrigger_brand_voice", { isBrandVoiceEnabled: false }, bvFailed, { count: 1, last: hoursAgo(3) }))
    .toMatchObject({ allow: false, code: "awaiting_result" });
  expect(readinessGate("retrigger_brand_voice", { isBrandVoiceEnabled: false }, bvFailed, { count: 1, last: hoursAgo(48) }))
    .toMatchObject({ allow: false, code: "failed_after_trigger" });
  expect(readinessGate("retrigger_brand_voice", { isBrandVoiceEnabled: false }, bvSummary(false), { count: 1, last: hoursAgo(48) }))
    .toMatchObject({ allow: true, code: "ok" });
  expect(readinessGate("retrigger_safety", { safetyCheckStatus: null }, undefined, { count: 2, last: hoursAgo(5) }).code).toBe("awaiting_result");
  expect(readinessGate("retrigger_safety", { safetyCheckStatus: null }, undefined, { count: 2, last: hoursAgo(30) })).toMatchObject({ allow: true });
  // NEG: a send time that cannot be read is not treated as old.
  expect(readinessGate("retrigger_safety", { safetyCheckStatus: null }, undefined, { count: 1, last: "" }).code).toBe("awaiting_result");
  expect(READINESS_LEDGER).toEqual({ retrigger_brand_voice: "brandvoice", retrigger_safety: "safety" });   // the Merchant Fixer's strings
});

test("safety: only a real Not Run (null verdict) is sent", () => {
  expect(readinessGate("retrigger_safety", { safetyCheckStatus: null }, undefined, never)).toMatchObject({ allow: true });
  expect(readinessGate("retrigger_safety", { safetyCheckStatus: "Inconclusive" }, undefined, never).code).toBe("already_ran");
  expect(readinessGate("retrigger_safety", { safetyCheckStatus: "Safe" }, undefined, never).code).toBe("already_ran");
  expect(readinessGate("retrigger_safety", null, undefined, never).code).toBe("unread");
});

test("verify: cleared / still missing / UNKNOWN — an unread re-check is never a pass", () => {
  expect(verifyReadiness("retrigger_brand_voice", { isBrandVoiceEnabled: true }).verdict).toBe("cleared");
  expect(verifyReadiness("retrigger_brand_voice", { isBrandVoiceEnabled: false }).verdict).toBe("still_missing");
  expect(verifyReadiness("retrigger_safety", { safetyCheckStatus: "Safe" }).verdict).toBe("cleared");
  expect(verifyReadiness("retrigger_safety", { safetyCheckStatus: null }).verdict).toBe("still_missing");
  expect(verifyReadiness("retrigger_safety", null).verdict).toBe("unknown");
});

function deps(o: Partial<FireDeps> & { rd?: Record<string, unknown>; tried?: Record<string, number>; status?: number } = {}) {
  const posts: { url: string; body: any }[] = [];
  const recorded: string[] = [];
  const d: FireDeps = {
    readSummary: async () => bvSummary(false),
    post: async (url, body) => { posts.push({ url, body }); return { ok: (o.status ?? 200) < 300, status: o.status ?? 200, json: {} }; },
    rowFor: () => undefined,
    planFor: () => { throw new Error("the walk must not be consulted for a readiness item"); },
    inPriority: () => ({ ok: true, label: "P1" }),
    guardFor: () => null,
    milvusFiredToday: () => 0,
    readReadiness: async ad => (o.rd ?? {})[ad] ?? null,
    historyFor: (ad, action) => ({ count: (o.tried ?? {})[`${ad}|${action}`] ?? 0, last: "" }),
    record: (ad, a) => recorded.push(`${ad}|${a}`),
    log: () => {}, sleep: async () => {},
    ...o,
  };
  return { d, posts, recorded };
}

test("fire: re-reads, sends only what the gate allows, ledgers with the Merchant Fixer's action", async () => {
  const { d, posts, recorded } = deps({
    rd: { a: { isBrandVoiceEnabled: false }, b: { isBrandVoiceEnabled: true }, c: { safetyCheckStatus: null }, d: { safetyCheckStatus: null } },
    tried: { "d|safety": 1 },
  });
  const rows = await fireWalk([
    { adID: "a", key: "BrandVoice", action: "retrigger_brand_voice" },
    { adID: "b", key: "BrandVoice", action: "retrigger_brand_voice" },
    { adID: "c", key: "SafetyCheck", action: "retrigger_safety" },
    { adID: "d", key: "SafetyCheck", action: "retrigger_safety" },
    { adID: "x", key: "SafetyCheck", action: "retrigger_safety" },
  ], new Set(), d);
  expect(rows.map(r => r.outcome)).toEqual(["sent", "refused", "sent", "refused", "unread"]);
  expect(posts).toEqual([
    { url: READINESS_API.retrigger_brand_voice, body: { advertiserId: "a" } },
    { url: READINESS_API.retrigger_safety, body: { advertiserId: "c" } },
  ]);
  expect(recorded).toEqual(["a|brandvoice", "c|safety"]);
});

test("fire: out of band refused; no readiness reader ⇒ UNKNOWN; 429 stops the batch", async () => {
  const out = deps({ inPriority: () => ({ ok: false, label: "P4" }) });
  expect((await fireWalk([{ adID: "a", key: "SafetyCheck", action: "retrigger_safety" }], new Set(), out.d))[0].outcome).toBe("refused");
  const noRd = deps({ readReadiness: undefined });
  expect((await fireWalk([{ adID: "a", key: "SafetyCheck", action: "retrigger_safety" }], new Set(), noRd.d))[0].outcome).toBe("unread");
  const thr = deps({ rd: { a: { safetyCheckStatus: null }, b: { safetyCheckStatus: null } }, status: 429 });
  const rows = await fireWalk([
    { adID: "a", key: "SafetyCheck", action: "retrigger_safety" },
    { adID: "b", key: "SafetyCheck", action: "retrigger_safety" },
  ], new Set(), thr.d);
  expect(rows[0].outcome).toBe("throttled");
  expect(thr.posts.length).toBe(1);
  expect(thr.recorded).toEqual([]);
});

test("verify: readiness items are re-checked on the Readiness tab, not the walk", async () => {
  const { d } = deps({ rd: { a: { isBrandVoiceEnabled: true } } });
  const rows = await verifyFired([{ adID: "a", key: "BrandVoice", action: "retrigger_brand_voice", outcome: "sent", why: "", at: "" }], d);
  expect(rows[0].verify?.verdict).toBe("cleared");
});
