'use strict';

// Round 3, O1: JIT is off on every multitenant serving connection. Every
// serving pool (api, evaluator, evaluator consumer, realtime, realtime owner,
// socket alarm, registry) opens through lib/storage/postgres-connection.js,
// so the default lives there; the read-only statement pool inherits it. A
// caller's own `options` still replaces it.

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { Client } = require('pg');
const connect = require('../lib/storage/postgres-connection');
const scope = require('../lib/storage/tenant-scope');
const { optInSuite } = require('./support/opt-in');

const uri = process.env.NS_TEST_POSTGRES_ADMIN_URI;
const A = '11111111-1111-4111-8111-111111111111';

optInSuite(uri, 'NS_TEST_POSTGRES_ADMIN_URI')('PostgreSQL connections run with JIT off (O1)', function () {
  this.timeout(15000);
  let mode, admin, appURI;
  const role = 'ns_jit_' + randomBytes(6).toString('hex');
  const opened = [];
  before(async function () {
    mode = scope.getTenancyMode(); scope.setTenancyMode('multi');
    admin = new Client({ connectionString: uri }); await admin.connect();
    const password = randomBytes(18).toString('hex');
    await admin.query(`CREATE ROLE ${role} LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${password}'`);
    const u = new URL(uri); u.username = role; u.password = password; appURI = u.toString();
  });
  after(async function () {
    for (const connection of opened) await connection.end();
    if (admin) { await admin.query('DROP ROLE IF EXISTS ' + role); await admin.end(); }
    scope.setTenancyMode(mode);
  });
  async function jit (settings) {
    const connection = await connect({ connectionString: appURI, max: 1, statement_timeout: 5000, ...settings });
    opened.push(connection);
    const main = (await connection.withTenant(A, () => connection.query("SELECT current_setting('jit') AS jit"))).rows[0].jit;
    const read = (await connection.readStatement("SELECT current_setting('jit') AS jit")).rows[0].jit;
    return { main, read };
  }

  for (const application_name of ['nightscout-preview-data', 'nightscout-evaluator-preview', 'nightscout-evaluator-consumer-preview',
    'nightscout-realtime-preview', 'nightscout-realtime-owner', 'nightscout-socket-alarm', 'nightscout-registry']) {
    it(application_name + ': SHOW jit is off on the pool and its read-only pool', async function () {
      assert.deepEqual(await jit({ application_name }), { main: 'off', read: 'off' });
    });
  }

  it('a caller\'s own options replace the default (control)', async function () {
    assert.deepEqual(await jit({ application_name: 'nightscout-jit-control', options: '-c jit=on' }), { main: 'on', read: 'on' });
  });
});
