/**
 * DebugHelper.ts
 *
 * Captures a structured debug report and attaches a screenshot on test failure.
 *
 * Called from the `safe()` wrapper in shopping-agent.spec.ts whenever a TC throws.
 * The report includes:
 *   - Site name, TC label, timestamp, current page URL
 *   - The error message
 *   - First 500 chars of page HTML (to confirm which page was loaded)
 *   - All visible button labels (helps diagnose missing/wrong elements)
 *   - Chat widget content if `[data-testid="chat-content"]` is present
 *   - Optional link to the Screenshot API HTML report for the same site
 *
 * Output files:
 *   reports/<Project>_FAIL_<TC>_<timestamp>.txt
 *
 * Only caller today: `safe()` in tests/shopping-agent.spec.ts (the sanity suite
 * has its own wrapper and does not write these files). It is a plain text dump
 * for a human — nothing in the hub parses it. Each capture step is wrapped in
 * its own try/catch so a page that has crashed / navigated away still yields
 * a partial report with "(unable to capture)" rather than nothing.
 */

import * as fs from "fs";
import * as path from "path";
import { Page, TestInfo } from "@playwright/test";

/** Static-only namespace for the failure-report writer. */
export class DebugHelper {
  /**
   * Write a debug report to `reports/` and log the file path.
   * Safe to call from inside a catch block — the page reads never throw.
   * (Caveat: `error.message` assumes a non-null `error`, and the final
   * `fs.writeFileSync` is not guarded, so a null error or a disk failure
   * would still throw.)
   *
   * @param page         - The Playwright Page at the moment of failure.
   * @param site         - Store name or URL (used as a label in the report header).
   * @param tc           - Test case ID, e.g. "TC2" (used in the filename).
   * @param testInfo     - Playwright TestInfo — provides project name for the filename.
   * @param error        - The caught Error object.
   * @param apiReportUrl - (optional) URL of the Screenshot API HTML report for this site.
   *                       Appended at the end of the report if provided.
   */
  static async captureOnFailure(
    page: Page,
    site: string,
    tc: string,
    testInfo: TestInfo,
    error: any,
    apiReportUrl?: string,
  ) {
    // Build a filesystem-safe timestamp for the filename.
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const reportDir = path.join(process.cwd(), "reports");

    // Create reports/ directory if it does not exist yet.
    if (!fs.existsSync(reportDir)) {
      fs.mkdirSync(reportDir, { recursive: true });
    }

    // Filename: <ProjectName>_FAIL_<TC>_<timestamp>.txt
    const filename = `${testInfo.project?.name}_FAIL_${tc}_${timestamp}.txt`;
    const filepath = path.join(reportDir, filename);

    // ── Report header ──────────────────────────────────────────────────────────
    let content = `============================================================\n`;
    content += `DEBUG: ${site} - ${tc}\n`;
    content += `============================================================\n`;
    content += `Time: ${new Date().toISOString()}\n`;
    content += `URL: ${page.url()}\n`;
    content += `Error: ${error.message}\n\n`;

    // ── Page HTML snapshot (first 500 chars) ───────────────────────────────────
    // Useful to confirm whether the page loaded at all and which layout was rendered.
    try {
      const html = await page.content();
      content += `--- Page Content ---\n${html.substring(0, 500)}\n\n`;
    } catch (e) {
      content += `--- Page Content ---\n(unable to capture)\n\n`;
    }

    // ── All visible button labels ──────────────────────────────────────────────
    // A full list of buttons on the page helps diagnose wrong selectors or
    // unexpected modal / drawer states that intercepted the intended click.
    // Note: `locator("button").all()` returns hidden buttons too, so this is
    // "every <button>", not strictly "visible" ones; label is textContent
    // (icon-only buttons print as empty `|  |`).
    try {
      const buttons = await page.locator("button").all();
      content += `--- Visible Buttons ---\n`;
      for (const btn of buttons) {
        const text = await btn.textContent();
        content += ` | ${text?.trim()} |`;
      }
      content += "\n";
    } catch (e) {
      content += `--- Visible Buttons ---\n(unable to capture)\n`;
    }

    // ── Chat widget content ────────────────────────────────────────────────────
    // If the Shopping Agent chat log is open at the time of failure, capture its
    // full text so we can see what the AI returned (or if it returned nothing).
    // Only the top document is searched (not the chat iframe), and
    // `textContent()` waits up to actionTimeout (10 s) when the element is
    // absent before the catch prints "(chat not visible)".
    try {
      const chatContent = await page
        .locator('[data-testid="chat-content"]')
        .textContent();
      content += `\n--- Chat Content ---\n${chatContent}\n`;
    } catch (e) {
      content += `\n--- Chat Content ---\n(chat not visible)\n`;
    }

    // ── Screenshot API link ────────────────────────────────────────────────────
    // When called from a context that already has the API HTML URL (e.g. TC6),
    // append it so the engineer can compare the automated screenshot with the failure.
    if (apiReportUrl) {
      content += `\n--- Screenshot API Report ---\n${apiReportUrl}\n`;
    }

    // One synchronous write; the path is logged so it is findable in CI output.
    fs.writeFileSync(filepath, content);
    console.log(`Debug report saved to: ${filepath}`);
  }
}
