'use strict';

const { unavailableCause, isUnrepresentable } = require('../../storage/failures');

// A PostgreSQL refusal that committed nothing (postgres-connection: a statement
// missed its local deadline, or no pooled client came free in time) is
// answered as the API v1 entries route answers it: its own code and
// Retry-After. A COMMIT whose reply was lost keeps its own code
// (STORAGE_COMMIT_UNKNOWN, decision commit-unknown-503). Other outages stay
// STORAGE_UNAVAILABLE.
const REFUSALS = new Set(['STORAGE_TIMEOUT', 'STORAGE_BUSY', 'STORAGE_COMMIT_UNKNOWN']);

module.exports = function sendUnavailable (error, res) {
  // An outage or unknown commit is tested first: a later chunk of a v1 array
  // that fails after earlier chunks committed (batch-chunks.js) is wrapped as
  // STORAGE_COMMIT_UNKNOWN with the failure, a 54000 included, as its cause.
  // The batch is partly stored, so it answers 503 and the client resends
  // (C4(5), delta review D2).
  const cause = unavailableCause(error);
  // A value the storage cannot hold (failures.js, C3(4)), nothing committed,
  // gets the typed refusal of a document the storage cannot represent, never
  // the raw error.
  if (!cause && isUnrepresentable(error)) {
    res.status(400).json({ status: 400, message: 'Document cannot be represented by this storage' });
    return true;
  }
  if (!cause) return false;
  const refusal = REFUSALS.has(cause.code);
  if (cause.code === 'LIFECYCLE_WINDOW_SUSPENDED' || (refusal && Number.isSafeInteger(cause.retryAfter) && cause.retryAfter > 0)) {
    res.set('Retry-After', String(cause.retryAfter));
  }
  const code = refusal ? cause.code : 'STORAGE_UNAVAILABLE';
  require('../../metrics').storageRefusal(code, refusal ? cause.phase : cause.code === 'LIFECYCLE_WINDOW_SUSPENDED' ? 'suspended' : 'none', res.req);
  res.status(503).json({ error: code });
  return true;
};
