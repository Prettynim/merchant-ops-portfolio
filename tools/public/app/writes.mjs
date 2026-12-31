// Redesign Phase 2 (docs/redesign/SPEC.md §2.3) — the ONLY module of /next that sends a POST.
// No new write path: every write is the classic Fix Queue's own route, called with the one-time token
// that POST /mcp/fix-queue/review returned for the merchants the human was shown (fix-review.ts —
// the server answers 403 without it). The bodies are the classic hub's, field for field, so a write
// from here makes the same ledger entry as one from the classic page (tests/redesign-board.spec.ts).
// planFor / bodyFor / rfmSendable are PURE (no DOM, no fetch) so the tests can pin them.

/** The write route per review kind — the classic hub's routes, nothing else. */
// The same row filter as board.mjs's store card (kept here so this module imports nothing).
const storeRows = walk => walk.filter(w => (w.stop?.code === "webhooks_store_suspect" && !w.storeCheck)
  || (w.next?.action === "register_webhooks" && w.storeCheck?.verdict === "ACCESSIBLE"));
// …and board.mjs's configs card (no onboarding payload, answered by the portal).
const configsRows = walk => walk.filter(w => !w.next && w.configs);

export const WRITE_ROUTES = {
  walk: "/mcp/fix-queue/fire",
  // 2026-12-16: one approval per merchant, its missing steps sent in order at the re-checks (fix-chain.ts).
  chain: "/mcp/fix-queue/chain/start",
  readiness: "/mcp/fix-queue/fire",
  manual: "/mcp/fix-queue/fire",
  move: "/mcp/fix-queue/move",
  pre_upload: "/mcp/fix-queue/pre/upload",
  pre_submit: "/mcp/fix-queue/pre/submit",
  rfm_send: "/mcp/fix-queue/rfm",
  // 2026-12-17: the Script Email, sent by the hub on Analytics's page after the review.
  script_send: "/mcp/fix-queue/script",
  // Parity 4e (2026-12-14): the classic routes, now behind their own review token.
  mf_run: "/mf/run",
  rfm_list: "/rfm/run",
  // 2026-12-24 (escalation.ts): an Engineering error to ADO + Teams, after its own review.
  escalate: "/mcp/escalate/send",
};
/** P1–P3: the guardrail's default. Bug Fixing walks without P5 (§2c). P5 (Waitlisted · Pending) is the classic
 *  "include P5" tick — opt-in on the review sheet. P4 (the two Blocked states) is never walked (§2c, 2026-12-11). */
export const PRIORITIES = [1, 2, 3];
export const prioritiesOf = (p5 = false) => (p5 ? [...PRIORITIES, 5] : PRIORITIES);
/** The status-move comment: the server refuses one shorter than 10 characters (fix-move.ts). */
export const MOVE_REASON_MIN = 10;

const lc = s => String(s ?? "").trim().toLowerCase();

/**
 * 2026-12-19 UX review (ops: "too much wall of text … simple for who used this tool first time, focus what to do"): the ONE
 * sentence a review sheet shows for its kind. The full rule text (WILL) and the request sit under "Technical details".
 */
export const BRIEF = {
  chain: "Sends each merchant's missing steps in order, re-checking between them. Stops at a failure or before a VectorIndex build.",
  walk: "Each merchant is checked again right before sending — anything that changed is skipped.",
  store: "Each store is opened again first — only stores that are up get their webhooks registered.",
  readiness: "Each merchant is checked again first — anything already fixed is skipped.",
  manual: "Each merchant is checked again right before sending — anything that changed is skipped.",
  move: "Each state is checked again first, then one move for all ticked merchants.",
  pre_upload: "Uploads the list only. Nothing runs until you submit it in a second review.",
  pre_submit: "Runs the pre-onboarding check on the uploaded list.",
  script_send: "Sends the Script email one merchant at a time, only when Analytics shows exactly that merchant.",
  rfm_send: "Sends the off-waitlist email one merchant at a time, after a fresh preview.",
};
const BRIEF_DEFAULT = "Each merchant is checked again right before sending — anything that changed is skipped.";

/**
 * A merchant's reason on a review sheet, short: the first clause, at most two " — " parts, ~90 characters. The full text
 * stays in Evidence. A reason that says UNKNOWN keeps the word (§0: hiding text never hides an unknown).
 */
export function briefIssue(text) {
  const t = String(text ?? "");
  let b = t.split(" · ")[0];
  const parts = b.split(" — ");
  if (parts.length > 2) b = parts.slice(0, 2).join(" — ");
  if (b.length > 90) b = b.slice(0, 87).trimEnd() + "…";
  if (/\bUNKNOWN\b/.test(t) && !/\bUNKNOWN\b/.test(b)) b += " · UNKNOWN";
  return b;
}

const WILL = {
  chain: "One approval per merchant covers its whole list, in this order: All Advertiser Configs › Brand Voice Config › Client Config › Product Ingestion › Collection Ingestion › (VectorIndex Product / Collection Index: never sent here — the chain stops before them) › Webhooks › Metadata Update › Enrichment, starting at its first open step. Shop Policies Config, Collection Enrichment and Entry Point are never sent (a person's). One step is sent now; each next one as soon as a fresh read shows the step before it done: the merchant is re-read 1 minute after a send, then less often up to every 5 minutes, and every 15 minutes once a step has run 2 hours (today only). The portal gives no completion signal, so completion is always a fresh read. Every send meets the walk's gates: Safety, the priority band, the guardrail, the 24h result wait, the store check. A VectorIndex index build is NEVER sent by a chain: it stops right before one, and the merchant goes to the VectorIndex card (its own approval, the daily cap). A 429 stops that re-check. A failed step ends the chain and goes to Human review. When every step is done (Enrichment sent counts as done), a Pending Analysis merchant is moved to Waitlisted if the Waitlisted rule passes on a fresh read: its state re-read right before one status-change request, then re-checked. Every step sent, wait, stop and move is written to the chain log.",
  walk: "Each merchant is re-read just before sending and the walk is decided again: if its next step changed, it is skipped, never forced. One request each, then a re-check 1 minute after the last one, and again at 3 minutes for any not final yet. If another send is running, this one waits in the queue and starts by itself.",
  store: "Each merchant is re-read and the walk decided again; then its storefront is opened AGAIN — only a store that is UP right then gets its webhooks registered. One request each, then a re-check.",
  readiness: "Readiness is re-read just before each send: a merchant enabled meanwhile, or retriggered before by either tool, is skipped. One request each, then a re-check.",
  manual: "Each merchant is re-read just before its send: the safety re-run goes only to a merchant still in Blocked on Safety whose verdict is still the one on its card (SitescrapeFailed, Inconclusive, Not Run, a Closed* store the browser found UP, or SkipNoProducts with products ingested) and no safety check in 30 days; Product Ingestion only to a storefront that opens right then, and at most once in 30 days (ours or in the Discussion); Metadata Update not if it was sent in the last 24h or FAILED after an earlier send (then a person reads the error); a stale Enrichment only if never retriggered before (once, then the Enrichment team); a 30-day refresh step (only for a test that failed after one retrigger) only if it is still the chain's next step and the step before it completed. A VectorIndex step starts unticked and counts toward the daily VectorIndex cap. Enrichment not Live (skip live check) and RE-RUN TEST are sent on the portal's own tool page, filled for one adID at a time — Enrichment Pipeline with the skip-live box ticked, or the Trigger Tests page with the adID only; nothing is clicked if the page is not that form, and the portal's daily skip-live limit stops the batch. A 429 from the portal stops the batch; the hub's hourly and daily retrigger counters are not checked for these cards. One request each, then a re-check.",
  move: "Each merchant's state is re-read first: moved meanwhile, already there, or unread is skipped, never forced. Then ONE bulk request, and a re-check 30 seconds later.",
  pre_upload: "States are re-read; only merchants still in Blocked on Safety go in the file. Nothing runs yet: Submit is a second review.",
  pre_submit: "Runs the Pre-Onboarding Check on the uploaded file. Results are read back per merchant; one not listed reads PENDING, never passed.",
  script_send: "Each merchant's list row is re-read (IsJSEnabled must still be false, the state unchanged), then Analytics's Script email page is opened for that one adID: only if it shows exactly that one row is the row ticked and \"Send Script Email\" pressed. One at a time. SENT only when Analytics lists it under \"Sent script emails\" (or says \"already sent\" when re-opened); a send failure keeps Analytics's reason; anything else is UNKNOWN and never re-sent by the hub.",
  rfm_send: "Each state is re-read (only Ready for Merchant), each merchant is previewed again right before its send, one at a time. SENT only on Analytics's own sentence.",
};

/**
 * The plan behind a Today card: which review kind, which merchants, which default ticks.
 * `cardId` is board.mjs's id. null = the card has nothing this page can send.
 */
/** At most this many merchants per send — the server's FIRE_BATCH_MAX / CHAIN_MAX, read from the run when it is loaded. */
export const SEND_MAX_DEFAULT = 50;
const SPLIT_KINDS = new Set(["walk", "readiness", "manual", "chain"]);
/**
 * The plan for a card. A card bigger than one send (2026-12-17 test report: the 30-day refresh card held 139, the server
 * refuses more than 50 and sent NOTHING) takes the first SEND_MAX and says so; send again for the rest.
 */
export function planFor(cardId, q, snap = null, now = Date.now()) {
  const p0 = planForAll(cardId, q, snap, now);
  const p = p0 && { ...p0, brief: p0.brief ?? BRIEF[p0.kind] ?? BRIEF_DEFAULT };
  if (!p || !SPLIT_KINDS.has(p.kind)) return p;
  const max = (p.kind === "chain" ? snap?.chainMax : snap?.batchMax) ?? SEND_MAX_DEFAULT;
  if (p.ids.length <= max) return p;
  return { ...p, ids: p.ids.slice(0, max), total: p.ids.length,
    brief: `The first ${max} of ${p.ids.length} — send again for the rest. ${p.brief}`,
    will: `The first ${max} of the ${p.ids.length} on this card — the hub sends at most ${max} per send; send again for the rest. ${p.will}` };
}
function planForAll(cardId, q, snap = null, now = Date.now()) {
  if (!q?.loaded) return null;
  if (cardId === "walk" || cardId === "vectorindex") {
    const single = cardId === "vectorindex";
    // Exactly the board's card (2026-12-17 test report: the card showed 7 and the send covered 8): never a merchant on
    // the run-in-order card, and the walk card never one on the store card. Pinned against boardFrom by a test.
    const own = new Set(storeRows(q.walk ?? []).map(w => w.adID));
    const quick = new Set((q.autoSend?.ids ?? []).map(lc));
    const rows = (q.walk ?? []).filter(w => w.next && (w.next.approval === "single") === single
      && !(w.chainSteps ?? []).length && (single || (!own.has(w.adID) && !quick.has(lc(w.adID)))));
    // 2026-12-16 (ops): a VectorIndex row starts ticked — the card is the review, and each build is still its own row and
    // counts toward the daily cap. P5 (Pending · Waitlisted) is ticked when a row needs it, as on the store card.
    return { kind: "walk", cardId, label: single ? "Rebuild search indexes" : "Retrigger next steps", rows, ids: rows.map(r => r.adID),
      on: () => true, extra: {}, p5: rows.some(r => r.band === "P5"), will: WILL.walk };
  }
  // All Advertiser Configs (2026-12-17): the no-payload rows, sent only when FIX_QUEUE_CONFIGS_SEND is pilot / on —
  // a pilot carries ONE merchant per send (the server's configsSend.max).
  if (cardId === "configs") {
    const max = q.configsSend?.max ?? 0;
    if (!max) return null;
    const rows = configsRows(q.walk ?? []);
    const ids = rows.map(r => r.adID);
    return { kind: "walk", cardId, label: "Send All Advertiser Configs", rows, ids: ids.slice(0, max), on: () => true, extra: {}, p5: rows.some(r => r.band === "P5"),
      will: `${ids.length > max ? `The first ${max} of the ${ids.length} — ${q.configsSend.mode === "pilot" ? "PILOT: one merchant per send; read its re-check before the next" : `at most ${max} per send`}. ` : ""}${WILL.walk}` };
  }
  // Quick steps (2026-12-18): exactly the board's card — the walk rows the server lists in autoSend.ids.
  if (cardId === "quick") {
    const own = new Set(storeRows(q.walk ?? []).map(w => w.adID)), quick = new Set((q.autoSend?.ids ?? []).map(lc));
    const rows = (q.walk ?? []).filter(w => w.next && w.next.approval !== "single" && !(w.chainSteps ?? []).length
      && !own.has(w.adID) && quick.has(lc(w.adID)));
    return { kind: "walk", cardId, label: "Send quick steps", rows, ids: rows.map(r => r.adID), on: () => true, extra: {}, p5: false, will: WILL.walk };
  }
  if (cardId === "chain") {
    const rows = (q.walk ?? []).filter(w => (w.chainSteps ?? []).length);
    return { kind: "chain", cardId, label: "Run missing steps in order", rows, ids: rows.map(r => r.adID), on: () => true, extra: {},
      p5: rows.some(r => r.band === "P5"), will: WILL.chain };
  }
  // 12+ webhook topics (2026-12-15): only stores the check found UP are sendable; the rest are checked first.
  // P5 (Pending · Waitlisted) is ticked by default here — these merchants are why the card exists; the box stays on the sheet.
  if (cardId === "store") {
    const rows = storeRows(q.walk ?? []).filter(w => w.next);
    return { kind: "walk", cardId, label: "Register webhooks (store checked UP)", rows, ids: rows.map(r => r.adID), on: () => true, extra: {},
      p5: rows.some(r => r.band === "P5"), will: WILL.store };
  }
  if (cardId.startsWith("rd:")) {
    const key = cardId.slice(3);
    const rows = (q.readiness ?? []).filter(r => !r.held && r.key === key);
    return { kind: "readiness", cardId, label: `Retrigger ${key}`, rows, ids: [...new Set(rows.map(r => r.adID))], on: () => true, extra: {}, will: WILL.readiness };
  }
  if (cardId.startsWith("manual:")) {
    const action = cardId.slice(7);
    const rows = (q.manual ?? []).filter(m => m.action === action);
    // A VectorIndex build (30-day refresh) is ticked one by one, as on the walk card: it has its own daily cap.
    const milvusIds = new Set(rows.filter(m => /^VectorIndex/.test(m.key ?? "")).map(m => lc(m.adID)));
    return { kind: "manual", cardId, label: ({ rerun_safety_bos: "Re-run the safety check", ingest_after_404: "Run Product Ingestion",
      metadata_unclassified: "Retrigger Metadata Update", enrich_stale: "Retrigger Enrichment",
      refresh_chain: "Send the 30-day refresh step", enrich_skip_live: "Retrigger Enrichment (skip live check)",
      rerun_test: "Trigger the tests", first_test: "Trigger the first test",
      matrix_metadata: "Retrigger Metadata Update", matrix_entry_point: "Retrigger Entry Point", matrix_client_config: "Retrigger Client Config", config_failed: "Retrigger All Advertiser Configs", ingest_reveal: "Run Product Ingestion", password_safety: "Re-run the safety check", jsu_enrich: "Retrigger Enrichment", jsu_weekly: "Send the weekly JS Unknown step" })[action] ?? action, rows,
      ids: [...new Set(rows.map(r => r.adID))], on: a => !milvusIds.has(lc(a)), extra: {}, p5: rows.some(r => r.band === "P5"), will: WILL.manual };
  }
  if (cardId.startsWith("move:")) {
    const [target, source] = cardId.slice(5).split("\u0000");
    const rows = (q.move ?? []).filter(m => m.target === target && m.source === source);
    const confirm = new Set(rows.filter(m => m.confirm).map(m => lc(m.adID)));
    // A CONFIRM-first row starts unticked, as on the classic page.
    return { kind: "move", cardId, label: `Move to ${target}`, rows, ids: rows.map(m => m.adID), on: a => !confirm.has(lc(a)),
      extra: { target, source, reason: rows[0]?.reason ?? "" }, will: WILL.move };
  }
  if (cardId === "pre") {
    const rows = q.preOnboarding ?? [];
    const ok = new Set(rows.filter(p => p.confirmed).map(p => lc(p.adID)));
    // An UNCONFIRMED cause starts unticked.
    return { kind: "pre_upload", cardId, label: "Upload to the pre-onboarding check", rows, ids: rows.map(p => p.adID), on: a => ok.has(lc(a)), extra: {}, will: WILL.pre_upload };
  }
  if (cardId === "script") {
    // The Script Email card (2026-12-17, item 10): every merchant on it, at most the server's cap per send.
    const rows = (q.notices ?? []).filter(n => n.card === "script_email");
    const ids = [...new Set(rows.map(r => r.adID))].slice(0, snap?.scriptMax ?? 50);
    return { kind: "script_send", cardId, label: "Send the Script email", rows, ids, on: () => true, extra: {}, will: WILL.script_send };
  }
  if (cardId === "rfm") {
    const ids = rfmSendable(q, snap, now);
    return { kind: "rfm_send", cardId, label: "Send the off-waitlist email", rows: ids, ids, on: () => true, extra: {}, will: WILL.rfm_send };
  }
  return null;
}

/** A second approval for an uploaded pre-onboarding job (the review answers for the job, not per merchant). */
export function preSubmitPlan(job) {
  const n = (job.rows ?? []).filter(x => x.included).length;
  return { kind: "pre_submit", cardId: `pre-submit:${job.id}`, label: `Run the pre-onboarding check (${n} merchant${n === 1 ? "" : "s"})`, rows: [], ids: [],
    jobId: job.id, on: () => true, extra: { jobId: job.id }, will: WILL.pre_submit };
}

/**
 * Off-waitlist: only a merchant with a PREVIEW OK no older than freshMin and nothing on the ledger
 * may be sent (the server's rfmSendGate decides again). Unread ledger ⇒ nobody (UNKNOWN never sends).
 */
export function rfmSendable(q, snap, now = Date.now()) {
  if (!snap || !snap.ledger) return [];
  const fresh = (snap.freshMin || 60) * 60_000;
  return (q.readyForMerchant ?? []).filter(id => {
    const k = lc(id), at = snap.previewed?.[k];
    return !snap.ledger[k] && !!at && now - Date.parse(at) <= fresh;
  });
}
/** Off-waitlist ids still worth a Preview (not ledgered). Unread ledger ⇒ none. */
export function rfmPreviewable(q, snap) {
  if (!snap || !snap.ledger) return [];
  return (q.readyForMerchant ?? []).filter(id => !snap.ledger[lc(id)]);
}

/** The write body for the merchants ticked on the review sheet — the classic hub's body, field for field. */
export function bodyFor(plan, token, ids, opts = {}) {
  if (!token) throw new Error("No review token — a write needs the review first");
  const set = new Set(ids.map(lc));
  const keep = plan.rows.filter(r => set.has(lc(r.adID)));
  switch (plan.kind) {
    case "walk": return { confirm: "SEND", reviewToken: token, priorities: prioritiesOf(opts.p5),
      // A no-payload row has no next step: it carries All Advertiser Configs (2026-12-17, FIX_QUEUE_CONFIGS_SEND).
      items: keep.map(x => x.next ? { adID: x.adID, key: x.next.key, action: x.next.action } : { adID: x.adID, key: "CosmosDBOnboarding", action: "bootstrap_configs" }),
      milvusApproved: keep.filter(x => x.next?.approval === "single").map(x => x.adID) };
    case "readiness": return { confirm: "SEND", reviewToken: token, priorities: prioritiesOf(opts.p5),
      items: keep.map(x => ({ adID: x.adID, key: x.key, action: x.action })) };
    case "chain": return { confirm: "SEND", reviewToken: token, priorities: prioritiesOf(opts.p5), items: keep.map(x => x.adID) };
    case "manual": return { confirm: "SEND", reviewToken: token, priorities: prioritiesOf(opts.p5),
      items: keep.map(x => ({ adID: x.adID, key: x.key, action: x.action })),
      milvusApproved: keep.filter(x => /^VectorIndex/.test(x.key ?? "")).map(x => x.adID) };
    case "move": return { confirm: "SEND", reviewToken: token, target: plan.extra.target, source: plan.extra.source, reason: plan.extra.reason,
      items: ids.map(adID => ({ adID })) };
    case "pre_upload": return { confirm: "UPLOAD", reviewToken: token, items: ids, lightMode: !!opts.lightMode };
    case "pre_submit": return { confirm: "SUBMIT", reviewToken: token, id: plan.jobId };
    case "script_send": return { confirm: "SEND", reviewToken: token, items: ids };
    case "rfm_send": return { mode: "send", items: ids, confirm: "SEND", reviewToken: token };
    // The only two non-dry bodies in this app, and both carry the token (the server refuses them without it).
    case "mf_run": return { dryRun: false, reviewToken: token, adIds: ids };
    case "rfm_list": return { adIds: ids, dryRun: false, reviewToken: token };
    default: throw new Error(`Unknown review kind ${plan.kind}`);
  }
}

// ── network: POST only from here ──
async function post(url, body, raw) {
  // `raw` = { type, name } sends `body` as bytes (the classic /ds/upload contract); otherwise JSON.
  const init = raw ? { headers: { "Content-Type": raw.type, "X-Filename": raw.name }, body } : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
  const r = await fetch(url, { method: "POST", ...init });
  const j = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, body: j };
}
/** Step 1: the server builds issue + evidence + exact request per merchant and returns the one-time token. */
export const REVIEW_ROUTES = { mf_run: "/mf/review", rfm_list: "/rfm/review" };
export const openReview = (plan, ids) => plan.kind === "mf_run" ? post(REVIEW_ROUTES.mf_run, {})
  : plan.kind === "rfm_list" ? post(REVIEW_ROUTES.rfm_list, { adIds: ids })
  : post("/mcp/fix-queue/review", { kind: plan.kind, items: ids, ...plan.extra });
/** Escalation (2026-12-24): the server drafts the ADO / Teams text per error and returns a one-time token; the send takes it. */
export const reviewEscalation = keys => post("/mcp/escalate/review", { keys });
export const sendEscalation = (token, keys) => post(WRITE_ROUTES.escalate, { keys, reviewToken: token });
/** Step 2: the write, for the ticked merchants only, with that token. */
export const sendReviewed = (plan, token, ids, opts) => post(WRITE_ROUTES[plan.kind], bodyFor(plan, token, ids, opts));
// Reads that happen to be POSTs on the server (no portal write, no review needed — as on the classic page):
export const recheckRun = () => post("/mcp/fix-queue/verify", { priorities: PRIORITIES });
/** Re-read these merchants (2026-12-17): their list row (state reported · IsJSEnabled refreshed) and onboarding ·
 *  Readiness · Discussion · webhooks — reads only, no review. Over REREAD_MAX the card offers the index run instead. */
export const REREAD_MAX = 100;
export const rereadMerchants = ids => post("/mcp/reread", { adIds: ids });
export const recheckMove = id => post("/mcp/fix-queue/move-verify", { id });
export const recheckChains = () => post("/mcp/fix-queue/chain/recheck", {});
export const stopChains = (ids = []) => post("/mcp/fix-queue/chain/stop", { items: ids });
/** Cancel queued sends and the rest of the running one (2026-12-29); one queued send by id. Nothing is written. */
export const cancelSends = (id = "") => post("/mcp/fix-queue/cancel", id ? { id } : {});
export const refreshPre = id => post("/mcp/fix-queue/pre/results", { id });
/** The quick-step countdown (FIX_QUEUE_AUTO_SEND=on): Start now sends at once; Skip stops this run's automatic send. */
export const autoSendStart = () => post("/mcp/fix-queue/auto-send", { action: "start" });
export const autoSendSkip = () => post("/mcp/fix-queue/auto-send", { action: "skip" });
export const previewRfm = ids => post("/mcp/fix-queue/rfm", { mode: "preview", items: ids });

// ── Phase 3a: the pull, the index re-read, cancel, and the escalation record — the classic MCP tab's routes ──
// A pull READS MerchantPortal (no portal write), so HUB_WRITES=off does not block it; HUB_READONLY refuses it (403).
const flag = on => (on ? "1" : "");
const qs = o => Object.entries(o).filter(([, v]) => v !== "" && v != null).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&");

/** The query of POST /mcp/live — dataset, webhook skip, and the split part (only when parts > 1). PURE. */
export function pullQuery({ dataset, checkWebhooks = true, parts = 1, part = 1 }) {
  return qs({ dataset, skipWebhooks: flag(!checkWebhooks), ...(parts > 1 ? { parts, part } : {}) });
}
/** The query of POST /mcp/index-run — the three opt-in boxes of the classic ⚙ Run & controls. PURE. */
export function indexQuery({ probeStorefront = false, probeOutOfScope = false, checkWebhooks = true }) {
  return qs({ probeOutOfScope: flag(probeOutOfScope), probeStorefront: flag(probeStorefront), skipWebhooks: flag(!checkWebhooks) });
}
/** The next part of a split pull to load: first not loaded, then first incomplete; null = all loaded. PURE. */
export function nextPart(parts, st, dataset) {
  if (!st || st.dataset !== dataset || st.parts !== parts) return 1;   // a different split starts over at part 1
  return st.notLoaded[0] ?? st.incomplete[0]?.part ?? null;
}

const postQ = (route, q) => post(q ? `${route}?${q}` : route, {});
export const launchChrome = () => post("/mcp/launch-chrome", {});
/** The storefront-check browser: {visible} — true = a window you can watch, false = headless; null = hub.env default. */
export const setStoreCheckBrowser = visible => post("/mcp/store-check-browser", { visible });
export const startPull = o => postQ("/mcp/live", pullQuery(o));
export const startIndexRun = o => postQ("/mcp/index-run", indexQuery(o));
export const cancelRun = () => post("/mcp/cancel", {});
/** Escalations go on the record (tools/data/escalations.json) with their owner. Nothing is emailed, nothing reaches the portal. */
export const recordEscalations = (keys, owners) => post("/mcp/fix-queue/escalations/record", { confirm: "RECORD", keys, ...(owners && Object.keys(owners).length ? { owners } : {}) });

// ── Parity 4a (docs/redesign/PARITY.md) — the rest of the classic MCP tab's run controls and Fix Queue reads.
/** Skip the webhook check for the run IN PROGRESS: batches not yet sent read NOT CHECKED (UNKNOWN). */
export const skipWebhooksNow = () => post("/mcp/skip-webhooks", {});
/** Load an exported workbook (.xlsx / .csv) instead of a live pull — the classic drop zone's body. */
export const uploadWorkbook = (bytes, name) => post("/mcp/upload", bytes, { type: "application/octet-stream", name });
/** ⑤ DONE check: re-reads Readiness · Onboarding · (batch check) · Discussion. Read only, at most 200. */
export const DONE_MAX = 200;
export const doneCheck = (ids, batch = true) => post("/mcp/fix-queue/done-check", { items: ids.slice(0, DONE_MAX), batch });
/** ② / ③ browser checks of storefronts (§7d): opt-in, read only — they open storefronts, never the portal's write tools. */
export const PROBES = {
  webhook: { route: "/mcp/bom-webhook-probe", label: "Store suspects (webhooks · failed steps)", sub: "Blocked on Merchant with webhooks not registered, live merchants with 12+ topics missing, any merchant whose webhook check said 404 or token unavailable, and any failed step whose error says the shop may be gone. Down ⇒ a Store Unavailable move; up ⇒ the walk registers webhooks, a 404 store goes to Product Ingestion, a failed step goes to a person. Also runs by itself after an index run." },
  jsUnknown: { route: "/mcp/js-unknown-probe", label: "JS Unknown", sub: "Merchants whose JS flag is blank. Down ⇒ a Store Unavailable move; up or review ⇒ nothing moves." },
  closed: { route: "/mcp/safety-probe", label: "Closed* (Blocked on Safety)", sub: "ClosedUnavailable / Password / Other. Down ⇒ pre-onboarding check; up ⇒ re-run the safety check." },
};
export const startProbe = k => post(PROBES[k].route, {});
/** "Check stores, then register": opens the ticked ≥12-topic storefronts (read only, no review — nothing is written). */
export const storeCheck = ids => post("/mcp/fix-queue/store-check", { items: ids });
/** The ≥12-topic rows not checked yet (the store card's read-only step). */
export const storeUnchecked = q => storeRows(q?.walk ?? []).filter(w => !w.next).map(w => w.adID);

// ── Phase 3b — Tools panels. The classic tabs' own routes and bodies, unchanged (SPEC §4).
/** Check a list (Status & JS): ids + the classic tick boxes, both ON by default. Reads only. */
export const scLookup = (ids, { useClarity = true, readiness = true } = {}) => post("/sc/lookup", { ids, useClarity, readiness });
export const scCancel = () => post("/sc/cancel", {});
/** Check a list (Step Matrix): the classic page sends the raw pasted text; an array joins the same. Reads only. */
export const smLookup = ids => post("/sm/lookup", { ids: ids.join("\n") });
/** Step Matrix for a whole group (2026-12-17): the list is pulled read-only; only merchants with a MISSING step are listed. */
export const SM_GROUPS = [["mcp", "MCP Only (every state)"], ["processing", "Processing / Merchant Testing"], ["waitlisted", "Waitlisted"]];
export const smGroup = group => post("/sm/group", { group });
export const smCancel = () => post("/sm/cancel", {});
/** Webhooks for a list: Check reads; Register re-checks each id, writes MISSING only, never UNKNOWN, stops on a 429. */
export const whCheck = ids => post("/mf/webhooks/check", { ids: ids.join("\n") });
export const whRegister = ids => post("/mf/webhooks/register", { ids: ids.join("\n") });

// ── Phase 3b-2 — Audit a segment · Off-waitlist email.
/** Audit a segment: ALWAYS a dry run from /next — the Merchant Fixer's write run has no review token, so its writes
 *  stay on the Today board (Fix Queue, token-reviewed) or the classic tab. Same body as the classic page otherwise. */
export const MF_CAP = 50;
export function mfRunBody({ segment, priorities, verifyHistory = true, actions = {}, cap = MF_CAP }) {
  return { segment, dryRun: true, cap: Number(cap) > 0 ? Math.floor(Number(cap)) : MF_CAP,
    actions: { webhooks: actions.webhooks !== false, brandVoice: actions.brandVoice !== false, onboarding: actions.onboarding !== false, safety: actions.safety === true },
    safetyOnlyNotRun: true, priorities, verifyHistory };
}
export const mfRun = o => post("/mf/run", mfRunBody(o));
export const mfCancel = () => post("/mf/cancel", {});
/** Off-waitlist: the Ready for Merchant list (live or a file), the Discussion check, and PREVIEW only. */
export const dsLive = selfServe => post(`/ds/live${selfServe ? "?selfServe=1" : ""}`, {});
export const dsUpload = (bytes, name, selfServe) => post(`/ds/upload${selfServe ? "?selfServe=1" : ""}`, bytes, { type: name.endsWith(".csv") ? "text/csv" : "application/octet-stream", name });
export const dsRun = brands => post("/ds/run", { brands });
export const dsCancel = () => post("/ds/cancel", {});
/** Preview never sends: dryRun is fixed TRUE here. A send goes through the review sheet (Fix Queue ④ + token). */
export const rfmPreviewList = (adIds, limit = 0) => post("/rfm/run", { adIds, dryRun: true, limit });
export const rfmStop = () => post("/rfm/cancel", {});

// ── Phase 3b-3 — Merchant emails. MerchantPortal list read · auto-clean in the debug Chrome (it NEVER presses Send) ·
// the local sent ledger. No portal write and no email leaves the hub: a person sends from the Analytics tab.
export const emLive = stream => post("/em/live", { stream });
export const emAuto = (type, queue, batchSize, maxUrl) => post("/em/auto", { type, queue, batchSize, maxUrl });
export const emMark = (type, ids, outcome = "sent", note) => post("/em/mark", { type, ids, outcome, ...(note ? { note } : {}) });
export const emUnmark = (type, ids, outcome) => post("/em/unmark", { type, ids, outcome });

// ── Storefront testing — Accessibility scan (classic 🔍): browses the pasted storefronts locally; no portal write.
export const acScan = (urls, flight = true) => post("/ac/scan", { urls, flight });

// ── Storefront testing — Test Runner (§7h): the local site list, adID → storefront resolve (reads MerchantPortal),
// and a local Playwright run. No portal write.
export const trSaveSites = sites => post("/tr/sites", sites);
export const trResolve = (ids, usePortal) => post("/tr/resolve", { ids, usePortal, append: true });
export const trRun = o => post("/tr/run", { tcs: o.tcs, project: o.project, headed: !!o.headed, suite: o.suite, sites: o.sites, workers: o.workers });
export const trStop = () => post("/tr/stop", {});

// ── Storefront testing — Screenshot: the Screenshot API + a local Playwright fallback, the CSV bulk run, and the local
// skip list. No portal write.
const TEXT = { type: "text/plain; charset=utf-8", name: "upload.csv" };
const ssOpts = o => ({ autoQuery: !!o.autoQuery, forceRefresh: !!o.forceRefresh, screenshot: !!o.screenshot, emailAssets: !!o.emailAssets, device: o.device, headless: true });
export const ssRun = (shopIds, o, skipIfExists) => post("/ss/run", { shopIds, options: ssOpts(o), skipIfExists: !!skipIfExists });
export const ssManual = shopIds => post("/ss/manual", { shopIds, headless: true });
export const ssReset = () => post("/ss/reset", {});
export const csvUpload = (text, append) => post(append ? "/ss/csv/append" : "/ss/csv/upload", text, TEXT);
export const csvRunAll = (platformFilter, o) => post("/ss/csv/run", { platformFilter, options: ssOpts(o) });
export const csvStop = () => post("/ss/csv/stop", {});
export const skipAdd = (domain, reason, notes) => post("/ss/skiplist/add", { domain, reason, notes: notes || undefined, source: "manual" });
export const skipRemove = domain => post("/ss/skiplist/remove", { domain });
export const skipImport = text => post("/ss/skiplist/import", text, TEXT);

// ── Daily Report (parity 4c-1): 🔎 Verify now re-checks the webhooks of every merchant retriggered in the window — read only.
export const verifyRetrig = days => post("/mf/retrigger-outcomes/verify", { days });

// ── Parity 4e (2026-12-14): the Merchant Fixer real run and the off-waitlist send to a pasted list, BEHIND a review ──
/** The real run of the last dry run: the server builds the list (merchants it would write, within its cap) at review time. */
export const mfRealPlan = (segLabel, n) => ({ kind: "mf_run", cardId: null, label: "Send the fixes", ids: [], rows: [], extra: {}, on: () => true,
  will: `The Merchant Fixer re-reads ONLY the ticked merchants of the "${segLabel}" dry run (${n} would be fixed), with the dry run's own scope, and sends each fix after the retrigger guardrail decides again. A merchant that left the segment is named and not written.` });
/** Off-waitlist to a pasted / uploaded list: only merchants with a fresh Preview OK reach the review (the server's gate). */
export const rfmListPlan = ids => ({ kind: "rfm_list", cardId: null, label: "Send the off-waitlist email", ids, rows: [], extra: {}, on: () => true,
  will: "One merchant at a time: Analytics previews again, and Send Email is clicked only on \"Processed 1 request · 1 succeeded\". SENT only on Analytics's own sentence for that adID; anything already ledgered is skipped." });

/** Settings (#/settings, hub-settings.ts): save one option on THIS PC; null = back to hub.env / the default. A Sends
 *  option is saved only after Hold to confirm (`confirmed`), and the server logs it with the operator's name. */
export const saveSetting = (key, value, confirmed = false) => post("/settings", { key, value, confirmed });
