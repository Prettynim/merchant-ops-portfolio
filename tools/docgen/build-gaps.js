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

// ═══════════════════════════ COVER BLOCK ═════════════════════════
push(
  eyebrow('Merchant Issue Detection  ·  Merchant Operations'),
  ...title(
    'MerchantPortal — Gaps, UX Review and Asks',
    'Where the portal stops short of the daily job, why the extra tooling exists, and what would retire it.',
  ),
  spacer(60),
  metaTable([
    ['Author', 'Young Min Kim — SDET, Shopping Agent'],
    ['Date', '18 September 2026'],
    ['Prepared for', 'Alex Kalomoiros'],
    ['Companion', '2026-09-18_Merchant-Issue-Detection-Daily-Operations-and-Tooling.docx — the daily operation and the tooling behind it'],
    ['Scope', 'The portal as an instrument for daily work — not a review of the platform or its roadmap'],
  ]),
  spacer(140),
);

// ═══════════════════════════ 5. WHY ══════════════════════════════════════
push(
  h2('1', 'Why the extra tooling exists'),
  p('The MerchantPortal export is 28 columns per merchant — `Status`, `SafetyCheckStatus`, `IsClientConfigEnabled`, `MissingOnboardingSteps`, `ErroredOnboardingSteps` and so on. It is a **readiness snapshot**: green or not green. Useful, and it is where every day starts. It is not a diagnosis.'),
  spacer(40),
  callout([
    p('A real row from today — `sample-store.example`', { size: 16, bold: true, caps: true, color: C.warn, after: 90 }),
    p('Status **Shipped** · SafetyCheckStatus **Safe** · Client Config and Brand Voice both **TRUE** · Enrichment **Completed** — and yet ProductCount **0**, IsJSEnabled **FALSE**, TestsPassed **FALSE**, with **both MissingOnboardingSteps and ErroredOnboardingSteps blank**.', { size: 18, after: 80 }),
    p('The row cannot tell me whether nothing is missing or nothing was computed, and it carries no step, no error, no owner and no next action. That is the shape of 1,000+ rows a day.', { size: 18, after: 0, color: C.muted }),
  ], { fill: C.warnBg, bar: C.warn }),
  h3('The six gaps, and what the tooling does about each'),
  dataTable({
    widths: [2750, 3330, 4000],
    head: ['Gap in MerchantPortal', 'What I do manually today', 'What the tooling does'],
    firstBold: true,
    size: 17,
    rows: [
      ['1 · Missing steps', 'The Onboarding tab lists only steps that were *attempted*; one that never ran has no row at all. **Client Config is frequently absent**, and triggering it is often what unlocks Upgrade to BA — I read the list and notice what isn’t there', 'Holds the full expected step set, derives what is missing, and retriggers it under a guardrail'],
      ['2 · Test Failed with no reason', 'No area, no error text, no owner assigned. I reproduce by hand, guess the area, and upgrade to BA one at a time', 'Buckets the outcome from the Discussion and cross-checks it, so the likely area is named. Portal reasons are **sticky across retries**, so a failure is only reported when two sources agree'],
      ['3 · Merchant-side blockers are not routed', 'A Product Ingestion error is usually the merchant’s to fix, but the merchant stays where it is — **I move it by hand**', 'Classifies every ingestion error as merchant-side or ours and publishes the merchant worklist'],
      ['4 · Webhook unknown', 'In practice an unreachable store, reported only as unknown. I check the storefront and **move it by hand**', 'Probes the storefront and reports reachable / gated / unreachable'],
      ['5 · No root cause or ownership', '28 columns of state, zero of diagnosis — I review 1,000+ rows one by one', 'Turns the flag row into blocking step + bounded error + owner + next action, fleet-wide in one run'],
      ['6 · No multi-condition filtering', 'The list filters one field at a time. “Shipped **and** JS disabled **and** safety Not Run” cannot be asked at all — I export 28 columns and filter in Excel instead', 'Every tab takes a pasted list or a live pull and filters in place; the workbook ships one sheet per question I actually ask'],
    ],
  }),
);

// ═══════════════════════════ 6. UX REVIEW ════════════════════════════════
push(
  h2('2', 'A UX review of MerchantPortal'),
  p('Written from the operator’s seat, but framed the way a design review would frame it. MerchantPortal is a good **record of state** and a poor **instrument for work**: it can tell me what a merchant is, but not let me ask a question, not tell me whether a blank means “no” or “not computed”, and not tell me what to do next. Three themes, in the order they cost time.'),
  h3('Theme 1 — Findability: the list cannot be asked a question'),
  dataTable({
    widths: [2750, 3330, 4000],
    head: ['Finding', 'What it costs', 'What would fix it'],
    firstBold: true,
    size: 17,
    rows: [
      ['No compound filtering', 'The list filters one field at a time, so “Shipped **and** JS disabled **and** safety Not Run” is not expressible. Every real question becomes an export, a pivot in Excel, and a trip back — **the single largest tax on the day**', 'A faceted filter bar with AND-able chips across Status, platform, JS, safety, enrichment and step state, with a live result count'],
      ['No saved or shareable views', 'The same five worklists are rebuilt by hand every morning, and a worklist cannot be handed to anyone else', 'Saved views addressable by URL, so a filtered set can be pasted into an ICM ticket or a mail'],
      ['No bulk selection', 'State moves are one merchant at a time — roughly 400 merchant-side blocked in today’s cohort alone', 'Multi-select with a bulk state change and one audit line written per row'],
      ['Nothing sortable that matters', 'I cannot order by time-in-state or by blocking step, so the worst-stuck merchants surface only by accident', 'Sortable columns, plus a time-in-state column on the row itself'],
    ],
  }),
  h3('Theme 2 — Truthfulness: the screen does not separate “no” from “not computed”'),
  dataTable({
    widths: [2750, 3330, 4000],
    head: ['Finding', 'What it costs', 'What would fix it'],
    firstBold: true,
    size: 17,
    rows: [
      ['Absence is used to mean two things', 'The Onboarding tab lists only *attempted* steps, so a step that never ran is invisible. I read the screen for what is **not** there — the least reliable thing a UI can ask of anyone', 'Render the full expected step set and give never-attempted steps an explicit **Missing** state'],
      ['Blank cells are ambiguous', 'Blank `MissingOnboardingSteps` may mean nothing is missing, or that nothing was computed. A green row cannot be trusted on its own', 'Two distinct empty states — **None** and **Not computed** — rendered differently'],
      ['A hidden third state', '`safetyCheckStatus: null` means **Not Run**, but reads on screen as “fine”', 'Not Run as its own badge, never as an empty cell'],
      ['Reasons outlive the attempt that caused them', 'Per-step failure text is sticky across retries, so the portal shows errors that are already fixed. This is why my tooling only reports a failure when two sources agree', 'Stamp every reason with the attempt it came from and collapse superseded attempts behind a history control'],
    ],
  }),
  h3('Theme 3 — Actionability: state arrives without a next step'),
  dataTable({
    widths: [2750, 3330, 4000],
    head: ['Finding', 'What it costs', 'What would fix it'],
    firstBold: true,
    size: 17,
    rows: [
      ['Test Failed is a dead end', 'No reason, no area, no owner — so the hardest task of the day starts with reproducing the failure by hand', 'A failure panel on the row: reason, area, owner, and the last attempt that produced it'],
      ['No owner on the row', 'Merchant-side or ours is a judgement I make by hand, roughly a thousand times a day', 'An owner badge derived from the error class, with the merchant-side set routed to Blocked on Merchant automatically'],
      ['Retriggers disappear', 'A retrigger that the pipeline discarded looks exactly like one it accepted', 'An attempts timeline per step — timestamp, actor, accepted or discarded'],
      ['No sense of movement', 'The portal cannot say what changed since yesterday, which is why I keep my own start-of-day and end-of-day snapshots', 'A **changed since** view over the cohort, with the delta as the default landing state'],
    ],
  }),
  spacer(110),
  callout([
    p('What one screen would fix', { size: 19, bold: true, color: C.ink, after: 90 }),
    p('A merchant row that answers four questions without a click — **what state**, **what is blocking it**, **who owns it**, **what happens next** — under a filter bar that can express more than one condition at a time, with multi-select and a bulk state move above it. That single screen would retire most of the tooling and most of the manual routing described in the companion note.', { size: 18, after: 0 }),
  ]),
);

// ═══════════════════════════ 7. ASKS ═════════════════════════════════════
push(
  h2('3', 'What would help most from MerchantPortal'),
  p('In priority order. **Items 1–4 remove most of my daily manual work, and each one retires a piece of the tooling.**', { after: 50 }),
  spacer(40),
  dataTable({
    widths: [620, 9460],
    head: null,
    size: 18,
    rows: [
      [[p('1', { size: 22, bold: true, color: C.accent, after: 0, line: 240 })], 'A **failure reason and area on every Test Failed**, routed to an owner'],
      [[p('2', { size: 22, bold: true, color: C.accent, after: 0, line: 240 })], 'The **complete expected step set**, with never-attempted steps marked *Missing* rather than omitted — Client Config included'],
      [[p('3', { size: 22, bold: true, color: C.accent, after: 0, line: 240 })], '**Automatic state routing**: Product Ingestion merchant-side error → Blocked on Merchant; confirmed unreachable store → Store Unavailable'],
      [[p('4', { size: 22, bold: true, color: C.accent, after: 0, line: 240 })], '**Multi-condition filtering and saved views** on the merchant list — Status × platform × JS × safety × enrichment × step state, AND-able, sortable, shareable by link, and exportable from the filtered set'],
      [[p('5', { size: 22, bold: true, color: C.accent, after: 0, line: 240 })], '**Diagnosis columns on the export** — blocking step, error code, owner — and non-blank semantics for `MissingOnboardingSteps` / `ErroredOnboardingSteps`. Two documentation fixes belong here too, each of which cost a live bug: `isEligible` is a string (Eligible / InProgress / NotEligible), not a boolean, and `safetyCheckStatus: null` means Not Run'],
      [[p('6', { size: 22, bold: true, color: C.accent, after: 0, line: 240 })], 'A **trigger history API** — every retrigger with timestamp, actor, and whether the pipeline accepted or discarded it'],
    ],
  }),
);

// ═══════════════════════════ DOCUMENT ════════════════════════════════════
const doc = new Document({
  creator: 'Young Min Kim',
  title: 'Merchant Issue Detection — MerchantPortal Gaps, UX Review and Asks',
  description: 'Where MerchantPortal stops short of the daily merchant-operations job, a UX review, and the prioritised asks.',
  styles: docDefaults,
  numbering,
  sections: [{
    properties: pageSetup,
    footers: {
      default: new Footer({
        children: [new Paragraph({
          children: [
            run('Shopping Agent — MerchantPortal Gaps, UX Review and Asks   ·   Young Min Kim   ·   18 Sep 2026', { size: 15, color: C.muted }),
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
  fs.writeFileSync('2026-09-18_Merchant-Issue-Detection-MerchantPortal-Gaps-and-Asks.docx', buf);
  console.log('written', buf.length, 'bytes');
});
