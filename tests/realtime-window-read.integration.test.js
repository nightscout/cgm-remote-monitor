'use strict';

// Realtime's window read on PostgreSQL (lib/server/realtime/window-read.js):
// the S1 lab's api writes and evaluator, and realtime reading the window as a
// realtime login that inherits S4a's window role (lib/storage/realtime-window-role.js,
// C6(3) amended 2026-11-29): read-only, tenant-bound by the tables' own policies,
// device status from the sealed layout's hot rows, no food or activity.
// Synthetic data only (NS_S1_LEVEL_TEST=1 with a disposable NS_TEST_POSTGRES_ADMIN_URI).
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const createLab = require('./fixtures/s1-level-lab');
const { optInSuite } = require('./support/opt-in');
const { oid } = require('./support/object-id');
const windowRead = require('../lib/server/realtime/window-read');
const windowRole = require('../lib/storage/realtime-window-role');
const { insertionGrants } = require('../lib/server/ordinary-deployment-grants');
const connect = require('../lib/storage/postgres-connection');
const durableReplay = require('../lib/storage/postgres-durable-replay');
const scope = require('../lib/storage/tenant-scope');

const FRAME = windowRead.FRAME_DOMAINS;

optInSuite(process.env.NS_S1_LEVEL_TEST === '1' && !!process.env.NS_TEST_POSTGRES_ADMIN_URI, 'NS_S1_LEVEL_TEST=1 with disposable NS_TEST_POSTGRES_ADMIN_URI')('realtime window read on PostgreSQL (RT4)', function () {
  this.timeout(120000);
  let lab, login, role, connection, previous;
  before(async function () {
    previous = scope.getTenancyMode(); scope.setTenancyMode('multi');
    lab = createLab({ tenants: 2 });
    // Device status in the layout serving selects (sealed: hot rows and days).
    lab.base.catalogues.devicestatus = require('../lib/server/tenant-socket-order-port').catalogues.devicestatus;
    await lab.open();
    const base = lab.base, admin = lab.admin, password = crypto.randomBytes(24).toString('hex');
    // The lab's evaluator reads the sealed hot rows behind the device-status view.
    for (const sql of insertionGrants({ namespace: base.namespaces.devicestatus, domain: 'devicestatus', role: base.readerRole, mode: 'reader',
      catalogue: base.catalogues.devicestatus, storageKeysNamespace: base.storageKeys })) await admin.query(sql);
    login = base.name + '_realtime'; role = base.name + '_realtime_window';
    await admin.query(`CREATE ROLE "${role}" NOLOGIN NOSUPERUSER NOBYPASSRLS`);
    await admin.query(`CREATE ROLE "${login}" LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${password}'`);
    for (const sql of windowRole.grants({ namespaces: base.namespaces, storageKeysNamespace: base.storageKeys, role, member: login })) await admin.query(sql);
    // Realtime's own grants, unchanged: the write clock, the lifecycle generation
    // and the evaluator's completed-work row.
    await admin.query(`GRANT USAGE ON SCHEMA "${base.namespaces.clock}" TO "${login}"`);
    await admin.query(`GRANT SELECT ON "${base.namespaces.clock}".tenant_write_clock TO "${login}"`);
    const [work, control] = [lab.workTable, lab.lifecycleTable].map(t => t.split('.')[0]);
    for (const ns of [work, control]) await admin.query(`GRANT USAGE ON SCHEMA ${ns} TO "${login}"`);
    await admin.query(`GRANT SELECT ON ${lab.lifecycleTable}, ${lab.workTable} TO "${login}"`);
    await admin.query(`CREATE POLICY rt4_window_completed ON ${lab.workTable} FOR SELECT TO "${login}" USING (consumer='${lab.COMPLETED}')`);
    const url = new URL(process.env.NS_TEST_POSTGRES_ADMIN_URI); url.username = login; url.password = password;
    connection = await connect({ connectionString: url.toString(), max: 3, statement_timeout: 10000, application_name: 'rt4-window-test' });
  });
  after(async function () {
    await connection?.end().catch(() => {});
    if (lab) { await lab.admin.query(`DROP POLICY IF EXISTS rt4_window_completed ON ${lab.workTable}`).catch(() => {});
      for (const name of [login, role]) { await lab.admin.query(`DROP OWNED BY "${name}"`).catch(() => {}); await lab.admin.query(`DROP ROLE IF EXISTS "${name}"`).catch(() => {}); }
      await lab.close(); }
    scope.setTenancyMode(previous);
  });

  const handle = conn => durableReplay({ connection: conn, checkpointTable: lab.base.replayNamespace + '.tenant_consumer_checkpoint',
    clockTable: lab.base.namespaces.clock + '.tenant_write_clock', domains: Object.fromEntries(FRAME.map(logical => [logical, lab.base.tables[logical]])),
    leanDomains: FRAME.filter(logical => lab.base.lean(logical)), storageKeysNamespace: lab.base.storageKeys,
    consumer: 'realtime-window', projectionVersion: 'clinical-current-rows-v1', pageSize: 100, maxRows: 10000,
    level: { lifecycleTable: lab.lifecycleTable.replace(/"/g, '') } });
  const realtimeFor = tenant => windowRead.projection({ replay: handle(connection), current: { tenant, identity: lab.IDENTITY, env: lab.base.env },
    maxRows: 10000, maxBytes: 8388608, language: lab.base.language });
  // Reference: the evaluator's own component (includeFrame) over the evaluator
  // reader's level window, at the same instant and the same committed rows.
  async function reference (tenant, at) {
    const component = require('../lib/data/tenant-projection-evaluator')({ tenant, replay: handle(lab.base.reader), connection: lab.base.reader,
      env: lab.base.env, language: lab.base.language, maxRows: 10000, maxBytes: 8388608, includeFrame: true });
    try { return (await scope.withTenant(tenant, () => component.evaluate({ at }))).frame; } finally { component.close(); }
  }

  it('builds the frame from the window role as soon as the write is committed, equal to the evaluator component\'s frame', async function () {
    const [A, B] = lab.tenants, now = Date.now();
    await lab.writeDocs(A, 'entries', [lab.sgv(oid('rt4-a1'), 120, now - 600000), lab.sgv(oid('rt4-a2'), 140, now - 300000)]);
    // One hot device status for A (seeded directly after A's first write created its storage key).
    const ds = lab.base.namespaces.devicestatus, at = new Date(now - 120000).toISOString();
    await lab.admin.query(`INSERT INTO "${ds}".devicestatus_rows (tenant, doc, day) VALUES ((SELECT tenant_key FROM "${lab.base.storageKeys}".storage_tenant_keys WHERE tenant_id=$1), $2, $3::date)`,
      [A, { _id: oid('rt4-ds1'), device: 'synthetic-loop', created_at: at, uploader: { battery: 50 } }, at.slice(0, 10)]);
    await lab.writeDocs(A, 'treatments', [{ _id: oid('rt4-t1'), eventType: 'Meal Bolus', insulin: 2, carbs: 20, created_at: new Date(now - 900000).toISOString() }]);
    await lab.writeDocs(B, 'entries', [lab.sgv(oid('rt4-b1'), 99, now - 60000)]);
    const realtime = realtimeFor(A);
    // No evaluator runs: the frame does not wait for one (C2(6)).
    const read = await realtime.acquire({ at: now });
    assert.deepEqual(read.frame.sgvs.map(row => row.mgdl), [120, 140], 'tenant B\'s reading is not visible');
    assert.deepEqual(read.frame.treatments.map(row => [row.eventType, row.insulin, row.carbs]), [['Meal Bolus', 2, 20]], 'lean treatments decode in Node');
    assert.deepEqual(read.frame.devicestatus.map(row => row.device), ['synthetic-loop'], 'device status from the sealed layout\'s hot rows');
    assert.deepEqual(read.frame, await reference(A, now), 'the realtime frame equals the evaluator component\'s frame for the same rows');
    await lab.writeDocs(A, 'entries', [lab.sgv(oid('rt4-a3'), 160, now - 1000)]);
    const next = await realtime.acquire({ at: now });
    assert.deepEqual(next.frame.sgvs.map(row => row.mgdl), [120, 140, 160]);
    assert.ok(BigInt(next.checkpoint) > BigInt(read.checkpoint), 'the frame order follows the write clock');
  });

  it('the realtime login reads nothing without a tenant binding, and no sealed day', async function () {
    const unbound = await connection.readOnly(`SELECT count(*)::int AS n FROM "${lab.base.namespaces.entries}"."entries"`).then(r => r.rows[0].n, e => e.code);
    assert.ok(unbound === 0 || unbound === '42501', 'unbound read sees nothing: ' + unbound);
    const days = await connection.readOnly(`SELECT count(*)::int AS n FROM "${lab.base.namespaces.devicestatus}".devicestatus_days`).then(r => r.rows[0].n, e => e.code);
    assert.equal(days, '42501', 'the sealed tier is not granted');
  });
});
