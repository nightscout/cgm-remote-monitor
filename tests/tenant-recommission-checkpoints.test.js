'use strict';
// Actual replay descriptor constructor; recording insert/provision boundary only.
const assert = require('node:assert/strict');
const checkpoint = require('../lib/tenant-lifecycle/recommission-checkpoints');
const replay = require('../lib/storage/postgres-durable-replay');
const profile = require('../lib/tenant-lifecycle/native-selection').create({ consumer: 'evaluator-synthetic' });
const configuration = { consumer: profile.binding.consumer, domains: ['entries'], projectionVersion: 'clinical-current-rows-v1', pageSize: 20, maxRows: 200 };
const input = { nativeSelection: profile, replays: [configuration] };
describe('current recommission checkpoint descriptors', function () {
  it('uses the actual current replay factory digest with no artifact or data read', function () {
    const expected = replay({ ...configuration, connection: { query () { throw new Error('No I/O'); }, snapshotTransaction () { throw new Error('No I/O'); } } });
    const described = checkpoint.describe(input);
    assert.deepEqual(described.rows, [{ consumer: profile.binding.consumer, digest: expected.digest }]);
    assert(Object.isFrozen(described)); assert(Object.isFrozen(described.rows[0]));
    const changed = checkpoint.describe({ ...input, replays: [{ ...configuration, projectionVersion: 'current-other-contract' }] });
    assert.notEqual(changed.rows[0].digest, described.rows[0].digest);
  });
  it('refuses unconfigured, duplicate, completed-output and unselected-consumer descriptors', function () {
    for (const replays of [[], [configuration, configuration], [{ ...configuration, consumer: profile.binding.consumer + '-completed' }],
      [{ ...configuration, digest: 'a'.repeat(64) }]]) assert.throws(() => checkpoint.describe({ ...input, replays }));
    assert.throws(() => checkpoint.describe({ ...input, replays: [{ ...configuration, consumer: 'evaluator-other' }] }), { code: 'LIFECYCLE_RECOMMISSION_REPLAY_REQUIRED' });
  });
  it('refuses a descriptor copied from artifact-like JSON before any write', async function () {
    let effects = 0;
    await assert.rejects(checkpoint.provision(async () => { effects++; }, { ...checkpoint.describe(input) }, { tenant: '11111111-1111-4111-8111-111111111111', generation: '8' }), { code: 'LIFECYCLE_RECOMMISSION_REPLAY_INVALID' });
    assert.equal(effects, 0);
  });
});
