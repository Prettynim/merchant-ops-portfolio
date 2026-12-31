/**
 * hub-mode.ts — the hub's READ-ONLY switch (2026-12-10, ops: "can my manager see this without my
 * machine?").
 *
 * The hub talks to MerchantPortal / Analytics as the person who runs it, so a viewer who could press Send
 * through a shared link would be writing under THAT person's identity. This rule makes that
 * impossible, not merely hidden: one gate in hub-server.ts, before any module sees the request.
 *
 *   HUB_READONLY=1 / true / all  → EVERY request is read-only (a hub only for looking).
 *   HUB_READONLY=remote          → the owner on this machine keeps full control; any request that
 *                                  arrived through a tunnel / proxy is read-only. FAIL-SAFE: a request
 *                                  is "local" only when it came from loopback AND its Host header names
 *                                  localhost / 127.0.0.1 / ::1 AND it carries no forwarding header
 *                                  (Forwarded · X-Forwarded-* · X-Original-* · X-Real-IP ·
 *                                  X-Ms-Client-Principal*). Anything unprovable is remote.
 *   unset / anything else        → the normal hub.
 *
 * Read-only = GET / HEAD / OPTIONS only. Every GET route in the hub is a read (audited 2026-12-10:
 * exports, status, reports, screenshots); every write, run, pull, upload, send or record is a POST,
 * so a NEW POST route is refused by default. Pinned by tests/hub-readonly.spec.ts, which also fails
 * when a GET route appears that the audit has not seen.
 *
 * Exports: HubReadMode · readModeOf · isLocalRequest · requestIsReadOnly · readOnlyRefusal ·
 *          READ_ONLY_METHODS · READ_ONLY_GET_AUDIT
 */

export type HubReadMode = "off" | "all" | "remote";

/** Methods a read-only request may use. HEAD / OPTIONS carry no body and change nothing. */
export const READ_ONLY_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);

/** HUB_READONLY → mode. Unknown values are the normal hub ("off"), as before the switch existed. */
export function readModeOf(env: NodeJS.ProcessEnv = process.env): HubReadMode {
  const v = String(env.HUB_READONLY ?? "").trim().toLowerCase();
  if (/^(1|true|yes|on|all)$/.test(v)) return "all";
  if (v === "remote") return "remote";
  return "off";
}

const LOOPBACK_ADDR = /^(127\.\d+\.\d+\.\d+|::1|::ffff:127\.\d+\.\d+\.\d+)$/;
const LOCAL_HOST    = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
const FORWARD_HDR   = /^(forwarded|x-forwarded-.*|x-original-.*|x-real-ip|x-ms-client-principal.*|x-tunnel-.*|x-devtunnel-.*)$/i;

/** True only when every signal says the request came from a browser on THIS machine. */
export function isLocalRequest(remoteAddress: string | undefined, headers: Record<string, string | string[] | undefined>): boolean {
  if (!remoteAddress || !LOOPBACK_ADDR.test(remoteAddress)) return false;
  const host = headers.host;
  if (typeof host !== "string" || !LOCAL_HOST.test(host.trim())) return false;
  return !Object.keys(headers).some(h => FORWARD_HDR.test(h));
}

export function requestIsReadOnly(mode: HubReadMode, remoteAddress: string | undefined,
                                  headers: Record<string, string | string[] | undefined>): boolean {
  if (mode === "all") return true;
  if (mode === "remote") return !isLocalRequest(remoteAddress, headers);
  return false;
}

/** null ⇒ allowed. Otherwise the 403 body. A request that is not read-only is never refused here. */
export function readOnlyRefusal(method: string, pathname: string, readOnly: boolean): { error: string; readOnly: true } | null {
  if (!readOnly) return null;
  const m = String(method).toUpperCase();
  if (READ_ONLY_METHODS.has(m)) return null;
  return {
    readOnly: true,
    error: `READ-ONLY view — ${m} ${pathname} refused. This view can look but not run, pull, send or record anything; ask the hub's owner to do it.`,
  };
}

/**
 * Every GET route condition in tools/modules, audited 2026-12-10: each handler was read and is a pure
 * read (an export, a status, a report, a screenshot, or a read-only portal count: /mcp/live-count and
 * /mf/segment-count ask MerchantPortal for a count as the hub owner, which is a read). tests/hub-readonly.spec.ts
 * extracts the conditions from the source and fails on any not listed here: a NEW GET route must be read
 * and added before a read-only viewer can reach it. The hub server's own GETs (/, /analytics, /events,
 * /guard/*, /hub/mode) are reads too.
 */
export const READ_ONLY_GET_AUDIT: readonly string[] = [
  "accessibility.ts :: pathname === \"/ac/shot\"",
  "mcp-validation.ts :: pathname === \"/mcp/store-check-browser\"",
  "accessibility.ts :: pathname === \"/ac/results\"",
  "accessibility.ts :: pathname === \"/ac/export\"",
  "csv-runner.ts :: pathname === \"/ss/csv/results\"",
  "csv-runner.ts :: pathname === \"/ss/csv/export\"",
  "csv-runner.ts :: pathname === \"/ss/skiplist\"",
  "csv-runner.ts :: pathname === \"/ss/skiplist/export\"",
  "discussion-scraper.ts :: pathname === \"/ds/export\"",
  "discussion-scraper.ts :: pathname === \"/ds/status\"",
  "discussion-scraper.ts :: pathname === \"/ds/check-cdp\"",
  "email-ledger.ts :: pathname === \"/em/ledger\"",
  "email-ledger.ts :: pathname === \"/em/export\"",
  "email-ledger.ts :: pathname === \"/em/streams\"",
  "hub-settings.ts :: pathname === \"/settings\"",   // 2026-12-23: the Settings rows, no portal call
  "mcp-validation.ts :: pathname === \"/mcp/datasets\"",
  "mcp-validation.ts :: pathname === \"/mcp/safety-block\"",
  "mcp-validation.ts :: pathname === \"/mcp/merchants\"",  // redesign Phase 1: in-scope list of the loaded run, no portal call
  "mcp-validation.ts :: pathname === \"/mcp/reread\"",  // 2026-12-17: the last re-read's notes, no portal call
  "mcp-validation.ts :: pathname === \"/mcp/merchant\"",   // redesign Phase 1: reads the loaded run only, no portal call
  "mcp-validation.ts :: pathname === \"/mcp/fix-queue\"",
  "mcp-validation.ts :: pathname === \"/mcp/fix-queue/run\"",
  "mcp-validation.ts :: pathname === \"/mcp/fix-queue/chain/log\"",   // reads the chain log file only
  "mcp-validation.ts :: pathname === \"/mcp/fix-queue/coverage\"",   // pure: buildFixQueue + escalation candidates, no portal call
  "mcp-validation.ts :: (pathname === \"/mcp/fix-queue/escalations\" || pathname === \"/mcp/fix-queue/escalations.xlsx\")",
  "mcp-validation.ts :: (pathname === \"/mcp/fix-queue/history\" || pathname === \"/mcp/fix-queue/history.xlsx\")",
  "mcp-validation.ts :: pathname === \"/mcp/live-count\"",
  "mcp-validation.ts :: pathname === \"/mcp/parts\"",
  "mcp-validation.ts :: pathname === \"/mcp/export\"",
  "mcp-validation.ts :: pathname === \"/mcp/today\"",
  "mcp-validation.ts :: pathname === \"/mcp/who-fixes\"",
  "mcp-validation.ts :: pathname === \"/mcp/escalate\"",
  "mcp-validation.ts :: pathname === \"/mcp/real-unsafe\"",
  "mcp-validation.ts :: pathname === \"/mcp/journal\"",
  "mcp-validation.ts :: pathname === \"/mcp/census\"",
  "mcp-validation.ts :: (pathname === \"/mcp/daily-report\" || pathname === \"/mcp/daily-report.xlsx\")",
  "mcp-validation.ts :: (pathname === \"/mcp/weekly-report\" || pathname === \"/mcp/weekly-report.xlsx\")",
  "mcp-validation.ts :: pathname === \"/mcp/alerts\"",   // pure: the run journal, no portal call   // pure: journal + ledger + snapshots, no portal call
  "mcp-validation.ts :: pathname === \"/mcp/trend\"",
  "mcp-validation.ts :: pathname === \"/mcp/daily-diff\"",
  "mcp-validation.ts :: pathname === \"/mcp/overnight-diff\"",
  "mcp-validation.ts :: pathname === \"/mcp/state-compare\"",
  "mcp-validation.ts :: pathname === \"/mcp/ba-upgrade\"",
  "mcp-validation.ts :: pathname === \"/mcp/analytics-gaps\"",
  "mcp-validation.ts :: pathname === \"/mcp/failures\"",
  "mcp-validation.ts :: pathname === \"/mcp/check-cdp\"",
  "mcp-validation.ts :: pathname === \"/mcp/chrome\"",
  "mcp-validation.ts :: pathname === \"/mcp/last\"",
  "mcp-validation.ts :: pathname === \"/mcp/status\"",
  "merchant-fixer.ts :: pathname === \"/mf/segments\"",
  "merchant-fixer.ts :: pathname === \"/mf/segment-count\"",
  "merchant-fixer.ts :: pathname === \"/mf/retrigger-outcomes\"",
  "merchant-fixer.ts :: pathname === \"/mf/retrigger-outcomes/export\"",
  "merchant-fixer.ts :: pathname === \"/mf/webhooks/export\"",
  "merchant-fixer.ts :: pathname === \"/mf/export\"",
  "report.ts :: (sub === \"viewer\" || sub === \"viewer/\")",
  "report.ts :: sub === \"runs\"",
  "report.ts :: manifestMatch",
  "report.ts :: ssMatch",
  "report.ts :: htmlMatch",
  "report.ts :: sub.startsWith(\"pw/\")",
  "report.ts :: fullMatch",
  "rfm-offwaitlist.ts :: pathname === \"/rfm/status\"",
  "rfm-offwaitlist.ts :: pathname === \"/rfm/export\"",
  "screenshot.ts :: pathname === \"/ss/results\"",
  "screenshot.ts :: pathname === \"/ss/report\"",
  "screenshot.ts :: pathname.startsWith(\"/ss/image/\")",
  "status-check.ts :: pathname === \"/sc/export\"",
  "step-matrix.ts :: pathname === \"/sm/export\"",
  "test-runner.ts :: pathname === \"/tr/sites\"",
  "test-runner.ts :: pathname === \"/tr/status\"",
  "test-runner.ts :: pathname === \"/tr/export\"",
  "test-runner.ts :: pathname === \"/tr/shot\"",
  "test-runner.ts :: pathname === \"/tr/report\"",
  "test-runner.ts :: pathname.startsWith(\"/tr/report/\")",
];

// ── HUB_WRITES=off (2026-12-10, ops: "provide a demo — they can run it and test it"). A copy handed to
// someone to TRY starts with every portal / Analytics write refused: pulls, checks, Preview, 🔍 Review,
// probes, exports and local files all work; the send / move / upload / submit / register / non-dry-run
// itself answers 403. Read on every call, so the switch needs no restart of a module.
// The write points (each checks this): Fix Queue fire · move · pre upload · pre submit · rfm send;
// Merchant Fixer /mf/run with dryRun:false · /mf/webhooks/register; Ready for Merchant /rfm/run with dryRun:false.

/** HUB_WRITES = off / 0 / false / no ⇒ writes are off. Unset ⇒ the normal hub (writes guarded as before). */
export function portalWritesOff(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(off|0|false|no)$/i.test(String(env.HUB_WRITES ?? "").trim());
}

export function writesOffBody(what: string): { error: string; writesOff: true } {
  return { writesOff: true,
    error: `WRITES ARE OFF on this hub (HUB_WRITES=off) — ${what} was not sent. Everything up to Preview / Review works; set HUB_WRITES=on in hub.env and restart to send for real.` };
}
