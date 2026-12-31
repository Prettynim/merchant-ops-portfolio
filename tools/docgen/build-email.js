const fs = require('fs');
const K = require('./kit');
const {
  D, C, CW, p, eyebrow, title, h2, h3, bullet, run,
  dataTable, metaTable, callout, spacer, cell,
  numbering, docDefaults, pageSetup, noBorders, line, NONE,
} = K;
const { Document, Packer, Paragraph, TextRun, Footer, PageNumber, Table, TableRow, WidthType } = D;

const children = [];
const push = (...x) => x.forEach(i => children.push(i));

// lead-in paragraph: bold lead phrase + body
function lead(label, text, o = {}) {
  return p('**' + label + '** ' + text, o);
}

// ── header block ─────────────────────────────────────────────────────────
push(
  eyebrow('Email  ·  Draft for sending'),
  new Paragraph({
    children: [run('Shopping Agent — daily operations and the tooling behind them', { size: 30, bold: true, color: C.ink })],
    spacing: { after: 130 },
    border: { bottom: line(C.accent, 16) },
  }),
  spacer(50),
  metaTable([
    ['To', 'Alex Kalomoiros'],
    ['From', 'Young Min Kim — SDET, Shopping Agent'],
    ['Subject', 'Shopping Agent — daily operations and the tooling behind them'],
    ['Attachments', '2026-09-18_Merchant-Issue-Detection-Daily-Operations-and-Tooling.docx  ·  2026-09-18_Merchant-Issue-Detection-MerchantPortal-Gaps-and-Asks.docx'],
  ]),
  spacer(200),
);

// ── body ─────────────────────────────────────────────────────────────────
push(
  p('Hi Alex,', { after: 130 }),
  p('Here is the high-level overview you asked for — the daily operation, what I work off, and the extra tooling. Two attachments: the overview you asked for, and a short companion note on where the portal stops short. This is the summary of both.', { after: 150 }),

  lead('Background.', 'When I joined, the expectation was E2E test automation across many merchants, and that is where the first tooling went — Playwright flows that open the chat, run the shopping journey and capture a screenshot. That part is now fully automated and runs on its own. Since then the role has shifted to MerchantPortal merchant operations: I take the daily ICM tickets from Support and work the onboarding issues behind them, and I am the **only person on the MerchantPortal MCP side**. Merchants keep arriving, so the queue has to be worked every day to keep the MCP number low. It is also not my only workload — parallel requests from Ankit and other engineers, such as clearing large backlogs, take a day of their own. One person, part of a day: that is what shaped the tooling.', { after: 150 }),

  lead('What I run daily.', 'Roughly **1,000+ merchant rows a day**, out of a ~990-merchant MCP cohort:', { after: 110 }),
  bullet('Start the local Hub — start-of-day roster snapshot, plus yesterday’s case log.'),
  bullet('Work the ICM queue from Support.'),
  bullet('Run the fleet sweep: pull the cohort, then batch-read each merchant’s onboarding steps, Discussion and webhook state. This runs unattended for tens of minutes while I am on other work.'),
  bullet('Export one workbook (~20 sheets) and work the lists in order: **missing steps** (the first and largest task — Client Config most often), **onboarding failures** (merchant-side or ours), **merchant-side routing** (I move those to Blocked on Merchant by hand), **webhook unknown** (verify the store, move to Store Unavailable by hand), and **Test Failed** (reproduce it myself, then upgrade to BA one merchant at a time — the hardest task).'),
  bullet('End of day: snapshot and diff against the morning roster — the real “what improved today” number — and a case-log line per merchant worked.', { after: 170 }),

  lead('What I work off.', 'The portal UI and its 28-column export, the ICM queue, and my own repo documentation: a rules file the tooling enforces, dated release notes explaining why each rule exists, and tests that pin every rule so behaviour cannot drift. Worth flagging: **there is no published documentation for MerchantPortal’s APIs or data semantics** — every behaviour the tooling relies on was found empirically, usually after it produced a wrong answer, and those notes are currently the only written description of how the portal’s data actually behaves.', { after: 150 }),

  lead('The setup.', 'A local Node server on my machine with ten tabs, one per job — not a hosted service and not a one-click button, but a small set of agents that keep working in the background while I do other things, and that grows every day as new failure modes are found. It needs a Chrome session already signed in to MerchantPortal, because the portal authorises its API through the browser session — **there is no service account or API token**, which is why it is local and why a full sweep takes tens of minutes. There is no second database: everything is read live from the portal’s own APIs, and the only stored state is snapshots, a write ledger and the case log. Writes are guarded — a step is retriggered only when it is genuinely missing and has never been triggered, and every refusal is recorded. On the storefront and test side there are also **26 task definitions checked into the repo** — nine for running tests, five for debugging and repair, five each for site inspection and quality analysis — seven of them written as full agents, so the procedures are versioned with the code rather than living in my head.', { after: 150 }),

  lead('Why the extra tooling exists.', 'The export is a readiness snapshot — green or not green — and that is where every day starts, but it is not a diagnosis.', { after: 100 }),
  callout([
    p('A real row from today: **Shipped**, **Safe**, Client Config and Brand Voice **TRUE**, Enrichment **Completed** — yet ProductCount **0**, IsJSEnabled **FALSE**, TestsPassed **FALSE**, and both MissingOnboardingSteps and ErroredOnboardingSteps **blank**.', { size: 18, after: 70 }),
    p('I cannot tell from that row whether nothing is missing or nothing was computed, and there is no step, no error, no owner and no next action.', { size: 18, after: 0, color: C.muted }),
  ], { fill: C.warnBg, bar: C.warn }),
  spacer(150),
  p('The six gaps that cost the most time: missing steps are not shown (only attempted ones are), Test Failed carries no reason and no owner, merchant-side blockers are not routed automatically, webhook “unknown” is really an unreachable store, the export has no root cause or ownership at all, and — the one I keep hitting hardest — **the list cannot be filtered on more than one condition at a time**. I cannot ask for “Shipped and JS disabled and safety Not Run”, so every question of that shape becomes an export, a pivot in Excel and a trip back.', { after: 150 }),
  p('The companion note has that in detail — the six gaps, a short UX review of the portal (findability, whether a blank means “no” or “not computed”, and what a row would need to carry to be actionable), and the asks below with the reasoning. Appendix A of the overview has four screenshots of the Hub in use.', { after: 170 }),

  lead('What would help most,', 'in priority order:', { after: 110 }),
  dataTable({
    widths: [620, 9460],
    head: null,
    size: 18,
    rows: [
      [[p('1', { size: 22, bold: true, color: C.accent, after: 0, line: 240 })], 'A **failure reason and area on every Test Failed**, routed to an owner.'],
      [[p('2', { size: 22, bold: true, color: C.accent, after: 0, line: 240 })], 'The **complete expected step set**, with never-attempted steps marked *Missing* — Client Config included.'],
      [[p('3', { size: 22, bold: true, color: C.accent, after: 0, line: 240 })], '**Automatic state routing**: Product Ingestion merchant-side error → Blocked on Merchant; confirmed unreachable store → Store Unavailable.'],
      [[p('4', { size: 22, bold: true, color: C.accent, after: 0, line: 240 })], '**Multi-condition filtering and saved views** on the merchant list — AND-able, sortable, shareable by link, exportable from the filtered set.'],
      [[p('5', { size: 22, bold: true, color: C.accent, after: 0, line: 240 })], '**Diagnosis columns on the export** — blocking step, error code, owner.'],
      [[p('6', { size: 22, bold: true, color: C.accent, after: 0, line: 240 })], 'A **trigger history API** — every retrigger with timestamp, actor, and whether it was accepted or discarded.'],
    ],
  }),
  spacer(170),
  p('Items 1–4 would remove most of the manual work I do daily, and each one retires a piece of the tooling. Happy to walk through the document or demo the Hub end to end if that is more useful.', { after: 180 }),
  p('Thanks,', { after: 40 }),
  p('**Young Min Kim**', { after: 20 }),
  p('SDET — Shopping Agent', { color: C.muted, size: 18, after: 0 }),
);

const doc = new Document({
  creator: 'Young Min Kim',
  title: 'Merchant Issue Detection — daily operations and the tooling behind them (email)',
  description: 'Email body summarising the daily merchant-operations workflow and the tooling behind it.',
  styles: docDefaults,
  numbering,
  sections: [{
    properties: pageSetup,
    footers: {
      default: new Footer({
        children: [new Paragraph({
          children: [
            run('Email draft — Shopping Agent daily operations   ·   Young Min Kim   ·   18 Sep 2026', { size: 15, color: C.muted }),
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
  fs.writeFileSync('2026-09-18_Merchant-Issue-Detection-Overview-Email.docx', buf);
  console.log('written', buf.length, 'bytes');
});
