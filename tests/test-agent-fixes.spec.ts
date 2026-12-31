/**
 * tests/test-agent-fixes.spec.ts — the 2026-12-17 live test report (Today vs the export), one test per fix:
 *   1. A FAILED step whose error is the merchant's (refresh token revoked / 401 key) on ANY step stops the walk — no
 *      retrigger of an earlier missing step, no chain — and the failed-step lane offers the move to Blocked on Merchant.
 *   2. A card bigger than one send (the 30-day refresh held 139; the server refuses > 50 and sent nothing) sends the
 *      first 50 and says so.
 *   3. The 30-day refresh never takes a merchant with JS off (its test never really ran — the Script email is its action).
 *   4. A merchant on the refresh card is not also on "re-run by hand" / Bug Fixing FIX TEST; the "other escalations" card
 *      never repeats a merchant another escalation card holds.
 *   5. A FAILED step outside the walk order (an Enrichment-family step, any state) reaches the failed-step lane — Failed
 *      is never by design (§4).
 *   6. A send that sent nothing reads "Already done" (clean) or "Not sent" (red) — never "Finished — 0 sent".
 *   7. The walk card's send covers exactly the merchants the card shows.
 */
import { test, expect } from "@playwright/test";
import path from "path";
import { pathToFileURL } from "url";
import { buildFixQueue, categorize, walkPlanFor, type ParsedResult } from "../tools/modules/mcp-validation";
import { FAILED_MS_SOURCE } from "../tools/modules/fix-manual-rules";
import { retriggerHistory } from "../tools/modules/retrigger-guard";
import type { PiRow } from "../tools/modules/product-index";

type Row = Record<string, string>;
const row = (o: Partial<Row> & { AdID: string }): Row => ({
  Status: "Merchant Testing", Experience: "MCP", Platform: "Shopify", ReadinessRead: "Yes",
  CosmosMetadata: JSON.stringify({ isEligible: "Eligible", status: "Onboarded", clarityProjectId: "p1" }), SafetyCheckStatus: "Safe",
  EnrichmentStage2Status: "Completed", IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True", IsJSEnabled: "True", ...o,
});
const parse = (rows: Row[]): ParsedResult => categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });
const step = (stepName: string, status: string, errorMessage = "") => ({ stepName, status, errorMessage });
const importEsm = new Function("u", "return import(u)") as (u: string) => Promise<any>;
const APP = path.join(__dirname, "..", "tools", "public", "app");
const board = async () => importEsm(pathToFileURL(path.join(APP, "board.mjs")).href);
const writes = async () => importEsm(pathToFileURL(path.join(APP, "writes.mjs")).href);
const DAY = 86_400_000, iso = (ms: number) => new Date(ms).toISOString();

const REVOKED = "Refresh token expired or revoked for shop sample-store.example. Merchant must re-authenticate.";

test("1. a merchant-side FAILED step anywhere stops the walk: no Client Config retrigger, no chain — the Blocked on Merchant move", () => {
  const A = "sample-store.example";
  const r = { adID: A, verdict: "failed", statusLabel: "Partial", errorDetails: "", skippedSteps: [], readinessEnrichmentStatus: "Completed",
    discussionRead: true, manualTriggers: [], webhookVerdict: "registered",
    missingRequired: ["Client Configuration"],
    failedSteps: [step("WebhookRegistration", "Failed", REVOKED), step("MetadataUpdate", "Failed", REVOKED)],
    allSteps: [step("WebhookRegistration", "Failed", REVOKED), step("MetadataUpdate", "Failed", REVOKED)] } as unknown as PiRow;
  const plan = walkPlanFor(r, "Merchant Testing", new Set(), retriggerHistory(), 0);
  expect(plan.next).toBeUndefined();
  expect(plan.stop?.code).toBe("failed_needs_human");
  expect(plan.ordered[0].step).toBe("WebhookRegistration");
  const q = buildFixQueue(parse([row({ AdID: A })]), [r], new Date());
  expect(q.walk.find(w => w.adID === A)?.next).toBeUndefined();
  expect(q.walk.find(w => w.adID === A)?.chainSteps).toBeUndefined();
  expect(q.move.filter(m => m.adID === A).map(m => [m.target, m.source])).toEqual([["Blocked on Merchant", FAILED_MS_SOURCE]]);
});

test("2. a card bigger than one send: the first 50, said in words — the server refuses more and sent NOTHING", async () => {
  const { planFor } = await writes();
  const manual = Array.from({ length: 139 }, (_, i) => ({ adID: `m${i}`, platform: "Shopify", state: "Shipped", band: "P1", action: "refresh_chain", key: "ProductIngestion", why: "x" }));
  const p = planFor("manual:refresh_chain", { loaded: true, manual }, { batchMax: 50 });
  expect(p.ids).toHaveLength(50);
  expect(p.total).toBe(139);
  expect(p.will).toMatch(/^The first 50 of the 139 on this card — the hub sends at most 50 per send; send again for the rest\./);
  const small = planFor("manual:refresh_chain", { loaded: true, manual: manual.slice(0, 7) }, { batchMax: 50 });
  expect(small.ids).toHaveLength(7);
  expect(small.total).toBeUndefined();
});

test("3 + 4. the 30-day refresh skips JS off; its merchants leave 're-run by hand' and Bug Fixing FIX TEST", async () => {
  const now = Date.now();
  const pi = (adID: string): PiRow => ({ adID, verdict: "pass", onboardingFully: true, statusLabel: "Fully Onboarded", errorDetails: "",
    skippedSteps: [], failedSteps: [], missingRequired: [], allSteps: [], readinessEnrichmentStatus: "Completed", enrichmentStage2Status: "Completed",
    discussionRead: true, webhookVerdict: "registered", testStatus: "fail", testFinishedAt: iso(now - DAY),
    manualTriggers: [{ at: iso(now - 3 * DAY), step: "MetadataUpdate", text: "MetadataUpdate triggered manually" }] } as unknown as PiRow);
  const P = parse([row({ AdID: "sample-store.example", Status: "Shipped" }), row({ AdID: "sample-store.example", Status: "Shipped", IsJSEnabled: "false" })]);
  const q = buildFixQueue(P, [pi("sample-store.example"), pi("sample-store.example")], new Date(now));
  const refresh = q.manual.filter(m => m.action === "refresh_chain").map(m => m.adID);
  expect(refresh).toContain("sample-store.example");
  expect(refresh).not.toContain("sample-store.example");
  const { boardFrom } = await board();
  const b = boardFrom({ loaded: true, indexed: true, ...q });
  const seen = new Map<string, string[]>();
  for (const c of [...b.review, ...b.person]) for (const i of c.items ?? []) seen.set(i.adID, [...(seen.get(i.adID) ?? []), c.id]);
  expect(seen.get("sample-store.example")).toEqual(["manual:refresh_chain"]);
});

test("4b. 'other escalations' never repeats a merchant an escalation card already holds", async () => {
  const { otherEscalationCard } = await board();
  const esc = { candidates: [{ adID: "e1", kind: "enrich", owner: "Rayhan Shikder", issue: "Enrichment still stale" }, { adID: "z9", kind: "no_key", owner: "Nada Kamel", issue: "no key" }], recorded: [] };
  const q = { walk: [], notices: [{ adID: "e1", card: "enrich_escalate", text: "still not Live" }] };
  const c = otherEscalationCard(esc, q);
  expect((c?.items ?? []).map((i: { adID: string }) => i.adID)).not.toContain("e1");
});

test("5. a FAILED Enrichment-family step outside the order, below Live, reaches the failed-step lane (ours) — the index-trigger error runs the re-index chain first (2026-12-29)", () => {
  const A = "sample-store.example";
  const err = "VectorIndex request failed. Status code: BadRequest, Response: Failed to validate storage resources";
  const r = { adID: A, verdict: "failed", statusLabel: "Partial", errorDetails: "", skippedSteps: [], readinessEnrichmentStatus: "Completed",
    discussionRead: true, manualTriggers: [], webhookVerdict: "registered", missingRequired: [],
    failedSteps: [step("TriggerIndexerFromEnrichment", "Failed", err)], allSteps: [step("TriggerIndexerFromEnrichment", "Failed", err)] } as unknown as PiRow;
  const q = buildFixQueue(parse([row({ AdID: A })]), [r], new Date());
  const w = q.walk.find(x => x.adID === A);
  expect(w?.stop?.code).toBe("failed_needs_human");
  expect(w?.failed?.side).toBe("ours");
  // 2026-12-29 (ops, this very merchant): an index-trigger error runs the re-index chain before its owner is asked.
  expect(q.notices.filter(n => n.adID === A).map(n => n.card)).toEqual([]);
  expect(q.manual.filter(m => m.adID === A && m.action !== "matrix_client_config").map(m => [m.action, m.key])).toEqual([["refresh_chain", "ProductIngestion"]]);
});

test("6. a send that sent nothing: 'Already done' (clean, closes) or 'Not sent — N refused' (red) — never 'Finished — 0 sent'", async () => {
  const { sendProgress, finishOf } = await board();
  const at = iso(Date.now() - 5000);
  const run = (rows: unknown[]) => ({ run: { jobId: "j", running: false, verifying: false, verifyAt: "", note: "", rows }, runs: [] });
  const done = sendProgress({ kind: "walk", at, jobId: "j" }, run([{ adID: "a", key: "MetadataUpdate", outcome: "refused",
    why: "stopped_now: Re-read: the walk stops now — done: Nothing in the retrigger order is missing or failed" }]));
  expect(done.headline).toMatch(/^Already done — nothing to send/);
  expect(finishOf(done, "walk")).toBe("clean");
  const refused = sendProgress({ kind: "walk", at, jobId: "j" }, run([{ adID: "a", key: "ProductIngestion", outcome: "refused", why: "out_of_priority: P5 is not in the ticked scope" },
    { adID: "b", key: "ProductIngestion", outcome: "refused", why: "stopped_now: Re-read: the walk stops now — done: x" }]));
  expect(refused).toMatchObject({ tone: "bad", headline: "Not sent — 2 refused, nothing went out (each reason below)" });
  expect(finishOf(refused, "walk")).toBe("attention");
});

test("7. the walk card's send covers exactly the merchants the card shows (chain and store merchants excluded)", async () => {
  const { boardFrom } = await board(); const { planFor } = await writes();
  const nx = (key: string) => ({ key, action: "retrigger_step", group: key, tier: "safe", kind: "missing", approval: "batch", why: "" });
  const q = { loaded: true, indexed: true, walk: [
    { adID: "w1", platform: "Shopify", state: "Shipped", band: "P1", next: nx("MetadataUpdate") },
    { adID: "chain1", platform: "Shopify", state: "Shipped", band: "P1", next: nx("CollectionIngestion"), chainSteps: ["CollectionIngestion", "MetadataUpdate"] },
    { adID: "store1", platform: "Shopify", state: "Shipped", band: "P1", next: { ...nx("WebhookRegistration"), action: "register_webhooks" }, storeCheck: { adID: "store1", verdict: "ACCESSIBLE", reason: "", probedAt: "" } },
  ] };
  const card = boardFrom(q).review.find((c: { id: string }) => c.id === "walk");
  expect(planFor("walk", q).ids).toEqual(card.items.map((i: { adID: string }) => i.adID));
  expect(planFor("walk", q).ids).toEqual(["w1"]);
});
