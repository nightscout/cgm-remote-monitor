'use strict';

// A treatment re-sent without `_id` and matched by its fallback key (created_at
// + eventType, with the client's identity or the amounts) is answered with the
// `_id` it is stored under (BF-165).
//
// The reply to a write that matched by `identifier` already carried the
// stored `_id`, and so did an insert. A write matched by the fallback key was
// answered with the document as sent, without `_id`, and its data-update
// event lacked it too. Loop's NightscoutKit keeps the reply's `_id` to edit or
// delete the record later, and records a missing one as "NA".
//
// Synthetic values only; every record is dated in March 2019.

var request = require('supertest');
require('should');
var language = require('../lib/language')();

describe('A treatment re-sent without _id is answered with its stored _id (BF-165)', function () {
  this.timeout(15000);
  var self = this;
  var hash = 'b723e97aa97846eb92d5264f084b2823f57c4aa1';
  var FROM = '2019-03-01T00:00:00.000Z';
  var TO = '2019-04-01T00:00:00.000Z';
  var minute = 0;

  function col () {
    return self.ctx.store.collection(self.env.treatments_collection);
  }

  function nextTime () {
    minute += 1;
    return new Date(Date.UTC(2019, 2, 10, 7, minute)).toISOString();
  }

  function post (body) {
    return request(self.app).post('/api/treatments/').set('api-secret', hash).send(body).expect(200);
  }

  function put (body) {
    return request(self.app).put('/api/treatments/').set('api-secret', hash).send(body).expect(200);
  }

  function loopCarb (at, carbs) {
    return { eventType: 'Carb Correction', created_at: at, carbs: carbs, absorptionTime: 180
      , enteredBy: 'loop://iPhone', syncIdentifier: 'resend-reply-' + at };
  }

  function careportal (at, carbs) {
    return { eventType: 'Meal Bolus', created_at: at, carbs: carbs, enteredBy: 'careportal' };
  }

  async function storedIds (at) {
    return (await col().find({ created_at: at }).toArray()).map(function (doc) { return String(doc._id); });
  }

  // The data-update events emitted while fn runs.
  async function updates (fn) {
    var seen = [];
    function listener (ev) {
      if (ev && ev.type === 'treatments' && ev.op === 'update') seen.push(ev);
    }
    self.ctx.bus.on('data-update', listener);
    try {
      await fn();
    } finally {
      self.ctx.bus.removeListener('data-update', listener);
    }
    return seen;
  }

  before(function (done) {
    process.env.API_SECRET = 'this is my long pass phrase';
    self.env = require('../lib/server/env')();
    self.env.settings.authDefaultRoles = 'readable';
    self.env.settings.enable = ['careportal', 'api'];
    self.app = require('express')();
    self.app.enable('api');
    require('../lib/server/bootevent')(self.env, language).boot(function booted (ctx) {
      self.ctx = ctx;
      self.ctx.ddata = require('../lib/data/ddata')();
      self.app.use('/api', require('../lib/api/')(self.env, ctx));
      done();
    });
  });

  after(function () {
    return col().deleteMany({ created_at: { $gte: FROM, $lt: TO } });
  });

  [
    { label: 'a Loop carb entry (syncIdentifier)', make: loopCarb }
    , { label: 'a careportal entry (no client identity)', make: careportal }
  ].forEach(function (shape) {
    [false, true].forEach(function (batch) {
      var how = batch ? 'in an array' : 'as one object';

      it(shape.label + ' re-sent ' + how + ' is answered with the stored _id', async function () {
        var at = nextTime();
        var first = await post(batch ? [shape.make(at, 20)] : shape.make(at, 20));
        var id = String(first.body[0]._id);
        id.should.match(/^[0-9a-f]{24}$/);

        var again = await post(batch ? [shape.make(at, 20)] : shape.make(at, 20));
        again.body.should.have.length(1);
        again.body[0].should.have.property('_id');
        String(again.body[0]._id).should.equal(id);
        (await storedIds(at)).should.eql([id]);
      });
    });
  });

  it('each item of a batch that re-sends one record and adds another gets its own _id', async function () {
    var at = nextTime();
    var later = nextTime();
    var first = await post([careportal(at, 15)]);
    var id = String(first.body[0]._id);

    var res = await post([careportal(at, 15), careportal(later, 25)]);
    res.body.should.have.length(2);
    String(res.body[0]._id).should.equal(id);
    String(res.body[1]._id).should.match(/^[0-9a-f]{24}$/);
    String(res.body[1]._id).should.not.equal(id);
    (await storedIds(later)).should.eql([String(res.body[1]._id)]);
  });

  it('the data-update event of a re-send carries the stored _id', async function () {
    var at = nextTime();
    var first = await post([loopCarb(at, 30)]);
    var id = String(first.body[0]._id);

    var events = await updates(function () { return post([loopCarb(at, 30)]); });
    events.should.have.length(1);
    events[0].changes.should.have.length(1);
    String(events[0].changes[0]._id).should.equal(id);
  });

  it('an in-process re-send answers its callback with the stored _id', async function () {
    var at = nextTime();
    var first = await post([careportal(at, 12)]);
    var id = String(first.body[0]._id);

    var created = await new Promise(function (resolve, reject) {
      self.ctx.treatments.create(careportal(at, 12), function (err, docs) {
        if (err) return reject(err);
        resolve(docs);
      });
    });
    String(created[0]._id).should.equal(id);
  });

  it('a PUT without _id that matches by time and amounts is answered with the stored _id', async function () {
    var at = nextTime();
    var first = await post([careportal(at, 18)]);
    var id = String(first.body[0]._id);

    var res = await put(Object.assign(careportal(at, 18), { notes: 'edited' }));
    String(res.body._id).should.equal(id);
    (await storedIds(at)).should.eql([id]);
  });

  describe('Insert-once imported notes', function () {
    const assert = require('node:assert/strict');
    const crypto = require('node:crypto');
    const writes = require('../lib/storage/write-intent');
    const reads = require('../lib/server/storage-reads');
    const digest = value => crypto.createHash('sha256').update(value).digest('hex');
    const keys = [];
    function note (tidepool = false) {
      const identifier = (tidepool ? 'tidepool-alarm-' : 'import-note-') + crypto.randomBytes(32).toString('hex');
      keys.push(digest(identifier));
      const doc = {eventType: 'Note', created_at: nextTime(), notes: 'original', identifier};
      if (tidepool) Object.assign(doc, {enteredBy: 'tidepool'
        , tidepool: {type: 'deviceEvent', subType: 'alarm', alarmType: 'occlusion'}});
      return doc;
    }
    const receipts = () => self.ctx.store.collection(self.env.treatments_collection + '_import_receipts');
    const storage = () => reads.collection(self.ctx, self.env, self.env.treatments_collection, 'treatments');
    const step = (store, source = 'v1/internal') => writes.forCollectionIntent(store, 'treatments', source, {env: self.env});
    const create = (store, doc) => step(store).write({op: 'create', form: 'one', docs: [{...doc}]});
    afterEach(async function cleanReceipts () {
      await receipts().deleteMany({_id: {$in: keys.splice(0)}});
    });

    it('preserves an edit and server dates across single and mixed batch retries', async function preserveEdit () {
      const doc = note(true);
      const first = (await post(doc)).body[0];
      await put({...first, notes: 'corrected'});
      const query = {identifier: doc.identifier};
      const edited = await col().findOne(query);
      assert.equal(edited.notes, 'corrected');
      const seen = await updates(async () => {
        const result = await post([doc, loopCarb(nextTime(), 25), doc]);
        assert.equal(result.body.length, 3);
        assert.equal(result.body[0]._id, first._id);
        assert.equal(result.body[2]._id, first._id);
        assert.equal(result.body[1].carbs, 25);
        assert.equal((await post(doc)).body[0]._id, first._id);
      });
      assert.equal(seen.length, 1);
      assert.equal(seen[0].changes.length, 1);
      assert.deepEqual(await col().findOne(query), edited);
    });

    it('answers racing creates and in-batch duplicates with one stored id and one update', async function concurrentImports () {
      const doc = note();
      const seen = await updates(async () => {
        const replies = await Promise.all(Array.from({length: 8}, (_, i) => post(i % 2 ? doc : [doc, doc])));
        const ids = replies.flatMap(reply => reply.body.map(row => row._id));
        assert.deepEqual([...new Set(ids)], [digest(doc.identifier).slice(0, 24)]);
      });
      assert.equal(await col().countDocuments({identifier: doc.identifier}), 1);
      assert.equal(seen.length, 1);
      assert.equal(seen[0].changes.length, 1);
    });

    it('remembers a hard delete even after a restart without retaining the treatment', async function permanentDelete () {
      const doc = note(true);
      const first = (await post([doc])).body[0];
      await request(self.app).delete('/api/treatments/' + first._id).set('api-secret', hash).expect(200);
      const receipt = await receipts().findOne({_id: digest(doc.identifier)});
      assert.deepEqual(Object.keys(receipt).sort(), ['_id', 'recordId']);
      assert.equal(String(receipt.recordId), first._id);
      assert.equal((await create(storage(), doc)).items[0].reason, 'deleted');
      assert.equal((await post(doc)).body[0]._id, first._id);
      assert.equal(await col().countDocuments({identifier: doc.identifier}), 0);
    });

    it('protects prior imports with an arbitrary id, including soft and permanent deletion', async function legacyDelete () {
      const doc = note(true);
      const {insertedId} = await col().insertOne({...doc, isValid: false});
      assert.equal((await post(doc)).body[0]._id, String(insertedId));
      assert.equal((await col().findOne({_id: insertedId})).isValid, false);
      await step(storage(), 'v3').write({op: 'delete', form: 'permanent', target: {identifier: doc.identifier}});
      assert.equal((await post(doc)).body[0]._id, String(insertedId));
      assert.equal(await col().countDocuments({identifier: doc.identifier}), 0);
    });

    it('recovers from failures before commit and after a committed write loses its response', async function retryInterruptedWrite () {
      for (const commit of [false, true]) {
        const doc = note();
        const real = storage();
        const failing = Object.create(real);
        failing.bulkUpsert = async (...args) => {
          if (commit) await real.bulkUpsert(...args);
          throw new Error('interrupted write');
        };
        await assert.rejects(create(failing, doc), /interrupted write/);
        assert.equal(await col().countDocuments({identifier: doc.identifier}), commit ? 1 : 0);
        const retried = await create(storage(), doc);
        assert.equal(retried.items[0].outcome, commit ? 'unchanged' : 'inserted');
        assert.equal(await col().countDocuments({identifier: doc.identifier}), 1);
      }
    });

    it('does not remove the record when the deletion receipt cannot be written', async function failedReceipt () {
      const doc = note();
      await post(doc);
      const failing = storage();
      failing.importReceipts = () => { throw new Error('receipt unavailable'); };
      await assert.rejects(step(failing).write({op: 'delete', target: {filter: {identifier: doc.identifier}}}), /receipt unavailable/);
      assert.equal(await col().countDocuments({identifier: doc.identifier}), 1);
    });

    it('honours a concurrent deletion between the first lookup and the delayed insert', async function delayedInsert () {
      const doc = note();
      const real = storage();
      const delayed = Object.create(real);
      delayed.bulkUpsert = async (...args) => {
        await create(storage(), doc);
        await step(storage()).write({op: 'delete', target: {filter: {identifier: doc.identifier}}});
        return real.bulkUpsert(...args);
      };
      assert.equal((await create(delayed, doc)).items[0].reason, 'deleted');
      assert.equal(await col().countDocuments({identifier: doc.identifier}), 0);
    });

    it('recovers if the delayed insert also loses its response before the receipt recheck', async function lostRaceReply () {
      const doc = note(true);
      const real = storage();
      const delayed = Object.create(real);
      delayed.bulkUpsert = async (...args) => {
        await create(storage(), doc);
        await step(storage()).write({op: 'delete', target: {filter: {identifier: doc.identifier}}});
        await real.bulkUpsert(...args);
        throw new Error('response lost');
      };
      await assert.rejects(create(delayed, doc), /response lost/);
      assert.equal(await col().countDocuments({identifier: doc.identifier}), 1);
      assert.equal((await create(storage(), doc)).items[0].reason, 'deleted');
      assert.equal(await col().countDocuments({identifier: doc.identifier}), 0);
    });

    it('never issues a receipt for unrelated records sharing a prefix', async function unrelatedPrefix () {
      for (const fields of [{eventType: 'Bolus', insulin: 1}, {tidepool: {}}]) {
        const doc = note(true);
        const first = (await post({...doc, ...fields})).body[0];
        await request(self.app).delete('/api/treatments/' + first._id).set('api-secret', hash).expect(200);
        assert.equal(await receipts().countDocuments({_id: digest(doc.identifier)}), 0);
        assert.equal((await create(storage(), doc)).items[0].outcome, 'inserted');
      }
    });

    it('keeps refuse mode and the normal replacement policy for ordinary imports', async function resendModes () {
      const doc = note(true);
      await post(doc);
      const prior = self.env.write;
      try {
        self.env.write = {...prior, resend: 'refuse'};
        assert.equal((await post([doc])).body[0].refused.status, 409);
      } finally { self.env.write = prior; }
      for (const other of [note(), {...note(true), eventType: 'Bolus', insulin: 1}, {...note(true), tidepool: {}}]) {
        if (!other.tidepool) other.identifier = 'ordinary-' + other.identifier.slice(-32);
        await post(other);
        await post({...other, notes: 'updated'});
        assert.equal((await col().findOne({identifier: other.identifier})).notes, 'updated');
      }
    });
  });
});
