'use strict';

// BF-250: a record stored with isReadOnly (or readOnly / readonly) true is
// not changed or removed over the socket, as API v3 already refuses it with
// 422. The socket's dbUpdate, dbUpdateUnset and dbRemove are refused in the
// write step (lib/storage/write-intent.js, readOnly: 'refuse') with the
// ID-Q3 refusal slot, status 422 and API v3's wording; nothing is written.
// API v3 and the socket share one predicate (lib/server/record-read-only.js).
//
// Records are seeded straight to MongoDB with a fixed, old srvModified, so
// "nothing written" is checked on the stored record itself. Synthetic values
// only.

require('should');
const assert = require('node:assert/strict');
const { ObjectId } = require('mongodb');
const writeIntent = require('../lib/storage/write-intent');
const recordReadOnly = require('../lib/server/record-read-only');

const OLD = 1557000000000;
const READ_ONLY_MESSAGE = 'Trying to modify read-only document';

describe('read-only records: the shared predicate and the socket rules (BF-250)', function ( ) {

  it('isReadOnly: each spelling set to true, and nothing else', function ( ) {
    for (const field of ['isReadOnly', 'readOnly', 'readonly']) {
      assert.equal(recordReadOnly.isReadOnly({ [field]: true }), true, field);
      assert.equal(recordReadOnly.isReadOnly({ [field]: false }), false, field + ' false');
      assert.equal(recordReadOnly.isReadOnly({ [field]: 'true' }), false, field + ' as a string');
    }
    assert.equal(recordReadOnly.isReadOnly({ }), false);
    assert.equal(recordReadOnly.isReadOnly(null), false);
  });

  it('the refusal wording is API v3\'s', function ( ) {
    assert.equal(recordReadOnly.READ_ONLY_MESSAGE, READ_ONLY_MESSAGE);
    assert.equal(writeIntent.READ_ONLY_MESSAGE, READ_ONLY_MESSAGE);
    const err = new writeIntent.ReadOnlyRecordError();
    assert.equal(err.status, 422);
    assert.equal(writeIntent.isReadOnlyRecord(err), true);
  });

  it('every socket dbUpdate, dbUpdateUnset and dbRemove rule refuses a read-only record', function ( ) {
    const rules = writeIntent.COLLECTION_RULES;
    let socketCollections = 0;
    Object.keys(rules).forEach(function (name) {
      const socket = rules[name].socket;
      if (!socket) return;
      socketCollections += 1;
      assert.equal(socket.update.forms.merge.readOnly, 'refuse', name + ' dbUpdate');
      assert.equal(socket.update.forms.unset.readOnly, 'refuse', name + ' dbUpdateUnset');
      assert.equal(socket.delete.readOnly, 'refuse', name + ' dbRemove');
    });
    assert(socketCollections > 0);
  });
});

describe('read-only records over the socket (BF-250)', function ( ) {
  const self = this
    , instance = require('./fixtures/api3/instance')
    , authSubject = require('./fixtures/api3/authSubject')
    , io = require('socket.io-client')
    , HASH = 'b723e97aa97846eb92d5264f084b2823f57c4aa1'
    , TAG = 'readonly-' + Date.now()
    ;

  self.timeout(30000);

  let n = 0;
  const tag = ( ) => TAG + '-' + (++n);
  const col = (name) => self.instance.ctx.store.collection(self.instance.env[name + '_collection'] || name);
  const iso = (ms) => new Date(ms).toISOString();
  const uuid = ( ) => require('crypto').randomUUID();

  function emit (event, data) {
    return new Promise(function (resolve, reject) {
      const timer = setTimeout(function () { reject(new Error('no reply to ' + event)); }, 5000);
      self.socket.emit(event, data, function (reply) {
        clearTimeout(timer);
        resolve(reply);
      });
    });
  }

  async function seed (name, doc) {
    const copy = Object.assign({ srvCreated: OLD, srvModified: OLD }, doc);
    const result = await col(name).insertOne(copy);
    return Object.assign({ _id: result.insertedId }, copy);
  }

  // The record is exactly as seeded: nothing written.
  async function shouldBeUnchanged (name, seeded) {
    const now = await col(name).findOne({ _id: seeded._id });
    assert(now, 'record still stored');
    JSON.parse(JSON.stringify(now)).should.eql(JSON.parse(JSON.stringify(seeded)));
  }

  function shouldBeReadOnlyRefusal (reply) {
    assert(Array.isArray(reply), JSON.stringify(reply));
    reply.length.should.equal(1);
    reply[0].refused.status.should.equal(422);
    reply[0].refused.message.should.equal(READ_ONLY_MESSAGE);
    reply[0].refused.rules.should.eql([{ rule: 'read-only', field: 'isReadOnly' }]);
  }

  function treatment (note, fields) {
    return Object.assign({ eventType: 'Note', created_at: iso(Date.now() - 600000), notes: note, enteredBy: TAG, foodType: 'x' }, fields);
  }

  function setDeletedEdit (mode) {
    self.instance.env.write = Object.freeze(Object.assign({ }, self.instance.env.write, { deletedEdit: mode }));
  }

  before(async ( ) => {
    self.instance = await instance.create({ useHttps: false });
    const authResult = await authSubject(self.instance.ctx.authorization.storage, ['all'], self.instance.app);
    self.jwt = authResult.jwt;
    self.socket = io(self.instance.baseUrl, { transports: ['websocket'], reconnection: false });
    await new Promise((resolve, reject) => {
      self.socket.on('connect', function ( ) {
        self.socket.emit('authorize', { client: 'test', secret: HASH }, function (auth) {
          if (!auth || !auth.write || !auth.write_treatment) return reject(new Error('socket not authorized to write'));
          resolve();
        });
      });
      self.socket.on('connect_error', reject);
    });
  });

  afterEach(( ) => setDeletedEdit('ignore'));

  after(async ( ) => {
    if (self.socket) self.socket.close();
    await Promise.all(['treatments', 'food'].map((name) =>
      col(name).deleteMany({ $or: [{ notes: { $regex: '^' + TAG } }, { name: { $regex: '^' + TAG } }] })));
    self.instance.ctx.bus.teardown();
  });

  for (const field of ['isReadOnly', 'readOnly', 'readonly']) {
    it(`dbUpdate, dbUpdateUnset and dbRemove of a record with ${field} are refused, 422, nothing written`, async ( ) => {
      const seeded = await seed('treatments', treatment(tag(), { [field]: true }));
      const id = String(seeded._id);
      shouldBeReadOnlyRefusal(await emit('dbUpdate', { collection: 'treatments', _id: id, data: { notes: 'changed', [field]: false } }));
      shouldBeReadOnlyRefusal(await emit('dbUpdateUnset', { collection: 'treatments', _id: id, data: { foodType: 1, [field]: 1 } }));
      shouldBeReadOnlyRefusal(await emit('dbRemove', { collection: 'treatments', _id: id }));
      await shouldBeUnchanged('treatments', seeded);
    });
  }

  it('a collection other than treatments (food) is refused the same way', async ( ) => {
    const seeded = await seed('food', { type: 'food', name: tag(), carbs: 10, isReadOnly: true });
    const id = String(seeded._id);
    shouldBeReadOnlyRefusal(await emit('dbUpdate', { collection: 'food', _id: id, data: { carbs: 11 } }));
    shouldBeReadOnlyRefusal(await emit('dbRemove', { collection: 'food', _id: id }));
    await shouldBeUnchanged('food', seeded);
  });

  it('two stored forms of one _id, one read-only: neither is written or removed', async ( ) => {
    const note = tag();
    const oid = new ObjectId();
    const locked = await seed('treatments', treatment(note, { _id: oid, isReadOnly: true }));
    const writable = await seed('treatments', treatment(note, { _id: oid.toHexString() }));
    shouldBeReadOnlyRefusal(await emit('dbUpdate', { collection: 'treatments', _id: oid.toHexString(), data: { notes: 'changed' } }));
    shouldBeReadOnlyRefusal(await emit('dbUpdateUnset', { collection: 'treatments', _id: oid.toHexString(), data: { foodType: 1 } }));
    shouldBeReadOnlyRefusal(await emit('dbRemove', { collection: 'treatments', _id: oid.toHexString() }));
    await shouldBeUnchanged('treatments', locked);
    await shouldBeUnchanged('treatments', writable);
  });

  it('addressed by identifier: dbUpdate, dbUpdateUnset and dbRemove are refused', async ( ) => {
    const identifier = uuid();
    const seeded = await seed('treatments', treatment(tag(), { identifier, readonly: true }));
    shouldBeReadOnlyRefusal(await emit('dbUpdate', { collection: 'treatments', identifier, data: { notes: 'changed' } }));
    shouldBeReadOnlyRefusal(await emit('dbUpdateUnset', { collection: 'treatments', identifier, data: { foodType: 1 } }));
    shouldBeReadOnlyRefusal(await emit('dbRemove', { collection: 'treatments', identifier }));
    await shouldBeUnchanged('treatments', seeded);
  });

  for (const mode of ['ignore', 'refuse']) {
    it(`a deleted read-only record is refused as read-only (422), WRITE_DELETED_EDIT=${mode}`, async ( ) => {
      setDeletedEdit(mode);
      const seeded = await seed('treatments', treatment(tag(), { isValid: false, isReadOnly: true }));
      const id = String(seeded._id);
      shouldBeReadOnlyRefusal(await emit('dbUpdate', { collection: 'treatments', _id: id, data: { notes: 'changed', isValid: true } }));
      shouldBeReadOnlyRefusal(await emit('dbUpdateUnset', { collection: 'treatments', _id: id, data: { isValid: 1 } }));
      shouldBeReadOnlyRefusal(await emit('dbRemove', { collection: 'treatments', _id: id }));
      await shouldBeUnchanged('treatments', seeded);
    });
  }

  describe('a record that is not read-only is written as before', function ( ) {

    it('dbUpdate, dbUpdateUnset and dbRemove of a writable record succeed', async ( ) => {
      const seeded = await seed('treatments', treatment(tag(), { isReadOnly: false }));
      const id = String(seeded._id);
      (await emit('dbUpdate', { collection: 'treatments', _id: id, data: { notes: seeded.notes + '-changed' } })).should.eql({ result: 'success' });
      (await col('treatments').findOne({ _id: seeded._id })).notes.should.equal(seeded.notes + '-changed');
      (await emit('dbUpdateUnset', { collection: 'treatments', _id: id, data: { foodType: 1 } })).should.eql({ result: 'success' });
      assert.equal(Object.prototype.hasOwnProperty.call(await col('treatments').findOne({ _id: seeded._id }), 'foodType'), false);
      (await emit('dbRemove', { collection: 'treatments', _id: id })).should.eql({ result: 'success' });
      assert.equal(await col('treatments').findOne({ _id: seeded._id }), null);
    });

    it('the legacy delete, dbUpdate isValid: false, is still applied', async ( ) => {
      const seeded = await seed('treatments', treatment(tag()));
      (await emit('dbUpdate', { collection: 'treatments', _id: String(seeded._id), data: { isValid: false } })).should.eql({ result: 'success' });
      (await col('treatments').findOne({ _id: seeded._id })).isValid.should.equal(false);
    });

    it('a deleted record that is not read-only is still removed', async ( ) => {
      const seeded = await seed('treatments', treatment(tag(), { isValid: false }));
      (await emit('dbRemove', { collection: 'treatments', _id: String(seeded._id) })).should.eql({ result: 'success' });
      assert.equal(await col('treatments').findOne({ _id: seeded._id }), null);
    });

    it('a record that is set read-only by dbUpdate is refused from then on', async ( ) => {
      const seeded = await seed('treatments', treatment(tag()));
      const id = String(seeded._id);
      (await emit('dbUpdate', { collection: 'treatments', _id: id, data: { isReadOnly: true } })).should.eql({ result: 'success' });
      shouldBeReadOnlyRefusal(await emit('dbUpdate', { collection: 'treatments', _id: id, data: { isReadOnly: false } }));
      (await col('treatments').findOne({ _id: seeded._id })).isReadOnly.should.equal(true);
    });
  });

  it('API v3 PATCH and DELETE of a read-only record keep their 422 (the same predicate)', async ( ) => {
    const identifier = uuid();
    const date = Date.now() - 600000;
    const seeded = await seed('treatments', { identifier, eventType: 'Note', date, created_at: iso(date), utcOffset: 0
      , app: 'readonly', device: 'readonly', notes: tag(), readOnly: true });
    await self.instance.patch('/api/v3/treatments/' + identifier, self.jwt.all).send({ notes: 'changed' }).expect(422);
    await self.instance.delete('/api/v3/treatments/' + identifier, self.jwt.all).expect(422);
    await shouldBeUnchanged('treatments', seeded);
  });
});
