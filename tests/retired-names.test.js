'use strict';

// covers: lib/server/treatment-fallback-key.js, lib/pgstream/realtime-output.js, lib/storage/postgres-write-clock.js
// Retired names must not reappear in lib/ or migrations/ of this repository
// (the deployment binding is not checked). Each entry cites the contract clause
// (docs/30-design/tenancy/contracts.md in the alignment repository) or the
// census entry that retired it. Other lanes append their own entries.
//   path: the file stays absent and no file of lib/ or migrations/ names it.
//   word: the word appears in lib/ only in the listed files (a word still live
//         on single-site paths is a path rule, not a ban).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const STORED_FRAME = 'C2(5), C2(6): realtime builds the frame from its own window read; the stored-frame read is retired (RT4)';
const RETIRED = [
  { path: 'lib/server/serve/evaluator-consumer-readiness.js',
    cite: 'retired-test-census-20261128 productDeadCodeAfterFreeze (platform-verification-removal)' },
  { word: 'NSCLIENT_ID', scope: 'lib', cite: 'C4(3): NSCLIENT_ID is not a client-id field for resend matching; live only in the listed files',
    allowIn: ['lib/client/treatmenttime.js', 'lib/server/batch-chunks.js', 'lib/server/clinical-fields.js', 'lib/server/devicestatus.js',
      'lib/server/profile.js', 'lib/server/socket-write-handlers.js', 'lib/server/treatment-fallback-key.js', 'lib/server/treatments.js',
      'lib/storage/devicestatus-days.js', 'lib/storage/postgres-write-rules.js', 'lib/storage/write-intent.js'] },
  // legacy-topology-retirement (2026-11-17), completed by round-4 lane PT: the pool and
  // fixed intake path is gone; nativeSelection is the only lifecycle selection. The
  // modules intake-profile.js (constants), pool-authority.js (READS) and
  // selected-platform.js (native compose) stay, so they are not listed.
  ...['lib/pgstream/assignment-candidate.js',
    'lib/pgstream/assignment-protocol.js',
    'lib/pgstream/fixed-assignment.js',
    'lib/pgstream/intake-candidate.js',
    'lib/pgstream/pool-assignment-candidate.js',
    'lib/pgstream/pool-catalogue.js',
    'lib/pgstream/pool-checkpoint-provision-candidate.js',
    'lib/pgstream/pool-checkpoint-provision.js',
    'lib/pgstream/pool-intake-adoption.js',
    'lib/pgstream/pool-intake-candidate.js',
    'lib/pgstream/pool-intake-profile.js',
    'lib/pgstream/pool-placement-candidate.js',
    'lib/pgstream/pool-worker-grants.js',
    'lib/pgstream/worker-grants.js',
    'lib/pool-membership/pool-candidate.js',
    'lib/tenant-notifications/pool-notification-maintenance.js',
    'lib/tenant-notifications/pool-partition-candidate.js'].map(file => ({ path: file, cite: 'legacy-topology-retirement: the pool and fixed intake topology (C7(5))' })),
  { word: 'intakeProfile', scope: 'lib', cite: 'legacy-topology-retirement: retired selection field; realtime refuses it by name',
    allowIn: ['lib/server/serve/preview-realtime.js'] },
  { word: 'predecessorProfile', scope: 'lib', cite: 'legacy-topology-retirement: retired selection field; realtime refuses it by name',
    allowIn: ['lib/server/serve/preview-realtime.js'] },
  { word: 'poolProfile', scope: 'lib', cite: 'legacy-topology-retirement: retired pool-member option; membership refuses it by name',
    allowIn: ['lib/pool-membership/index.js'] },
  { word: 'intakeRoster', scope: 'lib', cite: 'legacy-topology-retirement: fixed-roster scope export', allowIn: [] },
  // Lane RT4 (round 4): realtime builds the frame from its own window read.
  ...["realtime-output').projection", "realtime-output').revisions"].map(word => ({ word, scope: 'lib', cite: STORED_FRAME, allowIn: [] })),
  { word: 'REALTIME_COMPLETED_OUTPUT_BOUND', scope: 'lib', cite: STORED_FRAME + ' (its frame bound)', allowIn: [] },
  { word: 'REALTIME_COMPLETED_OUTPUT_RESTORE_GENERATION', scope: 'lib', cite: STORED_FRAME + ' (window-read.js REALTIME_WINDOW_RESTORE_GENERATION replaces it)', allowIn: [] },
  // Lane EV4 (round 4): the late stamp and the four evaluator switches.
  { path: 'lib/storage/late-stamp.js',
    cite: 'C4(5)-(6), MT-R4-LATE-STAMP: chunked batches already bound the write-clock hold; the late-stamp path is deleted' },
  { word: 'NS_CLOCK_LATE_STAMP', scope: 'lib', cite: 'C4(5)-(6), MT-R4-LATE-STAMP', allowIn: [] },
  { word: 'NS_EVAL_RESIDENT_WORKING_SET', scope: 'lib', cite: 'C8(2): the resident working set is the only path', allowIn: [] },
  { word: 'NS_EVAL_ENCODE_DELTA', scope: 'lib', cite: 'C8(2): encode delta is the only path', allowIn: [] },
  { word: 'NS_EVALUATOR_WINDOW_LEVERS', scope: 'lib', cite: 'C8(2): the window levers are the only path', allowIn: [] },
  { word: 'NS_EVAL_CANONICAL_PREPASS', scope: 'lib', cite: 'C8(2): the canonical prepass is the only path', allowIn: [] },
  // Lane S4a (round 4): the hash-exclusion label identity (P1), the sealed-ids GIN and a dead operational pin.
  ...['lib', 'migrations'].map(scope => ({ word: 'storage_label_identity', scope, cite: 'C3(4): the label dictionary is a unique b-tree (tenant_id, kind, value) (P1)', allowIn: [] })),
  ...['lib', 'migrations'].map(scope => ({ word: 'devicestatus_days_identifiers', scope, cite: 'C1(6), C3(5): no GIN on the sealed ids', allowIn: [] })),
  { path: 'lib/tenant-registry/ensure-candidate.json', cite: 'C3(7), C3(8): the retired audit catalogue; its upgrade pin is dead (fixtures are rebuilt per catalogue)' },
  // Lane R5-I (round 5): one layout per clinical collection. Entries and treatments are lean-only and
  // device status is sealed, with the storage keys mandatory; the document layouts are deleted.
  ...['migrations/candidates/postgres-entries-v1.json', 'migrations/candidates/postgres-treatments-v1.json',
    'migrations/candidates/postgres-devicestatus-v1.json', 'migrations/candidates/postgres-treatments-socket-order-v1.json'].map(file => ({ path: file, cite: 'C3(3) dropped as unjustified: one layout per clinical collection; the entries importer wrote only the deleted document layout (the legacy-move loader is the import path)' })),
  // The importer is named by word: the path's basename (entries) is too common to rule on.
  ...['import/entries', 'import-entries'].map(word => ({ word, scope: 'lib', cite: 'C3(3) dropped as unjustified: lib/import/entries.js and tools/import-entries.js wrote only the deleted document layout (the legacy-move loader is the import path)', allowIn: [] })),
  // Lane R5-I (round 5): the fixed-roster pool-mutation protocol is a retired branch; no deployment selects it.
  ...['lib/pool-membership/fixed-protocol.js', 'migrations/candidates/postgres-pool-mutation-v1.json'].map(file => ({ path: file,
    cite: 'legacy-topology-retirement, C7(5): the fixed-protocol pool-mutation branch and its catalogue (no caller passed fixedProtocol)' })),
  { word: 'fixedProtocol', scope: 'lib', cite: 'legacy-topology-retirement, C7(5): the fixed-protocol pool-mutation branch', allowIn: [] },
  // Lane R5-I phase 2b (round 5): R3, ruled 2026-11-30 (execution log "R5-S results and rulings"). The
  // evaluator revision wake, fixed-roster delivery and the assignedTenants option are removed together;
  // delivery is the commit hint plus discovery of the durable mark. The registry's own onRevision
  // listener is unrelated and stays, so the runtime option is named by its refusal text.
  ...['revisedWakes', '.revised(', 'Evaluator revision callback', 'assignedTenants', 'EVALUATOR_PROCESS_ASSIGNMENT_EXCLUSIVE'].map(word => ({ word, scope: 'lib',
    cite: 'R3 (2026-11-30), C7(5): the revision wake, fixed-roster delivery and the assignedTenants option are retired; C7(4) control: evaluator-consumer-wake.integration', allowIn: [] })),
  // Lane R5-I phase 3: the arms R3 left unreachable. The explicit tenant-list assignment (one advisory key per
  // tenant) and the polled full-roster registry set with its follow hooks served only fixed-roster mode.
  ...["'clinical-tenant-owner'", 'TENANT_REGISTRY_FOLLOW_REFUSED', 'treatments_tenant_follower_exception'].map(word => ({ word, scope: 'lib',
    cite: 'R3 (2026-11-30), C7(5): unreachable after fixed-roster mode was removed; demand admission (registry-demand.js) and the static slice remain', allowIn: [] })),
  ...['lib', 'migrations'].flatMap(scope => ['received_ms', 'key_exempt'].map(word => ({ word, scope, cite: 'C3(3) dropped as unjustified: the document layouts\' receipt and key-exemption columns are deleted with them', allowIn: [] }))),
  // Lane R6-D1 (round 6): notification discovery is a plain statement under the outbox login's role-scoped read
  // policy (C6(4) amended 2026-11-30); the definer, its owner policies and the notification partition fence are deleted.
  { path: 'lib/tenant-notifications/partition-candidate.js', cite: 'C6(4) round 6, C7(5): the membership-era notification partition fence' },
  ...['tenant_notification_schedule', 'notification_schedule_owner'].map(word => ({ word, scope: 'lib',
    cite: 'C6(4) round 6: tenant_notification_schedule is retired; discovery is a plain statement (the released 0006 creates it, 0007 drops it)',
    allowIn: ['lib/tenant-notifications/postgres-candidate.json'] })),
  // Lane R6-D1 (round 6): the leased pool-membership service (its table, operator, agreement rule and transaction
  // lock) is deleted, not ported (D1, C7(5)); vcpool keeps the standalone member, evaluator and realtime the static slice.
  // Common basenames (postgres, operator) are ruled by their directory-qualified name.
  { path: 'lib/pool-membership/transaction-lock.js', cite: 'D1 round 6, C7(5): the retired membership service' },
  ...['pool-membership/assess', 'pool-membership/postgres', 'pool-membership/operator', 'pool_membership', 'pool_desired'].map(word => ({ word, scope: 'lib',
    cite: 'D1 round 6, C7(5): the retired membership service', allowIn: [] })),
  // Lane R6-D1 (round 6): rule sha256-range-v1 replaces modulo; the due-time index is dropped (C2(2), C3 Open).
  { word: 'pgstream_evaluator_due', scope: 'lib', cite: 'C2(2) round 6 (D3): the due time has no index; only the forward migration that drops it names it',
    allowIn: ['lib/pgstream/evaluator-checkpoint-rewrite-sql.js'] },
  { word: 'pgstream_evaluator_due', scope: 'migrations', cite: 'C2(2) round 6 (D3): the released 0002 creates the due index, 0011 drops it',
    allowIn: ['migrations/candidates/postgres-evaluator-work-v2.json'] },
  { word: "'sha256-modulo-v1'", scope: 'lib', cite: 'C3 Open round 6: the slice rule is sha256-range-v1; the modulo rule keeps only its marker id',
    allowIn: ['lib/pool-membership/slice.js'] },
];

function walk (dir, out) {
  for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = dir + '/' + entry.name;
    if (entry.isDirectory()) walk(rel, out);
    else out.push(rel);
  }
  return out;
}
const files = [].concat(walk('lib', []), walk('migrations', []));
const text = new Map(files.map(f => [f, fs.readFileSync(path.join(ROOT, f), 'utf8')]));

describe('retired names stay out of lib and migrations', function () {
  for (const entry of RETIRED) {
    if (entry.path) {
      it(entry.path + ' stays absent (' + entry.cite + ')', function () {
        assert.equal(fs.existsSync(path.join(ROOT, entry.path)), false, entry.path + ' exists again');
        const name = path.basename(entry.path).replace(/\.js(on)?$/, '');
        const hits = files.filter(f => text.get(f).includes(name));
        assert.deepEqual(hits, [], name + ' is named again (' + entry.cite + ')');
      });
    } else {
      it(entry.word + ' appears only in its allowed ' + entry.scope + ' files (' + entry.cite + ')', function () {
        const hits = files.filter(f => f.startsWith(entry.scope + '/') && text.get(f).includes(entry.word));
        assert.deepEqual(hits.filter(f => !entry.allowIn.includes(f)), [], entry.word + ' outside its allowed files');
        assert.deepEqual(entry.allowIn.filter(f => !hits.includes(f)), [], 'allowed file no longer holds ' + entry.word + '; shrink the list');
      });
    }
  }
});
