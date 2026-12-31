const fs = require('fs');
const path = require('path');
const K = require('./kit');
const {
  D, C, CW, p, eyebrow, title, h2, h3, bullet, run, rich,
  dataTable, metaTable, statTiles, callout, calloutPair, spacer, cell,
  numbering, docDefaults, pageSetup, noBorders, line, NONE,
} = K;
const {
  Document, Packer, Paragraph, TextRun, Footer, PageNumber, AlignmentType,
  Table, TableRow, WidthType, ShadingType, BorderStyle, ImageRun, LineRuleType,
} = D;

// ── figure: framed screenshot + numbered caption ───────────────────────
const IMG_W = 660;
function figure(file, ratio, n, caption) {
  const data = fs.readFileSync(path.join(__dirname, 'img', file));
  const frame = new Table({
    columnWidths: [CW],
    width: { size: CW, type: WidthType.DXA },
    borders: noBorders,
    rows: [new TableRow({
      cantSplit: true,
      children: [cell([new Paragraph({
        children: [new ImageRun({ type: 'png', data, transformation: { width: IMG_W, height: Math.round(IMG_W * ratio) } })],
        spacing: { after: 0, line: 240, lineRule: LineRuleType.AT_LEAST },
      })], {
        w: CW,
        borders: { top: line(C.rule, 4), bottom: line(C.rule, 4), left: line(C.rule, 4), right: line(C.rule, 4) },
        mt: 40, mb: 30, ml: 40, mr: 40,
      })],
    })],
  });
  const cap = new Paragraph({
    children: [
      run('Figure ' + n + '  ', { size: 16, bold: true, color: C.accent }),
      ...K.rich(caption, { size: 16, color: C.muted }),
    ],
    spacing: { before: 80, after: 230, line: 230 },
  });
  return [frame, cap];
}

// ── pipeline strip (6 steps) ─────────────────────────────────────────────
function pipeline(steps) {
  const w = Math.floor(CW / steps.length);
  const widths = steps.map((_, i) => (i === steps.length - 1 ? CW - w * (steps.length - 1) : w));
  return new Table({
    columnWidths: widths,
    width: { size: CW, type: WidthType.DXA },
    borders: noBorders,
    rows: [new TableRow({
      children: steps.map((s, i) => cell([
        p(String(i + 1), { size: 16, bold: true, color: 'FFFFFF', after: 0, line: 200 }),
        p(s.name, { size: 17, bold: true, color: C.ink, after: 40, line: 220, before: 40 }),
        p(s.desc, { size: 15, color: C.muted, after: 0, line: 210 }),
      ], {
        w: widths[i],
        fill: i % 2 === 0 ? C.panel : C.panelAlt,
        borders: { top: line(C.accent, 12), bottom: NONE, left: NONE,
                   right: i === steps.length - 1 ? NONE : { style: BorderStyle.SINGLE, size: 4, color: 'FFFFFF' } },
        mt: 90, mb: 100, ml: 110, mr: 90,
      })),
    })],
  });
}

// number badge rendered as a small shaded run is not possible inline; use accent digit instead
function pipelineFixed(steps) {
  const w = Math.floor(CW / steps.length);
  const widths = steps.map((_, i) => (i === steps.length - 1 ? CW - w * (steps.length - 1) : w));
  return new Table({
    columnWidths: widths,
    width: { size: CW, type: WidthType.DXA },
    borders: noBorders,
    rows: [new TableRow({
      children: steps.map((s, i) => cell([
        new Paragraph({
          children: [
            run(String(i + 1), { size: 22, bold: true, color: C.accent }),
            run('   ' + s.name, { size: 17, bold: true, color: C.ink }),
          ],
          spacing: { after: 60, line: 220 },
        }),
        p(s.desc, { size: 15, color: C.muted, after: 0, line: 215 }),
      ], {
        w: widths[i],
        fill: C.panel,
        borders: { top: line(C.accent, 12), bottom: NONE, left: NONE,
                   right: i === steps.length - 1 ? NONE : { style: BorderStyle.SINGLE, size: 6, color: 'FFFFFF' } },
        mt: 100, mb: 110, ml: 120, mr: 90,
      })),
    })],
  });
}

const children = [];
const push = (...x) => x.forEach(i => children.push(i));

// ═══════════════════════════ COVER BLOCK ═════════════════════════════════
push(
  eyebrow('Merchant Issue Detection  ·  Merchant Operations'),
  ...title(
    'Daily Operations and Supporting Tooling',
    'What I run every day, what I work off, and how the tooling is set up — high level, no implementation detail.',
  ),
  spacer(60),
  metaTable([
    ['Author', 'Young Min Kim — SDET, Shopping Agent'],
    ['Date', '18 September 2026'],
    ['Prepared for', 'Alex Kalomoiros'],
    ['Companion note', '2026-09-18_Merchant-Issue-Detection-MerchantPortal-Gaps-and-Asks.docx — where the portal stops short, and what would help'],
    ['Depth on request', 'OPERATING-RULES.md — what the tooling enforces  ·  docs/RELEASE-NOTES.md — why each rule exists'],
  ]),
  spacer(110),
  statTiles([
    { value: '~990', label: 'MCP merchants', note: 'of 51,662 in the portal' },
    { value: '1,000+', label: 'Rows reviewed daily', note: 'one cohort pass per day' },
    { value: '10', label: 'Hub tabs', note: 'one local Node server' },
    { value: '8,000+', label: 'Storefronts', note: 'automated test scope' },
  ]),
);

// ═══════════════════════════ 1. BACKGROUND ═══════════════════════════════
push(
  h2('1', 'Background — how the work got here'),
  p('When I joined, the expectation was **E2E test automation across many merchants**, and that is where the first tooling went: Playwright flows that open the chat widget, run the shopping journey and capture a screenshot at the end. That part is now fully automated and runs on its own.'),
  p('Since then the role has shifted to **MerchantPortal merchant operations**. I take the daily **ICM tickets from the Support team** and work the onboarding issues behind them, and I am the **only person on the MerchantPortal MCP side**. Merchants keep arriving, so the queue has to be worked every day to keep the MCP number as low as possible — nothing can be deferred without the backlog growing. This is also not my only workload: parallel requests from Ankit and other engineers, such as clearing large backlogs, take a working day of their own.'),
  spacer(40),
  callout([
    p('**One person, and only part of the day available.** Those two facts are what shaped the tooling: everything below is built to work unattended in the background while I am on an ICM ticket or a backlog request.', { after: 0, size: 19 }),
  ]),
);

// ═══════════════════════════ 2. DAILY ════════════════════════════════════
push(
  h2('2', 'What I run on a daily basis'),
  p('Fleet size is **~990 MCP merchants** out of 51,662 in the portal, and in practice **1,000+ merchant rows reviewed per day**. The 8,000+ storefronts in the automated test scope sit on the other side of the job.'),
  spacer(40),
  dataTable({
    widths: [1450, 2350, 6280],
    head: ['When', 'Operation', 'What happens'],
    firstBold: false,
    size: 17,
    rows: [
      ['Start of day', 'Start the Hub, then ICM intake', 'The local server comes up, takes a start-of-day roster snapshot and collects yesterday’s case log. I then work the Support team’s ICM tickets against each merchant’s onboarding record'],
      ['Morning', 'Fleet sweep — live pull + batch check', 'Pulls the MCP cohort, then reads each merchant’s onboarding step table, Discussion and webhook state. **Runs unattended for tens of minutes**'],
      ['Morning', 'Export the workbook', 'One Excel file, ~20 sheets — one sheet per question I need answered'],
      ['Daily — **largest task**', 'Missing steps', 'Find the onboarding steps that never ran, then retrigger them under the guardrail (**Client Config** most often). Every step held back gets a named reason'],
      ['Daily', 'Onboarding failures', 'Read each failure and decide merchant-side or ours → merchant outreach list or our bug list'],
      ['Daily', 'Merchant-side routing', 'Product Ingestion errors that are the merchant’s to fix — **I move those to Blocked on Merchant by hand**'],
      ['Daily', 'Webhook unknown', 'Almost always an unreachable store — I verify the storefront and **move to Store Unavailable by hand**'],
      ['Daily — **hardest task**', 'Test Failed', 'There is no reason on the record, so I reproduce the failure myself, clear it, then do the BA upgrade **one merchant at a time**'],
      ['Ad hoc', 'Per-merchant lookups', 'Status and JS check, step grid for a pasted list of adIDs, Discussion timeline for “why is this one stuck” — answers inside minutes'],
      ['End of day', 'Snapshot, diff and case log', 'Compared against the morning roster — the authoritative “what actually improved today” number — plus one line per merchant worked, with a verdict, so nothing is re-investigated next week'],
      ['Weekly / on request', 'Storefront checks', 'E2E chat flow, screenshot capture and accessibility scan across merchant sites'],
    ],
  }),
  spacer(95),
  p('**Two things matter about this schedule.** The fleet sweep is long-running and unattended, which is the only reason one person can keep the queue flat. And the work is daily by necessity: the intake is continuous, so a day skipped is a backlog to dig out of.', { size: 18, color: C.muted }),
);

// ═══════════════════════════ 3. SOURCES ══════════════════════════════════
push(
  h2('3', 'What I work off — documentation and sources'),
  dataTable({
    widths: [2350, 5180, 2550],
    head: ['Source', 'What it gives me', 'Role'],
    firstBold: true,
    size: 17,
    rows: [
      ['MerchantPortal portal UI', 'Per-merchant state: Readiness tab, Onboarding tab, Discussion, retrigger actions', 'The system of record'],
      ['MerchantPortal export (28 columns)', 'A readiness snapshot of the whole cohort', 'Flags only — no diagnosis; see the companion note'],
      ['ICM tickets from Support', 'The day’s inbound merchant issues', 'Drives priority'],
      ['`OPERATING-RULES.md`  (my repo)', 'The rules the tooling enforces — ownership, scope, guardrails, reporting conventions', 'The operating contract'],
      ['`docs/RELEASE-NOTES.md`', 'Dated notes: why each rule exists, the case that forced it, verbatim portal errors', 'The institutional memory'],
      ['`README.md` · `tests/*.spec.ts`', 'Setup, commands and architecture; every rule pinned by a test so behaviour cannot drift silently', 'Onboarding + executable spec'],
    ],
  }),
  spacer(110),
  callout([
    p('**The gap worth flagging: there is no published documentation for MerchantPortal’s APIs or its data semantics.**', { after: 60, size: 19, color: C.ink }),
    p('Every behaviour the tooling relies on was found empirically — usually after it caused a wrong answer — and then written into my own release notes. Those notes are, today, the only written description of how the portal’s data actually behaves.', { after: 0, size: 18 }),
  ], { fill: C.warnBg, bar: C.warn }),
);

// ═══════════════════════════ 4. SETUP ════════════════════════════════════
push(
  h2('4', 'The setup — what the tooling is and how it works'),
  p('A **local Node server on my machine** with ten tabs, one per job. It is not a hosted service and not a one-click button: it is a small set of agents, each with its own skill, that I start in the morning and that keep working in the background while I do other things. Its capability grows daily — every new failure mode found becomes a rule, and every rule gets a test.'),
  h3('How a run flows'),
  pipelineFixed([
    { name: 'Attach', desc: 'Connect to a Chrome already signed in to MerchantPortal' },
    { name: 'Pull', desc: 'Page the brand list; re-check every filter itself' },
    { name: 'Check', desc: 'Per merchant: steps, readiness, Discussion, webhooks' },
    { name: 'Decide', desc: 'Blocking step, what is missing, who owns the failure' },
    { name: 'Guard', desc: 'What may be retriggered — and a reason for each refusal' },
    { name: 'Publish', desc: 'Workbook, live dashboard, snapshot for tomorrow' },
  ]),
  spacer(150),
  calloutPair(
    {
      bar: C.accent,
      children: [
        p('What it needs to run', { size: 19, bold: true, color: C.ink, after: 110 }),
        p('**A signed-in Chrome session.** The portal authorises its API through the browser session, so there is **no service account and no API token**. Every read is issued from inside a signed-in browser — which is why the tooling is local, why a full sweep takes tens of minutes, and why it cannot simply be moved to a server today.', { size: 17, after: 90 }),
        p('**My machine, Node and Excel.** Nothing else — no database, no hosting, no separate infrastructure.', { size: 17, after: 90 }),
        p('**Rate discipline.** The commerce platforms throttle write traffic, so retriggers are capped and logged rather than fired in bulk.', { size: 17, after: 0 }),
      ],
    },
    {
      bar: C.good,
      children: [
        p('What it deliberately does not do', { size: 19, bold: true, color: C.ink, after: 110 }),
        p('**No second source of truth.** Everything is read live from the portal’s own APIs; the tool stores only snapshots, a write ledger and the case log.', { size: 17, after: 90 }),
        p('**No unguarded writes.** A step is retriggered only when it is genuinely missing and has never been triggered before; every refusal is recorded by name.', { size: 17, after: 90 }),
        p('**No guessing.** If a signal cannot be read it is reported as unknown, never as “fine”. That one rule is why the output can be trusted for a decision.', { size: 17, after: 0 }),
      ],
    },
  ),
  h3('Skills and agents — the layer that drives the work'),
  p('Two different things carry the word *agent* here. **Hub agents** are the long-running background workers on the operations side — one per job, pulling, checking and publishing while I am on something else; those are the ten tabs in Appendix B. **Repo skills** are on the storefront and test side: **26 task definitions checked into the repo** (~2,000 lines) that drive my local AI coding assistant through a fixed procedure instead of an ad-hoc prompt. Seven of the 26 are written as full agents — a persona, a trigger, a workflow and an output contract — because they run a multi-step investigation and return a verdict rather than performing a single action.'),
  spacer(40),
  dataTable({
    widths: [2500, 900, 6680],
    head: ['Skill family', 'Skills', 'What they do'],
    firstBold: true,
    size: 17,
    rows: [
      ['Test management', '9', 'Run the suite or a filtered slice, scaffold a new test case, add a store to every suite, open the HTML / JSON / coverage report, start the Hub, Screenshot and Test Runner tabs'],
      ['Debugging & repair', '5', 'Diagnose failures from the run report, fix page objects and helpers, **heal broken locators**, classify flaky root causes, parse Playwright traces'],
      ['Site inspection', '5', 'Dump the accessibility tree, find the best locator for an element, validate every selector live, bulk presence scan, launch the recorder'],
      ['Quality & analysis', '5', 'Before/after visual diff, map 4xx/5xx to root causes, Core Web Vitals, WCAG 2.1 AA audit, **AI response quality** — relevance, language, card integrity'],
      ['Development', '2', 'Plan and implement a new framework feature; run or inspect anything in the tools directory'],
    ],
  }),
  spacer(110),
  p('The seven written as agents: **self-healing locators**, **flaky detection**, **AI response validation**, **accessibility audit**, **performance check**, **trace analysis** and **coverage analysis**. Checking all of this into the repo rather than keeping it in my head is what makes the work repeatable by someone else — the procedure is versioned alongside the code it operates on, and changes to it show up in review like any other change.', { size: 18, color: C.muted }),
);

// ═══════════════════════════ APPENDIX A — SCREENS ═══════════
push(
  h2(null, 'Appendix A — the Hub in use'),
  p('Four of the ten tabs, as they look on a working morning. Local server, one browser tab, no hosting.', { size: 17, color: C.muted, after: 170 }),
  ...figure('c-1-mcp.png', 0.5332, 1, '**MCP — the daily fleet dashboard.** The cohort pull, the BA-upgrade movement since yesterday, and the blocking-gate table that becomes the day’s worklist. The processing log underneath records every verdict, every disputed claim, and every merchant excluded and why.'),
  ...figure('c-2-merchantportal.png', 0.5355, 2, '**MerchantPortal — Ready for Merchant.** State timeline, time in Merchant Testing, and block history per merchant, on one row. These are the questions the portal’s own Discussion view can answer only one merchant at a time.'),
  ...figure('c-3-stepmatrix.png', 0.4962, 3, '**Step Matrix — one row per merchant, one column per step.** Never-attempted steps are rendered as **MISSING** rather than omitted, the view the portal itself does not offer. Merchant-side blocked merchants are held out of the grid and kept on their own sheet.'),
  ...figure('c-4-statusjs.png', 0.4179, 4, '**Status & JS Check — the fast lookup.** An adID, a domain or a Analytics project ID in; lifecycle status, JS signals, platform, safety and enrichment out. This is the ad-hoc answer that §2 budgets minutes for rather than a full sweep.'),
);

// ═══════════════════════════ APPENDIX ════════════════════════════════════
const TABS_L = [
  ['MCP', 'Fleet dashboard + daily workbook'],
  ['Merchant Fixer', 'Segment audit, guarded retriggers'],
  ['Step Matrix', 'Merchant IDs \u2192 step grid'],
  ['Status & JS', 'ID or domain \u2192 status + JS'],
  ['MerchantPortal', 'Discussion timeline, dwell, blocks'],
];
const TABS_R = [
  ['Test Runner', 'Playwright runs + diagnosis'],
  ['Screenshot', 'Bulk capture, API + fallback'],
  ['Accessibility', 'Reachability + widget presence'],
  ['Email Tools', 'Merchant email asset checks'],
  ['Team Map', 'Merchant \u2192 Analytics \u2192 owner'],
];
const AW = [1780, 3200, 120, 1780, 3200];
const hdr = (t) => cell([p(t, { size: 16, bold: true, caps: true, color: C.accentDk, after: 0, line: 230 })],
  { w: 0, span: 2, fill: 'EAF2FA', borders: { top: NONE, left: NONE, right: NONE, bottom: line(C.accent, 8) }, mt: 62, mb: 62 });

const appendixRows = [
  new TableRow({
    tableHeader: true,
    children: [
      cell([p('MerchantPortal operations', { size: 16, bold: true, caps: true, color: C.accentDk, after: 0, line: 230 })],
        { w: AW[0] + AW[1], span: 2, fill: 'EAF2FA', borders: { top: NONE, left: NONE, right: NONE, bottom: line(C.accent, 8) }, mt: 62, mb: 62 }),
      cell([p('', { after: 0 })], { w: AW[2], borders: noBorders, ml: 0, mr: 0 }),
      cell([p('Storefront & lookup', { size: 16, bold: true, caps: true, color: C.accentDk, after: 0, line: 230 })],
        { w: AW[3] + AW[4], span: 2, fill: 'EAF2FA', borders: { top: NONE, left: NONE, right: NONE, bottom: line(C.accent, 8) }, mt: 62, mb: 62 }),
    ],
  }),
  ...TABS_L.map((l, i) => {
    const r = TABS_R[i];
    const band = i % 2 === 1 ? C.band : undefined;
    const bb = { top: NONE, left: NONE, right: NONE, bottom: line(C.ruleLt, 4) };
    return new TableRow({
      cantSplit: true,
      children: [
        cell([p(l[0], { size: 17, bold: true, color: C.ink, after: 0, line: 246 })], { w: AW[0], fill: band, borders: bb }),
        cell([p(l[1], { size: 17, after: 0, line: 246 })], { w: AW[1], fill: band, borders: bb }),
        cell([p('', { after: 0 })], { w: AW[2], borders: noBorders, ml: 0, mr: 0 }),
        cell([p(r[0], { size: 17, bold: true, color: C.ink, after: 0, line: 246 })], { w: AW[3], fill: band, borders: bb }),
        cell([p(r[1], { size: 17, after: 0, line: 246 })], { w: AW[4], fill: band, borders: bb }),
      ],
    });
  }),
];

push(
  h2(null, 'Appendix B \u2014 the ten Hub tabs', { tight: true }),
  p('Named only. The five on the right are storefront-side and predate the operations work.', { size: 17, color: C.muted, after: 120 }),
  new Table({
    columnWidths: AW,
    width: { size: CW, type: WidthType.DXA },
    borders: noBorders,
    rows: appendixRows,
  }),
);

// ═══════════════════════════ DOCUMENT ════════════════════════════════════
const doc = new Document({
  creator: 'Young Min Kim',
  title: 'Merchant Issue Detection — Daily Operations and Supporting Tooling',
  description: 'High-level overview of the daily merchant-operations workflow and the tooling behind it.',
  styles: docDefaults,
  numbering,
  sections: [{
    properties: pageSetup,
    footers: {
      default: new Footer({
        children: [new Paragraph({
          children: [
            run('Shopping Agent — Daily Operations and Supporting Tooling   ·   Young Min Kim   ·   18 Sep 2026', { size: 15, color: C.muted }),
            new TextRun({ children: ['\t'], font: 'Segoe UI' }),
            new TextRun({ children: [PageNumber.CURRENT], font: 'Segoe UI', size: 15, color: C.muted, bold: true }),
            run(' / ', { size: 15, color: C.muted }),
            new TextRun({ children: [PageNumber.TOTAL_PAGES], font: 'Segoe UI', size: 15, color: C.muted }),
          ],
          tabStops: [{ type: D.TabStopType.RIGHT, position: CW }],
          border: { top: line(C.ruleLt, 4) },
          spacing: { before: 120 },
        })],
      }),
    },
    children,
  }],
});

Packer.toBuffer(doc).then(buf => {
  fs.writeFileSync('2026-09-18_Merchant-Issue-Detection-Daily-Operations-and-Tooling.docx', buf);
  console.log('written', buf.length, 'bytes');
});
