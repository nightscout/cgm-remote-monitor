'use strict';

// Only these derived tables can change after artifact capture. They are erased
// under actual exclusion and rebuilt from current source contracts, never replayed.
const { refuse } = require('./artifact');
const OUTBOX = new Set(require('../tenant-notifications/contract').TABLES);
function currentCount ({ step, rows, tenant, descriptor, notificationBindings }) {
  const profile = descriptor.profile;
  if (step.table === 'tenant_consumer_checkpoint') {
    const expected = new Map(descriptor.rows.map(row => [row.consumer, row.digest]));
    expected.set(profile.binding.consumer + '-completed', profile.contractDigest);
    if (rows.length !== expected.size) throw refuse('LIFECYCLE_DELETION_CHECKPOINT_REQUIRED');
    const seen = new Set();
    for (const row of rows) {
      if (row.tenant_id !== tenant || !expected.has(row.consumer) || seen.has(row.consumer) || row.contract_digest !== expected.get(row.consumer)) throw refuse('LIFECYCLE_DELETION_CHECKPOINT_INVALID');
      seen.add(row.consumer);
    }
    return rows.length;
  }
  if (OUTBOX.has(step.table)) {
    if (rows.some(row => row.tenant_id !== tenant || !notificationBindings.some(binding => binding.consumer === row.consumer))) throw refuse('LIFECYCLE_DELETION_NOTIFICATION_INVALID');
    return rows.length;
  }
  return null;
}
module.exports = { currentCount };
