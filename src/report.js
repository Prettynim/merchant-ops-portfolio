// Daily report with a named baseline so every delta is auditable.
function buildDailyReport({ date, baselineDate, merchants }) {
  const counts = {};
  for (const m of merchants) counts[m.state] = (counts[m.state] || 0) + 1;
  return { date, baselineDate, total: merchants.length, counts };
}
module.exports = { buildDailyReport };
