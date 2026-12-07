'use strict';
// covers: lib/tenant-lifecycle/index.js, lib/tenant-lifecycle/artifact.js, lib/tenant-lifecycle/ceremony.js, lib/tenant-lifecycle/filesystem-artifact.js, lib/tenant-lifecycle/key-retention.js
// Tenant export and two-phase deletion ceremony, and the 30-day key retention
// window, against the one schema of the shared PostgreSQL baseline (the suite
// database, a NOSUPERUSER operator login). Vault is not involved: the provider
// key custodian is a recording double (the Vault-backed suite is
// tests/tenant-key-retention.integration.test.js). Synthetic tenants only.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const baseline = require('./support/postgres-baseline');
const { optInSuite } = require('./support/opt-in');
const tenantScope = require('../lib/storage/tenant-scope');
const lowerPort = require('../lib/storage/postgres-connection');
const lifecycleModule = require('../lib/tenant-lifecycle');
const artifacts = require('../lib/tenant-lifecycle/artifact');
const retention = require('../lib/tenant-lifecycle/key-retention');

const COMMIT = '83582e876dd193f4448f44c28e379fb5464a26c7';
const CIPHER = 'vault:v1:c3ludGhldGljLWNpcGhlcnRleHQ=';
const DAY = 24 * 60 * 60 * 1000;
const T0 = 1700000000000;
const HELD = ['food', 'secret_records', 'secret_audit'];

optInSuite(process.env.NS_TENANT_LIFECYCLE_PG_TEST === '1' && !!process.env.NS_TEST_POSTGRES_ADMIN_URI,
  'NS_TENANT_LIFECYCLE_PG_TEST=1 with disposable NS_TEST_POSTGRES_ADMIN_URI')('tenant lifecycle: typed export, two-phase deletion and key retention', function () {
  this.timeout(120000);
  let lab, port, previousMode, lock = 7300;
  const trusted = {
    authorize: async ({ tenant }) => ({ tenant, allowed: true, current: true, plane: 'operator', principal: 'synthetic_operator', consumer: 'synthetic_control' }),
    verifyDurableArtifact: async ({ tenant, artifact }) => ({ tenant, verified: true, digest: artifact.digest }),
    executionWindow: async ({ tenant }) => ({ tenant, current: true, quiesced: true }),
    // Trusted provisioning's per-tenant key names (synthetic; no key material).
    keyInventory: async ({ tenant }) => keyNames(tenant)
  };
  const keyNames = tenant => [{ mount: 'transit', name: 'tenant-' + tenant.slice(0, 8) + '-data' }, { mount: 'transit', name: 'tenant-' + tenant.slice(0, 8) + '-signing' }];
  const lifecycle = lifecycleModule.createLifecycle(trusted);
  const subject = (keyCustodian, extra = {}) => lifecycleModule.createLifecycle({ ...trusted, keyCustodian, removeArtifact: async () => 'removed', ...extra });
  function custodian () {
    const calls = [];
    return { calls, fail: false, async destroy ({ tenant, keys }) {
      calls.push({ tenant, keys: keys.map(key => key.mount + '/' + key.name) });
      if (this.fail) throw Object.assign(new Error('Secrets provider key destruction failed'), { code: 'SECRETS_PROVIDER_UNAVAILABLE' });
      return { destroyed: true, absent: keys.length };
    } };
  }

  before(async function () {
    previousMode = tenantScope.getTenancyMode();
    tenantScope.setTenancyMode('multi');
    lab = await baseline.open();
    // DECISION PENDING (B2 area 3, mismatch 2): 0008_grants.sql gives no role the privileges the deletion ceremony
    // needs (tenant_lifecycle_requests/ceremony/key_retention, DELETE on tenant tables). This suite database stands
    // in with a blanket table grant to the operator group so the ceremony logic can be measured; row security still binds.
    await lab.admin.query('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA nightscout TO nightscout_operator');
    port = await lowerPort({ connectionString: await lab.login('operator'), max: 3, connectionTimeoutMillis: 3000 });
  });
  after(async function () {
    try { if (port) await port.end(); if (lab) await lab.close(); } finally { tenantScope.setTenancyMode(previousMode); }
  });

  // A tenant with a lifecycle window, an activity row and a few rows in three tables, beside a neighbour.
  async function fresh () {
    const tenant = crypto.randomUUID(), neighbour = crypto.randomUUID();
    for (const id of [tenant, neighbour]) {
      await lab.admin.query("INSERT INTO nightscout.tenant_lifecycle_windows (tenant_id,lock_key,phase,generation) VALUES ($1,$2,'active',1)", [id, String(++lock)]);
      await require('../lib/tenant-activity/provisioning').provisionInTransaction((text, values) => lab.admin.query(text, values),
        { tenant: id, principal: 'synthetic_operator', consumer: 'synthetic_control' });
    }
    const food = (id, name) => lab.admin.query("INSERT INTO nightscout.food (tenant_id,id_kind,doc) VALUES ($1,'string',$2::jsonb)", [id, JSON.stringify({ _id: name, name: 'synthetic' })]);
    await food(tenant, 'food-a1'); await food(tenant, 'food-a2'); await food(neighbour, 'food-b1');
    for (const [id, secret] of [[tenant, 'vendor-a'], [neighbour, 'vendor-b']]) {
      await lab.admin.query('INSERT INTO nightscout.secret_records (tenant_id,id,format,ciphertext) VALUES ($1,$2,1,$3)', [id, secret, CIPHER]);
      await lab.admin.query("INSERT INTO nightscout.secret_audit (event_id,tenant_id,principal,consumer,operation,secret_id,phase,event_time) VALUES ($1,$2,'issuer','runtime','encrypt',$3,'authorized',5)",
        [crypto.randomUUID(), id, secret]);
    }
    return { tenant, neighbour, keys: keyNames(tenant) };
  }
  const held = async tenant => { let n = 0; for (const table of HELD) n += (await lab.admin.query('SELECT count(*)::int AS n FROM nightscout.' + table + ' WHERE tenant_id=$1', [tenant])).rows[0].n; return n; };
  const ceremony = async tenant => (await lab.admin.query('SELECT * FROM nightscout.tenant_lifecycle_ceremony WHERE tenant_id=$1', [tenant])).rows;
  const requests = async tenant => (await lab.admin.query('SELECT * FROM nightscout.tenant_lifecycle_requests WHERE tenant_id=$1', [tenant])).rows;
  const retained = async tenant => (await lab.admin.query('SELECT * FROM nightscout.tenant_lifecycle_key_retention WHERE tenant_id=$1', [tenant])).rows;
  const exported = (life, tenant, extra = {}) => life.exportTenant(port, { tenant, sourceCommit: COMMIT, now: () => 1700000000000, ...extra });
  async function deleted (life, f, at = T0) {
    const artifact = await exported(life, f.tenant, { now: () => at - 10 });
    const request = await life.requestDeletion(port, { tenant: f.tenant, artifact, now: () => at - 3 });
    await life.confirmDeletion(port, { tenant: f.tenant, artifact, requestId: request.requestId, now: () => at - 2 });
    const result = await life.executeDeletion(port, { tenant: f.tenant, artifact, requestId: request.requestId, now: () => at });
    return { artifact, requestId: request.requestId, result };
  }
  const destroyArgs = (tenant, requestId, now, extra = {}) => ({ tenant, requestId, now: () => now, intent: retention.destroyIntent(tenant, requestId), ...extra });

  it('exports every listed table under the tenant binding in one snapshot, with key references and a stable digest', async function () {
    const f = await fresh();
    const artifact = await exported(lifecycle, f.tenant);
    assert.equal(artifact.manifest.tenant, f.tenant);
    assert.equal(artifact.manifest.sourceCommit, COMMIT);
    assert.deepEqual(artifact.manifest.tables.map(entry => entry.table), [...lifecycleModule.TABLES]);
    const count = table => artifact.manifest.tables.find(entry => entry.table === table).count;
    assert.deepEqual([count('food'), count('secret_records'), count('secret_audit')], [2, 1, 1]);
    const secrets = artifact.manifest.tables.find(entry => entry.table === 'secret_records');
    assert.deepEqual(secrets.keyReferences, [{ id: 'vendor-a', keyReference: { scheme: 'vault-transit', keyVersion: 1 } }]);
    assert.equal(JSON.stringify(artifact).includes('"plaintext"'), false);
    assert.ok(!JSON.stringify(artifact).includes(f.neighbour), 'no neighbour row');
    assert.equal(artifact.digest.length, 64);
    const permuted = JSON.parse(JSON.stringify(artifact));
    permuted.manifest = Object.fromEntries(Object.entries(permuted.manifest).reverse());
    assert.equal(artifacts.manifestDigest(permuted.manifest), artifact.digest);
    assert.ok(artifacts.validateArtifact(artifact));
  });

  it('deletes with verified ceremony, preserves the neighbour and refuses a second execution', async function () {
    const f = await fresh();
    const artifact = await exported(lifecycle, f.tenant);
    const before = { a: await held(f.tenant), b: await held(f.neighbour) };
    assert.ok(before.a > 0 && before.b > 0);
    const request = await lifecycle.requestDeletion(port, { tenant: f.tenant, artifact, now: () => 5 });
    const [row] = await requests(f.tenant);
    assert.deepEqual([row.request_id, row.artifact_digest, row.phase, Number(row.requested_at), row.executed_at], [request.requestId, artifact.digest, 'requested', 5, null]);
    assert.equal(await held(f.tenant), before.a, 'the request phase deletes nothing');

    await assert.rejects(lifecycle.executeDeletion(port, { tenant: f.tenant, artifact, requestId: '99999999-9999-4999-8999-999999999999' }), { code: 'LIFECYCLE_REQUEST_MISSING' });
    const other = await exported(lifecycle, f.tenant, { now: () => 1700000000001 });
    await assert.rejects(lifecycle.executeDeletion(port, { tenant: f.tenant, artifact: other, requestId: request.requestId }), { code: 'LIFECYCLE_REQUEST_DIGEST_MISMATCH' });
    assert.equal(await held(f.tenant), before.a);

    await lifecycle.confirmDeletion(port, { tenant: f.tenant, artifact, requestId: request.requestId, now: () => 6 });
    const order = [];
    await assert.rejects(lifecycle.executeDeletion(port, { tenant: f.tenant, artifact, requestId: request.requestId, now: () => 7, onRow: event => {
      order.push(event.key);
      if (event.total >= 2) throw new Error('synthetic-delete-interruption');
    } }), /synthetic-delete-interruption/);
    assert.equal(await held(f.tenant), before.a, 'interrupted deletion removed nothing durable');
    const [started] = await ceremony(f.tenant);
    assert.equal(started.phase, 'executing', 'destructive rollback cannot reopen cancellation');
    assert.equal(Number(started.started_at), 7);
    await assert.rejects(lifecycle.cancelDeletion(port, { tenant: f.tenant, requestId: request.requestId }), { code: 'LIFECYCLE_EXECUTION_STARTED' });
    assert.equal(order[0], lifecycleModule.TABLES.at(-1), 'deletion walks the table list in reverse');

    const done = await lifecycle.executeDeletion(port, { tenant: f.tenant, artifact, requestId: request.requestId, now: () => 9 });
    assert.equal(done.total, before.a);
    assert.equal(await held(f.tenant), 0);
    assert.equal(await held(f.neighbour), before.b);
    assert.equal((await requests(f.tenant))[0].phase, 'executed');
    await assert.rejects(lifecycle.executeDeletion(port, { tenant: f.tenant, artifact, requestId: request.requestId }), { code: 'LIFECYCLE_REQUEST_ALREADY_EXECUTED' });
  });

  it('requires operator confirmation, current authority and durable/quiescent capabilities before deletion', async function () {
    const f = await fresh();
    const artifact = await exported(lifecycle, f.tenant);
    const request = await lifecycle.requestDeletion(port, { tenant: f.tenant, artifact, now: () => 1 });
    const input = { tenant: f.tenant, artifact, requestId: request.requestId, now: () => 2 };
    const before = await held(f.tenant);
    await assert.rejects(lifecycle.executeDeletion(port, input), { code: 'LIFECYCLE_CONFIRMATION_REQUIRED' });
    const owner = lifecycleModule.createLifecycle({ ...trusted,
      authorize: async ({ tenant }) => ({ tenant, allowed: true, current: true, plane: 'owner', principal: 'synthetic_owner', consumer: 'owner_client' }) });
    await assert.rejects(owner.confirmDeletion(port, input), { code: 'LIFECYCLE_OPERATOR_REQUIRED' });
    await lifecycle.confirmDeletion(port, input);
    await assert.rejects(owner.executeDeletion(port, input), { code: 'LIFECYCLE_OPERATOR_REQUIRED' });
    const revoked = lifecycleModule.createLifecycle({ ...trusted,
      authorize: async ({ tenant }) => ({ tenant, allowed: true, current: false, plane: 'operator', principal: 'revoked_operator', consumer: 'control' }) });
    await assert.rejects(revoked.executeDeletion(port, input), { code: 'LIFECYCLE_AUTHORITY_REFUSED' });
    await assert.rejects(lifecycleModule.createLifecycle({ ...trusted, verifyDurableArtifact: null }).executeDeletion(port, input), { code: 'LIFECYCLE_DURABLE_ARTIFACT_REQUIRED' });
    await assert.rejects(lifecycleModule.createLifecycle({ ...trusted, executionWindow: null }).executeDeletion(port, input), { code: 'LIFECYCLE_EXECUTION_WINDOW_REQUIRED' });
    assert.equal(await held(f.tenant), before);
  });

  it('cancellation is final and cancel-versus-start has exactly one winner, whichever the database serializes first', async function () {
    for (let round = 0; round < 6; round++) {
      const cancelFirst = round % 2 === 0;
      const f = await fresh();
      const artifact = await exported(lifecycle, f.tenant);
      const request = await lifecycle.requestDeletion(port, { tenant: f.tenant, artifact, now: () => 1 });
      const args = { tenant: f.tenant, artifact, requestId: request.requestId, now: () => 3 };
      await lifecycle.confirmDeletion(port, { ...args, now: () => 2 });
      const before = await held(f.tenant);
      const cancel = () => lifecycle.cancelDeletion(port, args), claim = () => lifecycle.claimDeletion(port, args);
      const results = await Promise.allSettled(cancelFirst ? [cancel(), claim()] : [claim(), cancel()]);
      assert.equal(results.filter(result => result.status === 'fulfilled').length, 1, 'cancel and execution claim cannot both win');
      assert.equal(results.filter(result => result.status === 'rejected').length, 1);
      const cancelled = results[cancelFirst ? 0 : 1].status === 'fulfilled';
      assert.equal((await ceremony(f.tenant))[0].phase, cancelled ? 'cancelled' : 'executing');
      assert.equal(await held(f.tenant), before, 'claim and cancellation never delete rows');
      if (cancelled) await assert.rejects(lifecycle.executeDeletion(port, args), { code: 'LIFECYCLE_REQUEST_CANCELLED' });
      else await assert.rejects(lifecycle.cancelDeletion(port, args), { code: 'LIFECYCLE_EXECUTION_STARTED' });
    }
  });

  it('rechecks execution authority after a durable start and keeps the same claim on denied retry', async function () {
    const f = await fresh();
    const artifact = await exported(lifecycle, f.tenant);
    const request = await lifecycle.requestDeletion(port, { tenant: f.tenant, artifact, now: () => 1 });
    const args = { tenant: f.tenant, artifact, requestId: request.requestId, now: () => 3 };
    await lifecycle.confirmDeletion(port, { ...args, now: () => 2 });
    const claim = await lifecycle.claimDeletion(port, args);
    const before = await held(f.tenant);
    const changed = lifecycleModule.createLifecycle({ ...trusted, authorize: async ({ tenant, action }) => ({
      tenant, allowed: action !== 'execute', current: true, plane: 'operator', principal: 'operator', consumer: 'control' }) });
    await assert.rejects(changed.executeDeletion(port, { ...args, claimId: claim.claimId }), { code: 'LIFECYCLE_AUTHORITY_REFUSED' });
    assert.equal(await held(f.tenant), before);
    const [state] = await ceremony(f.tenant);
    assert.equal(state.phase, 'executing'); assert.equal(state.claim_id, claim.claimId);
    const result = await lifecycle.executeDeletion(port, { ...args, claimId: claim.claimId, now: () => 4 });
    assert.equal(result.claimId, claim.claimId); assert.equal(await held(f.tenant), 0);
  });

  it('a pending request without a ceremony row requires explicit confirmation and a failed claim leaves no ceremony row', async function () {
    const f = await fresh();
    const artifact = await exported(lifecycle, f.tenant);
    const requestId = crypto.randomUUID();
    await lab.admin.query('INSERT INTO nightscout.tenant_lifecycle_requests (request_id, tenant_id, artifact_digest, phase, requested_at) VALUES ($1,$2,$3,$4,$5)', [requestId, f.tenant, artifact.digest, 'requested', 1]);
    const args = { tenant: f.tenant, artifact, requestId, now: () => 2 };
    await assert.rejects(lifecycle.executeDeletion(port, args), { code: 'LIFECYCLE_CONFIRMATION_REQUIRED' });
    assert.equal((await ceremony(f.tenant)).length, 0, 'failed claim rolls back lazy initialization');
    await lifecycle.confirmDeletion(port, args);
    assert.equal((await ceremony(f.tenant))[0].phase, 'confirmed');
  });

  it('refuses late source changes after the durable claim without reopening cancellation', async function () {
    const f = await fresh();
    const artifact = await exported(lifecycle, f.tenant);
    const request = await lifecycle.requestDeletion(port, { tenant: f.tenant, artifact, now: () => 1 });
    const args = { tenant: f.tenant, artifact, requestId: request.requestId, now: () => 3 };
    await lifecycle.confirmDeletion(port, { ...args, now: () => 2 });
    const claim = await lifecycle.claimDeletion(port, args);
    await lab.admin.query("INSERT INTO nightscout.food (tenant_id,id_kind,doc) VALUES ($1,'string',$2::jsonb)", [f.tenant, JSON.stringify({ _id: 'after-claim', name: 'synthetic' })]);
    const before = await held(f.tenant);
    await assert.rejects(lifecycle.executeDeletion(port, { ...args, claimId: claim.claimId, now: () => 4 }), { code: 'LIFECYCLE_ARTIFACT_STALE', detail: 'food' });
    assert.equal(await held(f.tenant), before);
    assert.equal((await ceremony(f.tenant))[0].phase, 'executing');
    await assert.rejects(lifecycle.cancelDeletion(port, args), { code: 'LIFECYCLE_EXECUTION_STARTED' });
  });

  it('permits confirmation and execution at the request instant with no mandatory waiting timer', async function () {
    const f = await fresh();
    const artifact = await exported(lifecycle, f.tenant, { now: () => 1000 });
    const request = await lifecycle.requestDeletion(port, { tenant: f.tenant, artifact, now: () => 1000 });
    const args = { tenant: f.tenant, artifact, requestId: request.requestId, now: () => 1000 };
    await lifecycle.confirmDeletion(port, args);
    await lifecycle.executeDeletion(port, args);
    const [state] = await ceremony(f.tenant);
    assert.deepEqual([Number(state.confirmed_at), Number(state.started_at), Number((await requests(f.tenant))[0].executed_at)], [1000, 1000, 1000]);
  });

  it('refuses to execute against rows that changed after the export, and an artifact that lost a key reference', async function () {
    const f = await fresh();
    const artifact = await exported(lifecycle, f.tenant);
    const request = await lifecycle.requestDeletion(port, { tenant: f.tenant, artifact });
    await lifecycle.confirmDeletion(port, { tenant: f.tenant, artifact, requestId: request.requestId });
    const count = await held(f.tenant);
    await lab.admin.query("INSERT INTO nightscout.food (tenant_id,id_kind,doc) VALUES ($1,'string',$2::jsonb)", [f.tenant, JSON.stringify({ _id: 'late-row', name: 'synthetic' })]);
    await assert.rejects(lifecycle.executeDeletion(port, { tenant: f.tenant, artifact, requestId: request.requestId }), { code: 'LIFECYCLE_ARTIFACT_STALE', detail: 'food' });
    assert.equal(await held(f.tenant), count + 1);

    const dropped = JSON.parse(JSON.stringify(artifact));
    dropped.manifest.tables.find(entry => entry.table === 'secret_records').keyReferences = [];
    assert.throws(() => artifacts.validateArtifact(dropped), { code: 'LIFECYCLE_ARTIFACT_DIGEST' });
    dropped.digest = artifacts.manifestDigest(dropped.manifest);
    assert.throws(() => artifacts.validateArtifact(dropped), { code: 'LIFECYCLE_CIPHERTEXT_WITHOUT_KEY_REFERENCE' });
  });

  /* eslint-disable security/detect-non-literal-fs-filename -- Paths below are temporary directories this suite created. */
  it('tenant artifact persistence refuses missing file fsync and publishes verified files', async function () {
    const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'tenant-artifact-sync-'));
    try {
      const artifact = await exported(lifecycle, (await fresh()).tenant);
      const events = [];
      const io = fail => ({ ...fs.promises,
        open: async (...args) => {
          const handle = await fs.promises.open(...args);
          return { writeFile: (...values) => handle.writeFile(...values), readFile: (...values) => handle.readFile(...values), stat: () => handle.stat(),
            sync: async () => { events.push(['sync', args[0]]); if (fail && args[0].endsWith('manifest.json')) throw new Error('synthetic tenant artifact fsync failure'); await handle.sync(); }, close: () => handle.close() };
        },
        rename: async (...args) => { events.push(['rename']); return fs.promises.rename(...args); }
      });
      await assert.rejects(lifecycleModule.saveTenantArtifact(artifact, { directory, io: io(true) }), { code: 'LIFECYCLE_ARTIFACT_DURABILITY_FAILED' });
      assert.deepEqual(await fs.promises.readdir(directory), []);
      events.length = 0;
      assert.deepEqual(await lifecycleModule.saveTenantArtifact(artifact, { directory, io: io(false) }), artifact);
      const renamed = events.findIndex(event => event[0] === 'rename');
      assert.ok(events.slice(0, renamed).some(event => event[0] === 'sync' && event[1].endsWith('manifest.json')));
      assert.ok(events.slice(renamed + 1).some(event => event[0] === 'sync' && event[1] === directory));
    } finally { await fs.promises.rm(directory, { recursive: true, force: true }); }
  });

  it('filesystem evidence is reloaded before confirmation and a corrupt retained artifact blocks destructive admission', async function () {
    const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'tenant-ceremony-artifact-'));
    try {
      const f = await fresh();
      const artifact = await exported(lifecycle, f.tenant);
      await lifecycleModule.saveTenantArtifact(artifact, { directory });
      const durable = lifecycleModule.createLifecycle({ ...trusted, verifyDurableArtifact: lifecycleModule.createFilesystemArtifactVerifier({ directory }) });
      const request = await durable.requestDeletion(port, { tenant: f.tenant, artifact, now: () => 1 });
      const args = { tenant: f.tenant, artifact, requestId: request.requestId, now: () => 2 };
      await durable.confirmDeletion(port, args);
      const file = path.join(directory, 'tenant-artifact-' + artifact.digest, 'food.csv');
      const text = await fs.promises.readFile(file, 'utf8');
      assert.ok(text.includes('synthetic'));
      await fs.promises.writeFile(file, text.replace('synthetic', 'tampered-x'));
      const before = await held(f.tenant);
      await assert.rejects(durable.executeDeletion(port, { ...args, now: () => 3 }), { code: 'LIFECYCLE_ARTIFACT_TABLE_DIGEST' });
      assert.equal(await held(f.tenant), before);
      assert.equal((await ceremony(f.tenant))[0].phase, 'confirmed');
    } finally { await fs.promises.rm(directory, { recursive: true, force: true }); }
  });
  /* eslint-enable security/detect-non-literal-fs-filename */

  it('records a 30-day retention window with every key name at execution, in the destructive transaction', async function () {
    const f = await fresh();
    const { artifact, requestId, result } = await deleted(subject(custodian()), f);
    assert.deepEqual(result.retention, { retainedAt: T0, retainUntil: T0 + 30 * DAY, keys: 2 });
    const [row] = await retained(f.tenant);
    assert.equal(row.request_id, requestId); assert.equal(row.artifact_digest, artifact.digest);
    assert.equal(row.phase, 'retained'); assert.equal(Number(row.retain_until), T0 + 30 * DAY); assert.equal(row.key_references, 1);
    assert.deepEqual(row.key_names, f.keys);
    assert.ok(!JSON.stringify(row).includes(CIPHER), 'the retention record holds names and counts, never ciphertext');
    assert.equal(await held(f.tenant), 0);
    assert.equal(await held(f.neighbour), 4 - 1);
  });

  it('gate: an artifact missing a key name or naming an unknown key refuses deletion before any secret or audit row is removed', async function () {
    const life = subject(custodian());
    for (const [names, code] of [
      [f => [f.keys[0]], 'LIFECYCLE_KEY_REFERENCE_MISSING'],
      [() => null, 'LIFECYCLE_KEY_NAMES_MISSING'],
      [f => [...f.keys, { mount: 'transit', name: 'tenant-22222222-data' }], 'LIFECYCLE_KEY_REFERENCE_UNKNOWN']
    ]) {
      const f = await fresh();
      const before = await held(f.tenant);
      const artifact = await exported(lifecycleModule.createLifecycle({ ...trusted, keyInventory: null }), f.tenant, { keyNames: names(f), now: () => T0 - 10 });
      const request = await life.requestDeletion(port, { tenant: f.tenant, artifact, now: () => T0 - 3 });
      await life.confirmDeletion(port, { tenant: f.tenant, artifact, requestId: request.requestId, now: () => T0 - 2 });
      await assert.rejects(life.executeDeletion(port, { tenant: f.tenant, artifact, requestId: request.requestId, now: () => T0 }), error => {
        assert.equal(error.code, code); return true;
      });
      assert.equal(await held(f.tenant), before, code + ': nothing deleted');
      assert.equal((await retained(f.tenant)).length, 0);
    }
  });

  it('destroy requires explicit intent, the operator plane and an ended window, and audits both steps', async function () {
    const f = await fresh();
    const keys = custodian();
    const life = subject(keys);
    const { artifact, requestId } = await deleted(life, f);
    const args = (now, extra) => destroyArgs(f.tenant, requestId, now, extra);
    await assert.rejects(life.destroyRetainedKeys(port, args(T0 + 31 * DAY, { intent: undefined })), { code: 'LIFECYCLE_DESTROY_INTENT_REQUIRED' });
    await assert.rejects(life.destroyRetainedKeys(port, args(T0 + 31 * DAY, { intent: retention.destroyIntent(f.neighbour, requestId) })), { code: 'LIFECYCLE_DESTROY_INTENT_REQUIRED' });
    const owner = subject(keys, { authorize: async ({ tenant }) => ({ tenant, allowed: true, current: true, plane: 'owner', principal: 'synthetic_owner', consumer: 'synthetic_owner_ui' }) });
    await assert.rejects(owner.destroyRetainedKeys(port, args(T0 + 31 * DAY)), { code: 'LIFECYCLE_OPERATOR_REQUIRED' });
    await assert.rejects(life.destroyRetainedKeys(port, args(T0 + 30 * DAY - 1)), { code: 'LIFECYCLE_RETENTION_WINDOW_OPEN' });
    await assert.rejects(subject(null).destroyRetainedKeys(port, args(T0 + 31 * DAY)), { code: 'LIFECYCLE_KEY_CUSTODIAN_REQUIRED' });
    await assert.rejects(subject(keys, { removeArtifact: null }).destroyRetainedKeys(port, args(T0 + 31 * DAY)), { code: 'LIFECYCLE_ARTIFACT_REMOVER_REQUIRED' });
    assert.equal(keys.calls.length, 0, 'no provider call before every precondition holds');
    const done = await life.destroyRetainedKeys(port, args(T0 + 30 * DAY));
    assert.deepEqual(done, { requestId, tenant: f.tenant, phase: 'destroyed', keys: 2, destroyedAt: T0 + 30 * DAY, resumed: false,
      artifact: { digest: artifact.digest, removal: 'removed' } });
    assert.deepEqual(keys.calls, [{ tenant: f.tenant, keys: f.keys.map(key => key.mount + '/' + key.name) }]);
    const [row] = await retained(f.tenant);
    assert.equal(row.phase, 'destroyed');
    assert.deepEqual([row.destroy_started_by, row.destroy_started_consumer, Number(row.destroy_started_at), row.destroyed_by, Number(row.destroyed_at)],
      ['synthetic_operator', 'synthetic_control', T0 + 30 * DAY, 'synthetic_operator', T0 + 30 * DAY]);
    assert.ok(!JSON.stringify(done).includes('vault:'), 'the result reveals no ciphertext');
    const again = await life.destroyRetainedKeys(port, args(T0 + 32 * DAY));
    assert.equal(again.resumed, true); assert.equal(keys.calls.length, 1, 'a repeat destroy makes no provider call');
  });

  // Export-artifact expiry: key destruction removes tenant-artifact-<digest> in
  // the same step and records what happened in the same audit row.
  /* eslint-disable security/detect-non-literal-fs-filename -- Paths below are temporary directories this suite created. */
  async function withArtifactDirectory (fn) {
    const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'tenant-expiry-'));
    try {
      await fs.promises.chmod(directory, 0o700);
      return await fn(directory);
    } finally { await fs.promises.rm(directory, { recursive: true, force: true }); }
  }
  const exists = async file => fs.promises.lstat(file).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; });
  const artifactPath = (directory, digest) => path.join(directory, 'tenant-artifact-' + digest);
  const remover = (directory, io) => ({ removeArtifact: lifecycleModule.createFilesystemArtifactRemover({ directory, io }) });

  it('expiry: destroy after the window removes the export file and audits it, leaving other artifacts', async function () {
    await withArtifactDirectory(async directory => {
      const f = await fresh();
      const keys = custodian();
      const life = subject(keys, remover(directory));
      const { artifact, requestId } = await deleted(life, f);
      await lifecycleModule.saveTenantArtifact(artifact, { directory });
      const decoy = 'f'.repeat(64);
      await fs.promises.mkdir(artifactPath(directory, decoy), { mode: 0o700 });
      assert.equal(await exists(artifactPath(directory, artifact.digest)), true);
      const done = await life.destroyRetainedKeys(port, destroyArgs(f.tenant, requestId, T0 + 30 * DAY));
      assert.deepEqual(done.artifact, { digest: artifact.digest, removal: 'removed' });
      assert.equal(await exists(artifactPath(directory, artifact.digest)), false, 'the export file is gone');
      assert.equal(await exists(artifactPath(directory, decoy)), true, 'only the recorded digest is removed');
      const [row] = await retained(f.tenant);
      assert.deepEqual([row.phase, row.artifact_removal, row.artifact_removal_code], ['destroyed', 'removed', null]);
      assert.equal(keys.calls.length, 1);
      const again = await life.destroyRetainedKeys(port, destroyArgs(f.tenant, requestId, T0 + 32 * DAY));
      assert.deepEqual(again.artifact, { digest: artifact.digest, removal: 'removed' });
    });
  });

  it('expiry: destroy before the window refuses and leaves the export file', async function () {
    await withArtifactDirectory(async directory => {
      const f = await fresh();
      const life = subject(custodian(), remover(directory));
      const { artifact, requestId } = await deleted(life, f);
      await lifecycleModule.saveTenantArtifact(artifact, { directory });
      await assert.rejects(life.destroyRetainedKeys(port, destroyArgs(f.tenant, requestId, T0 + 30 * DAY - 1)), { code: 'LIFECYCLE_RETENTION_WINDOW_OPEN' });
      assert.equal(await exists(artifactPath(directory, artifact.digest)), true);
      assert.ok((await retained(f.tenant))[0].artifact_removal == null);
    });
  });

  it('expiry: a file that is already gone is audited as absent and the keys are still destroyed', async function () {
    await withArtifactDirectory(async directory => {
      const f = await fresh();
      const keys = custodian();
      const life = subject(keys, remover(directory));
      const { artifact, requestId } = await deleted(life, f);
      const done = await life.destroyRetainedKeys(port, destroyArgs(f.tenant, requestId, T0 + 30 * DAY));
      assert.deepEqual(done.artifact, { digest: artifact.digest, removal: 'absent' });
      assert.equal(done.phase, 'destroyed'); assert.equal(keys.calls.length, 1);
      assert.equal((await retained(f.tenant))[0].artifact_removal, 'absent');
    });
  });

  it('expiry: a file that cannot be removed is audited as failed with a fixed code, the keys are still destroyed', async function () {
    await withArtifactDirectory(async directory => {
      const f = await fresh();
      const keys = custodian();
      const io = { ...fs.promises, rm: async () => { throw Object.assign(new Error('EACCES ' + directory), { code: 'EACCES' }); } };
      const life = subject(keys, remover(directory, io));
      const { artifact, requestId } = await deleted(life, f);
      await lifecycleModule.saveTenantArtifact(artifact, { directory });
      const done = await life.destroyRetainedKeys(port, destroyArgs(f.tenant, requestId, T0 + 30 * DAY));
      assert.deepEqual(done.artifact, { digest: artifact.digest, removal: 'failed', code: 'LIFECYCLE_ARTIFACT_REMOVE_FAILED' });
      assert.equal(done.phase, 'destroyed'); assert.equal(keys.calls.length, 1);
      assert.equal(await exists(artifactPath(directory, artifact.digest)), true, 'the file remains for the operator to delete');
      const [row] = await retained(f.tenant);
      assert.deepEqual([row.phase, row.artifact_removal, row.artifact_removal_code], ['destroyed', 'failed', 'LIFECYCLE_ARTIFACT_REMOVE_FAILED']);
      assert.ok(!JSON.stringify([row, done]).includes(directory), 'no path in the audit or the result');
    });
  });

  it('expiry: removal touches only the named artifact directory and refuses anything that resolves elsewhere', async function () {
    await withArtifactDirectory(async directory => {
      for (const digest of ['../' + 'a'.repeat(61), 'A'.repeat(64), 'a'.repeat(63), '', undefined, 'a'.repeat(64) + '/..']) {
        await assert.rejects(lifecycleModule.removeTenantArtifact({ directory, digest }), { code: 'LIFECYCLE_ARTIFACT_DIGEST' });
      }
      await assert.rejects(lifecycleModule.removeTenantArtifact({ directory: 'relative', digest: 'a'.repeat(64) }), { code: 'BACKUP_DIRECTORY_INVALID' });
      // A symlink with the artifact's name that points outside is refused, never followed.
      const outside = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'tenant-expiry-outside-'));
      try {
        await fs.promises.writeFile(path.join(outside, 'victim.txt'), 'synthetic');
        const digest = 'b'.repeat(64);
        await fs.promises.symlink(outside, artifactPath(directory, digest));
        await assert.rejects(lifecycleModule.removeTenantArtifact({ directory, digest }), { code: 'LIFECYCLE_ARTIFACT_PATH_REFUSED' });
        assert.equal(await exists(path.join(outside, 'victim.txt')), true);
        // ... and through the destroy step it is audited as failed, with the same code.
        const f = await fresh();
        const keys = custodian();
        const life = subject(keys, remover(directory));
        const { artifact, requestId } = await deleted(life, f);
        await fs.promises.symlink(outside, artifactPath(directory, artifact.digest));
        const done = await life.destroyRetainedKeys(port, destroyArgs(f.tenant, requestId, T0 + 30 * DAY));
        assert.deepEqual(done.artifact, { digest: artifact.digest, removal: 'failed', code: 'LIFECYCLE_ARTIFACT_PATH_REFUSED' });
        assert.equal(await exists(path.join(outside, 'victim.txt')), true);
      } finally { await fs.promises.rm(outside, { recursive: true, force: true }); }
    });
  });
  /* eslint-enable security/detect-non-literal-fs-filename */

  it('a provider failure leaves the record destroying and an explicit retry completes', async function () {
    const f = await fresh();
    const keys = custodian(); keys.fail = true;
    const life = subject(keys);
    const { requestId } = await deleted(life, f);
    await assert.rejects(life.destroyRetainedKeys(port, destroyArgs(f.tenant, requestId, T0 + 30 * DAY)), error => {
      assert.equal(error.code, 'SECRETS_PROVIDER_UNAVAILABLE'); assert.ok(!/vault:|token/i.test(error.message)); return true;
    });
    assert.equal((await retained(f.tenant))[0].phase, 'destroying');
    keys.fail = false;
    const done = await life.destroyRetainedKeys(port, destroyArgs(f.tenant, requestId, T0 + 30 * DAY + 5));
    assert.equal(done.phase, 'destroyed'); assert.equal(keys.calls.length, 2);
    assert.equal(Number((await retained(f.tenant))[0].destroy_started_at), T0 + 30 * DAY);
  });

  it('refuses to destroy keys of a same-ID tenant that holds rows again', async function () {
    const f = await fresh();
    const keys = custodian();
    const life = subject(keys);
    const { requestId } = await deleted(life, f);
    await lab.admin.query("INSERT INTO nightscout.food (tenant_id,id_kind,doc) VALUES ($1,'string',$2::jsonb)", [f.tenant, JSON.stringify({ _id: 'reprovisioned', name: 'synthetic' })]);
    await assert.rejects(life.destroyRetainedKeys(port, destroyArgs(f.tenant, requestId, T0 + 31 * DAY)), { code: 'LIFECYCLE_TENANT_NOT_DELETED', detail: 'food' });
    assert.equal(keys.calls.length, 0);
  });
});
