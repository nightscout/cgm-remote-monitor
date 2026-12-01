'use strict';


const { Client } = require('pg');
const { run } = require('../../migrations/postgres');
const scope = require('../../storage/tenant-scope');
const createAccess = require('../../tenant-authorization/access-postgres');
const createStore = require('../../subject-admin/postgres');
const { createSubjectAdmin } = require('../../subject-admin/component');
const { createSubjectManagementApp } = require('../subject-management-app');
const authentication = require('./owner-preview-authentication');
const express = require('express');

// All startup probes read. Schema/credentials/session/key provisioning is the
// private operator's job; this entrypoint never migrates or issues credentials.
// Boot checks its logins and its ledgers only (contracts C6(1)); catalogue and
// privilege verification runs once per deployment
// (lib/migrations/deployment-verification.js).
async function identity (connectionString) {
  const client = new Client({ connectionString, connectionTimeoutMillis: 5000, statement_timeout: 5000 });
  try {
    await client.connect();
    const role = (await client.query('SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user')).rows[0];
    if (!role || Object.values(role).some(Boolean)) throw new Error('unsafe owner preview identity');
  } finally { await client.end(); }
}
// The lifecycle ledger the operation window reads, on its own login.
async function lifecycleLedger (selected) {
  if (!selected) return;
  const domain = require('../../tenant-lifecycle/generation-domain');
  const selection = domain.bind(selected.nativeSelection, selected.namespace);
  const catalogue = selection ? domain.catalogue(selection) : require('../../tenant-lifecycle/postgres-candidate.json');
  const { MigrationError, validateCatalogue } = require('../../migrations/catalogue');
  const client = new Client({ ...selected.poolOptions, connectionTimeoutMillis: 5000, statement_timeout: 5000, application_name: 'nightscout-tenant-admin-readiness' });
  let state;
  try {
    await client.connect();
    state = await require('../../migrations/postgres-check').inspect(client.query.bind(client),
      { namespace: selected.namespace, table: '"' + selected.namespace + '".schema_migrations', files: validateCatalogue(catalogue) });
  } finally { await client.end(); }
  if (!state.current) throw new MigrationError('MIG_STALE', 'schema is stale; an operator must run migrate up');
}
async function readiness (config, lifecycleSelection) {
  for (const connectionString of [config.accessConnectionString, config.writerConnectionString]) await identity(connectionString);
  await lifecycleLedger(lifecycleSelection);
  const catalogues = { authorization: require('../../tenant-authorization/postgres-candidate.json'),
    credentials: require('../../secrets/legacy-credentials-candidate.json'), access: require('../../tenant-authorization/access-candidate.json') };
  for (const [kind, catalogue] of Object.entries(catalogues)) await run('check', { direct: true,
    connectionString: config.accessConnectionString, namespace: config.namespaces[kind], catalogue, statementTimeoutMs: 5000 });
  if (config.ownerCredentials) await run('check', { direct: true,
    connectionString: config.ownerCredentials.connectionString, namespace: config.ownerCredentials.namespace,
    catalogue: require('../../secrets/postgres-candidate.json'), statementTimeoutMs: 5000 });
  if (config.ownerSettings) {
    const selected = config.ownerSettings;
    await require('../../tenant-settings/readiness')({ connectionString: selected.connectionString });
    for (const [kind, catalogue] of Object.entries({
      settings: require('../../tenant-settings/postgres-candidate.json'),
      operatorPolicy: require('../../operator-policy/postgres-candidate.json'),
      authority: require('../../tenant-settings/owner-authority-candidate.json')
    })) await run('check', { direct: true, connectionString: selected.connectionString,
      namespace: selected.namespaces[kind], catalogue, statementTimeoutMs: 5000 });
  }
}
async function boot (config, { operationWindow, lifecycleSelection, issueCredential } = {}) {
  const resources = []; let closed = false;
  async function close () {
    if (closed) return; closed = true;
    const results = await Promise.allSettled(resources.reverse().map(resource => resource.close()));
    if (results.some(result => result.status === 'rejected')) throw new Error('owner preview shutdown failed');
  }
  try {
    await readiness(config, lifecycleSelection); scope.setTenancyMode('multi');
    if (config.registry) {
      // Registry mode (decision tenant-registry): hosts and management keys from the
      // registry on first request; owner credential providers by the key-name rule.
      const trustedPeers = config.resolution.trustedPeers;
      const tenants = await require('./registry-tenants').create({ settings: config.registry, connectionString: config.accessConnectionString,
        mode: config.resolution.mode, ...(trustedPeers ? { trustedProxy: req => !!req.socket && trustedPeers.includes(req.socket.remoteAddress) } : {}),
        vault: config.ownerCredentials?.vault, accessTokens: { issuer: config.verification.issuer }, keyPurpose: 'management',
        applicationName: 'nightscout-tenant-admin-registry' });
      resources.push(tenants);
      config = { ...config, resolver: tenants.resolver, prepareRegistryTenant: tenants.prepare, humanRegistry: tenants.humanRegistry,
        verification: { ...config.verification, resolveKey: tenants.resolveKey },
        ...(config.ownerCredentials ? { ownerCredentials: { ...config.ownerCredentials, providers: tenants.providers } } : {}) };
    }
    const access = await createAccess({ connectionString: config.accessConnectionString,
      namespace: config.namespaces.access, authorityNamespace: config.namespaces.authorization }); resources.push(access);
    let prepareCredential;
    if (issueCredential !== undefined && typeof issueCredential !== 'function' || config.ownerCredentials && issueCredential) {
      throw new TypeError('Owner credentials require one explicit issuer');
    }
    if (config.ownerCredentials) {
      const credentials = await require('./owner-credential-runtime')(config.ownerCredentials);
      resources.push(credentials); issueCredential = credentials.issueCredential; prepareCredential = credentials.prepareCredential;
    }
    const store = await createStore({ connectionString: config.writerConnectionString,
      namespace: config.namespaces.authorization, credentialNamespace: config.namespaces.credentials,
      ownerPolicy: config.ownerPolicy, prepareCredential }); resources.push(store);
    const subjectAdmin = createSubjectAdmin({ store, issueCredential,
      // The selected store fences current actor/catalogue/ceiling and proposal
      // in its own transaction, including creation, revocation and issuance.
      authorizeManagement: async actor => actor.consumer === config.consumer });
    const human = await require('../../human-session/runtime').multi({ resolver: config.resolver,
      tenants: config.tenantIds, consumer: config.consumer, legacyProfiles: [config.verification], registry: config.humanRegistry });
    if (human) resources.push(human);
    const authenticateManagement = require('../../human-session/management')({ human,
      legacy: authentication({ verification: config.verification, snapshot: access.snapshot, consumer: config.consumer }) });
    const subjects = createSubjectManagementApp({ resolver: config.resolver, subjectAdmin, authenticateManagement });
    let app = subjects;
    if (config.ownerSettings) {
      const selected = config.ownerSettings;
      // Writer-driven input (lib/writer-driven): settings and activity writes
      // mark the evaluator work row pending and hint evaluator[slice(t)].
      let pending;
      if (config.writerDriven) {
        const changed = require('../../writer-driven').changedSender(process.env); resources.push(changed);
        pending = { table: config.writerDriven.pending.table, consumer: config.writerDriven.pending.consumer,
          hint: tenant => changed.changed(tenant, { source: 'tenant-admin', domains: ['settings', 'operator_policy', 'activity_state'] }) };
      }
      const settingsStore = await require('../../tenant-settings/postgres')({
        connectionString: selected.connectionString, namespace: selected.namespaces.settings,
        policyNamespace: selected.namespaces.operatorPolicy, configurationAuthorityNamespace: selected.namespaces.authority,
        ...(pending ? { pending } : {})
      }); resources.push(settingsStore);
      const policies = await require('../../operator-policy/postgres-read')({
        connectionString: selected.connectionString, namespace: selected.namespaces.operatorPolicy
      }); resources.push(policies);
      const tenantSettings = require('../../tenant-settings/component').createTenantSettings({
        store: settingsStore,
        policyFor: async tenant => {
          const current = await policies.read(tenant);
          if (!current) throw Object.assign(new Error('SETTINGS_POLICY_UNAVAILABLE'), { code: 'SETTINGS_POLICY_UNAVAILABLE' });
          return { ...current.policy, generation: current.generation };
        },
        authorize: async actor => {
          if (actor.consumer !== config.consumer) return false;
          const current = await settingsStore.currentConfigurationAuthority(actor);
          return !!current && current.active === true && current.canConfigure === true;
        }
      });
      app = express(); app.disable('x-powered-by'); app.disable('etag'); app.set('trust proxy', false);
      let tenantActivity;
      if (config.ownerActivity) {
        await run('check', { direct: true, connectionString: config.ownerActivity.connectionString,
          namespace: config.ownerActivity.namespace, catalogue: operationWindow?require('../../tenant-lifecycle/generation-scope').catalogue(operationWindow):require('../../tenant-lifecycle/postgres-candidate.json'), statementTimeoutMs: 5000 });
        const activityStore = await require('../../tenant-activity/postgres').create({ connectionString: config.ownerActivity.connectionString,
          namespace: config.ownerActivity.namespace, capability: 'owner', applicationName: 'nightscout-owner-activity', ...(pending ? { pending } : {}) });
        resources.push(activityStore);
        tenantActivity = require('../../tenant-activity/owner').createOwnerActivity({ store: activityStore,
          // Same current authority as owner settings: active and may configure.
          authorize: async actor => {
            if (actor.consumer !== config.consumer) return false;
            const current = await settingsStore.currentConfigurationAuthority(actor);
            return !!current && current.active === true && current.canConfigure === true;
          } });
      }
      app.use('/api/v1/tenant', require('../tenant-app/owner-settings')({ resolver: config.resolver,
        authenticateManagement, tenantSettings, tenantActivity }));
      app.use(subjects);
    }
    if (human) {
      const inner = app; app = express(); app.disable('x-powered-by');
      app.use(human.prefix, human.router); app.use(inner);
    }
    if (operationWindow) {
      const inner = app; app = express(); app.disable('x-powered-by');
      app.use(async (req, res, next) => {
        try {
          const tenant = await config.resolver.resolve(req);
          await operationWindow.run(tenant, () => new Promise((resolve, reject) => {
            const done = () => { cleanup(); resolve(); };
            const failed = error => { cleanup(); reject(error); };
            function cleanup () { res.removeListener('finish', done); res.removeListener('close', done); res.removeListener('error', failed); }
            res.once('finish', done); res.once('close', done); res.once('error', failed); next();
          }), {onInvalidated: () => res.destroy()});
        } catch {
          if (!res.headersSent && !res.destroyed) res.status(503).json({error:'OWNER_UNAVAILABLE'});
          else res.destroy();
        }
      });
      app.use(inner);
    }
    return { app, close, async invalidateTenant (tenant) {
      // Authority/settings stores read current rows per operation, with no clinical frames retained.
      if (config.registry) { await config.prepareRegistryTenant(tenant); return; }
      if (!config.tenantIds?.includes(tenant)) throw new Error('Unknown owner preview tenant');
    },
    // Decision datastore-loss-recover-in-place: nothing per tenant is retained here.
    async invalidateAll () {} };
  } catch (error) { await close(); throw error; }
}
module.exports = { boot, readiness };
