// tests/hub-readonly.spec.ts — the hub's READ-ONLY switch (2026-12-10, ops: "can my manager or Alex
// see this without my machine?"). The hub writes as whoever runs it, so a viewer through a shared link
// must never be able to write. Pure + source scans. Run with: npm run test:unit
import { test, expect } from "@playwright/test";
import * as fs from "fs";
import * as path from "path";
import { readModeOf, isLocalRequest, requestIsReadOnly, readOnlyRefusal, READ_ONLY_GET_AUDIT } from "../tools/modules/hub-mode";

const ROOT = path.join(__dirname, "..");
const local = { host: "localhost:3336", accept: "*/*" };

test.describe("hub-mode — read-only switch", () => {
  test("POSITIVE: HUB_READONLY values map to a mode; unset / unknown is the normal hub", () => {
    expect(readModeOf({ HUB_READONLY: "1" })).toBe("all");
    expect(readModeOf({ HUB_READONLY: "TRUE" })).toBe("all");
    expect(readModeOf({ HUB_READONLY: " all " })).toBe("all");
    expect(readModeOf({ HUB_READONLY: "remote" })).toBe("remote");
    expect(readModeOf({})).toBe("off");
    expect(readModeOf({ HUB_READONLY: "0" })).toBe("off");
    expect(readModeOf({ HUB_READONLY: "maybe" })).toBe("off");
  });

  test("POSITIVE: a read-only request may GET / HEAD / OPTIONS; every other method is refused with the route named", () => {
    for (const m of ["GET", "head", "OPTIONS"]) expect(readOnlyRefusal(m, "/mcp/today", true)).toBeNull();
    for (const m of ["POST", "PUT", "PATCH", "DELETE", "post"]) {
      const r = readOnlyRefusal(m, "/mcp/fix-queue/fire", true)!;
      expect(r.readOnly).toBe(true);
      expect(r.error).toContain("READ-ONLY");
      expect(r.error).toContain("/mcp/fix-queue/fire");
    }
  });

  test("NEGATIVE: a request that is not read-only is never refused here (the per-route guards still apply)", () => {
    expect(readOnlyRefusal("POST", "/mcp/fix-queue/fire", false)).toBeNull();
  });

  test("POSITIVE: 'local' needs loopback AND a localhost Host AND no forwarding header", () => {
    expect(isLocalRequest("127.0.0.1", local)).toBe(true);
    expect(isLocalRequest("::1", { host: "[::1]:3336" })).toBe(true);
    expect(isLocalRequest("::ffff:127.0.0.1", { host: "127.0.0.1:3336" })).toBe(true);
  });

  test("NEGATIVE: FAIL-SAFE — anything a tunnel / proxy could look like is remote", () => {
    expect(isLocalRequest("10.0.0.5", local)).toBe(false);                                     // not loopback
    expect(isLocalRequest(undefined, local)).toBe(false);                                       // unknown peer
    expect(isLocalRequest("127.0.0.1", { host: "abc-3336.usw2.devtunnels.ms" })).toBe(false);   // tunnel host
    expect(isLocalRequest("127.0.0.1", {})).toBe(false);                                        // no Host at all
    for (const h of ["x-forwarded-for", "X-Forwarded-Host", "forwarded", "x-original-url", "x-real-ip", "x-ms-client-principal-name", "x-devtunnel-id"]) {
      expect(isLocalRequest("127.0.0.1", { ...local, [h]: "1.2.3.4" }), h).toBe(false);
    }
  });

  test("POSITIVE: modes — all = everyone read-only · remote = only non-local · off = nobody", () => {
    const tunnel = { host: "localhost:3336", "x-forwarded-for": "1.2.3.4" };
    expect(requestIsReadOnly("all", "127.0.0.1", local)).toBe(true);
    expect(requestIsReadOnly("remote", "127.0.0.1", local)).toBe(false);
    expect(requestIsReadOnly("remote", "127.0.0.1", tunnel)).toBe(true);
    expect(requestIsReadOnly("off", "127.0.0.1", tunnel)).toBe(false);
  });

  // ── The audit: every GET route a read-only viewer can reach was READ and is a pure read. ──
  test("AUDIT: every GET route in tools/modules is on READ_ONLY_GET_AUDIT, and the list has no stale entry", () => {
    const dir = path.join(ROOT, "tools", "modules");
    const found: string[] = [];
    for (const f of fs.readdirSync(dir).filter(x => x.endsWith(".ts") && x !== "hub-mode.ts")) {
      const src = fs.readFileSync(path.join(dir, f), "utf8");
      for (const m of src.matchAll(/method === "GET" && ([^{]*?)\)\s*\{/g)) found.push(`${f} :: ${m[1].replace(/\s+/g, " ").trim()}`);
    }
    const audit = new Set(READ_ONLY_GET_AUDIT);
    const unaudited = found.filter(x => !audit.has(x));
    const stale     = [...audit].filter(x => !found.includes(x));
    expect(unaudited, "a NEW GET route — read its handler; if it is a pure read, add it to READ_ONLY_GET_AUDIT").toEqual([]);
    expect(stale, "an audited GET route no longer exists — remove it from READ_ONLY_GET_AUDIT").toEqual([]);
  });

  test("AUDIT: no module route answers regardless of method (a method-less route would be reachable by GET)", () => {
    const dir = path.join(ROOT, "tools", "modules");
    const offenders: string[] = [];
    for (const f of fs.readdirSync(dir).filter(x => x.endsWith(".ts"))) {
      const lines = fs.readFileSync(path.join(dir, f), "utf8").split(/\r?\n/);
      lines.forEach((l, i) => {
        // A top-level route test that names a path but no method. Nested `if (pathname === …)` inside a
        // POST branch is fine — it is only reached after the method check.
        if (/^\s{4}if \(\s*pathname (===|\.startsWith)/.test(l)) offenders.push(`${f}:${i + 1}`);
      });
    }
    expect(offenders).toEqual([]);
  });

  test("WIRING: hub-server refuses BEFORE any module route, and serves /hub/mode per request", () => {
    const src = fs.readFileSync(path.join(ROOT, "tools", "hub-server.ts"), "utf8");
    const gate = src.indexOf("readOnlyRefusal(method, pathname, readOnly)");
    expect(gate).toBeGreaterThan(0);
    for (const first of ['pathname === "/"', 'pathname === "/events"', "mcp.handleRoute", "mf.handleRoute", "rfm.handleRoute"]) {
      expect(src.indexOf(first), first).toBeGreaterThan(gate);
    }
    expect(src).toContain("requestIsReadOnly(READ_MODE, req.socket.remoteAddress, req.headers)");
    expect(src).toContain('pathname === "/hub/mode"');
  });

  // The app (the classic hub.html was removed 2026-12-14): it reads /hub/mode, says READ-ONLY / DEMO COPY in words, and
  // offers no write button to a read-only viewer. The browser half is redesign-review-browser.spec.ts "READ-ONLY".
  test("UI: the app reads /hub/mode, names the mode, and gives a read-only viewer no write", () => {
    const app = fs.readFileSync(path.join(ROOT, "tools", "public", "app", "app.js"), "utf8");
    expect(app).toContain('getJson("/hub/mode")');
    expect(app).toContain("const canWrite = mode => !!mode && !mode.readOnly;");
    expect(app).toContain('"READ-ONLY for you — look, do not send"');
  });

  test("UI: no HTML snapshot; the Report saves as ONE PNG of the view as shown", () => {
    const app = fs.readdirSync(path.join(ROOT, "tools", "public", "app")).filter(f => /\.(m?js)$/.test(f))
      .map(f => fs.readFileSync(path.join(ROOT, "tools", "public", "app", f), "utf8")).join("\n");
    const rv = fs.readFileSync(path.join(ROOT, "tools", "public", "app", "reportview.js"), "utf8");
    expect(app).not.toContain("hubSnapshot");
    expect(app).not.toContain("_Hub-Snapshot.html");
    expect(rv).toContain("async function savePng(el, say)");
    expect(rv).toContain("savePng(box.current, say)");                              // the Report view, nothing re-derived
    expect(rv).toContain("*{animation:none!important;transition:none!important}"); // no fade caught at frame 0
    expect(app).toContain("_MCP-Daily-Report.png");
  });
});
