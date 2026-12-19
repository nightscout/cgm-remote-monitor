'use strict';
// covers: lib/tenant-archive/transform.js, lib/tenant-archive/format.js, lib/tenant-archive/codec.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ObjectId, Int32, Double, Long, Decimal128, Binary, Timestamp, MinKey } = require('mongodb');
const { transform } = require('../lib/tenant-archive/transform');
const format = require('../lib/tenant-archive/format');
const codec = require('../lib/tenant-archive/codec');

describe('tenant archive transform (2026-09-15 plan 4.3)', function () {
  const id = new ObjectId('5aa000000000000000000001');
  it('keeps an ObjectId _id as its kind, scalarizes nested ObjectId, Date, Int32, Double and safe Long', function () {
    const t = transform({ _id: id, ref: new ObjectId('5aa0000000000000000000ff'), at: new Date(0), n: new Int32(7), d: new Double(1.5), l: new Long(42), a: [new Int32(1)] });
    assert.equal(t.doc._id, id);
    assert.deepEqual({ ...t.doc, _id: undefined }, { _id: undefined, ref: '5aa0000000000000000000ff', at: '1970-01-01T00:00:00.000Z', n: 7, d: 1.5, l: 42, a: [1] });
  });
  for (const [label, value, reason] of [
    ['unsafe Long', Long.fromString('9007199254740993'), 'Long outside the safe integer range'],
    ['Decimal128', Decimal128.fromString('1.10'), 'BSON Decimal128'],
    ['Timestamp', new Timestamp({ t: 1, i: 1 }), 'BSON Timestamp'],
    ['MinKey', new MinKey(), 'BSON MinKey'],
    ['NaN', NaN, 'non-finite number'],
    ['invalid Date', new Date(NaN), 'invalid Date']
  ]) {
    it('refuses ' + label + ' with its path', function () {
      assert.deepEqual(transform({ _id: id, outer: { inner: value } }).refused, { path: 'outer.inner', reason });
    });
  }
  it('distinguishes actual BSON Binary from ordinary JSON values', function () {
    for (const [sample, subtype] of [[new Binary(Buffer.from([1]), 2), 2], [Buffer.from([1]), 0]]) {
      assert.deepEqual(transform({ _id: id, outer: [sample] }).refused, {
        path: 'outer[0]', reason: 'BSON Binary', code: 'BSON_BINARY_UNSUPPORTED', bsonType: 'Binary', subtype
      });
    }
    const sample = { _bsontype: 'Binary', text: 'AQ==' };
    assert.deepEqual(transform({ _id: id, sample }).doc.sample, sample);
  });

  it('keeps finite numeric ids distinct from equal-looking strings', function () {
    assert.equal(transform({ _id: new Int32(42) }).doc._id, 42);
    assert.equal(transform({ _id: new Double(42.25) }).doc._id, 42.25);
    assert.equal(transform({ _id: new Long(42) }).doc._id, 42);
    assert.equal(transform({ _id: '42' }).doc._id, '42');
  });

  it('refuses $-prefixed and dotted keys and an unsupported physical _id', function () {
    assert.equal(transform({ _id: id, x: { $date: 1 } }).refused.reason, '$-prefixed key');
    assert.equal(transform({ _id: id, 'a.b': 1 }).refused.reason, 'dotted key');
    assert.equal(transform({ _id: null }).refused.code, 'IDENTITY_UNSUPPORTED');
  });
});

describe('tenant archive format', function () {
  it('names core columns and refuses an archive whose columns differ', function () {
    assert.deepEqual(format.columns('devicestatus'), ['ord', 'id_kind', 'doc']);
    assert.equal(format.columns('entries')[1], 'tagged_id');
    const domains = Object.fromEntries(format.DOMAINS.map(d => [d, { encoding: format.ENCODING_OF[d], file: d + '.csv.zst', rows: 0, columns: format.columns(d) }]));
    const m = { format: format.FORMAT, version: 1, tenant: '11111111-1111-4111-8111-111111111111', compression: 'zstd', window: null, domains, refused: { file: 'refused.jsonl', count: 0 } };
    assert.equal(format.validate(m), m);
    const bad = JSON.parse(JSON.stringify(m)); bad.domains.entries.columns.push('tenant');
    assert.throws(() => format.validate(bad), /ARCHIVE_MANIFEST_DOMAIN/);
  });
  it('round-trips CSV through the zstd codec', async function () {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-codec-'));
    try {
      const w = codec.writer(path.join(dir, 'x.csv.zst'));
      await w.write(format.csvRow([1, 'string', { a: '"q"' }, null, Buffer.from([1, 2])]));
      const { rows } = await w.end();
      assert.equal(rows, 1);
      const chunks = [];
      for await (const c of codec.reader(path.join(dir, 'x.csv.zst'))) chunks.push(c);
      assert.equal(Buffer.concat(chunks).toString(), '1,"string","{""a"":""\\""q\\""""}",,\\x0102\n');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
