'use strict';
// covers: lib/storage/lean-clinical-layout.js
// covers: lib/storage/devicestatus-sealing.js
// covers: lib/storage/postgres-follower-window.js

// Round-3 catalogue: each removal or constraint with the control that fails
// when it is broken (record-identity-parity, id-kind-number-removed,
// entries-date-always-present, devicestatus-created-at-canonical,
// devicestatus-identity-day-bound).
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { Client } = require('pg');
const { ObjectId } = require('mongodb');
const layout = require('../lib/storage/lean-clinical-layout');
const keys = require('../lib/storage/lean-storage-keys');
const { run } = require('../lib/migrations/postgres');
const { withTenant } = require('./fixtures/tenant-insertion-grants');
const { optInSuite } = require('./support/opt-in');
const catalogue = require('../migrations/candidates/postgres-devicestatus-socket-order-v1.json');

const uri = process.env.NS_TEST_POSTGRES_ADMIN_URI;
const A = '11111111-1111-4111-8111-111111111111';
const DAY = 86400000;
const today = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate());
const iso = ms => new Date(ms).toISOString();

optInSuite(!!uri, 'NS_TEST_POSTGRES_ADMIN_URI')('round-3 catalogue controls', function () {
  this.timeout(60000);
  const ns = 'r3_' + randomBytes(5).toString('hex'), kn = ns + '_keys', ds = ns + '_ds';
  let admin;
  const inTenant = fn => withTenant(admin, A, fn);
  const plan = async sql => JSON.stringify((await admin.query('EXPLAIN (FORMAT JSON, COSTS OFF) ' + sql)).rows[0]['QUERY PLAN']);

  before(async function () {
    assert.match(new URL(uri).pathname, /test/i);
    admin = new Client({ connectionString: uri });
    await admin.connect();
    await run('up', { namespace: kn, catalogue: keys.catalogue, direct: true, connectionString: uri });
    await admin.query('CREATE SCHEMA ' + ns);
    for (const domain of ['entries', 'treatments']) {
      for (const sql of layout.build({ domain, namespace: ns, storageKeysNamespace: kn })) await admin.query(sql);
    }
    await run('up', { namespace: ds, storageKeysNamespace: kn, direct: true, connectionString: uri, catalogue });
    await inTenant(() => admin.query('SELECT ' + kn + '.ensure_storage_tenant_key()'));
  });
  after(async function () {
    if (!admin) return;
    for (const schema of [ns, ds, kn]) await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await admin.end();
  });

  it('keys lean rows by exactly twelve bytes: a tagged or string key is refused by the constraint', async function () {
    for (const domain of ['entries', 'treatments']) {
      const insert = id => inTenant(() => admin.query('INSERT INTO ' + ns + '.' + domain + '_rows (object_id' +
        (domain === 'entries' ? ',date) VALUES ($1,$2)' : ') VALUES ($1)'), domain === 'entries' ? [id, today] : [id]));
      await insert(Buffer.from(new ObjectId().toHexString(), 'hex'));
      // The round-2 tagged forms: tag 1 + ObjectId, tag 0 + text, tag 2 + number.
      for (const id of [Buffer.concat([Buffer.from([1]), Buffer.alloc(12)]), Buffer.from('\x00custom'), Buffer.from('\x027')]) {
        await assert.rejects(insert(id), /check constraint/);
      }
    }
  });

  it('stores no entry without a date', async function () {
    await assert.rejects(inTenant(() => admin.query('INSERT INTO ' + ns + '.entries_rows (object_id) VALUES ($1)',
      [Buffer.from(new ObjectId().toHexString(), 'hex')])), /null value in column "date"/);
    const indexes = (await admin.query("SELECT indexname FROM pg_indexes WHERE schemaname=$1 AND tablename='entries_rows' ORDER BY 1", [ns])).rows.map(r => r.indexname);
    assert.deepEqual(indexes, ['entries_identifier_unique', 'entries_rows_pkey', 'entries_tenant_date_type', 'entries_tenant_history']);
  });

  it('refuses a device-status _id that is not ObjectId hex, and a created_at that is not canonical', async function () {
    const write = doc => inTenant(() => admin.query('INSERT INTO ' + ds + ".devicestatus (tenant_id,id_kind,doc) VALUES ($1,'objectid',$2)", [A, doc]));
    const at = iso(today);
    await write({ _id: new ObjectId().toHexString(), created_at: at });
    for (const _id of ['custom', '7', 7, 'ABCDEF0123456789ABCDEF01']) {
      await assert.rejects(write({ _id, created_at: at }), /IDENTITY_UNSUPPORTED/);
    }
    for (const created_at of ['2026-01-01T00:00:00Z', '2026-01-01T00:00:00.5Z', '2026-01-01T01:00:00.000+01:00', 1767225600000]) {
      await assert.rejects(write({ _id: new ObjectId().toHexString(), created_at }), /devicestatus_created_at_canonical|null value/);
    }
    await assert.rejects(write({ _id: new ObjectId().toHexString() }), /null value/);
    // The physical row keeps neither the uuid, the kind nor the text _id.
    const physical = (await admin.query("SELECT array_agg(attname::text ORDER BY attnum) AS cols FROM pg_attribute WHERE attrelid=$1::regclass AND attnum>0 AND NOT attisdropped",
      [ds + '.devicestatus_rows'])).rows[0].cols;
    assert.deepEqual(physical, ['tenant', 'doc', 'object_id', 'created_at', 'device', 'date', 'identifier', 'srvModified', 'isValid', 'resend_order', 'day']);
    const indexes = (await admin.query("SELECT indexname FROM pg_indexes WHERE schemaname=$1 AND tablename='devicestatus_rows' ORDER BY 1", [ds])).rows.map(r => r.indexname);
    assert.deepEqual(indexes, ['devicestatus_identifier_unique', 'devicestatus_pkey', 'devicestatus_tenant_created_identifier_date', 'devicestatus_tenant_modified']);
  });

  it('reads a device-status _id and a follower window through indexes, not a tenant scan', async function () {
    const docs = [];
    for (let i = 0; i < 2000; i++) docs.push({ _id: new ObjectId().toHexString(), created_at: iso(today - (i % 3) * DAY + i * 1000), device: 'synthetic' });
    await inTenant(async () => {
      for (const doc of docs) await admin.query('INSERT INTO ' + ds + ".devicestatus (tenant_id,id_kind,doc) VALUES ($1,'objectid',$2)", [A, doc]);
    });
    await admin.query('ANALYZE ' + ds + '.devicestatus_rows');
    const { compileFilter, Params, indexedColumns } = require('../lib/storage/postgres-filter');
    const { fromMongo } = require('../lib/storage/filter');
    const params = new Params();
    const where = compileFilter(fromMongo({ _id: new ObjectId(docs[7]._id) }), params, { columns: indexedColumns(ds + '.devicestatus', { objectKeyed: true }) });
    // Control: the document-layout catalogue of the same table name keeps the text _id.
    assert.doesNotMatch(compileFilter(fromMongo({ _id: new ObjectId(docs[7]._id) }), new Params(), { columns: indexedColumns(ds + '.devicestatus') }), /object_id/);
    assert.match(where, /^object_id = \$1::bytea$/);
    // Control: the document-table form (id_kind and the text _id) is not served by the primary key.
    const byId = await plan("SELECT doc FROM " + ds + ".devicestatus WHERE object_id = decode('" + docs[7]._id + "','hex')");
    assert.match(byId, /devicestatus_rows_\w*pkey|devicestatus_pkey|Index/);
    const byText = await plan("SELECT doc FROM " + ds + ".devicestatus WHERE id_kind='objectid' AND \"_id\" = '" + docs[7]._id + "'");
    assert.doesNotMatch(byText, /Index Cond[^}]*object_id/);
    // The follower window is a created_at range the created index can serve
    // (at this size a scan is cheaper; the scan audit measures the choice at depth).
    await admin.query('SET enable_seqscan = off');
    // The admin bypasses row security; the tenant predicate stands in for the policy's.
    const key = (await admin.query('SELECT tenant_key FROM ' + kn + '.storage_tenant_keys WHERE tenant_id=$1', [A])).rows[0].tenant_key;
    const window = await plan("SELECT doc FROM " + ds + ".devicestatus_rows WHERE tenant = " + key + " AND created_at BETWEEN '" + iso(today - 3600000) + "' AND '" + iso(today) +
      "' AND \"isValid\" IS NOT FALSE ORDER BY created_at DESC FETCH FIRST 10 ROWS WITH TIES");
    await admin.query('RESET enable_seqscan');
    assert.match(window, /devicestatus_rows_\w*created_at\w*/);
    assert.doesNotMatch(window, /"Sort"/);
  });
});
