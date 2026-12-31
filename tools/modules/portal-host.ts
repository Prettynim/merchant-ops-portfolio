/**
 * THE MerchantPortal portal host — one definition for every tool.
 *
 * 2026-11-20: the portal moved from `yellow-stone-0937c301e.6.azurestaticapps.net` to an
 * Azure Front Door host. The old host was hardcoded in 13 files; it now answers 401 (HTML)
 * to the debug Chrome, whose session cookie lives on the new host, and every live pull read
 * that as "Brand list fetch failed — sign in". Override with `MERCHANTPORTAL_BASE_URL` on the next
 * move instead of editing code.
 *
 * No imports on purpose — every module (and the CLIs) can depend on this without a cycle.
 *
 * Exports: PORTAL_BASE (origin, no trailing slash), PORTAL_HOST (host only), and
 * PORTAL_POST_HEADERS. Enforces OPERATING-RULES.md §6 — "The portal moved hosts" and
 * "The new host answers HTTP 403 to any POST without Referer". The default below is the
 * current (post-move) host; MERCHANTPORTAL_BASE_URL overrides it.
 */

/** Portal origin, e.g. "https://example.invalid". Trailing slashes are stripped so callers can append "/portal-api/…". */
export const PORTAL_BASE: string =
  (process.env.MERCHANTPORTAL_BASE_URL || "https://example.invalid").replace(/\/+$/, "");

/** Hostname used to FIND the signed-in MerchantPortal tab among the debug Chrome's pages. */
export const PORTAL_HOST: string = new URL(PORTAL_BASE).host;

/**
 * Headers EVERY POST to the portal must carry. 2026-11-23: the new host answers HTTP 403
 * (empty body) to a POST with no `Referer` — GETs are unaffected, so list / readiness reads
 * kept working while every webhook batch read "no webhook result" and every Merchant Fixer
 * write would have been refused. `Origin` alone is not enough; `Referer` is what it checks.
 */
export const PORTAL_POST_HEADERS: Record<string, string> = {
  "content-type": "application/json",
  Referer: `${PORTAL_BASE}/portal/brands`,
  Origin: PORTAL_BASE,
};

/**
 * Flags EVERY hub launch of the debug Chrome carries (2026-12-12). Gemini in Chrome opens a
 * `gemini.google.com/glic` target, and Playwright's connectOverCDP hangs in target discovery on it:
 * the MCP pull failed twice in a row on it, and closing the target does not help (Chrome reopens
 * it at once). `--disable-features=Glic` stops Chrome creating it; an unknown feature name is
 * ignored, so the flag is harmless on a build without it (and on Edge).
 */
export const DEBUG_CHROME_FLAGS: readonly string[] = ["--remote-debugging-port=9222", "--disable-features=Glic,GlicRollout"];

/** A debug-Chrome target that makes connectOverCDP hang (Gemini in Chrome). */
export const GLIC_TARGET_RE = /gemini\.google\.com\/glic|^chrome:\/\/glic/i;

/** What the hub says when the attach failed and a Gemini target is open — the cause and the way out. */
export const GLIC_HINT = "Gemini (glic) is open in the debug Chrome and Playwright's attach hangs on it. "
  + "Turn off Gemini in that Chrome (Settings → AI → Gemini in Chrome), or close that Chrome and press "
  + "🚀 Launch Chrome — the hub starts it with Gemini disabled — then re-run.";
