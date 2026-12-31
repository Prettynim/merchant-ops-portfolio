/**
 * tests/team-map.spec.ts
 *
 * Team Map (hub tab ns "tm" + `npm run clarity:team`) — adID → Analytics project → the
 * merchant's team member (admin) emails.
 *
 * What this pins:
 *   1. The two surfaces share ONE workbook builder, so the tab and the CLI cannot drift
 *      (Domain Rule 5).
 *   2. "No email" is never one thing — No Analytics Project · AdID Not Found · Lookup Failed ·
 *      Access Denied · Not Found · No Members Found · Login Required · Not Attempted each
 *      keep their own status, their own count and a Detail. An unreadable team is never
 *      rendered as an empty one (Domain Rule 0).
 *   3. No target is ever dropped from the export — a row with no email still appears,
 *      carrying the reason.
 *   4. Every sheet is written even when the run found nothing (Domain Rule 8).
 *   5. The route surface: 400 on no input, 409 while a run is in flight, 404 on an export
 *      with nothing to export, and a loud fatal error when the debug Chrome is not there.
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 */

import { test, expect } from "@playwright/test";
import { EventEmitter } from "events";
import * as XLSX from "xlsx";
import {
  buildTeamMapWorkbook, createTmModule, emailsFromJson, flattenTeamRows,
  resolveNoteToStatus, teamMapCsv, type TeamRow,
} from "../tools/modules/team-map";
import { isProjectIdLike } from "../tools/modules/portal";

/* eslint-disable @typescript-eslint/no-explicit-any */

const ROWS: TeamRow[] = [
  { advertiserId: "a-com", projectId: "p1", status: "OK", detail: "", members: [
    { email: "owner@x.com", role: "admin", source: "network" },
    { email: "second@x.com", role: "", source: "dom" }] },
  { advertiserId: "b-com", projectId: "p2", status: "No Members Found", detail: "The team list rendered but carried no email address.", members: [] },
  { advertiserId: "c-com", projectId: "",   status: "No Analytics Project", detail: "No Analytics project on advertiser", members: [] },
  { advertiserId: "d-com", projectId: "",   status: "Lookup Failed",      detail: "MerchantPortal lookup failed", members: [] },
  { advertiserId: "e-com", projectId: "p5", status: "Login Required",     detail: "Analytics session expired", members: [] },
  { advertiserId: "f-com", projectId: "p6", status: "Not Attempted",      detail: "aborted after Analytics login required", members: [] },
];

const sheetCsv = (wb: XLSX.WorkBook, name: string) => XLSX.utils.sheet_to_csv(wb.Sheets[name]);

// ── The workbook ──────────────────────────────────────────────────────────────

test("every sheet is written, even for a run that found nothing", () => {
  const wb = buildTeamMapWorkbook([]);
  expect(wb.SheetNames).toEqual(["Summary", "Team Members", "Counts"]);
  // Headers survive an empty run: "no rows" must read as nothing matched, not as
  // "the export did not run".
  expect(sheetCsv(wb, "Team Members")).toContain("Email Address");
  expect(sheetCsv(wb, "Summary")).toContain("Access Status");
});

test("no target is dropped — a row with no email still appears, with its reason", () => {
  const flat = flattenTeamRows(ROWS);
  // 2 emails for a-com + one row each for the five that produced none.
  expect(flat.length).toBe(7);
  for (const r of ROWS) {
    expect(flat.some(f => f[0] === r.advertiserId)).toBe(true);
  }
  const csv = teamMapCsv(buildTeamMapWorkbook(ROWS));
  for (const r of ROWS) expect(csv).toContain(r.advertiserId);
});

test("UNKNOWN is never rendered as a verdict — each cause keeps its own status", () => {
  const csv = sheetCsv(buildTeamMapWorkbook(ROWS), "Summary");
  for (const s of ["No Members Found", "No Analytics Project", "Lookup Failed", "Login Required", "Not Attempted"]) {
    expect(csv).toContain(s);
  }
  // The two that look alike from the outside must never be merged: one was read and is
  // empty, the other could not be read at all.
  expect(csv.match(/No Members Found/g)?.length).toBe(1);
  expect(csv.match(/Login Required/g)?.length).toBe(1);
});

test("no cell is blank without saying why", () => {
  for (const row of ROWS) {
    if (row.members.length === 0) expect(row.detail.length).toBeGreaterThan(0);
  }
  const counts = sheetCsv(buildTeamMapWorkbook(ROWS), "Counts");
  // Each status is counted BY NAME — a status that only ever showed as a smaller total is
  // how a merchant with an unreadable project silently becomes "no team".
  for (const s of ["No Members Found", "Access Denied", "Login Required", "Lookup Failed", "Not Attempted"]) {
    expect(counts).toContain(s);
  }
});

test("a failed MerchantPortal call is never filed as 'no project'", () => {
  expect(resolveNoteToStatus("MerchantPortal lookup failed")).toBe("Lookup Failed");
  expect(resolveNoteToStatus("AdID not found in MerchantPortal")).toBe("AdID Not Found");
  expect(resolveNoteToStatus("No Analytics project on advertiser")).toBe("No Analytics Project");
});

// ── Email extraction ──────────────────────────────────────────────────────────

test("emails are harvested out of arbitrary Analytics JSON, with the role beside them", () => {
  const acc = new Map<string, string>();
  emailsFromJson({
    data: { members: [
      { userEmail: "Owner@X.com", roleName: "admin" },
      { upn: "second@x.com", accessLevel: "viewer" },
      { nested: { list: [{ email: "third@x.com" }] } },
    ] },
  }, acc);
  expect([...acc.keys()].sort()).toEqual(["owner@x.com", "second@x.com", "third@x.com"]);
  expect(acc.get("owner@x.com")).toBe("admin");
  expect(acc.get("second@x.com")).toBe("viewer");
  expect(acc.get("third@x.com")).toBe("");   // read, and genuinely roleless — not "unknown"
});

test("the /g email regex does not skip every other match (lastIndex)", () => {
  const acc = new Map<string, string>();
  for (let i = 0; i < 4; i++) emailsFromJson({ email: `u${i}@x.com` }, acc);
  expect(acc.size).toBe(4);
});

// ── Input routing ─────────────────────────────────────────────────────────────

test("a Analytics Project ID is separable from an adID without asking", () => {
  expect(isProjectIdLike("xiwyomlz2q")).toBe(true);
  expect(isProjectIdLike("35smhome-com")).toBe(false);          // hyphen slug adID
  expect(isProjectIdLike("sample-store.example")).toBe(false);
  expect(isProjectIdLike("precisionwp.net")).toBe(false);
});

// ── Routes ────────────────────────────────────────────────────────────────────

function mkReq(body: unknown): any {
  const r = new EventEmitter() as any;
  process.nextTick(() => { r.emit("data", Buffer.from(JSON.stringify(body))); r.emit("end"); });
  return r;
}
function mkRes(): any {
  const r: any = { status: 0, headers: {}, body: "" };
  r.writeHead = (s: number, h: any) => { r.status = s; r.headers = h; };
  r.end = (b?: any) => { r.body = b; };
  return r;
}

test("the route surface refuses loudly instead of doing nothing", async () => {
  // Point the CDP attach at a dead port: this spec must never touch a real debug Chrome
  // (and therefore never the live portal), and a refused socket exercises the failure
  // path immediately instead of waiting out the 20s attach budget.
  const prevCdp = process.env.PORTAL_CDP_URL;
  process.env.PORTAL_CDP_URL = "https://example.invalid";

  const events: any[] = [];
  const tm = createTmModule((ns, payload) => events.push({ ns, ...(payload as object) }));

  // An export with nothing to export is a 404, never an empty workbook that reads as "none".
  let res = mkRes();
  await tm.handleRoute("GET", "/tm/export", mkReq({}), res);
  expect(res.status).toBe(404);

  res = mkRes();
  await tm.handleRoute("POST", "/tm/lookup", mkReq({ ids: "" }), res);
  expect(res.status).toBe(400);

  // Not our route — fall through to the next module rather than swallowing it.
  expect(await tm.handleRoute("GET", "/tm/nope", mkReq({}), mkRes())).toBe(false);

  // A pasted list carries URLs, zero-width characters and bullets, all landing on the
  // first token; the same adID in two cases is one merchant.
  res = mkRes();
  await tm.handleRoute("POST", "/tm/lookup",
    mkReq({ ids: " https://example.invalid \n​9purple-com\n• xiwyomlz2q ,,35SMHOME-COM" }), res);
  expect(res.status).toBe(200);
  expect(JSON.parse(res.body).count).toBe(3);

  // A second run while one is in flight must be refused, never silently started.
  res = mkRes();
  await tm.handleRoute("POST", "/tm/lookup", mkReq({ ids: "abc-com" }), res);
  expect(res.status).toBe(409);

  // No debug Chrome on that port — that has to surface as a fatal error event, not silence.
  const deadline = Date.now() + 30_000;
  let fatal: any[] = [];
  while (Date.now() < deadline && fatal.length === 0) {
    await new Promise(r => setTimeout(r, 250));
    fatal = events.filter(e => e.ns === "tm" && e.type === "error" && e.fatal);
  }
  expect(fatal.length).toBeGreaterThan(0);
  expect(String(fatal[0].message)).toMatch(/debug Chrome|Playwright/i);

  res = mkRes();
  await tm.handleRoute("POST", "/tm/cancel", mkReq({}), res);
  expect(res.status).toBe(200);

  if (prevCdp === undefined) delete process.env.PORTAL_CDP_URL;
  else process.env.PORTAL_CDP_URL = prevCdp;
});
