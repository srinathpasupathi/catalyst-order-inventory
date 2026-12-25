'use strict';
// The only file that talks to Catalyst. Every ZCQL string in the project is built here.
const { zcAuth } = require('@zcatalyst/auth');
const { Datastore } = require('@zcatalyst/datastore');

const PRODUCT = 'Products';
const ORDER = 'Orders';
const OUTCOME = 'OrderOutcomes';
const LEDGER = 'StockLedger';
const SAFE_TEXT = /^[A-Za-z0-9_:-]{1,150}$/;

// Values that reach ZCQL are ids, SKUs, statuses and numbers. Nothing else gets through.
function text(value) {
  if (typeof value !== 'string' || !SAFE_TEXT.test(value)) throw new Error('Unsafe value for ZCQL');
  return `'${value}'`;
}

function int(value) {
  if (!Number.isSafeInteger(value)) throw new Error('Unsafe number for ZCQL');
  return String(value);
}

const isDuplicate = (err) => Boolean(err) && err.code === 'DUPLICATE_VALUE';

// Data Store returns integers as strings, so they are converted here and nowhere else.
const toOrder = (r) => ({
  rowId: String(r.ROWID),
  orderId: r.order_id,
  requestHash: r.request_hash,
  lines: JSON.parse(r.order_lines),
  reserved: r.reserved === 'yes',
  settled: r.settled === 'yes',
  expiresAt: Number(r.expires_at),
});
const toEntry = (r) => ({
  opKey: r.op_key,
  sku: r.sku,
  seq: Number(r.seq),
  delta: Number(r.delta),
  available: Number(r.available_after),
  result: r.op_result,
});

const ORDER_COLUMNS = 'ROWID, order_id, request_hash, order_lines, reserved, settled, expires_at';
const LEDGER_COLUMNS = 'op_key, sku, seq, delta, available_after, op_result';

function createStore(datastore) {
  const query = async (table, zcql) => {
    const rows = await datastore.executeZCQLQuery(zcql);
    return (rows || []).map((row) => row[table]);
  };

  // true if this call inserted the row, false if the unique value was already there.
  // The SDK can resend a request after a socket error, so false does not prove that somebody
  // else inserted it. Callers read the row back and compare.
  const insertUnique = async (table, row) => {
    try {
      await datastore.table(table).insertRow(row);
      return true;
    } catch (err) {
      if (isDuplicate(err)) return false;
      throw err;
    }
  };

  const one = async (table, columns, where, convert) => {
    const rows = await query(table, `SELECT ${columns} FROM ${table} WHERE ${where} LIMIT 1`);
    return rows.length ? convert(rows[0]) : null;
  };

  return {
    insertProduct: ({ sku, name }) => insertUnique(PRODUCT, { sku, product_name: name }),
    getProduct: (sku) =>
      one(PRODUCT, 'sku, product_name', `sku = ${text(sku)}`, (r) => ({ sku: r.sku, name: r.product_name })),

    // The stock ledger. Both op_key and slot_key are unique, so this one insert decides two things:
    // the operation happens at most once, and only one operation takes the next place for the SKU.
    insertApplied: ({ opKey, sku, delta }, seq, available) =>
      insertUnique(LEDGER, {
        op_key: opKey, slot_key: `${sku}:${seq}`, sku, seq, delta, available_after: available, op_result: 'applied',
      }),
    // A refused operation takes no place (seq 0). Its op_key is used up, so it can never apply later.
    insertRejected: ({ opKey, sku, delta }) =>
      insertUnique(LEDGER, {
        op_key: opKey, slot_key: `rejected:${opKey}`, sku, seq: 0, delta, available_after: 0, op_result: 'rejected',
      }),
    getEntry: (opKey) => one(LEDGER, LEDGER_COLUMNS, `op_key = ${text(opKey)}`, toEntry),
    getLatestEntry: (sku) =>
      one(LEDGER, LEDGER_COLUMNS, `sku = ${text(sku)} AND op_result = 'applied' ORDER BY seq DESC`, toEntry),

    insertOrder: (o) =>
      insertUnique(ORDER, {
        idempotency_hash: o.idempotencyHash,
        order_id: o.orderId,
        request_hash: o.requestHash,
        order_lines: JSON.stringify(o.lines),
        reserved: 'no',
        settled: 'no',
        expires_at: o.expiresAt,
      }),
    getOrder: (orderId) => one(ORDER, ORDER_COLUMNS, `order_id = ${text(orderId)}`, toOrder),
    getOrderByKey: (hash) => one(ORDER, ORDER_COLUMNS, `idempotency_hash = ${text(hash)}`, toOrder),

    // How an order ended. order_id is unique here, so an order can only end once.
    insertOutcome: (orderId, outcome) => insertUnique(OUTCOME, { order_id: orderId, outcome }),
    getOutcome: (orderId) => one(OUTCOME, 'outcome', `order_id = ${text(orderId)}`, (r) => r.outcome),

    // These two flags only ever go from no to yes, so it does no harm if several callers set them.
    markReserved: async (orderId) => {
      await query(ORDER, `UPDATE ${ORDER} SET reserved = 'yes' WHERE order_id = ${text(orderId)}`);
    },
    markSettled: async (orderId) => {
      await query(ORDER, `UPDATE ${ORDER} SET settled = 'yes' WHERE order_id = ${text(orderId)}`);
    },
    // ROWID order is not the order of insertion. That is fine here: a missed order is found next time.
    listUnsettled: (now, afterRowId, limit) =>
      query(
        ORDER,
        `SELECT ${ORDER_COLUMNS} FROM ${ORDER} WHERE settled = 'no' AND expires_at <= ${int(now)} ` +
          `AND ROWID > ${rowId(afterRowId)} ORDER BY ROWID ASC LIMIT ${int(limit)}`
      ).then((rows) => rows.map(toOrder)),
  };
}

// ROWIDs can be larger than Number.MAX_SAFE_INTEGER, so they stay strings.
function rowId(value) {
  if (!/^\d{1,20}$/.test(value)) throw new Error('Unsafe ROWID for ZCQL');
  return value;
}

// Admin scope: callers are not Catalyst users. orders_api checks its API key before this runs,
// and release_expired runs as a job with no user at all.
// Always pass the app to the service class, so calls run with the scope you chose.
async function connect(requestOrContext) {
  const app = await zcAuth.init(requestOrContext, { scope: 'admin' });
  return createStore(new Datastore(app));
}

module.exports = { connect, createStore };
