'use strict';

const consts = require('../../constants');
const safeRegex = require('../../server/safe-regex');

const HTTP_SERVICE_UNAVAILABLE = 503;

// Every API v1 endpoint that accepts `find[...]` builds its filter through
// lib/server/query.js, so they all share one class of caller error: a query the
// v1 query guards refuse. Each of them reports that today as HTTP 500 under a
// name that blames the database -- 'Mongo Error', 'Query Error' -- or, in two
// cases, does not check `err` at all and formats a null result set. A refused
// filter is the caller's problem, not an outage, and the caller has to be able
// to tell the two apart: in this application a 500 on a read is
// indistinguishable from the server being down, and the operator that was
// actually refused never reaches the client.
//
// res.status().json() rather than res.sendJSONStatus() so this works from any
// handler, including ones whose router has not installed that middleware.

//
// The regular-expression guards add two more: a pattern refused before it is
// sent (UnsafeRegexError, 400 with the guard's own message) and a query MongoDB
// stopped at its time limit (503 'Query took too long'). The time limit fires
// on a pattern the guard let through, so it is not the caller's mistake in the
// way a refused operator is; the driver's error text stays in the server log.

function isQueryValidationError (err) {
  return !!err && (err.name === 'MongoQueryValidationError' || safeRegex.isUnsafeRegexError(err));
}

// Answers the request and returns true when `err` is a refused or timed-out
// query; returns false and touches nothing otherwise, so callers keep their
// own error handling for real failures.
function sendQueryValidationError (res, err) {
  if (safeRegex.isQueryTimeoutError(err)) {
    res.status(HTTP_SERVICE_UNAVAILABLE).json({
      status: HTTP_SERVICE_UNAVAILABLE
      , message: safeRegex.QUERY_TIMEOUT_MESSAGE
    });
    return true;
  }
  if (safeRegex.isRegexBusyError(err)) {
    res.set('Retry-After', String(safeRegex.REGEX_BUSY_RETRY_AFTER_S));
    res.status(HTTP_SERVICE_UNAVAILABLE).json({
      status: HTTP_SERVICE_UNAVAILABLE
      , message: err.message
    });
    return true;
  }
  if (!isQueryValidationError(err)) return false;
  res.status(consts.HTTP_BAD_REQUEST).json({
    status: consts.HTTP_BAD_REQUEST
    , message: err.message
  });
  return true;
}

module.exports = sendQueryValidationError;
module.exports.isQueryValidationError = isQueryValidationError;
