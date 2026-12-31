// Guardrail rules for approval-gated remediation writes.

const DEFAULT_LIMITS = {
  writesPerHour: 15,
  merchantCooldownMs: 2 * 60 * 60 * 1000,
  stepCooldownMs: 6 * 60 * 60 * 1000,
};

function evaluateRetrigger({ step, approved, ledger, now = Date.now(), limits = DEFAULT_LIMITS }) {
  if (!approved) return { allowed: false, reason: 'human_approval_required' };
  if (step.state !== 'MISSING') return { allowed: false, reason: 'step_not_missing' };
  if (step.everTriggered) return { allowed: false, reason: 'already_triggered' };

  const recent = ledger.filter((entry) => now - entry.at < 60 * 60 * 1000);
  if (recent.length >= limits.writesPerHour) return { allowed: false, reason: 'hourly_write_cap' };

  const lastMerchant = ledger.filter((e) => e.merchantId === step.merchantId).at(-1);
  if (lastMerchant && now - lastMerchant.at < limits.merchantCooldownMs) {
    return { allowed: false, reason: 'merchant_cooldown' };
  }

  const lastStep = ledger.filter((e) => e.merchantId === step.merchantId && e.stepId === step.id).at(-1);
  if (lastStep && now - lastStep.at < limits.stepCooldownMs) {
    return { allowed: false, reason: 'step_cooldown' };
  }

  return { allowed: true, reason: 'ok' };
}

module.exports = { evaluateRetrigger, DEFAULT_LIMITS };
