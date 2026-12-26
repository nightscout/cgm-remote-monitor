'use strict';

// BF-250, completed: no write path changes, replaces, merges into or removes
// a stored record marked read-only (isReadOnly, readOnly or readonly true),
// whoever the caller. It protects read-only records only: an ordinary record
// is changed by a re-send as before. The check is the write step's read-only guard
// (lib/storage/write-intent.js guardOf, guardedStorage, refuseGuarded); API v3
// decides it in its routes.
//
// What each path answers (maintainer, 2026-12-25: reject), with API v3's
// wording and 422:
//   - API v3 POST, PUT, PATCH and DELETE, API v1 PUT and DELETE by id: 422;
//   - API v1 POST by identifier, _id or dedupe key, and in-process creates:
//     that item is refused in its slot (refused.status 422), the others are
//     stored; the reply's own status is the batch rules' (400 when every item
//     is refused: lib/api/shared/batch-reply.js);
//   - the socket's dbAdd: the refused slot dbUpdate uses, the others stored;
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

  // One refused slot: the item as sent without _id, naming no stored record.
  function shouldBeRefusedSlot (slot) {
    should.exist(slot);
    slot.refused.should.eql({ status: 422, message: READ_ONLY_MESSAGE, rules: [{ rule: 'read-only', field: 'isReadOnly' }] });
    assert.equal(slot._id, undefined);
  }

  // A v1 POST whose every item is refused: the batch rules' 400, API v3's wording.
  function shouldBeRefused (res) {
    res.status.should.equal(400);
    res.body.message.should.equal(READ_ONLY_MESSAGE);
  }

  // A v1 POST of a refused item and an ordinary one: 200, one slot each.
  function shouldBeMixed (res) {
    res.status.should.equal(200);
    res.body.length.should.equal(2);
    shouldBeRefusedSlot(res.body[0]);
    res.headers.warning.should.match(/1 of 2 \w+ refused/);
    res.headers.warning.should.not.match(/WRITE_VALIDATION/);
    should.exist(res.body[1]._id);
    should.not.exist(res.body[1].refused);
  }

  // The bus events `act` caused.
  async function eventsOf (act) {
    const seen = [ ];
    const bus = self.instance.ctx.bus;
    const names = ['data-update', 'data-received', 'storage-socket-create', 'storage-socket-update'];
    const listeners = names.map((name) => (payload) => seen.push({ name, payload }));
    names.forEach((name, i) => bus.on(name, listeners[i]));
    try { await act(); } finally { names.forEach((name, i) => bus.removeListener(name, listeners[i])); }
    return seen;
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
  describe('API v1 POST: an item that matches a read-only record is refused in its slot', function ( ) {
    for (const field of ['isReadOnly', 'readOnly', 'readonly']) {
      it(`treatments by identifier (${field}); the control is replaced`, async ( ) => {
        const identifier = uuid();
        const locked = await seed('treatments', treatment({ identifier }), field);
        const res = await v1('post', 'treatments/').send(treatment({ identifier, created_at: locked.created_at, notes: 'changed' }));
        shouldBeRefused(res);
        await shouldBeUnchanged('treatments', locked);

        const open = await seed('treatments', treatment({ identifier: uuid() }));
        const ok = await v1('post', 'treatments/').send(treatment({ identifier: open.identifier, created_at: open.created_at, notes: 'changed' }));
        ok.status.should.equal(200);
        (await storedNow('treatments', open)).notes.should.equal('changed');
      });
    }

    it('treatments batch: the read-only one by its dedupe key refused, the new one stored, one slot each', async ( ) => {
      const locked = await seed('treatments', treatment({ }), true);
      const fresh = treatment({ notes: tag() });
      const res = await v1('post', 'treatments/').send([treatment({ created_at: locked.created_at, notes: 'changed' }), fresh]);
      shouldBeMixed(res);
      await shouldBeUnchanged('treatments', locked);
      (await col('treatments').findOne({ notes: fresh.notes })).should.be.ok();

      const open = await seed('treatments', treatment({ }));
      await v1('post', 'treatments/').send([treatment({ created_at: open.created_at, notes: 'changed' }), treatment({ })]).expect(200);
      (await storedNow('treatments', open)).notes.should.equal('changed');
    });

    it('treatments by _id', async ( ) => {
      const locked = await seed('treatments', treatment({ }), true);
      const res = await v1('post', 'treatments/').send(treatment({ _id: String(locked._id), notes: 'changed' }));
      shouldBeRefused(res);
      await shouldBeUnchanged('treatments', locked);
    });

    it('entries by sysTime and type; the control is merged', async ( ) => {
      const locked = await seed('entries', entry({ }), true);
      shouldBeRefused(await v1('post', 'entries/').send([entry({ date: locked.date, dateString: locked.dateString, sgv: 199 })]));
      const fresh = entry({ });
      shouldBeMixed(await v1('post', 'entries/').send([entry({ date: locked.date, dateString: locked.dateString, sgv: 199 }), fresh]));
      should.exist(await col('entries').findOne({ date: fresh.date }));
      await shouldBeUnchanged('entries', locked);

      const open = await seed('entries', entry({ }));
      await v1('post', 'entries/').send([entry({ date: open.date, dateString: open.dateString, sgv: 199 })]).expect(200);
      (await storedNow('entries', open)).sgv.should.equal(199);
    });

    it('devicestatus by identifier; the control is replaced', async ( ) => {
      const locked = await seed('devicestatus', status({ identifier: uuid() }), true);
      shouldBeRefused(await v1('post', 'devicestatus/').send([status({ identifier: locked.identifier, pump: { reservoir: 1 } })]));
      const fresh = status({ });
      shouldBeMixed(await v1('post', 'devicestatus/').send([status({ identifier: locked.identifier, pump: { reservoir: 1 } }), fresh]));
      should.exist(await col('devicestatus').findOne({ created_at: fresh.created_at }));
      await shouldBeUnchanged('devicestatus', locked);

      const open = await seed('devicestatus', status({ identifier: uuid() }));
      await v1('post', 'devicestatus/').send([status({ identifier: open.identifier, pump: { reservoir: 1 } })]).expect(200);
      (await storedNow('devicestatus', open)).pump.reservoir.should.equal(1);
    });

    it('food by _id; the control is merged', async ( ) => {
      const locked = await seed('food', food({ }), true);
      shouldBeRefused(await v1('post', 'food/').send([food({ _id: String(locked._id), name: locked.name, carbs: 99 })]));
      const fresh = food({ });
      shouldBeMixed(await v1('post', 'food/').send([food({ _id: String(locked._id), name: locked.name, carbs: 99 }), fresh]));
      should.exist(await col('food').findOne({ name: fresh.name }));
      await shouldBeUnchanged('food', locked);

      const open = await seed('food', food({ }));
      await v1('post', 'food/').send([food({ _id: String(open._id), name: open.name, carbs: 99 })]).expect(200);
      (await storedNow('food', open)).carbs.should.equal(99);
    });

    it('activity by identifier; the control is merged', async ( ) => {
      const locked = await seed('activity', activity({ identifier: uuid() }), true);
      shouldBeRefused(await v1('post', 'activity/').send([activity({ identifier: locked.identifier, created_at: locked.created_at, steps: 5 })]));
      const fresh = activity({ });
      shouldBeMixed(await v1('post', 'activity/').send([activity({ identifier: locked.identifier, created_at: locked.created_at, steps: 5 }), fresh]));
      should.exist(await col('activity').findOne({ created_at: fresh.created_at }));
      await shouldBeUnchanged('activity', locked);

      const open = await seed('activity', activity({ identifier: uuid() }));
      await v1('post', 'activity/').send([activity({ identifier: open.identifier, created_at: open.created_at, steps: 5 })]).expect(200);
      (await storedNow('activity', open)).steps.should.equal(5);
    });

    it('profile by _id; the control is merged', async ( ) => {
      const locked = await seed('profile', profile({ }), true);
      shouldBeRefused(await v1('post', 'profile/').send([profile({ _id: String(locked._id), startDate: locked.startDate, units: 'mmol' })]));
      const fresh = profile({ });
      shouldBeMixed(await v1('post', 'profile/').send([profile({ _id: String(locked._id), startDate: locked.startDate, units: 'mmol' }), fresh]));
      should.exist(await col('profile').findOne({ startDate: fresh.startDate }));
      await shouldBeUnchanged('profile', locked);

      const open = await seed('profile', profile({ }));
      await v1('post', 'profile/').send([profile({ _id: String(open._id), startDate: open.startDate, units: 'mmol' })]).expect(200);
      (await storedNow('profile', open)).units.should.equal('mmol');
    });
  });

  describe('API v1 POST, further cases', function ( ) {
    it('per-item results (?results=items): the item is refused, 422, API v3\'s wording', async ( ) => {
      const locked = await seed('treatments', treatment({ identifier: uuid() }), true);
      const res = await v1('post', 'treatments/?results=items').send([treatment({ identifier: locked.identifier, notes: 'changed' }), treatment({ })]);
      res.status.should.equal(200);
      res.body.items[0].outcome.should.equal('refused');
      res.body.items[0].status.should.equal(422);
      res.body.items[0].reason.should.equal(READ_ONLY_MESSAGE);
      res.body.items[1].outcome.should.equal('inserted');
      await shouldBeUnchanged('treatments', locked);
    });

    // 15.0.6 and earlier stored a 24-hex _id as the string itself; a write by
    // that id replaces the record under the ObjectId and removes the string one.
    for (const [name, make, path] of [['treatments', treatment, 'treatments/'], ['food', food, 'food/']
      , ['activity', activity, 'activity/'], ['profile', profile, 'profile/']]) {
      it(`${name}: POST and PUT by _id of a read-only record stored with a string _id are refused, no copy beside it`, async ( ) => {
        const hex = crypto.randomBytes(12).toString('hex');
        const locked = await seed(name, make({ _id: hex }), true);
        const { ObjectId } = require('mongodb');
        const body = Object.assign(plain(locked), { note: 'changed' });
        delete body.isReadOnly;
        shouldBeRefused(await v1('post', path).send([body]));
        await v1('put', path).send(body).expect(422);
        assert.equal(await col(name).findOne({ _id: new ObjectId(hex) }), null);
        await shouldBeUnchanged(name, locked);
      });
    }

    it('a refused item is announced to no one; the others are', async ( ) => {
      const locked = await seed('treatments', treatment({ identifier: uuid() }), true);
      const changed = ( ) => treatment({ identifier: locked.identifier, created_at: locked.created_at, notes: 'refused' });
      const updates = (seen) => seen.filter((e) => e.name === 'data-update');
      updates(await eventsOf(( ) => v1('post', 'treatments/').send([changed()]))).should.eql([ ]);
      const lockedEntry = await seed('entries', entry({ }), true);
      updates(await eventsOf(( ) => v1('post', 'entries/')
        .send([entry({ date: lockedEntry.date, dateString: lockedEntry.dateString, sgv: 199 })]))).should.eql([ ]);
      const mixed = updates(await eventsOf(( ) => v1('post', 'treatments/').send([changed(), treatment({ })])));
      mixed.length.should.equal(1);
      mixed[0].payload.changes.length.should.equal(1);
      mixed[0].payload.changes[0].notes.should.not.equal('refused');
    });

    // An item sent by the _id of a read-only record removes nothing: not the
    // string-form record beside it either (each other item still removes its own).
    for (const [name, make, path] of [['treatments', treatment, 'treatments/'], ['food', food, 'food/'], ['activity', activity, 'activity/']]) {
      it(`${name}: POST by _id of a read-only record leaves an ordinary string-form twin; the control's twin is removed`, async ( ) => {
        const { ObjectId } = require('mongodb');
        const pair = async (readOnly) => {
          const hex = crypto.randomBytes(12).toString('hex');
          return [await seed(name, make({ _id: new ObjectId(hex) }), readOnly), await seed(name, make({ _id: hex }))];
        };
        const resend = (doc) => Object.assign(plain(doc), { isReadOnly: undefined, note: 'changed' });
        const [locked, twin] = await pair(true);
        shouldBeRefused(await v1('post', path).send(resend(locked)));
        shouldBeRefused(await v1('post', path).send([resend(locked)]));
        await shouldBeUnchanged(name, twin);
        const [open, openTwin] = await pair(false);
        shouldBeMixed(await v1('post', path).send([resend(locked), resend(open)]));
        await shouldBeUnchanged(name, locked);
        await shouldBeUnchanged(name, twin);
        (await storedNow(name, open)).note.should.equal('changed');
        assert.equal(await storedNow(name, openTwin), null);
      });
    }

    for (const form of ['ObjectId', 'string']) {
      it(`devicestatus by _id (stored as ${form}): refused, the other stored; the control is answered as stored`, async ( ) => {
        const hex = crypto.randomBytes(12).toString('hex');
        const _id = form === 'string' ? hex : new (require('mongodb').ObjectId)(hex);
        const locked = await seed('devicestatus', status({ _id }), true);
        const sent = ( ) => status({ _id: hex, pump: { reservoir: 1 } });
        shouldBeRefused(await v1('post', 'devicestatus/').send(sent()));
        const fresh = status({ });
        shouldBeMixed(await v1('post', 'devicestatus/').send([sent(), fresh]));
        should.exist(await col('devicestatus').findOne({ created_at: fresh.created_at }));
        const res = await v1('post', 'devicestatus/?results=items').send([sent(), status({ })]);
        res.body.items[0].outcome.should.equal('refused');
        res.body.items[0].status.should.equal(422);
        await shouldBeUnchanged('devicestatus', locked);

        const open = await seed('devicestatus', status({ }));
        const ok = await v1('post', 'devicestatus/').send([status({ _id: String(open._id), pump: { reservoir: 1 } })]).expect(200);
        ok.body[0]._id.should.equal(String(open._id));
        should.not.exist(ok.body[0].refused);
        await shouldBeUnchanged('devicestatus', open);
      });
    }

    it('a pre-bolus whose derived carbs match a read-only record is refused whole; the control stores both', async ( ) => {
      const later = (doc) => new Date(new Date(doc.created_at).getTime() + 15 * 60000).toISOString();
      const meal = ( ) => treatment({ eventType: 'Meal Bolus', preBolus: 15, carbs: 30, insulin: 1 });
      const sent = meal();
      const locked = await seed('treatments', treatment({ eventType: 'Meal Bolus', created_at: later(sent), carbs: 5 }), true);
      const seen = await eventsOf(async ( ) => shouldBeRefused(await v1('post', 'treatments/').send(sent)));
      seen.filter((e) => e.name === 'data-update').should.eql([ ]);
      const other = meal();
      shouldBeMixed(await v1('post', 'treatments/').send([sent, other]));
      assert.equal(await col('treatments').findOne({ notes: sent.notes }), null);
      await shouldBeUnchanged('treatments', locked);
      const both = await col('treatments').find({ notes: other.notes }).sort({ created_at: 1 }).toArray();
      both.map((doc) => [doc.created_at, doc.insulin, doc.carbs]).should.eql([[other.created_at, 1, undefined], [later(other), undefined, 30]]);
    });

    it('in-process creates answer the same refused slot, the other item stored', async ( ) => {
      const { ctx } = self.instance;
      const locked = await seed('treatments', treatment({ identifier: uuid() }), true);
      const slots = await new Promise((resolve, reject) => ctx.treatments.create(
        [treatment({ identifier: locked.identifier, notes: 'changed' }), treatment({ })]
        , (err, docs) => err ? reject(err) : resolve(docs)));
      shouldBeRefusedSlot(slots[0]);
      should.exist(slots[1]._id);
      await shouldBeUnchanged('treatments', locked);
      const lockedEntry = await seed('entries', entry({ }), true);
      const entries = await ctx.entries.create([entry({ date: lockedEntry.date, dateString: lockedEntry.dateString, sgv: 199 }), entry({ })]);
      shouldBeRefusedSlot(entries[0]);
      should.exist(entries[1]._id);
      await shouldBeUnchanged('entries', lockedEntry);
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

    for (const [name, make] of [['treatments', treatment], ['entries', entry], ['devicestatus', status]]) {
      it(`DELETE ${name} by id: a read-only record is refused, 422, no event; the control is removed`, async ( ) => {
        const locked = await seed(name, make({ }), true);
        const seen = await eventsOf(async ( ) => {
          const res = await v1('delete', name + '/' + locked._id);
          res.status.should.equal(422);
          res.body.message.should.equal(READ_ONLY_MESSAGE);
        });
        seen.should.eql([ ]);
        await shouldBeUnchanged(name, locked);
        const open = await seed(name, make({ }));
        await v1('delete', name + '/' + open._id).expect(200);
        assert.equal(await storedNow(name, open), null);
      });
    }

    it('DELETE treatments by query, or with * for the id: read-only records are kept, the rest removed', async ( ) => {
      const locked = await seed('treatments', treatment({ }), true);
      for (const path of ['treatments/', 'treatments/*']) {
        const open = await seed('treatments', treatment({ }));
        await v1('delete', path + '?find[enteredBy]=' + TAG + '&count=1000').expect(200);
        await shouldBeUnchanged('treatments', locked);
        assert.equal(await storedNow('treatments', open), null);
      }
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
  describe('the socket\'s dbAdd: a document that matches a read-only record is refused in its slot', function ( ) {
    it('treatments by identifier; the control is replaced', async ( ) => {
      const locked = await seed('treatments', treatment({ identifier: uuid() }), true);
      const reply = await emit('dbAdd', { collection: 'treatments', data: treatment({ identifier: locked.identifier, created_at: locked.created_at, notes: 'changed' }) });
      assert(Array.isArray(reply), JSON.stringify(reply));
      reply.length.should.equal(1);
      shouldBeRefusedSlot(reply[0]);
      await shouldBeUnchanged('treatments', locked);

      const open = await seed('treatments', treatment({ identifier: uuid() }));
      await emit('dbAdd', { collection: 'treatments', data: treatment({ identifier: open.identifier, created_at: open.created_at, notes: 'changed' }) });
      (await storedNow('treatments', open)).notes.should.equal('changed');
    });

    it('treatments by the similar match (created_at within 2 s); the control moves', async ( ) => {
      const locked = await seed('treatments', treatment({ eventType: 'Correction Bolus', insulin: 1.5 }), true);
      const moved = new Date(new Date(locked.created_at).getTime() + 1000).toISOString();
      const reply = await emit('dbAdd', { collection: 'treatments', data: treatment({ eventType: 'Correction Bolus', insulin: 1.5, created_at: moved }) });
      shouldBeRefusedSlot(reply[0]);
      await shouldBeUnchanged('treatments', locked);

      const open = await seed('treatments', treatment({ eventType: 'Correction Bolus', insulin: 2.5 }));
      const later = new Date(new Date(open.created_at).getTime() + 1000).toISOString();
      await emit('dbAdd', { collection: 'treatments', data: treatment({ eventType: 'Correction Bolus', insulin: 2.5, created_at: later }) });
      (await storedNow('treatments', open)).created_at.should.equal(later);
    });

    it('devicestatus by identifier', async ( ) => {
      const locked = await seed('devicestatus', status({ identifier: uuid() }), true);
      const reply = await emit('dbAdd', { collection: 'devicestatus', data: status({ identifier: locked.identifier, created_at: locked.created_at, pump: { reservoir: 1 } }) });
      shouldBeRefusedSlot(reply[0]);
      await shouldBeUnchanged('devicestatus', locked);
    });

    // These matches write nothing for any record, so the refusal is decided on
    // the record the match read; an ordinary one is answered as stored.
    for (const [name, make, change] of [['treatments', treatment, { notes: 'changed' }], ['devicestatus', status, { pump: { reservoir: 1 } }]]) {
      for (const by of ['NSCLIENT_ID', 'created_at', '_id']) {
        it(`${name} by ${by}: refused; the control is answered with the stored record`, async ( ) => {
          const own = by === 'NSCLIENT_ID' ? ( ) => ({ NSCLIENT_ID: tag() }) : ( ) => ({ });
          const sent = (doc) => make(Object.assign({ created_at: doc.created_at }, by === 'created_at' ? { } : { [by]: String(doc[by]) }, change));
          const locked = await seed(name, make(own()), true);
          const fresh = make({ created_at: minutesAgo(90) });
          const reply = await emit('dbAdd', { collection: name, data: [sent(locked), fresh] });
          reply.length.should.equal(2);
          shouldBeRefusedSlot(reply[0]);
          should.exist(await col(name).findOne({ created_at: fresh.created_at }));
          await shouldBeUnchanged(name, locked);

          const open = await seed(name, make(own()));
          const ok = await emit('dbAdd', { collection: name, data: sent(open) });
          String(ok[0]._id).should.equal(String(open._id));
          should.not.exist(ok[0].refused);
          await shouldBeUnchanged(name, open);
        });
      }
    }

    it('profile by startDate; the control is merged', async ( ) => {
      const locked = await seed('profile', profile({ }), true);
      const reply = await emit('dbAdd', { collection: 'profile', data: profile({ startDate: locked.startDate, units: 'mmol' }) });
      shouldBeRefusedSlot(reply[0]);
      await shouldBeUnchanged('profile', locked);

      const open = await seed('profile', profile({ }));
      await emit('dbAdd', { collection: 'profile', data: profile({ startDate: open.startDate, units: 'mmol' }) });
      (await storedNow('profile', open)).units.should.equal('mmol');
    });

    it('food by identifier', async ( ) => {
      const locked = await seed('food', food({ identifier: uuid() }), true);
      const reply = await emit('dbAdd', { collection: 'food', data: food({ identifier: locked.identifier, carbs: 99 }) });
      shouldBeRefusedSlot(reply[0]);
      await shouldBeUnchanged('food', locked);
    });

    for (const [name, make, change] of [['treatments', treatment, { notes: 'changed' }], ['devicestatus', status, { pump: { reservoir: 1 } }]
      , ['food', food, { carbs: 99 }], ['entries', entry, { sgv: 199 }]]) {
      it(`${name}, an array of a refused document and an ordinary one: one slot each, only the ordinary one stored and announced`, async ( ) => {
        const locked = await seed(name, make({ identifier: uuid() }), true);
        const time = locked.created_at ? { created_at: locked.created_at } : { };
        const fresh = make({ identifier: uuid() });
        let reply;
        const seen = await eventsOf(async ( ) => {
          reply = await emit('dbAdd', { collection: name, data: [make(Object.assign({ identifier: locked.identifier }, time, change)), fresh] });
        });
        reply.length.should.equal(2);
        shouldBeRefusedSlot(reply[0]);
        should.exist(reply[1]._id);
        should.exist(await col(name).findOne({ identifier: fresh.identifier }));
        seen.filter((e) => e.name === 'data-update').length.should.equal(1);
        await shouldBeUnchanged(name, locked);
      });
    }
  });

  // -------------------------------------------------------------------- API v3
  describe('API v3', function ( ) {
    it('POST that matches a read-only record by identifier: 422, no event; the control is replaced', async ( ) => {
      const locked = await seed('treatments', treatment({ identifier: uuid(), date: Date.now() - 7200000, utcOffset: 0, app: TAG }), true);
      const seen = await eventsOf(async ( ) => {
        const res = await v3('post', 'treatments').send({ identifier: locked.identifier, date: locked.date, utcOffset: 0, app: TAG
          , eventType: 'Note', notes: 'changed', enteredBy: TAG, isReadOnly: false });
        res.status.should.equal(422);
        res.body.message.should.equal(READ_ONLY_MESSAGE);
      });
      seen.should.eql([ ]);
      await shouldBeUnchanged('treatments', locked);

      const open = await seed('treatments', treatment({ identifier: uuid(), date: Date.now() - 7300000, utcOffset: 0, app: TAG }));
      await v3('post', 'treatments').send({ identifier: open.identifier, date: open.date, utcOffset: 0, app: TAG
        , eventType: 'Note', notes: 'changed', enteredBy: TAG }).expect(function (r) { assert.equal(r.status, 200, JSON.stringify(r.body)); });
      (await storedNow('treatments', open)).notes.should.equal('changed');
    });

    it('POST that loses the identifier race to a read-only record: 422, as the route answers a match', async ( ) => {
      const Collection = require('mongodb').Collection;
      const locked = treatment({ identifier: uuid(), date: Date.now() - 7350000, utcOffset: 0, app: TAG });
      const orig = Collection.prototype.insertOne;
      let seeded;
      Collection.prototype.insertOne = async function raced (doc) {
        if (!seeded && doc.identifier === locked.identifier) {
          seeded = Object.assign({ _id: new (require('mongodb').ObjectId)(), srvCreated: OLD, srvModified: OLD, isReadOnly: true }, locked);
          await orig.call(this, seeded);
        }
        return orig.apply(this, arguments);
      };
      try {
        const res = await v3('post', 'treatments').send({ identifier: locked.identifier, date: locked.date, utcOffset: 0, app: TAG
          , eventType: 'Note', notes: 'changed', enteredBy: TAG });
        should.exist(seeded);
        res.status.should.equal(422);
        res.body.message.should.equal(READ_ONLY_MESSAGE);
      } finally { Collection.prototype.insertOne = orig; }
      await shouldBeUnchanged('treatments', seeded);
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
    it('treatments: a re-send merges into an ordinary record; a read-only one is refused', async ( ) => {
      const open = await seed('treatments', treatment({ identifier: uuid() }));
      await v1('post', 'treatments/', self.jwt.create)
        .send(treatment({ identifier: open.identifier, created_at: open.created_at, notes: 'changed' })).expect(200);
      (await storedNow('treatments', open)).notes.should.equal('changed');

      const locked = await seed('treatments', treatment({ identifier: uuid() }), true);
      const res = await v1('post', 'treatments/', self.jwt.create)
        .send(treatment({ identifier: locked.identifier, created_at: locked.created_at, notes: 'changed' }));
      shouldBeRefused(res);
      await shouldBeUnchanged('treatments', locked);
    });

    it('entries: a re-sent reading merges into an ordinary one; a read-only one is refused', async ( ) => {
      const open = await seed('entries', entry({ }));
      await v1('post', 'entries/', self.jwt.create).send([entry({ date: open.date, dateString: open.dateString, sgv: 199 })]).expect(200);
      (await storedNow('entries', open)).sgv.should.equal(199);

      const locked = await seed('entries', entry({ }), true);
      const res = await v1('post', 'entries/', self.jwt.create).send([entry({ date: locked.date, dateString: locked.dateString, sgv: 199 })]);
      shouldBeRefused(res);
      await shouldBeUnchanged('entries', locked);
    });

    it('devicestatus: a re-send by identifier replaces an ordinary status; a read-only one is refused', async ( ) => {
      const open = await seed('devicestatus', status({ identifier: uuid() }));
      await v1('post', 'devicestatus/', self.jwt.create).send([status({ identifier: open.identifier, pump: { reservoir: 1 } })]).expect(200);
      (await storedNow('devicestatus', open)).pump.reservoir.should.equal(1);

      const locked = await seed('devicestatus', status({ identifier: uuid() }), true);
      const res = await v1('post', 'devicestatus/', self.jwt.create).send([status({ identifier: locked.identifier, pump: { reservoir: 1 } })]);
      shouldBeRefused(res);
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

    it('API v1 POST treatments by identifier: refused, the flag kept', async ( ) => {
      const stored = await seed('treatments', treatment({ identifier: uuid() }));
      const res = await interleaved('treatments', stored, ( ) => v1('post', 'treatments/')
        .send(treatment({ identifier: stored.identifier, created_at: stored.created_at, notes: 'raced' })));
      shouldBeRefused(res);
      await shouldBeLockedUnchanged('treatments', stored);
    });

    it('API v1 POST treatments batch: the raced record is refused, the others are stored', async ( ) => {
      const stored = await seed('treatments', treatment({ identifier: uuid() }));
      const fresh = treatment({ });
      const res = await interleaved('treatments', stored, ( ) => v1('post', 'treatments/')
        .send([treatment({ identifier: stored.identifier, created_at: stored.created_at, notes: 'raced' }), fresh]));
      shouldBeMixed(res);
      await shouldBeLockedUnchanged('treatments', stored);
      (await col('treatments').findOne({ notes: fresh.notes })).should.be.ok();
    });

    it('API v1 POST entries by identifier: refused, the flag kept', async ( ) => {
      const stored = await seed('entries', entry({ identifier: uuid() }));
      const res = await interleaved('entries', stored, ( ) => v1('post', 'entries/')
        .send([entry({ identifier: stored.identifier, date: stored.date, dateString: stored.dateString, sgv: 199 })]));
      shouldBeRefused(res);
      await shouldBeLockedUnchanged('entries', stored);
    });

    // No unique index holds a time key (sysTime and type), so the conditioned
    // upsert that no longer matches the record stores a new one, and says so.
    it('API v1 POST entries by sysTime and type: the record is kept as it is, the sent entry is stored as its own', async ( ) => {
      const stored = await seed('entries', entry({ }));
      const res = await interleaved('entries', stored, ( ) => v1('post', 'entries/')
        .send([entry({ date: stored.date, dateString: stored.dateString, sgv: 199 })]));
      res.status.should.equal(200);
      String(res.body[0]._id).should.not.equal(String(stored._id));
      (await col('entries').findOne({ sgv: 199, date: stored.date })).should.be.ok();
      await shouldBeLockedUnchanged('entries', stored);
    });

    it('API v1 POST devicestatus by identifier: refused', async ( ) => {
      const stored = await seed('devicestatus', status({ identifier: uuid() }));
      const res = await interleaved('devicestatus', stored, ( ) => v1('post', 'devicestatus/')
        .send([status({ identifier: stored.identifier, pump: { reservoir: 1 } })]));
      shouldBeRefused(res);
      await shouldBeLockedUnchanged('devicestatus', stored);
    });

    it('API v1 DELETE food by _id: refused, 422, the record kept', async ( ) => {
      const stored = await seed('food', food({ }));
      const res = await interleaved('food', stored, ( ) => v1('delete', 'food/' + stored._id));
      res.status.should.equal(422);
      await shouldBeLockedUnchanged('food', stored);
    });

    it('the socket\'s dbAdd by identifier: refused', async ( ) => {
      const stored = await seed('treatments', treatment({ identifier: uuid() }));
      const reply = await interleaved('treatments', stored, ( ) => emit('dbAdd', { collection: 'treatments'
        , data: treatment({ identifier: stored.identifier, created_at: stored.created_at, notes: 'raced' }) }));
      shouldBeRefusedSlot(reply[0]);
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
