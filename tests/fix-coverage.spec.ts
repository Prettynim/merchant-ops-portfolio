/**
 * tests/fix-coverage.spec.ts — every issue in the export reaches a ✅ Fix Queue lane, or is NAMED
 * (2026-12-11, ops: "make sure our queue system works with all of the errors in the export").
 *
 * Measured on the 2026-12-11 MCP pull before this: 1,767 of 2,640 merchants with an issue were in
 * no lane. Three routes were added — no-key steps escalate by owner, a test that ran and failed goes
 * to ⑥ Re-run test (bugFixAction's verdict), Enrichment Stage 2 is INVESTIGATING (ops decides from
 * the state / error split) — and the check itself, so a new gap is named, never silent.
 */
import { test, expect } from "@playwright/test";
import { buildFixQueue, categorize, fixQueueCoverage, fqDeps, enrichS2Escalations, isBlockedState, isBugFixingState, bomWebhookProbeTargets, setBomWebhookProbes,
  type ParsedResult, type FixQueue } from "../tools/modules/mcp-validation";
import type { StorefrontProbe } from "../tools/modules/accessibility";
import { escalationCandidates } from "../tools/modules/fix-verify";
import { coverageOf, isInvestigating, isInvestigatingStep, INVESTIGATING, enrichS2Route } from "../tools/modules/fix-coverage";
import type { PiRow } from "../tools/modules/product-index";

type Row = Record<string, string>;
const cosmos = (o: Record<string, unknown>) => JSON.stringify(o);
const row = (o: Partial<Row> & { AdID: string }): Row => ({
  Status: "Shipped", Experience: "MCP", Platform: "Shopify", ReadinessRead: "Yes",
  CosmosMetadata: cosmos({ isEligible: "Eligible", status: "Onboarded" }), SafetyCheckStatus: "Safe",
  EnrichmentStage2Status: "Completed", IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True", IsJSEnabled: "True", ...o,
});
const parse = (rows: Row[]): ParsedResult => categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });
const pi = (adID: string, missing: string[], o: Partial<PiRow> = {}): PiRow => ({
  adID, verdict: "pass", statusLabel: "", errorDetails: "", failedSteps: [], skippedSteps: [],
  missingRequired: missing, allSteps: [], readinessEnrichmentStatus: "Completed", discussionRead: true,
  manualTriggers: [], webhookVerdict: "registered", ...o,
} as unknown as PiRow);

/** The route's own composition: queue → escalation (with outside steps) → coverage. */
const coverOf = (P: ParsedResult, PI: PiRow[]) => {
  const q: FixQueue = buildFixQueue(P, PI);
  const esc = escalationCandidates({ walk: q.walk.map(w => ({ adID: w.adID, platform: w.platform, stop: w.stop ?? null, outside: w.outside })) });
  return { q, esc, cov: fixQueueCoverage(P, PI, q, esc) };
};

// ── Pure coverage ───────────────────────────────────────────────────────────────

test("coverageOf: covered · UNCOVERED · INVESTIGATING are three answers, each named; unread is its own count", () => {
  const cov = coverageOf({
    issues: {
      "in-walk": ["Missing Step|ProductIngestion"],
      "gap": ["Failed Step|Some New Step", "Test|failed"],
      "invest": ["Failed Step|Enrichment Stage 2 status"],
      "invest-plus": ["Failed Step|Enrichment Stage 2 status", "Missing Step|IndexingVerified"],
      "clean": [],
    },
    unread: ["u1", "u2"],
    stateOf: a => (a.startsWith("invest") ? "Merchant Testing" : "Shipped"),
    lanes: new Map([["in-walk", [{ lane: "walk_next" as const, detail: "Product Ingestion" }]]]),
    evidenceOf: (_a, i) => (i.startsWith("Failed Step|Enrichment") ? "Enrichment Stage 2 status: NotStarted" : ""),
  });
  expect(cov.merchantsWithIssue).toBe(4);                         // "clean" ([]) is not an issue
  expect(cov.covered).toBe(1);
  expect(cov.uncovered.map(r => r.adID)).toEqual(["gap", "invest-plus"]);   // one non-investigating issue ⇒ a gap
  expect(cov.investigating.map(r => r.adID)).toEqual(["invest"]);
  expect(cov.unread).toBe(2);
  expect(cov.byCategory["Failed Step"]).toEqual({ merchants: 3, covered: 0, investigating: 1, uncovered: 2 });
  expect(cov.uncoveredBySignature[0]).toEqual({ issue: "Failed Step|Some New Step", merchants: 1 });
  expect(cov.uncoveredBySignature.map(s => s.issue)).not.toContain("Failed Step|Enrichment Stage 2 status");
  expect(cov.investigatingSplit).toEqual([{ issue: "Failed Step|Enrichment Stage 2 status", state: "Merchant Testing",
    evidence: "Enrichment Stage 2 status: NotStarted", merchants: 1 }]);
  expect(cov.byLane).toEqual({ walk_next: 1 });
});

test("INVESTIGATING is the dated, explicit list — Enrichment Stage 2 only, matched as issue and as step", () => {
  expect(INVESTIGATING.every(i => /^\d{4}-\d{2}-\d{2}$/.test(i.since) && i.why.length > 20)).toBe(true);
  expect(isInvestigating("Failed Step|Enrichment Stage 2 status")).toBe(true);
  expect(isInvestigatingStep("Enrichment Stage 2 status")).toBe(true);
  expect(isInvestigatingStep("AdvertiserEnrichmentConfig")).toBe(false);
  expect(isInvestigating("Enrichment|Failed")).toBe(false);       // readiness Failed is routed (STAGE FAILED), not parked
});

// ── The three routes, end to end over a fixture ────────────────────────────────

test("a no-key step used to read 'done' and vanish — now it is a no_key stop, escalated by owner", () => {
  const P = parse([row({ AdID: "sample-store.example" }), row({ AdID: "sample-store.example" })]);
  const PI = [pi("sample-store.example", ["AdvertiserEnrichmentConfig"]), pi("sample-store.example", ["IndexingVerified"])];
  const { q, esc, cov } = coverOf(P, PI);
  const aec = q.walk.find(w => w.adID === "sample-store.example")!;
  expect(aec.stop).toMatchObject({ code: "no_key", group: "AdvertiserEnrichmentConfig" });
  expect(aec.next).toBeUndefined();                                // displayed, never fired
  const e = esc.find(x => x.adID === "sample-store.example")!;
  expect(e).toMatchObject({ kind: "no_key", step: "AdvertiserEnrichmentConfig", owner: "Rayhan Shikder", team: "Enrichment" });
  expect(esc.filter(x => x.adID === "sample-store.example")).toHaveLength(1);   // the stop and the outside step are ONE candidate
  expect(esc.find(x => x.adID === "sample-store.example")).toMatchObject({ kind: "no_key", team: "Shopify" });
  expect(cov.uncovered).toEqual([]);
  expect(cov.covered).toBe(2);
});

test("merchant-side and UNKNOWN walk rows are never escalated for their outside steps", () => {
  const e = escalationCandidates({ walk: [
    { adID: "ms", platform: "Shopify", stop: { code: "merchant_side", why: "" }, outside: ["AdvertiserEnrichmentConfig"] },
    { adID: "un", platform: "Shopify", stop: { code: "unread", why: "" }, outside: ["AdvertiserEnrichmentConfig"] },
  ] });
  expect(e).toEqual([]);
});

test("a test that RAN and failed is in ⑥ Re-run test with the Bug Fixing Worklist's verdict", () => {
  const P = parse([row({ AdID: "sample-store.example" })]);
  const PI = [pi("sample-store.example", [], { testStatus: "fail", testFinishedAt: "2026-12-10T10:00:00Z", testUnavailable: "" } as Partial<PiRow>)];
  const { q, cov } = coverOf(P, PI);
  expect(q.retest.map(r => r.adID)).toEqual(["sample-store.example"]);
  // Green readiness + failed with no fix since ⇒ the Worklist's own answer, word for word.
  expect(q.retest[0]).toMatchObject({ action: "FIX TEST — real failure", freshness: "FRESH", state: "Shipped", platform: "Shopify" });
  expect(q.tools.retest).toMatch(/Nothing is sent/);
  expect(cov.uncovered).toEqual([]);
  expect(cov.byLane.retest).toBe(1);
});

// 2026-12-11 review: ⑥ read "MOVE to Blocked on Merchant" for 46 merchants already in Blocked on Merchant.
test("⑥ leaves out the two Blocked states — counted, not listed; their answer is the '… - Action' sheet", () => {
  const failed = { testStatus: "fail", testFinishedAt: "2026-12-10T10:00:00Z", testUnavailable: "" } as Partial<PiRow>;
  const P = parse([row({ AdID: "sample-store.example" }), row({ AdID: "sample-store.example", Status: "Blocked on Merchant" }),
                   row({ AdID: "sample-store.example", Status: "Blocked on Safety" })]);
  const PI = ["live", "bom", "bos"].map(a => pi(`${a}.myshopify.com`, [], failed));
  const { q } = coverOf(P, PI);
  expect(q.retest.map(r => r.adID)).toEqual(["sample-store.example"]);
  expect(q.retestBlocked).toBe(2);
  expect(q.retest.some(r => r.action === "MOVE to Blocked on Merchant" && r.state === "Blocked on Merchant")).toBe(false);
});

// 2026-12-11, ops: "by design below Live" — the investigation found 1,535 of 1,557 NotStarted / Queued pre-Live.
test.describe("Enrichment Stage 2 routing (enrichS2Route)", () => {
  const s2 = (x: string) => `Enrichment Stage 2 status: ${x}`;
  test("POSITIVE: NotStarted / Queued / In Progress below Live are BY DESIGN, in every non-Live state", () => {
    for (const st of ["Merchant Testing", "Processing", "Bug Fixing", "Blocked on Merchant", "Waitlisted"])
      for (const x of ["NotStarted", "Queued", "InProgress", "In Progress"])
        expect(enrichS2Route(st, s2(x)).route, `${st} · ${x}`).toBe("by_design");
  });
  test("NEGATIVE: Live NotStarted, any Failed, and stale escalate — never by design", () => {
    expect(enrichS2Route("Shipped", s2("NotStarted")).route).toBe("escalate");
    // 2026-12-28 (ops): Queued / In Progress is RUNNING in every state, Live too — it takes time, it does not fail.
    for (const x of ["Queued", "InProgress", "In Progress"]) for (const st of ["Shipped", "Flighting", ""])
      expect(enrichS2Route(st, s2(x)), `${st} · ${x}`).toMatchObject({ route: "by_design", why: expect.stringMatching(/running; it takes time and does not fail/) });
    expect(enrichS2Route("Merchant Testing", s2("Failed")).route).toBe("escalate");
    expect(enrichS2Route("Shipped", s2("Failed")).route).toBe("escalate");
    expect(enrichS2Route("Merchant Testing", s2("completed before current product index creation (live index not enriched)")))
      .toMatchObject({ route: "stale", why: expect.stringMatching(/reset the enrichment config/) });
  });
  test("UNKNOWN: no text, an unknown status, or a blank state is never by design", () => {
    expect(enrichS2Route("Merchant Testing", "").route).toBe("unknown");
    expect(enrichS2Route("Merchant Testing", "something else entirely").route).toBe("unknown");
    expect(enrichS2Route("Merchant Testing", s2("Paused")).route).toBe("unknown");
    expect(enrichS2Route("", s2("NotStarted")).route).toBe("unknown");
    expect(enrichS2Route("Merchant Testing", s2("NotStartedYet")).route).toBe("unknown");   // whole word only
  });

  const e2 = (ad: string, status: string, msg: string) => ({ ad, status, pi: pi(ad, [], {
    failedSteps: [{ stepName: "Enrichment Stage 2 status", errorMessage: msg }] } as unknown as Partial<PiRow>) });
  test("coverage: by-design rows are counted, not issues; Live / Failed / stale are escalated; unreadable stays INVESTIGATING", () => {
    const xs = [
      e2("sample-store.example", "Merchant Testing", s2("NotStarted")),
      e2("sample-store.example", "Processing", s2("Queued")),
      e2("sample-store.example", "Shipped", s2("NotStarted")),
      e2("sample-store.example", "Processing", s2("Failed")),
      e2("sample-store.example", "Merchant Testing", s2("completed before current product index creation (live index not enriched)")),
      e2("sample-store.example", "Merchant Testing", ""),
    ];
    const P = parse(xs.map(x => row({ AdID: x.ad, Status: x.status })));
    const PI = xs.map(x => x.pi);
    const q = buildFixQueue(P, PI);
    const s2esc = enrichS2Escalations(P, PI);
    expect(s2esc.map(e => e.adID).sort()).toEqual(["sample-store.example", "sample-store.example", "sample-store.example"]);
    expect(s2esc.find(e => e.adID === "sample-store.example")!.verdict).toMatch(/STALE/);
    const esc = escalationCandidates({ walk: q.walk.map(w => ({ adID: w.adID, platform: w.platform, stop: w.stop ?? null, outside: w.outside })),
      enrichment: s2esc });
    expect(esc.filter(e => e.kind === "enrichment").every(e => e.owner === "Rayhan Shikder")).toBe(true);
    const cov = fixQueueCoverage(P, PI, q, esc);
    expect(cov.byDesign).toBe(2);                                    // mt + pr: counted, never a gap …
    expect(cov.byDesignSplit.map(s => s.state).sort()).toEqual(["Merchant Testing", "Processing"]);
    expect(cov.merchantsWithIssue).toBe(4);                          // … and not an issue
    expect(cov.investigating.map(r => r.adID)).toEqual(["sample-store.example"]);   // no text ⇒ UNKNOWN, still named
    expect(cov.uncovered).toEqual([]);
    expect(cov.byLane.escalation).toBe(3);
  });
  test("NEGATIVE: Blocked and merchant-side merchants are never escalated for Stage 2", () => {
    const xs = [e2("sample-store.example", "Blocked on Merchant", s2("Failed")), e2("sample-store.example", "Blocked on Safety", s2("Failed"))];
    const P = parse(xs.map(x => row({ AdID: x.ad, Status: x.status })));
    expect(enrichS2Escalations(P, xs.map(x => x.pi))).toEqual([]);
  });
});

test("no index run: no retest rows, and the queue cannot claim coverage", () => {
  const q = buildFixQueue(parse([row({ AdID: "sample-store.example" })]), null);
  expect(q.retest).toEqual([]);
  expect(q.indexed).toBe(false);
});

// Review fix: enrichment below P1 is missing BY DESIGN (§2c) — never escalated. 2026-12-11 review: it is
// not a walk ROW either (45 of 53 rows were these) — counted on the walk, and BY DESIGN in coverage.
test("a below-P1 enrichment gap outside the order is enrichment_by_design, not a no_key escalation", () => {
  const P = parse([row({ AdID: "sample-store.example", Status: "Merchant Testing" }), row({ AdID: "sample-store.example", Status: "Merchant Testing" })]);
  const PI = [pi("sample-store.example", ["AdvertiserEnrichmentConfig"]), pi("sample-store.example", ["IndexingVerified"])];
  const { q, esc, cov } = coverOf(P, PI);
  expect(q.walk.find(w => w.adID === "sample-store.example")).toBeUndefined();
  expect(q.walkByDesign).toBe(1);
  expect(cov.byDesign).toBeGreaterThanOrEqual(1);
  expect(esc.find(x => x.adID === "sample-store.example")).toBeUndefined();
  expect(esc.find(x => x.adID === "sample-store.example")).toMatchObject({ kind: "no_key" });   // a non-enrichment no-key step still escalates
  expect(cov.uncovered).toEqual([]);
  expect(isInvestigatingStep("Enrichment Stage 2 status")).toBe(true);
  expect(isInvestigating("Missing Step|Enrichment Stage 2 status")).toBe(true);
});

// ── Live scope (2026-12-11, ops): the walk fixes live merchants + Bug Fixing; the two Blocked
//    states get their '… - Action' verdict only (move / pre-onboarding / stay), never a retrigger ──

test("Blocked on Merchant / Safety are never walked; Bug Fixing is", () => {
  const P = parse([
    row({ AdID: "sample-store.example", Status: "Blocked on Merchant" }),
    row({ AdID: "sample-store.example", Status: "Blocked on Safety" }),
    row({ AdID: "sample-store.example", Status: "Bug Fixing" }),
    row({ AdID: "sample-store.example" }),
  ]);
  const PI = ["bom", "bos", "bf", "live"].map(a => pi(`${a}.myshopify.com`, ["ProductIngestion"]));
  const q = buildFixQueue(P, PI);
  expect(q.walk.map(w => w.adID).sort()).toEqual(["sample-store.example", "sample-store.example"]);
  expect(isBlockedState("Blocked on Merchant")).toBe(true);
  expect(isBlockedState("blocked  on safety")).toBe(true);
  expect(isBlockedState("Bug Fixing")).toBe(false);
  expect(isBugFixingState("Bug Fixing")).toBe(true);
});

test("a Blocked merchant with an issue is covered by its '… - Action' verdict, never left as a gap", () => {
  const P = parse([row({ AdID: "sample-store.example", Status: "Blocked on Merchant", IsJSEnabled: "False" })]);
  const PI = [pi("sample-store.example", ["ProductIngestion"])];
  const { cov } = coverOf(P, PI);
  expect(cov.uncovered).toEqual([]);
  expect(cov.byLane.blocked_action).toBe(1);
});

test("Blocked on Merchant + webhooks not registered: only a browser-confirmed DOWN storefront becomes a Store Unavailable move", () => {
  const P = parse([
    row({ AdID: "sample-store.example", Status: "Blocked on Merchant" }),
    row({ AdID: "sample-store.example", Status: "Blocked on Merchant" }),
    row({ AdID: "sample-store.example", Status: "Blocked on Merchant" }),
    row({ AdID: "sample-store.example", Status: "Blocked on Merchant" }),
    row({ AdID: "sample-store.example" }),
  ]);
  const PI = [
    pi("sample-store.example", [], { webhookVerdict: "missing" } as Partial<PiRow>),
    pi("sample-store.example", [], { webhookVerdict: "unknown", webhookDetail: "Unexpected error: No such host is known." } as Partial<PiRow>),
    pi("sample-store.example", [], { webhookVerdict: "registered" } as Partial<PiRow>),
    pi("sample-store.example", [], { webhookVerdict: "unknown", webhookSkipped: true } as Partial<PiRow>),
    pi("sample-store.example", [], { webhookVerdict: "missing" } as Partial<PiRow>),
  ];
  // Targets: Blocked on Merchant only; registered and a SKIPPED check (UNKNOWN) are not findings.
  expect(bomWebhookProbeTargets(P, PI).map(t => t.adID).sort()).toEqual(["sample-store.example", "sample-store.example"]);
  const probe = (adID: string, verdict: "ACCESSIBLE" | "INACCESSIBLE" | "REVIEW") =>
    ({ adID, url: `https://example.invalid`, verdict, reason: `${verdict} reason`, evidence: "", observed: "", screenshot: "", finalUrl: "", probedAt: "2026-12-11T10:00:00Z" }) as unknown as StorefrontProbe;
  setBomWebhookProbes(P, new Map([["sample-store.example", probe("sample-store.example", "INACCESSIBLE")], ["sample-store.example", probe("sample-store.example", "ACCESSIBLE")]]));
  try {
    const q = buildFixQueue(P, PI);
    expect(q.move.filter(m => m.source === "Blocked on Merchant - Webhook").map(m => [m.adID, m.from, m.target]))
      .toEqual([["sample-store.example", "Blocked on Merchant", "Store Unavailable"]]);
    expect(q.move.find(m => m.adID === "sample-store.example")!.reason).toMatch(/browser confirmed 2026-12-11/);
  } finally { setBomWebhookProbes(P, null); }
  // Not probed ⇒ nothing moves (UNKNOWN changes no verdict).
  expect(buildFixQueue(P, PI).move.filter(m => m.source === "Blocked on Merchant - Webhook")).toEqual([]);
});

// Review fix: the two write-time gates agree — Bug Fixing passes the band check AND the guardrail
// without P5 ticked; a Blocked merchant is refused at the band check.
test("write gates: Bug Fixing passes inPriority and the guardrail with P1–P3 ticked; Blocked is refused", () => {
  const P = parse([row({ AdID: "sample-store.example", Status: "Bug Fixing" }), row({ AdID: "sample-store.example", Status: "Blocked on Merchant" })]);
  const PI = [pi("sample-store.example", ["ProductIngestion"]), pi("sample-store.example", ["ProductIngestion"])];
  const d = fqDeps(null, P, PI, [1, 2, 3], () => {}, () => false);
  expect(d.inPriority("sample-store.example").ok).toBe(true);
  expect(d.inPriority("sample-store.example")).toMatchObject({ ok: false });
  const plan = d.planFor(PI[0]);
  expect(plan.next?.key).toBe("CosmosDBOnboarding");   // configs first (2026-12-29), then Product Ingestion
  expect(plan.afterLead?.key).toBe("ProductIngestion");
  expect(d.guardFor!(PI[0], plan)).toBeNull();   // All Advertiser Configs: no guard key — the walk's once-a-day rule decides
  const g = d.guardFor!(PI[0], { ...plan, next: plan.afterLead });
  expect(g?.code).not.toBe("out_of_priority");
  expect(g?.allow).toBe(true);
});

// Review fix: one merchant, one move — a browser-confirmed DOWN storefront supersedes MOVE to Processing.
test("a storefront confirmed down supersedes a Processing move for the same merchant", () => {
  const P = parse([row({ AdID: "sample-store.example", Status: "Blocked on Safety" })]);
  const PI = [pi("sample-store.example", [])];
  expect(buildFixQueue(P, PI).move.map(m => m.target)).toEqual(["Processing"]);   // the Action sheet's MOVE alone
  const down = { adID: "sample-store.example", url: "https://example.invalid", verdict: "INACCESSIBLE", reason: "DNS", evidence: "",
                 observed: "", screenshot: "", finalUrl: "", probedAt: "2026-12-11T10:00:00Z" } as unknown as StorefrontProbe;
  setBomWebhookProbes(P, new Map([["sample-store.example", down]]));
  try {
    const mv = buildFixQueue(P, PI).move.filter(m => m.adID === "sample-store.example");
    expect(mv.map(m => m.target)).toEqual(["Store Unavailable"]);
    expect(mv[0].why).toMatch(/supersedes MOVE to Processing \(Blocked on Safety - Action\)/);
  } finally { setBomWebhookProbes(P, null); }
});

// Review fix: a storefront probe shares piCancelFlag with the pull / index run — nothing else may
// start while one runs. Route-level, so pinned on the source: every busy guard reads probeBusy().
test("every pull / index / probe busy guard waits for a running storefront probe", () => {
  const src = require("fs").readFileSync(require("path").join(__dirname, "..", "tools", "modules", "mcp-validation.ts"), "utf8") as string;
  // 2026-12-15: the Fix Queue's own store check ("Check stores, then register") is a probe too.
  expect(src).toMatch(/const probeBusy = \(\) => bomWhProbeRunning \|\| jsuProbeRunning \|\| safetyProbeRunning \|\| wsProbeRunning;/);
  for (const route of ["/mcp/live", "/mcp/fix-queue/store-check"]) {
    const at = src.indexOf(`pathname === "${route}"`);
    expect(at, route).toBeGreaterThan(0);
    expect(src.slice(at, at + 400), route).toContain("probeBusy()");
  }
  // 2026-12-17: the three probe routes call a start function that the after-index sweep calls too — the guard is
  // the function's first line, so the route AND the automatic sweep both wait for a running probe.
  for (const [route, fn] of [["/mcp/bom-webhook-probe", "startBomWhProbe"], ["/mcp/js-unknown-probe", "startJsuProbe"], ["/mcp/safety-probe", "startSafetyProbe"]]) {
    const at = src.indexOf(`pathname === "${route}"`);
    expect(at, route).toBeGreaterThan(0);
    expect(src.slice(at, at + 600), route).toContain(`${fn}(lastParsed)`);
    expect(src, fn).toMatch(new RegExp(`function ${fn}\\(target: ParsedResult\\)[^\\n]*\\r?\\n\\s+if \\(probeBusy\\(\\) \\|\\| piRunning \\|\\| liveRunning\\) return \\{ status: 409`));
  }
  expect(src).toMatch(/if \(piRunning\)\s+return \{ status: 409[^\r\n]*\r?\n\s+if \(probeBusy\(\)\) return \{ status: 409/);
});

// 2026-12-11: ≥12 webhook topics missing stops the walk as a store question — the browser answers it.
test("12+ topics missing: storefront UP ⇒ the walk registers webhooks; DOWN ⇒ Store Unavailable move; not probed ⇒ stop stands", () => {
  const P = parse([row({ AdID: "sample-store.example" }), row({ AdID: "sample-store.example" }), row({ AdID: "sample-store.example" })]);
  const wh = (n: number) => ({ webhookVerdict: "missing", webhookDetail: `${n} missing: orders/create, products/update` } as Partial<PiRow>);
  const PI = [pi("sample-store.example", [], wh(14)), pi("sample-store.example", [], wh(13)), pi("sample-store.example", [], wh(3))];
  // Targets: only the ≥12 ones (3 topics is normally retriggerable — no probe).
  expect(bomWebhookProbeTargets(P, PI).map(t => t.adID).sort()).toEqual(["sample-store.example", "sample-store.example"]);
  const before = buildFixQueue(P, PI);
  expect(before.walk.find(w => w.adID === "sample-store.example")!.stop?.code).toBe("webhooks_store_suspect");
  const probe = (adID: string, verdict: "ACCESSIBLE" | "INACCESSIBLE") =>
    ({ adID, url: `https://example.invalid`, verdict, reason: verdict, evidence: "", observed: "", screenshot: "", finalUrl: "", probedAt: "2026-12-11T10:00:00Z" }) as unknown as StorefrontProbe;
  setBomWebhookProbes(P, new Map([["sample-store.example", probe("sample-store.example", "ACCESSIBLE")], ["sample-store.example", probe("sample-store.example", "INACCESSIBLE")]]));
  try {
    const q = buildFixQueue(P, PI);
    const up = q.walk.find(w => w.adID === "sample-store.example")!;
    expect(up.next).toMatchObject({ key: "CosmosDBOnboarding", lead: true });
    expect(up.afterLead).toMatchObject({ action: "register_webhooks", key: "WebhookRegistration" });
    expect(up.afterLead!.why).toMatch(/storefront confirmed UP 2026-12-11/);
    // Down is never registered — and since 2026-12-28 it is off the walk altogether: the Store Unavailable move comes first.
    expect(q.walk.some(w => w.adID === "sample-store.example")).toBe(false);
    expect(q.downStoreHeld.merchants).toBe(1);
    expect(q.move.filter(m => m.source === "Webhook - 12+ topics missing").map(m => m.adID)).toEqual(["sample-store.example"]);
    const few = q.walk.find(w => w.adID === "sample-store.example")!; expect(few.afterLead ?? few.next).toMatchObject({ action: "register_webhooks" });
  } finally { setBomWebhookProbes(P, null); }
});

// Review fix: the ≥12-topic probe covers only states the walk WORKS (P1–P3 + Bug Fixing).
test("12+ topics: Waitlisted / Pending / Store Unavailable are never probe targets; Bug Fixing is", () => {
  const wh = { webhookVerdict: "missing", webhookDetail: "14 missing: orders/create" } as Partial<PiRow>;
  const states = ["Waitlisted", "Pending Analysis", "Store Unavailable", "Bug Fixing", "Merchant Testing"];
  const P = parse(states.map((s, i) => row({ AdID: `s${i}.myshopify.com`, Status: s })));
  const PI = states.map((_, i) => pi(`s${i}.myshopify.com`, [], wh));
  expect(bomWebhookProbeTargets(P, PI).map(t => t.adID).sort()).toEqual(["sample-store.example", "sample-store.example"]);
});

// Review fix: the Overview asks for ?summary=1 — counts and signatures, never the per-merchant lists.
test("coverage ?summary=1 drops the merchant lists and keeps the counts", () => {
  const src = require("fs").readFileSync(require("path").join(__dirname, "..", "tools", "modules", "mcp-validation.ts"), "utf8") as string;
  const at = src.indexOf('pathname === "/mcp/fix-queue/coverage"');
  const route = src.slice(at, at + 2500);
  expect(route).toContain('searchParams.get("summary") === "1"');
  expect(route).toMatch(/const \{ uncovered, investigating, \.\.\.rest \} = body;/);
  expect(route).toMatch(/uncoveredCount: uncovered\.length, investigatingCount: investigating\.length/);
  // …and the cache key carries every input the lanes read, plus fqChanged() drops it.
  expect(route).toMatch(/const keys = \[lastParsed, piResults, jsuProbes, bomWhProbes, wsProbes, storefrontProbes, safetyProbes, ledgerN, escN\]/);
  expect(src).toMatch(/function fqChanged\(\): void \{\r?\n\s+covCache = null;/);   // CRLF on a Windows checkout
});

// 2026-12-16, ops: "NEXT missed a Client Config issue". The export's ClientConfig / BrandVoice buckets are issues
// (Readiness), and each lands in a lane: Client Config → the person's card · Brand Voice → ① readiness retrigger.
// Unread readiness is UNKNOWN for them, never an issue and never clean.
test("Readiness: Client Config / Brand Voice not enabled reach the issue snapshot and a lane", () => {
  const P = parse([
    row({ AdID: "sample-store.example", IsClientConfigEnabled: "" }),
    row({ AdID: "sample-store.example", IsBrandVoiceEnabled: "" }),
    row({ AdID: "sample-store.example", IsClientConfigEnabled: "", ReadinessRead: "No" }),
    row({ AdID: "sample-store.example" }),
  ]);
  const PI = ["cc", "bv", "un", "ok"].map(a => pi(`${a}.myshopify.com`, []));
  const { q, cov } = coverOf(P, PI);
  expect(q.clientConfig.map(c => c.adID)).toEqual(["sample-store.example"]);
  expect(cov.byCategory.Readiness).toEqual({ merchants: 2, covered: 2, investigating: 0, uncovered: 0 });
  expect(cov.uncovered).toEqual([]);
});
