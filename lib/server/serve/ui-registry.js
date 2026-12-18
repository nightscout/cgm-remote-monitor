'use strict';

// The ui and socket-edge roles' registry reader (UI_PUBLIC_CONFIG version 2). Public
// presentation admission uses only the registry's fixed host-lookup, revision and
// addressed-change capabilities. Configuration cannot select a module or SQL body.
// Moved from nightscout-deploy bindings/compose/multitenant/ui-registry.js.
// The ui also reads each tenant's display settings (BF-262): the api's reader
// (lib/tenant-settings/presentation-reader.js) and derivation
// (lib/server/tenant-app/presentation-environment.js fromState), so a page
// renders with the THEME, PALETTE and READINGS a single site with the tenant's
// environment would use. The deployment has no theme of its own.
const fail = code => Object.assign(new Error(code), { code });
function parse(config) {
  const exact = (value, required, optional = []) => value && typeof value === 'object' && !Array.isArray(value) && required.every(k => Object.hasOwn(value, k)) && Object.keys(value).every(k => required.includes(k) || optional.includes(k));
  if (!exact(config, ['version', 'registry']) || config.version !== 2 ||
      !exact(config.registry, ['connectionEnv'], ['maxTenants', 'refreshMs', 'maxInflight'])) throw fail('UI_REGISTRY_CONFIG_INVALID');
  const r = { maxTenants: 10000, refreshMs: 2000, maxInflight: 32, ...config.registry };
  if (!/^[A-Z][A-Z0-9_]*$/.test(r.connectionEnv) ||
      !Number.isSafeInteger(r.maxTenants) || r.maxTenants < 1 || !Number.isSafeInteger(r.refreshMs) || r.refreshMs < 250 || r.refreshMs > 60000 ||
      !Number.isSafeInteger(r.maxInflight) || r.maxInflight < 1 || r.maxInflight > 256) throw fail('UI_REGISTRY_CONFIG_INVALID');
  return Object.freeze({ ...r });
}
// The ui login at start (contracts C6(1)): it can log in and cannot bypass row-level
// security. Its reach (the registry functions, and the tenant's settings and operator policy columns
// under row-level security) is its group role's grants in core's migrations (0008, 0009).
async function authority(connection) {
  const rows = (await connection.readOnly('SELECT r.rolcanlogin,r.rolsuper,r.rolbypassrls FROM pg_catalog.pg_roles r WHERE r.rolname=current_user')).rows;
  if (rows.length !== 1 || !rows[0].rolcanlogin || rows[0].rolsuper || rows[0].rolbypassrls) throw fail('UI_REGISTRY_AUTHORITY_UNSAFE');
}
// `display`, the ui's settings reader ({ read(tenant) }), gives `resolve`: the
// request's tenant's settings for the page. socket-edge uses `resolveTenant` only.
function create({ settings, store, resolverFactory, display, close = async () => {}, resolverOptions = {} }) {
  let inflight = 0, closed = false, closing, base;
  const resolver = resolverFactory({ store, maxTenants: settings.maxTenants, refreshMs: settings.refreshMs,
    ...resolverOptions, onError: () => {} });
  async function admitted(work) {
    if (closed || inflight >= settings.maxInflight) throw fail('UI_REGISTRY_UNAVAILABLE');
    inflight++;
    try { return await work(); }
    finally { inflight--; }
  }
  const resolveTenant = request => admitted(() => resolver.resolve(request));
  // Read afresh for every page, as the api reads them for every display request;
  // nothing is cached here. A failed read refuses the page (503), never a default.
  const resolve = display && (request => admitted(async () => {
    const tenant = await resolver.resolve(request);
    const state = await display.read(tenant);
    const environment = require('../tenant-app/environment');
    return require('../tenant-app/presentation-environment').fromState(state, base || (base = environment())).settings;
  }));
  return Object.freeze({
    async start() { return resolver.start(); },
    ...(resolve ? { resolve } : {}),
    resolveTenant,
    poll: () => resolver.poll(),
    stats: () => ({ ...resolver.stats(), inflight, closed }),
    close() { if (!closing) { closed = true; resolver.close(); closing = Promise.resolve().then(close); } return closing; }
  });
}
// `display: true` (the ui) also opens the tenant settings reader on the same login.
async function open({ config, source = process.env, display = false } = {}) {
  // The login is a secret like every role's (deployment-settings.js secret): the variable,
  // else the file its _FILE names, else <NS_SECRETS_DIR>/<name in lower case>.
  const settings = parse(config), connectionString = require('./deployment-settings').secret(source, settings.connectionEnv);
  if (typeof connectionString !== 'string' || !connectionString) throw fail('UI_REGISTRY_CONNECTION_REQUIRED');
  const connection = await require('../../storage/postgres-connection')({ connectionString, max: 2,
    connectionTimeoutMillis: 2000, statement_timeout: 2000, query_timeout: 2500, application_name: 'nightscout-ui-registry' });
  let reader, settingsReader;
  try {
    await authority(connection);
    const store = require('../../tenant-registry/postgres').create({ connection });
    // The deployment's one peer list (lib/server/serve/peer-trust.js): TRUST_PROXY is required, as in every role.
    const trustedProxy = require('./peer-trust').predicate(source.TRUST_PROXY);
    if (display) {
      // The api's reader, as the same login: one READ ONLY snapshot of the tenant's
      // settings and operator policy rows under row-level security (the ui's
      // column grants in migrations/postgres/0009_ui_display_settings.sql). It
      // opens on the first page and screens the login and the ledger then.
      require('../../storage/tenant-scope').setTenancyMode('multi');
      settingsReader = require('../../tenant-settings/presentation-reader')({ connectionString },
        { pool: { max: 2, connectionTimeoutMillis: 2000 } });
    }
    const closeAll = async () => {
      const results = await Promise.allSettled([connection.end(), ...(settingsReader ? [settingsReader.close()] : [])]);
      const failed = results.find(result => result.status === 'rejected');
      if (failed) throw failed.reason;
    };
    reader = create({ settings, store, display: settingsReader, resolverOptions: { trustedProxy }, resolverFactory: require('../../tenant-registry/resolver').createRegistryResolver, close: closeAll });
    await reader.start();
    return reader;
  } catch (error) {
    if (reader) await reader.close().catch(() => {});
    else { await connection.end().catch(() => {}); await settingsReader?.close().catch(() => {}); }
    throw error;
  }
}
module.exports = { parse, authority, create, open };
