/**
 * ScreenshotApi.ts
 *
 * Thin HTTP client for the Shopify Chat Screenshot Azure Function API.
 * Endpoint: https://example.invalid
 *
 * Two public methods cover all use cases in this framework:
 *
 *   checkWidget(shopId)          — Fast presence gate (no screenshot, 30 s timeout).
 *                                  Returns ok:true on network error so it is non-blocking.
 *                                  Use in beforeAll to skip stores where the widget is absent.
 *
 *   fetchResult(shopId, opts)    — Full configurable call (screenshot, email pipeline, etc.).
 *                                  120 s timeout. Returns ok:false on network error.
 *                                  Used by Screenshot Tool GUI and screenshot-fallback.spec.ts.
 *
 * ok semantics — resolveOk():
 *   Only returns false on an explicit negative signal (chatFound:false, found:false,
 *   or an error string matching known patterns). Ambiguous/unknown responses pass through
 *   as ok:true so the gate is non-blocking by default.
 *
 * UNKNOWN vs verdict (OPERATING-RULES.md §0): `ok` alone is NOT a verdict.
 * A checkWidget() that could not reach the API also says ok:true — the only
 * difference is that `error` is set. Callers that need to tell "widget
 * present" from "API unreadable" must check `error` (and `data`) as well.
 *
 * Callers: tests/shopping-agent.spec.ts (presence gate, TC6),
 * tests/screenshot-fallback.spec.ts, and the hub's Screenshot / CSV modules
 * (tools/modules/screenshot.ts, csv-runner.ts — 🧰 Testing Tools, ns "ss" /
 * "csv") plus tools/screenshot-csv.ts. The endpoint is hard-coded
 * in BASE_API below (no env override).
 */
import * as https from "https";

/** Base URL of the Azure Function endpoint (no trailing slash). */
const BASE_API =
  "https://example.invalid";

// ── Option types ───────────────────────────────────────────────────────────────

/**
 * Options forwarded to the Azure Screenshot API as query parameters.
 * All fields are optional — defaults applied in `fetchResult`.
 */
export interface ApiCheckOptions {
  /** Auto-open chat with a localized query based on `<html lang>`. Default: true. */
  autoQuery?:    boolean;
  /** Bypass the 24-hour server-side response cache. Default: false. */
  forceRefresh?: boolean;
  /** Include a screenshot PNG in the response payload. Default: true. */
  screenshot?:   boolean;
  /** Viewport preset sent to the API's Chromium instance. Default: "desktop". */
  device?:       "desktop" | "phone";
  /** Upload PNG + GIF to email asset storage; automatically sets forceRefresh. Default: false. */
  emailAssets?:  boolean;
  /** Run the API's browser headless (vs. visible server-side window). Default: true. */
  headless?:     boolean;
}

/**
 * Normalised result returned by both `checkWidget` and `fetchResult`.
 *
 * @property ok         - true if the chat widget was found and the API call succeeded.
 * @property error      - Human-readable error string when ok:false (network/HTTP errors).
 * @property failReason - Specific reason from the API response when the widget check failed
 *                        (e.g. "No JavaScript detected", "Frontend Injection script not found").
 * @property htmlUrl    - URL of the HTML report page for this store (always present).
 * @property data       - Raw JSON body from the API (present on success).
 */
export interface ApiCheckResult {
  ok:          boolean;
  error?:      string;
  failReason?: string;
  htmlUrl:     string;
  data?:       Record<string, unknown>;
}

// ── Helpers ────────────────────────────────────────────────────────────────────

/**
 * Extract the bare hostname from a full URL to use as the API `shopId` parameter.
 * Strips "www." prefix so both https://example.invalid and
 * https://example.invalid resolve to the same shopId.
 *
 * @param siteUrl - Full URL, e.g. "https://example.invalid"
 * @returns       Hostname without protocol or path, e.g. "sample-store.example"
 */
export function buildShopId(siteUrl: string): string {
  try {
    return new URL(siteUrl).hostname.replace(/^www\./, "");
  } catch {
    // If URL parsing fails (malformed input), return as-is and let the API handle it.
    return siteUrl;
  }
}

/**
 * Build the full API request URL with all query parameters.
 * emailAssets:true automatically forces forceRefresh:true regardless of the
 * caller's setting (the API requires a fresh session to upload new assets).
 *
 * @param shopId - Store hostname, e.g. "sample-store.example"
 * @param opts   - Fully-resolved options (all fields required after merging defaults).
 * @param format - Response format: "json" for programmatic use, "html" for the report link.
 */
export function buildApiUrl(
  shopId: string,
  opts:   Required<ApiCheckOptions>,
  format: "json" | "html",
): string {
  const p = new URLSearchParams({ shopId, format });
  p.set("autoQuery",    String(opts.autoQuery));
  // emailAssets implies forceRefresh — the API won't upload stale cached results.
  p.set("forceRefresh", String(opts.emailAssets ? true : opts.forceRefresh));
  p.set("screenshot",   String(opts.screenshot));
  p.set("device",       opts.device);
  p.set("emailAssets",  String(opts.emailAssets));
  p.set("headless",     String(opts.headless));
  return `${BASE_API}?${p.toString()}`;
}

/**
 * Perform an HTTPS GET and parse the JSON response body.
 * Rejects on HTTP 4xx/5xx, non-JSON body, or request timeout.
 *
 * @param url       - Fully qualified request URL.
 * @param timeoutMs - Socket INACTIVITY timeout in milliseconds (Node's `timeout`
 *                    option fires after that long with no bytes, not after
 *                    total elapsed time); destroys the socket on expiry.
 * @returns         Parsed JSON object.
 * @throws          Error with human-readable message on any failure.
 */
function fetchJson(url: string, timeoutMs: number): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { timeout: timeoutMs }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const body = Buffer.concat(chunks).toString();
        // Treat 4xx/5xx as hard failures — the API returned an error response.
        if ((res.statusCode ?? 0) >= 400) {
          reject(new Error(`HTTP ${res.statusCode}: ${body.slice(0, 200)}`));
          return;
        }
        try   { resolve(JSON.parse(body) as Record<string, unknown>); }
        catch { reject(new Error(`Non-JSON response: ${body.slice(0, 120)}`)); }
      });
    });
    req.on("error",   reject);
    // Destroy the socket on timeout so Node.js doesn't hang waiting for the response.
    req.on("timeout", () => { req.destroy(); reject(new Error(`API timeout (${timeoutMs / 1000}s)`)); });
  });
}

/**
 * Interpret the API JSON response to determine whether the chat widget was found.
 * Only returns false on an explicit negative signal.
 *
 * Checks several field names because the API's response shape has varied
 * (`success` / `chatFound` / `found` / non-empty `failReasons`). The error
 * regex matches e.g. "Chat widget not found", "No chat detected",
 * "Could not detect entrypoint". Any other body — including `{}` — reads ok.
 */
function resolveOk(data: Record<string, unknown>): boolean {
  if (data["success"]   === false) return false;
  if (data["chatFound"] === false) return false;
  if (data["found"]     === false) return false;
  if (Array.isArray(data["failReasons"]) && (data["failReasons"] as unknown[]).length > 0)
    return false;
  if (
    typeof data["error"] === "string" &&
    /chat.*not found|widget.*not found|no.*chat|not.*detect/i.test(data["error"] as string)
  ) return false;
  return true;
}

/**
 * Extract a human-readable failure reason from the API response.
 * Primary source: `failReasons` array (e.g. ["FrontendInjection script not found"]).
 * Falls back to individual boolean flags and error strings.
 * Order = most specific first; the final "API returned failure" is a
 * placeholder meaning "negative but no reason given", never a diagnosis.
 * The strings surface in spec errors and hub exports, so keep them stable.
 */
export function extractFailReason(data: Record<string, unknown>): string {
  // Primary: failReasons array from API
  if (Array.isArray(data["failReasons"]) && (data["failReasons"] as unknown[]).length > 0)
    return (data["failReasons"] as string[]).join(" · ");

  // JS disabled / not detected
  if (data["jsDisabled"] === true || data["noJs"] === true ||
      data["javascriptDisabled"] === true)
    return "No JavaScript detected";

  // Frontend injection script missing
  if (data["injectionScriptNotFound"] === true ||
      data["frontendInjectionNotFound"] === true ||
      data["scriptNotFound"] === true)
    return "Frontend Injection script not found";

  // Explicit reason/error string
  if (typeof data["reason"] === "string" && data["reason"])
    return data["reason"] as string;
  if (typeof data["error"] === "string" && data["error"])
    return data["error"] as string;

  // Generic widget-not-found
  if (data["chatFound"] === false) return "Chat widget not found";
  if (data["found"]     === false) return "Widget not found";

  return "API returned failure";
}

// ── Public API class ───────────────────────────────────────────────────────────

/** Static-only facade over the Screenshot API; holds no state. */
export class ScreenshotApi {
  /**
   * Fast widget presence check — no screenshot, no auto-query.
   *
   * Typical response time: 15–30 s (cold) / <5 s (cached).
   * Timeout: 30 s.
   *
   * Error behaviour: network errors and timeouts return `ok: true` (non-blocking)
   * so a transient API outage does not cause all sites to be skipped.
   *
   * Primary use: `beforeAll` pre-flight gate in shopping-agent.spec.ts and
   * sanity.spec.ts to skip sites where the Shopping Agent widget is genuinely absent.
   *
   * @param shopId - Store hostname, e.g. "sample-store.example"
   * @param fresh  - true ⇒ forceRefresh (bypass the API cache); see below.
   * @returns      ApiCheckResult — ok:true if widget found or network error occurred
   *               (the latter with `error` set and no `data`). Unlike
   *               fetchResult, `failReason` is never filled here — callers
   *               call extractFailReason(data) themselves when they need it.
   */
  static async checkWidget(shopId: string, fresh = false): Promise<ApiCheckResult> {
    // `fresh` bypasses the API's 24h cache. Pass it before SKIPPING a merchant on a negative:
    // a cached "no widget" from yesterday must not skip a store that was fixed this morning.
    const opts: Required<ApiCheckOptions> = {
      autoQuery: false, forceRefresh: fresh, screenshot: false,
      device: "desktop", emailAssets: false, headless: true,
    };
    const htmlUrl = buildApiUrl(shopId, opts, "html");
    try {
      const data = await fetchJson(buildApiUrl(shopId, opts, "json"), 30_000);
      return { ok: resolveOk(data), data, htmlUrl };
    } catch (e) {
      // Non-blocking: let tests run even if the API is temporarily unreachable.
      return { ok: true, error: e instanceof Error ? e.message : String(e), htmlUrl };
    }
  }

  /**
   * Full configurable screenshot/capture call.
   *
   * Timeout: 120 s (allows for a full browser session + screenshot upload).
   *
   * Error behaviour: network errors and timeouts return `ok: false` so callers
   * know the capture did not succeed and can fall back to Playwright manual capture.
   *
   * Primary uses:
   *   - Screenshot Tool GUI (bulk capture of 62 stores)
   *   - screenshot-fallback.spec.ts (API-first step before Playwright fallback)
   *   - Failure attribution: forceRefresh:true re-runs the browser to confirm widget state
   *
   * @param shopId - Store hostname, e.g. "sample-store.example"
   * @param opts   - Partial options; any omitted fields use the defaults below.
   * @returns      ApiCheckResult — ok:false if network error, timeout, or widget not found.
   */
  static async fetchResult(
    shopId: string,
    opts:   ApiCheckOptions = {},
  ): Promise<ApiCheckResult> {
    // Merge caller options with defaults — every field must be defined for buildApiUrl.
    const merged: Required<ApiCheckOptions> = {
      autoQuery:    opts.autoQuery    ?? true,
      forceRefresh: opts.forceRefresh ?? false,
      screenshot:   opts.screenshot   ?? true,
      device:       opts.device       ?? "desktop",
      emailAssets:  opts.emailAssets  ?? false,
      headless:     opts.headless     ?? true,
    };
    const htmlUrl = buildApiUrl(shopId, merged, "html");
    try {
      const data = await fetchJson(buildApiUrl(shopId, merged, "json"), 120_000);
      const ok   = resolveOk(data);
      // failReason only on a negative (`...false` spreads nothing).
      return { ok, data, htmlUrl, ...(!ok && { failReason: extractFailReason(data) }) };
    } catch (e) {
      // Blocking: API failure = capture did not happen → caller should fall back.
      return { ok: false, error: e instanceof Error ? e.message : String(e), htmlUrl };
    }
  }
}
