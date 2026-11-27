'use strict';

// The legacy move follower (lib/legacy-move/follower.js): the tenant connector
// frame in either direction, one direction per tenant, stop waits for an
// in-flight frame; and the admin configuration that composes the controller.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const followerOf = require('../lib/legacy-move/follower');

function fakeFrame () {
  const built = []; let release = null;
  return { built, hold () { let resolve; const gate = new Promise(r => { resolve = r; }); release = resolve; return gate; },
    get release () { return release; },
    create (options) { const row = { options, runs: 0, gate: null }; built.push(row);
      return { run: async () => { row.runs++; if (row.gate) await row.gate; if (row.fail) throw Object.assign(new Error(), { code: row.fail }); return { counts: {} }; } }; } };
}
const manual = () => { const timers = []; return { timers, setInterval: (fn) => { timers.push(fn); return fn; }, clearInterval: fn => { const i = timers.indexOf(fn); if (i >= 0) timers.splice(i, 1); } }; };
const ends = { hostname: 'site-a.example.test', legacy: 'http://legacy-a.example.test:1337', multitenant: 'http://api.internal:8080' };

describe('legacy move follower and configuration', function () {
  it('LMK_FOLLOWER_DIRECTIONS: forward reads legacy and writes multitenant with the public Host; reverse the other way', async function () {
    const frame = fakeFrame(), tenant = randomUUID();
    const follower = followerOf.create({ credentials: async () => 'synthetic-root-secret-0001', pollMs: 1000, frame, schedule: manual() });
    await follower.start(tenant, 'forward', ends);
    const forward = frame.built[0].options;
    assert.equal(forward.endpoint.href, 'http://legacy-a.example.test:1337/');
    assert.equal(forward.api, 'http://api.internal:8080/'); assert.equal(forward.host, 'site-a.example.test'); assert.equal(forward.sourceHost, undefined);
    assert.equal(forward.credential, 'synthetic-root-secret-0001'); assert.equal(forward.writeCredential, 'synthetic-root-secret-0001');
    await assert.rejects(follower.start(tenant, 'reverse', ends), { code: 'MIGRATION_FOLLOWERS_EXCLUSIVE' });
    await follower.stop(tenant, 'forward');
    await follower.start(tenant, 'reverse', ends);
    const reverse = frame.built[1].options;
    assert.equal(reverse.endpoint.href, 'http://api.internal:8080/'); assert.equal(reverse.sourceHost, 'site-a.example.test');
    assert.equal(reverse.api, 'http://legacy-a.example.test:1337/'); assert.equal(reverse.host, 'legacy-a.example.test:1337');
    assert.deepEqual((await follower.status(tenant)).forward, { running: false });
    await follower.close();
  });

  it('LMK_FOLLOWER_STOP_SETTLES: stop resolves after the in-flight frame; a failing frame clears healthySince and a success restarts it', async function () {
    let t = 1000; const frame = fakeFrame(), tenant = randomUUID(), schedule = manual();
    const follower = followerOf.create({ credentials: async () => 'synthetic', pollMs: 1000, frame, schedule, now: () => t });
    await follower.start(tenant, 'forward', ends);
    await new Promise(resolve => setImmediate(resolve));
    const row = frame.built[0];
    row.fail = 'CONNECTOR_WRITE_FAILED'; t = 2000; schedule.timers[0](); await new Promise(resolve => setImmediate(resolve));
    assert.equal((await follower.status(tenant)).forward.error, 'CONNECTOR_WRITE_FAILED');
    assert.equal((await follower.status(tenant)).forward.healthySince, null);
    row.fail = null; t = 3000; schedule.timers[0](); await new Promise(resolve => setImmediate(resolve));
    assert.equal((await follower.status(tenant)).forward.healthySince, 3000);
    let open; row.gate = new Promise(resolve => { open = resolve; });
    schedule.timers[0]();
    let stopped = false; const stopping = follower.stop(tenant, 'forward').then(() => { stopped = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stopped, false, 'stop waits for the frame in flight');
    open(); await stopping;
    assert.equal(schedule.timers.length, 0);
  });

  it('LMK_FRAME_SOURCE_HOST: the connector frame sends the source Host only when given', function () {
    const seen = [];
    const axios = { create: options => { seen.push(options.headers); return { interceptors: { request: { use () {} }, response: { use () {} } }, get: async () => ({ data: [] }), post: async () => ({ data: {} }) }; } };
    require('../lib/tenant-connector/frame').create({ tenant: randomUUID(), api: 'http://legacy.example.test/', host: 'legacy.example.test', endpoint: new URL('http://api.internal/'),
      sourceHost: 'site-a.example.test', credential: 'c', credentialKind: 'api-secret', writeCredential: 'w', collections: ['entries'], axios });
    assert.ok(seen.some(headers => headers.Host === 'site-a.example.test'));
  });

  it('LMK_CONFIG: NS_MIGRATION_PG composes the migration section; admin-config validates it', function () {
    const settings = require('../lib/server/serve/deployment-settings');
    const source = { NS_PG_PREFIX: 'nsdemo', NS_MIGRATION_PG: 'postgres://migration:pw@127.0.0.1:5432/ns', NS_MIGRATION_MULTITENANT_URL: 'http://api.internal:8080',
      ADMIN_PORT: '9443', NS_MIGRATION_LOADER: 'nightscout legacy-load', NS_SECRETS_DIR: '/run/ns-config' };
    const value = settings.configuration('admin', source);
    assert.equal(value.migration.namespace, 'nsdemo_migration');
    assert.deepEqual(value.migration.loader, ['nightscout', 'legacy-load']);
    assert.equal(value.migration.cleanPeriodSeconds, 86400); assert.equal(value.migration.rollbackWindowHours, 72);
    assert.equal(value.migration.credentialsDir, '/run/ns-config/migration');
    const parsed = require('../lib/server/serve/admin-config').parse(value, source);
    assert.equal(parsed.migration.multitenantUrl, 'http://api.internal:8080');
    assert.equal(parsed.migration.adminUrl, 'http://127.0.0.1:9443');
    assert.throws(() => settings.configuration('admin', { ...source, NS_MIGRATION_ROLLBACK_WINDOW_H: '12' }), /24 to 72/);
    assert.throws(() => settings.configuration('admin', { ...source, NS_MIGRATION_MULTITENANT_URL: '' }), /NS_MIGRATION_MULTITENANT_URL/);
  });
});
