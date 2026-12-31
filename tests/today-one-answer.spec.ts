/**
 * tests/today-one-answer.spec.ts — the 2026-12-17 UX review of Today: one merchant, one answer.
 *   1. A failed step the failed-step rule names (e.g. 402 "shop may be gone") is never ALSO an "unclassified error" retry.
 *   2. An unclassified failure: the one Metadata Update retry first — not also an escalation on the stop card.
 *   3. A webhook check that DID answer (404 / token / store down) is not also "webhook readiness not read".
 *   4. Real Unsafe with a blank JS flag in Blocked on Merchant: one person card, not two.
 *   5. A Bug Fixing UNKNOWN is not also "the onboarding payload could not be read".
 *   6. The "ours too" hint of a pre-onboarding merchant rides on its upload row.
 *   7. Plain names on titles (no internal keys / sheet names).
 */
import { test, expect } from "@playwright/test";
import path from "path";
import { pathToFileURL } from "url";
import { unclassifiedErrorsOf } from "../tools/modules/fix-manual-rules";
import type { PiRow } from "../tools/modules/product-index";

const importEsm = new Function("u", "return import(u)") as (u: string) => Promise<any>;
const board = async (q: unknown) => (await importEsm(pathToFileURL(path.join(__dirname, "..", "tools", "public", "app", "board.mjs")).href)).boardFrom(q);
const failed = (stepName: string, errorMessage: string): PiRow => ({
  adID: "x", verdict: "failed", failedSteps: [{ stepName, status: "Failed", errorMessage }],
  allSteps: [{ stepName, status: "Failed", errorMessage }], manualTriggers: [],
} as unknown as PiRow);
const ids = (c: { items: { adID: string }[] } | undefined) => (c?.items ?? []).map(i => i.adID);

test("1. unclassifiedErrorsOf agrees with failedStepOwner: a 402 on Metadata Update is the store rule's, not 'unclassified'", () => {
  expect(unclassifiedErrorsOf(failed("MetadataUpdate", 'Shopify Admin API error (402 PaymentRequired): {"errors":"Unavailable Shop"}'))).toEqual([]);
  expect(unclassifiedErrorsOf(failed("MetadataUpdate", "Shopify StoreFront API error: 502 Bad Gateway"))).toEqual([]);   // ours
  expect(unclassifiedErrorsOf(failed("MetadataUpdate", ""))).toEqual([]);                                                // no text: a person
  expect(unclassifiedErrorsOf(failed("ProductIngestion", "Something nobody has a rule for")).map(u => u.step)).toEqual(["ProductIngestion"]);
});

test("2–7 on the board: each merchant answered once, titles in plain words", async () => {
  const w = (adID: string, code: string, extra: object = {}) => ({ adID, platform: "Shopify", state: "Shipped", band: "P1", stop: { code, why: `${code} why` }, ...extra });
  const q = {
    loaded: true, indexed: true,
    walk: [
      w("unc", "failed_needs_human", { failed: { step: "ProductIngestion", error: "x", side: "unclassified", label: "" } }),
      w("unc-esc", "failed_needs_human", { failed: { step: "ProductIngestion", error: "x", side: "unclassified", label: "" } }),
      w("wh404", "webhook_unread"), w("whtok", "webhook_unread"), w("whdown", "webhook_unread"),
      w("whother", "webhook_unread"),            // on an UNRELATED card only — stays on the UNKNOWN card
      w("bugunk", "unread"), w("plainunk", "unread"),
    ],
    move: [{ adID: "whdown", from: "Shipped", target: "Store Unavailable", source: "Store Unavailable (Confirmed)", why: "down", confirm: false },
      { adID: "bos", from: "Blocked on Safety", target: "Processing", source: "Blocked on Safety - Action", why: "safe", confirm: false }],
    manual: [{ adID: "unc", platform: "Shopify", state: "Shipped", band: "P1", action: "metadata_unclassified", key: "MetadataUpdate", why: "Unclassified error" },
      { adID: "wh404", platform: "Shopify", state: "Shipped", band: "P1", action: "ingest_after_404", key: "ProductIngestion", why: "404 UP" }],
    notices: [
      { adID: "unc-esc", card: "unclassified_escalate", text: "still unclassified after a retry" },
      { adID: "whtok", card: "token_store_up", text: "token · UP" },
      { adID: "whother", card: "no_clarity", text: "no Analytics project" },
      { adID: "ru", card: "real_unsafe_review", text: "Unsafe · JS blank" }, { adID: "ru", card: "bom_unknown", text: "JS blank" },
      { adID: "pre1", card: "ours_also", text: "app scope? confirm before mailing" },
    ],
    retest: [{ adID: "bugunk", platform: "Shopify", state: "Bug Fixing", action: "UNKNOWN — re-pull", why: "payload unread" }],
    readiness: [{ adID: "sc", platform: "Shopify", state: "Shipped", band: "P1", action: "safety", key: "SafetyCheck", why: "Not Run" }],
    preOnboarding: [{ adID: "pre1", safety: "SkipNoProducts", why: "SkipNoProducts — CONFIRMED", confirmed: true }],
  };
  const b = await board(q);
  const card = (id: string) => [...b.review, ...b.person].find((c: { id: string }) => c.id === id);
  // 2 — the retry card holds it; the escalation stop card does not (and not the one already escalated after its retry).
  expect(ids(card("manual:metadata_unclassified"))).toEqual(["unc"]);
  expect(card("stop:failed_needs_human")).toBeUndefined();
  // 3 — answered webhook checks leave the UNKNOWN card; an unrelated card does not hide one.
  expect(ids(card("stop:webhook_unread"))).toEqual(["whother"]);
  // 4 — one person card for the JS-blank Real Unsafe.
  expect(ids(card("note:real_unsafe_review"))).toEqual(["ru"]);
  expect(card("note:bom_unknown")).toBeUndefined();
  // 5 — the Bug Fixing UNKNOWN says re-read; the payload-unread stop keeps only the other one.
  expect(ids(card("stop:unread"))).toEqual(["plainunk"]);
  // 6 — the hint is on the upload row, no separate card.
  expect(card("pre")!.items[0].text).toMatch(/⚠ also: app scope\?/);
  expect(card("note:ours_also")).toBeUndefined();
  // 7 — plain names.
  expect(card("rd:SafetyCheck")!.title).toBe("1 × Safety check re-run");
  expect(card("move:Processing\u0000Blocked on Safety - Action")!.detail).toMatch(/^Why: the Blocked on Safety sheet says it can go back/);
  // No merchant on two cards for the same question — "whother" has two DIFFERENT questions (Analytics · webhooks).
  const seen = new Map<string, number>();
  for (const c of [...b.review, ...b.person]) for (const i of c.items ?? []) seen.set(i.adID, (seen.get(i.adID) ?? 0) + 1);
  expect([...seen].filter(([, n]) => n > 1)).toEqual([["whother", 2]]);
});
