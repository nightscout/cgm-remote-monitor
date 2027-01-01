'use strict';

// batch-partial-commit (round 3, O4): how an entries or treatments array is cut
// into chunks and written. Integration: tests/tenant-entries-batch-deadline.integration.test.js.
const assert = require('node:assert/strict');
const chunks = require('../lib/server/batch-chunks');
const batchDeadline = require('../lib/storage/batch-deadline');

const STEP = 300000, T0 = 1780000000000;
// Sent newest first, as Share catch-up and LibreLinkUp send.
const entries = n => Array.from({ length: n }, (_, i) => ({ type: 'sgv', sgv: 100, date: T0 - i * STEP }));

describe('batch-partial-commit chunks', function () {
  it('cuts in ascending time, whole chunks of the chunk size, sent order inside a chunk', function () {
    const cut = chunks.chunksOf(entries(120), 'entries', 50);
    assert.deepEqual(cut.map(c => c.length), [50, 50, 20]);
    assert.deepEqual(cut[0], Array.from({ length: 50 }, (_, i) => 70 + i), 'the oldest 50 first');
    assert.deepEqual(cut[2], Array.from({ length: 20 }, (_, i) => i));
  });
  it('keeps documents that share a time, an _id or an identifier in one chunk', function () {
    const docs = entries(6);
    docs[5].date = docs[0].date; // same (date, type) as the newest
    docs[3].identifier = 'same'; docs[1].identifier = 'same';
    docs[4]._id = '5f41abcdef00000000007a01'; docs[2]._id = '5F41ABCDEF00000000007A01';
    const cut = chunks.chunksOf(docs, 'entries', 1);
    const chunkOf = index => cut.findIndex(c => c.includes(index));
    assert.equal(chunkOf(5), chunkOf(0));
    assert.equal(chunkOf(3), chunkOf(1));
    assert.equal(chunkOf(4), chunkOf(2));
  });
  it('keys treatments by created_at', function () {
    const docs = [{ eventType: 'Note', created_at: '2026-01-01T00:10:00Z' }, { eventType: 'Note', created_at: '2026-01-01T00:00:00Z' }];
    assert.deepEqual(chunks.chunksOf(docs, 'treatments', 1), [[1], [0]]);
  });
  it('the PostgreSQL step chunks only an array of more than one; the MongoDB step plans every array whole', async function () {
    const intentOf = docs => ({ op: 'create', docs });
    const pg = fakeStep();
    await chunks.chunked(pg.step(), 'entries').planBatch(entries(120), intentOf).write();
    assert.equal(pg.writes.length, 3);
    const one = fakeStep();
    await chunks.chunked(one.step(), 'entries').planBatch(entries(1), intentOf).write();
    assert.deepEqual(one.writes.map(w => w.deadline), [undefined], 'a single document is one write, outside the batch deadline');
    const mongo = fakeStep();
    await require('../lib/storage/ports').wholeBatch(mongo.step()).planBatch(entries(120), intentOf).write();
    assert.deepEqual(mongo.writes.map(w => w.dates.length), [120]);
  });

  function fakeStep (failAt) {
    const writes = [];
    const step = {
      plan: intent => ({ docs: intent.docs }),
      write: async planned => {
        writes.push({ dates: planned.docs.map(d => d.date), deadline: batchDeadline.current() });
        if (writes.length === failAt) throw Object.assign(new Error('synthetic'), { code: 'X' });
        return { items: planned.docs.map((d, index) => ({ index, outcome: 'inserted', _id: 'id-' + d.date })) };
      }
    };
    return { step: () => step, writes };
  }
  it('writes each chunk under the batch deadline and answers one item per document at its own index', async function () {
    const docs = entries(120), f = fakeStep();
    const result = await chunks.plan(f.step, docs, 'entries', chunk => ({ op: 'create', docs: chunk })).write();
    assert.equal(f.writes.length, 3);
    assert(f.writes.every(w => w.deadline === chunks.DEADLINE_MS));
    assert(f.writes[0].dates.every(d => d < Math.min(...f.writes[1].dates)), 'ascending chunks');
    assert.deepEqual(result.items.map(i => i.index), docs.map((d, i) => i));
    assert.deepEqual(result.items.map(i => i._id), docs.map(d => 'id-' + d.date));
  });
  it('answers STORAGE_COMMIT_UNKNOWN when a chunk fails after one committed; a first-chunk failure is its own', async function () {
    const later = fakeStep(2);
    await assert.rejects(chunks.plan(later.step, entries(120), 'entries', c => ({ docs: c })).write(),
      err => err.code === 'STORAGE_COMMIT_UNKNOWN' && err.retryAfter === 1 && err.cause.code === 'X');
    assert.equal(later.writes.length, 2, 'no chunk is written after the failure');
    const first = fakeStep(1);
    await assert.rejects(chunks.plan(first.step, entries(120), 'entries', c => ({ docs: c })).write(), err => err.code === 'X');
  });
});
