'use strict';


// Explicit PostgreSQL preview composition. Domain metadata has no backend imports.
const { PreviewConfigError } = require('./preview-config-error');
const domains = require('../tenant-app/domain-catalogue');
const loaders = Object.freeze({
  entries: () => [require('../tenant-app/entries'), require('../../storage/lean-storage-keys').domainCatalogue('entries')],
  treatments: () => [require('../tenant-app/treatments'), require('../../storage/lean-storage-keys').domainCatalogue('treatments')],
  devicestatus: () => [require('../tenant-app/devicestatus'), require('../../../migrations/candidates/postgres-devicestatus-socket-order-v1.json')],
  profile: () => [require('../tenant-app/profile'), require('../../../migrations/candidates/postgres-profile-v1.json')],
  food: () => [require('../tenant-app/food'), require('../../../migrations/candidates/postgres-food-v1.json')],
  activity: () => [require('../tenant-app/activity'), require('../../../migrations/candidates/postgres-activity-v1.json')],
  settings: () => [require('../tenant-app/settings'), require('../../../migrations/candidates/postgres-settings-v1.json')]
});

function get (logical) {
  domains.get(logical);
  const [factory, catalogue] = loaders[logical]();
  return { factory, catalogue };
}

const CATALOGUES = {
  authorization: require('../../tenant-authorization/postgres-candidate.json'),
  secrets: require('../../secrets/postgres-candidate.json'),
  legacy: require('../../secrets/legacy-credentials-candidate.json')
};

const DEPLOYMENT_STORAGE_KEYS_REQUIRED = 'DEPLOYMENT_STORAGE_KEYS_REQUIRED';
const KEYED = ['entries', 'treatments', 'devicestatus'];

function cataloguesFor (config) {
  const catalogues = { ...CATALOGUES };
  if (config.writeClock) catalogues.clock = require('../../../migrations/candidates/postgres-write-clock-v1.json');
  if (config.accessTokens) catalogues.access = require('../../tenant-authorization/access-candidate.json');
  const socket = require('../tenant-socket-order-port');
  for (const logical of config.domains) {
    catalogues[logical] = config.socketForwarding && Object.hasOwn(socket.catalogues, logical) ? socket.catalogues[logical] : get(logical).catalogue;
  }
  if (config.domains.some(logical => KEYED.includes(logical)) && !config.namespaces?.storageKeys) {
    throw Object.assign(new PreviewConfigError(DEPLOYMENT_STORAGE_KEYS_REQUIRED + ': clinical domains require a storage-keys namespace'), { code: DEPLOYMENT_STORAGE_KEYS_REQUIRED });
  }
  if (config.namespaces?.storageKeys) catalogues.storageKeys = require('../../storage/lean-storage-keys').catalogue;
  return catalogues;
}

// The floor postconditions that provisioning, restore and migration establish
// in their own transactions. Serving never scans tenant DATA for them.
async function checkTenantFloors (config, connection, tenant) {
  if (config.writeClock) {
    await connection.withTenant(tenant, async () => {
        // One statement snapshot: a concurrent compliant commit cannot make
        // the floor look older than its data by landing between two reads.
        // Every admitted catalogue stores doc JSONB; only some provide a
        // generated srvModified column. Keep the numeric-only semantics of
        // those columns without assuming that optional physical projection.
        // CASE guards the cast even if PostgreSQL rearranges the range filter.
        const numericStamp = "CASE WHEN jsonb_typeof(doc -> 'srvModified') = 'number' " +
          "THEN (doc ->> 'srvModified')::numeric END";
        const maxima = config.domains.map(logical => 'SELECT MAX(value) AS value FROM (SELECT ' +
          numericStamp + ' AS value FROM "' + config.namespaces[logical] + '"."' + logical +
          '") stamps WHERE value >= 0 AND value < 8640000000000000');
        const result = await connection.query('SELECT last_stamp, (SELECT CEIL(MAX(value)) FROM (' +
          maxima.join(' UNION ALL ') + ') domain_maxima) AS stored_max FROM "' + config.namespaces.clock +
          '".tenant_write_clock WHERE tenant_id = $1', [tenant]);
        const row = result.rows[0];
        if (result.rows.length !== 1 || !Number.isSafeInteger(Number(row.last_stamp)) || Number(row.last_stamp) < 0 ||
            Number(row.last_stamp) >= 8640000000000000 ||
            (row.stored_max !== null && Number(row.last_stamp) < Number(row.stored_max))) {
          throw new Error('missing or stale tenant write clock floor');
        }
      });
    }

}

module.exports = { get, checkTenantFloors, cataloguesFor };
