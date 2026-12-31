/**
 * tools/public/app/fmt.mjs — ONE time format for the app (2026-12-19 UX review, Phase D: the same screen showed
 * "12/19/2026, 12:13:10 AM", "00:13" and "9:53 AM"). 24-hour clock everywhere; a time on another day carries its date.
 *   clock(ts)        → "00:13"            (seconds: clock(ts, true) → "00:13:10")
 *   when(ts)         → "00:13" today · "Dec 18 23:42" another day · "UNKNOWN" for none · the text as given if unparseable
 * Pure; `now` is injectable for tests.
 */
const p2 = n => String(n).padStart(2, "0");
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function clock(ts, secs = false) {
  const d = ts instanceof Date ? ts : new Date(ts);
  if (isNaN(d)) return "";
  return `${p2(d.getHours())}:${p2(d.getMinutes())}${secs ? `:${p2(d.getSeconds())}` : ""}`;
}

export function when(ts, now = new Date()) {
  if (ts === null || ts === undefined || ts === "") return "UNKNOWN";
  const d = ts instanceof Date ? ts : new Date(ts);
  if (isNaN(d)) return String(ts);
  const same = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  if (same) return clock(d);
  return `${MON[d.getMonth()]} ${d.getDate()}${d.getFullYear() !== now.getFullYear() ? ` ${d.getFullYear()}` : ""} ${clock(d)}`;
}
