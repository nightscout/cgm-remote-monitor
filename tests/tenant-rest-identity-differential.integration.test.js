'use strict';

const assert = require('node:assert/strict');
const { ObjectId } = require('mongodb');
const crudHTTP = require('./fixtures/entries-crud-http');
const { encodeDocument } = require('../lib/storage/postgres-identity');
const { optInSuite } = require('./support/opt-in');

const BASE = 1793664000123;
const HEX = '65a1b2c3d4e5f60718293a4b';
const kinds = [
  ['ObjectId', () => new ObjectId(HEX), HEX, 'objectid'],
  ['hex string', () => HEX, HEX, 'string'],
  ['custom string', () => 'synthetic-imported-entry', 'synthetic-imported-entry', 'string']
];
const identifiers = [['absent', undefined], ['null', null], ['empty', ''], ['false', false], ['zero', 0]];

// Clocks are independently allocated by the shipping write paths. Keep identity
// and every other stored field in the comparison, and assert each clock against
// its own persisted outcome below rather than treating it as semantic equality.
function withoutAllocatedClocks (value) {
  if (Array.isArray(value)) return value.map(withoutAllocatedClocks);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) =>
    !['srvModified', 'lastModified'].includes(key))
    .map(([key, item]) => [key, withoutAllocatedClocks(item)]));
}

optInSuite(process.env.NS_ENTRIES_CRUD_HTTP_TEST === '1' &&
  !!process.env.NS_TEST_POSTGRES_ADMIN_URI && !!process.env.CUSTOMCONNSTR_mongo,
'NS_ENTRIES_CRUD_HTTP_TEST=1 with disposable PostgreSQL and MongoDB')(
  'API3 imported identity fallback actual HTTP differential', function () {
    this.timeout(30000);
    const lab = crudHTTP();
    before(() => lab.open());
    after(() => lab.close());

    async function stored () {
      const pg = (await lab.admin.query(`SELECT id_kind, doc FROM ${lab.table} WHERE tenant_id = $1`, [lab.A])).rows;
      const mongo = (await lab.mongoCollection.find({}).toArray()).map(encodeDocument);
      assert.deepEqual(withoutAllocatedClocks(pg), withoutAllocatedClocks(mongo), 'raw identities and stored fields');
      return { pg, mongo };
    }

    async function same (method, shown, status, body) {
      const path = '/entries/' + shown;
      let expected = lab.reference(method, path);
      let actual = lab.http(method, path, { worker: 1 });
      if (body !== undefined) { expected = expected.send(body); actual = actual.send(body); }
      const reference = await expected.expect(status);
      const candidate = await actual.expect(status);
      assert.deepEqual(withoutAllocatedClocks(candidate.body), withoutAllocatedClocks(reference.body), 'HTTP reply');
      const state = await stored();
      for (const [response, rows] of [[reference, state.mongo], [candidate, state.pg]]) {
        if (response.body.result && !Array.isArray(response.body.result)) {
          assert.equal(response.body.result.identifier, shown);
          assert.equal(response.body.result.srvModified, rows[0].doc.srvModified);
        }
        if (response.body.lastModified !== undefined) {
          assert.equal(response.body.lastModified, rows[0].doc.srvModified);
        }
      }
      return state;
    }

    it('agrees on documented v3 wire dates, immutability and malformed controls', async function () {
      const date = Date.UTC(2026, 1, 28, 9, 48, 27);
      for (const [wireDate, offset] of [[date, 0], [date / 1000, 0], ['2026-02-28T15:18:27+05:30', 330]]) {
        await lab.seed([]);
        const doc = { identifier: 'documented-date', type: 'sgv', sgv: 123, date: wireDate, app: 'synthetic',
          ...(typeof wireDate === 'number' ? { utcOffset: 0 } : {}) };
        for (const request of [lab.http, lab.reference]) {
          await request('post', '/entries').send(doc).expect(201);
          await request('put', '/entries/' + doc.identifier).send({ ...doc, sgv: 125 }).expect(200);
          const changed = await request('put', '/entries/' + doc.identifier)
            .send({ ...doc, date: date + 1000, utcOffset: offset }).expect(400);
          assert.match(changed.body.message, /Field date cannot be modified/);
          for (const invalid of [[date], { date }, 'not-a-date', '2026-02-30T15:18:27+05:30']) {
            for (const [method, path] of [['post', '/entries'], ['put', '/entries/' + doc.identifier]]) {
              const refused = await request(method, path).send({ ...doc, date: invalid }).expect(400);
              assert.equal(refused.body.message, 'Bad or missing date field');
            }
          }
        }
        assert.deepEqual(await lab.rows(lab.B), []);
        for (const rows of [await lab.rows(lab.A), await lab.mongoCollection.find({}).toArray()]) {
          assert.equal(rows.length, 1);
          assert.deepEqual([rows[0].date, rows[0].utcOffset, rows[0].sgv], [date, offset, 125]);
        }
      }
    });

    it('retains a sub-second dateString difference, synthesizes an omitted date, and refuses a one-second difference', async function () {
      const dateString = '2026-11-03T13:30:00.123+05:30';
      const time = Date.parse(dateString);
      for (const body of [{ date: time - 999 }, {}, { date: time + 1000 }]) {
        await lab.seed([]);
        const date = body.date;
        const status = date === time + 1000 ? 400 : 201;
        const doc = { identifier: 'entry-offset', type: 'sgv', sgv: 123, dateString, app: 'synthetic', ...body };
        const mongo = await lab.reference('post', '/entries').send(doc).expect(status);
        const tenant = await lab.http('post', '/entries').send(doc).expect(status);
        assert.deepEqual(withoutAllocatedClocks(tenant.body), withoutAllocatedClocks(mongo.body));
        assert.deepEqual(await lab.rows(lab.B), []);
        for (const rows of [await lab.rows(lab.A), await lab.mongoCollection.find({}).toArray()]) {
          if (status === 400) {
            assert.deepEqual(rows, []);
            assert.match(tenant.body.message, /dateString and date must differ by less than one second/);
          } else {
            assert.equal(rows.length, 1);
            const [row] = rows;
            assert.deepEqual([row.date, row.dateString, row.utcOffset],
              [date ?? time, new Date(time).toISOString(), 330]);
          }
        }
      }
    });

    it('agrees on decimal conversion and date/scalar refusals without changing either stored row', async function () {
      const doc = { _id: HEX, date: BASE, utcOffset: 330, type: 'sgv', sgv: 123,
        app: 'synthetic', srvCreated: BASE, srvModified: BASE };
      await lab.seed([doc]);
      const dateString = '2026-11-03T13:30:00.123+05:30';
      const normalized = await same('patch', HEX, 200, { sgv: ' 124.50 ', dateString,
        extension: { values: ['4.0', { kept: true }] } });
      assert.equal(normalized.pg[0].doc.sgv, 124.5);
      assert.equal(normalized.pg[0].doc.dateString, new Date(dateString).toISOString());
      assert.equal(normalized.pg[0].doc.utcOffset, 330);
      assert.deepEqual(normalized.pg[0].doc.extension, { values: ['4.0', { kept: true }] });
      for (const body of [{ sgv: '1e2' }, { dateString: '2026-02-30T00:00:00Z' }, { device: [] }]) {
        const refused = await same('patch', HEX, 400, body);
        assert.deepEqual(refused, normalized);
      }
    });

    for (const [kind, makeID, shown, storedKind] of kinds) {
      for (const [label, identifier] of identifiers) {
        it('identity fallback ' + kind + ' with ' + label + ' identifier survives read, patch, replace and delete', async function () {
          const doc = { _id: makeID(), date: BASE, utcOffset: 0, type: 'sgv', sgv: 123,
            app: 'synthetic', srvCreated: BASE, srvModified: BASE, retained: true,
            ...(identifier === undefined ? {} : { identifier }) };
          await lab.seed([doc]);
          const foreign = await lab.rows(lab.B);
          await same('get', shown, 200);

          const patched = await same('patch', shown, 200, { sgv: 124, extension: { value: false } });
          assert.equal(patched.pg.length, 1, 'PATCH must edit the imported record, not create another');
          assert.equal(patched.pg[0].id_kind, storedKind);
          assert.equal(patched.pg[0].doc._id, shown);
          assert.equal(patched.pg[0].doc.sgv, 124);
          assert.equal(Object.hasOwn(patched.pg[0].doc, 'identifier'), identifier !== undefined);
          if (identifier !== undefined) assert.equal(patched.pg[0].doc.identifier, identifier);
          assert.equal(patched.pg[0].doc.srvCreated, BASE);
          assert.ok(patched.pg[0].doc.srvModified > BASE);
          await same('get', shown, 200);

          const replaced = await same('put', shown, 200, {
            date: BASE, utcOffset: 0, type: 'sgv', sgv: 125, app: 'synthetic', replacement: true
          });
          assert.equal(replaced.pg.length, 1, 'PUT must replace the imported record, not insert a second identity');
          assert.equal(replaced.pg[0].id_kind, storedKind);
          assert.equal(replaced.pg[0].doc._id, shown);
          assert.equal(replaced.pg[0].doc.identifier, shown);
          assert.equal(replaced.pg[0].doc.sgv, 125);
          assert.equal(Object.hasOwn(replaced.pg[0].doc, 'retained'), false);
          assert.equal(Object.hasOwn(replaced.pg[0].doc, 'extension'), false);
          assert.equal(replaced.pg[0].doc.srvCreated, BASE);
          await same('get', shown, 200);

          const deleted = await same('delete', shown, 200);
          assert.equal(deleted.pg[0].id_kind, storedKind);
          assert.equal(deleted.pg[0].doc.isValid, false);
          await same('get', shown, 410);
          const removed = await same('delete', shown + '?permanent=true', 200);
          assert.deepEqual(removed.pg, []);
          await same('get', shown, 404);
          assert.deepEqual(await lab.rows(lab.B), foreign, 'foreign tenant same identity must remain untouched');
        });
      }
    }
  });
