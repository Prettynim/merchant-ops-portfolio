/**
 * tools/md-to-docx.js
 *
 * Markdown -> Word (.docx) via the Word desktop app (COM automation).
 *
 *   node tools/md-to-docx.js <input.md> [output.docx]
 *
 * Why COM and not a docx library: Word itself does the layout, so headings, tables and
 * lists land on the real built-in styles and the file opens identically for everyone on
 * the team. Requires Word installed (Windows only).
 *
 * Supported Markdown subset (the one our docs use): #/##/### headings, paragraphs,
 * `- ` bullets, `> ` blockquotes, pipe tables, thematic breaks, and inline
 * **bold** / *italic* / `code`.
 *
 * Pipeline: Markdown → a small HTML file (mdToHtml, with inline CSS for Word to map onto its
 * styles) in the OS temp dir → PowerShell opens it in a hidden Word instance → SaveAs .docx.
 * Standalone CLI: nothing in the hub calls it. Used for reports named YYYY-MM-DD_Title.docx
 * (OPERATING-RULES.md File Conventions). Anything outside the subset is rendered as a plain
 * paragraph (e.g. numbered lists, nested bullets, fenced code blocks are NOT handled).
 */

const fs = require("fs");
const path = require("path");
const os = require("os");
const { execFileSync } = require("child_process");

/** HTML-escape &, <, > so Markdown text cannot inject markup into the temp HTML. */
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * Convert inline Markdown in an already-plain string to HTML: `code`, then **bold**, then
 * *italic*. Order matters — bold must be replaced before italic so `**x**` is not read as
 * two single-star italics. Escaping runs first, so the produced tags are the only markup.
 * Limitation: code spans are not protected — `*` inside backticks can still be italicised.
 */
function inline(s) {
  let out = esc(s);
  out = out.replace(/`([^`]+)`/g, '<span class="code">$1</span>');
  out = out.replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>");
  out = out.replace(/(^|[^*])\*([^*]+)\*/g, "$1<i>$2</i>");
  return out;
}

// Pipe-table helpers. A table is a `| a | b |` row FOLLOWED by a separator row like
// `|---|:--:|`; a lone pipe row without the separator is treated as a paragraph.
const isTableRow = (l) => /^\|.*\|\s*$/.test(l);
const isTableSep = (l) => /^\|[\s:|-]+\|\s*$/.test(l);
const cells = (l) => l.replace(/^\||\|\s*$/g, "").split("|").map((c) => c.trim());

/**
 * Line-oriented Markdown → HTML converter for the supported subset.
 * One pass over the lines; each branch consumes one block (table, heading, rule, quote,
 * bullet, paragraph) and `continue`s. Bullets keep a `<ul>` open across consecutive items;
 * any other block closes it first.
 * @returns a complete HTML document string with the Word-facing stylesheet embedded.
 */
function mdToHtml(md) {
  const lines = md.split(/\r?\n/);
  const out = [];
  let i = 0;
  let inList = false;

  const closeList = () => {
    if (inList) { out.push("</ul>"); inList = false; }
  };

  while (i < lines.length) {
    const line = lines[i];

    // Blank line ends a list.
    if (!line.trim()) { closeList(); i++; continue; }

    // Pipe table: header row + separator, then every following pipe row is a body row.
    // A header whose cells are all empty is dropped (a "headless" table).
    if (isTableRow(line) && isTableSep(lines[i + 1] || "")) {
      closeList();
      const head = cells(line);
      i += 2;
      const body = [];
      while (i < lines.length && isTableRow(lines[i])) { body.push(cells(lines[i])); i++; }
      const headless = head.every((h) => !h);
      out.push("<table>");
      if (!headless) {
        out.push("<tr>" + head.map((h) => `<th>${inline(h)}</th>`).join("") + "</tr>");
      }
      for (const r of body) {
        out.push("<tr>" + r.map((c) => `<td>${inline(c)}</td>`).join("") + "</tr>");
      }
      out.push("</table>");
      continue;
    }

    // Heading: 1–4 leading `#`s → <h1>..<h4>.
    const h = /^(#{1,4})\s+(.*)$/.exec(line);
    if (h) {
      closeList();
      const lvl = h[1].length;
      out.push(`<h${lvl}>${inline(h[2])}</h${lvl}>`);
      i++;
      continue;
    }

    // Thematic break (`---`).
    if (/^---+\s*$/.test(line)) { closeList(); out.push("<hr/>"); i++; continue; }

    // Blockquote: consecutive `>` lines are joined into one styled paragraph.
    if (/^>\s?/.test(line)) {
      closeList();
      const buf = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) { buf.push(lines[i].replace(/^>\s?/, "")); i++; }
      out.push(`<p class="quote">${inline(buf.join(" "))}</p>`);
      continue;
    }

    // Bullet: `- ` or `* `; following lines indented 2+ spaces are continuation text
    // of the same item (not nested bullets).
    if (/^[-*]\s+/.test(line)) {
      if (!inList) { out.push("<ul>"); inList = true; }
      const buf = [line.replace(/^[-*]\s+/, "")];
      i++;
      while (i < lines.length && /^\s{2,}\S/.test(lines[i])) { buf.push(lines[i].trim()); i++; }
      out.push(`<li>${inline(buf.join(" "))}</li>`);
      continue;
    }

    // Paragraph: gather lines until a blank line or a line that starts another block.
    closeList();
    const buf = [line];
    i++;
    while (i < lines.length && lines[i].trim() && !/^(#{1,4}\s|[-*]\s|>|\||---)/.test(lines[i])) {
      buf.push(lines[i]); i++;
    }
    out.push(`<p>${inline(buf.join(" "))}</p>`);
  }
  closeList();

  // Wrap in a full document. The CSS colours/sizes are what Word maps onto the .docx.
  return `<html><head><meta charset="utf-8"/><style>
body { font-family: "Segoe UI", Calibri, sans-serif; font-size: 10.5pt; color: #1a1a1a; }
h1 { font-size: 22pt; color: #14304f; margin-bottom: 4pt; }
h2 { font-size: 15pt; color: #14304f; margin-top: 18pt; }
h3 { font-size: 12pt; color: #2b5580; margin-top: 14pt; }
h4 { font-size: 11pt; color: #2b5580; }
p { margin: 6pt 0; line-height: 1.35; }
p.quote { border-left: 3pt solid #2b5580; padding-left: 9pt; color: #333; background: #f4f7fa; }
ul { margin: 6pt 0 6pt 18pt; }
li { margin: 3pt 0; line-height: 1.35; }
table { border-collapse: collapse; width: 100%; margin: 8pt 0; }
th { background: #14304f; color: #fff; text-align: left; font-size: 9.5pt;
     border: 0.5pt solid #9bb0c4; padding: 4pt 6pt; }
td { border: 0.5pt solid #9bb0c4; padding: 4pt 6pt; font-size: 9.5pt; vertical-align: top; }
tr:nth-child(even) td { background: #f4f7fa; }
span.code { font-family: Consolas, monospace; font-size: 9pt; color: #9a3412; }
hr { border: 0; border-top: 0.5pt solid #c8d3de; }
</style></head><body>${out.join("\n")}</body></html>`;
}

// ── CLI ───────────────────────────────────────────────────────────────────────
// Output defaults to the input path with .md → .docx. Caution: if the input does not end in
// .md and no output is given, the output path equals the input path and Word would overwrite it.
const input = process.argv[2];
if (!input) { console.error("usage: node tools/md-to-docx.js <input.md> [output.docx]"); process.exit(1); }

const src = path.resolve(input);
const outDocx = path.resolve(process.argv[3] || src.replace(/\.md$/i, ".docx"));
const tmpHtml = path.join(os.tmpdir(), `md2docx-${Date.now()}.html`);

fs.writeFileSync(tmpHtml, mdToHtml(fs.readFileSync(src, "utf8")), "utf8");

// PowerShell script driving Word over COM: open the HTML read-only (args: path,
// ConfirmConversions=false, ReadOnly=true), set 54pt (0.75in) margins, SaveAs format 16 =
// wdFormatDocumentDefault (.docx), always Quit Word in `finally` so no hidden WINWORD.EXE is
// left behind. Single quotes in paths are doubled for PowerShell's single-quoted strings.
const ps = `
$ErrorActionPreference = 'Stop'
$word = New-Object -ComObject Word.Application
$word.Visible = $false
try {
  $doc = $word.Documents.Open('${tmpHtml.replace(/'/g, "''")}', $false, $true)
  $doc.PageSetup.TopMargin = 54; $doc.PageSetup.BottomMargin = 54
  $doc.PageSetup.LeftMargin = 54; $doc.PageSetup.RightMargin = 54
  $doc.SaveAs([ref]'${outDocx.replace(/'/g, "''")}', [ref]16)
  $doc.Close($false)
} finally { $word.Quit() }
`;

// Synchronous: throws (and leaves the temp HTML behind) if Word or PowerShell fails.
execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], { stdio: "inherit" });
fs.unlinkSync(tmpHtml);
console.log("wrote " + outDocx);
