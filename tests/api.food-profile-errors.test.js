'use strict';

// A food or profile read or remove that storage failed answers 500; it used to
// answer 200 with an empty body, so a client took it for an empty collection or
// a completed delete. A storage failure is injected under the booted server's
// store: every read and write on the named collection fails while `failing` is
// set. Synthetic values only.

var request = require('supertest');
var should = require('should');
var language = require('../lib/language')();

describe('food and profile: a failed read or remove is answered 500', function () {
  this.timeout(15000);
  var self = this;
  var known = 'b723e97aa97846eb92d5264f084b2823f57c4aa1';
  var failing = null;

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
          if (/^(find|aggregate|count|insert|update|replace|delete|bulkWrite|remove|save)/.test(String(prop))) {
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
    self.log = console.log; self.error = console.error;
    console.log = console.error = function () { };
  });

  afterEach(function () {
    failing = null;
    console.log = self.log; console.error = self.error;
  });

  [
    ['GET /food/', 'get', '/api/food/', 'food_collection'],
    ['GET /food/quickpicks', 'get', '/api/food/quickpicks', 'food_collection'],
    ['GET /food/regular', 'get', '/api/food/regular', 'food_collection'],
    ['DELETE /food/:_id', 'delete', '/api/food/5f3300000000000000000e01', 'food_collection'],
    ['GET /profile/', 'get', '/api/profile/', 'profile_collection'],
    ['DELETE /profile/:_id', 'delete', '/api/profile/5f3300000000000000000e02', 'profile_collection']
  ].forEach(function (c) {
    it(c[0] + ' whose storage failed answers 500', async function () {
      failing = self.env[c[3]];
      var res = await request(self.app)[c[1]](c[2]).set('api-secret', known);
      res.status.should.equal(500);
      should(res.body.message).equal('Internal Server Error');
    });
  });

  it('a food read that storage served is still answered 200', async function () {
    var res = await request(self.app).get('/api/food/').set('api-secret', known);
    res.status.should.equal(200);
    res.body.should.be.an.Array();
  });
});
