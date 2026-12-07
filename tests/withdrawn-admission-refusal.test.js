'use strict';
// covers: lib/tenant-lifecycle/generation-scope.js, lib/storage/failures.js, lib/server/tenant-app/storage-unavailable.js, lib/api/entries/index.js
// A datastore probe failure withdraws admission; a request already in flight is refused when it
// next asks the operation window for a client, before any statement is sent on it. The refusal
// is typed and retryable (503, STORAGE_UNAVAILABLE, Retry-After), on every write path, never a 500
// and never the untyped AUTHORITY_UNAVAILABLE. Recording clients only: no PostgreSQL.
const assert = require('node:assert/strict');
const express = require('express');
const request = require('supertest');
const fixture = require('./fixtures/operation-window-runtime-protocol');
const windows = require('../lib/tenant-lifecycle/generation-scope');
// The PostgreSQL ports' classification, written by the shared helper (lib/api/shared/storage-failure.js).
const sendUnavailable = (error, res) => require('../lib/api/shared/storage-failure').answer(res, require('../lib/server/tenant-app/storage-unavailable'), error);
const { createTenantApp } = require('../lib/server/tenant-app');
const scope = require('../lib/storage/tenant-scope');
const A = '11111111-1111-4111-8111-111111111111';

async function withdrawn () {
  let up = false;
  const f = fixture({ trustedWorker: false, available: () => up });
  // The window starts unavailable: the probe has failed.
  try { await f.window.acquireClient(f.client, A); } catch (error) { return { error, f }; }
  assert.fail('expected a withdrawn-admission refusal');
}
const retryAfter = res => Number(res.headers['retry-after']);

function tenantApp (data, legacyRouter) {
  return createTenantApp({
    ...(legacyRouter ? { legacyRouter, dataAccess: async () => ({ tenant: 'A', principal: 'data', consumer: 'client' }) } : {}),
    resolver: { resolve: async () => 'A' },
    verifyCredential: async () => ({ tenant: 'A', principal: 'data', consumer: 'client' }),
    authorizeRequest: async () => true,
    tenantSettings: { read () {}, replace () {}, rollback () {} },
    subjectPolicy: { read () {}, replace () {} },
    dataRouter: data
  });
}

describe('withdrawn admission is a typed retryable refusal', function () {
  let error, f, previous;
  before(async () => { previous = scope.getTenancyMode(); scope.setTenancyMode('multi'); ({ error, f } = await withdrawn()); });
  after(async () => { scope.setTenancyMode(previous); await f.window.close(); });

  it('is still LIFECYCLE_WINDOW_SCOPE_INVALID with its guard (evaluator classification unchanged), marked as a withdrawal', function () {
    assert.equal(error.code, 'LIFECYCLE_WINDOW_SCOPE_INVALID');
    assert.equal(windows.failureGuard(f.window, error), 'admission-withdrawn');
    assert.equal(windows.isWithdrawal(error), true);
    assert.equal(windows.isWithdrawal(Object.assign(new Error('x'), { code: error.code })), false, 'a copied code is not a withdrawal');
  });

  it('sendUnavailable (v1 treatments, devicestatus, profile, v3, settings) answers 503 STORAGE_UNAVAILABLE with Retry-After', async function () {
    const app = express();
    app.all('/x', (req, res) => { if (!sendUnavailable(new Error('wrapped', { cause: error }), res)) res.status(500).end(); });
    const res = await request(app).post('/x');
    assert.equal(res.status, 503);
    assert.deepEqual(res.body, { error: 'STORAGE_UNAVAILABLE' });
    assert.ok(retryAfter(res) >= 1 && retryAfter(res) <= 2);
  });

  it('the tenant app failure handler answers the bare error the same way, not AUTHORITY_UNAVAILABLE', async function () {
    const data = express.Router();
    data.all('/:collection', (req, res, next) => next(error));
    const res = await request(tenantApp(data)).post('/api/v3/entries').set('Authorization', 'Bearer x');
    assert.equal(res.status, 503);
    assert.deepEqual(res.body, { error: 'STORAGE_UNAVAILABLE' });
    assert.ok(retryAfter(res) >= 1 && retryAfter(res) <= 2);
  });

  it('a v1 entries write answers 503, not 500', async function () {
    const configure = require('../lib/api/entries');
    const env = { settings: {}, api3: {}, extendedSettings: {} };
    const wares = require('../lib/middleware')(env);
    const ctx = {
      authorization: { isPermitted: () => (req, res, next) => next() },
      ddata: { sgvs: [] }, cache: { entries: [], getDataRef: () => [] }, purifier: { purifyObject () {} },
      entries: { create (docs, done) { done(error); }, list (q, done) { done(null, []); } }
    };
    const host = express(); host.enable('api');
    const legacy = configure(host, wares, ctx, env);
    const body = [{ type: 'sgv', sgv: 100, date: Date.now(), dateString: new Date().toISOString(), device: 'synthetic' }];
    const res = await request(tenantApp(express.Router(), legacy)).post('/api/v1/entries').send(body);
    assert.equal(res.status, 503, res.text);
    assert.deepEqual(res.body, { error: 'STORAGE_UNAVAILABLE' });
    assert.ok(retryAfter(res) >= 1 && retryAfter(res) <= 2);
  });

  it('control: a scope-inactive LIFECYCLE_WINDOW_SCOPE_INVALID (a defect, not a withdrawal) is not retryable', async function () {
    const g = fixture({ trustedWorker: true });
    try {
      let late;
      await g.window.run(A, async () => { late = new Promise(resolve => setImmediate(() => { try { g.window.assertCurrent(A); } catch (e) { resolve(e); } })); });
      const inactive = await late;
      assert.equal(windows.isWithdrawal(inactive), false);
      const app = express();
      app.all('/x', (req, res) => { if (!sendUnavailable(inactive, res)) res.status(500).end(); });
      assert.equal((await request(app).post('/x')).status, 500);
    } finally { await g.window.close(); }
  });
});
