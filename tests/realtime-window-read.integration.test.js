'use strict';

// Realtime's window read on PostgreSQL (lib/server/realtime/window-read.js):
// the S1 lab's api writes and evaluator, and realtime reading the window
// through a TEST-ONLY identity in this disposable database. The identity holds
// the grant list of the RT4 handoff ("Window role needs") for the lab's
// layouts: read-only, tenant-bound by the tables' own policies, no device-status
// sealed tier, no food or activity. Shared grant code is not changed; S4a's role
// replaces this identity at RT4 step 2.
// Synthetic data only (NS_S1_LEVEL_TEST=1 with a disposable NS_TEST_POSTGRES_ADMIN_URI).
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const createLab = require('./fixtures/s1-level-lab');
const { optInSuite } = require('./support/opt-in');
const { oid } = require('./support/object-id');
const windowRead = require('../lib/server/realtime/window-read');
const connect = require('../lib/storage/postgres-connection');
const durableReplay = require('../lib/storage/postgres-durable-replay');
const scope = require('../lib/storage/tenant-scope');

const FRAME = windowRead.FRAME_DOMAINS;
const view = frame => { const copy = { ...frame }; delete copy.lastUpdated; delete copy.devicestatus; return copy; };

optInSuite(process.env.NS_S1_LEVEL_TEST === '1' && !!process.env.NS_TEST_POSTGRES_ADMIN_URI, 'NS_S1_LEVEL_TEST=1 with disposable NS_TEST_POSTGRES_ADMIN_URI')('realtime window read on PostgreSQL (RT4 step 1)', function () {
  this.timeout(120000);
  let lab, role, connection, previous;
  before(async function () {
    previous = scope.getTenancyMode(); scope.setTenancyMode('multi');
    lab = createLab({ tenants: 2 }); await lab.open();
    const base = lab.base, admin = lab.admin, password = crypto.randomBytes(24).toString('hex');
    role = base.name + '_rt4window';
    await admin.query(`CREATE ROLE "${role}" LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${password}'`);
    const grants = require('./fixtures/tenant-insertion-grants');
    for (const logical of FRAME) {
      await admin.query(`GRANT USAGE ON SCHEMA "${base.namespaces[logical]}" TO "${role}"`);
      if (base.lean(logical)) await grants.grant(admin, { namespace: base.namespaces[logical], domain: logical, role, mode: 'reader',
        catalogue: base.catalogues[logical], storageKeysNamespace: base.storageKeys });
      else await admin.query(`GRANT SELECT ON "${base.namespaces[logical]}"."${logical}" TO "${role}"`);
    }
    // Hot tier only: whatever a reader set grants on sealed days is taken back.
    const days = (await admin.query("SELECT to_regclass($1) AS t", ['"' + base.namespaces.devicestatus + '".devicestatus_days'])).rows[0].t;
    if (days) await admin.query(`REVOKE ALL ON ${days} FROM "${role}"`);
    await admin.query(`GRANT USAGE ON SCHEMA "${base.namespaces.clock}" TO "${role}"`);
    await admin.query(`GRANT SELECT ON "${base.namespaces.clock}".tenant_write_clock TO "${role}"`);
    const [work, control] = [lab.workTable, lab.lifecycleTable].map(t => t.split('.')[0]);
    for (const ns of [work, control]) await admin.query(`GRANT USAGE ON SCHEMA ${ns} TO "${role}"`);
    await admin.query(`GRANT SELECT ON ${lab.lifecycleTable} TO "${role}"`);
    await admin.query(`GRANT SELECT ON ${lab.workTable} TO "${role}"`);
    await admin.query(`CREATE POLICY rt4_window_completed ON ${lab.workTable} FOR SELECT TO "${role}" USING (consumer='${lab.COMPLETED}')`);
    const url = new URL(process.env.NS_TEST_POSTGRES_ADMIN_URI); url.username = role; url.password = password;
    connection = await connect({ connectionString: url.toString(), max: 3, statement_timeout: 10000, application_name: 'rt4-window-test' });
  });
  after(async function () {
    await connection?.end().catch(() => {});
    if (lab) { await lab.admin.query(`DROP POLICY IF EXISTS rt4_window_completed ON ${lab.workTable}`).catch(() => {});
      await lab.admin.query(`DROP OWNED BY "${role}"`).catch(() => {}); await lab.admin.query(`DROP ROLE IF EXISTS "${role}"`).catch(() => {}); await lab.close(); }
    scope.setTenancyMode(previous);
  });

  function realtimeFor (tenant) {
    const base = lab.base;
    const replay = durableReplay({ connection, checkpointTable: base.replayNamespace + '.tenant_consumer_checkpoint',
      clockTable: base.namespaces.clock + '.tenant_write_clock', domains: Object.fromEntries(FRAME.map(logical => [logical, base.tables[logical]])),
      leanDomains: FRAME.filter(logical => base.lean(logical)), storageKeysNamespace: base.storageKeys,
      consumer: 'realtime-window', projectionVersion: 'clinical-current-rows-v1', pageSize: 100, maxRows: 10000,
      level: { lifecycleTable: lab.lifecycleTable.replace(/"/g, '') } });
    return windowRead.projection({ replay, current: { tenant, identity: lab.IDENTITY, env: base.env },
      completed: { table: lab.workTable, consumer: lab.COMPLETED }, maxRows: 10000, maxBytes: 8388608, language: base.language });
  }
  // The sweep enqueues; wait (bounded) until the evaluator has completed everything observed.
  async function settled (tenant, evaluator) {
    await evaluator.sweep();
    for (let i = 0; i < 300; i++) {
      const row = (await lab.admin.query(`SELECT work_pending_at FROM ${lab.workTable} WHERE tenant_id=$1 AND consumer=$2`, [tenant, lab.COMPLETED])).rows[0];
      if (row.work_pending_at === null) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error('evaluator did not complete in 30 s');
  }
  const storedFrame = async tenant => (await lab.admin.query(`SELECT projection->0->'output'->'frame' AS frame FROM ${lab.workTable} WHERE tenant_id=$1 AND consumer=$2`,
    [tenant, lab.COMPLETED])).rows[0].frame;

  it('builds the frame the evaluator stored, from the test identity, only once the completion covers the snapshot', async function () {
    const [A, B] = lab.tenants, now = Date.now();
    const evaluator = await lab.startEvaluator({ hints: false, startupSweep: false });
    try {
      await lab.writeDocs(A, 'entries', [lab.sgv(oid('rt4-a1'), 120, now - 600000), lab.sgv(oid('rt4-a2'), 140, now - 300000)]);
      await lab.writeDocs(A, 'treatments', [{ _id: oid('rt4-t1'), eventType: 'Meal Bolus', insulin: 2, carbs: 20, created_at: new Date(now - 900000).toISOString() }]);
      await lab.writeDocs(B, 'entries', [lab.sgv(oid('rt4-b1'), 99, now - 60000)]);
      const realtime = realtimeFor(A);
      await assert.rejects(realtime.acquire({ at: now }), /REALTIME_WINDOW_COMPLETION_PENDING/, 'a write the evaluator has not completed withholds the frame');
      await settled(A, evaluator);
      const read = await realtime.acquire({ at: now });
      const stored = await storedFrame(A);
      assert.deepEqual(view(read.frame), view(stored), 'the realtime frame equals the evaluator frame for the same completion');
      assert.deepEqual(read.frame.sgvs.map(row => row.mgdl), [120, 140], 'tenant B\'s reading is not visible');
      // A later write the evaluator has not yet completed withholds again.
      await lab.writeDocs(A, 'entries', [lab.sgv(oid('rt4-a3'), 160, now - 1000)]);
      await assert.rejects(realtime.acquire({ at: now }), /REALTIME_WINDOW_COMPLETION_PENDING/);
      await settled(A, evaluator);
      assert.deepEqual((await realtime.acquire({ at: now })).frame.sgvs.map(row => row.mgdl), [120, 140, 160]);
    } finally { await evaluator.close(); }
  });

  it('the test identity reads nothing without a tenant binding', async function () {
    const unbound = await connection.readOnly(`SELECT count(*)::int AS n FROM "${lab.base.namespaces.entries}"."entries"`).then(r => r.rows[0].n, e => e.code);
    assert.ok(unbound === 0 || unbound === '42501', 'unbound read sees nothing: ' + unbound);
  });
});
