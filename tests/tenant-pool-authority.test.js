'use strict';
// Source/SQL protocol only. RLS, activation and COMMIT are native criteria. The
// pool authority read went with the pool topology (legacy-topology-retirement);
// the READS columns stay for the native selection's serving and readiness checks.
const assert = require('node:assert/strict');
const authority = require('../lib/tenant-lifecycle/pool-authority');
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
  it('admits only exact v2 link layout, tenant RLS and operator column capabilities', function () {
    const readiness = require('../lib/tenant-lifecycle/recommission-readiness');
    const metadata = maintenance => ({ oid: 70, kind: 'r', persistence: 'p', secured: true, owns: false, reads: maintenance,
      broad_writes: false, triggers: false, rules: false, inherited: false, bad_indexes: false, dropped: false, owner_safe: true,
      columns: readiness.LAYOUT.map(([name, type, not_null, expression]) => ({ name, type, not_null, identity: '', generated: '', default: expression || null,
        reads: maintenance || authority.READS[extension.TABLE].includes(name), inserts: maintenance && readiness.INSERT.includes(name), updates: maintenance && name === 'activated' })),
      constraints: readiness.CONSTRAINTS.map(definition => ({ definition, valid: true, deferrable: false })),
      policies: readiness.policies().map(policy => ({ ...policy, roles: [0], permissive: true })) });
    for (const maintenance of [false, true]) {
      readiness.validate(metadata(maintenance), 'synthetic_control', maintenance);
      for (const change of [value => { value.secured = false; }, value => { value.policies[2].check = 'true'; }, value => { value.columns[2].reads = !maintenance; }, value => { value.columns[0].inserts = !maintenance; }, value => { value.constraints.pop(); }]) {
        const altered = metadata(maintenance); change(altered);
        assert.throws(() => readiness.validate(altered, 'synthetic_control', maintenance), { code: 'LIFECYCLE_WINDOW_SCHEMA_UNSAFE' });
      }
    }
    assert(readiness.operatorGrants({ namespace: 'synthetic_control', role: 'synthetic_operator' }).every(grant => !/DELETE|TRUNCATE|REFERENCES|TRIGGER/.test(grant)));
  });
});
