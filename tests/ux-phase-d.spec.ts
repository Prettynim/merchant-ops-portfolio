/**
 * tests/ux-phase-d.spec.ts — Phase D of the 2026-12-19 fresh-eyes UX review: one display name per step, whose move
 * (chosen between existing rules, never a new verdict) and one time format.
 */
import { test, expect } from "@playwright/test";
import path from "path";
import { pathToFileURL } from "url";
import { stepDisplayName } from "../tools/modules/retrigger-plan";
import { mvWhoOf, mvWithTest } from "../tools/modules/mcp-validation";

const importEsm = new Function("u", "return import(u)") as (u: string) => Promise<any>;
const fmt = () => importEsm(pathToFileURL(path.join(__dirname, "..", "tools", "public", "app", "fmt.mjs")).href);

test("stepDisplayName: every portal spelling of a step reads as the walk's one name; an unknown name is kept as it is", () => {
  for (const n of ["MetadataUpdate", "Metadata Status Update", "metadata update", "MetadataStatusUpdate"]) expect(stepDisplayName(n)).toBe("Metadata Update");
  expect(stepDisplayName("MilvusProductIndexCreation")).toBe("VectorIndex Product Index");
  expect(stepDisplayName("CosmosDBOnboarding")).toBe("All Advertiser Configs");
  expect(stepDisplayName("Shop Policies Configuration")).toBe("Shop Policies Configuration");   // not guessed
  expect(stepDisplayName("")).toBe("");
});

test("mvWhoOf: fine · UNKNOWN · the Enrichment owner · OUR failed step → the platform owner · a merchant / store failure stays with you", () => {
  const v = (kind: any, tag: string, action = "") => ({ kind, tag, sentence: "s", action });
  expect(mvWhoOf(v("ok", "Nothing holds it"), undefined, "Shopify").who).toBe("fine");
  expect(mvWhoOf(v("neutral", "By design"), undefined, "Shopify").who).toBe("fine");
  expect(mvWhoOf(v("unk", "UNKNOWN"), undefined, "Shopify").who).toBe("unknown");
  const e = mvWhoOf(v("bad", "Enrichment", "Escalate to the Enrichment owner"), undefined, "Shopify");
  expect(e.who).toBe("team"); expect(e.owner).toMatch(/\(Enrichment\)$/);
  const pr = (msg: string) => ({ failedSteps: [{ stepName: "Product Ingestion", errorMessage: msg }], allSteps: [] }) as any;
  const ours = mvWhoOf(v("bad", "Step failed"), pr("System.OutOfMemoryException: Insufficient memory"), "Shopify");
  expect(ours.who).toBe("team"); expect(ours.owner).toMatch(/\(Shopify\)$/);
  expect(mvWhoOf(v("bad", "Step failed"), pr("401 Invalid API key or access token"), "Shopify").who).toBe("you");
  expect(mvWhoOf(v("warn", "Step missing", "Retrigger X"), undefined, "Shopify").who).toBe("you");
  // a platform with no owner names that, never a guess
  expect(mvWhoOf(v("bad", "Step failed"), pr("System.OutOfMemoryException"), "").owner).toMatch(/^UNKNOWN/);
});

test("mvWithTest: steps fine + a test that RAN and failed is 'Test failing', never Fine; JS-disabled never ran; a step problem keeps its move", () => {
  const fine = { who: "fine" as const, owner: "" };
  expect(mvWithTest(fine, { bucket: "Test Failed", jsDisabled: false } as any).who).toBe("test");
  expect(mvWithTest(fine, { bucket: "Test Failed", jsDisabled: true } as any).who).toBe("fine");
  expect(mvWithTest(fine, { bucket: "Test Passed", jsDisabled: false } as any).who).toBe("fine");
  expect(mvWithTest(fine, undefined).who).toBe("fine");
  expect(mvWithTest({ who: "you", owner: "" }, { bucket: "Test Failed", jsDisabled: false } as any).who).toBe("you");
});

test("fmt: one 24-hour format; another day carries its date; none is UNKNOWN", async () => {
  const { when, clock } = await fmt();
  const now = new Date(2026, 11, 19, 10, 0);
  expect(when(new Date(2026, 11, 19, 0, 13), now)).toBe("00:13");
  expect(when(new Date(2026, 11, 18, 23, 42), now)).toBe("Dec 18 23:42");
  expect(when(new Date(2025, 0, 2, 9, 5), now)).toBe("Jan 2 2025 09:05");
  expect(when("", now)).toBe("UNKNOWN");
  expect(when("not a time", now)).toBe("not a time");
  expect(clock(new Date(2026, 11, 19, 7, 3, 9), true)).toBe("07:03:09");
});
