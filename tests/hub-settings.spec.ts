import { test, expect } from "@playwright/test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { OPTIONS, settingsRows, saveSetting, applySavedSettings, resetSettingsEnv, validate, optionOf, READ_ONLY_KEYS } from "../tools/modules/hub-settings";

// 2026-12-23 (ops plan "Shopping Agent hub: toggles and Settings menu", approved: Settings wins over hub.env).
const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "hub-settings-")), "hub-settings.json");
test.afterEach(() => resetSettingsEnv());

test("every default is today's behaviour, and the safety keys are never an option", () => {
  const f = tmp();
  const saved = { ...process.env };
  for (const o of OPTIONS) if (o.env) delete process.env[o.env];
  try {
    for (const r of settingsRows(f)) { expect(r.source).toBe("default"); expect(r.value).toBe(r.def); }
  } finally { Object.assign(process.env, saved); }
  const envs = new Set(OPTIONS.map(o => o.env).filter(Boolean));
  for (const [k] of READ_ONLY_KEYS) expect(envs.has(k)).toBe(false);
  // Values the readers expect: an explicit "on" for auto-send, the three configs modes, today's numbers.
  expect(optionOf("autoSend")!.def).toBe("off");
  expect(optionOf("configsSend")!.choices!.map(c => c[0])).toEqual(["off", "pilot", "on"]);
  expect(optionOf("stepMaxSends")!.def).toBe("2");
  expect(optionOf("skipLiveCap")!.max).toBe(50);
});

test("Settings wins over hub.env; Reset brings hub.env back; the save is written for the next start", () => {
  const f = tmp();
  process.env.RETRIGGER_STEP_WAIT_MIN = "45";   // hub.env
  expect(settingsRows(f).find(r => r.key === "stepWaitMin")).toMatchObject({ value: "45", source: "hub.env" });
  expect(saveSetting("stepWaitMin", "20", { by: "Tester", file: f })).toBeNull();
  expect(process.env.RETRIGGER_STEP_WAIT_MIN).toBe("20");
  const r = settingsRows(f).find(x => x.key === "stepWaitMin")!;
  expect(r).toMatchObject({ value: "20", source: "saved", envValue: "45", changedBy: "Tester" });
  // Next start: the saved value is applied over hub.env before any module reads it.
  resetSettingsEnv(); process.env.RETRIGGER_STEP_WAIT_MIN = "45";
  expect(applySavedSettings(f)).toEqual(["stepWaitMin"]);
  expect(process.env.RETRIGGER_STEP_WAIT_MIN).toBe("20");
  expect(saveSetting("stepWaitMin", null, { by: "Tester", file: f })).toBeNull();
  expect(process.env.RETRIGGER_STEP_WAIT_MIN).toBe("45");
  delete process.env.RETRIGGER_STEP_WAIT_MIN;
});

test("a Sends option needs Hold to confirm; bad values are refused in words; unknown keys too", () => {
  const f = tmp();
  expect(saveSetting("autoSend", "on", { by: "T", file: f })).toMatch(/hold to confirm/);
  expect(process.env.FIX_QUEUE_AUTO_SEND).toBeUndefined();
  expect(saveSetting("skipLiveCap", "80", { by: "T", file: f, confirmed: true })).toMatch(/at most 50/);
  expect(saveSetting("configsSend", "maybe", { by: "T", file: f, confirmed: true })).toMatch(/not one of the choices/);
  expect(saveSetting("HUB_WRITES", "on", { by: "T", file: f })).toMatch(/Unknown option/);
  expect(validate(optionOf("autoProbe")!, "off")).toBe("");
  expect(validate(optionOf("autoProbe")!, "maybe")).toMatch(/on or off/);
  expect(saveSetting("configsSend", "pilot", { by: "T", file: f, confirmed: true })).toBeNull();
  expect(process.env.FIX_QUEUE_CONFIGS_SEND).toBe("pilot");
});

test("a broken settings file changes nothing", () => {
  const f = tmp(); fs.writeFileSync(f, "{not json");
  expect(applySavedSettings(f)).toEqual([]);
});
