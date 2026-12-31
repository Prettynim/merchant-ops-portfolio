/**
 * tests/email-ledger.spec.ts
 *
 * The Email Tools batch is DERIVED: the first N pasted ids the ledger has no entry for.
 * What this pins:
 *   - sent / rejected / pending never fold into each other, per email type
 *   - a Analytics error can only exclude ids of the CURRENT batch — prose never becomes an id,
 *     and a short id is never matched inside a longer one
 *   - a `sent` is never downgraded to `rejected`; undo removes only what it was asked to
 *   - the app's error filer (emails.mjs) agrees with idsNamedInError()
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 *
 * Module: tools/modules/email-ledger.ts (Email Tools tab, ns `em`; see OPERATING-RULES.md
 * Architecture → email-ledger.ts). Applies §0 to email: a blank / Unknown IsJSEnabled is UNKNOWN
 * and is listed, never mailed. Several tests also load tools/public/app/emails.mjs and
 * check it matches the server copy (§5 one rule, two surfaces). Ledger keys are "<type>|<adID>".
 */

import { test, expect } from "@playwright/test";
import fs from "fs";
import path from "path";
import { pathToFileURL } from "url";
import { partitionQueue, idsNamedInError, markIds, unmarkIds, Ledger, clarityBanners, buildBatch, EMAIL_BASE,
  selectStream, EMAIL_STREAMS, CLARITY_MAX_URL, batchUrl } from "../tools/modules/email-ledger";

// selectStream: who each email stream pulls from the live list rows. Fixture mixes casing
// ("A.myshopify.com" duplicates "a"), boolean vs string vs null IsJSEnabled, a blank AdID, and a
// Shipped row the Final / Script filters must ignore.
test.describe("live streams (2026-10-07, ops)", () => {
  const rows = [
    { AdID: "A.myshopify.com", Status: "Merchant Testing", IsJSEnabled: true,  Experience: "MCP" },
    { AdID: "sample-store.example", Status: "Merchant Testing", IsJSEnabled: null,  Experience: "BA" },
    { AdID: "sample-store.example", Status: "Merchant Testing" },                                 // duplicate
    { AdID: "sample-store.example", Status: "Blocked on Merchant", IsJSEnabled: false },
    { AdID: "sample-store.example", Status: "Blocked on Merchant", IsJSEnabled: "False" },
    { AdID: "sample-store.example", Status: "Blocked on Merchant", IsJSEnabled: "" },
    { AdID: "sample-store.example", Status: "Blocked on Merchant", IsJSEnabled: "Unknown" },
    { AdID: "sample-store.example", Status: "Blocked on Merchant", IsJSEnabled: true },
    { AdID: "",                Status: "Merchant Testing" },
    { AdID: "sample-store.example", Status: "Shipped", IsJSEnabled: false },                      // filter ignored
  ];

  // Final: Merchant Testing only, both experiences, deduped case-insensitively; blank ids and other
  // states are counted, not silently dropped.
  test("Final = every Merchant Testing merchant, MCP and non-MCP, deduped", () => {
    const s = selectStream(rows, EMAIL_STREAMS.final);
    expect(s.ids).toEqual(["sample-store.example", "sample-store.example"]);
    expect(s.noId).toBe(1);
    expect(s.wrongStatus).toBe(6);
  });

  // Script: only an EXPLICIT false (boolean or "False") is mailed; "" and "Unknown" are jsUnknown.
  test("Script = Blocked on Merchant with JS EXPLICITLY false; blank/unknown is listed, never mailed", () => {
    const s = selectStream(rows, EMAIL_STREAMS.script);
    expect(s.ids).toEqual(["sample-store.example", "sample-store.example"]);
    expect(s.jsUnknown).toEqual(["sample-store.example", "sample-store.example"]);
    expect(s.jsTrue).toBe(1);
  });

  // Script · MCP Shipped: all three conditions; a missing Experience is not MCP; Flighting is not
  // Shipped. It shares the Script email type, hence one ledger for both streams.
  test("Script · MCP Shipped = MCP AND Shipped AND JS explicitly false; same Script email + ledger", () => {
    const shipped = [
      { AdID: "sample-store.example", Status: "Shipped", Experience: "MCP", IsJSEnabled: false },
      { AdID: "sample-store.example", Status: "Shipped", Experience: "MCP", IsJSEnabled: true },
      { AdID: "sample-store.example", Status: "Shipped", Experience: "MCP", IsJSEnabled: null },
      { AdID: "sample-store.example", Status: "Shipped", Experience: "BA",  IsJSEnabled: false },   // not MCP
      { AdID: "sample-store.example", Status: "Shipped",                    IsJSEnabled: false },   // Experience unknown ≠ MCP
      { AdID: "sample-store.example", Status: "Flighting", Experience: "MCP", IsJSEnabled: false },
    ];
    const s = selectStream(shipped, EMAIL_STREAMS.script_mcp_shipped);
    expect(s.ids).toEqual(["sample-store.example"]);
    expect(s.jsTrue).toBe(1);
    expect(s.jsUnknown).toEqual(["sample-store.example"]);
    expect(s.wrongExperience).toBe(2);
    expect(s.wrongStatus).toBe(1);
    expect(EMAIL_STREAMS.script_mcp_shipped.type).toBe(EMAIL_STREAMS.script.type);
  });

  // Follow-up exists in the dropdown but is disabled and pulls nobody.
  test("Final Follow-up is coming soon — disabled, no population", () => {
    expect(EMAIL_STREAMS.followup.enabled).toBe(false);
    expect(EMAIL_STREAMS.followup.status).toBeUndefined();
  });
});

// Fixed timestamp so ledger entries are deterministic.
const AT = "2026-10-05T00:00:00.000Z";

// partitionQueue: per email type, in paste order, case-folded and deduped; the ledger for "script"
// does not affect "final".
test("pending = pasted minus ledger, in paste order, per type", () => {
  const l: Ledger = {};
  markIds(l, "final", ["sample-store.example"], "sent", undefined, AT);
  markIds(l, "final", ["sample-store.example"], "rejected", "already sent", AT);
  markIds(l, "script", ["sample-store.example"], "sent", undefined, AT);
  const q = ["sample-store.example", "B.myshopify.com", "sample-store.example", "sample-store.example", "sample-store.example"];
  expect(partitionQueue(q, l, "final")).toEqual({
    pending: ["sample-store.example", "sample-store.example"], sent: ["sample-store.example"], rejected: ["sample-store.example"],
  });
  expect(partitionQueue(q, l, "script").pending).toEqual(["sample-store.example", "sample-store.example", "sample-store.example"]);
});

// idsNamedInError: only ids of the current batch, matched as whole tokens case-insensitively;
// "sample-store.example" must not match inside "sample-store.example".
test("error text matches only ids of the batch, whole-token", () => {
  const batch = ["sample-store.example", "sample-store.example", "https-shop.com", "already"];
  const err = "Email already sent for: sample-store.example, HTTPS-SHOP.COM. See https://example.invalid";
  expect(idsNamedInError(err, batch)).toEqual(["sample-store.example", "https-shop.com", "already"]);
  expect(idsNamedInError(err, ["sample-store.example"])).toEqual([]);
  expect(idsNamedInError("", batch)).toEqual([]);
});

// markIds keeps an existing `sent` when asked to mark it rejected; unmarkIds removes only the
// outcome it is given.
test("sent is never downgraded; undo removes only the asked outcome", () => {
  const l: Ledger = {};
  expect(markIds(l, "final", ["sample-store.example", "sample-store.example"], "sent", undefined, AT)).toEqual({ added: 2, kept: 0 });
  expect(markIds(l, "final", ["sample-store.example", "sample-store.example"], "rejected", "x", AT)).toEqual({ added: 1, kept: 1 });
  expect(l["final|sample-store.example"].outcome).toBe("sent");
  expect(unmarkIds(l, "final", "all", "rejected")).toEqual({ removed: 1 });
  expect(Object.keys(l).sort()).toEqual(["final|sample-store.example", "final|sample-store.example"]);
  expect(unmarkIds(l, "final", ["sample-store.example"], "rejected")).toEqual({ removed: 0 });
  expect(unmarkIds(l, "final", ["sample-store.example"], "sent")).toEqual({ removed: 1 });
});

// The new app's paste-an-error filer (tools/public/app/emails.mjs) names the same ids as the server
// function on tricky inputs (punctuation, U+200B prefix, parentheses). It replaced hub.html's copy (2026-12-14).
const importEsm = new Function("u", "return import(u)") as (u: string) => Promise<any>;
const emails = () => importEsm(pathToFileURL(path.join(process.cwd(), "tools/public/app/emails.mjs")).href);
test("the app's error filer agrees with idsNamedInError()", async () => {
  const { fileError } = await emails();
  const batch = ["sample-store.example", "sample-store.example", "https-shop.com", "x-y.com"];
  for (const err of ["already sent: sample-store.example;HTTPS-SHOP.COM.", "​sample-store.example", "(x-y.com) failed", "nothing"]) {
    const f = fileError(err, batch);
    expect([...f.sent, ...f.rejected].sort()).toEqual([...idsNamedInError(err, batch)].sort());
  }
});

// The app's wave is capped by URL LENGTH as well as count; paste order is kept.
test("the app's batch is capped by URL LENGTH as well as count", async () => {
  const { cutBatch } = await emails();
  const base = "https://example.invalid";
  const long  = Array.from({ length: 600 }, (_, i) => `store-with-a-fairly-long-name-${i}.myshopify.com`);
  const short = Array.from({ length: 600 }, (_, i) => `s${i}.myshopify.com`);
  const cut = cutBatch(long, base, 250, 8000) as string[];
  expect(cut.length).toBeLessThan(250);
  expect((base + "?adIds=" + cut.join(",")).length).toBeLessThanOrEqual(8000);
  expect(cutBatch(short, base, 250, 8000)).toHaveLength(250);
  expect(cut).toEqual(long.slice(0, cut.length));   // paste order kept
});

// BANNER_IDS = the ids the banner names; BATCH adds four the banner does not name (they must stay pending).
// The 2026-10-05 Final batch: Analytics's red banner named 42 of the 250 ids.
const BANNER_IDS = ["sample-store.example", "sample-store.example", "sample-store.example", "odstoys-it",
  "office360s-com", "oilcanman-com", "sample-store.example"];
const BATCH = [...BANNER_IDS, "sample-store.example", "novedvierka-sk", "novinhouse-com", "sample-store.example"];

// clarityBanners files each banner line by its wording (already sent ⇒ sent, no project ⇒
// rejected) and reads ids only from that line — never from the Recipients list on the same page.
// No banner ⇒ undefined (nothing read), not [].
test("clarityBanners reads ONLY each banner's line, and files each by its own wording", () => {
  const batch = [...BATCH, "sample-store.example"];
  const page = "Final Email\nFinal email already sent for: " + BANNER_IDS.join(", ")
    + "\nNo project found for: sample-store.example"
    + "\nRecipients\n" + batch.join("\n") + "\nSend";
  const hits = clarityBanners(page, batch)!;
  expect(hits.map(h => [h.outcome, h.ids])).toEqual([
    ["sent", BANNER_IDS],
    ["rejected", ["sample-store.example"]],
  ]);
  expect(clarityBanners("Final Email\nRecipients\n" + batch.join("\n"), batch)).toBeUndefined();
  expect(clarityBanners("No project found for: sample-store.example", batch)![0].ids).toEqual([]);
});

// Server buildBatch and the app's cutBatch must cut identical batches across size / cap combos.
test("buildBatch (server) and cutBatch (app) cut the same batch", async () => {
  const { cutBatch } = await emails();
  const ids = Array.from({ length: 700 }, (_, i) => (i % 3 ? `s${i}.myshopify.com` : `store-with-a-long-name-${i}.myshopify.com`));
  for (const [size, max] of [[250, 8000], [250, 4000], [100, 100000], [1, 500]] as const) {
    expect(cutBatch(ids, EMAIL_BASE.final, size, max)).toEqual(buildBatch(ids, EMAIL_BASE.final, size, max));
  }
});

// The URL cap constant must be below the measured 431 threshold and be the same number in the
// server module and the app's Max URL input (default, max and clamp).
test("URL cap: Analytics 431s past ~8 KB of headers — server and the app share one cap (2026-11-09)", () => {
  const tools = fs.readFileSync(path.join(process.cwd(), "tools/public/app/tools.js"), "utf8");
  expect(CLARITY_MAX_URL).toBeLessThan(6278);   // measured: 6,278 chars refused, 6,252 loaded
  expect(tools).toContain(`[maxUrl, setMaxUrl] = useState(${CLARITY_MAX_URL})`);
  expect(tools).toContain(`max="${CLARITY_MAX_URL}" value=\${maxUrl} onChange=\${e => setMaxUrl(Math.max(500, Math.min(${CLARITY_MAX_URL},`);
  const long = Array.from({ length: 300 }, (_, i) => `store-${String(i).padStart(4, "0")}sample-store.example`);
  expect(batchUrl("script", buildBatch(long, EMAIL_BASE.script, 250, CLARITY_MAX_URL)).length).toBeLessThanOrEqual(CLARITY_MAX_URL);
})
