/**
 * Enrichment Not Started (2026-11-10, ops): "Not Started / Missing AdvertiserEnrichmentConfig —
 * index or enrichment? They blame each other; they may show Skipped / already in summary but
 * readiness is not green." `enrichmentStallOf()` names the side from both sides' evidence.
 *
 * Rule: OPERATING-RULES.md §4 "Enrichment Not Started — index or enrichment?". Module:
 * tools/modules/product-index.ts enrichmentStallOf(piRow, readinessEnrichment, state), which
 * answers a side: INDEX (upstream — checked first) · ENRICHMENT · EXPECTED (not live yet) ·
 * UNKNOWN (not indexed / payload or Discussion unread — never given a side). AEC =
 * AdvertiserEnrichmentConfig. The sheet was folded into Enrichment Issues on 2026-12-02.
 * Pure logic plus one workbook build. Run with: npm run test:unit
 */
import { test, expect } from "@playwright/test";
import * as XLSX from "xlsx";
import { enrichmentStallOf, type PiRow } from "../tools/modules/product-index";
import { categorize, buildOutputExcel, partSheet } from "../tools/modules/mcp-validation";

// Default PiRow: index read and clean, Discussion read, readiness NotStarted, no rollout applied.
const pi = (o: Partial<PiRow> = {}): PiRow => ({
  adID: "sample-store.example", verdict: "pass", statusLabel: "", errorDetails: "",
  missingRequired: [], enrichSkips: [], discussionRead: true, readinessEnrichmentStatus: "NotStarted",
  rollout: [], ...o,
});
// One Discussion "Enrichment was skipped (reason: X)" event.
const skip = (reason: string) => ({ reason, ts: "2026-11-09T10:00:00Z", text: `Enrichment was skipped (reason: ${reason})` });

// Who is listed at all: a green (Completed) or still-running readiness is not a stall; Not
// Started, Missing, a missing AEC or an already-in-summary skip is.
test("membership: green readiness is never listed; Not Started / AEC / already-in-summary are", () => {
  expect(enrichmentStallOf(pi({ missingRequired: ["AdvertiserEnrichmentConfig"] }), "Completed", "Shipped")).toBeNull();
  expect(enrichmentStallOf(pi(), "InProgress", "Shipped")).toBeNull();
  expect(enrichmentStallOf(pi({ missingRequired: ["AdvertiserEnrichmentConfig"] }), "InProgress", "Shipped")?.side).toBe("ENRICHMENT");
  expect(enrichmentStallOf(pi({ enrichSkips: [skip("enrichment_already_in_summary")] }), "Failed", "Shipped")?.side).toBe("ENRICHMENT");
  expect(enrichmentStallOf(pi(), "Missing", "Shipped")).not.toBeNull();
});

// A failed index outranks the missing AEC; the index error is the evidence. A MISSING
// ProductIndexCreation step is the index side too.
test("INDEX side: index not built or index step missing outranks a missing AEC", () => {
  const f = enrichmentStallOf(pi({ verdict: "failed", errorDetails: "VectorIndex capacity", missingRequired: ["AdvertiserEnrichmentConfig"] }), "Missing", "Shipped")!;
  expect(f.side).toBe("INDEX");
  expect(f.aec).toBe("MISSING");
  expect(f.evidence).toBe("VectorIndex capacity");
  expect(enrichmentStallOf(pi({ missingRequired: ["ProductIndexCreation"] }), "Missing", "Shipped")!.side).toBe("INDEX");
});

// Index fine: missing AEC / already-in-summary vs non-green readiness / never started all point at
// enrichment. The split("(") mimics stripping a portal "(detail)" suffix.
test("ENRICHMENT side: index built + AEC missing / already in summary / never started", () => {
  const a = enrichmentStallOf(pi({ missingRequired: ["AdvertiserEnrichmentConfig (detail)".split("(")[0].trim()] }), "Missing", "Merchant Testing")!;
  expect(a.side).toBe("ENRICHMENT");
  expect(a.why).toMatch(/AdvertiserEnrichmentConfig/);
  const s = enrichmentStallOf(pi({ enrichSkips: [skip("enrichment_already_in_summary")] }), "Missing", "Shipped")!;
  expect(s.why).toMatch(/already_in_summary.*disagree/);
  expect(s.inSummarySkips).toBe(1);
  expect(enrichmentStallOf(pi(), "Missing", "Shipped")!.why).toMatch(/never started/);
});

// Before Live (Processing) Missing is EXPECTED — unless a rollout > 0 was applied, which makes the
// merchant live whatever its state reads. Every unread input yields UNKNOWN; an undefined
// missingRequired makes the AEC column UNKNOWN rather than "present".
test("EXPECTED before live; UNKNOWN is never given a side", () => {
  expect(enrichmentStallOf(pi(), "Missing", "Processing")!.side).toBe("EXPECTED");
  // rollout applied > 0 ⇒ live, whatever the state reads
  expect(enrichmentStallOf(pi({ rollout: [{ kind: "applied", percent: 100, at: "", text: "" } as never] }), "Missing", "Merchant Testing")!.side).toBe("ENRICHMENT");
  expect(enrichmentStallOf(undefined, "Missing", "Shipped")!.side).toBe("UNKNOWN");
  expect(enrichmentStallOf(pi({ verdict: "fetch_error" }), "Missing", "Shipped")!.side).toBe("UNKNOWN");
  expect(enrichmentStallOf(pi({ discussionRead: false }), "Missing", "Shipped")!.side).toBe("UNKNOWN");
  expect(enrichmentStallOf(pi({ missingRequired: undefined }), "Missing", "Shipped")!.aec).toMatch(/UNKNOWN/);
});

// 2026-12-02: the sheet was folded into "Enrichment Issues" (EnrichmentStage2 Issues part).
// Nothing may vanish: every not-started merchant carries its side on that part, and the
// Summary would name any that did not land there.
// Guards the 2026-12-02 fold: one ENRICHMENT and one INDEX merchant both carry their side on
// the EnrichmentStage2 Issues part, and the Summary's "NOT on 'Enrichment Issues'" warning is absent.
test("folded into Enrichment Issues: the side rides on every not-started row, none left off", async () => {
  const exportRow = (AdID: string) => ({
    AdID, Status: "Shipped", Experience: "MCP", CosmosMetadata: '{"isEligible":"Eligible"}', SafetyCheckStatus: "Safe",
    EnrichmentStage2Status: "NotStarted", IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True",
  });
  const ads = ["sample-store.example", "sample-store.example"];
  const result = categorize(ads.map(exportRow), { sheetName: "Index", sheetNames: ["Index"], reupload: false });
  const wb = XLSX.read(await buildOutputExcel(result, [
    pi({ adID: ads[0], missingRequired: ["AdvertiserEnrichmentConfig"] }),
    pi({ adID: ads[1], verdict: "failed", errorDetails: "VectorIndex capacity", missingRequired: ["AdvertiserEnrichmentConfig"] }),
  ], null), { type: "buffer" });
  expect(wb.SheetNames).not.toContain("Enrichment Not Started");
  const rows = XLSX.utils.sheet_to_json<Record<string, string>>(partSheet(wb, "EnrichmentStage2 Issues"));
  const side = (ad: string) => rows.find(r => Object.values(r).includes(ad))?.["Not Started — Whose Side?"];
  expect(side(ads[0])).toBe("ENRICHMENT");
  expect(side(ads[1])).toBe("INDEX");
  const summary = XLSX.utils.sheet_to_json<unknown[]>(partSheet(wb, "Summary"), { header: 1, blankrows: false }).map(r => String(r[0] ?? ""));
  expect(summary.some(t => /NOT on 'Enrichment Issues'/.test(t))).toBe(false);
});

// P3 (2026-12-18): "Live Without Enrichment" — the Shipped / Flighting rows of the same enrichment lists, one per merchant,
// with age, side and discarded triggers; a merchant below Live is never on it; the Summary counts it by age.
test("Live Without Enrichment: Live only, oldest first, side and discarded triggers on the row; no time is UNKNOWN", async () => {
  const exportRow = (AdID: string, Status: string) => ({
    AdID, Status, Experience: "MCP", CosmosMetadata: '{"isEligible":"Eligible"}', SafetyCheckStatus: "Safe",
    EnrichmentStage2Status: "NotStarted", IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True",
  });
  const old = new Date(Date.now() - 40 * 86_400_000).toISOString();
  const result = categorize([exportRow("sample-store.example", "Shipped"), exportRow("sample-store.example", "Flighting"),
    exportRow("sample-store.example", "Merchant Testing")], { sheetName: "Index", sheetNames: ["Index"], reupload: false });
  const wb = XLSX.read(await buildOutputExcel(result, [
    pi({ adID: "sample-store.example", missingRequired: ["AdvertiserEnrichmentConfig"] }),
    pi({ adID: "sample-store.example", readinessEnrichmentAt: old, enrichSkips: [{ ...skip("already_triggered"), ts: old }],
      manualTriggers: [{ at: old, user: "jdoe", step: "Enrichment", text: "Enrichment triggered manually" }] } as Partial<PiRow>),
    pi({ adID: "sample-store.example" }),
  ], null), { type: "buffer" });
  const rows = XLSX.utils.sheet_to_json<Record<string, string | number>>(wb.Sheets["Live Without Enrichment"]);
  expect(rows.map(r => r.AdID)).toEqual(["sample-store.example", "sample-store.example"]);
  expect(rows[0]).toMatchObject({ "Days Without Enrichment": 40, Age: "> 30 d", "Triggers DISCARDED": 1, "Discarded — Sent By": "jdoe ×1" });
  expect(rows[1]).toMatchObject({ "Days Without Enrichment": "UNKNOWN", Age: "UNKNOWN (no timestamp)", "Whose Side?": "ENRICHMENT" });
  const summary = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets["Summary"], { header: 1, blankrows: false });
  const line = (re: RegExp) => summary.find(r => re.test(String(r[0] ?? "")))?.[1];
  expect(line(/^LIVE WITHOUT ENRICHMENT/)).toBe(2);
  expect(line(/^  > 30 d$/)).toBe(1);
  expect(line(/^  UNKNOWN \(no timestamp\)$/)).toBe(1);
});

// 2026-12-18 (live export): a Shipped row Queued for 107 days read "RUNNING". Past the stall window it is STALLED.
test("Live Without Enrichment: In Progress past the stall window is STALLED, never RUNNING", async () => {
  const old = new Date(Date.now() - 107 * 86_400_000).toISOString();
  const result = categorize([{ AdID: "sample-store.example", Status: "Shipped", Experience: "MCP", CosmosMetadata: '{"isEligible":"Eligible"}',
    SafetyCheckStatus: "Safe", EnrichmentStage2Status: "Queued", IsBrandVoiceEnabled: "True", IsClientConfigEnabled: "True" }],
    { sheetName: "Index", sheetNames: ["Index"], reupload: false });
  const wb = XLSX.read(await buildOutputExcel(result, [pi({ adID: "sample-store.example", readinessEnrichmentStatus: "Queued", readinessEnrichmentAt: old } as Partial<PiRow>)], null), { type: "buffer" });
  const [row] = XLSX.utils.sheet_to_json<Record<string, string | number>>(wb.Sheets["Live Without Enrichment"]);
  expect(row).toMatchObject({ EnrichmentStage2: "In Progress", "Days Without Enrichment": 107, "Whose Side?": "STALLED" });
  expect(String(row.Why)).toMatch(/^No movement for 107 d \(stall window 24 h\) — a stall, not a backlog/);
});
