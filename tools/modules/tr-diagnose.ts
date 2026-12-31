/**
 * tools/modules/tr-diagnose.ts
 *
 * "WHY did this merchant's test fail?" — the Test Runner's failure classifier.
 *
 * A red TC on a Shipped merchant is not, on its own, a finding. `TC2 timed out waiting for
 * a suggestion button` reads the same whether the store is password-walled, the Shopping Agent
 * script was never injected, the AI answered with no products, or our locator drifted —
 * and those have four different owners. This module turns the failure into a stated cause
 * with a receipt: a screenshot, an account of what was on screen, and the probe numbers the
 * verdict was drawn from.
 *
 * ── Two rules carried over from the accessibility work (2026-08-12/13) ───────────────
 *   A. Structure outvotes wording. The storefront verdict comes from `site-verdict.ts`,
 *      the single classifier every scanner already shares — this module never re-implements
 *      "is the store live", it calls it. Five drifted copies of that regex set is exactly
 *      the bug that audit fixed.
 *   B. UNKNOWN is never downgraded to a finding. If the page could not be probed (wedged
 *      main thread, context already closed), the widget facts are `null` and the verdict is
 *      `unknown` — never "widget absent", which would invent a merchant-side regression
 *      out of a capture gap.
 *
 * ⚠ The owner column is a HEURISTIC over failure text + page state, in the same spirit as
 *   `classifyBlocker()` in product-index.ts. It exists to turn a wall of timeouts into
 *   "N merchants fail because the widget never loads, and that is ours". Confirm before
 *   escalating on it. Nothing unmatched is guessed — it routes to triage.
 *
 * Where it sits: imported by the TEST side, not the hub — tests/helpers.ts (`safe()` /
 * `reportFailure()` and the availability gate) calls diagnoseFailure / gateOverrule /
 * jsDisabledDiagnosis / preflightApiDiagnosis and attaches the result as the `tr-diagnosis`
 * attachment; tools/gui-reporter.js forwards it as `diag`; tools/modules/test-runner.ts
 * stores it on the row and exports it. OPERATING-RULES.md §7h lists the classifier rungs;
 * §7 (site-verdict) supplies every storefront verdict.
 *
 * Main exports: classifyTestFailure (pure — pinned by tests/test-runner-review.spec.ts) ·
 * diagnoseFailure (collect evidence + screenshot, then classify) · gateOverrule ·
 * jsDisabledDiagnosis · preflightApiDiagnosis · probeWidget · diagnosisLine.
 *
 * Reading order: WidgetProbe → classifyTestFailure (the cascade, rungs 0–11) →
 * diagnoseFailure → the gate helpers at the bottom.
 */

import * as path from "path";
import { LOCAL_DATA_DIR } from "./shared";
import {
  ProbablyPage, VerdictResult,
  EVAL_TIMEOUT_MS, withDeadline,
  collectEvidence, classifyRendered, readVisible, describePage, captureShot,
  dismissInterstitials, isLiveStorefront,
} from "./site-verdict";

/* eslint-disable @typescript-eslint/no-explicit-any */

// ── What we look for on the page ──────────────────────────────────────────────

/**
 * Shopping Agent widget footprint in the DOM. Selectors mirror `ChatAgent`'s primary
 * entry-point chain (`#ads-agent-host`, `[id*=ads-agent]`) so "the runner says the widget
 * is absent" means the same thing as "the test could not find an entry point".
 */
export interface WidgetProbe {
  /** Elements matching the agent host container. */
  hostEls:      number;
  /** Buttons inside the agent host — the launcher itself. */
  hostButtons:  number;
  /** …of which are actually rendered (non-zero rect, not hidden). */
  visibleLaunchers: number;
  /** `<script src>` values that look like the agent bundle (first few, for the receipt). */
  agentScripts: string[];
  /** Total `<script src>` on the page — 0 means no JS was served at all. */
  scriptTotal:  number;
  /** Chat surfaces: an open `role=log` chat panel, and chat-ish iframes. */
  chatLogs:     number;
  chatIframes:  number;
  /** Suggestion chips and product/add-to-cart controls visible anywhere on the page. */
  suggestions:  number;
  productCards: number;
  /** `window.Shopify` present — proof the storefront's own JS executed. */
  shopifyGlobal: boolean;
  readyState:    string;
}

/** Runs in the page. Dependency-free so it can be handed straight to `evaluate`. */
function widgetProbeFn(): WidgetProbe {
  const vis = (el: Element): boolean => {
    const r = el.getBoundingClientRect();
    const s = window.getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none";
  };
  const all = (sel: string) => Array.from(document.querySelectorAll(sel));

  const hosts   = all('#ads-agent-host,[id*="ads-agent"],[class*="ads-agent"]');
  const buttons = hosts.flatMap(h => Array.from(h.querySelectorAll('button,[role="button"]')));
  const scripts = all("script[src]").map(s => (s as HTMLScriptElement).src);

  return {
    hostEls:          hosts.length,
    hostButtons:      buttons.length,
    visibleLaunchers: buttons.filter(vis).length,
    agentScripts:     scripts.filter(s => /ads-?agent|shopping-?agent|brand-?agent|adsagent/i.test(s)).slice(0, 4),
    scriptTotal:      scripts.length,
    chatLogs:         all('[role="log"]').filter(vis).length,
    chatIframes:      all("iframe").filter(f => /chat|agent|assistant|shopping|widget/i.test(
                        (f.getAttribute("title") || "") + " " + (f.getAttribute("name") || "") + " " + (f.id || ""))).length,
    suggestions:      all('[role="log"] [role="group"] button').filter(vis).length,
    productCards:     all('[data-testid*="add-to-cart"],button[aria-label*="add to cart" i],button[title*="add to cart" i]').filter(vis).length,
    shopifyGlobal:    typeof (window as any).Shopify !== "undefined",
    readyState:       document.readyState,
  };
}


/** Probe the page; `null` when the page could not be read (see rule B — that is UNKNOWN). */
export async function probeWidget(page: ProbablyPage): Promise<WidgetProbe | null> {
  const got = await withDeadline(
    (page.evaluate(widgetProbeFn) as Promise<WidgetProbe>).catch(() => null),
    EVAL_TIMEOUT_MS,
    null as WidgetProbe | null,
  );
  return got ?? null;
}

// ── The verdict ───────────────────────────────────────────────────────────────

/**
 * Every cause the classifier can name. `unknown` is the triage bucket (never a guess);
 * `disputed` = two sources disagree; `gate_false_positive` = OUR gate skipped a live store.
 */
export type TrCategory =
  | "store_unreachable"
  | "gate_false_positive"
  | "store_barrier"
  | "bot_challenge"
  | "widget_absent"
  | "widget_not_opening"
  | "no_suggestions"
  | "agent_error"
  | "no_products"
  | "cart_not_updated"
  | "test_locator"
  | "js_disabled"
  | "disputed"
  | "agent_api_error"
  | "agent_blocked_csp"
  | "relevance_mismatch"
  | "card_quality"
  | "mobile_widget"
  | "unknown";

/** The classifier's answer for one failed (or gated) TC. */
export interface TrVerdict {
  category:    TrCategory;
  /** Short label for the table/sheet — the gate that is holding this merchant. */
  label:       string;
  /** Heuristic routing. See the ⚠ note at the top of this file. */
  owner:       string;
  /** Is this ours to fix, or the merchant's / a dead end? */
  actionable:  "ours" | "merchant" | "environment" | "unknown";
  /** Plain-language account: what happened, and what it means. */
  explanation: string;
}

/**
 * Everything classifyTestFailure may consult. Every field except `error` is optional; an
 * absent/null field means "not known" and only ever keeps the verdict UNKNOWN-safe.
 */
export interface ClassifyInput {
  /** First line of the Playwright error. */
  error:   string;
  /** The `test.step()` that threw, when known. */
  step?:   string;
  tc?:     string;
  /** Storefront verdict from the shared classifier (`site-verdict.ts`). */
  site?:   VerdictResult | null;
  /** Whether the page carries live commerce structure. */
  live?:   boolean;
  /** DOM facts. `null` = could not probe → the verdict must stay UNKNOWN-safe. */
  widget?: WidgetProbe | null;
  /** Portal `IsJSEnabled` for the merchant, when the runner resolved it ("true"/"false"/""). */
  jsEnabled?: string;
  /** Navigation itself failed (DNS / TLS / connection refused). */
  navFailed?: boolean;
  /**
   * The availability gate's own reason, when this failure IS the gate
   * (`ChatAgent.checkSiteStatus`). Cross-checked against the structural verdict — see
   * `GATE_STORE_STATE_RE`.
   */
  gateReason?: string;
  /**
   * The Screenshot API's independent read of the same store, taken when the TC failed
   * (`safe()` attribution, forceRefresh). A SECOND SOURCE: "live" = Azure saw the widget,
   * "absent" = Azure saw none, "unknown" = it did not answer. Never a verdict on its own.
   */
  apiSecondOpinion?: "live" | "absent" | "unknown";
  /** Agent-origin network traffic seen by the page (see `AgentNetSummary`). `null` = not watched. */
  net?: AgentNetSummary | null;
}

/**
 * The agent's own network traffic during the run — the structural counterpart of the DOM
 * probe. A 5xx from the agent's API is a fact about the service; a "suggestion never
 * appeared" timeout is only a symptom of it.
 */
export interface AgentNetSummary {
  /** Agent-origin requests that completed. 0 is "none seen", never proof of absence. */
  requests:  number;
  /** "503 https://example.invalid" — agent-origin responses with status >= 400. */
  errors:    string[];
  /** "net::ERR_BLOCKED_BY_CSP https://example.invalid" — agent-origin requests that never completed. */
  failed:    string[];
  /** Slowest agent response, ms (0 = none timed). */
  slowestMs: number;
}

/** URL pattern for agent-origin scripts / requests. Override with TR_AGENT_URL_RE. */
export const AGENT_URL_RE = new RegExp(process.env.TR_AGENT_URL_RE || "ads-?agent|shopping-?agent|brand-?agent|adsagent", "i");

/** A Screenshot API failure that means "the API did not answer" (UNKNOWN), not "no widget". */
export const API_OUTAGE_RE = /timeout|timed out|econn|network|5\d\d|unavailable|fetch failed|internal error/i;

/**
 * Gate reasons that assert something about the STORE'S STATE, and are decided by matching
 * words in the page text.
 *
 * `checkSiteStatus` still carries the phrase list the 2026-08-12 accessibility audit banned
 * — `coming soon`, `be the first to know` (stock Shopify Dawn newsletter copy), `notify me
 * when` — which condemned 10 of 15 sampled LIVE stores. When the gate makes one of these
 * claims and the page is structurally a live storefront, the gate is wrong and the merchant
 * was never actually tested. That is reported as OUR false positive rather than passed off
 * as a merchant problem.
 */
const GATE_STORE_STATE_RE =
  /coming soon|launching soon|opening soon|notify me|first to know|password|closed|unavailable|error content|domain expired/i;

/** Gate claims decided by page TEXT — re-checked structurally before any merchant is skipped. */
export const GATE_TEXT_CLAIM_RE = new RegExp(`${GATE_STORE_STATE_RE.source}|bot protection|challenge`, "i");

// Error-text families, matched against the lowercased first error line. Examples:
//   RELEVANCE_RE  "No product matched keywords [shoes]"       (S3/TC5 keyword check)
//   CARD_QA_RE    "3 broken cards — mismatches: price"        (card integrity)
//   CART_RE       "cart 1→1 after add" / "Add to cart failed"
//   PRODUCT_RE    "Expected minCards 1, got 0"
//   SUGGEST_RE    "Timed out waiting for suggestion button"
//   AGENT_ERR_RE  "Suggestion Error: …" / the agent's "thinking this through" stall / role=alert
//   NAV_RE        "net::ERR_NAME_NOT_RESOLVED" / "page.goto: Timeout 30000ms exceeded"
// Caveat: NAV_RE's bare `net::` also matches "net::ERR_BLOCKED_BY_CSP", and rule 1 runs
// before the CSP rule (3b) — so a CSP block that surfaces in the ERROR text (rather than in
// `inp.net`) would be filed as store_unreachable.
const RELEVANCE_RE = /no product matched keywords/i;
const CARD_QA_RE   = /broken cards|mismatches:/i;
const CART_RE     = /cart count|cart \d+→\d+|add.?to.?cart|product added/i;
const PRODUCT_RE  = /product cards|no products|minCards|card integrity|no product matched/i;
const SUGGEST_RE  = /suggestion/i;
const AGENT_ERR_RE= /suggestion error|thinking this through|loading response|\[role='alert'\]|role=alert/i;
const NAV_RE      = /err_name_not_resolved|err_cert|err_connection|net::|dns|getaddrinfo|navigation failed|timeout.*exceeded.*goto/i;

/**
 * Order matters, and it is a cascade: an unreachable store makes every later question
 * unanswerable, so the EARLIEST failing gate is the one that actually unblocks the
 * merchant. Same shape as the BA-upgrade gate table.
 */
export function classifyTestFailure(inp: ClassifyInput): TrVerdict {
  const err  = (inp.error || "").trim();
  const low  = err.toLowerCase();
  const w    = inp.widget;
  const site = inp.site ?? null;

  // 0 ── TC6 never touches the local page: it IS the Screenshot API's mobile read, so the
  //      desktop page state says nothing about it. An API that did not answer is UNKNOWN.
  if (inp.tc === "TC6") {
    return API_OUTAGE_RE.test(err)
      ? { category: "unknown", label: "Mobile check inconclusive — the Screenshot API did not answer",
          owner: "SDET triage", actionable: "unknown",
          explanation: `TC6 asks the Screenshot API (Azure, phone viewport) whether the widget renders on mobile, and the API did not answer: ${err.slice(0, 160)}. The mobile widget state is UNKNOWN — re-run before any verdict.` }
      : { category: "mobile_widget", label: "Widget not detected on mobile (Screenshot API)",
          owner: "Shopping Agent (mobile rendering)", actionable: "ours",
          explanation: `The Screenshot API loaded the store at a phone viewport and found no widget: ${err.slice(0, 160)}. Desktop TCs are judged separately — if they passed, this is a mobile-only rendering gap.` };
  }

  // 1 ── The browser never got a page.
  if (inp.navFailed || NAV_RE.test(low)) {
    return {
      category: "store_unreachable", label: "Store unreachable",
      owner: "Merchant (store) — domain/DNS/TLS", actionable: "merchant",
      explanation: `The browser could not load the storefront at all (${err.slice(0, 160)}). `
                 + "Nothing about the Shopping Agent widget can be judged from this run — the test would fail for any merchant whose domain is dead or whose certificate is invalid.",
    };
  }

  // 2 ── The gate claimed a store-state barrier the structure contradicts. Rule A: a page
  //      carrying real commerce markup is a live storefront no matter what copy it contains,
  //      so the gate — not the merchant — is what stopped this test.
  if (inp.gateReason && GATE_STORE_STATE_RE.test(inp.gateReason)
      && inp.live && (!site || site.verdict === "ACCESSIBLE")) {
    return {
      category: "gate_false_positive", label: "Availability gate skipped a LIVE store",
      owner: "Test framework (SDET) — gate wording heuristic", actionable: "ours",
      explanation: `The availability gate skipped every TC because it read "${inp.gateReason.slice(0, 120)}", `
                 + `but the page is structurally a live storefront (${site?.evidence || "commerce markup present"}). `
                 + "Those phrases are stock theme copy — the same false positive the 2026-08-12 accessibility audit fixed — so this merchant was NEVER ACTUALLY TESTED and its failure says nothing about the widget. Fix the gate, then retest.",
    };
  }

  // 3 ── A barrier in front of the store. Structural verdict only (rule A).
  if (site && site.verdict === "INACCESSIBLE") {
    return {
      category: "store_barrier", label: `Store barrier — ${site.reason}`,
      owner: "Merchant (store)", actionable: "merchant",
      explanation: `The storefront is not publicly shoppable: ${site.reason}. ${site.evidence}. `
                 + "The widget cannot be exercised behind that barrier, so the failed test is a symptom, not the cause — the store has to open before a retest means anything.",
    };
  }

  // 3 ── CDN interstitial. A real shopper passes it; our automation often does not.
  if (site && site.verdict === "REVIEW" && /challenge/i.test(site.reason)) {
    return {
      category: "bot_challenge", label: "Bot/CDN challenge blocked the run",
      owner: "Platform (CDN) — test environment", actionable: "environment",
      explanation: `The store answered with a bot/CDN interstitial (${site.evidence}). A human shopper clears it; headless automation frequently does not. `
                 + "This is NOT evidence of a widget regression — the merchant needs re-running from an unthrottled client before the failure counts.",
    };
  }

  // 3b ── The agent's own requests failed. Network status is structural evidence, so it
  //       outranks every DOM-text rule below; a CSP block is the store refusing our script.
  const net = inp.net;
  if (net && net.failed.some(f => /csp/i.test(f))) {
    return {
      category: "agent_blocked_csp", label: "Store CSP blocks the agent",
      owner: "Merchant (store) — Content-Security-Policy", actionable: "merchant",
      explanation: `The store's Content-Security-Policy refused the agent's request(s): ${net.failed.filter(f => /csp/i.test(f)).slice(0, 2).join(" · ")}. `
                 + "The widget cannot load until the merchant allows the agent origin in their CSP — the failing TC is a symptom of that.",
    };
  }
  if (net && (net.errors.length || net.failed.length)) {
    return {
      category: "agent_api_error", label: "Agent request failed",
      owner: "Shopping Agent (service)", actionable: "ours",
      explanation: `The agent's own network calls failed during the run: ${[...net.errors, ...net.failed].slice(0, 3).join(" · ")}. `
                 + "This is read from the HTTP status of the agent's requests, not from page text — the step that timed out is downstream of it.",
    };
  }

  // Note: when IsJSEnabled is false this still returns `widget_absent` (owner Merchant)
  // rather than `js_disabled`; the NOT-TESTABLE path is jsDisabledDiagnosis(), used by the
  // gate before a browser opens.
  // 4 ── The page loaded, but the agent is not on it.
  //     Requires a successful probe: with `w === null` we do not know, and rule B forbids
  //     turning a capture gap into "widget absent".
  if (w && w.hostEls === 0 && w.agentScripts.length === 0) {
    const jsOff = /^false$/i.test(inp.jsEnabled ?? "");
    // Double verification: Azure loading the same store and SEEING the widget contradicts a
    // local "absent". Neither source wins — a human breaks the tie.
    if (!jsOff && inp.apiSecondOpinion === "live") {
      return {
        category: "disputed", label: "Disputed — Screenshot API saw the widget, this run did not",
        owner: "SDET triage — environment / geo / timing", actionable: "environment",
        explanation: "This browser found no agent host element and no agent script, but the Screenshot API (Azure, independent client, fresh load) saw the widget on the same store. "
                   + "That points at this run's environment (region, consent, timing, bot handling) rather than injection. Re-run before filing it against anyone.",
      };
    }
    const noJs  = w.scriptTotal === 0;
    return {
      category: "widget_absent", label: "Shopping Agent not on the page",
      owner: jsOff ? "Merchant (store) — JavaScript disabled" : "Shopping Agent (injection)",
      actionable: jsOff ? "merchant" : "ours",
      explanation: (jsOff
        ? "The portal reports IsJSEnabled = false for this merchant, and the page carries no agent host element or agent script. The widget can never render, so every TC fails by construction — the test result says nothing about the agent itself. "
        : "The storefront rendered, but it carries no agent host element (#ads-agent-host) and no agent script tag. The Shopping Agent bundle was never injected on this store. ")
        + (noJs ? "The page served no <script src> at all — check whether script injection reached this theme. " : "")
        + `(scripts on page: ${w.scriptTotal}, agent scripts: 0, Shopify global: ${w.shopifyGlobal ? "yes" : "no"})`,
    };
  }

  // Host element present but no visible launcher, no chat panel, no chat iframe.
  // 5 ── The agent is on the page but never became clickable.
  if (w && w.hostEls > 0 && w.visibleLaunchers === 0 && w.chatLogs === 0 && w.chatIframes === 0) {
    return {
      category: "widget_not_opening", label: "Widget present but never opened",
      owner: "Shopping Agent (widget)", actionable: "ours",
      explanation: `The agent host is in the DOM (${w.hostEls} element(s), ${w.hostButtons} button(s)) but nothing was rendered — no visible launcher, no chat panel, no chat iframe. `
                 + "The bundle loaded and then failed to mount, or is rendering off-screen/zero-size. This is the widget's own failure, not the store's.",
    };
  }

  // `waitForResponseOrError` throws "Suggestion Error: No products returned…" when the reply
  // carried no cards — a catalogue answer, not an error surface. It used to land in rule 6
  // ("Agent returned an error") on the words "Suggestion Error" alone.
  const noProducts = /no products returned/i.test(low);

  // 6 ── Chat opened; the agent answered with an error surface.
  if (AGENT_ERR_RE.test(low) && !noProducts) {
    return {
      category: "agent_error", label: "Agent returned an error",
      owner: "Shopping Agent (service)", actionable: "ours",
      explanation: `The chat opened and the agent surfaced an error instead of a reply: ${err.slice(0, 200)}. `
                 + "The widget mounted, so injection and enablement are fine — the failure is downstream in the agent response.",
    };
  }

  // 7 ── Chat opened, no suggestion chips.
  if (!noProducts && (SUGGEST_RE.test(low) || (w && w.chatLogs > 0 && w.suggestions === 0))) {
    return {
      category: "no_suggestions", label: "Chat opened, no suggestions",
      owner: "Shopping Agent (content)", actionable: "ours",
      explanation: `The chat panel rendered but the starter suggestions never appeared${w ? ` (visible suggestion chips: ${w.suggestions})` : ""}. `
                 + `${err.slice(0, 160)}. A merchant with no suggestions usually has an empty or unenriched catalogue behind it — cross-check the Product Index and EnrichmentStage2 verdicts before calling it a widget bug.`,
    };
  }

  // 7b ── Cards came back, but they do not match what was asked, or are incomplete. The
  //       catalogue answered — this is answer QUALITY, not an empty catalogue.
  if (RELEVANCE_RE.test(low)) {
    return {
      category: "relevance_mismatch", label: "Products don't match the suggestion",
      owner: "Shopping Agent (ranking / relevance)", actionable: "ours",
      explanation: `Product cards rendered, but none carries a keyword from the suggestion that was clicked: ${err.slice(0, 180)}. `
                 + "The keyword check is literal (no synonyms, no translation) — read the screenshot before calling it a ranking bug.",
    };
  }
  if (CARD_QA_RE.test(low)) {
    return {
      category: "card_quality", label: "Product card incomplete (image / name / price / alt)",
      owner: "Shopping Agent (catalogue rendering)", actionable: "ours",
      explanation: `Product cards rendered with missing or mismatched parts: ${err.slice(0, 200)}. `
                 + "Usually a catalogue field (image URL, price) that is empty or stale in the index — cross-check enrichment for this adID.",
    };
  }

  // 8 ── Suggestions worked; no product cards came back.
  if (PRODUCT_RE.test(low)) {
    return {
      category: "no_products", label: "No product cards returned",
      owner: "Shopping Agent (catalogue/enrichment)", actionable: "ours",
      explanation: `The suggestion was clicked and the agent responded, but no usable product cards rendered${w ? ` (add-to-cart controls visible: ${w.productCards})` : ""}. `
                 + `${err.slice(0, 160)}. This points at the merchant's catalogue rather than the widget — check Product Index / enrichment for this adID.`,
    };
  }

  // 9 ── Cards rendered; the cart did not move.
  if (CART_RE.test(low)) {
    return {
      category: "cart_not_updated", label: "Add to cart did not update the cart",
      owner: "Shopping Agent ↔ store cart integration", actionable: "ours",
      explanation: `Product cards rendered and add-to-cart was clicked, but the cart count did not move: ${err.slice(0, 200)}. `
                 + "The whole agent flow works up to checkout hand-off, so this is the narrowest and most reportable failure of the set — the store's cart API or the widget's call into it.",
    };
  }

  // 10 ── Everything we can see is healthy; the failure is a timeout in our own chain.
  if (w && inp.live !== false && (w.visibleLaunchers > 0 || w.chatLogs > 0)) {
    return {
      category: "test_locator", label: "Test/locator issue — page looked healthy",
      owner: "Test framework (SDET)", actionable: "ours",
      explanation: `The store is live and the widget rendered (launchers: ${w.visibleLaunchers}, chat panels: ${w.chatLogs}), yet the step failed: ${err.slice(0, 200)}. `
                 + "Nothing merchant-side explains it — treat this as a locator/timing drift in the harness until proven otherwise, and re-check with /heal-selectors.",
    };
  }

  // 11 ── Never guessed. Same discipline as classifyBlocker's triage bucket.
  return {
    category: "unknown", label: "Unclassified — needs triage",
    owner: "SDET triage", actionable: "unknown",
    explanation: (w ? "" : "The page could not be probed at the moment of failure (context closed or main thread wedged), so the widget state is UNKNOWN — not absent. ")
               + `Raw failure: ${err.slice(0, 240) || "(no error text)"}. Read the screenshot and the on-screen account before assigning an owner.`,
  };
}

// ── Full diagnosis (evidence + screenshot + verdict) ──────────────────────────

/** A verdict plus its receipt — the JSON that travels as the `tr-diagnosis` attachment. */
export interface TrDiagnosis extends TrVerdict {
  tc:         string;
  site:       string;
  adID:       string;
  step:       string;
  error:      string;
  /** Storefront verdict + evidence from the shared classifier. */
  siteVerdict: string;
  siteReason:  string;
  /** "HTTP 200 · title=… · headings=[…] · structure(products=52 …) · text=…" */
  onScreen:    string;
  finalUrl:    string;
  /** Absolute path of the failure screenshot; "" when the capture itself failed. */
  shot:        string;
  /** The probe numbers behind the verdict — so it is auditable without a re-run. */
  probe:       WidgetProbe | null;
  /** The Screenshot API's second opinion ("live" / "absent" / "unknown"; "" = not asked). */
  secondOpinion?: string;
  /** One-line agent network account; "" when the run did not watch the network. */
  agentNet?:      string;
}

/**
 * One-line summary of agent network traffic, e.g.
 * "12 agent req · 1 failed · slowest 5400ms — 503 https://example.invalid". "" when not watched (null).
 */
export function netLine(n: AgentNetSummary | null | undefined): string {
  if (!n) return "";
  const bad = [...n.errors, ...n.failed];
  return `${n.requests} agent req · ${bad.length} failed${n.slowestMs ? ` · slowest ${n.slowestMs}ms` : ""}${bad.length ? ` — ${bad.slice(0, 2).join(" · ")}` : ""}`;
}

/** Inputs from the failing test (tests/helpers.ts) to diagnoseFailure(). */
export interface DiagnoseOpts {
  site:  string;
  adID?: string;
  tc:    string;
  step?: string;
  error: string;
  /** Directory for the screenshot. Defaults to TR_SHOT_DIR, else tools/data/tr-shots/<date>. */
  shotDir?:   string;
  jsEnabled?: string;
  navFailed?: boolean;
  /** Set when this diagnosis IS the availability gate — see `ClassifyInput.gateReason`. */
  gateReason?: string;
  apiSecondOpinion?: ClassifyInput["apiSecondOpinion"];
  net?: AgentNetSummary | null;
}

/** Where failure screenshots land. The hub passes TR_SHOT_DIR so it can serve them back. */
export function defaultShotDir(): string {
  if (process.env.TR_SHOT_DIR) return process.env.TR_SHOT_DIR;
  const date = new Date().toISOString().slice(0, 10);
  return path.join(LOCAL_DATA_DIR, "tr-shots", date);
}

/**
 * Collect everything needed to explain one failed TC, then classify it.
 * NEVER throws: a diagnosis that crashes would mask the failure it is describing.
 */
export async function diagnoseFailure(
  page: ProbablyPage | null,
  opts: DiagnoseOpts,
): Promise<TrDiagnosis> {
  const base = {
    tc: opts.tc, site: opts.site, adID: opts.adID ?? "",
    step: opts.step ?? "", error: (opts.error || "").split("\n")[0].trim(),
  };

  // No page at all (context never opened): classify from the error text alone, widget
  // UNKNOWN (null) — no screenshot, no site verdict.
  if (!page) {
    const v = classifyTestFailure({ error: base.error, tc: opts.tc, step: opts.step, widget: null, navFailed: opts.navFailed,
      apiSecondOpinion: opts.apiSecondOpinion, net: opts.net });
    return { ...base, ...v, siteVerdict: "", siteReason: "", onScreen: "(no page — the browser context was never opened)", finalUrl: "", shot: "", probe: null,
      secondOpinion: opts.apiSecondOpinion ?? "", agentNet: netLine(opts.net) };
  }

  let siteV: VerdictResult | null = null;
  let onScreen = "";
  let finalUrl = "";
  let probe: WidgetProbe | null = null;
  let live: boolean | undefined;

  try {
    finalUrl = page.url();
    // Accept consent / region / age gates first — an overlay blanks the evidence and would
    // make a working store read as empty (2026-08-13).
    await dismissInterstitials(page).catch(() => ({} as any));
    // 200 as the status: by the time a TC fails the navigation itself already succeeded, so
    // there is no response object left to read. A genuine HTTP error would have been caught
    // by the availability gate long before this and lands in `store_unreachable`.
    const ev  = await collectEvidence(page, 200);
    siteV     = classifyRendered(ev);
    live      = isLiveStorefront(ev.structure, ev.bodyText);
    const vis = await readVisible(page);
    onScreen  = describePage(ev, vis);
    probe     = await probeWidget(page);
  } catch (e) {
    onScreen = onScreen || `(evidence capture failed: ${String(e).split("\n")[0].slice(0, 120)})`;
  }

  // Screenshot name "<site>__<TC>.png" (sanitised by captureShot); "" when capture failed.
  const shot = await captureShot(page, opts.shotDir ?? defaultShotDir(), `${opts.site}__${opts.tc}`)
    .catch(() => "");

  const verdict = classifyTestFailure({
    error: base.error, tc: opts.tc, step: opts.step,
    site: siteV, live, widget: probe, jsEnabled: opts.jsEnabled, navFailed: opts.navFailed,
    gateReason: opts.gateReason, apiSecondOpinion: opts.apiSecondOpinion, net: opts.net,
  });

  return {
    ...base, ...verdict,
    siteVerdict: siteV?.verdict ?? "",
    siteReason:  siteV?.reason  ?? "",
    onScreen, finalUrl, shot, probe,
    secondOpinion: opts.apiSecondOpinion ?? "", agentNet: netLine(opts.net),
  };
}

/**
 * Should a text-decided availability-gate claim be OVERRULED before the merchant is skipped?
 *
 * `checkSiteStatus` still decides "coming soon" / "closed" / "error content" / "captcha" by
 * matching page text — the phrase list the 2026-08-12 accessibility audit banned (stock Dawn
 * footer copy, a reCAPTCHA notice on a newsletter form). Diagnosing that AFTER the skip meant
 * the merchant was never tested. This asks the single classifier first: a structurally live
 * storefront that `site-verdict` calls ACCESSIBLE is run, not skipped.
 *
 * Returns the structural evidence when the claim is overruled, `null` when the gate stands
 * (including whenever the page could not be read — UNKNOWN never un-skips). Never throws.
 */
// Only claims decided by TEXT are re-checked; other gate reasons (e.g. a navigation
// failure) stand as-is. Overrule requires BOTH an ACCESSIBLE verdict and live structure.
export async function gateOverrule(page: ProbablyPage, gateReason: string): Promise<string | null> {
  if (!GATE_TEXT_CLAIM_RE.test(gateReason)) return null;
  try {
    await dismissInterstitials(page).catch(() => ({} as any));
    const ev = await collectEvidence(page, 200);
    const v  = classifyRendered(ev);
    return v.verdict === "ACCESSIBLE" && isLiveStorefront(ev.structure, ev.bodyText) ? (v.evidence || "commerce markup present") : null;
  } catch { return null; }
}

/**
 * Portal `IsJSEnabled = false`: the harness cannot run there, so every TC is SKIPPED with
 * this — a test that never RAN is not a failure (OPERATING-RULES §2). Blank is UNKNOWN and
 * never reaches here.
 */
export function jsDisabledDiagnosis(site: string, adID: string, tc = "GATE"): TrDiagnosis {
  return {
    tc, site, adID, step: "JS-disabled gate", error: "Portal IsJSEnabled = false",
    category: "js_disabled", label: "Not testable — JavaScript disabled (portal)",
    owner: "Merchant (store) — JavaScript disabled", actionable: "merchant",
    explanation: "MerchantPortal reports IsJSEnabled = false for this merchant, so the widget cannot render and the harness cannot run. "
               + "Every TC is skipped, not failed — a test that never ran is not a test failure. The action is the Script email, not a bug.",
    siteVerdict: "", siteReason: "", finalUrl: "", shot: "", probe: null,
    onScreen: "(not opened — gated on the portal's IsJSEnabled before a browser was launched)",
    secondOpinion: "", agentNet: "",
  };
}

/**
 * The Screenshot API pre-flight gate: Azure reports whether the widget is present, before
 * a local browser is ever opened, so there is no page to photograph.
 *
 * "The API did not confirm the widget" and "the API did not answer" are DIFFERENT facts and
 * are kept apart — a timeout or a 5xx says nothing about the merchant, and reporting it as
 * a missing widget would manufacture a regression out of an unreachable service.
 */
// Note: a non-outage "no widget" here is a SINGLE source (the API alone); §3/§7h treat a
// failure as confirmed only with two agreeing sources, so read this label as the API's
// claim. The in-browser path (rule 4) is where the two sources are compared ("disputed").
export function preflightApiDiagnosis(site: string, adID: string, reason: string, tc = "GATE"): TrDiagnosis {
  const r      = (reason || "").trim();
  const apiOut = API_OUTAGE_RE.test(r);
  const base = {
    tc, site, adID, step: "Screenshot API pre-flight", error: r,
    siteVerdict: "", siteReason: "", finalUrl: "", shot: "", probe: null,
    onScreen: "(no local page — this gate runs on the Screenshot API before a browser is opened)",
    secondOpinion: "", agentNet: "",
  };
  return apiOut
    ? { ...base, category: "unknown", label: "Pre-flight inconclusive — the Screenshot API did not answer",
        owner: "SDET triage", actionable: "unknown",
        explanation: `The widget pre-flight could not be completed: ${r}. This is a gap in OUR check, not a fact about the merchant — the widget's presence is UNKNOWN and the merchant needs re-running before any verdict.` }
    : { ...base, category: "widget_absent", label: "Screenshot API found no widget",
        owner: "Shopping Agent (injection)", actionable: "ours",
        explanation: `The Screenshot API — which loads the storefront from Azure, independently of this machine — reported no Shopping Agent widget: ${r}. Every TC was skipped because there is nothing to exercise. Check script injection / agent enablement for this adID before retesting.` };
}

/** One-line rendering for a log / terminal, mirroring the accessibility scan's receipt. */
export function diagnosisLine(d: TrDiagnosis): string {
  const bits = [`✖ ${d.site} ${d.tc} — ${d.label}`, `    owner: ${d.owner}`, `    why: ${d.explanation}`];
  if (d.onScreen) bits.push(`    seen: ${d.onScreen}`);
  if (d.agentNet) bits.push(`    net:  ${d.agentNet}`);
  if (d.secondOpinion) bits.push(`    2nd source (Screenshot API): ${d.secondOpinion}`);
  if (d.shot)     bits.push(`    shot: ${d.shot}`);
  return bits.join("\n");
}
