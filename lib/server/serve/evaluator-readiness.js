'use strict';

const { SCHEMA } = require('../../migrations/postgres-check');

// A tenant the evaluator or realtime serves has its consumer checkpoint row and
// its write clock row; provisioning creates both.
async function provision (client, config) {
  for (const tenant of config.tenants.keys()) {
    const rows = (await client.query('SELECT c.checkpoint,w.last_stamp FROM ' + SCHEMA +
      '.tenant_consumer_checkpoint c JOIN ' + SCHEMA +
      '.tenant_write_clock w USING(tenant_id) WHERE c.tenant_id=$1 AND c.consumer=$2', [tenant, config.consumer])).rows;
    if (rows.length !== 1) throw new Error('missing evaluator tenant provisioning');
  }
}

// Deferred tenants repeat the exact provisioning checks through their registered,
// gated lower connection when initialization is eventually admitted.
module.exports.provisionTenant = (connection, config, tenant) => connection.withTenant(tenant,
  () => provision(connection, { ...config, tenants: new Map([[tenant, true]]) }));
