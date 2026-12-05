'use strict';
// covers: lib/storage/realtime-window-role.js, lib/server/ordinary-deployment-grants.js

// The realtime window role (contracts C2(5), C6(3) amended 2026-11-29): the
// realtime login reads what frame building reads, for its bound tenant only,
// and writes nothing. The window is bounded by realtime's queries (C3(2)).
// Break-it controls (C7(4), authorization): with the tenant policy disabled an
// unbound read returns rows, and with a write grant a write succeeds.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Client } = require('pg');
const { run } = require('../lib/migrations/postgres');
const windowRole = require('../lib/storage/realtime-window-role');
const { realtimeGrants } = require('../lib/server/ordinary-deployment-grants');
const { optInSuite } = require('./support/opt-in');

const uri = process.env.NS_TEST_POSTGRES_ADMIN_URI;
const A = '11111111-1111-4111-8111-111111111111', B = '22222222-2222-4222-8222-222222222222';
const HOUR = 3600000, DAY = 24 * HOUR;

optInSuite(!!uri, 'disposable NS_TEST_POSTGRES_ADMIN_URI')('realtime window role', function () {
  this.timeout(60000);
  const prefix = 'rtw_' + crypto.randomBytes(5).toString('hex');
  const ns = Object.fromEntries(['storage_keys', 'entries', 'treatments', 'devicestatus', 'profile', 'food', 'activity', 'clock', 'rt_checkpoint']
    .map(kind => [kind, prefix + '_' + kind]));
  const namespaces = { ...ns, storageKeys: ns.storage_keys };
  const roles = { api: prefix + '_api', realtime: prefix + '_realtime', realtime_window: prefix + '_realtime_window' };
  const layout = { namespaces, roles };
  let admin, realtime;
  const now = Date.now();
  const iso = ms => new Date(ms).toISOString();
  const oid = n => crypto.createHash('sha256').update(prefix + n).digest('hex').slice(0, 24);

  async function bound (client, tenant, fn) {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    try {
      if (tenant) await client.query("SELECT set_config('app.current_tenant_id',$1,true)", [tenant]);
      return await fn();
    } finally { await client.query('ROLLBACK'); }
  }
  const count = async (client, tenant, sql) => bound(client, tenant, async () => Number((await client.query(sql)).rows[0].count));
  // Each table holds, per tenant: two rows (1 h and 3 days back; profile one).
  const windowCounts = async (client, tenant) => {
    const out = [];
    for (const sql of [
      `SELECT count(*) FROM "${ns.profile}".profile`,
      `SELECT count(*) FROM "${ns.entries}".entries_rows`,
      `SELECT count(*) FROM "${ns.treatments}".treatments_rows`,
      `SELECT count(*) FROM "${ns.devicestatus}".devicestatus_rows`,
      `SELECT count(*) FROM "${ns.devicestatus}".devicestatus`,
    ]) out.push(await count(client, tenant, sql));
    return out;
  };

  before(async function () {
    assert.match(new URL(uri).pathname, /test/i);
    admin = new Client({ connectionString: uri }); await admin.connect();
    const up = (namespace, catalogue, keys) => run('up', { direct: true, connectionString: uri, namespace, catalogue, ...(keys ? { storageKeysNamespace: ns.storage_keys } : {}) });
    await up(ns.storage_keys, require('../lib/storage/lean-storage-keys').catalogue);
    await up(ns.entries, require('../migrations/candidates/postgres-entries-lean-v1.json'), true);
    await up(ns.treatments, require('../migrations/candidates/postgres-treatments-lean-v1.json'), true);
    await up(ns.devicestatus, require('../migrations/candidates/postgres-devicestatus-socket-order-v1.json'), true);
    await up(ns.profile, require('../migrations/candidates/postgres-profile-v1.json'));
    await up(ns.food, require('../migrations/candidates/postgres-food-v1.json'));
    await up(ns.activity, require('../migrations/candidates/postgres-activity-v1.json'));
    await up(ns.clock, require('../migrations/candidates/postgres-write-clock-v1.json'));
    await up(ns.rt_checkpoint, require('../migrations/candidates/postgres-consumer-checkpoint-v1.json'));
    const password = crypto.randomBytes(12).toString('hex');
    await admin.query(`CREATE ROLE "${roles.realtime}" LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${password}'`);
    await admin.query(`CREATE ROLE "${roles.api}" NOLOGIN NOSUPERUSER NOBYPASSRLS`);
    await admin.query(`CREATE ROLE "${roles.realtime_window}" NOLOGIN NOSUPERUSER NOBYPASSRLS`);
    for (const sql of realtimeGrants(layout)) await admin.query(sql);
    // Rows, written by the bypassing administrator: tenant keys 1 (A) and 2 (B).
    const K = ns.storage_keys;
    await admin.query(`INSERT INTO "${K}".storage_tenant_keys(tenant_id) VALUES ($1),($2)`, [A, B]);
    for (const [tenant, key] of [[A, 1], [B, 2]]) {
      for (const [age, n] of [[HOUR, 1], [3 * DAY, 2]]) {
        await admin.query(`INSERT INTO "${ns.entries}".entries_rows (tenant, object_id, date, flags) VALUES ($1, decode($2,'hex'), $3, 0)`, [key, oid(key + 'e' + n), now - age]);
        await admin.query(`INSERT INTO "${ns.treatments}".treatments_rows (tenant, object_id, created_ms, flags) VALUES ($1, decode($2,'hex'), $3, 1)`, [key, oid(key + 't' + n), now - age]);
        await admin.query(`INSERT INTO "${ns.devicestatus}".devicestatus_rows (tenant, doc, day) VALUES ($1, $2, $3::date)`,
          [key, { _id: oid(key + 'd' + n), created_at: iso(now - age) }, iso(now - age).slice(0, 10)]);
      }
      await admin.query(`INSERT INTO "${ns.profile}".profile (tenant_id, id_kind, doc) VALUES ($1, 'objectid', $2)`,
        [tenant, { _id: oid(key + 'p'), startDate: iso(now - 30 * DAY), defaultProfile: 'Default', store: {} }]);
      await admin.query(`INSERT INTO "${ns.devicestatus}".devicestatus_days (tenant, day, body, ids, count) VALUES ($1, $2::date, '\\x00', ARRAY[decode($3,'hex')], 1)`,
        [key, iso(now - 10 * DAY).slice(0, 10), oid(key + 'sealed')]);
    }
    const url = new URL(uri); url.username = roles.realtime; url.password = password;
    realtime = new Client({ connectionString: url.toString() }); await realtime.connect();
  });

  after(async function () {
    if (realtime) await realtime.end().catch(() => {});
    if (!admin) return;
    for (const schema of Object.values(ns)) await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
    for (const role of Object.values(roles)) {
      await admin.query(`DROP OWNED BY "${role}"`).catch(() => {});
      await admin.query(`DROP ROLE IF EXISTS "${role}"`).catch(() => {});
    }
    await admin.end();
  });

  it('reads the bound tenant\'s rows of every collection the frame carries, and nothing unbound or cross-tenant', async function () {
    assert.deepEqual(await windowCounts(realtime, A), [1, 2, 2, 2, 2]);
    assert.deepEqual(await windowCounts(realtime, B), [1, 2, 2, 2, 2]);
    assert.equal(await count(realtime, A, `SELECT count(*) FROM "${ns.entries}".entries_rows WHERE tenant = 2`), 0);
    assert.equal(await count(realtime, A, `SELECT count(*) FROM "${ns.storage_keys}".storage_tenant_keys`), 1);
    assert.deepEqual(await windowCounts(realtime, null), [0, 0, 0, 0, 0]);
  });

  it('cannot read the sealed days, food or activity, and every write fails (census control)', async function () {
    for (const table of [`"${ns.devicestatus}".devicestatus_days`, `"${ns.food}".food`, `"${ns.activity}".activity`]) {
      await assert.rejects(count(realtime, A, `SELECT count(*) FROM ${table}`), { code: '42501' }, table);
    }
    const write = async sql => {
      await realtime.query('BEGIN');
      try {
        await realtime.query("SELECT set_config('app.current_tenant_id',$1,true)", [A]);
        await realtime.query(sql);
      } finally { await realtime.query('ROLLBACK'); }
    };
    for (const sql of [`DELETE FROM "${ns.entries}".entries_rows`, `UPDATE "${ns.treatments}".treatments_rows SET flags = flags`,
      `DELETE FROM "${ns.devicestatus}".devicestatus_rows`, `UPDATE "${ns.profile}".profile SET doc = doc`,
      `INSERT INTO "${ns.storage_keys}".storage_labels(tenant_id, kind, value) VALUES ('${A}', 'device', 'x')`,
      `UPDATE "${ns.clock}".tenant_write_clock SET last_stamp = last_stamp`]) {
      await assert.rejects(write(sql), { code: '42501' }, sql);
    }
    // C6(6): a read-only identity. Neither the window role nor the realtime login can write any
    // table of these schemas (the write clock included), so the restore census exempts it.
    const writes = (await admin.query(`SELECT r.rolname, c.oid::regclass::text AS rel FROM pg_roles r, pg_class c
      WHERE r.rolname = ANY($1) AND c.relnamespace::regnamespace::text = ANY($2) AND c.relkind IN ('r','p','v')
        AND (has_table_privilege(r.oid, c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          OR has_any_column_privilege(r.oid, c.oid, 'INSERT,UPDATE,REFERENCES'))`,
    [[roles.realtime, roles.realtime_window], Object.values(ns)])).rows;
    assert.deepEqual(writes, []);
    const role = (await admin.query('SELECT rolcanlogin, rolbypassrls, rolsuper FROM pg_roles WHERE rolname=$1', [roles.realtime_window])).rows[0];
    assert.deepEqual(role, { rolcanlogin: false, rolbypassrls: false, rolsuper: false });
    await assert.rejects(realtime.query(`SET ROLE "${roles.realtime_window}"`), { code: '42501' });
  });

  it('break-it: without the tenant policy an unbound read sees rows; with a write grant a write lands', async function () {
    const table = `"${ns.entries}".entries_rows`;
    await admin.query(`ALTER TABLE ${table} DISABLE ROW LEVEL SECURITY`);
    try {
      assert.equal(await count(realtime, null, `SELECT count(*) FROM ${table}`), 4);
    } finally { await admin.query(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`); }
    assert.equal(await count(realtime, null, `SELECT count(*) FROM ${table}`), 0);
    await admin.query(`GRANT DELETE ON ${table} TO "${roles.realtime_window}"`);
    try {
      await realtime.query('BEGIN');
      await realtime.query("SELECT set_config('app.current_tenant_id',$1,true)", [A]);
      assert.equal((await realtime.query(`DELETE FROM ${table}`)).rowCount, 2);
      await realtime.query('ROLLBACK');
    } finally { await admin.query(`REVOKE DELETE ON ${table} FROM "${roles.realtime_window}"`); }
  });

  it('revokes direct grants on the realtime login and keeps the inherited reads (C6(3))', async function () {
    const L = `"${roles.realtime}"`;
    // A leftover direct grant (an earlier round's fixture): table, view, function, schema.
    const direct = [`"${ns.entries}".entries_rows`, `"${ns.devicestatus}".devicestatus`, `"${ns.profile}".profile`];
    for (const name of direct) await admin.query(`GRANT SELECT ON ${name} TO ${L}`);
    await admin.query(`GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA "${ns.storage_keys}" TO ${L}`);
    await admin.query(`GRANT USAGE ON SCHEMA "${ns.treatments}" TO ${L}`);
    const held = async () => Number((await admin.query(`SELECT
      (SELECT count(*) FROM information_schema.role_table_grants WHERE grantee = $1 AND table_schema = ANY($2::text[]))
      + (SELECT count(*) FROM information_schema.role_routine_grants WHERE grantee = $1 AND routine_schema = ANY($2::text[]))
      + (SELECT count(*) FROM pg_namespace n, aclexplode(n.nspacl) a WHERE n.nspname = ANY($2::text[]) AND a.grantee = $3::regrole) AS n`,
    [roles.realtime, [ns.entries, ns.treatments, ns.devicestatus, ns.profile, ns.storage_keys], roles.realtime])).rows[0].n);
    assert(await held() > 0, 'the leftover direct grants are held');
    for (const sql of realtimeGrants(layout)) await admin.query(sql);
    assert.equal(await held(), 0, 'no direct grant on the window schemas remains on the login');
    // The window role keeps its grants, and the login still inherits it (not SET).
    const membership = (await admin.query(`SELECT m.inherit_option, m.set_option FROM pg_auth_members m
      WHERE m.roleid = $1::regrole AND m.member = $2::regrole`, [roles.realtime_window, roles.realtime])).rows;
    assert.deepEqual(membership, [{ inherit_option: true, set_option: false }]);
    assert.deepEqual(await windowCounts(realtime, A), [1, 2, 2, 2, 2]);
    assert.deepEqual(await windowCounts(realtime, null), [0, 0, 0, 0, 0]);
  });

  it('serves a window bound from the tenant b-tree index (form 1)', async function () {
    const plan = await bound(realtime, A, async () => JSON.stringify((await realtime.query(
      `EXPLAIN (FORMAT JSON) SELECT * FROM "${ns.entries}".entries_rows WHERE "date" >= $1::double precision`, [now - 2 * DAY])).rows[0]));
    assert.match(plan, /entries_tenant_date_type/);
  });

  it('leaves the lean storage binding check accepting', async function () {
    const binding = require('../lib/storage/lean-storage-binding');
    const query = (text, values) => admin.query(text, values);
    for (const domain of ['entries', 'treatments']) await binding.verify(query, ns[domain], domain, ns.storage_keys);
  });
});
