// Two-stage storefront check: fast probe first, browser only when unclear.
async function checkStorefront(store, { probe, browserCheck, cache }) {
  const cached = cache?.get(store.id);
  if (cached && Date.now() - cached.at < 7 * 24 * 60 * 60 * 1000) return { ...cached, source: 'cache' };
  const fast = await probe(store);
  if (fast === 'present' || fast === 'absent') return { status: fast, source: 'probe', at: Date.now() };
  const full = await browserCheck(store);
  return { status: full, source: 'browser', at: Date.now() };
}
module.exports = { checkStorefront };
