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

function withRegexTimeout (cursor, query, userControlled) {
  if (!hasRegex(query)) return cursor;

  const timeout = userControlled ? MAX_USER_REGEX_TIME_MS : MAX_SERVER_REGEX_TIME_MS;
  return cursor.maxTimeMS(timeout);
}

module.exports = {
  MAX_PATTERN_LENGTH,
  MAX_USER_REGEX_TIME_MS,
  MAX_SERVER_REGEX_TIME_MS,
  UnsafeRegexError,
  hasRegex,
  withRegexTimeout,
  validate,
  validateQuery
};
