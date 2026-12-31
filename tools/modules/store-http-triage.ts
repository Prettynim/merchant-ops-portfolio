/**
 * store-http-triage.ts — decide a storefront from a plain HTTP answer when the answer is STRUCTURAL, before any browser
 * (2026-12-29, ops: "we need solution cannot use with 1 hours wait time … better solution detect quickly"). Live: the
 * automatic store checks opened every store in a browser (~48 s a store, 4 at a time) — Blocked on Merchant's 767 store
 * suspects ran 302 in an hour.
 *
 * Decided here only on answers that are the store's own STRUCTURE, never its wording or a bare error code:
 *   · DOWN  — the name does not resolve · the connection is refused · a redirect to `/password` (the same structural
 *             signal site-verdict.ts reads in the browser: "Password protected") · the store's ROOT answers 402 / 404 / 410 /
 *             423 (the browser files every 4xx as an error page too; live 2026-12-29: 60 flagged stores answered 402
 *             "Unavailable Shop" in 8 languages, 423 "This store is unavailable", 404 "Store unavailable"). 401 / 403 / 429
 *             are left to the browser — a CDN or a bot wall judging OUR request.
 *   · UP    — the store answers its own product list: Shopify `/products.json` or the WooCommerce Store API, as JSON.
 * Everything else (403 / 429 / 5xx / a bot challenge / a timeout / a TLS error / HTML with no product list) is `null` ⇒
 * the browser decides, as before (§7B: a CDN judging OUR request is never a verdict about the store).
 *
 * Used only by the AUTOMATIC checks after a pull (`probeStorefronts({ httpFirst })`); a check a person starts by ticking
 * stores still opens every store in the browser. PURE apart from the default `httpOnce` (one request, no redirects).
 */
import * as http from "http";
import * as https from "https";
import { URL as NodeURL } from "url";

export interface HttpOnce { status?: number; location?: string; body?: string; error?: "dns" | "refused" | "tls" | "timeout" | "other" }
export type HttpGet = (url: string) => Promise<HttpOnce>;
export interface TriageVerdict { verdict: "ACCESSIBLE" | "INACCESSIBLE"; reason: string; evidence: string; finalUrl: string; httpStatus: string }

export const TRIAGE_TIMEOUT_MS = Number(process.env.STORE_TRIAGE_TIMEOUT_MS ?? 12_000);
export const TRIAGE_CONCURRENCY = Number(process.env.STORE_TRIAGE_CONCURRENCY ?? 16);
const MAX_HOPS = 5, MAX_BODY = 64_000;
const TAG = "HTTP answer, no browser";
/** Root answers that are the store saying it is not there — never 401 / 403 / 429 (a wall judging our request). */
export const ROOT_DOWN: Record<number, string> = { 402: "Unavailable Shop", 404: "error page", 410: "store gone", 423: "store unavailable (locked)" };
const isPasswordPath = (u: string): boolean => { try { return /^\/password\/?$/.test(new NodeURL(u).pathname); } catch { return false; } };

/** One GET, no redirects followed, body capped. Never rejects. */
export const httpOnce: HttpGet = (urlStr) => new Promise(resolve => {
  let u: NodeURL;
  try { u = new NodeURL(urlStr); } catch { return resolve({ error: "dns" }); }
  const mod = u.protocol === "https:" ? https : http;
  const req = (mod as typeof https).request({
    hostname: u.hostname, port: u.port || (u.protocol === "https:" ? 443 : 80), path: (u.pathname || "/") + u.search,
    method: "GET", timeout: TRIAGE_TIMEOUT_MS,
    headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36",
      "Accept": "text/html,application/json,*/*;q=0.8", "Connection": "close" },
  }, res => {
    const status = res.statusCode ?? 0, location = res.headers.location;
    if (status >= 300 && status < 400) { res.resume(); return resolve({ status, location }); }
    let body = "";
    res.setEncoding("utf8");
    res.on("data", (c: string) => { body += c; if (body.length >= MAX_BODY) { req.destroy(); resolve({ status, body }); } });
    res.on("end", () => resolve({ status, body }));
    res.on("error", () => resolve({ status, body }));
  });
  req.on("timeout", () => { req.destroy(); resolve({ error: "timeout" }); });
  req.on("error", (e: NodeJS.ErrnoException) => {
    const c = e.code ?? "", m = (e.message ?? "").toLowerCase();
    resolve({ error: ["ENOTFOUND", "EAI_NONAME"].includes(c) ? "dns" : c === "ECONNREFUSED" ? "refused"
      : /cert|ssl|tls/.test(m) || /CERT|SSL|TLS/.test(c) ? "tls" : "other" });
  });
  req.end();
});

/** Follows redirects itself so a hop to `/password` is SEEN. `null` = not decided here. */
async function follow(url: string, get: HttpGet): Promise<{ r: HttpOnce; url: string; password: boolean }> {
  let cur = url;
  for (let hop = 0; ; hop++) {
    const r = await get(cur);
    if (r.status && r.status >= 300 && r.status < 400 && r.location) {
      let next: string;
      try { next = new NodeURL(r.location, cur).toString(); } catch { return { r, url: cur, password: false }; }
      if (isPasswordPath(next)) return { r, url: next, password: true };
      if (hop >= MAX_HOPS) return { r, url: cur, password: false };
      cur = next; continue;
    }
    return { r, url: cur, password: false };
  }
}

const jsonOf = (s = ""): unknown => { try { return JSON.parse(s); } catch { return undefined; } };

export async function httpTriage(url: string, get: HttpGet = httpOnce): Promise<TriageVerdict | null> {
  const down = (reason: string, evidence: string, finalUrl: string, httpStatus = ""): TriageVerdict =>
    ({ verdict: "INACCESSIBLE", reason, evidence: `${TAG}: ${evidence}`, finalUrl, httpStatus });
  const root = await follow(url, get);
  if (root.password) return down("Password protected", `the store redirects to ${root.url}`, root.url, String(root.r.status ?? ""));
  const { r } = root;
  if (r.error === "dns") return down("DNS resolution failed", "the store's name does not resolve", root.url);
  if (r.error === "refused") return down("Connection refused", "the store's server refused the connection", root.url);
  if (r.error) return null;                                                       // timeout · TLS · other ⇒ the browser
  const gone = r.status ? ROOT_DOWN[r.status] : undefined;
  if (gone) {
    const title = ((r.body ?? "").match(/<title[^>]*>([^<]{0,100})/i) ?? [])[1]?.trim() ?? "";
    return down(`HTTP ${r.status} — ${gone}`, `the store's root answered HTTP ${r.status}${title ? ` ("${title}")` : ""}`, root.url, String(r.status));
  }
  if (r.status !== 200) return null;                                              // 403 / 429 / 5xx / 404 ⇒ the browser

  let origin: string;
  try { origin = new NodeURL(root.url).origin; } catch { return null; }
  const shop = await follow(`${origin}/products.json?limit=1`, get);
  if (shop.password) return down("Password protected", `the product list redirects to ${shop.url}`, shop.url, String(shop.r.status ?? ""));
  const sj = shop.r.status === 200 ? jsonOf(shop.r.body) as { products?: unknown } | undefined : undefined;
  if (sj && Array.isArray(sj.products))
    return { verdict: "ACCESSIBLE", reason: "", finalUrl: root.url, httpStatus: "200",
      evidence: `${TAG}: the store answers its product list (/products.json, ${sj.products.length} on the first page)` };
  const woo = await follow(`${origin}/wp-json/wc/store/v1/products?per_page=1`, get);
  const wj = woo.r.status === 200 ? jsonOf(woo.r.body) : undefined;
  if (Array.isArray(wj))
    return { verdict: "ACCESSIBLE", reason: "", finalUrl: root.url, httpStatus: "200",
      evidence: `${TAG}: the store answers its product list (WooCommerce Store API, ${wj.length} on the first page)` };
  return null;
}
