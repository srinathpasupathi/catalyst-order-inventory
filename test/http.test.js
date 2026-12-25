'use strict';
const { test, mock } = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { FakeDatabase, connectFake, interleave } = require('./fake-datastore.js');
const { createStore } = require('../functions/orders_api/lib/store.js');
const { createHandler } = require('../functions/orders_api/lib/http.js');

// Expected failures are logged by the code. Keep them out of the test output.
mock.method(console, 'error', () => {});

const KEY = 'test-only-key';

function api({ env = { ORDER_API_KEY: KEY }, db = new FakeDatabase(), fault, gate } = {}) {
  let connections = 0;
  const connect = async () => {
    connections += 1;
    return createStore(connectFake(db, { fault, gate }));
  };
  const handler = createHandler({ connect, env, sleep: async () => {} });
  const call = async (method, url, { body, headers = {}, apiKey = KEY } = {}) => {
    const raw = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))];
    const req = Object.assign(Readable.from(raw), {
      method,
      url,
      headers: { ...(apiKey ? { 'x-api-key': apiKey } : {}), ...headers },
    });
    const res = { writeHead: (status, h) => Object.assign(res, { status, headers: h }), end: (b) => (res.body = JSON.parse(b)) };
    await handler(req, res);
    return res;
  };
  return { call, connections: () => connections };
}

const idem = (value) => ({ 'idempotency-key': value });

test('the whole path over HTTP', async () => {
  const { call } = api();
  assert.equal((await call('POST', '/products', { body: { sku: 'mug', name: 'Mug' } })).status, 201);
  assert.equal((await call('POST', '/products', { body: { sku: 'mug', name: 'Mug' } })).status, 200);
  assert.equal((await call('POST', '/products', { body: { sku: 'mug', name: 'Other' } })).status, 409);

  for (let i = 0; i < 2; i += 1) {
    const r = await call('POST', '/products/mug/restock', { headers: idem('delivery-1'), body: { quantity: 3 } });
    assert.equal(r.body.available, 3);
  }
  const order = { lines: [{ sku: 'mug', quantity: 1 }, { sku: 'mug', quantity: 1 }] };
  const made = await call('POST', '/orders', { headers: idem('basket-01'), body: order });
  assert.equal(made.status, 201);
  assert.deepEqual(made.body.lines, [{ sku: 'mug', quantity: 2 }]);
  assert.equal((await call('POST', '/orders', { headers: idem('basket-01'), body: order })).status, 200);

  const refused = await call('POST', '/orders', { headers: idem('basket-02'), body: order });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error.code, 'OUT_OF_STOCK');

  const id = made.body.order_id;
  assert.equal((await call('GET', `/orders/${id}`)).body.status, 'RESERVED');
  assert.equal((await call('POST', `/orders/${id}/confirm`)).body.status, 'CONFIRMED');
  assert.equal((await call('POST', `/orders/${id}/cancel`)).status, 409);
  assert.equal((await call('GET', '/products/mug')).body.available, 1);
});

test('no key, a wrong key, or no configured key: refused before touching Catalyst', async () => {
  const a = api();
  assert.equal((await a.call('GET', '/products/mug', { apiKey: null })).status, 401);
  assert.equal((await a.call('GET', '/products/mug', { apiKey: 'wrong' })).status, 401);
  assert.equal(a.connections(), 0);
  for (const env of [{}, { ORDER_API_KEY: 'replace-me' }]) {
    const b = api({ env });
    assert.equal((await b.call('GET', '/products/mug', { apiKey: 'replace-me' })).status, 500);
    assert.equal(b.connections(), 0);
  }
});

test('bad input never reaches Catalyst', async () => {
  const { call, connections } = api();
  const bad = [
    [{ lines: [{ sku: "x' OR '1'='1", quantity: 1 }] }, 400],
    [{ lines: [{ sku: 'mug', quantity: 0 }] }, 400],
    [{ lines: [{ sku: 'mug', quantity: 1.5 }] }, 400],
    [{ lines: [{ sku: 'mug', quantity: '1' }] }, 400],
    [{ lines: [null] }, 400],
    [{ lines: [] }, 400],
    [{ lines: Array.from({ length: 11 }, (_, i) => ({ sku: `s${i}`, quantity: 1 })) }, 400],
    ['{not json', 400],
    ['x'.repeat(20000), 413],
  ];
  for (const [body, status] of bad) {
    assert.equal((await call('POST', '/orders', { headers: idem('basket-01'), body })).status, status);
  }
  const good = { lines: [{ sku: 'mug', quantity: 1 }] };
  assert.equal((await call('POST', '/orders', { body: good })).status, 400);
  assert.equal((await call('GET', '/orders/not-an-id')).status, 404);
  assert.equal((await call('GET', '/orders')).status, 404);
  assert.equal((await call('GET', '/products/mug/restock/x')).status, 404);
  assert.equal(connections(), 0);
});

test('a sku has one spelling: capital letters are the same product', async () => {
  const { call } = api();
  assert.equal((await call('POST', '/products', { body: { sku: 'Mug', name: 'Mug' } })).body.sku, 'mug');
  assert.equal((await call('POST', '/products', { body: { sku: 'MUG', name: 'Mug' } })).status, 200);
  await call('POST', '/products/MUG/restock', { headers: idem('delivery-1'), body: { quantity: 3 } });
  const body = { lines: [{ sku: 'MUG', quantity: 1 }, { sku: 'mug', quantity: 1 }] };
  const made = await call('POST', '/orders', { headers: idem('basket-01'), body });
  assert.deepEqual(made.body.lines, [{ sku: 'mug', quantity: 2 }]);
  assert.equal((await call('GET', '/products/Mug')).body.available, 1);
});

test('buyers who spell the sku differently still cannot buy more than there is', async () => {
  for (let seed = 1; seed <= 40; seed += 1) {
    const db = new FakeDatabase();
    const { call } = api({ db });
    await call('POST', '/products', { body: { sku: 'mug', name: 'Mug' } });
    await call('POST', '/products/mug/restock', { headers: idem('delivery-1'), body: { quantity: 1 } });
    const results = await interleave(seed, (gate) =>
      ['mug', 'MUG', 'Mug', 'mUg'].map((sku, i) =>
        api({ db, gate }).call('POST', '/orders', { headers: idem(`basket-0${i}`), body: { lines: [{ sku, quantity: 1 }] } })
      )
    );
    assert.equal(results.filter((r) => r.value.status === 201).length, 1, `seed ${seed}`);
  }
});

test('too many calls at once becomes a 503 that asks for a retry', async () => {
  const handler = createHandler({
    connect: async () => { throw { statusCode: 429, code: 'TOO_MANY_REQUESTS', message: 'x' }; },
    env: { ORDER_API_KEY: KEY },
  });
  const res = { writeHead: (status, headers) => Object.assign(res, { status, headers }), end: () => {} };
  await handler({ method: 'GET', url: '/products/mug', headers: { 'x-api-key': KEY } }, res);
  assert.equal(res.status, 503);
  assert.equal(res.headers['Retry-After'], '2');
});

test('a failing Data Store gives a plain error without details', async () => {
  const { call } = api({ fault: () => 'lost' });
  const r = await call('GET', '/products/mug');
  assert.equal(r.status, 500);
  assert.ok(!JSON.stringify(r.body).includes('socket'));
});
