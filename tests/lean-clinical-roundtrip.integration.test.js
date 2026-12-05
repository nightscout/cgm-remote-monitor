'use strict';

// Document round-trip gate (C3(3), C3(4); round 4, S4b): every stored entries
// and treatments row rebuilt in Node from its physical row and the tenant's
// label map equals the document that was written, equals the round-3 SQL view
// rebuild of the same row, and is sized by the physical byte expression the
// evaluator's admission uses exactly as the view's document text. Zero
// mismatches is the gate. NS_ROUNDTRIP_CORPUS may name an NDJSON file of
// {"collection": "entries"|"treatments", "doc": {...}} lines (synthetic data
// only) to add to the built-in corpus.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { randomBytes, createHash } = require('node:crypto');
const { Client } = require('pg');
const { ObjectId } = require('mongodb');
const codec = require('../lib/storage/lean-clinical-codec');
const layout = require('../lib/storage/lean-clinical-layout');
const keys = require('../lib/storage/lean-storage-keys');
const leanDecode = require('../lib/storage/lean-clinical-decode');
const { decodeDocument } = require('../lib/storage/postgres-identity');
const { run } = require('../lib/migrations/postgres');
const { optInSuite } = require('./support/opt-in');
const patterns = require('./fixtures/client-replay-patterns');

const uri = process.env.NS_TEST_POSTGRES_ADMIN_URI;
const oid = name => new ObjectId(createHash('sha1').update(String(name)).digest('hex').slice(0, 24));

// The corpus: the round-3 edge shapes of the lean layout suite, the
// source-derived client patterns, and ordinary uploader documents (xDrip+,
// Loop, AAPS, Trio shapes; synthetic values).
function corpus () {
  const iso = '2026-01-01T00:00:00.000Z', ms = Date.parse(iso);
  const docs = {
    entries: [{ date: ms, dateString: iso, sysTime: iso, sgv: 100, srvModified: ms, isValid: false },
      { date: ms, dateString: '2026-01-01T01:00:00+01:00', sysTime: '2026-01-01T00:00:00.5Z', mbg: 7.5 },
      { date: ms + 0.5, dateString: iso, sgv: 1000000, created_at: iso, isValid: true },
      { dateString: iso, sysTime: 'not a date', srvModified: 1.5 },
      { date: ms, dateString: new Date(ms + 999).toISOString(), sysTime: new Date(ms - 250).toISOString(), sgv: 99 },
      { date: ms + 1000, type: 'sgv', sysTime: new Date(ms + 1500).toISOString() },
      { date: ms, type: 'sgv', device: 'café ☃', direction: 'Flat', srvCreated: ms, srvModified: ms, utcOffset: -300,
        notes: 'q"\n\u0001', nested: { b: [1, { c: null }], a: null }, empty: {}, n: -0.000001 }],
    treatments: [{ created_at: iso, date: ms, timestamp: iso, duration: 30, isValid: false },
      { created_at: '2026-01-01T00:00:00.001Z', date: ms + 1, duration: 'x' },
      { date: 12.5 }, { created_at: ms }, { created_at: '+275760-09-13T00:00:00.000Z' },
      { isValid: true, srvModified: 2.5 }, {},
      { created_at: iso, date: ms, timestamp: iso, eventType: 'Meal Bolus', enteredBy: 'x', insulin: 0.1, carbs: 1e21, rate: 1e-7,
        absolute: 2, srvCreated: ms + 1, srvModified: ms + 2, identifier: 'id' }]
  };
  for (let t = 0; t < 3; t++) {
    const { entries, treatments } = patterns.documents(t);
    docs.entries.push(...entries.map(doc => ({ ...doc, date: doc.date + t * 600000 })));
    docs.treatments.push(...treatments.map(doc => ({ ...doc, carbs: doc.carbs + 0.5 * t })));
  }
  for (let i = 0; i < 48; i++) {
    const date = ms + 86400000 + i * 300000, text = new Date(date).toISOString();
    docs.entries.push({ date, dateString: text, sysTime: text, type: 'sgv', sgv: 90 + (i * 7) % 120,
      direction: ['Flat', 'FortyFiveUp', 'SingleDown', 'NOT COMPUTABLE'][i % 4], device: i % 2 ? 'xDrip-DexcomG6' : 'AndroidAPS-DexcomG7',
      noise: 1, filtered: 120000 + i, unfiltered: 121000 + i, rssi: 100, utcOffset: 60, srvModified: date + 2000, srvCreated: date + 2000,
      identifier: 'entry-' + i, ...(i % 5 === 0 ? { isValid: true } : {}) });
    if (i % 12 === 0) {
      docs.entries.push({ date: date + 1, dateString: text, type: 'mbg', mbg: 101 + i, device: 'xDrip-BluetoothWixel' });
      docs.entries.push({ date: date + 2, dateString: text, type: 'cal', slope: 850.5, intercept: 31000, scale: 1, device: 'xDrip-DexcomG6' });
    }
    const t = { created_at: text, srvModified: date + 3000, srvCreated: date + 3000, utcOffset: 0 };
    if (i % 3 === 0) docs.treatments.push({ ...t, eventType: 'Correction Bolus', insulin: 0.35 + i / 100, enteredBy: 'AndroidAPS',
      isSMB: true, type: 'SMB', pumpId: 4100 + i, pumpType: 'OMNIPOD_DASH', pumpSerial: 'synthetic', date, identifier: 'aaps-' + i });
    if (i % 3 === 1) docs.treatments.push({ ...t, eventType: 'Temp Basal', rate: 0.8, absolute: 0.8, duration: 30,
      durationInMilliseconds: 1800000, enteredBy: 'loop://synthetic', syncIdentifier: 'loop-' + i, automatic: true, temp: 'absolute', timestamp: text });
    if (i % 3 === 2) docs.treatments.push({ ...t, eventType: 'Carb Correction', carbs: 12, absorptionTime: 180, enteredBy: 'Trio',
      foodType: '🍕', notes: '', insulin: null, date });
    if (i % 16 === 0) docs.treatments.push({ ...t, eventType: 'Profile Switch', profile: 'Default', percentage: 100, timeshift: 0,
      duration: 0, profileJson: '{"dia":5}', enteredBy: 'AndroidAPS', isValid: false });
  }
  if (process.env.NS_ROUNDTRIP_CORPUS) {
    for (const line of fs.readFileSync(process.env.NS_ROUNDTRIP_CORPUS, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const { collection, doc } = JSON.parse(line);
      if (!Object.hasOwn(docs, collection)) throw new TypeError('corpus collection must be entries or treatments');
      docs[collection].push(doc);
    }
  }
  return docs;
}

optInSuite(!!uri, 'disposable NS_TEST_POSTGRES_ADMIN_URI')('lean clinical document round-trip gate', function () {
  this.timeout(60000);
  const ns = 'rt_' + randomBytes(8).toString('hex'), kn = ns + '_keys', role = ns + '_reader';
  const opts = domain => ({ domain, namespace: ns, storageKeysNamespace: kn });
  const f = keys.functions(kn);
  const tenants = ['66666666-6666-4666-8666-666666666661', '66666666-6666-4666-8666-666666666662'];
  let admin, connection;

  before(async function () {
    assert.match(new URL(uri).pathname, /test/i);
    admin = new Client({ connectionString: uri });
    await admin.connect();
    await run('up', { namespace: kn, catalogue: keys.catalogue, direct: true, connectionString: uri });
    await admin.query('CREATE SCHEMA ' + ns);
    for (const domain of ['entries', 'treatments']) for (const sql of layout.build(opts(domain))) await admin.query(sql);
    const password = randomBytes(24).toString('hex');
    await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
    for (const sql of keys.grants({ namespace: kn, role, mode: 'writer' })) await admin.query(sql);
    await admin.query('GRANT USAGE ON SCHEMA ' + ns + ' TO ' + role);
    await admin.query('GRANT SELECT ON ALL TABLES IN SCHEMA ' + ns + ' TO ' + role);
    await admin.query('GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ' + ns + ' TO ' + role);
    await admin.query('GRANT INSERT ON ' + ns + '.entries_rows,' + ns + '.treatments_rows TO ' + role);
    const url = new URL(uri); url.username = role; url.password = password;
    connection = new Client({ connectionString: url.toString() });
    await connection.connect();
  });
  after(async function () {
    if (connection) await connection.end();
    if (admin) {
      try {
        await admin.query('DROP SCHEMA IF EXISTS ' + ns + ' CASCADE');
        await admin.query('DROP SCHEMA IF EXISTS ' + kn + ' CASCADE');
        await admin.query('DROP ROLE IF EXISTS ' + role);
      } finally { await admin.end(); }
    }
  });

  async function bound (tenant, work) {
    await connection.query('BEGIN');
    try {
      await connection.query("SELECT set_config('app.current_tenant_id',$1,true)", [tenant]);
      const value = await work();
      await connection.query('COMMIT');
      return value;
    } catch (error) { await connection.query('ROLLBACK'); throw error; }
  }
  async function insert (domain, doc) {
    const row = codec.encode(domain, doc);
    const cols = codec.columns[domain], labels = layout.labels[domain];
    const values = cols.map((col, i) => Object.hasOwn(labels, col)
      ? f.internLabel + "('" + labels[col] + "',$" + (i + 1) + ')' : '$' + (i + 1));
    await connection.query('SELECT ' + f.ensureTenantKey + '()');
    await connection.query('INSERT INTO ' + ns + '.' + domain + '_rows (' + cols.map(c => c === '_id' ? 'object_id' : c).join(',') +
      ') VALUES (' + values.join(',') + ')', cols.map(col => row[col]));
  }

  it('rebuilds every stored document in Node exactly as written and as the round-3 view did', async function () {
    const docs = corpus();
    const report = {};
    for (const domain of ['entries', 'treatments']) {
      const written = new Map();
      let mismatches = 0, refused = 0;
      const mismatch = (detail) => { mismatches++; if (mismatches <= 5) console.log('ROUNDTRIP_MISMATCH ' + JSON.stringify(detail)); };
      for (const [t, tenant] of tenants.entries()) {
        // The second tenant interns the same label texts in another order, so its keys differ.
        const list = t ? docs[domain].slice().reverse() : docs[domain];
        await bound(tenant, async () => {
          for (const [i, doc] of list.entries()) {
            const document = { _id: oid(domain + '-' + t + '-' + i), ...doc };
            try { codec.encode(domain, document); } catch (error) {
              if (!error.unsupported) throw error;
              refused++; continue; // the writer refuses it before storage (entries-date-always-present, canonical-date-text)
            }
            await insert(domain, document);
            // C4(4) entries-date-always-present: an undated entry is stored with
            // the instant of its sysTime, else its dateString.
            const stored = domain === 'entries' && document.date === undefined
              ? { ...document, date: codec.decodeStored('entries', codec.encode('entries', document)).doc.date } : document;
            written.set(tenant + ':' + document._id.toHexString(), stored);
          }
        });
      }
      const bytes = layout.documentBytesSql(opts(domain));
      for (const tenant of tenants) {
        await bound(tenant, async () => {
          const query = (text, values) => connection.query(text, values);
          const physical = (await query('SELECT r.* FROM ' + ns + '.' + domain + '_rows r WHERE ' + leanDecode.tenantPredicate(kn))).rows;
          const labels = await leanDecode.loadLabels(query, kn);
          const view = new Map((await query('SELECT id_kind, doc, octet_length(doc::text) AS bytes FROM ' + ns + '.' + domain)).rows
            .map(row => [row.doc._id, row]));
          const sized = new Map((await query('SELECT encode(lean_object_id, \'hex\') AS id, ' + bytes + ' AS bytes FROM (' +
            layout.physicalRelation(opts(domain)) + ') p')).rows.map(row => [row.id, row.bytes]));
          assert.equal(view.size, physical.length);
          for (const row of physical) {
            const node = leanDecode.decode(domain, row, labels);
            const id = node._id.toHexString();
            const expected = written.get(tenant + ':' + id);
            const sql = view.get(id);
            if (!expected) { mismatch({ domain, id, reason: 'not written' }); continue; }
            try { assert.deepStrictEqual(node, expected); } catch { mismatch({ domain, id, reason: 'written', node, expected }); }
            try { assert.deepStrictEqual(node, decodeDocument(sql)); } catch { mismatch({ domain, id, reason: 'view', node, view: sql.doc }); }
            if (Number(sized.get(id)) !== Number(sql.bytes)) mismatch({ domain, id, reason: 'bytes', physical: sized.get(id), view: sql.bytes });
          }
        });
      }
      report[domain] = { documents: written.size, refusedByWriter: refused, mismatches };
    }
    console.log('ROUNDTRIP ' + JSON.stringify(report));
    for (const domain of Object.keys(report)) {
      assert(report[domain].documents > 100, domain + ' corpus');
      assert.equal(report[domain].mismatches, 0, domain + ' round-trip mismatches');
    }
  });
});
