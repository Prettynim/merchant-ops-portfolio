import { test, expect } from "@playwright/test";
import fs from "fs";
import path from "path";

/**
 * The "Already Sent" list always left one merchant behind — usually the FIRST one.
 * Cause: the parser was `split(/[\n,]+/)` + `trim()` + `toLowerCase()`, which cannot
 * see what a real paste carries on its leading token: the "?adIds=" URL prefix, a
 * zero-width char from an HTML table, a quote, a bullet, a header cell. That token
 * never matched the queue, so the merchant stayed in and got emailed twice.
 *
 * These specs run the SHIPPED parser, lifted out of the two HTML surfaces, so a
 * regression in either file fails here.
 *
 * Rule: OPERATING-RULES.md §6 footgun "a pasted adID list carries URLs, BOM, U+200B, bullets —
 * all landing on the FIRST token" and "`https-` is a legal adID prefix, not a scheme". It runs
 * the parser source extracted from tools/public/app/emails.mjs (Tools › Merchant emails) and
 * tools/public/analytics.html, so both copies are pinned to one behaviour (§5). The Analytics tool
 * URL below is the shape ops paste; its query string uses raw commas between adIDs.
 * Run with: npm run test:unit
 */

// The two functions each surface exposes: canon (one token → adID) and parse (paste → adID list).
type Parser = { canon(s: string): string; parse(s: string): string[] };

// Slices the inline <script> text between two marker strings out of an HTML file and evaluates it
// with `new Function`, returning the named canon / parse functions. If a marker is renamed in the
// HTML, the expect() calls fail loudly rather than silently testing nothing.
function lift(file: string, from: string, to: string, canon: string, parse: string): Parser {
  const html = fs.readFileSync(path.join(process.cwd(), file), "utf8");
  const a = html.indexOf(from);
  const b = html.indexOf(to, a);
  expect(a, `${from} not found in ${file}`).toBeGreaterThan(-1);
  expect(b, `${to} not found in ${file}`).toBeGreaterThan(a);
  const src = html.slice(a, b);
  return new Function(`${src}; return { canon: ${canon}, parse: ${parse} };`)() as Parser;
}

// [label, factory] per surface; markers are the first and last declarations of each parser block.
const SURFACES: Array<[string, () => Parser]> = [
  // The new app's copy (replaced hub.html's on 2026-12-14). ESM source, `export` stripped so it lifts like the others.
  ["app emails.mjs", () => {
    const src = fs.readFileSync(path.join(process.cwd(), "tools/public/app/emails.mjs"), "utf8").replace(/^export /gm, "");
    return new Function(`${src}; return { canon: canonId, parse: parseIds };`)() as Parser;
  }],
  ["analytics.html", () => lift("tools/public/analytics.html", "const HEADER_RE", "function splitCSVLine", "canonId", "parseTextarea")],
];

// Every test below runs once per surface, so the two copies cannot drift.
for (const [name, make] of SURFACES) {
  test.describe(name, () => {
    const p = () => make();

    // Baseline: newline / comma separated ids are unchanged by the hardening.
    test("plain list still parses exactly as before", () => {
      expect(p().parse("sample-store.example\sample-store.example, sample-store.example")).toEqual([
        "sample-store.example", "sample-store.example", "sample-store.example",
      ]);
    });

    // The original bug: the whole tool URL became the first "id", so that merchant was never removed
    // from the queue and got emailed twice.
    test("THE BUG — a pasted tool URL yields its ids, not one glued first token", () => {
      const url = "https://example.invalid";
      expect(p().parse(url)).toEqual(["sample-store.example", "sample-store.example", "sample-store.example"]);
    });

    test("a zero-width char on the first token — trim() does not strip U+200B", () => {
      expect(p().parse("\u200Bsample-store.example\sample-store.example")).toEqual([
        "sample-store.example", "sample-store.example",
      ]);
    });

    // Invisible / decorative prefixes and suffixes from real pastes (BOM, nbsp, quotes, list markers).
    test("BOM, nbsp, quotes, bullets, trailing punctuation", () => {
      expect(p().parse("\uFEFF\"sample-store.example\"\n\u00Asample-store.example;\n- sample-store.example\n1. sample-store.example")).toEqual([
        "sample-store.example", "sample-store.example", "sample-store.example", "sample-store.example",
      ]);
    });

    test("a header cell is dropped, not treated as an adId", () => {
      expect(p().parse("AdID\sample-store.example")).toEqual(["sample-store.example"]);
    });

    // A storefront URL resolves to its host minus `www.` — only the Analytics tool URL is expanded.
    test("a bare store URL keeps its host (it is NOT swallowed as a tool URL)", () => {
      expect(p().parse("https://example.invalid")).toEqual(["sample-store.example"]);
    });

    // canon must not strip a leading `https-`-like or scheme-like fragment from a real adID.
    test("an adID that legitimately starts with 'https-' is left intact", () => {
      expect(p().canon("sample-store.example")).toBe("sample-store.example");
    });

    // "123store" is an id; "1) " is numbering.
    test("a leading-digit adID is never mistaken for list numbering", () => {
      expect(p().canon("sample-store.example")).toBe("sample-store.example");
      expect(p().canon("1) sample-store.example")).toBe("sample-store.example");
    });

    // Excel copies a row as TAB-separated cells; only the first cell is the id.
    test("tab-separated Excel paste splits the id off its second column", () => {
      expect(p().parse("sample-store.example\tAcme\sample-store.example\tBeta")).toContain("sample-store.example");
      expect(p().parse("sample-store.example\tAcme\sample-store.example\tBeta")).toContain("sample-store.example");
    });

    test("dedupes and lowercases", () => {
      expect(p().parse("A.MyShopify.com\sample-store.example")).toEqual(["sample-store.example"]);
    });

    test("empty input yields nothing", () => {
      expect(p().parse("")).toEqual([]);
      expect(p().parse("   \n , ; \n ")).toEqual([]);
    });
  });
}

// Queue minus sent-list with exact matching: the URL-pasted sent list clears exactly its ids and
// reports nothing as unmatched.
test("removal is exact-match, so a URL-pasted sent list clears the whole queue", () => {
  const { parse } = SURFACES[0][1]();
  const queue = parse("sample-store.example\sample-store.example\sample-store.example");
  const sent = parse("https://example.invalid");
  const sentSet = new Set(sent);
  expect(queue.filter((d) => !sentSet.has(d))).toEqual(["sample-store.example"]);
  expect(sent.filter((d) => !queue.includes(d))).toEqual([]); // nothing reported unmatched
});
