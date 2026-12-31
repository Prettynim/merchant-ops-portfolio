/**
 * The quick-step send (2026-12-18, ops: "start with auto off first day"). fix-auto-send.ts picks the rows; OFF is the
 * default and lists what WOULD be sent; ON sends through the reviewed walk path (fqWalkBegin) after a countdown.
 */
import { test, expect } from "@playwright/test";
import * as fs from "fs";
import path from "path";
import { pathToFileURL } from "url";
import { autoSendMode, isAutoSendRow, autoSendItems, autoSendGate, AUTO_SEND_MAX } from "../tools/modules/fix-auto-send";

const importEsm = new Function("u", "return import(u)") as (u: string) => Promise<any>;
const APP = path.join(__dirname, "..", "tools", "public", "app");
const mod = (f: string) => importEsm(pathToFileURL(path.join(APP, f)).href);
const SRC = fs.readFileSync(path.join(__dirname, "..", "tools", "modules", "mcp-validation.ts"), "utf8");

const row = (adID: string, key: string, o: Record<string, unknown> = {}) => ({
  adID, band: "P1", platform: "Shopify", state: "Shipped", ordered: [], outside: [],
  next: { action: key === "WebhookRegistration" ? "register_webhooks" : "retrigger_step", key, group: key, tier: "t", kind: "missing", approval: "batch", why: "" }, ...o,
});

test("SWITCH: OFF unless FIX_QUEUE_AUTO_SEND is exactly on", () => {
  for (const v of [undefined, "", "off", "1", "true", "yes", "auto"]) expect(autoSendMode(v), String(v)).toBe("off");
  for (const v of ["on", " ON "]) expect(autoSendMode(v)).toBe("on");
});

test("ROWS: only Metadata Update / Webhook Registration, P1–P3, never VectorIndex, a chain, a store check, configs or an owned failure", () => {
  expect(isAutoSendRow(row("a", "MetadataUpdate"))).toBe(true);
  expect(isAutoSendRow(row("a", "WebhookRegistration", { band: "P3" }))).toBe(true);
  expect(isAutoSendRow(row("a", "ProductIngestion"))).toBe(false);
  expect(isAutoSendRow(row("a", "CosmosDBOnboarding"))).toBe(false);
  expect(isAutoSendRow(row("a", "MilvusProductIndex", { next: { action: "retrigger_step", key: "MilvusProductIndex", approval: "single" } }))).toBe(false);
  expect(isAutoSendRow(row("a", "MetadataUpdate", { next: { action: "retrigger_step", key: "MetadataUpdate", approval: "single" } }))).toBe(false);
  expect(isAutoSendRow(row("a", "MetadataUpdate", { band: "P4" }))).toBe(false);
  expect(isAutoSendRow(row("a", "MetadataUpdate", { band: "P5" }))).toBe(false);
  expect(isAutoSendRow(row("a", "MetadataUpdate", { band: "—" }))).toBe(false);
  expect(isAutoSendRow(row("a", "MetadataUpdate", { chainSteps: ["MetadataUpdate", "Enrichment"] }))).toBe(false);
  expect(isAutoSendRow(row("a", "WebhookRegistration", { storeCheck: { verdict: "ACCESSIBLE" } }))).toBe(false);
  expect(isAutoSendRow(row("a", "MetadataUpdate", { configs: { key: "x", why: "" } }))).toBe(false);
  expect(isAutoSendRow(row("a", "MetadataUpdate", { failed: { side: "ours" } }))).toBe(false);
  expect(isAutoSendRow({ adID: "a", band: "P1" })).toBe(false);
});

test("ITEMS: at most AUTO_SEND_MAX per send, the rest counted; counts per step", () => {
  const walk = Array.from({ length: AUTO_SEND_MAX + 3 }, (_, i) => row(`m${i}`, i % 2 ? "WebhookRegistration" : "MetadataUpdate"));
  const r = autoSendItems([...walk, row("x", "ProductIngestion")]);
  expect(r.items).toHaveLength(AUTO_SEND_MAX);
  expect(r.more).toBe(3);
  expect(r.byKey.MetadataUpdate + r.byKey.WebhookRegistration).toBe(AUTO_SEND_MAX + 3);
  expect(r.items[1]).toEqual({ adID: "m1", key: "WebhookRegistration", action: "register_webhooks" });
});

test("GATE: every reason it cannot send is said in words — OFF first", () => {
  const ok = { mode: "on" as const, writesOff: false, staleDay: null, indexed: true, items: 3 };
  expect(autoSendGate(ok)).toBeNull();
  expect(autoSendGate({ ...ok, mode: "off" })).toMatch(/OFF/);
  expect(autoSendGate({ ...ok, writesOff: true })).toMatch(/HUB_WRITES=off/);
  expect(autoSendGate({ ...ok, staleDay: "2026-12-17" })).toMatch(/2026-12-17/);
  expect(autoSendGate({ ...ok, indexed: false })).toMatch(/UNKNOWN/);
  expect(autoSendGate({ ...ok, items: 0 })).toMatch(/nothing to send/);
});

test("WIRING: the automatic send runs the reviewed walk path, through the flow lock, with no VectorIndex approval", () => {
  expect(SRC).toMatch(/const begin = fqWalkBegin\(isFire, items, body\.milvusApproved \?\? \[\]/);   // the reviewed route
  expect(SRC).toMatch(/fqSendGate\("walk", items\.map\(i => i\.adID\)\)/);                          // flow lock / owner
  expect(SRC).toMatch(/fqWalkBegin\(true, items, \[\], DEFAULT_PRIORITIES/);                       // no VectorIndex, default bands
  expect(SRC).toMatch(/if \(mode !== "on"\) \{ fqAuto = \{ mode, phase: "idle"/);                   // OFF schedules nothing
});

const Q = (mode: "on" | "off", phase = "idle") => ({
  loaded: true, walk: [row("q1", "MetadataUpdate"), row("q2", "WebhookRegistration"), row("w1", "ProductIngestion")],
  autoSend: { mode, phase, at: "2026-12-18T10:02:00.000Z", ids: ["q1", "Q2"], more: 0, max: 50 },
  readiness: [], manual: [], move: [], preOnboarding: [], notices: [],
});

test("BOARD: the quick steps are ONE card, off the walk card; OFF says what it WOULD send", async () => {
  const { boardFrom } = await mod("board.mjs");
  const { planFor } = await mod("writes.mjs");
  const b = boardFrom(Q("off"));
  const quick = b.review.find((c: { id: string }) => c.id === "quick");
  const walk = b.review.find((c: { id: string }) => c.id === "walk");
  expect(quick.items.map((i: { adID: string }) => i.adID)).toEqual(["q1", "q2"]);
  expect(walk.items.map((i: { adID: string }) => i.adID)).toEqual(["w1"]);
  expect(quick.detail).toMatch(/OFF — this card shows what it WOULD send/);
  expect(quick.auto.mode).toBe("off");
  expect(planFor("quick", Q("off")).ids).toEqual(["q1", "q2"]);
  expect(planFor("walk", Q("off")).ids).toEqual(["w1"]);
  expect(planFor("quick", Q("off")).kind).toBe("walk");               // the same reviewed send
  const on = boardFrom(Q("on", "countdown")).review.find((c: { id: string }) => c.id === "quick");
  expect(on.detail).toMatch(/AUTOMATIC: sent at 10:02 UTC unless you skip/);
});

test("BOARD: no autoSend answer (no index run) ⇒ no quick card, the walk card is unchanged", async () => {
  const { boardFrom } = await mod("board.mjs");
  const q = { ...Q("off"), autoSend: null };
  const b = boardFrom(q);
  expect(b.review.find((c: { id: string }) => c.id === "quick")).toBeUndefined();
  expect(b.review.find((c: { id: string }) => c.id === "walk").count).toBe(3);
});
