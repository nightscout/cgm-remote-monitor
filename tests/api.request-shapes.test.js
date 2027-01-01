'use strict';

// API v1 and v2 answer a request whose input has the wrong shape with 400,
// not 500, and store nothing from it. Synthetic data only.

const assert = require('node:assert/strict');
const request = require('supertest');
const language = require('../lib/language')();

const known = 'b723e97aa97846eb92d5264f084b2823f57c4aa1';
const RESERVED = ['__proto__', 'constructor', 'prototype'];
const created = '2019-01-01T01:00:00.000Z';

describe('API request shapes', function () {
  this.timeout(30000);
  const self = {};

  before(function (done) {
    process.env.API_SECRET = 'this is my long pass phrase';
    self.env = require('../lib/server/env')();
    self.env.settings.authDefaultRoles = 'readable';
    self.env.settings.enable = ['careportal', 'api', 'food', 'profile'];
    require('../lib/server/bootevent')(self.env, language).boot(function booted (ctx) {
      ctx.ddata = require('../lib/data/ddata')();
      const env = Object.assign(Object.create(Object.getPrototypeOf(self.env)), self.env, { insecureUseHttp: true });
      const app = require('../lib/server/app').front(env);
      app.enable('api');
      ctx.wares = require('../lib/middleware/')(env);
      const v1 = require('../lib/api/')(env, ctx);
      app.use('/api/v1', v1);
      app.use('/api/v2', require('../lib/api2/')(env, ctx, v1));
      app.use(require('../lib/server/error-handler')());
      self.app = app;
      self.ctx = ctx;
      done();
    });
  });

  function get (path) { return request(self.app).get(path).set('api-secret', known); }
  function send (method, path, body) { return request(self.app)[method](path).set('api-secret', known).send(body); }

  it('refuses a reserved name as a path segment', async function () {
    for (const name of RESERVED) {
      await get('/api/v1/echo/' + name + '/entries').expect(400);
      await get('/api/v1/entries/' + name).expect(400);
    }
  });

  it('answers /echo for a storage it does not have, or a refused query, with 400', async function () {
    const unknown = await get('/api/v1/echo/nosuch/entries').expect(400);
    assert.equal(unknown.body.message, 'Invalid storage');
    await get('/api/v1/echo/entries/sgv?find[$where]=1').expect(400);
    await get('/api/v1/echo/entries/sgv?find[sgv][$gte]=80').expect(200);
  });

  it('refuses a sort that is not fields and directions, and keeps one that is', async function () {
    await get('/api/v1/devicestatus.json?sort[created_at]=sideways').expect(400);
    await get('/api/v1/treatments.json?sort[$natural]=1').expect(400);
    await get('/api/v1/devicestatus.json?sort[created_at]=-1').expect(200);
    await get('/api/v1/treatments.json?sort[created_at]=1').expect(200);
    await get('/api/v1/profiles?sort=startDate').expect(200);
  });

  // The outcome, not the wording: 400, a message that names the field, and
  // nothing stored. Which check refuses first decides the exact text.
  it('refuses an entry or treatment whose dedup field is not a string', async function () {
    const date = Date.UTC(2019, 0, 1);
    const entriesAt = () => get('/api/v1/entries.json?find[date]=' + date + '&count=100').expect(200);
    const treatmentsAt = () => get('/api/v1/treatments.json?find[created_at]=' + created + '&count=100').expect(200);
    const before = [(await entriesAt()).body.length, (await treatmentsAt()).body.length];
    const entry = await send('post', '/api/v1/entries/', [{ type: { $ne: null }, sgv: 100, date: date }]).expect(400);
    assert.match(entry.body.message, /\btype\b/);
    const treatment = await send('post', '/api/v1/treatments/', [{ eventType: { $ne: null }, created_at: created }]).expect(400);
    assert.match(treatment.body.message, /\beventType\b/);
    assert.deepEqual([(await entriesAt()).body.length, (await treatmentsAt()).body.length], before);
  });

  it('refuses an array where PUT takes one record', async function () {
    await send('put', '/api/v1/treatments/', [{ eventType: 'Note', created_at: created }]).expect(400);
    await send('put', '/api/v1/profile/', [{ defaultProfile: 'Default', startDate: created }]).expect(400);
  });

  it('refuses a record with a field that starts with $', async function () {
    await send('post', '/api/v1/food/', { name: 'shape-test', $set: { carbs: 1 } }).expect(400);
    await send('put', '/api/v1/food/', [{ $set: { carbs: 1 } }]).expect(400);
  });

  it('stores a body without its reserved keys', async function () {
    const body = JSON.parse('{"eventType":"Note","created_at":"' + created + '","notes":"shape-test",'
      + '"constructor":{"prototype":{"x":1}},"prototype":1,"inner":{"__proto__":{"y":1},"kept":1}}');
    const res = await send('post', '/api/v1/treatments/', [body]).expect(200);
    const stored = res.body[0];
    assert.equal(stored.notes, 'shape-test');
    assert.deepEqual(stored.inner, { kept: 1 });
    for (const name of ['constructor', 'prototype']) assert.equal(Object.prototype.hasOwnProperty.call(stored, name), false);
    assert.equal({}.x, undefined);
  });

  it('answers an authorization update without a usable _id with 400', async function () {
    await send('put', '/api/v2/authorization/subjects', { _id: 'not-an-id', name: 'shape-test' }).expect(400);
    await send('put', '/api/v2/authorization/roles', { _id: { $ne: null }, name: 'shape-test' }).expect(400);
    await send('put', '/api/v2/authorization/subjects', { name: 'shape-test' }).expect(400);
  });
});
