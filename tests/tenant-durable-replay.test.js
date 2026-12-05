'use strict';

// Source protocol only; fake connection is not PostgreSQL/RLS acceptance.
const assert = require('node:assert/strict');
const replay = require('../lib/storage/postgres-durable-replay');
const scope = require('../lib/storage/tenant-scope');
const { validateCatalogue } = require('../lib/migrations/catalogue');
const A = '11111111-1111-4111-8111-111111111111';

describe('dormant durable replay source protocol', function () {
  let previous, signatureMode = false;
  beforeEach(function () { previous = scope.getTenancyMode(); scope.setTenancyMode('multi'); });
  afterEach(function () { scope.setTenancyMode(previous); });

  it('compares recovered documents with stored typed metadata and rejects flattened or swapped kinds', function () {
    const { ObjectId } = require('mongodb');
    const { assertDocuments } = require('./fixtures/tenant-durable-replay');
    const id = '0123456789abcdef01234567';
    const stored = [
      { id_kind: 'objectid', doc: { _id: id, sgv: 111, nested: { value: null } } },
      { id_kind: 'string', doc: { _id: id, sgv: 112, nested: { value: false } } }
    ];
    const actual = [{ ...stored[0].doc, _id: new ObjectId(id) }, { ...stored[1].doc }];
    assertDocuments(actual, stored);
    assert.throws(() => assertDocuments(stored.map(row => ({ ...row.doc })), stored), assert.AssertionError);
    const swapped = stored.map(row => ({ ...row, id_kind: row.id_kind === 'string' ? 'objectid' : 'string' }));
    assert.throws(() => assertDocuments(actual, swapped), assert.AssertionError);
    assert.throws(() => assertDocuments([{ ...actual[0], nested: { value: false } }, actual[1]], stored), assert.AssertionError);
  });

  function fixture (overrides = {}) {
    const calls = [];
    let saved, floor = 0, deletedFloor = 0, source = [], failUpdate = false, failCommit = false;
    const compareText = (a, b) => Buffer.from(a).compare(Buffer.from(b));
    const orderedKinds = ['string', 'objectid']; // id-kind-number-removed: ID_KIND_RANK has no number kind
    const compareIdentity = (a, b) => compareText(a.domain, b.domain) ||
      orderedKinds.indexOf(a.id_kind) - orderedKinds.indexOf(b.id_kind) || compareText(a.doc._id, b.doc._id);
    const compare = (a, b) => a.stamp - b.stamp || compareIdentity(a, b);
    const cursor = (domain, kindRank, id) => {
      assert.equal(Number.isInteger(kindRank), true);
      assert.ok(orderedKinds[kindRank]);
      return { domain, id_kind: orderedKinds[kindRank], doc: { _id: id } };
    };
    const connection = {
      async snapshotTransaction (fn) {
        calls.push('SNAPSHOT');
        const before = structuredClone(saved);
        try {
          const value = await fn();
          if (failCommit) throw new Error('synthetic commit failure');
          calls.push('COMMIT');
          return value;
        } catch (error) { saved = before; calls.push('ROLLBACK'); throw error; }
      },
      async query (sql, values) {
        calls.push({ sql, values });
        if (sql.startsWith('SELECT checkpoint') && sql.includes('projection IS NULL AS empty')) return { rows: saved
          ? [{ checkpoint: saved.checkpoint, contract_digest: saved.contract_digest, empty: saved.projection === null, bound_tenant: scope.currentTenant() }] : [] };
        // The head read returns the transaction's tenant binding (C6(3), D5 C').
        if (sql.startsWith('SELECT checkpoint')) return { rows: saved ? [{ ...structuredClone(saved), bound_tenant: scope.currentTenant() }] : [] };
        if (sql.startsWith('SELECT projection')) return { rows: saved ? [{ projection: structuredClone(saved.projection) }] : [] };
        if (sql.startsWith('SELECT last_stamp')) return { rows: [{ last_stamp: String(floor) }] };
        if (sql.startsWith('SELECT 1')) return { rows: [] };
        // The evaluator change signature: the write clock pair (decision
        // write-clock-complete: every supported write advances last_stamp; a
        // hard delete also advances last_delete_stamp).
        if (sql.startsWith('SELECT /* evaluator-change-signature */')) return { rows: [{ stamp: String(floor), deleted: String(deletedFloor) }] };
        if (sql.startsWith('SELECT count(*)')) return { rows: [{ row_count: String(source.length),
          document_bytes: String(source.reduce((n, row) => n + Buffer.byteLength(JSON.stringify(row.doc)), 0)) }] };
        if (sql.startsWith('SELECT domain') && sql.includes('snapshot_source')) {
          const after = values.length === 4 ? cursor(...values.slice(0, 3)) : null;
          return { rows: source.filter(row => !after || compareIdentity(row, after) > 0).sort(compareIdentity)
            .slice(0, values.at(-1)).map(row => structuredClone(row)) };
        }
        if (sql.startsWith('SELECT domain')) {
          const after = values.length === 7 ? { stamp: values[2], ...cursor(...values.slice(3, 6)) } : null;
          return { rows: source.filter(row => row.stamp > values[0] && row.stamp <= values[1] &&
            (!after || compare(row, after) > 0)).sort(compare).slice(0, values.at(-1)).map(row => structuredClone(row)) };
        }
        assert.equal(sql.startsWith('UPDATE'), true);
        assert.equal(values[0], A);
        if (failUpdate) throw new Error('synthetic checkpoint failure');
        saved = { checkpoint: values[2], projection: JSON.parse(values[3]), contract_digest: values[4] };
        return { rowCount: 1 };
      }
    };
    const options = { connection, checkpointTable: 'replay_test.tenant_consumer_checkpoint',
      clockTable: 'clock_test.tenant_write_clock', domains: { entries: 'entries_test.entries' },
      consumer: 'evaluator', projectionVersion: 'v1', pageSize: 1, maxRows: 10, ...overrides };
    const consumer = replay(options);
    const row = (id, kind, modified, value, valid = true) => ({ domain: 'entries', id_kind: kind, stamp: modified,
      doc: { _id: id, srvModified: modified, sgv: value, isValid: valid } });
    return { consumer, connection, options, calls, row,
      provision (projection = null, checkpoint = 0, digest = consumer.digest) {
        saved = { checkpoint, contract_digest: digest, projection };
      },
      setSource (rows, high, deleted = deletedFloor) { source = rows; floor = high; deletedFloor = deleted; },
      // A supported write in place: it advances the tenant write clock in its
      // own transaction (decision write-clock-complete).
      write () { floor++; },
      saved: () => structuredClone(saved),
      reorderSaved () {
        const reorder = value => Array.isArray(value) ? value.map(reorder)
          : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, reorder(value[key])])) : value;
        saved = reorder(saved);
      },
      failUpdate () { failUpdate = true; }, failCommit () { failCommit = true; },
      reconcile: (bounds = { maxRows: 10, maxBytes: 10000 }) => scope.withTenant(A, () => consumer.reconcile(
        signatureMode ? { ...bounds, signature: true } : bounds)),
      run: () => scope.withTenant(A, () => consumer.catchUp()) };
  }

  it('publishes independent decoded rows only after commit for snapshot and stamped replay', async function () {
    for (const method of ['reconcile', 'run']) {
      const f = fixture(); f.provision();
      const row = f.row('one', 'string', 1, 111);
      row.doc.extension = { values: [1, 2] };
      f.setSource([row], 1);
      const first = await f[method]();
      assert.equal(f.calls.at(-1), 'COMMIT');
      first.rows[0].document.extension.values.push(3);
      assert.deepEqual(f.saved().projection[0].doc.extension.values, [1, 2]);
      assert.deepEqual((await f[method]()).rows[0].document.extension.values, [1, 2]);
      f.failCommit();
      await assert.rejects(f[method](), /synthetic commit failure/);
      assert.deepEqual(f.saved().projection[0].doc.extension.values, [1, 2]);
    }
  });

  it('requires declared snapshot capability and explicit caller-selected bounds', function () {
    assert.throws(() => replay({ connection: { query () {}, transaction () {} } }), /snapshotTransaction/);
    assert.throws(() => fixture({ maxRows: undefined }), /pageSize and maxRows/);
    assert.throws(() => fixture({ checkpointTable: 'public.checkpoints' }), /non-system/);
  });

  it('refuses unbound and missing operator provisioning before replay', async function () {
    const f = fixture();
    await assert.rejects(f.consumer.catchUp(), /no tenant bound/);
    await assert.rejects(f.run(), /REPLAY_NOT_PROVISIONED/);
    assert.equal(f.calls.some(call => call.sql && call.sql.startsWith('UPDATE')), false);
  });

  it('bootstraps at an advanced checkpoint and preserves a typed tied cohort split across pages', async function () {
    const f = fixture();
    f.provision(null, 4);
    f.setSource([f.row('0123456789abcdef01234567', 'objectid', 2, 101),
      f.row('0123456789abcdef01234567', 'string', 2, 102)], 4);
    const result = await f.run();
    assert.equal(result.bootstrapped, true);
    assert.equal(result.rows.length, 2, 'bootstrap must not resume advanced cursor into empty projection');
    assert.equal(typeof result.rows[1].document._id.toHexString, 'function');
    assert.equal(typeof result.rows[0].document._id, 'string');
    assert.equal(result.checkpoint, 4);
    assert.equal(f.calls.at(-1), 'COMMIT');
  });

  // id-kind-number-removed: the numeric-versus-string tie arm is retired; a tie of two ObjectIds keeps the continuation.
  it('continues past tied identities in both replay modes', async function () {
    const low = '00000000000000000000002a', high = 'ff000000000000000000002a';
    for (const method of ['reconcile', 'run']) {
      const f = fixture();
      f.provision();
      f.setSource([f.row(high, 'objectid', 2, 101), f.row(low, 'objectid', 2, 102)], 2);
      const result = await f[method]();
      assert.deepEqual(result.rows.map(row => String(row.document._id)), [low, high]);
      assert.deepEqual(f.saved().projection.map(row => row.doc._id), [low, high]);
    }
  });

  it('restarts from durable projection, avoids duplicate application, and applies soft deletes', async function () {
    const f = fixture(); f.provision();
    f.setSource([f.row('id', 'string', 1, 101)], 1);
    await f.run();
    const saved = f.saved();
    const duplicate = await f.run();
    assert.equal(duplicate.changed, false);
    assert.deepEqual(f.saved(), saved);
    assert.equal(duplicate.rows[0].document.sgv, 101);
    f.setSource([f.row('id', 'string', 2, 101, false)], 2);
    const deleted = await f.run();
    assert.deepEqual(deleted.rows, []);
    assert.equal(deleted.checkpoint, 2);
  });

  it('rebuilds incompatible projections from all visible rows rather than keeping a stale cache', async function () {
    const f = fixture(); f.provision([{ broken: true }], 5, '0'.repeat(64));
    f.setSource([f.row('id', 'string', 2, 111)], 5);
    const result = await f.run();
    assert.equal(result.bootstrapped, true);
    assert.equal(result.rows[0].document.sgv, 111);
    assert.equal(f.saved().contract_digest, f.consumer.digest);
  });

  it('rebuilds a saved ObjectId-first tied cohort after the read order changes', async function () {
    const { createHash } = require('node:crypto');
    const f = fixture();
    const id = '0123456789abcdef01234567';
    const old = [f.row(id, 'objectid', 3, 101), f.row(id, 'string', 3, 102)];
    const digest = createHash('sha256').update(JSON.stringify([f.options.projectionVersion, Object.entries(f.options.domains)])).digest('hex');
    f.provision(old, 3, digest);
    f.setSource(old, 3);
    const result = await f.run();
    assert.equal(result.bootstrapped, true);
    assert.deepEqual(result.rows.map(row => row.document.sgv), [102, 101]);
    assert.equal(f.saved().contract_digest, f.consumer.digest);
  });

  it('rolls back projection/checkpoint on failure and returns no uncommitted result', async function () {
    for (const method of ['failUpdate', 'failCommit']) {
      const f = fixture(); f.provision(); f.setSource([f.row('id', 'string', 1, 110)], 1);
      const before = f.saved(); f[method]();
      await assert.rejects(f.run(), /synthetic/);
      assert.deepEqual(f.saved(), before);
      assert.equal(f.calls.at(-1), 'ROLLBACK');
    }
  });

  it('refuses incomplete over-bound replay without advancing its checkpoint', async function () {
    const f = fixture({ maxRows: 1 }); f.provision();
    f.setSource([f.row('a', 'string', 1, 110), f.row('b', 'string', 1, 111)], 1);
    const before = f.saved();
    await assert.rejects(f.run(), /REPLAY_ROW_BOUND/);
    assert.deepEqual(f.saved(), before);
  });

  it('bounds scanned soft-deleted rows even when the retained projection would be empty', async function () {
    const f = fixture({ maxRows: 1 }); f.provision();
    f.setSource([f.row('a', 'string', 1, 110, false), f.row('b', 'string', 1, 111, false)], 1);
    const before = f.saved();
    await assert.rejects(f.run(), /REPLAY_ROW_BOUND/);
    assert.deepEqual(f.saved(), before);
  });

  // Every current-snapshot test runs twice: as realtime calls reconcile, and
  // as the evaluator does, with the change signature (evaluator cost lane E:
  // a signature-verified unchanged snapshot skips the projection read-back,
  // deep compare and copies; nothing a caller sees may differ).
  for (const withSignature of [false, true]) describe(withSignature ? 'current snapshot, with the change signature' : 'current snapshot', function () {
  beforeEach(() => { signatureMode = withSignature; });
  afterEach(() => { signatureMode = false; });
  it('replaces full current identities without floor movement and includes unstamped typed current state', async function () {
    const f = fixture(); f.provision();
    const id = '0123456789abcdef01234567';
    const activity = { domain: 'entries', id_kind: 'objectid', stamp: null, doc: { _id: id, sgv: 222 } };
    f.setSource([f.row(id, 'string', 1, 111), activity], 1);
    const first = await f.reconcile();
    assert.equal(first.rows.length, 2);
    assert.equal(first.progress, 'current-snapshot');
    assert.equal(f.saved().contract_digest, f.consumer.snapshotDigest);
    activity.doc.sgv = 333;
    assert.equal((await f.reconcile()).rows.find(row => typeof row.document._id !== 'string').document.sgv, 333, 'M5_SNAPSHOT_UNSTAMPED_UPDATE unchanged floor must refresh current values');
    f.setSource([activity], 1);
    const afterDelete = await f.reconcile();
    assert.equal(afterDelete.checkpoint, first.checkpoint);
    assert.equal(afterDelete.rows.length, 1, 'M5_SNAPSHOT_ABSENCE_TYPED_CURRENT physical source absence replaces saved key');
    assert.equal(typeof afterDelete.rows[0].document._id.toHexString, 'function');
    activity.doc.sgv = 333;
    assert.equal((await f.reconcile()).rows[0].document.sgv, 333);
    f.setSource([], 1);
    assert.deepEqual((await f.reconcile()).rows, []);
  });

  it('does not UPDATE semantically unchanged JSONB-reordered projection but preserves array order', async function () {
    const f = fixture(); f.provision();
    const row = f.row('one', 'string', 1, 111);
    row.doc.extension = { z: [1, 2, { z: true, a: 'typed' }], a: null };
    f.setSource([row], 1); await f.reconcile();
    f.reorderSaved();
    const before = f.saved(), updates = () => f.calls.filter(call => call.sql && call.sql.startsWith('UPDATE')).length;
    const count = updates(), scans = f.calls.filter(call => call.sql && call.sql.startsWith('SELECT count(*)')).length;
    const unchanged = await f.reconcile();
    assert.equal(unchanged.changed, false, 'M5_JSONB_SEMANTIC_EQUAL unchanged object keys must not trigger replacement');
    assert.equal(updates(), count, 'M5_JSONB_SEMANTIC_EQUAL unchanged floor/state issues no UPDATE');
    assert.equal(f.calls.filter(call => call.sql && call.sql.startsWith('SELECT count(*)')).length, scans + 1,
      'unchanged floor still performs full current-state acquisition');
    assert.deepEqual(f.saved(), before);
    row.doc.extension.z.reverse(); f.write();
    const changed = await f.reconcile();
    assert.equal(changed.changed, true, 'JSON arrays retain order semantics');
    assert.equal(updates(), count + 1);
    row.doc.extension.z[0].z = 'true'; f.write();
    assert.equal((await f.reconcile()).changed, true, 'scalar types retain their semantics');
    assert.equal(updates(), count + 2);
  });

  it('requires explicit snapshot bounds and rolls back row, byte, update and commit refusals', async function () {
    const f = fixture(); f.provision(); f.setSource([f.row('a', 'string', 1, 111)], 1);
    await f.reconcile(); const before = f.saved();
    await assert.rejects(f.reconcile({ maxRows: 1 }), /row\/byte bounds/);
    f.setSource([f.row('a', 'string', 1, 111), f.row('b', 'string', 1, 222)], 1);
    await assert.rejects(f.reconcile({ maxRows: 1, maxBytes: 10000 }), /SNAPSHOT_ROW_BOUND/, 'M5_SNAPSHOT_BOUND_REFUSAL row refusal before persistence');
    await assert.rejects(f.reconcile({ maxRows: 10, maxBytes: 1 }), /SNAPSHOT_BYTE_BOUND/);
    const docs = f.row('x', 'string', 1, 111);
    f.setSource([docs], 1);
    await assert.rejects(f.reconcile({ maxRows: 10, maxBytes: Buffer.byteLength(JSON.stringify(docs.doc)) + 1 }), /SNAPSHOT_BYTE_BOUND/);
    assert.deepEqual(f.saved(), before);
    for (const fail of ['failUpdate', 'failCommit']) {
      const g = fixture(); g.provision(); g.setSource([g.row('one', 'string', 1, 111)], 1);
      await g.reconcile(); const saved = g.saved();
      g.setSource([g.row('two', 'string', 2, 222)], 2); g[fail]();
      await assert.rejects(g.reconcile(), /synthetic/);
      assert.deepEqual(g.saved(), saved);
      assert.equal(g.calls.at(-1), 'ROLLBACK');
    }
  });

  it('keeps snapshot stamp fences and the strict replay API separate', async function () {
    const f = fixture(); f.provision();
    f.setSource([f.row('future', 'string', 2, 111)], 1);
    await assert.rejects(f.reconcile(), /UNSTAMPED_OR_UNFENCED/);
    const g = fixture(); g.provision(); g.setSource([g.row('one', 'string', 1, 111)], 1);
    await g.reconcile(); assert.notEqual(g.consumer.digest, g.consumer.snapshotDigest);
    await g.run(); assert.equal(g.saved().contract_digest, g.consumer.digest);
  });
  });

  it('skips the projection read-back, deep compare and copies only for a committed, unchanged signature (E)', async function () {
    const f = fixture(); f.provision();
    const reconcile = () => scope.withTenant(A, () => f.consumer.reconcile({ maxRows: 10, maxBytes: 10000, signature: true }));
    const readBacks = () => f.calls.filter(call => call.sql && call.sql.startsWith('SELECT projection')).length;
    const updates = () => f.calls.filter(call => call.sql && call.sql.startsWith('UPDATE')).length;
    const unstamped = { domain: 'entries', id_kind: 'string', stamp: null, doc: { _id: 'unstamped', sgv: 222 } };
    f.setSource([f.row('one', 'string', 1, 111), unstamped], 1);
    const first = await reconcile();
    assert.equal(first.changed, true); assert.equal(readBacks(), 1); assert.equal(updates(), 1);
    const second = await reconcile();
    assert.equal(readBacks(), 1, 'EV_COST_E_SKIP unchanged signature: no read-back of the saved projection');
    assert.equal(second.changed, false); assert.equal(second.bootstrapped, false); assert.equal(updates(), 1);
    assert.deepEqual(second.rows, first.rows); assert.deepEqual(second.signature, first.signature);
    // An update to an unstamped row advances the write clock (decision
    // write-clock-complete): a different signature, compared again.
    unstamped.doc.sgv = 333; f.write();
    const third = await reconcile();
    assert.equal(readBacks(), 2, 'EV_COST_E_CHANGED a different signature reads and compares');
    assert.equal(third.changed, true); assert.equal(updates(), 2);
    assert.equal(third.rows.find(row => row.document._id === 'unstamped').document.sgv, 333);
    // Someone else rewrote the checkpoint row (another contract): compared again.
    await reconcile(); assert.equal(readBacks(), 2);
    f.provision(f.saved().projection, 1, 'another-contract');
    assert.equal((await reconcile()).changed, true); assert.equal(readBacks(), 3);
    // A failed commit forgets the tenant's verified signature.
    await reconcile(); assert.equal(readBacks(), 3);
    f.failCommit();
    await assert.rejects(reconcile(), /synthetic commit failure/);
    assert.equal(readBacks(), 3);
    const g = fixture(); g.provision(); g.setSource([g.row('one', 'string', 1, 111)], 1);
    const r = () => scope.withTenant(A, () => g.consumer.reconcile({ maxRows: 10, maxBytes: 10000, signature: true }));
    await r(); g.failCommit();
    await assert.rejects(r(), /synthetic/);
    const h = g.calls.filter(call => call.sql && call.sql.startsWith('SELECT projection')).length;
    await assert.rejects(r(), /synthetic/);
    assert.equal(g.calls.filter(call => call.sql && call.sql.startsWith('SELECT projection')).length, h + 1,
      'EV_COST_E_ROLLBACK after a failed commit the next reconcile reads and compares');
  });

  it('validates the append-only forced-RLS candidate and never grants clinical writes', function () {
    const catalogue = require('../migrations/candidates/postgres-consumer-checkpoint-v1.json');
    assert.equal(validateCatalogue(catalogue).length, 1);
    const sql = catalogue.migrations[0].up.join('\n');
    assert.match(sql, /FORCE ROW LEVEL SECURITY/);
    assert.match(sql, /WITH CHECK/);
    assert.match(sql, /REVOKE ALL/);
    assert.doesNotMatch(sql, /GRANT/);
  });
});
