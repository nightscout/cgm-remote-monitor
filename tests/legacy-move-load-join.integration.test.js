'use strict';
// covers: lib/legacy-move/tools.js, lib/legacy-move/controller.js, lib/cli/commands/load.js

// Candidate 2 join checks (legacy-move programme handoff, items 1 and 2): the
// controller's `load` step runs the real `nightscout load` command
// (lib/legacy-move/tools.js argv: --tenant --source [--window] --out) against a
// MongoDB source and the lean PostgreSQL target, stores its receipt with the
// refused values, and only then advances the tenant's restore-window
// generation (lib/legacy-move/generation.js). LM-J's rehearsal used a stub
// loader; nothing exercised the two lanes together before this file.
// Controls: a loader that cannot reach its target imports nothing, and the
// generation stays where it was.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { Pool } = require('pg');
const { Binary, MongoClient } = require('mongodb');
const { optInSuite } = require('./support/opt-in');
const archiveLab = require('./fixtures/tenant-archive-lab');
const moveLab = require('./fixtures/legacy-move-lab');
const record = require('../lib/legacy-move/record');

const pg = process.env.NS_TEST_POSTGRES_ADMIN_URI;
const mongo = process.env.NS_TEST_MONGO_ADMIN_URI;
const enabled = !!pg && !!mongo;

optInSuite(enabled, 'NS_TEST_POSTGRES_ADMIN_URI and NS_TEST_MONGO_ADMIN_URI')('legacy move join: the load step runs `nightscout load`, then advances the generation', function () {
  this.timeout(180000);
  const T = randomUUID(), U = randomUUID(), V = randomUUID();
  const end = Date.now();
  const source = archiveLab.merge(archiveLab.history({ seed: 21, span: 10, end }), archiveLab.bsonVariety(end));
  const database = 'lmjoin_' + process.pid;
  let admin, pool, target, recordDb, creds, scratch, p, scope, mode;
  const windowRow = async tenant => (await admin.query('SELECT phase, generation::text AS generation FROM nightscout.tenant_lifecycle_windows WHERE tenant_id=$1', [tenant])).rows[0];
  const storedCount = async tenant => {
    const back = await archiveLab.readBack(target.roleUri, tenant);
    return Object.values(back).reduce((sum, rows) => sum + (Array.isArray(rows) ? rows.length : 0), 0);
  };

  before(async function () {
    scope = require('../lib/storage/tenant-scope');
    mode = scope.getTenancyMode(); scope.setTenancyMode('multi');
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'lmove-join-'));
    creds = await archiveLab.seedMongo(mongo, database, source);
    target = await archiveLab.commission(pg, [T, U, V]);
    admin = target.admin;
    // The durable migration record is the migration group's: a login of its own, on a database of its own.
    recordDb = await archiveLab.commission(pg, [], { mode: 'load' });
    for (const tenant of [T, U, V]) {
      await admin.query('INSERT INTO nightscout.tenant_lifecycle_windows(tenant_id,lock_key,phase,generation) VALUES($1,$2,\'active\',1)', [tenant, require('../lib/tenant-registry/rules').lockKey(tenant)]);
      await admin.query('INSERT INTO nightscout.tenant_lifecycle_restore_authority(tenant_id,role_oid,active) VALUES($1,$2::regrole::oid,true)', [tenant, target.role]);
    }
    pool = new Pool({ connectionString: target.roleUri, max: 1 });
    p = { clock: moveLab.clock(), mt: moveLab.multitenant(), legacy: moveLab.legacy(), credentials: moveLab.credentials(), tools: moveLab.toolCommands() };
  });
  after(async function () {
    if (mode) scope.setTenancyMode(mode);
    if (p) p.tools.close();
    if (pool) await pool.end();
    if (target) await target.drop();
    if (recordDb) await recordDb.drop();
    const c = new (require('mongodb').MongoClient)(mongo);
    await c.connect();
    try { await c.db(database).dropDatabase(); if (creds) await c.db('admin').command({ dropUser: creds.clusterUser }).catch(() => {}); } finally { await c.close(); }
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  });

  function controller ({ env, observed, store = record.memory() }) {
    const real = require('../lib/legacy-move/generation').create({ connectionString: target.roleUri, pool, drainTimeoutMs: 8000 });
    // The generation port as the controller sees it, observing what is stored when it is called.
    const generation = { async advance (tenant, input) { observed.push({ tenant, storedAtAdvance: await storedCount(tenant), digest: input.artifactDigest }); return real.advance(tenant, input); } };
    const loader = [process.execPath, path.join(__dirname, '..', 'bin', 'nightscout.js'), 'load'];
    return require('../lib/legacy-move/controller').create({ store, ...moveLab.ports(p), generation, settings: moveLab.SETTINGS, now: p.clock.now,
      tools: require('../lib/legacy-move/tools').create({ loader, comparator: p.tools.comparator, catchup: p.tools.catchup, outputDir: path.join(scratch, 'out'), timeoutMs: 120000, env }) });
  }
  const sourceUrl = () => 'mongodb://' + new URL(mongo).host + '/' + database;
  const loadEnv = () => ({ ...process.env, NS_LOAD_SOURCE_CREDENTIAL: creds.tenantCredential, NS_LOAD_SOURCE_CREDENTIAL_KIND: 'mongodb-tenant',
    NS_LOAD_TARGET_PG: target.roleUri });

  it('JOIN_LOAD: the step runs the real loader, keeps its refused values in status, then advances the generation over committed rows', async function () {
    const observed = [];
    const c = controller({ env: loadEnv(), observed });
    assert.equal((await c.apply('enroll', T, { hostname: 'join.example.test', legacyUpstream: 'http://legacy-join.example.test', source: sourceUrl() })).ok, true);
    assert.deepEqual(await windowRow(T), { phase: 'active', generation: '1' });
    const load = await c.apply('load', T);
    // The source carries four values the transform refuses: a partial load is ok false.
    assert.equal(load.ok, false, JSON.stringify(load));
    const loader = load.checked.find(row => row.name === 'loader');
    assert.ok(loader && loader.ok === false && loader.detail.failed.map(row => row.name).includes('transform'), JSON.stringify(loader));
    const gen = load.checked.find(row => row.name === 'generation');
    assert.deepEqual(gen && gen.detail, { generation: '2', state: 'activated' }, JSON.stringify(load.checked));
    assert.deepEqual(await windowRow(T), { phase: 'active', generation: '2' });
    // Item 2: the advance ran after the loader's import had committed.
    assert.equal(observed.length, 1);
    assert.ok(observed[0].storedAtAdvance > 0, 'rows were committed when the generation advanced');
    assert.match(observed[0].digest, /^[a-f0-9]{64}$/);
    assert.equal(observed[0].storedAtAdvance, await storedCount(T));
    // Item 1: the refused values reach the stored receipt and status serves them.
    const status = await c.apply('status', T);
    const row = status.checked.find(item => item.name === 'load');
    assert.ok(row, JSON.stringify(status.checked));
    assert.equal(row.ok, false);
    // C4(1), C4(4): the lab's client string-id entry is refused per document by the lean writer.
    assert.equal(row.detail.refused, 5);
    assert.deepEqual(row.detail.first.map(x => x.reason).sort(), ['BSON Binary', 'BSON Decimal128', 'BSON Timestamp', 'Long outside the safe integer range', 'writer: ObjectId _id required']);
    assert.equal(row.detail.refusals.length, 5);
    assert.equal(row.detail.refusals.find(value => value.code === 'BSON_BINARY_UNSUPPORTED').subtype, 0);
    assert.equal(row.detail.contentSha256, observed[0].digest);
    // The archive's content digest is the one recorded by the window.
    const audit = (await admin.query('SELECT state, generation::text AS generation FROM nightscout.tenant_lifecycle_restore_audit WHERE tenant_id=$1 ORDER BY generation', [T])).rows;
    assert.deepEqual(audit, [{ state: 'activated', generation: '2' }]);
  });

  it('JOIN_LOAD control: a loader without a target imports nothing and the generation does not move', async function () {
    const observed = [];
    const env = loadEnv(); delete env.NS_LOAD_TARGET_PG;
    const c = controller({ env, observed });
    assert.equal((await c.apply('enroll', U, { hostname: 'join-u.example.test', legacyUpstream: 'http://legacy-join-u.example.test', source: sourceUrl() })).ok, true);
    const load = await c.apply('load', U);
    assert.equal(load.ok, false);
    assert.ok(load.checked.find(row => row.name === 'loader').detail.failed.some(row => row.name === 'target'), JSON.stringify(load.checked));
    assert.equal(load.checked.find(row => row.name === 'generation'), undefined);
    assert.equal(observed.length, 0);
    assert.deepEqual(await windowRow(U), { phase: 'active', generation: '1' });
    assert.equal(await storedCount(U), 0);
  });

  it('keeps all binary refusals in the stored migration record after restart and scratch removal', async function () {
    const mongoClient = new MongoClient(mongo);
    await mongoClient.connect();
    try {
      await mongoClient.db(database).collection('devicestatus').insertMany(Array.from({ length: 51 }, (_, i) => ({
        _id: 'binary-' + i, created_at: new Date(Date.UTC(2024, 0, 1) + i).toISOString(),
        device: 'synthetic', diagnostic: { sample: new Binary(Buffer.from([1, 2, 3])) }
      })));
    } finally { await mongoClient.close(); }
    const durable = () => require('../lib/legacy-move/record-postgres').create({ connectionString: recordDb.roleUri });
    const observed = [];
    let store = await durable();
    try {
      const c = controller({ env: loadEnv(), observed, store });
      assert.equal((await c.apply('enroll', V, { hostname: 'durable.example.test', legacyUpstream: 'http://durable.example.test', source: sourceUrl() })).ok, true);
      assert.equal((await c.apply('load', V)).ok, false);
    } finally { await store.close(); }
    fs.rmSync(path.join(scratch, 'out', V), { recursive: true });
    store = await durable();
    try {
      const restarted = controller({ env: loadEnv(), observed, store });
      const status = (await restarted.apply('status', V)).checked.find(row => row.name === 'load');
      assert.equal(status.ok, false);
      assert.equal(status.detail.refused, 56);
      assert.equal(status.detail.first.length, 50);
      assert.equal(status.detail.refusals.length, 56);
      assert.equal(status.detail.refusals.filter(row => row.code === 'BSON_BINARY_UNSUPPORTED').length, 52);
      assert.equal(status.detail.contentSha256, observed[0].digest);
      assert.equal(JSON.stringify(status.detail.refusals).includes('AQID'), false, 'refusal excludes binary bytes');
    } finally { await store.close(); }
  });
});
