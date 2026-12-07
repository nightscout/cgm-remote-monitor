'use strict';
// covers: lib/storage/lean-clinical-write.js, lib/storage/postgres-entries-write.js, lib/storage/postgres-filter.js

// S1 and S2 of the round-3 catalogue (resend-match-declared-typed-key,
// entries-key-collision-replies): entries keep one row per (tenant, date,
// type), written by one INSERT ... ON CONFLICT; a held key is merged into its
// holder; treatments resend reads probe (tenant, event_type, created_ms).
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { Client } = require('pg');
const { ObjectId } = require('mongodb');
const createWrite = require('../lib/storage/postgres-entries-write');
const connect = require('../lib/storage/postgres-connection');
const scope = require('../lib/storage/tenant-scope');
const keys = require('../lib/storage/lean-storage-keys');
const layout = require('../lib/storage/lean-clinical-layout');
const { fromMongo } = require('../lib/storage/filter');
const { run } = require('../lib/migrations/postgres');
const { optInSuite } = require('./support/opt-in');
const uri = process.env.NS_TEST_POSTGRES_ADMIN_URI;
const A = '11111111-1111-4111-8111-111111111111';
const DAY = 86400000;

optInSuite(!!uri, 'NS_TEST_POSTGRES_ADMIN_URI')('round-3 entries resend key', function () {
  this.timeout(120000);
  const ns = 'r3key_' + randomBytes(5).toString('hex');
  const kn = ns + '_keys', role = ns + '_app', clockNs = ns + '_clock';
  const lean = { namespace: ns, storageKeysNamespace: kn };
  let admin, conn, previousMode;
  const write = domain => createWrite({ connection: conn, table: ns + '.' + domain, lean, windowDomain: domain, naturalReplace: true, keyOrder: domain === 'treatments' });
  const tx = work => scope.withTenant(A, () => conn.transaction(work));
  const rows = async () => (await admin.query('SELECT object_id, date, extras FROM ' + ns + '.entries_rows ORDER BY date')).rows;

  before(async function () {
    assert.match(new URL(uri).pathname, /test/i);
    previousMode = scope.getTenancyMode();
    scope.setTenancyMode('multi');
    admin = new Client({ connectionString: uri });
    await admin.connect();
    await run('up', { namespace: kn, catalogue: keys.catalogue, direct: true, connectionString: uri });
    await run('up', { namespace: clockNs, catalogue: require('../migrations/candidates/postgres-write-clock-v1.json'), direct: true, connectionString: uri });
    await admin.query('CREATE SCHEMA ' + ns);
    const pw = randomBytes(18).toString('hex');
    await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${pw}'`);
    for (const sql of keys.grants({ namespace: kn, role, mode: 'writer' })) await admin.query(sql);
    await admin.query('GRANT USAGE ON SCHEMA ' + ns + ',' + clockNs + ' TO ' + role);
    await admin.query('GRANT SELECT,UPDATE(last_stamp,last_delete_stamp) ON ' + clockNs + '.tenant_write_clock TO ' + role);
    await admin.query('INSERT INTO ' + clockNs + '.tenant_write_clock (tenant_id,last_stamp) VALUES($1,$2)', [A, Date.now()]);
    for (const domain of ['entries', 'treatments']) {
      for (const sql of layout.build({ domain, ...lean })) await admin.query(sql);
      const cols = require('../lib/storage/lean-clinical-codec').columns[domain].filter(c => c !== '_id');
      await admin.query('GRANT SELECT ON ' + ns + '.' + domain + ' TO ' + role);
      await admin.query(`GRANT SELECT, DELETE, INSERT(tenant,object_id,${cols}), UPDATE(${cols}) ON ${ns}.${domain}_rows TO ${role}`);
    }
    await admin.query('GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ' + ns + ' TO ' + role);
    const u = new URL(uri); u.username = role; u.password = pw;
    conn = await connect({ connectionString: u.toString(), max: 3 });
  });
  after(async function () {
    if (conn) await conn.end();
    if (admin) {
      try {
        for (const schema of [ns, ns + '_ctl', kn, clockNs]) await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
        await admin.query('DROP ROLE IF EXISTS ' + role);
      } finally { await admin.end(); }
    }
    scope.setTenancyMode(previousMode);
  });
  afterEach(async () => { if (admin) await admin.query('DELETE FROM ' + ns + '.entries_rows'); });

  // A v1 / socket merge upsert on the declared key, as write-intent's entries plan sends it.
  const keyedOp = (date, type, fields, extra = {}) => ({
    filter: fromMongo({ date: { $eq: date }, type: { $eq: type }, ...extra }),
    doc: { date, type, ...fields }, setOnInsert: { _id: new ObjectId(), srvCreated: 5 },
    ...(Object.hasOwn(fields, 'isValid') ? {} : { unset: { isValid: '' } })
  });

  it('inserts a new key with one statement and merges a resend into the row that holds it', async function () {
    const t = Date.UTC(2026, 0, 1);
    const port = () => write('entries');
    const first = await tx(() => port().bulkUpsert([keyedOp(t, 'sgv', { sgv: 100, device: 'a' })], { mode: 'merge' }));
    assert.equal(first.upsertedCount, 1);
    const again = await tx(() => port().bulkUpsert([keyedOp(t, 'sgv', { sgv: 101 })], { mode: 'merge' }));
    assert.equal(again.upsertedCount, 0);
    assert.equal(again.matchedCount, 1);
    const stored = await rows();
    assert.equal(stored.length, 1, 'one row per (date, type)');
    const doc = (await tx(() => conn.query('SELECT doc FROM ' + ns + '.entries'))).rows[0].doc;
    assert.equal(doc.sgv, 101);
    assert.equal(doc.device, 'a', 'a field the resend leaves out is kept');
    assert.equal(doc._id, first.upsertedIds[0].toHexString(), 'the stored _id is kept');
    // Another type at the same date is another record.
    assert.equal((await tx(() => port().bulkUpsert([keyedOp(t, 'mbg', { mbg: 90 })], { mode: 'merge' }))).upsertedCount, 1);
    assert.equal((await rows()).length, 2);
  });

  it('revives a deleted holder of the key rather than storing a second row', async function () {
    const t = Date.UTC(2026, 0, 2);
    await tx(() => write('entries').bulkUpsert([keyedOp(t, 'sgv', { sgv: 100, isValid: false })], { mode: 'merge' }));
    // The hidden time-key rule adds isValid != false to the filter (softDeleted.visible).
    const op = keyedOp(t, 'sgv', { sgv: 102 }, { isValid: { $ne: false } });
    const result = await tx(() => write('entries').bulkUpsert([op], { mode: 'merge' }));
    assert.equal(result.upsertedCount, 0);
    const docs = (await tx(() => conn.query('SELECT doc FROM ' + ns + '.entries'))).rows.map(r => r.doc);
    assert.equal(docs.length, 1);
    assert.equal(docs[0].sgv, 102);
    assert.equal(docs[0].isValid, undefined, 'revived');
  });

  it('refuses an edit that moves a record onto another record\'s key with a 409-marked duplicate', async function () {
    const t = Date.UTC(2026, 0, 3);
    const ids = [new ObjectId(), new ObjectId()];
    await tx(() => write('entries').insertMany([{ _id: ids[0], date: t, type: 'sgv', sgv: 1 }, { _id: ids[1], date: t + 1, type: 'sgv', sgv: 2 }]));
    const error = await tx(() => write('entries').replaceFiltered(fromMongo({ _id: ids[1] }), { _id: ids[1], date: t, type: 'sgv', sgv: 2 })).then(() => null, e => e);
    assert(error, 'refused');
    assert.equal(error.code, 11000);
    assert.equal(error.status, 409);
    assert.deepEqual(error.keyPattern, { date: 1, type: 1 });
    // A plain insert landing on a held key is the same duplicate (the v3 and socket race retry reads it).
    const insert = await tx(() => write('entries').insertOne({ date: t, type: 'sgv', sgv: 3 })).then(() => null, e => e);
    assert.deepEqual(insert && insert.keyPattern, { date: 1, type: 1 });
  });

  it('keeps one row for a duplicate pair inserted concurrently at the storage layer, two on a non-unique index (red control)', async function () {
    // No write clock: two sessions insert the same (tenant, date, type) at once.
    async function race (schema) {
      const clients = [new Client({ connectionString: uri }), new Client({ connectionString: uri })];
      await Promise.all(clients.map(c => c.connect()));
      try {
        const sql = 'INSERT INTO ' + schema + '.entries_rows (tenant, object_id, date, type) VALUES ($1, $2, $3, $4)' +
          (schema === ns ? ' ON CONFLICT (tenant, date, type) DO NOTHING' : '');
        const tenant = (await admin.query('SELECT tenant_key FROM ' + kn + '.storage_tenant_keys WHERE tenant_id=$1', [A])).rows[0].tenant_key;
        const label = (await admin.query('SELECT label_key FROM ' + kn + ".storage_labels WHERE tenant_id=$1 AND kind='type' AND value='sgv'", [A])).rows[0].label_key;
        for (const c of clients) await c.query('BEGIN');
        const first = clients[0].query(sql, [tenant, Buffer.from(new ObjectId().toHexString(), 'hex'), 1e12, label]);
        await first;
        const second = clients[1].query(sql, [tenant, Buffer.from(new ObjectId().toHexString(), 'hex'), 1e12, label]);
        await new Promise(resolve => setTimeout(resolve, 200));
        await clients[0].query('COMMIT');
        await second;
        await clients[1].query('COMMIT');
        return Number((await admin.query('SELECT count(*) FROM ' + schema + '.entries_rows WHERE date = 1e12')).rows[0].count);
      } finally { await Promise.all(clients.map(c => c.end())); }
    }
    await tx(() => write('entries').insertOne({ date: 5, type: 'sgv' })); // tenant key and label exist
    assert.equal(await race(ns), 1, 'the unique key keeps one row');
    // Control: the same table with (tenant, date, type) not unique stores both.
    const ctl = ns + '_ctl';
    await admin.query('CREATE SCHEMA ' + ctl);
    await admin.query('CREATE TABLE ' + ctl + '.entries_rows (LIKE ' + ns + '.entries_rows INCLUDING DEFAULTS)');
    await admin.query('CREATE INDEX ON ' + ctl + '.entries_rows (tenant, date, type)');
    assert.equal(await race(ctl), 2, 'a non-unique index admits the duplicate');
  });

  it('probes the unique key for the resend at depth, and refuses to run without it (red control)', async function () {
    // 2,190 days of 5-minute readings would be 630,720 rows; 60 days (17,280) shows the shape.
    const days = 60, base = Date.UTC(2024, 0, 1);
    await tx(() => write('entries').insertOne({ date: base - DAY, type: 'sgv' }));
    await admin.query('INSERT INTO ' + ns + ".entries_rows (tenant, object_id, date, type) SELECT k.tenant_key, decode(lpad(to_hex(n), 24, '0'), 'hex'), $1::float8 + 300000::float8 * n, l.label_key" +
      ' FROM generate_series(1,' + days * 288 + ') n, ' + kn + '.storage_tenant_keys k, ' + kn + ".storage_labels l WHERE k.tenant_id=$2 AND l.tenant_id=$2 AND l.kind='type' AND l.value='sgv'", [base, A]);
    await admin.query('ANALYZE ' + ns + '.entries_rows');
    const seen = [];
    // The statements a resend of a held key issues.
    const t = base + 300000 * 777;
    const original = conn.query.bind(conn);
    conn.query = (text, values) => { if (typeof text === 'string' && /entries_rows/.test(text)) seen.push({ text, values }); return original(text, values); };
    try {
      await tx(() => write('entries').bulkUpsert([keyedOp(t, 'sgv', { sgv: 140 })], { mode: 'merge' }));
    } finally { conn.query = original; }
    const conflict = seen.find(s => /ON CONFLICT \(tenant, date, type\) DO NOTHING/.test(s.text));
    assert(conflict, 'one INSERT ... ON CONFLICT');
    const locked = seen.find(s => /FOR UPDATE/.test(s.text));
    assert(locked, 'the merge locks the holder');
    // The holder's lock reads the unique key, whatever the depth.
    const plan = await scope.withTenant(A, () => conn.transaction(async () => {
      const p = (await conn.query('EXPLAIN (ANALYZE, FORMAT JSON) ' + locked.text, locked.values)).rows[0]['QUERY PLAN'][0].Plan;
      throw Object.assign(new Error('rollback'), { plan: p });
    })).catch(e => e.plan);
    const nodes = []; (function walk (n) { nodes.push(n); (n.Plans || []).forEach(walk); })(plan);
    const scans = nodes.filter(n => n['Relation Name'] === 'entries_rows');
    assert(scans.length && scans.every(n => n['Index Name'] === 'entries_tenant_date_type'), JSON.stringify(scans.map(n => n['Index Name'] || n['Node Type'])));
    assert(scans.reduce((s, n) => s + n['Actual Rows'] * n['Actual Loops'] + (n['Rows Removed by Filter'] || 0), 0) <= 2);
    // Control: without the unique index the keyed insert has no arbiter and is refused.
    await admin.query('BEGIN');
    let error = null;
    try {
      await admin.query('DROP INDEX ' + ns + '.entries_tenant_date_type');
      await admin.query("SELECT set_config('app.current_tenant_id', $1, true)", [A]);
      await admin.query(conflict.text, conflict.values);
    } catch (e) { error = e; } finally { await admin.query('ROLLBACK'); }
    assert(error && /no unique or exclusion constraint/.test(error.message), error && error.message);
  });

  it('probes (tenant, event_type, created_ms) for a treatment resend and keeps two same-time carb entries (BF-121)', async function () {
    const at = '2026-01-04T12:00:00.000Z';
    const port = () => write('treatments');
    const carbs = [{ created_at: at, eventType: 'Carb Correction', carbs: 10 }, { created_at: at, eventType: 'Carb Correction', carbs: 20 }];
    for (const doc of carbs) {
      // treatment-fallback-key with amounts: the second differs in carbs, so it is stored.
      const filter = fromMongo(require('../lib/server/treatment-fallback-key').fallbackQuery(doc, at, { withAmounts: true, clientIds: require('../lib/storage/postgres-write-rules').clientIds() }));
      await tx(() => port().replaceFiltered(filter, { ...doc }, { upsert: true }));
    }
    const stored = (await tx(() => conn.query('SELECT doc FROM ' + ns + '.treatments'))).rows;
    assert.equal(stored.length, 2, 'both carb entries are stored');
    // The resend read seeks the declared key's index.
    const { compileLeanSeek, Params } = require('../lib/storage/postgres-filter');
    const params = new Params();
    const seek = compileLeanSeek(fromMongo({ created_at: at, eventType: 'Carb Correction', carbs: 10 }), params, { leanDomain: 'treatments', storageKeysNamespace: kn });
    assert.match(seek, /r\.event_type = /);
    assert.match(seek, /r\.created_ms = /);
    // Control: without the storage-keys namespace the seek names the time only.
    assert.doesNotMatch(compileLeanSeek(fromMongo({ created_at: at, eventType: 'Carb Correction' }), new Params(), { leanDomain: 'treatments' }), /event_type/);
  });
});
