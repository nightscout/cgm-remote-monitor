'use strict';

// Tenant provisioning writes the activity row in the SAME transaction as the
// tenant's lifecycle window row (decision activity-row-always-provisioned).
// `query` is the provisioning transaction's query function, already bound to
// the tenant (app.current_tenant_id) by the caller.
const { SCHEMA } = require('../migrations/postgres-check');
const ACTOR = /^[a-zA-Z0-9_-]{1,128}$/;

async function provisionInTransaction (query, { tenant, principal, consumer }) {
  if (typeof query !== 'function' || typeof tenant !== 'string' ||
      !ACTOR.test(principal || '') || !ACTOR.test(consumer || '')) throw new TypeError('Explicit activity provisioning required');
  const q = table => SCHEMA + '.' + table;
  await query('INSERT INTO ' + q('tenant_activity') + ' (tenant_id,version,paused,suspended) VALUES ($1,1,false,false)', [tenant]);
  await query('INSERT INTO ' + q('tenant_activity_audit') + " (tenant_id,version,verb,authority,principal,consumer,paused,suspended) VALUES ($1,1,'provision','operator',$2,$3,false,false)",
    [tenant, principal, consumer]);
}

module.exports = { provisionInTransaction };
