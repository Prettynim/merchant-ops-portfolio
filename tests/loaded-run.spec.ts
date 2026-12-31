/**
 * The loaded run survives a hub restart (2026-12-18). Kept: the pull's INPUT (rows + categorize options, or the
 * uploaded bytes) and the index run's reads; restored only on the same day, rebuilt by the same categorize().
 */
import { test, expect } from "@playwright/test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { saveLoadedRun, loadLoadedRun, clearLoadedRun, restoredPartState, localDayOf, mapToEntries, entriesToMap, LOADED_RUN_VERSION, LOADED_RUN_FILE, type LoadedRunFile } from "../tools/modules/loaded-run";
import { categorize } from "../tools/modules/mcp-validation";
import { redactSecrets } from "../tools/modules/shared";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "loaded-run-"));
const row = (over: Record<string, string>) => ({
  Status: "Shipped", Experience: "MCP", Platform: "Shopify", AgentKind: "commerce",
  CosmosMetadata: JSON.stringify({ isEligible: "Eligible" }), SafetyCheckStatus: "Safe",
  EnrichmentStage2Status: "NotStarted", IsBrandVoiceEnabled: "", IsClientConfigEnabled: "", ...over,
});
const opts = { sheetName: "Index", sheetNames: ["Index"], reupload: false, datasetSlug: "mcp", population: "MCP Only", datasetLabel: "MCP Only" };
const NOW = Date.parse("2026-12-18T15:00:00");
const file = (o: Partial<LoadedRunFile> = {}): LoadedRunFile => ({
  version: LOADED_RUN_VERSION, savedAt: "2026-12-18T15:01:00.000Z", day: localDayOf(NOW), datasetKey: "mcp", parsedAt: NOW,
  source: { kind: "live", rows: [row({ AdID: "sample-store.example" }), row({ AdID: "sample-store.example", Status: "Waitlisted" })], opts },
  parsedEvent: { type: "parsed" }, indexEvent: null,
  pi: [{ adID: "sample-store.example", verdict: "pass", statusLabel: "", errorDetails: "" }], piBlocked: [], piOutOfScope: null, piBom: null,
  probes: { storefront: null, safety: null, jsu: [["sample-store.example", { verdict: "ACCESSIBLE" }]], bomWh: null, ws: null },
  ...o,
});

test("ROUND TRIP: the kept rows rebuild the SAME dataset with categorize(); PiRows and probes come back", () => {
  const dir = tmp();
  const f = file();
  const before = categorize(f.source.kind === "live" ? (f.source.rows as any) : [], opts);
  saveLoadedRun(f, null, dir);
  const a = loadLoadedRun(dir, NOW + 3600_000);
  expect(a.ok).toBe(true);
  if (!a.ok || a.file.source.kind !== "live") throw new Error("not restored");
  const after = categorize(a.file.source.rows as any, a.file.source.opts as any);
  expect(after.inScopeAdIds).toEqual(before.inScopeAdIds);
  expect(after.allRows.length).toBe(before.allRows.length);
  expect(after.outOfScope.length).toBe(before.outOfScope.length);
  expect(after.inScope.every(r => after.allRows.includes(r))).toBe(true);          // one row object per merchant again
  expect(a.file.pi).toEqual(f.pi);
  expect(entriesToMap(a.file.probes.jsu)?.get("sample-store.example")).toEqual({ verdict: "ACCESSIBLE" });
  expect(a.file.probes.storefront).toBeNull();                                      // not run stays UNKNOWN, never an empty map
  expect(mapToEntries(null)).toBeNull();
  expect(mapToEntries(new Map())).toEqual([]);
});

test("ONLY TODAY: a run pulled on another day, another format, no rows or a missing upload file is never restored", () => {
  const dir = tmp();
  expect(loadLoadedRun(dir, NOW)).toEqual({ ok: false, why: "no run kept on this PC" });
  saveLoadedRun(file(), null, dir);
  const next = loadLoadedRun(dir, NOW + 24 * 3600_000);
  expect(next.ok).toBe(false);
  if (!next.ok) expect(next.why).toMatch(/pulled on 2026-12-18 — Today resets at midnight/);
  saveLoadedRun(file({ version: 0 }), null, dir);
  expect(loadLoadedRun(dir, NOW).ok).toBe(false);
  saveLoadedRun(file({ source: { kind: "upload", file: "loaded-run.upload.bin" } }), null, dir);
  const up = loadLoadedRun(dir, NOW);
  expect(up.ok).toBe(false);
  if (!up.ok) expect(up.why).toMatch(/upload's file is missing/);
  saveLoadedRun(file({ source: { kind: "upload", file: "loaded-run.upload.bin" } }), Buffer.from("xlsx-bytes"), dir);
  const ok = loadLoadedRun(dir, NOW);
  expect(ok.ok && ok.upload?.toString()).toBe("xlsx-bytes");
  clearLoadedRun(dir);
  expect(loadLoadedRun(dir, NOW).ok).toBe(false);
});

test("CORRUPT: an unreadable file is set aside, never read again", () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, LOADED_RUN_FILE), "{not json");
  const a = loadLoadedRun(dir, NOW);
  expect(a.ok).toBe(false);
  if (!a.ok) expect(a.why).toMatch(/set aside/);
  expect(fs.existsSync(path.join(dir, LOADED_RUN_FILE))).toBe(false);
  expect(fs.readdirSync(dir).some(n => n.startsWith(`${LOADED_RUN_FILE}.corrupt-`))).toBe(true);
});

test("NO CREDENTIAL in the file: the hub's redaction runs over the text written", () => {
  const dir = tmp();
  const f = file({ pi: [{ adID: "a", errorDetails: "Call log: cookie: .AspNetCore.Cookies=SECRETVALUE123; path=/" }] });
  saveLoadedRun(f, null, dir, redactSecrets);
  expect(fs.readFileSync(path.join(dir, LOADED_RUN_FILE), "utf8")).not.toContain("SECRETVALUE123");
});

test("WIRING: saved only when changed and nothing runs; restored once at start; a split part run IS kept with its parts; status says so", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "tools", "modules", "mcp-validation.ts"), "utf8");
  expect(src).toContain("if (!lastParsed || !loadedSource || piRunning || liveRunning || probeBusy()) return;");
  // 2026-12-30 (ops: "keep split pulls across restarts"): a part run is kept, with partRun, and restored with it.
  expect(src).toContain("loadedSource = { kind: \"live\", rows: catRows, opts: catMeta };");
  expect(src).not.toContain("if (isPart) { try { clearLoadedRun(); }");
  expect(src).toMatch(/parts: \{ dataset: partRun\.dataset, parts: partRun\.parts,/);
  expect(src).toMatch(/state: new Map\(restoredPartState\(sp\.state\)\)/);
  expect(src).toContain("loadedSource = { kind: \"upload\", buf }; loadedRestored = \"\"; loadedVersion++;");
  expect(src).toMatch(/try \{ restoreLoadedRun\(\); \} catch/);
  expect(src).toContain("if (autoFlagOn(process.env.HUB_KEEP_RUN)) {");
  expect(src).toContain("saveLoadedRun(file, loadedSource.kind === \"upload\" ? loadedSource.buf : null, undefined, redactSecrets);");
  expect(src).toContain("restored: lastParsed ? loadedRestored : \"\",");
  // A restore is not a run: it writes no journal, no issue snapshot and no roster.
  const body = src.slice(src.indexOf("function restoreLoadedRun()"), src.indexOf("try { restoreLoadedRun(); }"));
  expect(body).not.toMatch(/recordJournal|writeIssueSnapshot|snapshotRoster|writeSnapshot/);
});

test("SPLIT PULL: the parts come back with rows, times and index reads; a part still running reads incomplete, never done", () => {
  const dir = tmp();
  const parts = { dataset: "mcp", parts: 2, raw: [[1, [row({ AdID: "sample-store.example" })]]] as [number, Record<string, unknown>[]][],
    state: [[1, "done"]] as [number, string][], at: [[1, "2026-12-18T14:00:00.000Z"]] as [number, string][], pi: [{ adID: "sample-store.example", verdict: "pass" }] };
  saveLoadedRun(file({ parts }), null, dir);
  const a = loadLoadedRun(dir, NOW + 60_000);
  if (!a.ok) throw new Error(a.why);
  expect(a.file.parts).toEqual(parts);
  expect(restoredPartState([[1, "done"], [2, "running"], [3, "incomplete — x"]])).toEqual([[1, "done"], [2, expect.stringMatching(/^incomplete — the hub restarted/)], [3, "incomplete — x"]]);
  // A file written before split runs were kept has no parts: restored as a whole run, exactly as before.
  saveLoadedRun(file(), null, dir);
  const b = loadLoadedRun(dir, NOW + 60_000);
  expect(b.ok && b.file.parts).toBeUndefined();
});
