/**
 * tests/bos-safety-rerun.spec.ts — ops, 2026-12-17 (item 4 of the UX review): the Blocked on Safety safety re-run card
 * covers every case the Blocked on Safety sheet answers "re-run" for, not only SitescrapeFailed:
 *   · Closed* the browser found UP · Inconclusive · SkipNoProducts with products ingested (`safety_rerun`)
 *   · Not Run — a blank verdict on a READ payload (`safety_not_run`)
 * The card reads the sheet's action (`bosRerunReason`) — never a second list. The send re-reads Readiness and goes only
 * when it still says the card's verdict; the re-check judges against that verdict. Same 30-day rule, same ledger.
 */
import { test, expect } from "@playwright/test";
import { bosRerunReason, bosSafetyRerunDue, bosSafetyRerunGate, verifySafetyRerun, MANUAL_KEY, MANUAL_LEDGER,
  SAFETY_RERUN_DAYS } from "../tools/modules/fix-manual-rules";
import { safetyBlockAction, type SbInput } from "../tools/modules/safety-block";
import { fireWalk, verifyFired, type FireDeps, type FireRow } from "../tools/modules/fix-walk";
import { buildFixQueue, bosRerunVerdictMap, categorize, type ParsedResult } from "../tools/modules/mcp-validation";

const DAY = 86_400_000, NOW = Date.parse("2026-12-17T12:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();

// ── the card follows the sheet ──────────────────────────────────────────────────

const sb = (o: Partial<SbInput>): SbInput => ({ safety: "", readinessRead: "Yes", override: "none", cosmosStatus: "Onboarded", eligibility: "Eligible", ...o });
const reasonOf = (o: Partial<SbInput>) => bosRerunReason(o.safety ?? "", safetyBlockAction(sb(o)).action);

test.describe("bosRerunReason — reads the Blocked on Safety sheet's answer", () => {
  test("POSITIVE: SitescrapeFailed · Inconclusive · Not Run · Closed* found UP · SkipNoProducts with products", () => {
    expect(reasonOf({ safety: "SitescrapeFailed" })).toBe("SitescrapeFailed");
    expect(reasonOf({ safety: "Inconclusive" })).toBe("Inconclusive");
    expect(reasonOf({ safety: "" })).toBe("Not Run");
    expect(reasonOf({ safety: "ClosedPassword", probe: { verdict: "ACCESSIBLE", reason: "" } })).toBe("ClosedPassword");
    expect(reasonOf({ safety: "ClosedUnavailable", probe: { verdict: "ACCESSIBLE", reason: "" } })).toBe("ClosedUnavailable");
    expect(reasonOf({ safety: "SkipNoProducts", ingestion: { blockerKind: "", blockerLabel: "", ingested: true } })).toBe("SkipNoProducts");
  });
  test("NEGATIVE: Closed* not probed / DOWN / REVIEW · SkipNoProducts confirmed empty · Unsafe · Safe — no card", () => {
    expect(reasonOf({ safety: "ClosedPassword" })).toBeNull();                                                   // storefront_check
    expect(reasonOf({ safety: "ClosedOther", probe: { verdict: "INACCESSIBLE", reason: "password wall" } })).toBeNull(); // pre_onboarding
    expect(reasonOf({ safety: "ClosedOther", probe: { verdict: "REVIEW", reason: "bot challenge" } })).toBeNull();     // confirm_storefront
    expect(reasonOf({ safety: "SkipNoProducts", ingestion: { blockerKind: "no_products", blockerLabel: "x", ingested: false } })).toBeNull();
    expect(reasonOf({ safety: "Unsafe" })).toBeNull();
    expect(reasonOf({ safety: "Safe" })).toBeNull();
  });
  test("UNKNOWN: an unread Readiness or an unreadable override is never a re-run (the sheet says UNKNOWN)", () => {
    expect(reasonOf({ safety: "", readinessRead: "No" })).toBeNull();
    expect(reasonOf({ safety: "Inconclusive", override: "unknown" })).toBeNull();
    // An ATS override clears the verdict — never re-run.
    expect(reasonOf({ safety: "Inconclusive", override: "found" })).toBeNull();
  });
});

test("bosSafetyRerunDue: the same 30-day rule for every re-run verdict; Unsafe never", () => {
  for (const v of ["Inconclusive", "", "ClosedPassword", "SkipNoProducts"]) {
    expect(bosSafetyRerunDue("Blocked on Safety", v, "", NOW).due, v || "Not Run").toBe(true);
    expect(bosSafetyRerunDue("Blocked on Safety", v, iso(NOW - 5 * DAY), NOW).due, `${v} re-run 5 days ago`).toBe(false);
    expect(bosSafetyRerunDue("Blocked on Safety", v, "", NOW, iso(NOW - 5 * DAY)).due, `${v} portal check 5 days ago`).toBe(false);
    expect(bosSafetyRerunDue("Blocked on Safety", v, iso(NOW - (SAFETY_RERUN_DAYS + 1) * DAY), NOW).due).toBe(true);
  }
  expect(bosSafetyRerunDue("Blocked on Safety", "", "", NOW).why).toMatch(/^Not Run/);
  expect(bosSafetyRerunDue("Blocked on Safety", "Unsafe", "", NOW).due).toBe(false);
  expect(bosSafetyRerunDue("Blocked on Safety", "Safe", "", NOW).due).toBe(false);
});

// ── the send: the portal must still say the card's verdict ──────────────────────

test.describe("bosSafetyRerunGate — fresh Readiness vs the card", () => {
  const rd = (v: string | null) => ({ safetyCheckStatus: v, safetyCheckAt: "" });
  test("POSITIVE: still the card's verdict → allowed (null on a read payload is Not Run)", () => {
    expect(bosSafetyRerunGate(rd("Inconclusive"), "Blocked on Safety", "", NOW, "Inconclusive").allow).toBe(true);
    expect(bosSafetyRerunGate(rd(null), "Blocked on Safety", "", NOW, "Not Run").allow).toBe(true);
    expect(bosSafetyRerunGate(rd("closedpassword"), "Blocked on Safety", "", NOW, "ClosedPassword").allow).toBe(true);
    // The 2026-12-15 default is unchanged.
    expect(bosSafetyRerunGate(rd("SitescrapeFailed"), "Blocked on Safety", "", NOW).allow).toBe(true);
  });
  test("NEGATIVE: the verdict changed (even to another re-run verdict), the state moved, or a re-run inside 30 days", () => {
    expect(bosSafetyRerunGate(rd("Safe"), "Blocked on Safety", "", NOW, "Inconclusive")).toMatchObject({ allow: false, code: "verdict_changed" });
    expect(bosSafetyRerunGate(rd("Inconclusive"), "Blocked on Safety", "", NOW, "Not Run")).toMatchObject({ allow: false, code: "verdict_changed" });
    expect(bosSafetyRerunGate(rd("Unsafe"), "Blocked on Safety", "", NOW, "Unsafe")).toMatchObject({ allow: false, code: "verdict_changed" });
    expect(bosSafetyRerunGate(rd("Inconclusive"), "Processing", "", NOW, "Inconclusive")).toMatchObject({ allow: false, code: "not_blocked_on_safety" });
    expect(bosSafetyRerunGate(rd("Inconclusive"), "Blocked on Safety", iso(NOW - DAY), NOW, "Inconclusive")).toMatchObject({ allow: false, code: "rerun_cooldown" });
  });
  test("UNKNOWN: Readiness not read → nothing sent", () => {
    expect(bosSafetyRerunGate(null, "Blocked on Safety", "", NOW, "Not Run")).toMatchObject({ allow: false, code: "unread" });
  });
});

test("verifySafetyRerun: judged against the verdict it re-ran", () => {
  const sent = iso(NOW - 3_600_000), later = iso(NOW), earlier = iso(NOW - 2 * DAY);
  expect(verifySafetyRerun({ safetyCheckStatus: "Safe", safetyCheckAt: later }, sent, "Inconclusive").verdict).toBe("cleared");
  expect(verifySafetyRerun({ safetyCheckStatus: "Inconclusive", safetyCheckAt: later }, sent, "Inconclusive").verdict).toBe("failed_now");
  expect(verifySafetyRerun({ safetyCheckStatus: "Inconclusive", safetyCheckAt: earlier }, sent, "Inconclusive").verdict).toBe("still_missing");
  // Not Run: any answer is the answer; still blank is not run yet.
  expect(verifySafetyRerun({ safetyCheckStatus: "Inconclusive", safetyCheckAt: later }, sent, "Not Run").verdict).toBe("cleared");
  expect(verifySafetyRerun({ safetyCheckStatus: null, safetyCheckAt: "" }, sent, "Not Run").verdict).toBe("still_missing");
  // A Closed* store found UP that the check calls Closed again: ran, same answer — a person looks.
  expect(verifySafetyRerun({ safetyCheckStatus: "ClosedPassword", safetyCheckAt: later }, sent, "ClosedPassword").verdict).toBe("failed_now");
  expect(verifySafetyRerun(null, sent, "Inconclusive").verdict).toBe("unknown");
  // The 2026-12-15 default is unchanged.
  expect(verifySafetyRerun({ safetyCheckStatus: "SitescrapeFailed", safetyCheckAt: later }, sent).verdict).toBe("failed_now");
});

// ── fireWalk: one request, the verdict carried to the re-check ─────────────────

function deps(o: { fresh?: string | null; card?: string | undefined; state?: string; last?: string } = {}) {
  const posts: { url: string; body: unknown }[] = [], recorded: string[] = [];
  const d: FireDeps = {
    readSummary: async () => null,
    post: async (url, body) => { posts.push({ url, body }); return { ok: true, status: 200, json: {} }; },
    rowFor: () => null,
    planFor: () => ({ stop: { code: "done", why: "" } }) as any,
    inPriority: () => ({ ok: true, label: "P4" }),
    guardFor: () => null,
    milvusFiredToday: () => 0,
    readReadiness: async () => (o.fresh === undefined ? { safetyCheckStatus: "Inconclusive" } : { safetyCheckStatus: o.fresh }),
    historyFor: () => (o.last ? { count: 1, last: o.last } : { count: 0, last: "" }),
    stateOf: () => o.state ?? "Blocked on Safety",
    bosRerunVerdictOf: () => ("card" in o ? o.card : "Inconclusive"),
    record: (ad, a) => recorded.push(`${ad}|${a}`),
    log: () => {}, sleep: async () => {},
  };
  return { d, posts, recorded };
}
const item = { adID: "bos1", key: MANUAL_KEY.rerun_safety_bos, action: "rerun_safety_bos" as const };

test.describe("fireWalk — the wider safety re-run", () => {
  test("POSITIVE: Inconclusive still Inconclusive → one retrigger-safety-check POST, ledger `safety`, verdict carried", async () => {
    const { d, posts, recorded } = deps();
    const [row] = await fireWalk([item], new Set(), d);
    expect(row.outcome).toBe("sent");
    expect(row.before).toBe("Inconclusive");
    expect(posts).toHaveLength(1);
    expect(posts[0].body).toEqual({ advertiserId: "bos1" });
    expect(recorded).toEqual([`bos1|${MANUAL_LEDGER.rerun_safety_bos}`]);
    expect(MANUAL_LEDGER.rerun_safety_bos).toBe("safety");   // the readiness lane's and the fixer's action: one history
  });
  test("NEGATIVE: no card for this merchant now, or the verdict changed → refused, nothing posted", async () => {
    const a = deps({ card: undefined });
    expect((await fireWalk([item], new Set(), a.d))[0].why).toMatch(/^not_on_card/);
    const b = deps({ fresh: "Safe" });
    expect((await fireWalk([item], new Set(), b.d))[0].why).toMatch(/^verdict_changed/);
    expect([...a.posts, ...b.posts]).toEqual([]);
  });
  test("Not Run: a blank fresh verdict is sent; the re-check judges against Not Run", async () => {
    const { d } = deps({ fresh: null, card: "Not Run" });
    const rows = await fireWalk([item], new Set(), d);
    expect(rows[0]).toMatchObject({ outcome: "sent", before: "Not Run" });
    const r: FireRow[] = [{ ...rows[0], at: iso(Date.now() - 60_000) }];
    await verifyFired(r, { ...d, readReadiness: async () => ({ safetyCheckStatus: "Safe", safetyCheckAt: iso(Date.now()) }) });
    expect(r[0].verify?.verdict).toBe("cleared");
  });
});

// ── the queue: built from the loaded run ─────────────────────────────────────────

type Row = Record<string, string>;
const row = (o: Partial<Row> & { AdID: string }): Row => ({
  Status: "Blocked on Safety", Experience: "MCP", Platform: "Shopify", ReadinessRead: "Yes",
  CosmosMetadata: JSON.stringify({ isEligible: "Eligible", status: "Onboarded" }), SafetyCheckStatus: "Safe",
  EnrichmentStage2Status: "Completed", IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True", IsJSEnabled: "True", ...o,
});
const parse = (rows: Row[]): ParsedResult => categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });

test("buildFixQueue: Inconclusive and Not Run get the re-run card; Closed* unprobed, Unsafe, unread, recent checks do not", () => {
  const P = parse([
    row({ AdID: "sample-store.example", SafetyCheckStatus: "SitescrapeFailed" }),
    row({ AdID: "sample-store.example", SafetyCheckStatus: "Inconclusive" }),
    row({ AdID: "sample-store.example", SafetyCheckStatus: "" }),
    row({ AdID: "sample-store.example", SafetyCheckStatus: "Inconclusive", SafetyCheckAt: iso(Date.now() - 3 * DAY) }),
    row({ AdID: "sample-store.example", SafetyCheckStatus: "ClosedPassword" }),
    row({ AdID: "sample-store.example", SafetyCheckStatus: "Unsafe" }),
    row({ AdID: "sample-store.example", SafetyCheckStatus: "", ReadinessRead: "No" }),
  ]);
  const q = buildFixQueue(P, []);
  const cards = q.manual.filter(m => m.action === "rerun_safety_bos");
  expect(cards.map(m => m.adID).sort()).toEqual(["sample-store.example", "sample-store.example", "sample-store.example"]);
  expect(cards.find(m => m.adID === "sample-store.example")!.why).toMatch(/Inconclusive/);
  expect(cards.find(m => m.adID === "sample-store.example")!.why).toMatch(/Not Run/);
  // The send reads the same map the card was built from.
  const m = bosRerunVerdictMap(P);
  expect(m.get("sample-store.example")).toBe("Inconclusive");
  expect(m.get("sample-store.example")).toBe("Not Run");
  expect(m.get("sample-store.example")).toBe("Inconclusive");   // a card verdict; the 30 days hide it, the send re-checks them
  expect(m.has("sample-store.example")).toBe(false);
  expect(m.has("sample-store.example")).toBe(false);
  expect(m.has("sample-store.example")).toBe(false);
});
