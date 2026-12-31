// Storefront testing — Test Runner, the PURE part (§7h): gui-reporter events → per-merchant cards, counts and the
// "Why it failed" rows. Same rules as hub.html's trHandleTestEvent:
//  · a failed attempt Playwright will RETRY is not a result — shown as ↻, counted nowhere;
//  · a pass after a FAILED attempt of the same site|TC is FLAKY (kept visible, never plain PASS);
//    a pass after a mere skip (a serial group re-running whole) is not flaky;
//  · a skip carrying a diagnosis is the availability gate firing — a Why row, not "skipped".

export const TCS = [
  ["TC1", "Open + find chat"], ["TC2", "Left suggestion"], ["TC3", "Middle + sub"], ["TC4", "Right + carousel"],
  ["TC5", "Card + image integrity"], ["TC6", "Mobile (Screenshot API)"],
  ["S1", "Site + chat visible"], ["S2", "≥3 suggestions"], ["S3", "Click + add to cart"], ["S4", "Card integrity"],
  ["S5", "Cumulative cart"], ["S6", "Reply language"],
];

export const emptyRun = () => ({ cards: {}, order: [], pass: 0, fail: 0, failed: [], why: [] });

/** One gui-reporter event applied to the run state; returns a NEW state (the old one is untouched). */
export function trApply(s, ev) {
  const site = ev?.site;
  if (!site) return s;
  const prev = s.cards[site];
  const c = prev ? { ...prev, tcs: { ...prev.tcs }, steps: [...prev.steps], why: [...prev.why] } : { tcs: {}, steps: [], why: [], open: false };
  const n = { ...s, cards: { ...s.cards, [site]: c }, order: prev ? s.order : [...s.order, site] };
  const key = `${site}|${ev.tc}`;
  const whyRow = kind => ({ site, tc: ev.tc, kind, diag: ev.diag ?? null, error: ev.error || ev.reason || "" });
  const step = (state, extra) => {
    const i = c.steps.findIndex(x => x.name === ev.step);
    const row = { ...(i >= 0 ? c.steps[i] : { name: ev.step }), state, ...extra };
    if (i >= 0) c.steps[i] = row; else c.steps.push(row);
  };
  switch (ev.kind) {
    case "start": case "begin":
      if (!c.tcs[ev.tc]) c.tcs[ev.tc] = { st: "run" };
      break;
    case "pass": {
      const flaky = ev.retry > 0 && s.failed.includes(key);
      c.tcs[ev.tc] = { st: "pass", flaky, title: flaky ? `Failed on an earlier attempt, passed on retry ${ev.retry}` : "" };
      n.pass = s.pass + 1;
      break;
    }
    case "fail": case "skip":
      if (ev.willRetry) {
        if (ev.kind === "fail" && !s.failed.includes(key)) n.failed = [...s.failed, key];
        c.tcs[ev.tc] = { st: "retry", title: `${ev.kind === "fail" ? `Failed attempt ${(ev.retry ?? 0) + 1}` : "Skipped behind a failing TC"} — retrying: ${ev.error || ev.reason || ""}` };
      } else if (ev.kind === "fail") {
        c.tcs[ev.tc] = { st: "fail" };
        n.fail = s.fail + 1;
        c.open = true;
        n.why = [...s.why, whyRow("fail")];
        if (ev.diag) c.why.push(whyRow("fail"));
      } else if (ev.diag) {
        c.tcs[ev.tc] = { st: "gate", title: "Gated before the TC ran" };
        n.why = [...s.why, whyRow("skip")];
        c.why.push(whyRow("skip"));
      }
      break;
    case "step-start": step("run"); break;
    case "step-pass": step("pass", { duration: ev.duration }); break;
    case "step-fail": step("fail", { error: ev.error }); c.open = true; break;
    default: break;
  }
  return n;
}

/** Basename only — /tr/shot resolves it under the shot folder and refuses anything that escapes it. */
export const shotOf = diag => diag?.shot ? `/tr/shot?f=${encodeURIComponent(String(diag.shot).split(/[\\/]/).pop())}` : "";
