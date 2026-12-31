// Run a merchant's missing steps in order after one approval.
// Expensive rebuild steps are never chained; they need their own approval.
function planStepChain(steps) {
  return steps
    .filter((s) => s.state === 'MISSING' && !s.everTriggered && !s.expensiveRebuild)
    .sort((a, b) => a.order - b.order);
}
module.exports = { planStepChain };
