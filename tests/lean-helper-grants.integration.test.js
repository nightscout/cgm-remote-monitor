'use strict';
// covers: lib/storage/lean-clinical-layout.js
// covers: lib/storage/devicestatus-sealing.js

// Least privilege for the lean clinical, sealed device-status and storage-key helper functions of the baseline
// (migrations/postgres/0008_grants.sql): PUBLIC EXECUTE is revoked, so only the group roles a grant names can run
// them. A lifetime role that could execute one is refused (LIFECYCLE_WINDOW_SCHEMA_UNSAFE), and so would be any
// unrelated login role.
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const baseline = require('./support/postgres-baseline');
const { optInSuite } = require('./support/opt-in');

const uri = process.env.NS_TEST_POSTGRES_ADMIN_URI;

optInSuite(!!uri, 'NS_TEST_POSTGRES_ADMIN_URI')('lean and sealed helper function grants', function () {
  this.timeout(60000);
  const outsider = 'nstest_outsider_' + randomBytes(5).toString('hex');
  let lab, admin;

  before(async function () {
    lab = await baseline.open();
    admin = lab.admin;
    // A login in no group role. Roles are cluster-wide: dropped in after().
    await admin.query('CREATE ROLE "' + outsider + '" LOGIN NOSUPERUSER');
  });
  after(async function () {
    try { if (admin) await admin.query('DROP ROLE IF EXISTS "' + outsider + '"'); } finally { if (lab) await lab.close(); }
  });

  const helpers = () => admin.query(`SELECT p.oid::regprocedure::text AS signature,
      coalesce((SELECT array_agg(CASE WHEN a.grantee=0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END ORDER BY 1)
        FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE a.privilege_type='EXECUTE'), '{}') AS executors
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname = 'nightscout' ORDER BY 1`).then(r => r.rows);

  it('installs the lean, sealed and storage-key helper functions', async function () {
    const rows = await helpers();
    for (const name of ['entries_lean_iso_ms', 'treatments_lean_labels_valid', 'devicestatus_day_of', 'clinical_instant_ms', 'ensure_storage_tenant_key']) {
      assert(rows.some(row => row.signature.includes('.' + name + '(')), name + ' installed');
    }
  });

  it('leaves no helper executable by PUBLIC', async function () {
    const open = (await helpers()).filter(row => row.executors.includes('PUBLIC')).map(row => row.signature);
    assert.deepEqual(open, [], 'helpers executable by PUBLIC');
  });

  it('lets an unrelated login role execute no helper', async function () {
    const reachable = (await admin.query(`SELECT p.oid::regprocedure::text AS signature FROM pg_proc p
      JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname = 'nightscout' AND has_function_privilege($1, p.oid, 'EXECUTE')`,
    [outsider])).rows.map(row => row.signature);
    assert.deepEqual(reachable, [], 'an unrelated login role executes no helper');
  });
});
