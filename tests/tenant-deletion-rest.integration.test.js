'use strict';

// Decision tenant-deletion-irreversible (contracts C6(5)) on actual PostgreSQL
// and Vault, through the admin REST resources: request and cancel restore the
// earlier state; request, confirm, executed, then DELETE removes the registry
// entry; a write in flight at confirmation lands before the erase and one that
// arrives during it is refused; the tenant's Vault key is gone afterwards; a
// stopped step resumes on a second confirm. The admin login is an ordinary
// member of nightscout_admin. Synthetic tenants and hosts only.
// covers: lib/tenant-lifecycle/deletion.js, lib/tenant-registry/rest.js, lib/tenant-registry/vault-keys.js
const assert = require('node:assert/strict');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const scope = require('../lib/storage/tenant-scope');
const rules = require('../lib/tenant-registry/rules');
const lifecycle = require('../lib/tenant-lifecycle');
const tenantLock = require('../lib/tenant-lifecycle/tenant-lock');
const { createProvisioning } = require('../lib/tenant-registry/provision');
const { createProvisioningApi } = require('../lib/tenant-registry/rest');
const { createLab, enabled } = require('./fixtures/tenant-registry-lab');
const { optInSuite } = require('./support/opt-in');

optInSuite(enabled(), 'disposable NS_TEST_POSTGRES_ADMIN_URI and NS_VAULT_DOCKER_TEST=1 (or NS_TEST_VAULT_ADDR)')('tenant deletion on the admin REST API (actual PostgreSQL and Vault)', function () {
  this.timeout(180000);
  let lab, provisioning, server, origin, prior, failAt = null, n = 0;

  before(async function () {
    prior = scope.getTenancyMode(); scope.setTenancyMode('multi');
    lab = await createLab();
    provisioning = createProvisioning(lab.provisioningOptions({ deletionDrainTimeoutMs: 8000,
      inject: async name => { if (name === failAt) { failAt = null; throw Object.assign(new Error('SYNTHETIC_STOP'), { code: 'SYNTHETIC_STOP' }); } } }));
    server = http.createServer(createProvisioningApi({ provisioning }));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    origin = 'http://127.0.0.1:' + server.address().port;
  });
  after(async function () {
    if (server) await new Promise(resolve => server.close(resolve));
    if (provisioning) await provisioning.close().catch(() => {});
    if (lab) await lab.close();
    scope.setTenancyMode(prior);
  });

  async function call (method, path, headers = {}) {
    const response = await fetch(origin + path, { method, headers });
    return { status: response.status, location: response.headers.get('location'), body: await response.json() };
  }
  async function tenant () {
    const id = randomUUID(), host = 'd' + (++n) + '.example.test';
    assert.equal((await provisioning.provision({ id, hosts: [host, 'alt-' + host] })).outcome, 'created');
    await lab.admin.query("INSERT INTO nightscout.food (tenant_id,id_kind,doc) VALUES ($1,'string',$2::jsonb)", [id, JSON.stringify({ _id: 'food-1', name: 'synthetic' })]);
    return id;
  }
  const site = async id => (await lab.admin.query('SELECT paused, suspended, deletion_request_id FROM nightscout.tenant_activity WHERE tenant_id=$1', [id])).rows[0];
  const window = async id => (await lab.admin.query('SELECT phase, generation::int AS generation FROM nightscout.tenant_lifecycle_windows WHERE tenant_id=$1', [id])).rows[0];
  const vaultKey = id => lab.vaultRequest(lab.mount + '/keys/' + rules.vaultKey(id, 'data'));
  // Rows in the tables a deletion erases (the registry, window, activity and deletion records stay).
  async function erasable (id) {
    const rows = await lab.rowsFor(id);
    return Object.fromEntries(Object.entries(rows).filter(([table]) => lifecycle.TABLES.includes(table) || table.startsWith('storage_')));
  }
  async function executed (id, request) {
    await provisioning.deletion.settled(id);
    return (await call('GET', '/v1/tenants/' + id + '/deletions/' + request)).body;
  }
  // A tenant write as the api login takes the tenant's shared lock and requires an active window
  // (lib/tenant-lifecycle/tenant-lock.js); `hold` keeps it open until released.
  async function write (id, name, hold) {
    const client = new Client({ connectionString: lab.urls.api });
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [id]);
      const admitted = await tenantLock.tryShared((text, values) => client.query(text, values), rules.lockKey(id)) &&
        (await client.query("SELECT 1 FROM nightscout.tenant_lifecycle_windows WHERE tenant_id=$1 AND phase='active'", [id])).rows.length === 1;
      if (!admitted) { await client.query('ROLLBACK'); return 'refused'; }
      await client.query("INSERT INTO nightscout.food (tenant_id,id_kind,doc) VALUES ($1,'string',$2::jsonb)", [id, JSON.stringify({ _id: name, name: 'synthetic' })]);
      if (hold) { hold.entered(); await hold.release; }
      await client.query('COMMIT');
      return 'committed';
    } finally { await client.end(); }
  }

  it('DEL_CANCEL: a request pauses the site and erases nothing; cancel restores the earlier state; a cancelled request cannot be confirmed', async function () {
    const id = await tenant(), key = randomUUID(), base = '/v1/tenants/' + id + '/deletions';
    const before = await erasable(id);
    assert.equal((await call('POST', base)).body.code, 'TENANT_DELETION_INVALID');
    assert.equal((await call('POST', '/v1/tenants/' + randomUUID() + '/deletions', { 'idempotency-key': key })).status, 404);
    const requested = await call('POST', base, { 'idempotency-key': key });
    assert.equal(requested.status, 201); assert.equal(requested.location, base + '/' + key);
    assert.deepEqual({ ...requested.body, requestedAt: 0 }, { id, request: key, phase: 'requested', erased: false, requestedAt: 0 });
    assert.deepEqual(await site(id), { paused: true, suspended: false, deletion_request_id: key });
    assert.equal((await call('POST', base, { 'idempotency-key': key })).status, 200);
    const second = await call('POST', base, { 'idempotency-key': randomUUID() });
    assert.deepEqual([second.status, second.body.code], [409, 'TENANT_DELETION_PENDING']);
    assert.equal((await call('GET', base + '/' + key)).body.phase, 'requested');
    assert.equal((await call('GET', base + '/' + randomUUID())).body.code, 'TENANT_DELETION_NOT_FOUND');
    assert.equal((await call('DELETE', '/v1/tenants/' + id)).body.code, 'TENANT_REMOVAL_REQUIRES_DELETION');

    const cancelled = await call('POST', base + '/' + key + '/cancel');
    assert.deepEqual([cancelled.status, cancelled.body.phase], [200, 'cancelled']);
    assert.deepEqual(await site(id), { paused: false, suspended: false, deletion_request_id: null });
    assert.equal((await call('POST', base + '/' + key + '/cancel')).status, 200);
    const refused = await call('POST', base + '/' + key + '/confirm');
    assert.deepEqual([refused.status, refused.body.code], [409, 'TENANT_DELETION_CANCELLED']);
    assert.deepEqual(await erasable(id), before);
    assert.ok(await vaultKey(id));
    assert.equal((await call('DELETE', '/v1/tenants/' + id)).body.code, 'TENANT_REMOVAL_REQUIRES_DELETION');
    // A cancelled request does not block a later one.
    assert.equal((await call('POST', base, { 'idempotency-key': randomUUID() })).status, 201);
  });

  it('DEL_CONFIRM: request, confirm, executed, DELETE; every tenant row and the Vault key are gone, a neighbour is untouched', async function () {
    const id = await tenant(), neighbour = await tenant(), key = randomUUID(), base = '/v1/tenants/' + id + '/deletions';
    const kept = await erasable(neighbour);
    assert.ok(Object.keys(await erasable(id)).length > 10);
    assert.equal((await call('POST', base, { 'idempotency-key': key })).status, 201);
    const confirmed = await call('POST', base + '/' + key + '/confirm');
    assert.deepEqual([confirmed.status, confirmed.location, confirmed.body.phase], [202, base + '/' + key, 'executing']);
    const late = await call('POST', base + '/' + key + '/cancel');
    assert.deepEqual([late.status, late.body.code], [409, 'TENANT_DELETION_CONFIRMED']);
    const done = await executed(id, key);
    assert.deepEqual([done.phase, done.erased, done.failure], ['executed', true, undefined]);
    assert.ok(done.executedAt >= done.confirmedAt && done.confirmedAt >= done.requestedAt);
    assert.deepEqual(await erasable(id), {});
    assert.deepEqual(await erasable(neighbour), kept);
    assert.deepEqual(await site(id), { paused: true, suspended: true, deletion_request_id: key });
    assert.deepEqual(await window(id), { phase: 'active', generation: 2 });
    // The key is destroyed: Vault no longer has it, for the root token or the admin's.
    assert.equal(await vaultKey(id), null);
    assert.equal(await require('../lib/tenant-registry/vault-keys').createVaultKeys(lab.vault).status(rules.vaultKey(id, 'data'), 'aes256-gcm96'), 'absent');
    assert.ok(await vaultKey(neighbour));
    assert.equal((await call('POST', base + '/' + key + '/confirm')).status, 200);
    const again = await call('POST', base, { 'idempotency-key': randomUUID() });
    assert.deepEqual([again.status, again.body.code], [409, 'TENANT_DELETION_EXECUTED']);
    const removed = await call('DELETE', '/v1/tenants/' + id);
    assert.deepEqual([removed.status, removed.body], [200, { id, outcome: 'removed', state: 'removed' }]);
    assert.equal((await call('GET', base + '/' + key)).body.phase, 'executed');
  });

  it('DEL_DRAIN: a write in flight at confirmation lands before the erase, a write during it is refused, and nothing is left afterwards', async function () {
    const id = await tenant(), key = randomUUID(), base = '/v1/tenants/' + id + '/deletions';
    assert.equal((await call('POST', base, { 'idempotency-key': key })).status, 201);
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const inFlight = write(id, 'in-flight', { entered: entered.resolve, release: release.promise });
    await entered.promise;
    try {
      assert.equal((await call('POST', base + '/' + key + '/confirm')).status, 202);
      // The step suspends the window and then waits for the open write.
      for (const until = Date.now() + 5000; (await window(id)).phase !== 'suspended';) { assert.ok(Date.now() < until, 'window suspended'); await new Promise(resolve => setTimeout(resolve, 25)); }
      await new Promise(resolve => setTimeout(resolve, 300));
      const waiting = (await call('GET', base + '/' + key)).body;
      assert.deepEqual([waiting.phase, waiting.erased], ['executing', false]);
      assert.equal(await write(id, 'during'), 'refused');
    } finally { release.resolve(); }
    assert.equal(await inFlight, 'committed');
    const done = await executed(id, key);
    assert.deepEqual([done.phase, done.erased, done.failure], ['executed', true, undefined]);
    assert.deepEqual(await erasable(id), {});
  });

  it('DEL_RESUME: a step that stops inside its window reports the code and a second confirm reopens the window and completes', async function () {
    const id = await tenant(), key = randomUUID(), base = '/v1/tenants/' + id + '/deletions';
    assert.equal((await call('POST', base, { 'idempotency-key': key })).status, 201);
    failAt = 'deletion-erase';
    assert.equal((await call('POST', base + '/' + key + '/confirm')).status, 202);
    const stopped = await executed(id, key);
    assert.deepEqual([stopped.phase, stopped.erased, stopped.failure], ['executing', false, 'SYNTHETIC_STOP']);
    assert.equal((await window(id)).phase, 'suspended');
    assert.ok(Object.keys(await erasable(id)).length > 10, 'the stopped erase rolled back');
    assert.equal((await call('DELETE', '/v1/tenants/' + id)).body.code, 'TENANT_REMOVAL_REQUIRES_DELETION');
    // Stopped after the erase, before the key: the second confirm skips the erase.
    failAt = 'deletion-keys';
    assert.equal((await call('POST', base + '/' + key + '/confirm')).status, 202);
    const erased = await executed(id, key);
    assert.deepEqual([erased.phase, erased.erased, erased.failure], ['executing', true, 'SYNTHETIC_STOP']);
    assert.ok(await vaultKey(id));
    assert.equal((await call('POST', base + '/' + key + '/confirm')).status, 202);
    assert.equal((await executed(id, key)).phase, 'executed');
    assert.deepEqual(await erasable(id), {});
    assert.equal(await vaultKey(id), null);
    assert.equal((await call('DELETE', '/v1/tenants/' + id)).status, 200);
  });

  it('DEL_ROLE: the deletion runs as the operator role; the admin login holds no erase privilege of its own, and revoking the operator role for a tenant refuses its deletion until restored', async function () {
    const id = await tenant(), key = randomUUID(), base = '/v1/tenants/' + id + '/deletions';
    const held = (await lab.admin.query(`SELECT has_table_privilege($1, 'nightscout.food', 'DELETE') AS clinical, has_table_privilege($1, 'nightscout.tenant_owner_actors', 'DELETE') AS owners,
      has_column_privilege($1, 'nightscout.tenant_lifecycle_windows', 'phase', 'UPDATE') AS fence, pg_has_role($1, 'nightscout_operator', 'SET') AS may_set`, [lab.roles.provisioner])).rows[0];
    assert.deepEqual(held, { clinical: false, owners: false, fence: false, may_set: true });
    const put = active => fetch(origin + '/v1/tenants/' + id + '/restore-authority/nightscout_operator', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ active }) });
    assert.equal((await put(false)).status, 200);
    const before = await erasable(id);
    assert.equal((await call('POST', base, { 'idempotency-key': key })).status, 201);
    assert.equal((await call('POST', base + '/' + key + '/confirm')).status, 202);
    const stopped = await executed(id, key);
    assert.deepEqual([stopped.phase, stopped.erased], ['executing', false]); assert.match(stopped.failure, /_AUTHORITY_REFUSED$/);
    assert.deepEqual(await erasable(id), before);
    assert.ok(await vaultKey(id));
    assert.equal((await put(true)).status, 200);
    assert.equal((await call('POST', base + '/' + key + '/confirm')).status, 202);
    assert.equal((await executed(id, key)).phase, 'executed');
    assert.equal(await vaultKey(id), null);
  });
});
