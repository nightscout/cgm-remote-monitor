'use strict';

const assert = require('node:assert/strict');
const { ObjectId } = require('mongodb');
const { setTimeout: delay } = require('node:timers/promises');
const crudHTTP = require('./fixtures/entries-crud-http');
const { optInSuite } = require('./support/opt-in');

const BASE = 1793664000123;
const document = (extra = {}) => ({
  _id: 'same-id', identifier: 'shared-entry', date: BASE, utcOffset: 0,
  type: 'sgv', sgv: 123, app: 'synthetic', srvCreated: BASE, srvModified: BASE,
  nested: { retained: 1, removed: 2 }, omitted: true, ...extra
});
const submitted = (extra = {}) => ({
  identifier: 'shared-entry', date: BASE, utcOffset: 0, type: 'sgv', sgv: 124, app: 'synthetic', ...extra
});
const names = events => events.map(item => item.event);
const noStamps = docs => docs.map(value => {
  const doc = { ...value };
  for (const field of ['srvModified', 'srvCreated', '_id']) delete doc[field];
  return doc;
})
  .sort((a, b) => (a.identifier || '').localeCompare(b.identifier || ''));

optInSuite(process.env.NS_ENTRIES_CRUD_HTTP_TEST === '1' &&
  !!process.env.NS_TEST_POSTGRES_ADMIN_URI && !!process.env.CUSTOMCONNSTR_mongo,
'NS_ENTRIES_CRUD_HTTP_TEST=1 with disposable PostgreSQL and MongoDB')('API3 entries CRUD actual HTTP differential', function () {
  this.timeout(30000);
  const lab = crudHTTP();
  before(() => lab.open());
  beforeEach(() => lab.seed([document()]));
  after(() => lab.close());

  async function same (method, path, body, status, headers = {}) {
    let mongo = lab.reference(method, path);
    let pg = lab.http(method, path);
    for (const [key, value] of Object.entries(headers)) {
      mongo = mongo.set(key, value);
      pg = pg.set(key, value);
    }
    if (body !== undefined) {
      mongo = mongo.send(body);
      pg = pg.send(body);
    }
    const expected = await mongo.expect(status);
    const actual = await pg.expect(status);
    const { lastModified: expectedModified, ...expectedBody } = expected.body;
    const { lastModified: actualModified, ...actualBody } = actual.body;
    assert.deepEqual(actualBody, expectedBody);
    assert.equal(typeof actualModified, typeof expectedModified);
    assert.equal(actual.headers.location, expected.headers.location);
    const stored = await lab.rows();
    const reference = await lab.mongoCollection.find({}).sort({ _id: 1 }).toArray();
    assert.deepEqual(noStamps(stored), noStamps(reference));
    assert.deepEqual(names(lab.workers[0].events), names(lab.mongoEvents));
    assert.ok((await lab.rows(lab.B)).every(doc => doc.sgv === 902), 'other tenant unchanged');
    return { actual, expected, stored };
  }

  it('PATCH merges unknown JSON, purifies, stamps current attribution and commits before local notifications', async function () {
    await lab.displayName('Refreshed Exact Name');
    lab.mongoName = 'Refreshed Exact Name';
    const result = await same('patch', '/entries/shared-entry', {
      sgv: 124, omitted: null, nested: { removed: null, added: 3, 'literal.dot': 'kept' },
      'extension-key': { 'ユニコード': [null, false] }, notes: '<unknown>synthetic</unknown>'
    }, 200);
    const [stored] = result.stored;
    assert.equal(stored.modifiedBy, 'Refreshed Exact Name');
    assert.equal(stored.subject, undefined);
    assert.deepEqual(stored.nested, { retained: 1, added: 3, 'literal.dot': 'kept' });
    assert.equal(Object.hasOwn(stored, 'omitted'), false);
    assert.equal(stored.notes, 'synthetic');
    assert.equal(stored.srvCreated, BASE);
    assert.ok(stored.srvModified > BASE);
    assert.equal(result.actual.headers['last-modified'], new Date(stored.srvModified).toUTCString());
    assert.deepEqual(result.actual.body, { status: 200 });
    assert.deepEqual(names(lab.workers[0].events),
      ['storage-intent-committed', 'storage-socket-update', 'data-received']);
    for (const visible of await Promise.all(lab.workers[0].visible)) assert.equal(visible[0].sgv, 124);
    const read = await lab.http('get', '/entries/shared-entry', { worker: 1 }).expect(200);
    assert.equal(read.body.result.sgv, 124);
  });

  it('PUT replaces on match and creates on miss using the exact branch grant and shipping response headers', async function () {
    await lab.grants(['api:entries:create']);
    lab.mongoGrants = ['api:entries:create'];
    await same('put', '/entries/shared-entry', submitted(), 403);
    await lab.grants(['api:entries:update']);
    lab.mongoGrants = ['api:entries:update'];
    await same('put', '/entries/new-entry', submitted({ identifier: 'new-entry', date: BASE + 1 }), 403);
    const replaced = await same('put', '/entries/shared-entry', submitted({ unknown: [1, null] }), 200);
    assert.equal(replaced.stored[0].omitted, undefined);
    assert.equal(replaced.stored[0].subject, 'Current Exact Name');
    assert.equal(replaced.stored[0].srvCreated, BASE);
    assert.equal(replaced.actual.headers['last-modified'], new Date(replaced.stored[0].srvModified).toUTCString());
    await lab.grants(['api:entries:create']);
    lab.mongoGrants = ['api:entries:create'];
    const created = await same('put', '/entries/new-entry', submitted({ identifier: 'ignored-body', date: BASE + 1 }), 201);
    assert.equal(created.actual.headers.location, '/api/v3/entries/new-entry');
    assert.equal(created.actual.body.identifier, 'new-entry');
  });

  it('PATCH and PUT preserve missing, deleted, read-only, immutable and conditional responses without mutation', async function () {
    for (const method of ['patch', 'put']) {
      for (const [stored, body, headers, status] of [
        [document({ isValid: false }), method === 'patch' ? { sgv: 124 } : submitted(), {}, 410],
        [document({ readOnly: true }), method === 'patch' ? { sgv: 124 } : submitted(), {}, 422],
        [document(), { ...submitted(), _id: 'not-allowed' }, {}, 400],
        [document(), { ...submitted(), date: BASE + 1 }, {}, 400],
        [document(), submitted(), { 'If-Unmodified-Since': new Date(BASE - 1000).toUTCString() }, 412]
      ]) {
        await lab.seed([stored]);
        const before = await lab.rows();
        await same(method, '/entries/shared-entry', body, status, headers);
        assert.deepEqual(await lab.rows(), before);
        assert.deepEqual(lab.workers[0].events, []);
      }
      await lab.seed([document()]);
      await same(method, '/entries/shared-entry', method === 'patch' ? { sgv: 124 } : submitted(), 200,
        { 'If-Unmodified-Since': new Date(BASE).toUTCString() });
      await lab.seed([document()]);
      await same(method, '/entries/shared-entry', method === 'patch' ? { sgv: 124 } : submitted(), 200,
        { 'If-Unmodified-Since': 'invalid-date' });
    }
    await lab.seed([document()]);
    await same('patch', '/entries/missing', { sgv: 124 }, 404);
    await same('patch', '/entries/shared-entry', {}, 400);
    await lab.reference('patch', '/entries').send({ sgv: 124 }).expect(404);
    await lab.http('patch', '/entries').send({ sgv: 124 }).expect(405);
    await lab.reference('delete', '/entries').expect(404);
    await lab.http('delete', '/entries').expect(405);
  });

  it('PATCH detects held identifier conflicts before immutable refusal', async function () {
    await lab.seed([document(), document({ _id: 'second', identifier: 'held-entry' })]);
    const before = await lab.rows();
    await same('patch', '/entries/shared-entry', { identifier: 'held-entry' }, 409);
    await same('patch', '/entries/shared-entry', { identifier: 'unheld-entry' }, 400);
    assert.deepEqual(await lab.rows(), before);
    assert.deepEqual(lab.workers[0].events, []);
  });

  it('DELETE marks all identifier forms, exposes tombstones in history, then permanently removes them', async function () {
    const hex = '65a1b2c3d4e5f60718293a4b';
    await lab.seed([
      document({ _id: 'holder', identifier: hex }),
      document({ _id: hex, identifier: undefined }),
      document({ _id: new ObjectId(hex), identifier: undefined })
    ].map(doc => Object.fromEntries(Object.entries(doc).filter(([, value]) => value !== undefined))));
    const marked = await same('delete', '/entries/' + hex, undefined, 200);
    assert.equal(marked.stored.length, 3);
    assert.ok(marked.stored.every(doc => doc.isValid === false && doc.srvModified > BASE &&
      doc.modifiedBy === 'Current Exact Name'));
    assert.deepEqual(marked.actual.body, { status: 200 });
    assert.equal(marked.actual.headers['last-modified'], undefined);
    assert.deepEqual(names(lab.workers[0].events),
      ['storage-intent-committed', 'storage-socket-delete', 'data-received']);
    await lab.http('get', '/entries/' + hex, { worker: 1 }).expect(410);
    const history = await lab.http('get', '/entries/history/' + BASE, { worker: 1 }).expect(200);
    assert.equal(history.body.result.length, 3);
    assert.ok(history.body.result.every(doc => doc.isValid === false));
    const max = Math.max(...marked.stored.map(doc => doc.srvModified));
    assert.equal(history.headers.etag, 'W/"' + max + '"');
    assert.equal(history.headers['last-modified'], new Date(max).toUTCString());
    await same('delete', '/entries/' + hex + '?permanent=true', undefined, 200);
    assert.deepEqual(await lab.rows(), []);
    assert.deepEqual((await lab.http('get', '/entries/history/' + BASE).expect(200)).body.result, []);
    await same('delete', '/entries/' + hex, undefined, 404);
  });

  it('DELETE preserves read-only refusal and ignores If-Unmodified-Since as shipping does', async function () {
    await lab.seed([document({ isReadOnly: true })]);
    const before = await lab.rows();
    await same('delete', '/entries/shared-entry', undefined, 422);
    await same('delete', '/entries/shared-entry?permanent=true', undefined, 422);
    assert.deepEqual(await lab.rows(), before);
    await lab.seed([document()]);
    await same('delete', '/entries/shared-entry', undefined, 200, { 'If-Unmodified-Since': new Date(0).toUTCString() });
  });

  it('history preserves strict URL and seconds-floor inclusive header boundaries, projection and read authority', async function () {
    await lab.seed([document(), document({ _id: 'newer', identifier: 'newer-entry', srvModified: BASE + 1001 })]);
    for (const path of ['/entries/history/' + BASE, '/entries/history?fields=identifier,srvModified']) {
      const headers = { 'Last-Modified': new Date(BASE).toUTCString() };
      const mongo = await lab.reference('get', path).set(headers).expect(200);
      const pg = await lab.http('get', path, { worker: 1 }).set(headers).expect(200);
      assert.deepEqual(pg.body, mongo.body);
      assert.equal(pg.headers.etag, mongo.headers.etag);
      assert.equal(pg.headers['last-modified'], mongo.headers['last-modified']);
      assert.equal(pg.body.result.length, path.includes('?') ? 2 : 1);
    }
    await lab.displayName(null);
    await lab.http('get', '/entries/history/' + BASE).expect(200);
    await lab.grants([]);
    await lab.http('get', '/entries/history/' + BASE).expect(403);
    await lab.grants(lab.GRANTS);
    await same('get', '/entries/history', undefined, 400);
    await same('get', '/entries/history/not-a-date', undefined, 400);
  });

  it('keeps history tie membership, legacy stamp types and off-page array refusals', async function () {
    const other = lab.workers[1];
    const storage = other.collections.get(lab.A).storage;
    const original = storage.findMany;
    const generic = require('../lib/storage/postgres-entries-read')({ connection: other.connection, table: lab.table });
    const response = reply => ({ status: reply.status, body: reply.body, etag: reply.headers.etag,
      modified: reply.headers['last-modified'], warnings: reply.headers['nightscout-data-warnings'] });
    async function page (cursor, limit, status = 200) {
      const path = '/entries/history/' + cursor + '?limit=' + limit;
      const expected = await lab.http('get', path, { worker: 1 }).expect(status);
      const actual = await lab.http('get', path).expect(status);
      assert.deepEqual(response(actual), response(expected));
      return actual.body.result;
    }
    storage.findMany = generic.findMany;
    try {
      const stamp = BASE + 1000;
      const docs = [
        { _id: 'old', date: stamp }, { _id: 'null', srvModified: null, date: stamp },
        { _id: 'string', srvModified: String(stamp) }, { _id: 'object', srvModified: { date: stamp } },
        { _id: 'old-array', srvModified: [BASE] },
        { _id: 'deleted', srvModified: stamp, isValid: false },
        { _id: 'tie-a', srvModified: stamp + 1 }, { _id: 'tie-b', srvModified: stamp + 1 },
        { _id: 'later', srvModified: stamp + 2 }
      ];
      await lab.seed(docs);
      const split = await page(BASE, 2);
      assert.equal(split[0].isValid, false);
      assert.equal(split[1].srvModified, stamp + 1);
      assert.deepEqual((await page(split[1].srvModified, 2)).map(d => d.identifier), ['later']);
      assert.equal((await page(BASE, 4)).length, 4);
      await lab.seed([...docs, { _id: 'fraction', srvModified: stamp + 0.5 }]);
      assert.equal((await page(stamp, 1))[0].identifier, 'fraction');
      await lab.seed([...docs, { _id: 'off-page', srvModified: [stamp + 1000] }]);
      await page(BASE, 1, 500);
    } finally { storage.findMany = original; }
  });

  it('bounds the actual history page and its exception probe as retained history grows', async function () {
    const { withTenant } = require('./fixtures/tenant-insertion-grants');
    const connection = lab.workers[0].connection;
    const query = connection.query;
    const reads = [];
    await lab.seed([]);
    try {
      connection.query = (input, values) => {
        const sql = typeof input === 'string' ? input : input.text;
        if (sql.includes('"' + lab.name + '"."entries"')) reads.push({ sql, values: values || input.values });
        return query(input, values);
      };
      for (const [first, last] of [[1, 597], [-1151, 0]]) {
        // The second batch precedes the same cursor and ten response documents.
        for (const tenant of [lab.A, lab.B]) {
          await withTenant(lab.admin, tenant, () => lab.admin.query(`INSERT INTO ${lab.table} (tenant_id, id_kind, doc)
            SELECT $1, 'string', jsonb_build_object('_id', 'page-' || i, 'srvModified', $2::bigint+i,
              'sgv', $3::int) FROM generate_series($4::int, $5::int) i`,
          [tenant, BASE, tenant === lab.A ? 111 : 222, first, last]));
        }
        await lab.admin.query('ANALYZE ' + lab.table);
        reads.length = 0;
        const reply = await lab.http('get', '/entries/history/' + (BASE + 580) + '?limit=10&fields=identifier,sgv').expect(200);
        assert.deepEqual(reply.body.result, Array.from({ length: 10 }, (_, i) => ({ identifier: 'page-' + (581 + i), sgv: 111 })));
        assert.equal(reply.headers.etag, 'W/"' + (BASE + 590) + '"');
        assert.equal(reply.headers['last-modified'], new Date(BASE + 590).toUTCString());
        assert.equal(reads.length, 1);
        const plan = await connection.withTenant(lab.A, async () =>
          (await query('EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) ' + reads[0].sql, reads[0].values)).rows[0]['QUERY PLAN'][0].Plan);
        const walk = node => [node, ...(node.Plans || []).flatMap(walk)];
        const scans = walk(plan).filter(node => node['Relation Name'] === 'entries');
        assert(scans.length > 0);
        const examined = scans.reduce((sum, node) => sum + node['Actual Loops'] * (node['Actual Rows'] +
          (node['Rows Removed by Filter'] || 0) + (node['Rows Removed by Index Recheck'] || 0)), 0);
        assert(examined <= 11, 'ten-item history page examined ' + examined + ' clinical rows');
        const conditions = walk(plan).filter(node => node['Index Name'] === 'entries_tenant_history_page')
          .map(node => node['Index Cond']);
        assert(conditions.some(cond => cond.includes('history_ms >')));
        assert(conditions.some(cond => cond.includes('history_ms IS NULL')));
      }
    } finally { connection.query = query; }
  });

  it('search by date keeps the four-key order, ties, null order, filters and skip against MongoDB and the unbounded reader', async function () {
    const other = lab.workers[1];
    const storage = other.collections.get(lab.A).storage;
    const original = storage.findMany;
    const generic = require('../lib/storage/postgres-entries-read')({ connection: other.connection, table: lab.table });
    const response = reply => ({ status: reply.status, body: reply.body, etag: reply.headers.etag,
      modified: reply.headers['last-modified'], warnings: reply.headers['nightscout-data-warnings'] });
    const hex = n => new ObjectId(String(n).padStart(24, '0')).toHexString();
    const base = [
      { _id: 'a', date: BASE + 5, type: 'sgv', sgv: 100 },
      { _id: 'b', date: BASE + 4, type: 'sgv', sgv: 101, identifier: 'id-b', created_at: '2026-11-01T00:00:00.000Z' },
      // One date, every tie-break kind: identifier text, none; created_at text, number, none; both _id kinds.
      { _id: 'tie-1', date: BASE + 3, type: 'sgv', sgv: 102, identifier: 'id-2' },
      { _id: 'tie-2', date: BASE + 3, type: 'sgv', sgv: 103, identifier: 'id-1' },
      { _id: 'tie-3', date: BASE + 3, type: 'mbg', mbg: 104, created_at: '2026-11-02T00:00:00.000Z' },
      { _id: 'tie-4', date: BASE + 3, type: 'sgv', sgv: 105, created_at: '2026-11-01T00:00:00.000Z' },
      { _id: 'tie-5', date: BASE + 3, type: 'sgv', sgv: 106, created_at: 7 },
      { _id: 'tie-6', date: BASE + 3, type: 'sgv', sgv: 107 },
      { _id: new ObjectId(hex(1)), date: BASE + 3, type: 'sgv', sgv: 108 },
      { _id: 'tie-8', date: BASE + 3, type: 'sgv', sgv: 109, identifier: null },
      { _id: 'gone', date: BASE + 3, type: 'sgv', sgv: 110, isValid: false },
      { _id: 'c', date: BASE + 2, type: 'sgv', sgv: 111 },
      { _id: 'd', date: BASE + 1, type: 'mbg', mbg: 112 },
      { _id: 'e', date: BASE - 0, type: 'sgv', sgv: 113 },
      { _id: 'negative', date: -5, type: 'sgv', sgv: 114 }
    ].map(doc => ({ srvCreated: BASE, srvModified: BASE, ...doc }));
    const queries = ['', '&sgv$gte=103', '&type$eq=sgv', '&date$gt=' + (BASE + 1) + '&date$lte=' + (BASE + 4),
      '&fields=identifier,date,sgv', '&type$eq=absent'];
    // The page equals MongoDB's and the unbounded reader's, with every header.
    async function compare (docs, { mongo = true, status = 200, pages = [[3, 0], [3, 2], [3, 9], [1, 5], [50, 0], [4, 14], [2, 40]] } = {}) {
      await lab.seed(docs);
      for (const sort of ['sort$desc=date', 'sort=date']) for (const query of queries) for (const [limit, skip] of pages) {
        const path = '/entries?' + sort + '&limit=' + limit + '&skip=' + skip + query;
        const expected = await lab.http('get', path, { worker: 1 }).expect(status);
        const actual = await lab.http('get', path).expect(status);
        assert.deepEqual(response(actual), response(expected), path);
        if (mongo && status === 200) assert.deepEqual(actual.body.result, (await lab.reference('get', path).expect(200)).body.result, path);
      }
    }
    storage.findMany = generic.findMany;
    try {
      await compare(base);
      // Dates the native column cannot order send the read to the original query.
      for (const exception of [{ _id: 'x', sgv: 120, type: 'sgv' }, { _id: 'x', date: null, sgv: 120, type: 'sgv' },
        { _id: 'x', date: 'text', sgv: 120, type: 'sgv' }, { _id: 'x', date: true, sgv: 120, type: 'sgv' },
        { _id: 'x', date: BASE + 3.5, sgv: 120, type: 'sgv' }, { _id: 'x', date: 1e300, sgv: 120, type: 'sgv' }]) {
        await compare([...base, { srvCreated: BASE, srvModified: BASE, ...exception }], { pages: [[3, 0], [3, 2], [50, 0]] });
      }
      // The unbounded reader refuses these wherever they sort; so does the page.
      const refused = async (doc, path) => {
        await lab.seed([...base, doc]);
        const expected = await lab.http('get', path, { worker: 1 }).expect(500);
        assert.deepEqual(response(await lab.http('get', path).expect(500)), response(expected));
      };
      await refused({ _id: 'x', date: [-9], sgv: 120 }, '/entries?sort$desc=date&limit=1');
      await refused({ _id: 'x', date: { at: 1 }, sgv: 120 }, '/entries?sort$desc=date&limit=1');
      await refused({ _id: 'x', date: -9, identifier: ['i'], sgv: 120 }, '/entries?sort$desc=date&limit=1');
      // An excluded exception is not a refusal.
      await compare([...base, { _id: 'x', date: [-9], sgv: 120, isValid: false }], { pages: [[3, 0]] });
      // A subdocument identifier or an array or subdocument created_at decides
      // only a date tie. Among the rows read it is refused as before.
      await refused({ _id: 'x', date: BASE + 3, created_at: ['2026'], sgv: 120 }, '/entries?sort$desc=date&limit=3');
      await refused({ _id: 'x', date: BASE + 5, identifier: { a: 1 }, sgv: 120 }, '/entries?sort$desc=date&limit=1');
      await refused({ _id: 'x', date: -9, created_at: { a: 1 }, sgv: 120 }, '/entries?sort$desc=date&limit=50');
      // CHANGED RESPONSE: beyond the page and its ties the unbounded reader
      // refuses, and the page now answers as MongoDB does.
      for (const doc of [{ _id: 'x', date: -9, created_at: ['2026'], sgv: 120 }, { _id: 'x', date: -9, identifier: { a: 1 }, sgv: 120 }]) {
        await lab.seed([...base, doc]);
        const path = '/entries?sort$desc=date&limit=3&skip=2';
        await lab.http('get', path, { worker: 1 }).expect(500);
        assert.deepEqual((await lab.http('get', path).expect(200)).body.result, (await lab.reference('get', path).expect(200)).body.result);
      }
    } finally { storage.findMany = original; }
  });

  it('bounds the actual search-by-date page and its exception probes as retained history grows', async function () {
    const { withTenant } = require('./fixtures/tenant-insertion-grants');
    const connection = lab.workers[0].connection;
    const query = connection.query;
    const reads = [];
    await lab.seed([]);
    try {
      connection.query = (input, values) => {
        const sql = typeof input === 'string' ? input : input.text;
        if (sql.includes('"' + lab.name + '"."entries"')) reads.push({ sql, values: values || input.values });
        return query(input, values);
      };
      for (const [first, last] of [[1, 597], [-1151, 0]]) {
        for (const tenant of [lab.A, lab.B]) {
          await withTenant(lab.admin, tenant, () => lab.admin.query(`INSERT INTO ${lab.table} (tenant_id, id_kind, doc)
            SELECT $1, 'string', jsonb_build_object('_id', 'page-' || i, 'date', $2::bigint+i, 'type', 'sgv',
              'sgv', $3::int) FROM generate_series($4::int, $5::int) i`,
          [tenant, BASE, tenant === lab.A ? 111 : 222, first, last]));
        }
        await lab.admin.query('ANALYZE ' + lab.table);
        for (const [path, expected, budget] of [
          ['/entries?sort$desc=date&limit=10&fields=identifier,sgv', i => 597 - i, 10],
          ['/entries?sort$desc=date&limit=10&skip=20&fields=identifier,sgv', i => 577 - i, 30],
          ['/entries?sort$desc=date&limit=10&date$lte=' + (BASE + 500) + '&fields=identifier,sgv', i => 500 - i, 10],
          ['/entries?sort=date&limit=10&date$gte=' + (BASE + 100) + '&fields=identifier,sgv', i => 100 + i, 10]]) {
          reads.length = 0;
          const reply = await lab.http('get', path).expect(200);
          assert.deepEqual(reply.body.result, Array.from({ length: 10 }, (_, i) => ({ identifier: 'page-' + expected(i), sgv: 111 })));
          assert.equal(reads.length, 1);
          const plan = await connection.withTenant(lab.A, async () =>
            (await query('EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) ' + reads[0].sql, reads[0].values)).rows[0]['QUERY PLAN'][0].Plan);
          const walk = node => [node, ...(node.Plans || []).flatMap(walk)];
          const scans = walk(plan).filter(node => node['Relation Name'] === 'entries');
          assert(scans.length > 0);
          const examined = scans.reduce((sum, node) => sum + node['Actual Loops'] * (node['Actual Rows'] +
            (node['Rows Removed by Filter'] || 0) + (node['Rows Removed by Index Recheck'] || 0)), 0);
          // The page, its skipped rows, and the one row past them that ends the tie.
          assert(examined <= budget + 1, path + ' examined ' + examined + ' clinical rows');
        }
      }
    } finally { connection.query = query; }
  });

  it('refuses cross-tenant credentials, revoked current grants and anonymous mutations on both workers', async function () {
    const before = await lab.rows();
    const foreign = await lab.rows(lab.B);
    for (const method of ['patch', 'put', 'delete']) {
      await lab.grants(lab.GRANTS);
      for (const worker of [0, 1]) {
        const body = method === 'patch' ? { sgv: 124 } : submitted();
        await lab.http(method, '/entries/shared-entry', { worker, tenant: lab.B }).send(body).expect(401);
        await lab.http(method, '/entries/shared-entry', { worker, credential: null }).send(body).expect(403);
      }
      await lab.grants(['api:entries:read']);
      await lab.http(method, '/entries/shared-entry', { worker: 1 }).send(submitted()).expect(403);
    }
    assert.deepEqual(await lab.rows(), before);
    assert.deepEqual(await lab.rows(lab.B), foreign);
    assert.ok(lab.workers.every(worker => !worker.events.length));
    await lab.grants(lab.GRANTS, lab.B);
    await lab.http('patch', '/entries/shared-entry', { worker: 1, tenant: lab.B, credential: lab.credentials[1] })
      .send({ sgv: 903 }).expect(200);
    assert.equal((await lab.rows(lab.B))[0].sgv, 903);
    assert.deepEqual(await lab.rows(), before);
  });

  it('each mutation needs the exact current subject name; outages are 503 and root invents no subject', async function () {
    for (const method of ['patch', 'put', 'delete']) {
      await lab.seed([document()]);
      const before = await lab.rows();
      await lab.displayName(null);
      await lab.http(method, '/entries/shared-entry').send(method === 'patch' ? { sgv: 124 } : submitted()).expect(401);
      assert.deepEqual(await lab.rows(), before);
      const authority = lab.workers[0].authority;
      const original = authority.subjectSnapshot;
      authority.subjectSnapshot = async () => { throw new Error('synthetic metadata outage'); };
      try {
        await lab.http(method, '/entries/shared-entry').send(submitted()).expect(503);
        assert.deepEqual(await lab.rows(), before);
      } finally { authority.subjectSnapshot = original; }
      await lab.http(method, '/entries/shared-entry', { credential: lab.rootCredentials[0] })
        .send(method === 'patch' ? { sgv: 124 } : submitted()).expect(200);
      const [stored] = await lab.rows();
      assert.equal(stored.subject, undefined);
      assert.equal(stored.modifiedBy, undefined);
    }
  });

  it('refuses only marked nonrepresentable submissions as 400, preserving storage/internal failures as 500', async function () {
    for (const method of ['patch', 'put']) {
      for (const extra of [{ 'top.level': 1 }, { '$operator': 1 }, { text: '\0' }, { text: '\ud800' }]) {
        const before = await lab.rows();
        await lab.http(method, '/entries/shared-entry').send(method === 'patch' ? extra : submitted(extra)).expect(400);
        assert.deepEqual(await lab.rows(), before);
        assert.deepEqual(lab.workers[0].events, []);
      }
    }
    // Mongo interprets top-level dotted updates as paths; PG refuses them.
    await lab.reference('patch', '/entries/shared-entry').send({ 'top.level': 1 }).expect(200);
    assert.deepEqual((await lab.mongoCollection.findOne({})).top, { level: 1 });
    const col = lab.workers[0].collections.get(lab.A);
    const original = col.intentFactory;
    for (const [error, status] of [
      [Object.assign(new TypeError('stored unsupported shape'), { unsupported: true }), 500],
      [Object.assign(new Error('synthetic unavailable'), { code: 'ECONNRESET' }), 503]
    ]) {
      col.intentFactory = () => ({ ...original(), match: async () => { throw error; } });
      try {
        await lab.http('patch', '/entries/shared-entry').send({ sgv: 124 }).expect(status);
        await lab.http('put', '/entries/shared-entry').send(submitted()).expect(status);
      } finally { col.intentFactory = original; }
    }
    const connection = lab.workers[0].connection;
    const query = connection.query;
    for (const [error, status] of [
      [Object.assign(new TypeError('stored unsupported history'), { unsupported: true }), 500],
      [Object.assign(new Error('synthetic unavailable'), { code: 'ECONNRESET' }), 503]
    ]) {
      connection.query = async () => { throw error; };
      try {
        await lab.http('delete', '/entries/shared-entry').expect(status);
        await lab.http('get', '/entries/history/' + BASE).expect(status);
      } finally { connection.query = query; }
    }
    assert.deepEqual(lab.workers[0].events, []);
  });

  it('rolls back each actual mutation before commit with no row changes or committed notifications', async function () {
    const connection = lab.workers[0].connection;
    const original = connection.transaction;
    for (const [method, suffix] of [['patch', ''], ['put', ''], ['delete', ''], ['delete', '?permanent=true']]) {
      const before = await lab.rows();
      connection.transaction = operation => original.call(connection, async () => {
        await operation();
        throw new Error('synthetic-after-write-before-commit');
      });
      try {
        await lab.http(method, '/entries/shared-entry' + suffix).send(method === 'patch' ? { sgv: 124 } : submitted()).expect(500);
        assert.deepEqual(await lab.rows(), before);
        assert.deepEqual(lab.workers[0].events, []);
      } finally { connection.transaction = original; }
    }
  });

  it('configured retention following PATCH uses operator policy, not an invented uploader delete grant', async function () {
    const old = document({ _id: 'old-id', identifier: 'old-entry', date: 1, srvCreated: 1, srvModified: 1 });
    const recent = document({ date: Date.now(), srvCreated: Date.now(), srvModified: Date.now() });
    await lab.seed([old, recent]);
    await lab.grants(['api:entries:update']);
    lab.workers[0].collections.get(lab.A).autoPruneDays = 1;
    await lab.http('patch', '/entries/shared-entry').send({ sgv: 124 }).expect(200);
    const deadline = Date.now() + 5000;
    while ((await lab.rows()).some(doc => doc.identifier === 'old-entry')) {
      assert.ok(Date.now() < deadline, 'configured retention completed');
      await delay(20);
    }
    assert.equal((await lab.rows(lab.B)).length, 2);
    assert.equal((await lab.rows())[0].sgv, 124);
    assert.equal(names(lab.workers[0].events).filter(event => event === 'storage-intent-committed').length, 2);
  });

  it('pages fully tied entries exactly once in the independent stored identity order for both tenants', async function () {
    const control = process.env.NS_M1_PAGING_CONTROL;
    if (control && (control !== 'reverse-identity' || process.env.NS_M1_ARCHIVE_CONTROL !== '1')) {
      throw new Error('M1 paging control requires explicit archived reverse-identity selection');
    }
    const common = document();
    delete common._id;
    delete common.identifier;
    const docs = Array.from({ length: 12 }, (_, index) => ({
      ...common, _id: 'm1-page-' + String(index).padStart(2, '0'),
      device: 'synthetic-tied-paging', created_at: '2026-11-03T00:00:00.123Z'
    }));
    await lab.seed(docs);
    const physical = async tenant => (await lab.admin.query(
      `SELECT tenant_id, id_kind, doc FROM "${lab.name}".entries WHERE tenant_id = $1 ORDER BY "_id", id_kind`, [tenant])).rows;
    const before = { A: await physical(lab.A), B: await physical(lab.B) };
    console.log('M1_PAGING_FIXTURE ' + JSON.stringify(before));
    for (const rows of Object.values(before)) {
      assert.equal(rows.length, docs.length, 'M1_PAGING_FIXTURE populated identity oracle');
      assert.ok(rows.every(row => row.id_kind === 'string'));
      assert.ok(rows.every(row => !Object.hasOwn(row.doc, 'identifier')));
      for (const field of ['created_at', 'date', 'srvCreated', 'srvModified', 'sgv', 'device']) {
        assert.equal(new Set(rows.map(row => row.doc[field])).size, 1, 'M1_PAGING_FIXTURE tied ' + field);
      }
    }
    const originals = [];
    let flipped = 0;
    if (control) for (const tenant of [lab.A, lab.B]) {
      const col = lab.workers[0].collections.get(tenant), storage = col.storage;
      originals.push([col, storage]);
      // Archived test-instance ablation of the actual PG sort argument. Real
      // SQL still reads the unchanged stored rows; the Mongo oracle is intact.
      col.storage = { ...storage, findMany (options) {
        assert.ok([1, -1].includes(options.sort._id), 'M1_PAGING_CONTROL identity comparator reached');
        flipped++;
        return storage.findMany({ ...options, sort: { ...options.sort, _id: -options.sort._id } });
      } };
    }
    try {
      const observations = [];
      for (const scenario of [{ label: 'default', query: '', direction: 1 },
        { label: 'custom-descending', query: '&sort$desc=sgv', direction: -1 }]) {
        const mongo = [];
        for (let skip = 0; skip <= docs.length; skip += 3) {
          const response = await lab.reference('get', '/entries?limit=3&skip=' + skip + scenario.query).expect(200);
          mongo.push(...response.body.result.map(doc => doc.identifier));
        }
        for (const [index, tenant] of [lab.A, lab.B].entries()) {
          const pages = [];
          for (let skip = 0; skip <= docs.length; skip += 3) {
            const response = await lab.http('get', '/entries?limit=3&skip=' + skip + scenario.query,
              { tenant, credential: lab.credentials[index] }).expect(200);
            pages.push(response.body.result);
          }
          const rows = before[index === 0 ? 'A' : 'B'];
          const expected = rows.map(row => row.doc._id).sort();
          if (scenario.direction === -1) expected.reverse();
          observations.push({ tenant, scenario: scenario.label, expected, mongo,
            pages, actual: pages.flat().map(doc => doc.identifier) });
        }
      }
      const after = { A: await physical(lab.A), B: await physical(lab.B) };
      console.log('M1_PAGING_OBSERVATION ' + JSON.stringify({ control: control || null, flipped, observations, after }));
      assert.deepEqual(after, before, 'M1_PAGING_STORED both physical tenants unchanged');
      if (control) assert.ok(flipped > 0, 'M1_PAGING_CONTROL actual PG comparator flipped');
      for (const observation of observations) {
        assert.deepEqual(observation.mongo, observation.expected, 'M1_PAGING_ORACLE Mongo and stored identity order agree');
        assert.deepEqual(observation.actual, observation.expected,
          'M1_PAGING_ORDER ' + observation.tenant + ' ' + observation.scenario);
        assert.equal(new Set(observation.actual).size, docs.length, 'M1_PAGING_COMPLETE no duplicates or omissions');
        const sgv = observation.tenant === lab.A ? 123 : 902;
        assert.ok(observation.pages.flat().every(doc => doc.sgv === sgv), 'M1_PAGING_TENANT values stay local');
        assert.deepEqual(observation.pages.at(-1), [], 'M1_PAGING_COMPLETE exhausted final page');
      }
    } finally {
      for (const [col, storage] of originals) col.storage = storage;
    }
  });

});
