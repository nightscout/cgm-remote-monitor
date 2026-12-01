'use strict';
// covers: lib/legacy-move/generation.js

// LM-K2 gate (roadmap 4.10, loader rulings): the load step makes the loaded
// rows the tenant's generation through the restore maintenance window, on
// native PostgreSQL with the window's own operator grants and authority row.
// After a load the window is active at the next generation, with an activated
// restore audit row; the tenant's business activity row is untouched.
// Red control: without the advance, a reader of the window stays on the old
// generation.
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { Client, Pool } = require('pg');
const { optInSuite } = require('./support/opt-in');
const { run } = require('../lib/migrations/postgres');
const maintenance = require('../lib/tenant-lifecycle/maintenance-window');
const lab = require('./fixtures/legacy-move-lab');
const record = require('../lib/legacy-move/record');
const uri = process.env.NS_TEST_POSTGRES_ADMIN_URI;

optInSuite(!!uri && /test/i.test(new URL(uri || 'postgres://x/none').pathname), 'disposable NS_TEST_POSTGRES_ADMIN_URI (database name containing test)')('legacy move load: generation advance through the restore window (native PostgreSQL)', function () {
  this.timeout(60000);
  const prefix = 'lmkg_' + randomBytes(5).toString('hex');
  const control = prefix + '_control', owner = prefix + '_owner', role = prefix + '_restore';
  const tenant = randomUUID();
  const scope = require('../lib/storage/tenant-scope');
  let admin, pool, generation, p, mode;
  const windowRow = async () => (await admin.query('SELECT phase, generation::text AS generation FROM ' + control + '.tenant_lifecycle_windows WHERE tenant_id=$1', [tenant])).rows[0];

  before(async function () {
    mode = scope.getTenancyMode(); scope.setTenancyMode('multi');
    admin = new Client({ connectionString: uri }); await admin.connect();
    const password = randomBytes(20).toString('hex');
    await admin.query('CREATE ROLE ' + owner + ' NOLOGIN');
    await admin.query('CREATE ROLE ' + role + " LOGIN PASSWORD '" + password + "'");
    await run('up', { namespace: control, catalogue: require('../lib/tenant-lifecycle/native-selection').catalogue(), connectionString: uri, direct: true });
    await admin.query('ALTER SCHEMA ' + control + ' OWNER TO ' + owner);
    for (const { tablename } of (await admin.query('SELECT tablename FROM pg_tables WHERE schemaname=$1', [control])).rows) await admin.query('ALTER TABLE ' + control + '.' + tablename + ' OWNER TO ' + owner);
    await admin.query('ALTER FUNCTION ' + control + '.tenant_lifecycle_backend_birth() OWNER TO ' + owner);
    for (const sql of maintenance.operatorGrants({ namespace: control, role })) await admin.query(sql);
    await admin.query('GRANT SELECT,UPDATE(phase) ON ' + control + '.tenant_lifecycle_key_retention TO ' + role);
    await admin.query('INSERT INTO ' + control + ".tenant_lifecycle_windows(tenant_id,lock_key,phase,generation) VALUES($1,$2,'active',1)", [tenant, require('../lib/tenant-registry/rules').lockKey(tenant)]);
    await admin.query('INSERT INTO ' + control + '.tenant_lifecycle_restore_authority(tenant_id,role_oid,active) VALUES($1,$2::regrole::oid,true)', [tenant, role]);
    const url = new URL(uri); url.username = role; url.password = password;
    pool = new Pool({ connectionString: url.toString(), max: 1 });
    generation = require('../lib/legacy-move/generation').create({ namespace: control, pool, drainTimeoutMs: 8000 });
    p = { clock: lab.clock(), mt: lab.multitenant(), legacy: lab.legacy(), credentials: lab.credentials(), tools: lab.toolCommands() };
  });
  after(async function () {
    if (mode) scope.setTenancyMode(mode);
    if (p) p.tools.close();
    if (pool) await pool.end();
    if (admin) {
      await admin.query('DROP SCHEMA IF EXISTS ' + control + ' CASCADE');
      for (const name of [role, owner]) { await admin.query('DROP OWNED BY ' + name).catch(() => {}); await admin.query('DROP ROLE IF EXISTS ' + name); }
      await admin.end();
    }
  });

  it('LMK2_LOAD_GENERATION: the load step advances the window generation once per load; the window is active again', async function () {
    const controller = require('../lib/legacy-move/controller').create({ store: record.memory(), ...lab.ports(p), generation, settings: lab.SETTINGS, now: p.clock.now,
      tools: require('../lib/legacy-move/tools').create({ loader: p.tools.loader, comparator: p.tools.comparator, catchup: p.tools.catchup, credentialsDir: p.tools.dir, outputDir: p.tools.dir + '/out', timeoutMs: 20000 }) });
    assert.deepEqual(await windowRow(), { phase: 'active', generation: '1' });
    assert.equal((await controller.apply('enroll', tenant, { hostname: 'g.example.test', legacyUpstream: 'http://legacy-g.example.test', source: 'rest:g' })).ok, true);
    const load = await controller.apply('load', tenant);
    assert.equal(load.ok, true, JSON.stringify(load));
    assert.deepEqual(await windowRow(), { phase: 'active', generation: '2' }, 'a reader of the window sees the new generation');
    assert.deepEqual(load.checked.find(row => row.name === 'generation').detail, { generation: '2', state: 'activated' });
    const audit = (await admin.query('SELECT state, generation::text AS generation FROM ' + control + '.tenant_lifecycle_restore_audit WHERE tenant_id=$1 ORDER BY generation', [tenant])).rows;
    assert.deepEqual(audit, [{ state: 'activated', generation: '2' }]);
    assert.equal((await controller.apply('load', tenant, { window: '2026-11-01T00:00:00Z/2026-11-02T00:00:00Z' })).ok, true);
    assert.deepEqual(await windowRow(), { phase: 'active', generation: '3' });
    // The business activity state is not the window: migration writes it only at enroll.
    assert.deepEqual(p.mt.of(tenant).activity, ['active']);
    assert.equal((await admin.query('SELECT count(*)::int AS n FROM ' + control + '.tenant_activity WHERE tenant_id=$1', [tenant])).rows[0].n, 0, 'no business activity row written');
  });
});
