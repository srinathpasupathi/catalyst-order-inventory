'use strict';
const { AppError } = require('./errors.js');

const SKU = /^[A-Za-z0-9_-]{1,40}$/;
const ORDER_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const MAX_LINES = 10;
const MAX_QUANTITY = 1000000;

const bad = (message) => new AppError(400, 'BAD_REQUEST', message);

// Always lower case. In Data Store, `sku = 'MUG'` also finds `mug`, but a unique column takes both.
// With two spellings, two orders could each get the "next" number of the same product.
function sku(value) {
  if (typeof value !== 'string' || !SKU.test(value)) {
    throw bad('sku must be 1 to 40 letters, digits, hyphens or underscores.');
  }
  return value.toLowerCase();
}

function quantity(value) {
  if (!Number.isInteger(value) || value < 1 || value > MAX_QUANTITY) {
    throw bad(`quantity must be a whole number from 1 to ${MAX_QUANTITY}.`);
  }
  return value;
}

function orderId(value) {
  if (!ORDER_ID.test(value)) throw new AppError(404, 'NOT_FOUND', 'There is no order with this id.');
  return value;
}

function idempotencyKey(value) {
  if (typeof value !== 'string' || !/^[\x21-\x7e]{8,200}$/.test(value)) {
    throw bad('Send an Idempotency-Key header of 8 to 200 characters without spaces.');
  }
  return value;
}

function name(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 200) throw bad('name must be 1 to 200 characters.');
  return value.trim();
}

// Merges repeated SKUs and sorts them, so the same basket always gives the same request hash.
function lines(value) {
  if (!Array.isArray(value) || !value.length || value.length > MAX_LINES) {
    throw bad(`lines must have 1 to ${MAX_LINES} items.`);
  }
  const merged = new Map();
  for (const line of value) {
    const id = sku(line?.sku);
    merged.set(id, quantity((merged.get(id) || 0) + quantity(line.quantity)));
  }
  return [...merged].sort(([a], [b]) => (a < b ? -1 : 1)).map(([id, qty]) => ({ sku: id, quantity: qty }));
}

module.exports = { sku, quantity, orderId, idempotencyKey, name, lines };
