'use strict';
// Reviewed SQL of the round-6 forward migration of the evaluator work
// checkpoint (rulings D1, D3, D5; maintainer 2026-12-01, option A): the slice
// scans' indexes lead with (consumer, slice key, tenant_id), the due-time index
// is dropped, and the table is rewritten once so that every existing page
// carries the fillfactor, not only pages written later.
//
// Run at the round-6 planned restart. The migration is one transaction and
// holds ACCESS EXCLUSIVE on the checkpoint table (about one row per tenant per
// consumer) from its first DDL to COMMIT; CLUSTER rewrites the heap in primary
// key order, honouring the fillfactor, and rebuilds the remaining indexes.
// lock_timeout makes a lock that cannot be had in 5 s fail the migration
// cleanly (nothing is applied and no ledger row is written; it is run again)
// instead of queueing behind a long transaction, such as an api write's
// pending mark, and stalling every writer behind it. SET WITHOUT CLUSTER
// leaves no clustered-index mark for a later database-wide CLUSTER.
const KIND = 'evaluator-checkpoint-rewrite-v1', NAME = '0011_evaluator_slice_scans', DOMAINS = Object.freeze(['evaluator']);
const FILLFACTOR = 60;
const SLICE_KEY = '(substr(sha256(tenant_id::text::bytea),1,8))';
function build ({ namespace, domain = 'evaluator' }) {
  if (typeof namespace !== 'string' || !/^[a-z][a-z0-9_]{0,62}$/.test(namespace) || namespace.startsWith('pg_') ||
      ['public', 'information_schema'].includes(namespace) || !DOMAINS.includes(domain)) throw new TypeError('Explicit evaluator checkpoint namespace required');
  const schema = '"' + namespace + '"', table = schema + '.tenant_consumer_checkpoint';
  return [
    "SET LOCAL lock_timeout = '5s'",
    'ALTER TABLE ' + table + ' SET (fillfactor=' + FILLFACTOR + ')',
    'DROP INDEX ' + schema + '.pgstream_evaluator_pending',
    'DROP INDEX ' + schema + '.pgstream_evaluator_due',
    'DROP INDEX ' + schema + '.pgstream_evaluator_notification_pending',
    'CLUSTER ' + table + ' USING tenant_consumer_checkpoint_pkey',
    'ALTER TABLE ' + table + ' SET WITHOUT CLUSTER',
    'CREATE INDEX pgstream_evaluator_pending ON ' + table + ' (consumer, ' + SLICE_KEY + ', tenant_id) WHERE work_version=2 AND work_enabled AND work_pending_at IS NOT NULL',
    'CREATE INDEX pgstream_evaluator_slice ON ' + table + ' (consumer, ' + SLICE_KEY + ', tenant_id) WHERE work_version=2 AND work_enabled',
    'CREATE INDEX pgstream_evaluator_notification_pending ON ' + table + ' (consumer, ' + SLICE_KEY + ', tenant_id) WHERE work_version=2 AND work_enabled AND notification_work_pending'
  ];
}
module.exports = { build, KIND, NAME, DOMAINS, FILLFACTOR };
