'use strict';
const assert = require('node:assert/strict');
const { FakeDatabase, connectFake } = require('./fake-datastore.js');
const { createStore } = require('../functions/orders_api/lib/store.js');
const { createOrders } = require('../functions/orders_api/lib/orders.js');
const { decide } = require('../functions/orders_api/lib/stock.js');

const HOLD = 15 * 60 * 1000;
const START = 1790000000000;
const sleep = async () => {};

async function shop(stock) {
  const db = new FakeDatabase();
  const clock = { now: START };
  const store = createStore(connectFake(db));
  for (const [sku, quantity] of Object.entries(stock)) {
    await store.insertProduct({ sku, name: sku });
    await decide(store, { opKey: `restock:${sku}`, sku, delta: quantity }, { sleep });
  }
  // Each call is a separate process with its own connection.
  const process = (options) => {
    const connection = connectFake(db, options);
    return { connection, orders: createOrders(createStore(connection), { now: () => clock.now, holdMs: HOLD, sleep }) };
  };
  const applied = (sku) => db.tables.StockLedger.filter((e) => e.sku === sku && e.op_result === 'applied');
  const available = (sku) => applied(sku).reduce((sum, e) => sum + Number(e.delta), 0);
  const status = (o) =>
    db.tables.OrderOutcomes.find((x) => x.order_id === o.order_id)?.outcome || (o.reserved === 'yes' ? 'RESERVED' : 'PENDING');
  return { db, clock, stock, process, applied, available, status, orders: process().orders };
}

// The rule everything else serves: stock on the shelf plus stock held or sold is what we started with.
function assertStockAddsUp({ db, stock, applied, available, status }, message = '') {
  for (const [sku, initial] of Object.entries(stock)) {
    // Every entry follows the one before it, and none goes below zero.
    let left = 0;
    applied(sku).sort((a, b) => a.seq - b.seq).forEach((entry, i) => {
      left += Number(entry.delta);
      assert.equal(Number(entry.seq), i + 1, `${sku} has a gap ${message}`);
      assert.equal(Number(entry.available_after), left, `${sku} has a wrong balance ${message}`);
      assert.ok(left >= 0, `${sku} went below zero ${message}`);
    });
    const taken = db.tables.Orders.filter((o) => ['RESERVED', 'CONFIRMED'].includes(status(o)))
      .flatMap((o) => JSON.parse(o.order_lines))
      .filter((l) => l.sku === sku)
      .reduce((sum, l) => sum + l.quantity, 0);
    assert.equal(available(sku) + taken, initial, `${sku} does not add up ${message}`);
  }
}

module.exports = { shop, assertStockAddsUp, HOLD, START, sleep };
