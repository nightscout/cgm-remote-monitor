'use strict';

// BF-221: a v1 treatments PUT announced the write (`data-received`, which
// makes the server reload its data and push it to every open page) when the
// write started, not when it finished. The reload could read the treatment
// from before the edit, so open pages showed the edit only at a later reload,
// up to about a minute after. BF-195 fixed the same order for profiles.
//
// Each PUT here is watched on the server's bus: when `data-received` fires,
// the listener reads the treatment back at once, as the reload does, and the
// edit must already be there. Several edits in a row, so a race shows.
// Through HTTP against the booted server. Synthetic values only.

var request = require('supertest');
var should = require('should');
var ObjectID = require('mongodb').ObjectId;
var language = require('../lib/language')();

describe('v1 treatments PUT announces the edit after it is written (BF-221)', function () {
  this.timeout(15000);
  var self = this;
  var known = 'b723e97aa97846eb92d5264f084b2823f57c4aa1';
  var api = require('../lib/api/');
  var NOTE = 'treatments-put-announce-test';
  var ID = '5f3300000000000000000c01';
  var CREATED = '2021-08-09T10:11:00.000Z';

  function collection () {
    return self.ctx.store.collection(self.env.treatments_collection);
  }

  function dropAll () {
    return collection().deleteMany({ notes: NOTE });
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
      self.app.use('/api', api(self.env, ctx));
      dropAll().then(function () { done(); }, done);
    });
  });

  after(dropAll);

  // The carbs stored when `data-received` fires for this PUT.
  function carbsAtAnnouncement () {
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        self.ctx.bus.removeListener('data-received', announced);
        reject(new Error('no data-received within 2 s of the PUT'));
      }, 2000);
      function announced () {
        clearTimeout(timer);
        collection().findOne({ _id: new ObjectID(ID) }).then(function (doc) {
          resolve(doc && doc.carbs);
        }, reject);
      }
      self.ctx.bus.once('data-received', announced);
    });
  }

  it('the reload triggered by each PUT reads the edited treatment', async function () {
    await collection().insertOne({ _id: new ObjectID(ID), eventType: 'Carb Correction', created_at: CREATED, carbs: 10, notes: NOTE });
    for (var carbs = 11; carbs <= 18; carbs++) {
      var seen = carbsAtAnnouncement();
      var res = await request(self.app).put('/api/treatments/').set('api-secret', known)
        .send({ _id: ID, eventType: 'Carb Correction', created_at: CREATED, carbs: carbs, notes: NOTE })
        .expect(200);
      res.body.carbs.should.equal(carbs);
      should(await seen).equal(carbs, 'carbs stored when the PUT of ' + carbs + ' was announced');
    }
  });

  describe('failed treatment writes (BF-256)', function failedWrites () {
    let original, updates, reloads, remaining;
    function updated (event) {
      if (event.type === 'treatments') updates.push(event);
    }
    function reload () { reloads++; }

    beforeEach(async function interceptWrites () {
      await dropAll();
      original = self.ctx.store.collection;
      remaining = 0;
      updates = [];
      reloads = 0;
      self.ctx.bus.on('data-update', updated);
      self.ctx.bus.on('data-received', reload);
      self.ctx.store.collection = function wrap (name) {
        const raw = original.call(this, name);
        if (name !== self.env.treatments_collection) return raw;
        return new Proxy(raw, {
          get (target, key) {
            if (['bulkWrite', 'replaceOne', 'updateOne'].includes(key)) {
              return async function write (...args) {
                if (key === 'bulkWrite' && remaining === 1) {
                  const result = await target.bulkWrite(args[0].slice(0, 1), args[1]);
                  throw Object.assign(new Error('synthetic ordered bulk failure'), {result});
                }
                if (remaining-- <= 0) throw new Error('synthetic treatment write failure');
                return target[key](...args);
              };
            }
            const value = target[key];
            return typeof value === 'function' ? value.bind(target) : value;
          }
        });
      };
    });

    afterEach(function restore () {
      self.ctx.store.collection = original;
      self.ctx.bus.removeListener('data-update', updated);
      self.ctx.bus.removeListener('data-received', reload);
    });

    async function readBack () {
      const res = await request(self.app).get('/api/treatments.json').set('api-secret', known)
        .query({'find[created_at][$gte]': CREATED, 'find[created_at][$lt]': '2021-08-09T10:30:00.000Z'}).expect(200);
      return res.body.filter(t => t.notes === NOTE).map(t => t._id);
    }

    function meal () {
      return {created_at: CREATED, eventType: 'Meal Bolus', carbs: 20, insulin: 1, notes: NOTE};
    }

    it('does not announce a failed single create or return a saved document', async function single () {
      const result = await new Promise(resolve => self.ctx.treatments.create(meal(), (error, docs) => resolve({error, docs})));
      should(result.error).be.ok();
      result.docs.should.eql([]);
      updates.should.eql([]);
      reloads.should.equal(0);
    });

    for (const method of ['post', 'put']) {
      it('keeps both announcements silent when a ' + method + ' fails', async function failedRequest () {
        const body = method === 'post' ? [meal(), {...meal(), created_at: '2021-08-09T10:12:00.000Z'}] : {...meal(), _id: ID};
        await request(self.app)[method]('/api/treatments/').set('api-secret', known).send(body).expect(500);
        updates.should.eql([]);
        reloads.should.equal(0);
        (await collection().countDocuments({notes: NOTE})).should.equal(0);
      });
    }

    for (const sequential of [true, false]) {
      it('reloads the committed prefix of a failed ' + (sequential ? 'sequential' : 'ordered bulk') + ' batch', async function partial () {
        remaining = 1;
        const next = {...meal(), created_at: '2021-08-09T10:12:00.000Z'};
        if (sequential) next.preBolus = 15;
        await request(self.app).post('/api/treatments/').set('api-secret', known).send([meal(), next]).expect(500);
        const stored = await collection().find({notes: NOTE}).toArray();
        stored.length.should.equal(1);
        stored[0].created_at.should.equal(CREATED);
        updates.flatMap(event => event.changes.map(t => t.created_at)).should.eql(sequential ? [CREATED] : []);
        reloads.should.equal(1);
        (await readBack()).should.eql([String(stored[0]._id)]);
      });
    }

    it('reports a failed pre-bolus and publishes only the committed parent', async function failedChild () {
      remaining = 1;
      await request(self.app).post('/api/treatments/').set('api-secret', known)
        .send({...meal(), preBolus: 15}).expect(500);
      const stored = await collection().find({notes: NOTE}).toArray();
      stored.length.should.equal(1);
      updates.length.should.equal(1);
      updates[0].changes.length.should.equal(1);
      const change = updates[0].changes[0];
      String(change._id).should.equal(String(stored[0]._id));
      change.created_at.should.equal(CREATED);
      change.insulin.should.equal(1);
      should(change.carbs).equal(undefined);
      reloads.should.equal(1);
      (await readBack()).should.eql([String(stored[0]._id)]);
    });
  });
});
