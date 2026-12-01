'use strict';


const { PreviewConfigError } = require('./preview-config-error');
const domains = () => require('../../data/tenant-projection-evaluator').domains;
const quote = name => '"' + name + '"'; // config validated namespaces before calling

async function provision (client, config) {
  for (const tenant of config.tenants.keys()) {
    const rows = (await client.query('SELECT c.checkpoint,w.last_stamp FROM ' + quote(config.namespaces.checkpoint) +
      '.tenant_consumer_checkpoint c JOIN ' + quote(config.namespaces.clock) +
      '.tenant_write_clock w USING(tenant_id) WHERE c.tenant_id=$1 AND c.consumer=$2', [tenant, config.consumer])).rows;
    if (rows.length !== 1) throw new Error('missing evaluator tenant provisioning');

  }
}

function cataloguesFor (config) {
  if (config.completedOutput) return {
    clock: require('../../../migrations/candidates/postgres-write-clock-v1.json'),
    checkpoint: require('../../../migrations/candidates/postgres-realtime-output-v2.json')
  };
  const selected = config.socketOrderDomains === undefined ? [] : config.socketOrderDomains;
  const socket = require('../tenant-socket-order-port');
  if (!Array.isArray(selected) || new Set(selected).size !== selected.length || selected.some(domain => !socket.DOMAINS.includes(domain))) {
    throw new TypeError('Explicit reviewed socket order domain selection required');
  }
  const catalogues = Object.fromEntries(domains().map(domain => [domain, selected.includes(domain) && socket.catalogues[domain]
    ? socket.catalogues[domain] : require('./postgres-domains').get(domain).catalogue]));
  if (!config.namespaces?.storageKeys) {
    throw Object.assign(new PreviewConfigError('DEPLOYMENT_STORAGE_KEYS_REQUIRED: clinical domains require a storage-keys namespace'), { code: 'DEPLOYMENT_STORAGE_KEYS_REQUIRED' });
  }
  catalogues.storageKeys = require('../../storage/lean-storage-keys').catalogue;
  catalogues.clock = require('../../../migrations/candidates/postgres-write-clock-v1.json');
  catalogues.checkpoint = config.pgstream
    ? require('../../../migrations/candidates/postgres-evaluator-work-v2.json')
    : config.completedOutput ? require('../../../migrations/candidates/postgres-realtime-output-v2.json')
      : require('../../../migrations/candidates/postgres-consumer-checkpoint-v1.json');
  return catalogues;
}

// The catalogues an evaluator or realtime configuration reads; their ledgers
// are checked at start by lib/server/serve/role-readiness.js (contracts C6(1)).
module.exports = { cataloguesFor };

// Deferred tenants repeat the exact provisioning checks through their registered,
// gated lower connection when initialization is eventually admitted.
module.exports.provisionTenant = (connection, config, tenant) => connection.withTenant(tenant,
  () => provision(connection, { ...config, tenants: new Map([[tenant, true]]) }));
