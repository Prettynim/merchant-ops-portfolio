/**
 * tools/modules/fix-preonb.ts — PR E (2026-12-10): the ✅ Fix Queue's ③ PRE-ONBOARDING CHECK,
 * the same three moves the portal page makes (New job → choose .txt → upload → submit), each
 * one a separate human approval:
 *
 *   1. UPLOAD  — re-read every ticked merchant's state; only those still in Blocked on Safety go
 *                in the .txt (one adID per line) → `POST /portal-api/upload_dataset` (multipart `file`)
 *                → the portal answers `{ path }`. Nothing runs yet.
 *   2. SUBMIT  — a second approval: `POST /portal-api/submit_job {job_name:"pre_onboarding_check",
 *                job_args:{txt_file_path, use_light_mode}}`. The job id is taken from the answer,
 *                else from `GET /portal-api/jobs` (newest pre_onboarding_check created after the submit).
 *   3. RESULTS — read-only: `GET /portal-api/store-analyzer/pre-onboarding/results?job_id&page&page_size`.
 *                An adID the results do not list is PENDING / UNKNOWN, never "passed".
 *
 * The portal calls are INJECTED (`PreDeps`) so the gates are testable without a browser.
 */
import { PORTAL_BASE } from "./portal-host";
import { errorText } from "./shared";

const BASE = PORTAL_BASE.replace(/\/$/, "");
export const UPLOAD_API = `${BASE}/portal-api/upload_dataset`;
export const SUBMIT_JOB_API = `${BASE}/portal-api/submit_job`;
export const JOBS_API = `${BASE}/portal-api/jobs`;
export const PRE_RESULTS_API = `${BASE}/portal-api/store-analyzer/pre-onboarding/results`;
export const PRE_SUMMARY_API = `${BASE}/portal-api/store-analyzer/pre-onboarding/summary`;
export const PRE_JOB_NAME = "pre_onboarding_check";
export const PRE_BATCH_MAX = 200;
/** The state a PRE-ONBOARDING CHECK recommendation is made from (§7j). */
export const PRE_FROM_STATE = "Blocked on Safety";

export interface PreRow {
  adID: string; stateBefore: string; included: boolean; why: string; result?: Record<string, unknown>;
  /** After a results read: the analysis result is in · still PENDING · the portal did not accept this shop. */
  status?: "result" | "pending" | "not accepted";
}
/** The store analyzer's own progress for the job (summary endpoint); null = unread. */
export interface PreProgress { submitted: number; processed: number; pending: number; counts: Record<string, number> }
export interface PreJob {
  id: string; at: string; fileName: string; path: string; rows: PreRow[];
  /** uploaded (waiting for Submit) · submitted · failed */
  phase: "uploading" | "uploaded" | "submitting" | "submitted" | "failed";
  lightMode: boolean; jobId: string; jobStatus: string; note: string; resultsAt: string;
  progress?: PreProgress | null;
}

export interface PreDeps {
  readStates(adIDs: string[]): Promise<Map<string, string>>;
  upload(fileName: string, content: string): Promise<{ ok: boolean; status: number; json: unknown }>;
  post(url: string, body: object): Promise<{ ok: boolean; status: number; json: unknown }>;
  getJson(url: string): Promise<unknown | null>;
  record(adID: string, action: string): void;
  log(text: string, cls?: "ok" | "err" | "info" | "warn"): void;
  now?(): number;
}

const norm = (s: string) => String(s ?? "").trim().toLowerCase();
/** The .txt the page expects: one adID per line. */
export const preTxt = (ids: string[]): string => ids.join("\n") + "\n";

/** Step 1 — re-read, write the .txt of the still-valid ids, upload it. Nothing runs. */
export async function uploadPreList(ids: string[], d: PreDeps, lightMode = false): Promise<PreJob> {
  const t = d.now?.() ?? Date.now();
  const fileName = `pre-onboarding-${new Date(t).toISOString().slice(0, 19).replace(/[:T]/g, "-")}.txt`;
  const job: PreJob = { id: `pre-${t}`, at: new Date(t).toISOString(), fileName, path: "", rows: [], phase: "uploading",
    lightMode, jobId: "", jobStatus: "", note: "", resultsAt: "" };
  if (!ids.length) { job.phase = "failed"; job.note = "No merchant ticked"; return job; }
  if (ids.length > PRE_BATCH_MAX) { job.phase = "failed"; job.note = `At most ${PRE_BATCH_MAX} per job (${ids.length} ticked)`; return job; }

  const states = await d.readStates(ids);
  job.rows = ids.map(adID => {
    const s = states.get(norm(adID));
    if (s === undefined) return { adID, stateBefore: "", included: false, why: "State could not be re-read — UNKNOWN, left out" };
    if (norm(s) !== norm(PRE_FROM_STATE)) return { adID, stateBefore: s, included: false, why: `Now ${s || "(blank)"}, not ${PRE_FROM_STATE} — left out` };
    return { adID, stateBefore: s, included: true, why: "in the .txt" };
  });
  const keep = job.rows.filter(r => r.included).map(r => r.adID);
  if (!keep.length) { job.phase = "failed"; job.note = "No ticked merchant is still in Blocked on Safety — nothing uploaded"; return job; }

  const r = await d.upload(fileName, preTxt(keep)).catch(e => ({ ok: false, status: 0, json: { error: errorText(e) } }));
  const path = String((r.json as { path?: string })?.path ?? "");
  if (!r.ok || !path) {
    job.phase = "failed";
    job.note = `Upload failed — HTTP ${r.status}${(r.json as { error?: string })?.error ? ": " + (r.json as { error?: string }).error : path ? "" : " (no file path returned)"}`;
    return job;
  }
  job.path = path; job.phase = "uploaded";
  d.log(`Pre-onboarding: uploaded ${keep.length} adID(s) as ${fileName} — waiting for Submit`, "ok");
  return job;
}

/** The job id from submit_job's answer, if it carries one. */
function jobIdOf(json: unknown): string {
  const j = json as Record<string, unknown> | null;
  return String(j?.instanceId ?? j?.id ?? j?.job_id ?? j?.jobId ?? (j?.job as Record<string, unknown> | undefined)?.instanceId ?? "");
}

/** Step 2 — the second approval: submit the uploaded file as a pre_onboarding_check job. */
export async function submitPreJob(job: PreJob, d: PreDeps): Promise<PreJob> {
  // Already submitted / in flight: refuse WITHOUT overwriting the job's own note (its job id hint, etc.).
  if (job.phase === "submitted" || job.phase === "submitting") return job;
  if (job.phase !== "uploaded" || !job.path) { job.note = "Upload first — nothing to submit"; return job; }
  job.phase = "submitting";
  const before = d.now?.() ?? Date.now();
  const r = await d.post(SUBMIT_JOB_API, { job_name: PRE_JOB_NAME, job_args: { txt_file_path: job.path, use_light_mode: job.lightMode } })
    .catch(e => ({ ok: false, status: 0, json: { error: errorText(e) } }));
  if (!r.ok) {
    job.phase = "uploaded";   // the upload is still there — Submit can be retried
    job.note = `Submit failed — HTTP ${r.status}${(r.json as { error?: string })?.error ? ": " + (r.json as { error?: string }).error : ""}`;
    d.log(`Pre-onboarding submit: HTTP ${r.status}`, "err");
    return job;
  }
  job.phase = "submitted";
  for (const x of job.rows.filter(x => x.included)) d.record(x.adID, PRE_JOB_NAME);
  job.jobId = jobIdOf(r.json);
  if (!job.jobId) {
    // Not in the answer: the newest pre_onboarding_check job created at/after the submit.
    // The submit already went through: an unreadable list is a note, never a thrown error
    // (which would read as "submit failed" for a job that is running).
    const list = await d.getJson(JOBS_API).catch(() => null);
    const jobs = (Array.isArray(list) ? list : []) as { name?: string; instanceId?: string; createdTime?: string }[];
    const mine = jobs.filter(j => j.name === PRE_JOB_NAME && Date.parse(j.createdTime ?? "") >= before - 60_000)
      .sort((a, b) => Date.parse(b.createdTime ?? "") - Date.parse(a.createdTime ?? ""));
    job.jobId = String(mine[0]?.instanceId ?? "");
    if (!job.jobId) job.note = "Submitted, but the job id could not be found yet — open the Pre-Onboarding Check page, or refresh results later";
  }
  d.log(`Pre-onboarding: job submitted${job.jobId ? ` (${job.jobId})` : ""}`, "ok");
  return job;
}

/** Step 3 — read-only. Matches result rows back to the job's adIDs; an absent one stays PENDING. */
//
// Live test 2026-12-10: the job read `runtimeStatus: "Completed"` minutes after submit while the
// store analyzer still had the shop PENDING (summary: processed 0, pending 1) and results were
// empty. "Completed" is the SUBMISSION job (output.jobs[] = one store_analyzer_job_id per shop);
// the analysis is judged by the summary, never by that word.
/** Hours a job may sit with nothing processed before the panel says so (env PRE_STALE_HOURS). */
export const PRE_STALE_HOURS = Number(process.env.PRE_STALE_HOURS) > 0 ? Number(process.env.PRE_STALE_HOURS) : 6;

/** A pending analysis that has not moved for hours is named, never left reading like a fresh one
 *  (2026-12-11: a 12-10 job still read "0 of 1 processed" a day later). Age counts from the UPLOAD — the job
 *  records no submit time — and an undatable upload says nothing rather than guess. Still PENDING, never failed:
 *  whether it is stuck is the portal's to say. */
export function preStaleNote(job: Pick<PreJob, "at">, p: PreProgress, now = Date.now()): string {
  const t = Date.parse(job.at);
  if (!Number.isFinite(t) || p.processed > 0) return "";
  const h = (now - t) / 3_600_000;
  if (h < PRE_STALE_HOURS) return "";
  return ` — nothing processed ${h >= 48 ? `${Math.floor(h / 24)} days` : `${Math.floor(h)}h`} after the upload: check the job on the portal's pre-onboarding page (it may be stuck)`;
}

export async function readPreResults(job: PreJob, d: Pick<PreDeps, "getJson" | "now">, now?: number): Promise<PreJob> {
  const nowMs = now ?? d.now?.() ?? Date.now();   // the SAME clock the upload stamped job.at with
  if (!job.jobId) { job.note = "No job id yet — nothing to read"; return job; }
  const q = encodeURIComponent(job.jobId);
  const st = await d.getJson(`${JOBS_API}/${q}`) as Record<string, unknown> | null;
  const runtime = st ? String(st.runtimeStatus ?? st.status ?? st.state ?? "") : "";
  // Which shops the portal accepted, and their per-shop analyzer job ids.
  const subs = (((st?.output as Record<string, unknown> | undefined)?.jobs) ?? []) as { success?: boolean; shop_id?: string; store_analyzer_job_id?: string }[];
  const sub = new Map((Array.isArray(subs) ? subs : []).map(j => [norm(String(j?.shop_id ?? "")), j]));

  const sm = await d.getJson(`${PRE_SUMMARY_API}?job_id=${q}&total_submitted=${job.rows.filter(x => x.included).length}`) as Record<string, unknown> | null;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : NaN);
  job.progress = sm && Number.isFinite(num(sm.total_processed)) && Number.isFinite(num(sm.pending)) ? {
    submitted: num(sm.total_submitted), processed: num(sm.total_processed), pending: num(sm.pending),
    counts: Object.fromEntries(Object.entries(sm).filter(([k, v]) => /_count$/.test(k) && typeof v === "number").map(([k, v]) => [k.replace(/_count$/, ""), v as number])),
  } : null;
  const p = job.progress;
  job.jobStatus = !runtime ? "job status unread — UNKNOWN"
    : !p ? `${runtime === "Completed" ? "Submitted" : runtime} — analysis progress UNKNOWN`
    : p.pending > 0 ? `Submitted — analysis PENDING (${p.processed} of ${Number.isFinite(p.submitted) ? p.submitted : "?"} processed)` + preStaleNote(job, p, nowMs)
    : `Analysis done (${p.processed} processed)`;

  const idOf = (it: Record<string, unknown>) => norm(String(it.ad_id ?? it.adId ?? it.advertiser_id ?? it.advertiserId ?? it.AdID ?? it.shop_id ?? ""));
  const listOf = (res: unknown) => (Array.isArray(res) ? res : ((res as Record<string, unknown> | null)?.results ?? (res as Record<string, unknown> | null)?.items ?? (res as Record<string, unknown> | null)?.data)) as Record<string, unknown>[] | undefined;
  const items = listOf(await d.getJson(`${PRE_RESULTS_API}?job_id=${q}&page=1&page_size=${PRE_BATCH_MAX}`));
  if (!Array.isArray(items)) { job.note = "Results not readable yet — UNKNOWN"; return job; }
  const by = new Map(items.map(it => [idOf(it), it]));
  // Not listed under the outer id: try each shop's own analyzer job id (read-only).
  for (const x of job.rows.filter(x => x.included && !by.has(norm(x.adID)))) {
    const inner = sub.get(norm(x.adID))?.store_analyzer_job_id;
    if (!inner) continue;
    const more = listOf(await d.getJson(`${PRE_RESULTS_API}?job_id=${encodeURIComponent(inner)}&page=1&page_size=${PRE_BATCH_MAX}`));
    for (const it of Array.isArray(more) ? more : []) if (!by.has(idOf(it))) by.set(idOf(it), it);
  }
  for (const x of job.rows.filter(x => x.included)) {
    x.result = by.get(norm(x.adID));
    const s = sub.get(norm(x.adID));
    // An absent result is PENDING — never passed. A shop the portal said it did not accept is named.
    x.status = x.result ? "result" : s && s.success === false ? "not accepted" : "pending";
  }
  job.resultsAt = new Date().toISOString();
  job.note = "";
  return job;
}
