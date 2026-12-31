/**
 * tests/ux-brief.spec.ts — the short words of the 2026-12-19 UX review (ops: "too much wall of text … simple for who used
 * this tool first time, focus what to do"). briefIssue shortens a merchant's reason on a review sheet; BRIEF is the one
 * sentence per review kind. The full text is kept (Evidence / Technical details) — these only choose what shows first.
 */
import { test, expect } from "@playwright/test";
import path from "path";
import { pathToFileURL } from "url";
import { noDupPrefix } from "../tools/modules/mcp-validation";

const importEsm = new Function("u", "return import(u)") as (u: string) => Promise<any>;
const mod = () => importEsm(pathToFileURL(path.join(__dirname, "..", "tools", "public", "app", "writes.mjs")).href);

test("briefIssue: the first clause, at most two ' — ' parts — the ops examples", async () => {
  const { briefIssue } = await mod();
  expect(briefIssue("ProductIngestion — Test failed after one retrigger · 30-day refresh step 1 of 6 — Product Ingestion: no refresh on record — Product Ingestion first"))
    .toBe("ProductIngestion — Test failed after one retrigger");
  expect(briefIssue("Metadata Update — MetadataUpdate is still MISSING after an earlier trigger — sent again (not VectorIndex / Enrichment)"))
    .toBe("Metadata Update — MetadataUpdate is still MISSING after an earlier trigger");
  expect(briefIssue("Webhook Registration — 3 webhook topic(s) missing")).toBe("Webhook Registration — 3 webhook topic(s) missing");
});

test("briefIssue: long text is cut with …; an UNKNOWN is never cut away (§0)", async () => {
  const { briefIssue } = await mod();
  const long = briefIssue("x".repeat(200));
  expect(long.length).toBeLessThanOrEqual(88);
  expect(long.endsWith("…")).toBe(true);
  expect(briefIssue("Brand Voice — still missing · history UNKNOWN (Discussion unread)")).toBe("Brand Voice — still missing · UNKNOWN");
  expect(briefIssue("")).toBe("");
  expect(briefIssue(undefined)).toBe("");
});

test("BRIEF: one short sentence for every review kind — never the rule text", async () => {
  const { BRIEF } = await mod();
  for (const k of ["chain", "walk", "store", "readiness", "manual", "move", "pre_upload", "pre_submit", "script_send", "rfm_send"]) {
    expect([k, typeof BRIEF[k]]).toEqual([k, "string"]);
    expect([k, BRIEF[k].length <= 120]).toEqual([k, true]);
  }
});

// Phase A of the 2026-12-19 fresh-eyes review: "Enrichment Stage 2 status: Enrichment Stage 2 status: NotStarted".
test("noDupPrefix: a step name repeated by its own error text is said once; other text is untouched", () => {
  expect(noDupPrefix("Stops here — Enrichment Stage 2 status: Enrichment Stage 2 status: NotStarted")).toBe("Stops here — Enrichment Stage 2 status: NotStarted");
  expect(noDupPrefix("Enrichment Stage 2 status: Enrichment Stage 2 status: Failed")).toBe("Enrichment Stage 2 status: Failed");
  expect(noDupPrefix("Product Ingestion: HTTP 500: retry")).toBe("Product Ingestion: HTTP 500: retry");
});
