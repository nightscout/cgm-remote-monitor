'use strict';

// The four rules the storage seam (X-2) kept per backend now follow the
// multitenant behaviour in both modes (maintainer ruling 2026-12-07):
//   BF-255  a failed activity DELETE answers 500, not 200 {}
//   BF-256  a failed treatment write is not announced (no data-update, no data-received)
//   BF-257  a failed device-status write keeps its error, the route classifies it
//   (no id) a failed treatments or devicestatus DELETE answers 500 "Storage Error"
// A storage failure is injected under the booted server's store: every write
// on the named collection fails while `failing` is set. Synthetic values only.

var request = require('supertest');
var should = require('should');
var language = require('../lib/language')();

describe('converge rules: a failed write is answered and not announced (BF-255, BF-256, BF-257)', function () {
  this.timeout(15000);
  var self = this;
  var known = 'b723e97aa97846eb92d5264f084b2823f57c4aa1';
  var failing = null;
  var letThrough = 0; // writes that succeed before the failures start
  var events;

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
      var collection = ctx.store.collection.bind(ctx.store);
      ctx.store.collection = function (name) {
        var col = collection(name);
        if (name !== failing) return col;
        return new Proxy(col, { get: function (target, prop) {
          if (letThrough > 0 && /^(insert|update|replace|findOneAnd|bulkWrite)/.test(String(prop))) { letThrough--; return target[prop].bind(target); }
          if (/^(insert|update|replace|delete|findOneAndUpdate|findOneAndReplace|findOneAndDelete|bulkWrite|remove|save)/.test(String(prop))) {
            return function () { return Promise.reject(Object.assign(new Error('synthetic storage failure'), { code: 'SYNTHETIC' })); };
          }
          var value = target[prop];
          return typeof value === 'function' ? value.bind(target) : value;
        } });
      };
      self.app.use('/api', require('../lib/api/')(self.env, ctx));
      done();
    });
  });

  beforeEach(function () {
    events = [];
    ['data-update', 'data-received'].forEach(function (name) {
      self.ctx.bus.on(name, function (arg) { if (events) events.push({ name: name, arg: arg }); });
    });
    self.log = console.log; self.error = console.error;
    console.log = console.error = function () { };
  });

  afterEach(function () {
    failing = null; letThrough = 0;
    console.log = self.log; console.error = self.error;
    self.ctx.bus.removeAllListeners('data-update');
    self.ctx.bus.removeAllListeners('data-received');
  });

  it('BF-255: an activity DELETE whose storage failed answers 500', async function () {
    failing = self.env.activity_collection;
    var res = await request(self.app).delete('/api/activity/5f3300000000000000000d01').set('api-secret', known);
    res.status.should.equal(500);
  });



  it('BF-256: a treatment POST whose storage failed is not announced', async function () {
    failing = self.env.treatments_collection;
    var res = await request(self.app).post('/api/treatments/').set('api-secret', known)
      .send({ eventType: 'Carb Correction', created_at: '2021-08-09T10:11:00.000Z', carbs: 10, notes: 'converge-rules' });
    res.status.should.equal(500);
    events.should.eql([]);
  });

  it('BF-256: a treatment whose pre-bolus record failed announces only the stored treatment (BF-256)', async function () {
    failing = self.env.treatments_collection;
    letThrough = 1;
    var res = await request(self.app).post('/api/treatments/').set('api-secret', known)
      .send({ eventType: 'Meal Bolus', created_at: '2021-08-09T10:12:00.000Z', carbs: 10, preBolus: 15, notes: 'converge-rules' });
    res.status.should.equal(500);
    var updates = events.filter(function (e) { return e.name === 'data-update'; });
    updates.length.should.equal(1);
    updates[0].arg.changes.length.should.equal(1);
    updates[0].arg.changes[0].created_at.should.equal('2021-08-09T10:12:00.000Z'); // the treatment, not its pre-bolus record (+15 min)
    events.filter(function (e) { return e.name === 'data-received'; }).length.should.equal(1);
  });

  it('BF-256: a treatment PUT whose storage failed is not announced', async function () {
    failing = self.env.treatments_collection;
    var res = await request(self.app).put('/api/treatments/').set('api-secret', known)
      .send({ _id: '5f3300000000000000000d04', eventType: 'Carb Correction', created_at: '2021-08-09T10:11:00.000Z', carbs: 10, notes: 'converge-rules' });
    res.status.should.equal(500);
    events.should.eql([]);
  });

  it('BF-256: a profile POST whose storage failed is not announced', async function () {
    failing = self.env.profile_collection;
    var res = await request(self.app).post('/api/profile/').set('api-secret', known)
      .send({ defaultProfile: 'Default', startDate: '2021-08-09T10:11:00.000Z', mills: '1628503860000', store: { Default: { dia: 4 } } });
    res.status.should.equal(500);
    events.should.eql([]);
  });

  it('BF-256: a profile PUT whose storage failed is not announced', async function () {
    failing = self.env.profile_collection;
    var res = await request(self.app).put('/api/profile/').set('api-secret', known)
      .send({ _id: '5f3300000000000000000d05', defaultProfile: 'Default', startDate: '2021-08-09T10:11:00.000Z', mills: '1628503860000', store: { Default: { dia: 4 } } });
    res.status.should.equal(500);
    events.should.eql([]);
  });

  it('BF-257: a devicestatus write whose storage failed hands the route the error, not its text', async function () {
    failing = self.env.devicestatus_collection;
    var err = await new Promise(function (resolve) {
      self.ctx.devicestatus.create([{ device: 'converge-rules', created_at: '2021-08-09T10:11:00.000Z', uploaderBattery: 50 }], resolve);
    });
    should(err).be.instanceOf(Error);
    err.message.should.containEql('synthetic storage failure');
    var res = await request(self.app).post('/api/devicestatus/').set('api-secret', known)
      .send({ device: 'converge-rules', created_at: '2021-08-09T10:11:00.000Z', uploaderBattery: 50 });
    res.status.should.equal(500);
    res.body.message.should.equal('Mongo Error');
  });
});
