'use strict';
// covers: lib/server/clinical-fields.js, lib/storage/lean-clinical-codec.js, lib/storage/lean-clinical-layout.js
// covers: lib/storage/postgres-filter.js, lib/storage/postgres-entries-read.js, lib/api3/generic/collection.js

// Decision fractional-epoch-date: an entry date of epoch milliseconds with a
// fraction (NightscoutKit sends timeIntervalSince1970 * 1000) is accepted and
// stored exactly. Each case runs against single site (MongoDB, the reference)
// and multitenant (document-backed and lean PostgreSQL) on the shipping HTTP.
const assert = require('node:assert/strict');
const crudHTTP = require('./fixtures/entries-crud-http');
const { optInSuite } = require('./support/opt-in');

const BASE = require('./fixtures/legacy-rest-time').capture().base;
const FRACTION = BASE + 0.456;
// A NightscoutKit GlucoseEntry dictionaryRepresentation, synthetic values.
const kit = (date, extra) => ({ date, dateString: new Date(date).toISOString(), sgv: 120, type: 'sgv',
  device: 'loop://synthetic', direction: 'Flat', ...extra });

optInSuite(process.env.NS_ENTRIES_CRUD_HTTP_TEST === '1' &&
  !!process.env.NS_TEST_POSTGRES_ADMIN_URI && !!process.env.CUSTOMCONNSTR_mongo,
'NS_ENTRIES_CRUD_HTTP_TEST=1 with disposable PostgreSQL and MongoDB')(
  'fractional entry date (lean layout)', function () {
    this.timeout(30000);
    const lab = crudHTTP({ legacy: true });
    before(() => lab.open());
    beforeEach(() => lab.seed([]));
    after(() => lab.close());

    // The same request to single site and to multitenant; both replies returned.
    async function both (method, path, body, status) {
      let reference = lab.legacyReference(method, path);
      let candidate = lab.legacyHttp(method, path);
      if (body !== undefined) {
        reference = reference.set('Content-Type', 'application/json').send(body);
        candidate = candidate.set('Content-Type', 'application/json').send(body);
      }
      return { single: await reference.expect(status), multi: await candidate.expect(status) };
    }
    const stored = async () => (await lab.rows()).filter(doc => doc.type === 'sgv');
    const singleStored = () => lab.mongoCollection.find({ type: 'sgv' }).toArray();

    it('accepts a v1 POST of a NightscoutKit entry and reads back the same number in both modes', async function () {
      const posted = await both('post', '/api/v1/entries', [kit(FRACTION)], 200);
      for (const reply of [posted.single, posted.multi]) assert.equal(reply.body[0].date, FRACTION);
      const read = await both('get', '/api/v1/entries.json?find[date]=' + FRACTION + '&count=5', undefined, 200);
      for (const reply of [read.single, read.multi]) {
        assert.equal(reply.body.length, 1);
        assert.equal(reply.body[0].date, FRACTION);
        assert(reply.text.includes('"date":' + String(FRACTION)), 'the reply carries the number as sent');
        assert.equal(reply.body[0].dateString, new Date(FRACTION).toISOString());
      }
      assert.deepEqual((await stored()).map(doc => doc.date), [FRACTION]);
      assert.deepEqual((await singleStored()).map(doc => doc.date), [FRACTION]);
    });

    it('matches a resend by its date and type: the same entry once, a 0.001 ms change a reading of its own', async function () {
      await both('post', '/api/v1/entries', [kit(FRACTION)], 200);
      await both('post', '/api/v1/entries', [kit(FRACTION)], 200);
      assert.equal((await stored()).length, 1);
      assert.equal((await singleStored()).length, 1);
      // Same dateString (sysTime), another date. Single site (unbound, single
      // mode) keys v1 on sysTime + type and merges; the multitenant path keys
      // on (date, type) (resend-match-declared-typed-key, a recorded
      // difference: the brief's second sysTime edge), so the nudged date is a
      // second reading. The MongoDB reference app runs the single-site rules
      // (its storage port, chosen at startup, not the request's tenant), so it
      // merges the nudged entry into the first and keeps one; the multitenant
      // app stores two.
      const nudged = FRACTION + 0.001;
      assert.notEqual(nudged, FRACTION);
      await both('post', '/api/v1/entries', [kit(nudged)], 200);
      assert.deepEqual((await stored()).map(doc => doc.date).sort(), [FRACTION, nudged]);
      assert.deepEqual((await singleStored()).map(doc => doc.date), [nudged]);
    });

    it('filters and sorts fractional and integral neighbours numerically', async function () {
      const dates = [BASE, BASE + 0.25, BASE + 0.5, BASE + 0.75, BASE + 1, BASE + 1.5];
      await both('post', '/api/v1/entries', dates.map((date, i) => kit(date, { sgv: 100 + i,
        dateString: new Date(BASE + 100 * i).toISOString() })), 200);
      const bound = BASE + 0.5;
      const read = await both('get', '/api/v1/entries.json?find[date][$gte]=' + bound + '&count=10', undefined, 200);
      const want = dates.filter(d => d >= bound).sort((a, b) => b - a);
      for (const reply of [read.single, read.multi]) assert.deepEqual(reply.body.map(d => d.date), want);
      const below = await both('get', '/api/v1/entries.json?find[date][$lt]=' + bound + '&count=10', undefined, 200);
      for (const reply of [below.single, below.multi]) assert.deepEqual(reply.body.map(d => d.date), [BASE + 0.25, BASE]);
      const v3 = await lab.http('get', '/entries?date$gte=' + (BASE + 0.25) + '&sort=date&limit=10&fields=date').expect(200);
      assert.deepEqual(v3.body.result.map(d => d.date), dates.slice(1));
    });

    it('matches a fractional date in a find[date][$in] list, for a read and a delete, in both modes', async function () {
      // xDrip4iOS deletes by find[date][$in][]; a list holds what each eq would match.
      const dates = [BASE, FRACTION, BASE + 1, BASE + 1.5];
      await both('post', '/api/v1/entries', dates.map((date, i) => kit(date, { sgv: 100 + i,
        dateString: new Date(BASE + 100 * i).toISOString() })), 200);
      const list = [FRACTION, BASE + 1, BASE + 2.5].map(d => 'find[date][$in][]=' + d).join('&');
      const read = await both('get', '/api/v1/entries.json?' + list + '&count=10', undefined, 200);
      for (const reply of [read.single, read.multi]) assert.deepEqual(reply.body.map(d => d.date), [BASE + 1, FRACTION]);
      const fractionOnly = await both('get', '/api/v1/entries.json?find[date][$in][]=' + (BASE + 1.5) + '&count=10', undefined, 200);
      for (const reply of [fractionOnly.single, fractionOnly.multi]) assert.deepEqual(reply.body.map(d => d.date), [BASE + 1.5]);
      await both('delete', '/api/v1/entries?' + list, undefined, 200);
      assert.deepEqual((await stored()).map(doc => doc.date).sort((a, b) => a - b), [BASE, BASE + 1.5]);
      assert.deepEqual((await singleStored()).map(doc => doc.date).sort((a, b) => a - b), [BASE, BASE + 1.5]);
    });

    it('accepts a v3 POST with a fractional millisecond date and keeps it as sent', async function () {
      const doc = { ...kit(FRACTION), identifier: 'fractional-v3', app: 'synthetic', utcOffset: 0 };
      await lab.http('post', '/entries').send(doc).expect(201);
      const read = await lab.http('get', '/entries/fractional-v3').expect(200);
      assert.equal(read.body.result.date, FRACTION);
      assert.deepEqual((await stored()).map(d => d.date), [FRACTION]);
    });

    it('still refuses a non-finite, out-of-range or non-numeric date in both modes', async function () {
      const bodies = [
        '[{"type":"sgv","sgv":120,"date":1e400}]',
        JSON.stringify([{ type: 'sgv', sgv: 120, date: 8640000000000001 }]),
        JSON.stringify([{ type: 'sgv', sgv: 120, date: 'soon' }]),
        JSON.stringify([{ type: 'sgv', sgv: 120, date: [FRACTION] }])
      ];
      for (const body of bodies) {
        const reply = await both('post', '/api/v1/entries', body, 400);
        assert.equal(reply.multi.status, reply.single.status, body);
      }
      await lab.http('post', '/entries').send({ type: 'sgv', sgv: 120, date: 8640000000000001.5, identifier: 'x', app: 'a' }).expect(400);
      assert.equal((await stored()).length, 0);
      assert.equal((await singleStored()).length, 0);
    });

    it('stores the lean date as double precision and seeks it with a fractional bound', async function () {
      const type = await lab.admin.query(`SELECT format_type(atttypid, atttypmod) AS t FROM pg_attribute
        WHERE attrelid = $1::regclass AND attname = 'date'`, ['"' + lab.name + '".entries_rows']);
      assert.equal(type.rows[0].t, 'double precision');
      await both('post', '/api/v1/entries', [kit(FRACTION)], 200);
      const physical = await lab.admin.query(`SELECT date, extras->>'dateString' AS date_string FROM "${lab.name}".entries_rows`);
      // The date is the typed column; the lean codec keeps a fractional date's time text in extras.
      assert.deepEqual(physical.rows, [{ date: FRACTION, date_string: new Date(FRACTION).toISOString() }]);
      const seek = await lab.admin.query(`EXPLAIN (FORMAT JSON) SELECT date FROM "${lab.name}".entries_rows WHERE tenant = 1 AND date >= $1::double precision`, [FRACTION]);
      assert.match(JSON.stringify(seek.rows[0]), /entries_tenant_date_type/);
    });
  });

// The legacy move loader (nightscout load: MongoDB -> archive -> COPY) carries
// a fractional date into the lean date column and reads it back as sent, and
// the half-open window repair [from,to) compares it as a number.
const pgUri = process.env.NS_TEST_POSTGRES_ADMIN_URI;
const mongoUri = process.env.NS_TEST_MONGO_ADMIN_URI;
optInSuite(!!pgUri && !!mongoUri, 'NS_TEST_POSTGRES_ADMIN_URI and NS_TEST_MONGO_ADMIN_URI')('fractional entry date through the legacy move load', function () {
  this.timeout(120000);
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { ObjectId } = require('mongodb');
  const archiveLab = require('./fixtures/tenant-archive-lab');
  const { load } = require('../lib/cli/commands/load');
  const T = '33333333-3333-4333-8333-333333333333';
  const end = Date.now();
  const at = Math.floor((end - archiveLab.DAY) / 1000) * 1000;
  const iso = ms => new Date(ms).toISOString();
  const entry = (n, date) => ({ _id: new ObjectId('0000000000000000000000' + n), type: 'sgv', sgv: 100 + Number(n), device: 'loop://synthetic',
    direction: 'Flat', date, dateString: iso(date), sysTime: iso(date), utcOffset: 0 });
  const source = { entries: [entry('01', at + 0.456), entry('02', at + 1), entry('03', at + 1.5), entry('04', at + 2.25)],
    treatments: [], devicestatus: [], profile: [], food: [], activity: [] };
  const database = 'fdload_' + process.pid;
  let env, creds, scratch;
  const loadEnv = () => ({ NS_LOAD_SOURCE_CREDENTIAL: creds.tenantCredential, NS_LOAD_SOURCE_CREDENTIAL_KIND: 'mongodb-tenant',
    NS_LOAD_TARGET_PG: env.roleUri, NS_LOAD_TARGET_NAMESPACES: JSON.stringify(env.namespaces) });
  const dates = async () => (await archiveLab.readBack(pgUri, env.namespaces, T, env.roleUri)).entries.map(r => r.doc.date).sort((a, b) => a - b);

  before(async function () {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'fractional-load-'));
    creds = await archiveLab.seedMongo(mongoUri, database, source);
    env = await archiveLab.commission(pgUri, [T]);
  });
  after(async function () {
    if (env) await env.drop();
    const c = new (require('mongodb').MongoClient)(mongoUri);
    await c.connect();
    try { await c.db(database).dropDatabase(); if (creds) await c.db('admin').command({ dropUser: creds.clusterUser }).catch(() => {}); } finally { await c.close(); }
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  });

  it('loads fractional dates into the typed column and reads them back equal; a window repair keeps [from,to) exact', async function () {
    const sourceUrl = 'mongodb://' + new URL(mongoUri).host + '/' + database;
    const first = await load({ tenant: T, source: sourceUrl, out: fs.mkdtempSync(path.join(scratch, 'a-')) }, loadEnv());
    assert.equal(first.ok, true, JSON.stringify(first.checked));
    assert.deepEqual(await dates(), [at + 0.456, at + 1, at + 1.5, at + 2.25]);
    const admin = new (require('pg').Client)({ connectionString: pgUri });
    await admin.connect();
    try {
      const typed = await admin.query(`SELECT date FROM ${env.namespaces.entries}.entries_rows ORDER BY date`);
      assert.deepEqual(typed.rows.map(r => r.date), [at + 0.456, at + 1, at + 1.5, at + 2.25], 'every date is in the typed column');
    } finally { await admin.end(); }
    // Delete two at the source; repair the window [at+1, at+2): only the entry at
    // exactly at+1 and the one at at+1.5 are inside it.
    const c = new (require('mongodb').MongoClient)(mongoUri);
    await c.connect();
    try { await c.db(database).collection('entries').deleteMany({ date: { $in: [at + 1, at + 1.5] } }); } finally { await c.close(); }
    const repair = await load({ tenant: T, source: sourceUrl, window: { from: at + 1, to: at + 2 }, out: fs.mkdtempSync(path.join(scratch, 'b-')) }, loadEnv());
    assert.equal(repair.ok, true, JSON.stringify(repair.checked));
    assert.deepEqual(await dates(), [at + 0.456, at + 2.25]);
  });
});
