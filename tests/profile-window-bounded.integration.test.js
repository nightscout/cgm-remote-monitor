'use strict';

// The evaluator's working set holds one profile: the latest by start time.
// It is read from the text start-time index with its ties (migrations 0101 and
// 0102 of the profile catalogues). This compares that read, row for row, with
// the read over every profile it replaced, and counts the rows each examines.

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { Client } = require('pg');
const { run } = require('../lib/migrations/postgres');
const policy = require('../lib/storage/clinical-working-set-policy');
const { Params } = require('../lib/storage/postgres-filter');
const { optInSuite } = require('./support/opt-in');

const uri = process.env.NS_TEST_POSTGRES_ADMIN_URI;
const A = '11111111-1111-4111-8111-111111111111', B = '22222222-2222-4222-8222-222222222222';
const AT = Date.UTC(2026, 10, 25, 12);

optInSuite(!!uri, 'NS_TEST_POSTGRES_ADMIN_URI')('profile working set read from the start-time index', function () {
  this.timeout(120000);
  const namespace = 'profile_window_' + randomBytes(6).toString('hex'), role = namespace + '_reader';
  const table = '"' + namespace + '".profile';
  let admin, reader;

  // The statement postgres-durable-replay.js builds for the profile domain.
  function statement (bounded) {
    const params = new Params(), rule = policy.sql('profile', policy.create({ extendedSettings: {} }, AT), params);
    return { text: "SELECT id_kind,doc," + rule.guard + ' AS unsortable FROM (SELECT *, NULL::bigint AS ordinal FROM ' +
      (bounded ? rule.rows(table) : table) + ') window_rows WHERE ' + rule.branches[0] + rule.tail, values: params.values };
  }
  async function asTenant (tenant, fn) {
    await reader.query('BEGIN');
    try {
      await reader.query("SELECT set_config('app.current_tenant_id',$1,true)", [tenant]);
      return await fn();
    } finally { await reader.query('COMMIT'); }
  }
  const read = (bounded, tenant = A) => asTenant(tenant, async () => (await reader.query(statement(bounded))).rows);
  async function examined (bounded) {
    const { text, values } = statement(bounded);
    const plan = await asTenant(A, async () => (await reader.query('EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) ' + text, values)).rows[0]['QUERY PLAN'][0].Plan);
    const walk = node => [node, ...(node.Plans || []).flatMap(walk)];
    return walk(plan).filter(node => node['Relation Name'] === 'profile').reduce((sum, node) => sum + node['Actual Loops'] *
      (node['Actual Rows'] + (node['Rows Removed by Filter'] || 0) + (node['Rows Removed by Index Recheck'] || 0)), 0);
  }
  async function seed (docs) {
    await admin.query('TRUNCATE ' + table);
    for (const tenant of [A, B]) for (const doc of docs) {
      const objectid = /^[0-9a-f]{24}$/.test(doc._id);
      await admin.query('INSERT INTO ' + table + ' (tenant_id,id_kind,doc) VALUES ($1,$2,$3)',
        [tenant, objectid ? 'objectid' : 'string', JSON.stringify(tenant === B ? { ...doc, defaultProfile: 'other tenant' } : doc)]);
    }
  }
  const same = async () => {
    for (const tenant of [A, B]) assert.deepEqual(await read(true, tenant), await read(false, tenant));
    return read(true);
  };

  before(async function () {
    admin = new Client({ connectionString: uri }); await admin.connect();
    await run('up', { direct: true, connectionString: uri, namespace, catalogue: require('../migrations/candidates/postgres-profile-v1.json') });
    const password = randomBytes(18).toString('hex');
    await admin.query(`CREATE ROLE "${role}" LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${password}'`);
    await admin.query(`GRANT USAGE ON SCHEMA "${namespace}" TO "${role}"; GRANT SELECT ON ${table} TO "${role}"`);
    const url = new URL(uri); url.username = role; url.password = password;
    reader = new Client({ connectionString: url.toString() }); await reader.connect();
  });
  after(async function () {
    if (reader) await reader.end();
    if (admin) {
      await admin.query('DROP SCHEMA IF EXISTS "' + namespace + '" CASCADE'); await admin.query(`DROP ROLE IF EXISTS "${role}"`);
      await admin.end();
    }
  });

  it('builds both indexes with the predicates the read uses, to the letter', async function () {
    const defs = (await admin.query('SELECT indexname, indexdef FROM pg_indexes WHERE schemaname=$1 AND indexname = ANY($2)', [namespace, ['profile_tenant_start_text', 'profile_tenant_start_exception']])).rows;
    assert.deepEqual(defs.map(row => row.indexname).sort(), ['profile_tenant_start_exception', 'profile_tenant_start_text']);
    const sql = require('../migrations/candidates/postgres-profile-v1.json').migrations.flatMap(m => m.up).join('\n');
    for (const part of Object.values(policy.PROFILE_START)) assert(sql.includes(part), part);
    assert.deepEqual(require('../migrations/candidates/postgres-profile-socket-order-v1.json').migrations.filter(m => /_profile_start_/.test(m.name)),
      require('../migrations/candidates/postgres-profile-v1.json').migrations.filter(m => /_profile_start_/.test(m.name)));
  });

  it('returns the same winner and refusal as the read over every profile', async function () {
    const text = (id, startDate, extra = {}) => ({ _id: id, startDate, defaultProfile: 'Default', store: { Default: { dia: 5 } }, ...extra });
    const base = [text('old', '2026-01-01T00:00:00.000Z'), text('mid', '2026-06-01T00:00:00.000Z'),
      // One start time: string and ObjectId _id, and a later-sorting text that is not a canonical instant.
      text('tie-a', '2026-11-01T00:00:00.000Z'), text('tie-b', '2026-11-01T00:00:00.000Z'), text('0123456789abcdef01234567', '2026-11-01T00:00:00.000Z')];
    await seed([]);
    assert.deepEqual(await same(), []);
    await seed(base);
    assert.equal((await same())[0].doc._id, '0123456789abcdef01234567');
    await seed([...base, text('lower-case', 'a later text')]);
    assert.equal((await same())[0].doc._id, 'lower-case');
    // A deleted winner or exception is not visible to either read.
    await seed([...base, text('gone', '2027-01-01T00:00:00.000Z', { isValid: false }), { _id: 'gone-number', startDate: 9e15, isValid: false }]);
    assert.equal((await same())[0].doc._id, '0123456789abcdef01234567');
    // A start time that is not text sorts by MongoDB's type order: absent, null and numbers below text, a boolean above.
    for (const [doc, winner] of [[{ _id: 'x' }, '0123456789abcdef01234567'], [{ _id: 'x', startDate: null }, '0123456789abcdef01234567'],
      [{ _id: 'x', startDate: 9e15 }, '0123456789abcdef01234567'], [{ _id: 'x', startDate: false }, 'x']]) {
      await seed([...base, doc]);
      const rows = await same();
      assert.equal(rows[0].doc._id, winner); assert.equal(rows[0].unsortable, false);
    }
    await seed([{ _id: 'only', startDate: 5 }]);
    assert.equal((await same())[0].doc._id, 'only');
    // An array or subdocument start time refuses the working set (CLINICAL_WINDOW_UNSORTABLE_PROFILE) in both.
    for (const startDate of [['2026-01-01T00:00:00.000Z'], { at: 1 }]) {
      await seed([...base, { _id: 'x', startDate }]);
      assert.equal((await same())[0].unsortable, true);
    }
  });

  it('examines the winner and its ties, not every profile; control: the replaced read examines them all', async function () {
    await admin.query('TRUNCATE ' + table);
    for (const tenant of [A, B]) await admin.query(`INSERT INTO ${table} (tenant_id,id_kind,doc) SELECT $1,'string',jsonb_build_object('_id','p'||i,'defaultProfile','Default',
      'startDate',to_char(to_timestamp(1793664000 - i*3600) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS".000Z"')) FROM generate_series(1,2000) i`, [tenant]);
    await admin.query('ANALYZE ' + table);
    assert.deepEqual(await read(true), await read(false));
    const bounded = await examined(true), replaced = await examined(false);
    console.log('    profile rows examined: bounded=' + bounded + ' replaced=' + replaced + ' (2,000 profiles per tenant)');
    assert(bounded <= 2, 'bounded read examined ' + bounded);
    assert(replaced >= 2000, 'control: the replaced read examined ' + replaced);
    // One visible exception sends the read to every profile again.
    await admin.query('INSERT INTO ' + table + " (tenant_id,id_kind,doc) VALUES ($1,'string',$2)", [A, JSON.stringify({ _id: 'number', startDate: 1 })]);
    assert.deepEqual(await read(true), await read(false));
    assert((await examined(true)) >= 2000);
  });
});
