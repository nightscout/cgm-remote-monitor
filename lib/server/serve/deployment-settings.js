'use strict';

// Multitenant role configuration from the environment (decision
// config-few-dozen-env). A role builds the configuration value its loader's
// parse() validates from a handful of settings with documented defaults; there
// is no per-role JSON document. Secrets (database connection strings, Vault
// tokens) arrive as mounted files. Reference: docs/multitenant-settings.md.
//
// Every table lives in the one schema the baseline installs (lib/migrations/postgres-check.js
// SCHEMA); no setting names a schema. The bookkeeping identities (checkpoint consumers, token
// issuers, operator principals) are fixed: checkpoint rows and their contract digests are
// keyed by them.
//
// Settings read here (defaults in SETTINGS):
//   NS_SECRETS_DIR                     directory of mounted secret files      /run/ns-config
//   NS_VAULT_ADDR                      Vault origin (api, tenant-admin, admin provisioning and sessions, vcpool)
//   NS_VAULT_ALLOW_INSECURE_LOOPBACK   true admits http:// to a loopback Vault false
//   TRUST_PROXY                        the edge peers (api, realtime, tenant-admin); required:
//                                      the one peer list for tenant resolution and client
//                                      addresses (lib/server/serve/peer-trust.js)
//   NS_REGISTRY_REFRESH_MS             registry refresh                       2000
//   NS_REGISTRY_MAX_TENANTS            registry working-set bound             10000
//   NS_OWNER_CATALOGUE                 comma list, owner/root ceiling         *
//   NS_EVALUATOR_SLICES                evaluator K; the ordinal is the hostname's trailing
//                                      number (lib/pgstream/assigned-worker.js)  1
//   NS_EVALUATOR_SWEEP_MS              writer-driven pending sweep interval   5000
//   NS_VCPOOL_API_URL, NS_VCPOOL_ALLOW_HOSTS (comma list), NS_VCPOOL_ALLOW_INSECURE_HTTP (false)
//   NS_MIGRATION_PG (secret)           composes the legacy move controller on admin (lib/legacy-move):
//   NS_MIGRATION_MULTITENANT_URL       the multitenant api service origin the follower and comparator use; required
//   NS_MIGRATION_LOADER                the loader command, space-separated argv; unset runs `nightscout load`
//                                      as the migration login (lib/legacy-move/index.js loaderOf)
//   NS_MIGRATION_COMPARATOR            the comparator command, space-separated argv; unset refuses compare
//   NS_MIGRATION_OUTPUT_DIR            tool output root                       /tmp/nightscout-migration
//   NS_MIGRATION_CREDENTIALS_DIR       one root-secret file per tenant id     <NS_SECRETS_DIR>/migration
//   NS_MIGRATION_SETTINGS_DIR          one legacy environment file per tenant id (<id>.json or <id>.env)  <NS_SECRETS_DIR>/migration-settings
//   NS_MIGRATION_LEGACY_COMMAND        the legacy adapter command (scale/remove), space-separated argv; unset refuses
//   NS_MIGRATION_CATCHUP               the catch-up step's command             `nightscout legacy-catchup`
//   NS_SIGNING_SECRET_FILE             the deployment signing secret file (api, admin; tenant-admin
//                                      with OIDC): every tenant signing key derives from it
//                                      (lib/secrets/derived-signing.js); no default
//
// A secret NAME (for example NS_API_PG) is read from the environment variable
// NAME, else from the file named by NAME_FILE, else from
// <NS_SECRETS_DIR>/<name in lower case> when that file exists. The Vault token
// is <NS_SECRETS_DIR>/vault-token (vcpool: vcpool-token) unless NS_VAULT_TOKEN is set.

const fs = require('node:fs');
const path = require('node:path');
const { privateSource } = require('../../human-session/private-setting');
const { PreviewConfigError } = require('./preview-config-error');

const CLINICAL = Object.freeze(['entries', 'treatments', 'devicestatus', 'profile', 'food', 'activity']);
// The Vault transit mount.
const MOUNT = 'nightscout_transit';
// Bookkeeping identities (see header).
const IDENTITY = Object.freeze({
  evaluatorConsumer: 'evaluator-compose-demo', realtimeConsumer: 'realtime-compose-demo',
  accessIssuer: 'nightscout-compose-demo', accessAudience: 'nightscout-data',
  managementIssuer: 'nightscout-compose-management', managementAudience: 'nightscout-management', managementConsumer: 'compose-owner',
  operator: 'compose-operator', management: 'compose-management', ownership: 'compose-ownership', connectors: 'compose-connectors',
  provisioning: 'compose-provisioning'
});
const SETTINGS = Object.freeze({
  NS_SECRETS_DIR: '/run/ns-config', NS_VAULT_ALLOW_INSECURE_LOOPBACK: 'false',
  NS_REGISTRY_REFRESH_MS: '2000', NS_REGISTRY_MAX_TENANTS: '10000', NS_OWNER_CATALOGUE: '*',
  NS_VCPOOL_ALLOW_INSECURE_HTTP: 'false',
  NS_MIGRATION_OUTPUT_DIR: '/tmp/nightscout-migration'
});
// Every secret a role may read, by role.
const SECRETS = Object.freeze({
  api: ['NS_API_PG', 'NS_READINESS_PG', 'NS_API_ROOT_WRITER_PG', 'NS_ALARM_PG', 'NS_DISPLAY_PG'],
  realtime: ['NS_REALTIME_PG', 'NS_DISPLAY_PG'],
  evaluator: ['NS_EVALUATOR_PG', 'NS_OUTBOX_PG', 'NS_SUPPRESSION_PG', 'NS_DISPLAY_PG', 'NS_ACTIVITY_PG'],
  'tenant-admin': ['NS_OWNER_WRITER_PG', 'NS_OWNER_READER_PG', 'NS_OWNER_CREDENTIALS_PG', 'NS_OWNER_SETTINGS_PG'],
  admin: ['NS_PROVISIONER_PG', 'NS_OWNERSHIP_PG', 'NS_CONNECTOR_SOURCES_PG', 'NS_MANAGEMENT_SESSIONS_PG', 'NS_MIGRATION_PG'],
  vcpool: ['NS_VCPOOL_SECRETS_PG', 'NS_VCPOOL_ACTIVITY_PG', 'NS_VCPOOL_DEFINITIONS_PG'],
  operation: ['NS_LIFETIME_PG']
});
// The evaluator's replay page, shared with the provisioning checkpoint digest.
const EVALUATOR_PAGE = Object.freeze({ pageSize: 100, maxRows: 10000 });
const ALL_SECRETS = Object.freeze([...new Set(Object.values(SECRETS).flat())]);

const refuse = message => { throw new PreviewConfigError('deployment settings: ' + message); };
const setting = (source, name) => {
  const value = source?.[name];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : SETTINGS[name];
};
function integerSetting (source, name, min, max) {
  const raw = setting(source, name);
  if (!/^[0-9]{1,10}$/.test(raw) || Number(raw) < min || Number(raw) > max) refuse(name + ' must be a whole number from ' + min + ' to ' + max);
  return Number(raw);
}
const list = raw => raw === undefined ? [] : raw.split(',').map(item => item.trim()).filter(Boolean);
function flag (source, name) {
  const raw = setting(source, name);
  if (!['true', 'false'].includes(raw)) refuse(name + ' must be true or false');
  return raw === 'true';
}

// The secret NAME: inline, NAME_FILE, or <NS_SECRETS_DIR>/<name>.
function secret (source, name) {
  const found = privateSource(source, name);
  if (found.value !== undefined) return found.value.trim();
  const file = path.join(setting(source, 'NS_SECRETS_DIR'), name.toLowerCase());
  // A fixed name under the operator's secrets directory; no request selects it.
  // eslint-disable-next-line security/detect-non-literal-fs-filename
  if (!fs.existsSync(file)) return undefined;
  return privateSource({ [name + '_FILE']: file }, name).value.trim();
}
// `source` with every secret it names resolved, for the loaders' existing
// environment references. The process environment is not changed.
function withSecrets (source) {
  const resolved = { ...source };
  for (const name of ALL_SECRETS) {
    const value = secret(source, name);
    if (value !== undefined) {
      resolved[name] = value;
      // A nested loader receives the resolved setting as its single source.
      delete resolved[name + '_FILE'];
    }
  }
  return resolved;
}

function vault (source, file, timeoutMs) {
  const address = setting(source, 'NS_VAULT_ADDR');
  if (!address) refuse('NS_VAULT_ADDR is required');
  const inline = setting(source, 'NS_VAULT_TOKEN');
  const sink = setting(source, 'NS_VAULT_TOKEN_FILE');
  if (inline && sink) refuse('choose one Vault token source');
  const token = inline ? { tokenEnv: 'NS_VAULT_TOKEN' }
    : { tokenFile: sink || path.join(setting(source, 'NS_SECRETS_DIR'), file) };
  return { address, mount: MOUNT, timeoutMs, ...token,
    ...(flag(source, 'NS_VAULT_ALLOW_INSECURE_LOOPBACK') ? { allowInsecureLoopback: true } : {}) };
}
// The one peer list (decision deployment-ingress-peer-list-trust): a role that
// resolves tenants from requests refuses to start without TRUST_PROXY.
function resolution (source) {
  try { return { trustProxy: require('./peer-trust').required(source) }; } catch (error) {
    throw Object.assign(new PreviewConfigError('deployment settings: ' + error.message), { code: 'TRUST_PROXY_REQUIRED' });
  }
}
function registry (source) {
  const maxTenants = integerSetting(source, 'NS_REGISTRY_MAX_TENANTS', 1, Number.MAX_SAFE_INTEGER);
  return { refreshMs: integerSetting(source, 'NS_REGISTRY_REFRESH_MS', 1, 3600000),
    ...(maxTenants === 10000 ? {} : { maxTenants }) };
}
const ownerCatalogue = source => list(setting(source, 'NS_OWNER_CATALOGUE'));
const tenantSettings = () => ({ connectionEnv: 'NS_DISPLAY_PG' });

function api (source) {
  return { version: 1, domains: [...CLINICAL, 'settings'], legacy: true, context: true, writeClock: true,
    subjectAdmin: { writerConnectionEnv: 'NS_API_ROOT_WRITER_PG', ownerPolicy: { catalogue: ownerCatalogue(source) } },
    postgres: { connectionEnv: 'NS_API_PG', readinessConnectionEnv: 'NS_READINESS_PG' },
    vault: vault(source, 'vault-token', 5000), resolution: resolution(source),
    accessTokens: { issuer: IDENTITY.accessIssuer, audience: IDENTITY.accessAudience },
    socketForwarding: { maxMessageBytes: 1048576, operationTimeoutMs: 5000,
      alarm: { connectionEnv: 'NS_ALARM_PG' }, consumerState: {} },
    registry: registry(source), tenantSettings: tenantSettings(), activity: true,
    localDataAuthentication: 'node', writerDriven: { pending: pendingBinding() } };
}
// Writer-driven input: the evaluator's completed-work row that every
// supported writer marks pending in its own transaction.
const sweep = source => { try { return require('../../writer-driven').sweepMs(source); } catch (error) { refuse(error.message); } };
const pendingBinding = () => ({ consumer: IDENTITY.evaluatorConsumer + '-completed' });
function realtime (source) {
  return { version: 1, postgres: { connectionEnv: 'NS_REALTIME_PG' },
    consumer: IDENTITY.realtimeConsumer, maxRows: 10000, maxBytes: 8388608, maxMessageBytes: 1048576, operationTimeoutMs: 5000,
    authorizationRecheckMs: 30000, registry: registry(source), tenantSettings: tenantSettings(), resolution: resolution(source),
    completedOutput: { consumer: IDENTITY.evaluatorConsumer } };
}
// The evaluator's configuration. `metadata` is the api's read-only view of it
// (notification outbox and suppression), where the datastore is the database
// the api's alarm identity reaches.
function evaluator (source, { metadata = false } = {}) {
  const datastoreURL = source[metadata ? 'NS_ALARM_PG' : 'NS_EVALUATOR_PG'];
  let datastore;
  if (typeof datastoreURL === 'string' && datastoreURL) {
    let url;
    try { url = new URL(datastoreURL); } catch { refuse('the evaluator datastore connection is not a URL'); }
    datastore = { hostname: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port || 5432), database: decodeURIComponent(url.pathname.slice(1)) };
  }
  return { version: 1, ...(datastore ? { datastore } : {}),
    postgres: { connectionEnv: 'NS_EVALUATOR_PG' },
    consumer: IDENTITY.evaluatorConsumer, ...EVALUATOR_PAGE, maxBytes: 8388608, timeIntervalMs: 60000,
    socketOrderDomains: ['treatments', 'devicestatus', 'profile'],
    consumers: { realtime: { outbox: { connectionEnv: 'NS_OUTBOX_PG', maxRows: 10000, maxBytes: 8388608, maxConnections: 2 },
      suppression: { connectionEnv: 'NS_SUPPRESSION_PG', maxRows: 10000, maxBytes: 8388608, maxConnections: 2 },
      route: { id: IDENTITY.realtimeConsumer, maxMessageBytes: 1048576, operationTimeoutMs: 5000 },
      maxPayloadBytes: 524288, maxInflight: 4, attemptTimeoutMs: 10000, retryDelayMs: 1000, pollIntervalMs: 1000, retryIntervalMs: 1000 } },
    registry: registry(source), tenantSettings: tenantSettings(), activity: { connectionEnv: 'NS_ACTIVITY_PG' },
    // The clinical deadlines.
    pgstream: { bounds: { stepMs: 5000, recoveryMs: 30000, pendingMs: 30000 } },
    writerDriven: { sweepMs: sweep(source) } };
}
function tenantAdmin (source) {
  return { version: 1, postgres: { writerConnectionEnv: 'NS_OWNER_WRITER_PG', accessConnectionEnv: 'NS_OWNER_READER_PG' },
  ownerPolicy: { catalogue: ownerCatalogue(source) }, resolution: resolution(source),
  management: { issuer: IDENTITY.managementIssuer, audience: IDENTITY.managementAudience, purpose: 'management', consumer: IDENTITY.managementConsumer, maxLifetimeSeconds: 600 },
  registry: registry(source),
  // The owner's pause and unpause (decisions owner-may-pause, deletion-request-auto-pauses) ride on the owner
  // settings connection: the tenant_admin login holds the pause grants on the activity row and its audit.
  ...(source.NS_OWNER_SETTINGS_PG ? { ownerSettings: { connectionEnv: 'NS_OWNER_SETTINGS_PG' },
    ownerActivity: { connectionEnv: 'NS_OWNER_SETTINGS_PG' },
    writerDriven: { pending: pendingBinding() } } : {}),
  ownerCredentials: { connectionEnv: 'NS_OWNER_CREDENTIALS_PG', vault: vault(source, 'vault-token', 5000) } };
}
// The provisioning checkpoints: the two evaluator consumer rows a new tenant is created
// with, and their contract digests, computed from the same modules that check them.
// Realtime keeps no checkpoint row (contracts C2(2)).
function checkpoints () {
  const consumer = IDENTITY.evaluatorConsumer;
  const replay = require('../../storage/postgres-durable-replay')({ connection: { query () { throw new Error('CONSTRUCTOR_ONLY'); },
    snapshotTransaction () { throw new Error('CONSTRUCTOR_ONLY'); } }, consumer, domains: CLINICAL,
  projectionVersion: 'clinical-current-rows-v1', pageSize: EVALUATOR_PAGE.pageSize, maxRows: EVALUATOR_PAGE.maxRows });
  return [{ consumer, digest: replay.digest },
    { consumer: consumer + '-completed', digest: nativeSelection().contractDigest }];
}
// Each admin service is composed when this process has its connection secret.
function admin (source) {
  const operator = consumer => ({ principal: IDENTITY.operator, consumer });
  const has = name => typeof source[name] === 'string' && source[name] !== '';
  return { version: 1, maxBytes: 1048576, timeoutMs: 60000,
    ...(has('NS_MANAGEMENT_SESSIONS_PG') ? { managementSessions: { connectionEnv: 'NS_MANAGEMENT_SESSIONS_PG',
      issuer: IDENTITY.managementIssuer, audience: IDENTITY.managementAudience, consumer: IDENTITY.managementConsumer, maxLifetimeSeconds: 600,
      operator: operator(IDENTITY.management) } } : {}),
    ...(has('NS_OWNERSHIP_PG') ? { ownership: { connectionEnv: 'NS_OWNERSHIP_PG',
      registry: registry(source), operator: operator(IDENTITY.ownership) } } : {}),
    ...(has('NS_CONNECTOR_SOURCES_PG') ? { connectorSources: { connectionEnv: 'NS_CONNECTOR_SOURCES_PG', operator: operator(IDENTITY.connectors) } } : {}),
    ...(has('NS_PROVISIONER_PG') ? { provisioning: { connectionEnv: 'NS_PROVISIONER_PG',
      checkpoints: checkpoints(), vault: vault(source, 'vault-token', 10000), ownerPolicy: { catalogue: ownerCatalogue(source) },
      pendingConsumer: pendingBinding(),
      accessTokens: { issuer: IDENTITY.accessIssuer, audience: IDENTITY.accessAudience },
      operator: operator(IDENTITY.provisioning) } } : {}),
    ...(has('NS_MIGRATION_PG') ? { migration: migration(source) } : {}) };
}
// The legacy move controller (lib/legacy-move); enroll reaches provisioning on
// this admin listener.
function migration (source) {
  const url = setting(source, 'NS_MIGRATION_MULTITENANT_URL');
  if (!url) refuse('NS_MIGRATION_MULTITENANT_URL is required with NS_MIGRATION_PG');
  const port = setting(source, 'ADMIN_PORT');
  if (!port) refuse('ADMIN_PORT is required with NS_MIGRATION_PG');
  const argv = name => { const raw = setting(source, name); return raw ? raw.split(/\s+/) : []; };
  return { connectionEnv: 'NS_MIGRATION_PG', multitenantUrl: url,
    adminUrl: 'http://' + (setting(source, 'ADMIN_HOSTNAME') || '127.0.0.1') + ':' + port,
    loader: argv('NS_MIGRATION_LOADER'), comparator: argv('NS_MIGRATION_COMPARATOR'), catchup: argv('NS_MIGRATION_CATCHUP'), legacy: argv('NS_MIGRATION_LEGACY_COMMAND'),
    activity: { pending: pendingBinding() }, operator: { principal: IDENTITY.operator, consumer: 'compose-migration' },
    outputDir: setting(source, 'NS_MIGRATION_OUTPUT_DIR'),
    credentialsDir: setting(source, 'NS_MIGRATION_CREDENTIALS_DIR') || path.join(setting(source, 'NS_SECRETS_DIR'), 'migration'),
    settingsDir: setting(source, 'NS_MIGRATION_SETTINGS_DIR') || path.join(setting(source, 'NS_SECRETS_DIR'), 'migration-settings') };
}
function vcpool (source) {
  const url = setting(source, 'NS_VCPOOL_API_URL'), hosts = list(source.NS_VCPOOL_ALLOW_HOSTS);
  if (!url) refuse('NS_VCPOOL_API_URL is required');
  if (!hosts.length) refuse('NS_VCPOOL_ALLOW_HOSTS is required');
  return { version: 1, api: { url }, postgres: { connectionEnv: 'NS_VCPOOL_SECRETS_PG' },
    vault: vault(source, 'vcpool-token', 5000), activity: { connectionEnv: 'NS_VCPOOL_ACTIVITY_PG' },
    registry: registry(source), definitions: { connectionEnv: 'NS_VCPOOL_DEFINITIONS_PG' },
    sources: { allowHosts: hosts, allowInsecureHttp: flag(source, 'NS_VCPOOL_ALLOW_INSECURE_HTTP') } };
}
// The native lifecycle selection: the evaluator consumer the lifecycle control
// tables serve. It names no database identity (decision stream-source-identity-in-data).
function nativeSelection () {
  const native = require('../../tenant-lifecycle/native-selection');
  return native.create({ consumer: IDENTITY.evaluatorConsumer });
}
// The operation lease: present when this process has the lifetime identity.
function operation (source) {
  if (typeof source.NS_LIFETIME_PG !== 'string' || !source.NS_LIFETIME_PG) return null;
  return { connectionEnv: 'NS_LIFETIME_PG', nativeSelection: nativeSelection() };
}

const BUILDERS = Object.freeze({ api, realtime, evaluator, 'tenant-admin': tenantAdmin, admin, vcpool });
// The configuration value role `role` parses.
function configuration (role, source) {
  if (!Object.hasOwn(BUILDERS, role)) throw new TypeError('Unknown multitenant role ' + role);
  return BUILDERS[role](source);
}

module.exports = { MOUNT, IDENTITY, SETTINGS, SECRETS, secret, withSecrets, configuration, evaluator, operation, nativeSelection, checkpoints };
