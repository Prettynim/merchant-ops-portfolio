/**
 * Live MISSING-STEPS verification for a list of advertiser IDs.
 *
 *   node tools/processing-missing-steps.js --file=tools/data/processing-action-ids.txt \
 *                                          --out=2026-09-08_Processing-Missing-Steps.xlsx
 *
 * For each adID it reads `GET /portal-api/brands/onboarding-summary?advertiserId=<id>` through the
 * shared CDP debug Chrome (localhost:9222, signed into MerchantPortal) and reports, per merchant:
 *
 *   Rollup status  · onboardingOverallStatus.status (the portal's own verdict)
 *   Missing steps  · onboardingOverallStatus.missingSteps  - the portal's OWN list
 *   Failed steps   · onboardingOverallStatus.failedSteps
 *   Step statuses  · every key in onboardingSummary.steps, so a step that is present but
 *                    Queued/InProgress is never mistaken for missing
 *
 * Rule 0: a summary we could not read is reported as UNKNOWN in words - never as "no gaps".
 */
const XLSX = require("xlsx");
const fs = require("fs");
const path = require("path");

const arg = (n, d) => {
  const hit = process.argv.find(a => a.startsWith("--" + n + "="));
  return hit ? hit.slice(n.length + 3) : d;
};
const CDP = process.env.PORTAL_CDP_URL || "https://example.invalid";
const BASE = (process.env.SEMANTIQ_BASE_URL || "https://example.invalid");
const IN = arg("file", "tools/data/processing-action-ids.txt");
const pad = n => String(n).padStart(2, "0");
const d = new Date();
const stamp = d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
const OUT = arg("out", stamp + "_Processing-Missing-Steps.xlsx");
const LIMIT = Number(arg("limit", "0")) || 0;

const ids = fs.readFileSync(IN, "utf8").split(/\r?\n/).map(s => s.trim()).filter(Boolean);
/**
 * Checkpoint. A 3.5k-merchant sweep takes ~30 minutes; if the process dies at 1500 the
 * results must not die with it. Every merchant is appended to a JSONL as soon as it is
 * read, and a restart skips whatever is already there.
 */
const CKPT = arg("ckpt", OUT.replace(/\.xlsx$/i, "") + ".jsonl");
const done = new Map();
if (fs.existsSync(CKPT)) {
  fs.readFileSync(CKPT, "utf8").split(/\r?\n/).filter(Boolean).forEach(line => {
    try { const o = JSON.parse(line); if (o && o["Advertiser ID"]) done.set(o["Advertiser ID"], o); }
    catch (e) { /* torn final line from a kill - skip it */ }
  });
  console.log("checkpoint: " + done.size + " merchants already read (" + path.basename(CKPT) + ")");
}
const pending = ids.filter(id => !done.has(id));
const targets = LIMIT ? pending.slice(0, LIMIT) : pending;

const norm = s => String(s == null ? "" : s).toLowerCase().replace(/[\s_\-]/g, "");
const IN_PROGRESS = new Set(["queued", "inprogress", "running", "processing", "pending", "started", "notstarted"]);

const sleep = ms => new Promise(r => setTimeout(r, ms));

function stepList(v) {
  if (!Array.isArray(v)) return [];
  return v.map(x => (typeof x === "string" ? x : (x && (x.stepName || x.name || x.step)) || JSON.stringify(x)))
          .map(s => String(s).trim()).filter(Boolean);
}

(async () => {
  let pw;
  try { pw = require("playwright-core"); } catch { pw = require("@playwright/test"); }

  const browser = await pw.chromium.connectOverCDP(CDP, { timeout: 20000 });
  const ctx = browser.contexts()[0] || await browser.newContext();

  // ALWAYS our own freshly navigated tab. Reusing a tab the user left open is what broke the
  // first sweep: a long-idle SPA page's context goes stale and every fetch from it comes back
  // "TypeError: Failed to fetch", which reads exactly like a signed-out session but is not one.
  const page = await ctx.newPage();
  await page.goto(BASE + "/portal/brands", { timeout: 45000, waitUntil: "domcontentloaded" }).catch(() => {});
  await page.waitForLoadState("networkidle", { timeout: 15000 }).catch(() => {});

  const fetchJson = async url => {
    for (let a = 0; a < 3; a++) {
      const res = await page.evaluate(async u => {
        try {
          const r = await fetch(u, { credentials: "include" });
          const t = await r.text();
          let j = null; try { j = JSON.parse(t); } catch (e) { j = null; }
          return { status: r.status, json: j };
        } catch (e) { return { status: -1, err: String(e) }; }
      }, url).catch(() => ({ status: -2 }));
      if (res && res.status === 200 && res.json) return { ok: true, json: res.json };
      if (res && res.status === 404) return { ok: false, why: "HTTP 404 - no onboarding summary for this advertiser" };
      await sleep(600 * (a + 1));
    }
    return { ok: false, why: "onboarding-summary unreadable after 3 attempts" };
  };

  // auth probe - never mistake an SSO redirect for "no gaps"
  const probe = await fetchJson(BASE + "/portal-api/brands?page=1&pageSize=1");
  if (!probe.ok) {
    console.error("NOT SIGNED IN to MerchantPortal in the debug Chrome - " + probe.why);
    process.exit(2);
  }
  console.log("signed in OK - reading " + targets.length + " onboarding summaries\n");

  const out = [];
  for (let i = 0; i < targets.length; i++) {
    const adID = targets[i];
    const r = await fetchJson(BASE + "/portal-api/brands/onboarding-summary?advertiserId=" + encodeURIComponent(adID));

    if (!r.ok) {
      out.push({
        "Advertiser ID": adID, "Read?": "UNKNOWN", "Rollup status": "UNKNOWN",
        "Missing steps (portal)": "UNKNOWN - " + r.why,
        "Failed steps (portal)": "UNKNOWN - " + r.why,
        "Steps in payload": "", "In-progress steps": "", "Step count": "",
      });
    } else {
      const p = r.json;
      const roll = p && p.onboardingOverallStatus ? p.onboardingOverallStatus : {};
      const steps = (p && p.onboardingSummary && p.onboardingSummary.steps) || {};
      const keys = Object.keys(steps);
      const statusOf = k => {
        const s = steps[k];
        if (s == null) return "";
        if (typeof s === "string") return s;
        return s.status || (s.success === false ? "Failed" : s.success === true ? "Completed" : "");
      };
      const inprog = keys.filter(k => IN_PROGRESS.has(norm(statusOf(k))));
      out.push({
        "Advertiser ID": adID,
        "Read?": "ok",
        "Rollup status": roll.status || roll.overallStatus || "(none)",
        "Missing steps (portal)": stepList(roll.missingSteps).join("; ") || "(none)",
        "Failed steps (portal)": stepList(roll.failedSteps).join("; ") || "(none)",
        "Steps in payload": keys.length ? keys.map(k => k + "=" + (statusOf(k) || "?")).join("; ") : "(no steps object - UNKNOWN)",
        "In-progress steps": inprog.join("; ") || "(none)",
        "Step count": keys.length,
      });
    }

    fs.appendFileSync(CKPT, JSON.stringify(out[out.length - 1]) + "\n");

    if ((i + 1) % 25 === 0 || i + 1 === targets.length)
      console.log("  " + (done.size + i + 1) + "/" + ids.length);
    await sleep(120);
  }

  out.forEach(o => done.set(o["Advertiser ID"], o));
  const merged = ids.map(id => done.get(id)).filter(Boolean);

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(merged), "Missing Steps (live)");
  XLSX.writeFile(wb, OUT);
  await page.close().catch(() => {});

  const unknown = merged.filter(r => r["Read?"] !== "ok").length;
  console.log("\nwrote " + path.resolve(OUT));
  console.log("  merchants . " + merged.length + " of " + ids.length);
  console.log("  read ok ... " + (merged.length - unknown));
  console.log("  UNKNOWN ... " + unknown);
  process.exit(0);
})().catch(e => { console.error("FATAL " + e); process.exit(1); });
