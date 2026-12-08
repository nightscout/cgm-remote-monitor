'use strict';
// covers: lib/tenant-lifecycle/index.js, lib/tenant-lifecycle/artifact.js, lib/tenant-lifecycle/filesystem-artifact.js
// Tenant export against the one schema of the shared PostgreSQL baseline (the
// suite database, a NOSUPERUSER operator login) and artifact persistence.
// Deletion is tests/tenant-deletion-rest.integration.test.js. Synthetic tenants only.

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

const COMMIT = '83582e876dd193f4448f44c28e379fb5464a26c7';
const CIPHER = 'vault:v1:c3ludGhldGljLWNpcGhlcnRleHQ=';

optInSuite(process.env.NS_TENANT_LIFECYCLE_PG_TEST === '1' && !!process.env.NS_TEST_POSTGRES_ADMIN_URI,
  'NS_TENANT_LIFECYCLE_PG_TEST=1 with disposable NS_TEST_POSTGRES_ADMIN_URI')('tenant lifecycle: typed export and artifact persistence', function () {
  this.timeout(120000);
  let lab, port, previousMode, lock = 7300;
  const keyNames = tenant => [{ mount: 'transit', name: 'tenant-' + tenant.slice(0, 8) + '-data' }];
  const lifecycle = lifecycleModule.createLifecycle();

  before(async function () {
    previousMode = tenantScope.getTenancyMode();
    tenantScope.setTenancyMode('multi');
    lab = await baseline.open();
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
  const exported = (life, tenant, extra = {}) => life.exportTenant(port, { tenant, sourceCommit: COMMIT, keyNames: keyNames(tenant), now: () => 1700000000000, ...extra });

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

});
