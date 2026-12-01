'use strict';
// covers: lib/legacy-move/generation.js, lib/tenant-lifecycle/maintenance-window.js

// The load step's generation advance on the deployed control namespace: the
// native lifecycle catalogue (the only lifecycle selection,
// legacy-topology-retirement), with the migration role's grants exactly as the
// compose binding builds them (maintenance-window operatorGrants with the
// native selection bound and `recommission: false`, round 3 O7). Lab L-COH
// (2026-11-30) found every controller load refused at the generation row,
// LIFECYCLE_WINDOW_SCHEMA_UNSAFE, so a loaded tenant's served window stayed
// empty until its next write. legacy-move-generation.integration.test.js runs
// on the retired candidate catalogue and never saw it. Ruling C6(3)
// (2026-12-01, option B): the migration grants carry the recommission
// readiness grants and still no UPDATE on tenant_activity.
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { Client, Pool } = require('pg');
const { optInSuite } = require('./support/opt-in');
const { run } = require('../lib/migrations/postgres');
const maintenance = require('../lib/tenant-lifecycle/maintenance-window');
const nativeSelection = require('../lib/tenant-lifecycle/native-selection');
const uri = process.env.NS_TEST_POSTGRES_ADMIN_URI;

optInSuite(!!uri && /test/i.test(new URL(uri || 'postgres://x/none').pathname), 'disposable NS_TEST_POSTGRES_ADMIN_URI (database name containing test)')('legacy move load: generation advance on the native lifecycle catalogue with the O7 migration grants', function () {
  this.timeout(60000);
  const prefix = 'lmgn_' + randomBytes(5).toString('hex');
  const control = prefix + '_control', owner = prefix + '_owner', role = prefix + '_migration';
  const selection = nativeSelection.create({ namespace: prefix + '_checkpoint', lifecycleNamespace: control, consumer: 'evaluator-lmgn' });
  const tenant = randomUUID();
  const scope = require('../lib/storage/tenant-scope');
  const digest = 'a'.repeat(64);
  let admin, pool, mode;
  const windowRow = async () => (await admin.query('SELECT phase, generation::text AS generation FROM ' + control + '.tenant_lifecycle_windows WHERE tenant_id=$1', [tenant])).rows[0];

  before(async function () {
    mode = scope.getTenancyMode(); scope.setTenancyMode('multi');
    admin = new Client({ connectionString: uri }); await admin.connect();
    const password = randomBytes(20).toString('hex');
    await admin.query('CREATE ROLE ' + owner + ' NOLOGIN');
    await admin.query('CREATE ROLE ' + role + " LOGIN PASSWORD '" + password + "'");
    await run('up', { namespace: control, catalogue: nativeSelection.catalogue(selection), connectionString: uri, direct: true });
    await admin.query('ALTER SCHEMA ' + control + ' OWNER TO ' + owner);
    for (const { tablename } of (await admin.query('SELECT tablename FROM pg_tables WHERE schemaname=$1', [control])).rows) await admin.query('ALTER TABLE ' + control + '.' + tablename + ' OWNER TO ' + owner);
    await admin.query('ALTER FUNCTION ' + control + '.tenant_lifecycle_backend_birth() OWNER TO ' + owner);
    // The compose binding's migration grants (nightscout-deploy bindings/compose/multitenant/migration.js):
    // the activity operator grants and the window grants.
    for (const sql of require('../lib/tenant-activity/postgres').grants({ namespace: control, operator: role })) await admin.query(sql);
    for (const sql of maintenance.operatorGrants({ namespace: control, role, nativeSelection: selection, recommission: false })) await admin.query(sql);
    await admin.query('INSERT INTO ' + control + ".tenant_lifecycle_windows(tenant_id,lock_key,phase,generation) VALUES($1,$2,'active',1)", [tenant, require('../lib/tenant-registry/rules').lockKey(tenant)]);
    await admin.query('INSERT INTO ' + control + '.tenant_lifecycle_restore_authority(tenant_id,role_oid,active) VALUES($1,$2::regrole::oid,true)', [tenant, role]);
    const url = new URL(uri); url.username = role; url.password = password;
    pool = new Pool({ connectionString: url.toString(), max: 1 });
  });
  after(async function () {
    if (mode) scope.setTenancyMode(mode);
    if (pool) await pool.end();
    if (admin) {
      await admin.query('DROP SCHEMA IF EXISTS ' + control + ' CASCADE');
      for (const name of [role, owner]) { await admin.query('DROP OWNED BY ' + name).catch(() => {}); await admin.query('DROP ROLE IF EXISTS ' + name); }
      await admin.end();
    }
  });

  it('LMGN_ADVANCE: the generation advance as the controller composes it moves the window to the next generation', async function () {
    const generation = require('../lib/legacy-move/generation').create({ namespace: control, pool, drainTimeoutMs: 8000, nativeSelection: selection });
    assert.deepEqual(await windowRow(), { phase: 'active', generation: '1' });
    assert.deepEqual(await generation.advance(tenant, { artifactDigest: digest }), { generation: '2', state: 'activated' });
    assert.deepEqual(await windowRow(), { phase: 'active', generation: '2' });
  });

  it('LMGN_NO_SELECTION control: without the native selection the window is refused on the native catalogue', async function () {
    const generation = require('../lib/legacy-move/generation').create({ namespace: control, pool, drainTimeoutMs: 8000 });
    await assert.rejects(generation.advance(tenant, { artifactDigest: digest }), { code: 'LIFECYCLE_WINDOW_SCHEMA_UNSAFE' });
    assert.deepEqual(await windowRow(), { phase: 'active', generation: '2' }, 'a refused window does not move the generation');
  });

  it('LMGN_PRIVILEGES: the migration role holds the recommission readiness grants and no recommission write on tenant_activity (C6(3))', async function () {
    const has = async (table, column, privilege) => (await admin.query('SELECT has_column_privilege($1,$2,$3,$4) AS ok', [role, control + '.' + table, column, privilege])).rows[0].ok;
    for (const column of ['deletion_request_id', 'paused_before_deletion']) assert.equal(await has('tenant_activity', column, 'UPDATE'), false, column);
    assert.equal(await has('tenant_lifecycle_recommission', 'activated', 'UPDATE'), true);
    assert.equal(await has('tenant_lifecycle_recommission', 'request_id', 'INSERT'), true);
    assert.equal(await has('tenant_lifecycle_key_retention', 'artifact_digest', 'SELECT'), true);
  });
});
