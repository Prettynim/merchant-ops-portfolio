/**
 * tests/status-lanes.spec.ts — ops, 2026-12-17: Today's four status columns (laneModel, board.mjs) and "Product Index /
 * Collection Index need manual review" (a step chain never sends a VectorIndex build).
 */
import { test, expect } from "@playwright/test";
import * as fs from "fs";
import path from "path";
import { pathToFileURL } from "url";

const importEsm = new Function("u", "return import(u)") as (u: string) => Promise<any>;
const APP = path.join(__dirname, "..", "tools", "public", "app");
const B = () => importEsm(pathToFileURL(path.join(APP, "board.mjs")).href);
const now = Date.now(), iso = (ms: number) => new Date(ms).toISOString();

test("Not run · Running · Failed · Completed — each history row by its re-check; UNKNOWN on its own, never failed or done", async () => {
  const { laneModel } = await B();
  const row = (adID: string, verify: string, at = iso(now - 60 * 60_000), kind = "walk") => ({ kind, adID, what: "x", verify, at });
  const lm = laneModel({
    b: { review: [{ id: "walk", count: 3 }], person: [{ id: "note:bom_unknown", count: 2 }] }, other: null, fails: null,
    run: { chains: [{ adID: "c1", status: "done", steps: ["a"], fired: ["a"], log: [] }, { adID: "c2", status: "stopped", human: true, steps: ["a"], fired: [], log: [] },
      { adID: "c3", status: "waiting", steps: ["a", "b"], fired: ["a"], log: [] }] },
    hist: { rows: [row("a", "CLEARED — gone"), row("b", "STILL MISSING — x"), row("m", "NOT MOVED — y", undefined, "move"),
      row("t", "PENDING RESULT — later", undefined, "test_trigger"), row("u", ""), row("fresh", "", iso(now - 2 * 60_000))] },
    now });
  const ids = (k: string) => lm.lanes[k].map((c: { id: string }) => c.id);
  expect(ids("notrun")).toEqual(["walk", "note:bom_unknown"]);
  expect(lm.lanes.notrun.map((c: { src: string }) => c.src)).toEqual(["review", "person"]);
  expect(ids("running")).toEqual(expect.arrayContaining(["chains", "later:test_trigger"]));
  expect(ids("failed")).toEqual(expect.arrayContaining(["failed:walk", "failed:move", "unknown:walk", "chains:stopped"]));
  expect(ids("completed")).toEqual(["done:walk", "chains:done"]);
  // A row with no re-check yet, sent 2 min ago, is still Running — never UNKNOWN.
  const unk = lm.lanes.failed.find((c: { id: string }) => c.id === "unknown:walk");
  expect(unk.items.map((i: { adID: string }) => i.adID)).toEqual(["u"]);
  expect(unk.tone).toBe("unk");
  expect(lm.counts).toMatchObject({ toSend: 3, toDecide: 2, completed: 2 });
});

test("a step chain never sends a VectorIndex build — it stops before it and the merchant goes to the VectorIndex card", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "tools", "modules", "mcp-validation.ts"), "utf8");
  const tick = src.slice(src.indexOf("const item: FireItem = { adID: c.adID, key: d.next.key, action: d.next.action };"));
  expect(tick).toMatch(/if \(d\.next\.approval === "single" \|\| \/\^vectorindex\/i\.test\(item\.key\)\) \{/);
  expect(tick).toMatch(/const \[row\] = await fireWalk\(\[item\], new Set\(\), deps\);/);   // never VectorIndex-approved
  expect(src).not.toMatch(/fireWalk\(\[item\], new Set\(\[c\.adID\]\), deps\)/);
});

// 2026-12-28, ops: "it is bit confusing for these error came from MCP or other runs. can we make more clear or each pull
// reset it but it can be review with history." Today shows the LOADED pull's results; the other pulls' are one folded
// card, by pull, never deleted; a result with no pull recorded stays in view (UNKNOWN is never hidden).
test("results are scoped to the loaded pull; other pulls fold into one card by name; unrecorded stays in view", async () => {
  const { laneModel, batchFailureCard, otherPullsCard } = await B();
  const pullLabels = { mcp: "MCP Only", nonmcp_processing: "Non-MCP Processing" };
  const at = iso(now - 60 * 60_000);
  const hrow = (adID: string, verify: string, dataset?: string) => ({ kind: "walk", adID, what: "Retrigger ProductIngestion", verify, at, ...(dataset ? { dataset } : {}) });
  const hist = { pull: { key: "mcp", label: "MCP Only" }, pullLabels,
    rows: [hrow("m-bad", "STILL MISSING — x", "mcp"), hrow("p-bad", "FAILED NOW — y", "nonmcp_processing"), hrow("p-ok", "CLEARED — z", "nonmcp_processing"),
      hrow("old", "STILL MISSING — w")] };
  const run = { pull: { key: "mcp", label: "MCP Only" }, pullLabels, chains: [],
    run: { startedAt: at, dataset: "nonmcp_processing", rows: [{ adID: "p-fail", key: "ClientConfig", outcome: "failed", why: "portal answered HTTP 400: bad", at }] },
    runs: [{ startedAt: at, dataset: "mcp", rows: [{ adID: "m-fail", key: "ProductIngestion", outcome: "unread", why: "no answer", at }] }], moves: [] };
  const fails = batchFailureCard(run);
  expect(fails.items.map((i: { adID: string }) => i.adID)).toEqual(["m-fail"]);           // only the loaded pull's batch failures
  const lm = laneModel({ b: null, other: null, fails, run, hist, now });
  const failedIds = lm.lanes.failed.flatMap((c: { items?: { adID: string }[] }) => (c.items ?? []).map(i => i.adID));
  expect(failedIds).toEqual(expect.arrayContaining(["m-fail", "m-bad", "old"]));            // "old" has no pull recorded: kept in view
  const o = lm.lanes.failed.find((c: { id: string }) => c.id === "note:other_pulls");
  expect(o.title).toBe("From other pulls today: 2 to look at (2 Non-MCP Processing)");
  expect(o.items.map((i: { adID: string; text: string }) => i.adID).sort()).toEqual(["p-bad", "p-fail"]);
  expect(o.items[0].text).toMatch(/^\[Non-MCP Processing\] /);
  expect(o.detail).toMatch(/Today shows MCP Only\..* 1 more from other pulls went through/);
  expect(lm.lanes.completed.flatMap((c: { items?: { adID: string }[] }) => (c.items ?? []).map(i => i.adID))).not.toContain("p-ok");
  expect(lm.counts.failed).toBe(3);                                                        // the loaded pull's only
  // Nothing loaded ⇒ nothing is scoped away.
  expect(otherPullsCard({ ...run, pull: null }, { ...hist, pull: null })).toBeNull();
  expect(batchFailureCard({ ...run, pull: null }).items).toHaveLength(2);
});

// 2026-12-28, live (Script email, 20 merchants): the sheet read "0 sent · 20 not sent" with 11 SENT, and listed 6 ALREADY
// SENT. Ops: "already sent does not need to listed, it was filtering while sending right? only listed real failure".
test("Script email result: SENT and ALREADY SENT are counted, only what did not go out is listed", async () => {
  const { sendProgress, finishOf, finishLine } = await B();
  const at = iso(now - 60_000);
  const row = (adId: string, outcome: string, detail = "") => ({ adId, outcome, detail, at });
  const d = { script: { running: false, startedAt: at, rows: [row("a", "SENT", "Analytics Sent script emails"), row("b", "SENT"), row("c", "ALREADY SENT", "Analytics: Script email already sent for this adID"),
    row("f", "FAILED", "No admin users found for the given projectId"), row("u", "UNKNOWN", "page did not load")] } };
  const p = sendProgress({ kind: "script_send", at }, d, now);
  expect(p.rows.map((r: { adID: string }) => r.adID)).toEqual(["f", "u"]);
  expect(p.summary).toBe("2 sent · 1 already sent before (Analytics's record — not re-sent, not listed) · 2 not sent — listed below");
  expect(p.headline).toBe("Finished — 5 merchant(s): 2 sent, 2 not sent");
  expect(finishOf(p, "script_send")).toBe("attention");
  expect(finishLine("Send the Script email", p)).toBe(`Send the Script email — ${p.summary}`);
  const clean = sendProgress({ kind: "script_send", at }, { script: { running: false, startedAt: at, rows: [row("a", "SENT"), row("c", "ALREADY SENT")] } }, now);
  expect(clean.rows).toEqual([]);
  expect(finishOf(clean, "script_send")).toBe("clean");
});
