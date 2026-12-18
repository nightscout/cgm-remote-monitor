'use strict';
// covers: lib/legacy-move/generation.js

// LM-K2 gate (roadmap 4.10, loader rulings): the load step makes the loaded
// rows the tenant's generation through the restore maintenance window, on
// native PostgreSQL with the migration group role's window grants.
// After a load the window is active at the next generation, with an activated
// restore audit row; the tenant's business activity row is untouched.
// Red control: without the advance, a reader of the window stays on the old
// generation.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Pool } = require('pg');
const { optInSuite } = require('./support/opt-in');
const baseline = require('./support/postgres-baseline');
const lab = require('./fixtures/legacy-move-lab');
const record = require('../lib/legacy-move/record');
const uri = process.env.NS_TEST_POSTGRES_ADMIN_URI;

optInSuite(!!uri, 'NS_TEST_POSTGRES_ADMIN_URI')('legacy move load: generation advance through the restore window (native PostgreSQL)', function () {
  this.timeout(60000);
  const tenant = randomUUID();
  const scope = require('../lib/storage/tenant-scope');
  let db, admin, pool, generation, p, mode;
  const windowRow = async () => (await admin.query('SELECT phase, generation::text AS generation FROM nightscout.tenant_lifecycle_windows WHERE tenant_id=$1', [tenant])).rows[0];

  before(async function () {
    mode = scope.getTenancyMode(); scope.setTenancyMode('multi');
    db = await baseline.open();
    admin = db.admin;
    // The migration login (nightscout_migration) holds the window grants; the tenant's window starts active at generation 1.
    await admin.query("INSERT INTO nightscout.tenant_lifecycle_windows(tenant_id,lock_key,phase,generation) VALUES($1,$2,'active',1)", [tenant, require('../lib/tenant-registry/rules').lockKey(tenant)]);
    pool = new Pool({ connectionString: await db.login('migration'), max: 1 });
    generation = require('../lib/legacy-move/generation').create({ pool, drainTimeoutMs: 8000 });
    p = { clock: lab.clock(), mt: lab.multitenant(), legacy: lab.legacy(), credentials: lab.credentials(), tools: lab.toolCommands() };
  });
  after(async function () {
    if (mode) scope.setTenancyMode(mode);
    if (p) p.tools.close();
    if (pool) await pool.end();
    if (db) await db.close();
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
    const audit = (await admin.query('SELECT state, generation::text AS generation FROM nightscout.tenant_lifecycle_restore_audit WHERE tenant_id=$1 ORDER BY generation', [tenant])).rows;
    assert.deepEqual(audit, [{ state: 'activated', generation: '2' }]);
    assert.equal((await controller.apply('load', tenant, { window: '2026-11-01T00:00:00Z/2026-11-02T00:00:00Z' })).ok, true);
    assert.deepEqual(await windowRow(), { phase: 'active', generation: '3' });
    // The business activity state is not the window, and migration never writes it.
    assert.equal((await p.mt.activity.read(tenant)).state, 'active');
    assert.equal((await admin.query('SELECT count(*)::int AS n FROM nightscout.tenant_activity WHERE tenant_id=$1', [tenant])).rows[0].n, 0, 'no business activity row written');
  });
});
