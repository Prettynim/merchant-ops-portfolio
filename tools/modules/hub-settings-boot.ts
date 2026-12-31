/**
 * Imported FIRST by hub-server.ts: the saved Settings are written over hub.env before any module takes its value
 * (Settings wins — hub-settings.ts). A broken file changes nothing (readSaved answers empty).
 */
import { applySavedSettings } from "./hub-settings";
const applied = applySavedSettings();
if (applied.length) console.log(`  [hub] Settings in force from this PC's settings file: ${applied.join(", ")}`);
