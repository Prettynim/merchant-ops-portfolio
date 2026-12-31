# Shop Agent — Merchant Operations & Storefront Test Automation

> **Interview review purpose only.** This is a sanitized portfolio copy shared for code review during interviews. It is not intended to run as-is: internal names, URLs, API paths, and sample data have been removed or replaced.



Playwright + TypeScript framework for testing 's **Shopping Agent** (AI Shopping Chat) across
Shopify and WooCommerce merchants, plus **Merchant Issue Detection** (the hub) — the daily operations layer over the
MerchantPortal onboarding portal.

**Maintainer:** Young Min Kim · Senior SDET
**Stack:** Playwright · TypeScript · Node.js 18+ · Azure Screenshot API · portal APIs

---

## Latest update — December 30, 2026 (hand-over)

> **New here? Read [`docs/updates/2026-12-30_HUB-UPDATES-SINCE-DEC-14.md`](docs/updates/2026-12-30_HUB-UPDATES-SINCE-DEC-14.md)**
> (Word version: [`2026-12-30_Hub-Updates-Since-Dec-14-Demo.docx`](docs/updates/2026-12-30_Hub-Updates-Since-Dec-14-Demo.docx)).
> It covers what changed since the December 14 demo, with screenshots, and the hand-over notes.

**166 changes** merged since the Dec 14 demo · **1,913 unit tests** passing · **0 sends** without a person's review.

| Area | Now |
| --- | --- |
| **Today** | The main workspace. Every action is a card: Not run → Running → Failed / Completed. Resets at midnight; earlier days on History |
| **Step chain** | One approval runs a merchant's missing steps in order, All Advertiser Configs first. Never sends a VectorIndex build (own card, daily cap) |
| **Result check** | Every send is re-checked automatically. No answer from the portal reads UNKNOWN, never "failed" |
| **New cards** | Step Matrix MISSING · failed advertiser config · index-trigger error · 30-day refresh · skip-live Enrichment · JS Unknown weekly · password-protected store · Trigger Tests · Script Email · Waitlisted |
| **Who Fixes It** | Every error with its owner and the help needed; **Escalate…** to ADO + Teams after review |
| **Reports** | Daily and Weekly report, alerts, Copy for Teams; the baseline day is always named |
| **Pulls** | MCP Only reads every MCP state (2 parts); seven non-MCP pulls, one state each; a pull survives a hub restart |
| **Storefront checks** | Fast HTTP check first, browser only for unclear stores; a result from the last 7 days is reused |
| **Export** | Start here · Work · Reference · Diagnostics; short tab names; a lean export |

**Hand-over notes**

- Start the hub from your own terminal: `npm run hub` → https://example.invalid Sample data: `HUB_DEMO=1 npm run hub`.
- Demo ZIPs: `npm run package` (needs Node 18+) or `npm run package:portable` (Node bundled). `START-DEMO.cmd` = sample data; writes are off by default.
- Off on purpose, trial before turning on: `FIX_QUEUE_AUTO_SEND`, `FIX_QUEUE_CONFIGS_SEND`, `HUB_CHROME`, `HUB_CHROME_HIDDEN`.
- ADO / Teams escalation needs the `ESCALATE_*` settings in hub.env (not filled in yet).
- The Metadata Update and Entry Point cards are off: 100 test sends added no row on the portal (most likely a tool issue).
- 3 Script emails need a Analytics admin.
- Rules: [`OPERATING-RULES.md`](OPERATING-RULES.md) and [`docs/rules/`](docs/rules/) · why each rule exists: [`docs/RELEASE-NOTES.md`](docs/RELEASE-NOTES.md) · code tour: [`docs/CODE-WALKTHROUGH.md`](docs/CODE-WALKTHROUGH.md).

---

## Design

### System overview

```mermaid
flowchart LR
    Operator(["Operator"]) --> App["Hub app<br/>localhost:3336"]
    App --> Server["hub-server.ts<br/>HTTP + SSE"]
    Server --> Rules["Verdict and policy modules<br/>product-index · retrigger-policy · verify"]
    Server <-->|"CDP: signed-in debug Chrome"| Portal[("MerchantPortal")]
    Server -->|"browser send, on a person's action"| Analytics[("Analytics email")]
    Server -->|"HTTP check, then browser"| Stores["Storefronts"]
    Server --> Data[("Snapshots, ledger, journal")]
    Server --> Out["Excel workbook · Daily / Weekly report"]
    Server -->|"after review"| Escalate["ADO work item + Teams card"]
```

### How a fix runs

```mermaid
flowchart LR
    Pull["1. Pull"] --> Card["2. Today card<br/>issue + evidence"]
    Card --> Review["3. Review + hold<br/>a person approves"]
    Review --> Reread["4. Re-read the merchant"]
    Reread -->|"still safe"| Send["5. Send"]
    Reread -->|"changed or unreadable"| Skip["Not sent, reason named"]
    Send --> Check["6. Re-check"]
    Check --> Done["Completed"]
    Check --> Failed["Failed: error + owner"]
    Check --> Unknown["No answer: UNKNOWN"]
```

### Retrigger order

Only the first gap is worked. Each send passes the guardrail (see [`OPERATING-RULES.md`](OPERATING-RULES.md) §2c).

```mermaid
flowchart LR
    A["Advertiser configs"] --> B["Product ingestion"] --> C["Collection ingestion"] --> D["VectorIndex product index"]
    D --> E["VectorIndex collection index"] --> F["Webhook registration"] --> G["Metadata update"] --> H["Enrichment"]
```

### Who owns a failure

```mermaid
flowchart TD
    Err["Error text"] --> Json{".NET parser trace?"}
    Json -->|"yes"| J["JSON: a person checks"]
    Json -->|"no"| M{"Merchant rule, on an ingestion step?"}
    M -->|"yes"| Merchant["Merchant side"]
    M -->|"no"| O{"Fails inside our process?"}
    O -->|"yes"| Ours["Ours: engineering"]
    O -->|"no"| R["REVIEW: no guess"]
```

## Screenshots

> All screenshots use **sample data** (`HUB_DEMO=1`). Merchant names and numbers are made up; no real merchant data is shown.

| Today | Review before sending |
| --- | --- |
| ![Today](docs/updates/images/today.png) | ![Review sheet](docs/updates/images/chain-review.png) |

| Overview | Daily report |
| --- | --- |
| ![Overview](docs/updates/images/overview.png) | ![Daily report](docs/updates/images/report.png) |

---

## Table of Contents

- [Latest update — December 30, 2026 (hand-over)](#latest-update--december-30-2026-hand-over)
- [Design](#design)
- [Screenshots](#screenshots)
- [Overview](#overview)
- [Documentation](#documentation)
- [Merchant Issue Detection hub (localhost:3336)](#merchant-issue-detection-hub-localhost3336)
- [Hub redesign (new app at `/`)](#hub-redesign-new-app-at-)
- [Daily Operations](#daily-operations)
- [Architecture](#architecture)
- [Setup](#setup)
- [Commands](#commands)
- [Test Suites](#test-suites)
- [Screenshot Fallback](#screenshot-fallback)
- [Page Object Model](#page-object-model)
- [Configuration](#configuration)
- [Repo Skills](#repo-skills)

---

## Overview

Two halves of the same job — **is the merchant onboarded correctly**, and **does the widget actually
work on their storefront**.

| Half | Entry point | Scope | Description |
| --- | --- | --- | --- |
| **Merchant operations** | `npm run hub` → localhost:3336 | Eight daily pulls: MCP Only (every MCP state but Store Unavailable / Merchant Uninstalled, in 2 parts) + seven non-MCP pulls, one state each (Processing · Merchant Testing · Waitlisted · Bug Fixing · Pending Analysis · Blocked on Safety · Blocked on Merchant) | Fleet audit over the MerchantPortal APIs: onboarding failures, ownership, guarded retriggers, enrichment stage checks, next-run verification, daily ops workbook |
| **Storefront automation** | `npm test` | 8,000+ Shopify storefronts | Chat flow tests (TC1–TC6), smoke tests (S1–S6), screenshot capture, accessibility scans |

| Workflow                | Entry Point                                       | Description                                          |
| ----------------------- | ------------------------------------------------- | ---------------------------------------------------- |
| **Merchant Issue Detection** | `npm run hub`                                     | The app: Today · Overview · Merchants · Tools · Details · Report · History (classic view at `/classic`) |
| **Test Automation**     | `npm test`                                        | Full chat flow tests (TC1–TC6) + smoke tests (S1–S6) |
| **Screenshot Fallback** | `npx playwright test screenshot-fallback.spec.ts` | CLI-driven API-first + auto Playwright fallback      |
| **Presence Scan**       | `npm run test:presence`                           | Fast check: which stores have the chat widget active |

---

## Documentation

| Document | What it holds |
| --- | --- |
| [`docs/updates/2026-12-30_HUB-UPDATES-SINCE-DEC-14.md`](docs/updates/2026-12-30_HUB-UPDATES-SINCE-DEC-14.md) | **Latest: what changed since the Dec 14 demo, and the hand-over notes** (Dec 30, 2026). Screenshots and charts. Word version: [`2026-12-30_Hub-Updates-Since-Dec-14-Demo.docx`](docs/updates/2026-12-30_Hub-Updates-Since-Dec-14-Demo.docx) · Teams message and email: [`2026-12-30_EMAIL-and-Teams.md`](docs/updates/2026-12-30_EMAIL-and-Teams.md) |
| [`docs/MERCHANTPORTAL-GAPS-AND-HUB.md`](docs/MERCHANTPORTAL-GAPS-AND-HUB.md) | **Shop Agent — proposed MerchantPortal improvements** (for the Engineering Manager, Principal PM and senior engineering) — executive summary with detection time saved and the four decisions, open pain points P1–P4, 32 features MerchantPortal could adopt (each with the module where it already runs), MerchantPortal manual vs Merchant Issue Detection, tool by tool, scope (in / out and why — storefront test and screenshot tooling stay local QA), objective cards, monitoring, implementation path, **retirement review** (§4.4), APIs, demo script, every export sheet vs the MerchantPortal export, flowcharts F0–F6. Word version: `2026-12-02_Merchant-Issue-Detection.docx` · deck: `2026-12-02_Merchant-Issue-Detection.pptx` |
| [`docs/EMAIL-MerchantPortal-Overview.md`](docs/EMAIL-MerchantPortal-Overview.md) | Cover email for the Merchant Issue Detection proposal (attaches the Word document and deck) |
| [`docs/redesign/`](docs/redesign/README.md) | **Hub redesign — built, the hub at `/`** ([`PARITY.md`](docs/redesign/PARITY.md) = what is kept / cut before `/classic` goes). Design record: clickable prototype, build spec ([`SPEC.md`](docs/redesign/SPEC.md)), feature map, before and after screenshots. See [Hub redesign](#hub-redesign-new-app-at-) |
| [`OPERATING-RULES.md`](OPERATING-RULES.md) | The rules the code enforces — ownership, scope, guardrails, reporting conventions |
| [`docs/RELEASE-NOTES.md`](docs/RELEASE-NOTES.md) | Dated build notes, newest first — *why* each rule exists, anchor cases, verbatim portal errors |
| `tests/*.spec.ts` | Executable spec — every rule in `OPERATING-RULES.md` is pinned by a test |

Regenerate the Word document after editing the Markdown source:

```bash
node tools/md-to-docx.js docs/MERCHANTPORTAL-GAPS-AND-HUB.md "2026-12-02_Merchant-Issue-Detection.docx"
```

---

## Merchant Issue Detection hub (localhost:3336)

> `/` serves the **app** (Today · Overview · Merchants · Tools · Details · Report · History) — see
> [Hub redesign](#hub-redesign-new-app-at-). The seven tabs below are the **modules** behind it. The classic page
> (`tools/public/hub.html`) is kept at `/classic` on purpose, to compare with the app. Same server, same routes.

One Node server, seven tabs — **Merchant Issue Detection on MerchantPortal data** — each a self-contained
module behind its own route prefix and SSE namespace. `npm run hub` (or `npm run hub:watch` for
auto-restart). **🧰 Testing Tools** — one muted entry at the far right of the tab bar — opens 📸 Screenshot,
🧪 Test Runner and 🔍 Accessibility (local storefront QA, outside MerchantPortal). Team Map was archived
on 2026-12-02: see [`archive/README.md`](archive/README.md).

| Tab | Purpose | Uses MerchantPortal |
| --- | --- | --- |
| 📋 **MCP** | Lands on **🎯 Overview** — one screen: key numbers in boxes, top blockers / errors / what holds them, new today, today's runs. Drill-downs: All Details (pull · index · export controls) · Today · Report. Ops workbook `MMDDYYYY_MCP.xlsx` | Yes |
| 🛠 **Merchant Fixer** | Segment audit + guarded retrigger writes | Yes |
| ✅ **Fix Queue** | Approval-gated fixes over the loaded run: ① retrigger walk + readiness retriggers · ② status moves · ③ pre-onboarding check · ④ off-waitlist email · ⑤ verify DONE + escalate · ⑥ re-run test · ⑦ coverage. Every write opens 🔍 Review first and re-reads the merchant before sending; 📒 Today lists the day's writes | Yes |
| 🧩 **Step Matrix** | Paste adIDs → onboarding step table as a grid (+ xlsx) | Yes |
| 🔦 **Status & JS** | adID / domain / Analytics ID → status + JS signals | Yes |
| 🔎 **Ready for Merchant** | Discussion timeline, Merchant-Testing dwell, blocked episodes, reversions; Analytics off-waitlist email one adID at a time (Preview gates Send, ledger, dry run by default) | Yes |
| 📧 **Email Tools** | Merchant email streams (Final · Script · MCP Shipped JS-off) pulled live; sent / rejected ledger per email type; Analytics batch URLs; never clicks Send | Yes (list pages) |

**Portal access model.** MerchantPortal authorises `/portal-api/merchants` through the SPA session, so every read is
issued from inside a signed-in Chrome attached over CDP (`localhost:9222`). There is no service
token. The MCP tab can launch that Chrome for you (`POST /mcp/launch-chrome`).

**Guardrails that are not optional** — see `OPERATING-RULES.md` for the full set:

- A step is retriggered **only** when it is MISSING *and* has never been triggered; every refusal is
  named on the `Held by Guardrail` sheet.
- Write throttle: 1 write-run/day · 2h per-merchant · 6h per-step · 15 writes/hour · persistent ledger.
- UNKNOWN is never rendered as a verdict; sheets are written even when empty.

---

## Hub redesign (new app at `/`)

> **Status (2026-12-14): built and complete.** `npm run hub` opens the app at `/`. Every row of
> [`docs/redesign/PARITY.md`](docs/redesign/PARITY.md) is ✅ or ✂. The classic page was removed and then restored the
> same day: it stays at `/classic` on purpose, to compare with the app. The proposal below is kept as the design record.

The goal is simple. Someone who has never used the hub opens it and knows **what to do today** and
**why a merchant is stuck**. They should not need the tab names, the P-bands or the sheet layout.

The redesign changes screens, not logic. Every number and every write uses a route that exists today.
All classic controls (about 140) have a new home. The full map is in
[`docs/redesign/SPEC.md`](docs/redesign/SPEC.md) §6.

### What changes

| Today | Redesign |
| --- | --- |
| 7 tabs + Testing Tools, 179 buttons | 4 areas: **Today · Merchants · Tools · History** |
| Fix Queue ① to ⑦ as separate sections | One **Today board**: Needs your review → Sending & re-checking → Done today, plus Needs a person |
| Step Matrix, Status & JS, Discussion lookups | **Merchant 360 drawer**: one sentence verdict, onboarding as a line with the next safe step lit, readiness, timeline, one action |
| Verdict codes (`already_triggered`, P4, ATS override) | Plain sentences, with a glossary on hover |
| UNKNOWN shown like an empty value | Its own look: hatched, dashed border, the word UNKNOWN |
| 🔍 Review token screen | **Review sheet**: who, why, evidence, the exact request, then hold to confirm |
| Paste boxes on each tab | **Ctrl K**: find a merchant, paste adIDs, jump to an action |
| A log on every tab | One **activity dock** at the bottom for long runs |

### Screenshots

Prototype screens use sample merchants. Classic screens were taken with no run loaded.

| Classic | Redesign |
| --- | --- |
| ![Classic MCP overview](docs/redesign/images/current-mcp.png) | ![Today board](docs/redesign/images/new-01-today.png) |
| ![Classic Fix Queue](docs/redesign/images/current-fq.png) | ![Review sheet](docs/redesign/images/new-02-review.png) |
| ![Classic Step Matrix](docs/redesign/images/current-sm.png) | ![Merchant 360 drawer](docs/redesign/images/new-05-merchant-360.png) |
| ![Classic Status & JS](docs/redesign/images/current-sc.png) | ![Tools, check a list](docs/redesign/images/new-06-tools-bulk-check.png) |
| ![Classic Email Tools](docs/redesign/images/current-email.png) | ![Tools, merchant emails](docs/redesign/images/new-07-tools-emails.png) |

| Sending & re-checking | Merchants | Run a pull |
| --- | --- | --- |
| ![Sending](docs/redesign/images/new-03-sending.png) | ![Merchants](docs/redesign/images/new-04-merchants.png) | ![Run a pull](docs/redesign/images/new-08-run-pull.png) |

| Report & history | Ctrl K | Dark mode + UNKNOWN | Phone |
| --- | --- | --- | --- |
| ![Report and history](docs/redesign/images/new-09-report-history.png) | ![Command palette](docs/redesign/images/new-10-command-palette.png) | ![Dark mode](docs/redesign/images/new-11-dark-unknown.png) | ![Phone](docs/redesign/images/new-12-phone.png) |

### Where each classic tab goes

| Classic tab | New home |
| --- | --- |
| 📋 MCP (Overview, Today, Report, Run & controls) | Today board + hero numbers · History (report, Copy for Teams, workbook) · **Run a pull** in the header |
| ✅ Fix Queue | Today board cards + Review sheet · History (📒 Today) |
| 🛠 Merchant Fixer | Tools › Audit a segment · Tools › Webhooks for a list |
| 🧩 Step Matrix + 🔦 Status & JS | Tools › Check a list of merchants · Merchant 360 drawer |
| 🔎 Ready for Merchant | Tools › Off-waitlist email + a Today card |
| 📧 Email Tools | Tools › Merchant emails |
| 🧰 Testing Tools | Tools › Storefront testing (Screenshot · Test Runner · Accessibility) |

### Rules that do not change

- Nothing writes without a review. Every write re-reads the merchant first.
- A step is retriggered once, ever. The VectorIndex daily cap stays.
- UNKNOWN is never a verdict.
- Read-only and demo modes (`HUB_READONLY`, `HUB_WRITES=off`) work the same way.

### What shipped

| Phase | What shipped | PRs |
| --- | --- | --- |
| 1 | Shell, read-only Today board, Merchants + Merchant 360, `GET /mcp/merchants` + `GET /mcp/merchant` (at `/next`) | #67 · #70 · #71 |
| 2 | Review sheet on the existing write routes, Sending lane with re-check, Done today, History | #72 |
| 3a–3b | Run a pull, escalations, Ctrl K, glossary; all 8 Tools panels | #73 – #77 |
| 3c | `/` is the new app; classic at `/classic` | #78 |
| 3d | Accessibility, Test Runner, Screenshot native | #79 – #81 |
| 4 (parity) | `PARITY.md` · run controls · Daily Report · triage · Overview · All details | #82 – #87 |
| 4e | Merchant Fixer real run and off-waitlist send to a pasted list, each behind its own review token | #89 |
| — | Classic page removed, then restored at `/classic` the same day (kept on purpose) | — |

Views added during parity beyond the proposal's
four areas: Overview, Details, Report.

### See it

- Open [`docs/redesign/hub-redesign-prototype.html`](docs/redesign/hub-redesign-prototype.html) in a
  browser. It is one file, uses sample data and calls no API.
- The real thing: `npm run hub`, then https://example.invalid
- [`docs/redesign/PROMPTS.md`](docs/redesign/PROMPTS.md): the build prompts. Steps 0–3 are **done — do not run them**
  (they would build a second app). `/redesign 4` compares the hub with the prototype; `/redesign 5` is what is left.
- The build spec, with its review corrections (§8b), is [`docs/redesign/SPEC.md`](docs/redesign/SPEC.md).

---

## Daily Operations

| Cadence | Operation | Where | Output |
| --- | --- | --- | --- |
| Start of day | Launch hub (starts no pull by itself) | `npm run hub` | — |
| Start of day | Live pull — **Run a pull**: **MCP Only** (every MCP state, 2 parts) or one of seven non-MCP pulls (Processing · Merchant Testing · Waitlisted · Bug Fixing · Pending Analysis · Blocked on Safety · Blocked on Merchant), each with its own baseline | Header → *Run a pull* | Today cards + Overview |
| Daily | Review and send the Today cards (step chains, moves, emails); each send is re-checked | Today | Completed / Failed per card |
| Daily | Daily / Weekly report, Who Fixes It, escalations | Report · Today | Copy for Teams · ADO work items |
| Daily | Index run — onboarding summary, step table, Discussion, webhooks, Enrichment tab per merchant | MCP tab → *Index run* | Enriched roster |
| Daily | Export the ops workbook | `GET /mcp/export` | `MMDDYYYY_MCP.xlsx` (25 sheets, opens on Visual Summary; retrigger-only workbooks for Waitlisted / Pending / Bug Fixing) |
| Daily | Did yesterday's fixes work? | Workbook → *Resolved Since Last Run* | RESOLVED / STILL THERE / UNKNOWN per issue |
| Daily | Merchant emails + off-waitlist emails | Email Tools · Ready for Merchant | Ledgered batches; one-by-one confirmed sends |
| Daily | Work the red column + merchant outreach list | Workbook sheets | Tickets / merchant emails |
| Daily | Retrigger candidates — dry run, then guarded writes | Merchant Fixer tab | Fired steps + held list |
| End of day | EOD snapshot + same-day diff | MCP tab → *Daily diff* | BA-upgrade count, new-since list |
| On demand | Storefront reality check (QA, outside the hub) | `npm test` · `npm run test:accessibility` | Playwright HTML report |

---

## Architecture

```
src/
  pages/
    BasePage.ts              # Abstract base — navigation, click, fill, screenshot utilities
    ChatAgent.ts             # Chat widget: entry detection, suggestions, reset, site status
    ProductPage.ts           # Product cards: add-to-cart, cart count, carousel, integrity
  helpers/
    Logger.ts                # Namespaced ANSI console logger with timestamps
    DebugHelper.ts           # Capture screenshot + debug report on test failure
    ScreenshotApi.ts         # Azure Screenshot API client (checkWidget, fetchResult)
    constants.ts             # Shared regex constants (ADD_TO_CART_REGEX, etc.)
  fixtures/
    index.ts                 # Custom Playwright fixtures (chatAgent, productPage)

tests/
  shopping-agent.spec.ts       # Full flow: TC1–TC6 per site (serial)
  sanity.spec.ts               # Smoke tests: S1–S6 per site (independent)
  screenshot-fallback.spec.ts  # API-first + Playwright fallback capture
  chat-presence.spec.ts        # Widget presence check

tools/
  hub-server.ts                # Merchant Issue Detection hub — HTTP + SSE + route delegation (:3336)
  md-to-docx.js                # Markdown → Word via the Word desktop app (COM)
  modules/
    portal.ts                  # MerchantPortal access over CDP Chrome — attach, fetch, brand search
    mcp-validation.ts          # MCP dashboard, live pull, the whole ops workbook
    product-index.ts           # Verdict layer — step analysis, missing steps, blocker ownership
    verify.ts                  # Double verification — a failure needs 2 agreeing sources
    retrigger-policy.ts        # Priority bands (P1–P5) + the MISSING/never-triggered gate
    retrigger-guard.ts         # Write throttle — runs/day, cooldowns, hourly cap, ledger
    merchant-fixer.ts          # Segment audit + guarded retrigger writes
    discussion-scraper.ts      # Discussion API → timeline, dwell, blocked episodes, reversions
    index-snapshot.ts          # SOD/EOD roster snapshots + daily diff
    site-verdict.ts            # THE store classifier — used by every scanner
    accessibility.ts           # Two-phase storefront scan — kept for the MCP run's storefront probe
    step-matrix.ts · status-check.ts · email-ledger.ts · rfm-offwaitlist.ts
  public/app/                  # The hub page (Preact + htm, vendored): Today · Overview · Merchants · Tools · Details · Report · History
  data/                        # Snapshots, ledgers, run manifests (gitignored output)

test-data/
  sites.json                   # Empty by default — the storefront suites' site list (SITES_FILE overrides)
  sites.default.json           # The original 172-store list (SITES_FILE to use it)

docs/
  MERCHANTPORTAL-GAPS-AND-HUB.md     # High-level overview — portal gaps vs. what the Hub adds
  RELEASE-NOTES.md             # Dated build notes — the why behind every rule

playwright.config.ts           # Timeouts, browsers, projects
table-reporter.ts              # Custom reporter: colourised table summary
```

### How Everything Connects — storefront half

```mermaid
flowchart LR
    classDef dev   fill:#2f81f7,color:#fff,stroke:none,rx:6
    classDef tool  fill:#1c2128,color:#e6edf3,stroke:#30363d,rx:6
    classDef api   fill:#3fb950,color:#fff,stroke:none,rx:6
    classDef pw    fill:#bc8cff,color:#fff,stroke:none,rx:6
    classDef out   fill:#d29922,color:#fff,stroke:none,rx:6

    Dev(["👤 Developer"]):::dev

    subgraph Tests["🧪  Playwright Test Runner"]
        T1["shopping-agent.spec\nTC1 – TC4"]:::tool
        T2["sanity.spec\nS1 – S3"]:::tool
        T3["screenshot-fallback.spec"]:::tool
    end

    Dev -->|"npm test"| Tests

    T3 -->|"fetchResult()"| AzureAPI["☁  Azure\nScreenshot API"]:::api

    T1 & T2 -->|"openChat · addToCart"| Store["🛒 Shopify Store"]:::pw
    T3 -->|"checkSiteStatus · openChat"| Store
    Store --> Desktop["📁 Desktop / today /\nsite / after.png"]:::out
    Store --> PlaywrightReport["📋 Playwright\nHTML Report"]:::out
```

---

## Setup

```bash
npm install                  # Install dependencies
npx playwright install       # Install browsers (Chromium, Firefox, WebKit)
```

---

## Commands

### Test Commands

| Command                 | Description                               |
| ----------------------- | ----------------------------------------- |
| `npm test`              | Full suite — all sites, TC1–TC6           |
| `npm run test:sanity`   | Smoke tests — S1–S6 per site              |
| `npm run test:shopping` | Full shopping flow only                   |
| `npm run test:presence` | Chat widget presence check                |
| `npm run test:headed`   | Headed browser (visible)                  |
| `npm run test:chrome`   | Chromium only                             |
| `npm run test:firefox`  | Firefox only                              |
| `npm run test:mobile`   | Mobile Chrome                             |
| `npm run report`        | Open HTML report                          |
| `npm run clean`         | Remove reports, screenshots, test-results |

### Hub Commands

| Command              | Description                                                        |
| -------------------- | ------------------------------------------------------------------ |
| `npm run hub`        | Start Merchant Issue Detection on localhost:3336 — **the main entry point** |
| `npm run hub:watch`  | Same, with a watchdog that restarts on crash                       |
| `npm run typecheck`  | `tsc --noEmit` over `tools/` (the hub runs transpile-only)         |

### MerchantPortal CLIs

Each needs the CDP debug Chrome signed into MerchantPortal / Analytics.

| Command                  | Description                                                     |
| ------------------------ | --------------------------------------------------------------- |
| `npm run merchantportal:status`| adID / domain / Analytics ID → status + JS signals (CLI form of the Status tab) |
| `npm run woo:errors`     | Unique WooCommerce / onboarding errors + merchant counts (read-only) |

### Archived

The standalone tool servers (`screenshot:tool`, `test:ui`, `accessibility:tool`) and `analytics:team`
moved to [`archive/`](archive/README.md) on 2026-12-02 — use the hub's 🧰 Testing Tools entry instead.
`npm run screenshot:csv` (bulk screenshots from a CSV) is available again. On 2026-12-07 the
superseded scripts followed them (`scan`, `scan:list`, `check:accessibility`, `ba:ship`,
`analytics:domain`, `report:processing`, the Electron packaging and seven one-off report scripts) —
see [`archive/README.md`](archive/README.md) for what replaces each.

### Screenshot Fallback

```bash
# All sites in test-data/sites.json — API-first, Playwright fallback for failures
npx playwright test tests/screenshot-fallback.spec.ts --project=Chrome --headed

# Force Playwright only (skip API)
SKIP_API=true npx playwright test tests/screenshot-fallback.spec.ts --project=Chrome --headed

# Single site
npx playwright test tests/screenshot-fallback.spec.ts --project=Chrome --headed -g "retro-game-and-setup"
```

---

## Test Suites

### `shopping-agent.spec.ts` — Full Flow (TC1–TC6)

Runs **serially** per site — each TC builds on the previous, sharing one page instance.

| TC  | Name                               | What it does                                                     |
| --- | ---------------------------------- | ---------------------------------------------------------------- |
| TC1 | Open Site and Find Chat            | Navigate, dismiss popups, find chat entry point, open chat       |
| TC2 | Left Suggestion – Add to Cart      | Click leftmost suggestion → wait for cards → add left card       |
| TC3 | Middle Suggestion + Sub-suggestion | New chat → middle → handle sub-suggestion if needed → add middle |
| TC4 | Right Suggestion + Scroll Carousel | New chat → right → scroll carousel → add rightmost card          |
| TC5 | Suggestion Text, Product Detail, Image Validation | Validate suggestion text, product detail and images       |
| TC6 | Mobile Widget Presence (Screenshot API) | Mobile widget presence, judged on the Screenshot API's answer |

```mermaid
flowchart LR
    classDef step  fill:#1c2128,color:#e6edf3,stroke:#30363d,rx:8
    classDef pass  fill:#3fb950,color:#fff,stroke:none,rx:8
    classDef fail  fill:#f85149,color:#fff,stroke:none,rx:8
    classDef check fill:#d29922,color:#fff,stroke:none,rx:8

    S(["🌐 Site URL"]):::step

    subgraph TC1["TC1 — Open Chat"]
        A1["Navigate\n+ dismiss popups"]:::step -->
        A2["Find entry point\n(icon / nav / iframe)"]:::step -->
        A3{"Chat log\nvisible?"}:::check
        A3 -->|No| A4["✖ Fail"]:::fail
        A3 -->|Yes| A5["✔ Pass"]:::pass
    end

    subgraph TC2["TC2 — Left Suggestion"]
        B1["Click LEFT\nsuggestion"]:::step -->
        B2["Wait for\nproduct cards"]:::step -->
        B3["Add to cart\nleft card"]:::step -->
        B4{"Cart ≥ 1?"}:::check
        B4 -->|Yes| B5["✔ Pass"]:::pass
        B4 -->|No| B6["✖ Fail"]:::fail
    end

    subgraph TC3["TC3 — Middle + Sub"]
        C1["New chat"]:::step -->
        C2["Click MIDDLE\nsuggestion"]:::step -->
        C3{"Cards\nvisible?"}:::check
        C3 -->|No| C4["Click sub-\nsuggestion"]:::step --> C3
        C3 -->|Yes| C5["Add to cart\nmiddle card"]:::step -->
        C6["✔ Pass"]:::pass
    end

    subgraph TC4["TC4 — Right + Carousel"]
        D1["New chat"]:::step -->
        D2["Click RIGHT\nsuggestion"]:::step -->
        D3["Scroll\ncarousel"]:::step -->
        D4["Add to cart\nright card"]:::step -->
        D5["✔ Pass"]:::pass
    end

    S --> TC1 --> TC2 --> TC3 --> TC4
```

### `sanity.spec.ts` — Smoke Tests (S1–S6)

Lightweight per-site checks, each test **independent**:

| S#  | Name                                  | What it does                                         |
| --- | ------------------------------------- | ---------------------------------------------------- |
| S1  | Site opens, no JS errors, chat entry visible | Navigate + open chat — passes if chat log is visible and no JS errors |
| S2  | At least 3 initial suggestions appear | Assert `getSuggestionCount() >= 3`                   |
| S3  | Suggestions respond within SLA and products add to cart | left / middle / right → add to cart → verify count |
| S4  | Product cards have image, name, price and add button | Card integrity per suggestion        |
| S5  | Cumulative cart count matches items added | Cart count after every add                       |
| S6  | Chat response language matches site language | Response language vs `<html lang>`            |

---

## Screenshot Fallback

**File:** `tests/screenshot-fallback.spec.ts`

### Per-Site Decision Flow

```mermaid
flowchart TD
    classDef step   fill:#1c2128,color:#e6edf3,stroke:#30363d,rx:8
    classDef pass   fill:#3fb950,color:#fff,stroke:none,rx:8
    classDef fail   fill:#f85149,color:#fff,stroke:none,rx:8
    classDef skip   fill:#79c0ff,color:#000,stroke:none,rx:8
    classDef check  fill:#d29922,color:#fff,stroke:none,rx:8

    START(["📋 Site from sites.json"]):::step

    START --> CHK1{"📁 after.png\nalready exists?"}:::check
    CHK1 -->|Yes| SKIP(["⏭ Skip"]):::skip
    CHK1 -->|No| API["☁ Call Azure\nScreenshot API"]:::step

    API --> CHK2{"ok?"}:::check
    CHK2 -->|Yes| DONE_API(["✔ API Success\ndone"]):::pass

    CHK2 -->|No| STATUS["🔍 checkSiteStatus"]:::step

    STATUS --> CHK3{"Site\naccessible?"}:::check
    CHK3 -->|No| REASON(["✖ Return reason\nadd to manual list"]):::fail

    CHK3 -->|Yes| CHAT["💬 openChat"]:::step
    CHAT --> CHK4{"Chat\nopened?"}:::check
    CHK4 -->|No| REASON

    CHK4 -->|Yes| TRY_L["⬅ Try LEFT\nsuggestion + cart"]:::step
    TRY_L --> CHK5{"Cart ≥ 1?"}:::check
    CHK5 -->|Yes| SAVE

    CHK5 -->|No| NEW1["🔄 New chat"]:::step --> TRY_M["⬅ Try MIDDLE\nsuggestion + cart"]:::step
    TRY_M --> CHK6{"Cart ≥ 1?"}:::check
    CHK6 -->|Yes| SAVE

    CHK6 -->|No| NEW2["🔄 New chat"]:::step --> TRY_R["⬅ Try RIGHT\nsuggestion + cart"]:::step
    TRY_R --> CHK7{"Cart ≥ 1?"}:::check
    CHK7 -->|Yes| SAVE
    CHK7 -->|No| HARDFAIL(["✖ All 3 failed\nadd to manual list"]):::fail

    SAVE(["📸 Save screenshot\nDesktop/today/site/after.calpng"]):::pass
```

### Failure Reasons Detected

| Reason                     | Source                       | Description                                  |
| -------------------------- | ---------------------------- | -------------------------------------------- |
| Coming Soon / Opening Soon | `checkSiteStatus`            | Pre-launch page — store not yet public       |
| Password wall              | `checkSiteStatus`            | Shopify `/password` form                     |
| HTTP 403                   | `checkSiteStatus`            | Access forbidden                             |
| HTTP 404                   | `checkSiteStatus`            | Store URL not found                          |
| SSL/TLS error              | `checkSiteStatus`            | Certificate error on navigation              |
| DNS resolution failed      | `checkSiteStatus`            | Domain does not exist                        |
| Chat entry not found       | `findEntrypointWithFallback` | Page loaded but no Shopping Agent widget        |
| Failed to open chat        | `openChat`                   | Widget found but interaction failed          |
| All 3 suggestions failed   | `trySuggestion × 3`          | Add-to-cart did not register on any position |

### Output Location

```
Desktop/
  2026-04-03/             ← YYYY-MM-DD (today)
    retro-game-and-setup/
      after.png
    whistlefish/
      after.png
```

---

## Page Object Model

### Class Hierarchy

```mermaid
flowchart TD
    classDef base   fill:#2f81f7,color:#fff,stroke:none,rx:8
    classDef page   fill:#1c2128,color:#e6edf3,stroke:#30363d,rx:8
    classDef helper fill:#3fb950,color:#fff,stroke:none,rx:8

    BASE["🏗 BasePage\n─────────────────\nnavigate(url)\nsafeClick(locator)\nwaitForElement()\nfill / getText / isVisible\nscreenshot()"]:::base

    CHAT["💬 ChatAgent\n─────────────────\nopenChat(url)\ncheckSiteStatus(url)\nclickSuggestionByPosition()\nwaitForResponseOrError()\nstartNewChat()\ngetLastAIResponseText()"]:::page

    PROD["🛒 ProductPage\n─────────────────\nsetContext(root)\naddToCartByPosition()\ngetCurrentCartCount()\nverifyCartCount()\nverifyCardIntegrity()\nscrollProductCarousel()"]:::page

    API["☁ ScreenshotApi\n─────────────────\ncheckWidget(shopId)\nfetchResult(shopId, opts)\nbuildShopId(url)"]:::helper

    LOG["📝 Logger\n─────────────────\ninfo(msg)\nerror(msg)\ndebug(msg)"]:::helper

    DEBUG["🐛 DebugHelper\n─────────────────\ncaptureOnFailure()\n → screenshot\n → button list\n → chat content"]:::helper

    BASE --> CHAT
    BASE --> PROD
    CHAT -. uses .-> LOG
    PROD -. uses .-> LOG
    CHAT -. uses .-> DEBUG
    API -. used by .-> CHAT
```

### `ChatAgent` — Entry Point Detection

```mermaid
flowchart LR
    classDef step  fill:#1c2128,color:#e6edf3,stroke:#30363d,rx:8
    classDef pass  fill:#3fb950,color:#fff,stroke:none,rx:8
    classDef check fill:#d29922,color:#fff,stroke:none,rx:8

    START(["findEntrypointWithFallback()"]):::step

    START --> T1["🔍 Tier 1 — Primary\nads-agent-host · entrypoint-text\nShopping Agent group · AI icon\n(15 s timeout)"]:::step
    T1 --> C1{"Found?"}:::check
    C1 -->|Yes| DONE(["✔ Return locator"]):::pass

    C1 -->|No| T2["🔍 Tier 2 — Fallback\naria-label · data-testid\nchat button patterns\n(5 s timeout)"]:::step
    T2 --> C2{"Found?"}:::check
    C2 -->|Yes| DONE

    C2 -->|No| T3["🔍 Tier 3 — Named Iframes\niframe title/name/id patterns\n(5 s timeout)"]:::step
    T3 --> C3{"Found?"}:::check
    C3 -->|Yes| DONE

    C3 -->|No| T4["🔍 Tier 4 — Dynamic Frames\nScan all page.frames()\nskip google / youtube\n(500 ms each)"]:::step
    T4 --> C4{"Found?"}:::check
    C4 -->|Yes| DONE
    C4 -->|No| FALLBACK(["↩ Default entrypoint\ngetByTestId('entrypoint-text')"]):::step
```

### `ProductPage` — Add to Cart Scenarios

```mermaid
flowchart TD
    classDef step  fill:#1c2128,color:#e6edf3,stroke:#30363d,rx:8
    classDef pass  fill:#3fb950,color:#fff,stroke:none,rx:8
    classDef check fill:#d29922,color:#fff,stroke:none,rx:8
    classDef retry fill:#d29922,color:#fff,stroke:none,rx:8

    CLICK(["Click Add to Cart button"]):::step

    CLICK --> S1{"/cart/add.js\nwithin 3 s?"}:::check
    S1 -->|Yes| P1(["✔ Scenario 1\nDirect add"]):::pass

    S1 -->|No| S2{"Variant picker\nmodal open?"}:::check
    S2 -->|Yes| A2["Click picker's\nAdd to Cart\nforce: true"]:::step --> P2(["✔ Scenario 2\nVariant picker"]):::pass

    S2 -->|No| S3{"URL →\n/products/*?"}:::check
    S3 -->|Yes| A3["Click PDP\nAdd to Cart"]:::step --> P3(["✔ Scenario 3\nPDP navigation"]):::pass

    S3 -->|No| S4{"Cart count\n> 0?"}:::check
    S4 -->|Yes| P4(["✔ Scenario 4\nSilent add"]):::pass

    S4 -->|No| RETRY{"Retry\n< 3?"}:::retry
    RETRY -->|Yes| ESC["Esc — close modal\nretry"]:::step --> CLICK
    RETRY -->|No| WARN(["⚠ Return — may\nnot have added"]):::step
```

### `ProductPage` — Cart Count Fallback Chain

```mermaid
flowchart LR
    classDef step fill:#1c2128,color:#e6edf3,stroke:#30363d,rx:8
    classDef pass fill:#3fb950,color:#fff,stroke:none,rx:8
    classDef check fill:#d29922,color:#fff,stroke:none,rx:8

    START(["getCurrentCartCount()"]):::step

    START --> T1["1️⃣ /cart.js API\nfetch('/cart.js')\n→ item_count"]:::step
    T1 --> C1{"Number\nreturned?"}:::check
    C1 -->|Yes| DONE(["✔ Return count"]):::pass

    C1 -->|No| T2["2️⃣ aria-label\n'Shopping cart with N items'\nDawn / Retro Game theme"]:::step
    T2 --> C2{"Match\nfound?"}:::check
    C2 -->|Yes| DONE

    C2 -->|No| T3["3️⃣ DOM badge\n.cart-count-bubble\n#cart-icon-bubble\n[data-cart-count]"]:::step
    T3 --> C3{"Match\nfound?"}:::check
    C3 -->|Yes| DONE
    C3 -->|No| ZERO(["Return 0"]):::step
```

---

## Configuration

### Playwright Settings

| Setting            | Value                                                | Notes                             |
| ------------------ | ---------------------------------------------------- | --------------------------------- |
| Test timeout       | 240 s                                                | Per test case                     |
| Expect timeout     | 15 s                                                 | Assertion waits                   |
| Action timeout     | 15 s                                                 | Click, fill, etc.                 |
| Navigation timeout | 30 s                                                 | `page.goto`                       |
| Workers            | 1                                                    | Serial — TC1–TC6 share page state |
| Retries            | 1                                                    | First retry captures trace        |
| Viewport           | 1280 × 720                                           | Desktop                           |
| Browsers           | Chromium (incognito), Firefox, WebKit, Mobile Chrome |                                   |
| Headless           | true                                                 | Override: `--headed`              |

### URL Parameters

```bash
# Default flight flag injected to every URL:
?setflight=test_traffic%2Caichat

# Override via environment variable:
URL_PARAMS="setflight=test_traffic%2Caichat" npm test
```

### Reports

| Output              | Location                           | How to open                 |
| ------------------- | ---------------------------------- | --------------------------- |
| HTML report         | `reports/html/`                    | `npm run report`            |
| JSON report         | `reports/report.json`              | Any JSON viewer             |
| Screenshots         | `screenshots/`                     | File explorer               |
| Debug reports       | `reports/`                         | Opened on failure           |
| Playwright traces   | `test-results/`                    | `npx playwright show-trace` |
| Screenshot captures | `Desktop/<today>/<site>/after.png` | File explorer               |

---

## Repo Skills

This is the human-facing catalogue and the only place the skills are listed — the agent
gets them from the harness, so `OPERATING-RULES.md` deliberately does not restate them.
When you add a file to `.claude/commands/`, add its row here.

### Test Management

| Skill               | Command                | Description                                  |
| ------------------- | ---------------------- | -------------------------------------------- |
| Run Tests           | `/run-tests`           | Run full suite or filter by site/TC          |
| New Test Case       | `/new-tc`              | Scaffold TC5+ into shopping-agent.spec.ts    |
| Add Store           | `/add-store`           | Add a new Shopify store to all test suites   |
| Show Report         | `/show-report`         | Open HTML / JSON / table report              |
| Coverage Report     | `/coverage-report`     | Pass/fail matrix — all sites × all TCs       |
| Fix Queue Coverage  | `/fix-queue-coverage`  | Every export issue → a ✅ Fix Queue lane, or named (read-only) |
| Screenshot Tool     | `/screenshot-tool`     | Open the hub's 🧰 Testing Tools → 📸 Screenshot |
| Screenshot Fallback | `/screenshot-fallback` | API-first + auto Playwright fallback capture |
| Test UI             | `/test-ui`             | Legacy server archived — use the hub's 🧰 Testing Tools → 🧪 Test Runner |
| Hub                 | `/hub`                 | Start / open Merchant Issue Detection (localhost:3336) |

### Debugging & Repair

| Skill          | Command           | Description                               |
| -------------- | ----------------- | ----------------------------------------- |
| Debug Test     | `/debug-test`     | Diagnose failures from report.json        |
| Fix Bug        | `/fix-bug`        | Edit page objects, helpers, or test logic |
| Heal Selectors | `/heal-selectors` | Auto-detect and fix broken locators       |
| Flaky Detect   | `/flaky-detect`   | Classify and fix flaky test root causes   |
| Trace Analyze  | `/trace-analyze`  | Parse Playwright `.zip` traces            |

### Site Inspection

| Skill              | Command               | Description                                         |
| ------------------ | --------------------- | --------------------------------------------------- |
| Inspect Site       | `/inspect-site`       | Dump accessibility tree, identify chat widget       |
| Find Locator       | `/find-locator`       | Best Playwright locator for any UI element          |
| Validate Selectors | `/validate-selectors` | Check all ChatAgent/ProductPage selectors live      |
| Bulk Scan          | `/bulk-scan`          | Batch presence check — chat widget health dashboard |
| Codegen            | `/codegen`            | Launch Playwright recorder                          |

### Quality & Analysis

| Skill         | Command          | Description                                          |
| ------------- | ---------------- | ---------------------------------------------------- |
| Visual Diff   | `/visual-diff`   | Before/after screenshot comparison                   |
| Check Network | `/check-network` | Map 4xx/5xx requests to root causes                  |
| Perf Check    | `/perf-check`    | Core Web Vitals + chat widget load time              |
| A11y Check    | `/a11y-check`    | WCAG 2.1 AA accessibility audit                      |
| AI Validate   | `/ai-validate`   | AI response quality — relevance, language, integrity |

### Development

| Skill       | Command        | Description                                |
| ----------- | -------------- | ------------------------------------------ |
| Add Feature | `/add-feature` | Plan and implement a new framework feature |
| Use Tool    | `/use-tool`    | Run or inspect tools in `tools/`           |
| Redesign    | `/redesign`    | Check the built redesign against the prototype (`4`) or finish what is left (`5`); phases 0–3 are done (`docs/redesign/PROMPTS.md`) |

---

_Last updated: 2026-04-03_
