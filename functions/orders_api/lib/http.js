'use strict';
const crypto = require('node:crypto');
const { AppError } = require('./errors.js');
const { createOrders, sha256 } = require('./orders.js');
const { decide } = require('./stock.js');
const validate = require('./validate.js');

const MAX_BODY = 16 * 1024;

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

function checkApiKey(req, expected) {
  if (!expected || expected === 'replace-me') throw new Error('ORDER_API_KEY is not set');
  const given = req.headers['x-api-key'];
  const digest = (value) => crypto.createHash('sha256').update(value).digest();
  if (typeof given !== 'string' || !crypto.timingSafeEqual(digest(given), digest(expected))) {
    throw new AppError(401, 'UNAUTHORIZED', 'Send a valid x-api-key header.');
  }
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new AppError(413, 'TOO_LARGE', 'The request body is too large.');
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  } catch {
    // Falls through to the same error.
  }
  throw new AppError(400, 'BAD_REQUEST', 'Send a JSON object.');
}

const showProduct = async (store, p) => ({
  sku: p.sku,
  name: p.name,
  available: (await store.getLatestEntry(p.sku))?.available ?? 0,
});
const showOrder = (o) => ({
  order_id: o.orderId,
  status: o.status,
  lines: o.lines,
  expires_at: new Date(o.expiresAt).toISOString(),
});

function createHandler({ connect, env = process.env, now, sleep }) {
  return async (req, res) => {
    try {
      checkApiKey(req, env.ORDER_API_KEY);
      const path = new URL(req.url, 'http://localhost').pathname;
      const [root, id, action, extra] = path.split('/').filter(Boolean);
      const route = `${req.method} ${root}${id ? '/:id' : ''}${action ? `/${action}` : ''}${extra ? '/?' : ''}`;
      const key = () => validate.idempotencyKey(req.headers['idempotency-key']);
      const holdMinutes = Number(env.HOLD_MINUTES || 15);
      if (!(holdMinutes > 0)) throw new Error('HOLD_MINUTES must be a positive number');
      const open = async () => {
        const store = await connect(req);
        return { store, orders: createOrders(store, { now, sleep, holdMs: Math.round(holdMinutes * 60000) }) };
      };

      switch (route) {
        case 'POST orders': {
          const input = { idempotencyKey: key(), lines: validate.lines((await readJson(req)).lines) };
          const { created, order } = await (await open()).orders.create(input);
          if (order.status === 'REJECTED') {
            return send(res, 409, {
              error: { code: 'OUT_OF_STOCK', message: 'There is not enough stock for this order.' },
              order: showOrder(order),
            });
          }
          return send(res, created ? 201 : 200, showOrder(order));
        }
        case 'GET orders/:id': {
          const orderId = validate.orderId(id);
          return send(res, 200, showOrder(await (await open()).orders.get(orderId)));
        }
        case 'POST orders/:id/confirm': {
          const orderId = validate.orderId(id);
          return send(res, 200, showOrder(await (await open()).orders.confirm(orderId)));
        }
        case 'POST orders/:id/cancel': {
          const orderId = validate.orderId(id);
          return send(res, 200, showOrder(await (await open()).orders.cancel(orderId)));
        }
        case 'POST products': {
          const body = await readJson(req);
          const input = { sku: validate.sku(body.sku), name: validate.name(body.name) };
          const { store } = await open();
          const inserted = await store.insertProduct(input);
          const product = await store.getProduct(input.sku);
          if (product.name !== input.name) {
            throw new AppError(409, 'SKU_EXISTS', 'This sku already exists with a different name.');
          }
          return send(res, inserted ? 201 : 200, await showProduct(store, product));
        }
        case 'GET products/:id': {
          const sku = validate.sku(id);
          const { store } = await open();
          const product = await store.getProduct(sku);
          if (!product) throw new AppError(404, 'UNKNOWN_SKU', `There is no product ${sku}.`);
          return send(res, 200, await showProduct(store, product));
        }
        case 'POST products/:id/restock': {
          const sku = validate.sku(id);
          const opKey = `restock:${sha256(key())}`;
          const delta = validate.quantity((await readJson(req)).quantity);
          const { store } = await open();
          const product = await store.getProduct(sku);
          if (!product) throw new AppError(404, 'UNKNOWN_SKU', `There is no product ${sku}.`);
          await decide(store, { opKey, sku, delta }, sleep ? { sleep } : {});
          return send(res, 200, await showProduct(store, product));
        }
        default:
          throw new AppError(404, 'NO_ROUTE', 'There is nothing at this address.');
      }
    } catch (err) {
      if (err instanceof AppError) {
        const headers = err.status === 503 ? { 'Retry-After': '2' } : {};
        return send(res, err.status, { error: { code: err.code, message: err.message } }, headers);
      }
      console.error('request failed', err?.code || '', err?.statusCode || '', err?.message || '');
      // Data Store refused the call because too many run at once. The same request can be sent again.
      if (err?.statusCode === 429) {
        return send(res, 503, { error: { code: 'BUSY', message: 'Too busy right now. Send the same request again.' } }, { 'Retry-After': '2' });
      }
      return send(res, 500, { error: { code: 'INTERNAL', message: 'Something went wrong. It is safe to retry.' } });
    }
  };
}

module.exports = { createHandler };
