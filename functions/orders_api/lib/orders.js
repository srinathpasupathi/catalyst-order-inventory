'use strict';
// Order state machine:
//
//   PENDING -> RESERVED -> CONFIRMED
//      |          |-----> CANCELLED
//      |          `-----> EXPIRED
//      |----> REJECTED (not enough stock)
//      |----> CANCELLED
//      `----> EXPIRED
//
// REJECTED, CONFIRMED, CANCELLED and EXPIRED are outcomes. An order gets one by inserting a row
// with its id into a unique column, so only the first of several competing outcomes counts.
// Stock goes back after that, and then the order is marked as settled. If the process dies in
// between, the job finds the order still unsettled after its expiry time and finishes.
const crypto = require('node:crypto');
const { AppError } = require('./errors.js');
const { decide } = require('./stock.js');

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

function createOrders(store, { now = Date.now, holdMs = 15 * 60 * 1000, sleep, newId = crypto.randomUUID } = {}) {
  const options = sleep ? { sleep } : {};
  const reserveOp = (order, i) => ({
    opKey: `${order.orderId}:reserve:${i}`,
    sku: order.lines[i].sku,
    delta: -order.lines[i].quantity,
  });
  const releaseOp = (order, i) => ({
    opKey: `${order.orderId}:release:${i}`,
    sku: order.lines[i].sku,
    delta: order.lines[i].quantity,
  });

  // The outcome is read after the order row, so a finished order never looks open.
  async function withStatus(order) {
    const outcome = await store.getOutcome(order.orderId);
    return { ...order, outcome, status: outcome || (order.reserved ? 'RESERVED' : 'PENDING') };
  }

  async function mustGet(orderId) {
    const order = await store.getOrder(orderId);
    if (!order) throw new AppError(404, 'NOT_FOUND', 'There is no order with this id.');
    return withStatus(order);
  }

  // Gives back whatever the order took. Safe to run many times and from several processes.
  async function release(order) {
    for (let i = 0; i < order.lines.length; i += 1) {
      // Close the reservation first, so a slow process cannot take the stock after this.
      const reserved = await decide(store, reserveOp(order, i), { ...options, voidIt: true });
      if (reserved === 'applied') await decide(store, releaseOp(order, i), options);
    }
  }

  // Ends the order with this outcome, unless it already has one. Returns the order as it ended.
  async function finish(order, outcome) {
    if (!order.outcome) await store.insertOutcome(order.orderId, outcome);
    const ended = await mustGet(order.orderId);
    if (!ended.outcome) throw new Error('The outcome was inserted but cannot be read');
    if (!ended.settled) {
      if (ended.outcome !== 'CONFIRMED') await release(ended);
      await store.markSettled(ended.orderId);
    }
    return ended;
  }

  // Takes a PENDING order forward. Used for new orders and for retries of half-finished ones.
  async function advance(order) {
    if (order.status !== 'PENDING') return order;
    if (order.expiresAt <= now()) return finish(order, 'EXPIRED');
    for (let i = 0; i < order.lines.length; i += 1) {
      const result = await decide(store, reserveOp(order, i), options);
      if (result === 'rejected') return finish(order, 'REJECTED');
    }
    await store.markReserved(order.orderId);
    return mustGet(order.orderId);
  }

  return {
    async create({ idempotencyKey, lines }) {
      const idempotencyHash = sha256(idempotencyKey);
      const requestHash = sha256(JSON.stringify(lines));
      let order = await store.getOrderByKey(idempotencyHash);
      const isRetry = Boolean(order);
      const orderId = newId();
      if (!order) {
        for (const { sku } of lines) {
          if (!(await store.getProduct(sku))) throw new AppError(404, 'UNKNOWN_SKU', `There is no product ${sku}.`);
        }
        await store.insertOrder({ idempotencyHash, requestHash, orderId, lines, expiresAt: now() + holdMs });
        order = await store.getOrderByKey(idempotencyHash);
        if (!order) throw new Error('Order was inserted but cannot be read');
      }
      if (order.requestHash !== requestHash) {
        throw new AppError(422, 'KEY_REUSED', 'This Idempotency-Key was already used for a different order.');
      }
      // The order id tells us whose row it is, even if the insert was resent.
      return { created: !isRetry && order.orderId === orderId, order: await advance(await withStatus(order)) };
    },

    get: mustGet,

    async confirm(orderId) {
      let order = await mustGet(orderId);
      if (!order.outcome) {
        if (order.expiresAt <= now()) order = await finish(order, 'EXPIRED');
        else if (order.reserved) order = await finish(order, 'CONFIRMED');
      }
      if (order.status === 'CONFIRMED') return order;
      throw new AppError(409, 'NOT_CONFIRMABLE', `The order is ${order.status} and cannot be confirmed.`);
    },

    async cancel(orderId) {
      const order = await finish(await mustGet(orderId), 'CANCELLED');
      if (order.status === 'CANCELLED') return order;
      throw new AppError(409, 'NOT_CANCELLABLE', `The order is ${order.status} and cannot be cancelled.`);
    },

    // Called by the job. One bad order is counted and skipped so it cannot block the others.
    async sweep({ hasTime = () => true, pageSize = 100 } = {}) {
      const totals = { expired: 0, repaired: 0, failed: 0, finished: true };
      const cutoff = now();
      let after = '0';
      for (;;) {
        const page = await store.listUnsettled(cutoff, after, pageSize);
        for (const order of page) {
          if (!hasTime()) return { ...totals, finished: false };
          try {
            const before = await withStatus(order);
            const ended = await finish(before, 'EXPIRED');
            // "Repaired" had already ended, but its process stopped before the stock was settled.
            totals[!before.outcome && ended.outcome === 'EXPIRED' ? 'expired' : 'repaired'] += 1;
          } catch (err) {
            totals.failed += 1;
            console.error('could not settle order', order.orderId, err.code || '', err.message);
          }
        }
        if (page.length < pageSize) return totals;
        after = page[page.length - 1].rowId;
      }
    },
  };
}

module.exports = { createOrders, sha256 };
