/**
 * tests/blocked-to-processing.spec.ts
 *
 * 2026-12-09, ops: "Blocked on Safety merchants that are onboarded, safe and eligible move to
 * Processing to re-onboard. ClosedUnavailable / ClosedPassword / ClosedOther — check whether the
 * site is really password-protected or unreachable, then pre-onboarding check. SitescrapeFailed /
 * SkipNoProducts — pre-onboarding check. Blocked on Merchant + JS enabled ⇒ Processing too, unless
 * Onboarding Status Details or the Discussion shows a block reason. Apply to MCP, Processing /
 * Merchant Testing and Waitlisted."
 *
 * Pinned here:
 *   1. safetyBlockAction — every branch, override first, UNKNOWN never a verdict;
 *   2. merchantBlockAction — JS flag, both block-reason sources, JS-only reason ⇒ confirm;
 *   3. both '… - Action' sheets in the full AND the retrigger-only workbook, written when empty;
 *   4. the Processing/MT and Waitlisted daily pulls add both blocked states as SIDE statuses —
 *      pulled, never scope (a Blocked row is never a Waitlisted retrigger candidate).
 *
 * Pure logic. Run with: npm run test:unit
 */
import { test, expect } from "@playwright/test";
import * as XLSX from "xlsx";
import { safetyBlockAction, merchantBlockAction, type SbInput } from "../tools/modules/safety-block";
import { buildOutputExcel, categorize, readSheetPart, safetyBlockRows, merchantBlockRows, bomJsEnabledIds, LIVE_DATASETS, datasetFilters , readStatesOf } from "../tools/modules/mcp-validation";
import type { PiRow } from "../tools/modules/product-index";

const OV = { by: "x@.com", at: "2026-09-02T22:46:04+00:00", reason: "Re-run was safe", reasonCode: "FALSE_POSITIVE_CONFIRMED", overrideId: "csb-1" };
const base: SbInput = { safety: "Safe", readinessRead: "Yes", override: "none", cosmosStatus: "Onboarded", eligibility: "Eligible" };
const sb = (o: Partial<SbInput>) => safetyBlockAction({ ...base, ...o }).action;

test.describe("safetyBlockAction", () => {
  test("Safe + Onboarded + Eligible ⇒ MOVE; the ATS override counts as safe for ANY verdict", () => {
    expect(sb({})).toBe("move_processing");
    expect(sb({ safety: "ClosedPassword", override: "found" })).toBe("move_processing");
    expect(safetyBlockAction({ ...base, safety: "Unsafe", override: "found" }).safeBy).toMatch(/ATS override/);
  });
  test("safe but a leg missing ⇒ hold / confirm / UNKNOWN, never MOVE", () => {
    expect(sb({ eligibility: "Not Eligible" })).toBe("hold_eligibility");
    expect(sb({ eligibility: "Unknown" })).toBe("unknown");
    expect(sb({ cosmosStatus: "" })).toBe("unknown");
    // 2026-12-09, ops: never onboarded ⇒ cannot onboard ⇒ no move (not a "confirm").
    expect(sb({ cosmosStatus: "Onboarding" })).toBe("no_move_not_onboarded");
  });
  test("SkipNoProducts is checked against product ingestion", () => {
    const g = (o: Partial<NonNullable<SbInput["ingestion"]>>) => sb({ safety: "SkipNoProducts", ingestion: { blockerKind: "", blockerLabel: "", ingested: false, ...o } });
    expect(safetyBlockAction({ ...base, safety: "SkipNoProducts" }).why).toMatch(/UNCONFIRMED/);
    expect(g({ blockerKind: "no_products", blockerLabel: "Empty catalogue" })).toBe("pre_onboarding");
    expect(safetyBlockAction({ ...base, safety: "SkipNoProducts", ingestion: { blockerKind: "no_products", blockerLabel: "x", ingested: false } }).why).toMatch(/CONFIRMED by ingestion/);
    expect(g({ blockerKind: "account_suspended", blockerLabel: "Suspended host" })).toBe("pre_onboarding");
    expect(g({ ingested: true })).toBe("safety_rerun");   // the store HAS products — the verdict is stale
    expect(g({})).toBe("pre_onboarding");
  });
  test("readiness unread or override unreadable ⇒ UNKNOWN (an override could clear any verdict)", () => {
    expect(sb({ readinessRead: "No" })).toBe("unknown");
    expect(sb({ safety: "SkipNoProducts", override: "unknown" })).toBe("unknown");
  });
  test("Closed* — the browser decides; not probed is UNKNOWN", () => {
    for (const v of ["ClosedUnavailable", "ClosedPassword", "ClosedOther"]) {
      expect(sb({ safety: v, cosmosStatus: "" }), v).toBe("storefront_check");
      expect(sb({ safety: v, probe: { verdict: "INACCESSIBLE", reason: "Password protected" } }), v).toBe("pre_onboarding");
      expect(sb({ safety: v, probe: { verdict: "ACCESSIBLE", reason: "" } }), v).toBe("safety_rerun");
      expect(sb({ safety: v, probe: { verdict: "REVIEW", reason: "bot challenge" } }), v).toBe("confirm_storefront");
    }
  });
  test("SitescrapeFailed / SkipNoProducts ⇒ PRE-ONBOARDING; the rest", () => {
    expect(sb({ safety: "SitescrapeFailed" })).toBe("pre_onboarding");
    expect(sb({ safety: "SkipNoProducts" })).toBe("pre_onboarding");
    expect(sb({ safety: "Inconclusive" })).toBe("safety_rerun");
    expect(sb({ safety: "" })).toBe("safety_not_run");
    expect(sb({ safety: "Unsafe", cosmosStatus: "Processing" })).toBe("stays_blocked");
    // 2026-12-10, ops: Readiness Unsafe with no ATS override STAYS, Cosmos Onboarded + Eligible or not —
    // the live move of mndpx0-ag was reverted by hand. Never offered as a move.
    expect(sb({ safety: "Unsafe" })).toBe("stays_blocked");
    expect(sb({ safety: "Weird" })).toBe("review");
  });
});

test.describe("merchantBlockAction", () => {
  const mb = (o: Partial<Parameters<typeof merchantBlockAction>[0]>) => merchantBlockAction({
    js: "true", onboardingRead: true, onboardingReason: "", discussionRead: true, discussionReason: "", cosmosStatus: "Onboarded", ...o }).action;
  test("JS enabled + no reason anywhere ⇒ MOVE", () => expect(mb({})).toBe("move_processing"));
  test("a block reason in either source ⇒ REMAINS", () => {
    expect(mb({ onboardingReason: "Client Blocked — WooCommerce credentials not found" })).toBe("remains_onboarding");
    expect(mb({ discussionReason: "Store password protected" })).toBe("remains_discussion");
  });
  test("a JS-only Discussion reason is what JS-enabled overturns ⇒ MOVE after confirming", () => {
    expect(mb({ discussionReason: "No JS" })).toBe("move_processing_confirm");
    expect(mb({ discussionReason: "JS disabled" })).toBe("move_processing_confirm");
  });
  test("JS off stays; JS blank and anything unread are UNKNOWN", () => {
    expect(mb({ js: "false" })).toBe("stays_js_off");
    expect(mb({ js: "" })).toBe("unknown");
    expect(mb({ onboardingRead: false })).toBe("unknown");
    expect(mb({ discussionRead: false })).toBe("unknown");
  });
  // 2026-12-09, ops: the Blocked on Safety rule applies here too — it gates only a MOVE.
  test("not Onboarded in Cosmos ⇒ NO MOVE; blank Cosmos ⇒ UNKNOWN; a REMAIN / STAY is untouched", () => {
    expect(mb({ cosmosStatus: "Onboarding" })).toBe("no_move_not_onboarded");
    expect(mb({ cosmosStatus: "Onboarding", discussionReason: "No JS" })).toBe("no_move_not_onboarded");
    expect(mb({ cosmosStatus: "" })).toBe("unknown");
    expect(mb({ cosmosStatus: "Onboarding", discussionReason: "Store password protected" })).toBe("remains_discussion");
    expect(mb({ cosmosStatus: "Onboarding", js: "false" })).toBe("stays_js_off");
  });
});

type Row = Record<string, string>;
const cosmos = (o: Record<string, unknown>) => JSON.stringify(o);
const row = (o: Partial<Row> & { AdID: string }): Row => ({
  Status: "Blocked on Safety", Experience: "MCP", Platform: "Shopify", ReadinessRead: "Yes",
  CosmosMetadata: cosmos({ isEligible: "Eligible", status: "Onboarded" }), SafetyCheckStatus: "Safe",
  EnrichmentStage2Status: "NotStarted", IsBrandVoiceEnabled: "", IsClientConfigEnabled: "", IsJSEnabled: "", ...o,
});
const ROWS: Row[] = [
  row({ AdID: "sample-store.example" }),
  row({ AdID: "sample-store.example", SafetyCheckStatus: "ClosedOther", CosmosMetadata: cosmos({ isEligible: "Eligible", status: "Onboarded", safetyOverride: OV }) }),
  row({ AdID: "sample-store.example", SafetyCheckStatus: "ClosedPassword" }),
  row({ AdID: "sample-store.example", SafetyCheckStatus: "SitescrapeFailed" }),
  row({ AdID: "sample-store.example", Status: "Blocked on Merchant", IsJSEnabled: "True" }),
  row({ AdID: "sample-store.example", Status: "Blocked on Merchant", IsJSEnabled: "False" }),
  row({ AdID: "sample-store.example", Status: "Processing" }),
];
const parse = (rows: Row[], extra: Record<string, unknown> = {}) =>
  categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false, ...extra });

test.describe("the sheets", () => {
  test("Blocked on Safety rows only, worklist order, probe UNKNOWN until run", () => {
    const rep = safetyBlockRows(parse(ROWS), null);
    expect(rep.rows.map(r => [r.adID, r.action])).toEqual([
      ["sample-store.example", "move_processing"], ["sample-store.example", "move_processing"],
      ["sample-store.example", "pre_onboarding"], ["sample-store.example", "storefront_check"]]);
    expect(rep.probed).toBe(false);
    expect(rep.closedTargets.map(t => t.adID)).toEqual(["sample-store.example"]);
  });
  test("Blocked on Merchant: only JS-enabled ones are read; no index run ⇒ UNKNOWN", () => {
    const p = parse(ROWS);
    expect(bomJsEnabledIds(p)).toEqual(["sample-store.example"]);
    expect(merchantBlockRows(p, null).rows.map(r => [r.adID, r.action])).toEqual([
      ["sample-store.example", "unknown"], ["sample-store.example", "stays_js_off"]]);
    const pi = [{ adID: "sample-store.example", currentBlock: { blockState: "Blocked on Merchant", fromState: "Processing", enteredAt: "", by: "a", via: "manual", reason: "No JS" } } as unknown as PiRow];
    expect(merchantBlockRows(p, pi).rows[0].action).toBe("move_processing_confirm");
  });
  // 2026-12-18 (ops): "Blocked on Safety only appeared when i pull the Blocked on Safety and Blocked on Merchant only
  // appeared when i select the Blocked on Merchant. This applied on Export as well." Each sheet on its OWN pull only;
  // every other workbook names that pull on its Summary.
  test("each '… - Action' sheet is in its own pull's workbook only (written even when empty); elsewhere the Summary names the pull", async () => {
    const full = XLSX.read(await buildOutputExcel(parse(ROWS), null), { type: "buffer" });
    expect(full.SheetNames).not.toContain("Blocked on Safety - Action");
    expect(full.SheetNames).not.toContain("Blocked on Merchant - Action");
    const sumText = (wb: XLSX.WorkBook) => (XLSX.utils.sheet_to_json(wb.Sheets["Summary"], { header: 1 }) as unknown[][]).flat().map(String).join("\n");
    expect(sumText(full)).toMatch(/Blocked on Safety - Action: not in this pull — Blocked on Safety is read only by "MCP Only" \(MCP\) · "Non-MCP Blocked on Safety" \(non-MCP\)/);
    const wds = LIVE_DATASETS.waitlisted_retrigger;
    const wl = parse([row({ AdID: "sample-store.example", Status: "Waitlisted" })], { population: wds.population, datasetLabel: wds.label, retriggerStates: wds.statuses });
    const wlb = XLSX.read(await buildOutputExcel(wl, null), { type: "buffer" });
    expect(wlb.SheetNames.filter(n => /Blocked on (Safety|Merchant) - Action/.test(n))).toEqual([]);
    expect(sumText(wlb)).toMatch(/Blocked on Merchant - Action: not in this pull — Blocked on Merchant is read only by "MCP Only" \(MCP\) · "Non-MCP Blocked on Merchant" \(non-MCP\)/);
    // 2026-12-28: MCP Only (every MCP state) writes BOTH Action sheets for its MCP merchants
    const mcp = LIVE_DATASETS.mcp;
    const mw = XLSX.read(await buildOutputExcel(parse(ROWS, { population: mcp.population, datasetLabel: mcp.label }), null), { type: "buffer" });
    expect(mw.SheetNames).toEqual(expect.arrayContaining(["Blocked on Safety - Action", "Blocked on Merchant - Action"]));
    for (const [key, own, other] of [["blocked_safety_all", "Blocked on Safety", "Blocked on Merchant"], ["blocked_merchant_all", "Blocked on Merchant", "Blocked on Safety"],
      ["blocked_safety_nonmcp", "Blocked on Safety", "Blocked on Merchant"], ["blocked_merchant_nonmcp", "Blocked on Merchant", "Blocked on Safety"]] as const) {
      const ds = LIVE_DATASETS[key];
      const p = parse(ROWS.filter(r => r.Status === own), { population: ds.population, datasetLabel: ds.label, retriggerStates: ds.statuses });
      const wb = XLSX.read(await buildOutputExcel(p, null), { type: "buffer" });
      expect(wb.SheetNames).toContain(`${own} - Action`);
      expect(wb.SheetNames).not.toContain(`${other} - Action`);
      if (own === "Blocked on Safety") {
        const aoa = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets["Blocked on Safety - Action"], { header: 1 });
        expect(aoa.slice(3).map(r => String(r[0]))).toContain("sample-store.example");
      }
    }
    const ds = LIVE_DATASETS.blocked_merchant_all;
    const empty = XLSX.read(await buildOutputExcel(parse([row({ AdID: "x", Status: "Blocked on Merchant", IsJSEnabled: "False" })].slice(0, 1),
      { population: ds.population, datasetLabel: ds.label, retriggerStates: ds.statuses }), null), { type: "buffer" });
    expect(empty.SheetNames).toContain("Blocked on Merchant - Action");
  });
});

// 2026-12-18 (ops): the two Blocked states are read ONLY by their own pulls (both experiences). Processing/MT keeps Bug
// Fixing; Waitlisted has no side slice; both say where the Blocked states went.
test("Blocked on Safety / Merchant: MCP Only reads the MCP ones, the non-MCP pulls the rest; Waitlisted has no side slice", () => {
  const pa = LIVE_DATASETS.processing_all;
  expect(pa.statuses).toContain("Bug Fixing");
  expect(pa.statuses).not.toContain("Blocked on Merchant");
  expect(pa.statuses).not.toContain("Blocked on Safety");
  const w = LIVE_DATASETS.waitlisted_retrigger;
  expect(w.sideStatuses).toBeUndefined();
  expect(datasetFilters(w).some(f => decodeURIComponent(f).includes("Blocked"))).toBe(false);
  for (const d of [pa, w]) expect(d.population).toMatch(/Blocked on Safety \/ Blocked on Merchant are not in this pull — each has its own pull/);
  // 2026-12-28 (ops): among the DAILY pulls, MCP Only (every MCP state but SU / MU) + the one non-MCP pull of each state
  const readers = (st: string) => Object.entries(LIVE_DATASETS).filter(([, d]) => d.daily && (readStatesOf(d)?.(st)
    ?? [...(d.statuses ?? []), ...(d.sideStatuses ?? [])].includes(st))).map(([k]) => k);
  expect(readers("Blocked on Safety")).toEqual(["mcp", "blocked_safety_nonmcp"]);
  expect(readers("Blocked on Merchant")).toEqual(["mcp", "blocked_merchant_nonmcp"]);
  for (const k of ["blocked_safety_nonmcp", "blocked_merchant_nonmcp"] as const) expect(LIVE_DATASETS[k].excludeMcp).toBe(true);
  for (const k of ["blocked_safety_all", "blocked_merchant_all"] as const) {
    expect(LIVE_DATASETS[k].experience).toBeUndefined();   // BOTH experiences — no Blocked merchant drops out of view
    expect(LIVE_DATASETS[k].baseFilter).toBeUndefined();
  }
});

test("main scope: the three states are in; Blocked on Safety skips the safety gate (counted); the guardrail default is unchanged", async () => {
  const p = parse([
    row({ AdID: "bos-unsafe", SafetyCheckStatus: "Unsafe" }),
    row({ AdID: "bom", Status: "Blocked on Merchant" }),
    row({ AdID: "bug", Status: "Bug Fixing" }),
    row({ AdID: "bom-unsafe", Status: "Blocked on Merchant", SafetyCheckStatus: "Unsafe" }),   // only BoS skips the gate
    row({ AdID: "pend", Status: "Pending Analysis" }),
  ]);
  expect(p.inScopeAdIds.sort()).toEqual(["bom", "bos-unsafe", "bug"]);
  expect(p.safetyGateSkipped.map(r => r.AdID)).toEqual(["bos-unsafe"]);
  expect(p.safetyExcluded.map(r => r.AdID)).toEqual(["bom-unsafe"]);
  expect(p.outOfScope.map(r => r.AdID)).toEqual(["pend"]);
  const text = (XLSX.utils.sheet_to_json(XLSX.read(await buildOutputExcel(p, null), { type: "buffer" }).Sheets["Summary"], { header: 1 }) as unknown[][])
    .flat().map(String).join("\n");
  expect(text).toMatch(/Blocked on Safety, not Safe — KEPT in scope/);
  const { DEFAULT_PRIORITIES } = await import("../tools/modules/retrigger-policy");
  expect(DEFAULT_PRIORITIES).toEqual([1, 2, 3]);   // visible, writes opt-in
});

// Live MCP run 2026-12-09: Index carried 156 Blocked on Merchant / 59 Bug Fixing / 33 Blocked on
// Safety in-scope rows, but Step Matrix had none — it filtered on its own typed state list.
// 2026-12-29 (ops): Blocked on Merchant / Safety are OFF the Step Matrix — their steps fail until the merchant fixes their side.
test("Step Matrix covers every main-scope state but the two Blocked ones (Flighting and Bug Fixing included)", async () => {
  const states = ["Flighting", "Blocked on Merchant", "Blocked on Safety", "Bug Fixing"];
  const rows = states.map((Status, i) => row({ AdID: `s${i}`, Status, IsJSEnabled: "True" }));
  const pi = states.map((_, i) => ({
    adID: `s${i}`, verdict: "ok", statusLabel: "", errorDetails: "", failedSteps: [], skippedSteps: [],
    missingRequired: [], allSteps: [], readinessEnrichmentStatus: "", discussionRead: true,
  } as unknown as PiRow));
  const wb = XLSX.read(await buildOutputExcel(parse(rows), pi), { type: "buffer" });
  const got = (XLSX.utils.sheet_to_json<Record<string, string>>(wb.Sheets["Step Matrix"], { range: 0 }) as Record<string, string>[])
    .map(r => r.State).filter(Boolean);
  for (const s of ["Flighting", "Bug Fixing"]) expect(got, s).toContain(s);
  for (const s of ["Blocked on Merchant", "Blocked on Safety"]) expect(got, s).not.toContain(s);
});

// 2026-12-10, ops: Bug Fixing is main scope, so the FULL export carries its worklist too —
// in-scope Bug Fixing rows only, right after the two Blocked '… - Action' sheets.
test("the full export carries the Bug Fixing Worklist — Bug Fixing rows only, placed in WORK by EXPORT_TAB_GROUPS", async () => {
  const p = parse([
    row({ AdID: "bug-1", Status: "Bug Fixing", IsJSEnabled: "True" }),
    row({ AdID: "bom-1", Status: "Blocked on Merchant", IsJSEnabled: "True" }),
    row({ AdID: "bug-ne", Status: "Bug Fixing", CosmosMetadata: cosmos({ isEligible: "NotEligible", status: "Onboarded" }) }),
  ]);
  const wb = XLSX.read(await buildOutputExcel(p, []), { type: "buffer" });
  const i = wb.SheetNames.indexOf("Bug Fixing Worklist");
  expect(i).toBeGreaterThan(0);
  expect(wb.SheetNames[i - 1]).toBe("No Analytics Project");
  const ids = XLSX.utils.sheet_to_json<Record<string, string>>(wb.Sheets["Bug Fixing Worklist"]).map(r => r.adID);
  expect(ids).toEqual(["bug-1"]);   // not Blocked on Merchant, not a not-Eligible Bug Fixing row
  const sum = (XLSX.utils.sheet_to_json(wb.Sheets["Summary"], { header: 1 }) as unknown[][]).flat().map(String).join("\n");
  expect(sum).toContain("BUG FIXING WORKLIST");
});

// 2026-12-10 (anchor bd5044): JS blank, but the onboarding payload names a merchant-side reason ⇒ REMAINS.
test("a block reason in the onboarding payload outranks a blank JS flag", () => {
  const base = { onboardingRead: true, discussionRead: true, discussionReason: "", cosmosStatus: "Onboarding" };
  expect(merchantBlockAction({ ...base, js: "", onboardingReason: "Shopify app token expired or revoked" }).action).toBe("remains_onboarding");
  expect(merchantBlockAction({ ...base, js: "", onboardingReason: "" }).action).toBe("unknown");
  expect(merchantBlockAction({ ...base, js: "false", onboardingReason: "x" }).action).toBe("stays_js_off");
});

// 2026-12-10, ops: "for JS unknown we need to check accessibility — most are not accessible, so I
// move them to Store Unavailable". The browser verdict decides the move on the JS Unknown sheet.
test("JS Unknown: browser-confirmed DOWN ⇒ MOVE to Store Unavailable, first; not probed says so", async () => {
  const { setJsUnknownProbes, jsUnknownProbeTargets } = await import("../tools/modules/mcp-validation");
  const p = parse([
    row({ AdID: "sample-store.example", Status: "Shipped", IsJSEnabled: "Unknown" }),
    row({ AdID: "sample-store.example", Status: "Shipped", IsJSEnabled: "" }),
    row({ AdID: "sample-store.example", Status: "Shipped", IsJSEnabled: "" }),
    row({ AdID: "sample-store.example", Status: "Shipped", IsJSEnabled: "True" }),
  ]);
  const pi = ["down", "up", "unprobed", "js-on"].map(a => ({
    adID: `${a}.myshopify.com`, verdict: "ok", statusLabel: "", errorDetails: "", failedSteps: [], skippedSteps: [],
    missingRequired: [], allSteps: [], readinessEnrichmentStatus: "", discussionRead: true,
  } as unknown as PiRow));
  expect(jsUnknownProbeTargets(p, pi).map(t => t.adID).sort()).toEqual(["sample-store.example", "sample-store.example", "sample-store.example"]);
  const pr = (verdict: string) => ({ verdict, reason: verdict === "INACCESSIBLE" ? "DNS does not resolve" : "", probedAt: "2026-12-10T09:00:00Z" });
  setJsUnknownProbes(p, new Map([["sample-store.example", pr("INACCESSIBLE")], ["sample-store.example", pr("ACCESSIBLE")]]) as never);
  const wb = XLSX.read(await buildOutputExcel(p, pi), { type: "buffer" });
  const rows = XLSX.utils.sheet_to_json<Record<string, string>>(XLSX.utils.aoa_to_sheet(readSheetPart(wb, "JS Unknown"))).filter(r => r.adID);
  expect(rows[0].adID).toBe("sample-store.example");
  expect(rows[0]["Recommended Move"]).toMatch(/^MOVE to Store Unavailable — browser CONFIRMED down 2026-12-10/);
  expect(rows.find(r => r.adID === "sample-store.example")!["Recommended Move"]).toMatch(/^Site UP — /);
  expect(rows.find(r => r.adID === "sample-store.example")!["Browser Verdict"]).toMatch(/NOT PROBED \(UNKNOWN\)/);
  setJsUnknownProbes(p, null);
});

// 2026-12-18: an upload has no pull of its own — a Blocked row is carved out like a live pull's (counted, never dropped);
// an upload of only Blocked rows names the pull to run instead.
test("an uploaded workbook: Blocked rows are carved out and counted; all-Blocked names the pulls", async () => {
  const { parseAndCategorize } = await import("../tools/modules/mcp-validation");
  const buf = (rows: Row[]) => { const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), "Index");
    return XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer; };
  const p = parseAndCategorize(buf([row({ AdID: "sample-store.example" }), row({ AdID: "sample-store.example", Status: "Blocked on Merchant" }),
    row({ AdID: "sample-store.example", Status: "Processing" })]));
  expect((p.stateExcluded ?? []).map(r => r.AdID).sort()).toEqual(["sample-store.example", "sample-store.example"]);
  expect(p.allRows.map(r => r.AdID)).toEqual(["sample-store.example"]);
  expect(() => parseAndCategorize(buf([row({ AdID: "sample-store.example" })])))
    .toThrow(/read only by their own pulls\. Run "MCP Only" \(MCP\) or "Non-MCP Blocked on Safety" \/ "Non-MCP Blocked on Merchant" \(non-MCP\)/);
});

// 2026-12-18 UX review of the export: the Blocked pulls opened on Retrigger Now (tab 11 was their worklist) and told the
// operator to use "segment 'Waitlisted' with P5 ticked"; the full export put its Summary LAST; MCP Only printed 0 for the
// Merchant Testing / Processing test blocks it never reads.
test("export UX: a Blocked pull opens on its Action tab with its own write path; full export: Summary second, unread states NOT READ", async () => {
  const sum = (wb: XLSX.WorkBook) => (XLSX.utils.sheet_to_json(wb.Sheets["Summary"], { header: 1 }) as unknown[][]).flat().map(String).join("\n");
  for (const [key, own, path] of [
    ["blocked_safety_all", "Blocked on Safety - Action", /segment 'Blocked on Safety' with P4 ticked/],
    ["blocked_merchant_all", "Blocked on Merchant - Action", /none — Blocked on Merchant is not retriggered/]] as const) {
    const ds = LIVE_DATASETS[key];
    const st = own.replace(" - Action", "");
    const p = parse([row({ AdID: "sample-store.example", Status: st, IsJSEnabled: "False" })], { population: ds.population, datasetLabel: ds.label, retriggerStates: ds.statuses });
    const wb = XLSX.read(await buildOutputExcel(p, null), { type: "buffer" });
    expect(wb.SheetNames.slice(0, 2)).toEqual(["Summary", own]);
    expect(sum(wb)).toMatch(path);
    expect(sum(wb)).not.toMatch(/segment 'Waitlisted'/);
  }
  const pi = [{ adID: "sample-store.example", verdict: "ok", statusLabel: "", errorDetails: "", failedSteps: [], skippedSteps: [], missingRequired: [],
    allSteps: [], readinessEnrichmentStatus: "", discussionRead: true } as unknown as PiRow];
  // A pull that does not read a state prints NOT READ and names the pulls that do (MCP Only reads both since 2026-12-28).
  const np = LIVE_DATASETS.nonmcp_processing;
  const full = XLSX.read(await buildOutputExcel(parse([row({ AdID: "sample-store.example", Status: "Processing" })], { population: np.population, datasetLabel: np.label }), pi), { type: "buffer" });
  expect(full.SheetNames.slice(0, 2)).toEqual(["Visual Summary", "Summary"]);
  const vs = XLSX.utils.sheet_to_json<unknown[]>(full.Sheets["Visual Summary"], { header: 1 });
  const mt = vs.find(r => r[0] === "TEST — Merchant Testing")!;
  expect(mt[1]).toBe("NOT READ");
  expect(String(mt[2])).toMatch(/run "MCP Only" \(MCP\) or "Non-MCP Merchant Testing" \(non-MCP\)/);
  expect(vs.find(r => r[0] === "TEST — Processing")?.[1]).not.toBe("NOT READ");
  expect(vs.flat().map(String).join("\n")).not.toMatch(/'Test Failed V1\/V2' sheets/);
});
