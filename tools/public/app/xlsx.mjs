// xlsx.mjs — a small .xlsx writer for the NEXT app's Export buttons (2026-12-16, ops: "NEXT supports Export as
// well? make it so I can pull the data as an export" → Today's cards and the Merchants list, both .xlsx).
// PURE and offline: builds the workbook in the browser from what the screen shows, so the file is exactly the
// board / the filtered list — never a second verdict. No network, no write: it works in the read-only view too.
// Format: Office Open XML, stored (uncompressed) ZIP, inline strings, a bold frozen header row.

const enc = new TextEncoder();
const MAX_CELL = 32767;   // Excel's cell text limit

// ── ZIP (stored) ───────────────────────────────────────────────────────────────
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
export function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function zip(files) {
  const parts = [], central = [];
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.name), data = f.data, crc = crc32(data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true); local.setUint16(4, 20, true); local.setUint16(6, 0x0800, true);  // UTF-8 names
    local.setUint16(8, 0, true); local.setUint16(10, 0, true); local.setUint16(12, 0x21, true);        // stored · 1980-01-01
    local.setUint32(14, crc, true); local.setUint32(18, data.length, true); local.setUint32(22, data.length, true);
    local.setUint16(26, name.length, true); local.setUint16(28, 0, true);
    parts.push(new Uint8Array(local.buffer), name, data);
    const cd = new DataView(new ArrayBuffer(46));
    cd.setUint32(0, 0x02014b50, true); cd.setUint16(4, 20, true); cd.setUint16(6, 20, true); cd.setUint16(8, 0x0800, true);
    cd.setUint16(10, 0, true); cd.setUint16(12, 0, true); cd.setUint16(14, 0x21, true);
    cd.setUint32(16, crc, true); cd.setUint32(20, data.length, true); cd.setUint32(24, data.length, true);
    cd.setUint16(28, name.length, true); cd.setUint32(42, offset, true);
    central.push(new Uint8Array(cd.buffer), name);
    offset += 30 + name.length + data.length;
  }
  const cdSize = central.reduce((n, p) => n + p.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
  end.setUint32(12, cdSize, true); end.setUint32(16, offset, true);
  const all = [...parts, ...central, new Uint8Array(end.buffer)];
  const out = new Uint8Array(all.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of all) { out.set(p, at); at += p.length; }
  return out;
}

// ── Sheets ─────────────────────────────────────────────────────────────────────
const esc = s => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/g, "")
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
export const colName = i => { let s = ""; for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s; return s; };
/** A sheet name Excel accepts: ≤ 31 characters, none of []:*?/\, unique in the workbook. */
export function sheetNames(names) {
  const seen = new Set();
  return names.map((n, i) => {
    let base = String(n ?? "").replace(/[[\]:*?/\\]/g, "_").trim().slice(0, 31) || `Sheet${i + 1}`, s = base, k = 2;
    while (seen.has(s.toLowerCase())) s = `${base.slice(0, 31 - String(k).length - 1)}_${k++}`;
    seen.add(s.toLowerCase());
    return s;
  });
}
function cell(v, ref, header) {
  const st = header ? ' s="1"' : "";
  if (typeof v === "number" && Number.isFinite(v)) return `<c r="${ref}"${st}><v>${v}</v></c>`;
  if (v === null || v === undefined || v === "") return "";
  const t = String(v).slice(0, MAX_CELL);
  return `<c r="${ref}" t="inlineStr"${st}><is><t xml:space="preserve">${esc(t)}</t></is></c>`;
}
function sheetXml(rows, header) {
  const width = Math.max(1, ...rows.map(r => r.length));
  const cols = Array.from({ length: width }, (_, c) =>
    Math.min(80, Math.max(8, ...rows.slice(0, 500).map(r => String(r[c] ?? "").length + 2))));
  const body = rows.map((r, i) => `<row r="${i + 1}">${r.map((v, c) => cell(v, `${colName(c)}${i + 1}`, header && i === 0)).join("")}</row>`).join("");
  const pane = header && rows.length > 1 ? '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' : "";
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<worksheet xmlns="https://example.invalid">'
    + pane + `<cols>${cols.map((w, c) => `<col min="${c + 1}" max="${c + 1}" width="${w}" customWidth="1"/>`).join("")}</cols>`
    + `<sheetData>${body}</sheetData></worksheet>`;
}
const STYLES = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="https://example.invalid">'
  + '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>'
  + '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>'
  + '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
  + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
  + '<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs>'
  + '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>';

/**
 * The workbook's bytes.
 * @param sheets [{ name, rows: (string|number|null)[][], header?: boolean }] — header (default true) bolds and freezes row 1
 */
export function xlsxBytes(sheets) {
  const list = sheets.length ? sheets : [{ name: "Sheet1", rows: [] }];
  const names = sheetNames(list.map(s => s.name));
  const NS = "https://example.invalid";
  const files = [
    { name: "[Content_Types].xml", data: enc.encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + `<Types xmlns="${NS}/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>`
      + '<Default Extension="xml" ContentType="application/xml"/>'
      + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
      + '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
      + list.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("")
      + "</Types>") },
    { name: "_rels/.rels", data: enc.encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + `<Relationships xmlns="${NS}/package/2006/relationships"><Relationship Id="rId1" Type="${NS}/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`) },
    { name: "xl/workbook.xml", data: enc.encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + `<workbook xmlns="${NS}/spreadsheetml/2006/main" xmlns:r="${NS}/officeDocument/2006/relationships"><sheets>`
      + names.map((n, i) => `<sheet name="${esc(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("") + "</sheets></workbook>") },
    { name: "xl/_rels/workbook.xml.rels", data: enc.encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + `<Relationships xmlns="${NS}/package/2006/relationships">`
      + list.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${NS}/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")
      + `<Relationship Id="rId${list.length + 1}" Type="${NS}/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`) },
    { name: "xl/styles.xml", data: enc.encode(STYLES) },
    ...list.map((s, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: enc.encode(sheetXml(s.rows ?? [], s.header !== false)) })),
  ];
  return zip(files);
}

/** Save the bytes as a file in the browser (the same pattern as the Tools page's CSV exports). */
export function saveXlsx(name, sheets) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([xlsxBytes(sheets)], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }));
  a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}

export const fileDay = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

// ── What the two buttons export ────────────────────────────────────────────────

/**
 * The Merchants list as sheets: Merchants (every row the filter shows, in screen order — not cut at 300) and
 * Filter (what was applied, so the file says which slice it is).
 */
export function merchantSheets(shown, meta = {}) {
  const label = meta.kindLabel ?? (k => k);
  const rows = [["adID", "Platform", "State", "Band", "Verdict", "What is wrong", "Next move", "Tag"],
    ...shown.map(r => [r.adID, r.platform ?? "", r.state || "(blank)", r.band ?? "", label(r.kind), r.sentence ?? "", r.action || r.tag || "", r.tag ?? ""])];
  const filter = [["Merchants", meta.day ?? fileDay()], [],
    ["Filter", meta.filter ?? "All"], ["Search", meta.search || "(none)"],
    ["Pasted list", meta.pasted ? `${meta.pasted} adID(s)` : "(none)"],
    ["Rows exported", shown.length], ["In-scope merchants", meta.total ?? ""],
    ...(meta.indexed === false ? [["Note", "No index run yet — every verdict is UNKNOWN"]] : [])];
  return [{ name: "Merchants", rows }, { name: "Filter", rows: filter, header: false }];
}

/** File names in the team's format: YYYY-MM-DD_Title.xlsx. */
export const merchantsFile = (filter = "All", day = fileDay()) =>
  `${day}_Merchants${filter && filter !== "All" ? `-${String(filter).replace(/[^\w-]+/g, "-").replace(/-+$/, "")}` : ""}.xlsx`;
