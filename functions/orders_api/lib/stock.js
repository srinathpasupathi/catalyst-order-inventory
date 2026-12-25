'use strict';
// Applies a stock change exactly once, without transactions.
//
// Stock is a ledger. Every change is one row that takes the next number for its SKU and says how
// much is left after it. The number and the operation are both unique columns, so one insert
// decides everything: two buyers cannot both be entry 8 of "mug", and one order cannot be
// entered twice. There is no second write that a crash could separate from the first.
//
// Do not replace this with a conditional UPDATE: it is not a lock. Use an insert into a unique column.
const { AppError } = require('./errors.js');

const ATTEMPTS = 12;
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Returns 'applied' or 'rejected'. Safe to call again with the same opKey, from any process.
// `voidIt` closes an operation that must not happen any more: it returns 'applied' if it was
// too late, and otherwise 'rejected' for good.
async function decide(store, op, { voidIt = false, sleep = defaultSleep } = {}) {
  let lastError;
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    if (attempt > 0) await sleep(Math.random() * Math.min(20 * 2 ** attempt, 800));
    try {
      const result = await tryDecide(store, op, voidIt);
      if (result) return result;
    } catch (err) {
      if (err instanceof AppError) throw err;
      // The insert may or may not have landed. The next pass reads the ledger and finds out.
      lastError = err;
    }
  }
  if (lastError) console.error('stock operation gave up', op.opKey, lastError.code || '', lastError.message);
  throw new AppError(503, 'BUSY', 'Could not update stock right now. Send the same request again.');
}

async function tryDecide(store, op, voidIt) {
  const entry = await store.getEntry(op.opKey);
  if (entry) {
    if (entry.sku !== op.sku || entry.delta !== op.delta) {
      throw new AppError(422, 'KEY_REUSED', 'This key was already used for a different request.');
    }
    return entry.result;
  }
  if (voidIt) return (await store.insertRejected(op)) ? 'rejected' : null;

  const latest = (await store.getLatestEntry(op.sku)) || { seq: 0, available: 0 };
  const available = latest.available + op.delta;
  if (available < 0) return (await store.insertRejected(op)) ? 'rejected' : null;
  // If this read was out of date, the number is already taken and the insert fails.
  return (await store.insertApplied(op, latest.seq + 1, available)) ? 'applied' : null;
}

module.exports = { decide };
