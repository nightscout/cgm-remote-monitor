'use strict';

const { RegExpParser, visitRegExpAST } = require('@eslint-community/regexpp');

const MAX_PATTERN_LENGTH = 512;
const MAX_USER_REGEX_TIME_MS = parsePositiveInt(process.env.MONGO_USER_REGEX_MAX_TIME_MS, 5000);
const MAX_SERVER_REGEX_TIME_MS = parsePositiveInt(process.env.MONGO_SERVER_REGEX_MAX_TIME_MS, 30000);
const MAX_QUANTIFIERS = 25;
// Sequential unbounded quantifiers (`*`, `+`, `{n,}`, or a bounded run whose
// maximum is 100 or more) multiply their backtracking: each added one raises the polynomial
// degree. A pattern with more than this many is refused. Anchored prefixes,
// literals and the few-wildcard patterns clients send stay within it.
// Flags a caller may send: the ones clients use (client corpus, lane K). Any
// other flag, notably extended mode, changes how the database reads the
// pattern in ways this screen does not parse, so it is refused.
const ALLOWED_FLAGS = 'im';
const MAX_UNBOUNDED_QUANTIFIERS = 3;
const UNBOUNDED_FROM = 100;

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

// Only caller-written patterns are screened. The generated /times and /slice
// expressions have their own expansion limits. Both paths keep the length
// and database time limits even when a site opts out of complexity screening.
const REFUSE_UNSAFE_ENV = 'QUERY_REGEX_REFUSE_UNSAFE';

function refuseUnsafeEnabled () {
  return !['false', 'off'].includes(String(process.env[REFUSE_UNSAFE_ENV]).toLowerCase());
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

// A repeated choice like ([A-Z]|[a-z])+ has exactly one way to consume
// each letter. Only accept branches we can prove are disjoint single
// characters. Do not rewrite the pattern or change its capture groups.
function disjointCharacters (alternatives) {
  const ranges = [];
  for (const branch of alternatives) {
    if (branch.elements.length !== 1) return false;
    const atom = branch.elements[0];
    if (atom.type === 'Character') {
      ranges.push([atom.value, atom.value]);
    } else if (atom.type === 'CharacterClass' && !atom.negate) {
      for (const part of atom.elements) {
        if (part.type === 'Character') ranges.push([part.value, part.value]);
        else if (part.type === 'CharacterClassRange') ranges.push([part.min.value, part.max.value]);
        else return false;
      }
    } else return false;
  }
  ranges.sort((a, b) => a[0] - b[0]);
  return ranges.every(([start], i) => i === 0 || start > ranges[i - 1][1]);
}

function validate (pattern, flags = '') {
  checkLength(pattern);
  if (typeof flags !== 'string') throw new UnsafeRegexError('Regular expression flags must be a string');
  if (!refuseUnsafeEnabled()) return pattern;
  for (const flag of flags) {
    if (!ALLOWED_FLAGS.includes(flag)) throw new UnsafeRegexError('Regular expression flag not supported');
  }

  // Inspect structure without executing the expression. A source-text
  // check cannot distinguish operators from escaped text or character sets.
  let tree;
  try {
    tree = new RegExpParser().parsePattern(pattern);
  } catch {
    throw new UnsafeRegexError('Invalid or unsupported regular expression');
  }

  let depth = 0;
  let count = 0;
  let unbounded = 0;
  const refuse = () => { throw new UnsafeRegexError('Regular expression may cause excessive backtracking'); };
  function checkChoice (node) {
    if (depth && node.alternatives.length > 1 &&
      (flags.includes('i') || !disjointCharacters(node.alternatives))) refuse();
  }

  visitRegExpAST(tree, {
    onQuantifierEnter (node) {
      if (node.max >= UNBOUNDED_FROM && ++unbounded > MAX_UNBOUNDED_QUANTIFIERS) refuse();
      if (++count > MAX_QUANTIFIERS || depth) refuse();
      depth++;
    },
    onQuantifierLeave () { depth--; },
    onGroupEnter: checkChoice,
    onCapturingGroupEnter: checkChoice,
    onBackreferenceEnter: refuse
  });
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
        validate(value, query.$options);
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

// Bulkhead: at most MONGO_USER_REGEX_MAX_CONCURRENT caller-regex queries run
// at once in this process (storage handles carry no resolved tenant at the
// point of the read, so the count is per process, multitenant or not). An
// excess query is refused at once, not queued.
const DEFAULT_REGEX_CONCURRENCY = 2;
let regexInFlight = 0;

class RegexBusyError extends Error {
  constructor () {
    super('Too many pattern searches at once');
    this.name = 'RegexBusyError';
    this.code = 'REGEX_BUSY';
  }
}

function regexConcurrency () {
  return parsePositiveInt(process.env.MONGO_USER_REGEX_MAX_CONCURRENT, DEFAULT_REGEX_CONCURRENCY);
}

// Runs `run` under the bulkhead when `query` holds a regular expression;
// any other query runs unlimited.
async function withRegexSlot (query, run) {
  if (!hasRegex(query)) return run();
  if (regexInFlight >= regexConcurrency()) throw new RegexBusyError();
  regexInFlight++;
  try {
    return await run();
  } finally {
    regexInFlight--;
  }
}

function isRegexBusyError (err) {
  return !!err && err.code === 'REGEX_BUSY';
}

const REGEX_BUSY_RETRY_AFTER_S = 1;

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
  MAX_UNBOUNDED_QUANTIFIERS,
  MAX_USER_REGEX_TIME_MS,
  MAX_SERVER_REGEX_TIME_MS,
  QUERY_TIMEOUT_MESSAGE,
  REFUSE_UNSAFE_ENV,
  UnsafeRegexError,
  hasRegex,
  RegexBusyError,
  REGEX_BUSY_RETRY_AFTER_S,
  isRegexBusyError,
  withRegexSlot,
  isQueryTimeoutError,
  isUnsafeRegexError,
  regexTimeMS,
  withRegexTimeout,
  validate,
  validateGenerated,
  validateQuery
};
