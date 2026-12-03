'use strict';
// covers: lib/storage/failures.js, lib/server/authority-unavailable.js, lib/server/tenant-app/index.js, lib/server/subject-management-app.js, lib/server/tenant-app/owner-settings.js, lib/tenant-authorization/postgres.js, lib/tenant-authorization/access-postgres.js, lib/secrets/legacy-postgres.js
// An authority lookup (credential verifiers, subjects, roles, current access)
// that fails because the datastore did (a transport loss, a server shutdown,
// a local deadline, a withdrawn admission) is answered as the storage failure
// it is: a typed 503 with Retry-After. A storage refusal keeps its own code, as
// it does when the storage read fails after authority. Every 503 an authority
// lookup answers carries Retry-After, whatever the cause (a revoked grant, a
// missing relation, an uncoded driver error, an unknown tenant, invalid rows
// included): the dependency is unavailable. Recording clients only: no
// PostgreSQL. The response never carries the cause.
const assert = require('node:assert/strict');
const express = require('express');
const request = require('supertest');
const scope = require('../lib/storage/tenant-scope');
const { createTenantApp } = require('../lib/server/tenant-app');
const { createSubjectManagementApp } = require('../lib/server/subject-management-app');
const ownerSettings = require('../lib/server/tenant-app/owner-settings');
const createTenantAuthorization = require('../lib/tenant-authorization/postgres');
const createAccessAuthority = require('../lib/tenant-authorization/access-postgres');
const createLegacyAuthority = require('../lib/secrets/legacy-postgres');

const A = '11111111-1111-4111-8111-111111111111';
const SUBJECT = { kind: 'subject', subjectId: 'subject' };
const PRIVATE = 'synthetic private datastore detail';
const coded = (code, extra) => Object.assign(new Error(PRIVATE + ' ' + code), { code }, extra);
// What the driver and postgres-connection reject with during a datastore loss.
const OUTAGES = {
  'connection refused (stopped)': () => coded('ECONNREFUSED'),
  // Compose: a stopped container leaves the network's DNS; Docker's resolver
  // answers getaddrinfo EAI_AGAIN for it (measured, PostgreSQL 16.15).
  'host name does not resolve (stopped, Compose)': () => coded('EAI_AGAIN', { syscall: 'getaddrinfo' }),
  'host name not found': () => coded('ENOTFOUND', { syscall: 'getaddrinfo' }),
  'admin shutdown': () => coded('57P01', { severity: 'FATAL' }),
  'connection failure SQLSTATE': () => coded('08006'),
  'no pooled client in time (paused)': () => coded('STORAGE_BUSY', { retryAfter: 1, phase: 'checkout' }),
  'statement deadline (paused)': () => coded('STORAGE_TIMEOUT', { retryAfter: 1, phase: 'statement' })
};
// What an authority read rejects with when the datastore answered, or with no
// code the outage classifier knows. pg reports a connect timeout as an uncoded
// `timeout expired` (Compose, PostgreSQL stopped: the DNS lookup outlasts it).
const DEFECTS = {
  'connect timeout, uncoded (pg timeout expired)': () => new Error('timeout expired'),
  'revoked grant': () => coded('42501', { severity: 'ERROR' }),
  'missing relation': () => coded('42P01', { severity: 'ERROR' }),
  'uncoded failure': () => new Error(PRIVATE)
};
const TYPED = new Set(['STORAGE_BUSY', 'STORAGE_TIMEOUT']);
const MANAGEMENT = new Set(['subject management', 'owner settings']);
// The tenant app answers a code it knows (ACCESS_AUTHORITY_UNAVAILABLE) with
// that code, and a storage refusal under an authority failure with the
// refusal's code (handleFailure); the management apps answer AUTHORITY_UNAVAILABLE.
function body (route, failure, cause) {
  if (MANAGEMENT.has(route)) return 'AUTHORITY_UNAVAILABLE';
  if (failure.code === 'ACCESS_AUTHORITY_UNAVAILABLE') return failure.code;
  return TYPED.has(cause.code) ? cause.code : 'AUTHORITY_UNAVAILABLE';
}

function connection (error) {
  const fail = async () => { throw error; };
  return { query: fail, withTenant: fail, readTenant: fail };
}
async function adapterFailures (error) {
  const conn = connection(error);
  const authority = await createTenantAuthorization({ namespace: 'tenant_auth', connection: conn, roleAdmitted: true });
  const access = await createAccessAuthority({ namespace: 'access_ns', authorityNamespace: 'tenant_auth', connection: conn, roleAdmitted: true });
  const legacy = await createLegacyAuthority({ namespace: 'legacy_ns', connection: conn, localVerification: true, roleAdmitted: true });
  const out = {};
  const claims = { tid: A, sub: 'subject', sid: 'session', kid: 'key', purpose: 'data' };
  for (const [name, call] of Object.entries({
    'tenant authority permission snapshot': () => authority.permissionSnapshot({ tenant: A, principal: SUBJECT }),
    'tenant authority subject snapshot': () => authority.subjectAuthorizationSnapshot({ tenant: A, principal: SUBJECT }),
    'current access snapshot': () => access.snapshot(claims),
    'legacy verifier read': () => legacy.readVerification(A),
    'legacy root read': () => legacy.read(A)
  })) {
    try { await call(); assert.fail(name + ' resolved'); } catch (failure) {
      assert.match(failure.code, /AUTHORITY_UNAVAILABLE$/, name);
      assert.ok(!failure.message.includes(PRIVATE), name + ' message carries no detail');
      out[name] = failure;
    }
  }
  return out;
}

const retryAfter = res => res.headers['retry-after'] === undefined ? undefined : Number(res.headers['retry-after']);

function tenantApp (failure) {
  const legacyRouter = express.Router();
  legacyRouter.use((req, res, next) => req.tenantAuthenticate().then(() => res.json({}), next));
  return createTenantApp({
    resolver: { resolve: async () => 'A' },
    verifyCredential: async () => { throw failure; },
    authorizeRequest: async () => true,
    tenantSettings: { read () {}, replace () {}, rollback () {} },
    subjectPolicy: { read () {}, replace () {} },
    dataRouter: express.Router(),
    dataAccess: async () => { throw failure; },
    legacyRouter
  });
}
function managementApp (failure) {
  return createSubjectManagementApp({ resolver: { resolve: async () => A },
    authenticateManagement: async () => { throw failure; }, subjectAdmin: { update () {}, remove () {} } });
}
function settingsApp (failure) {
  const app = express();
  app.use('/api/v1/tenant', ownerSettings({ resolver: { resolve: async () => A },
    authenticateManagement: async () => { throw failure; }, tenantSettings: { read () {}, replace () {}, rollback () {} } }));
  return app;
}
const ROUTES = {
  'v3 data': failure => request(tenantApp(failure)).get('/api/v3/entries').set('Authorization', 'Bearer x'),
  'v1 data': failure => request(tenantApp(failure)).get('/api/v1/entries.json').set('api-secret', 'synthetic'),
  'v2 data': failure => request(tenantApp(failure)).get('/api/v2/entries.json').set('api-secret', 'synthetic'),
  'tenant owner plane': failure => request(tenantApp(failure)).get('/api/v1/tenant/settings').set('Authorization', 'Bearer x'),
  'subject management': failure => request(managementApp(failure)).delete('/api/v2/authorization/subjects/subject').set('Authorization', 'Bearer x'),
  'owner settings': failure => request(settingsApp(failure)).get('/api/v1/tenant/settings').set('Authorization', 'Bearer x')
};

describe('an authority lookup failed by the datastore is a typed retryable 503', function () {
  let previous;
  before(() => { previous = scope.getTenancyMode(); scope.setTenancyMode('multi'); });
  after(() => scope.setTenancyMode(previous));

  for (const [outage, make] of Object.entries(OUTAGES)) {
    it(outage + ': 503 with Retry-After on every route, no detail in the body', async function () {
      const failures = await adapterFailures(make());
      for (const [lookup, failure] of Object.entries(failures)) {
        for (const [route, send] of Object.entries(ROUTES)) {
          const res = await send(failure);
          const label = outage + ' / ' + lookup + ' / ' + route;
          assert.equal(res.status, 503, label + ': ' + res.text);
          assert.deepEqual(res.body, { error: body(route, failure, make()) }, label);
          assert.ok(retryAfter(res) >= 1 && retryAfter(res) <= 2, label + ' Retry-After ' + res.headers['retry-after']);
          assert.ok(!res.text.includes(PRIVATE), label);
        }
      }
    });
  }

  for (const [defect, make] of Object.entries(DEFECTS)) {
    it(defect + ': 503 AUTHORITY_UNAVAILABLE with Retry-After, whatever the cause', async function () {
      const failures = await adapterFailures(make());
      for (const [lookup, failure] of Object.entries(failures)) {
        for (const [route, send] of Object.entries(ROUTES)) {
          const res = await send(failure);
          const label = defect + ' / ' + lookup + ' / ' + route;
          assert.equal(res.status, 503, label);
          assert.deepEqual(res.body, { error: body(route, failure, make()) }, label);
          assert.ok(retryAfter(res) >= 1 && retryAfter(res) <= 2, label + ' Retry-After ' + res.headers['retry-after']);
        }
      }
    });
  }

  it('withdrawn admission (datastore probe failed): STORAGE_UNAVAILABLE in the tenant app, as FIX-REFUSAL answers it, Retry-After everywhere', async function () {
    const f = require('./fixtures/operation-window-runtime-protocol')({ trustedWorker: false, available: () => false });
    let withdrawal;
    try { await f.window.acquireClient(f.client, A); } catch (error) { withdrawal = error; } finally { await f.window.close(); }
    assert.equal(require('../lib/tenant-lifecycle/generation-scope').isWithdrawal(withdrawal), true);
    const failures = await adapterFailures(withdrawal);
    for (const [lookup, failure] of Object.entries(failures)) {
      for (const [route, send] of Object.entries(ROUTES)) {
        const res = await send(failure);
        const label = lookup + ' / ' + route;
        assert.equal(res.status, 503, label);
        const expected = MANAGEMENT.has(route) ? 'AUTHORITY_UNAVAILABLE'
          : failure.code === 'ACCESS_AUTHORITY_UNAVAILABLE' ? failure.code : 'STORAGE_UNAVAILABLE';
        assert.deepEqual(res.body, { error: expected }, label);
        assert.ok(retryAfter(res) >= 1 && retryAfter(res) <= 2, label + ' Retry-After ' + res.headers['retry-after']);
      }
    }
  });

  it('authority defects that are not reads (unknown tenant, invalid rows, unsafe) also carry Retry-After', async function () {
    for (const code of ['TENANT_AUTHORITY_UNKNOWN', 'TENANT_AUTHORITY_INVALID', 'TENANT_AUTHORITY_UNSAFE', 'SECRETS_LEGACY_AUTHORITY_UNKNOWN', 'ACCESS_AUTHORITY_INVALID']) {
      for (const [route, send] of Object.entries(ROUTES)) {
        const res = await send(coded(code));
        assert.equal(res.status, 503, code + ' / ' + route);
        assert.ok(retryAfter(res) >= 1 && retryAfter(res) <= 2, code + ' / ' + route + ' Retry-After ' + res.headers['retry-after']);
      }
    }
  });
});
