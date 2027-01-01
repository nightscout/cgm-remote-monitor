'use strict';
// covers: lib/storage/lean-storage-keys.js

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Client } = require('pg');
const baseline = require('./support/postgres-baseline');
const keys = require('../lib/storage/lean-storage-keys');
const { optInSuite } = require('./support/opt-in');

const uri = process.env.NS_TEST_POSTGRES_ADMIN_URI;
const tenantA = '11111111-1111-4111-8111-111111111111', tenantB = '22222222-2222-4222-8222-222222222222';
optInSuite(!!uri, 'NS_TEST_POSTGRES_ADMIN_URI')('lean clinical storage keys', function () {
  this.timeout(30000);
  const f = keys.functions();
  const clients = [];
  let lab, admin, reader, writer, other, independent;
  // Logins in the baseline's group roles: three api connections write, an evaluator login reads.
  async function connection (group) {
    const client = new Client({ connectionString: await lab.login(group), statement_timeout: 8000 });
    await client.connect();
    clients.push(client);
    return client;
  }
  async function begin (client, tenant) {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.current_tenant_id',$1,true)", [tenant]);
  }
  async function bound (client, tenant, fn) {
    await begin(client, tenant);
    try {
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    }
  }
  const one = (client, sql, args) => client.query('SELECT ' + sql + ' AS value', args).then(r => r.rows[0].value);
  async function waitForWriter (client, blocker) {
    const deadline = Date.now() + 5000;
    while (!(await one(admin, '$1::int=ANY(pg_blocking_pids($2))', [blocker.processID, client.processID]))) {
      if (Date.now() >= deadline) assert.fail('second first-use did not wait for the open transaction');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
  const tenantKey = c => one(c, f.tenantKey + '()');
  const ensure = c => one(c, f.ensureTenantKey + '()');
  const intern = (c, kind, label) => one(c, f.internLabel + '($1,$2)', [kind, label]);
  const label = (c, kind, id) => one(c, f.label + '($1,$2)', [kind, id]);

  before(async function () {
    lab = await baseline.open();
    admin = lab.admin;
    reader = await connection('evaluator');
    writer = await connection('api');
    other = await connection('api');
    independent = await connection('api');
  });
  after(async function () {
    await Promise.all(clients.map(c => c.end()));
    if (lab) await lab.close();
  });

  it('grants access to bound data and leaves identities, sequences and schema ownership to the operator', async function () {
    for (const client of [reader, writer]) {
      for (const [table, column] of [['storage_tenant_keys', 'tenant_key'], ['storage_labels', 'label_key']]) {
        const acl = await client.query(`SELECT has_schema_privilege('nightscout','CREATE') AS creates,
          has_table_privilege($1,'DELETE,TRUNCATE') AS deletes,
          has_column_privilege($1,$2,'INSERT,UPDATE') AS assigns,
          has_sequence_privilege(pg_get_serial_sequence($1,$2),'USAGE,UPDATE,SELECT') AS allocates,
          has_any_column_privilege($1,'UPDATE') AS updates`, ['nightscout.' + table, column]);
        assert.deepEqual(acl.rows[0], { creates: false, deletes: false, assigns: false, allocates: false, updates: false });
      }
    }
    assert.equal(await one(reader, "has_function_privilege($1,'EXECUTE')", [f.internLabel + '(text,text)']), false);
    assert.equal(await one(reader, "has_function_privilege($1,'EXECUTE')", [f.ensureTenantKey + '()']), false);
    assert.equal(await one(writer, "has_function_privilege($1,'EXECUTE')", [f.internLabel + '(text,text)']), true);
  });

  it('reads a missing tenant without allocating and rolls back both first-write allocations', async function () {
    assert.equal(await bound(reader, tenantA, tenantKey), null);
    await begin(writer, tenantA);
    try {
      assert.ok(Number.isInteger(await ensure(writer)));
      assert.ok(Number.isInteger(await intern(writer, 'device', 'synthetic pump')));
      assert.equal(await bound(reader, tenantA, tenantKey), null);
    } finally { await writer.query('ROLLBACK'); }
    assert.equal(await bound(reader, tenantA, tenantKey), null);
    await assert.rejects(bound(reader, tenantA, ensure), { code: '42501' });
    assert.equal(await tenantKey(writer), null);
    await assert.rejects(ensure(writer));
  });

  it('returns the same committed key for concurrent first uses and the original full labels', async function () {
    // A long incompressible label, within the b-tree entry bound of the unique
    // (tenant_id, kind, value) index (contract C3(4), P1; about 2.7 kB).
    const value = crypto.randomBytes(1200).toString('hex');
    await begin(writer, tenantA);
    let waiting, key, id;
    try {
      key = await ensure(writer);
      id = await intern(writer, 'device', value);
      waiting = bound(other, tenantA, async c => [await ensure(c), await intern(c, 'device', value)]);
      waiting.catch(() => {});
      await waitForWriter(other, writer);
      await writer.query('COMMIT');
      assert.deepEqual(await waiting, [key, id]);
    } finally {
      await writer.query('ROLLBACK');
      if (waiting) await Promise.allSettled([waiting]);
    }
    const stored = await bound(reader, tenantA, c => label(c, 'device', id));
    assert.equal(stored.length, value.length);
    assert.equal(stored, value);
    assert.equal(await bound(reader, tenantA, c => label(c, 'enteredBy', id)), null);
    assert.equal(await bound(reader, tenantB, c => label(c, 'device', id)), null);
    await bound(other, tenantB, async c => {
      assert.notEqual(await ensure(c), key);
      assert.notEqual(await intern(c, 'device', value), id);
      assert.equal(await one(c, '(SELECT count(*)::int FROM nightscout.storage_labels)'), 1);
    });
    assert.equal(await tenantKey(reader), null);
    assert.equal(await label(reader, 'device', id), null);
  });

  it('converges on one new label for an existing tenant independently of another tenant', async function () {
    const value = 'shared synthetic label';
    await begin(writer, tenantB);
    let pending, id;
    try {
      id = await intern(writer, 'enteredBy', value);
      pending = bound(other, tenantB, c => intern(c, 'enteredBy', value));
      pending.catch(() => {});
      await waitForWriter(other, writer);
      const foreign = await bound(independent, tenantA, c => intern(c, 'enteredBy', value));
      assert.notEqual(foreign, id);
      assert.equal(await bound(reader, tenantA, c => label(c, 'enteredBy', id)), null);
      await writer.query('COMMIT');
      assert.equal(await pending, id);
    } finally {
      await writer.query('ROLLBACK');
      if (pending) await Promise.allSettled([pending]);
    }
    await bound(reader, tenantB, async c => {
      assert.equal(await label(c, 'enteredBy', id), value);
      assert.equal(await one(c, '(SELECT count(*)::int FROM nightscout.storage_labels WHERE kind=$1 AND value=$2)', ['enteredBy', value]), 1);
    });
  });
  it('lets the waiting writer finish first use after the allocating transaction rolls back', async function () {
    const tenant = '33333333-3333-4333-8333-333333333333';
    await begin(writer, tenant);
    let first, pending;
    try {
      first = await intern(writer, 'type', 'synthetic');
      pending = bound(other, tenant, c => intern(c, 'type', 'synthetic'));
      pending.catch(() => {});
      await waitForWriter(other, writer);
    } finally { await writer.query('ROLLBACK'); }
    const committed = await pending;
    assert.notEqual(committed, first);
    await bound(reader, tenant, async c => {
      assert.equal(await label(c, 'type', committed), 'synthetic');
      assert.equal(await label(c, 'type', first), null);
    });
  });

  it('returns identical keys to synchronized first users without retrying their transactions', async function () {
    for (let i = 0; i < 32; i++) {
      const value = 'race-' + i;
      const ids = await Promise.all([writer, other, independent].map(c =>
        bound(c, tenantA, tx => intern(tx, 'type', value))));
      assert.equal(new Set(ids).size, 1);
      assert.equal(await bound(reader, tenantA, c => label(c, 'type', ids[0])), value);
    }
  });

  // Kept gate (round 6, R6-LOCK, migration 0002): ensure_storage_tenant_key() looks the key up first, so a
  // tenant that has one takes no ROW EXCLUSIVE on storage_tenant_keys (a partition attach's SHARE ROW
  // EXCLUSIVE no longer queues its writes). A tenant's first use still inserts, and takes the lock.
  it('an existing tenant ensures its key without a write lock on the key table', async function () {
    const keyLock = async client => one(client, "EXISTS(SELECT FROM pg_locks WHERE pid=pg_backend_pid() AND locktype='relation' AND relation=to_regclass($1) AND mode='RowExclusiveLock')", ['nightscout.storage_tenant_keys']);
    await bound(writer, tenantB, ensure);
    assert.equal(await bound(writer, tenantB, async c => { await ensure(c); return keyLock(c); }), false, 'NO_KEY_TABLE_WRITE_LOCK');
    assert.equal(await bound(independent, '44444444-4444-4444-8444-444444444444', async c => { await ensure(c); return keyLock(c); }), true, 'a first use still inserts');
  });
});
