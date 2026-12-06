'use strict';
// covers: lib/storage/lean-label-keys.js, lib/storage/lean-clinical-write.js
// R5-Q A3: a lean write resolves label keys from the tenant's in-process map (keyed by the lifecycle
// generation) and runs the binding statement only for an unseen label.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { randomBytes } = require('node:crypto');
const { Client } = require('pg');
const createWrite = require('../lib/storage/postgres-entries-write');
const connect = require('../lib/storage/postgres-connection');
const scope = require('../lib/storage/tenant-scope');
const keys = require('../lib/storage/lean-storage-keys');
const layout = require('../lib/storage/lean-clinical-layout');
const labelKeys = require('../lib/storage/lean-label-keys');
const { run } = require('../lib/migrations/postgres');
const { optInSuite } = require('./support/opt-in');
const uri = process.env.NS_TEST_POSTGRES_ADMIN_URI;
const A = '11111111-1111-4111-8111-111111111111';
const BINDING = /binding AS MATERIALIZED/;
optInSuite(!!uri, 'NS_TEST_POSTGRES_ADMIN_URI')('lean label keys held per tenant', function () {
  this.timeout(30000);
  const ns = 'lean_label_' + randomBytes(6).toString('hex'), kn = ns + '_keys', clockNs = ns + '_clock', role = ns + '_app';
  let admin, conn, clock, previousMode, bindings = [], generation = '1';
  const tx = (tenant, work) => scope.withTenant(tenant, () => clock.transaction(work));
  const portFor = (domain, map) => createWrite({ connection: clock, table: ns + '.' + domain, windowDomain: domain,
    lean: { namespace: ns, storageKeysNamespace: kn, ...(map ? { labelKeys: map } : {}) } });
  const newMap = () => labelKeys.create({ generation: () => generation });
  let seq = 0;
  const treatment = (extra = {}) => ({ _id: require('mongodb').ObjectId.createFromTime(++seq + 1000), eventType: 'Temp Basal', enteredBy: 'synthetic',
    created_at: new Date(1700000000000 + seq * 60000).toISOString(), duration: 30, absolute: 0.5, ...extra });
  const entry = (extra = {}) => ({ _id: require('mongodb').ObjectId.createFromTime(++seq + 1000), type: 'sgv', sgv: 100, device: 'synthetic-cgm',
    date: 1700000000000 + seq * 300000, dateString: new Date(1700000000000 + seq * 300000).toISOString(), ...extra });

  before(async function () {
    assert.match(new URL(uri).pathname, /test/i);
    previousMode = scope.getTenancyMode(); scope.setTenancyMode('multi');
    admin = new Client({ connectionString: uri }); await admin.connect();
    await run('up', { namespace: kn, catalogue: keys.catalogue, direct: true, connectionString: uri });
    await run('up', { namespace: clockNs, catalogue: require('../migrations/candidates/postgres-write-clock-v1.json'), direct: true, connectionString: uri });
    await admin.query('CREATE SCHEMA ' + ns);
    const pw = randomBytes(18).toString('hex');
    await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${pw}'`);
    for (const sql of keys.grants({ namespace: kn, role, mode: 'writer' })) await admin.query(sql);
    await admin.query('GRANT USAGE ON SCHEMA ' + ns + ',' + clockNs + ' TO ' + role);
    await admin.query('GRANT SELECT,UPDATE(last_stamp,last_delete_stamp) ON ' + clockNs + '.tenant_write_clock TO ' + role);
    await admin.query('INSERT INTO ' + clockNs + '.tenant_write_clock (tenant_id,last_stamp) VALUES($1,$2)', [A, Date.now()]);
    for (const domain of ['entries', 'treatments']) {
      for (const sql of layout.build({ domain, namespace: ns, storageKeysNamespace: kn })) await admin.query(sql);
      const cols = require('../lib/storage/lean-clinical-codec').columns[domain].filter(c => c !== '_id');
      await admin.query('GRANT SELECT ON ' + ns + '.' + domain + ' TO ' + role);
      await admin.query(`GRANT SELECT, DELETE, INSERT(tenant,object_id,${cols}), UPDATE(${cols}) ON ${ns}.${domain}_rows TO ${role}`);
    }
    await admin.query('GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ' + ns + ' TO ' + role);
    const u = new URL(uri); u.username = role; u.password = pw;
    conn = await connect({ connectionString: u.toString(), max: 3 });
    // The counting wrapper: every statement the write issues passes through it.
    const counted = Object.assign({}, conn, { query: (text, values) => { if (BINDING.test(text)) bindings.push(JSON.parse(values[0])); return conn.query(text, values); } });
    clock = require('../lib/storage/postgres-write-clock')(counted, clockNs);
  });
  after(async function () {
    if (conn) await conn.end();
    if (admin) { try {
      for (const s of [ns, kn, clockNs]) await admin.query('DROP SCHEMA IF EXISTS ' + s + ' CASCADE');
      await admin.query('DROP ROLE IF EXISTS ' + role);
    } finally { await admin.end(); } }
    scope.setTenancyMode(previousMode);
  });
  beforeEach(() => { bindings = []; });

  for (const [domain, make] of [['treatments', treatment], ['entries', entry]]) {
    it('effect: ' + domain + ' known labels run no binding statement, a new label is interned once', async function () {
      const map = newMap(), port = portFor(domain, map);
      const second = domain === 'treatments' ? { eventType: 'Meal Bolus' } : { device: 'other-cgm' };
      await tx(A, () => port.insertOne(make()));
      assert.equal(bindings.length, 1, 'the first write interns its labels');
      bindings = [];
      for (let i = 0; i < 5; i++) await tx(A, () => port.insertOne(make()));
      assert.equal(bindings.length, 0, 'KNOWN_LABELS_MUST_NOT_RUN_THE_BINDING_STATEMENT');
      await tx(A, () => port.insertOne(make(second)));
      assert.equal(bindings.length, 1);
      assert.equal(bindings[0].length, 1, 'only the unseen label is interned');
      bindings = [];
      await tx(A, () => port.insertOne(make(second)));
      assert.equal(bindings.length, 0);
      // The control: no map, every write asks the database.
      const plain = portFor(domain);
      await tx(A, () => plain.insertOne(make())); await tx(A, () => plain.insertOne(make()));
      assert.equal(bindings.length, 2);
    });
  }

  it('equivalence: the stored label keys are the keys intern_storage_label issues', async function () {
    const map = newMap();
    await tx(A, () => portFor('treatments', map).insertOne(treatment({ eventType: 'Equivalence A' })));
    await tx(A, () => portFor('treatments', map).insertOne(treatment({ eventType: 'Equivalence A' }))); // from the map
    const fn = keys.functions(kn);
    const stored = (await admin.query('SELECT l.kind,l.value,l.label_key FROM ' + kn + '.storage_labels l WHERE l.tenant_id=$1', [A])).rows;
    for (const [col, kind] of Object.entries(layout.labels.treatments)) {
      const used = (await admin.query('SELECT DISTINCT ' + col + ' AS k FROM ' + ns + '.treatments_rows WHERE ' + col + ' IS NOT NULL')).rows.map(r => r.k);
      for (const k of used) assert(stored.some(l => l.label_key === k && l.kind === kind), 'ROW_KEY_IS_AN_ISSUED_KEY ' + col);
    }
    const eq = stored.find(l => l.value === 'Equivalence A');
    const again = await tx(A, async () => (await clock.query('SELECT ' + fn.internLabel + '($1,$2) AS id', [eq.kind, eq.value])).rows[0].id);
    assert.equal(again, eq.label_key);
    const docs = await tx(A, async () => (await clock.query("SELECT doc->>'eventType' AS e FROM " + ns + ".treatments WHERE doc->>'eventType'='Equivalence A'")).rows);
    assert.equal(docs.length, 2);
  });

  it('a transaction that rolls back remembers nothing', async function () {
    const map = newMap(), port = portFor('treatments', map);
    await assert.rejects(tx(A, async () => { await port.insertOne(treatment({ eventType: 'Rolled Back' })); throw new Error('ROLLBACK_SYNTHETIC'); }), /ROLLBACK_SYNTHETIC/);
    bindings = [];
    await tx(A, () => port.insertOne(treatment({ eventType: 'Rolled Back' })));
    assert.equal(bindings.length, 1, 'the label is interned again after the rollback');
  });

  // Review B1 (round 5): the v1 batch path refuses a taken _id inside its savepoint and commits the
  // rest of the transaction. The label the refused entry interned was rolled back with the savepoint,
  // so it must not be remembered: a held dangling key is refused by the RLS label check (42501).
  it('a label interned inside a rolled-back savepoint of a committed transaction is not remembered', async function () {
    const map = newMap(), port = portFor('entries', map);
    const first = entry({ device: 'savepoint-cgm' }), taken = first._id; // insertOne removes _id from the document
    await tx(A, () => port.insertOne(first));
    await tx(A, async () => {
      await assert.rejects(port.insertOne(entry({ _id: taken, device: 'savepoint-refused' })), error => error.code === 11000);
      await port.insertOne(entry({ device: 'savepoint-cgm' }));
    });
    // Red before the fix: 42501, new row violates row-level security policy for table "entries_rows".
    await tx(A, () => port.insertOne(entry({ device: 'savepoint-refused' })));
    const stored = await tx(A, async () => (await clock.query('SELECT count(*)::int AS n FROM ' + ns + ".entries WHERE doc->>'device'='savepoint-refused'")).rows[0].n);
    assert.equal(stored, 1);
  });

  it('the held map is bounded: past the limit it starts again (review S4)', function () {
    const map = newMap(), view = map.view(), limit = 1000;
    for (let i = 0; i < limit; i++) map.remember(view, new Map([[JSON.stringify(['device', 'bound-' + i]), i + 1]]));
    assert.equal(view.labels.size, limit);
    map.remember(view, new Map([[JSON.stringify(['device', 'bound-over']), limit + 1]]));
    assert.equal(view.labels.size, 1, 'LABEL_MAP_MUST_STAY_BOUNDED');
  });

  // The api's reader holds no tenant: `home` returns the bound tenant's registry record.
  it('with a home reader each tenant keeps its own map, and a commit remembers only into the map it read', function () {
    const homes = { a: {}, b: {} }; let bound = 'a';
    const map = labelKeys.create({ generation: () => generation, home: () => { if (!bound) throw new Error('UNBOUND_SYNTHETIC'); return homes[bound]; } });
    const a = map.view(); map.remember(a, new Map([['x', 1]]));
    bound = 'b';
    const b = map.view();
    assert.notEqual(a, b); assert.equal(b.labels.size, 0, 'TENANT_B_MUST_NOT_READ_TENANT_A_KEYS'); assert.equal(b.tenantKey, false);
    map.remember(a, new Map([['y', 2]])); // tenant a's commit lands while b is bound
    assert.equal(homes.a.labelKeys.labels.get('y'), 2); assert.equal(b.labels.has('y'), false, 'A_COMMIT_REMEMBERS_ONLY_INTO_ITS_OWN_MAP');
    homes.a = {}; // the record was dropped and read again: the old view is no longer its map
    map.remember(a, new Map([['z', 3]]));
    bound = 'a'; assert.equal(map.view().labels.size, 0, 'A_DROPPED_RECORD_STARTS_EMPTY');
    bound = undefined; assert.equal(map.view(), null, 'NO_TENANT_HOME_ASKS_THE_DATABASE');
    bound = 'c'; assert.equal(map.view(), null);
  });

  describe('restore: a stale cached key is never written', function () {
    // A restore re-issues the tenant's label keys and moves its lifecycle generation. The synthetic
    // restore: erase the dictionary, shift the key sequence, move the generation, as lifecycle does.
    async function restoreTenant () {
      await admin.query('DELETE FROM ' + ns + '.treatments_rows WHERE tenant=(SELECT tenant_key FROM ' + kn + '.storage_tenant_keys WHERE tenant_id=$1)', [A]);
      await admin.query('DELETE FROM ' + ns + '.entries_rows WHERE tenant=(SELECT tenant_key FROM ' + kn + '.storage_tenant_keys WHERE tenant_id=$1)', [A]);
      await admin.query('DELETE FROM ' + kn + '.storage_labels WHERE tenant_id=$1', [A]);
      await admin.query('DELETE FROM ' + kn + '.storage_tenant_keys WHERE tenant_id=$1', [A]);
      await admin.query('INSERT INTO ' + kn + '.storage_tenant_keys(tenant_id) VALUES(gen_random_uuid())'); // shift the tenant key
      generation = String(Number(generation) + 1);
    }
    async function scenario (labels) {
      const port = portFor('treatments', labels);
      await tx(A, () => port.insertOne(treatment({ eventType: 'Restore Probe' })));
      await tx(A, () => port.insertOne(treatment({ eventType: 'Restore Probe' }))); // held
      await restoreTenant();
      await tx(A, () => port.insertOne(treatment({ eventType: 'Restore Probe' })));
      const rows = await tx(A, async () => (await clock.query("SELECT doc->>'eventType' AS e FROM " + ns + '.treatments')).rows);
      assert.deepEqual(rows.map(r => r.e), ['Restore Probe'], 'STALE_LABEL_KEY_MUST_NOT_BE_WRITTEN_AFTER_A_RESTORE');
    }
    it('after a generation change the map is dropped and the label is interned afresh', async function () {
      await scenario(newMap());
    });
    it('control: with the generation check removed a stale key is written (red), then the check is restored', async function () {
      const file = require.resolve('../lib/storage/lean-label-keys'), source = fs.readFileSync(file, 'utf8');
      const needle = 'if (!kept.labelKeys || kept.labelKeys.generation !== current) kept.labelKeys ='; assert(source.includes(needle));
      const module = { exports: {} };
      vm.runInThisContext('(function(require,module,exports){' + source.replace(needle, 'if (!kept.labelKeys) kept.labelKeys =') + '\n})', { filename: file })(createRequire(file), module, module.exports);
      generation = '10';
      await assert.rejects(scenario(module.exports.create({ generation: () => generation })), error => { console.log('      red because: ' + String(error.message).split('\n')[0].slice(0, 160)); return true; });
      generation = '20';
      await scenario(newMap());
    });
  });
});
