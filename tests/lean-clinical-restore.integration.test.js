'use strict';
// covers: lib/tenant-lifecycle/lean-clinical.js, lib/tenant-lifecycle/index.js

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { Client, Pool } = require('pg');
const { ObjectId } = require('mongodb');
const { optInSuite } = require('./support/opt-in');
const { run } = require('../lib/migrations/postgres');
const keys = require('../lib/storage/lean-storage-keys');
const connect = require('../lib/storage/postgres-connection');
const scope = require('../lib/storage/tenant-scope');
const maintenance = require('../lib/tenant-lifecycle/maintenance-window');
const { grant } = require('./fixtures/tenant-insertion-grants');
const uri = process.env.NS_TEST_POSTGRES_ADMIN_URI;
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const domains = ['entries', 'treatments'];
// record-identity-parity: lean rows are keyed by an ObjectId; a named synthetic record gets a stable one.
const oid = name => new ObjectId(require('node:crypto').createHash('sha1').update(String(name)).digest('hex').slice(0, 24));

optInSuite(!!uri, 'disposable NS_TEST_POSTGRES_ADMIN_URI')('lean clinical tenant export and restore', function () {
  this.timeout(45000);
  const prefix = 'remap_' + randomBytes(6).toString('hex');
  const control = prefix + '_control', ledger = prefix + '_ledger', owner = prefix + '_owner', role = prefix + '_restore';
  const namespaces = ['source', 'target'].map(side => Object.fromEntries(
    [...domains, 'storageKeys', 'clock'].map(kind => [kind, prefix + '_' + side + '_' + kind.toLowerCase()])));
  const catalogues = domains.map(kind => ({ kind, candidate: keys.domainCatalogue(kind), tables: [kind] }));
  const lifecycle = require('../lib/tenant-lifecycle').createLifecycle({ catalogues });
  let mode, admin, db, pool, window;
  async function migrate (namespace, catalogue, storageKeysNamespace) {
    await run('up', { namespace, catalogue, storageKeysNamespace, connectionString: uri, direct: true });
  }
  before(async function () {
    assert.match(new URL(uri).pathname, /test/i);
    mode = scope.getTenancyMode();
    scope.setTenancyMode('multi');
    admin = new Client({ connectionString: uri });
    await admin.connect();
    const password = randomBytes(20).toString('hex');
    await admin.query('CREATE ROLE ' + owner + ' NOLOGIN');
    await admin.query('CREATE ROLE ' + role + " LOGIN PASSWORD '" + password + "'");
    await migrate(control, require('../lib/tenant-lifecycle/native-selection').catalogue());
    await admin.query('ALTER SCHEMA ' + control + ' OWNER TO ' + owner);
    for (const { tablename } of (await admin.query('SELECT tablename FROM pg_tables WHERE schemaname=$1', [control])).rows) {
      await admin.query('ALTER TABLE ' + control + '.' + tablename + ' OWNER TO ' + owner);
    }
    await admin.query('ALTER FUNCTION ' + control + '.tenant_lifecycle_backend_birth() OWNER TO ' + owner);
    for (const sql of maintenance.operatorGrants({ namespace: control, role })) await admin.query(sql);
    await admin.query('GRANT SELECT,UPDATE(phase) ON ' + control + '.tenant_lifecycle_key_retention TO ' + role);
    const key = require('../lib/tenant-registry/rules').lockKey(A);
    await admin.query('INSERT INTO ' + control + ".tenant_lifecycle_windows(tenant_id,lock_key,phase,generation) VALUES($1,$2,'active',1)", [A, key]);
    await admin.query('INSERT INTO ' + control + '.tenant_lifecycle_restore_authority(tenant_id,role_oid,active) VALUES($1,$2::regrole::oid,true)', [A, role]);
    for (const ns of namespaces) {
      await migrate(ns.storageKeys, keys.catalogue);
      await migrate(ns.clock, require('../migrations/candidates/postgres-write-clock-v1.json'));
      await admin.query('GRANT USAGE ON SCHEMA ' + ns.clock + ' TO ' + role);
      await admin.query('GRANT SELECT ON ' + ns.clock + '.schema_migrations TO ' + role);
      await admin.query('GRANT SELECT,UPDATE(last_stamp) ON ' + ns.clock + '.tenant_write_clock TO ' + role);
      await admin.query('INSERT INTO ' + ns.clock + '.tenant_write_clock(tenant_id,last_stamp) VALUES($1,$2)', [A, 1000]);
      for (const { kind, candidate } of catalogues) {
        await migrate(ns[kind], candidate, ns.storageKeys);
        await admin.query('GRANT USAGE ON SCHEMA ' + ns[kind] + ' TO ' + role);
        await admin.query('GRANT SELECT ON ' + ns[kind] + '.schema_migrations TO ' + role);
        await grant(admin, { namespace: ns[kind], storageKeysNamespace: ns.storageKeys, role, domain: kind, mode: 'restore', catalogue: candidate });
      }
    }
    const url = new URL(uri);
    url.username = role;
    url.password = password;
    db = await connect({ connectionString: url.toString(), max: 1 });
    pool = new Pool({ connectionString: url.toString(), max: 1 });
    window = maintenance.create({ namespace: control, pool, locks: [{ tenant: A, key }], drainTimeoutMs: 8000 });
  });
  after(async function () {
    try {
      if (window) await window.close();
      if (pool) await pool.end();
      if (db) await db.end();
      if (admin) {
        for (const ns of namespaces) {
          for (const schema of [ns.entries, ns.treatments, ns.storageKeys, ns.clock]) await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
        }
        for (const schema of [control, ledger]) await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
        await admin.query('DROP ROLE IF EXISTS ' + role + ',' + owner);
      }
    } finally { if (admin) await admin.end(); scope.setTenancyMode(mode); }
  });

  // record-identity-parity: the string-id twin is a retired shape; two ObjectIds stand in for it.
  it('allocates fresh installation keys and retains ObjectIds, exact extras and treatment resend ranks', async function () {
    const [from, to] = namespaces;
    const hex = 'abcdef0123456789abcdef01', second = 'abcdef0123456789abcdef02';
    async function seed (tenant, ns, ids, label) {
      await scope.withTenant(tenant, () => db.transaction(async () => {
        for (const domain of domains) {
          const lean = { namespace: ns[domain], domain, storageKeysNamespace: ns.storageKeys };
          const writer = require('../lib/storage/postgres-entries-write')({ connection: db, table: ns[domain] + '.' + domain, lean });
          for (const [index, _id] of ids.entries()) {
            await writer.insertOne({ _id, identifier: 'client-' + index, extension: { label },
              ...(domain === 'entries' ? { device: label, type: 'sgv', date: 123 + index, sgv: 100 } : { eventType: label, carbs: 2, syncIdentifier: ['historical', index] }) });
          }
        }
      }));
    }
    await seed(A, from, [new ObjectId(hex), new ObjectId(second)], 'source device');
    await seed(B, to, [oid('independent')], 'another device');
    await admin.query('UPDATE ' + from.entries + ".entries_rows SET extras=extras||'{\"precise\":12345678901234567890.0001}'::jsonb");
    const snapshot = (tenant, ns) => lifecycle.exportTenant(db, { tenant, namespaces: ns, sourceCommit: '1234567890123456789012345678901234567890' });
    async function apiDocuments (ns, domain) {
      const express = require('express'), app = express();
      require('../lib/middleware/configure-request')(app);
      app.use(require('../lib/api3/shared/renderer').extension2accept);
      const defaults = require('../lib/api3/const.json');
      app.setENVTruthy = key => defaults[key];
      for (const [key, value] of Object.entries(defaults)) app.set(key, value);
      const permissions = require('shiro-trie').new();
      permissions.add('api:' + domain + ':read');
      app.use((req, res, next) => {
        require('../lib/api3/tenant-authentication').bind(req, { shiros: [permissions] });
        scope.withTenant(A, next);
      });
      const bus = new (require('node:events').EventEmitter)(), env = {};
      const factory = domain === 'entries' ? require('../lib/server/tenant-app/entries') : require('../lib/server/tenant-app/treatments');
      const lean = { domain, namespace: ns[domain], storageKeysNamespace: ns.storageKeys };
      const options = factory({ env, bus, connection: db, table: ns[domain] + '.' + domain, lean, catalogue: keys.domainCatalogue(domain) });
      const Collection = require('../lib/api3/generic/collection');
      const col = new Collection({ app, env, ctx: { bus, purifier: require('../lib/server/purifier')({}, {}) },
        colName: domain, storageColName: domain, ...options });
      col.mapRoutes();
      const response = await require('supertest')(app).get('/' + domain + '?fields=_all').set('Accept', 'application/json').expect(200);
      assert.equal(response.body.result.length, 2);
      return response.body.result;
    }
    const before = await snapshot(A, from), foreign = await snapshot(B, to);
    for (const domain of domains) {
      const rows = before.tables[domain + '.' + domain];
      if (domain === 'treatments') assert.deepEqual(rows.map(r => [r.id_kind, r.resend_order]).sort(), [['objectid', '1'], ['objectid', '2']]);
      else assert(rows.every(row => !Object.hasOwn(row, 'resend_order')), 'lean entries carry no resend rank');
      assert(rows.every(row => row.tenant_id === A));
      assert(!Object.keys(rows[0]).some(k => k.startsWith('lean_') || k === 'tenant_key'));
    }
    const options = { tenant: A, namespaces: to, ledgerNamespace: control };
    await assert.rejects(lifecycle.importArtifact(db, before, options), { code: 'LIFECYCLE_MAINTENANCE_REQUIRED' });
    await window.withRestore(A, { artifactDigest: before.digest }, ({ connection, maintenanceClaim }) =>
      lifecycle.importArtifact(connection, before, { ...options, maintenanceClaim }));
    const restored = await snapshot(A, to);
    for (const domain of domains) {
      const key = domain + '.' + domain;
      assert.deepEqual(await apiDocuments(to, domain), await apiDocuments(from, domain));
      assert.deepEqual(restored.copies[key].trim().split('\n').sort(), before.copies[key].trim().split('\n').sort());
    }
    assert.deepEqual((await snapshot(B, to)).copies, foreign.copies);
    const physicalKeys = ns => admin.query('SELECT DISTINCT t.tenant_key,l.label_key FROM ' + ns.storageKeys +
      '.storage_tenant_keys t JOIN ' + ns.storageKeys + ".storage_labels l USING(tenant_id) WHERE t.tenant_id=$1 AND l.kind='device'", [A]);
    const source = (await physicalKeys(from)).rows[0], target = (await physicalKeys(to)).rows[0];
    assert.notEqual(source.tenant_key, target.tenant_key);
    assert.notEqual(source.label_key, target.label_key);
  });
  it('reconciles a clock-bearing restore when two exact decimals have the same JS value', async function () {
    const [from, to] = namespaces;
    const target = require('../lib/tenant-lifecycle').createLifecycle({ catalogues: [...catalogues, {
      kind: 'clock', candidate: require('../migrations/candidates/postgres-write-clock-v1.json'), tables: ['tenant_write_clock']
    }] });
    const raw = ['12345678901234567890.0001', '12345678901234567890.0002'];
    assert.equal(Number(raw[0]), Number(raw[1]));
    const huge = '1' + '0'.repeat(400);
    for (const [index, ns] of namespaces.entries()) {
      await scope.withTenant(A, () => db.transaction(async () => {
        for (const kind of domains) {
          await db.query('DELETE FROM ' + ns[kind] + '.' + kind + '_rows WHERE tenant=' + keys.functions(ns.storageKeys).tenantKey + '()');
        }
        const lean = { namespace: ns.entries, storageKeysNamespace: ns.storageKeys, domain: 'entries' };
        const writer = require('../lib/storage/postgres-entries-write')({ connection: db, table: ns.entries + '.entries', lean });
        await writer.insertOne({ _id: oid('precision'), identifier: 'client-precision', device: 'device', date: 100, sgv: 102, srvCreated: 12, srvModified: 25 });
        await db.query('UPDATE ' + ns.entries + ".entries_rows SET extras=jsonb_build_object('reading',$1::numeric,'nested',jsonb_build_object('huge',$2::numeric))", [raw[index], huge]);
        if (index === 0) await db.query('UPDATE ' + ns.entries + ".entries_rows SET sgv=NULL,extras=extras || jsonb_build_object('sgv','102'::text)");
      }));
    }
    const artifact = JSON.parse(JSON.stringify(await target.exportTenant(db, { tenant: A, namespaces: from, sourceCommit: '1234567890123456789012345678901234567890' })));
    async function reconcile () {
      return window.withRestore(A, { artifactDigest: artifact.digest }, ({ connection, maintenanceClaim }) =>
        target.importArtifact(connection, artifact, { tenant: A, namespaces: to, ledgerNamespace: control, maintenanceClaim }));
    }
    const { result } = await reconcile();
    assert.equal(result.replaced, 1);
    assert(result.liveFloorAfter > result.liveFloorBefore);
    const inspect = () => scope.withTenant(A, () => db.transaction(async () =>
      (await db.query("SELECT doc->>'reading' AS reading,doc#>>'{nested,huge}' AS huge,doc->>'srvCreated' AS created,doc->>'srvModified' AS modified FROM " + to.entries + '.entries')).rows[0]));
    assert.deepEqual(await inspect(), { reading: raw[0], huge, created: '12', modified: String(result.liveFloorAfter) });
    const { result: repeat } = await reconcile();
    assert.equal(repeat.unchanged, 1);
    assert.equal(repeat.liveFloorAfter, result.liveFloorAfter);
  });
  it('reports a captured treatment with a historical array syncIdentifier and restores the rest', async function () {
    const [from, to] = namespaces;
    const target = require('../lib/tenant-lifecycle').createLifecycle({ catalogues: [
      catalogues.find(entry => entry.kind === 'treatments'),
      { kind: 'clock', candidate: require('../migrations/candidates/postgres-write-clock-v1.json'), tables: ['tenant_write_clock'] }
    ] });
    const table = ns => ns.treatments + '.treatments';
    const id = oid('historical-array-sync');
    const syncIdentifier = ['original', null, 'value'];
    await scope.withTenant(A, () => db.transaction(async () => {
      for (const ns of namespaces) await db.query('DELETE FROM ' + table(ns) + '_rows WHERE tenant=' + keys.functions(ns.storageKeys).tenantKey + '()');
      const lean = { namespace: from.treatments, storageKeysNamespace: from.storageKeys, domain: 'treatments' };
      const writer = require('../lib/storage/postgres-entries-write')({ connection: db, table: table(from), lean });
      await writer.insertOne({ _id: id, eventType: 'Note', syncIdentifier, srvCreated: 12, srvModified: 25 });
      await writer.insertOne({ _id: oid('scalar-sync'), eventType: 'Note', syncIdentifier: 'kept', srvCreated: 13, srvModified: 26 });
    }));
    const artifact = await target.exportTenant(db, { tenant: A, namespaces: from, sourceCommit: '1234567890123456789012345678901234567890' });
    // declared-types-trusted: the non-conforming document is reported, not stored.
    let result;
    await window.withRestore(A, { artifactDigest: artifact.digest }, async ({ connection, maintenanceClaim }) => {
      result = await target.importArtifact(connection, artifact, { tenant: A, namespaces: to, ledgerNamespace: control, maintenanceClaim });
    });
    assert.deepEqual(result.refused.map(doc => [doc.collection, doc.problems.map(p => p.field)]), [['treatments', ['syncIdentifier']]]);
    const rows = await scope.withTenant(A, () => db.transaction(() => db.query('SELECT doc FROM ' + table(to))));
    assert.deepEqual(rows.rows.map(row => [row.doc._id, row.doc.syncIdentifier]), [[oid('scalar-sync').toHexString(), 'kept']]);
  });

  it('refuses an unreviewed shared-key relation at export and before an import writes', async function () {
    const [from, to] = namespaces;
    const snapshot = () => lifecycle.exportTenant(db, { tenant: A, namespaces: from, sourceCommit: '1234567890123456789012345678901234567890' });
    const captured = await snapshot();
    for (const ns of namespaces) {
      await admin.query('CREATE TABLE ' + ns.storageKeys + '.unexpected_label (label text)');
      try {
        if (ns === from) await assert.rejects(snapshot(), { code: 'LIFECYCLE_RELATION_UNADMITTED' });
        else await window.withRestore(A, { artifactDigest: captured.digest }, async ({ connection, maintenanceClaim }) => {
          await assert.rejects(lifecycle.importArtifact(connection, captured, { tenant: A, namespaces: to,
            ledgerNamespace: control, maintenanceClaim, onRow: () => assert.fail('inventory must refuse before insert') }),
          { code: 'LIFECYCLE_RELATION_UNADMITTED' });
        });
      } finally { await admin.query('DROP TABLE ' + ns.storageKeys + '.unexpected_label'); }
    }
  });
  it('erases the bound tenant’s private label strings, mapping and clinical rows in the deletion ceremony', async function () {
    const ns = namespaces[1];
    const fs = require('node:fs/promises');
    const directory = await fs.mkdtemp(require('node:path').join(require('node:os').tmpdir(), 'lean-erase-'));
    let artifact;
    try {
      const module = require('../lib/tenant-lifecycle');
      const operator = { plane: 'operator', principal: 'synthetic_operator', consumer: 'synthetic_control', allowed: true, current: true };
      const life = module.createLifecycle({ catalogues,
        admissionCheck: async options => assert.deepEqual(options.catalogues.map(e => e.kind), domains),
        authorize: async ({ tenant }) => ({ ...operator, tenant }),
        keyInventory: async () => [{ mount: 'transit', name: 'synthetic-key' }],
        verifyDurableArtifact: module.createFilesystemArtifactVerifier({ directory }),
        executionWindow: async ({ tenant }) => ({ current: true, quiesced: true, tenant })
      });
      for (const tenant of [A, B]) {
        await scope.withTenant(tenant, () => db.transaction(async () => {
          for (const domain of domains) {
            const lean = { domain, namespace: ns[domain], storageKeysNamespace: ns.storageKeys };
            const writer = require('../lib/storage/postgres-entries-write')({ connection: db, lean, table: ns[domain] + '.' + domain });
            // entries-date-always-present: the entry carries a date.
            await writer.insertOne({ _id: oid('erase-case'), ...(domain === 'entries' ? { type: 'sgv', device: 'private-device', date: 1000 } : { eventType: 'private-event' }) });
          }
        }));
      }
      // The deletion ceremony's ledger: the lifecycle ceremony still runs without the native selection,
      // so it keeps its own namespace on the candidate catalogue, apart from the native control namespace.
      await migrate(ledger, require('../lib/tenant-lifecycle/postgres-candidate.json'));
      await admin.query('ALTER SCHEMA ' + ledger + ' OWNER TO ' + owner);
      for (const { tablename } of (await admin.query('SELECT tablename FROM pg_tables WHERE schemaname=$1', [ledger])).rows) {
        await admin.query('ALTER TABLE ' + ledger + '.' + tablename + ' OWNER TO ' + owner);
      }
      await admin.query('INSERT INTO ' + ledger + ".tenant_lifecycle_windows(tenant_id,lock_key,phase,generation) VALUES($1,$2,'active',1)",
        [A, require('../lib/tenant-registry/rules').lockKey(A)]);
      for (const sql of keys.erasureGrants({ namespace: ns.storageKeys, role })) await admin.query(sql);
      const activity = require('../lib/tenant-activity/postgres');
      for (const sql of activity.grants({ namespace: ledger, ceremony: role })) await admin.query(sql);
      await require('../lib/tenant-activity/provisioning').provisionInTransaction(admin.query.bind(admin),
        { namespace: ledger, tenant: A, principal: operator.principal, consumer: operator.consumer });
      await admin.query('GRANT SELECT,INSERT,UPDATE ON ' + ledger + '.tenant_lifecycle_requests,' + ledger + '.tenant_lifecycle_ceremony TO ' + role);
      await admin.query('GRANT INSERT(request_id,tenant_id,artifact_digest,key_names,key_references,phase,retained_at,retain_until) ON ' +
        ledger + '.tenant_lifecycle_key_retention TO ' + role);
      const snapshot = tenant => life.exportTenant(db, { namespaces: ns, tenant, sourceCommit: '1234567890123456789012345678901234567890' });
      artifact = await snapshot(A);
      const foreign = await snapshot(B);
      await module.saveTenantArtifact(artifact, { directory });
      const options = { artifact, tenant: A, namespaces: ns, ledgerNamespace: ledger };
      const { requestId } = await life.requestDeletion(db, options);
      await life.confirmDeletion(db, { ...options, requestId });
      const result = await life.executeDeletion(db, { ...options, requestId });
      assert(result.total >= 2);
      for (const table of ['storage_labels', 'storage_tenant_keys']) {
        const rows = await admin.query('SELECT DISTINCT tenant_id FROM ' + ns.storageKeys + '.' + table);
        assert.deepEqual(rows.rows, [{ tenant_id: B }]);
      }
      assert.deepEqual((await snapshot(B)).copies, foreign.copies);
      for (const rows of Object.values((await snapshot(A)).tables)) assert.deepEqual(rows, []);
    } finally {
      if (artifact) await require('../lib/tenant-lifecycle').removeTenantArtifact({ directory, digest: artifact.digest });
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- Remove the empty directory created above by mkdtemp.
      await fs.rmdir(directory);
    }
  });
});
