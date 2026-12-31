// Redesign (docs/redesign/SPEC.md §8). Phase 1: /next works offline and its Today board only GROUPS the
// server's Fix Queue — the card counts equal the queue's own lists. Phase 2: writes go ONLY through
// writes.mjs, to the classic routes, with the review token, with the classic page's own bodies — so a
// write from /next makes the same ledger entry as one from the classic Fix Queue.
import { test, expect } from "@playwright/test";
import * as fs from "fs";
import * as path from "path";
import { pathToFileURL } from "url";

const APP = path.join(__dirname, "..", "tools", "public", "app");
// eslint-disable-next-line @typescript-eslint/no-implied-eval
const importEsm = new Function("u", "return import(u)") as (u: string) => Promise<any>;
const loadBoard = async () => (await importEsm(pathToFileURL(path.join(APP, "board.mjs")).href)).boardFrom;
const board = () => importEsm(pathToFileURL(path.join(APP, "board.mjs")).href);
const writes = () => importEsm(pathToFileURL(path.join(APP, "writes.mjs")).href);

const walk = (adID: string, extra: object) => ({ adID, platform: "Shopify", state: "Processing", band: "P3", ordered: [], outside: [], ...extra });
const QUEUE = {
  loaded: true, indexed: true, milvusFiredToday: 3, milvusCap: 20, walkByDesign: 45, readinessNote: "1 unread — counted",
  walk: [
    walk("a1", { next: { group: "Product Ingestion", approval: "batch", kind: "missing" } }),
    walk("a2", { next: { group: "VectorIndex Product Index", approval: "single", kind: "failed" } }),
    walk("a3", { stop: { code: "no_key", why: "IndexingVerified has no key" } }),
    walk("a4", { stop: { code: "no_key", why: "Metadata Status Update has no key" } }),
    walk("a5", { stop: { code: "failed_needs_human", why: "Product Ingestion failed" } }),
  ],
  readiness: [
    { adID: "b1", key: "BrandVoice", why: "missing" },
    { adID: "b2", key: "SafetyCheck", why: "Not Run", held: "retriggered before" },
  ],
  move: [
    { adID: "c1", from: "Blocked on Merchant", target: "Processing", source: "Blocked on Merchant - Action", why: "no reason" },
    { adID: "c2", from: "Shipped", target: "Store Unavailable", source: "Webhook - 12+ topics missing", why: "down" },
    { adID: "c3", from: "Shipped", target: "Store Unavailable", source: "Webhook - 12+ topics missing", why: "down" },
  ],
  preOnboarding: [{ adID: "d1", confirmed: true, why: "x" }, { adID: "d2", confirmed: false, why: "y" }],
  readyForMerchant: ["e1"],
  retest: [{ adID: "f1", state: "Bug Fixing", why: "TC2 failed" }], retestBlocked: 69,
};

test.describe("redesign Phase 1 — Today board", () => {
  test("PARITY: every queue row lands on exactly one card; counts equal the queue's lists", async () => {
    const b = (await loadBoard())(QUEUE);
    const ids = (cs: any[]) => cs.flatMap(c => c.items.map((i: any) => i.adID)).sort();
    // Every listed row of the queue, once — nothing dropped, nothing double-counted.
    expect([...ids(b.review), ...ids(b.person)].sort()).toEqual(
      ["a1", "a2", "a3", "a4", "a5", "b1", "b2", "c1", "c2", "c3", "d1", "d2", "e1", "f1"].sort());
    for (const c of [...b.review, ...b.person]) expect(c.count).toBe(c.items.length);
    expect(b.totals).toEqual({ review: 9, person: 5, byDesign: 45 });
  });

  test("POSITIVE: walk stops are grouped by code on 'Needs a person'; moves by (target, source); VectorIndex apart", async () => {
    const b = (await loadBoard())(QUEUE);
    const byId = Object.fromEntries([...b.review, ...b.person].map((c: any) => [c.id, c]));
    expect(byId["stop:no_key"].count).toBe(2);
    expect(byId["stop:failed_needs_human"].count).toBe(1);
    expect(byId["vectorindex"].detail).toContain("3 of 20");
    expect(byId["move:Store Unavailable\u0000Webhook - 12+ topics missing"].count).toBe(2);
    expect(byId["pre"].detail).toContain("1 confirmed · 1 unconfirmed");
    expect(byId["retest"].detail).toContain("69");
    expect(b.notes.join(" ")).toContain("45");
  });

  test("NEGATIVE: an empty queue makes no card and no total (never invents work)", async () => {
    const b = (await loadBoard())({ loaded: true, indexed: true, walk: [], readiness: [], move: [], preOnboarding: [], readyForMerchant: [], retest: [] });
    expect(b.review).toEqual([]); expect(b.person).toEqual([]);
    expect(b.totals).toEqual({ review: 0, person: 0, byDesign: 0 });
  });
});

test.describe("redesign — offline, and writes only through writes.mjs", () => {
  const files = ["index.html", "app.js", "app.css", "board.mjs", "writes.mjs", "tools.js", "emails.mjs", "testrun.mjs", "shots.mjs", "report.mjs", "reportview.js", "triage.mjs", "triage.js", "overview.mjs", "overviewview.js", "details.mjs", "detailsview.js", "fmt.mjs"].map(f => [f, fs.readFileSync(path.join(APP, f), "utf8")] as const);

  test("OFFLINE: no app file loads anything from another host (no Google Fonts, no CDN)", () => {
    // `https://example.invalid` is a link TO the merchant's own store (opened by a person), not an asset this page loads.
    // www.w3.org/2000/svg and /1999/xhtml are XML NAMESPACE names (Save as image's SVG), never fetched.
    for (const [f, src] of files) expect(src, f).not.toMatch(/https?:\/\/(?!localhost|\$\{|www\.w3\.org\/(?:2000\/svg|1999\/xhtml)")/i);
    for (const v of ["preact.js", "preact-hooks.js", "htm.js"]) expect(fs.existsSync(path.join(APP, "vendor", v)), v).toBe(true);
  });

  test("READS: app.js, tools.js and board.mjs send nothing — no method, no write route; GETs only to known reads", () => {
    const js = files.filter(([f]) => ["app.js", "board.mjs", "tools.js", "emails.mjs", "testrun.mjs", "shots.mjs", "report.mjs", "reportview.js", "triage.mjs", "triage.js", "overview.mjs", "overviewview.js", "details.mjs", "detailsview.js"].includes(f)).map(([, s]) => s).join("\n");
    expect(js).not.toMatch(/method\s*:/);
    // The one inside getJson + Today's Export (2026-12-16): a plain GET of the full workbook, saved as a file.
    expect(js.match(/\bfetch\(/g)).toHaveLength(2);
    expect([...js.matchAll(/\bfetch\(([^)]*)\)/g)].map(m => m[1]).filter(a => a !== "exportUrl")).toHaveLength(1);   // exportUrl = /mcp/export (?lean=1)
    expect(fs.readFileSync(path.join(__dirname, "..", "tools", "modules", "hub-mode.ts"), "utf8")).toContain('pathname === \\"/mcp/export\\"');
    expect(js).not.toMatch(/\/fire|\/move\b|\/pre\/|\/fix-queue\/rfm|\/rfm\/cancel|\/review|\/record|\/verify|index-run|\/mcp\/live(?![\w-])|\/mcp\/cancel|launch-chrome|\/lookup|\/sc\/cancel|\/sm\/cancel|\/webhooks\/check|"\/mf\/webhooks\/register"|\/mf\/run|\/rfm\/run|\/ds\/(run|live|upload)|\/em\/(live|auto|mark|unmark)|\/ac\/scan|\/tr\/(resolve|run|stop)|skip-webhooks|\/mcp\/upload|done-check|-probe|\/ss\/(run|manual|reset|csv\/(upload|append|run|stop)|skiplist\/(add|remove|import))/);
    const urls = [...new Set([...js.matchAll(/getJson\(\s*[`"']([^`"'?$]+)/g)].map(m => m[1]))];
    // Phase 3a adds the Run a pull reads (datasets · size · parts · Chrome check) and the escalation list — all on READ_ONLY_GET_AUDIT.
    expect(urls.sort()).toEqual(["/hub/mode", "/settings", "/mcp/check-cdp", "/mcp/datasets", "/mcp/escalate", "/mcp/fix-queue", "/mcp/fix-queue/coverage", "/mcp/fix-queue/escalations", "/mcp/fix-queue/history",
      "/mcp/fix-queue/run", "/mcp/live-count", "/mcp/merchant", "/mcp/merchants", "/mcp/parts", "/mcp/status",
      "/mf/segments", "/mf/segment-count", "/em/streams", "/em/ledger", "/ac/results", "/tr/sites", "/tr/status", "/ss/skiplist",
      // 4c-1 Daily Report: the retrigger outcomes + trend (literal getJson) — the rest of its reads are REPORT_GETS below.
      "/mf/retrigger-outcomes", "/mcp/trend",
      // The Daily Report (2026-12-18): the day in text — on READ_ONLY_GET_AUDIT.
      "/mcp/daily-report",
      // The Weekly report (2026-12-18): the same card, Weekly selected — on READ_ONLY_GET_AUDIT.
      "/mcp/weekly-report",
      // Alerts on the daily counts (2026-12-18) — on READ_ONLY_GET_AUDIT.
      "/mcp/alerts",
      // 4b Daily triage: the previous run-day's journal line (?date=, stepping back over days with no run).
      "/mcp/journal",
      // Function-parity check (2026-12-14): the classic 🛡 Shopify guard line on Audit a segment (hub-server's own read).
      "/guard/status",
      // 2026-12-23: is the storefront-check browser visible or headless (the Run dialog's switch).
      "/mcp/store-check-browser",
      // 2026-12-24: every error in the run, who fixes it (Today's "Who fixes the errors", asked on open) — on READ_ONLY_GET_AUDIT.
      "/mcp/who-fixes"].sort());
    // The Report's other reads go through its GETS list: every one must be a GET on READ_ONLY_GET_AUDIT.
    const rv = files.find(([f]) => f === "reportview.js")![1];
    const gets = [...rv.slice(rv.indexOf("const GETS"), rv.indexOf("];", rv.indexOf("const GETS"))).matchAll(/"(\/[\w/-]+)/g)].map(m => m[1]);
    expect(gets.sort()).toEqual(["/mcp/ba-upgrade", "/mcp/analytics-gaps", "/mcp/failures", "/mcp/journal", "/mcp/last", "/mcp/overnight-diff", "/mcp/state-compare", "/mcp/today"]);
    const audit = fs.readFileSync(path.join(__dirname, "..", "tools", "modules", "hub-mode.ts"), "utf8");
    for (const g of gets) expect(audit, g).toContain(`pathname === \\"${g}\\"`);
    // 4c-2 Overview: its GETS list, every one a GET on READ_ONLY_GET_AUDIT.
    const ov = files.find(([f]) => f === "overviewview.js")![1];
    const ovGets = [...ov.slice(ov.indexOf("const GETS"), ov.indexOf("];", ov.indexOf("const GETS"))).matchAll(/"(\/[\w/-]+)/g)].map(m => m[1]);
    expect(ovGets.sort()).toEqual(["/mcp/ba-upgrade", "/mcp/failures", "/mcp/fix-queue/coverage", "/mcp/journal", "/mcp/real-unsafe", "/mcp/today", "/mf/retrigger-outcomes"]);
    for (const g of ovGets) expect(audit, g).toContain(`pathname === \\"${g}\\"`);
    // 4d Details: its GETS list, every one a GET on READ_ONLY_GET_AUDIT.
    const dt = files.find(([f]) => f === "detailsview.js")![1];
    const dtGets = [...dt.slice(dt.indexOf("const GETS"), dt.indexOf("];", dt.indexOf("const GETS"))).matchAll(/"(\/[\w/-]+)/g)].map(m => m[1]);
    expect(dtGets.sort()).toEqual(["/mcp/ba-upgrade", "/mcp/analytics-gaps", "/mcp/failures", "/mcp/last", "/mcp/overnight-diff", "/mcp/state-compare", "/mcp/today"]);
    for (const g of dtGets) expect(audit, g).toContain(`pathname === \\"${g}\\"`);
  });

  test("WRITES: writes.mjs has ONE fetch and POSTs only to the classic hub's own routes — never the portal itself", () => {
    const src = fs.readFileSync(path.join(APP, "writes.mjs"), "utf8");
    expect(src.match(/\bfetch\(/g)).toHaveLength(1);
    const routes = [...new Set([...src.matchAll(/["'`](\/(?:mcp|sc|sm|mf|ds|rfm|em|ac|tr|ss)\/[\w/-]+)(?:["'`]|\$\{)/g)].map(m => m[1]))].sort();   // `${` = a template with a query
    expect(routes).toEqual(["/mcp/fix-queue/cancel", "/mcp/fix-queue/chain/recheck", "/mcp/fix-queue/chain/start", "/mcp/fix-queue/chain/stop", "/mcp/fix-queue/fire", "/mcp/fix-queue/move", "/mcp/fix-queue/move-verify", "/mcp/fix-queue/pre/results",
      "/mcp/fix-queue/pre/submit", "/mcp/fix-queue/pre/upload", "/mcp/fix-queue/review", "/mcp/fix-queue/rfm", "/mcp/fix-queue/verify",
      // Phase 3a: the pull (reads MerchantPortal), the index re-read, cancel, Chrome launch, and the escalation RECORD (a local list).
      "/mcp/cancel", "/mcp/escalate/review", "/mcp/escalate/send", "/mcp/fix-queue/escalations/record", "/mcp/index-run", "/mcp/launch-chrome", "/mcp/live",
      // Phase 3b: Tools panels — Status & JS + Step Matrix (reads), webhooks check (read) and register (MISSING only, re-read first).
      "/sc/lookup", "/sc/cancel", "/sm/lookup", "/sm/cancel", "/mf/webhooks/check", "/mf/webhooks/register",
      // Phase 3b-2: segment audit (DRY RUN only) · Ready for Merchant list / Discussion check / Preview (never a send).
      "/mf/run", "/mf/review", "/mf/cancel", "/ds/live", "/ds/upload", "/ds/run", "/ds/cancel", "/rfm/run", "/rfm/review", "/rfm/cancel",
      // Phase 3b-3: Merchant emails — list read, auto-clean in the debug Chrome (never presses Send), the local sent ledger.
      "/em/live", "/em/auto", "/em/mark", "/em/unmark",
      // 3d-1: Storefront testing — Accessibility scan (local browser, no portal write).
      "/ac/scan",
      // 3d-2: Test Runner — local site list, resolve (reads MerchantPortal), local Playwright run.
      "/tr/sites", "/tr/resolve", "/tr/run", "/tr/stop",
      // 3d-3: Screenshot — the Screenshot API + local fallback, the CSV bulk run, the local skip list.
      "/ss/run", "/ss/manual", "/ss/reset", "/ss/csv/upload", "/ss/csv/append", "/ss/csv/run", "/ss/csv/stop",
      "/ss/skiplist/add", "/ss/skiplist/remove", "/ss/skiplist/import",
      // Parity 4a: skip webhooks mid-run · workbook upload · ⑤ DONE check (read) · the three storefront browser checks (§7d, read).
      "/mcp/skip-webhooks", "/mcp/upload", "/mcp/fix-queue/done-check", "/mcp/bom-webhook-probe", "/mcp/js-unknown-probe", "/mcp/safety-probe",
      // 4c-1: the Daily Report's Verify now — re-checks webhooks of retriggered merchants, read only.
      "/mf/retrigger-outcomes/verify",
      // 2026-12-15: "Check stores, then register" — opens the 12+ webhook-topic storefronts, read only.
      "/mcp/fix-queue/store-check",
      // 2026-12-17: Re-read these merchants — the list row + per-merchant reads for a card's merchants, read only.
      "/mcp/reread",
      // 2026-12-17: the Script Email, sent by the hub on Analytics's page after the review (script-send.ts).
      "/mcp/fix-queue/script",
      // 2026-12-18: the quick-step countdown (FIX_QUEUE_AUTO_SEND=on only): Start now · Skip.
      "/mcp/fix-queue/auto-send",
      // 2026-12-17: Step Matrix for a whole group — the list is pulled read only, then each step table is read.
      "/sm/group",
      // 2026-12-23: the storefront-check browser visible or headless — a hub setting until restart, writes nothing anywhere.
      "/mcp/store-check-browser"].sort());
    expect(src).not.toMatch(/bulk-status|\/api\//);
  });

  test("SAFE: the page never writes HTML from data (Preact escapes text)", () => {
    for (const [f, src] of files) expect(src, f).not.toMatch(/innerHTML|dangerouslySetInnerHTML/);
  });
});

// Phase 2 — the bodies below are copied from tools/public/hub.html (fqSend · fqSendReadiness · fqSendMove ·
// fqPreUpload · fqPreSubmit · fqRfmPost). Same route + same body ⇒ the server ledgers the same entry.
const Q2 = {
  ...QUEUE,
  walk: [
    walk("a1", { next: { group: "Product Ingestion", key: "ProductIngestion", action: "retrigger_step", approval: "batch", kind: "missing" } }),
    walk("a6", { next: { group: "Webhook Registration", key: "", action: "register_webhooks", approval: "batch", kind: "missing" } }),
    walk("a2", { next: { group: "VectorIndex Product Index", key: "MilvusProductIndexCreation", action: "retrigger_step", approval: "single", kind: "failed" } }),
  ],
  readiness: [{ adID: "b1", key: "BrandVoice", action: "retrigger_brand_voice", why: "missing" }, { adID: "b2", key: "BrandVoice", action: "retrigger_brand_voice", why: "x", held: "tried" }],
  move: [
    { adID: "c2", from: "Shipped", target: "Store Unavailable", source: "Webhook - 12+ topics missing", why: "down", reason: "Browser confirmed down 2026-12-12" },
    { adID: "c3", from: "Shipped", target: "Store Unavailable", source: "Webhook - 12+ topics missing", why: "down", reason: "Browser confirmed down 2026-12-12", confirm: true },
  ],
};

test.describe("redesign Phase 2 — the same writes as the classic Fix Queue", () => {
  test("PARITY walk: items {adID,key,action}, VectorIndex only when ticked, P1–P3, the token", async () => {
    const w = await writes();
    const steps = w.planFor("walk", Q2);
    expect(steps.ids).toEqual(["a1", "a6"]);
    expect(w.bodyFor(steps, "T1", ["a1", "a6"])).toEqual({ confirm: "SEND", reviewToken: "T1", priorities: [1, 2, 3],
      items: [{ adID: "a1", key: "ProductIngestion", action: "retrigger_step" }, { adID: "a6", key: "", action: "register_webhooks" }], milvusApproved: [] });
    const mil = w.planFor("vectorindex", Q2);
    expect(mil.on("a2")).toBe(true);   // 2026-12-16 (ops): ticked by default; each build still its own row and counted
    expect(w.bodyFor(mil, "T2", ["a2"])).toEqual({ confirm: "SEND", reviewToken: "T2", priorities: [1, 2, 3],
      items: [{ adID: "a2", key: "MilvusProductIndexCreation", action: "retrigger_step" }], milvusApproved: ["a2"] });
    expect(w.WRITE_ROUTES.walk).toBe("/mcp/fix-queue/fire");
  });

  test("PARITY readiness · move · pre · rfm: the classic bodies, the classic routes", async () => {
    const w = await writes();
    const rd = w.planFor("rd:BrandVoice", Q2);
    expect(rd.ids).toEqual(["b1"]);   // a held row is never offered
    expect(w.bodyFor(rd, "T", ["b1"])).toEqual({ confirm: "SEND", reviewToken: "T", priorities: [1, 2, 3], items: [{ adID: "b1", key: "BrandVoice", action: "retrigger_brand_voice" }] });
    const mv = w.planFor("move:Store Unavailable\u0000Webhook - 12+ topics missing", Q2);
    expect([mv.on("c2"), mv.on("c3")]).toEqual([true, false]);   // CONFIRM-first starts unticked
    expect(mv.extra).toEqual({ target: "Store Unavailable", source: "Webhook - 12+ topics missing", reason: "Browser confirmed down 2026-12-12" });
    expect(w.bodyFor(mv, "T", ["c2"])).toEqual({ confirm: "SEND", reviewToken: "T", target: "Store Unavailable", source: "Webhook - 12+ topics missing",
      reason: "Browser confirmed down 2026-12-12", items: [{ adID: "c2" }] });
    expect(w.WRITE_ROUTES.move).toBe("/mcp/fix-queue/move");
    const pre = w.planFor("pre", Q2);
    expect([pre.on("d1"), pre.on("d2")]).toEqual([true, false]);   // UNCONFIRMED starts unticked
    expect(w.bodyFor(pre, "T", ["d1"], { lightMode: true })).toEqual({ confirm: "UPLOAD", reviewToken: "T", items: ["d1"], lightMode: true });
    const sub = w.preSubmitPlan({ id: "job-1", rows: [{ adID: "d1", included: true }] });
    expect(sub.extra).toEqual({ jobId: "job-1" });
    expect(w.bodyFor(sub, "T", [])).toEqual({ confirm: "SUBMIT", reviewToken: "T", id: "job-1" });
    const now = Date.parse("2026-12-12T10:00:00Z");
    const snap = { ledger: {}, freshMin: 60, previewed: { e1: "2026-12-12T09:30:00Z" } };
    const rfm = w.planFor("rfm", Q2, snap, now);
    expect(rfm.ids).toEqual(["e1"]);
    expect(w.bodyFor(rfm, "T", ["e1"])).toEqual({ mode: "send", items: ["e1"], confirm: "SEND", reviewToken: "T" });
  });

  test("NEGATIVE: no token ⇒ no body; a stale preview, a ledgered id or an unread ledger is never sendable", async () => {
    const w = await writes();
    expect(() => w.bodyFor(w.planFor("walk", Q2), "", ["a1"])).toThrow(/review/);
    const now = Date.parse("2026-12-12T10:00:00Z");
    expect(w.rfmSendable(Q2, { ledger: {}, freshMin: 60, previewed: { e1: "2026-12-12T08:00:00Z" } }, now)).toEqual([]);
    expect(w.rfmSendable(Q2, { ledger: { e1: { outcome: "UNKNOWN" } }, freshMin: 60, previewed: { e1: "2026-12-12T09:59:00Z" } }, now)).toEqual([]);
    expect(w.rfmSendable(Q2, { ledger: null, previewed: { e1: "2026-12-12T09:59:00Z" } }, now)).toEqual([]);
    expect(w.rfmPreviewable(Q2, { ledger: null })).toEqual([]);
    expect(w.planFor("stop:no_key", Q2)).toBeNull();   // a person card has nothing to send
  });
});

test.describe("redesign Phase 2 — Sending and Done lanes", () => {
  const RUN = {
    run: { id: "r1", running: false, verifying: false, verifyAt: "2026-12-12T10:03:00Z", note: "", rows: [
      { adID: "a1", key: "ProductIngestion", action: "retrigger_step", outcome: "sent", why: "ok" },
      { adID: "a6", key: "", action: "register_webhooks", outcome: "refused", why: "plan_changed — the walk now picks Metadata Update" }] },
    moves: [{ id: "m1", target: "Store Unavailable", source: "x", running: false, verifying: false, verifyAt: "", note: "", rows: [
      { adID: "c2", outcome: "sent", why: "ok", verify: { verdict: "moved", state: "Store Unavailable" } }] }],
    preJobs: [{ id: "j1", phase: "uploaded", fileName: "pre.txt", rows: [{ adID: "d1", included: true }] }],
    rfm: { running: false, rows: [] },
  };

  test("POSITIVE: a sent row waiting for its re-check is Sending; a refusal is shown verbatim; a fully re-checked move is not", async () => {
    const b = await board();
    // 2026-12-29 UX review: a FAILED pre-onboarding job with nothing in it is no card (it sat in Running all day); one with
    // merchants stays, at 100% so the progress bar never treats it as in progress.
    const pre = (rows: unknown[]) => b.sendingCards({ preJobs: [{ id: "p1", phase: "failed", fileName: "f.xlsx", rows }] });
    expect(pre([])).toEqual([]);
    expect(pre([{ adID: "a", included: true }])[0]).toMatchObject({ id: "pre:p1", pct: 100 });
    const cards = b.sendingCards(RUN, { run: 2 });
    expect(cards.map((c: any) => c.id)).toEqual(["run:r1", "pre:j1"]);
    expect(cards[0].items[1].text).toContain("plan_changed — the walk now picks Metadata Update");
    expect(cards[0].act).toMatchObject({ what: "recheck_run" });
    expect(cards[1].act).toMatchObject({ what: "pre_submit", write: true });   // the SECOND approval
  });

  test("UNKNOWN: a write with no re-check is 'not re-checked' (unk), never done; Done counts only cleared / moved / sent", async () => {
    const b = await board();
    const h = { day: "2026-12-12", stateRead: true, rfmLedgerRead: true, rows: [
      { at: "2026-12-12T10:00:00", adID: "a1", kind: "walk", what: "Retrigger ProductIngestion", verify: "" },
      { at: "2026-12-12T10:00:00", adID: "a7", kind: "walk", what: "Retrigger ProductIngestion", verify: "STILL MISSING — no change" },
      { at: "2026-12-12T09:00:00", adID: "c2", kind: "move", what: "Status → Store Unavailable", verify: "MOVED — now Store Unavailable" },
      { at: "2026-12-12T08:00:00", adID: "e1", kind: "email", what: "Off-waitlist email", verify: "UNKNOWN — may have gone out; check Analytics" }] };
    const done = b.doneCards(h);
    const walkCard = done.find((c: any) => c.id === "done:walk");
    expect(walkCard.chips).toEqual([["unk", "1 not re-checked"], ["bad", "1 still missing"]]);
    expect(done.find((c: any) => c.id === "done:email").chips).toEqual([["unk", "1 UNKNOWN"]]);
    expect(b.doneCount(h)).toBe(1);   // only the MOVED one
    expect(b.doneCards(null)).toEqual([]);
    expect(b.historyGroups(h).map((g: any) => g.n)).toEqual([2, 1, 1]);
  });
});

test.describe("redesign Phase 3a — Run a pull, escalations", () => {
  test("PARITY: the pull / index-run queries are the classic ⚙ Run & controls' — webhook skip, split part, opt-in probes", async () => {
    const w = await writes();
    expect(w.pullQuery({ dataset: "mcp" })).toBe("dataset=mcp");
    expect(w.pullQuery({ dataset: "processing_all", checkWebhooks: false, parts: 5, part: 2 })).toBe("dataset=processing_all&skipWebhooks=1&parts=5&part=2");
    expect(w.indexQuery({})).toBe("");
    expect(w.indexQuery({ probeStorefront: true, probeOutOfScope: true, checkWebhooks: false })).toBe("probeOutOfScope=1&probeStorefront=1&skipWebhooks=1");
  });

  test("SPLIT: the next part is the first not loaded, then the first incomplete; a different split starts at 1; all loaded ⇒ null", async () => {
    const w = await writes();
    const st = { dataset: "processing_all", parts: 5, done: [1, 2], incomplete: [{ part: 4, why: "incomplete — 504" }], running: [], notLoaded: [3, 5] };
    expect(w.nextPart(5, st, "processing_all")).toBe(3);
    expect(w.nextPart(5, { ...st, notLoaded: [] }, "processing_all")).toBe(4);
    expect(w.nextPart(5, { ...st, notLoaded: [], incomplete: [] }, "processing_all")).toBeNull();
    expect(w.nextPart(4, st, "processing_all")).toBe(1);
    expect(w.nextPart(5, st, "mcp")).toBe(1);
  });

  const ESC = { recordReadable: true, candidates: [
    { key: "a3|no_key|IndexingVerified", adID: "a3", owner: "Nada Kamel", kind: "no_key", issue: "no key", step: "IndexingVerified" },
    { key: "a4|no_key|Metadata", adID: "a4", owner: "Nada Kamel", kind: "no_key", issue: "no key", step: "Metadata" },
    { key: "z9|enrichment|Stage 2", adID: "z9", owner: "Rayhan Shikder", kind: "enrichment", issue: "STAGE FAILED", step: "Stage 2" },
  ], recorded: [{ key: "a4|no_key|Metadata", status: "OPEN" }] };

  test("POSITIVE: a card's escalations are its own adIDs minus the OPEN ones; the rest get their own card", async () => {
    const b = await board();
    const r = b.escalationsFor(ESC, ["a3", "a4"]);
    expect(r.rows.map((x: any) => x.key)).toEqual(["a3|no_key|IndexingVerified"]);
    expect(r.open).toBe(1);
    const other = b.otherEscalationCard(ESC, QUEUE);   // a3 / a4 are walk stops on the board already
    expect(other.items.map((i: any) => i.adID)).toEqual(["z9"]);
    expect(other.detail).toContain("Rayhan Shikder");
  });

  test("UNKNOWN: an unread escalation list records nothing and makes no card", async () => {
    const b = await board();
    expect(b.escalationsFor(null, ["a3"])).toEqual({ rows: [], open: 0, unreadable: true });
    expect(b.escalationsFor({ ...ESC, recordReadable: false }, ["a3"]).unreadable).toBe(true);
    expect(b.otherEscalationCard(null, QUEUE)).toBeNull();
  });
});

test.describe("redesign Phase 3b — Tools panels (pure views)", () => {
  test("CHECK A LIST: joined by adID; unresolved input stays as NOT FOUND; unread steps are UNKNOWN, never clean; worst first", async () => {
    const b = await board();
    const sc = [{ input: "clean.com", adID: "c1" }, { input: "x.com", adID: "" , match: "not found" }, { input: "f1", adID: "f1" }, { input: "u1", adID: "u1" }];
    const sm = [{ adID: "C1", found: true, failed: 0, missing: 0, cells: { "Product Ingestion": "Success" } }, { adID: "f1", found: true, failed: 1, missing: 0, cells: {} }];
    const g = b.checkGrid(sc, sm);
    expect(g.rows.map((r: any) => r.input)).toEqual(["f1", "u1", "x.com", "clean.com"]);
    expect(g.rows.find((r: any) => r.input === "u1").sm).toBeUndefined();
    expect(g.steps).toEqual(["Product Ingestion"]);
  });

  test("WEBHOOKS: only MISSING may go to Register — UNKNOWN never", async () => {
    const b = await board();
    const v = b.whView({ rows: [{ adID: "r", verdict: "registered" }, { adID: "u", verdict: "unknown" }, { adID: "m", verdict: "missing" }], counts: { missing: 1 } });
    expect(v.missing).toEqual(["m"]);
    expect(v.rows.map((r: any) => r.adID)).toEqual(["m", "u", "r"]);
    expect(b.whView(null).missing).toEqual([]);
  });

  test("COVERAGE: the export lists every UNCOVERED and INVESTIGATING merchant with its verbatim evidence", async () => {
    const b = await board();
    const csv = b.coverageCsv({ uncovered: [{ adID: "a", state: "Shipped", issues: ["Webhook|missing"], evidence: { "Webhook|missing": 'said "no"' } }],
      investigating: [{ adID: "b", state: "Processing", issues: ["X|y"], evidence: {} }] });
    expect(csv).toBe('Lane,adID,State,Issues / evidence\nUNCOVERED,a,Shipped,"Webhook|missing: said ""no"""\nINVESTIGATING,b,Processing,X|y\n');
  });
});

test.describe("redesign Phase 3b-2 — Audit and Off-waitlist never write", () => {
  test("NEGATIVE: the segment audit is ALWAYS a dry run, whatever the caller passes", async () => {
    const w = await writes();
    const b = w.mfRunBody({ segment: "bug_fixing_mcp", priorities: [1, 2, 3, 5], dryRun: false } as any);
    expect(b).toEqual({ segment: "bug_fixing_mcp", dryRun: true, cap: 50, actions: { webhooks: true, brandVoice: true, onboarding: true, safety: false },
      safetyOnlyNotRun: true, priorities: [1, 2, 3, 5], verifyHistory: true });
  });

  test("NEGATIVE: a non-dry Merchant Fixer run or off-waitlist SEND exists ONLY in bodyFor, beside its review token (4e)", async () => {
    const src = fs.readFileSync(path.join(APP, "writes.mjs"), "utf8");
    const lines = src.split("\n").filter(l => /dryRun:\s*(false|!)/.test(l));
    expect(lines.map(l => l.trim())).toEqual([
      'case "mf_run": return { dryRun: false, reviewToken: token, adIds: ids };',
      'case "rfm_list": return { adIds: ids, dryRun: false, reviewToken: token };']);
    expect(src).toMatch(/post\("\/rfm\/run", \{ adIds, dryRun: true, limit \}\)/);
    for (const f of ["app.js", "tools.js"]) expect(fs.readFileSync(path.join(APP, f), "utf8"), f).not.toMatch(/dryRun:\s*(false|!)/);
    const w = await writes();
    expect(() => w.bodyFor(w.mfRealPlan("s", 1), "", ["a"])).toThrow(/review/);          // no token ⇒ no body at all
    expect(() => w.bodyFor(w.rfmListPlan(["a"]), undefined, ["a"])).toThrow(/review/);
  });
});

test.describe("redesign Phase 3b-3 — Merchant emails (pure)", () => {
  const em = () => importEsm(pathToFileURL(path.join(APP, "emails.mjs")).href);
  const BASE = "https://example.invalid";
  const L = (sent: string[], rej: string[] = []) => ({ ok: true, sent: new Set(sent), rejected: new Map(rej.map(x => [x, {}])) });

  test("PASTE: URLs, BOM, zero-width, bullets and headers canonicalise; `https-` stays an adID; a tool URL unwraps", async () => {
    const e = await em();
    expect(e.parseIds(`adIds\n\uFEFF• "https://example.invalid",\nhttps-shop.com\u200B\n${BASE}?adIds=b.com,c.com`))
      .toEqual(["sample-store.example", "https-shop.com", "b.com", "c.com"]);
  });

  test("WAVES: pending = no ledger entry; waves cut by size AND URL length; raw commas", async () => {
    const e = await em();
    const q = ["a.com", "b.com", "c.com", "d.com"];
    expect(e.pendingOf(q, L(["a.com"], ["b.com"]))).toEqual(["c.com", "d.com"]);
    expect(e.wavesOf(q, L([]), BASE, 3, 10_000)).toEqual([["a.com", "b.com", "c.com"], ["d.com"]]);
    expect(e.wavesOf(q, L([]), BASE, 250, `${BASE}?adIds=a.com,b.com`.length)).toEqual([["a.com", "b.com"], ["c.com", "d.com"]]);
    expect(e.urlOf(BASE, ["a.com", "b.com"])).toBe(`${BASE}?adIds=a.com,b.com`);
  });

  test("UNKNOWN: an unread ledger builds no wave and owes nobody — never 'everyone'", async () => {
    const e = await em();
    expect(e.pendingOf(["a.com"], { ok: false, sent: new Set(), rejected: new Map() })).toBeNull();
    expect(e.wavesOf(["a.com"], null, BASE, 250, 6000)).toEqual([]);
  });

  test("ERROR: only ids of THIS wave are filed; 'already sent for:' ⇒ sent, any other line ⇒ rejected", async () => {
    const e = await em();
    const f = e.fileError("Email already sent for: a.com, x.com\nNo project found for: b.com", ["a.com", "b.com", "c.com"]);
    expect(f).toEqual({ sent: ["a.com"], rejected: ["b.com"] });
  });
});

test.describe("redesign Phase 3c — routing", () => {
  test("SERVER: / and /next serve the app; /classic serves hub.html (kept to compare, 2026-12-14)", () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "tools", "hub-server.ts"), "utf8");
    expect(src).toMatch(/pathname === "\/classic"\) \{\s*serveFile\(path\.join\(PUBLIC, "hub\.html"\)/);
    expect(fs.existsSync(path.join(APP, "..", "hub.html"))).toBe(true);
    expect(src).toMatch(/\(pathname === "\/" \|\| pathname === "\/next" \|\| pathname === "\/next\/"\)\) \{\s*serveFile\(path\.join\(PUBLIC, "app", "index\.html"\)/);
    expect(src).not.toMatch(/pathname === "\/"\)[^\n]*\{\s*serveFile\(path\.join\(PUBLIC, "hub\.html"\)/);
  });
});

test.describe("redesign Phase 3d-2 — Test Runner counting (pure)", () => {
  const tr = () => importEsm(pathToFileURL(path.join(APP, "testrun.mjs")).href);
  const play = async (evs: object[]) => { const t = await tr(); return evs.reduce((st: any, e) => t.trApply(st, e), t.emptyRun()); };

  test("RETRY: a failed attempt that will be retried counts nowhere; fail-then-pass is FLAKY, not plain PASS", async () => {
    const s = await play([{ site: "a", tc: "S1", kind: "start" }, { site: "a", tc: "S1", kind: "fail", willRetry: true, retry: 0 }, { site: "a", tc: "S1", kind: "pass", retry: 1 }]);
    expect([s.pass, s.fail, s.why.length]).toEqual([1, 0, 0]);
    expect(s.cards.a.tcs.S1).toMatchObject({ st: "pass", flaky: true });
  });

  test("SERIAL: skipped behind a failing sibling then passing on the retry is NOT flaky", async () => {
    const s = await play([{ site: "a", tc: "S2", kind: "skip", willRetry: true, retry: 0 }, { site: "a", tc: "S2", kind: "pass", retry: 1 }]);
    expect(s.cards.a.tcs.S2.flaky).toBe(false);
  });

  test("GATE: a final fail is counted with a Why row; a skip WITH a diagnosis is a gate Why row, not a fail", async () => {
    const diag = { label: "Store closed", owner: "Merchant", actionable: "merchant", explanation: "password page", shot: "C:\\s\\x.png" };
    const t = await tr();
    const s = await play([{ site: "a", tc: "TC1", kind: "fail", error: "boom" }, { site: "b", tc: "TC1", kind: "skip", diag }, { site: "c", tc: "TC1", kind: "skip" }]);
    expect([s.fail, s.why.map((w: any) => w.kind)]).toEqual([1, ["fail", "skip"]]);
    expect(s.cards.b.tcs.TC1.st).toBe("gate");
    expect(s.cards.c.tcs.TC1).toBeUndefined();
    expect(t.shotOf(diag)).toBe("/tr/shot?f=x.png");
    expect(s.order).toEqual(["a", "b", "c"]);
  });
});

test.describe("redesign Phase 3d-3 — Screenshot rules (pure)", () => {
  const sh = () => importEsm(pathToFileURL(path.join(APP, "shots.mjs")).href);

  test("CSV ROWS: done ⇒ API pass; failed ⇒ queued for the manual fallback with the logged reason; skips are counted", async () => {
    const t = await sh();
    expect(t.csvRun({ domain: "a.com", rowStatus: "done" })).toMatchObject({ outcome: "passed_api" });
    expect(t.csvRun({ domain: "b.com", rowStatus: "failed", line: "[✖] b.com — timeout 120s" })).toMatchObject({ outcome: "pending", apiReason: "timeout 120s" });
    expect(t.csvRun({ domain: "c.com", rowStatus: "skipped_new" })).toMatchObject({ outcome: "skipped", skipKind: "skipped_new" });
    expect(t.csvRun({ rowStatus: "done" })).toBeNull();
  });

  test("SUMMARY: manual-queued counts as FAILED, never recovered; skipped is outside the rate; nothing processed ⇒ '–'", async () => {
    const t = await sh();
    let m = new Map();
    for (const r of [{ shopId: "a", outcome: "passed_api" }, { shopId: "b", outcome: "passed_manual" }, { shopId: "c", outcome: "pending" }, { shopId: "d", outcome: "skipped" }]) m = t.upsert(m, r);
    expect(t.summaryOf(m)).toEqual({ success: 2, failed: 1, skipped: 1, processed: 3, rate: "66.7%" });
    expect(t.summaryOf(t.upsert(new Map(), { shopId: "x", outcome: "skipped" })).rate).toBe("–");
    expect(t.pendingOf(m)).toEqual(["c"]);
  });

  test("SKIP PASTE: tab or 2+ spaces; timestamp ignored; a bare domain gets a reason; CSV quotes commas", async () => {
    const t = await sh();
    const rows = t.parseSkipPaste("a.com\t2026-12-01\tbounced, hard\nb.com  2026-12-02  no mx\nc.com");
    expect(rows).toEqual([{ domain: "a.com", reason: "bounced, hard" }, { domain: "b.com", reason: "no mx" }, { domain: "c.com", reason: "email failure import" }]);
    expect(t.skipCsv(rows.slice(0, 1))).toBe('domain,reason,source\r\na.com,"bounced, hard",csv_import');
  });
});

import { tilesFrom, reportModel, teamsReport, txt, num } from "../tools/public/app/report.mjs";
test.describe("redesign 4c-1 — Daily Report (pure)", () => {
  test("UNREAD: no server answer ⇒ every tile UNKNOWN, every KPI null — never 0", () => {
    const T = tilesFrom({});
    expect(txt(T, "mcp-s-scope")).toBe("–");
    expect(txt(T, "mcp-e2g-sf-fail")).toBe("–");   // the classic HTML started this one at 0
    const m = reportModel(T);
    expect(Object.values(m.K).every(v => v === null)).toBe(true);
    expect(m.hl).toEqual([]);
    expect(teamsReport(m, { now: new Date(2026, 11, 12) }).text).toContain("• In scope: UNKNOWN");
  });
  test("NO BASELINE: Today's new / resolved read '?' (UNKNOWN), carried stays a number", () => {
    const T = tilesFrom({ today: { ready: true, baselineKnown: false, newToday: [1, 2], carried: [1, 2, 3], resolved: [], fireNow: [1], held: [{ count: 4 }], notIndexed: 0 } });
    expect(txt(T, "mcp-t-new")).toBe("?"); expect(num(T, "mcp-t-new")).toBeNull(); expect(num(T, "mcp-t-carried")).toBe(3);
    expect(reportModel(T).kpis.find(k => k.label === "New today")!.sub).toBe("no baseline — UNKNOWN, not 0");
  });
  test("RUNNING (2026-12-29 UX review): while a pull runs, New / resolved / carried are UNKNOWN — never the mid-run NEW count", () => {
    const T = tilesFrom({ today: { ready: true, baselineKnown: true, newToday: [1, 2, 3], carried: [1], resolved: [1], fireNow: [], held: [], notIndexed: 0 } });
    const k = reportModel(T, { running: true }).kpis.find(x => x.label === "New today")!;
    expect(k.v).toBeNull(); expect(k.sub).toBe("a pull is running — UNKNOWN until it ends");
    expect(reportModel(T, { running: true }).hl.some(([, t]: [string, string]) => /new blocker/.test(t))).toBe(false);
    expect(reportModel(T).kpis.find(x => x.label === "New today")!.v).toBe(3);
  });
  test("SOURCES: the classic tile rules — Shipped from ba-upgrade, delta from state-compare, tests from the P1 bucket", () => {
    const T = tilesFrom({
      last: { parsed: { stats: { total: 100, inScope: 60, outOfScope: 30, safetyExcluded: 10 } },
        index: { stats: { e2ClientBlocked: 5, webhookMissing: 0, webhookUnknown: 0, webhookNotChecked: 3, stateReadiness: { byState: { Shipped: { testPassed: 2, testFailed: 1, notRunEnrOk: 4 }, Processing: { testPassed: 9 } } } } } },
      ba: { hasData: true, hasRun: true, shippedTotal: 20, ready: { actionable: 7 }, blocked: 3, gates: [], notIndexed: 0, blockedOurs: 2, blockedClient: 1, readyToUpgrade: 9 },
      sc: { hasData: true, shippedToday: 18, shippedYesterday: 22, fromDay: "2026-12-17" },
    });
    expect(txt(T, "mcp-s-wh")).toBe("?");                       // check skipped ⇒ UNKNOWN, never ✓
    expect(txt(T, "mcp-sc-shipped")).toBe("20");                // the live headline wins over the snapshot
    // the change is ONE source (end-of-day roster both days), never the live headline minus the roster (2026-12-18 audit)
    expect(txt(T, "mcp-sc-shipped-d")).toBe("▼ -4 vs 22 on 2026-12-17 (end-of-day roster)");
    const m = reportModel(T);
    expect([m.K.pass, m.K.fail, m.K.notrun, m.K.mside, m.K.ready]).toEqual([2, 1, 4, 5, 7]);
    expect(m.scopePct).toBe(60);
  });
});

import { todayModel, realUnsafeModel, blockedModel, prevDayLine, prevDays, LIST_MAX } from "../tools/public/app/triage.mjs";
test.describe("redesign 4b — Daily triage (pure)", () => {
  const row = (i: number) => ({ adID: `a${i}.myshopify.com`, platform: "Shopify", blocker: "b", action: "x", pri: "P1", state: "Shipped", since: "3d" });
  test("NO BASELINE: new / resolved read '?' (UNKNOWN); carried, fire, held stay numbers; the empty NEW list says UNKNOWN", () => {
    const m = todayModel({ ready: true, baselineKnown: false, asOf: "2026-12-12", newToday: [], carried: [row(1)], resolved: [], fireNow: [row(2)], held: [{ code: "out_of_priority", count: 3, why: "w" }], notIndexed: 2, merchantBlocked: { newToday: null, carried: 4, resolved: null } });
    expect(m.kpis.map(k => k.v)).toEqual(["?", 1, "?", 1, 3, 2]);
    expect(m.newEmpty).toBe("UNKNOWN — no baseline to compare against.");
    expect(m.mb).toBe("Merchant-side blocked (not listed here): ? new · 4 carried · ? no longer merchant-side (not in Resolved)");
    expect(m.notResolved).toBe("");   // no baseline: nothing to explain about Resolved (it is UNKNOWN)
  });
  test("NOT READY: no dataset ⇒ every tile UNKNOWN (null), never 0", () => {
    expect(todayModel(undefined).kpis.every(k => k.v === null)).toBe(true);
    expect(realUnsafeModel({ ready: true, noSafetyColumn: true }).base).toMatch(/^UNKNOWN/);
    expect(blockedModel({ loaded: false }).ready).toBe(false);
  });
  test("LISTS: first 25 shown like the classic page, the rest counted and copyable", () => {
    const m = todayModel({ ready: true, baselineKnown: true, baselineDay: "2026-12-11", asOf: "x", newToday: Array.from({ length: 30 }, (_, i) => row(i)), carried: [], resolved: [], fireNow: [], held: [], notIndexed: 0 });
    expect([m.newList.length, m.newMore, m.allNew.length]).toEqual([LIST_MAX, 5, 30]);
  });
  test("REAL UNSAFE: only kind real_unsafe is listed; no baseline ⇒ NEW / GONE '?'", () => {
    const m = realUnsafeModel({ ready: true, dataset: "MCP", comparedPopulation: "MCP", baselineDay: null, inBlockedOnSafety: 2, real: 1, newCount: null, goneCount: null, cleared: 5, unknown: 1,
      rows: [{ adID: "r", kind: "real_unsafe" }, { adID: "o", kind: "override_unknown" }, { adID: "c", kind: "ats_cleared" }] });
    expect(m.rows.map(r => r.adID)).toEqual(["r"]);
    expect(m.kpis.map(k => k.v)).toEqual([1, "?", "?", 5, 1]);
  });
  test("BLOCKED: zero-count actions are not chips; the probe needs Closed* rows and no probe running", () => {
    const m = blockedModel({ loaded: true, dataset: "MCP", probeNote: "n", closed: 1, byAction: [{ n: 0, label: "z" }, { n: 2, label: "MOVE" }], merchant: { byAction: [], indexed: false } });
    expect(m.safety).toEqual([{ n: 2, label: "MOVE" }]);
    expect(m.merchantNote).toMatch(/UNKNOWN/);
    expect(m.canProbe).toBe(true);
    expect(blockedModel({ loaded: true, probeRunning: true, closed: 1 }).canProbe).toBe(false);
  });
  test("PREVIOUS RUN-DAY: stepped back from yesterday, at most 10 days; nothing found ⇒ no line (never 0)", () => {
    expect(prevDays(new Date(2026, 11, 1), 2)).toEqual(["2026-11-30", "2026-11-29"]);
    expect(prevDayLine({ day: "d", entries: [] })).toBeNull();
    expect(prevDayLine({ day: "d", entries: [{ dataset: "MCP", n: { inScope: 5 }, today: { baselineKnown: false, fireNow: 1, held: 2 } }] })!.runs[0])
      .toBe("MCP 5 in scope · new / resolved UNKNOWN (no baseline) · 1 to fire · 2 held");
  });
});

import { overviewModel, topBlockers } from "../tools/public/app/overview.mjs";
test.describe("redesign 4c-2 — Overview (pure)", () => {
  test("NOTHING LOADED: every box '–' (null), never 0", () => {
    const m = overviewModel({});
    expect(m.groups.flatMap(g => g.kpis).every(k => k.v === null)).toBe(true);
    expect(m.newEmpty).toMatch(/^No run loaded/);
    expect(m.cov.head).toBe("UNKNOWN — could not read");
  });
  test("LOADED, NO BASELINE: New / Resolved read UNKNOWN (not '–', not 0); the box order is the classic two groups", () => {
    const m = overviewModel({ t: { ready: true, baselineKnown: false, asOf: "x", newToday: [], carried: [], resolved: [], fireNow: [], held: [{ count: 2 }], notIndexed: 0 } });
    const ks = m.groups.flatMap(g => g.kpis);
    expect(ks.map(k => k.key)).toEqual(["scope", "newT", "resolved", "fire", "ru", "baReady", "baBlocked", "tf", "enr", "wh"]);
    expect([ks[1].v, ks[2].v, ks[3].v]).toEqual(["UNKNOWN", "UNKNOWN", 0]);
    expect(m.newEmpty).toMatch(/NEW is UNKNOWN, not zero/);
  });
  test("JOURNAL: the loaded dataset's entry; test failed (ran) = failed − JS off; enrichment escalation at the server's threshold", () => {
    const m = overviewModel({ ru: { ready: true, dataset: "B", real: 1, newCount: 0 },
      j: { enrichEscalateAt: 10, entries: [{ dataset: "A", n: { inScope: 1 } }, { dataset: "B", n: { inScope: 7, testFail: 9, tfJsDisabled: 2, liveEnrIssues: 3, enrFailed: 12 } }] } });
    const k = Object.fromEntries(m.groups.flatMap(g => g.kpis).map(x => [x.key, x]));
    expect([k.scope.v, k.tf.v, k.tf.sub]).toEqual([7, 7, "+2 JS off"]);
    expect(k.enr.alarm).toBe(true);
    expect(k.enr.sub).toBe("⚠ ESCALATE — 12 failed (≥ 10)");
  });
  test("TOP BLOCKERS: grouped by kind:step over NEW + CARRIED, biggest first", () => {
    const r = (s: string) => ({ signature: s });
    const t = topBlockers({ ready: true, newToday: [r("failed:A"), r("missing:B")], carried: [r("failed:A")] });
    expect(t.n).toBe(3);
    expect(t.rows.map(x => [x.chip, x.lbl, x.n])).toEqual([["failed", "A", 2], ["missing", "B", 1]]);
  });
});

import { movement, failuresModel, clarityModel, overnightModel, stateReadiness, statNotes, kStrip } from "../tools/public/app/details.mjs";
test.describe("redesign 4d — All details (pure)", () => {
  test("NOTHING LOADED: every panel says so in words, every number null — never 0", () => {
    expect(movement(undefined, undefined).rows).toEqual([]);
    expect(failuresModel(undefined).when).toMatch(/no index run yet/);
    expect(clarityModel(undefined).note).toMatch(/UNKNOWN, not "every merchant has a project"/);
    expect(overnightModel({ hasData: false, day: "2026-12-12" }).vals).toEqual([null, null, null, null]);   // classic printed 0 here
    expect(kStrip(undefined)).toBeNull();
    expect(statNotes({})).toEqual({ tf: null, ms: null, sc: null, jsRows: null });
  });
  test("MOVEMENT: a degraded pull is flagged; unknown-state departures are not counted as upgrades", () => {
    const m = movement({ hasData: true, fromDay: "d", shippedYesterday: 100, shippedToday: 100, newShipped: 1, leftShipped: 0, baUpgrade: 2, baUpgradeUnknownState: 3, shippedUnreadYesterday: 0, shippedUnreadToday: 20 }, undefined);
    expect(m.degraded).toBe(true);
    expect(m.rows.find(r => r.l === "Upgraded to BA")!.v).toBe("2 +3 unknown");
  });
  test("K STRIP: In scope subtracts merchant-side blocked once an index run is known (§2)", () => {
    const k = kStrip({ parsed: { stats: { inScope: 100, e2Failed: 10 } }, index: { stats: { e2ClientBlocked: 20, passed: 3, total: 4, baReady: { actionable: 5 } } } })!;
    expect(k.map(x => x.v)).toEqual([80, 5, "75%", "88%", 20]);
    expect(kStrip({ parsed: { stats: { inScope: 100 } }, index: null })!.map(x => x.v)).toEqual([100, null, null, "100%", null]);
  });
  test("OWNERS / STATE / NOTES: overlap explained; Shipped+Flighting summed; a zero safety-cleared count is asserted, not hidden", () => {
    const fx = failuresModel({ hasRun: true, queried: 5, mcpVerified: true, owners: [{ owner: "A", actionable: true, merchants: 2, failures: 3, action: "x" }], ownerOverlap: 1, ownerMerchantSum: 3, merchantsWithFailures: 2 });
    expect(fx.overlap).toMatch(/1 are counted under more than one owner/);
    const sum = (sr: any) => sr.byState.Shipped;
    expect(stateReadiness({ all: {}, byState: { Shipped: { total: 3, testPassed: 1, testFailed: 1, notRunEnrMissing: 1 } } }, "__sf__", sum)!.notRun).toBe(1);
    expect(statNotes({ safetyCleared: 0 }).sc).toBe("none stuck — every confirmed false positive reached Merchant Testing or Shipped");
  });
});

// 2026-12-16, ops: a bulk send never stops for one merchant (only a 429 does); the failures are listed for a person.
test("board: failed / UNKNOWN / throttled items of today's batches are one card in Needs your review", async () => {
  const { batchFailureCard } = await board();
  expect(batchFailureCard({ run: { rows: [{ adID: "a", key: "X", outcome: "sent", why: "" }] } })).toBeNull();
  const c = batchFailureCard({
    run: { rows: [{ adID: "a", key: "ProductIngestion", outcome: "failed", why: "HTTP 500 — boom", at: "2026-12-16T10:00:00Z" },
                  { adID: "b", key: "MetadataUpdate", outcome: "sent", why: "" },
                  { adID: "c", key: "MetadataUpdate", outcome: "unread", why: "error: TypeError" }] },
    moves: [{ target: "Waitlisted", rows: [{ adID: "d", outcome: "throttled", why: "HTTP 429" }] }] });
  expect(c.id.startsWith("note:")).toBe(true);
  expect(c.items.map((i: any) => i.adID)).toEqual(["a", "c", "d"]);
  expect(c.items[0].text).toMatch(/ProductIngestion — FAILED at .*HTTP 500 — boom/);
  expect(c.items[2].text).toMatch(/move to Waitlisted — THROTTLED at time not recorded/);
});

// 2026-12-19 (live): a move re-sent after a fix was listed twice, every move row read "time not recorded", and a
// failure stayed after a later send of the same merchant went through.
test("board: the Failed card lists each merchant + action ONCE at its newest result; moves carry their batch time", async () => {
  const { batchFailureCard } = await board();
  const c = batchFailureCard({ moves: [
    { target: "Store Unavailable", at: "2026-12-20T01:54:12Z", rows: [{ adID: "m1", outcome: "unread", why: "new" }, { adID: "m2", outcome: "sent", why: "" }] },
    { target: "Store Unavailable", at: "2026-12-20T01:13:54Z", rows: [{ adID: "m1", outcome: "unread", why: "old" }, { adID: "m2", outcome: "unread", why: "old" }] }] });
  expect(c.items.map((i: any) => i.adID)).toEqual(["m1"]);
  expect(c.items[0].text).toMatch(/UNREAD at .*: new/);
  expect(c.items[0].text).not.toMatch(/time not recorded/);
  // A later successful send clears the card.
  expect(batchFailureCard({ moves: [
    { target: "Store Unavailable", at: "2026-12-20T02:00:00Z", rows: [{ adID: "m1", outcome: "sent", why: "" }] },
    { target: "Store Unavailable", at: "2026-12-20T01:13:54Z", rows: [{ adID: "m1", outcome: "unread", why: "old" }] }] })).toBeNull();
});

// 2026-12-16: Client Config not enabled reaches Today as a person's card (the hub cannot send that retrigger).
test("board: Client Config not enabled is a Needs-a-person card listing each merchant", async () => {
  const { boardFrom } = await board();
  const b = boardFrom({ loaded: true, indexed: true, walk: [], clientConfig: [{ adID: "cc1", platform: "Shopify", state: "Shipped", band: "P1" }] });
  const c = b.person.find((x: any) => x.id === "clientconfig");
  expect(c.count).toBe(1);
  expect(c.items[0]).toEqual({ adID: "cc1", text: "P1 · Shipped · Shopify" });
  expect(b.review.find((x: any) => x.id === "clientconfig")).toBeUndefined();
});

// 2026-12-17, ops: "close the window only when the send actually succeeded or failed — never in the middle".
// sendProgress() is what the sheet reads after the hold: queued → sending → re-read → FINAL, and only then closable.
test("PROGRESS: the sheet follows its send to the final answer; a lost or refused send is final, never stuck", async () => {
  const { sendProgress } = await board();
  const at = new Date(Date.now() - 1000).toISOString();
  const walk = { kind: "walk", jobId: "job-1", at };
  expect(sendProgress(walk, { queue: [{ id: "job-0" }, { id: "job-1" }] }).headline).toMatch(/Queued \(#2\)/);
  expect(sendProgress(walk, { queue: [] }).final).toBe(false);                                   // starting
  const row = (o: object) => ({ adID: "a", outcome: "sent", why: "ok", ...o });
  const running = { jobId: "job-1", running: true, verifying: false, verifyAt: "", total: 3, rows: [row({})] };
  expect(sendProgress(walk, { run: running })).toMatchObject({ final: false });
  expect(sendProgress(walk, { run: running }).headline).toMatch(/1 of 3/);
  const waiting = { ...running, running: false, verifyAt: new Date(Date.now() + 60000).toISOString() };
  expect(sendProgress(walk, { run: waiting }).final).toBe(false);                                 // re-read still due
  const done = { ...waiting, verifyAt: "", rows: [row({ verify: { verdict: "cleared", why: "gone from the table" } })] };
  const p = sendProgress(walk, { run: { jobId: "other" }, runs: [done] });                        // found among earlier runs
  expect(p.final).toBe(true);
  expect(p.rows[0].text).toMatch(/^CLEARED/);
  expect(sendProgress({ ...walk, error: "403 review expired" }, null)).toMatchObject({ final: true, tone: "bad" });
  expect(sendProgress({ ...walk, at: new Date(Date.now() - 60000).toISOString() }, { queue: [] }).headline).toMatch(/UNKNOWN/);
  const mv = { kind: "move", jobId: "job-2", at };
  const batch = { jobId: "job-2", running: false, verifying: false, verifyAt: new Date().toISOString(), rows: [{ adID: "b", outcome: "sent", why: "" }], note: "" };
  expect(sendProgress(mv, { moves: [batch] }).final).toBe(false);
  expect(sendProgress(mv, { moves: [{ ...batch, rows: [{ adID: "b", outcome: "sent", verify: { verdict: "moved", state: "Processing" } }] }] }).final).toBe(true);
  expect(sendProgress({ kind: "chain", at }, {}).final).toBe(true);                               // runs for hours — its lane card follows it
});

test("QUEUED: a queued send names what it waits for — the send, its re-check time, a move — and how many are ahead", async () => {
  const { queuedWaitLine, sendProgress: sp2 } = await board();
  const at = new Date(2026, 11, 19, 9, 41).toISOString();
  expect(queuedWaitLine({ run: { running: true } }, 0)).toBe("Queued (#1) — waiting for the send in progress; it starts by itself");
  expect(queuedWaitLine({ run: { running: false, verifying: true, verifyAt: at } }, 1)).toBe("Queued (#2) — waiting for the re-check of the last send at 09:41 and 1 queued send ahead; it starts by itself");
  expect(queuedWaitLine({ moves: [{ running: false, verifying: true, verifyAt: at, target: "Processing" }] }, 0)).toBe("Queued (#1) — waiting for the move to Processing (re-check at 09:41); it starts by itself");
  expect(queuedWaitLine({}, 2)).toBe("Queued (#3) — waiting for the current send and 2 queued sends ahead; it starts by itself");
  expect(sp2({ kind: "walk", jobId: "j2", at }, { queue: [{ id: "j1" }, { id: "j2" }], run: { running: true } }).headline).toMatch(/^Queued \(#2\) — waiting for the send in progress/);
});

// 2026-12-29 (ops: "is there way cancel the queued? there is no option to cancel the queue").
test("cancel: a running send offers 'Cancel the rest'; queued sends are a card with 'Cancel all queued'", async () => {
  const b = await import(pathToFileURL(path.join(APP, "board.mjs")).href);
  const cards = b.sendingCards({ run: { id: "r9", running: true, rows: [{ adID: "a", outcome: "sent", why: "ok" }] },
    queue: [{ id: "q1", kind: "walk", label: "walk send of 50", n: 50, queuedAt: "2026-12-29T23:00:00Z" }] });
  expect(cards.find((c: any) => c.id === "run:r9")?.stop).toMatchObject({ what: "cancel_sends" });
  const q = cards.find((c: any) => c.id === "queue");
  expect(q?.stop).toMatchObject({ what: "cancel_sends", label: "Cancel all queued" });
  expect(q?.items[0].text).toMatch(/walk send of 50 — 50 merchants/);
  expect(b.sendingCards({ run: { id: "r8", running: false, rows: [] } }).length).toBe(0);
});
