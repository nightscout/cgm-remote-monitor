'use strict';

// BF-250, completed: no write path changes, replaces, merges into or removes
// a stored record marked read-only (isReadOnly, readOnly or readonly true),
// whoever the caller. It protects read-only records only: an ordinary record
// is changed by a re-send as before. The check is the write step's read-only guard
// (lib/storage/write-intent.js guardOf, guardedStorage, settleGuarded); API v3
// decides it in its routes and in v3ResendAction.
//
// What each path answers (maintainer default, 2026-12-21):
//   - a create that matches one (API v1 POST by identifier, _id or dedupe
//     key; the socket's dbAdd; API v3's deduplicating POST) leaves it as it
//     is and is answered with that path's usual success, naming the stored
//     record: an idempotent re-send;
//   - an edit (API v1 PUT) and a delete by _id are refused, 422, API v3's
//     wording; API v3 PUT, PATCH and DELETE keep their 422;
//   - a delete by query passes read-only records by and removes the rest.
// Each case has a control: the same write to a record that is not read-only
// changes it.
//
// Records are seeded straight to MongoDB with a fixed, old srvModified, so
// "nothing written" is checked on the stored record itself. Synthetic values
// only.

const should = require('should');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const OLD = 1557000000000;
const READ_ONLY_MESSAGE = 'Trying to modify read-only document';

describe('read-only records on every write path (BF-250, the write step\'s guard)', function ( ) {
  const self = this
    , instance = require('./fixtures/api3/instance')
    , authSubject = require('./fixtures/api3/authSubject')
    , io = require('socket.io-client')
    , HASH = 'b723e97aa97846eb92d5264f084b2823f57c4aa1'
    , TAG = 'rog-' + Date.now()
    ;

  self.timeout(30000);

  let n = 0;
  const tag = ( ) => TAG + '-' + (++n);
  const uuid = ( ) => crypto.randomUUID();
  const minutesAgo = (m) => new Date(Date.now() - m * 60000 - (++n) * 1000).toISOString();
  const col = (name) => self.instance.ctx.store.collection(self.instance.env[name + '_collection'] || name);

  function emit (event, data) {
    return new Promise(function (resolve, reject) {
      const timer = setTimeout(function () { reject(new Error('no reply to ' + event)); }, 5000);
      self.socket.emit(event, data, function (reply) {
        clearTimeout(timer);
        resolve(reply);
      });
    });
  }

  async function seed (name, doc, readOnly) {
    const copy = Object.assign({ srvCreated: OLD, srvModified: OLD }, doc);
    if (readOnly) copy[readOnly === true ? 'isReadOnly' : readOnly] = true;
    const result = await col(name).insertOne(copy);
    return Object.assign({ _id: result.insertedId }, copy);
  }

  const plain = (doc) => JSON.parse(JSON.stringify(doc));

  // The record is exactly as seeded: nothing written, the flag kept.
  async function shouldBeUnchanged (name, seeded) {
    const now = await col(name).findOne({ _id: seeded._id });
    assert(now, 'record still stored');
    plain(now).should.eql(plain(seeded));
  }

  // The slot answered for a re-send left unchanged is the stored record (its
  // _id and its values), not the values sent. Every shape a client reads still
  // holds: 200, one slot per item, a string-able _id.
  function shouldBeStored (slot, seeded, field, sent) {
    should.exist(slot);
    String(slot._id).should.equal(String(seeded._id));
    plain(slot)[field].should.eql(plain(seeded)[field]);
    plain(slot)[field].should.not.eql(sent);
  }

  async function storedNow (name, seeded) {
    return col(name).findOne({ _id: seeded._id });
  }

  const v1 = (method, path, jwt) => self.instance[method]('/api/v1/' + path, jwt || self.jwt.all);
  const v3 = (method, path, jwt) => self.instance[method]('/api/v3/' + path, jwt || self.jwt.all);

  function treatment (fields) {
    return Object.assign({ eventType: 'Note', created_at: minutesAgo(30), notes: tag(), enteredBy: TAG }, fields);
  }

  function entry (fields) {
    const date = Date.now() - 3600000 - (++n) * 60000;
    return Object.assign({ type: 'sgv', sgv: 120, date: date, dateString: new Date(date).toISOString()
      , sysTime: new Date(date).toISOString(), device: TAG }, fields);
  }

  function status (fields) {
    return Object.assign({ device: TAG, created_at: minutesAgo(20), pump: { reservoir: 100 } }, fields);
  }

  function food (fields) {
    return Object.assign({ type: 'food', category: TAG, name: tag(), carbs: 10, portion: 1, unit: 'g' }, fields);
  }

  function profile (fields) {
    return Object.assign({ defaultProfile: 'Default', startDate: minutesAgo(600), units: 'mg/dl', enteredBy: TAG
      , store: { Default: { dia: 4, timezone: 'UTC', units: 'mg/dl', carbratio: [{ time: '00:00', value: 10 }]
        , sens: [{ time: '00:00', value: 40 }], basal: [{ time: '00:00', value: 1 }]
        , target_low: [{ time: '00:00', value: 100 }], target_high: [{ time: '00:00', value: 120 }] } } }, fields);
  }

  function activity (fields) {
    return Object.assign({ created_at: minutesAgo(15), steps: 100, enteredBy: TAG }, fields);
  }

  before(async ( ) => {
    self.instance = await instance.create({ useHttps: false });
    const auth = await authSubject(self.instance.ctx.authorization.storage, ['all'], self.instance.app);
    self.jwt = auth.jwt;
    // A caller who may read and create, not update (the careportal role's kind).
    const authStorage = self.instance.ctx.authorization.storage;
    await new Promise((resolve, reject) => authStorage.createRole({ name: 'rog-create', permissions: ['api:*:read', 'api:*:create'], notes: '' }
      , (err) => err ? reject(err) : resolve()));
    await new Promise((resolve, reject) => authStorage.createSubject({ name: 'rog-create', roles: ['rog-create'], notes: '' }
      , (err) => err ? reject(err) : resolve()));
    const subject = authStorage.subjects.find(s => s && s.name === 'rog-create');
    const exchanged = await require('supertest')(self.instance.app).get('/api/v2/authorization/request/' + subject.accessToken).expect(200);
    self.jwt.create = exchanged.body.token;
    if (self.instance.role === undefined || self.instance.role === 'single') {
      self.instance.app.use('/api/v1', require('../lib/api')(self.instance.env, self.instance.ctx));
    }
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

  after(async ( ) => {
    if (self.socket) self.socket.close();
    await col('treatments').deleteMany({ enteredBy: TAG });
    await col('entries').deleteMany({ device: TAG });
    await col('devicestatus').deleteMany({ device: TAG });
    await col('food').deleteMany({ category: TAG });
    await col('profile').deleteMany({ enteredBy: TAG });
    await col('activity').deleteMany({ enteredBy: TAG });
    self.instance.ctx.bus.teardown();
  });

  // ------------------------------------------------------------------ API v1 POST
  describe('API v1 POST: a re-send that matches a read-only record leaves it unchanged, 200', function ( ) {
    for (const field of ['isReadOnly', 'readOnly', 'readonly']) {
      it(`treatments by identifier (${field}); the control is replaced`, async ( ) => {
        const identifier = uuid();
        const locked = await seed('treatments', treatment({ identifier }), field);
        const res = await v1('post', 'treatments/').send(treatment({ identifier, created_at: locked.created_at, notes: 'changed' }));
        res.status.should.equal(200);
        res.body.length.should.equal(1);
        String(res.body[0]._id).should.equal(String(locked._id));
        shouldBeStored(res.body[0], locked, 'notes', 'changed');
        await shouldBeUnchanged('treatments', locked);

        const open = await seed('treatments', treatment({ identifier: uuid() }));
        const ok = await v1('post', 'treatments/').send(treatment({ identifier: open.identifier, created_at: open.created_at, notes: 'changed' }));
        ok.status.should.equal(200);
        (await storedNow('treatments', open)).notes.should.equal('changed');
      });
    }

    it('treatments batch: the read-only one by its dedupe key unchanged, the new one stored, one slot each', async ( ) => {
      const locked = await seed('treatments', treatment({ }), true);
      const fresh = treatment({ notes: tag() });
      const res = await v1('post', 'treatments/').send([treatment({ created_at: locked.created_at, notes: 'changed' }), fresh]);
      res.status.should.equal(200);
      res.body.length.should.equal(2);
      String(res.body[0]._id).should.equal(String(locked._id));
      shouldBeStored(res.body[0], locked, 'notes', 'changed');
      should.exist(res.body[1]._id);
      await shouldBeUnchanged('treatments', locked);
      (await col('treatments').findOne({ notes: fresh.notes })).should.be.ok();

      const open = await seed('treatments', treatment({ }));
      await v1('post', 'treatments/').send([treatment({ created_at: open.created_at, notes: 'changed' }), treatment({ })]).expect(200);
      (await storedNow('treatments', open)).notes.should.equal('changed');
    });

    it('treatments by _id', async ( ) => {
      const locked = await seed('treatments', treatment({ }), true);
      const res = await v1('post', 'treatments/').send(treatment({ _id: String(locked._id), notes: 'changed' }));
      res.status.should.equal(200);
      String(res.body[0]._id).should.equal(String(locked._id));
      shouldBeStored(res.body[0], locked, 'notes', 'changed');
      await shouldBeUnchanged('treatments', locked);
    });

    it('entries by sysTime and type; the control is merged', async ( ) => {
      const locked = await seed('entries', entry({ }), true);
      const res = await v1('post', 'entries/').send([entry({ date: locked.date, dateString: locked.dateString, sgv: 199 })]);
      res.status.should.equal(200);
      shouldBeStored(res.body[0], locked, 'sgv', 199);
      await shouldBeUnchanged('entries', locked);

      const open = await seed('entries', entry({ }));
      await v1('post', 'entries/').send([entry({ date: open.date, dateString: open.dateString, sgv: 199 })]).expect(200);
      (await storedNow('entries', open)).sgv.should.equal(199);
    });

    it('devicestatus by identifier; the control is replaced', async ( ) => {
      const locked = await seed('devicestatus', status({ identifier: uuid() }), true);
      const res = await v1('post', 'devicestatus/').send([status({ identifier: locked.identifier, pump: { reservoir: 1 } })]);
      res.status.should.equal(200);
      shouldBeStored(res.body[0], locked, 'pump', { reservoir: 1 });
      await shouldBeUnchanged('devicestatus', locked);

      const open = await seed('devicestatus', status({ identifier: uuid() }));
      await v1('post', 'devicestatus/').send([status({ identifier: open.identifier, pump: { reservoir: 1 } })]).expect(200);
      (await storedNow('devicestatus', open)).pump.reservoir.should.equal(1);
    });

    it('food by _id; the control is merged', async ( ) => {
      const locked = await seed('food', food({ }), true);
      const res = await v1('post', 'food/').send([food({ _id: String(locked._id), name: locked.name, carbs: 99 })]);
      res.status.should.equal(200);
      shouldBeStored(res.body[0], locked, 'carbs', 99);
      await shouldBeUnchanged('food', locked);

      const open = await seed('food', food({ }));
      await v1('post', 'food/').send([food({ _id: String(open._id), name: open.name, carbs: 99 })]).expect(200);
      (await storedNow('food', open)).carbs.should.equal(99);
    });

    it('activity by identifier; the control is merged', async ( ) => {
      const locked = await seed('activity', activity({ identifier: uuid() }), true);
      const res = await v1('post', 'activity/').send([activity({ identifier: locked.identifier, created_at: locked.created_at, steps: 5 })]);
      res.status.should.equal(200);
      shouldBeStored(res.body[0], locked, 'steps', 5);
      await shouldBeUnchanged('activity', locked);

      const open = await seed('activity', activity({ identifier: uuid() }));
      await v1('post', 'activity/').send([activity({ identifier: open.identifier, created_at: open.created_at, steps: 5 })]).expect(200);
      (await storedNow('activity', open)).steps.should.equal(5);
    });

    it('profile by _id; the control is merged', async ( ) => {
      const locked = await seed('profile', profile({ }), true);
      const res = await v1('post', 'profile/').send([profile({ _id: String(locked._id), startDate: locked.startDate, units: 'mmol' })]);
      res.status.should.equal(200);
      shouldBeStored(res.body[0], locked, 'units', 'mmol');
      await shouldBeUnchanged('profile', locked);

      const open = await seed('profile', profile({ }));
      await v1('post', 'profile/').send([profile({ _id: String(open._id), startDate: open.startDate, units: 'mmol' })]).expect(200);
      (await storedNow('profile', open)).units.should.equal('mmol');
    });
  });

  // ------------------------------------------------------------- API v1 PUT, DELETE
  describe('API v1 PUT and DELETE', function ( ) {
    for (const [name, make, path] of [['treatments', treatment, 'treatments/'], ['food', food, 'food/']
      , ['activity', activity, 'activity/'], ['profile', profile, 'profile/']]) {
      it(`PUT ${name}: a read-only record is refused, 422; the control is saved`, async ( ) => {
        const locked = await seed(name, make({ }), true);
        const body = Object.assign(plain(locked), { _id: String(locked._id), enteredBy: TAG, note: 'changed' });
        delete body.isReadOnly;
        const res = await v1('put', path).send(body);
        res.status.should.equal(422);
        res.body.message.should.equal(READ_ONLY_MESSAGE);
        await shouldBeUnchanged(name, locked);

        const open = await seed(name, make({ }));
        await v1('put', path).send(Object.assign(plain(open), { _id: String(open._id), note: 'changed' })).expect(200);
        (await storedNow(name, open)).note.should.equal('changed');
      });
    }

    it('DELETE food by _id: a read-only record is refused, 422; the control is removed', async ( ) => {
      const locked = await seed('food', food({ }), true);
      const res = await v1('delete', 'food/' + locked._id);
      res.status.should.equal(422);
      await shouldBeUnchanged('food', locked);
      const open = await seed('food', food({ }));
      await v1('delete', 'food/' + open._id).expect(200);
      assert.equal(await storedNow('food', open), null);
    });

    it('DELETE treatments by query (and by id, which v1 sends as a query): read-only records are kept, the rest removed', async ( ) => {
      const locked = await seed('treatments', treatment({ }), true);
      const open = await seed('treatments', treatment({ }));
      await v1('delete', 'treatments/' + locked._id).expect(200);
      await shouldBeUnchanged('treatments', locked);
      await v1('delete', 'treatments/?find[enteredBy]=' + TAG + '&count=1000').expect(200);
      await shouldBeUnchanged('treatments', locked);
      assert.equal(await storedNow('treatments', open), null);
    });

    it('DELETE entries by query: read-only entries are kept, the rest removed', async ( ) => {
      const locked = await seed('entries', entry({ }), true);
      const open = await seed('entries', entry({ }));
      await v1('delete', 'entries/sgv.json?find[device]=' + TAG + '&count=1000').expect(200);
      await shouldBeUnchanged('entries', locked);
      assert.equal(await storedNow('entries', open), null);
    });
  });

  // ----------------------------------------------------------------- the socket
  describe('the socket\'s dbAdd: a re-send that matches a read-only record leaves it unchanged', function ( ) {
    it('treatments by identifier: answered with the stored record; the control is replaced', async ( ) => {
      const locked = await seed('treatments', treatment({ identifier: uuid() }), true);
      const reply = await emit('dbAdd', { collection: 'treatments', data: treatment({ identifier: locked.identifier, created_at: locked.created_at, notes: 'changed' }) });
      assert(Array.isArray(reply), JSON.stringify(reply));
      String(reply[0]._id).should.equal(String(locked._id));
      reply[0].isReadOnly.should.equal(true);
      await shouldBeUnchanged('treatments', locked);

      const open = await seed('treatments', treatment({ identifier: uuid() }));
      await emit('dbAdd', { collection: 'treatments', data: treatment({ identifier: open.identifier, created_at: open.created_at, notes: 'changed' }) });
      (await storedNow('treatments', open)).notes.should.equal('changed');
    });

    it('treatments by the similar match (created_at within 2 s): unchanged; the control moves', async ( ) => {
      const locked = await seed('treatments', treatment({ eventType: 'Correction Bolus', insulin: 1.5 }), true);
      const moved = new Date(new Date(locked.created_at).getTime() + 1000).toISOString();
      const reply = await emit('dbAdd', { collection: 'treatments', data: treatment({ eventType: 'Correction Bolus', insulin: 1.5, created_at: moved }) });
      String(reply[0]._id).should.equal(String(locked._id));
      await shouldBeUnchanged('treatments', locked);

      const open = await seed('treatments', treatment({ eventType: 'Correction Bolus', insulin: 2.5 }));
      const later = new Date(new Date(open.created_at).getTime() + 1000).toISOString();
      await emit('dbAdd', { collection: 'treatments', data: treatment({ eventType: 'Correction Bolus', insulin: 2.5, created_at: later }) });
      (await storedNow('treatments', open)).created_at.should.equal(later);
    });

    it('devicestatus by identifier', async ( ) => {
      const locked = await seed('devicestatus', status({ identifier: uuid() }), true);
      const reply = await emit('dbAdd', { collection: 'devicestatus', data: status({ identifier: locked.identifier, created_at: locked.created_at, pump: { reservoir: 1 } }) });
      String(reply[0]._id).should.equal(String(locked._id));
      await shouldBeUnchanged('devicestatus', locked);
    });

    it('profile by startDate; the control is merged', async ( ) => {
      const locked = await seed('profile', profile({ }), true);
      const reply = await emit('dbAdd', { collection: 'profile', data: profile({ startDate: locked.startDate, units: 'mmol' }) });
      String(reply[0]._id).should.equal(String(locked._id));
      await shouldBeUnchanged('profile', locked);

      const open = await seed('profile', profile({ }));
      await emit('dbAdd', { collection: 'profile', data: profile({ startDate: open.startDate, units: 'mmol' }) });
      (await storedNow('profile', open)).units.should.equal('mmol');
    });

    it('food by identifier', async ( ) => {
      const locked = await seed('food', food({ identifier: uuid() }), true);
      const reply = await emit('dbAdd', { collection: 'food', data: food({ identifier: locked.identifier, carbs: 99 }) });
      String(reply[0]._id).should.equal(String(locked._id));
      await shouldBeUnchanged('food', locked);
    });
  });

  // -------------------------------------------------------------------- API v3
  describe('API v3', function ( ) {
    it('POST that matches a read-only record by identifier: 200, isDeduplication, unchanged; the control is merged', async ( ) => {
      const locked = await seed('treatments', treatment({ identifier: uuid(), date: Date.now() - 7200000, utcOffset: 0, app: TAG }), true);
      const res = await v3('post', 'treatments').send({ identifier: locked.identifier, date: locked.date, utcOffset: 0, app: TAG
        , eventType: 'Note', notes: 'changed', enteredBy: TAG, isReadOnly: false });
      res.status.should.equal(200);
      res.body.isDeduplication.should.equal(true);
      res.body.identifier.should.equal(locked.identifier);
      await shouldBeUnchanged('treatments', locked);

      const open = await seed('treatments', treatment({ identifier: uuid(), date: Date.now() - 7300000, utcOffset: 0, app: TAG }));
      await v3('post', 'treatments').send({ identifier: open.identifier, date: open.date, utcOffset: 0, app: TAG
        , eventType: 'Note', notes: 'changed', enteredBy: TAG }).expect(function (r) { assert.equal(r.status, 200, JSON.stringify(r.body)); });
      (await storedNow('treatments', open)).notes.should.equal('changed');
    });

    it('PUT, PATCH and DELETE of a read-only record keep their 422', async ( ) => {
      const locked = await seed('treatments', treatment({ identifier: uuid(), date: Date.now() - 7400000, utcOffset: 0, app: TAG }), true);
      await v3('patch', 'treatments/' + locked.identifier).send({ notes: 'changed' }).expect(422);
      await v3('put', 'treatments/' + locked.identifier).send({ identifier: locked.identifier, date: locked.date, utcOffset: 0, app: TAG
        , eventType: 'Note', notes: 'changed' }).expect(422);
      await v3('delete', 'treatments/' + locked.identifier).expect(422);
      await shouldBeUnchanged('treatments', locked);
    });
  });

  // ------------------------------------------------------- a create-only caller
  // The guard protects read-only records only. A v1 POST re-send from a
  // caller with create but not update permission merges into an ordinary
  // record as it always has (the compatibility rule of the 16.0.0 freeze:
  // careportal, devicestatus-upload and activity roles re-send); a read-only
  // record stays as it is for that caller too.
  describe('API v1 POST from a caller with create but not update permission', function ( ) {
    it('treatments: a re-send merges into an ordinary record; a read-only one is left unchanged, 200', async ( ) => {
      const open = await seed('treatments', treatment({ identifier: uuid() }));
      await v1('post', 'treatments/', self.jwt.create)
        .send(treatment({ identifier: open.identifier, created_at: open.created_at, notes: 'changed' })).expect(200);
      (await storedNow('treatments', open)).notes.should.equal('changed');

      const locked = await seed('treatments', treatment({ identifier: uuid() }), true);
      const res = await v1('post', 'treatments/', self.jwt.create)
        .send(treatment({ identifier: locked.identifier, created_at: locked.created_at, notes: 'changed' }));
      res.status.should.equal(200);
      shouldBeStored(res.body[0], locked, 'notes', 'changed');
      await shouldBeUnchanged('treatments', locked);
    });

    it('entries: a re-sent reading merges into an ordinary one; a read-only one is left unchanged', async ( ) => {
      const open = await seed('entries', entry({ }));
      await v1('post', 'entries/', self.jwt.create).send([entry({ date: open.date, dateString: open.dateString, sgv: 199 })]).expect(200);
      (await storedNow('entries', open)).sgv.should.equal(199);

      const locked = await seed('entries', entry({ }), true);
      const res = await v1('post', 'entries/', self.jwt.create).send([entry({ date: locked.date, dateString: locked.dateString, sgv: 199 })]).expect(200);
      shouldBeStored(res.body[0], locked, 'sgv', 199);
      await shouldBeUnchanged('entries', locked);
    });

    it('devicestatus: a re-send by identifier replaces an ordinary status; a read-only one is left unchanged', async ( ) => {
      const open = await seed('devicestatus', status({ identifier: uuid() }));
      await v1('post', 'devicestatus/', self.jwt.create).send([status({ identifier: open.identifier, pump: { reservoir: 1 } })]).expect(200);
      (await storedNow('devicestatus', open)).pump.reservoir.should.equal(1);

      const locked = await seed('devicestatus', status({ identifier: uuid() }), true);
      const res = await v1('post', 'devicestatus/', self.jwt.create).send([status({ identifier: locked.identifier, pump: { reservoir: 1 } })]).expect(200);
      shouldBeStored(res.body[0], locked, 'pump', { reservoir: 1 });
      await shouldBeUnchanged('devicestatus', locked);
    });
  });
  // ---------------------------------------------- a flag set after the guard's read
  // The guard reads, then writes; the write carries the not-read-only
  // condition in its own filter, so a flag set between the two is honoured by
  // the database. The flag is set on the record from inside the guard's read
  // (once), after it has answered "not read-only".
  describe('a flag set between the guard\'s read and the write is honoured', function ( ) {
    const reads = require('../lib/server/storage-reads');

    async function interleaved (name, seeded, act) {
      const origs = { findOne: reads.findOne, findAll: reads.findAll };
      let fired = false;
      Object.keys(origs).forEach(function (method) {
        reads[method] = async function (storage, query) {
          const res = await origs[method].apply(this, arguments);
          if (!fired && JSON.stringify(query || { }).includes('isReadOnly')) {
            fired = true;
            await col(name).updateOne({ _id: seeded._id }, { $set: { isReadOnly: true } });
          }
          return res;
        };
      });
      let res;
      try { res = await act(); } finally { Object.assign(reads, origs); }
      fired.should.equal(true);
      return res;
    }

    // Exactly as seeded, but now read-only.
    async function shouldBeLockedUnchanged (name, seeded) {
      const now = await col(name).findOne({ _id: seeded._id });
      assert(now, 'record still stored');
      plain(now).should.eql(plain(Object.assign({ }, seeded, { isReadOnly: true })));
    }

    it('API v1 PUT treatments: refused, the record keeps the flag and its values', async ( ) => {
      const stored = await seed('treatments', treatment({ }));
      const res = await interleaved('treatments', stored, ( ) => v1('put', 'treatments/').send(Object.assign(plain(stored), { notes: 'raced' })));
      res.status.should.equal(422);
      await shouldBeLockedUnchanged('treatments', stored);
    });

    it('API v1 POST treatments by identifier: left unchanged, 200, the flag kept', async ( ) => {
      const stored = await seed('treatments', treatment({ identifier: uuid() }));
      const res = await interleaved('treatments', stored, ( ) => v1('post', 'treatments/')
        .send(treatment({ identifier: stored.identifier, created_at: stored.created_at, notes: 'raced' })));
      res.status.should.equal(200);
      await shouldBeLockedUnchanged('treatments', stored);
    });

    it('API v1 POST treatments batch: the raced record is left, the others are stored', async ( ) => {
      const stored = await seed('treatments', treatment({ identifier: uuid() }));
      const fresh = treatment({ });
      const res = await interleaved('treatments', stored, ( ) => v1('post', 'treatments/')
        .send([treatment({ identifier: stored.identifier, created_at: stored.created_at, notes: 'raced' }), fresh]));
      res.status.should.equal(200);
      res.body.length.should.equal(2);
      await shouldBeLockedUnchanged('treatments', stored);
      (await col('treatments').findOne({ notes: fresh.notes })).should.be.ok();
    });

    it('API v1 POST entries: a re-sent reading is left, the flag kept', async ( ) => {
      const stored = await seed('entries', entry({ }));
      const res = await interleaved('entries', stored, ( ) => v1('post', 'entries/')
        .send([entry({ date: stored.date, dateString: stored.dateString, sgv: 199 })]));
      res.status.should.equal(200);
      await shouldBeLockedUnchanged('entries', stored);
    });

    it('API v1 POST devicestatus by identifier: left unchanged, 200', async ( ) => {
      const stored = await seed('devicestatus', status({ identifier: uuid() }));
      const res = await interleaved('devicestatus', stored, ( ) => v1('post', 'devicestatus/')
        .send([status({ identifier: stored.identifier, pump: { reservoir: 1 } })]));
      res.status.should.equal(200);
      await shouldBeLockedUnchanged('devicestatus', stored);
    });

    it('API v1 DELETE food by _id: refused, 422, the record kept', async ( ) => {
      const stored = await seed('food', food({ }));
      const res = await interleaved('food', stored, ( ) => v1('delete', 'food/' + stored._id));
      res.status.should.equal(422);
      await shouldBeLockedUnchanged('food', stored);
    });

    it('the socket\'s dbAdd by identifier: left unchanged', async ( ) => {
      const stored = await seed('treatments', treatment({ identifier: uuid() }));
      const reply = await interleaved('treatments', stored, ( ) => emit('dbAdd', { collection: 'treatments'
        , data: treatment({ identifier: stored.identifier, created_at: stored.created_at, notes: 'raced' }) }));
      Array.isArray(reply).should.equal(true);
      await shouldBeLockedUnchanged('treatments', stored);
    });

    it('two concurrent API v1 PUTs, one setting the flag (50 runs): the flag is never lost', async function ( ) {
      this.timeout(120000);
      let lost = 0;
      for (let i = 0; i < 50; i++) {
        const stored = await seed('treatments', treatment({ }));
        await Promise.all([
          v1('put', 'treatments/').send(Object.assign(plain(stored), { isReadOnly: true })),
          v1('put', 'treatments/').send(Object.assign(plain(stored), { notes: 'second' }))
        ]);
        if ((await storedNow('treatments', stored)).isReadOnly !== true) lost++;
      }
      lost.should.equal(0);
    });
  });
});
