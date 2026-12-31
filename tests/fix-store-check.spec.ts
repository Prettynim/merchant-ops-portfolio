/**
 * tests/fix-store-check.spec.ts — 2026-12-15 (ops, Pending flow): three stops become review items.
 *   1. 12+ webhook topics missing: check the store (read only), then register — after a review, with the
 *      store opened AGAIN right before each send. A store check never moves a merchant.
 *   2. The onboarding payload is missing: "All Advertiser Configs (CosmosDBOnboarding)" first — only when
 *      the portal ANSWERED "no payload"; any other unread stays UNKNOWN.
 *   3. Pending + Readiness all green + "Advertiser eligibility check: InProgress" → Waitlisted;
 *      "Product Index: Skipped" is moved too, on its own flagged card.
 */
import { test, expect } from "@playwright/test";
import * as path from "path";
import { pathToFileURL } from "url";
import {
  storeCheckTargets, storeRecheckGate, payloadAnswer, payloadAnswerOfIndex, payloadAnswerOfRow, configsGate,
  CONFIGS_KEY, STORE_SUSPECT_STOP, NO_STATUS_TEXT,
} from "../tools/modules/fix-store-check";
import {
  waitlistDecision, readinessGreen, eligibilityInProgress, productIndexSkipped, waitlistReason, isWaitlistFrom,
  WAITLIST_SOURCE, WAITLIST_SOURCE_PI_SKIPPED,
} from "../tools/modules/fix-waitlist";
import { fireWalk, verifyConfigsFire, RETRIGGER_STEP_API, WEBHOOKS_API, type FireDeps } from "../tools/modules/fix-walk";
import { nextWalkStep } from "../tools/modules/retrigger-plan";
import { stepCandidates } from "../tools/modules/retrigger-guard";
import { buildFixQueue, categorize, setStoreChecks, type ParsedResult } from "../tools/modules/mcp-validation";
import type { StorefrontProbe } from "../tools/modules/accessibility";
import type { PiRow } from "../tools/modules/product-index";

const probe = (adID: string, verdict: "ACCESSIBLE" | "INACCESSIBLE" | "REVIEW", reason = verdict) =>
  ({ adID, url: `https://example.invalid`, verdict, reason, evidence: "", observed: "", screenshot: "", finalUrl: "", probedAt: "2026-12-15T19:00:00Z" }) as unknown as StorefrontProbe;

// ── 1. store check ──

test("store check targets: only rows the ≥12 stop holds; anything else is named, never probed", () => {
  const walk = [{ adID: "sample-store.example", stop: { code: STORE_SUSPECT_STOP } }, { adID: "sample-store.example", stop: { code: "unread" } }, { adID: "sample-store.example", stop: null }];
  const r = storeCheckTargets(walk, ["A.myshopify.com", "sample-store.example", "sample-store.example", "sample-store.example"]);
  expect(r.targets).toEqual([{ adID: "sample-store.example", url: "https://example.invalid" }]);
  expect(r.notIn).toEqual(["sample-store.example", "sample-store.example"]);
});

test("re-check right before the send: only ACCESSIBLE registers; DOWN, unclear and unread never send", () => {
  expect(storeRecheckGate(probe("a", "ACCESSIBLE")).allow).toBe(true);
  expect(storeRecheckGate(probe("a", "INACCESSIBLE"))).toMatchObject({ allow: false, code: "store_down_now" });
  expect(storeRecheckGate(probe("a", "REVIEW"))).toMatchObject({ allow: false, code: "store_unclear_now" });
  expect(storeRecheckGate(null)).toMatchObject({ allow: false, code: "store_unread" });
});

// ── 2. the payload is missing ──

test("payload answer: only 404 or an answered empty/absent step table is 'absent'; every other unread is UNKNOWN", () => {
  expect(payloadAnswer(404, null).kind).toBe("absent");
  expect(payloadAnswer(200, { onboardingSummary: {} }).kind).toBe("absent");
  expect(payloadAnswer(200, { onboardingSummary: { steps: {} }, onboardingStepsStatus: { steps: {} } })).toMatchObject({ kind: "absent" });
  expect((payloadAnswer(200, { onboardingSummary: { steps: {} } }) as { why: string }).why).toContain(NO_STATUS_TEXT);
  expect(payloadAnswer(200, { onboardingSummary: { steps: { cosmosDBOnboarding: { success: true } } } }).kind).toBe("readable");
  for (const [s, j] of [[0, null], [500, null], [401, null], [403, null], [429, null], [200, null], [200, "<html>"], [200, { error: "boom" }]] as [number, unknown][])
    expect(payloadAnswer(s, j).kind, `${s} ${JSON.stringify(j)}`).toBe("unread");
});

test("payload answer read back from the index run: only its two 'answered absent' wordings count", () => {
  expect(payloadAnswerOfIndex("onboarding-summary HTTP 404 — not found").kind).toBe("absent");
  expect(payloadAnswerOfIndex("No onboardingSummary.steps in payload — Product Index state cannot be determined").kind).toBe("absent");
  expect(payloadAnswerOfIndex("onboarding-summary HTTP 500").kind).toBe("unread");
  expect(payloadAnswerOfIndex("onboarding-summary non-JSON / unreadable payload").kind).toBe("unread");
  expect(payloadAnswerOfIndex("onboarding-summary fetch failed: timeout").kind).toBe("unread");
  expect(payloadAnswerOfIndex("").kind).toBe("unread");
  expect(payloadAnswerOfRow({ verdict: "pass" }).kind).toBe("readable");
  expect(payloadAnswerOfRow({ verdict: "unknown", errorDetails: "onboarding-summary HTTP 404" }).kind).toBe("absent");
});

test("configs gate: readable ⇒ plan_changed; unread ⇒ unread; scope, unknown history and a send still in flight refuse", () => {
  const absent = { kind: "absent" as const, why: "404" };
  const p1 = { ok: true, label: "P1" };
  expect(configsGate(absent, p1, "never").allow).toBe(true);
  expect(configsGate({ kind: "readable" }, p1, "never")).toMatchObject({ code: "plan_changed" });
  expect(configsGate({ kind: "unread", why: "x" }, p1, "never")).toMatchObject({ code: "unread" });
  expect(configsGate(absent, { ok: false, label: "P5" }, "never")).toMatchObject({ code: "out_of_priority" });
  expect(configsGate(absent, p1, "unknown")).toMatchObject({ code: "history_unknown" });
  // Not once-only (ops, 2026-12-16): sent earlier and still absent goes again; sent in the last 24h waits.
  expect(configsGate(absent, p1, "recent")).toMatchObject({ allow: false, code: "awaiting_result" });
  expect(configsGate(absent, p1, "triggered").allow).toBe(true);
});

test("verify after All Advertiser Configs: still unread ⇒ still_missing; readable ⇒ cleared with the next step named", () => {
  const unread = nextWalkStep({ read: false, gaps: [], state: "Pending Analysis", history: () => "never", milvusFiredToday: 0 });
  expect(verifyConfigsFire(unread).verdict).toBe("still_missing");
  const readable = nextWalkStep({ read: true, gaps: stepCandidates(["ProductIngestion"], []), state: "Shipped", webhookMissingTopics: 0, history: () => "never", milvusFiredToday: 0 });
  expect(verifyConfigsFire(readable)).toMatchObject({ verdict: "cleared" });
  expect(verifyConfigsFire(null).verdict).toBe("unknown");
});

// ── fireWalk with a fake portal ──

function deps(o: Partial<FireDeps> = {}) {
  const posts: { url: string; body: any }[] = [], recorded: string[] = [];
  const rows = new Map<string, PiRow>([["sample-store.example", { adID: "sample-store.example", verdict: "unknown", manualTriggers: [] } as unknown as PiRow]]);
  const d: FireDeps = {
    readSummary: async () => null,
    post: async (url, body) => { posts.push({ url, body }); return { ok: true, status: 200, json: {} }; },
    rowFor: ad => rows.get(ad),
    planFor: () => nextWalkStep({ read: true, gaps: [], state: "Shipped", webhookMissingTopics: 14, storefrontUp: "2026-12-15", history: () => "never", milvusFiredToday: 0 }),
    inPriority: () => ({ ok: true, label: "P5" }),
    guardFor: () => null, milvusFiredToday: () => 0,
    record: (ad, a) => recorded.push(`${ad}|${a}`), log: () => {}, sleep: async () => {},
    readSummaryAnswer: async () => ({ status: 404, json: null }),
    configsHistory: () => "never",
    ...o,
  };
  return { d, posts, recorded };
}
const cfg = [{ adID: "sample-store.example", key: CONFIGS_KEY, action: "bootstrap_configs" as const }];

test("fire All Advertiser Configs: never sent from the hub — refused as by_hand, nothing posted, nothing ledgered (ops, 2026-12-16 19:28)", async () => {
  const cases: [string, Partial<FireDeps>][] = [
    ["fresh absent", {}],
    ["sent before", { configsHistory: () => "triggered" }],
    ["readable", { readSummaryAnswer: async () => ({ status: 200, json: { onboardingSummary: { steps: { a: {} } } } }) }],
    ["no re-read", { readSummaryAnswer: undefined }],
  ];
  for (const [name, o] of cases) {
    const { d, posts, recorded } = deps(o);
    const out = await fireWalk(cfg, new Set(), d);
    expect(out[0].outcome, name).toBe("refused");
    expect(out[0].why, name).toMatch(/^by_hand: .*Advertiser Onboarding page/);
    expect(posts, name).toEqual([]);
    expect(recorded, name).toEqual([]);
  }
  const { d, posts } = deps();
  expect((await fireWalk([{ ...cfg[0], key: "ProductIngestion" }], new Set(), d))[0].outcome).toBe("refused");
  expect(posts).toEqual([]);
});

test("register with 12+ topics: the store is opened again right before the send — UP sends, DOWN / unread do not", async () => {
  const wh = [{ adID: "sample-store.example", key: "WebhookRegistration", action: "register_webhooks" as const }];
  const up = deps({ storeRecheck: async () => storeRecheckGate(probe("sample-store.example", "ACCESSIBLE")) });
  const o1 = await fireWalk(wh, new Set(), up.d);
  expect(o1[0].outcome).toBe("sent");
  expect(o1[0].why).toMatch(/re-opened just now: UP/);
  expect(up.posts.map(p => p.url)).toEqual([WEBHOOKS_API]);
  for (const sr of [async () => storeRecheckGate(probe("sample-store.example", "INACCESSIBLE")), async () => storeRecheckGate(null), async () => { throw new Error("x"); }]) {
    const x = deps({ storeRecheck: sr as FireDeps["storeRecheck"] });
    const o = await fireWalk(wh, new Set(), x.d);
    expect(["refused", "unread"]).toContain(o[0].outcome);
    expect(x.posts).toEqual([]);
  }
});

// ── 3. Pending → Waitlisted ──

const elig = (status = "InProgress") => ({ stepName: "Advertiser eligibility check", status, errorMessage: "" });
const green = { read: true, safety: "Safe", enrichment: "Completed", brandVoice: "True", clientConfig: "True", webhookVerdict: "registered" };

test("waitlist rule: Pending + all green + eligibility InProgress ⇒ Waitlisted; Product Index Skipped is moved and flagged", () => {
  expect(isWaitlistFrom("Pending Analysis") && isWaitlistFrom("pending")).toBe(true);
  expect(eligibilityInProgress({ failedSteps: [{ stepName: "Advertiser eligibility check", status: "Failed", errorMessage: "Advertiser eligibility check: InProgress" }] })).toBe(true);
  expect(eligibilityInProgress({ allSteps: [elig("NotEligible")] })).toBe(false);
  const d = waitlistDecision("Pending Analysis", { verdict: "pass", allSteps: [elig()], missingRequired: [] }, green);
  expect(d).toMatchObject({ move: true, source: WAITLIST_SOURCE });
  const s = waitlistDecision("Pending Analysis", { verdict: "pass", allSteps: [elig(), { stepName: "ProductIndex", status: "Skipped" }], missingRequired: [] }, green);
  expect(s).toMatchObject({ move: true, source: WAITLIST_SOURCE_PI_SKIPPED });
  expect(s.why).toMatch(/Product Index: Skipped — moved now/);
  expect(waitlistReason(WAITLIST_SOURCE_PI_SKIPPED, "2026-12-15")).toMatch(/Product Index Skipped, to handle later/);
  expect(productIndexSkipped({ allSteps: [{ stepName: "MilvusProductIndexCreation", status: "Skipped" }] })).toBe(false);
});

test("NEG waitlist rule: not Pending, unread, eligibility not InProgress, or any Readiness not green ⇒ no move", () => {
  const r = { verdict: "pass", allSteps: [elig()], missingRequired: [] };
  expect(waitlistDecision("Shipped", r, green).move).toBe(false);
  expect(waitlistDecision("Waitlisted", r, green).move).toBe(false);
  expect(waitlistDecision("Pending Analysis", undefined, green).move).toBe(false);
  expect(waitlistDecision("Pending Analysis", { ...r, verdict: "unknown" }, green).move).toBe(false);
  expect(waitlistDecision("Pending Analysis", { verdict: "pass", allSteps: [elig("Success")] }, green).move).toBe(false);
  for (const k of ["safety", "enrichment", "brandVoice", "clientConfig", "webhookVerdict"] as const) {
    expect(waitlistDecision("Pending Analysis", r, { ...green, [k]: "" }).move, k).toBe(false);
    expect(waitlistDecision("Pending Analysis", r, { ...green, [k]: undefined }).move, k).toBe(false);
  }
  expect(readinessGreen({ ...green, read: false })).toMatchObject({ green: false });
  expect(readinessGreen({ ...green, enrichment: "NotStarted" }).why).toMatch(/Enrichment NotStarted/);
});

// ── buildFixQueue: the queue the cards read ──

type Row = Record<string, string>;
const row = (o: Partial<Row> & { AdID: string }): Row => ({
  Status: "Pending Analysis", Experience: "MCP", Platform: "Shopify", ReadinessRead: "Yes",
  CosmosMetadata: JSON.stringify({ isEligible: "Eligible", status: "Onboarded" }), SafetyCheckStatus: "Safe",
  EnrichmentStage2Status: "Completed", IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True", IsJSEnabled: "True", ...o,
});
const parse = (rows: Row[]): ParsedResult => categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });
const pi = (adID: string, o: Partial<PiRow> = {}): PiRow => ({
  adID, verdict: "pass", statusLabel: "", errorDetails: "", failedSteps: [], skippedSteps: [],
  missingRequired: [], allSteps: [], readinessEnrichmentStatus: "Completed", discussionRead: true,
  manualTriggers: [], webhookVerdict: "registered", ...o,
} as unknown as PiRow);

// Pending is the exception since 2026-12-16 (a reinstall drops every topic) — tests/pending-rules.spec.ts.
test("queue: a Processing 12+ row is held for a store check; UP unlocks the register, and nothing is ever moved by it", () => {
  const P = parse([row({ AdID: "sample-store.example", Status: "Processing" }), row({ AdID: "sample-store.example", Status: "Processing" })]);
  const wh = { webhookVerdict: "missing", webhookDetail: "14 missing: orders/create, products/update" } as Partial<PiRow>;
  const PI = [pi("sample-store.example", wh), pi("sample-store.example", wh)];
  const before = buildFixQueue(P, PI);
  expect(before.walk.find(w => w.adID === "sample-store.example")!.stop?.code).toBe(STORE_SUSPECT_STOP);
  setStoreChecks(P, new Map([["sample-store.example", probe("sample-store.example", "ACCESSIBLE")], ["sample-store.example", probe("sample-store.example", "INACCESSIBLE", "502")]]));
  try {
    const q = buildFixQueue(P, PI);
    const up = q.walk.find(w => w.adID === "sample-store.example")!;
    expect(up.afterLead ?? up.next).toMatchObject({ action: "register_webhooks" });
    expect(up.storeCheck?.verdict).toBe("ACCESSIBLE");
    const down = q.walk.find(w => w.adID === "sample-store.example")!;
    expect(down.stop?.code).toBe(STORE_SUSPECT_STOP);
    expect(down.storeCheck?.verdict).toBe("INACCESSIBLE");
    expect(q.move.filter(m => m.target === "Store Unavailable")).toEqual([]);   // a store check never moves anybody
  } finally { setStoreChecks(P, null); }
});

test("queue: an answered-absent payload is offered All Advertiser Configs; a 5xx stays UNKNOWN with no offer", () => {
  const P = parse([row({ AdID: "sample-store.example" }), row({ AdID: "sample-store.example" })]);
  const PI = [pi("sample-store.example", { verdict: "unknown", errorDetails: "onboarding-summary HTTP 404", missingRequired: undefined } as Partial<PiRow>),
    pi("sample-store.example", { verdict: "unknown", errorDetails: "onboarding-summary HTTP 500", missingRequired: undefined } as Partial<PiRow>)];
  const q = buildFixQueue(P, PI);
  const a = q.walk.find(w => w.adID === "sample-store.example")!;
  expect(a.configs?.key).toBe(CONFIGS_KEY);
  expect(a.stop?.why).toMatch(/Onboarding payload missing/);
  const b = q.walk.find(w => w.adID === "sample-store.example")!;
  expect(b.configs).toBeUndefined();
  expect(b.stop?.code).toBe("unread");
});

test("queue: Pending + all green + eligibility InProgress ⇒ one Waitlisted move each; Product Index Skipped on its own card", () => {
  const P = parse([row({ AdID: "sample-store.example" }), row({ AdID: "sample-store.example" }), row({ AdID: "sample-store.example", IsClientConfigEnabled: "False" }),
    row({ AdID: "sample-store.example", Status: "Shipped" })]);
  const PI = [pi("sample-store.example", { allSteps: [elig()] } as Partial<PiRow>),
    pi("sample-store.example", { allSteps: [elig(), { stepName: "ProductIndex", status: "Skipped", errorMessage: "" }] } as Partial<PiRow>),
    pi("sample-store.example", { allSteps: [elig()] } as Partial<PiRow>),
    pi("sample-store.example", { allSteps: [elig()] } as Partial<PiRow>)];
  const w = buildFixQueue(P, PI).move.filter(m => m.target === "Waitlisted");
  expect(w.map(m => [m.adID, m.source, m.from])).toEqual([
    ["sample-store.example", WAITLIST_SOURCE, "Pending Analysis"],
    ["sample-store.example", WAITLIST_SOURCE_PI_SKIPPED, "Pending Analysis"],
  ]);
  expect(w[1].reason).toMatch(/Product Index Skipped/);
});

// ── the /next cards and the review plans ──

const APP = path.resolve(__dirname, "../tools/public/app");
const importEsm = new Function("u", "return import(u)") as (u: string) => Promise<any>;

test("/next: the store card is a Needs-your-review card; All Advertiser Configs is a person card with no send plan", async () => {
  const b = await importEsm(pathToFileURL(path.join(APP, "board.mjs")).href);
  const w = await importEsm(pathToFileURL(path.join(APP, "writes.mjs")).href);
  const stop = { code: STORE_SUSPECT_STOP, why: "12+ webhook topics missing — the store may be down" };
  const q = { loaded: true, indexed: true, walk: [
    { adID: "s1", band: "P5", state: "Pending Analysis", stop },
    { adID: "s2", band: "P5", state: "Pending Analysis", next: { key: "WebhookRegistration", action: "register_webhooks", approval: "batch", group: "Webhooks" }, storeCheck: { verdict: "ACCESSIBLE", probedAt: "2026-12-15T19:00:00Z" } },
    { adID: "s3", band: "P5", state: "Pending Analysis", stop, storeCheck: { verdict: "INACCESSIBLE", reason: "502" } },
    { adID: "c1", band: "P5", state: "Pending Analysis", stop: { code: "unread", why: "Onboarding payload missing" }, configs: { key: CONFIGS_KEY, why: "404" } },
  ], move: [], readiness: [], preOnboarding: [] };
  const board = b.boardFrom(q);
  const ids = board.review.map((c: any) => c.id);
  expect(ids).toContain("store");
  expect(ids).not.toContain("configs");
  expect(board.review.find((c: any) => c.id === "store").items.map((i: any) => i.adID).sort()).toEqual(["s1", "s2"]);
  expect(w.storeUnchecked(q)).toEqual(["s1"]);
  const sp = w.planFor("store", q, null);
  expect(sp).toMatchObject({ kind: "walk", ids: ["s2"], p5: true });
  // All Advertiser Configs runs by hand (Status + Batch on the Advertiser Onboarding page): a person card, never a plan.
  const cfgCard = board.person.find((c: any) => c.id === "configs");
  expect(cfgCard.items.map((i: any) => i.adID)).toEqual(["c1"]);
  expect(cfgCard.title).toMatch(/by hand/i);
  expect(w.planFor("configs", q, null)).toBeFalsy();
  // s3 (store DOWN) is a person's card, never a review item.
  expect(board.person.flatMap((c: any) => c.items.map((i: any) => i.adID))).toContain("s3");
});
