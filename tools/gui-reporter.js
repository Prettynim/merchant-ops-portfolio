/**
 * tools/gui-reporter.js
 *
 * Minimal Playwright reporter for the Test Runner UI.
 * Emits two kinds of lines to stdout:
 *   PW_EVENT:{json}  — structured event (parsed by test-runner-server.ts)
 *   everything else  — human-readable log line
 *
 * (The parser is now tools/modules/test-runner.ts — the 🧪 Test Runner behind 🧰 Testing
 * Tools, SSE ns "tr"; "test-runner-server.ts" above is its old standalone name.) The Test
 * Runner spawns Playwright with `--reporter=<this file>,…` as ONE comma-joined flag, because
 * repeated --reporter flags do not stack (OPERATING-RULES.md §6).
 *
 * Event kinds: total · start · step-pass/step-fail (test.step() only) · pass · fail · skip.
 * pass/fail/skip carry `retry` and `willRetry` so the hub can tell a final result from an
 * attempt Playwright will re-run, and report fail-then-pass as FLAKY (§7h).
 * `diag` is the `tr-diagnosis` attachment written by tests/helpers.ts (tr-diagnose.ts's
 * verdict on WHY a TC failed); `metrics` are `metric` annotations such as chatOpenMs.
 */

/** Playwright Reporter implementation (CommonJS so Playwright can load it by path). */
class GuiReporter {
  constructor() {
    this._total = 0;
    this._done  = 0;
    /** Test ids that reached a final result — `_done` is its size. */
    this._final = new Set();
  }

  /** Total = every test in the run, emitted once so the hub can draw a progress bar. */
  onBegin(_config, suite) {
    this._total = suite.allTests().length;
    this._emit({ kind: "total", total: this._total });
    console.log(`Running ${this._total} test(s)`);
  }

  /** A test attempt started (fires again for each retry). */
  onTestBegin(test) {
    const { site, tc } = this._parse(test);
    this._emit({ kind: "start", site, tc, name: test.title });
    console.log(`  ▶ [${site}] ${tc}: ${test.title}`);
  }

  /** Per-step pass/fail for user `test.step()` blocks only (hooks/expects are ignored). */
  onStepEnd(test, _result, step) {
    // Only capture user-defined test.step() calls
    if (step.category !== "test.step") return;
    const { site, tc } = this._parse(test);
    const ok  = !step.error;
    const dur = Math.round(step.duration) + "ms";
    this._emit({
      kind:     ok ? "step-pass" : "step-fail",
      site, tc,
      step:     step.title,
      duration: dur,
    });
    const icon = ok ? "✓" : "✘";
    console.log(`    ${icon} ${step.title} (${dur})`);
  }

  /**
   * One attempt finished. Decides whether it is FINAL (counts toward `done`), then emits a
   * skip / pass / fail event. Skips are emitted with their reason; failures with the first
   * non-empty line of the first error, ANSI-stripped.
   */
  onTestEnd(test, result) {
    const { site, tc } = this._parse(test);
    // A failed attempt that Playwright will RETRY is not a result yet — counting it would
    // push progress past 100%. The hub still gets the event (retry > 0 marks the next one),
    // which is how a fail-then-pass is reported as FLAKY instead of vanishing.
    // A serial group re-runs WHOLE on retry, so a test skipped because a sibling failed (no
    // `skip` annotation) comes back too — it is not final either. An intentional test.skip()
    // carries the annotation and is never retried. Done counts distinct tests, so a re-run
    // can never push progress past 100% even when this guess is wrong.
    const intentionalSkip = test.annotations.some(a => a.type === "skip");
    // Retry pending = not passed, not an intentional skip, and attempts remain.
    const willRetry = result.status !== "passed" && !(result.status === "skipped" && intentionalSkip)
      && result.retry < test.retries;
    if (!willRetry) this._final.add(test.id);
    this._done = this._final.size;
    const retry   = result.retry;
    const metrics = this._metrics(result, test);
    const dur = Math.round(result.duration) + "ms";
    // WHY it failed — written by reportFailure()/the availability gate in tests/helpers.ts.
    const diag = this._diagnosis(result);

    if (result.status === "skipped") {
      // Extract skip reason from test.skip(condition, reason) annotation
      const skipAnnotation = test.annotations.find(a => a.type === "skip");
      const reason = skipAnnotation?.description
        ?? result.error?.message?.split("\n")[0]
        ?? "Skipped";
      this._emit({ kind: "skip", site, tc, reason, diag, retry, willRetry, metrics, done: this._done, total: this._total });
      console.log(`  — [${site}] ${tc} — SKIPPED: ${reason}${diag ? `\n     Why: ${diag.label} — ${diag.owner}` : ""}`);
      return;
    }

    const passed   = result.status === "passed";
    // Playwright colours its own messages ("\u001b[31mTest timeout…") — strip, or the hub and
    // the export print the escape codes.
    const firstErr = (result.errors?.[0]?.message ?? "").replace(/\u001b\[[0-9;]*m/g, "").split("\n").find(l => l.trim()) ?? "";
    this._emit({
      kind: passed ? "pass" : "fail",
      site, tc, duration: dur, error: firstErr, diag, retry, willRetry, metrics,
      done: this._done, total: this._total,
    });
    const icon = passed ? "✔" : "✘";
    console.log(`  ${icon} [${site}] ${tc} — ${dur}${firstErr ? `\n     Error: ${firstErr}` : ""}`);
  }

  /** Run summary line (human-readable only; the hub uses its own counters). */
  onEnd(result) {
    const ok = result.status === "passed";
    console.log(`\n${ok ? "✔" : "✘"} ${result.status} — ${this._done} test(s) in ${Math.round(result.duration / 1000)}s`);
  }

  /** Prefix so server can split structured vs readable lines */
  _emit(data) {
    process.stdout.write("PW_EVENT:" + JSON.stringify(data) + "\n");
  }

  /**
   * Read the `tr-diagnosis` attachment off a finished test.
   *
   * Playwright delivers an attachment created with `{ body }` inline, but spills large ones
   * to disk and hands back `{ path }` instead — both shapes are handled, so a long
   * explanation can never silently drop the whole diagnosis.
   * Returns `null` when the test carried none (a pass, or a failure that never reached the
   * diagnosis step) — never a fabricated placeholder.
   */
  _diagnosis(result) {
    try {
      const att = (result.attachments || []).find(a => a.name === "tr-diagnosis");
      if (!att) return null;
      const raw = att.body
        ? att.body.toString("utf8")
        : att.path ? require("fs").readFileSync(att.path, "utf8") : "";
      return raw ? JSON.parse(raw) : null;
    } catch { return null; }
  }

  /** `metric` annotations ("chatOpenMs=1840") → { chatOpenMs: "1840" }. */
  // Note: result.annotations is normally an array (possibly empty), so the test.annotations
  // fallback only applies on Playwright versions without per-result annotations.
  _metrics(result, test) {
    const out = {};
    for (const a of (result.annotations || test.annotations || [])) {
      if (a.type !== "metric" || !a.description) continue;
      const i = a.description.indexOf("=");
      if (i > 0) out[a.description.slice(0, i)] = a.description.slice(i + 1);
    }
    return out;
  }

  /**
   * Site name and TC id from the titles.
   *   shopping: describe "[<site>] AI Agent Shopping" · test "TC1: …"
   *   sanity:   describe "[Sanity] <site>"            · test "S1: …"
   * The sanity shape used to parse as site "Sanity", tc "TC?" — every merchant's every
   * S-case landed on ONE hub row and overwrote the last.
   */
  _parse(test) {
    const describe = test.parent?.title ?? "";
    // "[Sanity] example-store" → site after the tag; otherwise the first [...] group, e.g.
    // "[example-store] AI Agent Shopping" → "example-store". TC id = leading TC<n> or S<n>.
    const siteMatch = describe.match(/^\[Sanity\]\s+(.+)$/) || describe.match(/\[(.+?)\]/);
    const tcMatch   = test.title.match(/^((?:TC|S)\d+)/);
    return {
      site: siteMatch?.[1] ?? "unknown",
      tc:   tcMatch?.[1]   ?? "TC?",
    };
  }

  /** Tells Playwright this reporter owns stdout, so it does not add its default list reporter. */
  printsToStdio() { return true; }
}

module.exports = GuiReporter;
