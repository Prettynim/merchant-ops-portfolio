/**
 * tests/password-safety.spec.ts — password-protected storefronts (2026-12-28, ops: "for the password protected sites, we need
 * trigger the safety check on every 2 weeks"). A password page is a store not launched yet, not a closed one: never a Store
 * Unavailable move. The safety check is re-run every PASSWORD_SAFETY_DAYS (14), counted from the later of our own safety
 * re-run and the portal's SafetyCheckAt; an unreadable time is UNKNOWN (not offered).
 */
import { test, expect } from "@playwright/test";
import { buildFixQueue, categorize, setJsUnknownProbes, type ParsedResult } from "../tools/modules/mcp-validation";
import { fireWalk, type FireDeps } from "../tools/modules/fix-walk";
import { passwordSafetyDue, passwordSafetyGate, verifyPasswordSafety, isPasswordProtected, PASSWORD_SAFETY_DAYS, MANUAL_KEY, MANUAL_LEDGER }
  from "../tools/modules/fix-manual-rules";

const DAY = 86_400_000;
const NOW = Date.parse("2026-12-28T12:00:00Z");
const ago = (d: number) => new Date(NOW - d * DAY).toISOString();

type Row = Record<string, string>;
const row = (o: Partial<Row> & { AdID: string }): Row => ({ Experience: "MCP", Platform: "Shopify", ReadinessRead: "Yes",
  CosmosMetadata: JSON.stringify({ isEligible: "Eligible", status: "Onboarded", clarityProjectId: "p1" }), SafetyCheckStatus: "Safe",
  EnrichmentStage2Status: "NotStarted", IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True", IsJSEnabled: "", Status: "Merchant Testing", ...o } as Row);
const P = (rows: Row[]): ParsedResult => categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });
const probe = (reason: string) => ({ verdict: "INACCESSIBLE", reason, probedAt: "2026-12-28T10:00:00Z" }) as any;

test("every 14 days, from the later of our re-run and the portal's check; unreadable ⇒ UNKNOWN", () => {
  expect(PASSWORD_SAFETY_DAYS).toBe(14);
  expect(passwordSafetyDue("", "", NOW)).toMatchObject({ due: true, why: /no safety check time on record/ });
  expect(passwordSafetyDue(ago(5), "", NOW)).toMatchObject({ due: false, why: /safety check re-run .* — next one 2027-01-06/ });
  expect(passwordSafetyDue("", ago(13), NOW).due).toBe(false);
  expect(passwordSafetyDue("", ago(15), NOW)).toMatchObject({ due: true, why: /over 14 days ago/ });
  // The later of the two counts: our re-run 20 days ago, the portal's check 3 days ago ⇒ not due.
  expect(passwordSafetyDue(ago(20), ago(3), NOW).due).toBe(false);
  expect(passwordSafetyDue("garbage", "", NOW)).toMatchObject({ due: false, why: /UNKNOWN/ });
  expect(passwordSafetyDue("", "garbage", NOW)).toMatchObject({ due: false, why: /UNKNOWN/ });
  expect(isPasswordProtected("Password protected")).toBe(true);
  expect(isPasswordProtected("HTTP 402 — error page")).toBe(false);
  expect(MANUAL_KEY.password_safety).toBe("SafetyCheck");
  expect(MANUAL_LEDGER.password_safety).toBe("safety");   // the same ledger as every other safety retrigger
});

test("the send gate reads Readiness fresh: unread ⇒ nothing sent; checked inside the window ⇒ refused", () => {
  expect(passwordSafetyGate(null, "", NOW)).toMatchObject({ allow: false, code: "unread" });
  expect(passwordSafetyGate({ safetyCheckStatus: "ClosedPassword", safetyCheckAt: ago(3) }, "", NOW)).toMatchObject({ allow: false, code: "rerun_cooldown" });
  expect(passwordSafetyGate({ safetyCheckStatus: "ClosedPassword", safetyCheckAt: ago(15) }, "", NOW).allow).toBe(true);
  expect(passwordSafetyGate({ safetyCheckStatus: null, safetyCheckAt: null }, "", NOW).allow).toBe(true);
});

test("after the send: a newer check time ⇒ it ran (verdict shown); otherwise not yet", () => {
  const sent = ago(1);
  expect(verifyPasswordSafety(null, sent).verdict).toBe("unknown");
  expect(verifyPasswordSafety({ safetyCheckStatus: "ClosedPassword", safetyCheckAt: ago(0) }, sent)).toMatchObject({ verdict: "cleared", revealed: "ClosedPassword" });
  expect(verifyPasswordSafety({ safetyCheckStatus: "ClosedPassword", safetyCheckAt: ago(10) }, sent).verdict).toBe("still_missing");
});

test("Today: a password page is NOT a Store Unavailable move — it is a safety check card; a 402 store still moves", () => {
  const ids = ["sample-store.example", "sample-store.example", "sample-store.example"];
  const result = P([row({ AdID: ids[0] }), row({ AdID: ids[1], SafetyCheckAt: new Date(Date.now() - 2 * DAY).toISOString() }), row({ AdID: ids[2] })]);
  setJsUnknownProbes(result, new Map([[ids[0], probe("Password protected")], [ids[1], probe("Password protected")], [ids[2], probe("HTTP 402 — error page")]]));
  try {
    const q = buildFixQueue(result, [], new Date());
    const su = q.move.filter(m => m.target === "Store Unavailable").map(m => m.adID);
    expect(su).toEqual([ids[2]]);
    const cards = q.manual.filter(m => m.action === "password_safety");
    expect(cards.map(m => m.adID)).toEqual([ids[0]]);       // b had a portal check 2 days ago ⇒ hidden until due
    expect(cards[0].why).toMatch(/^Password protected \(browser\) · password-protected storefront/);
    expect(q.passwordSafety).toMatchObject({ found: 2, hidden: 1 });
    expect(q.passwordSafety.note).toMatch(/2 storefront\(s\) behind a password — not moved to Store Unavailable; the safety check runs every 14 days \(1 checked/);
  } finally { setJsUnknownProbes(result, null); }
});

test("the send: Readiness re-read, POST retrigger-safety-check, recorded as `safety`; inside the window nothing is sent", async () => {
  const posts: { url: string; body: any }[] = [], recorded: string[] = [];
  const mk = (rd: unknown): FireDeps => ({
    readSummary: async () => null, rowFor: () => undefined, planFor: () => ({} as any), inPriority: () => ({ ok: true, label: "P2" }),
    guardFor: () => null, milvusFiredToday: () => 0, log: () => {}, sleep: async () => {},
    post: async (url, body) => { posts.push({ url, body }); return { ok: true, status: 200, json: {} }; },
    record: (ad, a) => recorded.push(`${ad}|${a}`),
    readReadiness: async () => rd, historyFor: () => ({ count: 0, last: "" }), stateOf: () => "Merchant Testing",
  } as unknown as FireDeps);
  const item = { adID: "sample-store.example", key: "SafetyCheck", action: "password_safety" as const };
  const [ok] = await fireWalk([item], new Set(), mk({ safetyCheckStatus: "ClosedPassword", safetyCheckAt: new Date(Date.now() - 20 * DAY).toISOString() }));
  expect(ok.outcome).toBe("sent");
  expect(posts.map(p => p.url)).toEqual([expect.stringMatching(/\/api\/brands\/retrigger-safety-check$/)]);
  expect(posts[0].body).toEqual({ advertiserId: "sample-store.example" });
  expect(recorded).toEqual(["sample-store.example|safety"]);
  const [held] = await fireWalk([item], new Set(), mk({ safetyCheckStatus: "ClosedPassword", safetyCheckAt: new Date(Date.now() - 2 * DAY).toISOString() }));
  expect(held.outcome).toBe("refused");
  expect(held.why).toMatch(/^rerun_cooldown/);
  const [unread] = await fireWalk([item], new Set(), mk(null));
  expect(unread.outcome).toBe("unread");
  expect(posts.length).toBe(1);
});

// 2026-12-28, live: 23nvib-e3 and ev0tcu-in were locked (HTTP 423, on the Store Unavailable card) AND on the "reveal the real
// error" Product Ingestion card; both failed "Failed to retrieve store data". A browser-confirmed DOWN store gets the move only.
test("a browser-confirmed DOWN store: the Store Unavailable move only — no retrigger card; counted on Today", () => {
  const ids = ["sample-store.example", "sample-store.example"];
  // Safety Not Run on both: the readiness lane would offer each a safety retrigger.
  const result = P([row({ AdID: ids[0], SafetyCheckStatus: "" }), row({ AdID: ids[1], SafetyCheckStatus: "" })]);
  setJsUnknownProbes(result, new Map([[ids[0], probe("HTTP 423 — error page")]]));
  try {
    const q = buildFixQueue(result, [], new Date());
    expect(q.move.filter(m => m.target === "Store Unavailable").map(m => m.adID)).toEqual([ids[0]]);
    for (const lane of [q.walk, q.readiness, q.manual]) expect(lane.some((x: { adID: string }) => x.adID === ids[0])).toBe(false);
    expect(q.readiness.some(r => r.adID === ids[1])).toBe(true);   // the UP store still gets its card
    expect(q.downStoreHeld.merchants).toBe(1);
    expect(q.downStoreHeld.note).toMatch(/1 merchant\(s\) on the Store Unavailable card \(browser-confirmed down\) — no retrigger offered/);
  } finally { setJsUnknownProbes(result, null); }
});

// 2026-12-28, ops: "if state changed to outside of Processing/Merchant Testing then it should not track after moved them"
// (h7ktc2-we stayed on the 12+ webhook topics card after its Store Unavailable move was sent).
test("moved OUT of Processing / Merchant Testing since the pull ⇒ nothing offered; moved INTO Processing ⇒ still tracked", async () => {
  const { createRunGuard } = await import("../tools/modules/retrigger-guard");
  const stamp = Date.now().toString(36);
  const out = `movedout-${stamp}.myshopify.com`, back = `movedback-${stamp}.myshopify.com`, stay = `stay-${stamp}.myshopify.com`;
  const g = createRunGuard("fix-queue", () => ({ state: "Merchant Testing", dataset: "processing_all" }));
  g.record(out, "status:Store Unavailable");
  g.record(back, "status:Processing");
  // Safety Not Run on all three: each would get a readiness card.
  const result = P([out, back, stay].map(AdID => row({ AdID, SafetyCheckStatus: "" })));
  const q = buildFixQueue(result, [], new Date());
  expect(q.readiness.map(r => r.adID).sort()).toEqual([back, stay].sort());
  expect(q.movedOutHidden).toBe(1);
  const b = await (await import("../tools/public/app/board.mjs" as string)).boardFrom({ loaded: true, indexed: true, ...q });
  expect(JSON.stringify(b)).toMatch(/1 merchant\(s\) moved out of Processing \/ Merchant Testing since this pull — no longer tracked here/);
});
