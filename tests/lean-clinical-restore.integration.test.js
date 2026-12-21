'use strict';
// covers: lib/tenant-lifecycle/lean-clinical.js, lib/tenant-lifecycle/index.js

const assert = require('node:assert/strict');
const { Pool } = require('pg');
const { ObjectId } = require('mongodb');
const { optInSuite } = require('./support/opt-in');
const baseline = require('./support/postgres-baseline');
const { SCHEMA } = require('../lib/migrations/postgres-check');
const connect = require('../lib/storage/postgres-connection');
const scope = require('../lib/storage/tenant-scope');
const maintenance = require('../lib/tenant-lifecycle/maintenance-window');
const uri = process.env.NS_TEST_POSTGRES_ADMIN_URI;
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const domains = ['entries', 'treatments'];
const COMMIT = '1234567890123456789012345678901234567890';
// record-identity-parity: lean rows are keyed by an ObjectId; a named synthetic record gets a stable one.
const oid = name => new ObjectId(require('node:crypto').createHash('sha1').update(String(name)).digest('hex').slice(0, 24));

// A tenant's logical export and in-place restore (one schema: an artifact restores into the installation it came from).
optInSuite(!!uri, 'disposable NS_TEST_POSTGRES_ADMIN_URI')('lean clinical tenant export and restore', function () {
  this.timeout(45000);
  const lifecycle = require('../lib/tenant-lifecycle').createLifecycle();
  let mode, lab, admin, db, pool, window;
  // The api login writes the lean rows; the operator login exports and restores.
  let writerDb;
  before(async function () {
    mode = scope.getTenancyMode();
    scope.setTenancyMode('multi');
    lab = await baseline.open();
    admin = lab.admin;
    writerDb = await connect({ connectionString: await lab.login('api'), max: 1 });
    const operatorUrl = await lab.login('operator');
    db = await connect({ connectionString: operatorUrl, max: 1 });
    pool = new Pool({ connectionString: operatorUrl, max: 1 });
    const key = require('../lib/tenant-registry/rules').lockKey(A);
    await admin.query('INSERT INTO ' + SCHEMA + ".tenant_lifecycle_windows(tenant_id,lock_key,phase,generation) VALUES($1,$2,'active',1)", [A, key]);
    await admin.query('INSERT INTO ' + SCHEMA + '.tenant_lifecycle_restore_authority(tenant_id,role_oid,active) VALUES($1,$2::regrole::oid,true)', [A, lab.roleOf(operatorUrl)]);
    await admin.query('INSERT INTO ' + SCHEMA + '.tenant_write_clock(tenant_id,last_stamp) VALUES($1,$3),($2,$3) ON CONFLICT DO NOTHING', [A, B, 1000]);
    window = maintenance.create({ pool, locks: [{ tenant: A, key }], drainTimeoutMs: 8000 });
  });
  after(async function () {
    try {
      if (window) await window.close();
      if (pool) await pool.end();
      if (db) await db.end();
      if (writerDb) await writerDb.end();
      if (lab) await lab.close();
    } finally { scope.setTenancyMode(mode); }
  });
  const writerFor = domain => require('../lib/storage/postgres-entries-write')({ connection: writerDb, table: domain, lean: { domain } });
  const snapshot = tenant => lifecycle.exportTenant(db, { tenant, sourceCommit: COMMIT });
  const restore = artifact => window.withRestore(A, { artifactDigest: artifact.digest }, ({ connection, maintenanceClaim }) =>
    lifecycle.restoreLogical(connection, artifact, { tenant: A, maintenanceClaim }));
  const clear = async () => { for (const domain of domains) await admin.query('DELETE FROM ' + SCHEMA + '.' + domain + '_rows'); };

  // record-identity-parity: the string-id twin is a retired shape; two ObjectIds stand in for it.
  it('retains ObjectIds, exact extras and treatment resend ranks through an export and an in-place restore', async function () {
    await clear();
    const hex = 'abcdef0123456789abcdef01', second = 'abcdef0123456789abcdef02';
    async function seed (tenant, ids, label) {
      await scope.withTenant(tenant, () => writerDb.transaction(async () => {
        for (const domain of domains) {
          const writer = writerFor(domain);
          for (const [index, _id] of ids.entries()) {
            await writer.insertOne({ _id, identifier: 'client-' + index, extension: { label },
              ...(domain === 'entries' ? { device: label, type: 'sgv', date: 123 + index, sgv: 100 } : { eventType: label, carbs: 2, syncIdentifier: 'sync-' + index }) });
          }
        }
      }));
    }
    await seed(A, [new ObjectId(hex), new ObjectId(second)], 'source device');
    await seed(B, [oid('independent')], 'another device');
    await admin.query('UPDATE ' + SCHEMA + ".entries_rows SET extras=extras||'{\"precise\":12345678901234567890.0001}'::jsonb");
    async function apiDocuments (domain) {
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
      const options = factory({ env, bus, connection: writerDb, lean: { domain } });
      const Collection = require('../lib/api3/generic/collection');
      const col = new Collection({ app, env, ctx: { bus, purifier: require('../lib/server/purifier')({}, {}) },
        colName: domain, storageColName: domain, ...options });
      col.mapRoutes();
      const response = await require('supertest')(app).get('/' + domain + '?fields=_all').set('Accept', 'application/json').expect(200);
      assert.equal(response.body.result.length, 2);
      // A logical restore stamps the rows it writes from the tenant's clock (srvCreated follows srvModified).
      return response.body.result.map(doc => { const rest = { ...doc }; delete rest.srvCreated; delete rest.srvModified; return rest; });
    }
    const before = await snapshot(A), foreign = await snapshot(B);
    for (const domain of domains) {
      const rows = before.tables[domain];
      if (domain === 'treatments') assert.deepEqual(rows.map(r => [r.id_kind, r.resend_order]).sort(), [['objectid', '1'], ['objectid', '2']]);
      else assert(rows.every(row => !Object.hasOwn(row, 'resend_order')), 'lean entries carry no resend rank');
      assert(rows.every(row => row.tenant_id === A));
      assert(!Object.keys(rows[0]).some(k => k.startsWith('lean_') || k === 'tenant_key'));
    }
    const documents = {};
    for (const domain of domains) documents[domain] = await apiDocuments(domain);
    // Remove tenant A's clinical rows, then restore them from the artifact.
    for (const domain of domains) await admin.query('DELETE FROM ' + SCHEMA + '.' + domain + '_rows WHERE tenant=(SELECT tenant_key FROM ' + SCHEMA + '.storage_tenant_keys WHERE tenant_id=$1)', [A]);
    await restore(before);
    const restored = await snapshot(A);
    for (const domain of domains) {
      assert.deepEqual(await apiDocuments(domain), documents[domain]);
      const unstamped = rows => rows.map(({ doc, ...row }) => { const rest = { ...doc }; delete rest.srvCreated; delete rest.srvModified; return { ...row, doc: rest }; });
      assert.deepEqual(unstamped(restored.tables[domain]), unstamped(before.tables[domain]));
    }
    assert.deepEqual((await snapshot(B)).copies, foreign.copies);
  });
  it('reconciles a clock-bearing restore when two exact decimals have the same JS value', async function () {
    await clear();
    const raw = ['12345678901234567890.0001', '12345678901234567890.0002'];
    assert.equal(Number(raw[0]), Number(raw[1]));
    const huge = '1' + '0'.repeat(400);
    await scope.withTenant(A, () => writerDb.transaction(async () => {
      await writerFor('entries').insertOne({ _id: oid('precision'), identifier: 'client-precision', device: 'device', date: 100, sgv: 102, srvCreated: 12, srvModified: 25 });
    }));
    const extras = reading => admin.query('UPDATE ' + SCHEMA + ".entries_rows SET extras=jsonb_build_object('reading',$1::numeric,'nested',jsonb_build_object('huge',$2::numeric))", [reading, huge]);
    await extras(raw[0]);
    const artifact = JSON.parse(JSON.stringify(await snapshot(A)));
    // The live row now differs from the artifact only in an exact decimal and in where its sgv is stored.
    await extras(raw[1]);
    await admin.query('UPDATE ' + SCHEMA + ".entries_rows SET sgv=NULL,extras=extras || jsonb_build_object('sgv','102'::text)");
    const { result } = await restore(artifact);
    assert.equal(result.replaced, 1);
    assert(result.liveFloorAfter > result.liveFloorBefore);
    const inspect = () => scope.withTenant(A, () => db.transaction(async () =>
      (await db.query("SELECT doc->>'reading' AS reading,doc#>>'{nested,huge}' AS huge,doc->>'srvCreated' AS created,doc->>'srvModified' AS modified FROM (" +
        require('../lib/storage/lean-clinical-layout').logicalProjection({ domain: 'entries' }) + ') AS entries')).rows[0]));
    assert.deepEqual(await inspect(), { reading: raw[0], huge, created: '12', modified: String(result.liveFloorAfter) });
    const { result: repeat } = await restore(artifact);
    assert.equal(repeat.unchanged, 1);
    assert.equal(repeat.liveFloorAfter, result.liveFloorAfter);
  });
  it('reports a captured treatment with a historical array syncIdentifier and restores the rest', async function () {
    await clear();
    const id = oid('historical-array-sync');
    const syncIdentifier = ['original', null, 'value'];
    await scope.withTenant(A, () => writerDb.transaction(async () => {
      const writer = writerFor('treatments');
      await writer.insertOne({ _id: id, eventType: 'Note', syncIdentifier, srvCreated: 12, srvModified: 25 });
      await writer.insertOne({ _id: oid('scalar-sync'), eventType: 'Note', syncIdentifier: 'kept', srvCreated: 13, srvModified: 26 });
    }));
    const artifact = await snapshot(A);
    await admin.query('DELETE FROM ' + SCHEMA + '.treatments_rows');
    // declared-types-trusted: the non-conforming document is reported, not stored.
    let result;
    await window.withRestore(A, { artifactDigest: artifact.digest }, async ({ connection, maintenanceClaim }) => {
      result = await lifecycle.restoreLogical(connection, artifact, { tenant: A, maintenanceClaim });
    });
    assert.deepEqual(result.refused.map(doc => [doc.collection, doc.problems.map(p => p.field)]), [['treatments', ['syncIdentifier']]]);
    const rows = await scope.withTenant(A, () => db.transaction(() => db.query('SELECT doc FROM (' +
      require('../lib/storage/lean-clinical-layout').logicalProjection({ domain: 'treatments' }) + ') AS treatments')));
    assert.deepEqual(rows.rows.map(row => [row.doc._id, row.doc.syncIdentifier]), [[oid('scalar-sync').toHexString(), 'kept']]);
  });
});
