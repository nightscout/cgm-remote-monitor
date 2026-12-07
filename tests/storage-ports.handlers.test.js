'use strict';

// A shared handler answers a storage failure the way its storage port
// classifies it, whichever backend the port is and whatever the tenancy mode:
// here the mode is `single` and the port is a stub. The control is the same
// port classifying nothing: the handler's own single-site reply.

const assert = require('node:assert/strict');
const express = require('express');
const request = require('supertest');
const scope = require('../lib/storage/tenant-scope');
const mongoRules = require('../lib/storage/write-intent').mongoRules;

const REFUSAL = { status: 503, body: { error: 'STORAGE_BUSY' }, retryAfter: 1, code: 'STORAGE_BUSY', phase: 'checkout' };
const failure = () => Object.assign(new Error('synthetic storage failure'), { code: 'SYNTHETIC' });

function stubPorts (classify, seen) {
  return {
    rules: Object.assign({ }, mongoRules, { activityDeleteFailureIsAnswered: false, failedWriteIsAnnounced: true, deleteFailureIsStorageError: false
      , statusWriteFailure: err => err.message }),
    resolve ({ logical, source }) {
      return { storage: { }, intentFactory () { throw new Error('no write in this test'); }, validate () { }
        , classify (err, context) { seen.push({ logical, source, read: context.read }); return classify(err, context); } };
    }
  };
}

function v1 (name, classify, seen) {
  const app = express();
  require('../lib/middleware/configure-request')(app);
  app.enable('api'); app.enable('careportal');
  const env = { settings: { } };
  const failing = (...args) => { args[args.length - 1](failure()); };
  const ctx = {
    authorization: { isPermitted: () => (req, res, next) => next() },
    cache: { treatments: [], devicestatus: [] },
    storagePorts: stubPorts(classify, seen),
    treatments: { list: failing, remove: failing },
    devicestatus: { list: failing, remove: failing },
    activity: { list: failing, remove: failing, create: failing }
  };
  app.use('/api/v1', require('../lib/api/' + name)(app, require('../lib/middleware')(env), ctx, env));
  // The single-site routes pass an unanswered delete failure on.
  app.use((err, req, res, next) => { void next; res.status(500).json({ passed: err.message }); });
  return app;
}

function v3 (classify, seen) {
  const Collection = require('../lib/api3/generic/collection');
  const app = express();
  app.setENVTruthy = () => false;
  const port = stubPorts(classify, seen).resolve({ logical: 'food', source: 'v3' });
  port.storage = { async findMany () { throw failure(); } };
  new Collection({ ctx: { }, env: { }, app, colName: 'food', ...port, rules: mongoRules }).mapRoutes();
  return app;
}

describe('storage ports: the handlers answer what the port classifies', function () {
  let mode, log, error;
  before(function () { mode = scope.getTenancyMode(); scope.setTenancyMode('single'); });
  after(function () { scope.setTenancyMode(mode); });
  beforeEach(function () { log = console.log; error = console.error; console.log = console.error = () => { }; });
  afterEach(function () { console.log = log; console.error = error; });

  const refuse = () => REFUSAL;
  const nothing = () => null;

  function assertRefused (res) {
    assert.equal(res.status, 503);
    assert.deepEqual(res.body, { error: 'STORAGE_BUSY' });
    assert.ok(['1', '2'].includes(res.headers['retry-after']), 'Retry-After, got ' + res.headers['retry-after']);
  }

  for (const [name, path] of [['treatments', '/api/v1/treatments'], ['devicestatus', '/api/v1/devicestatus'], ['activity', '/api/v1/activity']]) {
    it('API v1 ' + name + ' GET: the port\'s 503 with Retry-After, under the single tenancy mode', async function () {
      const seen = [];
      assertRefused(await request(v1(name, refuse, seen)).get(path));
      assert.deepEqual(seen, [{ logical: name, source: 'v1/internal', read: true }]);
    });

    it('API v1 ' + name + ' GET control: a port that classifies nothing leaves the single-site reply', async function () {
      const seen = [];
      const res = await request(v1(name, nothing, seen)).get(path);
      assert.equal(res.status, 500);
      assert.notDeepEqual(res.body, { error: 'STORAGE_BUSY' });
      assert.equal(res.headers['retry-after'], undefined);
      assert.equal(seen.length, 1);
    });
  }

  for (const name of ['treatments', 'devicestatus']) {
    it('API v1 ' + name + ' DELETE: the port\'s 503; unclassified, the failure is passed on as before', async function () {
      const id = '0123456789abcdef01234567';
      assertRefused(await request(v1(name, refuse, [])).delete('/api/v1/' + name + '/' + id));
      const passed = await request(v1(name, nothing, [])).delete('/api/v1/' + name + '/' + id);
      assert.equal(passed.status, 500);
      assert.deepEqual(passed.body, { passed: 'synthetic storage failure' });
    });
  }

  it('API v3 search: the port\'s 503 with Retry-After; unclassified, the 500 of API v3', async function () {
    const seen = [];
    assertRefused(await request(v3(refuse, seen)).get('/food'));
    assert.deepEqual(seen, [{ logical: 'food', source: 'v3', read: true }]);
    const res = await request(v3(nothing, [])).get('/food');
    assert.equal(res.status, 500);
    assert.notDeepEqual(res.body, { error: 'STORAGE_BUSY' });
  });
});
