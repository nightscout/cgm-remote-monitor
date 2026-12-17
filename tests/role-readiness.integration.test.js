'use strict';

// covers: lib/server/serve/role-readiness.js, lib/server/serve/role-health.js, lib/cli/commands/healthcheck.js

// A serving role's start checks are its login and its ledger (contracts C6(1)).
// Grants are the baseline's (0008_grants.sql), tested by the privilege tests.
// Logins in a disposable PostgreSQL only.
const assert = require('node:assert/strict');
const { optInSuite } = require('./support/opt-in');
const readiness = require('../lib/server/serve/role-readiness');
const roleHealth = require('../lib/server/serve/role-health');
const healthcheck = require('../lib/cli/commands/healthcheck');
const baseline = require('./support/postgres-baseline');

const uri = process.env.NS_TEST_POSTGRES_ADMIN_URI;
describe('serving roles', function () {
  it('serving roles have no isolation endpoint', function () {
    assert.ok(!healthcheck.ENDPOINTS.includes('isolation'));
    assert.equal(roleHealth.PATHS['/healthz/isolation'], undefined);
  });
});

optInSuite(uri, 'NS_TEST_POSTGRES_ADMIN_URI')('role readiness on actual PostgreSQL', function () {
  this.timeout(60000);
  const suffix = String(process.pid);
  let lab, admin, config, servingUrl;
  const serving = () => servingUrl;

  before(async function () {
    lab = await baseline.open(); admin = lab.admin;
    servingUrl = await lab.login('api');
    // vcpool: serving login = secrets login; its ledger is the activity login's.
    config = { secretsConnectionString: serving(), activity: { connectionString: serving() } };
  });
  after(async function () { if (lab) await lab.close(); });

  it('a migrated database and a safe login admit', async function () {
    await readiness.admit(config, 'vcpool');
  });

  it('a login that can bypass row-level security is refused at start', async function () {
    const unsafe = await lab.login('api'), role = decodeURIComponent(new URL(unsafe).username);
    await admin.query(`ALTER ROLE "${role}" BYPASSRLS`);
    await assert.rejects(readiness.admit({ secretsConnectionString: unsafe, activity: { connectionString: unsafe } }, 'vcpool'),
      error => error.code === 'PLATFORM_SERVING_IDENTITY_UNSAFE' && readiness.keeps(error));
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
      await admin.query(`ALTER ROLE "${display}" BYPASSRLS`);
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
        { NS_SERVE_INTERNAL_SOCKET: socketPath }, { preview: { connectionString: serving(), domains: [], writeClock: true } });
      assert.equal((await check('ready')).status, 200);
      assert.equal((await check('isolation')).status, 404);
    } finally {
      api.boot = originalBoot;
      try { await running?.stop(); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    }
  });
});
