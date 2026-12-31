// tests/cdp-attach-retry.spec.ts — the debug-Chrome attach retries (2026-12-10: two start-up auto-pulls
// failed with `connectOverCDP: Timeout 30000ms exceeded`; the same pull pressed by hand later attached).
// Run with: npm run test:unit
import { test, expect } from "@playwright/test";
import * as fs from "fs";
import * as path from "path";
import { connectCdpRetry, cdpFailMessage, CDP_ATTACH_TRIES, CDP_ATTACH_TIMEOUT_MS } from "../tools/modules/product-index";
import { DEBUG_CHROME_FLAGS, GLIC_TARGET_RE, GLIC_HINT } from "../tools/modules/portal-host";

const noGlic = async () => 0;

const fakePw = (failures: number) => {
  const calls: Array<{ url: string; opts: unknown }> = [];
  return {
    calls,
    chromium: {
      connectOverCDP: async (url: string, opts: unknown) => {
        calls.push({ url, opts });
        if (calls.length <= failures) throw new Error(`TimeoutError: attempt ${calls.length}`);
        return { ok: true };
      },
    },
  };
};

test.describe("connectCdpRetry", () => {
  test("succeeds on a later attempt, logging each failed one as a warning", async () => {
    const pw = fakePw(2); const logs: Array<[string, string | undefined]> = [];
    const b = await connectCdpRetry(pw, (t, c) => logs.push([t, c]), 3, 0);
    expect(b).toEqual({ ok: true });
    expect(pw.calls).toHaveLength(3);
    expect(logs).toHaveLength(2);
    expect(logs.every(([, c]) => c === "warn")).toBe(true);
    expect(logs[0][0]).toContain("attempt 1/3 failed");
  });

  test("every attempt is bounded by the attach timeout", async () => {
    const pw = fakePw(0);
    await connectCdpRetry(pw, () => {}, 3, 0);
    expect(pw.calls[0]).toEqual({ url: "https://example.invalid", opts: { timeout: CDP_ATTACH_TIMEOUT_MS } });
  });

  test("all attempts fail ⇒ the LAST error is thrown, so the caller's fatal path is unchanged", async () => {
    const pw = fakePw(99);
    await expect(connectCdpRetry(pw, () => {}, 3, 0, noGlic)).rejects.toThrow("attempt 3");
    expect(pw.calls).toHaveLength(3);
  });

  test("tries = 1 is a single attempt with no retry log (the pre-flight count)", async () => {
    const pw = fakePw(99); const logs: string[] = [];
    await expect(connectCdpRetry(pw, t => logs.push(t), 1, 0, noGlic)).rejects.toThrow("attempt 1");
    expect(pw.calls).toHaveLength(1);
    expect(logs).toHaveLength(0);
  });

  test("the pulls use it — no bare connectOverCDP left in product-index", () => {
    expect(CDP_ATTACH_TRIES).toBe(3);
    const src = fs.readFileSync(path.join(__dirname, "..", "tools", "modules", "product-index.ts"), "utf8");
    // 2026-12-18: the helper's one attach goes through attachDebugChrome (HUB_CHROME=v2 ⇒ the hub's own tab, debug-chrome.ts).
    expect((src.match(/connectOverCDP\(/g) || []).length).toBe(0);
    expect((src.match(/attachDebugChrome\(/g) || []).length).toBe(1);   // only inside the helper
    // 2026-12-23: the list pull and the index run attach through openPortalPage (one connectCdpRetry), wrapped by
    // longReadPage so a dropped connection reconnects (cdp-resilient.ts).
    expect((src.match(/await connectCdpRetry\(pw, log\)/g) || []).length).toBe(1);
    expect((src.match(/longReadPage\(await openPortalPage\(pw, log\)/g) || []).length).toBe(2);
    // …and every READ caller attaches through it — none keeps a bare connectOverCDP (Phase 1 of the redesign).
    for (const f of ["portal.ts", "step-matrix.ts", "status-check.ts", "discussion-scraper.ts"]) {
      const s = fs.readFileSync(path.join(__dirname, "..", "tools", "modules", f), "utf8").split("\n").filter(l => !/^\s*(\/\/|\*)/.test(l)).join("\n");
      expect([f, (s.match(/chromium\.connectOverCDP\(/g) || []).length]).toEqual([f, 0]);
      expect([f, (s.match(/attachDebugChrome\(/g) || []).length]).toEqual([f, 1]);
    }
  });

  test("all attempts fail AND Gemini is open ⇒ the error names Gemini and the way out (2026-12-12)", async () => {
    const pw = fakePw(99);
    const err = await connectCdpRetry(pw, () => {}, 2, 0, async () => 1).catch(e => e);
    expect(String(err)).toContain(GLIC_HINT);
    expect(String(err)).toContain("attempt 2");                       // the real timeout is kept
    expect(cdpFailMessage(err)).toBe(`Authentication/Debugging Port Connection Failed — ${GLIC_HINT}`);
    expect(cdpFailMessage(new Error("TimeoutError"))).toBe("Authentication/Debugging Port Connection Failed");
  });

  test("Gemini check unreadable (null) or none open ⇒ the plain last error, never a guessed cause", async () => {
    for (const g of [async () => null, async () => 0]) {
      const err = await connectCdpRetry(fakePw(99), () => {}, 1, 0, g).catch(e => e);
      expect(String(err)).not.toContain(GLIC_HINT);
    }
  });

  test("glic targets are recognised; ordinary pages are not", () => {
    expect(GLIC_TARGET_RE.test("https://example.invalid")).toBe(true);
    expect(GLIC_TARGET_RE.test("chrome://glic/")).toBe(true);
    expect(GLIC_TARGET_RE.test("https://example.invalid")).toBe(false);
    expect(GLIC_TARGET_RE.test("https://example.invalid")).toBe(false);
  });

  test("both Chrome launchers start the debug Chrome with Gemini disabled", () => {
    expect(DEBUG_CHROME_FLAGS).toContain("--remote-debugging-port=9222");
    expect(DEBUG_CHROME_FLAGS.some(f => /^--disable-features=(.*,)?Glic(,|$)/.test(f))).toBe(true);
    for (const f of ["product-index.ts", "discussion-scraper.ts"]) {
      const src = fs.readFileSync(path.join(__dirname, "..", "tools", "modules", f), "utf8");
      expect(src).toContain("...DEBUG_CHROME_FLAGS");
      expect(src).not.toMatch(/"--remote-debugging-port=9222",/);   // no launcher keeps its own copy
    }
  });
});
