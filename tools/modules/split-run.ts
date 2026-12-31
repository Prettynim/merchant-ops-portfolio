/**
 * split-run.ts — THE rule for any population over SPLIT_SIZE (2026-10-12, ops).
 *
 * A 15k non-MCP pull took 30+ min at the portal's measured ceiling (~15-20 merchants/s) and
 * nothing was exportable until the end; Step Matrix and Status & JS simply STOPPED at 3,000
 * and left the rest unchecked. The rule, for every tool:
 *
 *   more than SPLIT_SIZE ⇒ work it in parts of ≤ SPLIT_SIZE, make the result exportable
 *   after EVERY part, and say on the export which parts are done and which are NOT checked
 *   yet — an unchecked merchant is UNKNOWN, never clean (Domain Rule 0).
 *
 * Two shapes, one size:
 *   · an INPUT LIST known up front (pasted adIDs, a loaded segment) → `chunk()` by position,
 *     worked back-to-back inside ONE run (no new controls; one run stays one run, so the
 *     Merchant Fixer's write guard and cap mean exactly what they meant before);
 *   · a PORTAL POPULATION pulled across separate runs (the MCP tab's Split) → `partOf()`,
 *     a fixed hash slice, so a merchant is always in the same part whatever joins or leaves.
 *
 * Callers: `merchant-fixer.ts`, `step-matrix.ts`, `status-check.ts`, `accessibility.ts`
 * (chunk / chunkNote / prependRunStatus / SPLIT_SIZE — in-run parts); `mcp-validation.ts`
 * (partsFor — the MCP tab's suggested part count); `product-index.ts` re-exports `partOf`
 * for the `POST /mcp/live?parts=N&part=k` slice. Rule: OPERATING-RULES.md §2d ("A big pull
 * is SPLIT, never waited out" / "…and it is ONE rule for every tool"), §0.
 * Vocabulary: adID = advertiser ID, the merchant's key.
 */

import * as XLSX from "xlsx";

/**
 * Items per part. Override: `SPLIT_SIZE`. Floor of 100 (a tiny value would make thousands
 * of parts); a non-numeric / zero env value falls back to 3000. Read once at module load.
 */
export const SPLIT_SIZE = Math.max(100, Number(process.env.SPLIT_SIZE) || 3000);

/** How many parts a population of `n` needs (1 = run it whole). */
export function partsFor(n: number, size = SPLIT_SIZE): number {
  return n > size ? Math.ceil(n / size) : 1;
}

/**
 * Split a known list into parts of ≤ `size`, order preserved.
 * An empty list returns `[[]]` (one empty part), so a caller's per-part loop still runs once
 * and still produces its "done" / export path rather than silently doing nothing.
 */
export function chunk<T>(items: readonly T[], size = SPLIT_SIZE): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out.length ? out : [[]];
}

/**
 * Which part (1-based) of `parts` an adID belongs to — a FIXED hash slice (FNV-1a over the
 * lower-cased adID), so the same merchant always lands in the same part whatever else joins
 * or leaves the population between runs. Slicing by list position would shift every
 * boundary the moment one merchant changed state, and a run of "part 2" tomorrow would
 * silently skip some merchants and double others.
 */
export function partOf(adID: string, parts: number): number {
  if (parts <= 1) return 1;
  // FNV-1a 32-bit: offset basis 0x811c9dc5, prime 0x01000193. Hashes Unicode code points
  // (not UTF-8 bytes), so it is "FNV-1a-like" — stable, which is all that matters here.
  // Changing this function re-deals every merchant into a different part.
  let h = 0x811c9dc5;
  for (const ch of adID.trim().toLowerCase()) {
    h ^= ch.codePointAt(0)!;
    // Math.imul keeps the multiply in 32 bits; >>> 0 keeps it unsigned.
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return (h % parts) + 1;
}

/**
 * Put a "Run Status" sheet FIRST in a workbook built mid-run: the split note and every input
 * NOT checked yet, by name. No-op when `note` is "" (an unsplit run reads as it always did).
 *
 * @param wb        the workbook to mutate in place (SheetJS)
 * @param note      the chunkNote() line
 * @param unchecked every input not yet checked (adIDs / domains), one per row
 * Note: book_append_sheet throws if the workbook already has a "Run Status" sheet, so this
 * must be called once per workbook.
 */
export function prependRunStatus(wb: XLSX.WorkBook, note: string, unchecked: readonly string[]): void {
  if (!note) return;
  // Rows: the note, a blank line, a count header, then one unchecked input per row.
  const aoa: string[][] = [[note], [], [`Not checked yet (${unchecked.length})`], ...unchecked.map(a => [a])];
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws["!cols"] = [{ wch: 120 }];   // one wide column so the note is readable without resizing
  XLSX.utils.book_append_sheet(wb, ws, "Run Status");
  // Move it to the front: the file opens on the first sheet, so a partial export says so first.
  wb.SheetNames = ["Run Status", ...wb.SheetNames.filter(n => n !== "Run Status")];
}

/**
 * The line every in-run split prints on its export and in its log. `""` for a population
 * that was never split — the tool's output then reads exactly as it always did.
 *
 * @param done    parts finished so far
 * @param parts   total parts
 * @param checked inputs checked so far
 * @param total   all inputs
 * @param noun    what is being counted ("merchants", "domains" …)
 */
export function chunkNote(done: number, parts: number, checked: number, total: number, noun = "merchants"): string {
  if (parts <= 1) return "";
  if (done >= parts) return `Worked in ${parts} parts of ≤${SPLIT_SIZE.toLocaleString()} — all ${total.toLocaleString()} ${noun} checked.`;
  return `PARTIAL — part ${done} of ${parts} done: ${checked.toLocaleString()} of ${total.toLocaleString()} ${noun} checked. `
    + `The other ${(total - checked).toLocaleString()} are NOT checked yet — UNKNOWN, not clean. Export again when the run finishes.`;
}
