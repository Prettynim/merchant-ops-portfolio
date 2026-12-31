// Every delta names the day it is compared against.

function dailyDelta({ today, baseline }) {
  if (!baseline) return { comparedWith: 'UNKNOWN', added: 'UNKNOWN', resolved: 'UNKNOWN' };
  const now = new Set(today.stuck);
  const before = new Set(baseline.stuck);
  const read = new Set(today.read);
  return {
    comparedWith: baseline.date,
    added: [...now].filter((id) => !before.has(id)),
    // Resolved only if it was read today and is no longer stuck.
    resolved: [...before].filter((id) => read.has(id) && !now.has(id)),
  };
}

module.exports = { dailyDelta };
