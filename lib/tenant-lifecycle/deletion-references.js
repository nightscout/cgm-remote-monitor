'use strict';

// Only these derived tables can change after artifact capture. They are erased
// under actual exclusion and rebuilt from current source contracts, never replayed.
const { refuse } = require('./artifact');
const OUTBOX = new Set(require('../tenant-notifications/partition-candidate').TABLES);
function currentCount ({ step, rows, tenant, descriptor, notificationBindings }) {
  const profile = descriptor.profile;
  if (step.table === 'tenant_consumer_checkpoint' && ['checkpoint', 'evaluator_checkpoint'].includes(step.kind)) {
    const expected = new Map(descriptor.rows.filter(row => row.namespace === step.namespace).map(row => [row.consumer, row.digest]));
    const typed = step.namespace === profile.binding.namespace ? profile.binding.consumer + '-completed' : null;
    if (typed) expected.set(typed, profile.contractDigest);
    if (!expected.size || rows.length !== expected.size) throw refuse('LIFECYCLE_DELETION_CHECKPOINT_REQUIRED');
    const seen = new Set();
    for (const row of rows) {
      if (row.tenant_id !== tenant || !expected.has(row.consumer) || seen.has(row.consumer) || row.contract_digest !== expected.get(row.consumer)) throw refuse('LIFECYCLE_DELETION_CHECKPOINT_INVALID');
      seen.add(row.consumer);
    }
    return rows.length;
  }
  if (step.kind === 'notification_outbox' && OUTBOX.has(step.table)) {
    const binding = notificationBindings.find(value => value.namespace === step.namespace);
    if (!binding || rows.some(row => row.tenant_id !== tenant || row.consumer !== binding.consumer)) throw refuse('LIFECYCLE_DELETION_NOTIFICATION_INVALID');
    return rows.length;
  }
  return null;
}
module.exports = { currentCount };
