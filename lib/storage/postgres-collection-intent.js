'use strict';

const { isDeepStrictEqual } = require('node:util');
const { fromMongo, toMongo, and, cmp } = require('./filter');
const read = require('./postgres-entries-read');
const write = require('./postgres-entries-write');
const intent = require('./write-intent');
const utils = require('../api3/storage/mongoCollection/utils');
const common = require('./postgres-intent-common');
const { followerEntries } = require('./postgres-follower-entries');
const { followerWindow } = require('./postgres-follower-window');
const READ_OPTIONS = require('./mongo-read-options');
const { ID_PROJECTION } = require('../server/record-read-only');

const LOGICAL = new Set(['entries', 'treatments', 'devicestatus', 'profile', 'food', 'activity', 'settings']);
// Per-document filters one bulk read of a v1 batch carries (on-deleted's
// read, srv-dates carryForReplace). The api's data connection gives each
// statement 1 s (preview-api DATA_CONNECTION query_timeout), and such a
// statement costs PostgreSQL time in proportion to its filters: 288
// fallback-key treatments missed the deadline under seed load while 32 did
// not (R3, measured). MongoDB keeps its 500.
const FILTERS_PER_READ = 32;
const EMPTY_IDENTIFIER = { $in: [null, '', 0, false, NaN], $not: { $type: ['array', 'decimal'] } };

function uniqueMongo (filter) {
  if (!filter || typeof filter !== 'object') return false;
  if (Array.isArray(filter.$and) && filter.$and.some(uniqueMongo)) return true;
  return Object.entries(filter).some(([field, value]) => {
    if (value && Object.hasOwn(value, '$eq')) value = value.$eq;
    return field === '_id' && (typeof value === 'string' || Number.isFinite(value) || value && value._bsontype === 'ObjectId')
      || field === 'identifier' && typeof value === 'string' && value.length > 0;
  });
}

function jsonFilter (filter) {
  if (filter === undefined || filter === null) return filter;
  if (typeof filter !== 'object' || Array.isArray(filter)) throw new TypeError('filter must be an object');
  const out = Object.create(null);
  for (const [key, value] of Object.entries(filter)) {
    if (key === '$and' || key === '$or') {
      const children = Array.isArray(value) ? value.map(jsonFilter) : value;
      out[key] = key === '$and' && Array.isArray(children) ? (out[key] || []).concat(children) : children;
    } else if (key === 'identifier' && isDeepStrictEqual(value, EMPTY_IDENTIFIER)) {
      out[key] = { $in: [null, '', 0, false] };
    } else if (!key.startsWith('$') && value && Array.isArray(value.$in) &&
        value.$in.some(item => item instanceof RegExp)) {
      const { $in: values, ...other } = value;
      const scalars = values.filter(item => !(item instanceof RegExp));
      const choices = values.filter(item => item instanceof RegExp).map(item => ({ [key]: { $regex: item } }));
      if (scalars.length) choices.push({ [key]: { $in: scalars } });
      out.$and = (out.$and || []).concat({ $or: choices });
      if (Object.keys(other).length) out[key] = other;
    } else out[key] = value;
  }
  return out;
}

// The UTC day of a canonical created_at (toISOString text), else null.
function canonicalDay (value) {
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value ? value.slice(0, 10) : null;
}

module.exports = function postgresCollectionIntent ({
  connection, table, logical, bus, env = {}, source = 'v3', naturalOrder = false, reader: suppliedReader, lean
} = {}) {
  if (!LOGICAL.has(logical) || !['v3', 'v1/internal', 'socket'].includes(source)) {
    throw new TypeError('PostgreSQL collection intent requires a trusted logical collection and source');
  }
  if (!connection || typeof connection.transaction !== 'function') {
    throw new TypeError('PostgreSQL collection intent requires an owned commit boundary');
  }
  // suppliedReader: the evaluator's in-process projection reads
  // (projection-memory-read.js), which answer as this reader does.
  const naturalTreatments = naturalOrder === true && logical === 'treatments';
  // `table` is only ever a source that stands in for the domain's relation (postgres-projection-read.js); the
  // domain's own relation gets the stored layouts: the sealed tenant-day device status (0003_devicestatus.sql) and
  // the follower reads.
  const relation = table === undefined ? logical : table, own = relation === logical;
  const sealedDeviceStatus = own && logical === 'devicestatus';
  const dottedDomain = source === 'v1/internal' ? logical : undefined;
  const legacyPatterns = source === 'v1/internal' || source === 'socket';
  const hotReader = suppliedReader || read({ connection, table: relation, lean, dottedDomain, naturalOrder, legacyPatterns, objectKeyed: sealedDeviceStatus,
    keyOrder: naturalTreatments, latestTimeDomain: source === 'v1/internal' ? logical : undefined });
  // A treatment fallback write uses the single-site index precedence for its
  // matched record and reply. Entries merge into the earliest stored match.
  const naturalEntries = naturalOrder === true && logical === 'entries';
  const hotWriter = write({ connection, table: relation, lean, dottedDomain, legacyPatterns, windowDomain: logical, objectKeyed: sealedDeviceStatus,
    naturalReplace: naturalTreatments || naturalEntries, keyOrder: naturalTreatments });
  // Device-status tenant days (devicestatus-days.js): the same reader and
  // writer over hot rows and the sealed days a request can reach.
  let reader = hotReader, writer = hotWriter;
  if (sealedDeviceStatus && !suppliedReader) {
    const days = require('./devicestatus-days');
    const store = days.create({ connection, legacyPatterns, dottedDomain });
    reader = days.unionReader({ hot: hotReader, store, connection });
    writer = days.unionWriter({ hot: hotWriter, reader, hotReader, store });
  }
  const translate = ast => fromMongo(jsonFilter(toMongo(ast, { v1: true })));
  function writeFilter (ast, opts = {}) {
    const { v1, one, ...rest } = opts;
    if (one) {
      const filter = toMongo(ast, { v1: !!v1 });
      if (!uniqueMongo(filter)) throw new TypeError('PostgreSQL collection intent: unsupported unsorted single-record filter');
    }
    return { ast: v1 ? translate(ast) : ast, opts: rest };
  }
  async function findFiltered (ast, opts = {}, resend = false) {
    // maxTimeMS (lib/server/storage-reads.js list, a v1 read whose query holds
    // a regular expression) is the MongoDB port's cursor limit. It is not
    // applied here: the compiler admits only the literal and time-helper
    // pattern subset (postgres-filter.js), and no statement timeout is set.
    // eslint-disable-next-line no-unused-vars
    const { v1, projection, readOptions, identitySet, maxTimeMS, ...restOpts } = opts;
    // A write's id-set resolve reads sealed device status in created_at order,
    // so an over-cap probe stops at the cap instead of decoding every sealed
    // day for an _id sort. The ids returned (at most RESOLVE_CAP) do not depend
    // on the order. A resolve bounded by _id (or identifier, or a created_at
    // lower bound) keeps the ObjectId day lookup, which a sort and limit skip.
    const rest = v1 && identitySet === true && sealedDeviceStatus && !suppliedReader && !restOpts.sort
      && !require('./devicestatus-days').writeBounded(translate(ast))
      ? { ...restOpts, sort: { created_at: 1, _id: 1 } } : restOpts;
    if (readOptions !== undefined && (!v1 || !isDeepStrictEqual(readOptions, READ_OPTIONS))) {
      throw new TypeError('PostgreSQL collection intent: unsupported driver read options');
    }
    const mongo = v1 ? jsonFilter(toMongo(ast, { v1: true })) : null;
    const strict = v1 ? fromMongo(mongo) : ast;
    // Only a boolean existence probe is insensitive to the selected row.
    const existence = v1 && (opts.limit === 1 || identitySet === true)
      && isDeepStrictEqual(projection, { _id: 1 });
    const singleton = v1 && uniqueMongo(mongo);
    // INC-P: on treatments in insertion order an `_id` probe answers the
    // first record found, as MongoDB does (a re-send's reply names it), not
    // the lowest _id.
    const readOptionsResolved = {
      ...rest, ...((existence || singleton) && !rest.sort && !resend && !(v1 && naturalTreatments) ? { sort: { _id: 1 } } : {}), options: { normalize: false }
    };
    const docs = await (v1 && !readOptionsResolved.sort && naturalOrder === true
      ? reader.findNatural(strict, readOptionsResolved, { resend }) : reader.findFiltered(strict, readOptionsResolved));
    const shown = common.project(docs, projection, 'PostgreSQL collection intent');
    if (!opts.options || opts.options.normalize !== false) shown.forEach(utils.normalizeDoc);
    return shown;
  }
  const storage = Object.assign({}, reader, writer, {
    filtersPerRead: FILTERS_PER_READ,
    ...(logical === 'entries' && source === 'v1/internal' && !suppliedReader && own
      ? { readFollowerEntries: followerEntries(connection, relation, lean) } : {}),
    // Count-only v1 pages of lean treatments, and of device status where sealing
    // gives the rows their event_ms, read the newest rows and the exceptions.
    ...(source === 'v1/internal' && !suppliedReader && own && (logical === 'treatments' ? !!lean : sealedDeviceStatus)
      ? { readFollowerWindow: followerWindow(connection, relation, lean) } : {}),
    findFiltered,
    // F49 (C1(4)): the device-status insert's `_id` rule reads the hot rows
    // and, of the sealed days, only the ObjectIds' own days and the created_at
    // days of the statuses being inserted, never a scan of every sealed day.
    // A status without a canonical created_at keeps the general read.
    ...(sealedDeviceStatus && !suppliedReader ? {
      async findStoredStatusIds (ast, createdAts) {
        const identityDays = [...new Set((createdAts || []).map(canonicalDay))];
        if (!identityDays.length || identityDays.includes(null)) {
          return findFiltered(ast, { v1: true, projection: ID_PROJECTION, options: { normalize: false } });
        }
        const strict = translate(ast);
        const docs = await reader.select(strict, { options: { normalize: false } }, o => hotReader.findFiltered(strict, o), { identityDays });
        return common.project(docs, ID_PROJECTION, 'PostgreSQL collection intent');
      }
    } : {}),
    ...(source === 'socket' && naturalOrder && ['profile', 'treatments', 'devicestatus'].includes(logical)
      ? { findFirstMatch: (ast, opts) => findFiltered(ast, opts, true) } : {}),
    findOneFilter: common.findOneFilter(reader, filter => fromMongo(jsonFilter(filter)), 'PostgreSQL collection intent'),
    count (ast, opts = {}) {
      const translated = writeFilter(ast, opts);
      return reader.count(translated.ast, translated.opts);
    },
    updateMany (ast, changes, opts) {
      const translated = writeFilter(ast, opts);
      return writer.updateMany(translated.ast, changes, translated.opts);
    },
    async deleteMany (ast, opts) {
      const translated = writeFilter(ast, opts);
      // F51 (maintainer ruling 2026-11-30): a device-status delete that names
      // no id and no created_at lower bound (cleanstatusdb.js's "older than N
      // days") and reaches more than RESOLVE_CAP records deletes the oldest
      // RESOLVE_CAP of them by created_at, and its count says how many; run
      // again, it continues. Under the cap it was resolved and scoped before
      // it got here, as on single site.
      if (sealedDeviceStatus && !suppliedReader && !require('./devicestatus-days').writeBounded(translated.ast)) {
        const { RESOLVE_CAP } = require('./write-limits');
        const oldest = await reader.findFiltered(translated.ast, { sort: { created_at: 1, _id: 1 }, limit: RESOLVE_CAP,
          projection: { _id: 1 }, options: { normalize: false } });
        if (!oldest.length) return writer.deleteMany(translated.ast, translated.opts);
        return writer.deleteMany(and(translated.ast, cmp('in', '_id', oldest.map(doc => doc._id))), translated.opts);
      }
      return writer.deleteMany(translated.ast, translated.opts);
    },
    replaceFiltered (ast, doc, opts) {
      const translated = writeFilter(ast, opts);
      return writer.replaceFiltered(translated.ast, doc, translated.opts);
    },
    bulkUpsert (ops, opts = {}) {
      const { v1, ...rest } = opts;
      const translated = v1 ? ops.map(op => op.remove
        ? { ...op, remove: translate(op.remove) }
        : { ...op, filter: translate(op.filter) }) : ops;
      return writer.bulkUpsert(translated, rest);
    }
  });
  // Unsorted reads made by a write resolve its matched row and reply. Public
  // lists on the same port keep ordinary identity ordering.
  const intentStorage = naturalEntries || naturalTreatments
    ? { ...storage, findFiltered: (ast, opts) => findFiltered(ast, opts, true) } : storage;
  const step = intent.forCollectionResolved(intentStorage, logical, source, { env, rules: require('./postgres-write-rules') });
  return common.withCommitEvents(step, { connection, storage, intentStorage, bus, logical, source, stampedV3Writes: true });
};
