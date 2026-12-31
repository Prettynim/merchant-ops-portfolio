# Operating Rules — Merchant Issue Detection
# Young Min Kim — SDET @ 
# Merchant Issue Detection Testing | Playwright + TypeScript | 8000+ Shopify sites

---

## Project Overview

Testing 's Shopping Agent across Shopify and other e-commerce platforms.
Single Playwright automation framework that covers all 8000+ Shopify sites, plus the Merchant Issue Detection hub
(localhost:3336) that audits the MerchantPortal/MCP fleet and builds the ops workbook.

| Looking for | Read |
|---|---|
| the rules the code enforces | **Domain Rules** below |
| the Fix Queue write lanes, reports, alerts, auto-send, the kept run | [`docs/rules/fix-queue.md`](docs/rules/fix-queue.md) |
| what Today does with each export list (§7l) | [`docs/rules/today-hand-rules.md`](docs/rules/today-hand-rules.md) |
| read-only view, hand-over ZIP, demo mode, several operators, the app (§7k) | [`docs/rules/sharing-and-app.md`](docs/rules/sharing-and-app.md) |
| why a rule exists, an anchor case, a verbatim error | [`docs/RELEASE-NOTES.md`](docs/RELEASE-NOTES.md) — dated build notes, newest first |
| where a module lives | [`docs/rules/architecture.md`](docs/rules/architecture.md) |
| storefront test suites, page objects, test config | [`docs/rules/test-framework.md`](docs/rules/test-framework.md) |

> The files under `docs/rules/` are part of these rules (moved verbatim 2026-12-18 so this file stays short enough to load
> every session). **Before changing code in an area, read its file** — the pointer at each moved section names the modules.
> A new rule goes where its area lives; keep this file for the rules every change must respect.

---

## Domain Rules

Distilled from ~5 months of demo-build notes; these **still bind the code**. The full history —
every anchor case, verbatim error text and test count — is archived in
[`docs/RELEASE-NOTES.md`](docs/RELEASE-NOTES.md). Read that when you need the *why* behind a
rule or the exact wording of a live error; do not re-derive a rule from the code alone.

### 0. The one rule everything else is a special case of

> **UNKNOWN is never rendered as a verdict.** Not as "clean", not as `false`, not as "no gaps",
> not as "not onboarded". A signal that could not be read says so, in words, in its own
> column / bucket / count — and stays visible until a human decides.

Concrete forms: `stepGaps` returns `undefined` (not `[]`) when there is no `PiRow` ·
`notIndexed` is never folded into `clean` · a blank `IsJSEnabled` is not `false` · an unread
Discussion is never a clean slate · a blank "Last Triggered" means *no record*, not *never
fired* · a merchant with no rollup verdict falls to V2, never V1 · a page that could not be
probed lands in triage, never `widget_absent` · `pi === null` (before an index run) excludes
nobody.

> **No cell is blank without saying why.** A blank `Enrichment Blocker` meant five different
> things; every such column now carries an explicit source/reason value.

### 1. Ownership — who is billed for a failure

| Verdict | Meaning | Excludes merchant from work sheets? |
|---|---|---|
| **`JSON`** (`json_parse`) | a .NET parser trace — the same text has two opposite causes | **No** — checked **FIRST**, before any ownership rule |
| **Merchant** | a `MERCHANT_INGEST_RULES` signature, **on an ingestion step** | **Yes** |
| **Ours** | `OURS_INGEST_RE` — fails inside our process (OOM · our deserializer · index capacity / VectorIndex · an index shard whose state cannot be read, 2026-12-19: 236 merchants on one shard, a Metadata Update retrigger did not clear it) | No |
| **REVIEW** | **no rule matches this wording** | No |

> **The discriminator is WHOSE SERVER ANSWERED.** WooCommerce is self-hosted → a 5xx/429 from
> that origin is the **merchant's**. Shopify is a platform they do not run → the same status
> code is **ours**. Gated on `MERCHANT_ORIGIN_RE` (`woocommerce api` · `storefront for/request`).

> **5xx as a class, 4xx one rule at a time.** A 5xx is their server *failing* — match the whole
> class (`5\d\d` or any .NET 5xx enum name). A 4xx is their server judging *our request*, which
> may well be ours — so 401 `auth` · 403 `forbidden` · 404 `rest_route` · 410 `store_gone` ·
> 429 `rate_limited` are matched individually and **anything else 4xx falls to REVIEW**. A more
> specific rule still wins: `525` stays `tls`, `bot_protection` outranks a bare `403`.

> **REVIEW is an answer, not a fallback.** Guessing would either hide a bug of ours or mail a
> merchant about our own outage. `classifyBlocker`'s owner is offered as an *unconfirmed hint*.

> **A merchant wording on a NON-ingestion step is not filed merchant-side** — the rules were
> only ever validated against ingestion steps.

> **"We never read the store" and "we read it and it was empty" are different classes**
> (2026-09-21). `no_products` — *"No products were uploaded for advertiser x (processed 0).
> Verify the store has ACTIVE products published to the sales channel used by the app, and
> that the Storefront and Admin API credentials grant access to them"* — is merchant-side
> and **UNDETERMINED**: the portal names two causes and chooses neither. It ranks **below**
> every transport rule (a suspended host is the deeper cause) and **above** `non_json`. It
> is routinely THE answer to "why has this merchant not upgraded / left Processing" — every
> downstream step reads Skipped for want of a catalogue — so the blocking-gate cell names
> the label, never just "merchant-side blocked". Two guards: the credential branch is also
> how an **app-scope bug of ours** would read, so it rides on the row as an ours-hint; and
> the rule carries an `unless` veto (`OURS_INGEST_RE`) so an OOM / VectorIndex failure that
> ingested nothing is never filed as an empty catalogue.

### 2. Scope — who is out, and where they still appear

`isMerchantBlocked()` = `isClientBlocked` (WooCommerce credentials → re-OAuth) ∪
`merchantIngestBlocker()` (suspended host · CDN/WAF · REST route · maintenance · DNS · TLS ·
store gone · API auth · **empty catalogue** · non-JSON page). It is **the export's
out-of-scope gate**.

- **A test that never RAN is not a failure.** JS-disabled storefronts are off `Test Failed` (and its
  V1/V2 partition). Cut only when KNOWN disabled — `jsDisabledReason()`: the timeline says so **or**
  the portal's `IsJSEnabled` is explicitly `false`; a blank flag with a silent timeline is UNKNOWN and
  **stays**. Counted in the Summary, added back on the portal-reconciliation line, listed on
  **`Test Failed - JS Disabled`** (right after `Test Failed`; source · verbatim why · timeline), still
  on `Readiness`, shown on the MCP tab (`testFailedJsDisabled()`, the rows the run log subtracts).
- **`JS Unknown`** (after `Test Failed - JS Disabled`, written even when empty) — in-scope merchants
  whose `IsJSEnabled` is blank / `Unknown`: flag verbatim · timeline JS signal · latest Product
  Ingestion error + owner (`classifyIngestError`) · Product Ingestion step status · Webhooks · Webhook
  Store Signal · recommended move (timeline disabled ⇒ Script Email; no error ⇒ by hand; OURS ⇒ fix
  first; unclassified / undetermined ⇒ confirm; not indexed ⇒ UNKNOWN). Merchant-side blocked ones are
  counted by reason, never listed. **The browser checks them**: `POST /mcp/js-unknown-probe` or the
  index run's 'Probe storefronts' over `jsUnknownProbeTargets` (§7d path) — INACCESSIBLE ⇒
  `MOVE to Store Unavailable — browser CONFIRMED down` (first, outranks every text rule) · REVIEW ⇒
  confirm by hand · ACCESSIBLE ⇒ `Site UP —` + the old move · not probed ⇒ `NOT PROBED (UNKNOWN)`.
  **A password page is not a closed store** (2026-12-28, ops): on Today a storefront the browser found behind a password
  is never a Store Unavailable move — it gets the safety check re-run every 14 days (`password_safety`, docs/rules/today-hand-rules.md).
- **Merchant Testing and Processing have their own Test Failed** (Summary P2/P3 share; Visual Summary
  `TEST — <state>` blocks). `testOutcome()` is the one reading: failed = RAN and failed · JS-disabled
  = never ran · Not Run = no verdict in a READ Discussion · UNKNOWN = Discussion unread. **Not Run is
  never Test Failed.** `tests/test-failed-states.spec.ts`.
- **How long has it been failing?** (2026-12-18, P1 in `docs/MERCHANTPORTAL-GAPS-AND-HUB.md`.) `Test Failed` › `Failing Since (streak)`
  = `parseTestStreak()` (`product-index.ts`) over the same Discussion read: the run's own "Tests finished:" comments,
  newest first — failed runs in a row, since the oldest of them, and the pass before (or "never passed"). The status-change
  line mirrors a run: its FAIL is not counted twice, its PASS ends the streak. An unreadable result ends it as a lower bound
  (≥); nothing read is UNKNOWN in words, never 0 days. No extra request. `tests/pain-points.spec.ts`.
- **Did anything change after the failing test?** (2026-12-19, P1 evidence.) `Test Failed` › `Changed After Last Test?` =
  `changedAfterTestLabel()` over `newestFix()` (`bug-fixing.ts`) — the Bug Fixing ladder's own newest-fix rule (hub ledger +
  Discussion manual triggers; a test run — Discussion or the hub's `test_trigger` — is not a fix) and its `testFreshness`: a fix AFTER the test ⇒ `YES … re-run the test
  first` · older or none ⇒ `No … investigate` · no test time / Discussion unread ⇒ UNKNOWN. `tests/pain-points.spec.ts`.

> **A BLOCKER OUTRANKS THE STATE.** A P1 merchant with a merchant-side block is **out**; nothing may
> print `In scope` for it. The `Merchant-Side Ingestion` Scope column names the population the row
> was FOUND in (`main scan` vs `carve-out`). The Summary prints the subtraction —
> *in scope by state + eligibility* − *merchant-side BLOCKED* = **workable**.

- Defined **once**, next to the workbook (`mbByAd` / `mbAd` / `mbRow` / `notMb` / `piWork`); every
  sheet reads it. A blocked adID appears on exactly **two** sheets: `Merchant-Side Ingestion`
  (`Kind = Client Blocked (Re-OAuth)` · `Store Unavailable (Confirmed)`) and `Summary`. `Error
  Catalog` also lists them — it is about errors, not scope.
- **Main scope = Shipped · Flighting · Merchant Testing · Processing · Blocked on Merchant · Blocked on
  Safety · Bug Fixing** — `inMainScope()` (`retrigger-policy.ts`), a **whitelist** (P1–P3 +
  `MAIN_SCOPE_EXTRA_STATES`). **Blocked on Safety skips the safety gate**
  (`ParsedResult.safetyGateSkipped`, counted); eligibility applies to all. **In scope ≠ written**: the
  guardrail default is P1–P3, so the extra states' missing steps read `out_of_priority` until P4 / P5
  is ticked. `processing_all` pulls Bug Fixing as scope; **each Blocked state is read only by its own pull** (§2d,
  2026-12-18). Every other state has **no row on any sheet**
  and is counted by state. A known non-main Cosmos status excludes; an unknown one does not. Only
  absence from the pull reads `Upgraded to BA`.
- **…and only `CosmosMetadata.isEligible === "Eligible"`** — a **string** (`Eligible` · `InProgress`
  · `NotEligible`), not a boolean. Every other bucket (Not Eligible · In Progress · Unknown · Other =
  verbatim) is on `Not Eligible (Out of Scope)` and counted. `exportScopeOf()` is the one predicate
  (state, then eligibility), shared by `categorize` and Safety Cleared Not Progressed.
- **Removed, never dropped** — every carve-out is counted, named in the Summary, and logged.
- **WordPress and Wix are OUT of the daily pulls** (no retrigger tool exists for either) —
  `LiveDataset.excludePlatforms` on `mcp` · `processing_all` · `waitlisted_retrigger`.
  `excludedPlatformOf()` is THE predicate (`isWordPressMerchant()` reads `Platform` /
  `AgentKind = content`; `isWixMerchant()` reads `Platform`; blank is UNKNOWN and KEPT). They move to
  `ParsedResult.platformExcluded` (no sheet or index run sees them), are counted, and stay in the
  roster as `PlatformExcluded` (never "Upgraded to BA"). Uploads untouched. `tests/exclude-wordpress.spec.ts`.
- **`Merchant-Side Ingestion` covers EVERY state** — the one sheet the scope gate does not cut. The
  carved-out rows come from an **opt-in, MCP-only** sweep (`probeOutOfScope=1`,
  `ParsedResult.outOfScopeAdIds`) into `piOutOfScope`, read by that sheet only, marked `Out of scope`
  with their band. Not running it is **UNKNOWN and the Scope header says so**. `isMcpExperienceRow()`
  is the membership test; no Experience column ⇒ UNVERIFIED, and the header says that too.

### 2b. Priority per state — what the default scope is cut from

| Band | States | Default | Why |
|---|---|---|---|
| **P1 · Live** | Shipped · Flighting | ✔ | enrichment is expected here and an SLA is running |
| **P2** | Merchant Testing | ✔ | steps still gate them; enrichment not triggered yet by design |
| **P3** | Processing | ✔ | a missing step is worth firing once |
| **P4 · Blocked** | Blocked on Merchant · Blocked on Safety | ✘ | the block sits upstream of every step — a retrigger cannot clear it. **Export main scope since 2026-12-09**, but **only on its own pull** since 2026-12-18 (`stateShownBy`, §2d); still not a default WRITE band |
| **P5 · Out of scope** | Bug Fixing · Pending · Pending Analysis · Merchant Uninstalled · Store Unavailable · Waitlisted · Ready for Merchant · Waiting On Enrichment (2026-12-10 — were Unknown) | ✘ | not an onboarding population — **shown with its data**, never worked. **Bug Fixing** alone is export main scope since 2026-12-09 |
| **Unknown** | anything else | ✘ | its own band and its own count — never folded into P1, never quietly filed out of scope |

> **Default is P1/P2/P3 only.** Non-default is not forbidden — ticking P4/P5 works them
> deliberately, which is different from falling into them by accident. A segment made
> entirely of one non-default band auto-ticks it and says so; a segment silently filtered to
> zero rows reads as "nothing to do". Every removed merchant is counted and named per band.

`statePriority()` · `parsePriorities()` · `priorityBreakdown()` in **`retrigger-policy.ts`**
are the only definition. Work lists sort by band FIRST, then by actionability.

> **Every worked band needs a REACHABLE segment** (2026-09-30, ops). The Merchant Fixer's
> segments were MCP-wide · Processing (split by experience) · P4/P5 — so **P2 (Merchant
> Testing) had none**, despite being in the default scope with its onboarding steps still
> gating. `merchant_testing_mcp` / `merchant_testing_ba` in `merchant-fixer.ts` mirror the
> Processing pair exactly (`requireExperience` vs `excludeMcp`, no batch filter), and a test
> pins them AS a mirror so a second shape cannot become a second rule. Merchant Testing is
> **absent from `MF_SEG_BAND` on purpose** — that map ticks the band a segment is wholly made
> of, and P2 is already default, so listing it would widen the write scope for nothing.
> `GET /mf/segments` serves the map and renders the dropdown, so the client keeps no copy.

> **The CAP limits WRITES, not READS.** The fixer's Phase A audits **every** merchant in the
> segment, so the segment size is the run's real cost — Merchant Testing is 12,490 (1,273
> MCP · ~11.2k BA). `GET /mf/segment-count` pre-flights it (upper bound, before the
> client-side `excludeMcp` drop; `null`, never 0) and the dropdown shows it with an ETA.
> `bulk` is per segment and only the ~11.2k BA half carries it; every pre-existing segment
> keeps its original request profile, asserted by test. A **failed list page** is counted and
> reported as an INCOMPLETE segment — this audit is what writes are decided from, so a short
> list must never read as a small segment.


### 2c. The retrigger guardrail — MISSING + never triggered, and nothing else

> **A step is fired only when it is MISSING and has NEVER been triggered.** Everything else is a
> deny with a named reason. `stepRetriggerDecision()` in `retrigger-policy.ts` is the single gate;
> the Merchant Fixer's write path and the `Missing Steps (Action)` sheet both read it.

| Gate | Refusal | Why |
|---|---|---|
| in the selected priority bands | `out_of_priority` | a merchant nobody is working is not a candidate |
| a valid retrigger `stepKey` | `not_retriggerable` | POSTing a made-up key is a fix run that quietly does nothing |
| **MISSING**, not failed/skipped/no-status/na-timing | `not_missing` | a FAILED step already ran — read its error, bill its owner; the failure map is *sticky* |
| **never** triggered — ledger **and** Discussion, at **any** age — **VectorIndex and Enrichment only** (`ONCE_ONLY_STEP_RE`, ops 2026-12-16) | `already_triggered` | one-shot for those two. Every other step may be sent again after a person's review: still listed `STEP_RESULT_WAIT_MIN` (30) min after a send ⇒ offered again; `STEP_MAX_SENDS` (2) in a day ⇒ Human review; a step triggered and then FAILED goes to Needs your review, never a retry. (Text aligned with the code 2026-12-17.) |
| the state allows the step | `not_in_state` | `STEP_STATE_BLOCKS` — Client Config cannot be retriggered while Waitlisted |
| no upstream step still MISSING | `upstream_missing` | `STEP_PREREQS` — VectorIndex Product Index waits for Product / Collection Ingestion. Callers pass `missingKeys`; absent ⇒ no hold |
| the history could be read | `history_unknown` | UNKNOWN is never an invitation to write |

- **Two sources.** `verifyHistory` (default ON) reads the Discussion — the ledger recorded nothing for
  onboarding steps before 2026-08-21. Single-source verdicts are `never_triggered_unverified`,
  labelled `(unverified)`.
- **Asserted twice** — at detection and again immediately before each POST (the ledger grows during a
  run). That is what makes a double-fire structurally impossible.
- **Every refusal is named** — on the row, in the log, in `heldByCode`, and on `Held by Guardrail`
  (written even when empty).
- **A step the gate never SAW is not a refusal.** `stepCandidates()` (`retrigger-guard.ts`) is the one
  canonicaliser from the portal's rollup names to candidates, read by the sheet and the fixer, both
  through `analyzeSteps()`. A name outside `STEP_KEYS` is **KEPT** with `stepKey: ""` and refused by
  name, never dropped (dropping was platform-skewed: `ProductIndexCreation` · `AdvertiserEnrichmentConfig`
  · `CosmosDBOnboarding` · `AdvertiserSearchConfig` · `Enrichment Stage 2 status`). `(detail)` stripping
  is idempotent; MISSING outranks FAILED for one key; two names → one key fire once. **Naming a step is
  not firing it** — never invent a `stepKey`. `tests/step-candidates.spec.ts`.
- **Platform-BLIND.** No retrigger surface filters on platform; `Platform` rides beside the adID on the
  fixer's sheets and tab — reported, never a gate.

**Webhooks**
- **"No configurations found for the advertiser" ⇒ never register.** `noConfigGate()` (`webhook-list.ts`)
  holds the webhooks fix and the `WebhookRegistration` step as `no_configurations`; an unreadable
  summary holds as `onboarding_unread`. `/mf/webhooks/register` reads the same gate. `tests/webhook-no-config.spec.ts`.
- **A webhook error can say the STORE is gone.** `webhookStoreSignal()` (`product-index.ts`) reads it
  with the ingestion storefront-existence rules (suspended · Shopify 402 Unavailable Shop · DNS · TLS ·
  store gone · refused) and flags **12+ topics missing** (~3 is normally retriggerable). A HINT: verdict
  unchanged, rides on `Webhook Issues` (`Store signal`), Summary, fixer list. A revoked refresh token is
  `WEBHOOK_REAUTH_SIGNAL` (Blocked on Merchant, never Store Unavailable, never probed); on ingestion
  steps the same wording is `shopify_reauth` (determined, merchant-side). A store-existence claim earns
  the §7d probe (`storefrontProbeKind()`), listed on `Store Unavailable (Confirmed)`.
  `tests/webhook-store-signal.spec.ts`.

**The retrigger WALK** — `nextWalkStep()` (`retrigger-plan.ts`) is THE order: Advertiser config >
Product Ingestion > Collection Ingestion > VectorIndex Product Index > VectorIndex Collection Index > Webhook
Registration (step, or missing topics) > Metadata Update > Enrichment Pipeline. Only the FIRST gap.
**VectorIndex fires on MISSING or FAILED**, on its own per-merchant approval, under `MILVUS_DAILY_CAP` (20).
Any other FAILED step, a VectorIndex / Enrichment step tried once (other steps: `STEP_MAX_SENDS` a day), a step with no portal key, ≥12 topics and every UNKNOWN
STOP the walk for a human. Each write still passes `stepRetriggerDecision`. Keys = the tool page's
dropdown (`TOOL_STEP_OPTIONS`, 13; every config gap is one `CosmosDBOnboarding`; `docs/PORTAL-TOOLS.md`).
`tests/retrigger-plan.spec.ts`.
- **Waitlisted is a Today walk state since 2026-12-29** (ops: "yes add Waitlisted to Today" — the MCP Only export listed ~100
  Waitlisted steps "Yes — never triggered" that Today never offered). `isWaitlistedState` (retrigger-policy.ts): walked like Bug
  Fixing, without ticking P5 (`inPriority` and the guardrail's priorities); Client Config is still refused there
  (`STEP_STATE_BLOCKS`) and VectorIndex keeps `MILVUS_DAILY_CAP`.
  `tests/no-walk-waitlisted.spec.ts`. **Safety cleared, not moving** on Today lists active merchants only (Waitlisted ·
  Processing · Merchant Testing · Shipped · Flighting); the export sheet keeps every row.
- **Today's walk states** (`isTodayWalkState`, 2026-12-17, ops; Waitlisted added 2026-12-29, above): P1–P3, Bug Fixing, Pending / Pending Analysis and Waitlisted —
  the walk, the chain, the readiness lane and the send-time check. **…and every manual retrigger card** (2026-12-18, ops: a
  "Retrigger Metadata Update" card offered 50 Waitlisted merchants and the send refused 50 of 50): `todayStateRefusal()`
  (retrigger-policy.ts) is the ONE state rule — the send's `inPriority` and the manual cards (unclassified Metadata Update,
  stale enrichment, 404 Product Ingestion, skip-live Enrichment, 30-day refresh, tests) both call it; a card not offered is
  counted by state (`FixQueue.manualStateHidden`) and said on Today (`manualStateNote`). The BoS safety re-run keeps its own gate. The rest of P5 is not walked. The walk also takes **Product / Collection Ingestion** from the Step Matrix (as
  Brand Voice / Client Config) — only from a step table that HAS rows (an empty one is onboarding never started).
- **Step chain.** One missing step is a card; two or more run as a chain on one approval. **A chain never sends a VectorIndex
  build** (2026-12-17, ops: "Product / Collection Index need manual review"): it stops right before one and the merchant
  goes to the VectorIndex card (its own approval, the daily cap). Quick steps
  (`QUICK_STEPS`: All Advertiser Configs, Webhook Registration, Metadata Update) are sent back to back in
  one re-check. One still listed 30 min later is sent again; 2 sends in a day → Human review. VectorIndex only
  after its Ingestion clears. The chain ends only when the Onboarding tab and the Batch Check agree.
  The Advertiser Onboarding page run stays by hand (no-payload merchants only) — unless `FIX_QUEUE_CONFIGS_SEND` (below).
- **Pending with only AdvertiserEnrichmentConfig left**: on Pending Analysis the walk turns it into the
  Enrichment step (a one-step card); once sent, the Waitlisted rule is asked at once (Readiness green +
  eligibility InProgress) and the merchant moves. Every move or hold is in the chain log. Elsewhere the
  gap is by design (the Batch Check agrees).

**✅ Fix Queue** (① walk · ② moves · ③ pre-onboarding · ④ off-waitlist · ⑤ DONE · escalation · ⑥ · ⑦ coverage · the send queue · review tokens · the day · midnight reset · Daily / Weekly report · alerts · auto-send · Step Matrix priority · the kept run · activity cards) — **moved verbatim to [`docs/rules/fix-queue.md`](docs/rules/fix-queue.md). Read it before touching any `fix-*.ts`, `daily-report.ts`, `weekly-report.ts`, `alerts.ts`, `activity.ts`, `loaded-run.ts`, `step-priority.ts`, a Fix Queue route or Today.**

> **Enrichment guardrail only after a trigger on record (2026-12-16 23:14, ops, every state):** when the
> merchant's Discussion is read and shows no Enrichment trigger, and the hub ledger has none, the guardrail's
> not-Live, age and still-running rules are not applied and the send goes. Still held: Completed, a blocking
> pipeline skip, Unsafe without ATS, the priority scope, and once only after a trigger is on record. An unread
> Discussion keeps every rule. The walk's own rules (e.g. Enrichment by design in Processing / Merchant
> Testing) still decide whether a card exists. (The Pending Analysis card's exception below still applies.)

**Enrichment is its own branch, and it outranks the never-triggered rule** — a queued enrichment is
left alone even when nobody ever fired it:

| State | Verdict |
|---|---|
| Queued / In Progress, inside the stall window | `enrichment_running` — **left alone**; a backlog is fine |
| Queued / In Progress, no movement past `ENRICHMENT_STALL_HOURS` (24) | `enrichment_stalled` — **fired** |
| Failed | `enrichment_not_processing` — **fired**, it is not in the queue |
| In Progress with **no timestamp** | `enrichment_age_unknown` — **not fired** |
| Missing below P1 | `enrichment_by_design` |

- **A trigger the pipeline DISCARDED is not a trigger that ran.** The Discussion pairs `… triggered
  manually` with `Enrichment was skipped (reason: X)` (`already_triggered` ·
  `enrichment_already_in_summary` · `not_live`). `enrichSkips` keeps every event; `discardedTriggers()`
  pairs them within `TRIGGER_DISCARD_WINDOW_SEC` (180). Sheet `Enrichment Skipped (Discussion)`, keyed
  by merchant; `Missing Steps (Action)` never reads "never triggered" for a discarded step.
  `Enrichment Skipped` column = `enrichmentSkipLabel()` (UNKNOWN · `none` · `SKIPPED ×N (reasons)`);
  `not_live` on Shipped/Flighting is flagged `⚠ NOT LIVE while Shipped`.
  **Who sent them** (2026-12-18, P2): `Discarded — Sent By` = `discardedBySender()` — every discarded trigger grouped by the
  Discussion's poster; one the hub's ledger shows it sent (an enrichment send within the discard window) is counted
  `from the hub`; a `*_processor` poster is automation; no poster is UNKNOWN. `tests/pain-points.spec.ts`.
- Read the live state from the summary's **own step table**, never the rollup.
- **`Safety Cleared Not Progressed`** — a `FALSE_POSITIVE_CONFIRMED` block that was cleared but the
  merchant is not in Merchant Testing / Shipped. Scans the **main-scope rows of `allRows`**; cleared
  merchants out of scope are counted on the scan note. Two sources named on the row: the Discussion
  (`parseSafetyClearance` → `PiRow.safetyClearance`; `undefined` = not read, `[]` = read and clean) and
  **any cell of the export row** matched by value (so `pi === null` excludes nobody). Confirmed ≠
  requested; no timestamp ⇒ age UNKNOWN; merchant-side rows KEPT (`Whose side is it on?`). Patterns:
  `MCP_SAFETY_CLEARANCE_RE` · `MCP_FALSE_POSITIVE_RE`.
- **Enrichment Stage 2 Queued / In Progress is RUNNING, in every state** (2026-12-28, ops: "If Enrichment status appeared as
  Queued or in progress, should be excluded, since it takes time. normally these never failed, but it take the time.";
  live: indiacosmeticsschweiz, Shipped, Queued, went to its owner as "still not fixed"). `enrichS2Route()` reads it as
  `by_design` with the words "running … left alone" (Today, Who Fixes It, triage, coverage); `enrichExactError()` answers
  `running` (no skip-live card, no escalation). Only **NotStarted** on a Live merchant escalates; Failed and stale unchanged.
- **`woocommerce_zero_publish` ends the matter — no action** (2026-12-29, ops: after an Enrichment send on a Bug Fixing merchant
  the Discussion answered "Enrichment was skipped (reason: woocommerce_zero_publish)" — "since this is 0% meaning no action
  requested"). `NO_ACTION_SKIP_REASONS` / `noActionSkipOf()` (fix-manual-rules.ts): the NEWEST skip carrying it makes Enrichment
  Missing expected — the Bug Fixing ladder answers `NO ACTION — publish 0%` when nothing else is not green (off every Today card,
  counted `FixQueue.retestNoAction`; anything else still open stays FIX CONFIG and names it), and the after-send check answers
  `no_action` (a manual Enrichment send and the walk's Enrichment step), never "failed". `tests/enrich-no-action.spec.ts`.
- **Readiness Enrichment FAILED is the Enrichment step** (2026-12-29, ops: rkj0tw-62, Shipped, sat on the no-key card as
  "AdvertiserEnrichmentConfig — not in the retrigger order" — "This is actually Enrichment Failed on Readiness"). `walkPlanFor`:
  when the LIVE Readiness reads Failed (`enrichFailedOnReadiness`; unread changes nothing) the config gap becomes the Enrichment
  step — sent once under the guardrail, then the tried-once stop escalates to the Enrichment owner. `tests/enrich-no-action.spec.ts`.
- **Orange and grey on the dashboard are EXPECTED** (2026-09-03): Orange = Missing enrichment on
  Shipped/Flighting, grey = the enrichment backlog. **Red (Failed) is the only column to work.** Remove
  the dated MCP-tab legend once the cohort has drained.

### 3. Double verification — a failure needs TWO agreeing sources

The Onboarding tab publishes a failure three ways and they routinely disagree, because the
per-step **Step Failure Reasons** map is **sticky** across retry attempts.

| Verdict | Meaning |
|---|---|
| **confirmed** | ≥2 sources agree |
| **stale** (*FALSE ERROR*) | a *reason* contradicted by the step's own current status, or superseded by a sibling (`productIndexCreation ↔ milvusProductIndexCreation`) |
| **disputed** | the portal's rollup says Failed, its own step table says Success — **no count moves**, a human breaks the tie |
| **unverified** | only one source could speak — UNKNOWN |

> **`stale` NEVER removes a row from `failedSteps`.** The rollup stayed authoritative after the
> 2026-08-17 fix (reading step objects alone MISSED real failures). Only what is *reported as
> the current blocker* changes.

Attempt integrity is the second axis: timestamps cluster into attempts (gap > 6h), so header
"Overall Time Elapsed" and "Onboarding Start Time" sum/date **all** attempts, not this run.

### 4. The portal's own verdicts outrank our derivations — within scope

- **Fully Onboarded** makes leftover step errors stale — onboarding-derived signals only;
  Enrichment / BrandVoice / ClientConfig still gate. Every ignored error is named on the row.
  `computeGreenReady(trustFullyOnboarded)` defaults **false**; only the Test Failed surface passes `true`.
- **Onboarding failures are tracked only when the portal says NOT completed.**
  `onboardingOverallStatus.isCompletedSuccessfully === true` ⇒ off `Onboarding Failures` · `Failure
  Rollup` · `onboardingErrorsByGroup` (`completeIgnored`), each named on `Onboarding Ignored
  (Complete)`. `false` **and UNKNOWN** stay tracked. Step Matrix / Verification / Error Catalog unchanged.
- **Readiness tab gates enrichment; the Onboarding step only cross-checks it.** Never swap them.
- **Enrichment before Live**: *Missing* is by design; **Failed is never expected** and is tracked in every state.
- **The portal contradicting itself** → `MerchantPortal UI Mismatch`, one row per (merchant, check),
  `uiMismatches()` (`product-index.ts`). Anchor bfab43-96. Checks: Stage 2 null · Readiness ↔ Complete
  Callback · summary `success` ↔ status container · rollup Failed ↔ row Success · stale reason ·
  "Completed Successfully: Yes" with failed/missing listed. No count moves. `analyzeSteps` keeps
  `success` / `tableStatus` apart on `allSteps`.
- **Rollout % is read, never inferred** — only from the Discussion: `Pre-publish applied (default
  percentage: N)` is LIVE (100 = ready, 0 = not live); `pre-authorized … (pending …)` without APPLIED
  is not live; `revoked` cancels. `parseRollout` / `rolloutPercent` / `rolloutLabel`; `Rollout %` is
  blank (never 0) when nothing was applied or the Discussion was unread, and `Rollout` says which.
- `EXPECTED_STEPS` is the portal's 15-step table (MISSING is derived). `shopifyOnly` steps are absent by
  design on WooCommerce; an **empty platform** skips them.
- **Skipped is not a failure** (checked first — it can carry `success:false`); "Success but N/A timing"
  is not an error.
- **Enrichment only, or more?** `Enrichment Issues` carries `Enrichment Only?` + `Other Issues
  Remaining` (`enrichmentOnlyCheck()`): non-enrichment verified failed steps · real MISSING · BrandVoice
  · ClientConfig · a test that RAN and failed. Unread ⇒ UNKNOWN. `tests/enrichment-only.spec.ts`.
- **Enrichment Not Started — whose side?** Columns `Not Started — Whose Side?` · `Why Blocked` ·
  `AdvertiserEnrichmentConfig` · `'Already in Summary' Skips` · `Product Index (steps)` · `Evidence
  (verbatim)` on the `EnrichmentStage2 Issues` part. Rows: Readiness not green AND (Not Started · AEC
  missing · `enrichment_already_in_summary` skip). `enrichmentStallOf()`, index first: INDEX ·
  ENRICHMENT · EXPECTED (index built, not live, no rollout > 0) · UNKNOWN. Merchant-side counted, not
  listed; a not-started merchant not on the part is named on the Summary. `tests/enrichment-not-started.spec.ts`.
- **Live Without Enrichment — the list for Engineering** (2026-12-18, P3). One tab (WORK, after `Enrichment Issues`):
  the Shipped / Flighting rows of the same Failed · In Progress · Missing lists, one per merchant, oldest first — Stage 2 ·
  last status time · days and age bucket (`enrichmentAgeDays` / `enrichAgeBucket`; no time ⇒ UNKNOWN, never "< 1 d") ·
  whose side (`enrichmentStallOf`, else `enrichSkipCheck`; In Progress past the stall window is `STALLED`, never RUNNING) · stages · failure reason · AEC · index · discarded triggers
  and `discardedBySender` (Discussion unread ⇒ UNKNOWN). The Summary counts it by age. Read only; written even when empty.
  `tests/enrichment-not-started.spec.ts` · `tests/pain-points.spec.ts`.
- **Enrichment Skipped — index block or a Stage failure?** The index run reads the Enrichment tab per
  merchant (`GET /portal-api/merchants/enrichment-config`; the fleet-wide list answers 504; 404 "No enrichment
  config found" = NO CONFIG; anything else unread = UNKNOWN). `enrichSkipCheck()`, first match: UNKNOWN
  (payload) → INDEX BLOCKED (`indexBlockOf()`, shared with `enrichmentStallOf`) → UNKNOWN (tab) → NO
  CONFIG → STAGE FAILED → RUNNING → COMPLETED → NOT STARTED. Stages are judged one by one
  (`overallEnrichmentStatus` can read Completed with Stage 2 Failed — jnjc6j-xp; Stage 2/3 carry only
  `failedCount` / `lastFailedAt`). A stage that failed BEFORE an index step last completed
  (`enrichFailurePredatesIndex`, by `endAt`; undated never guessed) is **STALE — reset the config, a
  retrigger is discarded** (anchor 68qerr-s0). `enrichStageFailureWhy()` is the one sentence. Summary
  block `ENRICHMENT TAB — Stage failures` over every indexed non-merchant-blocked merchant
  (`enrichStaleFailures`). `tests/enrichment-skip-check.spec.ts`.
- **A retrigger is judged by the NEXT RUN** (`issue-tracker.ts`). Every complete live run writes
  `data/issue-snapshots/<dataset>/<ts>.json` (Missing Step minus fleet-wide / by design · verified
  Failed Step · Product Index failed / not reached · Merchant-Side · Webhook missing · Enrichment Failed ·
  Test) and diffs it with the previous run of the SAME dataset: RESOLVED · STILL THERE · LEFT SCOPE ·
  LEFT THE PULL · UNKNOWN · NEW, each with `Retriggered Between Runs`. **LEFT and UNKNOWN never count as
  resolved.** Sheet `Resolved Since Last Run` (written even with no baseline) + Summary; the Report's 🔁
  card reads the same snapshots first (`judgeByRuns`). `tests/issue-tracker.spec.ts`.

### 5. One rule, two surfaces

Whenever a tab and the export answer the same question they call the **same function** —
`smCell` ↔ `matrixCell`, the Step Matrix tab ↔ `merchantBlockedReason()`, both HTML email
parsers ↔ one canonicaliser, the Merchant Fixer's write path ↔ `Missing Steps (Action)` at
**both** levels — `stepRetriggerDecision()` for the verdict and `stepCandidates()` for what
reaches it (§2c) — all three platform surfaces ↔ `platformLabel()` (§6), and the MCP tab's
TODAY panel ↔ the Visual Summary's TODAY block ↔ `dailyTriage()` via `buildTriage()` (§7c).
Two copies of one rule drifted and shipped a bug; a test now pins
each pair together. **Never re-implement a verdict locally — and never re-implement what a
verdict is asked ABOUT, either: the local copy drops the rows it cannot parse.**

### 6. Portal & platform footguns (each cost a live bug)

| Footgun | Guard |
|---|---|
| `GET /portal-api/merchants?<unknown filter>` returns **HTTP 200 with the entire 51k list** | re-filter client-side, warn loudly, abort if nothing matches (`loadSegment` · `fetchMcpBrands`) |
| `?search=` likewise answers with everything it did not understand | match rows back to the adIDs actually asked for |
| Repeated `--reporter` flags **do not stack** in Playwright — the last one wins | one comma-joined flag |
| Gemini in Chrome opens a `gemini.google.com/glic` target in the debug Chrome and Playwright's `connectOverCDP` **hangs** on it (2026-12-12: two MCP pulls failed; closing the target does not help — Chrome reopens it) | both hub launchers start Chrome with `DEBUG_CHROME_FLAGS` (`--disable-features=Glic`, `portal-host.ts`); a failed attach checks `/json/list` and names Gemini and the way out (`GLIC_HINT`) instead of a bare timeout. New code attaches with `cdp-raw.ts` |
| **The debug Chrome hung or "reloaded"** (2026-12-18, ops): 11 callers attached their own way (`connectOverCDP`, two with no limit), hung on Gemini / address-bar targets, and could NAVIGATE the user's portal tab; a hung Chrome kept the Run dialog's requests open until the browser ran out of connections | **`HUB_CHROME=v2`** (hub.env, set by a person; off by default; never in demo mode) — `debug-chrome.ts` is the one door: `chromeHealth()` (Chrome's own HTTP endpoint, 3 s, no attach) · ONE hub-owned tab on the portal (`CdpTab`, never the user's tabs, never navigated off the portal) · every call bounded by its timeout + a watchdog that resets the tab · a closed socket fails all in flight at once · `hubBrowser()` stands in for the Playwright Browser. Through `attachDebugChrome`: `connectCdpRetry` (pull, index run, sizes) · `connectPortal` (incl. the Fix Queue's POSTs — in-page fetch, the browser adds Referer / Origin) · Step Matrix · Status & JS · Discussion · **Merchant Fixer** (classic now bounded 20 s; it had no limit) · Email Tools' MerchantPortal read. The portal FORM pages (`playwrightFormUi`) need a real page: the hub page's `context().newPage()` is ONE classic attach bounded `FORM_ATTACH_MS` (20 s), a new tab closed after the submit. Classic on purpose: Email Tools' Analytics tab (navigates Analytics) and the storefront checker (its own browser). Default on + classic removed only after a live trial. `GET /mcp/chrome` · `POST /mcp/chrome/reset`. `cdpReady()` is bounded (3 s) in both modes. `tests/debug-chrome-browser.spec.ts` (headless Chrome on its own port + a fake portal) · `tests/cdp-attach-retry.spec.ts` |
| A visible debug Chrome gets clicked, reloaded and closed by hand while the hub works in it (2026-12-18, ops: "run the debug browser hidden … if signed in checked then shadow mode") | **Shadow mode** — `HUB_CHROME_HIDDEN=headless` (no window) or `offscreen` (a normal window off the screen) in hub.env, set by a person; off by default, never in demo. `chrome-shadow.ts` (`shadowLaunch`, pure, deps injected): Launch Chrome starts it hidden, then the SIGN-IN IS CHECKED (`portalSignedIn()`, debug-chrome.ts: the brand list from the hub's tab — no tab is opened while nobody is on the portal, so a person signing in is never interrupted): signed in ⇒ stays hidden · not / UNREAD ⇒ closed and opened ON SCREEN to sign in, checked every 10 s for 15 min, then hidden again once no portal call is in flight (`portalCallsInFlight`) · signed in on screen but the hidden one refused ⇒ back on screen and STOP (`hidden_refused`: try `offscreen`), never a loop. Only a Chrome the HUB started is ever closed (`hubStartedChrome` / `closeHubChrome`, Browser.close); one already running is only reported. Only the MerchantPortal sign-in is checked — Analytics (Email Tools · Script send · off-waitlist) still says its own sign-in wall. `GET /mcp/chrome` → `shadow`; `GET /mcp/status` → `chromeShadow` drives a header chip (hidden · signed in · sign in on screen · refused · did not start), drawn only when the mode is on. `tests/chrome-shadow.spec.ts` |
| **"The browser is not opening and losing connection"** (2026-12-23, ops) — (1) the list pull and the index run attach ONCE and read for 20–30 min through one page: a closed/reloaded tab, a restarted Chrome or a dropped CDP socket made EVERY later merchant UNKNOWN; (2) shadow mode waited only for the hub's OWN tab calls before closing Chrome to hide it, so it could close Chrome under a running pull; (3) Launch Chrome answered "already running" and showed nothing when the port held a leftover headless (shadow) Chrome or a minimized / off-screen window; (4) the storefront check's Chromium start failed in the hub ("Target page, context or browser has been closed") with no other browser to try, and a browser that went away mid-check turned every later store into REVIEW "Probe threw" | (1) `cdp-resilient.ts` `resilientPage` — `openPortalPage` + `longReadPage` (product-index.ts): a LOST CONNECTION (`isConnectionLost`, never a timeout or an HTTP error) reconnects — one reconnect shared by every worker, at most 5 per run — and the call is tried once more; past the cap the row reads UNKNOWN as before · (2) `holdChrome()` for the life of `enrichProductIndex` / `fetchMcpBrands`; shadow mode now waits on `chromeInUse()` (hub tab calls + held runs). `portalCallsInFlight()` is unchanged, so the form attach is not slowed · (3) `openDebugChrome()` for `/mcp/launch-chrome` and `/ds/launch-chrome` when shadow mode is off: not running ⇒ start · a HEADLESS Chrome on the port (`/json/version` says HeadlessChrome — only shadow mode starts one) ⇒ closed and started with a window · a windowed one ⇒ its window brought on screen (`Browser.setWindowBounds`). A spawn error is kept (`lastChromeLaunch`) · (4) `launchProbeBrowser` goes down `probeLaunchPlan()`: Playwright Chromium ×2 → installed Chrome → installed Edge, every error logged in full; `probeStorefronts` starts the browser again when it goes away (`browserGone`, at most 3) and checks that store once more — never a verdict about the store from a broken browser. **Visible or headless**: `HUB_STORE_CHECK_BROWSER=visible` in hub.env (unset = headless) or Run › "Show the store-check browser" (`POST /mcp/store-check-browser {visible}`, until the hub restarts) — every storefront check (index run, Fix Queue, Run › Check storefronts, Tools › Accessibility). **Manual tools never run hidden** (ops: "Final Email and Script Email send is not working … all manual tools should not be headless"): a headless Chrome cannot show the Analytics page a person presses Send on, shadow mode checks only the MerchantPortal sign-in (never Analytics's), and Chrome treats a window parked off screen as hidden, so Analytics's table may never render. `ensureVisibleChrome(tool)` runs before Email Tools' Final / Script / Follow-up page (`autoClean`), the hub's Script send (`POST /mcp/fix-queue/script`; not on screen ⇒ every row NOT SENT, nothing clicked) and Ready for Merchant: not running ⇒ start with a window · headless ⇒ wait ≤ 60 s for held reads, close, start with a window · windowed ⇒ on screen. Shadow status `manual` until Launch Chrome hides it again · **Launch never ends without a window** (2026-12-24, live: "Chrome is auto-launched with --remote-debugging-port=9222, but the debug browser is not opening"): Chrome lets ONE process own a profile, so an old debug Chrome still holding `chrome-debug-rfm` (hidden, or hung without its port) took every new start and showed nothing. `startDebugChromeWindowed()` (openDebugChrome · ensureVisibleChrome): start · no port in 15 s ⇒ end the debug-PROFILE processes only (`debugChromeProcesses`, Windows process list; never the person's own Chrome) and start once more · still none ⇒ the reason in words (spawn error, or a policy turning remote debugging off). `GET /mcp/chrome` now shows `kind` (headless / windowed), `hiddenSetting`, the debug-profile `processes` and `lastLaunch` · Run › New pull › **"Run it whole — one pull, no parts"** for a population the size splits (e.g. All Processing / Merchant Testing). `tests/browser-connection.spec.ts` |
| `page.evaluate()` / `page.title()` accept **no timeout** | `withDeadline()` + a per-site budget |
| `?search=a,b` (2+ adIDs) answers **nothing** (2026-12-19, live: every move read "state could not be re-read"); 8 searches at once all ran past 20 s | `searchBrands` asks ONE adID per request, 3 in flight, a miss once more alone (`portal.ts`). `tests/portal-search.spec.ts` |
| `?search=<adID>` does **not find a merchant in Blocked on Merchant** (2026-12-28, live: two moves there read UNKNOWN after the portal answered success; 92 Store Unavailable moves read moved with the same search) | `readStatesWithin` (`fix-move.ts`): a miss is asked again with `&status=` — the move's from / target state, then Blocked on Merchant / Safety; still missing stays UNKNOWN. Every move / pre-onboarding state read. `tests/fix-move.spec.ts` |
| A **401** with the sign-in still good — the hub tab's session went stale; a page refresh fixes it (2026-12-23, ops) | `refreshHubSession()` (`debug-chrome.ts`): the HUB's tab is reloaded once (never a user's tab), the brand list asked until 200 (≤ 45 s), the request asked again; not repeated within 60 s. `tests/session-refresh.spec.ts` |
| Every form send opened a NEW tab and a busy tab hung the attach (2026-12-19/23, ops: "use the same window for all of the work") | ONE work tab, reused and brought to the front, one form at a time (`serialForm`, `portal-forms.ts`); in v2 that tab is driven over ITS OWN websocket (`form-tab.ts`, 2026-12-24 live: `connectOverCDP` still timed out with the hub idle — Playwright attaches to every tab), so no other tab can hold a send; classic keeps the Playwright attach (waits for quiet, tries twice, `attachWithRetry`). `tests/form-tab-browser.spec.ts`. Settings › **Send retriggers through the tool page** (off by default) sends every onboarding-step retrigger on the Retrigger Step page in that tab, one merchant per submit (`sendStep`, `fix-walk.ts`). `tests/tool-page-send.spec.ts` |
| Shopify 429-throttles retrigger writes | `retrigger-guard.ts` — 1 write-run/day · 2h advertiser cooldown · 6h step cooldown · 15/hr cap · ledger |
| A pasted adID list carries URLs, BOM, U+200B, bullets — all landing on the **first** token | canonicalise both sides; `https-` is a legal adID prefix, not a scheme |
| **Only Shopify is provable from an adID.** WooCommerce and WordPress share the same dot-slugged shape, so a non-`myshopify.com` id names no platform | `platformLabel()` in `product-index.ts` — the ONE rule, read by the export, the Step Matrix tab and the Merchant Fixer. The portal's own `Platform` wins; with none it answers `Non-Shopify (unknown)`, never a guess. An earlier copy said "WooCommerce" for every non-Shopify adID and silently relabelled every WordPress advertiser |
| The portal **moved hosts** (2026-11-20, → `*.azurefd.net`): the old host answered 401 HTML to a signed-in session, read as "sign in" | ONE host in `portal-host.ts` (`MERCHANTPORTAL_BASE_URL` overrides); the list-fetch error names the HTTP status |
| The new host answers **HTTP 403 (empty body) to any POST without `Referer`** (2026-11-23) — GETs pass, so every webhook batch read `Unknown — no webhook result` and every Merchant Fixer write would be refused | every MerchantPortal POST sends `PORTAL_POST_HEADERS`; a failed webhook batch writes its HTTP status onto each row, never a bare "no result" |
| `POST /portal-api/merchants/webhooks` **checks a batch serially and stalls at random** (2026-11-30, measured): 20 ids = 58.5s, 50 always overran the gateway's 60s → 504 → the whole batch UNKNOWN; ~1 in 10 single requests also stalls, and the same adID answers in ~1s when asked again | **One adID per request** — what the portal's own Readiness tab sends. `fetchWebhookStatuses` (exported; the Merchant Fixer's two webhook checks call it too): 32 in flight (8 → 1.5/s · 16 → 1.9/s · 32 → 3.3/s), 25s timeout, retries after 1s/5s, one slow second pass (4 at a time) over what stalled through every retry, 25 in a row failing ⇒ the rest UNKNOWN at once; a 4xx is not retried. There is no batch size to tune. Pinned by `tests/webhook-check.spec.ts`. Opt-out: **Skip webhook check** (`skipWebhooks=1`) — Shopify rows read `NOT CHECKED` (UNKNOWN, own count, `PiRow.webhookSkipped`). `IssueSnap.unreadCats` makes an unread webhook UNKNOWN, never RESOLVED/NEW. Pinned by `tests/skip-webhooks.spec.ts` |
| The list payload has **no readiness fields** — safety/enrichment live only on `/portal-api/merchants/readiness` | never read `SafetyCheckStatus` off a list row |
| `safetyCheckStatus: null` is the portal's "Not Run" | a null readiness payload ≠ a never-run check |
| SheetJS **throws** on a cell > 32,767 chars — a verbatim portal error (a storefront's HTML page) is copied into ~20 columns; on an all-merchants run it killed the hub (exit 1, every tab's results lost) | every hub export writes via `writeXlsx()` (`shared.ts`), which clips with a visible `TRUNCATED` marker; a throwing route answers 500, never exits |
| The portal **echoes the storefront's whole reply** into an error — `Content fetch failed for store https://example.invalid (page 1). Status: Forbidden. Response: <!DOCTYPE html>…` (~75k chars) | `boundErrorText()` where error text enters a PiRow keeps the portal's sentence verbatim and cuts the body with a stated note + page `<title>`; rules read head + `<title>` only (markup never classifies); `errorSignature` drops the body and the URL host; the `not_reached` copy is never catalogued beside the step it came from |

### 7. Store classification — `site-verdict.ts` is the single classifier

> **A. Text never outvotes structure.** A page carrying products / a cart / Shopify sections is
> a live storefront whatever the marketing copy says. Barriers are detected **structurally**.
> **B. Only a browser can condemn a site.** Bare HTTP is a pre-filter that emits a *hint*.

**Banned as barrier signals** — `be the first to know` (stock Shopify Dawn footer), `coming
soon` in raw HTML, `store.*is.*private`. A bot challenge, a browser 5xx or an empty render →
**REVIEW**, never INACCESSIBLE. Interstitials are accept-and-continue only (`NEVER_CLICK_RE`
blocks decline / reject / opt out / leave / log out).

> Known bias, deliberate: the DOM probe counts commerce markup regardless of visibility, so a
> store behind a full-screen gate reads live. `visibleCommerce` reports the mismatch loudly.

> **The AUTOMATIC store checks are fast — a STRUCTURAL HTTP answer decides first** (2026-12-29, ops: "we need solution cannot
> use with 1 hours wait time … better solution detect quickly"; live: Blocked on Merchant's 767 store suspects ran 302 in an
> hour, ~48 s a store in the browser). The one exception to B, and only for the checks a pull starts by itself (Store suspects ·
> JS Unknown · Closed* Blocked on Safety): `httpTriage()` (`store-http-triage.ts`) — DOWN on no name · refused · a redirect to
> `/password` ("Password protected", the browser's own words) · the ROOT answering 402 / 404 / 410 / 423 (the browser files
> every 4xx as an error page too; live sample: 60 of 60 flagged stores decided in 0.8 s — 402 "Unavailable Shop" in 8
> languages, 423, 404) · UP on the store's own product list as JSON (Shopify `/products.json`, WooCommerce Store API).
> 401 / 403 / 429 / 5xx / timeout / TLS / plain HTML ⇒ the browser, as before (a wall judging OUR request is no verdict).
> The rest go to the FAST browser (`probeStorefronts({ fast })`: no images / video / fonts, no chat-widget wait, 30 s load ·
> 20 s paint · 75 s a store, 8 at once; past it REVIEW, never down), started only if a store needs it. A split pull runs
> these checks ONCE, after its last part (`sweepWaitsForParts`), never between parts. A check a person starts by ticking
> stores still opens every store in the full browser. Evidence says `HTTP answer, no browser`. `tests/store-fast-check.spec.ts`.

### 7d. Store Unavailable — the portal HINTS, the browser CONFIRMS

> **The index run can browser-confirm a dead storefront** (2026-09-24).
> `probeStorefronts()` in `accessibility.ts` runs the SAME
> phase1 → phase2 → `site-verdict` path the 🔍 Accessibility tool (🧰 Testing Tools) runs; the classifier is not re-implemented,
> which is the only way that tool and this workbook keep agreeing about a storefront. Opt-in: `POST /mcp/index-run?probeStorefront=1`, or the tick box on the tab.

> **§7B is the whole point.** A merchant-side blocker means the merchant must fix something;
> it does **not** mean their shop is gone. The portal's wording only earns a merchant a LOOK —
> the browser is what may condemn the site, so a move to Store Unavailable never rests on
> error text alone.

> **Only blockers that CLAIM the shop does not exist are probed.**
> `storefrontSuspectKind()` in `product-index.ts` is the list, and it returns the KIND rather
> than a boolean so the row can say what earned the probe: `account_suspended` · `dns` ·
> `tls` · `store_gone` · `maintenance` · `refused`. Excluded, each for its own reason —
> `credentials`/`auth` (an API-token problem; the shop is usually up and selling) ·
> `rest_route` (the REST API is off, the storefront in front of it is fine) ·
> `bot_protection`/`forbidden` (a CDN judging OUR request — §7A makes that REVIEW, never
> INACCESSIBLE) · `no_products` (the store answered and was empty, so it is up) ·
> `non_json` (UNDETERMINED — probing on a guess invites a MOVE built on one).

| Browser verdict | `Recommended State Change` |
|---|---|
| **INACCESSIBLE** | `MOVE to Store Unavailable — browser CONFIRMED down <date>` — outranks the determined/undetermined rule, because the wording was the hint and this is the finding |
| **ACCESSIBLE** | `Do NOT move — the browser found the storefront UP`. Just as decisive: these are the merchants you would have parked on the portal's wording |
| **REVIEW** | `Confirm by hand` — never rounded into either (§7) |
| **not probed** | unchanged — the pre-existing determined/undetermined text. UNKNOWN changes no verdict |

> **`storefrontProbes === null` means the probe DID NOT RUN.** An empty Map means it ran and
> nobody was suspect. `Store Unavailable (Confirmed)` is written either way and states which
> of the three an empty sheet is — *not probed* · *probed, nobody suspect* · *probed, nobody
> down* — as a short tag in its `Move?` header (`NOT PROBED (UNKNOWN)`) and the full sentence
> on its `↳ Kind =` line of the WHERE TO LOOK guide (2026-12-07: the sentence was a 200-char
> column header). An unticked box must never read as "every storefront is fine".
> A suspect with no result is listed as `UNKNOWN — this merchant was not probed`, counted as
> neither up nor down. Rows sort **down → review → up → unprobed**: the worklist is the top.

### 2d. The POPULATION is part of the scope — a status slice must cover P2 **and** P3

- **A status-sliced pull covers Merchant Testing AND Processing.** `WORK_STATUSES`
  (`retrigger-policy.ts`) is derived from `STATE_BANDS` (P2 + P3). The list API has no OR and answers
  200 with the whole fleet for a filter it does not understand, so it is one request per status, each
  re-asserted client-side (`requireStatus` takes an array), merged by adID, per-status counts logged;
  `softFail` reports one empty status without killing the other. **An empty sheet is a claim about the
  POPULATION — check what was pulled before believing "none".**
- **A SLICE is legal as long as it says so.** `LIVE_DATASETS` (`mcp-validation.ts`) generates a slice per
  P1–P3 state **from `STATE_BANDS`**. `LiveDataset.population` → `ParsedResult.population` is printed at
  the TOP of `Summary` and `Visual Summary` ("ONE state: this run says NOTHING about any other state…").
  An uploaded workbook says `unstated`. `GET /mcp/datasets` renders the dropdown.
- **Split runs** `mcp_mt_live` · `processing_mcp_nonmcp` · `nonmcp_merchanttesting`; a status-sliced MCP
  pull re-asserts `Experience` client-side. They **merge into the daily roster** (`rosterMerge`,
  `mergeRoster` / `snapshotMergedRoster` in `index-snapshot.ts`): membership comes from a list-only MCP
  pull (`fetchMcpBrands({ listOnly })`) — a short or failed list writes **nothing**.
  `RosterSnap.readStates` names the states read; a carried row is not a reading and never extends a
  blocker's age; panels say `read today: … — other states carried from …`. TODAY carries the non-MCP
  half with an UNKNOWN age (`triageScope`). Only the full `mcp` pull may START the roster.
  `tests/split-roster-merge.spec.ts`.
- **THE SCOPE SINCE 2026-12-28 (ops: "MCP only contain all of states except Store Unavailable or Merchant Uninstalled.
  All other drop down should be run only non-MCP")** — supersedes the two bullets below where they differ. **MCP Only** lists
  every MCP merchant and READS every state but Store Unavailable / Merchant Uninstalled (`LiveDataset.exceptStates`,
  `readStatesOf()`); Waitlisted · Pending Analysis · Ready for Merchant are worked as scope with no eligibility / safety gate
  (`extraScope`, the retrigger-only rule). It is **split in parts** like any big pull (~3,700 merchants; the roster / baseline
  is written once every part is in; a roster-MERGE run still is never split). Its workbook carries both `… - Action` sheets
  for its MCP merchants. **Every other daily pull is NON-MCP, one state** (`excludeMcp`, own baseline, new keys):
  Non-MCP Processing · Merchant Testing · Waitlisted · Bug Fixing · Pending Analysis · Blocked on Safety · Blocked on Merchant.
  A Blocked state is shown by MCP Only and its non-MCP pull (`stateShownBy`). The census claims MCP states only for pulls that
  read MCP. The workflow lock: an MCP merchant is the MCP workflow's in every state (`ownerFlow`). The old both-experience
  pulls (`processing_all`, `waitlisted_retrigger`, `bugfixing_mcp`, `pending_all`, `blocked_*_all`) stay defined, off
  the dropdown. `tests/pull-split.spec.ts`.
- **Each pull reads ONE slice** (2026-12-17, ops): **MCP Only READS Shipped + Flighting + Ready for Merchant** (`LiveDataset.onlyStates`; Ready for Merchant added 2026-12-18 — no other pull read it, so its off-waitlist card was empty) — every MCP
  merchant is still LISTED (list pages only) so the roster keeps them (never a false "Upgraded to BA"); the rest are
  `StateExcluded` rows (`ParsedResult.stateExcluded`), counted on the Summary, on no sheet. Processing / Merchant Testing →
  All Processing / Merchant Testing · Waitlisted → All Waitlisted · Bug Fixing, Pending, and **Blocked on Merchant / Safety →
  their own pulls** (`blocked_merchant_all` / `blocked_safety_all`, like Bug Fixing: own baseline, retrigger-only workbook).
  `tests/pull-split.spec.ts`.
- **A Blocked state is SHOWN only by its own pull** (2026-12-18, ops: "Blocked on Safety only appeared when i pull the Blocked
  on Safety and Blocked on Merchant only appeared when i select the Blocked on Merchant. This applied on Export as well").
  `stateShownBy(state, datasetLabel)` (`mcp-validation.ts`, `BLOCKED_STATE_PULL`) is THE rule for the population, uploads,
  Today and the export: All Processing / Merchant Testing no longer pulls them, All Waitlisted has no side slice, and both
  populations say where they went. The two pulls read **BOTH experiences** (they are the only readers — no Blocked merchant
  drops out of view; new keys, so a new own baseline). **Uploads** carve Blocked rows out as `StateExcluded` (counted on
  the Summary; an all-Blocked upload names the pull to run). **Today** drops a Blocked merchant on any other pull
  (`FixQueue.blockedHidden`, `scopeNote` names the pull), and the automatic Closed* / BoM webhook checks run only on the
  own pull. **Export**: each `… - Action` sheet is written (even empty) only in its own pull's workbook; every other
  workbook's Summary says `… - Action: not in this pull — … is read only by "<pull>"`. Moves whose TARGET is a Blocked
  state (Merchant-Side → Blocked on Merchant, Real Unsafe → Blocked on Safety) stay where they are. `HUB_BLOCKED_SCOPE=on`
  is a test seam only. The first day after the change a pull reads its old Blocked rows as LEFT (never resolved, §7c).
  `tests/blocked-to-processing.spec.ts` · `tests/blocked-off-today.spec.ts`.
- **The MCP census — the MCP number on every run** (2026-12-18, ops). `mcp-census.ts`: every pull counts the WHOLE MCP list by state (list pages only — MCP Only from its own whole-list pass, any other pull reads it once more unless today’s is under 60 min old; a failed list is UNKNOWN and never stops the pull). `censusCoverage()` names the pull that reads each MCP state, derived from `LIVE_DATASETS` (`onlyStates`, else `statuses`; side statuses never): an MCP-only pull owns its state, a mixed pull only *also reads* it (never counted twice); a state no pull reads is **NOT READ**, named with its count; a blank state is UNKNOWN. The run log prints the line; the journal entry keeps `readStates` + `census`; `GET /mcp/census`. **Changing which pull reads a state is one edit to `LIVE_DATASETS`** — the census shows the new coverage on the next run. `tests/mcp-census.spec.ts`.
- **The dropdown is `LiveDataset.daily` and nothing else** — since 2026-12-28: MCP Only (`mcp`) + `nonmcp_processing` ·
  `nonmcp_merchanttesting` · `waitlisted_nonmcp` · `bugfixing_nonmcp` · `pending_nonmcp` · `blocked_safety_nonmcp` ·
  `blocked_merchant_nonmcp`. Every other dataset is reachable by key on `POST /mcp/live`. `tests/nonmcp-datasets.spec.ts`.
- **Retrigger-only runs** (`LiveDataset.retriggerOnly`, e.g. `waitlisted_retrigger`): the pulled states
  ARE the scope (P1–P3, eligibility and safety gates skipped); `msPrioritiesOf()` asks the guardrail
  about their band. Workbook `buildRetriggerOnlyExcel`: Summary · `Retrigger Now` · `Held by Guardrail` ·
  `Step Matrix` (`stepMatrixAoa`; **Eligible only**, others counted per bucket) · `Not Indexed` ·
  `Onboarding Partial-In Progress` (`onboardingProgressAoa`) · `Readiness` (with the Safety columns;
  `Safety Retrigger?` = YES only for a real **Not Run**, `safetyRunState()`; an unread `ReadinessRead`
  is UNKNOWN) · `Merchant-Side Ingestion` (`merchantSideIngestionSheet()`, the full export's builder) ·
  `ProductIngestion Errors` (`ingestionErrorRows()`, owner via `classifyIngestError`). Same
  `missingStepRows` / `stepRetriggerDecision` as the fixer; Safety · Eligibility · Experience ·
  blocker are columns, never gates. Tests: `waitlisted-retrigger` · `waitlisted-readiness` ·
  `waitlisted-ingestion`.
- **The day's work is a JOURNAL** (`run-journal.ts`): every finished, non-cancelled live index run writes
  its headline numbers to `tools/data/run-journal/<day>/<dataset>.json`; a re-run replaces it.
  `GET /mcp/journal`. Populations overlap, so per-run numbers are **never summed** (the day total is the
  union of in-scope adIDs by experience). No baseline ⇒ `no baseline`, never 0. `tests/run-journal.spec.ts`.
- **Ask the size before walking it.** `countBrandFilters()` / `GET /mcp/live-count` — one request per
  filter (`pageSize=1` → `totalCount`), an **UPPER BOUND**; unreadable is `null`, never 0.
- **A big pull is SPLIT, never waited out.** The server tops out near 15–20 merchants/s;
  `BULK_TUNING.concurrency` is 20. `POST /mcp/live?parts=N&part=k` pulls one hash slice (`partOf()`,
  FNV-1a of the adID) and merges it with the loaded parts (`launchIndexRun`'s `carry`);
  `partPopulation()` heads Summary + Visual Summary; a missing part is UNKNOWN. The MCP daily pull
  (`persist`) is never split. Memory only. `GET /mcp/parts`.
  **One rule for every tool** (`split-run.ts`): over `SPLIT_SIZE` (3,000) ⇒ parts, the export ready after
  each with a `Run Status` sheet (`PARTIAL — part k of N … NOT checked yet — UNKNOWN, not clean`). Input
  lists are `chunk()`ed inside one run (Merchant Fixer Phase B writes still run once, after the last
  part; `MAX_INPUTS` 60k ceiling). Not split: the Discussion scraper's live pull, Email Tools.
- **Throughput is not a verdict.** `FetchTuning` defaults reproduce the old behaviour (the MCP pull
  carries none); only non-MCP opts into `BULK_TUNING`. `pool()` is the one bounded-pool helper; webhook
  checks report `webhook_progress`. List pages: pageSize 500 is the knee.

### 4b. A step missing for the WHOLE FLEET is a stale expectation, not a gap

> **Fleet-wide MISSING is derived per run** (2026-09-22, ops). `Entry Point Creation` and
> `Metadata Update` were MISSING for 1,267 of 1,267 merchants — every Shipped one included —
> i.e. the pipeline no longer reports them and `EXPECTED_STEPS` is out of date; counting that
> as 1,267 gaps buried the one merchant with a real one. `fleetWideMissingSteps()` flags a
> step MISSING for ≥ `FLEET_WIDE_MISSING_PCT` (98%) of the merchants whose table could be
> READ, **never hardcoded** — it un-flags itself when the step comes back — and the Summary
> names each with its share. `missingStepsExcludingEnrichment()` = MISSING − enrichment
> (by design before Live) − fleet-wide; `undefined` in ⇒ `undefined` out. It is answered for
> **every in-scope state** on `Step Matrix` (`Missing excl. Enrichment`, non-zero rows first),
> counted **per state** in the Summary. The Merchant Testing worklist is `Step Matrix`
> filtered to State = Merchant Testing (the separate `Merchant Testing - Onb Errors` sheet
> duplicated it and was retired 2026-12-02).

> **The Step Matrix SHEET** (2026-12-29, ops): never Blocked on Merchant / Safety (a Blocked merchant's steps fail until it
> fixes its side), and it lists the pull's own extra scope too (Waitlisted · Pending Analysis · Ready for Merchant on MCP Only) —
> `stepMatrixSheetMerchants()`. Fleet-wide MISSING is still derived over the main scope. `tests/blocked-to-processing.spec.ts`.

> **"Move to Blocked on Merchant" is only ever offered on a DETERMINED cause.** The
> `Recommended State Change` column on `Merchant-Side Ingestion` says MOVE only for a
> determined merchant-side blocker on a merchant still in a worked band (P1–P3); an
> undetermined cause (non-JSON page · empty catalogue) reads *Confirm first* — parking a
> merchant off a guess is worse than leaving them.

### 7e. Safety — the ATS override, and the REAL unsafe list

- **The portal's override outranks the export's column.** `CosmosMetadata.safetyOverride` (an object:
  `by · at · reasonCode · reason · overrideId`) is "Safety Check: Cleared (ATS override)" and wins over
  `safetyCheckStatus`. `safetyOverrideOf()` / `portalSafetyLabel()` / `realUnsafeKind()`
  (`product-index.ts`): found · none · **UNKNOWN** (never "not cleared", never real unsafe).
- **It clears ANY non-Safe verdict.** `safetyShown()` is THE printed cell (`Cleared (ATS override) —
  automated: <verdict>`), read by Readiness · Not Eligible · Safety Cleared Not Progressed · Block
  Reverted · the retrigger-only sheets; Index keeps `SafetyCheckStatus` verbatim + `Safety (Portal)`.
  The safety gate keeps override-cleared merchants (`ParsedResult.safetyOverrideKept`, counted); an
  UNKNOWN override stays excluded. `tests/safety-shown.spec.ts`.
- **`Real Unsafe`** = Unsafe + no override + not in Blocked on Safety, over every state of the pull.
  Only `real_unsafe` rows are listed; override UNKNOWN · ATS-cleared · `repair_cleared` ·
  `cosmos_onboarded` are counted on row 1. Cosmos `status = "Onboarded"` ⇒ SAFE (inside Blocked on
  Safety too; blank changes nothing). A Discussion repair by `SAFETY_REPAIR_USERS` (default `alkalomo`;
  env `MCP_SAFETY_REPAIR_USERS`) reading `Status changed from "Blocked on Safety" …` (`safetyRepairOf`)
  clears it; the Discussion is read only for candidates; unread stays REAL, labelled `UNREAD`.
  `realUnsafeRows()` (`mcp-validation.ts`) is the one caller (sheet, MCP tab, `GET /mcp/real-unsafe`,
  snapshot). Written even when empty. `tests/real-unsafe-repair.spec.ts`.
- **`Block Reverted`** — the merchant's **last** block (`blockedStay`) was ended **by automation** (e.g.
  `tests_finished_notification_processor`). `blockRevertOf()` / `rolloutOwner()`; owner =
  `ROLLOUT_OWNER_SHOPIFY` (Nada Kamel) for Shopify ONLY, else UNKNOWN. A person's unblock is counted,
  not listed; no user stated ⇒ UNKNOWN, listed. Only Merchant-Side Ingestion merchants
  (`isMerchantBlocked()` ∪ the out-of-scope probe); no PiRow ⇒ counted. Last
  `BLOCK_REVERT_WINDOW_HOURS` (24) from export time; undated counted on its own line. Discussion from the
  PiRow or the live pull's Unsafe read; anyone else is NOT read (UNKNOWN). `tests/block-revert.spec.ts`.
- **`Not Eligible - Safe Onboarded`** — `isEligible` ≠ Eligible AND Safe (or Unsafe + override) AND
  Cosmos Onboarded / Onboarding: the flag looks stale. Every state, both workbooks; **live merchants
  only** — Blocked on Merchant / Safety counted (also on `Not Eligible (Out of Scope)`).
  `notEligibleSafeOnboardedRows()`. `tests/not-eligible-safe.spec.ts`.
- NEW / GONE are against the last snapshot of **the same population** (`RosterSnap.unsafe`,
  `unsafeDelta()`); no baseline / merge split / missing parts ⇒ UNKNOWN, never 0.

### 7g. MCP Bug Fixing — one action per merchant

> **`bugfixing_mcp`** (2026-11-12, ops: "these usually test failed and other issues might
> have — I may need to retrigger or validate the test run"). Bug Fixing · MCP only, shaped like
> Waitlisted (`retriggerOnly`, own baseline, daily dropdown) plus `workbook: "bugfix"`, which
> adds **`Bug Fixing Worklist`** to the retrigger-only workbook (its `Test Runner Queue`
> sheet and `GET /mcp/bugfix-queue` were removed 2026-12-02; the Test Runner itself is behind 🧰 Testing Tools).
> `bugFixAction()` (`bug-fixing.ts`) only CHOOSES between existing classifiers, first match
> wins: UNKNOWN (payload / Discussion unread) → merchant-side (determined ⇒ MOVE to Blocked on
> Merchant, else confirm) → JS disabled (Script email — never "fix test") → verified failed
> step (FIX STEP) → real missing step (guardrail: RETRIGGER / held) → enrichment Failed /
> running → test: Not Run or a fix AFTER the failing test ⇒ RE-RUN · failed after the last fix
> + not green ⇒ FIX CONFIG · + green ⇒ FIX TEST · passed after entering Bug Fixing + green ⇒
> MOVE to Merchant Testing (confirm). A missing test time is UNKNOWN, never fresh. Automation
> usually moves merchants IN, so freshness is judged against FIXES (ledger + Discussion manual
> triggers), not the entry. **A `Validation tests triggered manually` entry is a TEST, not a fix**
> (2026-12-12, `isTestRunTrigger`): the portal logs it a second after the run's own `Tests finished`,
> so counted as a fix it made every such failure read RE-RUN. The same filter applies to `Retriggered Between Runs` (`triggersBetween`): a test run counts as a re-run of the `Test` issue only, and as no trigger on any other issue. **Enrichment Stage 2 NotStarted /
> Queued / In Progress below Live is not FIX STEP** — the ladder reads `enrichS2Route()`, the
> coverage lane's rule. The portal test is re-run by hand. Entry / mover
> / dwell = `stateStay()` (discussion-scraper.ts, `blockedStay`'s rule) → `PiRow.bugFixStay`.
> Fixer segment `bug_fixing_mcp` (P5). issue-tracker gained a `Test` category; an older
> snapshot that did not track it is no baseline (never NEW). Pinned by `tests/bugfixing-mcp.spec.ts`.
>
> **…and every missing step says HOW to resolve it** (2026-12-09, ops: "determine what step is
> missing and how we can resolve it — Onboarding Status Details and the Discussion for more
> detail, and check the readiness"). `missingStepResolution()` (`bug-fixing.ts`) turns the
> guardrail's own **code** (`MissingStepRow.guardCode`, never its wording) into one sentence:
> never triggered ⇒ RETRIGGER via the fixer · already triggered ⇒ INVESTIGATE (tried N×) · a
> DISCARDED trigger ⇒ RESET, never retrigger again · upstream ⇒ fix that first · no key ⇒ by hand
> · unread history ⇒ RE-PULL. The worklist adds that line and the step's Discussion history, the
> Onboarding Status (rollup label + Partial / In Progress) with the verbatim Details, verified
> failed steps with their errors, and each readiness signal in its own column (Safety ·
> EnrichmentStage2 · BrandVoice · ClientConfig · Webhooks · IsJSEnabled · Product Index). An
> unread source reads UNKNOWN in words.
>
> **…and the full export carries it too** (2026-12-10, ops): Bug Fixing is main scope (§2), so
> the MCP and All Processing / Merchant Testing workbooks write `Bug Fixing Worklist` with the
> SAME builder, fed the in-scope Bug Fixing rows only, right after the two Blocked `… - Action`
> sheets. Its missing steps read `out_of_priority` → "tick P5" until P5 is ticked (§2c default).

### 7j. Blocked on Safety / Blocked on Merchant — who goes back to Processing

> **One action per merchant, recommendations only** (2026-12-09, ops). Nothing is written to
> the portal. "PRE-ONBOARDING CHECK" is a worklist label, not a portal state. Two sheets, both
> workbooks, written even when empty: **`Blocked on Safety - Action`** (`safetyBlockAction()`)
> and **`Blocked on Merchant - Action`** (`merchantBlockAction()`), both in `safety-block.ts`.
>
> **Population** (2026-12-18). Each sheet is written only by its OWN pull — `blocked_safety_all` ·
> `blocked_merchant_all` (both experiences); every other workbook names that pull on its Summary
> (`stateShownBy`, §2d). `processing_all` and `waitlisted_retrigger` no longer read either state.
>
> **Blocked on Safety**, first match: readiness unread ⇒ UNKNOWN · safe (verdict Safe **or** ATS
> override) + Cosmos `Onboarded` + `Eligible` ⇒ **MOVE to Processing** (re-onboard); not Eligible
> ⇒ HOLD; Cosmos not Onboarded ⇒ **NO MOVE** (never onboarded, cannot onboard — ops 2026-12-09);
> unreadable ⇒ UNKNOWN · override unreadable ⇒ UNKNOWN · **Readiness Unsafe with no ATS override
> STAYS, Cosmos Onboarded + Eligible or not** (2026-12-10, ops: the live move of mndpx0-ag was
> reverted by hand — only the ATS override clears Unsafe for a move) · **Closed{Unavailable,Password,Other}** ⇒ the browser
> decides (`POST /mcp/safety-probe`, opt-in, the §7d `probeStorefronts` path, so a password wall
> is found structurally): INACCESSIBLE ⇒ PRE-ONBOARDING CHECK · ACCESSIBLE ⇒ re-run the safety
> check, do NOT pre-onboard · REVIEW ⇒ by hand · not probed ⇒ UNKNOWN · **a store checked in the last
> `STORE_CHECK_REUSE_DAYS` (hub.env, default 7, 0 = off) keeps its ACCESSIBLE / INACCESSIBLE verdict and date and is not
> opened again** — the same for every AUTOMATIC check (Store suspects · JS Unknown); a check a person starts by ticking
> stores always opens them (2026-12-29, ops: the check opened ~1,100 stores per part every pull; REVIEW is never reused;
> `probe-reuse.ts`, a file on this PC; `tests/probe-reuse.spec.ts`) · **SitescrapeFailed** ⇒
> PRE-ONBOARDING CHECK · **SkipNoProducts** ⇒ PRE-ONBOARDING CHECK checked against product
> ingestion (the index run reads it, `bosSkipNoProductsIds`): `no_products` (processed 0) ⇒
> CONFIRMED · another merchant-side blocker ⇒ that reason · Product Ingestion Success ⇒ RE-RUN
> SAFETY CHECK (the store has products) · unread ⇒ UNCONFIRMED · Inconclusive ⇒ re-run · blank ⇒ Not Run retrigger ·
> Unsafe ⇒ stays. Only rows the decision is waiting on get probed; ATS-cleared ones don't.
>
> **Blocked on Merchant**: `IsJSEnabled` false ⇒ stays (Script email) · a merchant-side reason in the
> onboarding payload ⇒ REMAINS whatever the JS flag (2026-12-10) · blank ⇒ UNKNOWN · true ⇒
> the index run reads the onboarding payload + Discussion (in scope anyway; the out-of-scope
> rest of `blockedSideReadIds` is read extra and carved out again; all land in `piBomResults`). A merchant-side reason
> (`merchantBlockedReason`) or a Discussion reason on the current block (`PiRow.currentBlock`)
> ⇒ **REMAINS**. A reason that is only "No JS" is the one JS-enabled overturns ⇒ MOVE after
> confirming. No reason anywhere ⇒ **MOVE to Processing**. Either source unread ⇒ UNKNOWN. A MOVE
> also needs Cosmos `Onboarded`: anything else ⇒ **NO MOVE** (cannot onboard — the Blocked on
> Safety rule), blank ⇒ UNKNOWN; a REMAIN / STAY is reported as it is.
> Safety / Eligibility are columns, not gates. Pinned by `tests/blocked-to-processing.spec.ts`.

### 7i. All Pending Analysis — errors, retriggers and Cosmos on one row

> **`pending_all`** (2026-11-18, ops: "run for Pending — what onboarding error, what step
> to retrigger, check the Cosmos status … all pending, not just MCP"). **"Pending" is not a
> portal status** — `status=Pending` answers 200 with the whole fleet (4,375 MCP rows, every
> state); the state is **Pending Analysis** (349 on 2026-11-18: 29 MCP + ~320 non-MCP).
> **Both experiences**, every batch — Experience is a column, never a gate. Shaped like
> Waitlisted (`retriggerOnly`, own baseline, daily dropdown) plus `workbook: "pending"` →
> **`Pending Worklist`**: experience · portal state · Cosmos
> `status` · `stateVsCosmos()` (blank = UNKNOWN, never a match; Cosmos `Onboarded` = stale
> MerchantPortal state) · onboarding verdict · earliest verified failure · missing steps with the
> guardrail's verdict — the SAME `msRows` as `Retrigger Now` / `Held`. Action, first match:
> UNKNOWN → MERCHANT-SIDE → FIX STEP → RETRIGGER → HUMAN (held) → CHECK STATE → NO ISSUE.
> Write path: Merchant Fixer → `Pending Analysis` (P5). Pinned by `tests/pending-all.spec.ts`.

### 7h. Test Runner — the second, independent test verdict (🧰 Testing Tools)

> **Behind 🧰 Testing Tools since 2026-12-02** — reachable from the Testing Tools entry, not a main tab, and
> outside the MerchantPortal proposal. The Bug Fixing workbook no longer feeds it (its `Test Runner
> Queue` sheet and `GET /mcp/bugfix-queue` were removed) — paste adIDs from the Bug Fixing
> Worklist instead.
>
> **Revisited 2026-11-12** (ops: "it was built long ago — find every issue"), because §7g now
> sends Bug Fixing merchants to it as a check on the portal's own test.
> - **The spec follows the TCs** — `specsFor()`: S* → `sanity.spec.ts`, TC* → `shopping-agent.spec.ts`,
>   both when mixed; the Suite toggle decides only when nothing is ticked (S1 + Shopping used to
>   grep the wrong file: "No tests found", nothing run).
> - **`gui-reporter.js` parses `[Sanity] <site>`** — every sanity result used to land on ONE row
>   (site "Sanity", tc "TC?"). A failed attempt Playwright will retry is not a result; a
>   fail-then-pass is **FLAKY**, kept visible, never plain PASS. A serial group re-runs WHOLE, so
>   a TC skipped behind a failing sibling (no `skip` annotation) is retry-pending too, and a pass
>   after a mere skip is not flaky; progress counts DISTINCT tests (a live 2-store run read 22/12).
>   `reportFailure` reads a plain `TestInfoError` (it read `[object Object]` and starved the
>   classifier); Playwright's ANSI colour codes are stripped from error text.
> - **Portal vs Ours** — `portalAgreement()`: blank `TestsPassed` is UNKNOWN, our NOT RUN agrees
>   with nothing. **Change vs Last Run** — `runChange()` against the previous persisted run
>   (`tools/data/tr-runs/`, last 30; a hub restart keeps the export).
> - **Classifier rungs** (`classifyTestFailure`, `tr-diagnose.ts`): TC6 is judged on the
>   Screenshot API's answer · agent-network errors outrank DOM text, a CSP refusal is the
>   merchant's · a Screenshot API `live` vs a local `widget absent` is **`disputed`** — neither
>   wins · relevance / card quality are answer quality, not an empty catalogue · JS disabled is
>   NOT TESTABLE (merchant-side), never a test failure · gate TEXT claims (coming soon, bot
>   challenge, closed) are re-checked structurally (`GATE_TEXT_CLAIM_RE`, §7A).
> - Parallel merchants 1–8 (default 4; each merchant's TCs stay serial). Stop kills the whole
>   tree (`taskkill /T` on Windows — SIGTERM to the shell orphaned Chromium) and keeps partial results.
> Pinned by `tests/test-runner-review.spec.ts`.

### 7f. Own-baseline populations — every daily dataset compares with ITS OWN last day

> **`LiveDataset.baseline: "own"`** (2026-10-23, ops) — `processing_all` (All Processing /
> Merchant Testing) and `waitlisted_retrigger` (All Waitlisted). They write and read
> `index-snapshots/<datasetKey>/` (`withSnapshotNs` in `index-snapshot.ts`; the MCP daily
> pull keeps the root folder, byte-for-byte). This **keeps** §7c's rule — a baseline about a
> different population is no baseline — by giving each population its own. Daily Change,
> TODAY, the trend, state-compare and Real Unsafe all answer for the LOADED dataset's folder
> and say so (`comparedPopulation`); "Upgraded to BA" reads **Left this population** there.
> A split run writes its snapshot only once every
> part is loaded and done; a partial roster would read tomorrow as a mass drop-off.

### 7b. Analytics project link — `No Analytics Project`

> **MISSING ≠ UNKNOWN, here too** (2026-09-22, ops). `clarityProject()` /
> `clarityProjectGaps()` read `CosmosMetadata.clarityProjectId` — the same field the (archived)
> `team-map.ts` resolved per adID — off the roster the export already holds, so the fleet is covered with no
> extra request. **Linked** = a non-empty id (`"undefined"` / `"null"` / `"n/a"` are
> placeholders, not ids) · **MISSING** = the blob was READ and has no id · **UNKNOWN** = no
> CosmosMetadata column, an empty cell, or a blob that will not parse — never counted as
> missing, because that sends somebody to create a project that may already exist.
> Every merchant is **scanned**; only in-scope ones are **listed** (in-scope taken from
> `result.inScope`, which already applies state ∩ eligibility ∩ safety — re-deriving it leaked
> an unsafe merchant). Carve-outs are **counted in the sheet header and the Summary**, never
> listed and never dropped. No other count moves. One function, four surfaces: the sheet, the
> Summary, the run log, `GET /mcp/analytics-gaps`.

### 7c. TODAY — the daily triage, and the baseline it rests on

`dailyTriage()` (`daily-triage.ts`) answers what is new, carried, resolved and to do now; the
`Visual Summary` and `GET /mcp/today` both render it through `buildTriage()` (`mcp-validation.ts`).

| Bucket | Meaning |
|---|---|
| **NEW** | the worst blocker was not there at the baseline — **including a DIFFERENT blocker than yesterday's** |
| **CARRIED** | same signature as the baseline, with its age in days |
| **RESOLVED** | blocked at the baseline, not now. Gone from the pull reads *Confirm it upgraded rather than dropped out* |
| **DO NOW** | `fireNow` = rows `stepRetriggerDecision` cleared · `held` = refusals grouped by reason |

- **The baseline is YESTERDAY'S LAST RUN**, not the previous run. After days with no run,
  `findIssueBaseline()` (`index-snapshot.ts`) steps back at most `TRIAGE_BASELINE_MAX_GAP_DAYS` (10);
  beyond that it is UNKNOWN. `DailyTriage.baselineGapDays`; every surface names the baseline day.
  `tests/daily-triage.spec.ts`.
- **RESOLVED = read today in scope AND clean** (2026-12-17). A baseline blocker not in today's in-scope list (left the pull,
  out of scope, another part, not read) is `DailyTriage.left` / journal `today.left` — never resolved. Counting it made one
  All Processing part run read "Resolved 3,647" with 1,836 in scope (baseline 6 days old).
- **Report numbers say what they compare** (2026-12-18, Test agent audit of the Dec 17 Teams copy). The Report names its baseline day (`vs 2026-12-11 (6 days back)`), never a hardcoded "since yesterday"; no prior day ⇒ `?` (UNKNOWN), never 0; the Shipped change is end-of-day roster on BOTH days; the test line is labelled Shipped + Flighting and each journal run says its tests are over its own scope; the Teams copy is titled DAILY. **Enrichment Stage 2 NotStarted / Queued / In Progress below Live is no blocker** (`worstBlocker(…, state)` reads `enrichS2Route`); a baseline Stage 2 signature on a merchant still below Live is `byDesignNow` — neither carried nor resolved. **A retrigger is judged only against an issue it targets** (`actionJudgeable`): status moves / emails / safety re-runs are not retriggers; Client Config ↔ `Readiness|ClientConfig`, `test_trigger` ↔ `Test`; a run before the trigger that read the merchant without the issue ⇒ `not_judged` (NOT VERIFIED, never resolved). `tests/report-numbers.spec.ts`.
- **`GET /mcp/today` is cached** (2026-12-18; four views ask for it on open): rebuilt when the loaded run, its index rows, `loadedVersion` (a send / re-read), the snapshot folder or the day changes, and after `TODAY_CACHE_MS` (30 s) at most. The route only; the export's Visual Summary builds fresh. `tests/today-cache.spec.ts`.
- **A baseline covers only what its day READ** (2026-12-28, live Daily Report: "887 Upgraded to BA" and MCP Only "new 167" — the
  Dec 23 MCP pull read 3 states, the Dec 28 one every state). `baselineReadIds()` (index-snapshot.ts) = the baseline EOD rows minus
  carved-out (`PlatformExcluded`) and carried ones; `dailyTriage` counts NEW only for those (anyone else is CARRIED, age UNKNOWN; a
  split run's own `baselineCovers` wins). **Upgraded to BA = an adID not LISTED in the latest run at all** (`computeDailyDiff` /
  `computeOvernightDiff`): a listed merchant with a blank Stage 2 is still in the pull. `tests/ba-upgrade-listed.spec.ts` · `tests/daily-triage.spec.ts`.
- **No baseline is UNKNOWN, never zero.** `baselineKnown` false ⇒ NEW and RESOLVED print the word, every
  blocked merchant is CARRIED with `since = UNKNOWN`. `readIssueSnapshot()` answers `undefined` for an
  absent `issues` key and `{}` only for a day read with nobody blocked.
- **One row per merchant, worst blocker named.** `worstBlocker()` chooses between the existing
  classifiers in order (merchant-side → earliest FAILED step → real MISSING → enrichment Failed),
  honouring `isFullyOnboarded`, enrichment-before-Live and fleet-wide missing. No PiRow ⇒ `not
  indexed`. An unread step table derives nothing; an empty one is everything missing. Sorted band, then oldest.
- **A baseline about a DIFFERENT POPULATION is no baseline.** `TriageInput.baselineAvailable`: a
  population that does not WRITE the snapshot does not READ it (`LiveDataset.baseline`, separate from
  `persist`). An uploaded MCP export still diffs.
- **The signature is written by the function that reads it** (`worstBlocker().signature` →
  `RosterSnap.issues`). `issueHistoryDays()` ages in **run-days**: a run-less day is skipped; a day that
  RAN and did not see the signature breaks the chain; more than the gap cap breaks it; past
  `TRIAGE_HISTORY_MAX_DAYS` (30) it reads `≥30d`.

### 7l. Today's hand rules (2026-12-15 / 16) — what NEXT does with each export list

Moved verbatim to [`docs/rules/today-hand-rules.md`](docs/rules/today-hand-rules.md) — what Today does with each export list, enrichment exact words, failed-step owners, skip-live / Trigger tests / first test, the automatic read-only follow-ups, Re-read, Script email, 30-day refresh, which run puts each list on Today, the columns. **Read it before touching `fix-manual-rules.ts`, `board.mjs`, `portal-forms.ts`, `script-send.ts` or a Today card.**

### 7k. Sharing the hub — read-only view, hand-over copy, sample data, several operators, the app

Moved verbatim to [`docs/rules/sharing-and-app.md`](docs/rules/sharing-and-app.md) — read-only view, hand-over ZIP (`HUB_WRITES=off`), sample-data mode, several operators on one OneDrive folder, the app (`writes.mjs` is the only module that POSTs; hold-to-confirm; Done today). **Read it before touching `hub-mode.ts`, `package-hub.js`, `demo-portal.ts`, `shared-store.ts`, `flow-lock.ts` or `tools/public/app/`.**

### 8. Sheet & reporting conventions

- **Related sheets are MERGED, never dropped** (2026-10-20, ops). `MERGED_SHEETS` in
  `mcp-validation.ts` is the list: `Product Index Issues` · `Onboarding Failures` (incl. the
  `Onboarding Partial / In Progress` list — `onboardingProgress()`, only the portal's
  not-finished verdict, never Fully Onboarded or UNKNOWN) · `Enrichment Issues` · `Portal
  Disagreements` · `Merchant-Side Ingestion` · **`JS Off or Unknown`** (`Test Failed - JS Disabled` + `JS Unknown`, 2026-12-18 —
  disjoint, one row per merchant; still right after `Test Failed`). **Not merged, on purpose**: Real Unsafe + NE Safe
  Onboarded (each opens with its count and rule lines — the "removed, never dropped" counts) and Error Catalog + JSON -
  Review (one row per error signature vs one per merchant field). Each part is still built by its own code, then
  folded by `mergeWorkbookSheets()`: column 1 `Kind` = the old sheet's name, columns = the
  union of the parts' headers, nothing deleted. A zero-row part has no row, so the WHERE TO
  LOOK guide lists **every Kind with its count, 0 included**. `readSheetPart()` gives an old
  sheet back exactly (header, order, positions). Pinned by `tests/merged-sheets.spec.ts`.
  **…one row per merchant where the parts overlap** (2026-12-07, ops: "enrichment has some
  duplicate") — `ONE_ROW_PER_MERCHANT` (`Enrichment Issues` · `Onboarding Failures`): a merchant
  on both `EnrichmentStage2 Issues` and `Enrichment Skipped (Discussion)` — or on both
  `Onboarding Partial / In Progress` and `Onboarding Failures` — is ONE row, `Kind` =
  `A + B`, both parts' columns filled. Folded only when every shared column agrees — a clash
  keeps both rows. `readSheetPart` still returns each part whole, in its own order; the guide
  counts the folded rows. Pinned by `tests/enrichment-skipped.spec.ts`.
  **A part with ZERO rows has its own FOCUS columns hidden** (they are blank on every row) —
  hidden, never deleted; its guide line reads `0 · its columns hidden — no rows`, plus any
  `noteKind()` sentence saying why it is empty. Pinned by `tests/merged-sheets.spec.ts`.
- **`Green - Test Not Run`** (2026-10-20, ops) — every readiness signal green
  (`computeGreenReady`) with no test verdict: the test queue, `greenTestNotRun()`. Tier 1
  Queue now · 2 Confirm first (verdict UNKNOWN / enrichment disagrees) · 3 Not testable
  (`IsJSEnabled` false; blank is UNKNOWN and NOT cut), then band, then oldest enrichment.
- **Short TAB names in the download** (2026-12-11, ops: long tabs were cut off in Excel's tab bar).
  `SHORT_SHEET_NAMES` (`sheet-names.ts`) — e.g. `Merchant-Side Ingestion` → `Merchant-Side`, `Missing Steps
  (Action)` → `Missing Steps`, `Blocked on Safety - Action` → `BoS Action`. A DISPLAY rename, applied only by
  `GET /mcp/export` (`ExportOpts.shortNames`): this file, the code and the tests keep the internal names. Same
  sheets, order and data; the guide sheets (Visual Summary · Summary · Run Status) name the new tabs, a
  `↳ Kind =` line keeps its part name (a filter value), and the Visual Summary ends with a `TAB NAMES` legend
  (new ← old). A short name already in use refuses the export instead of overwriting a sheet.
  Pinned by `tests/short-sheet-names.spec.ts`.
- **`Who Fixes It` — every error, who fixes it, the help needed** (2026-12-24, ops: "if that is something not triggerable or action, i still want see what error we getting and what help need. is it i can take care of it, or other engineer need to involve it"). `who-fixes.ts`, one row per (error signature, who), right after `Missing Steps (Action)` in both workbooks, `GET /mcp/who-fixes`, and Today`s **Who fixes the errors** panel (asked on open). The ownership verdict is the Error Catalog`s own (`classifyIngestError` + `errorSignature`) — never a second classifier; on top: Enrichment Stage 2 NotStarted / Queued / In Progress below Live ⇒ **NOT AN ERROR — by design**; a leftover onboarding error on an onboarding-complete merchant ⇒ **NOT AN ERROR — onboarding complete** (§4; Enrichment / Brand Voice / Client Config still count); an error on the index-trigger step (Enrichment Trigger Index / Trigger Indexer From Enrichment) ⇒ **NOT AN ERROR** when the Onboarding tab says Fully Onboarded, otherwise **YOU — re-run Product Ingestion** to reveal the real error (2026-12-24, ops; `No regional endpoints configured` is ours, Enrichment owner, elsewhere); Enrichment Stage 2 status reads `enrichS2Route` (the coverage lane's rule): stale ("completed before current product index") ⇒ **YOU — reset the enrichment config**, Failed / not started while Live ⇒ **ENGINEERING** (Enrichment owner), running below Live ⇒ by design (2026-12-24, ops); `Analytics token service configuration is invalid` is ours; Ours ⇒ **ENGINEERING** + the platform owner (`escalationOwner`: Shopify / WooCommerce, enrichment steps → Enrichment); Merchant ⇒ **MERCHANT**; REVIEW / JSON ⇒ **UNDECIDED — no rule names whose it is**; every merchant of a row already on a Today card ⇒ **YOU — on Today**. Merchant-side BLOCKED merchants are one counted row, never listed (§2). Worst first: undecided → engineering → on Today → merchant → not an error. `tests/who-fixes.spec.ts`.
- **An advertiser config error is fixed by its retrigger** (2026-12-28, ops: "that error fixed by all advertiser config. so we can
  fixed by retrigger"; live: 7 of 7 with `AdvertiserSearchConfig: No regional search clients or VectorIndex collection names configured`
  read Success after Retrigger All Advertiser Configs, but the hub said FAILED NOW). `configFailures()` (fix-manual-rules.ts) — the
  ONE reading for the card, the send-time check and the after-send verify — counts the text only while a config row on the step
  table is not Success (a verified `stale` never counts; no config row read ⇒ it counts). Who Fixes It: config rows all Success ⇒
  **NOT AN ERROR — the step reads Success now** · never retriggered (Discussion read) ⇒ **YOU — Retrigger All Advertiser Configs** ·
  retriggered and still failing, or unread ⇒ the catalog verdict (engineering). `tests/config-failed-card.spec.ts` · `tests/who-fixes.spec.ts`.
- **Escalate an Engineering error to ADO + Teams** (2026-12-24, ops). `escalation.ts`: an **Escalate…** button on each ENGINEERING row of Today`s Who fixes the errors. Review then send (its own review token, kind `escalate`; the drafts sent are exactly the ones reviewed): one ADO work item per error (contact + normalised signature) and a Teams Workflows card linking it; the same error on a later pull is a COMMENT on that work item (new · cleared · not read), never a duplicate, and an unchanged one is refused. A merchant not read in this pull is never called cleared (UNKNOWN). hub.env: `ESCALATE_ADO_ORG` · `ESCALATE_ADO_PROJECT` · `ESCALATE_ADO_PAT` (Work Items read & write) · optional `ESCALATE_ADO_TYPE` (Bug) · `ESCALATE_ADO_AREA` · `ESCALATE_ADO_TAGS` · `ESCALATE_TEAMS_WEBHOOK`; a half-set target is off and named. Refused with `HUB_WRITES=off` and in sample data. Record: `escalations-ado.json` in the data folder (shared). `tests/escalation.spec.ts`.
- **The LEAN download** (2026-12-24, ops: "If export has unnecessary detail then we need redesign the export to less noise"). Today`s **Export** is `GET /mcp/export?lean=1`; **Full export** (and Classic) is every row, unchanged. `LEAN_RULES` / `leanWorkbook()` (before the merge): `Onboarding Ignored (Complete)` rows · `Enrichment Skipped (Discussion)` rows below Live (Shipped / Flighting kept) · `MerchantPortal UI Mismatch` rows are left out, and the raw `Index` tab goes. Removed, never dropped: each part`s guide line says `LEAN export: N rows left out — why`, and the Visual Summary ends with a LEAN EXPORT block; the file is named `…_LEAN.xlsx`. `tests/lean-export.spec.ts`.
- **Written even when EMPTY** — "no rows" must read as *nothing matched*, not *the classifier
  did not run*.
- **The file opens on what to do** (2026-12-18, export UX review). Full export: Visual Summary, then **Summary second**
  (it was the last of 29 tabs). A Blocked pull opens Summary → its own `… - Action` tab, and its Write path names its
  own segment (Blocked on Safety · P4) or none (Blocked on Merchant is never retriggered) — never the Waitlisted
  fallback. A per-state TEST block for a state the pull does not read prints **NOT READ** and the pull to run, never 0.
  Short tabs added: `Onboarding Partial` · `Ingestion Errors` · `Held`. `tests/blocked-to-processing.spec.ts`.
- **THE tab order of the full export** (2026-12-18): `EXPORT_TAB_GROUPS` (`mcp-validation.ts`) — **START HERE** (Visual
  Summary · Summary · Run Status) → **WORK** (Missing Steps first; Test Failed → Test Failed - JS Disabled → JS Unknown kept
  together) → **REFERENCE** (Step Matrix · Readiness · Index · Since Last Run · …) → **DIAGNOSTICS** (Error Catalog · JSON -
  Review · Portal Mismatch · Product Index · Block Reverted — VISIBLE, last; ops chose visible over hidden). Applied after the
  merge by `orderExportTabs()`; the WHERE TO LOOK guide is grouped under the same four titles. A tab not listed reads as
  REFERENCE and `tests/export-tab-order.spec.ts` fails until it is placed. **The retrigger-only workbooks** (Waitlisted ·
  Pending · Bug Fixing · the two Blocked pulls) follow `RETRIGGER_TAB_GROUPS`: the pull's own worklist first (a Blocked
  pull's `… - Action` before Retrigger Now), FOCUS column trimming, and the same WHERE TO LOOK guide at the end of their
  Summary (`whereToLookAoa`, one builder for both). The export redesign is complete (merged tabs: §8 MERGED_SHEETS).
- **FOCUS: hide, never delete** (2026-09-22). `focusWorkbook()` hides every column outside a
  sheet's `FOCUS` list so the decisive ones are on screen; the data stays in the file and one
  Unhide brings it back — deleting would delete the evidence a verdict rests on. adID and
  Platform are never hidden; a sheet **absent** from the map keeps ALL its columns (so a new
  sheet is never quietly trimmed); `Step Matrix` · `Readiness` · `Webhook Issues` ·
  `JSON - Review` are deliberately untouched. The Visual Summary's **WHERE TO LOOK** guide
  names every sheet, what it answers, its rows and `N of M (K hidden)` — the trimming is
  announced, never discovered. Headers carrying a live count match by prefix. No sheet may
  print the same header twice.
- **Worst first**, and the ordering is stated: REVIEW → JSON → Merchant → Ours; failed →
  missing → no_status → skipped → na_timing.
- **The earliest failure is the blocker**, not the loudest — later ones are cascades.
  `primaryFailedStep()`, the BA-upgrade gate cascade and the blocking-TC rule all share this.
- Carry **both** the normalised signature and a **verbatim** sample of an error: the signature
  is lossy by design, the verbatim one is what goes into a ticket.
- Owner/heuristic columns say **"confirm before escalating"** on their face.
- A new sheet is covered the day it is added — the leak test enumerates `wb.SheetNames` and
  scans every cell; a stale allow-list entry fails.
- Every count that moved is reconciled in the Summary (`portal ≈ sheet + excluded`).

---

## Stack

- Playwright `@playwright/test`
- TypeScript (strict)
- Node.js 18+
- GitHub Actions / Azure DevOps CI

---

## Critical Rules

### Locators

**This ladder is canonical.** It lived in five places with four different orderings —
`/find-locator` ranked `getByTestId()` *fifth*, below a `getByText()` tier this list did
not have, and `copilot-instructions.md` collapsed the first three tiers into one. Every
other surface (`.cursorrules`, `copilot-instructions.md`, `/find-locator`,
`/heal-selectors`) now points here instead of restating it.

1. `getByRole()` — always first choice
2. `getByTestId()` — second choice
3. `getByLabel()` / `getByPlaceholder()` — forms
4. `locator('[data-*]')` — data attributes only
5. `getByText(/pattern/i)` — last resort; fragile across locales and theme copy
6. ❌ No nth-child, no XPath with class names, no auto-generated IDs

### Waits
- ❌ `waitForTimeout()` is banned
- ✅ `waitFor({ state: 'visible' })`
- ✅ `expect(locator).toBeVisible()`
- ✅ `waitForLoadState('networkidle')`

### Shopify Multi-Site
- Themes differ across stores — always use fallback locator chains
- Never assume DOM structure is identical between sites

---

## File Conventions

- Reports: `YYYY-MM-DD_Title.docx`
- Test data: `YYYY-MM-DD_Title.xlsx`
- Tests: `/tests/`
- Page Objects: `src/pages/`

---

## Response Style

- Conclusions first
- English for code/technical content
- Minimal explanation (experienced SDET)
- Diffs over full rewrites

---

## Architecture

Moved verbatim to [`docs/rules/architecture.md`](docs/rules/architecture.md) — the test framework tree, every hub module and what it owns, the SSE namespaces, archived tools. **Read it to find where a module lives.**

## Commands

```bash
# ── Tests ──────────────────────────────────────────────
npm test                    # Full suite (all sites, TC1–TC6)
npm run test:sanity         # Smoke tests (S1–S6)
npm run test:shopping       # Full shopping flow
npm run test:presence       # Chat widget presence check
npm run test:accessibility  # Single-site accessibility
npm run test:unit           # Pure-logic + hermetic-browser suites (no network)
npm run test:chrome         # Chromium only
npm run test:headed         # Headed browser (visible)
npm run test:mobile         # Mobile Chrome viewport

# ── Tools (Hub — recommended) ──────────────────────────
npm run hub                 # Start the Merchant Issue Detection hub at localhost:3336 (ts-node --transpile-only:
                            #   type-check mode kept the TS compiler in the hub, 372 → 190 MB RSS)
                            #   HUB_PORT=3399 runs a second instance; only THAT port is freed first
                            #   (tools/free-hub-port.js — it used to kill 3336 unconditionally)
                            #   HUB_READONLY=remote — tunnel/proxy viewers read-only, this machine full (§7k);
                            #   HUB_READONLY=1 — every request read-only. Share with: devtunnel host -p 3336
npm run typecheck           # tsc --noEmit over tools/ — the hub no longer type-checks on start
npm run verify:report       # reports/report.json + reports/typecheck.log → reports/YYYY-MM-DD_Verify-Report.md
                            #   PASS · FAIL · UNKNOWN (no/empty report is never PASS); exit 0/1/2. Driven by /verify-change
npm run hub:watch           # Start hub with watchdog (auto-restart on crash)
npm run package             # dist/YYYY-MM-DD_Merchant-Issue-Detection.zip — hand-over copy, writes OFF (§7k)
npm run package:portable    # …-portable.zip — + Node (runtime/) + node_modules/: unzip and run; START-DEMO.cmd = sample data (§7k)
npm run shared:migrate -- "<OneDrive folder>"   # one-time copy of the team's data into the shared folder (§7k)
HUB_DEMO=1 npm run hub      # sample-data mode: a made-up portal, writes to tools/data-demo (§7k)

# ── Standalone CLIs (CDP debug Chrome — signed into MerchantPortal / Analytics) ──
npm run merchantportal:status     # adID / domain / Analytics ID → status + JS signals (CLI form of the sc tab)
npm run woo:errors          # Unique WooCommerce/onboarding errors + merchant counts (read-only)

# ── Utilities ──────────────────────────────────────────
npm run report              # Open HTML test report (starts server + opens browser)
npm run verify:access       # Replay the 15 reported adIDs through site-verdict.ts
npm run clean               # Delete reports, screenshots, test-results
```

---

## Test framework reference

Test suites (TC1–TC6 · S1–S6 · screenshot fallback), the Page Object Model, `safe()`, configuration, URL parameters and report locations — moved verbatim to [`docs/rules/test-framework.md`](docs/rules/test-framework.md). **Read it before writing or changing a storefront test.**

## Conventions

- Use `test.describe.serial()` for tests that share page state
- Always wrap test logic in `safe()` for consistent error capture
- Call `productPage.setContext(chatAgent.root)` after `openChat()` (handles iframes)
- Press `Escape` after add-to-cart to close cart drawer before next assertion
- Logger: `const log = new Logger("ModuleName")`
- Cart count assertions: try exact count first, fall back to `>= 1`

---

## Skills

The 26 `/commands` are listed to the agent by the harness on every request, with their
descriptions — restating them here duplicated that list and left it to rot (this section
was already missing `/hub`). The catalogue for humans lives in
[`README.md`](README.md) § Repo Skills; the definitions live in `.claude/commands/`.
