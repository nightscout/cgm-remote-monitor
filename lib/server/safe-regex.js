'use strict';

const safeRegex = require('safe-regex');

const MAX_PATTERN_LENGTH = 512;
const MAX_USER_REGEX_TIME_MS = parsePositiveInt(process.env.MONGO_USER_REGEX_MAX_TIME_MS, 5000);
const MAX_SERVER_REGEX_TIME_MS = parsePositiveInt(process.env.MONGO_SERVER_REGEX_MAX_TIME_MS, 30000);
const UNSAFE_QUANTIFIED_GROUP = /\((?:[^()\\]|\\.)*(?:[+*]|\{\d)[^()]*\)(?:[+*]|\{\d)/;
const UNSAFE_ALTERNATION_GROUP = /\((?:[^()\\]|\\.)*\|(?:[^()\\]|\\.)*\)(?:[+*]|\{\d)/;

function parsePositiveInt (value, fallback) {
  const parsed = parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

class UnsafeRegexError extends Error {
  constructor (message) {
    super(message);
    this.name = 'UnsafeRegexError';
    this.code = 'UNSAFE_REGEX';
  }
}

// The backtracking heuristic below refuses some patterns that run in linear
// time, so it is off unless an operator turns it on. It applies only to
// patterns a caller writes as a regular expression ($regex, the /.../
// shorthand, API v3 re), never to the patterns /api/v1/times and /slice
// build from their path. The length limit and the time limit always apply.
const REFUSE_UNSAFE_ENV = 'QUERY_REGEX_REFUSE_UNSAFE';

function refuseUnsafeEnabled () {
  return String(process.env[REFUSE_UNSAFE_ENV] || '').toLowerCase() === 'true';
}

function checkLength (pattern) {
  if (typeof pattern !== 'string') {
    throw new UnsafeRegexError('Regular expression must be a string');
  }

  if (pattern.length > MAX_PATTERN_LENGTH) {
    throw new UnsafeRegexError(`Regular expression exceeds ${MAX_PATTERN_LENGTH} characters`);
  }

  return pattern;
}

// A pattern the caller wrote as a regular expression.
function validate (pattern) {
  checkLength(pattern);

  if (refuseUnsafeEnabled() &&
    (!safeRegex(pattern) || UNSAFE_QUANTIFIED_GROUP.test(pattern) || UNSAFE_ALTERNATION_GROUP.test(pattern))) {
    throw new UnsafeRegexError('Regular expression may cause excessive backtracking');
  }

  return pattern;
}

// A pattern the server built: /api/v1/times and /slice's brace expansion.
function validateGenerated (pattern) {
  return checkLength(pattern);
}

// Both walks below follow lib/utils/query-leaves.js: own string keys only, and
// an object already on the current path is not entered again, so a query an
// internal caller built with a cycle in it is walked once rather than without
// end. A query parsed from a request has no cycles.
function validateQuery (query, ancestors) {
  if (!query || typeof query !== 'object') return query;
  ancestors = ancestors || new Set();
  if (ancestors.has(query)) return query;
  ancestors.add(query);

  Object.keys(query).forEach((key) => {
    const value = query[key];
    if (key === '$regex') {
      // A compiled RegExp here was built by the server (/api/v1/times and
      // /slice) or by query.js's parseRegEx, which has already checked the
      // caller's pattern; a string is the caller's own.
      if (value instanceof RegExp) {
        validateGenerated(value.source);
      } else {
        validate(value);
      }
    } else if (value && typeof value === 'object') {
      validateQuery(value, ancestors);
    }
  });

  ancestors.delete(query);
  return query;
}

function hasRegex (query, ancestors) {
  if (!query || typeof query !== 'object') return false;

  if (query instanceof RegExp) return true;

  ancestors = ancestors || new Set();
  if (ancestors.has(query)) return false;
  ancestors.add(query);
  const found = Object.keys(query).some((key) => key === '$regex' || hasRegex(query[key], ancestors));
  ancestors.delete(query);
  return found;
}

// Read when each query is built, not once at load, so the limit follows the
// environment the server (or a test) is running with.
function regexTimeMS (userControlled) {
  return userControlled
    ? parsePositiveInt(process.env.MONGO_USER_REGEX_MAX_TIME_MS, MAX_USER_REGEX_TIME_MS)
    : parsePositiveInt(process.env.MONGO_SERVER_REGEX_MAX_TIME_MS, MAX_SERVER_REGEX_TIME_MS);
}

function withRegexTimeout (cursor, query, userControlled) {
  if (!hasRegex(query)) return cursor;

  return cursor.maxTimeMS(regexTimeMS(userControlled));
}

// What a client is told when the time limit stops its query. The driver's
// own error text is not passed on.
const QUERY_TIMEOUT_MESSAGE = 'Query took too long';

function isUnsafeRegexError (err) {
  return !!err && err.code === 'UNSAFE_REGEX';
}

// MongoDB reports a query stopped by maxTimeMS as error code 50.
function isQueryTimeoutError (err) {
  return !!err && (err.code === 50 || err.codeName === 'MaxTimeMSExpired');
}

module.exports = {
  MAX_PATTERN_LENGTH,
  MAX_USER_REGEX_TIME_MS,
  MAX_SERVER_REGEX_TIME_MS,
  QUERY_TIMEOUT_MESSAGE,
  REFUSE_UNSAFE_ENV,
  UnsafeRegexError,
  hasRegex,
  isQueryTimeoutError,
  isUnsafeRegexError,
  regexTimeMS,
  withRegexTimeout,
  validate,
  validateGenerated,
  validateQuery
};
