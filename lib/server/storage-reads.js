'use strict';

// API v1's reads through the storage interface.
//
// The v1 storage modules (entries, treatments, devicestatus, profile, food,
// activity) read through the process's storage ports (ctx.storagePorts,
// lib/storage/ports.js; on MongoDB a port's storage is api3's MongoCollection)
// -- findFiltered -- instead of building driver cursors themselves. Their filters are still built exactly as
// before, by lib/server/query.js and each module's query_for; what changes is
// that the result is carried to the driver as a filter AST in the API v1
// dialect of lib/storage/filter.js, which reproduces the query document
// operand for operand. So MongoDB receives the same filter, sort, limit and
// read options it did, and a request gets the same answer.
//
// Writes go through the same interface (lib/server/storage-writes.js).

const filter = require('../storage/filter');
const allowlist = require('./query-operator-allowlist');
const countParam = require('./count');
const safeRegex = require('./safe-regex');

const V1 = Object.freeze({ v1: true });

const V1_SOURCE = 'v1/internal';

/**
 * The interface over one collection, acquired per call as each module's api()
 * is, so a store swapped under a running server (tests do this) is the one
 * read.
 * @param {Object} ctx
 * @param {Object} env may be undefined (profile's storage is built without one)
 * @param {string} physical the collection name in MongoDB
 * @param {string} logical the v1 collection name
 * @param {Object} context who writes through it: { source, validated } (see
 *   lib/storage/ports.js); the API v1 modules' label, 'v1/internal', by default
 */
function collection (ctx, env, physical, logical, context) {
  const request = { logical, source: context && context.source || V1_SOURCE, physical, env };
  if (context && context.validated) request.validated = true;
  return ctx.storagePorts.resolve(Object.freeze(request)).storage;
}

/**
 * The write step over one collection, from its port.
 * @param {Object} options the port's intentFactory options: { storage, env, bus }
 */
function intent (ctx, logical, source, options) {
  return ctx.storagePorts.resolve(Object.freeze({ logical, source })).intentFactory(options);
}

/**
 * A v1 query document as a filter AST. A query the AST cannot carry is refused
 * the way lib/server/query-operator-allowlist.js refuses one -- a 400
 * MongoQueryValidationError naming the operator -- so every v1 endpoint
 * answers it as it answers a refused operator today, never as a 500. Today's
 * allowlist runs first and nothing it admits is refused here; this is the
 * guarantee for whatever changes next.
 * @param {Object} query
 */
function toFilter (query) {
  try {
    return filter.validate(filter.fromMongo(query, V1), V1);
  } catch (err) {
    if (err && err.name === 'MongoQueryValidationError') throw err;
    if (err && err.operator !== undefined) throw allowlist.refusal(err.operator, 'query');
    const refused = new Error('Query is not supported by the Nightscout API v1: ' + (err && err.message));
    refused.name = 'MongoQueryValidationError';
    refused.status = refused.statusCode = 400;
    throw refused;
  }
}

// The sort directions the driver reads, as a request spells them.
const SORT_DIRECTIONS = new Set(['1', '-1', 'asc', 'desc', 'ascending', 'descending']);

function sortRefusal (reason) {
  const refused = new Error('Sort is not supported by the Nightscout API v1: ' + reason);
  refused.name = 'MongoQueryValidationError';
  refused.status = refused.statusCode = 400;
  return refused;
}

/**
 * A v1 sort as the driver takes it: an object of stored field names, each
 * with a direction. Anything else is refused with 400, as a refused query is.
 * @param {Object} sort
 */
function toSort (sort) {
  if (sort === undefined || sort === null) return undefined;
  if (typeof sort !== 'object' || Array.isArray(sort)) throw sortRefusal('a sort names fields and directions');
  for (const field of Object.keys(sort)) {
    if (!field || field.split('.').some((part) => !part || part[0] === '$')) {
      throw sortRefusal('"' + field + '" is not a field name');
    }
    const direction = sort[field];
    if ((typeof direction !== 'number' && typeof direction !== 'string')
      || !SORT_DIRECTIONS.has(String(direction).toLowerCase())) {
      throw sortRefusal('the direction for "' + field + '" is 1 or -1');
    }
  }
  return sort;
}

/**
 * The documents a v1 read returns, as `find(query, readOptions).sort(sort)`
 * followed by countParam.applyCount did: a count of zero reads nothing, a
 * count that is not a positive whole number sets no limit.
 *
 * `regexTimeout` is safe-regex's userControlled flag: when it is set and the
 * query has a regular expression, the read gets that time limit, as
 * withRegexTimeout gave the driver cursor. It is decided from the query
 * document the caller built, not from the AST's translation of it.
 * @param {MongoCollection} storage
 * @param {Object} query a v1 query document
 * @param {Object} opts { sort, count, readOptions, regexTimeout }
 */
async function list (storage, query, opts) {
  const ast = toFilter(query);
  const sort = toSort(opts.sort);
  if (countParam.isZeroCount(opts.count)) return [ ];
  const limit = countParam.parseCount(opts.count);
  const maxTimeMS = opts.regexTimeout !== undefined && safeRegex.hasRegex(query)
    ? safeRegex.regexTimeMS(opts.regexTimeout) : undefined;
  const findOptions = { sort: sort, limit: limit === null ? undefined : limit, readOptions: opts.readOptions };
  // Named only for a read that has one, so every other read reaches the
  // storage port with the options it had before.
  if (maxTimeMS !== undefined) findOptions.maxTimeMS = maxTimeMS;
  // A caller-regex read runs under the concurrency limit (safe-regex.js).
  if (maxTimeMS !== undefined) return safeRegex.withRegexSlot(query, () => find(storage, ast, findOptions));
  return find(storage, ast, findOptions);
}

/**
 * findFiltered in the v1 dialect, returning documents exactly as stored
 * (normalize: false: API v1 returns _id).
 * @param {MongoCollection} storage
 * @param {Object} ast from toFilter
 * @param {Object} opts { sort, limit, readOptions }
 */
function find (storage, ast, opts) {
  return storage.findFiltered(ast, Object.assign({ }, opts, { v1: true, options: { normalize: false } }));
}

/**
 * The first document a v1 query document matches, or null, as the driver's
 * findOne(query, { projection, sort }) answered.
 */
async function findOne (storage, query, projection, sort) {
  const ast = toFilter(query);
  // A query holding a regular expression is the caller's (the server's own
  // patterns read through list): the same time limit and concurrency limit
  // as every caller-regex read (safe-regex.js).
  const limit = regexLimit(query);
  const run = () => storage.findFirstMatch
    ? storage.findFirstMatch(ast, Object.assign({ v1: true, projection, limit: 1, options: { normalize: false } }, limit))
    : find(storage, ast, Object.assign({ projection, sort, limit: 1 }, limit));
  const docs = await safeRegex.withRegexSlot(query, run);
  return docs.length ? docs[0] : null;
}

// { maxTimeMS } for a query that holds a regular expression, else nothing:
// a read without one reaches the storage port with the options it had before.
function regexLimit (query) {
  return safeRegex.hasRegex(query) ? { maxTimeMS: safeRegex.regexTimeMS(true) } : { };
}

/**
 * Every document a v1 query document matches, as find(query, options).toArray()
 * answered; `opts` is { projection, readOptions, sort }.
 */
function findAll (storage, query, opts) {
  const ast = toFilter(query);
  const limit = regexLimit(query);
  if (limit.maxTimeMS === undefined) return find(storage, ast, opts || { });
  return safeRegex.withRegexSlot(query, () => find(storage, ast, Object.assign({ }, opts, limit)));
}

/**
 * The two reads lib/server/srv-dates.js carryForReplace makes, over the
 * interface: find(query, projection) and findOne(query, projection).
 */
function documents (storage) {
  return {
    find: (query, projection) => findAll(storage, query, { projection })
    , findOne: (query, projection) => findOne(storage, query, projection)
    , filtersPerRead: storage && storage.filtersPerRead
  };
}

module.exports = { collection, intent, toFilter, toSort, list, find, findOne, findAll, documents, regexLimit };
