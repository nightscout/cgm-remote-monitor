'use strict';
// covers: lib/tenant-lifecycle/maintenance-window.js, lib/tenant-lifecycle/restore-authority.js, lib/tenant-lifecycle/operation-window-readiness.js

// C6(5) restore authority (ruled 2026-12-01, D7 item 1): per deployment and per
// operator role. A role holding the C6(3) operator grants is admitted to a
// tenant's window unless the tenant has an inactive authority row for that role
// (a revocation). No per-tenant or per-cohort granting step. Serving identities
// hold no operator grant and stay refused. The native lifecycle catalogue is
// installed up to the previous head first and then brought forward, as an
// existing deployment is.
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { Client, Pool } = require('pg');
const { optInSuite } = require('./support/opt-in');
const { run } = require('../lib/migrations/postgres');
const maintenance = require('../lib/tenant-lifecycle/maintenance-window');
const nativeSelection = require('../lib/tenant-lifecycle/native-selection');
const { lockKey } = require('../lib/tenant-registry/rules');
const uri = process.env.NS_TEST_POSTGRES_ADMIN_URI;

optInSuite(!!uri && /test/i.test(new URL(uri || 'postgres://x/none').pathname), 'disposable NS_TEST_POSTGRES_ADMIN_URI (database name containing test)')('restore authority: per deployment and operator role, an inactive row revokes (C6(5))', function () {
  this.timeout(60000);
  const prefix = 'rauth_' + randomBytes(5).toString('hex');
  const control = prefix + '_control', owner = prefix + '_owner', operator = prefix + '_operator', serving = prefix + '_serving';
  const selection = nativeSelection.create({ namespace: prefix + '_checkpoint', lifecycleNamespace: control, consumer: 'evaluator-rauth' });
  const none = randomUUID(), revoked = randomUUID(), active = randomUUID();
  const scope = require('../lib/storage/tenant-scope');
  const digest = 'b'.repeat(64);
  const pools = [];
  let admin, mode;
  const windowRow = async tenant => (await admin.query('SELECT phase, generation::text AS generation FROM ' + control + '.tenant_lifecycle_windows WHERE tenant_id=$1', [tenant])).rows[0];
  const login = async role => {
    const password = randomBytes(20).toString('hex');
    await admin.query('CREATE ROLE ' + role + " LOGIN PASSWORD '" + password + "'");
    const url = new URL(uri); url.username = role; url.password = password;
    const pool = new Pool({ connectionString: url.toString(), max: 1 }); pools.push(pool); return pool;
  };
  const advance = (pool, tenant) => {
    const window = maintenance.create({ namespace: control, pool, locks: [{ tenant, key: lockKey(tenant) }], drainTimeoutMs: 8000, nativeSelection: selection });
    return window.withRestore(tenant, { artifactDigest: digest }, async () => ({})).finally(() => window.close());
  };
  // A direct write to the tenant's window row under its tenant binding; the
  // policy, not the controller, decides.
  const directUpdate = async (pool, tenant) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.current_tenant_id',$1,true)", [tenant]);
      const result = await client.query('UPDATE ' + control + '.tenant_lifecycle_windows SET generation=generation WHERE tenant_id=$1', [tenant]);
      return result.rowCount;
    } finally { await client.query('ROLLBACK').catch(() => {}); client.release(); }
  };
  let operatorPool, servingPool;

  before(async function () {
    mode = scope.getTenancyMode(); scope.setTenancyMode('multi');
    admin = new Client({ connectionString: uri }); await admin.connect();
    const catalogue = nativeSelection.catalogue(selection);
    const previous = { version: 1, migrations: catalogue.migrations.filter(m => m.name < '0013') };
    await run('up', { namespace: control, catalogue: previous, connectionString: uri, direct: true });
    await run('up', { namespace: control, catalogue, connectionString: uri, direct: true });
    await admin.query('CREATE ROLE ' + owner + ' NOLOGIN');
    await admin.query('ALTER SCHEMA ' + control + ' OWNER TO ' + owner);
    for (const { tablename } of (await admin.query('SELECT tablename FROM pg_tables WHERE schemaname=$1', [control])).rows) await admin.query('ALTER TABLE ' + control + '.' + tablename + ' OWNER TO ' + owner);
    await admin.query('ALTER FUNCTION ' + control + '.tenant_lifecycle_backend_birth() OWNER TO ' + owner);
    operatorPool = await login(operator);
    // The operator grants as the compose binding builds them for its migration role (C6(3)).
    for (const sql of require('../lib/tenant-activity/postgres').grants({ namespace: control, operator })) await admin.query(sql);
    for (const sql of maintenance.operatorGrants({ namespace: control, role: operator, nativeSelection: selection, recommission: false })) await admin.query(sql);
    // A serving identity: it reads the control schema and holds no operator grant.
    servingPool = await login(serving);
    await admin.query('GRANT USAGE ON SCHEMA ' + control + ' TO ' + serving);
    await admin.query('GRANT SELECT ON ' + control + '.schema_migrations, ' + control + '.tenant_lifecycle_windows TO ' + serving);
    for (const tenant of [none, revoked, active]) {
      await admin.query('INSERT INTO ' + control + ".tenant_lifecycle_windows(tenant_id,lock_key,phase,generation) VALUES($1,$2,'active',1)", [tenant, lockKey(tenant)]);
    }
    await admin.query('INSERT INTO ' + control + '.tenant_lifecycle_restore_authority(tenant_id,role_oid,active) VALUES($1,$2::regrole::oid,false)', [revoked, operator]);
    await admin.query('INSERT INTO ' + control + '.tenant_lifecycle_restore_authority(tenant_id,role_oid,active) VALUES($1,$2::regrole::oid,true)', [active, operator]);
  });
  after(async function () {
    if (mode) scope.setTenancyMode(mode);
    for (const pool of pools) await pool.end();
    if (admin) {
      await admin.query('DROP SCHEMA IF EXISTS ' + control + ' CASCADE');
      for (const name of [operator, serving, owner]) { await admin.query('DROP OWNED BY ' + name).catch(() => {}); await admin.query('DROP ROLE IF EXISTS ' + name); }
      await admin.end();
    }
  });

  it('RAUTH_NO_ROW: an operator role with no authority row for the tenant is admitted, with no granting step', async function () {
    const done = await advance(operatorPool, none);
    assert.equal(done.state, 'activated');
    assert.deepEqual(await windowRow(none), { phase: 'active', generation: '2' });
    const audit = (await admin.query('SELECT state, role_oid = $2::regrole::oid AS by_operator FROM ' + control + '.tenant_lifecycle_restore_audit WHERE tenant_id=$1', [none, operator])).rows;
    assert.deepEqual(audit, [{ state: 'activated', by_operator: true }], 'the audit still records the operator role that ran the window');
  });

  it('RAUTH_REVOKED: an inactive row is a revocation; the controller refuses and the policy refuses a direct write', async function () {
    await assert.rejects(advance(operatorPool, revoked), { code: 'LIFECYCLE_RESTORE_AUTHORITY_REFUSED' });
    assert.deepEqual(await windowRow(revoked), { phase: 'active', generation: '1' });
    assert.equal(await directUpdate(operatorPool, revoked), 0, 'the window policy hides a revoked tenant from the operator');
    assert.equal(await directUpdate(operatorPool, none), 1, 'control: the same direct write reaches an unrevoked tenant');
  });

  it('RAUTH_ACTIVE: an active row is harmless; the window is admitted', async function () {
    assert.equal((await advance(operatorPool, active)).state, 'activated');
    assert.deepEqual(await windowRow(active), { phase: 'active', generation: '2' });
  });

  it('RAUTH_SERVING: a serving identity is still refused, by readiness and by its privileges', async function () {
    await assert.rejects(advance(servingPool, none), { code: 'LIFECYCLE_WINDOW_SCHEMA_UNSAFE' });
    await assert.rejects(directUpdate(servingPool, none), { code: '42501' });
    assert.deepEqual(await windowRow(none), { phase: 'active', generation: '2' });
  });
});
