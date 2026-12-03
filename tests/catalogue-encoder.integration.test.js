'use strict';
// covers: lib/storage/catalogue-encoder.js

// S0-encoder: rows the fixture builder and the archive import load directly
// read back through the product's views as the documents encoded, and obey the
// unique keys the encoder publishes.
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { Client } = require('pg');
const { ObjectId } = require('mongodb');
const encoder = require('../lib/storage/catalogue-encoder');
const layout = require('../lib/storage/lean-clinical-layout');
const keys = require('../lib/storage/lean-storage-keys');
const { run } = require('../lib/migrations/postgres');
const { optInSuite } = require('./support/opt-in');
const catalogue = require('../migrations/candidates/postgres-devicestatus-socket-order-v1.json');

const uri = process.env.NS_TEST_POSTGRES_ADMIN_URI;
const A = '11111111-1111-4111-8111-111111111111';

describe('catalogue encoder shape', function () {
  it('publishes a heap, columns and encode per collection, a version and the unique keys', function () {
    assert.deepEqual(Object.keys(encoder.heaps).sort(), ['devicestatus', 'devicestatus_days', 'entries', 'treatments']);
    for (const h of Object.values(encoder.heaps)) {
      assert.equal(typeof h.encode, 'function');
      assert(Array.isArray(h.columns) && h.columns[0] === 'tenant');
      assert.ok(encoder.UNIQUE_KEYS[h.table], h.table);
    }
    assert.match(encoder.VERSION, /^[0-9a-f]{16}$/);
    assert.throws(() => encoder.heaps.entries.encode({ _id: 'custom', date: 1, type: 'sgv' }, { tenantKey: 1, label: () => 1 }), { code: 'IDENTITY_UNSUPPORTED' });
    assert.throws(() => encoder.heaps.devicestatus.encode({ _id: new ObjectId(), created_at: '2026-01-01T00:00:00.5Z' }, { tenantKey: 1 }), /canonical created_at/);
  });
});

optInSuite(!!uri, 'NS_TEST_POSTGRES_ADMIN_URI')('catalogue encoder against the catalogue', function () {
  this.timeout(60000);
  const ns = 'enc_' + randomBytes(5).toString('hex'), kn = ns + '_keys', ds = ns + '_ds';
  let admin, tenantKey;
  const labelKeys = new Map();
  const label = (kind, value) => labelKeys.get(kind + '\0' + value);

  before(async function () {
    assert.match(new URL(uri).pathname, /test/i);
    admin = new Client({ connectionString: uri });
    await admin.connect();
    await run('up', { namespace: kn, catalogue: keys.catalogue, direct: true, connectionString: uri });
    await admin.query('CREATE SCHEMA ' + ns);
    for (const domain of ['entries', 'treatments']) for (const sql of layout.build({ domain, namespace: ns, storageKeysNamespace: kn })) await admin.query(sql);
    await run('up', { namespace: ds, storageKeysNamespace: kn, direct: true, connectionString: uri, catalogue });
    // The builder allocates the tenant key and labels itself, as here.
    tenantKey = (await admin.query('INSERT INTO ' + kn + '.storage_tenant_keys (tenant_id) VALUES ($1) RETURNING tenant_key', [A])).rows[0].tenant_key;
    for (const [kind, value] of [['type', 'sgv'], ['device', 'xDrip'], ['direction', 'Flat'], ['eventType', 'Meal Bolus'], ['enteredBy', 'loop']]) {
      const r = await admin.query('INSERT INTO ' + kn + '.storage_labels (tenant_id, kind, value) VALUES ($1,$2,$3) RETURNING label_key', [A, kind, value]);
      labelKeys.set(kind + '\0' + value, r.rows[0].label_key);
    }
  });
  after(async function () {
    if (!admin) return;
    for (const schema of [ns, ds, kn]) await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await admin.end();
  });

  async function load (name, ns_, values) {
    const h = encoder.heaps[name];
    const sql = 'INSERT INTO ' + h.heap(ns_) + ' (' + h.columns.join(',') + ') VALUES (' + h.columns.map((c, i) => '$' + (i + 1)).join(',') + ')';
    return admin.query(sql, values.map(v => v !== null && typeof v === 'object' && !Buffer.isBuffer(v) && !Array.isArray(v) ? JSON.stringify(v) : v));
  }
  const view = async (sql, params) => {
    await admin.query('BEGIN');
    try {
      await admin.query("SELECT set_config('app.current_tenant_id',$1,true)", [A]);
      return (await admin.query(sql, params)).rows;
    } finally { await admin.query('ROLLBACK'); }
  };

  it('loads entries and treatments rows that read back as the documents, fractional dates included', async function () {
    const at = Date.UTC(2026, 0, 1, 10);
    const entries = [
      { _id: new ObjectId(), date: at, dateString: new Date(at).toISOString(), sysTime: new Date(at).toISOString(), type: 'sgv', sgv: 120, direction: 'Flat', device: 'xDrip', srvModified: at + 5, srvCreated: at + 5, noise: 1 },
      { _id: new ObjectId().toHexString(), date: at + 300000.25, type: 'sgv', sgv: 121, utcOffset: 0 }
    ];
    for (const doc of entries) await load('entries', ns, encoder.heaps.entries.encode(doc, { tenantKey, label }));
    const read = await view('SELECT doc FROM ' + ns + '.entries ORDER BY date');
    assert.deepEqual(read.map(r => r.doc), entries.map(d => ({ ...d, _id: String(d._id) })));
    const treatment = { _id: new ObjectId(), created_at: '2026-01-01T10:00:00.000Z', eventType: 'Meal Bolus', enteredBy: 'loop', insulin: 1.25, carbs: 30, srvModified: at, srvCreated: at - 1 };
    await load('treatments', ns, encoder.heaps.treatments.encode(treatment, { tenantKey, label }));
    assert.deepEqual((await view('SELECT doc FROM ' + ns + '.treatments')).map(r => r.doc), [{ ...treatment, _id: String(treatment._id) }]);
    // The published unique key holds: a second entry at the same (date, type) is refused.
    const twin = encoder.heaps.entries.encode({ _id: new ObjectId(), date: at, type: 'sgv' }, { tenantKey, label });
    await assert.rejects(load('entries', ns, twin), e => e.constraint === 'entries_tenant_date_type');
  });

  it('loads hot device-status rows into their day and sealed days the product decodes', async function () {
    const docs = [0, 1, 2].map(i => ({ _id: new ObjectId(), created_at: new Date(Date.UTC(2026, 0, 2 + (i === 2 ? 1 : 0), i)).toISOString(), device: 'loop', identifier: 'ds-' + i, srvModified: 1000 + i }));
    for (const doc of docs.slice(0, 2)) await load('devicestatus', ds, encoder.heaps.devicestatus.encode(doc, { tenantKey }));
    const hot = await admin.query('SELECT day::text, encode(object_id,\'hex\') AS id FROM ' + ds + '.devicestatus_rows ORDER BY created_at');
    assert.deepEqual(hot.rows, docs.slice(0, 2).map(d => ({ day: '2026-01-02', id: d._id.toHexString() })));
    const sealed = encoder.heaps.devicestatus_days.encode([{ doc: docs[2], resend_order: 7 }], { tenantKey, day: '2026-01-03' });
    // A member outside its day is refused.
    assert.throws(() => encoder.heaps.devicestatus_days.encode([{ doc: docs[2], resend_order: 7 }], { tenantKey, day: '2026-01-02' }), /outside its day/);
    await load('devicestatus_days', ds, sealed);
    const row = (await admin.query('SELECT body, identifiers, count FROM ' + ds + '.devicestatus_days')).rows[0];
    const members = require('../lib/storage/devicestatus-days').decode(row.body);
    assert.deepEqual(JSON.parse(members[0].text), { ...docs[2], _id: docs[2]._id.toHexString() });
    assert.deepEqual(row.identifiers, ['ds-2']);
    assert.equal(row.count, 1);
  });
});
