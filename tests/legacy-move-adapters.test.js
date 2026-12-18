'use strict';

// The legacy move controller's product adapters: the tenant connector
// configuration over the admin REST resources, the one-shot catch-up, the
// legacy adapter's reference command, the frame's source Host, and the admin
// configuration that composes the controller.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

function listen (handler) { return new Promise(resolve => { const server = http.createServer(handler); server.listen(0, '127.0.0.1', () => resolve(server)); }); }
async function readJson (req) { const chunks = []; for await (const chunk of req) chunks.push(chunk); return chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null; }

describe('legacy move adapters and configuration', function () {
  this.timeout(20000);

  it('LMK_CONNECTOR_CONFIG: set creates or reuses the legacy reader once, enters its token and the endpoint, writes as the connector subject; never the root', async function () {
    const tenant = randomUUID(), secrets = new Map(), calls = [], root = 'synthetic-root-0001';
    const sha1 = text => require('node:crypto').createHash('sha1').update(text).digest('hex');
    let row = null, readers = [];
    // The legacy site's API v2 subjects, as a single site answers them.
    const legacySite = await listen(async (req, res) => {
      const body = await readJson(req);
      const send = (status, value) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
      if (req.headers['api-secret'] !== sha1(root) || req.url !== '/api/v2/authorization/subjects') return send(401, {});
      if (req.method === 'POST') { readers.push({ ...body, accessToken: 'nightscoutcon-0123456789abcdef' }); return send(201, {}); }
      send(200, readers);
    });
    const server = await listen(async (req, res) => {
      const body = await readJson(req); calls.push([req.method, req.url]);
      const send = (status, value) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
      const secret = /^\/v1\/tenants\/([^/]+)\/secrets\/([^/]+)$/.exec(req.url);
      if (secret) { if (secrets.has(secret[2])) return send(409, { code: 'TENANT_SECRET_EXISTS' }); secrets.set(secret[2], body.value); return send(201, { outcome: 'created' }); }
      if (req.url === '/v1/tenants/' + tenant + '/connector-sources/legacy-move') {
        if (req.method === 'GET') return row ? send(200, row) : send(404, { code: 'CONNECTOR_SOURCE_NOT_FOUND' });
        if ((row?.generation || 0) !== body.ifGeneration) return send(409, { code: 'CONNECTOR_GENERATION_CONFLICT' });
        row = { generation: (row?.generation || 0) + 1, enabled: body.enabled, deleted: false, connector: body.connector };
        return send(row.generation === 1 ? 201 : 200, { outcome: 'ok', definition: row });
      }
      send(404, {});
    });
    try {
      const legacy = 'http://127.0.0.1:' + legacySite.address().port;
      const connector = require('../lib/legacy-move/connector').create({ adminUrl: 'http://127.0.0.1:' + server.address().port, rootSecret: async () => root });
      assert.equal(await connector.set({ tenant, legacy }), 'set');
      assert.equal(await connector.set({ tenant, legacy }), 'already set');
      assert.equal(readers.length, 1, 'the legacy reader is created once and reused');
      assert.deepEqual(readers[0].roles, ['readable']); assert.equal(readers[0].name, 'nightscout-connect-reader');
      assert.deepEqual([...secrets.keys()].sort(), ['connector-legacy-move-endpoint', 'connector-legacy-move-reader']);
      // Every reference is one provisioning's secret entry admits.
      for (const ref of secrets.keys()) assert.match(ref, require('../lib/tenant-registry/provision').SECRET_REF);
      assert.equal(secrets.get('connector-legacy-move-endpoint'), legacy + '/');
      assert.equal(secrets.get('connector-legacy-move-reader'), 'nightscoutcon-0123456789abcdef');
      // RED CONTROL: no secret the connector holds is the root.
      for (const value of secrets.values()) assert.notEqual(value, root);
      assert.equal(row.connector.sourceCredentialKind, 'token'); assert.equal(row.connector.writeCredential, 'connector-writer'); assert.equal(row.enabled, true);
      assert.doesNotThrow(() => require('../lib/tenant-connector/config').connectorOf(row.connector));
      assert.equal(await connector.clear(tenant), 'cleared'); assert.equal(row.enabled, false);
      assert.equal(await connector.clear(tenant), 'already clear');
      assert.equal(await connector.set({ tenant, legacy }), 'set'); assert.equal(row.generation, 3);
    } finally { await new Promise(resolve => server.close(resolve)); await new Promise(resolve => legacySite.close(resolve)); }
  });

  it('LMK_CATCHUP: frames multitenant -> legacy with the public Host until one copies nothing; a failing frame is a failed receipt', async function () {
    const tenant = randomUUID(), built = [];
    let counts = [{ entries: 5 }, { entries: 2, treatments: 1 }, {}];
    const frame = { create (options) { built.push(options); return { run: async () => { const next = counts.shift(); if (!next) throw Object.assign(new Error(), { code: 'CONNECTOR_GAP_FAILED', status: 423 }); return { counts: next }; } }; } };
    const run = options => require('../lib/legacy-move/catchup').run({ tenant, multitenant: 'http://api.internal:8080', host: 'site-a.example.test', legacy: 'http://legacy-a.example.test:1337', credential: 'synthetic', frame, ...options });
    const ok = await run();
    assert.equal(ok.ok, true); assert.deepEqual(ok.checked[0].detail, { frames: 3, entries: 7, treatments: 1, devicestatus: 0, profiles: 0 });
    assert.equal(built[0].endpoint.href, 'http://api.internal:8080/'); assert.equal(built[0].sourceHost, 'site-a.example.test');
    assert.equal(built[0].api, 'http://legacy-a.example.test:1337/'); assert.equal(built[0].host, 'legacy-a.example.test:1337');
    // The Nightscout source re-reads the newest profile on every poll: a frame that
    // copies only that one profile is converged (red before: maxFrames reached).
    counts = [{ entries: 1, profiles: 1 }, { profiles: 2 }, { profiles: 1 }, ...Array(60).fill({ profiles: 1 })];
    const steady = await run();
    assert.equal(steady.ok, true, JSON.stringify(steady.checked)); assert.equal(steady.checked[0].detail.frames, 3);
    counts = [];
    const failed = await run();
    assert.equal(failed.ok, false); assert.equal(failed.checked[0].detail.code, 'CONNECTOR_GAP_FAILED'); assert.equal(failed.checked[0].detail.status, 423);
  });

  it('LMK_LEGACY_COMMAND: the reference adapter runs scale and remove with explicit arguments; non-zero exit refuses', async function () {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmk-legacy-')), log = path.join(dir, 'calls');
    const script = path.join(dir, 'adapter.js');
    fs.writeFileSync(script, `require('fs').appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ') + '\\n'); process.exit(process.argv.includes('fail.example.test') ? 3 : 0);`);
    try {
      const legacy = require('../lib/legacy-move/legacy').command([process.execPath, script]);
      await legacy.scale('t-1', 0, { hostname: 'a.example.test' });
      await legacy.remove('t-1', { hostname: 'a.example.test' });
      await assert.rejects(legacy.scale('t-2', 1, { hostname: 'fail.example.test' }), { code: 'MIGRATION_LEGACY_FAILED', detail: 'exit 3' });
      assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), ['scale --tenant t-1 --hostname a.example.test --replicas 0', 'remove --tenant t-1 --hostname a.example.test',
        'scale --tenant t-2 --hostname fail.example.test --replicas 1']);
      await assert.rejects(require('../lib/legacy-move/legacy').command([]).scale('t', 0, { hostname: 'x' }), { code: 'MIGRATION_LEGACY_UNCONFIGURED' });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('LMK_FRAME_SOURCE_HOST: the connector frame sends the source Host only when given', function () {
    const seen = [];
    const axios = { create: options => { seen.push(options.headers); return { interceptors: { request: { use () {} }, response: { use () {} } }, get: async () => ({ data: [] }), post: async () => ({ data: {} }) }; } };
    const create = sourceHost => require('../lib/tenant-connector/frame').create({ tenant: randomUUID(), api: 'http://legacy.example.test/', host: 'legacy.example.test', endpoint: new URL('http://api.internal/'),
      sourceHost, credential: 'c', credentialKind: 'api-secret', writeCredential: 'w', collections: ['entries'], axios });
    create('site-a.example.test');
    assert.ok(seen.some(headers => headers.Host === 'site-a.example.test'));
    seen.length = 0; create(undefined);
    assert.ok(!seen.some(headers => headers.Host === 'site-a.example.test'));
  });

  it('LMJ_TOOL_CREDENTIALS: the loader and comparator receive the tenant\'s root secret in their environment, never in flags', async function () {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmj-tools-'));
    try {
      const tenant = randomUUID(), other = randomUUID(), secret = 'synthetic-root-' + randomUUID();
      fs.writeFileSync(path.join(dir, tenant), secret + '\n', { mode: 0o600 });
      // A tool that reports, without printing the secret, what it received.
      const script = path.join(dir, 'probe.js');
      fs.writeFileSync(script, `const t=process.argv[process.argv.indexOf('--tenant')+1];const e=process.env;const s=${JSON.stringify(secret)};
        const flags=process.argv.slice(1).join(' ');
        console.log(JSON.stringify({verb:'probe',tenant:t,ok:true,before:null,after:null,next:null,at:new Date().toISOString(),checked:[
          {name:'load',ok:e.NS_LOAD_SOURCE_CREDENTIAL===s,detail:''},{name:'legacy',ok:e.NS_COMPARE_LEGACY_CREDENTIAL===s,detail:''},
          {name:'multitenant',ok:e.NS_COMPARE_MULTITENANT_CREDENTIAL===s,detail:''},{name:'flags',ok:!flags.includes(s),detail:''}]}))`);
      const probe = [process.execPath, script];
      const tools = require('../lib/legacy-move/tools').create({ loader: probe, comparator: probe, credentialsDir: dir, outputDir: path.join(dir, 'out'), timeoutMs: 20000 });
      const okOf = receipt => Object.fromEntries(receipt.checked.map(row => [row.name, row.ok]));
      for (const receipt of [await tools.load({ tenant, source: 'http://legacy.invalid' }),
        await tools.compare({ tenant, legacy: 'http://legacy.invalid', multitenant: 'http://api.invalid', host: 'site.example.test', window: '1970-01-01T00:00:00.000Z/2026-01-01T00:00:00.000Z' })]) {
        assert.deepEqual(okOf(receipt), { load: true, legacy: true, multitenant: true, flags: true });
      }
      // Another tenant has no file: nothing of this tenant's leaks into its tools.
      assert.deepEqual(okOf(await tools.load({ tenant: other, source: 'http://legacy.invalid' })), { load: false, legacy: false, multitenant: false, flags: true });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('LMJ_TOOLS_MOUNT: the comparator answers at /v1/migration/tools with the tenant\'s credential; other paths reach the verbs', async function () {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmj-mount-'));
    const tenant = randomUUID(), secret = 'synthetic-root-' + randomUUID();
    fs.writeFileSync(path.join(dir, tenant), secret + '\n', { mode: 0o600 });
    const seen = [];
    // Both sides refuse every read, so the comparison cannot run; the headers are what is measured.
    const site = await listen((req, res) => { seen.push(req.headers['api-secret'] || null); res.writeHead(401, { 'content-type': 'application/json' }); res.end('{}'); });
    const verbs = { prefix: '/v1/migration/', matches: url => url.startsWith('/v1/migration/'), handle: (req, res) => { res.writeHead(299); res.end(); } };
    const mounted = require('../lib/legacy-move').withTools(verbs, { loader: [], credentialsDir: dir }, () => false, { PATH: process.env.PATH });
    const server = await listen((req, res) => mounted.handle(req, res));
    const base = 'http://127.0.0.1:' + server.address().port;
    try {
      const origin = 'http://127.0.0.1:' + site.address().port;
      const post = (route, body) => fetch(base + route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      let res = await post('/v1/migration/tools/compare', { tenant, legacy: origin, multitenant: origin, host: 'site.example.test', window: '2026-01-01T00:00:00.000Z/2026-01-02T00:00:00.000Z' });
      const receipt = await res.json();
      assert.equal(res.status, 200); assert.equal(receipt.verb, 'compare'); assert.equal(receipt.tenant, tenant); assert.equal(receipt.ok, false);
      assert.ok(seen.length > 0);
      assert.ok(seen.every(value => value === require('node:crypto').createHash('sha1').update(secret).digest('hex')), 'every read carries the tenant root');
      assert.ok(!JSON.stringify(receipt).includes(secret));
      res = await post('/v1/migration/tools/compare', { tenant });
      assert.equal(res.status, 400); assert.equal((await res.json()).checked.some(check => check.name === 'arguments'), true);
      // An output directory is the command's flag, not a request field: no path from a body reaches the filesystem.
      const named = path.join(dir, 'named-by-request');
      for (const verb of ['compare', 'repair']) {
        res = await post('/v1/migration/tools/' + verb, { tenant, legacy: origin, multitenant: origin, host: 'site.example.test', window: '2026-01-01T00:00:00.000Z/2026-01-02T00:00:00.000Z', out: named });
        assert.equal(res.status, 400, verb); assert.equal((await res.json()).checked[0].detail.code, 'COMPARE_OUT', verb);
        assert.equal(fs.existsSync(named), false, verb + ' wrote under a directory the request named');
      }
      res = await post('/v1/migration/tools/repair', { tenant, legacy: origin, multitenant: origin, window: '2026-01-01T00:00:00.000Z/2026-01-02T00:00:00.000Z' });
      assert.ok([200, 400].includes(res.status)); assert.equal((await res.json()).verb, 'repair');
      res = await fetch(base + '/v1/migration/tools/unknown', { method: 'POST' }); assert.equal(res.status, 404);
      res = await fetch(base + '/v1/migration/routes'); assert.equal(res.status, 299, 'the verbs keep their paths');
    } finally { server.close(); site.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('LMK_CONFIG: NS_MIGRATION_PG composes the migration section; admin-config validates it', function () {
    const settings = require('../lib/server/serve/deployment-settings');
    const source = { NS_MIGRATION_PG: 'postgres://migration:pw@127.0.0.1:5432/ns', NS_MIGRATION_MULTITENANT_URL: 'http://api.internal:8080',
      ADMIN_PORT: '9443', NS_MIGRATION_LOADER: 'nightscout legacy-load', NS_MIGRATION_LEGACY_COMMAND: '/opt/provider/legacy-adapter', NS_SECRETS_DIR: '/run/ns-config' };
    const value = settings.configuration('admin', source);
    assert.deepEqual(value.migration.loader, ['nightscout', 'legacy-load']);
    assert.deepEqual(value.migration.legacy, ['/opt/provider/legacy-adapter']);
    assert.deepEqual(value.migration.catchup, []);
    // LM-K2: the clean period, drain and rollback window served only the removed ordering guards.
    for (const key of ['cleanPeriodSeconds', 'drainSeconds', 'rollbackWindowHours']) assert.equal(Object.hasOwn(value.migration, key), false, key);
    // Enroll takes no activity state (maintainer 2026-12-18): the operator actor served only the removed carry.
    assert.equal(Object.hasOwn(value.migration, 'operator'), false);
    const parsed = require('../lib/server/serve/admin-config').parse(value, source);
    assert.equal(parsed.migration.adminUrl, 'http://127.0.0.1:9443');
    assert.equal(parsed.migration.settingsDir, '/run/ns-config/migration-settings');
    assert.equal(settings.configuration('admin', { ...source, NS_MIGRATION_SETTINGS_DIR: '/srv/legacy-env' }).migration.settingsDir, '/srv/legacy-env');
    assert.throws(() => require('../lib/server/serve/admin-config').parse({ ...value, migration: { ...value.migration, settingsDir: 'relative' } }, source));
    assert.match(parsed.migration.activity.pending.table, /tenant_consumer_checkpoint/);
    assert.throws(() => require('../lib/server/serve/admin-config').parse({ ...value, migration: { ...value.migration, cleanPeriodSeconds: 0 } }, source));
    assert.throws(() => require('../lib/server/serve/admin-config').parse({ ...value, migration: { ...value.migration, operator: { principal: 'p', consumer: 'c' } } }, source));
    assert.throws(() => settings.configuration('admin', { ...source, NS_MIGRATION_MULTITENANT_URL: '' }), /NS_MIGRATION_MULTITENANT_URL/);
  });
});
