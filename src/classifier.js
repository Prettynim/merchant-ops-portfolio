// Classify a merchant's onboarding state into an operator action.
function classifyMerchant(merchant) {
  if (!merchant || !merchant.state) return { bucket: 'UNKNOWN', owner: 'operations', nextStep: 'recheck_state' };
  switch (merchant.state) {
    case 'HEALTHY': return { bucket: 'HEALTHY', owner: 'none', nextStep: null };
    case 'PROCESSING': return { bucket: 'IN_PROGRESS', owner: 'platform', nextStep: 'wait_and_recheck' };
    case 'BLOCKED_ON_MERCHANT': return { bucket: 'BLOCKED', owner: 'merchant', nextStep: 'merchant_review' };
    case 'BLOCKED_ON_SAFETY': return { bucket: 'BLOCKED', owner: 'safety', nextStep: 'safety_review' };
    case 'MISSING_STEP': return { bucket: 'STUCK', owner: 'operations', nextStep: 'review_retrigger' };
    default: return { bucket: 'UNKNOWN', owner: 'operations', nextStep: 'recheck_state' };
  }
}
module.exports = { classifyMerchant };
