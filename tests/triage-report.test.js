const test = require('node:test');
const assert = require('node:assert/strict');
const { groupByOwner } = require('../src/triage');
const { dailyDelta } = require('../src/report');

test('groups by owner and never guesses one', () => {
  const groups = groupByOwner([
    { merchantId: 'merchant-001', problem: 'password_page' },
    { merchantId: 'merchant-002', problem: 'something_new' },
    { merchantId: 'merchant-003', problem: null },
  ]);
  assert.deepEqual(groups, { store_owner: ['merchant-001'], undecided: ['merchant-002'] });
});

test('a store that was not read is not counted as resolved', () => {
  const delta = dailyDelta({
    baseline: { date: '2026-01-01', stuck: ['a', 'b'] },
    today: { read: ['a', 'c'], stuck: ['c'] },
  });
  assert.deepEqual(delta, { comparedWith: '2026-01-01', added: ['c'], resolved: ['a'] });
});

test('no baseline reads UNKNOWN, not zero', () => {
  assert.equal(dailyDelta({ today: { read: [], stuck: [] } }).added, 'UNKNOWN');
});
