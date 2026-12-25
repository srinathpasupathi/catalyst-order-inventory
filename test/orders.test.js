'use strict';
const { test, mock } = require('node:test');
const assert = require('node:assert/strict');
const { decide } = require('../functions/orders_api/lib/stock.js');
const { createStore } = require('../functions/orders_api/lib/store.js');
const { connectFake } = require('./fake-datastore.js');
const { shop, assertStockAddsUp, HOLD } = require('./helpers.js');

// Expected failures are logged by the code. Keep them out of the test output.
mock.method(console, 'error', () => {});

const key = (n) => `idempotency-${n}`;
const lines = (sku, quantity) => [{ sku, quantity }];

test('reserve, confirm, and confirm again', async () => {
  const s = await shop({ mug: 5 });
  const { created, order } = await s.orders.create({ idempotencyKey: key(1), lines: lines('mug', 2) });
  assert.equal(created, true);
  assert.equal(order.status, 'RESERVED');
  assert.equal(s.available('mug'), 3);
  assert.equal((await s.orders.confirm(order.orderId)).status, 'CONFIRMED');
  assert.equal((await s.orders.confirm(order.orderId)).status, 'CONFIRMED');
  assertStockAddsUp(s);
});

test('the same key returns the same order and takes stock once', async () => {
  const s = await shop({ mug: 5 });
  const first = await s.orders.create({ idempotencyKey: key(1), lines: lines('mug', 2) });
  const again = await s.orders.create({ idempotencyKey: key(1), lines: lines('mug', 2) });
  assert.equal(again.created, false);
  assert.equal(again.order.orderId, first.order.orderId);
  assert.equal(s.available('mug'), 3);
  await assert.rejects(s.orders.create({ idempotencyKey: key(1), lines: lines('mug', 3) }), { code: 'KEY_REUSED' });
});

test('an order that cannot be filled completely takes nothing', async () => {
  const s = await shop({ mug: 5, tea: 1 });
  const { order } = await s.orders.create({
    idempotencyKey: key(1),
    lines: [...lines('mug', 2), ...lines('tea', 2)],
  });
  assert.equal(order.status, 'REJECTED');
  assert.equal(s.db.tables.Orders[0].settled, 'yes');
  assert.equal(s.available('mug'), 5);
  assert.equal(s.available('tea'), 1);
});

test('an unknown sku creates no order', async () => {
  const s = await shop({ mug: 5 });
  await assert.rejects(s.orders.create({ idempotencyKey: key(1), lines: lines('nope', 1) }), { code: 'UNKNOWN_SKU' });
  assert.equal(s.db.tables.Orders.length, 0);
});

test('cancelling gives stock back once, and a confirmed order cannot be cancelled', async () => {
  const s = await shop({ mug: 5 });
  const a = (await s.orders.create({ idempotencyKey: key(1), lines: lines('mug', 2) })).order;
  const b = (await s.orders.create({ idempotencyKey: key(2), lines: lines('mug', 1) })).order;
  assert.equal((await s.orders.cancel(a.orderId)).status, 'CANCELLED');
  assert.equal((await s.orders.cancel(a.orderId)).status, 'CANCELLED');
  await assert.rejects(s.orders.confirm(a.orderId), { code: 'NOT_CONFIRMABLE' });
  await s.orders.confirm(b.orderId);
  await assert.rejects(s.orders.cancel(b.orderId), { code: 'NOT_CANCELLABLE' });
  assert.equal(s.available('mug'), 4);
  assertStockAddsUp(s);
});

test('an order whose stock is not reserved yet cannot be confirmed', async () => {
  const s = await shop({ mug: 5 });
  await s.process({ fault: (n) => (n === 5 ? 'before' : null) })
    .orders.create({ idempotencyKey: key(1), lines: lines('mug', 2) })
    .catch(() => {});
  const { order_id: orderId } = s.db.tables.Orders[0];
  assert.equal((await s.orders.get(orderId)).status, 'PENDING');
  await assert.rejects(s.orders.confirm(orderId), { code: 'NOT_CONFIRMABLE' });
  assert.equal(s.db.tables.OrderOutcomes.length, 0);
});

test('an expired order cannot be confirmed, even before the job has run', async () => {
  const s = await shop({ mug: 5 });
  const { order } = await s.orders.create({ idempotencyKey: key(1), lines: lines('mug', 2) });
  s.clock.now += HOLD;
  await assert.rejects(s.orders.confirm(order.orderId), { code: 'NOT_CONFIRMABLE' });
  assert.equal((await s.orders.get(order.orderId)).status, 'EXPIRED');
  assert.equal(s.available('mug'), 5);
});

test('the sweep releases expired orders, leaves the rest, and pages through all of them', async () => {
  const s = await shop({ mug: 100 });
  for (let i = 0; i < 7; i += 1) await s.orders.create({ idempotencyKey: key(i), lines: lines('mug', 1) });
  const sold = (await s.orders.create({ idempotencyKey: key('sold'), lines: lines('mug', 1) })).order;
  await s.orders.confirm(sold.orderId);
  s.clock.now += HOLD;
  const fresh = (await s.orders.create({ idempotencyKey: key('new'), lines: lines('mug', 1) })).order;

  const totals = await s.orders.sweep({ pageSize: 3 });
  assert.deepEqual(totals, { expired: 7, repaired: 0, failed: 0, finished: true });
  assert.equal((await s.orders.get(sold.orderId)).status, 'CONFIRMED');
  assert.equal((await s.orders.get(fresh.orderId)).status, 'RESERVED');
  assert.equal(s.available('mug'), 98);
  assert.equal((await s.orders.sweep()).expired, 0);
});

test('the sweep stops when time runs out and continues on the next run', async () => {
  const s = await shop({ mug: 10 });
  for (let i = 0; i < 4; i += 1) await s.orders.create({ idempotencyKey: key(i), lines: lines('mug', 1) });
  s.clock.now += HOLD;
  let budget = 2;
  const first = await s.orders.sweep({ hasTime: () => budget-- > 0 });
  assert.equal(first.finished, false);
  assert.equal(first.expired, 2);
  assert.equal((await s.orders.sweep()).expired, 2);
  assert.equal(s.available('mug'), 10);
});

test('one broken order does not stop the sweep', async () => {
  const s = await shop({ mug: 10, tea: 10 });
  const broken = (await s.orders.create({ idempotencyKey: key(1), lines: lines('tea', 1) })).order;
  await s.orders.create({ idempotencyKey: key(2), lines: lines('mug', 1) });
  // Somebody edited the ledger by hand, so this entry no longer matches the order.
  s.db.tables.StockLedger.find((e) => e.op_key === `${broken.orderId}:reserve:0`).delta = '-5';
  s.clock.now += HOLD;
  const totals = await s.orders.sweep();
  assert.equal(totals.failed, 1);
  assert.equal(totals.expired, 1);
  assert.equal(s.available('mug'), 10);
});

test('a closed stock operation can never be applied later', async () => {
  const s = await shop({ mug: 5 });
  const store = createStore(connectFake(s.db));
  const op = { opKey: 'x:reserve:0', sku: 'mug', delta: -2 };
  assert.equal(await decide(store, op, { voidIt: true }), 'rejected');
  assert.equal(await decide(store, op), 'rejected');
  assert.equal(s.available('mug'), 5);
});

test('logs hold a code and a message, never the whole error', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const root = path.join(__dirname, '../functions/orders_api');
  const files = ['index.js', ...fs.readdirSync(path.join(root, 'lib')).map((f) => `lib/${f}`)];
  for (const file of [...files, '../release_expired/index.js']) {
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    for (const [call] of source.matchAll(/console\.\w+\(.*\);/g)) {
      assert.ok(!/\berr(or)?\s*[,)]|\|\| err\b/.test(call), `${file}: ${call}`);
    }
  }
});
