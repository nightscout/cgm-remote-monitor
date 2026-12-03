'use strict';
// covers: lib/migrations/catalogue.js
// covers: lib/migrations/postgres.js

// F3: migrating the previous catalogue (N) to the next (N+1) yields the schema and
// the data a fresh install gives. N is the lean entries layout; N+1 is N plus one
// delta that adds a nullable column (a synthetic change, so no real catalogue
// change is awaited). Two fresh installs are compared: the same migration list
// run from scratch (ledger and data-dependent differences), and an independently
// authored N+1 whose CREATE TABLE has the column inline (a delta that disagrees
// with the layout it changes).
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { Client } = require('pg');
const { ObjectId } = require('mongodb');
const { run } = require('../lib/migrations/postgres');
const { checksum, INSERTION_NAMESPACE, STORAGE_KEYS_NAMESPACE } = require('../lib/migrations/catalogue');
const codec = require('../lib/storage/lean-clinical-codec');
const layout = require('../lib/storage/lean-clinical-layout');
const keys = require('../lib/storage/lean-storage-keys');
const { optInSuite } = require('./support/opt-in');

const docker = args => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const N = keys.domainCatalogue('entries');
const T1 = '11111111-1111-4111-8111-111111111111', T2 = '22222222-2222-4222-8222-222222222222';
const base = Date.UTC(2026, 0, 1);
const seed = { [T1]: [0, 1, 2].map(i => ({ _id: new ObjectId('5f00000000000000000000a' + i), date: base + i * 300000, type: 'sgv', sgv: 100 + i, device: 'synthetic', identifier: 'a' + i })),
  [T2]: [0, 1].map(i => ({ _id: new ObjectId('5f00000000000000000000b' + i), date: base + i * 300000, type: 'mbg', mbg: 90 + i, notes: 'synthetic' })) };

const migration = (name, up) => ({ name, up, checksum: checksum(up) });
const delta = (name, ...sql) => migration(name, sql.map(s => s.replace('@rows', INSERTION_NAMESPACE + '.entries_rows')));
const ADD_COLUMN = delta('0002_entries_synthetic_note', 'ALTER TABLE @rows ADD COLUMN synthetic_note text');
const next = (...extra) => ({ ...N, migrations: [...N.migrations, ...extra] });

// The independently authored N+1: the same 0001 with the column in CREATE TABLE.
function inline () {
  const [first] = N.migrations;
  let hit = 0;
  const up = first.up.map(sql => /^CREATE TABLE /.test(sql) ? (hit++, sql.replace("CHECK (jsonb_typeof(extras)='object')", "synthetic_note text,\n      CHECK (jsonb_typeof(extras)='object')")) : sql);
  assert.equal(hit, 1);
  assert.notEqual(up.join(), first.up.join());
  return { version: 1, migrations: [migration(first.name, up)] };
}

optInSuite(process.env.NS_MIGRATION_DOCKER_TEST === '1', 'NS_MIGRATION_DOCKER_TEST=1')('forward-only migration equals a fresh install (disposable Docker)', function () {
  this.timeout(120000);
  const container = 'ns-forward-migration-' + crypto.randomBytes(8).toString('hex');
  let connectionString, admin, owned = false, sequence = 0;

  before(async function () {
    const password = crypto.randomBytes(24).toString('hex');
    execFileSync('docker', ['run', '--rm', '--name', container, '-d', '-p', '127.0.0.1::5432', '-e', 'POSTGRES_USER=operator',
      '-e', 'POSTGRES_PASSWORD', '-e', 'POSTGRES_DB=migrations', 'postgres:16'], { env: { ...process.env, POSTGRES_PASSWORD: password }, stdio: ['ignore', 'pipe', 'pipe'] });
    owned = true;
    const port = docker(['port', container, '5432/tcp']).split(':').pop();
    connectionString = 'postgres://operator:' + password + '@127.0.0.1:' + port + '/migrations';
    for (let i = 0; ; i++) {
      try { docker(['exec', container, 'pg_isready', '-h', '127.0.0.1', '-U', 'operator', '-d', 'migrations']); break; } catch (error) {
        if (i > 200) throw error;
        await sleep(100);
      }
    }
    admin = new Client({ connectionString });
    await admin.connect();
  });
  after(async function () {
    try { if (admin) await admin.end(); } finally { if (owned) docker(['rm', '-f', '-v', container]); }
  });

  // An installation: its own tenant-key schema and clinical schema.
  const install = () => { const n = ++sequence; return { ns: 'fwd_' + n, kn: 'fwd_' + n + '_keys' }; };
  async function migrate (site, catalogue) {
    await run('up', { namespace: site.ns, storageKeysNamespace: site.kn, catalogue, direct: true, connectionString });
  }
  async function prepare (site) { await run('up', { namespace: site.kn, catalogue: keys.catalogue, direct: true, connectionString }); }
  async function load (site) {
    const f = keys.functions(site.kn);
    for (const [tenant, docs] of Object.entries(seed)) {
      await admin.query('BEGIN');
      try {
        await admin.query("SELECT set_config('app.current_tenant_id',$1,true)", [tenant]);
        await admin.query('SELECT ' + f.ensureTenantKey + '()');
        for (const doc of docs) {
          const row = codec.encode('entries', doc), cols = codec.columns.entries, labels = layout.labels.entries;
          const values = cols.map((col, i) => Object.hasOwn(labels, col) ? f.internLabel + "('" + labels[col] + "',$" + (i + 1) + ')' : '$' + (i + 1));
          await admin.query('INSERT INTO ' + site.ns + '.entries_rows (' + cols.map(c => c === '_id' ? 'object_id' : c).join(',') + ') VALUES (' + values.join(',') + ')',
            cols.map(col => row[col]));
        }
        await admin.query('COMMIT');
      } catch (error) { await admin.query('ROLLBACK'); throw error; }
    }
  }
  const mask = (text, site) => String(text).split(site.kn).join('<keys>').split(site.ns).join('<ns>');

  // Everything an install owns, with the schema names masked so two installs compare.
  async function observe (site) {
    const q = async (sql, params) => (await admin.query(sql, params)).rows;
    const ns = [site.ns, site.kn];
    const out = { ledger: {}, columns: [], order: [], indexes: [], constraints: [], policies: [], functions: [], views: [], triggers: [], rows: [], tenants: [], docs: [] };
    for (const s of ns) out.ledger[mask(s, site)] = (await q('SELECT name, checksum FROM ' + s + '.schema_migrations ORDER BY name')).map(r => r.name + ':' + r.checksum);
    const cat = sql => q(sql, [ns]);
    out.columns = (await cat(`SELECT c.relnamespace::regnamespace::text||'.'||c.relname||'.'||a.attname||' '||format_type(a.atttypid,a.atttypmod)||' '||a.attnotnull::text||' '||coalesce(pg_get_expr(d.adbin,d.adrelid),'')||' '||a.attidentity::text||a.attgenerated::text AS v
      FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
      WHERE c.relnamespace::regnamespace::text=ANY($1) AND c.relkind IN ('r','v') AND a.attnum>0 AND NOT a.attisdropped`)).map(r => mask(r.v, site)).sort();
    out.order = (await cat(`SELECT c.relname||'.'||a.attname AS v FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid
      WHERE c.relnamespace::regnamespace::text=ANY($1) AND c.relkind='r' AND a.attnum>0 AND NOT a.attisdropped ORDER BY c.relname, a.attnum`)).map(r => r.v);
    out.indexes = (await cat('SELECT pg_get_indexdef(indexrelid) AS v FROM pg_index i JOIN pg_class c ON c.oid=i.indrelid WHERE c.relnamespace::regnamespace::text=ANY($1)')).map(r => mask(r.v, site)).sort();
    out.constraints = (await cat(`SELECT conrelid::regclass::text||' '||conname||' '||pg_get_constraintdef(oid) AS v FROM pg_constraint WHERE connamespace::regnamespace::text=ANY($1)`)).map(r => mask(r.v, site)).sort();
    out.policies = (await cat(`SELECT schemaname||'.'||tablename||' '||policyname||' '||cmd::text||' '||coalesce(qual,'')||' '||coalesce(with_check,'') AS v FROM pg_policies WHERE schemaname=ANY($1)`)).map(r => mask(r.v, site)).sort();
    out.functions = (await cat(`SELECT pg_get_functiondef(p.oid) AS v FROM pg_proc p WHERE p.pronamespace::regnamespace::text=ANY($1)`)).map(r => mask(r.v, site)).sort();
    out.views = (await cat(`SELECT c.relname||' '||pg_get_viewdef(c.oid) AS v FROM pg_class c WHERE c.relkind='v' AND c.relnamespace::regnamespace::text=ANY($1)`)).map(r => mask(r.v, site)).sort();
    out.triggers = (await cat(`SELECT pg_get_triggerdef(t.oid) AS v FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid WHERE NOT t.tgisinternal AND c.relnamespace::regnamespace::text=ANY($1)`)).map(r => mask(r.v, site)).sort();
    out.rows = (await q('SELECT * FROM ' + site.ns + '.entries_rows ORDER BY tenant, object_id')).map(r => JSON.stringify(r, (k, v) => typeof v === 'bigint' ? String(v) : v));
    out.tenants = (await q('SELECT tenant_id, tenant_key FROM ' + site.kn + '.storage_tenant_keys ORDER BY tenant_key')).map(r => JSON.stringify(r));
    // The logical documents through the view (the operator login bypasses row security, so every tenant is read).
    out.docs = (await q('SELECT doc::text AS v FROM ' + site.ns + '.entries ORDER BY "_id"')).map(r => r.v);
    return out;
  }
  // Names the differing parts of two observations; `ledger` is excluded when the lists differ by design.
  function differences (a, b, { ledger = true } = {}) {
    return Object.keys(a).filter(k => (k !== 'ledger' || ledger) && JSON.stringify(a[k]) !== JSON.stringify(b[k]));
  }

  // N installed and seeded, then moved to N+1.
  async function migrated (list) {
    const site = install();
    await prepare(site);
    await migrate(site, N);
    await load(site);
    await migrate(site, list);
    return observe(site);
  }
  async function fresh (list) {
    const site = install();
    await prepare(site);
    await migrate(site, list);
    await load(site);
    return observe(site);
  }

  it('matches both fresh installs after a nullable-column delta', async function () {
    const list = next(ADD_COLUMN);
    const m = await migrated(list);
    assert.ok(m.columns.some(c => c.includes('synthetic_note text')), 'the delta ran');
    assert.ok(m.rows.length === 5 && m.docs.length === 5, 'seed present: ' + m.rows.length + ' rows, ' + m.docs.length + ' docs');
    assert.deepEqual(differences(m, await fresh(list)), []);
    assert.deepEqual(m.ledger['<ns>'].length, 2);
    const independent = await fresh(inline());
    assert.deepEqual(differences(m, independent, { ledger: false }), []);
  });

  it('control: a delta that drops an index the fresh layout has turns red', async function () {
    const dropped = await migrated(next(ADD_COLUMN, delta('0003_drop_time_index', 'DROP INDEX ' + INSERTION_NAMESPACE + '.entries_tenant_history')));
    const independent = await fresh(inline());
    assert.ok(differences(dropped, independent, { ledger: false }).includes('indexes'));
  });

  it('control: a delta that drops a column the fresh layout has turns red', async function () {
    const dropped = await migrated(next(ADD_COLUMN, delta('0003_drop_column', 'ALTER TABLE @rows DROP COLUMN synthetic_note')));
    const independent = await fresh(inline());
    assert.ok(differences(dropped, independent, { ledger: false }).includes('columns'));
  });

  it('control: a delta that rewrites a stored value turns the row compare red', async function () {
    const list = next(ADD_COLUMN, delta('0003_rewrite_value', 'UPDATE @rows SET synthetic_note = \'rewritten\''));
    const m = await migrated(list);
    const f = await fresh(list);
    assert.ok(differences(m, f).includes('rows'));
  });

  it('control: a delta naming the storage-keys schema through its token installs and compares', async function () {
    const view = delta('0003_keys_view', 'CREATE VIEW ' + INSERTION_NAMESPACE + '.key_map AS SELECT tenant_key FROM ' + STORAGE_KEYS_NAMESPACE + '.storage_tenant_keys');
    const list = next(ADD_COLUMN, view);
    assert.deepEqual(differences(await migrated(list), await fresh(list)), []);
  });
});
