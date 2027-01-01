'use strict';

// API v1 entries batches on the multitenant PostgreSQL line, over the shipping
// HTTP path and the api's own data connection options (DATA_CONNECTION):
// a batch either finishes or is refused with 503 and nothing written, never a
// 500 with a timed-out rollback.
const assert = require('node:assert/strict');
const { Client } = require('pg');
const crudHTTP = require('./fixtures/entries-crud-http');
const { DATA_CONNECTION } = require('../lib/server/serve/preview-api');
const { optInSuite } = require('./support/opt-in');

const STEP = 300000;
function batch (anchor, count, offset = 0) {
  return Array.from({ length: count }, (_, index) => {
    const date = anchor - (offset + index) * STEP;
    return { type: 'sgv', device: 'synthetic-batch', direction: 'Flat', sgv: 100 + index % 50, date,
      dateString: new Date(date).toISOString() };
  });
}

optInSuite(process.env.NS_ENTRIES_CRUD_HTTP_TEST === '1' &&
  !!process.env.NS_TEST_POSTGRES_ADMIN_URI && !!process.env.CUSTOMCONNSTR_mongo,
'NS_ENTRIES_CRUD_HTTP_TEST=1 with disposable PostgreSQL and MongoDB')(
  'API v1 entries batch deadlines on PostgreSQL', function () {
    this.timeout(60000);
    const lab = crudHTTP({ legacy: true, pool: { ...DATA_CONNECTION } });
    before(() => lab.open());
    beforeEach(() => lab.seed([]));
    after(() => lab.close());

    async function stored (tenant, device = 'synthetic-batch') {
      return Number((await lab.admin.query(`SELECT count(*) AS n FROM ${lab.table}
        WHERE tenant_id = $1 AND doc->>'device' = $2`, [tenant, device])).rows[0].n);
    }
    async function settled () {
      // The evicted backend ends once its blocked statement returns.
      for (let attempt = 0; attempt < 50; attempt++) {
        const busy = (await lab.admin.query(`SELECT count(*) AS n FROM pg_stat_activity
          WHERE usename = $1 AND state <> 'idle'`, [lab.role])).rows[0].n;
        if (Number(busy) === 0) return;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      assert.fail('application backends did not settle');
    }

    it('refuses an interactive write whose statement misses the local deadline with 503, writes nothing and recovers', async function () {
      // A competing transaction holds the tenant's write clock row longer than
      // the 1 s query deadline plus a queued ROLLBACK's own 1 s deadline.
      // One entry: an interactive write keeps the per-statement 1 s deadline
      // (batch-partial-commit gives only arrays of more than one the
      // per-transaction deadline, below).
      const holder = new Client({ connectionString: lab.db.url });
      await holder.connect();
      const docs = batch(Date.now() - 60000, 1);
      try {
        await holder.query('BEGIN');
        await holder.query(`SELECT 1 FROM nightscout.tenant_write_clock WHERE tenant_id = $1 FOR UPDATE`, [lab.A]);
        const started = Date.now();
        const reply = await lab.legacyHttp('post', '/api/v1/entries').send(docs);
        const elapsed = Date.now() - started;
        assert.equal(reply.status, 503, 'REFUSED_NOT_500 ' + reply.text);
        assert.deepEqual(reply.body, { error: 'STORAGE_TIMEOUT' });
        assert.ok(Number(reply.headers['retry-after']) >= 1 && Number(reply.headers['retry-after']) <= 2 * 1);
        assert(elapsed < 2000, 'answered at the first deadline, not after a queued ROLLBACK (' + elapsed + ' ms)');
        await new Promise(resolve => setTimeout(resolve, 2500 - elapsed));
      } finally {
        await holder.query('COMMIT');
        await holder.end();
      }
      await settled();
      assert.equal(await stored(lab.A), 0, 'NOTHING_COMMITTED');
      const retry = await lab.legacyHttp('post', '/api/v1/entries').send(docs).expect(200);
      assert.equal(retry.body.length, 1);
      assert.equal(await stored(lab.A), 1, 'POOL_USABLE_AFTER_EVICTION');
    });

    it('batch-partial-commit: a batch statement that waits past 1 s finishes under the per-transaction deadline', async function () {
      const holder = new Client({ connectionString: lab.db.url });
      await holder.connect();
      const docs = batch(Date.now() - 60000, 3);
      let reply;
      try {
        await holder.query('BEGIN');
        await holder.query(`SELECT 1 FROM nightscout.tenant_write_clock WHERE tenant_id = $1 FOR UPDATE`, [lab.A]);
        // No response timeout of its own: the server's statement_timeout bounds
        // the wait, and its answer, not a client timeout at the same 5 s, is
        // what this test reports.
        let answered = false;
        const pending = lab.legacyHttp('post', '/api/v1/entries').timeout({ response: 0, deadline: 15000 }).send(docs)
          .then(r => r, error => error).finally(() => { answered = true; });
        // Release the clock once the batch statement has waited past the
        // interactive deadline (DATA_CONNECTION.query_timeout), observed on the
        // server, rather than after a fixed sleep: the holder's COMMIT can take
        // seconds on a stalled disk, and the statement's own bound is 5 s.
        for (;;) {
          const waited = (await lab.admin.query(`SELECT count(*) AS n FROM pg_stat_activity WHERE usename = $1
            AND wait_event_type = 'Lock' AND now() - query_start > make_interval(secs => $2::float8 / 1000)`,
          [lab.role, DATA_CONNECTION.query_timeout])).rows[0].n;
          if (Number(waited) > 0) break;
          assert(!answered, 'the batch was answered before it waited on the clock');
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        await holder.query('COMMIT');
        reply = await pending;
      } finally { await holder.end(); }
      if (reply instanceof Error) throw reply;
      assert.equal(reply.status, 200, 'BATCH_WAITS_FOR_THE_CLOCK ' + reply.text);
      assert.deepEqual(reply.body.map(doc => doc.date), docs.map(doc => doc.date), 'one slot per sent item, in sent order');
      assert.equal(await stored(lab.A), 3);
    });

    it('batch-partial-commit: a batch statement the server cancels (statement_timeout, SQLSTATE 57014) is refused with 503 and writes nothing', async function () {
      // The server's 5 s statement_timeout cancels a batch statement before its
      // 15 s local deadline. pg_cancel_backend raises the same SQLSTATE without
      // waiting the 5 s.
      const holder = new Client({ connectionString: lab.db.url });
      await holder.connect();
      const docs = batch(Date.now() - 60000, 3);
      let reply;
      try {
        await holder.query('BEGIN');
        await holder.query(`SELECT 1 FROM nightscout.tenant_write_clock WHERE tenant_id = $1 FOR UPDATE`, [lab.A]);
        const pending = lab.legacyHttp('post', '/api/v1/entries').timeout({ response: 0, deadline: 15000 }).send(docs).then(r => r, error => error);
        let cancelled = false;
        while (!cancelled) {
          cancelled = (await lab.admin.query(`SELECT bool_or(pg_cancel_backend(pid)) AS ok FROM pg_stat_activity
            WHERE usename = $1 AND wait_event_type = 'Lock'`, [lab.role])).rows[0].ok === true;
          if (!cancelled) await new Promise(resolve => setTimeout(resolve, 50));
        }
        reply = await pending;
      } finally {
        await holder.query('COMMIT');
        await holder.end();
      }
      if (reply instanceof Error) throw reply;
      assert.equal(reply.status, 503, 'REFUSED_NOT_500 ' + reply.text);
      assert.deepEqual(reply.body, { error: 'STORAGE_TIMEOUT' });
      assert.ok(Number(reply.headers['retry-after']) >= 1);
      assert.equal(await stored(lab.A), 0, 'NOTHING_COMMITTED');
    });

    it('batch-partial-commit: chunks commit oldest first; a later chunk failing answers STORAGE_COMMIT_UNKNOWN with no gap', async function () {
      const anchor = Date.now() - 60000;
      // 120 entries sent newest first, as Share catch-up sends them: chunks of 50 in ascending time.
      const ok = batch(anchor, 120).map(doc => ({ ...doc, device: 'synthetic-chunks' }));
      const whole = await lab.legacyHttp('post', '/api/v1/entries').send(ok);
      assert.equal(whole.status, 200, whole.text);
      assert.deepEqual(whole.body.map(doc => doc.date), ok.map(doc => doc.date), 'slots in sent order across chunks');
      assert.equal(await stored(lab.A, 'synthetic-chunks'), 120);
      // A storage failure injected into the middle chunk (sent index 40; ascending chunks hold 119..70, 69..20, 19..0).
      const failing = batch(anchor - 1000 * STEP, 120).map((doc, index) => ({ ...doc, device: 'synthetic-partial', sgv: index === 40 ? 401 : doc.sgv }));
      await lab.admin.query(`CREATE FUNCTION nightscout.o4_refuse() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW.sgv = 401 THEN RAISE EXCEPTION 'synthetic chunk failure'; END IF; RETURN NEW; END $$`);
      await lab.admin.query(`CREATE TRIGGER o4_refuse BEFORE INSERT ON nightscout.entries_rows FOR EACH ROW EXECUTE FUNCTION nightscout.o4_refuse()`);
      let reply;
      try { reply = await lab.legacyHttp('post', '/api/v1/entries').send(failing); }
      finally {
        await lab.admin.query(`DROP TRIGGER o4_refuse ON nightscout.entries_rows`);
        await lab.admin.query(`DROP FUNCTION nightscout.o4_refuse()`);
      }
      assert.equal(reply.status, 503, 'PARTIAL_COMMIT_503 ' + reply.text);
      assert.deepEqual(reply.body, { error: 'STORAGE_COMMIT_UNKNOWN' });
      assert.ok(Number(reply.headers['retry-after']) >= 1 && Number(reply.headers['retry-after']) <= 2 * 1);
      const dates = (await lab.admin.query(`SELECT (doc->>'date')::bigint AS date FROM ${lab.table}
        WHERE tenant_id = $1 AND doc->>'device' = 'synthetic-partial' ORDER BY 1`, [lab.A])).rows.map(row => Number(row.date));
      assert.deepEqual(dates, failing.slice(70).map(doc => doc.date).sort((a, b) => a - b), 'exactly the oldest chunk is stored: no gap below it');
      // The resend is matched: nothing stored twice, the rest stored.
      const resend = await lab.legacyHttp('post', '/api/v1/entries').send(failing.map(doc => ({ ...doc, sgv: doc.sgv === 401 ? 101 : doc.sgv })));
      assert.equal(resend.status, 200, resend.text);
      assert.equal(await stored(lab.A, 'synthetic-partial'), 120);
    });

    it('finishes a day batch for a tenant that already holds a few thousand entries', async function () {
      const anchor = Date.now() - 60000;
      // 3,600 stored entries (12.5 days of 5-minute SGV), written directly.
      const old = batch(anchor - 400 * STEP, 3600).map(doc => ({ ...doc, device: 'synthetic-stored',
        sysTime: doc.dateString, utcOffset: 0, _id: require('mongodb').ObjectId.createFromTime(Math.floor(doc.date / 1000)) }));
      for (let from = 0; from < old.length; from += 1000) {
        await require('./fixtures/tenant-insertion-grants').withTenant(lab.admin, lab.A,
          () => require('./fixtures/lean-seed').upsertLean(lab.admin, lab.lean, old.slice(from, from + 1000)));
      }
      await lab.admin.query(`ANALYZE nightscout.entries_rows`);
      assert.equal(await stored(lab.A, 'synthetic-stored'), 3600);
      const jit = (await lab.admin.query('SELECT pg_jit_available() AS on')).rows[0].on;
      if (!jit) console.log('JIT_UNAVAILABLE: the JIT cost cliff is not exercised on this server');
      const reply = await lab.legacyHttp('post', '/api/v1/entries').send(batch(anchor, 288));
      assert.equal(reply.status, 200, 'DAY_BATCH_FINISHES ' + reply.text);
      assert.equal(await stored(lab.A), 288);
    });
  });
