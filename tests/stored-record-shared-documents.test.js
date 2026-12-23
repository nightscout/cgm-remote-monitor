'use strict';

// BF-296: the level evaluator's loader reads documents that share a retained
// source's frozen children (projection-memory-read.js shareDocuments). A key
// in such a child that shadows an Object.prototype method is ignored on the
// record's own copy of that child: the load completes, the record is kept
// without the key, and the shared source is never written. Before the fix
// the guard deleted the key from the frozen child; the refused delete was
// thrown on as a write to shared state, out of a loader callback, and the
// process exited. Synthetic values only.

const should = require('should');
const { ObjectId } = require('mongodb');
const projectionMemoryRead = require('../lib/storage/projection-memory-read');
const acquisition = require('../lib/data/private-acquisition');
const runWithCallback = require('../lib/storage/run-with-callback');

const now = Date.now();
const iso = t => new Date(t).toISOString();

// One record per sourced kind (views/index.js SOURCED_KINDS), each with a
// shadowing key one level down and one two frozen levels down.
const RECORDS = {
  entries: { type: 'sgv', sgv: 120, date: now - 60000, dateString: iso(now - 60000), device: 'synthetic',
    meta: { toString: 1, kept: 'a' }, deep: { inner: { valueOf: 'x', kept: 'b' } } },
  treatments: { eventType: 'Note', notes: 'synthetic', created_at: iso(now - 60000), enteredBy: 'synthetic',
    boluscalc: { toString: 1, kept: 'a' }, deep: { inner: { valueOf: 'x', kept: 'b' } } },
  devicestatus: { created_at: iso(now - 60000), device: 'synthetic',
    pump: { reservoir: 50, toString: 1 }, deep: { inner: { valueOf: 'x', kept: 'b' } } }
};

function snapshot (value) {
  return JSON.parse(JSON.stringify(value));
}

// Load one kind through the real loader, its read answered by the projection
// memory reader with shared documents, as the level evaluator reads it.
function loadShared (kind, done) {
  const encoded = [{ id_kind: 'objectid', doc: { _id: new ObjectId().toHexString(), ...RECORDS[kind] } }];
  const rows = projectionMemoryRead.rowsOf(encoded);
  const documentSources = new WeakMap();
  const reader = projectionMemoryRead({ rows, documentSources, shareDocuments: true, dottedDomain: kind });
  const empty = (q, cb) => runWithCallback(async () => [], cb);
  // Only the window read shares documents: the targeted treatment reads
  // (count: 1) are given children of their own (views/index.js privatise).
  const shared = (q, cb) => q && q.count ? empty(q, cb)
    : runWithCallback(() => reader.findFiltered(null, { options: { normalize: false } }), cb);
  const lists = { entries: empty, treatments: empty, devicestatus: empty, [kind]: shared };
  const source = rows[0].doc;
  const before = snapshot(source);
  const lctx = acquisition.createContext({
    settings: {}, language: { translate: t => t },
    entries: { list: lists.entries }, treatments: { list: lists.treatments }, activity: { list: empty },
    devicestatus: { list: lists.devicestatus },
    profile: { last: cb => cb(null, []) }, food: { list: cb => cb(null, []) },
    store: { db: { stats: () => Promise.resolve(null) } }
  }, { current: new Map(), previous: null, documentSources });
  const env = { settings: {}, extendedSettings: {} };
  acquisition.load(env, lctx, { lastUpdated: now, frame: false, shareCache: true }, (err, ddata) => done(err, ddata, source, before, lctx));
}

function loaded (kind, ddata) {
  if (kind === 'entries') return (ddata.sgvs || []).concat(ddata.mbgs || [], ddata.cals || []);
  return ddata[kind] || [];
}

const quiet = fn => function (done) {
  const warn = console.warn;
  console.warn = () => {};
  fn(err => { console.warn = warn; done(err); });
};

describe('stored records in the level evaluator\'s shared documents (BF-296)', function () {
  this.timeout(10000);

  it('the source children are frozen and hold the shadowing keys (control on the fixture)', function () {
    const rows = projectionMemoryRead.rowsOf([{ id_kind: 'objectid', doc: { _id: new ObjectId().toHexString(), ...RECORDS.devicestatus } }]);
    const reader = projectionMemoryRead({ rows, documentSources: new WeakMap(), shareDocuments: true, dottedDomain: 'devicestatus' });
    return reader.findFiltered(null, { options: { normalize: false } }).then(docs => {
      Object.isFrozen(docs[0].pump).should.be.true();
      docs[0].pump.should.equal(rows[0].doc.pump);
      Object.prototype.hasOwnProperty.call(docs[0].pump, 'toString').should.be.true();
    });
  });

  for (const kind of Object.keys(RECORDS)) {
    it(kind + ': the load completes, the record is kept without the key, the shared source is unchanged', quiet(function (done) {
      loadShared(kind, (err, ddata, source, before, lctx) => {
        try {
          should.not.exist(err);
          const records = loaded(kind, ddata);
          records.length.should.equal(1);
          const record = records[0];
          // Kept: its other fields are read.
          if (kind === 'entries') record.mgdl.should.equal(120);
          if (kind === 'treatments') record.notes.should.equal('synthetic');
          if (kind === 'devicestatus') record.pump.reservoir.should.equal(50);
          // The shadowing keys are gone from what was loaded; their siblings stay.
          // The loader's sgvs are built from fields; the entry itself is in the cache.
          const raw = kind === 'entries' ? lctx.cache.getDataRef('entries')[0] : record;
          {
            const child = { entries: raw.meta, treatments: raw.boluscalc, devicestatus: raw.pump }[kind];
            Object.prototype.hasOwnProperty.call(child, 'toString').should.be.false();
            Object.prototype.hasOwnProperty.call(raw.deep.inner, 'valueOf').should.be.false();
            raw.deep.inner.kept.should.equal('b');
            String(child).should.equal('[object Object]');
          }
          // The shared source is never written.
          snapshot(source).should.eql(before);
          Object.isFrozen(source).should.be.true();
          done();
        } catch (e) { done(e); }
      });
    }));
  }

  it('a frozen object with a shadowing key is replaced by its own copy, never written', function () {
    const recordGuard = require('../lib/data/stored-record-guard');
    const inner = Object.freeze({ valueOf: 'x', kept: 1 });
    const child = Object.freeze({ toString: 1, inner, other: Object.freeze({ a: 1 }) });
    const record = { _id: 'r', child };
    const fields = [];
    recordGuard.ignoreShadowingKeys(record, f => fields.push(f)).should.equal(record);
    fields.should.eql(['child.toString', 'child.inner.valueOf']);
    record.child.should.not.equal(child);
    record.child.should.eql({ inner: { kept: 1 }, other: { a: 1 } });
    record.child.other.should.equal(child.other); // untouched children are not copied
    child.toString.should.equal(1);
    inner.valueOf.should.equal('x');
    // A frozen record itself is given back as its own copy.
    const frozenRecord = Object.freeze({ _id: 'f', toString: 1 });
    const kept = recordGuard.ignoreShadowingKeys(frozenRecord);
    kept.should.not.equal(frozenRecord);
    kept.should.eql({ _id: 'f' });
    recordGuard.forContext({}).isolate('treatments', [frozenRecord], r => recordGuard.ignoreShadowingKeys(r)).should.eql([{ _id: 'f' }]);
  });
});
