/**
 * tests/readable-logs.spec.ts — ops, 2026-12-18:
 *  · "what is this appeared in failed steps even i am not running yet?" — yesterday's 29 stopped chains came back on
 *    Today after a restart past midnight (chainsForToday), and one of them carried the MerchantPortal session cookie from a
 *    Playwright "Call log:" (redactSecrets / errorText — never shown, logged or saved).
 *  · "logs easy to read … instead of one long line" — chainItem / groupItems / logEvent (Who?) and chainLogHtml (the page).
 */
import { test, expect } from "@playwright/test";
import { redactSecrets, errorText } from "../tools/modules/shared";
import { chainsForToday } from "../tools/modules/fix-history";
import { chainLogHtml } from "../tools/modules/fix-chain-log";

const COOKIE_ERR = "TimeoutError: apiRequestContext.fetch: Timeout 35000ms exceeded.\nCall log:\n\x1b[2m - → POST https://example.invalid"
  + "\x1b[2m - cookie: _clck=be6tqo%5E2; AppServiceAuthSession=Wrqj0m1N66OTUIzx+elfAh/UaB8==\x1b[22m";

test("a thrown request error keeps its first sentence and loses the Call log, ANSI and every cookie", () => {
  const t = errorText(COOKIE_ERR);   // a string, as the thrown text reads
  expect(errorText(new TypeError("x is undefined"))).toBe("TypeError: x is undefined");   // the name stays
  expect(t).toBe("TimeoutError: apiRequestContext.fetch: Timeout 35000ms exceeded.");
  expect(errorText(COOKIE_ERR)).not.toMatch(/AppServiceAuthSession|Call log|\x1b/);
});

test("redactSecrets blanks cookie / authorization values and session tokens anywhere — and is idempotent", () => {
  const s = redactSecrets(`{"why":"x - cookie: a=1; AppServiceAuthSession=SECRET123== y","h":"Authorization: Bearer abcdefghijklmnop"}`);
  expect(s).not.toContain("SECRET123");
  expect(s).not.toContain("abcdefghijklmnop");
  expect(s).toContain("cookie: [redacted]");
  expect(redactSecrets(s)).toBe(s);
  expect(redactSecrets("AppServiceAuthSession=abc.def")).toBe("AppServiceAuthSession=[redacted]");
  // ordinary text is untouched
  expect(redactSecrets("Client Config not sent — Waitlisted")).toBe("Client Config not sent — Waitlisted");
});

test("a starting hub keeps only TODAY's chains; an older running one is ended, an older finished one dropped", () => {
  const now = new Date(2026, 11, 18, 9, 0).getTime();
  const today = new Date(now).toDateString(), yday = new Date(2026, 11, 17).toDateString();
  const chains = [
    { adID: "t1", day: today, status: "waiting" },
    { adID: "y1", day: yday, status: "stopped" },
    { adID: "y2", day: yday, status: "running" },
    { adID: "nd", status: "done" },                      // no day = old
  ];
  const r = chainsForToday(chains, c => c.status === "running" || c.status === "waiting", now);
  expect(r.keep.map(c => c.adID)).toEqual(["t1"]);
  expect(r.endedActive.map(c => c.adID)).toEqual(["y2"]);
  expect(r.dropped).toBe(3);
});

test("Who?: merchants with the same reason are one group; each line is time · badge · plain sentence", async () => {
  const { chainItem, groupItems, logEvent, plainWhy } = await import("../tools/public/app/board.mjs");
  const why = "Client Config not sent — guardrail: not_in_state: Client Config cannot be retriggered while the merchant is Waitlisted";
  const mk = (adID: string, w = why) => ({ adID, status: "stopped", steps: Array(9).fill("x"), fired: [], why: w,
    log: [{ at: "2026-12-17T17:19:00Z", text: "APPROVED: Client Config › Product Ingestion" },
          { at: "2026-12-17T17:19:30Z", text: `NOT SENT: Client Config: refused: guardrail: not_in_state: Client Config cannot be retriggered while the merchant is Waitlisted` }] });
  const items = [mk("a"), mk("b"), mk("c", "Product Ingestion FAILED — Unauthorized")].map(chainItem);
  const g = groupItems(items);
  expect(g.map(([w, its]) => [w, its.length])).toEqual([
    ["Client Config not sent — Client Config cannot be retriggered while the merchant is Waitlisted", 2],
    ["Product Ingestion FAILED — Unauthorized", 1]]);
  expect(items[0].head).toBe("STOPPED · 0/9 sent");
  expect(items[0].lines.map((l: { word: string }) => l.word)).toEqual(["APPROVED", "NOT SENT"]);
  expect(items[0].lines[1].text).toBe("Client Config: Client Config cannot be retriggered while the merchant is Waitlisted");
  expect(items[0].text).toContain("STOPPED · 0/9 sent");          // the one-line text stays for copy
  expect(logEvent({ at: "", text: "no badge here" }).word).toBe("NOTE");
  expect(plainWhy("refused: guardrail: history_unknown: could not read")).toBe("could not read");
});

test("the log page: newest day first, one block per merchant, escaped, never a cookie", () => {
  const html = chainLogHtml([
    { at: "2026-12-18T10:00:00Z", adID: "new<b>", kind: "sent", step: "ProductIngestion", text: "SENT: Product Ingestion" },
    { at: "2026-12-17T17:20:00Z", adID: "old", kind: "stopped", text: "STOPPED: x — cookie: AppServiceAuthSession=SECRET" },
    { at: "2026-12-17T17:19:00Z", adID: "old", kind: "approved", text: "APPROVED: Client Config" },
  ], 2);
  expect(html.indexOf(new Date("2026-12-18T10:00:00Z").toDateString())).toBeLessThan(html.indexOf(new Date("2026-12-17T17:20:00Z").toDateString()));
  expect(html).not.toContain("SECRET");
  expect(html).toContain("new&lt;b&gt;");
  expect(html).not.toContain("new<b>");
  expect((html.match(/<details>/g) ?? []).length).toBe(2);
  expect(html).toContain("2 line(s) could not be read");
  // events inside a merchant run oldest → newest
  expect(html.indexOf(">approved<")).toBeLessThan(html.indexOf(">stopped<", html.indexOf("<table>", html.indexOf("old"))));
});

// 2026-12-29 (ops: "add the time to finish column"): each chain says how long it took, approval → end.
test("chainDuration: finished in N min from approval to end; running while live; no approval ⇒ blank (UNKNOWN)", async () => {
  const { chainDuration, chainItem } = await import("../tools/public/app/board.mjs");
  const base = { adID: "a", steps: ["ProductIngestion"], fired: ["ProductIngestion"], why: "", approvedAt: "2026-12-30T02:25:00Z" };
  expect(chainDuration({ ...base, status: "stopped", endedAt: "2026-12-30T02:39:30Z" })).toBe("finished in 15 min");
  expect(chainDuration({ ...base, status: "done", endedAt: "2026-12-30T04:00:00Z" })).toBe("finished in 1 h 35 min");
  // Ended before endedAt existed: the last log line is the end.
  expect(chainDuration({ ...base, status: "stopped", log: [{ at: "2026-12-30T02:34:00Z", text: "x" }] })).toBe("finished in 9 min");
  expect(chainDuration({ ...base, status: "waiting" }, Date.parse("2026-12-30T02:31:00Z"))).toBe("running 6 min");
  expect(chainDuration({ ...base, approvedAt: "", status: "done" })).toBe("");
  expect(chainItem({ ...base, status: "done", endedAt: "2026-12-30T02:39:00Z" }).head).toMatch(/DONE · 1\/1 sent · finished in 14 min/);
});

test("the chain card counts chains finished so far, not only when all are done", async () => {
  const { sendingCards } = await import("../tools/public/app/board.mjs");
  const mk = (adID: string, status: string) => ({ adID, status, steps: ["A", "B"], fired: ["A"], why: "", approvedAt: "2026-12-30T02:25:00Z", log: [] });
  const cards = sendingCards({ chains: [mk("a", "done"), mk("b", "stopped"), mk("c", "running"), mk("d", "waiting")] } as any, undefined as any);
  const c = cards.find((x: any) => x.id === "chains");
  expect(c.title).toMatch(/^2 of 4 step chains finished · 2 running/);
  expect(c.pct).toBe(50);
});
