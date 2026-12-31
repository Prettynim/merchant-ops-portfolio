// tests/hub-package.spec.ts — the hand-over copy (2026-12-10, ops: "I provide a demo and they can run
// it and test it — no GitHub link"): HUB_WRITES=off refuses every portal / Analytics write, and the
// package builder never ships history, ledgers, credentials or unit fixtures. Run with: npm run test:unit
import { test, expect } from "@playwright/test";
import * as fs from "fs";
import * as path from "path";
import { portalWritesOff, writesOffBody } from "../tools/modules/hub-mode";

const ROOT = path.join(__dirname, "..");
const src = (f: string) => fs.readFileSync(path.join(ROOT, f), "utf8");

test.describe("HUB_WRITES=off — demo copy", () => {
  test("POSITIVE: off / 0 / false / no turn writes off; unset or anything else is the normal hub", () => {
    for (const v of ["off", "OFF", " 0 ", "false", "no"]) expect(portalWritesOff({ HUB_WRITES: v }), v).toBe(true);
    for (const v of [undefined, "", "on", "1", "yes", "maybe"]) expect(portalWritesOff({ HUB_WRITES: v }), String(v)).toBe(false);
  });

  test("POSITIVE: the refusal names what was not sent and how to turn writes on", () => {
    const b = writesOffBody("The retrigger");
    expect(b.writesOff).toBe(true);
    expect(b.error).toContain("The retrigger was not sent");
    expect(b.error).toContain("HUB_WRITES=on");
  });

  // Every write point checks the switch; the reads beside them do not.
  const WRITE_POINTS: [string, RegExp][] = [
    ["tools/modules/mcp-validation.ts", /pathname === "\/mcp\/fix-queue\/fire" && portalWritesOff\(\)/],
    ["tools/modules/mcp-validation.ts", /pathname === "\/mcp\/fix-queue\/move" && portalWritesOff\(\)/],
    ["tools/modules/mcp-validation.ts", /step !== "results" && portalWritesOff\(\)/],
    ["tools/modules/mcp-validation.ts", /send && portalWritesOff\(\)/],
    // 2026-12-18: the automatic quick-step send — its Start now route and the send itself (autoSendGate gets writesOff).
    ["tools/modules/mcp-validation.ts", /body\.action !== "start"[^\n]*\n\s*if \(portalWritesOff\(\)\)/],
    ["tools/modules/mcp-validation.ts", /autoSendGate\(\{ mode, writesOff: portalWritesOff\(\)/],
    // 4e: the real run is the token-gated `dryRun === false` branch; the switch is checked first, before the token.
    ["tools/modules/merchant-fixer.ts", /if \(body\.dryRun === false\) \{\s*if \(portalWritesOff\(\)\)/],
    ["tools/modules/merchant-fixer.ts", /write && portalWritesOff\(\)/],
    ["tools/modules/rfm-offwaitlist.ts", /body\.dryRun === false && portalWritesOff\(\)/],
  ];
  test("WIRING: every portal / Analytics write point checks the switch — and only the write (verify / results / preview / dry run stay open)", () => {
    for (const [f, re] of WRITE_POINTS) expect(src(f), `${f} ${re}`).toMatch(re);
  });

  test("UI: /hub/mode reports writesOff and the page shows the DEMO COPY banner", () => {
    expect(src("tools/hub-server.ts")).toContain("writesOff: portalWritesOff()");
    const app = src("tools/public/app/app.js");     // the classic hub.html's DEMO COPY banner, in the app since 2026-12-14
    expect(app).toContain('mode.writesOff ? "DEMO COPY — the server refuses every write and says so"');
  });
});

test.describe("package-hub — the hand-over ZIP", () => {
  const pkg = src("tools/package-hub.js");

  test("NEGATIVE: never ships history, ledgers, credentials or the AI / dev instruction files", () => {
    expect(pkg).toContain('cp.execSync("git ls-files"');          // tracked only ⇒ gitignored data out by construction
    for (const x of ['"tools/data/"', '".claude/"', '"archive/"', '"auth/"', '"CLAUDE.md"', '"OPERATING-RULES.md"', '"README.md"', '"tools/docgen/"']) {
      expect(pkg, x).toContain(x);
    }
    expect(pkg).toMatch(/"test-data\/admin-sites\.json":\s*"\[\]\\n"/);   // credentials shipped as an empty list
    expect(pkg).toContain("delete pj.author; delete pj.repository");
  });

  test("NEGATIVE: unit-test fixtures are left out — only the storefront specs ship", () => {
    expect(pkg).toContain('.filter(f => !f.startsWith("tests/") || KEEP_TESTS.has(f))');
    expect(pkg).toContain('"tests/shopping-agent.spec.ts"');
    expect(pkg).not.toContain('"tests/fix-queue.spec.ts"');
  });

  test("POSITIVE: the leak scan STOPS the build (secret value · e-mail · GitHub name)", () => {
    expect(pkg).toContain("PACKAGE NOT BUILT");
    expect(pkg).toContain("process.exit(1)");
    for (const w of ["a secret field with a value", "an e-mail address", "the repo owner's GitHub name"]) expect(pkg).toContain(w);
  });

  test("POSITIVE: the copy starts with writes OFF and no start-up pull", () => {
    expect(pkg).toMatch(/\r?\nHUB_WRITES=off\r?\n/);   // the file may be checked out with CRLF
    expect(pkg).not.toContain("CASE_LOG");             // retired 2026-12-11 — the hub starts no pull at all
    expect(pkg).toContain('"SETUP.cmd"');
    expect(pkg).toContain('"START.cmd"');
    expect(pkg).toContain('"START-HERE.txt"');
  });
});
