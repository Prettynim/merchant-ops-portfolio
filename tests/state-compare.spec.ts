/**
 * tests/state-compare.spec.ts
 *
 * The "Shipped yesterday" tile (`GET /mcp/state-compare`). On 2026-10-02 it read 486 when
 * 572 Shipped merchants were in yesterday's pull: the 2026-10-01 EOD run left the
 * readiness read blank for 86 of them, and `shippedSet` dropped every blank row. The next
 * day the same 83 came back as "+86 New Shipped".
 *
 * What this pins:
 *   - a Shipped merchant is counted by its STATE, whether or not readiness was read.
 *   - a blank-then-read merchant is not "New Shipped"; still-in-the-pull is not "upgraded".
 *   - a Shipped merchant that left while unread is an UNKNOWN departure, never an upgrade.
 *   - the unread count is reported, so a degraded pull is visible on the tile.
 *
 * Pure logic — no filesystem (`stateCompareOf` takes the snapshots).
 * Run with: npm run test:unit
 */

// Pins: OPERATING-RULES.md §0 (a blank readiness read is UNKNOWN, not 'not Shipped') as applied
// to index-snapshot.ts stateCompareOf, which feeds the 'Shipped yesterday' tile
// (GET /mcp/state-compare). No rule section names this file; the 2026-10-02 incident above is why.
import { test, expect } from "@playwright/test";
import { stateCompareOf, type RosterSnap } from "../tools/modules/index-snapshot";

// Fixture builder: a roster snapshot. `rows` = readiness value per adID ('' = unread);
// `states` = portal state per adID.
const snap = (rows: Record<string, string>, states: Record<string, string>): RosterSnap =>
  ({ ts: "", rows, states });

// Scenario: 2 of 3 Shipped merchants unread yesterday, read today. Guards the 2026-10-02 bug:
// unread rows dropped from 'Shipped yesterday' and then counted as 'New Shipped'.
test("a blank readiness row does not remove a Shipped merchant from the count", () => {
  const from = snap({ a: "Completed", b: "", c: "" }, { a: "Shipped", b: "Shipped", c: "Shipped" });
  const to   = snap({ a: "Completed", b: "NotStarted", c: "Completed" }, { a: "Shipped", b: "Shipped", c: "Shipped" });
  const r = stateCompareOf(from, to);
  expect(r.shippedYesterday).toBe(3);
  expect(r.shippedToday).toBe(3);
  expect(r.newShipped).toBe(0);            // b and c were Shipped all along — merely unread
  expect(r.baUpgrade).toBe(0);
  expect(r.shippedUnreadYesterday).toBe(2);
  expect(r.shippedUnreadToday).toBe(0);
});

// Scenario: a merchant read yesterday, unread today, still Shipped. Guards: treating an unread
// row as an upgrade or a state move.
test("unread TODAY is still in the pull — never counted as an upgrade or a state move", () => {
  const from = snap({ a: "Completed" }, { a: "Shipped" });
  const to   = snap({ a: "" },          { a: "Shipped" });
  const r = stateCompareOf(from, to);
  expect(r).toMatchObject({ shippedToday: 1, baUpgrade: 0, leftShipped: 0, shippedUnreadToday: 1 });
});

// Scenario: two Shipped merchants vanish from the pull; the read one is an upgrade, the unread
// one an UNKNOWN departure.
test("gone from the pull: read ⇒ upgrade, unread ⇒ UNKNOWN", () => {
  const from = snap({ read: "Completed", unread: "" }, { read: "Shipped", unread: "Shipped" });
  const to   = snap({}, {});
  const r = stateCompareOf(from, to);
  expect(r.baUpgrade).toBe(1);
  expect(r.baUpgradeUnknownState).toBe(1);
});

// Scenario: a real Shipped -> Bug Fixing move and a real Merchant Testing -> Shipped arrival
// still count (the fix must not hide genuine changes).
test("a state move and a genuinely new Shipped merchant still count", () => {
  const from = snap({ a: "Completed", b: "Queued" }, { a: "Shipped", b: "Merchant Testing" });
  const to   = snap({ a: "Completed", b: "Queued" }, { a: "Bug Fixing", b: "Shipped" });
  const r = stateCompareOf(from, to);
  expect(r).toMatchObject({ shippedYesterday: 1, shippedToday: 1, leftShipped: 1, newShipped: 1, baUpgrade: 0 });
});

// Scenario: merchants that arrived mid-day and left before EOD (3rd/4th args: seen rows and
// states). Shipped => upgrade; no recorded state => UNKNOWN.
test("mid-day arrivals that left: Shipped ⇒ upgrade, no state ⇒ UNKNOWN", () => {
  const from = snap({}, {});
  const to   = snap({}, {});
  const r = stateCompareOf(from, to, { x: "Completed", y: "Completed", z: "Completed" }, { x: "Shipped", y: "Processing" });
  expect(r.baUpgrade).toBe(1);
  expect(r.baUpgradeUnknownState).toBe(1);
});
