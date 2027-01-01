'use strict';

// A process must bind the topology and restore lock domain its role config
// actually names.
function assertRole (role, config, selection) {
  const ids = config.registry ? config.tenantIds : config.bindings ? [...config.bindings.keys()] :
    config.tenants ? [...config.tenants.keys()] : config.tenantIds;
  const expected = selection.tenantIds || selection.locks.map(row => row.tenant);
  const same = require('node:util').isDeepStrictEqual;
  if (!Array.isArray(ids) || !same([...ids].sort(), [...expected].sort())) throw new Error('RESTORE_COHORT_TENANT_MISMATCH');
}
module.exports = { assertRole };
