'use strict';

// covers: lib/server/serve/role-readiness.js, lib/server/serve/role-health.js, lib/cli/commands/healthcheck.js, lib/migrations/deployment-verification.js

// A serving role's start checks are its login and its ledgers (contracts
// C6(1)); forced row-level security and the SECURITY DEFINER rule are verified
// once per deployment (deployment-verification.js), with the expected tables
// replayed from the migration catalogue. Synthetic roles and namespaces in a
// disposable PostgreSQL only.
const assert = require('node:assert/strict');
const { Client } = require('pg');
const { optInSuite } = require('./support/opt-in');
const readiness = require('../lib/server/serve/role-readiness');
const roleHealth = require('../lib/server/serve/role-health');
const healthcheck = require('../lib/cli/commands/healthcheck');
const verification = require('../lib/migrations/deployment-verification');

const uri = process.env.NS_TEST_POSTGRES_ADMIN_URI;
const LIFECYCLE = require('../lib/tenant-lifecycle/native-selection').catalogue();

describe('deployment verification: forced tables come from the migration catalogue', function () {
  it('replays FORCE / NO FORCE in order, qualified by the ledger namespace', function () {
    const tables = verification.forcedTables('synthetic_ns', LIFECYCLE);
    // 0007 turns FORCE off and on again.
    assert.ok(tables.includes('synthetic_ns.tenant_lifecycle_windows'));
    assert.ok(!tables.includes('synthetic_ns.schema_migrations'));
    assert.deepEqual(verification.forcedTables('synthetic_entries', require('../lib/storage/lean-storage-keys').domainCatalogue('entries'), 'synthetic_keys'),
      ['synthetic_entries.entries_rows']);
    assert.deepEqual(verification.forcedTables('synthetic_sealed', require('../lib/server/tenant-socket-order-port').catalogues.devicestatus, 'synthetic_keys'),
      ['synthetic_sealed.devicestatus_days', 'synthetic_sealed.devicestatus_rows', 'synthetic_sealed.tenant_seal_lock']);
  });

  it('serving roles have no isolation endpoint', function () {
    assert.ok(!healthcheck.ENDPOINTS.includes('isolation'));
    assert.equal(roleHealth.PATHS['/healthz/isolation'], undefined);
  });
});

optInSuite(uri, 'NS_TEST_POSTGRES_ADMIN_URI')('role readiness and deployment verification on actual PostgreSQL', function () {
  this.timeout(60000);
  const suffix = String(process.pid);
  const namespace = 'v2_isolation_' + suffix, login = 'v2_serving_' + suffix, password = 'synthetic-' + suffix;
  let admin, config;
  const serving = () => { const u = new URL(uri); u.username = login; u.password = password; return u.toString(); };
  const verify = () => verification.verify(admin, { catalogues: [{ namespace, catalogue: LIFECYCLE }] });

  before(async function () {
    admin = new Client({ connectionString: uri }); await admin.connect();
    await require('../lib/migrations/postgres').run('up', { direct: true, connectionString: uri, namespace, catalogue: LIFECYCLE });
    await admin.query(`CREATE ROLE "${login}" LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${password}'`);
    await admin.query(`GRANT USAGE ON SCHEMA "${namespace}" TO "${login}"; GRANT SELECT ON "${namespace}".schema_migrations TO "${login}"`);
    // vcpool: serving login = secrets login; its ledger = the lifecycle catalogue.
    config = { secretsConnectionString: serving(), activity: { connectionString: serving(), namespace } };
  });
  after(async function () {
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS "${namespace}" CASCADE`).catch(() => {});
      await admin.query(`DROP OWNED BY "${login}"`).catch(() => {});
      await admin.query(`DROP ROLE IF EXISTS "${login}"`).catch(() => {});
      await admin.end();
    }
  });

  it('a migrated namespace and a safe login admit, and the deployment verifies', async function () {
    await readiness.admit(config, 'vcpool');
    assert.ok((await verify()).forced > 0);
  });

  it('a login that can bypass row-level security is refused at start', async function () {
    await admin.query(`ALTER ROLE "${login}" BYPASSRLS`);
    try {
      await assert.rejects(readiness.admit(config, 'vcpool'), error => error.code === 'PLATFORM_SERVING_IDENTITY_UNSAFE' && readiness.keeps(error));
    } finally { await admin.query(`ALTER ROLE "${login}" NOBYPASSRLS`); }
    await readiness.admit(config, 'vcpool');
  });

  it('checks the API display role before it can log in and defers an absent role to the reader', async function () {
    const display = 'v2_display_' + suffix;
    const address = new URL(serving()); address.username = display;
    const api = { connectionString: serving(), tenantSettings: { connectionString: address.toString() } };
    assert.equal(await readiness.identity(api, 'api'), false);
    await admin.query(`CREATE ROLE "${display}" NOLOGIN`);
    try {
      assert.equal(await readiness.identity(api, 'api'), true);
      await admin.query(`GRANT "${login}" TO "${display}"`);
      await assert.rejects(readiness.identity(api, 'api'), { code: 'PLATFORM_SERVING_IDENTITY_UNSAFE' });
    } finally { await admin.query(`DROP ROLE "${display}"`); }
  });

  it('checks the selected API login on its private listener while boot is held', async function () {
    const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-probe-')), socketPath = path.join(dir, 'internal.sock');
    const check = endpoint => healthcheck.probe(null, { socketPath, path: '/healthz/' + endpoint, timeout: 5000 });
    const api = require('../lib/server/serve/preview-api'), originalBoot = api.boot;
    let running;
    try {
      api.boot = async function () {
        assert.equal((await check('live')).status, 200);
        assert.equal((await check('ready')).status, 503, 'boot is still in progress');
        assert.equal((await check('datastore')).status, 200);
        return { app: (req, res) => res.end(), health: () => ({ storageReady: true }) };
      };
      running = await require('../lib/server/serve').start(['api'], { HOSTNAME: '127.0.0.1', PORT: 0 }, null,
        { NS_SERVE_INTERNAL_SOCKET: socketPath }, { preview: { connectionString: serving(), domains: [], namespaces: {}, writeClock: true } });
      assert.equal((await check('ready')).status, 200);
      assert.equal((await check('isolation')).status, 404);
    } finally {
      api.boot = originalBoot;
      try { await running?.stop(); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    }
  });

  it('a tenant-data table with row-level security not forced fails the deployment verification', async function () {
    const table = `"${namespace}".tenant_lifecycle_requests`;
    await admin.query(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`);
    try {
      await assert.rejects(verify(), error => {
        assert.equal(error.code, 'DEPLOYMENT_VERIFICATION_FAILED');
        assert.deepEqual(error.unforced, [namespace + '.tenant_lifecycle_requests']);
        return true;
      });
    } finally { await admin.query(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`); }
    await verify();
  });

  it('a SECURITY DEFINER function of an owner that bypasses row-level security, executable by a login, fails; other unowned objects are ignored', async function () {
    const fn = `"${namespace}".synthetic_definer_${suffix}()`;
    // An extension's functions and views (PUBLIC EXECUTE / SELECT) are not catalogue objects.
    const extension = (await admin.query("SELECT 1 FROM pg_available_extensions WHERE name = 'pg_stat_statements' AND installed_version IS NULL")).rows.length === 1;
    if (extension) await admin.query('CREATE EXTENSION pg_stat_statements');
    try {
      await verify();
      await admin.query(`CREATE FUNCTION ${fn} RETURNS integer LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS 'SELECT 1'`);
      await assert.rejects(verify(), error => error.code === 'DEPLOYMENT_VERIFICATION_FAILED' && error.definers.length === 1 && /synthetic_definer/.test(error.definers[0]));
      await admin.query(`REVOKE EXECUTE ON FUNCTION ${fn} FROM PUBLIC`);
      await verify();
    } finally {
      await admin.query(`DROP FUNCTION IF EXISTS ${fn}`);
      if (extension) await admin.query('DROP EXTENSION pg_stat_statements');
    }
  });
});
