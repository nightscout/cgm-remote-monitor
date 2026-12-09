'use strict';
// Clinical-equivalence fixture for the api's domain construction: the actual
// previewDomains over a recording SQL protocol (no database). The fingerprint
// is the constructed process environment, its v1/v2/v3 app settings (feature
// enablement), its collections and its storage ports.
const path = require('node:path');
const scope = require('../../lib/storage/tenant-scope');

const DOMAINS = ['entries', 'treatments', 'devicestatus', 'profile', 'food', 'activity'];
const TENANT = '11111111-1111-4111-8111-111111111111';

function connection () {
  return {
    withTenant: (tenant, fn) => scope.withTenant(tenant, fn),
    transaction: fn => fn(), withSavepoint: fn => fn(),
    async query (sql) {
      if (sql.includes("current_setting('server_version')")) return { rows: [{ version: 'source-protocol' }] };
      if (sql.startsWith('SELECT')) return { rows: [] };
      throw new Error('Unexpected source protocol SQL');
    }
  };
}

// previewDomains: the module under test. Returns its construction fingerprint.
async function fingerprint (previewDomains) {
  const previous = scope.getTenancyMode(); scope.setTenancyMode('multi');
  try {
    const config = {
      domains: DOMAINS, bindings: new Map([[TENANT, {}]]),
      namespaces: { ...Object.fromEntries(DOMAINS.map(name => [name, 'source_' + name])), storageKeys: 'source_keys' },
      socketForwarding: false, legacyEnabled: true, contextEnabled: true
    };
    const graph = await previewDomains({ config, connection: connection(), exchange: async () => null });
    await graph.prepareTenant(TENANT);
    const row = graph.describeConstruction();
    // Express's `env` app setting is the process NODE_ENV, not a tenant value;
    // its `views` setting is an absolute path under the process directory, so
    // the fingerprint keeps it relative to that directory (checkout-independent).
    for (const key of ['v3Settings', 'v1Settings', 'v2Settings']) if (row[key]) {
      delete row[key].env;
      if (typeof row[key].views === 'string') row[key].views = path.relative(process.cwd(), row[key].views) || '.';
    }
    return row;
  } finally { scope.setTenancyMode(previous); }
}
module.exports = { fingerprint };
