'use strict';
// covers: lib/storage/lean-storage-keys.js, lib/storage/lean-storage-binding.js, lib/tenant-operations/upgrade.js

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Client } = require('pg');
const { run } = require('../lib/migrations/postgres');
const keys = require('../lib/storage/lean-storage-keys');
const { optInSuite } = require('./support/opt-in');

const uri = process.env.NS_TEST_POSTGRES_ADMIN_URI;
const tenantA = '11111111-1111-4111-8111-111111111111', tenantB = '22222222-2222-4222-8222-222222222222';
optInSuite(!!uri, 'disposable NS_TEST_POSTGRES_ADMIN_URI')('lean clinical storage keys', function () {
  this.timeout(30000);
  const namespace = 'keys_' + crypto.randomBytes(8).toString('hex');
  const f = keys.functions(namespace);
  const clients = [], roles = [];
  let admin, reader, writer, other, independent;
  async function connection (role, password) {
    const url = new URL(uri);
    url.username = role;
    url.password = password;
    const client = new Client({ connectionString: url.toString(), statement_timeout: 8000 });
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
    assert.match(new URL(uri).pathname, /test/i);
    admin = new Client({ connectionString: uri });
    await admin.connect();
    await run('up', { namespace, catalogue: keys.catalogue, direct: true, connectionString: uri });
    for (const mode of ['reader', 'writer']) {
      const role = namespace + '_' + mode, password = crypto.randomBytes(24).toString('hex');
      await admin.query('CREATE ROLE ' + role + " LOGIN PASSWORD '" + password + "'");
      roles.push(role);
      for (const statement of keys.grants({ namespace, role, mode })) await admin.query(statement);
      if (mode === 'reader') reader = await connection(role, password);
      else {
        writer = await connection(role, password);
        other = await connection(role, password);
        independent = await connection(role, password);
      }
    }
  });
  after(async function () {
    await Promise.all(clients.map(c => c.end()));
    if (!admin) return;
    try {
      await admin.query('DROP SCHEMA IF EXISTS ' + namespace + ' CASCADE');
      for (const role of roles) await admin.query('DROP ROLE ' + role);
    } finally { await admin.end(); }
  });

  it('grants access to bound data and leaves identities, sequences and schema ownership to the operator', async function () {
    for (const client of [reader, writer]) {
      await keys.admit(client, namespace, client === writer ? 'writer' : 'reader');
      for (const [table, column] of [['storage_tenant_keys', 'tenant_key'], ['storage_labels', 'label_key']]) {
        const acl = await client.query(`SELECT has_schema_privilege($1,'CREATE') AS creates,
          has_table_privilege($2,'DELETE,TRUNCATE') AS deletes,
          has_column_privilege($2,$3,'INSERT,UPDATE') AS assigns,
          has_sequence_privilege(pg_get_serial_sequence($2,$3),'USAGE,UPDATE,SELECT') AS allocates,
          has_any_column_privilege($2,'UPDATE') AS updates`, [namespace, namespace + '.' + table, column]);
        assert.deepEqual(acl.rows[0], { creates: false, deletes: false, assigns: false, allocates: false, updates: false });
      }
    }
    assert.equal(await one(reader, "has_function_privilege($1,'EXECUTE')", [f.internLabel + '(text,text)']), false);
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
      assert.equal(await one(c, '(SELECT count(*)::int FROM ' + namespace + '.storage_labels)'), 1);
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
      assert.equal(await one(c, '(SELECT count(*)::int FROM ' + namespace + '.storage_labels WHERE kind=$1 AND value=$2)', ['enteredBy', value]), 1);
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
  // EXCLUSIVE no longer queues its writes). Red control: the round-5 0001 SQL body, installed in place
  // (released prefix only), takes the lock; the full catalogue then upgrades it in place and admits.
  it('an existing tenant ensures its key without a write lock on the key table; the released 0001 body takes one (red) and upgrades in place', async function () {
    const keyLock = async (client, ns) => one(client, "EXISTS(SELECT FROM pg_locks WHERE pid=pg_backend_pid() AND locktype='relation' AND relation=to_regclass($1) AND mode='RowExclusiveLock')", [ns + '.storage_tenant_keys']);
    await bound(writer, tenantB, ensure);
    assert.equal(await bound(writer, tenantB, async c => { await ensure(c); return keyLock(c, namespace); }), false, 'NO_KEY_TABLE_WRITE_LOCK');
    assert.equal(await bound(independent, '44444444-4444-4444-8444-444444444444', async c => { await ensure(c); return keyLock(c, namespace); }), true, 'a first use still inserts');
    const released = namespace + '_r5', role = namespace + '_writer', previous = { ...keys.catalogue, migrations: keys.catalogue.migrations.filter(m => m.name === '0001_storage_keys') };
    try {
      await run('up', { namespace: released, catalogue: previous, direct: true, connectionString: uri });
      for (const statement of keys.grants({ namespace: released, role, mode: 'writer' })) await admin.query(statement);
      const fr = keys.functions(released);
      await bound(writer, tenantB, c => one(c, fr.ensureTenantKey + '()'));
      assert.equal(await bound(writer, tenantB, async c => { await one(c, fr.ensureTenantKey + '()'); return keyLock(c, released); }), true, 'RED_CONTROL: the 0001 body locks');
      await run('up', { namespace: released, catalogue: keys.catalogue, direct: true, connectionString: uri });
      assert.equal(await bound(writer, tenantB, async c => { await one(c, fr.ensureTenantKey + '()'); return keyLock(c, released); }), false, 'UPGRADED_IN_PLACE');
      await keys.admit(writer, released, 'writer');
    } finally { await admin.query('DROP SCHEMA IF EXISTS ' + released + ' CASCADE'); }
  });

  it('erases one tenant’s private dictionary only through the dedicated maintenance role', async function () {
    const role = namespace + '_erasure', password = crypto.randomBytes(24).toString('hex');
    await admin.query('CREATE ROLE ' + role + " LOGIN PASSWORD '" + password + "'");
    roles.push(role);
    const maintenance = await connection(role, password);
    for (const sql of keys.erasureGrants({ namespace, role })) await admin.query(sql);
    await keys.admitErasure(maintenance, namespace);
    await assert.rejects(keys.admitErasure(writer, namespace), /Unsafe lean storage-key/);
    await admin.query('CREATE POLICY limit_erasure ON ' + namespace + '.storage_labels AS RESTRICTIVE FOR DELETE USING (false)');
    await assert.rejects(keys.admitErasure(maintenance, namespace), /Unsafe lean storage-key/);
    await admin.query('DROP POLICY limit_erasure ON ' + namespace + '.storage_labels');
    const victim = crypto.randomUUID(), kept = crypto.randomUUID();
    for (const tenant of [victim, kept]) await bound(writer, tenant, c => intern(c, 'device', 'synthetic private'));
    const table = namespace + '.storage_labels';
    for (const client of [reader, writer]) assert.equal(await one(client, "has_table_privilege($1,'DELETE')", [table]), false);
    assert.equal(await one(maintenance, "has_column_privilege($1,'value','SELECT')", [table]), false);
    await bound(maintenance, victim, async c => {
      for (const table of ['storage_labels','storage_tenant_keys']) {
        const visible = await c.query('SELECT DISTINCT tenant_id FROM ' + namespace + '.' + table);
        assert.deepEqual(visible.rows, [{ tenant_id: victim }]);
        const result = await c.query('DELETE FROM ' + namespace + '.' + table + ' WHERE tenant_id=$1', [victim]);
        assert.equal(result.rowCount, 1);
      }
    });
    assert.equal(await bound(reader, victim, tenantKey), null);
    assert.ok(Number.isInteger(await bound(reader, kept, tenantKey)));
  });

  it('installs the map before both physical domains on an append-only deployment upgrade', async function () {
    const { upgrade, assertUpgradeCompatible } = require('../lib/tenant-operations/upgrade');
    const common = require('../lib/tenant-operations/common');
    const clock = { kind: 'clock', namespace: namespace + '_clock',
      catalogue: require('../migrations/candidates/postgres-write-clock-v1.json'), tables: ['tenant_write_clock'] };
    const map = { kind: 'storage_keys', namespace: namespace + '_map', catalogue: keys.catalogue, tables: ['storage_tenant_keys','storage_labels'] };
    const domains = ['entries','treatments'].map(domain => ({ kind: domain, namespace: namespace + '_up_' + domain,
      storageKeysNamespace: map.namespace, catalogue: keys.domainCatalogue(domain), tables: [domain + '_rows'] }));
    const catalogues = [clock, ...domains, map], applied = [];
    const migrate = (action, options) => {
      if (action === 'up') applied.push(options.namespace);
      return run(action, { direct: true, connectionString: uri, ...options });
    };
    try {
      await migrate('up', clock);
      const { record } = await upgrade(admin, { migrate, catalogues, sourceCatalogues: [clock], sourceCommit: '47b851cd8c' });
      assert.deepEqual(applied, [clock.namespace, map.namespace, ...domains.map(d => d.namespace)]);
      assertUpgradeCompatible(record, catalogues);
      assert.throws(() => common.plan(catalogues.filter(c => c !== map)), { code: 'OPERATIONS_STORAGE_KEYS_BINDING' });
      for (const step of common.plan(catalogues).filter(s => s.storageKeysNamespace || s.kind === 'storage_keys')) {
        await common.assertRelationInventory(admin, step);
        await admin.query('CREATE TABLE ' + step.namespace + '.unexpected (id integer)');
        await assert.rejects(common.assertRelationInventory(admin, step), { code: 'OPERATIONS_RELATION_UNADMITTED' });
      }
    } finally {
      for (const c of [...domains, map, clock]) await admin.query('DROP SCHEMA IF EXISTS ' + c.namespace + ' CASCADE');
    }
  });

  it('checks the installed domain against its explicit installation on up', async function () {
    const alternate = namespace + '_other', names = [alternate];
    const opts = { direct: true, connectionString: uri };
    try {
      await run('up', { ...opts, namespace: alternate, catalogue: keys.catalogue });
      for (const domain of ['entries','treatments']) {
        const clinical = namespace + '_' + domain;
        names.push(clinical);
        const install = { ...opts, namespace: clinical, catalogue: keys.domainCatalogue(domain) };
        for (const bad of [undefined, clinical, 'public', 'pg_catalog', 'one.two']) {
          await assert.rejects(run('up', { ...install, storageKeysNamespace: bad }), { code: 'MIG_STORAGE_KEYS_BINDING' });
        }
        assert.equal(await one(admin, 'to_regnamespace($1)', [clinical]), null);
        const bound = { ...install, storageKeysNamespace: namespace };
        const cli = require('../lib/cli/commands/migrate');
        const file = require.resolve('../migrations/candidates/postgres-' + domain + '-lean-v1.json');
        const args = ['up', '--backend', 'postgres', '--catalogue', file, '--connection-env', 'OPERATOR_PG',
          '--direct', '--namespace', clinical, '--storage-keys-namespace', namespace];
        assert.equal(cli.parse(args, { OPERATOR_PG: uri }).storageKeysNamespace, namespace);
        let stdout = '', stderr = '';
        const status = await cli.run(args, { env: { OPERATOR_PG: uri }, stdout: { write: x => { stdout += x; } },
          stderr: { write: x => { stderr += x; } } });
        assert.equal(status, 0, stderr);
        const installed = JSON.parse(stdout);
        assert.deepEqual(installed.done, [install.catalogue.migrations[0].name]);
        assert.equal((await run('check', bound)).current, true);
        // The installed binding is verified by migrate up, once per deployment (contracts C6(1)), not by each check.
        await assert.rejects(run('up', { ...install, storageKeysNamespace: alternate }), { code: 'MIG_STORAGE_KEYS_BINDING' });
        await admin.query('REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA ' + clinical + ' FROM PUBLIC');
        const ordinary = require('../lib/server/ordinary-deployment-grants').insertionGrants;
        const access = require('../lib/storage/postgres-clinical-readiness').metadata;
        for (const [client, suffix, mode] of [[writer,'writer','serving'],[reader,'reader','reader']]) {
          const config = { namespace: clinical, domain, role: namespace + '_' + suffix, mode,
            storageKeysNamespace: namespace, catalogue: install.catalogue };
          assert.throws(() => ordinary({ ...config, storageKeysNamespace: undefined }), { code: 'MIG_STORAGE_KEYS_BINDING' });
          await admin.query('GRANT USAGE ON SCHEMA ' + clinical + ' TO ' + config.role);
          for (const sql of ordinary(config)) await admin.query(sql);
          await access(client, config);
        }
        const who = namespace + '_writer';
        const restore = { namespace: clinical, domain, role: who, mode: 'restore', storageKeysNamespace: namespace, catalogue: install.catalogue };
        for (const sql of ordinary(restore)) await admin.query(sql);
        await access(writer, restore);
        // Restore and serving grant the same lean columns.
        await access(writer, { ...restore, mode: 'serving' });
        const maintenance = { ...restore, maintenanceErasure: true };
        await assert.rejects(access(writer, maintenance), /Unsafe lean storage-key/);
        await admin.query('GRANT DELETE ON ' + namespace + '.storage_labels TO ' + who);
        await assert.rejects(access(writer, maintenance), /Unsafe lean storage-key/);
        for (const sql of keys.erasureGrants({ namespace, role: who })) await admin.query(sql);
        await access(writer, maintenance);
        await keys.admitErasure(writer, namespace);
        await assert.rejects(access(writer, restore), /Unsafe lean storage-key/);
        await assert.rejects(access(writer, { ...maintenance, mode: 'serving' }), /role mode/);
        await admin.query('REVOKE DELETE ON ' + namespace + '.storage_labels, ' + namespace + '.storage_tenant_keys FROM ' + who);
        const backing = clinical + '.' + domain + '_rows';
        await admin.query('CREATE POLICY pause_writes ON ' + backing + ' AS RESTRICTIVE FOR INSERT WITH CHECK (false)');
        await assert.rejects(run('up', bound), { code: 'MIG_STORAGE_KEYS_BINDING' });
        await admin.query('DROP POLICY pause_writes ON ' + backing);
        assert.equal((await run('check', bound)).current, true);
        const ledger = await admin.query('SELECT checksum FROM ' + clinical + '.schema_migrations');
        assert.deepEqual(ledger.rows, [{ checksum: install.catalogue.migrations[0].checksum }]);
      }
    } finally {
      for (const name of names.reverse()) await admin.query('DROP SCHEMA IF EXISTS ' + name + ' CASCADE');
    }
  });

});
