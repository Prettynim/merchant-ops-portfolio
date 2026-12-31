/**
 * tools/modules/escalation.ts — an Engineering error from Who Fixes It, escalated to ADO and a Teams channel
 * (2026-12-24, ops: "i planned to escalation to create the ADO or update on specific Team Channel as automated").
 *
 * Decisions (ops, 2026-12-24): BOTH targets — one ADO work item per error (the record) and a Teams post that links
 * it (the ping) · REVIEW THEN SEND — the hub drafts, a person reads the draft and presses send (the review-token
 * rule every portal write follows, fix-review.ts) · the same error again ⇒ a COMMENT on the existing work item,
 * never a duplicate · sign-in from hub.env: an ADO PAT (Work Items read & write) and a Teams Workflows webhook URL.
 *
 * Pure apart from `sendEscalation` (fetch injected) and the store file (path injected), so the rules are testable
 * without a server, ADO or Teams. Nothing here reads hub.env itself: `escalationConfig(env)` does, once per call.
 *
 * A merchant that dropped off an escalated error is never called RESOLVED unless THIS pull read it (§0, §7c):
 * one not read (another part, left the pull) is "not read in this pull — UNKNOWN".
 */
import * as fs from "fs";
import * as path from "path";
import { createHash } from "crypto";
import type { WhoRow } from "./who-fixes";

export interface EscalationConfig {
  ado: { org: string; project: string; pat: string; type: string; area: string; tags: string } | null;
  teams: { url: string } | null;
  /** hub.env keys still missing, in words — the panel says what to set. */
  missing: string[];
}

/** hub.env → config. A half-set target is OFF and named in `missing`, never half-sent. */
export function escalationConfig(env: NodeJS.ProcessEnv = process.env): EscalationConfig {
  const v = (k: string) => String(env[k] ?? "").trim();
  const missing: string[] = [];
  const adoKeys = ["ESCALATE_ADO_ORG", "ESCALATE_ADO_PROJECT", "ESCALATE_ADO_PAT"];
  const adoUnset = adoKeys.filter(k => !v(k));
  if (adoUnset.length) missing.push(...adoUnset);
  if (!v("ESCALATE_TEAMS_WEBHOOK")) missing.push("ESCALATE_TEAMS_WEBHOOK");
  return {
    ado: adoUnset.length ? null : { org: v("ESCALATE_ADO_ORG"), project: v("ESCALATE_ADO_PROJECT"), pat: v("ESCALATE_ADO_PAT"),
      type: v("ESCALATE_ADO_TYPE") || "Bug", area: v("ESCALATE_ADO_AREA"), tags: v("ESCALATE_ADO_TAGS") || "Merchant Issue Detection" },
    teams: v("ESCALATE_TEAMS_WEBHOOK") ? { url: v("ESCALATE_TEAMS_WEBHOOK") } : null,
    missing,
  };
}

/** What was sent for one error — kept so the next pull comments instead of duplicating. */
export interface EscalationRecord {
  key: string; title: string; contact: string; signature: string;
  adoId?: number; adoUrl?: string;
  firstAt: string; lastAt: string; sends: number;
  /** adIDs as of the last send (the next diff is against these). */
  adIDs: string[];
}
export type EscalationStore = Record<string, EscalationRecord>;

export function loadEscalations(file: string): EscalationStore {
  try { const j = JSON.parse(fs.readFileSync(file, "utf8")); return j && typeof j === "object" && !Array.isArray(j) ? j : {}; }
  catch { return {}; }
}
export function saveEscalations(file: string, store: EscalationStore): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2));
  fs.renameSync(tmp, file);
}

/** One error = one key: the contact + the normalised signature (the Error Catalog's), stable across pulls. */
export function escalationKey(r: Pick<WhoRow, "contact" | "signature">): string {
  return createHash("sha1").update(`${r.contact}\n${r.signature}`).digest("hex").slice(0, 12);
}

export interface EscalationDraft {
  key: string;
  mode: "create" | "update";
  contact: string;
  signature: string;
  title: string;
  /** Plain text: the ADO description (create) or comment (update), and what the review shows. */
  body: string;
  /** The short Teams line (the post links the work item). */
  teams: string;
  merchants: number;
  adIDs: string[];
  added: string[];
  /** Were on the last send, read in THIS pull, and the error is gone. */
  cleared: string[];
  /** Were on the last send, NOT read in this pull — UNKNOWN, never cleared. */
  notRead: string[];
  adoId?: number; adoUrl?: string;
  /** Nothing changed since the last send — the draft is shown but the send is refused. */
  unchanged: boolean;
}

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
const states = (b: Record<string, number>) => Object.entries(b).sort((a, c) => c[1] - a[1]).map(([s, n]) => `${s} ${n}`).join(" · ");
const LIST_MAX = 500;
const list = (ids: string[]) => ids.slice(0, LIST_MAX).join("\n") + (ids.length > LIST_MAX ? `\n… and ${ids.length - LIST_MAX} more` : "");

/**
 * Drafts for the ENGINEERING rows only (the error is ours; Undecided needs a person's call first, §1 REVIEW).
 * `read` = every adID this pull read (lower case) — what may be called cleared.
 */
export function escalationDrafts(rows: WhoRow[], store: EscalationStore, read: Set<string>, population: string): EscalationDraft[] {
  return rows.filter(r => r.who === "engineering" && r.adIDs.length).map(r => {
    const key = escalationKey(r);
    const prev = store[key];
    const now = new Set(r.adIDs.map(a => a.toLowerCase()));
    const before = new Set((prev?.adIDs ?? []).map(a => a.toLowerCase()));
    const added = prev ? r.adIDs.filter(a => !before.has(a.toLowerCase())) : [];
    const gone = (prev?.adIDs ?? []).filter(a => !now.has(a.toLowerCase()));
    const cleared = gone.filter(a => read.has(a.toLowerCase()));
    const notRead = gone.filter(a => !read.has(a.toLowerCase()));
    const steps = r.steps.join(" · ");
    const title = `[Merchant Issue Detection] ${steps}: ${r.signature}`.slice(0, 250);
    const head = [
      `Error (normalised): ${r.signature}`,
      `Error (verbatim sample): ${r.sample}`,
      `Step: ${steps}`,
      `Merchants: ${r.merchants} (${states(r.byState)})`,
      `Owner: ${r.contact}`,
      `Help needed: ${r.help}`,
      `Read from: ${population} — a pull may cover part of the population; the real count can be higher.`,
    ];
    const body = prev
      ? [`UPDATE — ${plural(r.merchants, "merchant")} now (last sent: ${prev.adIDs.length}, ${prev.lastAt.slice(0, 10)})`,
         `New since then: ${added.length} · error gone (read in this pull): ${cleared.length} · not read in this pull (UNKNOWN, not resolved): ${notRead.length}`,
         "", ...head,
         ...(added.length ? ["", "New adIDs:", list(added)] : []),
         ...(cleared.length ? ["", "Error gone (read in this pull):", list(cleared)] : []),
         ...(notRead.length ? ["", "Not read in this pull (UNKNOWN):", list(notRead)] : []),
        ].join("\n")
      : [...head, "", "A retrigger fails the same way until this is fixed on our side, so these merchants are held.", "", "adIDs:", list(r.adIDs)].join("\n");
    const teams = prev
      ? `Update: ${steps} — ${r.signature} · ${plural(r.merchants, "merchant")} (+${added.length} new, ${cleared.length} cleared) · owner ${r.contact}`
      : `New escalation: ${steps} — ${r.signature} · ${plural(r.merchants, "merchant")} · owner ${r.contact}`;
    return { key, mode: prev ? "update" : "create", contact: r.contact, signature: r.signature, title, body, teams, merchants: r.merchants, adIDs: r.adIDs,
      added, cleared, notRead, adoId: prev?.adoId, adoUrl: prev?.adoUrl,
      unchanged: !!prev && !added.length && !gone.length && prev.adIDs.length === r.adIDs.length };
  });
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const asHtml = (s: string) => `<div>${esc(s).replace(/\n/g, "<br/>")}</div>`;
const auth = (pat: string) => "Basic " + Buffer.from(":" + pat).toString("base64");

export interface HttpReq { url: string; method: string; headers: Record<string, string>; body: string }

/** The ADO request: a new work item (create) or a comment on the one already filed (update). */
export function adoRequest(d: EscalationDraft, ado: NonNullable<EscalationConfig["ado"]>): HttpReq {
  const base = `https://example.invalid)}/${encodeURIComponent(ado.project)}/_apis/wit`;
  if (d.mode === "update" && d.adoId) {
    return { url: `${base}/workItems/${d.adoId}/comments?api-version=7.1-preview.4`, method: "POST",
      headers: { Authorization: auth(ado.pat), "Content-Type": "application/json" }, body: JSON.stringify({ text: asHtml(d.body) }) };
  }
  const ops: Array<{ op: string; path: string; value: string }> = [
    { op: "add", path: "/fields/System.Title", value: d.title },
    { op: "add", path: "/fields/System.Description", value: asHtml(d.body) },
    { op: "add", path: "/fields/System.Tags", value: ado.tags },
  ];
  // A Bug shows Repro Steps, not Description; the field exists on Bug only (another type refuses it).
  if (/^bug$/i.test(ado.type)) ops.push({ op: "add", path: "/fields/.VSTS.TCM.ReproSteps", value: asHtml(d.body) });
  if (ado.area) ops.push({ op: "add", path: "/fields/System.AreaPath", value: ado.area });
  return { url: `${base}/workitems/$${encodeURIComponent(ado.type)}?api-version=7.1`, method: "POST",
    headers: { Authorization: auth(ado.pat), "Content-Type": "application/json-patch+json" }, body: JSON.stringify(ops) };
}

/** The Teams Workflows webhook body: one Adaptive Card, linking the work item when there is one. */
export function teamsRequest(d: EscalationDraft, url: string, adoUrl?: string): HttpReq {
  const card = {
    $schema: "https://example.invalid", type: "AdaptiveCard", version: "1.4",
    body: [
      { type: "TextBlock", weight: "Bolder", wrap: true, text: d.mode === "update" ? "Escalation update" : "New escalation" },
      { type: "TextBlock", wrap: true, text: d.teams },
    ],
    ...(adoUrl ? { actions: [{ type: "Action.OpenUrl", title: "Open the work item", url: adoUrl }] } : {}),
  };
  return { url, method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "message", attachments: [{ contentType: "application/vnd..card.adaptive", content: card }] }) };
}

export interface EscalationResult { key: string; ado: string; teams: string; adoId?: number; adoUrl?: string; ok: boolean }
type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string }) =>
  Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

/**
 * Send one reviewed draft: ADO first (its link goes into the Teams post), then Teams. Each target says what
 * happened in words; a target not configured reads NOT SENT with the hub.env key to set. The store is updated
 * only when ADO (the record) answered OK — a Teams-only failure keeps the record, so the next pull comments.
 */
export async function sendEscalation(d: EscalationDraft, cfg: EscalationConfig, store: EscalationStore, fetchFn: FetchLike,
                                     now = new Date()): Promise<EscalationResult> {
  const r: EscalationResult = { key: d.key, ado: "", teams: "", adoId: d.adoId, adoUrl: d.adoUrl, ok: false };
  if (!cfg.ado) r.ado = "NOT SENT — set ESCALATE_ADO_ORG, ESCALATE_ADO_PROJECT and ESCALATE_ADO_PAT in hub.env";
  else {
    const q = adoRequest(d, cfg.ado);
    try {
      const res = await fetchFn(q.url, q);
      const txt = await res.text();
      if (!res.ok) r.ado = `FAILED — HTTP ${res.status}: ${txt.slice(0, 300)}`;
      else if (d.mode === "update" && d.adoId) { r.ado = `commented on #${d.adoId}`; r.ok = true; }
      else {
        let j: { id?: number; _links?: { html?: { href?: string } } } = {};
        try { j = JSON.parse(txt); } catch { /* keep {} */ }
        if (typeof j.id !== "number") r.ado = `UNKNOWN — HTTP ${res.status} but no work item id in the answer`;
        else {
          r.adoId = j.id;
          r.adoUrl = j._links?.html?.href || `https://example.invalid)}/${encodeURIComponent(cfg.ado.project)}/_workitems/edit/${j.id}`;
          r.ado = `created #${j.id}`; r.ok = true;
        }
      }
    } catch (e) { r.ado = `FAILED — ${String((e as Error)?.message || e)}`; }
  }
  if (!cfg.teams) r.teams = "NOT SENT — set ESCALATE_TEAMS_WEBHOOK in hub.env";
  else if (cfg.ado && !r.ok) r.teams = "NOT SENT — the ADO work item was not filed, so there is nothing to link";
  else {
    const q = teamsRequest(d, cfg.teams.url, r.adoUrl);
    try {
      const res = await fetchFn(q.url, q);
      r.teams = res.ok ? "posted" : `FAILED — HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`;
      if (!cfg.ado) r.ok = res.ok;
    } catch (e) { r.teams = `FAILED — ${String((e as Error)?.message || e)}`; }
  }
  // Recorded when the record target answered (ADO; Teams when ADO is not set up) — the next pull comments on it.
  if (r.ok) {
    const at = now.toISOString();
    const prev = store[d.key];
    store[d.key] = { key: d.key, title: d.title, contact: d.contact, signature: d.signature,
      adoId: r.adoId, adoUrl: r.adoUrl, firstAt: prev?.firstAt ?? at, lastAt: at, sends: (prev?.sends ?? 0) + 1, adIDs: d.adIDs };
  }
  return r;
}
