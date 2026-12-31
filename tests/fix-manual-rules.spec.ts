/**
 * tests/fix-manual-rules.spec.ts — the hand rules ops worked in Classic + Export on 2026-12-15, on Today.
 * Pure rules + fireWalk's manual branch with a fake portal (no browser, no network).
 */
import { test, expect } from "@playwright/test";
import * as path from "path";
import { pathToFileURL } from "url";
import {
  bosSafetyRerunDue, retryOnceRoute, unclassifiedErrorsOf, verifyMetadataRetry, verifyEnrichRetry,
  realUnsafeTodo, merchantSideMove, bugFixCard, jsUnknownReviewText, MANUAL_KEY, MANUAL_LEDGER, skipLiveDue, ingestFailedAfterTrigger, metadataRoute,
} from "../tools/modules/fix-manual-rules";
import { fireWalk, RETRIGGER_STEP_API, type FireDeps } from "../tools/modules/fix-walk";
import { escalationCandidates, ESCALATION_OWNERS } from "../tools/modules/fix-verify";
import { webhookStoreKind, webhookAuthReason, type PiRow, type StepIssue } from "../tools/modules/product-index";

const DAY = 86_400_000;
const NOW = Date.parse("2026-12-15T20:00:00Z");
const step = (stepName: string, errorMessage: string, status = "Failed"): StepIssue => ({ stepName, status, errorMessage } as StepIssue);
const row = (o: Partial<PiRow>): PiRow => ({ adID: "a", verdict: "failed", failedSteps: [], allSteps: [], manualTriggers: [], ...o } as unknown as PiRow);
// A wording no ownership rule knows (the export's "REVIEW — unclassified").
const NEW_WORDING = "Lifecycle commit rejected: revision token mismatch after 3 attempts";

test.describe("Blocked on Safety · SitescrapeFailed — the 30-day safety re-run", () => {
  test("POSITIVE: never checked, or last check over 30 days ago → due", () => {
    expect(bosSafetyRerunDue("Blocked on Safety", "SitescrapeFailed", "", NOW).due).toBe(true);
    expect(bosSafetyRerunDue("Blocked on Safety", "SitescrapeFailed", new Date(NOW - 31 * DAY).toISOString(), NOW).due).toBe(true);
  });
  test("NEGATIVE: the portal's own check on Dec 10 hides it until Jan 9, even with no hub re-run", () => {
    const d = bosSafetyRerunDue("Blocked on Safety", "SitescrapeFailed", "", NOW, "2026-12-10T08:00:00Z");
    expect(d.due).toBe(false);
    expect(d.hiddenUntil?.slice(0, 10)).toBe("2027-01-09");
  });
  test("NEGATIVE: the later of our re-run and the portal check counts", () => {
    const d = bosSafetyRerunDue("Blocked on Safety", "SitescrapeFailed", "2026-12-01T00:00:00Z", NOW, "2026-11-01T00:00:00Z");
    expect(d).toMatchObject({ due: false, hiddenUntil: "2026-12-31T00:00:00.000Z" });
  });
  test("UNKNOWN: an unreadable time is never offered; other verdicts and states are not this card", () => {
    expect(bosSafetyRerunDue("Blocked on Safety", "SitescrapeFailed", "yesterday-ish", NOW).due).toBe(false);
    expect(bosSafetyRerunDue("Blocked on Safety", "Unsafe", "", NOW).due).toBe(false);
    expect(bosSafetyRerunDue("Blocked on Merchant", "SitescrapeFailed", "", NOW).due).toBe(false);
  });
});

test.describe("retry once, then the owner", () => {
  test("never retriggered → retrigger; on record → escalate; history unread → UNKNOWN", () => {
    expect(retryOnceRoute(0)).toBe("retrigger");
    expect(retryOnceRoute(1)).toBe("escalate");
    expect(retryOnceRoute(null)).toBe("unknown");
    expect(retryOnceRoute(0, true)).toBe("escalate");   // the portal already skipped a trigger
  });

  test("unclassified errors: a new wording counts; enrichment and a known merchant-side cause do not", () => {
    const r = row({ failedSteps: [
      step("Metadata Update", NEW_WORDING),
      step("Enrichment Stage 2 status", "Enrichment Stage 2 status: Failed"),
      step("ProductIngestion", "WooCommerce credentials not found for advertiser a"),
    ] });
    expect(unclassifiedErrorsOf(r).map(u => u.step)).toEqual(["Metadata Update"]);
    // A failure the verifier proved false is not a live error.
    expect(unclassifiedErrorsOf(row({ failedSteps: [{ ...step("Metadata Update", NEW_WORDING), verified: "stale" } as StepIssue] }))).toEqual([]);
  });

  test("Metadata Update re-check: still unclassified / Metadata failed escalate; gone clears; unread is UNKNOWN", () => {
    expect(verifyMetadataRetry(null).verdict).toBe("unknown");
    expect(verifyMetadataRetry(row({ failedSteps: [step("Metadata Update", NEW_WORDING)] })).verdict).toBe("still_missing");
    expect(verifyMetadataRetry(row({ allSteps: [step("MetadataUpdate", "boom")] })).verdict).toBe("failed_now");
    expect(verifyMetadataRetry(row({ allSteps: [step("MetadataUpdate", "", "Success")] })).verdict).toBe("cleared");
  });

  test("Enrichment re-check: Skipped or Failed → the Enrichment team; Completed clears; running is not done", () => {
    expect(verifyEnrichRetry(row({ allSteps: [step("Enrichment", "", "Skipped")] }))).toMatchObject({ verdict: "failed_now" });
    expect(verifyEnrichRetry(row({ allSteps: [step("Enrichment Pipeline", "x", "Failed")] })).verdict).toBe("failed_now");
    expect(verifyEnrichRetry(row({ allSteps: [step("Enrichment", "", "Completed")] })).verdict).toBe("cleared");
    expect(verifyEnrichRetry(row({ allSteps: [step("Enrichment", "", "InProgress")] })).verdict).toBe("still_missing");
    expect(verifyEnrichRetry(row({ allSteps: [] })).verdict).toBe("unknown");
  });

  test("escalation after the retry: Shopify → Nada Kamel, WooCommerce → Richie Piyasirisilp, enrichment → the Enrichment team", () => {
    const esc = escalationCandidates({ walk: [], afterRetry: [
      { adID: "s1", platform: "Shopify", step: "MetadataUpdate", why: "still unclassified" },
      { adID: "w1", platform: "WooCommerce", step: "MetadataUpdate", why: "still unclassified" },
      { adID: "e1", platform: "Shopify", step: "Enrichment", why: "still stale" },
    ] });
    const by = new Map(esc.map(e => [e.adID, e]));
    expect(by.get("s1")).toMatchObject({ kind: "retrigger_not_cleared", owner: ESCALATION_OWNERS.shopify });
    expect(by.get("w1")).toMatchObject({ owner: ESCALATION_OWNERS.woocommerce, team: "WooCommerce" });
    expect(by.get("e1")).toMatchObject({ owner: ESCALATION_OWNERS.enrichment, team: "Enrichment" });
    expect(ESCALATION_OWNERS.shopify).toBe("Nada Kamel");
    expect(ESCALATION_OWNERS.woocommerce).toBe("Richie Piyasirisilp");
  });
});

test.describe("status rules", () => {
  test("Real Unsafe: uninstalled drops; BoM + JS on or off moves to BoS; JS blank stays for a person", () => {
    expect(realUnsafeTodo("Uninstalled", "true")).toBe("drop");
    expect(realUnsafeTodo("Blocked on Merchant", "true")).toBe("move_bos");
    expect(realUnsafeTodo("Blocked on Merchant", "false")).toBe("move_bos");
    expect(realUnsafeTodo("Blocked on Merchant", "")).toBe("review_js_unknown");
  });
  test("Merchant-Side: a move only outside Blocked on Merchant / Safety, never on an undetermined cause", () => {
    const mb = { kind: "auth", label: "credentials", determined: true };
    expect(merchantSideMove("Processing", mb, false, 3)).toBeTruthy();
    expect(merchantSideMove("Blocked on Merchant", mb, false, 3)).toBeFalsy();
    expect(merchantSideMove("Blocked on Safety", mb, false, 3)).toBeFalsy();
    expect(merchantSideMove("Processing", { ...mb, determined: false }, false, 3)).toBeFalsy();
  });
  test("Bug Fixing actions map to their cards; JS Unknown shows the site AND the onboarding message", () => {
    expect(["FIX TEST", "RE-RUN TEST", "FIX CONFIG", "UNKNOWN — x", "OK"].map(bugFixCard))
      .toEqual(["bug_fix_test", "bug_rerun_test", "bug_fix_config", "bug_unknown", null]);
    expect(jsUnknownReviewText({ verdict: "INACCESSIBLE", reason: "unavailable" }, "x")).toBeNull();
    expect(jsUnknownReviewText({ verdict: "ACCESSIBLE", reason: "" }, "Product Ingestion FAILED")).toMatch(/UP.*Onboarding tab: Product Ingestion FAILED/);
  });
});

// ── fireWalk: the manual writes are re-decided at the send ─────────────────────

const failedPayload = (msg: string) => ({ onboardingSummary: { steps: { metadataUpdate: { stepName: "Metadata Update", success: false, errorMessage: msg } } } });
function deps(o: { summary?: unknown; count?: number; guard?: { allow: boolean; reason: string } | null } = {}) {
  const posts: { url: string; body: any }[] = [], recorded: string[] = [];
  const r = row({ adID: "m1" });
  const d: FireDeps = {
    readSummary: async () => (o.summary === undefined ? failedPayload(NEW_WORDING) : o.summary),
    post: async (url, body) => { posts.push({ url, body }); return { ok: true, status: 200, json: {} }; },
    rowFor: () => r,
    planFor: () => ({ stop: { code: "done", why: "" } }) as any,
    inPriority: () => ({ ok: true, label: "P1" }),
    guardFor: () => (o.guard === undefined ? null : o.guard) as any,
    milvusFiredToday: () => 0,
    historyFor: () => ({ count: o.count ?? 0, last: o.count ? "2026-12-14T00:00:00Z" : "" }),
    record: (ad, a) => recorded.push(`${ad}|${a}`),
    log: () => {}, sleep: async () => {},
  };
  return { d, posts, recorded };
}
const meta = { adID: "m1", key: MANUAL_KEY.metadata_unclassified, action: "metadata_unclassified" as const };
const enrich = { adID: "m1", key: MANUAL_KEY.enrich_stale, action: "enrich_stale" as const };

test.describe("fireWalk — Metadata Update / Enrichment retry", () => {
  test("POSITIVE: never retriggered and the error is still there → one MetadataUpdate, recorded", async () => {
    const { d, posts, recorded } = deps();
    const [out] = await fireWalk([meta], new Set(), d);
    expect(out.outcome).toBe("sent");
    expect(posts).toEqual([{ url: RETRIGGER_STEP_API, body: { advertiserId: "m1", stepKey: "MetadataUpdate" } }]);
    expect(recorded).toEqual([`m1|${MANUAL_LEDGER.metadata_unclassified}`]);
  });
  test("NEGATIVE: sent before and Metadata Update FAILED since → refused failed_after_trigger (a person), nothing posted", async () => {
    const { d, posts } = deps({ count: 1 });
    const [out] = await fireWalk([meta], new Set(), d);
    expect(out).toMatchObject({ outcome: "refused" });
    expect(out.why).toMatch(/^failed_after_trigger/);
    expect(posts).toEqual([]);
  });
  test("NEGATIVE: sent less than 24h ago → refused awaiting_result, nothing posted", async () => {
    const { d, posts } = deps({ count: 1 });
    d.historyFor = () => ({ count: 1, last: new Date(Date.now() - 3 * 3600_000).toISOString() });
    const [out] = await fireWalk([meta], new Set(), d);
    expect(out.why).toMatch(/^awaiting_result/);
    expect(posts).toEqual([]);
  });
  test("POSITIVE: sent before, Metadata Update did not fail, another step still unclassified → sent again (not once-only)", async () => {
    const other = { onboardingSummary: { steps: { productIngestion: { stepName: "Product Ingestion", success: false, errorMessage: NEW_WORDING } } } };
    const { d, posts } = deps({ count: 1, summary: other });
    const [out] = await fireWalk([meta], new Set(), d);
    expect(out.outcome).toBe("sent");
    expect(posts[0].body).toEqual({ advertiserId: "m1", stepKey: "MetadataUpdate" });
  });
  test("NEGATIVE: stale Enrichment stays once-only — already retriggered → tried_once", async () => {
    const { d, posts } = deps({ count: 1 });
    const [out] = await fireWalk([enrich], new Set(), d);
    expect(out.why).toMatch(/^tried_once/);
    expect(posts).toEqual([]);
  });
  test("NEGATIVE: the error is gone on the fresh read → nothing sent", async () => {
    const { d, posts } = deps({ summary: { onboardingSummary: { steps: { metadataUpdate: { stepName: "Metadata Update", success: true } } } } });
    const [out] = await fireWalk([meta], new Set(), d);
    expect(out.why).toMatch(/^resolved/);
    expect(posts).toEqual([]);
  });
  test("UNKNOWN: the summary cannot be re-read → unread, nothing sent", async () => {
    const { d, posts } = deps({ summary: null });
    expect((await fireWalk([meta], new Set(), d))[0].outcome).toBe("unread");
    expect(posts).toEqual([]);
  });
  test("the retrigger guardrail still decides; a wrong key is refused", async () => {
    const g = deps({ guard: { allow: false, reason: "cooldown" } });
    expect((await fireWalk([enrich], new Set(), g.d))[0].why).toMatch(/^guardrail: cooldown/);
    expect(g.posts).toEqual([]);
    const k = deps();
    expect((await fireWalk([{ ...enrich, key: "ProductIngestion" }], new Set(), k.d))[0].why).toMatch(/^not_tool_key/);
  });
  test("Enrichment retry: never retriggered → one Enrichment step, recorded", async () => {
    const { d, posts, recorded } = deps();
    expect((await fireWalk([enrich], new Set(), d))[0].outcome).toBe("sent");
    expect(posts[0].body).toEqual({ advertiserId: "m1", stepKey: "Enrichment" });
    expect(recorded).toEqual([`m1|onboarding:Enrichment`]);
  });
});

test.describe("fireWalk — a send that cannot be confirmed, or an item that throws (2026-12-16)", () => {
  test("a hand-fired Metadata Update in the Discussion counts as sent before; an unread Discussion is UNKNOWN", async () => {
    const a = deps();
    a.d.rowFor = () => row({ adID: "m1", manualTriggers: [{ step: "MetadataUpdate", at: "2026-12-10T00:00:00Z" }] as any });
    const [x] = await fireWalk([meta], new Set(), a.d);
    expect(x.outcome).toBe("refused"); expect(x.why).toMatch(/^failed_after_trigger/); expect(a.posts).toEqual([]);
    const b = deps();
    b.d.rowFor = () => row({ adID: "m1", manualTriggers: undefined });
    const [y] = await fireWalk([meta], new Set(), b.d);
    expect(y.outcome).toBe("unread"); expect(y.why).toMatch(/^history_unknown/); expect(b.posts).toEqual([]);
  });
  test("no answer to the POST: UNKNOWN on the row, but recorded as triggered so it is not sent twice", async () => {
    const { d, recorded } = deps();
    d.post = async () => { throw new Error("socket hang up"); };
    const [x] = await fireWalk([meta], new Set(), d);
    expect(x.outcome).toBe("unread");
    expect(x.why).toMatch(/MAY have reached the portal/);
    expect(recorded).toEqual([`m1|${MANUAL_LEDGER.metadata_unclassified}`]);
  });
  // 2026-12-16, ops: a failed item never aborts a bulk retrigger — it is logged and the batch goes on (429 still stops).
  test("an item that throws keeps the rows already sent, is logged, and the rest of the batch still runs", async () => {
    const { d, posts } = deps();
    const r2 = row({ adID: "m2" });
    const base = d.rowFor;
    d.rowFor = (a: string) => (a === "m2" ? r2 : base(a));
    const realGuard = d.guardFor;
    d.guardFor = (r: any, p: any) => { if (r.adID === "m2") throw new TypeError("Cannot read properties of undefined (reading 'replace')"); return realGuard(r, p); };
    const out = await fireWalk([meta, { ...meta, adID: "m2" }, { ...enrich, adID: "m3" }], new Set(), d);
    expect(out.map(o => o.outcome).slice(0, 2)).toEqual(["sent", "unread"]);
    expect(out[1].why).toMatch(/^error: TypeError/);
    expect(out[2].outcome).not.toBe("skipped");
    expect(posts.length).toBe(out.filter(o => o.outcome === "sent").length);
  });
});

// ── The Today board ─────────────────────────────────────────────────────────────

const importEsm = new Function("u", "return import(u)") as (u: string) => Promise<any>;
const APP = path.join(__dirname, "..", "tools", "public", "app");
test("board: the new review and person cards land once each; the write plan sends adID + key + action", async () => {
  const { boardFrom } = await importEsm(pathToFileURL(path.join(APP, "board.mjs")).href);
  const { planFor, bodyFor } = await importEsm(pathToFileURL(path.join(APP, "writes.mjs")).href);
  const q = {
    loaded: true, walk: [], manual: [
      { adID: "u1", platform: "Shopify", state: "Processing", band: "P3", action: "metadata_unclassified", key: "MetadataUpdate", why: "x" },
      { adID: "e1", platform: "Shopify", state: "Shipped", band: "P1", action: "enrich_stale", key: "Enrichment", why: "y" },
    ],
    notices: [
      { adID: "s1", card: "safety_cleared", text: "monitor" },
      { adID: "o1", card: "ours_also", text: "ours" },
      { adID: "u2", card: "unclassified_escalate", text: "still" },
      { adID: "e2", card: "enrich_escalate", text: "still" },
    ],
  };
  const b = boardFrom(q);
  const ids = (cs: any[]) => cs.map(c => c.id);
  expect(ids(b.review)).toEqual(expect.arrayContaining(["manual:metadata_unclassified", "manual:enrich_stale"]));
  expect(ids(b.person)).toEqual(expect.arrayContaining(["note:safety_cleared", "note:ours_also"]));
  // 2026-12-16 (ops): the escalations after one retrigger sit in Needs your review, not Needs a person.
  expect(ids(b.review)).toEqual(expect.arrayContaining(["note:unclassified_escalate", "note:enrich_escalate"]));
  expect(b.review.find((c: any) => c.id === "note:unclassified_escalate").action).toBe("Record escalation");
  expect(b.person.find((c: any) => c.id === "note:safety_cleared").action).toBe("Copy adIDs");   // monitoring only
  const plan = planFor("manual:metadata_unclassified", q, null);
  expect(plan).toMatchObject({ kind: "manual", label: "Retrigger Metadata Update", ids: ["u1"] });
});

test.describe("webhook check wording (Webhooks sheet, 2026-12-15)", () => {
  const wh = (webhookDetail: string) => row({ webhookVerdict: "unknown", webhookDetail } as Partial<PiRow>);
  test("404 NotFound and 'token temporarily unavailable' ask for the storefront check; 401 / refresh token are the merchant's", () => {
    // Any 404 reads "store_gone" first (the shared ingest rule); buildFixQueue treats it as the 404 path, like "shop_not_found".
    expect(["store_gone", "shop_not_found"]).toContain(webhookStoreKind(wh("Shopify Admin API error (404 Not Found): Not Found")));
    expect(webhookStoreKind(wh("Token for shop sample-store.example is temporarily unavailable"))).toBe("token_unavailable");
    expect(webhookAuthReason(wh("(401 Unauthorized) Invalid API key or access token"))).toMatch(/reconnect/);
    expect(webhookAuthReason(wh("everything fine"))).toBe("");
    // A registered verdict is never a store suspect, whatever the text says.
    expect(webhookStoreKind(row({ webhookVerdict: "registered", webhookDetail: "404 not found" } as Partial<PiRow>))).toBe("");
  });
});

// ── The card rules at the send (ops, 2026-12-16) ───────────────────────────────
test.describe("card rules: the guardrail is asked in card mode; Product Ingestion at most once in 30 days", () => {
  const ingest = { adID: "m1", key: MANUAL_KEY.ingest_after_404, action: "ingest_after_404" as const };
  const daysAgo = (n: number) => new Date(Date.now() - n * DAY).toISOString();
  function ingestDeps(o: { ledgerLast?: string; disc?: { step: string; at: string }[] | undefined } = {}) {
    const x = deps();
    x.d.rowFor = () => row({ adID: "m1", manualTriggers: ("disc" in o ? o.disc : []) as any });
    x.d.historyFor = () => ({ count: o.ledgerLast ? 1 : 0, last: o.ledgerLast ?? "" });
    let opened = 0;
    (x.d as any).storeOpenNow = async () => { opened++; return { allow: true, code: "store_up", why: "UP" }; };
    return { ...x, opened: () => opened };
  }
  test("Metadata Update is sent with card = true to the guardrail", async () => {
    const { d } = deps();
    const seen: any[] = [];
    d.guardFor = (_r: any, p: any) => { seen.push(p.next); return null as any; };
    await fireWalk([meta], new Set(), d);
    expect(seen[0]).toMatchObject({ key: "MetadataUpdate", card: true });
  });
  test("an Enrichment retry that is NOT one of the four cards keeps the ordinary guardrail", async () => {
    const { d } = deps();
    const seen: any[] = [];
    d.guardFor = (_r: any, p: any) => { seen.push(p.next); return null as any; };
    await fireWalk([enrich], new Set(), d);
    expect(seen[0].card).toBe(false);
  });
  test("POSITIVE: no Product Ingestion in 30 days → the storefront is checked and one is sent", async () => {
    const x = ingestDeps({ ledgerLast: daysAgo(45), disc: [{ step: "ProductIngestion", at: daysAgo(40) }] });
    const [out] = await fireWalk([ingest], new Set(), x.d);
    expect(out.outcome).toBe("sent");
    expect(x.posts[0].body).toEqual({ advertiserId: "m1", stepKey: "ProductIngestion" });
  });
  test("NEGATIVE: a Product Ingestion from the hub 10 days ago → refused before the storefront is even opened", async () => {
    const x = ingestDeps({ ledgerLast: daysAgo(10) });
    const [out] = await fireWalk([ingest], new Set(), x.d);
    expect(out.outcome).toBe("refused");
    expect(out.why).toMatch(/^tried_once: Product Ingestion was sent/);
    expect(x.opened()).toBe(0);
    expect(x.posts).toEqual([]);
  });
  test("NEGATIVE: a hand-fired Product Ingestion in the Discussion 5 days ago counts the same", async () => {
    const x = ingestDeps({ disc: [{ step: "Product Ingestion", at: daysAgo(5) }] });
    expect((await fireWalk([ingest], new Set(), x.d))[0].why).toMatch(/^tried_once/);
    expect(x.posts).toEqual([]);
  });
  test("UNKNOWN: the Discussion was not read → unread, nothing sent", async () => {
    const x = ingestDeps({ disc: undefined });
    const [out] = await fireWalk([ingest], new Set(), x.d);
    expect(out.outcome).toBe("unread");
    expect(out.why).toMatch(/^history_unknown/);
    expect(x.posts).toEqual([]);
  });
});

// ── Reshaped retry rule (ops, 2026-12-16) ─────────────────────────────────────────────
test.describe("Not Live skip, failed-after-trigger and Metadata Update routing", () => {
  const base = (o: Record<string, unknown> = {}) => row({ adID: "s1", ...o } as any);
  const notLive = { enrichSkips: [{ reason: "not_live", ts: "2026-12-10T00:00:00Z" }], enrichSkipReason: "not_live" };
  test("not_live skip on Shipped / Flighting ⇒ the skip-live send is due", () => {
    for (const st of ["Shipped", "Flighting"]) {
      const e = skipLiveDue(base(notLive), st);
      expect(e, st).not.toBeNull();
      expect(e!.exact).toBe("Enrichment skipped (reason: not_live) 2026-12-10");
    }
  });
  test("NEG: not_live on Merchant Testing / Processing is by design; a blank state is UNKNOWN; both ⇒ nothing", () => {
    for (const st of ["Merchant Testing", "Processing", "Bug Fixing", ""]) expect(skipLiveDue(base(notLive), st), st || "(blank)").toBeNull();
  });
  test("NEG: the newest skip is not not_live ⇒ not the skip-live route", () => {
    expect(skipLiveDue(base({ enrichSkips: [{ reason: "already_triggered", ts: "2026-12-11T00:00:00Z" }, { reason: "not_live", ts: "2026-12-10T00:00:00Z" }] }), "Shipped")).toBeNull();
    expect(skipLiveDue(base(), "Shipped")).toBeNull();
  });
  test("ingestFailedAfterTrigger: needs a trigger (ledger or Discussion) AND Product Ingestion FAILED", () => {
    const failed = { failedSteps: [{ stepName: "Product Ingestion", status: "Failed", errorMessage: "x" }] };
    expect(ingestFailedAfterTrigger(base(failed), 1)).toBe(true);
    expect(ingestFailedAfterTrigger(base({ ...failed, manualTriggers: [{ step: "ProductIngestion", at: "2026-12-01T00:00:00Z" }] }), 0)).toBe(true);
    expect(ingestFailedAfterTrigger(base(failed), 0)).toBe(false);
    expect(ingestFailedAfterTrigger(base(), 1)).toBe(false);
  });
  test("metadataRoute: never ⇒ retrigger · inside 24h ⇒ awaiting · FAILED after ⇒ escalate · else retrigger · unread ⇒ unknown", () => {
    const NOW = Date.parse("2026-12-16T12:00:00Z");
    const mdFailed = base({ allSteps: [{ stepName: "Metadata Update", status: "Failed", errorMessage: "x" }] });
    const clean = base({ allSteps: [{ stepName: "Metadata Update", status: "Completed" }] });
    expect(metadataRoute(clean, 0, "", NOW)).toBe("retrigger");
    expect(metadataRoute(mdFailed, 1, "2026-12-16T06:00:00Z", NOW)).toBe("awaiting");
    expect(metadataRoute(mdFailed, 1, "2026-12-14T00:00:00Z", NOW)).toBe("escalate");
    expect(metadataRoute(clean, 1, "2026-12-14T00:00:00Z", NOW)).toBe("retrigger");
    expect(metadataRoute(clean, 1, "", NOW)).toBe("awaiting");
    expect(metadataRoute(clean, null, "", NOW)).toBe("unknown");
  });
  test("fire: Product Ingestion sent before and FAILED since ⇒ refused failed_after_trigger before the storefront is opened", async () => {
    const x = deps();
    x.d.rowFor = () => row({ adID: "m1", manualTriggers: [], failedSteps: [{ stepName: "Product Ingestion", status: "Failed", errorMessage: "x" }] } as any);
    x.d.historyFor = () => ({ count: 1, last: new Date(Date.now() - 45 * DAY).toISOString() });
    let opened = 0;
    (x.d as any).storeOpenNow = async () => { opened++; return { allow: true, code: "store_up", why: "UP" }; };
    const [out] = await fireWalk([{ adID: "m1", key: MANUAL_KEY.ingest_after_404, action: "ingest_after_404" as const }], new Set(), x.d);
    expect(out.why).toMatch(/^failed_after_trigger/);
    expect(opened).toBe(0);
    expect(x.posts).toEqual([]);
  });
});

// 2026-12-19 (live): 236 merchants, ONE shard, offered "retrigger Metadata Update" — 26 already sent, still there.
import { failedStepOwner as fsoT, classifyIngestError as cieT } from "../tools/modules/product-index";
test("index shard / capacity wordings are OURS — never an unclassified Metadata Update retrigger", () => {
  const shard = "Failed to determine indexer state for shard 'shard-products-v1-e7bcfcdb'.";
  const cap = "No index resource with sufficient capacity for shard assignment across all regions: westus2, eastus";
  for (const [stepName, text] of [["Shard Index Creation", shard], ["Metadata Update", shard], ["Shard Index Creation", cap]]) {
    expect(fsoT(stepName, text).side).toBe("ours");
    expect(cieT(stepName, text).verdict).toBe("Ours");
    expect(unclassifiedErrorsOf(row({ failedSteps: [step(stepName, text)] }))).toEqual([]);
  }
  expect(fsoT("Shard Index Creation", shard).label).toMatch(/index shard state unreadable/);
});

// 2026-12-19 (live): the stale-enrichment card offered 5 merchants; the send refused all 5.
import { enrichStaleRoute } from "../tools/modules/fix-manual-rules";
test("stale-enrichment card: the send's own count and the Completed refusal — never offers what the send refuses", () => {
  // Completed Enrichment ⇒ the Enrichment team (config reset), never a retrigger card.
  expect(enrichStaleRoute([], 0, false, true)).toBe("escalate");
  // A hand-fired Enrichment trigger in the Discussion counts, as at the send.
  expect(enrichStaleRoute([{ step: "Enrichment" }], 0, false, false)).toBe("escalate");
  expect(enrichStaleRoute([{ step: "Metadata Update" }], 0, false, false)).toBe("retrigger");
  // Unread Discussion ⇒ UNKNOWN (not offered).
  expect(enrichStaleRoute(undefined, 0, false, false)).toBe("unknown");
  expect(enrichStaleRoute([], 1, false, false)).toBe("escalate");
  expect(enrichStaleRoute([], 0, true, false)).toBe("escalate");
});

// 2026-12-19 (live): the Metadata Update re-check ran ~3 min after the send, read the OLD error and listed 4 merchants
// for escalation. A step that has not run since the send is "result later", never an escalation.
test("Metadata Update re-check: not run since the send ⇒ pending_result (no escalation); ran since ⇒ judged", () => {
  const sentAt = "2026-12-20T01:18:00.000Z";
  const old = { ...step("MetadataUpdate", "", "Success"), startAt: "2026-12-10T00:00:00Z", endAt: "2026-12-10T00:01:00Z" };
  const stillErr = row({ allSteps: [old], failedSteps: [step("Metadata Update", NEW_WORDING)] });
  expect(verifyMetadataRetry(stillErr, sentAt).verdict).toBe("pending_result");
  const ranOk = row({ allSteps: [{ ...old, startAt: "2026-12-20T01:25:00Z", endAt: "2026-12-20T01:26:00Z" }], failedSteps: [step("Metadata Update", NEW_WORDING)] });
  expect(verifyMetadataRetry(ranOk, sentAt).verdict).toBe("still_missing");
  const ranFail = row({ allSteps: [{ ...step("MetadataUpdate", "boom"), startAt: "2026-12-20T01:25:00Z", endAt: "2026-12-20T01:26:00Z" }] });
  expect(verifyMetadataRetry(ranFail, sentAt).verdict).toBe("failed_now");
  // An OLD failure on the step (before the send) is not this send's answer.
  const oldFail = row({ allSteps: [{ ...step("MetadataUpdate", "boom"), startAt: "2026-12-10T00:00:00Z", endAt: "2026-12-10T00:01:00Z" }] });
  expect(verifyMetadataRetry(oldFail, sentAt).verdict).toBe("pending_result");
});

// 2026-12-28, ops: "reason code need to be more information" — poke-jeux read "Enrichment InProgress" after the retrigger,
// while its Discussion said "Enrichment was skipped (reason: already_triggered)" at 11:56.
test("Enrichment re-check: a Discussion skip after the send is the answer, verbatim with its meaning; none read ⇒ said", async () => {
  const { verifyEnrichRetry, skipsAfter } = await import("../tools/modules/fix-manual-rules");
  const r = { adID: "sample-store.example", verdict: "fail", allSteps: [{ stepName: "Enrichment", status: "InProgress", errorMessage: "" }] } as any;
  const sent = "2026-12-28T19:55:30Z";
  const skip = { reason: "already_triggered", ts: "2026-12-28T19:56:04Z", text: "Enrichment was skipped (reason: already_triggered)" };
  const old = { reason: "not_live", ts: "2026-12-20T00:00:00Z", text: "Enrichment was skipped (reason: not_live)" };
  expect(skipsAfter([skip, old], sent)).toEqual([skip]);
  expect(skipsAfter(null, sent)).toBeUndefined();
  const v = verifyEnrichRetry(r, skipsAfter([skip, old], sent));
  expect(v).toMatchObject({ verdict: "failed_now", revealed: "already_triggered" });
  expect(v.why).toMatch(/^Discussion 2026-12-28 19:56: "Enrichment was skipped \(reason: already_triggered\)" — the pipeline DISCARDED this retrigger/);
  // No skip since the send ⇒ the tab answers, and says the Discussion was read; not read ⇒ says so.
  expect(verifyEnrichRetry(r, [])).toMatchObject({ verdict: "still_missing", why: expect.stringMatching(/no skip in the Discussion since the send/) });
  expect(verifyEnrichRetry(r, undefined).why).toMatch(/Discussion not read/);
  // An unknown reason is shown verbatim, never guessed.
  expect(verifyEnrichRetry(r, [{ reason: "new_reason", ts: "2026-12-28T19:56:04Z", text: "Enrichment was skipped (reason: new_reason)" }]).why)
    .toMatch(/no rule names what this reason means/);
});

// 2026-12-28, ops: "after trigger the tests, only succeed or unsucceed. only way to check is MerchantPortal discussion"
// (cq5jvu-ff: the tool page saw no request after the click — UNREAD).
test("Trigger Tests: the Discussion answers — PASSED · FAILED again · triggered, waiting · not seen · unread", async () => {
  const { verifyTestFromDiscussion } = await import("../tools/modules/fix-manual-rules");
  const sent = "2026-12-28T20:00:00Z";
  expect(verifyTestFromDiscussion({ status: "pass", finishedAt: "2026-12-28T20:40:00Z", triggeredAt: "2026-12-28T20:00:05Z" }, sent))
    .toMatchObject({ verdict: "cleared", reached: true, why: expect.stringMatching(/^PASSED — Discussion: Tests finished 2026-12-28 20:40 UTC/) });
  expect(verifyTestFromDiscussion({ status: "fail", finishedAt: "2026-12-28T20:40:00Z", triggeredAt: "" }, sent))
    .toMatchObject({ verdict: "failed_now", reached: true, why: expect.stringMatching(/^FAILED again/) });
  expect(verifyTestFromDiscussion({ status: "fail", finishedAt: "2026-12-20T00:00:00Z", triggeredAt: "2026-12-28T20:00:05Z" }, sent))
    .toMatchObject({ verdict: "pending_result", reached: true });
  expect(verifyTestFromDiscussion({ status: "fail", finishedAt: "2026-12-20T00:00:00Z", triggeredAt: "2026-12-20T00:00:00Z" }, sent))
    .toMatchObject({ verdict: "unknown", reached: false, why: expect.stringMatching(/no test trigger since the click/) });
  expect(verifyTestFromDiscussion(null, sent)).toMatchObject({ verdict: "unknown", reached: false });
});

test("Trigger Tests: a click the tool page saw no request for reads SENT once the Discussion shows the trigger", async () => {
  const { verifyFired } = await import("../tools/modules/fix-walk");
  const rows: any[] = [
    { adID: "sample-store.example", key: "TriggerTests", action: "rerun_test", outcome: "unread", at: "2026-12-28T20:00:00Z",
      why: "tool_page: clicked Trigger Tests, but the page sent no request — UNKNOWN; it may be asking to confirm" },
    { adID: "sample-store.example", key: "TriggerTests", action: "first_test", outcome: "unread", at: "2026-12-28T20:00:00Z",
      why: "tool_page: clicked Trigger Tests, but the page sent no request — UNKNOWN" },
  ];
  const disc: Record<string, any> = {
    "sample-store.example": { status: "fail", finishedAt: "2026-12-20T00:00:00Z", triggeredAt: "2026-12-28T20:00:03Z" },
    "sample-store.example": { status: "", finishedAt: "", triggeredAt: "" },
  };
  await verifyFired(rows, { readSummary: async () => null, readWebhooks: async () => new Map(), rowFor: () => undefined, planFor: () => ({} as any),
    readTestDiscussion: async (a: string) => disc[a] } as any);
  expect(rows[0]).toMatchObject({ outcome: "sent", verify: { verdict: "pending_result" } });
  expect(rows[0].why).toMatch(/the Discussion shows the tests were triggered/);
  expect(rows[1]).toMatchObject({ outcome: "unread", verify: { verdict: "unknown" } });   // not seen ⇒ stays UNKNOWN
});

test("Trigger Tests: a no-request click alone still schedules the re-check; any other UNREAD does not", async () => {
  const { nextVerifyInSec, needsReCheck } = await import("../tools/modules/fix-walk");
  const click = { outcome: "unread", action: "rerun_test", why: "tool_page: clicked Trigger Tests, but the page sent no request" };
  expect(needsReCheck(click)).toBe(true);
  expect(nextVerifyInSec([click], 0)).not.toBeNull();
  expect(needsReCheck({ outcome: "unread", action: "retrigger_step", why: "no answer — timed out" })).toBe(false);
  expect(nextVerifyInSec([{ outcome: "unread", action: "retrigger_step", why: "x" }], 0)).toBeNull();
});

// 2026-12-28, live (indiacosmeticsschweiz): "Stage 2: Queued on Shipped" went to its owner as "Retriggered Enrichment
// once, still not fixed". Ops: "If Enrichment status appeared as Queued or in progress, should be excluded, since it takes
// time. normally these never failed, but it take the time."
test("Stage 2 Queued / In Progress on a Live merchant: no skip-live card, no escalation — running; NotStarted still due", async () => {
  const { skipLiveDue, enrichExactError } = await import("../tools/modules/fix-manual-rules");
  const s2 = (x: string) => ({ stepName: "Enrichment Stage 2 status", errorMessage: `Enrichment Stage 2 status: ${x}`, verified: "confirmed" });
  const r = (x: string) => ({ adID: "sample-store.example", failedSteps: [s2(x)], enrichSkips: [], enrichSkipReason: "already_triggered" } as any);
  for (const x of ["Queued", "In Progress", "InProgress"]) for (const st of ["Shipped", "Flighting"]) {
    expect(enrichExactError(r(x), st)?.route, `${st} · ${x}`).toBe("running");
    expect(skipLiveDue(r(x), st), `${st} · ${x}`).toBeNull();
  }
  expect(skipLiveDue(r("NotStarted"), "Shipped")).not.toBeNull();
});
