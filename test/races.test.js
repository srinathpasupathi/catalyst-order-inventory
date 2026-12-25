'use strict';
// Interleaved, crashed, resent and lost calls. Every test ends with the same check: stock adds up.
const { test, mock } = require('node:test');
const assert = require('node:assert/strict');
const { connectFake, interleave } = require('./fake-datastore.js');
const { shop, assertStockAddsUp, HOLD } = require('./helpers.js');

// Expected failures are logged by the code. Keep them out of the test output.
mock.method(console, 'error', () => {});

const SEEDS = 150;
const key = (n) => `idempotency-${n}`;
const lines = (sku, quantity) => [{ sku, quantity }];

async function recover(s) {
  s.clock.now += HOLD;
  const totals = await s.orders.sweep();
  assert.equal(totals.failed, 0);
  assert.ok(!s.db.tables.Orders.some((o) => ['PENDING', 'RESERVED'].includes(s.status(o))));
  assert.ok(!s.db.tables.Orders.some((o) => o.settled !== 'yes'));
}

test('the fake does not treat a conditional UPDATE as a lock', async () => {
  const s = await shop({ mug: 3 });
  await s.orders.create({ idempotencyKey: key(1), lines: lines('mug', 1) });
  const zcql = "UPDATE Orders SET settled = 'yes' WHERE settled = 'no'";
  const results = await interleave(1, (gate) =>
    Array.from({ length: 20 }, () => connectFake(s.db, { gate }).executeZCQLQuery(zcql))
  );
  assert.ok(results.filter((r) => r.value.length === 1).length > 1);
});

test('twenty buyers at once, five mugs', async () => {
  for (let seed = 1; seed <= 40; seed += 1) {
    const s = await shop({ mug: 5 });
    const buy = (p, n) => p.orders.create({ idempotencyKey: key(n), lines: lines('mug', 1) });
    await interleave(seed, (gate) => Array.from({ length: 20 }, (_, n) => buy(s.process({ gate }), n)));
    assertStockAddsUp(s, `seed ${seed}`);
    for (let n = 0; n < 20; n += 1) await buy(s, n);
    assert.equal(s.db.tables.Orders.filter((o) => s.status(o) === 'RESERVED').length, 5, `seed ${seed}`);
    assertStockAddsUp(s, `seed ${seed}`);
  }
});

test('six buyers, three mugs: exactly three get one', async () => {
  for (let seed = 1; seed <= SEEDS; seed += 1) {
    const s = await shop({ mug: 3 });
    const results = await interleave(seed, (gate) =>
      [0, 1, 2, 3, 4, 5].map((n) => s.process({ gate }).orders.create({ idempotencyKey: key(n), lines: lines('mug', 1) }))
    );
    const states = results.filter((r) => r.status === 'fulfilled').map((r) => r.value.order.status);
    assertStockAddsUp(s, `seed ${seed}`);
    // A buyer may be told BUSY after many lost rounds. Retrying with the same key settles it.
    for (let n = 0; n < 6; n += 1) await s.orders.create({ idempotencyKey: key(n), lines: lines('mug', 1) });
    assert.ok(states.filter((x) => x === 'RESERVED').length <= 3);
    assert.equal(s.db.tables.Orders.filter((o) => s.status(o) === 'RESERVED').length, 3, `seed ${seed}`);
    assert.equal(s.available('mug'), 0);
    assertStockAddsUp(s, `seed ${seed}`);
  }
});

test('the same request sent four times at once makes one order', async () => {
  for (let seed = 1; seed <= SEEDS; seed += 1) {
    const s = await shop({ mug: 9 });
    const results = await interleave(seed, (gate) =>
      [0, 1, 2, 3].map(() => s.process({ gate }).orders.create({ idempotencyKey: key(1), lines: lines('mug', 2) }))
    );
    const done = results.filter((r) => r.status === 'fulfilled').map((r) => r.value);
    assert.equal(s.db.tables.Orders.length, 1);
    assert.equal(new Set(done.map((r) => r.order.orderId)).size, 1);
    assert.ok(done.filter((r) => r.created).length <= 1);
    assert.equal(s.available('mug'), 7, `seed ${seed}`);
  }
});

test('confirm, cancel and expiry race for one order: one outcome, stock adds up', async () => {
  const seen = new Set();
  for (let seed = 1; seed <= SEEDS; seed += 1) {
    const s = await shop({ mug: 5, tea: 5 });
    const basket = [...lines('mug', 2), ...lines('tea', 1)];
    const { order } = await s.orders.create({ idempotencyKey: key(1), lines: basket });
    await interleave(seed, (gate) => {
      const confirm = s.process({ gate }).orders.confirm(order.orderId);
      const cancel = s.process({ gate }).orders.cancel(order.orderId);
      const sweep = gate().then(() => {
        s.clock.now += HOLD;
        return s.process({ gate }).orders.sweep();
      });
      return [confirm, cancel, sweep];
    });
    await recover(s);
    seen.add((await s.orders.get(order.orderId)).status);
    assertStockAddsUp(s, `seed ${seed}`);
  }
  assert.deepEqual([...seen].sort(), ['CANCELLED', 'CONFIRMED', 'EXPIRED']);
});

test('expiry overtakes a slow create: the create cannot take stock afterwards', async () => {
  const seen = new Set();
  for (let seed = 1; seed <= SEEDS; seed += 1) {
    const s = await shop({ mug: 5, tea: 5 });
    await interleave(seed, (gate, random) => {
      const create = s.process({ gate }).orders.create({
        idempotencyKey: key(1),
        lines: [...lines('mug', 2), ...lines('tea', 1)],
      });
      const sweep = (async () => {
        for (let i = random() * 25; i > 0; i -= 1) await gate();
        s.clock.now += HOLD;
        return s.process({ gate }).orders.sweep();
      })();
      return [create, sweep];
    });
    await recover(s);
    for (const o of s.db.tables.Orders) seen.add(s.status(o));
    assertStockAddsUp(s, `seed ${seed}`);
  }
  assert.ok(seen.has('EXPIRED'));
});

const flows = {
  create: async (s, p) => p.create({ idempotencyKey: key(1), lines: [...lines('mug', 2), ...lines('tea', 1)] }),
  'create without enough stock': async (s, p) =>
    p.create({ idempotencyKey: key(1), lines: [...lines('mug', 2), ...lines('tea', 99)] }),
  cancel: async (s, p) => p.cancel(s.orderId),
  confirm: async (s, p) => p.confirm(s.orderId),
  sweep: async (s, p) => {
    s.clock.now += HOLD;
    return p.sweep();
  },
};

for (const [name, flow] of Object.entries(flows)) {
  const prepare = async () => {
    const s = await shop({ mug: 5, tea: 5 });
    if (!name.startsWith('create')) {
      const basket = [...lines('mug', 1), ...lines('tea', 2)];
      s.orderId = (await s.orders.create({ idempotencyKey: key('old'), lines: basket })).order.orderId;
    }
    return s;
  };

  test(`${name}: the process dies at every possible step`, async () => {
    for (const kind of ['before', 'after']) {
      for (let step = 0; ; step += 1) {
        const s = await prepare();
        const p = s.process({ fault: (n) => (n === step ? kind : null) });
        await flow(s, p.orders).catch(() => {});
        if (!p.connection.isDead()) break;
        // Other customers carry on with the same products before anything is repaired.
        await s.orders.create({ idempotencyKey: key('other'), lines: [...lines('mug', 1), ...lines('tea', 1)] });
        await recover(s);
        assertStockAddsUp(s, `${kind} step ${step}`);
      }
    }
  });

  test(`${name}: any call can be resent, or its answer lost`, async () => {
    for (const kind of ['resend', 'lost']) {
      for (let step = 0; ; step += 1) {
        for (let seed = 1; seed <= 6; seed += 1) {
          const s = await prepare();
          await interleave(seed, (gate) => {
            const p = s.process({ gate, fault: (n) => (n === step ? kind : null) });
            const other = s.process({ gate });
            return [
              flow(s, p.orders),
              other.orders.create({ idempotencyKey: key('other'), lines: [...lines('mug', 1), ...lines('tea', 1)] }),
            ];
          });
          await recover(s);
          assertStockAddsUp(s, `${kind} step ${step} seed ${seed}`);
        }
        const probe = await prepare();
        const p = probe.process();
        await flow(probe, p.orders).catch(() => {});
        if (step > p.connection.calls() + 5) break;
      }
    }
  });
}

test('a client retry finishes an order whose first attempt died', async () => {
  for (let step = 0; ; step += 1) {
    const s = await shop({ mug: 5, tea: 5 });
    const request = { idempotencyKey: key(1), lines: [...lines('mug', 2), ...lines('tea', 1)] };
    const p = s.process({ fault: (n) => (n === step ? 'after' : null) });
    await p.orders.create(request).catch(() => {});
    if (!p.connection.isDead()) break;
    const { order } = await s.orders.create(request);
    assert.equal(order.status, 'RESERVED', `step ${step}`);
    assert.equal(s.available('mug'), 3);
    assert.equal(s.available('tea'), 4);
  }
});
