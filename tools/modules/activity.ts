/**
 * tools/modules/activity.ts — 2026-12-18 (second UX review, ops: "make sure it explained while run any progress or
 * processed"). The dock read "A pull is running — live_list" with a bar fixed at 50%, and nothing said what a finished
 * run did.
 *
 * ONE progress model for a pull and everything it starts (index run, storefront checks), built from the events the
 * hub already sends — no new reads. PURE reducer: `nextActivity(prev, event, now)`.
 *   running  — Step k of N · plain phrase · n / N · ETA · Now · Next
 *   finished — a one-line summary that STAYS until the next run, plus what to do next (or what failed and how to fix it)
 * A step whose count is unknown shows no bar fill and no ETA — never a guessed percentage (§0).
 */

export interface ActivityStep { key: string; label: string; next: string }
/** The order a pull walks. A step that does not happen (e.g. webhooks skipped) is simply never entered. */
export const RUN_STEPS: readonly ActivityStep[] = [
  { key: "list",      label: "Listing the merchants (list pages only)",          next: "read each merchant's readiness" },
  { key: "readiness", label: "Reading each merchant's readiness",                next: "sort the merchants into scope" },
  { key: "scope",     label: "Sorting into scope (state · eligibility · safety)", next: "read each merchant's onboarding (index run)" },
  { key: "index",     label: "Reading each merchant's onboarding (index run)",    next: "check webhooks, then build Today" },
  { key: "webhooks",  label: "Checking webhooks, one merchant at a time",         next: "build Today, then check storefronts" },
  { key: "probe",     label: "Checking storefronts in a browser (read only)",     next: "Today reloads with the answers" },
];

export type ActivityState = "running" | "done" | "failed" | "cancelled";
export interface Activity {
  title: string;
  /** Reads only — a pull never writes to the portal. Said on the card. */
  writes: false;
  state: ActivityState;
  stepKey: string;
  stepNo: number;           // 1-based
  steps: number;
  label: string;
  done: number | null;
  total: number | null;
  /** Percent of THIS step; null when the count is unknown. */
  pct: number | null;
  etaSec: number | null;
  next: string;
  startedAt: number;
  stepStartedAt: number;
  /** What the storefront sweep is on, e.g. "JS Unknown". */
  detail?: string;
  /** Finished: one line that stays on the dock and Today until the next run. */
  summary?: string;
  /** Finished with a problem: the one thing to do about it. */
  action?: string;
  endedAt?: number;
}

/** The subset of an SSE payload the reducer reads. */
export interface ActivityEvent {
  type: string;
  loaded?: number; total?: number; done?: number | unknown[]; index?: number;
  running?: boolean; step?: string;
  fatal?: boolean; message?: string;
  dataset?: string; label?: string;
  stats?: Record<string, unknown>;
  inScope?: number;
  summary?: string;
}

const stepOf = (key: string) => Math.max(0, RUN_STEPS.findIndex(s => s.key === key));
const fmt = (n: number) => n.toLocaleString("en-US");

/** Seconds left for this step from its own rate; null until there is a rate to go by (≥ 3 done, ≥ 5 s in). */
export function etaOf(done: number | null, total: number | null, stepStartedAt: number, now: number): number | null {
  if (done == null || total == null || done < 3 || done >= total) return null;
  const sec = (now - stepStartedAt) / 1000;
  if (sec < 5) return null;
  return Math.round((total - done) / (done / sec));
}
/** "about 2 min" / "under a minute" / "". */
export function etaText(sec: number | null): string {
  if (sec == null) return "";
  if (sec < 60) return "under a minute";
  const m = Math.round(sec / 60);
  return m < 60 ? `about ${m} min` : `about ${Math.floor(m / 60)} h ${m % 60} min`;
}

/** Why a failed run failed, in one sentence a person can act on. */
export function failureAction(message: string): string {
  if (/debugging port|connectOverCDP|9222|attach/i.test(message)) return "The debug Chrome is not running or not reachable — open Run › Run today's pull, start Chrome there, sign in to MerchantPortal, then run again.";
  if (/sign.?in|401|login/i.test(message)) return "MerchantPortal is not signed in — sign in in the debug Chrome, then run again.";
  if (/incomplete|empty/i.test(message)) return "The list came back short — nothing was loaded (a short list would read as merchants leaving). Run again.";
  if (/gemini|glic/i.test(message)) return "Gemini in Chrome is blocking the attach — restart the debug Chrome from Run › Run today's pull.";
  return "Open the Log for the full message, then run again.";
}

function enter(prev: Activity | null, key: string, now: number, title: string): Activity {
  const k = stepOf(key);
  const same = prev && prev.state === "running" && prev.stepKey === key;
  return {
    title, writes: false, state: "running", stepKey: key, stepNo: k + 1, steps: RUN_STEPS.length, label: RUN_STEPS[k].label,
    done: same ? prev!.done : null, total: same ? prev!.total : null, pct: same ? prev!.pct : null, etaSec: null,
    next: RUN_STEPS[k].next, startedAt: prev && prev.state === "running" ? prev.startedAt : now,
    stepStartedAt: same ? prev!.stepStartedAt : now,
  };
}
function counted(a: Activity, done: number | null, total: number | null, now: number): Activity {
  const pct = done != null && total ? Math.min(100, Math.round(done / total * 100)) : null;
  return { ...a, done, total, pct, etaSec: etaOf(done, total, a.stepStartedAt, now) };
}

/**
 * The next activity after one hub event. Events it does not know leave it unchanged. `title` names the run
 * (e.g. "MCP Only pull"); kept from the previous activity when not given.
 */
export function nextActivity(prev: Activity | null, ev: ActivityEvent, now = Date.now(), title?: string): Activity | null {
  const t = title ?? prev?.title ?? "Pull";
  switch (ev.type) {
    case "live_list":
      return counted(enter(prev, "list", now, t), ev.loaded ?? null, ev.total ?? null, now);
    case "live_progress":
      return counted(enter(prev, "readiness", now, t), typeof ev.done === "number" ? ev.done : null, ev.total ?? null, now);
    case "parsed":
      return { ...enter(prev, "scope", now, t), done: null, total: null, pct: 100,
        detail: ev.inScope != null ? `${fmt(ev.inScope)} in scope` : undefined };
    case "index_row":
      return counted(enter(prev, "index", now, t), ev.index ?? null, ev.total ?? null, now);
    case "webhook_progress":
      return counted(enter(prev, "webhooks", now, t), typeof ev.done === "number" ? ev.done : null, ev.total ?? null, now);
    case "auto_probe": {
      if (ev.running) return { ...enter(prev, "probe", now, t), detail: ev.step || "starting", done: Array.isArray(ev.done) ? ev.done.length : null, total: null, pct: null };
      // The sweep ended: the summary the index run left, plus what each check found.
      const found = Array.isArray(ev.done) && ev.done.length ? ` · storefronts: ${(ev.done as unknown[]).map(String).join(" · ")}` : "";
      return prev ? { ...prev, state: "done", pct: 100, etaSec: null, endedAt: now, summary: `${prev.summary ?? `${t} finished`}${found}`, next: "Today is up to date — review the cards" } : prev;
    }
    case "index_done":
      return { ...(prev ?? enter(null, "index", now, t)), state: "done", pct: 100, etaSec: null, endedAt: now,
        summary: ev.summary ?? `${t} finished`, next: "Storefront checks start by themselves (read only); Today is ready to review" };
    case "index_cancelled":
      return { ...(prev ?? enter(null, "index", now, t)), state: "cancelled", etaSec: null, endedAt: now,
        summary: `${t} cancelled — what was not read stays UNKNOWN, never clean`, action: "Run the pull again when you are ready." };
    case "error":
      // Every "error" the pull / index run sends ends it; outside a run only a fatal one is a failure.
      if (!ev.fatal && prev?.state !== "running") return prev;
      return { ...(prev ?? enter(null, "list", now, t)), state: "failed", etaSec: null, endedAt: now,
        summary: `${t} failed — ${String(ev.message ?? "no message").slice(0, 240)}`, action: failureAction(String(ev.message ?? "")) };
    default:
      return prev;
  }
}

/** The dock's one line for an activity. */
export function activityLine(a: Activity): string {
  if (a.state !== "running") return a.summary ?? a.title;
  const count = a.done != null && a.total != null ? ` · ${fmt(a.done)} / ${fmt(a.total)}` : a.done != null ? ` · ${fmt(a.done)}` : "";
  const eta = etaText(a.etaSec);
  return `${a.title} (reads only) · Step ${a.stepNo} of ${a.steps}: ${a.label}${a.detail ? ` — ${a.detail}` : ""}${count}${eta ? ` · ${eta} left` : ""} · Next: ${a.next}`;
}

/**
 * The dock in two short lines plus the whole card (2026-12-18, ops: "Progress bar can truncate all of texts"). One long
 * sentence was clamped to two lines, so the count / ETA at its end was cut first. head = what is running and where
 * (never cut on a wide screen) · sub = what it is doing now, with the count and time left FIRST · rows = every field,
 * shown in full when the dock is opened. Same facts as activityLine — nothing new is claimed.
 */
export interface DockParts { head: string; sub: string; rows: [string, string][] }
const hhmmOf = (ms: number | undefined) => (ms ? new Date(ms).toTimeString().slice(0, 5) : "");
export function activityParts(a: Activity): DockParts {
  const count = a.done != null && a.total != null ? `${fmt(a.done)} / ${fmt(a.total)}` : a.done != null ? fmt(a.done) : "";
  const eta = etaText(a.etaSec);
  if (a.state === "running") {
    const rows: [string, string][] = [["Run", `${a.title} — reads only, nothing is written`], ["Step", `${a.stepNo} of ${a.steps}: ${a.label}`]];
    if (a.detail) rows.push(["On", a.detail]);
    rows.push(["Progress", count ? `${count}${a.pct != null ? ` (${a.pct}%)` : ""}` : "count not known yet — the bar moves, no percent is made up"]);
    if (eta) rows.push(["Time left", eta]);
    rows.push(["Next", a.next], ["Started", hhmmOf(a.startedAt)]);
    return { head: `${a.title} · Step ${a.stepNo} of ${a.steps}`, sub: [count, eta && `${eta} left`, a.detail || a.label].filter(Boolean).join(" · "), rows };
  }
  const word = a.state === "done" ? "finished" : a.state === "failed" ? "FAILED" : "cancelled";
  const rows: [string, string][] = [["Run", `${a.title} — ${word}${a.endedAt ? ` at ${hhmmOf(a.endedAt)}` : ""}`]];
  if (a.summary) rows.push(["Result", a.summary]);
  if (a.action) rows.push(["To do", a.action]);
  return { head: a.summary ?? `${a.title} ${word}`, sub: a.action ?? `${a.title} ${word}${a.endedAt ? ` ${hhmmOf(a.endedAt)}` : ""}`, rows };
}
export function checkParts(t: CheckTask): DockParts {
  if (t.state === "running") return { head: `${t.title} · running since ${hhmmOf(t.startedAt)}`,
    sub: `${t.done != null && t.total != null ? `${fmt(t.done)} of ${fmt(t.total)} done · ` : t.total == null ? "" : `${fmt(t.total)} · `}reads only — the answer shows here when it ends`,
    rows: [["Check", `${t.title} — reads only`], ["Covers", t.total == null ? "not known" : fmt(t.total)], ...(t.done != null ? [["Done", fmt(t.done)] as [string, string]] : []), ["Started", hhmmOf(t.startedAt)]] };
  const rows: [string, string][] = [["Check", `${t.title} — ${t.state === "failed" ? "FAILED" : "finished"}${t.endedAt ? ` at ${hhmmOf(t.endedAt)}` : ""}`]];
  if (t.summary) rows.push(["Result", t.summary]);
  if (t.action) rows.push(["To do", t.action]);
  return { head: `${t.title}: ${t.summary ?? (t.state === "failed" ? "failed" : "finished")}`, sub: t.action ?? "", rows };
}

/** Storefront answers in words: "2 down · 5 up · 1 to review · 3 not checked (UNKNOWN)". */
export function probeTally(verdicts: Iterable<string> | null, targets: number): string {
  if (verdicts == null) return `${targets} not checked (UNKNOWN)`;
  let down = 0, up = 0, review = 0, n = 0;
  for (const v of verdicts) { n++; if (v === "INACCESSIBLE") down++; else if (v === "ACCESSIBLE") up++; else review++; }
  const parts = [`${down} down`, `${up} up`, `${review} to review`];
  if (targets > n) parts.push(`${targets - n} not checked (UNKNOWN)`);
  return parts.join(" · ");
}

// ── Checks a person starts after a run (2026-12-18 UX review: "Re-read, manual probe and DONE check report only in the
//    Log"). One small model beside the run's: it never overwrites the run's summary, and it says what it found. ──
export type CheckKind = "reread" | "done_check" | "store_suspects" | "js_unknown" | "closed_safety" | "store_check";
export const CHECK_TITLES: Record<CheckKind, string> = {
  reread: "Re-read", done_check: "DONE check", store_suspects: "Storefront check — store suspects", js_unknown: "Storefront check — JS Unknown",
  closed_safety: "Storefront check — Closed* Blocked on Safety", store_check: "Storefront check — 12+ webhook topics",
};
export interface CheckTask {
  kind: CheckKind; title: string; state: "running" | "done" | "failed";
  /** Merchants / storefronts it covers; null = not known. */
  total: number | null;
  /** How many it has answered so far (2026-12-19: a 59-store check read "running" for 35 min with no count). */
  done?: number;
  startedAt: number; endedAt?: number;
  /** Finished: what it found, in words. Failed: why. */
  summary?: string;
  /** What to do next (finished) or about it (failed). */
  action?: string;
}
export function checkStart(kind: CheckKind, total: number | null, now = Date.now()): CheckTask {
  return { kind, title: CHECK_TITLES[kind], state: "running", total, startedAt: now };
}
export function checkEnd(t: CheckTask, ok: boolean, summary: string, action = "", now = Date.now()): CheckTask {
  return { ...t, state: ok ? "done" : "failed", endedAt: now, summary, ...(action ? { action } : {}) };
}
/** The dock's line for a check. */
export function checkLine(t: CheckTask): string {
  if (t.state === "running") return `${t.title} (reads only) · ${t.done != null && t.total != null ? `${fmt(t.done)} of ${fmt(t.total)} done · ` : t.total == null ? "" : `${fmt(t.total)} · `}running since ${new Date(t.startedAt).toTimeString().slice(0, 5)} — the answer shows here when it ends`;
  return `${t.title}: ${t.summary ?? (t.state === "failed" ? "failed" : "finished")}${t.action ? ` — ${t.action}` : ""}`;
}
/**
 * Which one the dock shows: a running run wins; then a running check; then whichever of the two ended LAST.
 * The run's own summary is never replaced — it comes back as soon as it is the newer of the two.
 */
export function dockSource(a: Pick<Activity, "state" | "endedAt"> | null, t: Pick<CheckTask, "state" | "endedAt"> | null): "activity" | "check" | null {
  if (a?.state === "running") return "activity";
  if (t?.state === "running") return "check";
  if (!t) return a ? "activity" : null;
  if (!a) return "check";
  return (t.endedAt ?? 0) > (a.endedAt ?? 0) ? "check" : "activity";
}
