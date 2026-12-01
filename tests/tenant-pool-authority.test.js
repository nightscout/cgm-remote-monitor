'use strict';
// Source/SQL protocol only. RLS, activation and COMMIT are native criteria. The
// pool authority read went with the pool topology (legacy-topology-retirement);
// the READS columns stay for the native selection's serving and readiness checks.
const assert = require('node:assert/strict');
const extension = require('../lib/tenant-lifecycle/recommission-candidate');
describe('lifecycle recommission link reads for the native selection', function () {
  it('appends exact recommission schema without rewriting the lifecycle prefix', function () {
    const base = require('../lib/tenant-lifecycle/postgres-candidate.json');
    const selected = extension.extend(base);
    assert.deepEqual(selected.migrations.slice(0, -1), base.migrations);
    assert.equal(selected.migrations.at(-1).name, '0011_exact_artifact_recommission');
    const up = selected.migrations.at(-1).up.join('\n');
    for (const term of ['FORCE ROW LEVEL SECURITY', 'activated = false', 'activated = true', "d.phase = 'executed'", "k.phase = 'retained'", "r.state = 'suspended'", "r.state = 'activated'", "s.interrupted = 'data-replaced'"]) assert(up.includes(term), term);
    assert(!up.includes('private_key')); assert(!up.includes('last_stamp'));
    assert.throws(() => extension.extend(selected), /ALREADY_SELECTED/);
  });
  it('grants the operator only the recommission link columns it writes', function () {
    const readiness = require('../lib/tenant-lifecycle/recommission-readiness');
    assert(readiness.operatorGrants({ namespace: 'synthetic_control', role: 'synthetic_operator' }).every(grant => !/DELETE|TRUNCATE|REFERENCES|TRIGGER/.test(grant)));
  });
});
