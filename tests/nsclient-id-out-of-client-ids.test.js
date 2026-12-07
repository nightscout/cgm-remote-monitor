'use strict';

// nsclient-id-out-of-client-ids and nsclient-id-resend-removed (maintainer,
// 2026-11-28): on the multitenant path NSCLIENT_ID is not a resend key. An
// AndroidAPS-2.8-shaped re-send over the socket (treatments, device status,
// profile) and an API v1 treatment are matched by their collection's ordinary
// key; the field is stored as sent. Single site keeps the NSCLIENT_ID match
// (a differential: the same step, the same records, the two bindings).
//
// The storage is an in-memory collection answering the step's reads with a
// small evaluator of the storage interface's filter AST, so the outcome
// follows from the key the step chose. Synthetic values only.

const assert = require('node:assert/strict');
const { ObjectId } = require('mongodb');
const scope = require('../lib/storage/tenant-scope');
const writeIntent = require('../lib/storage/write-intent');
const fallbackKey = require('../lib/server/treatment-fallback-key');
const srvDates = require('../lib/server/srv-dates');
// The rules follow the backend: the multitenant binding writes with the
// PostgreSQL rules, single site with MongoDB's (the step's default).
const postgresRules = require('../lib/storage/postgres-write-rules');

const A = '11111111-1111-4111-8111-111111111111';
const T = '2021-06-01T10:00:00.000Z';
const MOVED = '2021-06-02T16:00:00.000Z';
const STORED_ID = new ObjectId('5f00000000000000000000a1');

function absent (value) { return value === undefined || value === null; }

function test (node, doc) {
  const value = doc[node.field];
  switch (node.op) {
    case 'and': return node.nodes.every(n => test(n, doc));
    case 'or': return node.nodes.some(n => test(n, doc));
    case 'eq': return absent(node.value) ? absent(value) : String(value) === String(node.value);
    case 'ne': return absent(node.value) ? !absent(value) : String(value) !== String(node.value);
    case 'in': return node.value.some(v => absent(v) ? absent(value) : String(v) === String(value));
    case 'nottype': return !(node.value === 'array' && Array.isArray(value));
    case 'gte': return value >= node.value;
    case 'gt': return value > node.value;
    case 'lte': return value <= node.value;
    case 'lt': return value < node.value;
    default: throw new Error('evaluator: no op ' + node.op);
  }
}

// The storage interface as the socket's rules use it: every read is recorded
// with its filter, and answered from `records`.
function memory (records) {
  const reads = [];
  const inserted = [];
  const storage = {
    findFiltered: async function (ast) {
      reads.push(ast);
      return records.filter(doc => !ast || test(ast, doc)).map(doc => Object.assign({}, doc));
    },
    insertOne: async function (doc) {
      if (absent(doc._id)) doc._id = new ObjectId();
      inserted.push(Object.assign({}, doc));
      return doc._id;
    },
    updateMany: async function () { return { acknowledged: true, matchedCount: 1 }; },
    replaceFiltered: async function () { return { acknowledged: true, matchedCount: 1 }; }
  };
  return { storage, reads, inserted };
}

function readsNsclientId (ast) {
  return JSON.stringify(ast).indexOf('"NSCLIENT_ID"') !== -1;
}

// The stored AndroidAPS 2.8 record, and its verbatim and moved re-sends.
const CASES = {
  treatments: {
    stored: { _id: STORED_ID, eventType: 'Correction Bolus', insulin: 1, created_at: T, NSCLIENT_ID: 'nsc-1', srvCreated: 1, srvModified: 1 },
    resend: { eventType: 'Correction Bolus', insulin: 1, created_at: T, NSCLIENT_ID: 'nsc-1' },
    moved: { eventType: 'Correction Bolus', insulin: 1, created_at: MOVED, NSCLIENT_ID: 'nsc-1' },
    matched: 'unchanged'
  },
  devicestatus: {
    stored: { _id: STORED_ID, device: 'synthetic', created_at: T, NSCLIENT_ID: 'nsc-2', srvCreated: 1, srvModified: 1 },
    resend: { device: 'synthetic', created_at: T, NSCLIENT_ID: 'nsc-2' },
    moved: { device: 'synthetic', created_at: MOVED, NSCLIENT_ID: 'nsc-2' },
    matched: 'unchanged'
  },
  profile: {
    stored: { _id: STORED_ID, defaultProfile: 'A', startDate: T, created_at: T, NSCLIENT_ID: 'nsc-3', srvCreated: 1, srvModified: 1 },
    resend: { defaultProfile: 'A', startDate: T, created_at: T, NSCLIENT_ID: 'nsc-3' },
    moved: { defaultProfile: 'A', startDate: MOVED, created_at: MOVED, NSCLIENT_ID: 'nsc-3' },
    matched: 'replaced'
  }
};

async function socketAdd (collection, sent, binding) {
  const store = memory([CASES[collection].stored]);
  const step = writeIntent.forCollection(store.storage, collection, 'socket', binding === 'multitenant' ? { env: { }, rules: postgresRules } : { env: { } });
  const run = () => step.write({ op: 'create', docs: [Object.assign({}, sent)] });
  // Multitenant writes stamp from the tenant's database clock; a counter stands in.
  let floor = 0;
  const clocked = () => srvDates.withAllocator({ tenant: A, active: true, next: now => (floor = Math.max(now, floor + 1)) }, run);
  const result = binding === 'multitenant' ? await scope.withTenant(A, clocked) : await run();
  return { item: result.items[0], reads: store.reads, inserted: store.inserted };
}

describe('nsclient-id-out-of-client-ids: NSCLIENT_ID is not a resend key on the multitenant path', function () {
  let previous;
  before(function () { previous = scope.getTenancyMode(); });
  afterEach(function () { scope.setTenancyMode(previous); });

  for (const collection of Object.keys(CASES)) {
    const c = CASES[collection];

    it(collection + ' socket dbAdd: single site matches the verbatim re-send by NSCLIENT_ID (control)', async function () {
      scope.setTenancyMode('single');
      const { item, reads } = await socketAdd(collection, c.resend, 'single');
      assert.equal(item.outcome, c.matched);
      assert.equal(String(item._id), String(STORED_ID));
      assert(readsNsclientId(reads[0]), 'the exact match reads NSCLIENT_ID');
      // The moved re-send still finds the record by NSCLIENT_ID alone.
      const moved = await socketAdd(collection, c.moved, 'single');
      assert.equal(moved.item.outcome, c.matched);
      assert.equal(String(moved.item._id), String(STORED_ID));
    });

    it(collection + ' socket dbAdd: multitenant matches the verbatim re-send by the ordinary key, never NSCLIENT_ID', async function () {
      scope.setTenancyMode('multi');
      const { item, reads } = await socketAdd(collection, c.resend, 'multitenant');
      assert.equal(item.outcome, c.matched);
      assert.equal(String(item._id), String(STORED_ID));
      assert(reads.length > 0);
      assert(!reads.some(readsNsclientId), 'no read names NSCLIENT_ID: ' + JSON.stringify(reads));
    });

    it(collection + ' socket dbAdd: multitenant stores the moved re-send again, with NSCLIENT_ID as sent', async function () {
      scope.setTenancyMode('multi');
      const { item, reads, inserted } = await socketAdd(collection, c.moved, 'multitenant');
      assert.equal(item.outcome, 'inserted');
      assert.notEqual(String(item._id), String(STORED_ID));
      assert(!reads.some(readsNsclientId));
      assert.equal(inserted.length, 1);
      assert.equal(inserted[0].NSCLIENT_ID, c.moved.NSCLIENT_ID, 'the field is stored unchanged');
    });
  }

  it('the v1 treatment fallback key: single site keys on NSCLIENT_ID, multitenant on time, type and amounts', function () {
    const sent = { eventType: 'Correction Bolus', insulin: 1, NSCLIENT_ID: 'nsc-1' };
    scope.setTenancyMode('single');
    const single = fallbackKey.fallbackQuery(sent, T, { withAmounts: true });
    assert.deepEqual(single.NSCLIENT_ID, { $eq: 'nsc-1' });
    assert.equal(single.insulin, undefined, 'a client identity replaces the amounts');
    scope.setTenancyMode('multi');
    const multi = scope.withTenant(A, () => fallbackKey.fallbackQuery(sent, T, { withAmounts: true, clientIds: postgresRules.clientIds() }));
    assert.equal(multi.NSCLIENT_ID, undefined);
    assert.deepEqual(multi.insulin, { $eq: 1 });
    assert.deepEqual(multi.carbs, { $eq: null });
    assert.deepEqual(multi.syncIdentifier, { $in: [null, ''], $not: { $type: 'array' } });
    assert.deepEqual(scope.withTenant(A, () => postgresRules.clientIds()), ['syncIdentifier', 'id', 'uuid']);
  });

  it('accepted by the ruling: a multitenant write without client ids may match a stored AndroidAPS 2.8 record', function () {
    const stored = CASES.treatments.stored;
    scope.setTenancyMode('single');
    const single = require('../lib/server/storage-reads').toFilter(
      fallbackKey.fallbackQuery({ eventType: stored.eventType, insulin: 1 }, T, { withAmounts: true }));
    assert.equal(test(single, stored), false, 'single site: a record with NSCLIENT_ID is not taken');
    scope.setTenancyMode('multi');
    const multi = scope.withTenant(A, () => require('../lib/server/storage-reads').toFilter(
      fallbackKey.fallbackQuery({ eventType: stored.eventType, insulin: 1 }, T, { withAmounts: true, clientIds: postgresRules.clientIds() })));
    assert.equal(test(multi, stored), true, 'multitenant: the same time, type and amounts match');
  });
});
