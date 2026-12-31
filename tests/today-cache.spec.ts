/**
 * GET /mcp/today is cached (2026-12-18): rebuilt when an input changes or after TODAY_CACHE_MS; the export builds fresh.
 */
import { test, expect } from "@playwright/test";
import * as fs from "fs";
import * as path from "path";
import { todayCacheHit, todayCachePut, dropTodayCache } from "../tools/modules/mcp-validation";

test("HIT only on the same inputs, inside the window; any changed input or the clock rebuilds", () => {
  dropTodayCache();
  const run = {}, pi: unknown[] = [];
  const keys = [run, pi, 3, "", "2026-12-18"];
  expect(todayCacheHit(keys, 1_000)).toBeNull();
  todayCachePut(keys, { ready: true, n: 1 }, 1_000);
  expect(todayCacheHit([run, pi, 3, "", "2026-12-18"], 20_000)).toEqual({ ready: true, n: 1 });
  expect(todayCacheHit([{}, pi, 3, "", "2026-12-18"], 20_000)).toBeNull();          // a new pull
  expect(todayCacheHit([run, [], 3, "", "2026-12-18"], 20_000)).toBeNull();         // a new index run
  expect(todayCacheHit([run, pi, 4, "", "2026-12-18"], 20_000)).toBeNull();         // a send / re-read changed rows in place
  expect(todayCacheHit([run, pi, 3, "processing_all", "2026-12-18"], 20_000)).toBeNull();
  expect(todayCacheHit([run, pi, 3, "", "2026-12-19"], 20_000)).toBeNull();         // midnight: a new baseline
  expect(todayCacheHit(keys, 31_001)).toBeNull();                                    // the clock (other files moved)
  dropTodayCache();
});

test("WIRING: only the route reads the cache; buildTriage itself (the export's Visual Summary) is never cached", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "tools", "modules", "mcp-validation.ts"), "utf8");
  expect(src).toContain("const keys = [lastParsed, piResults, loadedVersion, snapNs(), todayKey()];");
  expect(src.match(/todayCacheHit\(/g)).toHaveLength(2);     // its definition + the route
  const bt = src.slice(src.indexOf("function buildTriage("), src.indexOf("function buildTriage(") + 400);
  expect(bt).not.toContain("todayCache");
});
