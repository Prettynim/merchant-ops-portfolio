/**
 * tools/modules/test-runner.ts  (ns = "tr")
 *
 * Test Runner module for the Merchant Issue Detection Tool Hub.
 *
 * Spawns Playwright tests (shopping-agent.spec.ts or sanity.spec.ts) with optional TC/S
 * grep filtering, project, and headed mode, and reports WHY each failure happened.
 *
 * ── What this tab answers (2026-08-20) ──────────────────────────────────────────────
 * "This merchant is Shipped and its last test FAILED — why?" Paste the adIDs, run, and
 * every red row carries a classified cause, a screenshot, and an account of what was on
 * screen, all exportable. See `tr-diagnose.ts` for the classifier.
 *
 * ── Three fixes that came with it ───────────────────────────────────────────────────
 *  1. **Site selection was ignored.** `/tr/run` never sent the ticked sites, and the specs
 *     `import`ed `test-data/sites.json` statically — so every run executed the WHOLE list
 *     no matter what was selected. The selection is now written to `test-data/.run-sites.json`
 *     and the run points `SITES_FILE` at it; the specs read the list at require-time.
 *  2. **adIDs are first-class input.** `POST /tr/resolve` turns pasted adIDs into runnable
 *     sites, and carries the portal's Status / Experience / IsJSEnabled / TestsPassed along
 *     so the table says "Shipped · JS false" next to the failure.
 *  3. **Results are kept.** Every TC outcome lands in `rows` and `GET /tr/export` writes the
 *     workbook — previously the run's output existed only as scrollback.
 *
 * Uses gui-reporter.js as the Playwright reporter:
 *   - Structured PW_EVENT:{json} lines → parsed and broadcast as testEvent (now with `diag`)
 *   - All other stdout lines          → broadcast as log lines
 *
 * Routes:
 *   GET  /tr/sites    · POST /tr/sites     — the persisted site list (test-data/sites.json)
 *   POST /tr/resolve  — { ids[], usePortal? }  adIDs/domains → runnable sites (+ portal state)
 *   POST /tr/run      — { tcs[], project, headed, suite, sites?[], workers? }
 *                       The SPEC follows the TCs (S* → sanity, TC* → shopping, both when
 *                       mixed); `suite` only decides when no TC is ticked.
 *   POST /tr/stop     · GET /tr/status
 *   GET  /tr/export   — xlsx: Summary · Merchant Verdict · Failures · Test Results
 *                       (the last finished run is persisted, so a hub restart keeps it)
 *   GET  /tr/shot     — a failure screenshot (basename-only, path-guarded)
 *   GET  /tr/report[/*] — the Playwright HTML report
 *
 * Where it sits: hub module behind 🧰 Testing Tools (🧪 Test Runner) — OPERATING-RULES.md §7h.
 * hub-server.ts creates it with createTrModule(broadcast, <path to test-data/sites.json>);
 * events go out on SSE namespace "tr" (testEvent · resolveRow · resolveDone · line · done —
 * handleTrEvent in hub.html). It spawns `npx playwright test` as a child process; the child's
 * reporter is tools/gui-reporter.js (comma-joined with others in ONE --reporter flag, §6).
 * Portal lookups go through portal.ts (the signed-in CDP debug Chrome).
 *
 * Files: test-data/sites.json (saved list) · test-data/.run-sites.json (this run's subset,
 * gitignored) · tools/data/tr-runs/<startedAt>.json (last 30 runs) · tools/data/tr-shots/<date>/.
 *
 * UNKNOWN handling (§0 / §7h): a blank portal flag is "not looked up", never false; a site
 * with no URL is a `skip` row with its reason, never dropped; a merchant we did not run is
 * NOT RUN and agrees/disagrees with nothing; a fail-then-pass is FLAKY, not PASS.
 *
 * Reading order: specsFor / portalAgreement / runChange (pure, pinned by tests) → TrRow →
 * createTrModule: persistence → resolve() → run() → handle() → export → handleRoute.
 */

import * as http from "http";
import * as fs   from "fs";
import * as cp   from "child_process";
import * as path from "path";
import * as XLSX from "xlsx";
import { BroadcastFn, readBody, jsonRes, stripAnsi, serveFile, writeXlsx, LOCAL_DATA_DIR } from "./shared";
import { connectPortal, portalAuthenticated, searchBrands, storefrontUrl } from "./portal";

// ── Types ─────────────────────────────────────────────────────────────────────

/**
 * One runnable merchant as stored in sites.json / .run-sites.json. Only name + url are
 * needed to run; the rest are portal columns copied onto every result row ("" = not read).
 */
export interface TrSite {
  name: string;
  url:  string;
  /** Present when the list came from pasted adIDs. */
  adID?:       string;
  brand?:      string;
  status?:     string;   // portal lifecycle Status — Shipped / Flighting / …
  experience?: string;
  platform?:   string;
  jsEnabled?:  string;   // IsJSEnabled — "false" means the widget can never render
  testsPassed?: string;
  /** How the URL was found: portal URL · adID (myshopify) · de-slugged · unresolved. */
  resolveVia?: string;
  /** Why it could not be resolved, when it could not. */
  note?:       string;
}

/** Body of POST /tr/run. `tcs` are ids like "TC2" or "S3"; `project` a Playwright project name. */
export interface TrRunOpts {
  tcs:     string[];
  project: string;
  headed:  boolean;
  suite:   string;
  /** Site NAMES to run. Empty/absent = the whole saved list (the old behaviour). */
  sites?:  string[];
  /** Merchants run in parallel (1–8, default 4). Each merchant's TCs stay serial. */
  workers?: number;
}

/**
 * Which spec(s) a TC selection needs. The TC ids ARE the suite: S1–S6 only exist in
 * sanity.spec.ts and TC1–TC6 only in shopping-agent.spec.ts, so ticking "Sanity" TCs while
 * the Suite toggle said Shopping grepped `S1:` against the wrong file — "No tests found",
 * exit 1, nothing run. `suite` is only the fallback when no TC is ticked.
 */
export function specsFor(tcs: string[], suite: string): string[] {
  const sanity   = tcs.some(t => /^S\d+$/i.test(t));
  const shopping = tcs.some(t => /^TC\d+$/i.test(t));
  // Nothing ticked ⇒ the Suite toggle decides; otherwise one or both specs, shopping first.
  if (!sanity && !shopping) return [suite === "sanity" ? "tests/sanity.spec.ts" : "tests/shopping-agent.spec.ts"];
  return [...(shopping ? ["tests/shopping-agent.spec.ts"] : []), ...(sanity ? ["tests/sanity.spec.ts"] : [])];
}

/**
 * Our run vs the portal's own test verdict (`TestsPassed`). The Bug Fixing hand-off sends
 * merchants here as an INDEPENDENT second check, so the answer that matters is whether the
 * two agree. Blank TestsPassed is UNKNOWN, never "false"; a merchant we did not get to run
 * (NOT RUN) agrees or disagrees with nothing.
 */
export function portalAgreement(testsPassed: string, overall: string): string {
  const tp = testsPassed.trim().toLowerCase();
  if (overall === "NOT RUN") return "— not run by us";
  if (tp !== "true" && tp !== "false") return "UNKNOWN — portal verdict not read";
  const portalPass = tp === "true", ourPass = overall === "PASSED";
  if (portalPass === ourPass) return `AGREE — both ${ourPass ? "pass" : "fail"}`;
  return ourPass ? "DISAGREE — portal FAIL, we PASS (re-run the portal test)" : "DISAGREE — portal PASS, we FAIL";
}

/** This merchant's overall verdict against the previous persisted run of the same adID. */
export function runChange(prev: string | undefined, cur: string): string {
  if (!prev) return "NEW — not in the last run";
  if (prev === cur) return `SAME — ${cur}`;
  if (cur === "PASSED" && prev === "FAILED") return "FIXED — failed last run";
  if (cur === "FAILED" && prev === "PASSED") return "REGRESSED — passed last run";
  return `${prev} → ${cur}`;
}

/** One TC outcome for one merchant. */
interface TrRow {
  site: string;  adID: string;  brand: string;  url: string;
  status: string; experience: string; platform: string; jsEnabled: string; testsPassed: string;
  tc: string;
  result: "pass" | "fail" | "skip";
  duration: string;
  error: string;
  // ── from the diagnosis (blank on a pass) ──
  category: string; label: string; owner: string; actionable: string;
  explanation: string; onScreen: string; siteVerdict: string; siteReason: string;
  step: string; shot: string; finalUrl: string; probe: string;
  /** Failed on an earlier attempt, passed on a retry. */
  flaky: boolean;
  /** Attempts seen (1 = no retry). */
  attempts: number;
  /** `metric` annotations, "chatOpenMs=1840 · responseMs=5200". */
  metrics: string;
  secondOpinion: string;
  agentNet: string;
}

/** A finished run, persisted so the export survives a hub restart and the next run can diff. */
interface TrSavedRun {
  startedAt: string;
  label:     string;
  rows:      TrRow[];
  sites:     TrSite[];
}

// ── Factory ───────────────────────────────────────────────────────────────────

export function createTrModule(broadcast: BroadcastFn, sitesJson: string) {
  // Repo root; this run's site subset; screenshot folder (per UTC date); persisted runs.
  const ROOT      = path.join(__dirname, "..", "..");
  const RUN_SITES = path.join(ROOT, "test-data", ".run-sites.json");
  const shotDir   = () => path.join(LOCAL_DATA_DIR, "tr-shots", new Date().toISOString().slice(0, 10));
  const RUNS_DIR  = path.join(LOCAL_DATA_DIR, "tr-runs");

  // The running Playwright child (null = idle — also the "already running" latch).
  let proc: cp.ChildProcess | null = null;
  let resolving = false;

  /** Results of the current/last run, keyed `site|tc`. */
  const rows = new Map<string, TrRow>();
  /** Merchant metadata for the sites in the current run, keyed by site name. */
  let running: TrSite[] = [];
  let runStartedAt = "";
  let runLabel     = "";
  let stopRequested = false;
  /** The run before this one (persisted) — what "FIXED / REGRESSED" is measured against. */
  let previousRun: TrSavedRun | null = null;

  /** Persisted run files, oldest first (names are ISO timestamps, so they sort by time). */
  function savedRuns(): string[] {
    try { return fs.readdirSync(RUNS_DIR).filter(f => f.endsWith(".json")).sort(); }
    catch { return []; }
  }
  /** Parse one persisted run; null when unreadable (treated as "no previous run"). */
  function loadRun(file: string): TrSavedRun | null {
    try { return JSON.parse(fs.readFileSync(path.join(RUNS_DIR, file), "utf8")) as TrSavedRun; }
    catch { return null; }
  }
  /** Persist the finished run and prune to the newest 30. A failure only logs a warning. */
  function saveRun(): void {
    try {
      fs.mkdirSync(RUNS_DIR, { recursive: true });
      const file = `${runStartedAt.replace(/[:.]/g, "-")}.json`;
      fs.writeFileSync(path.join(RUNS_DIR, file), JSON.stringify({ startedAt: runStartedAt, label: runLabel, rows: [...rows.values()], sites: running } as TrSavedRun));
      for (const old of savedRuns().slice(0, -30)) fs.unlinkSync(path.join(RUNS_DIR, old));   // keep 30
    } catch (e) { log(`[Runner] ⚠ could not persist the run: ${String(e).slice(0, 120)}`, "warn"); }
  }
  // Restore the last finished run, so a hub restart does not empty the export.
  {
    const files = savedRuns();
    const last  = files.length ? loadRun(files[files.length - 1]) : null;
    if (last) {
      for (const r of last.rows) rows.set(`${r.site}|${r.tc}`, r);
      running = last.sites ?? []; runStartedAt = last.startedAt; runLabel = last.label;
      previousRun = files.length > 1 ? loadRun(files[files.length - 2]) : null;
    }
  }

  const log = (line: string, type = "stdout") => broadcast("tr", { line, type });

  // ── Site list CRUD ─────────────────────────────────────────────────────────

  /** The saved list; [] when the file is missing/unparseable (sites.json is empty by default). */
  function readSites(): TrSite[] {
    try { return JSON.parse(fs.readFileSync(sitesJson, "utf8")) as TrSite[]; }
    catch { return []; }
  }

  /** Overwrite the saved list (POST /tr/sites). */
  function writeSites(sites: TrSite[]): void {
    fs.writeFileSync(sitesJson, JSON.stringify(sites, null, 2));
  }

  // ── adID → runnable site ───────────────────────────────────────────────────

  /**
   * Turn pasted adIDs (or domains, or full URLs) into runnable sites.
   *
   * The portal lookup is what makes a failure readable: it carries the lifecycle Status
   * (so "this merchant is Shipped" is a fact on the row, not an assumption), IsJSEnabled
   * (a `false` there explains every red TC on its own), and TestsPassed.
   *
   * It is OPTIONAL and degrades honestly. With no debug Chrome the sites still resolve by
   * DNS de-slug and run — the portal columns simply stay blank, and blank means "not
   * looked up", never "false".
   */
  async function resolve(ids: string[], usePortal: boolean): Promise<TrSite[]> {
    const clean = [...new Set(ids.map(s => String(s).trim()).filter(Boolean))];
    const out: TrSite[] = [];
    let items = new Map<string, any>();   // eslint-disable-line @typescript-eslint/no-explicit-any

    if (usePortal && clean.length) {
      broadcast("tr", { resolveLog: `Attaching to the debug Chrome to read ${clean.length} merchant(s) from MerchantPortal…` });
      const { page, fatal } = await connectPortal();
      if (fatal) {
        broadcast("tr", { resolveLog: `⚠ ${fatal}`, type: "warn" });
        broadcast("tr", { resolveLog: "Continuing WITHOUT the portal — URLs resolve by DNS, and the Status / JS columns stay blank (not looked up).", type: "warn" });
      } else if (!(await portalAuthenticated(page))) {
        broadcast("tr", { resolveLog: "⚠ MerchantPortal session not authenticated — sign in in the Chrome window. Continuing without the portal columns.", type: "warn" });
      } else {
        // Strip protocol/path so a pasted URL still matches an adID-shaped search term.
        const terms = clean.map(s => s.replace(/^https?:\/\//i, "").replace(/[/?#].*$/, ""));
        items = await searchBrands(page, terms);
        broadcast("tr", { resolveLog: `MerchantPortal matched ${items.size} of ${clean.length} input(s).` });
      }
    }

    // One output per input, in input order. adID = the portal's AdID when matched, else the
    // input itself. storefrontUrl() picks: portal URL → myshopify adID → de-slugged host →
    // "" (unresolved), and says which in `via`.
    for (const input of clean) {
      const term = input.replace(/^https?:\/\//i, "").replace(/[/?#].*$/, "");
      const it   = items.get(term.toLowerCase());
      const adID = String(it?.AdID ?? it?.adID ?? term);
      const { url, via } = await storefrontUrl(adID, it?.URL ?? (/^https?:\/\//i.test(input) ? input : ""));

      out.push({
        name: adID,
        url,
        adID,
        brand:       String(it?.Brand ?? ""),
        status:      String(it?.Status ?? ""),
        experience:  String(it?.Experience ?? ""),
        platform:    String(it?.Platform ?? ""),
        jsEnabled:   it?.IsJSEnabled === undefined || it?.IsJSEnabled === null ? "" : String(it.IsJSEnabled),
        testsPassed: it?.TestsPassed === undefined || it?.TestsPassed === null ? "" : String(it.TestsPassed),
        resolveVia:  it ? via : `${via} (not in MerchantPortal${usePortal ? "" : " — portal lookup off"})`,
        note: url ? "" : "No storefront hostname resolved — the adID is not a hostname and no de-slugged candidate answers DNS. This merchant cannot be run.",
      });
      broadcast("tr", {
        resolveRow: out[out.length - 1],
        index: out.length, total: clean.length,
      });
    }
    return out;
  }

  // ── Test execution ─────────────────────────────────────────────────────────

  /**
   * Start a Playwright run for the selected sites (all saved sites when none selected).
   * Sites without a URL become `skip` rows up front. The child is pointed at
   * .run-sites.json via SITES_FILE so the saved list is never rewritten for a run.
   */
  function run(opts: TrRunOpts): void {
    if (proc) {
      log("[Runner] Already running — stop it first.", "warn");
      return;
    }

    const all      = readSites();
    const wanted   = new Set((opts.sites ?? []).map(s => s.toLowerCase()));
    const selected = wanted.size ? all.filter(s => wanted.has(s.name.toLowerCase())) : all;
    const runnable = selected.filter(s => s.url);
    const skipped  = selected.filter(s => !s.url);

    if (!runnable.length) {
      log("[Runner] Nothing to run — no selected site has a resolved URL.", "fail");
      broadcast("tr", { done: true, success: false });
      return;
    }
    // The run being replaced becomes the baseline for FIXED / REGRESSED.
    if (rows.size) previousRun = { startedAt: runStartedAt, label: runLabel, rows: [...rows.values()], sites: running };
    rows.clear();
    stopRequested = false;
    // A site with no URL is reported, never silently dropped: an adID we could not resolve
    // is a result about that merchant, not an absence.
    for (const s of skipped) {
      log(`[Runner] ⚠ ${s.name} skipped — ${s.note || "no URL resolved"}`, "warn");
      rows.set(`${s.name}|—`, blankRow(s, "—", "skip", s.note || "No URL resolved"));
    }

    // Scope the run WITHOUT rewriting the saved list.
    fs.writeFileSync(RUN_SITES, JSON.stringify(runnable, null, 2));

    // `running` is every SELECTED merchant, including the ones with no URL — the Summary
    // has to be able to say how many were carved out, not silently count only the runnable.
    running      = selected;
    runStartedAt = new Date().toISOString();
    runLabel     = `${specsFor(opts.tcs, opts.suite).map(f => path.basename(f, ".spec.ts")).join("+")} · ${opts.tcs.join(",") || "all TCs"} · ${opts.project} · ${Math.min(8, Math.max(1, Math.round(Number(opts.workers) || 4)))} worker(s)`;

    // Grep pattern: each ticked TC id + ":" (test titles are "TC1: …" / "S1: …"), so TC1
    // does not also match TC10. Workers clamped to 1–8, default 4.
    const specs  = specsFor(opts.tcs, opts.suite);
    const tcPat  = opts.tcs.map(tc => `${tc}:`).join("|");
    const workers = Math.min(8, Math.max(1, Math.round(Number(opts.workers) || 4)));
    // ⚠ ONE --reporter, comma-joined. Repeating the flag does NOT stack reporters —
    // Playwright's CLI keeps the LAST occurrence, so the previous three-flag form silently
    // ran the json reporter alone: gui-reporter.js never executed, no PW_EVENT was ever
    // emitted, and the Test Cards panel was fed only by the ✔/✖ line-regex fallback.
    const args   = [
      "playwright", "test", ...specs,
      "--reporter=./tools/gui-reporter.js,html,json",
      `--workers=${workers}`,
    ];
    if (opts.project) args.push(`--project=${opts.project}`);
    if (opts.headed)  args.push("--headed");
    if (tcPat)        args.push(`--grep="${tcPat}"`);

    log(`[Runner] ${runnable.length} merchant(s) · ${runLabel}`, "tool");
    log(`[Runner] npx ${args.join(" ")}`, "tool");
    broadcast("tr", { started: true, total: runnable.length });

    // Child env: SITES_FILE scopes the specs to this run's sites; TR_SHOT_DIR is where
    // tests/helpers.ts writes failure screenshots; report outputs are pinned to reports/.
    proc = cp.spawn("npx", args, {
      cwd:         ROOT,
      shell:       true,
      windowsHide: true,
      env: {
        ...process.env,
        SITES_FILE:                  RUN_SITES,
        TR_SHOT_DIR:                 shotDir(),
        PLAYWRIGHT_HTML_REPORT:      path.join(ROOT, "reports", "html"),
        PLAYWRIGHT_JSON_OUTPUT_NAME: path.join(ROOT, "reports", "report.json"),
        NO_OPEN_REPORT:              "1",
        PLAYWRIGHT_HTML_OPEN:        "never",
      },
    });

    let lastSite = "";
    let lastTc   = "";
    /** Incomplete tail of the last chunk. A PW_EVENT carrying a full diagnosis runs to a
     *  few KB and WILL straddle a pipe-chunk boundary; splitting each chunk on its own would
     *  hand JSON.parse half an object and the event would vanish into the catch. */
    let tail = "";

    /** Re-assemble whole lines across pipe chunks; `flush` emits the final partial line. */
    const feed = (chunk: string, flush = false): void => {
      tail += chunk;
      const parts = tail.split(/\r?\n/);
      tail = flush ? "" : (parts.pop() ?? "");
      for (const raw of parts) handleLine(raw);
    };

    /**
     * One output line: a PW_EVENT is recorded + broadcast as a testEvent; otherwise the
     * line is matched against the human-readable ✔/✖/▶ step formats (fallback for
     * reporters that do not emit PW_EVENT) and always broadcast as a log line.
     */
    const handleLine = (raw: string): void => {
        const line = stripAnsi(raw).trim();
        if (!line) return;

        // Structured event from gui-reporter.js
        if (line.startsWith("PW_EVENT:")) {
          let ev: any = null;   // eslint-disable-line @typescript-eslint/no-explicit-any
          try { ev = JSON.parse(line.slice(9)); }
          catch (e) { log(`[Runner] ⚠ unreadable reporter event (${String(e).slice(0, 80)})`, "warn"); return; }
          if (ev.site) { lastSite = ev.site; lastTc = ev.tc; }
          // Recording must never take the broadcast down with it — a bug here would blank
          // the whole live view, which is exactly what a swallowed throw used to do.
          try { record(ev); } catch (e) { log(`[Runner] ⚠ could not record ${ev.site ?? ""} ${ev.tc ?? ""}: ${String(e).slice(0, 120)}`, "warn"); }
          broadcast("tr", { testEvent: ev });
          return;
        }

        // Step lines emitted by non-PW_EVENT reporters (human-readable fallback)
        if (lastSite) {
          const stepPass  = line.match(/^✔\s+(.+?)\s{2,}\(?([\d.]+s)\)?/);
          const stepFail  = line.match(/^✖\s+(.+?)\s{2,}\(?([\d.]+s)\)?(?::\s*(.+))?/);
          const stepStart = line.match(/^▶\s+(.+)/);
          if (stepPass) {
            broadcast("tr", { testEvent: { kind: "step-pass", site: lastSite, tc: lastTc, step: stepPass[1].trim(), duration: stepPass[2] } });
          } else if (stepFail) {
            broadcast("tr", { testEvent: { kind: "step-fail", site: lastSite, tc: lastTc, step: stepFail[1].trim(), duration: stepFail[2], error: stepFail[3] ?? "" } });
          } else if (stepStart) {
            broadcast("tr", { testEvent: { kind: "step-start", site: lastSite, tc: lastTc, step: stepStart[1].trim() } });
          }
        }

        broadcast("tr", { line, type: "stdout" });
    };

    const onData = (data: Buffer): void => feed(data.toString());
    proc.stdout?.on("data", onData);
    proc.stderr?.on("data", onData);

    // Child exited (finished, failed or killed by Stop): persist, roll up causes, report done.
    // Note: selected merchants that never produced an event (e.g. Stop before they ran) get
    // no row at all, so they are absent from the Merchant Verdict sheet rather than NOT RUN.
    proc.on("close", (code) => {
      feed("", true);            // flush a final line that never got its newline
      proc = null;
      saveRun();
      const ok    = code === 0 && !stopRequested;
      // A diagnosed SKIP counts here too: when the availability gate fires, the skip IS the
      // reason the merchant did not pass, and rolling up only `fail` would report "no
      // causes" for a run where every merchant was gated.
      const fails = [...rows.values()].filter(r => r.result !== "pass" && (r.label || r.result === "fail"));
      // The point of the run: not "N failed" but WHICH gate held, and how many merchants
      // each one holds. Same blast-radius ordering as the MCP blocking-gate table.
      if (fails.length) {
        const byCat = new Map<string, number>();
        for (const r of fails) byCat.set(r.label || r.category || "Unclassified", (byCat.get(r.label || r.category || "Unclassified") ?? 0) + 1);
        log(`[Runner] Why ${fails.length} merchant-test(s) did not pass:`, "fail");
        for (const [label, n] of [...byCat.entries()].sort((a, b) => b[1] - a[1])) {
          log(`[Runner]   · ${label} — ${n}`, "fail");
        }
        log("[Runner] ⚠ The owner column is a heuristic over failure text + page state — confirm before escalating.", "warn");
      }
      broadcast("tr", {
        done:    true,
        success: ok,
        code,
        rows:    rows.size,
        line:    stopRequested ? "[Runner] ■ Stopped by user — results so far are kept and exportable."
               : ok ? "[Runner] ✔ All tests passed" : `[Runner] ✖ Tests finished with failures (exit ${code})`,
        type:    ok ? "pass" : "fail",
      });
    });

    // Spawn failure (npx missing, bad cwd): free the latch and end the run.
    proc.on("error", (e) => {
      proc = null;
      broadcast("tr", { done: true, success: false, line: `[Runner] Error: ${e.message}`, type: "fail" });
    });
  }

  /** A TrRow pre-filled with the site's portal columns and empty diagnosis fields. */
  const blankRow = (s: TrSite, tc: string, result: TrRow["result"], error = ""): TrRow => ({
    site: s.name, adID: s.adID ?? s.name, brand: s.brand ?? "", url: s.url,
    status: s.status ?? "", experience: s.experience ?? "", platform: s.platform ?? "",
    jsEnabled: s.jsEnabled ?? "", testsPassed: s.testsPassed ?? "",
    tc, result, duration: "", error,
    category: "", label: "", owner: "", actionable: "", explanation: "", onScreen: "",
    siteVerdict: "", siteReason: "", step: "", shot: "", finalUrl: "", probe: "",
    flaky: false, attempts: 1, metrics: "", secondOpinion: "", agentNet: "",
  });

  /** Fold one reporter event into the exportable row set. */
  /* eslint-disable @typescript-eslint/no-explicit-any */
  function record(ev: any): void {
    if (!ev || !ev.site || !ev.tc) return;
    if (!["pass", "fail", "skip"].includes(ev.kind)) return;
    // Skipped behind a failing sibling in a serial group that is about to re-run whole —
    // not a result; the retry's event is. (A retry-pending FAIL is kept: it is what marks
    // the later pass FLAKY.)
    if (ev.kind === "skip" && ev.willRetry) return;

    const site = running.find(s => s.name === ev.site) ?? { name: ev.site, url: "" } as TrSite;
    const row  = blankRow(site, ev.tc, ev.kind === "pass" ? "pass" : ev.kind === "skip" ? "skip" : "fail");
    row.duration = ev.duration ?? "";
    row.error    = ev.error ?? ev.reason ?? "";
    // Retries: the LAST attempt is the result; an earlier failure that a retry passed is
    // FLAKY — kept visible, because "passed on the second try" is not the same as passed.
    const prev = rows.get(`${ev.site}|${ev.tc}`);
    row.attempts = Number(ev.retry ?? 0) + 1;
    row.flaky    = row.result === "pass" && !!prev && (prev.result === "fail" || prev.flaky);
    if (row.flaky && prev && !row.error) row.error = `passed on retry — attempt 1: ${prev.label || prev.error}`.slice(0, 300);
    row.metrics  = Object.entries(ev.metrics ?? {}).map(([k, v]) => `${k}=${v}`).join(" · ");

    const d = ev.diag;
    if (d) {
      row.category    = d.category    ?? "";
      row.label       = d.label       ?? "";
      row.owner       = d.owner       ?? "";
      row.actionable  = d.actionable  ?? "";
      row.explanation = d.explanation ?? "";
      row.onScreen    = d.onScreen    ?? "";
      row.siteVerdict = d.siteVerdict ?? "";
      row.siteReason  = d.siteReason  ?? "";
      row.step        = d.step        ?? "";
      row.finalUrl    = d.finalUrl    ?? "";
      row.shot        = d.shot ? path.basename(d.shot) : "";
      row.probe       = d.probe ? JSON.stringify(d.probe) : "";
      row.secondOpinion = d.secondOpinion ?? "";
      row.agentNet      = d.agentNet ?? "";
      if (!row.error) row.error = d.error ?? "";
    }
    rows.set(`${ev.site}|${ev.tc}`, row);
  }

  /**
   * Stop the run. `shell: true` means `proc` is the SHELL — on Windows a SIGTERM to it left
   * npx, Playwright and every Chromium running as orphans. `taskkill /T` takes the tree.
   * The `close` handler still fires and reports `done` once, with the partial results kept.
   */
  function stop(): boolean {
    if (!proc) return false;
    stopRequested = true;
    log("[Runner] Stopping…", "warn");
    if (process.platform === "win32" && proc.pid) {
      cp.exec(`taskkill /pid ${proc.pid} /T /F`, () => { /* close handler reports */ });
    } else {
      proc.kill("SIGTERM");
    }
    return true;
  }

  // ── Export ─────────────────────────────────────────────────────────────────

  /**
   * One row per merchant: the verdict the tab exists to produce.
   *
   * The blocking TC is the EARLIEST failure, not the loudest — TC1 failing makes TC2..TC6
   * fail as cascades, so the first red TC is what actually unblocks the merchant. Same
   * cascade rule as `primaryFailedStep()` on the MCP export.
   */
  // overallBySite: per-site overall over a row list — any fail ⇒ FAILED; no pass and no
  // fail (all skips) ⇒ NOT RUN; else PASSED. Used on the PREVIOUS run for runChange();
  // merchantVerdicts() applies the identical rule to the current run.
  function overallBySite(rs: TrRow[]): Map<string, string> {
    const by = new Map<string, TrRow[]>();
    for (const r of rs) by.set(r.site, [...(by.get(r.site) ?? []), r]);
    return new Map([...by].map(([k, v]) => {
      const p = v.filter(r => r.result === "pass").length, f = v.filter(r => r.result === "fail").length;
      return [k, f ? "FAILED" : v.length > p && !p ? "NOT RUN" : "PASSED"];
    }));
  }

  /**
   * Rows for the Merchant Verdict sheet (column order = mHead in buildExcel). The blocking
   * TC is the lowest-numbered failing TC, else the first gated (diagnosed) skip.
   */
  function merchantVerdicts(): (string | number)[][] {
    const bySite = new Map<string, TrRow[]>();
    for (const r of rows.values()) {
      if (!bySite.has(r.site)) bySite.set(r.site, []);
      bySite.get(r.site)!.push(r);
    }
    const order = (tc: string) => {
      const m = tc.match(/(\d+)/);
      return m ? Number(m[1]) : 99;
    };
    const prevOverall = overallBySite(previousRun?.rows ?? []);
    const out: (string | number)[][] = [];
    for (const [site, rs] of bySite) {
      rs.sort((a, b) => order(a.tc) - order(b.tc));
      const pass    = rs.filter(r => r.result === "pass").length;
      const fail    = rs.filter(r => r.result === "fail");
      const skip    = rs.filter(r => r.result === "skip");
      const primary = fail[0] ?? skip.find(r => r.label) ?? null;
      const s       = rs[0];
      const overall = fail.length ? "FAILED" : skip.length && !pass ? "NOT RUN" : "PASSED";
      const flaky   = rs.filter(r => r.flaky).map(r => r.tc);
      out.push([
        s.adID, s.brand, s.status, s.experience, s.platform, s.jsEnabled, s.testsPassed,
        overall,
        portalAgreement(s.testsPassed, overall),
        runChange(prevOverall.get(site), overall),
        flaky.length ? `FLAKY — ${flaky.join(",")} passed on retry` : "",
        pass, fail.length, skip.length,
        primary?.tc ?? "",
        primary?.label ?? (fail.length ? "Unclassified — needs triage" : ""),
        primary?.owner ?? "",
        primary?.actionable ?? "",
        primary?.explanation ?? "",
        primary?.step ?? "",
        primary?.error ?? "",
        primary?.siteVerdict ?? "", primary?.siteReason ?? "",
        primary?.onScreen ?? "",
        primary?.shot ?? "",
        primary?.agentNet ?? "", primary?.secondOpinion ?? "",
        rs.map(r => r.metrics ? `${r.tc}: ${r.metrics}` : "").filter(Boolean).join(" | "),
        s.url,
      ]);
    }
    // Failures first, then most-failed.
    // Index 7 = Overall. Alphabetical order happens to give FAILED < NOT RUN < PASSED;
    // index 12 = TCs Failed (descending).
    return out.sort((a, b) => String(a[7]).localeCompare(String(b[7])) || Number(b[12]) - Number(a[12]));
  }

  /** Count occurrences, most frequent first (for the Summary's agreement/change blocks). */
  const countBy = (xs: string[]): [string, number][] => {
    const m = new Map<string, number>();
    for (const x of xs) m.set(x, (m.get(x) ?? 0) + 1);
    return [...m].sort((a, b) => b[1] - a[1]);
  };

  /**
   * The export: Summary · Merchant Verdict · Failures · Test Results (that order — answer
   * first, evidence last). Written through writeXlsx so a huge error text is clipped, not
   * fatal (§6). Owner columns are labelled heuristic (§8 "confirm before escalating").
   */
  function buildExcel(): Buffer {
    const wb  = XLSX.utils.book_new();
    const all = [...rows.values()];

    // ── 1. Test Results — every merchant × TC ──
    const head = [
      "AdID", "Brand", "Status", "Experience", "Platform", "IsJSEnabled", "TestsPassed",
      "TC", "Result", "Duration",
      "Why It Failed", "Owner (heuristic)", "Ours / Merchant", "Explanation",
      "Failed Step", "Error", "Store Verdict", "Store Barrier",
      "What Was On Screen", "Screenshot", "Final URL", "Widget Probe (raw)", "Store URL",
      "Flaky", "Attempts", "Metrics", "Agent Network", "Screenshot API (2nd source)",
    ];
    const line = (r: TrRow, result: string) => [
      r.adID, r.brand, r.status, r.experience, r.platform, r.jsEnabled, r.testsPassed,
      r.tc, result, r.duration,
      r.label, r.owner, r.actionable, r.explanation,
      r.step, r.error, r.siteVerdict, r.siteReason,
      r.onScreen, r.shot, r.finalUrl, r.probe, r.url,
      r.flaky ? "FLAKY" : "", r.attempts, r.metrics, r.agentNet, r.secondOpinion,
    ];
    const aoa = [head, ...all.map(r => line(r, r.result.toUpperCase()))];
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    ws["!cols"] = [40, 24, 16, 12, 12, 12, 12, 8, 10, 10, 34, 30, 16, 90, 30, 70, 14, 34, 90, 40, 46, 60, 44, 10, 9, 44, 60, 22].map(w => ({ wch: w }));
    ws["!autofilter"] = { ref: XLSX.utils.encode_range({ s: { c: 0, r: 0 }, e: { c: head.length - 1, r: aoa.length - 1 } }) };

    // ── 2. Failures — the worklist ──
    const fails = all.filter(r => r.result === "fail");
    const fAoa  = [head, ...fails.map(r => line(r, "FAIL"))];
    const wsF = XLSX.utils.aoa_to_sheet(fAoa);
    wsF["!cols"] = ws["!cols"];
    wsF["!autofilter"] = { ref: XLSX.utils.encode_range({ s: { c: 0, r: 0 }, e: { c: head.length - 1, r: fAoa.length - 1 } }) };

    // ── 3. Merchant Verdict — one row per adID ──
    const mHead = [
      "AdID", "Brand", "Status", "Experience", "Platform", "IsJSEnabled", "TestsPassed",
      "Overall", "Portal vs Ours (TestsPassed)", `Change vs Last Run${previousRun ? ` (${previousRun.startedAt.slice(0, 16)})` : " (no earlier run)"}`, "Flaky",
      "TCs Passed", "TCs Failed", "TCs Skipped",
      "Blocking TC", "Why It Failed", "Owner (heuristic)", "Ours / Merchant",
      "Explanation", "Failed Step", "Error", "Store Verdict", "Store Barrier",
      "What Was On Screen", "Screenshot", "Agent Network", "Screenshot API (2nd source)", "Metrics", "Store URL",
    ];
    const mRows = merchantVerdicts();
    const wsM   = XLSX.utils.aoa_to_sheet([mHead, ...mRows]);
    wsM["!cols"] = [40, 24, 16, 12, 12, 12, 12, 12, 34, 30, 26, 11, 11, 12, 12, 34, 30, 16, 90, 30, 70, 14, 34, 90, 40, 60, 22, 60, 44].map(w => ({ wch: w }));
    wsM["!autofilter"] = { ref: XLSX.utils.encode_range({ s: { c: 0, r: 0 }, e: { c: mHead.length - 1, r: mRows.length } }) };

    // ── 4. Summary ──
    // Rolled up over everything that did not pass AND carries a diagnosis — a gated skip is
    // a cause, not an absence of one.
    const blocked = all.filter(r => r.result !== "pass" && (r.label || r.result === "fail"));
    const byCat   = new Map<string, number>();
    const byOwner = new Map<string, number>();
    for (const r of blocked) {
      const k = r.label || "Unclassified — needs triage";
      byCat.set(k, (byCat.get(k) ?? 0) + 1);
      const o = r.owner || "SDET triage";
      byOwner.set(o, (byOwner.get(o) ?? 0) + 1);
    }
    const merchants = new Set(all.map(r => r.site));
    const sum: (string | number)[][] = [
      ["Metric", "Value"],
      ["Run", runLabel],
      ["Started", runStartedAt],
      ["Merchants", merchants.size],
      ["TC results", all.length],
      ["  ↳ passed",  all.filter(r => r.result === "pass").length],
      ["  ↳ failed",  fails.length],
      ["  ↳ skipped", all.filter(r => r.result === "skip").length],
      ["  ↳ …of which were gated with a stated cause", all.filter(r => r.result === "skip" && r.label).length],
      ["  ↳ FLAKY (failed, then passed on retry)", all.filter(r => r.flaky).length],
      [],
      ["PORTAL vs OURS — does our run agree with the portal's TestsPassed?", ""],
      ...countBy(mRows.map(r => String(r[8]).split(" — ")[0] || "")).map(([k, v]) => [`  ${k}`, v] as (string | number)[]),
      [],
      [`CHANGE vs LAST RUN${previousRun ? ` (${previousRun.startedAt})` : " — no earlier run, every merchant reads NEW"}`, ""],
      ...countBy(mRows.map(r => String(r[9]).split(" — ")[0] || "")).map(([k, v]) => [`  ${k}`, v] as (string | number)[]),
      [],
      ["WHY THEY DID NOT PASS — by cause (blast radius first; includes gated skips)", ""],
      ...[...byCat.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => [`  ${k}`, v] as (string | number)[]),
      [],
      ["BY OWNER — ⚠ heuristic over failure text + page state, confirm before escalating", ""],
      ...[...byOwner.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => [`  ${k}`, v] as (string | number)[]),
      [],
      ["Merchants Shipped in this run", running.filter(s => /shipped/i.test(s.status ?? "")).length],
      ["  ↳ of those, with ≥1 TC that did not pass", new Set(blocked.filter(r => /shipped/i.test(r.status)).map(r => r.site)).size],
      ["Merchants with IsJSEnabled = false (widget can never render)", running.filter(s => /^false$/i.test(s.jsEnabled ?? "")).length],
      ["Merchants with NO resolved storefront URL", running.filter(s => !s.url).length],
      [],
      ["Screenshots", path.join(path.relative(ROOT, LOCAL_DATA_DIR), "tr-shots", new Date().toISOString().slice(0, 10))],
      ["Generated", new Date().toISOString()],
    ];
    const wsS = XLSX.utils.aoa_to_sheet(sum);
    wsS["!cols"] = [{ wch: 66 }, { wch: 30 }];
    // Summary first, then the per-merchant answer, then the worklist, then every TC.
    XLSX.utils.book_append_sheet(wb, wsS, "Summary");
    XLSX.utils.book_append_sheet(wb, wsM, "Merchant Verdict");
    XLSX.utils.book_append_sheet(wb, wsF, "Failures");
    XLSX.utils.book_append_sheet(wb, ws, "Test Results");

    return writeXlsx(wb);
  }

  // ── Route handler ──────────────────────────────────────────────────────────

  /** HTTP surface — see the route list in the file header. False = not a /tr/ route. */
  async function handleRoute(
    method:   string,
    pathname: string,
    req:      http.IncomingMessage,
    res:      http.ServerResponse,
  ): Promise<boolean> {
    if (method === "GET" && pathname === "/tr/sites") {
      jsonRes(res, 200, readSites() as unknown as object);
      return true;
    }

    if (method === "POST" && pathname === "/tr/sites") {
      try {
        const sites = await readBody(req) as TrSite[];
        writeSites(sites);
        jsonRes(res, 200, { ok: true, count: sites.length });
      } catch (e) { jsonRes(res, 400, { error: String(e) }); }
      return true;
    }

    // adIDs → runnable sites (+ portal state). Replaces the saved list unless append=true.
    if (method === "POST" && pathname === "/tr/resolve") {
      if (resolving) { jsonRes(res, 409, { error: "A resolve is already running." }); return true; }
      try {
        const body = await readBody(req) as { ids?: string[] | string; usePortal?: boolean; append?: boolean };
        const ids  = Array.isArray(body.ids) ? body.ids : String(body.ids ?? "").split(/[\s,;]+/);
        if (!ids.filter(Boolean).length) { jsonRes(res, 400, { error: "No adIDs given." }); return true; }
        resolving = true;
        jsonRes(res, 200, { ok: true, count: ids.filter(Boolean).length });
        resolve(ids, body.usePortal !== false)
          .then(sites => {
            const merged = body.append ? [...readSites(), ...sites] : sites;
            // Last write wins per adID — re-resolving an adID refreshes it, never duplicates it.
            const dedup = [...new Map(merged.map(s => [s.name.toLowerCase(), s])).values()];
            writeSites(dedup);
            const bad = sites.filter(s => !s.url).length;
            broadcast("tr", {
              resolveDone: true, count: sites.length, unresolved: bad, sites: dedup,
              resolveLog: `Resolved ${sites.length - bad}/${sites.length} adID(s)${bad ? ` — ${bad} could NOT be resolved to a storefront and will not run` : ""}.`,
            });
          })
          .catch(e => broadcast("tr", { resolveDone: true, error: String(e), resolveLog: `Resolve failed: ${e}`, type: "fail" }))
          .finally(() => { resolving = false; });
      } catch (e) { resolving = false; jsonRes(res, 400, { error: String(e) }); }
      return true;
    }

    if (method === "POST" && pathname === "/tr/run") {
      try {
        // Answers ok before run() checks the latch; "already running" arrives as a log line.
        const opts = await readBody(req) as TrRunOpts;
        jsonRes(res, 200, { ok: true });
        run(opts);
      } catch (e) { jsonRes(res, 400, { error: String(e) }); }
      return true;
    }

    if (method === "POST" && pathname === "/tr/stop") {
      const stopped = stop();
      jsonRes(res, 200, stopped ? { ok: true } : { ok: false, message: "Not running" });
      return true;
    }

    if (method === "GET" && pathname === "/tr/status") {
      jsonRes(res, 200, { running: proc !== null, rows: rows.size, sites: readSites().length });
      return true;
    }

    if (method === "GET" && pathname === "/tr/export") {
      if (!rows.size) { res.writeHead(404); res.end("No results yet — run the tests first."); return true; }
      const name = `${new Date().toISOString().slice(0, 10)}_Test-Runner-Failures.xlsx`;
      res.writeHead(200, {
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="${name}"`,
      });
      res.end(buildExcel());
      return true;
    }

    // Failure screenshot. Basename-only + resolved-path guard against traversal — the same
    // shape as the accessibility scan's /ac/shot route.
    if (method === "GET" && pathname === "/tr/shot") {
      const q    = new URL(req.url ?? "", "https://example.invalid").searchParams;
      const file = path.basename(q.get("f") ?? "");
      const day  = (q.get("d") ?? new Date().toISOString().slice(0, 10)).replace(/[^0-9-]/g, "");
      const dir  = path.join(LOCAL_DATA_DIR, "tr-shots", day);
      const fp   = path.resolve(dir, file);
      if (!file || !fp.startsWith(path.resolve(dir)) || !fs.existsSync(fp)) {
        res.writeHead(404); res.end("Screenshot not found"); return true;
      }
      serveFile(fp, "image/png", res);
      return true;
    }

    // Serve Playwright HTML report
    if (method === "GET" && pathname === "/tr/report") {
      const index = path.join(ROOT, "reports", "html", "index.html");
      if (fs.existsSync(index)) {
        serveFile(index, "text/html; charset=utf-8", res);
      } else {
        res.writeHead(404); res.end("HTML report not found — run tests first.");
      }
      return true;
    }

    if (method === "GET" && pathname.startsWith("/tr/report/")) {
      // Report assets. ".." is rejected (checked after existsSync, but before serving).
      const rel  = pathname.slice("/tr/report/".length);
      const file = path.join(ROOT, "reports", "html", rel);
      if (fs.existsSync(file) && !rel.includes("..")) {
        const ext = path.extname(file);
        const ct  = ext === ".js" ? "application/javascript" : ext === ".css" ? "text/css" : ext === ".png" ? "image/png" : "application/octet-stream";
        serveFile(file, ct, res);
      } else {
        res.writeHead(404); res.end("Not found");
      }
      return true;
    }

    return false;
  }

  return { handleRoute };
}
