'use strict';
// covers: lib/storage/lean-clinical-codec.js

const assert = require('node:assert/strict');
const { ObjectId } = require('mongodb');
const { Client } = require('pg');
const { optInSuite } = require('./support/opt-in');
const { columns, encode, decode, encodeId, decodeId } = require('../lib/storage/lean-clinical-codec');

const hex = '010000000000000000000001';
const iso = '2026-01-03T12:34:56.789Z', ms = Date.parse(iso);
const extension = JSON.parse('{"a":[null,false,0,{},{"number":"01.00"}],"__proto__":{"v":true}}');
const cases = {
  entries: [
    { _id: hex, date: ms, dateString: iso, sysTime: iso, srvModified: ms + 10, srvCreated: ms + 10,
      type: 'sgv', device: 'drż', direction: 'Flat', utcOffset: 330, sgv: 137, identifier: 'public-id', extension },
    { _id: new ObjectId(hex), date: ms - 2 * 86400000, dateString: iso, sysTime: '2026-01-03T18:04:56.789+05:30',
      created_at: null, srvModified: ms + 15, sgv: 125.25, device: false, identifier: '', isValid: false },
    { _id: 'fractional', date: ms + 0.000244140625, dateString: iso, sysTime: '2026-01-03T18:04:56.789+05:30',
      utcOffset: 330, srvModified: 24 },
    { _id: 'missing', srvCreated: ms, utcOffset: 36000, type: false, sgv: 40000, direction: null },
    { _id: 'sparse', date: null, dateString: null, sysTime: null, srvModified: null, srvCreated: null },
    { _id: 'no-fields' },
    { _id: 'standalone-text', dateString: iso, sysTime: '2026-01-03' }
  ],
  treatments: [
    { _id: hex, created_at: iso, date: ms, timestamp: iso, srvCreated: ms + 1, srvModified: ms + 1,
      eventType: 'Temp Basal', enteredBy: 'μ-device', identifier: 'public-id', carbs: 0, absolute: 0.75, rate: 1.25,
      insulin: 2, duration: 90, extension },
    { _id: new ObjectId(hex), created_at: iso, date: ms - 60000,
      timestamp: '2026-01-03T12:34:56.789123Z', srvModified: ms, srvCreated: null, insulin: false,
      carbs: null, duration: 0, eventType: 'Note', enteredBy: '', identifier: true },
    { _id: 'date-only', created_at: new Date(Date.UTC(2026, 0, 3)).toISOString(), date: 0, dateString: iso, sysTime: null,
      eventType: null, srvCreated: ms - 1, srvModified: ms },
    { _id: 'missing', created_at: null, date: null, timestamp: null, identifier: null, srvCreated: null },
    { _id: 'no-fields' },
    { _id: 'legacy', created_at: ['legacy', 12], srvModified: 1.25, enteredBy: { old: 'shape' } }
  ]
};

describe('lean clinical document codec', function () {
  it('keeps MongoDB identity kinds distinct and orders tagged bytea keys strings first', function () {
    const objectId = new ObjectId(hex);
    const ids = [objectId, '😀', '～', hex, '\uFEFFprefix'];
    assert.equal(encodeId(hex).toString('hex'), '00' + Buffer.from(hex).toString('hex'));
    assert.equal(encodeId(objectId).toString('hex'), '01' + hex);
    assert.deepEqual(ids.map(encodeId).sort(Buffer.compare).map(decodeId), [hex, '\uFEFFprefix', '～', '😀', objectId]);
    assert.throws(() => encodeId('\ud800'), /Unicode/);
    for (const invalid of [Buffer.alloc(0), Buffer.from([0]), Buffer.from([0, 0xff]), Buffer.from([1, 0]), Buffer.from([2, 0])]) {
      assert.throws(() => decodeId(invalid), /tagged ID/);
    }
  });

  it('carries each public field exactly once, preserving an absent field, JSON null and false', function () {
    for (const [domain, docs] of Object.entries(cases)) {
      for (const doc of docs) {
        const row = encode(domain, doc);
        assert.deepEqual(Object.keys(row).sort(), [...columns[domain]].sort());
        assert.deepEqual(decode(domain, row), doc);
      }
    }
    const entry = encode('entries', cases.entries[0]);
    assert.deepEqual(entry.extras, { extension });
    assert.equal(entry.flags, 1 | 2 | 8);
    assert.equal(entry.identifier, 'public-id');
    assert.equal(entry.srv_created, null);
    const corrected = encode('entries', cases.entries[1]);
    assert.equal(corrected.flags, 0);
    assert.equal(corrected.extras.dateString, iso);
    assert.equal(corrected.extras.sgv, 125.25);
    const fractional = encode('entries', cases.entries[2]);
    assert.equal(fractional.date, ms + 0.000244140625);
    assert.equal(fractional.flags & 3, 0);
    assert.deepEqual(fractional.extras, { dateString: iso, sysTime: cases.entries[2].sysTime });
    const treatment = encode('treatments', cases.treatments[0]);
    assert.deepEqual(treatment.extras, { extension });
    assert.equal(treatment.flags, 1 | 2 | 4 | 8);
    const offset = encode('treatments', cases.treatments[1]);
    assert.equal(offset.created_ms, ms);
    // canonical-date-text: a non-canonical created_at never reaches lean storage.
    for (const created_at of ['2026-01-03T18:04:56.789123+05:30', '2026-01-03', '2026-01-03T12:34:56Z']) {
      assert.throws(() => encode('treatments', { _id: 'x', created_at }), /canonical created_at/);
    }
    assert.equal(offset.extras.date, ms - 60000);
    assert.deepEqual([offset.extras.carbs, offset.extras.insulin], [null, false]);
    assert.equal(encode('treatments', cases.treatments[2]).created_ms, Date.UTC(2026, 0, 3));
    // A canonical dateString/sysTime within one day of date is a flag and an offset.
    const near = { _id: 'near', date: ms, dateString: new Date(ms + 999).toISOString(), sysTime: new Date(ms - 250).toISOString() };
    const nearRow = encode('entries', near);
    assert.deepEqual([nearRow.flags & 3, nearRow.date_string_offset, nearRow.sys_time_offset, nearRow.extras], [3, 999, -250, null]);
    assert.deepEqual(decode('entries', nearRow), near);
    // sysTime and dateString reach one day from date (integer offsets, CHECKed); one millisecond more is its own text.
    const day = 86400000;
    for (const [field, flag, column] of [['sysTime', 2, 'sys_time_offset'], ['dateString', 1, 'date_string_offset']]) {
      for (const offset of [-day, day, 40000]) {
        const doc = { _id: 'day', date: ms, [field]: new Date(ms + offset).toISOString() };
        const row = encode('entries', doc);
        assert.deepEqual([row.flags & flag, row[column], row.extras], [flag, offset, null]);
        assert.deepEqual(decode('entries', row), doc);
      }
      for (const offset of [-day - 1, day + 1]) {
        const text = new Date(ms + offset).toISOString();
        assert.equal(encode('entries', { _id: 'past', date: ms, [field]: text }).extras[field], text);
      }
    }
    assert.throws(() => decode('entries', { ...entry, flags: 4 }), /flags/);
    assert.throws(() => decode('entries', { ...entry, date: '9007199254740993' }), /milliseconds/);
  });

  it('admits a stored fractional entry date only on transfer and retains its original time text', function () {
    const { normalize } = require('../lib/server/clinical-fields');
    const doc = { ...cases.entries[2], dateString: cases.entries[2].sysTime };
    const transfer = { transfer: true };
    assert.deepEqual(normalize(doc, 'entries', transfer), []);
    assert.equal(doc.date, ms + 0.000244140625);
    assert.equal(doc.dateString, cases.entries[2].sysTime);
    assert.equal(doc.sysTime, cases.entries[2].sysTime);
    assert.equal(doc.utcOffset, 330);
    // fractional-epoch-date: live routes admit the fraction too and keep the time text canonical.
    const live = { ...doc };
    assert.deepEqual(normalize(live, 'entries', { api1: true }), []);
    assert.equal(live.date, doc.date);
    assert.equal(live.dateString, new Date(Date.parse(doc.dateString)).toISOString());
    assert.equal(normalize({ date: doc.date }, 'treatments', transfer)[0].field, 'date');
    assert.equal(normalize({ date: doc.date.toString() }, 'entries', transfer)[0].field, 'date');
    assert.equal(normalize({ date: doc.date, srvModified: doc.date }, 'entries', transfer)[0].field, 'srvModified');
    assert.equal(normalize({ ...doc, date: ms + 1000.5 }, 'entries', transfer)[0].field, 'dateString');
  });
});

const uri = process.env.NS_TEST_POSTGRES_ADMIN_URI;
optInSuite(!!uri, 'NS_TEST_POSTGRES_ADMIN_URI')('lean clinical rows read back from PostgreSQL', function () {
  const labelFields = { entries: ['device', 'type', 'direction'], treatments: ['event_type', 'entered_by'] };
  const types = {
    _id: 'bytea', flags: 'smallint', extras: 'jsonb', identifier: 'text', utc_offset: 'smallint',
    srv_modified: 'bigint', srv_created: 'bigint', sgv: 'smallint', date: 'double precision', created_ms: 'bigint', date_string_offset: 'integer', sys_time_offset: 'integer',
    insulin: 'double precision', carbs: 'double precision', rate: 'double precision', absolute: 'double precision', duration: 'double precision'
  };
  let pg;
  before(async function () {
    pg = new Client({ connectionString: uri });
    await pg.connect();
    await pg.query('CREATE TEMP TABLE codec_labels (id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY, label text UNIQUE NOT NULL)');
  });
  after(async function () { if (pg) await pg.end(); });
  for (const [domain, docs] of Object.entries(cases)) {
    it('reconstructs ' + domain + ' from persisted tags, dictionary labels and nullable typed columns', async function () {
      const cols = columns[domain], labels = labelFields[domain];
      const table = 'codec_' + domain;
      await pg.query('CREATE TEMP TABLE ' + table + ' (' +
        cols.map(col => col + ' ' + (labels.includes(col) ? 'int' : types[col])).join(', ') + ', PRIMARY KEY (_id))');
      for (const doc of docs) {
        const row = encode(domain, doc);
        for (const col of labels) {
          if (row[col] === null) continue;
          await pg.query('INSERT INTO codec_labels(label) VALUES ($1) ON CONFLICT DO NOTHING', [row[col]]);
        }
        const params = cols.map((col, index) => labels.includes(col)
          ? '(SELECT id FROM codec_labels WHERE label=$' + (index + 1) + ')' : '$' + (index + 1));
        await pg.query('INSERT INTO ' + table + ' (' + cols.join(', ') + ') VALUES (' + params.join(', ') + ')',
          cols.map(col => row[col]));
      }
      const selection = cols.map(col => labels.includes(col)
        ? '(SELECT label FROM codec_labels WHERE id = r.' + col + ') AS ' + col : 'r.' + col);
      const result = await pg.query('SELECT ' + selection.join(', ') + ' FROM ' + table + ' r ORDER BY r._id');
      const expected = [...docs].sort((a, b) => Buffer.compare(encodeId(a._id), encodeId(b._id)));
      assert.deepEqual(result.rows.map(row => decode(domain, row)), expected);
    });
  }
});
