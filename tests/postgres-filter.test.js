'use strict';

const assert = require('node:assert/strict');
const { ObjectId } = require('mongodb');
const { and, or, cmp, fromMongo } = require('../lib/storage/filter');
const { compileFilter, compileSort, compileLeanSeek, Params } = require('../lib/storage/postgres-filter');
const entriesRead = require('../lib/storage/postgres-entries-read');

// The PostgreSQL read slice refuses what it does not reproduce BEFORE a query
// is sent. Answers it does give are compared with mongod in
// tests/postgres-entries-read.test.js.
describe('PostgreSQL entries read: refusals and parameterization', function () {
  const sent = [];
  const reader = entriesRead({ connection: { query: async (text, values) => { sent.push({ text, values }); return { rows: [] }; } } });
  const sorted = { sort: { _id: 1 } };

  beforeEach(function () { sent.length = 0; });

  it('accepts the escaped literal slashes emitted by the legacy oref0 lookup', function () {
    const params = new Params();
    const expression = /openaps:\/\//;
    const pattern = expression.source;
    const sql = compileFilter(fromMongo({ enteredBy: expression }), params, { legacyPatterns: true });
    assert.match(sql, /regexp_like/);
    assert.ok(!sql.includes('openaps'));
    assert.ok(params.values.includes(pattern));
    assert.throws(() => compileFilter(fromMongo({ enteredBy: expression }), new Params()),
      /unsupported operator 're'/);
    for (const unsupported of [/openaps\d/, /openaps[ab]/, /openaps$/]) {
      assert.throws(() => compileFilter(fromMongo({ enteredBy: unsupported }), new Params(), { legacyPatterns: true }),
        /outside the literal\/time-helper subset/);
    }
    assert.match(compileFilter(fromMongo({ enteredBy: /openaps/i }), new Params(), { legacyPatterns: true }), /'pi'\)/);
    for (const flags of ['m', 'im']) {
      assert.throws(() => compileFilter(fromMongo({ enteredBy: new RegExp('openaps', flags) }), new Params(), { legacyPatterns: true }),
        /regular expression dialect/);
    }
  });

  async function refused (promise, pattern) {
    await assert.rejects(promise, error => error.unsupported === true && pattern.test(error.message));
    assert.deepEqual(sent, [], 'refused before querying');
  }

  it('refuses filter shapes whose MongoDB answer it does not reproduce', async function () {
    const cases = [
      [cmp('re', 'type', '^sg'), /operator 're'/],
      [cmp('eq', 'a.b', 1), /field path 'a\.b'/],
      [cmp('eq', 'date', new Date(0)), /operand type/],
      [cmp('eq', 'sgv', [1, 2]), /operand type/],
      [cmp('eq', 'sgv', {}), /operand type/],
      [cmp('in', 'sgv', [1, [2]]), /operand type/],
      [cmp('gt', 'sgv', NaN), /non-finite/],
      [cmp('eq', 'identifier', new ObjectId()), /ObjectId operand on 'identifier'/],
      [cmp('type', 'sgv', 'array'), /\$type "array"/],
      [cmp('type', 'sgv', 'int'), /\$type "int"/],
      [cmp('type', '_id', 'objectId'), /operator 'type' on _id/],
      [fromMongo({ type: 'sgv' }, { v1: true }), /API v1 dialect node/]
    ];
    for (const [ast, pattern] of cases) {
      await refused(reader.findFiltered(ast, sorted), pattern);
      await refused(reader.count(ast), pattern);
    }
  });

  it('refuses options, sorts and bounds it does not reproduce', async function () {
    const ast = cmp('eq', 'type', 'sgv');
    await refused(reader.findFiltered(ast, { v1: true }), /API v1 dialect/);
    await refused(reader.findFiltered(ast, { readOptions: { batchSize: 1000 } }), /readOptions/);
    await refused(reader.findFiltered(ast, { projection: { type: 0 } }), /projection/);
    await refused(reader.findFiltered(ast, { hint: 'x' }), /find option 'hint'/);
    await refused(reader.findFiltered(ast, { limit: 2 }), /without a sort/);
    await refused(reader.findFiltered(ast, { skip: 1 }), /without a sort/);
    await refused(reader.findFiltered(ast, { sort: { date: 1 }, limit: -1 }), /negative limit/);
    await refused(reader.findFiltered(ast, { sort: { date: 'asc' } }), /sort direction/);
    await refused(reader.findFiltered(ast, { sort: { 'a.b': 1 } }), /field path/);
    await refused(reader.findFiltered(ast, { sort: { a: 1, b: 1, c: 1, d: 1, e: 1, f: 1 } }), /more than 5/);
    await refused(reader.findOne('abc', { sgv: 2 }), /projection/);
    await refused(reader.count(ast, { v1: true }), /API v1 dialect/);
    await assert.rejects(reader.findFiltered(ast, { sort: { date: 1 }, limit: 'x' }), /limit must be an integer/);
    await assert.rejects(reader.count(null), /filter node must be an object/);
    assert.deepEqual(sent, []);
  });

  it('accepts one requested scalar sort plus all four API3 tie-breakers', async function () {
    const sort = { rank: -1, identifier: -1, created_at: -1, date: -1, _id: -1 };
    await reader.findFiltered(cmp('eq', 'type', 'sgv'), { sort, limit: 2, skip: 1 });
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /ORDER BY/);
    assert.deepEqual(sent[0].values.slice(-2), [2, 1]);
    const params = new Params();
    const order = compileSort(sort, params);
    assert.deepEqual(params.values, ['rank', 'identifier', 'created_at', 'date']);
    assert.ok(order.orderBy.indexOf('$1') < order.orderBy.indexOf('$2'));
    assert.ok(order.orderBy.indexOf('$2') < order.orderBy.indexOf('$3'));
    assert.ok(order.orderBy.indexOf('$3') < order.orderBy.indexOf('$4'));
    assert.ok(order.orderBy.indexOf('$4') < order.orderBy.indexOf('CASE id_kind'));
  });

  it('accepts simple inclusion projections for entries reads', async function () {
    const ast = cmp('eq', 'type', 'sgv');
    assert.deepEqual(await reader.findFiltered(ast, { projection: { sgv: 1 } }), []);
    assert.equal(sent.length, 1);
    sent.length = 0;
    assert.deepEqual(await reader.findOne('abc', { sgv: 1 }), []);
    assert.equal(sent.length, 1);
  });

  it('refuses excluded, mixed, and invalid projection forms before querying', async function () {
    const ast = cmp('eq', 'type', 'sgv');
    for (const projection of [
      { sgv: 0 },
      { sgv: 1, type: 0 },
      { sgv: 2 }
    ]) {
      await refused(reader.findFiltered(ast, { projection }), /projection/);
    }
    await refused(reader.findOne('abc', { sgv: 0 }), /projection/);
  });

  it('sorts lean rows by typed columns and extras, never the rebuilt document', function () {
    for (const [leanDomain, sort] of [['treatments', { created_at: -1, eventType: 1, notes: 1, date: 1, timestamp: 1 }],
      ['entries', { date: 1, identifier: 1, created_at: 1, sgv: -1, dateString: 1 }]]) {
      const order = compileSort(sort, new Params(), { lean: true, leanDomain });
      assert.doesNotMatch(order.orderBy, /\bdoc\b/, order.orderBy);
    }
  });

  it('binds every operand and field name rather than writing it into SQL', function () {
    const hostile = "x'); DROP TABLE entries; --";
    const params = new Params();
    const where = compileFilter(or(cmp('eq', 'type', hostile), and(cmp('exists', 'sgv', true),
      cmp('in', 'dateString', [hostile, 5])), cmp('eq', '_id', new ObjectId('1234567890abcdef12345678'))), params);
    const order = compileSort({ date: -1, _id: 1 }, params);
    assert.equal(order.unsortable, null, 'declared single-value sort keys need no array guard');
    for (const text of [where, order.orderBy]) {
      assert.ok(!text.includes(hostile) && !/\b(type|sgv|dateString|date)\b/.test(text.replace(/jsonb_typeof/g, '')), text);
    }
    assert.ok(params.values.includes(hostile));
    assert.ok(params.values.includes('1234567890abcdef12345678'));
    assert.ok(['type', 'sgv', 'dateString', 'date'].every(field => params.values.includes(field)));
  });

  it('seeks a lean locked write by the physical columns its filter pins, and by nothing else', function () {
    const seek = (ast, leanDomain) => { const params = new Params(); return { sql: compileLeanSeek(ast, params, { leanDomain }), values: params.values }; };
    const at = '2026-11-27T10:00:00.123Z';
    // The v1 treatments fallback key: created_at (canonical text is its instant) + eventType + client identity.
    const key = seek(fromMongo({ created_at: at, eventType: 'Temp Basal', syncIdentifier: 'abc' }), 'treatments');
    assert.equal(key.sql, "(r.created_ms = $1::bigint AND r.event_type = (SELECT label_key FROM nightscout.storage_labels " +
      "WHERE tenant_id=NULLIF(current_setting('app.current_tenant_id',true),'')::uuid AND kind='eventType' AND value = $2::text))");
    assert.deepEqual(key.values, [Date.parse(at), 'Temp Basal']);
    // Non-canonical text matches no lean treatment, as the filter compiles it.
    assert.equal(seek(fromMongo({ created_at: at.replace('Z', '+00:00') }), 'treatments').sql, 'false');
    // Every stored form of an identifier: an OR seeks only when every branch does.
    const oid = new ObjectId('1234567890abcdef12345678');
    const forms = seek(or(cmp('eq', 'identifier', 'x'), and(cmp('in', '_id', [oid]), cmp('in', 'identifier', [null, '', 0, false]))), 'treatments');
    assert.equal(forms.sql, "((r.identifier = ANY($1::text[]) AND r.identifier <> '') OR (r.object_id = ANY($2::bytea[])))");
    assert.deepEqual(forms.values[1], [Buffer.from('1234567890abcdef12345678', 'hex')]);
    assert.deepEqual(seek(cmp('eq', '_id', oid), 'entries').values[0], [Buffer.from('1234567890abcdef12345678', 'hex')]);
    // record-identity-parity, id-kind-number-removed: a lean row is keyed by its 12-byte ObjectId, so a
    // string or numeric _id operand names no physical key and seeks nothing.
    assert.deepEqual(seek(cmp('in', '_id', [5, null, '5']), 'entries'), { sql: 'false', values: [] });
    assert.equal(seek(cmp('eq', 'date', 1700000000000), 'entries').sql, 'r.date = $1::double precision');
    const fractional = 1700000000000 + 2 ** -12;
    assert.deepEqual(seek(cmp('eq', 'date', fractional), 'entries'), { sql: 'r.date = $1::double precision', values: [fractional] });
    // C3(2), F50: the clinical time seeks by range and by list, as leanLeaf compiles them.
    assert.deepEqual(seek(fromMongo({ date: { $gte: 1, $lt: 5 } }), 'entries'),
      { sql: '(r.date >= $1::double precision AND r.date < $2::double precision)', values: [1, 5] });
    assert.deepEqual(seek(cmp('in', 'date', [1, 2.5]), 'entries'), { sql: 'r.date = ANY($1::double precision[])', values: [[1, 2.5]] });
    assert.deepEqual(seek(fromMongo({ created_at: { $gt: at, $lte: '2026-11-28' } }), 'treatments'),
      { sql: '(r.created_ms >= $1::bigint AND r.created_ms < $2::bigint)', values: [Date.parse(at) + 1, Date.parse('2026-11-28T00:00:00.000Z')] });
    // A dropped branch leaves no parameter (API v3 autoPrune's OR of srvCreated, created_at and date), and a
    // dropped conjunct none between the kept ones.
    assert.deepEqual(seek(or(cmp('lt', 'srvCreated', 5), cmp('lt', 'created_at', at), cmp('lt', 'date', 5)), 'entries'), { sql: null, values: [] });
    assert.deepEqual(seek(and(cmp('lt', 'date', 5), or(cmp('lt', 'date', 1), cmp('eq', 'notes', 'n')), cmp('in', '_id', [oid])), 'entries'),
      { sql: '(r.date < $1::double precision AND r.object_id = ANY($2::bytea[]))', values: [5, [Buffer.from('1234567890abcdef12345678', 'hex')]] });
    // No seek: another domain's field, an unbounded branch, a non-numeric or empty date list, a text date range,
    // a negation, an empty identifier, no lean table.
    for (const [ast, domain] of [[fromMongo({ created_at: at }), 'entries'], [or(cmp('eq', 'identifier', 'x'), cmp('eq', 'notes', 'n')), 'treatments'],
      [cmp('in', 'date', ['1']), 'entries'], [cmp('in', 'date', []), 'entries'], [cmp('gte', 'date', '2026'), 'entries'], [cmp('gte', 'created_at', 1), 'treatments'],
      [cmp('gte', 'date', 1), 'treatments'], [cmp('ne', '_id', 'x'), 'entries'], [cmp('eq', 'identifier', ''), 'entries'], [cmp('eq', '_id', 'x'), undefined]]) {
      assert.equal(seek(ast, domain).sql, null, JSON.stringify(ast));
    }
  });

  it('requires an explicit connection and a plain table name', function () {
    assert.throws(() => entriesRead({}), /tenant-bound connection/);
    const connection = { query () {} };
    for (const table of ['entries; drop', 'a.b.c', '"entries"', '', 'Entries']) {
      assert.throws(() => entriesRead({ connection, table }), /plain table name/);
    }
  });
});
