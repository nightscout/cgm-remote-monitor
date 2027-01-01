'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { fork } = require('node:child_process');
const scope = require('../lib/storage/tenant-scope');
const createLab = require('./fixtures/tenant-durable-replay');
const { optInSuite } = require('./support/opt-in');
// record-identity-parity: every entry is keyed by an ObjectId; a named synthetic
// record gets its stable one.
const { oid, hex } = require('./support/object-id');

optInSuite(process.env.NS_TENANT_DURABLE_REPLAY_TEST === '1' && !!process.env.NS_TEST_POSTGRES_ADMIN_URI,
  'NS_TENANT_DURABLE_REPLAY_TEST=1 with disposable NS_TEST_POSTGRES_ADMIN_URI')(
  'dormant durable current-state replay actual PostgreSQL', function () {
    this.timeout(30000);
    const lab = createLab();
    before(() => lab.open());
    beforeEach(() => lab.reset());
    after(() => lab.close());
    const catchUp = handle => scope.withTenant(lab.A, () => handle.catchUp());

    it('recovers after an actual producer dies after COMMIT before intent publication', async function () {
      const consumer = await lab.provision();
      const child = fork(path.join(__dirname, 'fixtures/tenant-durable-replay-producer.js'), [], {
        silent: true, env: { ...process.env, NS_REPLAY_WRITER_CONFIG: JSON.stringify(lab.childConfig) }
      });
      let stderr = '';
      const publications = [];
      child.stderr.on('data', bytes => { stderr += bytes; });
      child.on('message', message => publications.push(message));
      const stopped = await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          child.kill('SIGKILL');
          reject(new Error('Synthetic producer did not reach its expected commit/death boundary'));
        }, 15000);
        child.once('error', error => { clearTimeout(timeout); reject(error); });
        child.once('exit', (code, signal) => { clearTimeout(timeout); resolve({ code, signal }); });
      });
      assert.equal(stopped.signal, 'SIGKILL', stderr);
      assert.deepEqual(publications, []);
      const rows = await lab.typedRows();
      assert.equal(rows.length, 1, 'producer data must have committed before death');
      const result = await catchUp(consumer);
      assert.equal(result.rows.length, 1);
      createLab.assertDocuments(result.rows.map(row => row.document), rows);
      assert.equal(result.checkpoint, await lab.floor(lab.A));
    });

    it('recovers durable projection on a new handle and duplicate wake-up changes nothing', async function () {
      const consumer = await lab.provision();
      await lab.persist([{ _id: oid('one'), sgv: 111 }]);
      const first = await catchUp(consumer);
      const saved = await lab.checkpoint();
      const restarted = await catchUp(lab.makeConsumer());
      assert.equal(restarted.changed, false);
      assert.deepEqual(restarted.rows, first.rows);
      assert.deepEqual(await lab.checkpoint(), saved);
    });

    // The string/numeric/ObjectId twins this test once tied on one stamp are
    // retired (record-identity-parity supersedes tie-order-strings-first): four
    // ObjectIds on one stamp still tie across pages (the fixture's pageSize is 1).
    it('bootstraps an advanced empty cache and completes tied pages then soft deletes', async function () {
      const sameStamp = ['tie-1', 'tie-2', 'tie-3', 'tie-4'].map((name, i) => ({ _id: oid(name), sgv: 111 + i }));
      const modified = await lab.persist(sameStamp);
      const consumer = await lab.provision('evaluator', lab.A, null, modified);
      const result = await catchUp(consumer);
      assert.equal(result.bootstrapped, true);
      const expected = sameStamp.map(doc => doc._id.toHexString()).sort();
      assert.deepEqual(result.rows.map(row => String(row.document._id)), expected);
      const snapshot = await lab.provision('snapshot');
      const current = await scope.withTenant(lab.A, () => snapshot.reconcile({ maxRows: 10, maxBytes: 10000 }));
      assert.deepEqual(current.rows.map(row => String(row.document._id)), expected);
      await lab.persist(sameStamp.map(doc => ({ ...doc, isValid: false })));
      const deleted = await catchUp(lab.makeConsumer());
      assert.deepEqual(deleted.rows, []);
      assert.equal(deleted.checkpoint, await lab.floor(lab.A));
    });

    it('holds one explicit snapshot across pages while a writer overwrites a not-yet-read row', async function () {
      await lab.persist([{ _id: oid('a'), sgv: 111 }, { _id: oid('b'), sgv: 112 }]);
      const floor = await lab.floor(lab.A);
      const base = await lab.provision();
      let overwritten = false;
      const observed = Object.assign({}, lab.reader, { async query (sql, values) {
        const result = await lab.reader.query(sql, values);
        if (!overwritten && sql.startsWith('SELECT domain')) {
          overwritten = true;
          await lab.persist([{ _id: oid('b'), sgv: 150 }]);
        }
        return result;
      } });
      const first = await catchUp(lab.makeConsumer('evaluator', observed));
      assert.equal(overwritten, true);
      assert.deepEqual(first.rows.map(row => row.document.sgv), [111, 112]);
      assert.equal(first.checkpoint, floor);
      const next = await catchUp(base);
      assert.deepEqual(next.rows.map(row => row.document.sgv), [111, 150]);
    });

    it('requires a writable repeatable view across the checkpoint floor and concurrent pages', async function () {
      async function exercise(weakened) {
        await lab.reset();
        await lab.persist([{ _id: oid('a'), sgv: 111 }, { _id: oid('b'), sgv: 112 }]);
        await lab.provision();
        const floor = await lab.floor(lab.A);
        let changed = false;
        const port = {...lab.reader,
          snapshotTransaction: fn => weakened ? lab.reader.transaction(fn) : lab.reader.snapshotTransaction(fn),
          async query(text, values) {
            const result = await lab.reader.query(text, values);
            if (!changed && text.startsWith('SELECT domain')) {
              changed = true; await lab.persist([{ _id: oid('b'), sgv: 150 }]);
            }
            return result;
          }};
        const result = await catchUp(lab.makeConsumer('evaluator', port));
        assert.equal(changed, true, 'CONCURRENT_PAGE_CONTROL_MUST_LAND');
        assert.equal(result.checkpoint, floor);
        assert.equal((await lab.checkpoint()).checkpoint, String(floor), 'REPLAY_BOOKKEEPING_MUST_COMMIT');
        return result.rows.map(row => String(row.document._id));
      }
      const coherent = ids => assert.deepEqual(ids, [hex('a'), hex('b')], 'REPLAY_SNAPSHOT_MUST_NOT_SKIP_OVERWRITTEN_ROW');
      coherent(await exercise(false));
      const broken = await exercise(true);
      assert.deepEqual(broken, [hex('a')], 'WEAKENED_READ_COMMITTED_MUST_EXPOSE_THE_MISSING_PAGE_ROW');
      assert.throws(() => coherent(broken), /REPLAY_SNAPSHOT_MUST_NOT_SKIP_OVERWRITTEN_ROW/);
      coherent(await exercise(false));
    });

    it('imports an exported snapshot before queries and refuses an ambient transaction', async function () {
      await lab.persist([{_id: oid('import-order'), sgv: 111}]);
      await lab.admin.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      try {
        const name = (await lab.admin.query('SELECT pg_export_snapshot() AS name')).rows[0].name;
        await lab.persist([{_id: oid('import-order'), sgv: 150}]);
        const read = () => lab.reader.query('SELECT doc FROM '+lab.relation('entries'));
        const old = await scope.withTenant(lab.A, () => lab.reader.importedSnapshotTransaction(name, read));
        assert.equal(old.rows[0].doc.sgv, 111, 'SNAPSHOT_IMPORT_MUST_PRECEDE_FIRST_QUERY');
        let entered = false;
        await scope.withTenant(lab.A, () => lab.reader.transaction(async () => {
          assert.throws(() => lab.reader.importedSnapshotTransaction(name, () => {entered = true;}), /requires a new transaction/);
        }));
        assert.equal(entered, false, 'IMPORTED_SNAPSHOT_MUST_NOT_JOIN_AMBIENT');
        assert.equal((await scope.withTenant(lab.A, read)).rows[0].doc.sgv, 150);
      } finally { await lab.admin.query('ROLLBACK'); }
    });

    it('keeps checkpoint rows tenant-isolated for the api role and grants the evaluator bookkeeping without clinical writes', async function () {
      await lab.provision('evaluator', lab.A);
      await lab.provision('evaluator', lab.B);
      // The evaluator role's policy spans tenants (it serves all of them); the api role's rows follow the tenant context.
      await scope.withTenant(lab.A, async () => {
        const foreign = await lab.raw[0].query('SELECT work_observed FROM nightscout.tenant_consumer_checkpoint WHERE tenant_id=$1', [lab.B]);
        assert.equal(foreign.rows.length, 0);
        const changed = await lab.raw[0].query('UPDATE nightscout.tenant_consumer_checkpoint SET work_pending_at=1 WHERE tenant_id=$1', [lab.B]);
        assert.equal(changed.rowCount, 0);
        await assert.rejects(lab.reader.query('DELETE FROM nightscout.entries_rows'), error => error.code === '42501');
        await assert.rejects(lab.reader.query('UPDATE nightscout.tenant_write_clock SET last_stamp=last_stamp+1'), error => error.code === '42501');
      });
      const security = await lab.admin.query('SELECT relrowsecurity,relforcerowsecurity FROM pg_class WHERE oid=$1::regclass',
        ['nightscout.tenant_consumer_checkpoint']);
      assert.deepEqual(security.rows[0], { relrowsecurity: true, relforcerowsecurity: true });
    });

    it('rolls back a processed projection and checkpoint together before returning output', async function () {
      await lab.provision(); await lab.persist([{ _id: oid('one'), sgv: 111 }]);
      const before = await lab.checkpoint();
      const aborted = Object.assign({}, lab.reader, { snapshotTransaction (fn) {
        return lab.reader.snapshotTransaction(async () => {
          await fn();
          throw new Error('synthetic consumer failure before COMMIT');
        });
      } });
      await assert.rejects(catchUp(lab.makeConsumer('evaluator', aborted)), /before COMMIT/);
      assert.deepEqual(await lab.checkpoint(), before);
      assert.equal((await catchUp(lab.makeConsumer())).rows.length, 1);
    });

    it('rebuilds an incompatible projection and refuses an incomplete bounded scan', async function () {
      await lab.persist([{ _id: oid('a'), sgv: 111 }, { _id: oid('b'), sgv: 112 }]);
      const consumer = await lab.provision('evaluator', lab.A, [{ stale: true }], await lab.floor(lab.A), '0'.repeat(64));
      const before = await lab.checkpoint();
      await assert.rejects(catchUp(lab.makeConsumer('evaluator', lab.reader, { maxRows: 1 })), /REPLAY_ROW_BOUND/);
      assert.deepEqual(await lab.checkpoint(), before);
      const result = await catchUp(consumer);
      assert.equal(result.rows.length, 2);
      assert.equal(result.bootstrapped, true);
    });
  });
