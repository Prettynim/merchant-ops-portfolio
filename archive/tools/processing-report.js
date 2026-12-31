/**
 * Processing-cohort root-cause workbook.
 *
 * Input : the "brands stuck in Processing" CSV (Brand, Advertiser ID, ..., Error detail).
 * Output: one xlsx split into what YOU retrigger vs what you ASSIGN to another owner.
 *
 *   node tools/processing-report.js --file=<csv> [--out=<xlsx>]
 *
 * Rule 0 applies: a merchant we could not classify is never silently dropped - it lands
 * on "Held - No Action" with the reason named in words.
 */
const XLSX = require("xlsx");
const ExcelJS = require("exceljs");
const path = require("path");
const fs = require("fs");

// -- args --------------------------------------------------------------------
const arg = (n, d) => {
  const hit = process.argv.find(a => a.startsWith("--" + n + "="));
  return hit ? hit.slice(n.length + 3) : d;
};
const IN = arg("file", "C:/Users/v-youngki/Downloads/brands_processing_filtered.csv");
// Optional: the LIVE onboarding-summary pull (tools/processing-missing-steps.js).
// When supplied it OUTRANKS the export - the export is a point-in-time snapshot and a
// step that has since run must never be re-fired.
const LIVE = arg("live", "");
// Optional: the LIVE Status/JS pull (npm run merchantportal:status).
const SJS = arg("statusjs", "");
const today = new Date();
const pad = n => String(n).padStart(2, "0");
const stamp = today.getFullYear() + "-" + pad(today.getMonth() + 1) + "-" + pad(today.getDate());
const OUT = arg("out", path.join(process.cwd(), stamp + "_Processing-Root-Cause.xlsx"));

if (!fs.existsSync(IN)) { console.error("input not found: " + IN); process.exit(1); }

// -- portal step name -> retrigger API stepKey -------------------------------
// An empty key means NOT retriggerable through the onboarding-step endpoint.
// POSTing a made-up stepKey is how a fix run quietly does nothing, so we never guess.
const STEP_KEY = {
  "Product Ingestion": "ProductIngestion",
  "Collection Ingestion": "CollectionIngestion",
  "Collection Ingestion (old pipeline)": "CollectionIngestion",
  "Brand Voice Config": "AdvertiserBrandVoiceConfig",
  "Enable Script Injection": "EnableScriptInjection",
  "Client Config": "AdvertiserClientConfig",
  "Shop Policies Config": "AdvertiserShopPoliciesConfig",
  "Metadata Update": "MetadataUpdate",
  "Webhook Registration": "WebhookRegistration",
  "VectorIndex Product Index": "MilvusProductIndexCreation",
};

const STORE_GONE = new Set(["Offboarded", "UnavailableShop"]);

// -- load --------------------------------------------------------------------
const wbIn = XLSX.readFile(IN, { raw: true });
const rows = XLSX.utils.sheet_to_json(wbIn.Sheets[wbIn.SheetNames[0]], { defval: "" })
  .map(r => Object.fromEntries(Object.entries(r).map(([k, v]) => [k.trim(), String(v).trim()])));

const num = v => { const n = Number(v); return Number.isFinite(n) ? n : ""; };
const stoppedKind = r => {
  const s = r["Stopped at"] || "";
  if (s.indexOf("NEVER RAN: ") === 0) return { kind: "never_ran", step: s.slice(11) };
  if (s.indexOf("FAILED: ") === 0) return { kind: "failed", step: s.slice(8) };
  return { kind: "green", step: "" };
};

/**
 * The guardrail. Only a step that NEVER RAN, on a merchant whose blocker is genuinely
 * ours, and whose step name maps to a real API key, is offered for retrigger.
 * Every refusal is named - "no" is an answer, not a blank.
 */
function decide(r) {
  const sk = stoppedKind(r);
  const kind = sk.kind, step = sk.step;
  const cosmos = r["Cosmos state"], safety = r["Safety"], owner = r["Owner"];

  if (kind === "failed")
    return { act: "ASSIGN", reason: "step FAILED, not missing - " + owner + " owns the fix", step: step, key: "" };
  if (kind === "green" && r["Primary blocker"] === "Complete, Stage 2 enrichment never triggered")
    return { act: "ENRICH", reason: "all steps green, Stage 2 enrichment never started", step: "Enrichment", key: "Enrichment" };
  if (kind === "green")
    return { act: "HOLD", reason: 'no missing step - blocker is "' + r["Primary blocker"] + '" (' + owner + ")", step: "", key: "" };

  // kind === never_ran from here
  if (STORE_GONE.has(cosmos))
    return { act: "HOLD", reason: "store gone (" + cosmos + ") - retriggering a dead store does nothing", step: step, key: "" };
  if (safety !== "Safe")
    return { act: "HOLD", reason: "safety not cleared (SafetyCheckStatus=" + (safety || "(none)") + ") - Safety owns", step: step, key: "" };
  if (owner === "Merchant")
    return { act: "HOLD", reason: "merchant-side access blocked - the merchant must act first", step: step, key: "" };
  if (r["Eligible"] === "NotEligible")
    return { act: "HOLD", reason: "NotEligible - Eligibility & policy owns", step: step, key: "" };

  const key = STEP_KEY[step] || "";
  if (!key)
    return { act: "ASSIGN", reason: '"' + step + '" is not a retriggerable onboarding step - ' + owner + " owns", step: step, key: "" };

  return { act: "RETRIGGER", reason: "step never ran, merchant in scope, step key valid", step: step, key: key };
}

rows.forEach(r => { r.__d = decide(r); });

// -- live portal overlay -----------------------------------------------------
// The export says a step "NEVER RAN". The portal's own onboardingOverallStatus says what is
// missing RIGHT NOW. Where they disagree, the portal wins: firing a step the current
// pipeline no longer runs, or that has since completed, is a write that does nothing.
const liveById = new Map();
if (LIVE) {
  if (!fs.existsSync(LIVE)) { console.error("live file not found: " + LIVE); process.exit(1); }
  const lwb = XLSX.readFile(LIVE);
  XLSX.utils.sheet_to_json(lwb.Sheets[lwb.SheetNames[0]], { defval: "" })
    .forEach(r => liveById.set(String(r["Advertiser ID"]).trim(), r));
}
const sjsById = new Map();
if (SJS) {
  if (!fs.existsSync(SJS)) { console.error("statusjs file not found: " + SJS); process.exit(1); }
  const swb = XLSX.readFile(SJS);
  XLSX.utils.sheet_to_json(swb.Sheets[swb.SheetNames[0]], { defval: "" }).forEach(r => {
    sjsById.set(String(r["Input (as provided)"]).trim(), r);
    if (r["AdId (resolved)"]) sjsById.set(String(r["AdId (resolved)"]).trim(), r);
  });
}
const nkey = s => String(s == null ? "" : s).toLowerCase().replace(/[\s_\-]/g, "");

/**
 * Portal missingSteps name -> retrigger API stepKey.
 * A name absent here is NOT retriggerable through the onboarding-step endpoint - it is an
 * escalation, not a write. AdvertiserEnrichmentConfig / Enrichment Stage 2 status /
 * ProductIndexCreation / CosmosDBOnboarding deliberately have no key.
 */
const LIVE_STEP_KEY = {
  productingestion: "ProductIngestion",
  collectioningestion: "CollectionIngestion",
  advertiserbrandvoiceconfig: "AdvertiserBrandVoiceConfig",
  enablescriptinjection: "EnableScriptInjection",
  advertiserclientconfig: "AdvertiserClientConfig",
  advertisershoppoliciesconfig: "AdvertiserShopPoliciesConfig",
  metadataupdate: "MetadataUpdate",
  webhookregistration: "WebhookRegistration",
  milvusproductindexcreation: "MilvusProductIndexCreation",
  enrichment: "Enrichment",
  entrypoint: "EntryPoint",
};

/**
 * Enrichment is its own branch.
 *   NotStarted / Failed -> fireable (never queued, or it is not in the queue at all)
 *   Queued / InProgress / Completed -> leave alone; retriggering does NOT make it faster
 *   (none) / blank -> UNKNOWN, and UNKNOWN is never an invitation to write
 */
const enrichmentState = e2 => {
  const n = nkey(e2).replace(/[()]/g, "");
  if (n === "notstarted" || n === "failed") return { fire: true, why: "Enrich S2=" + e2 };
  if (n === "none" || n === "") return { fire: false, why: "Enrich S2 UNKNOWN (reported as '" + (e2 || "blank") + "')" };
  return { fire: false, why: "Enrich S2=" + e2 + " - already in the queue" };
};

rows.forEach(r => {
  const L = liveById.get(r["Advertiser ID"]);
  const S = sjsById.get(r["Advertiser ID"]);
  r.__live = L || null;
  r.__sjs = S || null;
  r.__liveMissing = "";
  r.__liveFailed = "";

  if (!L) { r.__liveNote = LIVE ? "live check not run for this merchant" : "live check not run"; return; }

  if (L["Read?"] !== "ok") {
    r.__liveNote = String(L["Missing steps (portal)"]);
    r.__liveMissing = "UNKNOWN";
    // Rule 0: unreadable is UNKNOWN, and UNKNOWN is never an invitation to write.
    if (r.__d.act === "RETRIGGER" || r.__d.act === "ENRICH")
      r.__d = { act: "HOLD", reason: "live onboarding-summary UNKNOWN (" + r.__liveNote + ") - never fire on an unread history", step: r.__d.step, key: "" };
    return;
  }

  const rawMissing = String(L["Missing steps (portal)"]).trim();
  r.__liveNote = rawMissing;
  r.__liveMissing = rawMissing;
  r.__liveFailed = String(L["Failed steps (portal)"]).trim();

  const names = rawMissing === "(none)" ? []
    : rawMissing.split(";").map(s => s.trim()).filter(Boolean);

  // Scope gates still apply - a live gap on a dead or unsafe store is not ours to fire.
  const cosmos = r["Cosmos state"], safety = r["Safety"], owner = r["Owner"];
  const outOfScope = STORE_GONE.has(cosmos) ? "store gone (" + cosmos + ")"
    : safety !== "Safe" ? "safety not cleared (SafetyCheckStatus=" + (safety || "(none)") + ")"
    : owner === "Merchant" ? "merchant-side access blocked"
    : r["Eligible"] === "NotEligible" ? "NotEligible"
    : "";

  if (names.length === 0) {
    r.__d = { act: "HOLD", reason: "portal reports NO missing steps right now (live) - nothing to fire", step: "", key: "" };
    return;
  }

  // First live-missing step that maps to a real API key wins.
  let fire = null, unfireable = [], deferred = [];
  names.forEach(n => {
    const key = LIVE_STEP_KEY[nkey(n)];
    if (!key) { unfireable.push(n); return; }
    if (key === "Enrichment") {
      const es = enrichmentState(r["Enrich S2"]);
      if (!es.fire) { deferred.push(n + " [" + es.why + "]"); return; }
    }
    if (!fire) fire = { name: n, key: key };
  });

  if (outOfScope) {
    r.__d = { act: "HOLD", reason: "live gap [" + rawMissing + "] but " + outOfScope + " - not ours to fire", step: names[0], key: "" };
    return;
  }
  if (fire) {
    r.__d = {
      act: "RETRIGGER", step: fire.name, key: fire.key,
      reason: "LIVE: portal lists " + fire.name + " under missingSteps; step key valid"
            + (unfireable.length ? "; also missing (not retriggerable): " + unfireable.join(", ") : "")
            + (deferred.length ? "; enrichment left alone: " + deferred.join(", ") : ""),
    };
    return;
  }
  // Enrichment already queued / running / done is the system working - leave it alone.
  if (deferred.length && !unfireable.length) {
    r.__d = {
      act: "HOLD", step: names[0], key: "",
      reason: "LIVE gap is enrichment only, and it is not ours to fire - " + deferred.join(", ")
            + " - retriggering will NOT make it faster; a backlog is the system working",
    };
    return;
  }
  r.__d = {
    act: "ASSIGN", step: names[0], key: "",
    reason: "LIVE gap [" + rawMissing + "] has no retriggerable stepKey - escalate, do not write",
  };
});

const retrigger = rows.filter(r => r.__d.act === "RETRIGGER");
const enrich = rows.filter(r => r.__d.act === "ENRICH");
const assign = rows.filter(r => r.__d.act === "ASSIGN");
const held = rows.filter(r => r.__d.act === "HOLD");

// -- sheet builders ----------------------------------------------------------
const sla = r => (r["Out of SLA"] === "Yes" ? "YES" : "no");
const base = r => ({
  Brand: r["Brand"], "Advertiser ID": r["Advertiser ID"], Platform: r["Platform"],
  "Cosmos state": r["Cosmos state"], Safety: r["Safety"], "Enrich S2": r["Enrich S2"],
  Eligible: r["Eligible"], Waitlisted: r["Waitlisted"], Batch: r["Batch"],
  "Age (d)": num(r["Age (d)"]), "Since run (d)": num(r["Since run (d)"]), "Out of SLA": sla(r),
  "LIVE status": r.__sjs ? r.__sjs["Status"] : "(not checked)",
  "LIVE JS enabled": r.__sjs ? r.__sjs["JS Enabled"] : "(not checked)",
  "LIVE missing steps (portal)": r.__liveMissing || "(not checked)",
  "LIVE failed steps (portal)": r.__liveFailed || "(not checked)",
});

const sortAge = (a, b) => (Number(b["Age (d)"]) || 0) - (Number(a["Age (d)"]) || 0);

const sheetRetrigger = retrigger
  .map(r => Object.assign(
    { "Missing step": r.__d.step, "stepKey (API)": r.__d.key },
    base(r),
    {
      "Primary blocker": r["Primary blocker"], Owner: r["Owner"],
      "Why it is safe to fire": r.__d.reason, "Fired? (you fill)": "",
    }))
  .sort((a, b) => a["Missing step"].localeCompare(b["Missing step"]) || sortAge(a, b));

const sheetEnrich = enrich
  .map(r => Object.assign(base(r), {
    "Primary blocker": r["Primary blocker"], Owner: r["Owner"],
    Action: "Trigger Stage-2 enrichment once",
    Guard: r["Enrich S2"] === "NotStarted"
      ? "Enrich S2 = NotStarted - never queued, safe to trigger"
      : "Enrich S2 = " + r["Enrich S2"] + " - DO NOT retrigger, it is already in the queue",
    "Fired? (you fill)": "",
  }))
  .sort(sortAge);

const sheetAssign = assign
  .map(r => Object.assign(
    {
      Owner: r["Owner"], "Failure class": r["Failure class"] || "(unclassified)",
      "Stopped at": r["Stopped at"],
    },
    base(r),
    {
      "Primary blocker": r["Primary blocker"],
      "Error detail (verbatim)": r["Error detail"],
      "Why not ours to retrigger": r.__d.reason,
    }))
  .sort((a, b) => a.Owner.localeCompare(b.Owner)
    || a["Failure class"].localeCompare(b["Failure class"])
    || sortAge(a, b));

const sheetHeld = held
  .map(r => Object.assign(base(r), {
    "Primary blocker": r["Primary blocker"], Owner: r["Owner"],
    "Stopped at": r["Stopped at"], "Why no action from us": r.__d.reason,
  }))
  .sort((a, b) => a["Primary blocker"].localeCompare(b["Primary blocker"]) || sortAge(a, b));

// Error catalog - one row per (Owner, Failure class, Stopped at). This is the ticket.
const cat = new Map();
assign.forEach(r => {
  const k = [r["Owner"], r["Failure class"] || "(unclassified)", r["Stopped at"]].join(" | ");
  if (!cat.has(k)) cat.set(k, {
    Owner: r["Owner"], "Failure class": r["Failure class"] || "(unclassified)",
    "Stopped at": r["Stopped at"], Merchants: 0, "Out of SLA": 0,
    "Oldest age (d)": 0, "Longest since run (d)": 0,
    "Sample adID": r["Advertiser ID"], "Error detail (verbatim sample)": r["Error detail"],
  });
  const e = cat.get(k);
  e.Merchants++;
  if (r["Out of SLA"] === "Yes") e["Out of SLA"]++;
  e["Oldest age (d)"] = Math.max(e["Oldest age (d)"], Number(r["Age (d)"]) || 0);
  e["Longest since run (d)"] = Math.max(e["Longest since run (d)"], Number(r["Since run (d)"]) || 0);
  if (!e["Error detail (verbatim sample)"] && r["Error detail"]) {
    e["Error detail (verbatim sample)"] = r["Error detail"];
    e["Sample adID"] = r["Advertiser ID"];
  }
});
const sheetCatalog = Array.from(cat.values()).sort((a, b) => b.Merchants - a.Merchants);

// Blocker rollup
const BUCKET = { RETRIGGER: "Retrigger", ASSIGN: "Assign", ENRICH: "Enrich", HOLD: "Hold" };
const blk = new Map();
rows.forEach(r => {
  const k = r["Primary blocker"];
  if (!blk.has(k)) blk.set(k, {
    "Primary blocker": k, Owner: r["Owner"], Merchants: 0, "Out of SLA": 0,
    Retrigger: 0, Assign: 0, Enrich: 0, Hold: 0,
  });
  const e = blk.get(k);
  e.Merchants++;
  if (r["Out of SLA"] === "Yes") e["Out of SLA"]++;
  e[BUCKET[r.__d.act]]++;
});
const sheetBlockers = Array.from(blk.values()).sort((a, b) => b.Merchants - a.Merchants);

const ownerRoll = new Map();
rows.forEach(r => {
  const k = r["Owner"];
  if (!ownerRoll.has(k)) ownerRoll.set(k, { Owner: k, Merchants: 0, "Out of SLA": 0 });
  const e = ownerRoll.get(k); e.Merchants++; if (r["Out of SLA"] === "Yes") e["Out of SLA"]++;
});
const sheetOwners = Array.from(ownerRoll.values()).sort((a, b) => b.Merchants - a.Merchants);

const outOfSla = rows.filter(r => r["Out of SLA"] === "Yes").length;
const total = retrigger.length + enrich.length + assign.length + held.length;
const summary = [
  ["Processing cohort - why merchants are not progressing", ""],
  ["Generated", stamp + "  (source: " + path.basename(IN) + ")"],
  ["", ""],
  ["Merchants in cohort", rows.length],
  ["Out of SLA", outOfSla + "  (" + Math.round(outOfSla / rows.length * 100) + "%)"],
  ["", ""],
  ["LIVE VERIFICATION", LIVE || SJS ? "" : "NOT RUN - verdicts are export-only"],
  ["  onboarding-summary (missing steps)", LIVE ? path.basename(LIVE) + "  - " + liveById.size + " merchants read live" : "not run"],
  ["  MerchantPortal Status / JS", SJS ? path.basename(SJS) + "  - " + new Set(Array.from(sjsById.keys())).size + " keys" : "not run"],
  ["  Authority", "where the export and the portal disagree, THE PORTAL WINS - a step that has"],
  ["", "  since run, or that the current pipeline no longer has, is never re-fired"],
  ["", ""],
  ["WHAT TO DO WITH THEM", ""],
  ["1. Retrigger missing steps (you)", retrigger.length],
  ["2. Trigger Stage-2 enrichment (you)", enrich.length],
  ["3. Assign to another owner", assign.length],
  ["4. Held - no action available", held.length],
  ["", ""],
  ["RECONCILIATION", retrigger.length + " + " + enrich.length + " + " + assign.length + " + " + held.length + " = " + total + " of " + rows.length],
  ["", ""],
  ["HOW THE RETRIGGER LIST WAS GATED", ""],
  ["Included", "Stopped at = NEVER RAN, i.e. the step is MISSING - never fired even once"],
  ["Excluded", "store Offboarded / UnavailableShop - a dead store cannot progress"],
  ["Excluded", "SafetyCheckStatus is not Safe - Safety owns the unblock"],
  ["Excluded", "merchant-side access blocked - the merchant must act first"],
  ["Excluded", "NotEligible - Eligibility & policy owns"],
  ["Excluded", "step name has no valid API stepKey (index / VectorIndex steps) - a made-up key posts nothing"],
  ["", ""],
  ["ENRICHMENT RULE", "Do NOT retrigger enrichment that is Queued / InProgress / Completed."],
  ["", "A backlog is the system working. Only NotStarted (never triggered) or Failed is actionable."],
];

// -- write -------------------------------------------------------------------
const wb = XLSX.utils.book_new();
const add = (name, data) => {
  const ws = data.length
    ? XLSX.utils.json_to_sheet(data)
    : XLSX.utils.aoa_to_sheet([["no rows matched - the classifier ran and found none"]]);
  XLSX.utils.book_append_sheet(wb, ws, name);
};
XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(summary), "Summary");
add("By Blocker", sheetBlockers);
add("By Owner", sheetOwners);
add("1 Retrigger Missing Steps", sheetRetrigger);
add("2 Trigger Enrichment", sheetEnrich);
add("3 Assign to Owner", sheetAssign);
add("4 Escalation Catalog", sheetCatalog);
add("5 Held - No Action", sheetHeld);
if (LIVE) {
  const lwb = XLSX.readFile(LIVE);
  add("Live Missing Steps (portal)", XLSX.utils.sheet_to_json(lwb.Sheets[lwb.SheetNames[0]], { defval: "" }));
}
if (SJS) {
  const swb = XLSX.readFile(SJS);
  add("Live Status + JS", XLSX.utils.sheet_to_json(swb.Sheets[swb.SheetNames[0]], { defval: "" }));
}
add("All Merchants", rows.map(r => {
  const out = {};
  Object.keys(r).forEach(k => { if (k.indexOf("__") !== 0) out[k] = r[k]; });
  out["LIVE status"] = r.__sjs ? r.__sjs["Status"] : "(not checked)";
  out["LIVE JS enabled"] = r.__sjs ? r.__sjs["JS Enabled"] : "(not checked)";
  out["LIVE missing steps (portal)"] = r.__liveMissing || "(not checked)";
  out["LIVE failed steps (portal)"] = r.__liveFailed || "(not checked)";
  out["Action bucket"] = r.__d.act;
  out["Action reason"] = r.__d.reason;
  out["stepKey (API)"] = r.__d.key;
  return out;
}));
XLSX.writeFile(wb, OUT);

// -- format ------------------------------------------------------------------
(async () => {
  const w = new ExcelJS.Workbook();
  await w.xlsx.readFile(OUT);
  w.eachSheet(ws => {
    ws.columns.forEach(c => {
      let max = 10;
      c.eachCell({ includeEmpty: false }, cell => {
        max = Math.max(max, Math.min(String(cell.value == null ? "" : cell.value).length + 2, 60));
      });
      c.width = max;
    });
    if (ws.name === "Summary") {
      ws.getColumn(1).font = { bold: true };
      ws.getRow(1).font = { bold: true, size: 14 };
      return;
    }
    const head = ws.getRow(1);
    head.font = { bold: true, color: { argb: "FFFFFFFF" } };
    head.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF2F5597" } };
    ws.views = [{ state: "frozen", ySplit: 1 }];
    ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: ws.columnCount } };
    const slaCol = (ws.getRow(1).values || []).findIndex(v => v === "Out of SLA");
    if (slaCol > 0) {
      ws.eachRow((row, i) => {
        if (i === 1) return;
        if (String(row.getCell(slaCol).value) === "YES")
          row.getCell(slaCol).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFC7CE" } };
      });
    }
  });
  await w.xlsx.writeFile(OUT);
  console.log("\nwrote " + OUT);
  console.log("  cohort ................ " + rows.length);
  console.log("  1 retrigger ........... " + retrigger.length);
  console.log("  2 trigger enrichment .. " + enrich.length);
  console.log("  3 assign to owner ..... " + assign.length);
  console.log("  4 held / no action .... " + held.length);
})();
