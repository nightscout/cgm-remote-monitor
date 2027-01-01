'use strict';

// A failed storage read reaches the API v1 read callbacks from a promise
// handler (lib/storage/run-with-callback.js). A callback that reads the null
// result there throws an unhandled rejection, which ends the process. These
// tests fail the read the same way and check the request is answered and the
// server keeps serving.

var request = require('supertest');
require('should');
var language = require('../lib/language')();
var runWithCallback = require('../lib/storage/run-with-callback');

describe('API v1 requests when storage fails', function () {
  this.timeout(15000);
  var self = this;
  var known = 'b723e97aa97846eb92d5264f084b2823f57c4aa1';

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
      self.app.use(require('../lib/server/error-handler').productionErrorHandler({log: false}));
      done();
    });
  });

  // Stands in for a storage call whose promise rejects, delivered the way the
  // storage modules deliver it.
  function failingRead () {
    var fn = Array.prototype.slice.call(arguments).find(function (arg) { return typeof arg === 'function'; });
    return runWithCallback(function () { throw new Error('storage unavailable at db.internal:27017'); }, fn);
  }

  // The reply stays generic, so the server log is where operators find the cause.
  async function expectLogged (action) {
    const original = console.error;
    const logged = [];
    console.error = function capture () { logged.push(Array.from(arguments)); };
    try {
      await action();
    } finally {
      console.error = original;
    }
    logged.some(args => args.some(arg => /storage unavailable/.test(arg && arg.message))).should.equal(true);
  }

  function expectAnsweredAndAlive (path, done) {
    request(self.app)
      .get(path)
      .set('api-secret', known)
      .timeout(5000)
      .expect(500)
      .end(function (err, res) {
        if (err) return done(err);
        JSON.stringify(res.body).should.not.match(/db\.internal|27017|storage unavailable/);
        request(self.app)
          .get('/api/status.json')
          .timeout(5000)
          .expect(200)
          .end(done);
      });
  }

  describe('GET /api/v1/activity', function () {
    var original;
    before(function () { original = self.ctx.activity.list; self.ctx.activity.list = failingRead; });
    after(function () { self.ctx.activity.list = original; });

    it('answers 500 without the storage error text, and the server keeps serving', function (done) {
      expectAnsweredAndAlive('/api/activity/', done);
    });
  });

  describe('GET /api/v1/profile/current', function () {
    var original;
    before(function () { original = self.ctx.profile.last; self.ctx.profile.last = failingRead; });
    after(function () { self.ctx.profile.last = original; });

    it('answers 500 without the storage error text, and the server keeps serving', function (done) {
      expectAnsweredAndAlive('/api/profile/current', done);
    });
  });

  for (const [resource, method, path] of [
    ['profile', 'list', 'profile/'], ['food', 'list', 'food/'],
    ['food', 'listquickpicks', 'food/quickpicks'], ['food', 'listregular', 'food/regular']
  ]) {
    describe('GET /api/v1/' + path, function failedList () {
      let original;
      before(function replaceList () { original = self.ctx[resource][method]; self.ctx[resource][method] = failingRead; });
      after(function restoreList () { self.ctx[resource][method] = original; });
      it('returns 500 instead of a successful empty list and logs the cause', function checkList () {
        return expectLogged(() => require('node:util').promisify(expectAnsweredAndAlive)('/api/' + path));
      });
    });
  }

  for (const resource of ['activity', 'food', 'profile', 'treatments', 'devicestatus']) {
    it('returns a generic 500 without a reload when deleting ' + resource + ' fails', async function failedDelete () {
      const original = self.ctx[resource].remove;
      let reloads = 0;
      function reload () { reloads++; }
      self.ctx.bus.on('data-received', reload);
      self.ctx[resource].remove = failingRead;
      const remove = () => request(self.app).delete('/api/' + resource + '/5f3300000000000000000d01')
          .set('api-secret', known).accept('json').timeout(5000).expect(500)
          .expect('Content-Type', /json/).expect(res => {
            if (resource === 'devicestatus' || resource === 'treatments') {
              res.body.error.should.eql({status: 500, message: 'Internal Server Error'});
            } else {
              res.body.message.should.equal('Storage Error');
            }
            JSON.stringify(res.body).should.not.match(/db\.internal|27017|storage unavailable/);
          });
      try {
        // Treatment and device status deletes log through the error handler.
        await (['activity', 'food', 'profile'].includes(resource) ? expectLogged(remove) : remove());
        reloads.should.equal(0);
      } finally {
        self.ctx[resource].remove = original;
        self.ctx.bus.removeListener('data-received', reload);
      }
    });
  }

  it('preserves the device-status write error internally and returns a generic HTTP failure', async function deviceStatus () {
    const original = self.ctx.store.collection;
    const error = Object.assign(new Error('storage unavailable at db.internal:27017'), {code: 12345});
    self.ctx.store.collection = function failInsert (name) {
      const raw = original.call(this, name);
      if (name !== self.env.devicestatus_collection) return raw;
      raw.insertMany = async function unavailable () { throw error; };
      return raw;
    };
    try {
      const status = {device: 'test', created_at: '2021-08-09T10:12:00.000Z'};
      const observed = await new Promise(resolve => self.ctx.devicestatus.create([{...status}], resolve));
      observed.should.equal(error);
      let response;
      await expectLogged(async () => {
        response = await request(self.app).post('/api/devicestatus/')
          .set('api-secret', known).send(status).timeout(5000).expect(500);
      });
      response.body.message.should.equal('Storage Error');
      JSON.stringify(response.body).should.not.match(/db\.internal|27017|storage unavailable|12345/);
    } finally {
      self.ctx.store.collection = original;
    }
  });
});
