/**
 * Retrigger outcomes (2026-11-09, ops): "how many merchants did I retrigger, and did it resolve
 * them — per day". A reading only counts for a trigger it POSTDATES; no reading is NOT verified,
 * never resolved (§0).
 */
// Pins: OPERATING-RULES.md §0 (no reading is NOT verified, never resolved) applied to
// retrigger-outcomes.ts: outcomeOf, retriggerOutcomes (per-day roll-up of the retrigger ledger),
// recordWebhookReadings / loadVerify (the verify store on disk), idsToVerify. No rule section
// names this file; the 2026-11-09 request is the reason it exists.
import { test, expect } from "@playwright/test";
import fs from "fs";
import os from "os";
import path from "path";
import { outcomeOf, retriggerOutcomes, recordWebhookReadings, loadVerify, idsToVerify, type VerifyStore } from "../tools/modules/retrigger-outcomes";
import type { LedgerEntry } from "../tools/modules/retrigger-guard";

// Fixture: a retrigger-ledger entry (webhooks by default) from the pasted-list webhook tool.
const e = (adID: string, ts: string, action = "webhooks"): LedgerEntry =>
  ({ adID, action, ts, runId: "r", tool: "webhook-list", guarded: false });

// Scenario: the verdict for one trigger vs its latest reading. Guards: a reading taken BEFORE the
// trigger, an UNKNOWN reading, or a BrandVoice write (no reader) being counted as resolved.
test("outcomeOf: only a reading AFTER the trigger speaks; UNKNOWN and BrandVoice are not verified", () => {
  const t = "2026-11-05T10:00:00.000Z";
  expect(outcomeOf("webhooks", t, undefined)).toBe("not_verified");
  expect(outcomeOf("webhooks", t, { verdict: "registered", at: "2026-11-05T09:00:00.000Z" })).toBe("not_verified");
  expect(outcomeOf("webhooks", t, { verdict: "registered", at: "2026-11-05T10:05:00.000Z" })).toBe("resolved");
  expect(outcomeOf("webhooks", t, { verdict: "missing",    at: "2026-11-06T00:00:00.000Z" })).toBe("still_missing");
  expect(outcomeOf("webhooks", t, { verdict: "unknown",    at: "2026-11-06T00:00:00.000Z" })).toBe("not_verified");
  expect(outcomeOf("brandvoice", t, { verdict: "registered", at: "2026-11-06T00:00:00.000Z" })).toBe("not_verified");
});

// Scenario: 14-day window ending 2026-11-09. Fixture: a case-variant duplicate adID on one day,
// a re-fire two days later, a BrandVoice write, and an entry outside the window.
// Guards: double-counting merchants, empty days in the output, and stale triggers needing verification.
test("per day: unique merchants, by kind, outcomes; total de-duplicated by latest trigger", () => {
  const ledger = [
    e("A.myshopify.com", "2026-11-04T15:00:00.000Z"),
    e("sample-store.example", "2026-11-04T15:30:00.000Z"),             // same merchant, same day → 1
    e("sample-store.example", "2026-11-04T15:00:00.000Z"),
    e("sample-store.example", "2026-11-04T15:00:00.000Z", "brandvoice"),
    e("sample-store.example", "2026-11-06T15:00:00.000Z"),             // fired again two days later
    e("sample-store.example", "2026-09-01T15:00:00.000Z"),           // outside the window
  ];
  const verify: VerifyStore = {
    "sample-store.example": { verdict: "registered", at: "2026-11-06T16:00:00.000Z" },
    "sample-store.example": { verdict: "missing",    at: "2026-11-05T00:00:00.000Z" },
  };
  const r = retriggerOutcomes(ledger, verify, 14, "2026-11-09");
  expect(r.days.map(d => d.day)).toEqual(["2026-11-06", "2026-11-04"]);   // newest first, no empty days
  const d4 = r.days[1];
  expect(d4).toMatchObject({ merchants: 3, writes: 4, resolved: 1, stillMissing: 1, notVerified: 1 });
  expect(d4.byKind).toEqual({ webhooks: 2, brandvoice: 1 });
  expect(r.days[0]).toMatchObject({ merchants: 1, resolved: 1 });
  expect(r.total).toMatchObject({ merchants: 3, writes: 5, resolved: 1, stillMissing: 1, notVerified: 1 });
  expect(r.merchants.find(m => m.adID === "sample-store.example")!.detail).toMatch(/NOT verified/);
  expect(idsToVerify(ledger, 14, "2026-11-09").sort()).toEqual(["sample-store.example", "sample-store.example"]);
});

// Scenario: persisted readings. Guards: a later UNKNOWN (e.g. HTTP 502) overwriting a real
// verdict, and 'na' (non-Shopify) readings being stored. adIDs are canonicalised (case).
test("recordWebhookReadings: an UNKNOWN never overwrites a real verdict; N/A is not stored", () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rto-")), "v.json");
  recordWebhookReadings([{ adID: "A.myshopify.com", verdict: "registered", detail: "" }], "2026-11-05T00:00:00.000Z", f);
  recordWebhookReadings([{ adID: "sample-store.example", verdict: "unknown", detail: "HTTP 502" },
                         { adID: "x.example.com",  verdict: "na", detail: "" }], "2026-11-06T00:00:00.000Z", f);
  const s = loadVerify(f);
  expect(s["sample-store.example"]).toMatchObject({ verdict: "registered", at: "2026-11-05T00:00:00.000Z" });
  expect(s["x.example.com"]).toBeUndefined();
});
