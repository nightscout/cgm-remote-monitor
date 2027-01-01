'use strict';

// Admin's history loader with NS_MIGRATION_LOADER unset (C6(3): the load is
// admin's child and writes as the migration login): core's `nightscout load`
// from this installation, its target the controller's own connection and the
// evaluator's pending row. An explicit NS_MIGRATION_LOADER wins and runs with the
// environment as it is. Replaces nightscout-deploy load-as-migration.js.
// covers: lib/legacy-move/index.js, lib/legacy-move/tools.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const move = require('../lib/legacy-move');

const MIGRATION = 'postgres://ns_migration:synthetic@127.0.0.1:1/nightscout';
const config = (extra = {}) => ({ loader: [], connectionString: MIGRATION, activity: { pending: { consumer: 'evaluator-compose-demo-completed' } }, ...extra });

describe('legacy move: the default loader runs as the migration login', function () {
  this.timeout(20000);

  it('unset: nightscout load from this installation, targeting the migration connection and the evaluator pending row', function () {
    const { loader, loadEnv } = move.loaderOf(config());
    assert.deepEqual(loader, [process.execPath, path.resolve(__dirname, '../bin/nightscout.js'), 'load']);
    const env = loadEnv({ PATH: '/bin' });
    assert.equal(env.NS_LOAD_TARGET_PG, MIGRATION);
    assert.deepEqual(JSON.parse(env.NS_LOAD_EVALUATOR), { consumer: 'evaluator-compose-demo-completed' });
    assert.equal(env.PATH, '/bin');
    // The deployment's admin settings yield the same pending consumer.
    const settings = require('../lib/server/serve/deployment-settings');
    const value = settings.configuration('admin', { NS_MIGRATION_PG: MIGRATION, NS_MIGRATION_MULTITENANT_URL: 'http://api.internal:8080', ADMIN_PORT: '9443', NS_SECRETS_DIR: '/run/ns-config' });
    assert.deepEqual(value.migration.loader, []);
    assert.equal(value.migration.activity.pending.consumer, 'evaluator-compose-demo-completed');
  });

  it('an explicit NS_LOAD_EVALUATOR wins; without a migration connection the target stays unset', function () {
    assert.equal(move.loaderOf(config()).loadEnv({ NS_LOAD_EVALUATOR: '{}' }).NS_LOAD_EVALUATOR, '{}');
    assert.equal(move.loaderOf(config({ connectionString: undefined })).loadEnv({}).NS_LOAD_TARGET_PG, undefined);
  });

  it('an explicit NS_MIGRATION_LOADER wins and its environment is unchanged', function () {
    const { loader, loadEnv } = move.loaderOf(config({ loader: ['/opt/provider/loader', '--flag'] }));
    assert.deepEqual(loader, ['/opt/provider/loader', '--flag']);
    const base = { PATH: '/bin' };
    assert.deepEqual(loadEnv(base), base);
  });

  it('the controller\'s load runs the real `nightscout load` and stores its receipt (no data source: its own refusal)', async function () {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-loader-default-'));
    try {
      const tenant = randomUUID();
      const tools = require('../lib/legacy-move/tools').create({ ...move.loaderOf(config({ connectionString: undefined })), comparator: [],
        credentialsDir: dir, outputDir: path.join(dir, 'out'), timeoutMs: 15000, env: { PATH: process.env.PATH } });
      const receipt = await tools.load({ tenant, source: 'http://legacy.invalid' });
      assert.equal(receipt.verb, 'load');
      assert.equal(receipt.tenant, tenant);
      assert.equal(receipt.ok, false);
      // Not the unconfigured-tool refusal: the command ran and answered for itself.
      assert.ok(!JSON.stringify(receipt).includes('MIGRATION_TOOL_UNCONFIGURED'), JSON.stringify(receipt));
      assert.ok(!JSON.stringify(receipt).includes('MIGRATION_TOOL_NO_RECEIPT'), JSON.stringify(receipt));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
