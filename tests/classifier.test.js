const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyMerchant } = require('../src/classifier');
const { buildDailyReport } = require('../src/report');

test('blocked on merchant routes to merchant review', () => {
  assert.equal(classifyMerchant({ state: 'BLOCKED_ON_MERCHANT' }).owner, 'merchant');
});
test('missing state is UNKNOWN, not failure', () => {
  assert.equal(classifyMerchant({}).bucket, 'UNKNOWN');
});
test('daily report names its baseline', () => {
  const r = buildDailyReport({ date: '2026-12-30', baselineDate: '2026-12-29', merchants: [{ state: 'HEALTHY' }] });
  assert.equal(r.baselineDate, '2026-12-29');
  assert.equal(r.counts.HEALTHY, 1);
});
