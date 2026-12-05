'use strict';

// Device-status tenant days (decision devicestatus-tenant-day-seal): sealing
// a day keeps every read and write answer, under concurrency and failure.
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { Client } = require('pg');
const { ObjectId } = require('mongodb');
const { run } = require('../lib/migrations/postgres');
const connect = require('../lib/storage/postgres-connection');
const scope = require('../lib/storage/tenant-scope');
const createRead = require('../lib/storage/postgres-entries-read');
const createWrite = require('../lib/storage/postgres-entries-write');
const days = require('../lib/storage/devicestatus-days');
const { fromMongo } = require('../lib/storage/filter');
const { grant, withTenant } = require('./fixtures/tenant-insertion-grants');
const { optInSuite } = require('./support/opt-in');
const catalogue = require('../migrations/candidates/postgres-devicestatus-socket-order-v1.json');
const keysCatalogue = require('../lib/storage/lean-storage-keys').catalogue;
const uri = process.env.NS_TEST_POSTGRES_ADMIN_URI;
const A = '11111111-1111-4111-8111-111111111111', B = '22222222-2222-4222-8222-222222222222';
const raw = { options: { normalize: false } };
const DAY = 86400000;
const iso = ms => new Date(ms).toISOString();
// record-identity-parity: every device-status _id is an ObjectId; a named
// synthetic record gets a stable one.
const oid = name => new ObjectId(require('node:crypto').createHash('sha1').update(String(name)).digest('hex').slice(0, 24));
// Two ids whose identity order is the reverse of their insertion order.
const Z_FIRST = new ObjectId('ff' + '0'.repeat(22)), A_SECOND = new ObjectId('00' + '0'.repeat(22));
const today = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate());

optInSuite(!!uri, 'NS_TEST_POSTGRES_ADMIN_URI')('device-status tenant days', function () {
  this.timeout(60000);
  const ns = 'seal_' + randomBytes(5).toString('hex'), keys = ns + '_keys', role = ns + '_app', table = ns + '.devicestatus';
  let admin, conn, previousMode, roleUri;
  const ports = {};
  function port (options = {}) {
    const legacyPatterns = !!options.legacyPatterns, dottedDomain = options.dottedDomain;
    const hotReader = createRead({ connection: conn, table, naturalOrder: true, legacyPatterns, dottedDomain, objectKeyed: true });
    const hotWriter = createWrite({ connection: conn, table, legacyPatterns, dottedDomain, objectKeyed: true });
    const store = days.create({ connection: conn, namespace: ns, legacyPatterns, dottedDomain });
    if (options.withoutKeyShare) store.keyShare = async () => {};
    const reader = days.unionReader({ hot: hotReader, store, connection: conn, table });
    return { reader, writer: days.unionWriter({ hot: hotWriter, reader, hotReader, store }), store };
  }
  const read = (tenant, fn) => scope.withTenant(tenant, () => fn(ports.main.reader));
  const mutate = (tenant, fn, p = ports.main) => scope.withTenant(tenant, () => conn.transaction(() => fn(p.writer, p)));
  const sealTenant = (tenant, client = admin) => withTenant(client, tenant, () => days.create({ connection: client, namespace: ns }).sealTenant());
  const count = (sql, values = []) => admin.query(sql, values).then(r => Number(r.rows[0].n));
  const hotCount = (tenant, day) => count('SELECT count(*) n FROM ' + ns + '.devicestatus_rows r JOIN ' + keys + '.storage_tenant_keys k ON k.tenant_key=r.tenant WHERE k.tenant_id=$1 AND r.day=$2::date', [tenant, day]);
  const sealedCount = day => count('SELECT count(*) n FROM ' + ns + '.devicestatus_days WHERE day=$1::date', [day]);
  const withOwner = async fn => { const c = new Client({ connectionString: uri }); await c.connect(); try { return await fn(c); } finally { await c.end(); } };
  const all = tenant => read(tenant, r => r.findFiltered(fromMongo({}), { sort: { created_at: -1, _id: 1 }, ...raw }));

  // Three old days and two recent ones; ObjectIds and identifiers.
  function documents (prefix) {
    const out = [];
    for (const age of [9, 8, 6, 1, 0]) {
      for (let i = 0; i < 6; i++) {
        const at = today - age * DAY + i * 3600000;
        out.push({ _id: i % 2 ? new ObjectId() : oid(prefix + '-' + age + '-' + i), identifier: i % 3 === 0 ? prefix + 'id' + age + i : undefined,
          created_at: iso(at), device: 'loop://synthetic', srvModified: at + 1000, srvCreated: at + 1000,
          openaps: { iob: { iob: 1.25 + i, time: iso(at) }, suggested: { bg: 120 + i, reason: 'synthetic' } },
          precise: 1.0000000000000002, NSCLIENT_ID: prefix + 'nsc' + (i % 2) });
      }
    }
    return out.map(d => { if (d.identifier === undefined) delete d.identifier; return d; });
  }
  const oldDay = age => iso(today - age * DAY).slice(0, 10);

  before(async function () {
    previousMode = scope.getTenancyMode(); scope.setTenancyMode('multi');
    admin = new Client({ connectionString: uri }); await admin.connect();
    await run('up', { namespace: keys, direct: true, connectionString: uri, catalogue: keysCatalogue });
    await run('up', { namespace: ns, storageKeysNamespace: keys, direct: true, connectionString: uri, catalogue });
    const password = randomBytes(18).toString('hex');
    await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
    await admin.query('GRANT USAGE ON SCHEMA ' + ns + ' TO ' + role);
    await grant(admin, { namespace: ns, domain: 'devicestatus', role, catalogue, storageKeysNamespace: keys });
    const u = new URL(uri); u.username = role; u.password = password; roleUri = u.toString();
    conn = await connect({ connectionString: roleUri, max: 4 });
    ports.main = port();
    // As the v1 route builds it (postgres-collection-intent, source v1/internal).
    ports.v1 = port({ legacyPatterns: true, dottedDomain: 'devicestatus' });
  });
  beforeEach(async function () {
    await admin.query('TRUNCATE ' + ns + '.devicestatus_rows, ' + ns + '.devicestatus_days, ' + ns + '.tenant_seal_lock');
  });
  after(async function () {
    if (conn) await conn.end();
    if (admin) {
      await admin.query('DROP SCHEMA IF EXISTS ' + ns + ' CASCADE'); await admin.query('DROP SCHEMA IF EXISTS ' + keys + ' CASCADE');
      await admin.query('DROP OWNED BY ' + role).catch(() => {}); await admin.query('DROP ROLE IF EXISTS ' + role); await admin.end();
    }
    scope.setTenancyMode(previousMode);
  });

  // Rows written as the hot table holds them before any seal: a writer would
  // fold an old day into its tenant-day row at once (a late arrival).
  const { encodeDocument } = require('../lib/storage/postgres-identity');
  async function insertHot (tenant, docs) {
    await withTenant(admin, tenant, async () => {
      for (const d of docs) {
        const row = encodeDocument(d);
        await admin.query('INSERT INTO ' + table + '(tenant_id,id_kind,doc) VALUES ($1,$2,$3)', [tenant, row.id_kind, row.doc]);
      }
    });
  }
  async function load (tenant, prefix = 'a') {
    const docs = documents(prefix);
    await insertHot(tenant, docs);
    return docs;
  }

  it('reads device-status lastModified from tenant-local maxima, decoding at most the latest sealed day', async function () {
    const newest = iso(today + 1200), old = iso(today - 8 * DAY), oldest = iso(today - 9 * DAY);
    const port = require('../lib/server/tenant-app/devicestatus')({ connection: conn, catalogue, table }).storage;
    const latest = field => scope.withTenant(A, () => port.getLastModified(field));
    // Round-6 D2 (C1(3) as amended 2026-11-30): a day past the horizon is sealed by
    // the job, not by the write; each write here is followed by the job's tenant step.
    const write = async doc => { await mutate(A, w => w.insertOne(doc)); await sealTenant(A); };
    const inflate = require('node:zlib').zstdDecompressSync;
    let decoded = 0;
    require('node:zlib').zstdDecompressSync = (...args) => { decoded++; return inflate(...args); };
    async function check (stamp, at, dayCount) {
      decoded = 0;
      assert.equal((await latest('srvModified'))?.srvModified ?? null, stamp);
      assert.equal(decoded, 0);
      assert.equal((await latest('created_at'))?.created_at ?? null, at);
      assert.equal(decoded, dayCount);
    }
    try {
      await check(null, null, 0);
      // The seal refuses a stamp that is not integral epoch milliseconds (the API admits only those).
      await mutate(A, w => w.insertOne({ _id: oid('bad-stamp'), created_at: old, srvModified: 1.5 }));
      await assert.rejects(sealTenant(A), /DEVICE_STATUS_SEAL_INVALID_SRV_MODIFIED/);
      await mutate(A, w => w.deleteMany(fromMongo({ _id: oid('bad-stamp') })));
      await mutate(B, w => w.insertOne({ _id: oid('foreign-sealed'), created_at: old, srvModified: today + DAY }));
      await sealTenant(B);
      await mutate(B, w => w.insertOne({ _id: oid('foreign-hot'), created_at: iso(today + DAY), srvModified: today + DAY }));
      await check(null, null, 0);
      await write({ _id: oid('missing'), created_at: oldest });
      await write({ _id: oid('null'), created_at: old, srvModified: null });
      await check(null, old, 1);
      await write({ _id: oid('old-high'), created_at: oldest, srvModified: today + 3 });
      await check(today + 3, old, 1);
      await write({ _id: oid('hot'), created_at: newest, srvModified: today + 1 });
      await check(today + 3, newest, 1);
      await write({ _id: oid('tie'), created_at: old, srvModified: today + 3 });
      await write({ _id: oid('hot-tie'), created_at: newest, srvModified: today + 3 });
      await check(today + 3, newest, 1);
      await write({ _id: oid('hot-high'), created_at: newest, srvModified: today + 4 });
      await check(today + 4, newest, 1);
      await admin.query('TRUNCATE ' + ns + '.devicestatus_days');
      await check(today + 4, newest, 0);
    } finally { require('node:zlib').zstdDecompressSync = inflate; }
  });

  it('seals each old tenant-day once and answers every read the same', async function () {
    await load(A); await load(B, 'b');
    const reads = async () => ({
      all: await all(A),
      page: await read(A, r => r.findFiltered(fromMongo({}), { sort: { created_at: -1 }, limit: 10, skip: 3, ...raw })),
      range: await read(A, r => r.findFiltered(fromMongo({ created_at: { $gte: iso(today - 8.5 * DAY), $lte: iso(today - 5 * DAY) } }), { sort: { created_at: 1 }, ...raw })),
      byIdentifier: await read(A, r => r.findOne('aid60', undefined, { normalize: false })),
      history: await read(A, r => r.findMany({ filter: [{ field: 'srvModified', operator: 'gt', value: today - 8.2 * DAY }], sort: { srvModified: 1 }, limit: 7, skip: 0, options: { normalize: false } })),
      // A v3 history page that spans the last sealed day and the hot days.
      historySpan: await read(A, r => r.findMany({ filter: [{ field: 'srvModified', operator: 'gt', value: today - 6.5 * DAY }], sort: { srvModified: 1 }, limit: 10, skip: 0, options: { normalize: false } })),
      count: await read(A, r => r.count(fromMongo({ device: 'loop://synthetic' }))),
      projected: await read(A, r => r.findFiltered(fromMongo({ device: 'loop://synthetic' }), { sort: { created_at: 1 }, limit: 2, projection: { created_at: 1 }, ...raw })),
      other: await all(B)
    });
    const before = await reads();
    assert.equal(before.all.length, 30);
    assert.deepEqual(before.historySpan.map(d => d.created_at.slice(0, 10)), [...Array(6).fill(oldDay(6)), ...Array(4).fill(oldDay(1))]);
    assert.equal(await sealTenant(A), 18);
    for (const age of [9, 8, 6]) { assert.equal(await hotCount(A, oldDay(age)), 0); assert.equal(await hotCount(B, oldDay(age)), 6); }
    assert.equal(await count('SELECT count(*) n FROM ' + ns + '.devicestatus_days'), 3);
    assert.equal(await hotCount(A, oldDay(1)), 6);
    assert.deepEqual(await reads(), before);
    assert.equal(await sealTenant(A), 0); // nothing left to seal
    assert.equal(await sealTenant(B), 18);
    assert.deepEqual(await reads(), before);
    await scope.withTenant(A, () => conn.transaction(() => require('../lib/storage/postgres-clinical-readiness').metadata(conn, { namespace: ns, domain: 'devicestatus', catalogue })));
    const inventory = require('../lib/storage/postgres-relation-inventory');
    await inventory.assertRelationInventory(admin, { namespace: ns, tables: ['devicestatus'], sealedDeviceStatus: true, fail: (r, n) => new Error(r + ' ' + n) });
    // Row-level security: a role bound to B sees only B's sealed days.
    assert.equal((await withTenant(admin, B, () => admin.query('SET LOCAL ROLE ' + role).then(() =>
      admin.query('SELECT count(*) n FROM ' + ns + '.devicestatus_days')))).rows[0].n, '3');
  });

  it('the job creates day partitions, seals every tenant and drops a day partition only once it is empty', async function () {
    const job = require('../scripts/seal-devicestatus');
    await load(A); await load(B, 'b');
    const before = { a: await all(A), b: await all(B) };
    const partitions = () => admin.query("SELECT relname FROM pg_inherits i JOIN pg_class c ON c.oid=i.inhrelid WHERE i.inhparent=to_regclass($1) ORDER BY 1",
      [ns + '.devicestatus_rows']).then(r => r.rows.map(x => x.relname));
    // A week ago the job made partitions for those days; the rows moved out of the default partition.
    const { created } = await withOwner(owner => job.ensurePartitions(owner, { namespace: ns, now: today - 7 * DAY, aheadDays: 2 }));
    assert(created.includes(oldDay(6)));
    assert.equal(await count('SELECT count(*) n FROM ' + ns + '.devicestatus_rows_' + oldDay(6).replace(/-/g, '')), 12);
    // Stopped after tenant A: the partition with B's rows stays.
    await sealTenant(A);
    const partial = await withOwner(owner => job.dropSealedPartitions(owner, { namespace: ns }));
    // Days without documents are dropped; days still holding B's rows stay.
    assert(!partial.dropped.includes('devicestatus_rows_' + oldDay(6).replace(/-/g, '')));
    assert(partial.kept.some(k => k.name === 'devicestatus_rows_' + oldDay(6).replace(/-/g, '') && k.rows === 6));
    assert.deepEqual({ a: await all(A), b: await all(B) }, before);
    const result = await job.sealAll({ ownerConnectionString: uri, connectionString: roleUri, namespace: ns });
    assert.equal(result.tenants, 1);
    assert.equal(result.sealed, 18);
    assert(result.dropped.includes('devicestatus_rows_' + oldDay(6).replace(/-/g, '')));
    assert(!(await partitions()).includes('devicestatus_rows_' + oldDay(6).replace(/-/g, '')));
    assert((await partitions()).includes('devicestatus_rows_' + iso(today + DAY).slice(0, 10).replace(/-/g, '')));
    assert.deepEqual({ a: await all(A), b: await all(B) }, before);
    assert.equal(await count('SELECT count(*) n FROM ' + ns + '.devicestatus_days'), 6);
  });

  // C1(3) as amended 2026-11-30 (round-6 D2): partitions are premade about a
  // week ahead by CREATE then ATTACH, and partition DDL waits at most its
  // lock_timeout per attempt; a day that does not get its lock is retried by
  // the next run.
  it('premakes a week ahead by attach and leaves a locked day to the next run, never waiting longer than its lock timeout', async function () {
    const job = require('../scripts/seal-devicestatus');
    const name = ms => 'devicestatus_rows_' + iso(ms).slice(0, 10).replace(/-/g, '');
    const attached = () => admin.query('SELECT relname FROM pg_inherits i JOIN pg_class c ON c.oid=i.inhrelid WHERE i.inhparent=to_regclass($1)',
      [ns + '.devicestatus_rows']).then(r => new Set(r.rows.map(x => x.relname)));
    await withOwner(owner => job.ensurePartitions(owner, { namespace: ns }));
    for (let d = 0; d <= job.AHEAD_DAYS; d++) assert((await attached()).has(name(today + d * DAY)), 'day +' + d);
    // An open write on the DEFAULT partition blocks the attach of a new day.
    const blocker = new Client({ connectionString: uri }); await blocker.connect();
    const ahead = job.AHEAD_DAYS + 1;
    try {
      await blocker.query('BEGIN');
      await blocker.query('LOCK TABLE ' + ns + '.devicestatus_rows_default IN ROW EXCLUSIVE MODE');
      const started = Date.now();
      const busy = await withOwner(owner => job.ensurePartitions(owner, { namespace: ns, aheadDays: ahead }));
      assert.deepEqual(busy.pending, [iso(today + ahead * DAY).slice(0, 10)]);
      assert.equal(busy.timeouts, 3);
      assert(Date.now() - started < 3 * job.LOCK_TIMEOUT_MS + 3000, 'bounded by the lock timeout per attempt');
      assert(!(await attached()).has(name(today + ahead * DAY)));
    } finally { await blocker.query('ROLLBACK'); }
    // The next run attaches the child it built.
    const next = await withOwner(owner => job.ensurePartitions(owner, { namespace: ns, aheadDays: ahead }));
    assert.deepEqual(next.created, [iso(today + ahead * DAY).slice(0, 10)]);
    assert((await attached()).has(name(today + ahead * DAY)));
    // A drop that cannot get its lock is busy, and dropped by the next run.
    const old = today - 20 * DAY;
    await withOwner(owner => job.ensurePartitions(owner, { namespace: ns, now: old, aheadDays: 0 }));
    const stale = name(old - require('../lib/storage/devicestatus-sealing').HOT_MS);
    assert((await attached()).has(stale));
    try {
      await blocker.query('BEGIN');
      await blocker.query('LOCK TABLE ' + ns + '.devicestatus_rows IN ACCESS SHARE MODE');
      const held = await withOwner(owner => job.dropSealedPartitions(owner, { namespace: ns }));
      assert(held.busy.includes(stale));
      assert(held.timeouts >= 3);
    } finally { await blocker.query('ROLLBACK'); await blocker.end(); }
    const freed = await withOwner(owner => job.dropSealedPartitions(owner, { namespace: ns }));
    assert(freed.dropped.includes(stale));
    assert(!(await attached()).has(stale));
  });

  // C7(9): daily work is split across hourly runs by tenant phase; a tenant
  // whose day missed its run is overdue and sealed by the next run.
  it('seals a tenant in its phase hour, or any hour once overdue', async function () {
    const job = require('../scripts/seal-devicestatus');
    const pA = job.phaseOf(A), pB = job.phaseOf(B);
    assert.notEqual(pA, pB);
    // Four days old: past the horizon, not overdue.
    const recent = prefix => [0, 1, 2].map(i => ({ _id: oid(prefix + '-recent-' + i), created_at: oldDay(4) + 'T0' + i + ':00:00.000Z' }));
    await insertHot(A, recent('a')); await insertHot(B, recent('b'));
    const due = now => withOwner(owner => job.dueTenants(owner, { namespace: ns, now }));
    assert.deepEqual((await due(today + pA * 3600000)).due, [A]);
    assert.deepEqual((await due(today + pB * 3600000)).due, [B]);
    const other = [...Array(24).keys()].find(h => h !== pA && h !== pB);
    assert.deepEqual(await due(today + other * 3600000), { pending: 2, due: [] });
    // Overdue: a day older than the horizon by more than a day.
    await insertHot(B, [{ _id: oid('overdue'), created_at: iso(today - 9 * DAY) }]);
    assert.deepEqual((await due(today + other * 3600000)).due, [B]);
  });

  // The kept gate of round-6 D2 (C1(3)): routine folds run in the seal job,
  // not in the write path. Red control (once, at the lane): this test on the
  // write path that folded every hot day before the horizon fails at the
  // first write.
  it('a write that changes no sealed day folds nothing; a late arrival rewrites only its day', async function () {
    const docs = await load(A);
    await sealTenant(A); // days 9, 8 and 6 sealed
    // Rows of a day that crossed the horizon and waits for the job.
    const waiting = oldDay(5);
    await insertHot(A, [0, 1, 2].map(i => ({ _id: oid('wait' + i), created_at: waiting + 'T0' + i + ':00:00.000Z', device: 'loop://synthetic' })));
    const versions = async () => (await admin.query('SELECT day::text AS day, xmin::text AS v FROM ' + ns + '.devicestatus_days ORDER BY day')).rows;
    const sealed = await versions();
    assert.equal(sealed.length, 3);
    await mutate(A, w => w.insertOne({ _id: oid('now'), created_at: iso(Date.now()), device: 'loop://synthetic' }));
    await mutate(A, w => w.insertMany([1, 2].map(i => ({ _id: oid('now' + i), created_at: iso(Date.now() - i * 60000) }))));
    await mutate(A, w => w.updateMany(fromMongo({ _id: oid('wait1') }), { set: { note: 'edited while waiting' } }));
    await mutate(A, w => w.updateMany(fromMongo({ _id: oid('now') }), { set: { note: 'edited' } }));
    // A resend of a sealed member is refused and changes nothing.
    const sealedMember = docs.find(d => d.created_at.startsWith(oldDay(8)));
    await assert.rejects(mutate(A, w => w.insertOne({ ...sealedMember })), { code: 11000 });
    assert.deepEqual(await versions(), sealed);
    assert.equal(await hotCount(A, waiting), 3);
    // A late arrival rewrites its own sealed day and nothing else.
    await mutate(A, w => w.insertOne({ _id: oid('late8'), created_at: oldDay(8) + 'T12:34:56.789Z' }));
    const after = await versions();
    assert.equal(await hotCount(A, oldDay(8)), 0);
    assert.deepEqual(after.filter(r => r.day !== oldDay(8)), sealed.filter(r => r.day !== oldDay(8)));
    assert.notEqual(after.find(r => r.day === oldDay(8)).v, sealed.find(r => r.day === oldDay(8)).v);
    assert.equal(await hotCount(A, waiting), 3);
    // The job seals the waiting day.
    assert.equal(await sealTenant(A), 3);
    assert.equal(await hotCount(A, waiting), 0);
  });

  it('keeps the evaluator window equal: the hot window covers it, and the control shows a sealed window day drops out', async function () {
    await load(A);
    const policyModule = require('../lib/storage/clinical-working-set-policy');
    const { Params } = require('../lib/storage/postgres-filter');
    const windowRows = async () => {
      const policy = policyModule.create({ extendedSettings: { devicestatus: { days: 2 } } }, Date.now());
      assert(policy.devicestatusMs + 86400000 <= require('../lib/storage/devicestatus-sealing').HOT_MS);
      const params = new Params();
      const rule = policyModule.sql('devicestatus', policy, params);
      const text = rule.branches.map(where => '(SELECT id_kind, doc FROM ' + table + ' WHERE ' + where + ')').join(' UNION ALL ');
      return scope.withTenant(A, () => conn.readOnlyTransaction(() => conn.query('SELECT * FROM (' + text + ') w ORDER BY id_kind, doc->>\'_id\'', params.values)))
        .then(r => r.rows);
    };
    const before = await windowRows();
    assert.equal(before.length, 12);
    assert.equal(await sealTenant(A), 18);
    assert.deepEqual(await windowRows(), before);
    // Control: sealing a day inside the window (a hot horizon shorter than
    // the evaluator window) removes its rows from the evaluator's read.
    await withTenant(admin, A, () => days.create({ connection: admin, namespace: ns }).foldDay(oldDay(1)));
    assert.equal((await windowRows()).length, before.length - 6);
  });

  it('keeps identity unique across the hot rows and the sealed day of the record\'s own created_at', async function () {
    // devicestatus-identity-day-bound: an insert reads the hot rows and the
    // one sealed day its created_at names, never the tenant's other days.
    const docs = await load(A);
    // An ObjectId created on its created_at day, and one created on another day.
    const sameDay = ObjectId.createFromTime(Math.floor((today - 8 * DAY + 600000) / 1000));
    await insertHot(A, [{ _id: sameDay, created_at: iso(today - 8 * DAY + 600000) }]);
    await sealTenant(A);
    const sealedId = docs[0]._id, otherDayOid = docs[1]._id, sealedAt = docs[0].created_at;
    // The created_at day of a resend names the sealed day.
    await assert.rejects(mutate(A, w => w.insertOne({ _id: sealedId, created_at: sealedAt })), { code: 11000 });
    await assert.rejects(mutate(A, w => w.insertOne({ _id: otherDayOid, created_at: docs[1].created_at })), { code: 11000 });
    // Every hot row is checked whatever the incoming created_at.
    await assert.rejects(mutate(A, w => w.insertOne({ _id: docs[29]._id, created_at: iso(today - 9 * DAY) })), { code: 11000 });
    // An identifier is unique within the same bound: its own sealed day.
    await assert.rejects(mutate(A, w => w.insertOne({ _id: oid('fresh'), identifier: 'aid90', created_at: docs[0].created_at })), { code: 11000 });
    // The same ids remain free for another tenant.
    await mutate(B, w => w.insertOne({ _id: sealedId, identifier: 'aid90', created_at: iso(today) }));
    // The accepted limit: a resend whose created_at names another day is not
    // found among the sealed days and is stored again.
    await mutate(A, w => w.insertOne({ _id: sameDay, created_at: iso(today) }));
    await mutate(A, w => w.insertOne({ _id: oid('fresh'), identifier: 'aid90', created_at: iso(today) }));
    // record-identity-parity: a hex string names the ObjectId it spells.
    await assert.rejects(mutate(A, w => w.insertOne({ _id: sameDay.toHexString(), created_at: iso(today) })), { code: 11000 });
    // Control: without the trigger's sealed-id probe the duplicate is not a
    // client-visible duplicate-key refusal (11000); the row reaches the hot
    // table and only the fold's member check stops the transaction.
    const duplicate = () => mutate(A, w => w.insertOne({ _id: docs[2]._id, created_at: docs[2].created_at }));
    await assert.rejects(duplicate(), { code: 11000 });
    const fn = ns + '.devicestatus_write()';
    const definition = (await admin.query('SELECT pg_get_functiondef($1::regprocedure) AS d', [fn])).rows[0].d;
    assert.equal(definition.split('AND ids @> ARRAY[').length, 2);
    await admin.query(definition.replace('AND ids @> ARRAY[', 'AND false AND ids @> ARRAY['));
    try {
      await assert.rejects(duplicate(), error => error.code !== 11000 && error.message === 'DEVICE_STATUS_SEAL_DUPLICATE_MEMBER');
    } finally { await admin.query(definition); }
    await assert.rejects(duplicate(), { code: 11000 });
  });

  it('finds sealed _ids by the ObjectId day first and by a scan of the tenant\'s days otherwise', async function () {
    const docs = await load(A);
    const sameDay = ObjectId.createFromTime(Math.floor((today - 6 * DAY + 600000) / 1000));
    await insertHot(A, [{ _id: sameDay, created_at: iso(today - 6 * DAY + 600000), identifier: 'hinted' }]);
    const lookups = [sameDay, docs[1]._id, docs[0]._id, docs[13]._id]; // same-day oid, then oids created on other days
    const byId = () => Promise.all(lookups.map(id => read(A, r => r.findFiltered(fromMongo({ _id: id }), raw))));
    const one = () => Promise.all(lookups.map(id => read(A, r => r.findOne(typeof id === 'string' ? id : id.toHexString(), undefined, { normalize: false }))));
    const before = { byId: await byId(), one: await one() };
    assert(before.byId.every(found => found.length === 1));
    await sealTenant(A);
    const queries = [];
    const original = conn.query.bind(conn);
    conn.query = (text, values) => { if (/devicestatus-sealed-read/.test(text)) queries.push(/hinted/.test(text) ? 'hinted' : 'scan'); return original(text, values); };
    try {
      assert.deepEqual({ byId: await byId(), one: await one() }, before);
      queries.length = 0;
      await read(A, r => r.findFiltered(fromMongo({ _id: sameDay }), raw));
      assert.deepEqual(queries, ['hinted']);
      queries.length = 0;
      await read(A, r => r.findFiltered(fromMongo({ _id: docs[1]._id }), raw));
      assert.deepEqual(queries, ['hinted', 'scan']);
    } finally { conn.query = original; }
  });

  // C1(4), F49 (round 5): an insert's `_id` rule reads the ObjectId's own day
  // and the created_at days of the statuses it inserts, never a scan of every
  // sealed day. The control is the general read by _id: a hint miss scans.
  it('reads an insert\'s ObjectId identity in its own day and its created_at day, never a scan', async function () {
    const docs = await load(A);
    await sealTenant(A);
    const hotReader = createRead({ connection: conn, table, naturalOrder: true, objectKeyed: true });
    const queries = [];
    const original = conn.query.bind(conn);
    conn.query = (text, values) => { if (/devicestatus-sealed-read/.test(text)) queries.push(/hinted/.test(text) ? 'hinted' : 'scan'); return original(text, values); };
    const identity = (ids, createdAt) => read(A, r => r.select(fromMongo({ _id: { $in: ids } }), raw, o => hotReader.findFiltered(fromMongo({ _id: { $in: ids } }), o),
      { identityDays: createdAt.map(at => at.slice(0, 10)) }));
    try {
      // A status created now, by ObjectId and created_at: every day it names is hot, no sealed day is read.
      const fresh = new ObjectId();
      assert.deepEqual(await identity([fresh], [iso(Date.now())]), []);
      assert.deepEqual(queries, []);
      // docs[1]: an ObjectId minted now, stored on a sealed day eight days back. Its created_at day finds it.
      assert.deepEqual((await identity([docs[1]._id], [docs[1].created_at])).map(d => String(d._id)), [String(docs[1]._id)]);
      assert.deepEqual(queries, ['hinted']);
      // Another created_at day: it is not found there, and nothing is scanned for it (the C1(4) bound).
      queries.length = 0;
      assert.deepEqual(await identity([docs[1]._id], [iso(today - 6 * DAY)]), []);
      assert.deepEqual(queries, ['hinted']);
      // Control: the general read by _id falls back to a scan of the tenant's days, for both.
      queries.length = 0;
      await read(A, r => r.findFiltered(fromMongo({ _id: { $in: [docs[1]._id] } }), raw));
      assert.deepEqual(queries, ['hinted', 'scan']);
      queries.length = 0;
      await read(A, r => r.findFiltered(fromMongo({ _id: { $in: [fresh] } }), raw));
      assert.deepEqual(queries, ['hinted', 'scan']);
    } finally { conn.query = original; }
  });

  // C1(6), MT-R4-SCAN-COUNTER: each fallback scan counted once, by reason.
  it('counts a fallback scan by reason: a hint miss, an absent ObjectId and a lookup by identifier, never a hinted hit', async function () {
    const metrics = require('../lib/metrics');
    const docs = await load(A);
    const sameDay = ObjectId.createFromTime(Math.floor((today - 6 * DAY + 600000) / 1000));
    await insertHot(A, [{ _id: sameDay, created_at: iso(today - 6 * DAY + 600000), identifier: 'hinted' }]);
    await sealTenant(A);
    const current = metrics.configure(['api'], { NS_METRICS: 'true' });
    try {
      const counts = async () => Object.fromEntries((await current.register.getSingleMetric('nightscout_devicestatus_fallback_scans_total').get())
        .values.map(v => [v.labels.reason, v.value]));
      const moved = async (fn) => {
        const before = await counts();
        await fn();
        const after = await counts();
        return Object.fromEntries(Object.keys(after).filter(k => after[k] !== before[k]).map(k => [k, after[k] - before[k]]));
      };
      const byId = id => read(A, r => r.findFiltered(fromMongo({ _id: id }), raw));
      assert.deepEqual(await moved(() => byId(sameDay)), {});
      assert.deepEqual(await moved(() => byId(docs[1]._id)), { 'hint-miss': 1 }); // created now, stored on an old day
      assert.deepEqual(await moved(() => byId(ObjectId.createFromTime(Math.floor((today - 8 * DAY) / 1000)))), { absent: 1 });
      assert.deepEqual(await moved(() => read(A, r => r.findFiltered(fromMongo({ identifier: 'hinted' }), raw))), { identifier: 1 });
      assert.deepEqual(await moved(() => read(A, r => r.findFiltered(fromMongo({ identifier: 'hinted', created_at: { $gte: iso(today - 7 * DAY) } }), raw))), {});
    } finally { metrics.reset(); }
  });

  it('rewrites a sealed tenant-day for an edit, a delete and a late arrival', async function () {
    const docs = await load(A);
    await sealTenant(A);
    const day = oldDay(8);
    const target = docs.find(d => d.created_at.startsWith(day));
    const body = async () => (await admin.query('SELECT body, count FROM ' + ns + '.devicestatus_days WHERE day=$1::date', [day])).rows[0];
    const first = await body();
    const edited = await mutate(A, w => w.updateMany(fromMongo({ _id: target._id }), { set: { note: 'corrected', srvModified: today + 10 * DAY } }));
    assert.equal(edited.modifiedCount, 1);
    assert.equal(await hotCount(A, day), 0);
    const second = await body();
    assert.notDeepEqual(second.body, first.body);
    assert.equal((await read(A, r => r.findFiltered(fromMongo({ _id: target._id }), raw)))[0].note, 'corrected');
    // History finds the changed sealed day by its largest srvModified.
    const history = await read(A, r => r.findMany({ filter: [{ field: 'srvModified', operator: 'gt', value: today + 9 * DAY }], sort: { srvModified: 1 }, limit: 10, skip: 0, options: { normalize: false } }));
    assert.deepEqual(history.map(d => d._id), [target._id]);
    const removed = await mutate(A, w => w.deleteMany(fromMongo({ _id: target._id })));
    assert.equal(removed.deletedCount, 1);
    assert.equal((await body()).count, 5);
    await mutate(A, w => w.insertOne({ _id: oid('late'), created_at: day + 'T23:59:59.999Z', identifier: 'late' }));
    assert.equal((await body()).count, 6);
    assert.equal(await hotCount(A, day), 0);
    assert.deepEqual((await read(A, r => r.findOne('late', undefined, { normalize: false }))).map(d => d._id), [oid('late')]);
    // Deleting every member leaves no row for that tenant-day.
    await mutate(A, w => w.deleteMany(fromMongo({ created_at: { $gte: day, $lt: day + 'U' } })));
    assert.equal(await sealedCount(day), 0);
    assert.equal(await hotCount(A, day), 0);
    assert.equal((await all(A)).length, 24);
  });

  // brief 5.1: the edit takes KEY SHARE after the clock; the sealer FOR UPDATE.
  for (const control of [false, true]) it(control
    ? 'red control: without the edit\'s KEY SHARE a correction racing a seal is lost'
    : 'keeps a correction that waits for publication of its day', async function () {
    const p = control ? port({ withoutKeyShare: true }) : ports.main;
    const raceDoc = { _id: oid('race'), identifier: 'race', created_at: iso(today - 7 * DAY) };
    await insertHot(A, [raceDoc]);
    await insertHot(B, [raceDoc]);
    const sealer = new Client({ connectionString: uri }); await sealer.connect();
    let correction, waiting = false;
    try {
      await sealer.query('BEGIN');
      await sealer.query("SELECT set_config('app.current_tenant_id',$1,true)", [A]);
      assert.equal(await days.create({ connection: sealer, namespace: ns }).sealTenant(), 1);
      correction = mutate(A, w => w.updateMany(fromMongo({ _id: oid('race') }), { set: { note: 'correction' } }), p);
      correction.catch(() => {});
      for (let i = 0; i < 100 && !waiting; i++) {
        waiting = (await admin.query(`SELECT EXISTS(SELECT FROM pg_stat_activity WHERE usename=$1 AND wait_event_type='Lock'
          AND cardinality(pg_blocking_pids(pid))>0) AS waiting`, [role])).rows[0].waiting;
        if (!waiting) await new Promise(resolve => setTimeout(resolve, 5));
      }
      // Another tenant's correction of the same id is independent of A's seal.
      await mutate(B, async w => {
        await conn.query("SET LOCAL lock_timeout = '2s'");
        assert.equal((await w.updateMany(fromMongo({ _id: oid('race') }), { set: { note: 'independent' } })).modifiedCount, 1);
      });
      await sealer.query('COMMIT');
    } catch (error) {
      await sealer.query('ROLLBACK'); throw error;
    } finally {
      if (correction) await Promise.allSettled([correction]);
      await sealer.end();
    }
    const outcome = (await correction).modifiedCount;
    const stored = (await read(A, r => r.findFiltered(fromMongo({ _id: oid('race') }), raw)))[0];
    if (control) {
      assert.equal(outcome, 0);
      assert.equal(stored.note, undefined);
      return;
    }
    assert.equal(waiting, true);
    assert.equal(outcome, 1);
    assert.deepEqual(stored, { ...raceDoc, note: 'correction' });
    assert.deepEqual((await read(B, r => r.findFiltered(fromMongo({ _id: oid('race') }), raw)))[0].note, 'independent');
  });

  it('leaves every document readable exactly once when a seal is interrupted', async function () {
    await load(A);
    const before = await all(A);
    const interrupted = new Client({ connectionString: uri }); await interrupted.connect();
    await interrupted.query('BEGIN');
    await interrupted.query("SELECT set_config('app.current_tenant_id',$1,true)", [A]);
    const store = days.create({ connection: interrupted, namespace: ns });
    await store.sealLock();
    assert.equal(await store.foldDay(oldDay(9)), 6);
    await interrupted.end(); // closed with its publication uncommitted
    assert.deepEqual(await all(A), before);
    assert.equal(await sealedCount(oldDay(9)), 0);
    assert.equal(await sealTenant(A), 18);
    assert.deepEqual(await all(A), before);
    // A body that does not decode to its members is never published.
    const zlib = require('node:zlib');
    const { zstdDecompressSync } = zlib;
    zlib.zstdDecompressSync = buffer => Buffer.from(zstdDecompressSync(buffer).toString().replace('synthetic', 'synthetiC'));
    try {
      await mutate(A, w => w.insertOne({ _id: oid('late9'), created_at: iso(today - 9 * DAY) })).then(() => assert.fail('verified a corrupt body'),
        error => assert.equal(error.message, 'DEVICE_STATUS_SEAL_VERIFY'));
    } finally { zlib.zstdDecompressSync = zstdDecompressSync; }
    assert.deepEqual(await all(A), before);
  });

  // v3 search, history and counts over many sealed days. Each answer equals
  // the whole-set selection (projection-memory-read's selectRows over every
  // document); the work is what a page, a history page or a count decodes
  // (bodies) and what the sealed reader hands to the union (kept).
  async function deepSealed () {
    const DAYS = 40, PER = 4;
    const docs = [];
    for (let age = DAYS + 3; age > 3; age--) {
      for (let i = 0; i < PER; i++) {
        // Two members of a day share created_at; the oldest day is modified last.
        const at = today - age * DAY + Math.min(i, 2) * 3600000;
        const d = { _id: oid('b-' + age + '-' + i), created_at: iso(at), date: at, device: 'synthetic',
          srvModified: age === DAYS + 3 ? today + i : at + 1000 + i };
        if (i === 1) d.identifier = 'idb-' + String(age).padStart(3, '0');
        if (i === 3) d.isValid = false;
        docs.push(d);
      }
    }
    docs.push({ _id: oid('b-hot'), created_at: iso(today + 1000), date: today + 1000, srvModified: today + 2000, identifier: 'idb-hot' });
    await insertHot(A, docs);
    await insertHot(B, docs.slice(0, 8).map(d => ({ ...d, _id: oid('foreign-' + d._id), identifier: undefined })));
    assert.equal(await sealTenant(A), DAYS * PER);
    const { encodeDocument } = require('../lib/storage/postgres-identity');
    const whole = docs.map(d => encodeDocument(JSON.parse(JSON.stringify(d))));
    return { docs, whole };
  }
  async function counted (fn) {
    const zlib = require('node:zlib'), inflate = zlib.zstdDecompressSync;
    const store = ports.main.store, candidates = store.candidates;
    const work = { bodies: 0, kept: 0 };
    zlib.zstdDecompressSync = (...args) => { work.bodies++; return inflate(...args); };
    store.candidates = async (...args) => { const out = await candidates(...args); work.kept += out.length; return out; };
    try { return { result: await fn(), work }; } finally { zlib.zstdDecompressSync = inflate; store.candidates = candidates; }
  }
  const v3sort = query => require('../lib/api3/generic/search/input').parseSort({ query }, {});
  async function samePage (whole, args) {
    const { selectRows } = require('../lib/storage/projection-memory-read');
    const parse = require('../lib/api3/storage/mongoCollection/utils').parseFilter;
    const { result, work } = await counted(() => read(A, r => r.findMany({ ...args, options: { normalize: false } })));
    const ast = fromMongo(parse(args.filter, args.logicalOperator || 'and', args.onlyValid));
    const expected = selectRows(whole, ast, { sort: args.sort, limit: args.limit, skip: args.skip });
    assert.deepEqual(result.map(d => String(d._id)), expected.map(r => String(r.doc._id)), JSON.stringify(args));
    return work;
  }

  it('reads a created_at-first v3 page from one batch of sealed days, whatever tie keys v3 appends', async function () {
    const { whole } = await deepSealed();
    for (const query of [{ sort: 'created_at' }, { sort$desc: 'created_at' }]) {
      for (const [limit, skip] of [[1, 0], [2, 0], [3, 1], [9, 2]]) {
        const work = await samePage(whole, { sort: v3sort(query), limit, skip, onlyValid: true, filter: [] });
        assert(work.bodies <= 7, JSON.stringify(query) + ' page decoded ' + work.bodies + ' sealed days');
      }
    }
  });

  it('keeps only limit + skip sealed members for any other v3 page and for a history page', async function () {
    const { whole } = await deepSealed();
    const pages = [];
    for (const query of [{}, { sort$desc: 'srvModified' }, { sort: 'identifier' }]) {
      for (const [limit, skip] of [[1, 0], [2, 0], [3, 1], [9, 2]]) pages.push({ sort: v3sort(query), limit, skip, onlyValid: true, filter: [] });
    }
    for (const cursor of [0, today - 30 * DAY + 1000]) {
      for (const limit of [1, 5]) pages.push({ sort: { srvModified: 1 }, limit, skip: 0, onlyValid: false, logicalOperator: 'or', filter: [{ field: 'srvModified', operator: 'gt', value: cursor }] });
    }
    for (const args of pages) {
      const work = await samePage(whole, args);
      assert(work.kept <= args.limit + args.skip, 'page kept ' + work.kept + ' sealed members for ' + (args.limit + args.skip));
    }
    // A sort value the SQL path refuses still refuses the page when it is
    // off the page: one such member is kept for the union's check.
    await mutate(A, w => w.insertOne({ _id: oid('b-array'), created_at: iso(today - 42 * DAY + 5000), identifier: ['x'], srvModified: today - 42 * DAY }));
    const page = sort => read(A, r => r.findMany({ sort: v3sort(sort), limit: 1, skip: 0, onlyValid: true, filter: [], options: { normalize: false } }));
    await assert.rejects(page({}), /array or subdocument/);
    await assert.rejects(page({ sort$desc: 'srvModified' }), /array or subdocument/);
  });

  // C1(5), MT-R4-DS-HISTORY: a v3 history page decodes the sealed days that
  // can hold its members, not every day changed after the cursor. Three
  // histories at two depths: natural stamps, a restore that stamped every
  // member within seconds (history/now-1h), and old days rewritten since the
  // cursor (each straddles it and is decoded, as a changed day must be).
  async function historyAt (depth, kind) {
    await admin.query('TRUNCATE ' + ns + '.devicestatus_rows, ' + ns + '.devicestatus_days');
    const PER = 4, restoredAt = Date.now() - 600000, docs = [];
    let n = 0;
    for (let age = depth + 3; age > 3; age--) {
      for (let i = 0; i < PER; i++) {
        const at = today - age * DAY + i * 3600000;
        const srvModified = kind === 'restored' ? restoredAt + n : at + 1000 + i;
        docs.push({ _id: oid('h-' + age + '-' + i), created_at: iso(at), date: at, device: 'synthetic', srvModified, identifier: 'h-' + n++ });
      }
    }
    if (kind === 'rewritten') for (const age of [depth + 3, depth + 1]) docs.find(d => d._id.equals(oid('h-' + age + '-1'))).srvModified = today - 2 * DAY + age;
    await insertHot(A, docs);
    await sealTenant(A);
    return docs.map(d => encodeDocument(JSON.parse(JSON.stringify(d))));
  }
  const historyPage = (cursor, limit) => ({ sort: { srvModified: 1 }, limit, skip: 0, onlyValid: false, logicalOperator: 'or',
    filter: [{ field: 'srvModified', operator: 'gt', value: cursor }] });
  async function pagesToTheEnd (whole, cursor, limit) {
    const bodies = [];
    for (;;) {
      const args = historyPage(cursor, limit);
      bodies.push(await samePage(whole, args));
      const { result } = await counted(() => read(A, r => r.findMany({ ...args, options: { normalize: false } })));
      if (result.length < limit) return bodies.map(w => w.bodies);
      cursor = result[result.length - 1].srvModified;
    }
  }

  it('decodes for a history page only the sealed days that can hold it, from the epoch, after a restore and across rewritten days', async function () {
    this.timeout(180000);
    const most = {};
    for (const depth of [12, 60]) {
      for (const kind of ['natural', 'restored', 'rewritten']) {
        const whole = await historyAt(depth, kind);
        const cursor = kind === 'restored' ? Date.now() - 3600000 : 1; // history/now-1h after the restore; history/1 otherwise
        const bodies = await pagesToTheEnd(whole, cursor, 5);
        assert(bodies.length >= depth * 4 / 5, kind + ' at ' + depth + ' days paged ' + bodies.length + ' times');
        most[kind + depth] = Math.max(...bodies);
      }
    }
    // Five members of four per day: at most two days; a rewritten history
    // adds its two straddling days to the pages whose cursor they straddle.
    for (const depth of [12, 60]) {
      assert(most['natural' + depth] <= 2 && most['restored' + depth] <= 2, JSON.stringify(most));
      assert(most['rewritten' + depth] <= 4, JSON.stringify(most));
    }
  });

  // C3(2) (maintainer ruling 2026-11-29 on S4c's items): the v3 default order
  // (C4(7): created_at, identifier, _id) and sort=created_at read only the
  // sealed days that fill the page, and a history page from the epoch skips
  // the straddler statement; pages, measured as EXPLAIN (ANALYZE, BUFFERS) of
  // each sealed-read statement with its output detoasted, stay flat with depth.
  async function sealedPages (fn) {
    const query = conn.query;
    let pages = 0;
    conn.query = async function (sql, values, ...rest) {
      if (typeof sql === 'string' && sql.includes('devicestatus-sealed-read')) {
        const { rows } = await query.call(conn, 'EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT md5(x::text) FROM (' + sql + ') x', values);
        const plan = rows[0]['QUERY PLAN'][0].Plan;
        pages += (plan['Shared Hit Blocks'] || 0) + (plan['Shared Read Blocks'] || 0);
      }
      return query.call(conn, sql, values, ...rest);
    };
    try { await fn(); } finally { conn.query = query; }
    return pages;
  }
  it('reads the v3 default and created_at pages and a history page from the epoch in pages flat with depth (2, 14, 2,190 days)', async function () {
    this.timeout(600000);
    const PER = 3, pages = {};
    for (const depth of [2, 14, 2190]) {
      await admin.query('TRUNCATE ' + ns + '.devicestatus_rows, ' + ns + '.devicestatus_days');
      const docs = [];
      for (let age = depth - 1; age >= 0; age--) {
        for (let i = 0; i < PER; i++) {
          const at = today - age * DAY + i * 3600000;
          docs.push({ _id: oid('f-' + age + '-' + i), created_at: iso(at), device: 'synthetic', srvModified: at + 1000 + i, identifier: 'f-' + age + '-' + i });
        }
      }
      await withTenant(admin, A, () => admin.query('INSERT INTO ' + table + '(tenant_id,id_kind,doc) SELECT $1, $2, d FROM jsonb_array_elements($3::jsonb) d',
        [A, encodeDocument(docs[0]).id_kind, JSON.stringify(docs.map(d => encodeDocument(d).doc))]));
      await sealTenant(A);
      await admin.query('ANALYZE ' + ns + '.devicestatus_days');
      const page = sort => read(A, r => r.findMany({ sort, limit: 10, skip: 0, onlyValid: true, filter: [], options: { normalize: false } }));
      const measure = async fn => { await fn(); return sealedPages(fn); };
      pages[depth] = {
        default: await measure(() => page({ created_at: 1, identifier: 1, _id: 1 })),
        desc: await measure(() => page({ created_at: -1, identifier: 1, _id: 1 })),
        history: await measure(() => read(A, r => r.findMany({ ...historyPage(1, 10), options: { normalize: false } })))
      };
      const first = await page({ created_at: 1, identifier: 1, _id: 1 });
      assert.deepEqual(first.map(d => d.identifier), docs.slice(0, 10).map(d => d.identifier), 'default page at ' + depth + ' days');
    }
    // Flat by the scan audit's rule: the 2,190-day tenant pays at most twice
    // the larger of the 2- and 14-day tenants plus 50 pages (b-tree height).
    // Red control (once): with `timed` forced false the default page read 2,292 pages at 2,190 days.
    for (const kind of ['default', 'desc', 'history']) {
      assert(pages[2190][kind] <= 2 * Math.max(pages[2][kind], pages[14][kind]) + 50, kind + ' ' + JSON.stringify(pages));
    }
  });

  it('counts sealed members without keeping them, and a match-all count from the stored cardinalities', async function () {
    const { whole } = await deepSealed();
    const { selectRows } = require('../lib/storage/projection-memory-read');
    for (const filter of [{ isValid: { $ne: false } }, {}, { device: 'synthetic' }, { isValid: false }, { created_at: { $gte: iso(today - 10 * DAY) } }]) {
      const { result, work } = await counted(() => read(A, r => r.count(fromMongo(filter))));
      assert.equal(result, selectRows(whole, fromMongo(filter)).length, JSON.stringify(filter));
      assert.equal(work.kept, 0, JSON.stringify(filter) + ' kept sealed members');
      if (!Object.keys(filter).length) assert.equal(work.bodies, 0, 'a match-all count decoded ' + work.bodies + ' days');
    }
  });

  // DS-PRUNE (C1(5), C1(7)): nightscout-connect's Glooko checkpoint load and
  // save send find[device]=nightscout-connect-glooko-sync with an epoch
  // created_at bound and count=100 on every sync. A tenant's sealed days of
  // ordinary statuses hold no such member. The answer stays exact; the work
  // is sealed-read statements, days decompressed (bodies) and member lines
  // parsed (parses).
  const CHECKPOINT = 'nightscout-connect-glooko-sync', OWNER = 'a'.repeat(64), PER_DAY = 120;
  async function checkpointTenant (depth, placed = []) {
    await admin.query('TRUNCATE ' + ns + '.devicestatus_rows, ' + ns + '.devicestatus_days');
    const docs = [];
    for (let age = depth + 3; age > 3; age--) {
      // More members per day than the page asks for, as a 5-minute loop holds (288).
      for (let i = 0; i < PER_DAY; i++) {
        const at = today - age * DAY + i * 600000;
        docs.push({ _id: oid('p-' + age + '-' + i), created_at: iso(at), device: 'openaps://synthetic', srvModified: at + 1000 });
      }
      if (placed.includes(age)) {
        const at = today - age * DAY + 5 * 3600000;
        docs.push({ _id: oid('p-' + age + '-cp'), created_at: iso(at), device: CHECKPOINT, srvModified: at + 1000,
          glookoSyncState: { version: 1, owner: OWNER, cursors: { synthetic: at } } });
      }
    }
    docs.push({ _id: oid('p-hot'), created_at: iso(today + 1000), device: 'openaps://synthetic', srvModified: today + 2000 });
    await withTenant(admin, A, () => admin.query('INSERT INTO ' + table + '(tenant_id,id_kind,doc) SELECT $1, $2, d FROM jsonb_array_elements($3::jsonb) d',
      [A, 'objectid', JSON.stringify(docs.map(d => encodeDocument(d).doc))]));
    await sealTenant(A);
    return docs.map(d => encodeDocument(JSON.parse(JSON.stringify(d))));
  }
  async function sealedWork (fn) {
    const zlib = require('node:zlib'), inflate = zlib.zstdDecompressSync, parse = JSON.parse, query = conn.query;
    const work = { statements: 0, bodies: 0, parses: 0 };
    zlib.zstdDecompressSync = (...args) => { work.bodies++; return inflate(...args); };
    // Member lines only: a body's header line starts {"v":3,.
    JSON.parse = (text, ...rest) => { if (typeof text === 'string' && !text.startsWith('{"v":3,')) work.parses++; return parse(text, ...rest); };
    conn.query = function (sql, ...rest) { if (typeof sql === 'string' && /devicestatus-sealed-(read|count)/.test(sql)) work.statements++; return query.call(conn, sql, ...rest); };
    try { return { result: await fn(), work }; } finally { zlib.zstdDecompressSync = inflate; JSON.parse = parse; conn.query = query; }
  }
  const epochBound = { $gte: '1970-01-01T00:00:00.000Z' };
  const checkpointShapes = {
    load: { device: CHECKPOINT, created_at: epochBound, isValid: { $ne: false } },
    save: { device: CHECKPOINT, created_at: epochBound, 'glookoSyncState.owner': OWNER, isValid: { $ne: false } }
  };
  const checkpointPage = filter => sealedWork(() => scope.withTenant(A, () => ports.v1.reader.findFiltered(fromMongo(filter), { sort: { created_at: -1 }, limit: 100, ...raw })));
  const expectedPage = (whole, filter) => require('../lib/storage/projection-memory-read')
    .selectRows(whole, fromMongo(filter), { sort: { created_at: -1 }, limit: 100 }, true, 'devicestatus').map(r => String(r.doc._id));

  it('answers the Glooko checkpoint load and save exactly from a batch of sealed days per statement, parsing only days that hold the device (stopgap C)', async function () {
    const DEPTH = 40;
    // Red at 8135e906d: a counts and a body statement per sealed day, and
    // every member line parsed, for an empty answer.
    // Two one-day steps (counts and body), then one statement per batch of days.
    const bound = 4 + Math.ceil(DEPTH / 7);
    this.timeout(120000);
    for (const placed of [[], [30, 10]]) {
      const whole = await checkpointTenant(DEPTH, placed);
      for (const [name, filter] of Object.entries(checkpointShapes)) {
        const { result, work } = await checkpointPage(filter);
        assert.deepEqual(result.map(d => String(d._id)), expectedPage(whole, filter), name + ' ' + placed);
        assert.equal(result.length, placed.length, name);
        assert(work.statements <= bound, name + ' ' + placed + ' ran ' + work.statements + ' sealed statements, bound ' + bound);
        assert(work.parses <= (PER_DAY + 1) * placed.length, name + ' ' + placed + ' parsed ' + work.parses + ' member lines');
      }
      const { result, work } = await sealedWork(() => scope.withTenant(A, () => ports.v1.reader.count(fromMongo(checkpointShapes.load))));
      assert.equal(result, placed.length);
      assert(work.parses <= (PER_DAY + 1) * placed.length, 'count parsed ' + work.parses + ' member lines');
    }
  });

  it('keeps a report range whose bound falls at a day start to the days that fill it (stopgap C control)', async function () {
    this.timeout(120000);
    const whole = await checkpointTenant(40);
    // The lab's 14-day report shape (count=10): the newest day it reaches holds no match.
    const filter = { created_at: { $gte: iso(today - 20 * DAY), $lt: iso(today - 6 * DAY) } };
    const { result, work } = await checkpointPage(filter);
    assert.deepEqual(result.map(d => String(d._id)), expectedPage(whole, filter));
    // As at 8135e906d: the empty bound day and the day before it. Red control:
    // escalating to whole batches after one thin step decompressed 8 days.
    assert(work.bodies <= 2 && work.statements <= 4, JSON.stringify(work));
  });

  // Each value below is in one sealed day only; every filter's page and count
  // equal the whole-set selection, whether or not the text test applies to it.
  const UNUSUAL = ['in/array', 'with/slash', 'with"quote', 'with\\backslash', 'café', 'tab\there', '', 'plain'];
  async function unusualDevices () {
    await admin.query('TRUNCATE ' + ns + '.devicestatus_rows, ' + ns + '.devicestatus_days');
    const docs = [];
    UNUSUAL.forEach((device, k) => {
      for (let i = 0; i < 3; i++) {
        const at = today - (10 + k) * DAY + i * 3600000;
        docs.push({ _id: oid('u-' + k + '-' + i), created_at: iso(at), srvModified: at + 1000,
          device: i ? 'openaps://synthetic' : k === 0 ? ['openaps://other', device] : device });
      }
    });
    docs.push({ _id: oid('u-none'), created_at: iso(today - 30 * DAY), srvModified: today - 30 * DAY });
    docs.push({ _id: oid('u-number'), created_at: iso(today - 31 * DAY), srvModified: today - 31 * DAY, device: 7 });
    await insertHot(A, docs);
    await sealTenant(A);
    return docs.map(d => encodeDocument(JSON.parse(JSON.stringify(d))));
  }
  const deviceFilters = () => [...UNUSUAL.map(device => ({ device })), { device: { $in: UNUSUAL } }, { device: { $in: ['plain', null] } },
    { device: { $in: [] } }, { device: 7 }, { device: { $ne: 'plain' } }, { device: { $regex: '^with' } }, { device: { $nin: ['plain'] } },
    { $or: [{ device: 'plain' }, { device: 'café' }] }, { device: 'absent-device' },
    // An $or whose branches are not all prunable reads every day, its operands unused.
    { $or: [{ device: 'plain' }, { isValid: false }] }, { $or: [{ device: { $ne: 'x' } }, { srvModified: { $gte: today - 31 * DAY } }] }];
  const v1 = fn => scope.withTenant(A, () => fn(ports.v1.reader));
  async function sameDeviceAnswers (whole) {
    const { selectRows } = require('../lib/storage/projection-memory-read');
    for (const filter of deviceFilters()) {
      const ast = fromMongo(filter);
      for (const sort of [{ created_at: -1 }, { created_at: 1 }, { srvModified: -1 }]) {
        const page = await v1(r => r.findFiltered(ast, { sort, limit: 100, ...raw }));
        assert.deepEqual(page.map(d => String(d._id)), selectRows(whole, ast, { sort, limit: 100 }, true, 'devicestatus').map(r => String(r.doc._id)), JSON.stringify([filter, sort]));
      }
      assert.equal(await v1(r => r.count(ast)), selectRows(whole, ast, {}, true, 'devicestatus').length, 'count ' + JSON.stringify(filter));
    }
  }

  it('keeps every match of a device filter when a day is skipped by its text: arrays, escaped and non-ASCII values, $in, $ne, regex', async function () {
    await sameDeviceAnswers(await unusualDevices());
  });

  // DS-PRUNE fix A: each sealed tenant-day keeps its members' devices (a
  // string device, and the string elements of an array one). restriction()
  // reads only the days that can hold a device eq/$in on strings, and a day
  // whose devices is NULL (sealed before 0104_devicestatus_days_devices).
  const daysRead = filter => sealedWork(() => v1(r => r.count(fromMongo(filter)))).then(({ work }) => work.bodies);
  it('reads only the sealed days whose devices can match a device eq or $in on strings; NULL devices is read; $ne, regex, null and numbers read every day (fix A)', async function () {
    const whole = await unusualDevices();
    const stored = new Map((await admin.query('SELECT day::text AS day, devices FROM ' + ns + '.devicestatus_days ORDER BY day')).rows.map(r => [r.day, r.devices]));
    const dayOf = k => iso(today - (10 + k) * DAY).slice(0, 10);
    assert.deepEqual(stored.get(dayOf(0)), ['in/array', 'openaps://other', 'openaps://synthetic']);
    assert.deepEqual(stored.get(dayOf(6)), ['', 'openaps://synthetic']);
    assert.deepEqual(stored.get(iso(today - 30 * DAY).slice(0, 10)), []);
    assert.deepEqual(stored.get(iso(today - 31 * DAY).slice(0, 10)), []);
    const every = stored.size;
    for (const device of UNUSUAL) assert.equal(await daysRead({ device }), 1, device);
    assert.equal(await daysRead({ device: 'openaps://synthetic' }), UNUSUAL.length);
    assert.equal(await daysRead({ device: { $in: ['plain', 'café'] } }), 2);
    assert.equal(await daysRead({ device: 'absent-device' }), 0);
    assert.equal(await daysRead({ device: { $in: [] } }), 0);
    for (const filter of [{ device: { $in: ['plain', null] } }, { device: 7 }, { device: { $ne: 'plain' } }, { device: { $regex: '^with' } },
      { device: { $nin: ['plain'] } }, { $or: [{ device: 'plain' }, { isValid: false }] }]) {
      assert.equal(await daysRead(filter), every, JSON.stringify(filter));
    }
    await sameDeviceAnswers(whole);
    // Mixed: two days as a round-6 seal left them (devices NULL) are read
    // for every device filter; the others stay pruned.
    await admin.query('UPDATE ' + ns + '.devicestatus_days SET devices = NULL WHERE day = ANY($1::date[])', [[dayOf(7), dayOf(4)]]);
    assert.equal(await daysRead({ device: 'plain' }), 2);
    assert.equal(await daysRead({ device: 'with/slash' }), 3);
    assert.equal(await daysRead({ device: 'absent-device' }), 2);
    await sameDeviceAnswers(whole);
  });

  it('answers the Glooko checkpoint load and save from the days that hold a checkpoint only (fix A)', async function () {
    this.timeout(120000);
    for (const placed of [[], [30, 10]]) {
      const whole = await checkpointTenant(40, placed);
      for (const [name, filter] of Object.entries(checkpointShapes)) {
        const { result, work } = await checkpointPage(filter);
        assert.deepEqual(result.map(d => String(d._id)), expectedPage(whole, filter), name + ' ' + placed);
        // Red at the stopgap (e70d7da71): 10 statements and 40 days decompressed.
        assert(work.statements <= 1 + 2 * placed.length && work.bodies === placed.length, name + ' ' + placed + ' ' + JSON.stringify(work));
      }
      const { result, work } = await sealedWork(() => v1(r => r.count(fromMongo(checkpointShapes.load))));
      assert.equal(result, placed.length);
      assert.equal(work.bodies, placed.length);
    }
  });

  it('adds devices by forward migration to a round-6 database: its sealed days keep NULL and are read, and a rewrite or a new seal fills it', async function () {
    const old = ns + '_r6', oldKeys = old + '_keys';
    const released = require('../migrations/released/round6-baseline.json').catalogues['postgres-devicestatus-socket-order-v1.json'].map(m => m.name);
    const prefix = { ...catalogue, migrations: catalogue.migrations.filter(m => released.includes(m.name)) };
    assert.deepEqual(catalogue.migrations.map(m => m.name).filter(name => !released.includes(name)), ['0104_devicestatus_days_devices']);
    const at = age => iso(today - age * DAY + 3600000);
    const member = (age, device) => ({ _id: oid('r6-' + age + '-' + device), created_at: at(age), device, srvModified: today - age * DAY });
    try {
      await run('up', { namespace: oldKeys, direct: true, connectionString: uri, catalogue: keysCatalogue });
      await run('up', { namespace: old, storageKeysNamespace: oldKeys, direct: true, connectionString: uri, catalogue: prefix });
      // A day sealed as the round-6 code wrote it (no devices column).
      const sealed = days.encode([member(20, CHECKPOINT), member(20, 'openaps://synthetic')].map((d, i) => ({ text: JSON.stringify(encodeDocument(d).doc), resend_order: i + 1 })));
      await withTenant(admin, A, async () => {
        await admin.query('SELECT ' + oldKeys + '.ensure_storage_tenant_key()');
        await admin.query('INSERT INTO ' + old + '.devicestatus_days (tenant,day,body,ids,identifiers,max_srv_modified,min_srv_modified,count) VALUES ((SELECT ' +
          oldKeys + '.storage_tenant_key()),$1::date,$2,$3::bytea[],$4::text[],$5,$6,$7)',
        [at(20).slice(0, 10), sealed.body, sealed.ids, sealed.identifiers, sealed.maxSrvModified, sealed.minSrvModified, sealed.count]);
      });
      await run('up', { namespace: old, storageKeysNamespace: oldKeys, direct: true, connectionString: uri, catalogue });
      const devices = async () => (await admin.query('SELECT day::text AS day, devices FROM ' + old + '.devicestatus_days ORDER BY day')).rows;
      assert.deepEqual(await devices(), [{ day: at(20).slice(0, 10), devices: null }]);
      const store = () => days.create({ connection: admin, namespace: old });
      const load = () => withTenant(admin, A, () => store().candidates(fromMongo(checkpointShapes.load), { sort: { created_at: -1 }, limit: 100 }));
      assert.deepEqual((await load()).map(m => String(m.doc._id)), [String(member(20, CHECKPOINT)._id)]);
      // A new sealed day and a late arrival on the old one: both rows carry devices.
      await withTenant(admin, A, async () => {
        for (const d of [member(12, 'openaps://synthetic'), member(20, 'late')]) {
          const row = encodeDocument(d);
          await admin.query('INSERT INTO ' + old + '.devicestatus(tenant_id,id_kind,doc) VALUES ($1,$2,$3)', [A, row.id_kind, row.doc]);
        }
        await store().sealTenant();
      });
      assert.deepEqual(await devices(), [{ day: at(20).slice(0, 10), devices: ['late', CHECKPOINT, 'openaps://synthetic'] },
        { day: at(12).slice(0, 10), devices: ['openaps://synthetic'] }]);
      assert.deepEqual((await load()).map(m => String(m.doc._id)), [String(member(20, CHECKPOINT)._id)]);
    } finally {
      await admin.query('DROP SCHEMA IF EXISTS ' + old + ' CASCADE');
      await admin.query('DROP SCHEMA IF EXISTS ' + oldKeys + ' CASCADE');
    }
  });

  it('picks the earliest insertion for a first match in a sealed day, and the control shows why resend_order is kept', async function () {
    const key = { NSCLIENT_ID: 'pair', created_at: iso(today - 6 * DAY) };
    await insertHot(A, [{ ...key, _id: Z_FIRST }, { ...key, _id: A_SECOND }]);
    const first = () => read(A, r => r.findNatural(fromMongo({ NSCLIENT_ID: 'pair' }), { limit: 1, ...raw }, { resend: true })).then(d => d.map(x => x._id));
    assert.deepEqual(await first(), [Z_FIRST]);
    await sealTenant(A);
    assert.equal(await hotCount(A, oldDay(6)), 0);
    assert.deepEqual(await first(), [Z_FIRST]);
    // The socket port's first match resolves its target the same way.
    const socket = require('../lib/storage/postgres-collection-intent')({ connection: conn, table, logical: 'devicestatus', catalogue, source: 'socket', naturalOrder: true });
    assert.deepEqual((await scope.withTenant(A, () => socket.storage.findFirstMatch(fromMongo({ NSCLIENT_ID: 'pair' }), { v1: true, limit: 1, options: { normalize: false } }))).map(d => d._id), [Z_FIRST]);
    // Control: a sealed body that loses the members' insertion order picks the other one.
    const { rows } = await admin.query('SELECT body FROM ' + ns + '.devicestatus_days');
    const members = days.decode(rows[0].body).map((m, i, list) => ({ ...m, resend_order: String(list.length - i) }));
    await admin.query('UPDATE ' + ns + '.devicestatus_days SET body=$1', [days.encode(members).body]);
    assert.deepEqual(await first(), [A_SECOND]);
  });
  // Logical restore round trip (ported from the 0103 suite): export with
  // sealed days, restore into a fenced window, and seal again.
  const eligible = { _id: oid('old'), identifier: 'resend', created_at: iso(today - 9 * DAY + 3600000), srvCreated: 1700000000000, srvModified: 1700000000001,
    unknown: { null: null, values: [null, false, 0, {}] }, predictions: [1, 2, 3] };
  // The logical identity of every document, sealed or hot (stored order).
  const stored = async () => {
    const rows = [];
    for (const tenant of [A, B]) for (const doc of await all(tenant)) rows.push({ tenant_id: tenant, doc: require('../lib/storage/postgres-identity').encodeDocument(doc) });
    return rows;
  };

  for (const logical of [false, true]) it(logical
    ? 'restores first-match winners from a clock-bearing logical artifact after reversing live order'
    : 'exports a stable logical artifact, fences the sealer during restore and resumes with the same identities', async function () {
    const control=ns+'_control', owner=ns+'_owner', restorer=ns+'_restore', namespaces={devicestatus:ns};
    const key=require('../lib/tenant-registry/rules').lockKey(A);
    const maintenance=require('../lib/tenant-lifecycle/maintenance-window');
    const socketPorts = require('../lib/server/tenant-socket-order-port');
    const catalogues = [{ kind: 'devicestatus', candidate: catalogue, tables: ['devicestatus'] }];
    if (logical) {
      for (const kind of ['profile']) {
        namespaces[kind] = ns+'_'+kind;
        catalogues.push({ kind, candidate: socketPorts.catalogues[kind], tables: [kind] });
      }
      namespaces.clock = ns+'_clock';
      catalogues.push({ kind: 'clock', candidate: require('../migrations/candidates/postgres-write-clock-v1.json'), tables: ['tenant_write_clock'] });
    }
    const lifecycle = require('../lib/tenant-lifecycle').createLifecycle({ catalogues });
    async function firstMatch(kind) {
      const port = await socketPorts({ namespace: namespaces[kind], logical: kind, connection: exportConn });
      const key = { NSCLIENT_ID: 'pair' };
      return scope.withTenant(A, () => require('../lib/server/storage-reads').findOne(port.storage, key));
    }
    const password=randomBytes(18).toString('hex');
    const u=new URL(uri); u.username=restorer; u.password=password;
    let pool, window, exportConn;
    try {
      await run('up',{namespace:control,direct:true,connectionString:uri,catalogue:require('../lib/tenant-lifecycle/native-selection').catalogue()});
      await admin.query('CREATE ROLE '+owner+' NOLOGIN');
      await admin.query('ALTER SCHEMA '+control+' OWNER TO '+owner);
      for (const {tablename} of (await admin.query('SELECT tablename FROM pg_tables WHERE schemaname=$1',[control])).rows) {
        await admin.query('ALTER TABLE '+control+'.'+tablename+' OWNER TO '+owner);
      }
      await admin.query('ALTER FUNCTION '+control+'.tenant_lifecycle_backend_birth() OWNER TO '+owner);
      await admin.query(`CREATE ROLE ${restorer} LOGIN PASSWORD '${password}'`);
      await admin.query(`GRANT USAGE ON SCHEMA ${ns} TO ${restorer}`);
      await admin.query(`GRANT SELECT ON ${ns}.schema_migrations TO ${restorer}`);
      await grant(admin,{namespace:ns,domain:'devicestatus',role:restorer,mode:'restore',catalogue,storageKeysNamespace:keys});
      for (const entry of catalogues.slice(1)) {
        const namespace = namespaces[entry.kind];
        await run('up', { namespace, direct: true, connectionString: uri, catalogue: entry.candidate });
        await admin.query('GRANT USAGE ON SCHEMA '+namespace+' TO '+restorer);
        await admin.query('GRANT SELECT ON '+namespace+'.schema_migrations TO '+restorer);
        if (entry.kind === 'clock') {
          await admin.query('GRANT SELECT,UPDATE(last_stamp) ON '+namespace+'.tenant_write_clock TO '+restorer);
          await admin.query('INSERT INTO '+namespace+'.tenant_write_clock(tenant_id,last_stamp) VALUES($1,$2)', [A, Date.now()]);
        } else await grant(admin, { namespace, domain: entry.kind, role: restorer, mode: 'restore', catalogue: entry.candidate });
      }
      const pairKinds = logical ? ['profile', 'devicestatus'] : [];
      // Device-status ids are ObjectIds (record-identity-parity); the others keep string ids.
      const pairId = (kind, name) => kind === 'devicestatus' ? (name === 'z-first' ? Z_FIRST : A_SECOND).toHexString() : name;
      const chosenId = (kind, doc) => kind === 'devicestatus' ? (doc._id.toHexString() === Z_FIRST.toHexString() ? 'z-first' : 'a-second') : doc._id;
      async function putPair (ids) {
        for (const kind of pairKinds) {
          for (const id of ids) {
            const doc = { _id: pairId(kind, id), identifier: id,
              NSCLIENT_ID: 'pair', created_at: eligible.created_at,
              startDate: eligible.created_at, eventType: 'Note', store: { Synthetic: { dia: id === 'z-first' ? 3 : 9 } } };
            await withTenant(admin, A, () => admin.query('INSERT INTO '+namespaces[kind]+'.'+kind+"(tenant_id,id_kind,doc) VALUES($1,'string',$2)", [A, doc]));
          }
        }
      }
      await putPair(['z-first', 'a-second']);
      for (const statement of maintenance.operatorGrants({namespace:control,role:restorer})) await admin.query(statement);
      await admin.query(`GRANT SELECT,UPDATE(phase) ON ${control}.tenant_lifecycle_key_retention TO ${restorer}`);
      await admin.query(`INSERT INTO ${control}.tenant_lifecycle_windows(tenant_id,lock_key,phase,generation) VALUES($1,$2,'active',1)`,[A,key]);
      await admin.query(`INSERT INTO ${control}.tenant_lifecycle_restore_authority(tenant_id,role_oid,active) VALUES($1,$2::regrole::oid,true)`,[A,restorer]);
      const runSealer=()=>require('../scripts/seal-devicestatus').sealTenant({namespace:ns,lifecycleNamespace:control,tenant:A,connectionString:u.toString()});
      await insertHot(A,[{...eligible,_id:oid('restore'),identifier:'restore',srvCreated:8000000000000000}]);
      assert.equal(await runSealer(),logical ? 3 : 1);
      exportConn=await connect({connectionString:u.toString(),max:1});
      const artifact=await lifecycle.exportTenant(exportConn,{tenant:A,namespaces,sourceCommit:'8e43602ed292de993e48ee86e6ecd8ecda185667'});
      const before=await stored();
      const beforeRead=await all(A);
      assert.equal(await count('SELECT count(*) n FROM '+ns+'.devicestatus_rows r JOIN '+keys+'.storage_tenant_keys k ON k.tenant_key=r.tenant WHERE k.tenant_id=$1 AND r.day < now()::date - 3',[A]),0);
      for (const kind of pairKinds) {
        assert.equal(chosenId(kind, await firstMatch(kind)), 'z-first');
        if (kind === 'devicestatus') await mutate(A, w => w.deleteMany(fromMongo({ NSCLIENT_ID: 'pair' })));
        else await withTenant(admin, A, () => admin.query('DELETE FROM '+namespaces[kind]+'.'+kind+' WHERE doc->>$1=$2', ['NSCLIENT_ID', 'pair']));
      }
      await putPair(['a-second', 'z-first']);
      for (const kind of pairKinds) assert.equal(chosenId(kind, await firstMatch(kind)), 'a-second');
      pool=new (require('pg').Pool)({connectionString:u.toString(),max:1});
      window=maintenance.create({namespace:control,pool,locks:[{tenant:A,key}],drainTimeoutMs:8000});
      await window.withRestore(A,{artifactDigest:artifact.digest},async ({connection,maintenanceClaim})=>{
        await assert.rejects(runSealer(),{code:'LIFECYCLE_WINDOW_SUSPENDED'});
        if (logical) {
          // The scheduled job skips and reports a suspended tenant (round-6 D2).
          const job = require('../scripts/seal-devicestatus');
          const skipped = await job.sealAll({ ownerConnectionString: uri, connectionString: u.toString(), namespace: ns, lifecycleNamespace: control, all: true });
          assert.deepEqual([skipped.suspended, skipped.failed, skipped.sealed], [[A], [], 0]);
        }
        if (!logical) {
          await days.create({ connection, namespace: ns, transactional: true }).thawAll();
          await connection.query('DELETE FROM '+table+' WHERE tenant_id=$1',[A]);
        }
        await connection.query('DELETE FROM '+ns+'.tenant_seal_lock WHERE tenant_id=$1',[A]);
        return lifecycle.importArtifact(connection,artifact,{tenant:A,namespaces,ledgerNamespace:control,maintenanceClaim});
      });
      for (const kind of pairKinds) {
        const chosen = await firstMatch(kind);
        assert.equal(chosenId(kind, chosen), 'z-first');
        assert.equal(chosen.store.Synthetic.dia, 3);
      }
      assert.deepEqual(await stored(),before);
      assert.deepEqual(await all(A),beforeRead);
      assert.equal(await runSealer(),logical ? 3 : 1);
      assert.equal(await runSealer(),0);
      assert.deepEqual(await stored(),before);
      assert.deepEqual(await all(A),beforeRead);
    } finally {
      if(window) await window.close();
      if(pool) await pool.end();
      if(exportConn) await exportConn.end();
      for (const entry of catalogues.slice(1)) await admin.query('DROP SCHEMA IF EXISTS '+namespaces[entry.kind]+' CASCADE');
      await admin.query('DROP SCHEMA IF EXISTS '+control+' CASCADE');
      await admin.query('DROP OWNED BY '+restorer);
      await admin.query('DROP ROLE IF EXISTS '+restorer+', '+owner);
    }
  });
});
