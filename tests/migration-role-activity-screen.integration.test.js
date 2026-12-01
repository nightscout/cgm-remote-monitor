'use strict';

// Round 3, O7 (maintainer, package A): the legacy move's migration role takes
// the maintenance-window operator grants with the deployment's native
// selection bound but without the recommission control, because the move
// never recommissions. The controller opens the activity store with the
// operator capability (lib/legacy-move/index.js), and the activity screen
// (lib/tenant-activity/readiness.js) refuses an operator that may also update
// deletion_request_id and paused_before_deletion (ACTIVITY_STORE_UNSAFE):
// lane DB had to leave the native selection out to start the controller.
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { Client } = require('pg');
const { run } = require('../lib/migrations/postgres');
const scope = require('../lib/storage/tenant-scope');
const nativeSelection = require('../lib/tenant-lifecycle/native-selection');
const { operatorGrants } = require('../lib/tenant-lifecycle/maintenance-window');
const { optInSuite } = require('./support/opt-in');

const uri = process.env.NS_TEST_POSTGRES_ADMIN_URI;

optInSuite(!!uri, 'NS_TEST_POSTGRES_ADMIN_URI')('migration role grants pass the operator activity screen (O7)', function () {
  this.timeout(60000);
  const id = randomBytes(5).toString('hex');
  const namespace = 'o7_control_' + id;
  const selection = nativeSelection.create({ namespace: 'o7_checkpoint_' + id, lifecycleNamespace: namespace, consumer: 'evaluator-o7' });
  let admin, mode;
  const roles = [];
  before(async function () {
    mode = scope.getTenancyMode(); scope.setTenancyMode('multi');
    admin = new Client({ connectionString: uri }); await admin.connect();
    await run('up', { direct: true, connectionString: uri, namespace, catalogue: nativeSelection.catalogue(selection) });
  });
  after(async function () {
    if (admin) {
      await admin.query('DROP SCHEMA IF EXISTS ' + namespace + ' CASCADE');
      for (const role of roles) await admin.query('DROP ROLE IF EXISTS ' + role);
      await admin.end();
    }
    scope.setTenancyMode(mode);
  });
  async function migrationRole (grantOptions) {
    const role = 'o7_mig_' + id + '_' + roles.length, password = randomBytes(18).toString('hex');
    roles.push(role);
    await admin.query(`CREATE ROLE ${role} LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${password}'`);
    for (const sql of [...require('../lib/tenant-activity/postgres').grants({ namespace, operator: role }),
      ...operatorGrants({ namespace, role, nativeSelection: selection, ...grantOptions })]) await admin.query(sql);
    const u = new URL(uri); u.username = role; u.password = password;
    return u.toString();
  }
  async function opens (connectionString) {
    const store = await require('../lib/tenant-activity/postgres').create({ connectionString, namespace, capability: 'operator',
      applicationName: 'nightscout-admin-migration-activity' });
    await store.close();
    return true;
  }

  it('the move\'s grants (native selection bound, recommission: false) open the operator activity store', async function () {
    assert.equal(await opens(await migrationRole({ recommission: false })), true);
  });
  it('control: with the recommission control the screen refuses the operator, ACTIVITY_STORE_UNSAFE', async function () {
    await assert.rejects(opens(await migrationRole({})), { code: 'ACTIVITY_STORE_UNSAFE' });
  });
  it('recommission: false leaves out only the recommission control', function () {
    const role = 'o7_shape';
    const narrow = operatorGrants({ namespace, role, nativeSelection: selection, recommission: false });
    // C6(3) (2026-12-01, FIX-LMGEN option B): the window's grants plus the recommission readiness grants.
    assert.deepEqual(narrow, [...operatorGrants({ namespace, role }), ...require('../lib/tenant-lifecycle/recommission-readiness').operatorGrants({ namespace, role })]);
    assert(!narrow.some(sql => /deletion_request_id|paused_before_deletion/.test(sql)));
    assert(operatorGrants({ namespace, role, nativeSelection: selection }).some(sql => /deletion_request_id/.test(sql)));
    assert.throws(() => operatorGrants({ namespace, role, recommission: 'no' }), /LIFECYCLE_RECOMMISSION_GRANTS_INVALID/);
  });
});
