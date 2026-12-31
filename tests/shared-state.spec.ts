/**
 * Several operators, one shared OneDrive folder, no server (2026-12-14, ops — Nada / Alex).
 * shared-store.ts (own shard written, everyone's read), flow-lock.ts (one operator per workflow, one owner per
 * merchant), the per-workflow run journal and the per-operator Fix Queue state. Hermetic: temp folders only.
 */
import { test, expect } from "@playwright/test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { storeRead, storeWrite, storeFiles, shardPath, conflictCopies, sharedFolderCheck, operatorSlug } from "../tools/modules/shared-store";
import { ownerFlow, flowOfDataset, flowOfSegment, claimFlow, releaseFlow, lockHolder, flowSendGate, LOCK_STALE_MIN } from "../tools/modules/flow-lock";
import { readJournal, recordJournal } from "../tools/modules/run-journal";
import { saveFqState, loadFqState, teamFqStates, mergeFqStates, fqStateFile } from "../tools/modules/fix-history";
import { createReview, takeReview, setSendGate, type ReviewStore } from "../tools/modules/fix-review";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "shared-state-"));
const lenient = (t: string) => JSON.parse(t);
const listOnly = (t: string) => { const v = JSON.parse(t); if (!Array.isArray(v)) throw new Error("not a list"); return v; };

test.describe("STORE — each operator writes only their own file; every read merges the team", () => {
  test("array log: A and B each append, both see both, neither file holds the other's entries", () => {
    const d = tmp(), f = path.join(d, "retrigger-ledger.json");
    fs.writeFileSync(f, JSON.stringify([{ adID: "old", ts: "2026-12-01T00:00:00Z" }]));   // before the switch
    const a = (storeRead(f, "array", lenient, "alex") ?? []) as unknown[];
    storeWrite(f, "array", [...a, { adID: "x", ts: "2026-12-14T10:00:00Z", by: "alex" }], lenient, "alex");
    const b = (storeRead(f, "array", lenient, "nada") ?? []) as unknown[];
    expect(b).toHaveLength(2);                                                                // nada sees alex's send
    storeWrite(f, "array", [...b, { adID: "y", ts: "2026-12-14T09:00:00Z", by: "nada" }], lenient, "nada");
    const all = storeRead(f, "array", lenient, "alex") as { adID: string }[];
    expect(all.map(e => e.adID)).toEqual(["old", "y", "x"]);                                 // one log, in time order
    expect(JSON.parse(fs.readFileSync(shardPath(f, "alex"), "utf8")).map((e: { adID: string }) => e.adID)).toEqual(["x"]);
    expect(JSON.parse(fs.readFileSync(shardPath(f, "nada"), "utf8")).map((e: { adID: string }) => e.adID)).toEqual(["y"]);
    expect(JSON.parse(fs.readFileSync(f, "utf8"))).toHaveLength(1);                           // the old file is never rewritten
    expect(storeFiles(f, "alex").map(x => path.basename(x))).toEqual(["retrigger-ledger.json", "sample@example.invalid", "sample@example.invalid"]);
  });

  test("array log: a stale in-run snapshot never drops a teammate's entry", () => {
    const d = tmp(), f = path.join(d, "hub-runs.json");
    const snap = (storeRead(f, "array", lenient, "alex") ?? []) as unknown[];               // alex's run starts
    storeWrite(f, "array", [{ runId: "n1", ts: "2026-12-14T09:00:00Z" }], lenient, "nada");    // nada writes meanwhile
    storeWrite(f, "array", [...snap, { runId: "a1", ts: "2026-12-14T10:00:00Z" }], lenient, "alex");
    expect((storeRead(f, "array", lenient, "alex") as { runId: string }[]).map(r => r.runId)).toEqual(["n1", "a1"]);
  });

  test("map: the latest entry wins per key; removing a teammate's key leaves a dated tombstone in MY file", () => {
    const d = tmp(), f = path.join(d, "email-sent.json");
    storeWrite(f, "map", { "final|a": { outcome: "sent", at: "2026-12-14T09:00:00Z" } }, lenient, "nada");
    storeWrite(f, "map", { "final|a": { outcome: "rejected", at: "2026-12-14T10:00:00Z" }, "final|b": { outcome: "sent", at: "2026-12-14T10:00:00Z" } }, lenient, "alex");
    expect(storeRead(f, "map", lenient, "nada")).toMatchObject({ "final|a": { outcome: "rejected" }, "final|b": { outcome: "sent" } });
    const v = storeRead(f, "map", lenient, "alex") as Record<string, unknown>;
    delete v["final|a"];                                                                      // alex releases the entry
    storeWrite(f, "map", v, lenient, "alex", new Date("2026-12-14T11:00:00Z"));
    expect(Object.keys(storeRead(f, "map", lenient, "nada") as object)).toEqual(["final|b"]);
    expect(JSON.parse(fs.readFileSync(shardPath(f, "nada"), "utf8"))).toHaveProperty("final|a");   // nada's file untouched
  });

  test("a strict record stays strict: one corrupt teammate file makes the read THROW (never 'nobody was escalated')", () => {
    const d = tmp(), f = path.join(d, "escalations.json");
    storeWrite(f, "array", [{ key: "k", recordedAt: "2026-12-14T10:00:00Z" }], listOnly, "alex");
    fs.writeFileSync(shardPath(f, "nada"), "{ half a fi");
    expect(() => storeRead(f, "array", listOnly, "alex")).toThrow();
  });

  test("nothing recorded yet reads undefined (the caller's 'missing'), not an empty record", () => {
    expect(storeRead(path.join(tmp(), "none.json"), "map", lenient, "alex")).toBeUndefined();
  });

  test("OneDrive conflict copies are named — never read", () => {
    const d = tmp();
    for (const n of ["email-sent.json", "email-sent-DESKTOP7.json", "sample@example.invalid", "retrigger-ledger (1).json", "2026-12-14.json"]) fs.writeFileSync(path.join(d, n), "[]");
    expect(conflictCopies(d)).toEqual(["email-sent-DESKTOP7.json", "retrigger-ledger (1).json"]);
    expect(storeFiles(path.join(d, "email-sent.json"), "alex").map(x => path.basename(x))).toEqual(["email-sent.json"]);
  });

  test("the shared folder must exist, take a write and have a NAME — else sends go off", () => {
    const d = tmp();
    expect(sharedFolderCheck(d, false, "")).toEqual({ ok: true, why: "" });                   // not shared: nothing to check
    expect(sharedFolderCheck(d, true, "").why).toMatch(/HUB_OPERATOR is not/);
    expect(sharedFolderCheck(path.join(d, "missing"), true, "alex").why).toMatch(/does not exist/);
    expect(sharedFolderCheck(d, true, "alex")).toEqual({ ok: true, why: "" });
    expect(fs.readdirSync(d)).toEqual([]);                                                    // the probe cleaned up
    expect(operatorSlug("Young Min Kim")).toBe("young-min-kim");
  });
});

test.describe("WORKFLOWS — one owner per merchant (agreed 2026-12-14)", () => {
  // 2026-12-28 (ops): MCP Only reads every MCP state, so an MCP merchant is the MCP workflow's in any state.
  test("ownerFlow: MCP by experience; non-MCP Waitlisted / Pending by state, else BA; unread ⇒ no owner", () => {
    expect(ownerFlow("MCP", "Waitlisted")).toBe("mcp");
    expect(ownerFlow("MCP", "Pending Analysis")).toBe("mcp");
    expect(ownerFlow("BA", "Waitlisted")).toBe("waitlisted");
    expect(ownerFlow("", "Pending Analysis")).toBe("pending");
    expect(ownerFlow("MCP", "Bug Fixing")).toBe("mcp");
    expect(ownerFlow("MCP", "Merchant Testing")).toBe("mcp");
    expect(ownerFlow("BA", "Merchant Testing")).toBe("processing-ba");
    expect(ownerFlow("", "Processing")).toBeNull();
    expect(ownerFlow("MCP", "")).toBeNull();
  });
  test("datasets and Merchant Fixer segments map onto the workflows", () => {
    expect(["mcp", "bugfixing_mcp", "processing_all", "waitlisted_retrigger", "pending_all", "nonmcp_merchanttesting", "nonmcp_processing",
      "bugfixing_nonmcp", "waitlisted_nonmcp", "pending_nonmcp", "blocked_safety_nonmcp", "nonmcp_shipped"].map(flowOfDataset))
      .toEqual(["mcp", "mcp", "processing-ba", "waitlisted", "pending", "processing-ba", "processing-ba", "processing-ba", "waitlisted", "pending", null, null]);
    expect(["mcp", "processing_mcp", "merchant_testing_ba", "waitlisted", "pending_analysis", "bug_fixing_mcp", "blocked_safety"].map(flowOfSegment))
      .toEqual(["mcp", "mcp", "processing-ba", "waitlisted", "pending", "mcp", null]);
  });
});

test.describe("LOCK — one operator per workflow", () => {
  test("A claims MCP; B is refused by name; B may take another workflow; a stopped hub's claim expires", () => {
    const d = tmp(), t0 = Date.parse("2026-12-14T09:00:00Z");
    expect(claimFlow("mcp", t0, d, "alex")).toBe("");
    expect(claimFlow("mcp", t0 + 60_000, d, "alex")).toBe("");                               // already mine
    expect(claimFlow("mcp", t0 + 60_000, d, "nada")).toMatch(/being worked by alex/);
    expect(claimFlow("waitlisted", t0 + 60_000, d, "nada")).toBe("");
    expect(lockHolder("mcp", t0 + 60_000, d)?.operator).toBe("alex");
    const later = t0 + 60_000 + (LOCK_STALE_MIN + 1) * 60_000;                                // alex's hub stopped (last beat t0 + 1 min)
    expect(lockHolder("mcp", later, d)).toBeNull();
    expect(claimFlow("mcp", later, d, "nada")).toBe("");
    releaseFlow("mcp", d, "nada");
    expect(lockHolder("mcp", later, d)).toBeNull();
  });

  test("the send gate claims each MERCHANT's workflow — from any pull; unprovable owners and held workflows are refused, by name (2026-12-19)", () => {
    const d = tmp(), now = Date.parse("2026-12-14T09:00:00Z");
    const info: Record<string, { experience?: string; state?: string }> = {
      "m1": { experience: "MCP", state: "Merchant Testing" }, "m2": { experience: "BA", state: "Waitlisted" }, "m3": { state: "Processing" },
    };
    const of = (id: string) => info[id];
    expect(flowSendGate("mcp", ["m1"], of, "", d, now)).toBeNull();                          // single-operator mode: unchanged
    expect(flowSendGate("mcp", ["m1"], of, "alex", d, now)).toBeNull();
    // An MCP Merchant Testing merchant sent from All Processing / MT (or a Blocked pull — no dataset workflow): its own
    // MCP lock is claimed. Function test 19 Dec: this was refused from every pull since the pull split.
    expect(flowSendGate("processing-ba", ["m1"], of, "alex", d, now)).toBeNull();
    expect(flowSendGate(null, ["m1"], of, "alex", d, now)).toBeNull();
    expect(lockHolder("mcp", now, d)?.operator).toBe("alex");
    // Two workflows in one send ⇒ both locks claimed.
    expect(flowSendGate("mcp", ["m1", "m2"], of, "alex", d, now)).toBeNull();
    expect(lockHolder("waitlisted", now, d)?.operator).toBe("alex");
    expect(flowSendGate("mcp", ["m3"], of, "alex", d, now)).toMatch(/Owner UNKNOWN.*m3/);
    // One operator per workflow still holds — from any pull.
    expect(flowSendGate("mcp", ["m1"], of, "nada", d, now)).toMatch(/being worked by alex/);
    expect(flowSendGate(null, ["m2"], of, "nada", d, now)).toMatch(/being worked by alex/);
    // A tool lock with no per-merchant owner (emails) still needs its flow.
    expect(flowSendGate(null, ["x"], undefined, "alex", d, now)).toMatch(/no workflow/);
    expect(flowSendGate("email", ["x"], undefined, "alex", d, now)).toBeNull();
  });

  test("a refused send keeps the review token unused (fix it, then send with the same review)", () => {
    const store: ReviewStore = new Map();
    let refuse = "MCP is being worked by alex";
    setSendGate(store, () => refuse || null);
    const e = createReview(store, "walk", [{ adID: "m1", issue: "", evidence: [], request: "" }])!;
    expect(takeReview(store, e.token, "walk", ["m1"])).toBe(refuse);
    expect(e.used).toBe(false);
    refuse = "";
    expect(takeReview(store, e.token, "walk", ["m1"])).toBeNull();
    expect(e.used).toBe(true);
  });
});

test.describe("PER-WORKFLOW files", () => {
  const entry = (dataset: string, ts: string) => ({ ts, dataset, population: "", experience: { mcp: 0, nonMcp: 0, unknown: 0 },
    n: {} as never, today: { baselineKnown: false, newToday: null, carried: null, resolved: null, fireNow: null, held: null, notIndexed: null } });

  test("run journal: one file per workflow per day; the old single file is still read", () => {
    const d = tmp(), day = "2026-12-14";
    fs.writeFileSync(path.join(d, `${day}.json`), JSON.stringify({ entries: [{ ...entry("Old run", "2026-12-14T08:00:00Z"), runs: 1 }] }));
    recordJournal(day, entry("MCP Only", "2026-12-14T09:00:00Z"), d);
    recordJournal(day, entry("All Waitlisted", "2026-12-14T09:30:00Z"), d);
    recordJournal(day, entry("MCP Only", "2026-12-14T11:00:00Z"), d);
    expect(fs.readdirSync(path.join(d, day)).sort()).toEqual(["all-waitlisted.json", "mcp-only.json"]);
    const j = readJournal(day, d);
    expect(j.map(e => e.dataset).sort()).toEqual(["All Waitlisted", "MCP Only", "Old run"]);
    expect(j.find(e => e.dataset === "MCP Only")).toMatchObject({ runs: 2, ts: "2026-12-14T11:00:00Z" });
  });

  test("Fix Queue state: one file per operator; History merges the team's re-checks", () => {
    const d = tmp(), now = Date.parse("2026-12-14T10:00:00");
    const row = (adID: string) => ({ adID, outcome: "sent", action: "retrigger_step", key: "x" }) as never;
    saveFqState({ run: { id: "a", startedAt: "", running: false, verifying: false, verifyAt: "", rows: [row("a1")], note: "" }, moves: [], preJobs: [] }, now, d, "alex");
    saveFqState({ run: { id: "n", startedAt: "", running: false, verifying: false, verifyAt: "", rows: [row("n1")], note: "" }, moves: [], preJobs: [] }, now, d, "nada");
    const day = path.basename(fqStateFile("2026-12-14", d, "alex")).slice(0, 10);
    expect(loadFqState(day, d, "alex")?.run?.rows.map(r => r.adID)).toEqual(["a1"]);       // a restart restores MY state only
    const team = teamFqStates(day, d, "alex");
    expect(team.states).toHaveLength(1);
    expect(mergeFqStates(day, [loadFqState(day, d, "alex"), ...team.states])?.run?.rows.map(r => r.adID)).toEqual(["a1", "n1"]);
  });
});
