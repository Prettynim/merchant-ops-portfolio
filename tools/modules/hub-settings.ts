/**
 * Settings — the hub's options on one page (2026-12-23, ops: "Shopping Agent hub: toggles and Settings menu plan", approved
 * with the plan's recommendations: SETTINGS WINS over hub.env; phases 1 + 2; the chain-mode phase left out).
 *
 * ONE list of options (OPTIONS). A saved value lives in `hub-settings.json` in THIS PC's data folder (LOCAL_DATA_DIR —
 * never the shared OneDrive folder, so one PC's browser choice never changes a teammate's). Settings wins: at start-up
 * (`applySavedSettings`, called before any module reads its value) and on every save the value is written into
 * process.env under the option's hub.env name, so every existing reader sees it with no code of its own changed. The
 * value hub.env (or the shell) gave is kept as `envValue` and shown on the row when it differs.
 *
 * `applies` says honestly when a change takes effect: "now" — the reader asks process.env each time · "next" — the next
 * run / dialog / check · "restart" — the reader took the value once at start-up (the row says so).
 *
 * Every default below is today's behaviour, so an empty settings file changes nothing. The safety keys (HUB_WRITES,
 * HUB_READONLY, HUB_DEMO, …) are NOT options: they are listed read-only (READ_ONLY_KEYS) and stay hub.env-only, because a
 * page switch could undo what the shared-folder check or a hand-over copy forced.
 */
import * as fs from "fs";
import * as path from "path";
import { LOCAL_DATA_DIR } from "./shared";

export type OptType = "bool" | "choice" | "number" | "text";
export type Applies = "now" | "next" | "restart";
export interface HubOption {
  key: string;
  /** The hub.env name the existing code reads. Absent ⇒ a page-only option (a Run dialog default). */
  env?: string;
  group: "A" | "B" | "C" | "D" | "E" | "F";
  label: string;
  what: string;
  type: OptType;
  /** For "choice": [value, label]; for "bool": [onValue, offValue] (what the reader expects). */
  choices?: [string, string][];
  /** Today's behaviour, as the stored string. */
  def: string;
  applies: Applies;
  /** A Sends option: saved only with Hold to confirm, and logged with the operator's name. */
  guarded?: boolean;
  min?: number;
  max?: number;
}

export const GROUPS: Record<HubOption["group"], string> = {
  A: "Browser", B: "Run defaults", C: "Automatic follow-ups (read only — nothing is sent)",
  D: "Sends", E: "Retry and chain timing", F: "Alerts and contacts",
};

/** bool choices = [[onValue, offValue]] — what the reader expects for each. */
const onOff: [string, string][] = [["on", "off"]];

export const OPTIONS: readonly HubOption[] = [
  // A. Browser
  { key: "chromeWindow", env: "HUB_CHROME_HIDDEN", group: "A", label: "Debug Chrome window", what: "Keep the signed-in debug Chrome on screen, or hide it after sign-in",
    type: "choice", choices: [["", "On screen"], ["headless", "Hidden"], ["offscreen", "Off screen"]], def: "", applies: "next" },
  { key: "chromeV2", env: "HUB_CHROME", group: "A", label: "Debug Chrome connection v2", what: "One hub-owned tab, every call time-limited",
    type: "bool", choices: [["v2", ""]], def: "", applies: "now" },
  { key: "storeCheckBrowser", env: "HUB_STORE_CHECK_BROWSER", group: "A", label: "Store-check browser", what: "Run storefront checks in a window you can watch",
    type: "choice", choices: [["headless", "Headless"], ["visible", "Visible"]], def: "headless", applies: "next" },
  // B. Run defaults — what the Run dialog opens with (still changeable per run). Page-only.
  { key: "runDataset", group: "B", label: "Default pull", what: "The pull ticked when the Run dialog opens", type: "text", def: "mcp", applies: "next" },
  { key: "runWebhooks", group: "B", label: "Check webhooks", what: "Read webhooks during the pull", type: "bool", choices: [["on", "off"]], def: "on", applies: "next" },
  { key: "runProbe", group: "B", label: "Check storefronts in the index run", what: "Confirm dead stores in a browser", type: "bool", choices: [["on", "off"]], def: "off", applies: "next" },
  { key: "runOutOfScope", group: "B", label: "Scan out-of-scope merchants", what: "Fills Merchant-Side Ingestion; about doubles the run", type: "bool", choices: [["on", "off"]], def: "off", applies: "next" },
  { key: "runWhole", group: "B", label: "Run it whole", what: "One pull, no parts", type: "bool", choices: [["on", "off"]], def: "off", applies: "next" },
  { key: "runRest", group: "B", label: "Then run the remaining parts", what: "Parts follow one after another", type: "bool", choices: [["on", "off"]], def: "off", applies: "next" },
  { key: "splitSize", env: "SPLIT_SIZE", group: "B", label: "Part size", what: "Merchants per part", type: "number", def: "3000", min: 100, applies: "restart" },
  // C. Automatic follow-ups (read only)
  { key: "autoProbe", env: "FIX_QUEUE_AUTO_PROBE", group: "C", label: "Storefront checks after an index run", what: "Store suspects, JS Unknown, Closed* in order",
    type: "bool", choices: onOff, def: "on", applies: "restart" },
  { key: "autoDone", env: "FIX_QUEUE_AUTO_DONE", group: "C", label: "DONE check after a re-check", what: "Checks the merchants a re-check cleared",
    type: "bool", choices: onOff, def: "on", applies: "restart" },
  { key: "keepRun", env: "HUB_KEEP_RUN", group: "C", label: "Keep the loaded run across a restart", what: "Rebuild today's pull on start-up",
    type: "bool", choices: onOff, def: "on", applies: "restart" },
  // D. Sends (Hold to confirm)
  { key: "autoSend", env: "FIX_QUEUE_AUTO_SEND", group: "D", label: "Quick steps auto-send", what: "Send Metadata Update and Webhook Registration after an index run",
    type: "bool", choices: onOff, def: "off", applies: "now", guarded: true },
  { key: "autoSendMax", env: "FIX_QUEUE_AUTO_SEND_MAX", group: "D", label: "Auto-send size", what: "Most merchants per auto-send", type: "number", def: "50", min: 1, max: 500, applies: "restart", guarded: true },
  { key: "autoSendCountdown", env: "FIX_QUEUE_AUTO_SEND_COUNTDOWN_SEC", group: "D", label: "Auto-send countdown", what: "Seconds before an auto-send starts (you can stop it meanwhile)", type: "number", def: "120", min: 30, applies: "restart", guarded: true },
  { key: "configsSend", env: "FIX_QUEUE_CONFIGS_SEND", group: "D", label: "DB onboarding (configs) send", what: "Send CosmosDB onboarding from the hub",
    type: "choice", choices: [["off", "Off"], ["pilot", "Pilot (1 merchant)"], ["on", "On"]], def: "off", applies: "now", guarded: true },
  { key: "toolPage", env: "FIX_QUEUE_TOOL_PAGE", group: "D", label: "Send retriggers through the tool page",
    what: "Fill the portal's Retrigger Step page in the hub's work tab (one merchant at a time, you can watch) instead of the API",
    type: "bool", choices: onOff, def: "off", applies: "now", guarded: true },
  { key: "skipLiveCap", env: "FIX_QUEUE_SKIP_LIVE_CAP", group: "D", label: "Skip-live resend cap", what: "Skip-live-check sends per day; mirrors the portal's own daily limit, so only lower it",
    type: "number", def: "50", min: 0, max: 50, applies: "restart", guarded: true },
  { key: "scriptSendMax", env: "FIX_QUEUE_SCRIPT_SEND_MAX", group: "D", label: "Script send size", what: "Most merchants per Script send", type: "number", def: "50", min: 1, applies: "restart", guarded: true },
  // E. Retry and chain timing
  { key: "stepWaitMin", env: "RETRIGGER_STEP_WAIT_MIN", group: "E", label: "Step resend wait (min)", what: "Wait before resending a step still MISSING", type: "number", def: "30", min: 5, applies: "restart" },
  { key: "stepMaxSends", env: "RETRIGGER_STEP_MAX_SENDS", group: "E", label: "Step sends per day", what: "Sends per step before Human review", type: "number", def: "2", min: 1, max: 5, applies: "restart" },
  { key: "chainFastSec", env: "FIX_QUEUE_CHAIN_FAST_SEC", group: "E", label: "Chain: first check (s)", what: "Seconds before a chain's first re-check", type: "number", def: "60", min: 30, applies: "restart" },
  { key: "chainFastMaxSec", env: "FIX_QUEUE_CHAIN_FAST_MAX_SEC", group: "E", label: "Chain: longest gap (s)", what: "Longest gap between quick re-checks", type: "number", def: "300", min: 60, applies: "restart" },
  { key: "chainFastWindowMin", env: "FIX_QUEUE_CHAIN_FAST_WINDOW_MIN", group: "E", label: "Chain: fast window (min)", what: "How long a chain is re-checked quickly", type: "number", def: "120", min: 10, applies: "restart" },
  { key: "chainRecheckMin", env: "FIX_QUEUE_CHAIN_RECHECK_MIN", group: "E", label: "Chain: slow re-check (min)", what: "Re-check gap after the fast window", type: "number", def: "15", min: 5, applies: "restart" },
  { key: "runsPerDay", env: "RETRIGGER_MAX_RUNS_PER_DAY", group: "E", label: "Guardrail: write-runs per day", what: "Merchant Fixer write-runs per calendar day", type: "number", def: "1", min: 1, applies: "restart" },
  { key: "cooldownHours", env: "RETRIGGER_COOLDOWN_HOURS", group: "E", label: "Guardrail: advertiser cooldown (h)", what: "Hours between writes to one advertiser", type: "number", def: "2", min: 0, applies: "restart" },
  { key: "stepCooldownHours", env: "RETRIGGER_STEP_COOLDOWN_HOURS", group: "E", label: "Guardrail: step cooldown (h)", what: "Hours between writes of one step", type: "number", def: "6", min: 0, applies: "restart" },
  { key: "hourlyCap", env: "RETRIGGER_HOURLY_CAP", group: "E", label: "Guardrail: hourly cap", what: "Writes per hour (Shopify throttles)", type: "number", def: "15", min: 1, applies: "restart" },
  { key: "enrichStallHours", env: "ENRICHMENT_STALL_HOURS", group: "E", label: "Enrichment stalled after (h)", what: "When Queued / In Progress counts as stalled", type: "number", def: "24", min: 1, applies: "now" },
  // F. Alerts and contacts — blank alert limit = alert on a rise only (today's behaviour)
  ...([["alertEnrPending", "ALERT_ENR_PENDING", "Alert: pending enrichment"], ["alertEnrStalled", "ALERT_ENR_STALLED", "Alert: enrichment stalled"],
    ["alertLiveEnrichment", "ALERT_LIVE_ENRICHMENT", "Alert: Live without enrichment"], ["alertEnrFailed", "ALERT_ENR_FAILED", "Alert: enrichment failed"],
    ["alertNeverRanIngestion", "ALERT_NEVER_RAN_INGESTION", "Alert: never-run ingestion"], ["alertWebhooksMissing", "ALERT_WEBHOOKS_MISSING", "Alert: webhooks missing"]] as const)
    .map(([key, env, label]): HubOption => ({ key, env, group: "F", label, what: "Alert when the count reaches this; blank = alert on a rise only", type: "number", def: "", min: 0, applies: "next" })),
  ...([["escShopify", "ESCALATE_SHOPIFY", "Escalate: Shopify", "Nada Kamel"], ["escWoo", "ESCALATE_WOOCOMMERCE", "Escalate: WooCommerce", "Richie Piyasirisilp"],
    ["escEnrichment", "ESCALATE_ENRICHMENT", "Escalate: Enrichment", "Rayhan Shikder"], ["escClarity", "ESCALATE_CLARITY", "Escalate: Analytics", "Nada Kamel"]] as const)
    .map(([key, env, label, def]): HubOption => ({ key, env, group: "F", label, what: "Who the escalation card names", type: "text", def, applies: "restart" })),
];

/** Shown read-only: setup, identity and the safety switches stay hub.env-only (the plan's "Not toggles"). */
export const READ_ONLY_KEYS: readonly [string, string][] = [
  ["HUB_WRITES", "All sends on or off — the shared-folder check and hand-over copies force it off"],
  ["HUB_READONLY", "A remote viewer must never be able to turn read-only off"],
  ["HUB_DEMO", "Sample-data mode"], ["HUB_DATA_DIR", "The team's shared folder"], ["HUB_OPERATOR", "Your operator name"],
  ["HUB_PORT", "The hub's port"], ["PORTAL_CDP_URL", "The debug Chrome's address"], ["MERCHANTPORTAL_BASE_URL", "The portal's address"],
];

const byKey = new Map(OPTIONS.map(o => [o.key, o]));
export const optionOf = (key: string): HubOption | undefined => byKey.get(key);

/** Is this a legal value for the option? "" (reset) always is. Returns the refusal in words, or "". */
export function validate(o: HubOption, v: string): string {
  if (v === "") return "";
  if (o.type === "number") {
    const n = Number(v);
    if (!Number.isFinite(n)) return `${o.label}: a number, please`;
    if (o.min !== undefined && n < o.min) return `${o.label}: at least ${o.min}`;
    if (o.max !== undefined && n > o.max) return `${o.label}: at most ${o.max}`;
  }
  if (o.type === "choice" && !(o.choices ?? []).some(([c]) => c === v)) return `${o.label}: not one of the choices`;
  if (o.type === "bool" && !((o.choices?.[0] ?? []) as string[]).includes(v)) return `${o.label}: on or off`;
  if (o.type === "text" && v.length > 200) return `${o.label}: too long`;
  return "";
}

// ── Saving ───────────────────────────────────────────────────────────────────────────────────────────────────────────
export const settingsFile = (dir = LOCAL_DATA_DIR): string => path.join(dir, "hub-settings.json");
interface Saved { values: Record<string, string>; changed: Record<string, { at: string; by: string }> }
export function readSaved(file = settingsFile()): Saved {
  try {
    const j = JSON.parse(fs.readFileSync(file, "utf8"));
    const values: Record<string, string> = {};
    for (const [k, v] of Object.entries(j?.values ?? {})) if (byKey.has(k) && typeof v === "string") values[k] = v;
    return { values, changed: j?.changed ?? {} };
  } catch { return { values: {}, changed: {} }; }
}
function writeSaved(s: Saved, file = settingsFile()): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2));
  fs.renameSync(tmp, file);
}

/** What hub.env / the shell gave each option's env name, before a saved value was written over it. */
const envOriginal = new Map<string, string | undefined>();
function setEnv(o: HubOption, v: string | undefined): void {
  if (!o.env) return;
  if (!envOriginal.has(o.env)) envOriginal.set(o.env, process.env[o.env]);
  if (v === undefined) { const orig = envOriginal.get(o.env); if (orig === undefined) delete process.env[o.env]; else process.env[o.env] = orig; }
  else process.env[o.env] = v;
}

/** Start-up: SETTINGS WIN — every saved value is written over hub.env before any module reads it. Returns the keys applied. */
export function applySavedSettings(file = settingsFile()): string[] {
  const s = readSaved(file);
  for (const [k, v] of Object.entries(s.values)) setEnv(byKey.get(k)!, v);
  return Object.keys(s.values);
}

export interface SettingRow extends HubOption {
  value: string; source: "default" | "hub.env" | "saved"; envValue?: string; changedAt?: string; changedBy?: string;
}
/** Every option with the value in force and where it came from. */
export function settingsRows(file = settingsFile()): SettingRow[] {
  const s = readSaved(file);
  return OPTIONS.map(o => {
    const env = o.env ? (envOriginal.has(o.env) ? envOriginal.get(o.env) : process.env[o.env]) : undefined;
    const saved = s.values[o.key];
    const value = saved ?? env ?? o.def;
    const ch = s.changed[o.key];
    return { ...o, value, source: saved !== undefined ? "saved" : env !== undefined ? "hub.env" : "default",
      ...(env !== undefined ? { envValue: env } : {}), ...(ch ? { changedAt: ch.at, changedBy: ch.by } : {}) };
  });
}
export const readOnlyRows = () => READ_ONLY_KEYS.map(([k, why]) => ({ key: k, why, value: process.env[k] ?? "" }));

/**
 * Save one option ("" with reset ⇒ back to hub.env / the default). A guarded (Sends) option needs `confirmed` (the page's
 * Hold to confirm). Returns the refusal in words, or null.
 */
export function saveSetting(key: string, value: string | null, o: { by: string; confirmed?: boolean; file?: string; now?: () => Date }): string | null {
  const opt = byKey.get(key);
  if (!opt) return `Unknown option: ${key}`;
  if (opt.guarded && !o.confirmed) return `${opt.label} changes what is sent — hold to confirm`;
  if (value !== null) { const no = validate(opt, String(value)); if (no) return no; }
  const file = o.file ?? settingsFile();
  const s = readSaved(file);
  if (value === null) { delete s.values[key]; setEnv(opt, undefined); }
  else { s.values[key] = String(value); setEnv(opt, String(value)); }
  s.changed[key] = { at: (o.now ?? (() => new Date()))().toISOString(), by: o.by };
  writeSaved(s, file);
  return null;
}
/** Test seam: forget what the env held before. */
export function resetSettingsEnv(): void {
  for (const [k, v] of envOriginal) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  envOriginal.clear();
}

// ── Routes ───────────────────────────────────────────────────────────────────────────────────────────────────────────
import type { IncomingMessage, ServerResponse } from "http";
import { readBody, jsonRes } from "./shared";

/**
 * GET /settings — every option with its value and source, the groups, the read-only keys.
 * POST /settings {key, value | null (reset), confirmed?} — save one option. A read-only viewer never reaches it (the hub
 * refuses every non-GET for them before any module). Logged with the operator's name.
 */
export function createSettingsModule(operator: () => string, log: (t: string) => void = t => console.log(`  [settings] ${t}`)) {
  return {
    async handleRoute(method: string, pathname: string, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
      if (method === "GET" && pathname === "/settings") {
        const rows = settingsRows();
        jsonRes(res, 200, { groups: GROUPS, rows, readOnly: readOnlyRows(), file: settingsFile(),
          changed: rows.filter(r => r.source === "saved" && r.value !== r.def).length });
        return true;
      }
      if (method === "POST" && pathname === "/settings") {
        let b: Record<string, unknown> = {};
        try { b = (await readBody(req)) as Record<string, unknown>; } catch { /* empty */ }
        const key = String(b.key ?? ""), value = b.value === null || b.value === undefined ? null : String(b.value);
        const by = operator() || "this PC";
        const no = saveSetting(key, value, { by, confirmed: b.confirmed === true });
        if (no) { jsonRes(res, 400, { error: no }); return true; }
        const o = optionOf(key)!;
        log(`${by} set ${o.label} → ${value === null ? "(reset)" : value === "" ? "(blank)" : value}${o.applies === "restart" ? " — applies after a restart" : ""}`);
        jsonRes(res, 200, { ok: true, row: settingsRows().find(r => r.key === key) });
        return true;
      }
      return false;
    },
  };
}
