// Post-write verification: a sent request is not proof the state changed.

function classifyResult({ before, after }) {
  if (after === null || after === undefined) return 'UNKNOWN';
  if (before.state === 'MISSING' && after.state !== 'MISSING') return 'COMPLETED';
  if (after.state === before.state) return 'NO_CHANGE';
  return 'CHANGED';
}

module.exports = { classifyResult };
