'use strict';

// Step-up re-authentication on the management routes that remove a subject, replace or roll back tenant
// settings, or pause a tenant's alarms (the existing human-session check: authentication within 300 s).
// Unpause and reads stay on an ordinary session. Synthetic tenants and no listener.
const assert = require('node:assert/strict');
const express = require('express');
const request = require('supertest');
const createResolver = require('../lib/tenant-resolution');
const ownerSettings = require('../lib/server/tenant-app/owner-settings');
const { createSubjectManagementApp } = require('../lib/server/subject-management-app');

const A = '11111111-1111-4111-8111-111111111111';
const actor = { tenant: A, principal: 'manager', consumer: 'owner' };

function fixture (fresh) {
  const seen = [];
  const authenticateManagement = async ({ credential, sensitive }) => {
    if (credential !== 'synthetic-management') return null;
    seen.push(sensitive === true);
    if (sensitive && !fresh()) throw Object.assign(new Error('HUMAN_REAUTH_REQUIRED'), { code: 'HUMAN_REAUTH_REQUIRED' });
    return actor;
  };
  const effects = [];
  const tenantSettings = {
    read: async () => ({ version: 1, values: {} }),
    replace: async () => { effects.push('replace'); return { version: 2, values: {} }; },
    rollback: async () => { effects.push('rollback'); return { version: 3, values: {} }; }
  };
  const tenantActivity = {
    read: async () => ({ version: 1, paused: false }),
    transition: async (_who, verb) => { effects.push(verb); return { version: 2, paused: verb === 'pause' }; }
  };
  const resolver = createResolver({ aliases: [{ host: 'one.example.test', tenant: A }] });
  const subjectAdmin = { update: async () => ({}), remove: async () => { effects.push('remove'); return {}; } };
  const app = express();
  app.use('/api/v1/tenant', ownerSettings({ resolver, authenticateManagement, tenantSettings, tenantActivity }));
  app.use(createSubjectManagementApp({ resolver, authenticateManagement, subjectAdmin }));
  const call = (method, path, body) => {
    const req = request(app)[method](path).set('Host', 'one.example.test').set('Authorization', 'Bearer synthetic-management');
    return body === undefined ? req : req.send(body);
  };
  return { call, seen, effects };
}

const CHANGES = [
  ['delete', '/api/v2/authorization/subjects/synthetic', undefined, 'remove'],
  ['put', '/api/v1/tenant/settings', { expectedVersion: 1, values: {} }, 'replace'],
  ['put', '/api/v1/tenant/SETTINGS/', { expectedVersion: 1, values: {} }, 'replace'],
  ['post', '/api/v1/tenant/settings/rollback', { expectedVersion: 2, restoredFrom: 1 }, 'rollback'],
  ['post', '/api/v1/tenant/activity/pause', { expectedVersion: 1 }, 'pause'],
  ['post', '/api/v1/tenant/activity/pause/', { expectedVersion: 1 }, 'pause']
];

describe('management step-up covers removal, settings change and pause', function () {
  for (const [method, path, body, effect] of CHANGES) {
    it(method.toUpperCase() + ' ' + path + ' needs a recent sign-in and changes nothing without one', async function () {
      const stale = fixture(() => false);
      const refused = await stale.call(method, path, body);
      assert.notEqual(refused.status, 200, 'a stale session is refused');
      assert.deepEqual(stale.effects, [], 'nothing changed');
      assert.deepEqual(stale.seen, [true], 'the verifier was asked for a recent sign-in');
      const recent = fixture(() => true);
      assert.equal((await recent.call(method, path, body)).status, 200);
      assert.deepEqual(recent.effects, [effect]);
    });
  }

  it('reads and unpause stay on an ordinary session', async function () {
    const f = fixture(() => false);
    assert.equal((await f.call('get', '/api/v1/tenant/settings')).status, 200);
    assert.equal((await f.call('get', '/api/v1/tenant/activity')).status, 200);
    assert.equal((await f.call('post', '/api/v1/tenant/activity/unpause', { expectedVersion: 2 })).status, 200);
    assert.deepEqual(f.seen, [false, false, false]);
    assert.deepEqual(f.effects, ['unpause']);
  });
});
