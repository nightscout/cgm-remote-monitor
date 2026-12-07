'use strict';
// covers: lib/legacy-move/generation.js, lib/tenant-lifecycle/maintenance-window.js

// The load step's generation advance with the migration role's grants of the baseline
// (migrations/postgres/0008_grants.sql, nightscout_migration). Lab L-COH (2026-11-30) found every
// controller load refused at the generation row, LIFECYCLE_WINDOW_SCHEMA_UNSAFE, so a loaded tenant's served
// window stayed empty until its next write. Ruling C6(3): the migration role carries the recommission
// readiness grants and still no UPDATE on the recommission columns of tenant_activity.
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

  it('LMGN_PRIVILEGES: the migration role holds the recommission readiness grants and no recommission write on tenant_activity (C6(3))', async function () {
    const role = db.roleOf(login);
    const has = async (table, column, privilege) => (await admin.query('SELECT has_column_privilege($1,$2,$3,$4) AS ok', [role, 'nightscout.' + table, column, privilege])).rows[0].ok;
    for (const column of ['deletion_request_id', 'paused_before_deletion']) assert.equal(await has('tenant_activity', column, 'UPDATE'), false, column);
    assert.equal(await has('tenant_lifecycle_recommission', 'activated', 'UPDATE'), true);
    assert.equal(await has('tenant_lifecycle_recommission', 'request_id', 'INSERT'), true);
    assert.equal(await has('tenant_lifecycle_key_retention', 'artifact_digest', 'SELECT'), true);
  });
});
