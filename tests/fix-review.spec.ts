// tests/fix-review.spec.ts — every ✅ Fix Queue write needs a human REVIEW first (2026-12-10, ops:
// "it ran without my review"). Pure: the token store is passed in. Run with: npm run test:unit
import { test, expect } from "@playwright/test";
import { createReview, takeReview, REVIEW_TTL_MIN, type ReviewItem, type ReviewStore } from "../tools/modules/fix-review";

const item = (adID: string): ReviewItem => ({ adID, issue: "MISSING step", evidence: ["state: Shipped"], request: "POST x" });
const T0 = Date.parse("2026-12-10T12:00:00Z");

test.describe("fix-review — review before any write", () => {
  test("POSITIVE: the reviewed merchants (or a subset) pass once, case-insensitively", () => {
    const s: ReviewStore = new Map();
    const e = createReview(s, "walk", [item("A.myshopify.com"), item("b")], T0)!;
    expect(e.ids).toEqual(["A.myshopify.com", "b"]);
    expect(takeReview(s, e.token, "walk", ["sample-store.example"], T0 + 60_000)).toBeNull();
  });
  test("NEGATIVE: no token / unknown token ⇒ refused, nothing sent", () => {
    const s: ReviewStore = new Map();
    expect(takeReview(s, undefined, "walk", ["a"], T0)).toMatch(/Not reviewed/);
    expect(takeReview(s, "", "walk", ["a"], T0)).toMatch(/Not reviewed/);
    expect(takeReview(s, "nope", "walk", ["a"], T0)).toMatch(/Unknown review/);
  });
  test("NEGATIVE: a token is single-use", () => {
    const s: ReviewStore = new Map();
    const e = createReview(s, "move", [item("a")], T0)!;
    expect(takeReview(s, e.token, "move", ["a"], T0)).toBeNull();
    expect(takeReview(s, e.token, "move", ["a"], T0)).toMatch(/already used/);
  });
  test("NEGATIVE: another kind, an old review, a future-dated one ⇒ refused", () => {
    const s: ReviewStore = new Map();
    const e = createReview(s, "move", [item("a")], T0)!;
    expect(takeReview(s, e.token, "walk", ["a"], T0)).toMatch(/was for move/);
    expect(takeReview(s, e.token, "move", ["a"], T0 + (REVIEW_TTL_MIN + 1) * 60_000)).toMatch(/old/);
    expect(takeReview(s, e.token, "move", ["a"], T0 - 60_000)).toMatch(/unknown age/);
  });
  test("NEGATIVE: one merchant the review did not show ⇒ the WHOLE send is refused, token kept for a retry", () => {
    const s: ReviewStore = new Map();
    const e = createReview(s, "rfm_send", [item("a")], T0)!;
    expect(takeReview(s, e.token, "rfm_send", ["a", "z"], T0)).toMatch(/Not in the review: z/);
    expect(takeReview(s, e.token, "rfm_send", [], T0)).toMatch(/Nothing to send/);
    expect(takeReview(s, e.token, "rfm_send", ["a"], T0)).toBeNull();   // refusals did not consume it
  });
  test("NEGATIVE: an empty review gets no token; duplicates and blanks are shown once", () => {
    const s: ReviewStore = new Map();
    expect(createReview(s, "walk", [], T0)).toBeNull();
    expect(createReview(s, "walk", [item(" ")], T0)).toBeNull();
    expect(createReview(s, "walk", [item("a"), item("A"), item("b")], T0)!.ids).toEqual(["a", "b"]);
  });
  test("old entries are pruned as new reviews come in", () => {
    const s: ReviewStore = new Map();
    const old = createReview(s, "walk", [item("a")], T0)!;
    createReview(s, "walk", [item("b")], T0 + REVIEW_TTL_MIN * 60_000 * 5);
    expect(s.has(old.token)).toBe(false);
  });
});

// Parity 4e (2026-12-14): the Merchant Fixer real run and the off-waitlist pasted-list send need their own review.
import { mfReviewFor } from "../tools/modules/merchant-fixer";
import { rfmReviewItems } from "../tools/modules/rfm-offwaitlist";

test.describe("fix-review 4e — Merchant Fixer real run, off-waitlist list", () => {
  const row = (adID: string, issues: any[], extra: object = {}) => ({ adID, state: "Shipped", platform: "Shopify", pri: "P1", issues, held: [], historyVerified: true, ...extra });
  const last = (rows: any[], at = T0) => ({ at, opts: { dryRun: true, segment: "mcp", priorities: [1, 2, 3] }, rows });

  test("POSITIVE: one item per merchant the dry run would write, with every request and its evidence", () => {
    const r = mfReviewFor(last([row("a", [{ kind: "webhook", detail: "webhooks missing" }, { kind: "onboarding", detail: "Product Ingestion missing", stepKeys: ["ProductIngestion"] }],
      { held: [{ step: "Metadata Update", code: "already_triggered", reason: "fired once" }] })]), T0 + 60_000) as { items: ReviewItem[] };
    expect(r.items).toHaveLength(1);
    expect(r.items[0].issue).toBe("webhooks missing · Product Ingestion missing");
    expect(r.items[0].request).toContain('/portal-api/merchants/webhooks {advertiserIds:["a"]');
    expect(r.items[0].request).toContain('retrigger-onboarding-step {advertiserId:"a", stepKey:"ProductIngestion"}');
    expect(r.items[0].evidence.join("\n")).toContain("held (not sent): Metadata Update — fired once");
    expect(createReview(new Map(), "mf_run", r.items)?.kind).toBe("mf_run");
  });

  test("NEGATIVE: no dry run, a stale one, or nothing to write ⇒ no review (UNKNOWN never becomes a send)", () => {
    expect(mfReviewFor(null, T0)).toEqual({ error: expect.stringMatching(/No finished dry run/) });
    expect(mfReviewFor(last([row("a", [{ kind: "webhook", detail: "x" }])]), T0 + 61 * 60_000)).toEqual({ error: expect.stringMatching(/min old/) });
    expect(mfReviewFor(last([row("a", [{ kind: "onboarding", detail: "x", stepKeys: [] }])]), T0)).toEqual({ error: expect.stringMatching(/Nothing to review/) });
    expect(mfReviewFor(last([row("a", [{ kind: "webhook", detail: "x" }], { historyVerified: false })]), T0) as any)
      .toMatchObject({ items: [{ evidence: expect.arrayContaining([expect.stringMatching(/unverified/)]) }] });
  });

  test("RFM: a token for one kind never opens the other; a preview not in memory reads UNKNOWN", () => {
    const s: ReviewStore = new Map();
    const it = rfmReviewItems(["r1"], new Map());
    expect(it[0].evidence[0]).toMatch(/UNKNOWN/);
    const e = createReview(s, "rfm_list", it, T0)!;
    expect(takeReview(s, e.token, "mf_run", ["r1"], T0)).not.toBeNull();
    expect(takeReview(s, e.token, "rfm_list", ["r1", "r2"], T0)).not.toBeNull();
  });
});
