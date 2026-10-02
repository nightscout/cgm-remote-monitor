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

function validate (pattern) {
  if (typeof pattern !== 'string') {
    throw new UnsafeRegexError('Regular expression must be a string');
  }

  if (pattern.length > MAX_PATTERN_LENGTH) {
    throw new UnsafeRegexError(`Regular expression exceeds ${MAX_PATTERN_LENGTH} characters`);
  }

  if (!safeRegex(pattern) || UNSAFE_QUANTIFIED_GROUP.test(pattern) || UNSAFE_ALTERNATION_GROUP.test(pattern)) {
    throw new UnsafeRegexError('Regular expression may cause excessive backtracking');
  }

  return pattern;
}

function validateQuery (query) {
  if (!query || typeof query !== 'object') return query;

  Object.keys(query).forEach((key) => {
    const value = query[key];
    if (key === '$regex') {
      // /api/v1/times and /slice put a compiled RegExp here rather than a
      // string; check the pattern it was compiled from.
      validate(value instanceof RegExp ? value.source : value);
    } else if (value && typeof value === 'object') {
      validateQuery(value);
    }
  });

  return query;
}

function hasRegex (query) {
  if (!query || typeof query !== 'object') return false;

  if (query instanceof RegExp) return true;

  return Object.keys(query).some((key) => key === '$regex' || hasRegex(query[key]));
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
  UnsafeRegexError,
  hasRegex,
  isQueryTimeoutError,
  isUnsafeRegexError,
  regexTimeMS,
  withRegexTimeout,
  validate,
  validateQuery
};
