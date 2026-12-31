/**
 * Logger.ts
 *
 * Namespaced console logger with ANSI colour codes and HH:MM:SS.mmm timestamps.
 *
 * Each Logger instance is scoped to a module name (e.g. "ChatAgent", "ProductPage")
 * so log output can be traced back to the exact page object or helper that wrote it.
 *
 * Colour scheme:
 *   info  → cyan namespace, grey timestamp
 *   error → red namespace + "ERROR:" prefix
 *   debug → all dim grey (verbose, for local debugging only)
 *
 * Usage:
 *   const log = new Logger("MyModule");
 *   log.info("Navigating to site...");
 *   log.error("Click failed: element not found");
 *
 * Used by every page object (via BasePage — ChatAgent, ProductPage, AdminPage)
 * and most specs / tests/helpers.ts. Output goes to the Playwright worker's
 * stdout/stderr, so it shows up interleaved in the console and in the hub's
 * Test Runner log (the hub strips the ANSI codes with `stripAnsi`).
 * Timestamps are UTC, not local time — compare with other UTC logs, not the
 * wall clock.
 */

/** ANSI escape codes used for terminal colour output. */
const A = {
  reset:   "\x1b[0m",
  bold:    "\x1b[1m",
  dim:     "\x1b[2m",
  gray:    "\x1b[90m",   // dim timestamp
  cyan:    "\x1b[36m",   // info namespace
  red:     "\x1b[31m",   // error
  yellow:  "\x1b[33m",   // (reserved for warn)
  green:   "\x1b[32m",   // (reserved for success)
};

/**
 * Returns the current time as "HH:MM:SS.mmm" (UTC).
 * Slices the ISO string to avoid locale differences.
 */
function ts(): string {
  return new Date().toISOString().slice(11, 23); // HH:MM:SS.mmm
}

/**
 * A console logger bound to one module name. Stateless apart from the name;
 * create one per module (`const log = new Logger("ChatAgent")`).
 */
export class Logger {
  private name: string;

  /**
   * @param name - Module label printed in every log line, e.g. "ChatAgent".
   */
  constructor(name: string) {
    this.name = name;
  }

  /**
   * Log an informational message to stdout.
   * Format: `HH:MM:SS.mmm [ModuleName] message`
   *
   * @param message - Human-readable status or progress description.
   */
  info(message: string) {
    console.log(
      `${A.gray}${ts()}${A.reset} ${A.cyan}[${this.name}]${A.reset} ${message}`
    );
  }

  /**
   * Log an error message to stderr with a red "ERROR:" prefix.
   * Format: `HH:MM:SS.mmm [ModuleName] ERROR: message`
   *
   * @param message - Description of the failure or exception.
   */
  error(message: string) {
    console.error(
      `${A.gray}${ts()}${A.reset} ${A.red}[${this.name}]${A.reset} ${A.red}ERROR:${A.reset} ${message}`
    );
  }

  /**
   * Log a verbose debug message to stdout (all dim grey).
   * Use for local investigation only — do not leave in committed test code.
   *
   * @param message - Low-level detail for debugging purposes.
   */
  debug(message: string) {
    console.debug(
      `${A.gray}${ts()} [${this.name}] DEBUG: ${message}${A.reset}`
    );
  }
}
