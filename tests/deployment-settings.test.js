'use strict';

// covers: lib/server/serve/deployment-settings.js, lib/server/serve/peer-trust.js
// Old layout versus new (decision config-few-dozen-env): the configuration each
// role builds from its environment equals the document the deployment wrote
// (tests/fixtures/deployment-documents-8d4475e.json) with every schema name
// removed, except for the differences named here. Every table lives in the one
// schema the baseline installs, so no configuration names a schema.
// Synthetic values only.
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const settings = require('../lib/server/serve/deployment-settings');
const golden = require('./fixtures/deployment-documents-8d4475e.json');

const url = name => 'postgres://nsdemo_' + name + ':synthetic@postgres:5432/nightscout';
const env = { TRUST_PROXY: '10.217.17.0/24', NS_VAULT_ADDR: 'https://vault.example.test:8200', NS_EVALUATOR_PG: url('evaluator'), NS_ALARM_PG: url('alarm'), NS_LIFETIME_PG: url('lifetime_api'),
  NS_PROVISIONER_PG: url('provisioner'), NS_OWNERSHIP_PG: url('ownership_operator'), NS_CONNECTOR_SOURCES_PG: url('connector_writer'), NS_MANAGEMENT_SESSIONS_PG: url('management_issuer') };

// The deployment document without the keys that named a schema.
const unschemed = value => Array.isArray(value) ? value.map(unschemed) : value && typeof value === 'object'
  ? Object.fromEntries(Object.entries(value).filter(([key]) => !/namespace/i.test(key)).map(([key, item]) => [key, unschemed(item)])) : value;

describe('deployment settings: the environment builds the deployment\'s documents', function () {
  it('DS_LAYOUT: every role configuration equals the deployment document for its bookkeeping identities and bounds', function () {
    const expected = unschemed(golden.configs);
    // Writer-driven input is the only transport (lib/writer-driven): the evaluator
    // keeps only its clinical bounds, and the api marks the evaluator work row.
    expected.evaluator.pgstream = { bounds: expected.evaluator.pgstream.bounds };
    expected.evaluator.writerDriven = { sweepMs: 5000 };
    expected.api.writerDriven = { pending: { consumer: settings.IDENTITY.evaluatorConsumer + '-completed' } };
    // The api reads the evaluator's notification metadata from its own environment.
    expected.api.socketForwarding.consumerState = {};
    // Socket forwarding has no tenant bound of its own: admission is the registry's.
    delete expected.api.socketForwarding.maxTenants;
    // The api's activity reads have no setting of their own; the trusted-worker and
    // realtime activity selections named only schemas.
    expected.api.activity = true;
    delete expected.realtime.activity;
    delete expected.realtime.trustedWorker;
    delete expected.evaluator.trustedWorker;
    // One peer list (decision deployment-ingress-peer-list-trust, amended 2026-12-17):
    // TRUST_PROXY replaces the resolution mode, and realtime resolves with it too.
    expected.api.resolution = expected['tenant-admin'].resolution = expected.realtime.resolution = { trustProxy: '10.217.17.0/24' };
    // One Vault transit mount.
    expected.api.vault.mount = expected['tenant-admin'].ownerCredentials.vault.mount = settings.MOUNT;
    for (const role of ['api', 'realtime', 'evaluator', 'tenant-admin']) {
      assert.deepStrictEqual(settings.configuration(role, env), expected[role], role);
    }
  });

  it('DS_OWNER_ACTIVITY: a tenant-admin with the owner settings connection serves the owner pause (decisions owner-may-pause, deletion-request-auto-pauses)', function () {
    const withSettings = { ...env, NS_OWNER_SETTINGS_PG: url('owner_settings') };
    const built = settings.configuration('tenant-admin', withSettings);
    assert.deepStrictEqual(built.ownerActivity, { connectionEnv: 'NS_OWNER_SETTINGS_PG' });
    // The owner activity rides on owner settings: without them, neither is configured.
    assert.strictEqual(settings.configuration('tenant-admin', env).ownerActivity, undefined);
  });

  it('DS_ADMIN: the admin configuration equals the deployment document; the completed checkpoint carries the native contract digest', function () {
    const expected = unschemed(golden.admin), built = settings.configuration('admin', env);
    // Provisioning has no resolution mode (decision deployment-ingress-peer-list-trust, amended 2026-12-17).
    delete expected.provisioning.mode;
    // Realtime keeps no checkpoint row; the two evaluator rows carry the digests the role computes itself.
    expected.provisioning.checkpoints = expected.provisioning.checkpoints.filter(row => row.consumer.startsWith('evaluator-compose-demo'));
    const completed = expected.provisioning.checkpoints.find(row => row.consumer.endsWith('-completed'));
    expected.provisioning.checkpoints.find(row => row.consumer === 'evaluator-compose-demo').digest =
      '11f9c4a6b7eff0fdaf00917be020f82400e2342e3b196902512ac40d984ae918';
    completed.digest = settings.nativeSelection().contractDigest;
    assert.deepStrictEqual(settings.checkpoints(), expected.provisioning.checkpoints);
    expected.provisioning.vault.mount = settings.MOUNT;
    // Signing is in process (deployment-signing-secret): management sessions hold no
    // Vault credential, and provisioning issues data JWTs in the api's realm.
    delete expected.managementSessions.vault;
    expected.provisioning.accessTokens = { ...golden.configs.api.accessTokens };
    // Provisioning creates this row typed and pending (lib/writer-driven).
    expected.provisioning.pendingConsumer = { consumer: completed.consumer };
    assert.deepStrictEqual(built, expected);
    // Each admin service is composed when the process has its connection secret.
    assert.deepStrictEqual(Object.keys(settings.configuration('admin', { NS_OWNERSHIP_PG: env.NS_OWNERSHIP_PG })), ['version', 'maxBytes', 'timeoutMs', 'ownership']);
  });

  it('DS_OPERATION: the operation lease names the lifetime connection and the evaluator consumer, and no database identity', function () {
    const built = settings.operation(env);
    assert.deepStrictEqual(Object.keys(built), ['connectionEnv', 'nativeSelection']);
    assert.strictEqual(built.connectionEnv, golden.operation.connectionEnv);
    assert.deepStrictEqual(built.nativeSelection.binding, { consumer: settings.IDENTITY.evaluatorConsumer });
    assert.strictEqual(settings.operation({ ...env, NS_LIFETIME_PG: undefined }), null);
  });

  it('loads mounted database settings and reads a rotated Vault Agent token on the next call', async function () {
    const plan = require('./fixtures/multitenant-plan');
    const layout = plan.layout('nstest');
    const { api } = plan.documents({ urls: plan.syntheticUrls(layout) }).environments;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-vault-agent-'));
    const sink = path.join(dir, 'token');
    try {
      fs.writeFileSync(sink, 'first', { mode: 0o600 });
      fs.writeFileSync(path.join(dir, 'api-pg'), api.NS_API_PG, { mode: 0o600 });
      const source = { ...api, NS_API_PG_FILE: path.join(dir, 'api-pg'), NS_VAULT_TOKEN_FILE: sink };
      delete source.NS_API_PG;
      const loaded = require('../lib/server/serve/preview-config').load(source);
      assert.strictEqual(await loaded.registryVault.getToken(), 'first');
      fs.writeFileSync(sink + '.new', 'replacement', { mode: 0o600 });
      fs.renameSync(sink + '.new', sink);
      assert.strictEqual(await loaded.registryVault.getToken(), 'replacement');
      fs.unlinkSync(sink);
      await assert.rejects(loaded.registryVault.getToken(), { code: 'SECRETS_PROVIDER_UNAVAILABLE' });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('DS_EVALUATOR_SLICE: the hostname ordinal and NS_EVALUATOR_SLICES give the evaluator its slice', function () {
    const os = require('node:os'), hostname = os.hostname;
    const plan = require('./fixtures/multitenant-plan');
    const layout = plan.layout('nstest');
    const base = { ...plan.documents({ urls: plan.syntheticUrls(layout) }).environments.evaluator };
    const config = require('../lib/server/serve/evaluator-config');
    try {
      os.hostname = () => 'evaluator-1';
      const sliced = config.load({ ...base, NS_EVALUATOR_SLICES: '2' });
      assert.deepStrictEqual({ ...sliced.processAssignment }, { count: 2, ordinal: 1 });
      const single = config.load(base);
      assert.strictEqual(single.processAssignment, undefined);
      os.hostname = () => 'evaluator-4';
      assert.strictEqual(config.load({ ...base, NS_EVALUATOR_SLICES: '2' }).processAssignment.ordinal, 4, 'an ordinal >= K starts and owns nothing');
    } finally { os.hostname = hostname; }
  });

  it('DS_SECRET_FILE: a secret is read from NAME, NAME_FILE or the secrets directory, in that order', function () {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-secrets-'));
    try {
      fs.writeFileSync(path.join(dir, 'ns_api_pg'), url('api') + '\n', { mode: 0o600 });
      fs.writeFileSync(path.join(dir, 'other'), url('other'), { mode: 0o600 });
      assert.strictEqual(settings.withSecrets({ NS_SECRETS_DIR: dir }).NS_API_PG, url('api'));
      assert.strictEqual(settings.withSecrets({ NS_SECRETS_DIR: dir, NS_API_PG_FILE: path.join(dir, 'other') }).NS_API_PG, url('other'));
      assert.strictEqual(settings.withSecrets({ NS_SECRETS_DIR: dir, NS_API_PG: url('inline') }).NS_API_PG, url('inline'));
      assert.strictEqual(settings.withSecrets({ NS_SECRETS_DIR: dir }).NS_REALTIME_PG, undefined);
      assert.strictEqual(settings.configuration('api', { ...env, NS_SECRETS_DIR: dir }).vault.tokenFile, path.join(dir, 'vault-token'));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

// Decisions deployment-ingress-peer-list-trust and failed-login-delay-core: a
// multitenant role with a public listener refuses to start without TRUST_PROXY,
// and that one list is the role's tenant-resolution trust.
describe('deployment settings: TRUST_PROXY', function () {
  it('DS_TRUST_PROXY_REQUIRED: api, realtime and tenant-admin refuse an unset or empty TRUST_PROXY and carry the one list', function () {
    const { TRUST_PROXY, ...unset } = env;
    assert.ok(TRUST_PROXY);
    for (const role of ['api', 'realtime', 'tenant-admin']) {
      assert.throws(() => settings.configuration(role, unset), /TRUST_PROXY/, role);
      assert.throws(() => settings.configuration(role, { ...env, TRUST_PROXY: ' ' }), /TRUST_PROXY/, role);
      assert.throws(() => settings.configuration(role, { ...env, TRUST_PROXY: 'edge.example.test' }), /TRUST_PROXY/, role);
      assert.deepStrictEqual(settings.configuration(role, { ...env, TRUST_PROXY: '10.0.0.0/24' }).resolution, { trustProxy: '10.0.0.0/24' }, role);
    }
  });

  // Tenants read TRUST_PROXY_CLIENT_HEADER from the deployment, as they read
  // TRUST_PROXY. A header that cannot be read warns and is ignored; it never
  // stops a role.
  it('starts with TRUST_PROXY_CLIENT_HEADER set alongside false, an invalid name or a trusted proxy', function () {
    const warn = console.warn;
    console.warn = () => {};
    try {
      for (const role of ['api', 'realtime', 'tenant-admin']) {
        assert.deepStrictEqual(settings.configuration(role, { ...env, TRUST_PROXY: 'false', TRUST_PROXY_CLIENT_HEADER: 'fly-client-ip' }).resolution, { trustProxy: 'false' }, role);
        assert.deepStrictEqual(settings.configuration(role, { ...env, TRUST_PROXY_CLIENT_HEADER: 'two words' }).resolution, { trustProxy: '10.217.17.0/24' }, role);
        assert.deepStrictEqual(settings.configuration(role, { ...env, TRUST_PROXY: 'private', TRUST_PROXY_CLIENT_HEADER: 'fly-client-ip' }).resolution, { trustProxy: 'private' }, role);
      }
    } finally { console.warn = warn; }
  });
});
