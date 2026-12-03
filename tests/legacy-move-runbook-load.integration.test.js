'use strict';
// covers: docs/legacy-move-runbook.md, lib/legacy-move/tools.js, lib/cli/commands/load.js, lib/legacy-move/generation.js

// Candidate 2 acceptance (decision evidence-by-predictability): the runbook's
// own `sh` blocks, in order, as tests/legacy-move-runbook.test.js runs them,
// with the loader stub replaced by the real `nightscout load` (a MongoDB source,
// the lean PostgreSQL target) and the generation advanced through the real
// restore maintenance window. The other ports (edge, legacy worker, delivery,
// connector, comparator, catch-up) are the lab's fakes, as in the LM-K2 gate.
// Shadow (enroll, load, follow), Flip, Rollback, Flip, Retire: every block
// exits 0, the load is complete, and the window generation moved once for the
// one load. RUNBOOK_LOAD_PARTIAL=1 adds four refused BSON values to the source
// (the finding: the Shadow check accepts the partial load, the Flip's last
// check then fails on the `load` row).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { randomBytes, randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { Client, Pool } = require('pg');
const { optInSuite } = require('./support/opt-in');
const { run: migrate } = require('../lib/migrations/postgres');
const maintenance = require('../lib/tenant-lifecycle/maintenance-window');
const archiveLab = require('./fixtures/tenant-archive-lab');
const lab = require('./fixtures/legacy-move-lab');
const record = require('../lib/legacy-move/record');

const pg = process.env.NS_TEST_POSTGRES_ADMIN_URI;
const mongo = process.env.NS_TEST_MONGO_ADMIN_URI;
const enabled = !!pg && !!mongo && /test/i.test(new URL(pg || 'postgres://x/none').pathname);
const RUNBOOK = path.join(__dirname, '..', 'docs', 'legacy-move-runbook.md');
const BIN = path.join(__dirname, '..', 'bin', 'nightscout.js');
const listen = handler => new Promise(resolve => { const server = http.createServer(handler); server.listen(0, '127.0.0.1', () => resolve(server)); });
const origin = server => 'http://127.0.0.1:' + server.address().port;

function bash (script, env, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn('bash', ['-o', 'pipefail', '-c', script], { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 120000);
    child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', status => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
}
function blocks (title) {
  const text = fs.readFileSync(RUNBOOK, 'utf8');
  const start = text.indexOf('\n## ' + title + '\n');
  assert.ok(start >= 0, 'runbook section ' + title);
  const end = text.indexOf('\n## ', start + 1);
  const section = text.slice(start, end < 0 ? undefined : end);
  return [...section.matchAll(/```sh\n([\s\S]*?)```/g)].map(match => match[1].split('\n').map(line => line.trim()).join('\n').replace(/\\\n/g, ' ').trim());
}

optInSuite(enabled, 'NS_TEST_POSTGRES_ADMIN_URI (database name containing test) and NS_TEST_MONGO_ADMIN_URI')('legacy move runbook with the real loader (candidate 2 rehearsal)', function () {
  this.timeout(300000);
  const tenant = randomUUID();
  const host = 'runbook-load.example.test';
  const end = Date.now();
  // A source whose every value loads: a partial load stays not ok in status, so the
  // Flip's last check ("every signal is ok") cannot pass after one (candidate 2 finding).
  const source = process.env.RUNBOOK_LOAD_PARTIAL ? archiveLab.merge(archiveLab.history({ seed: 31, span: 10, end }), archiveLab.bsonVariety(end))
    : archiveLab.history({ seed: 31, span: 10, end });
  const database = 'lmrb_' + process.pid;
  const prefix = 'lmr_' + randomBytes(4).toString('hex');
  const control = prefix + '_control', owner = prefix + '_owner', role = prefix + '_window';
  let admin, pool, target, creds, p, controller, adminServer, edge, legacySite, work, env, scope, mode;
  const log = [];

  before(async function () {
    scope = require('../lib/storage/tenant-scope');
    mode = scope.getTenancyMode(); scope.setTenancyMode('multi');
    creds = await archiveLab.seedMongo(mongo, database, source);
    target = await archiveLab.commission(pg, [tenant]);
    admin = new Client({ connectionString: pg }); await admin.connect();
    const password = randomBytes(20).toString('hex');
    await admin.query('CREATE ROLE ' + owner + ' NOLOGIN');
    await admin.query('CREATE ROLE ' + role + " LOGIN PASSWORD '" + password + "'");
    await migrate('up', { namespace: control, catalogue: require('../lib/tenant-lifecycle/native-selection').catalogue(), connectionString: pg, direct: true });
    await admin.query('ALTER SCHEMA ' + control + ' OWNER TO ' + owner);
    for (const { tablename } of (await admin.query('SELECT tablename FROM pg_tables WHERE schemaname=$1', [control])).rows) await admin.query('ALTER TABLE ' + control + '.' + tablename + ' OWNER TO ' + owner);
    await admin.query('ALTER FUNCTION ' + control + '.tenant_lifecycle_backend_birth() OWNER TO ' + owner);
    for (const sql of maintenance.operatorGrants({ namespace: control, role })) await admin.query(sql);
    await admin.query('GRANT SELECT,UPDATE(phase) ON ' + control + '.tenant_lifecycle_key_retention TO ' + role);
    await admin.query('INSERT INTO ' + control + ".tenant_lifecycle_windows(tenant_id,lock_key,phase,generation) VALUES($1,$2,'active',1)", [tenant, require('../lib/tenant-registry/rules').lockKey(tenant)]);
    await admin.query('INSERT INTO ' + control + '.tenant_lifecycle_restore_authority(tenant_id,role_oid,active) VALUES($1,$2::regrole::oid,true)', [tenant, role]);
    const url = new URL(pg); url.username = role; url.password = password;
    pool = new Pool({ connectionString: url.toString(), max: 1 });

    p = { clock: lab.clock(), mt: lab.multitenant(), legacy: lab.legacy(), credentials: lab.credentials(), tools: lab.toolCommands() };
    const loadEnv = { ...process.env, NS_LOAD_SOURCE_CREDENTIAL: creds.tenantCredential, NS_LOAD_SOURCE_CREDENTIAL_KIND: 'mongodb-tenant',
      NS_LOAD_TARGET_PG: target.roleUri, NS_LOAD_TARGET_NAMESPACES: JSON.stringify(target.namespaces) };
    const generation = require('../lib/legacy-move/generation').create({ namespace: control, pool, drainTimeoutMs: 8000 });
    controller = require('../lib/legacy-move/controller').create({ store: record.memory(), ...lab.ports(p), generation, settings: lab.SETTINGS, now: p.clock.now,
      tools: require('../lib/legacy-move/tools').create({ loader: [process.execPath, BIN, 'load'], comparator: p.tools.comparator, catchup: p.tools.catchup,
        credentialsDir: p.tools.dir, outputDir: p.tools.dir + '/out', timeoutMs: 120000, env: loadEnv }) });
    const rest = require('../lib/legacy-move/rest').create({ controller });
    adminServer = await listen((req, res) => rest.matches(req.url) ? rest.handle(req, res) : (res.writeHead(404), res.end()));
    edge = await listen(async (req, res) => {
      const route = (await controller.routes()).routes.find(row => row.hostname === req.headers['x-site']);
      if (!route) { res.writeHead(404); return res.end(); }
      if (route.active === 'legacy') {
        const upstream = await fetch(route.legacy_upstream + req.url);
        res.writeHead(upstream.status, { 'content-type': 'application/json' });
        return res.end(await upstream.text());
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', settings: { units: 'mg/dl' } }));
    });
    legacySite = await listen((req, res) => {
      if (p.legacy.replicas.get(tenant) === 0 || p.legacy.removed.has(tenant)) { res.writeHead(502); return res.end(); }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', settings: { authDefaultRoles: 'readable' } }));
    });
    work = fs.mkdtempSync(path.join(os.tmpdir(), 'runbook-load-'));
    fs.mkdirSync(path.join(work, 'bin'));
    fs.writeFileSync(path.join(work, 'bin', 'nightscout'), '#!/bin/sh\nexec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(BIN) + ' "$@"\n', { mode: 0o755 });
    fs.writeFileSync(path.join(work, 'bin', 'curl'), '#!/bin/sh\nexec /usr/bin/curl -H "x-site: $PUBLIC_HOST" "$@"\n', { mode: 0o755 });
    env = { ...process.env, PATH: path.join(work, 'bin') + ':' + process.env.PATH, ADMIN: origin(adminServer), TENANT: tenant, PUBLIC_HOST: host, SITE: origin(edge),
      LEGACY: origin(legacySite), SOURCE: 'mongodb://' + new URL(mongo).host + '/' + database, COHORT: 'wave-runbook-load', API_SECRET_SHA1: 'synthetic-sha1' };
  });
  after(async function () {
    if (mode) scope.setTenancyMode(mode);
    for (const server of [adminServer, edge, legacySite]) if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    if (p) p.tools.close();
    if (work) fs.rmSync(work, { recursive: true, force: true });
    if (pool) await pool.end();
    if (admin) {
      await admin.query('DROP SCHEMA IF EXISTS ' + control + ' CASCADE');
      for (const name of [role, owner]) { await admin.query('DROP OWNED BY ' + name).catch(() => {}); await admin.query('DROP ROLE IF EXISTS ' + name); }
      await admin.end();
    }
    if (target) await target.drop();
    const c = new (require('mongodb').MongoClient)(mongo);
    await c.connect();
    try { await c.db(database).dropDatabase(); if (creds) await c.db('admin').command({ dropUser: creds.clusterUser }).catch(() => {}); } finally { await c.close(); }
    if (process.env.RUNBOOK_LOAD_LOG) fs.writeFileSync(process.env.RUNBOOK_LOAD_LOG, JSON.stringify(log, null, 1) + '\n');
  });

  async function section (title) {
    for (const block of blocks(title)) {
      const began = Date.now();
      const result = await bash(block, env, work);
      log.push({ section: title, block: block.slice(0, 200), status: result.status, ms: Date.now() - began });
      assert.equal(result.status, 0, title + ' block failed:\n' + block + '\n' + result.stdout + result.stderr);
    }
  }
  const windowRow = async () => (await admin.query('SELECT phase, generation::text AS generation FROM ' + control + '.tenant_lifecycle_windows WHERE tenant_id=$1', [tenant])).rows[0];
  const status = () => controller.apply('status', tenant);
  const served = async () => { const res = await fetch(origin(edge) + '/api/v1/status.json', { headers: { 'x-site': host } }); return res.status !== 200 ? 'none' : Object.hasOwn((await res.json()).settings, 'authDefaultRoles') ? 'legacy' : 'multitenant'; };

  it('RUNBOOK_REAL_LOAD: shadow (real load), flip, rollback, flip and retire; the real load is complete', async function () {
    await section('Shadow');
    const loadRow = (await status()).checked.find(row => row.name === 'load');
    assert.equal(loadRow.ok, true, JSON.stringify(loadRow));
    assert.equal(loadRow.detail.refused, 0);
    assert.deepEqual(await windowRow(), { phase: 'active', generation: '2' }, 'the load advanced the window generation once');
    const back = await archiveLab.readBack(pg, target.namespaces, tenant, target.roleUri);
    const stored = Object.values(back).reduce((sum, rows) => sum + (Array.isArray(rows) ? rows.length : 0), 0);
    assert.ok(stored > 1000, 'rows stored: ' + stored);
    log.push({ stored, loadRow });
    assert.equal((await status()).checked.find(row => row.name === 'state').detail, 'shadow');

    await section('Flip');
    assert.equal(await served(), 'multitenant');
    assert.equal(p.legacy.replicas.get(tenant), 0);
    await section('Rollback');
    assert.equal(await served(), 'legacy');
    assert.equal(p.legacy.replicas.get(tenant), 1);
    await section('Flip');
    assert.equal(await served(), 'multitenant');
    await section('Retire');
    assert.ok(p.legacy.removed.has(tenant), 'legacy removed');
    assert.deepEqual(await windowRow(), { phase: 'active', generation: '2' }, 'only the load moved the generation');
    assert.deepEqual(p.mt.of(tenant).activity, ['active'], 'activity written once, at enroll');
  });
});
