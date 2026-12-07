'use strict';

const { unavailableCause, isUnrepresentable, UNREPRESENTABLE_MESSAGE, UNREPRESENTABLE_READ_MESSAGE } = require('../../storage/failures');

// A PostgreSQL refusal that committed nothing (postgres-connection: a statement
// missed its local deadline, or no pooled client came free in time) is
// answered as the API v1 entries route answers it: its own code and
// Retry-After. A COMMIT whose reply was lost keeps its own code
// (STORAGE_COMMIT_UNKNOWN, decision commit-unknown-503). Other outages stay
// STORAGE_UNAVAILABLE.
const REFUSALS = new Set(['STORAGE_TIMEOUT', 'STORAGE_BUSY', 'STORAGE_COMMIT_UNKNOWN']);
const UNSUPPORTED = Object.freeze({ status: 400, body: Object.freeze({ status: 400, message: 'Document cannot be represented by this storage' }) });

// The refusal the PostgreSQL ports recognise in a failure, as data (the
// storage ports' classify, lib/storage/ports.js); null for any other failure.
// lib/api/shared/storage-failure.js writes it.
function classify (error, context) {
  // An outage or unknown commit is tested first: a later chunk of a v1 array
  // that fails after earlier chunks committed (batch-chunks.js) is wrapped as
  // STORAGE_COMMIT_UNKNOWN with the failure, a 54000 included, as its cause.
  // The batch is partly stored, so it answers 503 and the client resends
  // (C4(5), delta review D2).
  const cause = unavailableCause(error);
  // A value the storage cannot hold (failures.js, C3(4)), nothing committed,
  // gets the typed refusal of a document the storage cannot represent, never
  // the raw error. On a read (v1 or v3 GET) the same refusal names the query
  // (delta review D4).
  if (!cause && isUnrepresentable(error)) {
    return { status: 400, body: { status: 400, message: context && context.read ? UNREPRESENTABLE_READ_MESSAGE : UNREPRESENTABLE_MESSAGE } };
  }
  if (!cause) return null;
  const refusal = REFUSALS.has(cause.code);
  // A suspension or a withdrawn admission carries its own retryAfter (generation-scope).
  const advised = cause.code === 'LIFECYCLE_WINDOW_SUSPENDED' || cause.code === 'LIFECYCLE_WINDOW_SCOPE_INVALID' || refusal;
  const code = refusal ? cause.code : 'STORAGE_UNAVAILABLE';
  const classified = { status: 503, body: { error: code }, code
    , phase: refusal ? cause.phase : cause.code === 'LIFECYCLE_WINDOW_SUSPENDED' ? 'suspended' : 'none' };
  if (advised && Number.isSafeInteger(cause.retryAfter) && cause.retryAfter > 0) classified.retryAfter = cause.retryAfter;
  return classified;
}

// The storage port over one PostgreSQL intent step. A document its storage
// refused at validation is remembered, so the failure is classified as the
// submission's (400) wherever it surfaces. `first` classifies what only this
// collection refuses, before the common rules; `last`, what it answers for a
// failure they do not recognise.
function port (step, { intentFactory = () => step, first, last } = {}) {
  const submitted = new WeakSet();
  function validate (doc, op) {
    try {
      step.storage[op === 'patch' ? 'validatePatch' : 'validateDocument'](doc);
    } catch (error) {
      if (error.unsupported === true) submitted.add(error);
      throw error;
    }
  }
  return {
    storage: step.storage,
    intentFactory,
    validate,
    classify (error, context) {
      const own = first ? first(error) : null;
      if (own) return own;
      if (submitted.has(error)) return UNSUPPORTED;
      return classify(error, context) || (last ? last(error) : null);
    }
  };
}

module.exports = { classify, port };
