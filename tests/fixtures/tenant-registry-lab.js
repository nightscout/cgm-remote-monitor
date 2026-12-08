'use strict';

// Disposable tenant-registry lab: a database copied from the baseline template
// (tests/support/postgres-baseline.js), logins in the baseline's group roles for
// the identities a role process or the provisioning operation connects as, and a
// dev-mode Vault with the deployment's Transit mount (a container this lab
// starts, or NS_TEST_VAULT_ADDR with NS_TEST_VAULT_TOKEN). Synthetic only;
// everything is removed by close().
const { randomBytes } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const baseline = require('../support/postgres-baseline');
const deployment = require('../../lib/server/serve/deployment-settings');

const VAULT_IMAGE = 'hashicorp/vault@sha256:962a92876e168d68eaaa24b0b8b49bbce1cb63024060a67bba95cd158a366fc2';
const enabled = () => !!process.env.NS_TEST_POSTGRES_ADMIN_URI && (process.env.NS_VAULT_DOCKER_TEST === '1' || !!process.env.NS_TEST_VAULT_ADDR);

async function waitFor (fn, ms = 30000) {
  const until = Date.now() + ms; let last;
  while (Date.now() < until) { try { return await fn(); } catch (error) { last = error; await new Promise(resolve => setTimeout(resolve, 250)); } }
  throw last;
}

async function startVault () {
  if (process.env.NS_TEST_VAULT_ADDR) return { address: process.env.NS_TEST_VAULT_ADDR, token: process.env.NS_TEST_VAULT_TOKEN, close: async () => {} };
  const token = randomBytes(16).toString('hex'), name = 'ns-registry-vault-' + randomBytes(6).toString('hex');
  execFileSync('docker', ['run', '--rm', '-d', '--name', name, '-p', '127.0.0.1::8200', '-e', 'VAULT_DEV_ROOT_TOKEN_ID', VAULT_IMAGE, 'server', '-dev'],
    { env: { ...process.env, VAULT_DEV_ROOT_TOKEN_ID: token }, stdio: ['ignore', 'pipe', 'pipe'] });
  const port = execFileSync('docker', ['port', name, '8200/tcp']).toString().trim().split('\n')[0].split(':').pop();
  const address = 'http://127.0.0.1:' + port + '/';
  await waitFor(async () => { const r = await fetch(address + 'v1/sys/health'); if (!r.ok) throw new Error('vault not ready'); });
  return { address, token, close: async () => { try { execFileSync('docker', ['rm', '-f', '-v', name], { stdio: 'ignore' }); } catch { /* already gone */ } } };
}

// The login each identity connects as: one group role per process, the identity names the role's secrets.
const IDENTITY_GROUPS = {
  api: ['api'], lifetime_api: ['api'], readiness: ['api'], root_writer: ['api'], alarm: ['api'], display_reader: ['api'],
  realtime: ['realtime'], evaluator: ['evaluator'], activity_reader: ['evaluator'],
  vcpool: ['vcpool'], provisioner: ['admin'], connector_writer: ['admin'], ownership_operator: ['admin'], management_issuer: ['admin'],
  owner_writer: ['tenant_admin'], owner_reader: ['tenant_admin'], owner_credentials: ['tenant_admin'], owner_settings: ['tenant_admin'],
  lifetime_tenant_admin: ['tenant_admin'], operator: ['operator']
};

// `pg`: a suite database already opened with baseline.open (the lab then adds logins and Vault to it and leaves it
// open on close); otherwise the lab opens, and closes, its own.
async function createLab ({ servingApi = false, database = process.env.NS_TEST_POSTGRES_ADMIN_URI, vaultService, pg: suite } = {}) {
  const pg = suite || await baseline.open(database);
  const id = randomBytes(5).toString('hex');
  const urls = {}, roles = {};
  for (const [identity, groups] of Object.entries(IDENTITY_GROUPS)) {
    urls[identity] = await pg.login(groups);
    roles[identity] = pg.roleOf(urls[identity]);
  }
  const admin = pg.admin;
  const q = (sql, values) => admin.query(sql, values);
  const mount = deployment.MOUNT;
  const vault = vaultService || await startVault();
  const vaultRequest = async (path, body, method = body === undefined ? 'GET' : 'POST') => {
    const response = await fetch(vault.address + 'v1/' + path, { method, headers: { 'X-Vault-Token': vault.token, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    // 400 on a mount that a sibling lab sharing this Vault already made.
    if (!response.ok && response.status !== 404 && !(response.status === 400 && path === 'sys/mounts/' + mount)) throw new Error('vault lab request refused ' + response.status);
    return response.status === 204 || response.status === 404 ? null : response.json().catch(() => null);
  };
  await vaultRequest('sys/mounts/' + mount, { type: 'transit' });
  // The admin token: create, read and destroy tenant keys, encrypt with tenant data keys.
  await vaultRequest('sys/policies/acl/' + mount + '_provision', { policy: [
    `path "${mount}/keys/tenant-data-*" { capabilities = ["create", "read", "update", "delete"] }`,
    `path "${mount}/encrypt/tenant-data-*" { capabilities = ["update"] }`].join('\n') });
  const provisionToken = (await vaultRequest('auth/token/create', { policies: [mount + '_provision'], no_default_policy: true, ttl: '1h' })).auth.client_token;
  const consumers = deployment.checkpoints();
  const vaultOptions = { address: vault.address, mount, allowInsecureLoopback: true, timeoutMs: 5000, getToken: async () => provisionToken };
  return {
    id, servingApi, url: pg.url, urls, roles, admin, mount, consumers, name: pg.name,
    // The environment of an admin process that provisions into this lab. The Vault token goes in dir.
    async adminEnvironment (dir) {
      const { writeFileSync } = require('node:fs');
      writeFileSync(require('node:path').join(dir, 'vault-token'), provisionToken, { mode: 0o600 });
      return { NS_SECRETS_DIR: dir, NS_VAULT_ADDR: vault.address, NS_VAULT_ALLOW_INSECURE_LOOPBACK: 'true', NS_PROVISIONER_PG: urls.provisioner,
        ...require('./signing-secret').env(dir) };
    },
    vault: { address: vault.address, mount, allowInsecureLoopback: true, timeoutMs: 5000, getToken: async () => provisionToken },
    vaultRequest,
    provisioningOptions: (extra = {}) => ({ connectionString: urls.provisioner, checkpoints: consumers, vault: vaultOptions,
      actor: { principal: 'registry-lab-operator', consumer: 'registry-lab' },
      signing: require('./signing-secret').signing, accessTokens: require('./signing-secret').DATA_REALM,
      pendingConsumer: { consumer: consumers[1].consumer }, ...extra }),
    // Every row any table holds for a tenant (as the superuser).
    async rowsFor (tenant) {
      const out = {};
      for (const row of (await q("SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'tenant_id' WHERE n.nspname = 'nightscout' AND c.relkind = 'r' ORDER BY 1")).rows) {
        const n = (await q(`SELECT count(*)::int AS n FROM nightscout."${row.relname}" WHERE tenant_id = $1`, [tenant])).rows[0].n;
        if (n) out[row.relname] = n;
      }
      return out;
    },
    async close () {
      if (!suite) await pg.close();
      if (vaultService || process.env.NS_TEST_VAULT_ADDR) return;
      await vault.close();
    }
  };
}

module.exports = { createLab, enabled, IDENTITY_GROUPS };
