/**
 * tests/next-reread-rerun.spec.ts — ops, 2026-12-17 (items 5, 6, 8 of the UX review):
 *   5. RE-RUN TEST outside Bug Fixing: bugFixAction's RE-RUN TEST verdict in any state but the two Blocked ones gets the
 *      "Trigger the tests" card (it used to be Bug Fixing only; the rest sat on a read-only "re-run by hand" list).
 *   6. "Re-read these merchants": a card's Re-read button re-reads just its merchants — the list row and the per-merchant
 *      reads — and replaces only their rows. No journal, no issue snapshot: a re-read is not a run.
 *   8. A blank IsJSEnabled is answered by that fresh read when the portal now has it; still blank stays UNKNOWN (§0).
 *      The STATE is reported, never written (only a pull re-scopes).
 */
import { test, expect } from "@playwright/test";
import * as fs from "fs";
import path from "path";
import { pathToFileURL } from "url";
import { rerunTestStateGate } from "../tools/modules/fix-manual-rules";
import { applyListReread, mergeRereadRows, buildFixQueue, categorize, portalJsFlag, REREAD_MAX, type ParsedResult } from "../tools/modules/mcp-validation";
import type { PiRow, StepIssue } from "../tools/modules/product-index";

type Row = Record<string, string>;
const row = (o: Partial<Row> & { AdID: string }): Row => ({
  Status: "Merchant Testing", Experience: "MCP", Platform: "Shopify", ReadinessRead: "Yes",
  CosmosMetadata: JSON.stringify({ isEligible: "Eligible", status: "Onboarded", clarityProjectId: "p1" }), SafetyCheckStatus: "Safe",
  EnrichmentStage2Status: "Completed", IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True", IsJSEnabled: "True", ...o,
});
const parse = (rows: Row[]): ParsedResult => categorize(rows, { sheetName: "Index", sheetNames: ["Index"], reupload: false });
const pi = (adID: string, o: Partial<PiRow> = {}): PiRow => ({
  adID, verdict: "pass", statusLabel: "Completed", errorDetails: "", failedSteps: [] as StepIssue[], skippedSteps: [], missingRequired: [],
  allSteps: [], readinessEnrichmentStatus: "Completed", enrichmentStage2Status: "Completed", discussionRead: true,
  manualTriggers: [], webhookVerdict: "registered", ...o,
} as PiRow);
const importEsm = new Function("u", "return import(u)") as (u: string) => Promise<any>;
const APP = path.join(__dirname, "..", "tools", "public", "app");

// ── 5. RE-RUN TEST outside Bug Fixing ─────────────────────────────────────────

test("rerunTestStateGate: any state but Blocked; blank is UNKNOWN", () => {
  for (const st of ["Bug Fixing", "Merchant Testing", "Shipped", "Processing", "Flighting"]) expect(rerunTestStateGate(st).ok, st).toBe(true);
  expect(rerunTestStateGate("Blocked on Merchant")).toMatchObject({ ok: false, code: "moved" });
  expect(rerunTestStateGate("blocked on safety")).toMatchObject({ ok: false, code: "moved" });
  expect(rerunTestStateGate("")).toMatchObject({ ok: false, code: "unread" });
});

test("buildFixQueue: a Merchant Testing test that failed, with a fix after it → the Trigger the tests card, not the read-only list", async () => {
  const MT = "sample-store.example", MT2 = "sample-store.example";
  const failedAt = "2026-12-10T00:00:00Z", fixAt = "2026-12-12T00:00:00Z";
  const P = parse([row({ AdID: MT }), row({ AdID: MT2 })]);
  const q = buildFixQueue(P, [
    // RE-RUN TEST: a manual fix (Discussion) after the failing test.
    pi(MT, { testStatus: "fail", testFinishedAt: failedAt, manualTriggers: [{ at: fixAt, step: "MetadataUpdate", text: "MetadataUpdate triggered manually" }] } as Partial<PiRow>),
    // FIX TEST: failed after the last fix, green — stays on the read-only list.
    pi(MT2, { testStatus: "fail", testFinishedAt: failedAt } as Partial<PiRow>),
  ]);
  const byAction = new Map(q.retest.map(r => [r.adID, r.action]));
  expect(byAction.get(MT)).toMatch(/^RE-RUN TEST/);
  expect(byAction.get(MT2)).not.toMatch(/^RE-RUN TEST/);
  expect(q.manual.filter(m => m.action === "rerun_test").map(m => [m.adID, m.state])).toEqual([[MT, "Merchant Testing"]]);
  const b = (await importEsm(pathToFileURL(path.join(APP, "board.mjs")).href)).boardFrom({ loaded: true, indexed: true, ...q });
  expect(b.review.find((c: { id: string }) => c.id === "manual:rerun_test")?.count).toBe(1);
  const byHand = b.person.find((c: { id: string }) => c.id === "retest");
  expect((byHand?.items ?? []).map((i: { adID: string }) => i.adID)).toEqual([MT2]);   // never on both
});

// ── 6 + 8. Re-read these merchants ───────────────────────────────────────────

test("applyListReread: IsJSEnabled refreshed (blank → answered, still blank stays UNKNOWN); state reported, never written", () => {
  const P = parse([
    row({ AdID: "sample-store.example", Status: "Blocked on Merchant", IsJSEnabled: "" }),
    row({ AdID: "sample-store.example", Status: "Blocked on Merchant", IsJSEnabled: "" }),
    row({ AdID: "sample-store.example", Status: "Processing" }),
  ]);
  const fresh = new Map<string, Record<string, unknown>>([
    ["sample-store.example", { Status: "Blocked on Merchant", IsJSEnabled: false }],
    ["sample-store.example", { Status: "Blocked on Merchant", IsJSEnabled: null }],
    ["sample-store.example", { Status: "Merchant Testing", IsJSEnabled: true }],
  ]);
  const notes = applyListReread(P, ["sample-store.example", "sample-store.example", "sample-store.example", "sample-store.example"], fresh);
  const by = new Map(notes.map(n => [n.adID, n]));
  expect(by.get("sample-store.example")!.js).toBe("IsJSEnabled blank (UNKNOWN) → false");
  expect(by.get("sample-store.example")!.js).toBe("IsJSEnabled blank (UNKNOWN) (unchanged)");
  expect(by.get("sample-store.example")!.list).toMatch(/state changed Processing → Merchant Testing — not applied/);
  expect(by.get("sample-store.example")!.list).toMatch(/not found in the portal list — UNKNOWN/);
  // Written back: the JS flag only; the state stays as pulled.
  const rowOf = (a: string) => P.allRows.find(r => r.AdID === a)!;
  expect(portalJsFlag(rowOf("sample-store.example"))).toBe("false");
  expect(portalJsFlag(rowOf("sample-store.example"))).toBe("");
  expect(rowOf("sample-store.example").Status).toBe("Processing");
  // The list not read at all: nothing written, UNKNOWN said.
  expect(applyListReread(P, ["sample-store.example"], null)[0]).toMatchObject({ list: expect.stringMatching(/not read — UNKNOWN/), js: "not re-read" });
});

test("a blank JS flag the re-read answers changes the Blocked on Merchant answer (UNKNOWN → decided)", () => {
  const P = parse([row({ AdID: "sample-store.example", Status: "Blocked on Merchant", IsJSEnabled: "" })]);
  const before = buildFixQueue(P, [pi("sample-store.example")]);
  // A blank flag is the JS Unknown card since 2026-12-29 (#232) — same UNKNOWN, its own name.
  expect(before.notices.some(n => n.adID === "sample-store.example" && n.card === "bom_js_unknown")).toBe(true);
  applyListReread(P, ["sample-store.example"], new Map([["sample-store.example", { Status: "Blocked on Merchant", IsJSEnabled: false }]]));
  const after = buildFixQueue(P, [pi("sample-store.example")]);
  expect(after.notices.some(n => n.adID === "sample-store.example" && /^bom_(js_)?unknown$/.test(n.card))).toBe(false);
});

test("mergeRereadRows: only the re-read rows are replaced, order kept", () => {
  const a = pi("a"), b = pi("b"), c = pi("c");
  const b2 = pi("B", { statusLabel: "fresh" });
  const out = mergeRereadRows([a, b, c], [b2]);
  expect(out.map(r => r.adID)).toEqual(["a", "B", "c"]);
  expect(out[1].statusLabel).toBe("fresh");
  expect(out[0]).toBe(a);
});

test("the re-read is wired: route capped, read-only, no journal / snapshot; the app's Re-read re-reads the card's merchants", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "tools", "modules", "mcp-validation.ts"), "utf8");
  expect(REREAD_MAX).toBe(100);
  const fn = src.slice(src.indexOf("function startReread"), src.indexOf("let lastReread"));
  expect(fn).toMatch(/applyListReread\(target, ids, fresh\)/);
  expect(fn).toMatch(/mergeRereadRows\(piResults, got\.results\)/);
  expect(fn).not.toMatch(/recordJournal|writeIssueSnap|snapshotRoster|launchIndexRun|takeReview|page\.request\.fetch\([^)]*method: "POST"/);
  expect(src).toMatch(/pathname === "\/mcp\/reread"\) \{\s*\r?\n\s*let body/);
  const hm = fs.readFileSync(path.join(__dirname, "..", "tools", "modules", "hub-mode.ts"), "utf8");
  expect(hm).toContain('mcp-validation.ts :: pathname === \\"/mcp/reread\\"');
  const app = fs.readFileSync(path.join(APP, "app.js"), "utf8");
  expect(app).toMatch(/rereadMerchants\(ids\)/);
  expect(app).toMatch(/REREAD_CARDS = new Set\(\["note:bom_unknown", "note:bom_js_unknown", "note:real_unsafe_review", "note:jsu_review"\]\)/);
  const w = fs.readFileSync(path.join(APP, "writes.mjs"), "utf8");
  expect(w).toMatch(/export const rereadMerchants = ids => post\("\/mcp\/reread", \{ adIds: ids \}\);/);
});
