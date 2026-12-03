'use strict';

// Round 3, O7 (maintainer, package A): the legacy move's migration role takes
// the maintenance-window operator grants without the recommission control,
// because the move never recommissions (lib/legacy-move). C6(3) (2026-12-01,
// FIX-LMGEN option B): it keeps the recommission readiness grants.
const assert = require('node:assert/strict');
const { operatorGrants } = require('../lib/tenant-lifecycle/maintenance-window');

describe('migration role grants (O7)', function () {
  it('recommission: false leaves out only the recommission control', function () {
    const namespace = 'o7_control', role = 'o7_shape';
    const narrow = operatorGrants({ namespace, role, recommission: false }), full = operatorGrants({ namespace, role });
    const control = require('../lib/tenant-lifecycle/recommission-control').grants({ namespace, role });
    assert.deepEqual(narrow, [...full.filter(sql => !control.includes(sql)), ...require('../lib/tenant-lifecycle/recommission-readiness').operatorGrants({ namespace, role })]);
    assert(!narrow.some(sql => /deletion_request_id|paused_before_deletion/.test(sql)));
    assert(full.some(sql => /deletion_request_id/.test(sql)));
    assert.throws(() => operatorGrants({ namespace, role, recommission: 'no' }), /LIFECYCLE_RECOMMISSION_GRANTS_INVALID/);
  });
});
