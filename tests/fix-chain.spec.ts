/**
 * tests/fix-chain.spec.ts — one approval runs a merchant's missing steps in the ops order (2026-12-16).
 *
 * Order (2026-12-16 19:28): Brand Voice Config > Client Config > Product + Collection Ingestion > VectorIndex Product +
 * Collection > Webhooks + Metadata > Enrichment. All Advertiser Configs, Webhooks and Metadata are quick steps (21:30): sent back to back, not waited on. Each re-check reads the merchant again and decides from that
 * fresh walk: send the next approved step, wait while one is running, stop on a failure (Human review),
 * stop at the VectorIndex cap or a new day. A VectorIndex build goes only after its matching Ingestion reads
 * Completed; otherwise the Ingestion is sent first. Pure logic — no network.
 */
import { test, expect } from "@playwright/test";
import * as path from "path";
import { pathToFileURL } from "url";
import * as fs from "fs";
import * as os from "os";
import { chainStepsFor, chainDecide, chainNextCheckAt, chainDue, chainAfterCheck, chainNewlyDone, chainFailedWhy, chainOpenSteps, CHAIN_MIN_STEPS, chainBatchVerdict, batchMissingOf, CHAIN_FAST_FIRST_SEC, CHAIN_FAST_MAX_SEC, CHAIN_FAST_WINDOW_MIN, CHAIN_RECHECK_MIN, type Chain } from "../tools/modules/fix-chain";
import { appendChainLog, readChainLog, chainLogFile, saveChains, loadChains, chainStateFile } from "../tools/modules/fix-chain-log";
import { walkPlanFor } from "../tools/modules/mcp-validation";
import type { PiRow } from "../tools/modules/product-index";
import { nextWalkStep, ingestionStateOf, MILVUS_DAILY_CAP, TOOL_STEP_OPTIONS, WALK_ORDER, dropdownOptionFor, NO_DROPDOWN_OPTION, type WalkInput, type IngestionRead } from "../tools/modules/retrigger-plan";
import { stepCandidates, STEP_KEYS } from "../tools/modules/retrigger-guard";
import { EXPECTED_STEPS } from "../tools/modules/product-index";

const done: IngestionRead = { state: "completed", status: "Completed" };
const walk = (missing: string[], o: Partial<WalkInput> = {}, failed: string[] = []) => nextWalkStep({
  read: true, gaps: stepCandidates(missing, failed), state: "Shipped", webhookMissingTopics: 0,
  history: () => "never", milvusFiredToday: 0, ingestion: () => done, ...o,
});
const today = new Date();
const chain = (steps: string[], fired: string[] = []) => ({ steps, fired, day: today.toDateString() });

test("ingestion state is read from the Onboarding tab's step table", () => {
  expect(ingestionStateOf(undefined, "ProductIngestion").state).toBe("unknown");
  expect(ingestionStateOf([], "ProductIngestion")).toEqual({ state: "not_done", status: "absent" });
  expect(ingestionStateOf([{ stepName: "Product Ingestion", status: "Completed" }], "ProductIngestion").state).toBe("completed");
  expect(ingestionStateOf([{ stepName: "productIngestion", status: "", success: true }], "ProductIngestion").state).toBe("completed");
  expect(ingestionStateOf([{ stepName: "ProductIngestion", status: "Skipped" }], "ProductIngestion").state).toBe("not_done");
  expect(ingestionStateOf([{ stepName: "ProductIngestion", status: "NotStarted" }], "ProductIngestion").state).toBe("not_done");
  expect(ingestionStateOf([{ stepName: "ProductIngestion", status: "InProgress" }], "ProductIngestion").state).toBe("running");
  expect(ingestionStateOf([{ stepName: "ProductIngestion", status: "Failed" }], "ProductIngestion").state).toBe("failed");
  // Collection is its own row.
  expect(ingestionStateOf([{ stepName: "ProductIngestion", status: "Completed" }], "CollectionIngestion").state).toBe("not_done");
});

test("VectorIndex Product waits for Product Ingestion; VectorIndex Collection for Collection Ingestion", () => {
  // The case from the live run: VectorIndex Product offered while Product Ingestion had not run.
  const skipped = walk(["MilvusProductIndexCreation"], { ingestion: k => k === "ProductIngestion" ? { state: "not_done", status: "Skipped" } : done });
  expect(skipped.next?.key).toBe("ProductIngestion");
  expect(skipped.next?.tier).toBe("safe");
  expect(skipped.ordered.map(o => o.key)).toEqual(["ProductIngestion", "MilvusProductIndexCreation"]);
  // The chain then starts from Product Ingestion.
  // All Advertiser Configs leads every chain list (2026-12-29, ops), then Product Ingestion.
  expect(chainStepsFor(skipped).slice(0, 2)).toEqual(["CosmosDBOnboarding", "ProductIngestion"]);

  const coll = walk(["MilvusCollectionIndexCreation"], { ingestion: k => k === "CollectionIngestion" ? { state: "not_done", status: "absent" } : done });
  expect(coll.next?.key).toBe("CollectionIngestion");

  expect(walk(["MilvusProductIndexCreation"], { ingestion: () => ({ state: "running", status: "InProgress" }) }).stop?.code).toBe("awaiting_result");
  expect(walk(["MilvusProductIndexCreation"], { ingestion: () => ({ state: "failed", status: "Failed" }) }).stop?.code).toBe("failed_needs_human");
  expect(walk(["MilvusProductIndexCreation"], { ingestion: () => ({ state: "unknown", status: "" }) }).stop?.code).toBe("ingestion_unconfirmed");
  // Ingestion sent in the last 24h and still not Completed: wait for it, do not resend.
  expect(walk(["MilvusProductIndexCreation"], { ingestion: () => ({ state: "not_done", status: "Skipped" }), history: k => k === "ProductIngestion" ? "recent" : "never" }).stop?.code).toBe("awaiting_result");
  // Completed: the build goes.
  expect(walk(["MilvusProductIndexCreation"]).next?.key).toBe("MilvusProductIndexCreation");
});

test("both VectorIndex builds are in the order, each counts toward the 50/day cap", () => {
  expect(MILVUS_DAILY_CAP).toBe(50);
  expect(walk(["MilvusCollectionIndexCreation", "MilvusProductIndexCreation"]).next?.key).toBe("MilvusProductIndexCreation");
  expect(walk(["MilvusCollectionIndexCreation"]).next?.key).toBe("MilvusCollectionIndexCreation");
  expect(walk(["MilvusCollectionIndexCreation"], { milvusFiredToday: 50 }).stop?.code).toBe("milvus_cap");
  expect(walk(["MilvusCollectionIndexCreation"], { milvusFiredToday: 49 }).next?.key).toBe("MilvusCollectionIndexCreation");
});

test("the approved list is every step from the first open one to the end of the order", () => {
  // All Advertiser Configs is always on the list (it can show up after VectorIndex), after the rest when it sits earlier.
  // All Advertiser Configs is always FIRST (2026-12-29, ops: "Always All Advertiser configs first").
  expect(chainStepsFor(walk(["CollectionIngestion", "WebhookRegistration"]))).toEqual([
    "CosmosDBOnboarding", "CollectionIngestion", "MilvusProductIndexCreation", "MilvusCollectionIndexCreation", "WebhookRegistration", "MetadataUpdate", "Enrichment"]);
  expect(chainStepsFor(walk([]))).toEqual([]);
  expect(chainStepsFor(walk(["AdvertiserClientConfig", "MetadataUpdate"]))).toEqual([
    "CosmosDBOnboarding", "ClientConfig", "ProductIngestion", "CollectionIngestion", "MilvusProductIndexCreation", "MilvusCollectionIndexCreation",
    "WebhookRegistration", "MetadataUpdate", "Enrichment"]);
  expect(chainStepsFor(walk(["Brand Voice Configuration"]))[1]).toBe("BrandVoiceConfig");
  expect(chainStepsFor(walk(["Set Configs on CosmosDB", "ProductIngestion"]))[0]).toBe("CosmosDBOnboarding");
});

test("after VectorIndex, Configs · Webhook · Metadata reappear: the chain sends them, even approved from a later slot (ops, 2026-12-16 21:19)", () => {
  // Approved from VectorIndex Product on (as mvwv48-t7 was) — an older list without the quick steps.
  const old = ["MilvusProductIndexCreation", "MilvusCollectionIndexCreation", "Enrichment"];
  const fresh = walk(["WebhookRegistration", "CosmosDBOnboarding", "MetadataUpdate"]);
  expect(chainDecide(chain(old), fresh)).toMatchObject({ kind: "fire", next: { key: "CosmosDBOnboarding" } });
  // Cosmos just sent: Webhook goes in the same check, then Metadata.
  const afterCosmos = walk(["WebhookRegistration", "CosmosDBOnboarding", "MetadataUpdate"], { history: k => k === "CosmosDBOnboarding" ? "recent" : "never" });
  expect(chainDecide(chain(old), afterCosmos)).toMatchObject({ kind: "fire", next: { key: "WebhookRegistration" } });
  // All three just sent and still listed: the chain waits (30 min, then sends again); it never ends while they are listed.
  const allSent = walk(["WebhookRegistration", "CosmosDBOnboarding", "MetadataUpdate"], { history: () => "recent" });
  expect(chainDecide(chain(old, ["CosmosDBOnboarding", "WebhookRegistration", "MetadataUpdate"]), allSent).kind).toBe("wait");
  // A slow step not on the approved list still stops the chain for a review.
  expect(chainDecide(chain(old), walk(["ProductIngestion"])).kind).toBe("stop");
});

test("the chain log is kept on disk: append, read back newest first, filter by merchant, skip bad lines", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chain-log-"));
  const file = chainLogFile(dir, "");
  expect(path.basename(file)).toBe("chain-log.jsonl");
  expect(path.basename(chainLogFile(dir, "yk"))).toBe("sample@example.invalid");
  expect(readChainLog({}, file)).toEqual({ entries: [], unreadable: 0 });
  expect(appendChainLog({ at: "2026-12-16T10:00:00Z", adID: "A.myshopify.com", kind: "approved", text: "approved 2 steps" }, file)).toBe(true);
  expect(appendChainLog({ at: "2026-12-16T10:01:00Z", adID: "sample-store.example", kind: "sent", step: "ProductIngestion", text: "sent" }, file)).toBe(true);
  fs.appendFileSync(file, "not json\n");
  expect(appendChainLog({ at: "2026-12-16T11:00:00Z", adID: "sample-store.example", kind: "moved", text: "moved to Waitlisted" }, file)).toBe(true);
  const all = readChainLog({}, file);
  expect(all.unreadable).toBe(1);
  expect(all.entries.map(e => e.kind)).toEqual(["moved", "sent", "approved"]);
  expect(readChainLog({ adID: "sample-store.example" }, file).entries.map(e => e.kind)).toEqual(["moved", "approved"]);
  expect(readChainLog({ limit: 1 }, file).entries.map(e => e.kind)).toEqual(["moved"]);
  // A file that cannot be written reports false — never throws.
  expect(appendChainLog({ at: "x", adID: "a", kind: "wait", text: "w" }, path.join(file, "nested", "x.jsonl"))).toBe(false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("each re-check: send the next step, wait while one runs, stop on failure for a person", () => {
  const steps = chainStepsFor(walk(["ProductIngestion"]));
  expect(chainDecide(chain(steps), walk(["ProductIngestion"])).kind).toBe("fire");
  expect(chainDecide(chain(steps, ["ProductIngestion"]), walk(["ProductIngestion"], { history: () => "recent" })).kind).toBe("wait");
  const failed = chainDecide(chain(steps, ["ProductIngestion"]), walk([], {}, ["ProductIngestion"]));
  expect(failed).toMatchObject({ kind: "stop", human: true });
  expect(chainDecide(chain(steps), walk([])).kind).toBe("done");
  // A VectorIndex build this chain sent and still open is running — wait; sent before the chain — a person.
  const m = walk(["MilvusProductIndexCreation"], { history: k => k.startsWith("VectorIndex") ? "triggered" : "never" });
  expect(chainDecide(chain(steps, ["MilvusProductIndexCreation"]), m).kind).toBe("wait");
  expect(chainDecide(chain(steps), m)).toMatchObject({ kind: "stop", human: true });
  // Ingestion status not read: wait, never build.
  expect(chainDecide(chain(steps), walk(["MilvusProductIndexCreation"], { ingestion: () => ({ state: "unknown", status: "" }) })).kind).toBe("wait");
});

test("a chain stops at the cap, on a new day, and on a step it was not approved for", () => {
  const steps = ["MilvusProductIndexCreation", "MilvusCollectionIndexCreation"];
  expect(chainDecide(chain(steps), walk(["MilvusProductIndexCreation"], { milvusFiredToday: 50 }))).toMatchObject({ kind: "stop", human: false });
  const yesterday = new Date(today.getTime() - 86_400_000);
  expect(chainDecide({ ...chain(steps), day: yesterday.toDateString() }, walk(["MilvusProductIndexCreation"]))).toMatchObject({ kind: "stop", human: false });
  expect(chainDecide(chain(steps), walk(["ProductIngestion"]))).toMatchObject({ kind: "stop", human: false });
});

const importEsm = new Function("u", "return import(u)") as (u: string) => Promise<any>;
const APP = path.join(__dirname, "..", "tools", "public", "app");
test("cards: VectorIndex rows start ticked, P5 ticked when a row needs it, the chain body sends the reviewed list", async () => {
  const { planFor, bodyFor } = await importEsm(pathToFileURL(path.join(APP, "writes.mjs")).href);
  const q = { loaded: true, walk: [
    // One VectorIndex step = its own card; a merchant on the run-in-order card is on no other walk card (the board rule,
    // which the send plan now follows too — 2026-12-17: the card showed 7 and the send covered 8).
    { adID: "a1", band: "P1", next: { key: "MilvusProductIndexCreation", approval: "single" } },
    { adID: "a2", band: "P5", next: { key: "ProductIngestion", approval: "batch" }, chainSteps: ["ProductIngestion", "CollectionIngestion"] },
  ] };
  const vectorindex = planFor("vectorindex", q);
  expect(vectorindex.ids).toEqual(["a1"]);
  expect(vectorindex.on("a1")).toBe(true);
  expect(vectorindex.p5).toBe(false);
  const ch = planFor("chain", q);
  expect(ch.kind).toBe("chain");
  expect(ch.ids).toEqual(["a2"]);
  expect(ch.p5).toBe(true);
  const body = bodyFor(ch, "tok", ["a2"], { priorities: [1, 2, 3, 5] });
  expect(body).toMatchObject({ confirm: "SEND", reviewToken: "tok", items: ["a2"] });
});

test("a chain's line on the board shows its status and the last log lines", async () => {
  const { chainLine } = await importEsm(pathToFileURL(path.join(APP, "board.mjs")).href);
  const log = ["approved", "sent ProductIngestion", "waiting", "sent CollectionIngestion", "done — moved to Waitlisted"]
    .map((text, i) => ({ at: `2026-12-16T1${i}:00:00Z`, text }));
  const line = chainLine({ status: "done", steps: ["a", "b"], fired: ["a", "b"], why: "every step clear", log });
  expect(line).toMatch(/^DONE · 2\/2 sent — every step clear · log: /);
  expect(line).toContain("moved to Waitlisted");
  expect(line).not.toContain(" approved");   // only the last 4 lines
  expect(chainLine({ status: "running", steps: ["a"], fired: [], why: "next: a" })).toBe("RUNNING · 0/1 sent — next: a");
});

// The Retrigger Step page's dropdown, as the user read it off the portal on 2026-12-16 — in its order.
const DROPDOWN = ["Webhook Registration", "Product Ingestion", "Collection Ingestion", "Collection Enrichment (Latest Blob)",
  "VectorIndex Product Index Creation", "VectorIndex Collection Index Creation", "Enrichment Pipeline",
  "All Advertiser Configs (CosmosDBOnboarding)", "Brand Voice Config", "Client Config", "Shop Policies Config", "Entry Point", "Metadata Update"];

test("the tool's dropdown list is the portal's, label for label", () => {
  expect(TOOL_STEP_OPTIONS.map(o => o.label)).toEqual(DROPDOWN);
  // Every step the walk sends is a dropdown option.
  for (const s of WALK_ORDER) expect(TOOL_STEP_OPTIONS.some(o => o.key === s.key), s.key).toBe(true);
});

test("every portal step name maps to a dropdown option, or is named as having none", () => {
  const names = new Set<string>([
    ...EXPECTED_STEPS.flatMap(e => [e.label, ...e.keys]),
    ...STEP_KEYS,
    ...WALK_ORDER.flatMap(s => s.names),
    // Rollup names seen live (missingSteps).
    "ProductIndexCreation", "MilvusProductIndexCreation", "AdvertiserEnrichmentConfig", "CosmosDBOnboarding", "AdvertiserSearchConfig",
  ]);
  const canon = (n: string) => n.split(/[(:]/)[0].toLowerCase().replace(/[^a-z0-9]/g, "");
  const none = new Set(Object.keys(NO_DROPDOWN_OPTION).map(canon));
  const unmapped = [...names].filter(n => !dropdownOptionFor(n) && !none.has(canon(n)));
  expect(unmapped).toEqual([]);
  for (const n of names) { const o = dropdownOptionFor(n); if (o) expect(DROPDOWN).toContain(o.label); }
  // The live case: ProductIndexCreation is Product Ingestion, never the VectorIndex build.
  expect(dropdownOptionFor("ProductIndexCreation")?.label).toBe("Product Ingestion");
  expect(dropdownOptionFor("MilvusProductIndexCreation")?.label).toBe("VectorIndex Product Index Creation");
  expect(dropdownOptionFor("AdvertiserBrandVoiceConfig")?.label).toBe("Brand Voice Config");
  expect(dropdownOptionFor("Entry Point Creation")?.label).toBe("Entry Point");
});

test("the live case: missing ProductIndexCreation + MilvusProductIndexCreation sends Product Ingestion first", () => {
  const p = walk(["ProductIndexCreation", "MilvusProductIndexCreation"], { state: "Pending Analysis", ingestion: () => ({ state: "not_done", status: "absent" }) });
  expect(p.next?.key).toBe("ProductIngestion");
  expect(p.ordered.map(o => o.key)).toEqual(["ProductIngestion", "MilvusProductIndexCreation"]);
  // Pending: Enrichment is sent once, not stopped as by design; this chain is then done.
  expect(walk(["Enrichment"], { state: "Pending Analysis" }).next?.key).toBe("Enrichment");
  expect(walk(["Enrichment"], { state: "Processing" }).stop?.code).toBe("enrichment_by_design");
  const steps = ["Enrichment"];
  expect(chainDecide(chain(steps, ["Enrichment"]), walk(["Enrichment"], { state: "Pending Analysis", history: () => "recent" })).kind).toBe("done");
});

test("Brand Voice / Client Config gaps come from the step table (as the Step Matrix reads it), not only the rollup", () => {
  const labels = EXPECTED_STEPS.map(e => e.label);
  const steps = (skip: string[]) => labels.filter(l => !skip.includes(l)).map(stepName => ({ stepName, status: "Success", errorMessage: "" }));
  const hist = { forStep: () => ({ count: 0, last: "" }) } as any;
  const row = (skip: string[], o: Partial<PiRow> = {}) => ({ adID: "sample-store.example", verdict: "fail", statusLabel: "", errorDetails: "",
    failedSteps: [], skippedSteps: [], missingRequired: [], allSteps: steps(skip), manualTriggers: [],
    webhookVerdict: "registered", discussionRead: true, ...o } as unknown as PiRow);
  // The rollup names nothing; the step table has no Brand Voice / Client rows ⇒ both are walk gaps, in order.
  const p = walkPlanFor(row(["Brand Voice Configuration", "Client Configuration"]), "Shipped", new Set(), hist, 0);
  expect(p.ordered.map(o => o.key)).toEqual(["BrandVoiceConfig", "ClientConfig"]);
  // Configs not sent today ⇒ All Advertiser Configs leads; Brand Voice is next after it.
  expect(p.next).toMatchObject({ key: "CosmosDBOnboarding", lead: true });
  expect(p.afterLead?.key).toBe("BrandVoiceConfig");
  // Other step-table gaps (Shop Policies) are not added by this read.
  expect(walkPlanFor(row(["Shop Policies Configuration"]), "Shipped", new Set(), hist, 0).ordered).toEqual([]);
  // Missing for (nearly) every merchant ⇒ fleet-wide, not a merchant gap.
  expect(walkPlanFor(row(["Client Configuration"]), "Shipped", new Set(["Client Configuration"]), hist, 0).ordered).toEqual([]);
  // Fully onboarded ⇒ nothing from the step table.
  expect(walkPlanFor(row(["Client Configuration"], { onboardingFully: true } as any), "Shipped", new Set(), hist, 0).ordered).toEqual([]);
});

test("Pending Analysis is the MerchantPortal status; plain 'Pending' is read as the same status (ops, 2026-12-16)", async () => {
  const { isWaitlistFrom, WAITLIST_FROM } = await import("../tools/modules/fix-waitlist");
  expect(WAITLIST_FROM).toContain("Pending Analysis");
  for (const s of ["Pending Analysis", "pending analysis", "PendingAnalysis", "Pending"]) expect(isWaitlistFrom(s), s).toBe(true);
  for (const s of ["Waitlisted", "Processing", ""]) expect(isWaitlistFrom(s), s).toBe(false);
});

// ── Fast advance (2026-12-16, ops: "go to the next one as soon as the trigger completes — 7 steps should not take an hour") ──

const t0 = new Date("2026-12-16T12:00:00Z");
const secAfter = (d: Date, from = t0) => Math.round((d.getTime() - from.getTime()) / 1000);
const live = (o: Partial<Chain> = {}): Chain => ({ adID: "a", steps: ["ProductIngestion", "CollectionIngestion"], fired: [], approvedAt: t0.toISOString(),
  day: t0.toDateString(), priorities: [1], status: "waiting", why: "", log: [], progressAt: t0.toISOString(), checksSince: 0, ...o });

test("a chain is re-read 60s after a send, backing off ×1.5 to 5 min, then every 15 min after 2h without progress", () => {
  expect([CHAIN_FAST_FIRST_SEC, CHAIN_FAST_MAX_SEC, CHAIN_FAST_WINDOW_MIN, CHAIN_RECHECK_MIN]).toEqual([60, 300, 120, 15]);
  const gaps = [0, 1, 2, 3, 4, 5, 9].map(n => secAfter(chainNextCheckAt(live({ checksSince: n }), t0)));
  expect(gaps).toEqual([60, 90, 135, 203, 300, 300, 300]);
  const late = new Date(t0.getTime() + 121 * 60_000);
  expect(secAfter(chainNextCheckAt(live({ checksSince: 0 }), late), late)).toBe(15 * 60);
  // A 429 pushes the next read to at least 5 min.
  expect(secAfter(chainNextCheckAt(live({ checksSince: 0 }), t0, true))).toBe(300);
});

test("a send restarts the fast cadence; a read that sends nothing backs off", () => {
  const c = live({ checksSince: 4, progressAt: new Date(t0.getTime() - 30 * 60_000).toISOString() });
  chainAfterCheck(c, true, t0);
  expect([c.checksSince, c.progressAt, secAfter(new Date(c.nextCheckAt!))]).toEqual([0, t0.toISOString(), 60]);
  chainAfterCheck(c, false, t0);
  expect([c.checksSince, secAfter(new Date(c.nextCheckAt!))]).toEqual([1, 90]);
});

test("only running chains that are due are re-read", () => {
  expect(chainDue(live({ nextCheckAt: undefined }), t0)).toBe(true);
  expect(chainDue(live({ nextCheckAt: new Date(t0.getTime() - 1).toISOString() }), t0)).toBe(true);
  expect(chainDue(live({ nextCheckAt: new Date(t0.getTime() + 1000).toISOString() }), t0)).toBe(false);
  for (const status of ["done", "stopped", "expired"] as const) expect(chainDue(live({ status }), t0), status).toBe(false);
});

test("seven steps, each done within a minute, finish in about seven minutes — not seven re-check cycles", () => {
  // Simulate: each step reads done on the first re-read after its send; the next goes in that same check.
  const order = ["BrandVoiceConfig", "ClientConfig", "ProductIngestion", "CollectionIngestion", "WebhookRegistration", "MetadataUpdate", "Enrichment"];
  const c = live({ steps: order, checksSince: 0, nextCheckAt: undefined });
  let now = t0;
  for (let i = 0; i < order.length; i++) {
    expect(chainDue(c, now)).toBe(true);
    c.fired.push(order[i]); chainAfterCheck(c, true, now);
    now = new Date(c.nextCheckAt!);
  }
  expect(c.fired).toEqual(order);
  expect(secAfter(now)).toBeLessThanOrEqual(7 * 60);
});

test("a sent step is confirmed once a fresh read no longer shows it as a gap (Enrichment never)", () => {
  const c = { fired: ["ProductIngestion", "CollectionIngestion", "Enrichment"], confirmed: [] as string[] };
  // ProductIngestion gone from the gaps, CollectionIngestion still open.
  const fresh = { ordered: [{ key: "CollectionIngestion" }, { key: "MilvusProductIndexCreation" }], stop: undefined } as never;
  expect(chainNewlyDone(c, fresh)).toEqual(["ProductIngestion"]);
  // Already confirmed is not logged twice.
  expect(chainNewlyDone({ ...c, confirmed: ["ProductIngestion"] }, fresh)).toEqual([]);
  // A step held by the stop (its group FAILED) is not done.
  const pi = WALK_ORDER.find(s => s.key === "ProductIngestion")!;
  expect(chainNewlyDone(c, { ordered: [], stop: { group: pi.group } } as never)).toEqual(["CollectionIngestion"]);
});

test("a failed step's stop line carries the portal's error text and Human review", () => {
  expect(chainFailedWhy("Product Ingestion", "  Shopify  token\n expired ")).toBe("Product Ingestion FAILED — Shopify token expired — Human review");
  expect(chainFailedWhy("VectorIndex Product", "")).toBe("VectorIndex Product FAILED — the portal gave no error text — Human review");
});

test("a step sent in the last 24h whose result is not in yet is still a chain, starting at that step", () => {
  const p = walk(["ProductIngestion", "MilvusProductIndexCreation"], { ingestion: () => ({ state: "not_done", status: "absent" }), history: k => k === "ProductIngestion" ? "recent" : "never" });
  expect(p.next).toBeUndefined();
  expect(p.stop?.code).toBe("awaiting_result");
  const steps = chainStepsFor(p);
  expect(steps.slice(0, 2)).toEqual(["CosmosDBOnboarding", "ProductIngestion"]);
  expect(steps).toContain("MilvusProductIndexCreation");
  // The chain waits on it — it does not re-send inside the 24h wait.
  expect(chainDecide(chain(steps), p).kind).toBe("wait");
  // Any other stop is still not a chain.
  expect(chainStepsFor({ next: undefined, ordered: p.ordered, stop: { code: "failed_needs_human", group: p.stop!.group } })).toEqual([]);
});

test("the board never puts a step awaiting its result in Needs a person", async () => {
  const importEsm = new Function("u", "return import(u)") as (u: string) => Promise<any>;
  const { boardFrom } = await importEsm(pathToFileURL(path.join(__dirname, "..", "tools", "public", "app", "board.mjs")).href);
  const stop = { code: "awaiting_result", group: "Product Ingestion", why: "ProductIngestion went out less than 24h ago — its result is not in yet" };
  const base = { platform: "Shopify", state: "Pending Analysis", band: "P1", ordered: [], outside: [] };
  const q = { walk: [
    { ...base, adID: "sample-store.example", stop, chainSteps: ["ProductIngestion", "MilvusProductIndexCreation"] },
    { ...base, adID: "sample-store.example", stop },
    { ...base, adID: "sample-store.example", stop: { code: "no_key", group: "Metadata Update", why: "no key" } },
  ] };
  const b = boardFrom(q);
  const personIds = b.person.flatMap((c: any) => c.items.map((i: any) => i.adID));
  expect(personIds).toEqual(["sample-store.example"]);
  expect(b.person.some((c: any) => c.id === "stop:awaiting_result")).toBe(false);
  // With a chain list: on the chain card, marked as waiting on its result.
  const chainCard = b.review.find((c: any) => c.id === "chain");
  expect(chainCard.items.map((i: any) => i.adID)).toEqual(["sample-store.example"]);
  expect(chainCard.items[0].text).toMatch(/^WAITING ON A RESULT/);
  // Without one: a note only, nothing to do.
  expect(b.notes.join(" ")).toMatch(/nochain\.myshopify\.com.*nothing to do|nothing to do.*nochain\.myshopify\.com/);
});

// 2026-12-16 (mvwv48-t7): ProductIngestion triggered by hand at 11:50, its run read Success in 2 seconds, and the
// portal still listed ProductIndexCreation missing 30 min later. The missing list decides, not the run's Success.
test("a step still missing 30+ min after its trigger is sent again, even when its run read Success", () => {
  const ranOk = { ingestion: () => ({ state: "completed" as const, status: "Success" }) };
  const again = walk(["ProductIndexCreation"], { ...ranOk, history: k => k === "ProductIngestion" ? "triggered" : "never" });
  expect(again.next?.key).toBe("ProductIngestion");
  // Inside the 30 min: waiting, not a person.
  const soon = walk(["ProductIndexCreation"], { ...ranOk, history: k => k === "ProductIngestion" ? "recent" : "never" });
  expect(soon.stop?.code).toBe("awaiting_result");
  expect(soon.stop?.why).toMatch(/30 min/);
  // Running on the portal: not sent again, however old the trigger.
  const running = walk(["ProductIndexCreation"], { ingestion: () => ({ state: "running" as const, status: "InProgress" }), history: () => "triggered" });
  expect(running.next).toBeUndefined();
  expect(running.stop?.code).toBe("awaiting_result");
});

test("sent twice in a day and still missing: a person reads it, with the run's Success named; the chain stops", () => {
  const p = walk(["ProductIndexCreation"], { ingestion: () => ({ state: "completed" as const, status: "Success" }), history: k => k === "ProductIngestion" ? "repeated" : "never" });
  expect(p.next).toBeUndefined();
  expect(p.stop?.code).toBe("sent_repeatedly");
  expect(p.stop?.why).toMatch(/reads Success, yet the portal still lists ProductIndexCreation missing/);
  const d = chainDecide(chain(["ProductIngestion", "MilvusProductIndexCreation"], ["ProductIngestion"]), p);
  expect(d).toMatchObject({ kind: "stop", human: true });
  // VectorIndex stays one shot whatever the history word.
  expect(walk(["MilvusProductIndexCreation"], { history: () => "repeated" }).stop?.code).toBe("tried_once");
});

// 2026-12-16 (mvwv48-t7, 20:37): "VectorIndex after it clears" — an Ingestion that read Success but is still listed holds VectorIndex.
test("VectorIndex waits while its Ingestion is still listed missing, even when the Ingestion run read Success", () => {
  const ranOk = { ingestion: () => ({ state: "completed" as const, status: "Success" }) };
  const both = ["ProductIndexCreation", "MilvusProductIndexCreation"];
  const steps = ["ProductIngestion", "MilvusProductIndexCreation"];
  // Inside 30 min: wait on the Ingestion, VectorIndex not sent.
  const soon = walk(both, { ...ranOk, history: k => k === "ProductIngestion" ? "recent" : "never" });
  expect(soon.next).toBeUndefined();
  expect(soon.stop?.code).toBe("awaiting_result");
  expect(chainDecide(chain(steps, ["ProductIngestion"]), soon).kind).toBe("wait");
  // After 30 min: the Ingestion again, not VectorIndex.
  const again = walk(both, { ...ranOk, history: k => k === "ProductIngestion" ? "triggered" : "never" });
  expect(again.next?.key).toBe("ProductIngestion");
  const d = chainDecide(chain(steps, ["ProductIngestion"]), again);
  expect(d.kind === "fire" && d.next.key).toBe("ProductIngestion");
  // Sent twice, still listed: Human review, VectorIndex never sent.
  const twice = walk(both, { ...ranOk, history: k => k === "ProductIngestion" ? "repeated" : "never" });
  expect(twice.next).toBeUndefined();
  expect(twice.stop?.code).toBe("sent_repeatedly");
  expect(chainDecide(chain(steps, ["ProductIngestion", "ProductIngestion"]), twice)).toMatchObject({ kind: "stop", human: true });
  // Once the Ingestion leaves the missing list: VectorIndex goes.
  expect(walk(["MilvusProductIndexCreation"], { ...ranOk, history: k => k === "ProductIngestion" ? "triggered" : "never" }).next?.key).toBe("MilvusProductIndexCreation");
});

test("step chains are saved to disk and read back after a restart", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chains-"));
  const file = chainStateFile(dir, "op");
  expect(loadChains(file)).toEqual({ chains: [], unreadable: false });
  const c = { adID: "sample-store.example", steps: ["ProductIngestion", "MilvusProductIndexCreation"], fired: ["ProductIngestion"], status: "running" };
  expect(saveChains([c], file)).toBe(true);
  expect(loadChains(file).chains).toEqual([c]);
  fs.writeFileSync(file, "{not json");
  expect(loadChains(file)).toEqual({ chains: [], unreadable: true });
});

// 2026-12-16 21:22 (ops): one missing step takes the one-step card; two or more go through the chain.
test("one missing step is a one-step card; two or more are the chain only", async () => {
  expect(CHAIN_MIN_STEPS).toBe(2);
  expect(chainOpenSteps(walk(["MetadataUpdate"]))).toBe(1);
  expect(chainOpenSteps(walk(["WebhookRegistration", "MetadataUpdate"]))).toBe(2);
  expect(chainOpenSteps(walk(["ProductIndexCreation", "MilvusProductIndexCreation"]))).toBe(2);
  const importEsm = new Function("u", "return import(u)") as (u: string) => Promise<any>;
  const { boardFrom } = await importEsm(pathToFileURL(path.join(__dirname, "..", "tools", "public", "app", "board.mjs")).href);
  const base = { platform: "Shopify", state: "Pending Analysis", band: "P1", ordered: [], outside: [] };
  const b = boardFrom({ walk: [
    { ...base, adID: "sample-store.example", next: { key: "MetadataUpdate", group: "Metadata Update", approval: "batch" } },
    { ...base, adID: "sample-store.example", next: { key: "WebhookRegistration", group: "Webhook Registration", approval: "batch" }, chainSteps: ["WebhookRegistration", "MetadataUpdate", "Enrichment"] },
    { ...base, adID: "sample-store.example", next: { key: "MilvusProductIndexCreation", group: "VectorIndex Product Index", approval: "single" }, chainSteps: ["MilvusProductIndexCreation", "MilvusCollectionIndexCreation"] },
    { ...base, adID: "sample-store.example", next: { key: "MilvusProductIndexCreation", group: "VectorIndex Product Index", approval: "single" } },
  ] });
  const ids = (id: string) => (b.review.find((c: any) => c.id === id)?.items ?? []).map((i: any) => i.adID);
  expect(ids("chain")).toEqual(["sample-store.example", "sample-store.example"]);
  expect(ids("walk")).toEqual(["sample-store.example"]);
  expect(ids("vectorindex")).toEqual(["sample-store.example"]);
});

// 2026-12-16 21:22 (ops): a chain is called done only once the Onboarding Summary Batch Check agrees.
test("a chain ends only when the Batch Check agrees; Enrichment left is by design; unread falls back to the Onboarding tab", () => {
  const entry = (missing: unknown, extra: Record<string, unknown> = {}) => ({ advertiserId: "sample-store.example", onboardingOverallStatus: { missingSteps: missing, ...extra } });
  const stuck = chainBatchVerdict(entry(["WebhookRegistration", "CosmosDBOnboarding", "MetadataUpdate (detail)"], { status: "Partially Onboarded" }));
  expect(stuck.kind).toBe("still_missing");
  expect(stuck.steps).toEqual(["WebhookRegistration", "CosmosDBOnboarding", "MetadataUpdate"]);
  expect(stuck.why).toMatch(/Batch Check still lists WebhookRegistration, CosmosDBOnboarding, MetadataUpdate missing/);
  expect(chainBatchVerdict(entry(["Enrichment"])).kind).toBe("clear");
  expect(chainBatchVerdict(entry([], { isCompletedSuccessfully: true }))).toMatchObject({ kind: "clear", why: "Batch Check: fully onboarded" });
  expect(chainBatchVerdict(null).kind).toBe("unread");
  expect(chainBatchVerdict({ onboardingOverallStatus: { isCompletedSuccessfully: false } }).kind).toBe("still_missing");
  expect(batchMissingOf({ onboardingSummary: { onboardingOverallStatus: { missingSteps: [{ stepName: "MetadataUpdate" }] } } })).toEqual(["MetadataUpdate"]);
});

test("Batch Check: AdvertiserEnrichmentConfig left is by design, like Enrichment (2026-12-16 21:54)", () => {
  const entry = (missing: unknown, extra: Record<string, unknown> = {}) => ({ advertiserId: "sample-store.example", onboardingOverallStatus: { missingSteps: missing, ...extra } });
  expect(chainBatchVerdict(entry(["AdvertiserEnrichmentConfig"], { status: "Partially Onboarded" })).kind).toBe("clear");
  expect(chainBatchVerdict(entry(["AdvertiserEnrichmentConfig", "MetadataUpdate"])).kind).toBe("still_missing");
});

// 2026-12-29 (ops: "Always All Advertiser configs first").
test("configs first: All Advertiser Configs leads the walk once a day; never ahead of VectorIndex, a FAILED step, or unread history", () => {
  const cf = (sent: boolean) => ({ configsFirst: { sentWithinDay: sent } });
  const p = walk(["ProductIngestion", "MilvusProductIndexCreation"], cf(false));
  expect(p.next).toMatchObject({ key: "CosmosDBOnboarding", lead: true, approval: "batch" });
  expect(p.afterLead?.key).toBe("ProductIngestion");
  expect(chainOpenSteps(walk(["ProductIngestion"], cf(false)))).toBe(2);   // one gap + the lead ⇒ a chain
  // Sent today ⇒ no lead: the walk goes on with its first gap.
  expect(walk(["ProductIngestion"], cf(true)).next?.key).toBe("ProductIngestion");
  // Not ahead of VectorIndex (own card, never chain-sent).
  expect(walk(["MilvusProductIndexCreation"], { ...cf(false), ingestion: () => ({ state: "completed", status: "Completed" }) }).next?.key).toBe("MilvusProductIndexCreation");
  // Unread history for the configs step ⇒ no lead.
  expect(walk(["ProductIngestion"], { ...cf(false), history: k => k === "CosmosDBOnboarding" ? "unknown" : "never" }).next?.key).toBe("ProductIngestion");
  // A config gap itself is not led twice.
  expect(walk(["Set Configs on CosmosDB", "ProductIngestion"], cf(false)).next).toMatchObject({ key: "CosmosDBOnboarding" });
  expect(walk(["Set Configs on CosmosDB", "ProductIngestion"], cf(false)).next?.lead).toBeUndefined();
});
