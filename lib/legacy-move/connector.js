'use strict';

// Forward follow (roadmap section 4.6): the tenant's own vcpool connector
// (MT-CONNECTOR-REVERSE) pulls the legacy site into the multitenant tenant.
// The controller only sets and clears that connector's configuration, through
// the admin listener's existing resources:
//   PUT /v1/tenants/{id}/secrets/{ref}                   (connector-secret-entry-admin)
//   GET|PUT /v1/tenants/{id}/connector-sources/{source}  (tenant connector configuration)
// Source = the legacy origin and the site's carried root secret; the write
// credential is the same root (decision legacy-move-credentials), so no
// subject is created for the move. No follower runs in the admin process.
const SOURCE = 'legacy-move';
// Provisioning admits only connector references (provision.js SECRET_REF, `connector-...`).
const REFS = Object.freeze({ sourceEndpoint: 'connector-legacy-move-endpoint', sourceCredential: 'connector-legacy-move-source', writeCredential: 'connector-legacy-move-write' });
const COLLECTIONS = Object.freeze(['entries', 'treatments', 'devicestatus', 'profiles']);
const fail = (code, detail) => Object.assign(new Error(code), { code, detail });

function create ({ adminUrl, rootSecret, fetchImpl = globalThis.fetch, timeoutMs = 30000 }) {
  if (typeof rootSecret !== 'function' || typeof adminUrl !== 'string') throw new TypeError('connector configuration requires adminUrl and rootSecret');
  async function call (method, path, body, headers = {}) {
    const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(new URL(path, adminUrl).href, { method, signal: controller.signal, redirect: 'manual',
        headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      let json = null; try { json = await res.json(); } catch { json = null; }
      return { status: res.status, body: json };
    } catch { throw fail('MIGRATION_ADMIN_UNAVAILABLE'); } finally { clearTimeout(timer); }
  }
  const route = tenant => '/v1/tenants/' + tenant + '/connector-sources/' + SOURCE;
  async function current (tenant) {
    const got = await call('GET', route(tenant));
    if (got.status === 404 && got.body?.code === 'CONNECTOR_SOURCE_NOT_FOUND') return null;
    if (got.status !== 200 || !Number.isSafeInteger(got.body?.generation)) throw fail('MIGRATION_CONNECTOR_REFUSED', got.body?.code || 'HTTP ' + got.status);
    return got.body;
  }
  async function put (tenant, generation, enabled) {
    const put = await call('PUT', route(tenant), { ifGeneration: generation, enabled, connector: { collections: [...COLLECTIONS], ...REFS, sourceCredentialKind: 'api-secret' } });
    if (![200, 201].includes(put.status)) throw fail('MIGRATION_CONNECTOR_REFUSED', put.body?.code || 'HTTP ' + put.status);
  }
  return Object.freeze({
    async set ({ tenant, legacy }) {
      const root = String(await rootSecret(tenant)).trim();
      // Secret entry never replaces a value; an existing reference is kept.
      for (const [ref, value] of [[REFS.sourceEndpoint, legacy + '/'], [REFS.sourceCredential, root], [REFS.writeCredential, root]]) {
        const entered = await call('PUT', '/v1/tenants/' + tenant + '/secrets/' + ref, { value });
        if (entered.status !== 201 && !(entered.status === 409 && entered.body?.code === 'TENANT_SECRET_EXISTS')) throw fail('MIGRATION_CONNECTOR_REFUSED', entered.body?.code || 'HTTP ' + entered.status);
      }
      const row = await current(tenant);
      if (row && row.enabled && !row.deleted) return 'already set';
      await put(tenant, row ? row.generation : 0, true);
      return 'set';
    },
    async clear (tenant) {
      const row = await current(tenant);
      if (!row || !row.enabled || row.deleted) return 'already clear';
      await put(tenant, row.generation, false);
      return 'cleared';
    }
  });
}

module.exports = { create, SOURCE, REFS };
