'use strict';

// LMOVE-CONTROLLER gate (LM-K2 steps), end to end in one process: the scenario of
// tests/fixtures/legacy-move-lab.js through the PostgreSQL migration record
// (installed by the operator migration runner, used by a non-owner role with
// exactly record-postgres.grants()), the internal HTTP operations, and
// `nightscout admin migrate` as a child process. Enroll's credential carry is
// the real lib/legacy-move/credentials.js against a fake legacy site (API v2
// authorization) and a fake provisioning endpoint (lane LM-C's contract).
// The loader, comparator and catch-up are fake commands; the multitenant
// activity and connector and the legacy adapter are the fixture's fakes.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { Client } = require('pg');
const lab = require('./fixtures/legacy-move-lab');
const { optInSuite } = require('./support/opt-in');

const ADMIN_URI = process.env.NS_TEST_POSTGRES_ADMIN_URI;
const BIN = path.join(__dirname, '..', 'bin', 'nightscout.js');

function listen (handler) {
  return new Promise(resolve => { const server = http.createServer(handler); server.listen(0, '127.0.0.1', () => resolve(server)); });
}
const origin = server => 'http://127.0.0.1:' + server.address().port;
async function readJson (req) { const chunks = []; for await (const chunk of req) chunks.push(chunk); return chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}; }
function cli (args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, 'admin', 'migrate', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', chunk => { out += chunk; }); child.stderr.on('data', chunk => { err += chunk; });
    child.on('error', reject);
    child.on('close', code => resolve({ code, out, err }));
  });
}

optInSuite(!!ADMIN_URI, 'disposable NS_TEST_POSTGRES_ADMIN_URI')('legacy move controller over HTTP and the CLI (LMOVE-CONTROLLER gate, native PostgreSQL)', function () {
  this.timeout(180000);
  const schema = 'lmk_' + crypto.randomBytes(4).toString('hex'), role = schema + '_writer', password = crypto.randomBytes(12).toString('hex');
  const tenants = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()].sort();
  let admin, roleUrl, legacySite, adminSite, parts, store, controller, rest, credentialsDir;
  const provisioned = [], imported = [], entered = [];
  const roots = Object.fromEntries(tenants.map(tenant => [tenant, crypto.randomBytes(16).toString('hex')]));

  async function build () {
    if (store) await store.close();
    store = await require('../lib/legacy-move/record-postgres').create({ connectionString: roleUrl, namespace: schema });
    controller = require('../lib/legacy-move/controller').create({ store, ...lab.ports(parts), settings: lab.SETTINGS, now: parts.clock.now,
      credentials: require('../lib/legacy-move/credentials').create({ adminUrl: origin(adminSite), rootSecret: require('../lib/legacy-move/credentials').fileSecrets(credentialsDir) }),
      tools: require('../lib/legacy-move/tools').create({ loader: parts.tools.loader, comparator: parts.tools.comparator, catchup: parts.tools.catchup,
        credentialsDir, outputDir: parts.tools.dir + '/out', timeoutMs: 20000 }) });
    rest = require('../lib/legacy-move/rest').create({ controller });
  }

  before(async function () {
    admin = new Client({ connectionString: ADMIN_URI }); await admin.connect();
    await require('../lib/migrations/postgres').run('up', { direct: true, connectionString: ADMIN_URI, namespace: schema, catalogue: require('../lib/legacy-move/postgres-candidate.json') });
    await admin.query(`CREATE ROLE "${role}" LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${password}'`);
    for (const sql of require('../lib/legacy-move/record-postgres').grants({ namespace: schema, writer: role })) await admin.query(sql);
    const url = new URL(ADMIN_URI); url.username = role; url.password = password; roleUrl = url.toString();
    credentialsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmk-cred-'));
    for (const tenant of tenants) fs.writeFileSync(path.join(credentialsDir, tenant), roots[tenant] + '\n', { mode: 0o600 });
    const sha1 = text => crypto.createHash('sha1').update(text).digest('hex');
    // One synthetic legacy site answering every tenant's root (the test maps all tenants to it).
    legacySite = await listen((req, res) => {
      const known = Object.values(roots).some(root => sha1(root) === req.headers['api-secret']);
      if (!known) { res.writeHead(401); return res.end('{}'); }
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === '/api/v2/authorization/roles') return res.end(JSON.stringify([{ _id: 'r1', name: 'admin', permissions: ['*'] }, { _id: 'r2', name: 'readable', permissions: ['*:*:read'] }]));
      if (req.url === '/api/v2/authorization/subjects') return res.end(JSON.stringify([{ _id: '5f0000000000000000000001', name: 'synthetic-follower', roles: ['readable'], notes: 'synthetic', accessToken: 'synthetic-0000000000000001' }]));
      res.writeHead(404); res.end('{}');
    });
    adminSite = await listen(async (req, res) => {
      if (rest.matches(req.url)) return rest.handle(req, res);
      const body = await readJson(req);
      if (req.method === 'POST' && req.url === '/v1/tenants') {
        provisioned.push(body);
        res.writeHead(provisioned.filter(row => row.id === body.id).length === 1 ? 201 : 200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ id: body.id, outcome: 'created' }));
      }
      const secret = /^\/v1\/tenants\/([^/]+)\/secrets\/([^/]+)$/.exec(req.url);
      if (req.method === 'PUT' && secret) {
        const exists = entered.some(row => row.tenant === secret[1] && row.ref === secret[2]);
        if (!exists) entered.push({ tenant: secret[1], ref: secret[2], value: body.value });
        res.writeHead(exists ? 409 : 201, { 'content-type': 'application/json' });
        return res.end(JSON.stringify(exists ? { code: 'TENANT_SECRET_EXISTS' } : { outcome: 'created' }));
      }
      const match = /^\/v1\/tenants\/([^/]+)\/credential-import$/.exec(req.url);
      if (req.method === 'POST' && match) {
        imported.push({ tenant: match[1], ...body });
        const ok = body.rootSecret === roots[match[1]];
        res.writeHead(ok ? 200 : 409, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ verb: 'credential-import', tenant: match[1], ok, before: 'enrolled', after: ok ? 'imported' : 'enrolled',
          checked: [{ name: 'root', ok, detail: ok ? 'matches' : 'root differs' }], next: null, at: new Date().toISOString() }));
      }
      res.writeHead(404); res.end('{}');
    });
    const clock = lab.clock();
    parts = { clock, mt: lab.multitenant(), legacy: lab.legacy(), tools: lab.toolCommands() };
    await build();
  });
  after(async function () {
    if (store) await store.close();
    for (const server of [legacySite, adminSite]) if (server) await new Promise(resolve => server.close(resolve));
    if (parts) parts.tools.close();
    if (credentialsDir) fs.rmSync(credentialsDir, { recursive: true, force: true });
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.query(`DROP OWNED BY "${role}"`).catch(() => {}); await admin.query(`DROP ROLE IF EXISTS "${role}"`);
      await admin.end();
    }
  });

  it('LMK_HTTP_SCENARIO: the cohort scenario through the CLI and the HTTP operations on the PostgreSQL record', async function () {
    const url = () => origin(adminSite);
    const post = async (route, body) => (await fetch(url() + route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();
    const drive = {
      async one (verb, tenant, input = {}) {
        const args = [verb, '--id', tenant, '--url', url()];
        if (input.hostname) args.push('--hostname', input.hostname);
        if (input.legacyUpstream) args.push('--legacy-upstream', input.legacyUpstream);
        if (input.cohort) args.push('--cohort', input.cohort);
        if (input.source) args.push('--source', input.source);
        if (input.activity) args.push('--activity', input.activity);
        const run = await cli(args);
        assert.ok([0, 1].includes(run.code), 'exit ' + run.code + ' ' + run.err);
        const receipt = JSON.parse(run.out);
        assert.equal(run.code, receipt.ok ? 0 : 1);
        return receipt;
      },
      many: (verb, body) => verb === 'status' ? fetch(url() + '/v1/migration/status?cohort=' + body.cohort).then(res => res.json()) : post('/v1/migration/cohort/' + verb, body),
      routes: () => fetch(url() + '/v1/migration/routes').then(res => res.json()),
      async restart () { await build(); }
    };
    await lab.scenario({ drive, lab: parts, tenants, legacyOf: () => origin(legacySite) });
    // Credentials: provisioned with each tenant's own root, imported with the legacy roles and subjects (ids unchanged).
    assert.deepEqual(provisioned.map(row => row.id).sort(), tenants);
    for (const row of provisioned) assert.equal(row.rootSecret, roots[row.id]);
    assert.equal(imported.length, 3);
    const subject = require('../lib/tenant-connector/connector-subject');
    assert.deepEqual(imported[0].subjects, [{ id: '5f0000000000000000000001', name: 'synthetic-follower', roles: ['readable'], notes: 'synthetic' },
      { id: subject.SUBJECT.id, name: subject.SUBJECT.name, roles: [subject.ROLE.name], notes: subject.SUBJECT.notes }]);
    assert.deepEqual(imported[0].roles.map(row => row.name), ['admin', 'readable', 'connector-writer']);
    // The connector subject's token is entered once per tenant, and it is not the root.
    for (const tenant of tenants) {
      const rows = entered.filter(row => row.tenant === tenant);
      assert.deepEqual(rows.map(row => row.ref), ['connector-writer']);
      assert.equal(rows[0].value, subject.token(roots[tenant])); assert.notEqual(rows[0].value, roots[tenant]);
    }
    // Every verb also answers on its own over HTTP, with the CLI's receipt shape.
    const status = await fetch(url() + '/v1/migration/tenants/' + tenants[0]).then(res => res.json());
    assert.equal(status.verb, 'status'); assert.equal(status.before, null);
  });

  it('LMK_HTTP_STATUS_DURING_LOAD: GET status and `admin migrate status` answer while a cohort load holds the request open (RED CONTROL)', async function () {
    const real = require('../lib/legacy-move/tools').create({ loader: parts.tools.loader, comparator: parts.tools.comparator, catchup: parts.tools.catchup,
      credentialsDir, outputDir: parts.tools.dir + '/out', timeoutMs: 20000 });
    let release, started;
    const held = new Promise(resolve => { release = resolve; }), loading = new Promise(resolve => { started = resolve; });
    const tools = { ...real, async load (input) { started(input.tenant); await held; return real.load(input); } };
    const heldController = require('../lib/legacy-move/controller').create({ store, ...lab.ports(parts), credentials: lab.credentials(), settings: lab.SETTINGS, now: parts.clock.now, tools });
    const heldRest = require('../lib/legacy-move/rest').create({ controller: heldController });
    const server = await listen((req, res) => heldRest.handle(req, res));
    const wave = [crypto.randomUUID(), crypto.randomUUID()].sort();
    const base = origin(server);
    try {
      for (const [i, tenant] of wave.entries()) {
        const enrolled = await heldController.apply('enroll', tenant, { hostname: 'held-' + i + '.example.test', legacyUpstream: origin(legacySite), source: 'rest:held-' + i, cohort: 'wave-held' });
        assert.equal(enrolled.ok, true, JSON.stringify(enrolled));
      }
      const load = fetch(base + '/v1/migration/cohort/load', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cohort: 'wave-held' }) });
      assert.equal(await loading, wave[0]);
      const res = await fetch(base + '/v1/migration/status?cohort=wave-held', { signal: AbortSignal.timeout(3000) });
      const body = await res.json();
      assert.deepEqual(body.checked.map(row => row.name), wave);
      const first = body.checked[0].detail.status;
      assert.equal(first.find(row => row.name === 'state').detail, 'enrolled');
      assert.equal(first.find(row => row.name === 'running').detail.verb, 'load');
      // The operator's CLI, as a child process with a short timeout.
      const run = await cli(['status', '--cohort', 'wave-held', '--url', base, '--timeout', '5000']);
      assert.ok([0, 1].includes(run.code), 'exit ' + run.code + ' ' + run.err);
      assert.deepEqual(JSON.parse(run.out).checked.map(row => row.name), wave);
      release();
      const done = await (await load).json();
      assert.equal(done.ok, true, JSON.stringify(done));
      const after = await fetch(base + '/v1/migration/status?cohort=wave-held').then(r => r.json());
      assert.deepEqual(after.checked.map(row => row.detail.status.find(item => item.name === 'state').detail), ['loaded', 'loaded']);
    } finally {
      release();
      await new Promise(resolve => server.close(resolve));
    }
  });

  it('LMK_RECORD_GUARDS: the record refuses a second tenant on a hostname and a stale revision; routes read one snapshot', async function () {
    const tenant = crypto.randomUUID(), at = parts.clock.now();
    const base = { hostname: 'guard.example.test', legacyUpstream: 'http://127.0.0.1:1', cohort: null, source: null, active: 'legacy', legacyActive: true, delivery: false,
      connectorSince: null, routedAt: at, comparedAt: null, compareOk: null, compareReceipt: null, loadReceipt: null, catchupReceipt: null,
      retiredAt: null, enrolledAt: at, updatedAt: at };
    const row = await store.insert({ tenant, ...base });
    await assert.rejects(store.insert({ tenant: crypto.randomUUID(), ...base }), { code: 'MIGRATION_HOSTNAME_TAKEN' });
    await assert.rejects(store.insert({ tenant, ...base, hostname: 'other.example.test' }), { code: 'MIGRATION_ENROLL_CONFLICT' });
    const g = (await store.routes()).generation;
    // A retired legacy worker is never active.
    await assert.rejects(store.update(tenant, row.revision, { retiredAt: at }), { code: '23514' });
    await store.update(tenant, row.revision, { active: 'multitenant' }, { route: true });
    await assert.rejects(store.update(tenant, row.revision, { active: 'legacy' }, { route: true }), { code: 'MIGRATION_CONCURRENT_CHANGE' });
    assert.equal((await store.routes()).generation, g + 1, 'a refused update does not advance the generation');
    // The controller's role has no DELETE: a record is never removed.
    await assert.rejects(new Client({ connectionString: roleUrl }).connect().then(async client => { try { await client.query(`DELETE FROM "${schema}".legacy_moves`); } finally { await client.end(); } }), { code: '42501' });
  });
});
