/**
 * table-reporter.ts — custom Playwright reporter: live progress lines while a
 * run is going, then a box-drawn results table, a per-browser summary, the
 * fastest/slowest test, a failure digest and a pass/fail footer — and finally
 * it opens the HTML report (via tools/open-report.js) unless NO_OPEN_REPORT
 * is set.
 *
 * Registered in playwright.config.ts next to the html + json reporters
 * (the html reporter has `open: "never"` because this one opens it). The hub's
 * Test Runner replaces the reporter list with its own gui-reporter.js, so this
 * file only matters for CLI runs. Output only — it writes no files and does
 * not change any test result.
 *
 * Conventions it relies on:
 *   - The SITE column is meant to be the `[...]` prefix of the describe title,
 *     e.g. `test.describe("[My Store] …")` → "My Store"; without brackets the
 *     whole title at titlePath()[1] is used (see the caution in onTestBegin).
 *   - STEPS counts only Playwright `test.step()` calls (category "test.step").
 *     The `step()` helper in tests/helpers.ts is plain logging, so specs that
 *     use it show "—" here.
 *   - Each ATTEMPT is a row: a test retried once (config retries: 1) appears
 *     twice (FAIL then PASS) and both rows count in the totals and pass rate.
 *
 * Reading order: Row → TableReporter.onBegin/onTestBegin/onTestEnd → onEnd.
 */
import type {
  Reporter,
  FullConfig,
  FullResult,
  Suite,
  TestCase,
  TestResult,
  TestStep,
} from "@playwright/test/reporter";
import * as cp   from "child_process";
import * as path from "path";

// ── ANSI colours ──────────────────────────────────────────────────────────────
const C = {
  reset:    "\x1b[0m",
  bold:     "\x1b[1m",
  dim:      "\x1b[2m",
  green:    "\x1b[32m",
  red:      "\x1b[31m",
  yellow:   "\x1b[33m",
  cyan:     "\x1b[36m",
  blue:     "\x1b[34m",
  magenta:  "\x1b[35m",
  gray:     "\x1b[90m",
  white:    "\x1b[97m",
  bgGreen:  "\x1b[42m",
  bgRed:    "\x1b[41m",
  bgYellow: "\x1b[43m",
  bgBlue:   "\x1b[44m",
  bgGray:   "\x1b[100m",
};

// ── Browser colour map ────────────────────────────────────────────────────────
/**
 * Colour per Playwright project name. Note the "mobile safari" branch is
 * unreachable (the "safari" check above catches it first), and there is no
 * Safari project in playwright.config.ts anyway; everything else is green.
 */
function browserColor(name: string): string {
  const n = name.toLowerCase();
  if (n.includes("firefox"))       return C.magenta;
  if (n.includes("safari"))        return C.blue;
  if (n.includes("mobile chrome")) return C.yellow;
  if (n.includes("mobile safari")) return C.cyan;
  return C.green;
}

// ── Box-drawing helpers ───────────────────────────────────────────────────────
// Width maths is done on the VISIBLE length (ANSI codes stripped) so coloured
// cells still line up. Wide glyphs (emoji, CJK site names) count as 1 and can
// still misalign a row.
/** Box-drawing characters: double lines for the frame, single for browser separators. */
const BOX = {
  tl: "╔", tr: "╗", bl: "╚", br: "╝",
  h: "═", v: "║",
  ml: "╠", mr: "╣", mt: "╦", mb: "╩", x: "╬",
  sl: "╟", sr: "╢", sh: "─",
};

/** Remove ANSI SGR colour codes (e.g. "\x1b[32m") to get the printable text. */
function stripped(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, "");
}

/** Pad `str` with spaces to `visLen` visible chars; never truncates (callers truncate first). */
function pad(str: string, visLen: number, align: "left" | "right" | "center" = "left"): string {
  const diff = visLen - stripped(str).length;
  if (diff <= 0) return str;
  if (align === "right")  return " ".repeat(diff) + str;
  if (align === "center") return " ".repeat(Math.floor(diff / 2)) + str + " ".repeat(Math.ceil(diff / 2));
  return str + " ".repeat(diff);
}

/** A horizontal rule: `left` + per-column fill (width + 2 for the cell padding) joined by `sep` + `right`. */
function hr(left: string, fill: string, sep: string, right: string, cols: number[]): string {
  return left + cols.map(w => fill.repeat(w + 2)).join(sep) + right;
}

/** Cut to `max` chars with a trailing "…". Counts raw length, so pass it UNcoloured text. */
function truncate(str: string, max: number): string {
  if (str.length <= max) return str;
  return str.slice(0, max - 1) + "…";
}

// ── Progress bar ──────────────────────────────────────────────────────────────
/** "[████░░░░] 3/12" — fill is clamped to 100% because retries push `done` past `total`. */
function progressBar(done: number, total: number, width = 20): string {
  const pct  = total > 0 ? Math.min(done / total, 1) : 0;
  const fill = Math.min(Math.round(pct * width), width);
  const bar  = C.green + "█".repeat(fill) + C.gray + "░".repeat(Math.max(0, width - fill)) + C.reset;
  const num  = C.bold + `${done}` + C.reset + C.gray + `/${total}` + C.reset;
  return `[${bar}] ${num}`;
}

// ── Step dots ─────────────────────────────────────────────────────────────────
/**
 * One green/red dot per test.step plus "passed/total". With no steps: a red
 * "no steps captured" on a failure (so an early crash is visible), else "—".
 */
function stepDots(steps: { title: string; ok: boolean }[], status: Row["status"]): string {
  if (steps.length === 0) {
    if (status === "failed" || status === "timedOut") return C.red + "✖ no steps captured" + C.reset;
    return C.gray + "—" + C.reset;
  }
  const dots = steps.map(s =>
    s.ok ? C.green + "●" + C.reset : C.red + "●" + C.reset
  ).join(" ");
  const passCount = steps.filter(s => s.ok).length;
  const total     = steps.length;
  const fraction  = passCount === total
    ? C.green + `${passCount}/${total}` + C.reset
    : C.red   + `${passCount}/${total}` + C.reset;
  return dots + C.gray + "  " + fraction + C.reset;
}

// ── Column widths ─────────────────────────────────────────────────────────────
// Visible widths per column; TOTAL = full table width incl. "║ " + " " per
// cell plus the closing border, used for the full-width error line.
const W ={ browser: 14, site: 20, tc: 30, status: 6, dur: 7, steps: 22 };
const COLS = [W.browser, W.site, W.tc, W.status, W.dur, W.steps];
const TOTAL = COLS.reduce((a, b) => a + b + 3, 1);

// ── Row type ──────────────────────────────────────────────────────────────────
/**
 * One finished test ATTEMPT. `error` is the first non-blank line of the
 * error message (ANSI stripped); `steps` are the flattened test.step calls.
 */
interface Row {
  browser:  string;
  site:     string;
  tc:       string;
  status:   "passed" | "failed" | "timedOut" | "skipped" | "interrupted";
  duration: number;
  steps:    { title: string; ok: boolean }[];
  error:    string;
}

// ── Reporter ──────────────────────────────────────────────────────────────────
/** The reporter. Playwright instantiates it once per run (default export required). */
export default class TableReporter implements Reporter {
  /** Every finished attempt, collected for the end-of-run table. */
  private rows:      Row[]   = [];
  /** Tests planned across all projects (retries not included). */
  private total:     number  = 0;
  /** Attempts STARTED so far (incremented in onTestBegin, so it includes retries). */
  private completed: number  = 0;
  /** Wall-clock start, for the footer's total duration. */
  private startTime: number  = 0;

  /** Print the run banner with the number of queued tests. */
  onBegin(_config: FullConfig, suite: Suite) {
    this.total     = suite.allTests().length;
    this.startTime = Date.now();

    const now = new Date().toLocaleString("en-US", {
      month: "short", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
    });

    console.log(
      "\n" +
      C.bgBlue + C.white + C.bold + "  MERCHANT ISSUE DETECTION — TEST RUN  " + C.reset + "\n" +
      C.gray   + `  Started: ${now}  ·  ${this.total} tests queued` + C.reset + "\n"
    );
  }

  /** Print a "▶" line as each attempt starts (progress shows attempts finished before it). */
  onTestBegin(test: TestCase) {
    this.completed++;
    const browser = test.parent.project()?.name ?? "unknown";
    // Index [1] is ASSUMED to be the describe title holding "[Site]". Caution:
    // Playwright documents TestCase.titlePath() as ["", project, file,
    // describe…, test], in which case [1] is the PROJECT name and the SITE
    // column shows e.g. "Chrome" — verify against a real run before relying on it.
    const describeTitle = test.titlePath()[1] ?? "";
    const siteMatch = describeTitle.match(/^\[(.+?)\]/);
    const site = siteMatch ? siteMatch[1] : describeTitle;
    const prog = progressBar(this.completed - 1, this.total, 16);
    process.stdout.write(
      `  ${C.gray}▶${C.reset} ${prog}  ${C.dim}[${browser}] ${site} › ${test.title}${C.reset}\n`
    );
  }

  /** Print the result line for one attempt and store it as a Row. */
  onTestEnd(test: TestCase, result: TestResult) {
    const browser = test.parent.project()?.name ?? "unknown";
    const describeTitle = test.titlePath()[1] ?? "";
    const siteMatch     = describeTitle.match(/^\[(.+?)\]/);
    const site          = siteMatch ? siteMatch[1] : describeTitle;
    const dur           = formatDur(result.duration);

    const icon =
      result.status === "passed"   ? C.green  + "✔" + C.reset :
      result.status === "failed"   ? C.red    + "✖" + C.reset :
      result.status === "timedOut" ? C.red    + "⏱" + C.reset :
      result.status === "skipped"  ? C.yellow + "—" + C.reset :
                                     C.gray   + "?" + C.reset;

    const prog = progressBar(this.completed, this.total, 16);
    console.log(
      `  ${icon} ${prog}  ${C.dim}[${browser}] ${site} › ${test.title}${C.reset}  ${C.gray}${dur}${C.reset}`
    );

    // Drop hook steps ("Before Hooks" / "After Hooks") so only the spec's own steps count.
    const userSteps = flattenSteps(result.steps).filter(
      s => s.title && !s.title.startsWith("Before") && !s.title.startsWith("After"),
    );
    // `value` is set when a non-Error was thrown (e.g. `throw "x"`).
    const rawError = result.error?.message ?? result.error?.value ?? "";
    const error    = stripped(rawError).split("\n").find(l => l.trim()) ?? "";

    this.rows.push({
      browser,
      site: siteMatch ? siteMatch[1] : describeTitle,
      tc:       test.title,
      status:   result.status as Row["status"],
      duration: result.duration,
      steps:    userSteps,
      error,
    });
  }

  /**
   * Print the full report, then spawn the HTML-report opener. `result.status`
   * (Playwright's own run verdict) drives the PASSED/FAILED badge; the counts
   * come from the rows (attempts — see header).
   */
  onEnd(result: FullResult) {
    // Totals. Pass rate is over ALL rows, skipped ones included.
    const passed  = this.rows.filter(r => r.status === "passed").length;
    const failed  = this.rows.filter(r => r.status === "failed" || r.status === "timedOut").length;
    const skipped = this.rows.filter(r => r.status === "skipped").length;
    const totalMs = Date.now() - this.startTime;
    const passRate = this.rows.length > 0
      ? Math.round((passed / this.rows.length) * 100)
      : 0;

    // Group by browser, then site, then test title (alphabetical — TC1…TC6
    // sort correctly; "TC10" would sort before "TC2").
    this.rows.sort((a, b) =>
      a.browser.localeCompare(b.browser) ||
      a.site.localeCompare(b.site) ||
      a.tc.localeCompare(b.tc),
    );

    console.log("\n");

    // ── Main results table ─────────────────────────────────────────────────
    console.log(hr(BOX.tl, BOX.h, BOX.mt, BOX.tr, COLS));
    console.log(
      BOX.v + " " + C.bold + pad("BROWSER",         W.browser)              + C.reset + " " +
      BOX.v + " " + C.bold + pad("SITE",             W.site)                 + C.reset + " " +
      BOX.v + " " + C.bold + pad("TEST",             W.tc)                   + C.reset + " " +
      BOX.v + " " + C.bold + pad("STATUS",           W.status, "center")     + C.reset + " " +
      BOX.v + " " + C.bold + pad("TIME",             W.dur,    "right")      + C.reset + " " +
      BOX.v + " " + C.bold + pad("STEPS",            W.steps)                + C.reset + " " +
      BOX.v,
    );
    console.log(hr(BOX.ml, BOX.h, BOX.x, BOX.mr, COLS));

    // One line per row; a thin separator between browsers; failed rows get
    // an extra full-width "↳ error" line underneath.
    let lastBrowser = "";
    for (const row of this.rows) {
      if (lastBrowser && lastBrowser !== row.browser) {
        console.log(hr(BOX.sl, BOX.sh, "┼", BOX.sr, COLS));
      }
      lastBrowser = row.browser;

      const bColor    = browserColor(row.browser);
      const statusStr = statusLabel(row.status);
      const durStr    = formatDur(row.duration);
      const stepsStr  = stepDots(row.steps, row.status);

      console.log(
        BOX.v + " " + pad(bColor + C.bold + truncate(row.browser, W.browser) + C.reset, W.browser)      + " " +
        BOX.v + " " + pad(C.dim  + truncate(row.site, W.site) + C.reset,                W.site)          + " " +
        BOX.v + " " + pad(truncate(row.tc, W.tc),                                        W.tc)           + " " +
        BOX.v + " " + pad(statusStr,                                                     W.status, "center") + " " +
        BOX.v + " " + pad(C.gray + durStr + C.reset,                                    W.dur,    "right") + " " +
        BOX.v + " " + pad(stepsStr,                                                      W.steps)         + " " +
        BOX.v,
      );

      if ((row.status === "failed" || row.status === "timedOut") && row.error) {
        const msg = "  ↳ " + truncate(row.error, TOTAL - 8);
        console.log(BOX.v + " " + C.red + C.dim + pad(msg, TOTAL - 4) + C.reset + " " + BOX.v);
      }
    }

    console.log(hr(BOX.bl, BOX.h, BOX.mb, BOX.br, COLS));

    // ── Per-browser summary ────────────────────────────────────────────────
    // Only when more than one project ran. Rate colours: ≥80% green, ≥50% yellow.
    // TIME is the SUM of test durations (not wall time — workers overlap).
    const browsers = [...new Set(this.rows.map(r => r.browser))];
    if (browsers.length > 1) {
      console.log("\n" + C.bold + "  Browser Summary" + C.reset);
      const BW = { name: 16, tests: 7, pass: 6, fail: 6, rate: 8, time: 9 };
      const BCOLS = [BW.name, BW.tests, BW.pass, BW.fail, BW.rate, BW.time];
      console.log(hr("  ╔", BOX.h, BOX.mt, BOX.tr, BCOLS));
      console.log(
        "  " + BOX.v + " " + C.bold + pad("BROWSER", BW.name)          + C.reset + " " +
        BOX.v + " " + C.bold + pad("TESTS",   BW.tests, "center")       + C.reset + " " +
        BOX.v + " " + C.bold + pad("PASS",    BW.pass,  "center")       + C.reset + " " +
        BOX.v + " " + C.bold + pad("FAIL",    BW.fail,  "center")       + C.reset + " " +
        BOX.v + " " + C.bold + pad("RATE",    BW.rate,  "center")       + C.reset + " " +
        BOX.v + " " + C.bold + pad("TIME",    BW.time,  "right")        + C.reset + " " +
        BOX.v,
      );
      console.log(hr("  ╠", BOX.h, BOX.x, BOX.mr, BCOLS));
      for (const br of browsers) {
        const bRows  = this.rows.filter(r => r.browser === br);
        const bPass  = bRows.filter(r => r.status === "passed").length;
        const bFail  = bRows.filter(r => r.status === "failed" || r.status === "timedOut").length;
        const bTime  = bRows.reduce((a, r) => a + r.duration, 0);
        const bRate  = Math.round((bPass / bRows.length) * 100);
        const rateColor = bRate >= 80 ? C.green : bRate >= 50 ? C.yellow : C.red;
        const bColor    = browserColor(br);
        console.log(
          "  " + BOX.v + " " + pad(bColor + truncate(br, BW.name) + C.reset, BW.name) + " " +
          BOX.v + " " + pad(C.gray  + String(bRows.length) + C.reset, BW.tests, "center") + " " +
          BOX.v + " " + pad(C.green + String(bPass) + C.reset,        BW.pass,  "center") + " " +
          BOX.v + " " + pad((bFail > 0 ? C.red : C.gray) + String(bFail) + C.reset, BW.fail, "center") + " " +
          BOX.v + " " + pad(rateColor + `${bRate}%` + C.reset,        BW.rate,  "center") + " " +
          BOX.v + " " + pad(C.gray + formatDur(bTime) + C.reset,      BW.time,  "right")  + " " +
          BOX.v,
        );
      }
      console.log(hr("  ╚", BOX.h, BOX.mb, BOX.br, BCOLS));
    }

    // ── Fastest / slowest ──────────────────────────────────────────────────
    const sortedByDur = [...this.rows].sort((a, b) => a.duration - b.duration);
    if (sortedByDur.length >= 2) {
      const fastest = sortedByDur[0];
      const slowest = sortedByDur[sortedByDur.length - 1];
      console.log(
        "\n" +
        `  ${C.gray}⚡ Fastest:${C.reset} ${C.green}${formatDur(fastest.duration)}${C.reset}  ${C.dim}${fastest.site} › ${fastest.tc}${C.reset}\n` +
        `  ${C.gray}🐢 Slowest:${C.reset} ${C.yellow}${formatDur(slowest.duration)}${C.reset}  ${C.dim}${slowest.site} › ${slowest.tc}${C.reset}`
      );
    }

    // ── Failures digest ────────────────────────────────────────────────────
    const failedRows = this.rows.filter(r => r.status === "failed" || r.status === "timedOut");
    if (failedRows.length > 0) {
      console.log(
        "\n" +
        C.bgRed + C.white + C.bold + `  ✖ ${failedRows.length} FAILURE${failedRows.length > 1 ? "S" : ""}  ` + C.reset
      );
      failedRows.forEach((r, i) => {
        const bColor = browserColor(r.browser);
        console.log(
          `  ${C.gray}${i + 1}.${C.reset} ` +
          `${bColor}[${r.browser}]${C.reset} ` +
          `${C.dim}${r.site}${C.reset} › ${C.bold}${r.tc}${C.reset}`
        );
        if (r.error) {
          console.log(`     ${C.red}↳ ${truncate(r.error, 100)}${C.reset}`);
        }
      });
    }

    // ── Summary footer ─────────────────────────────────────────────────────
    const rateColor  = passRate >= 80 ? C.green : passRate >= 50 ? C.yellow : C.red;
    const badge = result.status === "passed"
      ? C.bgGreen + C.white + C.bold + "  ✔ PASSED  " + C.reset
      : C.bgRed   + C.white + C.bold + "  ✖ FAILED  " + C.reset;

    console.log(
      "\n" +
      `  ${C.green}${C.bold}${passed} passed${C.reset}` +
      `  ${failed  ? C.red    + C.bold + `${failed} failed`  + C.reset : C.gray + "0 failed"  + C.reset}` +
      `  ${skipped ? C.yellow + C.bold + `${skipped} skipped` + C.reset : C.gray + "0 skipped" + C.reset}` +
      `  ${C.gray}·${C.reset}  ${rateColor}${C.bold}${passRate}% pass rate${C.reset}` +
      `  ${C.gray}·${C.reset}  ${C.gray}${formatDur(totalMs)} total${C.reset}` +
      `  ${badge}\n`
    );

    console.log(
      `  ${C.cyan}📊 HTML Report:${C.reset} ${C.dim}reports/html/index.html${C.reset}` +
      (process.env.NO_OPEN_REPORT ? "" : `  ${C.gray}(opening in browser…)${C.reset}`) + "\n"
    );
    // Open the HTML report in a DETACHED child (unref'd) so the test process
    // can exit while `playwright show-report` keeps serving. Set
    // NO_OPEN_REPORT=1 in CI / hub runs to skip it.
    if (!process.env.NO_OPEN_REPORT) {
      const script = path.join(__dirname, "tools", "open-report.js");
      cp.spawn(process.execPath, [script], { detached: true, stdio: "ignore" }).unref();
    }
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Depth-first flatten of the step tree, keeping only `test.step` entries
 * (expect/pw:api/hook steps are walked through but not kept). Nested
 * test.steps each get their own dot.
 */
function flattenSteps(steps: TestStep[]): { title: string; ok: boolean }[] {
  const out: { title: string; ok: boolean }[] = [];
  for (const s of steps) {
    if (s.category === "test.step") out.push({ title: s.title, ok: !s.error });
    out.push(...flattenSteps(s.steps ?? []));
  }
  return out;
}

/** "850ms" / "12.3s" / "2m 05s". (A 59.5–59.9 s remainder prints as "m 60s".) */
function formatDur(ms: number): string {
  if (ms < 1000)  return `${ms}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60000);
  const s = ((ms % 60000) / 1000).toFixed(0).padStart(2, "0");
  return `${m}m ${s}s`;
}

/** 4-char coloured badge per Playwright status; "STOP" = interrupted (run aborted). */
function statusLabel(status: Row["status"]): string {
  switch (status) {
    case "passed":      return C.bgGreen  + C.white + C.bold + "PASS" + C.reset;
    case "failed":      return C.bgRed    + C.white + C.bold + "FAIL" + C.reset;
    case "timedOut":    return C.bgRed    + C.white + C.bold + "TIME" + C.reset;
    case "skipped":     return C.bgYellow + C.white + C.bold + "SKIP" + C.reset;
    case "interrupted": return C.bgGray   + C.white + C.bold + "STOP" + C.reset;
    default:            return status;
  }
}
