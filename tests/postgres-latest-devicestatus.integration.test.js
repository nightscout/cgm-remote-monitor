'use strict';

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { Client } = require('pg');
const { ObjectId } = require('mongodb');
const { encodeDocument } = require('../lib/storage/postgres-identity');
const { storable } = require('./lib/declared-shape');
const { run } = require('../lib/migrations/postgres');
const connect = require('../lib/storage/postgres-connection');
const scope = require('../lib/storage/tenant-scope');
const deviceStatus = require('../lib/server/devicestatus');
const createPort = require('../lib/server/tenant-app/devicestatus');
const { optInSuite } = require('./support/opt-in');
const { withTenant } = require('./fixtures/tenant-insertion-grants');
const catalogue = require('../migrations/candidates/postgres-devicestatus-socket-order-v1.json');
const keysCatalogue = require('../lib/storage/lean-storage-keys').catalogue;
const uri = process.env.NS_TEST_POSTGRES_ADMIN_URI;
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const EMPTY = '33333333-3333-4333-8333-333333333333';
// record-identity-parity: every device-status _id is an ObjectId; a named synthetic record gets a stable one.
const oid = name => new ObjectId(require('node:crypto').createHash('sha1').update(String(name)).digest('hex').slice(0, 24));
const counter = n => new ObjectId(n.toString(16).padStart(24, '0'));
const dated = offset => new Date(Date.now() + offset).toISOString();

optInSuite(!!uri, 'NS_TEST_POSTGRES_ADMIN_URI')('indexed v1 latest device status', function () {
  this.timeout(30000);
  const namespace = 'latest_' + randomBytes(6).toString('hex');
  const keys = namespace + '_keys';
  const table = namespace + '.devicestatus';
  const role = namespace + '_reader';
  // Statements against the hot rows; the union reader's sealed tenant-day reads
  // (and its one-time keys-namespace lookup) are kept apart in `sealed`.
  const seen = [], sealed = [];
  const SEALED = /devicestatus-sealed-read|relname='storage_tenant_keys'/;
  let mode, admin, reader, current, generic, transactions, depth = 0;

  function route (source) {
    const bus = new EventEmitter(), env = { devicestatus_collection: 'devicestatus' };
    const connection = {
      transaction: reader.transaction,
      // Count backend transactions: the union reader's snapshot joins the
      // latest seek's read transaction rather than opening a second one.
      readOnlyTransaction: async fn => { if (!depth++) transactions++; try { return await reader.readOnlyTransaction(fn); } finally { depth--; } },
      query (text, values) { (SEALED.test(text) ? sealed : seen).push({ text, values }); return reader.query(text, values); }
    };
    const port = createPort({ connection, table, catalogue, env, bus, source });
    return deviceStatus(env, { bus, storagePorts: { rules: require('../lib/storage/postgres-write-rules'), resolve: () => port } });
  }

  async function list (tenant, options = {}, api = current) {
    seen.length = 0;
    sealed.length = 0;
    transactions = 0;
    const out = await scope.withTenant(tenant, () => api.list({ count: 1, ...options }));
    assert.ok(sealed.filter(q => /devicestatus-sealed-read/.test(q.text)).length <= 1, 'at most one sealed tenant-day read per list');
    return out;
  }

  async function insert (tenant, ...docs) {
    const rows = docs.filter(storable).map(encodeDocument);
    return withTenant(admin, tenant, () => admin.query(`INSERT INTO ${table} (tenant_id, id_kind, doc)
      SELECT $1, kind, doc FROM unnest($2::text[], $3::jsonb[]) AS t(kind, doc)`,
    [tenant, rows.map(row => row.id_kind), rows.map(row => JSON.stringify(row.doc))]));
  }

  before(async function () {
    mode = scope.getTenancyMode();
    scope.setTenancyMode('multi');
    admin = new Client({ connectionString: uri });
    await admin.connect();
    await run('up', { connectionString: uri, direct: true, namespace: keys, catalogue: keysCatalogue });
    await run('up', { connectionString: uri, direct: true, namespace, storageKeysNamespace: keys, catalogue });
    const password = randomBytes(24).toString('hex');
    await admin.query(`CREATE ROLE ${role} LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${password}'`);
    await admin.query(`GRANT USAGE ON SCHEMA ${namespace} TO ${role}`);
    await require('./fixtures/tenant-insertion-grants').grant(admin, { namespace, domain: 'devicestatus', role, catalogue, mode: 'reader', storageKeysNamespace: keys });
    const url = new URL(uri);
    url.username = role;
    url.password = password;
    reader = await connect({ connectionString: url.toString(), max: 1 });
    current = route('v1/internal');
    // The same wrapper and catalogue with the original generic reader.
    generic = route('v3');
    const proof = await scope.withTenant(A, () => reader.readOnlyTransaction(() =>
      reader.query('SELECT current_user AS role, row_security_active($1::regclass) AS rls', [table + '_rows'])));
    assert.deepEqual(proof.rows, [{ role, rls: true }]);
  });

  beforeEach(async function () { await admin.query('TRUNCATE ' + table + '_rows, ' + namespace + '.devicestatus_days, ' + namespace + '.tenant_seal_lock'); });

  after(async function () {
    try {
      if (reader) await reader.end();
      if (admin) {
        await admin.query(`DROP SCHEMA IF EXISTS ${namespace} CASCADE`);
        await admin.query(`DROP SCHEMA IF EXISTS ${keys} CASCADE`);
        await admin.query(`DROP OWNED BY ${role}`).catch(() => {});
        await admin.query(`DROP ROLE IF EXISTS ${role}`);
        await admin.end();
      }
    } finally { scope.setTenancyMode(mode); }
  });

  it('seeks the newest visible scalar, preserving soft deletes, empty results and tenant isolation', async function () {
    const visible = { _id: oid('current'), created_at: dated(-100000) };
    // devicestatus-created-at-canonical: a null created_at is no longer storable; the
    // array and object shapes were already filtered as non-storable (declared-types-trusted).
    await insert(A, visible, { _id: oid('older'), created_at: dated(-200000) },
      { _id: oid('deleted'), created_at: dated(-50000), isValid: false },
      { _id: oid('deleted-array'), created_at: [dated(-50000)], isValid: [false] },
      { _id: oid('object'), created_at: {} },
      { _id: oid('array-without-strings'), created_at: [null, 12] });
    await insert(B, { _id: oid('foreign-array'), created_at: [dated(-10000)] });
    assert.deepEqual(await list(A), [visible]);
    assert.equal(seen.length, 1);
    assert.match(seen[0].text, /WITH bad AS MATERIALIZED/);
    const largest = { count: Number.MAX_SAFE_INTEGER };
    const expected = await list(A, largest, generic);
    assert.deepEqual(await list(A, largest), expected);
    assert.match(seen[0].text, /WITH bad AS MATERIALIZED/);
    assert.equal(seen[0].values.at(-1), largest.count);
    assert.deepEqual(await list(A, { count: 0 }), []);
    assert.equal(seen.length, 0);
    assert.deepEqual(await list(EMPTY), []);
  });

  // record-identity-parity (supersedes tie-order-strings-first): the string and UTF-8/UTF-16 tie arm is
  // retired; a tie orders by the ObjectId bytes, inserted here out of that order.
  it('orders a top tie by ObjectId identity in one read transaction and uses the generic reader on other shapes', async function () {
    const created_at = dated(-1000);
    const ids = ['ff', '80', '00', '7f', '01'].map(prefix => new ObjectId(prefix + '0'.repeat(22)));
    await insert(A, ...ids.map(_id => ({ _id, created_at })));
    const full = await list(A, { count: ids.length });
    const ascending = ids.map(String).sort();
    assert.deepEqual(full.map(doc => String(doc._id)), ascending);
    assert.equal(seen.length, 1);
    assert.equal(transactions, 1);
    assert.deepEqual(full, await list(A, { count: ids.length }, generic));
    const expected = await list(A, {}, generic);
    assert.deepEqual(expected.map(doc => String(doc._id)), [ascending[0]]);
    assert.deepEqual(await list(A), expected);
    assert.equal(transactions, 1);
    assert.equal(seen.length, 1);
    assert.match(seen[0].text, /WITH bad AS MATERIALIZED/);
    for (const opts of [{ count: undefined }, { sort: { created_at: 1 } }, { find: { isValid: 'true' } }]) {
      const original = await list(A, structuredClone(opts), generic);
      assert.deepEqual(await list(A, opts), original);
      assert.equal(seen.length, 1);
      assert.doesNotMatch(seen[0].text, /WITH bad AS MATERIALIZED/);
    }
  });

  it('bounds the ordinary history scan under active RLS', async function () {
    for (const tenant of [A, B]) {
      await withTenant(admin, tenant, () => admin.query(`INSERT INTO ${table} (tenant_id, id_kind, doc)
        SELECT $1, 'objectid', jsonb_build_object('_id', lpad(to_hex(n), 24, '0'),
          'created_at', to_char((now() AT TIME ZONE 'UTC') - n * interval '5 minutes', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
        FROM generate_series(1, 576) AS n`, [tenant]));
    }
    await admin.query('ANALYZE ' + table + '_rows');
    const explain = statement => scope.withTenant(A, () => reader.readOnlyTransaction(async () => {
      const { rows } = await reader.query('EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) ' + statement.text, statement.values);
      return rows[0]['QUERY PLAN'][0];
    }));
    function walk (node) { return [node, ...(node.Plans || []).flatMap(walk)]; }
    // created_at and identifier are declared single values: the sealed layout has no array index.
    const arrayIndexes = (await admin.query(`SELECT indexname FROM pg_indexes WHERE schemaname=$1
      AND tablename LIKE 'devicestatus_rows%' AND indexdef LIKE '%= ''array''%'`, [namespace])).rows.map(r => r.indexname);
    assert.deepEqual(arrayIndexes, []);
    const hotRelation = name => typeof name === 'string' && name.startsWith('devicestatus_rows');
    for (const count of [1, 100]) {
      const expected = await list(A, { count }, generic);
      const original = seen[0];
      assert.equal(expected.length, count);
      assert.deepEqual(await list(A, { count }), expected);
      assert.equal(seen.length, 1);
      const old = await explain(original);
      const indexed = await explain(seen[0]);
      assert(walk(old.Plan).length);
      const scans = walk(indexed.Plan).filter(n => hotRelation(n['Relation Name']));
      assert(scans.length >= 1);
      for (const node of scans) {
        assert(node['Actual Rows'] + (node['Rows Removed by Filter'] || 0) <= count + 1, JSON.stringify(node));
      }
    }
    const options = { count: 100 };
    const boundary = (await list(A, options, generic))[99];
    await insert(A, { _id: oid('tie-at-100'), created_at: boundary.created_at });
    const tied = await list(A, options, generic);
    assert.deepEqual(tied.map(doc => String(doc._id)), Array.from({ length: 100 }, (_, i) => String(counter(i + 1))));
    assert.deepEqual(await list(A, options), tied);
    assert.equal(transactions, 1);
    assert.equal(seen.length, 1);
    assert.match(seen[0].text, /WITH bad AS MATERIALIZED/);

    const historical = Array.from({ length: 120 }, (_, i) => ({ _id: oid('historical-' + i),
      created_at: new Date(Date.UTC(2020, 0, 1, 0, i)).toISOString() }));
    await insert(A, ...historical);
    await admin.query('ANALYZE ' + table + '_rows');
    const lo = historical[10].created_at, hi = historical[90].created_at;
    // Use the actual wrapper. Upper-only and reversed operator order keep their v1 edge semantics.
    for (const [range, matches] of [[{ $lte: hi, $gt: lo }, historical.slice(11, 91)],
      [{ $gte: lo, $lt: hi }, historical.slice(10, 90)], [{ $lt: lo }, historical.slice(0, 10)]]) {
      const query = { count: 100, find: { created_at: range } };
      const oracle = await list(A, structuredClone(query), generic);
      assert.deepEqual(oracle, matches.reverse());
      assert.deepEqual(await list(A, query), oracle);
      assert.equal(seen.length, 1);
      assert.match(seen[0].text, /WITH bad AS MATERIALIZED/);
      if (range.$gt) {
        const plan = walk((await explain(seen[0])).Plan);
        // Partition indexes are named after their partition (devicestatus_rows_*_tenant_id_created_at_*).
        assert(plan.some(node => /tenant_created|tenant_id_created_at/.test(node['Index Name'] || '') &&
          node['Index Cond']?.includes(lo) && node['Index Cond']?.includes(hi)));
      }
    }
  });
});
