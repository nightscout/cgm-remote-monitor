'use strict';
// covers: lib/legacy-move/generation.js, lib/tenant-lifecycle/maintenance-window.js

// The load step's generation advance with the migration role's grants of the baseline
// (migrations/postgres/0008_grants.sql, nightscout_migration). Lab L-COH (2026-11-30) found every
// controller load refused at the generation row, LIFECYCLE_WINDOW_SCHEMA_UNSAFE, so a loaded tenant's served
// window stayed empty until its next write. Ruling C6(3): the migration role holds the window grants
// and no UPDATE on the deletion columns of tenant_activity.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Pool } = require('pg');
const { optInSuite } = require('./support/opt-in');
const baseline = require('./support/postgres-baseline');
const uri = process.env.NS_TEST_POSTGRES_ADMIN_URI;

optInSuite(!!uri, 'NS_TEST_POSTGRES_ADMIN_URI')('legacy move load: generation advance with the migration role grants', function () {
  this.timeout(60000);
  const tenant = randomUUID();
  const scope = require('../lib/storage/tenant-scope');
  const digest = 'a'.repeat(64);
  let db, admin, pool, login, mode;
  const windowRow = async () => (await admin.query('SELECT phase, generation::text AS generation FROM nightscout.tenant_lifecycle_windows WHERE tenant_id=$1', [tenant])).rows[0];

  before(async function () {
    mode = scope.getTenancyMode(); scope.setTenancyMode('multi');
    db = await baseline.open();
    admin = db.admin;
    login = await db.login('migration');
    await admin.query("INSERT INTO nightscout.tenant_lifecycle_windows(tenant_id,lock_key,phase,generation) VALUES($1,$2,'active',1)", [tenant, require('../lib/tenant-registry/rules').lockKey(tenant)]);
    pool = new Pool({ connectionString: login, max: 1 });
  });
  after(async function () {
    if (mode) scope.setTenancyMode(mode);
    if (pool) await pool.end();
    if (db) await db.close();
  });

  it('LMGN_ADVANCE: the generation advance as the controller composes it moves the window to the next generation', async function () {
    const generation = require('../lib/legacy-move/generation').create({ pool, drainTimeoutMs: 8000 });
    assert.deepEqual(await windowRow(), { phase: 'active', generation: '1' });
    assert.deepEqual(await generation.advance(tenant, { artifactDigest: digest }), { generation: '2', state: 'activated' });
    assert.deepEqual(await windowRow(), { phase: 'active', generation: '2' });
  });

  it('LMGN_PRIVILEGES: the migration role holds no write on the deletion columns of tenant_activity (C6(3))', async function () {
    const role = db.roleOf(login);
    const has = async (table, column, privilege) => (await admin.query('SELECT has_column_privilege($1,$2,$3,$4) AS ok', [role, 'nightscout.' + table, column, privilege])).rows[0].ok;
    for (const column of ['deletion_request_id', 'paused_before_deletion']) assert.equal(await has('tenant_activity', column, 'UPDATE'), false, column);
  });

  // Enroll takes no activity state (maintainer 2026-12-18; 0010_migration_activity_read_only.sql):
  // status reads the tenant's activity, nothing in migration writes it or its audit.
  it('LMGN_ACTIVITY_READ_ONLY: the migration role reads tenant_activity and writes neither it nor its audit', async function () {
    const role = db.roleOf(login);
    const table = async (name, privilege) => (await admin.query('SELECT has_table_privilege($1,$2,$3) AS ok', [role, 'nightscout.' + name, privilege])).rows[0].ok;
    const column = async (name, col, privilege) => (await admin.query('SELECT has_column_privilege($1,$2,$3,$4) AS ok', [role, 'nightscout.' + name, col, privilege])).rows[0].ok;
    assert.equal(await table('tenant_activity', 'SELECT'), true);
    for (const privilege of ['INSERT', 'UPDATE', 'DELETE']) assert.equal(await table('tenant_activity', privilege), false, privilege);
    for (const col of ['version', 'paused', 'suspended']) assert.equal(await column('tenant_activity', col, 'UPDATE'), false, col);
    for (const privilege of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) assert.equal(await table('tenant_activity_audit', privilege), false, 'audit ' + privilege);
    // The reader store the controller composes reads as this login.
    await admin.query('INSERT INTO nightscout.tenant_activity(tenant_id,version,paused,suspended) VALUES($1,1,false,false) ON CONFLICT DO NOTHING', [tenant]);
    const reader = await require('../lib/tenant-activity/postgres').create({ connectionString: login, capability: 'reader' });
    try { assert.equal((await reader.read(tenant)).state, 'active'); } finally { await reader.close(); }
  });
});
