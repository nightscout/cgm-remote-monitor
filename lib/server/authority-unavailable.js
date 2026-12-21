'use strict';

const { outageCause } = require('../storage/failures');
const { retryAfter } = require('./retry-after');

// A 503 from an authority lookup (credential verifiers, subjects, roles,
// current access) means the dependency is unavailable, so it always carries
// Retry-After (D6 H11), whatever the cause: the error text is not classified.
// The answer keeps its public code only (tenant-app README), never the cause.
// An outage cause (storage/failures outageCause) supplies its own retryAfter
// when it has one; otherwise 1, jittered. A Retry-After the answer already set
// is kept. Callers pass only the answers they send as 503.
module.exports = function adviseRetry (error, res) {
  if (res.get('Retry-After') !== undefined) return false;
  const cause = outageCause(error);
  res.set('Retry-After', retryAfter(cause && Number.isSafeInteger(cause.retryAfter) && cause.retryAfter > 0 ? cause.retryAfter : 1));
  return true;
};
