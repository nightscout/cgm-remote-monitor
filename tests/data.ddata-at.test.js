'use strict';

const should = require('should');
const express = require('express');
const request = require('supertest');

const dataloaderInit = require('../lib/data/dataloader');
const createDData = require('../lib/data/ddata');
const ddataEndpoints = require('../lib/data/endpoints');
const shape = require('./support/shape');

// Storage stubs answer on a later tick, as the database driver does, and
// record the queries the loader sends.
function makeCtx (queries, stored) {
  function later (callback, result) {
    setImmediate(function () { callback(null, result); });
  }
  // Answers each query with the stored documents its time range admits.
  function lister (name) {
    return function (query, callback) {
      queries.push({ collection: name, query: query });
      const range = query.find && (query.find.date || query.find.created_at);
      const type = query.find && query.find.eventType;
      const wanted = type && typeof type === 'object' ? type.$eq : type;
      const found = ((stored && stored[name]) || []).filter(function (doc) {
        if (wanted !== undefined && doc.eventType !== wanted) return false;
        if (!range) return true;
        const field = query.find.date ? doc.date : doc.created_at;
        return (range.$gte === undefined || field >= range.$gte)
          && (range.$lte === undefined || field <= range.$lte);
      });
      later(callback, JSON.parse(JSON.stringify(found)));
    };
  }
  const ctx = {
    settings: {},
    bus: new (require('events').EventEmitter)(),
    language: { translate: function (value) { return value; } },
    ddata: createDData(),
    entries: { list: lister('entries') },
    treatments: { list: lister('treatments') },
    devicestatus: { list: lister('devicestatus') },
    activity: { list: lister('activity') },
    profile: { last: function (callback) { later(callback, []); } },
    food: { list: function (callback) { later(callback, []); } },
    store: { db: { stats: function () { return Promise.resolve({ dataSize: 1, indexSize: 1 }); } } },
    authorization: {
      isPermitted: function () { return function (req, res, next) { next(); }; }
      // the caller's permissions come from the x-test-perms header, as shiro strings
      , resolveWithRequest: function (req, callback) {
        const shiro = require('shiro-trie').new();
        shiro.add((req.headers['x-test-perms'] || '*').split(','));
        callback(null, { shiros: [shiro] });
      }
      , checkMultiple: function (permission, shiros) {
        return shiros.some(function (shiro) { return shiro.check(permission); });
      }
    }
  };
  ctx.ddata.processTreatments = function () {};
  const env = {
    settings: {
      isEnabled: function () { return false; },
      units: 'mg/dl'
    },
    extendedSettings: {}
  };
  ctx.cache = require('../lib/server/cache')(env, ctx);
  ctx.dataloader = dataloaderInit(env, ctx);
  return { ctx: ctx, env: env };
}

function makeApp (setup) {
  const app = express();
  require('../lib/middleware/configure-request')(app);
  app.use('/api/v2/ddata', ddataEndpoints(setup.env, setup.ctx));
  return app;
}

describe('ddata at endpoint', function () {
  let originalError;
  let originalLog;

  beforeEach(function () {
    originalError = console.error;
    originalLog = console.log;
    console.error = console.log = function () {};
  });

  afterEach(function () {
    console.error = originalError;
    console.log = originalLog;
  });

  it('answers 400 for a time it cannot parse and does not start a load', function () {
    const queries = [];
    const setup = makeCtx(queries);
    return request(makeApp(setup))
      .get('/api/v2/ddata/at/1700000000000')
      .expect(400)
      .then(function (res) {
        res.body.status.should.equal(400);
        queries.should.have.length(0);
      });
  });

  it('loads the frame ending at a parseable time', function () {
    const queries = [];
    const setup = makeCtx(queries);
    const at = '2023-11-14T22:13:20.000Z';
    return request(makeApp(setup))
      .get('/api/v2/ddata/at/' + at)
      .expect(200)
      .then(function (res) {
        res.body.lastUpdated.should.equal(1700000000000);
        const entries = queries.filter(function (q) { return q.collection === 'entries'; });
        entries.should.have.length(1);
        entries[0].query.find.date.$lte.should.equal(1700000000000);
        const switches = queries.filter(function (q) {
          return q.collection === 'treatments' && q.query.find.eventType === 'Profile Switch';
        });
        switches.should.have.length(1);
        switches[0].query.find.created_at.$lte.should.equal(at);
      });
  });
});

describe('ddata at a past time (BF-204)', function () {
  const HOUR = 60 * 60 * 1000;
  let originalError;
  let originalLog;

  beforeEach(function () {
    originalError = console.error;
    originalLog = console.log;
    console.error = console.log = function () {};
  });

  afterEach(function () {
    console.error = originalError;
    console.log = originalLog;
  });

  // Five days of a Loop site ending now (a committed shape, shifted to the
  // moment of load): a reading every 5 minutes, Loop statuses, and about 233
  // treatments a day, so documents sit minutes from any requested time; the
  // live cache is filled from the newest of them first.
  function seed (now) {
    const docs = shape.materialize('looping-history', { now: now });
    const stored = {};
    ['entries', 'treatments', 'devicestatus'].forEach(function (name) {
      stored[name] = docs[name].map(function (doc, i) { return Object.assign({ _id: name[0] + i }, doc); });
    });
    return stored;
  }

  it('answers with the frame ending at the requested time, not the live window, and leaves the cache as it was', function (done) {
    const now = Date.now();
    const queries = [];
    const stored = seed(now);
    const setup = makeCtx(queries, stored);
    setup.ctx.dataloader.update(setup.ctx.ddata, function liveLoaded () {
      const cached = {
        entries: setup.ctx.cache.getData('entries').length,
        treatments: setup.ctx.cache.getData('treatments').length,
        devicestatus: setup.ctx.cache.getData('devicestatus').length
      };
      cached.entries.should.be.above(500);

      const at = now - 72 * HOUR;
      const atSpec = new Date(at).toISOString();
      request(makeApp(setup))
        .get('/api/v2/ddata/at/' + atSpec)
        .expect(200)
        .then(function (res) {
          res.body.sgvs.length.should.be.above(0);
          res.body.sgvs.filter(function (s) { return s.mills > at; }).should.have.length(0);
          res.body.sgvs.filter(function (s) { return s.mills < at - 48 * HOUR - 1; }).should.have.length(0);
          res.body.treatments.length.should.be.above(100);
          res.body.treatments.filter(function (t) { return t.mills > at; }).should.have.length(0);
          res.body.devicestatus.length.should.be.above(100);
          res.body.devicestatus.filter(function (d) { return d.mills > at; }).should.have.length(0);
          // the shape has documents just after the requested time, so the
          // frame's edge is tested: the newest kept is within minutes of it
          stored.treatments.filter(function (t) { return Date.parse(t.created_at) > at; }).length.should.be.above(0);
          (at - Math.max.apply(null, res.body.treatments.map(function (t) { return t.mills; }))).should.be.below(30 * 60 * 1000);
          (at - Math.max.apply(null, res.body.devicestatus.map(function (d) { return d.mills; }))).should.be.below(10 * 60 * 1000);

          setup.ctx.cache.getData('entries').length.should.equal(cached.entries);
          setup.ctx.cache.getData('treatments').length.should.equal(cached.treatments);
          setup.ctx.cache.getData('devicestatus').length.should.equal(cached.devicestatus);
          done();
        })
        .catch(done);
    });
  });
});

describe('dataloader time guard', function () {
  [NaN, -8639999913600000, 8.64e15 + 1].forEach(function (time) {
    it('reports an error instead of throwing for lastUpdated=' + time, function (done) {
      const queries = [];
      const setup = makeCtx(queries);
      const ddata = setup.ctx.ddata.clone();
      setup.ctx.dataloader.update(ddata, { lastUpdated: time, frame: true }, function (err) {
        should.exist(err);
        queries.should.have.length(0);
        // let any loader that was started anyway run to completion
        setImmediate(done);
      });
    });
  });

  describe('per-collection read permission', function () {
    const COLLECTIONS = ['profiles', 'devicestatus', 'food', 'activity'];

    function filled () {
      const setup = makeCtx([]);
      setup.ctx.ddata.lastUpdated = Date.now();
      setup.ctx.ddata.profiles = [{ _id: 'p1' }];
      setup.ctx.ddata.devicestatus = [{ _id: 'd1' }];
      setup.ctx.ddata.food = [{ _id: 'f1' }];
      setup.ctx.ddata.activity = [{ _id: 'a1' }];
      setup.ctx.ddata.sgvs = [{ _id: 's1' }];
      setup.ctx.ddata.treatments = [{ _id: 't1' }];
      return setup;
    }

    function get (setup, perms) {
      return request(makeApp(setup)).get('/api/v2/ddata/at/' + new Date().toISOString()).set('x-test-perms', perms).expect(200);
    }

    it('empties the collections a caller with only entries and treatments read cannot read', function () {
      const setup = filled();
      return get(setup, 'api:entries:read,api:treatments:read').then(function (res) {
        COLLECTIONS.forEach(function (key) { res.body[key].should.eql([]); });
        res.body.sgvs.length.should.equal(1);
        res.body.treatments.length.should.equal(1);
        // the shared bundle is not mutated
        setup.ctx.ddata.profiles.length.should.equal(1);
      });
    });

    it('keeps exactly the collections the caller can read', function () {
      return get(filled(), 'api:entries:read,api:treatments:read,api:profile:read,api:food:read').then(function (res) {
        res.body.profiles.length.should.equal(1);
        res.body.food.length.should.equal(1);
        res.body.devicestatus.should.eql([]);
        res.body.activity.should.eql([]);
      });
    });

    it('leaves the bundle whole for a caller holding the wildcard', function () {
      return get(filled(), '*').then(function (res) {
        COLLECTIONS.forEach(function (key) { res.body[key].length.should.equal(1); });
      });
    });

    it('leaves the bundle whole for a caller holding read on every collection', function () {
      return get(filled(), '*:*:read').then(function (res) {
        COLLECTIONS.forEach(function (key) { res.body[key].length.should.equal(1); });
      });
    });
  });
});
