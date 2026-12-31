// Shared design kit — -professional Word styling
const D = require('docx');
const {
  Paragraph, TextRun, Table, TableRow, TableCell, WidthType, BorderStyle,
  ShadingType, AlignmentType, HeadingLevel, VerticalAlign,
} = D;

// ── palette ──────────────────────────────────────────────────────────────
const C = {
  ink:      '1B1B1F',
  body:     '2B2B30',
  muted:    '61656B',
  accent:   '0F6CBD',
  accentDk: '0A4372',
  rule:     'D7DCE2',
  ruleLt:   'E8ECF1',
  panel:    'F2F7FC',
  panelAlt: 'F7F8FA',
  band:     'FAFBFC',
  warn:     'B45309',
  warnBg:   'FFF8EC',
  good:     '107C41',
};

const FONT = 'Segoe UI';
const CW = 10080; // content width in DXA (Letter, 0.75" margins)

const NONE = { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' };
const noBorders = { top: NONE, bottom: NONE, left: NONE, right: NONE,
                    insideHorizontal: NONE, insideVertical: NONE };

function line(color = C.rule, size = 6) {
  return { style: BorderStyle.SINGLE, size, color };
}

// ── text primitives ──────────────────────────────────────────────────────
function run(text, o = {}) {
  return new TextRun({
    text,
    font: o.font || FONT,
    size: o.size || 19,           // half-points → 9.5pt default
    bold: !!o.bold,
    italics: !!o.italic,
    color: o.color || C.body,
    allCaps: !!o.caps,
    characterSpacing: o.spacing,
  });
}

// markdown-ish inline: **bold**, `code`
function rich(text, base = {}) {
  const out = [];
  const re = /(\*\*[^*]+\*\*|\*[^*`]+\*|`[^`]+`)/g;
  let last = 0, m;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) out.push(run(text.slice(last, m.index), base));
    const tok = m[0];
    if (tok.startsWith('**')) out.push(run(tok.slice(2, -2), { ...base, bold: true, color: base.color || C.ink }));
    else if (tok.startsWith('*')) out.push(run(tok.slice(1, -1), { ...base, italic: true }));
    else out.push(run(tok.slice(1, -1), { ...base, font: 'Consolas', size: (base.size || 19) - 2, color: base.codeColor || C.accentDk }));
    last = m.index + tok.length;
  }
  if (last < text.length) out.push(run(text.slice(last), base));
  return out;
}

function p(text, o = {}) {
  return new Paragraph({
    children: typeof text === 'string' ? rich(text, o) : text,
    spacing: { before: o.before ?? 0, after: o.after ?? 110, line: o.line ?? 252 },
    alignment: o.align,
    indent: o.indent,
    border: o.border,
    shading: o.shading,
    keepNext: o.keepNext,
    keepLines: o.keepLines,
  });
}

// ── headings ─────────────────────────────────────────────────────────────
function eyebrow(text) {
  return new Paragraph({
    children: [run(text, { size: 15, bold: true, caps: true, color: C.accent, spacing: 60 })],
    spacing: { after: 70 },
  });
}

function title(text, sub) {
  const out = [
    new Paragraph({
      children: [run(text, { size: 40, bold: true, color: C.ink })],
      spacing: { after: 60 },
    }),
  ];
  if (sub) {
    out.push(new Paragraph({
      children: rich(sub, { size: 21, color: C.muted }),
      spacing: { after: 130 },
      border: { bottom: line(C.accent, 16) },
    }));
  }
  return out;
}

function h2(num, text, o = {}) {
  return new Paragraph({
    heading: HeadingLevel.HEADING_2,
    children: [
      ...(num ? [run(num + '  ', { size: 24, bold: true, color: C.accent })] : []),
      run(text, { size: 24, bold: true, color: C.ink }),
    ],
    spacing: { before: o.tight ? 190 : 290, after: o.tight ? 90 : 115 },
    border: { bottom: line(C.rule, 6) },
    keepNext: true,
  });
}

function h3(text) {
  return new Paragraph({
    heading: HeadingLevel.HEADING_3,
    children: [run(text, { size: 20, bold: true, color: C.accentDk })],
    spacing: { before: 170, after: 80 },
    keepNext: true,
  });
}

// ── bullets (manual glyph-free: use numbering config instead) ────────────
function bullet(text, o = {}) {
  return new Paragraph({
    children: rich(text, o),
    numbering: { reference: 'dot', level: 0 },
    spacing: { after: o.after ?? 90, line: 264 },
  });
}

// ── tables ───────────────────────────────────────────────────────────────
function cell(children, o = {}) {
  return new TableCell({
    children,
    width: { size: o.w, type: WidthType.DXA },
    columnSpan: o.span,
    verticalAlign: VerticalAlign.TOP,
    shading: o.fill ? { type: ShadingType.CLEAR, fill: o.fill, color: 'auto' } : undefined,
    margins: { top: o.mt ?? 66, bottom: o.mb ?? 66, left: o.ml ?? 115, right: o.mr ?? 115 },
    borders: o.borders,
  });
}

/**
 * dataTable({ widths, head, rows, opts })
 * head: array of strings; rows: array of arrays of (string | Paragraph[])
 */
function dataTable({ widths, head, rows, size = 18, headFill = 'EAF2FA', firstBold = false }) {
  const trs = [];
  if (head) {
    trs.push(new TableRow({
      tableHeader: true,
      children: head.map((h, i) => cell(
        [p(h, { size: size - 1, bold: true, color: C.accentDk, caps: true, after: 0, line: 230 })],
        { w: widths[i], fill: headFill,
          borders: { top: NONE, left: NONE, right: NONE, bottom: line(C.accent, 8) },
          mt: 62, mb: 62 },
      )),
    }));
  }
  rows.forEach((r, ri) => {
    trs.push(new TableRow({
      cantSplit: true,
      children: r.map((c, i) => cell(
        Array.isArray(c) ? c
          : [p(c, { size, after: 0, line: 246, bold: firstBold && i === 0, color: firstBold && i === 0 ? C.ink : C.body })],
        { w: widths[i],
          fill: ri % 2 === 1 ? C.band : undefined,
          borders: { top: NONE, left: NONE, right: NONE, bottom: line(C.ruleLt, 4) } },
      )),
    }));
  });
  return new Table({
    columnWidths: widths,
    width: { size: widths.reduce((a, b) => a + b, 0), type: WidthType.DXA },
    borders: noBorders,
    rows: trs,
  });
}

/** Key/value meta strip — two columns, no header */
function metaTable(pairs) {
  const widths = [1900, CW - 1900];
  return new Table({
    columnWidths: widths,
    width: { size: CW, type: WidthType.DXA },
    borders: noBorders,
    rows: pairs.map(([k, v]) => new TableRow({
      cantSplit: true,
      children: [
        cell([p(k, { size: 17, bold: true, caps: true, color: C.muted, after: 0, line: 240 })],
          { w: widths[0], borders: { top: NONE, bottom: line(C.ruleLt, 4), left: NONE, right: NONE }, mt: 70, mb: 70, ml: 0 }),
        cell([p(v, { size: 18, after: 0, line: 240 })],
          { w: widths[1], borders: { top: NONE, bottom: line(C.ruleLt, 4), left: NONE, right: NONE }, mt: 70, mb: 70 }),
      ],
    })),
  });
}

/** Stat tiles — one row of n tiles */
function statTiles(tiles) {
  const gap = 90;
  const w = Math.floor((CW - gap * (tiles.length - 1)) / tiles.length);
  const children = [];
  tiles.forEach((t, i) => {
    children.push(cell([
      p(t.value, { size: 30, bold: true, color: C.accentDk, after: 10, line: 300 }),
      p(t.label, { size: 15, caps: true, bold: true, color: C.muted, after: 0, line: 220 }),
      ...(t.note ? [p(t.note, { size: 15, color: C.muted, after: 0, line: 220 })] : []),
    ], { w, fill: C.panel, borders: { top: line(C.accent, 12), bottom: NONE, left: NONE, right: NONE },
         mt: 95, mb: 95, ml: 130, mr: 100 }));
    if (i < tiles.length - 1) {
      children.push(cell([p('', { after: 0 })], { w: gap, borders: noBorders, ml: 0, mr: 0 }));
    }
  });
  return new Table({
    columnWidths: children.map(c => c.options ? 0 : 0).length ? undefined : undefined,
    width: { size: CW, type: WidthType.DXA },
    borders: noBorders,
    columnWidths: tiles.flatMap((_, i) => i < tiles.length - 1 ? [w, gap] : [w]),
    rows: [new TableRow({ children })],
  });
}

/** Callout — single cell, accent left bar */
function callout(children, o = {}) {
  return new Table({
    columnWidths: [CW],
    width: { size: CW, type: WidthType.DXA },
    borders: noBorders,
    rows: [new TableRow({
      children: [cell(children, {
        w: CW,
        fill: o.fill || C.panel,
        borders: {
          top: NONE, bottom: NONE, right: NONE,
          left: { style: BorderStyle.SINGLE, size: 24, color: o.bar || C.accent },
        },
        mt: 120, mb: 120, ml: 170, mr: 160,
      })],
    })],
  });
}

/** Two callouts side by side */
function calloutPair(a, b) {
  const gap = 140;
  const w = Math.floor((CW - gap) / 2);
  const mk = (o) => cell(o.children, {
    w, fill: o.fill || C.panelAlt,
    borders: { top: line(o.bar || C.accent, 12), bottom: NONE, left: NONE, right: NONE },
    mt: 120, mb: 120, ml: 150, mr: 140,
  });
  return new Table({
    columnWidths: [w, gap, w],
    width: { size: CW, type: WidthType.DXA },
    borders: noBorders,
    rows: [new TableRow({
      children: [mk(a), cell([p('', { after: 0 })], { w: gap, borders: noBorders, ml: 0, mr: 0 }), mk(b)],
    })],
  });
}

function spacer(h = 140) {
  return new Paragraph({ children: [run('')], spacing: { after: h, line: 20 } });
}

const numbering = {
  config: [
    {
      reference: 'dot',
      levels: [{
        level: 0,
        format: D.LevelFormat.BULLET,
        text: '•',
        alignment: AlignmentType.LEFT,
        style: {
          paragraph: { indent: { left: 290, hanging: 200 } },
          run: { color: C.accent, font: FONT, size: 19 },
        },
      }],
    },
  ],
};

const docDefaults = {
  default: {
    document: { run: { font: FONT, size: 19, color: C.body },
                paragraph: { spacing: { line: 252, after: 110 } } },
    heading1: { run: { font: FONT, color: C.ink } },
    heading2: { run: { font: FONT, color: C.ink } },
    heading3: { run: { font: FONT, color: C.accentDk } },
  },
};

const pageSetup = {
  page: {
    size: { width: 12240, height: 15840 },
    margin: { top: 1040, right: 1080, bottom: 860, left: 1080, footer: 480 },
  },
};

module.exports = {
  D, C, FONT, CW, NONE, noBorders, line,
  run, rich, p, eyebrow, title, h2, h3, bullet,
  cell, dataTable, metaTable, statTiles, callout, calloutPair, spacer,
  numbering, docDefaults, pageSetup,
};
