'use strict';

// Forward follow (roadmap section 4.6): the tenant's own vcpool connector
// (MT-CONNECTOR-REVERSE) pulls the legacy site into the multitenant tenant.
// The controller only sets and clears that connector's configuration, through
// the admin listener's existing resources:
//   PUT /v1/tenants/{id}/secrets/{ref}                   (connector-secret-entry-admin)
//   GET|PUT /v1/tenants/{id}/connector-sources/{source}  (tenant connector configuration)
// Neither credential is the root secret (roadmap 4.10, "Rulings after LM-K2"),
// as on a single site: the source is read with the legacy site's own
// `nightscout-connect-reader` token, which this module creates or reuses once
// with the carried root, exactly as nightscout-connect does
// (lib/sources/nightscout.js:147-180); the connector writes as the tenant's
// connector subject (lib/tenant-connector/connector-subject.js; its token is
// entered at provisioning, and again idempotently at enroll).
// No follower runs in the admin process.
const crypto = require('node:crypto');
const connectorSubject = require('../tenant-connector/connector-subject');
const SOURCE = 'legacy-move';
const READER = Object.freeze({ name: 'nightscout-connect-reader', roles: Object.freeze(['readable']), notes: 'Used by nightscout-connect to read Nightscout as a source of data.' });
// Provisioning admits only connector references (provision.js SECRET_REF, `connector-...`).
const REFS = Object.freeze({ sourceEndpoint: 'connector-legacy-move-endpoint', sourceCredential: 'connector-legacy-move-reader', writeCredential: connectorSubject.WRITE_REF });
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
  // The legacy site's reader subject token: reused when present, created once otherwise.
  async function readerToken (legacy, root) {
    const headers = { 'api-secret': crypto.createHash('sha1').update(root).digest('hex'), accept: 'application/json' };
    const url = new URL('/api/v2/authorization/subjects', legacy + '/').href;
    const read = async () => {
      let res; try { res = await fetchImpl(url, { headers, redirect: 'manual' }); } catch { throw fail('MIGRATION_LEGACY_UNREACHABLE'); }
      if (res.status !== 200) throw fail('MIGRATION_CONNECTOR_REFUSED', 'legacy subjects HTTP ' + res.status);
      const list = await res.json().catch(() => null);
      const match = Array.isArray(list) ? list.filter(item => item && item.name === READER.name).pop() : null;
      return match && typeof match.accessToken === 'string' && match.accessToken ? match.accessToken : null;
    };
    const found = await read();
    if (found) return found;
    let created; try { created = await fetchImpl(url, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(READER), redirect: 'manual' }); }
    catch { throw fail('MIGRATION_LEGACY_UNREACHABLE'); }
    if (![200, 201].includes(created.status)) throw fail('MIGRATION_CONNECTOR_REFUSED', 'legacy subject create HTTP ' + created.status);
    const token = await read();
    if (!token) throw fail('MIGRATION_CONNECTOR_REFUSED', 'legacy reader subject has no token');
    return token;
  }
  async function current (tenant) {
    const got = await call('GET', route(tenant));
    if (got.status === 404 && got.body?.code === 'CONNECTOR_SOURCE_NOT_FOUND') return null;
    if (got.status !== 200 || !Number.isSafeInteger(got.body?.generation)) throw fail('MIGRATION_CONNECTOR_REFUSED', got.body?.code || 'HTTP ' + got.status);
    return got.body;
  }
  async function put (tenant, generation, enabled) {
    const put = await call('PUT', route(tenant), { ifGeneration: generation, enabled, connector: { collections: [...COLLECTIONS], ...REFS, sourceCredentialKind: 'token' } });
    if (![200, 201].includes(put.status)) throw fail('MIGRATION_CONNECTOR_REFUSED', put.body?.code || 'HTTP ' + put.status);
  }
  return Object.freeze({
    async set ({ tenant, legacy }) {
      const reader = await readerToken(legacy, String(await rootSecret(tenant)).trim());
      // Secret entry never replaces a value; an existing reference is kept. The
      // writer's token was entered at enroll and is only checked here.
      for (const [ref, value] of [[REFS.sourceEndpoint, legacy + '/'], [REFS.sourceCredential, reader]]) {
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
