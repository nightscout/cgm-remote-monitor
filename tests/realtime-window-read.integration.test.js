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

  // Effect test (kept gate, C7(3); A3, catalogue P1): Trio-sized device-status
  // documents stay in the heap (doc SET STORAGE MAIN), so the full window read's
  // device-status branch reads about one heap page per row plus its index,
  // not 3–4 extra TOAST pages per row. Shape: 320 Trio-shaped docs for one
  // tenant written time-major among 3 other tenants (DIAG's arm).
  it('the device-status branch of the full window read stays within rows × 1.1 + 30 pages on Trio-sized docs (A3)', async function () {
    await lab.reset();
    const [A] = lab.tenants, base = lab.base, admin = lab.admin, now = Date.now();
    const ds = base.namespaces.devicestatus, keys = `"${base.storageKeys}".storage_tenant_keys`;
    await lab.writeDocs(A, 'entries', [lab.sgv(oid('rt4-p1-e'), 110, now - 60000)]);
    const key = (await admin.query(`SELECT tenant_key FROM ${keys} WHERE tenant_id=$1`, [A])).rows[0].tenant_key;
    const others = (await admin.query(`INSERT INTO ${keys}(tenant_id) SELECT gen_random_uuid() FROM generate_series(1,3) RETURNING tenant_key`)).rows.map(r => r.tenant_key);
    let seed = 7;
    const noise = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const curve = lo => Array.from({ length: 124 }, () => Math.round((lo + noise() * 200) * 10) / 10);
    const trio = (name, at) => ({ _id: oid(name).toHexString(), device: 'Trio', created_at: new Date(at).toISOString(), isValid: true,
      openaps: { suggested: { predBGs: { IOB: curve(100), ZT: curve(90), COB: curve(110), UAM: curve(95) },
        reason: 'COB: 12, Dev: -4, BGI: -1.2, ISF: 45, CR: 10, Target: 100, minPredBG 92 '.repeat(8) + name } } });
    const ROWS = 320;
    for (let i = 0; i < ROWS; i++) {
      const at = now - 120000 - i * 240000;
      for (const tenant of [key, ...others]) {
        const doc = trio('rt4-p1-' + tenant + '-' + i, at);
        await admin.query(`INSERT INTO "${ds}".devicestatus_rows (tenant, doc, day) VALUES ($1, $2, $3::date)`, [tenant, doc, doc.created_at.slice(0, 10)]);
      }
    }
    await admin.query(`VACUUM ANALYZE "${ds}".devicestatus_rows_default`);
    const storage = (await admin.query(`SELECT attstorage FROM pg_attribute WHERE attrelid=$1::regclass AND attname='doc'`, [`"${ds}".devicestatus_rows_default`])).rows[0].attstorage;
    // The full window read's statement, as realtime sends it (non-resident handle).
    const captured = [];
    const capturing = new Proxy(connection, { get (target, k) {
      if (k === 'query') return (...args) => { captured.push({ text: typeof args[0] === 'string' ? args[0] : args[0].text, values: args[1] }); return target.query(...args); };
      const value = target[k]; return typeof value === 'function' ? value.bind(target) : value;
    } });
    const realtime = windowRead.projection({ replay: handle(capturing), current: { tenant: A, identity: lab.IDENTITY, env: base.env },
      maxRows: 10000, maxBytes: 8388608, language: base.language });
    const read = await realtime.acquire({ at: now });
    const statement = captured.find(s => /level-window-read/.test(s.text));
    assert.ok(statement, 'the full window read was captured');
    // EXPLAIN as the realtime login under A's binding, generic plan, second execution (warm).
    await admin.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    let plan;
    try {
      await admin.query(`SET LOCAL ROLE "${login}"`);
      await admin.query("SELECT set_config('app.current_tenant_id',$1,true)", [A]);
      await admin.query("SET LOCAL plan_cache_mode = 'force_generic_plan'");
      await admin.query('SET LOCAL max_parallel_workers_per_gather = 0');
      await admin.query(`PREPARE p1_window AS ${statement.text}`);
      const args = (statement.values || []).map(v => v === null ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`);
      const run = async () => (await admin.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE p1_window${args.length ? '(' + args.join(',') + ')' : ''}`)).rows[0]['QUERY PLAN'][0].Plan;
      await run();
      plan = await run();
    } finally { await admin.query('ROLLBACK'); }
    // The branch: the highest plan nodes that read only device-status relations.
    const relations = node => [node['Relation Name'], ...(node.Plans || []).flatMap(relations)].filter(Boolean);
    const branches = [];
    (function walk (node) {
      const rels = relations(node);
      if (rels.length && rels.every(name => /^devicestatus_rows/.test(name))) { branches.push(node); return; }
      for (const child of node.Plans || []) walk(child);
    })(plan);
    const pages = branches.reduce((n, b) => n + b['Shared Hit Blocks'] + b['Shared Read Blocks'], 0);
    const rows = branches.reduce((n, b) => n + b['Actual Rows'] * b['Actual Loops'], 0);
    console.log('P1_DEVICESTATUS_BRANCH ' + JSON.stringify({ storage, rows, pages, bound: Math.floor(rows * 1.1 + 30), branches: branches.map(b => b['Node Type']) }));
    assert.ok(read.frame.devicestatus.length > 0, 'the frame carries device status');
    assert.ok(rows >= 300, 'the branch read the tenant\'s window rows: ' + rows);
    assert.ok(pages <= rows * 1.1 + 30, `device-status branch pages ${pages} > rows × 1.1 + 30 (${rows} rows, doc storage '${storage}')`);
  });

  // Kept gate (C3(7) post-cut fix, measured at the round-5 freeze): every varlena column of the hot rows is MAIN, so
  // the toaster compresses doc inline instead of first moving a small EXTENDED column (created_at) out of line. With
  // doc alone MAIN, Loop-sized rows (about 1.5 kB of JSON) each sent created_at to TOAST: a heap read of created_at
  // cost about 3 extra pages per row, and the v1 newest-first count=288 read 6,165 pages instead of 116.
  it('keeps every hot-row column in the heap for Loop- and Trio-sized device status (no TOAST chunk)', async function () {
    await lab.reset();
    const [A] = lab.tenants, base = lab.base, admin = lab.admin, now = Date.now();
    const ds = base.namespaces.devicestatus, keys = `"${base.storageKeys}".storage_tenant_keys`;
    await lab.writeDocs(A, 'entries', [lab.sgv(oid('p1b-e'), 110, now - 60000)]);
    const key = (await admin.query(`SELECT tenant_key FROM ${keys} WHERE tenant_id=$1`, [A])).rows[0].tenant_key;
    const storage = (await admin.query(`SELECT attname, attstorage FROM pg_attribute WHERE attrelid=$1::regclass AND attnum>0
      AND NOT attisdropped AND attlen=-1 ORDER BY attnum`, [`"${ds}".devicestatus_rows_default`])).rows;
    assert.deepEqual(storage.filter(c => c.attstorage !== 'm'), [], JSON.stringify(storage));
    let seed = 11;
    const noise = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const at = i => new Date(now - 120000 - i * 300000).toISOString();
    const loop = (name, t) => ({ _id: oid(name).toHexString(), device: 'loop://iPhone', created_at: t, utcOffset: 0,
      loop: { name: 'Loop', version: '3.4.1', timestamp: t, iob: { iob: 2.75, timestamp: t }, cob: { cob: 58.92, timestamp: t },
        enacted: { rate: 1.68, duration: 30, received: true, timestamp: t, bolusVolume: 0 },
        predicted: { startDate: t, values: Array.from({ length: 72 }, () => Math.round(120 + noise() * 160)) },
        automaticDoseRecommendation: { timestamp: t, bolusVolume: 0, tempBasalAdjustment: { rate: 0.55, duration: 30 } } },
      pump: { clock: t, model: 'Eros', pumpID: '1a2b3c', battery: { percent: 65 }, bolusing: false, reservoir: 155.73, suspended: false, manufacturer: 'Insulet' },
      override: { active: false, timestamp: t }, uploader: { name: 'iPhone', battery: 80, timestamp: t } });
    const trio = (name, t) => ({ _id: oid(name).toHexString(), device: 'Trio', created_at: t, isValid: true,
      openaps: { suggested: { predBGs: { IOB: Array.from({ length: 496 }, () => Math.round(900 + noise() * 2000) / 10) },
        reason: 'COB: 12, Dev: -4, BGI: -1.2, ISF: 45, CR: 10, Target: 100, minPredBG 92 '.repeat(8) + name } } });
    const ROWS = 120;
    for (let i = 0; i < ROWS; i++) {
      for (const doc of [loop('p1b-l-' + i, at(i)), trio('p1b-t-' + i, at(i))]) {
        await admin.query(`INSERT INTO "${ds}".devicestatus_rows (tenant, doc, day) VALUES ($1, $2, $3::date)`, [key, doc, doc.created_at.slice(0, 10)]);
      }
    }
    const widths = (await admin.query(`SELECT min(octet_length(doc::text)) AS loop, max(octet_length(doc::text)) AS trio FROM "${ds}".devicestatus_rows_default WHERE tenant=$1`, [key])).rows[0];
    assert.ok(widths.loop >= 1300 && widths.trio >= 4000, JSON.stringify(widths));
    const toast = (await admin.query(`SELECT reltoastrelid::regclass::text AS t FROM pg_class WHERE oid=$1::regclass`, [`"${ds}".devicestatus_rows_default`])).rows[0].t;
    const chunks = (await admin.query(`SELECT count(*)::int AS n FROM ${toast}`)).rows[0].n;
    assert.equal(chunks, 0, 'TOAST chunks of the hot rows');
  });

  it('the realtime login reads nothing without a tenant binding, and no sealed day', async function () {
    const unbound = await connection.readOnly(`SELECT count(*)::int AS n FROM "${lab.base.namespaces.entries}"."entries"`).then(r => r.rows[0].n, e => e.code);
    assert.ok(unbound === 0 || unbound === '42501', 'unbound read sees nothing: ' + unbound);
    const days = await connection.readOnly(`SELECT count(*)::int AS n FROM "${lab.base.namespaces.devicestatus}".devicestatus_days`).then(r => r.rows[0].n, e => e.code);
    assert.equal(days, '42501', 'the sealed tier is not granted');
  });
});
