/**
 * tests/failed-step-reason.spec.ts — a FAILED step goes by its error (ops, 2026-12-16):
 * "if the onboarding error is from the merchant side it moves to Blocked on Merchant; if it is from our side we escalate."
 * Pure over a fixture: failedStepOwner → buildFixQueue → escalationCandidates → boardFrom. No portal call.
 */
import { test, expect } from "@playwright/test";
import path from "path";
import { pathToFileURL } from "url";
import { buildFixQueue, categorize, type ParsedResult } from "../tools/modules/mcp-validation";
import { failedStepOwner, classifyIngestError, merchantIngestBlocker, type PiRow } from "../tools/modules/product-index";
import { escalationCandidates, ESCALATION_OWNERS } from "../tools/modules/fix-verify";
import { failedStepTodo, FAILED_MS_SOURCE } from "../tools/modules/fix-manual-rules";

type Row = Record<string, string>;
const cosmos = (o: Record<string, unknown>) => JSON.stringify(o);
const row = (o: Partial<Row> & { AdID: string }): Row => ({
  Status: "Merchant Testing", Experience: "MCP", Platform: "Shopify", ReadinessRead: "Yes",
  CosmosMetadata: cosmos({ isEligible: "Eligible", status: "Onboarded" }), SafetyCheckStatus: "Safe",
  EnrichmentStage2Status: "NotStarted", IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True", IsJSEnabled: "True", ...o,
});
const parse = (rows: Row[]): ParsedResult => categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });
const failedPi = (adID: string, stepName: string, errorMessage: string): PiRow => ({
  adID, verdict: "failed", statusLabel: "", errorDetails: "", skippedSteps: [],
  failedSteps: [{ stepName, status: "Failed", errorMessage }],
  missingRequired: [], allSteps: [{ stepName, status: "Failed", errorMessage }], readinessEnrichmentStatus: "", discussionRead: true,
  manualTriggers: [], webhookVerdict: "registered",
} as unknown as PiRow);

const importEsm = new Function("u", "return import(u)") as (u: string) => Promise<any>;
const APP = path.join(__dirname, "..", "tools", "public", "app");
const board = async (q: unknown) => (await importEsm(pathToFileURL(path.join(APP, "board.mjs")).href)).boardFrom(q);

test("failedStepOwner reads whose the error is", () => {
  expect(failedStepOwner("WebhookRegistration", "Shopify Admin API error (401 Unauthorized): Invalid API key or access token").side).toBe("merchant");
  expect(failedStepOwner("MetadataUpdate", "Shopify refresh token has expired — the merchant must re-authenticate").side).toBe("merchant");
  expect(failedStepOwner("ProductIngestion", "Storefront for 'x.com' returned HTTP 403, reason: cf-mitigated=challenge").side).toBe("merchant");
  expect(failedStepOwner("MetadataUpdate", "Shopify StoreFront API error: 502 Bad Gateway").side).toBe("ours");
  expect(failedStepOwner("CollectionIngestion", "Too Many Requests (429) from the Shopify GraphQL API").side).toBe("ours");
  expect(failedStepOwner("MetadataUpdate", "System.OutOfMemoryException").side).toBe("ours");
  expect(failedStepOwner("MetadataUpdate", 'Shopify Admin API error (402 PaymentRequired): {"errors":"Unavailable Shop"}').side).toBe("store");
  expect(failedStepOwner("MetadataUpdate", "Token for shop sample-store.example is temporarily unavailable: Analytics token service configuration is invalid").side).toBe("store");
  expect(failedStepOwner("MetadataUpdate", "").side).toBe("review");
  expect(failedStepOwner("MetadataUpdate", "Something nobody has a rule for").side).toBe("unclassified");
});

test("failedStepTodo: merchant → move (a LIVE merchant unticked) · ours / store / review → their cards · unclassified → none", () => {
  expect(failedStepTodo("Merchant Testing", "merchant", "x", 2)).toMatchObject({ kind: "move", confirm: false });
  expect(failedStepTodo("Shipped", "merchant", "x", 1)).toMatchObject({ kind: "move", confirm: true });
  expect(failedStepTodo("Store Unavailable", "merchant", "x", null)).toEqual({ kind: "notice", card: "failed_review" });
  expect(failedStepTodo("Processing", "ours", "x", 3)).toEqual({ kind: "notice", card: "failed_ours" });
  expect(failedStepTodo("Processing", "store", "x", 3)).toEqual({ kind: "notice", card: "failed_store" });
  expect(failedStepTodo("Processing", "review", "x", 3)).toEqual({ kind: "notice", card: "failed_review" });
  expect(failedStepTodo("Processing", "unclassified", "x", 3)).toEqual({ kind: "none" });
});

const MS = "sample-store.example", OURS = "sample-store.example", STORE = "sample-store.example", REV = "sample-store.example", UNC = "sample-store.example";
const P = () => parse([row({ AdID: MS }), row({ AdID: OURS }), row({ AdID: STORE }), row({ AdID: REV }), row({ AdID: UNC })]);
const PI = [
  failedPi(MS, "WebhookRegistration", "Shopify Admin API error (401 Unauthorized): Invalid API key or access token"),
  failedPi(OURS, "MetadataUpdate", "Shopify StoreFront API error: 502 Bad Gateway"),
  failedPi(STORE, "MetadataUpdate", 'Shopify Admin API error (402 PaymentRequired): {"errors":"Unavailable Shop"}'),
  failedPi(REV, "MetadataUpdate", ""),
  failedPi(UNC, "MetadataUpdate", "Something nobody has a rule for"),
];

test("the queue routes each failed step by its error, and Today shows every one", async () => {
  const q = buildFixQueue(P(), PI);
  const sideOf = Object.fromEntries(q.walk.filter(w => w.failed).map(w => [w.adID, w.failed!.side]));
  expect(sideOf).toEqual({ [MS]: "merchant", [OURS]: "ours", [STORE]: "store", [REV]: "review", [UNC]: "unclassified" });
  // Merchant-side → a reviewed move to Blocked on Merchant, never sent from here.
  const mv = q.move.filter(m => m.source === FAILED_MS_SOURCE);
  expect(mv.map(m => [m.adID, m.target, m.confirm])).toEqual([[MS, "Blocked on Merchant", false]]);
  expect(mv[0].why).toMatch(/WebhookRegistration FAILED — 401 Invalid API key/);
  const by = (c: string) => q.notices.filter(n => n.card === c).map(n => n.adID);
  expect(by("failed_ours")).toEqual([OURS]);
  expect(q.notices.find(n => n.card === "failed_ours")!.text).toContain(`→ ${ESCALATION_OWNERS.shopify} (Shopify)`);
  expect(by("failed_store")).toEqual([STORE]);
  expect(by("failed_review")).toEqual([REV]);
  // Unclassified keeps its rule: one Metadata Update first.
  expect(q.manual.filter(m => m.action === "metadata_unclassified").map(m => m.adID)).toContain(UNC);

  const b = await board({ loaded: true, indexed: true, ...q });
  const card = (id: string) => [...b.review, ...b.person].find((c: { id: string }) => c.id === id);
  expect(card(`move:Blocked on Merchant\u0000${FAILED_MS_SOURCE}`)).toMatchObject({ count: 1, action: "Move to Blocked on Merchant" });
  expect(card("note:failed_ours")).toMatchObject({ count: 1, action: "Record escalation" });
  expect(card("note:failed_store")).toMatchObject({ count: 1 });
  expect(card("note:failed_review")).toMatchObject({ count: 1 });
  // The unclassified one: its one Metadata Update retry comes first (2026-12-17 UX review) — on that card only, never
  // also on the generic "step FAILED" stop card with an escalation button.
  expect(card("stop:failed_needs_human")).toBeUndefined();
  const retry = card("manual:metadata_unclassified");
  expect(retry.items.map((i: { adID: string }) => i.adID)).toEqual([UNC]);
  expect(retry.items[0].text).toContain("Something nobody has a rule for");
});

test("escalation candidates: only our failure, or an unclassified one, is escalated — by platform owner", () => {
  const stop = { code: "failed_needs_human", group: "Metadata Update", why: "MetadataUpdate FAILED" };
  const w = (adID: string, platform: string, side: string, group = "Metadata Update") =>
    ({ adID, platform, stop: { ...stop, group }, failed: { step: group.replace(/\s/g, ""), error: "e", side, label: "l" } });
  const c = escalationCandidates({ walk: [
    w("a", "Shopify", "merchant"), w("b", "Shopify", "store"), w("c", "Shopify", "review"),
    w("d", "Shopify", "ours"), w("e", "WooCommerce", "ours"), w("f", "Shopify", "ours", "Enrichment Pipeline"), w("g", "Shopify", "unclassified"),
  ] });
  const own = Object.fromEntries(c.map(x => [x.adID, x.owner]));
  expect(Object.keys(own).sort()).toEqual(["d", "e", "f", "g"]);
  expect(own.d).toBe(ESCALATION_OWNERS.shopify);
  expect(own.e).toBe(ESCALATION_OWNERS.woocommerce);
  expect(own.f).toBe(ESCALATION_OWNERS.enrichment);
  expect(c.find(x => x.adID === "d")!.issue).toMatch(/ours: l/);
});

// 2026-12-16, ops: "This need to be your review section instead of need a person, since that is blocker by merchant message".
const WOO_TIMEOUT = "Failed to fetch products from WooCommerce API: A connection attempt failed because the connected party did not properly respond after a period of time, or established connection failed because connected host has failed to respond. (stu3.example.com:443)";
test("a WooCommerce API that never answers is the merchant's — the same origin gate as the 5xx rule", () => {
  expect(classifyIngestError("Product Ingestion", WOO_TIMEOUT)).toMatchObject({ verdict: "Merchant", kind: "unreachable" });
  expect(classifyIngestError("Collection Ingestion", "Failed to fetch categories from WooCommerce API for 'a-com': A connection attempt failed because the connected party did not properly respond after a period of time")).toMatchObject({ verdict: "Merchant", kind: "unreachable" });
  expect(classifyIngestError("Product Ingestion", "Failed to fetch products from WooCommerce API: Error while copying content to a stream.")).toMatchObject({ verdict: "Merchant", kind: "unreachable" });
  // Not connectivity, not decided yet: stays unclassified.
  expect(classifyIngestError("Product Ingestion", "Failed to fetch products from WooCommerce API: Request failed with status code BadRequest").verdict).toBe("REVIEW");
  expect(classifyIngestError("Product Ingestion", "Failed to fetch products from WooCommerce API: Request failed with status code NotAcceptable").verdict).toBe("REVIEW");
  // No merchant origin named: a timeout is not filed merchant-side.
  expect(classifyIngestError("Product Ingestion", "Shopify GraphQL request timed out").verdict).not.toBe("Merchant");
  expect(failedStepOwner("Product Ingestion", WOO_TIMEOUT).side).toBe("merchant");
});

test("…so it is a reviewed move to Blocked on Merchant on Today, not a step for a person", async () => {
  const WOO = "stu3-example-com-wp";
  const P2 = parse([row({ AdID: WOO, Platform: "WooCommerce" })]);
  const pi2 = [failedPi(WOO, "ProductIngestion", WOO_TIMEOUT)];
  expect(merchantIngestBlocker(pi2[0])?.kind).toBe("unreachable");
  const q = buildFixQueue(P2, pi2);
  expect(q.walk.find(w => w.adID === WOO)?.stop?.code).toBe("merchant_side");
  expect(q.move.filter(m => m.adID === WOO).map(m => [m.target, m.source])).toEqual([["Blocked on Merchant", "Merchant-Side"]]);
  const b = await board({ loaded: true, indexed: true, ...q });
  expect(b.review.find((c: { id: string }) => c.id === "move:Blocked on Merchant\u0000Merchant-Side")).toMatchObject({ count: 1 });
  expect(b.person.some((c: { id: string; items?: { adID: string }[] }) => c.id === "stop:failed_needs_human" && c.items!.some(i => i.adID === WOO))).toBe(false);
});

test("Metadata Status Update is the walk's Metadata Update: a retrigger card first, a person only if it is still there", async () => {
  const { nextWalkStep } = await import("../tools/modules/retrigger-plan");
  const base = { read: true, state: "Processing", webhookMissingTopics: 0, milvusFiredToday: 0 };
  const gaps = [{ step: "Metadata Status Update", stepKey: "Metadata Status Update", kind: "missing" as const }];
  const first = nextWalkStep({ ...base, gaps, history: () => "never" });
  expect(first.outside).toEqual([]);
  expect(first.next?.key).toBe("MetadataUpdate");
  expect(first.stop).toBeUndefined();
  // Fired before and still listed (ops, 2026-12-16: not once-only): sent again once its result is in; inside the wait, not yet.
  const again = nextWalkStep({ ...base, gaps, history: () => "triggered" });
  expect(again.next?.key).toBe("MetadataUpdate");
  const soon = nextWalkStep({ ...base, gaps, history: () => "recent" });
  expect(soon.next).toBeUndefined();
  expect(soon.stop?.code).toBe("awaiting_result");
});

test("a Bug Fixing FIX CONFIG on Enrichment alone, already retriggered, goes to the Enrichment team", () => {
  const BF = "sample-store.example", FRESH = "sample-store.example";
  const pi = (adID: string, triggers: { step: string; at: string }[]): PiRow => ({
    adID, verdict: "pass", onboardingFully: true, statusLabel: "Fully Onboarded", errorDetails: "", skippedSteps: [], failedSteps: [],
    missingRequired: [], allSteps: [], readinessEnrichmentStatus: "NotStarted", discussionRead: true, webhookVerdict: "registered",
    testStatus: "fail", testFinishedAt: "2026-12-08T00:51:00Z", manualTriggers: triggers.map(t => ({ ...t, user: "ops" })),
  } as unknown as PiRow);
  const bf = (AdID: string) => row({ AdID, Status: "Bug Fixing", CosmosMetadata: cosmos({ isEligible: "Eligible", status: "Onboarded", clarityProjectId: "c1" }) });
  const q = buildFixQueue(parse([bf(BF), bf(FRESH)]),
    [pi(BF, [{ step: "Enrichment", at: "2026-12-07T16:45:11Z" }]), pi(FRESH, [])]);
  const cards = (ad: string) => [...q.notices.filter(n => n.adID === ad).map(n => n.card), ...q.retest.filter(r => r.adID === ad).map(r => r.action)];
  expect(cards(BF)).toEqual(["enrich_escalate"]);
  expect(q.notices.find(n => n.adID === BF)!.text).toMatch(/Enrichment \S+ after an Enrichment retrigger on 2026-12-07/);
  expect(q.afterRetry.some(a => a.adID === BF && a.step === "Enrichment")).toBe(true);
  // Never retriggered: stays FIX CONFIG.
  expect(cards(FRESH).some(c => /^FIX CONFIG/.test(c))).toBe(true);
});

test("the run's own status change names its verdict — never 'unreadable'", async () => {
  const { parseTestResult } = await import("../tools/modules/product-index");
  const sc = { user: "tests_finished_notification_processor", text: 'Status changed from "Processing" to "Bug Fixing" (tests_finished_fail)', timestamp: "2026-12-08T00:52:00Z" };
  const fin = { user: "tests_finished_notification_processor", text: "Tests finished: fail (session: 1a2b3c4d-0000)", timestamp: "2026-12-08T00:51:00Z" };
  const onlySc = parseTestResult([sc]);
  expect(onlySc).toMatchObject({ status: "fail", finishedAt: sc.timestamp });
  expect(onlySc.unparsed).toBeUndefined();
  const both = parseTestResult([sc, fin]);
  expect(both).toMatchObject({ status: "fail", session: "1a2b3c4d-0000" });
  expect(both.unparsed).toBeUndefined();
  // A newer status change with the other verdict is a newer run: it wins over the older comment.
  const pass = { ...sc, text: 'Status changed from "Bug Fixing" to "Merchant Testing" (tests_finished_pass)', timestamp: "2026-12-09T00:00:00Z" };
  expect(parseTestResult([pass, fin]).status).toBe("pass");
  // Text with no verdict at all is still unreadable.
  expect(parseTestResult([{ ...fin, text: "Tests finished: error" }]).unparsed).toBe("Tests finished: error");
});

test("Merchants filters: a walk gap on a Fully Onboarded merchant is 'Missing a step'; an unread step table is UNKNOWN", async () => {
  const { merchantList } = await import("../tools/modules/mcp-validation");
  const GAP = "sample-store.example", UNREAD = "sample-store.example", OK1 = "sample-store.example", OK2 = "sample-store.example";
  const pi = (adID: string, missingRequired: string[] | undefined): PiRow => ({
    adID, verdict: "pass", onboardingFully: true, statusLabel: "Fully Onboarded", errorDetails: "", skippedSteps: [], failedSteps: [],
    missingRequired, allSteps: [], readinessEnrichmentStatus: "Completed", discussionRead: true, webhookVerdict: "registered", manualTriggers: [],
  } as unknown as PiRow);
  const r = parse([row({ AdID: GAP }), row({ AdID: UNREAD }), row({ AdID: OK1 }), row({ AdID: OK2 })]);
  const rows = merchantList(r, [pi(GAP, ["Metadata Status Update"]), pi(UNREAD, undefined), pi(OK1, []), pi(OK2, [])]);
  const kind = (ad: string) => rows.find(x => x.adID === ad)?.kind;
  expect(kind(GAP)).toBe("warn");
  expect(rows.find(x => x.adID === GAP)!.sentence).toMatch(/Metadata Update/);   // one display name per step (stepDisplayName, UX Phase D)
  expect(kind(UNREAD)).toBe("unk");
  expect(kind(OK1)).toBe("ok");
  // Every chip on the page names a kind the server can send.
  const app = require("fs").readFileSync(path.join(APP, "app.js"), "utf8") as string;
  const chips = [...(/const FILTERS = (\[.*\]);/.exec(app)![1]).matchAll(/"(bad|warn|unk|neutral|ok)"/g)].map(m => m[1]);
  expect(chips.sort()).toEqual(["bad", "neutral", "ok", "unk", "warn"]);
});

test("escalations: grouped by the owner each goes to, and a pick is one of the known owners only", async () => {
  const { withOwner, escalationOwnerChoices } = await import("../tools/modules/fix-verify");
  const mod = await importEsm(pathToFileURL(path.join(APP, "board.mjs")).href);
  const c = (key: string, owner: string, team: string) => ({ key, adID: key, platform: "Shopify", kind: "no_clarity", step: "", issue: "x", evidence: "", owner, team });
  const rows = [c("a", ESCALATION_OWNERS.analytics, "Analytics"), c("b", ESCALATION_OWNERS.enrichment, "Enrichment"), c("u", "UNKNOWN", "assign by hand")];
  const owners = escalationOwnerChoices();
  const g0 = mod.escalationGroups(rows, {}, owners);
  expect(g0.map((g: any) => g.owner)).toEqual([...new Set([ESCALATION_OWNERS.analytics, ESCALATION_OWNERS.enrichment])].sort().concat("UNKNOWN"));
  // Picking WooCommerce for the UNKNOWN one moves it into that owner's group.
  const g1 = mod.escalationGroups(rows, { u: "woocommerce" }, owners);
  expect(g1.find((g: any) => g.owner === ESCALATION_OWNERS.woocommerce).rows.map((r: any) => r.key)).toEqual(["u"]);
  expect(g1.some((g: any) => g.owner === "UNKNOWN")).toBe(false);
  // The server takes a role, never free text.
  expect(withOwner(rows[0] as any, "enrichment")).toMatchObject({ owner: ESCALATION_OWNERS.enrichment, team: "Enrichment" });
  expect(withOwner(rows[0] as any, undefined)).toBe(rows[0]);
  expect(withOwner(rows[0] as any, "Someone Else")).toBeUndefined();
});

// ── Triggered before and FAILED now (ops, 2026-12-16): Needs your review, no retry, no move ─────────
test("a step triggered before (ledger or Discussion) that FAILED since goes to Needs your review — not moved, not retried", async () => {
  const T_MS = "sample-store.example", T_OURS = "sample-store.example", FRESH_MS = "sample-store.example";
  const withTrigger = (p: PiRow, step: string): PiRow => ({ ...p, manualTriggers: [{ step, at: "2026-12-01T00:00:00Z", user: "ops" }] } as unknown as PiRow);
  const q = buildFixQueue(parse([row({ AdID: T_MS }), row({ AdID: T_OURS }), row({ AdID: FRESH_MS })]), [
    withTrigger(failedPi(T_MS, "WebhookRegistration", "Shopify Admin API error (401 Unauthorized): Invalid API key or access token"), "WebhookRegistration"),
    withTrigger(failedPi(T_OURS, "MetadataUpdate", "Shopify StoreFront API error: 502 Bad Gateway"), "MetadataUpdate"),
    failedPi(FRESH_MS, "WebhookRegistration", "Shopify Admin API error (401 Unauthorized): Invalid API key or access token"),
  ]);
  const by = (c: string) => q.notices.filter(n => n.card === c).map(n => n.adID).sort();
  expect(by("retriggered_failed")).toEqual([T_OURS, T_MS].sort());
  expect(q.notices.find(n => n.adID === T_MS && n.card === "retriggered_failed")!.text).toMatch(/triggered before \(last 2026-12-01\)/);
  // NEG: the triggered ones get no move and no other card; the never-triggered one keeps its move.
  expect(q.move.filter(m => m.source === FAILED_MS_SOURCE).map(m => m.adID)).toEqual([FRESH_MS]);
  expect(by("failed_ours")).toEqual([]);
  const b = await board({ loaded: true, indexed: true, ...q });
  expect(b.review.find((c: { id: string }) => c.id === "note:retriggered_failed")).toMatchObject({ count: 2 });
});

// 2026-12-23 (live): 4 shard merchants were listed twice — "failed" and "No portal key" for the same step.
test("escalation candidates: a failed step with no portal key is ONE line; another no-key step still has its own", () => {
  const c = escalationCandidates({ walk: [{ adID: "s", platform: "Shopify",
    stop: { code: "failed_needs_human", group: "Shard Index Creation", why: "FAILED" },
    failed: { step: "Shard Index Creation", error: "Failed to determine indexer state", side: "ours", label: "index shard state unreadable" },
    outside: ["Shard Index Creation", "Enable Script Injection"] } as any] });
  expect(c.map(x => `${x.kind}:${x.step}`).sort()).toEqual(["no_key:Enable Script Injection", "step_failed:Shard Index Creation"]);
});
