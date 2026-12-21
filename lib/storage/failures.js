'use strict';

// Storage dependency recognition only; transport status and document validation
// provenance belong to the caller. Preserve wrapped failures and cause cycles.
// STORAGE_TIMEOUT and STORAGE_BUSY are PostgreSQL connection refusals that
// committed nothing; STORAGE_COMMIT_UNKNOWN is a COMMIT whose reply was lost
// (lib/storage/postgres-connection.js, decision commit-unknown-503).
// EAI_AGAIN and ENOTFOUND: the datastore host name did not resolve (Compose
// drops a stopped container from the network's DNS; Docker answers EAI_AGAIN).
const UNAVAILABLE = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN', 'ENOTFOUND', '57P01', '57P02', '57P03', '53300', '42501',
  'STORAGE_TIMEOUT', 'STORAGE_BUSY', 'STORAGE_COMMIT_UNKNOWN']);

function unavailableCause (error) {
  const seen = new Set();
  for (let cause = error; cause && !seen.has(cause); cause = cause.cause) {
    seen.add(cause);
    if (cause.code === 'LIFECYCLE_WINDOW_SUSPENDED' && require('../tenant-lifecycle/generation-scope').isSuspension(cause)) return cause;
    if (cause.code === 'LIFECYCLE_WINDOW_SCOPE_INVALID' && require('../tenant-lifecycle/generation-scope').isWithdrawal(cause)) return cause;
    if (UNAVAILABLE.has(cause.code) || (typeof cause.code === 'string' && /^08[0-9A-Z]{3}$/.test(cause.code))) return cause;
  }
  return null;
}

function isUnavailable (error) { return unavailableCause(error) !== null; }

// The datastore, not the caller's data, failed under an authority read
// (credential verifiers, subjects, roles, current access): a transport loss, a
// server shutdown, a local deadline, a suspended or withdrawn admission. A
// refused privilege (42501) there is a grant defect, not an outage, and is not
// retryable; the storage paths keep answering it as unavailable.
function outageCause (error) {
  const cause = unavailableCause(error);
  return cause && cause.code !== '42501' ? cause : null;
}

// A value PostgreSQL cannot store (SQLSTATE 54000, program_limit_exceeded: a
// label longer than one b-tree entry, about 2.7 kB, contract C3(4)) is the
// caller's input, not an outage; the API answers it as a 400 under C4(8).
function unrepresentableCause (error) {
  const seen = new Set();
  for (let cause = error; cause && !seen.has(cause); cause = cause.cause) {
    seen.add(cause);
    if (cause.code === '54000') return cause;
  }
  return null;
}

function isUnrepresentable (error) { return unrepresentableCause(error) !== null; }

// The typed refusal of a value the storage cannot hold, the same on v1, v3 and
// socket writes (C4(8)). A read that hits the same limit names the query, not
// a document (delta review D4).
const UNREPRESENTABLE_MESSAGE = 'Document cannot be represented by this storage';
const UNREPRESENTABLE_READ_MESSAGE = 'Query cannot be answered by this storage';

// A 54000 that committed nothing: an outage or unknown commit wrapping it is
// answered as that (C4(5), decision commit-unknown-503).
function refusedAsUnrepresentable (error) { return unavailableCause(error) === null && isUnrepresentable(error); }

// A PostgreSQL server error (node-postgres DatabaseError: a SQLSTATE and a
// severity) anywhere in the cause chain. Its message and fields (detail,
// where, schema, table, constraint, internal query) are database text that a
// response body never carries.
function isDatabaseError (error) {
  const seen = new Set();
  for (let cause = error; cause && typeof cause === 'object' && !seen.has(cause); cause = cause.cause) {
    seen.add(cause);
    if (typeof cause.code === 'string' && /^[0-9A-Z]{5}$/.test(cause.code) && typeof cause.severity === 'string') return true;
  }
  return false;
}

module.exports = { isUnavailable, unavailableCause, outageCause, isUnrepresentable, unrepresentableCause, refusedAsUnrepresentable, isDatabaseError,
  UNREPRESENTABLE_MESSAGE, UNREPRESENTABLE_READ_MESSAGE };
