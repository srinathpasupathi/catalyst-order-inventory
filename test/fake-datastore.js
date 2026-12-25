'use strict';
// An in-memory stand-in for `new Datastore(app)`. It runs the ZCQL this project really sends, and
// copies the behaviour measured on a live project: integers come back as strings, UPDATE returns
// the changed rows, a repeated unique value is a DUPLICATE_VALUE error, a page is at most 300 rows.
// An UPDATE first finds its rows and writes them later, so a conditional UPDATE is not a lock here.
// `=` ignores case and a unique column does not, as measured live.
const UNIQUE = {
  Products: ['sku'],
  Orders: ['idempotency_hash', 'order_id'],
  OrderOutcomes: ['order_id'],
  StockLedger: ['op_key', 'slot_key'],
};

class FakeDatabase {
  constructor() {
    this.tables = { Products: [], Orders: [], OrderOutcomes: [], StockLedger: [] };
    this.nextRowId = 9007199254741000n; // Larger than a safe JavaScript integer, like the real ones
  }

  insert(name, row) {
    for (const column of UNIQUE[name]) {
      if (this.tables[name].some((r) => r[column] === row[column])) {
        throw { statusCode: 409, code: 'DUPLICATE_VALUE', message: `Duplicate value for ${column}` };
      }
    }
    const stored = { ROWID: String(this.nextRowId++) };
    for (const [k, v] of Object.entries(row)) stored[k] = typeof v === 'number' ? String(v) : v;
    this.tables[name].push(stored);
    return { ...stored };
  }

  async query(zcql, gate) {
    let m = /^SELECT (.+?) FROM (\w+) WHERE (.+?)(?: ORDER BY (\w+) (ASC|DESC))? LIMIT (\d+)$/.exec(zcql);
    if (m) {
      const [, columns, name, where, order, direction, limit] = m;
      if (Number(limit) > 300) throw { statusCode: 400, code: 'INVALID_QUERY', message: 'LIMIT over 300' };
      let rows = this.tables[name].filter(matcher(where));
      if (order) rows = [...rows].sort((a, b) => ((BigInt(a[order]) < BigInt(b[order])) === (direction === 'ASC') ? -1 : 1));
      const names = columns.split(', ');
      return rows.slice(0, Number(limit)).map((r) => ({
        [name]: Object.fromEntries(names.map((c) => [c, r[c] ?? null])),
      }));
    }
    m = /^UPDATE (\w+) SET (.+?) WHERE (.+)$/.exec(zcql);
    if (!m) throw new Error(`The fake does not understand: ${zcql}`);
    const [, name, sets, where] = m;
    const rows = this.tables[name].filter(matcher(where));
    await gate();
    for (const row of rows) {
      for (const part of sets.split(', ')) {
        const [, column, value] = /^(\w+) = (.+)$/.exec(part);
        row[column] = literal(value);
      }
    }
    return rows.map((r) => ({ [name]: { ...r } }));
  }
}

function literal(value) {
  if (/^'[^']*'$/.test(value)) return value.slice(1, -1);
  if (/^-?\d+$/.test(value)) return value;
  throw new Error(`Bad literal: ${value}`);
}

function matcher(where) {
  const parts = where.split(' AND ');
  if (parts.length > 5) throw new Error('ZCQL allows at most five WHERE conditions');
  const tests = parts.map((part) => {
    let m = /^(\w+) IN \((.+)\)$/.exec(part);
    if (m) {
      const [, column, values] = m;
      const allowed = values.split(', ').map(literal);
      return (r) => allowed.includes(r[column]);
    }
    m = /^(\w+) (=|<=|>) (.+)$/.exec(part);
    if (!m) throw new Error(`Bad condition: ${part}`);
    const [, column, op, raw] = m;
    const value = literal(raw);
    if (op === '=') return (r) => String(r[column]).toLowerCase() === value.toLowerCase();
    return op === '>' ? (r) => BigInt(r[column]) > BigInt(value) : (r) => BigInt(r[column]) <= BigInt(value);
  });
  return (row) => tests.every((t) => t(row));
}

// One process's connection. `gate` lets a test decide when each step happens, and `fault` returns
// what goes wrong with the nth call of this process:
//   'before'  the process dies before the call
//   'after'   the process dies after the call took effect
//   'resend'  the call takes effect twice, and the caller only sees the second answer
//   'lost'    the call takes effect, and the caller sees a network error
function connectFake(db, { gate = async () => {}, fault = () => null } = {}) {
  let calls = 0;
  let dead = false;
  const run = async (work) => {
    if (dead) throw new Error('process is dead');
    const kind = fault(calls++);
    await gate();
    if (kind === 'before') {
      dead = true;
      throw new Error('process died');
    }
    let result;
    let error;
    for (let i = 0; i < (kind === 'resend' ? 2 : 1); i += 1) {
      if (i) await gate();
      result = error = undefined;
      try {
        result = await work();
      } catch (err) {
        error = err;
      }
    }
    if (kind === 'after') {
      dead = true;
      throw new Error('process died');
    }
    await gate();
    if (kind === 'lost') throw { statusCode: 400, code: 'app/REQUEST_FAILURE', message: 'socket hang up' };
    if (error) throw error;
    return result;
  };
  return {
    calls: () => calls,
    isDead: () => dead,
    table: (name) => ({ insertRow: (row) => run(() => db.insert(name, row)) }),
    executeZCQLQuery: (zcql) => run(() => db.query(zcql, gate)),
  };
}

// Runs several async tasks with their steps mixed in an order chosen by the seed.
async function interleave(seed, start) {
  const random = mulberry32(seed);
  const waiting = [];
  const gate = () => new Promise((resolve) => waiting.push(resolve));
  let running = true;
  const all = Promise.allSettled(start(gate, random)).finally(() => {
    running = false;
  });
  while (running) {
    await new Promise((resolve) => setImmediate(resolve));
    if (waiting.length) waiting.splice(Math.floor(random() * waiting.length), 1)[0]();
  }
  return all;
}

function mulberry32(a) {
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

module.exports = { FakeDatabase, connectFake, interleave };
