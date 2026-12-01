'use strict';

const { outageCause } = require('../storage/failures');
const { retryAfter } = require('./retry-after');

// An authority lookup (credential verifiers, subjects, roles, current access)
// that fails answers 503 with its public code only (tenant-app README), never
// the cause. When the datastore caused it (storage/failures outageCause: a
// transport loss, a shutdown, a local deadline, a withdrawn admission) the 503
// is retryable like the storage failure under it, so it carries Retry-After
// (D6 H11), unless the answer already set one. An authority defect (unknown
// tenant, invalid rows, a revoked grant, a missing relation) has no outage
// cause and gets none.
module.exports = function adviseRetry (error, res) {
  const cause = outageCause(error);
  if (!cause || res.get('Retry-After') !== undefined) return false;
  res.set('Retry-After', retryAfter(Number.isSafeInteger(cause.retryAfter) && cause.retryAfter > 0 ? cause.retryAfter : 1));
  return true;
};
