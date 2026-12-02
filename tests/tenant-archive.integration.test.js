'use strict';
// covers: lib/tenant-archive/import.js, lib/tenant-archive/export.js, lib/tenant-archive/copy.js, lib/tenant-archive/sources/mongo.js, lib/cli/commands/load.js
//
// The legacy move loader's gates (queue item BFQ-CAP02): a round trip from
// MongoDB through the portable archive into the lean multitenant layout, read
// back as the product stores it, with a planted-mangle red control; window
// replace removes a source-deleted record (red control: without the delete),
// leaving rows outside the window and another tenant unchanged; refused values
// in the receipt; idempotent initial rerun; and the import controls the ruling
// names (checksum, truncated stream, wrong tenant, mid-COPY database error,
// abort before commit, busy fence). Synthetic data only.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { BSONRegExp, Binary, Double, Int32, Long, MongoClient, ObjectId } = require('mongodb');
const { decodeDocument } = require('../lib/storage/postgres-identity');
const { optInSuite } = require('./support/opt-in');
const lab = require('./fixtures/tenant-archive-lab');
const { load } = require('../lib/cli/commands/load');
const { transform } = require('../lib/tenant-archive/transform');
const format = require('../lib/tenant-archive/format');
const rules = require('../lib/tenant-registry/rules');

const pg = process.env.NS_TEST_POSTGRES_ADMIN_URI;
const mongo = process.env.NS_TEST_MONGO_ADMIN_URI;
const A = randomUUID();
const B = randomUUID();
const DAY = lab.DAY;

// The old scalarizeDoc rule (2026-09-15 plan 4.3): ObjectId and Date only; every
// other BSON value recursed into as a plain object. The mangle control.
function naive (doc) {
  const walk = v => v && typeof v === 'object' && typeof v.toHexString === 'function' ? v.toHexString() : v instanceof Date ? v.toISOString()
    : Array.isArray(v) ? v.map(walk) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)])) : v;
  const { _id, ...rest } = doc;
  return { doc: { _id, ...walk(rest) } };
}

optInSuite(!!pg && !!mongo, 'NS_TEST_POSTGRES_ADMIN_URI and NS_TEST_MONGO_ADMIN_URI')('tenant archive: legacy move loader', function () {
  this.timeout(120000);
  const end = Date.now();
  const sourceA = lab.merge(lab.history({ seed: 11, span: 12, end }), lab.bsonVariety(end));
  const sourceB = lab.history({ seed: 12, span: 5, end });
  // The body also runs when the suite is pending, without a Mongo URI.
  const mongoHost = mongo ? new URL(mongo).host : undefined;
  const database = 'lml_' + process.pid;
  let env, creds, credsB, scratch;
  const dirs = [];
  const dir = () => { const d = fs.mkdtempSync(path.join(scratch, 'out-')); dirs.push(d); return d; };
  const targetEnv = () => ({ NS_LOAD_TARGET_PG: env.roleUri, NS_LOAD_TARGET_NAMESPACES: JSON.stringify(env.namespaces) });
  const mongoEnv = (credential, kind = 'mongodb-tenant') => ({ NS_LOAD_SOURCE_CREDENTIAL: credential, NS_LOAD_SOURCE_CREDENTIAL_KIND: kind, ...targetEnv() });
  const check = (r, name) => r.checked.find(c => c.name === name);
  const readA = () => lab.readBack(pg, env.namespaces, A, env.roleUri);

  before(async function () {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tenant-archive-'));
    creds = await lab.seedMongo(mongo, database, sourceA);
    credsB = await lab.seedMongo(mongo, database + '_b', sourceB);
    env = await lab.commission(pg, [A, B]);
  });
  after(async function () {
    if (env) await env.drop();
    const c = new (require('mongodb').MongoClient)(mongo);
    await c.connect();
    try { await c.db(database).dropDatabase(); await c.db(database + '_b').dropDatabase(); for (const u of [creds, credsB]) if (u) await c.db('admin').command({ dropUser: u.clusterUser }).catch(() => {}); } finally { await c.close(); }
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  });

  it('round trip: MongoDB -> archive -> COPY -> stored rows equal the transformed source; refused values in the receipt', async function () {
    const r = await load({ tenant: A, source: 'mongodb://' + mongoHost + '/' + database, out: dir() }, mongoEnv(creds.tenantCredential));
    const refused = check(r, 'transform');
    assert.equal(refused.ok, false);
    assert.deepEqual(refused.detail.first.map(x => x.reason).sort(),
      ['BSON Binary', 'BSON Decimal128', 'BSON Timestamp', 'Long outside the safe integer range', 'writer: ObjectId _id required']);
    assert.equal(r.ok, false, 'refusals keep the receipt from passing');
    const imported = check(r, 'import');
    assert.equal(imported.ok, true, JSON.stringify(imported.detail));
    assert.ok(imported.detail.devicestatus.sealedDays >= 8 && imported.detail.devicestatus.hot > 0, JSON.stringify(imported.detail.devicestatus));
    const back = await readA();
    assert.deepEqual(lab.diff(lab.expectedFrom(sourceA, transform), back), {});
    // Cluster read role: same adapter, other credential, same archive content.
    const c = await load({ tenant: A, source: 'mongodb://' + mongoHost + '/' + database, out: dir(), exportOnly: true }, mongoEnv(creds.clusterCredential, 'mongodb-cluster-reader'));
    assert.deepEqual(check(c, 'export').detail.rows, check(r, 'export').detail.rows);
  });

  it('red control: the naive transform stores a mangled value and the comparison sees it', async function () {
    const r = await load({ tenant: B, source: 'mongodb://' + mongoHost + '/' + database, out: dir() }, mongoEnv(creds.tenantCredential), { controls: { transform: naive } });
    // Decimal128 and Binary load as objects under the naive rule (no error: the 4.3 finding).
    assert.equal(check(r, 'import').ok, true, JSON.stringify(check(r, 'import').detail));
    const back = await lab.readBack(pg, env.namespaces, B, env.roleUri);
    const differences = lab.diff(lab.expectedFrom(sourceA, transform), back);
    // On the lean entries layout the writer refuses the naive rule's mangled rows outright (all missing); the stored
    // mangle shows where the naive rule's refused value is kept: the Binary treatment.
    assert.ok(differences.treatments && differences.treatments.extra.length >= 1, JSON.stringify(differences.treatments));
    // Restore B to its own source for the window test.
    await clearTenant(B);
  });

  it('initial import is idempotent with the same archive and refuses a different one', async function () {
    const first = path.join(dirs[0], 'archive');
    const again = await load({ tenant: A, archive: first, out: dir() }, targetEnv());
    assert.equal(again.ok, false, 'archive-only replay preserves partial load status');
    assert.equal(check(again, 'transform').detail.refused, 5);
    assert.equal(check(again, 'import').detail.already, true);
    // A different archive: one document changed at the source.
    const c = new (require('mongodb').MongoClient)(mongo);
    await c.connect();
    const changed = sourceA.entries[100];
    try { await c.db(database).collection('entries').updateOne({ _id: changed._id }, { $set: { sgv: 401 } }); } finally { await c.close(); }
    const other = await load({ tenant: A, source: 'mongodb://' + mongoHost + '/' + database, out: dir() }, mongoEnv(creds.tenantCredential));
    assert.equal(check(other, 'import').detail.code, 'IMPORT_TARGET_NOT_EMPTY');
    changed.sgv = 401; // the source now holds it; the window test repairs it
  });

  it('window replace: a source-deleted record is removed, outside rows and another tenant unchanged; red control without the delete', async function () {
    // Tenant B loaded from its own source, as the other tenant on the database.
    const b = await load({ tenant: B, source: 'mongodb://' + mongoHost + '/' + database + '_b', out: dir() }, mongoEnv(credsB.tenantCredential));
    assert.equal(b.ok, true, JSON.stringify(b.checked));
    const bBefore = await lab.readBack(pg, env.namespaces, B, env.roleUri);
    // A window over two days: one closed (sealed), one inside the hot horizon edge.
    const from = Math.floor((end - 6 * DAY) / DAY) * DAY, to = from + 2 * DAY;
    const inside = (domain, doc) => { const ms = domain === 'entries' ? doc.date : Date.parse(doc.created_at); return ms >= from && ms < to; };
    const victims = {};
    const c = new (require('mongodb').MongoClient)(mongo);
    await c.connect();
    const outsideChanged = sourceA.entries.find(e => typeof e.date === 'number' && e.date < from - DAY);
    try {
      for (const domain of ['entries', 'treatments', 'devicestatus']) {
        victims[domain] = sourceA[domain].find(doc => inside(domain, doc));
        await c.db(database).collection(domain).deleteOne({ _id: victims[domain]._id });
      }
      const edited = sourceA.devicestatus.filter(doc => inside('devicestatus', doc))[5];
      await c.db(database).collection('devicestatus').updateOne({ _id: edited._id }, { $set: { 'uploader.battery': 3 } });
      edited.uploader = { ...edited.uploader, battery: 3 };
      // Outside the window: changed at the source, must stay as loaded.
      await c.db(database).collection('entries').updateOne({ _id: outsideChanged._id }, { $set: { sgv: 55 } });
    } finally { await c.close(); }
    const before = await readA();
    const windowFlags = { tenant: A, source: 'mongodb://' + mongoHost + '/' + database, window: { from, to } };

    // Red control: the same window loaded without the delete keeps the source-deleted record.
    const red = await load({ ...windowFlags, out: dir() }, mongoEnv(creds.tenantCredential), { controls: { skipWindowDelete: true, failBeforeCommit: true } });
    assert.equal(check(red, 'import').ok, false, 'the control aborts before commit, leaving the target as it was');
    assert.deepEqual(lab.diff(before, await readA()), {});
    const redApplied = await load({ ...windowFlags, out: dir() }, mongoEnv(creds.tenantCredential), { controls: { skipWindowDelete: true } });
    assert.equal(check(redApplied, 'import').ok, true, JSON.stringify(check(redApplied, 'import').detail));
    const redBack = await readA();
    for (const domain of ['entries', 'treatments', 'devicestatus']) {
      assert.ok(redBack[domain].some(row => row.doc._id === String(victims[domain]._id)), domain + ': without the delete the source-deleted record stays');
    }

    const r = await load({ ...windowFlags, out: dir() }, mongoEnv(creds.tenantCredential));
    assert.equal(check(r, 'import').ok, true, JSON.stringify(check(r, 'import').detail));
    assert.equal(check(r, 'import').detail.window.from, from);
    const after = await readA();
    for (const domain of ['entries', 'treatments', 'devicestatus']) {
      const k = (victims[domain]._id.toHexString ? 'objectid:' + victims[domain]._id.toHexString() : 'string:' + victims[domain]._id);
      assert.ok(!lab.diff({ [domain]: [] }, { [domain]: after[domain] })[domain].extra.includes(k), domain + ' victim removed');
    }
    // Expected: the source inside the window, the loaded copy outside it.
    const expected = lab.expectedFrom(sourceA, transform);
    const merged = {};
    for (const domain of lab.DOMAINS) {
      const isIn = row => ['profile', 'food'].includes(domain) || (format.WINDOW_FIELD[domain] && inside(domain, row.doc));
      const deleted = victims[domain] ? String(victims[domain]._id) : null;
      merged[domain] = [...before[domain].filter(row => !isIn(row)), ...expected[domain].filter(row => isIn(row) && String(row.doc._id) !== deleted)];
    }
    assert.deepEqual(lab.diff(merged, after), {});
    const outsideId = outsideChanged._id.toHexString();
    assert.notEqual(after.entries.find(e => e.doc._id === outsideId).doc.sgv, 55, 'a change outside the window is not carried');
    assert.deepEqual(lab.diff(bBefore, await lab.readBack(pg, env.namespaces, B, env.roleUri)), {}, 'the other tenant is unchanged');
  });

  // Typed identities (string, Int32 and Double _id stored as their own kinds) were retired: C3(3) id-kind-number-removed,
  // C4(1) `_id` is always an ObjectId, C1(1) for device status. Such documents are refused per document (C4(4)).
  it('preserves fractional times through a BSON cursor, archive replay and COPY; non-ObjectId ids are refused per document', async function () {
    await clearTenant(B);
    const sourceName = database + '_typed';
    const source = 'mongodb://' + mongoHost + '/' + sourceName;
    const base = Date.UTC(2025, 0, 1);
    const sameHex = '5aa000000000000000000081';
    const oid = n => new ObjectId('5aa0000000000000000000' + n);
    const row = (id, date, sgv) => ({ _id: id, date, sgv, type: 'sgv' });
    const raw = {
      entries: [
        row(oid('a1'), new Double(base - 0.25), 91),
        row(new ObjectId(sameHex), new Double(base), 92),
        row(sameHex, new Double(base + 0.25), 93),
        row(new Int32(42), new Double(base + 0.75), 94),
        row(oid('a5'), new Double(base + 1), 95),
        { ...row('unsafe-long', new Double(base + 3), 96), extra: Long.fromString('9007199254740992') },
        { ...row('native-regexp', new Double(base + 4), 97), extra: new BSONRegExp('synthetic', 'i') }
      ],
      devicestatus: [
        { _id: oid('d1'), device: 'typed-sealed', created_at: new Date(base).toISOString() },
        { _id: oid('d2'), device: 'typed-hot', created_at: new Date(end).toISOString(), extra: 'AQID' },
        { _id: new Double(13.25), device: 'typed-number', created_at: new Date(end).toISOString() },
        { _id: 'binary-0', device: 'typed-refusal', created_at: new Date(base).toISOString(), diagnostic: [new Binary(Buffer.from([1, 2, 3]))] },
        { _id: 'binary-2', device: 'typed-refusal', created_at: new Date(base - DAY).toISOString(), diagnostic: [new Binary(Buffer.from([1, 2, 3]), 2)] }
      ]
    };
    const auth = await lab.seedMongo(mongo, sourceName, raw);
    const c = new MongoClient(mongo);
    await c.connect();
    try {
      await c.db(sourceName).collection('entries').rename('typed_entries');
      const e = { ...mongoEnv(auth.tenantCredential), NS_LOAD_SOURCE_COLLECTIONS: JSON.stringify({ entries: 'typed_entries' }) };
      const out = dir();
      const initial = await load({ tenant: B, source, out }, e);
      assert.equal(initial.ok, false);
      assert.equal(check(initial, 'import').ok, true, JSON.stringify(initial.checked));
      const result = check(initial, 'transform').detail;
      assert.equal(result.perDomain.entries.scanned, 7);
      assert.deepEqual(result.perDomain.entries.idTypes, { Int32: 1, string: 3, ObjectId: 3 });
      assert.equal(result.refused, 7);
      assert.deepEqual(result.first.filter(x => x.reason === 'writer: ObjectId _id required').map(x => [x.collection, x._id]).sort(),
        [['devicestatus', '13.25'], ['entries', '42'], ['entries', sameHex]]);
      assert.deepEqual(result.first.filter(x => x.code === 'BSON_BINARY_UNSUPPORTED').map(x => [x.path, x.subtype]).sort(),
        [['diagnostic[0]', 0], ['diagnostic[0]', 2]]);
      assert.ok(result.first.some(x => x._id === 'unsafe-long' && x.reason === 'Long outside the safe integer range'));
      assert.ok(result.first.some(x => x._id === 'native-regexp' && x.reason === 'BSON BSONRegExp'));
      const read = () => lab.readBack(pg, env.namespaces, B, env.roleUri);
      const typedRows = back => back.entries.map(decodeDocument).sort((a, b) => a.date - b.date).map(({ _id, date, sgv }) => [_id, date, sgv]);
      const known = [
        [oid('a1'), base - 0.25, 91],
        [new ObjectId(sameHex), base, 92],
        [oid('a5'), base + 1, 95]
      ];
      const back = await read();
      assert.deepEqual(typedRows(back), known);
      assert.deepEqual(back.devicestatus.map(decodeDocument).map(d => String(d._id)).sort(), [oid('d1').toHexString(), oid('d2').toHexString()]);
      assert.deepEqual([back.sealedDays, back.hot], [1, 1]);

      const replay = await load({ tenant: B, archive: path.join(out, 'archive'), out: dir() }, targetEnv());
      assert.equal(replay.ok, false);
      assert.equal(check(replay, 'import').detail.already, true);
      assert.equal(check(replay, 'import').detail.contentSha256, check(initial, 'import').detail.contentSha256);
      assert.deepEqual(check(replay, 'transform').detail.first, result.first);
      const changed = dir();
      fs.cpSync(path.join(out, 'archive'), changed, { recursive: true });
      const report = path.join(changed, 'refused.jsonl');
      fs.writeFileSync(report, fs.readFileSync(report, 'utf8').replace('diagnostic[0]', 'diagnostic[1]'));
      await format.writeSums(changed, [...format.DOMAINS.map(domain => domain + '.csv.zst'), 'refused.jsonl']);
      const edited = await load({ tenant: B, archive: changed, out: dir() }, targetEnv());
      const originalImport = check(initial, 'import').detail, editedImport = check(edited, 'import').detail;
      assert.equal(editedImport.manifestSha256, originalImport.manifestSha256, 'only the report bytes changed');
      assert.notEqual(editedImport.contentSha256, originalImport.contentSha256);

      // An archive whose lean id is not 12 bytes is refused before any effect (record-identity-parity).
      const malformed = dir();
      fs.cpSync(path.join(out, 'archive'), malformed, { recursive: true });
      const dataFile = path.join(malformed, 'entries.csv.zst');
      const csv = zlib.zstdDecompressSync(fs.readFileSync(dataFile)).toString();
      const altered = csv.replace('\\x' + oid('a1').toHexString(), '\\x' + oid('a1').toHexString().slice(0, 22));
      assert.notEqual(altered, csv, 'shorten one stored id by a byte');
      fs.writeFileSync(dataFile, zlib.zstdCompressSync(Buffer.from(altered)));
      await format.writeSums(malformed, [...format.DOMAINS.map(domain => domain + '.csv.zst'), 'refused.jsonl']);
      const invalid = await load({ tenant: B, archive: malformed, out: dir() }, targetEnv());
      assert.equal(check(invalid, 'import').detail.code, 'IMPORT_IDENTITY');
      assert.deepEqual(typedRows(await read()), known);

      const control = await load({ tenant: B, source, out: dir(), exportOnly: true }, e, { controls: { defaultBsonPromotion: true } });
      assert.ok(!check(control, 'transform').detail.first.some(x => x._id === 'unsafe-long' && x.reason === 'Long outside the safe integer range'), 'default promotion erases the unsafe Long discriminator');

      const window = { from: base, to: base + 1 };
      const refusedWindow = await load({ tenant: B, source, out: dir(), window }, e);
      assert.equal(check(refusedWindow, 'import').detail.code, 'IMPORT_WINDOW_REFUSED');
      assert.deepEqual(typedRows(await read()), known);

      const db = c.db(sourceName);
      await db.collection('devicestatus').deleteOne({ _id: 'binary-0' });
      await db.collection('typed_entries').deleteOne({ _id: sameHex });
      await db.collection('typed_entries').deleteOne({ _id: new Int32(42) });
      await db.collection('typed_entries').insertOne({ _id: oid('ee'), type: 'sgv', sgv: 100 });
      const unknownWindow = await load({ tenant: B, source, out: dir(), window }, e);
      assert.equal(check(unknownWindow, 'import').detail.code, 'IMPORT_WINDOW_REFUSED');
      assert.equal(check(unknownWindow, 'transform').detail.first[0].code, 'WINDOW_TIME_UNKNOWN');
      assert.deepEqual(typedRows(await read()), known);
      await db.collection('typed_entries').deleteOne({ _id: oid('ee') });
      await db.collection('typed_entries').updateOne({ _id: new ObjectId(sameHex) }, { $set: { sgv: 111 } });
      const repaired = await load({ tenant: B, source, out: dir(), window }, e);
      assert.equal(repaired.ok, true, JSON.stringify(repaired.checked));
      assert.deepEqual(typedRows(await read()), [known[0], [new ObjectId(sameHex), base, 111], known[2]]);
    } finally {
      await c.db(sourceName).dropDatabase();
      await c.db('admin').command({ dropUser: auth.clusterUser });
      await c.close();
      await clearTenant(B);
    }
  });

  it('replays a v1 archive that encoded a fractional date in extras', async function () {
    await clearTenant(B);
    const archive = dir();
    const date = 1735689600000.25;
    const _id = new ObjectId('5aa0000000000000000000c1'); // C4(1): a lean id is a 12-byte ObjectId
    const taggedId = Buffer.from(_id.toHexString(), 'hex');
    const domains = {};
    for (const domain of format.DOMAINS) {
      const columns = format.columns(domain);
      const file = domain + '.csv.zst';
      const rows = domain === 'entries' ? 1 : 0;
      const row = { ord: 1, tagged_id: taggedId, flags: 0, extras: { date } };
      const csv = rows ? format.csvRow(columns.map(col => row[col])) : '';
      fs.writeFileSync(path.join(archive, file), zlib.zstdCompressSync(Buffer.from(csv)));
      domains[domain] = { encoding: format.ENCODING_OF[domain], file, columns, rows, read: rows, refused: 0, labels: format.labels(domain) };
    }
    fs.writeFileSync(path.join(archive, 'refused.jsonl'), '');
    fs.writeFileSync(path.join(archive, 'MANIFEST.json'), JSON.stringify({
      format: format.FORMAT, version: 1, tenant: B, compression: 'zstd', window: null, domains, refused: { file: 'refused.jsonl', count: 0 }
    }));
    await format.writeSums(archive, [...Object.values(domains).map(d => d.file), 'refused.jsonl']);
    try {
      const replay = await load({ tenant: B, archive, out: dir() }, targetEnv());
      assert.equal(replay.ok, true, JSON.stringify(replay.checked));
      const read = await lab.readBack(pg, env.namespaces, B, env.roleUri);
      assert.deepEqual(read.entries.map(decodeDocument), [{ _id, date }]);
      const adminClient = new Client({ connectionString: pg });
      await adminClient.connect();
      try {
        const { rows } = await adminClient.query('SELECT date, extras FROM ' + env.namespaces.entries + '.entries_rows WHERE object_id=$1', [taggedId]);
        assert.deepEqual(rows, [{ date, extras: null }], 'the legacy fractional row participates in the indexed date path');
      } finally { await adminClient.end(); }
    } finally { await clearTenant(B); }
  });

  describe('import controls', function () {
    let archive;
    before(async function () {
      const out = dir();
      const r = await load({ tenant: B, source: 'mongodb://' + mongoHost + '/' + database, out, exportOnly: true }, mongoEnv(creds.tenantCredential));
      assert.equal(check(r, 'export').ok, true);
      archive = path.join(out, 'archive');
    });
    async function copyArchive (edit) {
      const d = path.join(dir(), 'archive');
      fs.cpSync(archive, d, { recursive: true });
      if (edit) { await edit(d); await format.writeSums(d, [...format.DOMAINS.map(x => x + '.csv.zst'), 'refused.jsonl']); }
      return d;
    }
    const importB = d => load({ tenant: B, archive: d, out: dir() }, targetEnv());
    const countsB = async () => {
      const c = new Client({ connectionString: env.roleUri }); await c.connect();
      try {
        await c.query('BEGIN'); await c.query("SELECT set_config('app.current_tenant_id',$1,true)", [B]);
        return await require('../lib/tenant-archive/import').targetCounts((s, v) => c.query(s, v), quoted(env.namespaces), B, '"' + env.namespaces.storageKeys + '".storage_tenant_key()');
      } finally { await c.query('ROLLBACK'); await c.end(); }
    };
    before(async function () { await clearTenant(B); });

    it('a changed byte fails the checksum before any effect', async function () {
      const d = await copyArchive();
      const file = path.join(d, 'entries.csv.zst');
      const bytes = fs.readFileSync(file); bytes[bytes.length >> 1] ^= 0xff; fs.writeFileSync(file, bytes);
      const r = await importB(d);
      assert.equal(check(r, 'import').detail.code, 'ARCHIVE_CHECKSUM');
      assert.equal(Object.values(await countsB()).reduce((a, b) => a + b, 0), 0);
    });
    it('a truncated stream (checksums recomputed) aborts the transaction', async function () {
      const d = await copyArchive(async d => { const f = path.join(d, 'devicestatus.csv.zst'); const b = fs.readFileSync(f); fs.writeFileSync(f, b.subarray(0, b.length - 200)); });
      const r = await importB(d);
      assert.equal(check(r, 'import').ok, false);
      assert.ok(!/^ARCHIVE_/.test(check(r, 'import').detail.code), check(r, 'import').detail.code);
      assert.equal(Object.values(await countsB()).reduce((a, b) => a + b, 0), 0);
    });
    it('a mid-COPY database error aborts the transaction', async function () {
      const d = await copyArchive(async d => {
        const f = path.join(d, 'devicestatus.csv.zst');
        const lines = zlib.zstdDecompressSync(fs.readFileSync(f)).toString('utf8').split('\n');
        lines[Math.floor(lines.length / 2)] = '999999,"objectid","{not json"';
        fs.writeFileSync(f, zlib.zstdCompressSync(Buffer.from(lines.join('\n'))));
      });
      const r = await importB(d);
      assert.equal(check(r, 'import').ok, false);
      assert.match(String(check(r, 'import').detail.code), /^22/);
      assert.equal(Object.values(await countsB()).reduce((a, b) => a + b, 0), 0);
    });
    it('the unedited archive imports (the controls above are not refusing for another reason)', async function () {
      const r = await importB(archive);
      assert.equal(check(r, 'import').ok, true, JSON.stringify(check(r, 'import').detail));
      await clearTenant(B);
    });
    it('a wrong tenant refuses', async function () {
      const r = await load({ tenant: A, archive, out: dir() }, targetEnv());
      assert.equal(check(r, 'import').detail.code, 'ARCHIVE_TENANT_MISMATCH');
    });
    it('a held tenant fence refuses without waiting', async function () {
      const holder = new Client({ connectionString: pg }); await holder.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT pg_advisory_xact_lock_shared($1::bigint)', [rules.lockKey(B)]);
        const r = await load({ tenant: B, archive, out: dir() }, targetEnv());
        assert.equal(check(r, 'import').detail.code, 'IMPORT_FENCE_BUSY');
      } finally { await holder.query('ROLLBACK'); await holder.end(); }
    });
  });

  // Lane LF (item 3): Codex d0bf159a2 makes the logical writer refuse a typed
  // device-status id that already exists in another hot or sealed day of the
  // tenant; the loader's COPY bypasses that view, so the import checks the
  // staged rows, and on window repair the retained rows, in SQL before applying.
  describe('device-status identity under direct COPY', function () {
    let archive;
    const ids = r => (check(r, 'import').detail.detail || {}).ids || [];
    before(async function () {
      await clearTenant(B);
      const out = dir();
      const r = await load({ tenant: B, source: 'mongodb://' + mongoHost + '/' + database, out, exportOnly: true }, mongoEnv(creds.tenantCredential));
      assert.equal(check(r, 'export').ok, true);
      archive = path.join(out, 'archive');
    });
    afterEach(async function () { await clearTenant(B); });
    // A copy of one device status `days` later (identifier dropped), with its own id or a fresh one.
    async function withCopy (src, pick, { days = 1, freshId = false, created } = {}) {
      const d = path.join(dir(), 'archive');
      fs.cpSync(src, d, { recursive: true });
      const f = path.join(d, 'devicestatus.csv.zst');
      const lines = zlib.zstdDecompressSync(fs.readFileSync(f)).toString('utf8').split('\n').filter(Boolean);
      const rows = lines.map(line => { const m = /^(\d+),"([^"]*)","(.*)"$/.exec(line); return { ord: Number(m[1]), kind: m[2], doc: JSON.parse(m[3].replaceAll('""', '"')) }; });
      const original = pick(rows);
      const doc = { ...original.doc, created_at: created || new Date(Date.parse(original.doc.created_at) + days * DAY).toISOString() };
      delete doc.identifier;
      if (freshId) doc._id = 'f'.repeat(24);
      lines.push(format.csvRow([Math.max(...rows.map(r => r.ord)) + 1, original.kind, doc]).trimEnd());
      fs.writeFileSync(f, zlib.zstdCompressSync(Buffer.from(lines.join('\n') + '\n')));
      const manifest = JSON.parse(fs.readFileSync(path.join(d, 'MANIFEST.json')));
      for (const field of ['rows', 'read', 'scanned']) manifest.domains.devicestatus[field]++;
      fs.writeFileSync(path.join(d, 'MANIFEST.json'), JSON.stringify(manifest));
      await format.writeSums(d, [...format.DOMAINS.map(x => x + '.csv.zst'), 'refused.jsonl']);
      return { dir: d, id: original.doc._id };
    }
    const sealedDay = rows => rows.find(r => Date.parse(r.doc.created_at) < end - 4 * DAY);
    const countsB = async () => {
      const c = new Client({ connectionString: env.roleUri }); await c.connect();
      try {
        await c.query('BEGIN'); await c.query("SELECT set_config('app.current_tenant_id',$1,true)", [B]);
        return await require('../lib/tenant-archive/import').targetCounts((sql, v) => c.query(sql, v), quoted(env.namespaces), B, '"' + env.namespaces.storageKeys + '".storage_tenant_key()');
      } finally { await c.query('ROLLBACK'); await c.end(); }
    };

    it('LF_DS_REPEAT: an archive repeating a device-status id across two days is refused with the id listed', async function () {
      const { dir: d, id } = await withCopy(archive, sealedDay);
      const r = await load({ tenant: B, archive: d, out: dir() }, targetEnv());
      assert.equal(check(r, 'import').ok, false, JSON.stringify(check(r, 'import').detail));
      assert.equal(check(r, 'import').detail.code, 'IMPORT_DUPLICATE_IDENTITY');
      assert.deepEqual(ids(r), [id]);
      assert.equal(Object.values(await countsB()).reduce((a, b) => a + b, 0), 0, 'nothing applied');
    });
    it('LF_DS_FRESH (control): the same edit with a fresh id loads', async function () {
      const { dir: d } = await withCopy(archive, sealedDay, { freshId: true });
      const r = await load({ tenant: B, archive: d, out: dir() }, targetEnv());
      assert.equal(check(r, 'import').ok, true, JSON.stringify(check(r, 'import').detail));
    });
    it('LF_DS_WINDOW: a window repair whose device status repeats a retained id outside the window is refused with the id listed; the target is unchanged', async function () {
      assert.equal(check(await load({ tenant: B, archive, out: dir() }, targetEnv()), 'import').ok, true);
      const before = await countsB();
      const from = Math.floor((end - 6 * DAY) / DAY) * DAY, to = from + 2 * DAY;
      const out = dir();
      const w = await load({ tenant: B, source: 'mongodb://' + mongoHost + '/' + database, out, window: { from, to }, exportOnly: true }, mongoEnv(creds.tenantCredential));
      assert.equal(check(w, 'export').ok, true);
      const retained = zlib.zstdDecompressSync(fs.readFileSync(path.join(archive, 'devicestatus.csv.zst'))).toString('utf8').split('\n').filter(Boolean)
        .map(line => JSON.parse(/^(\d+),"([^"]*)","(.*)"$/.exec(line)[3].replaceAll('""', '"'))).find(doc => Date.parse(doc.created_at) < from - DAY);
      const { dir: d } = await withCopy(path.join(out, 'archive'), rows => rows[0], { created: new Date(from + 3600000).toISOString() });
      // The copy carries the retained document's id, not the window row's.
      const f = path.join(d, 'devicestatus.csv.zst');
      const lines = zlib.zstdDecompressSync(fs.readFileSync(f)).toString('utf8').split('\n').filter(Boolean);
      const last = lines.pop(), m = /^(\d+),"([^"]*)","(.*)"$/.exec(last), doc = JSON.parse(m[3].replaceAll('""', '"'));
      doc._id = retained._id;
      lines.push(format.csvRow([Number(m[1]), m[2], doc]).trimEnd());
      fs.writeFileSync(f, zlib.zstdCompressSync(Buffer.from(lines.join('\n') + '\n')));
      await format.writeSums(d, [...format.DOMAINS.map(x => x + '.csv.zst'), 'refused.jsonl']);
      const r = await load({ tenant: B, archive: d, out: dir() }, targetEnv());
      assert.equal(check(r, 'import').ok, false, JSON.stringify(check(r, 'import').detail));
      assert.equal(check(r, 'import').detail.code, 'IMPORT_DUPLICATE_IDENTITY');
      assert.deepEqual(ids(r), [doc._id]);
      assert.deepEqual(await countsB(), before, 'the target is unchanged');
    });
  });

  // C6(3), the cohort history load's migration login: insertionGrants mode 'load' holds the reads and inserts an
  // initial import makes, and nothing that updates, deletes or reads a logical view. Its own commissioned layout.
  describe('load-mode identity: reads and inserts only (C6(3))', function () {
    let loadEnv;
    const loadTarget = () => ({ NS_LOAD_TARGET_PG: loadEnv.roleUri, NS_LOAD_TARGET_NAMESPACES: JSON.stringify(loadEnv.namespaces) });
    const sourceOfB = () => 'mongodb://' + mongoHost + '/' + database + '_b';
    before(async function () { loadEnv = await lab.commission(pg, [A], { mode: 'load' }); });
    after(async function () { if (loadEnv) await loadEnv.drop(); });

    // Each statement the load never makes, run as `uri` under a tenant binding: 'ok', 'denied' (permission denied), or
    // the SQLSTATE and message of any other outcome.
    async function probe (uri, n) {
      const statements = [
        `UPDATE ${n.entries}.entries_rows SET sgv=sgv WHERE false`,
        `DELETE FROM ${n.treatments}.treatments_rows WHERE false`,
        `SELECT 1 FROM ${n.entries}.entries LIMIT 0`,
        `SELECT 1 FROM ${n.devicestatus}.devicestatus LIMIT 0`,
        `UPDATE ${n.devicestatus}.devicestatus_rows SET doc=doc WHERE false`,
        `DELETE FROM ${n.devicestatus}.devicestatus_rows WHERE false`,
        `DELETE FROM ${n.devicestatus}.devicestatus_days WHERE false`,
        `DELETE FROM ${n.devicestatus}.tenant_seal_lock WHERE false`,
        `UPDATE ${n.profile}.profile SET doc=doc WHERE false`,
        `DELETE FROM ${n.food}.food WHERE false`,
        `UPDATE ${n.activity}.activity SET doc=doc WHERE false`
      ];
      const c = new Client({ connectionString: uri }); await c.connect();
      const out = {};
      const label = sql => sql.split(' WHERE')[0].split(' LIMIT')[0].replace(/"?[a-z0-9]+_[a-z0-9]+_(\w+)"?\./, '$1.');
      try {
        await c.query('BEGIN');
        await c.query("SELECT set_config('app.current_tenant_id',$1,true)", [A]);
        for (const sql of statements) {
          await c.query('SAVEPOINT p');
          try { await c.query(sql); out[label(sql)] = 'ok'; await c.query('RELEASE SAVEPOINT p'); }
          catch (error) { out[label(sql)] = error.code === '42501' && /^permission denied/.test(error.message) ? 'denied' : error.code + ' ' + error.message; await c.query('ROLLBACK TO SAVEPOINT p'); }
        }
      } finally { await c.query('ROLLBACK').catch(() => {}); await c.end(); }
      return out;
    }

    it('an initial load as the load identity stores the source; the same archive again is found already there', async function () {
      const out = dir();
      const r = await load({ tenant: A, source: sourceOfB(), out }, { NS_LOAD_SOURCE_CREDENTIAL: credsB.tenantCredential, NS_LOAD_SOURCE_CREDENTIAL_KIND: 'mongodb-tenant', ...loadTarget() });
      assert.equal(r.ok, true, JSON.stringify(r.checked));
      const imported = check(r, 'import').detail;
      assert.ok(imported.devicestatus.sealedDays >= 1 && imported.devicestatus.hot > 0, JSON.stringify(imported.devicestatus));
      assert.ok(imported.clock.after >= imported.clock.before, JSON.stringify(imported.clock));
      assert.deepEqual(lab.diff(lab.expectedFrom(sourceB, transform), await lab.readBack(pg, loadEnv.namespaces, A)), {});
      const again = await load({ tenant: A, archive: path.join(out, 'archive'), out: dir() }, loadTarget());
      assert.equal(check(again, 'import').ok, true, JSON.stringify(check(again, 'import').detail));
      assert.equal(check(again, 'import').detail.already, true);
    });

    it('kept gate: the load identity is refused every update, delete and view read; red control: the restore identity passes each', async function () {
      const narrowed = await probe(loadEnv.roleUri, loadEnv.namespaces);
      const wide = await probe(env.roleUri, env.namespaces);
      assert.equal(Object.keys(narrowed).length, 11, JSON.stringify(narrowed));
      assert.deepEqual(Object.entries(narrowed).filter(([, code]) => code !== 'denied'), [], 'refused to the load identity');
      // Red control: the old grant set (restore mode, as the operator login holds it) passes the same statements.
      assert.deepEqual(Object.entries(wide).filter(([, code]) => code !== 'ok'), [], 'passed by the restore identity');
    });

    it('a window repair is outside the load set: refused with 42501 before any effect', async function () {
      const before = await lab.readBack(pg, loadEnv.namespaces, A);
      const from = Math.floor((end - 3 * DAY) / DAY) * DAY;
      const r = await load({ tenant: A, source: sourceOfB(), window: { from, to: from + DAY }, out: dir() },
        { NS_LOAD_SOURCE_CREDENTIAL: credsB.tenantCredential, NS_LOAD_SOURCE_CREDENTIAL_KIND: 'mongodb-tenant', ...loadTarget() });
      assert.equal(check(r, 'import').ok, false);
      assert.equal(check(r, 'import').detail.code, '42501', JSON.stringify(check(r, 'import').detail));
      assert.deepEqual(lab.diff(before, await lab.readBack(pg, loadEnv.namespaces, A)), {});
    });
  });

  async function clearTenant (tenant) {
    const c = new Client({ connectionString: pg }); await c.connect();
    try {
      const n = env.namespaces;
      await c.query(`DELETE FROM ${n.entries}.entries_rows r USING ${n.storageKeys}.storage_tenant_keys k WHERE k.tenant_key=r.tenant AND k.tenant_id=$1`, [tenant]);
      await c.query(`DELETE FROM ${n.treatments}.treatments_rows r USING ${n.storageKeys}.storage_tenant_keys k WHERE k.tenant_key=r.tenant AND k.tenant_id=$1`, [tenant]);
      await c.query(`DELETE FROM ${n.devicestatus}.devicestatus_days r USING ${n.storageKeys}.storage_tenant_keys k WHERE k.tenant_key=r.tenant AND k.tenant_id=$1`, [tenant]);
      // Round-3 hot device status is keyed by the integer tenant key.
      await c.query(`DELETE FROM ${n.devicestatus}.devicestatus_rows r USING ${n.storageKeys}.storage_tenant_keys k WHERE k.tenant_key=r.tenant AND k.tenant_id=$1`, [tenant]);
      for (const [ns, t] of [[n.profile, 'profile'], [n.food, 'food'], [n.activity, 'activity']]) await c.query(`DELETE FROM ${ns}.${t} WHERE tenant_id=$1`, [tenant]);
    } finally { await c.end(); }
  }
});

function quoted (namespaces) {
  return Object.fromEntries(Object.entries(namespaces).map(([k, v]) => [k, '"' + v + '"']));
}
