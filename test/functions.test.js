'use strict';
// Checks against the installed SDK, and that the two copies of lib/ match.
const { test, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

// Expected failures are logged by the code. Keep them out of the test output.
mock.method(console, 'error', () => {});

const root = path.join(__dirname, '../functions');

test('both functions carry the same lib/ (run `npm run sync` if this fails)', () => {
  const files = fs.readdirSync(path.join(root, 'orders_api/lib')).sort();
  assert.deepEqual(fs.readdirSync(path.join(root, 'release_expired/lib')).sort(), files);
  for (const file of files) {
    const [a, b] = ['orders_api', 'release_expired'].map((f) => fs.readFileSync(path.join(root, f, 'lib', file), 'utf8'));
    assert.equal(a, b, file);
  }
});

const headers = {
  'x-zc-projectid': '1',
  'x-zc-project-key': '1',
  'x-zc-environment': 'Development',
  'x-zc-admin-cred-type': 'token',
  'x-zc-admin-cred-token': 'fake',
  'x-zc-user-type': 'admin',
};

// Points the real SDK at a local server.
async function withServer(handler, run) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const before = process.env.X_ZOHO_CATALYST_CONSOLE_URL;
  process.env.X_ZOHO_CATALYST_CONSOLE_URL = `http://127.0.0.1:${server.address().port}`;
  try {
    return await run();
  } finally {
    if (before === undefined) delete process.env.X_ZOHO_CATALYST_CONSOLE_URL;
    else process.env.X_ZOHO_CATALYST_CONSOLE_URL = before;
    server.closeAllConnections();
    server.close();
  }
}

test('the installed SDK resends an insert after a socket error, and the ledger copes', async () => {
  const { connect } = require('../functions/orders_api/lib/store.js');
  const { decide } = require('../functions/orders_api/lib/stock.js');
  const inserts = [];
  const entry = { op_key: 'a:reserve:0', sku: 'mug', seq: '1', delta: '4', available_after: '4', op_result: 'applied' };
  await withServer(
    (req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const reply = (status, data) => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ status: status === 200 ? 'success' : 'failure', data }));
        };
        if (body.includes('SELECT')) return reply(200, inserts.length ? [{ StockLedger: entry }] : []);
        inserts.push(body);
        if (inserts.length === 1) return req.socket.destroy(); // Saved, but the answer is lost
        return reply(409, { error_code: 'DUPLICATE_VALUE', message: 'x' });
      });
    },
    async () => {
      const store = await connect({ headers });
      const op = { opKey: 'a:reserve:0', sku: 'mug', delta: 4 };
      assert.equal(await decide(store, op, { sleep: async () => {} }), 'applied');
    }
  );
  assert.equal(inserts.length, 2);
  assert.equal(inserts[0], inserts[1]);
});

test('a duplicate reported by the installed SDK becomes `false`', async () => {
  const { connect } = require('../functions/orders_api/lib/store.js');
  await withServer(
    (req, res) => {
      req.resume();
      res.writeHead(409, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'failure', data: { error_code: 'DUPLICATE_VALUE', message: 'x' } }));
    },
    async () => {
      const store = await connect({ headers });
      assert.equal(await store.insertProduct({ sku: 'mug', name: 'Mug' }), false);
    }
  );
});

test('the job closes its context as failed when Catalyst cannot be reached', async () => {
  const job = require('../functions/release_expired/index.js');
  const closed = [];
  await job({}, {
    catalystHeaders: {},
    getRemainingExecutionTimeMs: () => '900000',
    closeWithSuccess: () => closed.push('success'),
    closeWithFailure: () => closed.push('failure'),
  });
  assert.deepEqual(closed, ['failure']);
});
