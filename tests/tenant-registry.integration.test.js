'use strict';

// Decision tenant-registry on actual PostgreSQL: the catalogue, the deployment
// grants, the definer functions' narrow results, per-tenant RLS on the
// attribute tables, the reader's attribute check and the revision signal.
// A disposable database with the baseline installed; synthetic tenants and hosts only.
// covers: lib/tenant-registry/postgres.js, lib/tenant-registry/rules.js
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { Client } = require('pg');
const scope = require('../lib/storage/tenant-scope');
const connect = require('../lib/storage/postgres-connection');
const baseline = require('./support/postgres-baseline');
const registry = require('../lib/tenant-registry/postgres');
const rules = require('../lib/tenant-registry/rules');
const { optInSuite } = require('./support/opt-in');

optInSuite(!!process.env.NS_TEST_POSTGRES_ADMIN_URI, 'NS_TEST_POSTGRES_ADMIN_URI')('tenant registry (actual PostgreSQL)', function () {
  this.timeout(120000);
  // Logins in the baseline's group roles: api resolves and reads, realtime enumerates; the intruder's group
  // (seal_operator) holds no registry function.
  const groups = { api: 'api', realtime: 'realtime', intruder: 'seal_operator' };
  const roles = {};
  const A = randomUUID(), B = randomUUID(), C = randomUUID();
  const key = () => randomBytes(32).toString('base64');
  const urls = {}, connections = {};
  let lab, admin, prior;
  const q = (sql, values) => admin.query(sql, values);
  async function seed (tenant, hosts, state = 'active') {
    await q(`INSERT INTO nightscout.tenant_registry (tenant_id, state, signing_version) VALUES ($1, $2, 1)`, [tenant, state]);
    for (const [host, kind] of hosts) await q(`INSERT INTO nightscout.tenant_registry_hosts (host, tenant_id, kind) VALUES ($1, $2, $3)`, [host, tenant, kind]);
    await q(`INSERT INTO nightscout.tenant_registry_keys (tenant_id, purpose, kid, public_key) VALUES ($1, 'access', 'key1', $2), ($1, 'management', 'management1', $3)`, [tenant, key(), key()]);
  }
  before(async function () {
    prior = scope.getTenancyMode(); scope.setTenancyMode('multi');
    lab = await baseline.open(); admin = lab.admin;
    for (const [kind, group] of Object.entries(groups)) { urls[kind] = await lab.login(group); roles[kind] = lab.roleOf(urls[kind]); }
    await seed(A, [['one.example.test', 'alias'], ['one-internal.svc.test', 'internal']]);
    await seed(B, [['two.example.test', 'alias']]);
    await seed(C, [['three.example.test', 'alias']], 'removed');
    for (const kind of ['api', 'realtime', 'intruder']) connections[kind] = await connect({ connectionString: urls[kind], max: 1 });
  });
  after(async function () {
    for (const connection of Object.values(connections)) await connection.end().catch(() => {});
    if (lab) await lab.close();
    scope.setTenancyMode(prior);
  });
  const reader = kind => registry.create({ connection: connections[kind] });

  it('TR_LOOKUP: one exact host of any kind maps to its tenant id, state and kind; anything else maps to nothing', async function () {
    const r = reader('api');
    assert.deepEqual({ ...await r.lookup('one.example.test') }, { tenant: A, state: 'active', kind: 'alias' });
    assert.deepEqual({ ...await r.lookup('one-internal.svc.test') }, { tenant: A, state: 'active', kind: 'internal' });
    assert.equal(await r.lookup('ONE.example.test'), null, 'exact match only; callers normalise');
    assert.equal(await r.lookup('example.test'), null, 'no suffix or prefix match');
    assert.deepEqual({ ...await r.lookup('three.example.test') }, { tenant: C, state: 'removed', kind: 'alias' });
    // The function's one read is `host = $1`, the primary key, whatever the kind.
    await q('BEGIN'); await q('SET LOCAL enable_seqscan = off');
    try {
      const plan = JSON.stringify((await q('EXPLAIN (FORMAT JSON) SELECT h.tenant_id, h.kind FROM nightscout.tenant_registry_hosts h WHERE h.host = $1', ['one.example.test'])).rows);
      assert.match(plan, /tenant_registry_hosts_pkey/, 'host lookups stay on the primary key');
    } finally { await q('ROLLBACK'); }
  });

  it('TR_DEFINER_NARROW: the definer functions return only the host mapping (three columns, at most one row) and active ids, and leave no binding behind', async function () {
    const client = new Client({ connectionString: urls.api }); await client.connect();
    const rt = new Client({ connectionString: urls.realtime }); await rt.connect();
    try {
      await client.query('BEGIN READ ONLY');
      const hit = await client.query(`SELECT * FROM nightscout.tenant_registry_lookup($1)`, ['one.example.test']);
      assert.deepEqual(hit.fields.map(field => field.name), ['tenant_id', 'state', 'kind']);
      assert.deepEqual(hit.rows, [{ tenant_id: A, state: 'active', kind: 'alias' }]);
      for (const probe of ['', '%', '*', 'two.example.test OR true', 'one.example.test.']) {
        const rows = (await client.query(`SELECT * FROM nightscout.tenant_registry_lookup($1)`, [probe]).catch(() => ({ rows: [] }))).rows;
        assert.deepEqual(rows, [], 'probe ' + JSON.stringify(probe) + ' maps to nothing');
      }
      const bound = (await client.query("SELECT coalesce(current_setting('app.current_tenant_id', true), '') AS bound")).rows[0].bound;
      assert.equal(bound, '', 'the function\'s tenant binding does not reach the caller');
      await client.query('ROLLBACK');
      const page = await rt.query(`SELECT * FROM nightscout.tenant_registry_tenants(NULL, 100)`);
      assert.deepEqual(page.fields.map(field => field.name), ['tenant_id'], 'enumeration returns ids only, no hosts');
      assert.deepEqual(page.rows.map(row => row.tenant_id).sort(), [A, B].sort(), 'only active tenants');
    } finally { await client.end(); await rt.end(); }
  });

  it('TR_ISOLATION: with tenant A bound, a serving identity sees A\'s registry rows and no B rows; it holds no direct read of hosts or the clock', async function () {
    const client = new Client({ connectionString: urls.api }); await client.connect();
    try {
      await client.query('BEGIN READ ONLY');
      await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [A]);
      const tenants = (await client.query(`SELECT tenant_id FROM nightscout.tenant_registry`)).rows.map(row => row.tenant_id);
      const keys = (await client.query(`SELECT DISTINCT tenant_id FROM nightscout.tenant_registry_keys`)).rows.map(row => row.tenant_id);
      assert.deepEqual(tenants, [A]); assert.deepEqual(keys, [A]);
      await client.query('ROLLBACK');
      await client.query('BEGIN READ ONLY');
      assert.equal((await client.query(`SELECT count(*)::int AS n FROM nightscout.tenant_registry`)).rows[0].n, 0, 'nothing without a binding');
      await client.query('ROLLBACK');
      for (const table of ['tenant_registry_hosts', 'tenant_registry_clock']) {
        await assert.rejects(client.query(`SELECT * FROM nightscout.${table}`), /permission denied/, table);
      }
    } finally { await client.end(); }
    const entry = await reader('api').entry(A);
    assert.equal(entry.tenant, A); assert.equal(entry.signingVersion, 1);
    assert.deepEqual(entry.keys.map(row => row.purpose), ['access', 'management']);
  });

  it('TR_GRANTS: PUBLIC and an ungranted login cannot execute the functions; the resolver cannot enumerate', async function () {
    await assert.rejects(reader('intruder').lookup('one.example.test'), /permission denied/);
    await assert.rejects(reader('api').page(null, 10), /permission denied/);
    const acl = (await q(`SELECT bool_or(EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0)) AS public FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'nightscout' AND p.proname LIKE 'tenant\\_registry\\_%'`)).rows[0];
    assert.equal(acl.public, false);
  });

  it('TR_REVISION: every registry change moves the aggregate revision in the same transaction; a rolled-back change does not', async function () {
    const r = reader('realtime');
    const before = BigInt(await r.revision());
    const D = randomUUID();
    await q('BEGIN'); await seed(D, [['four.example.test', 'alias']]); await q('ROLLBACK');
    assert.equal(BigInt(await r.revision()), before);
    await seed(D, [['four.example.test', 'alias']]);
    const after = BigInt(await r.revision());
    assert.ok(after > before, 'moved by the committed change');
    await q(`DELETE FROM nightscout.tenant_registry_hosts WHERE tenant_id = $1`, [D]);
    await q(`UPDATE nightscout.tenant_registry SET state = 'removed' WHERE tenant_id = $1`, [D]);
    assert.ok(BigInt(await r.revision()) > after);
  });

  it('TR_ADDRESSED: a change names only the tenants it touched, from the revision snapshot; another tenant\'s change is not disclosed', async function () {
    const api = reader('api'), realtime = reader('realtime');
    const before = await api.revision();
    assert.deepEqual([...(await api.changed(before, [A, B])).changed], []);
    await q(`INSERT INTO nightscout.tenant_registry_keys (tenant_id, purpose, kid, public_key) VALUES ($1, 'access', 'key2', $2)`, [B, key()]);
    const E = randomUUID();
    await seed(E, [['five.example.test', 'alias']]);
    const moved = await api.changed(before, [A, B]);
    assert.ok(BigInt(moved.revision) > BigInt(before));
    assert.deepEqual([...moved.changed], [B], 'B changed; A did not; E is not disclosed to a caller that did not name it');
    assert.deepEqual([...(await realtime.changed(moved.revision, [A, B, E])).changed], []);
    await q(`DELETE FROM nightscout.tenant_registry_hosts WHERE tenant_id = $1`, [E]);
    await q(`UPDATE nightscout.tenant_registry SET state = 'removed' WHERE tenant_id = $1`, [E]);
    assert.deepEqual([...(await realtime.changed(moved.revision, [A, B, E])).changed], [E], 'removal is addressed to the removed tenant');
    await assert.rejects(connections.intruder.readOnly(`SELECT * FROM nightscout.tenant_registry_changed(0, ARRAY[]::uuid[])`), { code: '42501' });
  });

  it('TR_ENUMERATE: pages of active ids in id order, one revision per enumeration', async function () {
    const many = Array.from({ length: 25 }, () => randomUUID());
    for (const [i, tenant] of many.entries()) await seed(tenant, [['bulk-' + i + '.example.test', 'alias']]);
    const r = reader('realtime');
    const all = await r.enumerate({ pageSize: 7 });
    assert.deepEqual([...all.tenants], [A, B, ...many].sort());
    assert.equal(all.revision, await r.revision());
    assert.ok(r.stats().pages >= 4);
  });

  it('TR_RULES: Vault key names and lock keys derive from the tenant id alone', function () {
    assert.equal(rules.vaultKey(A, 'data'), 'tenant-data-' + A);
    assert.notEqual(rules.vaultKey(A, 'data'), rules.vaultKey(B, 'data'));
    assert.throws(() => rules.vaultKey(A, 'root'));
    // Signing keys are derived, not Transit keys (decision deployment-signing-secret).
    for (const retired of ['signing', 'access', 'management', 'human-data', 'human-management']) assert.throws(() => rules.vaultKey(A, retired), TypeError, retired);
    assert.throws(() => rules.vaultKey(rules.METADATA_TENANT, 'data'));
    const lock = BigInt(rules.lockKey(A));
    assert.ok(lock >= 1n && lock <= 9223372036854775807n);
    assert.equal(rules.lockKey(A), rules.lockKey(A));
    assert.notEqual(rules.lockKey(A), rules.lockKey(B));
  });
});
