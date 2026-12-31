// Group stuck stores by who has to act, so nobody hunts through a flat list.

const OWNERS = {
  password_page: 'store_owner',
  missing_widget: 'engineering',
  indexing_failed: 'engineering',
  awaiting_review: 'reviewer',
};

function groupByOwner(stores) {
  const groups = {};
  for (const store of stores) {
    if (!store.problem) continue;
    // A problem with no rule is left undecided rather than guessed.
    const owner = OWNERS[store.problem] ?? 'undecided';
    (groups[owner] ??= []).push(store.merchantId);
  }
  return groups;
}

module.exports = { groupByOwner, OWNERS };
