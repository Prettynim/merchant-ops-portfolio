/**
 * tests/fix-move.spec.ts — PR D: status moves via bulk-status-change, re-read before and after.
 * A fake portal is injected (MoveDeps).
 */
import { test, expect } from "@playwright/test";
import { readStatesWithin, fireMoveBatch, verifyMoves, moveBatchRefusal, BULK_STATUS_API, BULK_STATUS_TARGETS, MOVE_BATCH_MAX, MOVE_TOTAL_MAX, MOVE_REASON_MIN, type MoveDeps, type MoveBatch } from "../tools/modules/fix-move";

function fake(states: Record<string, string>[], post?: MoveDeps["post"]) {
  const posts: { url: string; body: any }[] = [];
  const recorded: string[] = [];
  const reads = [...states];
  const deps: MoveDeps = {
    readStates: async ids => {
      const s = reads.length > 1 ? reads.shift()! : reads[0];
      return new Map(ids.filter(i => s[i] !== undefined).map(i => [i.toLowerCase(), s[i]]));
    },
    post: post ?? (async (url, body) => { posts.push({ url, body }); return { ok: true, status: 200, json: { total: 1 } }; }),
    record: (a, act) => recorded.push(`${a}|${act}`),
    log: () => {},
  };
  return { deps, posts, recorded };
}
const batch = (ids: string[], o: Partial<MoveBatch> = {}): MoveBatch => ({
  target: "Processing", source: "Blocked on Merchant - Action", reason: "Blocked on Merchant review: JS enabled — re-onboard",
  items: ids.map(adID => ({ adID, from: "Blocked on Merchant" })), ...o,
});

test("batch gate: target must be a tool status, a reason is required, size capped", () => {
  expect(moveBatchRefusal(batch(["a"]))).toBeNull();
  expect(moveBatchRefusal(batch(["a"], { target: "Live" }))).toMatch(/not a status/);
  expect(moveBatchRefusal(batch(["a"], { reason: "  ok " }))).toMatch(/reason/);
  // 2026-12-29: 101+ is no longer refused — it is sent MOVE_BATCH_MAX a request; only past MOVE_TOTAL_MAX is it refused.
  expect(moveBatchRefusal(batch(Array.from({ length: 754 }, (_, i) => `m${i}`)))).toBeNull();
  expect(moveBatchRefusal(batch(Array.from({ length: MOVE_TOTAL_MAX + 1 }, (_, i) => `m${i}`)))).toMatch(/At most \d+ merchants per approval/);
});

test("754 ticked (live 2026-12-29) ⇒ sent 100 a request, in order, every id once", async () => {
  const ids = Array.from({ length: 754 }, (_, i) => `m${i}`);
  const { deps, posts } = fake([Object.fromEntries(ids.map(i => [i, "Blocked on Merchant"]))]);
  const rows = await fireMoveBatch(batch(ids), deps);
  expect(posts.map(p => p.body.advertiser_ids.length)).toEqual([100, 100, 100, 100, 100, 100, 100, 54]);
  expect(posts.flatMap(p => p.body.advertiser_ids)).toEqual(ids);
  expect(rows.every(r => r.outcome === "sent")).toBe(true);
});

test("a part that is throttled stops the rest: those read 'not sent', nothing after it is posted", async () => {
  const ids = Array.from({ length: 250 }, (_, i) => `m${i}`);
  let n = 0;
  const posted: number[] = [];
  const { deps } = fake([Object.fromEntries(ids.map(i => [i, "Blocked on Merchant"]))],
    async (_u, body: any) => { posted.push(body.advertiser_ids.length); return ++n === 2 ? { ok: false, status: 429, json: {} } : { ok: true, status: 200, json: {} }; });
  const rows = await fireMoveBatch(batch(ids), deps);
  expect(posted).toEqual([100, 100]);
  expect(rows.slice(0, 100).every(r => r.outcome === "sent")).toBe(true);
  expect(rows.slice(100, 200).every(r => r.outcome === "throttled" && /429/.test(r.why))).toBe(true);
  expect(rows.slice(200).every(r => r.outcome === "throttled" && /Not sent — an earlier part/.test(r.why))).toBe(true);
});

test("re-read before sending: only merchants still in the expected state go in the ONE request", async () => {
  const { deps, posts, recorded } = fake([{ a: "Blocked on Merchant", b: "Shipped", c: "Processing" /* d unread */ }]);
  const rows = await fireMoveBatch(batch(["a", "b", "c", "d"]), deps);
  expect(rows.map(r => r.outcome)).toEqual(["sent", "state_changed", "already_there", "unread"]);
  expect(posts).toEqual([{ url: BULK_STATUS_API, body: { advertiser_ids: ["a"], status: "Processing", comment: "Blocked on Merchant review: JS enabled — re-onboard" } }]);
  expect(recorded).toEqual(["a|status:Processing"]);
});

test("nothing valid ⇒ no request at all", async () => {
  const { deps, posts } = fake([{ a: "Shipped" }]);
  await fireMoveBatch(batch(["a"]), deps);
  expect(posts.length).toBe(0);
});

test("the portal's per-id answer is read; 429 / HTTP error marks the whole batch", async () => {
  const per = fake([{ a: "Blocked on Merchant", b: "Blocked on Merchant" }],
    async () => ({ ok: true, status: 200, json: { results: [{ ad_id: "a", success: true }, { ad_id: "b", success: false, error: "not allowed" }] } }));
  expect((await fireMoveBatch(batch(["a", "b"]), per.deps)).map(r => r.outcome)).toEqual(["sent", "failed"]);
  expect(per.recorded).toEqual(["a|status:Processing"]);

  const thr = fake([{ a: "Blocked on Merchant" }], async () => ({ ok: false, status: 429, json: {} }));
  expect((await fireMoveBatch(batch(["a"]), thr.deps))[0].outcome).toBe("throttled");
  const err = fake([{ a: "Blocked on Merchant" }], async () => ({ ok: false, status: 403, json: { error: "forbidden" } }));
  expect((await fireMoveBatch(batch(["a"]), err.deps))[0]).toMatchObject({ outcome: "failed", why: expect.stringMatching(/403/) });
});

// ── Coverage review 2026-12-10: every refusal / failure / UNKNOWN path has a NEGATIVE test ──

const okPost = (json: unknown): MoveDeps["post"] => async () => ({ ok: true, status: 200, json });

test("gate [POS]: every tool status is accepted, case-insensitively and padded", () => {
  for (const t of BULK_STATUS_TARGETS) expect(moveBatchRefusal(batch(["a"], { target: t }))).toBeNull();
  expect(moveBatchRefusal(batch(["a"], { target: "  store UNAVAILABLE " }))).toBeNull();
  expect(moveBatchRefusal(batch(Array.from({ length: MOVE_BATCH_MAX }, (_, i) => `m${i}`)))).toBeNull();
  expect(moveBatchRefusal(batch(["a"], { reason: "  " + "x".repeat(MOVE_REASON_MIN) + "  " }))).toBeNull();
});

test("gate [NEG]: unknown / blank target, short or blank reason, empty batch", () => {
  expect(moveBatchRefusal(batch(["a"], { target: "" }))).toMatch(/not a status/);
  expect(moveBatchRefusal(batch(["a"], { target: "Pending" }))).toMatch(/not a status/);
  expect(moveBatchRefusal(batch(["a"], { reason: "   " + "x".repeat(MOVE_REASON_MIN - 1) + "   " }))).toMatch(/reason/);
  expect(moveBatchRefusal(batch(["a"], { reason: " ".repeat(30) }))).toMatch(/reason/);
  expect(moveBatchRefusal(batch(["a"], { reason: undefined as unknown as string }))).toMatch(/reason/);
  expect(moveBatchRefusal(batch([]))).toMatch(/No merchant/);
});

test("refused batch [NEG]: nothing read, nothing posted, nothing recorded, every row 'refused'", async () => {
  let reads = 0;
  const { deps, posts, recorded } = fake([{ a: "Blocked on Merchant" }]);
  const d: MoveDeps = { ...deps, readStates: async ids => { reads++; return deps.readStates(ids); } };
  for (const b of [batch(["a", "b"], { target: "Live" }), batch(["a"], { reason: "short" }), batch([]),
    batch(Array.from({ length: MOVE_TOTAL_MAX + 1 }, (_, i) => `m${i}`))]) {
    const rows = await fireMoveBatch(b, d);
    expect(rows.every(r => r.outcome === "refused" && r.why.length > 0)).toBe(true);
    expect(rows.length).toBe(b.items.length);
  }
  expect(reads).toBe(0);
  expect(posts.length).toBe(0);
  expect(recorded.length).toBe(0);
});

test("re-read [NEG]: unread / state_changed / already_there are never sent nor recorded", async () => {
  const { deps, posts, recorded } = fake([{ b: "Shipped", c: "processing" }]);
  const rows = await fireMoveBatch(batch(["b", "c", "d"]), deps);
  expect(rows.map(r => r.outcome)).toEqual(["state_changed", "already_there", "unread"]);
  expect(rows[2]).toMatchObject({ stateBefore: "", why: expect.stringMatching(/UNKNOWN/) });
  expect(posts.length).toBe(0);
  expect(recorded.length).toBe(0);
});

test("re-read [NEG]: readStates throwing rejects the batch — nothing posted, nothing recorded", async () => {
  const { deps, posts, recorded } = fake([{}]);
  await expect(fireMoveBatch(batch(["a"]), { ...deps, readStates: async () => { throw new Error("portal down"); } })).rejects.toThrow(/portal down/);
  expect(posts.length).toBe(0);
  expect(recorded.length).toBe(0);
});

test("blank `from` [NEG]: a merchant now in a named state is state_changed, not sent unchecked", async () => {
  const { deps, posts, recorded } = fake([{ a: "Shipped", b: "" }]);
  const b = batch([], { target: "Store Unavailable", source: "JS Unknown", items: [{ adID: "a", from: "" }, { adID: "b", from: "" }] });
  const rows = await fireMoveBatch(b, deps);
  expect(rows.map(r => r.outcome)).toEqual(["state_changed", "sent"]);
  expect(rows[0].why).toMatch(/Now Shipped, not \(blank\)/);
  expect(posts[0].body.advertiser_ids).toEqual(["b"]);
  expect(recorded).toEqual(["b|status:Store Unavailable"]);
});

test("re-read [POS]: adID matched back case-insensitively; state compare is case-insensitive", async () => {
  const { deps, posts } = fake([{ "Shop-A.myshopify.com": "blocked ON merchant" }]);
  const rows = await fireMoveBatch(batch(["Shop-A.myshopify.com"]), deps);
  expect(rows[0]).toMatchObject({ outcome: "sent", stateBefore: "blocked ON merchant" });
  expect(posts[0].body.advertiser_ids).toEqual(["Shop-A.myshopify.com"]);
});

test("post [POS]: the comment is the TRIMMED reason; the status is the tool's own spelling", async () => {
  const { deps, posts, recorded } = fake([{ a: "Blocked on Merchant" }]);
  const rows = await fireMoveBatch(batch(["a"], { target: "processing", reason: "   Re-onboard: JS enabled now   " }), deps);
  expect(posts).toEqual([{ url: BULK_STATUS_API, body: { advertiser_ids: ["a"], status: "Processing", comment: "Re-onboard: JS enabled now" } }]);
  expect(rows[0].target).toBe("Processing");
  expect(recorded).toEqual(["a|status:Processing"]);
});

test("post [NEG]: a network throw ⇒ UNKNOWN — kept for the re-check (it may have landed), nothing recorded", async () => {
  const { deps, recorded } = fake([
    { a: "Blocked on Merchant", b: "Blocked on Merchant" },   // re-read before sending
    { a: "Processing" /* b unread */ },                       // the re-check
  ], async () => { throw new Error("ECONNRESET"); });
  const rows = await fireMoveBatch(batch(["a", "b"]), deps);
  expect(rows.map(r => r.outcome)).toEqual(["sent", "sent"]);
  expect(rows[0].why).toMatch(/ECONNRESET.*MAY have reached.*re-check decides/);
  expect(recorded.length).toBe(0);
  await verifyMoves(rows, deps);
  expect(rows.map(r => r.verify?.verdict)).toEqual(["moved", "unknown"]);
});

test("post [NEG]: 429 ⇒ EVERY sent row throttled, nothing recorded; re-read refusals keep their own outcome", async () => {
  const { deps, recorded } = fake([{ a: "Blocked on Merchant", b: "Blocked on Merchant", c: "Shipped" }],
    async () => ({ ok: false, status: 429, json: { error: "Too Many Requests" } }));
  const rows = await fireMoveBatch(batch(["a", "b", "c"]), deps);
  expect(rows.map(r => r.outcome)).toEqual(["throttled", "throttled", "state_changed"]);
  expect(recorded.length).toBe(0);
});

test("post [NEG]: HTTP error ⇒ every sent row failed with the status + error text, nothing recorded", async () => {
  const e500 = fake([{ a: "Blocked on Merchant", b: "Blocked on Merchant" }], async () => ({ ok: false, status: 500, json: { error: "boom" } }));
  const rows = await fireMoveBatch(batch(["a", "b"]), e500.deps);
  expect(rows.map(r => r.outcome)).toEqual(["failed", "failed"]);
  expect(rows[0].why).toBe("HTTP 500 — boom");
  expect(e500.recorded.length).toBe(0);
  // no `error` field: the body itself is quoted
  const e502 = fake([{ a: "Blocked on Merchant" }], async () => ({ ok: false, status: 502, json: { message: "bad gateway" } }));
  expect((await fireMoveBatch(batch(["a"]), e502.deps))[0].why).toMatch(/HTTP 502 .*bad gateway/);
  expect(e502.recorded.length).toBe(0);
});

test("per-id [NEG]: an id the portal OMITTED is UNKNOWN — left for the re-check, never recorded", async () => {
  const { deps, recorded } = fake([{ a: "Blocked on Merchant", b: "Blocked on Merchant" }],
    okPost({ results: [{ ad_id: "a", success: true }] }));
  const rows = await fireMoveBatch(batch(["a", "b"]), deps);
  expect(rows.map(r => r.outcome)).toEqual(["sent", "sent"]);
  expect(rows[0].why).toMatch(/portal: success/);
  expect(rows[1].why).toMatch(/omits this id — UNKNOWN/);
  expect(recorded).toEqual(["a|status:Processing"]);
});

test("per-id [NEG]: a result with no success flag is not an acceptance — not recorded", async () => {
  const { deps, recorded } = fake([{ a: "Blocked on Merchant", b: "Blocked on Merchant" }],
    okPost({ results: [{ ad_id: "a" }, { ad_id: "b", success: false }] }));
  const rows = await fireMoveBatch(batch(["a", "b"]), deps);
  expect(rows.map(r => r.outcome)).toEqual(["sent", "failed"]);
  expect(rows[0].why).toMatch(/no success flag — UNKNOWN/);
  expect(rows[1].why).toBe("Portal refused: no reason given");
  expect(recorded.length).toBe(0);
});

test("per-id [POS]: mixed-case ids and the alternate id keys are matched back", async () => {
  const { deps, recorded } = fake([{ "Shop-A": "Blocked on Merchant", "shop-b": "Blocked on Merchant", "SHOP-C": "Blocked on Merchant" }],
    okPost({ results: [{ ad_id: "shop-a", success: true }, { advertiser_id: "SHOP-B", success: false, error: "locked" }, { advertiserId: "Shop-C", success: true }] }));
  const rows = await fireMoveBatch(batch(["Shop-A", "shop-b", "SHOP-C"]), deps);
  expect(rows.map(r => r.outcome)).toEqual(["sent", "failed", "sent"]);
  expect(rows[1].why).toBe("Portal refused: locked");
  expect(recorded).toEqual(["Shop-A|status:Processing", "SHOP-C|status:Processing"]);
});

test("per-id [POS]: no per-id answer ⇒ sent and recorded, the re-check decides", async () => {
  const { deps, recorded } = fake([{ a: "Blocked on Merchant" }], okPost({ total: 1 }));
  const rows = await fireMoveBatch(batch(["a"]), deps);
  expect(rows[0]).toMatchObject({ outcome: "sent", why: "Blocked on Merchant → Processing (portal gave no per-id answer — the re-check decides)" });
  expect(recorded).toEqual(["a|status:Processing"]);
});

test("verify [NEG]: readStates throwing ⇒ every sent row UNKNOWN, never moved", async () => {
  const { deps } = fake([{ a: "Blocked on Merchant", b: "Blocked on Merchant" }]);
  const rows = await fireMoveBatch(batch(["a", "b"]), deps);
  await verifyMoves(rows, { readStates: async () => { throw new Error("timeout"); } });
  expect(rows.map(r => r.verify)).toEqual([
    { verdict: "unknown", state: "", at: expect.any(String) }, { verdict: "unknown", state: "", at: expect.any(String) }]);
});

test("verify [NEG]: non-sent rows are never re-read nor given a verdict; nothing sent ⇒ no read", async () => {
  const { deps } = fake([{ a: "Blocked on Merchant", b: "Shipped", c: "Processing" }]);
  const rows = await fireMoveBatch(batch(["a", "b", "c", "d"]), deps);
  const asked: string[][] = [];
  await verifyMoves(rows, { readStates: async ids => { asked.push(ids); return new Map(ids.map(i => [i.toLowerCase(), "Processing"])); } });
  expect(asked).toEqual([["a"]]);
  expect(rows.map(r => r.verify?.verdict)).toEqual(["moved", undefined, undefined, undefined]);

  let reads = 0;
  const none = await fireMoveBatch(batch(["b"]), fake([{ b: "Shipped" }]).deps);
  await verifyMoves(none, { readStates: async () => { reads++; return new Map(); } });
  expect(reads).toBe(0);
  expect(none[0].verify).toBeUndefined();
});

test("verify [POS]: state compare is case-insensitive; a blank state is NOT MOVED, not unknown", async () => {
  const { deps } = fake([{ a: "Blocked on Merchant", b: "Blocked on Merchant" }]);
  const rows = await fireMoveBatch(batch(["a", "b"]), deps);
  await verifyMoves(rows, { readStates: async () => new Map([["a", "PROCESSING"], ["b", ""]]) });
  expect(rows.map(r => r.verify?.verdict)).toEqual(["moved", "not_moved"]);
});

test("verify: MOVED / NOT MOVED / UNKNOWN (unread is never 'moved')", async () => {
  const { deps } = fake([
    { a: "Blocked on Merchant", b: "Blocked on Merchant", c: "Blocked on Merchant" },
    { a: "Processing", b: "Blocked on Merchant" },
  ]);
  const rows = await fireMoveBatch(batch(["a", "b", "c"]), deps);
  await verifyMoves(rows, deps);
  expect(rows.map(r => r.verify?.verdict)).toEqual(["moved", "not_moved", "unknown"]);
});

// 2026-12-28, live: the portal's plain brand search does not find a merchant in Blocked on Merchant — two moves there read
// UNKNOWN after the portal answered success, while 92 Store Unavailable moves read moved with the same search.
test("state read: a miss is asked again within the move's states and the Blocked states; still missing ⇒ UNKNOWN", async () => {
  const portal: Record<string, string> = { "a": "Blocked on Merchant", "b": "Processing", "c": "Blocked on Safety" };
  const calls: { ids: string[]; status?: string }[] = [];
  // The plain search hides Blocked merchants; a status-filtered search finds only that status.
  const search = async (ids: string[], status?: string) => {
    calls.push({ ids, status });
    return new Map(ids.filter(i => portal[i] && (status ? portal[i] === status : !/^Blocked/.test(portal[i]))).map(i => [i, { Status: portal[i] }]));
  };
  const got = await readStatesWithin(search, ["a", "b", "c", "zz"], ["Blocked on Merchant"]);
  expect([...got]).toEqual([["b", "Processing"], ["a", "Blocked on Merchant"], ["c", "Blocked on Safety"]]);
  expect(got.has("zz")).toBe(false);   // not found anywhere ⇒ UNKNOWN, never a state
  expect(calls.map(c => c.status)).toEqual([undefined, "Blocked on Merchant", "Blocked on Safety"]);
  // Everything found by the plain search ⇒ no second request; a status search that throws is a miss, never a state.
  calls.length = 0;
  await readStatesWithin(search, ["b"]);
  expect(calls.length).toBe(1);
  const thrown = await readStatesWithin(async (ids, st) => { if (st) throw new Error("timeout"); return new Map(); }, ["a"]);
  expect(thrown.size).toBe(0);
});

test("state read: the send reads within the FROM state, the re-check within the TARGET", async () => {
  const seen: (string[] | undefined)[] = [];
  const { deps } = fake([{ a: "Blocked on Merchant" }]);
  const d: MoveDeps = { ...deps, readStates: async (ids, alsoIn) => { seen.push(alsoIn); return deps.readStates(ids); } };
  const rows = await fireMoveBatch(batch(["a"]), d);
  await verifyMoves(rows, d);
  expect(seen[0]).toEqual([...new Set(batch(["a"]).items.map(i => i.from))].filter(Boolean));
  expect(seen[seen.length - 1]).toEqual([batch(["a"]).target]);
});
