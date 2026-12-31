/**
 * tests/chain-recheck.spec.ts — 2026-12-30, ops: "11 sent — waiting for the re-check … I want it re-checked automatically,
 * gone if correct, or what issue remains" and "these merchants re-appeared in a card, but the failed card did not mention it".
 * A step a CHAIN sent takes the chain's own re-read as its re-check; a send refused as "already done" ends the chain DONE;
 * a stopped chain handled afterwards moves to its own Completed card saying what was done.
 */
import { test, expect } from "@playwright/test";
import path from "path";
import { pathToFileURL } from "url";
import { chainSendVerdict, chainEndedDone } from "../tools/modules/fix-chain";
import { fqDayHistory, localDay, type FqState } from "../tools/modules/fix-history";
import type { LedgerEntry } from "../tools/modules/retrigger-guard";

const importEsm = new Function("u", "return import(u)") as (u: string) => Promise<any>;
const B = () => importEsm(pathToFileURL(path.join(__dirname, "..", "tools", "public", "app", "board.mjs")).href);
const DONE_WHY = "Client Config not sent — stopped_now: Re-read: the walk stops now — done: Nothing in the retrigger order is missing or failed";
const CF = "Storefront request for 'x.com' was blocked by Cloudflare bot protection (HTTP 403)";

test("chainSendVerdict: confirmed ⇒ CLEARED · the failed step ⇒ FAILED NOW with the portal's words · live ⇒ '' · already done ⇒ CLEARED", () => {
  const failed = { status: "stopped" as const, why: "Product Ingestion FAILED", fired: ["CosmosDBOnboarding", "ProductIngestion"],
    confirmed: ["CosmosDBOnboarding"], failed: { step: "Product Ingestion", error: CF, owner: "Bot" } };
  expect(chainSendVerdict(failed, "CosmosDBOnboarding")).toMatch(/^CLEARED/);
  expect(chainSendVerdict(failed, "ProductIngestion")).toBe(`FAILED NOW — ${CF} (the step chain's re-read)`);
  expect(chainSendVerdict({ ...failed, failed: { ...failed.failed, key: "ProductIngestion" } }, "ProductIngestion")).toMatch(/^FAILED NOW/);
  expect(chainSendVerdict({ status: "waiting", why: "", fired: ["ProductIngestion"] }, "ProductIngestion")).toBe("");
  const done = { status: "stopped" as const, why: DONE_WHY, fired: ["CosmosDBOnboarding"] };
  expect(chainEndedDone(done)).toBe(true);
  expect(chainSendVerdict(done, "CosmosDBOnboarding")).toMatch(/^CLEARED — the step chain ended/);
  expect(chainSendVerdict({ status: "done", why: "", fired: ["Enrichment"] }, "Enrichment")).toMatch(/^PENDING ENRICHMENT/);
  expect(chainSendVerdict({ status: "stopped", why: "Day reset", fired: ["MetadataUpdate"] }, "MetadataUpdate")).toMatch(/^UNKNOWN/);
  expect(chainSendVerdict(done, "ProductIngestion")).toBe("");
});

test("Done today: a chain's send reads the chain's re-check; a run's own re-check still wins", () => {
  const T = "2026-12-30T10:07:44"; const day = localDay(T); const ts = new Date(T).toISOString();
  const led = (adID: string, action: string): LedgerEntry => ({ adID, action, ts, runId: "c", tool: "fix-queue", guarded: false });
  const state: FqState = { day, savedAt: "", run: null, moves: [], preJobs: [] };
  const chains = [{ adID: "a", approvedAt: new Date(new Date(T).getTime() - 10_000).toISOString(), status: "stopped" as const, why: "x",
    fired: ["CosmosDBOnboarding", "ProductIngestion"], confirmed: ["CosmosDBOnboarding"], failed: { step: "Product Ingestion", error: CF, owner: "b", key: "ProductIngestion" } }];
  const h = fqDayHistory(day, [led("a", "onboarding:CosmosDBOnboarding"), led("a", "onboarding:ProductIngestion"), led("z", "onboarding:ProductIngestion")], null, state, chains);
  const v = (adID: string, what: string) => h.rows.find(r => r.adID === adID && r.what === what)!.verify;
  expect(v("a", "Retrigger CosmosDBOnboarding")).toMatch(/^CLEARED/);
  expect(v("a", "Retrigger ProductIngestion")).toMatch(/^FAILED NOW — Storefront request/);
  expect(v("z", "Retrigger ProductIngestion")).toBe("");   // no chain, no run: still UNKNOWN, never a pass
});

test("Today: an 'already done' chain is Completed; a stopped chain handled since gets its own Completed card naming what was done", async () => {
  const { laneModel } = await B();
  const end = "2026-12-30T18:09:10.000Z";
  const ch = (adID: string, status: string, why: string) => ({ adID, status, why, human: true, steps: ["a"], fired: ["a"], log: [], endedAt: end });
  const lm = laneModel({ b: {}, other: null, fails: null,
    run: { chains: [ch("cc", "stopped", DONE_WHY), ch("moved", "stopped", "Product Ingestion FAILED"), ch("open", "stopped", "Product Ingestion FAILED")] },
    hist: { rows: [{ kind: "move", adID: "moved", what: "Status → Blocked on Merchant", verify: "MOVED — now Blocked on Merchant", at: "2026-12-30T18:10:28.000Z" }] },
    now: Date.parse("2026-12-30T18:20:00Z") });
  const card = (lane: string, id: string) => lm.lanes[lane].find((c: { id: string }) => c.id === id);
  expect(card("failed", "chains:stopped").items.map((i: { adID: string }) => i.adID)).toEqual(["open"]);
  expect(card("completed", "chains:done").items.map((i: { adID: string }) => i.adID)).toEqual(["cc"]);
  const h = card("completed", "chains:handled");
  expect(h.items.map((i: { adID: string }) => i.adID)).toEqual(["moved"]);
  expect(h.items[0].text).toMatch(/^Since \d\d:\d\d: Status → Blocked on Merchant — MOVED — now Blocked on Merchant/);
  expect(lm.counts.failed).toBe(1);
  expect(lm.counts.completed).toBe(3);
});
