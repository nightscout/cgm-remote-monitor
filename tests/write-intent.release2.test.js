'use strict';

const withPorts = require('./fixtures/storage-ports');

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { ObjectId } = require('mongodb');

const writeIntent = require('../lib/storage/write-intent');
const MongoCollection = require('../lib/api3/storage/mongoCollection');
const MongoCachedCollection = require('../lib/api3/storage/mongoCachedCollection');

// WC-STEP-PATCH release 2 (write-contract Q-A, Q-U; Q9 decided 2026-10-30)
// over a live mongod. Every write by filter is resolved to the _ids it will
// touch inside the write step, written as {filter AND _id in ids}, and named
// in WriteResult.removed / .updated; API v3's cache hears exactly those
// records; over RESOLVE_CAP the write keeps its plain filter and is unnamed
// (null), and the cache reloads. A record that starts to match while a write
// by filter runs is not reached by it (the one behaviour change Q-A decided).
//
// Skipped without a database, like tests/api3.storage.filter-semantics.test.js.
// Synthetic values only.

const mongoUrl = process.env.CUSTOMCONNSTR_mongo;
const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

(mongoUrl ? describe : describe.skip)('write(intent) release 2: writes by filter resolved to _ids', function ( ) {
  this.timeout(30000);
  const physical = 'wir2_' + randomUUID().replace(/-/g, '');
  let client, db, raw, bus, events;

  const v1Ctx = ( ) => (withPorts({ store: { collection: name => db.collection(name), db, ensureIndexes: ( ) => { } }, bus }));
  function v1Storage (logical, source) {
    return new MongoCollection(v1Ctx(), { }, physical, logical, [ ], { source: source || 'v1/internal' });
  }
  // API v3's storage as lib/api3/generic/collection.js builds it: the cached
  // wrapper over MongoCollection, with a cache for the collection.
  function v3Storage (logical) {
    const ctx = Object.assign(v1Ctx(), {
      cache: { treatments: [ ], entries: [ ], devicestatus: [ ] },
      ddata: { processRawDataForRuntime: docs => docs }
    });
    return new MongoCachedCollection(ctx, { }, logical, new MongoCollection(ctx, { }, physical, logical, [ ]));
  }
  const updates = ( ) => events.filter(e => e.op === 'update' || e.op === 'remove');
  // A missing name (undefined, null) compares as no names, so a write left
  // unnamed fails on the assertion, not here.
  const hex = ids => (Array.isArray(ids) ? ids : [ ]).map(id => String(id)).sort();

  before(async function ( ) {
    const { MongoClient } = require('mongodb');
    client = new MongoClient(mongoUrl);
    await client.connect();
    db = client.db();
    raw = db.collection(physical);
  });

  beforeEach(async function ( ) {
    await raw.deleteMany({ });
    bus = new EventEmitter();
    events = [ ];
    bus.on('data-update', e => events.push(e));
  });

  after(async function ( ) {
    try { if (raw) await raw.drop(); } finally { if (client) await client.close(); }
  });

  it('the resolve cap is the fixed constant 1,000', function ( ) {
    assert.equal(writeIntent.RESOLVE_CAP, 1000);
  });

  describe('removed / updated: three states, never collapsed', function ( ) {
    const step = (name, source) => writeIntent.forCollectionResolved(source === 'v3' ? v3Storage(name) : v1Storage(name, source)
      , name, source, { env: { } });

    it('absent: a write that neither removes nor updates by filter', async function ( ) {
      const written = await step('entries', 'socket').write({ op: 'create', docs: [{ type: 'sgv', sgv: 100, date: 1 }] });
      assert.equal(Object.prototype.hasOwnProperty.call(written, 'removed'), false);
      assert.equal(Object.prototype.hasOwnProperty.call(written, 'updated'), false);
    });

    it('[ ]: it tried and reached none (a delete and an update that match nothing)', async function ( ) {
      const removedNone = await step('treatments', 'v1/internal').write({ op: 'delete', target: { filter: { enteredBy: 'r2-none' } } });
      assert.deepStrictEqual(removedNone.removed, [ ]);
      assert.notStrictEqual(removedNone.removed, null);
      const s = step('treatments', 'socket');
      const updatedNone = await s.write(s.plan({ op: 'update', form: 'merge', target: { _id: new ObjectId().toHexString() }, fields: { notes: 'x' } }));
      assert.deepStrictEqual(updatedNone.updated, [ ]);
      assert.notStrictEqual(updatedNone.updated, null);
    });

    it('null: unnamed over the cap; it never collapses into [ ], and the cache reloads for it', async function ( ) {
      const docs = [ ];
      for (let i = 0; i <= writeIntent.RESOLVE_CAP; i += 1) docs.push({ type: 'sgv', device: 'r2-states', date: i });
      await raw.insertMany(docs);
      const written = await step('entries', 'v1/internal').write({ op: 'delete', target: { filter: { device: 'r2-states' } } });
      assert.strictEqual(written.removed, null);
      // the v1 modules' cache removal keeps them apart: null reloads, [ ] removes nothing
      const idForms = require('../lib/server/object-id-forms');
      assert.strictEqual(idForms.namedCacheRemoval(null, undefined, 1001), undefined);
      assert.deepStrictEqual(idForms.namedCacheRemoval([ ], undefined, 0), [ ]);
    });

    it('a socket remove by an identifier over the cap answers null, not an empty list', async function ( ) {
      const docs = [ ];
      for (let i = 0; i <= writeIntent.RESOLVE_CAP; i += 1) docs.push({ eventType: 'Note', identifier: 'r2-shared' });
      await raw.insertMany(docs);
      const written = await step('treatments', 'socket').write({ op: 'delete', target: { identifier: 'r2-shared' } });
      assert.strictEqual(written.removed, null);
      assert.equal(await raw.countDocuments({ }), 0);
    });
  });

  describe('items[0]._id: set only when a one-record write reached exactly one', function ( ) {
    it('a v3 PATCH whose record is gone by the write reaches none: items[0]._id unset, updated [ ]', async function ( ) {
      const { insertedId } = await raw.insertOne({ identifier: 'r2-gone', eventType: 'Note', notes: 'a' });
      const storage = v3Storage('treatments');
      const resolveOne = storage.resolveOne;
      storage.resolveOne = async function (...args) {
        const ids = await resolveOne.apply(this, args);
        await raw.deleteOne({ _id: insertedId }); // gone between the resolve and the write
        return ids;
      };
      const written = await writeIntent.forCollectionResolved(storage, 'treatments', 'v3', { env: { } })
        .write({ op: 'patch', docs: [{ notes: 'b' }], target: { identifier: 'r2-gone', stored: { identifier: 'r2-gone', notes: 'a' } } });
      assert.equal(written.items[0].outcome, 'not-found');
      assert.equal(written.items[0]._id, null);
      assert.deepStrictEqual(written.updated, [ ]);
      assert.deepEqual(updates(), [ ]);
    });

    it('a v3 DELETE of an identifier that names nothing: items[0]._id unset, removed [ ]', async function ( ) {
      const written = await writeIntent.forCollectionResolved(v3Storage('treatments'), 'treatments', 'v3', { env: { } })
        .write({ op: 'delete', form: 'permanent', target: { identifier: 'r2-nothing' } });
      assert.equal(written.items[0].outcome, 'not-found');
      assert.equal(written.items[0]._id, null);
      assert.deepStrictEqual(written.removed, [ ]);
    });

    it('a v3 DELETE (marked) whose record is gone by the write: nothing named, items[0]._id unset', async function ( ) {
      const { insertedId } = await raw.insertOne({ identifier: 'r2-gone-mark', eventType: 'Note' });
      const storage = v3Storage('treatments');
      const resolveEveryForm = storage.resolveEveryForm;
      storage.resolveEveryForm = async function (...args) {
        const ids = await resolveEveryForm.apply(this, args);
        await raw.deleteOne({ _id: insertedId });
        return ids;
      };
      const written = await writeIntent.forCollectionResolved(storage, 'treatments', 'v3', { env: { } })
        .write({ op: 'delete', form: 'mark', target: { identifier: 'r2-gone-mark' } });
      assert.equal(written.items[0].outcome, 'not-found');
      assert.equal(written.items[0]._id, null);
      assert.deepStrictEqual(written.removed, [ ]);
      assert.deepEqual(updates(), [ ]);
    });
  });

  // TREATMENTS_V1.create.forms.prebolus answers with the stored record's _id
  // (reply 'stored-id', -4e 2026-10-31; it was 'upserted-id', which named a
  // record only when it inserted one). A preBolus record that matches a stored
  // one by created_at + eventType, with no identifier, is named.
  describe('API v1 treatments preBolus: the derived record that matched a stored one', function ( ) {
    function treatments ( ) {
      const ctx = Object.assign(v1Ctx(), { ddata: { processRawDataForRuntime: d => JSON.parse(JSON.stringify(d)) }
        , purifier: { purifyObject: ( ) => { } } });
      return require('../lib/server/treatments')({ treatments_collection: physical }, ctx);
    }
    const T = '2026-10-31T10:00:00.000Z';
    const DERIVED = '2026-10-31T10:15:00.000Z';

    it('is named by its stored _id in the WriteResult', async function ( ) {
      const { insertedId } = await raw.insertOne({ eventType: 'Meal Bolus', created_at: DERIVED, carbs: 5 });
      const written = await writeIntent.forCollectionResolved(v1Storage('treatments'), 'treatments', 'v1/internal', { env: { } })
        .write({ op: 'create', form: 'prebolus', docs: [{ eventType: 'Meal Bolus', created_at: DERIVED, carbs: 30 }] });
      assert.equal(written.items.length, 1);
      assert.equal(written.items[0].outcome, 'replaced');
      assert.equal(String(written.items[0]._id), String(insertedId));
    });

    it('a v1 create with a preBolus: one reply slot per sent item, and the cache hears the derived record by its stored _id', async function ( ) {
      const { insertedId } = await raw.insertOne({ eventType: 'Meal Bolus', created_at: DERIVED, carbs: 5 });
      const api = treatments();
      const reply = await new Promise((resolve, reject) => api.create([{ eventType: 'Meal Bolus', created_at: T, insulin: 2
        , carbs: 30, preBolus: 15 }], (err, r) => (err ? reject(err) : resolve(r))));
      assert.equal(reply.length, 1, 'one slot per sent item (BF-219)');
      assert.equal(await raw.countDocuments({ created_at: DERIVED }), 1, 'the derived record replaced the stored one');
      const announced = [ ].concat(...events.filter(e => e.op === 'update').map(e => e.changes));
      const derived = announced.find(d => d.created_at === DERIVED);
      assert.ok(derived, 'the derived record is announced');
      assert.equal(String(derived._id), String(insertedId), 'by the stored _id');
    });
  });

  describe('API v1 delete by query', function ( ) {
    it('names exactly the records it removed and leaves the others', async function ( ) {
      const { insertedIds } = await raw.insertMany([
        { eventType: 'Note', enteredBy: 'r2-a', created_at: '2026-10-31T10:00:00.000Z' },
        { eventType: 'Note', enteredBy: 'r2-a', created_at: '2026-10-31T10:05:00.000Z' },
        { eventType: 'Note', enteredBy: 'r2-b', created_at: '2026-10-31T10:10:00.000Z' }
      ]);
      const written = await writeIntent.forCollectionResolved(v1Storage('treatments'), 'treatments', 'v1/internal', { env: { } })
        .write({ op: 'delete', target: { filter: { enteredBy: 'r2-a' } } });
      assert.deepEqual(hex(written.removed), hex([insertedIds[0], insertedIds[1]]));
      assert.equal(written.adapter.deletedCount, 2);
      assert.equal(written.items[0].outcome, 'deleted');
      assert.deepEqual((await raw.find({ }).toArray()).map(d => d.enteredBy), ['r2-b']);
    });

    it('a delete that matches nothing names nothing (no cache reload)', async function ( ) {
      await raw.insertOne({ eventType: 'Note', enteredBy: 'r2-b' });
      const written = await writeIntent.forCollectionResolved(v1Storage('entries'), 'entries', 'v1/internal', { env: { } })
        .write({ op: 'delete', target: { filter: { enteredBy: 'r2-none' } } });
      assert.deepEqual(written.removed, [ ]);
      assert.equal(written.adapter.deletedCount, 0);
      assert.equal(written.items[0].outcome, 'not-found');
    });

    it('a record inserted between the resolve and the delete is not deleted, and not named (Q-A)', async function ( ) {
      const { insertedId } = await raw.insertOne({ eventType: 'Note', enteredBy: 'r2-race' });
      const storage = v1Storage('treatments');
      const findFiltered = storage.findFiltered;
      let late;
      storage.findFiltered = async function (...args) {
        const found = await findFiltered.apply(this, args);
        // after the resolve read, before the write: a matching insert
        if (!late) late = (await raw.insertOne({ eventType: 'Note', enteredBy: 'r2-race', late: true })).insertedId;
        return found;
      };
      const written = await writeIntent.forCollectionResolved(storage, 'treatments', 'v1/internal', { env: { } })
        .write({ op: 'delete', target: { filter: { enteredBy: 'r2-race' } } });
      assert.deepEqual(hex(written.removed), hex([insertedId]));
      assert.equal(written.adapter.deletedCount, 1);
      const left = await raw.find({ }).toArray();
      assert.deepEqual(left.map(d => String(d._id)), [String(late)]);
    });

    it('over the resolve cap: the plain filter, every match deleted, unnamed (null), so the cache reloads', async function ( ) {
      const docs = [ ];
      for (let i = 0; i <= writeIntent.RESOLVE_CAP; i += 1) docs.push({ type: 'sgv', sgv: 100, device: 'r2-cap', date: i });
      await raw.insertMany(docs);
      const written = await writeIntent.forCollectionResolved(v1Storage('entries'), 'entries', 'v1/internal', { env: { } })
        .write({ op: 'delete', target: { filter: { device: 'r2-cap' } } });
      assert.equal(written.removed, null);
      assert.equal(written.adapter.deletedCount, writeIntent.RESOLVE_CAP + 1);
      assert.equal(await raw.countDocuments({ }), 0);
    });

    it('exactly the cap: resolved and named', async function ( ) {
      const docs = [ ];
      for (let i = 0; i < writeIntent.RESOLVE_CAP; i += 1) docs.push({ type: 'sgv', sgv: 100, device: 'r2-cap', date: i });
      await raw.insertMany(docs);
      const written = await writeIntent.forCollectionResolved(v1Storage('entries'), 'entries', 'v1/internal', { env: { } })
        .write({ op: 'delete', target: { filter: { device: 'r2-cap' } } });
      assert.equal(written.removed.length, writeIntent.RESOLVE_CAP);
    });

    it('a delete by _id names every stored form it removed', async function ( ) {
      const id = new ObjectId();
      await raw.insertMany([{ _id: id, name: 'oid' }, { _id: id.toHexString(), name: 'string' }, { name: 'other' }]);
      const written = await writeIntent.forCollectionResolved(v1Storage('food'), 'food', 'v1/internal', { env: { } })
        .write({ op: 'delete', target: { _id: id.toHexString() } });
      assert.deepEqual(hex(written.removed), hex([id, id.toHexString()]));
      assert.equal(written.adapter.deletedCount, 2);
    });
  });

  describe('socket', function ( ) {
    it('dbUpdate by a 24-hex _id names both stored forms it updated', async function ( ) {
      const id = new ObjectId();
      await raw.insertMany([{ _id: id, eventType: 'Note', notes: 'a', created_at: '2026-10-31T10:00:00.000Z' }
        , { _id: id.toHexString(), eventType: 'Note', notes: 'a', created_at: '2026-10-31T10:00:01.000Z' }
        , { eventType: 'Note', notes: 'a' }]);
      const step = writeIntent.forCollectionResolved(v1Storage('treatments', 'socket'), 'treatments', 'socket', { env: { } });
      const written = await step.write(step.plan({ op: 'update', form: 'merge', target: { _id: id.toHexString() }, fields: { notes: 'b' } }));
      assert.deepEqual(hex(written.updated), hex([id, id.toHexString()]));
      assert.equal(await raw.countDocuments({ notes: 'b' }), 2);
    });

    it('dbRemove by a 24-hex _id names both stored forms it removed', async function ( ) {
      const id = new ObjectId();
      await raw.insertMany([{ _id: id, eventType: 'Note' }, { _id: id.toHexString(), eventType: 'Note' }, { eventType: 'Note' }]);
      const written = await writeIntent.forCollectionResolved(v1Storage('treatments', 'socket'), 'treatments', 'socket', { env: { } })
        .write({ op: 'delete', target: { _id: id.toHexString() } });
      assert.deepEqual(hex(written.removed), hex([id, id.toHexString()]));
      assert.equal(await raw.countDocuments({ }), 1);
    });
  });

  describe('API v3', function ( ) {
    it('DELETE of a record stored in two forms removes and names both, and nothing else', async function ( ) {
      const id = new ObjectId();
      await raw.insertMany([{ _id: id, eventType: 'Note' }, { _id: id.toHexString(), eventType: 'Note' }
        , { eventType: 'Note', identifier: id.toHexString() + '-other' }]);
      const storage = v3Storage('treatments');
      const written = await writeIntent.forCollectionResolved(storage, 'treatments', 'v3', { env: { } })
        .write({ op: 'delete', form: 'permanent', target: { identifier: id.toHexString() } });
      assert.equal(written.adapter.deleted, 2);
      assert.deepEqual(hex(written.removed), hex([id, id.toHexString()]));
      assert.deepEqual(updates(), [{ type: 'treatments', op: 'remove', changes: [String(id), id.toHexString()] }]);
      assert.equal(await raw.countDocuments({ }), 1);
    });

    it('DELETE (marked) names both forms as removed for the cache', async function ( ) {
      const id = new ObjectId();
      await raw.insertMany([{ _id: id, eventType: 'Note' }, { _id: id.toHexString(), eventType: 'Note' }]);
      await writeIntent.forCollectionResolved(v3Storage('treatments'), 'treatments', 'v3', { env: { } })
        .write({ op: 'delete', form: 'mark', target: { identifier: id.toHexString() } });
      assert.deepEqual(updates().map(e => [e.op, e.changes.length]), [['remove', 2]]);
      assert.equal(await raw.countDocuments({ isValid: false }), 2);
    });

    it('PUT announces the record written, read back by its _id', async function ( ) {
      const { insertedId } = await raw.insertOne({ identifier: 'r2-put', eventType: 'Note', notes: 'a', created_at: '2026-10-31T10:00:00.000Z' });
      const written = await writeIntent.forCollectionResolved(v3Storage('treatments'), 'treatments', 'v3', { env: { } })
        .write({ op: 'update', docs: [{ identifier: 'r2-put', eventType: 'Note', notes: 'b', created_at: '2026-10-31T10:00:00.000Z' }]
          , target: { identifier: 'r2-put', stored: { srvCreated: 1 } } });
      assert.equal(String(written.items[0]._id), String(insertedId));
      assert.deepEqual(hex(written.updated), hex([insertedId]));
      const announced = updates();
      assert.equal(announced.length, 1);
      assert.equal(announced[0].op, 'update');
      assert.equal(announced[0].changes[0].notes, 'b');
    });

    it('autoPrune names a record past the cutoff by one OR condition only (Q-U; BF-222)', async function ( ) {
      const now = Date.now();
      const old = now - 40 * DAY;
      const { insertedIds } = await raw.insertMany([
        // past the cutoff by date only: created (and stamped) now
        { eventType: 'Note', created_at: new Date(now).toISOString(), srvCreated: now, date: old },
        { eventType: 'Note', created_at: new Date(now).toISOString(), srvCreated: now, date: now }
      ]);
      const cutoff = now - 30 * DAY;
      const written = await writeIntent.forCollectionResolved(v3Storage('treatments'), 'treatments', 'v3', { env: { } })
        .write({ op: 'prune', target: { filter: [
          { field: 'srvCreated', operator: 'lt', value: cutoff },
          { field: 'created_at', operator: 'lt', value: new Date(cutoff).toISOString() },
          { field: 'date', operator: 'lt', value: cutoff }
        ] } });
      assert.equal(written.adapter.deleted, 1);
      assert.deepEqual(hex(written.removed), hex([insertedIds[0]]));
      assert.deepEqual(updates(), [{ type: 'treatments', op: 'remove', changes: [String(insertedIds[0])] }]);
    });

    it('autoPrune with nothing to prune announces nothing', async function ( ) {
      await raw.insertOne({ eventType: 'Note', srvCreated: Date.now(), date: Date.now() });
      await writeIntent.forCollectionResolved(v3Storage('treatments'), 'treatments', 'v3', { env: { } })
        .write({ op: 'prune', target: { filter: [{ field: 'date', operator: 'lt', value: Date.now() - DAY }] } });
      assert.deepEqual(updates(), [ ]);
    });
  });
});
