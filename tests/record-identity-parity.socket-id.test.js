'use strict';

// record-identity-parity (3), maintainer 2026-11-28: on the multitenant path a
// bad `_id` sent over the socket gets the collection's API v1 rule; single
// site's socket keeps it as given (the known difference the ruling confirms).
//
// Each shape is sent through the shipping socket handlers (dbAdd) twice over
// the same recording storage: unbound under the single tenancy mode (single
// site) and bound to a tenant under the multitenant mode. The multitenant
// answer is compared with what the v1 code itself does with the same `_id`:
// lib/api/shared/objectid-validation.js (profile, device status, food,
// activity) and the v1 treatments/entries `_id` form (the step's v1 plan).
// The single-site arm is compared with v1 too and recorded as differing
// wherever the ruling says it does, so the comparison is shown to fail.
// In-process creates (food, activity `stored-or-new`) are checked the same way.
//
// Synthetic values only.

const assert = require('node:assert/strict');
const { ObjectId } = require('mongodb');
const { context, withRules } = require('./fixtures/socket-forwarding/recording-context');
// The rules follow the backend: the multitenant arm writes with the PostgreSQL
// rules, single site with MongoDB's.
const postgresRules = require('../lib/storage/postgres-write-rules');
const { createHandlers } = require('../lib/server/socket-write-handlers');
const objectIdValidation = require('../lib/api/shared/objectid-validation');
const writeIntent = require('../lib/storage/write-intent');
const scope = require('../lib/storage/tenant-scope');
const srvDates = require('../lib/server/srv-dates');

const A = '10000000-0000-4000-8000-0000000000a9';
const grants = { read: true, write: true, write_treatment: true };
const HEX = '5f41abcdef00000000009a01';
const UUID = '0f8fad5b-d9cb-469f-a165-70867728950e';

const SHAPES = [
  ['absent', undefined],
  ['null', null],
  ['24-hex', HEX],
  ['24-hex upper case', HEX.toUpperCase()],
  ['custom string', 'synthetic-custom-id'],
  ['UUID', UUID],
  ['number', 12345],
  ['empty string', '']
];

const DOCS = {
  entries: () => ({ type: 'sgv', sgv: 120, date: 1780000000000, dateString: '2026-05-28T20:26:40.000Z' }),
  treatments: () => ({ eventType: 'Note', created_at: '2026-11-06T00:00:00.000Z', notes: 'synthetic' }),
  devicestatus: () => ({ device: 'synthetic', created_at: '2026-11-06T00:00:00.000Z' }),
  profile: () => ({ defaultProfile: 'A', startDate: '2026-11-06T00:00:00.000Z', store: { A: { dia: 4 } } }),
  food: () => ({ type: 'food', category: 'synthetic', name: 'a food', carbs: 10 }),
  activity: () => ({ created_at: '2026-11-06T00:00:00.000Z', steps: 2 })
};

function clocked (fn) {
  let floor = 0;
  return srvDates.withAllocator({ tenant: A, active: true, next: now => (floor = Math.max(now, floor + 1)) }, fn);
}

function withShape (collection, id) {
  const doc = DOCS[collection]();
  if (id !== undefined) doc._id = id;
  return doc;
}

// One outcome class from a socket reply and what was stored.
//   refused         a refusal slot, nothing stored
//   objectid:<hex>  stored under that ObjectId
//   server          stored under an id the server assigned (no _id sent on)
//   kept:<value>    stored under the value as sent
// plus the identifier the record was stored with.
function socketOutcome (reply, stored, sent) {
  if (Array.isArray(reply) && reply[0] && reply[0].refused) {
    assert.equal(stored.length, 0, 'a refusal stores nothing');
    assert.equal(reply[0].refused.status, 400);
    assert.deepEqual(reply[0].refused.rules, [{ rule: 'objectid-format', field: '_id' }]);
    return { id: 'refused' };
  }
  assert.equal(stored.length, 1, 'one record stored: ' + JSON.stringify(reply));
  const id = stored[0]._id;
  const out = { id: id instanceof ObjectId ? 'objectid:' + id.toHexString()
    : typeof id === 'string' && /^generated-/.test(id) ? 'server' : 'kept:' + JSON.stringify(id) };
  if (stored[0].identifier !== undefined && stored[0].identifier !== sent.identifier) out.identifier = stored[0].identifier;
  return out;
}

// What API v1 does with the same `_id`, from v1's own code.
function v1Outcome (collection, id) {
  if (collection === 'entries' || collection === 'treatments') {
    const doc = withShape('treatments', id);
    // The v1 treatments plan applies the `treatment-uuid` form (entries share it, Q-N).
    const planned = writeIntent.forCollection(() => { throw new Error('no storage at plan'); }, 'treatments', 'v1/internal'
      , { env: { uuidHandling: true } }).plan({ op: 'create', form: 'batch', docs: [doc] });
    const formed = planned.docs ? planned.docs[0] : doc;
    const out = { id: formed._id instanceof ObjectId ? 'objectid:' + formed._id.toHexString() : formed._id === undefined ? 'server' : 'kept:' + JSON.stringify(formed._id) };
    if (formed.identifier !== undefined) out.identifier = formed.identifier;
    return out;
  }
  if (!objectIdValidation.isValidObjectId(id)) return { id: 'refused' };
  return { id: id === undefined || id === null ? 'server' : 'objectid:' + new ObjectId(id).toHexString() };
}

async function socketAdd (mode, collection, id) {
  const fixture = context();
  fixture.env.uuidHandling = true;
  if (mode === 'multitenant') fixture.ctx.storagePorts = withRules(fixture.ctx.storagePorts, postgresRules);
  const handlers = createHandlers({ ...fixture, authorizationFor: () => grants });
  const sent = withShape(collection, id);
  const add = () => new Promise(resolve => handlers.dbAdd({ collection, data: sent }, (...args) => resolve(args[0])));
  const reply = mode === 'multitenant' ? await scope.withTenant(A, () => clocked(add)) : await add();
  return socketOutcome(reply, fixture.collections[collection].documents, {});
}

describe('record-identity-parity: a bad _id over the socket gets the collection\'s v1 rule on the multitenant path', function () {
  let previous;
  before(function () { previous = scope.getTenancyMode(); });
  afterEach(function () { scope.setTenancyMode(previous); });

  for (const collection of Object.keys(DOCS)) {
    for (const [label, id] of SHAPES) {
      it(collection + ' ' + label + ': multitenant answers as v1; single site as recorded', async function () {
        const v1 = v1Outcome(collection, id);
        scope.setTenancyMode('multi');
        const multi = await socketAdd('multitenant', collection, id);
        assert.deepEqual(multi, v1, 'multitenant socket = v1');
        scope.setTenancyMode('single');
        const single = await socketAdd('single', collection, id);
        // The known difference (record-identity-parity, confirmed 2026-11-28):
        // single site's socket keeps a non-hex string or a number as given.
        const keeps = (typeof id === 'string' && id !== '' && !/^[0-9a-fA-F]{24}$/.test(id)) || typeof id === 'number';
        if (keeps) {
          assert.deepEqual(single, { id: 'kept:' + JSON.stringify(id) }, 'single site keeps it as given');
          assert.notDeepEqual(single, v1, 'the recorded difference from v1');
        }
      });
    }
  }

  for (const collection of ['food', 'activity']) {
    it(collection + ' in-process create: multitenant refuses an _id v1 refuses; single site keeps it', async function () {
      const storage = { findFiltered: async () => [], replaceFiltered: async () => ({ upsertedId: null, matchedCount: 0 }),
        bulkWrite: async () => ({}), deleteMany: async () => ({ deletedCount: 0 }) };
      scope.setTenancyMode('multi');
      const step = writeIntent.forCollection(storage, collection, 'v1/internal', { env: {}, rules: postgresRules });
      await assert.rejects(scope.withTenant(A, () => clocked(() => step.write({ op: 'create', docs: [withShape(collection, 'synthetic-custom-id')] }))),
        err => writeIntent.isIdRefused(err) && err.code === 'IDENTITY_UNSUPPORTED' && err.status === 400);
      const hex = withShape(collection, HEX);
      await scope.withTenant(A, () => clocked(() => step.write({ op: 'create', docs: [hex] }).catch(() => {})));
      assert(hex._id instanceof ObjectId && hex._id.toHexString() === HEX, 'a 24-hex _id is its ObjectId');
      scope.setTenancyMode('single');
      const kept = withShape(collection, 'synthetic-custom-id');
      await writeIntent.forCollection(storage, collection, 'v1/internal', { env: {} }).write({ op: 'create', docs: [kept] }).catch(() => {});
      assert.equal(kept._id, 'synthetic-custom-id', 'single site keeps it (control)');
    });
  }
});
