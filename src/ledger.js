// Persistent-style write ledger (in-memory sample).
class Ledger {
  constructor() { this.entries = []; }
  record(entry) { this.entries.push({ at: Date.now(), ...entry }); return entry; }
  forMerchant(id) { return this.entries.filter((e) => e.merchantId === id); }
  recent(windowMs, now = Date.now()) { return this.entries.filter((e) => now - e.at < windowMs); }
}
module.exports = { Ledger };
