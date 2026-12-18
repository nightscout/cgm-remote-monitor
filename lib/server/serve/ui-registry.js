'use strict';

// The ui and socket-edge roles' registry reader (UI_PUBLIC_CONFIG version 2). Public
// presentation admission uses only the registry's fixed host-lookup, revision and
// addressed-change capabilities. Configuration cannot select a module or SQL body.
// Moved from nightscout-deploy bindings/compose/multitenant/ui-registry.js.
const fail = code => Object.assign(new Error(code), { code });
function parse(config) {
  const exact = (value, required, optional = []) => value && typeof value === 'object' && !Array.isArray(value) && required.every(k => Object.hasOwn(value, k)) && Object.keys(value).every(k => required.includes(k) || optional.includes(k));
  if (!exact(config, ['version', 'registry', 'theme']) || config.version !== 2 || !['default', 'modern'].includes(config.theme) ||
      !exact(config.registry, ['connectionEnv'], ['maxTenants', 'refreshMs', 'maxInflight'])) throw fail('UI_REGISTRY_CONFIG_INVALID');
  const r = { maxTenants: 10000, refreshMs: 2000, maxInflight: 32, ...config.registry };
  if (!/^[A-Z][A-Z0-9_]*$/.test(r.connectionEnv) ||
      !Number.isSafeInteger(r.maxTenants) || r.maxTenants < 1 || !Number.isSafeInteger(r.refreshMs) || r.refreshMs < 250 || r.refreshMs > 60000 ||
      !Number.isSafeInteger(r.maxInflight) || r.maxInflight < 1 || r.maxInflight > 256) throw fail('UI_REGISTRY_CONFIG_INVALID');
  return Object.freeze({ ...r, theme: config.theme });
}
// The ui login at start (contracts C6(1)): it can log in and cannot bypass row-level
// security. Its reach (the registry functions only) is its group role's grants in core's baseline.
async function authority(connection) {
  const rows = (await connection.readOnly('SELECT r.rolcanlogin,r.rolsuper,r.rolbypassrls FROM pg_catalog.pg_roles r WHERE r.rolname=current_user')).rows;
  if (rows.length !== 1 || !rows[0].rolcanlogin || rows[0].rolsuper || rows[0].rolbypassrls) throw fail('UI_REGISTRY_AUTHORITY_UNSAFE');
}
function create({ settings, store, resolverFactory, close = async () => {}, resolverOptions = {} }) {
  let inflight = 0, closed = false, closing;
  const presentation = Object.freeze({ theme: settings.theme });
  const resolver = resolverFactory({ store, maxTenants: settings.maxTenants, refreshMs: settings.refreshMs,
    ...resolverOptions, onError: () => {} });
  async function resolveTenant(request) {
    if (closed || inflight >= settings.maxInflight) throw fail('UI_REGISTRY_UNAVAILABLE');
    inflight++;
    try { return await resolver.resolve(request); }
    finally { inflight--; }
  }
  return Object.freeze({
    async start() { return resolver.start(); },
    async resolve(request) {
      await resolveTenant(request); return presentation;
    },
    resolveTenant,
    poll: () => resolver.poll(),
    stats: () => ({ ...resolver.stats(), inflight, closed }),
    close() { if (!closing) { closed = true; resolver.close(); closing = Promise.resolve().then(close); } return closing; }
  });
}
async function open({ config, source = process.env } = {}) {
  // The login is a secret like every role's (deployment-settings.js secret): the variable,
  // else the file its _FILE names, else <NS_SECRETS_DIR>/<name in lower case>.
  const settings = parse(config), connectionString = require('./deployment-settings').secret(source, settings.connectionEnv);
  if (typeof connectionString !== 'string' || !connectionString) throw fail('UI_REGISTRY_CONNECTION_REQUIRED');
  const connection = await require('../../storage/postgres-connection')({ connectionString, max: 2,
    connectionTimeoutMillis: 2000, statement_timeout: 2000, query_timeout: 2500, application_name: 'nightscout-ui-registry' });
  let reader;
  try {
    await authority(connection);
    const store = require('../../tenant-registry/postgres').create({ connection });
    // The deployment's one peer list (lib/server/serve/peer-trust.js): TRUST_PROXY is required, as in every role.
    const trustedProxy = require('./peer-trust').predicate(source.TRUST_PROXY);
    reader = create({ settings, store, resolverOptions: { trustedProxy }, resolverFactory: require('../../tenant-registry/resolver').createRegistryResolver, close: () => connection.end() });
    await reader.start();
    return reader;
  } catch (error) { if (reader) await reader.close().catch(() => {}); else await connection.end().catch(() => {}); throw error; }
}
module.exports = { parse, authority, create, open };
