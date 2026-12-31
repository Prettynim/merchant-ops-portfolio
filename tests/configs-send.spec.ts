/**
 * All Advertiser Configs from the hub (2026-12-17, ops: "no onboarding payload ⇒ trigger the DB onboarding BEFORE Product
 * and Collection Ingestion"). FIX_QUEUE_CONFIGS_SEND: off (default — by hand) · pilot (one merchant per send) · on.
 * Sent through the Retrigger Step API (stepKey CosmosDBOnboarding) only when a FRESH read ANSWERS the payload absent.
 */
import { test, expect } from "@playwright/test";
import * as fs from "fs";
import path from "path";
import { pathToFileURL } from "url";
import { configsSendMode, configsSendMax, CONFIGS_KEY } from "../tools/modules/fix-store-check";
import { fireWalk, RETRIGGER_STEP_API, type FireDeps } from "../tools/modules/fix-walk";
import { nextWalkStep } from "../tools/modules/retrigger-plan";
import type { PiRow } from "../tools/modules/product-index";

const importEsm = new Function("u", "return import(u)") as (u: string) => Promise<any>;
const APP = path.join(__dirname, "..", "tools", "public", "app");
const mod = (f: string) => importEsm(pathToFileURL(path.join(APP, f)).href);
const SRC = fs.readFileSync(path.join(__dirname, "..", "tools", "modules", "mcp-validation.ts"), "utf8");

function deps(o: Partial<FireDeps> = {}) {
  const posts: { url: string; body: any }[] = [], recorded: string[] = [];
  const rows = new Map<string, PiRow>([["sample-store.example", { adID: "sample-store.example", verdict: "unknown", manualTriggers: [] } as unknown as PiRow]]);
  const d: FireDeps = {
    readSummary: async () => null,
    post: async (url, body) => { posts.push({ url, body }); return { ok: true, status: 200, json: {} }; },
    rowFor: ad => rows.get(ad),
    planFor: () => nextWalkStep({ read: false, gaps: [], state: "Shipped", history: () => "never", milvusFiredToday: 0 }),
    inPriority: () => ({ ok: true, label: "P1" }),
    guardFor: () => null, milvusFiredToday: () => 0,
    record: (ad, a) => recorded.push(`${ad}|${a}`), log: () => {}, sleep: async () => {},
    readSummaryAnswer: async () => ({ status: 404, json: null }),
    configsHistory: () => "never",
    configsSend: "pilot",
    ...o,
  };
  return { d, posts, recorded };
}
const cfg = [{ adID: "sample-store.example", key: CONFIGS_KEY, action: "bootstrap_configs" as const }];

test("SWITCH: off unless FIX_QUEUE_CONFIGS_SEND is pilot or on; pilot carries ONE merchant", () => {
  for (const v of [undefined, "", "off", "1", "true", "yes"]) expect(configsSendMode(v), String(v)).toBe("off");
  expect(configsSendMode(" Pilot ")).toBe("pilot");
  expect(configsSendMode("ON")).toBe("on");
  expect(configsSendMax("off", 50)).toBe(0);
  expect(configsSendMax("pilot", 50)).toBe(1);
  expect(configsSendMax("on", 50)).toBe(50);
});

test("SEND: pilot / on + payload ANSWERED absent ⇒ one POST to the Retrigger Step API, ledgered as onboarding:CosmosDBOnboarding", async () => {
  for (const mode of ["pilot", "on"] as const) {
    const { d, posts, recorded } = deps({ configsSend: mode });
    const out = await fireWalk(cfg, new Set(), d);
    expect(out[0].outcome, mode).toBe("sent");
    expect(posts, mode).toEqual([{ url: RETRIGGER_STEP_API, body: { advertiserId: "sample-store.example", stepKey: CONFIGS_KEY } }]);
    expect(recorded, mode).toEqual([`sample-store.example|onboarding:${CONFIGS_KEY}`]);
  }
});

test("NEGATIVE: off, unread, readable now, out of scope, unknown / recent history, guardrail, wrong key — nothing posted", async () => {
  const cases: [string, Partial<FireDeps>, string, RegExp][] = [
    ["off", { configsSend: "off" }, "refused", /^by_hand: .*FIX_QUEUE_CONFIGS_SEND is off/],
    ["switch absent", { configsSend: undefined }, "refused", /^by_hand/],
    ["5xx", { readSummaryAnswer: async () => ({ status: 503, json: null }) }, "unread", /^unread/],
    ["threw", { readSummaryAnswer: async () => { throw new Error("timeout"); } }, "unread", /^unread/],
    ["readable now", { readSummaryAnswer: async () => ({ status: 200, json: { onboardingSummary: { steps: { a: {} } } } }) }, "refused", /^plan_changed/],
    ["out of scope", { inPriority: () => ({ ok: false, label: "P5" }) }, "refused", /^out_of_priority/],
    ["history unread", { configsHistory: () => "unknown" }, "refused", /^history_unknown/],
    ["sent in the last day", { configsHistory: () => "recent" }, "refused", /^awaiting_result/],
    ["guardrail", { guardFor: () => ({ allow: false, code: "cooldown", reason: "2h cooldown" }) }, "refused", /^guardrail: 2h cooldown/],
    ["no re-read", { readSummaryAnswer: undefined }, "unread", /cannot be re-read/],
  ];
  for (const [name, o, outcome, why] of cases) {
    const { d, posts, recorded } = deps(o);
    const out = await fireWalk(cfg, new Set(), d);
    expect(out[0].outcome, name).toBe(outcome);
    expect(out[0].why, name).toMatch(why);
    expect(posts, name).toEqual([]);
    expect(recorded, name).toEqual([]);
  }
  const { d, posts } = deps();
  expect((await fireWalk([{ ...cfg[0], key: "ProductIngestion" }], new Set(), d))[0].why).toMatch(/^not_tool_key/);
  expect(posts).toEqual([]);
});

test("429 ⇒ throttled and the rest of the batch is skipped; another HTTP error ⇒ failed, not ledgered", async () => {
  const two = [...cfg, { adID: "sample-store.example", key: CONFIGS_KEY, action: "bootstrap_configs" as const }];
  const t = deps({ configsSend: "on", post: async () => ({ ok: false, status: 429, json: { error: "slow down" } }),
    rowFor: ad => ({ adID: ad, verdict: "unknown", manualTriggers: [] } as unknown as PiRow) });
  const out = await fireWalk(two, new Set(), t.d);
  expect(out.map(x => x.outcome)).toEqual(["throttled", "skipped"]);
  const f = deps({ post: async () => ({ ok: false, status: 500, json: { error: "boom" } }) });
  const o2 = await fireWalk(cfg, new Set(), f.d);
  expect(o2[0]).toMatchObject({ outcome: "failed" });
  expect(f.recorded).toEqual([]);
});

test("ROUTE: configs go on their own, refused when off, and a pilot carries one merchant — nothing sent otherwise", () => {
  expect(SRC).toContain("Send All Advertiser Configs on its own — it has its own review");
  expect(SRC).toMatch(/if \(isFire && nCf && !cfMax\)/);
  expect(SRC).toMatch(/if \(isFire && nCf > cfMax\)/);
  expect(SRC).toContain("configsSend: configsSendMode(),");                         // fqDeps reads the switch at each send
  expect(SRC).toMatch(/configsSend: \{ mode: cm, max: configsSendMax\(cm, FIRE_BATCH_MAX\) \}/);
});

const Q = (mode: "off" | "pilot" | "on", max: number) => ({ loaded: true,
  walk: [
    { adID: "c1", band: "P1", state: "Shipped", stop: { code: "unread", why: "x" }, configs: { key: CONFIGS_KEY, why: "onboarding-summary HTTP 404" } },
    { adID: "c2", band: "P3", state: "Processing", stop: { code: "unread", why: "x" }, configs: { key: CONFIGS_KEY, why: "no step table" } },
    { adID: "w1", band: "P1", state: "Shipped", next: { action: "retrigger_step", key: "ProductIngestion", group: "Product Ingestion", approval: "batch" }, ordered: [] },
  ],
  configsSend: { mode, max }, readiness: [], manual: [], move: [], preOnboarding: [], notices: [] });

test("BOARD: off ⇒ the by-hand person card, no plan; pilot ⇒ a review card whose send carries ONE; on ⇒ all", async () => {
  const { boardFrom } = await mod("board.mjs");
  const w = await mod("writes.mjs");
  const off = boardFrom(Q("off", 0));
  expect(off.person.find((c: any) => c.id === "configs").title).toMatch(/by hand/);
  expect(off.review.find((c: any) => c.id === "configs")).toBeUndefined();
  expect(w.planFor("configs", Q("off", 0))).toBeFalsy();

  const pilot = boardFrom(Q("pilot", 1));
  const card = pilot.review.find((c: any) => c.id === "configs");
  expect(card.items.map((i: any) => i.adID)).toEqual(["c1", "c2"]);
  expect(card.detail).toMatch(/PILOT/);
  expect(pilot.person.find((c: any) => c.id === "configs")).toBeUndefined();
  const p = w.planFor("configs", Q("pilot", 1));
  expect(p).toMatchObject({ kind: "walk", ids: ["c1"] });
  expect(p.will).toMatch(/PILOT/);
  expect(w.bodyFor(p, "tok", ["c1"]).items).toEqual([{ adID: "c1", key: CONFIGS_KEY, action: "bootstrap_configs" }]);
  expect(w.bodyFor(p, "tok", ["c1"]).milvusApproved).toEqual([]);

  expect(w.planFor("configs", Q("on", 50)).ids).toEqual(["c1", "c2"]);
  // The walk card never carries a no-payload row.
  expect(w.planFor("walk", Q("on", 50)).ids).toEqual(["w1"]);
});
