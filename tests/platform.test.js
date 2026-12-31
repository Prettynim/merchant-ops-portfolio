const test = require('node:test');
const assert = require('node:assert/strict');
const { Ledger } = require('../src/ledger');
const { checkStorefront } = require('../src/storefront-check');
const { planStepChain } = require('../src/step-chain');

test('ledger records and filters writes', () => {
  const ledger = new Ledger();
  ledger.record({ merchantId: 'm1', stepId: 'indexing' });
  assert.equal(ledger.forMerchant('m1').length, 1);
});
test('fast probe result skips the browser check', async () => {
  let browserRan = false;
  const result = await checkStorefront({ id: 's1' }, {
    probe: async () => 'present',
    browserCheck: async () => { browserRan = true; return 'present'; },
  });
  assert.equal(result.source, 'probe');
  assert.equal(browserRan, false);
});
test('unclear probe falls back to browser check', async () => {
  const result = await checkStorefront({ id: 's1' }, {
    probe: async () => 'unclear',
    browserCheck: async () => 'absent',
  });
  assert.equal(result.source, 'browser');
});
test('step chain excludes expensive rebuilds and triggered steps', () => {
  const plan = planStepChain([
    { id: 'b', order: 2, state: 'MISSING', everTriggered: false },
    { id: 'a', order: 1, state: 'MISSING', everTriggered: false },
    { id: 'rebuild', order: 3, state: 'MISSING', everTriggered: false, expensiveRebuild: true },
    { id: 'done', order: 0, state: 'MISSING', everTriggered: true },
  ]);
  assert.deepEqual(plan.map((s) => s.id), ['a', 'b']);
});
