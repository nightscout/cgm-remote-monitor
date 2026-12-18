'use strict';

// The ui role's registry reader on actual PostgreSQL (moved from nightscout-deploy
// bindings/compose/multitenant/ui-registry.integration.test.js): a login in
// nightscout_ui reads the registry through its lookup functions only; a new alias
// renders while running; private, unknown and conflicting selectors and a
// bypassing login fail closed; the shipping command closes its connection on
// SIGTERM. Synthetic tenants and hosts only.
// covers: lib/server/serve/ui-registry.js, lib/server/serve/ui.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const request = require('supertest');
const { optInSuite } = require('./support/opt-in');
const baseline = require('./support/postgres-baseline');
const ui = require('../lib/server/serve/ui');
const uiRegistry = require('../lib/server/serve/ui-registry');

const BIN = path.resolve(__dirname, '../bin/nightscout.js');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function wait (check) { const deadline = Date.now() + 10000; while (Date.now() < deadline) { const value = await check(); if (value) return value; await sleep(25); } throw new Error('UI_NATIVE_WAIT_EXPIRED'); }

optInSuite(!!process.env.NS_TEST_POSTGRES_ADMIN_URI, 'NS_TEST_POSTGRES_ADMIN_URI')('ui role registry reader on actual PostgreSQL', function () {
  this.timeout(60000);
  let lab, scratch;
  before(async function () { lab = await baseline.open(); scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-ui-registry-')); });
  after(async function () { if (lab) await lab.close(); if (scratch) fs.rmSync(scratch, { recursive: true, force: true }); });

  it('UI_REGISTRY_NATIVE: new exact aliases render while running; private/unknown selectors, and a bypassing login fail closed', async function () {
    const { Client } = require('pg');
    const admin = lab.admin;
    let reader, connection, child, output = '';
    const A = randomUUID(), B = randomUUID();
    const config = { version: 2, registry: { connectionEnv: 'UI_NATIVE_PG', maxTenants: 2, refreshMs: 250 }, theme: 'modern' };
    const source = { UI_NATIVE_PG: await lab.login('ui'), TRUST_PROXY: 'false' };
    const login = lab.roleOf(source.UI_NATIVE_PG), password = decodeURIComponent(new URL(source.UI_NATIVE_PG).password);
    try {
      connection = new Client({ connectionString: source.UI_NATIVE_PG }); await connection.connect();
      for (const table of ['entries_rows', 'tenant_registry', 'tenant_registry_hosts']) {
        await assert.rejects(connection.query('SELECT * FROM nightscout.' + table), error => error.code === '42501', table);
      }
      await admin.query('INSERT INTO nightscout.tenant_registry(tenant_id,state,signing_version) VALUES ($1,\'active\',1)', [A]);
      await admin.query('INSERT INTO nightscout.tenant_registry_hosts(host,tenant_id,kind) VALUES (\'a.example.test\',$1,\'alias\'),(\'a.private.svc\',$1,\'internal\')', [A]);
      reader = await uiRegistry.open({ config, source });
      const app = ui.createApp({ config, presentation: reader });
      await request(app).get('/healthz').set('Host', 'unknown.example.test').expect(200);
      await request(app).get('/').set('Host', 'a.example.test').expect(200).expect('Cache-Control', 'no-store');
      await request(app).get('/').set('Host', 'b.example.test').expect(421);
      await admin.query('INSERT INTO nightscout.tenant_registry(tenant_id,state,signing_version) VALUES ($1,\'active\',1)', [B]);
      await admin.query('INSERT INTO nightscout.tenant_registry_hosts(host,tenant_id,kind) VALUES (\'b.example.test\',$1,\'alias\')', [B]);
      await reader.poll(); const page = await request(app).get('/').set('Host', 'b.example.test').expect(200); assert.match(page.text, /modern/, 'UI_NEW_ALIAS_WITHOUT_RESTART');
      // Host selects among every name the tenant registered, whatever its kind (decision
      // deployment-ingress-peer-list-trust, amended 2026-12-17; lib/tenant-registry/resolver.js).
      await request(app).get('/').set('Host', 'a.private.svc').expect(200);
      await request(app).get('/').set('Host', 'a.example.test').set('X-Forwarded-Host', 'b.example.test').expect(421);
      await request(app).get('/').set('Host', 'b.example.test').set('X-Resolved-Tenant', A).expect(421);
      const asset = await request(app).get('/bundle/js/bundle.app.js').set('Host', 'b.example.test').expect(200); assert.equal(asset.headers['access-control-allow-origin'], undefined);
      await request(app).post('/').set('Host', 'b.example.test').expect(405);
      await admin.query('UPDATE nightscout.tenant_registry SET state=\'removed\' WHERE tenant_id=$1', [A]); await reader.poll();
      await request(app).get('/').set('Host', 'a.example.test').expect(421); await request(app).get('/').set('Host', 'b.example.test').expect(200);
      await admin.query('ALTER ROLE "' + login + '" BYPASSRLS');
      await assert.rejects(uiRegistry.open({ config, source }), /NOSUPERUSER NOBYPASSRLS|UI_REGISTRY_AUTHORITY_UNSAFE/);
      await admin.query('ALTER ROLE "' + login + '" NOBYPASSRLS');
      await reader.close(); reader = null;
      // The shipping command: ready, one registry connection, closed on SIGTERM, no credential in its output.
      // Its login arrives as a mounted secret file (<NS_SECRETS_DIR>/ui_native_pg), as every role's does.
      const file = path.join(scratch, 'public-config.json'); fs.writeFileSync(file, JSON.stringify(config));
      const secrets = path.join(scratch, 'secrets'); fs.mkdirSync(secrets, { mode: 0o700 });
      fs.writeFileSync(path.join(secrets, 'ui_native_pg'), source.UI_NATIVE_PG + '\n', { mode: 0o600 });
      const reserve = net.createServer(); await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve)); const uiPort = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
      child = spawn(process.execPath, [BIN, 'multitenant', 'ui'], { env: { PATH: process.env.PATH, NS_SECRETS_DIR: secrets, TRUST_PROXY: 'false', UI_PUBLIC_CONFIG: file, UI_PORT: String(uiPort), UI_HOSTNAME: '127.0.0.1' }, stdio: ['ignore', 'pipe', 'pipe'] });
      child.stdout.on('data', data => { output += data; }); child.stderr.on('data', data => { output += data; });
      const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
      await wait(async () => { try { return (await fetch('http://127.0.0.1:' + uiPort + '/healthz')).ok; } catch { return false; } });
      const count = async () => Number((await admin.query("SELECT count(*) FROM pg_stat_activity WHERE application_name='nightscout-ui-registry' AND usename=$1", [login])).rows[0].count);
      assert.ok(await count() > 0);
      child.kill('SIGTERM'); assert.deepEqual(await exited, { code: 0, signal: null }); child = null;
      await wait(async () => await count() === 0);
      assert.equal(output.includes(password), false, 'UI_NO_CREDENTIAL_OUTPUT');
    } finally {
      if (child) child.kill('SIGKILL'); await reader?.close().catch(() => {}); await connection?.end().catch(() => {});
    }
  });
});
