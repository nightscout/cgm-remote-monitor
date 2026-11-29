'use strict';

// Source/interface checks. Real SQL and clinical recovery are opt-in separately.
const assert = require('node:assert/strict');
const { ObjectId } = require('mongodb');
const scope = require('../lib/storage/tenant-scope');
const readProjection = require('../lib/storage/postgres-projection-read');
const evaluator = require('../lib/data/tenant-projection-evaluator');
const { fromMongo } = require('../lib/storage/filter');
const { encodeDocument } = require('../lib/storage/postgres-identity');
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const id = '0123456789abcdef01234567';

describe('dormant tenant projection evaluator source contract', function () {
  let previous;
  beforeEach(() => { previous = scope.getTenancyMode(); scope.setTenancyMode('multi'); });
  afterEach(() => scope.setTenancyMode(previous));
  function source (extra = {}) {
    const calls = [];
    const documents = [{ _id: new ObjectId(id), type: 'sgv', date: 1000, sgv: 111 },
      { _id: id, type: 'sgv', date: 2000, sgv: 222 }];
    const connection = { async query (text, values) { calls.push({ text, values }); return { rows: documents.map(encodeDocument) }; } };
    return { calls, documents, reader: readProjection({ tenant: A, connection, logical: 'entries', documents,
      maxRows: 10, maxBytes: 10000, ...extra }) };
  }
  it('uses current filter/sort SQL and typed codec over an immutable read-only JSON source', async function () {
    const s = source();
    s.documents[0].sgv = -1;
    const rows = await scope.withTenant(A, () => s.reader.findFiltered(fromMongo({ type: 'sgv' }),
      { v1: true, sort: { date: -1, _id: -1 }, limit: 2, options: { normalize: false } }));
    assert.equal(typeof rows[0]._id.toHexString, 'function');
    assert.equal(typeof rows[1]._id, 'string');
    const call = s.calls[0];
    assert.match(call.text, /^SELECT id_kind, doc/);
    assert.match(call.text, /jsonb_to_recordset\(\$\d+::jsonb\)/);
    assert.match(call.text, /ORDER BY/);
    assert.match(call.text, /CASE id_kind/);
    assert.match(call.text, / LIMIT \$\d+/);
    assert.equal(JSON.parse(call.values.at(-1))[0].doc.sgv, 111);
    assert.equal(new Set(JSON.parse(call.values.at(-1)).map(row => row.id_kind)).size, 2);
    assert.deepEqual(Object.keys(s.reader).sort(), ['count', 'findFiltered', 'findOne', 'findOneFilter']);
  });
  it('refuses foreign and unbound calls before submitting SQL', async function () {
    const s = source();
    await assert.rejects(scope.withTenant(B, () => s.reader.findFiltered(null, { sort: { date: -1 } })), /tenant mismatch/);
    await assert.rejects(s.reader.findFiltered(null, { sort: { date: -1 } }), /tenant/i);
    assert.equal(s.calls.length, 0);
  });
  it('requires explicit count/byte bounds and preserves typed duplicate distinction', function () {
    assert.throws(() => source({ maxRows: undefined }), /bound/);
    assert.throws(() => source({ maxRows: 1 }), /bound/);
    assert.throws(() => source({ maxBytes: 1 }), /byte bound/);
    assert.throws(() => source({ documents: [{ _id: 'a' }, { _id: 'a' }] }), /duplicate typed/);
    assert.throws(() => source({ logical: 'unknown' }), /clinical domain/);
  });
  it('keeps existing unsupported read options and natural ordering refused', async function () {
    const s = source();
    await assert.rejects(scope.withTenant(A, () => s.reader.findFiltered(fromMongo({}), { v1: true, limit: 1 })), /without a sort/);
    await assert.rejects(scope.withTenant(A, () => s.reader.findFiltered(fromMongo({}), { v1: true, sort: { date: -1 }, madeUp: true })), /find option/);
    assert.equal(s.calls.length, 0);
  });
  function component (replay, suppliedConnection, suppliedStats, extra = {}, factory = evaluator) {
    const env = require('../lib/server/tenant-app/environment')({ settings: { enable: ['bgnow'] } });
    const connection = suppliedConnection || { async query () { throw new Error('No SQL allowed in this contract case'); } };
    const language = require('../lib/language')();
    return factory({ tenant: A, replay, connection, env, language, dbstats: suppliedStats || (async () => ({ dataSize: 0, indexSize: 0 })),
      maxRows: 10, maxBytes: 10000, ...extra });
  }
  it('replays the committed clinical reading at an explicit instant without widening its age window', async function () {
    const clock = require('./lib/views-replay/clock');
    const document = { _id: 'synthetic-crash', type: 'sgv', sgv: 123,
      date: 1793923200000, utcOffset: 0, srvModified: 1793923200001 };
    const original = JSON.stringify(document);
    let at, sqlCalls = 0;
    // The evaluator answers the views' reads in process (projection-memory-read,
    // evaluator cost lane A): no SQL is sent for them. The loader's numeric
    // date/isValid predicate still decides what the view sees at each instant.
    const connection = { async query () { sqlCalls++; throw new Error('No SQL expected for in-process projection reads'); } };
    const replay = { async reconcile () { return { checkpoint: document.srvModified,
      rows: [{ domain: 'entries', document }] }; } };
    clock.install();
    try {
      for (const [instant, expected] of [[document.date + 2 * 60000, 123],
        [document.date + 2 * 24 * 60 * 60000 + 1, undefined], [document.date + 2 * 60000, 123]]) {
        at = instant; clock.pin(at);
        const result = await component(replay, connection).evaluate({ at });
        assert.equal(result.properties.bgnow.mean, expected, 'clinical freshness follows the explicit replay instant');
        assert.equal(result.checkpoint, document.srvModified, 'clinical time does not change the committed watermark');
      }
    } finally { clock.uninstall(); }
    assert.equal(sqlCalls, 0, 'fresh, aged, and restored instants are read in process');
    assert.equal(JSON.stringify(document), original, 'evaluation never changes the committed document');
  });
  it('reads tenant statistics only for an enabled dbsize pill, at most once per interval', async function () {
    const clock = require('./lib/views-replay/clock');
    const at = Date.UTC(2026, 10, 6, 12);
    const document = { _id: 'stats-reading', type: 'sgv', sgv: 123, date: at - 60000,
      dateString: new Date(at - 60000).toISOString(), srvModified: at };
    const replay = { async reconcile () { return { checkpoint: at, rows: [{ domain: 'entries', document }] }; } };
    let reads = 0;
    const dbstats = async () => ({ dataSize: 1048576 * ++reads, indexSize: undefined });
    const pill = require('../lib/server/tenant-app/environment')({ settings: { enable: ['bgnow', 'dbsize'] } });
    clock.install(); clock.pin(at);
    try {
      const off = component(replay, undefined, dbstats, { includeFrame: true });
      const quiet = await off.evaluate({ at });
      assert.equal(reads, 0, 'no statistics read without the dbsize pill');
      assert.deepEqual(quiet.frame.dbstats, {}, 'the frame carries the loader\'s empty statistics');
      const on = component(replay, undefined, dbstats, { includeFrame: true, env: pill, statsTtlMs: 60000 });
      const first = await on.evaluate({ at });
      assert.equal(reads, 1);
      assert.equal(first.properties.dbsize.totalDataSize, 1);
      clock.pin(at + 59999);
      await on.evaluate({ at: at + 59999 });
      assert.equal(reads, 1, 'reused inside the interval');
      clock.pin(at + 60000);
      const later = await on.evaluate({ at: at + 60000 });
      assert.equal(reads, 2, 're-read once the interval has passed');
      assert.equal(later.properties.dbsize.totalDataSize, 2);
      assert.throws(() => component(replay, undefined, dbstats, { statsTtlMs: -1 }), /statistics interval/);
    } finally { clock.uninstall(); }
  });
  it('optionally emits a bounded browser frame from the evaluated working set', async function () {
    const clock = require('./lib/views-replay/clock');
    const at = Date.UTC(2026, 10, 6, 12);
    const document = { _id: 'frame-reading', type: 'sgv', sgv: 123, date: at - 60000,
      dateString: new Date(at - 60000).toISOString(), srvModified: at };
    const replay = { async reconcile () { return { checkpoint: at, rows: [{ domain: 'entries', document }] }; } };
    clock.install(); clock.pin(at);
    try {
      const ordinary = await component(replay).evaluate({ at });
      assert.equal(Object.hasOwn(ordinary, 'frame'), false, 'default output contract is unchanged');
      const v = component(replay, undefined, undefined, { includeFrame: true });
      const result = await v.evaluate({ at });
      assert.equal(result.properties.bgnow.mean, 123);
      assert.equal(result.frame.sgvs[0].mgdl, result.properties.bgnow.mean);
      assert.equal(result.frame.delta, false);
      assert.equal(result.frame.lastUpdated, at);
      const originalFrame = JSON.stringify(result.frame);
      const later = await v.evaluateTime({ at: at + 1000 });
      later.frame.sgvs[0].mgdl = -1;
      assert.equal(JSON.stringify(result.frame), originalFrame, 'published frames do not alias later clinical working data');
      assert.equal(document.sgv, 123, 'frame mutation cannot change committed clinical input');
      assert.throws(() => component(replay, undefined, undefined, { includeFrame: 'yes' }), /frame selection/);
    } finally { clock.uninstall(); }
  });
  // Decision evaluator-memory-round4, C1: after the durable commit the component keeps no frame.
  it('releases the retained frame only for the committed result', async function () {
    const clock = require('./lib/views-replay/clock');
    const at = Date.UTC(2026, 10, 6, 12);
    const document = { _id: 'frame-release', type: 'sgv', sgv: 123, date: at - 60000, dateString: new Date(at - 60000).toISOString(), srvModified: at };
    const replay = { async reconcile () { return { checkpoint: at, rows: [{ domain: 'entries', document }] }; } };
    clock.install(); clock.pin(at);
    try {
      const v = component(replay, undefined, undefined, { includeFrame: true });
      const first = await v.evaluate({ at }), text = JSON.stringify(first.frame);
      const later = await v.evaluateTime({ at: at + 1000 });
      v.release(first);
      assert.equal(v.last(), later, 'AN_EARLIER_RESULT_RELEASES_NOTHING');
      v.release(later);
      const kept = v.last();
      assert.equal(Object.hasOwn(kept, 'frame'), false, 'COMMITTED_RESULT_KEEPS_NO_FRAME');
      const { frame, ...rest } = later;
      assert.deepEqual(kept, rest);
      assert.equal(JSON.stringify(first.frame), text, 'THE_CALLER_KEEPS_ITS_FRAME');
      assert.equal(JSON.stringify(later.frame), JSON.stringify({ ...first.frame, lastUpdated: at + 1000 }));
      v.release(kept); assert.equal(v.last(), kept);
    } finally { clock.uninstall(); }
  });
  it('does not retain or publish when replay commit refuses', async function () {
    const v = component({ async reconcile () { throw new Error('COMMIT refused'); } });
    await assert.rejects(v.evaluate(), /COMMIT refused/);
    assert.equal(v.last(), null);
  });
  it('publishes only completed clinical content for level windows while retaining legacy snapshot rows', async function () {
    const clock = require('./lib/views-replay/clock'), at = Date.UTC(2026, 10, 16, 12);
    const document = { _id: 'synthetic-stream', type: 'sgv', sgv: 123, date: at - 60000, rawOnly: 'synthetic-private-extension' };
    const replay = level => ({ level, async window () { return { checkpoint: at, rows: [{ domain: 'entries', document }] }; }, async reconcile () { return { checkpoint: at, rows: [{ domain: 'entries', document }] }; } });
    const criterion = async factory => {
      const v = component(replay(true), undefined, undefined, { includeFrame: true }, factory);
      try {
        for (const result of [await v.evaluate({ at }), await v.evaluateTime({ at: at + 1000 })]) {
          assert.equal(result.properties.bgnow.mean, 123);assert.equal(result.frame.sgvs[0].mgdl, 123);
          assert.equal(Object.hasOwn(result, 'encodedRows'), false, 'LEVEL_COMPLETION_MUST_NOT_DUPLICATE_RAW_CLINICAL_INPUT');
          assert(!JSON.stringify(result).includes(document.rawOnly), 'RAW_EXTENSION_MUST_NOT_ENTER_COMPLETED_OUTPUT');
        }
      } finally { v.close(); }
    };
    clock.install();clock.pin(at);
    try {
      await criterion(evaluator);
      const broken = require('./lib/clinical-working-set/control')('../lib/data/tenant-projection-evaluator', 'replay.level === true ? {} : { encodedRows: input.rows }', '{ encodedRows: input.rows }');
      await assert.rejects(criterion(broken), /LEVEL_COMPLETION_MUST_NOT_DUPLICATE/);await criterion(evaluator);
      const legacy = component(replay(false), undefined, undefined, { includeFrame: true });
      try { assert.equal((await legacy.evaluate({ at })).encodedRows[0].doc.rawOnly, document.rawOnly); }
      finally { legacy.close(); }
    } finally { clock.uninstall(); }
  });
  it('retries clinical computation after a downstream failure despite unchanged snapshot progress', async function () {
    let acquisitions = 0, fail = false;
    // Downstream of the input COMMIT: the acquisition statistics read (the
    // views' own reads are in process since cost lane A and cannot fail here).
    const v = component({ async reconcile (bounds) {
      assert.deepEqual(bounds, { maxRows: 10, maxBytes: 10000, signature: true }, 'the evaluator also records the snapshot change signature');
      acquisitions++;
      return { checkpoint: 1, progress: 'current-snapshot', rows: [] };
    } }, undefined, async () => {
      if (fail) throw new Error('Synthetic downstream clinical read failure');
      return { dataSize: 0, indexSize: 0 };
    }, { env: require('../lib/server/tenant-app/environment')({ settings: { enable: ['bgnow', 'dbsize'] } }), statsTtlMs: 0 });
    const instant = Date.UTC(2026, 10, 6, 12);
    const first = await v.evaluate({ at: instant });
    fail = true;
    await assert.rejects(v.evaluate({ at: instant }), /downstream clinical read failure/);
    assert.equal(v.last(), first);
    fail = false;
    const retry = await v.evaluate({ at: instant });
    assert.equal(acquisitions, 3, 'unchanged input checkpoint never suppresses a clinical retry');
    assert.equal(retry.checkpoint, first.checkpoint);
    assert.deepEqual(retry.properties, first.properties);
  });
  it('evaluates time-only from successful retained input without acquisition or statistics reload', async function () {
    let acquisitions = 0, statistics = 0;
    const v = component({ async reconcile () { acquisitions++; return { checkpoint: 7, rows: [] }; } },
      { async query () { return { rows: [] }; } }, async () => { statistics++; return { dataSize: 0, indexSize: 0 }; },
      { env: require('../lib/server/tenant-app/environment')({ settings: { enable: ['bgnow', 'dbsize'] } }) });
    await assert.rejects(v.evaluateTime(), /no successful retained input/, 'M5_EVAL_TIME_COMPONENT time-only cannot bootstrap acquisition');
    const first = await v.evaluate({ at: 1000 });
    const time = await v.evaluateTime({ at: 2000 });
    assert.equal(acquisitions, 1, 'M5_EVAL_TIME_COMPONENT no acquisition from time tick');
    assert.equal(statistics, 1, 'M5_EVAL_TIME_COMPONENT retains acquisition statistics');
    assert.equal(time.checkpoint, first.checkpoint);
    assert.equal(time.trigger, 'time-only');
    assert.equal(time.evaluationRevision, first.evaluationRevision + 1);
    assert.equal(time.now, 2000);
  });
  it('enforces tenant scope before replay and retained-state access', async function () {
    let reads = 0;
    const v = component({ async reconcile () { reads++; } });
    await assert.rejects(scope.withTenant(B, () => v.evaluate()), /tenant scope/);
    assert.throws(() => scope.withTenant(B, () => v.last()), /tenant scope/);
    assert.equal(reads, 0);
  });
  it('refuses concurrent evaluation and late publication after close', async function () {
    let release;
    const v = component({ reconcile: () => new Promise(resolve => { release = resolve; }) });
    const first = v.evaluate();
    await assert.rejects(v.evaluate(), /already running/);
    v.close();
    release({ checkpoint: 1, rows: [] });
    await assert.rejects(first, /closed/);
    assert.throws(() => v.last(), /closed/);
  });
  it('refuses incomplete, unsupported and over-bound recovered output before SQL', async function () {
    for (const output of [undefined, { checkpoint: -1, rows: [] },
      { checkpoint: 1, rows: [{ domain: 'other', document: { _id: 'one' } }] },
      { checkpoint: 1, rows: Array.from({ length: 11 }, (_, i) => ({ domain: 'entries', document: { _id: String(i) } })) },
      { checkpoint: 1, rows: [{ domain: 'entries', document: { _id: 'large', text: 'x'.repeat(10001) } }] }]) {
      const v = component({ async reconcile () { return output; } });
      await assert.rejects(v.evaluate(), /invalid|bound|unsupported/);
      assert.equal(v.last(), null);
    }
  });
});
