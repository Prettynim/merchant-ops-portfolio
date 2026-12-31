const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluateRetrigger } = require('../src/guardrails');
const { classifyResult } = require('../src/result-check');

const step = { id: 'indexing', merchantId: 'merchant-001', state: 'MISSING', everTriggered: false };

test('requires human approval', () => {
  assert.equal(evaluateRetrigger({ step, approved: false, ledger: [] }).reason, 'human_approval_required');
});

test('refuses a step that was already triggered', () => {
  const result = evaluateRetrigger({ step: { ...step, everTriggered: true }, approved: true, ledger: [] });
  assert.equal(result.reason, 'already_triggered');
});

test('allows a missing, never-triggered step after approval', () => {
  assert.equal(evaluateRetrigger({ step, approved: true, ledger: [] }).allowed, true);
});

test('unreadable verification result is UNKNOWN, never failure', () => {
  assert.equal(classifyResult({ before: { state: 'MISSING' }, after: null }), 'UNKNOWN');
});

test('verified state change is COMPLETED', () => {
  assert.equal(classifyResult({ before: { state: 'MISSING' }, after: { state: 'RUNNING' } }), 'COMPLETED');
});
