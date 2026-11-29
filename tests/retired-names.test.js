'use strict';

// covers: lib/server/treatment-fallback-key.js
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
const RETIRED = [
  { path: 'lib/server/serve/evaluator-consumer-readiness.js',
    cite: 'retired-test-census-20261128 productDeadCodeAfterFreeze (platform-verification-removal)' },
  { word: 'NSCLIENT_ID', scope: 'lib', cite: 'C4(3): NSCLIENT_ID is not a client-id field for resend matching; live only in the listed files',
    allowIn: ['lib/client/treatmenttime.js', 'lib/server/batch-chunks.js', 'lib/server/clinical-fields.js', 'lib/server/devicestatus.js',
      'lib/server/profile.js', 'lib/server/socket-write-handlers.js', 'lib/server/treatment-fallback-key.js', 'lib/server/treatments.js',
      'lib/storage/devicestatus-days.js', 'lib/storage/write-intent.js'] },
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
  { word: 'intakeRoster', scope: 'lib', cite: 'legacy-topology-retirement: fixed-roster scope export', allowIn: [] }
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
        const name = path.basename(entry.path, '.js');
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
