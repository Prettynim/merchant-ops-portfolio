/**
 * tests/fix-preonb.spec.ts — PR E: the Pre-Onboarding Check as two approvals (upload, then
 * submit) plus a read-only results step. A fake portal is injected (PreDeps).
 */
import { test, expect } from "@playwright/test";
import { uploadPreList, submitPreJob, readPreResults, preStaleNote, preTxt, SUBMIT_JOB_API, JOBS_API, PRE_RESULTS_API, PRE_SUMMARY_API, PRE_BATCH_MAX, type PreDeps } from "../tools/modules/fix-preonb";

function fake(states: Record<string, string>, o: Partial<PreDeps> = {}) {
  const uploads: { name: string; content: string }[] = [];
  const posts: { url: string; body: any }[] = [];
  const gets: string[] = [];
  const recorded: string[] = [];
  const deps: PreDeps = {
    readStates: async ids => new Map(ids.filter(i => states[i] !== undefined).map(i => [i.toLowerCase(), states[i]])),
    upload: async (name, content) => { uploads.push({ name, content }); return { ok: true, status: 200, json: { path: "uploads/x.txt" } }; },
    post: async (url, body) => { posts.push({ url, body }); return { ok: true, status: 200, json: { instanceId: "job-1" } }; },
    getJson: async url => { gets.push(url); return null; },
    record: (a, act) => recorded.push(`${a}|${act}`),
    log: () => {},
    now: () => Date.parse("2026-12-10T12:00:00Z"),
    ...o,
  };
  return { deps, uploads, posts, gets, recorded };
}

test("upload: re-reads states — only merchants still in Blocked on Safety go in the .txt; nothing is submitted", async () => {
  const f = fake({ a: "Blocked on Safety", b: "Processing" /* c unread */ });
  const job = await uploadPreList(["a", "b", "c"], f.deps);
  expect(job.phase).toBe("uploaded");
  expect(job.path).toBe("uploads/x.txt");
  expect(f.uploads).toEqual([{ name: job.fileName, content: preTxt(["a"]) }]);
  expect(job.rows.map(r => r.included)).toEqual([true, false, false]);
  expect(job.rows[2].why).toMatch(/UNKNOWN/);
  expect(f.posts.length).toBe(0);
  expect(f.recorded.length).toBe(0);
});

test("upload: nobody valid ⇒ nothing uploaded; no path in the answer ⇒ failed", async () => {
  const none = fake({ a: "Shipped" });
  expect((await uploadPreList(["a"], none.deps)).phase).toBe("failed");
  expect(none.uploads.length).toBe(0);
  const noPath = fake({ a: "Blocked on Safety" }, { upload: async () => ({ ok: true, status: 200, json: {} }) });
  expect(await uploadPreList(["a"], noPath.deps)).toMatchObject({ phase: "failed", note: expect.stringMatching(/no file path/) });
});

test("submit: the second approval sends submit_job with the uploaded path and records the ledger", async () => {
  const f = fake({ a: "Blocked on Safety" });
  const job = await uploadPreList(["a"], f.deps, true);
  await submitPreJob(job, f.deps);
  expect(f.posts).toEqual([{ url: SUBMIT_JOB_API, body: { job_name: "pre_onboarding_check", job_args: { txt_file_path: "uploads/x.txt", use_light_mode: true } } }]);
  expect(job).toMatchObject({ phase: "submitted", jobId: "job-1" });
  expect(f.recorded).toEqual(["a|pre_onboarding_check"]);
});

test("submit: never before an upload; a failed submit keeps the upload so it can be retried", async () => {
  const f = fake({ a: "Blocked on Safety" }, { post: async () => ({ ok: false, status: 500, json: { error: "boom" } }) });
  const job = await uploadPreList(["a"], f.deps);
  await submitPreJob(job, f.deps);
  expect(job.phase).toBe("uploaded");
  expect(job.note).toMatch(/500/);
  const fresh = { ...job, phase: "failed" as const, path: "" };
  await submitPreJob(fresh, f.deps);
  expect(fresh.note).toMatch(/Upload first/);
});

test("submit: job id from the job list when the answer has none", async () => {
  const f = fake({ a: "Blocked on Safety" }, {
    post: async () => ({ ok: true, status: 200, json: {} }),
    getJson: async url => url === JOBS_API ? [
      { name: "pre_onboarding_check", instanceId: "old", createdTime: "2026-12-09T00:00:00Z" },
      { name: "pre_onboarding_check", instanceId: "new", createdTime: "2026-12-10T12:00:05Z" },
      { name: "brand_voice", instanceId: "other", createdTime: "2026-12-10T12:00:06Z" },
    ] : null,
  });
  const job = await uploadPreList(["a"], f.deps);
  await submitPreJob(job, f.deps);
  expect(job.jobId).toBe("new");
});

test("results: matched back per adID; an adID not listed stays without a result (PENDING, never passed)", async () => {
  const f = fake({ a: "Blocked on Safety", b: "Blocked on Safety" }, {
    getJson: async url => url.startsWith(PRE_RESULTS_API) ? { results: [{ ad_id: "a", verdict: "Closed" }] }
      : url.startsWith(JOBS_API + "/") ? { runtimeStatus: "Completed" } : null,
  });
  const job = await uploadPreList(["a", "b"], f.deps);
  await submitPreJob(job, f.deps);
  await readPreResults(job, f.deps);
  // Live 2026-12-10: "Completed" is the SUBMISSION job — with no analyzer summary it is not "done".
  expect(job.jobStatus).toBe("Submitted — analysis progress UNKNOWN");
  expect(job.rows[0].result).toMatchObject({ verdict: "Closed" });
  expect(job.rows[0].status).toBe("result");
  expect(job.rows[1].result).toBeUndefined();
  expect(job.rows[1].status).toBe("pending");
});

// ── Coverage pass (2026-12-10): every refusal / failure / UNKNOWN path, plus the missing positives ──

const BOS = "Blocked on Safety";

test("upload NEG: no ids ⇒ failed, nothing read or uploaded", async () => {
  let reads = 0;
  const f = fake({}, { readStates: async () => { reads++; return new Map(); } });
  const job = await uploadPreList([], f.deps);
  expect(job).toMatchObject({ phase: "failed", note: "No merchant ticked", path: "" });
  expect(reads).toBe(0);
  expect(f.uploads.length).toBe(0);
});

test("upload NEG: more than PRE_BATCH_MAX ⇒ failed, nothing read or uploaded; exactly MAX is accepted", async () => {
  const ids = Array.from({ length: PRE_BATCH_MAX + 1 }, (_, i) => `m${i}`);
  const states = Object.fromEntries(ids.map(i => [i, BOS]));
  let reads = 0;
  const over = fake(states, { readStates: async () => { reads++; return new Map(); } });
  const job = await uploadPreList(ids, over.deps);
  expect(job.phase).toBe("failed");
  expect(job.note).toContain(String(PRE_BATCH_MAX));
  expect(job.note).toContain(String(PRE_BATCH_MAX + 1));
  expect(reads).toBe(0);
  expect(over.uploads.length).toBe(0);
  const at = fake(states);
  const ok = await uploadPreList(ids.slice(0, PRE_BATCH_MAX), at.deps);
  expect(ok.phase).toBe("uploaded");
  expect(ok.rows.every(r => r.included)).toBe(true);
});

test("upload NEG: the upload THROWS (network) ⇒ failed with the error, never uploaded, no ledger", async () => {
  const f = fake({ a: BOS }, { upload: async () => { throw new Error("ECONNRESET"); } });
  const job = await uploadPreList(["a"], f.deps);
  expect(job.phase).toBe("failed");
  expect(job.path).toBe("");
  expect(job.note).toMatch(/Upload failed — HTTP 0: .*ECONNRESET/);
  expect(f.posts.length).toBe(0);
  expect(f.recorded.length).toBe(0);
});

test("upload NEG: HTTP error ⇒ failed, note names the status (even when a path came back)", async () => {
  const noBody = fake({ a: BOS }, { upload: async () => ({ ok: false, status: 413, json: null }) });
  expect(await uploadPreList(["a"], noBody.deps)).toMatchObject({ phase: "failed", path: "", note: expect.stringMatching(/HTTP 413/) });
  const withErr = fake({ a: BOS }, { upload: async () => ({ ok: false, status: 500, json: { error: "disk full" } }) });
  expect(await uploadPreList(["a"], withErr.deps)).toMatchObject({ phase: "failed", note: "Upload failed — HTTP 500: disk full" });
  const pathButNotOk = fake({ a: BOS }, { upload: async () => ({ ok: false, status: 502, json: { path: "uploads/x.txt" } }) });
  expect(await uploadPreList(["a"], pathButNotOk.deps)).toMatchObject({ phase: "failed", path: "", note: expect.stringMatching(/HTTP 502/) });
});

test("upload NEG: every state unread ⇒ nothing uploaded, each row says UNKNOWN (never included)", async () => {
  const f = fake({});
  const job = await uploadPreList(["a", "b"], f.deps);
  expect(job.phase).toBe("failed");
  expect(job.rows.map(r => r.included)).toEqual([false, false]);
  expect(job.rows.every(r => /UNKNOWN/.test(r.why))).toBe(true);
  expect(f.uploads.length).toBe(0);
});

test("upload NEG: a blank state is left out and says (blank)", async () => {
  const f = fake({ a: "", b: BOS });
  const job = await uploadPreList(["a", "b"], f.deps);
  expect(job.rows[0]).toMatchObject({ included: false, stateBefore: "", why: expect.stringMatching(/\(blank\)/) });
  expect(f.uploads[0].content).toBe(preTxt(["b"]));
});

test("upload POS: the state match is case- and space-insensitive; the state is kept verbatim", async () => {
  const f = fake({ a: "  blocked ON safety ", b: "BLOCKED ON SAFETY" });
  const job = await uploadPreList(["a", "b"], f.deps);
  expect(job.phase).toBe("uploaded");
  expect(job.rows.map(r => r.included)).toEqual([true, true]);
  expect(job.rows[0].stateBefore).toBe("  blocked ON safety ");
  expect(f.uploads[0].content).toBe("a\nb\n");
});

test("upload POS: the adID lookup is case-insensitive against the re-read map", async () => {
  const f = fake({}, { readStates: async () => new Map([["sample-store.example", BOS]]) });
  const job = await uploadPreList(["Shop.MyShopify.com"], f.deps);
  expect(job.phase).toBe("uploaded");
  expect(f.uploads[0].content).toBe("Shop.MyShopify.com\n");
});

test("preTxt POS: one adID per line, trailing newline", () => {
  expect(preTxt(["a", "b", "c"])).toBe("a\nb\nc\n");
  expect(preTxt(["a"])).toBe("a\n");
});

test("submit NEG: already submitted ⇒ no second POST, no second ledger entry, job id kept", async () => {
  const f = fake({ a: BOS });
  const job = await uploadPreList(["a"], f.deps);
  await submitPreJob(job, f.deps);
  expect(f.posts.length).toBe(1);
  await submitPreJob(job, f.deps);
  expect(f.posts.length).toBe(1);
  expect(f.recorded).toEqual(["a|pre_onboarding_check"]);
  expect(job).toMatchObject({ phase: "submitted", jobId: "job-1" });
});

test("submit NEG: a double click while the first submit is in flight sends ONE request", async () => {
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  const posts: string[] = [];
  const f = fake({ a: BOS }, { post: async url => { posts.push(url); await gate; return { ok: true, status: 200, json: { id: "j" } }; } });
  const job = await uploadPreList(["a"], f.deps);
  const first = submitPreJob(job, f.deps);
  const second = submitPreJob(job, f.deps);
  release();
  await Promise.all([first, second]);
  expect(posts.length).toBe(1);
  expect(f.recorded.length).toBe(1);
  expect(job.phase).toBe("submitted");
});

test("submit NEG: submit THROWS (network) ⇒ stays uploaded for a retry, no ledger; the retry then succeeds", async () => {
  let n = 0;
  const f = fake({ a: BOS }, { post: async () => { if (n++ === 0) throw new Error("socket hang up"); return { ok: true, status: 200, json: { jobId: "j2" } }; } });
  const job = await uploadPreList(["a"], f.deps);
  await submitPreJob(job, f.deps);
  expect(job.phase).toBe("uploaded");
  expect(job.path).toBe("uploads/x.txt");
  expect(job.note).toMatch(/Submit failed — HTTP 0: .*socket hang up/);
  expect(f.recorded.length).toBe(0);
  await submitPreJob(job, f.deps);
  expect(job).toMatchObject({ phase: "submitted", jobId: "j2" });
  expect(f.recorded).toEqual(["a|pre_onboarding_check"]);
});

test("submit NEG: uploaded phase with an empty path is refused", async () => {
  const f = fake({ a: BOS });
  const job = await uploadPreList(["a"], f.deps);
  job.path = "";
  await submitPreJob(job, f.deps);
  expect(f.posts.length).toBe(0);
  expect(job.note).toMatch(/Upload first/);
});

test("submit POS: the ledger records ONLY the included rows", async () => {
  const f = fake({ a: BOS, b: "Processing", d: BOS /* c unread */ });
  const job = await uploadPreList(["a", "b", "c", "d"], f.deps);
  await submitPreJob(job, f.deps);
  expect(f.recorded).toEqual(["a|pre_onboarding_check", "d|pre_onboarding_check"]);
});

for (const [shape, json] of [
  ["instanceId", { instanceId: "J" }],
  ["id", { id: "J" }],
  ["job_id", { job_id: "J" }],
  ["jobId", { jobId: "J" }],
  ["job.instanceId", { job: { instanceId: "J" } }],
] as const) {
  test(`submit POS: job id read from the answer's ${shape}; the job list is not consulted`, async () => {
    const f = fake({ a: BOS }, { post: async () => ({ ok: true, status: 200, json }) });
    const job = await uploadPreList(["a"], f.deps);
    await submitPreJob(job, f.deps);
    expect(job.jobId).toBe("J");
    expect(f.gets).not.toContain(JOBS_API);
  });
}

test("submit NEG: the job list ignores jobs created > 60s before the submit, other job names, and undated jobs", async () => {
  const f = fake({ a: BOS }, {
    post: async () => ({ ok: true, status: 200, json: {} }),
    getJson: async url => url === JOBS_API ? [
      { name: "pre_onboarding_check", instanceId: "too-old", createdTime: "2026-12-10T11:58:59Z" },
      { name: "pre_onboarding_check", instanceId: "undated" },
      { name: "brand_voice", instanceId: "other", createdTime: "2026-12-10T12:00:10Z" },
    ] : null,
  });
  const job = await uploadPreList(["a"], f.deps);
  await submitPreJob(job, f.deps);
  expect(job.phase).toBe("submitted");
  expect(job.jobId).toBe("");
  expect(job.note).toMatch(/job id could not be found/);
});

test("submit POS: a job created inside the 60s window before the submit is accepted", async () => {
  const f = fake({ a: BOS }, {
    post: async () => ({ ok: true, status: 200, json: {} }),
    getJson: async url => url === JOBS_API ? [{ name: "pre_onboarding_check", instanceId: "edge", createdTime: "2026-12-10T11:59:30Z" }] : null,
  });
  const job = await uploadPreList(["a"], f.deps);
  await submitPreJob(job, f.deps);
  expect(job.jobId).toBe("edge");
});

test("submit NEG: job list unreadable (null / not an array / throws) ⇒ submitted with a note, no crash", async () => {
  for (const getJson of [async () => null, async () => ({ jobs: "nope" }), async () => { throw new Error("eval died"); }] as PreDeps["getJson"][]) {
    const f = fake({ a: BOS }, { post: async () => ({ ok: true, status: 200, json: {} }), getJson });
    const job = await uploadPreList(["a"], f.deps);
    await submitPreJob(job, f.deps);
    expect(job).toMatchObject({ phase: "submitted", jobId: "", note: expect.stringMatching(/job id could not be found/) });
    expect(f.recorded).toEqual(["a|pre_onboarding_check"]);
  }
});

test("results NEG: no job id ⇒ nothing read, note says so", async () => {
  const f = fake({ a: BOS });
  const job = await uploadPreList(["a"], f.deps);
  await readPreResults(job, f.deps);
  expect(f.gets.length).toBe(0);
  expect(job.note).toMatch(/No job id/);
  expect(job.resultsAt).toBe("");
});

test("results NEG: unreadable (null / non-array) ⇒ UNKNOWN note, rows untouched, resultsAt not stamped", async () => {
  for (const body of [null, { results: "x" }, { items: { a: 1 } }, { data: 42 }, { something: [] }]) {
    const f = fake({ a: BOS }, { getJson: async url => url.startsWith(PRE_RESULTS_API) ? body : null });
    const job = await uploadPreList(["a"], f.deps);
    await submitPreJob(job, f.deps);
    const prior = { ad_id: "a", verdict: "earlier" };
    job.rows[0].result = prior;
    await readPreResults(job, f.deps);
    expect(job.note).toMatch(/UNKNOWN/);
    expect(job.rows[0].result).toBe(prior);
    expect(job.resultsAt).toBe("");
  }
});

test("results NEG: job status unreadable reads UNKNOWN — a stale 'Running' is never kept silently", async () => {
  const f = fake({ a: BOS }, { getJson: async url => url.startsWith(PRE_RESULTS_API) ? [] : null });
  const job = await uploadPreList(["a"], f.deps);
  await submitPreJob(job, f.deps);
  job.jobStatus = "Running";
  await readPreResults(job, f.deps);
  expect(job.jobStatus).toBe("job status unread — UNKNOWN");
  expect(job.rows[0].result).toBeUndefined();
});

test("results POS: rows under items / data keys and a bare array, with alternate id keys, matched case-insensitively", async () => {
  const shapes: [string, unknown][] = [
    ["items", { items: [{ adId: "A.MyShopify.com", v: 1 }] }],
    ["data", { data: [{ advertiser_id: " sample-store.example ", v: 2 }] }],
    ["array", [{ AdID: "A.MYSHOPIFY.COM", v: 3 }]],
    ["advertiserId", { results: [{ advertiserId: "sample-store.example", v: 4 }] }],
  ];
  for (const [, body] of shapes) {
    const f = fake({ "sample-store.example": BOS }, { getJson: async url => url.startsWith(PRE_RESULTS_API) ? body : null });
    const job = await uploadPreList(["sample-store.example"], f.deps);
    await submitPreJob(job, f.deps);
    await readPreResults(job, f.deps);
    expect(job.rows[0].result).toBeDefined();
    expect(job.note).toBe("");
    expect(job.resultsAt).not.toBe("");
  }
});

test("results NEG: a result for an adID NOT in the file is ignored; an excluded row never gets a result", async () => {
  const f = fake({ a: BOS, b: "Processing" }, {
    getJson: async url => url.startsWith(PRE_RESULTS_API)
      ? { results: [{ ad_id: "b", verdict: "Passed" }, { ad_id: "zzz", verdict: "Passed" }] } : null,
  });
  const job = await uploadPreList(["a", "b"], f.deps);
  await submitPreJob(job, f.deps);
  await readPreResults(job, f.deps);
  expect(job.rows[0].result).toBeUndefined();          // a: in the file, not listed ⇒ PENDING
  expect(job.rows[1]).toMatchObject({ included: false }); // b: excluded
  expect(job.rows[1].result).toBeUndefined();
  expect(job.rows.some(r => r.adID === "zzz")).toBe(false);
});

test("results POS: the results request carries the job id and page size", async () => {
  const f = fake({ a: BOS }, { post: async () => ({ ok: true, status: 200, json: { instanceId: "j/1 x" } }) });
  const job = await uploadPreList(["a"], f.deps);
  await submitPreJob(job, f.deps);
  await readPreResults(job, f.deps);
  expect(f.gets).toContain(`${JOBS_API}/${encodeURIComponent("j/1 x")}`);
  expect(f.gets).toContain(`${PRE_RESULTS_API}?job_id=${encodeURIComponent("j/1 x")}&page=1&page_size=${PRE_BATCH_MAX}`);
});

// Live answer shapes, 2026-12-10 (job for acmfood-com-vn, read-only).
test.describe("③ results — the live portal's shapes", () => {
  const OUTER = "sample@example.invalid-2ca3b372", INNER = "978dbad7";
  const jobAnswer = { name: "pre_onboarding_check", instanceId: OUTER, runtimeStatus: "Completed",
    output: { total_shops: 2, successful_submissions: 1, failed_submissions: 1, batch_count: 1,
      jobs: [{ success: true, shop_id: "a", store_analyzer_job_id: INNER }, { success: false, shop_id: "b" }] } };
  const summary = (processed: number, pending: number) => ({ total_submitted: 2, total_processed: processed, pending,
    open_count: processed, closed_count: 0, safe_count: 0, unsafe_count: 0, inconclusive_count: 0, skipped_count: 0 });
  const setup = async (get: (url: string) => unknown) => {
    const f = fake({ a: "Blocked on Safety", b: "Blocked on Safety" }, { getJson: async url => get(url) });
    const job = await uploadPreList(["a", "b"], f.deps);
    await submitPreJob(job, f.deps);
    job.jobId = OUTER;
    return { job, f };
  };

  test("NEGATIVE (the live case): runtime Completed + analyzer pending + empty results ⇒ PENDING, never done", async () => {
    const { job, f } = await setup(url => url.startsWith(JOBS_API + "/") ? jobAnswer
      : url.startsWith(PRE_SUMMARY_API) ? summary(0, 1)
      : url.startsWith(PRE_RESULTS_API) ? { page: 1, page_size: 20, total: 0, total_pages: 0, results: [] } : null);
    await readPreResults(job, f.deps);
    expect(job.jobStatus).toBe("Submitted — analysis PENDING (0 of 2 processed)");
    expect(job.rows.map(r => r.status)).toEqual(["pending", "not accepted"]);
    expect(job.rows.every(r => r.result === undefined)).toBe(true);
  });
  test("a pending analysis that has not moved for hours is NAMED (still PENDING, never failed) — 2026-12-11 live case", async () => {
    const { job, f } = await setup(url => url.startsWith(JOBS_API + "/") ? jobAnswer
      : url.startsWith(PRE_SUMMARY_API) ? summary(0, 1)
      : url.startsWith(PRE_RESULTS_API) ? { page: 1, page_size: 20, total: 0, total_pages: 0, results: [] } : null);
    await readPreResults(job, f.deps, Date.parse(job.at) + 26 * 3_600_000);
    expect(job.jobStatus).toBe("Submitted — analysis PENDING (0 of 2 processed) — nothing processed 26h after the upload: check the job on the portal's pre-onboarding page (it may be stuck)");
    expect(job.rows.map(r => r.status)).toEqual(["pending", "not accepted"]);
  });

  test("preStaleNote: fresh, already processing, or an undatable upload ⇒ no note; ≥ 48h reads in days", () => {
    const p0 = { submitted: 1, processed: 0, pending: 1, counts: {} };
    const at = "2026-12-10T10:00:00.000Z", t = Date.parse(at);
    expect(preStaleNote({ at }, p0, t + 5 * 3_600_000)).toBe("");                                    // under PRE_STALE_HOURS (6)
    expect(preStaleNote({ at }, { ...p0, processed: 1, pending: 1, submitted: 2 }, t + 30 * 3_600_000)).toBe("");   // it IS moving
    expect(preStaleNote({ at: "" }, p0, t + 30 * 3_600_000)).toBe("");                               // age UNKNOWN — never guessed
    expect(preStaleNote({ at }, p0, t + 6 * 3_600_000)).toContain("nothing processed 6h after the upload");
    expect(preStaleNote({ at }, p0, t + 50 * 3_600_000)).toContain("nothing processed 2 days after the upload");
  });

  test("POSITIVE: analysis done; a result listed only under the shop's analyzer job id is still found", async () => {
    const asked: string[] = [];
    const { job, f } = await setup(url => { asked.push(url);
      return url.startsWith(JOBS_API + "/") ? jobAnswer
        : url.startsWith(PRE_SUMMARY_API) ? summary(1, 0)
        : url.startsWith(PRE_RESULTS_API) && url.includes("job_id=" + INNER) ? { results: [{ ad_id: "A", is_open: true, safety_result: "Safe" }] }
        : url.startsWith(PRE_RESULTS_API) ? { results: [] } : null; });
    await readPreResults(job, f.deps);
    expect(job.jobStatus).toBe("Analysis done (1 processed)");
    expect(job.progress?.counts).toMatchObject({ open: 1, closed: 0 });
    expect(job.rows[0]).toMatchObject({ status: "result", result: { safety_result: "Safe" } });
    expect(asked.some(u => u.includes("job_id=" + INNER))).toBe(true);
  });
  test("NEGATIVE: summary unreadable ⇒ progress null and the status says UNKNOWN", async () => {
    const { job, f } = await setup(url => url.startsWith(JOBS_API + "/") ? jobAnswer
      : url.startsWith(PRE_RESULTS_API) ? { results: [] } : null);
    await readPreResults(job, f.deps);
    expect(job.progress).toBeNull();
    expect(job.jobStatus).toMatch(/analysis progress UNKNOWN/);
  });
  test("NEGATIVE: a summary with non-numeric fields is unread, not 0 pending", async () => {
    const { job, f } = await setup(url => url.startsWith(JOBS_API + "/") ? jobAnswer
      : url.startsWith(PRE_SUMMARY_API) ? { total_processed: "?", pending: null }
      : url.startsWith(PRE_RESULTS_API) ? { results: [] } : null);
    await readPreResults(job, f.deps);
    expect(job.progress).toBeNull();
    expect(job.jobStatus).not.toMatch(/Analysis done/);
  });
});
