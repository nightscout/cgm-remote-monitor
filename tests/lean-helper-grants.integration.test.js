'use strict';
// covers: lib/storage/lean-clinical-layout.js
// covers: lib/storage/devicestatus-sealing.js
// covers: lib/storage/lean-storage-binding.js

// Least privilege for the lean clinical, sealed device-status and storage-key
// helper functions: the catalogues revoke PUBLIC EXECUTE, so only the roles a
// grant names can run them. A lifetime role that could execute one is refused
// (LIFECYCLE_WINDOW_SCHEMA_UNSAFE), and so would be any unrelated login role.
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { Client } = require('pg');
const { run } = require('../lib/migrations/postgres');
const keys = require('../lib/storage/lean-storage-keys');
const binding = require('../lib/storage/lean-storage-binding');
const sealing = require('../lib/storage/devicestatus-sealing');
const { optInSuite } = require('./support/opt-in');

const uri = process.env.NS_TEST_POSTGRES_ADMIN_URI;
const catalogues = {
  entries: require('../migrations/candidates/postgres-entries-lean-v1.json'),
  treatments: require('../migrations/candidates/postgres-treatments-lean-v1.json'),
  devicestatus: require('../migrations/candidates/postgres-devicestatus-socket-order-v1.json')
};

optInSuite(!!uri, 'disposable NS_TEST_POSTGRES_ADMIN_URI')('lean and sealed helper function grants', function () {
  this.timeout(60000);
  const prefix = 'lhg_' + randomBytes(5).toString('hex'), kn = prefix + '_keys';
  const ns = { entries: prefix + '_entries', treatments: prefix + '_treatments', devicestatus: prefix + '_devicestatus' };
  const modes = ['reader', 'serving', 'restore'];
  const role = (domain, mode) => prefix + '_' + domain.slice(0, 2) + '_' + mode;
  const granted = [], outsider = prefix + '_outsider';
  let admin;

  before(async function () {
    assert.match(new URL(uri).pathname, /test/i);
    admin = new Client({ connectionString: uri });
    await admin.connect();
    await run('up', { namespace: kn, catalogue: keys.catalogue, direct: true, connectionString: uri });
    for (const [domain, catalogue] of Object.entries(catalogues)) {
      await run('up', { namespace: ns[domain], storageKeysNamespace: kn, catalogue, direct: true, connectionString: uri });
    }
    await admin.query('CREATE ROLE ' + outsider + ' LOGIN');
    for (const domain of Object.keys(ns)) {
      for (const mode of modes) {
        const who = role(domain, mode);
        await admin.query('CREATE ROLE ' + who + ' LOGIN');
        await admin.query('GRANT USAGE ON SCHEMA ' + ns[domain] + ' TO ' + who);
        const sql = domain === 'devicestatus'
          ? sealing.grants({ namespace: ns[domain], storageKeysNamespace: kn, role: who, mode })
          : binding.grants({ namespace: ns[domain], storageKeysNamespace: kn, domain, role: who, mode });
        for (const statement of sql) await admin.query(statement);
        granted.push(who);
      }
    }
  });
  after(async function () {
    if (!admin) return;
    try {
      for (const schema of [...Object.values(ns), kn]) await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
      for (const who of [...granted, outsider]) {
        await admin.query('DROP OWNED BY ' + who).catch(() => {});
        await admin.query('DROP ROLE IF EXISTS ' + who);
      }
    } finally { await admin.end(); }
  });

  const helpers = () => admin.query(`SELECT p.oid::regprocedure::text AS signature, p.proowner::regrole::text AS owner,
      coalesce((SELECT array_agg(CASE WHEN a.grantee=0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END ORDER BY 1)
        FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE a.privilege_type='EXECUTE'), '{}') AS executors
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname = ANY($1) ORDER BY 1`,
  [[...Object.values(ns), kn]]).then(r => r.rows);

  it('installs helper functions in every lean, sealed and storage-key schema', async function () {
    const rows = await helpers();
    for (const schema of [...Object.values(ns), kn]) {
      assert(rows.some(row => row.signature.startsWith(schema + '.')), 'helpers installed in ' + schema);
    }
    for (const name of ['entries_lean_iso_ms', 'treatments_lean_labels_valid', 'devicestatus_day_of', 'clinical_instant_ms']) {
      assert(rows.some(row => row.signature.includes('.' + name + '(')), name + ' installed');
    }
  });

  it('leaves no helper executable by PUBLIC', async function () {
    const open = (await helpers()).filter(row => row.executors.includes('PUBLIC')).map(row => row.signature);
    assert.deepEqual(open, [], 'helpers executable by PUBLIC');
  });

  it('lets only the owner and the granted roles execute each helper', async function () {
    const allowed = new Set(granted);
    const extra = (await helpers()).flatMap(row => row.executors
      .filter(who => who !== row.owner && !allowed.has(who)).map(who => row.signature + ' -> ' + who));
    assert.deepEqual(extra, [], 'helpers executable outside their grant list');
    const reachable = (await admin.query(`SELECT p.oid::regprocedure::text AS signature FROM pg_proc p
      JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname = ANY($1) AND has_function_privilege($2, p.oid, 'EXECUTE')`,
    [[...Object.values(ns), kn], outsider])).rows.map(row => row.signature);
    assert.deepEqual(reachable, [], 'an unrelated login role executes no helper');
  });
});
