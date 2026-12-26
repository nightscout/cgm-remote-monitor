'use strict';

// The one place a storage refusal becomes an HTTP reply. A storage port
// classifies a failure as data (lib/storage/ports.js: port.classify); the
// handlers of API v1 and API v3 ask here, and keep their own reply for a
// failure the port does not recognise.

const consts = require('../../constants');

const READS = Object.freeze(['GET', 'HEAD']);

// A storage failure the port does not recognise, which a handler then passes
// on with next(err) (dev's bulk DELETE, bb2579aaf). The multitenant error
// mapping answers it as a single site's final handler does: 500.
const UNCLASSIFIED = Symbol('storage failure, unclassified');

/** Writes a classified refusal: Retry-After, the refusal count, status and body. */
function send (res, refusal) {
  if (refusal.retryAfter !== undefined) res.set('Retry-After', require('../../server/retry-after').retryAfter(refusal.retryAfter));
  if (refusal.code !== undefined) require('../../metrics').storageRefusal(refusal.code, refusal.phase, res.req);
  res.status(refusal.status).json(refusal.body);
}

/**
 * Answers `err` when the port recognises it.
 * @returns {boolean} true when the reply was written; false leaves it to the caller
 */
function answer (res, port, err) {
  // read-only (BF-250): the write step refused to change or remove a stored
  // read-only record; nothing was written. API v3's status and wording.
  if (err !== null && typeof err === 'object' && err.name === 'ReadOnlyRecordError') {
    if (typeof res.sendJSONStatus === 'function') res.sendJSONStatus(res, err.status || 422, err.message);
    else res.status(err.status || 422).json({ status: err.status || 422, message: err.message });
    return true;
  }
  const refusal = port.classify(err, { read: READS.includes(res.req && res.req.method) });
  if (!refusal) {
    if (err !== null && typeof err === 'object' && Object.isExtensible(err)) {
      Object.defineProperty(err, UNCLASSIFIED, { value: true });
    }
    return false;
  }
  send(res, refusal);
  return true;
}

/**
 * Whether the port accepts every document of a v1 submission; when it does
 * not, the refusal is answered here.
 * @param {string} op 'create' | 'patch'
 */
function validated (res, port, docs, op) {
  try {
    docs.forEach(function (doc) { port.validate(doc, op); });
    return true;
  } catch (err) {
    if (!answer(res, port, err)) res.sendJSONStatus(res, consts.HTTP_INTERNAL_ERROR, 'Storage Error');
    return false;
  }
}

/** Whether `err` is a storage failure a handler asked about and the port left unclassified. */
function unclassified (err) {
  return err !== null && typeof err === 'object' && err[UNCLASSIFIED] === true;
}

module.exports = { answer, validated, send, unclassified };
