// tests/hub-frame.spec.ts — the server half of the hub frame. The classic page's markup pins (header, tabs,
// Fix Queue / Email / MCP layout — 68 source scans of tools/public/hub.html) were removed with that page on
// 2026-12-14 (/classic retired, docs/redesign/PARITY.md all ✅); the new app is pinned by redesign-board.spec.ts and
// redesign-review-browser.spec.ts. Run with: npm run test:unit
import { test, expect } from "@playwright/test";
import * as fs from "fs";
import * as path from "path";

const ROOT = path.join(__dirname, "..");
const mcp = fs.readFileSync(path.join(ROOT, "tools", "modules", "mcp-validation.ts"), "utf8");

test.describe("hub frame — server side", () => {
  test("/mcp/status exposes dataset · inScope · loadedAt, and null when nothing is loaded", () => {
    expect(mcp).toContain('dataset: lastParsed ? (lastParsed.datasetLabel || "(uploaded file)") : null');
    expect(mcp).toContain("inScope: lastParsed ? lastParsed.inScopeAdIds.length : null");
    expect(mcp).toContain("loadedAt: lastParsed && lastParsedAt ? lastParsedAt : null");
    expect((mcp.match(/lastParsed = result; lastParsedAt = Date\.now\(\);/g) || []).length).toBe(2);   // every place a dataset is set
  });

  test("an mcp error / error-level log line is also console.error'd", () => {
    expect(mcp).toContain('if (p.type === "error" || (p.type === "log" && p.cls === "err"))');
    expect(mcp).toContain("RUN FAILED");
  });
});
